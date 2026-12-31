use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::error::{LauncherError, Result};

/// Current compiled Nexus Launcher version from `Cargo.toml`.
pub const CURRENT_APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Built-in HTTPS URL pointing to `latest.json` on Hugging Face Datasets.
pub const DEFAULT_UPDATE_MANIFEST_URL: &str =
    "https://huggingface.co/datasets/Withsay/nexus-launcher-updates/resolve/main/latest.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteUpdateManifest {
    pub version: String,
    #[serde(default)]
    pub pub_date: Option<String>,
    #[serde(default)]
    pub notes: String,
    pub url: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppUpdateInfo {
    pub configured: bool,
    pub current_version: String,
    pub update_available: bool,
    pub latest_version: Option<String>,
    pub pub_date: Option<String>,
    pub notes: String,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppUpdateProgressEvent {
    /// `"downloading"` | `"verifying"` | `"installing"` | `"error"`
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub percent: u32,
    pub message: String,
}

/// Parses a SemVer string like `"v1.2.3"` or `"1.2.3-beta"` into `(major, minor, patch)`.
pub fn parse_semver_tuple(v: &str) -> Option<(u64, u64, u64)> {
    let trimmed = v.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+']).next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next().unwrap_or("0").parse().ok()?;
    let patch: u64 = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

/// Returns `true` strictly when `remote` is a higher SemVer than `current`.
pub fn is_newer_version(current: &str, remote: &str) -> bool {
    match (parse_semver_tuple(current), parse_semver_tuple(remote)) {
        (Some(cur), Some(rem)) => rem > cur,
        _ => false,
    }
}

pub fn resolve_manifest_url(override_url: Option<&str>) -> Option<String> {
    if let Some(u) = override_url.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if u.starts_with("https://") {
            return Some(u.to_string());
        }
    }
    let builtin = DEFAULT_UPDATE_MANIFEST_URL.trim();
    if builtin.starts_with("https://") {
        Some(builtin.to_string())
    } else {
        None
    }
}

/// Checks `latest.json` over HTTPS and compares versions cleanly.
pub async fn check_for_app_update(
    http: &reqwest::Client,
    override_url: Option<&str>,
) -> Result<AppUpdateInfo> {
    let Some(manifest_url) = resolve_manifest_url(override_url) else {
        return Ok(AppUpdateInfo {
            configured: false,
            current_version: CURRENT_APP_VERSION.to_string(),
            update_available: false,
            latest_version: None,
            pub_date: None,
            notes: String::new(),
            download_url: None,
            sha256: None,
            size_bytes: None,
        });
    };

    // Append cache-busting query param so CDNs (R2 / GitLab / HF) never serve stale `latest.json`.
    let sep = if manifest_url.contains('?') { '&' } else { '?' };
    let req_url = format!("{manifest_url}{sep}t={}", chrono::Utc::now().timestamp());

    let resp = http
        .get(&req_url)
        .header("Cache-Control", "no-cache")
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| LauncherError::Download(format!("Güncelleme sunucusuna erişilemedi: {e}")))?;

    if !resp.status().is_success() {
        return Err(LauncherError::Download(format!(
            "Güncelleme bilgisi alınamadı (HTTP {}).",
            resp.status().as_u16()
        )));
    }

    let manifest: RemoteUpdateManifest = resp
        .json()
        .await
        .map_err(|e| LauncherError::Download(format!("Güncelleme JSON dosyası geçersiz: {e}")))?;

    let remote_url = manifest.url.trim().to_string();
    if !remote_url.starts_with("https://") {
        return Err(LauncherError::Download(
            "Güvenlik: Güncelleme indirme bağlantısı HTTPS olmalıdır.".into(),
        ));
    }

    let newer = is_newer_version(CURRENT_APP_VERSION, &manifest.version);
    Ok(AppUpdateInfo {
        configured: true,
        current_version: CURRENT_APP_VERSION.to_string(),
        update_available: newer,
        latest_version: Some(manifest.version.trim().trim_start_matches(['v', 'V']).to_string()),
        pub_date: manifest.pub_date,
        notes: manifest.notes,
        download_url: if newer { Some(remote_url) } else { None },
        sha256: manifest.sha256,
        size_bytes: manifest.size_bytes,
    })
}

/// Streams the NSIS setup executable to a temp directory, verifies SHA-256 integrity,
/// and spawns the passive self-updating installer (`/P /R`) that updates `%LOCALAPPDATA%\Nexus Launcher`
/// and automatically relaunches the new version.
pub async fn download_and_launch_update(
    app: &AppHandle,
    http: &reqwest::Client,
    version: &str,
    download_url: &str,
    expected_sha256: Option<&str>,
    expected_size: Option<u64>,
) -> Result<PathBuf> {
    let clean_url = download_url.trim();
    if !clean_url.starts_with("https://") {
        return Err(LauncherError::Download(
            "Güvenlik: Güncelleme dosyası yalnızca HTTPS üzerinden indirilebilir.".into(),
        ));
    }

    let emit_progress = |phase: &str, dl: u64, total: u64, speed: u64, msg: &str| {
        let percent = if total > 0 {
            ((dl as f64 / total as f64) * 100.0).clamp(0.0, 100.0).round() as u32
        } else {
            0
        };
        let _ = app.emit(
            "app-update-progress",
            AppUpdateProgressEvent {
                phase: phase.to_string(),
                downloaded_bytes: dl,
                total_bytes: total,
                speed_bps: speed,
                percent,
                message: msg.to_string(),
            },
        );
    };

    emit_progress(
        "downloading",
        0,
        expected_size.unwrap_or(0),
        0,
        "Güncelleme paketi indiriliyor...",
    );

    let resp = http
        .get(clean_url)
        .timeout(Duration::from_secs(300))
        .send()
        .await
        .map_err(|e| LauncherError::Download(format!("Güncelleme indirilemedi: {e}")))?;

    if !resp.status().is_success() {
        return Err(LauncherError::Download(format!(
            "Güncelleme dosyası indirilemedi (HTTP {}).",
            resp.status().as_u16()
        )));
    }

    let total_bytes = resp.content_length().or(expected_size).unwrap_or(0);
    let safe_ver: String = version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .collect();
    let update_dir = std::env::temp_dir().join("NexusLauncherUpdate");
    fs::create_dir_all(&update_dir)?;
    let installer_path = update_dir.join(format!(
        "NexusLauncher-{}-setup.exe",
        if safe_ver.is_empty() { "latest" } else { &safe_ver }
    ));
    let tmp_path = installer_path.with_extension("part");

    let mut file = fs::File::create(&tmp_path)?;
    let mut hasher = Sha256::new();
    let mut stream = resp.bytes_stream();
    let mut downloaded: u64 = 0;
    let started_at = Instant::now();
    let mut last_emit = Instant::now() - Duration::from_secs(1);

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res
            .map_err(|e| LauncherError::Download(format!("İndirme bağlantısı kesildi: {e}")))?;
        file.write_all(&chunk)?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;

        if last_emit.elapsed() >= Duration::from_millis(120) {
            let elapsed = started_at.elapsed().as_secs_f64().max(0.05);
            let speed = (downloaded as f64 / elapsed) as u64;
            emit_progress(
                "downloading",
                downloaded,
                total_bytes.max(downloaded),
                speed,
                "Güncelleme paketi indiriliyor...",
            );
            last_emit = Instant::now();
        }
    }
    file.flush()?;
    drop(file);

    emit_progress(
        "verifying",
        downloaded,
        total_bytes.max(downloaded),
        0,
        "Dosya bütünlüğü doğrulanıyor (SHA-256)...",
    );

    if let Some(expected) = expected_sha256.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let actual_hex = hex::encode(hasher.finalize());
        if !actual_hex.eq_ignore_ascii_case(expected) {
            let _ = fs::remove_file(&tmp_path);
            return Err(LauncherError::Download(
                "Güncelleme dosyası doğrulama (SHA-256) hatası! Kurulum güvenlik nedeniyle iptal edildi."
                    .into(),
            ));
        }
    }

    if installer_path.exists() {
        let _ = fs::remove_file(&installer_path);
    }
    fs::rename(&tmp_path, &installer_path)?;

    emit_progress(
        "installing",
        downloaded,
        total_bytes.max(downloaded),
        0,
        "Güncelleme kuruluyor, Nexus Launcher yeniden başlatılacak...",
    );

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

        // Tauri NSIS installer natively supports:
        // `/P` = passive progress UI (no wizard clicks, updates AppData + Desktop shortcut)
        // `/R` = automatically relaunch `nexus-launcher.exe` when update completes
        std::process::Command::new(&installer_path)
            .args(["/P", "/R"])
            .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
            .spawn()
            .map_err(|e| LauncherError::Launch(format!("Güncelleme kurulumu başlatılamadı: {e}")))?;
    }

    Ok(installer_path)
}

/// Refreshes Windows Explorer's icon cache & shortcut timestamps when Nexus Launcher boots into
/// a newly updated version so any updated app icon immediately updates on Desktop, Start Menu,
/// and Taskbar without requiring a reboot.
pub fn refresh_windows_app_icons() {
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr;
        use windows_sys::Win32::UI::Shell::{
            SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNE_UPDATEDIR, SHCNE_UPDATEITEM, SHCNF_FLUSH,
            SHCNF_IDLIST, SHCNF_PATHW,
        };

        fn to_wide_null(s: &OsStr) -> Vec<u16> {
            s.encode_wide().chain(Some(0)).collect()
        }

        // Notify Explorer about the updated executable itself
        if let Ok(exe) = std::env::current_exe() {
            let w = to_wide_null(exe.as_os_str());
            unsafe {
                SHChangeNotify(
                    SHCNE_UPDATEITEM as i32,
                    SHCNF_PATHW | SHCNF_FLUSH,
                    w.as_ptr() as *const _,
                    ptr::null(),
                );
            }
        }

        // Refresh Desktop & Start Menu `Nexus Launcher.lnk` shortcut icon references
        let mut dirs_to_refresh: Vec<PathBuf> = Vec::new();
        if let Some(desktop) = dirs::desktop_dir() {
            dirs_to_refresh.push(desktop);
        }
        if let Some(roaming) = dirs::data_dir() {
            dirs_to_refresh.push(
                roaming
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs"),
            );
        }

        for dir in dirs_to_refresh {
            let lnk = dir.join("Nexus Launcher.lnk");
            if lnk.is_file() {
                if let Ok(file) = fs::OpenOptions::new().write(true).open(&lnk) {
                    let _ = file.set_modified(std::time::SystemTime::now());
                }
                let w_lnk = to_wide_null(lnk.as_os_str());
                unsafe {
                    SHChangeNotify(
                        SHCNE_UPDATEITEM as i32,
                        SHCNF_PATHW | SHCNF_FLUSH,
                        w_lnk.as_ptr() as *const _,
                        ptr::null(),
                    );
                }
            }
            let w_dir = to_wide_null(dir.as_os_str());
            unsafe {
                SHChangeNotify(
                    SHCNE_UPDATEDIR as i32,
                    SHCNF_PATHW | SHCNF_FLUSH,
                    w_dir.as_ptr() as *const _,
                    ptr::null(),
                );
            }
        }

        // Global Explorer icon cache invalidation
        unsafe {
            SHChangeNotify(
                SHCNE_ASSOCCHANGED as i32,
                SHCNF_IDLIST,
                ptr::null(),
                ptr::null(),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_multidigit_versions() {
        assert!(is_newer_version("1.0.0", "1.0.1"));
        assert!(is_newer_version("1.0.0", "v1.1.0"));
        assert!(is_newer_version("1.2.9", "1.10.0"));
        assert!(is_newer_version("1.9.9", "2.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.0"));
        assert!(!is_newer_version("1.0.1", "1.0.0"));
        assert!(!is_newer_version("2.0.0", "1.99.99"));
        assert!(!is_newer_version("1.0.0", "invalid"));
    }

    #[test]
    fn resolve_manifest_url_enforces_https_only() {
        // Insecure http:// override is ignored and falls back to built-in HTTPS feed
        assert_eq!(
            resolve_manifest_url(Some("http://insecure.example/latest.json")).as_deref(),
            Some(DEFAULT_UPDATE_MANIFEST_URL)
        );
        assert_eq!(
            resolve_manifest_url(None).as_deref(),
            Some(DEFAULT_UPDATE_MANIFEST_URL)
        );
        assert_eq!(
            resolve_manifest_url(Some("https://pub-123.r2.dev/latest.json")).as_deref(),
            Some("https://pub-123.r2.dev/latest.json")
        );
    }
}
