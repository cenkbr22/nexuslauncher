use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

use crate::epic::downloader::{
    load_local_installed_manifest, DownloadController, DownloadProgressEvent,
};
use crate::epic::library::{
    collect_all_installed_games, manifest_matches_app, resolve_valid_local_manifest_path,
};
use crate::epic::manifest::{safe_join_install_path, Manifest};
use crate::storage::{InstalledGamesDb, LauncherSettings, StorageManager};

pub const FORTNITE_STW_ARTIFACT_ID: &str = "aa31f9e94e844b299ca757d1d0b97a09";
pub const FORTNITE_STW_ITEM_ID: &str = "0b41f0192f7f4f2691684581aedc0778";
pub const FORTNITE_STW_TAG: &str = "GFP_SaveTheWorldRoot";

pub const FORTNITE_LEGO_ARTIFACT_ID: &str = "94bc5ec13f8f438c97fdbef3e9019e27";
pub const FORTNITE_LEGO_ITEM_ID: &str = "b619cf61a4144d67bd753dc990637e7c";
pub const FORTNITE_LEGO_TAG: &str = "GFP_JunoRoot";

#[derive(Debug, Clone)]
pub struct InstallApiHandle {
    pub api_json_path: PathBuf,
    pub port: u16,
    pub machine_secret: String,
    pub ops_state: Arc<Mutex<InstallApiOpsState>>,
}

#[derive(Debug, Clone)]
pub struct InGameOperationRequest {
    pub operation_id: String,
    pub actions: Vec<InGameInstallAction>,
    pub raw_body: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InGameInstallAction {
    #[serde(rename = "type", default)]
    pub action_type: String,
    #[serde(rename = "sandboxId", default)]
    pub sandbox_id: String,
    #[serde(rename = "itemId", default)]
    pub item_id: String,
    #[serde(rename = "artifactId", default)]
    pub artifact_id: String,
    #[serde(default)]
    pub dir: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct TrackedOperation {
    pub id: String,
    pub status: String, // "Running" | "Success" | "Error" | "Cancelled"
    pub request_body: Value,
    pub error_code: Option<String>,
}

#[derive(Debug, Default)]
pub struct InstallApiOpsState {
    pub installations_rev: u64,
    pub operations_rev: u64,
    pub running: Option<TrackedOperation>,
    pub completed: Vec<TrackedOperation>,
}

impl InstallApiOpsState {
    pub fn installations_etag(&self) -> String {
        format!("{:032X}", self.installations_rev.max(1))
    }

    pub fn operations_etag(&self) -> String {
        format!("{:032X}", self.operations_rev.max(1))
    }

    pub fn mark_running(&mut self, id: String, request_body: Value) {
        self.operations_rev += 1;
        self.running = Some(TrackedOperation {
            id,
            status: "Running".into(),
            request_body,
            error_code: None,
        });
    }

    pub fn mark_finished(&mut self, id: &str, status: &str, error_code: Option<String>) {
        self.operations_rev += 1;
        if status == "Success" {
            self.installations_rev += 1;
        }
        let body = if let Some(ref r) = self.running {
            if r.id == id {
                let b = r.request_body.clone();
                self.running = None;
                b
            } else {
                json!({})
            }
        } else {
            json!({})
        };
        self.completed.push(TrackedOperation {
            id: id.to_string(),
            status: status.to_string(),
            request_body: body,
            error_code,
        });
        if self.completed.len() > 25 {
            self.completed.remove(0);
        }
    }
}

pub struct InstallApiContext {
    pub storage: StorageManager,
    pub installed: Arc<Mutex<InstalledGamesDb>>,
    pub settings: Arc<Mutex<LauncherSettings>>,
    pub active_download_ctrl: Arc<Mutex<Option<(String, DownloadController)>>>,
    pub latest_download_event: Arc<Mutex<Option<DownloadProgressEvent>>>,
    pub ops_state: Arc<Mutex<InstallApiOpsState>>,
    pub machine_secret: String,
    pub op_tx: mpsc::UnboundedSender<InGameOperationRequest>,
}

/// Starts the loopback-only (`127.0.0.1:0`) Epic-compatible Install API HTTP server
/// and writes `<AppData>/NexusLauncher/install_api.json` for `-eglv2apipath=...`.
pub async fn start_install_api_server(
    storage: StorageManager,
    installed: Arc<Mutex<InstalledGamesDb>>,
    settings: Arc<Mutex<LauncherSettings>>,
    active_download_ctrl: Arc<Mutex<Option<(String, DownloadController)>>>,
    latest_download_event: Arc<Mutex<Option<DownloadProgressEvent>>>,
) -> std::io::Result<(InstallApiHandle, mpsc::UnboundedReceiver<InGameOperationRequest>)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    // Also bind IPv6 loopback `[::1]:port` on the exact same port (best-effort) so
    // `http://localhost:<port>` works instantaneously on IPv6-first Windows setups.
    let listener_v6 = TcpListener::bind((std::net::Ipv6Addr::LOCALHOST, port))
        .await
        .ok();
    let machine_secret = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let api_json_path = storage.base_dir.join("install_api.json");

    let discovery_doc = json!({
        "version": "0.137.0+nexus",
        "machineSecret": machine_secret,
        "port": port
    });
    if let Ok(bytes) = serde_json::to_vec_pretty(&discovery_doc) {
        let _ = crate::storage::atomic_write(&api_json_path, &bytes);
    }

    let (op_tx, op_rx) = mpsc::unbounded_channel();
    let ops_state = Arc::new(Mutex::new(InstallApiOpsState {
        installations_rev: 1,
        operations_rev: 1,
        running: None,
        completed: Vec::new(),
    }));

    let ctx = Arc::new(InstallApiContext {
        storage,
        installed,
        settings,
        active_download_ctrl,
        latest_download_event,
        ops_state: ops_state.clone(),
        machine_secret: machine_secret.clone(),
        op_tx,
    });

    let ctx_v4 = ctx.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _peer)) = listener.accept().await else {
                break;
            };
            let ctx_c = ctx_v4.clone();
            tokio::spawn(async move {
                let _ = handle_connection(stream, ctx_c).await;
            });
        }
    });

    if let Some(v6) = listener_v6 {
        tokio::spawn(async move {
            loop {
                let Ok((stream, _peer)) = v6.accept().await else {
                    break;
                };
                let ctx_c = ctx.clone();
                tokio::spawn(async move {
                    let _ = handle_connection(stream, ctx_c).await;
                });
            }
        });
    }

    Ok((
        InstallApiHandle {
            api_json_path,
            port,
            machine_secret,
            ops_state,
        },
        op_rx,
    ))
}

/// Maps Epic's known hidden Fortnite add-on artifact IDs to their manifest install tag.
pub fn artifact_id_to_fortnite_tag(artifact_id: &str) -> Option<&'static str> {
    if artifact_id.eq_ignore_ascii_case(FORTNITE_STW_ARTIFACT_ID) {
        Some(FORTNITE_STW_TAG)
    } else if artifact_id.eq_ignore_ascii_case(FORTNITE_LEGO_ARTIFACT_ID) {
        Some(FORTNITE_LEGO_TAG)
    } else {
        None
    }
}

fn deterministic_install_id(app_name: &str, dir: &str) -> String {
    let digest = Sha1::digest(format!("nexus:{app_name}:{dir}").as_bytes());
    hex::encode(&digest[..16]).to_uppercase()
}

fn fortnite_dependency_config() -> Value {
    json!({
        "revision": 1,
        "aliases": {
            "Fortnite": "Fortnite",
            "FortniteJunoContent": FORTNITE_LEGO_ARTIFACT_ID,
            "FortniteStWContent": FORTNITE_STW_ARTIFACT_ID
        },
        "entries": {
            "Fortnite": {
                "namespace": "fn",
                "catalogItemId": "4fe75bbc5a674f4f9b356b5c90567da5",
                "dependencies": []
            },
            FORTNITE_LEGO_ARTIFACT_ID: {
                "namespace": "fn",
                "catalogItemId": FORTNITE_LEGO_ITEM_ID,
                "dependencies": ["Fortnite"]
            },
            FORTNITE_STW_ARTIFACT_ID: {
                "namespace": "fn",
                "catalogItemId": FORTNITE_STW_ITEM_ID,
                "dependencies": ["Fortnite"]
            }
        }
    })
}

fn is_tag_present_on_disk(manifest: &Manifest, install_dir: &Path, tag: &str) -> bool {
    let matching: Vec<_> = manifest
        .files
        .iter()
        .filter(|f| f.install_tags.iter().any(|t| t == tag))
        .collect();
    if matching.is_empty() {
        return false;
    }
    let step = (matching.len() / 25).max(1);
    let mut checked = 0usize;
    let mut present = 0usize;
    for f in matching.iter().step_by(step) {
        checked += 1;
        if let Ok(p) = safe_join_install_path(install_dir, &f.filename) {
            if p.exists() {
                present += 1;
            }
        }
    }
    checked > 0 && (present * 100 / checked) >= 60
}

/// Discovers every manifest install tag whose files are actually present on disk.
/// Essential for EGL v1 full installs, `LauncherInstalled.dat` entries, and imported
/// Fortnite folders whose `install_tags` list starts empty (`[]`), because passing
/// `"tags": [""]` over `-eglv2` causes Fortnite's `InstallBundleSourceLauncher` to skip
/// mounting core `Startup`/`Globals`/`FrontEnd`/`FortniteBR` paks and crash on boot.
fn detect_present_manifest_tags(manifest: &Manifest, install_dir: &Path) -> Vec<String> {
    manifest
        .all_install_tags()
        .into_iter()
        .filter(|tag| is_tag_present_on_disk(manifest, install_dir, tag))
        .collect()
}

// ── Minimal HTTP/1.1 Loopback Server ─────────────────────────────────────────

struct HttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut TcpStream) -> std::io::Result<Option<HttpRequest>> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];

    // 1. Read until `\r\n\r\n` header terminator (max 64 KiB headers)
    let header_end = loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "HTTP headers too large",
            ));
        }
    };

    let header_str = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = header_str.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut rl_parts = request_line.split_whitespace();
    let method = rl_parts.next().unwrap_or_default().to_uppercase();
    let raw_target = rl_parts.next().unwrap_or_default();
    let path = raw_target
        .split('?')
        .next()
        .unwrap_or(raw_target)
        .to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    // Handle `Expect: 100-continue` (libcurl sends this on JSON POSTs)
    if headers
        .get("expect")
        .is_some_and(|v| v.to_ascii_lowercase().contains("100-continue"))
    {
        stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
    }

    let content_length = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0)
        .min(8 * 1024 * 1024);

    let mut body = buf[header_end + 4..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_length);

    Ok(Some(HttpRequest {
        method,
        path,
        headers,
        body,
    }))
}

async fn send_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, String)],
    body: Option<&[u8]>,
) -> std::io::Result<()> {
    let payload = body.unwrap_or(&[]);
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: {}\r\n",
        payload.len()
    );
    if body.is_some() {
        head.push_str("Content-Type: application/json\r\n");
    }
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if !payload.is_empty() {
        stream.write_all(payload).await?;
    }
    stream.flush().await
}

fn etag_matches(if_none_match: Option<&String>, current_etag: &str) -> bool {
    let Some(raw) = if_none_match else {
        return false;
    };
    raw.split(',').any(|part| {
        let trimmed = part.trim();
        let no_weak = trimmed
            .strip_prefix("W/")
            .or_else(|| trimmed.strip_prefix("w/"))
            .unwrap_or(trimmed);
        let bare = no_weak.trim_matches('"');
        bare.eq_ignore_ascii_case(current_etag)
    })
}

async fn handle_connection(mut stream: TcpStream, ctx: Arc<InstallApiContext>) -> std::io::Result<()> {
    let Some(req) = read_http_request(&mut stream).await? else {
        return Ok(());
    };

    // Enforce machine secret header (Epic InstallApi.MachineSecretRejected -> 401)
    let secret_ok = req
        .headers
        .get("x-epic-machine-secret")
        .map(|s| s == &ctx.machine_secret)
        .unwrap_or(false);
    if !secret_ok {
        let body = serde_json::to_vec(&json!({ "error": "unauthorized" })).unwrap_or_default();
        return send_http_response(&mut stream, 401, "Unauthorized", &[], Some(&body)).await;
    }

    let base = "/api/v1/installation";
    let subpath = req.path.strip_prefix(base).unwrap_or("");

    match (req.method.as_str(), subpath) {
        ("POST", "/login") => send_http_response(&mut stream, 204, "No Content", &[], None).await,

        ("GET", "/installations") => {
            let etag = ctx.ops_state.lock().installations_etag();
            if etag_matches(req.headers.get("if-none-match"), &etag) {
                return send_http_response(
                    &mut stream,
                    304,
                    "Not Modified",
                    &[("ETag", etag)],
                    None,
                )
                .await;
            }

            let installed_db = ctx.installed.lock().clone();
            let settings = ctx.settings.lock().clone();
            let all = collect_all_installed_games(&installed_db, &settings);

            let mut list: Vec<Value> = Vec::new();
            let mut seen_install_ids: HashSet<String> = HashSet::new();
            for game in all.values() {
                // Skip standalone Fortnite add-on entries (emitted cleanly beneath Fortnite below)
                if artifact_id_to_fortnite_tag(&game.app_name).is_some() {
                    continue;
                }
                let install_dir = Path::new(&game.install_location);
                let resolved_manifest_path = resolve_valid_local_manifest_path(
                    install_dir,
                    &game.app_name,
                    game.manifest_path.as_deref(),
                )
                .or_else(|| {
                    let cached = ctx.storage.manifest_cache_path(&game.app_name);
                    if cached.is_file() && manifest_matches_app(&cached, &game.app_name) != Some(false)
                    {
                        Some(cached)
                    } else {
                        None
                    }
                });

                let Some(manifest_path_buf) = resolved_manifest_path else {
                    // Never hand Fortnite a non-existent `manifestPath` — `InstallBundleSourceLauncher`
                    // refuses to mount core paks and crashes immediately if the manifest is missing.
                    continue;
                };
                let manifest_path = manifest_path_buf.to_string_lossy().to_string();

                let is_fortnite = game.app_name.eq_ignore_ascii_case("Fortnite");
                let local_manifest = if is_fortnite {
                    std::fs::read(&manifest_path_buf)
                        .ok()
                        .and_then(|bytes| Manifest::parse(&bytes).ok())
                        .or_else(|| {
                            load_local_installed_manifest(&ctx.storage, &game.app_name, install_dir)
                        })
                } else {
                    None
                };

                let mut tags = game.install_tags.clone();
                if is_fortnite {
                    // Always merge every manifest tag whose files physically exist on disk
                    // so EGL v1 partial/empty InstallTags never omit `Startup`, `Globals`,
                    // `DefaultGameplayChunk`, `FrontEnd`, or `FortniteBR`.
                    if let Some(ref m) = local_manifest {
                        for detected in detect_present_manifest_tags(m, install_dir) {
                            if !tags.iter().any(|t| t == &detected) {
                                tags.push(detected);
                            }
                        }
                    }
                }
                if !tags.iter().any(|t| t.is_empty()) {
                    tags.insert(0, String::new());
                }

                let inst_id = deterministic_install_id(&game.app_name, &game.install_location);
                if !seen_install_ids.insert(inst_id.clone()) {
                    continue;
                }
                let mut entry = json!({
                    "installationId": inst_id,
                    "state": "Installed",
                    "dir": game.install_location,
                    "manifestPath": manifest_path,
                    "sandboxId": game.namespace,
                    "itemId": game.catalog_item_id,
                    "artifactId": game.app_name,
                    "tags": tags,
                    "pendingTags": [],
                    "manifestData": { "version": "1.1" }
                });

                if is_fortnite {
                    entry["dependencyConfig"] = fortnite_dependency_config();

                    // Also report STW / LEGO content add-ons if installed in this Fortnite folder
                    for (art_id, item_id, tag) in [
                        (FORTNITE_STW_ARTIFACT_ID, FORTNITE_STW_ITEM_ID, FORTNITE_STW_TAG),
                        (FORTNITE_LEGO_ARTIFACT_ID, FORTNITE_LEGO_ITEM_ID, FORTNITE_LEGO_TAG),
                    ] {
                        let has_tag = tags.iter().any(|t| t == tag)
                            || local_manifest
                                .as_ref()
                                .is_some_and(|m| is_tag_present_on_disk(m, install_dir, tag));
                        if has_tag {
                            let child_id =
                                deterministic_install_id(art_id, &game.install_location);
                            if seen_install_ids.insert(child_id.clone()) {
                                list.push(json!({
                                    "installationId": child_id,
                                    "state": "Installed",
                                    "dir": game.install_location,
                                    "manifestPath": manifest_path,
                                    "sandboxId": "fn",
                                    "itemId": item_id,
                                    "artifactId": art_id,
                                    "tags": [tag, ""],
                                    "pendingTags": [],
                                    "manifestData": { "version": "1.1" }
                                }));
                            }
                        }
                    }
                }

                list.push(entry);
            }

            let body = serde_json::to_vec(&json!({ "installations": list })).unwrap_or_default();
            send_http_response(
                &mut stream,
                200,
                "OK",
                &[("ETag", etag)],
                Some(&body),
            )
            .await
        }

        ("POST", "/queryManifestInfo") => {
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let Some(apps) = parsed.get("apps").and_then(|v| v.as_array()) else {
                let b = serde_json::to_vec(&json!({ "appsInfo": [] })).unwrap_or_default();
                return send_http_response(&mut stream, 200, "OK", &[], Some(&b)).await;
            };

            let installed_db = ctx.installed.lock().clone();
            let settings = ctx.settings.lock().clone();
            let all = collect_all_installed_games(&installed_db, &settings);

            let mut apps_info: Vec<Value> = Vec::with_capacity(apps.len());
            for app in apps {
                let sandbox = app.get("sandboxId").and_then(|v| v.as_str()).unwrap_or("");
                let item = app.get("itemId").and_then(|v| v.as_str()).unwrap_or("");
                let artifact = app.get("artifactId").and_then(|v| v.as_str()).unwrap_or("");
                if sandbox.is_empty() || item.is_empty() || artifact.is_empty() {
                    let err = serde_json::to_vec(
                        &json!({ "error": "app is missing sandboxId, itemId or artifactId" }),
                    )
                    .unwrap_or_default();
                    return send_http_response(&mut stream, 400, "Bad Request", &[], Some(&err))
                        .await;
                }

                // Resolve manifest from installed game (STW/LEGO share Fortnite's manifest)
                let base_game = all.get(artifact).or_else(|| {
                    if artifact_id_to_fortnite_tag(artifact).is_some() || sandbox == "fn" {
                        all.get("Fortnite")
                    } else {
                        None
                    }
                });

                let mut tag_sets_info: Vec<Value> = Vec::new();
                if let Some(game) = base_game {
                    let install_dir = Path::new(&game.install_location);
                    if let Some(manifest) =
                        load_local_installed_manifest(&ctx.storage, &game.app_name, install_dir)
                    {
                        let current_tags: HashSet<String> =
                            game.install_tags.iter().cloned().collect();
                        let (base_disk, base_dl) = manifest.calculate_sizes_for_tags(&current_tags);

                        let tag_sets = app
                            .get("tagSets")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();

                        for ts_val in tag_sets {
                            let mut req_tags: Vec<String> = ts_val
                                .as_array()
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                                        .collect()
                                })
                                .unwrap_or_default();
                            if req_tags.iter().all(|t| t.is_empty()) {
                                if let Some(mapped) = artifact_id_to_fortnite_tag(artifact) {
                                    req_tags.push(mapped.to_string());
                                }
                            }

                            // Compute total size of ONLY files matching `req_tags` (non-empty)
                            let non_empty: HashSet<String> = req_tags
                                .iter()
                                .filter(|t| !t.is_empty())
                                .cloned()
                                .collect();
                            let (total_build, total_dl) = if !non_empty.is_empty() {
                                let mut b = 0_u64;
                                let mut chunks = HashSet::new();
                                for f in &manifest.files {
                                    if f.install_tags.iter().any(|t| non_empty.contains(t)) {
                                        b += f.file_size;
                                        for cp in &f.chunk_parts {
                                            chunks.insert(cp.guid);
                                        }
                                    }
                                }
                                let dl: u64 = chunks
                                    .iter()
                                    .filter_map(|g| manifest.chunks.get(g))
                                    .map(|c| c.file_size)
                                    .sum();
                                (b, dl)
                            } else {
                                let set: HashSet<String> = req_tags.iter().cloned().collect();
                                manifest.calculate_sizes_for_tags(&set)
                            };

                            // Delta size on top of currently installed tags
                            let mut combined = current_tags.clone();
                            for t in &non_empty {
                                combined.insert(t.clone());
                            }
                            let (comb_disk, comb_dl) = manifest.calculate_sizes_for_tags(&combined);
                            let delta_build = comb_disk.saturating_sub(base_disk);
                            let delta_dl = comb_dl.saturating_sub(base_dl);

                            tag_sets_info.push(json!({
                                "deltaBuildSize": delta_build,
                                "totalBuildSize": total_build,
                                "deltaDownloadSize": delta_dl,
                                "totalDownloadSize": total_dl
                            }));
                        }
                    }
                }

                apps_info.push(json!({ "tagSetsInfo": tag_sets_info }));
            }

            let body = serde_json::to_vec(&json!({ "appsInfo": apps_info })).unwrap_or_default();
            send_http_response(&mut stream, 200, "OK", &[], Some(&body)).await
        }

        ("GET", "/operations") => {
            let (etag, has_running) = {
                let ops = ctx.ops_state.lock();
                if ops.running.is_some() {
                    // While a download is actively running, fold live progress into the ETag so
                    // Fortnite receives real-time % updates instead of staying stuck on 304.
                    let dl_sig = ctx
                        .latest_download_event
                        .lock()
                        .as_ref()
                        .map(|ev| {
                            format!(
                                "{}:{}:{}:{}",
                                ev.phase,
                                ev.downloaded_bytes / (256 * 1024),
                                ev.total_download_bytes,
                                ev.completed_files
                            )
                        })
                        .unwrap_or_else(|| "init".into());
                    let digest = Sha1::digest(
                        format!("{}:{dl_sig}", ops.operations_rev).as_bytes(),
                    );
                    (hex::encode(&digest[..16]).to_uppercase(), true)
                } else {
                    (ops.operations_etag(), false)
                }
            };

            if !has_running && etag_matches(req.headers.get("if-none-match"), &etag) {
                return send_http_response(
                    &mut stream,
                    304,
                    "Not Modified",
                    &[("ETag", etag)],
                    None,
                )
                .await;
            }

            let body = {
                let ops = ctx.ops_state.lock();
                let dl_ev = ctx.latest_download_event.lock().clone();
                let inst_rev = ops.installations_etag();

                let mut running_json: Vec<Value> = Vec::new();
                if let Some(ref r) = ops.running {
                    let (state_str, progress, dl_total, dl_done) = if let Some(ref ev) = dl_ev {
                        if ev.total_download_bytes > 0 {
                            let frac = (ev.downloaded_bytes as f64
                                / ev.total_download_bytes as f64)
                                .clamp(0.0, 0.999);
                            let st = match ev.phase.as_str() {
                                "paused" => "Paused",
                                "verifying" | "cleaning" => "Verifying",
                                "analyzing" | "staging" => "Initializing",
                                "completed" => "Completed",
                                _ => "Downloading",
                            };
                            (st, frac, ev.total_download_bytes, ev.downloaded_bytes)
                        } else {
                            // Avoid reporting `Downloading` with `0 / 0` which Fortnite UI renders as 100%
                            ("Initializing", 0.0, 0, 0)
                        }
                    } else {
                        ("Initializing", 0.0, 0, 0)
                    };

                    running_json.push(json!({
                        "id": r.id,
                        "status": r.status,
                        "installationsRevision": inst_rev,
                        "request": { "body": r.request_body },
                        "progress": {
                            "bpsOngoingStats": {
                                "state": state_str,
                                "updateProgress": progress,
                                "downloadSize": dl_total,
                                "downloadedBytes": dl_done
                            }
                        }
                    }));
                }

                let completed_json: Vec<Value> = ops
                    .completed
                    .iter()
                    .map(|c| {
                        json!({
                            "id": c.id,
                            "status": c.status,
                            "installationsRevision": inst_rev,
                            "errorCode": c.error_code,
                            "request": { "body": c.request_body },
                            "progress": {
                                "bpsOngoingStats": {
                                    "state": "Completed",
                                    "updateProgress": -1.0,
                                    "downloadSize": 0,
                                    "downloadedBytes": 0
                                }
                            }
                        })
                    })
                    .collect();

                serde_json::to_vec(&json!({
                    "running": running_json,
                    "queued": [],
                    "suspended": [],
                    "completed": completed_json
                }))
                .unwrap_or_default()
            };
            send_http_response(&mut stream, 200, "OK", &[("ETag", etag)], Some(&body)).await
        }

        ("POST", "/operations/install") => {
            let raw_body: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let actions: Vec<InGameInstallAction> = raw_body
                .get("actions")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();

            if actions.is_empty()
                || actions
                    .iter()
                    .any(|a| a.sandbox_id.is_empty() || a.artifact_id.is_empty())
            {
                let err = serde_json::to_vec(
                    &json!({ "error": "action is missing sandboxId or artifactId" }),
                )
                .unwrap_or_default();
                return send_http_response(&mut stream, 400, "Bad Request", &[], Some(&err)).await;
            }

            let op_id = uuid::Uuid::new_v4().simple().to_string()[..16].to_uppercase();
            ctx.ops_state
                .lock()
                .mark_running(op_id.clone(), raw_body.clone());

            let _ = ctx.op_tx.send(InGameOperationRequest {
                operation_id: op_id.clone(),
                actions,
                raw_body,
            });

            let body = serde_json::to_vec(&json!({ "operationId": op_id })).unwrap_or_default();
            send_http_response(&mut stream, 202, "Accepted", &[], Some(&body)).await
        }

        ("PATCH", p) if p.starts_with("/operations/") => {
            let op_id = p.trim_start_matches("/operations/");
            let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            if let Some(bps) = parsed.get("downloadRateLimitBps").and_then(|v| v.as_u64()) {
                if let Some((_, ref ctrl)) = *ctx.active_download_ctrl.lock() {
                    ctrl.speed_limit_bps
                        .store(bps, std::sync::atomic::Ordering::Relaxed);
                }
            }
            let body = serde_json::to_vec(&json!({
                "operationId": op_id,
                "status": "accepted"
            }))
            .unwrap_or_default();
            send_http_response(&mut stream, 202, "Accepted", &[], Some(&body)).await
        }

        ("DELETE", p) if p.starts_with("/operations/") => {
            let op_id = p.trim_start_matches("/operations/");
            if let Some((_, ref ctrl)) = *ctx.active_download_ctrl.lock() {
                ctrl.cancelled
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                ctrl.paused
                    .store(false, std::sync::atomic::Ordering::Relaxed);
            }
            ctx.ops_state
                .lock()
                .mark_finished(op_id, "Cancelled", None);
            send_http_response(&mut stream, 200, "OK", &[], None).await
        }

        ("POST", p) if p.starts_with("/operations/") && p.ends_with("/move-to-running") => {
            let op_id = p
                .trim_start_matches("/operations/")
                .trim_end_matches("/move-to-running");
            let etag = ctx.ops_state.lock().operations_etag();
            let body = serde_json::to_vec(&json!({
                "operationId": op_id,
                "status": "already-running"
            }))
            .unwrap_or_default();
            send_http_response(&mut stream, 200, "OK", &[("ETag", etag)], Some(&body)).await
        }

        ("POST", "/operations") => {
            send_http_response(&mut stream, 405, "Method Not Allowed", &[], None).await
        }
        ("GET", p) if p.starts_with("/operations/") => {
            send_http_response(&mut stream, 405, "Method Not Allowed", &[], None).await
        }
        _ => send_http_response(&mut stream, 404, "Not Found", &[], None).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::epic::manifest::test_helpers::encode_binary_manifest;
    use crate::epic::manifest::{ChunkGuid, ChunkInfo, ChunkPart, FileManifest, ManifestMeta};
    use crate::storage::InstalledGame;

    #[tokio::test]
    async fn install_api_loopback_protocol_and_ingame_query() {
        let tmp_root =
            std::env::temp_dir().join(format!("nexus_instapi_{}", uuid::Uuid::new_v4()));
        let storage = StorageManager::with_dir(tmp_root.join("appdata")).unwrap();
        let game_dir = tmp_root.join("Fortnite");
        std::fs::create_dir_all(&game_dir).unwrap();

        // Build tiny manifest with Core + LEGO + STW tags
        let g_core = ChunkGuid([1, 0, 0, 0]);
        let g_lego = ChunkGuid([2, 0, 0, 0]);
        let g_stw = ChunkGuid([3, 0, 0, 0]);
        let mut chunks = HashMap::new();
        chunks.insert(
            g_core,
            ChunkInfo {
                guid: g_core,
                hash: 1,
                sha_hash: [1; 20],
                group_num: 0,
                window_size: 1000,
                file_size: 900,
            },
        );
        chunks.insert(
            g_lego,
            ChunkInfo {
                guid: g_lego,
                hash: 2,
                sha_hash: [2; 20],
                group_num: 0,
                window_size: 9000,
                file_size: 8000,
            },
        );
        chunks.insert(
            g_stw,
            ChunkInfo {
                guid: g_stw,
                hash: 3,
                sha_hash: [3; 20],
                group_num: 0,
                window_size: 5000,
                file_size: 4500,
            },
        );
        let manifest = Manifest {
            meta: ManifestMeta {
                data_version: 2,
                feature_level: 18,
                is_file_data: false,
                app_id: 1,
                app_name: "Fortnite".into(),
                build_version: "44.10".into(),
                launch_exe: "FortniteLauncher.exe".into(),
                launch_command: String::new(),
                prereq_ids: vec![],
                prereq_name: String::new(),
                prereq_path: String::new(),
                prereq_args: String::new(),
                build_id: "B1".into(),
                uninstall_action_path: String::new(),
                uninstall_action_args: String::new(),
            },
            chunks,
            files: vec![
                FileManifest {
                    filename: "core.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [1; 20],
                    file_flags: 0,
                    install_tags: vec!["FortniteBR".into()],
                    chunk_parts: vec![ChunkPart { guid: g_core, offset: 0, size: 1000, file_offset: 0 }],
                    file_size: 1000,
                },
                FileManifest {
                    filename: "lego.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [2; 20],
                    file_flags: 0,
                    install_tags: vec![FORTNITE_LEGO_TAG.into()],
                    chunk_parts: vec![ChunkPart { guid: g_lego, offset: 0, size: 9000, file_offset: 0 }],
                    file_size: 9000,
                },
                FileManifest {
                    filename: "stw.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [3; 20],
                    file_flags: 0,
                    install_tags: vec![FORTNITE_STW_TAG.into()],
                    chunk_parts: vec![ChunkPart { guid: g_stw, offset: 0, size: 5000, file_offset: 0 }],
                    file_size: 5000,
                },
            ],
            custom_fields: HashMap::new(),
        };
        std::fs::write(
            storage.manifest_cache_path("Fortnite"),
            encode_binary_manifest(&manifest),
        )
        .unwrap();

        let mut db = InstalledGamesDb::default();
        db.games.insert(
            "Fortnite".into(),
            InstalledGame {
                app_name: "Fortnite".into(),
                catalog_item_id: "4fe75bbc5a674f4f9b356b5c90567da5".into(),
                namespace: "fn".into(),
                title: "Fortnite".into(),
                install_location: game_dir.to_string_lossy().to_string(),
                build_version: "44.10".into(),
                launch_executable: "FortniteLauncher.exe".into(),
                launch_command: String::new(),
                install_tags: vec!["FortniteBR".into()],
                install_size: 1000,
                manifest_path: None,
                custom_launch_args: String::new(),
                imported_from_egl: false,
                requires_ot: Some(false),
                third_party_provider: None,
            },
        );

        let installed_arc = Arc::new(Mutex::new(db));
        let (handle, mut op_rx) = start_install_api_server(
            storage,
            installed_arc.clone(),
            Arc::new(Mutex::new(LauncherSettings::default())),
            Arc::new(Mutex::new(None)),
            Arc::new(Mutex::new(None)),
        )
        .await
        .unwrap();

        assert!(handle.api_json_path.is_file());
        let base = format!("http://127.0.0.1:{}/api/v1/installation", handle.port);
        let client = reqwest::Client::new();

        // 1. Unauthorized without machine secret -> 401
        let r_unauth = client.post(format!("{base}/login")).send().await.unwrap();
        assert_eq!(r_unauth.status().as_u16(), 401);

        // 2. Authorized POST /login -> 204
        let r_login = client
            .post(format!("{base}/login"))
            .header("x-epic-machine-secret", &handle.machine_secret)
            .send()
            .await
            .unwrap();
        assert_eq!(r_login.status().as_u16(), 204);

        // 3. GET /installations returns Fortnite + dependencyConfig + ETag + 304 support
        let r_inst = client
            .get(format!("{base}/installations"))
            .header("x-epic-machine-secret", &handle.machine_secret)
            .send()
            .await
            .unwrap();
        assert_eq!(r_inst.status().as_u16(), 200);
        let _initial_etag = r_inst
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let inst_json: Value = r_inst.json().await.unwrap();
        let fn_entry = inst_json["installations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["artifactId"] == "Fortnite")
            .expect("Fortnite installation must be returned");
        assert!(fn_entry["dependencyConfig"]["aliases"]["FortniteJunoContent"].is_string());
        let resolved_manifest = fn_entry["manifestPath"].as_str().unwrap_or("");
        assert!(
            Path::new(resolved_manifest).is_file(),
            "manifestPath returned to Fortnite must exist on disk: {resolved_manifest}"
        );

        // Regression check: if `installed.json` holds a stale renamed manifest_path,
        // GET /installations MUST still return the live `.egstore/*.manifest` file on disk!
        {
            let mut db = installed_arc.lock();
            if let Some(g) = db.games.get_mut("Fortnite") {
                g.manifest_path = Some(
                    game_dir
                        .join(".egstore")
                        .join("DELETED_OLD_MANIFEST.manifest")
                        .to_string_lossy()
                        .to_string(),
                );
            }
            handle.ops_state.lock().installations_rev += 1;
        }
        let r_inst_stale = client
            .get(format!("{base}/installations"))
            .header("x-epic-machine-secret", &handle.machine_secret)
            .send()
            .await
            .unwrap();
        assert_eq!(r_inst_stale.status().as_u16(), 200);
        let etag = r_inst_stale
            .headers()
            .get("etag")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let stale_json: Value = r_inst_stale.json().await.unwrap();
        let fn_after = stale_json["installations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["artifactId"] == "Fortnite")
            .unwrap();
        let recovered_manifest = fn_after["manifestPath"].as_str().unwrap_or("");
        assert!(
            Path::new(recovered_manifest).is_file(),
            "stale manifestPath must auto-recover to live .egstore manifest: {recovered_manifest}"
        );

        let r_304 = client
            .get(format!("{base}/installations"))
            .header("x-epic-machine-secret", &handle.machine_secret)
            .header("If-None-Match", &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(r_304.status().as_u16(), 304);

        // 4. POST /queryManifestInfo returns exact LEGO & STW sizes!
        let r_q = client
            .post(format!("{base}/queryManifestInfo"))
            .header("x-epic-machine-secret", &handle.machine_secret)
            .json(&json!({
                "apps": [{
                    "sandboxId": "fn",
                    "itemId": "4fe75bbc5a674f4f9b356b5c90567da5",
                    "artifactId": "Fortnite",
                    "tagSets": [[FORTNITE_LEGO_TAG], [FORTNITE_STW_TAG]]
                }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_q.status().as_u16(), 200);
        let q_json: Value = r_q.json().await.unwrap();
        let ts = q_json["appsInfo"][0]["tagSetsInfo"].as_array().unwrap();
        assert_eq!(ts[0]["deltaBuildSize"], 9000);
        assert_eq!(ts[0]["deltaDownloadSize"], 8000);
        assert_eq!(ts[1]["deltaBuildSize"], 5000);
        assert_eq!(ts[1]["deltaDownloadSize"], 4500);

        // 5. POST /operations/install delivers STW install request to launcher worker
        let r_op = client
            .post(format!("{base}/operations/install"))
            .header("x-epic-machine-secret", &handle.machine_secret)
            .json(&json!({
                "actions": [{
                    "type": "InstallOrUpdate",
                    "sandboxId": "fn",
                    "itemId": FORTNITE_STW_ITEM_ID,
                    "artifactId": FORTNITE_STW_ARTIFACT_ID,
                    "tags": [""]
                }]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r_op.status().as_u16(), 202);
        let op_json: Value = r_op.json().await.unwrap();
        let op_id = op_json["operationId"].as_str().unwrap().to_string();
        let req_msg = op_rx.recv().await.unwrap();
        assert_eq!(req_msg.operation_id, op_id);
        assert_eq!(req_msg.actions[0].artifact_id, FORTNITE_STW_ARTIFACT_ID);

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[tokio::test]
    async fn install_api_backfills_empty_tags_and_deduplicates_stw_addon() {
        let tmp_root =
            std::env::temp_dir().join(format!("nexus_instapi_tags_{}", uuid::Uuid::new_v4()));
        let storage = StorageManager::with_dir(tmp_root.join("appdata")).unwrap();
        let game_dir = tmp_root.join("Fortnite");
        let egstore = game_dir.join(".egstore");
        std::fs::create_dir_all(&egstore).unwrap();
        std::fs::write(game_dir.join("startup.pak"), b"ok").unwrap();
        std::fs::write(game_dir.join("globals.pak"), b"ok").unwrap();
        std::fs::write(game_dir.join("br.pak"), b"ok").unwrap();
        std::fs::write(game_dir.join("stw.pak"), b"ok").unwrap();

        let g1 = ChunkGuid([10, 0, 0, 0]);
        let mut chunks = HashMap::new();
        chunks.insert(
            g1,
            ChunkInfo {
                guid: g1,
                hash: 1,
                sha_hash: [1; 20],
                group_num: 0,
                window_size: 1024,
                file_size: 100,
            },
        );
        let manifest = Manifest {
            meta: ManifestMeta {
                data_version: 2,
                feature_level: 18,
                is_file_data: false,
                app_id: 1,
                app_name: "Fortnite".into(),
                build_version: "44.10".into(),
                launch_exe: "FortniteLauncher.exe".into(),
                launch_command: " -obfuscationid=testkey".into(),
                prereq_ids: vec![],
                prereq_name: String::new(),
                prereq_path: String::new(),
                prereq_args: String::new(),
                build_id: "B1".into(),
                uninstall_action_path: String::new(),
                uninstall_action_args: String::new(),
            },
            chunks,
            files: vec![
                FileManifest {
                    filename: "startup.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [1; 20],
                    file_flags: 0,
                    install_tags: vec!["Startup".into()],
                    chunk_parts: vec![ChunkPart { guid: g1, offset: 0, size: 2, file_offset: 0 }],
                    file_size: 2,
                },
                FileManifest {
                    filename: "globals.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [2; 20],
                    file_flags: 0,
                    install_tags: vec!["Globals".into()],
                    chunk_parts: vec![ChunkPart { guid: g1, offset: 0, size: 2, file_offset: 0 }],
                    file_size: 2,
                },
                FileManifest {
                    filename: "br.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [3; 20],
                    file_flags: 0,
                    install_tags: vec!["FortniteBR".into()],
                    chunk_parts: vec![ChunkPart { guid: g1, offset: 0, size: 2, file_offset: 0 }],
                    file_size: 2,
                },
                FileManifest {
                    filename: "stw.pak".into(),
                    symlink_target: String::new(),
                    sha_hash: [4; 20],
                    file_flags: 0,
                    install_tags: vec![FORTNITE_STW_TAG.into()],
                    chunk_parts: vec![ChunkPart { guid: g1, offset: 0, size: 2, file_offset: 0 }],
                    file_size: 2,
                },
            ],
            custom_fields: HashMap::new(),
        };
        let fn_manifest_path = egstore.join("11111111111111111111111111111111.manifest");
        std::fs::write(&fn_manifest_path, encode_binary_manifest(&manifest)).unwrap();

        let mut db = InstalledGamesDb::default();
        db.games.insert(
            "Fortnite".into(),
            InstalledGame {
                app_name: "Fortnite".into(),
                catalog_item_id: "4fe75bbc5a674f4f9b356b5c90567da5".into(),
                namespace: "fn".into(),
                title: "Fortnite".into(),
                install_location: game_dir.to_string_lossy().to_string(),
                build_version: "44.10".into(),
                launch_executable: "FortniteLauncher.exe".into(),
                launch_command: String::new(),
                install_tags: vec![], // Simulates EGL v1 full install / LauncherInstalled.dat
                install_size: 100,
                manifest_path: None,
                custom_launch_args: String::new(),
                imported_from_egl: true,
                requires_ot: Some(false),
                third_party_provider: None,
            },
        );
        // Simulate a stray standalone STW record in installed DB
        db.games.insert(
            FORTNITE_STW_ARTIFACT_ID.into(),
            InstalledGame {
                app_name: FORTNITE_STW_ARTIFACT_ID.into(),
                catalog_item_id: FORTNITE_STW_ITEM_ID.into(),
                namespace: "fn".into(),
                title: "Fortnite Save the World Content".into(),
                install_location: game_dir.to_string_lossy().to_string(),
                build_version: "44.10".into(),
                launch_executable: String::new(),
                launch_command: String::new(),
                install_tags: vec![FORTNITE_STW_TAG.into()],
                install_size: 50,
                manifest_path: None,
                custom_launch_args: String::new(),
                imported_from_egl: true,
                requires_ot: Some(false),
                third_party_provider: None,
            },
        );

        let (handle, _op_rx) = start_install_api_server(
            storage,
            Arc::new(Mutex::new(db)),
            Arc::new(Mutex::new(LauncherSettings::default())),
            Arc::new(Mutex::new(None)),
            Arc::new(Mutex::new(None)),
        )
        .await
        .unwrap();

        let client = reqwest::Client::new();
        let resp = client
            .get(format!(
                "http://127.0.0.1:{}/api/v1/installation/installations",
                handle.port
            ))
            .header("x-epic-machine-secret", &handle.machine_secret)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        let body: Value = resp.json().await.unwrap();
        let arr = body["installations"].as_array().unwrap();

        let fn_entry = arr
            .iter()
            .find(|x| x["artifactId"] == "Fortnite")
            .expect("Fortnite entry present");
        let tags: Vec<&str> = fn_entry["tags"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(tags.contains(&"Startup"), "Startup tag must be auto-detected: {tags:?}");
        assert!(tags.contains(&"Globals"), "Globals tag must be auto-detected: {tags:?}");
        assert!(tags.contains(&"FortniteBR"), "FortniteBR tag must be auto-detected: {tags:?}");
        assert!(tags.contains(&FORTNITE_STW_TAG), "STW tag must be auto-detected: {tags:?}");

        let stw_entries: Vec<_> = arr
            .iter()
            .filter(|x| x["artifactId"] == FORTNITE_STW_ARTIFACT_ID)
            .collect();
        assert_eq!(stw_entries.len(), 1, "STW add-on must not be duplicated");

        let _ = std::fs::remove_dir_all(&tmp_root);
    }
}
