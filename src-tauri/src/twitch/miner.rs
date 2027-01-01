use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex as AsyncMutex, Notify};

use crate::error::{LauncherError, Result};
use crate::twitch::auth::{
    fetch_twitch_user_profile, fetch_twitch_user_profile_authenticated, fetch_unique_id,
    try_refresh_twitch_token, validate_twitch_token_detailed, TokenValidationOutcome,
};
use crate::twitch::gql::{
    self, build_game_campaign_groups, build_inventory_overview, extract_awarded_names,
    format_box_art_url, is_watchable_drop_json, merge_campaign_values, name_matches,
    normalize_name, parse_game_drop_status, ClaimResult, HlsWatchState, LiveUserOutcome,
    TwitchAuthContext, TwitchGameCampaignGroup, TwitchInventoryOverview,
};
use crate::twitch::storage::{
    load_twitch_vault, save_twitch_vault, ClaimedDropRecord, StoredTwitchAccount,
    TwitchAccountSummary, TwitchVaultData,
};
use crate::twitch::{build_twitch_http_client, make_device_id};

const STALL_LIMIT: u32 = 24; // 24 * 30s = 12 minutes before switching channel
const CENTRAL_SLEEP_SECS: u64 = 1800; // 30-minute smart sleep after full rotation with no drops

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DropLogEntry {
    pub timestamp: String,
    pub level: String, // "info" | "success" | "warn" | "error"
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveDropProgressItem {
    pub drop_id: String,
    pub name: String,
    pub benefit_name: String,
    pub campaign_name: String,
    pub image_url: Option<String>,
    pub current_minutes: u32,
    pub required_minutes: u32,
    pub percent: u8,
    pub claimed: bool,
    pub drop_instance_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountMinerRuntime {
    pub user_id: String,
    /// "idle" | "starting" | "watching" | "sleeping" | "switching" | "auth_error" | "stopped"
    pub state: String,
    pub active_game: Option<String>,
    pub active_game_art: Option<String>,
    pub active_campaign_name: Option<String>,
    pub current_channel: Option<String>,
    pub current_channel_id: Option<String>,
    pub queue: Vec<String>,
    pub total_minutes: u32,
    pub session_minutes_total: u32,
    pub hls_active: bool,
    pub last_ping_ok: bool,
    pub sleep_until: Option<String>,
    pub status_message: String,
    pub drops: Vec<LiveDropProgressItem>,
    pub logs: Vec<DropLogEntry>,
    pub last_updated: String,
}

impl AccountMinerRuntime {
    pub fn new_idle(user_id: String, queue: Vec<String>) -> Self {
        let msg = if queue.is_empty() {
            "İzlemek için bir oyun seçin".to_string()
        } else {
            format!("Hazır ({} oyun kuyrukta)", queue.len())
        };
        Self {
            user_id,
            state: "idle".to_string(),
            active_game: None,
            active_game_art: None,
            active_campaign_name: None,
            current_channel: None,
            current_channel_id: None,
            queue,
            total_minutes: 0,
            session_minutes_total: 0,
            hls_active: false,
            last_ping_ok: false,
            sleep_until: None,
            status_message: msg,
            drops: Vec::new(),
            logs: Vec::new(),
            last_updated: Utc::now().to_rfc3339(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchDropClaimedEvent {
    pub user_id: String,
    pub login: String,
    pub display_name: String,
    pub game_name: String,
    pub drop_name: String,
    pub benefit_name: String,
    pub benefit_image: Option<String>,
    pub channel: Option<String>,
    pub required_minutes: u32,
    pub status_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchDropsDashboardState {
    pub accounts: Vec<TwitchAccountSummary>,
    pub runtimes: HashMap<String, AccountMinerRuntime>,
}

struct AccountControl {
    stop_flag: Arc<AtomicBool>,
    stop_notify: Arc<Notify>,
    wake_notify: Arc<Notify>,
    skip_game_flag: Arc<AtomicBool>,
    skip_notify: Arc<Notify>,
}

impl AccountControl {
    fn new() -> Self {
        Self {
            stop_flag: Arc::new(AtomicBool::new(false)),
            stop_notify: Arc::new(Notify::new()),
            wake_notify: Arc::new(Notify::new()),
            skip_game_flag: Arc::new(AtomicBool::new(false)),
            skip_notify: Arc::new(Notify::new()),
        }
    }

    fn request_stop(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.stop_notify.notify_waiters();
        self.wake_notify.notify_waiters();
        self.skip_notify.notify_waiters();
    }

    fn request_skip(&self) {
        self.skip_game_flag.store(true, Ordering::SeqCst);
        self.skip_notify.notify_waiters();
        self.wake_notify.notify_waiters();
    }

    fn request_wake(&self) {
        self.wake_notify.notify_waiters();
    }
}

/// Reason a single-game mining session ended.
#[derive(Debug, Clone)]
enum GameSessionOutcome {
    StoppedByUser,
    SkippedByUser,
    Completed { made_progress: bool },
    NoCampaignOrChannel { made_progress: bool },
    Stalled,
}

pub struct TwitchDropsManager {
    pub http: reqwest::Client,
    storage_dir: PathBuf,
    vault: Arc<AsyncMutex<TwitchVaultData>>,
    runtimes: Arc<Mutex<HashMap<String, AccountMinerRuntime>>>,
    controls: Arc<Mutex<HashMap<String, Arc<AccountControl>>>>,
    app_handle: Arc<Mutex<Option<AppHandle>>>,
    spade_url_cache: Arc<AsyncMutex<Option<String>>>,
    /// Short-lived per-user campaigns cache (45s) to prevent excessive GQL calls.
    campaigns_cache: Arc<AsyncMutex<HashMap<String, (Instant, Vec<Value>)>>>,
    /// Tracks last OAuth token validation/refresh per user so 4-hour Device Code tokens
    /// stay proactively refreshed across overnight/15-hour runs and idle UI views.
    token_checked_at: Arc<AsyncMutex<HashMap<String, Instant>>>,
    /// Last campaign discovery diagnostic string per user (safe, zero secrets) for Konsol logging.
    last_campaigns_diag: Arc<Mutex<HashMap<String, String>>>,
}

impl TwitchDropsManager {
    pub fn initialize(storage_dir: PathBuf) -> Arc<Self> {
        let vault = load_twitch_vault(&storage_dir).unwrap_or_default();
        let mut initial_runtimes = HashMap::new();
        for acc in vault.accounts.values() {
            initial_runtimes.insert(
                acc.user_id.clone(),
                AccountMinerRuntime::new_idle(acc.user_id.clone(), acc.queue.clone()),
            );
        }

        Arc::new(Self {
            http: build_twitch_http_client(),
            storage_dir,
            vault: Arc::new(AsyncMutex::new(vault)),
            runtimes: Arc::new(Mutex::new(initial_runtimes)),
            controls: Arc::new(Mutex::new(HashMap::new())),
            app_handle: Arc::new(Mutex::new(None)),
            spade_url_cache: Arc::new(AsyncMutex::new(None)),
            campaigns_cache: Arc::new(AsyncMutex::new(HashMap::new())),
            token_checked_at: Arc::new(AsyncMutex::new(HashMap::new())),
            last_campaigns_diag: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub fn attach_app_handle(&self, handle: AppHandle) {
        *self.app_handle.lock() = Some(handle);
    }

    pub fn shutdown_all(&self) {
        let ctrls: Vec<Arc<AccountControl>> = self.controls.lock().drain().map(|(_, c)| c).collect();
        for c in ctrls {
            c.request_stop();
        }
    }

    pub async fn get_dashboard_state(&self) -> TwitchDropsDashboardState {
        let accounts = self.vault.lock().await.summaries();
        let runtimes = self.runtimes.lock().clone();
        TwitchDropsDashboardState { accounts, runtimes }
    }

    pub async fn emit_state(&self) {
        let maybe_handle = self.app_handle.lock().clone();
        if let Some(handle) = maybe_handle {
            let snapshot = self.get_dashboard_state().await;
            #[cfg(target_os = "android")]
            {
                let active_rt = snapshot
                    .runtimes
                    .values()
                    .find(|rt| {
                        rt.state == "watching"
                            || rt.state == "starting"
                            || rt.state == "switching"
                            || rt.state == "sleeping"
                    });
                if let Some(rt) = active_rt {
                    let game = rt.active_game.as_deref().unwrap_or("Twitch Drops");
                    let next_drop = rt.drops.iter().find(|d| !d.claimed);
                    if let Some(d) = next_drop {
                        let ch = rt.current_channel.as_deref().unwrap_or("");
                        let title = format!("{} · %{}", game, d.percent);
                        let body = if ch.is_empty() {
                            format!("{} ({}/{})", d.name, d.current_minutes, d.required_minutes)
                        } else {
                            format!("{} · {} ({}/{})", d.name, ch, d.current_minutes, d.required_minutes)
                        };
                        crate::android_notify::push_drop_progress(true, &title, &body, d.percent, false);
                    } else {
                        crate::android_notify::push_drop_progress(
                            true,
                            &format!("{game} · Twitch Drops"),
                            &rt.status_message,
                            0,
                            true,
                        );
                    }
                } else {
                    crate::android_notify::push_drop_progress(false, "", "", 0, false);
                }
            }
            let _ = handle.emit("twitch-drop-state", &snapshot);
        }
    }

    fn emit_claimed_event(&self, ev: &TwitchDropClaimedEvent) {
        use tauri::Manager;

        let maybe_handle = self.app_handle.lock().clone();
        if let Some(handle) = maybe_handle {
            let _ = handle.emit("twitch-drop-claimed", ev);

            // Fire a native Windows 10/11 Toast notification (with the claimed item's image)
            // when enabled in Settings -> Droplar and (by default) when the app is hidden in
            // System Tray, minimized to taskbar, or unfocused in the background.
            if ev.status_text != "Zaten Hesaba Tanımlanmış" {
                let (notify_enabled, only_bg) = {
                    let st = handle.state::<crate::commands::AppState>();
                    let s = st.settings.lock();
                    (
                        s.twitch_drop_windows_notifications,
                        s.twitch_drop_notify_only_in_background,
                    )
                };

                #[cfg(not(mobile))]
                if notify_enabled {
                    let should_send = if only_bg {
                        match handle.get_webview_window("main") {
                            Some(win) => {
                                let visible = win.is_visible().unwrap_or(false);
                                let minimized = win.is_minimized().unwrap_or(false);
                                let focused = win.is_focused().unwrap_or(false);
                                !visible || minimized || !focused
                            }
                            None => true,
                        }
                    } else {
                        true
                    };

                    if should_send {
                        let http = self.http.clone();
                        let storage_dir = self.storage_dir.clone();
                        let ev_owned = ev.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = crate::windows_notify::show_twitch_drop_windows_notification(
                                &http,
                                &storage_dir,
                                &ev_owned,
                            )
                            .await;
                        });
                    }
                }
                #[cfg(mobile)]
                {
                    let _ = only_bg;
                    if notify_enabled {
                        let title = format!("🎉 Drop Alındı · {}", ev.game_name);
                        let body = format!("{} — {}", ev.drop_name, ev.benefit_name);
                        crate::android_notify::push_alert(
                            &title,
                            &body,
                            "drops",
                            ev.benefit_image.as_deref(),
                        );
                    }
                }
            }
        }
    }

    pub async fn upsert_account(&self, mut acc: StoredTwitchAccount) -> Result<TwitchAccountSummary> {
        let uid = acc.user_id.clone();
        // Stop any stale miner loop bound to an old/invalid token before saving fresh credentials
        if let Some(old_ctrl) = self.controls.lock().remove(&uid) {
            old_ctrl.request_stop();
        }
        let summary = {
            let mut vault = self.vault.lock().await;
            if let Some(existing) = vault.accounts.get(&uid) {
                // Preserve user's existing game queue, auto_start & claimed drop history on re-login!
                if acc.queue.is_empty() {
                    acc.queue = existing.queue.clone();
                }
                acc.auto_start = existing.auto_start;
                if acc.claimed_drop_ids.is_empty() {
                    acc.claimed_drop_ids = existing.claimed_drop_ids.clone();
                }
                if acc.claimed_history.is_empty() {
                    acc.claimed_history = existing.claimed_history.clone();
                }
            }
            acc.session_valid = true;
            if !vault.order.contains(&uid) {
                vault.order.push(uid.clone());
            }
            let summary = acc.to_summary();
            let queue = acc.queue.clone();
            vault.accounts.insert(uid.clone(), acc);
            save_twitch_vault(&self.storage_dir, &vault)?;

            let mut runtimes = self.runtimes.lock();
            runtimes
                .entry(uid.clone())
                .and_modify(|r| {
                    r.queue = queue.clone();
                    r.state = "idle".to_string();
                    r.active_game = None;
                    r.current_channel = None;
                    r.sleep_until = None;
                    r.status_message = "Oturum yenilendi, izlemeye hazır".to_string();
                    Self::push_log_locked(r, "success", "Twitch oturumu bağlandı ve doğrulandı.");
                })
                .or_insert_with(|| AccountMinerRuntime::new_idle(uid.clone(), queue));
            summary
        };

        self.campaigns_cache.lock().await.remove(&uid);
        self.token_checked_at.lock().await.remove(&uid);
        self.emit_state().await;
        Ok(summary)
    }

    pub async fn export_stored_accounts(&self) -> Vec<StoredTwitchAccount> {
        let vault = self.vault.lock().await;
        vault
            .order
            .iter()
            .filter_map(|id| vault.accounts.get(id).cloned())
            .collect()
    }

    pub async fn remove_account(&self, user_id: &str) -> Result<TwitchDropsDashboardState> {
        if let Some(ctrl) = self.controls.lock().remove(user_id) {
            ctrl.request_stop();
        }
        {
            let mut vault = self.vault.lock().await;
            vault.accounts.remove(user_id);
            vault.order.retain(|id| id != user_id);
            save_twitch_vault(&self.storage_dir, &vault)?;
        }
        self.runtimes.lock().remove(user_id);
        self.campaigns_cache.lock().await.remove(user_id);
        self.token_checked_at.lock().await.remove(user_id);
        self.emit_state().await;
        Ok(self.get_dashboard_state().await)
    }

    pub async fn refresh_account(&self, user_id: &str) -> Result<TwitchAccountSummary> {
        let mut acc = {
            let vault = self.vault.lock().await;
            vault
                .accounts
                .get(user_id)
                .cloned()
                .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?
        };

        let mut outcome = validate_twitch_token_detailed(&self.http, &acc.access_token).await;
        if matches!(outcome, TokenValidationOutcome::Unauthorized(_)) {
            if let Some(ref rt) = acc.refresh_token {
                if let Some((new_access, new_refresh)) =
                    try_refresh_twitch_token(&self.http, rt, &acc.client_id).await
                {
                    acc.access_token = new_access;
                    if let Some(nr) = new_refresh {
                        acc.refresh_token = Some(nr);
                    }
                    outcome = validate_twitch_token_detailed(&self.http, &acc.access_token).await;
                }
            }
        }

        match outcome {
            TokenValidationOutcome::Valid(v) => {
                acc.session_valid = true;
                if !v.login.is_empty() {
                    acc.login = v.login;
                }
                if !v.client_id.is_empty() {
                    acc.client_id = v.client_id;
                }
                if acc.unique_id.is_empty() {
                    acc.unique_id = fetch_unique_id(&self.http).await;
                }
                let mut profile = fetch_twitch_user_profile_authenticated(
                    &self.http,
                    &acc.access_token,
                    &acc.client_id,
                    &acc.unique_id,
                )
                .await;
                if profile.avatar_url.is_none() || profile.display_name.is_none() {
                    let pub_profile = fetch_twitch_user_profile(
                        &self.http,
                        Some(&acc.login),
                        Some(&acc.user_id),
                    )
                    .await;
                    if profile.display_name.is_none() {
                        profile.display_name = pub_profile.display_name;
                    }
                    if profile.avatar_url.is_none() {
                        profile.avatar_url = pub_profile.avatar_url;
                    }
                    if profile.login.is_none() {
                        profile.login = pub_profile.login;
                    }
                }
                if let Some(dn) = profile.display_name {
                    acc.display_name = dn;
                }
                if let Some(av) = profile.avatar_url {
                    acc.avatar_url = Some(av);
                }
                if let Some(l) = profile.login {
                    acc.login = l;
                }
            }
            TokenValidationOutcome::Unauthorized(_)
            | TokenValidationOutcome::UnsupportedClient(_) => {
                acc.session_valid = false;
            }
            TokenValidationOutcome::TransientError(msg) => {
                // Keep existing session_valid untouched on transient network/server errors
                return Err(LauncherError::Auth(msg));
            }
        }

        let summary = acc.to_summary();
        {
            let mut vault = self.vault.lock().await;
            if vault.accounts.contains_key(user_id) {
                vault.accounts.insert(user_id.to_string(), acc);
                save_twitch_vault(&self.storage_dir, &vault)?;
            }
        }
        self.emit_state().await;
        Ok(summary)
    }

    pub async fn set_auto_start(
        &self,
        user_id: &str,
        auto_start: bool,
    ) -> Result<TwitchDropsDashboardState> {
        {
            let mut vault = self.vault.lock().await;
            let acc = vault
                .accounts
                .get_mut(user_id)
                .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?;
            acc.auto_start = auto_start;
            save_twitch_vault(&self.storage_dir, &vault)?;
        }
        self.emit_state().await;
        Ok(self.get_dashboard_state().await)
    }

    /// Adds a game to an account's drop queue and automatically starts/wakes the miner (like `/oto-drop`).
    pub async fn add_game_to_queue(
        self: &Arc<Self>,
        user_id: &str,
        game_name: &str,
        auto_start_now: bool,
    ) -> Result<TwitchDropsDashboardState> {
        let clean = game_name.trim().to_string();
        if clean.is_empty() {
            return Err(LauncherError::Auth("Oyun adı boş olamaz.".into()));
        }

        let updated_queue = {
            let mut vault = self.vault.lock().await;
            let (changed, queue_clone) = {
                let acc = vault
                    .accounts
                    .get_mut(user_id)
                    .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?;
                let exists = acc
                    .queue
                    .iter()
                    .any(|g| g.trim().eq_ignore_ascii_case(&clean));
                if !exists {
                    acc.queue.push(clean.clone());
                }
                (!exists, acc.queue.clone())
            };
            if changed {
                save_twitch_vault(&self.storage_dir, &vault)?;
            }
            queue_clone
        };

        {
            let mut runtimes = self.runtimes.lock();
            if let Some(rt) = runtimes.get_mut(user_id) {
                rt.queue = updated_queue.clone();
                if rt.state == "idle" || rt.state == "stopped" {
                    rt.status_message = format!("Hazır ({} oyun kuyrukta)", updated_queue.len());
                }
            }
        }

        // If already running & sleeping, wake immediately!
        let is_running = self.controls.lock().contains_key(user_id);
        if is_running {
            if let Some(ctrl) = self.controls.lock().get(user_id).cloned() {
                ctrl.request_wake();
            }
        } else if auto_start_now {
            self.start_account_miner(user_id).await?;
            return Ok(self.get_dashboard_state().await);
        }

        self.emit_state().await;
        Ok(self.get_dashboard_state().await)
    }

    pub async fn remove_game_from_queue(
        &self,
        user_id: &str,
        game_name: &str,
    ) -> Result<TwitchDropsDashboardState> {
        let target_lower = game_name.trim().to_lowercase();
        let (updated_queue, was_active) = {
            let mut vault = self.vault.lock().await;
            let queue_clone = {
                let acc = vault
                    .accounts
                    .get_mut(user_id)
                    .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?;
                acc.queue.retain(|g| g.trim().to_lowercase() != target_lower);
                acc.queue.clone()
            };
            save_twitch_vault(&self.storage_dir, &vault)?;

            let mut runtimes = self.runtimes.lock();
            let active_match = runtimes
                .get(user_id)
                .and_then(|r| r.active_game.as_ref())
                .map(|g| g.trim().to_lowercase() == target_lower)
                .unwrap_or(false);
            if let Some(rt) = runtimes.get_mut(user_id) {
                rt.queue = queue_clone.clone();
            }
            (queue_clone, active_match)
        };

        if updated_queue.is_empty() {
            if let Some(ctrl) = self.controls.lock().remove(user_id) {
                ctrl.request_stop();
            }
            let mut runtimes = self.runtimes.lock();
            if let Some(rt) = runtimes.get_mut(user_id) {
                rt.state = "idle".to_string();
                rt.active_game = None;
                rt.active_game_art = None;
                rt.active_campaign_name = None;
                rt.current_channel = None;
                rt.current_channel_id = None;
                rt.drops.clear();
                rt.sleep_until = None;
                rt.status_message = "İzlemek için bir oyun seçin".to_string();
            }
        } else if was_active {
            if let Some(ctrl) = self.controls.lock().get(user_id).cloned() {
                ctrl.request_skip();
            }
        }

        self.emit_state().await;
        Ok(self.get_dashboard_state().await)
    }

    /// Moves a game to the front of the queue and switches to watching it immediately.
    pub async fn prioritize_game(
        self: &Arc<Self>,
        user_id: &str,
        game_name: &str,
    ) -> Result<TwitchDropsDashboardState> {
        let target_lower = game_name.trim().to_lowercase();
        let updated_queue = {
            let mut vault = self.vault.lock().await;
            let queue_clone = {
                let acc = vault
                    .accounts
                    .get_mut(user_id)
                    .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?;
                if let Some(pos) = acc
                    .queue
                    .iter()
                    .position(|g| g.trim().to_lowercase() == target_lower)
                {
                    let item = acc.queue.remove(pos);
                    acc.queue.insert(0, item);
                } else {
                    acc.queue.insert(0, game_name.trim().to_string());
                }
                acc.queue.clone()
            };
            save_twitch_vault(&self.storage_dir, &vault)?;
            queue_clone
        };

        {
            let mut runtimes = self.runtimes.lock();
            if let Some(rt) = runtimes.get_mut(user_id) {
                rt.queue = updated_queue;
            }
        }

        let is_running = self.controls.lock().contains_key(user_id);
        if is_running {
            if let Some(ctrl) = self.controls.lock().get(user_id).cloned() {
                ctrl.request_skip();
            }
        } else {
            self.start_account_miner(user_id).await?;
            return Ok(self.get_dashboard_state().await);
        }

        self.emit_state().await;
        Ok(self.get_dashboard_state().await)
    }

    pub async fn start_account_miner(
        self: &Arc<Self>,
        user_id: &str,
    ) -> Result<TwitchDropsDashboardState> {
        let acc = {
            let vault = self.vault.lock().await;
            vault
                .accounts
                .get(user_id)
                .cloned()
                .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?
        };
        if acc.queue.is_empty() {
            return Err(LauncherError::Auth(
                "Önce bu hesap için izlenecek en az bir oyun seçin.".into(),
            ));
        }

        // If already running, just wake if sleeping
        let existing_ctrl = self.controls.lock().get(user_id).cloned();
        if let Some(existing) = existing_ctrl {
            existing.request_wake();
            return Ok(self.get_dashboard_state().await);
        }

        let ctrl = Arc::new(AccountControl::new());
        self.controls
            .lock()
            .insert(user_id.to_string(), ctrl.clone());

        {
            let mut runtimes = self.runtimes.lock();
            let rt = runtimes
                .entry(user_id.to_string())
                .or_insert_with(|| AccountMinerRuntime::new_idle(user_id.to_string(), acc.queue.clone()));
            rt.state = "starting".to_string();
            rt.queue = acc.queue.clone();
            rt.sleep_until = None;
            rt.status_message = "Twitch oturumu doğrulanıyor...".to_string();
            rt.last_updated = Utc::now().to_rfc3339();
        }
        self.emit_state().await;

        let mgr = Arc::clone(self);
        let uid = user_id.to_string();
        tokio::spawn(async move {
            mgr.run_account_loop(uid, ctrl).await;
        });

        Ok(self.get_dashboard_state().await)
    }

    pub async fn stop_account_miner(&self, user_id: &str) -> Result<TwitchDropsDashboardState> {
        if let Some(ctrl) = self.controls.lock().remove(user_id) {
            ctrl.request_stop();
        }
        let queue = {
            let vault = self.vault.lock().await;
            vault
                .accounts
                .get(user_id)
                .map(|a| a.queue.clone())
                .unwrap_or_default()
        };
        {
            let mut runtimes = self.runtimes.lock();
            if let Some(rt) = runtimes.get_mut(user_id) {
                rt.state = "stopped".to_string();
                rt.active_game = None;
                rt.current_channel = None;
                rt.current_channel_id = None;
                rt.hls_active = false;
                rt.sleep_until = None;
                rt.queue = queue;
                rt.status_message = "Durduruldu".to_string();
                rt.last_updated = Utc::now().to_rfc3339();
                Self::push_log_locked(rt, "info", "Miner kullanıcı tarafından durduruldu.");
            }
        }
        self.emit_state().await;
        Ok(self.get_dashboard_state().await)
    }

    pub async fn wake_account_miner(&self, user_id: &str) -> Result<TwitchDropsDashboardState> {
        if let Some(ctrl) = self.controls.lock().get(user_id).cloned() {
            ctrl.request_wake();
        }
        self.emit_state().await;
        Ok(self.get_dashboard_state().await)
    }

    pub async fn start_all_miners(self: &Arc<Self>) -> Result<TwitchDropsDashboardState> {
        let targets: Vec<String> = {
            let vault = self.vault.lock().await;
            vault
                .order
                .iter()
                .filter_map(|id| {
                    let a = vault.accounts.get(id)?;
                    if !a.queue.is_empty() && a.session_valid {
                        Some(id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        for uid in targets {
            let _ = self.start_account_miner(&uid).await;
        }
        Ok(self.get_dashboard_state().await)
    }

    pub async fn stop_all_miners(&self) -> Result<TwitchDropsDashboardState> {
        let ids: Vec<String> = self.controls.lock().keys().cloned().collect();
        for uid in ids {
            let _ = self.stop_account_miner(&uid).await;
        }
        Ok(self.get_dashboard_state().await)
    }

    /// Auto-resumes accounts that have `auto_start == true` and non-empty queues on launcher startup.
    pub async fn startup_resume_all(self: &Arc<Self>) {
        tokio::time::sleep(Duration::from_secs(4)).await;
        let targets: Vec<String> = {
            let vault = self.vault.lock().await;
            vault
                .order
                .iter()
                .filter_map(|id| {
                    let a = vault.accounts.get(id)?;
                    if a.auto_start && !a.queue.is_empty() && a.session_valid {
                        Some(id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        for uid in targets {
            let _ = self.start_account_miner(&uid).await;
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
    }

    /// Fetches active Twitch drop campaigns grouped by game for the visual Campaign Explorer.
    pub async fn get_active_campaigns(
        &self,
        user_id: Option<&str>,
        force_refresh: bool,
    ) -> Result<Vec<TwitchGameCampaignGroup>> {
        let mut acc = {
            let vault = self.vault.lock().await;
            if let Some(uid) = user_id {
                vault.accounts.get(uid).cloned()
            } else {
                vault
                    .order
                    .iter()
                    .find_map(|id| vault.accounts.get(id).filter(|a| a.session_valid).cloned())
                    .or_else(|| vault.accounts.values().next().cloned())
            }
        }
        .ok_or_else(|| {
            LauncherError::Auth("Kampanyaları görmek için önce bir Twitch hesabı bağlayın.".into())
        })?;

        let ctx = self.ensure_fresh_auth_context(&mut acc, force_refresh).await;
        // Opportunistically backfill missing avatar/displayName via authenticated currentUser
        // for accounts that previously linked while public WEB_CLIENT_ID was blocked by Twitch WAF.
        if acc.avatar_url.is_none() {
            let prof = fetch_twitch_user_profile_authenticated(
                &self.http,
                &acc.access_token,
                &acc.client_id,
                &ctx.device_id,
            )
            .await;
            if prof.avatar_url.is_some() || prof.display_name.is_some() {
                let mut changed = false;
                {
                    let mut vault = self.vault.lock().await;
                    if let Some(stored) = vault.accounts.get_mut(&acc.user_id) {
                        if stored.avatar_url.is_none() {
                            if let Some(av) = prof.avatar_url {
                                stored.avatar_url = Some(av);
                                changed = true;
                            }
                        }
                        if let Some(dn) = prof.display_name.filter(|s| !s.is_empty()) {
                            if stored.display_name != dn {
                                stored.display_name = dn;
                                changed = true;
                            }
                        }
                        if changed {
                            let _ = save_twitch_vault(&self.storage_dir, &vault);
                        }
                    }
                }
                if changed {
                    self.emit_state().await;
                }
            }
        }
        let raw_campaigns = self.get_campaigns_cached(&ctx, force_refresh).await;
        let (inv_campaigns, awarded_raw) = gql::fetch_inventory_raw(&self.http, &ctx).await;
        let awarded_names = extract_awarded_names(&awarded_raw);
        let claimed_ids = acc.claimed_set();

        // Sync any already-claimed IDs back to vault
        self.sync_claimed_from_campaigns(&acc.user_id, &raw_campaigns, &inv_campaigns)
            .await;

        Ok(build_game_campaign_groups(
            &raw_campaigns,
            &inv_campaigns,
            &claimed_ids,
            &awarded_names,
        ))
    }

    pub async fn get_inventory_overview(&self, user_id: &str) -> Result<TwitchInventoryOverview> {
        let mut acc = {
            let vault = self.vault.lock().await;
            vault
                .accounts
                .get(user_id)
                .cloned()
                .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?
        };
        let ctx = self.ensure_fresh_auth_context(&mut acc, false).await;
        let (mut inv_campaigns, awarded_raw) = gql::fetch_inventory_raw(&self.http, &ctx).await;
        // Device Code (`ue6666qo...`) tokens receive `inventory.dropCampaignsInProgress: null`.
        // Synthesize in-progress / recently claimed active campaigns from `DropChannelCampaignsProgress`
        // so the Inventory tab populates cleanly on every account!
        if inv_campaigns.is_empty() {
            let all_camps = self.get_campaigns_cached(&ctx, false).await;
            inv_campaigns = all_camps
                .into_iter()
                .filter(|c| {
                    c.get("timeBasedDrops")
                        .and_then(|v| v.as_array())
                        .is_some_and(|drops| {
                            drops.iter().any(|d| {
                                let s = d.get("self").unwrap_or(&Value::Null);
                                s.get("currentMinutesWatched")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(0)
                                    > 0
                                    || s.get("isClaimed")
                                        .and_then(|v| v.as_bool())
                                        .unwrap_or(false)
                            })
                        })
                })
                .collect();
        }
        let claimed_ids = acc.claimed_set();
        Ok(build_inventory_overview(
            &inv_campaigns,
            &awarded_raw,
            &claimed_ids,
        ))
    }

    pub async fn manual_claim_drop(
        &self,
        user_id: &str,
        drop_instance_id: &str,
        drop_id: Option<&str>,
        game_name: Option<&str>,
        drop_name: Option<&str>,
    ) -> Result<String> {
        let mut acc = {
            let vault = self.vault.lock().await;
            vault
                .accounts
                .get(user_id)
                .cloned()
                .ok_or_else(|| LauncherError::AccountNotFound(user_id.to_string()))?
        };
        let ctx = self.ensure_fresh_auth_context(&mut acc, true).await;
        match gql::claim_drop(&self.http, &ctx, drop_instance_id).await {
            ClaimResult::Claimed => {
                if let Some(did) = drop_id.filter(|s| !s.is_empty()) {
                    let rec = ClaimedDropRecord {
                        drop_id: did.to_string(),
                        game_name: game_name.unwrap_or("Twitch Drop").to_string(),
                        campaign_name: game_name.unwrap_or("Twitch Drop").to_string(),
                        drop_name: drop_name.unwrap_or("Drop Ödülü").to_string(),
                        benefit_name: drop_name.unwrap_or("Drop Ödülü").to_string(),
                        benefit_image: None,
                        game_art: None,
                        channel: None,
                        required_minutes: 0,
                        status_text: "Alındı".to_string(),
                        claimed_at: Utc::now().to_rfc3339(),
                    };
                    self.persist_claimed_drop(user_id, rec).await;
                }
                self.emit_state().await;
                Ok("Ödül başarıyla alındı!".to_string())
            }
            ClaimResult::AlreadyClaimed => {
                if let Some(did) = drop_id.filter(|s| !s.is_empty()) {
                    let mut vault = self.vault.lock().await;
                    if let Some(a) = vault.accounts.get_mut(user_id) {
                        if a.record_claimed_drop_id(did) {
                            let _ = save_twitch_vault(&self.storage_dir, &vault);
                        }
                    }
                }
                self.emit_state().await;
                Ok("Bu ödül zaten hesabınıza tanımlanmış.".to_string())
            }
            ClaimResult::Failed => Err(LauncherError::Auth(
                "Drop ödülü alınamadı. Birkaç saniye sonra tekrar deneyin.".into(),
            )),
        }
    }

    // ── Internal Miner Orchestration ─────────────────────────────────────────

    fn make_auth_context(&self, acc: &StoredTwitchAccount) -> TwitchAuthContext {
        TwitchAuthContext {
            user_id: acc.user_id.clone(),
            login: acc.login.clone(),
            token: acc.access_token.clone(),
            client_id: acc.client_id.clone(),
            device_id: if acc.unique_id.is_empty() {
                make_device_id()
            } else {
                acc.unique_id.clone()
            },
        }
    }

    /// Ensures the account's OAuth token is still valid and proactively refreshes it via
    /// `refresh_token` if expired OR within 30 minutes of expiring (~4h Device Code TTL).
    /// Cached for 30 minutes per user so UI refreshes stay instant.
    async fn ensure_fresh_auth_context(
        &self,
        acc: &mut StoredTwitchAccount,
        force_check: bool,
    ) -> TwitchAuthContext {
        if !force_check {
            let checked = self.token_checked_at.lock().await;
            if let Some(ts) = checked.get(&acc.user_id) {
                if ts.elapsed() < Duration::from_secs(1800) {
                    return self.make_auth_context(acc);
                }
            }
        }

        let outcome = validate_twitch_token_detailed(&self.http, &acc.access_token).await;
        let needs_refresh = match &outcome {
            TokenValidationOutcome::Unauthorized(_) => true,
            TokenValidationOutcome::Valid(v) => v.expires_in.is_some_and(|exp| exp > 0 && exp < 1800),
            _ => false,
        };

        if needs_refresh {
            if let Some(rt_tok) = acc.refresh_token.clone() {
                if let Some((new_access, new_refresh)) =
                    try_refresh_twitch_token(&self.http, &rt_tok, &acc.client_id).await
                {
                    acc.access_token = new_access;
                    if let Some(nr) = new_refresh {
                        acc.refresh_token = Some(nr);
                    }
                    acc.session_valid = true;
                    {
                        let mut vault = self.vault.lock().await;
                        if let Some(stored) = vault.accounts.get_mut(&acc.user_id) {
                            stored.access_token = acc.access_token.clone();
                            stored.refresh_token = acc.refresh_token.clone();
                            stored.session_valid = true;
                            let _ = save_twitch_vault(&self.storage_dir, &vault);
                        }
                    }
                    self.token_checked_at
                        .lock()
                        .await
                        .insert(acc.user_id.clone(), Instant::now());
                    return self.make_auth_context(acc);
                }
            }
        } else if matches!(outcome, TokenValidationOutcome::Valid(_)) {
            self.token_checked_at
                .lock()
                .await
                .insert(acc.user_id.clone(), Instant::now());
        }

        self.make_auth_context(acc)
    }

    /// Periodically refreshes a running miner's shared `TwitchAuthContext` from vault/Twitch
    /// so 6h–15h overnight drop runs never hit 401 when Device Code tokens rotate every ~4 hours.
    async fn refresh_live_auth_context(
        &self,
        user_id: &str,
        shared_ctx: &AsyncMutex<TwitchAuthContext>,
    ) {
        let mut acc = {
            let vault = self.vault.lock().await;
            match vault.accounts.get(user_id).cloned() {
                Some(a) => a,
                None => return,
            }
        };
        let prev_token = acc.access_token.clone();
        let fresh_ctx = self.ensure_fresh_auth_context(&mut acc, true).await;
        let token_changed = fresh_ctx.token != prev_token;
        *shared_ctx.lock().await = fresh_ctx;
        if token_changed {
            self.log_account(
                user_id,
                "info",
                "Twitch erişim anahtarı arka planda otomatik yenilendi.",
            )
            .await;
        }
    }

    pub fn last_campaigns_diag(&self, user_id: Option<&str>) -> Option<String> {
        let guard = self.last_campaigns_diag.lock();
        if let Some(uid) = user_id {
            if let Some(d) = guard.get(uid) {
                return Some(d.clone());
            }
        }
        guard.values().next().cloned()
    }

    async fn get_campaigns_cached(&self, ctx: &TwitchAuthContext, force: bool) -> Vec<Value> {
        if !force {
            let cache = self.campaigns_cache.lock().await;
            if let Some((ts, data)) = cache.get(&ctx.user_id) {
                if ts.elapsed() < Duration::from_secs(45) && !data.is_empty() {
                    return data.clone();
                }
            }
        }
        let (fetched, diag) = gql::fetch_all_campaigns_raw_diag(&self.http, ctx).await;
        self.last_campaigns_diag
            .lock()
            .insert(ctx.user_id.clone(), diag);
        if !fetched.is_empty() {
            self.campaigns_cache
                .lock()
                .await
                .insert(ctx.user_id.clone(), (Instant::now(), fetched.clone()));
            return fetched;
        }
        // Fallback to any existing cached copy on transient GQL outage
        let cache = self.campaigns_cache.lock().await;
        cache
            .get(&ctx.user_id)
            .map(|(_, d)| d.clone())
            .or_else(|| cache.values().next().map(|(_, d)| d.clone()))
            .unwrap_or_default()
    }

    async fn get_spade_url(&self, channel_login: &str) -> String {
        {
            let guard = self.spade_url_cache.lock().await;
            if let Some(ref url) = *guard {
                return url.clone();
            }
        }
        let fetched = gql::fetch_dynamic_spade_url(&self.http, channel_login).await;
        *self.spade_url_cache.lock().await = Some(fetched.clone());
        fetched
    }

    async fn sync_claimed_from_campaigns(
        &self,
        user_id: &str,
        raw_campaigns: &[Value],
        inv_campaigns: &[Value],
    ) {
        let mut newly_found = Vec::new();
        for c in raw_campaigns.iter().chain(inv_campaigns.iter()) {
            if let Some(drops) = c.get("timeBasedDrops").and_then(|v| v.as_array()) {
                for d in drops {
                    if d.pointer("/self/isClaimed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                    {
                        if let Some(did) = d.get("id").and_then(|v| v.as_str()) {
                            newly_found.push(did.to_string());
                        }
                    }
                }
            }
        }
        if newly_found.is_empty() {
            return;
        }
        let mut vault = self.vault.lock().await;
        if let Some(acc) = vault.accounts.get_mut(user_id) {
            let mut changed = false;
            for did in newly_found {
                if acc.record_claimed_drop_id(&did) {
                    changed = true;
                }
            }
            if changed {
                let _ = save_twitch_vault(&self.storage_dir, &vault);
            }
        }
    }

    async fn persist_claimed_drop(&self, user_id: &str, rec: ClaimedDropRecord) {
        let mut vault = self.vault.lock().await;
        if let Some(acc) = vault.accounts.get_mut(user_id) {
            acc.record_claimed_history(rec);
            let _ = save_twitch_vault(&self.storage_dir, &vault);
        }
    }

    fn push_log_locked(rt: &mut AccountMinerRuntime, level: &str, msg: impl Into<String>) {
        let entry = DropLogEntry {
            timestamp: chrono::Local::now().format("%H:%M:%S").to_string(),
            level: level.to_string(),
            message: msg.into(),
        };
        rt.logs.push(entry);
        if rt.logs.len() > 80 {
            let excess = rt.logs.len() - 80;
            rt.logs.drain(0..excess);
        }
        rt.last_updated = Utc::now().to_rfc3339();
    }

    async fn log_account(&self, user_id: &str, level: &str, msg: impl Into<String>) {
        {
            let mut runtimes = self.runtimes.lock();
            if let Some(rt) = runtimes.get_mut(user_id) {
                Self::push_log_locked(rt, level, msg);
            }
        }
        self.emit_state().await;
    }

    async fn update_runtime<F>(&self, user_id: &str, f: F)
    where
        F: FnOnce(&mut AccountMinerRuntime),
    {
        {
            let mut runtimes = self.runtimes.lock();
            if let Some(rt) = runtimes.get_mut(user_id) {
                f(rt);
                rt.last_updated = Utc::now().to_rfc3339();
            }
        }
        self.emit_state().await;
    }

    /// Account-level supervisor loop: cycles through the account's game queue,
    /// rotates completed/unavailable games to the back, and enters 30-min smart sleep
    /// when a full rotation finds no active watchable drops (matching umut.py DropQueue).
    async fn run_account_loop(self: Arc<Self>, user_id: String, ctrl: Arc<AccountControl>) {
        let mut consecutive_no_drops: usize = 0;

        loop {
            if ctrl.stop_flag.load(Ordering::SeqCst) {
                break;
            }

            // Pull fresh account snapshot from vault
            let mut acc = {
                let vault = self.vault.lock().await;
                match vault.accounts.get(&user_id).cloned() {
                    Some(a) => a,
                    None => break,
                }
            };

            if acc.queue.is_empty() {
                self.update_runtime(&user_id, |rt| {
                    rt.state = "idle".to_string();
                    rt.active_game = None;
                    rt.current_channel = None;
                    rt.drops.clear();
                    rt.status_message = "Kuyruk boş — izlemek için oyun ekleyin".to_string();
                })
                .await;
                break;
            }

            // Ensure unique_id is persisted
            if acc.unique_id.is_empty() {
                let uid_cookie = fetch_unique_id(&self.http).await;
                acc.unique_id = uid_cookie.clone();
                let mut vault = self.vault.lock().await;
                if let Some(stored) = vault.accounts.get_mut(&user_id) {
                    stored.unique_id = uid_cookie;
                    let _ = save_twitch_vault(&self.storage_dir, &vault);
                }
            }

            // Step 1: Authoritatively validate OAuth token via Twitch's official `oauth2/validate`.
            // NEVER invalidate `session_valid` on transient network errors, 5xx, or GQL Client-Integrity blocks!
            let mut val_outcome =
                validate_twitch_token_detailed(&self.http, &acc.access_token).await;
            let should_proactively_refresh = matches!(
                &val_outcome,
                TokenValidationOutcome::Unauthorized(_)
            ) || matches!(
                &val_outcome,
                TokenValidationOutcome::Valid(v) if v.expires_in.is_some_and(|exp| exp > 0 && exp < 1800)
            );
            if should_proactively_refresh {
                if let Some(ref rt_tok) = acc.refresh_token {
                    if let Some((new_access, new_refresh)) =
                        try_refresh_twitch_token(&self.http, rt_tok, &acc.client_id).await
                    {
                        acc.access_token = new_access.clone();
                        if let Some(nr) = new_refresh {
                            acc.refresh_token = Some(nr);
                        }
                        {
                            let mut vault = self.vault.lock().await;
                            if let Some(stored) = vault.accounts.get_mut(&user_id) {
                                stored.access_token = acc.access_token.clone();
                                stored.refresh_token = acc.refresh_token.clone();
                                stored.session_valid = true;
                                let _ = save_twitch_vault(&self.storage_dir, &vault);
                            }
                        }
                        val_outcome =
                            validate_twitch_token_detailed(&self.http, &acc.access_token).await;
                    }
                }
            }

            let validated = match val_outcome {
                TokenValidationOutcome::Valid(v) => v,
                TokenValidationOutcome::TransientError(err_msg) => {
                    self.update_runtime(&user_id, |rt| {
                        rt.state = "starting".to_string();
                        rt.status_message =
                            "Twitch bağlantısı bekleniyor, 20 sn sonra tekrar denenecek..."
                                .to_string();
                        Self::push_log_locked(
                            rt,
                            "warn",
                            format!("{err_msg} — 20 sn sonra yeniden denenecek."),
                        );
                    })
                    .await;
                    let _ = Self::cancellable_sleep(Duration::from_secs(20), &ctrl, true).await;
                    continue;
                }
                TokenValidationOutcome::Unauthorized(reason)
                | TokenValidationOutcome::UnsupportedClient(reason) => {
                    {
                        let mut vault = self.vault.lock().await;
                        if let Some(stored) = vault.accounts.get_mut(&user_id) {
                            stored.session_valid = false;
                            let _ = save_twitch_vault(&self.storage_dir, &vault);
                        }
                    }
                    self.update_runtime(&user_id, |rt| {
                        rt.state = "auth_error".to_string();
                        rt.active_game = None;
                        rt.current_channel = None;
                        rt.hls_active = false;
                        rt.status_message = reason.clone();
                        Self::push_log_locked(rt, "error", reason);
                    })
                    .await;
                    break;
                }
            };

            // Sync canonical user_id / login / client_id from oauth2/validate
            let mut acc_dirty = !acc.session_valid;
            acc.session_valid = true;
            if !validated.client_id.is_empty() && acc.client_id != validated.client_id {
                acc.client_id = validated.client_id.clone();
                acc_dirty = true;
            }
            if !validated.login.is_empty() && acc.login != validated.login {
                acc.login = validated.login.clone();
                acc_dirty = true;
            }

            let mut ctx = self.make_auth_context(&acc);
            if !validated.user_id.is_empty() {
                ctx.user_id = validated.user_id.clone();
            }
            if !validated.login.is_empty() {
                ctx.login = validated.login.clone();
            }

            // Step 2: Best-effort live GQL profile/session check (never resets valid OAuth session
            // when Twitch GQL returns Client-Integrity / VPN / scoped-client warnings!).
            let mut live_avatar: Option<String> = None;
            match gql::get_user_info_live_detailed(&self.http, &ctx).await {
                LiveUserOutcome::Ok { id, login, avatar } => {
                    if !id.is_empty() {
                        ctx.user_id = id;
                    }
                    if !login.is_empty() {
                        ctx.login = login;
                    }
                    live_avatar = avatar;
                }
                LiveUserOutcome::GqlRejected { status, detail } => {
                    self.log_account(
                        &user_id,
                        "warn",
                        format!(
                            "Twitch GQL oturum sorgusu kısıtlandı (HTTP {status}: {detail}) — doğrulanmış OAuth oturumu ile devam ediliyor."
                        ),
                    )
                    .await;
                }
                LiveUserOutcome::Unauthorized(detail) => {
                    // oauth2/validate already returned 200 OK, so GQL rejected only this client context
                    // (e.g. scoped/third-party OAuth token or VPN Integrity block). Log clearly without wiping vault!
                    self.log_account(
                        &user_id,
                        "warn",
                        format!(
                            "Twitch GQL yetkilendirme uyarısı (401: {detail}) — VPN/WARP açıksa kapatmanız önerilir; doğrulanmış oturumla devam ediliyor."
                        ),
                    )
                    .await;
                }
                LiveUserOutcome::NetworkError(detail) => {
                    self.log_account(
                        &user_id,
                        "warn",
                        format!("Twitch GQL geçici bağlantı hatası ({detail}) — devam ediliyor."),
                    )
                    .await;
                }
            }

            if acc_dirty || (live_avatar.is_some() && acc.avatar_url != live_avatar) {
                let avatar_updated = live_avatar.is_some() && acc.avatar_url != live_avatar;
                if let Some(ref av) = live_avatar {
                    acc.avatar_url = Some(av.clone());
                }
                {
                    let mut vault = self.vault.lock().await;
                    if let Some(stored) = vault.accounts.get_mut(&user_id) {
                        stored.session_valid = true;
                        stored.client_id = acc.client_id.clone();
                        stored.login = acc.login.clone();
                        if let Some(av) = live_avatar {
                            stored.avatar_url = Some(av);
                        }
                        let _ = save_twitch_vault(&self.storage_dir, &vault);
                    }
                }
                if avatar_updated {
                    self.emit_state().await;
                }
            }

            // Pick the front game from the persisted queue
            let target_game = acc.queue[0].clone();
            ctrl.skip_game_flag.store(false, Ordering::SeqCst);

            let outcome = self
                .mine_single_game(&acc, &ctx, &target_game, Arc::clone(&ctrl))
                .await;

            match outcome {
                GameSessionOutcome::StoppedByUser => break,
                GameSessionOutcome::SkippedByUser => {
                    // User prioritized another game or removed the active game — loop right away
                    consecutive_no_drops = 0;
                    continue;
                }
                GameSessionOutcome::Completed { .. }
                | GameSessionOutcome::NoCampaignOrChannel { .. }
                | GameSessionOutcome::Stalled => {
                    let made_progress = match outcome {
                        GameSessionOutcome::Completed { made_progress }
                        | GameSessionOutcome::NoCampaignOrChannel { made_progress } => {
                            made_progress
                        }
                        GameSessionOutcome::Stalled => false,
                        _ => false,
                    };

                    // Rotate the finished game to the back of the queue (exact umut.py rule)
                    let total_games = {
                        let mut vault = self.vault.lock().await;
                        let rotated = if let Some(stored) = vault.accounts.get_mut(&user_id) {
                            let mut changed = false;
                            if let Some(pos) = stored
                                .queue
                                .iter()
                                .position(|g| g.trim().eq_ignore_ascii_case(&target_game))
                            {
                                let item = stored.queue.remove(pos);
                                stored.queue.push(item);
                                changed = true;
                            }
                            Some((changed, stored.queue.clone()))
                        } else {
                            None
                        };
                        if let Some((changed, q_clone)) = rotated {
                            if changed {
                                let _ = save_twitch_vault(&self.storage_dir, &vault);
                            }
                            let len = q_clone.len();
                            let mut runtimes = self.runtimes.lock();
                            if let Some(rt) = runtimes.get_mut(&user_id) {
                                rt.queue = q_clone;
                            }
                            len
                        } else {
                            0
                        }
                    };

                    if total_games == 0 {
                        break;
                    }

                    if made_progress {
                        consecutive_no_drops = 0;
                    } else {
                        consecutive_no_drops += 1;
                    }

                    // Full rotation finished without active drops -> 30-minute smart sleep
                    if consecutive_no_drops >= total_games {
                        consecutive_no_drops = 0;
                        let wake_at =
                            Utc::now() + chrono::Duration::seconds(CENTRAL_SLEEP_SECS as i64);
                        self.update_runtime(&user_id, |rt| {
                            rt.state = "sleeping".to_string();
                            rt.active_game = None;
                            rt.active_game_art = None;
                            rt.active_campaign_name = None;
                            rt.current_channel = None;
                            rt.current_channel_id = None;
                            rt.hls_active = false;
                            rt.drops.clear();
                            rt.sleep_until = Some(wake_at.to_rfc3339());
                            rt.status_message = format!(
                                "Listedeki {} oyun tarandı, aktif drop yok — 30 dk uyku modunda",
                                total_games
                            );
                            Self::push_log_locked(
                                rt,
                                "info",
                                format!(
                                    "Listedeki tüm oyunlar ({total_games}) tarandı, aktif drop yok. 30 dakika uyku moduna geçildi."
                                ),
                            );
                        })
                        .await;

                        let woken = Self::cancellable_sleep(
                            Duration::from_secs(CENTRAL_SLEEP_SECS),
                            &ctrl,
                            true,
                        )
                        .await;
                        if ctrl.stop_flag.load(Ordering::SeqCst) {
                            break;
                        }
                        if woken {
                            self.log_account(
                                &user_id,
                                "info",
                                "Uyandırma sinyali alındı, oyunlar yeniden taranıyor...",
                            )
                            .await;
                        } else {
                            self.log_account(
                                &user_id,
                                "info",
                                "30 dakikalık uyku süresi doldu, oyunlar yeniden taranıyor...",
                            )
                            .await;
                        }
                        self.update_runtime(&user_id, |rt| {
                            rt.sleep_until = None;
                        })
                        .await;
                    } else {
                        self.log_account(
                            &user_id,
                            "info",
                            format!("Sıradaki oyuna geçiliyor... ({target_game} kuyruğun sonuna alındı)"),
                        )
                        .await;
                    }
                }
            }
        }

        // Remove control handle if it's still ours
        {
            let mut controls = self.controls.lock();
            if let Some(existing) = controls.get(&user_id) {
                if Arc::ptr_eq(existing, &ctrl) {
                    controls.remove(&user_id);
                }
            }
        }
        self.emit_state().await;
    }

    /// Sleeps for `dur`, waking early if stopped, skipped, or (if `wakeable`) woken.
    /// Returns `true` if woken early.
    async fn cancellable_sleep(dur: Duration, ctrl: &AccountControl, wakeable: bool) -> bool {
        if ctrl.stop_flag.load(Ordering::SeqCst) || ctrl.skip_game_flag.load(Ordering::SeqCst) {
            return true;
        }
        if wakeable {
            tokio::select! {
                _ = tokio::time::sleep(dur) => false,
                _ = ctrl.stop_notify.notified() => true,
                _ = ctrl.skip_notify.notified() => true,
                _ = ctrl.wake_notify.notified() => true,
            }
        } else {
            tokio::select! {
                _ = tokio::time::sleep(dur) => false,
                _ = ctrl.stop_notify.notified() => true,
                _ = ctrl.skip_notify.notified() => true,
            }
        }
    }

    /// Mines drops for a single target game with concurrent 30s drop sync & auto-claim +
    /// 60s minute-watched + 20s HLS segment watching loop (exact umut.py TwitchMiner logic).
    async fn mine_single_game(
        self: &Arc<Self>,
        acc: &StoredTwitchAccount,
        ctx: &TwitchAuthContext,
        game_name: &str,
        ctrl: Arc<AccountControl>,
    ) -> GameSessionOutcome {
        let user_id = acc.user_id.clone();
        let game_art = gql::get_game_art(&self.http, ctx, game_name).await;

        self.update_runtime(&user_id, |rt| {
            rt.state = "starting".to_string();
            rt.active_game = Some(game_name.to_string());
            rt.active_game_art = game_art.clone();
            rt.active_campaign_name = None;
            rt.current_channel = None;
            rt.current_channel_id = None;
            rt.total_minutes = 0;
            rt.hls_active = false;
            rt.sleep_until = None;
            rt.drops.clear();
            rt.status_message = format!("{game_name} için aktif kampanya ve yayıncı aranıyor...");
            Self::push_log_locked(rt, "info", format!("Miner başlatıldı → Hedef: {game_name}"));
        })
        .await;

        // Shared mutable state between watch loop and drop_sync_loop
        let shared_ctx: Arc<AsyncMutex<TwitchAuthContext>> =
            Arc::new(AsyncMutex::new(ctx.clone()));
        let game_running = Arc::new(AtomicBool::new(true));
        let game_stop_notify = Arc::new(Notify::new());
        let blacklisted_channels: Arc<AsyncMutex<HashSet<String>>> =
            Arc::new(AsyncMutex::new(HashSet::new()));
        let blacklisted_campaigns: Arc<AsyncMutex<HashSet<String>>> =
            Arc::new(AsyncMutex::new(HashSet::new()));
        let cached_channel: Arc<AsyncMutex<Option<String>>> = Arc::new(AsyncMutex::new(None));
        let current_channel_info: Arc<AsyncMutex<Option<(String, String)>>> =
            Arc::new(AsyncMutex::new(None)); // (login, channel_id)
        let awarded_names_arc: Arc<AsyncMutex<HashSet<String>>> =
            Arc::new(AsyncMutex::new(HashSet::new()));
        let total_minutes_arc = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let newly_claimed_arc = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let progress_made_arc = Arc::new(AtomicBool::new(false));
        let sync_outcome: Arc<Mutex<Option<GameSessionOutcome>>> = Arc::new(Mutex::new(None));
        let reset_hls_flag = Arc::new(AtomicBool::new(false));

        // ── Spawn concurrent drop_sync_loop (first check after 5s, then every 30s) ──
        let sync_handle = {
            let mgr = Arc::clone(self);
            let shared_ctx = Arc::clone(&shared_ctx);
            let sync_user_id = user_id.clone();
            let acc_login = acc.login.clone();
            let acc_display = acc.display_name.clone();
            let game_name = game_name.to_string();
            let game_art = game_art.clone();
            let ctrl = Arc::clone(&ctrl);
            let game_running = Arc::clone(&game_running);
            let game_stop_notify = Arc::clone(&game_stop_notify);
            let blacklisted_channels = Arc::clone(&blacklisted_channels);
            let cached_channel = Arc::clone(&cached_channel);
            let current_channel_info = Arc::clone(&current_channel_info);
            let awarded_names_arc = Arc::clone(&awarded_names_arc);
            let total_minutes_arc = Arc::clone(&total_minutes_arc);
            let newly_claimed_arc = Arc::clone(&newly_claimed_arc);
            let progress_made_arc = Arc::clone(&progress_made_arc);
            let sync_outcome = Arc::clone(&sync_outcome);
            let reset_hls_flag = Arc::clone(&reset_hls_flag);

            tokio::spawn(async move {
                let mut first_iter = true;
                let mut last_token_refresh = Instant::now();
                let mut no_campaign_count: u32 = 0;
                let mut last_progress: Option<(u32, u32)> = None;
                let mut stalled_ping_count: u32 = 0;
                let mut stalled_channel_switches: u32 = 0;
                let mut outside_inventory_stall: u32 = 0;
                let mut no_inst_id_count: u32 = 0;

                while game_running.load(Ordering::SeqCst)
                    && !ctrl.stop_flag.load(Ordering::SeqCst)
                    && !ctrl.skip_game_flag.load(Ordering::SeqCst)
                {
                    // Proactively refresh 4-hour Device Code tokens every 45 min during long runs!
                    if last_token_refresh.elapsed() >= Duration::from_secs(2700) {
                        mgr.refresh_live_auth_context(&sync_user_id, &shared_ctx)
                            .await;
                        last_token_refresh = Instant::now();
                    }
                    let ctx = shared_ctx.lock().await.clone();

                    let (mut inv_campaigns, awarded_raw) =
                        gql::fetch_inventory_raw(&mgr.http, &ctx).await;
                    let mut api_campaigns = mgr.get_campaigns_cached(&ctx, first_iter).await;
                    let ch_snapshot = current_channel_info.lock().await.clone();
                    let mut fallback_art: Option<String> = None;

                    // On Device Code (`ue6666qo...`) tokens, `inventory.dropCampaignsInProgress`
                    // returns `null`, whereas authenticated `DropChannelCampaignsProgress` on the
                    // watched channel returns REAL-TIME per-drop minutes, CLAIMED status, and
                    // claimable drop IDs on every 30s tick!
                    let need_live_ch_camps = inv_campaigns.is_empty()
                        || !api_campaigns.iter().any(|c| {
                            let cg = c
                                .pointer("/game/displayName")
                                .or_else(|| c.pointer("/game/name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let cname = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            name_matches(&game_name, cg) || name_matches(&game_name, cname)
                        });
                    if need_live_ch_camps {
                        if let Some((_, ref ch_id)) = ch_snapshot {
                            let ch_camps =
                                gql::fetch_channel_campaigns_raw(&mgr.http, &ctx, ch_id).await;
                            if !ch_camps.is_empty() {
                                fallback_art = ch_camps.iter().find_map(|c| {
                                    format_box_art_url(
                                        c.pointer("/game/boxArtURL").and_then(|v| v.as_str()),
                                    )
                                });
                                for ch_c in ch_camps {
                                    let cid = ch_c
                                        .get("id")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    if !cid.is_empty() {
                                        if let Some(pos) = api_campaigns.iter().position(|existing| {
                                            existing.get("id").and_then(|v| v.as_str())
                                                == Some(cid.as_str())
                                        }) {
                                            let existing = api_campaigns[pos].clone();
                                            api_campaigns[pos] =
                                                merge_campaign_values(existing, ch_c);
                                        } else {
                                            api_campaigns.push(ch_c);
                                        }
                                    } else {
                                        api_campaigns.push(ch_c);
                                    }
                                }
                            }
                        }
                    }

                    // Synthesize `inv_campaigns` from live `DropChannelCampaignsProgress` progress
                    // whenever `inventory.dropCampaignsInProgress` is empty (Device Code tokens)
                    // so Step 4 stall tracking & auto-claiming work identically to Android tokens!
                    if inv_campaigns.is_empty() {
                        for c in &api_campaigns {
                            let cg = c
                                .pointer("/game/displayName")
                                .or_else(|| c.pointer("/game/name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let cname = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            if !name_matches(&game_name, cg) && !name_matches(&game_name, cname) {
                                continue;
                            }
                            let has_prog_or_claim = c
                                .get("timeBasedDrops")
                                .and_then(|v| v.as_array())
                                .is_some_and(|drops| {
                                    drops.iter().any(|d| {
                                        if !is_watchable_drop_json(d) {
                                            return false;
                                        }
                                        let s = d.get("self").unwrap_or(&Value::Null);
                                        s.get("currentMinutesWatched")
                                            .and_then(|v| v.as_u64())
                                            .unwrap_or(0)
                                            > 0
                                            || s.get("isClaimed")
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(false)
                                    })
                                });
                            if has_prog_or_claim {
                                inv_campaigns.push(c.clone());
                            }
                        }
                    }

                    let awarded_names = extract_awarded_names(&awarded_raw);
                    *awarded_names_arc.lock().await = awarded_names.clone();
                    mgr.sync_claimed_from_campaigns(&ctx.user_id, &api_campaigns, &inv_campaigns)
                        .await;

                    let claimed_ids = {
                        let vault = mgr.vault.lock().await;
                        vault
                            .accounts
                            .get(&ctx.user_id)
                            .map(StoredTwitchAccount::claimed_set)
                            .unwrap_or_default()
                    };

                    let status = parse_game_drop_status(
                        &game_name,
                        &inv_campaigns,
                        &api_campaigns,
                        &claimed_ids,
                        &awarded_names,
                    );

                    // Update live drop progress items for the React UI
                    let mut session_prog = if let Some((ref ch_login, ref ch_id)) = ch_snapshot {
                        gql::init_session(&mgr.http, &ctx, ch_login, Some(ch_id)).await
                    } else {
                        None
                    };
                    // Fallback: query channel-level drop progress (matching umut.py _get_channel_progress_minutes)
                    // when DropCurrentSessionContext hasn't populated yet
                    if session_prog.is_none() {
                        if let Some((_, ref ch_id)) = ch_snapshot {
                            let ch_mins = gql::get_channel_progress_minutes(
                                &mgr.http,
                                &ctx,
                                ch_id,
                                &game_name,
                            )
                            .await;
                            if ch_mins > 0 {
                                session_prog = Some(gql::SessionDropProgress {
                                    current_minutes: ch_mins,
                                    required_minutes: 0,
                                    drop_id: String::new(),
                                    game_name: game_name.clone(),
                                });
                            }
                        }
                    }
                    let live_drops = build_live_drops_list(
                        &game_name,
                        &inv_campaigns,
                        &api_campaigns,
                        &claimed_ids,
                        &awarded_names,
                        session_prog.as_ref(),
                    );
                    if fallback_art.is_none() {
                        fallback_art = api_campaigns
                            .iter()
                            .chain(inv_campaigns.iter())
                            .find_map(|c| {
                                let cg = c
                                    .pointer("/game/displayName")
                                    .or_else(|| c.pointer("/game/name"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                if name_matches(&game_name, cg) {
                                    format_box_art_url(
                                        c.pointer("/game/boxArtURL").and_then(|v| v.as_str()),
                                    )
                                } else {
                                    None
                                }
                            });
                    }
                    let active_camp_name = live_drops.first().map(|d| d.campaign_name.clone());
                    mgr.update_runtime(&ctx.user_id, |rt| {
                        if !live_drops.is_empty() || rt.drops.is_empty() {
                            rt.drops = live_drops;
                        }
                        if active_camp_name.is_some() {
                            rt.active_campaign_name = active_camp_name;
                        }
                        if rt.active_game_art.is_none() && fallback_art.is_some() {
                            rt.active_game_art = fallback_art;
                        }
                    })
                    .await;

                    // 1. All watchable drops already claimed
                    if status.all_watchable_done {
                        let made_prog = total_minutes_arc.load(Ordering::SeqCst) > 0
                            || newly_claimed_arc.load(Ordering::SeqCst) > 0
                            || progress_made_arc.load(Ordering::SeqCst);
                        mgr.log_account(
                            &ctx.user_id,
                            "success",
                            format!("{game_name} için izlenebilir tüm drop'lar alındı."),
                        )
                        .await;
                        *sync_outcome.lock() = Some(GameSessionOutcome::Completed {
                            made_progress: made_prog,
                        });
                        game_running.store(false, Ordering::SeqCst);
                        game_stop_notify.notify_waiters();
                        return;
                    }

                    // 2. Active campaign exists, but all drops require subscriptions
                    if status.has_active_campaign && status.total_watchable_drops == 0 {
                        mgr.log_account(
                            &ctx.user_id,
                            "warn",
                            format!(
                                "{game_name} kampanyası sadece abonelik ödülleri içeriyor (izlenebilir drop yok), atlanıyor."
                            ),
                        )
                        .await;
                        *sync_outcome.lock() = Some(GameSessionOutcome::NoCampaignOrChannel {
                            made_progress: false,
                        });
                        game_running.store(false, Ordering::SeqCst);
                        game_stop_notify.notify_waiters();
                        return;
                    }

                    // 3. No active campaign at all
                    if status.no_campaign {
                        no_campaign_count += 1;
                        if no_campaign_count >= 2 {
                            mgr.log_account(
                                &ctx.user_id,
                                "info",
                                format!(
                                    "{game_name} için aktif drop kampanyası bulunamadı, sıradaki oyuna geçiliyor."
                                ),
                            )
                            .await;
                            *sync_outcome.lock() = Some(GameSessionOutcome::NoCampaignOrChannel {
                                made_progress: false,
                            });
                            game_running.store(false, Ordering::SeqCst);
                            game_stop_notify.notify_waiters();
                            return;
                        } else {
                            mgr.log_account(
                                &ctx.user_id,
                                "info",
                                format!(
                                    "{game_name} kampanya senkronizasyonu bekleniyor ({no_campaign_count}/2)..."
                                ),
                            )
                            .await;
                        }
                    } else {
                        no_campaign_count = 0;
                    }

                    // 4. Inspect inventory drops for stall detection & automatic claiming
                    let mut all_claimed_in_inv = true;
                    if status.in_inventory {
                        for c in &inv_campaigns {
                            let cg = c
                                .pointer("/game/displayName")
                                .or_else(|| c.pointer("/game/name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if !name_matches(&game_name, cg) {
                                continue;
                            }
                            let camp_name = c
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or(&game_name)
                                .to_string();
                            let Some(drops) = c.get("timeBasedDrops").and_then(|v| v.as_array())
                            else {
                                continue;
                            };

                            for d in drops {
                                if !is_watchable_drop_json(d) {
                                    continue;
                                }
                                let Some(d_self) = d.get("self").filter(|s| !s.is_null()) else {
                                    continue;
                                };
                                let drop_id = d
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let drop_name = d
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Drop")
                                    .to_string();
                                let inst_id = d_self
                                    .get("dropInstanceID")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string)
                                    .filter(|s| !s.is_empty());
                                let cur = d_self
                                    .get("currentMinutesWatched")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(0) as u32;
                                let req = d
                                    .get("requiredMinutesWatched")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(0) as u32;

                                let norm_d = normalize_name(&drop_name);
                                let claimed = d_self
                                    .get("isClaimed")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false)
                                    || claimed_ids.contains(&drop_id)
                                    || awarded_names.contains(&norm_d);

                                if claimed {
                                    continue;
                                }
                                all_claimed_in_inv = false;

                                let benefit = d
                                    .get("benefitEdges")
                                    .and_then(|v| v.as_array())
                                    .and_then(|arr| arr.first())
                                    .and_then(|e| e.get("benefit"));
                                let benefit_name = benefit
                                    .and_then(|b| b.get("name"))
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or_else(|| drop_name.clone());
                                let benefit_image = benefit
                                    .and_then(|b| b.get("imageAssetURL"))
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string);

                                // Stall tracking (exact umut.py thresholds)
                                let cur_prog = (cur, req);
                                match last_progress {
                                    None => {
                                        last_progress = Some(cur_prog);
                                        stalled_ping_count = 0;
                                    }
                                    Some(prev) if prev == cur_prog => {
                                        stalled_ping_count += 1;
                                        if stalled_ping_count % 4 == 0 {
                                            mgr.log_account(
                                                &ctx.user_id,
                                                "info",
                                                format!(
                                                    "İlerleme bekleniyor ({stalled_ping_count}/{STALL_LIMIT}): {cur}/{req} dk — {drop_name}"
                                                ),
                                            )
                                            .await;
                                        }
                                        if stalled_ping_count >= STALL_LIMIT {
                                            if let Some((ref ch_login, _)) = ch_snapshot {
                                                blacklisted_channels
                                                    .lock()
                                                    .await
                                                    .insert(ch_login.to_lowercase());
                                            }
                                            stalled_channel_switches += 1;
                                            if stalled_channel_switches < 2 {
                                                mgr.log_account(
                                                    &ctx.user_id,
                                                    "warn",
                                                    format!(
                                                        "{game_name}: 12 dk boyunca ilerleme olmadı. Başka kanal deneniyor ({stalled_channel_switches}/2)..."
                                                    ),
                                                )
                                                .await;
                                                stalled_ping_count = 0;
                                                *cached_channel.lock().await = None;
                                                reset_hls_flag.store(true, Ordering::SeqCst);
                                            } else {
                                                mgr.log_account(
                                                    &ctx.user_id,
                                                    "warn",
                                                    format!(
                                                        "{game_name}: 2 farklı kanalda ilerleme kaydedilemedi (stall). Sıradaki oyuna geçiliyor."
                                                    ),
                                                )
                                                .await;
                                                *sync_outcome.lock() =
                                                    Some(GameSessionOutcome::Stalled);
                                                game_running.store(false, Ordering::SeqCst);
                                                game_stop_notify.notify_waiters();
                                                return;
                                            }
                                        }
                                    }
                                    Some(_) => {
                                        last_progress = Some(cur_prog);
                                        stalled_ping_count = 0;
                                        stalled_channel_switches = 0;
                                        outside_inventory_stall = 0;
                                        progress_made_arc.store(true, Ordering::SeqCst);
                                    }
                                }

                                // Auto-claim when ready!
                                if req > 0 && cur >= req {
                                    let (is_auto_grant, claim_res) = if let Some(ref iid) = inst_id
                                    {
                                        no_inst_id_count = 0;
                                        mgr.log_account(
                                            &ctx.user_id,
                                            "info",
                                            format!("Drop hazır → {drop_name} alınıyor..."),
                                        )
                                        .await;
                                        (false, gql::claim_drop(&mgr.http, &ctx, iid).await)
                                    } else {
                                        no_inst_id_count += 1;
                                        if no_inst_id_count < 2 {
                                            mgr.log_account(
                                                &ctx.user_id,
                                                "info",
                                                format!(
                                                    "Drop hazır, instanceID bekleniyor ({no_inst_id_count}/2): {drop_name}"
                                                ),
                                            )
                                            .await;
                                            tokio::time::sleep(Duration::from_secs(4)).await;
                                            break;
                                        } else {
                                            (true, ClaimResult::Claimed)
                                        }
                                    };

                                    if is_auto_grant
                                        || matches!(
                                            claim_res,
                                            ClaimResult::Claimed | ClaimResult::AlreadyClaimed
                                        )
                                    {
                                        no_inst_id_count = 0;
                                        last_progress = None;
                                        stalled_ping_count = 0;
                                        progress_made_arc.store(true, Ordering::SeqCst);
                                        newly_claimed_arc.fetch_add(1, Ordering::SeqCst);

                                        let status_text = if is_auto_grant {
                                            "Otomatik Tanımlandı"
                                        } else if claim_res == ClaimResult::Claimed {
                                            "Alındı"
                                        } else {
                                            "Zaten Hesaba Tanımlanmış"
                                        }
                                        .to_string();

                                        let ch_name = ch_snapshot.as_ref().map(|(l, _)| l.clone());
                                        let rec = ClaimedDropRecord {
                                            drop_id: drop_id.clone(),
                                            game_name: game_name.clone(),
                                            campaign_name: camp_name.clone(),
                                            drop_name: drop_name.clone(),
                                            benefit_name: benefit_name.clone(),
                                            benefit_image: benefit_image.clone(),
                                            game_art: game_art.clone(),
                                            channel: ch_name.clone(),
                                            required_minutes: req,
                                            status_text: status_text.clone(),
                                            claimed_at: Utc::now().to_rfc3339(),
                                        };
                                        mgr.persist_claimed_drop(&ctx.user_id, rec).await;
                                        mgr.log_account(
                                            &ctx.user_id,
                                            "success",
                                            format!(
                                                "DROP ALINDI → {benefit_name} ({game_name}, {req} dk)"
                                            ),
                                        )
                                        .await;
                                        mgr.emit_claimed_event(&TwitchDropClaimedEvent {
                                            user_id: ctx.user_id.clone(),
                                            login: acc_login.clone(),
                                            display_name: acc_display.clone(),
                                            game_name: game_name.clone(),
                                            drop_name,
                                            benefit_name,
                                            benefit_image,
                                            channel: ch_name,
                                            required_minutes: req,
                                            status_text,
                                        });
                                    }
                                }
                            }
                        }
                    }

                    if status.in_inventory && all_claimed_in_inv {
                        let made_prog = total_minutes_arc.load(Ordering::SeqCst) > 0
                            || newly_claimed_arc.load(Ordering::SeqCst) > 0
                            || progress_made_arc.load(Ordering::SeqCst);
                        mgr.log_account(
                            &ctx.user_id,
                            "success",
                            format!("{game_name} için tüm drop'lar tamamlandı!"),
                        )
                        .await;
                        *sync_outcome.lock() = Some(GameSessionOutcome::Completed {
                            made_progress: made_prog,
                        });
                        game_running.store(false, Ordering::SeqCst);
                        game_stop_notify.notify_waiters();
                        return;
                    }

                    if !status.in_inventory && status.has_unclaimed_watchable {
                        if status.has_in_progress {
                            outside_inventory_stall = 0;
                        } else {
                            outside_inventory_stall += 1;
                            if first_iter {
                                mgr.log_account(
                                    &ctx.user_id,
                                    "info",
                                    format!(
                                        "{game_name} kampanyasında izlenebilir drop bulundu — ping devam ediyor..."
                                    ),
                                )
                                .await;
                            }
                            if total_minutes_arc.load(Ordering::SeqCst) >= 15
                                && outside_inventory_stall >= 4
                            {
                                mgr.log_account(
                                    &ctx.user_id,
                                    "warn",
                                    format!(
                                        "{game_name}: 15 dk izleme sonrası envanterde ilerleme görünmedi, sıradaki oyuna geçiliyor."
                                    ),
                                )
                                .await;
                                *sync_outcome.lock() = Some(GameSessionOutcome::Stalled);
                                game_running.store(false, Ordering::SeqCst);
                                game_stop_notify.notify_waiters();
                                return;
                            }
                        }
                    } else {
                        outside_inventory_stall = 0;
                    }

                    let wait_secs = if first_iter { 5 } else { 30 };
                    first_iter = false;
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(wait_secs)) => {}
                        _ = game_stop_notify.notified() => break,
                        _ = ctrl.stop_notify.notified() => break,
                        _ = ctrl.skip_notify.notified() => break,
                    }
                }
            })
        };

        // ── Main Watch Loop (HLS segments + Spade minute-watched pings) ──
        let mut hls_state = HlsWatchState::default();
        let mut watch_broadcast_id: Option<String> = None;
        let mut watch_game_name: Option<String> = None;
        let mut watch_game_id: Option<String> = None;
        let mut no_channel_strikes: u32 = 0;

        let final_outcome = loop {
            if ctrl.stop_flag.load(Ordering::SeqCst) {
                break GameSessionOutcome::StoppedByUser;
            }
            if ctrl.skip_game_flag.load(Ordering::SeqCst) {
                break GameSessionOutcome::SkippedByUser;
            }
            if !game_running.load(Ordering::SeqCst) {
                if let Some(o) = sync_outcome.lock().take() {
                    break o;
                }
                break GameSessionOutcome::Completed {
                    made_progress: progress_made_arc.load(Ordering::SeqCst),
                };
            }

            if reset_hls_flag.swap(false, Ordering::SeqCst) {
                hls_state.reset();
            }

            let cur_ctx = shared_ctx.lock().await.clone();

            // Pick a channel if none cached
            let mut freshly_picked = false;
            let mut channel_opt = cached_channel.lock().await.clone();
            if channel_opt.is_none() {
                self.update_runtime(&user_id, |rt| {
                    rt.state = "switching".to_string();
                    rt.current_channel = None;
                    rt.hls_active = false;
                    rt.status_message = format!("{game_name} için uygun drop yayıncısı aranıyor...");
                })
                .await;

                let bl_ch = blacklisted_channels.lock().await.clone();
                let mut bl_camp = blacklisted_campaigns.lock().await.clone();
                let awarded = awarded_names_arc.lock().await.clone();
                let claimed = {
                    let vault = self.vault.lock().await;
                    vault
                        .accounts
                        .get(&user_id)
                        .map(StoredTwitchAccount::claimed_set)
                        .unwrap_or_default()
                };

                if let Some((picked_login, w_game, w_gid)) = self
                    .pick_eligible_channel(&cur_ctx, game_name, &bl_ch, &mut bl_camp, &claimed, &awarded)
                    .await
                {
                    *blacklisted_campaigns.lock().await = bl_camp;
                    watch_game_name = Some(w_game);
                    watch_game_id = Some(w_gid);
                    *cached_channel.lock().await = Some(picked_login.clone());
                    channel_opt = Some(picked_login);
                    freshly_picked = true;
                } else {
                    *blacklisted_campaigns.lock().await = bl_camp;
                }
            }

            let Some(channel) = channel_opt else {
                // If drop_sync_loop already determined the game is completed / has no watchable drops,
                // exit immediately without logging a misleading "no streamer found" warning or waiting 5s.
                if !game_running.load(Ordering::SeqCst)
                    || ctrl.stop_flag.load(Ordering::SeqCst)
                    || ctrl.skip_game_flag.load(Ordering::SeqCst)
                {
                    continue;
                }
                no_channel_strikes += 1;
                self.log_account(
                    &user_id,
                    "warn",
                    format!("{game_name} için uygun canlı yayıncı bulunamadı (deneme {no_channel_strikes}/2)..."),
                )
                .await;
                if no_channel_strikes >= 2 {
                    break GameSessionOutcome::NoCampaignOrChannel {
                        made_progress: progress_made_arc.load(Ordering::SeqCst),
                    };
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    _ = game_stop_notify.notified() => {}
                    _ = ctrl.stop_notify.notified() => {}
                    _ = ctrl.skip_notify.notified() => {}
                }
                continue;
            };

            no_channel_strikes = 0;

            // Bootstrap freshly picked channel (matching _fake_watch_bootstrap)
            if freshly_picked {
                if let Some(sinfo) = gql::get_stream_info(&self.http, &cur_ctx, &channel).await {
                    let ping_game = watch_game_name
                        .clone()
                        .unwrap_or_else(|| game_name.to_string());
                    let ping_gid = watch_game_id.clone().unwrap_or_default();
                    let track_url = self.get_spade_url(&channel).await;

                    *current_channel_info.lock().await =
                        Some((channel.clone(), sinfo.channel_id.clone()));
                    // Populate live drop cards & box art right away from the picked channel
                    // so the UI doesn't sit on "senkronize ediliyor..." during bootstrap!
                    let ch_camps =
                        gql::fetch_channel_campaigns_raw(&self.http, &cur_ctx, &sinfo.channel_id)
                            .await;
                    let init_art = ch_camps.iter().find_map(|c| {
                        format_box_art_url(c.pointer("/game/boxArtURL").and_then(|v| v.as_str()))
                    });
                    let init_drops = if !ch_camps.is_empty() {
                        let claimed_now = {
                            let vault = self.vault.lock().await;
                            vault
                                .accounts
                                .get(&user_id)
                                .map(StoredTwitchAccount::claimed_set)
                                .unwrap_or_default()
                        };
                        let awarded_now = awarded_names_arc.lock().await.clone();
                        build_live_drops_list(
                            game_name,
                            &[],
                            &ch_camps,
                            &claimed_now,
                            &awarded_now,
                            None,
                        )
                    } else {
                        Vec::new()
                    };
                    let init_camp_name = init_drops.first().map(|d| d.campaign_name.clone());
                    self.update_runtime(&user_id, |rt| {
                        rt.state = "watching".to_string();
                        rt.current_channel = Some(channel.clone());
                        rt.current_channel_id = Some(sinfo.channel_id.clone());
                        if rt.drops.is_empty() && !init_drops.is_empty() {
                            rt.drops = init_drops;
                        }
                        if rt.active_campaign_name.is_none() && init_camp_name.is_some() {
                            rt.active_campaign_name = init_camp_name;
                        }
                        if rt.active_game_art.is_none() && init_art.is_some() {
                            rt.active_game_art = init_art;
                        }
                        rt.status_message =
                            format!("{channel} kanalında drop oturumu başlatılıyor...");
                    })
                    .await;

                    let _ =
                        gql::init_session(&self.http, &cur_ctx, &channel, Some(&sinfo.channel_id))
                            .await;
                    let _ = gql::watch_hls_segments(&self.http, &cur_ctx, &channel, &mut hls_state)
                        .await;
                    for i in 0..3 {
                        if !game_running.load(Ordering::SeqCst)
                            || ctrl.stop_flag.load(Ordering::SeqCst)
                            || ctrl.skip_game_flag.load(Ordering::SeqCst)
                        {
                            break;
                        }
                        let _ = gql::send_minute_watched(
                            &self.http,
                            &cur_ctx,
                            &track_url,
                            &channel,
                            &sinfo.channel_id,
                            &sinfo.broadcast_id,
                            &ping_game,
                            &ping_gid,
                        )
                        .await;
                        if i < 2 {
                            tokio::select! {
                                _ = tokio::time::sleep(Duration::from_secs(20)) => {}
                                _ = game_stop_notify.notified() => break,
                                _ = ctrl.stop_notify.notified() => break,
                                _ = ctrl.skip_notify.notified() => break,
                            }
                            let _ = gql::watch_hls_segments(
                                &self.http,
                                &cur_ctx,
                                &channel,
                                &mut hls_state,
                            )
                            .await;
                            hls_state.reset();
                        }
                    }
                }
            }

            if !game_running.load(Ordering::SeqCst)
                || ctrl.stop_flag.load(Ordering::SeqCst)
                || ctrl.skip_game_flag.load(Ordering::SeqCst)
            {
                continue;
            }

            // Check live stream info & game category
            let Some(sinfo) = gql::get_stream_info(&self.http, &cur_ctx, &channel).await else {
                self.log_account(
                    &user_id,
                    "warn",
                    format!("{channel} yayını çevrimdışı oldu, yeni kanal aranıyor..."),
                )
                .await;
                *cached_channel.lock().await = None;
                hls_state.reset();
                let _ = Self::cancellable_sleep(Duration::from_secs(8), &ctrl, false).await;
                continue;
            };

            let bypass_game = game_name.to_uppercase().contains("SPECIAL EVENT");
            if !bypass_game
                && !sinfo.game_name.is_empty()
                && !name_matches(game_name, &sinfo.game_name)
            {
                self.log_account(
                    &user_id,
                    "warn",
                    format!(
                        "{channel} oyunu değiştirdi ({game_name} → '{}'), yeni kanal aranıyor...",
                        sinfo.game_name
                    ),
                )
                .await;
                blacklisted_channels
                    .lock()
                    .await
                    .insert(channel.to_lowercase());
                *cached_channel.lock().await = None;
                hls_state.reset();
                let _ = Self::cancellable_sleep(Duration::from_secs(4), &ctrl, false).await;
                continue;
            }

            if watch_broadcast_id.as_deref() != Some(sinfo.broadcast_id.as_str()) {
                hls_state.reset();
                watch_broadcast_id = Some(sinfo.broadcast_id.clone());
            }

            let ping_game = watch_game_name
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    if !sinfo.game_name.is_empty() {
                        Some(sinfo.game_name.clone())
                    } else {
                        None
                    }
                })
                .unwrap_or_else(|| game_name.to_string());
            let ping_gid = watch_game_id
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| sinfo.game_id.clone());

            *current_channel_info.lock().await =
                Some((channel.clone(), sinfo.channel_id.clone()));

            // HLS segment verification + Spade minute-watched ping
            let track_url = self.get_spade_url(&channel).await;
            let hls_ok =
                gql::watch_hls_segments(&self.http, &cur_ctx, &channel, &mut hls_state).await;
            let ping_ok = gql::send_minute_watched(
                &self.http,
                &cur_ctx,
                &track_url,
                &channel,
                &sinfo.channel_id,
                &sinfo.broadcast_id,
                &ping_game,
                &ping_gid,
            )
            .await;

            let mins = total_minutes_arc.fetch_add(1, Ordering::SeqCst) + 1;
            let icon = if ping_ok && hls_ok {
                "✓"
            } else if ping_ok || hls_ok {
                "~"
            } else {
                "✗"
            };
            let lvl = if ping_ok && hls_ok { "info" } else { "warn" };

            self.update_runtime(&user_id, |rt| {
                rt.state = "watching".to_string();
                rt.current_channel = Some(channel.clone());
                rt.current_channel_id = Some(sinfo.channel_id.clone());
                rt.total_minutes = mins;
                rt.session_minutes_total = rt.session_minutes_total.saturating_add(1);
                rt.hls_active = hls_ok;
                rt.last_ping_ok = ping_ok;
                rt.status_message = format!(
                    "{channel} izleniyor ({})",
                    if ping_ok && hls_ok {
                        "HLS + Ping ✓"
                    } else if ping_ok {
                        "Ping ✓"
                    } else {
                        "Yeniden bağlanıyor..."
                    }
                );
                Self::push_log_locked(rt, lvl, format!("[{icon}] Ping #{mins} → {channel}"));
            })
            .await;

            // 60s minute split into 3 x 20s sub-loops refreshing HLS video segments
            for _ in 0..3 {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(20)) => {}
                    _ = game_stop_notify.notified() => break,
                    _ = ctrl.stop_notify.notified() => break,
                    _ = ctrl.skip_notify.notified() => break,
                }
                if !game_running.load(Ordering::SeqCst)
                    || ctrl.stop_flag.load(Ordering::SeqCst)
                    || ctrl.skip_game_flag.load(Ordering::SeqCst)
                {
                    break;
                }
                let hls_ctx = shared_ctx.lock().await.clone();
                let _ =
                    gql::watch_hls_segments(&self.http, &hls_ctx, &channel, &mut hls_state).await;
            }
        };

        game_running.store(false, Ordering::SeqCst);
        game_stop_notify.notify_waiters();
        let _ = sync_handle.await;

        final_outcome
    }

    /// Selects the highest-priority eligible live channel for `game_name` (exact umut.py algorithm).
    async fn pick_eligible_channel(
        &self,
        ctx: &TwitchAuthContext,
        game_name: &str,
        blacklisted_channels: &HashSet<String>,
        blacklisted_campaigns: &mut HashSet<String>,
        claimed_ids: &HashSet<String>,
        awarded_names: &HashSet<String>,
    ) -> Option<(String, String, String)> {
        let bypass_game_match = game_name.to_uppercase().contains("SPECIAL EVENT");
        let raw_campaigns = self.get_campaigns_cached(ctx, false).await;
        let (inv_campaigns, _) = gql::fetch_inventory_raw(&self.http, ctx).await;

        struct CampCandidate {
            id: String,
            name: String,
            channels: Vec<String>,
            requires_sub: bool,
            game_name: String,
            game_id: String,
        }

        let mut matching_camps: Vec<CampCandidate> = Vec::new();
        for c in &raw_campaigns {
            if c.get("status").and_then(|v| v.as_str()) != Some("ACTIVE") {
                continue;
            }
            let camp_game = c
                .pointer("/game/displayName")
                .or_else(|| c.pointer("/game/name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let camp_name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");

            let mut matched = name_matches(game_name, camp_game) || name_matches(game_name, camp_name);
            if !matched && bypass_game_match {
                let cgu = camp_game.to_uppercase();
                let cnu = camp_name.to_uppercase();
                matched = cgu.contains("SPECIAL EVENT")
                    || cgu.contains("ESPORT")
                    || cnu.contains("CHAMPIONSHIP")
                    || cnu.contains("TWITCH RIVALS");
            }
            if !matched {
                continue;
            }

            let camp_id = c
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let drops = c
                .get("timeBasedDrops")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            // Check if all watchable drops in this campaign are already done
            let inv_c = inv_campaigns.iter().find(|ic| {
                let ic_id = ic.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let ic_name = ic.get("name").and_then(|v| v.as_str()).unwrap_or("");
                (!camp_id.is_empty() && ic_id == camp_id) || name_matches(camp_name, ic_name)
            });
            let mut inv_drops_map: HashMap<String, &Value> = HashMap::new();
            if let Some(ic) = inv_c {
                if let Some(arr) = ic.get("timeBasedDrops").and_then(|v| v.as_array()) {
                    for d in arr {
                        if let Some(did) = d.get("id").and_then(|v| v.as_str()) {
                            inv_drops_map.insert(did.to_string(), d);
                        }
                    }
                }
            }

            let watchable: Vec<&Value> = drops.iter().filter(|d| is_watchable_drop_json(d)).collect();
            if !watchable.is_empty() {
                let mut all_done = true;
                for d in &watchable {
                    let did = d.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let dname = normalize_name(d.get("name").and_then(|v| v.as_str()).unwrap_or(""));
                    let req = d
                        .get("requiredMinutesWatched")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    let s = inv_drops_map
                        .get(did)
                        .and_then(|id_val| id_val.get("self"))
                        .or_else(|| d.get("self"))
                        .unwrap_or(&Value::Null);
                    let is_claimed = claimed_ids.contains(did)
                        || awarded_names.contains(&dname)
                        || s.get("isClaimed").and_then(|v| v.as_bool()).unwrap_or(false);
                    let cur = s
                        .get("currentMinutesWatched")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    if !is_claimed && !(req > 0 && cur >= req) {
                        all_done = false;
                        break;
                    }
                }
                if all_done {
                    continue;
                }
            }

            let mut channels: Vec<String> = c
                .pointer("/allow/channels")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|ch| ch.get("name").and_then(|v| v.as_str()))
                        .map(|s| s.to_lowercase())
                        .collect()
                })
                .unwrap_or_default();

            if channels.is_empty() && !camp_id.is_empty() {
                channels = gql::fetch_campaign_details_channels(&self.http, ctx, &camp_id).await;
            }

            let requires_sub = !drops.is_empty() && watchable.is_empty();
            matching_camps.push(CampCandidate {
                id: camp_id,
                name: if camp_name.is_empty() {
                    game_name.to_string()
                } else {
                    camp_name.to_string()
                },
                channels,
                requires_sub,
                game_name: if camp_game.is_empty() {
                    game_name.to_string()
                } else {
                    camp_game.to_string()
                },
                game_id: c
                    .pointer("/game/id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            });
        }

        if matching_camps.is_empty() {
            // Check if there is an unclaimed in-progress inventory campaign for this game
            let has_unclaimed_inv = inv_campaigns.iter().any(|ic| {
                let g = ic
                    .pointer("/game/displayName")
                    .or_else(|| ic.pointer("/game/name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !name_matches(game_name, g) {
                    return false;
                }
                ic.get("timeBasedDrops")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter().any(|d| {
                            if !is_watchable_drop_json(d) {
                                return false;
                            }
                            let did = d.get("id").and_then(|v| v.as_str()).unwrap_or("");
                            let dname = normalize_name(
                                d.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                            );
                            let req = d
                                .get("requiredMinutesWatched")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            let s = d.get("self").unwrap_or(&Value::Null);
                            let claimed = s
                                .get("isClaimed")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false)
                                || claimed_ids.contains(did)
                                || awarded_names.contains(&dname);
                            let cur = s
                                .get("currentMinutesWatched")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            !claimed && !(req > 0 && cur >= req)
                        })
                    })
                    .unwrap_or(false)
            });

            if !has_unclaimed_inv {
                // Niche-game direct channel probe: if the user queued a smaller game outside
                // Twitch's top-100 directory, probe up to 3 live streams directly via
                // DropChannelCampaignsProgress so smaller games with active drops still mine!
                let direct_streams =
                    gql::fetch_game_streams(&self.http, ctx, game_name, blacklisted_channels).await;
                for (login, ch_id, _, _) in direct_streams.iter().take(3) {
                    if ch_id.is_empty() {
                        continue;
                    }
                    let ch_camps =
                        gql::fetch_channel_campaigns_raw(&self.http, ctx, ch_id).await;
                    if ch_camps.is_empty() {
                        continue;
                    }
                    let st = parse_game_drop_status(
                        game_name,
                        &[],
                        &ch_camps,
                        claimed_ids,
                        awarded_names,
                    );
                    if st.has_unclaimed_watchable {
                        let (gn, gid) = gql::resolve_watch_game(&self.http, ctx, game_name).await;
                        self.log_account(
                            &ctx.user_id,
                            "success",
                            format!("Drop kampanyası doğrudan canlı kanaldan doğrulandı: {login}"),
                        )
                        .await;
                        return Some((login.clone(), gn, gid));
                    }
                }
                return None;
            }
        }

        let unrestricted_exists = matching_camps.iter().any(|c| c.channels.is_empty());

        // Step 1: Check restricted campaigns (allow.channels)
        for camp in matching_camps.iter().filter(|c| !c.channels.is_empty()) {
            if blacklisted_campaigns.contains(&camp.id) {
                continue;
            }
            if camp.requires_sub {
                blacklisted_campaigns.insert(camp.id.clone());
                continue;
            }

            let mut candidates: Vec<String> = camp
                .channels
                .iter()
                .filter(|ch| !blacklisted_channels.contains(&ch.to_lowercase()))
                .cloned()
                .collect();
            if candidates.is_empty() {
                candidates = camp.channels.clone();
            }

            let mut live_allowed =
                gql::batch_check_live_channels(&self.http, ctx, &candidates).await;
            if live_allowed.is_empty() {
                continue;
            }
            // Drops-tagged channels first
            live_allowed.sort_by(|a, b| b.2.cmp(&a.2));

            for (login, ch_id, has_tag) in live_allowed {
                if !bypass_game_match {
                    if let Some(sinfo) = gql::get_stream_info(&self.http, ctx, &login).await {
                        if !sinfo.game_name.is_empty()
                            && !name_matches(game_name, &sinfo.game_name)
                            && !name_matches(&camp.game_name, &sinfo.game_name)
                        {
                            continue;
                        }
                    }
                }
                let has_drops = if !ch_id.is_empty() {
                    gql::check_channel_has_drops(&self.http, ctx, &ch_id, game_name).await
                } else {
                    false
                };
                let label = if has_drops {
                    "drop doğrulanmış, "
                } else if has_tag {
                    "drop tag'li, "
                } else {
                    ""
                };
                self.log_account(
                    &ctx.user_id,
                    "success",
                    format!("Kanal seçildi ({label}'{}'): {login}", camp.name),
                )
                .await;
                return Some((login, camp.game_name.clone(), camp.game_id.clone()));
            }
        }

        if !matching_camps.is_empty() && !unrestricted_exists {
            self.log_account(
                &ctx.user_id,
                "warn",
                format!("{game_name}: İzinli özel kanallardan hiçbiri şu an canlı değil."),
            )
            .await;
            return None;
        }

        // Step 2: Unrestricted campaign -> search general game directory
        let streams =
            gql::fetch_game_streams(&self.http, ctx, game_name, blacklisted_channels).await;
        if streams.is_empty() {
            return None;
        }

        // Verify top 10 candidates with DropsHighlightService_AvailableDrops
        let mut chosen: Option<String> = None;
        for (login, ch_id, _, _) in streams.iter().take(10) {
            if !bypass_game_match {
                if let Some(sinfo) = gql::get_stream_info(&self.http, ctx, login).await {
                    if !sinfo.game_name.is_empty() && !name_matches(game_name, &sinfo.game_name) {
                        continue;
                    }
                }
            }
            if !ch_id.is_empty()
                && gql::check_channel_has_drops(&self.http, ctx, ch_id, game_name).await
            {
                self.log_account(
                    &ctx.user_id,
                    "success",
                    format!("Drop verebilir canlı kanal doğrulandı: {login}"),
                )
                .await;
                chosen = Some(login.clone());
                break;
            }
        }

        // Fallback to first stream playing target game
        if chosen.is_none() {
            for (login, _, _, _) in &streams {
                if !bypass_game_match {
                    if let Some(sinfo) = gql::get_stream_info(&self.http, ctx, login).await {
                        if !sinfo.game_name.is_empty()
                            && !name_matches(game_name, &sinfo.game_name)
                        {
                            continue;
                        }
                    }
                }
                self.log_account(
                    &ctx.user_id,
                    "info",
                    format!("Canlı kanal seçildi: {login}"),
                )
                .await;
                chosen = Some(login.clone());
                break;
            }
        }

        let login = chosen?;
        let (gn, gid) = gql::resolve_watch_game(&self.http, ctx, game_name).await;
        Some((login, gn, gid))
    }
}

/// Builds live drop progress rows for the active game combining Inventory + Session + Active Campaigns.
fn build_live_drops_list(
    game_name: &str,
    inv_campaigns: &[Value],
    api_campaigns: &[Value],
    claimed_ids: &HashSet<String>,
    awarded_names: &HashSet<String>,
    session_prog: Option<&gql::SessionDropProgress>,
) -> Vec<LiveDropProgressItem> {
    let mut drops = Vec::new();
    let now_utc = Utc::now();

    // Collect all drop IDs belonging to `game_name` so stale `DropCurrentSessionContext`
    // responses left over from a PREVIOUS game (before the first 1-minute ping lands)
    // can never pollute a newly started game's progress bars with 100%.
    let mut game_drop_ids: HashSet<&str> = HashSet::new();
    for c in inv_campaigns.iter().chain(api_campaigns.iter()) {
        let cg = c
            .pointer("/game/displayName")
            .or_else(|| c.pointer("/game/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let cname = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if !name_matches(game_name, cg) && !name_matches(game_name, cname) {
            continue;
        }
        if let Some(arr) = c.get("timeBasedDrops").and_then(|v| v.as_array()) {
            for d in arr {
                if let Some(did) = d.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    game_drop_ids.insert(did);
                }
            }
        }
    }

    let session_matches_game = session_prog.is_some_and(|s| {
        let has_game = !s.game_name.trim().is_empty();
        let has_drop = !s.drop_id.trim().is_empty();
        if has_game && !name_matches(game_name, &s.game_name) {
            return false;
        }
        if has_drop && !game_drop_ids.is_empty() && !game_drop_ids.contains(s.drop_id.as_str()) {
            return false;
        }
        (has_game && name_matches(game_name, &s.game_name))
            || (has_drop && game_drop_ids.contains(s.drop_id.as_str()))
    });

    let session_mins = if session_matches_game {
        session_prog.map(|s| s.current_minutes).unwrap_or(0)
    } else {
        0
    };
    let session_drop_id = if session_matches_game {
        session_prog.map(|s| s.drop_id.as_str()).unwrap_or("")
    } else {
        ""
    };

    // 1. From inventory dropCampaignsInProgress
    for c in inv_campaigns {
        let g = c
            .pointer("/game/displayName")
            .or_else(|| c.pointer("/game/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !name_matches(game_name, g) {
            continue;
        }
        if let Some(end_str) = c.get("endAt").and_then(|v| v.as_str()) {
            if let Ok(dt) = DateTime::parse_from_rfc3339(end_str) {
                if now_utc > dt.with_timezone(&Utc) {
                    continue;
                }
            }
        }
        let camp_name = c
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(game_name)
            .to_string();

        if let Some(arr) = c.get("timeBasedDrops").and_then(|v| v.as_array()) {
            let camp_contains_session_drop = !session_drop_id.is_empty()
                && arr
                    .iter()
                    .any(|d| d.get("id").and_then(|v| v.as_str()) == Some(session_drop_id));

            for d in arr {
                if !is_watchable_drop_json(d) {
                    continue;
                }
                let drop_id = d
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let name = d
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Drop")
                    .to_string();
                let benefit = d
                    .get("benefitEdges")
                    .and_then(|v| v.as_array())
                    .and_then(|a| a.first())
                    .and_then(|e| e.get("benefit"));
                let benefit_name = benefit
                    .and_then(|b| b.get("name"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| name.clone());
                let image_url = benefit
                    .and_then(|b| b.get("imageAssetURL"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                let raw_req = d
                    .get("requiredMinutesWatched")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32;
                let req = raw_req.max(1);
                let d_self = d.get("self").unwrap_or(&Value::Null);
                let self_mins = d_self
                    .get("currentMinutesWatched")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32;
                let apply_session = session_mins > 0
                    && (session_drop_id.is_empty()
                        || drop_id == session_drop_id
                        || camp_contains_session_drop);
                let cur = if apply_session {
                    self_mins.max(session_mins)
                } else {
                    self_mins
                }
                .min(req);
                let norm_name = normalize_name(&name);
                let claimed = d_self
                    .get("isClaimed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                    || claimed_ids.contains(&drop_id)
                    || awarded_names.contains(&norm_name);
                let inst_id = d_self
                    .get("dropInstanceID")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .filter(|s| !s.is_empty());
                let pct = if claimed {
                    100
                } else if raw_req == 0 {
                    0
                } else {
                    ((cur as u64 * 100) / raw_req as u64).min(100) as u8
                };

                drops.push(LiveDropProgressItem {
                    drop_id,
                    name,
                    benefit_name,
                    campaign_name: camp_name.clone(),
                    image_url,
                    current_minutes: if claimed { req } else { cur },
                    required_minutes: req,
                    percent: pct,
                    claimed,
                    drop_instance_id: inst_id,
                });
            }
        }
    }

    // 2. Fallback to active campaign rewards if not yet visible in inventory
    if drops.is_empty() {
        for c in api_campaigns {
            if c.get("status").and_then(|v| v.as_str()) != Some("ACTIVE") {
                continue;
            }
            let cg = c
                .pointer("/game/displayName")
                .or_else(|| c.pointer("/game/name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let cname = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if !name_matches(game_name, cg) && !name_matches(game_name, cname) {
                continue;
            }
            let camp_name = if cname.is_empty() {
                game_name.to_string()
            } else {
                cname.to_string()
            };
            if let Some(arr) = c.get("timeBasedDrops").and_then(|v| v.as_array()) {
                let camp_contains_session_drop = !session_drop_id.is_empty()
                    && arr
                        .iter()
                        .any(|d| d.get("id").and_then(|v| v.as_str()) == Some(session_drop_id));

                for d in arr {
                    if !is_watchable_drop_json(d) {
                        continue;
                    }
                    let drop_id = d
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let name = d
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Drop")
                        .to_string();
                    let benefit = d
                        .get("benefitEdges")
                        .and_then(|v| v.as_array())
                        .and_then(|a| a.first())
                        .and_then(|e| e.get("benefit"));
                    let benefit_name = benefit
                        .and_then(|b| b.get("name"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| name.clone());
                    let image_url = benefit
                        .and_then(|b| b.get("imageAssetURL"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    let raw_req = d
                        .get("requiredMinutesWatched")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;
                    let req = raw_req.max(1);
                    let d_self = d.get("self").unwrap_or(&Value::Null);
                    let norm_name = normalize_name(&name);
                    let claimed = d_self
                        .get("isClaimed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                        || claimed_ids.contains(&drop_id)
                        || awarded_names.contains(&norm_name);
                    let apply_session = session_mins > 0
                        && (session_drop_id.is_empty()
                            || drop_id == session_drop_id
                            || camp_contains_session_drop);
                    let cur = if claimed {
                        req
                    } else {
                        let sm = d_self
                            .get("currentMinutesWatched")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0) as u32;
                        if apply_session {
                            sm.max(session_mins).min(req)
                        } else {
                            sm.min(req)
                        }
                    };
                    let pct = if claimed {
                        100
                    } else if raw_req == 0 {
                        0
                    } else {
                        ((cur as u64 * 100) / raw_req as u64).min(100) as u8
                    };
                    drops.push(LiveDropProgressItem {
                        drop_id,
                        name,
                        benefit_name,
                        campaign_name: camp_name.clone(),
                        image_url,
                        current_minutes: cur,
                        required_minutes: req,
                        percent: pct,
                        claimed,
                        drop_instance_id: d_self
                            .get("dropInstanceID")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .filter(|s| !s.is_empty()),
                    });
                }
            }
        }
    }

    // Touch format_box_art_url to avoid unused import warning if needed
    let _ = format_box_art_url;
    drops
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stale_session_from_previous_game_never_shows_100_percent() {
        let api_campaigns = vec![json!({
            "id": "camp_df",
            "name": "Cozy Winter Drops",
            "status": "ACTIVE",
            "game": { "name": "Delta Force", "displayName": "Delta Force" },
            "timeBasedDrops": [
                { "id": "df_15", "name": "Armament Voucher", "requiredMinutesWatched": 15, "requiredSubs": 0 },
                { "id": "df_30", "name": "Spray Paint", "requiredMinutesWatched": 30, "requiredSubs": 0 },
                { "id": "df_90", "name": "C Card", "requiredMinutesWatched": 90, "requiredSubs": 0 }
            ]
        })];
        let stale_session = gql::SessionDropProgress {
            current_minutes: 120,
            required_minutes: 120,
            drop_id: "old_fortnite_drop".to_string(),
            game_name: "Fortnite".to_string(),
        };
        let drops = build_live_drops_list(
            "Delta Force",
            &[],
            &api_campaigns,
            &HashSet::new(),
            &HashSet::new(),
            Some(&stale_session),
        );
        assert_eq!(drops.len(), 3);
        assert!(drops.iter().all(|d| d.percent == 0 && d.current_minutes == 0));

        // Once Twitch switches session to Delta Force (1 min watched), real percentages appear
        let live_session = gql::SessionDropProgress {
            current_minutes: 1,
            required_minutes: 15,
            drop_id: "df_15".to_string(),
            game_name: "Delta Force".to_string(),
        };
        let drops2 = build_live_drops_list(
            "Delta Force",
            &[],
            &api_campaigns,
            &HashSet::new(),
            &HashSet::new(),
            Some(&live_session),
        );
        assert_eq!(drops2[0].percent, 6);
        assert_eq!(drops2[1].percent, 3);
        assert_eq!(drops2[2].percent, 1);
    }
}
