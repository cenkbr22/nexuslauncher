use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::stream::{self, StreamExt};
use parking_lot::Mutex as SyncMutex;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha1::{Digest, Sha1};
use tokio::sync::{mpsc, Mutex as AsyncMutex, Semaphore};

use crate::epic::auth::ensure_launcher_token;
use crate::epic::chunk::parse_and_verify_chunk;
use crate::epic::library::{
    find_egstore_manifest_for_app, manifest_matches_app, sync_game_to_egl,
};
use crate::epic::manifest::{safe_join_install_path, ChunkGuid, FileManifest, Manifest};
use crate::epic::sdl::{build_and_resolve_sdl, SdlComponent};
use crate::epic::LAUNCHER_SERVICE_HOST;
use crate::error::{LauncherError, Result};
use crate::storage::{InstalledGame, StorageManager, StoredAccount};

#[derive(Debug, Clone)]
pub struct CdnMirror {
    pub base_url: String,
    pub query_params: Vec<(String, String)>,
}

impl CdnMirror {
    pub fn build_chunk_url(&self, rel_path: &str, include_query: bool) -> String {
        let base = self.base_url.trim_end_matches('/');
        let rel = rel_path.trim_start_matches('/');
        let mut url = format!("{base}/{rel}");
        if include_query && !self.query_params.is_empty() {
            let qs: Vec<String> = self
                .query_params
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect();
            url.push('?');
            url.push_str(&qs.join("&"));
        }
        url
    }
}

#[derive(Debug, Clone)]
pub struct RemoteManifestBundle {
    pub raw_bytes: Vec<u8>,
    pub manifest: Manifest,
    pub mirrors: Vec<CdnMirror>,
    /// Official Epic `.sdmeta` JSON fetched from `elements[0].selectiveDownload` (when available).
    pub sd_meta: Option<Value>,
    /// If an Epic `.delta` manifest was already merged into `manifest`, stores the source `old_build_id`.
    pub delta_merged_from: Option<String>,
}

/// Pre-flight install/update summary returned to the UI BEFORE downloading a single byte.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallAnalysis {
    pub app_name: String,
    pub catalog_item_id: String,
    pub namespace: String,
    pub title: String,
    pub is_update: bool,
    pub old_build_version: Option<String>,
    pub new_build_version: String,
    pub install_dir: String,
    pub total_files: usize,
    pub unchanged_files: usize,
    pub modified_or_new_files: usize,
    pub removed_files: usize,
    /// Exact compressed bytes that will be downloaded from Epic CDN.
    pub download_bytes: u64,
    /// Exact uncompressed bytes reused directly from existing files on disk (0 network traffic!).
    pub reused_bytes: u64,
    /// Total uncompressed bytes to write for new/modified files.
    pub disk_write_bytes: u64,
    /// Bytes freed by removing obsolete or deselected files.
    pub removed_bytes: u64,
    /// Exact net disk size of the game after install/update finishes.
    pub final_install_size_bytes: u64,
    /// Peak temporary extra space required during patching (largest modified file + cross-file staging).
    pub peak_extra_disk_bytes: u64,
    /// Free disk space available on the target install drive (Windows `GetDiskFreeSpaceExW`).
    pub available_disk_bytes: Option<u64>,
    /// True if Epic's official `.delta` manifest was merged to minimize update download size.
    pub used_delta_manifest: bool,
    pub sdl_components: Vec<SdlComponent>,
    pub selected_tags: Vec<String>,
}

/// Live download/update/verify telemetry event emitted to the React UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadProgressEvent {
    pub app_name: String,
    pub title: String,
    pub phase: String, // "analyzing" | "staging" | "downloading" | "verifying" | "cleaning" | "paused" | "completed" | "failed" | "cancelled"
    pub status_text: String,
    pub downloaded_bytes: u64,
    pub total_download_bytes: u64,
    pub written_bytes: u64,
    pub total_write_bytes: u64,
    pub reused_bytes: u64,
    pub download_speed_bps: u64,
    pub disk_speed_bps: u64,
    pub eta_seconds: Option<u64>,
    pub completed_files: usize,
    pub total_files: usize,
    pub current_file: String,
    pub is_paused: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VerifyReport {
    pub app_name: String,
    pub total_files: usize,
    pub intact_files: usize,
    pub missing_files: usize,
    pub corrupted_files: usize,
    pub repair_download_bytes: u64,
    pub broken_filenames: Vec<String>,
}

/// Shared cancellation & pause controller for an active download task.
#[derive(Debug, Clone)]
pub struct DownloadController {
    pub paused: Arc<AtomicBool>,
    pub cancelled: Arc<AtomicBool>,
    pub speed_limit_bps: Arc<AtomicU64>,
}

impl DownloadController {
    pub fn new(speed_limit_mbps: u32) -> Self {
        let bps = (speed_limit_mbps as u64) * 1024 * 1024;
        Self {
            paused: Arc::new(AtomicBool::new(false)),
            cancelled: Arc::new(AtomicBool::new(false)),
            speed_limit_bps: Arc::new(AtomicU64::new(bps)),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Relaxed)
    }

    pub async fn wait_if_paused(&self) -> Result<()> {
        while self.is_paused() {
            if self.is_cancelled() {
                return Err(LauncherError::Cancelled);
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        if self.is_cancelled() {
            return Err(LauncherError::Cancelled);
        }
        Ok(())
    }
}

// ── Internal Delta Plan Data Structures ──────────────────────────────────────

#[derive(Debug, Clone)]
struct LocalPartSource {
    old_filename: String,
    file_offset: u64,
    chunk_offset: u32,
    size: u32,
}

#[derive(Debug, Clone)]
pub(crate) enum PartSource {
    LocalDisk {
        source_filename: String,
        source_file_offset: u64,
        size: u32,
    },
    CdnChunk {
        guid: ChunkGuid,
        chunk_offset: u32,
        size: u32,
    },
}

#[derive(Debug, Clone)]
pub(crate) struct PlannedFileWrite {
    manifest_file: FileManifest,
    parts: Vec<PartSource>,
    /// Number of leading `manifest_file.chunk_parts` already safely written in `<file>.nexus_tmp`.
    resume_from_part: usize,
    /// Exact byte offset in `<file>.nexus_tmp` corresponding to `resume_from_part`.
    resume_written_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct DeltaPlan {
    pub is_update: bool,
    pub old_build_version: Option<String>,
    pub new_build_version: String,
    pub total_files: usize,
    pub unchanged_files: usize,
    pub(crate) files_to_write: Vec<PlannedFileWrite>,
    pub files_to_remove: Vec<String>,
    pub chunks_to_download: HashSet<ChunkGuid>,
    pub download_bytes: u64,
    pub reused_bytes: u64,
    pub disk_write_bytes: u64,
    pub removed_bytes: u64,
    pub final_install_size_bytes: u64,
    pub peak_extra_disk_bytes: u64,
}

// ── Fetch Remote v2 Manifest + CDN Mirrors ───────────────────────────────────

pub async fn fetch_remote_manifest(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    namespace: &str,
    catalog_item_id: &str,
    app_name: &str,
) -> Result<RemoteManifestBundle> {
    let launcher_token = ensure_launcher_token(http, account, false).await?;
    let url = format!(
        "{LAUNCHER_SERVICE_HOST}/launcher/api/public/assets/v2/platform/Windows/namespace/{namespace}/catalogItem/{catalog_item_id}/app/{app_name}/label/Live"
    );

    let resp = http
        .get(&url)
        .header("Authorization", format!("Bearer {launcher_token}"))
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Oyun manifest bilgisi alınamadı: {text}"),
        });
    }

    let body: Value = resp.json().await?;
    let manifests_arr = body
        .pointer("/elements/0/manifests")
        .and_then(|v| v.as_array())
        .ok_or_else(|| {
            LauncherError::Manifest("Epic yanıtında manifest URL listesi bulunamadı.".into())
        })?;

    let mut manifest_download_urls: Vec<(i32, String, CdnMirror)> = Vec::new();
    for entry in manifests_arr {
        let Some(uri) = entry.get("uri").and_then(|v| v.as_str()) else {
            continue;
        };
        let mut qparams: Vec<(String, String)> = Vec::new();
        if let Some(qarr) = entry.get("queryParams").and_then(|v| v.as_array()) {
            for q in qarr {
                if let (Some(n), Some(v)) = (
                    q.get("name").and_then(|x| x.as_str()),
                    q.get("value").and_then(|x| x.as_str()),
                ) {
                    qparams.push((n.to_string(), v.to_string()));
                }
            }
        }
        let mut full_uri = uri.to_string();
        if !qparams.is_empty() {
            let qs: Vec<String> = qparams.iter().map(|(k, v)| format!("{k}={v}")).collect();
            if full_uri.contains('?') {
                full_uri.push('&');
            } else {
                full_uri.push('?');
            }
            full_uri.push_str(&qs.join("&"));
        }

        let base_url = uri
            .rsplit_once('/')
            .map(|(prefix, _)| prefix.to_string())
            .unwrap_or_else(|| uri.to_string());

        let lower = uri.to_lowercase();
        let priority = if lower.contains("fastly") {
            0
        } else if lower.contains("cloudflare") {
            1
        } else if lower.contains("epicgames") {
            2
        } else if lower.contains("akamai") {
            3
        } else {
            4
        };

        manifest_download_urls.push((
            priority,
            full_uri,
            CdnMirror {
                base_url,
                query_params: qparams,
            },
        ));
    }

    manifest_download_urls.sort_by_key(|(prio, _, _)| *prio);
    if manifest_download_urls.is_empty() {
        return Err(LauncherError::Manifest(
            "Kullanılabilir CDN manifest bağlantısı bulunamadı.".into(),
        ));
    }

    let mirrors: Vec<CdnMirror> = manifest_download_urls
        .iter()
        .map(|(_, _, m)| m.clone())
        .collect();

    // Parse optional official Epic `.sdmeta` URLs from `elements[0].selectiveDownload`
    let mut sd_meta_urls: Vec<String> = Vec::new();
    if let Some(sd_arr) = body
        .pointer("/elements/0/selectiveDownload")
        .and_then(|v| v.as_array())
    {
        for entry in sd_arr {
            let Some(uri) = entry.get("uri").and_then(|v| v.as_str()) else {
                continue;
            };
            let mut full = uri.to_string();
            if let Some(qarr) = entry.get("queryParams").and_then(|v| v.as_array()) {
                let qs: Vec<String> = qarr
                    .iter()
                    .filter_map(|q| {
                        Some(format!(
                            "{}={}",
                            q.get("name")?.as_str()?,
                            q.get("value")?.as_str()?
                        ))
                    })
                    .collect();
                if !qs.is_empty() {
                    full.push(if full.contains('?') { '&' } else { '?' });
                    full.push_str(&qs.join("&"));
                }
            }
            sd_meta_urls.push(full);
        }
    }

    // Fetch official `.sdmeta` (best-effort across all provided signed URLs)
    let mut sd_meta: Option<Value> = None;
    for sd_url in &sd_meta_urls {
        if let Ok(r) = http
            .get(sd_url)
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            if r.status().is_success() {
                if let Ok(parsed) = r.json::<Value>().await {
                    sd_meta = Some(parsed);
                    break;
                }
            }
        }
    }

    let expected_manifest_sha = body
        .pointer("/elements/0/hash")
        .and_then(|v| v.as_str())
        .map(|s| s.to_lowercase());

    let mut last_err = None;
    for (_, full_uri, _) in &manifest_download_urls {
        match http.get(full_uri).send().await {
            Ok(r) if r.status().is_success() => {
                let raw_bytes = r.bytes().await?.to_vec();
                if let Some(ref expected) = expected_manifest_sha {
                    if expected.len() == 40 {
                        let actual = hex::encode(Sha1::digest(&raw_bytes));
                        if actual != *expected {
                            last_err = Some("Manifest SHA-1 eşleşmedi".into());
                            continue;
                        }
                    }
                }
                let manifest = Manifest::parse(&raw_bytes)?;
                return Ok(RemoteManifestBundle {
                    raw_bytes,
                    manifest,
                    mirrors,
                    sd_meta,
                    delta_merged_from: None,
                });
            }
            Ok(r) => {
                last_err = Some(format!("HTTP {}", r.status().as_u16()));
            }
            Err(e) => {
                last_err = Some(e.to_string());
            }
        }
    }

    Err(LauncherError::Manifest(format!(
        "Manifest hiçbir CDN sunucusundan indirilemedi: {}",
        last_err.unwrap_or_default()
    )))
}

/// Loads the freshest matching local installed manifest (comparing `<install_dir>/.egstore`
/// and Nexus manifest cache by modification time so external official EGL updates always win).
pub fn load_local_installed_manifest(
    storage: &StorageManager,
    app_name: &str,
    install_dir: &Path,
) -> Option<Manifest> {
    let eg_manifest = find_egstore_manifest_for_app(install_dir, app_name, None);
    let cached = storage.manifest_cache_path(app_name);
    let cached_valid = cached.is_file() && manifest_matches_app(&cached, app_name) != Some(false);

    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    if let Some(p) = eg_manifest {
        let mtime = fs::metadata(&p)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        candidates.push((mtime, p));
    }
    if cached_valid {
        let mtime = fs::metadata(&cached)
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        candidates.push((mtime, cached));
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));

    for (_, p) in candidates {
        if let Ok(bytes) = fs::read(&p) {
            if let Ok(m) = Manifest::parse(&bytes) {
                if m.meta.app_name.is_empty() || m.meta.app_name.eq_ignore_ascii_case(app_name) {
                    return Some(m);
                }
            }
        }
    }
    None
}

/// Computes the exact chunk-level delta plan between `old_manifest` (existing files on disk)
/// and `new_manifest` filtered by `selected_tags`.
///
/// Guarantees:
/// - Unchanged files are 100% skipped (0 download, 0 write).
/// - Modified files reuse EVERY chunk slice already present on disk (same-file or cross-file).
/// - Only genuinely new/missing chunks are marked for CDN download (deduplicated!).
/// - Obsolete / unchecked SDL files are marked for removal (zero disk bloat!).
pub fn compute_delta_plan(
    new_manifest: &Manifest,
    old_manifest: Option<&Manifest>,
    install_dir: &Path,
    selected_tags: &HashSet<String>,
    verify_unchanged_sha: bool,
) -> Result<DeltaPlan> {
    let target_files = new_manifest.files_for_tags(selected_tags);
    let target_filenames: HashSet<&str> = target_files.iter().map(|f| f.filename.as_str()).collect();

    let mut old_files_map: HashMap<&str, &FileManifest> = HashMap::new();
    let mut local_chunk_index: HashMap<ChunkGuid, Vec<LocalPartSource>> = HashMap::new();

    let dir_exists = install_dir.is_dir();

    // When repairing / verifying hashes (`verify_unchanged_sha == true`), verify all target files
    // in parallel across CPU cores first so repair is both fast and NEVER reuses corrupted bytes.
    let verified_intact: Option<HashSet<String>> = if dir_exists && verify_unchanged_sha {
        let intact_set: HashSet<String> = target_files
            .par_iter()
            .filter_map(|nf| {
                let disk_path = safe_join_install_path(install_dir, &nf.filename).ok()?;
                let meta = fs::metadata(&disk_path).ok()?;
                if !meta.is_file() || meta.len() != nf.file_size {
                    return None;
                }
                if nf.file_size == 0 {
                    return Some(nf.filename.clone());
                }
                let actual_sha = compute_file_sha1(&disk_path).ok()?;
                if actual_sha == nf.sha_hash {
                    Some(nf.filename.clone())
                } else {
                    None
                }
            })
            .collect();
        Some(intact_set)
    } else {
        None
    };

    if dir_exists {
        if let Some(old_m) = old_manifest {
            for of in &old_m.files {
                old_files_map.insert(of.filename.as_str(), of);
                if let Some(ref intact_set) = verified_intact {
                    if !intact_set.contains(of.filename.as_str()) {
                        continue;
                    }
                }
                if let Ok(disk_path) = safe_join_install_path(install_dir, &of.filename) {
                    if let Ok(meta) = fs::metadata(&disk_path) {
                        if meta.is_file() && meta.len() == of.file_size {
                            for part in &of.chunk_parts {
                                local_chunk_index.entry(part.guid).or_default().push(
                                    LocalPartSource {
                                        old_filename: of.filename.clone(),
                                        file_offset: part.file_offset,
                                        chunk_offset: part.offset,
                                        size: part.size,
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    let mut unchanged_files = 0usize;
    let mut files_to_write: Vec<PlannedFileWrite> = Vec::new();
    let mut chunks_to_download: HashSet<ChunkGuid> = HashSet::new();
    let mut reused_bytes = 0_u64;
    let mut disk_write_bytes = 0_u64;
    let mut final_install_size_bytes = 0_u64;
    let mut largest_modified_file = 0_u64;

    for nf in &target_files {
        final_install_size_bytes += nf.file_size;

        let disk_path = safe_join_install_path(install_dir, &nf.filename)?;
        let (resume_from_part, resume_written_bytes) = if dir_exists {
            if let Some(ref intact_set) = verified_intact {
                if intact_set.contains(nf.filename.as_str()) {
                    unchanged_files += 1;
                    continue;
                }
            } else {
                let disk_meta = fs::metadata(&disk_path).ok();
                let disk_size_matches = disk_meta
                    .as_ref()
                    .map(|m| m.is_file() && m.len() == nf.file_size)
                    .unwrap_or(false);

                // Fast skip if file is unchanged according to old manifest + disk size
                if disk_size_matches {
                    let old_sha_matches = old_files_map
                        .get(nf.filename.as_str())
                        .map(|of| of.sha_hash == nf.sha_hash)
                        .unwrap_or(false);

                    if old_sha_matches {
                        unchanged_files += 1;
                        continue;
                    }
                    if old_manifest.is_none() && nf.file_size > 0 {
                        if let Ok(actual_sha) = compute_file_sha1(&disk_path) {
                            if actual_sha == nf.sha_hash {
                                unchanged_files += 1;
                                continue;
                            }
                        }
                    } else if nf.file_size == 0 && disk_path.exists() {
                        unchanged_files += 1;
                        continue;
                    }
                }
            }

            // Check if a mid-file `.nexus_tmp` + `.nexus_resume` checkpoint already exists on disk!
            let cp = load_valid_file_checkpoint(&disk_path, nf, &new_manifest.meta.build_id)
                .unwrap_or((0, 0));
            if cp.1 > 0 {
                reused_bytes += cp.1;
            }
            cp
        } else {
            (0, 0)
        };

        // File is new or modified: resolve EVERY remaining ChunkPart individually!
        let remaining_parts = &nf.chunk_parts[resume_from_part..];
        let mut planned_parts = Vec::with_capacity(remaining_parts.len());
        for part in remaining_parts {
            let mut found_local = None;
            if let Some(candidates) = local_chunk_index.get(&part.guid) {
                // Prefer reusing from the SAME file first (zero staging overhead!)
                let mut best: Option<&LocalPartSource> = None;
                for cand in candidates {
                    let covers = cand.chunk_offset <= part.offset
                        && (cand.chunk_offset as u64 + cand.size as u64)
                            >= (part.offset as u64 + part.size as u64);
                    if covers {
                        if cand.old_filename == nf.filename {
                            best = Some(cand);
                            break;
                        }
                        if best.is_none() {
                            best = Some(cand);
                        }
                    }
                }
                if let Some(cand) = best {
                    let delta = (part.offset - cand.chunk_offset) as u64;
                    found_local = Some(PartSource::LocalDisk {
                        source_filename: cand.old_filename.clone(),
                        source_file_offset: cand.file_offset + delta,
                        size: part.size,
                    });
                }
            }

            if let Some(local_src) = found_local {
                reused_bytes += part.size as u64;
                planned_parts.push(local_src);
            } else {
                chunks_to_download.insert(part.guid);
                planned_parts.push(PartSource::CdnChunk {
                    guid: part.guid,
                    chunk_offset: part.offset,
                    size: part.size,
                });
            }
        }

        let remaining_write = nf.file_size.saturating_sub(resume_written_bytes);
        disk_write_bytes += remaining_write;
        if remaining_write > largest_modified_file {
            largest_modified_file = remaining_write;
        }
        files_to_write.push(PlannedFileWrite {
            manifest_file: (*nf).clone(),
            parts: planned_parts,
            resume_from_part,
            resume_written_bytes,
        });
    }

    // Identify orphaned / removed / unchecked SDL files to delete cleanly
    let mut files_to_remove: Vec<String> = Vec::new();
    let mut removed_seen: HashSet<String> = HashSet::new();
    let mut removed_bytes = 0_u64;

    if dir_exists {
        if let Some(old_m) = old_manifest {
            for of in &old_m.files {
                if !target_filenames.contains(of.filename.as_str()) {
                    if let Ok(p) = safe_join_install_path(install_dir, &of.filename) {
                        if let Ok(meta) = fs::metadata(&p) {
                            if meta.is_file() && removed_seen.insert(of.filename.clone()) {
                                removed_bytes += meta.len();
                                files_to_remove.push(of.filename.clone());
                            }
                        }
                    }
                }
            }
        }
        // Also clean up any files from `new_manifest` whose SDL tag was unchecked by the user!
        for nf in &new_manifest.files {
            if !target_filenames.contains(nf.filename.as_str()) {
                if let Ok(p) = safe_join_install_path(install_dir, &nf.filename) {
                    if let Ok(meta) = fs::metadata(&p) {
                        if meta.is_file() && removed_seen.insert(nf.filename.clone()) {
                            removed_bytes += meta.len();
                            files_to_remove.push(nf.filename.clone());
                        }
                    }
                }
            }
        }
    }

    // Compute exact compressed download size (deduplicated across all files!)
    let download_bytes: u64 = chunks_to_download
        .iter()
        .filter_map(|g| new_manifest.chunks.get(g))
        .map(|c| c.file_size)
        .sum();

    // Estimate cross-file staged bytes for accurate peak extra disk calculation
    let written_or_removed_set: HashSet<&str> = files_to_write
        .iter()
        .map(|f| f.manifest_file.filename.as_str())
        .chain(files_to_remove.iter().map(|s| s.as_str()))
        .collect();
    let mut cross_file_stage_bytes = 0_u64;
    for fw in &files_to_write {
        for p in &fw.parts {
            if let PartSource::LocalDisk {
                source_filename,
                size,
                ..
            } = p
            {
                if source_filename != &fw.manifest_file.filename
                    && written_or_removed_set.contains(source_filename.as_str())
                {
                    cross_file_stage_bytes += *size as u64;
                }
            }
        }
    }

    let is_update = old_manifest.is_some() || unchanged_files > 0 || reused_bytes > 0;
    Ok(DeltaPlan {
        is_update,
        old_build_version: old_manifest.map(|m| m.meta.build_version.clone()),
        new_build_version: new_manifest.meta.build_version.clone(),
        total_files: target_files.len(),
        unchanged_files,
        files_to_write,
        files_to_remove,
        chunks_to_download,
        download_bytes,
        reused_bytes,
        disk_write_bytes,
        removed_bytes,
        final_install_size_bytes,
        peak_extra_disk_bytes: largest_modified_file + cross_file_stage_bytes,
    })
}

/// Fetches Epic's official binary Delta Manifest (`:base/Deltas/:newBuildId/:oldBuildId.delta`)
/// and merges its old-build-aware chunk mappings into `new_manifest`.
///
/// This dramatically reduces patch download sizes (e.g., 3 GB instead of 12+ GB for Fortnite updates)
/// by remapping shifted pak chunks back onto chunks already present on disk!
pub async fn fetch_and_merge_delta_manifest(
    http: &reqwest::Client,
    mirrors: &[CdnMirror],
    new_manifest: &Manifest,
    old_build_id: &str,
) -> Option<Manifest> {
    let new_build_id = new_manifest.meta.build_id.trim();
    let old_id = old_build_id.trim();
    if new_build_id.is_empty() || old_id.is_empty() || new_build_id == old_id {
        return None;
    }

    let rel_path = format!("Deltas/{new_build_id}/{old_id}.delta");
    for mirror in mirrors {
        for include_query in [false, true] {
            let url = mirror.build_chunk_url(&rel_path, include_query);
            let Ok(resp) = http
                .get(&url)
                .timeout(Duration::from_secs(30))
                .send()
                .await
            else {
                continue;
            };
            if resp.status().is_success() {
                if let Ok(bytes) = resp.bytes().await {
                    if let Ok(delta) = Manifest::parse(&bytes) {
                        return Some(merge_delta_manifest(new_manifest, &delta));
                    }
                }
            }
            if !include_query && mirror.query_params.is_empty() {
                break;
            }
        }
    }
    None
}

/// Pure merge of an Epic Delta Manifest into a target Full Manifest.
/// For every file whose `filename` and `sha_hash` match, replaces `chunk_parts` with the
/// delta's old-chunk-referencing parts (while preserving `install_tags` from `new_manifest`)
/// and adds any extra chunk definitions from `delta` into `merged.chunks`.
pub fn merge_delta_manifest(new_manifest: &Manifest, delta: &Manifest) -> Manifest {
    let delta_files: HashMap<&str, &FileManifest> = delta
        .files
        .iter()
        .map(|f| (f.filename.as_str(), f))
        .collect();

    let mut merged = new_manifest.clone();
    for f in &mut merged.files {
        if let Some(df) = delta_files.get(f.filename.as_str()) {
            if df.sha_hash == f.sha_hash && !df.chunk_parts.is_empty() {
                f.chunk_parts = df.chunk_parts.clone();
                f.file_size = df.file_size;
            }
        }
    }
    for (guid, info) in &delta.chunks {
        merged.chunks.entry(*guid).or_insert_with(|| info.clone());
    }
    merged
}

/// Queries free disk space available to the current user on the volume containing `install_dir`.
pub fn get_available_disk_space(install_dir: &Path) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

        let mut probe = install_dir.to_path_buf();
        while !probe.exists() {
            if !probe.pop() {
                break;
            }
        }
        let target_str = if probe.exists() {
            probe.to_string_lossy().to_string()
        } else {
            // Fallback to drive root like `C:\`
            let s = install_dir.to_string_lossy();
            if s.len() >= 2 && s.as_bytes()[1] == b':' {
                format!("{}\\", &s[..2])
            } else {
                return None;
            }
        };

        let wide: Vec<u16> = std::ffi::OsStr::new(&target_str)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut free_avail = 0_u64;
        let mut total = 0_u64;
        let mut total_free = 0_u64;
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free_avail,
                &mut total,
                &mut total_free,
            )
        };
        if ok != 0 {
            Some(free_avail)
        } else {
            None
        }
    }
    #[cfg(not(windows))]
    {
        let _ = install_dir;
        None
    }
}

/// High-level pre-flight analysis used by the UI Install/Update modal.
/// Accepts an optional cached `RemoteManifestBundle` so toggling components in the modal is instant!
pub async fn analyze_game_install(
    http: &reqwest::Client,
    storage: &StorageManager,
    account: &mut StoredAccount,
    namespace: &str,
    catalog_item_id: &str,
    app_name: &str,
    title: &str,
    install_dir: &Path,
    override_tags: Option<Vec<String>>,
    previous_tags: Option<&[String]>,
    cached_bundle: Option<RemoteManifestBundle>,
) -> Result<(InstallAnalysis, RemoteManifestBundle)> {
    let mut bundle = match cached_bundle {
        Some(b) => b,
        None => fetch_remote_manifest(http, account, namespace, catalog_item_id, app_name).await?,
    };
    let existing_dir_opt = if install_dir.is_dir() {
        Some(install_dir)
    } else {
        None
    };

    let (sdl_components, selected_tags_set) = build_and_resolve_sdl(
        http,
        app_name,
        &bundle.manifest,
        bundle.sd_meta.as_ref(),
        existing_dir_opt,
        previous_tags,
        override_tags.as_deref(),
    )
    .await;

    let old_manifest = load_local_installed_manifest(storage, app_name, install_dir);
    let mut used_delta_manifest = bundle.delta_merged_from.is_some();

    // Attempt Epic official `.delta` manifest merge when updating between builds
    if let Some(ref old_m) = old_manifest {
        let old_bid = old_m.meta.build_id.as_str();
        if !old_bid.is_empty()
            && old_bid != bundle.manifest.meta.build_id
            && bundle.delta_merged_from.as_deref() != Some(old_bid)
        {
            if let Some(merged) =
                fetch_and_merge_delta_manifest(http, &bundle.mirrors, &bundle.manifest, old_bid)
                    .await
            {
                bundle.manifest = merged;
                bundle.delta_merged_from = Some(old_bid.to_string());
                used_delta_manifest = true;
            }
        }
    }

    let plan = compute_delta_plan(
        &bundle.manifest,
        old_manifest.as_ref(),
        install_dir,
        &selected_tags_set,
        false,
    )?;

    let mut selected_tags: Vec<String> = selected_tags_set.into_iter().collect();
    selected_tags.sort();

    let available_disk_bytes = get_available_disk_space(install_dir);

    let analysis = InstallAnalysis {
        app_name: app_name.to_string(),
        catalog_item_id: catalog_item_id.to_string(),
        namespace: namespace.to_string(),
        title: title.to_string(),
        is_update: plan.is_update,
        old_build_version: plan.old_build_version,
        new_build_version: plan.new_build_version,
        install_dir: install_dir.to_string_lossy().to_string(),
        total_files: plan.total_files,
        unchanged_files: plan.unchanged_files,
        modified_or_new_files: plan.files_to_write.len(),
        removed_files: plan.files_to_remove.len(),
        download_bytes: plan.download_bytes,
        reused_bytes: plan.reused_bytes,
        disk_write_bytes: plan.disk_write_bytes,
        removed_bytes: plan.removed_bytes,
        final_install_size_bytes: plan.final_install_size_bytes,
        peak_extra_disk_bytes: plan.peak_extra_disk_bytes,
        available_disk_bytes,
        used_delta_manifest,
        sdl_components,
        selected_tags,
    };

    Ok((analysis, bundle))
}

/// Executes a `DeltaPlan` with:
/// - Parallel multi-CDN chunk downloads with failover & retry
/// - Zero-bloat streaming file assembly with bounded RAM cache (refcount eviction)
/// - Same-file self-reuse directly from existing file -> `.nexus_tmp` -> atomic replace
/// - Automatic self-healing if any reused local disk byte fails final SHA-1 check
/// - Immediate orphan & deselected SDL file cleanup + `.nexus_staging` teardown
/// - `.egstore` + `LauncherInstalled.dat` sync
#[allow(clippy::too_many_arguments)]
pub async fn execute_delta_plan<F>(
    cdn_http: &reqwest::Client,
    storage: &StorageManager,
    bundle: &RemoteManifestBundle,
    plan: &DeltaPlan,
    app_name: &str,
    catalog_item_id: &str,
    namespace: &str,
    title: &str,
    install_dir: &Path,
    selected_tags: &[String],
    max_workers: usize,
    sync_egl: bool,
    display_totals: Option<(u64, u64, usize)>,
    controller: &DownloadController,
    mut on_progress: F,
) -> Result<InstalledGame>
where
    F: FnMut(DownloadProgressEvent),
{
    let dir_existed_before = install_dir.is_dir();
    if let Err(e) = fs::create_dir_all(install_dir) {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            return Err(LauncherError::Download(format!(
                "Kurulum klasörüne yazma izni yok ({}). C:\\Program Files yönetici izni gerektirir; lütfen yazılabilir bir klasör seçin.",
                install_dir.display()
            )));
        }
        return Err(e.into());
    }
    let staging_dir = install_dir.join(".nexus_staging");

    // Preserve seamless progress percentage when resuming an interrupted download/update
    let (total_dl_disp, dl_offset, total_wr_disp, wr_offset, total_files_disp, files_offset) =
        if let Some((orig_dl, orig_wr, orig_files)) = display_totals {
            let t_dl = orig_dl.max(plan.download_bytes);
            let t_wr = orig_wr.max(plan.disk_write_bytes);
            let t_f = orig_files.max(plan.files_to_write.len());
            (
                t_dl,
                t_dl.saturating_sub(plan.download_bytes),
                t_wr,
                t_wr.saturating_sub(plan.disk_write_bytes),
                t_f,
                t_f.saturating_sub(plan.files_to_write.len()),
            )
        } else {
            (
                plan.download_bytes,
                0,
                plan.disk_write_bytes,
                0,
                plan.files_to_write.len(),
                0,
            )
        };

    let emit = |cb: &mut F,
                phase: &str,
                status_text: String,
                session_dl: u64,
                session_wr: u64,
                dl_spd: u64,
                wr_spd: u64,
                session_done_files: usize,
                curr_file: String| {
        let eta = if dl_spd > 0 && plan.download_bytes > session_dl {
            Some((plan.download_bytes - session_dl) / dl_spd)
        } else {
            None
        };
        cb(DownloadProgressEvent {
            app_name: app_name.to_string(),
            title: title.to_string(),
            phase: phase.to_string(),
            status_text,
            downloaded_bytes: (dl_offset + session_dl).min(total_dl_disp),
            total_download_bytes: total_dl_disp,
            written_bytes: (wr_offset + session_wr).min(total_wr_disp),
            total_write_bytes: total_wr_disp,
            reused_bytes: plan.reused_bytes,
            download_speed_bps: dl_spd,
            disk_speed_bps: wr_spd,
            eta_seconds: eta,
            completed_files: (files_offset + session_done_files).min(total_files_disp),
            total_files: total_files_disp,
            current_file: curr_file,
            is_paused: controller.is_paused(),
            error: None,
        });
    };

    // ── Phase 1: Stage cross-file reused slices & delete safe orphans immediately ──
    let mut referenced_by_other: HashMap<String, Vec<(u64, u32)>> = HashMap::new();
    let written_or_removed: HashSet<&str> = plan
        .files_to_write
        .iter()
        .map(|f| f.manifest_file.filename.as_str())
        .chain(plan.files_to_remove.iter().map(|s| s.as_str()))
        .collect();

    for fw in &plan.files_to_write {
        for part in &fw.parts {
            if let PartSource::LocalDisk {
                source_filename,
                source_file_offset,
                size,
            } = part
            {
                if source_filename != &fw.manifest_file.filename
                    && written_or_removed.contains(source_filename.as_str())
                {
                    referenced_by_other
                        .entry(source_filename.clone())
                        .or_default()
                        .push((*source_file_offset, *size));
                }
            }
        }
    }

    // Delete orphans that are NOT referenced by any cross-file reuse right away (frees space early!)
    let mut deferred_removals: Vec<String> = Vec::new();
    for rem in &plan.files_to_remove {
        if referenced_by_other.contains_key(rem) {
            deferred_removals.push(rem.clone());
        } else if let Ok(p) = safe_join_install_path(install_dir, rem) {
            let _ = fs::remove_file(&p);
        }
    }

    // Stage cross-file slices (if any) with refcounts so each staged file is deleted as soon as consumed
    let mut staged_slice_map: HashMap<(String, u64, u32), (PathBuf, usize)> = HashMap::new();
    if !referenced_by_other.is_empty() {
        emit(
            &mut on_progress,
            "staging",
            "Diskteki mevcut bloklar hazırlanıyor...".into(),
            0,
            0,
            0,
            0,
            0,
            String::new(),
        );
        fs::create_dir_all(&staging_dir)?;
        let mut stage_counter = 0_u64;
        for (src_name, slices) in &referenced_by_other {
            controller.wait_if_paused().await?;
            let src_path = safe_join_install_path(install_dir, src_name)?;
            let Ok(mut src_file) = File::open(&src_path) else {
                continue;
            };
            for &(offset, size) in slices {
                let key = (src_name.clone(), offset, size);
                if let Some(entry) = staged_slice_map.get_mut(&key) {
                    entry.1 += 1;
                    continue;
                }
                if src_file.seek(SeekFrom::Start(offset)).is_ok() {
                    let mut buf = vec![0u8; size as usize];
                    if src_file.read_exact(&mut buf).is_ok() {
                        stage_counter += 1;
                        let part_path = staging_dir.join(format!("s_{stage_counter}.bin"));
                        fs::write(&part_path, &buf)?;
                        staged_slice_map.insert(key, (part_path, 1));
                    }
                }
            }
        }
        // Now deferred removals can ALSO be deleted immediately!
        for rem in &deferred_removals {
            if let Ok(p) = safe_join_install_path(install_dir, rem) {
                let _ = fs::remove_file(&p);
            }
        }
    }

    // ── Phase 2: Continuous Pipelined Producer–Consumer (Zero Batch Barriers!) ──
    let mut chunk_uses: HashMap<ChunkGuid, usize> = HashMap::new();
    let mut ordered_chunks: Vec<(ChunkGuid, crate::epic::manifest::ChunkInfo)> = Vec::new();
    let mut seen_ordered: HashSet<ChunkGuid> = HashSet::new();

    for fw in &plan.files_to_write {
        for part in &fw.parts {
            if let PartSource::CdnChunk { guid, .. } = part {
                *chunk_uses.entry(*guid).or_insert(0) += 1;
                if seen_ordered.insert(*guid) {
                    let info = bundle.manifest.chunks.get(guid).cloned().ok_or_else(|| {
                        LauncherError::Download(format!(
                            "Manifest içinde chunk bulunamadı: {}",
                            guid.to_hex_upper()
                        ))
                    })?;
                    ordered_chunks.push((*guid, info));
                }
            }
        }
    }

    let workers = max_workers.clamp(2, 24);
    let lookahead = (workers * 2).clamp(24, 48);
    let feature_level = bundle.manifest.meta.feature_level;
    let mirror_pool = Arc::new(MirrorPool::new(bundle.mirrors.clone()));
    let rate_limiter = Arc::new(SmoothRateLimiter::new());

    // Live atomic telemetry shared across producer, consumer, and 300ms smoothed UI ticker
    let live_wire_dl = Arc::new(AtomicU64::new(0));
    let live_prog_dl = Arc::new(AtomicU64::new(0));
    let live_wr_bytes = Arc::new(AtomicU64::new(0));
    let completed_files_atomic = Arc::new(AtomicUsize::new(0));
    let current_file_shared = Arc::new(SyncMutex::new(String::new()));
    let status_text_shared = Arc::new(SyncMutex::new("İndirme başlatılıyor...".to_string()));

    let (tx, mut rx) = mpsc::channel::<Result<(ChunkGuid, Vec<u8>)>>(32);

    // 1. Network Producer Task: continuously saturates `workers` HTTP/1.1 keep-alive connections
    //    with FIFO lookahead ordering (zero stop-and-wait batch stalls, mathematically deadlock-free).
    let producer_handle = {
        let cdn_client = cdn_http.clone();
        let pool_ref = mirror_pool.clone();
        let ctrl_ref = controller.clone();
        let wire_ref = live_wire_dl.clone();
        let prog_ref = live_prog_dl.clone();
        let limiter_ref = rate_limiter.clone();
        let sem = Arc::new(Semaphore::new(workers));

        tokio::spawn(async move {
            let mut s = stream::iter(ordered_chunks)
                .map(move |(guid, info)| {
                    let client = cdn_client.clone();
                    let pool = pool_ref.clone();
                    let ctrl = ctrl_ref.clone();
                    let wire = wire_ref.clone();
                    let prog = prog_ref.clone();
                    let limiter = limiter_ref.clone();
                    let sem_ref = sem.clone();
                    async move {
                        ctrl.wait_if_paused().await?;
                        let _permit = sem_ref
                            .acquire_owned()
                            .await
                            .map_err(|_| LauncherError::Cancelled)?;
                        let expected_sha = if info.has_sha1() {
                            Some(info.sha_hash)
                        } else {
                            None
                        };
                        let rel_path = info.cdn_relative_path(feature_level);
                        let data = download_and_verify_chunk_with_failover(
                            &client,
                            &pool,
                            &rel_path,
                            guid,
                            expected_sha,
                            &ctrl,
                            &wire,
                            &prog,
                            &limiter,
                        )
                        .await?;
                        Ok::<(ChunkGuid, Vec<u8>), LauncherError>((guid, data))
                    }
                })
                .buffered(lookahead);

            while let Some(res) = s.next().await {
                let is_err = res.is_err();
                if tx.send(res).await.is_err() || is_err {
                    break;
                }
            }
        })
    };

    // Snapshot which target files did NOT exist before this job started so an explicit user
    // Cancel can roll back newly created files and immediately reclaim 100% of disk space
    // without ever touching pre-existing installed game files.
    let preexisting_absent_files: Vec<PathBuf> = plan
        .files_to_write
        .iter()
        .filter_map(|fw| {
            let p = safe_join_install_path(install_dir, &fw.manifest_file.filename).ok()?;
            if !dir_existed_before || !p.exists() {
                Some(p)
            } else {
                None
            }
        })
        .collect();

    // Immediately switch UI out of "Hazırlanıyor %0" with exact manifest totals!
    emit(
        &mut on_progress,
        "downloading",
        "CDN bağlantısı kuruluyor...".into(),
        0,
        0,
        0,
        0,
        0,
        String::new(),
    );

    // 2. Dedicated Blocking Disk Assembler Thread: streams chunks directly to `<file>.nexus_tmp`
    //    while computing SHA-1 on the fly so disk I/O never stalls network reads!
    let consumer_handle = {
        let rt_handle = tokio::runtime::Handle::current();
        let files_to_write = plan.files_to_write.clone();
        let manifest_chunks = bundle.manifest.chunks.clone();
        let manifest_build_id = bundle.manifest.meta.build_id.clone();
        let install_dir_owned = install_dir.to_path_buf();
        let ctrl_ref = controller.clone();
        let cdn_client = cdn_http.clone();
        let pool_ref = mirror_pool.clone();
        let wire_ref = live_wire_dl.clone();
        let prog_ref = live_prog_dl.clone();
        let limiter_ref = rate_limiter.clone();
        let wr_ref = live_wr_bytes.clone();
        let done_files_ref = completed_files_atomic.clone();
        let curr_file_ref = current_file_shared.clone();
        let status_ref = status_text_shared.clone();
        let mut staged_map = staged_slice_map;

        tokio::task::spawn_blocking(move || -> Result<()> {
            let mut ram_cache: HashMap<ChunkGuid, Vec<u8>> = HashMap::new();
            let mut evicted_guids: HashSet<ChunkGuid> = HashSet::new();
            let mut copy_buf = vec![0u8; 256 * 1024];
            const MAX_RAM_CHUNKS: usize = 192;
            const CHECKPOINT_INTERVAL_BYTES: u64 = 16 * 1024 * 1024; // Save mid-file progress every 16 MiB

            for (file_idx, fw) in files_to_write.iter().enumerate() {
                wait_if_paused_blocking(&ctrl_ref)?;

                *curr_file_ref.lock() = fw.manifest_file.filename.clone();
                *status_ref.lock() = if fw.resume_from_part > 0 {
                    format!("Devam ediliyor: {}", fw.manifest_file.filename)
                } else {
                    format!("İndiriliyor: {}", fw.manifest_file.filename)
                };

                let target_path =
                    safe_join_install_path(&install_dir_owned, &fw.manifest_file.filename)?;
                if let Some(parent) = target_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                let tmp_path = temp_path_for(&target_path);
                let resume_path = resume_path_for(&target_path);
                let file_sha_hex = fw.manifest_file.sha_hex();

                let assemble_res: Result<bool> = (|| {
                    let mut hasher = Sha1::new();
                    let mut file_bytes_written = fw.resume_written_bytes;

                    // Resume existing partial `.nexus_tmp` file seamlessly (re-hashing saved prefix)
                    let out_file = if fw.resume_from_part > 0 && fw.resume_written_bytes > 0 {
                        let mut f = OpenOptions::new().read(true).write(true).open(&tmp_path)?;
                        f.set_len(fw.resume_written_bytes)?;
                        f.seek(SeekFrom::Start(0))?;
                        let mut to_hash = fw.resume_written_bytes;
                        while to_hash > 0 {
                            let take = (to_hash as usize).min(copy_buf.len());
                            f.read_exact(&mut copy_buf[..take])?;
                            hasher.update(&copy_buf[..take]);
                            to_hash -= take as u64;
                        }
                        f.seek(SeekFrom::Start(fw.resume_written_bytes))?;
                        f
                    } else {
                        let _ = fs::remove_file(&resume_path);
                        File::create(&tmp_path)?
                    };

                    let mut writer = BufWriter::with_capacity(1024 * 1024, out_file);
                    let mut open_readers: HashMap<String, File> = HashMap::new();
                    let mut bytes_since_checkpoint = 0_u64;

                    for (part_idx, part) in fw.parts.iter().enumerate() {
                        // Flush checkpoint if user clicked Pause so closing while paused keeps progress
                        if ctrl_ref.is_paused() && bytes_since_checkpoint > 0 {
                            let _ = writer.flush();
                            write_file_checkpoint(
                                &resume_path,
                                &FileResumeCheckpoint {
                                    build_id: manifest_build_id.clone(),
                                    filename: fw.manifest_file.filename.clone(),
                                    sha_hex: file_sha_hex.clone(),
                                    completed_parts: fw.resume_from_part + part_idx,
                                    written_bytes: file_bytes_written,
                                },
                            );
                            bytes_since_checkpoint = 0;
                        }
                        wait_if_paused_blocking(&ctrl_ref)?;
                        match part {
                            PartSource::LocalDisk {
                                source_filename,
                                source_file_offset,
                                size,
                            } => {
                                let key = (source_filename.clone(), *source_file_offset, *size);
                                if let Some((staged_path, uses)) = staged_map.get_mut(&key) {
                                    let data = fs::read(&*staged_path)?;
                                    if data.len() != *size as usize {
                                        return Ok(false);
                                    }
                                    writer.write_all(&data)?;
                                    hasher.update(&data);
                                    wr_ref.fetch_add(*size as u64, Ordering::Relaxed);
                                    file_bytes_written += *size as u64;
                                    bytes_since_checkpoint += *size as u64;
                                    *uses = uses.saturating_sub(1);
                                    if *uses == 0 {
                                        let _ = fs::remove_file(&*staged_path);
                                        staged_map.remove(&key);
                                    }
                                } else {
                                    if !open_readers.contains_key(source_filename) {
                                        let src_path = safe_join_install_path(
                                            &install_dir_owned,
                                            source_filename,
                                        )?;
                                        let Ok(f) = File::open(&src_path) else {
                                            return Ok(false);
                                        };
                                        open_readers.insert(source_filename.clone(), f);
                                    }
                                    let reader = open_readers.get_mut(source_filename).unwrap();
                                    if reader.seek(SeekFrom::Start(*source_file_offset)).is_err() {
                                        return Ok(false);
                                    }
                                    let mut remaining = *size as usize;
                                    while remaining > 0 {
                                        let take = remaining.min(copy_buf.len());
                                        if reader.read_exact(&mut copy_buf[..take]).is_err() {
                                            return Ok(false);
                                        }
                                        writer.write_all(&copy_buf[..take])?;
                                        hasher.update(&copy_buf[..take]);
                                        wr_ref.fetch_add(take as u64, Ordering::Relaxed);
                                        file_bytes_written += take as u64;
                                        bytes_since_checkpoint += take as u64;
                                        remaining -= take;
                                    }
                                }
                            }
                            PartSource::CdnChunk {
                                guid,
                                chunk_offset,
                                size,
                            } => {
                                // Receive from continuous network producer until `guid` arrives
                                if !ram_cache.contains_key(guid) {
                                    if evicted_guids.remove(guid) {
                                        let info =
                                            manifest_chunks.get(guid).ok_or_else(|| {
                                                LauncherError::Download(format!(
                                                    "Manifest içinde chunk bulunamadı: {}",
                                                    guid.to_hex_upper()
                                                ))
                                            })?;
                                        let exp_sha = if info.has_sha1() {
                                            Some(info.sha_hash)
                                        } else {
                                            None
                                        };
                                        let rel = info.cdn_relative_path(feature_level);
                                        let data = rt_handle.block_on(
                                            download_and_verify_chunk_with_failover(
                                                &cdn_client,
                                                &pool_ref,
                                                &rel,
                                                *guid,
                                                exp_sha,
                                                &ctrl_ref,
                                                &wire_ref,
                                                &prog_ref,
                                                &limiter_ref,
                                            ),
                                        )?;
                                        ram_cache.insert(*guid, data);
                                    } else {
                                        while !ram_cache.contains_key(guid) {
                                            wait_if_paused_blocking(&ctrl_ref)?;
                                            match rx.blocking_recv() {
                                                Some(Ok((recv_guid, data))) => {
                                                    ram_cache.insert(recv_guid, data);
                                                }
                                                Some(Err(e)) => return Err(e),
                                                None => {
                                                    return Err(LauncherError::Download(format!(
                                                        "Chunk akışı beklenmedik şekilde sonlandı: {}",
                                                        guid.to_hex_upper()
                                                    )));
                                                }
                                            }
                                        }
                                    }
                                }

                                let chunk_data = ram_cache.get(guid).unwrap();
                                let start = *chunk_offset as usize;
                                let end = start + (*size as usize);
                                if end > chunk_data.len() {
                                    return Ok(false);
                                }
                                let slice = &chunk_data[start..end];
                                writer.write_all(slice)?;
                                hasher.update(slice);
                                wr_ref.fetch_add(*size as u64, Ordering::Relaxed);
                                file_bytes_written += *size as u64;
                                bytes_since_checkpoint += *size as u64;

                                if let Some(cnt) = chunk_uses.get_mut(guid) {
                                    *cnt = cnt.saturating_sub(1);
                                    if *cnt == 0 {
                                        ram_cache.remove(guid);
                                    }
                                }

                                // Enforce hard RAM cap (~192 MiB) for far-apart cross-file shared chunks
                                if ram_cache.len() > MAX_RAM_CHUNKS {
                                    let keep_near: HashSet<ChunkGuid> = fw.parts[part_idx + 1..]
                                        .iter()
                                        .take(64)
                                        .filter_map(|p| match p {
                                            PartSource::CdnChunk { guid: g, .. } => Some(*g),
                                            _ => None,
                                        })
                                        .collect();
                                    let to_evict: Vec<ChunkGuid> = ram_cache
                                        .keys()
                                        .copied()
                                        .filter(|g| !keep_near.contains(g))
                                        .collect();
                                    for g in to_evict {
                                        ram_cache.remove(&g);
                                        if chunk_uses.get(&g).copied().unwrap_or(0) > 0 {
                                            evicted_guids.insert(g);
                                        }
                                    }
                                }
                            }
                        }

                        // Persist mid-file resume checkpoint every 16 MiB written
                        if bytes_since_checkpoint >= CHECKPOINT_INTERVAL_BYTES
                            && part_idx + 1 < fw.parts.len()
                        {
                            writer.flush()?;
                            write_file_checkpoint(
                                &resume_path,
                                &FileResumeCheckpoint {
                                    build_id: manifest_build_id.clone(),
                                    filename: fw.manifest_file.filename.clone(),
                                    sha_hex: file_sha_hex.clone(),
                                    completed_parts: fw.resume_from_part + part_idx + 1,
                                    written_bytes: file_bytes_written,
                                },
                            );
                            bytes_since_checkpoint = 0;
                        }
                    }

                    writer.flush()?;
                    drop(writer);
                    drop(open_readers);

                    let actual_sha: [u8; 20] = hasher.finalize().into();
                    let has_expected_sha = fw.manifest_file.sha_hash.iter().any(|&b| b != 0);
                    Ok(!has_expected_sha || actual_sha == fw.manifest_file.sha_hash)
                })();

                let mut assembled_ok = match assemble_res {
                    Ok(ok) => ok,
                    Err(e) => {
                        // Only remove partial `.nexus_tmp` + `.nexus_resume` on explicit user Cancel!
                        // On transient network errors, preserve the checkpoint so resuming picks right back up!
                        if matches!(e, LauncherError::Cancelled) {
                            let _ = fs::remove_file(&tmp_path);
                            let _ = fs::remove_file(&resume_path);
                        }
                        return Err(e);
                    }
                };

                // Self-healing fallback: if a locally reused disk byte or partial checkpoint failed SHA-1,
                // stream-reassemble purely from fresh verified CDN chunks.
                if !assembled_ok {
                    let _ = fs::remove_file(&tmp_path);
                    let _ = fs::remove_file(&resume_path);
                    *status_ref.lock() = format!("Onarılıyor: {}", fw.manifest_file.filename);
                    let heal_res: Result<bool> = (|| {
                        let out_file = File::create(&tmp_path)?;
                        let mut writer = BufWriter::with_capacity(1024 * 1024, out_file);
                        let mut hasher = Sha1::new();
                        let mut local_heal_cache: HashMap<ChunkGuid, Vec<u8>> = HashMap::new();
                        for (ci, cp) in fw.manifest_file.chunk_parts.iter().enumerate() {
                            wait_if_paused_blocking(&ctrl_ref)?;
                            let data_slice: Vec<u8> = if let Some(d) = ram_cache.get(&cp.guid) {
                                d.clone()
                            } else if let Some(d) = local_heal_cache.get(&cp.guid) {
                                d.clone()
                            } else {
                                let info = manifest_chunks.get(&cp.guid).ok_or_else(|| {
                                    LauncherError::Download(format!(
                                        "Onarım chunkı bulunamadı: {}",
                                        cp.guid.to_hex_upper()
                                    ))
                                })?;
                                let exp_sha = if info.has_sha1() {
                                    Some(info.sha_hash)
                                } else {
                                    None
                                };
                                let rel = info.cdn_relative_path(feature_level);
                                let d = rt_handle.block_on(
                                    download_and_verify_chunk_with_failover(
                                        &cdn_client,
                                        &pool_ref,
                                        &rel,
                                        cp.guid,
                                        exp_sha,
                                        &ctrl_ref,
                                        &wire_ref,
                                        &prog_ref,
                                        &limiter_ref,
                                    ),
                                )?;
                                let needed_again = fw.manifest_file.chunk_parts[ci + 1..]
                                    .iter()
                                    .any(|p| p.guid == cp.guid);
                                if needed_again {
                                    local_heal_cache.insert(cp.guid, d.clone());
                                }
                                d
                            };
                            let start = cp.offset as usize;
                            let end = start + (cp.size as usize);
                            if end > data_slice.len() {
                                return Ok(false);
                            }
                            let slice = &data_slice[start..end];
                            writer.write_all(slice)?;
                            hasher.update(slice);
                            wr_ref.fetch_add(cp.size as u64, Ordering::Relaxed);
                        }
                        writer.flush()?;
                        let actual_sha: [u8; 20] = hasher.finalize().into();
                        let has_expected_sha = fw.manifest_file.sha_hash.iter().any(|&b| b != 0);
                        Ok(!has_expected_sha || actual_sha == fw.manifest_file.sha_hash)
                    })();
                    assembled_ok = match heal_res {
                        Ok(ok) => ok,
                        Err(e) => {
                            let _ = fs::remove_file(&tmp_path);
                            let _ = fs::remove_file(&resume_path);
                            return Err(e);
                        }
                    };
                }

                if !assembled_ok {
                    let _ = fs::remove_file(&tmp_path);
                    let _ = fs::remove_file(&resume_path);
                    return Err(LauncherError::Download(format!(
                        "Dosya SHA-1 bütünlük doğrulaması başarısız oldu: {}",
                        fw.manifest_file.filename
                    )));
                }

                // Atomic commit: replace old file with verified `.nexus_tmp` & delete checkpoint sidecar
                if target_path.exists() {
                    fs::remove_file(&target_path)?;
                }
                fs::rename(&tmp_path, &target_path)?;
                let _ = fs::remove_file(&resume_path);
                done_files_ref.store(file_idx + 1, Ordering::Relaxed);
            }

            Ok(())
        })
    };

    // 3. Smooth 300ms Telemetry Ticker with 3-second Rolling Window + EMA Smoothing
    //    (eliminates erratic 250ms chunk-boundary speed & ETA jumps!)
    let mut ticker = tokio::time::interval(Duration::from_millis(300));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut speed_window: VecDeque<(Instant, u64, u64)> = VecDeque::new();
    speed_window.push_back((Instant::now(), 0, 0));
    let mut smooth_dl_speed = 0.0_f64;
    let mut smooth_wr_speed = 0.0_f64;

    tokio::pin!(consumer_handle);

    let run_result: Result<()> = loop {
        tokio::select! {
            res = &mut consumer_handle => {
                break match res {
                    Ok(inner) => inner,
                    Err(join_err) => Err(LauncherError::Download(format!(
                        "Disk yazma görevi hatası: {join_err}"
                    ))),
                };
            }
            _ = ticker.tick() => {
                let now = Instant::now();
                let wire_dl = live_wire_dl.load(Ordering::Relaxed);
                let prog_dl = live_prog_dl.load(Ordering::Relaxed).min(plan.download_bytes);
                let wr = live_wr_bytes.load(Ordering::Relaxed).min(plan.disk_write_bytes);
                let done_f = completed_files_atomic.load(Ordering::Relaxed);
                let curr_f = current_file_shared.lock().clone();
                let status_txt = status_text_shared.lock().clone();

                speed_window.push_back((now, wire_dl, wr));
                while speed_window.len() > 2
                    && now.duration_since(speed_window.front().unwrap().0) > Duration::from_secs(3)
                {
                    speed_window.pop_front();
                }

                if controller.is_paused() {
                    smooth_dl_speed = 0.0;
                    smooth_wr_speed = 0.0;
                } else if let Some(&(old_t, old_dl, old_wr)) = speed_window.front() {
                    let dt = now.duration_since(old_t).as_secs_f64();
                    if dt >= 0.25 {
                        let win_dl = wire_dl.saturating_sub(old_dl) as f64 / dt;
                        let win_wr = wr.saturating_sub(old_wr) as f64 / dt;
                        if smooth_dl_speed <= 1.0 {
                            smooth_dl_speed = win_dl;
                        } else {
                            smooth_dl_speed = smooth_dl_speed * 0.65 + win_dl * 0.35;
                        }
                        if smooth_wr_speed <= 1.0 {
                            smooth_wr_speed = win_wr;
                        } else {
                            smooth_wr_speed = smooth_wr_speed * 0.65 + win_wr * 0.35;
                        }
                    }
                }

                let phase = if controller.is_paused() {
                    "paused"
                } else {
                    "downloading"
                };

                emit(
                    &mut on_progress,
                    phase,
                    if controller.is_paused() {
                        "İndirme duraklatıldı".into()
                    } else {
                        status_txt
                    },
                    prog_dl,
                    wr,
                    smooth_dl_speed.round() as u64,
                    smooth_wr_speed.round() as u64,
                    done_f,
                    curr_f,
                );
            }
        }
    };

    // Stop network producer cleanly if consumer aborted early (cancel / error)
    producer_handle.abort();
    let _ = producer_handle.await;

    let downloaded_bytes = live_prog_dl.load(Ordering::Relaxed).min(plan.download_bytes);
    let written_bytes = live_wr_bytes.load(Ordering::Relaxed).min(plan.disk_write_bytes);

    // Always tear down `.nexus_staging` (even on error or cancel -> ZERO leftover temp files!)
    let _ = fs::remove_dir_all(&staging_dir);

    if let Err(e) = run_result {
        let is_cancel = matches!(e, LauncherError::Cancelled);
        let mut status_text = e.to_string();

        if is_cancel {
            // Explicit user cancel: delete all `.nexus_tmp` / `.nexus_resume` scratch files AND
            // roll back any newly created files from this cancelled job so disk space is freed immediately!
            let mut reclaimed_bytes: u64 = 0;
            for fw in &plan.files_to_write {
                if let Ok(target) = safe_join_install_path(install_dir, &fw.manifest_file.filename) {
                    let tmp = temp_path_for(&target);
                    if let Ok(m) = fs::metadata(&tmp) {
                        reclaimed_bytes += m.len();
                    }
                    let _ = fs::remove_file(&tmp);
                    let res = resume_path_for(&target);
                    if let Ok(m) = fs::metadata(&res) {
                        reclaimed_bytes += m.len();
                    }
                    let _ = fs::remove_file(&res);
                }
            }
            for new_path in &preexisting_absent_files {
                if let Ok(m) = fs::metadata(new_path) {
                    reclaimed_bytes += m.len();
                }
                let _ = fs::remove_file(new_path);
            }
            prune_empty_dirs(install_dir);
            if !plan.is_update {
                let _ = fs::remove_dir(install_dir);
            }
            if reclaimed_bytes > 0 {
                let reclaimed_str = if reclaimed_bytes >= 1024 * 1024 * 1024 {
                    format!("{:.2} GB", reclaimed_bytes as f64 / (1024.0 * 1024.0 * 1024.0))
                } else {
                    format!("{:.1} MB", reclaimed_bytes as f64 / (1024.0 * 1024.0))
                };
                status_text = format!("İndirme iptal edildi ({reclaimed_str} disk alanı temizlendi)");
            }
        }

        let phase = if is_cancel { "cancelled" } else { "failed" };
        on_progress(DownloadProgressEvent {
            app_name: app_name.to_string(),
            title: title.to_string(),
            phase: phase.to_string(),
            status_text: status_text.clone(),
            downloaded_bytes,
            total_download_bytes: plan.download_bytes,
            written_bytes,
            total_write_bytes: plan.disk_write_bytes,
            reused_bytes: plan.reused_bytes,
            download_speed_bps: 0,
            disk_speed_bps: 0,
            eta_seconds: None,
            completed_files: 0,
            total_files: plan.files_to_write.len(),
            current_file: String::new(),
            is_paused: false,
            error: Some(status_text),
        });
        return Err(e);
    }

    // ── Phase 3: Clean empty directories & persist manifest to Nexus cache + `.egstore` ──
    emit(
        &mut on_progress,
        "cleaning",
        "Eski dosyalar temizleniyor ve manifest kaydediliyor...".into(),
        plan.download_bytes,
        plan.disk_write_bytes,
        0,
        0,
        plan.files_to_write.len(),
        String::new(),
    );

    prune_empty_dirs(install_dir);

    // Save raw binary manifest in app cache
    let cache_manifest_path = storage.manifest_cache_path(app_name);
    fs::write(&cache_manifest_path, &bundle.raw_bytes)?;

    // Save in `<install_dir>/.egstore/<sha1>.manifest` for full official EGL compatibility!
    let egstore_dir = install_dir.join(".egstore");
    let _ = fs::create_dir_all(&egstore_dir);
    let manifest_hash = hex::encode(Sha1::digest(&bundle.raw_bytes)).to_uppercase();
    let egstore_manifest_path = egstore_dir.join(format!("{manifest_hash}.manifest"));
    // Remove older .manifest files inside .egstore belonging to THIS app only
    // (never delete sibling add-on manifests such as Fortnite Save the World / LEGO).
    if let Ok(entries) = fs::read_dir(&egstore_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) == Some("manifest")
                && p != egstore_manifest_path
                && manifest_matches_app(&p, app_name) != Some(false)
            {
                let _ = fs::remove_file(p);
            }
        }
    }
    let _ = fs::write(&egstore_manifest_path, &bundle.raw_bytes);

    let launch_exe = if !bundle.manifest.meta.launch_exe.is_empty() {
        bundle.manifest.meta.launch_exe.clone()
    } else {
        crate::epic::library::default_launch_exe_for(app_name)
    };

    let mut installed = InstalledGame {
        app_name: app_name.to_string(),
        catalog_item_id: catalog_item_id.to_string(),
        namespace: namespace.to_string(),
        title: title.to_string(),
        install_location: install_dir.to_string_lossy().to_string(),
        build_version: bundle.manifest.meta.build_version.clone(),
        launch_executable: launch_exe,
        launch_command: bundle.manifest.meta.launch_command.clone(),
        install_tags: selected_tags.to_vec(),
        install_size: plan.final_install_size_bytes,
        manifest_path: Some(egstore_manifest_path.to_string_lossy().to_string()),
        custom_launch_args: String::new(),
        imported_from_egl: false,
        requires_ot: None,
        third_party_provider: None,
    };

    if sync_egl {
        if let Ok(Some(guid_manifest)) = sync_game_to_egl(&installed, Some(&bundle.raw_bytes)) {
            installed.manifest_path = Some(guid_manifest.to_string_lossy().to_string());
        }
    }

    emit(
        &mut on_progress,
        "completed",
        "Kurulum / güncelleme tamamlandı!".into(),
        plan.download_bytes,
        plan.disk_write_bytes,
        0,
        0,
        plan.files_to_write.len(),
        String::new(),
    );

    Ok(installed)
}

/// Parallel multi-core SHA-1 verification of every installed file against the saved manifest.
pub fn verify_installed_files(
    manifest: &Manifest,
    install_dir: &Path,
    selected_tags: &HashSet<String>,
) -> VerifyReport {
    let target_files = manifest.files_for_tags(selected_tags);
    let results: Vec<(String, u8, Vec<ChunkGuid>)> = target_files
        .par_iter()
        .map(|f| {
            let Ok(path) = safe_join_install_path(install_dir, &f.filename) else {
                return (f.filename.clone(), 1, vec![]);
            };
            let Ok(meta) = fs::metadata(&path) else {
                let guids = f.chunk_parts.iter().map(|p| p.guid).collect();
                return (f.filename.clone(), 1, guids); // 1 = missing
            };
            if meta.len() != f.file_size {
                let guids = f.chunk_parts.iter().map(|p| p.guid).collect();
                return (f.filename.clone(), 2, guids); // 2 = corrupted
            }
            match compute_file_sha1(&path) {
                Ok(sha) if sha == f.sha_hash => (f.filename.clone(), 0, vec![]), // 0 = intact
                _ => {
                    let guids = f.chunk_parts.iter().map(|p| p.guid).collect();
                    (f.filename.clone(), 2, guids)
                }
            }
        })
        .collect();

    let mut intact = 0usize;
    let mut missing = 0usize;
    let mut corrupted = 0usize;
    let mut broken_filenames = Vec::new();
    let mut broken_chunks: HashSet<ChunkGuid> = HashSet::new();

    for (name, status, guids) in results {
        match status {
            0 => intact += 1,
            1 => {
                missing += 1;
                broken_filenames.push(name);
                broken_chunks.extend(guids);
            }
            _ => {
                corrupted += 1;
                broken_filenames.push(name);
                broken_chunks.extend(guids);
            }
        }
    }

    let repair_download_bytes: u64 = broken_chunks
        .iter()
        .filter_map(|g| manifest.chunks.get(g))
        .map(|c| c.file_size)
        .sum();

    VerifyReport {
        app_name: manifest.meta.app_name.clone(),
        total_files: target_files.len(),
        intact_files: intact,
        missing_files: missing,
        corrupted_files: corrupted,
        repair_download_bytes,
        broken_filenames,
    }
}

// ── Low-Level Helpers ────────────────────────────────────────────────────────

/// Tracks per-mirror query-param necessity and active preferred mirror so we never waste
/// 403 round-trips or keep hammering a degraded CDN node.
struct MirrorPool {
    mirrors: Vec<CdnMirror>,
    needs_query: Vec<AtomicBool>,
    preferred_idx: AtomicUsize,
}

impl MirrorPool {
    fn new(mirrors: Vec<CdnMirror>) -> Self {
        let needs_query = mirrors.iter().map(|_| AtomicBool::new(false)).collect();
        Self {
            mirrors,
            needs_query,
            preferred_idx: AtomicUsize::new(0),
        }
    }
}

/// Smooth token-bucket rate limiter when the user sets a non-zero MB/s cap.
struct SmoothRateLimiter {
    next_slot: AsyncMutex<Instant>,
}

impl SmoothRateLimiter {
    fn new() -> Self {
        Self {
            next_slot: AsyncMutex::new(Instant::now()),
        }
    }

    async fn pace(&self, bytes: u64, limit_bps: u64) {
        if limit_bps == 0 || bytes == 0 {
            return;
        }
        let dur = Duration::from_secs_f64(bytes as f64 / limit_bps as f64);
        let sleep_until = {
            let mut slot = self.next_slot.lock().await;
            let now = Instant::now();
            if *slot < now {
                *slot = now;
            }
            *slot += dur;
            *slot
        };
        let now = Instant::now();
        if sleep_until > now {
            tokio::time::sleep(sleep_until - now).await;
        }
    }
}

fn wait_if_paused_blocking(controller: &DownloadController) -> Result<()> {
    while controller.is_paused() {
        if controller.is_cancelled() {
            return Err(LauncherError::Cancelled);
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    if controller.is_cancelled() {
        return Err(LauncherError::Cancelled);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn download_and_verify_chunk_with_failover(
    client: &reqwest::Client,
    pool: &MirrorPool,
    rel_path: &str,
    guid: ChunkGuid,
    expected_sha1: Option<[u8; 20]>,
    controller: &DownloadController,
    live_wire_dl: &AtomicU64,
    live_prog_dl: &AtomicU64,
    rate_limiter: &SmoothRateLimiter,
) -> Result<Vec<u8>> {
    let mut last_err = String::new();
    let n_mirrors = pool.mirrors.len();
    if n_mirrors == 0 {
        return Err(LauncherError::Download("Kullanılabilir CDN mirror yok.".into()));
    }

    // Build fallback chunk subdirs in case a mixed-generation Epic build serves some chunks
    // only under ChunksV3 vs ChunksV4 (prevents spurious HTTP 404/403 aborts).
    let mut candidate_paths: Vec<String> = vec![rel_path.to_string()];
    if let Some(rest) = rel_path.strip_prefix("ChunksV4/") {
        candidate_paths.push(format!("ChunksV3/{rest}"));
    } else if let Some(rest) = rel_path.strip_prefix("ChunksV3/") {
        candidate_paths.push(format!("ChunksV4/{rest}"));
    }

    for attempt in 0..4usize {
        controller.wait_if_paused().await?;
        let start_m = pool.preferred_idx.load(Ordering::Relaxed) % n_mirrors;

        for path_variant in &candidate_paths {
            let mut all_not_found = true;

            for offset in 0..n_mirrors {
                let m_idx = (start_m + offset) % n_mirrors;
                let mirror = &pool.mirrors[m_idx];
                let known_needs_q = pool.needs_query[m_idx].load(Ordering::Relaxed);
                let query_modes: &[bool] = if known_needs_q || mirror.query_params.is_empty() {
                    &[known_needs_q && !mirror.query_params.is_empty()]
                } else {
                    &[false, true]
                };

                for &include_q in query_modes {
                    controller.wait_if_paused().await?;
                    let url = mirror.build_chunk_url(path_variant, include_q);
                    match client.get(&url).send().await {
                        Ok(mut resp) if resp.status().is_success() => {
                            all_not_found = false;
                            let capacity = resp.content_length().unwrap_or(512 * 1024) as usize;
                            let mut raw_buf = Vec::with_capacity(capacity.min(4 * 1024 * 1024));
                            let mut added_prog = 0_u64;
                            let mut read_err = None;

                            // Stream socket pieces so live speed & progress update smoothly byte-by-byte
                            while let Some(piece_res) = resp.chunk().await.transpose() {
                                if controller.is_cancelled() {
                                    return Err(LauncherError::Cancelled);
                                }
                                match piece_res {
                                    Ok(piece) => {
                                        let len = piece.len() as u64;
                                        raw_buf.extend_from_slice(&piece);
                                        live_wire_dl.fetch_add(len, Ordering::Relaxed);
                                        live_prog_dl.fetch_add(len, Ordering::Relaxed);
                                        added_prog += len;

                                        let limit = controller.speed_limit_bps.load(Ordering::Relaxed);
                                        if limit > 0 {
                                            rate_limiter.pace(len, limit).await;
                                        }
                                    }
                                    Err(e) => {
                                        read_err = Some(e.to_string());
                                        break;
                                    }
                                }
                            }

                            if let Some(err_str) = read_err {
                                live_prog_dl.fetch_sub(added_prog, Ordering::Relaxed);
                                last_err = format!("Mirror {m_idx} akış hatası: {err_str}");
                                break;
                            }

                            // Offload CPU-heavy zlib inflate + SHA-1 verification off async network threads
                            let verify_res = tokio::task::spawn_blocking(move || {
                                parse_and_verify_chunk(&raw_buf, Some(guid), expected_sha1)
                            })
                            .await
                            .map_err(|e| LauncherError::Download(format!("Doğrulama görevi hatası: {e}")))?;

                            match verify_res {
                                Ok(parsed) => {
                                    if include_q {
                                        pool.needs_query[m_idx].store(true, Ordering::Relaxed);
                                    }
                                    if offset > 0 {
                                        pool.preferred_idx.store(m_idx, Ordering::Relaxed);
                                    }
                                    return Ok(parsed.data);
                                }
                                Err(e) => {
                                    live_prog_dl.fetch_sub(added_prog, Ordering::Relaxed);
                                    last_err = format!("Mirror {m_idx} doğrulama hatası: {e}");
                                }
                            }
                        }
                        Ok(resp) => {
                            let st = resp.status().as_u16();
                            if st != 404 && st != 403 {
                                all_not_found = false;
                            }
                            last_err = format!("Mirror {m_idx} HTTP {st}");
                            if (st == 403 || st == 401) && !include_q && !mirror.query_params.is_empty()
                            {
                                pool.needs_query[m_idx].store(true, Ordering::Relaxed);
                                continue;
                            }
                            break;
                        }
                        Err(e) => {
                            all_not_found = false;
                            last_err = format!("Mirror {m_idx} ağ hatası: {e}");
                            break;
                        }
                    }
                }
            }

            // Only try alternate ChunksV3/ChunksV4 subdir if every mirror returned 404/403
            if !all_not_found {
                break;
            }
        }
        let backoff_ms = 250 * (1u64 << attempt);
        tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
    }
    Err(LauncherError::Download(format!(
        "Chunk indirilemedi ({}): {last_err}",
        guid.to_hex_upper()
    )))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FileResumeCheckpoint {
    build_id: String,
    filename: String,
    sha_hex: String,
    completed_parts: usize,
    written_bytes: u64,
}

fn temp_path_for(target: &Path) -> PathBuf {
    let mut os = target.as_os_str().to_os_string();
    os.push(".nexus_tmp");
    PathBuf::from(os)
}

fn resume_path_for(target: &Path) -> PathBuf {
    let mut os = target.as_os_str().to_os_string();
    os.push(".nexus_resume");
    PathBuf::from(os)
}

fn load_valid_file_checkpoint(
    target_path: &Path,
    nf: &FileManifest,
    build_id: &str,
) -> Option<(usize, u64)> {
    let tmp_path = temp_path_for(target_path);
    let resume_path = resume_path_for(target_path);
    if !tmp_path.is_file() || !resume_path.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&resume_path).ok()?;
    let cp: FileResumeCheckpoint = serde_json::from_str(&raw).ok()?;
    if cp.filename != nf.filename || cp.sha_hex != nf.sha_hex() {
        return None;
    }
    if !build_id.is_empty() && !cp.build_id.is_empty() && cp.build_id != build_id {
        return None;
    }
    if cp.completed_parts == 0 || cp.completed_parts >= nf.chunk_parts.len() {
        return None;
    }
    let expected_prefix: u64 = nf.chunk_parts[..cp.completed_parts]
        .iter()
        .map(|p| p.size as u64)
        .sum();
    if expected_prefix != cp.written_bytes {
        return None;
    }
    let actual_tmp_len = fs::metadata(&tmp_path).ok()?.len();
    if actual_tmp_len < cp.written_bytes {
        return None;
    }
    Some((cp.completed_parts, cp.written_bytes))
}

fn write_file_checkpoint(resume_path: &Path, cp: &FileResumeCheckpoint) {
    if let Ok(json) = serde_json::to_vec(cp) {
        let _ = crate::storage::atomic_write(resume_path, &json);
    }
}

pub fn compute_file_sha1(path: &Path) -> Result<[u8; 20]> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut hasher = Sha1::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().into())
}

pub fn prune_empty_dirs(root: &Path) {
    fn walk(dir: &Path, is_root: bool) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if name == ".egstore" {
                    continue;
                }
                walk(&p, false);
            }
        }
        if !is_root {
            let _ = fs::remove_dir(dir);
        }
    }
    walk(root, true);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::epic::chunk::test_helpers::encode_chunk_v3;
    use crate::epic::manifest::test_helpers::encode_binary_manifest;
    use crate::epic::manifest::{ChunkInfo, ChunkPart, ManifestMeta};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn sha1_of(data: &[u8]) -> [u8; 20] {
        Sha1::digest(data).into()
    }

    fn make_meta(ver: &str) -> ManifestMeta {
        ManifestMeta {
            data_version: 2,
            feature_level: 18,
            is_file_data: false,
            app_id: 1,
            app_name: "Fortnite".into(),
            build_version: ver.into(),
            launch_exe: "FortniteGame/Binaries/Win64/FortniteLauncher.exe".into(),
            launch_command: "".into(),
            prereq_ids: vec![],
            prereq_name: "".into(),
            prereq_path: "".into(),
            prereq_args: "".into(),
            build_id: ver.into(),
            uninstall_action_path: "".into(),
            uninstall_action_args: "".into(),
        }
    }

    /// End-to-end test proving:
    /// 1. Updating a 4-chunk `.ucas` file where only 1 chunk changed downloads ONLY that 1 chunk (reusing 3 chunks from disk!).
    /// 2. Unchanged files are 100% skipped.
    /// 3. Removed files AND unchecked SDL (`highres`) files are deleted cleanly.
    /// 4. ZERO `.nexus_tmp` or `.nexus_staging` bloat remains, and final disk size == exact v2 size!
    #[tokio::test]
    async fn zero_bloat_chunk_level_delta_update_end_to_end() {
        let tmp_root =
            std::env::temp_dir().join(format!("nexus_delta_test_{}", uuid::Uuid::new_v4()));
        let install_dir = tmp_root.join("Fortnite");
        let storage = StorageManager::with_dir(tmp_root.join("appdata")).unwrap();
        fs::create_dir_all(install_dir.join("Paks")).unwrap();

        // Chunks: c1, c2, c3 exist in v1; c4 is NEW in v2; c_obsolete is removed; c_hr is highres SDL
        let g1 = ChunkGuid([1, 0, 0, 1]);
        let g2 = ChunkGuid([2, 0, 0, 2]);
        let g3 = ChunkGuid([3, 0, 0, 3]);
        let g4 = ChunkGuid([4, 0, 0, 4]);
        let g_obs = ChunkGuid([5, 0, 0, 5]);
        let g_hr = ChunkGuid([6, 0, 0, 6]);

        let d1 = vec![0x11u8; 4096];
        let d2 = vec![0x22u8; 4096];
        let d3 = vec![0x33u8; 4096];
        let d4 = vec![0x44u8; 4096]; // Only NEW chunk in v2!
        let d_obs = vec![0x55u8; 2048];
        let d_hr = vec![0x66u8; 8192];

        // v1 files on disk:
        // - Paks/big.ucas = [d1 | d2 | d3] (12 KB)
        // - Paks/unchanged.pak = [d1] (4 KB)
        // - Paks/old_removed.pak = [d_obs] (2 KB)
        // - Paks/highres.pak = [d_hr] (8 KB, tag="highres")
        let mut v1_big = Vec::new();
        v1_big.extend_from_slice(&d1);
        v1_big.extend_from_slice(&d2);
        v1_big.extend_from_slice(&d3);
        fs::write(install_dir.join("Paks/big.ucas"), &v1_big).unwrap();
        fs::write(install_dir.join("Paks/unchanged.pak"), &d1).unwrap();
        fs::write(install_dir.join("Paks/old_removed.pak"), &d_obs).unwrap();
        fs::write(install_dir.join("Paks/highres.pak"), &d_hr).unwrap();

        let make_ci = |g, d: &[u8], comp_sz: u64| ChunkInfo {
            guid: g,
            hash: g.0[0] as u64,
            sha_hash: sha1_of(d),
            group_num: 1,
            window_size: d.len() as u32,
            file_size: comp_sz,
        };

        let c4_encoded = encode_chunk_v3(g4, g4.0[0] as u64, &d4);
        let c4_comp_len = c4_encoded.len() as u64;

        let mut v1_chunks = HashMap::new();
        v1_chunks.insert(g1, make_ci(g1, &d1, 200));
        v1_chunks.insert(g2, make_ci(g2, &d2, 200));
        v1_chunks.insert(g3, make_ci(g3, &d3, 200));
        v1_chunks.insert(g_obs, make_ci(g_obs, &d_obs, 200));
        v1_chunks.insert(g_hr, make_ci(g_hr, &d_hr, 200));

        let v1_manifest = Manifest {
            meta: make_meta("34.00"),
            chunks: v1_chunks,
            files: vec![
                FileManifest {
                    filename: "Paks/big.ucas".into(),
                    symlink_target: "".into(),
                    sha_hash: sha1_of(&v1_big),
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![
                        ChunkPart { guid: g1, offset: 0, size: 4096, file_offset: 0 },
                        ChunkPart { guid: g2, offset: 0, size: 4096, file_offset: 4096 },
                        ChunkPart { guid: g3, offset: 0, size: 4096, file_offset: 8192 },
                    ],
                    file_size: 12288,
                },
                FileManifest {
                    filename: "Paks/unchanged.pak".into(),
                    symlink_target: "".into(),
                    sha_hash: sha1_of(&d1),
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![ChunkPart { guid: g1, offset: 0, size: 4096, file_offset: 0 }],
                    file_size: 4096,
                },
                FileManifest {
                    filename: "Paks/old_removed.pak".into(),
                    symlink_target: "".into(),
                    sha_hash: sha1_of(&d_obs),
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![ChunkPart { guid: g_obs, offset: 0, size: 2048, file_offset: 0 }],
                    file_size: 2048,
                },
                FileManifest {
                    filename: "Paks/highres.pak".into(),
                    symlink_target: "".into(),
                    sha_hash: sha1_of(&d_hr),
                    file_flags: 0,
                    install_tags: vec!["highres".into()],
                    chunk_parts: vec![ChunkPart { guid: g_hr, offset: 0, size: 8192, file_offset: 0 }],
                    file_size: 8192,
                },
            ],
            custom_fields: HashMap::new(),
        };

        // v2: big.ucas is now [d1 | d4 | d3] (only middle chunk changed!), unchanged.pak unchanged,
        // old_removed.pak removed, highres.pak unselected!
        let mut v2_big = Vec::new();
        v2_big.extend_from_slice(&d1);
        v2_big.extend_from_slice(&d4);
        v2_big.extend_from_slice(&d3);

        let mut v2_chunks = HashMap::new();
        v2_chunks.insert(g1, make_ci(g1, &d1, 200));
        v2_chunks.insert(g3, make_ci(g3, &d3, 200));
        v2_chunks.insert(g4, make_ci(g4, &d4, c4_comp_len));
        v2_chunks.insert(g_hr, make_ci(g_hr, &d_hr, 200));

        let v2_manifest = Manifest {
            meta: make_meta("34.10"),
            chunks: v2_chunks,
            files: vec![
                FileManifest {
                    filename: "Paks/big.ucas".into(),
                    symlink_target: "".into(),
                    sha_hash: sha1_of(&v2_big),
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![
                        ChunkPart { guid: g1, offset: 0, size: 4096, file_offset: 0 },
                        ChunkPart { guid: g4, offset: 0, size: 4096, file_offset: 4096 },
                        ChunkPart { guid: g3, offset: 0, size: 4096, file_offset: 8192 },
                    ],
                    file_size: 12288,
                },
                FileManifest {
                    filename: "Paks/unchanged.pak".into(),
                    symlink_target: "".into(),
                    sha_hash: sha1_of(&d1),
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![ChunkPart { guid: g1, offset: 0, size: 4096, file_offset: 0 }],
                    file_size: 4096,
                },
                FileManifest {
                    filename: "Paks/highres.pak".into(),
                    symlink_target: "".into(),
                    sha_hash: sha1_of(&d_hr),
                    file_flags: 0,
                    install_tags: vec!["highres".into()],
                    chunk_parts: vec![ChunkPart { guid: g_hr, offset: 0, size: 8192, file_offset: 0 }],
                    file_size: 8192,
                },
            ],
            custom_fields: HashMap::new(),
        };

        // User does NOT select "highres"
        let selected_tags: HashSet<String> = HashSet::new();
        let plan = compute_delta_plan(
            &v2_manifest,
            Some(&v1_manifest),
            &install_dir,
            &selected_tags,
            false,
        )
        .unwrap();

        // Assertions on DeltaPlan BEFORE execution:
        assert_eq!(plan.unchanged_files, 1); // unchanged.pak skipped!
        assert_eq!(plan.files_to_write.len(), 1); // ONLY big.ucas rewritten!
        assert_eq!(plan.chunks_to_download.len(), 1); // ONLY g4 downloaded!
        assert!(plan.chunks_to_download.contains(&g4));
        assert_eq!(plan.reused_bytes, 8192); // g1 + g3 reused straight from disk!
        assert_eq!(plan.files_to_remove.len(), 2); // old_removed.pak + unselected highres.pak!
        assert_eq!(plan.final_install_size_bytes, 16384); // 12288 + 4096 = exact v2 size!

        // Spin up a tiny local mock CDN serving ONLY chunk g4 (any request for g1/g3 would 404!)
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let c4_path = format!(
            "/{}",
            v2_manifest.chunks[&g4].cdn_relative_path(v2_manifest.meta.feature_level)
        );
        let c4_body = c4_encoded.clone();
        let served_count = Arc::new(AtomicU64::new(0));
        let served_clone = served_count.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let c4_p = c4_path.clone();
                let body = c4_body.clone();
                let sc = served_clone.clone();
                tokio::spawn(async move {
                    let mut req_buf = [0u8; 2048];
                    let n = socket.read(&mut req_buf).await.unwrap_or(0);
                    let req_str = String::from_utf8_lossy(&req_buf[..n]);
                    if req_str.contains(&c4_p) {
                        sc.fetch_add(1, Ordering::Relaxed);
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = socket.write_all(hdr.as_bytes()).await;
                        let _ = socket.write_all(&body).await;
                    } else {
                        let _ = socket
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                });
            }
        });

        let raw_v2 = encode_binary_manifest(&v2_manifest);
        let bundle = RemoteManifestBundle {
            raw_bytes: raw_v2,
            manifest: v2_manifest.clone(),
            mirrors: vec![CdnMirror {
                base_url: format!("http://{addr}"),
                query_params: vec![],
            }],
            sd_meta: None,
            delta_merged_from: None,
        };

        let cdn_client = reqwest::Client::new();
        let ctrl = DownloadController::new(0);
        let installed = execute_delta_plan(
            &cdn_client,
            &storage,
            &bundle,
            &plan,
            "Fortnite",
            "item1",
            "fn",
            "Fortnite",
            &install_dir,
            &[],
            4,
            false,
            None,
            &ctrl,
            |_| {},
        )
        .await
        .expect("delta update must succeed");

        assert_eq!(installed.build_version, "34.10");
        // Verify ONLY 1 HTTP chunk request was made!
        assert_eq!(served_count.load(Ordering::Relaxed), 1);
        // Verify big.ucas bytes are byte-for-byte exact v2!
        assert_eq!(fs::read(install_dir.join("Paks/big.ucas")).unwrap(), v2_big);
        // Verify obsolete & unselected highres files were DELETED!
        assert!(!install_dir.join("Paks/old_removed.pak").exists());
        assert!(!install_dir.join("Paks/highres.pak").exists());
        // Verify ZERO staging or temp files left behind!
        assert!(!install_dir.join(".nexus_staging").exists());
        assert!(!install_dir.join("Paks/big.ucas.nexus_tmp").exists());
        // Verify full integrity check reports 100% intact!
        let report = verify_installed_files(&v2_manifest, &install_dir, &selected_tags);
        assert_eq!(report.intact_files, 2);
        assert_eq!(report.missing_files, 0);
        assert_eq!(report.corrupted_files, 0);

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn delta_manifest_merge_remaps_to_old_build_chunks_preserving_tags() {
        let g_old = ChunkGuid([10, 0, 0, 0]);
        let g_new_full = ChunkGuid([20, 0, 0, 0]);
        let g_new_patch = ChunkGuid([30, 0, 0, 0]);

        let make_chunk = |guid: ChunkGuid, data: &[u8], comp_len: u64| ChunkInfo {
            guid,
            hash: 1,
            sha_hash: Sha1::digest(data).into(),
            group_num: 0,
            window_size: data.len() as u32,
            file_size: comp_len,
        };

        let file_sha = [0xABu8; 20];

        let mut new_chunks = HashMap::new();
        new_chunks.insert(g_new_full, make_chunk(g_new_full, &[1u8; 4096], 3800));

        let new_manifest = Manifest {
            meta: make_meta("44.10"),
            chunks: new_chunks,
            files: vec![FileManifest {
                filename: "Paks/pak0.ucas".into(),
                symlink_target: String::new(),
                sha_hash: file_sha,
                file_flags: 0,
                install_tags: vec!["FortniteBR".into()],
                chunk_parts: vec![ChunkPart {
                    guid: g_new_full,
                    offset: 0,
                    size: 4096,
                    file_offset: 0,
                }],
                file_size: 4096,
            }],
            custom_fields: HashMap::new(),
        };

        let mut delta_chunks = HashMap::new();
        delta_chunks.insert(g_old, make_chunk(g_old, &[2u8; 3072], 2900));
        delta_chunks.insert(g_new_patch, make_chunk(g_new_patch, &[3u8; 1024], 900));

        let delta = Manifest {
            meta: make_meta("44.10"),
            chunks: delta_chunks,
            files: vec![FileManifest {
                filename: "Paks/pak0.ucas".into(),
                symlink_target: String::new(),
                sha_hash: file_sha,
                file_flags: 0,
                install_tags: vec![], // delta may omit tags
                chunk_parts: vec![
                    ChunkPart { guid: g_old, offset: 0, size: 3072, file_offset: 0 },
                    ChunkPart { guid: g_new_patch, offset: 0, size: 1024, file_offset: 3072 },
                ],
                file_size: 4096,
            }],
            custom_fields: HashMap::new(),
        };

        let merged = merge_delta_manifest(&new_manifest, &delta);
        assert_eq!(merged.files[0].chunk_parts.len(), 2);
        assert_eq!(merged.files[0].chunk_parts[0].guid, g_old);
        assert_eq!(merged.files[0].chunk_parts[1].guid, g_new_patch);
        // Must preserve install_tags from full manifest!
        assert_eq!(merged.files[0].install_tags, vec!["FortniteBR".to_string()]);
        assert!(merged.chunks.contains_key(&g_old));
        assert!(merged.chunks.contains_key(&g_new_patch));
    }

    #[tokio::test]
    async fn resumes_mid_file_checkpoint_without_redownloading_saved_chunks() {
        let tmp_root = std::env::temp_dir().join(format!("nexus_resume_{}", uuid::Uuid::new_v4()));
        let storage_dir = tmp_root.join("storage");
        let install_dir = tmp_root.join("game");
        fs::create_dir_all(install_dir.join("Paks")).unwrap();
        let storage = StorageManager::with_dir(storage_dir).unwrap();

        let d1 = vec![0x11u8; 4096];
        let d2 = vec![0x22u8; 4096];
        let d3 = vec![0x33u8; 4096];
        let mut full_file = Vec::new();
        full_file.extend_from_slice(&d1);
        full_file.extend_from_slice(&d2);
        full_file.extend_from_slice(&d3);

        let g1 = ChunkGuid([101, 0, 0, 0]);
        let g2 = ChunkGuid([102, 0, 0, 0]);
        let g3 = ChunkGuid([103, 0, 0, 0]);

        let c2_encoded = encode_chunk_v3(g2, 0xAA00_0000_0000_0001, &d2);
        let c3_encoded = encode_chunk_v3(g3, 0xAA00_0000_0000_0001, &d3);

        let make_chunk = |guid: ChunkGuid, data: &[u8], comp_len: u64| ChunkInfo {
            guid,
            hash: 0xAA00_0000_0000_0001,
            sha_hash: Sha1::digest(data).into(),
            group_num: 1,
            window_size: data.len() as u32,
            file_size: comp_len,
        };

        let mut chunks = HashMap::new();
        chunks.insert(g1, make_chunk(g1, &d1, 200));
        chunks.insert(g2, make_chunk(g2, &d2, c2_encoded.len() as u64));
        chunks.insert(g3, make_chunk(g3, &d3, c3_encoded.len() as u64));

        let manifest = Manifest {
            meta: make_meta("44.10"),
            chunks,
            files: vec![FileManifest {
                filename: "Paks/giant.ucas".into(),
                symlink_target: String::new(),
                sha_hash: Sha1::digest(&full_file).into(),
                file_flags: 0,
                install_tags: vec![],
                chunk_parts: vec![
                    ChunkPart { guid: g1, offset: 0, size: 4096, file_offset: 0 },
                    ChunkPart { guid: g2, offset: 0, size: 4096, file_offset: 4096 },
                    ChunkPart { guid: g3, offset: 0, size: 4096, file_offset: 8192 },
                ],
                file_size: 12288,
            }],
            custom_fields: HashMap::new(),
        };

        // Simulate an interrupted download right after part 0 (`d1`) was checkpointed
        // plus some unflushed garbage tail bytes after `written_bytes`!
        let target = install_dir.join("Paks/giant.ucas");
        let mut partial_with_tail = d1.clone();
        partial_with_tail.extend_from_slice(&[0xFFu8; 123]);
        fs::write(temp_path_for(&target), &partial_with_tail).unwrap();
        write_file_checkpoint(
            &resume_path_for(&target),
            &FileResumeCheckpoint {
                build_id: manifest.meta.build_id.clone(),
                filename: "Paks/giant.ucas".into(),
                sha_hex: manifest.files[0].sha_hex(),
                completed_parts: 1,
                written_bytes: 4096,
            },
        );

        let selected_tags: HashSet<String> = HashSet::new();
        let plan = compute_delta_plan(&manifest, None, &install_dir, &selected_tags, false).unwrap();

        // MUST skip g1 completely and ONLY need g2 + g3!
        assert!(!plan.chunks_to_download.contains(&g1));
        assert!(plan.chunks_to_download.contains(&g2));
        assert!(plan.chunks_to_download.contains(&g3));
        assert_eq!(plan.disk_write_bytes, 8192);
        assert_eq!(plan.reused_bytes, 4096);

        // Mock CDN serves ONLY g2 & g3 (any request for g1 would fail with 404!)
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let p2 = format!("/{}", manifest.chunks[&g2].cdn_relative_path(manifest.meta.feature_level));
        let p3 = format!("/{}", manifest.chunks[&g3].cdn_relative_path(manifest.meta.feature_level));
        let b2 = c2_encoded.clone();
        let b3 = c3_encoded.clone();
        let served = Arc::new(AtomicU64::new(0));
        let served_c = served.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let (p2, p3, b2, b3, sc) = (p2.clone(), p3.clone(), b2.clone(), b3.clone(), served_c.clone());
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let body_opt = if req.contains(&p2) {
                        Some(b2)
                    } else if req.contains(&p3) {
                        Some(b3)
                    } else {
                        None
                    };
                    if let Some(body) = body_opt {
                        sc.fetch_add(1, Ordering::Relaxed);
                        let hdr = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(&body).await;
                    } else {
                        let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    }
                });
            }
        });

        let bundle = RemoteManifestBundle {
            raw_bytes: encode_binary_manifest(&manifest),
            manifest: manifest.clone(),
            mirrors: vec![CdnMirror {
                base_url: format!("http://{addr}"),
                query_params: vec![],
            }],
            sd_meta: None,
            delta_merged_from: None,
        };

        let cdn_client = reqwest::Client::new();
        let ctrl = DownloadController::new(0);
        execute_delta_plan(
            &cdn_client,
            &storage,
            &bundle,
            &plan,
            "Fortnite",
            "item1",
            "fn",
            "Fortnite",
            &install_dir,
            &[],
            4,
            false,
            Some((plan.download_bytes + 200, 12288, 1)),
            &ctrl,
            |_| {},
        )
        .await
        .expect("resumed download must succeed");

        // Verify ONLY 2 chunks (g2, g3) were downloaded — g1 was 100% reused from `.nexus_tmp`!
        assert_eq!(served.load(Ordering::Relaxed), 2);
        assert_eq!(fs::read(&target).unwrap(), full_file);
        assert!(!temp_path_for(&target).exists());
        assert!(!resume_path_for(&target).exists());

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[tokio::test]
    async fn cancel_download_reclaims_new_and_temp_files_preserving_existing() {
        let tmp_root =
            std::env::temp_dir().join(format!("nexus_cancel_test_{}", uuid::Uuid::new_v4()));
        let storage = StorageManager::with_dir(tmp_root.join("appdata")).unwrap();
        let install_dir = tmp_root.join("Fortnite");
        fs::create_dir_all(install_dir.join("Paks")).unwrap();

        // Pre-existing BR core file that MUST remain untouched on cancel
        let existing_core = install_dir.join("Paks/core_br.pak");
        fs::write(&existing_core, b"existing_core_game_bytes").unwrap();

        // New STW file that is partially written in `.nexus_tmp` + `.nexus_resume`
        let g1 = ChunkGuid([71, 0, 0, 0]);
        let payload = vec![0xAB_u8; 4096];
        let mut chunks = HashMap::new();
        chunks.insert(
            g1,
            ChunkInfo {
                guid: g1,
                hash: 1,
                sha_hash: Sha1::digest(&payload).into(),
                group_num: 0,
                window_size: 4096,
                file_size: 100,
            },
        );
        let new_stw_file = FileManifest {
            filename: "Paks/stw_addon.pak".into(),
            symlink_target: String::new(),
            sha_hash: Sha1::digest(&payload).into(),
            file_size: 4096,
            file_flags: 0,
            install_tags: vec!["GFP_SaveTheWorldRoot".into()],
            chunk_parts: vec![ChunkPart {
                guid: g1,
                offset: 0,
                size: 4096,
                file_offset: 0,
            }],
        };
        let manifest = Manifest {
            meta: ManifestMeta {
                data_version: 2,
                feature_level: 21,
                is_file_data: false,
                app_id: 1,
                app_name: "Fortnite".into(),
                build_version: "44.10".into(),
                launch_exe: "Fortnite.exe".into(),
                launch_command: String::new(),
                prereq_ids: vec![],
                prereq_name: String::new(),
                prereq_path: String::new(),
                prereq_args: String::new(),
                build_id: "build_cancel".into(),
                uninstall_action_path: String::new(),
                uninstall_action_args: String::new(),
            },
            chunks,
            files: vec![new_stw_file],
            custom_fields: HashMap::new(),
        };

        let target_stw = install_dir.join("Paks/stw_addon.pak");
        fs::write(temp_path_for(&target_stw), vec![0xAA_u8; 2048]).unwrap();
        fs::write(resume_path_for(&target_stw), b"{}").unwrap();

        let tag_set: HashSet<String> = ["GFP_SaveTheWorldRoot".to_string()].into_iter().collect();
        let plan = compute_delta_plan(&manifest, None, &install_dir, &tag_set, false).unwrap();

        let bundle = RemoteManifestBundle {
            manifest: manifest.clone(),
            raw_bytes: encode_binary_manifest(&manifest),
            mirrors: vec![CdnMirror {
                base_url: "http://127.0.0.1:1".into(),
                query_params: vec![],
            }],
            sd_meta: None,
            delta_merged_from: None,
        };

        let ctrl = DownloadController::new(0);
        ctrl.cancelled.store(true, Ordering::Relaxed);

        let res = execute_delta_plan(
            &reqwest::Client::new(),
            &storage,
            &bundle,
            &plan,
            "Fortnite",
            "item1",
            "fn",
            "Fortnite",
            &install_dir,
            &["GFP_SaveTheWorldRoot".into()],
            2,
            false,
            None,
            &ctrl,
            |_| {},
        )
        .await;

        assert!(matches!(res, Err(LauncherError::Cancelled)));
        // Temp + resume files must be deleted to free disk space
        assert!(!temp_path_for(&target_stw).exists());
        assert!(!resume_path_for(&target_stw).exists());
        assert!(!target_stw.exists());
        // Pre-existing core file must be 100% preserved!
        assert_eq!(fs::read(&existing_core).unwrap(), b"existing_core_game_bytes");

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn repair_mode_redownloads_same_size_corrupted_file_without_reusing_corrupted_bytes() {
        let tmp_root =
            std::env::temp_dir().join(format!("nexus_repair_test_{}", uuid::Uuid::new_v4()));
        let install_dir = tmp_root.join("Game");
        fs::create_dir_all(install_dir.join("Data")).unwrap();

        let g_ok = ChunkGuid([90, 0, 0, 1]);
        let g_bad = ChunkGuid([90, 0, 0, 2]);
        let ok_bytes = vec![0x11_u8; 4096];
        let good_bytes = vec![0x22_u8; 4096];
        let mut corrupted_bytes = vec![0x22_u8; 4096];
        corrupted_bytes[123] ^= 0xFF; // Same exact byte length, corrupted payload!

        fs::write(install_dir.join("Data/intact.bin"), &ok_bytes).unwrap();
        fs::write(install_dir.join("Data/corrupt.bin"), &corrupted_bytes).unwrap();

        let mut chunks = HashMap::new();
        chunks.insert(
            g_ok,
            ChunkInfo {
                guid: g_ok,
                hash: 1,
                sha_hash: sha1_of(&ok_bytes),
                group_num: 0,
                window_size: 4096,
                file_size: 200,
            },
        );
        chunks.insert(
            g_bad,
            ChunkInfo {
                guid: g_bad,
                hash: 2,
                sha_hash: sha1_of(&good_bytes),
                group_num: 0,
                window_size: 4096,
                file_size: 300,
            },
        );

        let manifest = Manifest {
            meta: make_meta("1.0.0"),
            chunks,
            files: vec![
                FileManifest {
                    filename: "Data/intact.bin".into(),
                    symlink_target: String::new(),
                    sha_hash: sha1_of(&ok_bytes),
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![ChunkPart {
                        guid: g_ok,
                        offset: 0,
                        size: 4096,
                        file_offset: 0,
                    }],
                    file_size: 4096,
                },
                FileManifest {
                    filename: "Data/corrupt.bin".into(),
                    symlink_target: String::new(),
                    sha_hash: sha1_of(&good_bytes),
                    file_flags: 0,
                    install_tags: vec![],
                    chunk_parts: vec![ChunkPart {
                        guid: g_bad,
                        offset: 0,
                        size: 4096,
                        file_offset: 0,
                    }],
                    file_size: 4096,
                },
            ],
            custom_fields: HashMap::new(),
        };

        let empty_tags: HashSet<String> = HashSet::new();
        // Verify report detects 1 intact, 1 corrupted (same-size)
        let report = verify_installed_files(&manifest, &install_dir, &empty_tags);
        assert_eq!(report.intact_files, 1);
        assert_eq!(report.missing_files, 0);
        assert_eq!(report.corrupted_files, 1);
        assert_eq!(report.broken_filenames, vec!["Data/corrupt.bin".to_string()]);

        // Repair mode (`verify_unchanged_sha = true`) MUST skip intact.bin AND redownload g_bad
        // from CDN (0 reused corrupted bytes!) even when `old_manifest` is the exact same manifest!
        let plan =
            compute_delta_plan(&manifest, Some(&manifest), &install_dir, &empty_tags, true)
                .unwrap();
        assert_eq!(plan.unchanged_files, 1);
        assert_eq!(plan.files_to_write.len(), 1);
        assert_eq!(plan.files_to_write[0].manifest_file.filename, "Data/corrupt.bin");
        assert_eq!(plan.reused_bytes, 0);
        assert!(plan.chunks_to_download.contains(&g_bad));
        assert!(!plan.chunks_to_download.contains(&g_ok));

        let _ = fs::remove_dir_all(&tmp_root);
    }
}
