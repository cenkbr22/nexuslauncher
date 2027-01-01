use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::error::{LauncherError, Result};

/// Stored Epic account with persistent Device Auth credentials and cached tokens.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredAccount {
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
    // Cached iOS / eg1 tokens
    #[serde(default)]
    pub access_token: Option<String>,
    #[serde(default)]
    pub access_token_expires_at: Option<String>,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub refresh_token_expires_at: Option<String>,
    // Cached launcher token
    #[serde(default)]
    pub launcher_access_token: Option<String>,
    #[serde(default)]
    pub launcher_access_token_expires_at: Option<String>,
    #[serde(default)]
    pub session_valid: bool,
}

/// Public-safe view of a stored account sent to the React UI (no raw device secret exposed by default).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountSummary {
    pub account_id: String,
    pub display_name: String,
    pub device_id: String,
    pub added_at: String,
    pub avatar_url: Option<String>,
    pub skin_featured_url: Option<String>,
    pub skin_name: Option<String>,
    pub skin_id: Option<String>,
    pub rarity_color: Option<String>,
    pub country: Option<String>,
    pub email_masked: Option<String>,
    pub session_valid: bool,
    pub is_active: bool,
}

impl StoredAccount {
    pub fn to_summary(&self, is_active: bool) -> AccountSummary {
        AccountSummary {
            account_id: self.account_id.clone(),
            display_name: self.display_name.clone(),
            device_id: self.device_id.clone(),
            added_at: self.added_at.clone(),
            avatar_url: self.avatar_url.clone(),
            skin_featured_url: self.skin_featured_url.clone(),
            skin_name: self.skin_name.clone(),
            skin_id: self.skin_id.clone(),
            rarity_color: self.rarity_color.clone(),
            country: self.country.clone(),
            email_masked: self.email_masked.clone(),
            session_valid: self.session_valid,
            is_active,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AccountVaultData {
    pub active_account_id: Option<String>,
    pub accounts: HashMap<String, StoredAccount>,
    /// Preserves insertion / user display order
    #[serde(default)]
    pub order: Vec<String>,
}

/// Locally installed game record tracked by Nexus Launcher.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledGame {
    pub app_name: String,
    pub catalog_item_id: String,
    pub namespace: String,
    pub title: String,
    pub install_location: String,
    pub build_version: String,
    pub launch_executable: String,
    #[serde(default)]
    pub launch_command: String,
    #[serde(default)]
    pub install_tags: Vec<String>,
    #[serde(default)]
    pub install_size: u64,
    #[serde(default)]
    pub manifest_path: Option<String>,
    #[serde(default)]
    pub custom_launch_args: String,
    #[serde(default)]
    pub imported_from_egl: bool,
    /// Whether Epic's catalog marks this title with `OwnershipToken == "true"` (required for
    /// Denuvo / Epic Ownership Verification Token `-epicovt=<path>`). `None` = probed lazily on launch.
    #[serde(default)]
    pub requires_ot: Option<bool>,
    /// Third-party companion launcher required (`"ubisoft"`, `"ea"`, `"rockstar"`), if any.
    #[serde(default)]
    pub third_party_provider: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct InstalledGamesDb {
    pub games: HashMap<String, InstalledGame>,
}

/// Persisted active download/update record so closing the launcher, crashing, or rebooting
/// automatically resumes right where it left off without losing progress.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingDownloadState {
    pub app_name: String,
    pub catalog_item_id: String,
    pub namespace: String,
    pub title: String,
    pub install_dir: String,
    pub selected_tags: Vec<String>,
    #[serde(default)]
    pub original_total_download_bytes: u64,
    #[serde(default)]
    pub original_total_write_bytes: u64,
    #[serde(default)]
    pub original_total_files: usize,
    #[serde(default)]
    pub create_desktop_shortcut: bool,
}

fn default_true() -> bool {
    true
}

fn default_ui_theme() -> String {
    "cinematic".to_string()
}

fn default_rank_mode() -> String {
    "highest".to_string()
}

fn default_rpc_image_mode() -> String {
    "equipped_skin".to_string()
}

fn default_rpc_language() -> String {
    "tr".to_string()
}

fn default_free_game_claim_mode() -> String {
    "popup".to_string()
}

fn default_epic_presence_custom_text() -> String {
    "Nexus Launcher".to_string()
}

/// Full user-customizable configuration for Discord Rich Presence.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscordRpcConfig {
    /// Master switch for Discord Rich Presence.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Keep Discord status active while minimized in the System Tray (when idle).
    #[serde(default = "default_true")]
    pub show_when_in_tray: bool,
    /// Show currently playing game (e.g. "Fortnite oynuyor").
    #[serde(default = "default_true")]
    pub show_playing_game: bool,
    /// Show live download / update progress (% and MB/s).
    #[serde(default = "default_true")]
    pub show_downloads: bool,
    /// Show elapsed session / game timer.
    #[serde(default = "default_true")]
    pub show_elapsed_time: bool,
    /// Show active Epic Games account display name.
    #[serde(default = "default_true")]
    pub show_account_name: bool,
    /// Show active Fortnite account's season level (`Seviye 142`).
    #[serde(default = "default_true")]
    pub show_fn_level: bool,
    /// Show active Fortnite account's Ranked division (`Elmas III (%64)` / `Unreal`).
    #[serde(default = "default_true")]
    pub show_fn_rank: bool,
    /// Ranked playlist selector: `"highest"`, `"ranked-br"`, `"ranked-zb"`, `"reload"`, `"og"`, `"ballistic"`, `"racing"`.
    #[serde(default = "default_rank_mode")]
    pub rank_mode: String,
    /// Show Fortnite Victory Crown wins (`👑 18 Taç`).
    #[serde(default = "default_true")]
    pub show_crown_wins: bool,
    /// Show active Fortnite account V-Bucks balance (off by default for privacy).
    #[serde(default)]
    pub show_vbucks: bool,
    /// Discord Rich Presence display language: `"tr"` (Turkish) or `"en"` (English).
    #[serde(default = "default_rpc_language")]
    pub language: String,
    /// Main image style: `"auto"` (game cover when playing/downloading, NL logo when idle),
    /// `"equipped_skin"` (active Fortnite skin icon), or `"nexus_logo"` (always NL logo).
    #[serde(default = "default_rpc_image_mode")]
    pub image_mode: String,
    /// Show active Fortnite account's equipped skin as a small corner badge when a large image is set.
    #[serde(default = "default_true")]
    pub show_skin_badge: bool,
    /// Optional custom status line (replaces default idle header when non-empty).
    #[serde(default)]
    pub custom_status: String,
    /// Optional clickable button label on the Discord profile card.
    #[serde(default)]
    pub button_label: String,
    /// Optional clickable button URL (`https://...`).
    #[serde(default)]
    pub button_url: String,
}

impl Default for DiscordRpcConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            show_when_in_tray: true,
            show_playing_game: true,
            show_downloads: true,
            show_elapsed_time: true,
            show_account_name: true,
            show_fn_level: true,
            show_fn_rank: true,
            rank_mode: default_rank_mode(),
            show_crown_wins: true,
            show_vbucks: false,
            language: default_rpc_language(),
            image_mode: default_rpc_image_mode(),
            show_skin_badge: true,
            custom_status: String::new(),
            button_label: String::new(),
            button_url: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LauncherSettings {
    pub default_install_dir: String,
    pub max_download_workers: usize,
    pub speed_limit_mbps: u32, // 0 = unlimited
    pub sync_egl_installed_dat: bool,
    /// Automatically download delta updates for ALL installed games (Fortnite, GTA V, etc.)
    /// as soon as a new build is published on Epic CDN. Enabled by default.
    #[serde(default = "default_true")]
    pub auto_update_all_games: bool,
    #[serde(default = "default_true")]
    pub auto_update_fortnite: bool,
    pub default_fortnite_args: String,
    pub custom_fortnite_path: Option<String>,
    pub minimize_on_launch: bool,
    #[serde(default)]
    pub discord_user_id: Option<String>,
    #[serde(default)]
    pub supporter_webhook_url: Option<String>,
    /// UI layout mode: `"classic"` (default) or `"cinematic"` (Concept C full-bleed dock).
    #[serde(default = "default_ui_theme")]
    pub ui_theme: String,
    /// Hide Nexus Launcher into the Windows System Tray when clicking the close button.
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    /// Automatically start Nexus Launcher minimized in the System Tray with Windows.
    #[serde(default = "default_true")]
    pub start_with_windows: bool,
    /// One-time migration flag ensuring existing installs adopt the default-on autostart once,
    /// while respecting any subsequent user choice to disable it in Settings.
    #[serde(default)]
    pub autostart_default_applied: bool,
    /// Broadcast live activity via Discord Rich Presence (legacy mirror kept in sync with `discord_rpc.enabled`).
    #[serde(default = "default_true")]
    pub discord_rpc_enabled: bool,
    /// Granular Discord Rich Presence customization settings.
    #[serde(default)]
    pub discord_rpc: DiscordRpcConfig,
    /// Last launched Nexus Launcher SemVer, used to refresh Windows Desktop/Taskbar icon cache on upgrade.
    #[serde(default)]
    pub last_seen_version: Option<String>,
    /// Optional custom `latest.json` update manifest URL override (defaults to built-in feed URL).
    #[serde(default)]
    pub update_manifest_url: Option<String>,
    /// Opt-in EGLv2 loopback Install API bridge (`-eglv2 -eglv2apipath=...`).
    /// Disabled by default so Fortnite mounts all `.pak` files directly from disk without
    /// depending on loopback HTTP / InstallBundleSourceLauncher (prevents `CDO Constructor`
    /// missing-asset crashes on EGL v1 / IPv6 / firewall-restricted PCs).
    #[serde(default)]
    pub enable_eglv2_install_api: bool,
    /// Show a native Windows 10/11 Toast notification with item image when a Twitch Drop is claimed.
    #[serde(default = "default_true")]
    pub twitch_drop_windows_notifications: bool,
    /// Only trigger the Windows Toast when Nexus Launcher is hidden in System Tray, minimized, or unfocused.
    #[serde(default = "default_true")]
    pub twitch_drop_notify_only_in_background: bool,
    /// How Epic free game checkout opens: `"popup"` (in-app mini window, default) or `"browser"`.
    #[serde(default = "default_free_game_claim_mode")]
    pub free_game_claim_mode: String,
    /// Show Windows / Android notifications and flash taskbar when a new Epic Social DM arrives.
    #[serde(default = "default_true")]
    pub social_dm_notifications: bool,
    /// Show a custom status text (e.g., "Nexus Launcher") on the launcher's Epic `_` presence while idle.
    /// Off by default so the account shows clean `Çevrimiçi` / `Uzakta` status.
    #[serde(default)]
    pub epic_presence_custom_enabled: bool,
    /// Custom status text shown to Epic friends when online in Nexus Launcher (overridden automatically when in-game).
    #[serde(default = "default_epic_presence_custom_text")]
    pub epic_presence_custom_text: String,
}

/// Per-game user preferences & playtime statistics stored independently of EGL/installed manifests
/// so settings survive reinstalls and work seamlessly for EGL-detected games like GTA V Enhanced.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GamePrefEntry {
    #[serde(default)]
    pub preferred_account_id: Option<String>,
    #[serde(default)]
    pub custom_launch_args: Option<String>,
    #[serde(default)]
    pub total_playtime_secs: u64,
    #[serde(default)]
    pub last_played_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GamePrefsDb {
    /// Keyed by lowercase `app_name`.
    #[serde(default)]
    pub games: HashMap<String, GamePrefEntry>,
}

/// Saved Fortnite Item Shop wishlist entry watched for live shop appearances.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WishlistItem {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub item_type: String,
    #[serde(default)]
    pub rarity_label: String,
    #[serde(default)]
    pub rarity_color: String,
    #[serde(default)]
    pub image_url: Option<String>,
    #[serde(default)]
    pub added_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WishlistDb {
    #[serde(default)]
    pub items: Vec<WishlistItem>,
}

/// Persistent local record of shop purchases & gifts (especially SAC "ufukhan" supports).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupporterTransaction {
    pub purchase_id: String,
    /// `"gift"` | `"purchase"`
    pub kind: String,
    pub sender_account_id: String,
    pub sender_display_name: String,
    pub receiver_account_id: Option<String>,
    pub receiver_display_name: Option<String>,
    pub offer_id: String,
    pub item_name: String,
    pub item_image: Option<String>,
    pub total_mtx_paid: i64,
    pub sac_code: Option<String>,
    pub supported_ufukhan: bool,
    pub discord_user_id: Option<String>,
    pub refunded: bool,
    pub synced_remote: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SupporterDb {
    pub transactions: Vec<SupporterTransaction>,
}

pub const DEFAULT_SUPPORTER_API_URL: &str = "https://bot.withsay.com/api/launcher/log-support";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupporterHistorySummary {
    pub total_ufukhan_vbucks: i64,
    pub total_gifts_sent: usize,
    pub total_ufukhan_count: usize,
    pub discord_user_id: Option<String>,
    pub transactions: Vec<SupporterTransaction>,
}

/// Tests whether the current process can create files inside `target` (or its closest
/// existing ancestor directory if `target` does not exist yet).
pub fn can_write_to_dir(target: &Path) -> bool {
    let mut probe_dir = target.to_path_buf();
    while !probe_dir.exists() {
        if !probe_dir.pop() {
            return false;
        }
    }
    if !probe_dir.is_dir() {
        return false;
    }
    let probe_file = probe_dir.join(format!(".nexus_write_probe_{}", std::process::id()));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_file)
    {
        Ok(f) => {
            drop(f);
            let _ = fs::remove_file(&probe_file);
            true
        }
        Err(_) => false,
    }
}

/// Returns a guaranteed user-writable default games folder on Windows so non-admin
/// launches never fail with `Access is denied` inside UAC-protected `C:\Program Files`.
pub fn preferred_default_install_dir() -> String {
    let egl_pf = PathBuf::from(r"C:\Program Files\Epic Games");
    if egl_pf.is_dir() && can_write_to_dir(&egl_pf) {
        return egl_pf.to_string_lossy().to_string();
    }
    if let Some(home) = dirs::home_dir() {
        let user_games = home.join("Epic Games");
        if can_write_to_dir(&user_games) {
            return user_games.to_string_lossy().to_string();
        }
    }
    r"C:\Games".to_string()
}

impl Default for LauncherSettings {
    fn default() -> Self {
        Self {
            default_install_dir: preferred_default_install_dir(),
            max_download_workers: 16,
            speed_limit_mbps: 0,
            sync_egl_installed_dat: true,
            auto_update_all_games: true,
            auto_update_fortnite: true,
            default_fortnite_args: String::new(),
            custom_fortnite_path: None,
            minimize_on_launch: false,
            discord_user_id: None,
            supporter_webhook_url: Some(DEFAULT_SUPPORTER_API_URL.to_string()),
            ui_theme: default_ui_theme(),
            close_to_tray: true,
            start_with_windows: true,
            autostart_default_applied: true,
            discord_rpc_enabled: true,
            discord_rpc: DiscordRpcConfig::default(),
            last_seen_version: None,
            update_manifest_url: None,
            enable_eglv2_install_api: false,
            twitch_drop_windows_notifications: true,
            twitch_drop_notify_only_in_background: true,
            social_dm_notifications: true,
            free_game_claim_mode: default_free_game_claim_mode(),
            epic_presence_custom_enabled: false,
            epic_presence_custom_text: default_epic_presence_custom_text(),
        }
    }
}

/// Encrypted envelope stored on disk.
#[derive(Debug, Serialize, Deserialize)]
struct EncryptedEnvelope {
    version: u32,
    encryption: String,
    payload_b64: String,
}

/// Manages local encrypted storage for accounts, settings, installs, and manifests.
#[derive(Debug, Clone)]
pub struct StorageManager {
    pub base_dir: PathBuf,
    pub manifests_dir: PathBuf,
}

impl StorageManager {
    pub fn new() -> Result<Self> {
        let base_dir = dirs::data_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("NexusLauncher");
        let manifests_dir = base_dir.join("manifests");
        fs::create_dir_all(&base_dir)?;
        fs::create_dir_all(&manifests_dir)?;
        Ok(Self {
            base_dir,
            manifests_dir,
        })
    }

    pub fn with_dir(base_dir: PathBuf) -> Result<Self> {
        let manifests_dir = base_dir.join("manifests");
        fs::create_dir_all(&base_dir)?;
        fs::create_dir_all(&manifests_dir)?;
        Ok(Self {
            base_dir,
            manifests_dir,
        })
    }

    fn vault_path(&self) -> PathBuf {
        self.base_dir.join("accounts.vault")
    }

    fn settings_path(&self) -> PathBuf {
        self.base_dir.join("settings.json")
    }

    fn installed_path(&self) -> PathBuf {
        self.base_dir.join("installed.json")
    }

    fn pending_download_path(&self) -> PathBuf {
        self.base_dir.join("pending_download.json")
    }

    fn supporter_db_path(&self) -> PathBuf {
        self.base_dir.join("supporter_db.json")
    }

    fn game_prefs_path(&self) -> PathBuf {
        self.base_dir.join("game_prefs.json")
    }

    fn wishlist_path(&self) -> PathBuf {
        self.base_dir.join("wishlist.json")
    }

    pub fn manifest_cache_path(&self, app_name: &str) -> PathBuf {
        let safe: String = app_name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        self.manifests_dir.join(format!("{}.manifest", safe))
    }

    pub fn load_vault(&self) -> Result<AccountVaultData> {
        let path = self.vault_path();
        if !path.exists() {
            return Ok(AccountVaultData::default());
        }
        let raw = fs::read_to_string(&path)?;
        let env: EncryptedEnvelope = serde_json::from_str(&raw)?;
        let cipher = BASE64
            .decode(env.payload_b64.as_bytes())
            .map_err(|e| LauncherError::Crypto(format!("Base64 çözülemedi: {e}")))?;
        let plaintext = match env.encryption.as_str() {
            "dpapi" => dpapi_decrypt(&cipher)?,
            "plain" => cipher,
            other => {
                return Err(LauncherError::Crypto(format!(
                    "Desteklenmeyen şifreleme türü: {other}"
                )))
            }
        };
        let mut vault: AccountVaultData = serde_json::from_slice(&plaintext)?;
        // Ensure order vector stays consistent with map keys
        vault.order.retain(|id| vault.accounts.contains_key(id));
        for id in vault.accounts.keys() {
            if !vault.order.contains(id) {
                vault.order.push(id.clone());
            }
        }
        if let Some(ref active) = vault.active_account_id {
            if !vault.accounts.contains_key(active) {
                vault.active_account_id = vault.order.first().cloned();
            }
        } else {
            vault.active_account_id = vault.order.first().cloned();
        }
        Ok(vault)
    }

    pub fn save_vault(&self, vault: &AccountVaultData) -> Result<()> {
        let plaintext = serde_json::to_vec(vault)?;
        let (encryption, cipher) = match dpapi_encrypt(&plaintext) {
            Ok(enc) => ("dpapi".to_string(), enc),
            Err(_) => ("plain".to_string(), plaintext),
        };
        let env = EncryptedEnvelope {
            version: 1,
            encryption,
            payload_b64: BASE64.encode(&cipher),
        };
        let serialized = serde_json::to_string_pretty(&env)?;
        atomic_write(&self.vault_path(), serialized.as_bytes())
    }

    pub fn load_settings(&self) -> Result<LauncherSettings> {
        let path = self.settings_path();
        if !path.exists() {
            return Ok(LauncherSettings::default());
        }
        let raw = fs::read_to_string(&path)?;
        let mut settings: LauncherSettings = serde_json::from_str(&raw).unwrap_or_default();
        let mut needs_save = false;
        if !settings.autostart_default_applied {
            settings.start_with_windows = true;
            settings.autostart_default_applied = true;
            needs_save = true;
        }
        if settings
            .default_install_dir
            .trim()
            .eq_ignore_ascii_case(r"C:\Program Files\Epic Games")
            && !can_write_to_dir(Path::new(&settings.default_install_dir))
        {
            settings.default_install_dir = preferred_default_install_dir();
            needs_save = true;
        }
        if settings
            .supporter_webhook_url
            .as_deref()
            .map(|s| s.trim().is_empty())
            .unwrap_or(true)
        {
            settings.supporter_webhook_url = Some(DEFAULT_SUPPORTER_API_URL.to_string());
            needs_save = true;
        }
        if !raw.contains("\"discord_rpc\"") {
            settings.discord_rpc.enabled = settings.discord_rpc_enabled;
        } else {
            settings.discord_rpc_enabled = settings.discord_rpc.enabled;
        }
        if needs_save {
            let _ = self.save_settings(&settings);
        }
        Ok(settings)
    }

    pub fn save_settings(&self, settings: &LauncherSettings) -> Result<()> {
        let serialized = serde_json::to_string_pretty(settings)?;
        atomic_write(&self.settings_path(), serialized.as_bytes())
    }

    pub fn load_installed(&self) -> Result<InstalledGamesDb> {
        let path = self.installed_path();
        if !path.exists() {
            return Ok(InstalledGamesDb::default());
        }
        let raw = fs::read_to_string(&path)?;
        Ok(serde_json::from_str(&raw).unwrap_or_default())
    }

    pub fn save_installed(&self, db: &InstalledGamesDb) -> Result<()> {
        let serialized = serde_json::to_string_pretty(db)?;
        atomic_write(&self.installed_path(), serialized.as_bytes())
    }

    pub fn load_pending_download(&self) -> Option<PendingDownloadState> {
        let path = self.pending_download_path();
        if !path.exists() {
            return None;
        }
        let raw = fs::read_to_string(&path).ok()?;
        serde_json::from_str(&raw).ok()
    }

    pub fn save_pending_download(&self, state: &PendingDownloadState) -> Result<()> {
        let serialized = serde_json::to_string_pretty(state)?;
        atomic_write(&self.pending_download_path(), serialized.as_bytes())
    }

    pub fn clear_pending_download(&self) {
        let _ = fs::remove_file(self.pending_download_path());
    }

    pub fn load_supporter_db(&self) -> SupporterDb {
        let path = self.supporter_db_path();
        if !path.exists() {
            return SupporterDb::default();
        }
        fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn record_supporter_transaction(&self, tx: SupporterTransaction) -> Result<SupporterDb> {
        let mut db = self.load_supporter_db();
        if !db
            .transactions
            .iter()
            .any(|existing| existing.purchase_id == tx.purchase_id)
        {
            db.transactions.insert(0, tx);
            if db.transactions.len() > 500 {
                db.transactions.truncate(500);
            }
            let serialized = serde_json::to_string_pretty(&db)?;
            atomic_write(&self.supporter_db_path(), serialized.as_bytes())?;
        }
        Ok(db)
    }

    pub fn summarize_supporter_db(&self, discord_user_id: Option<String>) -> SupporterHistorySummary {
        let db = self.load_supporter_db();
        let total_ufukhan_vbucks = db
            .transactions
            .iter()
            .filter(|t| t.supported_ufukhan && !t.refunded)
            .map(|t| t.total_mtx_paid)
            .sum();
        let total_gifts_sent = db
            .transactions
            .iter()
            .filter(|t| t.kind == "gift")
            .count();
        let total_ufukhan_count = db
            .transactions
            .iter()
            .filter(|t| t.supported_ufukhan && !t.refunded)
            .count();
        SupporterHistorySummary {
            total_ufukhan_vbucks,
            total_gifts_sent,
            total_ufukhan_count,
            discord_user_id,
            transactions: db.transactions,
        }
    }

    pub fn load_game_prefs(&self) -> GamePrefsDb {
        let path = self.game_prefs_path();
        if !path.exists() {
            return GamePrefsDb::default();
        }
        fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_game_prefs(&self, db: &GamePrefsDb) -> Result<()> {
        let serialized = serde_json::to_string_pretty(db)?;
        atomic_write(&self.game_prefs_path(), serialized.as_bytes())
    }

    pub fn set_game_preferred_account(
        &self,
        app_name: &str,
        account_id: Option<String>,
    ) -> Result<GamePrefsDb> {
        let mut db = self.load_game_prefs();
        let key = app_name.trim().to_ascii_lowercase();
        let cleaned = account_id.and_then(|s| {
            let t = s.trim().to_string();
            if t.is_empty() { None } else { Some(t) }
        });
        let entry = db.games.entry(key).or_default();
        entry.preferred_account_id = cleaned;
        self.save_game_prefs(&db)?;
        Ok(db)
    }

    pub fn set_game_launch_args(
        &self,
        app_name: &str,
        custom_args: &str,
    ) -> Result<GamePrefsDb> {
        let mut db = self.load_game_prefs();
        let key = app_name.trim().to_ascii_lowercase();
        let entry = db.games.entry(key).or_default();
        entry.custom_launch_args = Some(custom_args.trim().to_string());
        self.save_game_prefs(&db)?;
        Ok(db)
    }

    pub fn record_game_started(&self, app_name: &str, iso_now: &str) -> Result<GamePrefsDb> {
        let mut db = self.load_game_prefs();
        let key = app_name.trim().to_ascii_lowercase();
        let entry = db.games.entry(key).or_default();
        entry.last_played_at = Some(iso_now.to_string());
        self.save_game_prefs(&db)?;
        Ok(db)
    }

    pub fn add_game_playtime(&self, app_name: &str, delta_secs: u64) -> Result<GamePrefsDb> {
        let mut db = self.load_game_prefs();
        if delta_secs > 0 {
            let key = app_name.trim().to_ascii_lowercase();
            let entry = db.games.entry(key).or_default();
            entry.total_playtime_secs = entry.total_playtime_secs.saturating_add(delta_secs);
            self.save_game_prefs(&db)?;
        }
        Ok(db)
    }

    pub fn load_wishlist(&self) -> WishlistDb {
        let path = self.wishlist_path();
        if !path.exists() {
            return WishlistDb::default();
        }
        fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_wishlist(&self, db: &WishlistDb) -> Result<()> {
        let serialized = serde_json::to_string_pretty(db)?;
        atomic_write(&self.wishlist_path(), serialized.as_bytes())
    }

    pub fn add_wishlist_item(&self, mut item: WishlistItem) -> Result<Vec<WishlistItem>> {
        let mut db = self.load_wishlist();
        let norm_id = item.id.trim().to_ascii_lowercase();
        if norm_id.is_empty() {
            return Ok(db.items);
        }
        if item.added_at.trim().is_empty() {
            item.added_at = chrono::Utc::now().to_rfc3339();
        }
        db.items
            .retain(|existing| existing.id.trim().to_ascii_lowercase() != norm_id);
        db.items.insert(0, item);
        if db.items.len() > 200 {
            db.items.truncate(200);
        }
        self.save_wishlist(&db)?;
        Ok(db.items)
    }

    pub fn remove_wishlist_item(&self, id: &str) -> Result<Vec<WishlistItem>> {
        let mut db = self.load_wishlist();
        let norm = id.trim().to_ascii_lowercase();
        db.items
            .retain(|existing| existing.id.trim().to_ascii_lowercase() != norm);
        self.save_wishlist(&db)?;
        Ok(db.items)
    }
}

/// Formats the Windows `Run` registry value string for starting Nexus Launcher minimized in tray.
pub fn format_windows_autostart_command(exe_path: &Path) -> String {
    format!("\"{}\" --minimized", exe_path.to_string_lossy())
}

/// Registers or removes Nexus Launcher from Windows current-user startup (`HKCU\...\Run`).
/// Uses the native Win32 Registry API directly (UTF-16LE safe, no child process flashes).
pub fn apply_windows_autostart(enabled: bool) -> Result<()> {
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr;
        use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
            HKEY_CURRENT_USER, KEY_SET_VALUE, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
        };

        fn to_wide_null(s: &str) -> Vec<u16> {
            OsStr::new(s).encode_wide().chain(Some(0)).collect()
        }

        const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE_NAME: &str = "NexusLauncher";

        let subkey_w = to_wide_null(RUN_SUBKEY);
        let value_name_w = to_wide_null(VALUE_NAME);

        if enabled {
            let exe = std::env::current_exe().map_err(|e| {
                LauncherError::Launch(format!("Launcher yolu okunamadı: {e}"))
            })?;
            let value = format_windows_autostart_command(&exe);
            let data_w = to_wide_null(&value);

            let mut hkey: HKEY = ptr::null_mut();
            let open_status = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    subkey_w.as_ptr(),
                    0,
                    ptr::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_WRITE,
                    ptr::null(),
                    &mut hkey,
                    ptr::null_mut(),
                )
            };
            if open_status != 0 {
                return Err(LauncherError::Launch(format!(
                    "Windows başlangıç kayıt defteri anahtarı açılamadı (hata {open_status})."
                )));
            }
            let set_status = unsafe {
                RegSetValueExW(
                    hkey,
                    value_name_w.as_ptr(),
                    0,
                    REG_SZ,
                    data_w.as_ptr() as *const u8,
                    (data_w.len() * std::mem::size_of::<u16>()) as u32,
                )
            };
            unsafe {
                RegCloseKey(hkey);
            }
            if set_status != 0 {
                return Err(LauncherError::Launch(format!(
                    "Windows otomatik başlatma kaydı yazılamadı (hata {set_status})."
                )));
            }
        } else {
            let mut hkey: HKEY = ptr::null_mut();
            let open_status = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    subkey_w.as_ptr(),
                    0,
                    KEY_SET_VALUE,
                    &mut hkey,
                )
            };
            if open_status == 0 {
                let del_status = unsafe { RegDeleteValueW(hkey, value_name_w.as_ptr()) };
                unsafe {
                    RegCloseKey(hkey);
                }
                if del_status != 0 && del_status != ERROR_FILE_NOT_FOUND {
                    return Err(LauncherError::Launch(format!(
                        "Windows otomatik başlatma kaydı silinemedi (hata {del_status})."
                    )));
                }
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(())
    }
}

pub fn atomic_write(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, data)?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(windows)]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>> {
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    let ok = unsafe {
        CryptProtectData(
            &mut in_blob,
            ptr::null(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return Err(LauncherError::Crypto("Windows DPAPI şifreleme başarısız oldu".into()));
    }

    let result = unsafe {
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let vec = slice.to_vec();
        LocalFree(out_blob.pbData as _);
        vec
    };
    Ok(result)
}

#[cfg(windows)]
pub fn dpapi_decrypt(ciphertext: &[u8]) -> Result<Vec<u8>> {
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let mut in_blob = CRYPT_INTEGER_BLOB {
        cbData: ciphertext.len() as u32,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &mut in_blob,
            ptr::null_mut(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 {
        return Err(LauncherError::Crypto("Windows DPAPI şifre çözme başarısız oldu".into()));
    }

    let result = unsafe {
        let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
        let vec = slice.to_vec();
        LocalFree(out_blob.pbData as _);
        vec
    };
    Ok(result)
}

#[cfg(not(windows))]
pub fn dpapi_encrypt(plaintext: &[u8]) -> Result<Vec<u8>> {
    Ok(plaintext.to_vec())
}

#[cfg(not(windows))]
pub fn dpapi_decrypt(ciphertext: &[u8]) -> Result<Vec<u8>> {
    Ok(ciphertext.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_and_vault_persistence() {
        let secret = b"super-secret-epic-device-auth-payload-12345";
        let encrypted = dpapi_encrypt(secret).expect("encrypt");
        assert_ne!(encrypted.as_slice(), secret);
        let decrypted = dpapi_decrypt(&encrypted).expect("decrypt");
        assert_eq!(decrypted.as_slice(), secret);

        let tmp = std::env::temp_dir().join(format!("nexus_vault_test_{}", uuid::Uuid::new_v4()));
        let storage = StorageManager::with_dir(tmp.clone()).unwrap();
        let mut vault = AccountVaultData::default();
        vault.active_account_id = Some("acc1".into());
        vault.order.push("acc1".into());
        vault.accounts.insert(
            "acc1".into(),
            StoredAccount {
                account_id: "acc1".into(),
                display_name: "TestPlayer".into(),
                device_id: "dev1".into(),
                secret: "sec1".into(),
                added_at: "2026-01-01T00:00:00Z".into(),
                avatar_url: None,
                skin_featured_url: None,
                skin_name: None,
                skin_id: None,
                rarity_color: None,
                country: Some("TR".into()),
                email_masked: None,
                access_token: None,
                access_token_expires_at: None,
                refresh_token: None,
                refresh_token_expires_at: None,
                launcher_access_token: None,
                launcher_access_token_expires_at: None,
                session_valid: true,
            },
        );
        storage.save_vault(&vault).unwrap();
        // Verify raw file on disk does NOT contain plaintext secret
        let raw_file = fs::read_to_string(storage.vault_path()).unwrap();
        assert!(!raw_file.contains("sec1"), "Device secret must be encrypted on disk!");

        let loaded = storage.load_vault().unwrap();
        assert_eq!(loaded.accounts["acc1"].secret, "sec1");
        assert_eq!(loaded.active_account_id.as_deref(), Some("acc1"));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn supporter_db_records_and_summarizes_ufukhan_transactions() {
        let tmp = std::env::temp_dir().join(format!("nexus_sup_test_{}", uuid::Uuid::new_v4()));
        let storage = StorageManager::with_dir(tmp.clone()).unwrap();
        storage
            .record_supporter_transaction(SupporterTransaction {
                purchase_id: "tx-1".into(),
                kind: "gift".into(),
                sender_account_id: "acc1".into(),
                sender_display_name: "Withsay".into(),
                receiver_account_id: Some("friend1".into()),
                receiver_display_name: Some("Ufukhan".into()),
                offer_id: "v2:/offer1".into(),
                item_name: "Titan Wonderland Paketi".into(),
                item_image: None,
                total_mtx_paid: 2800,
                sac_code: Some("ufukhan".into()),
                supported_ufukhan: true,
                discord_user_id: None,
                refunded: false,
                synced_remote: false,
                created_at: "2026-12-25T10:00:00Z".into(),
            })
            .unwrap();
        storage
            .record_supporter_transaction(SupporterTransaction {
                purchase_id: "tx-2".into(),
                kind: "purchase".into(),
                sender_account_id: "acc1".into(),
                sender_display_name: "Withsay".into(),
                receiver_account_id: None,
                receiver_display_name: None,
                offer_id: "v2:/offer2".into(),
                item_name: "Minnoş İpekçik".into(),
                item_image: None,
                total_mtx_paid: 400,
                sac_code: None,
                supported_ufukhan: false,
                discord_user_id: None,
                refunded: false,
                synced_remote: false,
                created_at: "2026-12-25T10:05:00Z".into(),
            })
            .unwrap();

        let summary = storage.summarize_supporter_db(Some("857044705896300615".into()));
        assert_eq!(summary.total_ufukhan_vbucks, 2800);
        assert_eq!(summary.total_gifts_sent, 1);
        assert_eq!(summary.total_ufukhan_count, 1);
        assert_eq!(summary.discord_user_id.as_deref(), Some("857044705896300615"));
        assert_eq!(summary.transactions.len(), 2);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn game_prefs_and_wishlist_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("nexus_prefs_test_{}", uuid::Uuid::new_v4()));
        let storage = StorageManager::with_dir(tmp.clone()).unwrap();

        storage
            .set_game_preferred_account("8769e24080ea413b8ebca3f1b8c50951", Some("acc_withsay".into()))
            .unwrap();
        storage
            .set_game_launch_args("8769E24080EA413B8EBCA3F1B8C50951", "  -nobattleye  ")
            .unwrap();
        storage
            .record_game_started("8769e24080ea413b8ebca3f1b8c50951", "2026-12-25T20:00:00Z")
            .unwrap();
        storage
            .add_game_playtime("8769e24080ea413b8ebca3f1b8c50951", 125)
            .unwrap();
        let prefs = storage
            .add_game_playtime("8769E24080EA413B8EBCA3F1B8C50951", 75)
            .unwrap();
        let entry = prefs.games.get("8769e24080ea413b8ebca3f1b8c50951").unwrap();
        assert_eq!(entry.preferred_account_id.as_deref(), Some("acc_withsay"));
        assert_eq!(entry.custom_launch_args.as_deref(), Some("-nobattleye"));
        assert_eq!(entry.total_playtime_secs, 200);
        assert_eq!(entry.last_played_at.as_deref(), Some("2026-12-25T20:00:00Z"));

        storage
            .set_game_launch_args("8769e24080ea413b8ebca3f1b8c50951", "")
            .unwrap();
        let cleared = storage.load_game_prefs();
        assert_eq!(
            cleared
                .games
                .get("8769e24080ea413b8ebca3f1b8c50951")
                .and_then(|e| e.custom_launch_args.as_deref()),
            Some("")
        );

        let list = storage
            .add_wishlist_item(WishlistItem {
                id: "Character_UnmixedMocha".into(),
                name: "Raven'ın Kış Şıklığı".into(),
                item_type: "Kıyafet".into(),
                rarity_label: "Destansı".into(),
                rarity_color: "#b15be2".into(),
                image_url: None,
                added_at: String::new(),
            })
            .unwrap();
        assert_eq!(list.len(), 1);
        let after_rm = storage.remove_wishlist_item("character_unmixedmocha").unwrap();
        assert!(after_rm.is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn autostart_default_migration_and_command_format() {
        let cmd = format_windows_autostart_command(Path::new(
            r"C:\Users\Umut\Desktop\yenilauncher\nexus-launcher.exe",
        ));
        assert_eq!(
            cmd,
            "\"C:\\Users\\Umut\\Desktop\\yenilauncher\\nexus-launcher.exe\" --minimized"
        );

        let tmp = std::env::temp_dir().join(format!("nexus_settings_test_{}", uuid::Uuid::new_v4()));
        let storage = StorageManager::with_dir(tmp.clone()).unwrap();

        // Simulate legacy settings.json written before default-on autostart & Discord RPC existed
        let legacy_json = r#"{
            "default_install_dir": "C:\\Users\\Umut\\Epic Games",
            "max_download_workers": 16,
            "speed_limit_mbps": 0,
            "sync_egl_installed_dat": true,
            "auto_update_fortnite": true,
            "default_fortnite_args": "",
            "custom_fortnite_path": null,
            "minimize_on_launch": false,
            "close_to_tray": true,
            "start_with_windows": false
        }"#;
        fs::write(storage.settings_path(), legacy_json).unwrap();

        // First load adopts default-on autostart and Discord RPC once
        let mut migrated = storage.load_settings().unwrap();
        assert!(migrated.start_with_windows);
        assert!(migrated.autostart_default_applied);
        assert!(migrated.discord_rpc_enabled);
        assert!(migrated.auto_update_all_games);

        // User explicitly disables autostart & Discord RPC in Settings -> must stay disabled on subsequent loads
        migrated.start_with_windows = false;
        migrated.discord_rpc.enabled = false;
        migrated.discord_rpc_enabled = false;
        migrated.discord_rpc.rank_mode = "reload".into();
        storage.save_settings(&migrated).unwrap();

        let reloaded = storage.load_settings().unwrap();
        assert!(!reloaded.start_with_windows);
        assert!(reloaded.autostart_default_applied);
        assert!(!reloaded.discord_rpc_enabled);
        assert!(!reloaded.discord_rpc.enabled);
        assert_eq!(reloaded.discord_rpc.rank_mode, "reload");

        let _ = fs::remove_dir_all(&tmp);
    }
}
