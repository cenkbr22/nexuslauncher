use std::fs::{self, File};
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::diagnostics::DiagnosticConsole;
use crate::epic::library;
use crate::error::{LauncherError, Result};
use crate::storage::{InstalledGamesDb, LauncherSettings};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Built-in Hugging Face dataset manifest for the optional self-contained 3D Viewer module.
pub const DEFAULT_VIEWER3D_MANIFEST_URL: &str =
    "https://huggingface.co/datasets/Withsay/nexus-launcher-updates/resolve/main/viewer3d.json";

/// Defensive fallback timeout: normally `Nexus3DExporter` is terminated immediately when the
/// 3D preview modal closes; this 15-second reaper catches any stray instance if a close event
/// Auto-terminate Nexus3DExporter after 60s of inactivity once the 3D modal closes
/// so rapid skin switching is near-instant (1-3s) while idle RAM always returns to 0 MB.
const IDLE_SHUTDOWN_SECS: u64 = 60;
const MAX_CACHE_MB: u64 = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteViewer3DManifest {
    pub version: String,
    #[serde(default)]
    pub pub_date: Option<String>,
    pub url: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Viewer3DStatus {
    pub installed: bool,
    pub installed_version: Option<String>,
    pub remote_version: Option<String>,
    pub update_available: bool,
    pub running: bool,
    pub ready: bool,
    pub phase: String,
    pub message: String,
    pub error: Option<String>,
    pub base_url: Option<String>,
    pub fortnite_paks_found: bool,
    pub fortnite_paks_path: Option<String>,
    pub cache_bytes: u64,
    pub module_bytes: u64,
    pub remote_size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Viewer3DModuleProgressEvent {
    /// `"checking"` | `"downloading"` | `"verifying"` | `"extracting"` | `"ready"` | `"error"`
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub percent: u32,
    pub message: String,
}

#[derive(Debug, Deserialize)]
struct SidecarHealthResp {
    #[serde(default)]
    #[allow(dead_code)]
    ok: bool,
    #[serde(default)]
    ready: bool,
    #[serde(default)]
    phase: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    error: Option<String>,
}

struct RunningSidecar {
    child: Child,
    port: u16,
    paks_dir: PathBuf,
    last_activity: Instant,
}

pub struct Viewer3DManager {
    data_dir: PathBuf,
    bin_dir: PathBuf,
    cache_dir: PathBuf,
    sidecar: Mutex<Option<RunningSidecar>>,
    remote_manifest_cache: Mutex<Option<(Instant, RemoteViewer3DManifest)>>,
    modal_active: AtomicBool,
    session_gen: AtomicU64,
    installing: AtomicBool,
    reaper_started: AtomicBool,
    http: reqwest::Client,
}

impl Viewer3DManager {
    pub fn new(app_base_dir: &Path) -> Self {
        let data_dir = app_base_dir.join("3d-viewer");
        let bin_dir = data_dir.join("bin");
        let cache_dir = data_dir.join("cache");
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            data_dir,
            bin_dir,
            cache_dir,
            sidecar: Mutex::new(None),
            remote_manifest_cache: Mutex::new(None),
            modal_active: AtomicBool::new(false),
            session_gen: AtomicU64::new(0),
            installing: AtomicBool::new(false),
            reaper_started: AtomicBool::new(false),
            http,
        }
    }

    /// Checks `viewer3d.json` on Hugging Face (cached 10 minutes in RAM) to detect newer
    /// `Nexus3DModule` builds automatically.
    pub async fn check_remote_manifest_cached(
        &self,
        http: &reqwest::Client,
        force: bool,
    ) -> Option<RemoteViewer3DManifest> {
        if !force {
            let guard = self.remote_manifest_cache.lock();
            if let Some((ts, ref m)) = *guard {
                if ts.elapsed() < Duration::from_secs(600) {
                    return Some(m.clone());
                }
            }
        }
        let req_url = format!(
            "{DEFAULT_VIEWER3D_MANIFEST_URL}?t={}",
            chrono::Utc::now().timestamp()
        );
        let resp = http
            .get(&req_url)
            .header("Cache-Control", "no-cache")
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let manifest = resp.json::<RemoteViewer3DManifest>().await.ok()?;
        *self.remote_manifest_cache.lock() = Some((Instant::now(), manifest.clone()));
        Some(manifest)
    }

    fn compute_update_info(&self, installed: bool, installed_version: Option<&str>) -> (Option<String>, Option<u64>, bool) {
        let guard = self.remote_manifest_cache.lock();
        let Some((_, ref m)) = *guard else {
            return (None, None, false);
        };
        let update_available = if !installed {
            false
        } else if let Some(inst) = installed_version {
            crate::updater::is_newer_version(inst, &m.version)
        } else {
            true
        };
        (Some(m.version.clone()), m.size_bytes, update_available)
    }

    pub fn exe_path(&self) -> PathBuf {
        self.bin_dir.join("Nexus3DExporter.exe")
    }

    fn version_file(&self) -> PathBuf {
        self.bin_dir.join("module_version.txt")
    }

    pub fn is_module_installed(&self) -> bool {
        self.exe_path().is_file()
    }

    pub fn installed_version(&self) -> Option<String> {
        fs::read_to_string(self.version_file())
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    pub fn resolve_fortnite_paks(
        installed_db: &InstalledGamesDb,
        settings: &LauncherSettings,
    ) -> Option<PathBuf> {
        // 1. Reuse Nexus Launcher's official installed games discovery (EGL + Nexus DB + auto-detect)
        let games = library::collect_all_installed_games(installed_db, settings);
        if let Some(fn_game) = games.get("Fortnite") {
            let paks = Path::new(&fn_game.install_location)
                .join("FortniteGame")
                .join("Content")
                .join("Paks");
            if paks.is_dir() {
                return Some(paks);
            }
        }

        // 2. Direct custom_fortnite_path fallback
        if let Some(ref custom) = settings.custom_fortnite_path {
            let base = Path::new(custom);
            let paks = base.join("FortniteGame").join("Content").join("Paks");
            if paks.is_dir() {
                return Some(paks);
            }
            if base
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("Paks"))
                && base.is_dir()
            {
                return Some(base.to_path_buf());
            }
        }

        None
    }

    fn dir_size_bytes(path: &Path) -> u64 {
        if !path.exists() {
            return 0;
        }
        let mut total = 0u64;
        let mut stack = vec![path.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(meta) = entry.metadata() else {
                    continue;
                };
                if meta.is_dir() {
                    stack.push(entry.path());
                } else if meta.is_file() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
        total
    }

    fn active_port_if_alive(&self) -> Option<u16> {
        let mut guard = self.sidecar.lock();
        if let Some(ref mut running) = *guard {
            match running.child.try_wait() {
                Ok(Some(_)) | Err(_) => {
                    *guard = None;
                    return None;
                }
                Ok(None) => {
                    return Some(running.port);
                }
            }
        }
        None
    }

    pub fn is_modal_active(&self) -> bool {
        self.modal_active.load(Ordering::SeqCst)
    }

    pub fn set_modal_active(&self, active: bool) {
        if active {
            self.session_gen.fetch_add(1, Ordering::SeqCst);
            self.modal_active.store(true, Ordering::SeqCst);
            let mut guard = self.sidecar.lock();
            if let Some(ref mut running) = *guard {
                running.last_activity = Instant::now();
            }
        } else {
            // Keep Nexus3DExporter warm for IDLE_SHUTDOWN_SECS (60s) so switching between skins
            // takes 1-3s instead of a full Pak/AES cold start; the idle reaper kills it to 0 MB RAM after 60s.
            self.modal_active.store(false, Ordering::SeqCst);
            let mut guard = self.sidecar.lock();
            if let Some(ref mut running) = *guard {
                running.last_activity = Instant::now();
            }
        }
    }

    pub fn touch_activity(&self) {
        let mut guard = self.sidecar.lock();
        if let Some(ref mut running) = *guard {
            running.last_activity = Instant::now();
        }
    }

    pub fn stop_sidecar(&self) {
        self.session_gen.fetch_add(1, Ordering::SeqCst);
        self.modal_active.store(false, Ordering::SeqCst);
        let taken = self.sidecar.lock().take();
        if let Some(mut running) = taken {
            let _ = running.child.kill();
            let _ = running.child.wait();
        }
    }

    fn ensure_idle_reaper(self: &Arc<Self>) {
        if self.reaper_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if mgr.modal_active.load(Ordering::SeqCst) {
                    mgr.touch_activity();
                    continue;
                }
                let should_stop = {
                    let mut guard = mgr.sidecar.lock();
                    if let Some(ref mut running) = *guard {
                        match running.child.try_wait() {
                            Ok(Some(_)) | Err(_) => {
                                *guard = None;
                                false
                            }
                            Ok(None) => {
                                running.last_activity.elapsed()
                                    >= Duration::from_secs(IDLE_SHUTDOWN_SECS)
                            }
                        }
                    } else {
                        false
                    }
                };
                if should_stop {
                    mgr.stop_sidecar();
                }
            }
        });
    }

    pub async fn status(
        &self,
        installed_db: &InstalledGamesDb,
        settings: &LauncherSettings,
    ) -> Viewer3DStatus {
        let paks = Self::resolve_fortnite_paks(installed_db, settings);
        let installed = self.is_module_installed();
        let installed_version = self.installed_version();
        let (remote_version, remote_size_bytes, update_available) =
            self.compute_update_info(installed, installed_version.as_deref());
        let cache_bytes = Self::dir_size_bytes(&self.cache_dir);
        let module_bytes = Self::dir_size_bytes(&self.bin_dir);

        if let Some(port) = self.active_port_if_alive() {
            let base_url = format!("http://127.0.0.1:{port}");
            if let Ok(resp) = self.http.get(format!("{base_url}/health")).send().await {
                if let Ok(h) = resp.json::<SidecarHealthResp>().await {
                    return Viewer3DStatus {
                        installed,
                        installed_version,
                        remote_version,
                        update_available,
                        running: true,
                        ready: h.ready,
                        phase: if h.phase.is_empty() {
                            "starting".into()
                        } else {
                            h.phase
                        },
                        message: if h.message.is_empty() {
                            "Hazırlanıyor...".into()
                        } else {
                            h.message
                        },
                        error: h.error,
                        base_url: Some(base_url),
                        fortnite_paks_found: paks.is_some(),
                        fortnite_paks_path: paks.map(|p| p.to_string_lossy().to_string()),
                        cache_bytes,
                        module_bytes,
                        remote_size_bytes,
                    };
                }
            }
            return Viewer3DStatus {
                installed,
                installed_version,
                remote_version,
                update_available,
                running: true,
                ready: false,
                phase: "starting".into(),
                message: "3D motoru başlatılıyor...".into(),
                error: None,
                base_url: Some(base_url),
                fortnite_paks_found: paks.is_some(),
                fortnite_paks_path: paks.map(|p| p.to_string_lossy().to_string()),
                cache_bytes,
                module_bytes,
                remote_size_bytes,
            };
        }

        Viewer3DStatus {
            installed,
            installed_version,
            remote_version,
            update_available,
            running: false,
            ready: false,
            phase: "stopped".into(),
            message: if !installed {
                "3D Önizleme Modülü yüklü değil.".into()
            } else if paks.is_none() {
                "Bilgisayarda kurulu Fortnite bulunamadı.".into()
            } else {
                "Hazır (isteğe bağlı çalışır)".into()
            },
            error: None,
            base_url: None,
            fortnite_paks_found: paks.is_some(),
            fortnite_paks_path: paks.map(|p| p.to_string_lossy().to_string()),
            cache_bytes,
            module_bytes,
            remote_size_bytes,
        }
    }

    pub async fn ensure_started(
        self: &Arc<Self>,
        installed_db: &InstalledGamesDb,
        settings: &LauncherSettings,
        console: &DiagnosticConsole,
        prefetch_id: Option<String>,
        prewarm_only: bool,
    ) -> Result<Viewer3DStatus> {
        self.ensure_idle_reaper();
        let my_gen = if prewarm_only {
            self.session_gen.load(Ordering::SeqCst)
        } else {
            self.modal_active.store(true, Ordering::SeqCst);
            self.session_gen.fetch_add(1, Ordering::SeqCst) + 1
        };

        let Some(paks_dir) = Self::resolve_fortnite_paks(installed_db, settings) else {
            return Ok(self.status(installed_db, settings).await);
        };

        if !self.is_module_installed() {
            return Ok(self.status(installed_db, settings).await);
        }

        // Check if already running for the exact same Paks directory
        let already_running = {
            let mut guard = self.sidecar.lock();
            if let Some(ref mut running) = *guard {
                let alive = matches!(running.child.try_wait(), Ok(None));
                if alive && running.paks_dir == paks_dir {
                    running.last_activity = Instant::now();
                    true
                } else {
                    let _ = running.child.kill();
                    let _ = running.child.wait();
                    *guard = None;
                    false
                }
            } else {
                false
            }
        };
        if already_running {
            return Ok(self.status(installed_db, settings).await);
        }

        // Pick a free ephemeral localhost port
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0")
                .map_err(|e| LauncherError::Launch(format!("3D motoru için port alınamadı: {e}")))?;
            listener
                .local_addr()
                .map_err(|e| LauncherError::Launch(format!("Port okunamadı: {e}")))?
                .port()
        };

        let _ = fs::create_dir_all(&self.data_dir);
        let exe = self.exe_path();
        let parent_pid = std::process::id().to_string();

        let mut cmd = Command::new(&exe);
        cmd.current_dir(&self.bin_dir)
            .arg("--port")
            .arg(port.to_string())
            .arg("--paks")
            .arg(&paks_dir)
            .arg("--data-dir")
            .arg(&self.data_dir)
            .arg("--parent-pid")
            .arg(&parent_pid)
            .arg("--max-cache-mb")
            .arg(MAX_CACHE_MB.to_string());
        if let Some(ref pf) = prefetch_id {
            let trimmed = pf.trim();
            if !trimmed.is_empty() {
                cmd.arg("--prefetch-id").arg(trimmed);
            }
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            LauncherError::Launch(format!(
                "Nexus3DExporter başlatılamadı ({}): {e}",
                exe.display()
            ))
        })?;

        // Race guard: if the user already closed the 3D modal while Nexus3DExporter was spawning,
        // terminate the child immediately so it never stays orphaned in RAM!
        if !prewarm_only
            && (!self.modal_active.load(Ordering::SeqCst)
                || self.session_gen.load(Ordering::SeqCst) != my_gen)
        {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(self.status(installed_db, settings).await);
        }

        console.info(
            "viewer3d",
            format!("3D Önizleme motoru başlatıldı (port: {port})"),
            Some(format!("Paks: {}", paks_dir.display())),
        );

        {
            let mut guard = self.sidecar.lock();
            if let Some(mut prev) = guard.take() {
                let _ = prev.child.kill();
                let _ = prev.child.wait();
            }
            *guard = Some(RunningSidecar {
                child,
                port,
                paks_dir,
                last_activity: Instant::now(),
            });
        }

        // Brief grace wait so HttpListener binds before first health poll
        tokio::time::sleep(Duration::from_millis(60)).await;
        if !prewarm_only
            && (!self.modal_active.load(Ordering::SeqCst)
                || self.session_gen.load(Ordering::SeqCst) != my_gen)
        {
            self.stop_sidecar();
        }
        Ok(self.status(installed_db, settings).await)
    }

    pub async fn fetch_remote_manifest(
        http: &reqwest::Client,
    ) -> Result<RemoteViewer3DManifest> {
        let req_url = format!(
            "{DEFAULT_VIEWER3D_MANIFEST_URL}?t={}",
            chrono::Utc::now().timestamp()
        );
        let resp = http
            .get(&req_url)
            .header("Cache-Control", "no-cache")
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| {
                LauncherError::Download(format!("3D modül manifesti alınamadı: {e}"))
            })?;

        if !resp.status().is_success() {
            return Err(LauncherError::Download(format!(
                "3D modül paketi henüz sunucuda yayınlanmamış (HTTP {}).",
                resp.status().as_u16()
            )));
        }

        resp.json::<RemoteViewer3DManifest>().await.map_err(|e| {
            LauncherError::Download(format!("3D modül manifesti geçersiz: {e}"))
        })
    }

    pub async fn download_and_install_module(
        &self,
        app: &AppHandle,
        http: &reqwest::Client,
        installed_db: &InstalledGamesDb,
        settings: &LauncherSettings,
        console: &DiagnosticConsole,
    ) -> Result<Viewer3DStatus> {
        if self.installing.swap(true, Ordering::SeqCst) {
            return Err(LauncherError::Download(
                "3D modülü zaten indiriliyor.".into(),
            ));
        }
        struct Guard<'a>(&'a AtomicBool);
        impl<'a> Drop for Guard<'a> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _guard = Guard(&self.installing);

        let emit = |phase: &str,
                    downloaded: u64,
                    total: u64,
                    speed: u64,
                    percent: u32,
                    message: String| {
            let _ = app.emit(
                "viewer3d-module-progress",
                Viewer3DModuleProgressEvent {
                    phase: phase.to_string(),
                    downloaded_bytes: downloaded,
                    total_bytes: total,
                    speed_bps: speed,
                    percent,
                    message,
                },
            );
        };

        emit(
            "checking",
            0,
            0,
            0,
            0,
            "3D Önizleme Modülü bilgileri alınıyor...".into(),
        );

        let manifest = match Self::fetch_remote_manifest(http).await {
            Ok(m) => m,
            Err(e) => {
                emit("error", 0, 0, 0, 0, e.to_string());
                return Err(e);
            }
        };

        if !manifest.url.starts_with("https://") {
            let msg = "Geçersiz 3D modül indirme adresi.".to_string();
            emit("error", 0, 0, 0, 0, msg.clone());
            return Err(LauncherError::Download(msg));
        }

        fs::create_dir_all(&self.data_dir)
            .map_err(|e| LauncherError::Download(format!("3D dizini oluşturulamadı: {e}")))?;

        let tmp_zip = self.data_dir.join("Nexus3DModule.zip.tmp");
        let _ = fs::remove_file(&tmp_zip);

        let resp = http
            .get(&manifest.url)
            .timeout(Duration::from_secs(600))
            .send()
            .await
            .map_err(|e| {
                let msg = format!("3D modülü indirilemedi: {e}");
                emit("error", 0, 0, 0, 0, msg.clone());
                LauncherError::Download(msg)
            })?;

        if !resp.status().is_success() {
            let msg = format!(
                "3D modülü indirme hatası (HTTP {}).",
                resp.status().as_u16()
            );
            emit("error", 0, 0, 0, 0, msg.clone());
            return Err(LauncherError::Download(msg));
        }

        let total_bytes = resp
            .content_length()
            .or(manifest.size_bytes)
            .unwrap_or(0);

        let mut out_file = File::create(&tmp_zip)
            .map_err(|e| LauncherError::Download(format!("Geçici zip dosyası açılamadı: {e}")))?;

        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let started = Instant::now();
        let mut last_emit = Instant::now() - Duration::from_secs(1);

        let mut stream = resp.bytes_stream();
        while let Some(chunk_res) = stream.next().await {
            let chunk = chunk_res.map_err(|e| {
                let msg = format!("İndirme akışı kesildi: {e}");
                emit("error", downloaded, total_bytes, 0, 0, msg.clone());
                LauncherError::Download(msg)
            })?;
            out_file
                .write_all(&chunk)
                .map_err(|e| LauncherError::Download(format!("Disk yazma hatası: {e}")))?;
            hasher.update(&chunk);
            downloaded = downloaded.saturating_add(chunk.len() as u64);

            if last_emit.elapsed() >= Duration::from_millis(120) {
                let elapsed = started.elapsed().as_secs_f64().max(0.05);
                let speed = (downloaded as f64 / elapsed) as u64;
                let pct = if total_bytes > 0 {
                    ((downloaded as f64 / total_bytes as f64) * 85.0).min(85.0) as u32
                } else {
                    0
                };
                emit(
                    "downloading",
                    downloaded,
                    total_bytes,
                    speed,
                    pct,
                    format!("3D Önizleme Modülü v{} indiriliyor...", manifest.version),
                );
                last_emit = Instant::now();
            }
        }
        out_file
            .flush()
            .map_err(|e| LauncherError::Download(format!("Disk flush hatası: {e}")))?;
        drop(out_file);

        // SHA-256 verification
        if let Some(ref expected_sha) = manifest.sha256 {
            let expected = expected_sha.trim().to_ascii_lowercase();
            if !expected.is_empty() {
                emit(
                    "verifying",
                    downloaded,
                    total_bytes,
                    0,
                    88,
                    "Dosya bütünlüğü doğrulanıyor (SHA-256)...".into(),
                );
                let actual = hex::encode(hasher.finalize());
                if actual != expected {
                    let _ = fs::remove_file(&tmp_zip);
                    let msg = "İndirilen 3D modül dosyasının SHA-256 doğrulaması eşleşmedi.".to_string();
                    emit("error", downloaded, total_bytes, 0, 0, msg.clone());
                    return Err(LauncherError::Download(msg));
                }
            }
        }

        // Stop any running sidecar before replacing files
        self.stop_sidecar();

        emit(
            "extracting",
            downloaded,
            total_bytes,
            0,
            92,
            "3D Önizleme Modülü kuruluyor...".into(),
        );

        let staging_dir = self.data_dir.join("bin_staging");
        let _ = fs::remove_dir_all(&staging_dir);
        fs::create_dir_all(&staging_dir)
            .map_err(|e| LauncherError::Download(format!("Kurulum klasörü açılamadı: {e}")))?;

        let extract_zip = tmp_zip.clone();
        let extract_dest = staging_dir.clone();
        let extract_res = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            let file = File::open(&extract_zip)?;
            let mut archive = zip::ZipArchive::new(file)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
            for i in 0..archive.len() {
                let mut entry = archive
                    .by_index(i)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
                let Some(enclosed) = entry.enclosed_name() else {
                    continue;
                };
                let out_path = extract_dest.join(enclosed);
                if entry.is_dir() {
                    fs::create_dir_all(&out_path)?;
                } else {
                    if let Some(parent) = out_path.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    let mut out = File::create(&out_path)?;
                    std::io::copy(&mut entry, &mut out)?;
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| LauncherError::Download(format!("Arşiv açma görevi başarısız: {e}")))?;

        let _ = fs::remove_file(&tmp_zip);

        if let Err(e) = extract_res {
            let _ = fs::remove_dir_all(&staging_dir);
            let msg = format!("3D modül arşivi açılamadı: {e}");
            emit("error", downloaded, total_bytes, 0, 0, msg.clone());
            return Err(LauncherError::Download(msg));
        }

        // Stop any running older Nexus3DExporter before replacing bin_dir so Windows releases file locks
        let was_running = self.active_port_if_alive().is_some();
        self.stop_sidecar();
        if was_running {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        let _ = fs::remove_dir_all(&self.bin_dir);
        fs::rename(&staging_dir, &self.bin_dir).map_err(|e| {
            let msg = format!("3D modül dosyaları taşınamadı: {e}");
            emit("error", downloaded, total_bytes, 0, 0, msg.clone());
            LauncherError::Download(msg)
        })?;
        let _ = fs::write(self.version_file(), &manifest.version);
        *self.remote_manifest_cache.lock() = Some((Instant::now(), manifest.clone()));

        console.info(
            "viewer3d",
            format!("3D Önizleme Modülü v{} kuruldu", manifest.version),
            None,
        );

        emit(
            "ready",
            downloaded,
            total_bytes,
            0,
            100,
            "3D Önizleme Modülü kuruldu!".into(),
        );

        Ok(self.status(installed_db, settings).await)
    }

    pub fn clear_cache(&self) -> Result<u64> {
        let mut freed = 0u64;
        for dir in [&self.cache_dir, &self.data_dir.join("chunks")] {
            if dir.exists() {
                freed = freed.saturating_add(Self::dir_size_bytes(dir));
                let _ = fs::remove_dir_all(dir);
            }
        }
        let _ = fs::create_dir_all(self.cache_dir.join("meshes"));
        let _ = fs::create_dir_all(self.cache_dir.join("anims"));
        let _ = fs::create_dir_all(self.cache_dir.join("textures"));
        Ok(freed)
    }

    pub fn uninstall_module(&self) -> Result<u64> {
        self.stop_sidecar();
        let freed = Self::dir_size_bytes(&self.data_dir);
        if self.data_dir.exists() {
            fs::remove_dir_all(&self.data_dir)
                .map_err(|e| LauncherError::Download(format!("3D modülü kaldırılamadı: {e}")))?;
        }
        Ok(freed)
    }

    /// Extracts official localized Turkish cosmetic metadata directly from locally installed
    /// Fortnite Paks via `Nexus3DExporter.exe`.
    /// - Warm path (~20ms): queries the running 3D sidecar over loopback HTTP.
    /// - Cold one-shot path: runs `--export-cosmetics-meta` and exits immediately (0 MB lingering RAM).
    /// - Zero-cost no-op if Fortnite Paks or the 3D module are not installed.
    pub async fn extract_cosmetics_meta(
        &self,
        ids: &[String],
        installed_db: &InstalledGamesDb,
        settings: &LauncherSettings,
    ) -> Vec<serde_json::Value> {
        if ids.is_empty() || !self.is_module_installed() {
            return Vec::new();
        }

        if let Some(port) = self.active_port_if_alive() {
            let url = format!("http://127.0.0.1:{port}/api/cosmetics-meta");
            if let Ok(resp) = self
                .http
                .post(&url)
                .json(ids)
                .timeout(Duration::from_secs(10))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(val) = resp.json::<serde_json::Value>().await {
                        if let Some(arr) = val.get("items").and_then(|v| v.as_array()) {
                            self.touch_activity();
                            return arr.clone();
                        }
                    }
                }
            }
        }

        let Some(paks_dir) = Self::resolve_fortnite_paks(installed_db, settings) else {
            return Vec::new();
        };
        let exe = self.exe_path();
        let data_dir = self.data_dir.clone();
        let ids_owned: Vec<String> = ids.to_vec();

        let job = tokio::task::spawn_blocking(move || -> Vec<serde_json::Value> {
            let tag = uuid::Uuid::new_v4().to_string();
            let ids_file = std::env::temp_dir().join(format!("nexus_cosmeta_ids_{tag}.txt"));
            let out_file = std::env::temp_dir().join(format!("nexus_cosmeta_out_{tag}.json"));

            if fs::write(&ids_file, ids_owned.join("\n")).is_err() {
                return Vec::new();
            }

            let mut cmd = Command::new(&exe);
            cmd.arg("--paks")
                .arg(&paks_dir)
                .arg("--data-dir")
                .arg(&data_dir)
                .arg("--export-cosmetics-meta")
                .arg(&ids_file)
                .arg("--out")
                .arg(&out_file)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            #[cfg(windows)]
            {
                cmd.creation_flags(CREATE_NO_WINDOW);
            }

            let mut items = Vec::new();
            if let Ok(mut child) = cmd.spawn() {
                let deadline = Instant::now() + Duration::from_secs(30);
                loop {
                    match child.try_wait() {
                        Ok(Some(_)) => break,
                        Ok(None) => {
                            if Instant::now() >= deadline {
                                let _ = child.kill();
                                let _ = child.wait();
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(80));
                        }
                        Err(_) => break,
                    }
                }
                if let Ok(raw) = fs::read_to_string(&out_file) {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                        if let Some(arr) = val.get("items").and_then(|v| v.as_array()) {
                            items = arr.clone();
                        }
                    }
                }
            }

            let _ = fs::remove_file(&ids_file);
            let _ = fs::remove_file(&out_file);
            items
        });

        job.await.unwrap_or_default()
    }
}

impl Drop for Viewer3DManager {
    fn drop(&mut self) {
        self.stop_sidecar();
    }
}
