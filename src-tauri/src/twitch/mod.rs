pub mod auth;
pub mod gql;
pub mod miner;
pub mod storage;

use std::time::Duration;

// ── Twitch API & Persisted Query Constants (synced with NexusDROP / umut.py) ─
pub const ANDROID_CLIENT_ID: &str = "kd1unb4b3q4t58fwlpcbzcbnm76a8fp";
pub const WEB_CLIENT_ID: &str = "kimne78kx3ncx6brgo4mv6wki5h1ko";
pub const DEVICE_CLIENT_ID: &str = "ue6666qo983tsx6so1t0vnawi233wa";
pub const UNSUPPORTED_LGTV_CLIENT_ID: &str = "jzkbprff40iqj646a697cyrvl0zt2m6";

pub const GQL_URL: &str = "https://gql.twitch.tv/gql";
pub const HELIX_BASE_URL: &str = "https://api.twitch.tv/helix";
pub const TWITCH_TRACK_URL: &str = "https://beacon.twitch.tv/track";
pub const TWITCH_TRACK_BACKUP: &str = "https://spade.twitch.tv/track";
pub const TWITCH_TRACK_TROWEL: &str = "https://trowel.twitch.tv/track";
pub const DROP_TAG_ID: &str = "c2542d6d-cd10-4532-919b-3d19f30a768b";

pub const CHROME_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
pub const ANDROID_UA: &str =
    "Dalvik/2.1.0 (Linux; U; Android 15; SM-G977N Build/BP1A.250505.005)";
pub const TRACK_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

// Persisted Query SHA-256 Hashes
pub const DROP_CHANNEL_PROGRESS_HASH: &str =
    "ec6d1267667ef9e0bfbe11eef9e04e344b0a5384c4300dc685e75c27ac7b5a0b";
pub const PQ_CHANNEL_SHELL: &str =
    "580ab410bcd0c1ad194224957ae2241e5d252b2c5173d8e0cce9d32d5bb14efe";
pub const PQ_CORE_ACTIONS_CURRENT_USER: &str =
    "6b5b63a013cf66a995d61f71a508ab5c8e4473350c5d4136f846ba65e8101e95";
pub const PQ_VIEWER_DROPS_DASHBOARD: &str =
    "5a4da2ab3d5b47c9f9ce864e727b2cb346af1e3ea8b897fe8f704a97ff017619";
pub const PQ_CAMPAIGN_DETAILS: &str =
    "039277bf98f3130929262cc7c6efd9c141ca3749cb6dca442fc8ead9a53f77c1";
pub const PQ_AVAILABLE_DROPS: &str =
    "782dad0f032942260171d2d80a654f88bdd0c5a9dddc392e9bc92218a0f42d20";
pub const PQ_STREAM_INFO: &str =
    "198492e0857f6aedead9665c81c5a06d67b25b58034649687124083ff288597d";
pub const PQ_INVENTORY: &str =
    "d86775d0ef16a63a33ad52e80eaff963b2d5b72fada7c991504a57496e1d8e4b";
pub const PQ_CLAIM_DROP: &str =
    "a455deea71bdc9015b78eb49f4acfbce8baa7ccbedd28e549bb025bd0f751930";
pub const PQ_DROP_CURRENT_SESSION: &str =
    "4d06b702d25d652afb9ef835d2a550031f1cf762b193523a92166f40ea3d142b";
pub const PQ_PLAYBACK_ACCESS_TOKEN: &str =
    "ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9";

pub fn build_twitch_http_client() -> reqwest::Client {
    // Use HTTP/1.1 (matching aiohttp / umut.py, curl.exe, and PowerShell Invoke-WebRequest)
    // with TLS 1.2+, native-tls ALPN (`http/1.1`), Title-Case HTTP/1.1 headers, and TCP_NODELAY:
    // avoids HTTP/2 stalls on `h2.twitch.map.fastly.net` and eliminates legacy SSL3/TLS1.0/no-ALPN
    // ClientHello anomalies on strict Turkish ISP / CG-NAT / DPI paths.
    reqwest::Client::builder()
        .user_agent(CHROME_UA)
        .http1_only()
        .http1_title_case_headers()
        .min_tls_version(reqwest::tls::Version::TLS_1_2)
        .tcp_nodelay(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(25))
        .pool_max_idle_per_host(16)
        .tcp_keepalive(Duration::from_secs(30))
        .build()
        .expect("Failed to initialize Twitch HTTP client")
}

pub fn make_device_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Returns the Client-Id to send to `gql.twitch.tv`.
/// Prefers `ANDROID_CLIENT_ID` (`kd1unb4b...`) for `DEVICE_CLIENT_ID` (`ue6666qo...`) tokens
/// because Twitch blocks/empties `ue6666qo...` and `kimne78k...` GQL drop responses on
/// CG-NAT ISPs (e.g. Superonline) while `ANDROID_CLIENT_ID` Persisted Queries succeed cleanly!
pub fn effective_client_id(token_client_id: &str, override_client_id: Option<&str>) -> String {
    if let Some(cid) = override_client_id {
        if !cid.is_empty() && cid != UNSUPPORTED_LGTV_CLIENT_ID {
            return cid.to_string();
        }
    }
    if token_client_id == DEVICE_CLIENT_ID
        || token_client_id.is_empty()
        || token_client_id == UNSUPPORTED_LGTV_CLIENT_ID
    {
        return ANDROID_CLIENT_ID.to_string();
    }
    token_client_id.to_string()
}

/// Returns the token's own Client-Id required by Twitch Helix REST API (`api.twitch.tv/helix`)
/// and OAuth endpoints (`id.twitch.tv/oauth2`).
pub fn helix_client_id(token_client_id: &str) -> String {
    if !token_client_id.is_empty() && token_client_id != UNSUPPORTED_LGTV_CLIENT_ID {
        return token_client_id.to_string();
    }
    DEVICE_CLIENT_ID.to_string()
}
