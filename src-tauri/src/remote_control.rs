use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;
#[cfg(not(mobile))]
use std::time::Instant;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use chrono::Utc;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use parking_lot::Mutex;
use rand_core::{OsRng, RngCore};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(not(mobile))]
use tauri::{AppHandle, Manager};
use url::Url;

use crate::epic::downloader::DownloadProgressEvent;
use crate::error::{LauncherError, Result};

const NTFY_BASE: &str = "https://ntfy.sh";
const DEFAULT_REMOTE_PORT: u16 = 47831;
const MAX_DECOMPRESSED_BYTES: u64 = 2 * 1024 * 1024;
const CMD_MAX_SKEW_MS: i64 = 180_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteHostConfig {
    pub enabled: bool,
    pub pc_name: String,
    pub secret_b64: String,
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteHostStatus {
    pub enabled: bool,
    pub pc_name: String,
    pub lan_ip: Option<String>,
    pub port: u16,
    pub lan_addr: String,
    pub lan_running: bool,
    pub relay_connected: bool,
    pub pairing_uri: String,
    pub last_command_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemotePairedPcConfig {
    pub pc_name: String,
    pub lan_addr: String,
    pub secret_b64: String,
    pub paired_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemotePairedPcSummary {
    pub pc_name: String,
    pub lan_addr: String,
    pub paired_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemotePcGameState {
    pub app_name: String,
    pub namespace: String,
    pub catalog_item_id: String,
    pub title: String,
    pub is_installed: bool,
    pub update_available: bool,
    pub installed_version: Option<String>,
    pub remote_version: Option<String>,
    pub install_size: u64,
    pub is_running: bool,
    pub third_party_provider: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemotePcState {
    pub pc_name: String,
    pub app_version: String,
    pub updated_at_ms: i64,
    pub active_account_id: Option<String>,
    pub active_account_name: Option<String>,
    pub linked_account_ids: Vec<String>,
    pub default_install_dir: String,
    pub free_disk_bytes: Option<u64>,
    pub active_download: Option<DownloadProgressEvent>,
    pub games: Vec<RemotePcGameState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemotePcStateResponse {
    pub paired: bool,
    pub paired_pc: Option<RemotePairedPcSummary>,
    pub online: bool,
    /// `"lan"` | `"relay"` | `"offline"`
    pub transport: String,
    pub state: Option<RemotePcState>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteCommand {
    pub req_id: String,
    pub ts_ms: i64,
    /// `"sync"` | `"install_or_update"` | `"pause"` | `"resume"` | `"cancel"` | `"check_updates"`
    pub action: String,
    #[serde(default)]
    pub app_name: Option<String>,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub catalog_item_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteCommandResult {
    pub req_id: String,
    pub ok: bool,
    pub message: String,
    #[serde(default)]
    pub state: Option<RemotePcState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSyncEpicAccount {
    pub account_id: String,
    pub display_name: String,
    pub device_id: String,
    pub secret: String,
    pub added_at: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub skin_featured_url: Option<String>,
    #[serde(default)]
    pub skin_name: Option<String>,
    #[serde(default)]
    pub skin_id: Option<String>,
    #[serde(default)]
    pub rarity_color: Option<String>,
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub email_masked: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSyncTwitchAccount {
    pub user_id: String,
    pub login: String,
    pub display_name: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    pub client_id: String,
    #[serde(default)]
    pub unique_id: String,
    pub added_at: String,
    #[serde(default)]
    pub queue: Vec<String>,
    #[serde(default)]
    pub auto_start: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteAccountSyncBundle {
    pub req_id: String,
    pub created_at_ms: i64,
    #[serde(default)]
    pub active_epic_account_id: Option<String>,
    #[serde(default)]
    pub epic_accounts: Vec<RemoteSyncEpicAccount>,
    #[serde(default)]
    pub twitch_accounts: Vec<RemoteSyncTwitchAccount>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteAccountSyncResult {
    pub epic_imported: usize,
    pub twitch_imported: usize,
    pub message: String,
}

fn generate_secret_b64() -> String {
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    URL_SAFE_NO_PAD.encode(key)
}

fn decode_secret(secret_b64: &str) -> Result<[u8; 32]> {
    let bytes = URL_SAFE_NO_PAD
        .decode(secret_b64.trim())
        .map_err(|_| LauncherError::Remote("Geçersiz eşleşme anahtarı formatı.".into()))?;
    if bytes.len() != 32 {
        return Err(LauncherError::Remote(
            "Eşleşme anahtarı 256-bit (32 byte) olmalıdır.".into(),
        ));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

pub fn derive_topics(secret: &[u8; 32]) -> (String, String) {
    let mut h_cmd = Sha256::new();
    h_cmd.update(b"nexus-cmd-v1:");
    h_cmd.update(secret);
    let cmd_hex = hex::encode(h_cmd.finalize());

    let mut h_state = Sha256::new();
    h_state.update(b"nexus-state-v1:");
    h_state.update(secret);
    let state_hex = hex::encode(h_state.finalize());

    (
        format!("nlr-c-{}", &cmd_hex[..24]),
        format!("nlr-s-{}", &state_hex[..24]),
    )
}

pub fn derive_account_sync_topic(secret: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(b"nexus-acct-v1:");
    h.update(secret);
    format!("nlr-a-{}", &hex::encode(h.finalize())[..24])
}

pub fn encrypt_payload<T: Serialize>(secret: &[u8; 32], value: &T) -> Result<String> {
    let json_bytes = serde_json::to_vec(value)
        .map_err(|e| LauncherError::Remote(format!("JSON serileştirme hatası: {e}")))?;

    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    gz.write_all(&json_bytes)
        .map_err(|e| LauncherError::Remote(format!("Sıkıştırma hatası: {e}")))?;
    let compressed = gz
        .finish()
        .map_err(|e| LauncherError::Remote(format!("Sıkıştırma tamamlanamadı: {e}")))?;

    let cipher = ChaCha20Poly1305::new(secret.into());
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, compressed.as_slice())
        .map_err(|_| LauncherError::Remote("Şifreleme hatası.".into()))?;

    let mut blob = Vec::with_capacity(12 + ciphertext.len());
    blob.extend_from_slice(&nonce_bytes);
    blob.extend_from_slice(&ciphertext);
    Ok(format!("v1.{}", URL_SAFE_NO_PAD.encode(blob)))
}

pub fn decrypt_payload<T: DeserializeOwned>(secret: &[u8; 32], token: &str) -> Result<T> {
    let trimmed = token.trim();
    let b64 = trimmed
        .strip_prefix("v1.")
        .ok_or_else(|| LauncherError::Remote("Bilinmeyen şifreli paket sürümü.".into()))?;
    let blob = URL_SAFE_NO_PAD
        .decode(b64)
        .map_err(|_| LauncherError::Remote("Bozuk şifreli paket.".into()))?;
    if blob.len() < 12 + 16 {
        return Err(LauncherError::Remote("Eksik şifreli paket.".into()));
    }
    let (nonce_bytes, ciphertext) = blob.split_at(12);
    let cipher = ChaCha20Poly1305::new(secret.into());
    let compressed = cipher
        .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
        .map_err(|_| {
            LauncherError::Remote("Şifre çözülemedi (anahtar eşleşmiyor veya paket bozuk).".into())
        })?;

    let mut decoder = GzDecoder::new(compressed.as_slice()).take(MAX_DECOMPRESSED_BYTES);
    let mut json_bytes = Vec::new();
    decoder
        .read_to_end(&mut json_bytes)
        .map_err(|e| LauncherError::Remote(format!("Paket açılamadı: {e}")))?;

    serde_json::from_slice(&json_bytes)
        .map_err(|e| LauncherError::Remote(format!("JSON çözümleme hatası: {e}")))
}

pub fn build_pairing_uri(pc_name: &str, lan_addr: &str, secret_b64: &str) -> String {
    let mut u = Url::parse("nexus-pc://pair").expect("valid static uri");
    u.query_pairs_mut()
        .append_pair("v", "1")
        .append_pair("n", pc_name)
        .append_pair("h", lan_addr)
        .append_pair("k", secret_b64);
    u.to_string()
}

pub fn parse_pairing_uri(raw: &str) -> Result<RemotePairedPcConfig> {
    let trimmed = raw.trim();
    let u = Url::parse(trimmed).map_err(|_| {
        LauncherError::Remote(
            "Geçersiz eşleşme kodu. PC Ayarlar → Mobil Bağlantı ekranındaki QR kodu okutun veya kodu yapıştırın."
                .into(),
        )
    })?;
    if u.scheme() != "nexus-pc" {
        return Err(LauncherError::Remote(
            "Bu QR kod Nexus Launcher PC eşleşme kodu değil.".into(),
        ));
    }
    let mut pc_name = String::new();
    let mut lan_addr = String::new();
    let mut secret_b64 = String::new();
    for (k, v) in u.query_pairs() {
        match k.as_ref() {
            "n" => pc_name = v.into_owned(),
            "h" => lan_addr = v.into_owned(),
            "k" => secret_b64 = v.into_owned(),
            _ => {}
        }
    }
    if secret_b64.is_empty() {
        return Err(LauncherError::Remote("Eşleşme kodunda güvenlik anahtarı eksik.".into()));
    }
    let _ = decode_secret(&secret_b64)?;
    if pc_name.trim().is_empty() {
        pc_name = "Nexus PC".to_string();
    }
    Ok(RemotePairedPcConfig {
        pc_name: pc_name.trim().to_string(),
        lan_addr: lan_addr.trim().to_string(),
        secret_b64: secret_b64.trim().to_string(),
        paired_at: Utc::now().to_rfc3339(),
    })
}

fn default_pc_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Nexus PC".to_string())
}

/// Detects the machine's primary LAN IPv4 address using a zero-packet UDP route lookup.
pub fn detect_lan_ipv4() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("1.1.1.1:80").ok()?;
    let addr = sock.local_addr().ok()?;
    match addr.ip() {
        std::net::IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_unspecified() => {
            Some(v4.to_string())
        }
        _ => None,
    }
}

pub struct RemoteControlManager {
    base_dir: PathBuf,
    host_config: Arc<Mutex<RemoteHostConfig>>,
    paired_pc: Arc<Mutex<Option<RemotePairedPcConfig>>>,
    last_cached_pc_state: Arc<Mutex<Option<RemotePcState>>>,
    lan_running: Arc<AtomicBool>,
    relay_connected: Arc<AtomicBool>,
    actual_port: Arc<AtomicU16>,
    last_command_at: Arc<Mutex<Option<String>>>,
    recent_req_ids: Arc<Mutex<VecDeque<String>>>,
    state_notify: Arc<tokio::sync::Notify>,
    urgent_publish: Arc<AtomicBool>,
    reload_notify: Arc<tokio::sync::Notify>,
}

impl RemoteControlManager {
    pub fn initialize(base_dir: &Path) -> Self {
        let host_path = base_dir.join("remote_host.json");
        let host_config = fs::read_to_string(&host_path)
            .ok()
            .and_then(|s| serde_json::from_str::<RemoteHostConfig>(&s).ok())
            .filter(|c| decode_secret(&c.secret_b64).is_ok())
            .unwrap_or_else(|| {
                let cfg = RemoteHostConfig {
                    enabled: true,
                    pc_name: default_pc_name(),
                    secret_b64: generate_secret_b64(),
                    port: DEFAULT_REMOTE_PORT,
                };
                if let Ok(json) = serde_json::to_string_pretty(&cfg) {
                    let _ = fs::write(&host_path, json);
                }
                cfg
            });

        let paired_path = base_dir.join("remote_paired_pc.json");
        let paired_pc = fs::read_to_string(&paired_path)
            .ok()
            .and_then(|s| serde_json::from_str::<RemotePairedPcConfig>(&s).ok())
            .filter(|c| decode_secret(&c.secret_b64).is_ok());

        let initial_port = host_config.port;
        Self {
            base_dir: base_dir.to_path_buf(),
            host_config: Arc::new(Mutex::new(host_config)),
            paired_pc: Arc::new(Mutex::new(paired_pc)),
            last_cached_pc_state: Arc::new(Mutex::new(None)),
            lan_running: Arc::new(AtomicBool::new(false)),
            relay_connected: Arc::new(AtomicBool::new(false)),
            actual_port: Arc::new(AtomicU16::new(initial_port)),
            last_command_at: Arc::new(Mutex::new(None)),
            recent_req_ids: Arc::new(Mutex::new(VecDeque::with_capacity(256))),
            state_notify: Arc::new(tokio::sync::Notify::new()),
            urgent_publish: Arc::new(AtomicBool::new(false)),
            reload_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    fn save_host_config(&self, cfg: &RemoteHostConfig) {
        let path = self.base_dir.join("remote_host.json");
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let _ = fs::write(path, json);
        }
    }

    pub fn host_status(&self) -> RemoteHostStatus {
        let cfg = self.host_config.lock().clone();
        let port = self.actual_port.load(Ordering::Relaxed);
        let lan_ip = detect_lan_ipv4();
        let lan_addr = lan_ip
            .as_deref()
            .map(|ip| format!("{ip}:{port}"))
            .unwrap_or_default();
        let pairing_uri = build_pairing_uri(&cfg.pc_name, &lan_addr, &cfg.secret_b64);
        RemoteHostStatus {
            enabled: cfg.enabled,
            pc_name: cfg.pc_name,
            lan_ip,
            port,
            lan_addr,
            lan_running: self.lan_running.load(Ordering::Relaxed),
            relay_connected: self.relay_connected.load(Ordering::Relaxed),
            pairing_uri,
            last_command_at: self.last_command_at.lock().clone(),
        }
    }

    pub fn set_host_enabled(&self, enabled: bool) -> RemoteHostStatus {
        {
            let mut g = self.host_config.lock();
            g.enabled = enabled;
            self.save_host_config(&g);
        }
        self.reload_notify.notify_waiters();
        self.state_notify.notify_one();
        self.host_status()
    }

    pub fn regenerate_host_secret(&self) -> RemoteHostStatus {
        {
            let mut g = self.host_config.lock();
            g.secret_b64 = generate_secret_b64();
            self.save_host_config(&g);
        }
        self.recent_req_ids.lock().clear();
        self.reload_notify.notify_waiters();
        self.urgent_publish.store(true, Ordering::Relaxed);
        self.state_notify.notify_one();
        self.host_status()
    }

    /// Signals the PC remote publisher that download progress, updates, or account changed.
    /// Pass `urgent = true` for phase transitions (start/pause/resume/complete/cancel/command).
    pub fn notify_state_changed(&self, urgent: bool) {
        if urgent {
            self.urgent_publish.store(true, Ordering::Relaxed);
        }
        self.state_notify.notify_one();
    }

    #[cfg(not(mobile))]
    fn accept_command_once(&self, cmd: &RemoteCommand) -> Result<()> {
        let now_ms = Utc::now().timestamp_millis();
        if (now_ms - cmd.ts_ms).abs() > CMD_MAX_SKEW_MS {
            return Err(LauncherError::Remote(
                "Komut zaman damgası geçersiz (saat farkı çok yüksek).".into(),
            ));
        }
        let mut seen = self.recent_req_ids.lock();
        if seen.iter().any(|id| id == &cmd.req_id) {
            return Err(LauncherError::Remote("Tekrarlanan komut yoksayıldı.".into()));
        }
        if seen.len() >= 200 {
            seen.pop_front();
        }
        seen.push_back(cmd.req_id.clone());
        *self.last_command_at.lock() = Some(Utc::now().to_rfc3339());
        Ok(())
    }

    // ── Mobile / Client Pairing Persistence ──────────────────────────────────

    pub fn get_paired_pc(&self) -> Option<RemotePairedPcConfig> {
        self.paired_pc.lock().clone()
    }

    pub fn save_paired_pc(&self, cfg: RemotePairedPcConfig) {
        let path = self.base_dir.join("remote_paired_pc.json");
        if let Ok(json) = serde_json::to_string_pretty(&cfg) {
            let _ = fs::write(path, json);
        }
        *self.paired_pc.lock() = Some(cfg);
        *self.last_cached_pc_state.lock() = None;
    }

    pub fn clear_paired_pc(&self) {
        let path = self.base_dir.join("remote_paired_pc.json");
        let _ = fs::remove_file(path);
        *self.paired_pc.lock() = None;
        *self.last_cached_pc_state.lock() = None;
    }

    pub fn cache_remote_state(&self, st: RemotePcState) {
        *self.last_cached_pc_state.lock() = Some(st);
    }

    pub fn cached_remote_state(&self) -> Option<RemotePcState> {
        self.last_cached_pc_state.lock().clone()
    }

    // ── PC Host Background Services (LAN HTTP + ntfy.sh Relay) ───────────────

    #[cfg(not(mobile))]
    pub fn start_host_services(&self, app: AppHandle) {
        // 1) LAN HTTP Server
        let app_lan = app.clone();
        let cfg_lan = self.host_config.clone();
        let running_lan = self.lan_running.clone();
        let port_lan = self.actual_port.clone();
        let reload_lan = self.reload_notify.clone();
        tauri::async_runtime::spawn(async move {
            run_lan_server_loop(app_lan, cfg_lan, running_lan, port_lan, reload_lan).await;
        });

        // 2) ntfy.sh Encrypted Command Subscriber
        let app_sub = app.clone();
        let cfg_sub = self.host_config.clone();
        let connected_sub = self.relay_connected.clone();
        let reload_sub = self.reload_notify.clone();
        tauri::async_runtime::spawn(async move {
            run_ntfy_cmd_subscriber_loop(app_sub, cfg_sub, connected_sub, reload_sub).await;
        });

        // 3) ntfy.sh Smart State Publisher
        let app_pub = app;
        let cfg_pub = self.host_config.clone();
        let notify_pub = self.state_notify.clone();
        let urgent_pub = self.urgent_publish.clone();
        let reload_pub = self.reload_notify.clone();
        tauri::async_runtime::spawn(async move {
            run_ntfy_state_publisher_loop(app_pub, cfg_pub, notify_pub, urgent_pub, reload_pub)
                .await;
        });
    }
}

#[cfg(not(mobile))]
pub async fn build_pc_state_snapshot(app: &AppHandle) -> RemotePcState {
    use crate::commands::AppState;
    use crate::epic::downloader::get_available_disk_space;
    use crate::epic::library::collect_all_installed_games;
    use crate::updater::CURRENT_APP_VERSION;

    let state = app.state::<AppState>();
    let pc_name = state.remote_control.host_config.lock().pc_name.clone();
    let settings_snap = state.settings.lock().clone();
    let installed_snap = state.installed.lock().clone();
    let detected_updates = state.detected_remote_versions.lock().clone();
    let running_snap = state.running_games.lock().clone();
    let active_download = state.latest_download_event.lock().clone();

    let (active_account_id, active_account_name, linked_account_ids) = {
        let vault = state.vault.lock().await;
        let active_id = AppState::resolve_target_account_id(&vault, None).ok();
        let active_name = active_id
            .as_ref()
            .and_then(|id| vault.accounts.get(id))
            .map(|a| a.display_name.clone());
        let linked: Vec<String> = vault
            .accounts
            .values()
            .filter(|a| a.session_valid)
            .map(|a| a.account_id.clone())
            .collect();
        (active_id, active_name, linked)
    };

    let all_installed = collect_all_installed_games(&installed_snap, &settings_snap);
    let mut games: Vec<RemotePcGameState> = Vec::with_capacity(all_installed.len());
    for g in all_installed.values() {
        let key_lower = g.app_name.to_ascii_lowercase();
        let remote_ver = detected_updates.get(&key_lower).cloned();
        let update_available = remote_ver
            .as_deref()
            .is_some_and(|rv| !rv.is_empty() && rv != g.build_version);
        let is_running = running_snap.iter().any(|r| {
            r.app_name.eq_ignore_ascii_case(&g.app_name)
                || (g.app_name.eq_ignore_ascii_case("Fortnite")
                    && r.app_name.eq_ignore_ascii_case("Fortnite"))
        });
        games.push(RemotePcGameState {
            app_name: g.app_name.clone(),
            namespace: g.namespace.clone(),
            catalog_item_id: g.catalog_item_id.clone(),
            title: g.title.clone(),
            is_installed: true,
            update_available,
            installed_version: if g.build_version.is_empty() {
                None
            } else {
                Some(g.build_version.clone())
            },
            remote_version: remote_ver,
            install_size: g.install_size,
            is_running,
            third_party_provider: g.third_party_provider.clone(),
        });
    }
    games.sort_by(|a, b| {
        b.update_available
            .cmp(&a.update_available)
            .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
    });

    let install_dir_path = PathBuf::from(&settings_snap.default_install_dir);
    let free_disk_bytes = get_available_disk_space(&install_dir_path);

    RemotePcState {
        pc_name,
        app_version: CURRENT_APP_VERSION.to_string(),
        updated_at_ms: Utc::now().timestamp_millis(),
        active_account_id,
        active_account_name,
        linked_account_ids,
        default_install_dir: settings_snap.default_install_dir,
        free_disk_bytes,
        active_download,
        games,
    }
}

#[cfg(not(mobile))]
pub async fn build_account_sync_bundle(
    app: &AppHandle,
    req_id: String,
) -> RemoteAccountSyncBundle {
    use crate::commands::AppState;

    let state = app.state::<AppState>();
    let (active_epic_account_id, epic_accounts) = {
        let vault = state.vault.lock().await;
        let active_id = vault.active_account_id.clone();
        let mut ordered: Vec<RemoteSyncEpicAccount> = Vec::new();
        for id in &vault.order {
            if let Some(a) = vault.accounts.get(id) {
                ordered.push(RemoteSyncEpicAccount {
                    account_id: a.account_id.clone(),
                    display_name: a.display_name.clone(),
                    device_id: a.device_id.clone(),
                    secret: a.secret.clone(),
                    added_at: a.added_at.clone(),
                    avatar_url: a.avatar_url.clone(),
                    skin_featured_url: a.skin_featured_url.clone(),
                    skin_name: a.skin_name.clone(),
                    skin_id: a.skin_id.clone(),
                    rarity_color: a.rarity_color.clone(),
                    country: a.country.clone(),
                    email_masked: a.email_masked.clone(),
                });
            }
        }
        for (id, a) in &vault.accounts {
            if !ordered.iter().any(|x| &x.account_id == id) {
                ordered.push(RemoteSyncEpicAccount {
                    account_id: a.account_id.clone(),
                    display_name: a.display_name.clone(),
                    device_id: a.device_id.clone(),
                    secret: a.secret.clone(),
                    added_at: a.added_at.clone(),
                    avatar_url: a.avatar_url.clone(),
                    skin_featured_url: a.skin_featured_url.clone(),
                    skin_name: a.skin_name.clone(),
                    skin_id: a.skin_id.clone(),
                    rarity_color: a.rarity_color.clone(),
                    country: a.country.clone(),
                    email_masked: a.email_masked.clone(),
                });
            }
        }
        (active_id, ordered)
    };

    let twitch_accounts: Vec<RemoteSyncTwitchAccount> = state
        .twitch_drops
        .export_stored_accounts()
        .await
        .into_iter()
        .map(|t| RemoteSyncTwitchAccount {
            user_id: t.user_id,
            login: t.login,
            display_name: t.display_name,
            avatar_url: t.avatar_url,
            access_token: t.access_token,
            refresh_token: t.refresh_token,
            client_id: t.client_id,
            unique_id: t.unique_id,
            added_at: t.added_at,
            queue: t.queue,
            auto_start: t.auto_start,
        })
        .collect();

    RemoteAccountSyncBundle {
        req_id,
        created_at_ms: Utc::now().timestamp_millis(),
        active_epic_account_id,
        epic_accounts,
        twitch_accounts,
    }
}

#[cfg(not(mobile))]
async fn execute_remote_command(app: &AppHandle, cmd: RemoteCommand) -> RemoteCommandResult {
    use crate::commands::AppState;

    let state = app.state::<AppState>();
    let req_id = cmd.req_id.clone();

    let (ok, message) = match cmd.action.as_str() {
        "sync" => (true, "Durum senkronize edildi.".to_string()),
        "pause" => {
            if let Some((_, ref ctrl)) = *state.active_download_ctrl.lock() {
                ctrl.paused.store(true, Ordering::Relaxed);
                if let Some(ref mut ev) = *state.latest_download_event.lock() {
                    ev.is_paused = true;
                    ev.phase = "paused".into();
                }
                state.discord_rpc.bump();
                state.remote_control.notify_state_changed(true);
                (true, "İndirme duraklatıldı.".to_string())
            } else {
                (false, "Duraklatılacak aktif bir indirme yok.".to_string())
            }
        }
        "resume" => {
            if let Some((_, ref ctrl)) = *state.active_download_ctrl.lock() {
                ctrl.paused.store(false, Ordering::Relaxed);
                if let Some(ref mut ev) = *state.latest_download_event.lock() {
                    ev.is_paused = false;
                    ev.phase = "downloading".into();
                }
                state.discord_rpc.bump();
                state.remote_control.notify_state_changed(true);
                (true, "İndirme devam ettiriliyor.".to_string())
            } else {
                (false, "Devam ettirilecek aktif bir indirme yok.".to_string())
            }
        }
        "cancel" => {
            if let Some((_, ref ctrl)) = *state.active_download_ctrl.lock() {
                ctrl.cancelled.store(true, Ordering::Relaxed);
                ctrl.paused.store(false, Ordering::Relaxed);
                state.storage.clear_pending_download();
                state.discord_rpc.bump();
                state.remote_control.notify_state_changed(true);
                (true, "İndirme iptal ediliyor.".to_string())
            } else {
                (false, "İptal edilecek aktif bir indirme yok.".to_string())
            }
        }
        "check_updates" => match crate::commands::perform_update_check(app, &state, false).await {
            Ok(updates) => {
                state.remote_control.notify_state_changed(true);
                if updates.is_empty() {
                    (true, "Tüm kurulu oyunlar güncel.".to_string())
                } else {
                    (true, format!("{} oyun için güncelleme bulundu.", updates.len()))
                }
            }
            Err(e) => (false, format!("Güncelleme kontrolü başarısız: {e}")),
        },
        "install_or_update" => {
            let app_name = cmd.app_name.unwrap_or_default();
            if app_name.trim().is_empty() {
                (false, "Oyun kimliği (app_name) eksik.".to_string())
            } else {
                match crate::commands::remote_start_install_or_update(
                    app,
                    &state,
                    app_name,
                    cmd.namespace,
                    cmd.catalog_item_id,
                    cmd.title,
                )
                .await
                {
                    Ok(msg) => {
                        state.remote_control.notify_state_changed(true);
                        (true, msg)
                    }
                    Err(e) => (false, e.to_string()),
                }
            }
        }
        other => (false, format!("Desteklenmeyen komut: {other}")),
    };

    let snap = build_pc_state_snapshot(app).await;
    RemoteCommandResult {
        req_id,
        ok,
        message,
        state: Some(snap),
    }
}

#[cfg(not(mobile))]
async fn run_lan_server_loop(
    app: AppHandle,
    host_config: Arc<Mutex<RemoteHostConfig>>,
    lan_running: Arc<AtomicBool>,
    actual_port: Arc<AtomicU16>,
    reload_notify: Arc<tokio::sync::Notify>,
) {
    use tokio::net::TcpListener;

    loop {
        let cfg = host_config.lock().clone();
        if !cfg.enabled {
            lan_running.store(false, Ordering::Relaxed);
            reload_notify.notified().await;
            continue;
        }

        let listener = match TcpListener::bind(("0.0.0.0", cfg.port)).await {
            Ok(l) => l,
            Err(_) => match TcpListener::bind(("0.0.0.0", 0)).await {
                Ok(l) => l,
                Err(_) => {
                    lan_running.store(false, Ordering::Relaxed);
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(10)) => continue,
                        _ = reload_notify.notified() => continue,
                    }
                }
            },
        };
        if let Ok(local) = listener.local_addr() {
            actual_port.store(local.port(), Ordering::Relaxed);
        }
        lan_running.store(true, Ordering::Relaxed);

        loop {
            tokio::select! {
                _ = reload_notify.notified() => {
                    break;
                }
                accepted = listener.accept() => {
                    let Ok((stream, _peer)) = accepted else {
                        break;
                    };
                    let app_c = app.clone();
                    let cfg_c = host_config.clone();
                    tokio::spawn(async move {
                        let _ = handle_lan_http_conn(stream, app_c, cfg_c).await;
                    });
                }
            }
        }
        lan_running.store(false, Ordering::Relaxed);
    }
}

#[cfg(not(mobile))]
async fn handle_lan_http_conn(
    mut stream: tokio::net::TcpStream,
    app: AppHandle,
    host_config: Arc<Mutex<RemoteHostConfig>>,
) -> std::io::Result<()> {
    use crate::commands::AppState;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let mut buf = vec![0u8; 32 * 1024];
    let mut total = 0usize;
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut header_end: Option<usize> = None;
    let mut content_len: usize = 0;

    while total < buf.len() {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            break;
        }
        let n = match tokio::time::timeout(rem, stream.read(&mut buf[total..])).await {
            Ok(Ok(0)) => break,
            Ok(Ok(n)) => n,
            _ => break,
        };
        total += n;
        if header_end.is_none() {
            if let Some(pos) = buf[..total].windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = Some(pos + 4);
                let hdr_str = String::from_utf8_lossy(&buf[..pos]);
                for line in hdr_str.lines() {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse::<usize>().unwrap_or(0).min(24 * 1024);
                        }
                    }
                }
            }
        }
        if let Some(he) = header_end {
            if total >= he + content_len {
                break;
            }
        }
    }

    let Some(he) = header_end else {
        return Ok(());
    };
    let hdr_str = String::from_utf8_lossy(&buf[..he]);
    let first_line = hdr_str.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    let body_slice = &buf[he..total.min(he + content_len)];

    let cfg = host_config.lock().clone();
    if !cfg.enabled {
        let resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes()).await;
        return Ok(());
    }
    let Ok(secret) = decode_secret(&cfg.secret_b64) else {
        return Ok(());
    };

    let (status_line, resp_body) = match (method, path) {
        ("GET", "/v1/state") => {
            let snap = build_pc_state_snapshot(&app).await;
            match encrypt_payload(&secret, &snap) {
                Ok(enc) => ("HTTP/1.1 200 OK", enc),
                Err(_) => ("HTTP/1.1 500 Internal Server Error", String::new()),
            }
        }
        ("POST", "/v1/cmd") => {
            let body_str = String::from_utf8_lossy(body_slice);
            match decrypt_payload::<RemoteCommand>(&secret, &body_str) {
                Ok(cmd) => {
                    let st = app.state::<AppState>();
                    let result = if let Err(e) = st.remote_control.accept_command_once(&cmd) {
                        RemoteCommandResult {
                            req_id: cmd.req_id,
                            ok: false,
                            message: e.to_string(),
                            state: None,
                        }
                    } else {
                        execute_remote_command(&app, cmd).await
                    };
                    match encrypt_payload(&secret, &result) {
                        Ok(enc) => ("HTTP/1.1 200 OK", enc),
                        Err(_) => ("HTTP/1.1 500 Internal Server Error", String::new()),
                    }
                }
                Err(_) => ("HTTP/1.1 403 Forbidden", "unauthorized".to_string()),
            }
        }
        ("POST", "/v1/sync-accounts") => {
            let body_str = String::from_utf8_lossy(body_slice);
            match decrypt_payload::<RemoteCommand>(&secret, &body_str) {
                Ok(cmd) if cmd.action == "sync_accounts" => {
                    let st = app.state::<AppState>();
                    if st.remote_control.accept_command_once(&cmd).is_err() {
                        ("HTTP/1.1 403 Forbidden", "rejected".to_string())
                    } else {
                        let bundle = build_account_sync_bundle(&app, cmd.req_id).await;
                        match encrypt_payload(&secret, &bundle) {
                            Ok(enc) => ("HTTP/1.1 200 OK", enc),
                            Err(_) => ("HTTP/1.1 500 Internal Server Error", String::new()),
                        }
                    }
                }
                _ => ("HTTP/1.1 403 Forbidden", "unauthorized".to_string()),
            }
        }
        _ => ("HTTP/1.1 404 Not Found", String::new()),
    };

    let resp = format!(
        "{status_line}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
        resp_body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    Ok(())
}

#[cfg(not(mobile))]
async fn publish_state_to_ntfy(
    http: &reqwest::Client,
    secret: &[u8; 32],
    state_topic: &str,
    snap: &RemotePcState,
) {
    let Ok(enc) = encrypt_payload(secret, snap) else {
        return;
    };
    let url = format!("{NTFY_BASE}/{state_topic}");
    let _ = http
        .post(&url)
        .header("X-Priority", "1")
        .header("X-Title", "nexus-state")
        .body(enc)
        .timeout(Duration::from_secs(8))
        .send()
        .await;
}

#[cfg(not(mobile))]
async fn run_ntfy_cmd_subscriber_loop(
    app: AppHandle,
    host_config: Arc<Mutex<RemoteHostConfig>>,
    relay_connected: Arc<AtomicBool>,
    reload_notify: Arc<tokio::sync::Notify>,
) {
    use crate::commands::AppState;
    use futures_util::StreamExt;

    let stream_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .user_agent("NexusLauncher-Remote/1.0")
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let mut backoff_secs = 2u64;

    loop {
        let cfg = host_config.lock().clone();
        if !cfg.enabled {
            relay_connected.store(false, Ordering::Relaxed);
            reload_notify.notified().await;
            continue;
        }
        let Ok(secret) = decode_secret(&cfg.secret_b64) else {
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };
        let (cmd_topic, state_topic) = derive_topics(&secret);
        let url = format!("{NTFY_BASE}/{cmd_topic}/json");

        let resp_res = tokio::select! {
            _ = reload_notify.notified() => {
                relay_connected.store(false, Ordering::Relaxed);
                continue;
            }
            r = stream_client.get(&url).send() => r,
        };

        let resp = match resp_res {
            Ok(r) if r.status().is_success() => {
                backoff_secs = 2;
                relay_connected.store(true, Ordering::Relaxed);
                r
            }
            _ => {
                relay_connected.store(false, Ordering::Relaxed);
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                    _ = reload_notify.notified() => {}
                }
                backoff_secs = (backoff_secs * 2).min(30);
                continue;
            }
        };

        let mut bytes_stream = resp.bytes_stream();
        let mut line_buf = String::new();

        loop {
            let next_chunk = tokio::select! {
                _ = reload_notify.notified() => None,
                c = bytes_stream.next() => c,
            };
            let Some(chunk_res) = next_chunk else {
                break;
            };
            let Ok(chunk) = chunk_res else {
                break;
            };
            let chunk_str = String::from_utf8_lossy(&chunk);
            line_buf.push_str(&chunk_str);

            while let Some(nl) = line_buf.find('\n') {
                let line: String = line_buf.drain(..=nl).collect();
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                    continue;
                };
                if val.get("event").and_then(|v| v.as_str()) != Some("message") {
                    continue;
                }
                let Some(msg) = val.get("message").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Ok(cmd) = decrypt_payload::<RemoteCommand>(&secret, msg) else {
                    continue;
                };
                let st = app.state::<AppState>();
                if st.remote_control.accept_command_once(&cmd).is_err() {
                    continue;
                }

                let app_exec = app.clone();
                let http_exec = st.http.clone();
                let st_topic = state_topic.clone();
                tokio::spawn(async move {
                    if cmd.action == "sync_accounts" {
                        let bundle = build_account_sync_bundle(&app_exec, cmd.req_id).await;
                        if let Ok(enc) = encrypt_payload(&secret, &bundle) {
                            let sync_topic = derive_account_sync_topic(&secret);
                            let _ = http_exec
                                .post(format!("{NTFY_BASE}/{sync_topic}"))
                                .header("X-Priority", "1")
                                .header("X-Title", "nexus-acct")
                                .body(enc)
                                .timeout(Duration::from_secs(8))
                                .send()
                                .await;
                        }
                        return;
                    }
                    let res = execute_remote_command(&app_exec, cmd).await;
                    if let Some(snap) = res.state {
                        publish_state_to_ntfy(&http_exec, &secret, &st_topic, &snap).await;
                    }
                });
            }
        }

        relay_connected.store(false, Ordering::Relaxed);
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            _ = reload_notify.notified() => {}
        }
    }
}

#[cfg(not(mobile))]
async fn run_ntfy_state_publisher_loop(
    app: AppHandle,
    host_config: Arc<Mutex<RemoteHostConfig>>,
    state_notify: Arc<tokio::sync::Notify>,
    urgent_publish: Arc<AtomicBool>,
    reload_notify: Arc<tokio::sync::Notify>,
) {
    use crate::commands::AppState;

    // Slight startup delay so library & installed DB settle before first broadcast
    tokio::time::sleep(Duration::from_secs(3)).await;
    let mut last_pub = Instant::now() - Duration::from_secs(60);

    loop {
        let cfg = host_config.lock().clone();
        if !cfg.enabled {
            reload_notify.notified().await;
            continue;
        }
        let Ok(secret) = decode_secret(&cfg.secret_b64) else {
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };
        let (_, state_topic) = derive_topics(&secret);

        // Publish immediately on initial wake / heartbeat / urgent event, throttled to 2.5s during rapid download ticks
        let urgent = urgent_publish.swap(false, Ordering::Relaxed);
        let elapsed = last_pub.elapsed();
        if !urgent && elapsed < Duration::from_millis(2500) {
            tokio::time::sleep(Duration::from_millis(2500) - elapsed).await;
        }

        let snap = build_pc_state_snapshot(&app).await;
        let http = app.state::<AppState>().http.clone();
        publish_state_to_ntfy(&http, &secret, &state_topic, &snap).await;
        last_pub = Instant::now();

        let is_active_dl = snap.active_download.as_ref().is_some_and(|d| {
            matches!(
                d.phase.as_str(),
                "analyzing" | "staging" | "downloading" | "verifying" | "cleaning"
            )
        });
        let next_heartbeat = if is_active_dl {
            Duration::from_secs(4)
        } else {
            Duration::from_secs(180)
        };

        tokio::select! {
            _ = state_notify.notified() => {}
            _ = reload_notify.notified() => {
                urgent_publish.store(true, Ordering::Relaxed);
            }
            _ = tokio::time::sleep(next_heartbeat) => {}
        }
    }
}

// ── Mobile / Remote Client Functions (Hybrid LAN → ntfy.sh Relay) ────────────

async fn fetch_state_over_lan(
    http: &reqwest::Client,
    lan_addr: &str,
    secret: &[u8; 32],
) -> Option<RemotePcState> {
    if lan_addr.trim().is_empty() {
        return None;
    }
    let url = format!("http://{}/v1/state", lan_addr.trim());
    let resp = http
        .get(&url)
        .timeout(Duration::from_millis(900))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.text().await.ok()?;
    decrypt_payload::<RemotePcState>(secret, &body).ok()
}

async fn poll_latest_ntfy_state(
    http: &reqwest::Client,
    state_topic: &str,
    secret: &[u8; 32],
    since: &str,
) -> Option<RemotePcState> {
    let url = format!("{NTFY_BASE}/{state_topic}/json?poll=1&since={since}");
    let resp = http
        .get(&url)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = resp.text().await.ok()?;
    let mut latest: Option<RemotePcState> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        if val.get("event").and_then(|v| v.as_str()) != Some("message") {
            continue;
        }
        let Some(msg) = val.get("message").and_then(|v| v.as_str()) else {
            continue;
        };
        if let Ok(st) = decrypt_payload::<RemotePcState>(secret, msg) {
            if latest
                .as_ref()
                .is_none_or(|cur| st.updated_at_ms >= cur.updated_at_ms)
            {
                latest = Some(st);
            }
        }
    }
    latest
}

async fn post_cmd_to_ntfy(
    http: &reqwest::Client,
    cmd_topic: &str,
    secret: &[u8; 32],
    cmd: &RemoteCommand,
) -> Result<()> {
    let enc = encrypt_payload(secret, cmd)?;
    let url = format!("{NTFY_BASE}/{cmd_topic}");
    let resp = http
        .post(&url)
        .header("X-Priority", "1")
        .header("X-Title", "nexus-cmd")
        .body(enc)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| LauncherError::Remote(format!("İnternet rölesine bağlanılamadı: {e}")))?;
    if !resp.status().is_success() {
        return Err(LauncherError::Remote(format!(
            "İnternet rölesi hatası (HTTP {})",
            resp.status().as_u16()
        )));
    }
    Ok(())
}

pub async fn fetch_paired_pc_state(
    http: &reqwest::Client,
    mgr: &RemoteControlManager,
    force_sync: bool,
) -> RemotePcStateResponse {
    let Some(paired) = mgr.get_paired_pc() else {
        return RemotePcStateResponse {
            paired: false,
            paired_pc: None,
            online: false,
            transport: "offline".into(),
            state: None,
            error: None,
        };
    };

    let summary = RemotePairedPcSummary {
        pc_name: paired.pc_name.clone(),
        lan_addr: paired.lan_addr.clone(),
        paired_at: paired.paired_at.clone(),
    };

    let Ok(secret) = decode_secret(&paired.secret_b64) else {
        return RemotePcStateResponse {
            paired: true,
            paired_pc: Some(summary),
            online: false,
            transport: "offline".into(),
            state: None,
            error: Some("Kayıtlı PC eşleşme anahtarı geçersiz.".into()),
        };
    };

    // 1) Try ultra-fast LAN first (900ms budget)
    if let Some(st) = fetch_state_over_lan(http, &paired.lan_addr, &secret).await {
        mgr.cache_remote_state(st.clone());
        return RemotePcStateResponse {
            paired: true,
            paired_pc: Some(summary),
            online: true,
            transport: "lan".into(),
            state: Some(st),
            error: None,
        };
    }

    // 2) Seamless Internet Relay (ntfy.sh) fallback
    let (cmd_topic, state_topic) = derive_topics(&secret);
    let now_ms = Utc::now().timestamp_millis();

    let mut latest = poll_latest_ntfy_state(http, &state_topic, &secret, "15m").await;
    let needs_ping = force_sync
        || latest
            .as_ref()
            .is_none_or(|st| (now_ms - st.updated_at_ms) > 25_000);

    if needs_ping {
        let ping_cmd = RemoteCommand {
            req_id: uuid::Uuid::new_v4().to_string(),
            ts_ms: now_ms,
            action: "sync".into(),
            app_name: None,
            namespace: None,
            catalog_item_id: None,
            title: None,
        };
        if post_cmd_to_ntfy(http, &cmd_topic, &secret, &ping_cmd)
            .await
            .is_ok()
        {
            for _ in 0..4 {
                tokio::time::sleep(Duration::from_millis(700)).await;
                if let Some(fresh) = poll_latest_ntfy_state(http, &state_topic, &secret, "2m").await
                {
                    if fresh.updated_at_ms >= now_ms - 5_000 {
                        latest = Some(fresh);
                        break;
                    }
                    if latest
                        .as_ref()
                        .is_none_or(|cur| fresh.updated_at_ms > cur.updated_at_ms)
                    {
                        latest = Some(fresh);
                    }
                }
            }
        }
    }

    if let Some(st) = latest {
        mgr.cache_remote_state(st.clone());
        let fresh_online = (Utc::now().timestamp_millis() - st.updated_at_ms) < 5 * 60 * 1000;
        return RemotePcStateResponse {
            paired: true,
            paired_pc: Some(summary),
            online: fresh_online,
            transport: if fresh_online {
                "relay".into()
            } else {
                "offline".into()
            },
            state: Some(st),
            error: if fresh_online {
                None
            } else {
                Some("PC şu anda çevrimdışı görünüyor (Nexus Launcher açık olmalı).".into())
            },
        };
    }

    RemotePcStateResponse {
        paired: true,
        paired_pc: Some(summary),
        online: false,
        transport: "offline".into(),
        state: mgr.cached_remote_state(),
        error: Some("PC'ye ulaşılamadı. Bilgisayarda Nexus Launcher'ın açık olduğundan emin olun.".into()),
    }
}

pub async fn send_paired_pc_command(
    http: &reqwest::Client,
    mgr: &RemoteControlManager,
    action: String,
    app_name: Option<String>,
    namespace: Option<String>,
    catalog_item_id: Option<String>,
    title: Option<String>,
) -> Result<RemoteCommandResult> {
    let paired = mgr.get_paired_pc().ok_or_else(|| {
        LauncherError::Remote("Önce Ayarlar veya Kütüphane üzerinden bir PC eşleştirin.".into())
    })?;
    let secret = decode_secret(&paired.secret_b64)?;

    let cmd = RemoteCommand {
        req_id: uuid::Uuid::new_v4().to_string(),
        ts_ms: Utc::now().timestamp_millis(),
        action: action.clone(),
        app_name,
        namespace,
        catalog_item_id,
        title,
    };

    // 1) Try direct LAN first
    if !paired.lan_addr.trim().is_empty() {
        let url = format!("http://{}/v1/cmd", paired.lan_addr.trim());
        if let Ok(enc) = encrypt_payload(&secret, &cmd) {
            let timeout = if matches!(action.as_str(), "install_or_update" | "check_updates") {
                Duration::from_secs(12)
            } else {
                Duration::from_millis(1800)
            };
            if let Ok(resp) = http.post(&url).body(enc).timeout(timeout).send().await {
                if resp.status().is_success() {
                    if let Ok(body) = resp.text().await {
                        if let Ok(res) = decrypt_payload::<RemoteCommandResult>(&secret, &body) {
                            if let Some(ref st) = res.state {
                                mgr.cache_remote_state(st.clone());
                            }
                            return Ok(res);
                        }
                    }
                }
            }
        }
    }

    // 2) Internet Relay (ntfy.sh) fallback
    let (cmd_topic, state_topic) = derive_topics(&secret);
    let sent_ms = Utc::now().timestamp_millis();
    post_cmd_to_ntfy(http, &cmd_topic, &secret, &cmd).await?;

    // Wait briefly for PC to acknowledge & broadcast updated state
    let mut updated_state: Option<RemotePcState> = None;
    let max_polls = if matches!(action.as_str(), "install_or_update" | "check_updates") {
        8
    } else {
        4
    };
    for _ in 0..max_polls {
        tokio::time::sleep(Duration::from_millis(850)).await;
        if let Some(st) = poll_latest_ntfy_state(http, &state_topic, &secret, "2m").await {
            if st.updated_at_ms >= sent_ms - 1000 {
                mgr.cache_remote_state(st.clone());
                updated_state = Some(st);
                break;
            }
        }
    }

    let ok_msg = match action.as_str() {
        "install_or_update" => "İndirme / güncelleme komutu PC'ye iletildi.".to_string(),
        "pause" => "Duraklatma komutu PC'ye iletildi.".to_string(),
        "resume" => "Devam etme komutu PC'ye iletildi.".to_string(),
        "cancel" => "İptal komutu PC'ye iletildi.".to_string(),
        "check_updates" => "Güncelleme taraması PC'ye iletildi.".to_string(),
        _ => "Komut PC'ye iletildi.".to_string(),
    };

    Ok(RemoteCommandResult {
        req_id: cmd.req_id,
        ok: true,
        message: ok_msg,
        state: updated_state,
    })
}

pub async fn fetch_accounts_from_paired_pc(
    http: &reqwest::Client,
    mgr: &RemoteControlManager,
) -> Result<RemoteAccountSyncBundle> {
    let paired = mgr.get_paired_pc().ok_or_else(|| {
        LauncherError::Remote("Önce Ayarlar üzerinden PC'ni QR ile eşleştir.".into())
    })?;
    let secret = decode_secret(&paired.secret_b64)?;
    let req_id = uuid::Uuid::new_v4().to_string();
    let cmd = RemoteCommand {
        req_id: req_id.clone(),
        ts_ms: Utc::now().timestamp_millis(),
        action: "sync_accounts".into(),
        app_name: None,
        namespace: None,
        catalog_item_id: None,
        title: None,
    };

    // 1) Try direct LAN first (fastest & never leaves local Wi-Fi)
    if !paired.lan_addr.trim().is_empty() {
        let url = format!("http://{}/v1/sync-accounts", paired.lan_addr.trim());
        if let Ok(enc) = encrypt_payload(&secret, &cmd) {
            if let Ok(resp) = http
                .post(&url)
                .body(enc)
                .timeout(Duration::from_secs(4))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(body) = resp.text().await {
                        if let Ok(bundle) = decrypt_payload::<RemoteAccountSyncBundle>(&secret, &body) {
                            return Ok(bundle);
                        }
                    }
                }
            }
        }
    }

    // 2) Encrypted Internet Relay fallback (ntfy.sh)
    let (cmd_topic, _) = derive_topics(&secret);
    let sync_topic = derive_account_sync_topic(&secret);
    post_cmd_to_ntfy(http, &cmd_topic, &secret, &cmd).await?;

    for _ in 0..8 {
        tokio::time::sleep(Duration::from_millis(850)).await;
        let url = format!("{NTFY_BASE}/{sync_topic}/json?poll=1&since=90s");
        let Ok(resp) = http.get(&url).timeout(Duration::from_secs(5)).send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(text) = resp.text().await else {
            continue;
        };
        for line in text.lines().rev() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue;
            };
            if val.get("event").and_then(|v| v.as_str()) != Some("message") {
                continue;
            }
            let Some(msg) = val.get("message").and_then(|v| v.as_str()) else {
                continue;
            };
            if let Ok(bundle) = decrypt_payload::<RemoteAccountSyncBundle>(&secret, msg) {
                if bundle.req_id == req_id {
                    return Ok(bundle);
                }
            }
        }
    }

    Err(LauncherError::Remote(
        "PC'den hesap paketi alınamadı. PC'de güncel Nexus Launcher v1.0.76 açık olmalı.".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_encrypt_decrypt_and_tamper_check() {
        let secret_b64 = generate_secret_b64();
        let secret = decode_secret(&secret_b64).unwrap();
        let cmd = RemoteCommand {
            req_id: "req-1".into(),
            ts_ms: 1798800000000,
            action: "install_or_update".into(),
            app_name: Some("Fortnite".into()),
            namespace: Some("fn".into()),
            catalog_item_id: Some("cat".into()),
            title: Some("Fortnite".into()),
        };
        let enc = encrypt_payload(&secret, &cmd).unwrap();
        assert!(enc.starts_with("v1."));
        let dec: RemoteCommand = decrypt_payload(&secret, &enc).unwrap();
        assert_eq!(dec.app_name.as_deref(), Some("Fortnite"));

        // Different key must fail authentication
        let other = decode_secret(&generate_secret_b64()).unwrap();
        assert!(decrypt_payload::<RemoteCommand>(&other, &enc).is_err());
    }

    #[test]
    fn pairing_uri_roundtrip_and_topics() {
        let secret_b64 = generate_secret_b64();
        let uri = build_pairing_uri("UMUT-PC", "192.168.1.44:47831", &secret_b64);
        let parsed = parse_pairing_uri(&uri).unwrap();
        assert_eq!(parsed.pc_name, "UMUT-PC");
        assert_eq!(parsed.lan_addr, "192.168.1.44:47831");
        assert_eq!(parsed.secret_b64, secret_b64);

        let secret = decode_secret(&secret_b64).unwrap();
        let (c, s) = derive_topics(&secret);
        assert!(c.starts_with("nlr-c-"));
        assert!(s.starts_with("nlr-s-"));
        assert_ne!(c, s);
    }
}
