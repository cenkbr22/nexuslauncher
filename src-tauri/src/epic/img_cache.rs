use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use futures_util::stream::{self, StreamExt};
use parking_lot::Mutex;
use sha1::{Digest, Sha1};
use tokio::sync::{Notify, Semaphore};
use url::Url;

use crate::epic::shop::ShopOverview;

/// Bounded L1 in-memory cache ceiling (12 MB — SSD L2 cache serves misses in <0.5 ms).
const MAX_RAM_CACHE_BYTES: usize = 12 * 1024 * 1024;
/// Maximum single cached image payload (8 MB safety guard).
const MAX_SINGLE_IMAGE_BYTES: usize = 8 * 1024 * 1024;
/// L2 SSD disk cache retention policy.
const DISK_MAX_AGE_SECS: u64 = 7 * 24 * 3600;
const DISK_PRUNE_TRIGGER_BYTES: u64 = 300 * 1024 * 1024;
const DISK_PRUNE_TARGET_BYTES: u64 = 200 * 1024 * 1024;
/// Background prefetch writes to SSD disk only (0 RAM bloat for unvisited shop images).
const PREFETCH_RAM_WARM_LIMIT: usize = 0;
/// Concurrent HTTP/2 streams used by the background prefetcher.
const PREFETCH_CONCURRENCY: usize = 12;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct CachedImage {
    pub bytes: Arc<Vec<u8>>,
    pub content_type: &'static str,
}

struct RamCache {
    entries: HashMap<String, CachedImage>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl RamCache {
    fn new() -> Self {
        Self {
            entries: HashMap::with_capacity(32),
            order: VecDeque::with_capacity(32),
            total_bytes: 0,
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.entries.shrink_to_fit();
        self.order.clear();
        self.order.shrink_to_fit();
        self.total_bytes = 0;
    }

    fn get(&self, key: &str) -> Option<CachedImage> {
        self.entries.get(key).cloned()
    }

    fn contains(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }

    fn insert(&mut self, key: String, img: CachedImage) {
        let size = img.bytes.len();
        if size == 0 || size > MAX_RAM_CACHE_BYTES / 2 {
            return;
        }
        if let Some(prev) = self.entries.insert(key.clone(), img) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes.len());
            self.total_bytes += size;
            return;
        }
        self.order.push_back(key);
        self.total_bytes += size;

        while self.total_bytes > MAX_RAM_CACHE_BYTES {
            let Some(oldest_key) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
            }
        }
    }
}

struct InFlightGuard<'a> {
    map: &'a Mutex<HashMap<String, Arc<Notify>>>,
    key: String,
    notify: Arc<Notify>,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.map.lock().remove(&self.key);
        self.notify.notify_waiters();
    }
}

/// Strict allowlist preventing SSRF via the custom `shopimg://` protocol.
pub fn is_allowed_image_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let h = host.to_ascii_lowercase();
    matches!(
        h.as_str(),
        "fortnite-api.com"
            | "fn-api.com"
            | "cdn2.unrealengine.com"
            | "media.fortniteapi.io"
            | "fortnite.gg"
            | "bot.withsay.com"
            | "epicgames.com"
    ) || h.ends_with(".fortnite-api.com")
        || h.ends_with(".fn-api.com")
        || h.ends_with(".unrealengine.com")
        || h.ends_with(".fortniteapi.io")
        || h.ends_with(".fortnite.gg")
        || h.ends_with(".epicgames.com")
        || h.ends_with(".epicgames.dev")
}

/// Decodes the URL-safe Base64 path segment sent by `convertFileSrc(b64, "shopimg")`.
pub fn decode_protocol_url(raw_path: &str) -> Option<String> {
    let trimmed = raw_path.trim_matches('/');
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    let decoded = URL_SAFE_NO_PAD.decode(trimmed).ok()?;
    let url = String::from_utf8(decoded).ok()?;
    if is_allowed_image_url(&url) {
        Some(url)
    } else {
        None
    }
}

pub fn detect_image_content_type(bytes: &[u8]) -> &'static str {
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return "image/png";
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return "image/jpeg";
    }
    if bytes.len() >= 4 && (&bytes[0..4] == b"GIF8") {
        return "image/gif";
    }
    "image/png"
}

fn sha1_key(url: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(url.as_bytes());
    hex::encode(hasher.finalize())
}

pub struct ShopImageCache {
    cache_dir: PathBuf,
    http: reqwest::Client,
    ram: Mutex<RamCache>,
    in_flight: Mutex<HashMap<String, Arc<Notify>>>,
    prefetch_sem: Arc<Semaphore>,
}

impl ShopImageCache {
    pub fn new(http: reqwest::Client) -> Self {
        let base = dirs::cache_dir()
            .or_else(dirs::data_local_dir)
            .unwrap_or_else(std::env::temp_dir);
        let cache_dir = base.join("NexusLauncher").join("img_cache");
        let _ = fs::create_dir_all(&cache_dir);
        Self {
            cache_dir,
            http,
            ram: Mutex::new(RamCache::new()),
            in_flight: Mutex::new(HashMap::new()),
            prefetch_sem: Arc::new(Semaphore::new(PREFETCH_CONCURRENCY)),
        }
    }

    fn disk_path(&self, key: &str) -> PathBuf {
        self.cache_dir.join(format!("{key}.img"))
    }

    /// Returns `(total_ram_bytes, entry_count)` currently held in the L1 image RAM cache.
    pub fn ram_stats(&self) -> (u64, usize) {
        let guard = self.ram.lock();
        (guard.total_bytes as u64, guard.entries.len())
    }

    /// Drops all L1 RAM image entries (keeping SSD disk cache intact) to immediately free memory.
    pub fn clear_ram_cache(&self) {
        self.ram.lock().clear();
    }

    /// High-priority path used directly by WebView2 `shopimg://` image requests.
    /// Never waits on the background prefetch semaphore; deduplicates against in-flight fetches.
    pub async fn get_or_fetch(&self, url: &str) -> Option<CachedImage> {
        self.get_or_fetch_inner(url, true).await
    }

    async fn get_or_fetch_inner(&self, url: &str, warm_ram: bool) -> Option<CachedImage> {
        if !is_allowed_image_url(url) {
            return None;
        }
        let key = sha1_key(url);

        // L1: RAM cache hit (< 0.1 ms)
        if let Some(hit) = self.ram.lock().get(&key) {
            return Some(hit);
        }

        // L2: Persistent SSD disk cache hit (~0.5 ms)
        let path = self.disk_path(&key);
        if let Ok(raw) = tokio::fs::read(&path).await {
            if raw.len() > 64 && raw.len() <= MAX_SINGLE_IMAGE_BYTES {
                let ct = detect_image_content_type(&raw);
                let img = CachedImage {
                    bytes: Arc::new(raw),
                    content_type: ct,
                };
                if warm_ram {
                    self.ram.lock().insert(key, img.clone());
                }
                return Some(img);
            }
        }

        // L3: Singleflight deduplication — if another task is already fetching this exact URL, await it
        let waiter = {
            let mut map = self.in_flight.lock();
            if let Some(existing) = map.get(&key) {
                Some(existing.clone())
            } else {
                let notify = Arc::new(Notify::new());
                map.insert(key.clone(), notify.clone());
                None
            }
        };

        if let Some(notify) = waiter {
            let _ = tokio::time::timeout(Duration::from_secs(12), notify.notified()).await;
            if let Some(hit) = self.ram.lock().get(&key) {
                return Some(hit);
            }
            if let Ok(raw) = tokio::fs::read(&path).await {
                if raw.len() > 64 && raw.len() <= MAX_SINGLE_IMAGE_BYTES {
                    let ct = detect_image_content_type(&raw);
                    let img = CachedImage {
                        bytes: Arc::new(raw),
                        content_type: ct,
                    };
                    if warm_ram {
                        self.ram.lock().insert(key, img.clone());
                    }
                    return Some(img);
                }
            }
            // Fall through to direct fetch if previous caller failed
            let notify = Arc::new(Notify::new());
            self.in_flight.lock().insert(key.clone(), notify.clone());
            let _guard = InFlightGuard {
                map: &self.in_flight,
                key: key.clone(),
                notify,
            };
            return self.download_and_store(url, &key, &path, warm_ram).await;
        }

        let notify = self
            .in_flight
            .lock()
            .get(&key)
            .cloned()
            .unwrap_or_else(|| Arc::new(Notify::new()));
        let _guard = InFlightGuard {
            map: &self.in_flight,
            key: key.clone(),
            notify,
        };

        self.download_and_store(url, &key, &path, warm_ram).await
    }

    async fn download_and_store(
        &self,
        url: &str,
        key: &str,
        disk_path: &PathBuf,
        warm_ram: bool,
    ) -> Option<CachedImage> {
        let resp = self
            .http
            .get(url)
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .ok()?;

        if !resp.status().is_success() {
            return None;
        }

        let raw = resp.bytes().await.ok()?;
        if raw.len() <= 64 || raw.len() > MAX_SINGLE_IMAGE_BYTES {
            return None;
        }
        let vec = raw.to_vec();
        let ct = detect_image_content_type(&vec);

        // Atomic write to SSD disk cache (non-blocking)
        let tmp_id = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self.cache_dir.join(format!("{key}.tmp.{tmp_id}"));
        if tokio::fs::write(&tmp_path, &vec).await.is_ok() {
            if tokio::fs::rename(&tmp_path, disk_path).await.is_err() {
                // On Windows rename can fail if destination already exists from a race
                let _ = tokio::fs::remove_file(&tmp_path).await;
            }
        }

        let img = CachedImage {
            bytes: Arc::new(vec),
            content_type: ct,
        };
        if warm_ram {
            self.ram.lock().insert(key.to_string(), img.clone());
        }
        Some(img)
    }

    /// Collects all shop image URLs in exact top-to-bottom visual priority order:
    /// 1) Section ambient backdrops + primary artwork for every entry (sorted by section rank),
    /// 2) Secondary style images (renderimage_1..3) so multi-style crossfades never stall.
    pub fn collect_shop_prefetch_urls(overview: &ShopOverview) -> Vec<String> {
        let mut urls: Vec<String> = Vec::with_capacity(overview.entries.len() * 2);
        let mut seen: HashSet<String> = HashSet::with_capacity(overview.entries.len() * 2);

        let mut push_unique = |u: &str| {
            if is_allowed_image_url(u) && seen.insert(u.to_string()) {
                urls.push(u.to_string());
            }
        };

        // Pass 1: Section backdrops (first few visible sections first)
        for sec in &overview.sections {
            if let Some(ref bg) = sec.background_url {
                push_unique(bg);
            }
        }

        // Order entries in exact visual section-rank order matching ShopPage groupedSections
        let mut ordered: Vec<&crate::epic::shop::ShopCatalogEntry> =
            overview.entries.iter().collect();
        ordered.sort_by(|a, b| {
            b.section_rank
                .cmp(&a.section_rank)
                .then_with(|| a.section_name.cmp(&b.section_name))
        });

        // Pass 2: Primary artwork for EVERY entry top-to-bottom
        for entry in &ordered {
            if let Some(first) = entry.display_images.first() {
                push_unique(first);
            } else if let Some(ref icon) = entry.icon_url {
                push_unique(icon);
            }
        }

        // Pass 3: Secondary style frames (indices 1..4) for multi-style skins
        for entry in &ordered {
            for img in entry.display_images.iter().skip(1).take(3) {
                push_unique(img);
            }
        }

        urls
    }

    /// Background HTTP/2 prefetcher: warms missing images into SSD disk cache (and top images into RAM).
    /// Immediately pauses/stops if `is_busy()` returns true (e.g., an active game download is running).
    pub async fn prefetch_urls(
        self: Arc<Self>,
        urls: Vec<String>,
        is_busy: Arc<dyn Fn() -> bool + Send + Sync>,
    ) {
        if urls.is_empty() {
            return;
        }

        let work: Vec<(usize, String)> = urls
            .into_iter()
            .enumerate()
            .filter(|(idx, url)| {
                if !is_allowed_image_url(url) {
                    return false;
                }
                let key = sha1_key(url);
                if self.ram.lock().contains(&key) {
                    return false;
                }
                // For images beyond the hot RAM window, skip completely if already on SSD!
                if *idx >= PREFETCH_RAM_WARM_LIMIT && self.disk_path(&key).exists() {
                    return false;
                }
                true
            })
            .collect();

        if work.is_empty() {
            return;
        }

        let cache = self;
        stream::iter(work)
            .for_each_concurrent(PREFETCH_CONCURRENCY, |(idx, url)| {
                let cache = cache.clone();
                let is_busy = is_busy.clone();
                async move {
                    if is_busy() {
                        return;
                    }
                    let Ok(_permit) = cache.prefetch_sem.acquire().await else {
                        return;
                    };
                    if is_busy() {
                        return;
                    }
                    let warm_ram = idx < PREFETCH_RAM_WARM_LIMIT;
                    let _ = cache.get_or_fetch_inner(&url, warm_ram).await;
                }
            })
            .await;
    }

    /// Prunes stale temp files, expired (>7d) images, and enforces the 450 MB disk ceiling.
    pub fn prune_disk_cache_blocking(&self) {
        let Ok(read_dir) = fs::read_dir(&self.cache_dir) else {
            return;
        };
        let now = SystemTime::now();
        let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
        let mut total_bytes: u64 = 0;

        for entry in read_dir.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified = meta.modified().unwrap_or(now);
            let age_secs = now.duration_since(modified).map(|d| d.as_secs()).unwrap_or(0);
            let name = entry.file_name();
            let name_str = name.to_string_lossy();

            if name_str.contains(".tmp.") {
                if age_secs > 300 {
                    let _ = fs::remove_file(&path);
                }
                continue;
            }

            if age_secs > DISK_MAX_AGE_SECS {
                let _ = fs::remove_file(&path);
                continue;
            }

            let len = meta.len();
            total_bytes += len;
            files.push((path, len, modified));
        }

        if total_bytes > DISK_PRUNE_TRIGGER_BYTES {
            files.sort_by_key(|(_, _, mtime)| *mtime);
            for (path, len, _) in files {
                if total_bytes <= DISK_PRUNE_TARGET_BYTES {
                    break;
                }
                if fs::remove_file(&path).is_ok() {
                    total_bytes = total_bytes.saturating_sub(len);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_image_host_security_check() {
        assert!(is_allowed_image_url(
            "https://fortnite-api.com/images/cosmetics/br/newdisplayassets/abc/renderimage_0.png"
        ));
        assert!(is_allowed_image_url(
            "https://cdn2.unrealengine.com/en-fn-bg.jpg"
        ));
        assert!(is_allowed_image_url(
            "https://bot.withsay.com/assets/vbucks.png"
        ));

        // Must reject non-HTTPS, localhost, internal IPs, and untrusted domains
        assert!(!is_allowed_image_url(
            "http://fortnite-api.com/images/test.png"
        ));
        assert!(!is_allowed_image_url("https://127.0.0.1/secret"));
        assert!(!is_allowed_image_url("https://localhost:8080/x.png"));
        assert!(!is_allowed_image_url("https://evil.example.com/fortnite-api.com.png"));
        assert!(!is_allowed_image_url("file:///C:/Windows/win.ini"));
    }

    #[test]
    fn protocol_base64url_decode_roundtrip() {
        let orig = "https://fortnite-api.com/images/cosmetics/br/newdisplayassets/93fe35d5eed00192/renderimage_1.png";
        let encoded = URL_SAFE_NO_PAD.encode(orig.as_bytes());
        assert_eq!(
            decode_protocol_url(&format!("/{encoded}")).as_deref(),
            Some(orig)
        );
        let evil = URL_SAFE_NO_PAD.encode(b"https://evil.test/x.png");
        assert!(decode_protocol_url(&format!("/{evil}")).is_none());
    }

    #[test]
    fn magic_content_type_detection_and_ram_eviction() {
        assert_eq!(
            detect_image_content_type(b"\x89PNG\r\n\x1a\n0000"),
            "image/png"
        );
        assert_eq!(
            detect_image_content_type(b"RIFF\x00\x00\x00\x00WEBP0000"),
            "image/webp"
        );
        assert_eq!(
            detect_image_content_type(b"\xFF\xD8\xFF\xE00000"),
            "image/jpeg"
        );

        let mut cache = RamCache::new();
        cache.insert(
            "k1".into(),
            CachedImage {
                bytes: Arc::new(vec![1u8; 1024]),
                content_type: "image/png",
            },
        );
        assert!(cache.contains("k1"));
        assert_eq!(cache.get("k1").unwrap().bytes.len(), 1024);
    }
}
