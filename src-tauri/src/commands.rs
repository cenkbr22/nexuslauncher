use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex as AsyncMutex;

use crate::diagnostics::{
    self, ConsoleLogEntry, DiagnosticConsole, FortniteCrashDiagnosis, MemoryCleanupResult,
    MemoryStats,
};
use crate::discord_rpc::{DiscordRpcController, DiscordRpcStatus, DISCORD_APP_ID};
use crate::remote_control::{
    self, RemoteAccountSyncResult, RemoteCommandResult, RemoteControlManager, RemoteHostStatus,
    RemotePcStateResponse,
};
use crate::updater::{self, AppUpdateInfo, CURRENT_APP_VERSION};
use crate::viewer3d::{Viewer3DManager, Viewer3DStatus};

use crate::epic::auth::{
    self, AccountTokensBundle, DeviceCodePollResult, DeviceCodeSession, ExchangeCodeInfo,
};
use crate::epic::downloader::{
    self, compute_delta_plan, execute_delta_plan, fetch_remote_manifest,
    load_local_installed_manifest, verify_installed_files, DownloadController,
    DownloadProgressEvent, InstallAnalysis, RemoteManifestBundle, VerifyReport,
};
use crate::epic::extras::{
    self, AccountRewardsEntry, BulkWinterfestEntry, EpicFreeGame, FortniteServerStatus,
    RewardsAndCrewSummary, WinterfestOverview,
};
use crate::epic::fortnite::{
    self, BanStatusInfo, BulkVbucksSummary, CatalogEmoteItem, DiscordFortniteSnapshot,
    EpicUserSearchResult, FortniteAccountOverview, FortniteCaches, FortniteGgLink,
    FortniteMatchInfo, FriendsSummary, LockerOverview, RedeemCodeResult, StwProfile,
};
use crate::epic::img_cache::ShopImageCache;
use crate::epic::install_api::{
    self, artifact_id_to_fortnite_tag, InstallApiHandle, FORTNITE_LEGO_TAG, FORTNITE_STW_TAG,
};
use crate::epic::launcher::{
    self, LaunchCommandPreview, RunningGameInfo,
};
use crate::epic::library::{
    self, remove_from_egl_installed_dat, LibraryGame, UpdateAvailableInfo,
};
use crate::epic::presence::{FortnitePresenceEntry, FortnitePresenceManager};
use crate::epic::social::{
    self, SocialChatSummary, SocialConnectManager, SocialConnectionEvent, SocialConversation,
    SocialDmLookup, SocialMessagesPage, SocialPresence, SocialSendResult,
};
use crate::epic::shop::{self, RefundOverview, ShopActionResult, ShopOverview};
use crate::epic::stw::{self, AccountDailyQuests, StwAlertsOverview};
use crate::epic::{build_cdn_client, build_http_client};
use crate::error::{LauncherError, Result};
use crate::storage::{
    apply_windows_autostart, AccountSummary, AccountVaultData, GamePrefsDb, InstalledGame,
    InstalledGamesDb, LauncherSettings, PendingDownloadState, StorageManager, StoredAccount,
    SupporterHistorySummary, SupporterTransaction, WishlistItem, DEFAULT_SUPPORTER_API_URL,
};
use crate::twitch::auth::{
    login_with_twitch_token, poll_twitch_device_auth, start_twitch_device_auth,
    TwitchAuthPollResult, TwitchDeviceCodeSession,
};
use crate::twitch::gql::{TwitchGameCampaignGroup, TwitchInventoryOverview};
use crate::twitch::miner::{TwitchDropsDashboardState, TwitchDropsManager};
use crate::twitch::storage::TwitchAccountSummary;

pub struct AppState {
    pub http: reqwest::Client,
    pub cdn_http: reqwest::Client,
    pub storage: StorageManager,
    pub vault: AsyncMutex<AccountVaultData>,
    pub settings: Arc<Mutex<LauncherSettings>>,
    pub installed: Arc<Mutex<InstalledGamesDb>>,
    pub library_cache: Arc<Mutex<HashMap<String, Vec<LibraryGame>>>>,
    pub running_games: Arc<Mutex<Vec<RunningGameInfo>>>,
    pub manifest_bundle_cache: AsyncMutex<HashMap<String, RemoteManifestBundle>>,
    pub active_download_ctrl: Arc<Mutex<Option<(String, DownloadController)>>>,
    pub latest_download_event: Arc<Mutex<Option<DownloadProgressEvent>>>,
    /// Tracks `(app_name_lower -> remote_build_version)` already auto-update-attempted so a cancelled
    /// or failed auto-update does not endlessly re-trigger on the exact same build.
    pub auto_update_attempted: Arc<Mutex<HashMap<String, String>>>,
    /// Latest multi-account detected `(app_name_lower -> remote_build_version)` updates so even
    /// installed EGL games owned by a secondary account display their `update_available` badge.
    pub detected_remote_versions: Arc<Mutex<HashMap<String, String>>>,
    pub last_update_check: Arc<Mutex<Option<std::time::Instant>>>,
    /// Running Epic-compatible loopback Install API handle (`-eglv2apipath=...`).
    pub install_api_handle: Arc<Mutex<Option<InstallApiHandle>>>,
    /// Shared in-memory catalog caches for Fortnite cosmetics (TR) & Fortnite.GG export.
    pub fortnite_caches: Arc<FortniteCaches>,
    /// In-memory cache of downloaded cosmetic icon data URLs for instant Locker Image export.
    pub image_data_url_cache: Arc<Mutex<HashMap<String, String>>>,
    /// Native 3-tier (RAM + SSD + HTTP/2 singleflight) shop & cosmetic image cache backing `shopimg://`.
    pub shop_img_cache: Arc<ShopImageCache>,
    /// Per-game pinned default accounts and playtime statistics (`game_prefs.json`).
    pub game_prefs: Arc<Mutex<GamePrefsDb>>,
    /// Short-lived cache for Epic Games Store weekly free games promotions.
    pub free_games_cache: Arc<Mutex<Option<(std::time::Instant, Vec<EpicFreeGame>)>>>,
    /// Live Fortnite level / Habanero ranked / crown / skin snapshot for Discord Rich Presence.
    pub discord_fn_snapshot: Arc<Mutex<Option<DiscordFortniteSnapshot>>>,
    /// Native Discord Rich Presence runtime controller.
    pub discord_rpc: Arc<DiscordRpcController>,
    /// Live diagnostic & game-launch error console (ring buffer + redacted launcher.log).
    pub console: Arc<DiagnosticConsole>,
    /// Multi-account native Twitch Drops background miner & vault manager.
    pub twitch_drops: Arc<TwitchDropsManager>,
    /// On-demand CUE4Parse 3D cosmetic exporter sidecar & optional module manager.
    pub viewer3d: Arc<Viewer3DManager>,
    /// Native EOS Connect v2 STOMP custom Fortnite in-game status manager.
    pub fortnite_presence: Arc<FortnitePresenceManager>,
    /// Native EGLv2 Social Chat & Realtime Epic Connect manager.
    pub social_chat: Arc<SocialConnectManager>,
    /// Encrypted LAN + ntfy.sh Remote PC Download Control manager (Host on PC, Client on Mobile).
    pub remote_control: Arc<RemoteControlManager>,
}

impl AppState {
    pub fn initialize() -> Result<Self> {
        let storage = StorageManager::new()?;
        Self::initialize_with_storage(storage)
    }

    pub fn initialize_with_storage(storage: StorageManager) -> Result<Self> {
        let console = Arc::new(DiagnosticConsole::new(&storage.base_dir));
        console.info(
            "system",
            format!("Nexus Launcher v{} başlatıldı", CURRENT_APP_VERSION),
            None,
        );
        let vault = storage.load_vault().unwrap_or_default();
        let mut settings = storage.load_settings().unwrap_or_default();
        if settings
            .custom_fortnite_path
            .as_deref()
            .is_some_and(|p| library::is_xbox_store_install(Path::new(p)))
        {
            settings.custom_fortnite_path = None;
            let _ = storage.save_settings(&settings);
        }
        let mut installed = storage.load_installed().unwrap_or_default();
        let before = installed.games.len();
        installed
            .games
            .retain(|_, g| !library::is_xbox_store_install(Path::new(&g.install_location)));
        if installed.games.len() != before {
            let _ = storage.save_installed(&installed);
        }
        let cdn_http = build_cdn_client();
        let shop_img_cache = Arc::new(ShopImageCache::new(cdn_http.clone()));
        let game_prefs = storage.load_game_prefs();
        let twitch_drops = TwitchDropsManager::initialize(storage.base_dir.clone());
        let viewer3d = Arc::new(Viewer3DManager::new(&storage.base_dir));
        let fortnite_caches = Arc::new(FortniteCaches::with_cache_dir(storage.base_dir.clone()));
        let remote_control = Arc::new(RemoteControlManager::initialize(&storage.base_dir));
        Ok(Self {
            http: build_http_client(),
            cdn_http,
            storage,
            vault: AsyncMutex::new(vault),
            settings: Arc::new(Mutex::new(settings)),
            installed: Arc::new(Mutex::new(installed)),
            library_cache: Arc::new(Mutex::new(HashMap::new())),
            running_games: Arc::new(Mutex::new(Vec::new())),
            manifest_bundle_cache: AsyncMutex::new(HashMap::new()),
            active_download_ctrl: Arc::new(Mutex::new(None)),
            latest_download_event: Arc::new(Mutex::new(None)),
            auto_update_attempted: Arc::new(Mutex::new(HashMap::new())),
            detected_remote_versions: Arc::new(Mutex::new(HashMap::new())),
            last_update_check: Arc::new(Mutex::new(None)),
            install_api_handle: Arc::new(Mutex::new(None)),
            fortnite_caches,
            image_data_url_cache: Arc::new(Mutex::new(HashMap::new())),
            shop_img_cache,
            game_prefs: Arc::new(Mutex::new(game_prefs)),
            free_games_cache: Arc::new(Mutex::new(None)),
            discord_fn_snapshot: Arc::new(Mutex::new(None)),
            discord_rpc: Arc::new(DiscordRpcController::new(true)),
            console,
            twitch_drops,
            viewer3d,
            fortnite_presence: Arc::new(FortnitePresenceManager::new()),
            social_chat: Arc::new(SocialConnectManager::new()),
            remote_control,
        })
    }

    pub fn collect_memory_stats(&self) -> MemoryStats {
        let (shop_ram_cache_bytes, shop_ram_cache_count) = self.shop_img_cache.ram_stats();
        let image_data_url_count = self.image_data_url_cache.lock().len();
        let manifest_cache_count = self
            .manifest_bundle_cache
            .try_lock()
            .map(|g| g.len())
            .unwrap_or(0);
        let library_cache_count = self.library_cache.lock().len();
        MemoryStats {
            rust_working_set_bytes: diagnostics::get_rust_working_set_bytes(),
            shop_ram_cache_bytes,
            shop_ram_cache_count,
            image_data_url_count,
            manifest_cache_count,
            library_cache_count,
        }
    }

    /// Drops transient RAM caches (L1 image RAM cache, base64 export cache, cached manifests,
    /// free games cache) and trims Windows Working Set without affecting disk caches or auth.
    pub fn clear_transient_ram_caches(&self) {
        self.shop_img_cache.clear_ram_cache();
        {
            let mut g = self.image_data_url_cache.lock();
            g.clear();
            g.shrink_to_fit();
        }
        *self.free_games_cache.lock() = None;
        self.fortnite_caches.clear_transient_caches();
        self.viewer3d.stop_sidecar();
        if let Ok(mut mg) = self.manifest_bundle_cache.try_lock() {
            mg.clear();
            mg.shrink_to_fit();
        }
        diagnostics::trim_process_working_set();
    }

    fn summarize_vault(vault: &AccountVaultData) -> Vec<AccountSummary> {
        let active = vault.active_account_id.as_deref();
        vault
            .order
            .iter()
            .filter_map(|id| {
                vault
                    .accounts
                    .get(id)
                    .map(|acc| acc.to_summary(Some(id.as_str()) == active))
            })
            .collect()
    }

    pub(crate) fn resolve_target_account_id(
        vault: &AccountVaultData,
        requested: Option<String>,
    ) -> Result<String> {
        if let Some(id) = requested {
            if vault.accounts.contains_key(&id) {
                return Ok(id);
            }
            return Err(LauncherError::AccountNotFound(id));
        }
        vault
            .active_account_id
            .clone()
            .filter(|id| vault.accounts.contains_key(id))
            .or_else(|| vault.order.first().cloned())
            .ok_or_else(|| {
                LauncherError::Auth("Önce en az bir Epic Games hesabı eklemelisiniz.".into())
            })
    }

    fn insert_or_update_account(&self, vault: &mut AccountVaultData, account: StoredAccount) -> Result<AccountSummary> {
        let id = account.account_id.clone();
        if !vault.order.contains(&id) {
            vault.order.push(id.clone());
        }
        vault.accounts.insert(id.clone(), account);
        vault.active_account_id = Some(id.clone());
        self.storage.save_vault(vault)?;
        let summary = vault.accounts[&id].to_summary(true);
        Ok(summary)
    }

    pub(crate) async fn checkout_account(&self, requested: Option<String>) -> Result<(String, StoredAccount)> {
        let vault = self.vault.lock().await;
        let id = Self::resolve_target_account_id(&vault, requested)?;
        let acc = vault.accounts[&id].clone();
        Ok((id, acc))
    }

    pub(crate) async fn commit_account(&self, target_id: String, acc: StoredAccount) {
        let mut vault = self.vault.lock().await;
        if vault.accounts.contains_key(&target_id) {
            vault.accounts.insert(target_id, acc);
            let _ = self.storage.save_vault(&vault);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PollAuthResponse {
    pub status: String,
    pub account: Option<AccountSummary>,
}

// ── Account & Authentication Commands ────────────────────────────────────────

#[tauri::command]
pub async fn get_accounts(state: State<'_, AppState>) -> Result<Vec<AccountSummary>> {
    let vault = state.vault.lock().await;
    Ok(AppState::summarize_vault(&vault))
}

#[tauri::command]
pub async fn start_browser_auth(state: State<'_, AppState>) -> Result<DeviceCodeSession> {
    auth::start_device_code_auth(&state.http).await
}

#[tauri::command]
pub async fn poll_browser_auth(
    state: State<'_, AppState>,
    device_code: String,
) -> Result<PollAuthResponse> {
    match auth::poll_device_code_once(&state.http, &device_code).await? {
        DeviceCodePollResult::Pending => Ok(PollAuthResponse {
            status: "pending".into(),
            account: None,
        }),
        DeviceCodePollResult::SlowDown => Ok(PollAuthResponse {
            status: "slow_down".into(),
            account: None,
        }),
        DeviceCodePollResult::Expired => Ok(PollAuthResponse {
            status: "expired".into(),
            account: None,
        }),
        DeviceCodePollResult::Completed { account } => {
            let mut vault = state.vault.lock().await;
            let summary = state.insert_or_update_account(&mut vault, account)?;
            Ok(PollAuthResponse {
                status: "completed".into(),
                account: Some(summary),
            })
        }
    }
}

#[tauri::command]
pub async fn login_with_exchange_code(
    state: State<'_, AppState>,
    exchange_code: String,
) -> Result<AccountSummary> {
    let account = auth::login_with_exchange_code(&state.http, &exchange_code).await?;
    let mut vault = state.vault.lock().await;
    state.insert_or_update_account(&mut vault, account)
}

#[tauri::command]
pub async fn login_with_device_auth(
    state: State<'_, AppState>,
    account_id: String,
    device_id: String,
    secret: String,
) -> Result<AccountSummary> {
    let account =
        auth::login_with_raw_device_auth(&state.http, &account_id, &device_id, &secret).await?;
    let mut vault = state.vault.lock().await;
    state.insert_or_update_account(&mut vault, account)
}

#[tauri::command]
pub async fn switch_account(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Vec<AccountSummary>> {
    let summary = {
        let mut vault = state.vault.lock().await;
        if !vault.accounts.contains_key(&account_id) {
            return Err(LauncherError::AccountNotFound(account_id));
        }
        vault.active_account_id = Some(account_id);
        state.storage.save_vault(&vault)?;
        AppState::summarize_vault(&vault)
    };
    // Clear stale previous account snapshot and refresh new active account stats for Discord RPC
    *state.discord_fn_snapshot.lock() = None;
    state.discord_rpc.bump();
    state.remote_control.notify_state_changed(true);
    let app_clone = app.clone();
    tokio::spawn(async move {
        let _ = refresh_active_discord_fortnite_snapshot(&app_clone).await;
    });
    Ok(summary)
}

#[tauri::command]
pub async fn refresh_account(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<AccountSummary> {
    let mut acc = {
        let vault = state.vault.lock().await;
        vault
            .accounts
            .get(&account_id)
            .cloned()
            .ok_or_else(|| LauncherError::AccountNotFound(account_id.clone()))?
    };

    let res = auth::enrich_account_profile(&state.http, &mut acc).await;
    if res.is_err() {
        acc.session_valid = false;
    }

    let summary = {
        let mut vault = state.vault.lock().await;
        let is_active = vault.active_account_id.as_deref() == Some(account_id.as_str());
        if let Some(existing) = vault.accounts.get_mut(&account_id) {
            existing.display_name = acc.display_name.clone();
            existing.country = acc.country.clone();
            existing.email_masked = acc.email_masked.clone();
            existing.skin_id = acc.skin_id.clone();
            existing.avatar_url = acc.avatar_url.clone();
            existing.skin_featured_url = acc.skin_featured_url.clone();
            existing.skin_name = acc.skin_name.clone();
            existing.rarity_color = acc.rarity_color.clone();
            existing.session_valid = acc.session_valid;
            if acc.access_token.is_some() {
                existing.access_token = acc.access_token.clone();
                existing.access_token_expires_at = acc.access_token_expires_at.clone();
            }
            if acc.refresh_token.is_some() {
                existing.refresh_token = acc.refresh_token.clone();
                existing.refresh_token_expires_at = acc.refresh_token_expires_at.clone();
            }
            let sum = existing.to_summary(is_active);
            state.storage.save_vault(&vault)?;
            if is_active {
                if let Some(ref mut snap) = *state.discord_fn_snapshot.lock() {
                    if snap.account_id == account_id {
                        snap.display_name = sum.display_name.clone();
                        snap.skin_name = sum.skin_name.clone();
                        snap.skin_icon_url = sum.avatar_url.clone();
                        state.discord_rpc.bump();
                    }
                }
            }
            sum
        } else {
            vault.accounts.insert(account_id.clone(), acc.clone());
            state.storage.save_vault(&vault)?;
            acc.to_summary(is_active)
        }
    };

    // Warm refreshed avatar & full-body portrait into RAM + SSD cache
    {
        let mut urls: Vec<String> = Vec::new();
        if let Some(ref u) = summary.avatar_url {
            urls.push(u.clone());
        }
        if let Some(ref u) = summary.skin_featured_url {
            urls.push(u.clone());
        }
        if !urls.is_empty() {
            let img_cache = state.shop_img_cache.clone();
            let dl_ctrl = state.active_download_ctrl.clone();
            tokio::spawn(async move {
                let is_busy: Arc<dyn Fn() -> bool + Send + Sync> =
                    Arc::new(move || dl_ctrl.lock().is_some());
                img_cache.prefetch_urls(urls, is_busy).await;
            });
        }
    }

    res?;
    Ok(summary)
}

#[tauri::command]
pub async fn refresh_all_accounts(state: State<'_, AppState>) -> Result<Vec<AccountSummary>> {
    let accounts_snapshot: Vec<StoredAccount> = {
        let vault = state.vault.lock().await;
        vault.accounts.values().cloned().collect()
    };

    let futs = accounts_snapshot.into_iter().map(|mut acc| {
        let client = state.http.clone();
        async move {
            let ok = auth::enrich_account_profile(&client, &mut acc).await.is_ok();
            (acc, ok)
        }
    });
    let updated = futures_util::future::join_all(futs).await;

    let mut warm_urls: Vec<String> = Vec::new();
    let summaries = {
        let mut vault = state.vault.lock().await;
        for (acc, ok) in updated {
            if let Some(existing) = vault.accounts.get_mut(&acc.account_id) {
                if ok {
                    existing.display_name = acc.display_name;
                    existing.country = acc.country;
                    existing.email_masked = acc.email_masked;
                    existing.skin_id = acc.skin_id;
                    existing.avatar_url = acc.avatar_url;
                    existing.skin_featured_url = acc.skin_featured_url;
                    existing.skin_name = acc.skin_name;
                    existing.rarity_color = acc.rarity_color;
                    existing.session_valid = acc.session_valid;
                    if acc.access_token.is_some() {
                        existing.access_token = acc.access_token;
                        existing.access_token_expires_at = acc.access_token_expires_at;
                    }
                    if acc.refresh_token.is_some() {
                        existing.refresh_token = acc.refresh_token;
                        existing.refresh_token_expires_at = acc.refresh_token_expires_at;
                    }
                } else {
                    existing.session_valid = acc.session_valid;
                }
                if let Some(ref u) = existing.avatar_url {
                    warm_urls.push(u.clone());
                }
                if let Some(ref u) = existing.skin_featured_url {
                    warm_urls.push(u.clone());
                }
            }
        }
        state.storage.save_vault(&vault)?;
        if let Some(ref active_id) = vault.active_account_id {
            if let Some(active_acc) = vault.accounts.get(active_id) {
                if let Some(ref mut snap) = *state.discord_fn_snapshot.lock() {
                    if snap.account_id == *active_id {
                        snap.display_name = active_acc.display_name.clone();
                        snap.skin_name = active_acc.skin_name.clone();
                        snap.skin_icon_url = active_acc.avatar_url.clone();
                        state.discord_rpc.bump();
                    }
                }
            }
        }
        AppState::summarize_vault(&vault)
    };

    if !warm_urls.is_empty() {
        let img_cache = state.shop_img_cache.clone();
        let dl_ctrl = state.active_download_ctrl.clone();
        tokio::spawn(async move {
            let is_busy: Arc<dyn Fn() -> bool + Send + Sync> =
                Arc::new(move || dl_ctrl.lock().is_some());
            img_cache.prefetch_urls(warm_urls, is_busy).await;
        });
    }

    Ok(summaries)
}

#[tauri::command]
pub async fn remove_account(
    state: State<'_, AppState>,
    account_id: String,
    revoke_on_epic: bool,
) -> Result<Vec<AccountSummary>> {
    let mut removed_acc = {
        let vault = state.vault.lock().await;
        vault.accounts.get(&account_id).cloned()
    };

    if revoke_on_epic {
        if let Some(ref mut acc) = removed_acc {
            let _ = auth::revoke_device_auth(&state.http, acc).await;
        }
    }

    let mut vault = state.vault.lock().await;
    vault.accounts.remove(&account_id);
    vault.order.retain(|id| id != &account_id);
    if vault.active_account_id.as_deref() == Some(account_id.as_str()) {
        vault.active_account_id = vault.order.first().cloned();
    }
    state.storage.save_vault(&vault)?;
    state.library_cache.lock().remove(&account_id);
    Ok(AppState::summarize_vault(&vault))
}

#[tauri::command]
pub async fn get_exchange_code(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<ExchangeCodeInfo> {
    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let id = AppState::resolve_target_account_id(&vault, account_id)?;
        let a = vault.accounts[&id].clone();
        (id, a)
    };

    let info = auth::get_exchange_code_info(&state.http, &mut acc).await?;

    let mut vault = state.vault.lock().await;
    vault.accounts.insert(target_id, acc);
    let _ = state.storage.save_vault(&vault);
    Ok(info)
}

#[tauri::command]
pub async fn get_account_tokens(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<AccountTokensBundle> {
    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let id = AppState::resolve_target_account_id(&vault, account_id)?;
        let a = vault.accounts[&id].clone();
        (id, a)
    };

    let bundle = auth::get_account_tokens_bundle(&state.http, &mut acc).await?;

    let mut vault = state.vault.lock().await;
    vault.accounts.insert(target_id, acc);
    let _ = state.storage.save_vault(&vault);
    Ok(bundle)
}

// ── Library & Launching Commands ─────────────────────────────────────────────

#[tauri::command]
pub async fn get_library(
    state: State<'_, AppState>,
    account_id: Option<String>,
    force_refresh: Option<bool>,
) -> Result<Vec<LibraryGame>> {
    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let id = AppState::resolve_target_account_id(&vault, account_id)?;
        let a = vault.accounts[&id].clone();
        (id, a)
    };

    let installed_snapshot = state.installed.lock().clone();
    let settings_snapshot = state.settings.lock().clone();

    if !force_refresh.unwrap_or(false) {
        if let Some(cached) = state.library_cache.lock().get(&target_id).cloned() {
            // Re-check local EGL/Nexus installed app names so newly installed EGL games appear immediately
            let live_installed: HashSet<String> =
                library::collect_all_installed_games(&installed_snapshot, &settings_snapshot)
                    .keys()
                    .map(|k| k.to_ascii_lowercase())
                    .collect();
            let cached_installed: HashSet<String> = cached
                .iter()
                .filter(|g| g.is_installed && !g.install_tags.iter().any(|t| t == "GFP_SaveTheWorldRoot" || t == "GFP_JunoRoot"))
                .map(|g| g.app_name.to_ascii_lowercase())
                .collect();
            if live_installed == cached_installed {
                let mut patched = cached;
                let prefs = state.game_prefs.lock().clone();
                library::apply_game_prefs_to_library(&mut patched, &prefs);
                let detected = state.detected_remote_versions.lock().clone();
                library::overlay_detected_updates_on_library(&mut patched, &detected);
                return Ok(patched);
            }
        }
    }

    let mut games = library::fetch_epic_library(
        &state.http,
        &mut acc,
        &installed_snapshot,
        &settings_snapshot,
    )
    .await?;

    {
        let prefs = state.game_prefs.lock().clone();
        library::apply_game_prefs_to_library(&mut games, &prefs);
        let detected = state.detected_remote_versions.lock().clone();
        library::overlay_detected_updates_on_library(&mut games, &detected);
    }

    // Save updated tokens & library cache
    {
        let mut vault = state.vault.lock().await;
        vault.accounts.insert(target_id.clone(), acc);
        let _ = state.storage.save_vault(&vault);
    }
    state
        .library_cache
        .lock()
        .insert(target_id, games.clone());

    // Pre-warm installed games' high-res hero & dock artwork into RAM + SSD cache
    // so switching games in Konsept C's cinematic dock is instantaneous.
    {
        let mut hero_urls: Vec<String> = Vec::new();
        for g in &games {
            if g.is_installed || g.is_fortnite {
                if let Some(ref u) = g.hero_art_url {
                    hero_urls.push(u.clone());
                }
                if let Some(ref u) = g.wide_art_url {
                    hero_urls.push(u.clone());
                }
            }
        }
        if !hero_urls.is_empty() {
            let img_cache = state.shop_img_cache.clone();
            let dl_ctrl = state.active_download_ctrl.clone();
            tokio::spawn(async move {
                let is_busy: Arc<dyn Fn() -> bool + Send + Sync> =
                    Arc::new(move || dl_ctrl.lock().is_some());
                img_cache.prefetch_urls(hero_urls, is_busy).await;
            });
        }
    }

    // Reclaim temporary working set pages allocated while parsing local manifests
    diagnostics::trim_process_working_set();

    Ok(games)
}

#[tauri::command]
pub async fn import_existing_game(
    state: State<'_, AppState>,
    app_name: String,
    catalog_item_id: String,
    namespace: String,
    title: String,
    install_dir: String,
) -> Result<InstalledGame> {
    let mut game = library::import_existing_game(
        &app_name,
        &catalog_item_id,
        &namespace,
        &title,
        &install_dir,
    )?;

    if state.settings.lock().sync_egl_installed_dat {
        // Only register with official EGL if official EGL doesn't already track this game;
        // never overwrite official EGL's own `.item` / `.mancpn` / `installations.jsonl`.
        let already_in_egl = library::scan_egl_installed_dat()
            .keys()
            .any(|k| k.eq_ignore_ascii_case(&app_name));
        if !already_in_egl {
            let cached_bytes = fs::read(state.storage.manifest_cache_path(&app_name)).ok();
            if let Ok(Some(new_mp)) = library::sync_game_to_egl(&game, cached_bytes.as_deref()) {
                game.manifest_path = Some(new_mp.to_string_lossy().to_string());
            }
        }
    }
    {
        let mut db = state.installed.lock();
        db.games.insert(app_name.clone(), game.clone());
        state.storage.save_installed(&db)?;
    }
    state.library_cache.lock().clear();
    Ok(game)
}

#[tauri::command]
pub async fn uninstall_game(
    state: State<'_, AppState>,
    app_name: String,
    delete_files: bool,
) -> Result<()> {
    // Handle Fortnite add-on cards (Save the World / LEGO Fortnite) safely without deleting Fortnite!
    let addon_tag = artifact_id_to_fortnite_tag(&app_name).or_else(|| {
        if app_name == FORTNITE_STW_TAG {
            Some(FORTNITE_STW_TAG)
        } else if app_name == FORTNITE_LEGO_TAG {
            Some(FORTNITE_LEGO_TAG)
        } else {
            None
        }
    });

    let effective_app = if addon_tag.is_some() {
        "Fortnite"
    } else {
        app_name.as_str()
    };

    // Refuse uninstalling a game while it is running or actively downloading
    {
        let running = state.running_games.lock();
        if running
            .iter()
            .any(|g| g.app_name.eq_ignore_ascii_case(effective_app))
        {
            return Err(LauncherError::Launch(
                "Oyun şu anda çalışıyor. Kaldırmadan önce oyunu kapatın.".into(),
            ));
        }
    }
    {
        let dl = state.active_download_ctrl.lock();
        if let Some((ref active_app, _)) = *dl {
            if active_app.eq_ignore_ascii_case(effective_app) {
                return Err(LauncherError::Download(
                    "Bu oyun için aktif bir indirme/güncelleme sürüyor. Önce indirmeyi iptal edin."
                        .into(),
                ));
            }
        }
    }

    if let Some(tag) = addon_tag {
        let mut fn_game = resolve_installed_game_for_launch(&state, "Fortnite")?;
        let install_dir = PathBuf::from(&fn_game.install_location);
        fn_game.install_tags.retain(|t| t != tag);
        let keep_tags: HashSet<String> = fn_game.install_tags.iter().cloned().collect();

        if let Some(manifest) =
            load_local_installed_manifest(&state.storage, "Fortnite", &install_dir)
        {
            let (new_disk_size, _) = manifest.calculate_sizes_for_tags(&keep_tags);
            if delete_files {
                let tag_owned = tag.to_string();
                let dir_clone = install_dir.clone();
                let keep_clone = keep_tags.clone();
                tokio::task::spawn_blocking(move || {
                    for f in &manifest.files {
                        let belongs_to_removed = f.install_tags.iter().any(|t| t == &tag_owned);
                        let needed_by_remaining = f.install_tags.is_empty()
                            || f.install_tags.iter().any(|t| keep_clone.contains(t));
                        if belongs_to_removed && !needed_by_remaining {
                            if let Ok(p) = crate::epic::manifest::safe_join_install_path(
                                &dir_clone,
                                &f.filename,
                            ) {
                                let _ = fs::remove_file(p);
                            }
                        }
                    }
                    downloader::prune_empty_dirs(&dir_clone);
                })
                .await
                .map_err(|e| LauncherError::Download(format!("Eklenti silme görevi hatası: {e}")))?;
            }
            if new_disk_size > 0 {
                fn_game.install_size = new_disk_size;
            }
        }

        if state.settings.lock().sync_egl_installed_dat {
            let cached_bytes = fs::read(state.storage.manifest_cache_path("Fortnite")).ok();
            if let Ok(Some(new_mp)) = library::sync_game_to_egl(&fn_game, cached_bytes.as_deref()) {
                fn_game.manifest_path = Some(new_mp.to_string_lossy().to_string());
            }
        }
        {
            let mut db = state.installed.lock();
            db.games.insert("Fortnite".to_string(), fn_game);
            state.storage.save_installed(&db)?;
        }
        if let Some(ref api_h) = *state.install_api_handle.lock() {
            api_h.ops_state.lock().installations_rev += 1;
        }
        state.library_cache.lock().clear();
        return Ok(());
    }

    // Resolve the game BEFORE mutating `installed.json` so EGL-imported and auto-detected
    // installations ALSO delete their files cleanly from disk!
    let target_game = resolve_installed_game_for_launch(&state, &app_name)
        .ok()
        .or_else(|| state.installed.lock().games.get(&app_name).cloned());

    if delete_files {
        if let Some(ref game) = target_game {
            let install_path = PathBuf::from(&game.install_location);
            if install_path.is_dir() {
                // Safety guard: never allow deleting a drive root or top-level system folder
                let comp_count = install_path.components().count();
                if comp_count < 3 {
                    return Err(LauncherError::Launch(format!(
                        "Güvenlik nedeniyle bu klasör silinemedi: {}",
                        install_path.display()
                    )));
                }
                let path_clone = install_path.clone();
                tokio::task::spawn_blocking(move || fs::remove_dir_all(&path_clone))
                    .await
                    .map_err(|e| {
                        LauncherError::Download(format!("Silme görevi hatası: {e}"))
                    })?
                    .map_err(|e| {
                        LauncherError::Download(format!(
                            "Oyun dosyaları silinemedi ({}): {}. Oyun veya başka bir program dosyaları kullanıyor olabilir.",
                            install_path.display(),
                            e
                        ))
                    })?;
            }
        }
    }

    {
        let mut db = state.installed.lock();
        db.games.remove(&app_name);
        state.storage.save_installed(&db)?;
    }

    if app_name.eq_ignore_ascii_case("Fortnite") {
        let mut settings = state.settings.lock();
        if let (Some(ref custom), Some(ref game)) = (&settings.custom_fortnite_path, &target_game) {
            if custom.eq_ignore_ascii_case(&game.install_location) {
                settings.custom_fortnite_path = None;
                let _ = state.storage.save_settings(&settings);
            }
        }
    }

    if let Some(pending) = state.storage.load_pending_download() {
        if pending.app_name.eq_ignore_ascii_case(&app_name) {
            state.storage.clear_pending_download();
        }
    }

    let cached_m = state.storage.manifest_cache_path(&app_name);
    let _ = fs::remove_file(cached_m);
    state.manifest_bundle_cache.lock().await.remove(&app_name);
    remove_from_egl_installed_dat(&app_name);
    if let Some(ref game) = target_game {
        let title_clone = game.title.clone();
        let app_clone = game.app_name.clone();
        let _ = tokio::task::spawn_blocking(move || {
            launcher::remove_desktop_shortcut(&title_clone, &app_clone);
        })
        .await;
    }
    if let Some(ref api_h) = *state.install_api_handle.lock() {
        api_h.ops_state.lock().installations_rev += 1;
    }
    state.library_cache.lock().clear();
    Ok(())
}


#[tauri::command]
pub async fn update_game_launch_args(
    state: State<'_, AppState>,
    app_name: String,
    custom_args: String,
) -> Result<()> {
    let cleaned = custom_args.trim().to_string();
    let key = app_name.trim().to_ascii_lowercase();

    // 1. Always persist in `game_prefs.json` under lock so EGL-detected games (e.g. GTA V Enhanced),
    //    uninstalled games, and Nexus-installed games all keep custom launch options permanently!
    {
        let mut prefs = state.game_prefs.lock();
        prefs
            .games
            .entry(key)
            .or_default()
            .custom_launch_args = Some(cleaned.clone());
        state.storage.save_game_prefs(&prefs)?;
    }

    // 2. Also keep `installed.json` & Fortnite default settings in sync when present.
    {
        let mut db = state.installed.lock();
        if let Some((_, game)) = db
            .games
            .iter_mut()
            .find(|(k, _)| k.eq_ignore_ascii_case(&app_name))
        {
            game.custom_launch_args = cleaned.clone();
            state.storage.save_installed(&db)?;
        }
    }
    if app_name.eq_ignore_ascii_case("Fortnite") {
        let mut settings = state.settings.lock();
        settings.default_fortnite_args = cleaned;
        state.storage.save_settings(&settings)?;
    }

    state.library_cache.lock().clear();
    Ok(())
}

#[tauri::command]
pub async fn set_game_preferred_account(
    state: State<'_, AppState>,
    app_name: String,
    account_id: Option<String>,
) -> Result<()> {
    let key = app_name.trim().to_ascii_lowercase();
    let cleaned = account_id.and_then(|s| {
        let t = s.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    });
    {
        let mut prefs = state.game_prefs.lock();
        prefs
            .games
            .entry(key)
            .or_default()
            .preferred_account_id = cleaned;
        state.storage.save_game_prefs(&prefs)?;
    }
    state.library_cache.lock().clear();
    Ok(())
}

fn resolve_preferred_account_override(
    state: &AppState,
    app_name: &str,
    explicit_account_id: Option<String>,
    vault: &AccountVaultData,
) -> Option<String> {
    if explicit_account_id.is_some() {
        return explicit_account_id;
    }
    let key = app_name.trim().to_ascii_lowercase();
    state
        .game_prefs
        .lock()
        .games
        .get(&key)
        .and_then(|p| p.preferred_account_id.clone())
        .filter(|id| vault.accounts.contains_key(id))
}

fn refresh_game_manifest_metadata(mut g: InstalledGame) -> InstalledGame {
    let install_dir = Path::new(&g.install_location);
    if let Some(fresh_mp) = library::resolve_valid_local_manifest_path(
        install_dir,
        &g.app_name,
        g.manifest_path.as_deref(),
    ) {
        g.manifest_path = Some(fresh_mp.to_string_lossy().to_string());
        if let Ok(meta) = crate::epic::manifest::Manifest::parse_meta_from_file(&fresh_mp) {
            if !meta.launch_command.trim().is_empty() {
                g.launch_command = meta.launch_command;
            }
            if !meta.build_version.is_empty()
                && (g.build_version.is_empty() || g.build_version != meta.build_version)
            {
                g.build_version = meta.build_version;
            }
        }
    }
    g
}

fn apply_saved_launch_args(state: &AppState, mut g: InstalledGame) -> InstalledGame {
    let key = g.app_name.trim().to_ascii_lowercase();
    if let Some(saved_args) = state
        .game_prefs
        .lock()
        .games
        .get(&key)
        .and_then(|p| p.custom_launch_args.clone())
    {
        g.custom_launch_args = saved_args;
    }
    g
}

fn resolve_installed_game_for_launch(
    state: &AppState,
    app_name: &str,
) -> Result<InstalledGame> {
    let effective_app = if artifact_id_to_fortnite_tag(app_name).is_some() {
        "Fortnite"
    } else {
        app_name
    };
    if let Some(g) = state
        .installed
        .lock()
        .games
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(effective_app))
        .map(|(_, g)| g.clone())
    {
        if !library::is_xbox_store_install(Path::new(&g.install_location)) {
            let mut refreshed = refresh_game_manifest_metadata(g);
            if refreshed.launch_command.trim().is_empty() {
                let egl = library::scan_egl_installed_dat();
                if let Some((_, egl_g)) = egl
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(effective_app))
                {
                    if !egl_g.launch_command.trim().is_empty() {
                        refreshed.launch_command = egl_g.launch_command.clone();
                    }
                }
            }
            return Ok(apply_saved_launch_args(state, refreshed));
        }
    }
    let egl = library::scan_egl_installed_dat();
    if let Some((_, g)) = egl
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(effective_app))
    {
        if !library::is_xbox_store_install(Path::new(&g.install_location)) {
            return Ok(apply_saved_launch_args(
                state,
                refresh_game_manifest_metadata(g.clone()),
            ));
        }
    }
    if effective_app.eq_ignore_ascii_case("Fortnite") {
        let settings = state.settings.lock().clone();
        if let Some(dir) = library::auto_detect_fortnite_path(&settings) {
            let manifest_path = library::find_egstore_manifest_for_app(&dir, "Fortnite", None)
                .map(|p| p.to_string_lossy().to_string());
            let launch_command = library::extract_local_manifest_launch_command(
                &dir,
                "Fortnite",
                manifest_path.as_deref(),
            )
            .unwrap_or_default();
            return Ok(apply_saved_launch_args(
                state,
                refresh_game_manifest_metadata(InstalledGame {
                    app_name: "Fortnite".into(),
                    catalog_item_id: "4fe75bbc5a674f4f9b356b5c90567da5".into(),
                    namespace: "fn".into(),
                    title: "Fortnite".into(),
                    install_location: dir.to_string_lossy().to_string(),
                    build_version: library::detect_fortnite_build_version(&dir),
                    launch_executable: library::detect_launch_executable("Fortnite", &dir)
                        .unwrap_or_else(|| library::default_launch_exe_for("Fortnite")),
                    launch_command,
                    install_tags: vec![],
                    install_size: library::estimate_fortnite_disk_size(&dir),
                    manifest_path,
                    custom_launch_args: settings.default_fortnite_args,
                    imported_from_egl: true,
                    requires_ot: Some(false),
                    third_party_provider: None,
                }),
            ));
        }
    }
    Err(LauncherError::Launch(format!(
        "{app_name} bu bilgisayarda kurulu olarak bulunamadı. Kütüphaneden indirebilir veya mevcut kurulum klasörünü seçebilirsiniz."
    )))
}

fn persist_resolved_requires_ot(state: &AppState, game: &InstalledGame, prev: Option<bool>) {
    if prev.is_some() && game.third_party_provider.is_none() {
        return;
    }
    let mut updated_for_egl: Option<InstalledGame> = None;
    {
        let mut installed = state.installed.lock();
        let mut changed = false;
        if let Some((_, existing)) = installed
            .games
            .iter_mut()
            .find(|(k, _)| k.eq_ignore_ascii_case(&game.app_name))
        {
            if prev.is_none() && game.requires_ot.is_some() {
                existing.requires_ot = game.requires_ot;
                changed = true;
                if game.requires_ot == Some(true) {
                    updated_for_egl = Some(existing.clone());
                }
            }
            if existing.third_party_provider.is_none() && game.third_party_provider.is_some() {
                existing.third_party_provider = game.third_party_provider.clone();
                changed = true;
            }
        }
        if changed {
            let _ = state.storage.save_installed(&installed);
        }
    }
    if let Some(g) = updated_for_egl {
        if !g.imported_from_egl && state.settings.lock().sync_egl_installed_dat {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = library::sync_game_to_egl(&g, None);
            });
        }
    }
}

#[tauri::command]
pub fn get_third_party_launchers() -> Vec<crate::epic::third_party::ThirdPartyStatus> {
    crate::epic::third_party::detect_all_third_party_statuses()
}

#[tauri::command]
pub async fn get_third_party_overview(
    state: State<'_, AppState>,
) -> Result<crate::epic::third_party::ThirdPartyLaunchersOverview> {
    let launchers = tokio::task::spawn_blocking(
        crate::epic::third_party::detect_all_third_party_statuses,
    )
    .await
    .unwrap_or_default();

    let active_opt = {
        let vault = state.vault.lock().await;
        AppState::resolve_target_account_id(&vault, None)
            .ok()
            .and_then(|id| vault.accounts.get(&id).map(|a| (id, a.clone())))
    };

    let (partner_links, active_account_name, partner_links_checked) = match active_opt {
        Some((id, mut acc)) => {
            let dn = acc.display_name.clone();
            match crate::epic::third_party::fetch_partner_links(&state.http, &mut acc).await {
                Ok(links) => {
                    state.commit_account(id, acc).await;
                    (links, Some(dn), true)
                }
                Err(_) => (Vec::new(), Some(dn), false),
            }
        }
        None => (Vec::new(), None, false),
    };

    Ok(crate::epic::third_party::ThirdPartyLaunchersOverview {
        launchers,
        partner_links,
        active_account_name,
        partner_links_checked,
    })
}

#[tauri::command]
pub fn open_third_party_launcher(provider: String) -> Result<()> {
    let status = crate::epic::third_party::ensure_companion_launcher_running(&provider)?;
    if status.executable_path.is_none() {
        return Err(LauncherError::Launch(format!(
            "{} bulunamadı.",
            status.display_name
        )));
    }
    Ok(())
}

#[tauri::command]
pub async fn launch_third_party_game(
    state: State<'_, AppState>,
    app_name: String,
    provider: String,
    title: String,
    install_location: Option<String>,
) -> Result<String> {
    let prov = crate::epic::third_party::normalize_provider_name(&provider).ok_or_else(|| {
        LauncherError::Launch(format!("Bilinmeyen harici başlatıcı: {provider}"))
    })?;
    let status = crate::epic::third_party::ensure_companion_launcher_ready(&prov, 4000).await?;
    let install_path = install_location.as_deref().map(Path::new);

    match prov.as_str() {
        crate::epic::third_party::PROVIDER_UBISOFT => {
            if let Some((product_id, _)) = crate::epic::third_party::find_ubisoft_game_install(
                install_path,
                &title,
                &app_name,
            ) {
                if let Some(uri) = crate::epic::third_party::build_ubisoft_launch_uri(&product_id) {
                    crate::epic::third_party::open_protocol_uri(&uri)?;
                    state.console.success(
                        "launch",
                        format!("{title} Ubisoft Connect üzerinden başlatıldı"),
                        Some(uri),
                    );
                    return Ok(format!(
                        "{title} Ubisoft Connect üzerinden başlatıldı."
                    ));
                }
            }
            state.console.info(
                "launch",
                format!("{title} için Ubisoft Connect açıldı"),
                Some("Oyun Ubisoft kütüphanesinde yerel olarak bulunamadı; hesap bağlantısı gerekebilir.".into()),
            );
            Ok(format!(
                "Ubisoft Connect açıldı. {title} oyununu doğrudan Ubisoft kütüphanenizden yükleyip başlatabilirsiniz (Epic hesabınızın bağlı olması gerekir)."
            ))
        }
        crate::epic::third_party::PROVIDER_EA => {
            if let Some(cid) = crate::epic::third_party::find_ea_game_content_id(
                install_path,
                &title,
                &app_name,
            ) {
                let exchange_code = {
                    let active_opt = {
                        let vault = state.vault.lock().await;
                        AppState::resolve_target_account_id(&vault, None)
                            .ok()
                            .and_then(|id| vault.accounts.get(&id).map(|a| (id, a.clone())))
                    };
                    if let Some((id, mut acc)) = active_opt {
                        let code = crate::epic::auth::get_launcher_exchange_code(&state.http, &mut acc)
                            .await
                            .ok();
                        state.commit_account(id, acc).await;
                        code
                    } else {
                        None
                    }
                };
                if let Some(uri) = crate::epic::third_party::build_ea_launch_uri_with_auth(
                    &cid,
                    exchange_code.as_deref(),
                    Some(&app_name),
                ) {
                    let safe_log_uri = crate::epic::third_party::build_ea_launch_uri(&cid)
                        .unwrap_or_default();
                    if crate::epic::third_party::open_protocol_uri(&uri).is_err() {
                        if let Some(fb) = crate::epic::third_party::build_ea_origin_uri(&cid) {
                            crate::epic::third_party::open_protocol_uri(&fb)?;
                        }
                    }
                    state.console.success(
                        "launch",
                        format!(
                            "{title} EA App üzerinden başlatıldı{}",
                            if exchange_code.is_some() {
                                " (Epic authCode ile)"
                            } else {
                                ""
                            }
                        ),
                        Some(safe_log_uri),
                    );
                    return Ok(format!("{title} EA App üzerinden başlatıldı."));
                }
            }
            state.console.info(
                "launch",
                format!("{title} için {} açıldı", status.display_name),
                Some("Oyun EA contentID bulunamadı; EA App kütüphanesinden açabilirsiniz.".into()),
            );
            Ok(format!(
                "{} açıldı. {title} oyununu doğrudan {} üzerinden yükleyip başlatabilirsiniz (Epic hesabınızın bağlı olması gerekir).",
                status.display_name, status.display_name
            ))
        }
        crate::epic::third_party::PROVIDER_ROCKSTAR => Ok(format!(
            "Rockstar Games Launcher açıldı. {title} oyununu kuruluysa Nexus üzerinden doğrudan başlatabilirsiniz."
        )),
        _ => Ok(format!("{} açıldı.", status.display_name)),
    }
}

#[tauri::command]
pub async fn launch_game(
    app: AppHandle,
    state: State<'_, AppState>,
    app_name: String,
    account_id: Option<String>,
    extra_args: Option<String>,
) -> Result<RunningGameInfo> {
    let mut game = match resolve_installed_game_for_launch(&state, &app_name) {
        Ok(g) => g,
        Err(e) => {
            state.console.error(
                "launch",
                format!("{app_name} kurulumu bulunamadı"),
                Some(e.to_string()),
            );
            return Err(e);
        }
    };
    let prev_requires_ot = game.requires_ot;
    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let effective_req =
            resolve_preferred_account_override(&state, &game.app_name, account_id, &vault);
        let id = match AppState::resolve_target_account_id(&vault, effective_req) {
            Ok(i) => i,
            Err(e) => {
                state.console.error(
                    "auth",
                    format!("{} için aktif Epic hesabı çözülemedi", game.title),
                    Some(e.to_string()),
                );
                return Err(e);
            }
        };
        let a = vault.accounts[&id].clone();
        (id, a)
    };

    let settings_args = if app_name.eq_ignore_ascii_case("Fortnite") {
        // Free 100% of 3D sidecar RAM and release Fortnite Pak file handles before launching Fortnite
        state.viewer3d.stop_sidecar();
        let s = state.settings.lock().default_fortnite_args.clone();
        if s.trim().is_empty() || s.trim() == game.custom_launch_args.trim() {
            None
        } else {
            Some(s)
        }
    } else {
        None
    };

    let merged_extra = match (settings_args, extra_args) {
        (Some(a), Some(b)) => Some(format!("{a} {b}")),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };

    let install_api_path = if state.settings.lock().enable_eglv2_install_api {
        state
            .install_api_handle
            .lock()
            .as_ref()
            .map(|h| h.api_json_path.clone())
    } else {
        None
    };

    let launch_wall_time = std::time::SystemTime::now();
    let (info, mut child) = launcher::launch_game_process(
        &state.http,
        &mut acc,
        &mut game,
        merged_extra.as_deref(),
        install_api_path.as_deref(),
        Some(state.storage.base_dir.as_path()),
        Some(state.console.as_ref()),
    )
    .await?;

    persist_resolved_requires_ot(&state, &game, prev_requires_ot);

    // Save refreshed tokens & record launch timestamp
    {
        let mut vault = state.vault.lock().await;
        vault.accounts.insert(target_id, acc);
        let _ = state.storage.save_vault(&vault);
    }
    {
        let mut prefs = state.game_prefs.lock();
        let key = game.app_name.trim().to_ascii_lowercase();
        prefs.games.entry(key).or_default().last_played_at = Some(info.started_at.clone());
        let _ = state.storage.save_game_prefs(&prefs);
    }

    state.running_games.lock().push(info.clone());

    if game.app_name.eq_ignore_ascii_case("Fortnite") {
        state.fortnite_presence.pause_for_game_launch(&info.account_id);
    }

    // Watch child process exit on a background blocking thread, persist playtime,
    // and auto-diagnose Fortnite crashes directly into the Error Console.
    let running_ref = state.running_games.clone();
    let prefs_ref = state.game_prefs.clone();
    let cache_ref = state.library_cache.clone();
    let storage_ref = state.storage.clone();
    let console_ref = state.console.clone();
    let presence_ref = state.fortnite_presence.clone();
    let http_ref = state.http.clone();
    let info_clone = info.clone();
    let app_clone = app.clone();
    let started_instant = std::time::Instant::now();
    tokio::task::spawn_blocking(move || {
        let exit_status = child.wait().ok();
        let exit_code = exit_status.and_then(|s| s.code());
        let elapsed_secs = started_instant.elapsed().as_secs();
        if elapsed_secs >= 1 {
            let mut prefs = prefs_ref.lock();
            let key = info_clone.app_name.trim().to_ascii_lowercase();
            let entry = prefs.games.entry(key).or_default();
            entry.total_playtime_secs = entry.total_playtime_secs.saturating_add(elapsed_secs);
            if storage_ref.save_game_prefs(&prefs).is_ok() {
                cache_ref.lock().clear();
            }
        }
        running_ref.lock().retain(|g| g.pid != info_clone.pid);

        let is_fortnite = info_clone.app_name.eq_ignore_ascii_case("Fortnite");
        if is_fortnite {
            presence_ref.resume_after_game_exit(http_ref, &info_clone.account_id);
        }
        let suspicious_exit = exit_code.is_some_and(|c| c != 0) || (is_fortnite && elapsed_secs < 90);
        if is_fortnite && suspicious_exit {
            // Give Fortnite's CrashReportClient a moment to flush CrashContext.runtime-xml
            std::thread::sleep(std::time::Duration::from_millis(1600));
            if let Some(diag) = diagnostics::inspect_latest_fortnite_crash(Some(launch_wall_time)) {
                let mut detail_lines = vec![
                    format!("Çıkış Kodu: {:?} | Süre: {} sn", exit_code, elapsed_secs),
                    format!("Crash Klasörü: {}", diag.crash_dir_name),
                    format!("Hata: {}", diag.error_message),
                ];
                if let Some(ref bv) = diag.build_version {
                    detail_lines.push(format!("Build: {bv}"));
                }
                if let Some(ref cmd) = diag.redacted_command_line {
                    detail_lines.push(format!("Komut Satırı: {cmd}"));
                }
                if !diag.key_log_lines.is_empty() {
                    detail_lines.push("Önemli Log Satırları:".to_string());
                    for l in &diag.key_log_lines {
                        detail_lines.push(format!("  • {l}"));
                    }
                }
                console_ref.error("crash", diag.summary_tr.clone(), Some(detail_lines.join("\n")));
                let _ = app_clone.emit("game-crash-detected", &diag);
            } else if let Some(code) = exit_code.filter(|&c| c != 0) {
                console_ref.warn(
                    "launch",
                    format!(
                        "{} beklenmedik çıkış koduyla kapandı (kod: {code}, süre: {elapsed_secs} sn)",
                        info_clone.title
                    ),
                    Some("Fortnite CrashReporter raporu oluşmadı. Easy Anti-Cheat veya antivirüs engellemiş olabilir.".into()),
                );
            }
        } else {
            console_ref.info(
                "launch",
                format!(
                    "{} kapandı (süre: {} sn, kod: {:?})",
                    info_clone.title, elapsed_secs, exit_code
                ),
                None,
            );
        }

        let _ = app_clone.emit("game-exited", info_clone);
    });

    Ok(info)
}

#[tauri::command]
pub async fn stop_game(
    app: AppHandle,
    state: State<'_, AppState>,
    app_name: String,
) -> Result<()> {
    let matches: Vec<RunningGameInfo> = {
        let running = state.running_games.lock();
        running
            .iter()
            .filter(|g| g.app_name.eq_ignore_ascii_case(&app_name))
            .cloned()
            .collect()
    };

    if matches.is_empty() {
        return Ok(());
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        for g in &matches {
            let pid_str = g.pid.to_string();
            let _ = std::process::Command::new("taskkill.exe")
                .args(["/PID", &pid_str, "/T", "/F"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
    }

    {
        let mut running = state.running_games.lock();
        running.retain(|g| !g.app_name.eq_ignore_ascii_case(&app_name));
    }

    for g in matches {
        let _ = app.emit("game-exited", g);
    }

    Ok(())
}

#[tauri::command]
pub async fn generate_launch_cmd(
    state: State<'_, AppState>,
    app_name: Option<String>,
    account_id: Option<String>,
    extra_args: Option<String>,
) -> Result<LaunchCommandPreview> {
    let target_app = app_name.unwrap_or_else(|| "Fortnite".into());
    let game_opt = resolve_installed_game_for_launch(&state, &target_app).ok();
    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let effective_req =
            resolve_preferred_account_override(&state, &target_app, account_id, &vault);
        let id = AppState::resolve_target_account_id(&vault, effective_req)?;
        let a = vault.accounts[&id].clone();
        (id, a)
    };

    let custom = extra_args.unwrap_or_else(|| {
        if target_app.eq_ignore_ascii_case("Fortnite") {
            state.settings.lock().default_fortnite_args.clone()
        } else {
            String::new()
        }
    });

    let preview =
        launcher::generate_cmd_launch_preview(&state.http, &mut acc, game_opt.as_ref(), &custom)
            .await?;

    {
        let mut vault = state.vault.lock().await;
        vault.accounts.insert(target_id, acc);
        let _ = state.storage.save_vault(&vault);
    }
    Ok(preview)
}

#[tauri::command]
pub async fn get_running_games(state: State<'_, AppState>) -> Result<Vec<RunningGameInfo>> {
    Ok(state.running_games.lock().clone())
}

#[tauri::command]
pub async fn open_install_folder(path: String) -> Result<()> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(LauncherError::Launch(format!("Klasör bulunamadı: {path}")));
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer.exe").arg(&path).spawn();
    }
    Ok(())
}

// ── Chunk-Level Delta Install / Update / Verify Commands ─────────────────────

/// Fetches the remote Epic CDN manifest bundle for `app_name`, automatically trying:
/// 1) the game's pinned preferred account (from `game_prefs.json`),
/// 2) the currently active account,
/// 3) any remaining valid accounts in the vault (so EGL games owned on a secondary account such as
///    GTA V can be analyzed and auto-updated seamlessly without manually switching accounts).
async fn fetch_remote_manifest_any_account(
    state: &AppState,
    namespace: &str,
    catalog_item_id: &str,
    app_name: &str,
) -> Result<RemoteManifestBundle> {
    let preferred_id = state
        .game_prefs
        .lock()
        .games
        .get(&app_name.to_ascii_lowercase())
        .and_then(|e| e.preferred_account_id.clone());
    let candidates: Vec<(String, StoredAccount)> = {
        let vault = state.vault.lock().await;
        let mut seen: HashSet<String> = HashSet::new();
        let mut list: Vec<(String, StoredAccount)> = Vec::new();
        let mut push_id = |id: &str| {
            if seen.insert(id.to_string()) {
                if let Some(a) = vault.accounts.get(id) {
                    if a.session_valid {
                        list.push((id.to_string(), a.clone()));
                    }
                }
            }
        };
        if let Some(ref pid) = preferred_id {
            push_id(pid);
        }
        if let Ok(active_id) = AppState::resolve_target_account_id(&vault, None) {
            push_id(&active_id);
        }
        for id in &vault.order {
            push_id(id);
        }
        list
    };

    if candidates.is_empty() {
        return Err(LauncherError::AccountNotFound(
            "Aktif Epic hesabı bulunamadı.".into(),
        ));
    }

    let mut last_err: Option<LauncherError> = None;
    for (acc_id, mut acc) in candidates {
        match fetch_remote_manifest(
            &state.http,
            &mut acc,
            namespace,
            catalog_item_id,
            app_name,
        )
        .await
        {
            Ok(bundle) => {
                state.commit_account(acc_id, acc).await;
                return Ok(bundle);
            }
            Err(err) => {
                state.commit_account(acc_id, acc).await;
                last_err = Some(err);
            }
        }
    }

    Err(last_err.unwrap_or_else(|| {
        LauncherError::AccountNotFound("Aktif Epic hesabı bulunamadı.".into())
    }))
}

#[tauri::command]
pub async fn analyze_install(
    state: State<'_, AppState>,
    namespace: String,
    catalog_item_id: String,
    app_name: String,
    title: String,
    install_dir: String,
    selected_tags: Option<Vec<String>>,
) -> Result<InstallAnalysis> {
    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let id = AppState::resolve_target_account_id(&vault, None)?;
        let a = vault.accounts[&id].clone();
        (id, a)
    };

    let prev_tags = state
        .installed
        .lock()
        .games
        .get(&app_name)
        .map(|g| g.install_tags.clone());

    // Reuse cached manifest bundle when user just toggles SDL components in the modal (instant recalculation!),
    // otherwise resolve across linked accounts so games owned by a secondary account work too.
    let cached_bundle = if selected_tags.is_some() {
        state
            .manifest_bundle_cache
            .lock()
            .await
            .get(&app_name)
            .cloned()
    } else {
        None
    };
    let resolved_bundle = match cached_bundle {
        Some(b) => b,
        None => {
            fetch_remote_manifest_any_account(&state, &namespace, &catalog_item_id, &app_name)
                .await?
        }
    };

    let (analysis, bundle) = downloader::analyze_game_install(
        &state.http,
        &state.storage,
        &mut acc,
        &namespace,
        &catalog_item_id,
        &app_name,
        &title,
        Path::new(&install_dir),
        selected_tags,
        prev_tags.as_deref(),
        Some(resolved_bundle),
    )
    .await?;

    {
        let mut vault = state.vault.lock().await;
        vault.accounts.insert(target_id, acc);
        let _ = state.storage.save_vault(&vault);
    }
    state
        .manifest_bundle_cache
        .lock()
        .await
        .insert(app_name, bundle);

    Ok(analysis)
}

/// Shared worker spawner used by manual Install/Update, background Auto-Update, startup Resume,
/// and in-game Install API requests (LEGO Fortnite / Save the World).
#[allow(clippy::too_many_arguments)]
fn spawn_download_job(
    app: AppHandle,
    state: &AppState,
    mut bundle: RemoteManifestBundle,
    namespace: String,
    catalog_item_id: String,
    app_name: String,
    title: String,
    install_dir: String,
    selected_tags: Vec<String>,
    display_totals: Option<(u64, u64, usize)>,
    ingame_op_id: Option<String>,
    verify_hashes: bool,
    create_desktop_shortcut: bool,
) -> Result<()> {
    let settings = state.settings.lock().clone();
    let ctrl = DownloadController::new(settings.speed_limit_mbps);
    {
        let mut guard = state.active_download_ctrl.lock();
        if let Some((ref active_app, _)) = *guard {
            return Err(LauncherError::Download(format!(
                "Şu anda zaten aktif bir indirme var ({active_app}). Önce onu tamamlayın veya iptal edin."
            )));
        }
        *guard = Some((app_name.clone(), ctrl.clone()));
    }

    let cdn_http = state.cdn_http.clone();
    let storage = state.storage.clone();
    let install_path = PathBuf::from(&install_dir);
    let active_ctrl_ref = state.active_download_ctrl.clone();
    let latest_ev_ref = state.latest_download_event.clone();
    let installed_ref = state.installed.clone();
    let lib_cache_ref = state.library_cache.clone();
    let game_prefs_ref = state.game_prefs.clone();
    let detected_updates_ref = state.detected_remote_versions.clone();
    let install_api_ref = state.install_api_handle.clone();
    let discord_rpc_ref = state.discord_rpc.clone();
    let remote_ctrl_ref = state.remote_control.clone();
    let app_clone = app.clone();

    let app_name_c = app_name.clone();
    let title_c = title.clone();

    tokio::spawn(async move {
        let initial_ev = DownloadProgressEvent {
            app_name: app_name_c.clone(),
            title: title_c.clone(),
            phase: "analyzing".into(),
            status_text: if verify_hashes {
                "Bozuk ve eksik dosyalar taranıyor...".into()
            } else {
                "Delta fark analizi hazırlanıyor...".into()
            },
            downloaded_bytes: 0,
            total_download_bytes: 0,
            written_bytes: 0,
            total_write_bytes: 0,
            reused_bytes: 0,
            download_speed_bps: 0,
            disk_speed_bps: 0,
            eta_seconds: None,
            completed_files: 0,
            total_files: 0,
            current_file: String::new(),
            is_paused: false,
            error: None,
        };
        *latest_ev_ref.lock() = Some(initial_ev.clone());
        let _ = app_clone.emit("download-progress", initial_ev);
        discord_rpc_ref.bump();
        remote_ctrl_ref.notify_state_changed(true);

        let tag_set: HashSet<String> = selected_tags.iter().cloned().collect();
        let old_manifest = load_local_installed_manifest(&storage, &app_name_c, &install_path);
        if let Some(ref old_m) = old_manifest {
            let old_bid = old_m.meta.build_id.as_str();
            if !old_bid.is_empty()
                && old_bid != bundle.manifest.meta.build_id
                && bundle.delta_merged_from.as_deref() != Some(old_bid)
            {
                if let Some(merged) = downloader::fetch_and_merge_delta_manifest(
                    &cdn_http,
                    &bundle.mirrors,
                    &bundle.manifest,
                    old_bid,
                )
                .await
                {
                    bundle.manifest = merged;
                    bundle.delta_merged_from = Some(old_bid.to_string());
                }
            }
        }
        let plan_res = if verify_hashes {
            let m_clone = bundle.manifest.clone();
            let old_clone = old_manifest.clone();
            let path_clone = install_path.clone();
            let tags_clone = tag_set.clone();
            tokio::task::spawn_blocking(move || {
                compute_delta_plan(&m_clone, old_clone.as_ref(), &path_clone, &tags_clone, true)
            })
            .await
            .map_err(|e| LauncherError::Download(format!("Onarım analiz hatası: {e}")))
            .and_then(|r| r)
        } else {
            compute_delta_plan(
                &bundle.manifest,
                old_manifest.as_ref(),
                &install_path,
                &tag_set,
                false,
            )
        };

        let mut download_succeeded = false;
        match plan_res {
            Ok(plan) => {
                // Guard against starting an install/update onto a genuinely full drive.
                // Note: `disk_write_bytes` already excludes unchanged files that are on disk;
                // subtracting `reused_bytes` leaves only net new bytes plus peak `.nexus_tmp` scratch.
                if let Some(free) = downloader::get_available_disk_space(&install_path) {
                    let needed = if plan.is_update {
                        plan.peak_extra_disk_bytes
                            .max(plan.disk_write_bytes.saturating_sub(plan.reused_bytes))
                    } else {
                        plan.disk_write_bytes
                    };
                    if needed > 0 && free < needed {
                        let msg = format!(
                            "Diskte yeterli boş alan yok (Gerekli: {:.2} GB, Boş: {:.2} GB).",
                            needed as f64 / (1024.0 * 1024.0 * 1024.0),
                            free as f64 / (1024.0 * 1024.0 * 1024.0),
                        );
                        let fail_ev = DownloadProgressEvent {
                            app_name: app_name_c.clone(),
                            title: title_c.clone(),
                            phase: "failed".into(),
                            status_text: msg.clone(),
                            downloaded_bytes: 0,
                            total_download_bytes: plan.download_bytes,
                            written_bytes: 0,
                            total_write_bytes: plan.disk_write_bytes,
                            reused_bytes: plan.reused_bytes,
                            download_speed_bps: 0,
                            disk_speed_bps: 0,
                            eta_seconds: None,
                            completed_files: 0,
                            total_files: plan.files_to_write.len(),
                            current_file: String::new(),
                            is_paused: false,
                            error: Some(msg),
                        };
                        *latest_ev_ref.lock() = Some(fail_ev.clone());
                        let _ = app_clone.emit("download-progress", fail_ev);
                        if let (Some(ref op_id), Some(ref api_h)) =
                            (&ingame_op_id, install_api_ref.lock().as_ref())
                        {
                            api_h.ops_state.lock().mark_finished(
                                op_id,
                                "Error",
                                Some("insufficient_space".into()),
                            );
                        }
                        *active_ctrl_ref.lock() = None;
                        discord_rpc_ref.bump();
                        return;
                    }
                }

                // Persist pending download state so closing/crashing/rebooting automatically resumes!
                let (orig_dl, orig_wr, orig_files) = display_totals.unwrap_or((
                    plan.download_bytes,
                    plan.disk_write_bytes,
                    plan.files_to_write.len(),
                ));
                let _ = storage.save_pending_download(&PendingDownloadState {
                    app_name: app_name_c.clone(),
                    catalog_item_id: catalog_item_id.clone(),
                    namespace: namespace.clone(),
                    title: title_c.clone(),
                    install_dir: install_dir.clone(),
                    selected_tags: selected_tags.clone(),
                    original_total_download_bytes: orig_dl,
                    original_total_write_bytes: orig_wr,
                    original_total_files: orig_files,
                    create_desktop_shortcut,
                });

                // Immediately publish real total sizes before execute_delta_plan begins
                let pre_ev = DownloadProgressEvent {
                    app_name: app_name_c.clone(),
                    title: title_c.clone(),
                    phase: "staging".into(),
                    status_text: "İndirme başlatılıyor...".into(),
                    downloaded_bytes: orig_dl.saturating_sub(plan.download_bytes),
                    total_download_bytes: orig_dl.max(plan.download_bytes),
                    written_bytes: orig_wr.saturating_sub(plan.disk_write_bytes),
                    total_write_bytes: orig_wr.max(plan.disk_write_bytes),
                    reused_bytes: plan.reused_bytes,
                    download_speed_bps: 0,
                    disk_speed_bps: 0,
                    eta_seconds: None,
                    completed_files: orig_files.saturating_sub(plan.files_to_write.len()),
                    total_files: orig_files.max(plan.files_to_write.len()),
                    current_file: String::new(),
                    is_paused: false,
                    error: None,
                };
                *latest_ev_ref.lock() = Some(pre_ev.clone());
                let _ = app_clone.emit("download-progress", pre_ev);

                let latest_ref_inner = latest_ev_ref.clone();
                let remote_ctrl_inner = remote_ctrl_ref.clone();
                let app_emit = app_clone.clone();
                let res = execute_delta_plan(
                    &cdn_http,
                    &storage,
                    &bundle,
                    &plan,
                    &app_name_c,
                    &catalog_item_id,
                    &namespace,
                    &title_c,
                    &install_path,
                    &selected_tags,
                    settings.max_download_workers,
                    settings.sync_egl_installed_dat,
                    Some((orig_dl, orig_wr, orig_files)),
                    &ctrl,
                    |ev| {
                        let urgent = matches!(
                            ev.phase.as_str(),
                            "paused" | "completed" | "failed" | "cancelled"
                        );
                        *latest_ref_inner.lock() = Some(ev.clone());
                        let _ = app_emit.emit("download-progress", ev);
                        remote_ctrl_inner.notify_state_changed(urgent);
                    },
                )
                .await;

                match res {
                    Ok(installed_game) => {
                        download_succeeded = true;
                        storage.clear_pending_download();
                        detected_updates_ref
                            .lock()
                            .remove(&app_name_c.to_ascii_lowercase());
                        if let Ok(mut db) = storage.load_installed() {
                            let mut prev_args = db
                                .games
                                .get(&app_name_c)
                                .map(|g| g.custom_launch_args.clone())
                                .unwrap_or_default();
                            if prev_args.is_empty() {
                                if let Some(pref_args) = game_prefs_ref
                                    .lock()
                                    .games
                                    .get(&app_name_c.to_ascii_lowercase())
                                    .and_then(|e| e.custom_launch_args.clone())
                                {
                                    prev_args = pref_args;
                                }
                            }
                            let mut final_game = installed_game;
                            final_game.custom_launch_args = prev_args;
                            db.games.insert(app_name_c.clone(), final_game.clone());
                            let _ = storage.save_installed(&db);
                            *installed_ref.lock() = db;
                            lib_cache_ref.lock().clear();
                            if create_desktop_shortcut {
                                let g_for_lnk = final_game.clone();
                                let _ = tokio::task::spawn_blocking(move || {
                                    let _ = launcher::create_desktop_shortcut(&g_for_lnk);
                                })
                                .await;
                            }
                            if let Some(ref api_h) = install_api_ref.lock().as_ref() {
                                let mut ops = api_h.ops_state.lock();
                                if let Some(ref op_id) = ingame_op_id {
                                    ops.mark_finished(op_id, "Success", None);
                                } else {
                                    ops.installations_rev += 1;
                                }
                            }
                            let _ = app_clone.emit("install-completed", final_game);
                        }
                    }
                    Err(LauncherError::Cancelled) => {
                        storage.clear_pending_download();
                        if let (Some(ref op_id), Some(ref api_h)) =
                            (&ingame_op_id, install_api_ref.lock().as_ref())
                        {
                            api_h.ops_state.lock().mark_finished(op_id, "Cancelled", None);
                        }
                    }
                    Err(err) => {
                        let is_perm_err = match &err {
                            LauncherError::Io(io_e) => {
                                io_e.kind() == std::io::ErrorKind::PermissionDenied
                            }
                            LauncherError::Download(msg) => msg.contains("yazma izni yok"),
                            _ => false,
                        };
                        if is_perm_err {
                            storage.clear_pending_download();
                        }
                        let err_msg = if matches!(
                            &err,
                            LauncherError::Io(io_e)
                                if io_e.kind() == std::io::ErrorKind::PermissionDenied
                        ) {
                            format!(
                                "Klasöre yazma izni yok ({}). Farklı bir kurulum klasörü seçin.",
                                install_path.display()
                            )
                        } else {
                            err.to_string()
                        };

                        // Guarantee the UI ALWAYS receives a terminal `failed` event even if
                        // `execute_delta_plan` failed early (e.g. `create_dir_all` PermissionDenied).
                        let already_terminal = latest_ev_ref
                            .lock()
                            .as_ref()
                            .map(|ev| ev.phase == "failed" || ev.phase == "cancelled")
                            .unwrap_or(false);
                        if !already_terminal {
                            let fail_ev = DownloadProgressEvent {
                                app_name: app_name_c.clone(),
                                title: title_c.clone(),
                                phase: "failed".into(),
                                status_text: err_msg.clone(),
                                downloaded_bytes: 0,
                                total_download_bytes: orig_dl.max(plan.download_bytes),
                                written_bytes: 0,
                                total_write_bytes: orig_wr.max(plan.disk_write_bytes),
                                reused_bytes: plan.reused_bytes,
                                download_speed_bps: 0,
                                disk_speed_bps: 0,
                                eta_seconds: None,
                                completed_files: 0,
                                total_files: orig_files.max(plan.files_to_write.len()),
                                current_file: String::new(),
                                is_paused: false,
                                error: Some(err_msg),
                            };
                            *latest_ev_ref.lock() = Some(fail_ev.clone());
                            let _ = app_clone.emit("download-progress", fail_ev);
                        }

                        if let (Some(ref op_id), Some(ref api_h)) =
                            (&ingame_op_id, install_api_ref.lock().as_ref())
                        {
                            api_h.ops_state.lock().mark_finished(
                                op_id,
                                "Error",
                                Some("io_failed".into()),
                            );
                        }
                    }
                }
            }
            Err(e) => {
                let fail_ev = DownloadProgressEvent {
                    app_name: app_name_c.clone(),
                    title: title_c.clone(),
                    phase: "failed".into(),
                    status_text: e.to_string(),
                    downloaded_bytes: 0,
                    total_download_bytes: 0,
                    written_bytes: 0,
                    total_write_bytes: 0,
                    reused_bytes: 0,
                    download_speed_bps: 0,
                    disk_speed_bps: 0,
                    eta_seconds: None,
                    completed_files: 0,
                    total_files: 0,
                    current_file: String::new(),
                    is_paused: false,
                    error: Some(e.to_string()),
                };
                *latest_ev_ref.lock() = Some(fail_ev.clone());
                let _ = app_clone.emit("download-progress", fail_ev);
                if let (Some(ref op_id), Some(ref api_h)) =
                    (&ingame_op_id, install_api_ref.lock().as_ref())
                {
                    api_h.ops_state.lock().mark_finished(
                        op_id,
                        "Error",
                        Some("manifest_parse_failed".into()),
                    );
                }
            }
        }

        *active_ctrl_ref.lock() = None;
        discord_rpc_ref.bump();
        remote_ctrl_ref.notify_state_changed(true);

        // If another installed game also had an update waiting in line, kick off a follow-up check
        // right away instead of making the user wait for the next 90-second background tick.
        if download_succeeded && (settings.auto_update_all_games || settings.auto_update_fortnite) {
            let app_next = app_clone.clone();
            tauri::async_runtime::spawn(async move {
                use tauri::Manager;
                tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                let st = app_next.state::<AppState>();
                let _ = perform_update_check(&app_next, &st, false).await;
            });
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn start_install_or_update(
    app: AppHandle,
    state: State<'_, AppState>,
    namespace: String,
    catalog_item_id: String,
    app_name: String,
    title: String,
    install_dir: String,
    selected_tags: Vec<String>,
    create_desktop_shortcut: Option<bool>,
) -> Result<()> {
    // Reject if another download is currently active
    {
        let guard = state.active_download_ctrl.lock();
        if let Some((ref active_app, _)) = *guard {
            return Err(LauncherError::Download(format!(
                "Şu anda zaten aktif bir indirme var ({active_app}). Önce onu tamamlayın veya iptal edin."
            )));
        }
    }

    // Pre-flight write permission check so UAC-protected paths like `C:\Program Files` fail
    // immediately inside the Install modal with a clear message instead of stalling later.
    if !crate::storage::can_write_to_dir(Path::new(&install_dir)) {
        return Err(LauncherError::Download(format!(
            "Seçili klasöre yazma izni yok ({install_dir}). C:\\Program Files yönetici izni gerektirir; lütfen yazılabilir bir klasör seçin (ör. {}).",
            crate::storage::preferred_default_install_dir()
        )));
    }

    // Grab cached manifest bundle or fetch fresh
    let bundle = {
        let cached = state
            .manifest_bundle_cache
            .lock()
            .await
            .get(&app_name)
            .cloned();
        if let Some(b) = cached {
            b
        } else {
            fetch_remote_manifest_any_account(&state, &namespace, &catalog_item_id, &app_name)
                .await?
        }
    };

    // Preserve original totals if user manually restarts an interrupted install of the same game
    let prev_pending = state
        .storage
        .load_pending_download()
        .filter(|p| p.app_name == app_name && p.install_dir == install_dir)
        .map(|p| {
            (
                p.original_total_download_bytes,
                p.original_total_write_bytes,
                p.original_total_files,
            )
        });

    let is_fresh_install = resolve_installed_game_for_launch(&state, &app_name).is_err();
    let make_shortcut = create_desktop_shortcut.unwrap_or(is_fresh_install);

    spawn_download_job(
        app,
        &state,
        bundle,
        namespace,
        catalog_item_id,
        app_name,
        title,
        install_dir,
        selected_tags,
        prev_pending,
        None,
        false,
        make_shortcut,
    )
}

/// Runs Epic's lightweight `Batch App Info` check for ALL installed games across linked accounts.
/// When `settings.auto_update_all_games` (default ON) or `settings.auto_update_fortnite` is enabled,
/// automatically starts delta updates for any non-running installed game without restarting!
pub async fn perform_update_check(
    app: &AppHandle,
    state: &AppState,
    respect_throttle: bool,
) -> Result<Vec<UpdateAvailableInfo>> {
    if respect_throttle {
        let guard = state.last_update_check.lock();
        if let Some(last) = *guard {
            if last.elapsed() < std::time::Duration::from_secs(20) {
                return Ok(vec![]);
            }
        }
    }
    *state.last_update_check.lock() = Some(std::time::Instant::now());

    let mut accounts_snapshot: Vec<StoredAccount> = {
        let vault = state.vault.lock().await;
        let mut seen: HashSet<String> = HashSet::new();
        let mut list: Vec<StoredAccount> = Vec::new();
        if let Ok(active_id) = AppState::resolve_target_account_id(&vault, None) {
            if let Some(a) = vault.accounts.get(&active_id) {
                if a.session_valid && seen.insert(active_id) {
                    list.push(a.clone());
                }
            }
        }
        for id in &vault.order {
            if seen.insert(id.clone()) {
                if let Some(a) = vault.accounts.get(id) {
                    if a.session_valid {
                        list.push(a.clone());
                    }
                }
            }
        }
        list
    };
    if accounts_snapshot.is_empty() {
        return Ok(vec![]);
    }

    let installed_snapshot = state.installed.lock().clone();
    let settings_snapshot = state.settings.lock().clone();

    let updates = library::check_installed_updates_multi_account(
        &state.http,
        &mut accounts_snapshot,
        &installed_snapshot,
        &settings_snapshot,
    )
    .await?;

    {
        let mut vault = state.vault.lock().await;
        for acc in accounts_snapshot {
            if vault.accounts.contains_key(&acc.account_id) {
                vault.accounts.insert(acc.account_id.clone(), acc);
            }
        }
        let _ = state.storage.save_vault(&vault);
    }

    // Keep detected remote versions map strictly synced with live results
    {
        let mut det = state.detected_remote_versions.lock();
        det.clear();
        for u in &updates {
            det.insert(u.app_name.to_ascii_lowercase(), u.remote_build_version.clone());
        }
    }

    if updates.is_empty() {
        return Ok(updates);
    }

    // Clear library cache so UI immediately reflects `update_available: true`
    state.library_cache.lock().clear();
    let _ = app.emit("updates-detected", &updates);

    // Auto-start delta updates for all installed games (or Fortnite-only if all-games toggle is off)
    let auto_all = settings_snapshot.auto_update_all_games;
    let auto_fn = settings_snapshot.auto_update_fortnite;
    if auto_all || auto_fn {
        let download_busy = state.active_download_ctrl.lock().is_some();
        if !download_busy {
            let candidate = {
                let running = state.running_games.lock();
                let attempted = state.auto_update_attempted.lock();
                updates
                    .iter()
                    .find(|u| {
                        let allowed = auto_all || (auto_fn && u.app_name.eq_ignore_ascii_case("Fortnite"));
                        if !allowed {
                            return false;
                        }
                        let is_running = running
                            .iter()
                            .any(|g| g.app_name.eq_ignore_ascii_case(&u.app_name));
                        if is_running {
                            return false;
                        }
                        let key = u.app_name.to_ascii_lowercase();
                        let already_attempted = attempted
                            .get(&key)
                            .map(|v| v == &u.remote_build_version)
                            .unwrap_or(false);
                        if already_attempted {
                            return false;
                        }
                        crate::storage::can_write_to_dir(Path::new(&u.install_location))
                    })
                    .cloned()
            };

            if let Some(upd) = candidate {
                state
                    .auto_update_attempted
                    .lock()
                    .insert(upd.app_name.to_ascii_lowercase(), upd.remote_build_version.clone());

                if let Ok(bundle) = fetch_remote_manifest_any_account(
                    state,
                    &upd.namespace,
                    &upd.catalog_item_id,
                    &upd.app_name,
                )
                .await
                {
                    let install_path = Path::new(&upd.install_location);
                    let prev_tags = if upd.install_tags.is_empty() {
                        None
                    } else {
                        Some(upd.install_tags.as_slice())
                    };
                    let (_, resolved_tags_set) = crate::epic::sdl::build_and_resolve_sdl(
                        &state.http,
                        &upd.app_name,
                        &bundle.manifest,
                        bundle.sd_meta.as_ref(),
                        Some(install_path),
                        prev_tags,
                        None,
                    )
                    .await;
                    let mut selected_tags: Vec<String> = resolved_tags_set.into_iter().collect();
                    selected_tags.sort();

                    state
                        .manifest_bundle_cache
                        .lock()
                        .await
                        .insert(upd.app_name.clone(), bundle.clone());

                    if spawn_download_job(
                        app.clone(),
                        state,
                        bundle,
                        upd.namespace.clone(),
                        upd.catalog_item_id.clone(),
                        upd.app_name.clone(),
                        upd.title.clone(),
                        upd.install_location.clone(),
                        selected_tags,
                        None,
                        None,
                        false,
                        false,
                    )
                    .is_ok()
                    {
                        let _ = app.emit("auto-update-started", &upd);
                    }
                }
            }
        }
    }

    Ok(updates)
}

#[tauri::command]
pub async fn check_for_updates_now(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<Vec<UpdateAvailableInfo>> {
    perform_update_check(&app, &state, !force.unwrap_or(false)).await
}

/// Automatically resumes an interrupted download/update persisted in `pending_download.json`
/// when the launcher starts back up.
pub async fn resume_pending_download_on_startup(app: AppHandle) {
    use tauri::Manager;
    // Brief delay so the WebView frontend attaches its event listeners cleanly
    tokio::time::sleep(std::time::Duration::from_millis(1800)).await;

    let state = app.state::<AppState>();
    let Some(pending) = state.storage.load_pending_download() else {
        return;
    };
    if !crate::storage::can_write_to_dir(Path::new(&pending.install_dir)) {
        state.storage.clear_pending_download();
        return;
    }
    if state.active_download_ctrl.lock().is_some() {
        return;
    }

    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let Ok(id) = AppState::resolve_target_account_id(&vault, None) else {
            return;
        };
        let a = vault.accounts[&id].clone();
        if !a.session_valid {
            return;
        }
        (id, a)
    };

    if let Ok(bundle) = fetch_remote_manifest(
        &state.http,
        &mut acc,
        &pending.namespace,
        &pending.catalog_item_id,
        &pending.app_name,
    )
    .await
    {
        {
            let mut vault = state.vault.lock().await;
            vault.accounts.insert(target_id, acc);
            let _ = state.storage.save_vault(&vault);
        }
        state
            .manifest_bundle_cache
            .lock()
            .await
            .insert(pending.app_name.clone(), bundle.clone());

        let totals = if pending.original_total_download_bytes > 0 {
            Some((
                pending.original_total_download_bytes,
                pending.original_total_write_bytes,
                pending.original_total_files,
            ))
        } else {
            None
        };

        if spawn_download_job(
            app.clone(),
            &state,
            bundle,
            pending.namespace.clone(),
            pending.catalog_item_id.clone(),
            pending.app_name.clone(),
            pending.title.clone(),
            pending.install_dir.clone(),
            pending.selected_tags.clone(),
            totals,
            None,
            false,
            pending.create_desktop_shortcut,
        )
        .is_ok()
        {
            let _ = app.emit("download-resumed", pending.title);
        }
    }
}

/// Starts Nexus's built-in Epic-compatible loopback `Install API` server and processes
/// in-game Fortnite content download/uninstall requests (e.g. LEGO Fortnite, Save the World).
pub async fn start_install_api_service(app: AppHandle) {
    use tauri::Manager;
    let state = app.state::<AppState>();

    let Ok((handle, mut op_rx)) = install_api::start_install_api_server(
        state.storage.clone(),
        state.installed.clone(),
        state.settings.clone(),
        state.active_download_ctrl.clone(),
        state.latest_download_event.clone(),
    )
    .await
    else {
        return;
    };

    let ops_state = handle.ops_state.clone();
    *state.install_api_handle.lock() = Some(handle);

    while let Some(req) = op_rx.recv().await {
        let state = app.state::<AppState>();
        let Some(first_action) = req.actions.first() else {
            ops_state.lock().mark_finished(&req.operation_id, "Success", None);
            continue;
        };

        // Determine which Fortnite content tags are being added or removed
        let mut requested_tags: HashSet<String> = HashSet::new();
        let mut is_uninstall = false;
        let mut targets_fortnite_content = false;

        for act in &req.actions {
            if act.action_type.eq_ignore_ascii_case("Uninstall") {
                is_uninstall = true;
            }
            if let Some(mapped_tag) = artifact_id_to_fortnite_tag(&act.artifact_id) {
                requested_tags.insert(mapped_tag.to_string());
                targets_fortnite_content = true;
            } else if act.artifact_id.eq_ignore_ascii_case("Fortnite") {
                for t in &act.tags {
                    if !t.is_empty() {
                        requested_tags.insert(t.clone());
                    }
                }
                targets_fortnite_content = true;
            }
        }

        // Fortnite frequently fires an automatic startup `Repair` on tiny entitlement marker add-ons;
        // acknowledge non-content marker actions cleanly so in-game startup never blocks!
        if !targets_fortnite_content {
            ops_state
                .lock()
                .mark_finished(&req.operation_id, "Success", None);
            continue;
        }

        let Ok(fn_game) = resolve_installed_game_for_launch(&state, "Fortnite") else {
            ops_state.lock().mark_finished(
                &req.operation_id,
                "Error",
                Some("install_location_unavailable".into()),
            );
            continue;
        };

        let (target_id, mut acc) = {
            let vault = state.vault.lock().await;
            let Ok(id) = AppState::resolve_target_account_id(&vault, None) else {
                ops_state.lock().mark_finished(
                    &req.operation_id,
                    "Error",
                    Some("not_permitted".into()),
                );
                continue;
            };
            (id.clone(), vault.accounts[&id].clone())
        };

        let bundle = match fetch_remote_manifest(
            &state.http,
            &mut acc,
            &fn_game.namespace,
            &fn_game.catalog_item_id,
            &fn_game.app_name,
        )
        .await
        {
            Ok(b) => {
                let mut vault = state.vault.lock().await;
                vault.accounts.insert(target_id, acc);
                let _ = state.storage.save_vault(&vault);
                b
            }
            Err(_) => {
                ops_state.lock().mark_finished(
                    &req.operation_id,
                    "Error",
                    Some("manifest_fetch_failed".into()),
                );
                continue;
            }
        };

        let install_dir_path = Path::new(&fn_game.install_location);
        let prev_tags = if fn_game.install_tags.is_empty() {
            None
        } else {
            Some(fn_game.install_tags.as_slice())
        };
        let (_, mut current_tag_set) = crate::epic::sdl::build_and_resolve_sdl(
            &state.http,
            &fn_game.app_name,
            &bundle.manifest,
            bundle.sd_meta.as_ref(),
            Some(install_dir_path),
            prev_tags,
            None,
        )
        .await;

        if is_uninstall {
            for t in &requested_tags {
                current_tag_set.remove(t);
            }
        } else if first_action.action_type.eq_ignore_ascii_case("TagChange")
            && first_action.artifact_id.eq_ignore_ascii_case("Fortnite")
            && !requested_tags.is_empty()
        {
            for t in &requested_tags {
                current_tag_set.insert(t.clone());
            }
        } else {
            for t in &requested_tags {
                current_tag_set.insert(t.clone());
            }
        }

        let mut next_tags: Vec<String> = current_tag_set.into_iter().collect();
        next_tags.sort();

        state
            .manifest_bundle_cache
            .lock()
            .await
            .insert(fn_game.app_name.clone(), bundle.clone());

        let label = if requested_tags.contains(FORTNITE_STW_TAG) {
            "Dünyayı Kurtar (Save the World)"
        } else if requested_tags.contains(FORTNITE_LEGO_TAG) {
            "LEGO Fortnite İçeriği"
        } else {
            "Fortnite Ek İçeriği"
        };

        match spawn_download_job(
            app.clone(),
            &state,
            bundle,
            fn_game.namespace.clone(),
            fn_game.catalog_item_id.clone(),
            fn_game.app_name.clone(),
            fn_game.title.clone(),
            fn_game.install_location.clone(),
            next_tags,
            None,
            Some(req.operation_id.clone()),
            false,
            false,
        ) {
            Ok(()) => {
                let _ = app.emit("ingame-download-started", label.to_string());
            }
            Err(_) => {
                ops_state.lock().mark_finished(
                    &req.operation_id,
                    "Error",
                    Some("busy".into()),
                );
            }
        }
    }
}

/// Persistent background polling task spawned on launcher startup.
/// Checks installed games every 90 seconds via Epic's lightweight `Batch App Info` endpoint.
pub async fn background_update_watcher(app: AppHandle) {
    use tauri::Manager;
    // Wait briefly for initial startup & account sync
    tokio::time::sleep(std::time::Duration::from_secs(12)).await;
    loop {
        {
            let state = app.state::<AppState>();
            let _ = perform_update_check(&app, &state, false).await;
        }
        tokio::time::sleep(std::time::Duration::from_secs(90)).await;
    }
}

#[tauri::command]
pub async fn reload_installed_db(state: State<'_, AppState>) -> Result<()> {
    let fresh = state.storage.load_installed()?;
    *state.installed.lock() = fresh;
    state.library_cache.lock().clear();
    Ok(())
}


#[tauri::command]
pub async fn pause_download(state: State<'_, AppState>) -> Result<()> {
    if let Some((_, ref ctrl)) = *state.active_download_ctrl.lock() {
        ctrl.paused.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    if let Some(ref mut ev) = *state.latest_download_event.lock() {
        ev.is_paused = true;
        ev.phase = "paused".into();
    }
    state.discord_rpc.bump();
    state.remote_control.notify_state_changed(true);
    Ok(())
}

#[tauri::command]
pub async fn resume_download(state: State<'_, AppState>) -> Result<()> {
    if let Some((_, ref ctrl)) = *state.active_download_ctrl.lock() {
        ctrl.paused.store(false, std::sync::atomic::Ordering::Relaxed);
    }
    if let Some(ref mut ev) = *state.latest_download_event.lock() {
        ev.is_paused = false;
        ev.phase = "downloading".into();
    }
    state.discord_rpc.bump();
    state.remote_control.notify_state_changed(true);
    Ok(())
}

#[tauri::command]
pub async fn cancel_download(state: State<'_, AppState>) -> Result<()> {
    if let Some((_, ref ctrl)) = *state.active_download_ctrl.lock() {
        ctrl.cancelled.store(true, std::sync::atomic::Ordering::Relaxed);
        ctrl.paused.store(false, std::sync::atomic::Ordering::Relaxed);
    }
    state.storage.clear_pending_download();
    state.discord_rpc.bump();
    state.remote_control.notify_state_changed(true);
    Ok(())
}

#[tauri::command]
pub async fn get_active_download(
    state: State<'_, AppState>,
) -> Result<Option<DownloadProgressEvent>> {
    Ok(state.latest_download_event.lock().clone())
}

#[tauri::command]
pub async fn verify_game_files(
    state: State<'_, AppState>,
    app_name: String,
) -> Result<VerifyReport> {
    let game = resolve_installed_game_for_launch(&state, &app_name)?;
    let effective_app = game.app_name.clone();
    let install_dir = PathBuf::from(&game.install_location);
    let storage = state.storage.clone();
    let mut tags: HashSet<String> = game.install_tags.iter().cloned().collect();
    if let Some(addon_tag) = artifact_id_to_fortnite_tag(&app_name) {
        tags.insert(addon_tag.to_string());
    }

    // Try local `.egstore` / cached manifest first; if absent, fetch from Epic CDN automatically
    let (manifest, sd_meta) =
        match load_local_installed_manifest(&storage, &effective_app, &install_dir) {
            Some(m) => {
                let cached_sd = state
                    .manifest_bundle_cache
                    .lock()
                    .await
                    .get(&effective_app)
                    .and_then(|b| b.sd_meta.clone());
                (m, cached_sd)
            }
            None => {
                let (target_id, mut acc) = {
                    let vault = state.vault.lock().await;
                    let id = AppState::resolve_target_account_id(&vault, None)?;
                    let a = vault.accounts[&id].clone();
                    (id, a)
                };
                let bundle = fetch_remote_manifest(
                    &state.http,
                    &mut acc,
                    &game.namespace,
                    &game.catalog_item_id,
                    &effective_app,
                )
                .await?;

                {
                    let mut vault = state.vault.lock().await;
                    vault.accounts.insert(target_id, acc);
                    let _ = state.storage.save_vault(&vault);
                }

                let _ = fs::write(storage.manifest_cache_path(&effective_app), &bundle.raw_bytes);
                let sd = bundle.sd_meta.clone();
                let m = bundle.manifest.clone();
                state
                    .manifest_bundle_cache
                    .lock()
                    .await
                    .insert(effective_app.clone(), bundle);
                (m, sd)
            }
        };

    if tags.is_empty() {
        let (_, resolved_tags) = crate::epic::sdl::build_and_resolve_sdl(
            &state.http,
            &effective_app,
            &manifest,
            sd_meta.as_ref(),
            Some(&install_dir),
            None,
            None,
        )
        .await;
        tags = resolved_tags;
    }

    let report = tokio::task::spawn_blocking(move || {
        verify_installed_files(&manifest, &install_dir, &tags)
    })
    .await
    .map_err(|e| LauncherError::Download(format!("Doğrulama görevi hatası: {e}")))?;

    Ok(report)
}

#[tauri::command]
pub async fn repair_game_files(
    app: AppHandle,
    state: State<'_, AppState>,
    app_name: String,
) -> Result<()> {
    {
        let guard = state.active_download_ctrl.lock();
        if let Some((ref active_app, _)) = *guard {
            return Err(LauncherError::Download(format!(
                "Şu anda zaten aktif bir indirme var ({active_app}). Önce onu tamamlayın veya iptal edin."
            )));
        }
    }

    let game = resolve_installed_game_for_launch(&state, &app_name)?;
    {
        let running = state.running_games.lock();
        if running
            .iter()
            .any(|g| g.app_name.eq_ignore_ascii_case(&game.app_name))
        {
            return Err(LauncherError::Launch(
                "Oyun şu anda çalışıyor. Onarmadan önce oyunu kapatın.".into(),
            ));
        }
    }

    let install_path = PathBuf::from(&game.install_location);
    if !crate::storage::can_write_to_dir(&install_path) {
        return Err(LauncherError::Download(format!(
            "Kurulum klasörüne yazma izni yok ({}).",
            install_path.display()
        )));
    }

    let bundle = {
        let cached = state
            .manifest_bundle_cache
            .lock()
            .await
            .get(&game.app_name)
            .cloned();
        if let Some(b) = cached {
            b
        } else {
            let (target_id, mut acc) = state.checkout_account(None).await?;
            let b = fetch_remote_manifest(
                &state.http,
                &mut acc,
                &game.namespace,
                &game.catalog_item_id,
                &game.app_name,
            )
            .await?;
            state.commit_account(target_id, acc).await;
            state
                .manifest_bundle_cache
                .lock()
                .await
                .insert(game.app_name.clone(), b.clone());
            b
        }
    };

    let prev_tags = if game.install_tags.is_empty() {
        None
    } else {
        Some(game.install_tags.as_slice())
    };
    let (_, mut resolved_tags_set) = crate::epic::sdl::build_and_resolve_sdl(
        &state.http,
        &game.app_name,
        &bundle.manifest,
        bundle.sd_meta.as_ref(),
        Some(&install_path),
        prev_tags,
        None,
    )
    .await;
    if let Some(addon_tag) = artifact_id_to_fortnite_tag(&app_name) {
        resolved_tags_set.insert(addon_tag.to_string());
    }
    let mut selected_tags: Vec<String> = resolved_tags_set.into_iter().collect();
    selected_tags.sort();

    spawn_download_job(
        app,
        &state,
        bundle,
        game.namespace,
        game.catalog_item_id,
        game.app_name,
        game.title,
        game.install_location,
        selected_tags,
        None,
        None,
        true,
        false,
    )
}

#[tauri::command]
pub async fn create_game_shortcut(
    state: State<'_, AppState>,
    app_name: String,
) -> Result<String> {
    let game = resolve_installed_game_for_launch(&state, &app_name)?;
    let lnk = tokio::task::spawn_blocking(move || launcher::create_desktop_shortcut(&game))
        .await
        .map_err(|e| LauncherError::Launch(format!("Kısayol görevi hatası: {e}")))??;
    Ok(lnk.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn sync_all_games_to_egl(state: State<'_, AppState>) -> Result<Vec<String>> {
    let installed_snapshot = state.installed.lock().clone();
    let storage = state.storage.clone();

    let (synced, updated_manifests) = tokio::task::spawn_blocking(move || {
        let mut names = Vec::new();
        let mut manifest_updates: Vec<(String, String)> = Vec::new();
        // Only sync games actually installed/managed by Nexus Launcher (`!imported_from_egl`).
        // Never overwrite official Epic Games Launcher's own `.item` / `.mancpn` / `installations.jsonl`!
        for game in installed_snapshot
            .games
            .values()
            .filter(|g| !g.imported_from_egl)
        {
            let cached_bytes = fs::read(storage.manifest_cache_path(&game.app_name)).ok();
            if let Ok(new_mp_opt) = library::sync_game_to_egl(game, cached_bytes.as_deref()) {
                names.push(game.title.clone());
                if let Some(mp) = new_mp_opt {
                    manifest_updates.push((game.app_name.clone(), mp.to_string_lossy().to_string()));
                }
            }
        }
        names.sort();
        (names, manifest_updates)
    })
    .await
    .map_err(|e| LauncherError::Download(format!("EGL senkronizasyon hatası: {e}")))?;

    if !updated_manifests.is_empty() {
        let mut db = state.installed.lock();
        let mut changed = false;
        for (app, mp) in updated_manifests {
            if let Some(g) = db.games.get_mut(&app) {
                if g.manifest_path.as_deref() != Some(mp.as_str()) {
                    g.manifest_path = Some(mp);
                    changed = true;
                }
            }
        }
        if changed {
            let _ = state.storage.save_installed(&db);
            if let Some(ref api_h) = *state.install_api_handle.lock() {
                api_h.ops_state.lock().installations_rev += 1;
            }
        }
    }

    Ok(synced)
}

/// Runs once on launcher startup when `sync_egl_installed_dat` is enabled so games downloaded
/// directly by Nexus Launcher (`!imported_from_egl`) stay visible in official Epic Games Launcher,
/// WITHOUT ever modifying or corrupting games already installed by official Epic Games Launcher.
pub async fn startup_sync_installed_to_egl(app: AppHandle) {
    use tauri::Manager;
    let state = app.state::<AppState>();
    let settings_snapshot = state.settings.lock().clone();
    if !settings_snapshot.sync_egl_installed_dat {
        return;
    }
    let installed_snapshot = state.installed.lock().clone();
    let nexus_owned: Vec<InstalledGame> = installed_snapshot
        .games
        .values()
        .filter(|g| !g.imported_from_egl)
        .cloned()
        .collect();
    if nexus_owned.is_empty() {
        return;
    }
    let storage = state.storage.clone();
    if let Ok(updated_manifests) = tokio::task::spawn_blocking(move || {
        let mut updates: Vec<(String, String)> = Vec::new();
        for game in &nexus_owned {
            let cached_bytes = fs::read(storage.manifest_cache_path(&game.app_name)).ok();
            if let Ok(Some(mp)) = library::sync_game_to_egl(game, cached_bytes.as_deref()) {
                updates.push((game.app_name.clone(), mp.to_string_lossy().to_string()));
            }
        }
        updates
    })
    .await
    {
        if !updated_manifests.is_empty() {
            let mut db = state.installed.lock();
            let mut changed = false;
            for (app_name, mp) in updated_manifests {
                if let Some(g) = db.games.get_mut(&app_name) {
                    if g.manifest_path.as_deref() != Some(mp.as_str()) {
                        g.manifest_path = Some(mp);
                        changed = true;
                    }
                }
            }
            if changed {
                let _ = state.storage.save_installed(&db);
                if let Some(ref api_h) = *state.install_api_handle.lock() {
                    api_h.ops_state.lock().installations_rev += 1;
                }
            }
        }
    }
}

/// Instant headless game launch triggered by Desktop `.url` / `.lnk` shortcuts (`nexus://launch/<app_name>`).
pub async fn quick_launch_from_cli(app_name: &str) -> Result<()> {
    let state = AppState::initialize()?;
    let mut game = resolve_installed_game_for_launch(&state, app_name)?;
    let prev_requires_ot = game.requires_ot;
    let preferred_override = {
        let vault = state.vault.lock().await;
        resolve_preferred_account_override(&state, &game.app_name, None, &vault)
    };
    let (target_id, mut acc) = state.checkout_account(preferred_override).await?;

    let extra_args = if game.app_name.eq_ignore_ascii_case("Fortnite") {
        let s = state.settings.lock().default_fortnite_args.clone();
        if s.is_empty() { None } else { Some(s) }
    } else {
        None
    };

    let (info, _child) = launcher::launch_game_process(
        &state.http,
        &mut acc,
        &mut game,
        extra_args.as_deref(),
        None,
        Some(state.storage.base_dir.as_path()),
        Some(state.console.as_ref()),
    )
    .await?;

    persist_resolved_requires_ot(&state, &game, prev_requires_ot);
    let _ = state
        .storage
        .record_game_started(&game.app_name, &info.started_at);
    state.commit_account(target_id, acc).await;
    Ok(())
}

/// Quick game launch triggered directly from the Windows System Tray menu.
pub async fn quick_launch_from_tray(app: AppHandle, app_name: String) {
    use tauri::Manager;
    let state = app.state::<AppState>();
    let Ok(mut game) = resolve_installed_game_for_launch(&state, &app_name) else {
        return;
    };
    let prev_requires_ot = game.requires_ot;
    let preferred_override = {
        let vault = state.vault.lock().await;
        resolve_preferred_account_override(&state, &game.app_name, None, &vault)
    };
    let Ok((target_id, mut acc)) = state.checkout_account(preferred_override).await else {
        return;
    };
    let extra_args = if game.app_name.eq_ignore_ascii_case("Fortnite") {
        let s = state.settings.lock().default_fortnite_args.clone();
        if s.is_empty() { None } else { Some(s) }
    } else {
        None
    };
    let install_api_path = if state.settings.lock().enable_eglv2_install_api {
        state
            .install_api_handle
            .lock()
            .as_ref()
            .map(|h| h.api_json_path.clone())
    } else {
        None
    };
    let launch_wall_time = std::time::SystemTime::now();
    let Ok((info, mut child)) = launcher::launch_game_process(
        &state.http,
        &mut acc,
        &mut game,
        extra_args.as_deref(),
        install_api_path.as_deref(),
        Some(state.storage.base_dir.as_path()),
        Some(state.console.as_ref()),
    )
    .await
    else {
        return;
    };
    persist_resolved_requires_ot(&state, &game, prev_requires_ot);
    state.commit_account(target_id, acc).await;
    {
        let mut prefs = state.game_prefs.lock();
        let key = game.app_name.trim().to_ascii_lowercase();
        prefs.games.entry(key).or_default().last_played_at = Some(info.started_at.clone());
        let _ = state.storage.save_game_prefs(&prefs);
    }
    state.running_games.lock().push(info.clone());
    let _ = app.emit("game-launched", info.clone());
    state.discord_rpc.bump();

    let running_ref = state.running_games.clone();
    let prefs_ref = state.game_prefs.clone();
    let cache_ref = state.library_cache.clone();
    let storage_ref = state.storage.clone();
    let rpc_ref = state.discord_rpc.clone();
    let console_ref = state.console.clone();
    let info_clone = info.clone();
    let app_clone = app.clone();
    let started_instant = std::time::Instant::now();
    tokio::task::spawn_blocking(move || {
        let exit_code = child.wait().ok().and_then(|s| s.code());
        let elapsed_secs = started_instant.elapsed().as_secs();
        if elapsed_secs >= 1 {
            let mut prefs = prefs_ref.lock();
            let key = info_clone.app_name.trim().to_ascii_lowercase();
            let entry = prefs.games.entry(key).or_default();
            entry.total_playtime_secs = entry.total_playtime_secs.saturating_add(elapsed_secs);
            if storage_ref.save_game_prefs(&prefs).is_ok() {
                cache_ref.lock().clear();
            }
        }
        running_ref.lock().retain(|g| g.pid != info_clone.pid);
        if info_clone.app_name.eq_ignore_ascii_case("Fortnite")
            && (exit_code.is_some_and(|c| c != 0) || elapsed_secs < 90)
        {
            std::thread::sleep(std::time::Duration::from_millis(1600));
            if let Some(diag) = diagnostics::inspect_latest_fortnite_crash(Some(launch_wall_time)) {
                console_ref.error(
                    "crash",
                    diag.summary_tr.clone(),
                    Some(format!("Hata: {}\nKlasör: {}", diag.error_message, diag.crash_dir_name)),
                );
                let _ = app_clone.emit("game-crash-detected", &diag);
            }
        }
        rpc_ref.bump();
        let _ = app_clone.emit("game-exited", info_clone);
    });
}

// ── Settings Commands ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<LauncherSettings> {
    Ok(state.settings.lock().clone())
}

#[tauri::command]
pub async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    mut settings: LauncherSettings,
) -> Result<LauncherSettings> {
    settings.autostart_default_applied = true;
    settings.discord_rpc_enabled = settings.discord_rpc.enabled;
    apply_windows_autostart(settings.start_with_windows)?;
    state.storage.save_settings(&settings)?;
    // Apply live speed limit to any running download immediately!
    if let Some((_, ref ctrl)) = *state.active_download_ctrl.lock() {
        ctrl.speed_limit_bps.store(
            (settings.speed_limit_mbps as u64) * 1024 * 1024,
            std::sync::atomic::Ordering::Relaxed,
        );
    }
    if settings.auto_update_fortnite {
        state.auto_update_attempted.lock().clear();
    }
    if !settings.social_dm_notifications {
        state.social_chat.clear_all_unread_dms();
        crate::windows_notify::set_taskbar_flash(&app, false);
    }
    *state.settings.lock() = settings.clone();
    state.social_chat.set_presence_label(
        settings.epic_presence_custom_enabled,
        &settings.epic_presence_custom_text,
    );
    state.discord_rpc.bump();
    state.library_cache.lock().clear();
    Ok(settings)
}

/// Fetches fresh active-account Fortnite Level, Ranked (Habanero), Crown Wins, V-Bucks & Skin
/// into `AppState::discord_fn_snapshot` and signals the Discord Rich Presence worker immediately.
pub async fn refresh_active_discord_fortnite_snapshot(
    app: &AppHandle,
) -> Option<DiscordFortniteSnapshot> {
    use tauri::Manager;
    let state = app.state::<AppState>();
    let (target_id, mut acc) = {
        let vault = state.vault.lock().await;
        let id = AppState::resolve_target_account_id(&vault, None).ok()?;
        let a = vault.accounts.get(&id)?.clone();
        if !a.session_valid {
            return None;
        }
        (id, a)
    };

    let snap = fortnite::fetch_discord_fortnite_snapshot(&state.http, &mut acc)
        .await
        .ok()?;
    state.commit_account(target_id, acc).await;
    *state.discord_fn_snapshot.lock() = Some(snap.clone());
    state.discord_rpc.bump();
    Some(snap)
}

/// Background task: loads live Fortnite Level/Rank/Crown stats for Discord Rich Presence shortly
/// after startup and refreshes every 5 minutes while Nexus Launcher is running.
pub async fn background_discord_fortnite_sync(app: AppHandle) {
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    loop {
        let _ = refresh_active_discord_fortnite_snapshot(&app).await;
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
    }
}

#[tauri::command]
pub async fn get_discord_rpc_status(state: State<'_, AppState>) -> Result<DiscordRpcStatus> {
    Ok(DiscordRpcStatus {
        connected: state.discord_rpc.is_connected(),
        app_id: DISCORD_APP_ID.to_string(),
        snapshot: state.discord_fn_snapshot.lock().clone(),
        current_activity: state.discord_rpc.current_activity(),
    })
}

#[tauri::command]
pub async fn refresh_discord_rpc_stats(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DiscordRpcStatus> {
    let _ = refresh_active_discord_fortnite_snapshot(&app).await;
    Ok(DiscordRpcStatus {
        connected: state.discord_rpc.is_connected(),
        app_id: DISCORD_APP_ID.to_string(),
        snapshot: state.discord_fn_snapshot.lock().clone(),
        current_activity: state.discord_rpc.current_activity(),
    })
}

// ── Self-Updater Commands ────────────────────────────────────────────────────

#[tauri::command]
pub fn get_app_version() -> String {
    CURRENT_APP_VERSION.to_string()
}

#[tauri::command]
pub async fn check_app_update(state: State<'_, AppState>) -> Result<AppUpdateInfo> {
    let override_url = state.settings.lock().update_manifest_url.clone();
    updater::check_for_app_update(&state.http, override_url.as_deref()).await
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    state: State<'_, AppState>,
    version: String,
    download_url: String,
    sha256: Option<String>,
    size_bytes: Option<u64>,
) -> Result<()> {
    updater::download_and_launch_update(
        &app,
        &state.http,
        &version,
        &download_url,
        sha256.as_deref(),
        size_bytes,
    )
    .await?;

    // Cleanly disconnect Discord RPC and exit so the passive NSIS installer can overwrite
    // `%LOCALAPPDATA%\Nexus Launcher\nexus-launcher.exe` and auto-relaunch the new version.
    state.discord_rpc.request_shutdown();
    let app_exit = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(250));
        app_exit.exit(0);
    });
    Ok(())
}

// ── Fortnite Locker & Account Hub Commands ──────────────────────────────────

#[tauri::command]
pub async fn get_fortnite_locker(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<LockerOverview> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let installed_snap = state.installed.lock().clone();
    let settings_snap = state.settings.lock().clone();
    let res = fortnite::fetch_account_locker(
        &state.http,
        &mut acc,
        &state.fortnite_caches,
        Some((&state.viewer3d, &installed_snap, &settings_snap)),
    )
    .await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_fortnite_gg_url(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<FortniteGgLink> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res =
        fortnite::generate_fortnite_gg_url(&state.http, &mut acc, &state.fortnite_caches).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_fortnite_overview(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<FortniteAccountOverview> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::fetch_fortnite_overview(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_fortnite_match_info(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<FortniteMatchInfo> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let prev_tok = acc.access_token.clone();
    let prev_exp = acc.access_token_expires_at.clone();
    let res = fortnite::fetch_fortnite_match_info(&state.http, &mut acc, &state.fortnite_caches)
        .await;
    // Only persist vault to disk if the EG1 token actually rotated (avoids periodic SSD writes).
    if acc.access_token != prev_tok || acc.access_token_expires_at != prev_exp {
        state.commit_account(target_id, acc).await;
    }
    res
}

#[tauri::command]
pub async fn get_bulk_vbucks(state: State<'_, AppState>) -> Result<BulkVbucksSummary> {
    let accounts_snapshot: Vec<StoredAccount> = {
        let vault = state.vault.lock().await;
        vault
            .order
            .iter()
            .filter_map(|id| vault.accounts.get(id).cloned())
            .collect()
    };

    if accounts_snapshot.is_empty() {
        return Ok(BulkVbucksSummary {
            total_vbucks: 0,
            accounts: Vec::new(),
        });
    }

    let (summary, updated) = fortnite::fetch_bulk_vbucks(&state.http, accounts_snapshot).await;

    let mut vault = state.vault.lock().await;
    for acc in updated {
        if vault.accounts.contains_key(&acc.account_id) {
            vault.accounts.insert(acc.account_id.clone(), acc);
        }
    }
    let _ = state.storage.save_vault(&vault);
    Ok(summary)
}

#[tauri::command]
pub async fn set_creator_code(
    state: State<'_, AppState>,
    account_id: Option<String>,
    code: String,
) -> Result<String> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::set_creator_code(&state.http, &mut acc, &code).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn redeem_epic_code(
    state: State<'_, AppState>,
    account_id: Option<String>,
    code: String,
) -> Result<RedeemCodeResult> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::redeem_epic_code(&state.http, &mut acc, &code).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn check_ban_status(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<BanStatusInfo> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::check_ban_status(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_stw_profile(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<StwProfile> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::fetch_stw_profile(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_friends_list(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<FriendsSummary> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::fetch_friends_summary(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub fn get_fortnite_custom_statuses(
    state: State<'_, AppState>,
) -> Vec<FortnitePresenceEntry> {
    state.fortnite_presence.list_statuses()
}

#[tauri::command]
pub async fn set_fortnite_custom_status(
    state: State<'_, AppState>,
    account_id: Option<String>,
    status_text: String,
    availability: Option<String>,
    platform: Option<String>,
    auto_pause_on_game: Option<bool>,
) -> Result<FortnitePresenceEntry> {
    let (_target_id, acc) = state.checkout_account(account_id).await?;
    let avail = availability.unwrap_or_else(|| "online".to_string());
    let plat = platform.unwrap_or_else(|| "WIN".to_string());
    let auto_pause = auto_pause_on_game.unwrap_or(true);
    state
        .fortnite_presence
        .start_or_update(state.http.clone(), acc, status_text, avail, plat, auto_pause)
        .await
}

#[tauri::command]
pub fn clear_fortnite_custom_status(
    state: State<'_, AppState>,
    account_id: String,
) -> Vec<FortnitePresenceEntry> {
    state.fortnite_presence.stop(&account_id);
    state.fortnite_presence.list_statuses()
}

#[tauri::command]
pub fn clear_all_fortnite_custom_statuses(state: State<'_, AppState>) {
    state.fortnite_presence.stop_all();
}

#[tauri::command]
pub async fn search_epic_users(
    state: State<'_, AppState>,
    account_id: Option<String>,
    query: String,
) -> Result<Vec<EpicUserSearchResult>> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let prev_tok = acc.access_token.clone();
    let prev_exp = acc.access_token_expires_at.clone();
    let res = fortnite::search_epic_users(&state.http, &mut acc, &query).await;
    if acc.access_token != prev_tok || acc.access_token_expires_at != prev_exp {
        state.commit_account(target_id, acc).await;
    }
    res
}

#[tauri::command]
pub async fn add_friend(
    state: State<'_, AppState>,
    account_id: Option<String>,
    query: String,
) -> Result<String> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::add_friend_by_name_or_id(&state.http, &mut acc, &query).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn remove_friend(
    state: State<'_, AppState>,
    account_id: Option<String>,
    target_account_id: String,
) -> Result<()> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::remove_friend(&state.http, &mut acc, &target_account_id).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn update_friend_meta(
    state: State<'_, AppState>,
    account_id: Option<String>,
    target_account_id: String,
    alias: Option<String>,
    note: Option<String>,
) -> Result<()> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = fortnite::update_friend_meta(&state.http, &mut acc, &target_account_id, alias, note).await;
    state.commit_account(target_id, acc).await;
    res
}

// ── EGLv2 Social Chat, History, Last-Online & Realtime Connect Commands ──────

#[tauri::command]
pub async fn social_connect_start(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<()> {
    let (_target_id, acc) = state.checkout_account(account_id).await?;
    {
        let s = state.settings.lock();
        state.social_chat.set_presence_label(
            s.epic_presence_custom_enabled,
            &s.epic_presence_custom_text,
        );
    }
    state
        .social_chat
        .start_realtime(app, state.http.clone(), state.console.clone(), acc);
    Ok(())
}

#[tauri::command]
pub fn social_connect_stop(state: State<'_, AppState>) {
    state.social_chat.stop();
}

#[tauri::command]
pub fn social_get_connection_state(state: State<'_, AppState>) -> SocialConnectionEvent {
    state.social_chat.get_connection_state()
}

#[tauri::command]
pub fn social_set_active_chat(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, AppState>,
    conversation_id: Option<String>,
) {
    state.social_chat.set_active_chat_conv(conversation_id.clone());
    #[cfg(windows)]
    if let Some(ref cid) = conversation_id {
        use tauri::Manager;
        if !cid.trim().is_empty() {
            let focused = app
                .get_webview_window("main")
                .and_then(|w| w.is_focused().ok())
                .unwrap_or(false);
            if focused {
                crate::windows_notify::dismiss_dm_toast(cid);
                if state.social_chat.mark_dm_read(cid) {
                    crate::windows_notify::set_taskbar_flash(&app, false);
                }
            }
        }
    }
}

#[tauri::command]
pub async fn social_get_summary(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<SocialChatSummary> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = social::fetch_chat_summary(&state.http, &state.social_chat, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn social_get_conversations(
    state: State<'_, AppState>,
    account_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<SocialConversation>> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = social::fetch_conversations(
        &state.http,
        &state.social_chat,
        &mut acc,
        limit.unwrap_or(20),
    )
    .await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn social_get_dm_conversation(
    state: State<'_, AppState>,
    account_id: Option<String>,
    to_account_id: String,
) -> Result<SocialDmLookup> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = social::fetch_dm_conversation(
        &state.http,
        &state.social_chat,
        &mut acc,
        &to_account_id,
    )
    .await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn social_get_messages(
    state: State<'_, AppState>,
    account_id: Option<String>,
    conversation_id: String,
    before: Option<String>,
    limit: Option<u32>,
) -> Result<SocialMessagesPage> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = social::fetch_conversation_messages(
        &state.http,
        &state.social_chat,
        &mut acc,
        &conversation_id,
        before.as_deref(),
        limit.unwrap_or(30),
    )
    .await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn social_send_message(
    state: State<'_, AppState>,
    account_id: Option<String>,
    conversation_id: Option<String>,
    to_account_id: Option<String>,
    text: String,
) -> Result<SocialSendResult> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = social::send_signed_message(
        &state.http,
        &state.social_chat,
        &mut acc,
        conversation_id.as_deref(),
        to_account_id.as_deref(),
        &text,
    )
    .await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn social_mark_read(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
    conversation_id: String,
    msg_id: String,
) -> Result<()> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = social::mark_conversation_read(
        &state.http,
        &state.social_chat,
        &mut acc,
        &conversation_id,
        &msg_id,
    )
    .await;
    state.commit_account(target_id, acc).await;
    crate::windows_notify::dismiss_dm_toast(&conversation_id);
    if state.social_chat.mark_dm_read(&conversation_id) {
        crate::windows_notify::set_taskbar_flash(&app, false);
    }
    res
}

#[tauri::command]
pub async fn social_get_last_online(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<HashMap<String, String>> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res =
        social::fetch_friends_last_online(&state.http, &state.social_chat, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub fn social_get_live_presences(state: State<'_, AppState>) -> Vec<SocialPresence> {
    state.social_chat.list_presences()
}

#[tauri::command]
pub async fn social_get_initial_presences(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<Vec<SocialPresence>> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = social::fetch_friends_presences(
        &state.http,
        &state.social_chat,
        &mut acc,
        Some(&state.console),
    )
    .await;
    state.commit_account(target_id, acc).await;
    if let Ok(ref list) = res {
        if !list.is_empty() {
            state.social_chat.replace_friend_presences(list);
        }
    }
    res
}

// ── STW Daily Quests, Reroll, Pin & Live Map Alerts Commands ─────────────────

#[tauri::command]
pub async fn get_stw_daily_quests(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<AccountDailyQuests> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = stw::fetch_account_daily_quests(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_all_stw_daily_quests(
    state: State<'_, AppState>,
) -> Result<Vec<AccountDailyQuests>> {
    let accounts_snapshot: Vec<StoredAccount> = {
        let vault = state.vault.lock().await;
        let mut list: Vec<StoredAccount> = vault
            .order
            .iter()
            .filter_map(|id| vault.accounts.get(id).cloned())
            .collect();
        // Active account first (matching site sortAccountsByDefault behavior)
        if let Some(ref active_id) = vault.active_account_id {
            if let Some(pos) = list.iter().position(|a| &a.account_id == active_id) {
                let active = list.remove(pos);
                list.insert(0, active);
            }
        }
        list
    };

    if accounts_snapshot.is_empty() {
        return Ok(Vec::new());
    }

    let (entries, updated) =
        stw::fetch_all_accounts_daily_quests(&state.http, accounts_snapshot).await;

    let mut vault = state.vault.lock().await;
    for acc in updated {
        if vault.accounts.contains_key(&acc.account_id) {
            vault.accounts.insert(acc.account_id.clone(), acc);
        }
    }
    let _ = state.storage.save_vault(&vault);
    Ok(entries)
}

#[tauri::command]
pub async fn reroll_stw_daily_quest(
    state: State<'_, AppState>,
    account_id: String,
    quest_id: String,
) -> Result<AccountDailyQuests> {
    let (target_id, mut acc) = state.checkout_account(Some(account_id)).await?;
    let res = stw::reroll_daily_quest(&state.http, &mut acc, &quest_id).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn set_stw_pinned_quests(
    state: State<'_, AppState>,
    account_id: String,
    quest_ids: Vec<String>,
) -> Result<AccountDailyQuests> {
    let (target_id, mut acc) = state.checkout_account(Some(account_id)).await?;
    let res = stw::set_pinned_quests(&state.http, &mut acc, quest_ids).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_stw_mission_alerts(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<StwAlertsOverview> {
    match state.checkout_account(account_id).await {
        Ok((target_id, mut acc)) => {
            let res = stw::fetch_stw_mission_alerts(&state.http, Some(&mut acc)).await;
            state.commit_account(target_id, acc).await;
            res
        }
        Err(_) => stw::fetch_stw_mission_alerts(&state.http, None).await,
    }
}

/// Background startup task: sends `ClientQuestLogin` to both `campaign` (STW) and `athena` (BR)
/// profiles for every connected account so daily login quests & event keys are granted as soon
/// as the launcher opens (matching `nexusbot.py` `/kış-festivali`).
pub async fn startup_quest_login_all_accounts(app: AppHandle) {
    use tauri::Manager;
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;

    let state = app.state::<AppState>();
    let snapshot: Vec<StoredAccount> = {
        let vault = state.vault.lock().await;
        vault
            .order
            .iter()
            .filter_map(|id| vault.accounts.get(id).cloned())
            .filter(|a| a.session_valid)
            .collect()
    };
    if snapshot.is_empty() {
        return;
    }

    let updated = stw::run_startup_quest_login_all(&state.http, snapshot).await;
    let mut vault = state.vault.lock().await;
    for acc in updated {
        if vault.accounts.contains_key(&acc.account_id) {
            vault.accounts.insert(acc.account_id.clone(), acc);
        }
    }
    let _ = state.storage.save_vault(&vault);
}

// ── Live Server Status, Epic Rewards, Crew & Winterfest Commands (#4 #5 #6) ──

#[tauri::command]
pub async fn get_fortnite_server_status(
    state: State<'_, AppState>,
) -> Result<FortniteServerStatus> {
    Ok(extras::fetch_fortnite_server_status(&state.http).await)
}

#[tauri::command]
pub async fn get_rewards_and_crew(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<RewardsAndCrewSummary> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = extras::fetch_rewards_and_crew(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn get_all_accounts_rewards(
    state: State<'_, AppState>,
) -> Result<Vec<AccountRewardsEntry>> {
    let snapshot: Vec<StoredAccount> = {
        let vault = state.vault.lock().await;
        vault
            .order
            .iter()
            .filter_map(|id| vault.accounts.get(id).cloned())
            .filter(|a| a.session_valid)
            .collect()
    };
    if snapshot.is_empty() {
        return Ok(Vec::new());
    }
    let (entries, updated) = extras::fetch_all_accounts_rewards(&state.http, snapshot).await;
    let mut vault = state.vault.lock().await;
    for acc in updated {
        if vault.accounts.contains_key(&acc.account_id) {
            vault.accounts.insert(acc.account_id.clone(), acc);
        }
    }
    let _ = state.storage.save_vault(&vault);
    Ok(entries)
}

#[tauri::command]
pub async fn get_winterfest_overview(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<WinterfestOverview> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = extras::fetch_winterfest_overview(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn claim_winterfest_node(
    state: State<'_, AppState>,
    account_id: Option<String>,
    node_id: String,
    graph_guid: String,
) -> Result<WinterfestOverview> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = extras::claim_winterfest_node(&state.http, &mut acc, &node_id, &graph_guid).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn claim_winterfest_bulk(
    state: State<'_, AppState>,
) -> Result<Vec<BulkWinterfestEntry>> {
    let snapshot: Vec<StoredAccount> = {
        let vault = state.vault.lock().await;
        vault
            .order
            .iter()
            .filter_map(|id| vault.accounts.get(id).cloned())
            .filter(|a| a.session_valid)
            .collect()
    };
    if snapshot.is_empty() {
        return Ok(Vec::new());
    }
    let (entries, updated) = extras::claim_winterfest_bulk_all(&state.http, snapshot).await;
    let mut vault = state.vault.lock().await;
    for acc in updated {
        if vault.accounts.contains_key(&acc.account_id) {
            vault.accounts.insert(acc.account_id.clone(), acc);
        }
    }
    let _ = state.storage.save_vault(&vault);
    Ok(entries)
}

// ── Item Shop, Purchase, Gift & Refund Infrastructure Commands (#1) ──────────

#[tauri::command]
pub async fn get_item_shop(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<ShopOverview> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = shop::fetch_item_shop(&state.http, &mut acc).await;
    state.commit_account(target_id, acc).await;

    // Immediately pre-warm all shop renders in top-to-bottom order into RAM + SSD over HTTP/2
    if let Ok(ref overview) = res {
        let urls = ShopImageCache::collect_shop_prefetch_urls(overview);
        let img_cache = state.shop_img_cache.clone();
        let dl_ctrl = state.active_download_ctrl.clone();
        tokio::spawn(async move {
            let is_busy: Arc<dyn Fn() -> bool + Send + Sync> =
                Arc::new(move || dl_ctrl.lock().is_some());
            img_cache.prefetch_urls(urls, is_busy).await;
        });
    }

    res
}

/// Runs silently after startup: prunes expired disk cache entries (>7d / >300 MB) and trims
/// initial working-set pages. Shop images are prefetched onto SSD lazily when the Shop tab opens
/// instead of burning RAM on boot.
pub async fn startup_warm_shop_images(app: AppHandle) {
    use tauri::Manager;
    tokio::time::sleep(std::time::Duration::from_secs(4)).await;

    let state = app.state::<AppState>();
    let img_cache = state.shop_img_cache.clone();

    let _ = tokio::task::spawn_blocking(move || {
        img_cache.prune_disk_cache_blocking();
        diagnostics::trim_process_working_set();
    })
    .await;
}

async fn report_supporter_to_server(
    http: &reqwest::Client,
    url: &str,
    epic_access_token: &str,
    tx: &SupporterTransaction,
) -> bool {
    if !url.starts_with("https://") || epic_access_token.trim().is_empty() {
        return false;
    }
    let payload = serde_json::json!({
        "account_id": tx.sender_account_id,
        "epic_access_token": epic_access_token,
        "purchase_id": tx.purchase_id,
        "kind": tx.kind,
        "offer_id": tx.offer_id,
        "item_name": tx.item_name,
        "total_mtx_paid": tx.total_mtx_paid,
        "receiver_account_id": tx.receiver_account_id,
        "discord_user_id": tx.discord_user_id,
    });
    match http
        .post(url)
        .json(&payload)
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => resp
            .json::<serde_json::Value>()
            .await
            .ok()
            .and_then(|v| v.get("logged").and_then(|b| b.as_bool()))
            .unwrap_or(false),
        _ => false,
    }
}

#[tauri::command]
pub async fn purchase_shop_item(
    state: State<'_, AppState>,
    account_id: Option<String>,
    offer_id: String,
    expected_price: i64,
    support_ufukhan: Option<bool>,
    item_name: Option<String>,
    item_image: Option<String>,
) -> Result<ShopActionResult> {
    let support = support_ufukhan.unwrap_or(false);
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let sender_id = acc.account_id.clone();
    let sender_name = acc.display_name.clone();
    let mut res = shop::purchase_catalog_entry(
        &state.http,
        &mut acc,
        &offer_id,
        expected_price,
        support,
    )
    .await;
    let live_eg1_token = acc.access_token.clone().unwrap_or_default();
    state.commit_account(target_id, acc).await;

    if let Ok(ref mut ok_res) = res {
        if ok_res.success {
            let (discord_user_id, webhook_url) = {
                let s = state.settings.lock();
                (
                    s.discord_user_id.clone(),
                    s.supporter_webhook_url
                        .clone()
                        .filter(|u| !u.trim().is_empty())
                        .unwrap_or_else(|| DEFAULT_SUPPORTER_API_URL.to_string()),
                )
            };
            let paid = ok_res.actual_price.unwrap_or(expected_price);
            let mut tx = SupporterTransaction {
                purchase_id: ok_res
                    .purchase_id
                    .clone()
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                kind: "purchase".into(),
                sender_account_id: sender_id,
                sender_display_name: sender_name,
                receiver_account_id: None,
                receiver_display_name: None,
                offer_id: offer_id.clone(),
                item_name: item_name.unwrap_or_else(|| offer_id.clone()),
                item_image,
                total_mtx_paid: paid,
                sac_code: if support || ok_res.sac_changed {
                    Some("ufukhan".into())
                } else {
                    None
                },
                supported_ufukhan: support || ok_res.sac_changed,
                discord_user_id,
                refunded: false,
                synced_remote: false,
                created_at: chrono::Utc::now().to_rfc3339(),
            };
            if tx.supported_ufukhan {
                tx.synced_remote =
                    report_supporter_to_server(&state.http, &webhook_url, &live_eg1_token, &tx)
                        .await;
                ok_res.synced_remote = tx.synced_remote;
            }
            let _ = state.storage.record_supporter_transaction(tx);
        }
    }

    res
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn gift_shop_item(
    state: State<'_, AppState>,
    account_id: Option<String>,
    offer_id: String,
    expected_price: i64,
    receiver_account_id: String,
    receiver_display_name: Option<String>,
    personal_message: Option<String>,
    gift_wrap_template_id: Option<String>,
    support_ufukhan: Option<bool>,
    item_name: Option<String>,
    item_image: Option<String>,
) -> Result<ShopActionResult> {
    let support = support_ufukhan.unwrap_or(false);
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let sender_id = acc.account_id.clone();
    let sender_name = acc.display_name.clone();
    let mut res = shop::gift_catalog_entry(
        &state.http,
        &mut acc,
        &offer_id,
        expected_price,
        &receiver_account_id,
        personal_message,
        gift_wrap_template_id,
        support,
    )
    .await;
    let live_eg1_token = acc.access_token.clone().unwrap_or_default();
    state.commit_account(target_id, acc).await;

    if let Ok(ref mut ok_res) = res {
        if ok_res.success {
            let (discord_user_id, webhook_url) = {
                let s = state.settings.lock();
                (
                    s.discord_user_id.clone(),
                    s.supporter_webhook_url
                        .clone()
                        .filter(|u| !u.trim().is_empty())
                        .unwrap_or_else(|| DEFAULT_SUPPORTER_API_URL.to_string()),
                )
            };
            let paid = ok_res.actual_price.unwrap_or(expected_price);
            let mut tx = SupporterTransaction {
                purchase_id: ok_res
                    .purchase_id
                    .clone()
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                kind: "gift".into(),
                sender_account_id: sender_id,
                sender_display_name: sender_name,
                receiver_account_id: Some(receiver_account_id.clone()),
                receiver_display_name: receiver_display_name
                    .filter(|s| !s.trim().is_empty())
                    .or(Some(receiver_account_id)),
                offer_id: offer_id.clone(),
                item_name: item_name.unwrap_or_else(|| offer_id.clone()),
                item_image,
                total_mtx_paid: paid,
                sac_code: if support || ok_res.sac_changed {
                    Some("ufukhan".into())
                } else {
                    None
                },
                supported_ufukhan: support || ok_res.sac_changed,
                discord_user_id,
                refunded: false,
                synced_remote: false,
                created_at: chrono::Utc::now().to_rfc3339(),
            };
            if tx.supported_ufukhan {
                tx.synced_remote =
                    report_supporter_to_server(&state.http, &webhook_url, &live_eg1_token, &tx)
                        .await;
                ok_res.synced_remote = tx.synced_remote;
            }
            let _ = state.storage.record_supporter_transaction(tx);
        }
    }

    res
}

#[tauri::command]
pub async fn get_supporter_history(
    state: State<'_, AppState>,
) -> Result<SupporterHistorySummary> {
    let discord_id = state.settings.lock().discord_user_id.clone();
    Ok(state.storage.summarize_supporter_db(discord_id))
}

#[tauri::command]
pub async fn set_supporter_discord_id(
    state: State<'_, AppState>,
    discord_user_id: Option<String>,
) -> Result<Option<String>> {
    let clean = discord_user_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref id) = clean {
        if !(17..=20).contains(&id.len()) || !id.chars().all(|c| c.is_ascii_digit()) {
            return Err(LauncherError::Auth(
                "Geçersiz Discord ID (17-20 haneli sayı olmalıdır).".into(),
            ));
        }
    }
    let updated = {
        let mut s = state.settings.lock();
        s.discord_user_id = clean.clone();
        s.clone()
    };
    state.storage.save_settings(&updated)?;
    Ok(clean)
}

#[tauri::command]
pub async fn get_refundable_purchases(
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<RefundOverview> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res =
        shop::fetch_refundable_purchases(&state.http, &mut acc, &state.fortnite_caches).await;
    state.commit_account(target_id, acc).await;
    res
}

#[tauri::command]
pub async fn refund_shop_purchase(
    state: State<'_, AppState>,
    account_id: Option<String>,
    purchase_id: String,
    quick_return: bool,
) -> Result<ShopActionResult> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = shop::refund_mtx_purchase(&state.http, &mut acc, &purchase_id, quick_return).await;
    state.commit_account(target_id, acc).await;
    res
}

// ── Locker Image Export Helpers (CORS-free parallel HTTP/2 fetch + native save) ──

#[tauri::command]
pub async fn fetch_images_as_data_urls(
    state: State<'_, AppState>,
    urls: Vec<String>,
) -> Result<Vec<Option<String>>> {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    use futures_util::stream::{self, StreamExt};

    let cache_ref = state.image_data_url_cache.clone();
    let http = state.http.clone();

    let indexed: Vec<(usize, String)> = urls.into_iter().enumerate().collect();
    let total = indexed.len();
    let results: Vec<(usize, Option<String>)> = stream::iter(indexed)
        .map(move |(idx, url)| {
            let http = http.clone();
            let cache = cache_ref.clone();
            async move {
                if url.trim().is_empty() {
                    return (idx, None);
                }
                if let Some(hit) = cache.lock().get(&url).cloned() {
                    return (idx, Some(hit));
                }
                let Ok(resp) = http
                    .get(&url)
                    .timeout(std::time::Duration::from_secs(12))
                    .send()
                    .await
                else {
                    return (idx, None);
                };
                if !resp.status().is_success() {
                    return (idx, None);
                }
                let mime = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.split(';').next().unwrap_or("image/png").trim().to_string())
                    .filter(|s| s.starts_with("image/"))
                    .unwrap_or_else(|| "image/png".to_string());
                let Ok(bytes) = resp.bytes().await else {
                    return (idx, None);
                };
                if bytes.is_empty() {
                    return (idx, None);
                }
                let data_url = format!("data:{mime};base64,{}", BASE64.encode(&bytes));
                {
                    let mut guard = cache.lock();
                    if guard.len() > 120 {
                        guard.clear();
                        guard.shrink_to_fit();
                    }
                    guard.insert(url, data_url.clone());
                }
                (idx, Some(data_url))
            }
        })
        .buffer_unordered(24)
        .collect()
        .await;

    let mut ordered = vec![None; total];
    for (idx, val) in results {
        if idx < ordered.len() {
            ordered[idx] = val;
        }
    }
    Ok(ordered)
}

#[tauri::command]
pub async fn save_base64_file(path: String, base64_data: String) -> Result<()> {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;

    let clean_b64 = base64_data
        .split_once(",")
        .map(|(_, b)| b)
        .unwrap_or(&base64_data);
    let bytes = BASE64
        .decode(clean_b64.trim())
        .map_err(|e| LauncherError::Download(format!("Görsel verisi çözülemedi: {e}")))?;
    let target = PathBuf::from(&path);
    tokio::task::spawn_blocking(move || fs::write(&target, &bytes))
        .await
        .map_err(|e| LauncherError::Download(format!("Dosya yazma görevi hatası: {e}")))??;
    Ok(())
}

// ── Epic Games Free Games & Fortnite Shop Wishlist Commands ──────────────────

#[tauri::command]
pub async fn get_epic_free_games(
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<Vec<EpicFreeGame>> {
    if !force.unwrap_or(false) {
        if let Some((ts, cached)) = state.free_games_cache.lock().as_ref() {
            if ts.elapsed().as_secs() < 900 {
                return Ok(cached.clone());
            }
        }
    }
    let games = extras::fetch_epic_free_games(&state.http).await?;
    *state.free_games_cache.lock() = Some((std::time::Instant::now(), games.clone()));
    Ok(games)
}

#[tauri::command]
pub async fn get_store_web_login_url(
    state: State<'_, AppState>,
    store_url: String,
    account_id: Option<String>,
) -> Result<String> {
    let target = store_url.trim();
    if !target.starts_with("https://store.epicgames.com/")
        && !target.starts_with("https://www.epicgames.com/")
    {
        return Err(LauncherError::Launch(
            "Yalnızca resmi Epic Games Store bağlantıları desteklenir.".into(),
        ));
    }
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let info = auth::get_exchange_code_info(&state.http, &mut acc).await?;
    state.commit_account(target_id, acc).await;

    let encoded_redirect: String = url::form_urlencoded::byte_serialize(target.as_bytes()).collect();
    Ok(format!(
        "https://www.epicgames.com/id/exchange?exchangeCode={}&redirectUrl={}",
        info.code, encoded_redirect
    ))
}

#[derive(Debug, Clone, Serialize)]
pub struct QuickClaimFreeGameResult {
    /// `"claimed"` | `"already_owned"` | `"fallback_required"`
    pub status: String,
    pub account_id: String,
    pub display_name: String,
    pub order_id: Option<String>,
    pub message: String,
}

#[tauri::command]
pub async fn claim_free_game_quick(
    state: State<'_, AppState>,
    offer_id: String,
    namespace: String,
    account_id: Option<String>,
) -> Result<QuickClaimFreeGameResult> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let display_name = acc.display_name.clone();
    let outcome =
        extras::quick_purchase_free_game(&state.http, &mut acc, &offer_id, &namespace).await;
    state.commit_account(target_id.clone(), acc).await;

    match outcome {
        extras::QuickPurchaseOutcome::Claimed { order_id, detail } => {
            state.library_cache.lock().clear();
            state.console.info(
                "free_games",
                format!("{display_name} için ücretsiz oyun tek tıkla alındı (quickPurchase)."),
                order_id.clone(),
            );
            Ok(QuickClaimFreeGameResult {
                status: "claimed".into(),
                account_id: target_id,
                display_name,
                order_id,
                message: detail,
            })
        }
        extras::QuickPurchaseOutcome::AlreadyOwned { detail } => Ok(QuickClaimFreeGameResult {
            status: "already_owned".into(),
            account_id: target_id,
            display_name,
            order_id: None,
            message: detail,
        }),
        extras::QuickPurchaseOutcome::FallbackRequired { reason } => {
            state.console.warn(
                "free_games",
                format!("{display_name} hızlı alım popup onayına yönlendirildi: {reason}"),
                None,
            );
            Ok(QuickClaimFreeGameResult {
                status: "fallback_required".into(),
                account_id: target_id,
                display_name,
                order_id: None,
                message: reason,
            })
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BulkClaimFallbackItem {
    pub offer_id: String,
    pub namespace: String,
    pub title: String,
    pub original_price: String,
    pub image_url: Option<String>,
    pub store_url: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BulkClaimAccountOutcome {
    pub account_id: String,
    pub display_name: String,
    pub claimed: Vec<String>,
    pub already_owned: Vec<String>,
    pub fallback_items: Vec<BulkClaimFallbackItem>,
    pub failed: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BulkDiscountClaimResult {
    pub scanned_offers: Vec<extras::Epic100OffOffer>,
    pub total_offers_found: usize,
    pub total_claimed: usize,
    pub total_already_owned: usize,
    pub total_fallback: usize,
    pub total_failed: usize,
    pub accounts: Vec<BulkClaimAccountOutcome>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BulkClaimProgressEvent {
    pub phase: String,
    pub account_name: String,
    pub account_index: usize,
    pub account_total: usize,
    pub offer_index: usize,
    pub offer_total: usize,
    pub offer_title: String,
}

#[tauri::command]
pub async fn get_epic_100_percent_off_games(
    state: State<'_, AppState>,
) -> Result<Vec<extras::Epic100OffOffer>> {
    let country = {
        let vault = state.vault.lock().await;
        vault
            .active_account_id
            .as_ref()
            .and_then(|id| vault.accounts.get(id))
            .and_then(|a| a.country.clone())
            .filter(|c| !c.trim().is_empty())
            .unwrap_or_else(|| "TR".into())
    };
    extras::fetch_all_100_percent_off_offers(&state.http, &country).await
}

#[tauri::command]
pub async fn claim_all_100_percent_off_games(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
    all_accounts: Option<bool>,
) -> Result<BulkDiscountClaimResult> {
    let target_ids: Vec<String> = {
        let vault = state.vault.lock().await;
        if all_accounts.unwrap_or(false) {
            if vault.order.is_empty() {
                return Err(LauncherError::AccountNotFound("Kayıtlı hesap bulunamadı.".into()));
            }
            vault
                .order
                .iter()
                .filter(|id| vault.accounts.contains_key(*id))
                .cloned()
                .collect()
        } else {
            vec![AppState::resolve_target_account_id(&vault, account_id)?]
        }
    };

    let primary_country = {
        let vault = state.vault.lock().await;
        target_ids
            .first()
            .and_then(|id| vault.accounts.get(id))
            .and_then(|a| a.country.clone())
            .filter(|c| !c.trim().is_empty())
            .unwrap_or_else(|| "TR".into())
    };

    let _ = app.emit(
        "epic-bulk-claim-progress",
        BulkClaimProgressEvent {
            phase: "scanning".into(),
            account_name: String::new(),
            account_index: 0,
            account_total: target_ids.len(),
            offer_index: 0,
            offer_total: 0,
            offer_title: "%100 indirimli Epic oyunları taranıyor...".into(),
        },
    );

    let offers = extras::fetch_all_100_percent_off_offers(&state.http, &primary_country).await?;
    let total_offers_found = offers.len();

    if offers.is_empty() {
        return Ok(BulkDiscountClaimResult {
            scanned_offers: Vec::new(),
            total_offers_found: 0,
            total_claimed: 0,
            total_already_owned: 0,
            total_fallback: 0,
            total_failed: 0,
            accounts: Vec::new(),
        });
    }

    let mut total_claimed = 0usize;
    let mut total_already_owned = 0usize;
    let mut total_fallback = 0usize;
    let mut total_failed = 0usize;
    let mut account_outcomes: Vec<BulkClaimAccountOutcome> = Vec::with_capacity(target_ids.len());
    let account_total = target_ids.len();

    for (acc_idx, tid) in target_ids.into_iter().enumerate() {
        let Ok((resolved_id, mut acc)) = state.checkout_account(Some(tid.clone())).await else {
            continue;
        };
        let display_name = acc.display_name.clone();
        let app_clone = app.clone();
        let disp_clone = display_name.clone();

        let batch_res = extras::quick_purchase_100_off_batch_for_account(
            &state.http,
            &mut acc,
            &offers,
            move |offer_idx, offer_total, title| {
                let _ = app_clone.emit(
                    "epic-bulk-claim-progress",
                    BulkClaimProgressEvent {
                        phase: "claiming".into(),
                        account_name: disp_clone.clone(),
                        account_index: acc_idx + 1,
                        account_total,
                        offer_index: offer_idx,
                        offer_total,
                        offer_title: title.to_string(),
                    },
                );
            },
        )
        .await;

        state.commit_account(resolved_id.clone(), acc).await;

        let mut claimed = Vec::new();
        let mut already_owned = Vec::new();
        let mut fallback_items = Vec::new();
        let mut failed = Vec::new();

        match batch_res {
            Ok(items) => {
                for (offer, outcome) in items {
                    match outcome {
                        extras::QuickPurchaseOutcome::Claimed { .. } => {
                            claimed.push(offer.title);
                        }
                        extras::QuickPurchaseOutcome::AlreadyOwned { .. } => {
                            already_owned.push(offer.title);
                        }
                        extras::QuickPurchaseOutcome::FallbackRequired { reason } => {
                            fallback_items.push(BulkClaimFallbackItem {
                                offer_id: offer.offer_id,
                                namespace: offer.namespace,
                                title: offer.title,
                                original_price: offer.original_price,
                                image_url: offer.image_url,
                                store_url: offer.store_url,
                                reason,
                            });
                        }
                    }
                }
            }
            Err(err) => {
                failed.push(err);
            }
        }

        total_claimed += claimed.len();
        total_already_owned += already_owned.len();
        total_fallback += fallback_items.len();
        total_failed += failed.len();

        account_outcomes.push(BulkClaimAccountOutcome {
            account_id: resolved_id,
            display_name,
            claimed,
            already_owned,
            fallback_items,
            failed,
        });
    }

    if total_claimed > 0 {
        state.library_cache.lock().clear();
        state.console.info(
            "free_games",
            format!(
                "%100 indirimli toplu alım tamamlandı: {total_claimed} yeni oyun eklendi, {total_already_owned} zaten vardı."
            ),
            None,
        );
    }

    Ok(BulkDiscountClaimResult {
        scanned_offers: offers,
        total_offers_found,
        total_claimed,
        total_already_owned,
        total_fallback,
        total_failed,
        accounts: account_outcomes,
    })
}

#[tauri::command]
pub async fn get_free_game_purchase_url(
    state: State<'_, AppState>,
    offer_id: String,
    namespace: String,
    account_id: Option<String>,
) -> Result<String> {
    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let res = extras::create_epic_purchase_url(&state.http, &mut acc, &offer_id, &namespace).await;
    state.commit_account(target_id, acc).await;
    res
}

const EPIC_CHECKOUT_WINDOW_LABEL: &str = "epic-checkout";
static EPIC_CHECKOUT_SESSION_SEQ: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

#[derive(Debug, Clone, Serialize)]
pub struct EpicCheckoutPopupStarted {
    pub session_id: u64,
    pub purchase_url: String,
    pub account_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EpicCheckoutPopupEvent {
    pub session_id: u64,
    /// `"completed"` | `"closed"`
    pub status: String,
    pub account_id: String,
    pub offer_id: String,
    pub title: String,
}

fn is_epic_receipt_url(url: &url::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_l = host.to_ascii_lowercase();
    if host_l != "epicgames.com" && !host_l.ends_with(".epicgames.com") {
        return false;
    }
    let path_l = url.path().to_ascii_lowercase();
    let frag_l = url.fragment().unwrap_or("").to_ascii_lowercase();
    for needle in [
        "/receipt",
        "receipt",
        "thank-you",
        "order-complete",
        "purchase-complete",
    ] {
        if path_l.contains(needle) || frag_l.contains(needle) {
            return true;
        }
    }
    false
}

fn is_epic_receipt_url_for_token(url: &url::Url, expected_token: &str) -> bool {
    if !is_epic_receipt_url(url) {
        return false;
    }
    if !expected_token.is_empty() {
        if let Some((_, url_tok)) = url.query_pairs().find(|(k, _)| k == "purchaseToken") {
            if !url_tok.is_empty() && url_tok != expected_token {
                return false;
            }
        }
    }
    true
}

/// Opens a sleek, dark-themed in-app WebView2 checkout popup for an Epic free game
/// (`payment-website-pci.ol.epicgames.com/payment/v1/purchase?purchaseToken=...`), passively
/// watching its URL from Rust (zero JS injection!) so it auto-closes cleanly once Epic reaches
/// the `/receipt` confirmation screen.
#[cfg(not(mobile))]
#[tauri::command]
pub async fn open_epic_checkout_popup(
    app: AppHandle,
    state: State<'_, AppState>,
    offer_id: String,
    namespace: String,
    title: String,
    account_id: Option<String>,
) -> Result<EpicCheckoutPopupStarted> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::Manager;

    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let display_name = acc.display_name.clone();
    let purchase_url =
        extras::create_epic_purchase_url(&state.http, &mut acc, &offer_id, &namespace).await?;
    state.commit_account(target_id.clone(), acc).await;

    let parsed_url = url::Url::parse(&purchase_url)
        .map_err(|e| LauncherError::Launch(format!("Geçersiz ödeme bağlantısı: {e}")))?;
    if parsed_url.scheme() != "https"
        || parsed_url
            .host_str()
            .is_none_or(|h| !h.eq_ignore_ascii_case("payment-website-pci.ol.epicgames.com"))
    {
        return Err(LauncherError::Launch(
            "Yalnızca resmi Epic ödeme ekranı açılabilir.".into(),
        ));
    }

    let purchase_token = parsed_url
        .query_pairs()
        .find(|(k, _)| k == "purchaseToken")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();

    let session_id = EPIC_CHECKOUT_SESSION_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let clean_title = if title.trim().is_empty() {
        "Epic Ücretsiz Oyun".to_string()
    } else {
        title.trim().to_string()
    };
    let win_title = format!("{clean_title} • {display_name} — Nexus Hızlı Alım");

    let popup_w = 500.0_f64;
    let popup_h = 720.0_f64;

    // Dedicated WebView2 data directory so the popup never collides with `main`'s custom
    // `additionalBrowserArgs` in `tauri.conf.json` (which otherwise triggers WebView2
    // HRESULT 0x8007139F ERROR_INVALID_STATE when sharing the default EBWebView folder).
    let checkout_data_dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| state.storage.base_dir.clone())
        .join("epic-checkout-webview");
    let _ = std::fs::create_dir_all(&checkout_data_dir);

    // If an Epic checkout popup is already open, reuse it instantaneously via navigation
    // (zero WebView2 cold-start delay and zero teardown race). Otherwise create a fresh window.
    let popup = if let Some(existing) = app.get_webview_window(EPIC_CHECKOUT_WINDOW_LABEL) {
        let _ = existing.set_title(&win_title);
        if existing.navigate(parsed_url.clone()).is_ok() {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            Some(existing)
        } else {
            let _ = existing.close();
            for _ in 0..35 {
                if app.get_webview_window(EPIC_CHECKOUT_WINDOW_LABEL).is_none() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            }
            None
        }
    } else {
        None
    };

    let popup = match popup {
        Some(win) => win,
        None => {
            let mut last_err = String::new();
            let mut built = None;
            for attempt in 0..3 {
                if attempt > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(300 * attempt as u64)).await;
                }
                let mut builder = tauri::WebviewWindowBuilder::new(
                    &app,
                    EPIC_CHECKOUT_WINDOW_LABEL,
                    tauri::WebviewUrl::External(parsed_url.clone()),
                )
                .title(&win_title)
                .inner_size(popup_w, popup_h)
                .min_inner_size(440.0, 560.0)
                .resizable(true)
                .minimizable(false)
                .maximizable(false)
                .focused(true)
                .theme(Some(tauri::Theme::Dark))
                .background_color(tauri::window::Color(16, 17, 22, 255))
                .data_directory(checkout_data_dir.clone());

                // Position neatly centered over the main Nexus Launcher window (multi-monitor aware)
                let mut positioned = false;
                if let Some(main_win) = app.get_webview_window("main") {
                    if let (Ok(pos), Ok(size), Ok(scale)) = (
                        main_win.outer_position(),
                        main_win.outer_size(),
                        main_win.scale_factor(),
                    ) {
                        let scale = if scale > 0.1 { scale } else { 1.0 };
                        let main_x = pos.x as f64 / scale;
                        let main_y = pos.y as f64 / scale;
                        let main_w = size.width as f64 / scale;
                        let main_h = size.height as f64 / scale;
                        let target_x = (main_x + (main_w - popup_w) / 2.0).max(20.0);
                        let target_y = (main_y + (main_h - popup_h) / 2.0).max(20.0);
                        builder = builder.position(target_x, target_y);
                        positioned = true;
                    }
                }
                if !positioned {
                    builder = builder.center();
                }

                match builder.build() {
                    Ok(win) => {
                        built = Some(win);
                        break;
                    }
                    Err(e) => {
                        last_err = e.to_string();
                        // Retry briefly only when a previous WebView2 instance is mid-teardown
                        if !last_err.contains("0x8007139F") && !last_err.contains("already exists") {
                            break;
                        }
                    }
                }
            }
            built.ok_or_else(|| {
                LauncherError::Launch(format!("Alım penceresi açılamadı: {last_err}"))
            })?
        }
    };

    let destroyed_flag = Arc::new(AtomicBool::new(false));
    let destroyed_cb = destroyed_flag.clone();
    popup.on_window_event(move |ev| {
        if matches!(ev, tauri::WindowEvent::Destroyed) {
            destroyed_cb.store(true, Ordering::SeqCst);
        }
    });

    // Passive Rust URL watcher (zero JS injection into Epic's checkout page!)
    let app_handle = app.clone();
    let http_client = state.http.clone();
    let lib_cache_ref = state.library_cache.clone();
    let acc_id_ev = target_id.clone();
    let offer_id_ev = offer_id.clone();
    let title_ev = clean_title.clone();
    let token_ev = purchase_token.clone();

    tauri::async_runtime::spawn(async move {
        let started_at = std::time::Instant::now();
        // Brief grace period so initial navigation settles cleanly before polling URL
        tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            // Abort if a newer checkout popup session superseded this one
            if EPIC_CHECKOUT_SESSION_SEQ.load(Ordering::SeqCst) != session_id {
                return;
            }
            if destroyed_flag.load(Ordering::SeqCst) {
                break;
            }
            let Some(win) = app_handle.get_webview_window(EPIC_CHECKOUT_WINDOW_LABEL) else {
                break;
            };
            if let Ok(cur_url) = win.url() {
                if is_epic_receipt_url_for_token(&cur_url, &token_ev) {
                    lib_cache_ref.lock().clear();
                    // Let the user briefly see Epic's receipt confirmation before auto-closing
                    tokio::time::sleep(std::time::Duration::from_millis(900)).await;
                    if EPIC_CHECKOUT_SESSION_SEQ.load(Ordering::SeqCst) != session_id {
                        return;
                    }
                    let _ = win.close();
                    for _ in 0..20 {
                        if app_handle
                            .get_webview_window(EPIC_CHECKOUT_WINDOW_LABEL)
                            .is_none()
                        {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                    }
                    if let Some(main_win) = app_handle.get_webview_window("main") {
                        let _ = main_win.set_focus();
                    }
                    let _ = app_handle.emit(
                        "epic-checkout-event",
                        EpicCheckoutPopupEvent {
                            session_id,
                            status: "completed".to_string(),
                            account_id: acc_id_ev.clone(),
                            offer_id: offer_id_ev.clone(),
                            title: title_ev.clone(),
                        },
                    );
                    return;
                }
            }
            // Safety cap (15 minutes max idle watcher lifetime)
            if started_at.elapsed().as_secs() > 900 {
                break;
            }
        }

        if EPIC_CHECKOUT_SESSION_SEQ.load(Ordering::SeqCst) == session_id {
            let verified_done = if started_at.elapsed().as_secs() >= 2 && !token_ev.is_empty() {
                extras::check_purchase_token_completed(&http_client, &token_ev).await
            } else {
                false
            };
            if verified_done {
                lib_cache_ref.lock().clear();
            }
            let _ = app_handle.emit(
                "epic-checkout-event",
                EpicCheckoutPopupEvent {
                    session_id,
                    status: if verified_done {
                        "completed".to_string()
                    } else {
                        "closed".to_string()
                    },
                    account_id: acc_id_ev,
                    offer_id: offer_id_ev,
                    title: title_ev,
                },
            );
            if let Some(main_win) = app_handle.get_webview_window("main") {
                let _ = main_win.set_focus();
            }
        }
    });

    Ok(EpicCheckoutPopupStarted {
        session_id,
        purchase_url,
        account_id: target_id,
        display_name,
    })
}

#[cfg(not(mobile))]
#[tauri::command]
pub async fn focus_epic_checkout_popup(app: AppHandle) -> Result<bool> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window(EPIC_CHECKOUT_WINDOW_LABEL) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(true);
    }
    Ok(false)
}

#[cfg(not(mobile))]
#[tauri::command]
pub async fn close_epic_checkout_popup(app: AppHandle) -> Result<()> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window(EPIC_CHECKOUT_WINDOW_LABEL) {
        let _ = win.close();
    }
    Ok(())
}

#[cfg(mobile)]
#[tauri::command]
pub async fn open_epic_checkout_popup(
    _app: AppHandle,
    state: State<'_, AppState>,
    offer_id: String,
    namespace: String,
    _title: String,
    account_id: Option<String>,
) -> Result<EpicCheckoutPopupStarted> {
    use std::sync::atomic::Ordering;

    let (target_id, mut acc) = state.checkout_account(account_id).await?;
    let display_name = acc.display_name.clone();
    let purchase_url =
        extras::create_epic_purchase_url(&state.http, &mut acc, &offer_id, &namespace).await?;
    state.commit_account(target_id.clone(), acc).await;

    let parsed_url = url::Url::parse(&purchase_url)
        .map_err(|e| LauncherError::Launch(format!("Geçersiz ödeme bağlantısı: {e}")))?;
    if parsed_url.scheme() != "https"
        || parsed_url
            .host_str()
            .is_none_or(|h| !h.eq_ignore_ascii_case("payment-website-pci.ol.epicgames.com"))
    {
        return Err(LauncherError::Launch(
            "Yalnızca resmi Epic ödeme ekranı açılabilir.".into(),
        ));
    }

    let session_id = EPIC_CHECKOUT_SESSION_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    Ok(EpicCheckoutPopupStarted {
        session_id,
        purchase_url,
        account_id: target_id,
        display_name,
    })
}

#[cfg(mobile)]
#[tauri::command]
pub async fn focus_epic_checkout_popup(_app: AppHandle) -> Result<bool> {
    Ok(false)
}

#[cfg(mobile)]
#[tauri::command]
pub async fn close_epic_checkout_popup(_app: AppHandle) -> Result<()> {
    Ok(())
}

#[tauri::command]
pub async fn get_wishlist(state: State<'_, AppState>) -> Result<Vec<WishlistItem>> {
    Ok(state.storage.load_wishlist().items)
}

#[tauri::command]
pub async fn add_wishlist_item(
    state: State<'_, AppState>,
    item: WishlistItem,
) -> Result<Vec<WishlistItem>> {
    state.storage.add_wishlist_item(item)
}

#[tauri::command]
pub async fn remove_wishlist_item(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<WishlistItem>> {
    state.storage.remove_wishlist_item(&id)
}

#[tauri::command]
pub async fn search_fortnite_cosmetics(
    state: State<'_, AppState>,
    query: String,
) -> Result<Vec<WishlistItem>> {
    extras::search_fortnite_cosmetics(&state.http, &state.fortnite_caches, &query).await
}

#[tauri::command]
pub fn get_console_logs(state: State<'_, AppState>) -> Vec<ConsoleLogEntry> {
    state.console.list()
}

#[tauri::command]
pub fn clear_console_logs(state: State<'_, AppState>) {
    state.console.clear();
}

#[tauri::command]
pub async fn scan_latest_fortnite_crash(
    state: State<'_, AppState>,
) -> Result<Option<FortniteCrashDiagnosis>> {
    let diag = tokio::task::spawn_blocking(|| diagnostics::inspect_latest_fortnite_crash(None))
        .await
        .ok()
        .flatten();
    if let Some(ref d) = diag {
        let mut details = vec![
            format!("Klasör: {} ({})", d.crash_dir_name, d.timestamp),
            format!("Hata: {}", d.error_message),
        ];
        if let Some(ref bv) = d.build_version {
            details.push(format!("Build: {bv}"));
        }
        if let Some(ref cmd) = d.redacted_command_line {
            details.push(format!("Komut Satırı: {cmd}"));
        }
        for line in &d.key_log_lines {
            details.push(format!("  • {line}"));
        }
        state
            .console
            .error("crash", d.summary_tr.clone(), Some(details.join("\n")));
    } else {
        state.console.info(
            "crash",
            "Bilgisayarda kayıtlı Fortnite çökme raporu (CrashContext.runtime-xml) bulunamadı.",
            None,
        );
    }
    Ok(diag)
}

#[tauri::command]
pub fn get_memory_stats(state: State<'_, AppState>) -> MemoryStats {
    state.collect_memory_stats()
}

#[tauri::command]
pub async fn optimize_memory_now(state: State<'_, AppState>) -> Result<MemoryCleanupResult> {
    let before = state.collect_memory_stats();
    if !state.viewer3d.is_modal_active() {
        state.viewer3d.stop_sidecar();
    }
    state.shop_img_cache.clear_ram_cache();
    {
        let mut g = state.image_data_url_cache.lock();
        g.clear();
        g.shrink_to_fit();
    }
    *state.free_games_cache.lock() = None;
    {
        let mut mg = state.manifest_bundle_cache.lock().await;
        mg.clear();
        mg.shrink_to_fit();
    }
    diagnostics::trim_process_working_set();
    let after = state.collect_memory_stats();
    let freed_bytes = before
        .rust_working_set_bytes
        .saturating_sub(after.rust_working_set_bytes);
    state.console.info(
        "system",
        format!(
            "Bellek optimize edildi (Rust RAM: {:.1} MB → {:.1} MB)",
            before.rust_working_set_bytes as f64 / (1024.0 * 1024.0),
            after.rust_working_set_bytes as f64 / (1024.0 * 1024.0),
        ),
        None,
    );
    Ok(MemoryCleanupResult {
        before,
        after,
        freed_bytes,
    })
}

// ── Twitch Drops Commands ────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct TwitchPollAuthResponse {
    pub status: String,
    pub account: Option<TwitchAccountSummary>,
    pub message: Option<String>,
}

#[tauri::command]
pub async fn get_twitch_drops_state(
    state: State<'_, AppState>,
) -> Result<TwitchDropsDashboardState> {
    Ok(state.twitch_drops.get_dashboard_state().await)
}

#[tauri::command]
pub async fn start_twitch_auth(state: State<'_, AppState>) -> Result<TwitchDeviceCodeSession> {
    start_twitch_device_auth(&state.twitch_drops.http).await
}

#[tauri::command]
pub async fn poll_twitch_auth(
    state: State<'_, AppState>,
    device_code: String,
) -> Result<TwitchPollAuthResponse> {
    match poll_twitch_device_auth(&state.twitch_drops.http, &device_code).await? {
        TwitchAuthPollResult::Pending => Ok(TwitchPollAuthResponse {
            status: "pending".into(),
            account: None,
            message: None,
        }),
        TwitchAuthPollResult::SlowDown => Ok(TwitchPollAuthResponse {
            status: "slow_down".into(),
            account: None,
            message: None,
        }),
        TwitchAuthPollResult::Expired => Ok(TwitchPollAuthResponse {
            status: "expired".into(),
            account: None,
            message: Some("Twitch yetkilendirme kodunun süresi doldu.".into()),
        }),
        TwitchAuthPollResult::Denied(reason) => Ok(TwitchPollAuthResponse {
            status: "denied".into(),
            account: None,
            message: Some(reason),
        }),
        TwitchAuthPollResult::Completed(account) => {
            let summary = state.twitch_drops.upsert_account(account).await?;
            Ok(TwitchPollAuthResponse {
                status: "completed".into(),
                account: Some(summary),
                message: None,
            })
        }
    }
}

#[tauri::command]
pub async fn login_twitch_with_token(
    state: State<'_, AppState>,
    token: String,
) -> Result<TwitchAccountSummary> {
    let account = login_with_twitch_token(&state.twitch_drops.http, &token).await?;
    state.twitch_drops.upsert_account(account).await
}

#[tauri::command]
pub async fn refresh_twitch_account(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<TwitchAccountSummary> {
    state.twitch_drops.refresh_account(&user_id).await
}

#[tauri::command]
pub async fn remove_twitch_account(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<TwitchDropsDashboardState> {
    state.twitch_drops.remove_account(&user_id).await
}

#[tauri::command]
pub async fn set_twitch_auto_start(
    state: State<'_, AppState>,
    user_id: String,
    auto_start: bool,
) -> Result<TwitchDropsDashboardState> {
    state
        .twitch_drops
        .set_auto_start(&user_id, auto_start)
        .await
}

#[tauri::command]
pub async fn get_twitch_campaigns(
    state: State<'_, AppState>,
    user_id: Option<String>,
    force_refresh: Option<bool>,
) -> Result<Vec<TwitchGameCampaignGroup>> {
    match state
        .twitch_drops
        .get_active_campaigns(user_id.as_deref(), force_refresh.unwrap_or(false))
        .await
    {
        Ok(groups) => {
            let diag = state
                .twitch_drops
                .last_campaigns_diag(user_id.as_deref());
            if groups.is_empty() {
                state.console.warn(
                    "twitch_campaigns",
                    format!(
                        "Aktif Twitch drop kampanyası boş döndü (0 oyun). [{}]",
                        diag.as_deref().unwrap_or("diag=yok")
                    ),
                    diag,
                );
            } else {
                let camp_count: usize = groups.iter().map(|g| g.campaigns.len()).sum();
                state.console.info(
                    "twitch_campaigns",
                    format!(
                        "Aktif Twitch kampanyaları yüklendi: {} oyun, {} kampanya.",
                        groups.len(),
                        camp_count
                    ),
                    diag,
                );
            }
            Ok(groups)
        }
        Err(err) => {
            state.console.warn(
                "twitch_campaigns",
                format!("Aktif Twitch kampanyaları alınamadı: {err}"),
                None,
            );
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn get_twitch_inventory(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<TwitchInventoryOverview> {
    state.console.info(
        "twitch_inventory",
        "Drop envanteri okunuyor.",
        None,
    );
    match state.twitch_drops.get_inventory_overview(&user_id).await {
        Ok(inventory) => {
            let reward_count = inventory
                .in_progress_campaigns
                .iter()
                .map(|campaign| campaign.rewards.len())
                .sum::<usize>();
            state.console.info(
                "twitch_inventory",
                format!(
                    "Drop envanteri alındı: {} devam eden kampanya, {} ödül kaydı, {} alınan ödül.",
                    inventory.in_progress_campaigns.len(),
                    reward_count,
                    inventory.awarded_drops.len()
                ),
                None,
            );
            Ok(inventory)
        }
        Err(err) => {
            state.console.warn(
                "twitch_inventory",
                "Drop envanteri alınamadı. Hesap oturumunu ve bağlantıyı kontrol edin.",
                None,
            );
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn add_twitch_drop_game(
    state: State<'_, AppState>,
    user_id: String,
    game_name: String,
    auto_start_now: Option<bool>,
) -> Result<TwitchDropsDashboardState> {
    state
        .twitch_drops
        .add_game_to_queue(&user_id, &game_name, auto_start_now.unwrap_or(true))
        .await
}

#[tauri::command]
pub async fn remove_twitch_drop_game(
    state: State<'_, AppState>,
    user_id: String,
    game_name: String,
) -> Result<TwitchDropsDashboardState> {
    state
        .twitch_drops
        .remove_game_from_queue(&user_id, &game_name)
        .await
}

#[tauri::command]
pub async fn prioritize_twitch_drop_game(
    state: State<'_, AppState>,
    user_id: String,
    game_name: String,
) -> Result<TwitchDropsDashboardState> {
    state
        .twitch_drops
        .prioritize_game(&user_id, &game_name)
        .await
}

#[tauri::command]
pub async fn start_twitch_miner(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<TwitchDropsDashboardState> {
    state.twitch_drops.start_account_miner(&user_id).await
}

#[tauri::command]
pub async fn stop_twitch_miner(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<TwitchDropsDashboardState> {
    state.twitch_drops.stop_account_miner(&user_id).await
}

#[tauri::command]
pub async fn wake_twitch_miner(
    state: State<'_, AppState>,
    user_id: String,
) -> Result<TwitchDropsDashboardState> {
    state.twitch_drops.wake_account_miner(&user_id).await
}

#[tauri::command]
pub async fn start_all_twitch_miners(
    state: State<'_, AppState>,
) -> Result<TwitchDropsDashboardState> {
    state.twitch_drops.start_all_miners().await
}

#[tauri::command]
pub async fn stop_all_twitch_miners(
    state: State<'_, AppState>,
) -> Result<TwitchDropsDashboardState> {
    state.twitch_drops.stop_all_miners().await
}

#[tauri::command]
pub async fn claim_twitch_drop(
    state: State<'_, AppState>,
    user_id: String,
    drop_instance_id: String,
    drop_id: Option<String>,
    game_name: Option<String>,
    drop_name: Option<String>,
) -> Result<String> {
    state
        .twitch_drops
        .manual_claim_drop(
            &user_id,
            &drop_instance_id,
            drop_id.as_deref(),
            game_name.as_deref(),
            drop_name.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn send_test_drop_notification(state: State<'_, AppState>) -> Result<()> {
    use crate::twitch::miner::TwitchDropClaimedEvent;

    let dashboard = state.twitch_drops.get_dashboard_state().await;
    // Prefer the most recent real claimed drop so the user sees a realistic item thumbnail!
    let sample = dashboard
        .accounts
        .iter()
        .find_map(|acc| {
            acc.claimed_history.first().map(|rec| TwitchDropClaimedEvent {
                user_id: acc.user_id.clone(),
                login: acc.login.clone(),
                display_name: acc.display_name.clone(),
                game_name: rec.game_name.clone(),
                drop_name: rec.drop_name.clone(),
                benefit_name: rec.benefit_name.clone(),
                benefit_image: rec.benefit_image.clone(),
                channel: rec.channel.clone(),
                required_minutes: rec.required_minutes,
                status_text: "Alındı".to_string(),
            })
        })
        .unwrap_or_else(|| {
            let first_acc = dashboard.accounts.first();
            TwitchDropClaimedEvent {
                user_id: first_acc.map(|a| a.user_id.clone()).unwrap_or_default(),
                login: first_acc
                    .map(|a| a.login.clone())
                    .unwrap_or_else(|| "withsay".to_string()),
                display_name: first_acc
                    .map(|a| a.display_name.clone())
                    .unwrap_or_else(|| "NexusDROP".to_string()),
                game_name: "Fortnite".to_string(),
                drop_name: "Örnek Twitch Drop Ödülü".to_string(),
                benefit_name: "Örnek Twitch Drop Ödülü".to_string(),
                benefit_image: None,
                channel: Some("fortnite".to_string()),
                required_minutes: 30,
                status_text: "Alındı".to_string(),
            }
        });

    crate::windows_notify::show_twitch_drop_windows_notification(
        &state.twitch_drops.http,
        &state.storage.base_dir,
        &sample,
    )
    .await
    .map_err(LauncherError::Launch)
}

// ── 3D Cosmetic Viewer (On-Demand CUE4Parse Sidecar & Optional Module) ───────

#[tauri::command]
pub async fn get_viewer3d_status(state: State<'_, AppState>) -> Result<Viewer3DStatus> {
    let installed_snap = state.installed.lock().clone();
    let settings_snap = state.settings.lock().clone();
    if state.viewer3d.is_module_installed() {
        let _ = state
            .viewer3d
            .check_remote_manifest_cached(&state.http, false)
            .await;
    }
    Ok(state.viewer3d.status(&installed_snap, &settings_snap).await)
}

#[tauri::command]
pub async fn ensure_viewer3d_started(
    state: State<'_, AppState>,
    prefetch_id: Option<String>,
) -> Result<Viewer3DStatus> {
    let installed_snap = state.installed.lock().clone();
    let settings_snap = state.settings.lock().clone();
    if state.viewer3d.is_module_installed() {
        let pre = state.viewer3d.status(&installed_snap, &settings_snap).await;
        if pre.update_available {
            state.viewer3d.stop_sidecar();
            return Ok(pre);
        }
        // Check remote manifest in background so startup is never blocked on Hugging Face latency
        let mgr = Arc::clone(&state.viewer3d);
        let http = state.http.clone();
        tauri::async_runtime::spawn(async move {
            let _ = mgr.check_remote_manifest_cached(&http, false).await;
        });
    }
    state
        .viewer3d
        .ensure_started(&installed_snap, &settings_snap, &state.console, prefetch_id, false)
        .await
}

#[tauri::command]
pub async fn prewarm_viewer3d(state: State<'_, AppState>) -> Result<()> {
    if !state.viewer3d.is_module_installed() {
        return Ok(());
    }
    let installed_snap = state.installed.lock().clone();
    let settings_snap = state.settings.lock().clone();
    let pre = state.viewer3d.status(&installed_snap, &settings_snap).await;
    if pre.update_available || !pre.fortnite_paks_found || pre.running {
        return Ok(());
    }
    let _ = state
        .viewer3d
        .ensure_started(&installed_snap, &settings_snap, &state.console, None, true)
        .await;
    Ok(())
}

#[tauri::command]
pub fn set_viewer3d_modal_active(state: State<'_, AppState>, active: bool) {
    state.viewer3d.set_modal_active(active);
}

#[tauri::command]
pub fn stop_viewer3d_sidecar(state: State<'_, AppState>) {
    state.viewer3d.stop_sidecar();
}

#[tauri::command]
pub async fn install_viewer3d_module(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Viewer3DStatus> {
    let installed_snap = state.installed.lock().clone();
    let settings_snap = state.settings.lock().clone();
    state
        .viewer3d
        .download_and_install_module(
            &app,
            &state.http,
            &installed_snap,
            &settings_snap,
            &state.console,
        )
        .await
}

#[tauri::command]
pub fn clear_viewer3d_cache(state: State<'_, AppState>) -> Result<u64> {
    state.viewer3d.clear_cache()
}

#[tauri::command]
pub fn uninstall_viewer3d_module(state: State<'_, AppState>) -> Result<u64> {
    state.viewer3d.uninstall_module()
}

#[tauri::command]
pub async fn get_all_fortnite_emotes(
    state: State<'_, AppState>,
) -> Result<Vec<CatalogEmoteItem>> {
    fortnite::get_all_fortnite_emotes(&state.http, &state.fortnite_caches).await
}

#[tauri::command]
pub async fn get_all_fortnite_shoes(
    state: State<'_, AppState>,
) -> Result<Vec<CatalogEmoteItem>> {
    fortnite::get_all_fortnite_shoes(&state.http, &state.fortnite_caches).await
}

#[tauri::command]
pub async fn get_all_fortnite_backpacks(
    state: State<'_, AppState>,
) -> Result<Vec<CatalogEmoteItem>> {
    fortnite::get_all_fortnite_backpacks(&state.http, &state.fortnite_caches).await
}

#[tauri::command]
pub async fn get_all_fortnite_pickaxes(
    state: State<'_, AppState>,
) -> Result<Vec<CatalogEmoteItem>> {
    fortnite::get_all_fortnite_pickaxes(&state.http, &state.fortnite_caches).await
}

#[tauri::command]
pub async fn send_mobile_notification(
    title: String,
    body: String,
    tab: Option<String>,
    image_url: Option<String>,
) -> Result<()> {
    crate::android_notify::push_alert(
        &title,
        &body,
        tab.as_deref().unwrap_or("home"),
        image_url.as_deref(),
    );
    Ok(())
}

#[tauri::command]
pub async fn open_battery_optimization_settings() -> Result<()> {
    crate::android_notify::request_open_battery_settings();
    Ok(())
}

// ── Remote PC Download Control Commands (Encrypted LAN + ntfy.sh) ────────────

#[cfg(not(mobile))]
fn sanitize_install_folder_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            other => other,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "EpicGame".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Starts a fresh install or delta update on PC triggered remotely from a paired mobile device.
#[cfg(not(mobile))]
pub async fn remote_start_install_or_update(
    app: &AppHandle,
    state: &AppState,
    app_name: String,
    namespace_hint: Option<String>,
    catalog_item_id_hint: Option<String>,
    title_hint: Option<String>,
) -> Result<String> {
    {
        let guard = state.active_download_ctrl.lock();
        if let Some((ref active_app, _)) = *guard {
            return Err(LauncherError::Download(format!(
                "PC'de zaten aktif bir indirme var ({active_app}). Önce onu tamamlayın veya duraklatıp iptal edin."
            )));
        }
    }

    let settings_snap = state.settings.lock().clone();
    let installed_snap = state.installed.lock().clone();
    let all_installed = library::collect_all_installed_games(&installed_snap, &settings_snap);

    let existing_installed = all_installed
        .values()
        .find(|g| g.app_name.eq_ignore_ascii_case(&app_name))
        .cloned();

    let cached_lib_match = {
        let cache = state.library_cache.lock();
        cache
            .values()
            .flat_map(|list| list.iter())
            .find(|g| g.app_name.eq_ignore_ascii_case(&app_name))
            .cloned()
    };

    let (eff_app_name, namespace, catalog_item_id, title, install_dir, prev_tags, is_update) =
        if let Some(inst) = existing_installed {
            (
                inst.app_name.clone(),
                if inst.namespace.is_empty() {
                    namespace_hint.unwrap_or_default()
                } else {
                    inst.namespace.clone()
                },
                if inst.catalog_item_id.is_empty() {
                    catalog_item_id_hint.unwrap_or_default()
                } else {
                    inst.catalog_item_id.clone()
                },
                if inst.title.is_empty() {
                    title_hint.unwrap_or_else(|| inst.app_name.clone())
                } else {
                    inst.title.clone()
                },
                inst.install_location.clone(),
                if inst.install_tags.is_empty() {
                    None
                } else {
                    Some(inst.install_tags.clone())
                },
                true,
            )
        } else {
            let eff_app = cached_lib_match
                .as_ref()
                .map(|g| g.app_name.clone())
                .unwrap_or_else(|| app_name.clone());
            let ns = cached_lib_match
                .as_ref()
                .map(|g| g.namespace.clone())
                .or(namespace_hint)
                .unwrap_or_default();
            let cid = cached_lib_match
                .as_ref()
                .map(|g| g.catalog_item_id.clone())
                .or(catalog_item_id_hint)
                .unwrap_or_default();
            let t = cached_lib_match
                .as_ref()
                .map(|g| g.title.clone())
                .or(title_hint)
                .unwrap_or_else(|| eff_app.clone());

            let base_dir = if crate::storage::can_write_to_dir(Path::new(&settings_snap.default_install_dir)) {
                PathBuf::from(&settings_snap.default_install_dir)
            } else {
                PathBuf::from(crate::storage::preferred_default_install_dir())
            };
            let folder_name = if eff_app.eq_ignore_ascii_case("Fortnite") {
                "Fortnite".to_string()
            } else {
                sanitize_install_folder_name(&t)
            };
            let full_dir = base_dir.join(folder_name).to_string_lossy().to_string();
            (eff_app, ns, cid, t, full_dir, None, false)
        };

    if namespace.trim().is_empty() || catalog_item_id.trim().is_empty() {
        return Err(LauncherError::Download(
            "Oyun kataloğu bilgisi (namespace/catalog_item_id) eksik; önce PC kütüphanesini yenileyin."
                .into(),
        ));
    }

    if !crate::storage::can_write_to_dir(Path::new(&install_dir)) {
        return Err(LauncherError::Download(format!(
            "PC kurulum klasörüne yazma izni yok ({install_dir}). PC Ayarlarından yazılabilir bir varsayılan klasör seçin."
        )));
    }

    let bundle =
        fetch_remote_manifest_any_account(state, &namespace, &catalog_item_id, &eff_app_name)
            .await?;

    let install_path = Path::new(&install_dir);
    let (_, resolved_tags_set) = crate::epic::sdl::build_and_resolve_sdl(
        &state.http,
        &eff_app_name,
        &bundle.manifest,
        bundle.sd_meta.as_ref(),
        if is_update { Some(install_path) } else { None },
        prev_tags.as_deref(),
        None,
    )
    .await;
    let mut selected_tags: Vec<String> = resolved_tags_set.into_iter().collect();
    selected_tags.sort();

    state
        .manifest_bundle_cache
        .lock()
        .await
        .insert(eff_app_name.clone(), bundle.clone());

    spawn_download_job(
        app.clone(),
        state,
        bundle,
        namespace,
        catalog_item_id,
        eff_app_name,
        title.clone(),
        install_dir,
        selected_tags,
        None,
        None,
        false,
        !is_update,
    )?;

    if is_update {
        Ok(format!("{title} için PC güncellemesi başlatıldı."))
    } else {
        Ok(format!("{title} PC'ye indiriliyor."))
    }
}

#[tauri::command]
pub fn remote_get_host_status(state: State<'_, AppState>) -> RemoteHostStatus {
    state.remote_control.host_status()
}

#[tauri::command]
pub fn remote_set_host_enabled(state: State<'_, AppState>, enabled: bool) -> RemoteHostStatus {
    state.remote_control.set_host_enabled(enabled)
}

#[tauri::command]
pub fn remote_regenerate_host_secret(state: State<'_, AppState>) -> RemoteHostStatus {
    state.remote_control.regenerate_host_secret()
}

#[tauri::command]
pub async fn remote_pair_pc(
    state: State<'_, AppState>,
    pairing_uri: String,
) -> Result<RemotePcStateResponse> {
    let cfg = remote_control::parse_pairing_uri(&pairing_uri)?;
    state.remote_control.save_paired_pc(cfg);
    let resp = remote_control::fetch_paired_pc_state(&state.http, &state.remote_control, true).await;
    Ok(resp)
}

#[tauri::command]
pub fn remote_unpair_pc(state: State<'_, AppState>) {
    state.remote_control.clear_paired_pc();
}

#[tauri::command]
pub async fn remote_fetch_pc_state(
    state: State<'_, AppState>,
    force_sync: Option<bool>,
) -> Result<RemotePcStateResponse> {
    let resp = remote_control::fetch_paired_pc_state(
        &state.http,
        &state.remote_control,
        force_sync.unwrap_or(false),
    )
    .await;
    Ok(resp)
}

#[tauri::command]
pub async fn remote_send_pc_command(
    state: State<'_, AppState>,
    action: String,
    app_name: Option<String>,
    namespace: Option<String>,
    catalog_item_id: Option<String>,
    title: Option<String>,
) -> Result<RemoteCommandResult> {
    remote_control::send_paired_pc_command(
        &state.http,
        &state.remote_control,
        action,
        app_name,
        namespace,
        catalog_item_id,
        title,
    )
    .await
}

#[tauri::command]
pub async fn remote_import_accounts_from_pc(
    state: State<'_, AppState>,
) -> Result<RemoteAccountSyncResult> {
    let bundle =
        remote_control::fetch_accounts_from_paired_pc(&state.http, &state.remote_control).await?;

    let mut epic_imported = 0usize;
    {
        let mut vault = state.vault.lock().await;
        for ea in bundle.epic_accounts {
            if ea.account_id.is_empty() || ea.device_id.is_empty() || ea.secret.is_empty() {
                continue;
            }
            let stored = StoredAccount {
                account_id: ea.account_id.clone(),
                display_name: ea.display_name,
                device_id: ea.device_id,
                secret: ea.secret,
                added_at: ea.added_at,
                avatar_url: ea.avatar_url,
                skin_featured_url: ea.skin_featured_url,
                skin_name: ea.skin_name,
                skin_id: ea.skin_id,
                rarity_color: ea.rarity_color,
                country: ea.country,
                email_masked: ea.email_masked,
                access_token: None,
                access_token_expires_at: None,
                refresh_token: None,
                refresh_token_expires_at: None,
                launcher_access_token: None,
                launcher_access_token_expires_at: None,
                session_valid: true,
            };
            if !vault.order.contains(&ea.account_id) {
                vault.order.push(ea.account_id.clone());
            }
            vault.accounts.insert(ea.account_id, stored);
            epic_imported += 1;
        }
        if vault.active_account_id.is_none() {
            if let Some(ref pc_active) = bundle.active_epic_account_id {
                if vault.accounts.contains_key(pc_active) {
                    vault.active_account_id = Some(pc_active.clone());
                }
            }
            if vault.active_account_id.is_none() {
                vault.active_account_id = vault.order.first().cloned();
            }
        }
        state.storage.save_vault(&vault)?;
    }

    let mut twitch_imported = 0usize;
    for ta in bundle.twitch_accounts {
        if ta.user_id.is_empty() || ta.access_token.is_empty() {
            continue;
        }
        let stored_tw = crate::twitch::storage::StoredTwitchAccount {
            user_id: ta.user_id,
            login: ta.login,
            display_name: ta.display_name,
            avatar_url: ta.avatar_url,
            access_token: ta.access_token,
            refresh_token: ta.refresh_token,
            client_id: ta.client_id,
            unique_id: ta.unique_id,
            added_at: ta.added_at,
            session_valid: true,
            queue: ta.queue,
            auto_start: ta.auto_start,
            claimed_drop_ids: Vec::new(),
            claimed_history: Vec::new(),
        };
        if state.twitch_drops.upsert_account(stored_tw).await.is_ok() {
            twitch_imported += 1;
        }
    }

    let msg = format!("{epic_imported} Epic ve {twitch_imported} Twitch hesabı PC'den aktarıldı.");
    Ok(RemoteAccountSyncResult {
        epic_imported,
        twitch_imported,
        message: msg,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_epic_checkout_receipt_urls_safely() {
        let checkout = url::Url::parse(
            "https://payment-website-pci.ol.epicgames.com/payment/v1/purchase?purchaseToken=abc#/free-checkout",
        )
        .unwrap();
        assert!(!is_epic_receipt_url(&checkout));

        let receipt_hash = url::Url::parse(
            "https://payment-website-pci.ol.epicgames.com/payment/v1/purchase?purchaseToken=abc#/receipt",
        )
        .unwrap();
        assert!(is_epic_receipt_url(&receipt_hash));

        let receipt_path = url::Url::parse(
            "https://payment-website-pci.ol.epicgames.com/payment/v1/receipt?orderId=F123",
        )
        .unwrap();
        assert!(is_epic_receipt_url(&receipt_path));

        let evil = url::Url::parse("https://evil.example.com/#/receipt").unwrap();
        assert!(!is_epic_receipt_url(&evil));

        assert!(is_epic_receipt_url_for_token(&receipt_hash, "abc"));
        assert!(!is_epic_receipt_url_for_token(&receipt_hash, "different_tok"));
        assert!(is_epic_receipt_url_for_token(&receipt_path, "different_tok"));
    }
}
