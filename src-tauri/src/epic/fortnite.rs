use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use flate2::{read::GzDecoder, write::{DeflateEncoder, GzEncoder}, Compression};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex as AsyncMutex;

use crate::epic::auth::ensure_eg1_token;
use crate::epic::{
    ACCOUNT_SERVICE_HOST, AVATAR_SERVICE_HOST, CATALOG_SERVICE_HOST, FORTNITE_MCP_HOST,
    HABANERO_SERVICE_HOST, USER_AGENT,
};
use crate::error::{LauncherError, Result};
use crate::storage::StoredAccount;

pub const FRIENDS_SERVICE_HOST: &str = "https://friends-public-service-prod.ol.epicgames.com";
pub const USER_SEARCH_SERVICE_HOST: &str = "https://user-search-service-prod.ol.epicgames.com";
pub const FULFILLMENT_SERVICE_HOST: &str = "https://fulfillment-public-service-prod.ol.epicgames.com";
pub const LINKS_SERVICE_HOST: &str = "https://links-public-service-live.ol.epicgames.com";

#[derive(Debug, Clone)]
pub struct PlaylistLinkMeta {
    pub title: Option<String>,
    pub sub_title: Option<String>,
    pub tagline: Option<String>,
    pub image_url: Option<String>,
    pub creator_name: Option<String>,
}

// ── Shared In-Memory Caches ──────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CosmeticCatalogMeta {
    pub id: String,
    pub name: String,
    pub description: String,
    pub type_value: String,
    pub type_display: String,
    pub rarity_value: String,
    pub rarity_display: String,
    pub series_value: Option<String>,
    pub series_backend: Option<String>,
    pub icon_url: Option<String>,
    pub small_icon_url: Option<String>,
    pub added: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedCosmeticsCatalog {
    saved_at_unix: i64,
    #[serde(default)]
    source: String,
    items: HashMap<String, CosmeticCatalogMeta>,
}

#[derive(Debug, Clone)]
pub struct FnggDataset {
    pub items_lower_to_id: HashMap<String, (String, i64)>,
    pub bundles: HashMap<String, Vec<String>>,
}

pub struct FortniteCaches {
    cache_dir: Option<PathBuf>,
    cosmetics: AsyncMutex<Option<(Instant, HashMap<String, CosmeticCatalogMeta>)>>,
    local_pak_checked: AsyncMutex<HashSet<String>>,
    fngg: AsyncMutex<Option<(Instant, FnggDataset)>>,
    playlist_links: AsyncMutex<HashMap<String, (Instant, PlaylistLinkMeta)>>,
    stw_world_info: AsyncMutex<Option<(Instant, Value)>>,
}

impl Default for FortniteCaches {
    fn default() -> Self {
        Self::new()
    }
}

impl FortniteCaches {
    pub fn new() -> Self {
        Self {
            cache_dir: None,
            cosmetics: AsyncMutex::new(None),
            local_pak_checked: AsyncMutex::new(HashSet::new()),
            fngg: AsyncMutex::new(None),
            playlist_links: AsyncMutex::new(HashMap::new()),
            stw_world_info: AsyncMutex::new(None),
        }
    }

    pub fn with_cache_dir(cache_dir: PathBuf) -> Self {
        Self {
            cache_dir: Some(cache_dir),
            cosmetics: AsyncMutex::new(None),
            local_pak_checked: AsyncMutex::new(HashSet::new()),
            fngg: AsyncMutex::new(None),
            playlist_links: AsyncMutex::new(HashMap::new()),
            stw_world_info: AsyncMutex::new(None),
        }
    }

    /// Returns only the subset of `ids` that haven't already been probed against local Fortnite Paks
    /// in this session (prevents repeated Pak mounts for non-existent/legacy placeholder IDs).
    pub async fn take_unchecked_local_pak_ids(&self, ids: &[String]) -> Vec<String> {
        let mut checked = self.local_pak_checked.lock().await;
        let mut out = Vec::new();
        for id in ids {
            let low = id.to_ascii_lowercase();
            if !low.is_empty() && checked.insert(low) {
                out.push(id.clone());
            }
        }
        out
    }

    /// Merges cosmetic metadata extracted directly from local Fortnite Paks (CUE4Parse) into both
    /// RAM and persistent compressed SSD cache.
    pub async fn merge_local_pak_cosmetics(
        &self,
        raw_items: &[Value],
    ) -> HashMap<String, CosmeticCatalogMeta> {
        let mut guard = self.cosmetics.lock().await;
        let mut merged = guard
            .as_ref()
            .map(|(_, m)| m.clone())
            .unwrap_or_default();

        let mut added_count = 0usize;
        for entry in raw_items {
            let Some(id) = entry.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
                continue;
            };
            let lower = id.to_ascii_lowercase();
            let name = entry
                .get("name")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(id)
                .to_string();
            let description = entry
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let type_value = entry
                .get("type_value")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let type_display = entry
                .get("type_display")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let rarity_value = entry
                .get("rarity_value")
                .and_then(|v| v.as_str())
                .unwrap_or("common")
                .to_ascii_lowercase();
            let rarity_display = entry
                .get("rarity_display")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let series_value = entry
                .get("series_value")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            let series_backend = entry
                .get("series_backend")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());

            merged.insert(
                lower,
                CosmeticCatalogMeta {
                    id: id.to_string(),
                    name,
                    description,
                    type_value,
                    type_display,
                    rarity_value,
                    rarity_display,
                    series_value,
                    series_backend,
                    icon_url: None,
                    small_icon_url: None,
                    added: None,
                },
            );
            added_count += 1;
        }

        if added_count > 0 {
            if let Some(path) = self.cosmetics_disk_cache_path() {
                save_cosmetics_disk_cache(&path, "local-pak+merged", &merged);
            }
            let ts = guard.as_ref().map(|(t, _)| *t).unwrap_or_else(Instant::now);
            *guard = Some((ts, merged.clone()));
        }

        merged
    }

    fn cosmetics_disk_cache_path(&self) -> Option<PathBuf> {
        self.cache_dir
            .as_ref()
            .map(|dir| dir.join("cache").join("cosmetics_catalog_tr.json.gz"))
    }

    pub fn clear_transient_caches(&self) {
        if let Ok(mut g) = self.playlist_links.try_lock() {
            g.clear();
            g.shrink_to_fit();
        }
        if let Ok(mut w) = self.stw_world_info.try_lock() {
            *w = None;
        }
    }

    pub async fn get_cached_playlist_meta(&self, key: &str) -> Option<PlaylistLinkMeta> {
        let guard = self.playlist_links.lock().await;
        if let Some((fetched_at, meta)) = guard.get(key) {
            if fetched_at.elapsed() < Duration::from_secs(1800) {
                return Some(meta.clone());
            }
        }
        None
    }

    pub async fn put_cached_playlist_meta(&self, key: String, meta: PlaylistLinkMeta) {
        let mut guard = self.playlist_links.lock().await;
        if guard.len() >= 64 {
            guard.retain(|_, (ts, _)| ts.elapsed() < Duration::from_secs(1800));
            if guard.len() >= 64 {
                guard.clear();
            }
        }
        guard.insert(key, (Instant::now(), meta));
    }

    pub async fn get_stw_world_info(&self, http: &reqwest::Client, token: &str) -> Option<Value> {
        {
            let guard = self.stw_world_info.lock().await;
            if let Some((fetched_at, ref data)) = *guard {
                if fetched_at.elapsed() < Duration::from_secs(600) {
                    return Some(data.clone());
                }
            }
        }

        let url = format!("{FORTNITE_MCP_HOST}/fortnite/api/game/v2/world/info");
        let resp = http
            .get(&url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept-Language", "tr")
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let data = resp.json::<Value>().await.ok()?;
        let mut guard = self.stw_world_info.lock().await;
        *guard = Some((Instant::now(), data.clone()));
        Some(data)
    }

    /// Loads & caches the Turkish Battle Royale cosmetic catalog with 3-tier resilience:
    /// 1. In-memory cache (6h TTL)
    /// 2. Compressed SSD disk cache (`cosmetics_catalog_tr.json.gz`, 6h fresh + stale outage fallback)
    /// 3. Multi-provider live fetch: primary `fortnite-api.com` -> automatic fallback `fn-api.com`
    pub async fn get_cosmetics_catalog(
        &self,
        http: &reqwest::Client,
    ) -> HashMap<String, CosmeticCatalogMeta> {
        const CATALOG_TTL_SECS: u64 = 6 * 3600;

        let mut guard = self.cosmetics.lock().await;
        if let Some((fetched_at, ref map)) = *guard {
            if fetched_at.elapsed() < Duration::from_secs(CATALOG_TTL_SECS) && !map.is_empty() {
                return map.clone();
            }
        }

        // Keep any stale in-memory map as last-resort fallback if live providers are down.
        let mut stale_fallback = guard
            .as_ref()
            .filter(|(_, m)| !m.is_empty())
            .map(|(_, m)| m.clone());

        // Check persistent SSD cache before hitting the network (instant startup + offline resilience).
        let disk_path = self.cosmetics_disk_cache_path();
        if stale_fallback.is_none() {
            if let Some(ref path) = disk_path {
                if let Some((saved_at_unix, disk_map)) = load_cosmetics_disk_cache(path) {
                    if !disk_map.is_empty() {
                        let age_secs = chrono::Utc::now().timestamp() - saved_at_unix;
                        if (0..CATALOG_TTL_SECS as i64).contains(&age_secs) {
                            *guard = Some((Instant::now(), disk_map.clone()));
                            return disk_map;
                        }
                        stale_fallback = Some(disk_map);
                    }
                }
            }
        }

        // Concurrent live racing: query fortnite-api.com AND fn-api.com in parallel so a hanging
        // or 521-failing provider NEVER delays loading — whichever returns valid Turkish data first wins!
        let primary_fut = fetch_fortnite_api_catalog_live(http);
        let fallback_fut = fetch_fn_api_catalog_live(http);
        tokio::pin!(primary_fut);
        tokio::pin!(fallback_fut);

        let (mut map, mut live_source): (HashMap<String, CosmeticCatalogMeta>, &str) =
            tokio::select! {
                res1 = &mut primary_fut => {
                    if !res1.is_empty() {
                        (res1, "fortnite-api.com")
                    } else {
                        let res2 = fallback_fut.await;
                        if !res2.is_empty() {
                            (res2, "fn-api.com")
                        } else {
                            (HashMap::new(), "")
                        }
                    }
                }
                res2 = &mut fallback_fut => {
                    if !res2.is_empty() {
                        (res2, "fn-api.com")
                    } else {
                        let res1 = primary_fut.await;
                        if !res1.is_empty() {
                            (res1, "fortnite-api.com")
                        } else {
                            (HashMap::new(), "")
                        }
                    }
                }
            };

        if !map.is_empty() {
            if let Some(ref path) = disk_path {
                save_cosmetics_disk_cache(path, live_source, &map);
            }
            *guard = Some((Instant::now(), map.clone()));
            return map;
        }
        let _ = (&mut map, &mut live_source);

        // Both live providers failed: serve stale disk/RAM catalog so Dolap stays intact!
        // Re-check live providers after ~5 minutes rather than waiting a full 6 hours.
        if let Some(stale) = stale_fallback {
            let short_retry_ts = Instant::now()
                .checked_sub(Duration::from_secs(CATALOG_TTL_SECS - 300))
                .unwrap_or_else(Instant::now);
            *guard = Some((short_retry_ts, stale.clone()));
            return stale;
        }

        map
    }

    /// Loads & caches Fortnite.GG items.json + bundles.json (30-minute TTL).
    pub async fn get_fngg_dataset(&self, http: &reqwest::Client) -> Result<FnggDataset> {
        let mut guard = self.fngg.lock().await;
        if let Some((fetched_at, ref ds)) = *guard {
            if fetched_at.elapsed() < Duration::from_secs(1800) && !ds.items_lower_to_id.is_empty()
            {
                return Ok(ds.clone());
            }
        }

        let ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
        let (items_res, bundles_res) = tokio::join!(
            http.get("https://fortnite.gg/api/items.json")
                .header("User-Agent", ua)
                .timeout(Duration::from_secs(20))
                .send(),
            http.get("https://fortnite.gg/api/bundles.json")
                .header("User-Agent", ua)
                .timeout(Duration::from_secs(20))
                .send()
        );

        let items_resp = items_res?;
        if !items_resp.status().is_success() {
            return Err(LauncherError::EpicApi {
                status: items_resp.status().as_u16(),
                message: "Fortnite.GG öğe listesi alınamadı.".into(),
            });
        }
        let items_json: HashMap<String, Value> = items_resp.json().await?;
        let mut items_lower_to_id = HashMap::with_capacity(items_json.len());
        for (k, v) in items_json {
            let numeric = v
                .as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()));
            if let Some(num) = numeric {
                items_lower_to_id.insert(k.to_ascii_lowercase(), (k, num));
            }
        }

        let mut bundles = HashMap::new();
        if let Ok(br) = bundles_res {
            if br.status().is_success() {
                if let Ok(b_json) = br.json::<HashMap<String, Value>>().await {
                    for (b_name, b_info) in b_json {
                        if let Some(arr) = b_info.get("items").and_then(|v| v.as_array()) {
                            let b_items: Vec<String> = arr
                                .iter()
                                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                .collect();
                            if !b_items.is_empty() {
                                bundles.insert(b_name, b_items);
                            }
                        }
                    }
                }
            }
        }

        let ds = FnggDataset {
            items_lower_to_id,
            bundles,
        };
        *guard = Some((Instant::now(), ds.clone()));
        Ok(ds)
    }
}

async fn fetch_fortnite_api_catalog_live(
    http: &reqwest::Client,
) -> HashMap<String, CosmeticCatalogMeta> {
    let Ok(r) = http
        .get("https://fortnite-api.com/v2/cosmetics/br?language=tr")
        .timeout(Duration::from_secs(8))
        .send()
        .await
    else {
        return HashMap::new();
    };
    if !r.status().is_success() {
        return HashMap::new();
    }
    let Ok(body) = r.json::<Value>().await else {
        return HashMap::new();
    };
    parse_fortnite_api_catalog(&body)
}

async fn fetch_fn_api_catalog_live(
    http: &reqwest::Client,
) -> HashMap<String, CosmeticCatalogMeta> {
    let Ok(r) = http
        .get("https://fn-api.com/cosmetics?lang=tr")
        .timeout(Duration::from_secs(12))
        .send()
        .await
    else {
        return HashMap::new();
    };
    if !r.status().is_success() {
        return HashMap::new();
    }
    let Ok(body) = r.json::<Value>().await else {
        return HashMap::new();
    };
    parse_fn_api_catalog(&body)
}

fn parse_fortnite_api_catalog(body: &Value) -> HashMap<String, CosmeticCatalogMeta> {
    let mut map = HashMap::new();
    let Some(arr) = body.get("data").and_then(|d| d.as_array()) else {
        return map;
    };
    map.reserve(arr.len());
    for entry in arr {
        let Some(id) = entry.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let name = entry
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(id)
            .to_string();
        let description = entry
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let type_value = entry
            .pointer("/type/value")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let type_display = entry
            .pointer("/type/displayValue")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let rarity_value = entry
            .pointer("/rarity/value")
            .and_then(|v| v.as_str())
            .unwrap_or("common")
            .to_ascii_lowercase();
        let rarity_display = entry
            .pointer("/rarity/displayValue")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let series_value = entry
            .pointer("/series/value")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let series_backend = entry
            .pointer("/series/backendValue")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let icon_url = entry
            .pointer("/images/icon")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let small_icon_url = entry
            .pointer("/images/smallIcon")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let added = entry
            .get("added")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        map.insert(
            id.to_ascii_lowercase(),
            CosmeticCatalogMeta {
                id: id.to_string(),
                name,
                description,
                type_value,
                type_display,
                rarity_value,
                rarity_display,
                series_value,
                series_backend,
                icon_url,
                small_icon_url,
                added,
            },
        );
    }
    map
}

fn parse_fn_api_catalog(body: &Value) -> HashMap<String, CosmeticCatalogMeta> {
    let mut map = HashMap::new();
    let Some(arr) = body.get("items").and_then(|d| d.as_array()) else {
        return map;
    };
    map.reserve(arr.len());
    for entry in arr {
        let Some(id) = entry.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if id.is_empty() {
            continue;
        }
        let name = entry
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(id)
            .to_string();
        let description = entry
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let raw_type = entry
            .pointer("/type/id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let type_value = match raw_type.as_str() {
            "shoes" => "shoe".to_string(),
            other => other.to_string(),
        };
        let type_display = entry
            .pointer("/type/name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let rarity_value = entry
            .pointer("/rarity/id")
            .and_then(|v| v.as_str())
            .unwrap_or("common")
            .to_ascii_lowercase();
        let rarity_display = entry
            .pointer("/rarity/name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let series_value = entry
            .pointer("/series/name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string());
        let series_backend = entry
            .pointer("/series/id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string());
        let icon_url = entry
            .get("image")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string());
        let added = entry
            .pointer("/added/date")
            .or_else(|| entry.get("added"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string());

        map.insert(
            id.to_ascii_lowercase(),
            CosmeticCatalogMeta {
                id: id.to_string(),
                name,
                description,
                type_value,
                type_display,
                rarity_value,
                rarity_display,
                series_value,
                series_backend,
                icon_url: icon_url.clone(),
                small_icon_url: icon_url,
                added,
            },
        );
    }
    map
}

fn load_cosmetics_disk_cache(path: &Path) -> Option<(i64, HashMap<String, CosmeticCatalogMeta>)> {
    let raw_bytes = fs::read(path).ok()?;
    if raw_bytes.is_empty() {
        return None;
    }
    let mut decoder = GzDecoder::new(raw_bytes.as_slice());
    let mut json_str = String::new();
    decoder.read_to_string(&mut json_str).ok()?;
    let persisted: PersistedCosmeticsCatalog = serde_json::from_str(&json_str).ok()?;
    if persisted.items.is_empty() {
        return None;
    }
    Some((persisted.saved_at_unix, persisted.items))
}

fn save_cosmetics_disk_cache(
    path: &Path,
    source: &str,
    items: &HashMap<String, CosmeticCatalogMeta>,
) {
    if items.is_empty() {
        return;
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = PersistedCosmeticsCatalog {
        saved_at_unix: chrono::Utc::now().timestamp(),
        source: source.to_string(),
        items: items.clone(),
    };
    let Ok(serialized) = serde_json::to_vec(&payload) else {
        return;
    };
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    if encoder.write_all(&serialized).is_err() {
        return;
    }
    let Ok(compressed) = encoder.finish() else {
        return;
    };
    let tmp_path = path.with_extension("gz.tmp");
    if fs::write(&tmp_path, compressed).is_ok() {
        let _ = fs::rename(&tmp_path, path);
    }
}

// ── Public Serializable DTOs ─────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockerItem {
    pub id: String,
    pub template_id: String,
    pub category: String,
    #[serde(default)]
    pub cosmetic_type: String,
    pub name: String,
    pub description: String,
    pub rarity: String,
    pub rarity_label: String,
    pub rarity_color: String,
    pub rarity_rank: u8,
    #[serde(default)]
    pub bg_asset: String,
    pub icon_url: String,
    pub favorite: bool,
    pub archived: bool,
    pub variants_count: usize,
    pub added: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogEmoteItem {
    pub id: String,
    pub name: String,
    pub rarity_color: String,
    pub rarity_rank: u8,
    pub icon_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockerOverview {
    pub account_id: String,
    pub display_name: String,
    pub created_at: Option<String>,
    pub total_count: usize,
    pub category_counts: HashMap<String, usize>,
    pub items: Vec<LockerItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FortniteGgLink {
    pub url: String,
    pub matched_items: usize,
    pub matched_bundles: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VbucksBreakdown {
    pub total: i64,
    pub purchased: i64,
    pub bonus: i64,
    pub complimentary: i64,
    pub giveaway: i64,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PastSeasonStat {
    pub season_number: i64,
    pub season_level: i64,
    pub num_wins: i64,
    pub purchased_vip: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrProfileStats {
    pub created_at: Option<String>,
    pub account_level: i64,
    pub season_level: i64,
    pub book_purchased: bool,
    pub season_wins: i64,
    pub total_wins: i64,
    pub crown_wins: i64,
    pub has_crown: bool,
    pub mfa_claimed: bool,
    pub past_seasons: Vec<PastSeasonStat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BanStatusInfo {
    pub is_banned: bool,
    pub requires_user_ack: bool,
    pub ban_count: i64,
    pub ban_reasons: Vec<String>,
    pub ban_start_time: Option<String>,
    pub ban_duration_days: Option<i64>,
    pub exploit_program: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiftRecord {
    pub account_id: String,
    pub display_name: String,
    pub date: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GiftSummary {
    pub allowed_to_send: bool,
    pub num_sent: i64,
    pub num_received: i64,
    pub sent_records: Vec<GiftRecord>,
    pub received_records: Vec<GiftRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FortniteAccountOverview {
    pub account_id: String,
    pub display_name: String,
    pub vbucks: VbucksBreakdown,
    pub br: BrProfileStats,
    pub sac_code: Option<String>,
    pub sac_set_time: Option<String>,
    pub ban_status: BanStatusInfo,
    pub gifts: GiftSummary,
    #[serde(default)]
    pub ranked_tracks: Vec<RankedTrackInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FortniteMatchInfo {
    pub account_id: String,
    pub display_name: String,
    pub in_match: bool,
    pub started: bool,
    pub status_label: String,
    pub playlist_id: Option<String>,
    pub link_code: Option<String>,
    pub title: Option<String>,
    pub sub_title: Option<String>,
    pub tagline: Option<String>,
    pub image_url: Option<String>,
    pub creator_name: Option<String>,
    pub region: Option<String>,
    pub subregion: Option<String>,
    pub region_display: Option<String>,
    pub total_players: Option<i64>,
    pub max_players: Option<i64>,
    pub allow_join_in_progress: bool,
    pub session_id: Option<String>,
    pub custom_key: Option<String>,
    pub is_stw: bool,
    pub stw_theater_name: Option<String>,
    pub stw_zone_theme: Option<String>,
    pub stw_mission_name: Option<String>,
    pub stw_power_level: Option<String>,
    pub checked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountVbucksEntry {
    pub account_id: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub total: i64,
    pub purchased: i64,
    pub bonus: i64,
    pub complimentary: i64,
    pub giveaway: i64,
    pub platform: String,
    pub sac_code: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BulkVbucksSummary {
    pub total_vbucks: i64,
    pub accounts: Vec<AccountVbucksEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RedeemCodeResult {
    pub code: String,
    pub offer_id: Option<String>,
    pub title: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwBannerChallenge {
    pub id: String,
    pub name: String,
    pub current: i64,
    pub target: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwFounderEdition {
    pub id: String,
    pub name: String,
    pub owned: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StwProfile {
    pub account_id: String,
    pub display_name: String,
    pub has_access: bool,
    pub is_founder: bool,
    pub commander_level: i64,
    #[serde(default)]
    pub power: Option<crate::epic::stw::StwPowerBreakdown>,
    pub days_logged: i64,
    pub collection_book_level: i64,
    pub zones_completed: i64,
    pub armory_count: i64,
    pub research_points: i64,
    pub fort_fortitude: i64,
    pub fort_offense: i64,
    pub fort_resistance: i64,
    pub fort_technology: i64,
    pub research_fortitude: i64,
    pub research_offense: i64,
    pub research_resistance: i64,
    pub research_technology: i64,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub revisions: i64,
    pub banner_challenges: Vec<StwBannerChallenge>,
    pub founder_editions: Vec<StwFounderEdition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FriendEntry {
    pub account_id: String,
    pub display_name: String,
    pub alias: String,
    pub note: String,
    pub created_at: Option<String>,
    pub favorite: bool,
    pub avatar_url: Option<String>,
    pub status: String, // "friend" | "incoming" | "outgoing"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FriendsSummary {
    pub account_id: String,
    pub display_name: String,
    pub friends: Vec<FriendEntry>,
    pub incoming: Vec<FriendEntry>,
    pub outgoing: Vec<FriendEntry>,
    pub blocklist_count: usize,
}

// ── Internal MCP & Epic Service Helpers ──────────────────────────────────────

async fn mcp_post_with_retry(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    operation: &str,
    profile_id: &str,
    body: Value,
) -> Result<Value> {
    let mut token = ensure_eg1_token(http, account, false).await?;
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{}/client/{operation}?profileId={profile_id}&rvn=-1",
        account.account_id
    );

    let mut resp = http
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .json(&body)
        .send()
        .await?;

    if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        resp = http
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&body)
            .send()
            .await?;
    }

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: text,
        });
    }

    Ok(resp.json::<Value>().await?)
}

async fn mcp_query_profile_raw(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
    profile_id: &str,
) -> Result<Value> {
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId={profile_id}&rvn=-1"
    );
    let resp = http
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .json(&json!({}))
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: text,
        });
    }
    Ok(resp.json::<Value>().await?)
}

pub(crate) async fn ensure_fresh_token_checked(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<String> {
    let token = ensure_eg1_token(http, account, false).await?;
    Ok(token)
}

fn extract_profile(mcp_resp: &Value) -> Option<&Value> {
    mcp_resp
        .get("profileChanges")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|first| first.get("profile"))
}

fn classify_template_category(template_id: &str) -> Option<&'static str> {
    let (prefix, _) = template_id.split_once(':')?;
    match prefix {
        "AthenaCharacter" => Some("outfit"),
        "AthenaBackpack" => Some("backpack"),
        "AthenaPickaxe" => Some("pickaxe"),
        "AthenaGlider" => Some("glider"),
        "AthenaDance" => Some("emote"),
        "AthenaItemWrap" => Some("wrap"),
        "AthenaSkyDiveContrail" => Some("contrail"),
        "AthenaLoadingScreen" => Some("loading"),
        "AthenaMusicPack" => Some("music"),
        "CosmeticShoes" => Some("shoes"),
        _ => None,
    }
}

/// Excludes built-in starter defaults (default outfit, pickaxe, glider, Dance Moves, recruits,
/// STW hero placeholders, Random slots, NPC/test assets) from the locker grid and collage image.
fn is_default_or_placeholder_cosmetic(
    lower_id: &str,
    meta: Option<&CosmeticCatalogMeta>,
) -> bool {
    if matches!(
        lower_id,
        "cid_defaultoutfit"
            | "cid_stwhero"
            | "bid_stwhero"
            | "bid_stwheronodefaultbackpack"
            | "defaultpickaxe"
            | "defaultdualwieldpickaxe"
            | "defaultglider"
            | "defaultcontrail"
            | "defaultbackpack"
            | "defaultwrap"
            | "defaultmusic"
            | "defaultshoes"
            | "eid_dancemoves"
            | "lsid_defaultbg"
            | "musicpack_000_default"
            | "sparksaura_default"
            | "dev_test_pickaxe"
            | "glider_proxytest"
            | "glider_teststaticparts"
    ) {
        return true;
    }

    if lower_id.ends_with("_random")
        || lower_id.starts_with("cid_npc_")
        || lower_id.starts_with("cid_creative_mannequin_")
        || lower_id.ends_with("_npc")
        || (lower_id.starts_with("cid_") && lower_id.ends_with("_default"))
        || lower_id.contains("rebirthdefault")
        || lower_id.contains("defaultoutfit")
        || lower_id.starts_with("character_f_placeholder")
        || lower_id.starts_with("character_m_placeholder")
        || lower_id.starts_with("character_primeredux")
        || lower_id.starts_with("character_habitatsecurity")
        || lower_id.starts_with("character_waterfallcharm")
    {
        return true;
    }

    // Chapter 3 default recruit set (CID_A_272..285_Athena_Commando_{F,M}_Prime*)
    if let Some(rest) = lower_id.strip_prefix("cid_a_") {
        if let Some(num_str) = rest.get(0..3) {
            if let Ok(num) = num_str.parse::<u32>() {
                if (272..=285).contains(&num) && rest.contains("_prime") {
                    return true;
                }
            }
        }
    }

    // Future-proof check via catalog metadata for common-rarity default recruits/placeholders
    if let Some(m) = meta {
        if m.rarity_value.eq_ignore_ascii_case("common") {
            let name_l = m.name.trim().to_lowercase();
            let desc_l = m.description.trim().to_lowercase();
            if matches!(
                name_l.as_str(),
                "varsayılan" | "acemi er" | "normal kazma" | "rastgele" | "default" | "recruit"
            ) || desc_l.contains("standart savaşçı kıyafeti")
                || desc_l.contains("standart ada savaşçısı")
                || desc_l.contains("standart savaş planörü")
                || desc_l.contains("kıyafet yerine komutanının varsayılan görünümünü kullan")
            {
                return true;
            }
        }
    }

    false
}

const PRIORITIZED_OG_IDS: &[&str] = &[
    "cid_052_athena_commando_f_psblue",
    "cid_095_athena_commando_m_founder",
    "eid_fresh",
    "eid_floss",
    "eid_takethel",
];

fn rarity_style(
    item_id: &str,
    series: Option<&str>,
    series_backend: Option<&str>,
    rarity_value: &str,
) -> (String, String, u8, String) {
    let id_lower = item_id.to_ascii_lowercase();
    if PRIORITIZED_OG_IDS.contains(&id_lower.as_str()) {
        return ("Efsanevi+".into(), "#eab308".into(), 100, "mythic.png".into());
    }

    if series.is_some() || series_backend.is_some() {
        let sv = series.unwrap_or("").to_lowercase();
        let sb = series_backend.unwrap_or("").to_ascii_lowercase();
        let combined = format!("{sb} {sv}");

        if combined.contains("golden") || combined.contains("altın") || combined.contains("altin") {
            return ("Altın Serisi".into(), "#f5c542".into(), 99, "altinserisi.png".into());
        }
        if combined.contains("crew") || combined.contains("tayfa") {
            return ("Tayfa Serisi".into(), "#38bdf8".into(), 98, "crew.png".into());
        }
        if combined.contains("marvel") {
            return ("Marvel Serisi".into(), "#c53030".into(), 96, "marvel.png".into());
        }
        if combined.contains("dcu") || combined.contains("dc ") || sb == "dc" || sv == "dc" || combined.contains("dc ser") {
            return ("DC Serisi".into(), "#2b6cb0".into(), 95, "dc.png".into());
        }
        if combined.contains("creatorcollab")
            || combined.contains("icon")
            || combined.contains("yıldızlar")
            || combined.contains("yildizlar")
            || combined.contains("ikon")
        {
            return ("Yıldızlar Serisi".into(), "#2ec4c4".into(), 94, "yildizlarserisi.png".into());
        }
        if combined.contains("platformseries")
            || combined.contains("gaming")
            || combined.contains("oyun efsaneleri")
        {
            return ("Oyun Efsaneleri".into(), "#5a4fcf".into(), 93, "oyunefsaneleri.png".into());
        }
        if combined.contains("columbus") || combined.contains("star wars") || combined.contains("starwars") {
            return ("Star Wars".into(), "#1e3a8a".into(), 92, "starwars.png".into());
        }
        if combined.contains("shadow") || combined.contains("karanlık") || combined.contains("karanlik") || combined.contains("gölge") {
            return ("Karanlık Serisi".into(), "#52525b".into(), 91, "karanlikseri.png".into());
        }
        if combined.contains("cube") || combined.contains("dark") || combined.contains("kara seri") || sv == "kara seri" {
            return ("Kara Seri".into(), "#9333ea".into(), 90, "karaseri.png".into());
        }
        if combined.contains("frozen") || combined.contains("donmuş") || combined.contains("donmus") {
            return ("Donmuş Seri".into(), "#38bdf8".into(), 89, "donmus.png".into());
        }
        if combined.contains("lava") || combined.contains("lav ") || combined.contains("lav ser") {
            return ("Lav Serisi".into(), "#ea580c".into(), 88, "lavserisi.png".into());
        }
        if combined.contains("slurp") || combined.contains("gazoz") || combined.contains("lökürtü") {
            return ("Mavi Gazoz Serisi".into(), "#06b6d4".into(), 87, "gazoz.png".into());
        }
        let fallback_label = series.unwrap_or("Özel Seri").to_string();
        return (fallback_label, "#6366f1".into(), 85, "epic.png".into());
    }

    match rarity_value.to_ascii_lowercase().as_str() {
        "mythic" => ("Efsanevi+".into(), "#eab308".into(), 100, "mythic.png".into()),
        "transcendent" | "exotic" => ("Olağanüstü".into(), "#38bdf8".into(), 97, "transcendent.png".into()),
        "legendary" | "efsanevi" => ("Efsanevi".into(), "#e67e22".into(), 80, "legendary.png".into()),
        "epic" | "destansı" => ("Destansı".into(), "#9b59b6".into(), 70, "epic.png".into()),
        "rare" | "nadir" => ("Nadir".into(), "#2e86de".into(), 60, "rare.png".into()),
        "uncommon" | "sıradışı" => ("Sıradışı".into(), "#2ecc71".into(), 50, "uncommon.png".into()),
        _ => ("Yaygın".into(), "#7d7d8a".into(), 40, "common.png".into()),
    }
}

fn parse_vbucks_from_common_core(profile: &Value) -> VbucksBreakdown {
    let mut purchased: i64 = 0;
    let mut bonus: i64 = 0;
    let mut complimentary: i64 = 0;
    let mut giveaway: i64 = 0;

    if let Some(items) = profile.get("items").and_then(|v| v.as_object()) {
        for item in items.values() {
            let tid = item.get("templateId").and_then(|v| v.as_str()).unwrap_or("");
            let qty = item.get("quantity").and_then(|v| v.as_i64()).unwrap_or(0);
            match tid {
                "Currency:MtxPurchased" => purchased += qty,
                "Currency:MtxPurchaseBonus" => bonus += qty,
                "Currency:MtxComplimentary" => complimentary += qty,
                "Currency:MtxGiveaway" => giveaway += qty,
                _ => {}
            }
        }
    }

    let platform = profile
        .pointer("/stats/attributes/current_mtx_platform")
        .and_then(|v| v.as_str())
        .unwrap_or("EpicPC")
        .to_string();

    VbucksBreakdown {
        total: purchased + bonus + complimentary + giveaway,
        purchased,
        bonus,
        complimentary,
        giveaway,
        platform,
    }
}

fn parse_ban_status(profile: &Value) -> BanStatusInfo {
    let attrs = profile.pointer("/stats/attributes");
    let ban_status = attrs.and_then(|a| a.get("ban_status"));
    let ban_history = attrs.and_then(|a| a.get("ban_history"));

    let ban_count = ban_history
        .and_then(|h| h.get("banCount"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    let Some(bs) = ban_status.filter(|v| v.is_object()) else {
        return BanStatusInfo {
            is_banned: false,
            requires_user_ack: false,
            ban_count,
            ban_reasons: Vec::new(),
            ban_start_time: None,
            ban_duration_days: None,
            exploit_program: None,
        };
    };

    let requires_user_ack = bs
        .get("bRequiresUserAck")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let ban_has_started = bs
        .get("bBanHasStarted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let ban_reasons: Vec<String> = bs
        .get("banReasons")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let ban_start_time = bs
        .get("banStartTimeUtc")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let ban_duration_days = bs.get("banDurationDays").and_then(|v| v.as_i64());
    let exploit_program = bs
        .get("exploitProgramName")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let is_banned = requires_user_ack || ban_has_started || !ban_reasons.is_empty();

    BanStatusInfo {
        is_banned,
        requires_user_ack,
        ban_count,
        ban_reasons,
        ban_start_time,
        ban_duration_days,
        exploit_program,
    }
}

/// Bulk resolves Epic display names in chunks of 100 IDs (100x faster than per-ID requests).
pub(crate) async fn bulk_fetch_display_names(
    http: &reqwest::Client,
    token: &str,
    account_ids: &[String],
) -> HashMap<String, String> {
    let mut unique_ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for id in account_ids {
        if !id.is_empty() && seen.insert(id.clone()) {
            unique_ids.push(id.clone());
        }
    }
    if unique_ids.is_empty() {
        return HashMap::new();
    }

    let chunks: Vec<Vec<String>> = unique_ids.chunks(100).map(|c| c.to_vec()).collect();
    let futs = chunks.into_iter().map(|chunk| {
        let client = http.clone();
        let tok = token.to_string();
        async move {
            let params: Vec<(&str, String)> =
                chunk.into_iter().map(|id| ("accountId", id)).collect();
            let resp = client
                .get(format!("{ACCOUNT_SERVICE_HOST}/account/api/public/account"))
                .header("Authorization", format!("Bearer {tok}"))
                .query(&params)
                .timeout(Duration::from_secs(15))
                .send()
                .await;

            let mut out = HashMap::new();
            if let Ok(r) = resp {
                if r.status().is_success() {
                    if let Ok(arr) = r.json::<Vec<Value>>().await {
                        for obj in arr {
                            if let Some(id) = obj.get("id").and_then(|v| v.as_str()) {
                                let name = obj
                                    .get("displayName")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                                    .map(|s| s.to_string())
                                    .unwrap_or_else(|| id.to_string());
                                out.insert(id.to_string(), name);
                            }
                        }
                    }
                }
            }
            out
        }
    });

    let results = join_all(futs).await;
    let mut merged = HashMap::new();
    for partial in results {
        merged.extend(partial);
    }
    merged
}

/// Bulk resolves Fortnite equipped skin icon URLs in chunks of 100 IDs.
pub(crate) async fn bulk_fetch_avatar_urls(
    http: &reqwest::Client,
    token: &str,
    account_ids: &[String],
) -> HashMap<String, String> {
    let mut unique_ids: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for id in account_ids {
        if !id.is_empty() && seen.insert(id.clone()) {
            unique_ids.push(id.clone());
        }
    }
    if unique_ids.is_empty() {
        return HashMap::new();
    }

    let chunks: Vec<Vec<String>> = unique_ids.chunks(100).map(|c| c.to_vec()).collect();
    let futs = chunks.into_iter().map(|chunk| {
        let client = http.clone();
        let tok = token.to_string();
        async move {
            let joined = chunk.join(",");
            let resp = client
                .get(format!(
                    "{AVATAR_SERVICE_HOST}/v1/avatar/fortnite/ids?accountIds={joined}"
                ))
                .header("Authorization", format!("Bearer {tok}"))
                .timeout(Duration::from_secs(15))
                .send()
                .await;

            let mut out = HashMap::new();
            if let Ok(r) = resp {
                if r.status().is_success() {
                    if let Ok(arr) = r.json::<Vec<Value>>().await {
                        for obj in arr {
                            let Some(acc_id) = obj.get("accountId").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            let Some(avatar_id) = obj.get("avatarId").and_then(|v| v.as_str())
                            else {
                                continue;
                            };
                            if let Some(cid) = extract_skin_id_from_avatar(avatar_id) {
                                out.insert(
                                    acc_id.to_string(),
                                    format!(
                                        "https://fortnite-api.com/images/cosmetics/br/{}/icon.png",
                                        cid.to_ascii_lowercase()
                                    ),
                                );
                            }
                        }
                    }
                }
            }
            out
        }
    });

    let results = join_all(futs).await;
    let mut merged = HashMap::new();
    for partial in results {
        merged.extend(partial);
    }
    merged
}

fn extract_skin_id_from_avatar(avatar_id: &str) -> Option<String> {
    let upper = avatar_id.to_ascii_uppercase();
    let idx = upper.find("ATHENACHARACTER:")?;
    let rest = &avatar_id[idx + "ATHENACHARACTER:".len()..];
    let cid = rest.split(':').next().unwrap_or("").trim();
    if cid.is_empty() {
        return None;
    }
    if cid.eq_ignore_ascii_case("CID_STWHERO") {
        return Some("cid_883_athena_commando_m_chonejonesy".to_string());
    }
    Some(cid.to_string())
}

// ── 1. Fortnite Locker ───────────────────────────────────────────────────────

pub async fn fetch_account_locker(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    caches: &FortniteCaches,
    local_pak_fallback: Option<(
        &crate::viewer3d::Viewer3DManager,
        &crate::storage::InstalledGamesDb,
        &crate::storage::LauncherSettings,
    )>,
) -> Result<LockerOverview> {
    let token = ensure_fresh_token_checked(http, account).await?;
    let account_id = account.account_id.clone();

    let (athena_res, mut catalog) = tokio::join!(
        mcp_query_profile_raw(http, &token, &account_id, "athena"),
        caches.get_cosmetics_catalog(http)
    );

    let athena_json = match athena_res {
        Ok(v) => v,
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            let fresh = ensure_eg1_token(http, account, true).await?;
            mcp_query_profile_raw(http, &fresh, &account_id, "athena").await?
        }
        Err(e) => return Err(e),
    };

    let profile = extract_profile(&athena_json).ok_or_else(|| {
        LauncherError::EpicApi {
            status: 500,
            message: "Athena dolap profili çözümlenemedi.".into(),
        }
    })?;

    // Tier 5 (Zero-overhead local Fortnite Paks fallback):
    // NEVER runs when online APIs / SSD cache already cover the user's items.
    // Triggers ONLY if all external APIs failed (catalog empty) OR if the user owns brand-new
    // patch cosmetics that aren't indexed by 3rd-party APIs yet, extracting exact Turkish names,
    // rarities & series directly from local Fortnite Paks via CUE4Parse and caching them to SSD.
    if let Some((viewer3d, installed_db, settings)) = local_pak_fallback {
        if let Some(raw_items) = profile.get("items").and_then(|v| v.as_object()) {
            let mut missing_ids: Vec<String> = Vec::new();
            let mut missing_seen: HashSet<String> = HashSet::new();
            for raw in raw_items.values() {
                let Some(tid) = raw.get("templateId").and_then(|v| v.as_str()) else {
                    continue;
                };
                if classify_template_category(tid).is_none() {
                    continue;
                }
                let (_, raw_cosmetic_id) = tid.split_once(':').unwrap_or(("", tid));
                let lower_id = raw_cosmetic_id.to_ascii_lowercase();
                if lower_id.is_empty()
                    || catalog.contains_key(&lower_id)
                    || is_default_or_placeholder_cosmetic(&lower_id, None)
                {
                    continue;
                }
                if missing_seen.insert(lower_id) {
                    missing_ids.push(raw_cosmetic_id.to_string());
                }
            }

            if !missing_ids.is_empty() {
                let to_probe = caches.take_unchecked_local_pak_ids(&missing_ids).await;
                if !to_probe.is_empty() {
                    let extracted = viewer3d
                        .extract_cosmetics_meta(&to_probe, installed_db, settings)
                        .await;
                    if !extracted.is_empty() {
                        catalog = caches.merge_local_pak_cosmetics(&extracted).await;
                    }
                }
            }
        }
    }

    let created_at = profile
        .get("created")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let mut items = Vec::new();
    let mut category_counts: HashMap<String, usize> = HashMap::new();
    let mut seen_ids: HashSet<String> = HashSet::new();

    if let Some(raw_items) = profile.get("items").and_then(|v| v.as_object()) {
        for raw in raw_items.values() {
            let Some(tid) = raw.get("templateId").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(category) = classify_template_category(tid) else {
                continue;
            };
            let (_, raw_cosmetic_id) = tid.split_once(':').unwrap_or(("", tid));
            let lower_id = raw_cosmetic_id.to_ascii_lowercase();
            if lower_id.is_empty() {
                continue;
            }
            let meta = catalog.get(&lower_id);
            if is_default_or_placeholder_cosmetic(&lower_id, meta) {
                continue;
            }
            if !seen_ids.insert(format!("{category}:{lower_id}")) {
                continue;
            }

            let attrs = raw.get("attributes");
            let favorite = attrs
                .and_then(|a| a.get("favorite"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let archived = attrs
                .and_then(|a| a.get("archived"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let variants_count = attrs
                .and_then(|a| a.get("variants"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.get("owned").and_then(|o| o.as_array()).map(|a| a.len()))
                        .sum::<usize>()
                })
                .unwrap_or(0);

            let name = meta
                .map(|m| m.name.clone())
                .unwrap_or_else(|| raw_cosmetic_id.to_string());
            let description = meta.map(|m| m.description.clone()).unwrap_or_default();
            let rarity_raw = meta.map(|m| m.rarity_value.as_str()).unwrap_or("common");
            let series_raw = meta.and_then(|m| m.series_value.as_deref());
            let series_backend = meta.and_then(|m| m.series_backend.as_deref());
            let resolved_id = meta
                .map(|m| m.id.as_str())
                .unwrap_or(raw_cosmetic_id);
            let (rarity_label, rarity_color, rarity_rank, bg_asset) =
                rarity_style(resolved_id, series_raw, series_backend, rarity_raw);
            let rarity = series_raw
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_else(|| rarity_raw.to_ascii_lowercase());

            let icon_url = meta
                .and_then(|m| m.icon_url.clone().or_else(|| m.small_icon_url.clone()))
                .unwrap_or_else(|| {
                    format!("https://fortnite-api.com/images/cosmetics/br/{lower_id}/icon.png")
                });
            let added = meta.and_then(|m| m.added.clone());

            let cosmetic_type = meta
                .map(|m| m.type_value.to_ascii_lowercase())
                .unwrap_or_default();

            *category_counts.entry(category.to_string()).or_insert(0) += 1;
            items.push(LockerItem {
                id: resolved_id.to_string(),
                template_id: tid.to_string(),
                category: category.to_string(),
                cosmetic_type,
                name,
                description,
                rarity,
                rarity_label,
                rarity_color,
                rarity_rank,
                bg_asset,
                icon_url,
                favorite,
                archived,
                variants_count,
                added,
            });
        }
    }

    // Sort: Favorites first? No, rarity descending then name ascending for clean browsing!
    items.sort_by(|a, b| {
        b.rarity_rank
            .cmp(&a.rarity_rank)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(LockerOverview {
        account_id,
        display_name: account.display_name.clone(),
        created_at,
        total_count: items.len(),
        category_counts,
        items,
    })
}

/// Returns all real, playable Fortnite Battle Royale emotes from the cached Turkish catalog.
/// Strictly excludes emoticons (`emoji`), sprays (`spray`), toys (`toy`), placeholders (`TBD`),
/// NPC/test assets, and entries without a valid icon.
pub async fn get_all_fortnite_emotes(
    http: &reqwest::Client,
    caches: &FortniteCaches,
) -> Result<Vec<CatalogEmoteItem>> {
    let catalog = caches.get_cosmetics_catalog(http).await;
    let mut out: Vec<CatalogEmoteItem> = Vec::with_capacity(2048);

    for meta in catalog.values() {
        // Strictly real emotes only — eliminates all sprays, emoticons/emojis, toys, jam tracks, etc.
        if !meta.type_value.eq_ignore_ascii_case("emote") {
            continue;
        }

        let lower_id = meta.id.to_ascii_lowercase();
        if lower_id.is_empty()
            || lower_id.starts_with("spid_")
            || lower_id.starts_with("spray_")
            || lower_id.starts_with("emoji_")
            || lower_id.starts_with("toy_")
            || lower_id.starts_with("sticker_")
            || lower_id.starts_with("emoticon_")
            || lower_id.ends_with("_random")
            || lower_id.ends_with("_npc")
            || lower_id.ends_with("_test")
            || lower_id.contains("_npc_")
            || lower_id.contains("placeholder")
        {
            continue;
        }

        let name_trimmed = meta.name.trim();
        let name_lower = name_trimmed.to_lowercase();
        if name_trimmed.is_empty()
            || matches!(
                name_lower.as_str(),
                "tbd" | "null" | "none" | "placeholder" | "test" | "to be determined"
            )
            || name_lower.starts_with("eid_")
            || name_lower.starts_with("emote_")
        {
            continue;
        }

        let Some(icon_url) = meta
            .small_icon_url
            .as_deref()
            .or(meta.icon_url.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        let (_, rarity_color, rarity_rank, _) = rarity_style(
            &meta.id,
            meta.series_value.as_deref(),
            meta.series_backend.as_deref(),
            &meta.rarity_value,
        );

        out.push(CatalogEmoteItem {
            id: meta.id.clone(),
            name: name_trimmed.to_string(),
            rarity_color,
            rarity_rank,
            icon_url: icon_url.to_string(),
        });
    }

    out.sort_by(|a, b| {
        b.rarity_rank
            .cmp(&a.rarity_rank)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(out)
}

/// Returns all real Fortnite Kicks (CosmeticShoes) from the cached Turkish catalog.
pub async fn get_all_fortnite_shoes(
    http: &reqwest::Client,
    caches: &FortniteCaches,
) -> Result<Vec<CatalogEmoteItem>> {
    let catalog = caches.get_cosmetics_catalog(http).await;
    let mut out: Vec<CatalogEmoteItem> = Vec::with_capacity(512);

    for meta in catalog.values() {
        if !meta.type_value.eq_ignore_ascii_case("shoe")
            && !meta.type_value.eq_ignore_ascii_case("shoes")
        {
            continue;
        }

        let lower_id = meta.id.to_ascii_lowercase();
        if lower_id.is_empty()
            || lower_id.ends_with("_random")
            || lower_id.ends_with("_test")
            || lower_id.contains("placeholder")
            || lower_id == "defaultshoes"
        {
            continue;
        }

        let name_trimmed = meta.name.trim();
        let name_lower = name_trimmed.to_lowercase();
        if name_trimmed.is_empty()
            || matches!(
                name_lower.as_str(),
                "tbd" | "null" | "none" | "placeholder" | "test" | "to be determined"
            )
        {
            continue;
        }

        let Some(icon_url) = meta
            .small_icon_url
            .as_deref()
            .or(meta.icon_url.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        let (_, rarity_color, rarity_rank, _) = rarity_style(
            &meta.id,
            meta.series_value.as_deref(),
            meta.series_backend.as_deref(),
            &meta.rarity_value,
        );

        out.push(CatalogEmoteItem {
            id: meta.id.clone(),
            name: name_trimmed.to_string(),
            rarity_color,
            rarity_rank,
            icon_url: icon_url.to_string(),
        });
    }

    out.sort_by(|a, b| {
        b.rarity_rank
            .cmp(&a.rarity_rank)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(out)
}

/// Returns all real Fortnite Back Blings (AthenaBackpackItemDefinition) from the cached Turkish catalog.
pub async fn get_all_fortnite_backpacks(
    http: &reqwest::Client,
    caches: &FortniteCaches,
) -> Result<Vec<CatalogEmoteItem>> {
    let catalog = caches.get_cosmetics_catalog(http).await;
    let mut out: Vec<CatalogEmoteItem> = Vec::with_capacity(2048);

    for meta in catalog.values() {
        if !meta.type_value.eq_ignore_ascii_case("backpack")
            && !meta.type_value.eq_ignore_ascii_case("backbling")
        {
            continue;
        }

        let lower_id = meta.id.to_ascii_lowercase();
        if lower_id.is_empty()
            || lower_id.ends_with("_random")
            || lower_id.ends_with("_test")
            || lower_id.contains("placeholder")
        {
            continue;
        }

        let name_trimmed = meta.name.trim();
        let name_lower = name_trimmed.to_lowercase();
        if name_trimmed.is_empty()
            || matches!(
                name_lower.as_str(),
                "tbd" | "null" | "none" | "placeholder" | "test" | "to be determined"
            )
        {
            continue;
        }

        let Some(icon_url) = meta
            .small_icon_url
            .as_deref()
            .or(meta.icon_url.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        let (_, rarity_color, rarity_rank, _) = rarity_style(
            &meta.id,
            meta.series_value.as_deref(),
            meta.series_backend.as_deref(),
            &meta.rarity_value,
        );

        out.push(CatalogEmoteItem {
            id: meta.id.clone(),
            name: name_trimmed.to_string(),
            rarity_color,
            rarity_rank,
            icon_url: icon_url.to_string(),
        });
    }

    out.sort_by(|a, b| {
        b.rarity_rank
            .cmp(&a.rarity_rank)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(out)
}

/// Returns all real Fortnite Pickaxes (AthenaPickaxeItemDefinition) from the cached Turkish catalog.
pub async fn get_all_fortnite_pickaxes(
    http: &reqwest::Client,
    caches: &FortniteCaches,
) -> Result<Vec<CatalogEmoteItem>> {
    let catalog = caches.get_cosmetics_catalog(http).await;
    let mut out: Vec<CatalogEmoteItem> = Vec::with_capacity(2048);

    for meta in catalog.values() {
        if !meta.type_value.eq_ignore_ascii_case("pickaxe") {
            continue;
        }

        let lower_id = meta.id.to_ascii_lowercase();
        if lower_id.is_empty()
            || lower_id.ends_with("_random")
            || lower_id.ends_with("_test")
            || lower_id.contains("placeholder")
        {
            continue;
        }

        let name_trimmed = meta.name.trim();
        let name_lower = name_trimmed.to_lowercase();
        if name_trimmed.is_empty()
            || matches!(
                name_lower.as_str(),
                "tbd" | "null" | "none" | "placeholder" | "test" | "to be determined"
            )
        {
            continue;
        }

        let Some(icon_url) = meta
            .small_icon_url
            .as_deref()
            .or(meta.icon_url.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        let (_, rarity_color, rarity_rank, _) = rarity_style(
            &meta.id,
            meta.series_value.as_deref(),
            meta.series_backend.as_deref(),
            &meta.rarity_value,
        );

        out.push(CatalogEmoteItem {
            id: meta.id.clone(),
            name: name_trimmed.to_string(),
            rarity_color,
            rarity_rank,
            icon_url: icon_url.to_string(),
        });
    }

    out.sort_by(|a, b| {
        b.rarity_rank
            .cmp(&a.rarity_rank)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(out)
}

// ── 2. Fortnite.GG One-Click Locker Link ─────────────────────────────────────

/// Encodes `"{creation_date},{delta_ids}"` with raw DEFLATE (RFC 1951, matching Python zlib wbits=-9)
/// + URL-safe Base64 without padding for `https://fortnite.gg/my-locker?items=...`.
pub fn encode_fortnite_gg_items(creation_date: &str, mut ids: Vec<i64>) -> Result<String> {
    ids.sort_unstable();
    ids.dedup();

    let mut payload = String::with_capacity(creation_date.len() + ids.len() * 4 + 8);
    payload.push_str(creation_date);
    for (idx, val) in ids.iter().enumerate() {
        payload.push(',');
        let delta = if idx == 0 { *val } else { val - ids[idx - 1] };
        payload.push_str(&delta.to_string());
    }

    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(payload.as_bytes())?;
    let compressed = encoder.finish()?;
    Ok(URL_SAFE_NO_PAD.encode(compressed))
}

pub async fn generate_fortnite_gg_url(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    caches: &FortniteCaches,
) -> Result<FortniteGgLink> {
    let token = ensure_fresh_token_checked(http, account).await?;
    let account_id = account.account_id.clone();

    let (athena_res, cc_res, fngg_res) = tokio::join!(
        mcp_query_profile_raw(http, &token, &account_id, "athena"),
        mcp_query_profile_raw(http, &token, &account_id, "common_core"),
        caches.get_fngg_dataset(http)
    );

    let (athena_json, cc_json) = match (athena_res, cc_res) {
        (Ok(a), Ok(c)) => (a, c),
        (Err(LauncherError::EpicApi { status: 401, .. }), _)
        | (_, Err(LauncherError::EpicApi { status: 401, .. })) => {
            let fresh = ensure_eg1_token(http, account, true).await?;
            let (a, c) = tokio::join!(
                mcp_query_profile_raw(http, &fresh, &account_id, "athena"),
                mcp_query_profile_raw(http, &fresh, &account_id, "common_core")
            );
            (a?, c?)
        }
        (Err(e), _) | (_, Err(e)) => return Err(e),
    };

    let fngg = fngg_res?;

    let athena_profile = extract_profile(&athena_json).ok_or_else(|| LauncherError::EpicApi {
        status: 500,
        message: "Athena profili alınamadı.".into(),
    })?;
    let cc_profile = extract_profile(&cc_json).ok_or_else(|| LauncherError::EpicApi {
        status: 500,
        message: "Common Core profili alınamadı.".into(),
    })?;

    let creation_date = athena_profile
        .get("created")
        .and_then(|v| v.as_str())
        .unwrap_or("2017-09-26T00:00:00.000Z");

    let mut owned_lower: HashSet<String> = HashSet::new();
    if let Some(items) = athena_profile.get("items").and_then(|v| v.as_object()) {
        for raw in items.values() {
            if let Some(tid) = raw.get("templateId").and_then(|v| v.as_str()) {
                if let Some((_, id_part)) = tid.split_once(':') {
                    owned_lower.insert(id_part.to_ascii_lowercase());
                }
            }
        }
    }
    if let Some(items) = cc_profile.get("items").and_then(|v| v.as_object()) {
        for raw in items.values() {
            if let Some(tid) = raw.get("templateId").and_then(|v| v.as_str()) {
                if tid.contains("HomebaseBannerIcon") {
                    if let Some((_, id_part)) = tid.split_once(':') {
                        owned_lower.insert(id_part.to_ascii_lowercase());
                    }
                }
            }
        }
    }

    let mut matched_original_names: HashSet<String> = HashSet::new();
    let mut numeric_ids: Vec<i64> = Vec::new();
    for low in &owned_lower {
        if let Some((orig, num)) = fngg.items_lower_to_id.get(low) {
            matched_original_names.insert(orig.clone());
            numeric_ids.push(*num);
        }
    }
    let matched_items = matched_original_names.len();

    let mut matched_bundles = 0usize;
    for (bundle_name, bundle_items) in &fngg.bundles {
        if !bundle_items.is_empty()
            && bundle_items
                .iter()
                .all(|req| matched_original_names.contains(req))
        {
            if let Some((_, num)) = fngg
                .items_lower_to_id
                .get(&bundle_name.to_ascii_lowercase())
            {
                numeric_ids.push(*num);
                matched_bundles += 1;
            }
        }
    }

    let encoded = encode_fortnite_gg_items(creation_date, numeric_ids)?;
    Ok(FortniteGgLink {
        url: format!("https://fortnite.gg/my-locker?items={encoded}"),
        matched_items,
        matched_bundles,
    })
}

// ── 3. Fortnite Account Overview (V-Bucks + BR + SAC + Ban + Gifts) ─────────

pub async fn fetch_fortnite_overview(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<FortniteAccountOverview> {
    let mut token = ensure_fresh_token_checked(http, account).await?;
    let account_id = account.account_id.clone();

    let (athena_res, cc_res) = tokio::join!(
        mcp_query_profile_raw(http, &token, &account_id, "athena"),
        mcp_query_profile_raw(http, &token, &account_id, "common_core"),
    );

    let (athena_json, cc_json) = match (athena_res, cc_res) {
        (Ok(a), Ok(c)) => (a, c),
        (Err(LauncherError::EpicApi { status: 401, .. }), _)
        | (_, Err(LauncherError::EpicApi { status: 401, .. })) => {
            token = ensure_eg1_token(http, account, true).await?;
            let (a, c) = tokio::join!(
                mcp_query_profile_raw(http, &token, &account_id, "athena"),
                mcp_query_profile_raw(http, &token, &account_id, "common_core"),
            );
            (a?, c?)
        }
        (Err(e), _) | (_, Err(e)) => return Err(e),
    };

    let athena_profile = extract_profile(&athena_json).ok_or_else(|| LauncherError::EpicApi {
        status: 500,
        message: "Athena profili okunamadı.".into(),
    })?;
    let cc_profile = extract_profile(&cc_json).ok_or_else(|| LauncherError::EpicApi {
        status: 500,
        message: "Common Core profili okunamadı.".into(),
    })?;

    let vbucks = parse_vbucks_from_common_core(cc_profile);
    let ban_status = parse_ban_status(cc_profile);

    let cc_attrs = cc_profile.pointer("/stats/attributes");
    let sac_code = cc_attrs
        .and_then(|a| a.get("mtx_affiliate"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let sac_set_time = cc_attrs
        .and_then(|a| a.get("mtx_affiliate_set_time"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    // Parse BR Stats
    let a_attrs = athena_profile.pointer("/stats/attributes");
    let account_level = a_attrs
        .and_then(|a| a.get("accountLevel"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let season_level = a_attrs
        .and_then(|a| a.get("level"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let book_purchased = a_attrs
        .and_then(|a| a.get("book_purchased"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mfa_claimed = a_attrs
        .and_then(|a| a.get("mfa_reward_claimed"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let mut past_seasons: Vec<PastSeasonStat> = Vec::new();
    let mut total_wins: i64 = 0;
    if let Some(arr) = a_attrs
        .and_then(|a| a.get("past_seasons"))
        .and_then(|v| v.as_array())
    {
        for s in arr {
            let season_number = s
                .get("seasonNumber")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let s_lvl = s.get("seasonLevel").and_then(|v| v.as_i64()).unwrap_or(0);
            let wins = s.get("numWins").and_then(|v| v.as_i64()).unwrap_or(0);
            let vip = s
                .get("purchasedVIP")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            total_wins += wins;
            past_seasons.push(PastSeasonStat {
                season_number,
                season_level: s_lvl,
                num_wins: wins,
                purchased_vip: vip,
            });
        }
    }
    let season_wins = a_attrs
        .and_then(|a| a.pointer("/season/numWins"))
        .and_then(|v| v.as_i64())
        .unwrap_or_else(|| past_seasons.last().map(|s| s.num_wins).unwrap_or(0));
    total_wins += a_attrs
        .and_then(|a| a.pointer("/season/numWins"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    past_seasons.sort_by(|a, b| b.season_number.cmp(&a.season_number));
    past_seasons.truncate(12);

    // Victory Crown stats from athena items
    let mut crown_wins: i64 = 0;
    let mut has_crown = false;
    if let Some(items) = athena_profile.get("items").and_then(|v| v.as_object()) {
        for item in items.values() {
            if item.get("templateId").and_then(|v| v.as_str())
                == Some("VictoryCrown:defaultvictorycrown")
            {
                if let Some(vc) = item.pointer("/attributes/victory_crown_account_data") {
                    has_crown = vc
                        .get("has_victory_crown")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    crown_wins = vc
                        .get("total_royal_royales_achieved_count")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                break;
            }
        }
    }

    // Parse Gift History & batch resolve recipient/sender display names
    let allowed_to_send = cc_attrs
        .and_then(|a| a.get("allowed_to_send_gifts"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let gift_history = cc_attrs.and_then(|a| a.get("gift_history"));
    let num_sent = gift_history
        .and_then(|g| g.get("num_sent"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let num_received = gift_history
        .and_then(|g| g.get("num_received"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    let mut raw_sent: Vec<(String, String)> = gift_history
        .and_then(|g| g.get("sentTo"))
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(id, dt)| Some((id.clone(), dt.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    raw_sent.sort_by(|a, b| b.1.cmp(&a.1));
    raw_sent.truncate(30);

    let mut raw_received: Vec<(String, String)> = gift_history
        .and_then(|g| g.get("receivedFrom"))
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(id, dt)| Some((id.clone(), dt.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    raw_received.sort_by(|a, b| b.1.cmp(&a.1));
    raw_received.truncate(30);

    let mut ids_to_lookup: Vec<String> = Vec::new();
    for (id, _) in &raw_sent {
        ids_to_lookup.push(id.clone());
    }
    for (id, _) in &raw_received {
        ids_to_lookup.push(id.clone());
    }
    let progress_url = format!(
        "{HABANERO_SERVICE_HOST}/api/v1/games/fortnite/trackprogress/{account_id}"
    );
    let tracks_url = format!("{HABANERO_SERVICE_HOST}/api/v1/games/fortnite/tracks/query");
    let (name_map, prog_resp, tracks_resp) = tokio::join!(
        bulk_fetch_display_names(http, &token, &ids_to_lookup),
        http.get(&progress_url)
            .bearer_auth(&token)
            .header("User-Agent", USER_AGENT)
            .timeout(Duration::from_secs(7))
            .send(),
        http.get(&tracks_url)
            .bearer_auth(&token)
            .header("User-Agent", USER_AGENT)
            .timeout(Duration::from_secs(7))
            .send(),
    );

    let prog_val = match prog_resp {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
        _ => None,
    };
    let tracks_val = match tracks_resp {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
        _ => None,
    };
    let ranked_tracks = prog_val
        .as_ref()
        .map(|pv| parse_habanero_ranked_tracks(pv, tracks_val.as_ref(), chrono::Utc::now()))
        .unwrap_or_default();

    let sent_records = raw_sent
        .into_iter()
        .map(|(id, date)| GiftRecord {
            display_name: name_map.get(&id).cloned().unwrap_or_else(|| id.clone()),
            account_id: id,
            date,
        })
        .collect();
    let received_records = raw_received
        .into_iter()
        .map(|(id, date)| GiftRecord {
            display_name: name_map.get(&id).cloned().unwrap_or_else(|| id.clone()),
            account_id: id,
            date,
        })
        .collect();

    Ok(FortniteAccountOverview {
        account_id,
        display_name: account.display_name.clone(),
        vbucks,
        br: BrProfileStats {
            created_at: athena_profile
                .get("created")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            account_level,
            season_level,
            book_purchased,
            season_wins,
            total_wins,
            crown_wins,
            has_crown,
            mfa_claimed,
            past_seasons,
        },
        sac_code,
        sac_set_time,
        ban_status,
        gifts: GiftSummary {
            allowed_to_send,
            num_sent,
            num_received,
            sent_records,
            received_records,
        },
        ranked_tracks,
    })
}

// ── 4. Bulk Multi-Account V-Bucks Summary ────────────────────────────────────

pub async fn fetch_bulk_vbucks(
    http: &reqwest::Client,
    accounts: Vec<StoredAccount>,
) -> (BulkVbucksSummary, Vec<StoredAccount>) {
    let futs = accounts.into_iter().map(|mut acc| {
        let client = http.clone();
        async move {
            let entry = match ensure_eg1_token(&client, &mut acc, false).await {
                Ok(tok) => {
                    let res = match mcp_query_profile_raw(
                        &client,
                        &tok,
                        &acc.account_id,
                        "common_core",
                    )
                    .await
                    {
                        Ok(v) => Ok(v),
                        Err(LauncherError::EpicApi { status: 401, .. }) => {
                            match ensure_eg1_token(&client, &mut acc, true).await {
                                Ok(fresh) => {
                                    mcp_query_profile_raw(
                                        &client,
                                        &fresh,
                                        &acc.account_id,
                                        "common_core",
                                    )
                                    .await
                                }
                                Err(e) => Err(e),
                            }
                        }
                        Err(e) => Err(e),
                    };

                    match res {
                        Ok(cc_json) => {
                            if let Some(profile) = extract_profile(&cc_json) {
                                let vb = parse_vbucks_from_common_core(profile);
                                let sac_code = profile
                                    .pointer("/stats/attributes/mtx_affiliate")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                                    .map(|s| s.to_string());
                                AccountVbucksEntry {
                                    account_id: acc.account_id.clone(),
                                    display_name: acc.display_name.clone(),
                                    avatar_url: acc.avatar_url.clone(),
                                    total: vb.total,
                                    purchased: vb.purchased,
                                    bonus: vb.bonus,
                                    complimentary: vb.complimentary,
                                    giveaway: vb.giveaway,
                                    platform: vb.platform,
                                    sac_code,
                                    error: None,
                                }
                            } else {
                                AccountVbucksEntry {
                                    account_id: acc.account_id.clone(),
                                    display_name: acc.display_name.clone(),
                                    avatar_url: acc.avatar_url.clone(),
                                    total: 0,
                                    purchased: 0,
                                    bonus: 0,
                                    complimentary: 0,
                                    giveaway: 0,
                                    platform: "—".into(),
                                    sac_code: None,
                                    error: Some("Profil okunamadı".into()),
                                }
                            }
                        }
                        Err(e) => AccountVbucksEntry {
                            account_id: acc.account_id.clone(),
                            display_name: acc.display_name.clone(),
                            avatar_url: acc.avatar_url.clone(),
                            total: 0,
                            purchased: 0,
                            bonus: 0,
                            complimentary: 0,
                            giveaway: 0,
                            platform: "—".into(),
                            sac_code: None,
                            error: Some(e.to_string()),
                        },
                    }
                }
                Err(e) => AccountVbucksEntry {
                    account_id: acc.account_id.clone(),
                    display_name: acc.display_name.clone(),
                    avatar_url: acc.avatar_url.clone(),
                    total: 0,
                    purchased: 0,
                    bonus: 0,
                    complimentary: 0,
                    giveaway: 0,
                    platform: "—".into(),
                    sac_code: None,
                    error: Some(e.to_string()),
                },
            };
            (entry, acc)
        }
    });

    let results = join_all(futs).await;
    let mut entries = Vec::with_capacity(results.len());
    let mut updated_accounts = Vec::with_capacity(results.len());
    let mut total_vbucks = 0i64;

    for (entry, acc) in results {
        total_vbucks += entry.total;
        entries.push(entry);
        updated_accounts.push(acc);
    }

    (
        BulkVbucksSummary {
            total_vbucks,
            accounts: entries,
        },
        updated_accounts,
    )
}

// ── 5. Support-A-Creator (SAC) Change ────────────────────────────────────────

pub async fn set_creator_code(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    code: &str,
) -> Result<String> {
    let clean = code.trim();
    match mcp_post_with_retry(
        http,
        account,
        "SetAffiliateName",
        "common_core",
        json!({ "affiliateName": clean }),
    )
    .await
    {
        Ok(_) => Ok(clean.to_string()),
        Err(LauncherError::EpicApi { status, message }) => {
            if message.contains("affiliate.not_found") {
                return Err(LauncherError::EpicApi {
                    status,
                    message: format!("'{clean}' adlı içerik üreticisi kodu bulunamadı."),
                });
            }
            Err(LauncherError::EpicApi {
                status,
                message: format!("İçerik üreticisi kodu güncellenemedi: {message}"),
            })
        }
        Err(e) => Err(e),
    }
}

// ── 6. Epic / Fortnite Code Redemption ───────────────────────────────────────

pub async fn redeem_epic_code(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    raw_code: &str,
) -> Result<RedeemCodeResult> {
    let clean: String = raw_code
        .trim()
        .chars()
        .filter(|c| *c != '-' && *c != '_' && !c.is_whitespace())
        .collect();
    if clean.is_empty() {
        return Err(LauncherError::Auth("Lütfen geçerli bir kod girin.".into()));
    }

    let mut token = ensure_fresh_token_checked(http, account).await?;
    let url = format!(
        "{FULFILLMENT_SERVICE_HOST}/fulfillment/api/public/accounts/{}/codes/{clean}",
        account.account_id
    );

    let mut resp = http
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .json(&json!({}))
        .send()
        .await?;

    if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        resp = http
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({}))
            .send()
            .await?;
    }

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let err_body = resp.json::<Value>().await.unwrap_or(Value::Null);
        let err_code = err_body
            .get("errorCode")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let friendly = match err_code {
            "errors.com.epicgames.coderedemption.codeUse_already_used" => {
                "Girdiğiniz kod daha önceden kullanılmış.".to_string()
            }
            "errors.com.epicgames.coderedemption.code_not_found" => {
                "Girdiğiniz kod bulunamadı. Lütfen doğru yazdığınızdan emin olun.".to_string()
            }
            "errors.com.epicgames.coderedemption.multiple_redemptions_not_allowed" => {
                "Bu kod için hesap başına kullanım sınırını aştınız.".to_string()
            }
            "errors.com.epicgames.coderedemption.code_expired" => {
                "Girdiğiniz kodun kullanım süresi dolmuş.".to_string()
            }
            _ => err_body
                .get("errorMessage")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("Kod kullanılamadı ({err_code}).")),
        };
        return Err(LauncherError::EpicApi {
            status,
            message: friendly,
        });
    }

    let body: Value = resp.json().await.unwrap_or(Value::Null);
    let offer_id = body
        .get("offerId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let mut title = "Kod başarıyla kullanıldı!".to_string();
    let mut description = String::new();

    if let Some(ref oid) = offer_id {
        let cat_url = format!(
            "{CATALOG_SERVICE_HOST}/catalog/api/shared/bulk/offers?returnItemDetails=True&language=tr&country=TR&id={oid}"
        );
        if let Ok(cat_resp) = http
            .get(&cat_url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
        {
            if cat_resp.status().is_success() {
                if let Ok(cat_json) = cat_resp.json::<Value>().await {
                    if let Some(item_data) = cat_json.get(oid) {
                        if let Some(t) = item_data.get("title").and_then(|v| v.as_str()) {
                            title = t.to_string();
                        }
                        if let Some(d) = item_data.get("description").and_then(|v| v.as_str()) {
                            description = d.to_string();
                        }
                    }
                }
            }
        }
    }

    Ok(RedeemCodeResult {
        code: clean,
        offer_id,
        title,
        description,
    })
}

// ── 7. Ban Status Check ──────────────────────────────────────────────────────

pub async fn check_ban_status(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<BanStatusInfo> {
    let cc_json = mcp_post_with_retry(http, account, "QueryProfile", "common_core", json!({})).await?;
    let profile = extract_profile(&cc_json).ok_or_else(|| LauncherError::EpicApi {
        status: 500,
        message: "Yasaklama durumu profili okunamadı.".into(),
    })?;
    Ok(parse_ban_status(profile))
}

// ── 8. Save the World (STW) Profile ──────────────────────────────────────────

pub async fn fetch_stw_profile(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<StwProfile> {
    let campaign_json =
        mcp_post_with_retry(http, account, "QueryProfile", "campaign", json!({})).await?;
    let profile = extract_profile(&campaign_json).ok_or_else(|| LauncherError::EpicApi {
        status: 500,
        message: "Dünyayı Kurtar profili alınamadı.".into(),
    })?;

    let stats = profile.pointer("/stats/attributes");
    let items = profile.get("items").and_then(|v| v.as_object());

    let mut q_fort = 0i64;
    let mut q_off = 0i64;
    let mut q_res = 0i64;
    let mut q_tech = 0i64;
    let mut research_points = 0i64;
    let mut armory_count = 0i64;
    let mut has_campaign_token = false;
    let mut has_founder_mtx = false;

    let mut gnome = 0i64;
    let mut survivors = 0i64;
    let mut chests = 0i64;
    let mut structures = 0i64;
    let mut mist = 0i64;
    let mut zones = 0i64;
    let mut pwo = 0i64;

    let mut owned_founder_quests: HashSet<String> = HashSet::new();

    if let Some(map) = items {
        for it in map.values() {
            let tid = it.get("templateId").and_then(|v| v.as_str()).unwrap_or("");
            let qty = it.get("quantity").and_then(|v| v.as_i64()).unwrap_or(0);
            let attrs = it.get("attributes");

            match tid {
                "Stat:fortitude" => q_fort = qty,
                "Stat:offense" => q_off = qty,
                "Stat:resistance" => q_res = qty,
                "Stat:technology" => q_tech = qty,
                "Token:collectionresource_nodegatetoken01" => research_points = qty,
                "Token:campaignaccess" => has_campaign_token = true,
                "Token:receivemtxcurrency" => has_founder_mtx = true,
                "Quest:achievement_destroygnomes" => {
                    gnome = attrs
                        .and_then(|a| a.get("completion_destroy_gnome"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                "Quest:achievement_savesurvivors" => {
                    survivors = attrs
                        .and_then(|a| a.get("completion_questcollect_survivoritemdata"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                "Quest:achievement_loottreasurechests" => {
                    chests = attrs
                        .and_then(|a| a.get("completion_interact_treasurechest"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                "Quest:achievement_buildstructures" => {
                    structures = attrs
                        .and_then(|a| a.get("completion_build_any_structure"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                "Quest:achievement_killmistmonsters" => {
                    mist = attrs
                        .and_then(|a| a.get("completion_kill_husk_smasher"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                "Quest:achievement_explorezones" => {
                    zones = attrs
                        .and_then(|a| a.get("completion_complete_exploration_1"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                "Quest:achievement_playwithothers" => {
                    pwo = attrs
                        .and_then(|a| a.get("completion_quick_complete"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                _ => {}
            }

            if tid.starts_with("Quest:foundersquest_") {
                owned_founder_quests.insert(tid.to_string());
            }

            let lower = tid.to_ascii_lowercase();
            if lower.contains("schematic:")
                || lower.contains("hero:")
                || lower.contains("worker:")
                || lower.contains("defender:")
            {
                armory_count += 1;
            }
        }
    }

    let res_levels = stats.and_then(|s| s.get("research_levels"));
    let r_f = res_levels
        .and_then(|r| r.get("fortitude"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let r_o = res_levels
        .and_then(|r| r.get("offense"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let r_r = res_levels
        .and_then(|r| r.get("resistance"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let r_t = res_levels
        .and_then(|r| r.get("technology"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);

    let commander_level = stats
        .and_then(|s| s.get("level"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let days_logged = stats
        .and_then(|s| s.pointer("/daily_rewards/totalDaysLoggedIn"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let collection_book_level = stats
        .and_then(|s| s.pointer("/collection_book/maxBookXpLevelAchieved"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let zones_completed = stats
        .and_then(|s| s.get("gameplay_stats"))
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter().find_map(|entry| {
                if entry.get("statName").and_then(|n| n.as_str()) == Some("zonescompleted") {
                    entry.get("statValue").and_then(|v| v.as_i64())
                } else {
                    None
                }
            })
        })
        .unwrap_or(0);

    let founder_defs = [
        ("0_1", "Standart Kurucu Paketi"),
        ("1_2", "Deluxe Kurucu Paketi"),
        ("2_3", "Süper Deluxe Kurucu Paketi"),
        ("3_4", "Sınırlı Kurucu Paketi"),
        ("4_5", "Ultimate Kurucu Paketi"),
    ];
    let founder_editions: Vec<StwFounderEdition> = founder_defs
        .into_iter()
        .map(|(code, label)| {
            let tid = format!("Quest:foundersquest_getrewards_{code}");
            StwFounderEdition {
                id: code.to_string(),
                name: label.to_string(),
                owned: owned_founder_quests.contains(&tid),
            }
        })
        .collect();

    let is_founder = has_founder_mtx || !owned_founder_quests.is_empty();
    let has_homebase = profile
        .pointer("/stats/attributes/node_costs/homebase_node_default_page/Token:homebasepoints")
        .and_then(|v| v.as_i64())
        .is_some();
    let has_access =
        has_campaign_token || is_founder || has_homebase || days_logged > 0 || zones_completed > 0;
    let power = if has_access {
        let theater0_prof = if let Ok(tok) = ensure_eg1_token(http, account, false).await {
            crate::epic::stw::fetch_theater0_profile_opt(http, &tok, &account.account_id).await
        } else {
            None
        };
        let cached_bp = if theater0_prof.is_none() {
            crate::epic::stw::get_cached_theater0_top_pls(&account.account_id)
        } else {
            None
        };
        Some(crate::epic::stw::calculate_stw_power_level(
            profile,
            theater0_prof.as_ref(),
            cached_bp.as_deref(),
        ))
    } else {
        None
    };

    let banner_challenges = vec![
        StwBannerChallenge {
            id: "gnomes".into(),
            name: "Cicili Cüceli!".into(),
            current: gnome,
            target: 100,
        },
        StwBannerChallenge {
            id: "survivors".into(),
            name: "Koruyucu Melek".into(),
            current: survivors,
            target: 10_000,
        },
        StwBannerChallenge {
            id: "chests".into(),
            name: "Hazine Avcısı".into(),
            current: chests,
            target: 300,
        },
        StwBannerChallenge {
            id: "structures".into(),
            name: "İnşa Ustası".into(),
            current: structures,
            target: 500_000,
        },
        StwBannerChallenge {
            id: "mist".into(),
            name: "Tarifsiz Korkunçluklar".into(),
            current: mist,
            target: 20_000,
        },
        StwBannerChallenge {
            id: "zones".into(),
            name: "Dünya Kâşifi".into(),
            current: zones,
            target: 1_500,
        },
        StwBannerChallenge {
            id: "pwo".into(),
            name: "Başkalarıyla Oyna".into(),
            current: pwo,
            target: 1_000,
        },
    ];

    Ok(StwProfile {
        account_id: account.account_id.clone(),
        display_name: account.display_name.clone(),
        has_access,
        is_founder,
        commander_level,
        power: power.clone(),
        days_logged,
        collection_book_level,
        zones_completed,
        armory_count,
        research_points,
        fort_fortitude: power
            .as_ref()
            .map(|p| p.fort_fortitude)
            .unwrap_or_else(|| q_fort + (r_f as f64 * 4.1) as i64),
        fort_offense: power
            .as_ref()
            .map(|p| p.fort_offense)
            .unwrap_or_else(|| q_off + (r_o as f64 * 4.1) as i64),
        fort_resistance: power
            .as_ref()
            .map(|p| p.fort_resistance)
            .unwrap_or_else(|| q_res + (r_r as f64 * 4.1) as i64),
        fort_technology: power
            .as_ref()
            .map(|p| p.fort_technology)
            .unwrap_or_else(|| q_tech + (r_t as f64 * 4.1) as i64),
        research_fortitude: r_f,
        research_offense: r_o,
        research_resistance: r_r,
        research_technology: r_t,
        created_at: profile
            .get("created")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        updated_at: profile
            .get("updated")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        revisions: profile.get("rvn").and_then(|v| v.as_i64()).unwrap_or(0),
        banner_challenges,
        founder_editions,
    })
}

// ── 9. Friends Management ────────────────────────────────────────────────────

pub async fn fetch_friends_summary(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<FriendsSummary> {
    let mut token = ensure_fresh_token_checked(http, account).await?;
    let url = format!(
        "{FRIENDS_SERVICE_HOST}/friends/api/v1/{}/summary",
        account.account_id
    );

    let mut resp = http
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await?;

    if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        resp = http
            .get(&url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await?;
    }

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Arkadaş listesi alınamadı: {text}"),
        });
    }

    let data: Value = resp.json().await?;
    let empty_arr = Vec::new();
    let raw_friends = data
        .get("friends")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty_arr);
    let raw_incoming = data
        .get("incoming")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty_arr);
    let raw_outgoing = data
        .get("outgoing")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty_arr);
    let blocklist_count = data
        .get("blocklist")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);

    let mut all_ids = Vec::with_capacity(raw_friends.len() + raw_incoming.len() + raw_outgoing.len());
    for list in [raw_friends, raw_incoming, raw_outgoing] {
        for item in list {
            if let Some(id) = item.get("accountId").and_then(|v| v.as_str()) {
                all_ids.push(id.to_string());
            }
        }
    }

    let (names, avatars) = tokio::join!(
        bulk_fetch_display_names(http, &token, &all_ids),
        bulk_fetch_avatar_urls(http, &token, &all_ids)
    );

    let map_entries = |list: &[Value], status: &str| -> Vec<FriendEntry> {
        let mut out: Vec<FriendEntry> = list
            .iter()
            .filter_map(|item| {
                let id = item.get("accountId").and_then(|v| v.as_str())?.to_string();
                let display_name = names.get(&id).cloned().unwrap_or_else(|| id.clone());
                let alias = item
                    .get("alias")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let note = item
                    .get("note")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let created_at = item
                    .get("created")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let favorite = item
                    .get("favorite")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let avatar_url = avatars.get(&id).cloned();
                Some(FriendEntry {
                    account_id: id,
                    display_name,
                    alias,
                    note,
                    created_at,
                    favorite,
                    avatar_url,
                    status: status.to_string(),
                })
            })
            .collect();
        out.sort_by(|a, b| {
            b.favorite
                .cmp(&a.favorite)
                .then_with(|| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()))
        });
        out
    };

    Ok(FriendsSummary {
        account_id: account.account_id.clone(),
        display_name: account.display_name.clone(),
        friends: map_entries(raw_friends, "friend"),
        incoming: map_entries(raw_incoming, "incoming"),
        outgoing: map_entries(raw_outgoing, "outgoing"),
        blocklist_count,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpicUserSearchResult {
    pub account_id: String,
    pub display_name: String,
    pub match_type: String,
    pub platform: String,
    pub epic_mutual: bool,
    pub avatar_url: Option<String>,
}

/// Live prefix/exact search against Epic's official User Search Service (`user-search-service-prod`).
/// Falls back to direct `displayName` lookup if prefix search returns no results.
pub async fn search_epic_users(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    prefix: &str,
) -> Result<Vec<EpicUserSearchResult>> {
    let clean = prefix.trim();
    if clean.len() < 2 {
        return Ok(Vec::new());
    }

    let mut token = ensure_fresh_token_checked(http, account).await?;
    let encoded: String = url::form_urlencoded::byte_serialize(clean.as_bytes()).collect();
    let url = format!(
        "{USER_SEARCH_SERVICE_HOST}/api/v1/search/{}?prefix={encoded}&platform=epic",
        account.account_id
    );

    let mut resp = http
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .timeout(Duration::from_secs(8))
        .send()
        .await?;

    if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        resp = http
            .get(&url)
            .header("Authorization", format!("Bearer {token}"))
            .timeout(Duration::from_secs(8))
            .send()
            .await?;
    }

    // Some client tokens may get 403 on user-search-service; seamlessly try launcher token if so.
    if resp.status().as_u16() == 403 {
        if let Ok(launcher_tok) = crate::epic::auth::ensure_launcher_token(http, account, false).await {
            if let Ok(r2) = http
                .get(&url)
                .header("Authorization", format!("Bearer {launcher_tok}"))
                .timeout(Duration::from_secs(8))
                .send()
                .await
            {
                if r2.status().is_success() {
                    resp = r2;
                }
            }
        }
    }

    let mut raw_entries: Vec<(String, String, String, String, bool)> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();

    if resp.status().is_success() {
        if let Ok(arr) = resp.json::<Vec<Value>>().await {
            for item in arr.into_iter().take(12) {
                let Some(aid) = item.get("accountId").and_then(|v| v.as_str()) else {
                    continue;
                };
                if aid.is_empty() || aid == account.account_id || !seen_ids.insert(aid.to_string()) {
                    continue;
                }
                let matches_arr = item.get("matches").and_then(|v| v.as_array());
                let (display_name, platform) = matches_arr
                    .and_then(|arr| {
                        arr.iter()
                            .find(|m| m.get("platform").and_then(|p| p.as_str()) == Some("epic"))
                            .or_else(|| arr.first())
                    })
                    .map(|m| {
                        let v = m
                            .get("value")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        let p = m
                            .get("platform")
                            .and_then(|x| x.as_str())
                            .unwrap_or("epic")
                            .to_string();
                        (v, p)
                    })
                    .unwrap_or_else(|| (String::new(), "epic".to_string()));

                if display_name.is_empty() {
                    continue;
                }
                let match_type = item
                    .get("matchType")
                    .and_then(|v| v.as_str())
                    .unwrap_or("prefix")
                    .to_ascii_lowercase();
                let epic_mutual = item
                    .get("epicMutual")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                raw_entries.push((aid.to_string(), display_name, match_type, platform, epic_mutual));
            }
        }
    }

    // Fallback: direct exact displayName lookup if user-search returned empty (e.g. exact special-char name)
    if raw_entries.is_empty() {
        let exact_url = format!(
            "{ACCOUNT_SERVICE_HOST}/account/api/public/account/displayName/{encoded}"
        );
        if let Ok(er) = http
            .get(&exact_url)
            .header("Authorization", format!("Bearer {token}"))
            .timeout(Duration::from_secs(6))
            .send()
            .await
        {
            if er.status().is_success() {
                if let Ok(info) = er.json::<Value>().await {
                    if let Some(aid) = info.get("id").and_then(|v| v.as_str()) {
                        if aid != account.account_id {
                            let dn = info
                                .get("displayName")
                                .and_then(|v| v.as_str())
                                .unwrap_or(clean)
                                .to_string();
                            raw_entries.push((
                                aid.to_string(),
                                dn,
                                "exact".to_string(),
                                "epic".to_string(),
                                false,
                            ));
                        }
                    }
                }
            }
        }
    }

    if raw_entries.is_empty() {
        return Ok(Vec::new());
    }

    // Resolve Fortnite skin avatars in a single bulk call (<=100 IDs, ~150ms)
    let ids: Vec<String> = raw_entries.iter().map(|e| e.0.clone()).collect();
    let avatars = bulk_fetch_avatar_urls(http, &token, &ids).await;

    let mut results: Vec<EpicUserSearchResult> = raw_entries
        .into_iter()
        .map(|(aid, dn, mt, plat, mutual)| {
            let avatar_url = avatars.get(&aid).cloned();
            EpicUserSearchResult {
                account_id: aid,
                display_name: dn,
                match_type: mt,
                platform: plat,
                epic_mutual: mutual,
                avatar_url,
            }
        })
        .collect();

    // Sort: exact matches first, then mutual friends, then shorter/alphabetical display names
    results.sort_by(|a, b| {
        let a_exact = a.match_type == "exact";
        let b_exact = b.match_type == "exact";
        b_exact
            .cmp(&a_exact)
            .then_with(|| b.epic_mutual.cmp(&a.epic_mutual))
            .then_with(|| a.display_name.len().cmp(&b.display_name.len()))
            .then_with(|| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()))
    });

    Ok(results)
}

pub async fn add_friend_by_name_or_id(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    query: &str,
) -> Result<String> {
    let clean = query.trim();
    if clean.is_empty() {
        return Err(LauncherError::Auth("Lütfen bir Epic kullanıcı adı girin.".into()));
    }

    let mut token = ensure_fresh_token_checked(http, account).await?;

    // Check if input is already a 32-hex Epic account ID (e.g. when accepting incoming request)
    let is_account_id = clean.len() == 32 && clean.chars().all(|c| c.is_ascii_hexdigit());
    let (target_id, target_name) = if is_account_id {
        (clean.to_string(), clean.to_string())
    } else {
        let encoded = url::form_urlencoded::byte_serialize(clean.as_bytes()).collect::<String>();
        let lookup_url = format!(
            "{ACCOUNT_SERVICE_HOST}/account/api/public/account/displayName/{encoded}"
        );
        let mut lresp = http
            .get(&lookup_url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await?;

        if lresp.status().as_u16() == 401 {
            token = ensure_eg1_token(http, account, true).await?;
            lresp = http
                .get(&lookup_url)
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await?;
        }

        if !lresp.status().is_success() {
            return Err(LauncherError::EpicApi {
                status: lresp.status().as_u16(),
                message: format!("'{clean}' adlı Epic kullanıcısı bulunamadı."),
            });
        }
        let info: Value = lresp.json().await?;
        let tid = info
            .get("id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| LauncherError::AccountNotFound(clean.to_string()))?
            .to_string();
        let dn = info
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(clean)
            .to_string();
        (tid, dn)
    };

    if target_id == account.account_id {
        return Err(LauncherError::Auth(
            "Kendinizi arkadaş olarak ekleyemezsiniz.".into(),
        ));
    }

    let add_url = format!(
        "{FRIENDS_SERVICE_HOST}/friends/api/v1/{}/friends/{target_id}",
        account.account_id
    );
    let resp = http
        .post(&add_url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await?;

    if resp.status().is_success() {
        return Ok(target_name);
    }

    let status = resp.status().as_u16();
    let err_json = resp.json::<Value>().await.unwrap_or(Value::Null);
    let err_code = err_json
        .get("errorCode")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let friendly = match err_code {
        "errors.com.epicgames.friends.duplicate_friendship" => {
            format!("{target_name} zaten arkadaş listenizde.")
        }
        "errors.com.epicgames.friends.friend_request_already_sent" => {
            format!("{target_name} kişisine zaten istek gönderilmiş.")
        }
        "errors.com.epicgames.friends.invitee_friendships_limit_exceeded" => {
            format!("{target_name} adlı kişinin arkadaş listesi dolu.")
        }
        "errors.com.epicgames.friends.inviter_friendships_limit_exceeded" => {
            "Arkadaş listeniz dolu.".to_string()
        }
        "errors.com.epicgames.friends.incoming_friendships_disabled" => {
            format!("{target_name} arkadaşlık isteklerini kapatmış.")
        }
        _ => err_json
            .get("errorMessage")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("Arkadaş eklenemedi ({err_code}).")),
    };
    Err(LauncherError::EpicApi {
        status,
        message: friendly,
    })
}

pub async fn remove_friend(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    target_account_id: &str,
) -> Result<()> {
    let mut token = ensure_fresh_token_checked(http, account).await?;
    let url = format!(
        "{FRIENDS_SERVICE_HOST}/friends/api/v1/{}/friends/{target_account_id}",
        account.account_id
    );

    let mut resp = http
        .delete(&url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await?;

    if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        resp = http
            .delete(&url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await?;
    }

    if resp.status().is_success() {
        return Ok(());
    }
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    Err(LauncherError::EpicApi {
        status,
        message: format!("Arkadaş silinemedi: {text}"),
    })
}

pub async fn update_friend_meta(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    target_account_id: &str,
    alias: Option<String>,
    note: Option<String>,
) -> Result<()> {
    let token = ensure_fresh_token_checked(http, account).await?;

    if let Some(a) = alias {
        let trimmed = a.trim();
        let url = format!(
            "{FRIENDS_SERVICE_HOST}/friends/api/v1/{}/friends/{target_account_id}/alias",
            account.account_id
        );
        let resp = if trimmed.is_empty() {
            http.delete(&url)
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await?
        } else {
            http.put(&url)
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "text/plain")
                .body(trimmed.to_string())
                .send()
                .await?
        };
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(LauncherError::EpicApi {
                status,
                message: format!("Takma ad kaydedilemedi: {text}"),
            });
        }
    }

    if let Some(n) = note {
        let trimmed = n.trim();
        let url = format!(
            "{FRIENDS_SERVICE_HOST}/friends/api/v1/{}/friends/{target_account_id}/note",
            account.account_id
        );
        let resp = if trimmed.is_empty() {
            http.delete(&url)
                .header("Authorization", format!("Bearer {token}"))
                .send()
                .await?
        } else {
            http.put(&url)
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "text/plain")
                .body(trimmed.to_string())
                .send()
                .await?
        };
        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(LauncherError::EpicApi {
                status,
                message: format!("Not kaydedilemedi: {text}"),
            });
        }
    }

    Ok(())
}

// ── Unit Tests ───────────────────────────────────────────────────────────────

/// Active-season Fortnite Ranked (Habanero) division progress for a single playlist track.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RankedTrackInfo {
    pub ranking_type: String,
    pub mode_group: String,
    pub mode_label: String,
    pub division: i64,
    pub division_name: String,
    pub progress_pct: u32,
    pub leaderboard_rank: Option<i64>,
    pub last_updated: String,
}

impl RankedTrackInfo {
    pub fn format_badge(&self) -> String {
        self.format_badge_lang(false)
    }

    pub fn format_badge_lang(&self, english: bool) -> String {
        let div_name = if english {
            fortnite_division_name_en(self.division)
        } else {
            fortnite_division_name(self.division)
        };
        let rank_str = if self.division >= 17 {
            if let Some(pos) = self.leaderboard_rank.filter(|&r| r > 0) {
                format!("{div_name} #{pos}")
            } else {
                div_name.to_string()
            }
        } else if english {
            format!("{div_name} ({}%)", self.progress_pct)
        } else {
            format!("{div_name} (%{})", self.progress_pct)
        };
        if self.mode_group == "ranked-br" {
            rank_str
        } else {
            let mode_str = if english {
                match self.mode_group.as_str() {
                    "ranked-zb" => "Zero Build",
                    "reload" if self.ranking_type.to_ascii_lowercase().contains("nobuild") => {
                        "Reload ZB"
                    }
                    "reload" => "Reload",
                    "og" if self.ranking_type.to_ascii_lowercase().contains("nobuild") => "OG ZB",
                    "og" => "OG",
                    "ballistic" => "Ballistic",
                    "racing" => "Racing",
                    _ => "Ranked",
                }
            } else {
                self.mode_label.as_str()
            };
            format!("{mode_str} • {rank_str}")
        }
    }
}

/// Live Fortnite account snapshot used by Discord Rich Presence and its Settings live preview.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscordFortniteSnapshot {
    pub account_id: String,
    pub display_name: String,
    pub season_level: i64,
    pub account_level: i64,
    pub crown_wins: i64,
    pub season_wins: i64,
    pub total_wins: i64,
    pub vbucks: i64,
    pub skin_name: Option<String>,
    pub skin_icon_url: Option<String>,
    pub ranked_tracks: Vec<RankedTrackInfo>,
    pub updated_at: String,
}

pub fn fortnite_division_name(division: i64) -> &'static str {
    match division {
        0 => "Bronz I",
        1 => "Bronz II",
        2 => "Bronz III",
        3 => "Gümüş I",
        4 => "Gümüş II",
        5 => "Gümüş III",
        6 => "Altın I",
        7 => "Altın II",
        8 => "Altın III",
        9 => "Platin I",
        10 => "Platin II",
        11 => "Platin III",
        12 => "Elmas I",
        13 => "Elmas II",
        14 => "Elmas III",
        15 => "Seçkin",
        16 => "Şampiyon",
        d if d >= 17 => "Unreal",
        _ => "Derecesiz",
    }
}

pub fn fortnite_division_name_en(division: i64) -> &'static str {
    match division {
        0 => "Bronze I",
        1 => "Bronze II",
        2 => "Bronze III",
        3 => "Silver I",
        4 => "Silver II",
        5 => "Silver III",
        6 => "Gold I",
        7 => "Gold II",
        8 => "Gold III",
        9 => "Platinum I",
        10 => "Platinum II",
        11 => "Platinum III",
        12 => "Diamond I",
        13 => "Diamond II",
        14 => "Diamond III",
        15 => "Elite",
        16 => "Champion",
        d if d >= 17 => "Unreal",
        _ => "Unranked",
    }
}

fn classify_ranking_type(ranking_type: &str) -> (&'static str, &'static str) {
    let lower = ranking_type.to_ascii_lowercase();
    if lower == "ranked-br" {
        ("ranked-br", "BR")
    } else if lower == "ranked-zb" {
        ("ranked-zb", "Sıfır İnşa")
    } else if lower.contains("blastberry") && lower.contains("nobuild") {
        ("reload", "Reload ZB")
    } else if lower.contains("blastberry") || lower.contains("reload") {
        ("reload", "Reload")
    } else if lower.contains("figment") && lower.contains("nobuild") {
        ("og", "OG ZB")
    } else if lower.contains("figment") || lower.contains("ranked-og") {
        ("og", "OG")
    } else if lower.contains("feral") || lower.contains("ballistic") {
        ("ballistic", "Ballistic")
    } else if lower.contains("delmar") || lower.contains("racing") {
        ("racing", "Racing")
    } else {
        ("other", "Dereceli")
    }
}

/// Parses active-season Fortnite Habanero ranked track progress entries.
pub fn parse_habanero_ranked_tracks(
    progress_val: &Value,
    active_tracks_val: Option<&Value>,
    now_utc: chrono::DateTime<chrono::Utc>,
) -> Vec<RankedTrackInfo> {
    let mut active_guids: HashSet<String> = HashSet::new();
    if let Some(arr) = active_tracks_val.and_then(|v| v.as_array()) {
        for track in arr {
            let guid = track
                .get("trackguid")
                .or_else(|| track.get("trackGuid"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if guid.is_empty() {
                continue;
            }
            let begin_ok = track
                .get("beginTime")
                .and_then(|v| v.as_str())
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&chrono::Utc) <= now_utc)
                .unwrap_or(true);
            let end_ok = track
                .get("endTime")
                .and_then(|v| v.as_str())
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&chrono::Utc) >= now_utc)
                .unwrap_or(true);
            if begin_ok && end_ok {
                active_guids.insert(guid.to_ascii_lowercase());
            }
        }
    }

    let Some(entries) = progress_val.as_array() else {
        return Vec::new();
    };

    let cutoff = now_utc - chrono::Duration::days(120);
    let mut best_by_type: HashMap<String, RankedTrackInfo> = HashMap::new();

    for entry in entries {
        let ranking_type = entry
            .get("rankingType")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if ranking_type.is_empty() {
            continue;
        }
        let last_updated = entry
            .get("lastUpdated")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if last_updated.is_empty() || last_updated.starts_with("1970-01-01") {
            continue;
        }
        let division = entry
            .get("currentDivision")
            .and_then(|v| v.as_i64())
            .unwrap_or(-1);
        if division < 0 {
            continue;
        }

        let guid = entry
            .get("trackguid")
            .or_else(|| entry.get("trackGuid"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();

        if !active_guids.is_empty() {
            if !active_guids.contains(&guid) {
                continue;
            }
        } else if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(last_updated) {
            if dt.with_timezone(&chrono::Utc) < cutoff {
                continue;
            }
        }

        let raw_prog = entry
            .get("promotionProgress")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let pct_f = if raw_prog <= 1.0 {
            raw_prog * 100.0
        } else {
            raw_prog
        };
        let progress_pct = pct_f.clamp(0.0, 100.0).round() as u32;
        let leaderboard_rank = entry
            .get("currentPlayerRanking")
            .and_then(|v| v.as_i64())
            .filter(|&r| r > 0);

        let (mode_group, mode_label) = classify_ranking_type(ranking_type);
        let candidate = RankedTrackInfo {
            ranking_type: ranking_type.to_string(),
            mode_group: mode_group.to_string(),
            mode_label: mode_label.to_string(),
            division,
            division_name: fortnite_division_name(division).to_string(),
            progress_pct,
            leaderboard_rank,
            last_updated: last_updated.to_string(),
        };

        let key = ranking_type.to_ascii_lowercase();
        let replace = match best_by_type.get(&key) {
            None => true,
            Some(prev) => candidate.last_updated > prev.last_updated,
        };
        if replace {
            best_by_type.insert(key, candidate);
        }
    }

    let mut tracks: Vec<RankedTrackInfo> = best_by_type.into_values().collect();
    tracks.sort_by(|a, b| {
        b.division
            .cmp(&a.division)
            .then_with(|| b.progress_pct.cmp(&a.progress_pct))
            .then_with(|| a.ranking_type.cmp(&b.ranking_type))
    });
    tracks
}

/// Fetches a lightweight live Fortnite stats & Ranked (Habanero) snapshot for Discord Rich Presence.
pub async fn fetch_discord_fortnite_snapshot(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<DiscordFortniteSnapshot> {
    let mut token = ensure_fresh_token_checked(http, account).await?;
    let account_id = account.account_id.clone();

    let (athena_res, cc_res) = tokio::join!(
        mcp_query_profile_raw(http, &token, &account_id, "athena"),
        mcp_query_profile_raw(http, &token, &account_id, "common_core"),
    );

    let (athena_json, cc_json) = match (athena_res, cc_res) {
        (Ok(a), Ok(c)) => (a, c),
        (Err(LauncherError::EpicApi { status: 401, .. }), _)
        | (_, Err(LauncherError::EpicApi { status: 401, .. })) => {
            token = ensure_eg1_token(http, account, true).await?;
            let (a, c) = tokio::join!(
                mcp_query_profile_raw(http, &token, &account_id, "athena"),
                mcp_query_profile_raw(http, &token, &account_id, "common_core"),
            );
            (a?, c?)
        }
        (Err(e), _) | (_, Err(e)) => return Err(e),
    };

    // Fetch Habanero Ranked track progress & active tracks metadata in parallel (best-effort)
    let progress_url = format!(
        "{HABANERO_SERVICE_HOST}/api/v1/games/fortnite/trackprogress/{account_id}"
    );
    let tracks_url = format!("{HABANERO_SERVICE_HOST}/api/v1/games/fortnite/tracks/query");
    let (prog_resp, tracks_resp) = tokio::join!(
        http.get(&progress_url)
            .bearer_auth(&token)
            .header("User-Agent", USER_AGENT)
            .timeout(std::time::Duration::from_secs(8))
            .send(),
        http.get(&tracks_url)
            .bearer_auth(&token)
            .header("User-Agent", USER_AGENT)
            .timeout(std::time::Duration::from_secs(8))
            .send(),
    );

    let prog_val = match prog_resp {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
        _ => None,
    };
    let tracks_val = match tracks_resp {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
        _ => None,
    };

    let athena_profile = extract_profile(&athena_json);
    let cc_profile = extract_profile(&cc_json);

    let a_attrs = athena_profile.and_then(|p| p.pointer("/stats/attributes"));
    let account_level = a_attrs
        .and_then(|a| a.get("accountLevel"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let season_level = a_attrs
        .and_then(|a| a.get("level"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let mut total_wins: i64 = 0;
    if let Some(arr) = a_attrs
        .and_then(|a| a.get("past_seasons"))
        .and_then(|v| v.as_array())
    {
        for s in arr {
            total_wins += s.get("numWins").and_then(|v| v.as_i64()).unwrap_or(0);
        }
    }
    let season_wins = a_attrs
        .and_then(|a| a.pointer("/season/numWins"))
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    total_wins += season_wins;

    let mut crown_wins: i64 = 0;
    if let Some(items) = athena_profile
        .and_then(|p| p.get("items"))
        .and_then(|v| v.as_object())
    {
        for item in items.values() {
            if item.get("templateId").and_then(|v| v.as_str())
                == Some("VictoryCrown:defaultvictorycrown")
            {
                if let Some(vc) = item.pointer("/attributes/victory_crown_account_data") {
                    crown_wins = vc
                        .get("total_royal_royales_achieved_count")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                }
                break;
            }
        }
    }

    let vbucks = cc_profile
        .map(|p| parse_vbucks_from_common_core(p).total)
        .unwrap_or(0);

    let ranked_tracks = prog_val
        .as_ref()
        .map(|pv| parse_habanero_ranked_tracks(pv, tracks_val.as_ref(), chrono::Utc::now()))
        .unwrap_or_default();

    Ok(DiscordFortniteSnapshot {
        account_id,
        display_name: account.display_name.clone(),
        season_level,
        account_level,
        crown_wins,
        season_wins,
        total_wins,
        vbucks,
        skin_name: account.skin_name.clone(),
        skin_icon_url: account.avatar_url.clone(),
        ranked_tracks,
        updated_at: chrono::Utc::now().to_rfc3339(),
    })
}

// ── Live Match Info (nexusbot.py `maç-bilgileri`) ───────────────────────────

const DEFAULT_STW_MATCH_IMAGE: &str =
    "https://cdn2.unrealengine.com/en-stw-fortnitemares-discoverplaylist-tiles-br-1920x1080-1920x1080-a9ab69fcd52f.jpg";
const DEFAULT_CREATIVE_MATCH_IMAGE: &str =
    "https://cdn2.unrealengine.com/fneco-28-00-creative-discovertiles-keyart-1920x1080-1920x1080-51c98fe78d7a.jpg?resize=1&w=1920";

fn format_region_display(region: Option<&str>, subregion: Option<&str>) -> Option<String> {
    let reg = region.map(|s| s.trim()).filter(|s| !s.is_empty());
    let sub = subregion.map(|s| s.trim()).filter(|s| !s.is_empty());
    let reg_code = reg?;
    let label = match reg_code.to_ascii_uppercase().as_str() {
        "EU" => "Avrupa",
        "NAE" => "K. Amerika Doğu",
        "NAW" => "K. Amerika Batı",
        "NAC" => "K. Amerika Merkez",
        "ME" => "Orta Doğu",
        "ASIA" => "Asya",
        "BR" => "Brezilya",
        "OCE" => "Okyanusya",
        _ => "",
    };
    match (label.is_empty(), sub) {
        (false, Some(s)) => Some(format!("{label} ({reg_code} · {s})")),
        (false, None) => Some(format!("{label} ({reg_code})")),
        (true, Some(s)) => Some(format!("{reg_code} ({s})")),
        (true, None) => Some(reg_code.to_string()),
    }
}

fn pick_lang_str(alt_val: Option<&Value>, fallback_val: Option<&Value>) -> Option<String> {
    if let Some(obj) = alt_val.and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if k.eq_ignore_ascii_case("tr") || k.eq_ignore_ascii_case("tr-tr") {
                if let Some(s) = v.as_str().map(|s| s.trim()).filter(|s| !s.is_empty()) {
                    return Some(s.to_string());
                }
            }
        }
        if let Some(s) = obj
            .get("en")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    fallback_val
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn pick_link_image_url(meta: &Value) -> Option<String> {
    if let Some(alt_imgs) = meta.get("alt_image_urls").and_then(|v| v.as_object()) {
        for (k, v) in alt_imgs {
            if k.eq_ignore_ascii_case("tr") || k.eq_ignore_ascii_case("tr-tr") {
                if let Some(u) = v
                    .get("url")
                    .and_then(|x| x.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    return Some(u.to_string());
                }
            }
        }
        if let Some(u) = alt_imgs
            .get("en")
            .and_then(|v| v.get("url"))
            .and_then(|x| x.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            return Some(u.to_string());
        }
    }
    if let Some(u) = meta
        .get("image_url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return Some(u.to_string());
    }
    meta.pointer("/image_urls/url")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn parse_related_playlist_details(data: &Value, playlist_id_lower: &str) -> Option<PlaylistLinkMeta> {
    if playlist_id_lower == "campaign" {
        let meta = data.pointer("/links/campaign/metadata")?;
        let title = pick_lang_str(meta.get("alt_title"), meta.get("title"))
            .unwrap_or_else(|| "Dünyayı Kurtar".into());
        let tagline = pick_lang_str(meta.get("alt_tagline"), meta.get("tagline")).unwrap_or_else(
            || {
                "Canavar sürüsünü geri püskürtmek için savaş ve yıkılabilir geniş bir dünyayı keşfet."
                    .into()
            },
        );
        let image_url =
            pick_link_image_url(meta).or_else(|| Some(DEFAULT_STW_MATCH_IMAGE.to_string()));
        return Some(PlaylistLinkMeta {
            title: Some(title),
            sub_title: None,
            tagline: Some(tagline),
            image_url,
            creator_name: None,
        });
    }

    let parent_links = data.get("parentLinks").and_then(|v| v.as_array())?;
    let mut found_parent: Option<&Value> = None;
    let mut found_link_key: Option<String> = None;

    'outer: for parent in parent_links {
        let Some(pmeta) = parent.get("metadata") else {
            continue;
        };
        if let Some(rotations) = pmeta.get("rotation").and_then(|v| v.as_array()) {
            for rot in rotations {
                if let Some(codes) = rot.get("sub_link_codes").and_then(|v| v.as_object()) {
                    for (k, v) in codes {
                        if v.as_str()
                            .map(|s| s.eq_ignore_ascii_case(playlist_id_lower))
                            .unwrap_or(false)
                        {
                            found_parent = Some(parent);
                            found_link_key = Some(k.clone());
                            break 'outer;
                        }
                    }
                }
            }
        }
        if let Some(sub_list) = pmeta.get("sub_link_codes").and_then(|v| v.as_array()) {
            if sub_list.iter().any(|x| {
                x.as_str()
                    .map(|s| s.eq_ignore_ascii_case(playlist_id_lower))
                    .unwrap_or(false)
            }) {
                found_parent = Some(parent);
                found_link_key = Some(playlist_id_lower.to_string());
                break 'outer;
            }
        }
    }

    let parent = found_parent?;
    let link_key = found_link_key?;
    let parent_meta = parent.get("metadata")?;
    let specific_meta = data
        .get("links")
        .and_then(|l| l.get(&link_key).or_else(|| l.get(&link_key.to_ascii_lowercase())))
        .and_then(|v| v.get("metadata"));

    let ana_baslik = pick_lang_str(parent_meta.get("alt_title"), parent_meta.get("title"));
    let alt_baslik = specific_meta
        .and_then(|m| pick_lang_str(m.get("alt_title"), m.get("title")));

    let (title, sub_title) = match (ana_baslik, alt_baslik) {
        (Some(a), Some(b)) if !a.eq_ignore_ascii_case(&b) => (Some(a), Some(b)),
        (Some(a), _) => (Some(a), None),
        (None, Some(b)) => (Some(b), None),
        (None, None) => return None,
    };

    let tagline = pick_lang_str(parent_meta.get("alt_tagline"), parent_meta.get("tagline"))
        .or_else(|| {
            specific_meta.and_then(|m| pick_lang_str(m.get("alt_tagline"), m.get("tagline")))
        });
    let image_url = pick_link_image_url(parent_meta)
        .or_else(|| specific_meta.and_then(pick_link_image_url));
    let creator_name = parent
        .get("creatorName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    Some(PlaylistLinkMeta {
        title,
        sub_title,
        tagline,
        image_url,
        creator_name,
    })
}

fn parse_direct_playlist_details(data: &Value) -> Option<PlaylistLinkMeta> {
    let meta = data.get("metadata")?;
    let title = pick_lang_str(meta.get("alt_title"), meta.get("title"));
    let tagline = pick_lang_str(meta.get("alt_tagline"), meta.get("tagline"));
    let image_url = pick_link_image_url(meta);
    let creator_name = data
        .get("creatorName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    if title.is_none() && image_url.is_none() {
        return None;
    }
    Some(PlaylistLinkMeta {
        title,
        sub_title: None,
        tagline,
        image_url,
        creator_name,
    })
}

async fn fetch_playlist_link_meta(
    http: &reqwest::Client,
    token: &str,
    mnemonic: &str,
    caches: &FortniteCaches,
) -> Option<PlaylistLinkMeta> {
    let key = mnemonic.trim().to_ascii_lowercase();
    if key.is_empty() {
        return None;
    }
    if let Some(cached) = caches.get_cached_playlist_meta(&key).await {
        return Some(cached);
    }

    let related_url = format!("{LINKS_SERVICE_HOST}/links/api/fn/mnemonic/{key}/related");
    if let Ok(resp) = http
        .get(&related_url)
        .header("Authorization", format!("bearer {token}"))
        .timeout(Duration::from_secs(7))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(meta) = parse_related_playlist_details(&val, &key) {
                    caches.put_cached_playlist_meta(key, meta.clone()).await;
                    return Some(meta);
                }
            }
        }
    }

    if key == "campaign" {
        let fallback = PlaylistLinkMeta {
            title: Some("Dünyayı Kurtar".into()),
            sub_title: None,
            tagline: Some(
                "Canavar sürüsünü geri püskürtmek için savaş ve yıkılabilir geniş bir dünyayı keşfet."
                    .into(),
            ),
            image_url: Some(DEFAULT_STW_MATCH_IMAGE.to_string()),
            creator_name: None,
        };
        caches.put_cached_playlist_meta(key, fallback.clone()).await;
        return Some(fallback);
    }

    if key == "playlist_vk_play" {
        let fallback = PlaylistLinkMeta {
            title: Some("Kreatif".into()),
            sub_title: None,
            tagline: None,
            image_url: Some(DEFAULT_CREATIVE_MATCH_IMAGE.to_string()),
            creator_name: None,
        };
        caches.put_cached_playlist_meta(key, fallback.clone()).await;
        return Some(fallback);
    }

    let direct_url = format!("{LINKS_SERVICE_HOST}/links/api/fn/mnemonic/{key}");
    if let Ok(resp) = http
        .get(&direct_url)
        .header("Authorization", format!("bearer {token}"))
        .timeout(Duration::from_secs(7))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(meta) = parse_direct_playlist_details(&val) {
                    caches.put_cached_playlist_meta(key, meta.clone()).await;
                    return Some(meta);
                }
            }
        }
    }

    None
}

#[derive(Debug, Default)]
struct ResolvedStwMatch {
    theater_name: Option<String>,
    zone_theme: Option<String>,
    mission_name: Option<String>,
    power_level: Option<String>,
}

fn resolve_stw_zone_from_world_info(
    world_data: Option<&Value>,
    theater_id: &str,
    zone_instance_json: &str,
) -> ResolvedStwMatch {
    let mut out = ResolvedStwMatch::default();
    let parsed_zone: Option<Value> = serde_json::from_str(zone_instance_json).ok();

    let zone_theme_class = parsed_zone
        .as_ref()
        .and_then(|z| z.get("zoneThemeClass"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let mission_guid = parsed_zone
        .as_ref()
        .and_then(|z| z.get("theaterMissionId"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());

    if let Some(zt_class) = zone_theme_class {
        out.zone_theme = Some(crate::epic::stw::resolve_zone_theme_tr(zt_class));
    }

    let mut raw_theater_display: Option<&str> = None;
    let mut matched_mission: Option<&Value> = None;

    if let Some(wd) = world_data {
        if let Some(theaters) = wd.get("theaters").and_then(|v| v.as_array()) {
            for th in theaters {
                if th.get("uniqueId").and_then(|v| v.as_str()) == Some(theater_id) {
                    raw_theater_display = th.get("displayName").and_then(|v| v.as_str());
                    break;
                }
            }
        }
        if let Some(m_guid) = mission_guid {
            if let Some(groups) = wd.get("missions").and_then(|v| v.as_array()) {
                'search: for group in groups {
                    if group.get("theaterId").and_then(|v| v.as_str()) == Some(theater_id) {
                        if let Some(avail) =
                            group.get("availableMissions").and_then(|v| v.as_array())
                        {
                            for m in avail {
                                if m.get("missionGuid").and_then(|v| v.as_str()) == Some(m_guid) {
                                    matched_mission = Some(m);
                                    break 'search;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    out.theater_name = Some(crate::epic::stw::resolve_theater_name_tr(
        theater_id,
        raw_theater_display,
    ));

    if let Some(mission) = matched_mission {
        if let Some(gen_str) = mission.get("missionGenerator").and_then(|v| v.as_str()) {
            out.mission_name = Some(crate::epic::stw::resolve_mission_name_tr(gen_str));
        }
        if let Some(row_name) = mission
            .pointer("/missionDifficultyInfo/rowName")
            .and_then(|v| v.as_str())
        {
            if let Some(pl) = crate::epic::stw::lookup_difficulty_power_level(row_name) {
                out.power_level = Some(pl.to_string());
            }
        }
    } else {
        out.mission_name = out.zone_theme.clone().or_else(|| Some("Ana Üs".into()));
    }

    out
}

#[derive(Debug)]
struct ParsedSessionRaw {
    playlist_id: String,
    is_stw: bool,
    theater_id: Option<String>,
    zone_instance_json: Option<String>,
    link_code: Option<String>,
    custom_key: Option<String>,
    region: Option<String>,
    subregion: Option<String>,
    total_players: Option<i64>,
    max_players: Option<i64>,
    allow_join_in_progress: bool,
    started: bool,
    session_id: Option<String>,
}

fn parse_find_player_session(session_data: &Value) -> Option<ParsedSessionRaw> {
    let attrs = session_data.get("attributes")?;
    let mut playlist_id = attrs
        .get("PLAYLISTNAME_s")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let theater_id = attrs
        .get("THEATERID_s")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let zone_instance_json = attrs
        .get("ZONEINSTANCEID_s")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut is_stw = false;
    if playlist_id.is_none() && theater_id.is_some() && zone_instance_json.is_some() {
        playlist_id = Some("campaign".to_string());
        is_stw = true;
    }

    let playlist_id = playlist_id?;
    if playlist_id.eq_ignore_ascii_case("campaign") {
        is_stw = true;
    }

    let link_code = attrs
        .get("LINKCODE_s")
        .or_else(|| attrs.get("MNEMONIC_s"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let custom_key = attrs
        .get("CUSTOMKEY_s")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let region = attrs
        .get("REGION_s")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let subregion = attrs
        .get("SUBREGION_s")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let total_players = session_data.get("totalPlayers").and_then(|v| v.as_i64());
    let max_players = session_data
        .get("maxPublicPlayers")
        .or_else(|| session_data.get("maxPlayers"))
        .and_then(|v| v.as_i64())
        .filter(|&m| m > 0);
    let allow_join_in_progress = session_data
        .get("allowJoinInProgress")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let started = session_data
        .get("started")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let session_id = session_data
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Some(ParsedSessionRaw {
        playlist_id,
        is_stw,
        theater_id,
        zone_instance_json,
        link_code,
        custom_key,
        region,
        subregion,
        total_players,
        max_players,
        allow_join_in_progress,
        started,
        session_id,
    })
}

fn empty_lobby_match_info(account: &StoredAccount) -> FortniteMatchInfo {
    FortniteMatchInfo {
        account_id: account.account_id.clone(),
        display_name: account.display_name.clone(),
        in_match: false,
        started: false,
        status_label: "Lobide / Maçta Değil".into(),
        playlist_id: None,
        link_code: None,
        title: None,
        sub_title: None,
        tagline: None,
        image_url: None,
        creator_name: None,
        region: None,
        subregion: None,
        region_display: None,
        total_players: None,
        max_players: None,
        allow_join_in_progress: false,
        session_id: None,
        custom_key: None,
        is_stw: false,
        stw_theater_name: None,
        stw_zone_theme: None,
        stw_mission_name: None,
        stw_power_level: None,
        checked_at: chrono::Utc::now().to_rfc3339(),
    }
}

/// Fetches the player's live matchmaking session (`findPlayer`), playlist metadata (`links` API),
/// and Save the World mission details (when in STW) — ported cleanly from `nexusbot.py` `maç-bilgileri`.
pub async fn fetch_fortnite_match_info(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    caches: &FortniteCaches,
) -> Result<FortniteMatchInfo> {
    let mut token = ensure_fresh_token_checked(http, account).await?;
    let url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/matchmaking/session/findPlayer/{}",
        account.account_id
    );

    let mut resp = http
        .get(&url)
        .header("Authorization", format!("bearer {token}"))
        .header("Content-Type", "application/json")
        .timeout(Duration::from_secs(10))
        .send()
        .await?;

    if resp.status().as_u16() == 401 {
        token = ensure_eg1_token(http, account, true).await?;
        resp = http
            .get(&url)
            .header("Authorization", format!("bearer {token}"))
            .header("Content-Type", "application/json")
            .timeout(Duration::from_secs(10))
            .send()
            .await?;
    }

    let status_code = resp.status().as_u16();
    if status_code == 404 {
        return Ok(empty_lobby_match_info(account));
    }
    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status: status_code,
            message: if text.is_empty() {
                format!("Maç bilgisi alınamadı (HTTP {status_code})")
            } else {
                text
            },
        });
    }

    let body: Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return Ok(empty_lobby_match_info(account)),
    };

    let Some(first_session) = body.as_array().and_then(|arr| arr.first()) else {
        return Ok(empty_lobby_match_info(account));
    };

    let Some(raw) = parse_find_player_session(first_session) else {
        return Ok(empty_lobby_match_info(account));
    };

    let mut stw = ResolvedStwMatch::default();
    if raw.is_stw {
        if let (Some(th_id), Some(zone_json)) = (
            raw.theater_id.as_deref(),
            raw.zone_instance_json.as_deref(),
        ) {
            let world_data = caches.get_stw_world_info(http, &token).await;
            stw = resolve_stw_zone_from_world_info(world_data.as_ref(), th_id, zone_json);
        }
    }

    // For Creative/UEFN maps, prefer the island link_code if present, then fall back to playlist_id.
    let link_meta = if raw.playlist_id.eq_ignore_ascii_case("playlist_vk_play") {
        if let Some(code) = raw.link_code.as_deref() {
            match fetch_playlist_link_meta(http, &token, code, caches).await {
                Some(m) => Some(m),
                None => fetch_playlist_link_meta(http, &token, &raw.playlist_id, caches).await,
            }
        } else {
            fetch_playlist_link_meta(http, &token, &raw.playlist_id, caches).await
        }
    } else {
        fetch_playlist_link_meta(http, &token, &raw.playlist_id, caches).await
    };

    let status_label = if raw.started {
        "Maç Başladı".to_string()
    } else {
        "Hazırlık Lobisi".to_string()
    };

    let region_display =
        format_region_display(raw.region.as_deref(), raw.subregion.as_deref());

    let title = link_meta
        .as_ref()
        .and_then(|m| m.title.clone())
        .or_else(|| {
            if raw.is_stw {
                Some("Dünyayı Kurtar".into())
            } else {
                Some(raw.playlist_id.clone())
            }
        });
    let sub_title = link_meta.as_ref().and_then(|m| m.sub_title.clone());
    let tagline = link_meta.as_ref().and_then(|m| m.tagline.clone());
    let image_url = link_meta.as_ref().and_then(|m| m.image_url.clone());
    let creator_name = link_meta.as_ref().and_then(|m| m.creator_name.clone());

    Ok(FortniteMatchInfo {
        account_id: account.account_id.clone(),
        display_name: account.display_name.clone(),
        in_match: true,
        started: raw.started,
        status_label,
        playlist_id: Some(raw.playlist_id),
        link_code: raw.link_code,
        title,
        sub_title,
        tagline,
        image_url,
        creator_name,
        region: raw.region,
        subregion: raw.subregion,
        region_display,
        total_players: raw.total_players,
        max_players: raw.max_players,
        allow_join_in_progress: raw.allow_join_in_progress,
        session_id: raw.session_id,
        custom_key: raw.custom_key,
        is_stw: raw.is_stw,
        stw_theater_name: stw.theater_name,
        stw_zone_theme: stw.zone_theme,
        stw_mission_name: stw.mission_name,
        stw_power_level: stw.power_level,
        checked_at: chrono::Utc::now().to_rfc3339(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::DeflateDecoder;
    use std::io::Read;

    #[test]
    fn fortnite_gg_raw_deflate_delta_encoding_roundtrip() {
        let created = "2019-05-12T10:20:30.000Z";
        let ids = vec![500, 10, 25, 25, 100];
        let encoded = encode_fortnite_gg_items(created, ids).expect("encode failed");
        assert!(!encoded.contains('='));
        assert!(!encoded.contains('+'));
        assert!(!encoded.contains('/'));

        let raw_bytes = URL_SAFE_NO_PAD.decode(&encoded).expect("b64 decode failed");
        let mut decoder = DeflateDecoder::new(&raw_bytes[..]);
        let mut decoded = String::new();
        decoder
            .read_to_string(&mut decoded)
            .expect("raw deflate decode failed");
        // Sorted & deduped: [10, 25, 100, 500] -> deltas: 10, 15, 75, 400
        assert_eq!(decoded, "2019-05-12T10:20:30.000Z,10,15,75,400");
    }

    #[test]
    fn vbucks_and_ban_parsing_handles_all_currencies() {
        let sample = json!({
            "items": {
                "a": { "templateId": "Currency:MtxPurchased", "quantity": 1000 },
                "b": { "templateId": "Currency:MtxPurchaseBonus", "quantity": 350 },
                "c": { "templateId": "Currency:MtxComplimentary", "quantity": 500 },
                "d": { "templateId": "Currency:MtxGiveaway", "quantity": 150 }
            },
            "stats": {
                "attributes": {
                    "current_mtx_platform": "EpicPC",
                    "ban_history": { "banCount": 0 }
                }
            }
        });
        let vb = parse_vbucks_from_common_core(&sample);
        assert_eq!(vb.total, 2000);
        assert_eq!(vb.purchased, 1000);
        assert_eq!(vb.bonus, 350);
        assert_eq!(vb.complimentary, 500);
        assert_eq!(vb.giveaway, 150);
        assert_eq!(vb.platform, "EpicPC");

        let ban = parse_ban_status(&sample);
        assert!(!ban.is_banned);
        assert_eq!(ban.ban_count, 0);
    }

    #[test]
    fn avatar_skin_id_extraction_works() {
        assert_eq!(
            extract_skin_id_from_avatar("ATHENACHARACTER:cid_028_athena_commando_f"),
            Some("cid_028_athena_commando_f".into())
        );
        assert_eq!(
            extract_skin_id_from_avatar("ATHENACHARACTER:CID_STWHERO"),
            Some("cid_883_athena_commando_m_chonejonesy".into())
        );
    }

    #[test]
    fn rarity_style_maps_turkish_and_backend_series_to_exact_bg_assets() {
        assert_eq!(rarity_style("CID_052_Athena_Commando_F_PSBlue", None, None, "rare").3, "mythic.png");
        assert_eq!(rarity_style("CID_Test", Some("Yıldızlar Serisi"), Some("CreatorCollabSeries"), "rare").3, "yildizlarserisi.png");
        assert_eq!(rarity_style("CID_Test", Some("Oyun Efsaneleri Serisi"), Some("PlatformSeries"), "epic").3, "oyunefsaneleri.png");
        assert_eq!(rarity_style("CID_Test", Some("KARA SERİ"), Some("CUBESeries"), "epic").3, "karaseri.png");
        assert_eq!(rarity_style("CID_Test", Some("Karanlık Serisi"), Some("ShadowSeries"), "epic").3, "karanlikseri.png");
        assert_eq!(rarity_style("CID_Test", Some("Mavi Gazoz Serisi"), Some("SlurpSeries"), "epic").3, "gazoz.png");
        assert_eq!(rarity_style("CID_Test", Some("Altın Serisi"), None, "legendary").3, "altinserisi.png");
        assert_eq!(rarity_style("CID_Test", None, None, "legendary").3, "legendary.png");
    }

    #[test]
    fn default_cosmetics_filter_excludes_defaults_and_preserves_paid_items() {
        // Built-in defaults & recruits must be excluded
        for id in [
            "cid_defaultoutfit",
            "defaultpickaxe",
            "defaultdualwieldpickaxe",
            "defaultglider",
            "eid_dancemoves",
            "cid_001_athena_commando_f_default",
            "cid_556_athena_commando_f_rebirthdefaulta",
            "cid_878_athena_commando_f_rebirthdefault_e",
            "cid_a_272_athena_commando_f_prime",
            "cid_a_285_athena_commando_m_prime_g",
            "character_primeredux_b",
            "cid_stwhero",
            "bid_stwheronodefaultbackpack",
            "cid_random",
            "pickaxe_random",
            "musicpack_000_default",
        ] {
            assert!(
                is_default_or_placeholder_cosmetic(id, None),
                "expected default/placeholder to be excluded: {id}"
            );
        }

        // Real owned / shop / BP / earned items must NOT be excluded
        for id in [
            "cid_883_athena_commando_m_chonejonesy",
            "cid_887_athena_commando_m_chonespitfire",
            "cid_052_athena_commando_f_psblue",
            "glider_default_jolly",
            "glider_id_233_hightowerdefault",
            "musicpack_000_stw_default",
            "umbrella_season_04",
            "founderglider",
            "eid_floss",
            "eid_boogiedown",
        ] {
            assert!(
                !is_default_or_placeholder_cosmetic(id, None),
                "expected real cosmetic to be kept: {id}"
            );
        }
    }

    #[test]
    fn habanero_ranked_parser_filters_active_season_and_formats_turkish_divisions() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-26T12:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let active_tracks = json!([
            {
                "trackguid": "guid-br-live",
                "beginTime": "2026-11-01T00:00:00Z",
                "endTime": "2027-03-01T00:00:00Z"
            },
            {
                "trackguid": "guid-reload-live",
                "beginTime": "2026-11-01T00:00:00Z",
                "endTime": "2027-03-01T00:00:00Z"
            },
            {
                "trackguid": "guid-old-season",
                "beginTime": "2025-01-01T00:00:00Z",
                "endTime": "2025-05-01T00:00:00Z"
            }
        ]);
        let progress = json!([
            {
                "trackguid": "guid-old-season",
                "rankingType": "ranked-br",
                "lastUpdated": "2025-04-10T10:00:00Z",
                "currentDivision": 17,
                "promotionProgress": 1.0,
                "currentPlayerRanking": 500
            },
            {
                "trackguid": "guid-br-live",
                "rankingType": "ranked-br",
                "lastUpdated": "2026-12-20T18:00:00Z",
                "currentDivision": 14,
                "promotionProgress": 0.64,
                "currentPlayerRanking": null
            },
            {
                "trackguid": "guid-reload-live",
                "rankingType": "ranked_blastberry_build",
                "lastUpdated": "2026-12-22T18:00:00Z",
                "currentDivision": 17,
                "promotionProgress": 1.0,
                "currentPlayerRanking": 3412
            },
            {
                "trackguid": "guid-br-live",
                "rankingType": "ranked-zb",
                "lastUpdated": "1970-01-01T00:00:00Z",
                "currentDivision": 0,
                "promotionProgress": 0.0
            }
        ]);

        let tracks = parse_habanero_ranked_tracks(&progress, Some(&active_tracks), now);
        assert_eq!(tracks.len(), 2);
        // Sorted highest division first: Reload Unreal > BR Diamond III
        assert_eq!(tracks[0].mode_group, "reload");
        assert_eq!(tracks[0].format_badge(), "Reload • Unreal #3412");
        assert_eq!(tracks[1].mode_group, "ranked-br");
        assert_eq!(tracks[1].format_badge(), "Elmas III (%64)");
    }

    #[test]
    fn match_info_parses_br_session_and_related_playlist_in_turkish() {
        let session = json!({
            "id": "sess_abc123",
            "totalPlayers": 94,
            "maxPublicPlayers": 100,
            "allowJoinInProgress": false,
            "started": true,
            "attributes": {
                "PLAYLISTNAME_s": "playlist_nobuildbr_solo",
                "REGION_s": "EU",
                "SUBREGION_s": "FR"
            }
        });
        let raw = parse_find_player_session(&session).expect("expected BR session");
        assert_eq!(raw.playlist_id, "playlist_nobuildbr_solo");
        assert!(!raw.is_stw);
        assert!(raw.started);
        assert_eq!(raw.total_players, Some(94));
        assert_eq!(raw.max_players, Some(100));
        assert_eq!(
            format_region_display(raw.region.as_deref(), raw.subregion.as_deref()).as_deref(),
            Some("Avrupa (EU · FR)")
        );

        let related = json!({
            "parentLinks": [{
                "metadata": {
                    "title": "Zero Build - Battle Royale",
                    "alt_title": { "tr": "Sıfır İnşa - Battle Royale", "en": "Zero Build" },
                    "tagline": "No building, pure combat.",
                    "alt_tagline": { "tr": "İnşa yok, saf çatışma!" },
                    "image_url": "https://cdn.example.com/zb.jpg",
                    "rotation": [{
                        "sub_link_codes": {
                            "set_nobuild_solo": "playlist_nobuildbr_solo"
                        }
                    }]
                }
            }],
            "links": {
                "set_nobuild_solo": {
                    "metadata": {
                        "title": "Solo",
                        "alt_title": { "tr": "Tekli" }
                    }
                }
            }
        });
        let meta = parse_related_playlist_details(&related, "playlist_nobuildbr_solo")
            .expect("expected playlist meta");
        assert_eq!(meta.title.as_deref(), Some("Sıfır İnşa - Battle Royale"));
        assert_eq!(meta.sub_title.as_deref(), Some("Tekli"));
        assert_eq!(meta.tagline.as_deref(), Some("İnşa yok, saf çatışma!"));
        assert_eq!(meta.image_url.as_deref(), Some("https://cdn.example.com/zb.jpg"));
    }

    #[test]
    fn match_info_resolves_stw_campaign_mission_from_world_info() {
        let session = json!({
            "id": "stw_sess_1",
            "totalPlayers": 4,
            "maxPublicPlayers": 4,
            "allowJoinInProgress": true,
            "started": true,
            "attributes": {
                "REGION_s": "EU",
                "THEATERID_s": "D9A801C5444D1C74D1B7DAB5C7C12C5B",
                "ZONEINSTANCEID_s": "{\"theaterMissionId\":\"GUID-777\",\"zoneThemeClass\":\"/Game/World/ZoneThemes/BP_ZT_TheCity.BP_ZT_TheCity_C\"}"
            }
        });
        let raw = parse_find_player_session(&session).expect("expected STW session");
        assert!(raw.is_stw);
        assert_eq!(raw.playlist_id, "campaign");

        let world = json!({
            "theaters": [{
                "uniqueId": "D9A801C5444D1C74D1B7DAB5C7C12C5B",
                "displayName": "Twine Peaks"
            }],
            "missions": [{
                "theaterId": "D9A801C5444D1C74D1B7DAB5C7C12C5B",
                "availableMissions": [{
                    "missionGuid": "GUID-777",
                    "missionGenerator": "/Game/World/MissionGens/MissionGen_RetrieveTheData_T04.MissionGen_RetrieveTheData_T04_C",
                    "missionDifficultyInfo": { "rowName": "Theater_Start_Zone3" }
                }]
            }]
        });

        let resolved = resolve_stw_zone_from_world_info(
            Some(&world),
            raw.theater_id.as_deref().unwrap(),
            raw.zone_instance_json.as_deref().unwrap(),
        );
        assert_eq!(resolved.theater_name.as_deref(), Some("Dikiz Tepeler"));
        assert_eq!(resolved.zone_theme.as_deref(), Some("Şehir"));
        assert_eq!(resolved.mission_name.as_deref(), Some("Verileri Al"));
        assert_eq!(resolved.power_level.as_deref(), Some("5"));
    }

    #[test]
    fn parse_fn_api_catalog_maps_turkish_fields_series_and_shoes_cleanly() {
        let sample = json!({
            "success": true,
            "items": [
                {
                    "id": "Character_BlockStack",
                    "name": "Wrixel",
                    "description": "Blokların bir parçası ol.",
                    "type": { "id": "outfit", "name": "Kıyafet" },
                    "rarity": { "id": "Epic", "name": "Destansı" },
                    "series": null,
                    "added": { "date": "2026-12-01T00:00:00" },
                    "image": "https://media.fn-api.com/images/character/T_Soldier_BlockStack_Gen01_L.png"
                },
                {
                    "id": "CID_229_Athena_Commando_F_DarkBomber",
                    "name": "Karanlık Bombacı",
                    "description": "Gelecek karanlık.",
                    "type": { "id": "outfit", "name": "Kıyafet" },
                    "rarity": { "id": "Epic", "name": "Destansı" },
                    "series": { "id": "CUBESeries", "name": "KARA SERİ" },
                    "added": { "date": "2018-09-27T00:00:00" },
                    "image": "https://media.fn-api.com/images/character/dark.png"
                },
                {
                    "id": "Shoes_RunnerNova",
                    "name": "Bay Balina Terlikleri",
                    "description": "Rahat.",
                    "type": { "id": "shoes", "name": "Ayakkabı" },
                    "rarity": { "id": "Uncommon", "name": "Sıradışı" },
                    "series": null,
                    "image": "https://media.fn-api.com/images/kick/nova.png"
                }
            ]
        });

        let parsed = parse_fn_api_catalog(&sample);
        assert_eq!(parsed.len(), 3);

        let wrixel = parsed.get("character_blockstack").expect("wrixel");
        assert_eq!(wrixel.name, "Wrixel");
        assert_eq!(wrixel.rarity_value, "epic");
        assert_eq!(wrixel.added.as_deref(), Some("2026-12-01T00:00:00"));

        let dark = parsed
            .get("cid_229_athena_commando_f_darkbomber")
            .expect("dark bomber");
        let (label, _, _, bg) = rarity_style(
            &dark.id,
            dark.series_value.as_deref(),
            dark.series_backend.as_deref(),
            &dark.rarity_value,
        );
        assert_eq!(label, "Kara Seri");
        assert_eq!(bg, "karaseri.png");

        let kicks = parsed.get("shoes_runnernova").expect("shoes");
        assert_eq!(kicks.type_value, "shoe");
    }

    #[test]
    fn cosmetics_disk_cache_roundtrip_persists_gzipped_catalog() {
        let tmp = std::env::temp_dir().join(format!(
            "nexus_cosmetics_cache_test_{}.json.gz",
            uuid::Uuid::new_v4()
        ));
        let mut items = HashMap::new();
        items.insert(
            "character_blockstack".to_string(),
            CosmeticCatalogMeta {
                id: "Character_BlockStack".to_string(),
                name: "Wrixel".to_string(),
                description: "Test".to_string(),
                type_value: "outfit".to_string(),
                type_display: "Kıyafet".to_string(),
                rarity_value: "epic".to_string(),
                rarity_display: "Destansı".to_string(),
                series_value: None,
                series_backend: None,
                icon_url: Some("https://media.fn-api.com/images/test.png".to_string()),
                small_icon_url: Some("https://media.fn-api.com/images/test.png".to_string()),
                added: Some("2026-12-01T00:00:00".to_string()),
            },
        );
        save_cosmetics_disk_cache(&tmp, "fn-api.com", &items);
        let (ts, loaded) = load_cosmetics_disk_cache(&tmp).expect("disk cache should load");
        assert!(ts > 0);
        assert_eq!(loaded.get("character_blockstack").unwrap().name, "Wrixel");
        let _ = fs::remove_file(&tmp);
    }

    #[tokio::test]
    #[ignore = "Requires live network + local Nexus Launcher vault"]
    async fn live_epic_user_search_probe() {
        let storage = crate::storage::StorageManager::new().expect("storage");
        let vault = storage.load_vault().expect("vault");
        let active_id = vault.active_account_id.expect("active account");
        let mut acc = vault.accounts.get(&active_id).expect("account").clone();
        let http = crate::epic::build_http_client();
        let results = search_epic_users(&http, &mut acc, "withsay")
            .await
            .expect("search_epic_users should succeed");
        println!("SEARCH RESULTS ({}): {:#?}", results.len(), results);
        assert!(!results.is_empty(), "Expected live matches for 'withsay'");
    }
}
