//! Native Rust EOS Connect v2 STOMP Custom Fortnite In-Game Status Manager.
//!
//! Uses Epic's official EOS Connect v2 WebSocket (`wss://connect.epicgames.dev/v2`) +
//! EOS Presence PATCH/DELETE REST API without opening XMPP or fake lobbies/parties.
//! Supports multiple accounts simultaneously, live text updates without reconnecting,
//! automatic reconnection on token expiry, and smart auto-pause/resume when the user
//! launches or exits the real Fortnite client on that account.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as WsMessage;

use crate::epic::auth::ensure_eg1_token;
use crate::epic::{
    ACCOUNT_SERVICE_HOST, FORTNITE_DEPLOYMENT_ID, LAUNCHER_SERVICE_HOST,
};
use crate::error::{LauncherError, Result};
use crate::storage::StoredAccount;

/// Fortnite PC Game Client basic auth (required for EOS `epic_id` token exchange).
const FORTNITE_PC_CLIENT_BASIC_AUTH: &str =
    "ZWM2ODRiOGM2ODdmNDc5ZmFkZWEzY2IyYWQ4M2Y1YzY6ZTFmMzFjMjExZjI4NDEzMTg2MjYyZDM3YTEzZmM4NGQ=";
const EOS_CONNECT_WS_URL: &str = "wss://connect.epicgames.dev/v2";
const DEFAULT_BUILD_VERSION: &str = "++Fortnite+Release-44.10-CL-61568780";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FortnitePresenceEntry {
    pub account_id: String,
    pub display_name: String,
    pub status_text: String,
    /// `"online"` or `"away"`
    pub availability: String,
    /// `"WIN"` | `"PS5"` | `"PSN"` | `"XSX"` | `"XBL"` | `"SWT"` | `"AND"` | `"IOS"` | `"MAC"`
    #[serde(default = "default_platform")]
    pub platform: String,
    /// `"connecting"` | `"active"` | `"paused_for_game"` | `"reconnecting"` | `"error"`
    pub state: String,
    pub auto_pause_on_game: bool,
    pub started_at: String,
    pub last_error: Option<String>,
}

fn default_platform() -> String {
    "WIN".to_string()
}

fn resolve_eos_platform_props(raw: &str) -> (&'static str, &'static str, &'static str) {
    match raw.trim().to_ascii_uppercase().as_str() {
        "PS5" => ("PS5", "PSN", "1000"),
        "PSN" | "PS4" => ("PSN", "PSN", "1000"),
        "XSX" | "XBOXSERIES" => ("XSX", "XBL", "3000"),
        "XBL" | "XBOX" => ("XBL", "XBL", "3000"),
        "SWT" | "SWITCH" | "NINTENDO" => ("SWT", "NINTENDO", "2000"),
        "AND" | "ANDROID" => ("AND", "EGS", "100"),
        "IOS" | "IPHONE" => ("IOS", "EGS", "100"),
        "MAC" | "MACOS" => ("MAC", "EGS", "100"),
        _ => ("WIN", "EGS", "100"),
    }
}

enum PresenceCmd {
    Update {
        status_text: String,
        availability: String,
        platform: String,
    },
    Stop,
}

struct PresenceSession {
    info: FortnitePresenceEntry,
    account: StoredAccount,
    cmd_tx: Option<mpsc::UnboundedSender<PresenceCmd>>,
}

pub struct FortnitePresenceManager {
    sessions: Arc<Mutex<HashMap<String, PresenceSession>>>,
}

impl Default for FortnitePresenceManager {
    fn default() -> Self {
        Self::new()
    }
}

impl FortnitePresenceManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn list_statuses(&self) -> Vec<FortnitePresenceEntry> {
        let guard = self.sessions.lock();
        let mut out: Vec<FortnitePresenceEntry> = guard.values().map(|s| s.info.clone()).collect();
        out.sort_by(|a, b| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()));
        out
    }

    /// Starts or live-updates custom Fortnite in-game status for an account.
    /// If the STOMP connection is already active for this account, updates status via instant PATCH
    /// without dropping the WebSocket.
    pub async fn start_or_update(
        &self,
        http: reqwest::Client,
        account: StoredAccount,
        status_text: String,
        availability: String,
        platform: String,
        auto_pause_on_game: bool,
    ) -> Result<FortnitePresenceEntry> {
        let clean_text = status_text.trim().to_string();
        if clean_text.is_empty() {
            return Err(LauncherError::Auth(
                "Lütfen görüntülenecek bir durum metni yazın.".into(),
            ));
        }
        let clean_avail = if availability.eq_ignore_ascii_case("away") {
            "away".to_string()
        } else {
            "online".to_string()
        };
        let (norm_plat, _, _) = resolve_eos_platform_props(&platform);
        let clean_plat = norm_plat.to_string();

        let acc_id = account.account_id.clone();

        // Fast path: if already active, push live PATCH update over channel without reconnecting
        {
            let mut guard = self.sessions.lock();
            if let Some(existing) = guard.get_mut(&acc_id) {
                if existing.info.state == "active" {
                    if let Some(ref tx) = existing.cmd_tx {
                        if tx
                            .send(PresenceCmd::Update {
                                status_text: clean_text.clone(),
                                availability: clean_avail.clone(),
                                platform: clean_plat.clone(),
                            })
                            .is_ok()
                        {
                            existing.info.status_text = clean_text;
                            existing.info.availability = clean_avail;
                            existing.info.platform = clean_plat;
                            existing.info.auto_pause_on_game = auto_pause_on_game;
                            existing.info.last_error = None;
                            return Ok(existing.info.clone());
                        }
                    }
                }
                // Tear down any stale / paused / errored handle before fresh connect
                if let Some(tx) = existing.cmd_tx.take() {
                    let _ = tx.send(PresenceCmd::Stop);
                }
            }
        }

        let entry = FortnitePresenceEntry {
            account_id: acc_id.clone(),
            display_name: account.display_name.clone(),
            status_text: clean_text.clone(),
            availability: clean_avail.clone(),
            platform: clean_plat.clone(),
            state: "connecting".to_string(),
            auto_pause_on_game,
            started_at: Utc::now().to_rfc3339(),
            last_error: None,
        };

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (ready_tx, ready_rx) = oneshot::channel::<std::result::Result<(), String>>();

        {
            let mut guard = self.sessions.lock();
            guard.insert(
                acc_id.clone(),
                PresenceSession {
                    info: entry.clone(),
                    account: account.clone(),
                    cmd_tx: Some(cmd_tx),
                },
            );
        }

        let sessions_ref = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            run_presence_worker(
                http,
                sessions_ref,
                account,
                clean_text,
                clean_avail,
                clean_plat,
                cmd_rx,
                Some(ready_tx),
            )
            .await;
        });

        match tokio::time::timeout(Duration::from_secs(16), ready_rx).await {
            Ok(Ok(Ok(()))) => {
                let guard = self.sessions.lock();
                if let Some(s) = guard.get(&acc_id) {
                    Ok(s.info.clone())
                } else {
                    Ok(entry)
                }
            }
            Ok(Ok(Err(err_msg))) => {
                self.stop(&acc_id);
                Err(LauncherError::EpicApi {
                    status: 500,
                    message: format!("Fortnite özel durumu ayarlanamadı: {err_msg}"),
                })
            }
            Ok(Err(_)) | Err(_) => {
                self.stop(&acc_id);
                Err(LauncherError::EpicApi {
                    status: 504,
                    message: "EOS STOMP bağlantısı zaman aşımına uğradı.".into(),
                })
            }
        }
    }

    pub fn stop(&self, account_id: &str) {
        let mut guard = self.sessions.lock();
        if let Some(mut session) = guard.remove(account_id) {
            if let Some(tx) = session.cmd_tx.take() {
                let _ = tx.send(PresenceCmd::Stop);
            }
        }
    }

    pub fn stop_all(&self) {
        let mut guard = self.sessions.lock();
        for (_, mut session) in guard.drain() {
            if let Some(tx) = session.cmd_tx.take() {
                let _ = tx.send(PresenceCmd::Stop);
            }
        }
    }

    /// Automatically pauses custom presence when the real Fortnite client launches on this account
    /// so the real game session owns EOS presence without conflict.
    pub fn pause_for_game_launch(&self, account_id: &str) {
        let mut guard = self.sessions.lock();
        if let Some(session) = guard.get_mut(account_id) {
            if !session.info.auto_pause_on_game {
                return;
            }
            if session.info.state == "active"
                || session.info.state == "connecting"
                || session.info.state == "reconnecting"
            {
                if let Some(tx) = session.cmd_tx.take() {
                    let _ = tx.send(PresenceCmd::Stop);
                }
                session.info.state = "paused_for_game".to_string();
                session.info.last_error = None;
            }
        }
    }

    /// Automatically resumes custom presence once the Fortnite client exits on this account.
    pub fn resume_after_game_exit(&self, http: reqwest::Client, account_id: &str) {
        let resume_args = {
            let mut guard = self.sessions.lock();
            if let Some(session) = guard.get_mut(account_id) {
                if session.info.state != "paused_for_game" {
                    return;
                }
                let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
                session.cmd_tx = Some(cmd_tx);
                session.info.state = "connecting".to_string();
                session.info.started_at = Utc::now().to_rfc3339();
                session.info.last_error = None;
                Some((
                    session.account.clone(),
                    session.info.status_text.clone(),
                    session.info.availability.clone(),
                    session.info.platform.clone(),
                    cmd_rx,
                ))
            } else {
                None
            }
        };

        if let Some((account, status_text, availability, platform, cmd_rx)) = resume_args {
            let sessions_ref = Arc::clone(&self.sessions);
            tokio::spawn(async move {
                run_presence_worker(
                    http,
                    sessions_ref,
                    account,
                    status_text,
                    availability,
                    platform,
                    cmd_rx,
                    None,
                )
                .await;
            });
        }
    }
}

async fn fetch_live_build_version(http: &reqwest::Client, eg1_token: &str) -> String {
    let url = format!(
        "{LAUNCHER_SERVICE_HOST}/launcher/api/public/assets/Windows/5cb97847cee34581afdbc445400e2f77/FortniteContentBuilds?label=Live"
    );
    if let Ok(resp) = http
        .get(&url)
        .header("Authorization", format!("Bearer {eg1_token}"))
        .timeout(Duration::from_secs(6))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(bv) = val.get("buildVersion").and_then(|v| v.as_str()) {
                    if let Some((prefix, _)) = bv.rsplit_once('-') {
                        if !prefix.is_empty() {
                            return prefix.to_string();
                        }
                    }
                }
            }
        }
    }
    DEFAULT_BUILD_VERSION.to_string()
}

/// Performs the exact 3-step Epic OAuth -> Fortnite PC Client -> EOS `epic_id` token flow.
async fn acquire_eos_eas_token(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> std::result::Result<(String, String), String> {
    let eg1 = ensure_eg1_token(http, account, true)
        .await
        .map_err(|e| format!("EG1 token alınamadı: {e}"))?;

    let build_version = fetch_live_build_version(http, &eg1).await;

    // Exchange 1: iOS eg1 -> Fortnite PC Client eg1
    let ex1_resp = http
        .get(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/exchange"))
        .header("Authorization", format!("Bearer {eg1}"))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Exchange 1 isteği başarısız: {e}"))?;
    if !ex1_resp.status().is_success() {
        return Err(format!("Exchange 1 alınamadı ({})", ex1_resp.status()));
    }
    let ex1_json: Value = ex1_resp
        .json()
        .await
        .map_err(|e| format!("Exchange 1 JSON hatası: {e}"))?;
    let ex1 = ex1_json
        .get("code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Exchange 1 kodu boş".to_string())?;

    let pc_resp = http
        .post(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token"))
        .header(
            "Authorization",
            format!("Basic {FORTNITE_PC_CLIENT_BASIC_AUTH}"),
        )
        .form(&[
            ("grant_type", "exchange_code"),
            ("exchange_code", ex1),
            ("token_type", "eg1"),
        ])
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("PC token isteği başarısız: {e}"))?;
    if !pc_resp.status().is_success() {
        return Err(format!("PC token alınamadı ({})", pc_resp.status()));
    }
    let pc_json: Value = pc_resp
        .json()
        .await
        .map_err(|e| format!("PC token JSON hatası: {e}"))?;
    let pc_token = pc_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "PC access_token boş".to_string())?;

    // Exchange 2: PC Client eg1 -> EOS epic_id token
    let ex2_resp = http
        .get(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/exchange"))
        .header("Authorization", format!("Bearer {pc_token}"))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Exchange 2 isteği başarısız: {e}"))?;
    if !ex2_resp.status().is_success() {
        return Err(format!("Exchange 2 alınamadı ({})", ex2_resp.status()));
    }
    let ex2_json: Value = ex2_resp
        .json()
        .await
        .map_err(|e| format!("Exchange 2 JSON hatası: {e}"))?;
    let ex2 = ex2_json
        .get("code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Exchange 2 kodu boş".to_string())?;

    let eas_resp = http
        .post("https://api.epicgames.dev/epic/oauth/v2/token")
        .header(
            "Authorization",
            format!("Basic {FORTNITE_PC_CLIENT_BASIC_AUTH}"),
        )
        .form(&[
            ("grant_type", "exchange_code"),
            ("exchange_code", ex2),
            ("token_type", "epic_id"),
            ("deployment_id", FORTNITE_DEPLOYMENT_ID),
        ])
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("EAS token isteği başarısız: {e}"))?;
    if !eas_resp.status().is_success() {
        return Err(format!("EAS epic_id token alınamadı ({})", eas_resp.status()));
    }
    let eas_json: Value = eas_resp
        .json()
        .await
        .map_err(|e| format!("EAS token JSON hatası: {e}"))?;
    let eas_token = eas_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "EAS access_token boş".to_string())?
        .to_string();

    Ok((eas_token, build_version))
}

async fn send_presence_patch(
    http: &reqwest::Client,
    eas_token: &str,
    account_id: &str,
    build_version: &str,
    pub_conn: &str,
    priv_conn: Option<&str>,
    status_text: &str,
    availability: &str,
    platform: &str,
) -> std::result::Result<(), String> {
    let (eos_platform, eos_integrated, eos_online_type) = resolve_eos_platform_props(platform);
    let basic_info = format!(
        "m{}",
        json!({ "homeBaseRating": 0 })
    );
    let gameplay_stats = format!(
        "m{}",
        json!({
            "state": "",
            "playlist": "None",
            "numKills": 0,
            "bFellToDeath": false
        })
    );
    let social_status = format!("m{}", json!({ "attendingSocialEventIds": [] }));
    let join_info = format!("m{}", json!({ "bIsPrivate": true }));

    let payload = json!({
        "status": availability,
        "activity": { "value": status_text },
        "props": {
            "EOS_Platform": eos_platform,
            "EOS_IntegratedPlatform": eos_integrated,
            "EOS_OnlinePlatformType": eos_online_type,
            "EOS_ProductVersion": build_version,
            "EOS_ProductName": "Fortnite",
            "EOS_Session": "{\"version\":3}",
            "EOS_Lobby": "{\"version\":3}",
            "FortBasicInfo": basic_info,
            "FortLFG": "i0",
            "FortPartySize": "i1",
            "FortSubGame": "i1",
            "IslandCode": "s",
            "IsInZone": "bfalse",
            "FortGameplayStats": gameplay_stats,
            "SocialStatus": social_status,
            "InUnjoinableMatch": "bfalse",
            "party.joininfodata.286331153": join_info,
        },
        "conn": { "props": {} }
    });

    let pub_enc: String = url::form_urlencoded::byte_serialize(pub_conn.as_bytes()).collect();
    let url = format!(
        "https://api.epicgames.dev/epic/presence/v1/{FORTNITE_DEPLOYMENT_ID}/{account_id}/presence/{pub_enc}"
    );
    let resp = http
        .patch(&url)
        .header("Authorization", format!("Bearer {eas_token}"))
        .header("User-Agent", format!("Fortnite/{build_version} Windows/10.0"))
        .json(&payload)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Presence PATCH ağ hatası: {e}"))?;

    if !resp.status().is_success() {
        let st = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Presence PATCH hatası ({st}): {body}"));
    }

    if let Some(pconn) = priv_conn {
        let priv_enc: String = url::form_urlencoded::byte_serialize(pconn.as_bytes()).collect();
        let priv_url = format!(
            "https://api.epicgames.dev/epic/presence/internal/v1/_/{account_id}/presence/{priv_enc}"
        );
        let _ = http
            .patch(&priv_url)
            .header("Authorization", format!("Bearer {eas_token}"))
            .header("User-Agent", format!("Fortnite/{build_version} Windows/10.0"))
            .json(&json!({
                "status": availability,
                "activity": {},
                "conn": { "props": {} }
            }))
            .timeout(Duration::from_secs(8))
            .send()
            .await;
    }

    Ok(())
}

async fn send_presence_delete(
    http: &reqwest::Client,
    eas_token: &str,
    account_id: &str,
    pub_conn: Option<&str>,
    priv_conn: Option<&str>,
) {
    if let Some(p) = pub_conn {
        let enc: String = url::form_urlencoded::byte_serialize(p.as_bytes()).collect();
        let url = format!(
            "https://api.epicgames.dev/epic/presence/v1/{FORTNITE_DEPLOYMENT_ID}/{account_id}/presence/{enc}"
        );
        let _ = http
            .delete(&url)
            .header("Authorization", format!("Bearer {eas_token}"))
            .timeout(Duration::from_secs(5))
            .send()
            .await;
    }
    if let Some(p) = priv_conn {
        let enc: String = url::form_urlencoded::byte_serialize(p.as_bytes()).collect();
        let url = format!(
            "https://api.epicgames.dev/epic/presence/internal/v1/_/{account_id}/presence/{enc}"
        );
        let _ = http
            .delete(&url)
            .header("Authorization", format!("Bearer {eas_token}"))
            .timeout(Duration::from_secs(5))
            .send()
            .await;
    }
}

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
    let clean_body = body.trim_end_matches('\0').to_string();
    Some((command, headers, clean_body))
}

async fn run_presence_worker(
    http: reqwest::Client,
    sessions: Arc<Mutex<HashMap<String, PresenceSession>>>,
    mut account: StoredAccount,
    mut status_text: String,
    mut availability: String,
    mut platform: String,
    mut cmd_rx: mpsc::UnboundedReceiver<PresenceCmd>,
    mut ready_tx: Option<oneshot::Sender<std::result::Result<(), String>>>,
) {
    let account_id = account.account_id.clone();

    let update_state = |st: &str, err: Option<String>| {
        let mut guard = sessions.lock();
        if let Some(s) = guard.get_mut(&account_id) {
            if s.info.state != "paused_for_game" {
                s.info.state = st.to_string();
                s.info.last_error = err;
            }
        }
    };

    loop {
        // 1. Authenticate EOS EAS token
        let (eas_token, build_version) = match acquire_eos_eas_token(&http, &mut account).await {
            Ok(pair) => pair,
            Err(e) => {
                update_state("error", Some(e.clone()));
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(Err(e));
                    return;
                }
                tokio::select! {
                    cmd = cmd_rx.recv() => {
                        match cmd {
                            Some(PresenceCmd::Stop) | None => return,
                            Some(PresenceCmd::Update { status_text: st, availability: av, platform: pl }) => {
                                status_text = st;
                                availability = av;
                                platform = pl;
                            }
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {}
                }
                continue;
            }
        };

        // 2. Connect EOS Connect v2 WebSocket with STOMP headers
        let ws_req_res = (|| -> std::result::Result<_, String> {
            let mut req = EOS_CONNECT_WS_URL
                .into_client_request()
                .map_err(|e| format!("WS request hatası: {e}"))?;
            req.headers_mut().insert(
                "Authorization",
                HeaderValue::from_str(&format!("Bearer {eas_token}"))
                    .map_err(|e| format!("Auth header hatası: {e}"))?,
            );
            req.headers_mut().insert(
                "Epic-Connect-Protocol",
                HeaderValue::from_static("stomp"),
            );
            req.headers_mut().insert(
                "Epic-Connect-Device-Id",
                HeaderValue::from_static(" "),
            );
            req.headers_mut().insert(
                "User-Agent",
                HeaderValue::from_str(&format!("Fortnite/{build_version} Windows/10.0"))
                    .map_err(|e| format!("UA header hatası: {e}"))?,
            );
            Ok(req)
        })();

        let ws_req = match ws_req_res {
            Ok(r) => r,
            Err(e) => {
                update_state("error", Some(e.clone()));
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(Err(e));
                }
                return;
            }
        };

        let (ws_stream, _) = match tokio_tungstenite::connect_async(ws_req).await {
            Ok(pair) => pair,
            Err(e) => {
                let err_str = format!("WebSocket bağlantısı kurulamadı: {e}");
                update_state("reconnecting", Some(err_str.clone()));
                if let Some(tx) = ready_tx.take() {
                    let _ = tx.send(Err(err_str));
                    return;
                }
                tokio::select! {
                    cmd = cmd_rx.recv() => {
                        match cmd {
                            Some(PresenceCmd::Stop) | None => return,
                            Some(PresenceCmd::Update { status_text: st, availability: av, platform: pl }) => {
                                status_text = st;
                                availability = av;
                                platform = pl;
                            }
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(6)) => {}
                }
                continue;
            }
        };

        let (mut ws_write, mut ws_read) = ws_stream.split();
        let connect_frame = format!(
            "CONNECT\naccept-version:1.0,1.1,1.2\nheart-beat:30000,0\nauthorization:Bearer {eas_token}\n\n\0"
        );
        if let Err(e) = ws_write.send(WsMessage::Text(connect_frame)).await {
            let err_str = format!("STOMP CONNECT gönderilemedi: {e}");
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Err(err_str));
                return;
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        }

        let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let pub_sub = format!("sub-eas-{suffix}");
        let priv_sub = format!("sub-eas-private-{suffix}");
        let mut receipts: HashSet<String> = HashSet::new();
        let mut pub_conn: Option<String> = None;
        let mut priv_conn: Option<String> = None;
        let mut patched = false;
        let mut heartbeat_secs: u64 = 30;
        let mut heartbeat = tokio::time::interval(Duration::from_secs(heartbeat_secs));
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut should_stop = false;

        loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    if ws_write.send(WsMessage::Text("\n".to_string())).await.is_err() {
                        break;
                    }
                }
                cmd = cmd_rx.recv() => {
                    match cmd {
                        Some(PresenceCmd::Stop) | None => {
                            should_stop = true;
                            break;
                        }
                        Some(PresenceCmd::Update { status_text: st, availability: av, platform: pl }) => {
                            status_text = st;
                            availability = av;
                            platform = pl;
                            if let Some(ref pconn) = pub_conn {
                                if let Err(e) = send_presence_patch(
                                    &http,
                                    &eas_token,
                                    &account_id,
                                    &build_version,
                                    pconn,
                                    priv_conn.as_deref(),
                                    &status_text,
                                    &availability,
                                    &platform,
                                ).await {
                                    update_state("error", Some(e));
                                } else {
                                    update_state("active", None);
                                }
                            }
                        }
                    }
                }
                msg_opt = ws_read.next() => {
                    let Some(msg_res) = msg_opt else {
                        break;
                    };
                    let Ok(msg) = msg_res else {
                        break;
                    };
                    let raw = match msg {
                        WsMessage::Text(t) => t,
                        WsMessage::Binary(b) => String::from_utf8_lossy(&b).to_string(),
                        WsMessage::Ping(p) => {
                            let _ = ws_write.send(WsMessage::Pong(p)).await;
                            continue;
                        }
                        WsMessage::Close(_) => break,
                        _ => continue,
                    };

                    let Some((mtype, headers, body)) = parse_stomp_frame(&raw) else {
                        continue;
                    };
                    let data: Value = if body.trim().is_empty() {
                        Value::Null
                    } else {
                        serde_json::from_str(&body).unwrap_or(Value::Null)
                    };

                    match mtype.as_str() {
                        "CONNECTED" => {
                            if let Some(hb) = headers.get("heart-beat") {
                                if let Some((_, srv_ms)) = hb.split_once(',') {
                                    if let Ok(ms) = srv_ms.trim().parse::<u64>() {
                                        let secs = (ms / 1000).clamp(10, 60);
                                        if secs != heartbeat_secs {
                                            heartbeat_secs = secs;
                                            heartbeat = tokio::time::interval(Duration::from_secs(heartbeat_secs));
                                            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                                        }
                                    }
                                }
                            }
                            let sess = headers.get("session").map(|s| s.as_str()).unwrap_or("");
                            let dest = format!("deploymentId/{FORTNITE_DEPLOYMENT_ID}/epicAccountId/{account_id}");
                            let f1 = format!(
                                "SUBSCRIBE\nid:{pub_sub}\ndestination:{dest}\nreceipt:sub-0-{sess}\nauthorization:Bearer {eas_token}\nec-coord-accept-language:en\n\n\0"
                            );
                            let f2 = format!(
                                "SUBSCRIBE\nid:{priv_sub}\ndestination:{dest}\nec-coord-temporary-subscription:parties-internal\nreceipt:sub-1-{sess}\nauthorization:Bearer {eas_token}\nec-coord-accept-language:en\n\n\0"
                            );
                            if ws_write.send(WsMessage::Text(f1)).await.is_err()
                                || ws_write.send(WsMessage::Text(f2)).await.is_err()
                            {
                                break;
                            }
                        }
                        "RECEIPT" => {
                            if let Some(rid) = headers.get("receipt-id") {
                                receipts.insert(rid.clone());
                            }
                            if !patched && receipts.len() >= 2 {
                                if let Some(ref pconn) = pub_conn {
                                    patched = true;
                                    match send_presence_patch(
                                        &http,
                                        &eas_token,
                                        &account_id,
                                        &build_version,
                                        pconn,
                                        priv_conn.as_deref(),
                                        &status_text,
                                        &availability,
                                        &platform,
                                    ).await {
                                        Ok(()) => {
                                            update_state("active", None);
                                            if let Some(tx) = ready_tx.take() {
                                                let _ = tx.send(Ok(()));
                                            }
                                        }
                                        Err(e) => {
                                            update_state("error", Some(e.clone()));
                                            if let Some(tx) = ready_tx.take() {
                                                let _ = tx.send(Err(e));
                                            }
                                            should_stop = true;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                        "MESSAGE" => {
                            if data.get("type").and_then(|v| v.as_str()) == Some("core.connect.v1.connected") {
                                if let Some(cid) = data.get("connectionId").and_then(|v| v.as_str()) {
                                    pub_conn = Some(format!("{cid}#{pub_sub}"));
                                    priv_conn = Some(format!("{cid}#{priv_sub}"));
                                    if !patched && receipts.len() >= 2 {
                                        patched = true;
                                        match send_presence_patch(
                                            &http,
                                            &eas_token,
                                            &account_id,
                                            &build_version,
                                            pub_conn.as_deref().unwrap_or(""),
                                            priv_conn.as_deref(),
                                            &status_text,
                                            &availability,
                                            &platform,
                                        ).await {
                                            Ok(()) => {
                                                update_state("active", None);
                                                if let Some(tx) = ready_tx.take() {
                                                    let _ = tx.send(Ok(()));
                                                }
                                            }
                                            Err(e) => {
                                                update_state("error", Some(e.clone()));
                                                if let Some(tx) = ready_tx.take() {
                                                    let _ = tx.send(Err(e));
                                                }
                                                should_stop = true;
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        "ERROR" => {
                            let code = data.get("statusCode").and_then(|v| v.as_i64()).unwrap_or(0);
                            if code == 4019 {
                                // Token expired -> reconnect with fresh EAS token
                                break;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        // Cleanly DELETE presence before closing socket so friends immediately see normal offline status
        send_presence_delete(
            &http,
            &eas_token,
            &account_id,
            pub_conn.as_deref(),
            priv_conn.as_deref(),
        )
        .await;
        let _ = ws_write.close().await;

        if should_stop {
            return;
        }

        update_state("reconnecting", None);
        tokio::select! {
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(PresenceCmd::Stop) | None => return,
                    Some(PresenceCmd::Update { status_text: st, availability: av, platform: pl }) => {
                        status_text = st;
                        availability = av;
                        platform = pl;
                    }
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stomp_connected_and_message_frames_cleanly() {
        let frame = "CONNECTED\nversion:1.2\nheart-beat:0,30000\nsession:abc-123\n\n\0";
        let (cmd, headers, body) = parse_stomp_frame(frame).expect("CONNECTED frame");
        assert_eq!(cmd, "CONNECTED");
        assert_eq!(headers.get("session").map(|s| s.as_str()), Some("abc-123"));
        assert_eq!(headers.get("heart-beat").map(|s| s.as_str()), Some("0,30000"));
        assert!(body.is_empty());

        let msg_frame = "MESSAGE\ndestination:/user\n\n{\"type\":\"core.connect.v1.connected\",\"connectionId\":\"conn-99\"}\0";
        let (cmd2, _, body2) = parse_stomp_frame(msg_frame).expect("MESSAGE frame");
        assert_eq!(cmd2, "MESSAGE");
        let parsed: Value = serde_json::from_str(&body2).unwrap();
        assert_eq!(parsed["connectionId"], "conn-99");
    }

    #[test]
    fn maps_eos_platform_codes_to_official_presence_props() {
        assert_eq!(resolve_eos_platform_props("WIN"), ("WIN", "EGS", "100"));
        assert_eq!(resolve_eos_platform_props("PS5"), ("PS5", "PSN", "1000"));
        assert_eq!(resolve_eos_platform_props("PSN"), ("PSN", "PSN", "1000"));
        assert_eq!(resolve_eos_platform_props("XSX"), ("XSX", "XBL", "3000"));
        assert_eq!(resolve_eos_platform_props("SWT"), ("SWT", "NINTENDO", "2000"));
        assert_eq!(resolve_eos_platform_props("IOS"), ("IOS", "EGS", "100"));
        assert_eq!(resolve_eos_platform_props("AND"), ("AND", "EGS", "100"));
    }
}
