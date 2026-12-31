use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use chrono::{DateTime, Utc};
use flate2::write::GzEncoder;
use flate2::Compression;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::twitch::{
    effective_client_id, helix_client_id, ANDROID_CLIENT_ID, ANDROID_UA, CHROME_UA,
    DEVICE_CLIENT_ID, DROP_CHANNEL_PROGRESS_HASH, DROP_TAG_ID, GQL_URL, HELIX_BASE_URL,
    PQ_AVAILABLE_DROPS, PQ_CAMPAIGN_DETAILS, PQ_CHANNEL_SHELL, PQ_CLAIM_DROP,
    PQ_CORE_ACTIONS_CURRENT_USER, PQ_DROP_CURRENT_SESSION, PQ_INVENTORY, PQ_PLAYBACK_ACCESS_TOKEN,
    PQ_STREAM_INFO, PQ_VIEWER_DROPS_DASHBOARD, TRACK_UA, TWITCH_TRACK_BACKUP, TWITCH_TRACK_TROWEL,
    TWITCH_TRACK_URL, WEB_CLIENT_ID,
};

#[derive(Debug, Clone)]
pub struct TwitchAuthContext {
    pub user_id: String,
    pub login: String,
    pub token: String,
    pub client_id: String,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchDropRewardInfo {
    pub drop_id: String,
    pub name: String,
    pub benefit_name: String,
    pub image_url: Option<String>,
    pub required_minutes: u32,
    pub current_minutes: u32,
    pub percent: u8,
    pub is_claimed: bool,
    pub drop_instance_id: Option<String>,
    pub requires_subscription: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchCampaignInfo {
    pub id: String,
    pub name: String,
    pub status: String,
    pub game_id: String,
    pub game_name: String,
    pub box_art_url: Option<String>,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub allowed_channels: Vec<String>,
    pub requires_subscription: bool,
    pub watchable_drop_count: usize,
    pub claimed_drop_count: usize,
    pub rewards: Vec<TwitchDropRewardInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchGameCampaignGroup {
    pub game_name: String,
    pub game_id: String,
    pub box_art_url: Option<String>,
    pub end_at: Option<String>,
    pub total_watchable_drops: usize,
    pub claimed_watchable_drops: usize,
    pub has_in_progress: bool,
    pub all_subscription_only: bool,
    pub campaigns: Vec<TwitchCampaignInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchInventoryOverview {
    pub in_progress_campaigns: Vec<TwitchCampaignInfo>,
    pub awarded_drops: Vec<AwardedGameEventDrop>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AwardedGameEventDrop {
    pub id: String,
    pub name: String,
    pub game_name: Option<String>,
    pub image_url: Option<String>,
    pub last_awarded_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StreamInfo {
    pub channel_id: String,
    pub broadcast_id: String,
    pub game_name: String,
    pub game_id: String,
}

#[derive(Debug, Clone)]
pub struct SessionDropProgress {
    pub current_minutes: u32,
    pub required_minutes: u32,
    pub drop_id: String,
    pub game_name: String,
}

#[derive(Debug, Clone)]
pub struct GameDropStatus {
    pub in_inventory: bool,
    pub has_unclaimed_watchable: bool,
    pub has_in_progress: bool,
    pub has_active_campaign: bool,
    pub all_watchable_done: bool,
    pub no_campaign: bool,
    pub total_watchable_drops: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimResult {
    Claimed,
    AlreadyClaimed,
    Failed,
}

#[derive(Debug, Default)]
pub struct HlsWatchState {
    pub stream_url: Option<String>,
    watched_set: HashSet<String>,
    watched_order: VecDeque<String>,
}

impl HlsWatchState {
    pub fn reset(&mut self) {
        self.stream_url = None;
        self.watched_set.clear();
        self.watched_order.clear();
    }

    pub fn record_segment(&mut self, url: String) {
        if self.watched_set.insert(url.clone()) {
            self.watched_order.push_back(url);
            while self.watched_order.len() > 256 {
                if let Some(old) = self.watched_order.pop_front() {
                    self.watched_set.remove(&old);
                }
            }
        }
    }

    pub fn has_watched(&self, url: &str) -> bool {
        self.watched_set.contains(url)
    }
}

pub fn normalize_name(name: &str) -> String {
    name.replace(['\u{2019}', '\u{2018}', '`'], "'")
        .trim()
        .to_uppercase()
}

pub fn name_matches(target: &str, candidate: &str) -> bool {
    if target.trim().is_empty() || candidate.trim().is_empty() {
        return false;
    }
    let t = normalize_name(target);
    let c = normalize_name(candidate);
    c.contains(&t) || t.contains(&c)
}

pub fn format_box_art_url(raw: Option<&str>) -> Option<String> {
    let url = raw?.trim();
    if url.is_empty() {
        return None;
    }
    let formatted = url
        .replace("{width}", "285")
        .replace("{height}", "380")
        .replace("-52x72.", "-285x380.")
        .replace("-144x192.", "-285x380.");
    Some(formatted)
}

pub fn is_watchable_drop_json(drop: &Value) -> bool {
    drop.get("requiredSubs")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        == 0
}

pub fn make_gql_headers(
    ctx: &TwitchAuthContext,
    override_client_id: Option<&str>,
    referer: Option<&str>,
) -> HeaderMap {
    let cid = effective_client_id(&ctx.client_id, override_client_id);
    let is_web_client = cid == WEB_CLIENT_ID;
    let ua = if cid == ANDROID_CLIENT_ID {
        ANDROID_UA
    } else {
        CHROME_UA
    };
    let mut headers = HeaderMap::new();
    let mut pairs: Vec<(&str, &str)> = vec![
        ("client-id", &cid),
        ("content-type", "application/json"),
        ("user-agent", ua),
        ("accept", "*/*"),
        ("accept-language", "tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7"),
        ("x-device-id", &ctx.device_id),
    ];
    // Only attach web Origin/Referer for web client contexts (or explicit referer);
    // sending www.twitch.tv Origin/Referer on Smart TV / Device Client-ID triggers
    // Twitch's web Client-Integrity WAF on VPN / WARP / CG-NAT IPs.
    if is_web_client || referer.is_some() {
        pairs.push(("origin", "https://www.twitch.tv"));
        pairs.push(("referer", referer.unwrap_or("https://www.twitch.tv/")));
    }
    for (k, v) in pairs {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, val);
        }
    }
    if !ctx.token.is_empty() {
        if let Ok(val) = HeaderValue::from_str(&format!("OAuth {}", ctx.token)) {
            headers.insert(HeaderName::from_static("authorization"), val);
        }
    }
    headers
}

/// Session-sticky switch flipped to `true` only when `reqwest` returns empty/blocked GQL
/// responses while Windows built-in `curl.exe` succeeds with real campaign/GQL data.
/// Keeps zero subprocess overhead on normal connections while rescuing strict ISP/CG-NAT paths.
static PREFER_CURL_GQL: AtomicBool = AtomicBool::new(false);

pub fn is_curl_gql_fallback_active() -> bool {
    PREFER_CURL_GQL.load(Ordering::Relaxed)
}

fn resolve_curl_exe() -> &'static str {
    static CURL_PATH: OnceLock<String> = OnceLock::new();
    CURL_PATH
        .get_or_init(|| {
            #[cfg(target_os = "windows")]
            {
                let sys_curl = r"C:\Windows\System32\curl.exe";
                if std::path::Path::new(sys_curl).exists() {
                    return sys_curl.to_string();
                }
                "curl.exe".to_string()
            }
            #[cfg(not(target_os = "windows"))]
            {
                "curl".to_string()
            }
        })
        .as_str()
}

fn escape_curl_config_value(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\r' | '\n' => {}
            _ => out.push(ch),
        }
    }
    out
}

fn title_case_header_name(name: &str) -> String {
    name.split('-')
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => {
                    let mut seg = String::with_capacity(part.len());
                    seg.push(first.to_ascii_uppercase());
                    seg.push_str(chars.as_str());
                    seg
                }
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join("-")
}

fn parse_curl_stdout_status(stdout: &str) -> Option<(u16, &str)> {
    const MARKER: &str = "\n__NEXUS_HTTP__:";
    let (body, status_raw) = stdout.rsplit_once(MARKER)?;
    let code: u16 = status_raw.trim().parse().ok()?;
    Some((code, body))
}

fn is_shadow_empty_gql_item(val: &Value) -> bool {
    if val.get("errors").is_some() {
        return false;
    }
    val.get("data")
        .and_then(|d| d.as_object())
        .is_some_and(|m| m.is_empty())
}

fn is_shadow_empty_gql(val: &Value) -> bool {
    match val {
        Value::Object(_) => is_shadow_empty_gql_item(val),
        Value::Array(items) => !items.is_empty() && items.iter().all(is_shadow_empty_gql_item),
        _ => false,
    }
}

fn make_android_unauth_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (k, v) in [
        ("client-id", ANDROID_CLIENT_ID),
        ("content-type", "application/json"),
        ("user-agent", ANDROID_UA),
        ("accept", "*/*"),
    ] {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, val);
        }
    }
    headers
}

/// Sends a POST request to `https://gql.twitch.tv/gql` using Windows built-in `curl.exe -K -`.
/// Passes ALL headers (including any `Authorization` header) and JSON body via stdin so zero
/// tokens ever appear in process arguments or temporary files, with `CREATE_NO_WINDOW`.
async fn gql_curl_post_raw(
    headers: &HeaderMap,
    body_json: &str,
    timeout_secs: u64,
) -> std::result::Result<(u16, String), String> {
    use tokio::io::AsyncWriteExt;

    let mut cfg = String::with_capacity(body_json.len() + 640);
    cfg.push_str("url = \"");
    cfg.push_str(GQL_URL);
    cfg.push_str("\"\nrequest = \"POST\"\n");
    for (k, v) in headers.iter() {
        let Ok(val_str) = v.to_str() else {
            continue;
        };
        let key_tc = title_case_header_name(k.as_str());
        cfg.push_str("header = \"");
        cfg.push_str(&escape_curl_config_value(&key_tc));
        cfg.push_str(": ");
        cfg.push_str(&escape_curl_config_value(val_str));
        cfg.push_str("\"\n");
    }
    cfg.push_str("compressed\nsilent\nshow-error\n");
    cfg.push_str("connect-timeout = 12\n");
    cfg.push_str(&format!("max-time = {}\n", timeout_secs.max(5)));
    cfg.push_str("write-out = \"\\n__NEXUS_HTTP__:%{http_code}\"\n");
    cfg.push_str("data-raw = \"");
    cfg.push_str(&escape_curl_config_value(body_json));
    cfg.push_str("\"\n");

    let mut cmd = tokio::process::Command::new(resolve_curl_exe());
    cmd.arg("-K")
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("curl_spawn: {e}"))?;
    let stdin_opt = child.stdin.take();
    let cfg_bytes = cfg.into_bytes();

    let io_fut = async move {
        let write_fut = async move {
            if let Some(mut stdin) = stdin_opt {
                let _ = stdin.write_all(&cfg_bytes).await;
                let _ = stdin.shutdown().await;
            }
        };
        let (_, output_res) = tokio::join!(write_fut, child.wait_with_output());
        output_res
    };

    let output = tokio::time::timeout(Duration::from_secs(timeout_secs + 6), io_fut)
        .await
        .map_err(|_| "curl_timeout".to_string())?
        .map_err(|e| format!("curl_io: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Some((status, body)) = parse_curl_stdout_status(&stdout) {
        if status == 0 {
            let err_txt = String::from_utf8_lossy(&output.stderr);
            let snippet: String = err_txt.trim().chars().take(120).collect();
            return Err(format!("curl_net: {snippet}"));
        }
        return Ok((status, body.to_string()));
    }
    let err_txt = String::from_utf8_lossy(&output.stderr);
    let snippet: String = err_txt.trim().chars().take(120).collect();
    Err(format!(
        "curl_exit({:?}): {}",
        output.status.code(),
        snippet
    ))
}

async fn gql_curl_post_single_detailed(
    headers: &HeaderMap,
    payload: &Value,
    timeout_secs: u64,
) -> GqlPostOutcome {
    let body_json = match serde_json::to_string(payload) {
        Ok(s) => s,
        Err(e) => return GqlPostOutcome::NetworkError(format!("JSON serileştirme hatası: {e}")),
    };
    let (status, body_txt) = match gql_curl_post_raw(headers, &body_json, timeout_secs).await {
        Ok(r) => r,
        Err(e) => return GqlPostOutcome::NetworkError(e),
    };
    if !(200..300).contains(&status) {
        let detail = serde_json::from_str::<Value>(&body_txt)
            .ok()
            .and_then(|v| {
                v.get("message")
                    .or_else(|| v.get("error"))
                    .and_then(|m| m.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| body_txt.chars().take(160).collect());
        return GqlPostOutcome::HttpError { status, detail };
    }
    let val: Value = match serde_json::from_str(&body_txt) {
        Ok(v) => v,
        Err(e) => return GqlPostOutcome::NetworkError(format!("JSON çözümleme hatası: {e}")),
    };
    if let Some(arr) = val.as_array() {
        if let Some(first) = arr.first().cloned() {
            return GqlPostOutcome::Ok(first);
        }
    }
    GqlPostOutcome::Ok(val)
}

async fn gql_curl_post_batch_detailed(
    headers: &HeaderMap,
    payload: &[Value],
    timeout_secs: u64,
) -> std::result::Result<Vec<Value>, String> {
    if payload.is_empty() {
        return Ok(Vec::new());
    }
    let body_json = serde_json::to_string(payload).map_err(|e| format!("json_ser: {e}"))?;
    let (status, body_txt) = gql_curl_post_raw(headers, &body_json, timeout_secs).await?;
    if !(200..300).contains(&status) {
        let snippet: String = body_txt.chars().take(120).collect();
        return Err(format!("HTTP {status}: {snippet}"));
    }
    match serde_json::from_str::<Value>(&body_txt).map_err(|e| format!("json: {e}"))? {
        Value::Array(items) => Ok(items),
        other => Ok(vec![other]),
    }
}

#[derive(Debug, Clone)]
pub enum GqlPostOutcome {
    Ok(Value),
    HttpError { status: u16, detail: String },
    NetworkError(String),
}

async fn gql_reqwest_post_single_detailed(
    http: &reqwest::Client,
    headers: HeaderMap,
    payload: &Value,
) -> GqlPostOutcome {
    let resp = match http
        .post(GQL_URL)
        .headers(headers)
        .timeout(Duration::from_secs(15))
        .json(payload)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return GqlPostOutcome::NetworkError(e.to_string()),
    };
    let status = resp.status();
    if !status.is_success() {
        let body_txt = resp.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<Value>(&body_txt)
            .ok()
            .and_then(|v| {
                v.get("message")
                    .or_else(|| v.get("error"))
                    .and_then(|m| m.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| body_txt.chars().take(160).collect());
        return GqlPostOutcome::HttpError {
            status: status.as_u16(),
            detail,
        };
    }
    let val: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => return GqlPostOutcome::NetworkError(format!("JSON çözümleme hatası: {e}")),
    };
    if let Some(arr) = val.as_array() {
        if let Some(first) = arr.first().cloned() {
            return GqlPostOutcome::Ok(first);
        }
    }
    GqlPostOutcome::Ok(val)
}

pub async fn gql_post_detailed(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    payload: &Value,
    override_client_id: Option<&str>,
    referer: Option<&str>,
) -> GqlPostOutcome {
    let headers = make_gql_headers(ctx, override_client_id, referer);
    if PREFER_CURL_GQL.load(Ordering::Relaxed) {
        let curl_res = gql_curl_post_single_detailed(&headers, payload, 18).await;
        if !matches!(&curl_res, GqlPostOutcome::NetworkError(e) if e.starts_with("curl_spawn:")) {
            return curl_res;
        }
    }

    let req_res = gql_reqwest_post_single_detailed(http, headers.clone(), payload).await;
    let should_retry_curl = match &req_res {
        GqlPostOutcome::Ok(v) => is_shadow_empty_gql(v),
        GqlPostOutcome::HttpError { status, .. } => *status != 401,
        GqlPostOutcome::NetworkError(_) => true,
    };
    if should_retry_curl {
        let curl_res = gql_curl_post_single_detailed(&headers, payload, 18).await;
        if let GqlPostOutcome::Ok(ref cv) = curl_res {
            if !is_shadow_empty_gql(cv) {
                PREFER_CURL_GQL.store(true, Ordering::Relaxed);
                return curl_res;
            }
        }
    }
    req_res
}

pub async fn gql_post(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    payload: &Value,
    override_client_id: Option<&str>,
    referer: Option<&str>,
) -> Option<Value> {
    match gql_post_detailed(http, ctx, payload, override_client_id, referer).await {
        GqlPostOutcome::Ok(v) => Some(v),
        _ => None,
    }
}

async fn gql_reqwest_post_batch_detailed(
    http: &reqwest::Client,
    headers: HeaderMap,
    payload: &[Value],
) -> std::result::Result<Vec<Value>, String> {
    let resp = http
        .post(GQL_URL)
        .headers(headers)
        .timeout(Duration::from_secs(25))
        .json(payload)
        .send()
        .await
        .map_err(|e| format!("net: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        let snippet: String = body.chars().take(120).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), snippet));
    }
    match resp
        .json::<Value>()
        .await
        .map_err(|e| format!("json: {e}"))?
    {
        Value::Array(items) => Ok(items),
        other => Ok(vec![other]),
    }
}

/// Sends a batched GraphQL array request using the user's authenticated context,
/// preserving every response element and returning detailed HTTP/network errors on failure.
pub async fn gql_post_batch_detailed(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    payload: &[Value],
    override_client_id: Option<&str>,
) -> std::result::Result<Vec<Value>, String> {
    if payload.is_empty() {
        return Ok(Vec::new());
    }
    let headers = make_gql_headers(ctx, override_client_id, None);
    if PREFER_CURL_GQL.load(Ordering::Relaxed) {
        let curl_res = gql_curl_post_batch_detailed(&headers, payload, 25).await;
        if !matches!(&curl_res, Err(e) if e.starts_with("curl_spawn:")) {
            return curl_res;
        }
    }
    let req_res = gql_reqwest_post_batch_detailed(http, headers.clone(), payload).await;
    let should_retry_curl = match &req_res {
        Ok(items) => !items.is_empty() && items.iter().all(is_shadow_empty_gql_item),
        Err(e) => !e.starts_with("HTTP 401"),
    };
    if should_retry_curl {
        if let Ok(curl_items) = gql_curl_post_batch_detailed(&headers, payload, 25).await {
            if !curl_items.is_empty() && !curl_items.iter().all(is_shadow_empty_gql_item) {
                PREFER_CURL_GQL.store(true, Ordering::Relaxed);
                return Ok(curl_items);
            }
        }
    }
    req_res
}

/// Sends a batched GraphQL array request using the user's authenticated context,
/// preserving every response element (unlike `gql_post_detailed` which unwraps `first()`).
pub async fn gql_post_batch(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    payload: &[Value],
    override_client_id: Option<&str>,
) -> Option<Vec<Value>> {
    gql_post_batch_detailed(http, ctx, payload, override_client_id)
        .await
        .ok()
}

pub async fn gql_persisted(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    operation_name: &str,
    sha256: &str,
    variables: Value,
    override_client_id: Option<&str>,
) -> Option<Value> {
    let payload = json!({
        "operationName": operation_name,
        "variables": variables,
        "extensions": {
            "persistedQuery": {
                "version": 1,
                "sha256Hash": sha256
            }
        }
    });
    let res = gql_post(http, ctx, &payload, override_client_id, None).await?;
    if let Some(errors) = res.get("errors").and_then(|e| e.as_array()) {
        for err in errors {
            if err.to_string().contains("PersistedQueryNotFound") {
                return None;
            }
        }
    }
    Some(res)
}

#[derive(Debug, Clone)]
pub enum LiveUserOutcome {
    Ok {
        id: String,
        login: String,
        avatar: Option<String>,
    },
    Unauthorized(String),
    GqlRejected {
        status: u16,
        detail: String,
    },
    NetworkError(String),
}

/// Calls the official Twitch Helix REST API (`https://api.twitch.tv/helix/...`) using the
/// account's own OAuth token + matching Client-Id, returning detailed error diagnostics on failure.
pub async fn helix_get_detailed(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    path_and_query: &str,
) -> std::result::Result<Value, String> {
    if ctx.token.trim().is_empty() {
        return Err("empty_token".to_string());
    }
    let cid = helix_client_id(&ctx.client_id);
    let url = format!("{HELIX_BASE_URL}{path_and_query}");
    let resp = http
        .get(&url)
        .header("Client-Id", &cid)
        .header("Authorization", format!("Bearer {}", ctx.token))
        .header("User-Agent", CHROME_UA)
        .timeout(Duration::from_secs(18))
        .send()
        .await
        .map_err(|e| format!("net: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        let snippet: String = body.chars().take(120).collect();
        return Err(format!("HTTP {}: {}", status.as_u16(), snippet));
    }
    resp.json::<Value>().await.map_err(|e| format!("json: {e}"))
}

/// Calls the official Twitch Helix REST API (`https://api.twitch.tv/helix/...`) using the
/// account's own OAuth token + matching Client-Id.
/// Immune to `gql.twitch.tv` Kasada / Web WAF / inline-query shadow-blocking (`{"data":{}}`)
/// on CG-NAT, VPN, and ISP-flagged IPs!
pub async fn helix_get(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    path_and_query: &str,
) -> Option<Value> {
    helix_get_detailed(http, ctx, path_and_query).await.ok()
}

/// Resolves up to hundreds of numeric Twitch channel IDs into lowercase logins via batched
/// `GET /helix/users?id=...` calls (100 IDs per call).
pub async fn helix_resolve_user_logins(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    user_ids: &[String],
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let unique: Vec<&str> = {
        let mut seen = HashSet::new();
        user_ids
            .iter()
            .map(String::as_str)
            .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) && seen.insert(*id))
            .collect()
    };
    if unique.is_empty() {
        return map;
    }
    let futs = unique.chunks(100).map(|chunk| {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        for id in chunk {
            ser.append_pair("id", id);
        }
        let path = format!("/users?{}", ser.finish());
        async move { helix_get(http, ctx, &path).await }
    });
    for res_opt in futures_util::future::join_all(futs).await {
        if let Some(arr) = res_opt
            .as_ref()
            .and_then(|v| v.get("data"))
            .and_then(|v| v.as_array())
        {
            for u in arr {
                if let (Some(id), Some(login)) = (
                    u.get("id").and_then(|v| v.as_str()),
                    u.get("login").and_then(|v| v.as_str()),
                ) {
                    if !id.is_empty() && !login.is_empty() {
                        map.insert(id.to_string(), login.to_lowercase());
                    }
                }
            }
        }
    }
    map
}

/// Looks up a single game by name via official Twitch Helix REST API.
pub async fn helix_lookup_game(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    game_name: &str,
) -> Option<(String, String, Option<String>)> {
    let clean = game_name.trim();
    if clean.is_empty() {
        return None;
    }
    let qs = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("name", clean)
        .finish();
    let res = helix_get(http, ctx, &format!("/games?{qs}")).await?;
    let g = res
        .get("data")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())?;
    let id = g.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let name = g
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(clean)
        .to_string();
    let art = format_box_art_url(g.get("box_art_url").and_then(|v| v.as_str()));
    Some((id, name, art))
}

/// Batch looks up `boxArtURL` for game IDs via `GET /helix/games?id=...`.
pub async fn helix_lookup_games_by_ids(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    game_ids: &[String],
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let unique: Vec<&str> = {
        let mut seen = HashSet::new();
        game_ids
            .iter()
            .map(String::as_str)
            .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()) && seen.insert(*id))
            .collect()
    };
    if unique.is_empty() {
        return map;
    }
    let futs = unique.chunks(100).map(|chunk| {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        for id in chunk {
            ser.append_pair("id", id);
        }
        let path = format!("/games?{}", ser.finish());
        async move { helix_get(http, ctx, &path).await }
    });
    for res_opt in futures_util::future::join_all(futs).await {
        if let Some(arr) = res_opt
            .as_ref()
            .and_then(|v| v.get("data"))
            .and_then(|v| v.as_array())
        {
            for g in arr {
                if let Some(art) = format_box_art_url(g.get("box_art_url").and_then(|v| v.as_str())) {
                    if let Some(id) = g.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        map.insert(id.to_string(), art.clone());
                    }
                    if let Some(name) = g.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        map.insert(normalize_name(name), art);
                    }
                }
            }
        }
    }
    map
}

fn helix_stream_has_drops_tag(stream: &Value) -> bool {
    stream
        .get("tags")
        .and_then(|v| v.as_array())
        .is_some_and(|tags| {
            tags.iter().any(|t| {
                t.as_str()
                    .is_some_and(|s| s.to_lowercase().contains("drop"))
            })
        })
}

pub async fn get_user_info_live_detailed(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
) -> LiveUserOutcome {
    // 1. Primary: Official Helix REST API (`GET /helix/users`) — never shadow-dropped by GQL gateway!
    if let Some(res) = helix_get(http, ctx, "/users").await {
        if let Some(u) = res
            .get("data")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
        {
            if let Some(id) = u.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let login = u
                    .get("login")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let avatar = u
                    .get("profile_image_url")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                return LiveUserOutcome::Ok {
                    id: id.to_string(),
                    login,
                    avatar,
                };
            }
        }
    }

    // 2. Secondary: Persisted Query `CoreActionsCurrentUser` + `ChannelShell` (zero inline GQL!)
    if let Some(res) = gql_persisted(
        http,
        ctx,
        "CoreActionsCurrentUser",
        PQ_CORE_ACTIONS_CURRENT_USER,
        json!({}),
        None,
    )
    .await
    {
        if let Some(u) = res.pointer("/data/currentUser").filter(|v| !v.is_null()) {
            if let Some(id) = u.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let login = u
                    .get("login")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let avatar = if !login.is_empty() {
                    gql_persisted(
                        http,
                        ctx,
                        "ChannelShell",
                        PQ_CHANNEL_SHELL,
                        json!({ "login": login.to_lowercase() }),
                        None,
                    )
                    .await
                    .and_then(|sh| {
                        sh.pointer("/data/userOrError/profileImageURL")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                } else {
                    None
                };
                return LiveUserOutcome::Ok {
                    id: id.to_string(),
                    login,
                    avatar,
                };
            }
        }
    }

    // 3. Fallback: Inline `currentUser` GQL
    let payload = json!({
        "query": "query { currentUser { id login profileImageURL(width:300) } }",
        "variables": {}
    });

    let mut attempts: Vec<Option<&str>> = vec![None];
    if ctx.client_id != ANDROID_CLIENT_ID && ctx.client_id != DEVICE_CLIENT_ID {
        attempts.push(Some(ANDROID_CLIENT_ID));
    }

    let mut last_outcome = LiveUserOutcome::NetworkError("Bilinmeyen GQL hatası".into());

    for ov_cid in attempts {
        match gql_post_detailed(http, ctx, &payload, ov_cid, None).await {
            GqlPostOutcome::Ok(res) => {
                if let Some(u) = res.pointer("/data/currentUser").filter(|v| !v.is_null()) {
                    if let Some(id) = u.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        let login = u
                            .get("login")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let avatar = u
                            .get("profileImageURL")
                            .and_then(|v| v.as_str())
                            .map(str::to_string);
                        return LiveUserOutcome::Ok {
                            id: id.to_string(),
                            login,
                            avatar,
                        };
                    }
                }
                let gql_err = res
                    .get("errors")
                    .and_then(|e| e.as_array())
                    .and_then(|a| a.first())
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("currentUser null döndü")
                    .to_string();
                last_outcome = LiveUserOutcome::GqlRejected {
                    status: 200,
                    detail: gql_err,
                };
            }
            GqlPostOutcome::HttpError { status: 401, detail } => {
                last_outcome = LiveUserOutcome::Unauthorized(detail);
            }
            GqlPostOutcome::HttpError { status, detail } => {
                last_outcome = LiveUserOutcome::GqlRejected { status, detail };
            }
            GqlPostOutcome::NetworkError(e) => {
                last_outcome = LiveUserOutcome::NetworkError(e);
            }
        }
    }

    last_outcome
}

pub async fn get_user_info_live(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
) -> Option<(String, String, Option<String>)> {
    match get_user_info_live_detailed(http, ctx).await {
        LiveUserOutcome::Ok { id, login, avatar } => Some((id, login, avatar)),
        _ => None,
    }
}

pub async fn get_game_art(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    game_name: &str,
) -> Option<String> {
    if let Some((_, _, Some(art))) = helix_lookup_game(http, ctx, game_name).await {
        return Some(art);
    }
    let payload = json!({
        "query": "query($name: String!) { game(name: $name) { boxArtURL(width: 285, height: 380) } }",
        "variables": { "name": game_name }
    });
    if let Some(res) = gql_post(http, ctx, &payload, None, None).await {
        if let Some(url) = format_box_art_url(res.pointer("/data/game/boxArtURL").and_then(|v| v.as_str())) {
            return Some(url);
        }
    }
    let res_pub = gql_public_post(http, &payload).await?;
    format_box_art_url(res_pub.pointer("/data/game/boxArtURL").and_then(|v| v.as_str()))
}

pub async fn resolve_watch_game(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    game_name: &str,
) -> (String, String) {
    if let Some((id, name, _)) = helix_lookup_game(http, ctx, game_name).await {
        if !id.is_empty() {
            return (name, id);
        }
    }
    let payload = json!({
        "query": "query($name: String!) { game(name: $name) { id name displayName } }",
        "variables": { "name": game_name }
    });
    let extract = |res: &Value| -> Option<(String, String)> {
        let g = res.pointer("/data/game").filter(|v| !v.is_null())?;
        let name = g
            .get("displayName")
            .or_else(|| g.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or(game_name)
            .to_string();
        let id = g
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Some((name, id))
    };
    if let Some(res) = gql_post(http, ctx, &payload, None, None).await {
        if let Some(pair) = extract(&res) {
            return pair;
        }
    }
    if let Some(res_pub) = gql_public_post(http, &payload).await {
        if let Some(pair) = extract(&res_pub) {
            return pair;
        }
    }
    (game_name.to_string(), String::new())
}

/// Sends an unauthenticated Android-client Persisted/GQL request (works on CG-NAT ISPs like
/// Superonline where `WEB_CLIENT_ID` returns HTTP 400 and `DEVICE_CLIENT_ID` returns empty/err).
pub async fn gql_public_post(http: &reqwest::Client, payload: &Value) -> Option<Value> {
    let headers = make_android_unauth_headers();
    if PREFER_CURL_GQL.load(Ordering::Relaxed) {
        match gql_curl_post_single_detailed(&headers, payload, 18).await {
            GqlPostOutcome::Ok(v) => return Some(v),
            GqlPostOutcome::NetworkError(e) if e.starts_with("curl_spawn:") => {}
            _ => return None,
        }
    }

    let req_opt = match http
        .post(GQL_URL)
        .headers(headers.clone())
        .timeout(Duration::from_secs(18))
        .json(payload)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => resp.json::<Value>().await.ok(),
        _ => None,
    };

    if let Some(val) = req_opt {
        if !is_shadow_empty_gql(&val) {
            return Some(val);
        }
    }

    if let GqlPostOutcome::Ok(cv) = gql_curl_post_single_detailed(&headers, payload, 18).await {
        if !is_shadow_empty_gql(&cv) {
            PREFER_CURL_GQL.store(true, Ordering::Relaxed);
            return Some(cv);
        }
    }
    None
}

/// Sends an unauthenticated batched Persisted Query array using `ANDROID_CLIENT_ID` (`kd1unb4b...`),
/// returning detailed HTTP/network diagnostics on failure.
pub async fn gql_android_unauth_batch_detailed(
    http: &reqwest::Client,
    payload: &[Value],
) -> std::result::Result<Vec<Value>, String> {
    if payload.is_empty() {
        return Ok(Vec::new());
    }
    let headers = make_android_unauth_headers();
    if PREFER_CURL_GQL.load(Ordering::Relaxed) {
        let curl_res = gql_curl_post_batch_detailed(&headers, payload, 25).await;
        if !matches!(&curl_res, Err(e) if e.starts_with("curl_spawn:")) {
            return curl_res;
        }
    }
    let req_res = gql_reqwest_post_batch_detailed(http, headers.clone(), payload).await;
    let should_retry_curl = match &req_res {
        Ok(items) => !items.is_empty() && items.iter().all(is_shadow_empty_gql_item),
        Err(_) => true,
    };
    if should_retry_curl {
        if let Ok(curl_items) = gql_curl_post_batch_detailed(&headers, payload, 25).await {
            if !curl_items.is_empty() && !curl_items.iter().all(is_shadow_empty_gql_item) {
                PREFER_CURL_GQL.store(true, Ordering::Relaxed);
                return Ok(curl_items);
            }
        }
    }
    req_res
}

/// Normalizes a campaign returned by `DropsHighlightService_AvailableDrops` (which omits
/// `"status": "ACTIVE"` and `game.boxArtURL`) into our canonical `dropCampaign` shape.
pub fn normalize_available_drops_campaign(
    camp: &Value,
    game_art_map: &HashMap<String, String>,
) -> Option<Value> {
    let mut out = camp.clone();
    let obj = out.as_object_mut()?;
    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())?;
    let _ = id;
    if obj
        .get("status")
        .and_then(|v| v.as_str())
        .is_none_or(|s| s.is_empty())
    {
        obj.insert("status".to_string(), json!("ACTIVE"));
    }
    let gid = obj
        .get("game")
        .and_then(|g| g.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let gname = obj
        .get("game")
        .and_then(|g| g.get("displayName").or_else(|| g.get("name")))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let img_fallback = obj
        .get("imageURL")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    if let Some(g_obj) = obj.get_mut("game").and_then(|v| v.as_object_mut()) {
        if g_obj
            .get("displayName")
            .and_then(|v| v.as_str())
            .is_none_or(|s| s.is_empty())
            && !gname.is_empty()
        {
            g_obj.insert("displayName".to_string(), json!(gname));
        }
        let has_art = g_obj
            .get("boxArtURL")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty());
        if !has_art {
            let art = format_box_art_url(
                if !gid.is_empty() {
                    game_art_map.get(&gid).map(String::as_str)
                } else {
                    None
                }
                .or_else(|| {
                    if !gname.is_empty() {
                        game_art_map.get(&normalize_name(&gname)).map(String::as_str)
                    } else {
                        None
                    }
                })
                .or(img_fallback.as_deref()),
            );
            if let Some(url) = art {
                g_obj.insert("boxArtURL".to_string(), json!(url));
            }
        }
    }
    Some(out)
}

/// Converts a Twitch `DropChannelCampaignsProgress` campaign object into our canonical
/// `dropCampaign` JSON shape (`timeBasedDrops`, `game`, `self.isClaimed`, `self.currentMinutesWatched`).
/// Works 100% authenticated on `DEVICE_CLIENT_ID` (`ue6666qo...`) tokens even when
/// `currentUser.dropCampaigns` and `inventory.dropCampaignsInProgress` return `null`.
pub fn normalize_channel_progress_campaign(
    camp: &Value,
    user_id: &str,
    game_art_map: &HashMap<String, String>,
    channel_login_map: &HashMap<String, String>,
) -> Option<Value> {
    let camp_id = camp
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())?;
    let camp_name = camp
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let reward_groups = camp.get("rewardGroups").and_then(|v| v.as_array())?;
    if reward_groups.is_empty() {
        return None;
    }

    let raw_game_id = camp
        .pointer("/game/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw_game_name = camp
        .pointer("/game/displayName")
        .or_else(|| camp.pointer("/game/name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let mut drops: Vec<Value> = Vec::with_capacity(reward_groups.len());
    let mut allowed_channels: Vec<Value> = Vec::new();
    let mut seen_ch: HashSet<String> = HashSet::new();
    let mut has_watchable = false;

    for rg in reward_groups {
        let drop_id = rg
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let rg_name = rg
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();

        let req_type = rg
            .pointer("/progressCriteria/requirementType")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_uppercase();
        let req_subs_num = rg
            .pointer("/progressCriteria/requirements/subs")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let req_mins = rg
            .pointer("/progressCriteria/requirements/minutesWatched")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let is_sub = req_type == "SUB"
            || req_type == "SUBS"
            || req_subs_num > 0
            || (req_mins == 0 && req_type.contains("SUB"));
        let required_subs = if is_sub { req_subs_num.max(1) } else { 0 };
        if !is_sub && req_mins > 0 {
            has_watchable = true;
        }

        if let Some(chs) = rg
            .pointer("/progressCriteria/channels")
            .and_then(|v| v.as_array())
        {
            for ch in chs {
                let ch_id = ch.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let resolved_name = ch
                    .get("name")
                    .or_else(|| ch.get("login"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        if !ch_id.is_empty() {
                            channel_login_map.get(ch_id).map(String::as_str)
                        } else {
                            None
                        }
                    });
                if let Some(ch_name) = resolved_name {
                    let lower = ch_name.to_lowercase();
                    if seen_ch.insert(lower) {
                        allowed_channels.push(json!({
                            "id": ch_id,
                            "name": ch_name,
                        }));
                    }
                }
            }
        }

        let first_reward = rg
            .get("rewards")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first());
        let reward_name = first_reward
            .and_then(|r| r.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let reward_thumb = first_reward
            .and_then(|r| r.get("thumbnailURL"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let drop_name = if !rg_name.is_empty() {
            rg_name
        } else {
            reward_name.unwrap_or("Drop")
        };
        let benefit_name = reward_name.unwrap_or(drop_name);

        let rg_self = rg.get("self").unwrap_or(&Value::Null);
        let self_status = rg_self
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_uppercase();
        let is_claimed = self_status == "CLAIMED";
        let cur_mins = rg_self
            .get("currentMinutesWatched")
            .and_then(|v| v.as_u64())
            .unwrap_or(if is_claimed { req_mins } else { 0 });

        let existing_inst = rg_self
            .get("dropInstanceID")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let drop_instance_id = existing_inst.or_else(|| {
            if !is_claimed
                && !is_sub
                && req_mins > 0
                && (cur_mins >= req_mins || self_status == "READY" || self_status == "CLAIMABLE")
                && !user_id.is_empty()
                && !drop_id.is_empty()
            {
                Some(format!("{user_id}#{camp_id}#{drop_id}"))
            } else {
                None
            }
        });

        let mut benefit_obj = json!({ "name": benefit_name });
        if let Some(img) = reward_thumb {
            benefit_obj["imageAssetURL"] = json!(img);
        }

        let mut self_obj = json!({
            "isClaimed": is_claimed,
            "currentMinutesWatched": cur_mins,
        });
        if let Some(iid) = drop_instance_id {
            self_obj["dropInstanceID"] = json!(iid);
        }

        drops.push(json!({
            "id": drop_id,
            "name": drop_name,
            "requiredMinutesWatched": req_mins,
            "requiredSubs": required_subs,
            "benefitEdges": [{ "benefit": benefit_obj }],
            "self": self_obj,
        }));
    }

    // Site-wide campaigns with `game: null` (e.g. non-game badges): skip if they aren't watchable,
    // otherwise place under "Special Events" so they remain searchable without breaking game grouping.
    let final_game_name = if !raw_game_name.is_empty() {
        raw_game_name
    } else if has_watchable {
        "Special Events".to_string()
    } else {
        return None;
    };

    let box_art_url = format_box_art_url(
        camp.pointer("/game/boxArtURL")
            .and_then(|v| v.as_str())
            .or_else(|| {
                if !raw_game_id.is_empty() {
                    game_art_map.get(&raw_game_id).map(String::as_str)
                } else {
                    None
                }
            })
            .or_else(|| {
                game_art_map
                    .get(&normalize_name(&final_game_name))
                    .map(String::as_str)
            })
            .or_else(|| camp.get("imageURL").and_then(|v| v.as_str())),
    );

    let mut game_obj = json!({
        "id": raw_game_id,
        "name": final_game_name,
        "displayName": final_game_name,
    });
    if let Some(art) = box_art_url {
        game_obj["boxArtURL"] = json!(art);
    }

    let mut out = json!({
        "id": camp_id,
        "name": if camp_name.is_empty() { final_game_name.clone() } else { camp_name },
        "status": "ACTIVE",
        "startAt": camp.get("startAt").cloned().unwrap_or(Value::Null),
        "endAt": camp.get("endAt").cloned().unwrap_or(Value::Null),
        "game": game_obj,
        "timeBasedDrops": drops,
    });
    if !allowed_channels.is_empty() {
        out["allow"] = json!({ "channels": allowed_channels });
    }
    Some(out)
}

/// Merges two raw campaign JSON objects with the same `id`, preserving richer metadata
/// (`boxArtURL`, `allow.channels`, `benefitEdges`) while taking the highest progress &
/// `isClaimed` state from either source.
pub fn merge_campaign_values(mut base: Value, overlay: Value) -> Value {
    let Some(base_obj) = base.as_object_mut() else {
        return overlay;
    };
    let Some(ov_obj) = overlay.as_object() else {
        return base;
    };

    for field in ["startAt", "endAt"] {
        let missing = base_obj
            .get(field)
            .and_then(|v| v.as_str())
            .is_none_or(|s| s.is_empty());
        if missing {
            if let Some(v) = ov_obj.get(field).filter(|v| !v.is_null()) {
                base_obj.insert(field.to_string(), v.clone());
            }
        }
    }

    // Backfill game metadata (boxArtURL / displayName / id)
    if let (Some(bg), Some(og)) = (
        base_obj.get_mut("game").and_then(|v| v.as_object_mut()),
        ov_obj.get("game").and_then(|v| v.as_object()),
    ) {
        for field in ["id", "name", "displayName", "boxArtURL"] {
            let missing = bg
                .get(field)
                .and_then(|v| v.as_str())
                .is_none_or(|s| s.is_empty());
            if missing {
                if let Some(v) = og.get(field).filter(|v| !v.is_null()) {
                    bg.insert(field.to_string(), v.clone());
                }
            }
        }
    } else if base_obj.get("game").is_none_or(|v| v.is_null()) {
        if let Some(og) = ov_obj.get("game").filter(|v| !v.is_null()) {
            base_obj.insert("game".to_string(), og.clone());
        }
    }

    // Backfill allow.channels if missing on base
    let base_has_channels = base_obj
        .get("allow")
        .and_then(|a| a.get("channels"))
        .and_then(|c| c.as_array())
        .is_some_and(|a| !a.is_empty());
    if !base_has_channels {
        if let Some(ov_allow) = ov_obj.get("allow").filter(|v| !v.is_null()) {
            if ov_allow
                .get("channels")
                .and_then(|c| c.as_array())
                .is_some_and(|a| !a.is_empty())
            {
                base_obj.insert("allow".to_string(), ov_allow.clone());
            }
        }
    }

    // Merge timeBasedDrops by drop ID
    let ov_drops = ov_obj
        .get("timeBasedDrops")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if !ov_drops.is_empty() {
        let base_drops = base_obj
            .entry("timeBasedDrops".to_string())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Some(arr) = base_drops.as_array_mut() {
            let mut idx_by_id: HashMap<String, usize> = HashMap::new();
            for (idx, d) in arr.iter().enumerate() {
                if let Some(did) = d.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    idx_by_id.insert(did.to_string(), idx);
                }
            }
            for od in ov_drops {
                let od_id = od
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if let Some(&idx) = idx_by_id.get(&od_id) {
                    if let Some(bd) = arr.get_mut(idx).and_then(|v| v.as_object_mut()) {
                        let base_self = bd.get("self").cloned().unwrap_or(Value::Null);
                        let ov_self = od.get("self").cloned().unwrap_or(Value::Null);

                        let b_cur = base_self
                            .get("currentMinutesWatched")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0);
                        let o_cur = ov_self
                            .get("currentMinutesWatched")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0);
                        let b_claimed = base_self
                            .get("isClaimed")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let o_claimed = ov_self
                            .get("isClaimed")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let inst = base_self
                            .get("dropInstanceID")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                ov_self
                                    .get("dropInstanceID")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                            })
                            .map(str::to_string);

                        let mut merged_self = json!({
                            "isClaimed": b_claimed || o_claimed,
                            "currentMinutesWatched": b_cur.max(o_cur),
                        });
                        if let Some(iid) = inst {
                            merged_self["dropInstanceID"] = json!(iid);
                        }
                        bd.insert("self".to_string(), merged_self);

                        // Backfill benefitEdges if empty on base
                        let base_has_benefit = bd
                            .get("benefitEdges")
                            .and_then(|v| v.as_array())
                            .is_some_and(|a| !a.is_empty());
                        if !base_has_benefit {
                            if let Some(be) = od.get("benefitEdges").filter(|v| !v.is_null()) {
                                bd.insert("benefitEdges".to_string(), be.clone());
                            }
                        }
                    }
                } else {
                    if !od_id.is_empty() {
                        idx_by_id.insert(od_id, arr.len());
                    }
                    arr.push(od);
                }
            }
        }
    }

    base
}

/// Discovers active Twitch Drop campaigns across the top 100 live games using ZERO inline
/// GraphQL queries as the primary path, returning both the merged campaigns and a compact
/// redacted diagnostic string for `DiagnosticConsole` / `launcher.log`.
pub async fn fetch_directory_active_campaigns_raw_diag(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
) -> (Vec<Value>, String) {
    use futures_util::stream::{self, StreamExt};

    let mut channel_ids: Vec<String> = Vec::new();
    let mut seen_ch: HashSet<String> = HashSet::new();
    let mut game_art_map: HashMap<String, String> = HashMap::new();
    let mut helix_games_count: usize = 0;
    let mut streams_ok: usize = 0;
    let mut streams_total: usize = 0;
    let mut last_err = String::new();

    // Step 1A (Primary, zero inline GQL): Official Helix `/games/top?first=100` + bounded `/streams`
    match helix_get_detailed(http, ctx, "/games/top?first=100").await {
        Ok(top_res) => {
            if let Some(games) = top_res.get("data").and_then(|v| v.as_array()) {
                helix_games_count = games.len();
                let mut game_ids: Vec<String> = Vec::with_capacity(games.len());
                for g in games {
                    let gid = g.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    if gid.is_empty() {
                        continue;
                    }
                    game_ids.push(gid.to_string());
                    if let Some(art) =
                        format_box_art_url(g.get("box_art_url").and_then(|v| v.as_str()))
                    {
                        game_art_map.insert(gid.to_string(), art.clone());
                        if let Some(gname) =
                            g.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
                        {
                            game_art_map.insert(normalize_name(gname), art);
                        }
                    }
                }

                // Chunks of 2 for top 10 high-traffic games, chunks of 5 for #11..#100 (bounded concurrency: 6)
                let mut stream_paths: Vec<String> = Vec::new();
                let split_at = game_ids.len().min(10);
                for chunk in game_ids[..split_at]
                    .chunks(2)
                    .chain(game_ids[split_at..].chunks(5))
                {
                    let mut ser = url::form_urlencoded::Serializer::new(String::new());
                    for gid in chunk {
                        ser.append_pair("game_id", gid);
                    }
                    ser.append_pair("first", "100");
                    stream_paths.push(format!("/streams?{}", ser.finish()));
                }
                streams_total = stream_paths.len();

                let stream_results: Vec<std::result::Result<Value, String>> =
                    stream::iter(stream_paths.into_iter().map(|path| async move {
                        helix_get_detailed(http, ctx, &path).await
                    }))
                    .buffer_unordered(6)
                    .collect()
                    .await;

                for res in stream_results {
                    match res {
                        Ok(val) => {
                            streams_ok += 1;
                            let Some(arr) = val.get("data").and_then(|v| v.as_array()) else {
                                continue;
                            };
                            let mut per_game: HashMap<&str, Vec<&Value>> = HashMap::new();
                            for st in arr {
                                if let Some(gid) = st.get("game_id").and_then(|v| v.as_str()) {
                                    per_game.entry(gid).or_default().push(st);
                                }
                            }
                            for mut list in per_game.into_values() {
                                list.sort_by(|a, b| {
                                    helix_stream_has_drops_tag(b)
                                        .cmp(&helix_stream_has_drops_tag(a))
                                });
                                for st in list.into_iter().take(2) {
                                    if let Some(uid) = st
                                        .get("user_id")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.is_empty())
                                    {
                                        if seen_ch.insert(uid.to_string()) {
                                            channel_ids.push(uid.to_string());
                                        }
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            if last_err.is_empty() {
                                last_err = format!("helix_streams: {e}");
                            }
                        }
                    }
                }
            }
        }
        Err(e) => {
            last_err = format!("helix_top: {e}");
        }
    }

    // Step 1B (Fallback if Helix didn't return channels): inline `games(first: 100)`
    if channel_ids.is_empty() {
        let dir_payload = json!({
            "query": format!(
                r#"query {{
                    games(first: 100, options: {{ sort: VIEWER_COUNT }}) {{
                        edges {{
                            node {{
                                id
                                name
                                displayName
                                boxArtURL(width: 285, height: 380)
                                streams(first: 2, options: {{ tags: ["{}"] }}) {{
                                    edges {{
                                        node {{
                                            broadcaster {{ id }}
                                        }}
                                    }}
                                }}
                            }}
                        }}
                    }}
                }}"#,
                DROP_TAG_ID
            )
        });

        let dir_res = match gql_post(http, ctx, &dir_payload, None, None).await {
            Some(v)
                if v.pointer("/data/games/edges")
                    .and_then(|e| e.as_array())
                    .is_some_and(|a| !a.is_empty()) =>
            {
                Some(v)
            }
            _ => gql_public_post(http, &dir_payload).await,
        };
        if let Some(edges) = dir_res
            .as_ref()
            .and_then(|v| v.pointer("/data/games/edges"))
            .and_then(|v| v.as_array())
        {
            for edge in edges {
                let node = edge.get("node").unwrap_or(&Value::Null);
                if let Some(art) = format_box_art_url(node.get("boxArtURL").and_then(|v| v.as_str()))
                {
                    if let Some(gid) = node
                        .get("id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        game_art_map.insert(gid.to_string(), art.clone());
                    }
                    if let Some(gname) = node
                        .get("displayName")
                        .or_else(|| node.get("name"))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        game_art_map.insert(normalize_name(gname), art);
                    }
                }
                if let Some(s_edges) = node.pointer("/streams/edges").and_then(|v| v.as_array()) {
                    for se in s_edges {
                        if let Some(cid) = se
                            .pointer("/node/broadcaster/id")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                        {
                            if seen_ch.insert(cid.to_string()) {
                                channel_ids.push(cid.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    if channel_ids.is_empty() {
        let diag = format!(
            "helix_games={helix_games_count}, streams={streams_ok}/{streams_total}, ch=0, err={}",
            if last_err.is_empty() { "none" } else { &last_err }
        );
        return (Vec::new(), diag);
    }

    // Step 2A: Authenticated Persisted Query `DropChannelCampaignsProgress` (via ANDROID_CLIENT_ID!)
    // AND Step 2B: Unauthenticated Persisted Query `DropsHighlightService_AvailableDrops` (via ANDROID_CLIENT_ID!)
    // Running BOTH guarantees:
    //   - Full active campaign discovery even on strict CG-NAT ISPs (e.g. Superonline) where
    //     unauth `ANDROID_CLIENT_ID` `DropsHighlightService_AvailableDrops` is verified HTTP 200!
    //   - Full per-user `CLAIMED` / `currentMinutesWatched` progress & completed campaigns overlaid
    //     from `DropChannelCampaignsProgress`!
    let prog_batches: Vec<Vec<Value>> = channel_ids
        .chunks(10)
        .map(|chunk| {
            chunk
                .iter()
                .map(|cid| {
                    json!({
                        "operationName": "DropChannelCampaignsProgress",
                        "variables": { "channelID": cid },
                        "extensions": {
                            "persistedQuery": {
                                "version": 1,
                                "sha256Hash": DROP_CHANNEL_PROGRESS_HASH
                            }
                        }
                    })
                })
                .collect()
        })
        .collect();
    let avail_batches: Vec<Vec<Value>> = channel_ids
        .chunks(10)
        .map(|chunk| {
            chunk
                .iter()
                .map(|cid| {
                    json!({
                        "operationName": "DropsHighlightService_AvailableDrops",
                        "variables": { "channelID": cid },
                        "extensions": {
                            "persistedQuery": {
                                "version": 1,
                                "sha256Hash": PQ_AVAILABLE_DROPS
                            }
                        }
                    })
                })
                .collect()
        })
        .collect();
    let batch_total = prog_batches.len();
    let avail_total = avail_batches.len();
    let used_curl_initially = PREFER_CURL_GQL.load(Ordering::Relaxed);

    // Run unauthenticated `DropsHighlightService_AvailableDrops` FIRST (isolated from OAuth headers),
    // then authenticated `DropChannelCampaignsProgress` separately so OAuth traffic never shares
    // keep-alive bursts with unauth requests on strict CG-NAT ISPs.
    let avail_results: Vec<std::result::Result<Vec<Value>, String>> =
        stream::iter(avail_batches.clone().into_iter().map(|batch_items| async move {
            gql_android_unauth_batch_detailed(http, &batch_items).await
        }))
        .buffer_unordered(4)
        .collect()
        .await;

    let progress_results: Vec<std::result::Result<Vec<Value>, String>> =
        stream::iter(prog_batches.clone().into_iter().map(|batch_items| async move {
            gql_post_batch_detailed(http, ctx, &batch_items, Some(ANDROID_CLIENT_ID)).await
        }))
        .buffer_unordered(4)
        .collect()
        .await;

    let mut batch_ok: usize = 0;
    let mut avail_ok: usize = 0;
    let mut raw_progress_camps: Vec<Value> = Vec::new();
    let mut raw_avail_camps: Vec<Value> = Vec::new();
    let mut restricted_ch_ids: Vec<String> = Vec::new();
    let mut missing_game_ids: Vec<String> = Vec::new();
    let mut gql_err_sample = String::new();
    let mut req_body_sample = String::new();

    fn record_body_sample(sample: &mut String, label: &str, item: &Value) {
        if sample.is_empty() {
            let txt: String = item.to_string().chars().take(90).collect();
            *sample = format!("{label}:{txt}");
        }
    }

    fn collect_progress_item(
        item: &Value,
        game_art_map: &HashMap<String, String>,
        raw_progress_camps: &mut Vec<Value>,
        restricted_ch_ids: &mut Vec<String>,
        missing_game_ids: &mut Vec<String>,
        gql_err_sample: &mut String,
        req_body_sample: &mut String,
    ) {
        if gql_err_sample.is_empty() {
            if let Some(msg) = item
                .get("errors")
                .and_then(|e| e.as_array())
                .and_then(|a| a.first())
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
            {
                *gql_err_sample = format!("prog_err: {msg}");
            }
        }
        let mut found_any = false;
        if let Some(camps) = item
            .pointer("/data/channelDropCampaignsProgress")
            .and_then(|v| v.as_array())
        {
            for raw_camp in camps {
                found_any = true;
                if let Some(gid) = raw_camp
                    .pointer("/game/id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    if !game_art_map.contains_key(gid) {
                        missing_game_ids.push(gid.to_string());
                    }
                }
                if let Some(rgs) = raw_camp.get("rewardGroups").and_then(|v| v.as_array()) {
                    for rg in rgs {
                        if let Some(chs) = rg
                            .pointer("/progressCriteria/channels")
                            .and_then(|v| v.as_array())
                        {
                            for ch in chs {
                                if ch.get("name").or_else(|| ch.get("login")).is_none() {
                                    if let Some(chid) = ch
                                        .get("id")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.is_empty())
                                    {
                                        restricted_ch_ids.push(chid.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
                raw_progress_camps.push(raw_camp.clone());
            }
        }
        if !found_any {
            record_body_sample(req_body_sample, "prog", item);
        }
    }

    fn collect_avail_item(
        item: &Value,
        game_art_map: &HashMap<String, String>,
        raw_avail_camps: &mut Vec<Value>,
        missing_game_ids: &mut Vec<String>,
        gql_err_sample: &mut String,
        req_body_sample: &mut String,
    ) {
        if gql_err_sample.is_empty() {
            if let Some(msg) = item
                .get("errors")
                .and_then(|e| e.as_array())
                .and_then(|a| a.first())
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
            {
                *gql_err_sample = format!("avail_err: {msg}");
            }
        }
        let camps_opt = item
            .pointer("/data/channel/viewerDropCampaigns")
            .or_else(|| item.pointer("/data/user/viewerDropCampaigns"))
            .and_then(|v| v.as_array());
        let mut found_any = false;
        if let Some(camps) = camps_opt {
            for camp in camps {
                found_any = true;
                if let Some(gid) = camp
                    .pointer("/game/id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    if !game_art_map.contains_key(gid) {
                        missing_game_ids.push(gid.to_string());
                    }
                }
                raw_avail_camps.push(camp.clone());
            }
        }
        if !found_any {
            record_body_sample(req_body_sample, "avail", item);
        }
    }

    for res in progress_results {
        match res {
            Ok(items) => {
                batch_ok += 1;
                for item in &items {
                    collect_progress_item(
                        item,
                        &game_art_map,
                        &mut raw_progress_camps,
                        &mut restricted_ch_ids,
                        &mut missing_game_ids,
                        &mut gql_err_sample,
                        &mut req_body_sample,
                    );
                }
            }
            Err(e) => {
                if last_err.is_empty() {
                    last_err = format!("prog_batch: {e}");
                }
            }
        }
    }

    for res in avail_results {
        match res {
            Ok(items) => {
                avail_ok += 1;
                for item in &items {
                    collect_avail_item(
                        item,
                        &game_art_map,
                        &mut raw_avail_camps,
                        &mut missing_game_ids,
                        &mut gql_err_sample,
                        &mut req_body_sample,
                    );
                }
            }
            Err(e) => {
                if last_err.is_empty() {
                    last_err = format!("avail_batch: {e}");
                }
            }
        }
    }

    // Step 2C (Windows built-in `curl.exe` rescue): if `reqwest` yielded 0 campaigns on either
    // `avail_batch` or `prog_batch` (even with HTTP 200), retry the empty phase via `curl.exe -K -`
    // (empirically verified 10/10 on Superonline CG-NAT where `reqwest` got 0). Once `curl.exe`
    // rescues real campaigns, flip `PREFER_CURL_GQL = true` so Inventory/Miner/Claim/HLS use it too!
    let mut curl_fb_note = String::new();
    let need_curl_avail = raw_avail_camps.is_empty() && !used_curl_initially;
    let need_curl_prog = raw_progress_camps.is_empty() && !used_curl_initially;
    if need_curl_avail || need_curl_prog {
        let mut c_avail_ok: usize = 0;
        let mut c_prog_ok: usize = 0;
        let mut c_err = String::new();
        let avail_before = raw_avail_camps.len();
        let prog_before = raw_progress_camps.len();

        if need_curl_avail {
            let unauth_headers = make_android_unauth_headers();
            let curl_avail_res: Vec<std::result::Result<Vec<Value>, String>> =
                stream::iter(avail_batches.into_iter().map(|batch_items| {
                    let h = unauth_headers.clone();
                    async move { gql_curl_post_batch_detailed(&h, &batch_items, 25).await }
                }))
                .buffer_unordered(4)
                .collect()
                .await;

            for res in curl_avail_res {
                match res {
                    Ok(items) => {
                        c_avail_ok += 1;
                        for item in &items {
                            collect_avail_item(
                                item,
                                &game_art_map,
                                &mut raw_avail_camps,
                                &mut missing_game_ids,
                                &mut gql_err_sample,
                                &mut req_body_sample,
                            );
                        }
                    }
                    Err(e) => {
                        if c_err.is_empty() {
                            c_err = e;
                        }
                    }
                }
            }
        }

        if need_curl_prog {
            let auth_headers = make_gql_headers(ctx, Some(ANDROID_CLIENT_ID), None);
            let curl_prog_res: Vec<std::result::Result<Vec<Value>, String>> =
                stream::iter(prog_batches.into_iter().map(|batch_items| {
                    let h = auth_headers.clone();
                    async move { gql_curl_post_batch_detailed(&h, &batch_items, 25).await }
                }))
                .buffer_unordered(4)
                .collect()
                .await;

            for res in curl_prog_res {
                match res {
                    Ok(items) => {
                        c_prog_ok += 1;
                        for item in &items {
                            collect_progress_item(
                                item,
                                &game_art_map,
                                &mut raw_progress_camps,
                                &mut restricted_ch_ids,
                                &mut missing_game_ids,
                                &mut gql_err_sample,
                                &mut req_body_sample,
                            );
                        }
                    }
                    Err(e) => {
                        if c_err.is_empty() {
                            c_err = e;
                        }
                    }
                }
            }
        }

        let rescued_avail = raw_avail_camps.len().saturating_sub(avail_before);
        let rescued_prog = raw_progress_camps.len().saturating_sub(prog_before);
        if rescued_avail > 0 || rescued_prog > 0 {
            PREFER_CURL_GQL.store(true, Ordering::Relaxed);
        }
        curl_fb_note = if c_err.is_empty() {
            format!(
                ", curl_fb=avail:{c_avail_ok}/{avail_total}({rescued_avail}),prog:{c_prog_ok}/{batch_total}({rescued_prog})"
            )
        } else {
            format!(
                ", curl_fb=avail:{c_avail_ok}/{avail_total}({rescued_avail}),prog:{c_prog_ok}/{batch_total}({rescued_prog}),curl_err={c_err}"
            )
        };
    }

    // Step 2D (Single-object last-resort fallback): if all batch attempts returned 0 campaigns,
    // probe the top 50 channels with individual single-object `DropsHighlightService_AvailableDrops`.
    let mut single_ok: usize = 0;
    let mut single_total: usize = 0;
    if raw_progress_camps.is_empty() && raw_avail_camps.is_empty() {
        let probe_ids: Vec<String> = channel_ids.iter().take(50).cloned().collect();
        single_total = probe_ids.len();
        let single_results: Vec<Option<Value>> =
            stream::iter(probe_ids.into_iter().map(|cid| async move {
                let payload = json!({
                    "operationName": "DropsHighlightService_AvailableDrops",
                    "variables": { "channelID": cid },
                    "extensions": {
                        "persistedQuery": {
                            "version": 1,
                            "sha256Hash": PQ_AVAILABLE_DROPS
                        }
                    }
                });
                gql_public_post(http, &payload).await
            }))
            .buffer_unordered(6)
            .collect()
            .await;

        for item_opt in single_results {
            if let Some(item) = item_opt {
                single_ok += 1;
                collect_avail_item(
                    &item,
                    &game_art_map,
                    &mut raw_avail_camps,
                    &mut missing_game_ids,
                    &mut gql_err_sample,
                    &mut req_body_sample,
                );
            }
        }
    }

    // Step 3: Batch-resolve restricted channel IDs -> logins & missing boxArtURLs via Helix REST!
    let (channel_login_map, extra_art_map) = tokio::join!(
        helix_resolve_user_logins(http, ctx, &restricted_ch_ids),
        helix_lookup_games_by_ids(http, ctx, &missing_game_ids)
    );
    for (k, v) in extra_art_map {
        game_art_map.entry(k).or_insert(v);
    }

    let mut by_id: HashMap<String, Value> = HashMap::new();

    // Insert unauth AvailableDrops campaigns first (verified working on Superonline!)
    for raw_camp in &raw_avail_camps {
        let Some(norm) = normalize_available_drops_campaign(raw_camp, &game_art_map) else {
            continue;
        };
        let Some(id) = norm
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let id_str = id.to_string();
        if let Some(existing) = by_id.remove(&id_str) {
            by_id.insert(id_str, merge_campaign_values(existing, norm));
        } else {
            by_id.insert(id_str, norm);
        }
    }

    // Overlay DropChannelCampaignsProgress (adds per-user CLAIMED/progress + completed campaigns!)
    for raw_camp in &raw_progress_camps {
        let Some(norm) = normalize_channel_progress_campaign(
            raw_camp,
            &ctx.user_id,
            &game_art_map,
            &channel_login_map,
        ) else {
            continue;
        };
        let Some(id) = norm
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let id_str = id.to_string();
        if let Some(existing) = by_id.remove(&id_str) {
            by_id.insert(id_str, merge_campaign_values(existing, norm));
        } else {
            by_id.insert(id_str, norm);
        }
    }

    let merged_len = by_id.len();
    let err_note = if !gql_err_sample.is_empty() {
        gql_err_sample
    } else if !last_err.is_empty() {
        last_err
    } else {
        "none".to_string()
    };
    let sample_note = if merged_len == 0 || !curl_fb_note.is_empty() {
        if req_body_sample.is_empty() {
            String::new()
        } else {
            format!(", sample={req_body_sample}")
        }
    } else {
        String::new()
    };
    let transport = if PREFER_CURL_GQL.load(Ordering::Relaxed) {
        "curl"
    } else {
        "reqwest"
    };
    let diag = format!(
        "transport={transport}, helix_games={helix_games_count}, streams={streams_ok}/{streams_total}, ch={}, prog_batch={batch_ok}/{batch_total} ({}), avail_batch={avail_ok}/{avail_total} ({}){curl_fb_note}, single={single_ok}/{single_total}, merged={merged_len}, err={err_note}{sample_note}",
        channel_ids.len(),
        raw_progress_camps.len(),
        raw_avail_camps.len(),
    );
    (by_id.into_values().collect(), diag)
}

pub async fn fetch_directory_active_campaigns_raw(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
) -> Vec<Value> {
    fetch_directory_active_campaigns_raw_diag(http, ctx).await.0
}

/// Directly fetches active drop campaigns (with full `timeBasedDrops`, `boxArtURL`, `allow.channels`,
/// AND live per-user `self.isClaimed` / `self.currentMinutesWatched`) for a specific live channel ID,
/// using Persisted `DropChannelCampaignsProgress` + Helix metadata backfill (zero inline GQL needed!).
pub async fn fetch_channel_campaigns_raw(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    channel_id: &str,
) -> Vec<Value> {
    if channel_id.trim().is_empty() {
        return Vec::new();
    }

    let avail_payload = json!({
        "operationName": "DropsHighlightService_AvailableDrops",
        "variables": { "channelID": channel_id },
        "extensions": {
            "persistedQuery": {
                "version": 1,
                "sha256Hash": PQ_AVAILABLE_DROPS
            }
        }
    });

    let (progress_res, avail_res) = tokio::join!(
        gql_persisted(
            http,
            ctx,
            "DropChannelCampaignsProgress",
            DROP_CHANNEL_PROGRESS_HASH,
            json!({ "channelID": channel_id }),
            Some(ANDROID_CLIENT_ID),
        ),
        gql_public_post(http, &avail_payload)
    );

    let mut by_id: HashMap<String, Value> = HashMap::new();
    let mut game_ids: Vec<String> = Vec::new();
    let mut ch_ids: Vec<String> = Vec::new();

    if let Some(camps) = avail_res
        .as_ref()
        .and_then(|r| {
            r.pointer("/data/channel/viewerDropCampaigns")
                .or_else(|| r.pointer("/data/user/viewerDropCampaigns"))
        })
        .and_then(|v| v.as_array())
    {
        for raw_camp in camps {
            if let Some(gid) = raw_camp
                .pointer("/game/id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                game_ids.push(gid.to_string());
            }
        }
    }

    if let Some(camps) = progress_res
        .as_ref()
        .and_then(|r| r.pointer("/data/channelDropCampaignsProgress"))
        .and_then(|v| v.as_array())
    {
        for raw_camp in camps {
            if let Some(gid) = raw_camp
                .pointer("/game/id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                game_ids.push(gid.to_string());
            }
            if let Some(rgs) = raw_camp.get("rewardGroups").and_then(|v| v.as_array()) {
                for rg in rgs {
                    if let Some(chs) = rg
                        .pointer("/progressCriteria/channels")
                        .and_then(|v| v.as_array())
                    {
                        for ch in chs {
                            if let Some(cid) = ch
                                .get("id")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                            {
                                ch_ids.push(cid.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    let (game_art_map, channel_login_map) = tokio::join!(
        helix_lookup_games_by_ids(http, ctx, &game_ids),
        helix_resolve_user_logins(http, ctx, &ch_ids)
    );

    if let Some(camps) = avail_res
        .as_ref()
        .and_then(|r| {
            r.pointer("/data/channel/viewerDropCampaigns")
                .or_else(|| r.pointer("/data/user/viewerDropCampaigns"))
        })
        .and_then(|v| v.as_array())
    {
        for raw_camp in camps {
            let Some(norm) = normalize_available_drops_campaign(raw_camp, &game_art_map) else {
                continue;
            };
            let Some(id) = norm
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let id_str = id.to_string();
            if let Some(existing) = by_id.remove(&id_str) {
                by_id.insert(id_str, merge_campaign_values(existing, norm));
            } else {
                by_id.insert(id_str, norm);
            }
        }
    }

    if let Some(camps) = progress_res
        .as_ref()
        .and_then(|r| r.pointer("/data/channelDropCampaignsProgress"))
        .and_then(|v| v.as_array())
    {
        for raw_camp in camps {
            let Some(norm) = normalize_channel_progress_campaign(
                raw_camp,
                &ctx.user_id,
                &game_art_map,
                &channel_login_map,
            ) else {
                continue;
            };
            let Some(id) = norm
                .get("id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let id_str = id.to_string();
            if let Some(existing) = by_id.remove(&id_str) {
                by_id.insert(id_str, merge_campaign_values(existing, norm));
            } else {
                by_id.insert(id_str, norm);
            }
        }
    }

    if !by_id.is_empty() {
        return by_id.into_values().collect();
    }

    // Fallback: inline `channel.viewerDropCampaigns` if DropChannelCampaignsProgress returned nothing
    let pub_payload = json!({
        "query": r#"query($id: ID!) {
            channel(id: $id) {
                viewerDropCampaigns {
                    id name status startAt endAt
                    game { id name displayName boxArtURL(width: 285, height: 380) }
                    allow { channels { id name } }
                    timeBasedDrops {
                        id name requiredMinutesWatched requiredSubs
                        benefitEdges { benefit { name imageAssetURL } }
                    }
                }
            }
        }"#,
        "variables": { "id": channel_id }
    });
    let extract_vdc = |res: &Value| -> Vec<Value> {
        res.pointer("/data/channel/viewerDropCampaigns")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter(|c| c.get("status").and_then(|v| v.as_str()) == Some("ACTIVE"))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    };
    if let Some(res) = gql_post(http, ctx, &pub_payload, Some(ANDROID_CLIENT_ID), None).await {
        let camps = extract_vdc(&res);
        if !camps.is_empty() {
            return camps;
        }
    }
    if let Some(res_pub) = gql_public_post(http, &pub_payload).await {
        return extract_vdc(&res_pub);
    }
    Vec::new()
}

/// Fetches all raw dropCampaigns along with a compact diagnostic string describing which path succeeded/failed.
pub async fn fetch_all_campaigns_raw_diag(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
) -> (Vec<Value>, String) {
    let has_drop_details = |camps: &[Value]| -> bool {
        camps.iter().any(|c| {
            c.get("timeBasedDrops")
                .and_then(|v| v.as_array())
                .is_some_and(|a| !a.is_empty())
        })
    };

    if ctx.client_id != DEVICE_CLIENT_ID {
        let payload = json!({
            "query": "query { currentUser { dropCampaigns { id name status startAt endAt game { id name displayName boxArtURL } allow { channels { id name } } timeBasedDrops { id name requiredMinutesWatched requiredSubs benefitEdges { benefit { name imageAssetURL } } self { isClaimed currentMinutesWatched dropInstanceID } } } } }"
        });
        if let Some(res) = gql_post(http, ctx, &payload, None, None).await {
            if let Some(camps) = res
                .pointer("/data/currentUser/dropCampaigns")
                .and_then(|v| v.as_array())
            {
                if !camps.is_empty() && has_drop_details(camps) {
                    return (
                        camps.clone(),
                        format!("source=currentUser.dropCampaigns, count={}", camps.len()),
                    );
                }
            }
        }

        if let Some(res_pq) = gql_persisted(
            http,
            ctx,
            "ViewerDropsDashboard",
            PQ_VIEWER_DROPS_DASHBOARD,
            json!({"fetchRewardCampaigns": false}),
            Some(ANDROID_CLIENT_ID),
        )
        .await
        {
            if let Some(camps) = res_pq
                .pointer("/data/currentUser/dropCampaigns")
                .and_then(|v| v.as_array())
            {
                if !camps.is_empty() && has_drop_details(camps) {
                    return (
                        camps.clone(),
                        format!("source=ViewerDropsDashboard, count={}", camps.len()),
                    );
                }
            }
        }
    }

    fetch_directory_active_campaigns_raw_diag(http, ctx).await
}

pub async fn fetch_all_campaigns_raw(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
) -> Vec<Value> {
    fetch_all_campaigns_raw_diag(http, ctx).await.0
}

/// Fetches user's Inventory (`dropCampaignsInProgress` + `gameEventDrops`).
pub async fn fetch_inventory_raw(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
) -> (Vec<Value>, Vec<Value>) {
    if let Some(res) = gql_persisted(
        http,
        ctx,
        "Inventory",
        PQ_INVENTORY,
        json!({"fetchRewardCampaigns": false}),
        Some(ANDROID_CLIENT_ID),
    )
    .await
    {
        if let Some(inv) = res.pointer("/data/currentUser/inventory") {
            let awarded = inv
                .get("gameEventDrops")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if let Some(camps) = inv.get("dropCampaignsInProgress").and_then(|v| v.as_array()) {
                return (camps.clone(), awarded);
            }
        }
    }

    let payload = json!({
        "query": "query { currentUser { inventory { dropCampaignsInProgress { id name endAt game { id name displayName boxArtURL } timeBasedDrops { id name requiredMinutesWatched requiredSubs benefitEdges { benefit { name imageAssetURL } } self { currentMinutesWatched isClaimed dropInstanceID } } } gameEventDrops { id name imageURL lastAwardedAt game { name displayName } } } } }"
    });
    if let Some(res_fb) = gql_post(http, ctx, &payload, Some(ANDROID_CLIENT_ID), None).await {
        if let Some(inv) = res_fb.pointer("/data/currentUser/inventory") {
            let camps = inv
                .get("dropCampaignsInProgress")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let awarded = inv
                .get("gameEventDrops")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            return (camps, awarded);
        }
    }

    (Vec::new(), Vec::new())
}

pub fn extract_awarded_names(awarded_raw: &[Value]) -> HashSet<String> {
    let mut out = HashSet::new();
    for a in awarded_raw {
        if let Some(name) = a.get("name").and_then(|v| v.as_str()) {
            let norm = normalize_name(name);
            if !norm.is_empty() {
                out.insert(norm);
            }
        }
    }
    out
}

pub async fn fetch_campaign_details_channels(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    campaign_id: &str,
) -> Vec<String> {
    let ch_login = if ctx.login.is_empty() {
        "shroud"
    } else {
        ctx.login.as_str()
    };
    if let Some(det) = gql_persisted(
        http,
        ctx,
        "DropCampaignDetails",
        PQ_CAMPAIGN_DETAILS,
        json!({ "channelLogin": ch_login, "dropID": campaign_id }),
        Some(ANDROID_CLIENT_ID),
    )
    .await
    {
        if let Some(arr) = det
            .pointer("/data/user/dropCampaign/allow/channels")
            .and_then(|v| v.as_array())
        {
            return arr
                .iter()
                .filter_map(|ch| ch.get("name").and_then(|v| v.as_str()))
                .map(|s| s.to_lowercase())
                .collect();
        }
    }
    Vec::new()
}

pub async fn get_stream_info(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    login: &str,
) -> Option<StreamInfo> {
    if let Some(res) = gql_persisted(
        http,
        ctx,
        "VideoPlayerStreamInfoOverlayChannel",
        PQ_STREAM_INFO,
        json!({ "channel": login }),
        Some(ANDROID_CLIENT_ID),
    )
    .await
    {
        if let Some(u) = res.pointer("/data/user") {
            if let Some(stream) = u.get("stream").filter(|s| !s.is_null()) {
                let ch_id = u.get("id").and_then(|v| v.as_str())?.to_string();
                let br_id = stream.get("id").and_then(|v| v.as_str())?.to_string();
                let g = stream
                    .get("game")
                    .filter(|v| !v.is_null())
                    .or_else(|| u.pointer("/broadcastSettings/game"))
                    .unwrap_or(&Value::Null);
                let game_name = g
                    .get("name")
                    .or_else(|| g.get("displayName"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let game_id = g
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                return Some(StreamInfo {
                    channel_id: ch_id,
                    broadcast_id: br_id,
                    game_name,
                    game_id,
                });
            }
        }
    }

    // 2. Official Helix REST API fallback (`GET /helix/streams?user_login=...`, zero inline GQL)
    let clean_login = login.trim().to_lowercase();
    if !clean_login.is_empty() {
        let qs = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("user_login", &clean_login)
            .finish();
        if let Some(res_h) = helix_get(http, ctx, &format!("/streams?{qs}")).await {
            if let Some(st) = res_h
                .get("data")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
            {
                if let (Some(ch_id), Some(br_id)) = (
                    st.get("user_id").and_then(|v| v.as_str()),
                    st.get("id").and_then(|v| v.as_str()),
                ) {
                    return Some(StreamInfo {
                        channel_id: ch_id.to_string(),
                        broadcast_id: br_id.to_string(),
                        game_name: st
                            .get("game_name")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        game_id: st
                            .get("game_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    });
                }
            }
        }
    }

    // 3. Inline GQL fallback
    let payload = json!({
        "query": "query($login: String!) { user(login: $login) { id broadcastSettings { game { id name displayName } } stream { id game { id name } } } }",
        "variables": { "login": login }
    });
    let parse_user = |res: &Value| -> Option<StreamInfo> {
        let u = res.pointer("/data/user").filter(|v| !v.is_null())?;
        let stream = u.get("stream").filter(|s| !s.is_null())?;
        let ch_id = u.get("id").and_then(|v| v.as_str())?.to_string();
        let br_id = stream.get("id").and_then(|v| v.as_str())?.to_string();
        let g = stream
            .get("game")
            .filter(|v| !v.is_null())
            .or_else(|| u.pointer("/broadcastSettings/game"))
            .unwrap_or(&Value::Null);
        let game_name = g
            .get("name")
            .or_else(|| g.get("displayName"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let game_id = g
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Some(StreamInfo {
            channel_id: ch_id,
            broadcast_id: br_id,
            game_name,
            game_id,
        })
    };
    if let Some(res_fb) = gql_post(http, ctx, &payload, None, None).await {
        if let Some(info) = parse_user(&res_fb) {
            return Some(info);
        }
    }
    if let Some(res_pub) = gql_public_post(http, &payload).await {
        if let Some(info) = parse_user(&res_pub) {
            return Some(info);
        }
    }

    None
}

pub async fn check_channel_has_drops(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    channel_id: &str,
    target_game: &str,
) -> bool {
    let check_camps = |camps: &[Value]| -> bool {
        if target_game.is_empty() || target_game.to_uppercase().contains("SPECIAL EVENT") {
            return camps.iter().any(|c| {
                let st = c.get("status").and_then(|v| v.as_str());
                st.is_none() || st == Some("ACTIVE")
            });
        }
        camps.iter().any(|c| {
            let st = c.get("status").and_then(|v| v.as_str());
            if st.is_some() && st != Some("ACTIVE") {
                return false;
            }
            let g_name = c
                .pointer("/game/displayName")
                .or_else(|| c.pointer("/game/name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let c_name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
            name_matches(target_game, g_name) || name_matches(target_game, c_name)
        })
    };

    // 1. Primary: Unauthenticated `DropsHighlightService_AvailableDrops` via `ANDROID_CLIENT_ID`
    // (proven HTTP 200 with full campaigns even on strict CG-NAT ISPs like Superonline!).
    let avail_payload = json!({
        "operationName": "DropsHighlightService_AvailableDrops",
        "variables": { "channelID": channel_id },
        "extensions": {
            "persistedQuery": {
                "version": 1,
                "sha256Hash": PQ_AVAILABLE_DROPS
            }
        }
    });
    if let Some(res_unauth) = gql_public_post(http, &avail_payload).await {
        let ch_data = res_unauth
            .pointer("/data/channel")
            .filter(|v| !v.is_null())
            .or_else(|| res_unauth.pointer("/data/user"));
        if let Some(camps) = ch_data
            .and_then(|v| v.get("viewerDropCampaigns"))
            .and_then(|v| v.as_array())
        {
            if check_camps(camps) {
                return true;
            }
        }
    }

    // 2. Authenticated `DropChannelCampaignsProgress` via `ANDROID_CLIENT_ID`
    if let Some(res_prog) = gql_persisted(
        http,
        ctx,
        "DropChannelCampaignsProgress",
        DROP_CHANNEL_PROGRESS_HASH,
        json!({ "channelID": channel_id }),
        Some(ANDROID_CLIENT_ID),
    )
    .await
    {
        if let Some(camps) = res_prog
            .pointer("/data/channelDropCampaignsProgress")
            .and_then(|v| v.as_array())
        {
            if check_camps(camps) {
                return true;
            }
        }
    }

    // 3. Authenticated `DropsHighlightService_AvailableDrops`
    if let Some(res) = gql_persisted(
        http,
        ctx,
        "DropsHighlightService_AvailableDrops",
        PQ_AVAILABLE_DROPS,
        json!({ "channelID": channel_id }),
        Some(ANDROID_CLIENT_ID),
    )
    .await
    {
        let ch_data = res
            .pointer("/data/channel")
            .filter(|v| !v.is_null())
            .or_else(|| res.pointer("/data/user"));
        if let Some(camps) = ch_data
            .and_then(|v| v.get("viewerDropCampaigns"))
            .and_then(|v| v.as_array())
        {
            if check_camps(camps) {
                return true;
            }
        }
    }

    let payload = json!({
        "query": "query($channelID: ID!) { channel(id: $channelID) { id viewerDropCampaigns { id name status game { name displayName } } } }",
        "variables": { "channelID": channel_id }
    });
    if let Some(res_inline) = gql_post(http, ctx, &payload, Some(ANDROID_CLIENT_ID), None).await {
        if let Some(camps) = res_inline
            .pointer("/data/channel/viewerDropCampaigns")
            .and_then(|v| v.as_array())
        {
            if check_camps(camps) {
                return true;
            }
        }
    }

    // Public Web GQL fallback
    if let Some(res_pub) = gql_public_post(http, &payload).await {
        if let Some(camps) = res_pub
            .pointer("/data/channel/viewerDropCampaigns")
            .and_then(|v| v.as_array())
        {
            return check_camps(camps);
        }
    }

    false
}

pub async fn init_session(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    channel_login: &str,
    channel_id: Option<&str>,
) -> Option<SessionDropProgress> {
    let mut vars = json!({ "channelLogin": channel_login });
    if let Some(cid) = channel_id.filter(|s| !s.is_empty()) {
        vars["channelID"] = json!(cid);
    }
    let res = gql_persisted(
        http,
        ctx,
        "DropCurrentSessionContext",
        PQ_DROP_CURRENT_SESSION,
        vars,
        Some(ANDROID_CLIENT_ID),
    )
    .await?;
    let s = res.pointer("/data/currentUser/dropCurrentSession")?;
    if s.is_null() {
        return None;
    }
    Some(SessionDropProgress {
        current_minutes: s
            .get("currentMinutesWatched")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32,
        required_minutes: s
            .get("requiredMinutesWatched")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32,
        drop_id: s
            .get("dropID")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        game_name: s
            .pointer("/game/displayName")
            .or_else(|| s.pointer("/game/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    })
}

pub async fn get_channel_progress_minutes(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    channel_id: &str,
    target_game: &str,
) -> u32 {
    let Some(res) = gql_persisted(
        http,
        ctx,
        "DropChannelCampaignsProgress",
        DROP_CHANNEL_PROGRESS_HASH,
        json!({ "channelID": channel_id }),
        None,
    )
    .await
    else {
        return 0;
    };

    let Some(campaigns) = res
        .pointer("/data/channelDropCampaignsProgress")
        .and_then(|v| v.as_array())
    else {
        return 0;
    };

    let target_upper = target_game.to_uppercase();
    let mut best = 0u32;

    for camp in campaigns {
        let game_name = camp
            .pointer("/game/displayName")
            .or_else(|| camp.pointer("/game/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_uppercase();
        let camp_name = camp
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_uppercase();

        let matched = game_name.contains(&target_upper)
            || camp_name.contains(&target_upper)
            || game_name.contains("SPECIAL EVENT")
            || game_name.contains("ESPORT")
            || camp_name.contains("CHAMPIONSHIP")
            || camp_name.contains("TWITCH RIVALS");
        if !matched {
            continue;
        }

        if let Some(groups) = camp.get("rewardGroups").and_then(|v| v.as_array()) {
            for rg in groups {
                if rg.pointer("/progressCriteria/requirementType").and_then(|v| v.as_str())
                    == Some("SUBS")
                {
                    continue;
                }
                let cur = rg
                    .pointer("/self/currentMinutesWatched")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32;
                if cur > best {
                    best = cur;
                }
            }
        }
    }

    best
}

pub async fn claim_drop(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    drop_instance_id: &str,
) -> ClaimResult {
    // 1. Persisted query: DropsPage_ClaimDropRewards
    if let Some(res) = gql_persisted(
        http,
        ctx,
        "DropsPage_ClaimDropRewards",
        PQ_CLAIM_DROP,
        json!({ "input": { "dropInstanceID": drop_instance_id } }),
        Some(ANDROID_CLIENT_ID),
    )
    .await
    {
        if let Some(errors) = res.get("errors").and_then(|v| v.as_array()) {
            let err_str = errors
                .first()
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
                .unwrap_or("")
                .to_lowercase();
            if err_str.contains("already claimed") {
                return ClaimResult::AlreadyClaimed;
            }
        } else if let Some(status) = res
            .pointer("/data/claimDropRewards/status")
            .and_then(|v| v.as_str())
        {
            if status == "ELIGIBLE_FOR_ALL" || status == "SUCCESS" {
                return ClaimResult::Claimed;
            }
            if status == "DROP_INSTANCE_ALREADY_CLAIMED" {
                return ClaimResult::AlreadyClaimed;
            }
        }
    }

    // 2. Fallback inline mutation
    let payload = json!({
        "operationName": "ClaimDrop",
        "query": "mutation ClaimDrop($input: ClaimDropRewardsInput!) { claimDropRewards(input: $input) { status } }",
        "variables": { "input": { "dropInstanceID": drop_instance_id } }
    });
    if let Some(res_fb) = gql_post(http, ctx, &payload, Some(ANDROID_CLIENT_ID), None).await {
        if let Some(errors) = res_fb.get("errors").and_then(|v| v.as_array()) {
            let err_str = errors
                .first()
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
                .unwrap_or("")
                .to_lowercase();
            if err_str.contains("already claimed") {
                return ClaimResult::AlreadyClaimed;
            }
            return ClaimResult::Failed;
        }
        if let Some(status) = res_fb
            .pointer("/data/claimDropRewards/status")
            .and_then(|v| v.as_str())
        {
            if status == "ELIGIBLE_FOR_ALL" || status == "SUCCESS" {
                return ClaimResult::Claimed;
            }
            if status == "DROP_INSTANCE_ALREADY_CLAIMED" {
                return ClaimResult::AlreadyClaimed;
            }
        }
        return ClaimResult::Failed;
    }

    ClaimResult::Failed
}

/// Batch checks `candidate_logins` for live streams and Drops tag.
/// Uses official Helix REST API (`GET /helix/streams?user_login=...`, up to 100 logins/call,
/// zero inline GQL!) first, falling back to inline GQL only if Helix is unavailable.
pub async fn batch_check_live_channels(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    candidate_logins: &[String],
) -> Vec<(String, String, bool)> {
    let clean_logins: Vec<String> = candidate_logins
        .iter()
        .map(|l| {
            l.trim()
                .to_lowercase()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .collect();
    if clean_logins.is_empty() {
        return Vec::new();
    }

    // 1. Primary: Official Helix REST API (`GET /helix/streams?user_login=...`, chunks of 100)
    let mut helix_ok = false;
    let mut helix_live: Vec<(String, String, bool)> = Vec::new();
    for chunk in clean_logins.chunks(100) {
        let path = {
            let mut ser = url::form_urlencoded::Serializer::new(String::new());
            for login in chunk {
                ser.append_pair("user_login", login);
            }
            ser.append_pair("first", "100");
            format!("/streams?{}", ser.finish())
        };
        if let Some(res) = helix_get(http, ctx, &path).await {
            if let Some(arr) = res.get("data").and_then(|v| v.as_array()) {
                helix_ok = true;
                for st in arr {
                    let Some(login_name) = st.get("user_login").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let ch_id = st
                        .get("user_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let has_tag = helix_stream_has_drops_tag(st);
                    helix_live.push((login_name.to_string(), ch_id, has_tag));
                }
            }
        }
    }
    if helix_ok {
        return helix_live;
    }

    // 2. Fallback: inline GQL batch
    let mut live_allowed: Vec<(String, String, bool)> = Vec::new();
    for chunk in clean_logins.chunks(10) {
        let mut aliases = String::new();
        for (idx, clean_login) in chunk.iter().enumerate() {
            aliases.push_str(&format!(
                "u_{idx}: user(login: \"{clean_login}\") {{ id login stream {{ id tags {{ id }} }} }}\n"
            ));
        }
        if aliases.is_empty() {
            continue;
        }
        let payload = json!({
            "query": format!("query {{ {aliases} }}"),
            "variables": {}
        });
        let res_opt = match gql_post(http, ctx, &payload, None, None).await {
            Some(v) if v.get("data").and_then(|d| d.as_object()).is_some() => Some(v),
            _ => gql_public_post(http, &payload).await,
        };
        let Some(res) = res_opt else {
            continue;
        };
        let Some(data_map) = res.get("data").and_then(|v| v.as_object()) else {
            continue;
        };
        for val in data_map.values() {
            if val.is_null() {
                continue;
            }
            let Some(stream) = val.get("stream").filter(|s| !s.is_null()) else {
                continue;
            };
            let Some(login_name) = val.get("login").and_then(|v| v.as_str()) else {
                continue;
            };
            let ch_id = val
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let has_tag = stream
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|tags| {
                    tags.iter()
                        .any(|t| t.get("id").and_then(|v| v.as_str()) == Some(DROP_TAG_ID))
                })
                .unwrap_or(false);
            live_allowed.push((login_name.to_string(), ch_id, has_tag));
        }
    }
    live_allowed
}

/// Fetches top live streams for a game sorted by Drops tag first, then viewers descending.
/// Uses official Helix REST API (`GET /helix/games` + `GET /helix/streams`, zero inline GQL!)
/// first, falling back to inline GQL only if Helix fails.
pub async fn fetch_game_streams(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    game_name: &str,
    blacklisted: &HashSet<String>,
) -> Vec<(String, String, bool, u64)> {
    // 1. Primary: Official Helix REST API (works even when inline GQL is shadow-blocked!)
    if let Some((game_id, _, _)) = helix_lookup_game(http, ctx, game_name).await {
        if !game_id.is_empty() {
            let qs = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("game_id", &game_id)
                .append_pair("first", "100")
                .finish();
            if let Some(res) = helix_get(http, ctx, &format!("/streams?{qs}")).await {
                if let Some(arr) = res.get("data").and_then(|v| v.as_array()) {
                    let mut streams: Vec<(String, String, bool, u64)> = Vec::new();
                    for st in arr {
                        let Some(login) = st.get("user_login").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        if blacklisted.contains(&login.to_lowercase()) {
                            continue;
                        }
                        let ch_id = st
                            .get("user_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let viewers = st
                            .get("viewer_count")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0);
                        let has_tag = helix_stream_has_drops_tag(st);
                        streams.push((login.to_string(), ch_id, has_tag, viewers));
                    }
                    if !streams.is_empty() {
                        streams.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| b.3.cmp(&a.3)));
                        return streams;
                    }
                }
            }
        }
    }

    // 2. Fallback: inline GQL
    let payload = json!({
        "query": "query($game: String!) { game(name: $game) { streams(first: 100) { edges { node { broadcaster { login id } viewersCount tags { id } } } } } }",
        "variables": { "game": game_name }
    });
    let res_opt = match gql_post(http, ctx, &payload, None, None).await {
        Some(v) if v.pointer("/data/game/streams/edges").and_then(|e| e.as_array()).is_some() => Some(v),
        _ => gql_public_post(http, &payload).await,
    };
    let Some(res) = res_opt else {
        return Vec::new();
    };
    let Some(edges) = res
        .pointer("/data/game/streams/edges")
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };

    let mut streams: Vec<(String, String, bool, u64)> = Vec::new();
    for edge in edges {
        let Some(node) = edge.get("node") else {
            continue;
        };
        let Some(login) = node
            .pointer("/broadcaster/login")
            .and_then(|v| v.as_str())
        else {
            continue;
        };
        if blacklisted.contains(&login.to_lowercase()) {
            continue;
        }
        let ch_id = node
            .pointer("/broadcaster/id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let viewers = node
            .get("viewersCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let has_tag = node
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|tags| {
                tags.iter()
                    .any(|t| t.get("id").and_then(|v| v.as_str()) == Some(DROP_TAG_ID))
            })
            .unwrap_or(false);
        streams.push((login.to_string(), ch_id, has_tag, viewers));
    }

    streams.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| b.3.cmp(&a.3)));
    streams
}

/// Extracts `beacon_url` / `spade_url` from Twitch HTML or settings.js without regex crate.
pub fn extract_spade_url_from_text(text: &str) -> Option<String> {
    for needle in [
        "\"beacon_url\"",
        "\"beaconurl\"",
        "\"spade_url\"",
        "\"spadeurl\"",
    ] {
        let mut search_start = 0;
        while let Some(pos) = text[search_start..].find(needle) {
            let abs = search_start + pos + needle.len();
            let rest = &text[abs..];
            if let Some(colon) = rest.find(':') {
                let after_colon = rest[colon + 1..].trim_start();
                if let Some(stripped) = after_colon.strip_prefix('"') {
                    if let Some(end_q) = stripped.find('"') {
                        let candidate = &stripped[..end_q];
                        if candidate.starts_with("https://")
                            && candidate.len() > 10
                            && candidate
                                .chars()
                                .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '/' | '.' | '-' | '_'))
                        {
                            return Some(candidate.to_string());
                        }
                    }
                }
            }
            search_start = abs;
        }
    }
    None
}

pub fn extract_settings_js_url(html: &str) -> Option<String> {
    let mut search_start = 0;
    while let Some(pos) = html[search_start..].find("/config/settings.") {
        let abs = search_start + pos;
        let prefix = &html[..abs];
        if let Some(https_pos) = prefix.rfind("https://") {
            let tail = &html[https_pos..];
            if let Some(end_q) = tail.find('"') {
                let candidate = &tail[..end_q];
                if candidate.ends_with(".js") && candidate.contains("/config/settings.") {
                    return Some(candidate.to_string());
                }
            }
        }
        search_start = abs + 17;
    }
    None
}

pub async fn fetch_dynamic_spade_url(http: &reqwest::Client, channel_login: &str) -> String {
    let target = if channel_login.is_empty() {
        "shroud"
    } else {
        channel_login
    };
    if let Ok(resp) = http
        .get(format!("https://www.twitch.tv/{target}"))
        .header("User-Agent", TRACK_UA)
        .timeout(Duration::from_secs(8))
        .send()
        .await
    {
        if let Ok(html) = resp.text().await {
            if let Some(url) = extract_spade_url_from_text(&html) {
                return url;
            }
            if let Some(settings_url) = extract_settings_js_url(&html) {
                if let Ok(js_resp) = http
                    .get(&settings_url)
                    .header("User-Agent", TRACK_UA)
                    .timeout(Duration::from_secs(8))
                    .send()
                    .await
                {
                    if let Ok(js) = js_resp.text().await {
                        if let Some(url) = extract_spade_url_from_text(&js) {
                            return url;
                        }
                    }
                }
            }
        }
    }
    TWITCH_TRACK_URL.to_string()
}

/// Sends `minute-watched` telemetry ping (matching umut.py WatchRequest).
pub async fn send_minute_watched(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    track_url: &str,
    channel_login: &str,
    channel_id: &str,
    broadcast_id: &str,
    game_name: &str,
    game_id: &str,
) -> bool {
    let user_id_num: i64 = ctx.user_id.parse().unwrap_or(0);
    let client_time = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let events = json!([{
        "event": "minute-watched",
        "properties": {
            "broadcast_id": broadcast_id,
            "channel_id": channel_id,
            "channel": channel_login,
            "client_time": client_time,
            "game": game_name,
            "game_id": game_id,
            "hidden": false,
            "is_live": true,
            "live": true,
            "logged_in": true,
            "minutes_logged": 1,
            "muted": false,
            "player": "site",
            "user_id": user_id_num
        }
    }]);

    let Ok(raw) = serde_json::to_vec(&events) else {
        return false;
    };
    let b64_str = BASE64.encode(&raw);

    // 1. Primary: application/x-www-form-urlencoded `data=<url_encoded_b64>`
    let encoded: String = url::form_urlencoded::byte_serialize(b64_str.as_bytes()).collect();
    let form_body = format!("data={encoded}");
    let mut req = http
        .post(track_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("User-Agent", TRACK_UA)
        .header("Origin", "https://www.twitch.tv")
        .header("Referer", format!("https://www.twitch.tv/{channel_login}"))
        .timeout(Duration::from_secs(15))
        .body(form_body);
    if !ctx.device_id.is_empty() {
        req = req.header("X-Device-Id", &ctx.device_id);
    }

    if let Ok(resp) = req.send().await {
        let code = resp.status().as_u16();
        if code == 200 || code == 204 {
            return true;
        }
    }

    // 2. Fallback: Gzipped base64 plain text to primary + backup track hosts
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    if gz.write_all(&raw).is_ok() {
        if let Ok(compressed) = gz.finish() {
            let b64_comp = BASE64.encode(&compressed);
            for fallback in [track_url, TWITCH_TRACK_BACKUP, TWITCH_TRACK_TROWEL] {
                if let Ok(resp) = http
                    .post(fallback)
                    .header("Content-Type", "text/plain")
                    .timeout(Duration::from_secs(15))
                    .body(b64_comp.clone())
                    .send()
                    .await
                {
                    let code = resp.status().as_u16();
                    if code == 200 || code == 204 {
                        return true;
                    }
                }
            }
        }
    }

    false
}

/// Obtains lowest-quality / audio_only HLS playlist URL via PlaybackAccessToken + Usher.
pub async fn get_stream_playlist_url(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    channel_login: &str,
) -> Option<String> {
    let login_clean = channel_login.trim().to_lowercase();
    let payload = json!({
        "operationName": "PlaybackAccessToken",
        "variables": {
            "isLive": true,
            "isVod": false,
            "login": login_clean,
            "platform": "web",
            "playerType": "site",
            "vodID": ""
        },
        "extensions": {
            "persistedQuery": {
                "version": 1,
                "sha256Hash": PQ_PLAYBACK_ACCESS_TOKEN
            }
        }
    });

    let primary_cid = effective_client_id(&ctx.client_id, None);
    let mut client_ids: Vec<&str> = vec![primary_cid.as_str()];
    if primary_cid != WEB_CLIENT_ID {
        client_ids.push(WEB_CLIENT_ID);
    }

    let mut sig_val: Option<(String, String, &str)> = None;
    for cid in client_ids {
        let Some(body) = gql_post(http, ctx, &payload, Some(cid), None).await else {
            continue;
        };
        if let Some(tok) = body.pointer("/data/streamPlaybackAccessToken") {
            if let (Some(sig), Some(val)) = (
                tok.get("signature").and_then(|v| v.as_str()),
                tok.get("value").and_then(|v| v.as_str()),
            ) {
                sig_val = Some((sig.to_string(), val.to_string(), cid));
                break;
            }
        }
    }
    let (sig, val, used_cid) = sig_val?;

    let encoded_val: String = url::form_urlencoded::byte_serialize(val.as_bytes()).collect();
    let usher_url = format!(
        "https://usher.ttvnw.net/api/channel/hls/{login_clean}.m3u8?sig={sig}&token={encoded_val}&allow_source=true&allow_audio_only=true"
    );

    let mut u_req = http
        .get(&usher_url)
        .header("Client-Id", used_cid)
        .header("User-Agent", TRACK_UA)
        .timeout(Duration::from_secs(8));
    if !ctx.token.is_empty() {
        u_req = u_req.header("Authorization", format!("OAuth {}", ctx.token));
    }
    if !ctx.device_id.is_empty() {
        u_req = u_req.header("X-Device-Id", &ctx.device_id);
    }

    let u_resp = u_req.send().await.ok()?;
    if !u_resp.status().is_success() {
        return None;
    }
    let m3u8 = u_resp.text().await.ok()?;
    m3u8.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#') && line.contains(".m3u8"))
        .last()
        .map(str::to_string)
}

/// Fetches HLS playlist and sends 0-byte HEAD requests for unseen video segments (Oct 2026 rule).
pub async fn watch_hls_segments(
    http: &reqwest::Client,
    ctx: &TwitchAuthContext,
    channel_login: &str,
    state: &mut HlsWatchState,
) -> bool {
    if state.stream_url.is_none() {
        state.stream_url = get_stream_playlist_url(http, ctx, channel_login).await;
        if state.stream_url.is_none() {
            return false;
        }
    }

    let stream_url = state.stream_url.clone().unwrap_or_default();
    let resp = match http
        .get(&stream_url)
        .header("Client-Id", WEB_CLIENT_ID)
        .header("User-Agent", TRACK_UA)
        .timeout(Duration::from_secs(6))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => {
            state.stream_url = None;
            return false;
        }
    };

    let status = resp.status().as_u16();
    if matches!(status, 401 | 403 | 404) {
        state.stream_url = None;
        return false;
    }
    if status != 200 {
        return false;
    }

    let Ok(m3u8_text) = resp.text().await else {
        return false;
    };

    let base_url = url::Url::parse(&stream_url).ok();
    let mut new_segments: Vec<String> = Vec::new();
    for line in m3u8_text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let seg_url = if let Some(ref base) = base_url {
            base.join(line)
                .map(|u| u.to_string())
                .unwrap_or_else(|_| line.to_string())
        } else {
            line.to_string()
        };
        if !state.has_watched(&seg_url) {
            new_segments.push(seg_url);
        }
    }

    for seg_url in new_segments {
        if let Ok(hr) = http
            .head(&seg_url)
            .header("User-Agent", TRACK_UA)
            .header("Origin", "https://www.twitch.tv")
            .header("Referer", "https://www.twitch.tv/")
            .timeout(Duration::from_secs(4))
            .send()
            .await
        {
            let code = hr.status().as_u16();
            if code == 200 || code == 206 {
                state.record_segment(seg_url);
            }
        }
    }

    true
}

/// Evaluates game drop status combining Inventory + Active Drop Campaigns (mirrors umut.py).
pub fn parse_game_drop_status(
    game_name: &str,
    inventory_campaigns: &[Value],
    drop_campaigns: &[Value],
    claimed_ids: &HashSet<String>,
    awarded_names: &HashSet<String>,
) -> GameDropStatus {
    let mut in_inventory = false;
    let mut has_unclaimed_watchable = false;
    let mut has_in_progress = false;
    let mut has_active_campaign = false;
    let mut total_inv_watchable = 0usize;
    let mut total_camp_watchable = 0usize;
    let mut seen_claimed: HashSet<String> = claimed_ids.clone();

    // 1. Inventory in-progress campaigns
    for ic in inventory_campaigns {
        let g = ic
            .pointer("/game/displayName")
            .or_else(|| ic.pointer("/game/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !name_matches(game_name, g) {
            continue;
        }
        in_inventory = true;
        if let Some(drops) = ic.get("timeBasedDrops").and_then(|v| v.as_array()) {
            for d in drops {
                if !is_watchable_drop_json(d) {
                    continue;
                }
                total_inv_watchable += 1;
                let d_id = d.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let d_name = normalize_name(d.get("name").and_then(|v| v.as_str()).unwrap_or(""));
                let d_self = d.get("self").unwrap_or(&Value::Null);
                let mut is_claimed = d_self
                    .get("isClaimed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !is_claimed && !d_id.is_empty() && seen_claimed.contains(d_id) {
                    is_claimed = true;
                }
                if !is_claimed && !d_name.is_empty() && awarded_names.contains(&d_name) {
                    is_claimed = true;
                }
                if is_claimed {
                    if !d_id.is_empty() {
                        seen_claimed.insert(d_id.to_string());
                    }
                } else {
                    has_unclaimed_watchable = true;
                    if d_self
                        .get("currentMinutesWatched")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0)
                        > 0
                    {
                        has_in_progress = true;
                    }
                }
            }
        }
    }

    // 2. Global active drop campaigns
    for c in drop_campaigns {
        if c.get("status").and_then(|v| v.as_str()) != Some("ACTIVE") {
            continue;
        }
        let g = c
            .pointer("/game/displayName")
            .or_else(|| c.pointer("/game/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let cname = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if !name_matches(game_name, g) && !name_matches(game_name, cname) {
            continue;
        }
        has_active_campaign = true;
        if let Some(drops) = c.get("timeBasedDrops").and_then(|v| v.as_array()) {
            for d in drops {
                if !is_watchable_drop_json(d) {
                    continue;
                }
                total_camp_watchable += 1;
                let d_id = d.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let d_name = normalize_name(d.get("name").and_then(|v| v.as_str()).unwrap_or(""));
                if !d_id.is_empty() && seen_claimed.contains(d_id) {
                    continue;
                }
                if !d_name.is_empty() && awarded_names.contains(&d_name) {
                    if !d_id.is_empty() {
                        seen_claimed.insert(d_id.to_string());
                    }
                    continue;
                }
                let d_self = d.get("self").unwrap_or(&Value::Null);
                if d_self
                    .get("isClaimed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    if !d_id.is_empty() {
                        seen_claimed.insert(d_id.to_string());
                    }
                    continue;
                }
                has_unclaimed_watchable = true;
                if d_self
                    .get("currentMinutesWatched")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    > 0
                {
                    has_in_progress = true;
                }
            }
        }
    }

    let no_campaign = !has_active_campaign && !in_inventory;
    let total_known_watchable = if total_inv_watchable > 0 {
        total_inv_watchable
    } else {
        total_camp_watchable
    };
    let all_watchable_done =
        (has_active_campaign || in_inventory) && total_known_watchable > 0 && !has_unclaimed_watchable;

    GameDropStatus {
        in_inventory,
        has_unclaimed_watchable,
        has_in_progress,
        has_active_campaign,
        all_watchable_done,
        no_campaign,
        total_watchable_drops: total_known_watchable,
    }
}

/// Converts raw campaigns + inventory into rich UI-ready grouped game cards.
pub fn build_game_campaign_groups(
    raw_campaigns: &[Value],
    inventory_campaigns: &[Value],
    claimed_ids: &HashSet<String>,
    awarded_names: &HashSet<String>,
) -> Vec<TwitchGameCampaignGroup> {
    // Map drop_id -> (cur_minutes, is_claimed, instance_id) from inventory
    let mut inv_drop_map: HashMap<String, (u32, bool, Option<String>)> = HashMap::new();
    for ic in inventory_campaigns {
        if let Some(drops) = ic.get("timeBasedDrops").and_then(|v| v.as_array()) {
            for d in drops {
                if let Some(did) = d.get("id").and_then(|v| v.as_str()) {
                    let s = d.get("self").unwrap_or(&Value::Null);
                    let cur = s
                        .get("currentMinutesWatched")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32;
                    let claimed = s
                        .get("isClaimed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let inst = s
                        .get("dropInstanceID")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .filter(|s| !s.is_empty());
                    inv_drop_map.insert(did.to_string(), (cur, claimed, inst));
                }
            }
        }
    }

    let mut groups: HashMap<String, TwitchGameCampaignGroup> = HashMap::new();

    for c in raw_campaigns {
        if c.get("status").and_then(|v| v.as_str()) != Some("ACTIVE") {
            continue;
        }
        let camp = parse_campaign_info(c, &inv_drop_map, claimed_ids, awarded_names);
        if camp.game_name.is_empty() {
            continue;
        }
        let key = normalize_name(&camp.game_name);
        let entry = groups.entry(key).or_insert_with(|| TwitchGameCampaignGroup {
            game_name: camp.game_name.clone(),
            game_id: camp.game_id.clone(),
            box_art_url: camp.box_art_url.clone(),
            end_at: camp.end_at.clone(),
            total_watchable_drops: 0,
            claimed_watchable_drops: 0,
            has_in_progress: false,
            all_subscription_only: true,
            campaigns: Vec::new(),
        });

        if entry.box_art_url.is_none() && camp.box_art_url.is_some() {
            entry.box_art_url = camp.box_art_url.clone();
        }
        // Keep earliest valid end_at or first present
        if let Some(ref camp_end) = camp.end_at {
            match &entry.end_at {
                None => entry.end_at = Some(camp_end.clone()),
                Some(cur_end) => {
                    if let (Ok(a), Ok(b)) = (
                        DateTime::parse_from_rfc3339(camp_end),
                        DateTime::parse_from_rfc3339(cur_end),
                    ) {
                        if a > b {
                            entry.end_at = Some(camp_end.clone());
                        }
                    }
                }
            }
        }
        entry.total_watchable_drops += camp.watchable_drop_count;
        entry.claimed_watchable_drops += camp.claimed_drop_count;
        if camp.watchable_drop_count > 0 || !camp.requires_subscription {
            entry.all_subscription_only = false;
        }
        if camp
            .rewards
            .iter()
            .any(|r| !r.requires_subscription && !r.is_claimed && r.current_minutes > 0)
        {
            entry.has_in_progress = true;
        }
        entry.campaigns.push(camp);
    }

    let mut list: Vec<TwitchGameCampaignGroup> = groups.into_values().collect();
    list.sort_by(|a, b| {
        b.has_in_progress
            .cmp(&a.has_in_progress)
            .then_with(|| a.all_subscription_only.cmp(&b.all_subscription_only))
            .then_with(|| {
                let a_rem = a.total_watchable_drops.saturating_sub(a.claimed_watchable_drops);
                let b_rem = b.total_watchable_drops.saturating_sub(b.claimed_watchable_drops);
                b_rem.cmp(&a_rem)
            })
            .then_with(|| a.game_name.to_lowercase().cmp(&b.game_name.to_lowercase()))
    });
    list
}

pub fn parse_campaign_info(
    c: &Value,
    inv_drop_map: &HashMap<String, (u32, bool, Option<String>)>,
    claimed_ids: &HashSet<String>,
    awarded_names: &HashSet<String>,
) -> TwitchCampaignInfo {
    let game_name = c
        .pointer("/game/displayName")
        .or_else(|| c.pointer("/game/name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let game_id = c
        .pointer("/game/id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let box_art_url = format_box_art_url(c.pointer("/game/boxArtURL").and_then(|v| v.as_str()));
    let allowed_channels: Vec<String> = c
        .pointer("/allow/channels")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|ch| ch.get("name").and_then(|v| v.as_str()))
                .map(|s| s.to_lowercase())
                .collect()
        })
        .unwrap_or_default();

    let mut rewards = Vec::new();
    let mut watchable_drop_count = 0usize;
    let mut claimed_drop_count = 0usize;
    let mut any_sub_required = false;

    if let Some(drops) = c.get("timeBasedDrops").and_then(|v| v.as_array()) {
        for d in drops {
            let drop_id = d
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let raw_name = d
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("Drop")
                .to_string();
            let benefit = d
                .get("benefitEdges")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|edge| edge.get("benefit"));
            let benefit_name = benefit
                .and_then(|b| b.get("name"))
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| raw_name.clone());
            let image_url = benefit
                .and_then(|b| b.get("imageAssetURL"))
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .filter(|s| !s.is_empty());

            let req_subs = d.get("requiredSubs").and_then(|v| v.as_u64()).unwrap_or(0);
            let requires_subscription = req_subs > 0;
            if requires_subscription {
                any_sub_required = true;
            }

            let req_mins = d
                .get("requiredMinutesWatched")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;

            let d_self = d.get("self").unwrap_or(&Value::Null);
            let mut cur_mins = d_self
                .get("currentMinutesWatched")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;
            let mut is_claimed = d_self
                .get("isClaimed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut inst_id = d_self
                .get("dropInstanceID")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .filter(|s| !s.is_empty());

            if let Some((inv_cur, inv_claimed, inv_inst)) = inv_drop_map.get(&drop_id) {
                cur_mins = cur_mins.max(*inv_cur);
                if *inv_claimed {
                    is_claimed = true;
                }
                if inst_id.is_none() {
                    inst_id = inv_inst.clone();
                }
            }

            let norm_drop_name = normalize_name(&raw_name);
            let norm_benefit = normalize_name(&benefit_name);
            if !is_claimed
                && (claimed_ids.contains(&drop_id)
                    || awarded_names.contains(&norm_drop_name)
                    || awarded_names.contains(&norm_benefit))
            {
                is_claimed = true;
            }

            let clamped_cur = if req_mins > 0 {
                cur_mins.min(req_mins)
            } else {
                cur_mins
            };
            let pct = if is_claimed {
                100u8
            } else if req_mins > 0 {
                ((clamped_cur as u64 * 100) / req_mins as u64).min(100) as u8
            } else {
                0u8
            };

            if !requires_subscription {
                watchable_drop_count += 1;
                if is_claimed {
                    claimed_drop_count += 1;
                }
            }

            rewards.push(TwitchDropRewardInfo {
                drop_id,
                name: raw_name,
                benefit_name,
                image_url,
                required_minutes: req_mins,
                current_minutes: if is_claimed { req_mins } else { clamped_cur },
                percent: pct,
                is_claimed,
                drop_instance_id: inst_id,
                requires_subscription,
            });
        }
    }

    TwitchCampaignInfo {
        id: c
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        name: c
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(&game_name)
            .to_string(),
        status: c
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("ACTIVE")
            .to_string(),
        game_id,
        game_name,
        box_art_url,
        start_at: c.get("startAt").and_then(|v| v.as_str()).map(str::to_string),
        end_at: c.get("endAt").and_then(|v| v.as_str()).map(str::to_string),
        allowed_channels,
        requires_subscription: any_sub_required && watchable_drop_count == 0,
        watchable_drop_count,
        claimed_drop_count,
        rewards,
    }
}

pub fn build_inventory_overview(
    inventory_campaigns: &[Value],
    awarded_raw: &[Value],
    claimed_ids: &HashSet<String>,
) -> TwitchInventoryOverview {
    let awarded_names = extract_awarded_names(awarded_raw);
    let empty_map = HashMap::new();
    let in_progress_campaigns = inventory_campaigns
        .iter()
        .map(|c| parse_campaign_info(c, &empty_map, claimed_ids, &awarded_names))
        .collect();

    let awarded_drops = awarded_raw
        .iter()
        .filter_map(|a| {
            let name = a.get("name").and_then(|v| v.as_str())?.to_string();
            Some(AwardedGameEventDrop {
                id: a
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                name,
                game_name: a
                    .pointer("/game/displayName")
                    .or_else(|| a.pointer("/game/name"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                image_url: a
                    .get("imageURL")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                last_awarded_at: a
                    .get("lastAwardedAt")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
            })
        })
        .collect();

    TwitchInventoryOverview {
        in_progress_campaigns,
        awarded_drops,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_spade_and_settings_urls() {
        let html = r#"<script src="https://static.twitchcdn.net/config/settings.0123456789abcdef0123456789abcdef.js"></script>"#;
        assert_eq!(
            extract_settings_js_url(html).as_deref(),
            Some("https://static.twitchcdn.net/config/settings.0123456789abcdef0123456789abcdef.js")
        );

        let js = r#"window.__twilightSettings={"spade_url": "https://video-edge.twitch.tv/track", "other": 1};"#;
        assert_eq!(
            extract_spade_url_from_text(js).as_deref(),
            Some("https://video-edge.twitch.tv/track")
        );
    }

    #[test]
    fn name_matching_and_box_art_formatting() {
        assert!(name_matches("Fortnite", "FORTNITE"));
        assert!(name_matches("Tom Clancy's Rainbow Six", "Tom Clancy’s Rainbow Six Siege"));
        assert_eq!(
            format_box_art_url(Some("https://static-cdn.jtvnw.net/ttv-boxart/33214-{width}x{height}.jpg")).as_deref(),
            Some("https://static-cdn.jtvnw.net/ttv-boxart/33214-285x380.jpg")
        );
    }

    #[test]
    fn normalizes_and_merges_channel_progress_campaigns() {
        let mut art_map = HashMap::new();
        art_map.insert(
            "515025".to_string(),
            "https://static-cdn.jtvnw.net/ttv-boxart/515025-285x380.jpg".to_string(),
        );

        let mut ch_map = HashMap::new();
        ch_map.insert("116738112".to_string(), "playoverwatch".to_string());

        let raw = json!({
            "id": "camp_ow",
            "name": "S6: Chasing Shadows",
            "startAt": "2026-12-20T00:00:00Z",
            "endAt": "2026-12-31T00:00:00Z",
            "game": { "id": "515025", "name": "Overwatch" },
            "rewardGroups": [
                {
                    "id": "drop_1",
                    "name": "Kirimari",
                    "progressCriteria": {
                        "requirementType": "WATCH",
                        "requirements": { "minutesWatched": 60, "subs": null },
                        "channels": [{ "id": "116738112" }]
                    },
                    "rewards": [{ "id": "r1", "name": "Kirimari Icon", "thumbnailURL": "https://img/1.png" }],
                    "self": { "status": "CLAIMED", "currentMinutesWatched": 60 }
                },
                {
                    "id": "drop_2",
                    "name": "Pachiqueen",
                    "progressCriteria": {
                        "requirementType": "WATCH",
                        "requirements": { "minutesWatched": 180, "subs": null }
                    },
                    "rewards": [{ "id": "r2", "name": "Pachiqueen Spray", "thumbnailURL": "https://img/2.png" }],
                    "self": { "status": "READY", "currentMinutesWatched": 180 }
                },
                {
                    "id": "drop_sub",
                    "name": "Sub Bonus",
                    "progressCriteria": {
                        "requirementType": "SUBS",
                        "requirements": { "minutesWatched": null, "subs": 2 }
                    },
                    "rewards": [{ "id": "r3", "name": "Sub Skin", "thumbnailURL": "https://img/3.png" }],
                    "self": { "status": "UNSTARTED", "currentMinutesWatched": 0 }
                }
            ]
        });

        let norm = normalize_channel_progress_campaign(&raw, "452706482", &art_map, &ch_map).unwrap();
        assert_eq!(norm.pointer("/allow/channels/0/name").and_then(|v| v.as_str()), Some("playoverwatch"));
        assert_eq!(norm.pointer("/game/boxArtURL").and_then(|v| v.as_str()), Some("https://static-cdn.jtvnw.net/ttv-boxart/515025-285x380.jpg"));
        let drops = norm.get("timeBasedDrops").and_then(|v| v.as_array()).unwrap();
        assert_eq!(drops.len(), 3);
        assert_eq!(drops[0].pointer("/self/isClaimed").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(drops[0].pointer("/self/currentMinutesWatched").and_then(|v| v.as_u64()), Some(60));
        // Ready drop synthesizes Twitch's canonical `{user_id}#{camp_id}#{drop_id}` instance ID
        assert_eq!(
            drops[1].pointer("/self/dropInstanceID").and_then(|v| v.as_str()),
            Some("452706482#camp_ow#drop_2")
        );
        // Sub-only drop gets requiredSubs > 0 so is_watchable_drop_json returns false
        assert!(!is_watchable_drop_json(&drops[2]));

        // Merge with a viewerDropCampaigns base that had allow.channels but 0 progress
        let base = json!({
            "id": "camp_ow",
            "name": "S6: Chasing Shadows",
            "status": "ACTIVE",
            "game": { "id": "515025", "name": "Overwatch", "displayName": "Overwatch", "boxArtURL": "https://base/art.jpg" },
            "allow": { "channels": [{ "id": "123", "name": "playoverwatch" }] },
            "timeBasedDrops": [
                { "id": "drop_1", "name": "Kirimari", "requiredMinutesWatched": 60, "requiredSubs": 0, "self": { "isClaimed": false, "currentMinutesWatched": 0 } }
            ]
        });
        let merged = merge_campaign_values(base, norm);
        assert_eq!(merged.pointer("/allow/channels/0/name").and_then(|v| v.as_str()), Some("playoverwatch"));
        assert_eq!(merged.pointer("/timeBasedDrops/0/self/isClaimed").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(merged.pointer("/timeBasedDrops/0/self/currentMinutesWatched").and_then(|v| v.as_u64()), Some(60));
        assert_eq!(merged.get("timeBasedDrops").and_then(|v| v.as_array()).unwrap().len(), 3);
    }

    #[test]
    fn skips_unwatchable_null_game_progress_campaign() {
        let raw = json!({
            "id": "camp_badge",
            "name": "Badge Event",
            "game": null,
            "rewardGroups": [
                {
                    "id": "b1",
                    "name": "Sub Badge",
                    "progressCriteria": { "requirementType": "SUB", "requirements": { "subs": 1 } },
                    "rewards": [{ "id": "r1", "name": "Badge" }],
                    "self": { "status": "UNSTARTED", "currentMinutesWatched": 0 }
                }
            ]
        });
        assert!(normalize_channel_progress_campaign(&raw, "123", &HashMap::new(), &HashMap::new()).is_none());
    }

    #[test]
    fn curl_config_escaping_and_status_parsing() {
        assert_eq!(
            escape_curl_config_value("{\"a\":\"b\\c\"\r\n}"),
            "{\\\"a\\\":\\\"b\\\\c\\\"}"
        );
        assert_eq!(title_case_header_name("client-id"), "Client-Id");
        assert_eq!(title_case_header_name("x-device-id"), "X-Device-Id");
        assert_eq!(
            parse_curl_stdout_status("{\"data\":{}}\n__NEXUS_HTTP__:200"),
            Some((200, "{\"data\":{}}"))
        );
        assert_eq!(
            parse_curl_stdout_status("err\n__NEXUS_HTTP__:401\n"),
            Some((401, "err"))
        );
        assert!(parse_curl_stdout_status("no marker here").is_none());
    }

    #[test]
    fn shadow_empty_gql_detection() {
        assert!(is_shadow_empty_gql(&json!({"data": {}})));
        assert!(is_shadow_empty_gql(&json!([{"data": {}}, {"data": {}}])));
        assert!(!is_shadow_empty_gql(&json!({"data": {"channel": null}})));
        assert!(!is_shadow_empty_gql(&json!({"data": {}, "errors": [{"message": "err"}]})));
        assert!(!is_shadow_empty_gql(&json!([{"data": {}}, {"data": {"channel": {"id": "1"}}}] )));
        assert!(!is_shadow_empty_gql(&json!([])));
    }

    #[tokio::test]
    #[ignore = "Requires live network + NEXUS_LIVE_TWITCH_TOKEN_FILE env var"]
    async fn live_device_token_verification() {
        let path = match std::env::var("NEXUS_LIVE_TWITCH_TOKEN_FILE") {
            Ok(p) if !p.trim().is_empty() => p,
            _ => return,
        };
        let raw = std::fs::read_to_string(&path).expect("failed to read token JSON");
        let v: Value = serde_json::from_str(&raw).expect("invalid JSON");
        let ctx = TwitchAuthContext {
            user_id: v
                .get("user_id")
                .and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_u64().map(|n| n.to_string())))
                .unwrap_or_default(),
            login: v.get("login").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            token: v.get("access_token").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            client_id: v.get("client_id").and_then(|x| x.as_str()).unwrap_or(DEVICE_CLIENT_ID).to_string(),
            device_id: v.get("unique_id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        };
        let http = crate::twitch::build_twitch_http_client();

        // 1. Authenticated avatar/profile
        let prof = crate::twitch::auth::fetch_twitch_user_profile_authenticated(
            &http,
            &ctx.token,
            &ctx.client_id,
            &ctx.device_id,
        )
        .await;
        println!(
            "PROFILE: login={:?} display={:?} avatar_ok={}",
            prof.login,
            prof.display_name,
            prof.avatar_url.is_some()
        );
        assert!(prof.avatar_url.is_some(), "Authenticated avatar must load!");

        // 2. Active campaigns via authenticated discovery + DropChannelCampaignsProgress
        let (raw_camps, diag) = fetch_all_campaigns_raw_diag(&http, &ctx).await;
        println!("DIAG: {diag}");
        let (inv_camps, awarded) = fetch_inventory_raw(&http, &ctx).await;
        let awarded_names = extract_awarded_names(&awarded);
        let groups = build_game_campaign_groups(&raw_camps, &inv_camps, &HashSet::new(), &awarded_names);
        println!(
            "CAMPAIGNS: raw={} groups={} inv_camps={} awarded={}",
            raw_camps.len(),
            groups.len(),
            inv_camps.len(),
            awarded.len()
        );
        assert!(raw_camps.len() >= 5, "Expected active campaigns via authenticated discovery");
        assert!(groups.len() >= 5, "Expected multiple game groups in Campaign Explorer");

        for g in groups.iter().take(12) {
            println!(
                "  GAME: {} | watchable={}/{} | art={}",
                g.game_name,
                g.claimed_watchable_drops,
                g.total_watchable_drops,
                g.box_art_url.is_some()
            );
        }

        // 3. Check Overwatch specifically
        if let Some(ow) = groups.iter().find(|g| name_matches("Overwatch", &g.game_name)) {
            let st = parse_game_drop_status("Overwatch", &inv_camps, &raw_camps, &HashSet::new(), &awarded_names);
            println!(
                "OVERWATCH: watchable={}/{} all_done={} has_unclaimed={} art={}",
                ow.claimed_watchable_drops,
                ow.total_watchable_drops,
                st.all_watchable_done,
                st.has_unclaimed_watchable,
                ow.box_art_url.is_some()
            );
            assert!(ow.total_watchable_drops > 0);
        }

        // 4. Test channel verification & HLS playlist on first active unclaimed game
        if let Some(target) = groups.iter().find(|g| g.total_watchable_drops > g.claimed_watchable_drops) {
            let streams = fetch_game_streams(&http, &ctx, &target.game_name, &HashSet::new()).await;
            println!("STREAMS for '{}': count={}", target.game_name, streams.len());
            if let Some((login, ch_id, _, _)) = streams.first() {
                let has_drops = check_channel_has_drops(&http, &ctx, ch_id, &target.game_name).await;
                let ch_camps = fetch_channel_campaigns_raw(&http, &ctx, ch_id).await;
                let hls_url = get_stream_playlist_url(&http, &ctx, login).await;
                println!(
                    "CHANNEL {}: has_drops={} ch_camps={} hls_ok={}",
                    login,
                    has_drops,
                    ch_camps.len(),
                    hls_url.is_some()
                );
                assert!(hls_url.is_some(), "HLS playlist URL should resolve!");
            }
        }

        // 5. Explicitly verify Windows `curl.exe -K -` transport (unauth + auth) end-to-end!
        let unauth_h = make_android_unauth_headers();
        let curl_batch = vec![json!({
            "operationName": "DropsHighlightService_AvailableDrops",
            "variables": { "channelID": "129625799" },
            "extensions": { "persistedQuery": { "version": 1, "sha256Hash": PQ_AVAILABLE_DROPS } }
        })];
        let curl_unauth_res = gql_curl_post_batch_detailed(&unauth_h, &curl_batch, 20)
            .await
            .expect("curl.exe unauth batch must succeed");
        assert_eq!(curl_unauth_res.len(), 1);
        let auth_h = make_gql_headers(&ctx, Some(ANDROID_CLIENT_ID), None);
        let curl_inv = gql_curl_post_single_detailed(
            &auth_h,
            &json!({
                "operationName": "Inventory",
                "variables": { "fetchRewardCampaigns": false },
                "extensions": { "persistedQuery": { "version": 1, "sha256Hash": PQ_INVENTORY } }
            }),
            20,
        )
        .await;
        match curl_inv {
            GqlPostOutcome::Ok(v) => {
                let awarded_cnt = v
                    .pointer("/data/currentUser/inventory/gameEventDrops")
                    .and_then(|a| a.as_array())
                    .map(|a| a.len())
                    .unwrap_or(0);
                println!("CURL_TRANSPORT_OK: unauth_batch=1 auth_inv_awarded={awarded_cnt}");
                assert!(awarded_cnt > 0, "curl.exe auth Inventory must return awarded drops");
            }
            other => panic!("curl.exe auth Inventory failed: {other:?}"),
        }
    }
}
