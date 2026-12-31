use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::error::{LauncherError, Result};
use crate::twitch::storage::StoredTwitchAccount;
use crate::twitch::{
    make_device_id, ANDROID_CLIENT_ID, CHROME_UA, DEVICE_CLIENT_ID, GQL_URL, HELIX_BASE_URL,
    PQ_CHANNEL_SHELL, UNSUPPORTED_LGTV_CLIENT_ID, WEB_CLIENT_ID,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwitchDeviceCodeSession {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone)]
pub enum TwitchAuthPollResult {
    Pending,
    SlowDown,
    Expired,
    Denied(String),
    Completed(StoredTwitchAccount),
}

#[derive(Debug, Clone)]
pub struct ValidatedTwitchToken {
    pub user_id: String,
    pub login: String,
    pub client_id: String,
    pub expires_in: Option<u64>,
}

#[derive(Debug, Clone)]
pub enum TokenValidationOutcome {
    Valid(ValidatedTwitchToken),
    Unauthorized(String),
    UnsupportedClient(String),
    TransientError(String),
}

#[derive(Debug, Clone, Default)]
pub struct TwitchUserProfile {
    pub id: Option<String>,
    pub login: Option<String>,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
}

/// Step 1 of Twitch Device OAuth flow (first-party device session, matching umut.py).
pub async fn start_twitch_device_auth(http: &reqwest::Client) -> Result<TwitchDeviceCodeSession> {
    let resp = http
        .post("https://id.twitch.tv/oauth2/device")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&[("client_id", DEVICE_CLIENT_ID), ("scopes", "user:read:email")])
        .send()
        .await?;

    let status = resp.status();
    let body: serde_json::Value = resp.json().await.map_err(|e| {
        LauncherError::Auth(format!("Twitch cihaz kodu yanıtı çözülemedi: {e}"))
    })?;

    if !status.is_success() || body.get("device_code").and_then(|v| v.as_str()).is_none() {
        let msg = body
            .get("message")
            .or_else(|| body.get("error_description"))
            .or_else(|| body.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("Twitch yetkilendirme kodu alınamadı.");
        return Err(LauncherError::Auth(format!("Twitch giriş hatası: {msg}")));
    }

    let device_code = body["device_code"].as_str().unwrap_or_default().to_string();
    let user_code = body
        .get("user_code")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let verification_uri = body
        .get("verification_uri_complete")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("https://www.twitch.tv/activate?device-code={user_code}"));
    let expires_in = body
        .get("expires_in")
        .and_then(|v| v.as_u64())
        .unwrap_or(1800);
    let interval = body
        .get("interval")
        .and_then(|v| v.as_u64())
        .unwrap_or(5)
        .max(5);

    Ok(TwitchDeviceCodeSession {
        device_code,
        user_code,
        verification_uri,
        expires_in,
        interval,
    })
}

/// Step 2 of Twitch Device OAuth flow: poll once for completion.
pub async fn poll_twitch_device_auth(
    http: &reqwest::Client,
    device_code: &str,
) -> Result<TwitchAuthPollResult> {
    let resp = http
        .post("https://id.twitch.tv/oauth2/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&[
            ("client_id", DEVICE_CLIENT_ID),
            ("device_code", device_code),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ])
        .send()
        .await?;

    let body: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return Ok(TwitchAuthPollResult::Pending),
    };

    if let Some(access_token) = body.get("access_token").and_then(|v| v.as_str()) {
        let refresh_token = body
            .get("refresh_token")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .filter(|s| !s.is_empty());

        let account = build_stored_account_from_token(
            http,
            access_token,
            refresh_token,
            Some(DEVICE_CLIENT_ID),
        )
        .await?;
        return Ok(TwitchAuthPollResult::Completed(account));
    }

    let err = body
        .get("message")
        .or_else(|| body.get("error"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_lowercase();

    if err.contains("authorization_pending") || err.is_empty() {
        return Ok(TwitchAuthPollResult::Pending);
    }
    if err.contains("slow_down") {
        return Ok(TwitchAuthPollResult::SlowDown);
    }
    if err.contains("expired") || err.contains("invalid device code") {
        return Ok(TwitchAuthPollResult::Expired);
    }
    Ok(TwitchAuthPollResult::Denied(err))
}

/// Login directly with a raw Twitch OAuth token (validates live against Twitch).
pub async fn login_with_twitch_token(
    http: &reqwest::Client,
    raw_token: &str,
) -> Result<StoredTwitchAccount> {
    let cleaned = raw_token
        .trim()
        .trim_start_matches("OAuth ")
        .trim_start_matches("oauth:")
        .trim_start_matches("Bearer ")
        .trim();
    if cleaned.len() < 15 {
        return Err(LauncherError::Auth(
            "Geçersiz Twitch OAuth token formatı.".into(),
        ));
    }
    build_stored_account_from_token(http, cleaned, None, None).await
}

/// Validates an OAuth token via `https://id.twitch.tv/oauth2/validate`,
/// distinguishing true 401 expiration from transient network / 5xx errors so
/// temporary connection or ISP hiccups never wipe a valid user session.
pub async fn validate_twitch_token_detailed(
    http: &reqwest::Client,
    token: &str,
) -> TokenValidationOutcome {
    if token.trim().is_empty() {
        return TokenValidationOutcome::Unauthorized("Twitch erişim anahtarı boş.".into());
    }

    let resp = match http
        .get("https://id.twitch.tv/oauth2/validate")
        .header("Authorization", format!("OAuth {token}"))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return TokenValidationOutcome::TransientError(format!(
                "Twitch doğrulama sunucusuna ulaşılamadı: {e}"
            ));
        }
    };

    let status = resp.status();
    if status.as_u16() == 401 {
        let detail = resp
            .text()
            .await
            .ok()
            .and_then(|t| {
                serde_json::from_str::<serde_json::Value>(&t)
                    .ok()
                    .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(str::to_string))
            })
            .unwrap_or_else(|| "invalid access token".into());
        return TokenValidationOutcome::Unauthorized(format!(
            "Twitch oturumu geçersiz veya süresi dolmuş (401: {detail})."
        ));
    }
    if !status.is_success() {
        return TokenValidationOutcome::TransientError(format!(
            "Twitch doğrulama sunucusu geçici hata döndürdü (HTTP {}).",
            status.as_u16()
        ));
    }

    let body: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            return TokenValidationOutcome::TransientError(format!(
                "Twitch doğrulama yanıtı okunamadı: {e}"
            ));
        }
    };

    let client_id = body
        .get("client_id")
        .and_then(|v| v.as_str())
        .unwrap_or(ANDROID_CLIENT_ID)
        .to_string();

    if client_id == UNSUPPORTED_LGTV_CLIENT_ID {
        return TokenValidationOutcome::UnsupportedClient(
            "Bu eski TV token türü GQL drop API'sini desteklemiyor. Lütfen tarayıcıyla yeniden giriş yapın."
                .into(),
        );
    }

    let user_id = body
        .get("user_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let login = body
        .get("login")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    if user_id.is_empty() && login.is_empty() {
        return TokenValidationOutcome::TransientError(
            "Twitch kullanıcı bilgileri doğrulanamadı.".into(),
        );
    }

    let expires_in = body.get("expires_in").and_then(|v| v.as_u64());

    TokenValidationOutcome::Valid(ValidatedTwitchToken {
        user_id,
        login,
        client_id,
        expires_in,
    })
}

/// Validates an OAuth token via `https://id.twitch.tv/oauth2/validate`.
pub async fn validate_twitch_token(
    http: &reqwest::Client,
    token: &str,
) -> Result<ValidatedTwitchToken> {
    match validate_twitch_token_detailed(http, token).await {
        TokenValidationOutcome::Valid(v) => Ok(v),
        TokenValidationOutcome::Unauthorized(msg)
        | TokenValidationOutcome::UnsupportedClient(msg)
        | TokenValidationOutcome::TransientError(msg) => Err(LauncherError::Auth(msg)),
    }
}

/// Attempts to refresh a Twitch OAuth token if a refresh_token was issued during device auth.
pub async fn try_refresh_twitch_token(
    http: &reqwest::Client,
    refresh_token: &str,
    client_id: &str,
) -> Option<(String, Option<String>)> {
    let resp = http
        .post("https://id.twitch.tv/oauth2/token")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .form(&[
            ("client_id", client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body: serde_json::Value = resp.json().await.ok()?;
    let new_access = body.get("access_token")?.as_str()?.to_string();
    let new_refresh = body
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty());
    Some((new_access, new_refresh))
}

/// Fetches persistent `unique_id` cookie from `m.twitch.tv` (falling back to a random 32-char ID).
pub async fn fetch_unique_id(http: &reqwest::Client) -> String {
    if let Ok(resp) = http
        .get("https://m.twitch.tv")
        .header("Accept", "*/*")
        .send()
        .await
    {
        for val in resp.headers().get_all(reqwest::header::SET_COOKIE) {
            if let Ok(cookie) = val.to_str() {
                if let Some(rest) = cookie.strip_prefix("unique_id=") {
                    if let Some(uid) = rest.split(';').next() {
                        let trimmed = uid.trim();
                        if !trimmed.is_empty() {
                            return trimmed.to_string();
                        }
                    }
                }
            }
        }
    }
    make_device_id()
}

/// Fetches Twitch profile (300x300 avatar, displayName, login, id) using:
/// 1) Official Twitch Helix REST API (`GET /helix/users`) — bypasses `gql.twitch.tv` WAF & inline-query shadow-drops!
/// 2) Persisted Query `ChannelShell` (`580ab410...`) with the user's OAuth token + Client-Id
/// 3) Inline `currentUser` fallback
pub async fn fetch_twitch_user_profile_authenticated(
    http: &reqwest::Client,
    access_token: &str,
    client_id: &str,
    device_id: &str,
) -> TwitchUserProfile {
    if access_token.trim().is_empty() {
        return TwitchUserProfile::default();
    }
    let helix_cid = crate::twitch::helix_client_id(client_id);
    let gql_cid = crate::twitch::effective_client_id(client_id, None);

    // 1. Primary: Official Helix REST API (`GET https://api.twitch.tv/helix/users`)
    // Must send the token's own Client-Id (`helix_cid`); works on EVERY IP/ISP including Superonline!
    if let Ok(resp) = http
        .get(format!("{HELIX_BASE_URL}/users"))
        .header("Client-Id", &helix_cid)
        .header("Authorization", format!("Bearer {access_token}"))
        .header("User-Agent", CHROME_UA)
        .timeout(std::time::Duration::from_secs(12))
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(data) = resp.json::<serde_json::Value>().await {
                if let Some(u) = data
                    .get("data")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| arr.first())
                {
                    let profile = TwitchUserProfile {
                        id: u
                            .get("id")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        login: u
                            .get("login")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        display_name: u
                            .get("display_name")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        avatar_url: u
                            .get("profile_image_url")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                    };
                    if profile.avatar_url.is_some() || profile.display_name.is_some() {
                        return profile;
                    }
                }
            }
        }
    }

    // 2. Fallback: Authenticated inline `currentUser` GQL via ANDROID_CLIENT_ID
    let payload = json!({
        "query": "query { currentUser { id login displayName profileImageURL(width: 300) } }",
        "variables": {}
    });

    let mut req = http
        .post(GQL_URL)
        .header("Client-Id", &gql_cid)
        .header("Authorization", format!("OAuth {access_token}"))
        .header("Content-Type", "application/json")
        .header("User-Agent", CHROME_UA)
        .header("Accept", "*/*")
        .timeout(std::time::Duration::from_secs(12));
    if !device_id.is_empty() {
        req = req.header("X-Device-Id", device_id);
    }
    if gql_cid == WEB_CLIENT_ID {
        req = req
            .header("Origin", "https://www.twitch.tv")
            .header("Referer", "https://www.twitch.tv/");
    }

    if let Ok(r) = req.json(&payload).send().await {
        if r.status().is_success() {
            if let Ok(data) = r.json::<serde_json::Value>().await {
                if let Some(u) = data.pointer("/data/currentUser").filter(|v| !v.is_null()) {
                    return TwitchUserProfile {
                        id: u.get("id").and_then(|v| v.as_str()).map(str::to_string),
                        login: u.get("login").and_then(|v| v.as_str()).map(str::to_string),
                        display_name: u
                            .get("displayName")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                        avatar_url: u
                            .get("profileImageURL")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                    };
                }
            }
        }
    }
    TwitchUserProfile::default()
}

/// Fetches Twitch profile (300x300 avatar, displayName, login, id) via Persisted Query
/// `ChannelShell` (with `DEVICE_CLIENT_ID`), falling back to public Web GQL.
pub async fn fetch_twitch_user_profile(
    http: &reqwest::Client,
    login: Option<&str>,
    user_id: Option<&str>,
) -> TwitchUserProfile {
    // 1. Primary: Persisted Query `ChannelShell` with DEVICE_CLIENT_ID (works even where inline GQL is shadow-blocked)
    if let Some(l) = login.filter(|s| !s.is_empty()) {
        let pq_payload = json!({
            "operationName": "ChannelShell",
            "variables": { "login": l.to_lowercase() },
            "extensions": {
                "persistedQuery": {
                    "version": 1,
                    "sha256Hash": PQ_CHANNEL_SHELL
                }
            }
        });
        if let Ok(r) = http
            .post(GQL_URL)
            .header("Client-Id", ANDROID_CLIENT_ID)
            .header("Content-Type", "application/json")
            .header("User-Agent", crate::twitch::ANDROID_UA)
            .timeout(std::time::Duration::from_secs(10))
            .json(&pq_payload)
            .send()
            .await
        {
            if r.status().is_success() {
                if let Ok(data) = r.json::<serde_json::Value>().await {
                    if let Some(u) = data.pointer("/data/userOrError").filter(|v| !v.is_null()) {
                        let profile = TwitchUserProfile {
                            id: u.get("id").and_then(|v| v.as_str()).map(str::to_string),
                            login: u.get("login").and_then(|v| v.as_str()).map(str::to_string),
                            display_name: u
                                .get("displayName")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            avatar_url: u
                                .get("profileImageURL")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                        };
                        if profile.avatar_url.is_some() || profile.id.is_some() {
                            return profile;
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback: inline public Web GQL
    let payload = if let Some(l) = login.filter(|s| !s.is_empty()) {
        json!({
            "query": "query($login: String!) { user(login: $login) { id login displayName profileImageURL(width: 300) } }",
            "variables": { "login": l }
        })
    } else if let Some(uid) = user_id.filter(|s| !s.is_empty()) {
        json!({
            "query": "query($id: ID!) { user(id: $id) { id login displayName profileImageURL(width: 300) } }",
            "variables": { "id": uid }
        })
    } else {
        return TwitchUserProfile::default();
    };

    let resp = http
        .post(GQL_URL)
        .header("Client-Id", WEB_CLIENT_ID)
        .header("Content-Type", "application/json")
        .header("User-Agent", CHROME_UA)
        .json(&payload)
        .send()
        .await;

    if let Ok(r) = resp {
        if r.status().is_success() {
            if let Ok(data) = r.json::<serde_json::Value>().await {
                if let Some(u) = data.pointer("/data/user") {
                    if !u.is_null() {
                        return TwitchUserProfile {
                            id: u.get("id").and_then(|v| v.as_str()).map(str::to_string),
                            login: u.get("login").and_then(|v| v.as_str()).map(str::to_string),
                            display_name: u
                                .get("displayName")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            avatar_url: u
                                .get("profileImageURL")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                        };
                    }
                }
            }
        }
    }
    TwitchUserProfile::default()
}

async fn build_stored_account_from_token(
    http: &reqwest::Client,
    access_token: &str,
    refresh_token: Option<String>,
    preferred_client_id: Option<&str>,
) -> Result<StoredTwitchAccount> {
    let validated = validate_twitch_token(http, access_token).await?;
    let client_id = if !validated.client_id.is_empty() {
        validated.client_id.clone()
    } else {
        preferred_client_id
            .map(str::to_string)
            .unwrap_or_else(|| DEVICE_CLIENT_ID.to_string())
    };

    let unique_id = fetch_unique_id(http).await;
    let mut profile =
        fetch_twitch_user_profile_authenticated(http, access_token, &client_id, &unique_id).await;
    if profile.avatar_url.is_none() || profile.display_name.is_none() {
        let pub_profile = fetch_twitch_user_profile(
            http,
            if validated.login.is_empty() {
                None
            } else {
                Some(validated.login.as_str())
            },
            if validated.user_id.is_empty() {
                None
            } else {
                Some(validated.user_id.as_str())
            },
        )
        .await;
        if profile.id.is_none() {
            profile.id = pub_profile.id;
        }
        if profile.login.is_none() {
            profile.login = pub_profile.login;
        }
        if profile.display_name.is_none() {
            profile.display_name = pub_profile.display_name;
        }
        if profile.avatar_url.is_none() {
            profile.avatar_url = pub_profile.avatar_url;
        }
    }

    let final_user_id = profile
        .id
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| validated.user_id.clone());
    let final_login = profile
        .login
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| validated.login.clone());
    let final_display = profile
        .display_name
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| final_login.clone());

    if final_user_id.is_empty() {
        return Err(LauncherError::Auth(
            "Twitch hesap kimliği (user_id) alınamadı.".into(),
        ));
    }

    Ok(StoredTwitchAccount {
        user_id: final_user_id,
        login: final_login,
        display_name: final_display,
        avatar_url: profile.avatar_url,
        access_token: access_token.to_string(),
        refresh_token,
        client_id,
        unique_id,
        added_at: Utc::now().to_rfc3339(),
        session_valid: true,
        queue: Vec::new(),
        auto_start: true,
        claimed_drop_ids: Vec::new(),
        claimed_history: Vec::new(),
    })
}
