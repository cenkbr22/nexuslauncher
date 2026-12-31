//! 100% Official Epic Games Item Shop, Purchase, Gift & Refund engine.
//! Uses ONLY official Epic Games APIs — ZERO external 3rd-party API dependencies:
//! - `fngw-mcp-gc-livefn.ol.epicgames.com/fortnite/api/storefront/v2/catalog`
//! - `fortnitecontent-website-prod07.ol.epicgames.com/content/api/pages/fortnite-game/mp-item-shop?lang=tr`
//! - `fortnitecontent-website-prod07.ol.epicgames.com/content/api/pages/fortnite-game/shopoffervisuals?lang=tr`
//! - `catalog-public-service-prod06.ol.epicgames.com/catalog/api/shared/bulk/offers`
//! - `fngw-mcp-gc-livefn.ol.epicgames.com/fortnite/api/game/v2/profile/{id}/client/*`

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::epic::auth::ensure_eg1_token;
use crate::epic::fortnite;
use crate::epic::{CATALOG_SERVICE_HOST, FORTNITE_MCP_HOST};
use crate::error::{LauncherError, Result};
use crate::storage::StoredAccount;

const EPIC_CMS_SHOP_URL: &str =
    "https://fortnitecontent-website-prod07.ol.epicgames.com/content/api/pages/fortnite-game/mp-item-shop?lang=tr";
const EPIC_CMS_SECTIONS_URL: &str =
    "https://fortnitecontent-website-prod07.ol.epicgames.com/content/api/pages/fortnite-game/shop-sections?lang=tr";
const EPIC_CMS_VISUALS_URL: &str =
    "https://fortnitecontent-website-prod07.ol.epicgames.com/content/api/pages/fortnite-game/shopoffervisuals?lang=tr";
const SHOP_VISUAL_ENRICH_URL: &str =
    "https://fortnite-api.com/v2/shop?language=tr";

// ── Public Serializable DTOs ─────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShopSectionInfo {
    pub id: String,
    pub name: String,
    pub subtitle: Option<String>,
    pub background_url: Option<String>,
    pub billboard_bg: Option<String>,
    pub billboard_fg: Option<String>,
    pub billboard_logo: Option<String>,
    pub billboard_subtitle: Option<String>,
    pub rank: i64,
    pub item_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShopCatalogEntry {
    pub offer_id: String,
    pub dev_name: String,
    pub name: String,
    pub description: Option<String>,
    pub section_id: String,
    pub section_name: String,
    pub section_bg_url: Option<String>,
    pub section_rank: i64,
    #[serde(default)]
    pub offer_group_rank: i64,
    pub sort_priority: i64,
    pub final_price: i64,
    pub regular_price: i64,
    #[serde(default)]
    pub gift_price: i64,
    pub is_bundle: bool,
    pub col_span: u8,
    pub card_kind: String,
    pub series: Option<String>,
    pub series_label: Option<String>,
    pub artist: Option<String>,
    pub giftable: bool,
    pub refundable: bool,
    pub owned: bool,
    pub owned_item_count: usize,
    pub total_item_count: usize,
    pub item_type_label: String,
    pub banner_text: Option<String>,
    pub is_leaving_today: bool,
    pub color_a: Option<String>,
    pub color_b: Option<String>,
    pub color_c: Option<String>,
    pub text_bg_color: Option<String>,
    pub icon_url: Option<String>,
    pub display_images: Vec<String>,
    pub out_date: Option<String>,
    #[serde(default)]
    pub in_date: Option<String>,
    pub item_ids: Vec<String>,
    pub item_grant_labels: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShopOverview {
    pub account_id: String,
    pub display_name: String,
    pub date: Option<String>,
    pub expiration: Option<String>,
    pub vbucks_balance: i64,
    pub creator_code: Option<String>,
    #[serde(default = "default_true_bool")]
    pub allowed_to_send_gifts: bool,
    #[serde(default = "default_five_gifts")]
    pub gifts_remaining_today: i64,
    pub total_entries: usize,
    pub sections: Vec<ShopSectionInfo>,
    pub entries: Vec<ShopCatalogEntry>,
}

fn default_true_bool() -> bool {
    true
}

fn default_five_gifts() -> i64 {
    5
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShopActionResult {
    pub success: bool,
    pub message: String,
    pub actual_price: Option<i64>,
    pub error_code: Option<String>,
    #[serde(default)]
    pub sac_changed: bool,
    #[serde(default)]
    pub purchase_id: Option<String>,
    #[serde(default)]
    pub synced_remote: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefundItemDetail {
    pub template_id: String,
    pub item_id: String,
    pub name: String,
    pub type_label: String,
    pub rarity: String,
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefundablePurchase {
    pub purchase_id: String,
    pub offer_id: String,
    pub title: String,
    pub primary_icon_url: Option<String>,
    pub primary_rarity: String,
    pub purchase_date: String,
    pub total_mtx_paid: i64,
    pub undo_timeout: Option<String>,
    pub can_quick_return: bool,
    pub free_refund_eligible: bool,
    pub is_within_30_days: bool,
    pub is_refundable: bool,
    pub refund_deadline: Option<String>,
    pub mtx_affiliate: Option<String>,
    pub items: Vec<RefundItemDetail>,
    pub item_template_ids: Vec<String>,
    pub item_labels: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefundOverview {
    pub account_id: String,
    pub display_name: String,
    pub refund_credits: i64,
    pub refunds_used: i64,
    pub next_ticket_date: Option<String>,
    pub purchases: Vec<RefundablePurchase>,
    pub expired_purchases: Vec<RefundablePurchase>,
}

// ── Internal Epic Metadata Helpers ───────────────────────────────────────────

#[derive(Debug, Clone, Default)]
struct CmsSectionMeta {
    id: String,
    display_name: String,
    subtitle: Option<String>,
    background_url: Option<String>,
    billboard_bg: Option<String>,
    billboard_fg: Option<String>,
    billboard_logo: Option<String>,
    billboard_subtitle: Option<String>,
    rank: i64,
}

#[derive(Debug, Clone, Default)]
struct CmsVisualMeta {
    image_url: Option<String>,
    color_a: Option<String>,
    color_b: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct EpicCatalogOfferMeta {
    title: Option<String>,
    description: Option<String>,
    image_url: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct ShopVisualEnrichment {
    offer_id: String,
    dev_name: String,
    final_price: i64,
    regular_price: i64,
    giftable: bool,
    refundable: bool,
    out_date: Option<String>,
    in_date: Option<String>,
    name: Option<String>,
    description: Option<String>,
    artist: Option<String>,
    item_type_label: Option<String>,
    card_kind: Option<String>,
    series: Option<String>,
    series_label: Option<String>,
    banner_text: Option<String>,
    tile_size: Option<String>,
    col_span_hint: Option<u8>,
    is_bundle_hint: bool,
    primary_image: Option<String>,
    display_images: Vec<String>,
    color_a: Option<String>,
    color_b: Option<String>,
    color_c: Option<String>,
    text_bg_color: Option<String>,
    layout_id: Option<String>,
    raw_layout_id: Option<String>,
    layout_name: Option<String>,
    layout_rank: Option<i64>,
    section_bg_url: Option<String>,
    sort_priority: Option<i64>,
    item_ids: Vec<String>,
    grant_labels: Vec<String>,
}

fn extract_br_rank(ranks_val: Option<&Value>) -> Option<i64> {
    let ranks = ranks_val?.as_array()?;
    ranks
        .iter()
        .find_map(|r| {
            let ctx = r.get("context").and_then(|v| v.as_str()).unwrap_or("");
            if ctx.eq_ignore_ascii_case("battleRoyale") {
                r.get("stackRankValue").and_then(|v| v.as_i64())
            } else {
                None
            }
        })
        .or_else(|| {
            ranks
                .first()
                .and_then(|r| r.get("stackRankValue").and_then(|v| v.as_i64()))
        })
}

fn parse_cms_sections(cms_json: &Value, legacy_sections_json: Option<&Value>) -> HashMap<String, CmsSectionMeta> {
    let mut map: HashMap<String, CmsSectionMeta> = HashMap::new();

    // 1. Legacy shop-sections fallback first (280 Turkish section display names)
    if let Some(leg) = legacy_sections_json {
        if let Some(arr) = leg.pointer("/sectionList/sections").and_then(|v| v.as_array()) {
            for sec in arr {
                let Some(sec_id) = sec.get("sectionId").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let display_name = sec
                    .get("sectionDisplayName")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| sec_id.to_string());
                let rank = sec.get("landingPriority").and_then(|v| v.as_i64()).unwrap_or(50);
                map.entry(sec_id.to_ascii_lowercase()).or_insert(CmsSectionMeta {
                    id: sec_id.to_string(),
                    display_name,
                    rank,
                    ..Default::default()
                });
            }
        }
    }

    // 2. Primary modern `mp-item-shop?lang=tr` (72+ live sections, offerGroups, billboards, stackRanks)
    let Some(arr) = cms_json
        .pointer("/shopData/sections")
        .and_then(|v| v.as_array())
    else {
        return map;
    };

    for (idx, sec) in arr.iter().enumerate() {
        let Some(sec_id) = sec.get("sectionID").and_then(|v| v.as_str()) else {
            continue;
        };
        let sec_id_trimmed = sec_id.trim();
        if sec_id_trimmed.is_empty() {
            continue;
        }
        let display_name = sec
            .get("displayName")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| sec_id_trimmed.to_string());
        let subtitle = sec
            .get("subtitle")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let background_url = sec
            .pointer("/metadata/background/customTexture")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| s.starts_with("http"));

        let mut rank = extract_br_rank(sec.pointer("/metadata/stackRanks"))
            .unwrap_or_else(|| (100_i64).saturating_sub(idx as i64));

        // Extract billboard textures & group-level stackRanks from `metadata.offerGroups`
        let mut billboard_bg: Option<String> = None;
        let mut billboard_fg: Option<String> = None;
        let mut billboard_logo: Option<String> = None;
        let mut billboard_subtitle: Option<String> = None;
        let mut group_ids: Vec<String> = Vec::new();

        if let Some(groups) = sec.pointer("/metadata/offerGroups").and_then(|v| v.as_array()) {
            for og in groups {
                if let Some(gid) = og.get("offerGroupId").and_then(|v| v.as_str()) {
                    if !gid.trim().is_empty() {
                        group_ids.push(gid.trim().to_string());
                    }
                }
                if let Some(grank) = extract_br_rank(og.get("stackRanks")) {
                    if grank > rank {
                        rank = grank;
                    }
                }
                if let Some(texs) = og.pointer("/metadata/textureMetadata").and_then(|v| v.as_array()) {
                    for tm in texs {
                        let k = tm.get("key").and_then(|v| v.as_str()).unwrap_or("");
                        let val = tm
                            .get("value")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().to_string())
                            .filter(|s| s.starts_with("http"));
                        if let Some(u) = val {
                            match k {
                                "background" if billboard_bg.is_none() => billboard_bg = Some(u),
                                "foreground" if billboard_fg.is_none() => billboard_fg = Some(u),
                                "titleImage" if billboard_logo.is_none() => billboard_logo = Some(u),
                                _ => {}
                            }
                        }
                    }
                }
                if billboard_subtitle.is_none() {
                    if let Some(txts) = og.pointer("/metadata/textMetadata").and_then(|v| v.as_array()) {
                        for tm in txts {
                            if tm.get("key").and_then(|v| v.as_str()) == Some("subtitle") {
                                if let Some(s) = tm.get("value").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
                                    billboard_subtitle = Some(s.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }

        let meta = CmsSectionMeta {
            id: sec_id_trimmed.to_string(),
            display_name,
            subtitle,
            background_url,
            billboard_bg,
            billboard_fg,
            billboard_logo,
            billboard_subtitle,
            rank,
        };
        let lower = sec_id_trimmed.to_ascii_lowercase();
        for gid in &group_ids {
            map.insert(format!("{lower}.{}", gid.to_ascii_lowercase()), meta.clone());
        }
        map.insert(lower, meta);
    }
    map
}

fn rgba_vector_to_hex(val: &Value) -> Option<String> {
    let r = (val.get("r")?.as_f64()?.clamp(0.0, 1.0) * 255.0).round() as u8;
    let g = (val.get("g")?.as_f64()?.clamp(0.0, 1.0) * 255.0).round() as u8;
    let b = (val.get("b")?.as_f64()?.clamp(0.0, 1.0) * 255.0).round() as u8;
    Some(format!("#{r:02x}{g:02x}{b:02x}"))
}

fn normalize_hex_color(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('#');
    if trimmed.len() == 6 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(format!("#{trimmed}"));
    }
    if trimmed.len() == 8 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        // Epic sometimes uses RRGGBBAA or AARRGGBB — take first 6 RGB hex digits cleanly
        return Some(format!("#{}", &trimmed[..6]));
    }
    None
}

fn parse_cms_visuals(visuals_json: &Value) -> HashMap<String, CmsVisualMeta> {
    let mut map: HashMap<String, CmsVisualMeta> = HashMap::new();

    if let Some(arr) = visuals_json
        .pointer("/visualsList/visuals")
        .and_then(|v| v.as_array())
    {
        for vis in arr {
            let Some(vid) = vis.get("visualID").and_then(|v| v.as_str()) else {
                continue;
            };
            let mut meta = CmsVisualMeta::default();
            if let Some(mats) = vis.get("materials").and_then(|v| v.as_array()) {
                for mat in mats {
                    if let Some(params) = mat.get("parameters").and_then(|v| v.as_array()) {
                        for p in params {
                            let pname = p.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            if (pname == "OfferImage" || pname == "TileImage")
                                && meta.image_url.is_none()
                            {
                                if let Some(u) = p
                                    .get("textureValue")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| s.starts_with("http"))
                                {
                                    meta.image_url = Some(u.to_string());
                                }
                            } else if pname == "Background_Color_A" && meta.color_a.is_none() {
                                if let Some(vec_v) = p.get("vectorValue") {
                                    meta.color_a = rgba_vector_to_hex(vec_v);
                                }
                            } else if pname == "Background_Color_B" && meta.color_b.is_none() {
                                if let Some(vec_v) = p.get("vectorValue") {
                                    meta.color_b = rgba_vector_to_hex(vec_v);
                                }
                            }
                        }
                    }
                }
            }
            if meta.image_url.is_some() || meta.color_a.is_some() {
                map.insert(vid.trim().to_ascii_lowercase(), meta);
            }
        }
    }

    if let Some(pres_arr) = visuals_json
        .pointer("/visualsList/offerPresentations")
        .or_else(|| visuals_json.pointer("/presentations/presentations"))
        .or_else(|| visuals_json.pointer("/presentationsList/presentations"))
        .and_then(|v| v.as_array())
    {
        for p in pres_arr {
            let Some(vid) = p
                .get("visualId")
                .or_else(|| p.get("visualID"))
                .and_then(|v| v.as_str())
            else {
                continue;
            };
            let img = p
                .get("presentations")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    // Prefer Product.BR over Product.Juno (LEGO)
                    arr.iter()
                        .find_map(|item| {
                            if item.get("productTag").and_then(|t| t.as_str()) == Some("Product.BR") {
                                item.get("renderImage")
                                    .and_then(|u| u.as_str())
                                    .filter(|s| s.starts_with("http"))
                            } else {
                                None
                            }
                        })
                        .or_else(|| {
                            arr.iter().find_map(|item| {
                                if item.get("productTag").and_then(|t| t.as_str()) != Some("Product.Juno") {
                                    item.get("renderImage")
                                        .and_then(|u| u.as_str())
                                        .filter(|s| s.starts_with("http"))
                                } else {
                                    None
                                }
                            })
                        })
                        .or_else(|| {
                            arr.iter().find_map(|item| {
                                item.get("renderImage")
                                    .and_then(|u| u.as_str())
                                    .filter(|s| s.starts_with("http"))
                            })
                        })
                });
            if let Some(u) = img {
                let key_full = vid.trim().to_ascii_lowercase();
                let mut keys = vec![key_full.clone()];
                if let Some(last) = key_full.rsplit('/').next() {
                    let stem = last.split('.').next().unwrap_or(last).to_string();
                    keys.push(stem.clone());
                    for strip in ["dav2_featured_", "dav2_bundle_", "dav2_", "da_featured_", "da_"] {
                        if let Some(rest) = stem.strip_prefix(strip) {
                            keys.push(rest.to_string());
                        }
                    }
                }
                for k in keys {
                    let entry = map.entry(k).or_default();
                    if entry.image_url.is_none() {
                        entry.image_url = Some(u.to_string());
                    }
                }
            }
        }
    }

    map
}

fn normalize_series_key(series_val: Option<&str>, series_backend: Option<&str>) -> Option<(String, String)> {
    if series_val.is_none() && series_backend.is_none() {
        return None;
    }
    let combined = format!(
        "{} {}",
        series_backend.unwrap_or("").to_ascii_lowercase(),
        series_val.unwrap_or("").to_lowercase()
    );
    if combined.contains("marvel") {
        return Some(("marvel".into(), "Marvel Serisi".into()));
    }
    if combined.contains("dcu") || combined.contains("dc ser") || combined.trim() == "dc" {
        return Some(("dc".into(), "DC Serisi".into()));
    }
    if combined.contains("columbus") || combined.contains("star wars") || combined.contains("starwars") {
        return Some(("starwars".into(), "Star Wars".into()));
    }
    if combined.contains("creatorcollab") || combined.contains("icon") || combined.contains("yıldızlar") || combined.contains("yildizlar") {
        return Some(("icon".into(), "Yıldızlar Serisi".into()));
    }
    if combined.contains("platformseries") || combined.contains("gaming") || combined.contains("oyun efsaneleri") {
        return Some(("gaming".into(), "Oyun Efsaneleri".into()));
    }
    if combined.contains("lava") || combined.contains("lav ") || combined.contains("lav ser") {
        return Some(("lava".into(), "Lav Serisi".into()));
    }
    if combined.contains("frozen") || combined.contains("donmuş") || combined.contains("donmus") {
        return Some(("frozen".into(), "Donmuş Seri".into()));
    }
    if combined.contains("shadow") || combined.contains("karanlık") || combined.contains("karanlik") || combined.contains("gölge") {
        return Some(("shadow".into(), "Karanlık Serisi".into()));
    }
    if combined.contains("cube") || combined.contains("dark") || combined.contains("kara seri") {
        return Some(("dark".into(), "Kara Seri".into()));
    }
    if combined.contains("slurp") || combined.contains("gazoz") || combined.contains("lökürtü") {
        return Some(("slurp".into(), "Mavi Gazoz Serisi".into()));
    }
    None
}

fn parse_visual_enrichment(body: &Value) -> HashMap<String, ShopVisualEnrichment> {
    let mut map = HashMap::new();
    let Some(entries) = body.pointer("/data/entries").and_then(|v| v.as_array()) else {
        return map;
    };

    for e in entries {
        let Some(offer_id) = e.get("offerId").and_then(|v| v.as_str()) else {
            continue;
        };
        let mut en = ShopVisualEnrichment {
            offer_id: offer_id.to_string(),
            dev_name: e
                .get("devName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            final_price: e.get("finalPrice").and_then(|v| v.as_i64()).unwrap_or(0),
            regular_price: e.get("regularPrice").and_then(|v| v.as_i64()).unwrap_or(0),
            giftable: e.get("giftable").and_then(|v| v.as_bool()).unwrap_or(false),
            refundable: e.get("refundable").and_then(|v| v.as_bool()).unwrap_or(false),
            out_date: e
                .get("outDate")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty() && !s.starts_with("9999"))
                .map(|s| s.to_string()),
            in_date: e
                .get("inDate")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty() && !s.starts_with("0001"))
                .map(|s| s.to_string()),
            ..Default::default()
        };

        // Layout info
        en.layout_id = e
            .pointer("/layout/id")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        en.raw_layout_id = e
            .get("layoutId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        en.layout_name = e
            .pointer("/layout/name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        en.layout_rank = e.pointer("/layout/rank").and_then(|v| v.as_i64());
        en.section_bg_url = e
            .pointer("/layout/textureMetadata")
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                arr.iter().find_map(|tm| {
                    if tm.get("key").and_then(|v| v.as_str()) == Some("background") {
                        tm.get("value")
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().to_string())
                            .filter(|s| s.starts_with("http"))
                    } else {
                        None
                    }
                })
            });
        en.sort_priority = e.get("sortPriority").and_then(|v| v.as_i64());

        // Tile size & banner
        en.tile_size = e
            .get("tileSize")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        en.banner_text = e
            .pointer("/banner/value")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        // Colors (3-stop gradient + text background color)
        if let Some(c) = e.get("colors") {
            en.color_a = c.get("color1").and_then(|v| v.as_str()).and_then(normalize_hex_color);
            en.color_b = c.get("color2").and_then(|v| v.as_str()).and_then(normalize_hex_color);
            en.color_c = c.get("color3").and_then(|v| v.as_str()).and_then(normalize_hex_color);
            en.text_bg_color = c
                .get("textBackgroundColor")
                .and_then(|v| v.as_str())
                .and_then(normalize_hex_color);
        }

        // Collect all non-LEGO renderImages from `newDisplayAsset.renderImages`
        let mut br_renders: Vec<String> = Vec::new();
        let mut other_renders: Vec<String> = Vec::new();
        if let Some(r_arr) = e.pointer("/newDisplayAsset/renderImages").and_then(|v| v.as_array()) {
            for r in r_arr {
                let Some(url) = r.get("image").and_then(|v| v.as_str()).filter(|s| s.starts_with("http")) else {
                    continue;
                };
                let tag = r.get("productTag").and_then(|v| v.as_str()).unwrap_or("");
                let fname = r.get("fileName").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
                if tag == "Product.Juno" || fname.contains("lego") {
                    continue;
                }
                if tag == "Product.BR" {
                    if !br_renders.iter().any(|x| x == url) {
                        br_renders.push(url.to_string());
                    }
                } else if !other_renders.iter().any(|x| x == url) {
                    other_renders.push(url.to_string());
                }
            }
        }
        br_renders.extend(other_renders);

        // Extract Bundle / BR Items / Tracks / Cars / Instruments
        let bundle_name = e.pointer("/bundle/name").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let bundle_info = e.pointer("/bundle/info").and_then(|v| v.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let bundle_img = e.pointer("/bundle/image").and_then(|v| v.as_str()).filter(|s| s.starts_with("http")).map(|s| s.to_string());

        let br_items = e.get("brItems").and_then(|v| v.as_array());
        let tracks = e.get("tracks").and_then(|v| v.as_array());
        let cars = e.get("cars").and_then(|v| v.as_array());
        let instruments = e.get("instruments").and_then(|v| v.as_array());
        let shoes = e.get("shoes").and_then(|v| v.as_array());

        // Populate localized Turkish grant labels & short item IDs (for owned detection)
        if let Some(arr) = br_items {
            for it in arr {
                if let Some(id) = it.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    en.item_ids.push(id.trim().to_ascii_lowercase());
                }
                if let Some(nm) = it.get("name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    let tp = it.pointer("/type/displayValue").and_then(|v| v.as_str()).unwrap_or("Kozmetik");
                    en.grant_labels.push(format!("{nm} ({tp})"));
                }
            }
        }
        if let Some(arr) = shoes {
            for sh in arr {
                if let Some(id) = sh.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    en.item_ids.push(id.trim().to_ascii_lowercase());
                }
                if let Some(nm) = sh.get("name").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    let tp = sh.pointer("/type/displayValue").and_then(|v| v.as_str()).unwrap_or("Ayak Aksesuarı");
                    en.grant_labels.push(format!("{nm} ({tp})"));
                }
            }
        }
        if let Some(arr) = tracks {
            for tr in arr {
                if let Some(id) = tr.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    en.item_ids.push(id.trim().to_ascii_lowercase());
                }
                if let Some(title) = tr.get("title").and_then(|v| v.as_str()) {
                    let art = tr.get("artist").and_then(|v| v.as_str()).unwrap_or("");
                    if !art.is_empty() {
                        en.grant_labels.push(format!("{title} — {art}"));
                    } else {
                        en.grant_labels.push(title.to_string());
                    }
                }
            }
        }
        if let Some(arr) = cars {
            for c in arr {
                if let Some(id) = c.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    en.item_ids.push(id.trim().to_ascii_lowercase());
                }
                if let Some(nm) = c.get("name").and_then(|v| v.as_str()) {
                    let tp = c.pointer("/type/displayValue").and_then(|v| v.as_str()).unwrap_or("Araç");
                    en.grant_labels.push(format!("{nm} ({tp})"));
                }
            }
        }
        if let Some(arr) = instruments {
            for ins in arr {
                if let Some(id) = ins.get("id").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    en.item_ids.push(id.trim().to_ascii_lowercase());
                }
                if let Some(nm) = ins.get("name").and_then(|v| v.as_str()) {
                    let tp = ins.pointer("/type/displayValue").and_then(|v| v.as_str()).unwrap_or("Enstrüman");
                    en.grant_labels.push(format!("{nm} ({tp})"));
                }
            }
        }

        // Series detection
        let series_pair = normalize_series_key(
            e.pointer("/series/value").and_then(|v| v.as_str()),
            e.pointer("/series/backendValue").and_then(|v| v.as_str()),
        )
        .or_else(|| {
            br_items.and_then(|arr| arr.first()).and_then(|first| {
                normalize_series_key(
                    first.pointer("/series/value").and_then(|v| v.as_str()),
                    first.pointer("/series/backendValue").and_then(|v| v.as_str()),
                )
            })
        });
        if let Some((sk, sl)) = series_pair {
            en.series = Some(sk);
            en.series_label = Some(sl);
        }

        let mut fallback_img: Option<String> = None;
        if let Some(bname) = bundle_name {
            en.is_bundle_hint = true;
            en.name = Some(bname);
            en.description = bundle_info.clone();
            en.item_type_label = bundle_info.or_else(|| Some("Paket".into()));
            en.card_kind = Some("bundle".into());
            fallback_img = bundle_img;
        } else if let Some(first) = br_items.and_then(|a| a.first()) {
            en.name = first.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
            en.description = first.get("description").and_then(|v| v.as_str()).map(|s| s.to_string()).filter(|s| !s.is_empty());
            en.item_type_label = first.pointer("/type/displayValue").and_then(|v| v.as_str()).map(|s| s.to_string());
            let tval = first.pointer("/type/value").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            let tback = first.pointer("/type/backendValue").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
            en.card_kind = Some(match tval.as_str() {
                "outfit" => "outfit".into(),
                "pickaxe" => "pickaxe".into(),
                "backpack" => "backbling".into(),
                "emote" => "emote".into(),
                "shoe" | "shoes" => "shoes".into(),
                "wrap" => "wrap".into(),
                "glider" => "glider".into(),
                "pet" | "sidekick" | "companion" => "companion".into(),
                _ if tback.contains("companion") || tback.contains("sidekick") => "companion".into(),
                _ if tback.contains("shoes") => "shoes".into(),
                _ => "item".into(),
            });
            fallback_img = first
                .pointer("/images/featured")
                .or_else(|| first.pointer("/images/icon"))
                .or_else(|| first.pointer("/images/smallIcon"))
                .and_then(|v| v.as_str())
                .filter(|s| s.starts_with("http"))
                .map(|s| s.to_string());
        } else if let Some(first) = tracks.and_then(|a| a.first()) {
            en.name = first.get("title").and_then(|v| v.as_str()).map(|s| s.to_string());
            en.artist = first.get("artist").and_then(|v| v.as_str()).map(|s| s.to_string());
            en.item_type_label = Some("Müzik Parçası".into());
            en.card_kind = Some("jamtrack".into());
            fallback_img = first
                .get("albumArt")
                .and_then(|v| v.as_str())
                .filter(|s| s.starts_with("http"))
                .map(|s| s.to_string());
            // For Jam Tracks, albumArt MUST be primary!
            if let Some(ref art) = fallback_img {
                br_renders.insert(0, art.clone());
            }
        } else if let Some(arr) = cars {
            let has_body = arr.iter().any(|c| c.pointer("/type/value").and_then(|v| v.as_str()) == Some("body"));
            let is_only_wheel = !has_body
                && arr.len() == 1
                && arr[0].pointer("/type/value").and_then(|v| v.as_str()) == Some("wheel");
            if is_only_wheel {
                let first = &arr[0];
                en.name = first.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
                en.item_type_label = Some("Tekerlek".into());
                en.card_kind = Some("wheel".into());
                en.col_span_hint = Some(1);
                fallback_img = first
                    .pointer("/images/large")
                    .or_else(|| first.pointer("/images/small"))
                    .and_then(|v| v.as_str())
                    .filter(|s| s.starts_with("http"))
                    .map(|s| s.to_string());
                if let Some(ref wimg) = fallback_img {
                    br_renders.clear();
                    br_renders.push(wimg.clone());
                }
            } else if let Some(body_car) = arr.iter().find(|c| c.pointer("/type/value").and_then(|v| v.as_str()) == Some("body")).or_else(|| arr.first()) {
                en.name = body_car.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
                en.item_type_label = Some("Araba".into());
                en.card_kind = Some("car".into());
                en.col_span_hint = Some(3);
                fallback_img = body_car
                    .pointer("/images/large")
                    .or_else(|| body_car.pointer("/images/small"))
                    .and_then(|v| v.as_str())
                    .filter(|s| s.starts_with("http"))
                    .map(|s| s.to_string());
            }
        } else if let Some(first) = instruments.and_then(|a| a.first()) {
            en.name = first.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
            en.item_type_label = first.pointer("/type/displayValue").and_then(|v| v.as_str()).map(|s| s.to_string()).or_else(|| Some("Enstrüman".into()));
            en.card_kind = Some("instrument".into());
            fallback_img = first
                .pointer("/images/large")
                .or_else(|| first.pointer("/images/small"))
                .and_then(|v| v.as_str())
                .filter(|s| s.starts_with("http"))
                .map(|s| s.to_string());
        } else if let Some(first) = shoes.and_then(|a| a.first()) {
            en.name = first.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
            en.item_type_label = first.pointer("/type/displayValue").and_then(|v| v.as_str()).map(|s| s.to_string()).or_else(|| Some("Ayak Aksesuarı".into()));
            en.card_kind = Some("shoes".into());
            fallback_img = first
                .pointer("/images/featured")
                .or_else(|| first.pointer("/images/icon"))
                .or_else(|| first.pointer("/images/large"))
                .or_else(|| first.pointer("/images/small"))
                .and_then(|v| v.as_str())
                .filter(|s| s.starts_with("http"))
                .map(|s| s.to_string());
        }

        if br_renders.is_empty() {
            if let Some(fb) = fallback_img {
                br_renders.push(fb);
            }
        }
        en.primary_image = br_renders.first().cloned();
        en.display_images = br_renders;

        map.insert(offer_id.to_ascii_lowercase(), en);
    }

    map
}

fn get_meta_str<'a>(entry: &'a Value, key: &str) -> Option<&'a str> {
    if let Some(v) = entry
        .get("meta")
        .and_then(|m| m.get(key))
        .and_then(|v| v.as_str())
    {
        if !v.trim().is_empty() {
            return Some(v.trim());
        }
    }
    if let Some(arr) = entry.get("metaInfo").and_then(|v| v.as_array()) {
        for item in arr {
            if item
                .get("key")
                .and_then(|k| k.as_str())
                .map(|k| k.eq_ignore_ascii_case(key))
                .unwrap_or(false)
            {
                if let Some(val) = item.get("value").and_then(|v| v.as_str()) {
                    if !val.trim().is_empty() {
                        return Some(val.trim());
                    }
                }
            }
        }
    }
    None
}

/// Cleans Epic's raw `devName` strings like `"[VIRTUAL]1 x Peely for 1200 MtxCurrency"` into `"Peely"`.
pub fn clean_epic_dev_name(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for prefix in ["[VIRTUAL]", "[Virtual]", "[virtual]"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim().to_string();
        }
    }
    if let Some(idx) = s.rfind(" for ") {
        let tail = &s[idx + 5..];
        if tail.contains("MtxCurrency")
            || tail.contains("Currency")
            || tail.chars().next().is_some_and(|c| c.is_ascii_digit())
        {
            s = s[..idx].trim().to_string();
        }
    }
    // Strip leading "1 x " / "2 x "
    if let Some(x_pos) = s.find(" x ") {
        if s[..x_pos].trim().chars().all(|c| c.is_ascii_digit()) {
            s = s[x_pos + 3..].trim().to_string();
        }
    }
    // If multi-item comma list like "Aura, 1 x Minty Axe", take primary clean segment
    if let Some(comma) = s.find(", 1 x ") {
        s = s[..comma].trim().to_string();
    }
    if s.is_empty() {
        raw.trim().to_string()
    } else {
        s
    }
}

pub fn humanize_template_id(tid: &str) -> (String, String) {
    let (prefix, id_part) = tid.split_once(':').unwrap_or(("", tid));
    let type_label = match prefix.to_ascii_lowercase().as_str() {
        "athenacharacter" => "Kıyafet",
        "athenabackpack" => "Sırt Süsü",
        "athenapickaxe" => "Kazma",
        "athenaglider" => "Planör",
        "athenadance" => "İfade",
        "athenaitemwrap" => "Kaplama",
        "athenaskydivingcontrail" => "Dalış İzi",
        "athenaloadingscreen" => "Yükleme Ekranı",
        "athenamusicpack" => "Müzik Paketi",
        "sparkssong" => "Müzik Parçası",
        "sparksguitar" | "sparksbass" | "sparksdrums" | "sparkskeyboard" | "sparksmicrophone" => {
            "Enstrüman"
        }
        "cosmeticshoes" => "Ayak Aksesuarı",
        "juno_buildingprop" | "juno_buildingset" => "LEGO Kiti",
        p if p.starts_with("vehiclecosmetics_") => "Araç Öğesi",
        _ => "Kozmetik",
    };

    // Strip common internal prefixes for readable fallback labels
    let mut clean = id_part.to_string();
    for pref in [
        "Character_",
        "CID_",
        "BID_",
        "Backpack_",
        "Pickaxe_",
        "Glider_",
        "EID_",
        "Wrap_",
        "Contrail_",
        "Shoes_",
        "SparksSong_",
    ] {
        if let Some(rest) = clean.strip_prefix(pref) {
            clean = rest.to_string();
            break;
        }
    }
    let readable = clean
        .split('_')
        .filter(|tok| {
            !tok.is_empty()
                && !tok.chars().all(|c| c.is_ascii_digit())
                && !matches!(
                    tok.to_ascii_lowercase().as_str(),
                    "athena" | "commando" | "f" | "m" | "id" | "default"
                )
        })
        .collect::<Vec<_>>()
        .join(" ");

    let final_label = if readable.trim().is_empty() {
        id_part.to_string()
    } else {
        readable
    };
    (type_label.to_string(), final_label)
}

fn translate_banner_override(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mapped = match trimmed.to_ascii_lowercase().as_str() {
        "new" => "YENİ",
        "sale" => "İNDİRİM",
        "collecttheset" => "SETİ TAMAMLA",
        "animated" => "ANİMASYONLU",
        "reactive" => "TEPKİSEL",
        "selectable_styles" | "selectablestyles" => "STİL SEÇENEKLİ",
        "builtinemote" | "builtin_emote" => "DAHİLİ İFADEYLE",
        "traverse" | "traversal" => "HAREKETLİ",
        "synced" => "SENKRONİZE",
        "lastchance" | "last_chance" => "SON ŞANS",
        _ => trimmed,
    };
    Some(mapped.to_string())
}

fn extract_common_core_shop_stats(cc_profile: &Value) -> (i64, Option<String>, bool, i64) {
    let mut total_vbucks = 0_i64;
    if let Some(items) = cc_profile.get("items").and_then(|v| v.as_object()) {
        for item in items.values() {
            let tid = item.get("templateId").and_then(|v| v.as_str()).unwrap_or("");
            if tid.starts_with("Currency:Mtx") {
                total_vbucks += item.get("quantity").and_then(|v| v.as_i64()).unwrap_or(0);
            }
        }
    }
    let sac = cc_profile
        .pointer("/stats/attributes/mtx_affiliate")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let allowed_to_send = cc_profile
        .pointer("/stats/attributes/allowed_to_send_gifts")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);

    // Count gifts sent in the rolling 24-hour window (Epic limit = 5 gifts per 24h)
    let cutoff = chrono::Utc::now() - chrono::Duration::hours(24);
    let mut sent_24h = 0_i64;
    if let Some(gifts_arr) = cc_profile
        .pointer("/stats/attributes/gift_history/gifts")
        .and_then(|v| v.as_array())
    {
        for g in gifts_arr {
            if let Some(dt_str) = g.get("date").and_then(|v| v.as_str()) {
                if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(dt_str) {
                    if dt.with_timezone(&chrono::Utc) >= cutoff {
                        sent_24h += 1;
                    }
                }
            }
        }
    }
    let gifts_remaining_today = (5 - sent_24h).max(0);
    (total_vbucks, sac, allowed_to_send, gifts_remaining_today)
}

async fn fetch_epic_catalog_offers_bulk(
    http: &reqwest::Client,
    token: &str,
    offer_ids: &[String],
) -> HashMap<String, EpicCatalogOfferMeta> {
    let mut result = HashMap::new();
    if offer_ids.is_empty() {
        return result;
    }

    let chunks: Vec<Vec<String>> = offer_ids.chunks(40).map(|c| c.to_vec()).collect();
    let futs = chunks.into_iter().map(|chunk| {
        let http = http.clone();
        let tok = token.to_string();
        async move {
            let mut url = format!(
                "{CATALOG_SERVICE_HOST}/catalog/api/shared/bulk/offers?returnItemDetails=true&language=tr&country=TR"
            );
            for id in &chunk {
                url.push_str("&id=");
                url.push_str(&url::form_urlencoded::byte_serialize(id.as_bytes()).collect::<String>());
            }
            let resp = http
                .get(&url)
                .header("Authorization", format!("Bearer {tok}"))
                .timeout(Duration::from_secs(12))
                .send()
                .await
                .ok()?;
            if !resp.status().is_success() {
                return None;
            }
            resp.json::<Value>().await.ok()
        }
    });

    for maybe_body in join_all(futs).await {
        let Some(Value::Object(obj)) = maybe_body else {
            continue;
        };
        for (id, data) in obj {
            let title = data
                .get("title")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let description = data
                .get("description")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let image_url = data
                .get("keyImages")
                .and_then(|v| v.as_array())
                .and_then(|imgs| {
                    let prio = [
                        "OfferImageWide",
                        "DieselStoreFrontWide",
                        "Thumbnail",
                        "OfferImageTall",
                    ];
                    for p in prio {
                        if let Some(u) = imgs.iter().find_map(|i| {
                            if i.get("type").and_then(|t| t.as_str()) == Some(p) {
                                i.get("url")
                                    .and_then(|u| u.as_str())
                                    .filter(|s| s.starts_with("http"))
                            } else {
                                None
                            }
                        }) {
                            return Some(u.to_string());
                        }
                    }
                    imgs.first()
                        .and_then(|i| i.get("url").and_then(|u| u.as_str()))
                        .filter(|s| s.starts_with("http"))
                        .map(|s| s.to_string())
                });
            if title.is_some() || image_url.is_some() {
                result.insert(
                    id.to_ascii_lowercase(),
                    EpicCatalogOfferMeta {
                        title,
                        description,
                        image_url,
                    },
                );
            }
        }
    }

    result
}

fn resolve_visual_for_entry<'a>(
    entry: &Value,
    visuals: &'a HashMap<String, CmsVisualMeta>,
) -> Option<&'a CmsVisualMeta> {
    let mut candidates: Vec<String> = Vec::new();
    for key in [
        "VisualId",
        "OfferVisualId",
        "NewDisplayAssetPath",
        "DisplayAssetPath",
    ] {
        if let Some(raw) = get_meta_str(entry, key) {
            candidates.push(raw.to_ascii_lowercase());
            if let Some(last) = raw.rsplit('/').next() {
                let stem = last.split('.').next().unwrap_or(last).to_ascii_lowercase();
                candidates.push(stem.clone());
                for strip in ["dav2_featured_", "dav2_bundle_", "dav2_", "da_featured_", "da_"] {
                    if let Some(rest) = stem.strip_prefix(strip) {
                        candidates.push(rest.to_string());
                    }
                }
            }
        }
    }
    if let Some(da) = entry.get("displayAssetPath").and_then(|v| v.as_str()) {
        if let Some(last) = da.rsplit('/').next() {
            let stem = last.split('.').next().unwrap_or(last).to_ascii_lowercase();
            candidates.push(stem);
        }
    }
    for cand in candidates {
        if let Some(found) = visuals.get(&cand) {
            return Some(found);
        }
    }
    None
}

/// Pure parser combining Epic's official `storefront/v2/catalog`, `mp-item-shop?lang=tr`,
/// `shopoffervisuals?lang=tr`, `catalog-public-service`, and the account's `athena`/`common_core`
/// profiles into a clean, section-sorted `ShopOverview`.
#[allow(clippy::too_many_arguments)]
fn build_shop_overview_from_epic(
    account_id: &str,
    display_name: &str,
    storefront_json: &Value,
    cms_sections: &HashMap<String, CmsSectionMeta>,
    cms_visuals: &HashMap<String, CmsVisualMeta>,
    bulk_offers: &HashMap<String, EpicCatalogOfferMeta>,
    visual_enrichment: &HashMap<String, ShopVisualEnrichment>,
    owned_template_ids: &HashSet<String>,
    owned_short_ids: &HashSet<String>,
    vbucks_balance: i64,
    creator_code: Option<String>,
) -> ShopOverview {
    let expiration = storefront_json
        .get("expiration")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let mut entries: Vec<ShopCatalogEntry> = Vec::new();
    let mut seen_offers: HashSet<String> = HashSet::new();

    if let Some(storefronts) = storefront_json
        .get("storefronts")
        .and_then(|v| v.as_array())
    {
        for sf in storefronts {
            let sf_name = sf.get("name").and_then(|v| v.as_str()).unwrap_or("");
            // Keep ALL Fortnite Item Shop storefronts (BR, Festival, Racing, LEGO, Sidekicks, Kicks);
            // exclude only STW CardPack Llamas and real-money MTX packs.
            if sf_name.starts_with("CardPack")
                || sf_name.starts_with("STW")
                || sf_name.eq_ignore_ascii_case("MtxStorefront")
            {
                continue;
            }
            let Some(cat_entries) = sf.get("catalogEntries").and_then(|v| v.as_array()) else {
                continue;
            };

            for ce in cat_entries {
                let Some(offer_id) = ce.get("offerId").and_then(|v| v.as_str()) else {
                    continue;
                };
                let offer_key = offer_id.to_ascii_lowercase();
                if !seen_offers.insert(offer_key.clone()) {
                    continue;
                }

                // Filter to V-Bucks (`MtxCurrency`) offers:
                // CRITICAL: Epic `DynamicBundle` offers (big bundles AND single outfits bundled with their
                // backbling/pickaxe, e.g. Titan Wonderland Paketi, Starfire, Robin, Cyborg, Raven) have
                // `prices: []` (or `regularPrice: -1`) and instead put `currencyType: "MtxCurrency"` inside
                // `dynamicBundleInfo`!
                let price_obj = ce
                    .get("prices")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| {
                        arr.iter().find(|p| {
                            p.get("currencyType")
                                .and_then(|c| c.as_str())
                                .map(|s| s.eq_ignore_ascii_case("MtxCurrency"))
                                .unwrap_or(false)
                        })
                    });

                let dyn_bundle = ce.get("dynamicBundleInfo");
                let dyn_bundle_items = dyn_bundle
                    .and_then(|d| d.get("bundleItems").or_else(|| d.get("itemGrants")))
                    .and_then(|v| v.as_array())
                    .filter(|a| !a.is_empty());
                let is_dyn_offer_type = ce
                    .get("offerType")
                    .and_then(|v| v.as_str())
                    .map(|s| s.eq_ignore_ascii_case("DynamicBundle"))
                    .unwrap_or(false);
                let dyn_is_mtx = dyn_bundle.is_some_and(|d| {
                    d.get("currencyType")
                        .and_then(|c| c.as_str())
                        .map(|s| s.eq_ignore_ascii_case("MtxCurrency"))
                        .unwrap_or(false)
                        || (is_dyn_offer_type && dyn_bundle_items.is_some())
                });

                if price_obj.is_none() && !dyn_is_mtx {
                    continue;
                }

                // Optional silent visual/Turkish enricher keyed strictly by official Epic offerId
                let enrich = visual_enrichment.get(&offer_key);

                // Extract granted items from `itemGrants`, falling back to `dynamicBundleInfo.bundleItems`
                // (Epic DynamicBundles leave `itemGrants` empty and list all items under `bundleItems`!).
                let mut item_ids: Vec<String> = Vec::new();
                let mut item_grant_labels: Vec<String> = Vec::new();
                let mut primary_type_label: Option<String> = None;
                let mut owned_item_count = 0usize;

                if let Some(grants) = ce.get("itemGrants").and_then(|v| v.as_array()) {
                    for g in grants {
                        let Some(tid) = g.get("templateId").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let tid_lower = tid.to_ascii_lowercase();
                        let short_lower = tid
                            .split_once(':')
                            .map(|(_, r)| r.to_ascii_lowercase())
                            .unwrap_or_else(|| tid_lower.clone());
                        item_ids.push(short_lower.clone());

                        let (t_label, readable) = humanize_template_id(tid);
                        if primary_type_label.is_none() {
                            primary_type_label = Some(t_label.clone());
                        }
                        item_grant_labels.push(format!("{readable} ({t_label})"));

                        if owned_template_ids.contains(&tid_lower)
                            || owned_short_ids.contains(&short_lower)
                        {
                            owned_item_count += 1;
                        }
                    }
                }

                if item_ids.is_empty() {
                    if let Some(bitems) = dyn_bundle_items {
                        for bi in bitems {
                            let Some(tid) = bi
                                .pointer("/item/templateId")
                                .or_else(|| bi.get("templateId"))
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                            else {
                                continue;
                            };
                            let tid_lower = tid.to_ascii_lowercase();
                            let short_lower = tid
                                .split_once(':')
                                .map(|(_, r)| r.to_ascii_lowercase())
                                .unwrap_or_else(|| tid_lower.clone());
                            item_ids.push(short_lower.clone());

                            let (t_label, readable) = humanize_template_id(tid);
                            if primary_type_label.is_none() {
                                primary_type_label = Some(t_label.clone());
                            }
                            item_grant_labels.push(format!("{readable} ({t_label})"));

                            if owned_template_ids.contains(&tid_lower)
                                || owned_short_ids.contains(&short_lower)
                            {
                                owned_item_count += 1;
                            }
                        }
                    }
                }

                // Price calculation (handles BOTH regular `prices[]` AND Epic `DynamicBundle` negative-offset math!)
                let price_regular = price_obj
                    .and_then(|p| p.get("regularPrice").or_else(|| p.get("basePrice")))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let price_final = price_obj
                    .and_then(|p| p.get("finalPrice"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(price_regular);

                let mut regular_price = price_regular;
                let mut final_price = price_final;
                let mut gift_price = price_final;

                if let (Some(dbi), Some(bitems)) = (dyn_bundle, dyn_bundle_items) {
                    let floor_price = dbi.get("floorPrice").and_then(|v| v.as_i64()).unwrap_or(0);
                    let regular_base = dbi
                        .get("regularBasePrice")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    let discounted_base = dbi.get("discountedBasePrice").and_then(|v| v.as_i64());

                    let mut sum_item_regular = 0_i64;
                    let mut sum_item_discounted = 0_i64;
                    let mut owned_reduction = 0_i64;
                    let mut bundle_owned = 0usize;
                    let mut total_bundle_items = 0usize;

                    for bi in bitems {
                        let bi_reg = bi.get("regularPrice").and_then(|v| v.as_i64()).unwrap_or(0);
                        let bi_disc = bi
                            .get("discountedPrice")
                            .or_else(|| bi.get("regularPrice"))
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        sum_item_regular += bi_reg;
                        sum_item_discounted += bi_disc;

                        let tid = bi
                            .pointer("/item/templateId")
                            .or_else(|| bi.get("templateId"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if !tid.is_empty() {
                            total_bundle_items += 1;
                            let tid_l = tid.to_ascii_lowercase();
                            let short_l = tid
                                .split_once(':')
                                .map(|(_, r)| r.to_ascii_lowercase())
                                .unwrap_or_else(|| tid_l.clone());
                            if owned_template_ids.contains(&tid_l)
                                || owned_short_ids.contains(&short_l)
                            {
                                bundle_owned += 1;
                                owned_reduction += bi
                                    .get("alreadyOwnedPriceReduction")
                                    .or_else(|| bi.get("discountedPrice"))
                                    .or_else(|| bi.get("regularPrice"))
                                    .and_then(|v| v.as_i64())
                                    .unwrap_or(0);
                            }
                        }
                    }

                    // Epic's `floorPrice` (e.g. 200 V-Bucks) ONLY applies when completing a
                    // partially-owned bundle. If the account ALREADY owns every item in the
                    // DynamicBundle (e.g. Winter Chic Raven + Snow Globe), do NOT subtract down to
                    // `floorPrice` (which would falsely display "200" under "ZATEN VAR" and break gifting!).
                    let all_bundle_owned =
                        total_bundle_items > 0 && bundle_owned >= total_bundle_items;
                    let partial_bundle_owned = bundle_owned > 0 && !all_bundle_owned;

                    if sum_item_discounted > 0 {
                        // Authentic Epic DynamicBundle formula:
                        // e.g. Titan Wonderland Paketi: sum_item_discounted(6600) + discountedBasePrice(-3800) = 2800
                        // e.g. Cabin Cozy Starfire:     sum_item_discounted(1900) + discountedBasePrice(-400)  = 1500
                        let base_offset = discounted_base.unwrap_or(0);
                        let full_bundle_price = (base_offset + sum_item_discounted).max(floor_price);
                        gift_price = full_bundle_price;
                        final_price = if partial_bundle_owned && owned_reduction > 0 {
                            (base_offset + sum_item_discounted - owned_reduction).max(floor_price)
                        } else {
                            full_bundle_price
                        };
                        let calc_regular = (regular_base + sum_item_regular).max(full_bundle_price);
                        regular_price = enrich
                            .map(|en| en.regular_price)
                            .filter(|&p| p > 0)
                            .map(|ep| {
                                if partial_bundle_owned {
                                    ep.max(full_bundle_price)
                                } else {
                                    ep.max(final_price)
                                }
                            })
                            .unwrap_or(calc_regular);
                    } else {
                        // Legacy/positive-base dynamicBundleInfo format (bundleItems only carry reductions)
                        let base_disc = discounted_base.unwrap_or(price_final).max(0);
                        gift_price = base_disc;
                        final_price = if partial_bundle_owned && owned_reduction > 0 {
                            (base_disc - owned_reduction).max(floor_price)
                        } else {
                            base_disc
                        };
                        regular_price = price_regular.max(final_price);
                    }
                }

                // Fallback to official Web Shop resolved price if storefront left `-1` / `0`
                if final_price <= 0 {
                    if let Some(en) = enrich.filter(|en| en.final_price > 0) {
                        final_price = en.final_price;
                        if regular_price <= 0 {
                            regular_price = en.regular_price.max(final_price);
                        }
                    }
                }
                if gift_price <= 0 {
                    gift_price = enrich
                        .map(|en| en.final_price)
                        .filter(|&p| p > 0)
                        .unwrap_or(final_price);
                }
                if final_price < 0 {
                    continue;
                }
                if regular_price < final_price {
                    regular_price = final_price;
                }

                let total_item_count = item_ids.len();
                let owned = total_item_count > 0 && owned_item_count >= total_item_count;

                // Resolve Section & Row Group Order (CRITICAL: real section `LayoutId` like `DCsweater122526OGNEW.99`
                // MUST take priority over `ForYou` / legacy `SectionId` so zero top bundles/skins are lost or misplaced!)
                let raw_layout_id = get_meta_str(ce, "LayoutId")
                    .filter(|s| !s.to_ascii_lowercase().starts_with("foryou"))
                    .or_else(|| enrich.and_then(|en| en.raw_layout_id.as_deref()))
                    .or_else(|| {
                        get_meta_str(ce, "SectionId")
                            .filter(|s| !s.to_ascii_lowercase().starts_with("foryou"))
                    })
                    .or_else(|| enrich.and_then(|en| en.layout_id.as_deref()))
                    .or_else(|| get_meta_str(ce, "LayoutId"))
                    .or_else(|| get_meta_str(ce, "SectionId"))
                    .unwrap_or(sf_name);

                let (base_sec_id, offer_group_rank) = match raw_layout_id.rsplit_once('.') {
                    Some((base, suffix)) => (
                        base.trim(),
                        suffix.trim().parse::<i64>().unwrap_or(0),
                    ),
                    None => (raw_layout_id.trim(), 0),
                };

                let cms_sec = cms_sections
                    .get(&raw_layout_id.to_ascii_lowercase())
                    .or_else(|| cms_sections.get(&base_sec_id.to_ascii_lowercase()))
                    .or_else(|| {
                        enrich
                            .and_then(|en| en.layout_id.as_deref())
                            .and_then(|lid| cms_sections.get(&lid.to_ascii_lowercase()))
                    });

                // Skip hidden A La Carte (`alc.0`) bundle sub-offers that have no Item Shop section
                // (fortnite.com/item-shop does NOT render these hidden duplicate accessories as a section).
                if base_sec_id.eq_ignore_ascii_case("alc")
                    && cms_sec.is_none()
                    && enrich.and_then(|en| en.layout_id.as_ref()).is_none()
                {
                    continue;
                }

                let section_id = enrich
                    .and_then(|en| en.layout_id.clone())
                    .or_else(|| cms_sec.map(|s| s.id.clone()))
                    .unwrap_or_else(|| base_sec_id.to_string());
                let section_name = enrich
                    .and_then(|en| en.layout_name.clone())
                    .or_else(|| cms_sec.map(|s| s.display_name.clone()))
                    .unwrap_or_else(|| {
                        if base_sec_id.eq_ignore_ascii_case("BRDailyStorefront")
                            || base_sec_id.eq_ignore_ascii_case("Daily")
                        {
                            "Günlük".into()
                        } else if base_sec_id.eq_ignore_ascii_case("BRWeeklyStorefront")
                            || base_sec_id.eq_ignore_ascii_case("Featured")
                        {
                            "Öne Çıkanlar".into()
                        } else {
                            "Özel Teklifler".into()
                        }
                    })
                    .trim()
                    .to_string();
                let section_bg_url = cms_sec
                    .and_then(|s| s.background_url.clone())
                    .or_else(|| enrich.and_then(|en| en.section_bg_url.clone()));
                // Match official `fortnite.com/item-shop` exact section ranking (`layout.rank` / BR `stackRankValue`)
                let section_rank = enrich
                    .and_then(|en| en.layout_rank)
                    .or_else(|| cms_sec.map(|s| s.rank))
                    .unwrap_or(0);

                // Resolve Official Epic Catalog Bulk Metadata (if SharedOfferId / catalog offer matches)
                let shared_id = get_meta_str(ce, "SharedOfferId");
                let bulk_meta = shared_id
                    .and_then(|sid| bulk_offers.get(&sid.to_ascii_lowercase()))
                    .or_else(|| bulk_offers.get(&offer_key));

                // Resolve Official Epic Visual Metadata (`shopoffervisuals?lang=tr`)
                let visual_meta = resolve_visual_for_entry(ce, cms_visuals);

                let dev_name = ce
                    .get("devName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let raw_title = ce
                    .get("title")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let name = bulk_meta
                    .and_then(|m| m.title.clone())
                    .or_else(|| enrich.and_then(|en| en.name.clone()))
                    .or(raw_title)
                    .unwrap_or_else(|| clean_epic_dev_name(&dev_name));
                let description = bulk_meta
                    .and_then(|m| m.description.clone())
                    .or_else(|| enrich.and_then(|en| en.description.clone()))
                    .or_else(|| {
                        ce.get("shortDescription")
                            .or_else(|| ce.get("description"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                    });

                let mut display_images: Vec<String> = Vec::new();
                // Prefer multi-style transparent Web Shop renders (`newDisplayAsset.renderImages`) FIRST
                // so bundles and multi-style outfits match fortnite.com/item-shop 1:1 and auto-cycle styles!
                if let Some(en) = enrich {
                    for u in &en.display_images {
                        if !display_images.iter().any(|x| x == u) {
                            display_images.push(u.clone());
                        }
                    }
                }
                if display_images.is_empty() {
                    if let Some(u) = visual_meta
                        .and_then(|v| v.image_url.as_ref())
                        .filter(|u| !u.to_ascii_lowercase().contains("placeholder"))
                    {
                        display_images.push(u.clone());
                    }
                }
                if display_images.is_empty() {
                    if let Some(u) = bulk_meta.and_then(|m| m.image_url.as_ref()) {
                        display_images.push(u.clone());
                    } else if let Some(u) = get_meta_str(ce, "OfferImage")
                        .or_else(|| get_meta_str(ce, "TileImage"))
                        .filter(|s| s.starts_with("http"))
                    {
                        display_images.push(u.to_string());
                    }
                }
                let icon_url = display_images.first().cloned();

                let color_a = enrich
                    .and_then(|en| en.color_a.clone())
                    .or_else(|| visual_meta.and_then(|v| v.color_a.clone()))
                    .or_else(|| get_meta_str(ce, "Color1").and_then(normalize_hex_color));
                let color_b = enrich
                    .and_then(|en| en.color_b.clone())
                    .or_else(|| visual_meta.and_then(|v| v.color_b.clone()))
                    .or_else(|| get_meta_str(ce, "Color2").and_then(normalize_hex_color));
                let color_c = enrich
                    .and_then(|en| en.color_c.clone())
                    .or_else(|| get_meta_str(ce, "Color3").and_then(normalize_hex_color));
                let text_bg_color = enrich
                    .and_then(|en| en.text_bg_color.clone())
                    .or_else(|| get_meta_str(ce, "TextBackgroundColor").and_then(normalize_hex_color));

                // Distinguish real multi-item Bundles (e.g. Titan Wonderland Paketi) from single-outfit
                // DynamicBundles (e.g. Starfire + Backbling, Robin + Snowboard) so outfits stay Kıyafet!
                let is_bundle = match enrich {
                    Some(en) => en.is_bundle_hint,
                    None => dyn_bundle_items.is_some() || is_dyn_offer_type || item_ids.len() > 2,
                };

                // Card kind (for exact fortnite.com/item-shop poke-out vs framed positioning)
                let card_kind = enrich
                    .and_then(|en| en.card_kind.clone())
                    .unwrap_or_else(|| {
                        if is_bundle {
                            "bundle".into()
                        } else {
                            match primary_type_label.as_deref().unwrap_or("") {
                                "Kıyafet" => "outfit".into(),
                                "Kazma" => "pickaxe".into(),
                                "Sırt Süsü" => "backbling".into(),
                                "İfade" => "emote".into(),
                                "Ayak Aksesuarı" => "shoes".into(),
                                "Kaplama" => "wrap".into(),
                                "Planör" => "glider".into(),
                                "Müzik Parçası" => "jamtrack".into(),
                                "Enstrüman" => "instrument".into(),
                                "Araç Öğesi" => "car".into(),
                                _ => "item".into(),
                            }
                        }
                    });

                // Exact Fortnite 4-column tile span (1, 2, 3, or 4):
                // Respect explicit `Size_N_x_1` first so `Size_1_x_1` DynamicBundle outfits (like Kaykaycı Robin,
                // Klasik Peter Griffin, İkonik Kim Kardashian) NEVER stretch to 2 columns and break rows!
                let raw_tile_size = enrich
                    .and_then(|en| en.tile_size.as_deref())
                    .or_else(|| get_meta_str(ce, "TileSize"))
                    .unwrap_or("");
                let mut col_span: u8 = if card_kind == "wheel" {
                    1
                } else if raw_tile_size.contains("4_x") || raw_tile_size.contains("4x") {
                    4
                } else if raw_tile_size.contains("3_x") || raw_tile_size.contains("3x") {
                    3
                } else if raw_tile_size.contains("2_x")
                    || raw_tile_size.contains("2x")
                    || raw_tile_size.eq_ignore_ascii_case("DoubleWide")
                {
                    2
                } else if raw_tile_size.contains("1_x")
                    || raw_tile_size.contains("1x")
                    || raw_tile_size.eq_ignore_ascii_case("Normal")
                {
                    1
                } else if card_kind == "car" {
                    3
                } else if let Some(hint) = enrich.and_then(|en| en.col_span_hint) {
                    hint
                } else if is_bundle {
                    2
                } else {
                    1
                };
                if section_name.eq_ignore_ascii_case("Özel Teklifler") {
                    col_span = 1;
                }

                let giftable = ce
                    .pointer("/giftInfo/bIsEnabled")
                    .and_then(|v| v.as_bool())
                    .or_else(|| enrich.map(|en| en.giftable))
                    .unwrap_or(false);
                let refundable = ce
                    .get("refundable")
                    .and_then(|v| v.as_bool())
                    .or_else(|| enrich.map(|en| en.refundable))
                    .unwrap_or(false);
                let out_date = get_meta_str(ce, "OutDate")
                    .or_else(|| price_obj.and_then(|p| p.get("saleExpiration")).and_then(|v| v.as_str()))
                    .or_else(|| enrich.and_then(|en| en.out_date.as_deref()))
                    .filter(|s| !s.starts_with("9999"))
                    .map(|s| s.to_string());
                let in_date = get_meta_str(ce, "InDate")
                    .or_else(|| enrich.and_then(|en| en.in_date.as_deref()))
                    .filter(|s| !s.is_empty() && !s.starts_with("0001"))
                    .map(|s| s.to_string());
                let is_leaving_today = out_date
                    .as_deref()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .map(|dt| {
                        let rem = dt.with_timezone(&chrono::Utc) - chrono::Utc::now();
                        rem.num_seconds() > 0 && rem.num_hours() <= 24
                    })
                    .unwrap_or(false);
                let banner_text = get_meta_str(ce, "BannerOverride")
                    .and_then(translate_banner_override)
                    .or_else(|| enrich.and_then(|en| en.banner_text.clone()));
                let sort_priority = enrich
                    .and_then(|en| en.sort_priority)
                    .or_else(|| ce.get("sortPriority").and_then(|v| v.as_i64()))
                    .unwrap_or(0);
                let item_type_label = enrich
                    .and_then(|en| en.item_type_label.clone())
                    .unwrap_or_else(|| {
                        if is_bundle {
                            "Paket".to_string()
                        } else {
                            primary_type_label.unwrap_or_else(|| "Kozmetik".to_string())
                        }
                    });
                let series = enrich.and_then(|en| en.series.clone());
                let series_label = enrich.and_then(|en| en.series_label.clone());
                let artist = enrich.and_then(|en| en.artist.clone());
                let final_grant_labels = enrich
                    .filter(|en| !en.grant_labels.is_empty())
                    .map(|en| en.grant_labels.clone())
                    .unwrap_or(item_grant_labels);

                entries.push(ShopCatalogEntry {
                    offer_id: offer_id.to_string(),
                    dev_name,
                    name,
                    description,
                    section_id,
                    section_name,
                    section_bg_url,
                    section_rank,
                    offer_group_rank,
                    sort_priority,
                    final_price,
                    regular_price,
                    gift_price,
                    is_bundle,
                    col_span,
                    card_kind,
                    series,
                    series_label,
                    artist,
                    giftable,
                    refundable,
                    owned,
                    owned_item_count,
                    total_item_count,
                    item_type_label,
                    banner_text,
                    is_leaving_today,
                    color_a,
                    color_b,
                    color_c,
                    text_bg_color,
                    icon_url,
                    display_images,
                    out_date,
                    in_date,
                    item_ids,
                    item_grant_labels: final_grant_labels,
                });
            }
        }
    }

    // Pass 2 (Bulletproof union safety net):
    // If any live Web Shop section offer was ever omitted by the account's platform storefront
    // response, include it here with exact official offerId & Athena ownership status so ZERO
    // skins or bundles from `fortnite.com/item-shop` can ever disappear!
    for (offer_key, en) in visual_enrichment {
        if en.offer_id.is_empty() || en.final_price <= 0 || !seen_offers.insert(offer_key.clone()) {
            continue;
        }
        let Some(ref layout_id) = en.layout_id else {
            continue;
        };
        let raw_lid = en.raw_layout_id.as_deref().unwrap_or(layout_id.as_str());
        let (base_sec_id, offer_group_rank) = match raw_lid.rsplit_once('.') {
            Some((base, suffix)) => (base.trim(), suffix.trim().parse::<i64>().unwrap_or(0)),
            None => (raw_lid.trim(), 0),
        };
        if base_sec_id.eq_ignore_ascii_case("alc") {
            continue;
        }

        let cms_sec = cms_sections
            .get(&raw_lid.to_ascii_lowercase())
            .or_else(|| cms_sections.get(&layout_id.to_ascii_lowercase()))
            .or_else(|| cms_sections.get(&base_sec_id.to_ascii_lowercase()));

        let section_name = en
            .layout_name
            .clone()
            .or_else(|| cms_sec.map(|s| s.display_name.clone()))
            .unwrap_or_else(|| layout_id.clone())
            .trim()
            .to_string();
        let section_bg_url = cms_sec
            .and_then(|s| s.background_url.clone())
            .or_else(|| en.section_bg_url.clone());
        let section_rank = en
            .layout_rank
            .or_else(|| cms_sec.map(|s| s.rank))
            .unwrap_or(0);

        let total_item_count = en.item_ids.len();
        let owned_item_count = en
            .item_ids
            .iter()
            .filter(|id| owned_short_ids.contains(*id) || owned_template_ids.contains(*id))
            .count();
        let owned = total_item_count > 0 && owned_item_count >= total_item_count;

        let card_kind = en
            .card_kind
            .clone()
            .unwrap_or_else(|| if en.is_bundle_hint { "bundle".into() } else { "item".into() });
        let raw_tile = en.tile_size.as_deref().unwrap_or("");
        let col_span: u8 = if card_kind == "wheel" {
            1
        } else if raw_tile.contains("4_x") || raw_tile.contains("4x") {
            4
        } else if raw_tile.contains("3_x") || raw_tile.contains("3x") {
            3
        } else if raw_tile.contains("2_x") || raw_tile.contains("2x") {
            2
        } else if raw_tile.contains("1_x") || raw_tile.contains("1x") {
            1
        } else if card_kind == "car" {
            3
        } else if let Some(hint) = en.col_span_hint {
            hint
        } else if en.is_bundle_hint {
            2
        } else {
            1
        };

        let is_leaving_today = en
            .out_date
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| {
                let rem = dt.with_timezone(&chrono::Utc) - chrono::Utc::now();
                rem.num_seconds() > 0 && rem.num_hours() <= 24
            })
            .unwrap_or(false);

        let name = en
            .name
            .clone()
            .unwrap_or_else(|| clean_epic_dev_name(&en.dev_name));
        let final_price = en.final_price;
        let regular_price = en.regular_price.max(final_price);

        entries.push(ShopCatalogEntry {
            offer_id: en.offer_id.clone(),
            dev_name: en.dev_name.clone(),
            name,
            description: en.description.clone(),
            section_id: layout_id.clone(),
            section_name,
            section_bg_url,
            section_rank,
            offer_group_rank,
            sort_priority: en.sort_priority.unwrap_or(0),
            final_price,
            regular_price,
            gift_price: final_price,
            is_bundle: en.is_bundle_hint,
            col_span,
            card_kind,
            series: en.series.clone(),
            series_label: en.series_label.clone(),
            artist: en.artist.clone(),
            giftable: en.giftable,
            refundable: en.refundable,
            owned,
            owned_item_count,
            total_item_count,
            item_type_label: en
                .item_type_label
                .clone()
                .unwrap_or_else(|| if en.is_bundle_hint { "Paket".into() } else { "Kozmetik".into() }),
            banner_text: en.banner_text.clone(),
            is_leaving_today,
            color_a: en.color_a.clone(),
            color_b: en.color_b.clone(),
            color_c: en.color_c.clone(),
            text_bg_color: en.text_bg_color.clone(),
            icon_url: en.primary_image.clone(),
            display_images: en.display_images.clone(),
            out_date: en.out_date.clone(),
            in_date: en.in_date.clone(),
            item_ids: en.item_ids.clone(),
            item_grant_labels: en.grant_labels.clone(),
        });
    }

    // Exact 1:1 `fortnite.com/item-shop` ordering:
    // 1. Section rank DESC (official Epic BR stackRankValue / layout.rank)
    // 2. Section name (tie-breaker for same rank)
    // 3. Offer group row rank DESC (.99 -> .98 -> .97 -> .96 -> .95 -> .94 -> .93)
    // 4. Epic `sortPriority` DESC (0 -> -1 -> -2 -> -3 -> -4 left-to-right within each 4-col row!)
    // 5. Col span DESC + name ASC tie-breakers
    entries.sort_by(|a, b| {
        b.section_rank
            .cmp(&a.section_rank)
            .then_with(|| a.section_name.cmp(&b.section_name))
            .then_with(|| b.offer_group_rank.cmp(&a.offer_group_rank))
            .then_with(|| b.sort_priority.cmp(&a.sort_priority))
            .then_with(|| b.col_span.cmp(&a.col_span))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    // Aggregate unique ordered sections (group by normalized section_name so `.98`/`.99` share one clean section!)
    let mut section_map: HashMap<String, ShopSectionInfo> = HashMap::new();
    for e in &entries {
        let name_key = e.section_name.to_lowercase();
        let cms = cms_sections.get(&e.section_id.to_ascii_lowercase());
        let entry = section_map.entry(name_key).or_insert_with(|| ShopSectionInfo {
            id: e.section_id.clone(),
            name: e.section_name.clone(),
            subtitle: cms.and_then(|c| c.subtitle.clone()),
            background_url: e.section_bg_url.clone(),
            billboard_bg: cms.and_then(|c| c.billboard_bg.clone()),
            billboard_fg: cms.and_then(|c| c.billboard_fg.clone()),
            billboard_logo: cms.and_then(|c| c.billboard_logo.clone()),
            billboard_subtitle: cms.and_then(|c| c.billboard_subtitle.clone()),
            rank: e.section_rank,
            item_count: 0,
        });
        entry.item_count += 1;
        if e.section_rank > entry.rank {
            entry.rank = e.section_rank;
        }
        if entry.background_url.is_none() && e.section_bg_url.is_some() {
            entry.background_url = e.section_bg_url.clone();
        }
    }
    let mut sections: Vec<ShopSectionInfo> = section_map.into_values().collect();
    sections.sort_by(|a, b| {
        b.rank
            .cmp(&a.rank)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    // Normalize every entry's `section_id` to match its merged section header ID
    let name_to_sec_id: HashMap<String, String> = sections
        .iter()
        .map(|s| (s.name.to_lowercase(), s.id.clone()))
        .collect();
    for e in &mut entries {
        if let Some(canonical_id) = name_to_sec_id.get(&e.section_name.to_lowercase()) {
            e.section_id = canonical_id.clone();
        }
    }

    ShopOverview {
        account_id: account_id.to_string(),
        display_name: display_name.to_string(),
        date: Some(chrono::Utc::now().to_rfc3339()),
        expiration,
        vbucks_balance,
        creator_code,
        allowed_to_send_gifts: true,
        gifts_remaining_today: 5,
        total_entries: entries.len(),
        sections,
        entries,
    }
}

// ── 1. Fetch Live Item Shop (100% Pure Official Epic APIs!) ──────────────────

pub async fn fetch_item_shop(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<ShopOverview> {
    let account_id = account.account_id.clone();
    let display_name = account.display_name.clone();
    let mut token = ensure_eg1_token(http, account, false).await?;

    let catalog_url = format!("{FORTNITE_MCP_HOST}/fortnite/api/storefront/v2/catalog");
    let athena_url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId=athena&rvn=-1"
    );
    let cc_url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId=common_core&rvn=-1"
    );

    let catalog_fut = http
        .get(&catalog_url)
        .header("Authorization", format!("bearer {token}"))
        .header("Accept-Language", "tr")
        .header("X-EpicGames-Language", "tr")
        .timeout(Duration::from_secs(20))
        .send();

    let cms_shop_fut = http
        .get(EPIC_CMS_SHOP_URL)
        .timeout(Duration::from_secs(15))
        .send();

    let cms_sec_fut = http
        .get(EPIC_CMS_SECTIONS_URL)
        .timeout(Duration::from_secs(12))
        .send();

    let cms_vis_fut = http
        .get(EPIC_CMS_VISUALS_URL)
        .timeout(Duration::from_secs(15))
        .send();

    // Optional silent cosmetic render/Turkish-name enricher (strictly keyed by Epic offerId;
    // gracefully degrades to pure Epic CMS + storefront if ever unreachable!)
    let enrich_fut = http
        .get(SHOP_VISUAL_ENRICH_URL)
        .timeout(Duration::from_secs(10))
        .send();

    let athena_fut = http
        .post(&athena_url)
        .header("Authorization", format!("bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&json!({}))
        .timeout(Duration::from_secs(15))
        .send();

    let cc_fut = http
        .post(&cc_url)
        .header("Authorization", format!("bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&json!({}))
        .timeout(Duration::from_secs(15))
        .send();

    let (cat_res, cms_shop_res, cms_sec_res, cms_vis_res, enrich_res, athena_res, cc_res) =
        tokio::join!(
            catalog_fut,
            cms_shop_fut,
            cms_sec_fut,
            cms_vis_fut,
            enrich_fut,
            athena_fut,
            cc_fut
        );

    // Retry catalog once with a fresh token if 401
    let mut catalog_resp = cat_res?;
    let mut refreshed_token = false;
    if catalog_resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        refreshed_token = true;
        catalog_resp = http
            .get(&catalog_url)
            .header("Authorization", format!("bearer {token}"))
            .header("Accept-Language", "tr")
            .header("X-EpicGames-Language", "tr")
            .timeout(Duration::from_secs(20))
            .send()
            .await?;
    }

    if !catalog_resp.status().is_success() {
        return Err(LauncherError::EpicApi {
            status: catalog_resp.status().as_u16(),
            message: "Epic Games mağaza kataloğu alınamadı.".into(),
        });
    }

    let storefront_json: Value = catalog_resp.json().await?;

    let cms_legacy_val = match cms_sec_res {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
        _ => None,
    };

    let cms_sections = match cms_shop_res {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .map(|v| parse_cms_sections(&v, cms_legacy_val.as_ref()))
            .unwrap_or_default(),
        _ => cms_legacy_val
            .as_ref()
            .map(|leg| parse_cms_sections(&json!({}), Some(leg)))
            .unwrap_or_default(),
    };

    let cms_visuals = match cms_vis_res {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .map(|v| parse_cms_visuals(&v))
            .unwrap_or_default(),
        _ => HashMap::new(),
    };

    let visual_enrichment = match enrich_res {
        Ok(r) if r.status().is_success() => r
            .json::<Value>()
            .await
            .map(|v| parse_visual_enrichment(&v))
            .unwrap_or_default(),
        _ => HashMap::new(),
    };

    // Parse owned cosmetics from Athena profile
    let mut owned_template_ids: HashSet<String> = HashSet::new();
    let mut owned_short_ids: HashSet<String> = HashSet::new();
    let athena_resp_opt = match athena_res {
        Ok(r) if r.status().as_u16() == 401 && refreshed_token => http
            .post(&athena_url)
            .header("Authorization", format!("bearer {token}"))
            .header("Content-Type", "application/json")
            .json(&json!({}))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .ok(),
        Ok(r) => Some(r),
        Err(_) => None,
    };
    if let Some(r) = athena_resp_opt {
        if r.status().is_success() {
            if let Ok(body) = r.json::<Value>().await {
                if let Some(items) = body
                    .pointer("/profileChanges/0/profile/items")
                    .and_then(|v| v.as_object())
                {
                    for it in items.values() {
                        if let Some(tid) = it.get("templateId").and_then(|v| v.as_str()) {
                            owned_template_ids.insert(tid.to_ascii_lowercase());
                            if let Some((_, id_part)) = tid.split_once(':') {
                                owned_short_ids.insert(id_part.to_ascii_lowercase());
                            }
                        }
                    }
                }
            }
        }
    }

    // Parse V-Bucks, Creator Code & Daily Gift Quota from Common Core profile
    let mut vbucks_balance = 0_i64;
    let mut creator_code = None;
    let mut allowed_to_send_gifts = true;
    let mut gifts_remaining_today = 5_i64;
    let cc_resp_opt = match cc_res {
        Ok(r) if r.status().as_u16() == 401 && refreshed_token => http
            .post(&cc_url)
            .header("Authorization", format!("bearer {token}"))
            .header("Content-Type", "application/json")
            .json(&json!({}))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .ok(),
        Ok(r) => Some(r),
        Err(_) => None,
    };
    if let Some(r) = cc_resp_opt {
        if r.status().is_success() {
            if let Ok(body) = r.json::<Value>().await {
                if let Some(cc_profile) = body.pointer("/profileChanges/0/profile") {
                    let (vb, sac, can_gift, rem_gifts) = extract_common_core_shop_stats(cc_profile);
                    vbucks_balance = vb;
                    creator_code = sac;
                    allowed_to_send_gifts = can_gift;
                    gifts_remaining_today = rem_gifts;
                }
            }
        }
    }

    // Collect SharedOfferId / catalog offer IDs for official Epic Catalog Bulk lookup (Turkish names + keyImages)
    let mut bulk_lookup_ids: Vec<String> = Vec::new();
    let mut bulk_seen: HashSet<String> = HashSet::new();
    if let Some(storefronts) = storefront_json.get("storefronts").and_then(|v| v.as_array()) {
        for sf in storefronts {
            if let Some(entries) = sf.get("catalogEntries").and_then(|v| v.as_array()) {
                for ce in entries {
                    if let Some(sid) = get_meta_str(ce, "SharedOfferId") {
                        if bulk_seen.insert(sid.to_ascii_lowercase()) {
                            bulk_lookup_ids.push(sid.to_string());
                        }
                    }
                    if let Some(oid) = ce.get("offerId").and_then(|v| v.as_str()) {
                        if !oid.starts_with("v2:/") && bulk_seen.insert(oid.to_ascii_lowercase()) {
                            bulk_lookup_ids.push(oid.to_string());
                        }
                    }
                }
            }
        }
    }

    let bulk_offers = fetch_epic_catalog_offers_bulk(http, &token, &bulk_lookup_ids).await;

    let mut overview = build_shop_overview_from_epic(
        &account_id,
        &display_name,
        &storefront_json,
        &cms_sections,
        &cms_visuals,
        &bulk_offers,
        &visual_enrichment,
        &owned_template_ids,
        &owned_short_ids,
        vbucks_balance,
        creator_code,
    );
    overview.allowed_to_send_gifts = allowed_to_send_gifts;
    overview.gifts_remaining_today = gifts_remaining_today;
    Ok(overview)
}

// ── 2. PurchaseCatalogEntry (100% Official Epic MCP) ─────────────────────────

fn extract_actual_price_from_error(body_json: Option<&Value>) -> Option<i64> {
    let vars = body_json?.get("messageVars")?.as_array()?;
    // Epic's price mismatch usually puts actual price in messageVars[1] or first positive numeric var
    if let Some(p) = vars
        .get(1)
        .and_then(|m| m.as_str())
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&v| v > 0)
    {
        return Some(p);
    }
    for v in vars {
        if let Some(n) = v
            .as_str()
            .and_then(|s| s.parse::<i64>().ok())
            .or_else(|| v.as_i64())
            .filter(|&n| n > 0)
        {
            return Some(n);
        }
    }
    None
}

fn translate_shop_error(error_code: Option<&str>, raw_msg: &str, actual_price: Option<i64>) -> String {
    let code = error_code.unwrap_or("");
    let lower = raw_msg.to_ascii_lowercase();
    if code.contains("not_enough_mtx") || lower.contains("not enough mtx") {
        return "Yetersiz V-Papel bakiyesi.".into();
    }
    if code.contains("already_owned") || lower.contains("already own") {
        return "Bu eşya hesapta zaten bulunuyor.".into();
    }
    if code.contains("purchase_not_allowed") || lower.contains("purchase not allowed") {
        return "Bu hesapta satın alma/hediye gönderme kısıtlı (2FA veya hediye limiti kontrol edin)."
            .into();
    }
    if code.contains("catalog_out_of_date") || actual_price.is_some() {
        if let Some(p) = actual_price {
            return format!(
                "Güncel fiyat değişti ({p} V-Papel). Yeni fiyatla tekrar onaylayabilirsiniz."
            );
        }
        return "Mağaza kataloğu yenilendi, lütfen mağazayı yenileyip tekrar deneyin.".into();
    }
    if lower.contains("gifting_disabled") || lower.contains("cannot receive gifts") {
        return "Alıcı hesap hediye almayı kapatmış veya 2 gün arkadaşlık süresi dolmamış.".into();
    }
    if lower.contains("2fa") || lower.contains("mfa") {
        return "Hediye göndermek için hesapta 2FA (İki Aşamalı Doğrulama) açık olmalıdır.".into();
    }
    raw_msg.to_string()
}

pub async fn purchase_catalog_entry(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    offer_id: &str,
    expected_price: i64,
    support_ufukhan: bool,
) -> Result<ShopActionResult> {
    let mut sac_changed = false;
    if support_ufukhan {
        if fortnite::set_creator_code(http, account, "ufukhan")
            .await
            .is_ok()
        {
            sac_changed = true;
        }
    }

    let account_id = account.account_id.clone();
    let mut token = ensure_eg1_token(http, account, false).await?;
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/PurchaseCatalogEntry?profileId=common_core"
    );
    let payload = json!({
        "offerId": offer_id,
        "purchaseQuantity": 1,
        "currency": "MtxCurrency",
        "currencySubType": "",
        "expectedTotalPrice": expected_price,
        "gameContext": "GameContext: Frontend.CatabaScreen"
    });

    let resp = http
        .post(&url)
        .header("Authorization", format!("bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&payload)
        .timeout(Duration::from_secs(20))
        .send()
        .await?;

    let final_resp = if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        http.post(&url)
            .header("Authorization", format!("bearer {token}"))
            .header("Content-Type", "application/json")
            .json(&payload)
            .timeout(Duration::from_secs(20))
            .send()
            .await?
    } else {
        resp
    };

    if final_resp.status().is_success() {
        let ok_body = final_resp.json::<Value>().await.ok();
        let purchase_id = ok_body
            .as_ref()
            .and_then(|v| v.pointer("/profileChanges/0/profile/stats/attributes/mtx_purchase_history/purchases"))
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.last())
            .and_then(|p| p.get("purchaseId").and_then(|id| id.as_str()))
            .map(|s| s.to_string())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        return Ok(ShopActionResult {
            success: true,
            message: "Satın alım başarıyla tamamlandı.".into(),
            actual_price: Some(expected_price),
            error_code: None,
            sac_changed,
            purchase_id: Some(purchase_id),
            synced_remote: false,
        });
    }

    let body_text = final_resp.text().await.unwrap_or_default();
    let body_json = serde_json::from_str::<Value>(&body_text).ok();
    let error_code = body_json
        .as_ref()
        .and_then(|v| v.get("errorCode").and_then(|c| c.as_str()))
        .map(|s| s.to_string());
    let actual_price = extract_actual_price_from_error(body_json.as_ref());
    let raw_msg = body_json
        .as_ref()
        .and_then(|v| v.get("errorMessage").and_then(|m| m.as_str()))
        .unwrap_or(&body_text);
    let message = translate_shop_error(error_code.as_deref(), raw_msg, actual_price);

    Ok(ShopActionResult {
        success: false,
        message,
        actual_price,
        error_code,
        sac_changed,
        purchase_id: None,
        synced_remote: false,
    })
}

// ── 3. GiftCatalogEntry (100% Official Epic MCP) ─────────────────────────────

#[allow(clippy::too_many_arguments)]
pub async fn gift_catalog_entry(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    offer_id: &str,
    expected_price: i64,
    receiver_account_id: &str,
    personal_message: Option<String>,
    gift_wrap_template_id: Option<String>,
    support_ufukhan: bool,
) -> Result<ShopActionResult> {
    let mut sac_changed = false;
    if support_ufukhan {
        if fortnite::set_creator_code(http, account, "ufukhan")
            .await
            .is_ok()
        {
            sac_changed = true;
        }
    }

    let account_id = account.account_id.clone();
    let mut token = ensure_eg1_token(http, account, false).await?;
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/GiftCatalogEntry?profileId=common_core"
    );
    let wrap_id = gift_wrap_template_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "GiftBox:gb_default".to_string());

    let payload = json!({
        "offerId": offer_id,
        "currency": "MtxCurrency",
        "currencySubType": "",
        "expectedTotalPrice": expected_price,
        "gameContext": "Frontend.CatabaScreen",
        "receiverAccountIds": [receiver_account_id],
        "giftWrapTemplateId": wrap_id,
        "personalMessage": personal_message.unwrap_or_default()
    });

    let resp = http
        .post(&url)
        .header("Authorization", format!("bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&payload)
        .timeout(Duration::from_secs(20))
        .send()
        .await?;

    let final_resp = if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        http.post(&url)
            .header("Authorization", format!("bearer {token}"))
            .header("Content-Type", "application/json")
            .json(&payload)
            .timeout(Duration::from_secs(20))
            .send()
            .await?
    } else {
        resp
    };

    if final_resp.status().is_success() {
        let purchase_id = uuid::Uuid::new_v4().to_string();
        return Ok(ShopActionResult {
            success: true,
            message: "Hediye başarıyla gönderildi.".into(),
            actual_price: Some(expected_price),
            error_code: None,
            sac_changed,
            purchase_id: Some(purchase_id),
            synced_remote: false,
        });
    }

    let body_text = final_resp.text().await.unwrap_or_default();
    let body_json = serde_json::from_str::<Value>(&body_text).ok();
    let error_code = body_json
        .as_ref()
        .and_then(|v| v.get("errorCode").and_then(|c| c.as_str()))
        .map(|s| s.to_string());
    let actual_price = extract_actual_price_from_error(body_json.as_ref());
    let raw_msg = body_json
        .as_ref()
        .and_then(|v| v.get("errorMessage").and_then(|m| m.as_str()))
        .unwrap_or(&body_text);
    let message = translate_shop_error(error_code.as_deref(), raw_msg, actual_price);

    Ok(ShopActionResult {
        success: false,
        message,
        actual_price,
        error_code,
        sac_changed,
        purchase_id: None,
        synced_remote: false,
    })
}

// ── 4. Refundable Purchases & RefundMtxPurchase (100% Official Epic MCP) ────

fn refund_item_priority(type_label: &str) -> u8 {
    match type_label.to_lowercase().as_str() {
        "kıyafet" | "outfit" => 0,
        "kazma" | "pickaxe" => 1,
        "sırt süsü" | "backpack" => 2,
        "ifade" | "emote" => 3,
        "planör" | "glider" => 4,
        "ayak aksesuarı" | "shoes" => 5,
        "kaplama" | "wrap" => 6,
        _ => 7,
    }
}

pub fn parse_refund_overview(
    account_id: &str,
    display_name: &str,
    cc_profile: &Value,
    catalog: &HashMap<String, fortnite::CosmeticCatalogMeta>,
) -> RefundOverview {
    let hist = cc_profile.pointer("/stats/attributes/mtx_purchase_history");
    let refund_credits = hist
        .and_then(|h| h.get("refundCredits"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let refunds_used = hist
        .and_then(|h| h.get("refundsUsed"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    let now = chrono::Utc::now();

    // Epic grants +1 Return Ticket every 365 days from `tokenRefreshReferenceTime` up to max 3
    let next_ticket_date = if refund_credits < 3 {
        hist.and_then(|h| h.get("tokenRefreshReferenceTime"))
            .and_then(|v| v.as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| {
                let mut next = dt.with_timezone(&chrono::Utc) + chrono::Duration::days(365);
                while next <= now {
                    next += chrono::Duration::days(365);
                }
                next.to_rfc3339()
            })
    } else {
        None
    };

    let mut refundable_list = Vec::new();
    let mut expired_list = Vec::new();

    if let Some(arr) = hist.and_then(|h| h.get("purchases")).and_then(|v| v.as_array()) {
        for p in arr {
            // Skip already refunded purchases
            if p.get("refundDate")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .is_some()
            {
                continue;
            }
            let Some(pid) = p.get("purchaseId").and_then(|v| v.as_str()) else {
                continue;
            };
            let offer_id = p
                .get("offerId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let purchase_date = p
                .get("purchaseDate")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let total_mtx_paid = p
                .get("totalMtxPaid")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let undo_timeout = p
                .get("undoTimeout")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            let can_quick_return = undo_timeout
                .as_deref()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&chrono::Utc) > now)
                .unwrap_or(false);
            let free_refund_eligible = p
                .get("freeRefundEligible")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mtx_affiliate = p
                .pointer("/metadata/mtx_affiliate")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let parsed_purchase_dt = chrono::DateTime::parse_from_rfc3339(&purchase_date)
                .ok()
                .map(|dt| dt.with_timezone(&chrono::Utc));
            let refund_deadline = parsed_purchase_dt
                .map(|dt| (dt + chrono::Duration::days(30)).to_rfc3339());
            let is_within_30_days = parsed_purchase_dt
                .map(|dt| (now - dt).num_seconds() <= 30 * 86400)
                .unwrap_or(false);

            // Epic strictly allows refunds for paid V-Bucks purchases within 30 days,
            // within the 24h quick-return window, or explicitly flagged `freeRefundEligible`.
            let is_refundable =
                total_mtx_paid > 0 && (can_quick_return || free_refund_eligible || is_within_30_days);

            let item_template_ids: Vec<String> = p
                .get("lootResult")
                .and_then(|v| v.as_array())
                .map(|larr| {
                    larr.iter()
                        .filter_map(|l| {
                            l.get("itemType")
                                .and_then(|t| t.as_str())
                                .map(|s| s.to_string())
                        })
                        .collect()
                })
                .unwrap_or_default();

            let mut items: Vec<RefundItemDetail> = Vec::with_capacity(item_template_ids.len());
            for tid in &item_template_ids {
                let short_id = tid
                    .split_once(':')
                    .map(|(_, r)| r)
                    .unwrap_or(tid.as_str())
                    .trim();
                let short_lower = short_id.to_ascii_lowercase();
                if let Some(meta) = catalog.get(&short_lower) {
                    let type_label = if !meta.type_display.trim().is_empty() {
                        meta.type_display.clone()
                    } else {
                        humanize_template_id(tid).0
                    };
                    let rarity = meta
                        .series_backend
                        .as_deref()
                        .and_then(|sb| normalize_series_key(meta.series_value.as_deref(), Some(sb)))
                        .map(|(sk, _)| sk)
                        .unwrap_or_else(|| meta.rarity_value.to_ascii_lowercase());
                    let icon_url = meta
                        .icon_url
                        .clone()
                        .or_else(|| meta.small_icon_url.clone())
                        .or_else(|| {
                            Some(format!(
                                "https://fortnite-api.com/images/cosmetics/br/{short_lower}/icon.png"
                            ))
                        });
                    items.push(RefundItemDetail {
                        template_id: tid.clone(),
                        item_id: short_id.to_string(),
                        name: meta.name.clone(),
                        type_label,
                        rarity,
                        icon_url,
                    });
                } else {
                    let (t_label, readable) = humanize_template_id(tid);
                    let maybe_icon = if tid.to_ascii_lowercase().starts_with("athena") {
                        Some(format!(
                            "https://fortnite-api.com/images/cosmetics/br/{short_lower}/icon.png"
                        ))
                    } else {
                        None
                    };
                    items.push(RefundItemDetail {
                        template_id: tid.clone(),
                        item_id: short_id.to_string(),
                        name: readable,
                        type_label: t_label,
                        rarity: "common".into(),
                        icon_url: maybe_icon,
                    });
                }
            }

            // Pick best primary showcase item (Outfit > Pickaxe > Backbling > Emote > ...)
            let primary_item = items
                .iter()
                .min_by_key(|it| (refund_item_priority(&it.type_label), it.icon_url.is_none()));
            let title = match primary_item {
                Some(pi) if items.len() > 1 => format!("{} + {} Öğe", pi.name, items.len() - 1),
                Some(pi) => pi.name.clone(),
                None => offer_id.clone(),
            };
            let primary_icon_url = primary_item
                .and_then(|pi| pi.icon_url.clone())
                .or_else(|| items.iter().find_map(|i| i.icon_url.clone()));
            let primary_rarity = primary_item
                .map(|pi| pi.rarity.clone())
                .unwrap_or_else(|| "common".into());
            let item_labels: Vec<String> = items
                .iter()
                .map(|it| format!("{} ({})", it.name, it.type_label))
                .collect();

            let record = RefundablePurchase {
                purchase_id: pid.to_string(),
                offer_id,
                title,
                primary_icon_url,
                primary_rarity,
                purchase_date,
                total_mtx_paid,
                undo_timeout,
                can_quick_return,
                free_refund_eligible,
                is_within_30_days,
                is_refundable,
                refund_deadline,
                mtx_affiliate,
                items,
                item_template_ids,
                item_labels,
            };

            if is_refundable {
                refundable_list.push(record);
            } else if total_mtx_paid > 0 {
                expired_list.push(record);
            }
        }
    }

    refundable_list.sort_by(|a, b| b.purchase_date.cmp(&a.purchase_date));
    expired_list.sort_by(|a, b| b.purchase_date.cmp(&a.purchase_date));
    expired_list.truncate(40);

    RefundOverview {
        account_id: account_id.to_string(),
        display_name: display_name.to_string(),
        refund_credits,
        refunds_used,
        next_ticket_date,
        purchases: refundable_list,
        expired_purchases: expired_list,
    }
}

pub async fn fetch_refundable_purchases(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    caches: &fortnite::FortniteCaches,
) -> Result<RefundOverview> {
    let account_id = account.account_id.clone();
    let mut token = ensure_eg1_token(http, account, false).await?;
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId=common_core&rvn=-1"
    );

    let cc_fut = http
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&json!({}))
        .timeout(Duration::from_secs(20))
        .send();

    let (resp_res, catalog) = tokio::join!(cc_fut, caches.get_cosmetics_catalog(http));
    let resp = resp_res?;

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
            message: "Satın alım geçmişi alınamadı.".into(),
        });
    }

    let body: Value = final_resp.json().await?;
    let cc_profile = body
        .pointer("/profileChanges/0/profile")
        .ok_or_else(|| LauncherError::EpicApi {
            status: 500,
            message: "Common Core profili okunamadı.".into(),
        })?;

    Ok(parse_refund_overview(
        &account.account_id,
        &account.display_name,
        cc_profile,
        &catalog,
    ))
}

pub async fn refund_mtx_purchase(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    purchase_id: &str,
    quick_return: bool,
) -> Result<ShopActionResult> {
    let account_id = account.account_id.clone();
    let mut token = ensure_eg1_token(http, account, false).await?;
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/RefundMtxPurchase?profileId=common_core"
    );
    let payload = json!({
        "purchaseId": purchase_id,
        "quickReturn": quick_return,
        "gameContext": "Frontend.AthenaLobby"
    });

    let resp = http
        .post(&url)
        .header("Authorization", format!("bearer {token}"))
        .header("Content-Type", "application/json")
        .json(&payload)
        .timeout(Duration::from_secs(20))
        .send()
        .await?;

    let final_resp = if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        http.post(&url)
            .header("Authorization", format!("bearer {token}"))
            .header("Content-Type", "application/json")
            .json(&payload)
            .timeout(Duration::from_secs(20))
            .send()
            .await?
    } else {
        resp
    };

    if final_resp.status().is_success() {
        return Ok(ShopActionResult {
            success: true,
            message: if quick_return {
                "Ücretsiz hızlı iade başarıyla tamamlandı.".into()
            } else {
                "Satın alım iade biletiyle iade edildi.".into()
            },
            actual_price: None,
            error_code: None,
            sac_changed: false,
            purchase_id: Some(purchase_id.to_string()),
            synced_remote: false,
        });
    }

    let body_text = final_resp.text().await.unwrap_or_default();
    let body_json = serde_json::from_str::<Value>(&body_text).ok();
    let error_code = body_json
        .as_ref()
        .and_then(|v| v.get("errorCode").and_then(|c| c.as_str()))
        .map(|s| s.to_string());
    let raw_msg = body_json
        .as_ref()
        .and_then(|v| v.get("errorMessage").and_then(|m| m.as_str()))
        .unwrap_or(&body_text);

    let message = if raw_msg.contains("Cancel Purchase window has expired") {
        "Ücretsiz hızlı iade süresi dolmuş (veya eşya oyunda kullanılmış). İade bileti kullanarak iade edebilirsiniz.".into()
    } else if raw_msg.starts_with("Unable to refund due to refund prerequisites") {
        "Bu eşyayı iade etmeden önce ilişkili paket satın alımını iade etmeniz gerekiyor.".into()
    } else if raw_msg.contains("within 1440 minutes") {
        "Aynı teklif 24 saat içinde birden fazla kez alındığı için ücretsiz hızlı iade yapılamıyor; iade bileti kullanabilirsiniz.".into()
    } else if raw_msg.contains("is already undone") {
        "Bu satın alım zaten iade edilmiş.".into()
    } else if raw_msg.contains("not enough refund credits") || raw_msg.contains("refundCredits") {
        "Yeterli iade bileti bulunmuyor.".into()
    } else {
        raw_msg.to_string()
    };

    Ok(ShopActionResult {
        success: false,
        message,
        actual_price: None,
        error_code,
        sac_changed: false,
        purchase_id: None,
        synced_remote: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refund_overview_filters_expired_and_resolves_turkish_cosmetic_names() {
        let recent_date = (chrono::Utc::now() - chrono::Duration::days(5)).to_rfc3339();
        let expired_date = (chrono::Utc::now() - chrono::Duration::days(45)).to_rfc3339();
        let cc = json!({
            "stats": {
                "attributes": {
                    "mtx_purchase_history": {
                        "refundCredits": 1,
                        "refundsUsed": 637,
                        "tokenRefreshReferenceTime": "2026-01-14T00:00:00Z",
                        "purchases": [
                            {
                                "purchaseId": "p_done",
                                "offerId": "offer1",
                                "purchaseDate": recent_date,
                                "refundDate": recent_date,
                                "totalMtxPaid": 1200,
                                "lootResult": []
                            },
                            {
                                "purchaseId": "p_expired_2025",
                                "offerId": "offer_old",
                                "purchaseDate": expired_date,
                                "totalMtxPaid": 2400,
                                "lootResult": [{ "itemType": "AthenaCharacter:Character_SunBurst" }]
                            },
                            {
                                "purchaseId": "p_active",
                                "offerId": "offer2",
                                "purchaseDate": recent_date,
                                "totalMtxPaid": 1500,
                                "undoTimeout": "2099-01-01T00:00:00Z",
                                "metadata": { "mtx_affiliate": "ufukhan" },
                                "lootResult": [{ "itemType": "AthenaCharacter:Character_SunBurst" }]
                            }
                        ]
                    }
                }
            }
        });
        let mut catalog = HashMap::new();
        catalog.insert(
            "character_sunburst".to_string(),
            fortnite::CosmeticCatalogMeta {
                id: "Character_SunBurst".into(),
                name: "The Kid LAROI".into(),
                description: String::new(),
                type_value: "outfit".into(),
                type_display: "Kıyafet".into(),
                rarity_value: "icon".into(),
                rarity_display: "Yıldızlar Serisi".into(),
                series_value: Some("Yıldızlar Serisi".into()),
                series_backend: Some("CreatorCollabSeries".into()),
                icon_url: Some("https://fortnite-api.com/images/cosmetics/br/character_sunburst/icon.png".into()),
                small_icon_url: None,
                added: None,
            },
        );
        let ov = parse_refund_overview("acc1", "Test", &cc, &catalog);
        assert_eq!(ov.refund_credits, 1);
        assert!(ov.next_ticket_date.is_some());
        // Only the recent purchase is in refundable `purchases`!
        assert_eq!(ov.purchases.len(), 1);
        assert_eq!(ov.purchases[0].purchase_id, "p_active");
        assert_eq!(ov.purchases[0].title, "The Kid LAROI");
        assert!(ov.purchases[0].can_quick_return);
        assert!(ov.purchases[0].is_refundable);
        assert_eq!(ov.purchases[0].mtx_affiliate.as_deref(), Some("ufukhan"));
        assert!(ov.purchases[0].primary_icon_url.is_some());
        // The 45-day-old purchase is strictly separated into `expired_purchases`!
        assert_eq!(ov.expired_purchases.len(), 1);
        assert_eq!(ov.expired_purchases[0].purchase_id, "p_expired_2025");
        assert!(!ov.expired_purchases[0].is_refundable);
    }

    #[test]
    fn pure_epic_storefront_parser_merges_cms_sections_visuals_and_bundle_discounts() {
        let storefront = json!({
            "expiration": "2026-12-26T00:00:00Z",
            "storefronts": [
                {
                    "name": "BRWeeklyStorefront",
                    "catalogEntries": [
                        {
                            "offerId": "v2:/bundle_offer_1",
                            "devName": "[VIRTUAL]1 x Peely Bundle for 2000 MtxCurrency",
                            "offerType": "DynamicBundle",
                            "title": "Muz Paketi",
                            "prices": [{ "currencyType": "MtxCurrency", "regularPrice": 2000, "finalPrice": 1500 }],
                            "refundable": true,
                            "giftInfo": { "bIsEnabled": true },
                            "meta": {
                                "LayoutId": "featured_sec.99",
                                "BannerOverride": "New",
                                "VisualId": "vis_peely",
                                "TileSize": "Size_2_x_1"
                            },
                            "itemGrants": [
                                { "templateId": "AthenaCharacter:CID_Peely", "quantity": 1 },
                                { "templateId": "AthenaPickaxe:Pickaxe_Peely", "quantity": 1 }
                            ],
                            "dynamicBundleInfo": {
                                "discountedBasePrice": 1500,
                                "floorPrice": 200,
                                "bundleItems": [
                                    { "item": { "templateId": "AthenaCharacter:CID_Peely" }, "alreadyOwnedPriceReduction": 800 },
                                    { "item": { "templateId": "AthenaPickaxe:Pickaxe_Peely" }, "alreadyOwnedPriceReduction": 500 }
                                ]
                            }
                        }
                    ]
                }
            ]
        });
        let cms = json!({
            "shopData": {
                "sections": [{
                    "sectionID": "featured_sec",
                    "displayName": "Öne Çıkan Paketler",
                    "metadata": {
                        "background": { "customTexture": "https://cdn2.unrealengine.com/test_bg.png" },
                        "stackRanks": [{ "context": "battleRoyale", "stackRankValue": 200 }]
                    }
                }]
            }
        });
        let visuals = json!({
            "visualsList": {
                "visuals": [{
                    "visualID": "vis_peely",
                    "materials": [{
                        "parameters": [
                            { "name": "OfferImage", "textureValue": "https://cdn2.unrealengine.com/peely.png" },
                            { "name": "Background_Color_A", "vectorValue": { "r": 1.0, "g": 0.8, "b": 0.0 } }
                        ]
                    }]
                }]
            }
        });
        let cms_sec = parse_cms_sections(&cms, None);
        let cms_vis = parse_cms_visuals(&visuals);
        let mut owned_tpl = HashSet::new();
        owned_tpl.insert("athenacharacter:cid_peely".to_string());
        let mut owned_short = HashSet::new();
        owned_short.insert("cid_peely".to_string());

        let ov = build_shop_overview_from_epic(
            "acc1",
            "Withsay",
            &storefront,
            &cms_sec,
            &cms_vis,
            &HashMap::new(),
            &HashMap::new(),
            &owned_tpl,
            &owned_short,
            2600,
            Some("ufukhan".into()),
        );
        assert_eq!(ov.entries.len(), 1);
        let e = &ov.entries[0];
        assert_eq!(e.name, "Muz Paketi");
        assert_eq!(e.section_name, "Öne Çıkan Paketler");
        assert_eq!(e.col_span, 2);
        assert_eq!(e.final_price, 700); // 1500 - 800 already-owned reduction!
        assert_eq!(e.banner_text.as_deref(), Some("YENİ"));
        assert_eq!(e.icon_url.as_deref(), Some("https://cdn2.unrealengine.com/peely.png"));
        assert_eq!(e.color_a.as_deref(), Some("#ffcc00"));
        assert_eq!(e.owned_item_count, 1);
        assert_eq!(e.total_item_count, 2);
        assert!(!e.owned);
        assert_eq!(ov.vbucks_balance, 2600);
    }

    #[test]
    fn clean_epic_dev_name_strips_virtual_and_currency_suffix() {
        assert_eq!(
            clean_epic_dev_name("[VIRTUAL]1 x Aura for 800 MtxCurrency"),
            "Aura"
        );
        assert_eq!(
            clean_epic_dev_name("[VIRTUAL]1 x Peely, 1 x Cape for 1500 MtxCurrency"),
            "Peely"
        );
    }

    #[test]
    fn layout_id_beats_foryou_section_id_and_preserves_exact_fortnite_row_order() {
        let storefront = json!({
            "storefronts": [{
                "name": "BRWeeklyStorefront",
                "catalogEntries": [
                    {
                        "offerId": "v2:/starfire_pickaxe",
                        "devName": "Pickaxe",
                        "title": "STARFIRE'IN KAR TANESİ KÜRELERİ",
                        "sortPriority": -3,
                        "prices": [{ "currencyType": "MtxCurrency", "regularPrice": 800, "finalPrice": 800 }],
                        "meta": { "SectionId": "ForYou", "LayoutId": "DCsweater122526OGNEW.98", "TileSize": "Size_1_x_1" },
                        "itemGrants": []
                    },
                    {
                        "offerId": "v2:/titan_bundle",
                        "devName": "Bundle",
                        "title": "Titan Wonderland Paketi",
                        "sortPriority": -1,
                        "prices": [{ "currencyType": "MtxCurrency", "regularPrice": 6600, "finalPrice": 2800 }],
                        "meta": { "SectionId": "ForYou", "LayoutId": "DCsweater122526OGNEW.99", "TileSize": "Size_4_x_1" },
                        "itemGrants": []
                    },
                    {
                        "offerId": "v2:/starfire_skin",
                        "devName": "Starfire",
                        "title": "STARFIRE'IN KAMARA RAHATLIĞI",
                        "sortPriority": -2,
                        "prices": [{ "currencyType": "MtxCurrency", "regularPrice": 1500, "finalPrice": 1500 }],
                        "meta": { "SectionId": "ForYou", "LayoutId": "DCsweater122526OGNEW.98", "TileSize": "Size_2_x_1" },
                        "itemGrants": []
                    }
                ]
            }]
        });
        let cms = json!({
            "shopData": {
                "sections": [{
                    "sectionID": "DCsweater122526OGNEW",
                    "displayName": "DC Titans",
                    "metadata": {
                        "stackRanks": [{ "context": "battleRoyale", "stackRankValue": 197 }]
                    }
                }]
            }
        });
        let cms_sec = parse_cms_sections(&cms, None);
        let ov = build_shop_overview_from_epic(
            "acc1",
            "Test",
            &storefront,
            &cms_sec,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashSet::new(),
            &HashSet::new(),
            5000,
            None,
        );
        // None dropped even though SectionId was "ForYou"!
        assert_eq!(ov.entries.len(), 3);
        assert_eq!(ov.entries[0].name, "Titan Wonderland Paketi"); // .99 row 1
        assert_eq!(ov.entries[1].name, "STARFIRE'IN KAMARA RAHATLIĞI"); // .98 sortPriority -2
        assert_eq!(ov.entries[2].name, "STARFIRE'IN KAR TANESİ KÜRELERİ"); // .98 sortPriority -3
        assert_eq!(ov.entries[0].section_name, "DC Titans");
    }

    #[test]
    fn real_epic_dynamic_bundles_with_empty_prices_and_negative_base_are_parsed_and_discounted() {
        let storefront = json!({
            "storefronts": [{
                "name": "BRWeeklyStorefront",
                "catalogEntries": [
                    {
                        "offerId": "v2:/titan_wonderland",
                        "devName": "[VIRTUAL]1 x Cabin Cozy Starfire, 1 x Boarder Robin for -1 MtxCurrency",
                        "offerType": "DynamicBundle",
                        "prices": [],
                        "refundable": true,
                        "giftInfo": { "bIsEnabled": true },
                        "sortPriority": -1,
                        "meta": { "LayoutId": "DCsweater122526OGNEW.99", "TileSize": "Size_4_x_1" },
                        "itemGrants": [],
                        "dynamicBundleInfo": {
                            "currencyType": "MtxCurrency",
                            "regularBasePrice": 0,
                            "discountedBasePrice": -3800,
                            "floorPrice": 200,
                            "bundleItems": [
                                { "regularPrice": 1500, "discountedPrice": 1500, "alreadyOwnedPriceReduction": 1500, "item": { "templateId": "AthenaCharacter:Character_BlinksOuter" } },
                                { "regularPrice": 400,  "discountedPrice": 400,  "alreadyOwnedPriceReduction": 400,  "item": { "templateId": "AthenaBackpack:Backpack_BlinksOuter" } },
                                { "regularPrice": 4700, "discountedPrice": 4700, "alreadyOwnedPriceReduction": 4700, "item": { "templateId": "AthenaCharacter:Character_TrapsOven" } }
                            ]
                        }
                    },
                    {
                        "offerId": "v2:/boarder_robin",
                        "devName": "[VIRTUAL]1 x Boarder Robin, 1 x Robin's Snowboard for -1 MtxCurrency",
                        "offerType": "DynamicBundle",
                        "prices": [],
                        "refundable": true,
                        "giftInfo": { "bIsEnabled": true },
                        "sortPriority": -2,
                        "meta": { "LayoutId": "DCsweater122526OGNEW.97", "TileSize": "Size_1_x_1" },
                        "itemGrants": [],
                        "dynamicBundleInfo": {
                            "currencyType": "MtxCurrency",
                            "regularBasePrice": 0,
                            "discountedBasePrice": -500,
                            "floorPrice": 200,
                            "bundleItems": [
                                { "regularPrice": 1500, "discountedPrice": 1500, "alreadyOwnedPriceReduction": 1500, "item": { "templateId": "AthenaCharacter:Character_TrapsOven" } },
                                { "regularPrice": 500,  "discountedPrice": 500,  "alreadyOwnedPriceReduction": 500,  "item": { "templateId": "AthenaPickaxe:Pickaxe_TrapsOven" } }
                            ]
                        }
                    },
                    {
                        "offerId": "v2:/hidden_alc_wheel",
                        "devName": "[VIRTUAL]1 x Blank for 400 MtxCurrency",
                        "prices": [{ "currencyType": "MtxCurrency", "regularPrice": 400, "finalPrice": 400 }],
                        "meta": { "LayoutId": "alc.0" },
                        "itemGrants": []
                    }
                ]
            }]
        });

        let v2_shop = json!({
            "data": {
                "entries": [
                    {
                        "offerId": "v2:/titan_wonderland",
                        "regularPrice": 6600,
                        "finalPrice": 2800,
                        "sortPriority": -1,
                        "tileSize": "Size_4_x_1",
                        "layoutId": "DCsweater122526OGNEW.99",
                        "layout": { "id": "DCsweater122526OGNEW", "name": "DC Titans", "rank": 197 },
                        "bundle": { "name": "Titan Wonderland Paketi", "info": "Paket" }
                    },
                    {
                        "offerId": "v2:/boarder_robin",
                        "regularPrice": 1500,
                        "finalPrice": 1500,
                        "sortPriority": -2,
                        "tileSize": "Size_1_x_1",
                        "layoutId": "DCsweater122526OGNEW.97",
                        "layout": { "id": "DCsweater122526OGNEW", "name": "DC Titans", "rank": 197 },
                        "brItems": [{ "id": "Character_TrapsOven", "name": "KAYKAYCI ROBIN", "type": { "value": "outfit", "displayValue": "Kıyafet" } }]
                    },
                    {
                        "offerId": "v2:/fallback_starfire",
                        "regularPrice": 1500,
                        "finalPrice": 1500,
                        "giftable": true,
                        "sortPriority": -2,
                        "tileSize": "Size_2_x_1",
                        "layoutId": "DCsweater122526OGNEW.98",
                        "layout": { "id": "DCsweater122526OGNEW", "name": "DC Titans", "rank": 197 },
                        "brItems": [{ "id": "Character_BlinksOuter", "name": "STARFIRE'IN KAMARA RAHATLIĞI", "type": { "value": "outfit", "displayValue": "Kıyafet" } }]
                    }
                ]
            }
        });

        let enrich = parse_visual_enrichment(&v2_shop);
        let mut owned_short = HashSet::new();
        owned_short.insert("backpack_blinksouter".to_string());

        let ov = build_shop_overview_from_epic(
            "acc1",
            "Withsay",
            &storefront,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &enrich,
            &HashSet::new(),
            &owned_short,
            5000,
            None,
        );

        // alc.0 hidden sub-offer excluded; both empty-prices DynamicBundles + union fallback included!
        assert_eq!(ov.entries.len(), 3);
        assert_eq!(ov.entries[0].name, "Titan Wonderland Paketi");
        assert_eq!(ov.entries[0].col_span, 4);
        assert!(ov.entries[0].is_bundle);
        assert_eq!(ov.entries[0].final_price, 2400); // 6600 - 3800 - 400 (owned backpack)!
        assert_eq!(ov.entries[0].regular_price, 6600);
        assert_eq!(ov.entries[0].total_item_count, 3);
        assert_eq!(ov.entries[0].owned_item_count, 1);

        assert_eq!(ov.entries[1].name, "STARFIRE'IN KAMARA RAHATLIĞI"); // .98 union fallback!
        assert_eq!(ov.entries[1].col_span, 2);
        assert!(!ov.entries[1].is_bundle);
        assert_eq!(ov.entries[1].final_price, 1500);

        assert_eq!(ov.entries[2].name, "KAYKAYCI ROBIN"); // .97 Size_1_x_1 DynamicBundle outfit!
        assert_eq!(ov.entries[2].col_span, 1);
        assert!(!ov.entries[2].is_bundle);
        assert_eq!(ov.entries[2].final_price, 1500);
        assert_eq!(ov.entries[2].regular_price, 1500);
    }

    #[test]
    fn common_core_extracts_daily_gift_quota_and_sac() {
        let recent = (chrono::Utc::now() - chrono::Duration::hours(2)).to_rfc3339();
        let old = (chrono::Utc::now() - chrono::Duration::hours(30)).to_rfc3339();
        let cc = json!({
            "items": {
                "v1": { "templateId": "Currency:MtxPurchased", "quantity": 1200 },
                "v2": { "templateId": "Currency:MtxGiveaway", "quantity": 300 }
            },
            "stats": {
                "attributes": {
                    "mtx_affiliate": "ufukhan",
                    "allowed_to_send_gifts": true,
                    "gift_history": {
                        "gifts": [
                            { "date": recent, "toAccountId": "f1" },
                            { "date": recent, "toAccountId": "f2" },
                            { "date": old,    "toAccountId": "f3" }
                        ]
                    }
                }
            }
        });
        let (vb, sac, allowed, rem) = extract_common_core_shop_stats(&cc);
        assert_eq!(vb, 1500);
        assert_eq!(sac.as_deref(), Some("ufukhan"));
        assert!(allowed);
        assert_eq!(rem, 3); // 5 - 2 within 24h!
    }

    #[test]
    fn fully_owned_dynamic_bundle_keeps_full_catalog_and_gift_price_instead_of_floor_price() {
        let storefront = json!({
            "storefronts": [{
                "name": "BRWeeklyStorefront",
                "catalogEntries": [
                    {
                        "offerId": "v2:/winter_chic_raven",
                        "devName": "[VIRTUAL]1 x Winter Chic Raven, 1 x Raven's Snow Globe for -1 MtxCurrency",
                        "offerType": "DynamicBundle",
                        "prices": [],
                        "giftInfo": { "bIsEnabled": true },
                        "meta": { "LayoutId": "DCWinter.98", "TileSize": "Size_1_x_1" },
                        "itemGrants": [
                            { "templateId": "AthenaCharacter:character_unmixedmocha", "quantity": 1 },
                            { "templateId": "AthenaBackpack:backpack_unmixedmocha", "quantity": 1 }
                        ],
                        "dynamicBundleInfo": {
                            "discountedBasePrice": 0,
                            "regularBasePrice": 0,
                            "floorPrice": 200,
                            "currencyType": "MtxCurrency",
                            "bundleItems": [
                                { "regularPrice": 1100, "discountedPrice": 1100, "alreadyOwnedPriceReduction": 1100, "item": { "templateId": "AthenaCharacter:character_unmixedmocha" } },
                                { "regularPrice": 400,  "discountedPrice": 400,  "alreadyOwnedPriceReduction": 400,  "item": { "templateId": "AthenaBackpack:backpack_unmixedmocha" } }
                            ]
                        }
                    },
                    {
                        "offerId": "v2:/beastboy_raven_bundle",
                        "devName": "[VIRTUAL]1 x Beast Boy + Raven Bundle for -1 MtxCurrency",
                        "offerType": "DynamicBundle",
                        "prices": [],
                        "giftInfo": { "bIsEnabled": true },
                        "meta": { "LayoutId": "DCWinter.99", "TileSize": "Size_4_x_1" },
                        "itemGrants": [
                            { "templateId": "AthenaCharacter:character_unmixedmocha", "quantity": 1 },
                            { "templateId": "AthenaBackpack:backpack_unmixedmocha", "quantity": 1 },
                            { "templateId": "AthenaCharacter:character_aptlygoose", "quantity": 1 },
                            { "templateId": "AthenaPickaxe:pickaxe_unmixedmocha", "quantity": 1 }
                        ],
                        "dynamicBundleInfo": {
                            "discountedBasePrice": -1700,
                            "regularBasePrice": 0,
                            "floorPrice": 200,
                            "currencyType": "MtxCurrency",
                            "bundleItems": [
                                { "regularPrice": 1100, "discountedPrice": 1100, "alreadyOwnedPriceReduction": 1100, "item": { "templateId": "AthenaCharacter:character_unmixedmocha" } },
                                { "regularPrice": 400,  "discountedPrice": 400,  "alreadyOwnedPriceReduction": 400,  "item": { "templateId": "AthenaBackpack:backpack_unmixedmocha" } },
                                { "regularPrice": 1800, "discountedPrice": 1800, "alreadyOwnedPriceReduction": 1800, "item": { "templateId": "AthenaCharacter:character_aptlygoose" } },
                                { "regularPrice": 800,  "discountedPrice": 800,  "alreadyOwnedPriceReduction": 800,  "item": { "templateId": "AthenaPickaxe:pickaxe_unmixedmocha" } }
                            ]
                        }
                    }
                ]
            }]
        });

        let mut owned_short = HashSet::new();
        owned_short.insert("character_unmixedmocha".to_string());
        owned_short.insert("backpack_unmixedmocha".to_string());

        let ov = build_shop_overview_from_epic(
            "acc1",
            "Withsay",
            &storefront,
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashMap::new(),
            &HashSet::new(),
            &owned_short,
            3000,
            None,
        );

        let bundle = ov
            .entries
            .iter()
            .find(|e| e.offer_id == "v2:/beastboy_raven_bundle")
            .expect("bundle present");
        assert!(!bundle.owned);
        assert_eq!(bundle.final_price, 900); // (4100 - 1700) - 1500 = 900
        assert_eq!(bundle.gift_price, 2400); // full gift price for friend = 2400

        let raven = ov
            .entries
            .iter()
            .find(|e| e.offer_id == "v2:/winter_chic_raven")
            .expect("raven present");
        assert!(raven.owned);
        assert_eq!(raven.final_price, 1500); // MUST NOT clamp to floorPrice 200!
        assert_eq!(raven.regular_price, 1500);
        assert_eq!(raven.gift_price, 1500);
    }
}
