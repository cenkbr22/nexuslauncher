use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::epic::{
    ACCOUNT_SERVICE_HOST, ACCOUNT_SERVICE_PROD03, AVATAR_SERVICE_HOST, EGLV2_CLIENT_ID,
    EGLV2_CLIENT_SECRET, EGLV2_USER_AGENT, EOS_AUTH_HOST, FORTNITE_DEPLOYMENT_ID,
    FORTNITE_LOCKER_HOST, FORTNITE_MCP_HOST, IOS_CLIENT_BASIC_AUTH, LAUNCHER_CLIENT_BASIC_AUTH,
    SWITCH_CLIENT_BASIC_AUTH,
};
use crate::error::{LauncherError, Result};
use crate::storage::StoredAccount;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceCodeSession {
    pub verification_uri_complete: String,
    pub user_code: String,
    pub device_code: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status")]
pub enum DeviceCodePollResult {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "slow_down")]
    SlowDown,
    #[serde(rename = "expired")]
    Expired,
    #[serde(rename = "completed")]
    Completed { account: StoredAccount },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExchangeCodeInfo {
    pub code: String,
    pub expires_at: String,
    pub expires_in_seconds: i64,
    pub web_login_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountTokensBundle {
    pub account_id: String,
    pub display_name: String,
    pub device_id: String,
    pub secret: String,
    pub eg1_access_token: String,
    pub eg1_expires_at: String,
    pub launcher_access_token: String,
    pub launcher_expires_at: String,
}

#[derive(Debug, Deserialize)]
struct OAuthTokenResponse {
    access_token: String,
    #[serde(default)]
    expires_in: i64,
    #[serde(default)]
    expires_at: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    refresh_expires: i64,
    #[serde(default)]
    refresh_expires_at: Option<String>,
    #[serde(default)]
    account_id: Option<String>,
    #[serde(rename = "displayName", default)]
    display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DeviceAuthResponse {
    #[serde(rename = "deviceId")]
    device_id: String,
    #[serde(rename = "accountId")]
    account_id: String,
    secret: String,
}

#[derive(Debug, Deserialize)]
struct ExchangeResponse {
    code: String,
    #[serde(rename = "expiresInSeconds", default)]
    expires_in_seconds: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct DeviceAuthorizationResponse {
    verification_uri_complete: String,
    user_code: String,
    device_code: String,
    #[serde(default = "default_expires")]
    expires_in: u64,
    #[serde(default = "default_interval")]
    interval: u64,
}

fn default_expires() -> u64 {
    600
}
fn default_interval() -> u64 {
    5
}

fn parse_expiry(expires_at: Option<&str>, fallback_secs: i64) -> String {
    if let Some(s) = expires_at {
        if DateTime::parse_from_rfc3339(s).is_ok() {
            return s.to_string();
        }
    }
    (Utc::now() + Duration::seconds(fallback_secs.max(60))).to_rfc3339()
}

fn is_token_fresh(expires_at: Option<&str>, margin_secs: i64) -> bool {
    let Some(s) = expires_at else {
        return false;
    };
    let Ok(dt) = DateTime::parse_from_rfc3339(s) else {
        return false;
    };
    dt.with_timezone(&Utc) > (Utc::now() + Duration::seconds(margin_secs))
}

fn mask_email(email: &str) -> String {
    let Some((user, domain)) = email.split_once('@') else {
        return email.to_string();
    };
    let visible: String = user.chars().take(2).collect();
    format!("{visible}***@{domain}")
}

/// Step 1 of browser login: obtain Switch client_credentials and create a deviceAuthorization code.
pub async fn start_device_code_auth(http: &reqwest::Client) -> Result<DeviceCodeSession> {
    let resp = http
        .post(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token"))
        .header("Authorization", format!("Basic {SWITCH_CLIENT_BASIC_AUTH}"))
        .form(&[("grant_type", "client_credentials")])
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Switch başlangıç tokenı alınamadı: {text}"),
        });
    }
    let cc: OAuthTokenResponse = resp.json().await?;

    let dev_resp = http
        .post(format!(
            "{ACCOUNT_SERVICE_PROD03}/account/api/oauth/deviceAuthorization"
        ))
        .header("Authorization", format!("Bearer {}", cc.access_token))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("prompt=login")
        .send()
        .await?;

    if !dev_resp.status().is_success() {
        let status = dev_resp.status().as_u16();
        let text = dev_resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Cihaz yetkilendirme kodu oluşturulamadı: {text}"),
        });
    }

    let data: DeviceAuthorizationResponse = dev_resp.json().await?;
    Ok(DeviceCodeSession {
        verification_uri_complete: data.verification_uri_complete,
        user_code: data.user_code,
        device_code: data.device_code,
        expires_in: data.expires_in,
        interval: data.interval,
    })
}

/// Step 2 of browser login: poll once for device_code completion.
/// When approved, automatically exchanges for iOS eg1 token and creates persistent Device Auth.
pub async fn poll_device_code_once(
    http: &reqwest::Client,
    device_code: &str,
) -> Result<DeviceCodePollResult> {
    let resp = http
        .post(format!("{ACCOUNT_SERVICE_PROD03}/account/api/oauth/token"))
        .header("Authorization", format!("Basic {SWITCH_CLIENT_BASIC_AUTH}"))
        .form(&[
            ("grant_type", "device_code"),
            ("device_code", device_code),
        ])
        .send()
        .await?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        let lower = text.to_lowercase();
        if lower.contains("authorization_pending") || lower.contains("pending") {
            return Ok(DeviceCodePollResult::Pending);
        }
        if lower.contains("slow_down") {
            return Ok(DeviceCodePollResult::SlowDown);
        }
        if lower.contains("expired") || lower.contains("not_found") || lower.contains("invalid_grant") {
            return Ok(DeviceCodePollResult::Expired);
        }
        return Ok(DeviceCodePollResult::Pending);
    }

    let switch_token: OAuthTokenResponse = resp.json().await?;
    let exchange_code = fetch_raw_exchange_code(http, &switch_token.access_token).await?;
    let account = login_with_exchange_code(http, &exchange_code).await?;
    Ok(DeviceCodePollResult::Completed { account })
}

/// Login directly with a 32-character Epic exchange code -> creates persistent iOS Device Auth.
pub async fn login_with_exchange_code(
    http: &reqwest::Client,
    exchange_code: &str,
) -> Result<StoredAccount> {
    let clean_code = exchange_code.trim();
    if clean_code.is_empty() {
        return Err(LauncherError::Auth("Exchange kodu boş olamaz.".into()));
    }

    // 1. Exchange code -> iOS client eg1 access token
    let ios_resp = http
        .post(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token"))
        .header("Authorization", format!("Basic {IOS_CLIENT_BASIC_AUTH}"))
        .form(&[
            ("grant_type", "exchange_code"),
            ("exchange_code", clean_code),
            ("token_type", "eg1"),
        ])
        .send()
        .await?;

    if !ios_resp.status().is_success() {
        let status = ios_resp.status().as_u16();
        let text = ios_resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Geçersiz veya süresi dolmuş exchange kodu: {text}"),
        });
    }
    let ios_auth: OAuthTokenResponse = ios_resp.json().await?;
    let account_id = ios_auth
        .account_id
        .clone()
        .ok_or_else(|| LauncherError::Auth("Epic yanıtında account_id bulunamadı.".into()))?;
    let display_name = ios_auth
        .display_name
        .clone()
        .unwrap_or_else(|| "Epic Oyuncusu".into());

    // 2. Create permanent Device Auth on this account
    let da_resp = http
        .post(format!(
            "{ACCOUNT_SERVICE_HOST}/account/api/public/account/{account_id}/deviceAuth"
        ))
        .header("Authorization", format!("Bearer {}", ios_auth.access_token))
        .header("Content-Type", "application/json")
        .body("{}")
        .send()
        .await?;

    if !da_resp.status().is_success() {
        let status = da_resp.status().as_u16();
        let text = da_resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Device Auth oluşturulamadı: {text}"),
        });
    }
    let da: DeviceAuthResponse = da_resp.json().await?;

    let mut account = StoredAccount {
        account_id: da.account_id,
        display_name,
        device_id: da.device_id,
        secret: da.secret,
        added_at: Utc::now().to_rfc3339(),
        avatar_url: None,
        skin_featured_url: None,
        skin_name: None,
        skin_id: None,
        rarity_color: None,
        country: None,
        email_masked: None,
        access_token: Some(ios_auth.access_token.clone()),
        access_token_expires_at: Some(parse_expiry(
            ios_auth.expires_at.as_deref(),
            if ios_auth.expires_in > 0 { ios_auth.expires_in } else { 7200 },
        )),
        refresh_token: ios_auth.refresh_token,
        refresh_token_expires_at: Some(parse_expiry(
            ios_auth.refresh_expires_at.as_deref(),
            if ios_auth.refresh_expires > 0 { ios_auth.refresh_expires } else { 28800 },
        )),
        launcher_access_token: None,
        launcher_access_token_expires_at: None,
        session_valid: true,
    };

    // 3. Best-effort: initialize EOS PUID for brand new accounts & enrich profile/skin avatar
    let _ = ensure_new_account_ready(http, &ios_auth.access_token, &account.account_id, &account.device_id).await;
    let _ = enrich_account_profile(http, &mut account).await;

    Ok(account)
}

/// Login directly with existing Device Auth credentials (import backup).
pub async fn login_with_raw_device_auth(
    http: &reqwest::Client,
    account_id: &str,
    device_id: &str,
    secret: &str,
) -> Result<StoredAccount> {
    let mut account = StoredAccount {
        account_id: account_id.trim().to_string(),
        display_name: "Epic Oyuncusu".into(),
        device_id: device_id.trim().to_string(),
        secret: secret.trim().to_string(),
        added_at: Utc::now().to_rfc3339(),
        avatar_url: None,
        skin_featured_url: None,
        skin_name: None,
        skin_id: None,
        rarity_color: None,
        country: None,
        email_masked: None,
        access_token: None,
        access_token_expires_at: None,
        refresh_token: None,
        refresh_token_expires_at: None,
        launcher_access_token: None,
        launcher_access_token_expires_at: None,
        session_valid: false,
    };
    let _ = ensure_eg1_token(http, &mut account, true).await?;
    let _ = enrich_account_profile(http, &mut account).await;
    Ok(account)
}

/// Ensures the account has a valid iOS `eg1` access token (using cache -> refresh_token -> device_auth).
pub async fn ensure_eg1_token(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    force_refresh: bool,
) -> Result<String> {
    if !force_refresh {
        if let Some(ref tok) = account.access_token {
            if is_token_fresh(account.access_token_expires_at.as_deref(), 180) {
                return Ok(tok.clone());
            }
        }
    }

    // Try refresh_token first if still fresh
    if !force_refresh {
        if let Some(ref rt) = account.refresh_token.clone() {
            if is_token_fresh(account.refresh_token_expires_at.as_deref(), 120) {
                let resp = http
                    .post(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token"))
                    .header("Authorization", format!("Basic {IOS_CLIENT_BASIC_AUTH}"))
                    .form(&[
                        ("grant_type", "refresh_token"),
                        ("refresh_token", rt.as_str()),
                        ("token_type", "eg1"),
                    ])
                    .send()
                    .await;

                if let Ok(r) = resp {
                    if r.status().is_success() {
                        if let Ok(data) = r.json::<OAuthTokenResponse>().await {
                            apply_ios_token(account, &data);
                            return Ok(data.access_token);
                        }
                    }
                }
            }
        }
    }

    // Fallback to persistent device_auth grant
    let resp = http
        .post(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token"))
        .header("Authorization", format!("Basic {IOS_CLIENT_BASIC_AUTH}"))
        .form(&[
            ("grant_type", "device_auth"),
            ("account_id", account.account_id.as_str()),
            ("device_id", account.device_id.as_str()),
            ("secret", account.secret.as_str()),
            ("token_type", "eg1"),
        ])
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        if status == 400 || status == 401 {
            account.session_valid = false;
            account.access_token = None;
            account.launcher_access_token = None;
        }
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Oturum yenilenemedi (tekrar giriş gerekebilir): {text}"),
        });
    }

    let data: OAuthTokenResponse = resp.json().await?;
    apply_ios_token(account, &data);
    Ok(data.access_token)
}

fn apply_ios_token(account: &mut StoredAccount, data: &OAuthTokenResponse) {
    account.access_token = Some(data.access_token.clone());
    account.access_token_expires_at = Some(parse_expiry(
        data.expires_at.as_deref(),
        if data.expires_in > 0 { data.expires_in } else { 7200 },
    ));
    if let Some(ref rt) = data.refresh_token {
        account.refresh_token = Some(rt.clone());
        account.refresh_token_expires_at = Some(parse_expiry(
            data.refresh_expires_at.as_deref(),
            if data.refresh_expires > 0 { data.refresh_expires } else { 28800 },
        ));
    }
    if let Some(ref dn) = data.display_name {
        if !dn.is_empty() {
            account.display_name = dn.clone();
        }
    }
    account.session_valid = true;
}

/// Fetches a fresh 5-minute exchange code and its TTL from any valid Epic bearer token.
async fn fetch_raw_exchange_code_with_ttl(
    http: &reqwest::Client,
    bearer_token: &str,
) -> Result<(String, i64)> {
    let resp = http
        .get(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/exchange"))
        .header("Authorization", format!("Bearer {bearer_token}"))
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Exchange kodu alınamadı: {text}"),
        });
    }
    let data: ExchangeResponse = resp.json().await?;
    Ok((data.code, data.expires_in_seconds.unwrap_or(300)))
}

async fn fetch_raw_exchange_code(http: &reqwest::Client, bearer_token: &str) -> Result<String> {
    Ok(fetch_raw_exchange_code_with_ttl(http, bearer_token).await?.0)
}

/// Produces a fresh Exchange Code + epicgames.com one-click web login URL for the given account.
pub async fn get_exchange_code_info(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<ExchangeCodeInfo> {
    let token = ensure_eg1_token(http, account, false).await?;
    let (code, expires_in) = match fetch_raw_exchange_code_with_ttl(http, &token).await {
        Ok(c) => c,
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            // Token invalidated server-side; refresh and retry once
            let fresh = ensure_eg1_token(http, account, true).await?;
            fetch_raw_exchange_code_with_ttl(http, &fresh).await?
        }
        Err(e) => return Err(e),
    };
    let expires_at = (Utc::now() + Duration::seconds(expires_in)).to_rfc3339();
    Ok(ExchangeCodeInfo {
        web_login_url: format!("https://www.epicgames.com/id/exchange?exchangeCode={code}"),
        code,
        expires_at,
        expires_in_seconds: expires_in,
    })
}

/// Ensures a valid Epic Games Launcher client access token (needed for library, manifests & launching).
pub async fn ensure_launcher_token(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    force_refresh: bool,
) -> Result<String> {
    if !force_refresh {
        if let Some(ref tok) = account.launcher_access_token {
            if is_token_fresh(account.launcher_access_token_expires_at.as_deref(), 180) {
                return Ok(tok.clone());
            }
        }
    }

    let eg1 = ensure_eg1_token(http, account, force_refresh).await?;
    let first_ex = match fetch_raw_exchange_code(http, &eg1).await {
        Ok(c) => c,
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            let fresh = ensure_eg1_token(http, account, true).await?;
            fetch_raw_exchange_code(http, &fresh).await?
        }
        Err(e) => return Err(e),
    };

    let resp = http
        .post(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token"))
        .header(
            "Authorization",
            format!("Basic {LAUNCHER_CLIENT_BASIC_AUTH}"),
        )
        .form(&[
            ("grant_type", "exchange_code"),
            ("exchange_code", first_ex.as_str()),
            ("token_type", "eg1"),
        ])
        .send()
        .await?;

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("Launcher erişim tokenı alınamadı: {text}"),
        });
    }

    let data: OAuthTokenResponse = resp.json().await?;
    account.launcher_access_token = Some(data.access_token.clone());
    account.launcher_access_token_expires_at = Some(parse_expiry(
        data.expires_at.as_deref(),
        if data.expires_in > 0 { data.expires_in } else { 7200 },
    ));
    Ok(data.access_token)
}

/// Produces the final Launcher Exchange Code required by `FortniteLauncher.exe -AUTH_PASSWORD=...`.
pub async fn get_launcher_exchange_code(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<String> {
    let launcher_tok = ensure_launcher_token(http, account, false).await?;
    match fetch_raw_exchange_code(http, &launcher_tok).await {
        Ok(code) => Ok(code),
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            let fresh = ensure_launcher_token(http, account, true).await?;
            fetch_raw_exchange_code(http, &fresh).await
        }
        Err(e) => Err(e),
    }
}

/// Fetches account display name, country, masked email, and active Fortnite Locker skin icon.
pub async fn enrich_account_profile(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<()> {
    let mut token = ensure_eg1_token(http, account, false).await?;
    let mut retried_token = false;

    // 1. Account info (displayName, country, email) with automatic 401 token refresh
    let info_url = format!(
        "{ACCOUNT_SERVICE_HOST}/account/api/public/account/{}",
        account.account_id
    );
    let mut info_resp = http
        .get(&info_url)
        .header("Authorization", format!("Bearer {token}"))
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await;
    if let Ok(ref r) = info_resp {
        if r.status().as_u16() == 401 && !retried_token {
            retried_token = true;
            token = ensure_eg1_token(http, account, true).await?;
            info_resp = http
                .get(&info_url)
                .header("Authorization", format!("Bearer {token}"))
                .timeout(std::time::Duration::from_secs(10))
                .send()
                .await;
        }
    }
    if let Ok(resp) = info_resp {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(dn) = val.get("displayName").and_then(|v| v.as_str()) {
                    account.display_name = dn.to_string();
                }
                if let Some(c) = val.get("country").and_then(|v| v.as_str()) {
                    account.country = Some(c.to_string());
                }
                if let Some(em) = val.get("email").and_then(|v| v.as_str()) {
                    account.email_masked = Some(mask_email(em));
                }
            }
        }
    }

    // 2. Active Fortnite skin: Avatar Service (with 401 retry) -> Locker v4 -> Athena MCP
    let mut avatar_outcome =
        fetch_skin_from_avatar_service_outcome(http, &token, &account.account_id).await;
    if matches!(avatar_outcome, AvatarFetchOutcome::AuthExpired) && !retried_token {
        if let Ok(fresh_tok) = ensure_eg1_token(http, account, true).await {
            token = fresh_tok;
            avatar_outcome =
                fetch_skin_from_avatar_service_outcome(http, &token, &account.account_id).await;
        }
    }

    let (skin_id, confirmed_empty) = match avatar_outcome {
        AvatarFetchOutcome::Found(sid) => (Some(sid), false),
        AvatarFetchOutcome::ConfirmedEmpty => {
            let fallback =
                fetch_active_skin_id_fallbacks(http, &token, &account.account_id, &account.device_id)
                    .await;
            let is_empty = fallback.is_none();
            (fallback, is_empty)
        }
        AvatarFetchOutcome::AuthExpired | AvatarFetchOutcome::TransientError => {
            let fallback =
                fetch_active_skin_id_fallbacks(http, &token, &account.account_id, &account.device_id)
                    .await;
            // Do NOT clear existing avatar on a transient network hiccup
            (fallback, false)
        }
    };

    if let Some(ref sid) = skin_id {
        let same_skin = account
            .skin_id
            .as_deref()
            .map(|prev| prev.eq_ignore_ascii_case(sid))
            .unwrap_or(false);
        let metadata_complete = same_skin
            && account.avatar_url.is_some()
            && account.skin_featured_url.is_some()
            && account.skin_name.is_some();

        account.skin_id = Some(sid.clone());
        if !metadata_complete {
            let resolved = resolve_skin_cosmetic_metadata(http, sid).await;
            if let Some((icon_url, featured_url, skin_name, rarity_hex_val)) = resolved {
                account.avatar_url = Some(icon_url);
                account.skin_featured_url = featured_url;
                account.skin_name = skin_name;
                account.rarity_color = rarity_hex_val;
            }
        }
    } else if confirmed_empty {
        // Epic confirmed account has no equipped Fortnite skin — clear stale values
        account.skin_id = None;
        account.avatar_url = None;
        account.skin_featured_url = None;
        account.skin_name = None;
        account.rarity_color = None;
    }

    Ok(())
}

async fn resolve_skin_cosmetic_metadata(
    http: &reqwest::Client,
    skin_id: &str,
) -> Option<(String, Option<String>, Option<String>, Option<String>)> {
    // 1. Primary: fortnite-api.com (Turkish localized name + icon + featured portrait + rarity)
    let api_url = format!(
        "https://fortnite-api.com/v2/cosmetics/br/search/ids?id={skin_id}&language=tr"
    );
    if let Ok(resp) = http
        .get(&api_url)
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(first) = val
                    .get("data")
                    .and_then(|d| d.as_array())
                    .and_then(|arr| arr.first())
                {
                    let icon = first
                        .pointer("/images/icon")
                        .or_else(|| first.pointer("/images/smallIcon"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let featured = first
                        .pointer("/images/featured")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let name = first
                        .get("name")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let rarity = first
                        .pointer("/rarity/value")
                        .and_then(|v| v.as_str())
                        .map(|r| rarity_hex(r).to_string());
                    if let Some(icon_url) = icon {
                        return Some((icon_url, featured, name, rarity));
                    }
                }
            }
        }
    }

    // 2. Secondary API fallback: fn-api.com (Turkish localized name + icon + rarity when fortnite-api.com is down)
    let fn_api_url = format!("https://fn-api.com/cosmetics/{skin_id}?lang=tr");
    if let Ok(resp) = http
        .get(&fn_api_url)
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(item) = val.get("item") {
                    let icon = item
                        .get("image")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string());
                    let featured = item
                        .get("displayAssets")
                        .and_then(|v| v.as_array())
                        .and_then(|arr| {
                            arr.iter()
                                .find(|a| a.get("productTag").and_then(|t| t.as_str()) == Some("Product.BR"))
                                .or_else(|| arr.first())
                        })
                        .and_then(|a| a.get("image"))
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string());
                    let name = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string());
                    let rarity = item
                        .pointer("/rarity/id")
                        .and_then(|v| v.as_str())
                        .map(|r| rarity_hex(&r.to_ascii_lowercase()).to_string());
                    if let Some(icon_url) = icon {
                        return Some((icon_url, featured, name, rarity));
                    }
                }
            }
        }
    }

    // 3. Fallback: direct fortnite-api.com CDN image URL probe (handles special/unlisted CIDs)
    let lower = skin_id.to_lowercase();
    for suffix in ["icon.png", "smallicon.png"] {
        let direct_url = format!("https://fortnite-api.com/images/cosmetics/br/{lower}/{suffix}");
        if let Ok(resp) = http.head(&direct_url).send().await {
            if resp.status().is_success() {
                let featured_url = format!("https://fortnite-api.com/images/cosmetics/br/{lower}/featured.png");
                let has_featured = http
                    .head(&featured_url)
                    .send()
                    .await
                    .map(|r| r.status().is_success())
                    .unwrap_or(false);
                return Some((
                    direct_url,
                    if has_featured { Some(featured_url) } else { None },
                    None,
                    None,
                ));
            }
        }
    }

    None
}

fn parse_avatar_service_character_id(avatar_id: &str) -> Option<String> {
    // Matches e.g. "ATHENACHARACTER:cid_883_athena_commando_m_chonejonesy" (case-insensitive)
    let upper = avatar_id.to_ascii_uppercase();
    let idx = upper.find("CHARACTER:")?;
    let rest = &avatar_id[idx + "CHARACTER:".len()..];
    let captured = rest.split(':').next()?.trim();
    if captured.is_empty() {
        return None;
    }
    if captured.eq_ignore_ascii_case("CID_STWHERO") {
        return Some("CID_883_Athena_Commando_M_ChOneJonesy".to_string());
    }
    Some(captured.to_string())
}

enum AvatarFetchOutcome {
    Found(String),
    ConfirmedEmpty,
    AuthExpired,
    TransientError,
}

async fn fetch_skin_from_avatar_service_outcome(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
) -> AvatarFetchOutcome {
    let url = format!("{AVATAR_SERVICE_HOST}/v1/avatar/fortnite/ids?accountIds={account_id}");
    let Ok(resp) = http
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
    else {
        return AvatarFetchOutcome::TransientError;
    };
    let status = resp.status().as_u16();
    if status == 401 {
        return AvatarFetchOutcome::AuthExpired;
    }
    if !resp.status().is_success() {
        return AvatarFetchOutcome::TransientError;
    }
    let Ok(arr) = resp.json::<Vec<Value>>().await else {
        return AvatarFetchOutcome::TransientError;
    };
    let Some(avatar_id) = arr
        .first()
        .and_then(|v| v.get("avatarId"))
        .and_then(|v| v.as_str())
    else {
        return AvatarFetchOutcome::ConfirmedEmpty;
    };
    match parse_avatar_service_character_id(avatar_id) {
        Some(sid) => AvatarFetchOutcome::Found(sid),
        None => AvatarFetchOutcome::ConfirmedEmpty,
    }
}

async fn fetch_skin_from_avatar_service(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
) -> Option<String> {
    match fetch_skin_from_avatar_service_outcome(http, token, account_id).await {
        AvatarFetchOutcome::Found(sid) => Some(sid),
        _ => None,
    }
}

fn extract_skin_from_locker_json(data: &Value) -> Option<String> {
    let char_loadout = data
        .pointer("/activeLoadoutGroup/loadouts/CosmeticLoadout:LoadoutSchema_Character");

    // 1. Direct activeLoadoutGroup slots
    if let Some(slots) = char_loadout
        .and_then(|v| v.get("loadoutSlots"))
        .and_then(|v| v.as_array())
    {
        for slot in slots {
            if let Some(id) = slot.get("equippedItemId").and_then(|v| v.as_str()) {
                if let Some(stripped) = strip_athena_character_prefix(id) {
                    return Some(stripped);
                }
            }
        }
    }

    // 2. Linked preset
    if let Some(preset_id) = char_loadout
        .and_then(|v| v.get("linkedPresetId"))
        .and_then(|v| v.as_str())
    {
        if let Some(presets) = data.get("loadoutPresets").and_then(|v| v.as_array()) {
            for preset in presets {
                if preset.get("presetId").and_then(|v| v.as_str()) == Some(preset_id) {
                    if let Some(slots) = preset.get("loadoutSlots").and_then(|v| v.as_array()) {
                        for slot in slots {
                            if let Some(id) = slot.get("equippedItemId").and_then(|v| v.as_str()) {
                                if let Some(stripped) = strip_athena_character_prefix(id) {
                                    return Some(stripped);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Most recently updated character preset
    if let Some(presets) = data.get("loadoutPresets").and_then(|v| v.as_array()) {
        let mut best: Option<(&str, String)> = None;
        for preset in presets {
            if preset.get("loadoutType").and_then(|v| v.as_str())
                != Some("CosmeticLoadout:LoadoutSchema_Character")
            {
                continue;
            }
            let updated = preset
                .get("updatedTime")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if let Some(slots) = preset.get("loadoutSlots").and_then(|v| v.as_array()) {
                for slot in slots {
                    if let Some(id) = slot.get("equippedItemId").and_then(|v| v.as_str()) {
                        if let Some(stripped) = strip_athena_character_prefix(id) {
                            if best.as_ref().map(|(t, _)| updated > *t).unwrap_or(true) {
                                best = Some((updated, stripped));
                            }
                        }
                    }
                }
            }
        }
        if let Some((_, skin)) = best {
            return Some(skin);
        }
    }
    None
}

fn strip_athena_character_prefix(raw: &str) -> Option<String> {
    let idx = raw.to_ascii_lowercase().find("athenacharacter:")?;
    let val = raw[idx + "athenacharacter:".len()..].trim();
    if val.is_empty() {
        None
    } else {
        Some(val.to_string())
    }
}

async fn fetch_skin_from_locker_v4(
    http: &reqwest::Client,
    token: &str,
    account_id: &str,
) -> Option<String> {
    let url = format!(
        "{FORTNITE_LOCKER_HOST}/api/locker/v4/{FORTNITE_DEPLOYMENT_ID}/account/{account_id}/items"
    );
    let resp = http
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("X-EpicGames-Language", "tr")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let data: Value = resp.json().await.ok()?;
    extract_skin_from_locker_json(&data)
}

async fn fetch_active_skin_id_fallbacks(
    http: &reqwest::Client,
    eg1_token: &str,
    account_id: &str,
    device_id: &str,
) -> Option<String> {
    // 2. Fortnite Locker v4 with eg1 token
    if let Some(skin) = fetch_skin_from_locker_v4(http, eg1_token, account_id).await {
        return Some(skin);
    }

    // 3. Exchange eg1 -> Switch Fortnite client token (with X-Epic-Device-ID) and retry Locker v4
    if let Ok(ex_code) = fetch_raw_exchange_code(http, eg1_token).await {
        if let Ok(resp) = http
            .post(format!("{ACCOUNT_SERVICE_HOST}/account/api/oauth/token"))
            .header("Authorization", format!("Basic {SWITCH_CLIENT_BASIC_AUTH}"))
            .header("X-Epic-Device-ID", device_id)
            .form(&[
                ("grant_type", "exchange_code"),
                ("exchange_code", ex_code.as_str()),
                ("token_type", "eg1"),
            ])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(tok_data) = resp.json::<OAuthTokenResponse>().await {
                    if let Some(skin) =
                        fetch_skin_from_locker_v4(http, &tok_data.access_token, account_id).await
                    {
                        return Some(skin);
                    }
                    if let Some(skin) =
                        fetch_skin_from_avatar_service(http, &tok_data.access_token, account_id)
                            .await
                    {
                        return Some(skin);
                    }
                }
            }
        }
    }

    // 4. Fallback: Athena QueryProfile (favorite_character or loadout item)
    let mcp_url = format!(
        "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/QueryProfile?profileId=athena&rvn=-1"
    );
    if let Ok(resp) = http
        .post(&mcp_url)
        .header("Authorization", format!("Bearer {eg1_token}"))
        .header("Content-Type", "application/json")
        .body("{}")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(data) = resp.json::<Value>().await {
                let items = data
                    .pointer("/profileChanges/0/profile/items")
                    .and_then(|v| v.as_object());
                let attrs = data.pointer("/profileChanges/0/profile/stats/attributes");
                if let (Some(items_map), Some(attrs_val)) = (items, attrs) {
                    if let Some(fav) = attrs_val.get("favorite_character").and_then(|v| v.as_str())
                    {
                        if let Some(tid) = items_map
                            .get(fav)
                            .and_then(|i| i.get("templateId"))
                            .and_then(|v| v.as_str())
                        {
                            if let Some(stripped) = strip_athena_character_prefix(tid) {
                                return Some(stripped);
                            }
                        }
                    }
                    // Check sandbox_loadout / CosmeticLocker items
                    if let Some(loadouts) = attrs_val.get("loadouts").and_then(|v| v.as_array()) {
                        for lid in loadouts.iter().filter_map(|v| v.as_str()) {
                            if let Some(char_val) = items_map
                                .get(lid)
                                .and_then(|i| {
                                    i.pointer("/attributes/locker_slots_data/slots/Character/items/0")
                                })
                                .and_then(|v| v.as_str())
                            {
                                if let Some(stripped) = strip_athena_character_prefix(char_val) {
                                    return Some(stripped);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn rarity_hex(rarity: &str) -> &'static str {
    match rarity.to_lowercase().as_str() {
        "legendary" => "#f59e0b",
        "epic" => "#a855f7",
        "rare" => "#38bdf8",
        "uncommon" => "#22c55e",
        "marvel" => "#ef4444",
        "dc" => "#3b82f6",
        "icon" => "#06b6d4",
        "gaminglegends" => "#6366f1",
        "shadow" => "#94a3b8",
        "slurp" => "#2dd4bf",
        "frozen" => "#7dd3fc",
        "lava" => "#f97316",
        "starwars" => "#eab308",
        _ => "#64748b",
    }
}

/// Ensures brand-new Epic accounts have an EOS Product User ID & basic FN profiles initialized.
async fn ensure_new_account_ready(
    http: &reqwest::Client,
    eg1_token: &str,
    account_id: &str,
    device_id: &str,
) -> Result<()> {
    let nonce = format!("nexus_{}", uuid::Uuid::new_v4().simple());
    let resp = http
        .post(format!("{EOS_AUTH_HOST}/auth/v1/oauth/token"))
        .header("Authorization", format!("Basic {IOS_CLIENT_BASIC_AUTH}"))
        .header("X-Epic-Device-ID", device_id)
        .form(&[
            ("grant_type", "external_auth"),
            ("external_auth_type", "epicgames_access_token"),
            ("external_auth_token", eg1_token),
            ("deployment_id", FORTNITE_DEPLOYMENT_ID),
            ("nonce", nonce.as_str()),
        ])
        .send()
        .await?;

    if resp.status().as_u16() == 404 {
        if let Ok(eos_data) = resp.json::<Value>().await {
            let err_code = eos_data.get("errorCode").and_then(|v| v.as_str());
            let cont_token = eos_data.get("continuation_token").and_then(|v| v.as_str());
            if err_code == Some("errors.com.epicgames.eos.auth.user_not_found") {
                if let Some(ct) = cont_token {
                    let _ = http
                        .post(format!("{EOS_AUTH_HOST}/auth/v1/users"))
                        .header("Authorization", format!("Bearer {ct}"))
                        .json(&serde_json::json!({ "deployment_id": FORTNITE_DEPLOYMENT_ID }))
                        .send()
                        .await;

                    for (op, body) in [
                        ("ClientQuestLogin?profileId=athena&rvn=-1", serde_json::json!({})),
                        (
                            "SetMtxPlatform?profileId=common_core&rvn=-1",
                            serde_json::json!({ "newPlatform": "EpicPC" }),
                        ),
                    ] {
                        let _ = http
                            .post(format!(
                                "{FORTNITE_MCP_HOST}/fortnite/api/game/v2/profile/{account_id}/client/{op}"
                            ))
                            .header("Authorization", format!("Bearer {eg1_token}"))
                            .json(&body)
                            .send()
                            .await;
                    }
                }
            }
        }
    }
    Ok(())
}

/// Revokes the Device Auth on Epic's server so the device credential is permanently invalidated.
pub async fn revoke_device_auth(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<()> {
    let token = ensure_eg1_token(http, account, false).await?;
    let _ = http
        .delete(format!(
            "{ACCOUNT_SERVICE_HOST}/account/api/public/account/{}/deviceAuth/{}",
            account.account_id, account.device_id
        ))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await;
    Ok(())
}

/// Returns full developer/token bundle for an account (Device Auth + eg1 + Launcher tokens).
pub async fn get_account_tokens_bundle(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<AccountTokensBundle> {
    let eg1 = ensure_eg1_token(http, account, false).await?;
    let launcher = ensure_launcher_token(http, account, false).await?;
    Ok(AccountTokensBundle {
        account_id: account.account_id.clone(),
        display_name: account.display_name.clone(),
        device_id: account.device_id.clone(),
        secret: account.secret.clone(),
        eg1_access_token: eg1,
        eg1_expires_at: account
            .access_token_expires_at
            .clone()
            .unwrap_or_default(),
        launcher_access_token: launcher,
        launcher_expires_at: account
            .launcher_access_token_expires_at
            .clone()
            .unwrap_or_default(),
    })
}

/// Builds an RFC 9449 ES256 `dpop+jwt` proof header for Epic Games Launcher v2 OAuth requests.
pub fn create_dpop_proof(
    signing_key: &p256::ecdsa::SigningKey,
    method: &str,
    raw_url: &str,
    nonce: Option<&str>,
) -> Result<String> {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use p256::ecdsa::{signature::Signer, Signature};

    let point = signing_key.verifying_key().to_encoded_point(false);
    let (Some(x_bytes), Some(y_bytes)) = (point.x(), point.y()) else {
        return Err(LauncherError::Auth("DPoP P-256 anahtarı üretilemedi.".into()));
    };

    let mut target = url::Url::parse(raw_url)
        .map_err(|e| LauncherError::Auth(format!("Geçersiz DPoP URL: {e}")))?;
    target.set_query(None);
    target.set_fragment(None);

    let header = serde_json::json!({
        "typ": "dpop+jwt",
        "alg": "ES256",
        "jwk": {
            "kty": "EC",
            "crv": "P-256",
            "x": URL_SAFE_NO_PAD.encode(x_bytes.as_slice()),
            "y": URL_SAFE_NO_PAD.encode(y_bytes.as_slice()),
        }
    });

    let mut claims = serde_json::json!({
        "htm": method.to_ascii_uppercase(),
        "htu": target.as_str(),
        "jti": uuid::Uuid::new_v4().simple().to_string(),
        "iat": Utc::now().timestamp(),
    });
    if let Some(n) = nonce.filter(|s| !s.is_empty()) {
        claims["nonce"] = serde_json::Value::String(n.to_string());
    }

    let hdr_b64 = URL_SAFE_NO_PAD.encode(header.to_string().as_bytes());
    let claims_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{hdr_b64}.{claims_b64}");

    let sig: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes().as_slice());
    Ok(format!("{signing_input}.{sig_b64}"))
}

async fn fetch_exchange_code_for_client(
    http: &reqwest::Client,
    bearer_token: &str,
    consuming_client_id: Option<&str>,
) -> Result<String> {
    let url = match consuming_client_id {
        Some(cid) => format!(
            "{ACCOUNT_SERVICE_PROD03}/account/api/oauth/exchange?consumingClientId={cid}"
        ),
        None => format!("{ACCOUNT_SERVICE_PROD03}/account/api/oauth/exchange"),
    };
    let resp = http
        .get(&url)
        .header("Authorization", format!("Bearer {bearer_token}"))
        .header("Accept", "application/json")
        .header("User-Agent", EGLV2_USER_AGENT)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(LauncherError::EpicApi {
            status,
            message: format!("EGLv2 exchange kodu alınamadı: {text}"),
        });
    }
    let data: ExchangeResponse = resp.json().await?;
    Ok(data.code)
}

/// Mints a short-lived Epic Games Launcher v2 `eg1` access token from an existing stored account
/// using `exchange_code` + ES256 DPoP proof (zero re-login required).
pub async fn mint_eglv2_token(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<String> {
    mint_eglv2_token_for_client(http, account, EGLV2_CLIENT_ID, EGLV2_CLIENT_SECRET).await
}

/// Mints an EGLv2 `eg1` access token for a specific `egs-desktop` SISU client id/secret pair.
pub async fn mint_eglv2_token_for_client(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    client_id: &str,
    client_secret: &str,
) -> Result<String> {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    // Prefer our existing launcher token (or fall back to iOS eg1 token) to mint an exchange code
    let source_token = match ensure_launcher_token(http, account, false).await {
        Ok(t) => t,
        Err(_) => ensure_eg1_token(http, account, false).await?,
    };

    let ex_code = match fetch_exchange_code_for_client(http, &source_token, Some(client_id)).await {
        Ok(c) => c,
        Err(LauncherError::EpicApi { status: 401, .. }) => {
            let fresh = ensure_eg1_token(http, account, true).await?;
            fetch_exchange_code_for_client(http, &fresh, Some(client_id)).await?
        }
        Err(_) => {
            // Fallback: try un-scoped exchange code (some client combinations reject consumingClientId)
            let eg1 = ensure_eg1_token(http, account, false).await?;
            fetch_exchange_code_for_client(http, &eg1, None).await?
        }
    };

    let signing_key = p256::ecdsa::SigningKey::random(&mut rand_core::OsRng);
    let basic_auth = STANDARD.encode(format!("{client_id}:{client_secret}"));
    let token_url = format!("{ACCOUNT_SERVICE_PROD03}/account/api/oauth/token");

    let mut dpop_nonce: Option<String> = None;
    for attempt in 0..2 {
        let dpop = create_dpop_proof(&signing_key, "POST", &token_url, dpop_nonce.as_deref())?;
        let resp = http
            .post(&token_url)
            .header("Authorization", format!("Basic {basic_auth}"))
            .header("DPoP", dpop)
            .header("Accept", "application/json")
            .header("User-Agent", EGLV2_USER_AGENT)
            .form(&[
                ("grant_type", "exchange_code"),
                ("exchange_code", ex_code.as_str()),
                ("token_type", "eg1"),
            ])
            .timeout(std::time::Duration::from_secs(20))
            .send()
            .await?;

        let next_nonce = resp
            .headers()
            .get("dpop-nonce")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();

        if status.is_success() {
            let data: OAuthTokenResponse = serde_json::from_str(&body_text)?;
            if !data.access_token.is_empty() {
                return Ok(data.access_token);
            }
        }

        let lower = body_text.to_ascii_lowercase();
        let needs_nonce_retry = attempt == 0
            && (lower.contains("use_dpop_nonce")
                || lower.contains("invalid_dpop_proof")
                || next_nonce.is_some());
        if needs_nonce_retry {
            dpop_nonce = next_nonce;
            continue;
        }

        return Err(LauncherError::EpicApi {
            status: status.as_u16(),
            message: format!("EGLv2 token alınamadı: {body_text}"),
        });
    }

    Err(LauncherError::Auth("EGLv2 token alınamadı.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_valid_es256_dpop_jwt() {
        let key = p256::ecdsa::SigningKey::random(&mut rand_core::OsRng);
        let jwt = create_dpop_proof(
            &key,
            "POST",
            "https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/token?foo=1",
            Some("test-nonce-123"),
        )
        .expect("dpop jwt");
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);

        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        use base64::Engine;
        let hdr: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
        let clm: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
        let sig = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        assert_eq!(hdr["typ"], "dpop+jwt");
        assert_eq!(hdr["alg"], "ES256");
        assert_eq!(hdr["jwk"]["crv"], "P-256");
        assert_eq!(
            clm["htu"],
            "https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/token"
        );
        assert_eq!(clm["nonce"], "test-nonce-123");
        assert_eq!(sig.len(), 64);
    }
}
