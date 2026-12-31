pub mod auth;
pub mod chunk;
pub mod downloader;
pub mod extras;
pub mod fortnite;
pub mod img_cache;
pub mod install_api;
pub mod launcher;
pub mod library;
pub mod manifest;
pub mod presence;
pub mod sdl;
pub mod shop;
pub mod social;
pub mod stw;
pub mod third_party;

use std::time::Duration;

/// Epic Games OAuth client basic tokens (matching nexusbot.py proven flows)
/// Nintendo Switch client (used for deviceAuthorization browser flow)
pub const SWITCH_CLIENT_BASIC_AUTH: &str =
    "OThmN2U0MmMyZTNhNGY4NmE3NGViNDNmYmI0MWVkMzk6MGEyNDQ5YTItMDAxYS00NTFlLWFmZWMtM2U4MTI5MDFjNGQ3";

/// Fortnite iOS Game Client (used for persistent Device Auth creation & eg1 tokens)
pub const IOS_CLIENT_BASIC_AUTH: &str =
    "YWY0M2RjNzFkZDkxNDUyMzk2ZmNkZmZiZDdhOGU4YTk6NFlYdlNFQkxGUlBMaDFoekdaQWtmT2k1bXF1cEZvaFo=";

/// Epic Games Launcher Windows Client (used for library, download manifests & game launching)
pub const LAUNCHER_CLIENT_BASIC_AUTH: &str =
    "MzRhMDJjZjhmNDQxNGUyOWIxNTkyMTg3NmRhMzZmOWE6ZGFhZmJjY2M3Mzc3NDUwMzlkZmZlNTNkOTRmYzc2Y2Y=";

/// Epic Games Launcher v2 public SISU client (used for EGLv2 native quickPurchase)
pub const EGLV2_CLIENT_ID: &str = "c85f4c6238b04d3399bc0080e83b83fc";
pub const EGLV2_CLIENT_SECRET: &str = "1371757d-23ee-4676-90cc-f6948e98b7ed";
/// Epic Games Launcher v2 0.137+ SISU client (egs-desktop)
pub const EGLV2_0137_CLIENT_ID: &str = "c85f4c6238b04d3399bc0080e83b83fd";
pub const EGLV2_0137_CLIENT_SECRET: &str = "4da0c20e-f621-490b-ae15-b704d1ddba85";
pub const EGLV2_USER_AGENT: &str = "EpicGamesLauncherV2/0.137.0+gee72a20 (windows)";
pub const PURCHASE_SERVICE_HOST: &str =
    "https://purchase-service-prod-public.cdce.live.use1a.on.epicgames.com/purchase";
pub const EULA_SERVICE_HOST: &str = "https://eulatracking-public-service-prod06.ol.epicgames.com";
pub const ENTITLEMENT_SERVICE_HOST: &str =
    "https://entitlement-public-service-prod08.ol.epicgames.com";

/// Fortnite EOS deployment ID
pub const FORTNITE_DEPLOYMENT_ID: &str = "62a9473a2dca46b29ccf17577fcf42d7";

pub const ACCOUNT_SERVICE_HOST: &str = "https://account-public-service-prod.ol.epicgames.com";
pub const ACCOUNT_SERVICE_PROD03: &str = "https://account-public-service-prod03.ol.epicgames.com";
pub const LAUNCHER_SERVICE_HOST: &str = "https://launcher-public-service-prod06.ol.epicgames.com";
pub const LIBRARY_SERVICE_HOST: &str = "https://library-service.live.use1a.on.epicgames.com";
pub const CATALOG_SERVICE_HOST: &str = "https://catalog-public-service-prod06.ol.epicgames.com";
pub const ECOMMERCE_SERVICE_HOST: &str =
    "https://ecommerceintegration-public-service-ecomprod02.ol.epicgames.com";
pub const FORTNITE_MCP_HOST: &str = "https://fngw-mcp-gc-livefn.ol.epicgames.com";
pub const FORTNITE_LOCKER_HOST: &str = "https://fngw-svc-gc-livefn.ol.epicgames.com";
pub const HABANERO_SERVICE_HOST: &str =
    "https://fn-service-habanero-live-public.ogs.live.on.epicgames.com";
pub const AVATAR_SERVICE_HOST: &str = "https://avatar-service-prod.identity.live.on.epicgames.com";
pub const EOS_AUTH_HOST: &str = "https://api.epicgames.dev";

pub const USER_AGENT: &str = "UELauncher/16.12.1-37244894+++Portal+Release-Live Windows/10.0.22631.1.256.64bit";

pub fn build_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(16)
        .tcp_keepalive(Duration::from_secs(30))
        .build()
        .expect("Failed to initialize HTTP client")
}

/// Dedicated high-throughput client for parallel CDN chunk downloads.
/// Uses independent HTTP/1.1 keep-alive TCP connections per worker (avoiding HTTP/2 single-TCP
/// head-of-line blocking sawtooth dips) with TCP_NODELAY and fast stall detection.
pub fn build_cdn_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("UELauncher/16.12.1-37244894+++Portal+Release-Live Windows/10.0.22631.1.256.64bit")
        .http1_only()
        .tcp_nodelay(true)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(64)
        .pool_idle_timeout(Duration::from_secs(60))
        .tcp_keepalive(Duration::from_secs(20))
        .build()
        .expect("Failed to initialize CDN client")
}
