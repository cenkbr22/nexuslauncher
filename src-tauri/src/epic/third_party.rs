use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::epic::auth::ensure_launcher_token;
use crate::epic::ACCOUNT_SERVICE_HOST;
use crate::error::{LauncherError, Result};
use crate::storage::{InstalledGame, StoredAccount};

pub const PROVIDER_UBISOFT: &str = "ubisoft";
pub const PROVIDER_EA: &str = "ea";
pub const PROVIDER_ROCKSTAR: &str = "rockstar";

pub const UBISOFT_DOWNLOAD_URL: &str = "https://ubisoftconnect.com/";
pub const EA_DOWNLOAD_URL: &str = "https://www.ea.com/ea-app";
pub const ROCKSTAR_DOWNLOAD_URL: &str = "https://socialclub.rockstargames.com/rockstar-games-launcher";
pub const EPIC_CONNECTIONS_URL: &str = "https://www.epicgames.com/account/connections";

/// Installed/running status of a third-party companion launcher on this PC.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThirdPartyStatus {
    pub provider: String,
    pub display_name: String,
    pub installed: bool,
    pub executable_path: Option<String>,
    pub running: bool,
    pub download_url: String,
}

/// Whether the active Epic account is linked to a given third-party partner (`externalAuths`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PartnerLinkStatus {
    pub provider: String,
    pub linked: bool,
    pub external_display_name: Option<String>,
    pub external_auth_type: Option<String>,
}

/// Combined companion launcher status + active Epic account partner link overview.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThirdPartyLaunchersOverview {
    pub launchers: Vec<ThirdPartyStatus>,
    pub partner_links: Vec<PartnerLinkStatus>,
    pub active_account_name: Option<String>,
    pub partner_links_checked: bool,
}

pub fn provider_display_name(provider: &str) -> &'static str {
    match provider {
        PROVIDER_UBISOFT => "Ubisoft Connect",
        PROVIDER_EA => "EA App",
        PROVIDER_ROCKSTAR => "Rockstar Games Launcher",
        _ => "Harici Başlatıcı",
    }
}

pub fn provider_download_url(provider: &str) -> &'static str {
    match provider {
        PROVIDER_UBISOFT => UBISOFT_DOWNLOAD_URL,
        PROVIDER_EA => EA_DOWNLOAD_URL,
        PROVIDER_ROCKSTAR => ROCKSTAR_DOWNLOAD_URL,
        _ => EPIC_CONNECTIONS_URL,
    }
}

pub fn normalize_provider_name(raw: &str) -> Option<String> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.contains("ubisoft") || lower.contains("uplay") {
        return Some(PROVIDER_UBISOFT.to_string());
    }
    if lower == "ea"
        || lower.contains("ea app")
        || lower.contains("eaapp")
        || lower.contains("electronic arts")
        || lower.contains("origin")
        || lower.contains("link2ea")
    {
        return Some(PROVIDER_EA.to_string());
    }
    if lower.contains("rockstar") || lower.contains("social club") || lower == "rgl" {
        return Some(PROVIDER_ROCKSTAR.to_string());
    }
    None
}

/// Detects the third-party companion launcher (`ubisoft`, `ea`, `rockstar`) from an Epic
/// catalog item's `customAttributes` (`ThirdPartyManagedApp`, `PartnerLinkType`, etc.).
pub fn detect_provider_from_catalog(catalog_item: &Value) -> Option<String> {
    for ptr in [
        "/customAttributes/ThirdPartyManagedApp/value",
        "/customAttributes/PartnerLinkType/value",
        "/customAttributes/LauncherApp/value",
    ] {
        if let Some(val) = catalog_item.pointer(ptr).and_then(|v| v.as_str()) {
            if let Some(norm) = normalize_provider_name(val) {
                return Some(norm);
            }
        }
    }
    None
}

/// Detects the third-party companion launcher from local game files and executable names.
pub fn detect_provider_from_local(game: &InstalledGame) -> Option<String> {
    if let Some(ref cached) = game.third_party_provider {
        if let Some(norm) = normalize_provider_name(cached) {
            return Some(norm);
        }
    }

    let install_dir = Path::new(&game.install_location);
    let exe_lower = Path::new(&game.launch_executable)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let cmd_lower = game.launch_command.to_ascii_lowercase();

    // Rockstar Games Launcher
    if install_dir.join("title.rgl").is_file()
        || install_dir
            .join("Redistributables")
            .join("Rockstar-Games-Launcher.exe")
            .is_file()
        || exe_lower.starts_with("playgta")
        || exe_lower.starts_with("playrdr")
        || exe_lower.starts_with("playla")
        || exe_lower.starts_with("playmaxpayne")
        || exe_lower.contains("rockstar")
    {
        return Some(PROVIDER_ROCKSTAR.to_string());
    }

    // Ubisoft Connect (Uplay)
    if install_dir.join("uplay_install.state").is_file()
        || install_dir.join("uplay_install.manifest").is_file()
        || install_dir.join("UbisoftConnectInstaller.exe").is_file()
        || install_dir.join("UplayInstaller.exe").is_file()
        || exe_lower == "upc.exe"
        || exe_lower.contains("uplay")
        || exe_lower.contains("ubisoft")
        || cmd_lower.contains("uplay://")
    {
        return Some(PROVIDER_UBISOFT.to_string());
    }

    // EA App / Origin
    if install_dir
        .join("__Installer")
        .join("installerdata.xml")
        .is_file()
        || install_dir
            .join("EAAntiCheat.GameServiceLauncher.exe")
            .is_file()
        || install_dir.join("EAappInstaller.exe").is_file()
        || install_dir.join("OriginSetup.exe").is_file()
        || exe_lower.contains("eaanticheat")
        || exe_lower.contains("eadesktop")
        || exe_lower.contains("ealauncher")
        || exe_lower.contains("origin")
        || cmd_lower.contains("link2ea://")
        || cmd_lower.contains("origin2://")
    {
        return Some(PROVIDER_EA.to_string());
    }

    None
}

/// Extracts `-UplayId=<digits>` from an Epic manifest `launch_command` (e.g. Watch Dogs `-UplayId=274`).
pub fn extract_uplay_id_from_launch_cmd(launch_cmd: &str) -> Option<String> {
    for tok in launch_cmd.split_whitespace() {
        let trimmed = tok.trim_matches('"');
        if let Some(rest) = trimmed
            .strip_prefix("-UplayId=")
            .or_else(|| trimmed.strip_prefix("-uplayid="))
            .or_else(|| trimmed.strip_prefix("-uplay_id="))
        {
            let digits = rest.trim();
            if !digits.is_empty() && digits.len() <= 12 && digits.bytes().all(|b| b.is_ascii_digit())
            {
                return Some(digits.to_string());
            }
        }
    }
    None
}

/// Finds the best (largest/newest) bundled companion launcher installer shipped inside
/// the game's installation folder — matching official Epic Games Launcher first-run setup.
pub fn find_bundled_companion_installer(provider: &str, install_dir: &Path) -> Option<PathBuf> {
    if !install_dir.is_dir() {
        return None;
    }
    let norm = normalize_provider_name(provider)?;
    let candidates: &[&str] = match norm.as_str() {
        PROVIDER_UBISOFT => &[
            r"Uplay\UbisoftConnectInstaller.exe",
            r"Uplay\UplayInstaller.exe",
            r"UbisoftConnectInstaller.exe",
            r"UplayInstaller.exe",
            r"support\GameLauncher\UbisoftConnectInstaller.exe",
            r"support\GameLauncher\UplayInstaller.exe",
            r"Redist\UbisoftConnectInstaller.exe",
            r"Redist\UplayInstaller.exe",
        ],
        PROVIDER_EA => &[
            r"EAappInstaller.exe",
            r"__Installer\Origin\redist\internal\EAappInstaller.exe",
            r"__Installer\Origin\redist\internal\OriginThinSetup.exe",
            r"OriginSetup.exe",
            r"OriginThinSetup.exe",
            r"Redist\EAappInstaller.exe",
        ],
        PROVIDER_ROCKSTAR => &[
            r"Redistributables\Rockstar-Games-Launcher.exe",
            r"Installers\Rockstar-Games-Launcher.exe",
            r"Rockstar-Games-Launcher.exe",
        ],
        _ => return None,
    };

    let mut best: Option<(u64, PathBuf)> = None;
    for rel in candidates {
        let p = install_dir.join(rel.replace('\\', std::path::MAIN_SEPARATOR_STR));
        if let Ok(meta) = fs::metadata(&p) {
            if meta.is_file() && meta.len() > 1024 {
                // Prefer the largest installer (e.g. Watch Dogs ships a newer 130 MB UplayInstaller
                // under `Uplay\` alongside an older 78 MB one under `support\GameLauncher\`).
                if best.as_ref().is_none_or(|(sz, _)| meta.len() > *sz) {
                    best = Some((meta.len(), p));
                }
            }
        }
    }
    best.map(|(_, p)| p)
}

/// Launches a local bundled installer executable via Windows `ShellExecuteW` (properly triggering
/// the standard Windows UAC elevation prompt without blocking Nexus Launcher).
pub fn launch_local_installer(installer_path: &Path) -> Result<()> {
    if !installer_path.is_file() {
        return Err(LauncherError::Launch(format!(
            "Kurulum dosyası bulunamadı: {}",
            installer_path.display()
        )));
    }
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = installer_path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let dir_wide: Vec<u16> = installer_path
            .parent()
            .unwrap_or(Path::new("."))
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        let code = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                dir_wide.as_ptr(),
                SW_SHOWNORMAL,
            )
        } as usize;
        if code <= 32 {
            return Err(LauncherError::Launch(format!(
                "Kurulum dosyası başlatılamadı (ShellExecuteW kodu: {code}): {}",
                installer_path.display()
            )));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = installer_path;
        Err(LauncherError::Launch(
            "Yerel kurulum sihirbazı yalnızca Windows üzerinde desteklenir.".into(),
        ))
    }
}

/// Validates and builds a `uplay://launch/{product_id}/0` URI (strict digits only).
pub fn build_ubisoft_launch_uri(product_id: &str) -> Option<String> {
    let trimmed = product_id.trim();
    if trimmed.is_empty() || trimmed.len() > 12 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(format!("uplay://launch/{trimmed}/0"))
}

/// Validates and builds a `link2ea://launchgame/{content_id}?platform=epic` URI.
pub fn build_ea_launch_uri(content_id: &str) -> Option<String> {
    let trimmed = content_id.trim();
    if !is_safe_content_id(trimmed) {
        return None;
    }
    Some(format!("link2ea://launchgame/{trimmed}?platform=epic"))
}

/// Builds an Epic-authenticated `link2ea://launchgame/...` URI passing a short-lived Epic
/// `exchange_code` as `authCode` (matching official Epic -> EA App handoff semantics).
pub fn build_ea_launch_uri_with_auth(
    content_id: &str,
    exchange_code: Option<&str>,
    epic_app_name: Option<&str>,
) -> Option<String> {
    let mut uri = build_ea_launch_uri(content_id)?;
    if let Some(code) = exchange_code.map(str::trim).filter(|s| !s.is_empty()) {
        if is_safe_query_token(code) {
            uri.push_str("&authCode=");
            uri.push_str(code);
        }
    }
    if let Some(app) = epic_app_name.map(str::trim).filter(|s| !s.is_empty()) {
        if is_safe_content_id(app) {
            uri.push_str("&epicAppId=");
            uri.push_str(app);
        }
    }
    Some(uri)
}

fn is_safe_query_token(s: &str) -> bool {
    !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Parses Epic's `/account/api/public/account/{id}/externalAuths` JSON array into partner
/// link status records for Ubisoft, EA, and Rockstar.
pub fn parse_external_auths_json(val: &Value) -> Vec<PartnerLinkStatus> {
    let arr = val.as_array().cloned().unwrap_or_default();
    let find = |matcher: &dyn Fn(&str) -> bool| -> (bool, Option<String>, Option<String>) {
        for item in &arr {
            let auth_type = item
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if matcher(&auth_type.to_ascii_lowercase()) {
                let dn = item
                    .get("externalDisplayName")
                    .or_else(|| item.get("externalAuthId"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                return (true, dn, Some(auth_type.to_string()));
            }
        }
        (false, None, None)
    };

    let (ubi_linked, ubi_dn, ubi_type) = find(&|t| t.contains("ubisoft") || t.contains("uplay"));
    let (ea_linked, ea_dn, ea_type) =
        find(&|t| t == "ea" || t.contains("origin") || t.contains("electronicarts") || t.contains("eaapp"));
    let (rgl_linked, rgl_dn, rgl_type) = find(&|t| t.contains("rockstar") || t == "rgsc" || t == "rgl");

    vec![
        PartnerLinkStatus {
            provider: PROVIDER_UBISOFT.to_string(),
            linked: ubi_linked,
            external_display_name: ubi_dn,
            external_auth_type: ubi_type,
        },
        PartnerLinkStatus {
            provider: PROVIDER_EA.to_string(),
            linked: ea_linked,
            external_display_name: ea_dn,
            external_auth_type: ea_type,
        },
        PartnerLinkStatus {
            provider: PROVIDER_ROCKSTAR.to_string(),
            linked: rgl_linked,
            external_display_name: rgl_dn,
            external_auth_type: rgl_type,
        },
    ]
}

/// Fetches the active Epic account's linked external accounts (`externalAuths`).
pub async fn fetch_partner_links(
    http: &reqwest::Client,
    account: &mut StoredAccount,
) -> Result<Vec<PartnerLinkStatus>> {
    let url = format!(
        "{ACCOUNT_SERVICE_HOST}/account/api/public/account/{}/externalAuths",
        account.account_id
    );
    let mut tok = ensure_launcher_token(http, account, false).await?;
    let mut resp = http.get(&url).bearer_auth(&tok).send().await?;
    if resp.status().as_u16() == 401 {
        tok = ensure_launcher_token(http, account, true).await?;
        resp = http.get(&url).bearer_auth(&tok).send().await?;
    }
    if !resp.status().is_success() {
        return Err(LauncherError::EpicApi {
            status: resp.status().as_u16(),
            message: "Bağlı harici hesaplar okunamadı.".into(),
        });
    }
    let val: Value = resp.json().await?;
    Ok(parse_external_auths_json(&val))
}

/// Scans an explicit install directory first, then standard `EA Games` / `Origin Games`
/// directories across drives for `__Installer/installerdata.xml` matching the game title.
pub fn find_ea_game_content_id(
    install_dir_hint: Option<&Path>,
    title_hint: &str,
    app_name: &str,
) -> Option<String> {
    if let Some(dir) = install_dir_hint {
        if let Some(cid) = extract_ea_content_id(dir) {
            return Some(cid);
        }
    }
    #[cfg(windows)]
    {
        for drive in ['C', 'D', 'E', 'F', 'G'] {
            for root_name in ["Program Files\\EA Games", "EA Games", "Program Files (x86)\\Origin Games", "Origin Games"] {
                let root = PathBuf::from(format!("{drive}:\\{root_name}"));
                let Ok(entries) = fs::read_dir(&root) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let p = entry.path();
                    if !p.is_dir() {
                        continue;
                    }
                    if path_matches_title(&p, title_hint, app_name) {
                        if let Some(cid) = extract_ea_content_id(&p) {
                            return Some(cid);
                        }
                    }
                }
            }
        }
    }
    None
}

/// Builds legacy `origin2://game/launch?offerIds={content_id}&autoDownload=1` fallback URI.
pub fn build_ea_origin_uri(content_id: &str) -> Option<String> {
    let trimmed = content_id.trim();
    if !is_safe_content_id(trimmed) {
        return None;
    }
    Some(format!(
        "origin2://game/launch?offerIds={trimmed}&autoDownload=1"
    ))
}

fn is_safe_content_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Extracts the first EA `<contentID>` value from `<install_dir>/__Installer/installerdata.xml`.
pub fn extract_ea_content_id(install_dir: &Path) -> Option<String> {
    let xml_path = install_dir.join("__Installer").join("installerdata.xml");
    let meta = fs::metadata(&xml_path).ok()?;
    if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    let content = fs::read_to_string(&xml_path).ok()?;
    parse_ea_content_id_from_xml(&content)
}

pub fn parse_ea_content_id_from_xml(xml: &str) -> Option<String> {
    let open = "<contentID>";
    let close = "</contentID>";
    let mut search = xml;
    while let Some(start_idx) = search.find(open) {
        let after = &search[start_idx + open.len()..];
        let end_idx = after.find(close)?;
        let candidate = after[..end_idx].trim();
        if is_safe_content_id(candidate) {
            return Some(candidate.to_string());
        }
        search = &after[end_idx + close.len()..];
    }
    None
}

fn normalize_title_tokens(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            cur.push(ch.to_ascii_lowercase());
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn path_matches_title(install_path: &Path, title_hint: &str, app_name: &str) -> bool {
    let folder = install_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let folder_tokens = normalize_title_tokens(folder);
    if folder_tokens.is_empty() {
        return false;
    }
    let app_norm: String = app_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let folder_norm: String = folder_tokens.concat();
    if !app_norm.is_empty() && app_norm.len() >= 4 && folder_norm == app_norm {
        return true;
    }
    let title_tokens = normalize_title_tokens(title_hint);
    if title_tokens.is_empty() {
        return false;
    }
    let title_norm = title_tokens.concat();
    if title_norm.len() >= 5 && folder_norm == title_norm {
        return true;
    }
    // Require high token overlap (>= 75% and at least 2 meaningful tokens) to avoid wrong launches.
    let meaningful: Vec<&str> = title_tokens
        .iter()
        .map(|s| s.as_str())
        .filter(|s| s.len() >= 2 && !matches!(*s, "the" | "of" | "edition" | "standard" | "deluxe" | "gold"))
        .collect();
    if meaningful.len() < 2 {
        return false;
    }
    let matched = meaningful
        .iter()
        .filter(|t| folder_tokens.iter().any(|ft| ft == **t))
        .count();
    matched == meaningful.len() || (matched >= 2 && matched * 4 >= meaningful.len() * 3)
}

#[cfg(windows)]
fn reg_read_string_hklm(subkey: &str, value_name: &str) -> Option<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ,
        REG_EXPAND_SZ, REG_SZ,
    };

    let wide_sub: Vec<u16> = OsStr::new(subkey).encode_wide().chain(Some(0)).collect();
    let wide_val: Vec<u16> = OsStr::new(value_name).encode_wide().chain(Some(0)).collect();
    let mut hkey: HKEY = std::ptr::null_mut();
    let status = unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, wide_sub.as_ptr(), 0, KEY_READ, &mut hkey) };
    if status != 0 || hkey.is_null() {
        return None;
    }

    let mut reg_type: u32 = 0;
    let mut buf_bytes: u32 = 0;
    let q1 = unsafe {
        RegQueryValueExW(
            hkey,
            wide_val.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut buf_bytes,
        )
    };
    if q1 != 0 || buf_bytes == 0 || (reg_type != REG_SZ && reg_type != REG_EXPAND_SZ) {
        unsafe { RegCloseKey(hkey) };
        return None;
    }

    let word_len = (buf_bytes as usize).div_ceil(2);
    let mut buf = vec![0u16; word_len];
    let q2 = unsafe {
        RegQueryValueExW(
            hkey,
            wide_val.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            buf.as_mut_ptr() as *mut u8,
            &mut buf_bytes,
        )
    };
    unsafe { RegCloseKey(hkey) };
    if q2 != 0 {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[cfg(windows)]
fn reg_enum_subkeys_hklm(subkey: &str) -> Vec<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ,
    };

    let wide_sub: Vec<u16> = OsStr::new(subkey).encode_wide().chain(Some(0)).collect();
    let mut hkey: HKEY = std::ptr::null_mut();
    let status = unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, wide_sub.as_ptr(), 0, KEY_READ, &mut hkey) };
    if status != 0 || hkey.is_null() {
        return Vec::new();
    }

    let mut out = Vec::new();
    let mut index: u32 = 0;
    loop {
        let mut name_buf = [0u16; 256];
        let mut name_len = name_buf.len() as u32;
        let res = unsafe {
            RegEnumKeyExW(
                hkey,
                index,
                name_buf.as_mut_ptr(),
                &mut name_len,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if res != 0 {
            break;
        }
        let s = String::from_utf16_lossy(&name_buf[..name_len as usize])
            .trim()
            .to_string();
        if !s.is_empty() {
            out.push(s);
        }
        index += 1;
        if index > 2048 {
            break;
        }
    }
    unsafe { RegCloseKey(hkey) };
    out
}

/// Finds a Ubisoft Connect executable (`UbisoftConnect.exe` or `upc.exe`).
pub fn find_ubisoft_executable() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        for key in [
            r"SOFTWARE\WOW6432Node\Ubisoft\Launcher",
            r"SOFTWARE\Ubisoft\Launcher",
        ] {
            if let Some(dir) = reg_read_string_hklm(key, "InstallDir") {
                let d = PathBuf::from(dir.trim_end_matches(['\\', '/']));
                for exe in ["UbisoftConnect.exe", "upc.exe"] {
                    let p = d.join(exe);
                    if p.is_file() {
                        return Some(p);
                    }
                }
            }
        }
        for p in [
            r"C:\Program Files (x86)\Ubisoft\Ubisoft Game Launcher\UbisoftConnect.exe",
            r"C:\Program Files (x86)\Ubisoft\Ubisoft Game Launcher\upc.exe",
            r"C:\Program Files\Ubisoft\Ubisoft Game Launcher\UbisoftConnect.exe",
            r"C:\Program Files\Ubisoft\Ubisoft Game Launcher\upc.exe",
        ] {
            let path = PathBuf::from(p);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

/// Finds an EA App (`EALauncher.exe` / `EADesktop.exe`) or legacy Origin executable.
pub fn find_ea_executable() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        for key in [
            r"SOFTWARE\Electronic Arts\EA Desktop",
            r"SOFTWARE\WOW6432Node\Electronic Arts\EA Desktop",
        ] {
            if let Some(app_path) = reg_read_string_hklm(key, "DesktopAppPath") {
                let p = PathBuf::from(app_path);
                if p.is_file() {
                    return Some(p);
                }
            }
            if let Some(dir) = reg_read_string_hklm(key, "InstallLocation") {
                let d = PathBuf::from(dir.trim_end_matches(['\\', '/']));
                for rel in [
                    r"EA Desktop\EALauncher.exe",
                    r"EA Desktop\EADesktop.exe",
                    "EALauncher.exe",
                    "EADesktop.exe",
                ] {
                    let p = d.join(rel);
                    if p.is_file() {
                        return Some(p);
                    }
                }
            }
        }
        if let Some(origin_path) = reg_read_string_hklm(r"SOFTWARE\WOW6432Node\Origin", "ClientPath")
        {
            let p = PathBuf::from(origin_path);
            if p.is_file() {
                return Some(p);
            }
        }
        for p in [
            r"C:\Program Files\Electronic Arts\EA Desktop\EA Desktop\EALauncher.exe",
            r"C:\Program Files\Electronic Arts\EA Desktop\EA Desktop\EADesktop.exe",
            r"C:\Program Files (x86)\Origin\Origin.exe",
        ] {
            let path = PathBuf::from(p);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

/// Finds the Rockstar Games Launcher executable.
pub fn find_rockstar_executable() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        for key in [
            r"SOFTWARE\WOW6432Node\Rockstar Games\Launcher",
            r"SOFTWARE\Rockstar Games\Launcher",
        ] {
            if let Some(dir) = reg_read_string_hklm(key, "InstallFolder") {
                let d = PathBuf::from(dir.trim_end_matches(['\\', '/']));
                for exe in ["Launcher.exe", "LauncherPatcher.exe"] {
                    let p = d.join(exe);
                    if p.is_file() {
                        return Some(p);
                    }
                }
            }
        }
        for p in [
            r"C:\Program Files\Rockstar Games\Launcher\Launcher.exe",
            r"C:\Program Files (x86)\Rockstar Games\Launcher\Launcher.exe",
        ] {
            let path = PathBuf::from(p);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

/// Searches Ubisoft Connect's registry (`Installs/<product_id>`) for a game matching
/// `install_dir_hint` (preferred exact path match) or `title_hint` / `app_name`.
pub fn find_ubisoft_game_install(
    install_dir_hint: Option<&Path>,
    title_hint: &str,
    app_name: &str,
) -> Option<(String, PathBuf)> {
    #[cfg(windows)]
    {
        let norm_hint = install_dir_hint.map(|p| {
            p.to_string_lossy()
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_ascii_lowercase()
        });

        let mut title_match: Option<(String, PathBuf)> = None;
        for root in [
            r"SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs",
            r"SOFTWARE\Ubisoft\Launcher\Installs",
        ] {
            for product_id in reg_enum_subkeys_hklm(root) {
                if !product_id.bytes().all(|b| b.is_ascii_digit()) {
                    continue;
                }
                let key = format!(r"{root}\{product_id}");
                let Some(dir_str) = reg_read_string_hklm(&key, "InstallDir") else {
                    continue;
                };
                let path = PathBuf::from(dir_str.trim_end_matches(['\\', '/']));
                if let Some(ref nh) = norm_hint {
                    let norm_dir = dir_str
                        .replace('/', "\\")
                        .trim_end_matches('\\')
                        .to_ascii_lowercase();
                    if !nh.is_empty() && norm_dir == *nh {
                        return Some((product_id, path));
                    }
                }
                if title_match.is_none() && path_matches_title(&path, title_hint, app_name) {
                    title_match = Some((product_id, path));
                }
            }
        }
        title_match
    }
    #[cfg(not(windows))]
    {
        let _ = (install_dir_hint, title_hint, app_name);
        None
    }
}

fn is_any_process_running(exe_names: &[&str]) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let Ok(out) = Command::new("tasklist")
            .args(["/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            return false;
        };
        let stdout = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
        for line in stdout.lines() {
            if let Some(name) = line.split(',').next() {
                let clean = name.trim().trim_matches('"');
                if exe_names.iter().any(|e| clean == *e) {
                    return true;
                }
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        let _ = exe_names;
        false
    }
}

pub fn detect_third_party_status(provider: &str) -> ThirdPartyStatus {
    let norm = normalize_provider_name(provider).unwrap_or_else(|| provider.to_ascii_lowercase());
    let (exe_opt, proc_names): (Option<PathBuf>, &[&str]) = match norm.as_str() {
        PROVIDER_UBISOFT => (
            find_ubisoft_executable(),
            &["upc.exe", "ubisoftconnect.exe", "uplay.exe"],
        ),
        PROVIDER_EA => (
            find_ea_executable(),
            &["eadesktop.exe", "ealauncher.exe", "eabackgroundservice.exe", "origin.exe"],
        ),
        PROVIDER_ROCKSTAR => (
            find_rockstar_executable(),
            &["launcher.exe", "rockstarservice.exe"],
        ),
        _ => (None, &[]),
    };

    ThirdPartyStatus {
        display_name: provider_display_name(&norm).to_string(),
        download_url: provider_download_url(&norm).to_string(),
        installed: exe_opt.is_some(),
        executable_path: exe_opt.map(|p| p.to_string_lossy().to_string()),
        running: !proc_names.is_empty() && is_any_process_running(proc_names),
        provider: norm,
    }
}

pub fn detect_all_third_party_statuses() -> Vec<ThirdPartyStatus> {
    vec![
        detect_third_party_status(PROVIDER_UBISOFT),
        detect_third_party_status(PROVIDER_EA),
        detect_third_party_status(PROVIDER_ROCKSTAR),
    ]
}

/// Ensures the companion launcher executable is installed, and spawns it quietly in the
/// background if not already running.
pub fn ensure_companion_launcher_running(provider: &str) -> Result<ThirdPartyStatus> {
    let status = detect_third_party_status(provider);
    if !status.installed {
        return Err(LauncherError::Launch(format!(
            "{} bu bilgisayarda yüklü değil. Oyunu başlatmak için lütfen {} yükleyip Epic hesabınızla eşleştirin: {}",
            status.display_name, status.display_name, status.download_url
        )));
    }
    if !status.running {
        if let Some(ref exe) = status.executable_path {
            let p = Path::new(exe);
            let mut cmd = Command::new(p);
            if let Some(parent) = p.parent() {
                cmd.current_dir(parent);
            }
            let _ = cmd.spawn();
        }
    }
    Ok(status)
}

/// Ensures the companion launcher is running and polls briefly (250ms intervals) until its
/// process appears instead of relying on a blind fixed sleep.
pub async fn ensure_companion_launcher_ready(
    provider: &str,
    timeout_ms: u64,
) -> Result<ThirdPartyStatus> {
    let mut status = ensure_companion_launcher_running(provider)?;
    if status.running || timeout_ms == 0 {
        return Ok(status);
    }
    let start = std::time::Instant::now();
    let max_dur = std::time::Duration::from_millis(timeout_ms);
    while start.elapsed() < max_dur {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        status = detect_third_party_status(provider);
        if status.running {
            break;
        }
    }
    Ok(status)
}

/// Safely opens a whitelisted protocol URI (`uplay://`, `link2ea://`, `origin2://`, `https://`)
/// via Windows `ShellExecuteW` without touching `cmd.exe`.
pub fn open_protocol_uri(uri: &str) -> Result<()> {
    let trimmed = uri.trim();
    let lower = trimmed.to_ascii_lowercase();
    let allowed = lower.starts_with("uplay://")
        || lower.starts_with("link2ea://")
        || lower.starts_with("origin2://")
        || lower.starts_with("https://");
    if !allowed {
        return Err(LauncherError::Launch(format!(
            "Desteklenmeyen protokol reddedildi: {trimmed}"
        )));
    }

    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let op: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = OsStr::new(trimmed).encode_wide().chain(Some(0)).collect();
        let code = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        } as usize;
        if code <= 32 {
            return Err(LauncherError::Launch(format!(
                "Protokol açılamadı (ShellExecuteW kodu: {code}): {trimmed}"
            )));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err(LauncherError::Launch(
            "Protokol başlatma yalnızca Windows üzerinde desteklenir.".into(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn detects_all_three_providers_from_epic_catalog_attributes() {
        let ubi = json!({
            "customAttributes": {
                "ThirdPartyManagedApp": { "type": "STRING", "value": "Ubisoft Connect" }
            }
        });
        let ea_new = json!({
            "customAttributes": {
                "ThirdPartyManagedApp": { "type": "STRING", "value": "The EA App" }
            }
        });
        let ea_old = json!({
            "customAttributes": {
                "ThirdPartyManagedApp": { "type": "STRING", "value": "Origin" }
            }
        });
        let partner = json!({
            "customAttributes": {
                "PartnerLinkType": { "type": "STRING", "value": "ubisoft" }
            }
        });
        let rgl = json!({
            "customAttributes": {
                "ThirdPartyManagedApp": { "type": "STRING", "value": "Rockstar Games Launcher" }
            }
        });
        let normal = json!({
            "customAttributes": {
                "FolderName": { "type": "STRING", "value": "Fortnite" }
            }
        });

        assert_eq!(detect_provider_from_catalog(&ubi).as_deref(), Some("ubisoft"));
        assert_eq!(detect_provider_from_catalog(&ea_new).as_deref(), Some("ea"));
        assert_eq!(detect_provider_from_catalog(&ea_old).as_deref(), Some("ea"));
        assert_eq!(detect_provider_from_catalog(&partner).as_deref(), Some("ubisoft"));
        assert_eq!(detect_provider_from_catalog(&rgl).as_deref(), Some("rockstar"));
        assert_eq!(detect_provider_from_catalog(&normal), None);
    }

    #[test]
    fn builds_strictly_validated_ubisoft_and_ea_protocol_uris() {
        assert_eq!(
            build_ubisoft_launch_uri("5059").as_deref(),
            Some("uplay://launch/5059/0")
        );
        assert_eq!(build_ubisoft_launch_uri("5059&cmd=evil"), None);
        assert_eq!(build_ubisoft_launch_uri("abc"), None);

        assert_eq!(
            build_ea_launch_uri("Origin.OFR.50.0003888").as_deref(),
            Some("link2ea://launchgame/Origin.OFR.50.0003888?platform=epic")
        );
        assert_eq!(
            build_ea_origin_uri("Origin.OFR.50.0003888").as_deref(),
            Some("origin2://game/launch?offerIds=Origin.OFR.50.0003888&autoDownload=1")
        );
        assert_eq!(build_ea_launch_uri("bad id?x=1"), None);
    }

    #[test]
    fn extracts_ea_content_id_from_installerdata_xml() {
        let xml = r#"
            <DiPManifest version="4.0">
                <contentIDs>
                    <contentID>Origin.OFR.50.0003888</contentID>
                </contentIDs>
            </DiPManifest>
        "#;
        assert_eq!(
            parse_ea_content_id_from_xml(xml).as_deref(),
            Some("Origin.OFR.50.0003888")
        );
        assert_eq!(parse_ea_content_id_from_xml("<empty/>"), None);
    }

    #[test]
    fn rejects_non_whitelisted_protocol_uri() {
        assert!(open_protocol_uri("cmd://calc.exe").is_err());
        assert!(open_protocol_uri("file:///C:/Windows/System32/cmd.exe").is_err());
    }

    #[test]
    fn matches_ubisoft_folder_names_conservatively() {
        assert!(path_matches_title(
            Path::new(r"C:\Games\Tom Clancy's Rainbow Six Siege"),
            "Rainbow Six Siege",
            "r6s"
        ));
        assert!(path_matches_title(
            Path::new(r"C:\Games\AssassinsCreedValhalla"),
            "Assassin's Creed Valhalla",
            "acv"
        ));
        assert!(!path_matches_title(
            Path::new(r"C:\Games\Far Cry 6"),
            "Assassin's Creed Odyssey",
            "aco"
        ));
    }

    #[test]
    fn builds_authenticated_ea_uri_and_parses_external_auths() {
        let uri = build_ea_launch_uri_with_auth(
            "Origin.OFR.50.0003888",
            Some("abc123DEF456"),
            Some("ea_app_test"),
        );
        assert_eq!(
            uri.as_deref(),
            Some("link2ea://launchgame/Origin.OFR.50.0003888?platform=epic&authCode=abc123DEF456&epicAppId=ea_app_test")
        );
        // Unsafe authCode with shell/query metacharacters must be stripped cleanly
        let clean = build_ea_launch_uri_with_auth(
            "Origin.OFR.50.0003888",
            Some("bad&redirect=evil"),
            None,
        );
        assert_eq!(
            clean.as_deref(),
            Some("link2ea://launchgame/Origin.OFR.50.0003888?platform=epic")
        );

        let sample = json!([
            { "type": "ubisoft", "externalDisplayName": "WithsayUbi" },
            { "type": "origin", "externalDisplayName": "WithsayEA" }
        ]);
        let links = parse_external_auths_json(&sample);
        assert_eq!(links.len(), 3);
        assert!(links[0].linked);
        assert_eq!(links[0].external_display_name.as_deref(), Some("WithsayUbi"));
        assert!(links[1].linked);
        assert_eq!(links[1].external_display_name.as_deref(), Some("WithsayEA"));
        assert!(!links[2].linked);
    }

    #[test]
    fn extracts_uplay_id_and_prefers_largest_bundled_installer() {
        assert_eq!(
            extract_uplay_id_from_launch_cmd("-UplayId=274 -epiclocale=tr").as_deref(),
            Some("274")
        );
        assert_eq!(
            extract_uplay_id_from_launch_cmd("-uplayid=5059").as_deref(),
            Some("5059")
        );
        assert_eq!(extract_uplay_id_from_launch_cmd("-epicportal"), None);

        let tmp = std::env::temp_dir().join(format!("nexus_bundled_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let old_dir = tmp.join("support").join("GameLauncher");
        let new_dir = tmp.join("Uplay");
        fs::create_dir_all(&old_dir).unwrap();
        fs::create_dir_all(&new_dir).unwrap();
        let old_exe = old_dir.join("UplayInstaller.exe");
        let new_exe = new_dir.join("UplayInstaller.exe");
        fs::write(&old_exe, vec![0u8; 2048]).unwrap();
        fs::write(&new_exe, vec![0u8; 8192]).unwrap();

        let picked = find_bundled_companion_installer("ubisoft", &tmp).expect("should pick installer");
        assert_eq!(picked, new_exe);
        let _ = fs::remove_dir_all(&tmp);
    }
}
