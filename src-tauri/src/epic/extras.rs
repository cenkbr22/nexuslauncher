use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, TimeZone, Utc};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;

use crate::epic::auth::{ensure_eg1_token, ensure_launcher_token};
use crate::epic::stw::client_quest_login_account;
use crate::epic::{ACCOUNT_SERVICE_HOST, FORTNITE_MCP_HOST, IOS_CLIENT_BASIC_AUTH};
use crate::error::{LauncherError, Result};
use crate::storage::StoredAccount;

// ── 1. Live Fortnite Server Status (Lightswitch + StatusPage + Nitestats) ───

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FortniteServerStatus {
    /// `"UP"` | `"DOWN"` | `"UNKNOWN"`
    pub status: String,
    pub message: Option<String>,
    pub source: String,
    pub checked_at: String,
}

struct LightswitchTokenCache {
    token: Option<(String, Instant)>,
}

static LIGHTSWITCH_CACHE: OnceLock<AsyncMutex<LightswitchTokenCache>> = OnceLock::new();

fn lightswitch_cache() -> &'static AsyncMutex<LightswitchTokenCache> {
    LIGHTSWITCH_CACHE.get_or_init(|| AsyncMutex::new(LightswitchTokenCache { token: None }))
}

async fn get_client_credentials_token(http: &reqwest::Client, force: bool) -> Option<String> {
    let mut guard = lightswitch_cache().lock().await;
    if !force {
        if let Some((ref tok, fetched_at)) = guard.token {
            if fetched_at.elapsed() < Duration::from_secs(3600) {
                return Some(tok.clone());
            }
        }
    }

    let url = format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token");
    let resp = http
        .post(&url)
        .header("Authorization", format!("basic {IOS_CLIENT_BASIC_AUTH}"))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&[("grant_type", "client_credentials")])
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    let tok = body.get("access_token")?.as_str()?.to_string();
    guard.token = Some((tok.clone(), Instant::now()));
    Some(tok)
}

pub async fn fetch_fortnite_server_status(http: &reqwest::Client) -> FortniteServerStatus {
    let checked_at = Utc::now().to_rfc3339();

    // 1. Official Epic Games Lightswitch API (exact nexusbot.py logic)
    for attempt in 0..2 {
        if let Some(tok) = get_client_credentials_token(http, attempt == 1).await {
            let ls_url = "https://lightswitch-public-service-prod06.ol.epicgames.com/lightswitch/api/service/bulk/status?serviceId=Fortnite";
            if let Ok(resp) = http
                .get(ls_url)
                .header("Authorization", format!("bearer {tok}"))
                .timeout(Duration::from_secs(8))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(Value::Array(arr)) = resp.json::<Value>().await {
                        if let Some(first) = arr.first() {
                            if let Some(st) = first.get("status").and_then(|v| v.as_str()) {
                                if st == "UP" || st == "DOWN" {
                                    let msg = first
                                        .get("message")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.trim().is_empty())
                                        .map(|s| s.to_string());
                                    return FortniteServerStatus {
                                        status: st.to_string(),
                                        message: msg,
                                        source: "epic_lightswitch".into(),
                                        checked_at,
                                    };
                                }
                            }
                        }
                    }
                } else if resp.status().as_u16() == 401 && attempt == 0 {
                    continue;
                }
            }
        }
        break;
    }

    // 2. Fallback: Official status.epicgames.com Summary API
    if let Ok(resp) = http
        .get("https://status.epicgames.com/api/v2/summary.json")
        .timeout(Duration::from_secs(8))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(sp_data) = resp.json::<Value>().await {
                if let Some(comps) = sp_data.get("components").and_then(|v| v.as_array()) {
                    for comp in comps {
                        let name = comp
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim()
                            .to_ascii_lowercase();
                        if name == "fortnite" {
                            let c_status = comp
                                .get("status")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_ascii_lowercase();
                            let mapped = match c_status.as_str() {
                                "operational" => Some("UP"),
                                "under_maintenance" | "major_outage" | "partial_outage" => {
                                    Some("DOWN")
                                }
                                _ => None,
                            };
                            if let Some(st) = mapped {
                                return FortniteServerStatus {
                                    status: st.into(),
                                    message: comp
                                        .get("description")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.is_empty())
                                        .map(|s| s.to_string()),
                                    source: "epic_statuspage".into(),
                                    checked_at,
                                };
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Tertiary fallback: Nitestats Lightswitch
    if let Ok(resp) = http
        .get("https://api.nitestats.com/v1/epic/lightswitch")
        .timeout(Duration::from_secs(8))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(Value::Array(arr)) = resp.json::<Value>().await {
                if let Some(first) = arr.first() {
                    if let Some(st) = first.get("status").and_then(|v| v.as_str()) {
                        if st == "UP" || st == "DOWN" {
                            return FortniteServerStatus {
                                status: st.to_string(),
                                message: first
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.to_string()),
                                source: "nitestats".into(),
                                checked_at,
                            };
                        }
                    }
                }
            }
        }
    }

    FortniteServerStatus {
        status: "UNKNOWN".into(),
        message: Some("Sunucu durumuna ulaşılamadı.".into()),
        source: "none".into(),
        checked_at,
    }
}

// ── 2. Epic Rewards & Fortnite Crew Subscription (#4) ────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpicRewardsInfo {
    pub available: f64,
    pub pending: f64,
    pub currency: String,
    pub expiring_amount: f64,
    pub expiration_date: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrewSubscriptionInfo {
    pub is_active: bool,
    pub has_history: bool,
    pub auto_renew: bool,
    pub app_store: String,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub last_renewal_date: Option<String>,
    pub streak_months: i64,
    pub max_streak_12m: i64,
    pub total_months_owned: usize,
    pub renewal_tenure: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RewardsAndCrewSummary {
    pub account_id: String,
    pub display_name: String,
    pub rewards: EpicRewardsInfo,
    pub crew: CrewSubscriptionInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountRewardsEntry {
    pub account_id: String,
    pub rewards: EpicRewardsInfo,
}

async fn query_epic_rewards_with_token(
    http: &reqwest::Client,
    launcher_token: &str,
) -> std::result::Result<EpicRewardsInfo, (u16, String)> {
    let url = "https://accounts.epicgames.com/account/v2/reward-account?currency=TRY&locale=tr-TR";
    let resp = http
        .get(url)
        .header("Authorization", format!("Bearer {launcher_token}"))
        .header(
            "Cookie",
            format!("EPIC_BEARER_TOKEN={launcher_token}; EPIC_LOCALE_COOKIE=tr-TR"),
        )
        .header(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        )
        .header("Accept", "application/json, text/plain, */*")
        .header("Origin", "https://www.epicgames.com")
        .header("Referer", "https://www.epicgames.com/")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| (0_u16, e.to_string()))?;

    let status = resp.status().as_u16();
    if status != 200 {
        let body = resp.text().await.unwrap_or_default();
        return Err((status, format!("API Hatası ({status}): {}", &body[..body.len().min(120)])));
    }

    let data: Value = resp
        .json()
        .await
        .map_err(|e| (status, format!("JSON okuma hatası: {e}")))?;

    let avail_minor = data
        .pointer("/totalAvailableBalance/amount")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let pend_minor = data
        .pointer("/totalPendingBalance/amount")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let currency = data
        .pointer("/totalAvailableBalance/currency")
        .and_then(|v| v.as_str())
        .unwrap_or("TRY")
        .to_string();
    let exp_minor = data
        .pointer("/soonestExpiringBalance/amount")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let exp_date = data
        .pointer("/soonestExpiringBalance/expirationDate")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    Ok(EpicRewardsInfo {
        available: avail_minor / 100.0,
        pending: pend_minor / 100.0,
        currency,
        expiring_amount: exp_minor / 100.0,
        expiration_date: exp_date,
        error: None,
    })
}

pub async fn fetch_epic_rewards(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> EpicRewardsInfo {
    let tok = match ensure_launcher_token(http, account, false).await {
        Ok(t) => t,
        Err(e) => {
            return EpicRewardsInfo {
                available: 0.0,
                pending: 0.0,
                currency: "TRY".into(),
                expiring_amount: 0.0,
                expiration_date: None,
                error: Some(e.to_string()),
            };
        }
    };

    match query_epic_rewards_with_token(http, &tok).await {
        Ok(info) => info,
        Err((401 | 403, _)) => match ensure_launcher_token(http, account, true).await {
            Ok(fresh) => match query_epic_rewards_with_token(http, &fresh).await {
                Ok(info) => info,
                Err((_, msg)) => EpicRewardsInfo {
                    available: 0.0,
                    pending: 0.0,
                    currency: "TRY".into(),
                    expiring_amount: 0.0,
                    expiration_date: None,
                    error: Some(msg),
                },
            },
            Err(e) => EpicRewardsInfo {
                available: 0.0,
                pending: 0.0,
                currency: "TRY".into(),
                expiring_amount: 0.0,
                expiration_date: None,
                error: Some(e.to_string()),
            },
        },
        Err((_, msg)) => EpicRewardsInfo {
            available: 0.0,
            pending: 0.0,
            currency: "TRY".into(),
            expiring_amount: 0.0,
            expiration_date: None,
            error: Some(msg),
        },
    }
}

fn parse_iso_utc(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

pub fn parse_crew_from_common_core(cc_profile: &Value, now_utc: DateTime<Utc>) -> CrewSubscriptionInfo {
    let attrs = cc_profile.pointer("/stats/attributes");
    let subs_arr: Vec<&Value> = attrs
        .and_then(|a| a.get("subscriptions"))
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().collect())
        .unwrap_or_default();

    let mut all_months: HashSet<(i32, u32)> = HashSet::new();

    if let Some(progs) = attrs
        .and_then(|a| a.pointer("/subs/progressables"))
        .and_then(|v| v.as_object())
    {
        for pdata in progs.values() {
            if let Some(acq) = pdata.get("acquiredDate").and_then(|v| v.as_str()) {
                if let Some(dt) = parse_iso_utc(acq) {
                    all_months.insert((dt.year(), dt.month()));
                }
            }
        }
    }

    for s in &subs_arr {
        if let (Some(st), Some(en)) = (
            s.get("subscriptionStartDate").and_then(|v| v.as_str()).and_then(parse_iso_utc),
            s.get("subscriptionEndDate").and_then(|v| v.as_str()).and_then(parse_iso_utc),
        ) {
            let mut y = st.year();
            let mut m = st.month();
            let (ey, em) = (en.year(), en.month());
            let mut guard = 0;
            while (y < ey || (y == ey && m <= em)) && guard < 240 {
                all_months.insert((y, m));
                if m == 12 {
                    y += 1;
                    m = 1;
                } else {
                    m += 1;
                }
                guard += 1;
            }
        }
        if s.get("autoRenewState").and_then(|v| v.as_str()) == Some("AutoRenewEnabled") {
            if let Some(edt) = s
                .get("subscriptionEndDate")
                .and_then(|v| v.as_str())
                .and_then(parse_iso_utc)
            {
                if (now_utc - edt).num_seconds() < 5 * 86400 {
                    all_months.insert((now_utc.year(), now_utc.month()));
                }
            }
        }
    }

    let mut sorted_subs = subs_arr.clone();
    let score = |s: &&Value| -> i64 {
        for k in [
            "subscriptionEndDate",
            "lastRenewalRewardDate",
            "subscriptionStartDate",
        ] {
            if let Some(dt) = s.get(k).and_then(|v| v.as_str()).and_then(parse_iso_utc) {
                return dt.timestamp();
            }
        }
        0
    };
    sorted_subs.sort_by_key(|s| std::cmp::Reverse(score(s)));

    let mut active_sub: Option<&Value> = None;
    for sub in &sorted_subs {
        let auto_rn = sub.get("autoRenewState").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(edt) = sub
            .get("subscriptionEndDate")
            .and_then(|v| v.as_str())
            .and_then(parse_iso_utc)
        {
            if edt > now_utc
                || (auto_rn == "AutoRenewEnabled" && (now_utc - edt).num_seconds() < 5 * 86400)
            {
                active_sub = Some(*sub);
                break;
            }
        }
    }
    if active_sub.is_none() {
        active_sub = sorted_subs.first().copied();
    }

    let mut is_active = false;
    let mut auto_renew = false;
    let mut app_store = "Bilinmiyor".to_string();
    let mut start_date = None;
    let mut end_date = None;
    let mut last_renewal_date = None;
    let mut streak_months = 0_i64;
    let mut renewal_tenure = None;

    if let Some(sub) = active_sub {
        let auto_str = sub
            .get("autoRenewState")
            .and_then(|v| v.as_str())
            .unwrap_or("AutoRenewDisabled");
        auto_renew = auto_str == "AutoRenewEnabled";
        app_store = sub
            .get("appStore")
            .and_then(|v| v.as_str())
            .unwrap_or("Bilinmiyor")
            .to_string();
        start_date = sub
            .get("subscriptionStartDate")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        last_renewal_date = sub
            .get("lastRenewalRewardDate")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        renewal_tenure = sub.get("renewalTenure").and_then(|v| v.as_i64());

        if let Some(edt_str) = sub.get("subscriptionEndDate").and_then(|v| v.as_str()) {
            if let Some(edt) = parse_iso_utc(edt_str) {
                if edt > now_utc {
                    is_active = true;
                    end_date = Some(edt.to_rfc3339());
                } else if auto_renew && (now_utc - edt).num_seconds() < 5 * 86400 {
                    is_active = true;
                    end_date = Some((edt + chrono::Duration::days(30)).to_rfc3339());
                } else {
                    end_date = Some(edt.to_rfc3339());
                }
            }
        }

        if is_active {
            all_months.insert((now_utc.year(), now_utc.month()));
            if let Some(sdt) = start_date.as_deref().and_then(parse_iso_utc) {
                streak_months = (((now_utc.year() - sdt.year()) * 12
                    + (now_utc.month() as i32 - sdt.month() as i32)
                    + 1) as i64)
                    .max(1);
                if let Some(ldt) = last_renewal_date.as_deref().and_then(parse_iso_utc) {
                    let l_streak = ((ldt.year() - sdt.year()) * 12
                        + (ldt.month() as i32 - sdt.month() as i32)
                        + 1) as i64;
                    streak_months = streak_months.max(l_streak);
                }
            }
        }
    }

    // Max consecutive streak in last 12 months
    let min_y = now_utc.year() - 1;
    let min_m = now_utc.month();
    let mut recent: Vec<(i32, u32)> = all_months
        .iter()
        .copied()
        .filter(|&(y, m)| {
            (y > min_y || (y == min_y && m >= min_m))
                && (y < now_utc.year() || (y == now_utc.year() && m <= now_utc.month()))
        })
        .collect();
    recent.sort();
    let mut max_streak_12m = 0_i64;
    let mut cur_run = 0_i64;
    for i in 0..recent.len() {
        if i == 0 {
            cur_run = 1;
        } else {
            let (y1, m1) = recent[i - 1];
            let (y2, m2) = recent[i];
            let next = (y1 == y2 && m2 == m1 + 1) || (y2 == y1 + 1 && m1 == 12 && m2 == 1);
            cur_run = if next { cur_run + 1 } else { 1 };
        }
        if cur_run > max_streak_12m {
            max_streak_12m = cur_run;
        }
    }

    CrewSubscriptionInfo {
        is_active,
        has_history: !subs_arr.is_empty() || !all_months.is_empty(),
        auto_renew,
        app_store,
        start_date,
        end_date,
        last_renewal_date,
        streak_months,
        max_streak_12m,
        total_months_owned: all_months.len(),
        renewal_tenure,
    }
}

pub async fn fetch_all_accounts_rewards(
    http: &reqwest::Client,
    accounts: Vec<StoredAccount>,
) -> (Vec<AccountRewardsEntry>, Vec<StoredAccount>) {
    let futs = accounts.into_iter().map(|mut acc| {
        let http = http.clone();
        async move {
            let rewards = fetch_epic_rewards(&http, &mut acc).await;
            let entry = AccountRewardsEntry {
                account_id: acc.account_id.clone(),
                rewards,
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

pub async fn fetch_rewards_and_crew(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<RewardsAndCrewSummary> {
    let mut eg1 = ensure_eg1_token(http, account, false).await?;
    let launcher_tok = ensure_launcher_token(http, account, false).await.ok();
    let account_id = account.account_id.clone();

    let cc_url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId=common_core&rvn=-1"
    );

    let rewards_fut = async {
        match launcher_tok {
            Some(ref t) => match query_epic_rewards_with_token(http, t).await {
                Ok(info) => info,
                Err((_, msg)) => EpicRewardsInfo {
                    available: 0.0,
                    pending: 0.0,
                    currency: "TRY".into(),
                    expiring_amount: 0.0,
                    expiration_date: None,
                    error: Some(msg),
                },
            },
            None => EpicRewardsInfo {
                available: 0.0,
                pending: 0.0,
                currency: "TRY".into(),
                expiring_amount: 0.0,
                expiration_date: None,
                error: Some("Launcher token alınamadı".into()),
            },
        }
    };

    let cc_fut = http
        .post(&cc_url)
        .header("Authorization", format!("Bearer {eg1}"))
        .header("Content-Type", "application/json")
        .json(&json!({}))
        .timeout(Duration::from_secs(20))
        .send();

    let (mut rewards, cc_resp_res) = tokio::join!(rewards_fut, cc_fut);

    if rewards
        .error
        .as_deref()
        .map(|s| s.contains("(401)") || s.contains("(403)"))
        .unwrap_or(false)
    {
        rewards = fetch_epic_rewards(http, account).await;
    }

    let cc_json: Value = match cc_resp_res {
        Ok(r) if r.status().is_success() => r.json().await?,
        Ok(r) if r.status().as_u16() == 401 => {
            eg1 = ensure_eg1_token(http, account, true).await?;
            let r2 = http
                .post(&cc_url)
                .header("Authorization", format!("Bearer {eg1}"))
                .header("Content-Type", "application/json")
                .json(&json!({}))
                .timeout(Duration::from_secs(20))
                .send()
                .await?;
            if !r2.status().is_success() {
                return Err(LauncherError::EpicApi {
                    status: r2.status().as_u16(),
                    message: "Common Core profili okunamadı.".into(),
                });
            }
            r2.json().await?
        }
        Ok(r) => {
            return Err(LauncherError::EpicApi {
                status: r.status().as_u16(),
                message: "Common Core profili okunamadı.".into(),
            })
        }
        Err(e) => return Err(e.into()),
    };

    let cc_profile = cc_json
        .pointer("/profileChanges/0/profile")
        .ok_or_else(|| LauncherError::EpicApi {
            status: 500,
            message: "Profil verisi bulunamadı.".into(),
        })?;

    let crew = parse_crew_from_common_core(cc_profile, Utc::now());

    Ok(RewardsAndCrewSummary {
        account_id: account.account_id.clone(),
        display_name: account.display_name.clone(),
        rewards,
        crew,
    })
}

// ── 3. Winterfest 2026 (S44) Single & Bulk Gift Unlocker (#5) ────────────────

#[derive(Debug, Clone, Copy)]
struct WinterfestCardDef {
    node_id: &'static str,
    code: &'static str,
    main_icon: &'static str,
    sub_icon: Option<&'static str>,
    tr_name: &'static str,
    tr_type: &'static str,
    tier: &'static str,
    req_claimed: usize,
}

const WINTERFEST_S44_CARDS: &[WinterfestCardDef] = &[
    WinterfestCardDef {
        node_id: "ERG.Node.A.1",
        code: "A1",
        main_icon: "Character_PatientBengal",
        sub_icon: None,
        tr_name: "Kapkaççı",
        tr_type: "Kıyafet",
        tier: "outfit",
        req_claimed: 4,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.2",
        code: "A2",
        main_icon: "Character_FoggySnug",
        sub_icon: None,
        tr_name: "Tıka Basa",
        tr_type: "Kıyafet",
        tier: "outfit",
        req_claimed: 8,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.3",
        code: "A3",
        main_icon: "MagpieReward_Snowman_Sprite",
        sub_icon: None,
        tr_name: "Snowbud",
        tr_type: "Büyücük",
        tier: "sprite",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.4",
        code: "A4",
        main_icon: "Backpack_GarlandBouquet",
        sub_icon: None,
        tr_name: "Kışlık Çanta",
        tr_type: "Sırt Süsü",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.5",
        code: "A5",
        main_icon: "Backpack_GarlandLeaves",
        sub_icon: None,
        tr_name: "Kar Tarayıcı",
        tr_type: "Sırt Süsü",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.6",
        code: "A6",
        main_icon: "Pickaxe_GarlandBouquet",
        sub_icon: None,
        tr_name: "Karlı Sopalar",
        tr_type: "Kazma",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.7",
        code: "A7",
        main_icon: "Pickaxe_GarlandLeaves",
        sub_icon: None,
        tr_name: "Naneli Şeker Tokmağı",
        tr_type: "Kazma",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.8",
        code: "A8",
        main_icon: "Glider_HolidayLlama",
        sub_icon: Some("MagpieReward_MorningBell_RunSaverGizmo_S44"),
        tr_name: "Yılbaşı Müjdecisi",
        tr_type: "Planör + Sonsuz Çapa",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.9",
        code: "A9",
        main_icon: "Contrail_SquallTunnel",
        sub_icon: Some("MagpieReward_MorningBell_RunSaverGizmo_S44"),
        tr_name: "Kış Yolcusu",
        tr_type: "Dalış İzi + Sonsuz Çapa",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.10",
        code: "A10",
        main_icon: "Wrap_GreenLobster",
        sub_icon: Some("MagpieReward_MorningBell_RunSaverGizmo_S44"),
        tr_name: "Winter Wrappings",
        tr_type: "Kaplama + Sonsuz Çapa",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.11",
        code: "A11",
        main_icon: "Spray_S44WinterFest",
        sub_icon: Some("MagpieReward_MorningBell_PortableCrateGizmo_S44"),
        tr_name: "Kapkaççı'nın Yürüyüşü",
        tr_type: "Sprey + Seyyar Sandık",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.12",
        code: "A12",
        main_icon: "Spray_S44WinterFest2",
        sub_icon: Some("MagpieReward_MorningBell_PortableCrateGizmo_S44"),
        tr_name: "Kış Esnekliği",
        tr_type: "Sprey + Seyyar Sandık",
        tier: "normal",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.A.13",
        code: "A13",
        main_icon: "SID_Placeholder_1025",
        sub_icon: Some("Spray_S44WinterFest3"),
        tr_name: "Deck The Wall",
        tr_type: "Müzik + Ho Ho Ho Dinamiti",
        tier: "music",
        req_claimed: 0,
    },
    WinterfestCardDef {
        node_id: "ERG.Node.B.1",
        code: "B1",
        main_icon: "Emoticon_S44WinterFest",
        sub_icon: Some("MagpieReward_MorningBell_PortableCrateGizmo_S44"),
        tr_name: "Yılbaşı Geyikleri",
        tr_type: "Emoji + Seyyar Sandık",
        tier: "normal",
        req_claimed: 0,
    },
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WinterfestCardStatus {
    pub node_id: String,
    pub code: String,
    pub name: String,
    pub item_type: String,
    pub tier: String,
    pub icon_url: String,
    pub sub_icon_url: Option<String>,
    pub req_claimed: usize,
    pub claimed: bool,
    pub locked: bool,
    pub can_claim: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WinterfestOverview {
    pub account_id: String,
    pub display_name: String,
    pub active: bool,
    pub graph_guid: Option<String>,
    pub day_num: i64,
    pub remaining_keys: i64,
    pub claimed_count: usize,
    pub max_keys: usize,
    pub next_reset_at: Option<String>,
    pub cards: Vec<WinterfestCardStatus>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BulkWinterfestEntry {
    pub account_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub claimed_now: Vec<String>,
    pub claimed_total: usize,
    pub max_keys: usize,
    pub remaining_keys: i64,
    pub summary: String,
    pub error: Option<String>,
}

pub fn parse_winterfest_from_athena(
    account_id: &str,
    display_name: &str,
    athena_profile: &Value,
    now_utc: DateTime<Utc>,
) -> WinterfestOverview {
    let items = match athena_profile.get("items").and_then(|v| v.as_object()) {
        Some(m) => m,
        None => {
            return WinterfestOverview {
                account_id: account_id.to_string(),
                display_name: display_name.to_string(),
                active: false,
                graph_guid: None,
                day_num: 0,
                remaining_keys: 0,
                claimed_count: 0,
                max_keys: 14,
                next_reset_at: None,
                cards: Vec::new(),
                error: Some("Athena profil verisi bulunamadı.".into()),
            };
        }
    };

    // Match exact `AthenaRewardGraph:s44_winterfest` first, or any active winterfest graph
    let mut graph_entry: Option<(&String, &Value)> = None;
    for (item_id, item_data) in items {
        let tid = item_data
            .get("templateId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if tid == "AthenaRewardGraph:s44_winterfest" {
            graph_entry = Some((item_id, item_data));
            break;
        }
        if graph_entry.is_none()
            && tid.starts_with("AthenaRewardGraph:")
            && tid.to_ascii_lowercase().contains("winterfest")
        {
            graph_entry = Some((item_id, item_data));
        }
    }

    let Some((graph_guid, graph_item)) = graph_entry else {
        return WinterfestOverview {
            account_id: account_id.to_string(),
            display_name: display_name.to_string(),
            active: false,
            graph_guid: None,
            day_num: 0,
            remaining_keys: 0,
            claimed_count: 0,
            max_keys: 14,
            next_reset_at: None,
            cards: Vec::new(),
            error: Some("Bu hesapta aktif Kış Festivali ('s44_winterfest') etkinliği bulunamadı.".into()),
        };
    };

    let attrs = graph_item.get("attributes");
    let claimed_set: HashSet<String> = attrs
        .and_then(|a| a.get("reward_nodes_claimed"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let mut max_keys = 14usize;
    let mut key_template_id = "token:athena_s44_winterfest_key".to_string();
    let mut available_keys_attr: Option<i64> = None;

    if let Some(first_key) = attrs
        .and_then(|a| a.get("reward_keys"))
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
    {
        if let Some(mx) = first_key
            .get("static_key_max_count")
            .and_then(|v| v.as_u64())
        {
            if mx > 0 {
                max_keys = mx as usize;
            }
        }
        if let Some(kt) = first_key
            .get("static_key_template_id")
            .and_then(|v| v.as_str())
        {
            if !kt.is_empty() {
                key_template_id = kt.to_ascii_lowercase();
            }
        }
        if let Some(av) = first_key
            .get("unlock_keys_available")
            .and_then(|v| v.as_i64())
        {
            available_keys_attr = Some(av);
        }
    }

    // Epic removes the key token item from profile once quantity hits 0 (exact nexusbot.py logic)
    let mut token_key_count = 0_i64;
    for item_data in items.values() {
        let tid = item_data
            .get("templateId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if tid == key_template_id {
            token_key_count = item_data
                .get("quantity")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            break;
        }
    }

    let remaining_keys = token_key_count
        .max(0)
        .min(available_keys_attr.unwrap_or(token_key_count).max(token_key_count));

    let (day_num, next_reset_at) = match attrs
        .and_then(|a| a.get("unlock_epoch"))
        .and_then(|v| v.as_str())
        .and_then(parse_iso_utc)
    {
        Some(start_dt) => {
            if now_utc < start_dt {
                (0, Some(start_dt.to_rfc3339()))
            } else {
                let elapsed = (now_utc - start_dt).num_days().max(0);
                let next = start_dt + chrono::Duration::days(elapsed + 1);
                (1 + elapsed, Some(next.to_rfc3339()))
            }
        }
        None => {
            // Default daily 11:00 UTC reset
            let today_11 = Utc
                .with_ymd_and_hms(now_utc.year(), now_utc.month(), now_utc.day(), 11, 0, 0)
                .single()
                .unwrap_or(now_utc);
            let next = if now_utc < today_11 {
                today_11
            } else {
                today_11 + chrono::Duration::days(1)
            };
            (1, Some(next.to_rfc3339()))
        }
    };

    let claimed_count = claimed_set.len();
    let cards: Vec<WinterfestCardStatus> = WINTERFEST_S44_CARDS
        .iter()
        .map(|c| {
            let claimed = claimed_set.contains(c.node_id);
            let locked = !claimed && claimed_count < c.req_claimed;
            let can_claim = !claimed && !locked && remaining_keys > 0;
            WinterfestCardStatus {
                node_id: c.node_id.to_string(),
                code: c.code.to_string(),
                name: c.tr_name.to_string(),
                item_type: c.tr_type.to_string(),
                tier: c.tier.to_string(),
                icon_url: format!("/assets/winterfest_s44/{}.png", c.main_icon),
                sub_icon_url: c
                    .sub_icon
                    .map(|s| format!("/assets/winterfest_s44/{s}.png")),
                req_claimed: c.req_claimed,
                claimed,
                locked,
                can_claim,
            }
        })
        .collect();

    WinterfestOverview {
        account_id: account_id.to_string(),
        display_name: display_name.to_string(),
        active: true,
        graph_guid: Some(graph_guid.clone()),
        day_num,
        remaining_keys,
        claimed_count,
        max_keys,
        next_reset_at,
        cards,
        error: None,
    }
}

async fn query_athena_for_winterfest(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    run_quest_login: bool,
) -> Result<Value> {
    if run_quest_login {
        let _ = client_quest_login_account(http, account).await;
    }
    let account_id = account.account_id.clone();
    let mut token = ensure_eg1_token(http, account, false).await?;
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId=athena&rvn=-1"
    );

    let resp = http
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&json!({}))
        .timeout(Duration::from_secs(20))
        .send()
        .await?;

    let final_resp = if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        http.post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .json(&json!({}))
            .timeout(Duration::from_secs(20))
            .send()
            .await?
    } else {
        resp
    };

    if !final_resp.status().is_success() {
        return Err(LauncherError::EpicApi {
            status: final_resp.status().as_u16(),
            message: "Athena profili alınamadı.".into(),
        });
    }
    Ok(final_resp.json().await?)
}

pub async fn fetch_winterfest_overview(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<WinterfestOverview> {
    let body = query_athena_for_winterfest(http, account, true).await?;
    let profile = body
        .pointer("/profileChanges/0/profile")
        .ok_or_else(|| LauncherError::EpicApi {
            status: 500,
            message: "Athena profili okunamadı.".into(),
        })?;
    Ok(parse_winterfest_from_athena(
        &account.account_id,
        &account.display_name,
        profile,
        Utc::now(),
    ))
}

async fn unlock_winterfest_node_raw(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
    node_id: &str,
    graph_guid: &str,
) -> std::result::Result<(), (u16, String)> {
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/UnlockRewardNode?profileId=athena"
    );
    let resp = http
        .post(&url)
        .header("Authorization", format!("bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&json!({
            "nodeId": node_id,
            "rewardGraphId": graph_guid,
            "rewardCfg": ""
        }))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| (0_u16, e.to_string()))?;

    let status = resp.status().as_u16();
    if status == 200 {
        return Ok(());
    }
    let body = resp.text().await.unwrap_or_default();
    let raw_msg = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| v.get("errorMessage").and_then(|m| m.as_str()).map(|s| s.to_string()))
        .unwrap_or(body);

    let friendly = if raw_msg.contains("Reward node has already been claimed") {
        "Bu hediye zaten alınmış.".to_string()
    } else if raw_msg.contains("Not enough keys to unlock node") {
        "Yeterli açma hakkınız bulunmuyor.".to_string()
    } else if raw_msg.to_ascii_lowercase().contains("unlocks")
        || raw_msg.to_ascii_lowercase().contains("prerequisite")
        || raw_msg.to_ascii_lowercase().contains("parent")
    {
        if let Some(card) = WINTERFEST_S44_CARDS.iter().find(|c| c.node_id == node_id) {
            if card.req_claimed > 0 {
                return Err((
                    status,
                    format!(
                        "Bu hediyeyi açmak için önce en az {} hediye açmalısınız.",
                        card.req_claimed
                    ),
                ));
            }
        }
        "Bu hediye henüz kilitli (ön koşul hediyeleri açılmalı).".to_string()
    } else {
        raw_msg
    };

    Err((status, friendly))
}

pub async fn claim_winterfest_node(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    node_id: &str,
    graph_guid: &str,
) -> Result<WinterfestOverview> {
    let account_id = account.account_id.clone();
    let mut token = ensure_eg1_token(http, account, false).await?;

    match unlock_winterfest_node_raw(http, &token, &account_id, node_id, graph_guid).await {
        Ok(()) => {}
        Err((401, _)) => {
            token = ensure_eg1_token(http, account, true).await?;
            unlock_winterfest_node_raw(http, &token, &account_id, node_id, graph_guid)
                .await
                .map_err(|(s, m)| LauncherError::EpicApi {
                    status: s,
                    message: m,
                })?;
        }
        Err((s, m)) => {
            return Err(LauncherError::EpicApi {
                status: s,
                message: m,
            })
        }
    }

    let body = query_athena_for_winterfest(http, account, false).await?;
    let profile = body
        .pointer("/profileChanges/0/profile")
        .ok_or_else(|| LauncherError::EpicApi {
            status: 500,
            message: "Athena profili yenilenemedi.".into(),
        })?;
    Ok(parse_winterfest_from_athena(
        &account.account_id,
        &account.display_name,
        profile,
        Utc::now(),
    ))
}

pub async fn claim_winterfest_bulk_all(
    http: &reqwest::Client,
    accounts: Vec<StoredAccount>,
) -> (Vec<BulkWinterfestEntry>, Vec<StoredAccount>) {
    let futs = accounts.into_iter().map(|mut acc| {
        let http = http.clone();
        async move {
            let overview = match fetch_winterfest_overview(&http, &mut acc).await {
                Ok(ov) => ov,
                Err(e) => {
                    let entry = BulkWinterfestEntry {
                        account_id: acc.account_id.clone(),
                        display_name: acc.display_name.clone(),
                        avatar_url: acc.avatar_url.clone(),
                        claimed_now: Vec::new(),
                        claimed_total: 0,
                        max_keys: 14,
                        remaining_keys: 0,
                        summary: format!("Hata: {e}"),
                        error: Some(e.to_string()),
                    };
                    return (entry, acc);
                }
            };

            if !overview.active || overview.graph_guid.is_none() {
                let msg = overview
                    .error
                    .clone()
                    .unwrap_or_else(|| "Aktif Kış Festivali profili bulunamadı.".into());
                let entry = BulkWinterfestEntry {
                    account_id: acc.account_id.clone(),
                    display_name: acc.display_name.clone(),
                    avatar_url: acc.avatar_url.clone(),
                    claimed_now: Vec::new(),
                    claimed_total: 0,
                    max_keys: overview.max_keys,
                    remaining_keys: 0,
                    summary: msg.clone(),
                    error: Some(msg),
                };
                return (entry, acc);
            }

            let graph_guid = overview.graph_guid.unwrap();
            let mut remaining = overview.remaining_keys;
            let mut claimed_set: HashSet<String> = overview
                .cards
                .iter()
                .filter(|c| c.claimed)
                .map(|c| c.node_id.clone())
                .collect();

            if remaining <= 0 {
                let entry = BulkWinterfestEntry {
                    account_id: acc.account_id.clone(),
                    display_name: acc.display_name.clone(),
                    avatar_url: acc.avatar_url.clone(),
                    claimed_now: Vec::new(),
                    claimed_total: claimed_set.len(),
                    max_keys: overview.max_keys,
                    remaining_keys: 0,
                    summary: format!(
                        "Kullanılabilir anahtar yok ({}/{})",
                        claimed_set.len(),
                        overview.max_keys
                    ),
                    error: None,
                };
                return (entry, acc);
            }

            let token = match ensure_eg1_token(&http, &mut acc, false).await {
                Ok(t) => t,
                Err(e) => {
                    let entry = BulkWinterfestEntry {
                        account_id: acc.account_id.clone(),
                        display_name: acc.display_name.clone(),
                        avatar_url: acc.avatar_url.clone(),
                        claimed_now: Vec::new(),
                        claimed_total: claimed_set.len(),
                        max_keys: overview.max_keys,
                        remaining_keys: remaining,
                        summary: format!("Token hatası: {e}"),
                        error: Some(e.to_string()),
                    };
                    return (entry, acc);
                }
            };

            let mut claimed_now: Vec<String> = Vec::new();
            let mut failed_nodes: HashSet<&str> = HashSet::new();

            while remaining > 0 && claimed_set.len() < WINTERFEST_S44_CARDS.len() {
                let next_card = WINTERFEST_S44_CARDS.iter().find(|c| {
                    !claimed_set.contains(c.node_id)
                        && !failed_nodes.contains(c.node_id)
                        && c.req_claimed <= claimed_set.len()
                });
                let Some(card) = next_card else {
                    break;
                };

                match unlock_winterfest_node_raw(
                    &http,
                    &token,
                    &acc.account_id,
                    card.node_id,
                    &graph_guid,
                )
                .await
                {
                    Ok(()) => {
                        claimed_set.insert(card.node_id.to_string());
                        remaining = (remaining - 1).max(0);
                        claimed_now.push(format!("{} ({})", card.code, card.tr_name));
                    }
                    Err((_, msg)) => {
                        if msg.contains("zaten alınmış") {
                            claimed_set.insert(card.node_id.to_string());
                            continue;
                        }
                        if msg.contains("Yeterli açma hakkınız") {
                            remaining = 0;
                            break;
                        }
                        failed_nodes.insert(card.node_id);
                    }
                }
            }

            let summary = if !claimed_now.is_empty() {
                let preview = if claimed_now.len() > 4 {
                    format!(
                        "{} (+{})",
                        claimed_now[..4].join(", "),
                        claimed_now.len() - 4
                    )
                } else {
                    claimed_now.join(", ")
                };
                format!(
                    "{preview} alındı ({}/{})",
                    claimed_set.len(),
                    overview.max_keys
                )
            } else {
                format!(
                    "Alınacak uygun ödül yok ({}/{})",
                    claimed_set.len(),
                    overview.max_keys
                )
            };

            let entry = BulkWinterfestEntry {
                account_id: acc.account_id.clone(),
                display_name: acc.display_name.clone(),
                avatar_url: acc.avatar_url.clone(),
                claimed_now,
                claimed_total: claimed_set.len(),
                max_keys: overview.max_keys,
                remaining_keys: remaining,
                summary,
                error: None,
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

// ── 4. Epic Games Weekly Free Games & Fortnite Cosmetic Wishlist Search ──────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpicFreeGame {
    pub id: String,
    pub namespace: String,
    pub title: String,
    pub description: String,
    pub image_url: Option<String>,
    pub store_url: String,
    pub original_price: Option<String>,
    /// `"free_now"` or `"upcoming"`
    pub status: String,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub is_mystery: bool,
}

fn pick_free_game_image(key_images: &[Value]) -> Option<String> {
    let preferred = [
        "OfferImageWide",
        "DieselStoreFrontWide",
        "Thumbnail",
        "FeaturedMedia",
        "OfferImageTall",
        "VaultClosed",
    ];
    for wanted in &preferred {
        for img in key_images {
            if img.get("type").and_then(|v| v.as_str()) == Some(*wanted) {
                if let Some(url) = img.get("url").and_then(|v| v.as_str()) {
                    if !url.is_empty() {
                        return Some(url.to_string());
                    }
                }
            }
        }
    }
    key_images
        .iter()
        .find_map(|img| img.get("url").and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn is_placeholder_mystery_slug(slug: &str) -> bool {
    let lower = slug.trim().to_ascii_lowercase();
    lower.is_empty()
        || lower == "[]"
        || lower.contains(' ')
        || lower.contains("mysterygame")
        || lower.contains("mystery-game")
        || lower.starts_with("holidaysale-mystery")
}

fn resolve_free_game_slug(el: &Value) -> Option<String> {
    for ptr in ["/catalogNs/mappings", "/offerMappings"] {
        if let Some(mappings) = el.pointer(ptr).and_then(|v| v.as_array()) {
            for m in mappings {
                if let Some(slug) = m.get("pageSlug").and_then(|v| v.as_str()) {
                    let s = slug.trim().trim_end_matches("/home");
                    if !is_placeholder_mystery_slug(s) {
                        return Some(s.to_string());
                    }
                }
            }
        }
    }
    if let Some(slug) = el.get("productSlug").and_then(|v| v.as_str()) {
        let s = slug.trim().trim_end_matches("/home");
        if !is_placeholder_mystery_slug(s) {
            return Some(s.to_string());
        }
    }
    if let Some(attrs) = el.get("customAttributes").and_then(|v| v.as_array()) {
        for a in attrs {
            if a.get("key").and_then(|v| v.as_str()) == Some("com.epicgames.app.productSlug") {
                if let Some(slug) = a.get("value").and_then(|v| v.as_str()) {
                    let s = slug.trim().trim_end_matches("/home");
                    if !is_placeholder_mystery_slug(s) {
                        return Some(s.to_string());
                    }
                }
            }
        }
    }
    if let Some(slug) = el.get("urlSlug").and_then(|v| v.as_str()) {
        let s = slug.trim().trim_end_matches("/home");
        if !is_placeholder_mystery_slug(s) {
            return Some(s.to_string());
        }
    }
    None
}

pub fn parse_epic_free_games(root: &Value, now: DateTime<Utc>) -> Vec<EpicFreeGame> {
    let Some(elements) = root
        .pointer("/data/Catalog/searchStore/elements")
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for el in elements {
        let title = el
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() {
            continue;
        }
        let id = el
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or(&title)
            .to_string();
        let namespace = el
            .get("namespace")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let description = el
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        let promos = match el.get("promotions").and_then(|v| v.as_object()) {
            Some(p) => p,
            None => continue,
        };

        let mut matched_status: Option<(&'static str, Option<String>, Option<String>)> = None;

        // 1. Currently free promotional offers (discountPercentage == 0)
        if let Some(groups) = promos.get("promotionalOffers").and_then(|v| v.as_array()) {
            'cur: for g in groups {
                if let Some(offers) = g.get("promotionalOffers").and_then(|v| v.as_array()) {
                    for o in offers {
                        let pct = o
                            .pointer("/discountSetting/discountPercentage")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(-1);
                        if pct != 0 {
                            continue;
                        }
                        let start = o.get("startDate").and_then(|v| v.as_str()).map(str::to_string);
                        let end = o.get("endDate").and_then(|v| v.as_str()).map(str::to_string);
                        let started = start
                            .as_deref()
                            .and_then(parse_iso_utc)
                            .map(|t| t <= now)
                            .unwrap_or(true);
                        let not_ended = end
                            .as_deref()
                            .and_then(parse_iso_utc)
                            .map(|t| t > now)
                            .unwrap_or(true);
                        if started && not_ended {
                            matched_status = Some(("free_now", start, end));
                            break 'cur;
                        }
                    }
                }
            }
        }

        // 2. Upcoming free promotional offers
        if matched_status.is_none() {
            if let Some(groups) = promos
                .get("upcomingPromotionalOffers")
                .and_then(|v| v.as_array())
            {
                'up: for g in groups {
                    if let Some(offers) = g.get("promotionalOffers").and_then(|v| v.as_array()) {
                        for o in offers {
                            let pct = o
                                .pointer("/discountSetting/discountPercentage")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(-1);
                            if pct != 0 {
                                continue;
                            }
                            let start =
                                o.get("startDate").and_then(|v| v.as_str()).map(str::to_string);
                            let end =
                                o.get("endDate").and_then(|v| v.as_str()).map(str::to_string);
                            matched_status = Some(("upcoming", start, end));
                            break 'up;
                        }
                    }
                }
            }
        }

        let Some((status, start_date, end_date)) = matched_status else {
            continue;
        };

        let key_images = el
            .get("keyImages")
            .and_then(|v| v.as_array())
            .map(|a| a.as_slice())
            .unwrap_or(&[]);
        let image_url = pick_free_game_image(key_images);

        let title_lower = title.to_ascii_lowercase();
        let slug = resolve_free_game_slug(el);
        let is_mystery = title_lower.contains("mystery game")
            || title_lower.contains("gizemli oyun")
            || (slug.is_none() && status == "upcoming");

        let offer_type = el.get("offerType").and_then(|v| v.as_str()).unwrap_or("");
        let store_url = match slug {
            Some(ref s) if !is_mystery => {
                if offer_type.eq_ignore_ascii_case("BUNDLE") {
                    format!("https://store.epicgames.com/tr/bundles/{s}")
                } else {
                    format!("https://store.epicgames.com/tr/p/{s}")
                }
            }
            _ => "https://store.epicgames.com/tr/free-games".to_string(),
        };

        let original_price = el
            .pointer("/price/totalPrice/fmtPrice/originalPrice")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "0" && !s.starts_with("0,00") && !s.starts_with("0.00"))
            .map(str::to_string);

        out.push(EpicFreeGame {
            id,
            namespace,
            title,
            description,
            image_url,
            store_url,
            original_price,
            status: status.to_string(),
            start_date,
            end_date,
            is_mystery,
        });
    }

    // Show currently free games first, then upcoming sorted by start date
    out.sort_by(|a, b| {
        let rank = |s: &str| if s == "free_now" { 0u8 } else { 1u8 };
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| a.start_date.cmp(&b.start_date))
    });
    out
}

/// Epic's Holiday / Mega Sale mystery giveaways use a shared vault placeholder namespace
/// (`d5241c76f178492ea1540fce45616757`) with `isCodeRedemptionOnly: true` even after the game
/// unlocks. That placeholder offer cannot be completed via `/payment/v1/purchaseToken` (Epic's
/// checkout page loads it as a 0 TRY free-checkout screen and then fails on "Kütüphaneye ekle").
/// The real purchasable `(offer_id, namespace)` lives on Epic's Akamai static endpoints
/// (`store-content.ak.epicgames.com` for CMS titles and `store-site-backend-static.ak.epicgames.com/storefrontLayout`
/// for modern titles where `cmsSlug` is null — both Akamai CDN with zero Cloudflare blocking).
const EPIC_VAULT_PLACEHOLDER_NS: &str = "d5241c76f178492ea1540fce45616757";
const EPIC_STORE_GQL_URL: &str = "https://store.epicgames.com/graphql";
const EPIC_MAPPING_PQ_HASH: &str =
    "781fd69ec8116125fa8dc245c0838198cdf5283e31647d08dfa27f45ee8b1f30";

fn format_thousands_sep(mut n: u64, sep: char) -> String {
    if n == 0 {
        return "0".to_string();
    }
    let mut parts = Vec::new();
    while n > 0 {
        if n >= 1000 {
            parts.push(format!("{:03}", n % 1000));
        } else {
            parts.push((n % 1000).to_string());
        }
        n /= 1000;
    }
    parts.reverse();
    parts.join(&sep.to_string())
}

fn format_epic_total_price(total_price: &Value) -> Option<String> {
    if let Some(fmt) = total_price
        .pointer("/fmtPrice/originalPrice")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && *s != "0"
                && !s.starts_with("0,00")
                && !s.starts_with("0.00")
                && !s.starts_with("₺0,00")
                && !s.starts_with("$0.00")
        })
    {
        return Some(fmt.to_string());
    }
    let raw = total_price.get("originalPrice").and_then(|v| v.as_u64())?;
    if raw == 0 {
        return None;
    }
    let decimals = total_price
        .pointer("/currencyInfo/decimals")
        .and_then(|v| v.as_u64())
        .unwrap_or(2) as u32;
    let currency = total_price
        .get("currencyCode")
        .and_then(|v| v.as_str())
        .unwrap_or("TRY");
    let divisor = 10u64.pow(decimals.min(6));
    let whole = raw / divisor;
    let frac = raw % divisor;
    let formatted = match currency {
        "TRY" => {
            let w = format_thousands_sep(whole, '.');
            if decimals > 0 {
                format!("₺{w},{frac:0width$}", width = decimals as usize)
            } else {
                format!("₺{w}")
            }
        }
        "USD" => {
            let w = format_thousands_sep(whole, ',');
            if decimals > 0 {
                format!("${w}.{frac:0width$}", width = decimals as usize)
            } else {
                format!("${w}")
            }
        }
        "EUR" => {
            let w = format_thousands_sep(whole, '.');
            if decimals > 0 {
                format!("€{w},{frac:0width$}", width = decimals as usize)
            } else {
                format!("€{w}")
            }
        }
        other => {
            let w = format_thousands_sep(whole, ',');
            if decimals > 0 {
                format!("{w}.{frac:0width$} {other}", width = decimals as usize)
            } else {
                format!("{w} {other}")
            }
        }
    };
    Some(formatted)
}

fn pick_best_catalog_offer(
    elements: &[Value],
    target_slug: Option<&str>,
    target_title: &str,
    preferred_offer_id: Option<&str>,
    same_sandbox: bool,
) -> Option<(String, String, Option<String>)> {
    let want_title = target_title.trim();
    let pref_oid = preferred_offer_id.map(str::trim).filter(|s| !s.is_empty());
    let mut best: Option<(i32, String, String, Option<String>)> = None;

    for offer in elements {
        let oid = offer
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let ns = offer
            .get("namespace")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if oid.is_empty() || ns.is_empty() || ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
            continue;
        }
        if offer
            .get("isCodeRedemptionOnly")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            continue;
        }

        let offer_type = offer
            .get("offerType")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let disc_price = offer
            .pointer("/price/totalPrice/discountPrice")
            .and_then(|v| v.as_i64());
        let is_free = disc_price == Some(0);
        let slug_hit = target_slug.is_some_and(|s| offer_matches_slug(offer, s));
        let pref_hit = pref_oid.is_some_and(|p| p.eq_ignore_ascii_case(oid));
        let offer_title = offer
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let title_hit = !want_title.is_empty() && offer_title.eq_ignore_ascii_case(want_title);

        if !same_sandbox && !slug_hit && !pref_hit && !title_hit {
            continue;
        }
        if !same_sandbox && !slug_hit && !pref_hit && !is_free {
            continue;
        }

        let mut score: i32 = 0;
        if is_free {
            score += 100;
        }
        if pref_hit {
            score += 55;
        }
        if slug_hit {
            score += 45;
        }
        if title_hit {
            score += 30;
        }
        if offer_type.eq_ignore_ascii_case("BASE_GAME")
            || offer_type.eq_ignore_ascii_case("BUNDLE")
        {
            score += 20;
        } else if offer_type.eq_ignore_ascii_case("DLC")
            || offer_type.eq_ignore_ascii_case("ADD_ON")
            || offer_type.eq_ignore_ascii_case("OTHERS")
        {
            score -= 25;
        }

        if same_sandbox && !is_free && !pref_hit && !title_hit {
            continue;
        }

        let orig_price = offer
            .pointer("/price/totalPrice")
            .and_then(format_epic_total_price);

        let replace = match &best {
            None => true,
            Some((best_score, _, _, best_price)) => {
                score > *best_score || (score == *best_score && best_price.is_none() && orig_price.is_some())
            }
        };
        if replace {
            best = Some((score, oid.to_string(), ns.to_string(), orig_price));
        }
    }

    best.map(|(_, oid, ns, price)| (oid, ns, price))
}

async fn epic_store_gql_post(http: &reqwest::Client, payload: &Value) -> Option<Value> {
    let resp = http
        .post(EPIC_STORE_GQL_URL)
        .header("User-Agent", crate::epic::USER_AGENT)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(12))
        .json(payload)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    resp.json::<Value>().await.ok()
}

/// Resolves a store page slug -> `(sandboxId, optional_offer_id)` via Epic's official
/// `StorePageMapping` GraphQL endpoint (works for ALL modern non-CMS & Mystery Vault games).
async fn resolve_slug_mapping_via_epic_gql(
    http: &reqwest::Client,
    slug: &str,
) -> Option<(String, Option<String>)> {
    let clean = slug.trim().trim_end_matches("/home");
    if is_placeholder_mystery_slug(clean) {
        return None;
    }

    let payloads = [
        json!({
            "query": "query getMapping($pageSlug: String!, $locale: String!) { StorePageMapping { mapping(pageSlug: $pageSlug) { pageSlug sandboxId mappings { offerId offer(locale: $locale) { id namespace } } } } }",
            "variables": { "pageSlug": clean, "locale": "tr" }
        }),
        json!({
            "operationName": "getMappingByPageSlug",
            "variables": { "pageSlug": clean, "locale": "tr" },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": EPIC_MAPPING_PQ_HASH
                }
            }
        }),
    ];

    for payload in payloads {
        let Some(body) = epic_store_gql_post(http, &payload).await else {
            continue;
        };
        let Some(mapping) = body.pointer("/data/StorePageMapping/mapping") else {
            continue;
        };
        if mapping.is_null() {
            continue;
        }
        let sandbox_id = mapping
            .pointer("/mappings/offer/namespace")
            .or_else(|| mapping.get("sandboxId"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS));
        let offer_id = mapping
            .pointer("/mappings/offer/id")
            .or_else(|| mapping.pointer("/mappings/offerId"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if let Some(sb) = sandbox_id {
            return Some((sb.to_string(), offer_id));
        }
    }
    None
}

async fn resolve_sandbox_free_offer_via_epic_gql(
    http: &reqwest::Client,
    sandbox_id: &str,
    target_slug: Option<&str>,
    target_title: &str,
    preferred_offer_id: Option<&str>,
    country: &str,
) -> Option<(String, String, Option<String>)> {
    let payload = json!({
        "query": "query catalogOffers($namespace: String!, $country: String!, $locale: String!) { Catalog { catalogOffers(namespace: $namespace, locale: $locale, params: { country: $country, count: 25 }) { elements { id namespace title offerType isCodeRedemptionOnly price(country: $country) { totalPrice { discountPrice originalPrice currencyCode currencyInfo { decimals } fmtPrice { originalPrice discountPrice } } } } } } }",
        "variables": { "namespace": sandbox_id, "country": country, "locale": "tr" }
    });
    let body = epic_store_gql_post(http, &payload).await?;
    let elements = body
        .pointer("/data/Catalog/catalogOffers/elements")
        .and_then(|v| v.as_array())?;
    pick_best_catalog_offer(elements, target_slug, target_title, preferred_offer_id, true)
}

async fn resolve_offer_by_search_via_epic_gql(
    http: &reqwest::Client,
    slug: Option<&str>,
    title: &str,
    country: &str,
) -> Option<(String, String, Option<String>)> {
    let kw = title.trim();
    if kw.is_empty() {
        return None;
    }
    let payload = json!({
        "query": "query searchStore($keywords: String!, $country: String!, $locale: String!) { Catalog { searchStore(keywords: $keywords, country: $country, locale: $locale, count: 15) { elements { id namespace title productSlug urlSlug offerType isCodeRedemptionOnly price(country: $country) { totalPrice { discountPrice originalPrice currencyCode currencyInfo { decimals } fmtPrice { originalPrice discountPrice } } } catalogNs { mappings(pageType: \"productHome\") { pageSlug } } offerMappings { pageSlug } } } } }",
        "variables": { "keywords": kw, "country": country, "locale": "tr" }
    });
    let body = epic_store_gql_post(http, &payload).await?;
    let elements = body
        .pointer("/data/Catalog/searchStore/elements")
        .and_then(|v| v.as_array())?;
    pick_best_catalog_offer(elements, slug, kw, None, false)
}

fn collect_storefront_offer_candidates<'a>(node: &'a Value, out: &mut Vec<&'a Value>) {
    match node {
        Value::Object(map) => {
            if let Some(inner) = map.get("offer").and_then(|v| v.as_object()) {
                if inner.contains_key("id") && inner.contains_key("namespace") {
                    out.push(map.get("offer").unwrap());
                }
            }
            if map.contains_key("id")
                && map.contains_key("namespace")
                && map.contains_key("title")
                && map.contains_key("price")
            {
                out.push(node);
            }
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "data" | "Storefront" | "storefrontModulesPaginated" | "modules" | "subModules" | "offers" | "slides"
                ) {
                    collect_storefront_offer_candidates(v, out);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_storefront_offer_candidates(item, out);
            }
        }
        _ => {}
    }
}

fn offer_matches_slug(offer: &Value, target_slug: &str) -> bool {
    let want = target_slug.trim().trim_end_matches("/home");
    if want.is_empty() {
        return false;
    }
    for ptr in ["/catalogNs/mappings", "/offerMappings"] {
        if let Some(arr) = offer.pointer(ptr).and_then(|v| v.as_array()) {
            for m in arr {
                if let Some(ps) = m.get("pageSlug").and_then(|v| v.as_str()) {
                    if ps.trim().trim_end_matches("/home").eq_ignore_ascii_case(want) {
                        return true;
                    }
                }
            }
        }
    }
    for key in ["productSlug", "urlSlug"] {
        if let Some(s) = offer.get(key).and_then(|v| v.as_str()) {
            if s.trim().trim_end_matches("/home").eq_ignore_ascii_case(want) {
                return true;
            }
        }
    }
    false
}

/// Extracts `(offer_id, namespace, optional_original_price)` from Epic's Akamai `storefrontLayout`.
fn extract_storefront_layout_offer(
    layout: &Value,
    target_slug: Option<&str>,
    target_title: &str,
) -> Option<(String, String, Option<String>)> {
    let mut candidates = Vec::new();
    collect_storefront_offer_candidates(layout, &mut candidates);

    let want_title = target_title.trim();
    let mut title_fallback: Option<(String, String, Option<String>)> = None;

    for offer in candidates {
        let oid = offer
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let ns = offer
            .get("namespace")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if oid.is_empty() || ns.is_empty() || ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
            continue;
        }
        let orig_price = offer
            .pointer("/price/totalPrice/fmtPrice/originalPrice")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| {
                !s.is_empty()
                    && *s != "0"
                    && !s.starts_with("0,00")
                    && !s.starts_with("0.00")
                    && !s.starts_with("₺0,00")
            })
            .map(str::to_string);

        if let Some(slug) = target_slug {
            if offer_matches_slug(offer, slug) {
                return Some((oid.to_string(), ns.to_string(), orig_price));
            }
        }

        if title_fallback.is_none() && !want_title.is_empty() {
            let offer_title = offer
                .get("title")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let disc_price = offer
                .pointer("/price/totalPrice/discountPrice")
                .and_then(|v| v.as_i64());
            if offer_title.eq_ignore_ascii_case(want_title) && disc_price == Some(0) {
                title_fallback = Some((oid.to_string(), ns.to_string(), orig_price));
            }
        }
    }

    title_fallback
}

fn extract_product_home_offer(content: &Value) -> Option<(String, String)> {
    let pages = content.get("pages").and_then(|v| v.as_array())?;
    let mut fallback: Option<(String, String)> = None;
    for page in pages {
        let Some(offer) = page.get("offer").and_then(|v| v.as_object()) else {
            continue;
        };
        let oid = offer
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let ns = offer
            .get("namespace")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if oid.is_empty() || ns.is_empty() || ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
            continue;
        }
        let page_type = page.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let page_title = page.get("_title").and_then(|v| v.as_str()).unwrap_or("");
        if page_type.eq_ignore_ascii_case("productHome")
            || page_title.eq_ignore_ascii_case("home")
        {
            return Some((oid.to_string(), ns.to_string()));
        }
        if fallback.is_none() {
            fallback = Some((oid.to_string(), ns.to_string()));
        }
    }
    fallback
}

fn slug_from_store_url(store_url: &str) -> Option<&str> {
    store_url
        .split("/p/")
        .nth(1)
        .or_else(|| store_url.split("/bundles/").nth(1))
        .map(|s| s.split(['?', '#']).next().unwrap_or(s).trim_matches('/'))
        .filter(|s| !s.is_empty())
}

async fn resolve_real_free_offer(
    http: &reqwest::Client,
    slug: Option<&str>,
    title: &str,
    country: &str,
    cached_layout: &mut Option<Value>,
) -> Option<(String, String, Option<String>)> {
    let clean_country = if country.trim().is_empty() { "TR" } else { country.trim() };

    // 1. Primary (Permanent): Official Epic Store GraphQL `StorePageMapping` -> `Catalog.catalogOffers`.
    // Resolves EVERY Epic Store product slug directly to its real sandboxId + active free BASE_GAME/BUNDLE
    // offer (works even for modern Mystery Vault giveaways with no CMS page and no homepage slot!).
    if let Some(s) = slug.filter(|s| !is_placeholder_mystery_slug(s)) {
        if let Some((sandbox_id, mapped_oid)) = resolve_slug_mapping_via_epic_gql(http, s).await {
            if let Some(found) = resolve_sandbox_free_offer_via_epic_gql(
                http,
                &sandbox_id,
                Some(s),
                title,
                mapped_oid.as_deref(),
                clean_country,
            )
            .await
            {
                return Some(found);
            }
            if let Some(oid) = mapped_oid {
                return Some((oid, sandbox_id, None));
            }
        }
    }

    // 2. Secondary: Official Epic Store GraphQL `Catalog.searchStore` by title/slug.
    // Works even if `productSlug` is null, missing, or redirected.
    if let Some(found) =
        resolve_offer_by_search_via_epic_gql(http, slug, title, clean_country).await
    {
        return Some(found);
    }

    // 3. Fallback: Fast small Akamai CMS lookup (works for older titles with CMS pages)
    if let Some(s) = slug.filter(|s| !is_placeholder_mystery_slug(s)) {
        for locale in ["tr", "en-US"] {
            let content_url = format!(
                "https://store-content.ak.epicgames.com/api/{locale}/content/products/{s}"
            );
            if let Ok(r) = http
                .get(&content_url)
                .timeout(Duration::from_secs(8))
                .send()
                .await
            {
                if r.status().is_success() {
                    if let Ok(cjson) = r.json::<Value>().await {
                        if let Some((oid, ns)) = extract_product_home_offer(&cjson) {
                            return Some((oid, ns, None));
                        }
                    }
                }
            }
        }
    }

    // 4. Final fallback: Akamai static `storefrontLayout`
    if cached_layout.is_none() {
        for url in [
            "https://store-site-backend-static.ak.epicgames.com/storefrontLayout?locale=tr&country=TR&start=0&count=50",
            "https://store-site-backend-static-ipv4.ak.epicgames.com/storefrontLayout?locale=tr&country=TR&start=0&count=50",
        ] {
            if let Ok(r) = http
                .get(url)
                .timeout(Duration::from_secs(15))
                .send()
                .await
            {
                if r.status().is_success() {
                    if let Ok(ljson) = r.json::<Value>().await {
                        *cached_layout = Some(ljson);
                        break;
                    }
                }
            }
        }
    }
    if let Some(ref layout) = *cached_layout {
        if let Some(found) = extract_storefront_layout_offer(layout, slug, title) {
            return Some(found);
        }
    }

    None
}

async fn fetch_free_games_promotions_json(http: &reqwest::Client) -> Result<Value> {
    let urls = [
        "https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=tr&country=TR&allowCountries=TR",
        "https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=tr&country=TR&allowCountries=TR",
    ];
    let mut last_status: u16 = 502;
    let mut last_err: Option<LauncherError> = None;
    for url in urls {
        match http.get(url).timeout(Duration::from_secs(15)).send().await {
            Ok(resp) => {
                if resp.status().is_success() {
                    if let Ok(body) = resp.json::<Value>().await {
                        return Ok(body);
                    }
                } else {
                    last_status = resp.status().as_u16();
                }
            }
            Err(e) => {
                last_err = Some(e.into());
            }
        }
    }
    if let Some(err) = last_err {
        return Err(err);
    }
    Err(LauncherError::EpicApi {
        status: last_status,
        message: "Epic ücretsiz oyunlar listesi alınamadı.".into(),
    })
}

pub async fn fetch_epic_free_games(http: &reqwest::Client) -> Result<Vec<EpicFreeGame>> {
    let body = fetch_free_games_promotions_json(http).await?;
    let mut games = parse_epic_free_games(&body, Utc::now());

    let raw_elements = body
        .pointer("/data/Catalog/searchStore/elements")
        .and_then(|v| v.as_array());

    // Resolve real purchasable (offer_id, namespace) for unlocked Mystery Vault giveaways
    // AND any placeholder/code-redemption-only/OTHERS free promo offers.
    let mut cached_layout: Option<Value> = None;
    for game in &mut games {
        if game.status != "free_now" || game.is_mystery {
            continue;
        }
        let raw_el = raw_elements.and_then(|arr| {
            arr.iter()
                .find(|el| el.get("id").and_then(|v| v.as_str()) == Some(game.id.as_str()))
        });
        let is_placeholder_offer = game
            .namespace
            .eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS)
            || raw_el.is_some_and(|el| {
                el.get("offerType")
                    .and_then(|v| v.as_str())
                    .is_some_and(|t| t.eq_ignore_ascii_case("OTHERS"))
                    || el
                        .get("isCodeRedemptionOnly")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
            });

        if is_placeholder_offer {
            let slug = raw_el
                .and_then(resolve_free_game_slug)
                .or_else(|| slug_from_store_url(&game.store_url).map(str::to_string));
            if let Some((real_oid, real_ns, orig_price)) = resolve_real_free_offer(
                http,
                slug.as_deref(),
                &game.title,
                "TR",
                &mut cached_layout,
            )
            .await
            {
                game.id = real_oid;
                game.namespace = real_ns;
                if game.original_price.is_none() && orig_price.is_some() {
                    game.original_price = orig_price;
                }
            }
        }
    }

    Ok(games)
}

async fn resolve_offer_from_free_promotions(
    http: &reqwest::Client,
    offer_id: &str,
    country: &str,
) -> Option<(String, String)> {
    let body = fetch_free_games_promotions_json(http).await.ok()?;
    let elements = body
        .pointer("/data/Catalog/searchStore/elements")
        .and_then(|v| v.as_array())?;
    let mut cached_layout: Option<Value> = None;
    for el in elements {
        let el_id = el.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if el_id.eq_ignore_ascii_case(offer_id) {
            let slug = resolve_free_game_slug(el);
            let title = el.get("title").and_then(|v| v.as_str()).unwrap_or("");
            if let Some((real_oid, real_ns, _)) =
                resolve_real_free_offer(http, slug.as_deref(), title, country, &mut cached_layout)
                    .await
            {
                return Some((real_oid, real_ns));
            }
            break;
        }
    }
    None
}

/// Creates a personal one-click Epic Games Store checkout URL using `/payment/v1/purchaseToken`
/// authenticated with the selected account's EG1 token (matching realM.py / weekly.py flow).
pub async fn create_epic_purchase_url(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    offer_id: &str,
    namespace: &str,
) -> Result<String> {
    let mut resolved_oid = offer_id.trim().to_string();
    if resolved_oid.is_empty() {
        return Err(LauncherError::Launch("Geçersiz teklif kimliği (offer_id).".into()));
    }
    let mut resolved_ns = if namespace.trim().is_empty() {
        "fn".to_string()
    } else {
        namespace.trim().to_string()
    };
    let country = account
        .country
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("TR")
        .to_string();

    // Safety net: if a caller ever passes the Mystery Vault placeholder namespace
    // (`d5241c76f178492ea1540fce45616757`), auto-resolve the real base-game offer before
    // requesting a purchaseToken (otherwise Epic's checkout page fails on "Kütüphaneye ekle").
    if resolved_ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
        if let Some((real_oid, real_ns)) =
            resolve_offer_from_free_promotions(http, &resolved_oid, &country).await
        {
            resolved_oid = real_oid;
            resolved_ns = real_ns;
        }
        if resolved_ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
            return Err(LauncherError::EpicApi {
                status: 400,
                message: "Bu gizemli ücretsiz oyunun gerçek mağaza teklifi çözümlenemedi. Ücretsiz oyunları yenileyip tekrar deneyin.".into(),
            });
        }
    }

    let url = "https://payment-website-pci.ol.epicgames.com/payment/v1/purchaseToken";
    let mut eg1 = ensure_eg1_token(http, account, false).await?;

    let send_purchase_token = |http: &reqwest::Client,
                               eg1_tok: &str,
                               oid: &str,
                               ns: &str,
                               ctry: &str| {
        let short_oid: String = oid.chars().take(8).collect();
        let payload = json!({
            "locale": "tr",
            "flow": "",
            "namespace": ns,
            "offers": [oid],
            "subscriptionId": "",
            "uxTraceId": format!("F-{short_oid}-NEXUSLAUNCHER"),
            "externalPurchaseToken": "",
            "externalPurchaseTokenType": "",
            "catalogCountry": ctry,
        });
        http.post(url)
            .header("Authorization", format!("Bearer {eg1_tok}"))
            .header("Content-Type", "application/json")
            .json(&payload)
            .timeout(Duration::from_secs(20))
            .send()
    };

    let mut resp = send_purchase_token(http, &eg1, &resolved_oid, &resolved_ns, &country).await?;

    if resp.status().as_u16() == 401 {
        eg1 = ensure_eg1_token(http, account, true).await?;
        resp = send_purchase_token(http, &eg1, &resolved_oid, &resolved_ns, &country).await?;
    }

    let mut status = resp.status();
    let mut body_text = resp.text().await.unwrap_or_default();

    // Future-proof fallback: if Epic ever rotates the vault placeholder namespace to a new ID
    // and rejects the placeholder offer (non-ownership 400/404), auto-resolve via promotions + GraphQL once.
    if !status.is_success() && matches!(status.as_u16(), 400 | 404) {
        let lower = body_text.to_ascii_lowercase();
        if !(lower.contains("already") && lower.contains("own")) {
            if let Some((alt_oid, alt_ns)) =
                resolve_offer_from_free_promotions(http, &resolved_oid, &country).await
            {
                if alt_oid != resolved_oid || alt_ns != resolved_ns {
                    resolved_oid = alt_oid;
                    resolved_ns = alt_ns;
                    let retry_resp =
                        send_purchase_token(http, &eg1, &resolved_oid, &resolved_ns, &country)
                            .await?;
                    status = retry_resp.status();
                    body_text = retry_resp.text().await.unwrap_or_default();
                }
            }
        }
    }

    if !status.is_success() {
        let lower = body_text.to_ascii_lowercase();
        if lower.contains("already") && lower.contains("own") {
            return Err(LauncherError::EpicApi {
                status: status.as_u16(),
                message: format!(
                    "{} hesabı bu oyuna zaten sahip!",
                    account.display_name
                ),
            });
        }
        let parsed_msg = serde_json::from_str::<Value>(&body_text)
            .ok()
            .and_then(|v| {
                v.get("message")
                    .or_else(|| v.get("errorMessage"))
                    .and_then(|m| m.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| format!("Purchase token oluşturulamadı (HTTP {}).", status.as_u16()));
        return Err(LauncherError::EpicApi {
            status: status.as_u16(),
            message: parsed_msg,
        });
    }

    let data: Value = serde_json::from_str(&body_text)?;
    let token = data
        .get("purchaseToken")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| LauncherError::EpicApi {
            status: 500,
            message: "Epic yanıtında purchaseToken bulunamadı.".into(),
        })?;

    // Quick initial-preview validation (matching nexusbot.py) to catch already-owned offers cleanly
    if let Ok(preview_resp) = http
        .post("https://payment-website-pci.ol.epicgames.com/v2/purchase/initial-preview")
        .header("Content-Type", "application/json")
        .header("x-epic-purchase-token", token)
        .json(&json!({ "purchaseToken": token, "totalAmount": 0 }))
        .timeout(Duration::from_secs(12))
        .send()
        .await
    {
        if let Ok(pjson) = preview_resp.json::<Value>().await {
            let err_code = pjson
                .pointer("/orderResponse/errorCode")
                .or_else(|| pjson.get("errorCode"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !err_code.is_empty() {
                let err_msg = pjson
                    .pointer("/orderResponse/message")
                    .or_else(|| pjson.get("message"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(err_code);
                let lower = format!("{err_code} {err_msg}").to_ascii_lowercase();
                if lower.contains("already") && lower.contains("own") {
                    return Err(LauncherError::EpicApi {
                        status: 400,
                        message: format!(
                            "{} hesabı bu oyuna zaten sahip!",
                            account.display_name
                        ),
                    });
                }
                return Err(LauncherError::EpicApi {
                    status: 400,
                    message: err_msg.to_string(),
                });
            }
        }
    }

    Ok(format!(
        "https://payment-website-pci.ol.epicgames.com/payment/v1/purchase?purchaseToken={token}"
    ))
}

/// Outcome of an official Epic Games Launcher v2 `quickPurchase` attempt for a 0-price free game.
#[derive(Debug, Clone)]
pub enum QuickPurchaseOutcome {
    Claimed {
        order_id: Option<String>,
        detail: String,
    },
    AlreadyOwned {
        detail: String,
    },
    FallbackRequired {
        reason: String,
    },
}

/// Verifies via Epic Store GraphQL that the target offer is genuinely free (`discountPrice == 0`)
/// and directly purchasable (not a placeholder `OTHERS` / code-redemption offer) before ever
/// calling `quickPurchase`. When `require_paid_original` is true, also enforces `originalPrice > 0`
/// so permanently Free-to-Play games are never accepted in a 100%-off bulk claim.
async fn verify_offer_is_truly_free(
    http: &reqwest::Client,
    namespace: &str,
    offer_id: &str,
    country: &str,
    require_paid_original: bool,
) -> std::result::Result<(), String> {
    let query = r#"query getOfferPrice($sandboxId: String!, $offerId: String!, $country: String!) {
      Catalog {
        catalogOffer(namespace: $sandboxId, id: $offerId, locale: "en-US") {
          id
          offerType
          isCodeRedemptionOnly
          price(country: $country) {
            totalPrice {
              originalPrice
              discountPrice
              currencyCode
            }
          }
        }
      }
    }"#;
    let body = json!({
        "query": query,
        "variables": {
            "sandboxId": namespace,
            "offerId": offer_id,
            "country": country,
        }
    });
    let val = epic_store_gql_post(http, &body)
        .await
        .ok_or_else(|| "Fiyat doğrulaması yapılamadı.".to_string())?;
    let Some(offer) = val.pointer("/data/Catalog/catalogOffer") else {
        return Err("Teklif mağazada bulunamadı.".into());
    };
    if offer.is_null() {
        return Err("Teklif mağazada bulunamadı.".into());
    }
    let offer_type = offer
        .get("offerType")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let code_only = offer
        .get("isCodeRedemptionOnly")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let original_price = offer
        .pointer("/price/totalPrice/originalPrice")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let discount_price = offer
        .pointer("/price/totalPrice/discountPrice")
        .and_then(|v| v.as_i64())
        .unwrap_or(-1);
    if discount_price != 0 || code_only || offer_type.eq_ignore_ascii_case("OTHERS") {
        return Err(format!(
            "Teklif ücretsiz doğrulanamadı (fiyat={discount_price}, tür={offer_type}, codeOnly={code_only})"
        ));
    }
    if require_paid_original && original_price <= 0 {
        return Err("Bu oyun standart ücretsiz (F2P) olduğu için %100 indirim listesine dahil edilmedi.".into());
    }
    Ok(())
}

/// Checks if the account has a pending Epic Games Store EULA (`egstore`) and accepts it if needed.
async fn ensure_store_eula_for_quick_purchase(
    http: &reqwest::Client,
    access_token: &str,
    account_id: &str,
    locale: &str,
) {
    let lookup_url = format!(
        "{}/eulatracking/api/public/agreements/egstore/account/{}?locale={}",
        crate::epic::EULA_SERVICE_HOST,
        account_id,
        locale
    );
    let Ok(resp) = http
        .get(&lookup_url)
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Accept", "application/json")
        .header("User-Agent", crate::epic::EGLV2_USER_AGENT)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return;
    };
    if resp.status().as_u16() == 204 || !resp.status().is_success() {
        return;
    }
    let Ok(text) = resp.text().await else {
        return;
    };
    if text.trim().is_empty() {
        return;
    }
    let Ok(val) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let Some(version) = val.get("version").and_then(|v| v.as_i64()) else {
        return;
    };
    let accept_url = format!(
        "{}/eulatracking/api/public/agreements/egstore/version/{version}/account/{account_id}/accept?locale={locale}",
        crate::epic::EULA_SERVICE_HOST
    );
    let _ = http
        .post(&accept_url)
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Accept", "application/json")
        .header("User-Agent", crate::epic::EGLV2_USER_AGENT)
        .timeout(Duration::from_secs(8))
        .send()
        .await;
}

/// Attempts a direct 1-click free game claim via Epic Games Launcher v2's native `quickPurchase`
/// endpoint (`purchase-service-prod-public.cdce.live.use1a.on.epicgames.com`).
/// Never attempts any CAPTCHA bypass: if Epic returns `CHECKOUT`, `CAPTCHA_VERIFY_FAILED`,
/// `REJECTED`, or any API error, returns `FallbackRequired` so the caller smoothly opens the
/// visible in-app Epic checkout popup instead.
pub async fn quick_purchase_free_game(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    offer_id: &str,
    namespace: &str,
) -> QuickPurchaseOutcome {
    let mut resolved_oid = offer_id.trim().to_string();
    if resolved_oid.is_empty() {
        return QuickPurchaseOutcome::FallbackRequired {
            reason: "Geçersiz teklif kimliği.".into(),
        };
    }
    let mut resolved_ns = if namespace.trim().is_empty() {
        "fn".to_string()
    } else {
        namespace.trim().to_string()
    };
    let country = account
        .country
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("TR")
        .to_string();

    if resolved_ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
        if let Some((real_oid, real_ns)) =
            resolve_offer_from_free_promotions(http, &resolved_oid, &country).await
        {
            resolved_oid = real_oid;
            resolved_ns = real_ns;
        }
        if resolved_ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
            return QuickPurchaseOutcome::FallbackRequired {
                reason: "Gizemli teklif henüz çözümlenemedi.".into(),
            };
        }
    }

    // Mandatory safety gate: ONLY allow quickPurchase when Epic confirms discountPrice == 0
    if let Err(reason) =
        verify_offer_is_truly_free(http, &resolved_ns, &resolved_oid, &country, false).await
    {
        return QuickPurchaseOutcome::FallbackRequired { reason };
    }

    let access_token = match crate::epic::auth::mint_eglv2_token(http, account).await {
        Ok(tok) => tok,
        Err(e) => {
            return QuickPurchaseOutcome::FallbackRequired {
                reason: format!("EGLv2 oturumu oluşturulamadı: {e}"),
            };
        }
    };

    ensure_store_eula_for_quick_purchase(http, &access_token, &account.account_id, "tr-TR").await;

    submit_quick_purchase_request(
        http,
        &access_token,
        &account.account_id,
        &account.display_name,
        &resolved_oid,
        &resolved_ns,
    )
    .await
}

/// Executes the `quickPurchase` POST request using an already-minted EGLv2 token (shared by
/// both single-game claiming and 100%-off bulk claiming so bulk runs reuse one EGLv2 session).
async fn submit_quick_purchase_request(
    http: &reqwest::Client,
    access_token: &str,
    account_id: &str,
    display_name: &str,
    offer_id: &str,
    namespace: &str,
) -> QuickPurchaseOutcome {
    let url = format!(
        "{}/api/identities/{}/quickPurchase",
        crate::epic::PURCHASE_SERVICE_HOST,
        account_id
    );
    let payload = json!({
        "salesChannel": "Windows-Store-EGSLauncherV2",
        "lineOffers": [{
            "offerId": offer_id,
            "quantity": 1,
            "namespace": namespace,
        }]
    });

    let resp = match http
        .post(&url)
        .header("Authorization", format!("Bearer {access_token}"))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", crate::epic::EGLV2_USER_AGENT)
        .json(&payload)
        .timeout(Duration::from_secs(30))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return QuickPurchaseOutcome::FallbackRequired {
                reason: format!("Hızlı alım bağlantı hatası: {e}"),
            };
        }
    };

    let status_code = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status_code.is_success() {
        let lower = body_text.to_ascii_lowercase();
        if (lower.contains("already") && lower.contains("own"))
            || lower.contains("reached_purchase_limit")
        {
            return QuickPurchaseOutcome::AlreadyOwned {
                detail: format!("{display_name} hesabı bu oyuna zaten sahip!"),
            };
        }
        return QuickPurchaseOutcome::FallbackRequired {
            reason: format!(
                "quickPurchase HTTP {}: {}",
                status_code.as_u16(),
                body_text.chars().take(240).collect::<String>()
            ),
        };
    }

    let data: Value = serde_json::from_str(&body_text).unwrap_or(Value::Null);
    let qp_status = data
        .get("quickPurchaseStatus")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let reason_code = data
        .get("reasonCode")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let order_id = data
        .pointer("/purchaseResponse/orderId")
        .or_else(|| data.get("orderId"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let err_msg = data
        .get("errorMessage")
        .or_else(|| data.get("message"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    match qp_status.as_str() {
        "SUCCESS" => QuickPurchaseOutcome::Claimed {
            order_id,
            detail: "Tek tıkla kütüphaneye eklendi!".into(),
        },
        "REACHED_PURCHASE_LIMIT" => QuickPurchaseOutcome::AlreadyOwned {
            detail: format!("{display_name} hesabı bu oyuna zaten sahip!"),
        },
        other => {
            let detail = if !reason_code.is_empty() {
                format!("{other} ({reason_code})")
            } else if !err_msg.is_empty() {
                format!("{other}: {err_msg}")
            } else if !other.is_empty() {
                other.to_string()
            } else {
                "Ödeme onayı gerekli".to_string()
            };
            QuickPurchaseOutcome::FallbackRequired { reason: detail }
        }
    }
}

/// A paid Epic Games Store game/bundle currently discounted 100% (`originalPrice > 0 && discountPrice == 0`).
/// Permanently Free-to-Play games (`originalPrice == 0`) are strictly excluded.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Epic100OffOffer {
    pub offer_id: String,
    pub namespace: String,
    pub title: String,
    pub original_price: String,
    pub image_url: Option<String>,
    pub store_url: String,
}

/// Parses a page of Epic Store `searchStore` elements and extracts ONLY paid games/bundles that
/// are currently 100% discounted (`originalPrice > 0 && discountPrice == 0`).
/// Returns `true` if a non-zero `discountPrice > 0` item was encountered (since results are sorted
/// ascending by `currentPrice`, the caller can immediately stop paginating).
pub fn parse_100_percent_off_elements(
    elements: &[Value],
    out: &mut Vec<Epic100OffOffer>,
    seen_keys: &mut std::collections::HashSet<String>,
) -> bool {
    let mut hit_paid_item = false;

    for el in elements {
        let total_price = match el.pointer("/price/totalPrice") {
            Some(tp) if tp.is_object() => tp,
            _ => continue,
        };
        let discount_price = match total_price.get("discountPrice").and_then(|v| v.as_i64()) {
            Some(v) => v,
            None => continue,
        };
        if discount_price > 0 {
            hit_paid_item = true;
            continue;
        }
        if discount_price != 0 {
            continue;
        }

        // CRITICAL: Reject permanently Free-to-Play titles (`originalPrice == 0`).
        // ONLY accept titles that normally cost money and are 100% off right now!
        let original_price_raw = total_price
            .get("originalPrice")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        if original_price_raw == 0 {
            continue;
        }

        let oid = el
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let ns = el
            .get("namespace")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if oid.is_empty() || ns.is_empty() || ns.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS) {
            continue;
        }

        if el
            .get("isCodeRedemptionOnly")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            continue;
        }

        let offer_type = el
            .get("offerType")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let allowed_type = offer_type.is_empty()
            || offer_type.eq_ignore_ascii_case("BASE_GAME")
            || offer_type.eq_ignore_ascii_case("BUNDLE")
            || offer_type.eq_ignore_ascii_case("EDITION");
        if !allowed_type {
            continue;
        }

        let title = el
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() || title.to_ascii_lowercase().starts_with("mystery game") {
            continue;
        }

        let dedup_key = format!("{}:{}", ns.to_ascii_lowercase(), oid.to_ascii_lowercase());
        if !seen_keys.insert(dedup_key) {
            continue;
        }

        let original_price = format_epic_total_price(total_price)
            .unwrap_or_else(|| format!("{original_price_raw}"));

        let image_url = el.get("keyImages").and_then(|v| v.as_array()).and_then(|imgs| {
            let preferred = [
                "OfferImageWide",
                "DieselStoreFrontWide",
                "Thumbnail",
                "OfferImageTall",
                "DieselStoreFrontTall",
            ];
            for kind in preferred {
                if let Some(u) = imgs.iter().find_map(|img| {
                    if img
                        .get("type")
                        .and_then(|v| v.as_str())
                        .is_some_and(|t| t.eq_ignore_ascii_case(kind))
                    {
                        img.get("url").and_then(|v| v.as_str()).map(str::to_string)
                    } else {
                        None
                    }
                }) {
                    return Some(u);
                }
            }
            imgs.first()
                .and_then(|img| img.get("url"))
                .and_then(|v| v.as_str())
                .map(str::to_string)
        });

        let slug = resolve_free_game_slug(el);
        let store_url = match slug {
            Some(s) if offer_type.eq_ignore_ascii_case("BUNDLE") => {
                format!("https://store.epicgames.com/tr/bundles/{s}")
            }
            Some(s) => format!("https://store.epicgames.com/tr/p/{s}"),
            None => "https://store.epicgames.com/tr/free-games".to_string(),
        };

        out.push(Epic100OffOffer {
            offer_id: oid.to_string(),
            namespace: ns.to_string(),
            title: title.to_string(),
            original_price,
            image_url,
            store_url,
        });
    }

    hit_paid_item
}

const EPIC_SEARCH_STORE_PQ_HASH: &str =
    "7d58e12d9dd8cb14c84a3ff18d360bf9f0caa96bf218f2c5fda68ba88d68a437";

/// Scans Epic Games Store for EVERY paid game/edition/bundle currently discounted 100%
/// (`originalPrice > 0 && discountPrice == 0`), combining `Catalog.searchStore` (`onSale: true`,
/// sorted by `currentPrice ASC`) with `freeGamesPromotions` so weekly/mystery giveaways are also
/// guaranteed to be included while permanently Free-to-Play games are strictly excluded.
pub async fn fetch_all_100_percent_off_offers(
    http: &reqwest::Client,
    country: &str,
) -> Result<Vec<Epic100OffOffer>> {
    let clean_country = if country.trim().is_empty() {
        "TR"
    } else {
        country.trim()
    };
    let category = "games/edition/base|games/edition|bundles/games";
    let mut offers: Vec<Epic100OffOffer> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut search_succeeded = false;

    for page in 0..5 {
        let start = page * 40;
        let query_payload = json!({
            "query": "query searchStore($country: String!, $locale: String!, $count: Int, $start: Int, $category: String) { Catalog { searchStore(country: $country, locale: $locale, count: $count, start: $start, onSale: true, sortBy: \"currentPrice\", sortDir: \"ASC\", category: $category) { elements { id namespace title productSlug urlSlug offerType isCodeRedemptionOnly price(country: $country) { totalPrice { discountPrice originalPrice discount currencyCode currencyInfo { decimals } fmtPrice { originalPrice discountPrice } } } keyImages { type url } catalogNs { mappings(pageType: \"productHome\") { pageSlug } } offerMappings { pageSlug } } paging { count total } } } }",
            "variables": {
                "country": clean_country,
                "locale": "tr",
                "count": 40,
                "start": start,
                "category": category,
            }
        });

        let mut body = epic_store_gql_post(http, &query_payload).await;
        if body
            .as_ref()
            .and_then(|b| b.pointer("/data/Catalog/searchStore/elements"))
            .is_none()
        {
            let pq_payload = json!({
                "operationName": "searchStoreQuery",
                "variables": {
                    "allowCountries": clean_country,
                    "category": category,
                    "count": 40,
                    "country": clean_country,
                    "keywords": "",
                    "locale": "tr",
                    "onSale": true,
                    "sortBy": "currentPrice",
                    "sortDir": "ASC",
                    "start": start,
                    "tag": "",
                    "withPrice": true,
                },
                "extensions": {
                    "persistedQuery": {
                        "version": 1,
                        "sha256Hash": EPIC_SEARCH_STORE_PQ_HASH,
                    }
                }
            });
            body = epic_store_gql_post(http, &pq_payload).await;
        }

        let Some(elements) = body
            .as_ref()
            .and_then(|b| b.pointer("/data/Catalog/searchStore/elements"))
            .and_then(|v| v.as_array())
        else {
            break;
        };

        search_succeeded = true;
        if elements.is_empty() {
            break;
        }
        let hit_paid = parse_100_percent_off_elements(elements, &mut offers, &mut seen);
        if hit_paid || elements.len() < 40 {
            break;
        }
    }

    // Merge weekly/mystery `freeGamesPromotions` paid giveaways (strictly those with `original_price.is_some()`).
    if let Ok(weekly) = fetch_epic_free_games(http).await {
        for fg in weekly {
            if fg.status != "free_now" || fg.is_mystery {
                continue;
            }
            let Some(orig_price) = fg.original_price.filter(|p| !p.trim().is_empty()) else {
                continue;
            };
            if fg.id.trim().is_empty()
                || fg.namespace.trim().is_empty()
                || fg.namespace.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS)
            {
                continue;
            }
            let dedup_key = format!(
                "{}:{}",
                fg.namespace.to_ascii_lowercase(),
                fg.id.to_ascii_lowercase()
            );
            if seen.insert(dedup_key) {
                offers.push(Epic100OffOffer {
                    offer_id: fg.id,
                    namespace: fg.namespace,
                    title: fg.title,
                    original_price: orig_price,
                    image_url: fg.image_url,
                    store_url: fg.store_url,
                });
            }
        }
    } else if !search_succeeded {
        return Err(LauncherError::EpicApi {
            status: 502,
            message: "Epic %100 indirimli oyunlar listesi alınamadı.".into(),
        });
    }

    Ok(offers)
}

/// Claims a list of verified 100%-off Epic offers for a single account using ONE EGLv2 token.
/// Invokes `on_progress(current_index_1based, total, offer_title)` before each offer.
pub async fn quick_purchase_100_off_batch_for_account<F>(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    offers: &[Epic100OffOffer],
    mut on_progress: F,
) -> std::result::Result<Vec<(Epic100OffOffer, QuickPurchaseOutcome)>, String>
where
    F: FnMut(usize, usize, &str),
{
    let country = account
        .country
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("TR")
        .to_string();

    let access_token = crate::epic::auth::mint_eglv2_token(http, account)
        .await
        .map_err(|e| format!("EGLv2 oturumu oluşturulamadı: {e}"))?;

    ensure_store_eula_for_quick_purchase(http, &access_token, &account.account_id, "tr-TR").await;

    let total = offers.len();
    let mut results = Vec::with_capacity(total);
    for (idx, offer) in offers.iter().enumerate() {
        on_progress(idx + 1, total, &offer.title);

        let outcome = match verify_offer_is_truly_free(
            http,
            &offer.namespace,
            &offer.offer_id,
            &country,
            true,
        )
        .await
        {
            Ok(()) => {
                submit_quick_purchase_request(
                    http,
                    &access_token,
                    &account.account_id,
                    &account.display_name,
                    &offer.offer_id,
                    &offer.namespace,
                )
                .await
            }
            Err(reason) => QuickPurchaseOutcome::FallbackRequired { reason },
        };

        results.push((offer.clone(), outcome));

        if idx + 1 < total {
            tokio::time::sleep(Duration::from_millis(180)).await;
        }
    }

    Ok(results)
}

/// Checks via Epic's `initial-preview` endpoint whether a `purchaseToken` order has already
/// been completed / owned (used as a safety net when the user manually closes the popup right
/// after confirming).
pub async fn check_purchase_token_completed(
    http: &reqwest::Client,
    purchase_token: &str,
) -> bool {
    let tok = purchase_token.trim();
    if tok.is_empty() {
        return false;
    }
    let Ok(resp) = http
        .post("https://payment-website-pci.ol.epicgames.com/v2/purchase/initial-preview")
        .header("Content-Type", "application/json")
        .header("x-epic-purchase-token", tok)
        .json(&json!({ "purchaseToken": tok, "totalAmount": 0 }))
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return false;
    };
    let Ok(pjson) = resp.json::<Value>().await else {
        return false;
    };
    let err_code = pjson
        .pointer("/orderResponse/errorCode")
        .or_else(|| pjson.get("errorCode"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let err_msg = pjson
        .pointer("/orderResponse/message")
        .or_else(|| pjson.get("message"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let lower = format!("{err_code} {err_msg}").to_ascii_lowercase();
    (lower.contains("already") && (lower.contains("own") || lower.contains("used") || lower.contains("complete")))
        || lower.contains("purchase_completed")
        || lower.contains("order_completed")
}

fn wishlist_rarity_color(rarity_val: &str) -> (&'static str, &'static str) {
    match rarity_val.to_ascii_lowercase().as_str() {
        "legendary" => ("Efsanevi", "#ea8d23"),
        "epic" => ("Destansı", "#b15be2"),
        "rare" => ("Nadir", "#3192ff"),
        "uncommon" => ("Sıradışı", "#60aa3a"),
        "common" => ("Yaygın", "#9ca3af"),
        "marvel" => ("Marvel", "#ed1d24"),
        "dc" => ("DC", "#2b6cb0"),
        "icon" => ("İkon Serisi", "#22d3ee"),
        "gaming" | "gaminglegends" => ("Oyun Efsaneleri", "#7c6bff"),
        "starwars" => ("Star Wars", "#3b82f6"),
        "shadow" => ("Gölge Serisi", "#64748b"),
        "slurp" => ("Gazoz Serisi", "#06b6d4"),
        "lava" => ("Lav Serisi", "#f97316"),
        "frozen" => ("Donmuş Seri", "#7dd3fc"),
        "dark" => ("Karanlık Seri", "#a855f7"),
        _ => ("Kozmetik", "#94a3b8"),
    }
}

pub async fn search_fortnite_cosmetics(
    http: &reqwest::Client,
    caches: &crate::epic::fortnite::FortniteCaches,
    query: &str,
) -> Result<Vec<crate::storage::WishlistItem>> {
    let trimmed = query.trim();
    if trimmed.len() < 2 {
        return Ok(Vec::new());
    }

    let encoded: String = url::form_urlencoded::byte_serialize(trimmed.as_bytes()).collect();
    let urls = [
        format!(
            "https://fortnite-api.com/v2/cosmetics/br/search/all?name={encoded}&matchMethod=contains&language=tr&searchLanguage=tr"
        ),
        format!(
            "https://fortnite-api.com/v2/cosmetics/br/search/all?name={encoded}&matchMethod=contains&language=tr&searchLanguage=en"
        ),
    ];

    let mut raw_items: Vec<Value> = Vec::new();
    for url in &urls {
        let Ok(resp) = http.get(url).timeout(Duration::from_secs(6)).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        if let Ok(json) = resp.json::<Value>().await {
            if let Some(arr) = json.get("data").and_then(|v| v.as_array()) {
                for item in arr {
                    let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    if !id.is_empty()
                        && !raw_items
                            .iter()
                            .any(|x| x.get("id").and_then(|v| v.as_str()) == Some(id))
                    {
                        raw_items.push(item.clone());
                    }
                    if raw_items.len() >= 24 {
                        break;
                    }
                }
            }
        }
        if raw_items.len() >= 12 {
            break;
        }
    }

    let now_iso = Utc::now().to_rfc3339();
    if raw_items.is_empty() {
        // Fallback: search the cached/fn-api Turkish cosmetics catalog locally when fortnite-api.com is down.
        let catalog = caches.get_cosmetics_catalog(http).await;
        let q_lower = trimmed.to_lowercase();
        let mut matched: Vec<(u8, &crate::epic::fortnite::CosmeticCatalogMeta)> = catalog
            .values()
            .filter_map(|m| {
                let name_l = m.name.to_lowercase();
                let id_l = m.id.to_ascii_lowercase();
                if name_l == q_lower || id_l == q_lower {
                    Some((0, m))
                } else if name_l.starts_with(&q_lower) {
                    Some((1, m))
                } else if name_l.contains(&q_lower) || id_l.contains(&q_lower) {
                    Some((2, m))
                } else {
                    None
                }
            })
            .collect();
        matched.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));

        let mut fallback_results = Vec::new();
        for (_, m) in matched.into_iter().take(24) {
            let (default_label, color) = wishlist_rarity_color(&m.rarity_value);
            let rarity_label = if m.rarity_display.trim().is_empty() {
                default_label.to_string()
            } else {
                m.rarity_display.clone()
            };
            let item_type = if m.type_display.trim().is_empty() {
                "Kozmetik".to_string()
            } else {
                m.type_display.clone()
            };
            fallback_results.push(crate::storage::WishlistItem {
                id: m.id.clone(),
                name: m.name.clone(),
                item_type,
                rarity_label,
                rarity_color: color.to_string(),
                image_url: m.icon_url.clone().or_else(|| m.small_icon_url.clone()),
                added_at: now_iso.clone(),
            });
        }
        return Ok(fallback_results);
    }

    let mut results = Vec::with_capacity(raw_items.len());
    for item in raw_items.into_iter().take(24) {
        let Some(id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(id)
            .to_string();
        let item_type = item
            .pointer("/type/displayValue")
            .and_then(|v| v.as_str())
            .unwrap_or("Kozmetik")
            .to_string();
        let rarity_val = item
            .pointer("/rarity/value")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let (default_label, color) = wishlist_rarity_color(rarity_val);
        let rarity_label = item
            .pointer("/rarity/displayValue")
            .and_then(|v| v.as_str())
            .unwrap_or(default_label)
            .to_string();
        let image_url = item
            .pointer("/images/icon")
            .or_else(|| item.pointer("/images/smallIcon"))
            .or_else(|| item.pointer("/images/featured"))
            .and_then(|v| v.as_str())
            .map(str::to_string);

        results.push(crate::storage::WishlistItem {
            id: id.to_string(),
            name,
            item_type,
            rarity_label,
            rarity_color: color.to_string(),
            image_url,
            added_at: now_iso.clone(),
        });
    }

    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crew_subscription_parsing_handles_active_and_streak() {
        let now = parse_iso_utc("2026-12-25T12:00:00Z").unwrap();
        let cc = json!({
            "stats": {
                "attributes": {
                    "subscriptions": [{
                        "subscriptionStartDate": "2026-10-15T10:00:00Z",
                        "subscriptionEndDate": "2027-01-15T10:00:00Z",
                        "lastRenewalRewardDate": "2026-12-15T10:00:00Z",
                        "autoRenewState": "AutoRenewEnabled",
                        "appStore": "EpicPurchasingService",
                        "renewalTenure": 3
                    }]
                }
            }
        });
        let info = parse_crew_from_common_core(&cc, now);
        assert!(info.is_active);
        assert!(info.auto_renew);
        assert_eq!(info.streak_months, 3);
        assert_eq!(info.renewal_tenure, Some(3));
        assert!(info.max_streak_12m >= 3);
    }

    #[test]
    fn winterfest_s44_parsing_enforces_prerequisites_and_token_keys() {
        let now = parse_iso_utc("2026-12-25T12:00:00Z").unwrap();
        let athena = json!({
            "items": {
                "graph-guid-1": {
                    "templateId": "AthenaRewardGraph:s44_winterfest",
                    "attributes": {
                        "unlock_epoch": "2026-12-18T11:00:00Z",
                        "reward_nodes_claimed": ["ERG.Node.A.3", "ERG.Node.A.4"],
                        "reward_keys": [{
                            "static_key_max_count": 14,
                            "unlock_keys_used": 2,
                            "static_key_template_id": "Token:athena_s44_winterfest_key"
                        }]
                    }
                },
                "key-item-1": {
                    "templateId": "Token:athena_s44_winterfest_key",
                    "quantity": 3
                }
            }
        });
        let ov = parse_winterfest_from_athena("acc1", "TestUser", &athena, now);
        assert!(ov.active);
        assert_eq!(ov.remaining_keys, 3);
        assert_eq!(ov.claimed_count, 2);
        assert_eq!(ov.day_num, 8);
        assert_eq!(ov.cards.len(), 14);
        // A1 requires 4 claimed -> must be locked
        let a1 = ov.cards.iter().find(|c| c.code == "A1").unwrap();
        assert!(a1.locked);
        assert!(!a1.can_claim);
        // A3 already claimed
        let a3 = ov.cards.iter().find(|c| c.code == "A3").unwrap();
        assert!(a3.claimed);
        // A5 has 0 req and 3 keys -> claimable
        let a5 = ov.cards.iter().find(|c| c.code == "A5").unwrap();
        assert!(a5.can_claim);
    }

    #[test]
    fn parses_epic_free_games_current_and_upcoming() {
        let now = parse_iso_utc("2026-12-25T18:00:00Z").unwrap();
        let payload = json!({
            "data": {
                "Catalog": {
                    "searchStore": {
                        "elements": [
                            {
                                "id": "mystery-11",
                                "title": "Mystery Game 11 - Holiday Sale 2026",
                                "description": "Gizemli oyun",
                                "productSlug": "[]",
                                "keyImages": [{ "type": "VaultClosed", "url": "https://cdn1.epicgames.com/mystery.jpg" }],
                                "promotions": {
                                    "promotionalOffers": [],
                                    "upcomingPromotionalOffers": [{
                                        "promotionalOffers": [{
                                            "startDate": "2026-12-26T16:00:00Z",
                                            "endDate": "2026-12-27T16:00:00Z",
                                            "discountSetting": { "discountPercentage": 0 }
                                        }]
                                    }]
                                }
                            },
                            {
                                "id": "deathloop-1",
                                "namespace": "d5241c76f178492ea1540fce45616757",
                                "offerType": "OTHERS",
                                "title": "DEATHLOOP",
                                "description": "FPS aksiyon",
                                "productSlug": "deathloop",
                                "price": { "totalPrice": { "fmtPrice": { "originalPrice": "539,00 TL" } } },
                                "keyImages": [{ "type": "OfferImageWide", "url": "https://cdn1.epicgames.com/deathloop.jpg" }],
                                "promotions": {
                                    "promotionalOffers": [{
                                        "promotionalOffers": [{
                                            "startDate": "2026-12-25T16:00:00Z",
                                            "endDate": "2026-12-26T16:00:00Z",
                                            "discountSetting": { "discountPercentage": 0 }
                                        }]
                                    }],
                                    "upcomingPromotionalOffers": []
                                }
                            }
                        ]
                    }
                }
            }
        });
        let games = parse_epic_free_games(&payload, now);
        assert_eq!(games.len(), 2);
        assert_eq!(games[0].title, "DEATHLOOP");
        assert_eq!(games[0].namespace, "d5241c76f178492ea1540fce45616757");
        assert_eq!(games[0].status, "free_now");
        assert_eq!(games[0].store_url, "https://store.epicgames.com/tr/p/deathloop");
        assert_eq!(games[0].original_price.as_deref(), Some("539,00 TL"));
        assert!(!games[0].is_mystery);
        assert_eq!(games[1].status, "upcoming");
        assert!(games[1].is_mystery);
        assert_eq!(games[1].store_url, "https://store.epicgames.com/tr/free-games");

        // Verify store-content productHome real offer extraction for unlocked Mystery Vault titles
        let store_content = json!({
            "pages": [
                {
                    "_title": "deluxe edition",
                    "type": "offer",
                    "offer": { "id": "40a96ee1c902442085394b4e70a0ba22", "namespace": "7dee3ddeac7d427eb35def472be64d9c" }
                },
                {
                    "_title": "home",
                    "type": "productHome",
                    "offer": { "id": "b1f88c2f7d114879838a3e79d1d6f163", "namespace": "7dee3ddeac7d427eb35def472be64d9c" }
                }
            ]
        });
        assert_eq!(
            extract_product_home_offer(&store_content),
            Some((
                "b1f88c2f7d114879838a3e79d1d6f163".to_string(),
                "7dee3ddeac7d427eb35def472be64d9c".to_string()
            ))
        );

        // Verify Akamai storefrontLayout real offer extraction (when CMS is 404, e.g. UNBEATABLE)
        let storefront_layout = json!({
            "data": {
                "Storefront": {
                    "storefrontModulesPaginated": {
                        "modules": [
                            {
                                "id": "branded-list-new-releases",
                                "offers": [
                                    {
                                        "id": "0d42c23fb677435c9a8acbc5531f52e7",
                                        "namespace": "3d959ae706fd45b5ba4d7d0de7cdae4f",
                                        "offer": {
                                            "id": "0d42c23fb677435c9a8acbc5531f52e7",
                                            "namespace": "3d959ae706fd45b5ba4d7d0de7cdae4f",
                                            "title": "UNBEATABLE",
                                            "catalogNs": {
                                                "mappings": [{ "pageSlug": "unbeatable-e0ea49" }]
                                            },
                                            "price": {
                                                "totalPrice": {
                                                    "discountPrice": 0,
                                                    "fmtPrice": { "originalPrice": "₺1.000,00" }
                                                }
                                            }
                                        }
                                    }
                                ]
                            }
                        ]
                    }
                }
            }
        });
        assert_eq!(
            extract_storefront_layout_offer(&storefront_layout, Some("unbeatable-e0ea49"), "UNBEATABLE"),
            Some((
                "0d42c23fb677435c9a8acbc5531f52e7".to_string(),
                "3d959ae706fd45b5ba4d7d0de7cdae4f".to_string(),
                Some("₺1.000,00".to_string())
            ))
        );

        // Verify numeric Epic price formatting + GraphQL catalog offer ranking (e.g. Monument Valley 3)
        assert_eq!(
            format_epic_total_price(&json!({
                "originalPrice": 20600,
                "currencyCode": "TRY",
                "currencyInfo": { "decimals": 2 },
                "fmtPrice": null
            })),
            Some("₺206,00".to_string())
        );
        assert_eq!(
            format_epic_total_price(&json!({
                "originalPrice": 124999,
                "currencyCode": "TRY",
                "currencyInfo": { "decimals": 2 }
            })),
            Some("₺1.249,99".to_string())
        );

        let search_elements = vec![
            json!({
                "id": "c44e9c5a41fd409baca8acb28887ecd8",
                "namespace": "d5241c76f178492ea1540fce45616757",
                "title": "Monument Valley 3",
                "productSlug": "monument-valley-3-e8f642",
                "offerType": "OTHERS",
                "price": { "totalPrice": { "discountPrice": 0, "originalPrice": 0 } }
            }),
            json!({
                "id": "paid-deluxe",
                "namespace": "a5a82a0ca371468cb35a9a47e4747082",
                "title": "Monument Valley 3 Deluxe",
                "offerType": "EDITION",
                "isCodeRedemptionOnly": false,
                "price": { "totalPrice": { "discountPrice": 35000, "originalPrice": 35000, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 } } }
            }),
            json!({
                "id": "359f0e7d08a14b6db656522f016e5ea5",
                "namespace": "a5a82a0ca371468cb35a9a47e4747082",
                "title": "Monument Valley 3",
                "offerType": "BASE_GAME",
                "isCodeRedemptionOnly": false,
                "catalogNs": { "mappings": [{ "pageSlug": "monument-valley-3-e8f642" }] },
                "price": { "totalPrice": { "discountPrice": 0, "originalPrice": 20600, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 }, "fmtPrice": null } }
            }),
        ];
        assert_eq!(
            pick_best_catalog_offer(
                &search_elements,
                Some("monument-valley-3-e8f642"),
                "Monument Valley 3",
                None,
                false
            ),
            Some((
                "359f0e7d08a14b6db656522f016e5ea5".to_string(),
                "a5a82a0ca371468cb35a9a47e4747082".to_string(),
                Some("₺206,00".to_string())
            ))
        );
    }

    #[test]
    fn filters_strictly_100_percent_discounted_paid_offers_excluding_f2p() {
        let elements = vec![
            // Permanently Free-to-Play (originalPrice == 0) -> MUST BE REJECTED!
            json!({
                "id": "fn-f2p-offer",
                "namespace": "fn",
                "title": "Fortnite",
                "offerType": "BASE_GAME",
                "isCodeRedemptionOnly": false,
                "price": { "totalPrice": { "originalPrice": 0, "discountPrice": 0, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 } } }
            }),
            // Paid game discounted 100% -> MUST BE INCLUDED!
            json!({
                "id": "d37f3694e7a04edb8347f3cb6320f9d3",
                "namespace": "df37f065c3f14eadbf011177396e2966",
                "title": "Alien: Isolation",
                "offerType": "BASE_GAME",
                "isCodeRedemptionOnly": false,
                "catalogNs": { "mappings": [{ "pageSlug": "alien-isolation" }] },
                "price": { "totalPrice": { "originalPrice": 37900, "discountPrice": 0, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 } } }
            }),
            // Duplicate of same offer -> MUST BE DEDUPED!
            json!({
                "id": "d37f3694e7a04edb8347f3cb6320f9d3",
                "namespace": "df37f065c3f14eadbf011177396e2966",
                "title": "Alien: Isolation",
                "offerType": "BASE_GAME",
                "isCodeRedemptionOnly": false,
                "price": { "totalPrice": { "originalPrice": 37900, "discountPrice": 0, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 } } }
            }),
            // Paid DLC 100% off -> EXCLUDED (only BASE_GAME / BUNDLE / EDITION)
            json!({
                "id": "dlc-1",
                "namespace": "ns-dlc",
                "title": "Some DLC Pack",
                "offerType": "DLC",
                "isCodeRedemptionOnly": false,
                "price": { "totalPrice": { "originalPrice": 5000, "discountPrice": 0, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 } } }
            }),
            // Code-redemption-only -> EXCLUDED
            json!({
                "id": "code-only-1",
                "namespace": "ns-code",
                "title": "Code Only Game",
                "offerType": "BASE_GAME",
                "isCodeRedemptionOnly": true,
                "price": { "totalPrice": { "originalPrice": 9900, "discountPrice": 0, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 } } }
            }),
            // 95% discounted paid game (discountPrice > 0) -> EXCLUDED and sets hit_paid = true!
            json!({
                "id": "paid-game-1",
                "namespace": "ns-paid",
                "title": "Larva Mortus",
                "offerType": "BASE_GAME",
                "isCodeRedemptionOnly": false,
                "price": { "totalPrice": { "originalPrice": 500, "discountPrice": 100, "currencyCode": "TRY", "currencyInfo": { "decimals": 2 } } }
            }),
        ];

        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let hit_paid = parse_100_percent_off_elements(&elements, &mut out, &mut seen);
        assert!(hit_paid);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].title, "Alien: Isolation");
        assert_eq!(out[0].original_price, "₺379,00");
        assert_eq!(out[0].store_url, "https://store.epicgames.com/tr/p/alien-isolation");
    }

    #[tokio::test]
    #[ignore = "Requires live network access to Epic Store APIs"]
    async fn live_epic_free_games_resolution() {
        let http = crate::epic::build_http_client();
        let games = fetch_epic_free_games(&http)
            .await
            .expect("fetch_epic_free_games failed");
        println!("FREE_GAMES_COUNT={}", games.len());
        for g in &games {
            println!(
                "  FREE: title={:?} status={} mystery={} id={} ns={} price={:?} url={}",
                g.title, g.status, g.is_mystery, g.id, g.namespace, g.original_price, g.store_url
            );
            if g.status == "free_now" && !g.is_mystery {
                assert!(
                    !g.namespace.eq_ignore_ascii_case(EPIC_VAULT_PLACEHOLDER_NS),
                    "Unlocked free game '{}' must NOT stay on placeholder vault namespace!",
                    g.title
                );
                assert!(!g.id.is_empty());
            }
        }
        assert!(
            games.iter().any(|g| g.status == "free_now" && !g.is_mystery),
            "Expected at least one unlocked free_now game"
        );
    }

    #[tokio::test]
    #[ignore = "Requires live network + local Nexus Launcher vault"]
    async fn live_eglv2_quick_purchase_probe() {
        let storage = crate::storage::StorageManager::new().expect("storage");
        let vault = storage.load_vault().expect("vault");
        let active_id = vault
            .active_account_id
            .clone()
            .or_else(|| vault.order.first().cloned())
            .expect("no account in local vault");
        let mut acc = vault.accounts.get(&active_id).expect("acc").clone();
        let http = crate::epic::build_http_client();

        let games = fetch_epic_free_games(&http).await.expect("free games");
        let free_now = games
            .into_iter()
            .find(|g| g.status == "free_now" && !g.is_mystery)
            .expect("no unlocked free_now game");

        println!(
            "PROBE_GAME: title={:?} id={} ns={} acc={}",
            free_now.title, free_now.id, free_now.namespace, acc.display_name
        );

        let token_res = crate::epic::auth::mint_eglv2_token(&http, &mut acc).await;
        match &token_res {
            Ok(tok) => println!("EGLV2_TOKEN_OK: len={}", tok.len()),
            Err(e) => println!("EGLV2_TOKEN_ERR: {e}"),
        }

        let outcome = quick_purchase_free_game(&http, &mut acc, &free_now.id, &free_now.namespace).await;
        println!("QUICK_PURCHASE_OUTCOME: {outcome:?}");
    }
}
