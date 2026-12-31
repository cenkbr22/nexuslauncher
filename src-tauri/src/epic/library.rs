use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use chrono::Utc;
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::{Digest, Sha1};

use crate::epic::auth::ensure_launcher_token;
use crate::epic::{CATALOG_SERVICE_HOST, LAUNCHER_SERVICE_HOST, LIBRARY_SERVICE_HOST};
use crate::error::{LauncherError, Result};
use crate::storage::{atomic_write, InstalledGame, InstalledGamesDb, LauncherSettings, StoredAccount};

pub const EGL_INSTALLED_DAT_PATH: &str =
    r"C:\ProgramData\Epic\UnrealEngineLauncher\LauncherInstalled.dat";
pub const EGL_MANIFESTS_DIR_PATH: &str =
    r"C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests";

#[derive(Debug, Clone, Deserialize)]
pub struct EpicAssetEntry {
    #[serde(rename = "appName")]
    pub app_name: String,
    #[serde(rename = "catalogItemId")]
    pub catalog_item_id: String,
    pub namespace: String,
    #[serde(rename = "buildVersion", default)]
    pub build_version: String,
    #[serde(rename = "assetId", default)]
    pub asset_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryGame {
    pub app_name: String,
    pub catalog_item_id: String,
    pub namespace: String,
    pub title: String,
    pub developer: Option<String>,
    pub description: Option<String>,
    pub box_art_url: Option<String>,
    pub wide_art_url: Option<String>,
    #[serde(default)]
    pub hero_art_url: Option<String>,
    pub remote_build_version: String,
    pub is_installed: bool,
    pub install_location: Option<String>,
    pub installed_build_version: Option<String>,
    pub install_size: u64,
    pub install_tags: Vec<String>,
    pub update_available: bool,
    pub is_fortnite: bool,
    pub custom_launch_args: String,
    pub imported_from_egl: bool,
    #[serde(default)]
    pub preferred_account_id: Option<String>,
    #[serde(default)]
    pub total_playtime_secs: u64,
    #[serde(default)]
    pub playtime_synced_from_epic: bool,
    #[serde(default)]
    pub last_played_at: Option<String>,
    /// Third-party companion launcher required (`"ubisoft"`, `"ea"`, `"rockstar"`), if any.
    #[serde(default)]
    pub third_party_provider: Option<String>,
}

pub fn apply_game_prefs_to_library(
    games: &mut [LibraryGame],
    prefs: &crate::storage::GamePrefsDb,
) {
    for g in games.iter_mut() {
        let key = g.app_name.trim().to_ascii_lowercase();
        if let Some(p) = prefs.games.get(&key) {
            g.preferred_account_id = p.preferred_account_id.clone();
            if let Some(ref saved_args) = p.custom_launch_args {
                g.custom_launch_args = saved_args.clone();
            }
            if !g.playtime_synced_from_epic {
                g.total_playtime_secs = p.total_playtime_secs;
            }
            g.last_played_at = p.last_played_at.clone();
        }
    }
}

/// Parses Epic's `library-service` playtime response (either `/all` array or `/artifact/{id}` object)
/// into a lowercase `artifact_id -> total_seconds` map.
pub fn parse_epic_playtime_json(val: &Value) -> HashMap<String, u64> {
    let mut map = HashMap::new();
    let mut ingest = |obj: &Value| {
        let Some(artifact) = obj
            .get("artifactId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        if let Some(secs) = obj.get("totalTime").and_then(|v| v.as_u64()) {
            map.insert(artifact.to_ascii_lowercase(), secs);
        }
    };

    if let Some(arr) = val.as_array() {
        for item in arr {
            ingest(item);
        }
    } else if val.is_object() {
        if let Some(arr) = val
            .get("records")
            .or_else(|| val.get("data"))
            .and_then(|v| v.as_array())
        {
            for item in arr {
                ingest(item);
            }
        } else {
            ingest(val);
        }
    }
    map
}

/// Fetches the account's official cloud playtime (in seconds) from Epic Games' `library-service`
/// (`/all` for the full library, with a dedicated `/artifact/Fortnite` lookup fallback so Fortnite's
/// playtime ALWAYS matches Epic Games Launcher exactly).
pub async fn fetch_epic_library_playtime(
    http: &reqwest::Client,
    launcher_token: &str,
    account_id: &str,
) -> HashMap<String, u64> {
    let mut map = HashMap::new();

    let all_url = format!(
        "{LIBRARY_SERVICE_HOST}/library/api/public/playtime/account/{account_id}/all"
    );
    if let Ok(resp) = http
        .get(&all_url)
        .header("Authorization", format!("Bearer {launcher_token}"))
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(10))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                map.extend(parse_epic_playtime_json(&val));
            }
        }
    }

    // Guarantee exact Fortnite playtime via `/artifact/Fortnite` if `/all` omitted it or failed
    if !map.contains_key("fortnite") {
        let fn_url = format!(
            "{LIBRARY_SERVICE_HOST}/library/api/public/playtime/account/{account_id}/artifact/Fortnite"
        );
        if let Ok(resp) = http
            .get(&fn_url)
            .header("Authorization", format!("Bearer {launcher_token}"))
            .header("Accept", "application/json")
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    map.extend(parse_epic_playtime_json(&val));
                }
            }
        }
    }

    map
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EglInstallationEntry {
    #[serde(rename = "InstallLocation")]
    install_location: String,
    #[serde(rename = "NamespaceId", default)]
    namespace_id: String,
    #[serde(rename = "ItemId", default)]
    item_id: String,
    #[serde(rename = "ArtifactId", default)]
    artifact_id: String,
    #[serde(rename = "AppVersion", default)]
    app_version: String,
    #[serde(rename = "AppName")]
    app_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct EglInstalledDat {
    #[serde(rename = "InstallationList", default)]
    installation_list: Vec<EglInstallationEntry>,
}

/// Returns the official Epic Games Launcher v2 (`com.epicgames.eglv2`) local data directory if present.
pub fn eglv2_data_dir() -> Option<PathBuf> {
    let dir = dirs::data_local_dir()?.join("com.epicgames.eglv2");
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

/// Replays EGL v2's append-only `installations.jsonl` (`jsonl_txlog` format v1).
/// Returns `(raw_data_lines, live_records_by_id, deleted_ids)`.
fn parse_eglv2_installations_log(
    path: &Path,
) -> (Vec<String>, HashMap<String, Value>, HashSet<String>) {
    let mut raw_lines = Vec::new();
    let mut live: HashMap<String, Value> = HashMap::new();
    let mut deleted_ids: HashSet<String> = HashSet::new();

    let Ok(content) = fs::read_to_string(path) else {
        return (raw_lines, live, deleted_ids);
    };

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        // Skip txlog header line (`{"version":1,"writtenAt":"...","entries":N}`)
        if idx == 0 && val.get("version").is_some() && val.get("entries").is_some() {
            continue;
        }
        raw_lines.push(trimmed.to_string());
        if let Some(id) = val.get("installationId").and_then(|v| v.as_str()) {
            let id_str = id.to_string();
            if val.get("deleted").and_then(|v| v.as_bool()).unwrap_or(false) {
                live.remove(&id_str);
                deleted_ids.insert(id_str);
            } else {
                live.insert(id_str, val);
            }
        }
    }

    (raw_lines, live, deleted_ids)
}

fn write_eglv2_installations_log(path: &Path, raw_lines: &[String], now_iso: &str) -> Result<()> {
    let header = json!({
        "version": 1,
        "writtenAt": now_iso,
        "entries": raw_lines.len(),
    });
    let mut out = String::with_capacity(raw_lines.iter().map(|s| s.len() + 1).sum::<usize>() + 128);
    out.push_str(&serde_json::to_string(&header)?);
    out.push('\n');
    for line in raw_lines {
        out.push_str(line);
        out.push('\n');
    }
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    atomic_write(path, out.as_bytes())
}

fn fortnite_dependency_config_json() -> Value {
    json!({
        "revision": 1,
        "aliases": {
            "Fortnite": "Fortnite",
            "FortniteJunoContent": "94bc5ec13f8f438c97fdbef3e9019e27",
            "FortniteStWContent": "aa31f9e94e844b299ca757d1d0b97a09"
        },
        "entries": {
            "94bc5ec13f8f438c97fdbef3e9019e27": {
                "namespace": "fn",
                "catalogItemId": "b619cf61a4144d67bd753dc990637e7c",
                "dependencies": ["Fortnite"]
            },
            "Fortnite": {
                "namespace": "fn",
                "catalogItemId": "4fe75bbc5a674f4f9b356b5c90567da5",
                "dependencies": []
            },
            "aa31f9e94e844b299ca757d1d0b97a09": {
                "namespace": "fn",
                "catalogItemId": "0b41f0192f7f4f2691684581aedc0778",
                "dependencies": ["Fortnite"]
            }
        }
    })
}

fn looks_like_hex_app_id(s: &str) -> bool {
    let t = s.trim();
    t.len() == 32 && t.chars().all(|c| c.is_ascii_hexdigit())
}

fn fallback_display_title(raw_title: Option<&str>, app_name: &str, loc: &Path) -> String {
    if let Some(t) = raw_title.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if !looks_like_hex_app_id(t) {
            return t.to_string();
        }
    }
    if !app_name.trim().is_empty() && !looks_like_hex_app_id(app_name) {
        return app_name.trim().to_string();
    }
    if let Some(folder) = loc.file_name().and_then(|n| n.to_str()) {
        let trimmed = folder.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    app_name.to_string()
}

/// Reads Epic Games Launcher v2 (`installations.jsonl`), legacy EGL v1 (`Data\Manifests\*.item`),
/// AND `LauncherInstalled.dat` (if present on this Windows PC) so games installed by any official
/// Epic launcher stay 100% visible.
pub fn scan_egl_installed_dat() -> HashMap<String, InstalledGame> {
    let mut map = HashMap::new();

    // 0. Read official EGL v2 `installations.jsonl` (2026+ Epic Games Launcher)
    if let Some(eglv2_dir) = eglv2_data_dir() {
        let log_path = eglv2_dir.join("installations.jsonl");
        let (_, live, _) = parse_eglv2_installations_log(&log_path);
        let mut child_tags_by_parent: HashMap<String, Vec<String>> = HashMap::new();
        for val in live.values() {
            if !val.get("complete").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            if let Some(parent_id) = val
                .get("parentInstallationId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
            {
                if let Some(arr) = val.get("tags").and_then(|v| v.as_array()) {
                    let entry = child_tags_by_parent
                        .entry(parent_id.to_string())
                        .or_default();
                    for t in arr {
                        if let Some(s) = t.as_str() {
                            if !s.is_empty() && !entry.iter().any(|x| x == s) {
                                entry.push(s.to_string());
                            }
                        }
                    }
                }
            }
        }
        for (inst_id, val) in &live {
            if !val.get("complete").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            // Skip add-on child records (their tags are merged into their parent game)
            if val
                .get("parentInstallationId")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
            {
                continue;
            }
            let app_name = val
                .get("artifactId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let raw_loc = val
                .get("dir")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if app_name.is_empty() || raw_loc.is_empty() {
                continue;
            }
            let normalized_loc = raw_loc.replace('/', "\\").trim_end_matches('\\').to_string();
            let loc = PathBuf::from(&normalized_loc);
            if !loc.is_dir() || is_xbox_store_install(&loc) {
                continue;
            }
            let manifest_path = find_egstore_manifest_for_app(&loc, &app_name, Some(inst_id))
                .map(|mp| mp.to_string_lossy().to_string());
            let raw_exe = val
                .get("launchExecutable")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace('/', "\\");
            let launch_exe = if !raw_exe.is_empty() {
                raw_exe
            } else {
                detect_launch_executable(&app_name, &loc)
                    .unwrap_or_else(|| default_launch_exe_for(&app_name))
            };
            let raw_launch_cmd = val
                .get("launchCommand")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let launch_command = if !raw_launch_cmd.trim().is_empty() {
                raw_launch_cmd
            } else {
                extract_local_manifest_launch_command(&loc, &app_name, manifest_path.as_deref())
                    .unwrap_or_default()
            };
            let mut install_tags: Vec<String> = val
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| t.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            if let Some(extra) = child_tags_by_parent.get(inst_id) {
                for t in extra {
                    if !install_tags.iter().any(|x| x == t) {
                        install_tags.push(t.clone());
                    }
                }
            }
            let summary_size = fs::read_to_string(
                eglv2_dir
                    .join("cache")
                    .join("manifest-summaries")
                    .join(format!("{inst_id}.json")),
            )
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|v| v.get("installSize").and_then(|s| s.as_u64()))
            .unwrap_or(0);
            let size = if summary_size > 0 {
                summary_size
            } else {
                estimate_quick_size_from_manifest(manifest_path.as_deref())
            };

            let fallback_title = fallback_display_title(None, &app_name, &loc);
            map.insert(
                app_name.clone(),
                InstalledGame {
                    app_name: app_name.clone(),
                    catalog_item_id: val
                        .get("itemId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    namespace: val
                        .get("namespace")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    title: fallback_title,
                    install_location: normalized_loc,
                    build_version: val
                        .get("version")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    launch_executable: launch_exe,
                    launch_command,
                    install_tags,
                    install_size: size,
                    manifest_path,
                    custom_launch_args: String::new(),
                    imported_from_egl: true,
                    requires_ot: None,
                    third_party_provider: None,
                },
            );
        }
    }

    // 1. Read official EGL v1 `.item` manifests (backfill missing fields for EGL v2 entries
    //    and fold child add-on records like Save the World / LEGO into their parent game)
    let manifests_dir = Path::new(EGL_MANIFESTS_DIR_PATH);
    let mut egl1_child_tags_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    if manifests_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(manifests_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()) != Some("item") {
                    continue;
                }
                let Ok(raw) = fs::read_to_string(&p) else {
                    continue;
                };
                let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                if val
                    .get("bIsIncompleteInstall")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    continue;
                }
                let app_name = val
                    .get("AppName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let raw_loc = val
                    .get("InstallLocation")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                if app_name.is_empty() || raw_loc.is_empty() {
                    continue;
                }

                let install_tags: Vec<String> = val
                    .get("InstallTags")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|t| t.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();

                // Detect child add-ons (e.g. Fortnite Save the World / LEGO Content) so they
                // enrich their parent game's tags instead of colliding as separate game cards
                // or duplicating installation IDs in the loopback Install API.
                let main_game_app = val
                    .get("MainGameAppName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let host_guid = val
                    .get("HostInstallationGuid")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let has_host_guid =
                    !host_guid.is_empty() && !host_guid.chars().all(|c| c == '0');
                let mapped_fn_tag =
                    crate::epic::install_api::artifact_id_to_fortnite_tag(&app_name);
                let is_child_addon = has_host_guid
                    || (!main_game_app.is_empty() && !main_game_app.eq_ignore_ascii_case(&app_name))
                    || mapped_fn_tag.is_some();
                if is_child_addon {
                    let parent_key = if !main_game_app.is_empty() {
                        main_game_app.to_string()
                    } else if mapped_fn_tag.is_some() {
                        "Fortnite".to_string()
                    } else {
                        continue;
                    };
                    let bucket = egl1_child_tags_by_parent.entry(parent_key).or_default();
                    for t in install_tags {
                        if !t.is_empty() && !bucket.iter().any(|x| x == &t) {
                            bucket.push(t);
                        }
                    }
                    if let Some(tag) = mapped_fn_tag {
                        if !bucket.iter().any(|x| x == tag) {
                            bucket.push(tag.to_string());
                        }
                    }
                    continue;
                }

                let item_guid = val
                    .get("InstallationGuid")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .or_else(|| p.file_stem().and_then(|s| s.to_str()));
                let item_launch_cmd = val
                    .get("LaunchCommand")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                if let Some(existing) = map.get_mut(&app_name) {
                    if existing.launch_command.trim().is_empty() && !item_launch_cmd.trim().is_empty()
                    {
                        existing.launch_command = item_launch_cmd;
                    }
                    let has_valid_manifest = existing
                        .manifest_path
                        .as_deref()
                        .is_some_and(|mp| Path::new(mp).is_file());
                    if !has_valid_manifest {
                        let loc_existing = PathBuf::from(&existing.install_location);
                        if let Some(mp) =
                            find_egstore_manifest_for_app(&loc_existing, &app_name, item_guid)
                        {
                            existing.manifest_path = Some(mp.to_string_lossy().to_string());
                        }
                    }
                    for t in install_tags {
                        if !t.is_empty() && !existing.install_tags.iter().any(|x| x == &t) {
                            existing.install_tags.push(t);
                        }
                    }
                    if existing.requires_ot.is_none() {
                        existing.requires_ot = val
                            .get("OwnershipToken")
                            .and_then(|v| v.as_str())
                            .map(|s| s.eq_ignore_ascii_case("true"));
                    }
                    continue;
                }

                let normalized_loc = raw_loc.replace('/', "\\");
                let loc = PathBuf::from(&normalized_loc);
                if !loc.is_dir() || is_xbox_store_install(&loc) {
                    continue;
                }
                let manifest_path = find_egstore_manifest_for_app(&loc, &app_name, item_guid)
                    .map(|mp| mp.to_string_lossy().to_string());
                let raw_exe = val
                    .get("LaunchExecutable")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .replace('/', "\\");
                let launch_exe = if !raw_exe.is_empty() {
                    raw_exe
                } else {
                    detect_launch_executable(&app_name, &loc)
                        .unwrap_or_else(|| default_launch_exe_for(&app_name))
                };
                let launch_command = if !item_launch_cmd.trim().is_empty() {
                    item_launch_cmd
                } else {
                    extract_local_manifest_launch_command(&loc, &app_name, manifest_path.as_deref())
                        .unwrap_or_default()
                };
                let item_size = val.get("InstallSize").and_then(|v| v.as_u64()).unwrap_or(0);
                let size = if item_size > 0 {
                    item_size
                } else {
                    estimate_quick_size_from_manifest(manifest_path.as_deref())
                };
                let title = fallback_display_title(
                    val.get("DisplayName").and_then(|v| v.as_str()),
                    &app_name,
                    &loc,
                );

                map.insert(
                    app_name.clone(),
                    InstalledGame {
                        app_name,
                        catalog_item_id: val
                            .get("CatalogItemId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        namespace: val
                            .get("CatalogNamespace")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        title,
                        install_location: normalized_loc,
                        build_version: val
                            .get("AppVersionString")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        launch_executable: launch_exe,
                        launch_command,
                        install_tags,
                        install_size: size,
                        manifest_path,
                        custom_launch_args: String::new(),
                        imported_from_egl: true,
                        requires_ot: val
                            .get("OwnershipToken")
                            .and_then(|v| v.as_str())
                            .map(|s| s.eq_ignore_ascii_case("true")),
                        third_party_provider: val
                            .get("ThirdPartyManagedApp")
                            .and_then(|v| v.as_str())
                            .and_then(crate::epic::third_party::normalize_provider_name),
                    },
                );
            }
        }
    }
    for (parent_app, extra_tags) in egl1_child_tags_by_parent {
        if let Some((_, parent_game)) = map
            .iter_mut()
            .find(|(k, _)| k.eq_ignore_ascii_case(&parent_app))
        {
            for t in extra_tags {
                if !parent_game.install_tags.iter().any(|x| x == &t) {
                    parent_game.install_tags.push(t);
                }
            }
        }
    }

    // 2. Also read LauncherInstalled.dat for any games missing from Manifests/*.item
    let path = Path::new(EGL_INSTALLED_DAT_PATH);
    if !path.exists() {
        return map;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return map;
    };
    let Ok(parsed) = serde_json::from_str::<EglInstalledDat>(&raw) else {
        return map;
    };
    for entry in parsed.installation_list {
        if map.contains_key(&entry.app_name)
            || crate::epic::install_api::artifact_id_to_fortnite_tag(&entry.app_name).is_some()
        {
            continue;
        }
        let loc = PathBuf::from(&entry.install_location);
        if !loc.exists() || is_xbox_store_install(&loc) {
            continue;
        }
        let manifest_path = find_egstore_manifest_for_app(&loc, &entry.app_name, None)
            .map(|p| p.to_string_lossy().to_string());
        let launch_exe = detect_launch_executable(&entry.app_name, &loc)
            .unwrap_or_else(|| default_launch_exe_for(&entry.app_name));
        let launch_command =
            extract_local_manifest_launch_command(&loc, &entry.app_name, manifest_path.as_deref())
                .unwrap_or_default();
        let size = estimate_quick_size_from_manifest(manifest_path.as_deref());
        let title = fallback_display_title(None, &entry.app_name, &loc);
        map.insert(
            entry.app_name.clone(),
            InstalledGame {
                app_name: entry.app_name.clone(),
                catalog_item_id: entry.item_id,
                namespace: entry.namespace_id,
                title,
                install_location: entry.install_location,
                build_version: entry.app_version,
                launch_executable: launch_exe,
                launch_command,
                install_tags: vec![],
                install_size: size,
                manifest_path,
                custom_launch_args: String::new(),
                imported_from_egl: true,
                requires_ot: None,
                third_party_provider: None,
            },
        );
    }
    map
}

fn to_egl_forward_slashes(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

fn find_existing_egl_item_guid(manifests_dir: &Path, app_name: &str) -> Option<(String, String)> {
    let entries = fs::read_dir(manifests_dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) != Some("item") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let item_app = val.get("AppName").and_then(|v| v.as_str()).unwrap_or("");
        if item_app.eq_ignore_ascii_case(app_name) {
            let stem = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            let guid = val
                .get("InstallationGuid")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| stem.clone());
            if !guid.is_empty() {
                let file_stem = if stem.is_empty() { guid.clone() } else { stem };
                return Some((guid, file_stem));
            }
        }
    }
    None
}

fn find_existing_mancpn_guid(egstore_dir: &Path) -> Option<String> {
    let entries = fs::read_dir(egstore_dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) == Some("mancpn") {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                if stem.len() == 32 && stem.chars().all(|c| c.is_ascii_hexdigit()) {
                    return Some(stem.to_uppercase());
                }
            }
        }
    }
    None
}

/// Full official Epic Games Launcher interoperability sync (BOTH EGL v2 + Legacy EGL v1!):
/// Writes ALL files official Epic Games Launchers read to display the game as natively installed:
/// 1. `<install_dir>\.egstore\<GUID>.manifest` & `<GUID>.mancpn`
/// 2. EGL v2 (`%LOCALAPPDATA%\com.epicgames.eglv2\`): `installations.jsonl`, `cache\manifest-summaries\<GUID>.json`, `cache\disk-size-cache.json`
/// 3. EGL v1 (`C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests\<GUID>.item`)
/// 4. `C:\ProgramData\Epic\UnrealEngineLauncher\LauncherInstalled.dat`
pub fn sync_game_to_egl(
    game: &InstalledGame,
    raw_manifest_bytes: Option<&[u8]>,
) -> Result<Option<PathBuf>> {
    let eglv2 = eglv2_data_dir();
    sync_game_to_egl_paths(
        game,
        raw_manifest_bytes,
        Path::new(EGL_MANIFESTS_DIR_PATH),
        Path::new(EGL_INSTALLED_DAT_PATH),
        eglv2.as_deref(),
    )
}

pub fn sync_game_to_egl_paths(
    game: &InstalledGame,
    raw_manifest_bytes: Option<&[u8]>,
    manifests_dir: &Path,
    installed_dat_path: &Path,
    eglv2_dir: Option<&Path>,
) -> Result<Option<PathBuf>> {
    let install_dir = Path::new(&game.install_location);
    if !install_dir.is_dir() || is_xbox_store_install(install_dir) {
        return Ok(None);
    }

    let egstore_dir = install_dir.join(".egstore");
    let _ = fs::create_dir_all(&egstore_dir);

    // Load EGL v2 ledger first (if present) so we reuse any live installationId and NEVER reuse a deleted ID!
    let eglv2_log_path = eglv2_dir.map(|d| d.join("installations.jsonl"));
    let (mut v2_lines, v2_live, v2_deleted) = match &eglv2_log_path {
        Some(p) => parse_eglv2_installations_log(p),
        None => (Vec::new(), HashMap::new(), HashSet::new()),
    };

    let existing_v2_live_id = v2_live.iter().find_map(|(id, val)| {
        let art = val.get("artifactId").and_then(|v| v.as_str()).unwrap_or("");
        if val.get("parentInstallationId").is_none() && art.eq_ignore_ascii_case(&game.app_name) {
            Some(id.clone())
        } else {
            None
        }
    });

    // 1. Resolve unified InstallationGuid (prefer live EGL v2 ID -> EGL v1 `.item` -> `.mancpn` -> fresh UUID)
    let (install_guid, item_file_stem) = if let Some(v2_id) = existing_v2_live_id {
        let stem = find_existing_egl_item_guid(manifests_dir, &game.app_name)
            .map(|(_, s)| s)
            .unwrap_or_else(|| v2_id.clone());
        (v2_id, stem)
    } else if let Some((g, s)) = find_existing_egl_item_guid(manifests_dir, &game.app_name)
        .filter(|(g, _)| !v2_deleted.contains(g))
    {
        (g, s)
    } else {
        let g = find_existing_mancpn_guid(&egstore_dir)
            .filter(|g| !v2_deleted.contains(g))
            .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string().to_uppercase());
        (g.clone(), g)
    };

    // 2. Obtain binary manifest bytes (passed in directly, or existing `.egstore/*.manifest`)
    let existing_manifest_path =
        find_egstore_manifest_for_app(install_dir, &game.app_name, Some(&install_guid));
    let owned_manifest_bytes: Option<Vec<u8>> = if raw_manifest_bytes.is_some() {
        None
    } else {
        existing_manifest_path
            .as_ref()
            .and_then(|p| fs::read(p).ok())
    };
    let manifest_bytes_slice: Option<&[u8]> =
        raw_manifest_bytes.or(owned_manifest_bytes.as_deref());

    let mut manifest_hash = String::new();
    let mut final_manifest_path: Option<PathBuf> = None;

    if let Some(bytes) = manifest_bytes_slice {
        manifest_hash = hex::encode(Sha1::digest(bytes)).to_uppercase();
        let target_manifest = egstore_dir.join(format!("{install_guid}.manifest"));
        // Write `<GUID>.manifest` (exact filename official EGL looks up via InstallationGuid)
        let should_write = match fs::metadata(&target_manifest) {
            Ok(m) => m.len() != bytes.len() as u64,
            Err(_) => true,
        };
        if should_write || raw_manifest_bytes.is_some() {
            let _ = fs::write(&target_manifest, bytes);
        }
        // Remove stale differently-named `.manifest` files in `.egstore` belonging to THIS app
        // (never delete sibling add-on manifests such as STW/LEGO in shared Fortnite `.egstore`).
        if let Ok(entries) = fs::read_dir(&egstore_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()) == Some("manifest")
                    && p != target_manifest
                    && manifest_matches_app(&p, &game.app_name) != Some(false)
                {
                    let _ = fs::remove_file(p);
                }
            }
        }
        final_manifest_path = Some(target_manifest);
    }

    // 3. Write `<install_dir>\.egstore\<GUID>.mancpn`
    let mancpn_path = egstore_dir.join(format!("{install_guid}.mancpn"));
    let mancpn_json = json!({
        "FormatVersion": 0,
        "AppName": game.app_name,
        "LabelName": "Live-Windows",
        "BuildVersion": game.build_version,
        "CatalogItemId": game.catalog_item_id,
        "CatalogNamespace": game.namespace,
        "AssetId": game.app_name,
    });
    if let Ok(serialized) = serde_json::to_string_pretty(&mancpn_json) {
        let _ = atomic_write(&mancpn_path, serialized.as_bytes());
    }
    if let Ok(entries) = fs::read_dir(&egstore_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) == Some("mancpn") && p != mancpn_path {
                // Only remove stale `.mancpn` files belonging to THIS app (never delete
                // sibling add-on `.mancpn` files such as Fortnite Save the World / LEGO).
                let belongs_to_this_app = fs::read_to_string(&p)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                    .and_then(|v| {
                        v.get("AppName")
                            .and_then(|x| x.as_str())
                            .map(|s| s.eq_ignore_ascii_case(&game.app_name))
                    })
                    .unwrap_or(false);
                if belongs_to_this_app {
                    let _ = fs::remove_file(p);
                }
            }
        }
    }

    // 4. Write official EGL `<manifests_dir>\<item_file_stem>.item`
    let install_loc_fwd = to_egl_forward_slashes(install_dir);
    let manifest_loc_fwd = format!("{install_loc_fwd}/.egstore");
    let staging_loc_fwd = format!("{install_loc_fwd}/.egstore/bps");
    let launch_exe_fwd = game.launch_executable.replace('\\', "/");
    let folder_name = install_dir
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&game.app_name)
        .to_string();
    let display_name = if game.title.trim().is_empty() {
        game.app_name.clone()
    } else {
        game.title.clone()
    };
    let install_session_id = uuid::Uuid::new_v4().simple().to_string().to_uppercase();

    #[derive(Serialize)]
    #[allow(non_snake_case)]
    struct EglItemManifest<'a> {
        FormatVersion: u32,
        bIsIncompleteInstall: bool,
        LaunchCommand: &'a str,
        LaunchExecutable: &'a str,
        ManifestLocation: &'a str,
        ManifestHash: &'a str,
        bIsApplication: bool,
        bIsExecutable: bool,
        bIsManaged: bool,
        bNeedsValidation: bool,
        bRequiresAuth: bool,
        bAllowMultipleInstances: bool,
        bCanRunOffline: bool,
        bAllowUriCmdArgs: bool,
        bCanUpdateOffline: bool,
        BaseURLs: Vec<String>,
        BuildLabel: &'static str,
        AppCategories: Vec<&'static str>,
        ChunkDbs: Vec<String>,
        CompatibleApps: Vec<String>,
        DisplayName: &'a str,
        InstallationGuid: &'a str,
        InstallLocation: &'a str,
        InstallSessionId: &'a str,
        InstallTags: &'a [String],
        InstallComponents: Vec<String>,
        HostInstallationGuid: &'static str,
        PrereqIds: Vec<String>,
        PrereqSHA1Hash: &'static str,
        LastPrereqSucceededSHA1Hash: &'static str,
        StagingLocation: &'a str,
        TechnicalType: &'static str,
        VaultThumbnailUrl: &'static str,
        VaultTitleText: &'static str,
        InstallSize: u64,
        MainWindowProcessName: &'static str,
        ProcessNames: Vec<String>,
        BackgroundProcessNames: Vec<String>,
        IgnoredProcessNames: Vec<String>,
        DlcProcessNames: Vec<String>,
        MandatoryAppFolderName: &'a str,
        OwnershipToken: &'static str,
        SidecarConfigRevision: u32,
        CatalogNamespace: &'a str,
        CatalogItemId: &'a str,
        AppName: &'a str,
        AppVersionString: &'a str,
        MainGameCatalogNamespace: &'a str,
        MainGameCatalogItemId: &'a str,
        MainGameAppName: &'a str,
        AllowedUriEnvVars: Vec<String>,
    }

    let item_json = EglItemManifest {
        FormatVersion: 0,
        bIsIncompleteInstall: false,
        LaunchCommand: &game.launch_command,
        LaunchExecutable: &launch_exe_fwd,
        ManifestLocation: &manifest_loc_fwd,
        ManifestHash: &manifest_hash,
        bIsApplication: false,
        bIsExecutable: true,
        bIsManaged: false,
        bNeedsValidation: false,
        bRequiresAuth: true,
        bAllowMultipleInstances: false,
        bCanRunOffline: false,
        bAllowUriCmdArgs: false,
        bCanUpdateOffline: false,
        BaseURLs: vec![],
        BuildLabel: "Live",
        AppCategories: vec!["public", "games", "applications"],
        ChunkDbs: vec![],
        CompatibleApps: vec![],
        DisplayName: &display_name,
        InstallationGuid: &install_guid,
        InstallLocation: &install_loc_fwd,
        InstallSessionId: &install_session_id,
        InstallTags: &game.install_tags,
        InstallComponents: vec![],
        HostInstallationGuid: "00000000000000000000000000000000",
        PrereqIds: vec![],
        PrereqSHA1Hash: "",
        LastPrereqSucceededSHA1Hash: "",
        StagingLocation: &staging_loc_fwd,
        TechnicalType: "public,games,applications",
        VaultThumbnailUrl: "",
        VaultTitleText: "",
        InstallSize: game.install_size,
        MainWindowProcessName: "",
        ProcessNames: vec![],
        BackgroundProcessNames: vec![],
        IgnoredProcessNames: vec![],
        DlcProcessNames: vec![],
        MandatoryAppFolderName: &folder_name,
        OwnershipToken: if game.requires_ot == Some(true) {
            "true"
        } else {
            "false"
        },
        SidecarConfigRevision: 0,
        CatalogNamespace: &game.namespace,
        CatalogItemId: &game.catalog_item_id,
        AppName: &game.app_name,
        AppVersionString: &game.build_version,
        MainGameCatalogNamespace: &game.namespace,
        MainGameCatalogItemId: &game.catalog_item_id,
        MainGameAppName: &game.app_name,
        AllowedUriEnvVars: vec![],
    };

    if fs::create_dir_all(manifests_dir).is_ok() {
        let item_path = manifests_dir.join(format!("{item_file_stem}.item"));
        let mut final_val = serde_json::to_value(&item_json).ok();
        // If an official EGL v1 `.item` file already exists, preserve its existing metadata
        // (`BaseURLs`, `InstallComponents`, `PrereqIds`, `PrereqSHA1Hash`, `ChunkDbs`, etc.)
        // and NEVER blank out an existing `ManifestHash` when manifest bytes were unavailable!
        if let (Some(Value::Object(new_map)), Ok(existing_raw)) =
            (final_val.as_mut(), fs::read_to_string(&item_path))
        {
            if let Ok(Value::Object(mut existing_map)) = serde_json::from_str::<Value>(&existing_raw)
            {
                let preserve_if_non_empty = [
                    "BaseURLs",
                    "ChunkDbs",
                    "CompatibleApps",
                    "InstallComponents",
                    "PrereqIds",
                    "PrereqSHA1Hash",
                    "LastPrereqSucceededSHA1Hash",
                    "ProcessNames",
                    "BackgroundProcessNames",
                    "IgnoredProcessNames",
                    "DlcProcessNames",
                    "MainWindowProcessName",
                    "AllowedUriEnvVars",
                    "HostInstallationGuid",
                    "InstallSessionId",
                ];
                for key in preserve_if_non_empty {
                    if let Some(old_v) = existing_map.get(key) {
                        let non_empty = match old_v {
                            Value::Array(a) => !a.is_empty(),
                            Value::String(s) => !s.is_empty(),
                            _ => false,
                        };
                        if non_empty {
                            new_map.insert(key.to_string(), old_v.clone());
                        }
                    }
                }
                if manifest_hash.is_empty() {
                    if let Some(old_hash) = existing_map
                        .get("ManifestHash")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        new_map.insert("ManifestHash".to_string(), json!(old_hash));
                    }
                }
                // Merge updated fields into existing_map so any extra official EGL keys are kept too
                for (k, v) in new_map.iter() {
                    existing_map.insert(k.clone(), v.clone());
                }
                final_val = Some(Value::Object(existing_map));
            }
        }
        if let Some(val) = final_val {
            if let Ok(serialized) = serde_json::to_string_pretty(&val) {
                let _ = atomic_write(&item_path, serialized.as_bytes());
            }
        }
    }

    // 5. Also update LauncherInstalled.dat
    let _ = sync_to_egl_installed_dat_at(game, installed_dat_path);

    // 6. Sync to Epic Games Launcher v2 (`%LOCALAPPDATA%\com.epicgames.eglv2\`) if installed!
    if let Some(v2_dir) = eglv2_dir {
        let now_iso = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let is_fortnite = game.app_name.eq_ignore_ascii_case("Fortnite");

        // Prepare EGL v2 tags (always includes "" base tag; for Fortnite, STW & LEGO live as child add-ons)
        let has_stw = is_fortnite
            && game
                .install_tags
                .iter()
                .any(|t| t == crate::epic::install_api::FORTNITE_STW_TAG);
        let has_lego = is_fortnite
            && game
                .install_tags
                .iter()
                .any(|t| t == crate::epic::install_api::FORTNITE_LEGO_TAG);

        let mut base_tags: Vec<String> = vec![String::new()];
        for t in &game.install_tags {
            if t.is_empty() {
                continue;
            }
            if is_fortnite
                && (t == crate::epic::install_api::FORTNITE_STW_TAG
                    || t == crate::epic::install_api::FORTNITE_LEGO_TAG)
            {
                continue;
            }
            if !base_tags.iter().any(|x| x == t) {
                base_tags.push(t.clone());
            }
        }

        let mut v2_changed = false;

        let already_up_to_date = v2_live.get(&install_guid).map(|cur| {
            let cur_complete = cur.get("complete").and_then(|v| v.as_bool()).unwrap_or(false);
            let cur_ver = cur.get("version").and_then(|v| v.as_str()).unwrap_or("");
            let cur_dir = cur
                .get("dir")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_string();
            let target_dir = game
                .install_location
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_string();
            let cur_tags: HashSet<String> = cur
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let target_tags: HashSet<String> = base_tags.iter().cloned().collect();
            let same_install = cur_complete
                && cur_ver == game.build_version
                && cur_dir.eq_ignore_ascii_case(&target_dir);
            same_install && (raw_manifest_bytes.is_none() || cur_tags == target_tags)
        }).unwrap_or(false);

        if !already_up_to_date {
            let mut main_rec = json!({
                "installationId": install_guid,
                "complete": true,
                "dir": game.install_location,
                "platform": "Windows",
                "namespace": game.namespace,
                "itemId": game.catalog_item_id,
                "artifactId": game.app_name,
                "version": game.build_version,
                "tags": base_tags,
                "sidecar": { "revision": 0 },
                "launchCommand": game.launch_command,
                "launchExecutable": launch_exe_fwd,
                "writtenAt": now_iso,
            });
            if is_fortnite {
                if let Some(obj) = main_rec.as_object_mut() {
                    obj.insert("dependencyConfig".into(), fortnite_dependency_config_json());
                }
            }
            if let Ok(line) = serde_json::to_string(&main_rec) {
                v2_lines.push(line);
                v2_changed = true;
            }
        }

        // Sync Fortnite STW & LEGO child add-on entries in EGL v2
        if is_fortnite {
            let addons = [
                (
                    has_stw,
                    "aa31f9e94e844b299ca757d1d0b97a09",
                    "0b41f0192f7f4f2691684581aedc0778",
                    crate::epic::install_api::FORTNITE_STW_TAG,
                ),
                (
                    has_lego,
                    "94bc5ec13f8f438c97fdbef3e9019e27",
                    "b619cf61a4144d67bd753dc990637e7c",
                    crate::epic::install_api::FORTNITE_LEGO_TAG,
                ),
            ];
            for (installed, art_id, cat_id, tag_name) in addons {
                let existing_child = v2_live.iter().find_map(|(id, val)| {
                    if val
                        .get("artifactId")
                        .and_then(|v| v.as_str())
                        .map(|s| s.eq_ignore_ascii_case(art_id))
                        .unwrap_or(false)
                    {
                        Some((id.clone(), val))
                    } else {
                        None
                    }
                });

                if installed {
                    let child_matches = existing_child
                        .as_ref()
                        .map(|(_, val)| {
                            val.get("complete").and_then(|v| v.as_bool()).unwrap_or(false)
                                && val.get("version").and_then(|v| v.as_str()) == Some(game.build_version.as_str())
                                && val.get("parentInstallationId").and_then(|v| v.as_str())
                                    == Some(install_guid.as_str())
                        })
                        .unwrap_or(false);
                    if !child_matches {
                        let child_id = existing_child
                            .map(|(id, _)| id)
                            .unwrap_or_else(|| {
                                uuid::Uuid::new_v4().simple().to_string().to_uppercase()
                            });
                        let child_rec = json!({
                            "installationId": child_id,
                            "complete": true,
                            "dir": format!("{install_loc_fwd}/"),
                            "platform": "Windows",
                            "namespace": "fn",
                            "itemId": cat_id,
                            "artifactId": art_id,
                            "version": game.build_version,
                            "tags": ["", tag_name],
                            "parentInstallationId": install_guid,
                            "launchCommand": "",
                            "launchExecutable": "",
                            "writtenAt": now_iso,
                        });
                        if let Ok(line) = serde_json::to_string(&child_rec) {
                            v2_lines.push(line);
                            v2_changed = true;
                        }
                    }
                } else if let Some((child_id, _)) = existing_child {
                    let del_rec = json!({
                        "installationId": child_id,
                        "deleted": true,
                        "writtenAt": now_iso,
                    });
                    if let Ok(line) = serde_json::to_string(&del_rec) {
                        v2_lines.push(line);
                        v2_changed = true;
                    }
                }
            }
        }

        if v2_changed {
            if let Some(ref log_path) = eglv2_log_path {
                let _ = write_eglv2_installations_log(log_path, &v2_lines, &now_iso);
            }
        }

        // Write `cache\manifest-summaries\<install_guid>.json` (exact formatVersion: 3)
        if let Some(bytes) = manifest_bytes_slice {
            let (file_count, dl_size, inst_size) =
                if let Ok(parsed) = crate::epic::manifest::Manifest::parse(bytes) {
                    let fc = parsed.files.len();
                    let ds: u64 = parsed.chunks.values().map(|c| c.file_size).sum();
                    let isz = if game.install_size > 0 {
                        game.install_size
                    } else {
                        parsed.files.iter().map(|f| f.file_size).sum()
                    };
                    (fc, ds, isz)
                } else {
                    (0, 0, game.install_size)
                };
            let non_empty_tags: Vec<&str> = base_tags
                .iter()
                .filter(|t| !t.is_empty())
                .map(|s| s.as_str())
                .collect();
            let summary = json!({
                "formatVersion": 3,
                "buildVersion": game.build_version,
                "manifestBytes": bytes.len(),
                "manifestSha1": manifest_hash.to_lowercase(),
                "fileCount": file_count,
                "installSize": inst_size,
                "downloadSize": dl_size,
                "tags": non_empty_tags,
                "ownershipToken": if game.requires_ot == Some(true) {
                    json!("true")
                } else {
                    Value::Null
                },
            });
            let summaries_dir = v2_dir.join("cache").join("manifest-summaries");
            let _ = fs::create_dir_all(&summaries_dir);
            if let Ok(s) = serde_json::to_string(&summary) {
                let _ = atomic_write(&summaries_dir.join(format!("{install_guid}.json")), s.as_bytes());
            }
        }

        // Upsert `cache\disk-size-cache.json`
        let disk_cache_path = v2_dir.join("cache").join("disk-size-cache.json");
        let mut disk_entries: Vec<Value> = fs::read_to_string(&disk_cache_path)
            .ok()
            .and_then(|r| serde_json::from_str::<Value>(&r).ok())
            .and_then(|v| v.get("entries").and_then(|e| e.as_array()).cloned())
            .unwrap_or_default();
        disk_entries.retain(|e| {
            !e.pointer("/app_id/appName")
                .and_then(|v| v.as_str())
                .map(|s| s.eq_ignore_ascii_case(&game.app_name))
                .unwrap_or(false)
        });
        disk_entries.push(json!({
            "app_id": {
                "namespaceId": game.namespace,
                "itemId": game.catalog_item_id,
                "appName": game.app_name,
            },
            "bytes": game.install_size as f64,
            "measured_at_ms": Utc::now().timestamp_millis() as f64,
        }));
        if let Ok(serialized) = serde_json::to_string_pretty(&json!({ "entries": disk_entries })) {
            let _ = atomic_write(&disk_cache_path, serialized.as_bytes());
        }
    }

    Ok(final_manifest_path)
}

/// Best-effort sync of our installed game into Epic Games Launcher's `LauncherInstalled.dat`
/// so both launchers stay interoperable.
pub fn sync_to_egl_installed_dat(game: &InstalledGame) -> Result<()> {
    sync_to_egl_installed_dat_at(game, Path::new(EGL_INSTALLED_DAT_PATH))
}

fn sync_to_egl_installed_dat_at(game: &InstalledGame, path: &Path) -> Result<()> {
    let mut dat = if path.exists() {
        fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str::<EglInstalledDat>(&raw).ok())
            .unwrap_or_default()
    } else {
        EglInstalledDat::default()
    };

    let entry = EglInstallationEntry {
        install_location: game.install_location.clone(),
        namespace_id: game.namespace.clone(),
        item_id: game.catalog_item_id.clone(),
        artifact_id: game.app_name.clone(),
        app_version: game.build_version.clone(),
        app_name: game.app_name.clone(),
    };

    if let Some(existing) = dat
        .installation_list
        .iter_mut()
        .find(|e| e.app_name.eq_ignore_ascii_case(&game.app_name))
    {
        *existing = entry;
    } else {
        dat.installation_list.push(entry);
    }

    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let serialized = serde_json::to_string_pretty(&dat)?;
    // Ignore permission errors if ProgramData isn't writable without admin rights
    let _ = atomic_write(path, serialized.as_bytes());
    Ok(())
}

pub fn remove_from_egl_installed_dat(app_name: &str) {
    let eglv2 = eglv2_data_dir();
    remove_from_egl_manifests_at(
        app_name,
        Path::new(EGL_MANIFESTS_DIR_PATH),
        Path::new(EGL_INSTALLED_DAT_PATH),
        eglv2.as_deref(),
    );
}

pub fn remove_from_egl_manifests_at(
    app_name: &str,
    manifests_dir: &Path,
    installed_dat_path: &Path,
    eglv2_dir: Option<&Path>,
) {
    // 1. Clean EGL v2 `installations.jsonl` + manifest-summaries + disk-size-cache
    if let Some(v2_dir) = eglv2_dir {
        let log_path = v2_dir.join("installations.jsonl");
        let (mut v2_lines, v2_live, _) = parse_eglv2_installations_log(&log_path);
        let mut to_delete: Vec<String> = v2_live
            .iter()
            .filter_map(|(id, val)| {
                let art = val.get("artifactId").and_then(|v| v.as_str()).unwrap_or("");
                if art.eq_ignore_ascii_case(app_name) {
                    Some(id.clone())
                } else {
                    None
                }
            })
            .collect();
        // Also tombstone any child add-on entries whose parent is being deleted
        let parents: HashSet<String> = to_delete.iter().cloned().collect();
        for (id, val) in &v2_live {
            if let Some(pid) = val.get("parentInstallationId").and_then(|v| v.as_str()) {
                if parents.contains(pid) && !to_delete.contains(id) {
                    to_delete.push(id.clone());
                }
            }
        }
        if !to_delete.is_empty() {
            let now_iso = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
            for id in &to_delete {
                let del_rec = json!({
                    "installationId": id,
                    "deleted": true,
                    "writtenAt": now_iso,
                });
                if let Ok(line) = serde_json::to_string(&del_rec) {
                    v2_lines.push(line);
                }
                let _ = fs::remove_file(
                    v2_dir
                        .join("cache")
                        .join("manifest-summaries")
                        .join(format!("{id}.json")),
                );
            }
            let _ = write_eglv2_installations_log(&log_path, &v2_lines, &now_iso);
        }

        let disk_cache_path = v2_dir.join("cache").join("disk-size-cache.json");
        if let Ok(raw) = fs::read_to_string(&disk_cache_path) {
            if let Ok(mut parsed) = serde_json::from_str::<Value>(&raw) {
                if let Some(arr) = parsed.get_mut("entries").and_then(|e| e.as_array_mut()) {
                    let before = arr.len();
                    arr.retain(|e| {
                        !e.pointer("/app_id/appName")
                            .and_then(|v| v.as_str())
                            .map(|s| s.eq_ignore_ascii_case(app_name))
                            .unwrap_or(false)
                    });
                    if arr.len() != before {
                        if let Ok(serialized) = serde_json::to_string_pretty(&parsed) {
                            let _ = atomic_write(&disk_cache_path, serialized.as_bytes());
                        }
                    }
                }
            }
        }
    }

    // 2. Clean EGL v1 `.item` manifests
    if manifests_dir.is_dir() {
        if let Ok(entries) = fs::read_dir(manifests_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()) != Some("item") {
                    continue;
                }
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        if val
                            .get("AppName")
                            .and_then(|v| v.as_str())
                            .map(|s| s.eq_ignore_ascii_case(app_name))
                            .unwrap_or(false)
                        {
                            let _ = fs::remove_file(&p);
                        }
                    }
                }
            }
        }
    }

    if !installed_dat_path.exists() {
        return;
    }
    if let Ok(raw) = fs::read_to_string(installed_dat_path) {
        if let Ok(mut dat) = serde_json::from_str::<EglInstalledDat>(&raw) {
            let before = dat.installation_list.len();
            dat.installation_list
                .retain(|e| !e.app_name.eq_ignore_ascii_case(app_name));
            if dat.installation_list.len() != before {
                if let Ok(serialized) = serde_json::to_string_pretty(&dat) {
                    let _ = atomic_write(installed_dat_path, serialized.as_bytes());
                }
            }
        }
    }
}

/// Checks whether a `.manifest` file inside `.egstore` belongs to `app_name`.
/// Reads the sibling `<GUID>.mancpn` first (~250 bytes) and falls back to fast
/// `Manifest::parse_meta_from_file` (~64 KiB prefix read). Returns `None` if neither
/// specifies an app name (e.g., synthetic test fixtures).
pub fn manifest_matches_app(manifest_path: &Path, app_name: &str) -> Option<bool> {
    let target = app_name.trim();
    if target.is_empty() {
        return Some(true);
    }
    let mancpn = manifest_path.with_extension("mancpn");
    if mancpn.is_file() {
        if let Ok(raw) = fs::read_to_string(&mancpn) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(m_app) = val
                    .get("AppName")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    return Some(m_app.eq_ignore_ascii_case(target));
                }
            }
        }
    }
    if let Ok(meta) = crate::epic::manifest::Manifest::parse_meta_from_file(manifest_path) {
        let m_app = meta.app_name.trim();
        if !m_app.is_empty() {
            return Some(m_app.eq_ignore_ascii_case(target));
        }
    }
    None
}

/// Finds the latest `.manifest` inside `<install_dir>/.egstore` that belongs to `app_name`.
/// Prevents shared-folder add-on manifests (such as Fortnite Save the World / LEGO Content)
/// from shadowing the main game's manifest when official EGL updates add-ons after the base game.
pub fn find_egstore_manifest_for_app(
    install_dir: &Path,
    app_name: &str,
    preferred_guid: Option<&str>,
) -> Option<PathBuf> {
    let egstore = install_dir.join(".egstore");
    if !egstore.is_dir() {
        return None;
    }

    if let Some(guid) = preferred_guid.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let direct = egstore.join(format!("{guid}.manifest"));
        if direct.is_file() && manifest_matches_app(&direct, app_name) != Some(false) {
            return Some(direct);
        }
    }

    let mut manifests: Vec<(std::time::SystemTime, u64, PathBuf)> = Vec::new();
    if let Ok(entries) = fs::read_dir(&egstore) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) == Some("manifest") {
                let meta = entry.metadata().ok();
                let mtime = meta
                    .as_ref()
                    .and_then(|m| m.modified().ok())
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                manifests.push((mtime, len, p));
            }
        }
    }
    manifests.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    if app_name.trim().is_empty() {
        return manifests.into_iter().next().map(|(_, _, p)| p);
    }

    // Pass 1: exact AppName match (newest/largest first)
    for (_, _, p) in &manifests {
        if manifest_matches_app(p, app_name) == Some(true) {
            return Some(p.clone());
        }
    }
    // Pass 2: unknown/blank AppName fallback (never pick a manifest owned by a different app)
    for (_, _, p) in &manifests {
        if manifest_matches_app(p, app_name).is_none() {
            return Some(p.clone());
        }
    }
    None
}

/// Finds the latest `.manifest` inside `<install_dir>/.egstore` (created by official EGL or Nexus).
pub fn find_egstore_manifest(install_dir: &Path) -> Option<PathBuf> {
    find_egstore_manifest_for_app(install_dir, "", None)
}

/// Resolves the freshest valid local `.manifest` file on disk for `app_name`.
/// Always prefers a matching `.egstore/*.manifest` over a stale/mismatched cached path.
pub fn resolve_valid_local_manifest_path(
    install_dir: &Path,
    app_name: &str,
    existing_manifest_path: Option<&str>,
) -> Option<PathBuf> {
    if let Some(eg) = find_egstore_manifest_for_app(install_dir, app_name, None) {
        return Some(eg);
    }
    existing_manifest_path
        .map(PathBuf::from)
        .filter(|p| p.is_file() && manifest_matches_app(p, app_name) != Some(false))
}

/// Fast metadata reader (<1 ms) for an installed game's matching local `.manifest`.
pub fn extract_local_manifest_meta(
    install_dir: &Path,
    app_name: &str,
    existing_manifest_path: Option<&str>,
) -> Option<crate::epic::manifest::ManifestMeta> {
    let mp = resolve_valid_local_manifest_path(install_dir, app_name, existing_manifest_path)?;
    crate::epic::manifest::Manifest::parse_meta_from_file(&mp).ok()
}

/// Extracts a non-empty `LaunchCommand` (e.g. `-obfuscationid=...` for Fortnite) from the
/// matching local `.manifest` on disk.
pub fn extract_local_manifest_launch_command(
    install_dir: &Path,
    app_name: &str,
    existing_manifest_path: Option<&str>,
) -> Option<String> {
    let meta = extract_local_manifest_meta(install_dir, app_name, existing_manifest_path)?;
    if meta.launch_command.trim().is_empty() {
        None
    } else {
        Some(meta.launch_command)
    }
}

fn estimate_quick_size_from_manifest(manifest_path: Option<&str>) -> u64 {
    let Some(p) = manifest_path else {
        return 0;
    };
    let Ok(bytes) = fs::read(p) else {
        return 0;
    };
    let Ok(m) = crate::epic::manifest::Manifest::parse(&bytes) else {
        return 0;
    };
    m.files.iter().map(|f| f.file_size).sum()
}

pub fn default_launch_exe_for(app_name: &str) -> String {
    if app_name.eq_ignore_ascii_case("Fortnite") {
        r"FortniteGame\Binaries\Win64\FortniteLauncher.exe".to_string()
    } else {
        String::new()
    }
}

/// Maps Epic's Fortnite add-on catalog items (Save the World / LEGO Fortnite) to their
/// manifest install tag inside the shared `Fortnite` installation.
pub fn fortnite_addon_tag_for_asset(
    app_name: &str,
    catalog_item_id: &str,
    namespace: &str,
    title: &str,
) -> Option<&'static str> {
    if app_name.eq_ignore_ascii_case("Fortnite") {
        return None;
    }
    if let Some(tag) = crate::epic::install_api::artifact_id_to_fortnite_tag(app_name) {
        return Some(tag);
    }
    if catalog_item_id.eq_ignore_ascii_case(crate::epic::install_api::FORTNITE_STW_ITEM_ID) {
        return Some(crate::epic::install_api::FORTNITE_STW_TAG);
    }
    if catalog_item_id.eq_ignore_ascii_case(crate::epic::install_api::FORTNITE_LEGO_ITEM_ID) {
        return Some(crate::epic::install_api::FORTNITE_LEGO_TAG);
    }
    if namespace.eq_ignore_ascii_case("fn") {
        let lower = title.to_lowercase();
        if lower.contains("save the world") || lower.contains("dünyayı kurtar") {
            return Some(crate::epic::install_api::FORTNITE_STW_TAG);
        }
        if lower.contains("lego") {
            return Some(crate::epic::install_api::FORTNITE_LEGO_TAG);
        }
    }
    None
}

/// Returns true if the given directory is a Microsoft Store / Xbox PC App (GDK) installation
/// whose `.exe` binaries are locked by Windows Gaming Services AppX DRM.
pub fn is_xbox_store_install(dir: &Path) -> bool {
    dir.join("MicrosoftGame.config").exists()
        || dir.join(r"Content\MicrosoftGame.config").exists()
}

/// Resolves the actual content root of a standard Epic Games PC Fortnite directory.
/// Intentionally skips Xbox / Microsoft Store DRM-locked installations.
pub fn resolve_fortnite_content_root(dir: &Path) -> Option<PathBuf> {
    if is_xbox_store_install(dir) {
        return None;
    }
    if find_fortnite_exe_relative(dir).is_some() {
        return Some(dir.to_path_buf());
    }
    None
}

/// Finds the best Epic PC Fortnite launch executable relative to a content root.
pub fn find_fortnite_exe_relative(content_root: &Path) -> Option<String> {
    for rel in [
        r"FortniteGame\Binaries\Win64\FortniteLauncher.exe",
        r"FortniteGame\Binaries\Win64\FortniteClient-Win64-Shipping_EAC_EOS.exe",
        r"FortniteGame\Binaries\Win64\FortniteClient-Win64-Shipping.exe",
    ] {
        if content_root.join(rel).exists() {
            return Some(rel.to_string());
        }
    }
    None
}

pub fn detect_launch_executable(app_name: &str, install_dir: &Path) -> Option<String> {
    if app_name.eq_ignore_ascii_case("Fortnite") && !is_xbox_store_install(install_dir) {
        if let Some(rel) = find_fortnite_exe_relative(install_dir) {
            return Some(rel);
        }
    }
    if let Some(meta) = extract_local_manifest_meta(install_dir, app_name, None) {
        if !meta.launch_exe.is_empty() {
            return Some(meta.launch_exe);
        }
    }
    None
}

/// Reads build version from the matching `.egstore/*.manifest`.
pub fn detect_fortnite_build_version(install_dir: &Path) -> String {
    if let Some(meta) = extract_local_manifest_meta(install_dir, "Fortnite", None) {
        if !meta.build_version.is_empty() {
            return meta.build_version;
        }
    }
    String::new()
}

/// Estimates installed size quickly via `.egstore` manifest or Pak/Binaries directory sum.
pub fn estimate_fortnite_disk_size(install_dir: &Path) -> u64 {
    if let Some(mp) = find_egstore_manifest_for_app(install_dir, "Fortnite", None) {
        let sz = estimate_quick_size_from_manifest(Some(&mp.to_string_lossy()));
        if sz > 0 {
            return sz;
        }
    }
    let Some(root) = resolve_fortnite_content_root(install_dir) else {
        return 0;
    };
    let mut total = 0u64;
    for sub in [
        r"FortniteGame\Content\Paks",
        r"FortniteGame\Binaries\Win64",
    ] {
        if let Ok(entries) = fs::read_dir(root.join(sub)) {
            for e in entries.flatten() {
                if let Ok(m) = e.metadata() {
                    if m.is_file() {
                        total += m.len();
                    }
                }
            }
        }
    }
    total
}

fn normalize_build_version(v: &str) -> &str {
    v.trim()
        .strip_suffix("-WindowsMSG")
        .or_else(|| v.trim().strip_suffix("-Windows"))
        .unwrap_or(v.trim())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateAvailableInfo {
    pub app_name: String,
    pub catalog_item_id: String,
    pub namespace: String,
    pub title: String,
    pub install_location: String,
    pub installed_build_version: String,
    pub remote_build_version: String,
    pub install_tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
struct BatchAppKey<'a> {
    #[serde(rename = "artifactId")]
    artifact_id: &'a str,
    #[serde(rename = "catalogId")]
    catalog_id: &'a str,
    #[serde(rename = "sandboxId")]
    sandbox_id: &'a str,
}

#[derive(Debug, Clone, Serialize)]
struct BatchAppInfoRequest<'a> {
    #[serde(rename = "appKeys")]
    app_keys: Vec<BatchAppKey<'a>>,
}

#[derive(Debug, Clone, Deserialize)]
struct BatchAppInfoElement {
    #[serde(rename = "appName", default)]
    app_name: String,
    #[serde(rename = "buildVersion", default)]
    build_version: String,
}

/// Collects all locally installed Epic PC games (merging `LauncherInstalled.dat`, Nexus DB,
/// and standard Epic PC Fortnite auto-detection; always skips DRM-locked Xbox installs).
pub fn collect_all_installed_games(
    installed_db: &InstalledGamesDb,
    settings: &LauncherSettings,
) -> HashMap<String, InstalledGame> {
    let mut merged = scan_egl_installed_dat();
    for (k, v) in &installed_db.games {
        let loc = Path::new(&v.install_location);
        if loc.exists() && !is_xbox_store_install(loc) {
            let mut item = v.clone();
            // If official EGL updated this installation externally (new manifest / new
            // `-obfuscationid=...` / updated tags), refresh stale Nexus DB fields while
            // preserving user-configured launch args and OVT cache.
            if let Some(egl_entry) = merged.get(k) {
                if item.launch_command.trim().is_empty() && !egl_entry.launch_command.trim().is_empty()
                {
                    item.launch_command = egl_entry.launch_command.clone();
                }
                if item.install_tags.is_empty() && !egl_entry.install_tags.is_empty() {
                    item.install_tags = egl_entry.install_tags.clone();
                }
                if !item.build_version.is_empty()
                    && !egl_entry.build_version.is_empty()
                    && item.build_version != egl_entry.build_version
                {
                    if let Some(meta) = extract_local_manifest_meta(
                        loc,
                        &item.app_name,
                        egl_entry.manifest_path.as_deref(),
                    ) {
                        if !meta.build_version.is_empty() {
                            item.build_version = meta.build_version;
                        }
                        if !meta.launch_command.trim().is_empty() {
                            item.launch_command = meta.launch_command;
                        }
                    }
                    if egl_entry.manifest_path.is_some() {
                        item.manifest_path = egl_entry.manifest_path.clone();
                    }
                }
            }
            if let Some(fresh_mp) =
                resolve_valid_local_manifest_path(loc, &item.app_name, item.manifest_path.as_deref())
            {
                item.manifest_path = Some(fresh_mp.to_string_lossy().to_string());
                if let Ok(meta) = crate::epic::manifest::Manifest::parse_meta_from_file(&fresh_mp) {
                    if !meta.launch_command.trim().is_empty() {
                        item.launch_command = meta.launch_command;
                    }
                    if item.build_version.is_empty() && !meta.build_version.is_empty() {
                        item.build_version = meta.build_version;
                    }
                }
            }
            merged.insert(k.clone(), item);
        }
    }
    if !merged.contains_key("Fortnite") {
        if let Some(fn_dir) = auto_detect_fortnite_path(settings) {
            let manifest_path = find_egstore_manifest_for_app(&fn_dir, "Fortnite", None)
                .map(|p| p.to_string_lossy().to_string());
            let meta = extract_local_manifest_meta(&fn_dir, "Fortnite", manifest_path.as_deref());
            let build_ver = meta
                .as_ref()
                .map(|m| m.build_version.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| detect_fortnite_build_version(&fn_dir));
            let launch_command = meta
                .as_ref()
                .map(|m| m.launch_command.clone())
                .unwrap_or_default();
            let size = estimate_fortnite_disk_size(&fn_dir);
            merged.insert(
                "Fortnite".to_string(),
                InstalledGame {
                    app_name: "Fortnite".to_string(),
                    catalog_item_id: "4fe75bbc5a674f4f9b356b5c90567da5".to_string(),
                    namespace: "fn".to_string(),
                    title: "Fortnite".to_string(),
                    install_location: fn_dir.to_string_lossy().to_string(),
                    build_version: build_ver,
                    launch_executable: detect_launch_executable("Fortnite", &fn_dir)
                        .unwrap_or_else(|| default_launch_exe_for("Fortnite")),
                    launch_command,
                    install_tags: vec![],
                    install_size: size,
                    manifest_path,
                    custom_launch_args: settings.default_fortnite_args.clone(),
                    imported_from_egl: true,
                    requires_ot: Some(false),
                    third_party_provider: None,
                },
            );
        }
    }
    merged
}

/// Lightweight update check using Epic Games Launcher's official `Batch App Info` endpoint:
/// `POST /launcher/api/public/assets/platform/Windows/label/Live/appInfo`.
/// Only queries currently installed games (~300 bytes JSON) so it can safely poll in the background.
pub async fn check_installed_updates(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    installed_db: &InstalledGamesDb,
    settings: &LauncherSettings,
) -> Result<Vec<UpdateAvailableInfo>> {
    check_installed_updates_multi_account(
        http,
        std::slice::from_mut(account),
        installed_db,
        settings,
    )
    .await
}

/// Checks ALL installed games (including EGL-detected games owned by another linked account)
/// against Epic's lightweight `Batch App Info` endpoint.
/// Queries with the primary (active) account first; only if Epic omits any installed games does
/// it query those remaining games with the other valid accounts in the vault.
pub async fn check_installed_updates_multi_account(
    http: &reqwest::Client,
    accounts: &mut [StoredAccount],
    installed_db: &InstalledGamesDb,
    settings: &LauncherSettings,
) -> Result<Vec<UpdateAvailableInfo>> {
    let installed_map = collect_all_installed_games(installed_db, settings);
    let queryable: Vec<InstalledGame> = installed_map
        .into_values()
        .filter(|g| !g.app_name.is_empty() && !g.catalog_item_id.is_empty() && !g.namespace.is_empty())
        .collect();
    if queryable.is_empty() || accounts.is_empty() {
        return Ok(vec![]);
    }

    let url = format!("{LAUNCHER_SERVICE_HOST}/launcher/api/public/assets/platform/Windows/label/Live/appInfo");
    let mut remote_versions: HashMap<String, String> = HashMap::new();
    let mut any_account_ok = false;
    let mut last_err: Option<LauncherError> = None;

    for acc in accounts.iter_mut() {
        let remaining: Vec<&InstalledGame> = queryable
            .iter()
            .filter(|g| !remote_versions.contains_key(&g.app_name))
            .collect();
        if remaining.is_empty() {
            break;
        }

        let launcher_token = match ensure_launcher_token(http, acc, false).await {
            Ok(tok) => tok,
            Err(e) => {
                last_err = Some(e);
                continue;
            }
        };

        for chunk in remaining.chunks(50) {
            let req_body = BatchAppInfoRequest {
                app_keys: chunk
                    .iter()
                    .map(|g| BatchAppKey {
                        artifact_id: &g.app_name,
                        catalog_id: &g.catalog_item_id,
                        sandbox_id: &g.namespace,
                    })
                    .collect(),
            };
            let resp = match http
                .post(&url)
                .header("Authorization", format!("Bearer {launcher_token}"))
                .json(&req_body)
                .timeout(std::time::Duration::from_secs(12))
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => {
                    last_err = Some(e.into());
                    break;
                }
            };

            if !resp.status().is_success() {
                let status = resp.status().as_u16();
                let text = resp.text().await.unwrap_or_default();
                last_err = Some(LauncherError::EpicApi {
                    status,
                    message: format!("Güncelleme kontrolü başarısız: {text}"),
                });
                break;
            }
            any_account_ok = true;
            let elements: Vec<BatchAppInfoElement> = resp.json().await.unwrap_or_default();
            for el in elements {
                if !el.app_name.is_empty() && !el.build_version.is_empty() {
                    remote_versions.insert(el.app_name, el.build_version);
                }
            }
        }
    }

    if !any_account_ok {
        if let Some(err) = last_err {
            return Err(err);
        }
        return Ok(vec![]);
    }

    let mut updates = Vec::new();
    for game in queryable {
        let Some(remote_ver) = remote_versions.get(&game.app_name) else {
            continue;
        };
        // Resolve local build version (fall back to `<install_dir>/.egstore/*.manifest` for ANY game)
        let local_ver = if !game.build_version.is_empty() {
            game.build_version.clone()
        } else {
            extract_local_manifest_meta(Path::new(&game.install_location), &game.app_name, None)
                .map(|m| m.build_version)
                .unwrap_or_default()
        };
        if local_ver.is_empty() {
            continue;
        }
        if normalize_build_version(&local_ver) != normalize_build_version(remote_ver) {
            updates.push(UpdateAvailableInfo {
                app_name: game.app_name,
                catalog_item_id: game.catalog_item_id,
                namespace: game.namespace,
                title: game.title,
                install_location: game.install_location,
                installed_build_version: local_ver,
                remote_build_version: remote_ver.clone(),
                install_tags: game.install_tags,
            });
        }
    }

    // Prioritize Fortnite first, then alphabetical
    updates.sort_by(|a, b| {
        b.app_name
            .eq_ignore_ascii_case("Fortnite")
            .cmp(&a.app_name.eq_ignore_ascii_case("Fortnite"))
            .then(a.title.cmp(&b.title))
    });

    Ok(updates)
}

/// Overlays multi-account detected remote build versions onto `LibraryGame` entries so installed
/// games owned by a secondary linked account (e.g. GTA V installed via EGL on another account)
/// still surface their live `update_available` badge even when a different account is active.
pub fn overlay_detected_updates_on_library(
    games: &mut [LibraryGame],
    detected_remote_versions: &HashMap<String, String>,
) {
    if detected_remote_versions.is_empty() {
        return;
    }
    for g in games.iter_mut() {
        if !g.is_installed {
            continue;
        }
        let key = g.app_name.to_ascii_lowercase();
        let Some(remote_ver) = detected_remote_versions.get(&key) else {
            continue;
        };
        if remote_ver.is_empty() {
            continue;
        }
        if let Some(ref local_ver) = g.installed_build_version {
            if !local_ver.is_empty()
                && normalize_build_version(local_ver) != normalize_build_version(remote_ver)
            {
                g.remote_build_version = remote_ver.clone();
                g.update_available = true;
            }
        }
    }
}

/// Checks standard Epic Games PC Fortnite directories across local drives (skips DRM-locked XboxGames).
pub fn auto_detect_fortnite_path(settings: &LauncherSettings) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(ref custom) = settings.custom_fortnite_path {
        if !custom.trim().is_empty() {
            candidates.push(PathBuf::from(custom.trim()));
        }
    }
    candidates.push(PathBuf::from(&settings.default_install_dir).join("Fortnite"));

    for drive in ['C', 'D', 'E', 'F', 'G'] {
        candidates.push(PathBuf::from(format!(
            r"{drive}:\Program Files\Epic Games\Fortnite"
        )));
        candidates.push(PathBuf::from(format!(r"{drive}:\Epic Games\Fortnite")));
        candidates.push(PathBuf::from(format!(r"{drive}:\Games\Fortnite")));
    }

    for dir in candidates {
        if let Some(root) = resolve_fortnite_content_root(&dir) {
            return Some(root);
        }
    }
    None
}

/// Fetches the active account's full Epic Games Library with box art and merged local install status.
pub async fn fetch_epic_library(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    installed_db: &InstalledGamesDb,
    settings: &LauncherSettings,
) -> Result<Vec<LibraryGame>> {
    let launcher_token = ensure_launcher_token(http, account, false).await?;

    let assets_url = format!("{LAUNCHER_SERVICE_HOST}/launcher/api/public/assets/Windows?label=Live");
    let resp = http
        .get(&assets_url)
        .header("Authorization", format!("Bearer {launcher_token}"))
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Epic kütüphanesi alınamadı: {text}"),
        });
    }

    let assets: Vec<EpicAssetEntry> = resp.json().await?;

    // Deduplicate by app_name (keep first Live asset per app)
    let mut unique_assets: Vec<EpicAssetEntry> = Vec::new();
    let mut seen_apps: HashSet<String> = HashSet::new();
    for asset in assets {
        if asset.catalog_item_id.is_empty() || asset.app_name.is_empty() {
            continue;
        }
        // Skip Unreal Engine versions / plugins
        if asset.namespace == "ue" {
            continue;
        }
        if seen_apps.insert(asset.app_name.clone()) {
            unique_assets.push(asset);
        }
    }

    // Merge local installs FIRST so any game installed on this PC via EGL v2, EGL v1,
    // LauncherInstalled.dat, or Nexus DB ALSO gets official Epic catalog metadata & cover art
    // and stays visible in Kütüphane + Kurulu Oyunlar even if the active account doesn't own it!
    let merged_installed = collect_all_installed_games(installed_db, settings);
    let installed_by_lower: HashMap<String, &InstalledGame> = merged_installed
        .values()
        .map(|g| (g.app_name.to_ascii_lowercase(), g))
        .collect();

    // Fetch catalog item metadata in parallel chunks of 30 (owned assets + locally installed EGL games)
    let mut catalog_ids: Vec<String> = Vec::new();
    let mut seen_cat_ids: HashSet<String> = HashSet::new();
    for a in &unique_assets {
        if !a.catalog_item_id.is_empty() && seen_cat_ids.insert(a.catalog_item_id.clone()) {
            catalog_ids.push(a.catalog_item_id.clone());
        }
    }
    for loc in merged_installed.values() {
        if !loc.catalog_item_id.is_empty()
            && !loc.namespace.eq_ignore_ascii_case("ue")
            && seen_cat_ids.insert(loc.catalog_item_id.clone())
        {
            catalog_ids.push(loc.catalog_item_id.clone());
        }
    }
    let chunks: Vec<Vec<String>> = catalog_ids.chunks(30).map(|c| c.to_vec()).collect();

    let futures = chunks.into_iter().map(|chunk| {
        let client = http.clone();
        let tok = launcher_token.clone();
        async move {
            let params: Vec<(&str, String)> = chunk
                .into_iter()
                .map(|id| ("id", id))
                .chain(std::iter::once(("country", "TR".to_string())))
                .collect();
            let resp = client
                .get(format!(
                    "{CATALOG_SERVICE_HOST}/catalog/api/shared/bulk/items"
                ))
                .header("Authorization", format!("Bearer {tok}"))
                .query(&params)
                .send()
                .await;
            match resp {
                Ok(r) if r.status().is_success() => {
                    r.json::<HashMap<String, Value>>().await.unwrap_or_default()
                }
                _ => HashMap::new(),
            }
        }
    });

    let (results, epic_playtime) = tokio::join!(
        join_all(futures),
        fetch_epic_library_playtime(http, &launcher_token, &account.account_id)
    );
    let mut catalog_map: HashMap<String, Value> = HashMap::new();
    for partial in results {
        catalog_map.extend(partial);
    }

    // Pre-load Fortnite's local manifest (if installed) so Fortnite Save the World / LEGO add-on
    // cards in the library accurately display as "Installed" with their exact disk footprint.
    let fn_installed = installed_by_lower.get("fortnite").copied();
    let fn_local_manifest = fn_installed.and_then(|fn_loc| {
        let mpath = resolve_valid_local_manifest_path(
            Path::new(&fn_loc.install_location),
            "Fortnite",
            fn_loc.manifest_path.as_deref(),
        )?;
        let bytes = fs::read(mpath).ok()?;
        crate::epic::manifest::Manifest::parse(&bytes).ok()
    });

    let mut games: Vec<LibraryGame> = Vec::new();
    let mut seen_titles: HashSet<String> = HashSet::new();
    let mut matched_installed_lower: HashSet<String> = HashSet::new();

    for asset in unique_assets {
        let meta = catalog_map.get(&asset.catalog_item_id);
        let title = meta
            .and_then(|m| m.get("title"))
            .and_then(|v| v.as_str())
            .unwrap_or(&asset.app_name)
            .to_string();

        // Filter out editors, dev kits, plugins, SDKs (unless it's Fortnite!)
        let is_fortnite = asset.app_name.eq_ignore_ascii_case("Fortnite");
        if !is_fortnite {
            let lower = title.to_lowercase();
            if lower.contains("plugin")
                || lower.contains("editor")
                || lower.contains("unreal engine")
                || lower.contains("mod kit")
                || lower.contains("dedicated server")
                || lower.contains("soundtrack")
                || lower.contains("artbook")
            {
                continue;
            }
        }

        let (box_art, wide_art, hero_art) = meta
            .and_then(|m| m.get("keyImages"))
            .and_then(|v| v.as_array())
            .map(|imgs| extract_images(imgs))
            .unwrap_or((None, None, None));

        // Skip hidden internal items that have no artwork and are not installed
        let app_lower = asset.app_name.to_ascii_lowercase();
        let local = installed_by_lower.get(&app_lower).copied();
        if local.is_some() {
            matched_installed_lower.insert(app_lower);
        }
        let addon_tag = fortnite_addon_tag_for_asset(
            &asset.app_name,
            &asset.catalog_item_id,
            &asset.namespace,
            &title,
        );
        if !is_fortnite && box_art.is_none() && wide_art.is_none() && local.is_none() {
            continue;
        }
        if !is_fortnite && !seen_titles.insert(title.clone()) {
            continue;
        }

        let developer = meta
            .and_then(|m| m.get("developer"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let description = meta
            .and_then(|m| m.get("description"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        let (
            is_installed,
            install_location,
            installed_build_version,
            install_size,
            install_tags,
            update_available,
            custom_launch_args,
            imported_from_egl,
        ) = if let Some(loc) = local {
            let has_update = !asset.build_version.is_empty()
                && !loc.build_version.is_empty()
                && normalize_build_version(&loc.build_version)
                    != normalize_build_version(&asset.build_version);
            (
                true,
                Some(loc.install_location.clone()),
                Some(loc.build_version.clone()),
                loc.install_size,
                loc.install_tags.clone(),
                has_update,
                loc.custom_launch_args.clone(),
                loc.imported_from_egl,
            )
        } else if let (Some(tag), Some(fn_loc)) = (addon_tag, fn_installed) {
            let tag_installed = fn_loc.install_tags.iter().any(|t| t == tag);
            if tag_installed {
                let addon_bytes: u64 = fn_local_manifest
                    .as_ref()
                    .map(|m| {
                        m.files
                            .iter()
                            .filter(|f| f.install_tags.iter().any(|t| t == tag))
                            .map(|f| f.file_size)
                            .sum()
                    })
                    .unwrap_or(0);
                (
                    true,
                    Some(fn_loc.install_location.clone()),
                    Some(fn_loc.build_version.clone()),
                    addon_bytes,
                    vec![tag.to_string()],
                    false,
                    String::new(),
                    fn_loc.imported_from_egl,
                )
            } else {
                (false, None, None, 0, vec![], false, String::new(), false)
            }
        } else {
            (false, None, None, 0, vec![], false, String::new(), false)
        };

        let epic_pt = epic_playtime.get(&asset.app_name.trim().to_ascii_lowercase()).copied();

        let third_party_provider = meta
            .and_then(crate::epic::third_party::detect_provider_from_catalog)
            .or_else(|| local.and_then(crate::epic::third_party::detect_provider_from_local));

        games.push(LibraryGame {
            app_name: asset.app_name,
            catalog_item_id: asset.catalog_item_id,
            namespace: asset.namespace,
            title,
            developer,
            description,
            box_art_url: box_art,
            wide_art_url: wide_art,
            hero_art_url: hero_art,
            remote_build_version: asset.build_version,
            is_installed,
            install_location,
            installed_build_version,
            install_size,
            install_tags,
            update_available,
            is_fortnite,
            custom_launch_args,
            imported_from_egl,
            preferred_account_id: None,
            total_playtime_secs: epic_pt.unwrap_or(0),
            playtime_synced_from_epic: epic_pt.is_some(),
            last_played_at: None,
            third_party_provider,
        });
    }

    // Append any locally installed Epic PC games (e.g. installed from official Epic Games Launcher
    // on another Epic account) so they ALWAYS appear in Kütüphane & Kurulu Oyunlar!
    append_unmatched_local_installs(
        &mut games,
        &merged_installed,
        &matched_installed_lower,
        &catalog_map,
        &epic_playtime,
    );

    // Sort: Fortnite first, then installed games, then alphabetical
    games.sort_by(|a, b| {
        b.is_fortnite
            .cmp(&a.is_fortnite)
            .then(b.is_installed.cmp(&a.is_installed))
            .then(a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });

    // Enrich installed games (and Fortnite) with high-res logo-free Epic Hero/Background artwork
    // for Konsept C full-bleed showcase; gracefully leaves `None` to fall back to `wide_art_url`.
    enrich_installed_hero_art(http, &mut games, &catalog_map).await;

    Ok(games)
}

fn append_unmatched_local_installs(
    games: &mut Vec<LibraryGame>,
    merged_installed: &HashMap<String, InstalledGame>,
    matched_installed_lower: &HashSet<String>,
    catalog_map: &HashMap<String, Value>,
    epic_playtime: &HashMap<String, u64>,
) {
    for loc in merged_installed.values() {
        let app_lower = loc.app_name.to_ascii_lowercase();
        if matched_installed_lower.contains(&app_lower) {
            continue;
        }
        if loc.namespace.eq_ignore_ascii_case("ue") {
            continue;
        }
        // Skip Fortnite add-on sub-artifacts if somehow recorded standalone
        if fortnite_addon_tag_for_asset(&loc.app_name, &loc.catalog_item_id, &loc.namespace, &loc.title).is_some() {
            continue;
        }
        let meta = catalog_map.get(&loc.catalog_item_id);
        let title = fallback_display_title(
            meta.and_then(|m| m.get("title"))
                .and_then(|v| v.as_str())
                .or(Some(loc.title.as_str())),
            &loc.app_name,
            Path::new(&loc.install_location),
        );
        let (box_art, wide_art, hero_art) = meta
            .and_then(|m| m.get("keyImages"))
            .and_then(|v| v.as_array())
            .map(|imgs| extract_images(imgs))
            .unwrap_or((None, None, None));
        let developer = meta
            .and_then(|m| m.get("developer"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let description = meta
            .and_then(|m| m.get("description"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let is_fortnite = loc.app_name.eq_ignore_ascii_case("Fortnite");

        let epic_pt = epic_playtime.get(&app_lower).copied();

        let third_party_provider = meta
            .and_then(crate::epic::third_party::detect_provider_from_catalog)
            .or_else(|| crate::epic::third_party::detect_provider_from_local(loc));

        games.push(LibraryGame {
            app_name: loc.app_name.clone(),
            catalog_item_id: loc.catalog_item_id.clone(),
            namespace: loc.namespace.clone(),
            title,
            developer,
            description,
            box_art_url: box_art,
            wide_art_url: wide_art,
            hero_art_url: hero_art,
            remote_build_version: loc.build_version.clone(),
            is_installed: true,
            install_location: Some(loc.install_location.clone()),
            installed_build_version: Some(loc.build_version.clone()),
            install_size: loc.install_size,
            install_tags: loc.install_tags.clone(),
            update_available: false,
            is_fortnite,
            custom_launch_args: loc.custom_launch_args.clone(),
            imported_from_egl: loc.imported_from_egl,
            preferred_account_id: None,
            total_playtime_secs: epic_pt.unwrap_or(0),
            playtime_synced_from_epic: epic_pt.is_some(),
            last_played_at: None,
            third_party_provider,
        });
    }
}

fn extract_images(images: &[Value]) -> (Option<String>, Option<String>, Option<String>) {
    let tall_priority = ["DieselGameBoxTall", "Thumbnail", "DieselGameBox", "OfferImageTall"];
    let wide_priority = ["DieselGameBox", "OfferImageWide", "DieselStoreFrontWide", "Featured"];
    let hero_priority = [
        "Hero",
        "Background",
        "TakeoverWide",
        "DieselStoreFrontWide",
        "FeaturedMedia",
        "Featured",
        "OfferImageWide",
    ];

    let mut tall = None;
    for pref in tall_priority {
        for img in images {
            if img.get("type").and_then(|v| v.as_str()) == Some(pref) {
                if let Some(u) = img.get("url").and_then(|v| v.as_str()) {
                    tall = Some(u.to_string());
                    break;
                }
            }
        }
        if tall.is_some() {
            break;
        }
    }

    let mut wide = None;
    for pref in wide_priority {
        for img in images {
            if img.get("type").and_then(|v| v.as_str()) == Some(pref) {
                if let Some(u) = img.get("url").and_then(|v| v.as_str()) {
                    wide = Some(u.to_string());
                    break;
                }
            }
        }
        if wide.is_some() {
            break;
        }
    }

    if tall.is_none() {
        tall = wide.clone().or_else(|| {
            images
                .first()
                .and_then(|i| i.get("url"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        });
    }
    if wide.is_none() {
        wide = tall.clone();
    }

    // Extract a distinct, wider/cleaner hero background if catalog keyImages already provides one
    let mut hero: Option<String> = None;
    for pref in hero_priority {
        for img in images {
            if img.get("type").and_then(|v| v.as_str()) == Some(pref) {
                if let Some(u) = img.get("url").and_then(|v| v.as_str()) {
                    if is_clean_hero_image_url(u, wide.as_deref()) {
                        hero = Some(u.to_string());
                        break;
                    }
                }
            }
        }
        if hero.is_some() {
            break;
        }
    }
    if hero.is_none() {
        // Fallback: pick highest-resolution landscape catalog image distinct from boxed cover art
        let mut best: Option<(u64, String)> = None;
        for img in images {
            let kind = img.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if matches!(
                kind,
                "DieselGameBox"
                    | "DieselGameBoxTall"
                    | "DieselGameBoxLogo"
                    | "ProductLogo"
                    | "Thumbnail"
                    | "CodeRedemption_340x440"
            ) {
                continue;
            }
            let w = img.get("width").and_then(|v| v.as_u64()).unwrap_or(0);
            let h = img.get("height").and_then(|v| v.as_u64()).unwrap_or(0);
            if w >= 1920 && h >= 900 && w > h {
                if let Some(u) = img.get("url").and_then(|v| v.as_str()) {
                    if is_clean_hero_image_url(u, wide.as_deref()) {
                        let area = w.saturating_mul(h);
                        if best.as_ref().map(|(ba, _)| area > *ba).unwrap_or(true) {
                            best = Some((area, u.to_string()));
                        }
                    }
                }
            }
        }
        hero = best.map(|(_, u)| u);
    }

    (tall, wide, hero)
}

struct CachedHeroEntry {
    url: Option<String>,
    fetched_at: Instant,
}

static HERO_ART_CACHE: OnceLock<parking_lot::Mutex<HashMap<String, CachedHeroEntry>>> =
    OnceLock::new();

fn hero_art_cache() -> &'static parking_lot::Mutex<HashMap<String, CachedHeroEntry>> {
    HERO_ART_CACHE.get_or_init(|| parking_lot::Mutex::new(HashMap::new()))
}

const HERO_CACHE_HIT_TTL: Duration = Duration::from_secs(6 * 3600);
const HERO_CACHE_MISS_TTL: Duration = Duration::from_secs(10 * 60);

fn get_cached_hero_art(key: &str) -> Option<Option<String>> {
    let guard = hero_art_cache().lock();
    let entry = guard.get(key)?;
    let ttl = if entry.url.is_some() {
        HERO_CACHE_HIT_TTL
    } else {
        HERO_CACHE_MISS_TTL
    };
    if entry.fetched_at.elapsed() < ttl {
        Some(entry.url.clone())
    } else {
        None
    }
}

fn put_cached_hero_art(key: String, url: Option<String>) {
    let mut guard = hero_art_cache().lock();
    if guard.len() > 256 {
        guard.clear();
    }
    guard.insert(
        key,
        CachedHeroEntry {
            url,
            fetched_at: Instant::now(),
        },
    );
}

fn is_clean_hero_image_url(url: &str, avoid_url: Option<&str>) -> bool {
    let u = url.trim();
    if u.is_empty() || !u.starts_with("https://") {
        return false;
    }
    if !crate::epic::img_cache::is_allowed_image_url(u) {
        return false;
    }
    if let Some(avoid) = avoid_url {
        if u.eq_ignore_ascii_case(avoid.trim()) {
            return false;
        }
    }
    let lower = u.to_ascii_lowercase();
    let path_only = lower.split('?').next().unwrap_or(&lower);
    if path_only.ends_with(".svg")
        || path_only.ends_with(".gif")
        || path_only.ends_with(".mp4")
        || path_only.ends_with(".webm")
        || lower.contains("esrb")
        || lower.contains("pegi")
        || lower.contains("usk_")
        || lower.contains("rating")
        || lower.contains("-ic1-")
        || lower.contains("_logo")
        || lower.contains("-logo")
        || lower.contains("/logo")
    {
        return false;
    }
    true
}

fn slugify_title(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.chars() {
        // Strip apostrophes & trademark symbols without inserting dashes (e.g. "Assassin's" -> "assassins")
        if matches!(ch, '\'' | '’' | '`' | '™' | '®' | '©') {
            continue;
        }
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

fn slugify_product_title_candidates(title: &str, catalog_slug: Option<&str>) -> Vec<String> {
    let mut candidates: Vec<String> = Vec::new();
    let mut push_unique = |s: String| {
        let trimmed = s.trim().trim_matches('/').to_ascii_lowercase();
        if trimmed.len() >= 2
            && trimmed
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && !candidates.contains(&trimmed)
        {
            candidates.push(trimmed);
        }
    };

    if let Some(cs) = catalog_slug {
        let cleaned = cs.trim().trim_matches('/').to_ascii_lowercase();
        // Prefer readable Epic Store slugs (skip raw 32-char hex catalog hashes)
        let is_raw_hex = cleaned.len() == 32 && cleaned.chars().all(|c| c.is_ascii_hexdigit());
        if !cleaned.is_empty() && !is_raw_hex {
            let base = cleaned.split('/').next().unwrap_or(&cleaned);
            push_unique(base.to_string());
        }
    }

    let base_slug = slugify_title(title);
    if !base_slug.is_empty() {
        push_unique(base_slug.clone());

        const EDITION_SUFFIXES: &[&str] = &[
            "-enhanced",
            "-definitive-edition",
            "-standard-edition",
            "-complete-edition",
            "-premium-edition",
            "-deluxe-edition",
            "-ultimate-edition",
            "-gold-edition",
            "-goty-edition",
            "-game-of-the-year-edition",
            "-goty",
            "-remastered",
            "-directors-cut",
            "-edition",
        ];
        for suffix in EDITION_SUFFIXES {
            if let Some(stripped) = base_slug.strip_suffix(suffix) {
                let s = stripped.trim_end_matches('-');
                if s.len() >= 3 {
                    push_unique(s.to_string());
                }
            }
        }
    }

    candidates.truncate(3);
    candidates
}

fn extract_store_content_hero_image(json: &Value, avoid_url: Option<&str>) -> Option<String> {
    let pages = json.get("pages").and_then(|v| v.as_array())?;
    let mut ordered_pages: Vec<&Value> = Vec::with_capacity(pages.len());
    for p in pages {
        let is_home = p.get("type").and_then(|v| v.as_str()) == Some("productHome")
            || p.get("_slug").and_then(|v| v.as_str()) == Some("home");
        if is_home {
            ordered_pages.push(p);
        }
    }
    for p in pages {
        let is_home = p.get("type").and_then(|v| v.as_str()) == Some("productHome")
            || p.get("_slug").and_then(|v| v.as_str()) == Some("home");
        if !is_home {
            ordered_pages.push(p);
        }
    }

    // Pass 1: Clean logo-free 16:9 showcase artwork from carousel or gallery screenshots
    for page in &ordered_pages {
        if let Some(items) = page
            .pointer("/data/carousel/items")
            .and_then(|v| v.as_array())
        {
            for item in items {
                if let Some(src) = item.pointer("/image/src").and_then(|v| v.as_str()) {
                    if is_clean_hero_image_url(src, avoid_url) {
                        return Some(src.to_string());
                    }
                }
            }
        }
        if let Some(gallery) = page
            .pointer("/data/gallery/galleryImages")
            .and_then(|v| v.as_array())
        {
            for item in gallery {
                if let Some(src) = item.get("src").and_then(|v| v.as_str()) {
                    if is_clean_hero_image_url(src, avoid_url) {
                        return Some(src.to_string());
                    }
                }
            }
        }
    }

    // Pass 2: Official Epic Store wide hero backdrop (usually 2560x1440 / 1920x1080)
    for page in &ordered_pages {
        for ptr in ["/data/hero/backgroundImageUrl", "/data/about/image/src"] {
            if let Some(src) = page.pointer(ptr).and_then(|v| v.as_str()) {
                if is_clean_hero_image_url(src, avoid_url) {
                    return Some(src.to_string());
                }
            }
        }
    }

    // Pass 3: Meta wide image fallback if distinct from boxed cover art
    for page in &ordered_pages {
        if let Some(src) = page.pointer("/data/meta/image").and_then(|v| v.as_str()) {
            if is_clean_hero_image_url(src, avoid_url) {
                return Some(src.to_string());
            }
        }
    }

    None
}

async fn fetch_fortnite_cms_hero_urls(http: &reqwest::Client) -> (Option<String>, Option<String>) {
    let Ok(resp) = http
        .get("https://fortnitecontent-website-prod07.ol.epicgames.com/content/api/pages/fortnite-game")
        .timeout(Duration::from_secs(4))
        .send()
        .await
    else {
        return (None, None);
    };
    if !resp.status().is_success() {
        return (None, None);
    }
    let Ok(json) = resp.json::<Value>().await else {
        return (None, None);
    };

    let br_hero = json
        .pointer("/dynamicbackgrounds/backgrounds/backgrounds")
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|bg| bg.get("key").and_then(|v| v.as_str()) == Some("lobby"))
                .or_else(|| arr.first())
                .and_then(|bg| bg.get("backgroundimage"))
                .and_then(|v| v.as_str())
                .filter(|u| is_clean_hero_image_url(u, None))
                .map(|s| s.to_string())
        });

    let stw_hero = json
        .pointer("/subgameselectdata/saveTheWorld/message/image")
        .or_else(|| json.pointer("/subgameselectdata/saveTheWorldUnowned/message/image"))
        .and_then(|v| v.as_str())
        .filter(|u| is_clean_hero_image_url(u, None))
        .map(|s| s.to_string());

    (br_hero, stw_hero)
}

async fn fetch_store_content_hero_for_slugs(
    http: &reqwest::Client,
    slugs: &[String],
    avoid_url: Option<&str>,
) -> Option<String> {
    for slug in slugs {
        let url = format!(
            "https://store-content-ipv4.ak.epicgames.com/api/en-US/content/products/{slug}"
        );
        let Ok(resp) = http
            .get(&url)
            .timeout(Duration::from_secs(4))
            .send()
            .await
        else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(json) = resp.json::<Value>().await else {
            continue;
        };
        if let Some(hero) = extract_store_content_hero_image(&json, avoid_url) {
            return Some(hero);
        }
    }
    None
}

async fn enrich_installed_hero_art(
    http: &reqwest::Client,
    games: &mut [LibraryGame],
    catalog_map: &HashMap<String, Value>,
) {
    let mut need_fortnite_cms = false;
    let mut fortnite_indices: Vec<(usize, String, bool)> = Vec::new(); // (idx, cache_key, is_stw)
    let mut store_jobs: Vec<(usize, String, Vec<String>, Option<String>)> = Vec::new();

    for (idx, g) in games.iter_mut().enumerate() {
        if !g.is_installed && !g.is_fortnite {
            continue;
        }
        let cache_key = g.app_name.to_ascii_lowercase();
        if let Some(cached) = get_cached_hero_art(&cache_key) {
            if let Some(url) = cached {
                g.hero_art_url = Some(url);
            }
            continue;
        }

        let is_stw_addon = !g.is_fortnite
            && (g.install_tags.iter().any(|t| t == "GFP_SaveTheWorldRoot")
                || fortnite_addon_tag_for_asset(
                    &g.app_name,
                    &g.catalog_item_id,
                    &g.namespace,
                    &g.title,
                ) == Some("GFP_SaveTheWorldRoot"));

        if g.is_fortnite || is_stw_addon {
            need_fortnite_cms = true;
            fortnite_indices.push((idx, cache_key, is_stw_addon));
            continue;
        }

        let catalog_slug = catalog_map.get(&g.catalog_item_id).and_then(|meta| {
            meta.pointer("/catalogNs/mappings/0/pageSlug")
                .or_else(|| meta.get("productSlug"))
                .or_else(|| meta.get("urlSlug"))
                .and_then(|v| v.as_str())
        });
        let slugs = slugify_product_title_candidates(&g.title, catalog_slug);
        if !slugs.is_empty() {
            store_jobs.push((idx, cache_key, slugs, g.wide_art_url.clone()));
        }
    }

    if !need_fortnite_cms && store_jobs.is_empty() {
        return;
    }

    let cms_fut = async {
        if need_fortnite_cms {
            fetch_fortnite_cms_hero_urls(http).await
        } else {
            (None, None)
        }
    };

    let store_futs = join_all(store_jobs.into_iter().map(|(idx, cache_key, slugs, avoid)| {
        let client = http.clone();
        async move {
            let hero = fetch_store_content_hero_for_slugs(&client, &slugs, avoid.as_deref()).await;
            (idx, cache_key, hero)
        }
    }));

    let ((br_hero, stw_hero), store_results) = tokio::join!(cms_fut, store_futs);

    for (idx, cache_key, is_stw) in fortnite_indices {
        let resolved = if is_stw {
            stw_hero.clone()
        } else {
            br_hero.clone()
        };
        if let Some(ref url) = resolved {
            games[idx].hero_art_url = Some(url.clone());
        }
        put_cached_hero_art(cache_key, resolved);
    }

    for (idx, cache_key, resolved) in store_results {
        if let Some(ref url) = resolved {
            games[idx].hero_art_url = Some(url.clone());
        }
        put_cached_hero_art(cache_key, resolved);
    }
}

/// Imports an already-installed Epic game directory (including official EGL installs) into Nexus.
pub fn import_existing_game(
    app_name: &str,
    catalog_item_id: &str,
    namespace: &str,
    title: &str,
    install_dir: &str,
) -> Result<InstalledGame> {
    let dir = Path::new(install_dir);
    if !dir.is_dir() {
        return Err(LauncherError::Launch(format!(
            "Belirtilen klasör bulunamadı: {install_dir}"
        )));
    }

    if is_xbox_store_install(dir) {
        return Err(LauncherError::Launch(
            "Bu klasör Microsoft Store / Xbox sürümüdür (DRM kilitli). Lütfen Epic Games kurulum klasörünü seçin veya Nexus üzerinden yükleyin."
                .into(),
        ));
    }

    let effective_dir = if app_name.eq_ignore_ascii_case("Fortnite") {
        resolve_fortnite_content_root(dir).ok_or_else(|| {
            LauncherError::Launch(
                "Bu klasörde Epic PC Fortnite dosyaları bulunamadı (FortniteLauncher.exe). Lütfen Epic Games Fortnite klasörünü seçin."
                    .into(),
            )
        })?
    } else {
        dir.to_path_buf()
    };

    let manifest_path = find_egstore_manifest_for_app(&effective_dir, app_name, None);
    let mut build_version = String::new();
    let mut launch_exe = detect_launch_executable(app_name, &effective_dir)
        .unwrap_or_else(|| default_launch_exe_for(app_name));
    let mut launch_command = String::new();
    let mut install_size = 0_u64;

    if let Some(ref mp) = manifest_path {
        if let Ok(bytes) = fs::read(mp) {
            if let Ok(manifest) = crate::epic::manifest::Manifest::parse(&bytes) {
                build_version = manifest.meta.build_version;
                if launch_exe.is_empty() && !manifest.meta.launch_exe.is_empty() {
                    launch_exe = manifest.meta.launch_exe;
                }
                launch_command = manifest.meta.launch_command;
                install_size = manifest.files.iter().map(|f| f.file_size).sum();
            }
        }
    }

    if app_name.eq_ignore_ascii_case("Fortnite") {
        if build_version.is_empty() {
            build_version = detect_fortnite_build_version(&effective_dir);
        }
        if install_size == 0 {
            install_size = estimate_fortnite_disk_size(&effective_dir);
        }
    }

    Ok(InstalledGame {
        app_name: app_name.to_string(),
        catalog_item_id: catalog_item_id.to_string(),
        namespace: namespace.to_string(),
        title: title.to_string(),
        install_location: effective_dir.to_string_lossy().to_string(),
        build_version,
        launch_executable: launch_exe,
        launch_command,
        install_tags: vec![],
        install_size,
        manifest_path: manifest_path.map(|p| p.to_string_lossy().to_string()),
        custom_launch_args: String::new(),
        imported_from_egl: true,
        requires_ot: None,
        third_party_provider: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_xbox_store_drm_install_from_epic_pc_install() {
        let tmp = std::env::temp_dir().join(format!("nexus_xbox_fn_{}", uuid::Uuid::new_v4()));
        let content = tmp.join("Content");
        let bin_dir = content.join(r"FortniteGame\Binaries\Win64");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(content.join("MicrosoftGame.config"), b"<Game/>").unwrap();
        fs::write(bin_dir.join("FortniteClient-Win64-Shipping_EAC_EOS.exe"), b"exe").unwrap();

        // Must identify as Xbox Store install and NOT treat it as a launchable Epic PC install
        assert!(is_xbox_store_install(&tmp));
        assert!(is_xbox_store_install(&content));
        assert!(resolve_fortnite_content_root(&tmp).is_none());
        assert!(resolve_fortnite_content_root(&content).is_none());

        // Standard Epic PC install (without MicrosoftGame.config) MUST resolve cleanly
        let epic_tmp = std::env::temp_dir().join(format!("nexus_epic_fn_{}", uuid::Uuid::new_v4()));
        let epic_bin = epic_tmp.join(r"FortniteGame\Binaries\Win64");
        fs::create_dir_all(&epic_bin).unwrap();
        fs::write(epic_bin.join("FortniteLauncher.exe"), b"exe").unwrap();
        assert!(!is_xbox_store_install(&epic_tmp));
        assert_eq!(resolve_fortnite_content_root(&epic_tmp), Some(epic_tmp.clone()));
        assert_eq!(
            detect_launch_executable("Fortnite", &epic_tmp).as_deref(),
            Some(r"FortniteGame\Binaries\Win64\FortniteLauncher.exe")
        );
        assert_eq!(
            normalize_build_version("++Fortnite+Release-44.10-CL-61568780-Windows"),
            normalize_build_version("++Fortnite+Release-44.10-CL-61568780")
        );

        let _ = fs::remove_dir_all(&tmp);
        let _ = fs::remove_dir_all(&epic_tmp);
    }

    #[test]
    fn sync_game_to_egl_writes_item_mancpn_manifest_and_dat_and_cleans_up() {
        let tmp = std::env::temp_dir().join(format!("nexus_egl_sync_{}", uuid::Uuid::new_v4()));
        let game_dir = tmp.join("Doki Doki Literature Club Plus!");
        let manifests_dir = tmp.join("Manifests");
        let dat_path = tmp.join("UnrealEngineLauncher").join("LauncherInstalled.dat");
        let eglv2_dir = tmp.join("com.epicgames.eglv2");
        fs::create_dir_all(&game_dir).unwrap();
        fs::create_dir_all(&eglv2_dir).unwrap();

        let game = InstalledGame {
            app_name: "ddlc_plus".into(),
            catalog_item_id: "cat123".into(),
            namespace: "ns456".into(),
            title: "Doki Doki Literature Club Plus!".into(),
            install_location: game_dir.to_string_lossy().to_string(),
            build_version: "1.0.5-Windows".into(),
            launch_executable: "DDLC.exe".into(),
            launch_command: String::new(),
            install_tags: vec!["core".into()],
            install_size: 2_500_000_000,
            manifest_path: None,
            custom_launch_args: String::new(),
            imported_from_egl: false,
            requires_ot: None,
            third_party_provider: None,
        };
        let fake_manifest = b"fake_binary_manifest_payload_for_test";

        let m_path = sync_game_to_egl_paths(
            &game,
            Some(fake_manifest),
            &manifests_dir,
            &dat_path,
            Some(&eglv2_dir),
        )
        .unwrap()
        .expect("manifest path must be written");
        assert!(m_path.is_file());
        let guid = m_path.file_stem().unwrap().to_string_lossy().to_string();
        assert_eq!(guid.len(), 32);

        // Verify .mancpn
        let mancpn_path = game_dir.join(".egstore").join(format!("{guid}.mancpn"));
        assert!(mancpn_path.is_file());
        let mancpn: Value = serde_json::from_str(&fs::read_to_string(&mancpn_path).unwrap()).unwrap();
        assert_eq!(mancpn["AppName"], "ddlc_plus");
        assert_eq!(mancpn["CatalogNamespace"], "ns456");

        // Verify EGL v1 .item
        let item_path = manifests_dir.join(format!("{guid}.item"));
        assert!(item_path.is_file());
        let item: Value = serde_json::from_str(&fs::read_to_string(&item_path).unwrap()).unwrap();
        assert_eq!(item["bIsIncompleteInstall"], false);
        assert_eq!(item["AppName"], "ddlc_plus");
        assert_eq!(item["InstallationGuid"], guid);
        assert_eq!(item["DisplayName"], "Doki Doki Literature Club Plus!");
        assert!(item["ManifestLocation"].as_str().unwrap().ends_with("/.egstore"));
        assert_eq!(item["InstallSize"], 2_500_000_000_u64);

        // Verify EGL v2 installations.jsonl + manifest-summaries + disk-size-cache
        let v2_log = eglv2_dir.join("installations.jsonl");
        assert!(v2_log.is_file());
        let (v2_lines, v2_live, _) = parse_eglv2_installations_log(&v2_log);
        assert_eq!(v2_lines.len(), 1);
        assert_eq!(v2_live.len(), 1);
        assert_eq!(v2_live[&guid]["complete"], true);
        assert_eq!(v2_live[&guid]["artifactId"], "ddlc_plus");
        let summary_path = eglv2_dir
            .join("cache")
            .join("manifest-summaries")
            .join(format!("{guid}.json"));
        assert!(summary_path.is_file());

        // Second sync MUST reuse the same GUID without creating duplicate `.item` files
        let m_path2 = sync_game_to_egl_paths(
            &game,
            Some(fake_manifest),
            &manifests_dir,
            &dat_path,
            Some(&eglv2_dir),
        )
        .unwrap()
        .unwrap();
        assert_eq!(m_path, m_path2);
        let item_count = fs::read_dir(&manifests_dir).unwrap().count();
        assert_eq!(item_count, 1);
        let (v2_lines_after2, _, _) = parse_eglv2_installations_log(&v2_log);
        assert_eq!(v2_lines_after2.len(), 1);

        // Verify LauncherInstalled.dat
        let dat: Value = serde_json::from_str(&fs::read_to_string(&dat_path).unwrap()).unwrap();
        assert_eq!(dat["InstallationList"].as_array().unwrap().len(), 1);

        // Verify cleanup removes `.item`, `LauncherInstalled.dat`, AND tombstones EGL v2!
        remove_from_egl_manifests_at("ddlc_plus", &manifests_dir, &dat_path, Some(&eglv2_dir));
        assert!(!item_path.exists());
        assert!(!summary_path.exists());
        let (_, v2_live_after, v2_del_after) = parse_eglv2_installations_log(&v2_log);
        assert!(v2_live_after.is_empty());
        assert!(v2_del_after.contains(&guid));
        let dat_after: Value = serde_json::from_str(&fs::read_to_string(&dat_path).unwrap()).unwrap();
        assert_eq!(dat_after["InstallationList"].as_array().unwrap().len(), 0);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn append_unmatched_local_installs_surfaces_egl_games_owned_by_other_accounts() {
        let mut games = Vec::new();
        let mut merged = HashMap::new();
        merged.insert(
            "c5109bdceb3a453bb38c2fdc964ddee8".to_string(),
            InstalledGame {
                app_name: "c5109bdceb3a453bb38c2fdc964ddee8".into(),
                catalog_item_id: "f1b123b2f48840b5b2b0322541fcbddb".into(),
                namespace: "1311a5735ed844c0b3c47027cab321f0".into(),
                title: "DokiDokiLitClubPlus".into(),
                install_location: r"C:\Users\Umut\Epic Games\DokiDokiLitClubPlus".into(),
                build_version: "WindowsBuild-29".into(),
                launch_executable: "DDLC.exe".into(),
                launch_command: String::new(),
                install_tags: vec![],
                install_size: 1_364_130_189,
                manifest_path: None,
                custom_launch_args: String::new(),
                imported_from_egl: true,
                requires_ot: None,
                third_party_provider: None,
            },
        );
        let mut catalog_map = HashMap::new();
        catalog_map.insert(
            "f1b123b2f48840b5b2b0322541fcbddb".to_string(),
            json!({
                "title": "Doki Doki Literature Club Plus!",
                "developer": "Team Salvato",
                "keyImages": [
                    { "type": "DieselGameBoxTall", "url": "https://cdn1.epicgames.com/ddlc-tall.jpg" }
                ]
            }),
        );
        let matched = HashSet::new();
        append_unmatched_local_installs(&mut games, &merged, &matched, &catalog_map, &HashMap::new());

        assert_eq!(games.len(), 1);
        assert_eq!(games[0].title, "Doki Doki Literature Club Plus!");
        assert!(games[0].is_installed);
        assert_eq!(
            games[0].box_art_url.as_deref(),
            Some("https://cdn1.epicgames.com/ddlc-tall.jpg")
        );
    }

    #[test]
    fn slugify_product_title_generates_edition_fallbacks() {
        let gta = slugify_product_title_candidates("Grand Theft Auto V Enhanced", None);
        assert_eq!(gta, vec!["grand-theft-auto-v-enhanced", "grand-theft-auto-v"]);

        let ddlc = slugify_product_title_candidates("Doki Doki Literature Club Plus!", None);
        assert_eq!(ddlc, vec!["doki-doki-literature-club-plus"]);

        // Raw 32-char hex urlSlug should be ignored in favor of readable title slug
        let with_hex = slugify_product_title_candidates(
            "Assassin's Creed Valhalla",
            Some("655029e530e0470b99043723015f4478"),
        );
        assert_eq!(with_hex, vec!["assassins-creed-valhalla"]);

        // Valid readable catalog slug should come first
        let with_slug =
            slugify_product_title_candidates("Grand Theft Auto V Enhanced", Some("grand-theft-auto-v/home"));
        assert_eq!(
            with_slug,
            vec!["grand-theft-auto-v", "grand-theft-auto-v-enhanced"]
        );
    }

    #[test]
    fn extract_store_content_hero_prefers_clean_carousel_over_logo_banner() {
        let payload = json!({
            "pages": [
                {
                    "type": "productHome",
                    "_slug": "home",
                    "data": {
                        "hero": {
                            "backgroundImageUrl": "https://cdn2.unrealengine.com/gta-logo-s1-2560x1440.jpg"
                        },
                        "carousel": {
                            "items": [
                                { "video": { "url": "https://example.com/trailer" } },
                                { "image": { "src": "https://cdn2.unrealengine.com/egs-gtav-g1a-00-1920x1080.jpg" } }
                            ]
                        }
                    }
                }
            ]
        });
        let hero = extract_store_content_hero_image(
            &payload,
            Some("https://cdn2.unrealengine.com/gta-box.jpg"),
        );
        assert_eq!(
            hero.as_deref(),
            Some("https://cdn2.unrealengine.com/egs-gtav-g1a-00-1920x1080.jpg")
        );

        // Falls back to hero.backgroundImageUrl when carousel has no images
        let hero_only = json!({
            "pages": [
                {
                    "type": "productHome",
                    "data": {
                        "hero": {
                            "backgroundImageUrl": "https://cdn2.unrealengine.com/clean-banner-2560x1440.jpg"
                        },
                        "carousel": { "items": [] }
                    }
                }
            ]
        });
        let hero2 = extract_store_content_hero_image(
            &hero_only,
            Some("https://cdn2.unrealengine.com/box.jpg"),
        );
        assert_eq!(
            hero2.as_deref(),
            Some("https://cdn2.unrealengine.com/clean-banner-2560x1440.jpg")
        );
    }

    #[test]
    fn extract_images_picks_distinct_catalog_hero_when_available() {
        let imgs = vec![
            json!({
                "type": "DieselGameBox",
                "url": "https://cdn1.epicgames.com/game-box.jpg",
                "width": 1200,
                "height": 675
            }),
            json!({
                "type": "DieselStoreFrontWide",
                "url": "https://cdn2.unrealengine.com/game-storefront-2560x1440.jpg",
                "width": 2560,
                "height": 1440
            }),
        ];
        let (_tall, wide, hero) = extract_images(&imgs);
        assert_eq!(wide.as_deref(), Some("https://cdn1.epicgames.com/game-box.jpg"));
        assert_eq!(
            hero.as_deref(),
            Some("https://cdn2.unrealengine.com/game-storefront-2560x1440.jpg")
        );
    }

    #[test]
    fn find_egstore_manifest_for_app_ignores_newer_stw_addon_manifest() {
        use crate::epic::manifest::test_helpers::encode_binary_manifest;
        use crate::epic::manifest::{Manifest, ManifestMeta};

        let tmp_root = std::env::temp_dir().join(format!(
            "nexus_egstore_match_{}",
            uuid::Uuid::new_v4()
        ));
        let egstore = tmp_root.join(".egstore");
        fs::create_dir_all(&egstore).unwrap();

        let make_manifest = |app_name: &str, launch_cmd: &str| {
            encode_binary_manifest(&Manifest {
                meta: ManifestMeta {
                    data_version: 2,
                    feature_level: 18,
                    is_file_data: false,
                    app_id: 1,
                    app_name: app_name.into(),
                    build_version: "44.10".into(),
                    launch_exe: "FortniteGame/Binaries/Win64/FortniteBootstrapper.exe".into(),
                    launch_command: launch_cmd.into(),
                    prereq_ids: vec![],
                    prereq_name: String::new(),
                    prereq_path: String::new(),
                    prereq_args: String::new(),
                    build_id: "B1".into(),
                    uninstall_action_path: String::new(),
                    uninstall_action_args: String::new(),
                },
                chunks: HashMap::new(),
                files: vec![],
                custom_fields: HashMap::new(),
            })
        };

        let fn_manifest = egstore.join("4AAAC0E5CA38433CB69156E26EE4238B.manifest");
        fs::write(
            &fn_manifest,
            make_manifest("Fortnite", " -obfuscationid=euet46UsYvBN9pQPOkeAyZqkRp5sog"),
        )
        .unwrap();

        // Sleep briefly so the STW add-on manifest has a strictly newer mtime
        std::thread::sleep(Duration::from_millis(50));
        let stw_manifest = egstore.join("99999999999999999999999999999999.manifest");
        fs::write(
            &stw_manifest,
            make_manifest("aa31f9e94e844b299ca757d1d0b97a09", ""),
        )
        .unwrap();

        let picked = find_egstore_manifest_for_app(&tmp_root, "Fortnite", None)
            .expect("must pick Fortnite manifest even when STW manifest is newer");
        assert_eq!(picked, fn_manifest);

        let cmd = extract_local_manifest_launch_command(&tmp_root, "Fortnite", None)
            .expect("must extract Fortnite -obfuscationid");
        assert!(cmd.contains("-obfuscationid=euet46UsYvBN9pQPOkeAyZqkRp5sog"));

        let _ = fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn overlay_detected_updates_marks_secondary_account_egl_games_outdated() {
        let mut games = vec![
            LibraryGame {
                app_name: "8769e24080ea413b8ebca3f1b8c50951".into(),
                catalog_item_id: "cat_gtav".into(),
                namespace: "b0cd075465c44f87be3b505ac04a2e46".into(),
                title: "Grand Theft Auto V Enhanced".into(),
                developer: None,
                description: None,
                box_art_url: None,
                wide_art_url: None,
                hero_art_url: None,
                remote_build_version: "1.0.812.8".into(),
                is_installed: true,
                install_location: Some(r"C:\Games\GTAVEnhanced".into()),
                installed_build_version: Some("1.0.812.8".into()),
                install_size: 96_000_000_000,
                install_tags: vec![],
                update_available: false,
                is_fortnite: false,
                custom_launch_args: "-nobattleye".into(),
                imported_from_egl: true,
                preferred_account_id: None,
                total_playtime_secs: 0,
                playtime_synced_from_epic: false,
                last_played_at: None,
                third_party_provider: Some("rockstar".into()),
            },
        ];

        let mut detected = HashMap::new();
        detected.insert(
            "8769e24080ea413b8ebca3f1b8c50951".to_string(),
            "1.0.813.0".to_string(),
        );
        overlay_detected_updates_on_library(&mut games, &detected);
        assert!(games[0].update_available);
        assert_eq!(games[0].remote_build_version, "1.0.813.0");
    }

    #[test]
    fn parses_epic_playtime_all_and_single_artifact_and_preserves_over_local_prefs() {
        let all_json = json!([
            { "accountId": "acc1", "artifactId": "Fortnite", "totalTime": 4_521_600 },
            { "accountId": "acc1", "artifactId": "Sugar", "totalTime": 7_200 }
        ]);
        let all_map = parse_epic_playtime_json(&all_json);
        assert_eq!(all_map.get("fortnite"), Some(&4_521_600));
        assert_eq!(all_map.get("sugar"), Some(&7_200));

        let single_json = json!({
            "accountId": "acc1",
            "artifactId": "Fortnite",
            "totalTime": 1_234_567
        });
        let single_map = parse_epic_playtime_json(&single_json);
        assert_eq!(single_map.get("fortnite"), Some(&1_234_567));

        let mut games = vec![LibraryGame {
            app_name: "Fortnite".into(),
            catalog_item_id: "cat_fn".into(),
            namespace: "fn".into(),
            title: "Fortnite".into(),
            developer: None,
            description: None,
            box_art_url: None,
            wide_art_url: None,
            hero_art_url: None,
            remote_build_version: "39.00".into(),
            is_installed: true,
            install_location: None,
            installed_build_version: None,
            install_size: 0,
            install_tags: vec![],
            update_available: false,
            is_fortnite: true,
            custom_launch_args: String::new(),
            imported_from_egl: false,
            preferred_account_id: None,
            total_playtime_secs: 4_521_600,
            playtime_synced_from_epic: true,
            last_played_at: None,
            third_party_provider: None,
        }];
        let mut prefs = crate::storage::GamePrefsDb::default();
        prefs.games.insert(
            "fortnite".into(),
            crate::storage::GamePrefEntry {
                preferred_account_id: None,
                custom_launch_args: Some("-d3d12".into()),
                total_playtime_secs: 900,
                last_played_at: None,
            },
        );
        apply_game_prefs_to_library(&mut games, &prefs);
        // Must keep Epic cloud playtime instead of overwriting with local 900s!
        assert_eq!(games[0].total_playtime_secs, 4_521_600);
        assert_eq!(games[0].custom_launch_args, "-d3d12");
    }
}
