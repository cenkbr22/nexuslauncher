//! Native Rust Epic Games Launcher v2 Social Chat & Realtime Connect Manager.
//!
//! Implements Epic's unified cross-platform Social Overlay chat protocol:
//! - REST Chat Service (`https://api.epicgames.dev/epic/chat/v1/public/_/...`)
//!   with 30-day cloud message history, unread badges, DM lookups, and read receipts.
//! - Ed25519 client-side message signing via Public Key Service
//!   (`https://publickey-service-prod.ecbc.live.use1a.on.epicgames.com/publickey/v2/publickey/`).
//! - Live Presence Last-Online sorting (`https://api.epicgames.dev/epic/presence/internal/v1/_/.../last-online`).
//! - Realtime Epic Connect STOMP WebSocket (`wss://connect.ol.epicgames.com/`) for live
//!   incoming messages, read receipts, conversation updates, and friend presence updates.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chrono::Utc;
use ed25519_dalek::{Signer, SigningKey};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

use crate::diagnostics::DiagnosticConsole;
use crate::epic::auth::{mint_eglv2_token, mint_eglv2_token_for_client};
use crate::epic::fortnite::{
    bulk_fetch_avatar_urls, bulk_fetch_display_names, ensure_fresh_token_checked,
};
use crate::epic::{EGLV2_0137_CLIENT_ID, EGLV2_0137_CLIENT_SECRET};
use crate::error::{LauncherError, Result};
use crate::storage::StoredAccount;

const CHAT_BASE: &str = "https://api.epicgames.dev/epic/chat/v1/public/_";
const PRESENCE_PUBLIC_BASE: &str = "https://presence-public-service-prod.ol.epicgames.com/presence/api/v1/_";
const PRESENCE_INTERNAL_BASE: &str = "https://api.epicgames.dev/epic/presence/internal/v1/_";
const PUBLIC_KEY_URL: &str =
    "https://publickey-service-prod.ecbc.live.use1a.on.epicgames.com/publickey/v2/publickey/";
const EPIC_CONNECT_WS_BASE: &str = "wss://connect.ol.epicgames.com/";
const AVATAR_FN_DEPLOYMENT_ID: &str = "9c9906b240c74a92a6b9100d6e4ccbd0";
const AFK_TIMEOUT_MS: u32 = 15 * 60 * 1000;

#[cfg(windows)]
fn system_idle_ms() -> u32 {
    #[repr(C)]
    struct LastInputInfo {
        cb_size: u32,
        dw_time: u32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetLastInputInfo(plii: *mut LastInputInfo) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetTickCount() -> u32;
    }
    unsafe {
        let mut lii = LastInputInfo {
            cb_size: std::mem::size_of::<LastInputInfo>() as u32,
            dw_time: 0,
        };
        if GetLastInputInfo(&mut lii) != 0 {
            GetTickCount().wrapping_sub(lii.dw_time)
        } else {
            0
        }
    }
}

#[cfg(not(windows))]
fn system_idle_ms() -> u32 {
    0
}

fn current_launcher_status() -> &'static str {
    if system_idle_ms() >= AFK_TIMEOUT_MS {
        "away"
    } else {
        "online"
    }
}

// ── Public Serializable Types ──────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialChatSummary {
    pub conversation_count: u64,
    pub unread_messages: u64,
    pub unread_pending_invites: u64,
    pub has_more_unread_messages: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialMessage {
    pub msg_id: String,
    pub conversation_id: String,
    pub sender_id: String,
    pub sender_name: Option<String>,
    pub body: String,
    pub created_at: String,
    pub timestamp_ms: i64,
    pub msg_type: String,
    pub is_system: bool,
    pub is_reportable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialConversation {
    pub conversation_id: String,
    pub conv_type: String,
    pub title: Option<String>,
    pub members: Vec<String>,
    pub peer_account_id: Option<String>,
    pub peer_display_name: Option<String>,
    pub peer_avatar_url: Option<String>,
    pub unread_count: u64,
    pub is_active: bool,
    pub is_reportable: bool,
    pub last_activity_id: Option<String>,
    pub date_created: Option<String>,
    pub last_message: Option<SocialMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialMessagesPage {
    pub conversation_id: String,
    pub messages: Vec<SocialMessage>,
    pub has_next_page: bool,
    pub next_before: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialDmLookup {
    pub conversation_id: Option<String>,
    pub is_active: bool,
    pub is_reportable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialPresence {
    pub account_id: String,
    /// `"online"` | `"away"` | `"xa"` | `"dnd"` | `"offline"`
    pub status: String,
    pub activity: Option<String>,
    pub product_name: Option<String>,
    pub joinable_info: Option<String>,
    pub is_playing: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialSendResult {
    pub conversation_id: String,
    pub message: SocialMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialReadEvent {
    pub account_id: String,
    pub conversation_id: String,
    pub last_read_message_id: Option<String>,
    pub total_unread_messages: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocialConnectionEvent {
    pub account_id: String,
    pub connected: bool,
    pub error: Option<String>,
}

// ── Internal Signed Message Payload (exact field order required by Epic) ──

#[derive(Serialize)]
struct SignedDmPayload<'a> {
    mid: &'a str,
    sid: &'a str,
    msg: &'a str,
    tst: i64,
    seq: u32,
    rec: bool,
    mts: Vec<Value>,
    cty: &'a str,
}

#[derive(Serialize)]
struct SignedConvPayload<'a> {
    mid: &'a str,
    sid: &'a str,
    rid: &'a str,
    msg: &'a str,
    tst: i64,
    seq: u32,
    rec: bool,
    mts: Vec<Value>,
    cty: &'a str,
}

struct CachedSigningKey {
    signing_key: SigningKey,
    jwt: String,
    expires_at_ms: i64,
}

struct CachedSocialToken {
    token: String,
    expires_at_ms: i64,
}

struct ActiveSocialConn {
    gen: u64,
    account_id: String,
    stop_tx: Option<oneshot::Sender<()>>,
}

/// Manages per-account EGLv2 (`egs-desktop`) tokens, Ed25519 signing keys, live friend presences,
/// and the realtime Epic Connect STOMP WebSocket feeding incoming chat & presence events.
pub struct SocialConnectManager {
    social_tokens: Arc<Mutex<HashMap<String, CachedSocialToken>>>,
    token_mint_lock: Arc<tokio::sync::Mutex<()>>,
    signing_keys: Arc<Mutex<HashMap<String, CachedSigningKey>>>,
    presences: Arc<Mutex<HashMap<String, SocialPresence>>>,
    conn_state: Arc<Mutex<SocialConnectionEvent>>,
    presence_label: Arc<Mutex<Option<String>>>,
    presence_notify: Arc<tokio::sync::Notify>,
    active_conn: Arc<Mutex<Option<ActiveSocialConn>>>,
    conn_gen: Arc<AtomicU64>,
    active_chat_conv: Arc<Mutex<Option<String>>>,
    unread_dm_convs: Arc<Mutex<HashSet<String>>>,
}

impl Default for SocialConnectManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SocialConnectManager {
    pub fn new() -> Self {
        Self {
            social_tokens: Arc::new(Mutex::new(HashMap::new())),
            token_mint_lock: Arc::new(tokio::sync::Mutex::new(())),
            signing_keys: Arc::new(Mutex::new(HashMap::new())),
            presences: Arc::new(Mutex::new(HashMap::new())),
            conn_state: Arc::new(Mutex::new(SocialConnectionEvent {
                account_id: String::new(),
                connected: false,
                error: None,
            })),
            presence_label: Arc::new(Mutex::new(None)),
            presence_notify: Arc::new(tokio::sync::Notify::new()),
            active_conn: Arc::new(Mutex::new(None)),
            conn_gen: Arc::new(AtomicU64::new(0)),
            active_chat_conv: Arc::new(Mutex::new(None)),
            unread_dm_convs: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub fn set_active_chat_conv(&self, conv_id: Option<String>) {
        *self.active_chat_conv.lock() = conv_id.filter(|s| !s.trim().is_empty());
    }

    pub fn is_viewing_conv(&self, conv_id: &str) -> bool {
        self.active_chat_conv
            .lock()
            .as_deref()
            .is_some_and(|c| c == conv_id)
    }

    pub fn mark_dm_unread(&self, conv_id: &str) {
        if !conv_id.is_empty() {
            self.unread_dm_convs.lock().insert(conv_id.to_string());
        }
    }

    /// Marks `conv_id` read and returns `true` when NO unread DMs remain.
    pub fn mark_dm_read(&self, conv_id: &str) -> bool {
        let mut guard = self.unread_dm_convs.lock();
        guard.remove(conv_id);
        guard.is_empty()
    }

    pub fn clear_all_unread_dms(&self) {
        self.unread_dm_convs.lock().clear();
    }

    pub fn has_unread_dms(&self) -> bool {
        !self.unread_dm_convs.lock().is_empty()
    }

    /// Updates the custom `activity.value` shown on Epic's `_` launcher presence connection
    /// (e.g. `"Nexus Launcher"`) and immediately re-publishes it if currently connected.
    pub fn set_presence_label(&self, enabled: bool, text: &str) {
        let next = if enabled {
            let trimmed: String = text.trim().chars().take(64).collect();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        } else {
            None
        };
        let mut guard = self.presence_label.lock();
        if *guard != next {
            *guard = next;
            drop(guard);
            self.presence_notify.notify_waiters();
        }
    }

    /// Ensures a cached EGLv2 (`egs-desktop`) EG1 access token with full `social:chat` and
    /// `presence` permissions (serialized so concurrent calls share one minted token).
    pub async fn ensure_social_token(
        &self,
        http: &reqwest::Client,
        account: &mut StoredAccount,
        force_refresh: bool,
    ) -> Result<String> {
        let now_ms = Utc::now().timestamp_millis();
        if !force_refresh {
            let guard = self.social_tokens.lock();
            if let Some(c) = guard.get(&account.account_id) {
                if c.expires_at_ms > now_ms + 180_000 {
                    return Ok(c.token.clone());
                }
            }
        }

        let _mint_guard = self.token_mint_lock.lock().await;
        let now_ms = Utc::now().timestamp_millis();
        if !force_refresh {
            let guard = self.social_tokens.lock();
            if let Some(c) = guard.get(&account.account_id) {
                if c.expires_at_ms > now_ms + 180_000 {
                    return Ok(c.token.clone());
                }
            }
        }

        let token = match mint_eglv2_token_for_client(
            http,
            account,
            EGLV2_0137_CLIENT_ID,
            EGLV2_0137_CLIENT_SECRET,
        )
        .await
        {
            Ok(t) => t,
            Err(_) => mint_eglv2_token(http, account).await?,
        };

        // EGLv2 access tokens are valid ~2h; cache safely for 90 minutes.
        self.social_tokens.lock().insert(
            account.account_id.clone(),
            CachedSocialToken {
                token: token.clone(),
                expires_at_ms: now_ms + 90 * 60 * 1000,
            },
        );
        Ok(token)
    }

    pub fn invalidate_social_token(&self, account_id: &str) {
        self.social_tokens.lock().remove(account_id);
    }

    pub fn list_presences(&self) -> Vec<SocialPresence> {
        self.presences.lock().values().cloned().collect()
    }

    pub fn replace_friend_presences(&self, snapshot: &[SocialPresence]) {
        let mut guard = self.presences.lock();
        guard.clear();
        for p in snapshot {
            guard.insert(p.account_id.clone(), p.clone());
        }
    }

    pub fn get_connection_state(&self) -> SocialConnectionEvent {
        self.conn_state.lock().clone()
    }

    pub fn stop(&self) {
        self.conn_gen.fetch_add(1, Ordering::SeqCst);
        if let Some(mut old) = self.active_conn.lock().take() {
            if let Some(tx) = old.stop_tx.take() {
                let _ = tx.send(());
            }
        }
        let mut st = self.conn_state.lock();
        st.connected = false;
        st.error = None;
    }

    pub fn clear_signing_key(&self, account_id: &str) {
        self.signing_keys.lock().remove(account_id);
    }

    pub async fn ensure_signing_key(
        &self,
        http: &reqwest::Client,
        account: &mut StoredAccount,
        force_new: bool,
    ) -> Result<(SigningKey, String)> {
        let now_ms = Utc::now().timestamp_millis();
        if !force_new {
            let guard = self.signing_keys.lock();
            if let Some(cached) = guard.get(&account.account_id) {
                if cached.expires_at_ms > now_ms + 60_000 {
                    return Ok((cached.signing_key.clone(), cached.jwt.clone()));
                }
            }
        }

        let mut token = self.ensure_social_token(http, account, false).await?;
        let signing_key = SigningKey::generate(&mut OsRng);
        let pub_b64 = BASE64.encode(signing_key.verifying_key().to_bytes());
        let body = json!({
            "algorithm": "ed25519",
            "key": pub_b64
        });

        let mut resp = http
            .post(PUBLIC_KEY_URL)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .json(&body)
            .timeout(Duration::from_secs(12))
            .send()
            .await?;

        if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
            token = self.ensure_social_token(http, account, true).await?;
            resp = http
                .post(PUBLIC_KEY_URL)
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "application/json")
                .json(&body)
                .timeout(Duration::from_secs(12))
                .send()
                .await?;
        }

        if !resp.status().is_success() {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            return Err(LauncherError::EpicApi {
                status,
                message: format!("Sohbet imza anahtarı kaydedilemedi: {text}"),
            });
        }

        let data: Value = resp.json().await?;
        let jwt = data
            .get("jwt")
            .and_then(|v| v.as_str())
            .ok_or_else(|| LauncherError::EpicApi {
                status: 500,
                message: "PublicKey yanıtında jwt alanı boş.".into(),
            })?
            .to_string();

        let expires_at_ms = data
            .get("expiration")
            .and_then(|v| v.as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp_millis())
            .unwrap_or(now_ms + 3600_000 * 12);

        self.signing_keys.lock().insert(
            account.account_id.clone(),
            CachedSigningKey {
                signing_key: signing_key.clone(),
                jwt: jwt.clone(),
                expires_at_ms,
            },
        );
        Ok((signing_key, jwt))
    }

    pub fn start_realtime(
        &self,
        app: AppHandle,
        http: reqwest::Client,
        console: Arc<DiagnosticConsole>,
        account: StoredAccount,
    ) {
        let account_id = account.account_id.clone();
        {
            let guard = self.active_conn.lock();
            if let Some(ref cur) = *guard {
                if cur.account_id == account_id {
                    let st = self.conn_state.lock().clone();
                    let _ = app.emit("social:connection", st);
                    return;
                }
            }
        }
        // Switch account cleanly: stop previous socket, clear stale presences & unread flash
        self.stop();
        self.presences.lock().clear();
        self.unread_dm_convs.lock().clear();
        crate::windows_notify::set_taskbar_flash(&app, false);
        *self.conn_state.lock() = SocialConnectionEvent {
            account_id: account_id.clone(),
            connected: false,
            error: None,
        };

        let my_gen = self.conn_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        *self.active_conn.lock() = Some(ActiveSocialConn {
            gen: my_gen,
            account_id: account_id.clone(),
            stop_tx: Some(stop_tx),
        });

        let social_tokens = self.social_tokens.clone();
        let token_mint_lock = self.token_mint_lock.clone();
        let presences = self.presences.clone();
        let conn_state = self.conn_state.clone();
        let presence_label = self.presence_label.clone();
        let presence_notify = self.presence_notify.clone();
        let active_conn = self.active_conn.clone();
        let conn_gen = self.conn_gen.clone();
        tokio::spawn(async move {
            run_social_connect_loop(
                app,
                http,
                console,
                account,
                social_tokens,
                token_mint_lock,
                presences,
                conn_state,
                presence_label,
                presence_notify,
                active_conn,
                conn_gen,
                my_gen,
                stop_rx,
            )
            .await;
        });
    }
}

// ── Header / Decoding Helpers ──────────────────────────────────────────────

fn social_req_headers(
    builder: reqwest::RequestBuilder,
    token: &str,
) -> reqwest::RequestBuilder {
    builder
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json")
        .header("X-Epic-Agent", "epic-social")
        .header("X-EPIC-CORRELATION-ID", Uuid::new_v4().to_string())
        .timeout(Duration::from_secs(15))
}

fn normalize_epoch_ms(ts: i64) -> i64 {
    if ts > 0 && ts < 10_000_000_000 {
        ts * 1000
    } else {
        ts
    }
}

fn try_extract_chat_json(text: &str) -> Option<(String, Option<i64>, Option<String>)> {
    let cleaned = text.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    let v = serde_json::from_str::<Value>(cleaned).ok()?;
    let obj = v.as_object()?;
    let msg = obj.get("msg").and_then(|x| x.as_str())?;
    let tst = obj
        .get("tst")
        .and_then(|x| x.as_i64())
        .map(normalize_epoch_ms);
    let sid = obj.get("sid").and_then(|x| x.as_str()).map(|s| s.to_string());
    Some((msg.to_string(), tst, sid))
}

fn decode_chat_message_body(raw_body: &str) -> (String, Option<i64>, Option<String>) {
    let raw_trimmed = raw_body.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    // 1) Raw JSON body (rare non-base64 case)
    if let Some(parsed) = try_extract_chat_json(raw_trimmed) {
        return parsed;
    }
    // 2) Standard Base64-encoded JSON body (Epic / EOS clients often append a trailing `\0` byte!)
    if let Ok(decoded_bytes) = BASE64.decode(raw_trimmed) {
        let stripped: &[u8] = {
            let mut slice = decoded_bytes.as_slice();
            while slice.last() == Some(&0) {
                slice = &slice[..slice.len() - 1];
            }
            while slice.first() == Some(&0) {
                slice = &slice[1..];
            }
            slice
        };
        if let Ok(decoded_str) = String::from_utf8(stripped.to_vec()) {
            let clean_str = decoded_str.trim_matches(|c: char| c == '\0' || c.is_whitespace());
            if let Some(parsed) = try_extract_chat_json(clean_str) {
                return parsed;
            }
            return (clean_str.to_string(), None, None);
        }
    }
    (raw_trimmed.to_string(), None, None)
}

fn parse_message_value(conv_id: &str, item: &Value) -> Option<SocialMessage> {
    let msg_id = item.get("msgId").and_then(|v| v.as_str())?.to_string();
    let msg_type = item
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let is_system = item
        .get("system")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
        || (msg_type != "social.chat.v1.NEW_MESSAGE" && !msg_type.is_empty());

    let created_at = item
        .get("createdAt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let parsed_ms = chrono::DateTime::parse_from_rfc3339(&created_at)
        .ok()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|| item.get("time").and_then(|v| v.as_i64()).unwrap_or(0));

    let is_reportable = item
        .get("isReportable")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if is_system {
        return Some(SocialMessage {
            msg_id,
            conversation_id: conv_id.to_string(),
            sender_id: item
                .get("senderId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            sender_name: None,
            body: String::new(),
            created_at,
            timestamp_ms: parsed_ms,
            msg_type,
            is_system: true,
            is_reportable,
        });
    }

    let raw_body = item
        .get("message")
        .and_then(|m| m.get("body"))
        .and_then(|b| b.as_str())
        .or_else(|| item.get("body").and_then(|b| b.as_str()))
        .unwrap_or("");

    let (text, tst, body_sid) = decode_chat_message_body(raw_body);
    let sender_id = item
        .get("senderId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or(body_sid)
        .unwrap_or_default();

    Some(SocialMessage {
        msg_id,
        conversation_id: conv_id.to_string(),
        sender_id,
        sender_name: None,
        body: text,
        created_at,
        timestamp_ms: tst.unwrap_or(parsed_ms),
        msg_type: if msg_type.is_empty() {
            "social.chat.v1.NEW_MESSAGE".to_string()
        } else {
            msg_type
        },
        is_system: false,
        is_reportable,
    })
}

// ── REST API Functions ─────────────────────────────────────────────────────

pub async fn fetch_chat_summary(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
) -> Result<SocialChatSummary> {
    let mut token = social.ensure_social_token(http, account, false).await?;
    let url = format!("{CHAT_BASE}/users/{}/summary", account.account_id);

    let mut resp = social_req_headers(http.get(&url), &token).send().await?;
    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
        token = social.ensure_social_token(http, account, true).await?;
        resp = social_req_headers(http.get(&url), &token).send().await?;
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Sohbet özeti alınamadı: {text}"),
        });
    }
    let v: Value = resp.json().await?;
    Ok(SocialChatSummary {
        conversation_count: v
            .get("conversationCount")
            .and_then(|x| x.as_u64())
            .unwrap_or(0),
        unread_messages: v
            .get("unreadMessages")
            .and_then(|x| x.as_u64())
            .unwrap_or(0),
        unread_pending_invites: v
            .get("unreadPendingInvites")
            .and_then(|x| x.as_u64())
            .unwrap_or(0),
        has_more_unread_messages: v
            .get("hasMoreUnreadMessages")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
    })
}

pub async fn fetch_conversations(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
    limit: u32,
) -> Result<Vec<SocialConversation>> {
    let mut token = social.ensure_social_token(http, account, false).await?;
    let url = format!(
        "{CHAT_BASE}/users/{}/conversations?includeLastMessage=true&sortBy=lastActivity&limit={}",
        account.account_id,
        limit.clamp(1, 20)
    );

    let mut resp = social_req_headers(http.get(&url), &token).send().await?;
    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
        token = social.ensure_social_token(http, account, true).await?;
        resp = social_req_headers(http.get(&url), &token).send().await?;
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Sohbet listesi alınamadı: {text}"),
        });
    }

    let v: Value = resp.json().await?;
    let arr = v
        .get("conversations")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();

    let mut peer_ids: Vec<String> = Vec::new();
    let mut out: Vec<SocialConversation> = Vec::new();

    for c in &arr {
        let Some(conv_id) = c.get("conversationId").and_then(|x| x.as_str()) else {
            continue;
        };
        let conv_type = c
            .get("type")
            .and_then(|x| x.as_str())
            .unwrap_or("dm")
            .to_string();
        let is_active = c.get("isActive").and_then(|x| x.as_bool()).unwrap_or(true);
        if conv_type == "epic_party" && !is_active {
            continue;
        }
        let members: Vec<String> = c
            .get("members")
            .and_then(|x| x.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|m| m.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        if conv_type == "dm" && members.len() != 2 {
            continue;
        }
        let peer_id = if conv_type == "dm" {
            members.iter().find(|m| *m != &account.account_id).cloned()
        } else {
            None
        };
        if let Some(ref pid) = peer_id {
            peer_ids.push(pid.clone());
        }

        let last_message = c
            .get("lastMessage")
            .and_then(|lm| parse_message_value(conv_id, lm))
            .filter(|m| !m.is_system);

        out.push(SocialConversation {
            conversation_id: conv_id.to_string(),
            conv_type,
            title: c.get("title").and_then(|x| x.as_str()).map(|s| s.to_string()),
            members,
            peer_account_id: peer_id,
            peer_display_name: None,
            peer_avatar_url: None,
            unread_count: c.get("unreadCount").and_then(|x| x.as_u64()).unwrap_or(0),
            is_active,
            is_reportable: c
                .get("isReportable")
                .and_then(|x| x.as_bool())
                .unwrap_or(false),
            last_activity_id: c
                .get("lastActivityId")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
            date_created: c
                .get("dateCreated")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
            last_message,
        });
    }

    if !peer_ids.is_empty() {
        // Fortnite Avatar Service requires the Fortnite (iOS) EG1 token, not the EGLv2 social token.
        let avatar_token = ensure_fresh_token_checked(http, account)
            .await
            .unwrap_or_else(|_| token.clone());
        let (names, avatars) = tokio::join!(
            bulk_fetch_display_names(http, &token, &peer_ids),
            bulk_fetch_avatar_urls(http, &avatar_token, &peer_ids)
        );
        for conv in &mut out {
            if let Some(ref pid) = conv.peer_account_id {
                conv.peer_display_name = names.get(pid).cloned();
                conv.peer_avatar_url = avatars.get(pid).cloned();
            }
        }
    }

    Ok(out)
}

pub async fn fetch_dm_conversation(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
    to_account_id: &str,
) -> Result<SocialDmLookup> {
    let mut token = social.ensure_social_token(http, account, false).await?;
    let url = format!(
        "{CHAT_BASE}/users/{}/conversations/dm/{to_account_id}",
        account.account_id
    );

    let mut resp = social_req_headers(http.get(&url), &token).send().await?;
    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
        token = social.ensure_social_token(http, account, true).await?;
        resp = social_req_headers(http.get(&url), &token).send().await?;
    }
    if resp.status().as_u16() == 404 {
        return Ok(SocialDmLookup {
            conversation_id: None,
            is_active: true,
            is_reportable: false,
        });
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("DM konuşması alınamadı: {text}"),
        });
    }

    let v: Value = resp.json().await?;
    Ok(SocialDmLookup {
        conversation_id: v
            .get("conversationId")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        is_active: v.get("isActive").and_then(|x| x.as_bool()).unwrap_or(true),
        is_reportable: v
            .get("isReportable")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
    })
}

pub async fn fetch_conversation_messages(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
    conversation_id: &str,
    before: Option<&str>,
    limit: u32,
) -> Result<SocialMessagesPage> {
    let mut token = social.ensure_social_token(http, account, false).await?;
    let mut url = format!(
        "{CHAT_BASE}/conversations/{conversation_id}/messages?requestingAccountId={}&limit={}",
        account.account_id,
        limit.clamp(1, 50)
    );
    if let Some(cursor) = before.filter(|s| !s.trim().is_empty()) {
        let enc: String = url::form_urlencoded::byte_serialize(cursor.as_bytes()).collect();
        url.push_str(&format!("&before={enc}"));
    }

    let mut resp = social_req_headers(http.get(&url), &token).send().await?;
    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
        token = social.ensure_social_token(http, account, true).await?;
        resp = social_req_headers(http.get(&url), &token).send().await?;
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Mesaj geçmişi alınamadı: {text}"),
        });
    }

    let v: Value = resp.json().await?;
    let has_next_page = v
        .get("hasNextPage")
        .and_then(|x| x.as_bool())
        .unwrap_or(false);
    let page = v
        .get("page")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();

    let next_before = page
        .last()
        .and_then(|x| x.get("msgId"))
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());

    let mut messages: Vec<SocialMessage> = page
        .iter()
        .filter_map(|item| parse_message_value(conversation_id, item))
        .filter(|m| !m.is_system)
        .collect();

    // Epic returns newest first -> reverse to chronological order (oldest -> newest)
    messages.reverse();

    let sender_ids: Vec<String> = messages
        .iter()
        .map(|m| m.sender_id.clone())
        .filter(|s| !s.is_empty())
        .collect();
    if !sender_ids.is_empty() {
        let names = bulk_fetch_display_names(http, &token, &sender_ids).await;
        for m in &mut messages {
            m.sender_name = names.get(&m.sender_id).cloned();
        }
    }

    Ok(SocialMessagesPage {
        conversation_id: conversation_id.to_string(),
        messages,
        has_next_page,
        next_before,
    })
}

pub async fn send_signed_message(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
    conversation_id: Option<&str>,
    to_account_id: Option<&str>,
    text: &str,
) -> Result<SocialSendResult> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(LauncherError::EpicApi {
            status: 400,
            message: "Boş mesaj gönderilemez.".into(),
        });
    }

    let mut token = social.ensure_social_token(http, account, false).await?;
    let mut attempt = 0u8;

    loop {
        let (signing_key, jwt) = social
            .ensure_signing_key(http, account, attempt > 0)
            .await?;
        let mid = Uuid::new_v4().to_string();
        let tst = Utc::now().timestamp_millis();

        let (payload_json, url) = if let Some(cid) = conversation_id.filter(|s| !s.trim().is_empty()) {
            let p = SignedConvPayload {
                mid: &mid,
                sid: &account.account_id,
                rid: cid,
                msg: trimmed,
                tst,
                seq: 1,
                rec: false,
                mts: Vec::new(),
                cty: "Persistent",
            };
            let json_str = serde_json::to_string(&p)?;
            let url = format!(
                "{CHAT_BASE}/conversations/{cid}/messages?fromAccountId={}&sourceMsgId={mid}",
                account.account_id
            );
            (json_str, url)
        } else if let Some(to_id) = to_account_id.filter(|s| !s.trim().is_empty()) {
            let p = SignedDmPayload {
                mid: &mid,
                sid: &account.account_id,
                msg: trimmed,
                tst,
                seq: 1,
                rec: false,
                mts: Vec::new(),
                cty: "Persistent",
            };
            let json_str = serde_json::to_string(&p)?;
            let url = format!(
                "{CHAT_BASE}/dm/{}/{to_id}?sourceMsgId={mid}",
                account.account_id
            );
            (json_str, url)
        } else {
            return Err(LauncherError::EpicApi {
                status: 400,
                message: "conversation_id veya to_account_id gerekli.".into(),
            });
        };

        let payload_b64 = BASE64.encode(payload_json.as_bytes());
        let mut to_sign = payload_b64.as_bytes().to_vec();
        to_sign.push(0);
        let sig = signing_key.sign(&to_sign);
        let sig_b64 = BASE64.encode(sig.to_bytes());

        let body = json!({
            "message": { "body": payload_b64 },
            "metadata": {
                "Sig": sig_b64,
                "Pub": jwt,
                "TmV": "2"
            }
        });

        let resp = social_req_headers(http.post(&url), &token)
            .json(&body)
            .send()
            .await?;
        let status = resp.status().as_u16();
        if status == 401 && attempt == 0 {
            token = social.ensure_social_token(http, account, true).await?;
            attempt += 1;
            continue;
        }
        if status == 403 && attempt == 0 {
            social.clear_signing_key(&account.account_id);
            token = social.ensure_social_token(http, account, true).await?;
            attempt += 1;
            continue;
        }
        if !resp.status().is_success() {
            let err_txt = resp.text().await.unwrap_or_default();
            return Err(LauncherError::EpicApi {
                status,
                message: format!("Mesaj gönderilemedi ({status}): {err_txt}"),
            });
        }

        let v: Value = resp.json().await?;
        let out_conv_id = v
            .get("conversationId")
            .and_then(|x| x.as_str())
            .or(conversation_id)
            .unwrap_or("")
            .to_string();
        let msg_id = v
            .get("msgId")
            .and_then(|x| x.as_str())
            .unwrap_or(&mid)
            .to_string();
        let created_at = v
            .get("createdAt")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        let is_reportable = v
            .get("isReportable")
            .and_then(|x| x.as_bool())
            .unwrap_or(false);

        return Ok(SocialSendResult {
            conversation_id: out_conv_id.clone(),
            message: SocialMessage {
                msg_id,
                conversation_id: out_conv_id,
                sender_id: account.account_id.clone(),
                sender_name: Some(account.display_name.clone()),
                body: trimmed.to_string(),
                created_at,
                timestamp_ms: tst,
                msg_type: "social.chat.v1.NEW_MESSAGE".to_string(),
                is_system: false,
                is_reportable,
            },
        });
    }
}

pub async fn mark_conversation_read(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
    conversation_id: &str,
    msg_id: &str,
) -> Result<()> {
    let mut token = social.ensure_social_token(http, account, false).await?;
    let url = format!(
        "{CHAT_BASE}/users/{}/conversations/{conversation_id}",
        account.account_id
    );
    let body = json!({ "msgId": msg_id });

    let mut resp = social_req_headers(http.patch(&url), &token)
        .json(&body)
        .send()
        .await?;
    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
        token = social.ensure_social_token(http, account, true).await?;
        resp = social_req_headers(http.patch(&url), &token)
            .json(&body)
            .send()
            .await?;
    }
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Okundu bilgisi güncellenemedi: {text}"),
        });
    }
    Ok(())
}

pub async fn fetch_friends_last_online(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
) -> Result<HashMap<String, String>> {
    let mut token = social.ensure_social_token(http, account, false).await?;
    let url = format!(
        "{PRESENCE_INTERNAL_BASE}/{}/last-online?circle=friends",
        account.account_id
    );

    let mut resp = social_req_headers(http.get(&url), &token).send().await?;
    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
        token = social.ensure_social_token(http, account, true).await?;
        resp = social_req_headers(http.get(&url), &token).send().await?;
    }
    if !resp.status().is_success() {
        return Ok(HashMap::new());
    }

    let v: Value = resp.json().await.unwrap_or(Value::Null);
    let mut map = HashMap::new();
    if let Some(obj) = v.as_object() {
        for (fid, arr) in obj {
            if let Some(ts) = arr
                .as_array()
                .and_then(|a| a.first())
                .and_then(|item| item.get("last_online"))
                .and_then(|x| x.as_str())
            {
                map.insert(fid.clone(), ts.to_string());
            }
        }
    }
    Ok(map)
}

pub async fn fetch_friends_presences(
    http: &reqwest::Client,
    social: &SocialConnectManager,
    account: &mut StoredAccount,
    console: Option<&DiagnosticConsole>,
) -> Result<Vec<SocialPresence>> {
    let mut token = social.ensure_social_token(http, account, false).await?;
    fetch_friends_presences_with_token(http, &mut token, account, Some(social), console).await
}

async fn fetch_friends_presences_with_token(
    http: &reqwest::Client,
    token: &mut String,
    account: &mut StoredAccount,
    social: Option<&SocialConnectManager>,
    console: Option<&DiagnosticConsole>,
) -> Result<Vec<SocialPresence>> {
    let urls = [
        format!(
            "{PRESENCE_PUBLIC_BASE}/{}/presence?circle=friends&circle=self",
            account.account_id
        ),
        format!(
            "{PRESENCE_INTERNAL_BASE}/{}/presence?circle=friends&circle=self",
            account.account_id
        ),
    ];

    let mut last_err: Option<String> = None;
    for url in &urls {
        let mut resp = social_req_headers(http.get(url), token).send().await;
        if let Ok(r) = resp {
            if r.status().as_u16() == 401 || r.status().as_u16() == 403 {
                if let Some(mgr) = social {
                    if let Ok(fresh) = mgr.ensure_social_token(http, account, true).await {
                        *token = fresh;
                        resp = social_req_headers(http.get(url), token).send().await;
                    } else {
                        last_err = Some("EGLv2 token yenilenemedi".to_string());
                        continue;
                    }
                } else {
                    let st = r.status().as_u16();
                    let txt = r.text().await.unwrap_or_default();
                    let snippet: String = txt.chars().take(180).collect();
                    last_err = Some(format!("HTTP {st}: {snippet}"));
                    continue;
                }
            } else {
                resp = Ok(r);
            }
        }

        match resp {
            Ok(r) if r.status().is_success() => {
                let v: Value = r.json().await.unwrap_or(Value::Null);
                let parsed = parse_presence_snapshot(&v);
                if let Some(c) = console {
                    c.info(
                        "social",
                        format!("Canlı arkadaş durumu alındı: {} aktif kayıt", parsed.len()),
                        None,
                    );
                }
                return Ok(parsed);
            }
            Ok(r) => {
                let status = r.status().as_u16();
                let txt = r.text().await.unwrap_or_default();
                let snippet: String = txt.chars().take(180).collect();
                last_err = Some(format!("HTTP {status}: {snippet}"));
            }
            Err(e) => {
                last_err = Some(e.to_string());
            }
        }
    }

    if let Some(c) = console {
        c.push(
            "warn",
            "social",
            "Canlı arkadaş durumu REST uç noktasından alınamadı",
            last_err.clone(),
        );
    }
    Ok(Vec::new())
}

fn parse_presence_snapshot(root: &Value) -> Vec<SocialPresence> {
    let mut out = Vec::new();
    if let Some(circles) = root.as_array() {
        for circle in circles {
            if let Some(arr) = circle.get("presences").and_then(|x| x.as_array()) {
                for item in arr {
                    if let Some(p) = parse_presence_update(item) {
                        out.push(p);
                    }
                }
            } else if let Some(p) = parse_presence_update(circle) {
                out.push(p);
            }
        }
    } else if let Some(arr) = root.get("presences").and_then(|x| x.as_array()) {
        for item in arr {
            if let Some(p) = parse_presence_update(item) {
                out.push(p);
            }
        }
    }
    out
}

// ── Realtime Epic Connect STOMP Worker ─────────────────────────────────────

fn parse_stomp_frame(raw: &str) -> Option<(String, HashMap<String, String>, String)> {
    let normalized = raw.replace("\r\n", "\n");
    let (head, body) = normalized.split_once("\n\n")?;
    let mut lines = head.lines();
    let command = lines.next()?.trim().to_string();
    if command.is_empty() {
        return None;
    }
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Some((command, headers, body.trim_end_matches('\0').to_string()))
}

fn ns_status_rank(s: &str) -> u8 {
    match s {
        "online" => 0,
        "away" => 1,
        "dnd" => 2,
        "xa" => 3,
        _ => 4,
    }
}

fn extract_activity_str(entry: &Value) -> Option<String> {
    entry
        .get("activity")
        .and_then(|a| {
            a.get("value")
                .and_then(|v| v.as_str())
                .or_else(|| a.as_str())
        })
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn extract_joinable_info(props: Option<&Value>) -> Option<String> {
    props
        .and_then(|p| p.get("party.joininfodata.286331153"))
        .and_then(|v| v.as_str())
        .and_then(|raw| {
            let trimmed = raw.strip_prefix('m').unwrap_or(raw);
            serde_json::from_str::<Value>(trimmed).ok()
        })
        .and_then(|j| {
            let priv_flag = j.get("bIsPrivate").and_then(|v| v.as_bool()).unwrap_or(true);
            if !priv_flag {
                Some("Katılınabilir Oyun".to_string())
            } else {
                None
            }
        })
}

fn extract_running_app_from_conns(entry: &Value) -> Option<String> {
    let conns = entry.get("conns").and_then(|v| v.as_array())?;
    for c in conns {
        if let Some(name) = c
            .get("runningApp")
            .and_then(|r| r.get("displayName"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            return Some(name.to_string());
        }
        if let Some(name) = c
            .get("props")
            .and_then(|p| p.get("running_app_name"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            return Some(name.to_string());
        }
    }
    None
}

fn parse_presence_update(payload: &Value) -> Option<SocialPresence> {
    let account_id = payload
        .get("accountId")
        .or_else(|| payload.get("account_id"))
        .and_then(|v| v.as_str())?
        .to_string();

    let raw_top_status = payload
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("offline")
        .to_ascii_lowercase();

    // Epic Presence v1 uses `perNs[]` (both in REST snapshot & STOMP `presence.v1.UPDATE`).
    if let Some(per_ns) = payload.get("perNs").and_then(|v| v.as_array()) {
        let mut root_running_app: Option<String> = None;
        let mut root_status: Option<String> = None;
        let mut root_activity: Option<String> = None;
        let mut best_game: Option<(&Value, u8, String)> = None;

        for entry in per_ns {
            let ns = entry.get("ns").and_then(|v| v.as_str()).unwrap_or("_");
            let entry_status = entry
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("offline")
                .to_ascii_lowercase();

            if ns == "_" {
                if root_running_app.is_none() {
                    root_running_app = extract_running_app_from_conns(entry);
                }
                if root_activity.is_none() {
                    root_activity = extract_activity_str(entry);
                }
                if root_status.is_none()
                    || ns_status_rank(&entry_status)
                        < ns_status_rank(root_status.as_deref().unwrap_or("offline"))
                {
                    root_status = Some(entry_status);
                }
            } else {
                let rank = ns_status_rank(&entry_status);
                if best_game
                    .as_ref()
                    .is_none_or(|(_, best_rank, _)| rank < *best_rank)
                {
                    best_game = Some((entry, rank, entry_status));
                }
            }
        }

        let (product_name, activity, joinable_info, is_in_zone, game_status) =
            if let Some((entry, _, st)) = best_game {
                let props = entry.get("props");
                let pname = props
                    .and_then(|p| p.get("EOS_ProductName"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .or_else(|| {
                        if entry.get("productId").and_then(|v| v.as_str()) == Some("prod-fn") {
                            Some("Fortnite".to_string())
                        } else {
                            root_running_app.clone()
                        }
                    });
                let act = extract_activity_str(entry).or_else(|| root_activity.clone());
                let join = extract_joinable_info(props);
                let in_zone = props
                    .and_then(|p| p.get("IsInZone"))
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| s.eq_ignore_ascii_case("btrue"));
                (pname, act, join, in_zone, Some(st))
            } else {
                (root_running_app, root_activity, None, false, None)
            };

        let chosen_status = if raw_top_status != "offline" {
            raw_top_status
        } else if let Some(gs) = game_status.filter(|s| s != "offline") {
            gs
        } else if let Some(rs) = root_status.filter(|s| s != "offline") {
            rs
        } else {
            "offline".to_string()
        };

        let normalized_status = match chosen_status.as_str() {
            "xa" => "away".to_string(),
            other => other.to_string(),
        };
        let is_playing = normalized_status != "offline" && (product_name.is_some() || is_in_zone);

        return Some(SocialPresence {
            account_id,
            status: normalized_status,
            activity,
            product_name,
            joinable_info,
            is_playing,
            updated_at: Utc::now().to_rfc3339(),
        });
    }

    // Legacy / flat fallback shape
    let activity = extract_activity_str(payload);
    let props = payload.get("props");
    let product_name = props
        .and_then(|p| p.get("EOS_ProductName"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let is_playing = product_name.is_some()
        || props
            .and_then(|p| p.get("IsInZone"))
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("btrue"));
    let joinable_info = extract_joinable_info(props);
    let normalized_status = match raw_top_status.as_str() {
        "xa" => "away".to_string(),
        other => other.to_string(),
    };

    Some(SocialPresence {
        account_id,
        status: normalized_status,
        activity,
        product_name,
        joinable_info,
        is_playing,
        updated_at: Utc::now().to_rfc3339(),
    })
}

async fn ensure_social_token_shared(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    social_tokens: &Arc<Mutex<HashMap<String, CachedSocialToken>>>,
    token_mint_lock: &Arc<tokio::sync::Mutex<()>>,
    force_refresh: bool,
) -> Result<String> {
    let now_ms = Utc::now().timestamp_millis();
    if !force_refresh {
        let guard = social_tokens.lock();
        if let Some(c) = guard.get(&account.account_id) {
            if c.expires_at_ms > now_ms + 180_000 {
                return Ok(c.token.clone());
            }
        }
    }

    let _mint_guard = token_mint_lock.lock().await;
    let now_ms = Utc::now().timestamp_millis();
    if !force_refresh {
        let guard = social_tokens.lock();
        if let Some(c) = guard.get(&account.account_id) {
            if c.expires_at_ms > now_ms + 180_000 {
                return Ok(c.token.clone());
            }
        }
    }

    let token = match mint_eglv2_token_for_client(
        http,
        account,
        EGLV2_0137_CLIENT_ID,
        EGLV2_0137_CLIENT_SECRET,
    )
    .await
    {
        Ok(t) => t,
        Err(_) => mint_eglv2_token(http, account).await?,
    };

    social_tokens.lock().insert(
        account.account_id.clone(),
        CachedSocialToken {
            token: token.clone(),
            expires_at_ms: now_ms + 90 * 60 * 1000,
        },
    );
    Ok(token)
}

async fn publish_launcher_presence(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
    connection_id: &str,
    status: &str,
    activity_text: Option<&str>,
    console: &DiagnosticConsole,
) {
    let url = format!("{PRESENCE_INTERNAL_BASE}/{account_id}/presence/{connection_id}");
    // Match official EpicGamesLauncher/0.139.0 presence payload verbatim:
    // include default `party` block so EGLv2 Social Overlay recognizes the session as active/online.
    let mut body = json!({
        "status": status,
        "party": {
            "type": "INVITE_ONLY",
            "timestamp": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "clientJoinable": false
        },
        "conn": { "props": {} }
    });
    if let Some(txt) = activity_text.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        body["activity"] = json!({ "value": txt });
    }
    match social_req_headers(http.post(&url), token)
        .header("X-HTTP-Method-Override", "PATCH")
        .header("Origin", "https://api.epicgames.dev")
        .header("User-Agent", "EpicGamesLauncher/0.139.0+g4a988bb (windows)")
        .json(&body)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            let label = activity_text
                .filter(|s| !s.is_empty())
                .map(|s| format!("{status} — {s}"))
                .unwrap_or_else(|| status.to_string());
            console.info(
                "social",
                format!("Aktif hesap çevrimiçi durumu yayınlandı ({label})"),
                None,
            );
        }
        Ok(r) => {
            let st = r.status().as_u16();
            let txt = r.text().await.unwrap_or_default();
            let snippet: String = txt.chars().take(180).collect();
            console.push(
                "warn",
                "social",
                format!("Çevrimiçi durumu yayınlanamadı (HTTP {st})"),
                Some(snippet),
            );
        }
        Err(e) => {
            console.push(
                "warn",
                "social",
                "Çevrimiçi durumu yayınlanırken ağ hatası",
                Some(e.to_string()),
            );
        }
    }
}

async fn delete_launcher_presence(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
    connection_id: &str,
) {
    let url = format!("{PRESENCE_INTERNAL_BASE}/{account_id}/presence/{connection_id}");
    let _ = social_req_headers(http.delete(&url), token).send().await;
}

async fn hydrate_chat_and_check_new_dms(
    app: &AppHandle,
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
    seen_msg_ids: &Arc<Mutex<HashSet<String>>>,
    seeded_once: &Arc<AtomicBool>,
) {
    // 1) Hit /summary just like official EGLv2 on startup so Epic's chat push router activates
    let summary_url = format!("{CHAT_BASE}/users/{account_id}/summary");
    let _ = social_req_headers(http.get(&summary_url), token).send().await;

    // 2) Hit /conversations?includeLastMessage=true to warm chat routing & catch any missed DMs
    let conv_url = format!(
        "{CHAT_BASE}/users/{account_id}/conversations?includeLastMessage=true&sortBy=lastActivity&limit=15"
    );
    let Ok(resp) = social_req_headers(http.get(&conv_url), token).send().await else {
        return;
    };
    if !resp.status().is_success() {
        return;
    }
    let Ok(v) = resp.json::<Value>().await else {
        return;
    };
    let arr = v
        .get("conversations")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();

    let is_initial_seed = !seeded_once.swap(true, Ordering::SeqCst);
    let mut new_incoming: Vec<SocialMessage> = Vec::new();
    {
        let mut seen = seen_msg_ids.lock();
        for c in &arr {
            let Some(conv_id) = c.get("conversationId").and_then(|x| x.as_str()) else {
                continue;
            };
            let unread = c.get("unreadCount").and_then(|x| x.as_u64()).unwrap_or(0);
            let Some(m) = c
                .get("lastMessage")
                .and_then(|lm| parse_message_value(conv_id, lm))
                .filter(|m| !m.is_system && !m.msg_id.is_empty())
            else {
                continue;
            };
            let inserted = seen.insert(m.msg_id.clone());
            if !is_initial_seed
                && inserted
                && unread > 0
                && m.sender_id != account_id
                && !m.body.is_empty()
            {
                new_incoming.push(m);
            }
        }
    }

    for m in new_incoming {
        dispatch_incoming_dm_notification(app, http, token, account_id, &m);
        let _ = app.emit("social:new-message", m);
    }
}

fn dispatch_incoming_dm_notification(
    app: &AppHandle,
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
    m: &SocialMessage,
) {
    #[cfg(not(any(target_os = "android", windows)))]
    {
        let _ = (app, http, token, account_id, m);
    }
    #[cfg(windows)]
    if m.sender_id != account_id && !m.body.is_empty() {
        use tauri::Manager;
        let st = app.state::<crate::commands::AppState>();
        if !st.settings.lock().social_dm_notifications {
            return;
        }
        let is_reading_now = app
            .get_webview_window("main")
            .and_then(|w| w.is_focused().ok())
            .unwrap_or(false)
            && st.social_chat.is_viewing_conv(&m.conversation_id);
        if is_reading_now {
            return;
        }

        // Flash Windows taskbar icon continuously until this conversation is read
        st.social_chat.mark_dm_unread(&m.conversation_id);
        crate::windows_notify::set_taskbar_flash(app, true);

        let app_n = app.clone();
        let http_n = http.clone();
        let tok_n = token.to_string();
        let acc_id_n = account_id.to_string();
        let conv_n = m.conversation_id.clone();
        let sender_n = m.sender_id.clone();
        let text_n = m.body.clone();
        let storage_dir = st.storage.base_dir.clone();

        tokio::spawn(async move {
            let ids_name = vec![sender_n.clone()];
            let names = bulk_fetch_display_names(&http_n, &tok_n, &ids_name).await;
            let display = names
                .get(&sender_n)
                .cloned()
                .unwrap_or_else(|| "Arkadaş".to_string());
            let friend_avatar = {
                let st_inner = app_n.state::<crate::commands::AppState>();
                if let Ok((tid, mut acc)) = st_inner.checkout_account(Some(acc_id_n.clone())).await {
                    let av = if let Ok(av_tok) = ensure_fresh_token_checked(&http_n, &mut acc).await
                    {
                        bulk_fetch_avatar_urls(&http_n, &av_tok, &ids_name)
                            .await
                            .get(&sender_n)
                            .cloned()
                    } else {
                        None
                    };
                    st_inner.commit_account(tid, acc).await;
                    av
                } else {
                    None
                }
            };
            let _ = crate::windows_notify::show_dm_windows_notification(
                app_n,
                &http_n,
                &storage_dir,
                acc_id_n,
                conv_n,
                sender_n,
                display,
                text_n,
                friend_avatar,
            )
            .await;
        });
    }
    #[cfg(target_os = "android")]
    if m.sender_id != account_id && !m.body.is_empty() {
        {
            use tauri::Manager;
            if !app
                .state::<crate::commands::AppState>()
                .settings
                .lock()
                .social_dm_notifications
            {
                return;
            }
        }
        let app_n = app.clone();
        let http_n = http.clone();
        let tok_n = token.to_string();
        let acc_id_n = account_id.to_string();
        let conv_n = m.conversation_id.clone();
        let sender_n = m.sender_id.clone();
        let text_n = m.body.clone();
        tokio::spawn(async move {
            use tauri::Manager;
            let ids_name = vec![sender_n.clone()];
            let names = bulk_fetch_display_names(&http_n, &tok_n, &ids_name).await;
            let display = names
                .get(&sender_n)
                .cloned()
                .unwrap_or_else(|| "Arkadaş".to_string());
            let (friend_avatar, self_name, self_avatar) = {
                let st = app_n.state::<crate::commands::AppState>();
                if let Ok((tid, mut acc)) = st.checkout_account(Some(acc_id_n.clone())).await {
                    let fallback_self_av = acc.avatar_url.clone();
                    let s_name = acc.display_name.clone();
                    let (f_av, s_av) =
                        if let Ok(av_tok) = ensure_fresh_token_checked(&http_n, &mut acc).await {
                            let av_ids = vec![sender_n.clone(), acc_id_n.clone()];
                            let av_map = bulk_fetch_avatar_urls(&http_n, &av_tok, &av_ids).await;
                            let f = av_map.get(&sender_n).cloned();
                            let s = av_map.get(&acc_id_n).cloned().or(fallback_self_av);
                            (f, s)
                        } else {
                            (None, fallback_self_av)
                        };
                    st.commit_account(tid, acc).await;
                    (f_av, s_name, s_av)
                } else {
                    (None, "Sen".to_string(), None)
                }
            };
            crate::android_notify::push_dm_notification(
                &acc_id_n,
                &conv_n,
                &sender_n,
                &display,
                &text_n,
                friend_avatar.as_deref(),
                &self_name,
                self_avatar.as_deref(),
            );
        });
    }
}

async fn run_social_connect_loop(
    app: AppHandle,
    http: reqwest::Client,
    console: Arc<DiagnosticConsole>,
    mut account: StoredAccount,
    social_tokens: Arc<Mutex<HashMap<String, CachedSocialToken>>>,
    token_mint_lock: Arc<tokio::sync::Mutex<()>>,
    presences: Arc<Mutex<HashMap<String, SocialPresence>>>,
    conn_state: Arc<Mutex<SocialConnectionEvent>>,
    presence_label: Arc<Mutex<Option<String>>>,
    presence_notify: Arc<tokio::sync::Notify>,
    active_conn: Arc<Mutex<Option<ActiveSocialConn>>>,
    conn_gen: Arc<AtomicU64>,
    my_gen: u64,
    mut stop_rx: oneshot::Receiver<()>,
) {
    let account_id = account.account_id.clone();
    let mut attempt: u32 = 0;
    let seen_msg_ids: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let chat_seeded_once: Arc<AtomicBool> = Arc::new(AtomicBool::new(false));

    let is_current = || conn_gen.load(Ordering::SeqCst) == my_gen;

    let emit_conn = |connected: bool, error: Option<String>| {
        if !is_current() {
            return;
        }
        let ev = SocialConnectionEvent {
            account_id: account_id.clone(),
            connected,
            error,
        };
        *conn_state.lock() = ev.clone();
        let _ = app.emit("social:connection", ev);
    };

    loop {
        if !is_current() || stop_rx.try_recv().is_ok() {
            break;
        }
        let token = match ensure_social_token_shared(
            &http,
            &mut account,
            &social_tokens,
            &token_mint_lock,
            false,
        )
        .await
        {
            Ok(t) => t,
            Err(e) => {
                let msg = e.to_string();
                console.push("warn", "social", "Epic Connect EGLv2 token alınamadı", Some(msg.clone()));
                emit_conn(false, Some(msg));
                let wait = Duration::from_secs((2u64.saturating_pow(attempt.min(4))).min(30));
                attempt = attempt.saturating_add(1);
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = tokio::time::sleep(wait) => continue,
                }
            }
        };

        if !is_current() || stop_rx.try_recv().is_ok() {
            break;
        }

        let tok_enc: String = url::form_urlencoded::byte_serialize(token.as_bytes()).collect();
        let ws_url = format!(
            "{EPIC_CONNECT_WS_BASE}?auth-token={tok_enc}&avatarFnDeploymentId={AVATAR_FN_DEPLOYMENT_ID}&accept-language=tr"
        );

        let mut connect_res = match ws_url.clone().into_client_request() {
            Ok(mut req) => {
                req.headers_mut().insert(
                    "Sec-WebSocket-Protocol",
                    HeaderValue::from_static("v12.stomp, v11.stomp, v10.stomp"),
                );
                tokio_tungstenite::connect_async(req).await
            }
            Err(e) => {
                emit_conn(false, Some(e.to_string()));
                break;
            }
        };

        // Retry once without Sec-WebSocket-Protocol offer if server rejected subprotocol negotiation
        if connect_res.is_err() {
            if let Ok(req_plain) = ws_url.into_client_request() {
                connect_res = tokio_tungstenite::connect_async(req_plain).await;
            }
        }

        let (ws_stream, _) = match connect_res {
            Ok(pair) => pair,
            Err(e) => {
                let err_str = format!("Connect WS hatası: {e}");
                console.push("warn", "social", "Epic Connect bağlanamadı", Some(err_str.clone()));
                emit_conn(false, Some(err_str.clone()));
                if err_str.contains("401") || err_str.contains("403") {
                    let _ = ensure_social_token_shared(
                        &http,
                        &mut account,
                        &social_tokens,
                        &token_mint_lock,
                        true,
                    )
                    .await;
                }
                let wait = Duration::from_secs((2u64.saturating_pow(attempt.min(5))).min(30));
                attempt = attempt.saturating_add(1);
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = tokio::time::sleep(wait) => continue,
                }
            }
        };

        let (mut ws_write, mut ws_read) = ws_stream.split();
        if !is_current() || stop_rx.try_recv().is_ok() {
            break;
        }
        let connect_frame = "CONNECT\naccept-version:1.2,1.1,1.0\nheart-beat:45000,0\n\n\0";
        if ws_write
            .send(WsMessage::Text(connect_frame.to_string()))
            .await
            .is_err()
        {
            continue;
        }

        let mut heartbeat = tokio::time::interval(Duration::from_secs(40));
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut afk_check = tokio::time::interval(Duration::from_secs(30));
        afk_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut presence_keepalive = tokio::time::interval(Duration::from_secs(15 * 60));
        presence_keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut chat_sync_tick = tokio::time::interval(Duration::from_secs(25));
        chat_sync_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Consume the immediate first ticks so initial publish runs explicitly on CONNECTED.
        afk_check.tick().await;
        presence_keepalive.tick().await;
        chat_sync_tick.tick().await;
        let mut connect_session_id: Option<String> = None;
        let mut published_status: &'static str = "online";
        let mut stopped = false;

        loop {
            tokio::select! {
                _ = &mut stop_rx => {
                    if let Some(ref cid) = connect_session_id {
                        delete_launcher_presence(&http, &token, &account_id, cid).await;
                    }
                    let _ = ws_write.send(WsMessage::Text("DISCONNECT\n\n\0".to_string())).await;
                    stopped = true;
                    break;
                }
                _ = heartbeat.tick() => {
                    if ws_write.send(WsMessage::Text("\n".to_string())).await.is_err() {
                        break;
                    }
                }
                _ = afk_check.tick() => {
                    if let Some(ref cid) = connect_session_id {
                        let desired = current_launcher_status();
                        if desired != published_status {
                            published_status = desired;
                            let http_af = http.clone();
                            let tok_af = token.clone();
                            let aid_af = account_id.clone();
                            let cid_af = cid.clone();
                            let label_af = presence_label.lock().clone();
                            let console_af = console.clone();
                            tokio::spawn(async move {
                                publish_launcher_presence(&http_af, &tok_af, &aid_af, &cid_af, desired, label_af.as_deref(), &console_af).await;
                            });
                        }
                    }
                }
                _ = presence_keepalive.tick() => {
                    if let Some(ref cid) = connect_session_id {
                        let desired = current_launcher_status();
                        published_status = desired;
                        let http_kp = http.clone();
                        let tok_kp = token.clone();
                        let aid_kp = account_id.clone();
                        let cid_kp = cid.clone();
                        let label_kp = presence_label.lock().clone();
                        let console_kp = console.clone();
                        tokio::spawn(async move {
                            publish_launcher_presence(&http_kp, &tok_kp, &aid_kp, &cid_kp, desired, label_kp.as_deref(), &console_kp).await;
                        });
                    }
                }
                _ = presence_notify.notified() => {
                    if let Some(ref cid) = connect_session_id {
                        let desired = current_launcher_status();
                        published_status = desired;
                        let http_np = http.clone();
                        let tok_np = token.clone();
                        let aid_np = account_id.clone();
                        let cid_np = cid.clone();
                        let label_np = presence_label.lock().clone();
                        let console_np = console.clone();
                        tokio::spawn(async move {
                            publish_launcher_presence(&http_np, &tok_np, &aid_np, &cid_np, desired, label_np.as_deref(), &console_np).await;
                        });
                    }
                }
                _ = chat_sync_tick.tick() => {
                    // Android mobile fallback: catch any DM missed during brief mobile network switches
                    #[cfg(target_os = "android")]
                    {
                        let app_cs = app.clone();
                        let http_cs = http.clone();
                        let tok_cs = token.clone();
                        let aid_cs = account_id.clone();
                        let seen_cs = seen_msg_ids.clone();
                        let seeded_cs = chat_seeded_once.clone();
                        tokio::spawn(async move {
                            hydrate_chat_and_check_new_dms(
                                &app_cs,
                                &http_cs,
                                &tok_cs,
                                &aid_cs,
                                &seen_cs,
                                &seeded_cs,
                            )
                            .await;
                        });
                    }
                }
                msg_opt = ws_read.next() => {
                    let msg = match msg_opt {
                        Some(Ok(m)) => m,
                        Some(Err(e)) => {
                            console.push("warn", "social", "Epic Connect bağlantısı kesildi", Some(e.to_string()));
                            emit_conn(false, Some(e.to_string()));
                            break;
                        }
                        None => break,
                    };
                    let text_opt = match msg {
                        WsMessage::Text(t) => Some(t),
                        WsMessage::Binary(b) => String::from_utf8(b).ok(),
                        WsMessage::Ping(p) => {
                            let _ = ws_write.send(WsMessage::Pong(p)).await;
                            None
                        }
                        WsMessage::Close(frame) => {
                            let reason = frame.map(|f| format!("{} {}", f.code, f.reason));
                            console.push("warn", "social", "Epic Connect soketi kapatıldı", reason);
                            break;
                        }
                        _ => None,
                    };
                    let Some(raw) = text_opt else { continue };
                    if raw.trim().is_empty() { continue; }
                    let Some((cmd, headers, body)) = parse_stomp_frame(&raw) else { continue };

                    match cmd.as_str() {
                        "CONNECTED" => {
                            attempt = 0;
                            let dest = format!("{}/account/{account_id}", Uuid::new_v4());
                            let sub_frame = format!("SUBSCRIBE\nid:sub-0\ndestination:{dest}\n\n\0");
                            let _ = ws_write.send(WsMessage::Text(sub_frame)).await;
                            console.success("social", "Epic Connect canlı bağlantısı kuruldu", None);
                            emit_conn(true, None);

                            if let Some(sess_id) = headers.get("session").filter(|s| !s.is_empty()).cloned() {
                                connect_session_id = Some(sess_id.clone());
                                let desired = current_launcher_status();
                                published_status = desired;
                                let http_pub = http.clone();
                                let tok_pub = token.clone();
                                let aid_pub = account_id.clone();
                                let label_pub = presence_label.lock().clone();
                                let console_pub = console.clone();
                                tokio::spawn(async move {
                                    publish_launcher_presence(&http_pub, &tok_pub, &aid_pub, &sess_id, desired, label_pub.as_deref(), &console_pub).await;
                                });
                            }

                            // Warm Epic Chat session (/summary + /conversations) immediately on connect
                            // so Epic's chat backend routes realtime NEW_MESSAGE events without needing to open Social tab
                            let app_ch = app.clone();
                            let http_ch = http.clone();
                            let tok_ch = token.clone();
                            let aid_ch = account_id.clone();
                            let seen_ch = seen_msg_ids.clone();
                            let seeded_ch = chat_seeded_once.clone();
                            tokio::spawn(async move {
                                hydrate_chat_and_check_new_dms(
                                    &app_ch,
                                    &http_ch,
                                    &tok_ch,
                                    &aid_ch,
                                    &seen_ch,
                                    &seeded_ch,
                                )
                                .await;
                            });

                            // Hydrate full live friend presence snapshot immediately on connect
                            let http_bg = http.clone();
                            let mut tok_bg = token.clone();
                            let mut acc_bg = account.clone();
                            let presences_bg = presences.clone();
                            let app_bg = app.clone();
                            let console_bg = console.clone();
                            tokio::spawn(async move {
                                if let Ok(snapshot) = fetch_friends_presences_with_token(&http_bg, &mut tok_bg, &mut acc_bg, None, Some(&console_bg)).await {
                                    if !snapshot.is_empty() {
                                        {
                                            let mut g = presences_bg.lock();
                                            g.clear();
                                            for p in &snapshot {
                                                g.insert(p.account_id.clone(), p.clone());
                                            }
                                        }
                                        let _ = app_bg.emit("social:presence-snapshot", snapshot);
                                    }
                                }
                            });
                        }
                        "MESSAGE" => {
                            let Ok(env) = serde_json::from_str::<Value>(&body) else { continue };
                            let ev_type = env.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            let payload = env.get("payload").unwrap_or(&Value::Null);

                            match ev_type {
                                "core.connect.v1.connected" => {
                                    if connect_session_id.is_none() {
                                        if let Some(cid) = env
                                            .get("connectionId")
                                            .or_else(|| payload.get("connectionId"))
                                            .and_then(|v| v.as_str())
                                            .filter(|s| !s.is_empty())
                                            .map(|s| s.to_string())
                                        {
                                            connect_session_id = Some(cid.clone());
                                            let desired = current_launcher_status();
                                            published_status = desired;
                                            let http_pub = http.clone();
                                            let tok_pub = token.clone();
                                            let aid_pub = account_id.clone();
                                            let label_pub = presence_label.lock().clone();
                                            let console_pub = console.clone();
                                            tokio::spawn(async move {
                                                publish_launcher_presence(&http_pub, &tok_pub, &aid_pub, &cid, desired, label_pub.as_deref(), &console_pub).await;
                                            });
                                        }
                                    }
                                }
                                "social.chat.v1.NEW_MESSAGE" => {
                                    let conv_id = payload
                                        .get("conversation")
                                        .and_then(|c| c.get("conversationId"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    let msg_val = payload.get("message").unwrap_or(payload);
                                    if !conv_id.is_empty() {
                                        if let Some(m) = parse_message_value(conv_id, msg_val) {
                                            if !m.is_system {
                                                let newly_seen = if m.msg_id.is_empty() {
                                                    true
                                                } else {
                                                    seen_msg_ids.lock().insert(m.msg_id.clone())
                                                };
                                                if newly_seen {
                                                    dispatch_incoming_dm_notification(
                                                        &app,
                                                        &http,
                                                        &token,
                                                        &account_id,
                                                        &m,
                                                    );
                                                }
                                                let _ = app.emit("social:new-message", m);
                                            }
                                        }
                                    }
                                }
                                "social.chat.v1.MESSAGE_READ" => {
                                    let ev = SocialReadEvent {
                                        account_id: account_id.clone(),
                                        conversation_id: payload
                                            .get("conversationId")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string(),
                                        last_read_message_id: payload
                                            .get("lastReadMessageId")
                                            .and_then(|v| v.as_str())
                                            .map(|s| s.to_string()),
                                        total_unread_messages: payload
                                            .get("totalUnreadMessages")
                                            .and_then(|v| v.as_u64()),
                                    };
                                    #[cfg(windows)]
                                    {
                                        use tauri::Manager;
                                        let st = app.state::<crate::commands::AppState>();
                                        if !ev.conversation_id.is_empty() {
                                            crate::windows_notify::dismiss_dm_toast(&ev.conversation_id);
                                        }
                                        let all_clear = if ev.total_unread_messages == Some(0) {
                                            st.social_chat.clear_all_unread_dms();
                                            true
                                        } else {
                                            st.social_chat.mark_dm_read(&ev.conversation_id)
                                        };
                                        if all_clear {
                                            crate::windows_notify::set_taskbar_flash(&app, false);
                                        }
                                    }
                                    let _ = app.emit("social:message-read", ev);
                                }
                                "social.chat.v1.CONVERSATION_CREATED"
                                | "social.chat.v1.NEW_INVITE"
                                | "social.chat.v1.TITLE_CHANGE" => {
                                    let _ = app.emit("social:conversation-updated", payload.clone());
                                }
                                "presence.v1.UPDATE" => {
                                    if let Some(pr) = parse_presence_update(payload) {
                                        presences.lock().insert(pr.account_id.clone(), pr.clone());
                                        let _ = app.emit("social:presence", pr);
                                    }
                                }
                                _ => {}
                            }
                        }
                        "ERROR" => {
                            console.push("error", "social", "Epic Connect STOMP ERROR", Some(body.clone()));
                            emit_conn(false, Some(body));
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        if stopped || !is_current() {
            emit_conn(false, None);
            break;
        }
        emit_conn(false, None);
        let wait = Duration::from_secs((2u64.saturating_pow(attempt.min(5))).min(30));
        attempt = attempt.saturating_add(1);
        tokio::select! {
            _ = &mut stop_rx => break,
            _ = tokio::time::sleep(wait) => {}
        }
    }

    let mut guard = active_conn.lock();
    if guard.as_ref().is_some_and(|c| c.gen == my_gen) {
        *guard = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_chat_body_with_trailing_nul_and_seconds_timestamp() {
        let json_with_nul =
            "{\"mid\":\"AC70\",\"sid\":\"336d\",\"rid\":\"7hBI\",\"msg\":\"let me in handsome\",\"tst\":1796288176,\"seq\":0,\"rec\":false,\"mts\":[],\"cty\":\"Persistent\"}\0";
        let b64 = BASE64.encode(json_with_nul.as_bytes());
        let (msg, tst, sid) = decode_chat_message_body(&b64);
        assert_eq!(msg, "let me in handsome");
        assert_eq!(tst, Some(1796288176000));
        assert_eq!(sid.as_deref(), Some("336d"));
    }

    #[test]
    fn decodes_plain_text_bot_message() {
        let plain = "The bot is currently busy in another party!";
        let b64 = BASE64.encode(plain.as_bytes());
        let (msg, tst, _) = decode_chat_message_body(&b64);
        assert_eq!(msg, plain);
        assert_eq!(tst, None);
    }
}
