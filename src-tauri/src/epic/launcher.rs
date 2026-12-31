use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use chrono::Utc;
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use sha1::{Digest, Sha1};

use crate::epic::auth::{ensure_launcher_token, get_launcher_exchange_code};
use crate::epic::{CATALOG_SERVICE_HOST, ECOMMERCE_SERVICE_HOST};
use crate::error::{LauncherError, Result};
use crate::storage::{InstalledGame, StoredAccount};

#[cfg(windows)]
const EPIC_TRAMPOLINE_BYTES: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/EpicGamesLauncher.exe"));

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunningGameInfo {
    pub pid: u32,
    pub app_name: String,
    pub title: String,
    pub account_id: String,
    pub display_name: String,
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaunchCommandPreview {
    pub display_name: String,
    pub account_id: String,
    pub exchange_code: String,
    pub cmd_command: String,
    pub executable_path: String,
}

/// Splits user-provided command line arguments while respecting quoted strings.
pub fn split_launch_args(raw: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut quote_char = '"';

    for ch in raw.chars() {
        if in_quotes {
            if ch == quote_char {
                in_quotes = false;
            } else {
                current.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            in_quotes = true;
            quote_char = ch;
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                args.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
}

/// Resolves the executable path and working directory for launching an Epic game.
pub fn resolve_launch_executable(game: &InstalledGame) -> Result<(PathBuf, PathBuf)> {
    let install_dir = PathBuf::from(&game.install_location);
    if !install_dir.is_dir() {
        return Err(LauncherError::Launch(format!(
            "Oyun kurulum klasörü bulunamadı: {}",
            game.install_location
        )));
    }

    if crate::epic::library::is_xbox_store_install(&install_dir) {
        return Err(LauncherError::Launch(
            "Microsoft Store / Xbox sürümü desteklenmiyor. Lütfen Epic Games kurulumunu kullanın."
                .into(),
        ));
    }

    if game.app_name.eq_ignore_ascii_case("Fortnite") {
        let candidates = [
            r"FortniteGame\Binaries\Win64\FortniteLauncher.exe",
            r"FortniteGame\Binaries\Win64\FortniteClient-Win64-Shipping_EAC_EOS.exe",
            r"FortniteGame\Binaries\Win64\FortniteClient-Win64-Shipping.exe",
        ];
        for rel in &candidates {
            let full = install_dir.join(rel);
            if full.exists() {
                let cwd = full.parent().unwrap_or(&install_dir).to_path_buf();
                return Ok((full, cwd));
            }
        }
        return Err(LauncherError::Launch(format!(
            "Epic PC Fortnite çalıştırılabilir dosyası bulunamadı ({}).",
            install_dir.display()
        )));
    }

    if game.launch_executable.is_empty() {
        return Err(LauncherError::Launch(format!(
            "{} için çalıştırılabilir dosya tanımlı değil. Dosyaları doğrula veya klasörü yeniden içe aktar.",
            game.title
        )));
    }

    let rel = game.launch_executable.replace('/', "\\");
    let full_exe = install_dir.join(rel.trim_start_matches('\\'));
    if !full_exe.exists() {
        return Err(LauncherError::Launch(format!(
            "Çalıştırılabilir dosya bulunamadı: {}",
            full_exe.display()
        )));
    }
    let cwd = full_exe.parent().unwrap_or(&install_dir).to_path_buf();
    Ok((full_exe, cwd))
}

/// Returns true if the installed game uses Rockstar Games Launcher (`title.rgl` / redirector).
pub fn is_rockstar_game(game: &InstalledGame) -> bool {
    let install_dir = Path::new(&game.install_location);
    if install_dir.join("title.rgl").is_file()
        || install_dir
            .join("Redistributables")
            .join("Rockstar-Games-Launcher.exe")
            .is_file()
    {
        return true;
    }
    let exe_lower = Path::new(&game.launch_executable)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    exe_lower.starts_with("playgta")
        || exe_lower.starts_with("playrdr")
        || exe_lower.starts_with("playla")
        || exe_lower.starts_with("playmaxpayne")
        || exe_lower.contains("rockstar")
}

/// Returns true when the game should be spawned via the silent `EpicGamesLauncher.exe`
/// trampoline so companion launchers (such as Rockstar Games Launcher) detect the expected
/// Epic parent process and authenticate using Nexus Launcher's exchange code instead of
/// bouncing back to the official Epic Games Launcher.
pub fn should_use_epic_parent_trampoline(game: &InstalledGame) -> bool {
    if game.app_name.eq_ignore_ascii_case("Fortnite") || game.namespace.eq_ignore_ascii_case("ue") {
        return false;
    }
    true
}

/// Materializes the embedded silent `EpicGamesLauncher.exe` trampoline into a content-addressed
/// directory under `<data_dir>/runtime/<hash>/EpicGamesLauncher.exe`.
///
/// Using a hash-tagged directory guarantees concurrent launches never hit Windows file-sharing
/// locks (`ERROR_SHARING_VIOLATION`) and future Nexus Launcher upgrades roll over cleanly.
#[cfg(windows)]
pub fn ensure_epic_trampoline_exe(data_dir: &Path) -> Result<PathBuf> {
    let mut hasher = Sha1::new();
    hasher.update(EPIC_TRAMPOLINE_BYTES);
    let digest = hex::encode(hasher.finalize());
    let tag = &digest[..12];

    let runtime_root = data_dir.join("runtime");
    let version_dir = runtime_root.join(tag);
    let shim_path = version_dir.join("EpicGamesLauncher.exe");

    if shim_path.is_file() {
        if let Ok(existing) = fs::read(&shim_path) {
            if existing == EPIC_TRAMPOLINE_BYTES {
                return Ok(shim_path);
            }
        }
    }

    fs::create_dir_all(&version_dir)?;

    let tmp_path = version_dir.join(format!(
        "EpicGamesLauncher.exe.tmp.{}",
        std::process::id()
    ));
    fs::write(&tmp_path, EPIC_TRAMPOLINE_BYTES)?;

    if let Err(rename_err) = fs::rename(&tmp_path, &shim_path) {
        let _ = fs::remove_file(&tmp_path);
        // Another concurrent launch may have written the exact same file moments earlier.
        if fs::read(&shim_path).ok().as_deref() != Some(EPIC_TRAMPOLINE_BYTES) {
            return Err(LauncherError::Launch(format!(
                "Epic uyumluluk başlatıcısı yazılamadı ({}): {rename_err}",
                shim_path.display()
            )));
        }
    }

    // Best-effort cleanup of older trampoline versions if nothing is holding them open.
    if let Ok(entries) = fs::read_dir(&runtime_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && entry.file_name().to_string_lossy() != tag {
                let _ = fs::remove_dir_all(&p);
            }
        }
    }

    Ok(shim_path)
}

/// Parses Epic catalog `customAttributes.OwnershipToken.value` to determine whether the game
/// requires an Ownership Verification Token (`-epicovt=<path>`) on launch (e.g. Denuvo titles
/// like DEATHLOOP, Hogwarts Legacy, Borderlands 3).
pub fn parse_catalog_requires_ot(catalog_item: &serde_json::Value) -> bool {
    let raw = catalog_item
        .pointer("/customAttributes/OwnershipToken/value")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .unwrap_or("");
    !raw.is_empty()
        && !raw.eq_ignore_ascii_case("false")
        && !raw.eq_ignore_ascii_case("none")
}

/// Checks Epic's catalog API to determine whether a title requires an Ownership Verification Token
/// AND which third-party companion launcher (`ubisoft`, `ea`, `rockstar`) manages it.
pub async fn check_catalog_launch_metadata(
    http: &reqwest::Client,
    launcher_token: &str,
    namespace: &str,
    catalog_item_id: &str,
) -> Option<(bool, Option<String>)> {
    let ns = namespace.trim();
    let item_id = catalog_item_id.trim();
    if ns.is_empty() || item_id.is_empty() || ns.eq_ignore_ascii_case("ue") {
        return Some((false, None));
    }
    let url = format!("{CATALOG_SERVICE_HOST}/catalog/api/shared/namespace/{ns}/bulk/items");
    let resp = http
        .get(&url)
        .bearer_auth(launcher_token)
        .query(&[
            ("id", item_id),
            ("includeDLCDetails", "true"),
            ("includeMainGameDetails", "true"),
        ])
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let map: serde_json::Value = resp.json().await.ok()?;
    let item = map.get(item_id)?;
    let requires_ot = parse_catalog_requires_ot(item);
    let provider = crate::epic::third_party::detect_provider_from_catalog(item);
    Some((requires_ot, provider))
}

/// Checks Epic's catalog API to determine whether a title requires an Ownership Verification Token.
/// Returns `None` if the catalog request fails so callers don't cache a transient network error.
pub async fn check_catalog_requires_ownership_token(
    http: &reqwest::Client,
    launcher_token: &str,
    namespace: &str,
    catalog_item_id: &str,
) -> Option<bool> {
    check_catalog_launch_metadata(http, launcher_token, namespace, catalog_item_id)
        .await
        .map(|(ot, _)| ot)
}

/// Requests a signed Epic Ownership Verification Token (`egoc1~...` payload) from Epic's
/// ecommerce integration backend for the active account and game.
pub async fn fetch_ownership_verification_token(
    http: &reqwest::Client,
    launcher_token: &str,
    account_id: &str,
    display_name: &str,
    namespace: &str,
    catalog_item_id: &str,
) -> Result<Vec<u8>> {
    let url = format!(
        "{ECOMMERCE_SERVICE_HOST}/ecommerceintegration/api/public/platforms/EPIC/identities/{account_id}/ownershipToken"
    );
    let ns_item = format!("{}:{}", namespace.trim(), catalog_item_id.trim());
    let resp = http
        .post(&url)
        .bearer_auth(launcher_token)
        .form(&[("nsCatalogItemId", ns_item.as_str())])
        .send()
        .await?;

    let status = resp.status();
    if !status.is_success() {
        let code = status.as_u16();
        let body = resp.text().await.unwrap_or_default();
        if code == 401 {
            return Err(LauncherError::EpicApi {
                status: 401,
                message: format!("OVT oturum hatası: {body}"),
            });
        }
        if code == 403 || code == 404 {
            return Err(LauncherError::Launch(format!(
                "Seçili hesap ({display_name}) bu oyun için Epic sahiplik doğrulama tokenı (OVT) alamadı. Oyuna sahip olan hesabı seçin."
            )));
        }
        return Err(LauncherError::EpicApi {
            status: code,
            message: format!("Epic sahiplik doğrulama tokenı (OVT) alınamadı: {body}"),
        });
    }

    let bytes = resp.bytes().await?.to_vec();
    if bytes.is_empty() {
        return Err(LauncherError::Launch(
            "Epic sahiplik doğrulama tokenı (OVT) boş döndü.".into(),
        ));
    }
    Ok(bytes)
}

/// Writes the raw Ownership Verification Token bytes to `<data_dir>/ovt/<ns><catalog_item_id>.ovt`
/// and returns its path for `-epicovt=<path>`.
pub fn write_ownership_token_file(
    data_dir: &Path,
    namespace: &str,
    catalog_item_id: &str,
    raw_bytes: &[u8],
) -> Result<PathBuf> {
    let ovt_dir = data_dir.join("ovt");
    fs::create_dir_all(&ovt_dir)?;
    let stem: String = format!("{namespace}{catalog_item_id}")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let filename = if stem.is_empty() {
        "game.ovt".to_string()
    } else {
        format!("{stem}.ovt")
    };
    let ovt_path = ovt_dir.join(filename);
    fs::write(&ovt_path, raw_bytes).map_err(|e| {
        LauncherError::Launch(format!(
            "Sahiplik doğrulama dosyası (.ovt) yazılamadı ({}): {e}",
            ovt_path.display()
        ))
    })?;
    Ok(ovt_path)
}

/// Builds the official Epic Games launch argument vector using a fresh launcher exchange code
/// (and optional `-epicovt=<path>` for Ownership Verification Token / Denuvo titles).
#[allow(clippy::too_many_arguments)]
pub fn build_epic_launch_args(
    app_name: &str,
    namespace: &str,
    display_name: &str,
    account_id: &str,
    exchange_code: &str,
    manifest_launch_cmd: &str,
    custom_args: &str,
    ovt_path: Option<&Path>,
) -> Vec<String> {
    let mut args = vec![
        "-AUTH_LOGIN=unused".to_string(),
        format!("-AUTH_PASSWORD={exchange_code}"),
        "-AUTH_TYPE=exchangecode".to_string(),
        format!("-epicapp={app_name}"),
        "-epicenv=Prod".to_string(),
    ];
    if let Some(ovt) = ovt_path {
        args.push(format!("-epicovt={}", ovt.to_string_lossy()));
    }
    args.push("-EpicPortal".to_string());
    if !display_name.trim().is_empty() {
        args.push(format!("-epicusername={}", display_name.trim()));
    }
    args.push(format!("-epicuserid={account_id}"));

    let extra_manifest = split_launch_args(manifest_launch_cmd);
    let extra_custom = split_launch_args(custom_args);

    let has_locale = extra_manifest
        .iter()
        .chain(extra_custom.iter())
        .any(|a| a.to_ascii_lowercase().starts_with("-epiclocale="));
    if !has_locale {
        args.push("-epiclocale=tr".to_string());
    }

    let ns = namespace.trim();
    if !ns.is_empty() && !ns.eq_ignore_ascii_case("ue") {
        let has_sandbox = extra_manifest
            .iter()
            .chain(extra_custom.iter())
            .any(|a| a.to_ascii_lowercase().starts_with("-epicsandboxid="));
        if !has_sandbox {
            args.push(format!("-epicsandboxid={ns}"));
        }
    }

    args.extend(extra_manifest);
    args.extend(extra_custom);
    args
}

/// Ensures `game.launch_command` (especially Fortnite's build-specific `-obfuscationid=...`)
/// is populated and up-to-date before launching.
/// 1. Reads the matching local `.egstore/*.manifest` header (<1 ms).
/// 2. If Fortnite STILL lacks `-obfuscationid=` (e.g. `.egstore` folder missing/deleted),
///    fetches the live Fortnite manifest from Epic CDN as a guaranteed fallback and caches it.
async fn ensure_fresh_launch_command(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    game: &mut InstalledGame,
    data_dir: Option<&Path>,
) {
    let install_dir = Path::new(&game.install_location);
    if let Some(local_cmd) = crate::epic::library::extract_local_manifest_launch_command(
        install_dir,
        &game.app_name,
        game.manifest_path.as_deref(),
    ) {
        game.launch_command = local_cmd;
    }

    if game.app_name.eq_ignore_ascii_case("Fortnite")
        && !game
            .launch_command
            .to_ascii_lowercase()
            .contains("-obfuscationid=")
    {
        let ns = if game.namespace.trim().is_empty() {
            "fn"
        } else {
            game.namespace.trim()
        };
        let item_id = if game.catalog_item_id.trim().is_empty() {
            "4fe75bbc5a674f4f9b356b5c90567da5"
        } else {
            game.catalog_item_id.trim()
        };
        if let Ok(bundle) = crate::epic::downloader::fetch_remote_manifest(
            http,
            account,
            ns,
            item_id,
            &game.app_name,
        )
        .await
        {
            if !bundle.manifest.meta.launch_command.trim().is_empty() {
                game.launch_command = bundle.manifest.meta.launch_command.clone();
            }
            if let Some(dir) = data_dir {
                let cache_dir = dir.join("manifests");
                let _ = fs::create_dir_all(&cache_dir);
                let cache_path = cache_dir.join(format!("{}.manifest", game.app_name));
                if fs::write(&cache_path, &bundle.raw_bytes).is_ok()
                    && game
                        .manifest_path
                        .as_deref()
                        .is_none_or(|p| !Path::new(p).is_file())
                {
                    game.manifest_path = Some(cache_path.to_string_lossy().to_string());
                }
            }
        }
    }
}

/// Checks whether a verified local manifest file belonging to `game.app_name` exists on disk,
/// so passing `-eglv2` / `-eglv2apipath=...` to Fortnite will never cause
/// `InstallBundleSourceLauncher: Failed to find manifest file` crashes.
fn has_valid_manifest_for_eglv2(game: &InstalledGame, data_dir: &Path) -> bool {
    let install_dir = Path::new(&game.install_location);
    if crate::epic::library::resolve_valid_local_manifest_path(
        install_dir,
        &game.app_name,
        game.manifest_path.as_deref(),
    )
    .is_some()
    {
        return true;
    }
    let cached = data_dir
        .join("manifests")
        .join(format!("{}.manifest", game.app_name));
    cached.is_file()
        && crate::epic::library::manifest_matches_app(&cached, &game.app_name) != Some(false)
}

#[cfg(windows)]
fn windows_short_path(path: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    #[link(name = "kernel32")]
    extern "system" {
        fn GetShortPathNameW(lpsz_short_path: *const u16, lpsz_path_out: *mut u16, cch_buffer: u32) -> u32;
    }

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let needed = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), needed) };
    if written == 0 || written >= needed {
        return None;
    }
    Some(PathBuf::from(std::ffi::OsString::from_wide(
        &buf[..written as usize],
    )))
}

fn is_plain_ascii_no_spaces(p: &Path) -> bool {
    let s = p.to_string_lossy();
    !s.is_empty() && s.is_ascii() && !s.chars().any(|c| c.is_whitespace())
}

/// Returns a space-free ASCII path for `-eglv2apipath=...` so `FortniteLauncher.exe` / EAC
/// command-line forwarding never splits or corrupts paths under usernames with spaces or
/// Turkish/Unicode characters (e.g. `C:\Users\Ömer Şahin\AppData\Roaming\...`).
fn safe_eglv2_api_path(api_path: &Path) -> Option<PathBuf> {
    if !api_path.is_file() {
        return None;
    }
    if is_plain_ascii_no_spaces(api_path) {
        return Some(api_path.to_path_buf());
    }
    #[cfg(windows)]
    {
        if let Some(short) = windows_short_path(api_path) {
            if short.is_file() && is_plain_ascii_no_spaces(&short) {
                return Some(short);
            }
        }
        // Fallback when NTFS 8.3 short names are disabled: mirror `install_api.json` to
        // `C:\Users\Public\NexusLauncher\install_api.json` (always pure ASCII, zero spaces).
        let public_dir = PathBuf::from(r"C:\Users\Public\NexusLauncher");
        if fs::create_dir_all(&public_dir).is_ok() {
            let mirror = public_dir.join("install_api.json");
            if let Ok(bytes) = fs::read(api_path) {
                if fs::write(&mirror, bytes).is_ok() && mirror.is_file() {
                    return Some(mirror);
                }
            }
        }
        return None;
    }
    #[cfg(not(windows))]
    {
        Some(api_path.to_path_buf())
    }
}

/// Generates a fresh Launcher Exchange Code (plus an Ownership Verification Token `.ovt` file for
/// Denuvo/OVT titles like DEATHLOOP) and spawns the game process directly or through Nexus's
/// silent `EpicGamesLauncher.exe` trampoline.
/// When `install_api_path` is provided (for non-UE titles), passes Epic's official
/// `-eglv2` and `-eglv2apipath=...` flags so in-game content downloads (LEGO / STW) work natively!
pub async fn launch_game_process(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    game: &mut InstalledGame,
    extra_args: Option<&str>,
    install_api_path: Option<&Path>,
    data_dir: Option<&Path>,
    console: Option<&crate::diagnostics::DiagnosticConsole>,
) -> Result<(RunningGameInfo, std::process::Child)> {
    if let Some(c) = console {
        c.info(
            "launch",
            format!("{} başlatılıyor (hesap: {})", game.title, account.display_name),
            Some(format!(
                "Kurulum klasörü: {}\nSürüm: {}",
                game.install_location,
                if game.build_version.is_empty() {
                    "bilinmiyor"
                } else {
                    game.build_version.as_str()
                }
            )),
        );
    }

    let mut resolved_provider = crate::epic::third_party::detect_provider_from_local(game);
    if game.third_party_provider.is_none() {
        game.third_party_provider = resolved_provider.clone();
    }

    let (exe_path, cwd) = match resolve_launch_executable(game) {
        Ok(pair) => pair,
        Err(e) => {
            // For Ubisoft Connect / EA App games without a local executable (managed externally),
            // attempt direct protocol launch (`uplay://` / `link2ea://` / `origin2://`) cleanly.
            if let Some(ref prov) = resolved_provider {
                if prov == crate::epic::third_party::PROVIDER_UBISOFT
                    || prov == crate::epic::third_party::PROVIDER_EA
                {
                    if let Some(c) = console {
                        c.warn(
                            "launch",
                            format!(
                                "{} yerel EXE bulunamadı; {} protokolü deneniyor",
                                game.title,
                                crate::epic::third_party::provider_display_name(prov)
                            ),
                            Some(e.to_string()),
                        );
                    }
                    let tp_status =
                        crate::epic::third_party::ensure_companion_launcher_ready(prov, 4000)
                            .await?;
                    if prov == crate::epic::third_party::PROVIDER_UBISOFT {
                        let prod_id_opt = crate::epic::third_party::extract_uplay_id_from_launch_cmd(
                            &game.launch_command,
                        )
                        .or_else(|| {
                            crate::epic::third_party::find_ubisoft_game_install(
                                Some(Path::new(&game.install_location)),
                                &game.title,
                                &game.app_name,
                            )
                            .map(|(id, _)| id)
                        });
                        if let Some(prod_id) = prod_id_opt {
                            if let Some(uri) =
                                crate::epic::third_party::build_ubisoft_launch_uri(&prod_id)
                            {
                                let _ = crate::epic::third_party::open_protocol_uri(&uri);
                                return Err(LauncherError::Launch(format!(
                                    "{} Ubisoft Connect üzerinden başlatıldı ({}). Oyun penceresi birkaç saniye içinde açılacaktır.",
                                    game.title, uri
                                )));
                            }
                        }
                    } else if prov == crate::epic::third_party::PROVIDER_EA {
                        if let Some(cid) = crate::epic::third_party::find_ea_game_content_id(
                            Some(Path::new(&game.install_location)),
                            &game.title,
                            &game.app_name,
                        ) {
                            let fresh_code = get_launcher_exchange_code(http, account).await.ok();
                            if let Some(uri) = crate::epic::third_party::build_ea_launch_uri_with_auth(
                                &cid,
                                fresh_code.as_deref(),
                                Some(&game.app_name),
                            ) {
                                let res = crate::epic::third_party::open_protocol_uri(&uri);
                                if res.is_err() {
                                    if let Some(fb) =
                                        crate::epic::third_party::build_ea_origin_uri(&cid)
                                    {
                                        let _ = crate::epic::third_party::open_protocol_uri(&fb);
                                    }
                                }
                                return Err(LauncherError::Launch(format!(
                                    "{} {} üzerinden başlatıldı. Oyun penceresi birkaç saniye içinde açılacaktır.",
                                    game.title, tp_status.display_name
                                )));
                            }
                        }
                    }
                    return Err(LauncherError::Launch(format!(
                        "{} {} tarafından yönetiliyor. Başlatıcı açıldı; lütfen Epic ve {} hesaplarınızın bağlı olduğundan emin olun: {}",
                        game.title,
                        tp_status.display_name,
                        tp_status.display_name,
                        crate::epic::third_party::EPIC_CONNECTIONS_URL
                    )));
                }
            }
            if let Some(c) = console {
                c.error(
                    "launch",
                    format!("{} çalıştırılabilir dosyası bulunamadı", game.title),
                    Some(e.to_string()),
                );
            }
            return Err(e);
        }
    };

    let final_exchange_code = match get_launcher_exchange_code(http, account).await {
        Ok(code) => code,
        Err(e) => {
            if let Some(c) = console {
                c.error(
                    "auth",
                    format!(
                        "{} için Epic exchange kodu alınamadı (hesap: {})",
                        game.title, account.display_name
                    ),
                    Some(e.to_string()),
                );
            }
            return Err(e);
        }
    };

    let fallback_data_dir;
    let effective_data_dir: &Path = match data_dir {
        Some(d) => d,
        None => {
            fallback_data_dir = dirs::data_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join("NexusLauncher");
            fallback_data_dir.as_path()
        }
    };

    ensure_fresh_launch_command(http, account, game, Some(effective_data_dir)).await;
    if game.app_name.eq_ignore_ascii_case("Fortnite") {
        let has_obf = game
            .launch_command
            .to_ascii_lowercase()
            .contains("-obfuscationid=");
        if let Some(c) = console {
            if has_obf {
                c.info(
                    "launch",
                    "Fortnite obfuscationid doğrulandı",
                    Some(format!(
                        "Manifest: {}\nLaunchCommand: {}",
                        game.manifest_path.as_deref().unwrap_or("(yok)"),
                        game.launch_command.trim()
                    )),
                );
            } else {
                c.warn(
                    "launch",
                    "Fortnite -obfuscationid parametresi bulunamadı! Oyun açılırken çökebilir.",
                    Some(format!(
                        "Manifest: {}",
                        game.manifest_path.as_deref().unwrap_or("(bulunamadı)")
                    )),
                );
            }
        }
    }

    // Determine whether this game requires an Epic Ownership Verification Token (`-epicovt`)
    // and/or a third-party companion launcher (`ubisoft`, `ea`, `rockstar`) in one catalog call.
    let needs_ovt = if game.app_name.eq_ignore_ascii_case("Fortnite")
        || game.namespace.eq_ignore_ascii_case("ue")
        || game.namespace.trim().is_empty()
        || game.catalog_item_id.trim().is_empty()
    {
        false
    } else if let Some(cached) = game.requires_ot {
        cached
    } else {
        let launcher_tok = ensure_launcher_token(http, account, false).await?;
        if let Some((detected_ot, detected_provider)) = check_catalog_launch_metadata(
            http,
            &launcher_tok,
            &game.namespace,
            &game.catalog_item_id,
        )
        .await
        {
            game.requires_ot = Some(detected_ot);
            if resolved_provider.is_none() {
                if let Some(p) = detected_provider {
                    resolved_provider = Some(p.clone());
                    game.third_party_provider = Some(p);
                }
            }
            detected_ot
        } else {
            false
        }
    };

    // Ensure required companion launcher (Ubisoft Connect / EA App / Rockstar Games Launcher)
    // is installed on this PC — automatically launching any bundled installer shipped inside the
    // game folder (matching official Epic Games Launcher behavior!), or starting the launcher
    // quietly and polling until ready.
    if let Some(ref prov) = resolved_provider {
        let tp_name = crate::epic::third_party::provider_display_name(prov);
        let st_check = crate::epic::third_party::detect_third_party_status(prov);
        if !st_check.installed {
            if let Some(installer) = crate::epic::third_party::find_bundled_companion_installer(
                prov,
                Path::new(&game.install_location),
            ) {
                let installer_name = installer
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("installer.exe")
                    .to_string();
                let start_res = crate::epic::third_party::launch_local_installer(&installer);
                let msg = match start_res {
                    Ok(()) => format!(
                        "{tp_name} bu bilgisayarda kurulu değil. Oyun klasöründeki kurulum sihirbazı ({installer_name}) başlatıldı! Kurulum tamamlandığında tekrar Başlat'a tıklayın."
                    ),
                    Err(e) => format!(
                        "{tp_name} kurulu değil ve kurulum dosyası ({installer_name}) başlatılamadı: {e}"
                    ),
                };
                if let Some(c) = console {
                    c.warn("launch", msg.clone(), Some(installer.display().to_string()));
                }
                return Err(LauncherError::Launch(msg));
            }
            let msg = format!(
                "{tp_name} bu bilgisayarda yüklü değil. {} oyununu başlatmak için lütfen yükleyin: {}",
                game.title, st_check.download_url
            );
            if let Some(c) = console {
                c.warn("launch", msg.clone(), None);
            }
            return Err(LauncherError::Launch(msg));
        }

        match prov.as_str() {
            crate::epic::third_party::PROVIDER_UBISOFT
            | crate::epic::third_party::PROVIDER_EA => {
                let st = crate::epic::third_party::ensure_companion_launcher_ready(prov, 4000)
                    .await?;
                if let Some(c) = console {
                    c.info(
                        "launch",
                        format!(
                            "{tp_name} hazır ({})",
                            if st.running { "çalışıyor" } else { "başlatıldı" }
                        ),
                        st.executable_path.clone(),
                    );
                }
            }
            crate::epic::third_party::PROVIDER_ROCKSTAR => {}
            _ => {}
        }
    }

    let ovt_path = if needs_ovt {
        let launcher_tok = ensure_launcher_token(http, account, false).await?;
        let raw_ovt = match fetch_ownership_verification_token(
            http,
            &launcher_tok,
            &account.account_id,
            &account.display_name,
            &game.namespace,
            &game.catalog_item_id,
        )
        .await
        {
            Ok(bytes) => bytes,
            Err(LauncherError::EpicApi { status: 401, .. }) => {
                let fresh_tok = ensure_launcher_token(http, account, true).await?;
                fetch_ownership_verification_token(
                    http,
                    &fresh_tok,
                    &account.account_id,
                    &account.display_name,
                    &game.namespace,
                    &game.catalog_item_id,
                )
                .await?
            }
            Err(e) => return Err(e),
        };
        Some(write_ownership_token_file(
            effective_data_dir,
            &game.namespace,
            &game.catalog_item_id,
            &raw_ovt,
        )?)
    } else {
        None
    };

    let mut combined_custom = game.custom_launch_args.clone();
    if let Some(extra) = extra_args {
        if !extra.trim().is_empty() {
            if !combined_custom.is_empty() {
                combined_custom.push(' ');
            }
            combined_custom.push_str(extra.trim());
        }
    }

    let mut args = build_epic_launch_args(
        &game.app_name,
        &game.namespace,
        &account.display_name,
        &account.account_id,
        &final_exchange_code,
        &game.launch_command,
        &combined_custom,
        ovt_path.as_deref(),
    );

    let mut eglv2_note = "devre dışı".to_string();
    if let Some(api_path) = install_api_path {
        let valid_manifest = !game.app_name.eq_ignore_ascii_case("Fortnite")
            || has_valid_manifest_for_eglv2(game, effective_data_dir);
        let can_enable_eglv2 = game.namespace != "ue" && valid_manifest;
        if can_enable_eglv2 {
            if let Some(safe_api_path) = safe_eglv2_api_path(api_path) {
                // Strip any smuggled/duplicate `-eglv2` flags before adding Nexus's own pair
                args.retain(|a| {
                    let lower = a.to_ascii_lowercase();
                    lower != "-eglv2" && !lower.starts_with("-eglv2apipath=")
                });
                args.push("-eglv2".to_string());
                args.push(format!("-eglv2apipath={}", safe_api_path.to_string_lossy()));
                eglv2_note = format!("aktif ({})", safe_api_path.display());
            } else {
                eglv2_note = format!(
                    "devre dışı (güvenli ASCII yol oluşturulamadı: {})",
                    api_path.display()
                );
            }
        } else if !valid_manifest {
            eglv2_note = "devre dışı (yerel manifest bulunamadı, güvenli doğrudan başlatma)".to_string();
        }
    }

    if let Some(c) = console {
        c.info(
            "launch",
            format!("{} başlatma argümanları hazırlandı", game.title),
            Some(format!(
                "EXE: {}\nEGLv2 Install API: {}\nOVT: {}\nKomut: {}",
                exe_path.display(),
                eglv2_note,
                if ovt_path.is_some() { "aktif" } else { "gerekmiyor" },
                args.join(" ")
            )),
        );
    }

    let spawn_res: Result<std::process::Child> = (|| {
        #[cfg(windows)]
        {
            if should_use_epic_parent_trampoline(game) {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;

                let shim_path = ensure_epic_trampoline_exe(effective_data_dir)?;
                Command::new(&shim_path)
                    .current_dir(&cwd)
                    .env("NEXUS_TRAMPOLINE_EXE", &exe_path)
                    .env("NEXUS_TRAMPOLINE_CWD", &cwd)
                    .args(&args)
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn()
                    .map_err(|e| {
                        LauncherError::Launch(format!(
                            "Oyun başlatılamadı ({}): {e}",
                            exe_path.display()
                        ))
                    })
            } else {
                Command::new(&exe_path)
                    .current_dir(&cwd)
                    .args(&args)
                    .spawn()
                    .map_err(|e| {
                        LauncherError::Launch(format!(
                            "Oyun başlatılamadı ({}): {e}",
                            exe_path.display()
                        ))
                    })
            }
        }
        #[cfg(not(windows))]
        {
            Command::new(&exe_path)
                .current_dir(&cwd)
                .args(&args)
                .spawn()
                .map_err(|e| {
                    LauncherError::Launch(format!(
                        "Oyun başlatılamadı ({}): {e}",
                        exe_path.display()
                    ))
                })
        }
    })();

    let child = match spawn_res {
        Ok(ch) => ch,
        Err(e) => {
            if let Some(c) = console {
                c.error(
                    "launch",
                    format!("{} işlemi başlatılamadı", game.title),
                    Some(e.to_string()),
                );
            }
            return Err(e);
        }
    };

    if let Some(c) = console {
        c.success(
            "launch",
            format!(
                "{} başlatıldı (PID: {}, hesap: {})",
                game.title,
                child.id(),
                account.display_name
            ),
            None,
        );
    }

    let info = RunningGameInfo {
        pid: child.id(),
        app_name: game.app_name.clone(),
        title: game.title.clone(),
        account_id: account.account_id.clone(),
        display_name: account.display_name.clone(),
        started_at: Utc::now().to_rfc3339(),
    };

    Ok((info, child))
}

/// Builds the exact CMD launch snippet (just like nexusbot.py's `/fortnite-başlat`) for copying/debugging.
pub async fn generate_cmd_launch_preview(
    http: &reqwest::Client,
    account: &mut StoredAccount,
    game: Option<&InstalledGame>,
    custom_args: &str,
) -> Result<LaunchCommandPreview> {
    let final_exchange_code = get_launcher_exchange_code(http, account).await?;

    let (work_dir, exe_name, app_name, full_exe) = if let Some(g) = game {
        if let Ok((exe_path, cwd)) = resolve_launch_executable(g) {
            (
                cwd.to_string_lossy().to_string(),
                exe_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("FortniteLauncher.exe")
                    .to_string(),
                g.app_name.clone(),
                exe_path.to_string_lossy().to_string(),
            )
        } else {
            (
                r"C:\Program Files\Epic Games\Fortnite\FortniteGame\Binaries\Win64".to_string(),
                "FortniteLauncher.exe".to_string(),
                g.app_name.clone(),
                r"C:\Program Files\Epic Games\Fortnite\FortniteGame\Binaries\Win64\FortniteLauncher.exe"
                    .to_string(),
            )
        }
    } else {
        (
            r"C:\Program Files\Epic Games\Fortnite\FortniteGame\Binaries\Win64".to_string(),
            "FortniteLauncher.exe".to_string(),
            "Fortnite".to_string(),
            r"C:\Program Files\Epic Games\Fortnite\FortniteGame\Binaries\Win64\FortniteLauncher.exe"
                .to_string(),
        )
    };

    let mut manifest_launch_cmd = game
        .map(|g| {
            crate::epic::library::extract_local_manifest_launch_command(
                Path::new(&g.install_location),
                &g.app_name,
                g.manifest_path.as_deref(),
            )
            .unwrap_or_else(|| g.launch_command.clone())
        })
        .unwrap_or_default();

    if app_name.eq_ignore_ascii_case("Fortnite")
        && !manifest_launch_cmd
            .to_ascii_lowercase()
            .contains("-obfuscationid=")
    {
        if let Ok(bundle) = crate::epic::downloader::fetch_remote_manifest(
            http,
            account,
            "fn",
            "4fe75bbc5a674f4f9b356b5c90567da5",
            "Fortnite",
        )
        .await
        {
            if !bundle.manifest.meta.launch_command.trim().is_empty() {
                manifest_launch_cmd = bundle.manifest.meta.launch_command;
            }
        }
    }

    let manifest_flag = if manifest_launch_cmd.trim().is_empty() {
        String::new()
    } else {
        format!(" {}", manifest_launch_cmd.trim())
    };

    let extra = if custom_args.trim().is_empty() {
        String::new()
    } else {
        format!(" {}", custom_args.trim())
    };

    let username_flag = if account.display_name.trim().is_empty() {
        String::new()
    } else if account.display_name.contains(' ') {
        format!(r#" -epicusername="{}""#, account.display_name.trim())
    } else {
        format!(" -epicusername={}", account.display_name.trim())
    };
    let sandbox_flag = game
        .map(|g| g.namespace.trim())
        .filter(|ns| !ns.is_empty() && !ns.eq_ignore_ascii_case("ue"))
        .map(|ns| format!(" -epicsandboxid={ns}"))
        .unwrap_or_default();

    let cmd_command = format!(
        r#"start /d "{work_dir}" {exe_name} -AUTH_LOGIN=unused -AUTH_PASSWORD={final_exchange_code} -AUTH_TYPE=exchangecode -epicapp={app_name} -epicenv=Prod -EpicPortal{username_flag} -epicuserid={} -epiclocale=tr{sandbox_flag}{manifest_flag}{extra}"#,
        account.account_id
    );

    Ok(LaunchCommandPreview {
        display_name: account.display_name.clone(),
        account_id: account.account_id.clone(),
        exchange_code: final_exchange_code,
        cmd_command,
        executable_path: full_exe,
    })
}

/// Checks whether a given install directory looks like a valid game install on disk.
pub fn is_valid_fortnite_dir(dir: &Path) -> bool {
    crate::epic::library::resolve_fortnite_content_root(dir).is_some()
}

/// Sanitizes a game title into a valid Windows `.lnk` filename stem.
pub fn sanitize_shortcut_name(title: &str, fallback: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
            c if c.is_control() => ' ',
            _ => c,
        })
        .collect();
    let collapsed: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim_matches(|c| c == '.' || c == ' ');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Decodes RFC-3986 percent-encoded UTF-8 bytes without turning `+` into a space.
fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Builds a `nexus://launch/<app_name>` protocol URI for Desktop `.url` game shortcuts.
/// Using a custom URL protocol (just like Steam's `steam://` and Epic's `com.epicgames.launcher://`)
/// guarantees Windows Explorer never associates game shortcut icons with `nexus-launcher.exe`.
pub fn build_nexus_launch_url(app_name: &str) -> String {
    let mut uri = url::Url::parse("nexus://launch/").expect("static nexus launch url");
    if let Ok(mut segments) = uri.path_segments_mut() {
        segments.pop_if_empty().push(app_name.trim());
    }
    uri.to_string()
}

/// Parses a `nexus://launch/<app_name>` protocol argument passed by Windows Shell.
pub fn parse_nexus_launch_uri(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    let parsed = url::Url::parse(trimmed).ok()?;
    if !parsed.scheme().eq_ignore_ascii_case("nexus") {
        return None;
    }
    let host = parsed.host_str().unwrap_or("");
    if !host.eq_ignore_ascii_case("launch") {
        return None;
    }
    let segment = parsed.path_segments()?.find(|s| !s.is_empty())?;
    let decoded = percent_decode_utf8(segment)?;
    let app_name = decoded.trim().to_string();
    if app_name.is_empty() {
        None
    } else {
        Some(app_name)
    }
}

/// Encodes a Windows `.url` Internet Shortcut file in UTF-16LE with BOM (identical to Epic Games
/// Launcher's `.url` shortcuts so Unicode paths in `IconFile=` resolve natively on all Windows locales).
fn encode_url_shortcut_utf16le(launch_url: &str, icon_file: &str, icon_index: i32) -> Vec<u8> {
    let content = format!(
        "[InternetShortcut]\r\nURL={launch_url}\r\nIconFile={icon_file}\r\nIconIndex={icon_index}\r\n"
    );
    let mut bytes = Vec::with_capacity(2 + content.len() * 2);
    bytes.extend_from_slice(&[0xFF, 0xFE]); // UTF-16LE BOM
    for unit in content.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

fn write_windows_url_shortcut(
    url_path: &Path,
    launch_url: &str,
    icon_file: &Path,
    icon_index: i32,
) -> Result<()> {
    let bytes = encode_url_shortcut_utf16le(launch_url, &icon_file.to_string_lossy(), icon_index);
    fs::write(url_path, bytes).map_err(|e| {
        LauncherError::Launch(format!(
            "Masaüstü kısayolu yazılamadı ({}): {e}",
            url_path.display()
        ))
    })
}

fn parse_icon_location(raw: &str) -> (String, i32) {
    let trimmed = raw.trim();
    if let Some((path_part, idx_part)) = trimmed.rsplit_once(',') {
        if let Ok(idx) = idx_part.trim().parse::<i32>() {
            return (path_part.trim().trim_matches('"').to_string(), idx);
        }
    }
    (trimmed.trim_matches('"').to_string(), 0)
}

/// Fast case-insensitive check for an ASCII needle encoded as either single-byte ASCII or UTF-16LE
/// inside a Windows `.lnk` binary blob.
fn bytes_contain_ascii_or_utf16le_ci(haystack: &[u8], needle_lower_ascii: &str) -> bool {
    let needle = needle_lower_ascii.as_bytes();
    if needle.is_empty() {
        return true;
    }
    if haystack.len() >= needle.len()
        && haystack
            .windows(needle.len())
            .any(|w| w.iter().zip(needle.iter()).all(|(a, b)| a.to_ascii_lowercase() == *b))
    {
        return true;
    }
    let wide_len = needle.len() * 2;
    if haystack.len() >= wide_len {
        for start in 0..=(haystack.len() - wide_len) {
            let mut matched = true;
            for (i, &b) in needle.iter().enumerate() {
                let lo = haystack[start + i * 2];
                let hi = haystack[start + i * 2 + 1];
                if hi != 0 || lo.to_ascii_lowercase() != b {
                    matched = false;
                    break;
                }
            }
            if matched {
                return true;
            }
        }
    }
    false
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

#[cfg(windows)]
fn reg_set_hkcu_sz(subkey: &str, value_name: Option<&str>, data: &str) -> Result<()> {
    use std::ptr;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    let subkey_w = to_wide_null(subkey);
    let mut hkey: HKEY = ptr::null_mut();
    let status = unsafe {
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
    if status != 0 {
        return Err(LauncherError::Launch(format!(
            "Windows protokol anahtarı oluşturulamadı ({subkey}): hata {status}"
        )));
    }

    let name_w = value_name.map(to_wide_null);
    let data_w = to_wide_null(data);
    let set_status = unsafe {
        RegSetValueExW(
            hkey,
            name_w.as_ref().map_or(ptr::null(), |v| v.as_ptr()),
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
            "Windows protokol değeri yazılamadı ({subkey}): hata {set_status}"
        )));
    }
    Ok(())
}

/// Registers (or refreshes) the `nexus://` URL protocol handler under `HKCU\Software\Classes\nexus`
/// (no administrator privileges required) pointing to the current `nexus-launcher.exe`.
pub fn ensure_nexus_protocol_registered() -> Result<()> {
    #[cfg(windows)]
    {
        let exe_path = std::env::current_exe().map_err(|e| {
            LauncherError::Launch(format!("Launcher yolu okunamadı: {e}"))
        })?;
        let exe_str = exe_path.to_string_lossy();
        reg_set_hkcu_sz("Software\\Classes\\nexus", None, "URL:Nexus Launcher Protocol")?;
        reg_set_hkcu_sz("Software\\Classes\\nexus", Some("URL Protocol"), "")?;
        reg_set_hkcu_sz(
            "Software\\Classes\\nexus\\DefaultIcon",
            None,
            &format!("{exe_str},0"),
        )?;
        reg_set_hkcu_sz(
            "Software\\Classes\\nexus\\shell\\open\\command",
            None,
            &format!("\"{exe_str}\" \"%1\""),
        )?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

/// Notifies Windows Explorer that file/icon associations changed so stale cached icons refresh.
pub fn notify_shell_icons_changed() {
    #[cfg(windows)]
    {
        use std::ptr;
        use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
        unsafe {
            SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, ptr::null(), ptr::null());
        }
    }
}

#[cfg(windows)]
fn escape_ps_single(s: &str) -> String {
    s.replace('\'', "''")
}

#[cfg(windows)]
fn encode_ps_utf16le_base64(script: &str) -> String {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    let utf16_bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect();
    BASE64.encode(utf16_bytes)
}

#[cfg(windows)]
fn resolve_windows_desktop_dir() -> Option<PathBuf> {
    if let Some(pb) = dirs::desktop_dir() {
        if pb.is_dir() {
            return Some(pb);
        }
    }

    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let encoded = encode_ps_utf16le_base64("[Environment]::GetFolderPath('Desktop')");
    if let Ok(out) = Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-EncodedCommand",
            &encoded,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        if out.status.success() {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !p.is_empty() {
                let pb = PathBuf::from(p);
                if pb.is_dir() {
                    return Some(pb);
                }
            }
        }
    }
    None
}

/// Creates a native Windows Desktop `.url` shortcut (`nexus://launch/<app_name>`) for an installed
/// game using the game's real executable icon. Using a `.url` protocol shortcut (just like Steam
/// and Epic Games Launcher) prevents Windows Explorer from ever confusing a game's icon with
/// `nexus-launcher.exe`'s own taskbar/app icon.
pub fn create_desktop_shortcut(game: &InstalledGame) -> Result<PathBuf> {
    #[cfg(windows)]
    {
        ensure_nexus_protocol_registered()?;

        let desktop = resolve_windows_desktop_dir().ok_or_else(|| {
            LauncherError::Launch("Masaüstü klasörü bulunamadı.".into())
        })?;

        let launcher_exe = std::env::current_exe().map_err(|e| {
            LauncherError::Launch(format!("Launcher yolu okunamadı: {e}"))
        })?;
        let shortcut_name = sanitize_shortcut_name(&game.title, &game.app_name);
        let url_path = desktop.join(format!("{shortcut_name}.url"));

        let icon_exe = resolve_launch_executable(game)
            .map(|(exe, _)| exe)
            .unwrap_or_else(|_| launcher_exe);

        let launch_url = build_nexus_launch_url(&game.app_name);
        write_windows_url_shortcut(&url_path, &launch_url, &icon_exe, 0)?;

        // Clean up any legacy `.lnk` shortcut for this game so Windows never re-caches its icon
        // against `nexus-launcher.exe`.
        let legacy_lnk = desktop.join(format!("{shortcut_name}.lnk"));
        if legacy_lnk.is_file() {
            if let Ok(raw) = fs::read(&legacy_lnk) {
                if bytes_contain_ascii_or_utf16le_ci(&raw, "nexus-launcher")
                    && bytes_contain_ascii_or_utf16le_ci(&raw, "--launch")
                {
                    let _ = fs::remove_file(&legacy_lnk);
                }
            }
        }

        notify_shell_icons_changed();
        Ok(url_path)
    }

    #[cfg(not(windows))]
    {
        let _ = game;
        Err(LauncherError::Launch(
            "Masaüstü kısayolu yalnızca Windows üzerinde desteklenir.".into(),
        ))
    }
}

/// One-time migration on startup: converts legacy Desktop `.lnk` game shortcuts that pointed
/// directly to `nexus-launcher.exe --launch "<app>"` (which caused Windows Taskbar/Explorer to
/// hijack Nexus Launcher's app icon with a game's icon) into clean `nexus://launch/...` `.url`
/// shortcuts and flushes the Windows shell icon cache.
pub fn migrate_legacy_desktop_shortcuts() -> usize {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let Some(desktop) = resolve_windows_desktop_dir() else {
            return 0;
        };
        let Ok(entries) = fs::read_dir(&desktop) else {
            return 0;
        };

        let mut candidates: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let is_lnk = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("lnk"))
                .unwrap_or(false);
            if !is_lnk || !path.is_file() {
                continue;
            }
            if let Ok(raw) = fs::read(&path) {
                if bytes_contain_ascii_or_utf16le_ci(&raw, "nexus-launcher")
                    && bytes_contain_ascii_or_utf16le_ci(&raw, "--launch")
                {
                    candidates.push(path);
                }
            }
        }

        if candidates.is_empty() {
            return 0;
        }

        if ensure_nexus_protocol_registered().is_err() {
            return 0;
        }

        let ps_paths = candidates
            .iter()
            .map(|p| format!("'{}'", escape_ps_single(&p.to_string_lossy())))
            .collect::<Vec<_>>()
            .join(", ");

        let ps_script = format!(
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
             $ws = New-Object -ComObject WScript.Shell; \
             foreach ($p in @({ps_paths})) {{ \
               try {{ \
                 $s = $ws.CreateShortcut($p); \
                 Write-Output ($p + \"`t\" + $s.TargetPath + \"`t\" + $s.Arguments + \"`t\" + $s.IconLocation) \
               }} catch {{}} \
             }}"
        );

        let encoded = encode_ps_utf16le_base64(&ps_script);
        let Ok(output) = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-EncodedCommand",
                &encoded,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return 0;
        };

        if !output.status.success() {
            return 0;
        }

        let fallback_exe = std::env::current_exe().unwrap_or_default();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut migrated = 0usize;

        for line in stdout.lines() {
            let mut parts = line.splitn(4, '\t');
            let Some(lnk_str) = parts.next() else { continue };
            let Some(target) = parts.next() else { continue };
            let Some(args_str) = parts.next() else { continue };
            let icon_loc = parts.next().unwrap_or("");

            if !target.trim().to_ascii_lowercase().ends_with("nexus-launcher.exe") {
                continue;
            }
            let parsed_args = split_launch_args(args_str);
            let mut app_name: Option<String> = None;
            for i in 0..parsed_args.len() {
                if parsed_args[i] == "--launch" {
                    if let Some(name) = parsed_args.get(i + 1) {
                        if !name.trim().is_empty() {
                            app_name = Some(name.trim().to_string());
                        }
                    }
                    break;
                }
            }
            let Some(app_name) = app_name else { continue };

            let lnk_path = PathBuf::from(lnk_str.trim());
            let Some(stem) = lnk_path.file_stem() else { continue };
            let url_path = desktop.join(format!("{}.url", stem.to_string_lossy()));

            let (icon_str, icon_idx) = parse_icon_location(icon_loc);
            let icon_path = if icon_str.is_empty() {
                fallback_exe.clone()
            } else {
                PathBuf::from(icon_str)
            };

            let launch_url = build_nexus_launch_url(&app_name);
            if write_windows_url_shortcut(&url_path, &launch_url, &icon_path, icon_idx).is_ok() {
                let _ = fs::remove_file(&lnk_path);
                migrated += 1;
            }
        }

        if migrated > 0 {
            notify_shell_icons_changed();
        }
        migrated
    }

    #[cfg(not(windows))]
    {
        0
    }
}

/// Removes a game's Desktop `.url` (and any legacy `.lnk`) shortcut when the game is uninstalled.
pub fn remove_desktop_shortcut(title: &str, app_name: &str) {
    #[cfg(windows)]
    {
        if let Some(desktop) = resolve_windows_desktop_dir() {
            let title_stem = sanitize_shortcut_name(title, app_name);
            let app_stem = sanitize_shortcut_name(app_name, app_name);
            for stem in [&title_stem, &app_stem] {
                let _ = std::fs::remove_file(desktop.join(format!("{stem}.url")));
                let _ = std::fs::remove_file(desktop.join(format!("{stem}.lnk")));
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (title, app_name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_windows_shortcut_filenames_cleanly() {
        assert_eq!(
            sanitize_shortcut_name("Doki Doki Literature Club Plus!", "ddlc"),
            "Doki Doki Literature Club Plus!"
        );
        assert_eq!(
            sanitize_shortcut_name("Game: Ultimate / Edition?*", "app1"),
            "Game Ultimate Edition"
        );
        assert_eq!(sanitize_shortcut_name("   ...  ", "Fortnite"), "Fortnite");
    }

    #[test]
    fn builds_full_official_epic_launch_args() {
        let ovt = PathBuf::from(r"C:\Users\Umut\AppData\Roaming\NexusLauncher\ovt\ns1item1.ovt");
        let args = build_epic_launch_args(
            "8769e24080ea413b8ebca3f1b8c50951",
            "b0cd075465c44f87be3b505ac04a2e46",
            "Withsay",
            "3c90709f813c4f14821d8947ef4df269",
            "deadbeef1234",
            "",
            "-nobattleye",
            Some(&ovt),
        );
        assert!(args.contains(&"-AUTH_LOGIN=unused".to_string()));
        assert!(args.contains(&"-AUTH_PASSWORD=deadbeef1234".to_string()));
        assert!(args.contains(&"-AUTH_TYPE=exchangecode".to_string()));
        assert!(args.contains(&"-epicapp=8769e24080ea413b8ebca3f1b8c50951".to_string()));
        assert!(args.contains(&format!("-epicovt={}", ovt.display())));
        assert!(args.contains(&"-EpicPortal".to_string()));
        assert!(args.contains(&"-epicusername=Withsay".to_string()));
        assert!(args.contains(&"-epicuserid=3c90709f813c4f14821d8947ef4df269".to_string()));
        assert!(args.contains(&"-epiclocale=tr".to_string()));
        assert!(args.contains(&"-epicsandboxid=b0cd075465c44f87be3b505ac04a2e46".to_string()));
        assert!(args.contains(&"-nobattleye".to_string()));

        // Verify OwnershipToken catalog parser & `.ovt` file writer
        let dl_item = serde_json::json!({
            "customAttributes": {
                "OwnershipToken": { "type": "STRING", "value": "true" }
            }
        });
        let fn_item = serde_json::json!({
            "customAttributes": {
                "OwnershipToken": { "type": "STRING", "value": "false" }
            }
        });
        assert!(parse_catalog_requires_ot(&dl_item));
        assert!(!parse_catalog_requires_ot(&fn_item));
        assert!(!parse_catalog_requires_ot(&serde_json::json!({})));

        let tmp = std::env::temp_dir().join(format!("nexus_ovt_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let payload = br#"{"token":"egoc1~testpayload"}"#;
        let written = write_ownership_token_file(&tmp, "ns123", "item456", payload).unwrap();
        assert_eq!(written.file_name().and_then(|s| s.to_str()), Some("ns123item456.ovt"));
        assert_eq!(fs::read(&written).unwrap(), payload);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn routes_non_fortnite_games_through_epic_trampoline() {
        let mk = |app: &str, ns: &str, exe: &str| InstalledGame {
            app_name: app.into(),
            catalog_item_id: "item".into(),
            namespace: ns.into(),
            title: app.into(),
            install_location: "C:/nonexistent".into(),
            build_version: "1.0".into(),
            launch_executable: exe.into(),
            launch_command: String::new(),
            install_tags: vec![],
            install_size: 0,
            manifest_path: None,
            custom_launch_args: String::new(),
            imported_from_egl: true,
            requires_ot: None,
            third_party_provider: None,
        };

        let fn_game = mk("Fortnite", "fn", "FortniteLauncher.exe");
        let ue_game = mk("UE_5.4", "ue", "Engine/Binaries/Win64/UnrealEditor.exe");
        let gta_game = mk(
            "8769e24080ea413b8ebca3f1b8c50951",
            "b0cd075465c44f87be3b505ac04a2e46",
            "PlayGTAV.exe",
        );

        assert!(!should_use_epic_parent_trampoline(&fn_game));
        assert!(!should_use_epic_parent_trampoline(&ue_game));
        assert!(should_use_epic_parent_trampoline(&gta_game));
        assert!(is_rockstar_game(&gta_game));
        assert!(!is_rockstar_game(&fn_game));
    }

    #[cfg(windows)]
    #[test]
    fn materializes_valid_pe_trampoline_executable() {
        let tmp = std::env::temp_dir().join(format!(
            "nexus_trampoline_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);

        let p1 = ensure_epic_trampoline_exe(&tmp).expect("first materialization");
        assert_eq!(
            p1.file_name().and_then(|s| s.to_str()),
            Some("EpicGamesLauncher.exe")
        );
        let bytes = fs::read(&p1).expect("read shim bytes");
        assert!(bytes.len() > 1024);
        assert_eq!(&bytes[..2], b"MZ");

        // Second call must be idempotent and return the exact same path
        let p2 = ensure_epic_trampoline_exe(&tmp).expect("second materialization");
        assert_eq!(p1, p2);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn builds_and_parses_nexus_protocol_launch_uris() {
        let u1 = build_nexus_launch_url("Fortnite");
        assert_eq!(u1, "nexus://launch/Fortnite");
        assert_eq!(parse_nexus_launch_uri(&u1).as_deref(), Some("Fortnite"));
        assert_eq!(
            parse_nexus_launch_uri("nexus://launch/Fortnite/").as_deref(),
            Some("Fortnite")
        );
        assert_eq!(
            parse_nexus_launch_uri("NEXUS://LAUNCH/3206dba3f9b14fd3b01c18f9dcbc864a").as_deref(),
            Some("3206dba3f9b14fd3b01c18f9dcbc864a")
        );

        let spaced = build_nexus_launch_url("My Game+Plus");
        assert_eq!(
            parse_nexus_launch_uri(&spaced).as_deref(),
            Some("My Game+Plus")
        );
        assert_eq!(parse_nexus_launch_uri("nexus://open"), None);
        assert_eq!(parse_nexus_launch_uri("https://example.com/Fortnite"), None);
    }

    #[test]
    fn encodes_utf16le_url_shortcut_and_parses_icon_locations() {
        let bytes = encode_url_shortcut_utf16le(
            "nexus://launch/Ursus",
            r"C:\Users\Ömer\Epic Games\Hello Neighbor\HelloNeighbor.exe",
            0,
        );
        assert_eq!(&bytes[..2], &[0xFF, 0xFE]);
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let decoded = String::from_utf16(&units).unwrap();
        assert!(decoded.contains("[InternetShortcut]\r\n"));
        assert!(decoded.contains("URL=nexus://launch/Ursus\r\n"));
        assert!(decoded.contains(r"IconFile=C:\Users\Ömer\Epic Games\Hello Neighbor\HelloNeighbor.exe"));
        assert!(decoded.contains("IconIndex=0\r\n"));

        assert_eq!(
            parse_icon_location(r"C:\Games\Hello, World\game.exe,0"),
            (r"C:\Games\Hello, World\game.exe".to_string(), 0)
        );
        assert_eq!(
            parse_icon_location(r"C:\Games\game.exe,-101"),
            (r"C:\Games\game.exe".to_string(), -101)
        );
        assert_eq!(
            parse_icon_location(r"C:\Games\game.exe"),
            (r"C:\Games\game.exe".to_string(), 0)
        );

        assert!(bytes_contain_ascii_or_utf16le_ci(
            b"abc\\Nexus-Launcher.EXE --LAUNCH",
            "nexus-launcher"
        ));
        let wide: Vec<u8> = "C:\\Path\\Nexus-Launcher.exe"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        assert!(bytes_contain_ascii_or_utf16le_ci(&wide, "nexus-launcher"));
        assert!(!bytes_contain_ascii_or_utf16le_ci(&wide, "--launch"));
    }
}
