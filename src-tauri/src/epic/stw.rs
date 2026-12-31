use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::epic::auth::ensure_eg1_token;
use crate::epic::FORTNITE_MCP_HOST;
use crate::error::{LauncherError, Result};
use crate::storage::StoredAccount;

// ── Embedded Official Turkish STW Localization & Difficulty Tables ───────────

#[derive(Debug, Clone, Deserialize)]
struct DailyQuestDef {
    name: String,
    count: i64,
    gold: i64,
    vbucks: i64,
    has_xp: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct StwStaticData {
    difficulties: HashMap<String, i32>,
    theaters: HashMap<String, String>,
    zone_themes: HashMap<String, String>,
    missions: Vec<(String, String)>,
    rewards: HashMap<String, String>,
    modifiers: HashMap<String, String>,
    daily_quests: HashMap<String, DailyQuestDef>,
}

static STW_DATA: OnceLock<StwStaticData> = OnceLock::new();

fn stw_data() -> &'static StwStaticData {
    STW_DATA.get_or_init(|| {
        serde_json::from_str(include_str!("stw_data.json"))
            .expect("Embedded stw_data.json must be valid JSON")
    })
}

#[derive(Debug, Clone, Deserialize)]
struct StwRatingCurves {
    homebase_rating: Vec<[f64; 2]>,
    survivor_rating: HashMap<String, Vec<[f64; 2]>>,
    base_item_rating: HashMap<String, Vec<[f64; 2]>>,
}

static STW_RATING_CURVES: OnceLock<StwRatingCurves> = OnceLock::new();

fn stw_rating_curves() -> &'static StwRatingCurves {
    STW_RATING_CURVES.get_or_init(|| {
        serde_json::from_str(include_str!("stw_rating_curves.json"))
            .expect("Embedded stw_rating_curves.json must be valid JSON")
    })
}

/// Short-lived (5 min) per-account cache of top-3 `theater0` backpack weapon PLs so instant
/// mutations (`FortRerollDailyQuest`, `SetPinnedQuests`) keep the exact backpack-inclusive PL
/// without needing a second HTTP roundtrip.
static THEATER0_WEAPON_PL_CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<f64>)>>> =
    OnceLock::new();

fn theater0_cache() -> &'static Mutex<HashMap<String, (Instant, Vec<f64>)>> {
    THEATER0_WEAPON_PL_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

// ── Live v39+/v44.10 STW Power Level Breakdown ──────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwPowerBreakdown {
    pub power_level: f64,
    pub power_level_int: i64,
    pub progress_pct: u8,
    pub homebase_rating: f64,
    pub commander_loadout_rating: f64,
    pub backpack_rating: f64,
    pub rating_delta: f64,
    pub fort_fortitude: i64,
    pub fort_offense: i64,
    pub fort_resistance: i64,
    pub fort_technology: i64,
}

fn eval_curve(keys: &[[f64; 2]], t: f64) -> f64 {
    if keys.is_empty() {
        return 0.0;
    }
    if t <= keys[0][0] {
        return keys[0][1];
    }
    let last = keys[keys.len() - 1];
    if t >= last[0] {
        return last[1];
    }
    for win in keys.windows(2) {
        let a = win[0];
        let b = win[1];
        if t >= a[0] && t <= b[0] {
            let span = b[0] - a[0];
            if span.abs() < f64::EPSILON {
                return a[1];
            }
            let frac = (t - a[0]) / span;
            return a[1] + frac * (b[1] - a[1]);
        }
    }
    last[1]
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn expected_lead_synergy(squad_name: &str) -> Option<&'static str> {
    match squad_name {
        "trainingteam" => Some("IsTrainer"),
        "fireteamalpha" => Some("IsSoldier"),
        "closeassaultsquad" => Some("IsMartialArtist"),
        "thethinktank" => Some("IsInventor"),
        "emtsquad" => Some("IsDoctor"),
        "corpsofengineering" => Some("IsEngineer"),
        "scoutingparty" => Some("IsExplorer"),
        "gadgeteers" => Some("IsGadgeteer"),
        _ => None,
    }
}

fn parse_tier_num(tok: &str) -> Option<u8> {
    let lower = tok.to_ascii_lowercase();
    let num = lower.strip_prefix("t0")?.parse::<u8>().ok()?;
    if (1..=6).contains(&num) {
        Some(num)
    } else {
        None
    }
}

fn eval_non_survivor_item_pl(curves: &StwRatingCurves, template_id: &str, level: i64) -> f64 {
    let Some((_, body)) = template_id.split_once(':') else {
        return 0.0;
    };
    let lower = body.to_ascii_lowercase();
    let parts: Vec<&str> = lower.split('_').collect();
    if parts.len() < 2 {
        return 0.0;
    }
    let Some(tier) = parse_tier_num(parts[parts.len() - 1]) else {
        return 0.0;
    };
    let maybe_mat = parts[parts.len() - 2];
    let rarity = if (maybe_mat == "ore" || maybe_mat == "crystal") && parts.len() >= 3 {
        parts[parts.len() - 3]
    } else {
        maybe_mat
    };
    let key = format!("default_{rarity}_t0{tier}");
    curves
        .base_item_rating
        .get(&key)
        .map(|k| eval_curve(k, level.max(1) as f64))
        .unwrap_or(0.0)
}

pub fn extract_theater0_top_weapon_pls(theater0_profile: &Value) -> Vec<f64> {
    let curves = stw_rating_curves();
    let mut pls: Vec<f64> = Vec::new();
    if let Some(items) = theater0_profile.get("items").and_then(|v| v.as_object()) {
        for item in items.values() {
            let tid = item.get("templateId").and_then(|v| v.as_str()).unwrap_or("");
            if !tid.starts_with("Weapon:") {
                continue;
            }
            let lvl = item
                .pointer("/attributes/level")
                .and_then(|v| v.as_i64())
                .unwrap_or(1);
            let pl = eval_non_survivor_item_pl(curves, tid, lvl);
            if pl > 0.0 {
                pls.push(pl);
            }
        }
    }
    pls.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
    pls.truncate(3);
    pls
}

/// Computes the official Fortnite v39+/v44.10 Save the World Power Level:
/// `HomeBaseRating * 0.58 + CommanderLoadoutRating * 0.21 + BackpackRating * 0.21 - |HomeBase - AvgGear| * 0.24`
/// using the live v44.10 curve tables (`HomebaseRatingMapping`, `SurvivorItemRating`, `BaseItemRating`).
pub fn calculate_stw_power_level(
    campaign_profile: &Value,
    theater0_profile: Option<&Value>,
    cached_backpack_top_pls: Option<&[f64]>,
) -> StwPowerBreakdown {
    let curves = stw_rating_curves();
    let items = campaign_profile.get("items").and_then(|v| v.as_object());

    struct SlottedSurvivor {
        slot: i64,
        rarity: String,
        pl: i64,
        personality: String,
        synergy: String,
    }

    let mut squads: HashMap<String, (String, Vec<SlottedSurvivor>)> = HashMap::new();
    let mut stat_fortitude = 0_i64;
    let mut stat_offense = 0_i64;
    let mut stat_resistance = 0_i64;
    let mut stat_technology = 0_i64;
    let mut weapon_pls: Vec<f64> = Vec::new();

    if let Some(th0) = theater0_profile {
        weapon_pls.extend(extract_theater0_top_weapon_pls(th0));
    } else if let Some(cached) = cached_backpack_top_pls {
        weapon_pls.extend_from_slice(cached);
    }

    if let Some(map) = items {
        for item in map.values() {
            let tid = item.get("templateId").and_then(|v| v.as_str()).unwrap_or("");
            if tid.starts_with("Stat:") && !tid.to_ascii_lowercase().contains("phoenix") {
                let qty = item.get("quantity").and_then(|v| v.as_i64()).unwrap_or(0);
                let low = tid.to_ascii_lowercase();
                if low.contains("fortitude") {
                    stat_fortitude += qty;
                } else if low.contains("offense") {
                    stat_offense += qty;
                } else if low.contains("resistance") {
                    stat_resistance += qty;
                } else if low.contains("technology") {
                    stat_technology += qty;
                }
            } else if tid.starts_with("Worker:") {
                let sq_id = item
                    .pointer("/attributes/squad_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if sq_id.starts_with("squad_attribute_") {
                    let sq_parts: Vec<&str> = sq_id.split('_').collect();
                    if sq_parts.len() >= 4 {
                        let sq_type = sq_parts[2].to_ascii_lowercase();
                        let sq_name = sq_parts[3].to_ascii_lowercase();
                        if let Some((_, body)) = tid.split_once(':') {
                            let low_body = body.to_ascii_lowercase();
                            let fields: Vec<&str> = low_body.split('_').collect();
                            if fields.len() >= 3 {
                                let is_leader = fields[0].contains("manager");
                                if let Some(tier) = parse_tier_num(fields[fields.len() - 1]) {
                                    let rarity = if is_leader {
                                        fields[1].to_string()
                                    } else {
                                        fields[fields.len() - 2].to_string()
                                    };
                                    let lvl = item
                                        .pointer("/attributes/level")
                                        .and_then(|v| v.as_i64())
                                        .unwrap_or(1);
                                    let curve_key = if is_leader {
                                        format!("manager_{rarity}_t0{tier}")
                                    } else {
                                        format!("default_{rarity}_t0{tier}")
                                    };
                                    let pl = curves
                                        .survivor_rating
                                        .get(&curve_key)
                                        .map(|k| eval_curve(k, lvl.max(1) as f64).round() as i64)
                                        .unwrap_or(0);
                                    let slot = item
                                        .pointer("/attributes/squad_slot_idx")
                                        .and_then(|v| v.as_i64())
                                        .unwrap_or(-1);
                                    let personality = item
                                        .pointer("/attributes/personality")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    let synergy = item
                                        .pointer("/attributes/managerSynergy")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    squads
                                        .entry(sq_name)
                                        .or_insert_with(|| (sq_type, Vec::new()))
                                        .1
                                        .push(SlottedSurvivor {
                                            slot,
                                            rarity,
                                            pl,
                                            personality,
                                            synergy,
                                        });
                                }
                            }
                        }
                    }
                }
            } else if tid.starts_with("Schematic:sid_") {
                // v39.40+: top 3 weapons are selected across BOTH Backpack (`theater0`) and Weapon Schematics (excluding traps/ammo)
                let low = tid.to_ascii_lowercase();
                if !low.contains("ceiling_")
                    && !low.contains("floor_")
                    && !low.contains("wall_")
                    && !low.contains("ammo")
                {
                    let lvl = item
                        .pointer("/attributes/level")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(1);
                    let pl = eval_non_survivor_item_pl(curves, tid, lvl);
                    if pl > 0.0 {
                        weapon_pls.push(pl);
                    }
                }
            }
        }
    }

    let mut surv_fortitude = 0_i64;
    let mut surv_offense = 0_i64;
    let mut surv_resistance = 0_i64;
    let mut surv_technology = 0_i64;

    for (sq_name, (sq_type, members)) in &squads {
        let leader = members.iter().find(|m| m.slot == 0);
        let expected_syn = expected_lead_synergy(sq_name.as_str());
        let mut sq_sum = 0_i64;

        for m in members {
            let mut contrib = m.pl;
            if m.slot == 0 {
                if let Some(exp) = expected_syn {
                    if m.synergy.split('.').nth(2) == Some(exp) {
                        contrib += m.pl;
                    }
                }
            } else if let Some(lead) = leader {
                if !m.personality.is_empty() && m.personality == lead.personality {
                    contrib += match lead.rarity.as_str() {
                        "sr" => 8,
                        "vr" => 5,
                        "r" => 4,
                        "uc" => 3,
                        "c" => 2,
                        _ => 0,
                    };
                } else if lead.rarity == "sr" && m.pl > 2 {
                    contrib -= 2;
                }
            }
            sq_sum += contrib;
        }

        match sq_type.as_str() {
            "medicine" => surv_fortitude += sq_sum,
            "arms" => surv_offense += sq_sum,
            "scavenging" => surv_resistance += sq_sum,
            "synthesis" => surv_technology += sq_sum,
            _ => {}
        }
    }

    let fort_fortitude = stat_fortitude + surv_fortitude;
    let fort_offense = stat_offense + surv_offense;
    let fort_resistance = stat_resistance + surv_resistance;
    let fort_technology = stat_technology + surv_technology;
    let total_fort = fort_fortitude + fort_offense + fort_resistance + fort_technology;
    let homebase_rating = eval_curve(&curves.homebase_rating, (total_fort * 4) as f64);

    // Active Hero Loadout Rating: 70% Commander + 6% each Support Hero (slots 1..=5)
    let mut commander_loadout_rating = 0.0_f64;
    if let Some(map) = items {
        let selected_guid = campaign_profile
            .pointer("/stats/attributes/selected_hero_loadout")
            .and_then(|v| v.as_str());
        let loadout_item = selected_guid
            .and_then(|g| map.get(g))
            .or_else(|| {
                map.values()
                    .filter(|it| {
                        it.get("templateId")
                            .and_then(|v| v.as_str())
                            .is_some_and(|t| t.starts_with("CampaignHeroLoadout:"))
                    })
                    .min_by_key(|it| {
                        it.pointer("/attributes/loadout_index")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(999)
                    })
            });

        if let Some(crew) = loadout_item
            .and_then(|l| l.pointer("/attributes/crew_members"))
            .and_then(|v| v.as_object())
        {
            let hero_pl_by_guid = |guid: &str| -> f64 {
                let Some(h) = map.get(guid) else {
                    return 0.0;
                };
                let tid = h.get("templateId").and_then(|v| v.as_str()).unwrap_or("");
                let lvl = h
                    .pointer("/attributes/level")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(1);
                eval_non_survivor_item_pl(curves, tid, lvl)
            };

            if let Some(cmd_guid) = crew.get("commanderslot").and_then(|v| v.as_str()) {
                commander_loadout_rating += hero_pl_by_guid(cmd_guid) * 0.70;
            }
            let slot_keys: [&str; 5] = if crew.contains_key("followerslot1") {
                [
                    "followerslot1",
                    "followerslot2",
                    "followerslot3",
                    "followerslot4",
                    "followerslot5",
                ]
            } else {
                [
                    "followerslot0",
                    "followerslot1",
                    "followerslot2",
                    "followerslot3",
                    "followerslot4",
                ]
            };
            for key in slot_keys {
                if let Some(sup_guid) = crew.get(key).and_then(|v| v.as_str()) {
                    commander_loadout_rating += hero_pl_by_guid(sup_guid) * 0.06;
                }
            }
        }
    }

    // Top 3 weapons across Backpack (`theater0`) + Schematics (`campaign`): 50% / 30% / 20%
    weapon_pls.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
    let w0 = weapon_pls.first().copied().unwrap_or(0.0);
    let w1 = weapon_pls.get(1).copied().unwrap_or(0.0);
    let w2 = weapon_pls.get(2).copied().unwrap_or(0.0);
    let backpack_rating = w0 * 0.50 + w1 * 0.30 + w2 * 0.20;

    // Final blended v39+/v44.10 STW Power Rating
    let avg_gear = (commander_loadout_rating + backpack_rating) / 2.0;
    let rating_delta = (homebase_rating - avg_gear).abs() * 0.24;
    let raw_pl = if commander_loadout_rating <= 0.0 && backpack_rating <= 0.0 {
        homebase_rating
    } else {
        commander_loadout_rating * 0.21
            + backpack_rating * 0.21
            + homebase_rating * 0.58
            - rating_delta
    };
    let power_level = raw_pl.max(1.0);
    let power_level_int = power_level.floor() as i64;
    let progress_pct = ((power_level - power_level.floor()) * 100.0)
        .round()
        .clamp(0.0, 99.0) as u8;

    StwPowerBreakdown {
        power_level: round2(power_level),
        power_level_int,
        progress_pct,
        homebase_rating: round2(homebase_rating),
        commander_loadout_rating: round2(commander_loadout_rating),
        backpack_rating: round2(backpack_rating),
        rating_delta: round2(rating_delta),
        fort_fortitude,
        fort_offense,
        fort_resistance,
        fort_technology,
    }
}

/// Best-effort parallel fetch of `theater0` (STW Backpack) so backpack weapons contribute to PL.
pub async fn fetch_theater0_profile_opt(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
) -> Option<Value> {
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId=theater0&rvn=-1"
    );
    let resp = http
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&json!({}))
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    let prof = extract_profile(&body)?.clone();
    let top3 = extract_theater0_top_weapon_pls(&prof);
    theater0_cache()
        .lock()
        .insert(account_id.to_string(), (Instant::now(), top3));
    Some(prof)
}

pub fn get_cached_theater0_top_pls(account_id: &str) -> Option<Vec<f64>> {
    let guard = theater0_cache().lock();
    guard.get(account_id).and_then(|(ts, pls)| {
        if ts.elapsed() < Duration::from_secs(300) {
            Some(pls.clone())
        } else {
            None
        }
    })
}

// ── Public Serializable DTOs ─────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwDailyReward {
    /// `"gold"` | `"vbucks"` | `"xray_ticket"` | `"xp"`
    pub kind: String,
    pub template_id: String,
    pub label: String,
    pub quantity: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwDailyQuestItem {
    pub quest_id: String,
    pub template_id: String,
    pub quest_name: String,
    pub completion: i64,
    pub target: i64,
    pub is_pinned: bool,
    pub is_founder_quest: bool,
    pub rewards: Vec<StwDailyReward>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountDailyQuests {
    pub account_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub has_stw: bool,
    pub is_founder: bool,
    pub base_level: Option<i64>,
    #[serde(default)]
    pub power: Option<StwPowerBreakdown>,
    pub daily_rerolls: i64,
    pub pinned_quests: Vec<String>,
    pub active_quests: Vec<StwDailyQuestItem>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwAlertReward {
    pub name: String,
    pub item_type: String,
    pub quantity: i64,
    pub is_vbuck: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwAlertMission {
    pub alert_guid: String,
    pub theater: String,
    pub zone_theme: String,
    pub power_level: String,
    pub power_level_num: i32,
    pub mission_name: String,
    pub vbucks: i64,
    pub rewards: Vec<StwAlertReward>,
    pub modifiers: Vec<String>,
    pub is_completed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwAlertsOverview {
    pub total_vbucks: i64,
    pub missions: Vec<StwAlertMission>,
    pub source: String,
    pub fetched_at: String,
    pub checked_account_name: Option<String>,
}

// ── MCP Helpers ──────────────────────────────────────────────────────────────

async fn mcp_campaign_action(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
    action: &str,
    body: Value,
) -> Result<Value> {
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/{action}?profileId=campaign&rvn=-1"
    );
    let resp = http
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&body)
        .timeout(Duration::from_secs(20))
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("STW {action} hatası: {text}"),
        });
    }

    Ok(resp.json().await?)
}

fn extract_profile(body: &Value) -> Option<&Value> {
    body.pointer("/profileChanges/0/profile")
}

async fn ensure_token(http: &reqwest::Client, account: &mut StoredAccount) -> Result<String> {
    ensure_eg1_token(http, account, false).await
}

async fn query_campaign_with_refresh(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    grant_daily_first: bool,
) -> Result<Value> {
    let account_id = account.account_id.clone();
    let mut token = ensure_token(http, account).await?;

    let action = if grant_daily_first {
        "ClientQuestLogin"
    } else {
        "QueryProfile"
    };

    match mcp_campaign_action(http, &token, &account_id, action, json!({})).await {
        Ok(v) if extract_profile(&v).is_some() => Ok(v),
        Ok(_) => mcp_campaign_action(http, &token, &account_id, "QueryProfile", json!({})).await,
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            token = ensure_eg1_token(http, account, true).await?;
            match mcp_campaign_action(http, &token, &account_id, action, json!({})).await {
                Ok(v) if extract_profile(&v).is_some() => Ok(v),
                _ => {
                    mcp_campaign_action(http, &token, &account_id, "QueryProfile", json!({})).await
                }
            }
        }
        Err(_) if grant_daily_first => {
            mcp_campaign_action(http, &token, &account_id, "QueryProfile", json!({})).await
        }
        Err(e) => Err(e),
    }
}

// ── 1. STW Daily Quests Parsing, Fetching, Reroll, Pin ───────────────────────

fn humanize_quest_key(quest_key: &str) -> String {
    let stripped = quest_key
        .strip_prefix("daily_")
        .or_else(|| quest_key.strip_prefix("foundersquest_"))
        .unwrap_or(quest_key);
    stripped
        .split('_')
        .filter(|s| !s.is_empty())
        .map(|w| {
            let mut ch = w.chars();
            match ch.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), ch.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn build_quest_rewards(def: &DailyQuestDef, is_founder: bool) -> Vec<StwDailyReward> {
    let mut out = Vec::new();
    if def.gold > 0 {
        out.push(StwDailyReward {
            kind: "gold".into(),
            template_id: "AccountResource:eventcurrency_scaling".into(),
            label: format!("{} Altın", def.gold),
            quantity: def.gold,
        });
    }
    if def.vbucks > 0 {
        if is_founder {
            out.push(StwDailyReward {
                kind: "vbucks".into(),
                template_id: "AccountResource:currency_mtxswap".into(),
                label: format!("{} V-Papel", def.vbucks),
                quantity: def.vbucks,
            });
        } else {
            out.push(StwDailyReward {
                kind: "xray_ticket".into(),
                template_id: "STWAccoladeReward:xray_ticket".into(),
                label: format!("{} İçi Dışı Bir Bileti", def.vbucks),
                quantity: def.vbucks,
            });
        }
    }
    if def.has_xp {
        out.push(StwDailyReward {
            kind: "xp".into(),
            template_id: "STWAccoladeReward:stwaccolade_quest_general_daily".into(),
            label: "Savaş Bileti Tecrübesi".into(),
            quantity: 1,
        });
    }
    out
}

pub fn parse_daily_quests_from_profile(
    account_id: &str,
    display_name: &str,
    avatar_url: Option<String>,
    profile: &Value,
) -> AccountDailyQuests {
    parse_daily_quests_from_profile_with_backpack(account_id, display_name, avatar_url, profile, None)
}

pub fn parse_daily_quests_from_profile_with_backpack(
    account_id: &str,
    display_name: &str,
    avatar_url: Option<String>,
    profile: &Value,
    theater0_profile: Option<&Value>,
) -> AccountDailyQuests {
    let data = stw_data();

    let base_level = profile
        .pointer("/stats/attributes/node_costs/homebase_node_default_page/Token:homebasepoints")
        .and_then(|v| v.as_i64());

    if base_level.is_none() {
        return AccountDailyQuests {
            account_id: account_id.to_string(),
            display_name: display_name.to_string(),
            avatar_url,
            has_stw: false,
            is_founder: false,
            base_level: None,
            power: None,
            daily_rerolls: 0,
            pinned_quests: Vec::new(),
            active_quests: Vec::new(),
            error: Some("Bu hesapta Dünyayı Kurtar bulunmuyor".into()),
        };
    }

    let cached_bp = if theater0_profile.is_none() {
        get_cached_theater0_top_pls(account_id)
    } else {
        None
    };
    let power = Some(calculate_stw_power_level(
        profile,
        theater0_profile,
        cached_bp.as_deref(),
    ));

    let items = profile.get("items").and_then(|v| v.as_object());

    // Exact founder detection: Quest:foundersquest_* (matching api.php) OR Token:receivemtxcurrency
    let mut is_founder = false;
    if let Some(map) = items {
        for item in map.values() {
            if let Some(tid) = item.get("templateId").and_then(|v| v.as_str()) {
                if tid.starts_with("Quest:foundersquest_")
                    || tid.eq_ignore_ascii_case("Token:receivemtxcurrency")
                {
                    is_founder = true;
                    break;
                }
            }
        }
    }

    let daily_rerolls = profile
        .pointer("/stats/attributes/quest_manager/dailyQuestRerolls")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    let pinned_quests: Vec<String> = profile
        .pointer("/stats/attributes/client_settings/pinnedQuestInstances")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let pinned_set: HashSet<&str> = pinned_quests.iter().map(|s| s.as_str()).collect();

    let mut active_quests = Vec::new();
    if let Some(map) = items {
        for (quest_id, item) in map {
            let Some(tid) = item.get("templateId").and_then(|v| v.as_str()) else {
                continue;
            };
            let is_daily = tid.starts_with("Quest:daily_");
            let is_founder_quest = tid.starts_with("Quest:foundersquest_");
            if !is_daily && !is_founder_quest {
                continue;
            }
            let state = item
                .pointer("/attributes/quest_state")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if state != "Active" {
                continue;
            }

            let mut completion = 0_i64;
            if let Some(attrs) = item.get("attributes").and_then(|v| v.as_object()) {
                for (k, v) in attrs {
                    if k.starts_with("completion_") {
                        completion = v.as_i64().unwrap_or(0);
                        break;
                    }
                }
            }

            let quest_key = tid
                .strip_prefix("Quest:")
                .unwrap_or(tid)
                .to_ascii_lowercase();

            let (quest_name, target, rewards) = if let Some(def) = data.daily_quests.get(&quest_key)
            {
                (
                    def.name.clone(),
                    def.count,
                    build_quest_rewards(def, is_founder),
                )
            } else {
                // Graceful fallback for any newly released STW daily quest
                let fallback_def = DailyQuestDef {
                    name: humanize_quest_key(&quest_key),
                    count: 0,
                    gold: if is_daily { 250 } else { 0 },
                    vbucks: if is_daily { 100 } else { 0 },
                    has_xp: is_daily,
                };
                (
                    fallback_def.name.clone(),
                    fallback_def.count,
                    build_quest_rewards(&fallback_def, is_founder),
                )
            };

            active_quests.push(StwDailyQuestItem {
                quest_id: quest_id.clone(),
                template_id: tid.to_string(),
                quest_name,
                completion,
                target,
                is_pinned: pinned_set.contains(quest_id.as_str()),
                is_founder_quest,
                rewards,
            });
        }
    }

    active_quests.sort_by(|a, b| {
        b.is_pinned
            .cmp(&a.is_pinned)
            .then_with(|| a.is_founder_quest.cmp(&b.is_founder_quest))
            .then_with(|| a.quest_name.cmp(&b.quest_name))
    });

    AccountDailyQuests {
        account_id: account_id.to_string(),
        display_name: display_name.to_string(),
        avatar_url,
        has_stw: true,
        is_founder,
        base_level,
        power,
        daily_rerolls,
        pinned_quests,
        active_quests,
        error: None,
    }
}

pub async fn fetch_account_daily_quests(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<AccountDailyQuests> {
    let body = query_campaign_with_refresh(http, account, true).await?;
    let profile = extract_profile(&body).ok_or_else(|| LauncherError::EpicApi {
        status: 500,
        message: "Campaign profil verisi bulunamadı.".into(),
    })?;
    let has_stw = profile
        .pointer("/stats/attributes/node_costs/homebase_node_default_page/Token:homebasepoints")
        .and_then(|v| v.as_i64())
        .is_some();
    let theater0_prof = if has_stw {
        let tok = ensure_token(http, account).await.ok();
        match tok {
            Some(t) => fetch_theater0_profile_opt(http, &t, &account.account_id).await,
            None => None,
        }
    } else {
        None
    };
    Ok(parse_daily_quests_from_profile_with_backpack(
        &account.account_id,
        &account.display_name,
        account.avatar_url.clone(),
        profile,
        theater0_prof.as_ref(),
    ))
}

pub async fn fetch_all_accounts_daily_quests(
    http: &reqwest::Client,
    accounts: Vec<StoredAccount>,
) -> (Vec<AccountDailyQuests>, Vec<StoredAccount>) {
    let futs = accounts.into_iter().map(|mut acc| {
        let http = http.clone();
        async move {
            let res = fetch_account_daily_quests(&http, &mut acc).await;
            let entry = match res {
                Ok(q) => q,
                Err(e) => AccountDailyQuests {
                    account_id: acc.account_id.clone(),
                    display_name: acc.display_name.clone(),
                    avatar_url: acc.avatar_url.clone(),
                    has_stw: false,
                    is_founder: false,
                    base_level: None,
                    power: None,
                    daily_rerolls: 0,
                    pinned_quests: Vec::new(),
                    active_quests: Vec::new(),
                    error: Some(e.to_string()),
                },
            };
            (entry, acc)
        }
    });

    let results = join_all(futs).await;
    let mut entries = Vec::with_capacity(results.len());
    let mut updated = Vec::with_capacity(results.len());
    for (entry, acc) in results {
        entries.push(entry);
        updated.push(acc);
    }
    (entries, updated)
}

pub async fn reroll_daily_quest(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    quest_id: &str,
) -> Result<AccountDailyQuests> {
    let account_id = account.account_id.clone();
    let mut token = ensure_token(http, account).await?;
    let payload = json!({ "questId": quest_id });

    match mcp_campaign_action(
        http,
        &token,
        &account_id,
        "FortRerollDailyQuest",
        payload.clone(),
    )
    .await
    {
        Ok(_) => {}
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            token = ensure_eg1_token(http, account, true).await?;
            mcp_campaign_action(http, &token, &account_id, "FortRerollDailyQuest", payload).await?;
        }
        Err(e) => return Err(e),
    }

    fetch_account_daily_quests(http, account).await
}

pub async fn set_pinned_quests(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    quest_ids: Vec<String>,
) -> Result<AccountDailyQuests> {
    let account_id = account.account_id.clone();
    let mut token = ensure_token(http, account).await?;
    let payload = json!({ "pinnedQuestIds": quest_ids });

    match mcp_campaign_action(
        http,
        &token,
        &account_id,
        "SetPinnedQuests",
        payload.clone(),
    )
    .await
    {
        Ok(_) => {}
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            token = ensure_eg1_token(http, account, true).await?;
            mcp_campaign_action(http, &token, &account_id, "SetPinnedQuests", payload).await?;
        }
        Err(e) => return Err(e),
    }

    fetch_account_daily_quests(http, account).await
}

/// Sends `ClientQuestLogin` to BOTH `campaign` (STW) and `athena` (BR) profiles for a single
/// account (matching `nexusbot.py` `refresh_profile` in `/kış-festivali`), ensuring daily
/// quests & event login rewards register immediately when the launcher opens.
pub async fn client_quest_login_account(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<()> {
    let account_id = account.account_id.clone();
    let mut token = ensure_token(http, account).await?;

    let send_both = |tok: String| {
        let http = http.clone();
        let acc_id = account_id.clone();
        async move {
            let camp_url = format!(
                "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{acc_id}/client/ClientQuestLogin?profileId=campaign"
            );
            let ath_url = format!(
                "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{acc_id}/client/ClientQuestLogin?profileId=athena"
            );
            let (c_res, a_res) = tokio::join!(
                http.post(&camp_url)
                    .header("Authorization", format!("bearer {tok}"))
                    .header("Content-Type", "application/json")
                    .json(&json!({}))
                    .timeout(Duration::from_secs(15))
                    .send(),
                http.post(&ath_url)
                    .header("Authorization", format!("bearer {tok}"))
                    .header("Content-Type", "application/json")
                    .json(&json!({}))
                    .timeout(Duration::from_secs(15))
                    .send()
            );
            (c_res, a_res)
        }
    };

    let (c_res, a_res) = send_both(token.clone()).await;
    let needs_refresh = matches!(&c_res, Ok(r) if r.status().as_u16() == 401)
        || matches!(&a_res, Ok(r) if r.status().as_u16() == 401);
    if needs_refresh {
        token = ensure_eg1_token(http, account, true).await?;
        let _ = send_both(token).await;
    }
    Ok(())
}

/// Runs `ClientQuestLogin` (`campaign` + `athena`) in parallel across all connected valid accounts.
pub async fn run_startup_quest_login_all(
    http: &reqwest::Client,
    accounts: Vec<StoredAccount>,
) -> Vec<StoredAccount> {
    let futs = accounts.into_iter().map(|mut acc| {
        let http = http.clone();
        async move {
            if acc.session_valid {
                let _ = client_quest_login_account(&http, &mut acc).await;
            }
            acc
        }
    });
    join_all(futs).await
}

// ── 2. STW Map Alerts (Live Epic world/info + bot.withsay.com fallback) ──────

pub(crate) fn resolve_theater_name_tr(theater_id: &str, raw_display: Option<&str>) -> String {
    let data = stw_data();
    data.theaters
        .get(theater_id)
        .cloned()
        .or_else(|| {
            raw_display
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| "Bilinmeyen Bölge".into())
}

pub(crate) fn lookup_difficulty_power_level(row_name: &str) -> Option<i32> {
    stw_data().difficulties.get(row_name).copied()
}

pub(crate) fn resolve_zone_theme_tr(theme_path: &str) -> String {
    let data = stw_data();
    let file_part = theme_path.rsplit('/').next().unwrap_or(theme_path);
    let core = file_part
        .split('.')
        .next()
        .unwrap_or(file_part)
        .to_ascii_lowercase();
    let stripped = core
        .trim_start_matches("bp_zt_")
        .trim_start_matches("zt_")
        .replace('_', "");

    if let Some(tr) = data.zone_themes.get(&stripped) {
        return tr.clone();
    }
    if let Some(tr) = data.zone_themes.get(&core) {
        return tr.clone();
    }
    // Check substring match (e.g., `thecity_autumn` -> `thecity` or `ghosttown` -> `ghosttown`)
    let mut best: Option<(&str, &str)> = None;
    for (k, v) in &data.zone_themes {
        if stripped.contains(k.as_str()) && best.map(|(bk, _)| k.len() > bk.len()).unwrap_or(true) {
            best = Some((k.as_str(), v.as_str()));
        }
    }
    if let Some((_, tr)) = best {
        return tr.to_string();
    }

    // Fallback: readable title case (matching api.php line 937)
    core.trim_start_matches("bp_zt_")
        .split('_')
        .filter(|s| !s.is_empty())
        .map(|w| {
            let mut ch = w.chars();
            match ch.next() {
                Some(c) => format!("{}{}", c.to_uppercase(), ch.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn resolve_mission_name_tr(gen_name: &str) -> String {
    let data = stw_data();
    for (key, tr) in &data.missions {
        if gen_name.contains(key.as_str()) {
            return tr.clone();
        }
    }
    let gen_low = gen_name.to_ascii_lowercase();
    for (key, tr) in &data.missions {
        if gen_low.contains(&key.to_ascii_lowercase()) {
            return tr.clone();
        }
    }
    "Bilinmeyen Görev".into()
}

fn resolve_reward_name_tr(item_type: &str) -> String {
    let data = stw_data();
    let low = item_type.to_ascii_lowercase();
    if let Some(name) = data.rewards.get(&low) {
        return name.clone();
    }
    if let Some((_, core)) = low.split_once(':') {
        if let Some(name) = data.rewards.get(core) {
            return name.clone();
        }
        // Fallback readable formatting for hero/schematic/survivor cards
        if low.starts_with("hero:") {
            return "Kahraman".into();
        }
        if low.starts_with("schematic:") {
            return "Şema".into();
        }
        if low.starts_with("worker:") {
            return "Felaketzede".into();
        }
        if low.starts_with("defender:") {
            return "Savunmacı".into();
        }
        return core.replace('_', " ");
    }
    item_type.to_string()
}

fn resolve_modifier_tr(item_type: &str) -> String {
    let data = stw_data();
    let key = item_type
        .split_once(':')
        .map(|(_, r)| r)
        .unwrap_or(item_type)
        .to_ascii_lowercase();
    if let Some(tr) = data.modifiers.get(&key) {
        return tr.clone();
    }
    let cleaned = key.replace("enableitem", "").replace('_', " ");
    let mut ch = cleaned.chars();
    match ch.next() {
        Some(c) => format!("{}{}", c.to_uppercase(), ch.as_str()),
        None => cleaned,
    }
}

fn extract_claimed_alert_guids(profile: &Value) -> HashSet<String> {
    let mut set = HashSet::new();
    if let Some(arr) = profile
        .pointer("/stats/attributes/mission_alert_redemption_record/claimData")
        .and_then(|v| v.as_array())
    {
        for entry in arr {
            if let Some(guid) = entry.get("missionAlertId").and_then(|v| v.as_str()) {
                set.insert(guid.to_string());
            }
        }
    }
    set
}

pub fn parse_world_info_alerts(
    world_data: &Value,
    claimed_alert_guids: &HashSet<String>,
    checked_account_name: Option<String>,
) -> StwAlertsOverview {
    let data = stw_data();
    let empty_vec = Vec::new();
    let theaters = world_data
        .get("theaters")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty_vec);
    let missions_arr = world_data
        .get("missions")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty_vec);
    let alerts_arr = world_data
        .get("missionAlerts")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty_vec);

    // Map theaterId -> (Turkish theater name, tiles array)
    let mut theater_info: HashMap<&str, (String, Option<&Vec<Value>>)> = HashMap::new();
    for th in theaters {
        let Some(uid) = th.get("uniqueId").and_then(|v| v.as_str()) else {
            continue;
        };
        let display = data
            .theaters
            .get(uid)
            .cloned()
            .or_else(|| {
                th.get("displayName")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "Bilinmeyen Bölge".into());
        let tiles = th.get("tiles").and_then(|v| v.as_array());
        theater_info.insert(uid, (display, tiles));
    }

    // Index availableMissions by (theaterId, tileIndex) for O(1) lookup
    let mut mission_lookup: HashMap<(&str, i64), &Value> = HashMap::new();
    for mc in missions_arr {
        let Some(tid) = mc.get("theaterId").and_then(|v| v.as_str()) else {
            continue;
        };
        if let Some(avail) = mc.get("availableMissions").and_then(|v| v.as_array()) {
            for m in avail {
                if let Some(tidx) = m.get("tileIndex").and_then(|v| v.as_i64()) {
                    mission_lookup.insert((tid, tidx), m);
                }
            }
        }
    }

    let mut total_vbucks = 0_i64;
    let mut results = Vec::new();

    for container in alerts_arr {
        let Some(theater_id) = container.get("theaterId").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(avail_alerts) = container
            .get("availableMissionAlerts")
            .and_then(|v| v.as_array())
        else {
            continue;
        };

        for alert in avail_alerts {
            let rewards_raw = alert
                .pointer("/missionAlertRewards/items")
                .and_then(|v| v.as_array());
            let Some(rewards_items) = rewards_raw else {
                continue;
            };

            let mut alert_vbucks = 0_i64;
            for item in rewards_items {
                let itype = item.get("itemType").and_then(|v| v.as_str()).unwrap_or("");
                if itype.to_ascii_lowercase().contains("mtx") {
                    alert_vbucks += item.get("quantity").and_then(|v| v.as_i64()).unwrap_or(0);
                }
            }
            if alert_vbucks <= 0 {
                continue;
            }

            let tile_index = alert.get("tileIndex").and_then(|v| v.as_i64()).unwrap_or(-1);
            let Some(found_mission) = mission_lookup.get(&(theater_id, tile_index)) else {
                continue;
            };

            total_vbucks += alert_vbucks;

            let (theater_name, zone_theme) = match theater_info.get(theater_id) {
                Some((tname, tiles_opt)) => {
                    let zt = tiles_opt
                        .and_then(|tiles| tiles.get(tile_index as usize))
                        .and_then(|tile| tile.get("zoneTheme"))
                        .and_then(|v| v.as_str())
                        .map(resolve_zone_theme_tr)
                        .unwrap_or_default();
                    (tname.clone(), zt)
                }
                None => ("Bilinmeyen Bölge".into(), String::new()),
            };

            let row_name = found_mission
                .pointer("/missionDifficultyInfo/rowName")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (power_level, power_level_num) = match data.difficulties.get(row_name) {
                Some(&pl) => (pl.to_string(), pl),
                None => ("??".into(), 999),
            };

            let gen_name = found_mission
                .get("missionGenerator")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let mission_name = resolve_mission_name_tr(gen_name);

            let mut formatted_rewards = Vec::new();
            for rw in rewards_items {
                let rtype = rw.get("itemType").and_then(|v| v.as_str()).unwrap_or("");
                let rqty = rw.get("quantity").and_then(|v| v.as_i64()).unwrap_or(0);
                let is_vbuck = rtype.to_ascii_lowercase().contains("mtx");
                formatted_rewards.push(StwAlertReward {
                    name: resolve_reward_name_tr(rtype),
                    item_type: rtype.to_string(),
                    quantity: rqty,
                    is_vbuck,
                });
            }

            let mut modifiers = Vec::new();
            if let Some(mods) = alert
                .pointer("/missionAlertModifiers/items")
                .and_then(|v| v.as_array())
            {
                for m in mods {
                    if let Some(itype) = m.get("itemType").and_then(|v| v.as_str()) {
                        modifiers.push(resolve_modifier_tr(itype));
                    }
                }
            }

            let alert_guid = alert
                .get("missionAlertGuid")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let is_completed = !alert_guid.is_empty() && claimed_alert_guids.contains(&alert_guid);

            results.push(StwAlertMission {
                alert_guid,
                theater: theater_name,
                zone_theme,
                power_level,
                power_level_num,
                mission_name,
                vbucks: alert_vbucks,
                rewards: formatted_rewards,
                modifiers,
                is_completed,
            });
        }
    }

    results.sort_by(|a, b| {
        a.power_level_num
            .cmp(&b.power_level_num)
            .then_with(|| a.theater.cmp(&b.theater))
    });

    StwAlertsOverview {
        total_vbucks,
        missions: results,
        source: "epic_live".into(),
        fetched_at: chrono::Utc::now().to_rfc3339(),
        checked_account_name,
    }
}

async fn fetch_fallback_site_alerts(http: &reqwest::Client) -> Result<StwAlertsOverview> {
    let resp = http
        .get("https://bot.withsay.com/api/stw/alerts")
        .timeout(Duration::from_secs(12))
        .send()
        .await?;

    if !resp.status().is_success() {
        return Err(LauncherError::Network(resp.error_for_status().unwrap_err()));
    }
    let body: Value = resp.json().await?;
    let total_vbucks = body
        .get("total_vbucks")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let mut missions = Vec::new();
    if let Some(arr) = body.get("missions").and_then(|v| v.as_array()) {
        for (idx, m) in arr.iter().enumerate() {
            let theater = m
                .get("theater")
                .and_then(|v| v.as_str())
                .unwrap_or("Bilinmeyen Bölge")
                .to_string();
            let zone_theme = m
                .get("zone_theme")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let pl_str = match m.get("power_level") {
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::String(s)) => s.clone(),
                _ => "??".into(),
            };
            let pl_num = pl_str.parse::<i32>().unwrap_or(999);
            let mission_name = m
                .get("mission_name")
                .and_then(|v| v.as_str())
                .unwrap_or("Bilinmeyen Görev")
                .to_string();

            let mut rewards = Vec::new();
            let mut vbucks = 0_i64;
            if let Some(rarr) = m.get("rewards").and_then(|v| v.as_array()) {
                for r in rarr {
                    let is_vbuck = r.get("is_vbuck").and_then(|v| v.as_bool()).unwrap_or(false);
                    let qty = r.get("quantity").and_then(|v| v.as_i64()).unwrap_or(0);
                    if is_vbuck {
                        vbucks += qty;
                    }
                    rewards.push(StwAlertReward {
                        name: r
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        item_type: String::new(),
                        quantity: qty,
                        is_vbuck,
                    });
                }
            }
            let modifiers = m
                .get("modifiers")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();

            missions.push(StwAlertMission {
                alert_guid: format!("site_{idx}"),
                theater,
                zone_theme,
                power_level: pl_str,
                power_level_num: pl_num,
                mission_name,
                vbucks,
                rewards,
                modifiers,
                is_completed: false,
            });
        }
    }

    Ok(StwAlertsOverview {
        total_vbucks,
        missions,
        source: "nexus_api".into(),
        fetched_at: chrono::Utc::now().to_rfc3339(),
        checked_account_name: None,
    })
}

pub async fn fetch_stw_mission_alerts(
    http: &reqwest::Client,
    account: Option<&mut StoredAccount>,
) -> Result<StwAlertsOverview> {
    if let Some(acc) = account {
        let mut token = match ensure_token(http, acc).await {
            Ok(t) => t,
            Err(_) => return fetch_fallback_site_alerts(http).await,
        };
        let world_url = format!("{FORTNITE_MCP_HOST}/fortnite/api/game/v2/world/info");
        let acc_id = acc.account_id.clone();

        let (world_res, campaign_res) = tokio::join!(
            http.get(&world_url)
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept-Language", "tr")
                .timeout(Duration::from_secs(20))
                .send(),
            mcp_campaign_action(http, &token, &acc_id, "QueryProfile", json!({}))
        );

        let world_resp = match world_res {
            Ok(r) if r.status().as_u16() == 401 => {
                if let Ok(fresh) = ensure_eg1_token(http, acc, true).await {
                    token = fresh;
                    http.get(&world_url)
                        .header("Authorization", format!("Bearer {token}"))
                        .header("Accept-Language", "tr")
                        .timeout(Duration::from_secs(20))
                        .send()
                        .await
                        .ok()
                } else {
                    None
                }
            }
            Ok(r) if r.status().is_success() => Some(r),
            _ => None,
        };

        if let Some(resp) = world_resp {
            if resp.status().is_success() {
                if let Ok(world_json) = resp.json::<Value>().await {
                    let claimed = campaign_res
                        .ok()
                        .and_then(|v| extract_profile(&v).map(extract_claimed_alert_guids))
                        .unwrap_or_default();
                    return Ok(parse_world_info_alerts(
                        &world_json,
                        &claimed,
                        Some(acc.display_name.clone()),
                    ));
                }
            }
        }
    }

    fetch_fallback_site_alerts(http).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_stw_data_loads_and_resolves_quests() {
        let d = stw_data();
        assert!(d.daily_quests.len() >= 180);
        assert!(d.difficulties.len() >= 250);
        assert_eq!(
            d.daily_quests["daily_destroybears"].name,
            "Günlük Yok Etme (Oyuncak Ayı)"
        );
        assert_eq!(d.daily_quests["daily_destroybears"].count, 8);
        assert_eq!(d.daily_quests["daily_destroybears"].vbucks, 100);
    }

    #[test]
    fn daily_quests_swap_vbucks_for_xray_ticket_when_not_founder() {
        let base_profile = |founder: bool| {
            let mut items = serde_json::Map::new();
            items.insert(
                "q_1".into(),
                json!({
                    "templateId": "Quest:daily_destroybears",
                    "attributes": {
                        "quest_state": "Active",
                        "completion_destroy_bears": 5
                    }
                }),
            );
            if founder {
                items.insert(
                    "f_1".into(),
                    json!({
                        "templateId": "Quest:foundersquest_getrewards_0_1",
                        "attributes": { "quest_state": "Claimed" }
                    }),
                );
            }
            json!({
                "stats": {
                    "attributes": {
                        "node_costs": {
                            "homebase_node_default_page": { "Token:homebasepoints": 130 }
                        },
                        "quest_manager": { "dailyQuestRerolls": 1 },
                        "client_settings": { "pinnedQuestInstances": ["q_1"] }
                    }
                },
                "items": items
            })
        };

        let founder_res = parse_daily_quests_from_profile("acc1", "FounderUser", None, &base_profile(true));
        assert!(founder_res.has_stw);
        assert!(founder_res.is_founder);
        assert_eq!(founder_res.daily_rerolls, 1);
        assert_eq!(founder_res.active_quests.len(), 1);
        assert!(founder_res.active_quests[0].is_pinned);
        assert_eq!(founder_res.active_quests[0].completion, 5);
        assert_eq!(founder_res.active_quests[0].target, 8);
        assert!(founder_res.active_quests[0]
            .rewards
            .iter()
            .any(|r| r.kind == "vbucks" && r.quantity == 100));

        let std_res = parse_daily_quests_from_profile("acc2", "StdUser", None, &base_profile(false));
        assert!(std_res.has_stw);
        assert!(!std_res.is_founder);
        assert!(std_res.active_quests[0]
            .rewards
            .iter()
            .any(|r| r.kind == "xray_ticket" && r.quantity == 100));
        assert!(!std_res.active_quests[0]
            .rewards
            .iter()
            .any(|r| r.kind == "vbucks"));
    }

    #[test]
    fn world_info_alerts_parse_vbucks_pl_and_completion() {
        let world = json!({
            "theaters": [{
                "uniqueId": "D9A801C5444D1C74D1B7DAB5C7C12C5B",
                "displayName": "Twine Peaks",
                "tiles": [
                    { "zoneTheme": "/Game/World/ZoneThemes/BP_ZT_TheCity.BP_ZT_TheCity_C" }
                ]
            }],
            "missions": [{
                "theaterId": "D9A801C5444D1C74D1B7DAB5C7C12C5B",
                "availableMissions": [{
                    "tileIndex": 0,
                    "missionGenerator": "/Game/World/MissionGens/MissionGen_RetrieveTheData_T04.MissionGen_RetrieveTheData_T04_C",
                    "missionDifficultyInfo": { "rowName": "Theater_Start_Zone3" }
                }]
            }],
            "missionAlerts": [{
                "theaterId": "D9A801C5444D1C74D1B7DAB5C7C12C5B",
                "availableMissionAlerts": [{
                    "missionAlertGuid": "ALERT-GUID-1",
                    "tileIndex": 0,
                    "missionAlertRewards": {
                        "items": [
                            { "itemType": "AccountResource:currency_mtxswap", "quantity": 40 },
                            { "itemType": "AccountResource:reagent_c_t01", "quantity": 64 }
                        ]
                    },
                    "missionAlertModifiers": {
                        "items": [
                            { "itemType": "GameplayModifier:minibossenableprimarymissionitem" }
                        ]
                    }
                }]
            }]
        });

        let mut claimed = HashSet::new();
        claimed.insert("ALERT-GUID-1".to_string());

        let overview = parse_world_info_alerts(&world, &claimed, Some("Withsay".into()));
        assert_eq!(overview.total_vbucks, 40);
        assert_eq!(overview.missions.len(), 1);
        let m = &overview.missions[0];
        assert_eq!(m.theater, "Dikiz Tepeler");
        assert_eq!(m.zone_theme, "Şehir");
        assert_eq!(m.mission_name, "Verileri Al");
        assert_eq!(m.power_level, "5");
        assert!(m.is_completed);
        assert!(m.rewards.iter().any(|r| r.name == "Saf Yağmur Damlası" && r.quantity == 64));
        assert_eq!(m.modifiers, vec!["Destansı Mini-Boss"]);
    }

    #[test]
    fn calculates_v44_stw_power_level_with_survivors_heroes_and_backpack() {
        let campaign = json!({
            "stats": {
                "attributes": {
                    "level": 284,
                    "selected_hero_loadout": "loadout-1"
                }
            },
            "items": {
                "s1": { "templateId": "Stat:fortitude", "quantity": 2420 },
                "s2": { "templateId": "Stat:offense", "quantity": 2420 },
                "s3": { "templateId": "Stat:resistance", "quantity": 2420 },
                "s4": { "templateId": "Stat:technology", "quantity": 2420 },
                "w0": {
                    "templateId": "Worker:managerexplorer_sr_eagle_t05",
                    "attributes": {
                        "squad_id": "squad_attribute_scavenging_scoutingparty",
                        "squad_slot_idx": 0,
                        "level": 50,
                        "personality": "Homebase.Worker.Personality.IsAdventurous",
                        "managerSynergy": "Homebase.Manager.IsExplorer"
                    }
                },
                "w1": {
                    "templateId": "Worker:workerbasic_sr_t05",
                    "attributes": {
                        "squad_id": "squad_attribute_scavenging_scoutingparty",
                        "squad_slot_idx": 1,
                        "level": 50,
                        "personality": "Homebase.Worker.Personality.IsAdventurous"
                    }
                },
                "loadout-1": {
                    "templateId": "CampaignHeroLoadout:defaultloadout",
                    "attributes": {
                        "loadout_index": 0,
                        "crew_members": {
                            "commanderslot": "h0",
                            "followerslot1": "h1",
                            "followerslot2": "h2",
                            "followerslot3": "h3",
                            "followerslot4": "h4",
                            "followerslot5": "h5"
                        }
                    }
                },
                "h0": { "templateId": "Hero:hid_ninja_035_f_cupid_sr_t05", "attributes": { "level": 54 } },
                "h1": { "templateId": "Hero:hid_outlander_029_sr_t05", "attributes": { "level": 50 } },
                "h2": { "templateId": "Hero:hid_ninja_023_sr_t05", "attributes": { "level": 50 } },
                "h3": { "templateId": "Hero:hid_ninja_sony_sr_t04", "attributes": { "level": 40 } },
                "h4": { "templateId": "Hero:hid_ninja_026_sr_t04", "attributes": { "level": 40 } },
                "h5": { "templateId": "Hero:hid_ninja_myth02_sr_t05", "attributes": { "level": 50 } }
            }
        });
        let theater0 = json!({
            "items": {
                "b1": { "templateId": "Weapon:wid_assault_auto_founders_sr_crystal_t05", "attributes": { "level": 60 } },
                "b2": { "templateId": "Weapon:wid_sniper_neon_bow_sr_crystal_t05", "attributes": { "level": 60 } },
                "b3": { "templateId": "Weapon:wid_assault_auto_founders_sr_crystal_t05", "attributes": { "level": 60 } }
            }
        });

        let pl = calculate_stw_power_level(&campaign, Some(&theater0), None);
        assert_eq!(pl.commander_loadout_rating, 131.32);
        assert_eq!(pl.backpack_rating, 144.0);
        // 2420 + 270 (synergized mythic lead) + 138 (matched legendary survivor) = 2828
        assert_eq!(pl.fort_resistance, 2828);
        assert!(pl.power_level > 60.0 && pl.power_level < 120.0);
    }

    #[tokio::test]
    #[ignore = "Requires live network + local Nexus Launcher vault"]
    async fn live_stw_power_level_all_vault_accounts() {
        let storage = crate::storage::StorageManager::new().expect("storage");
        let vault = storage.load_vault().expect("vault");
        let http = crate::epic::build_http_client();
        for acc_id in &vault.order {
            let Some(mut acc) = vault.accounts.get(acc_id).cloned() else {
                continue;
            };
            let dq = fetch_account_daily_quests(&http, &mut acc)
                .await
                .expect("fetch_account_daily_quests");
            let stw = crate::epic::fortnite::fetch_stw_profile(&http, &mut acc).await;
            let stw_ok = stw.as_ref().ok();
            println!(
                "LIVE_ACC={} has_stw={} stw_access={:?} cmd={:?} days={:?} zones={:?} armory={:?} founder={} base_lvl={:?} dq_pl={:?} stw_pl={:?}",
                acc.display_name,
                dq.has_stw,
                stw_ok.map(|s| s.has_access),
                stw_ok.map(|s| s.commander_level),
                stw_ok.map(|s| s.days_logged),
                stw_ok.map(|s| s.zones_completed),
                stw_ok.map(|s| s.armory_count),
                dq.is_founder,
                dq.base_level,
                dq.power.as_ref().map(|p| (
                    p.power_level,
                    p.homebase_rating,
                    p.commander_loadout_rating,
                    p.backpack_rating,
                    p.rating_delta,
                )),
                stw_ok.and_then(|s| s.power.as_ref()).map(|p| p.power_level),
            );
            if acc.display_name.eq_ignore_ascii_case("HelloKitty-Umut") {
                let p = dq.power.expect("HelloKitty-Umut must have STW power breakdown");
                assert!(
                    (p.power_level - 125.67).abs() < 0.2,
                    "Expected HelloKitty-Umut ~125.67, got {}",
                    p.power_level
                );
            }
        }
    }
}
