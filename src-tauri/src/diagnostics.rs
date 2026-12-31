use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

use chrono::Local;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

const MAX_LOG_ENTRIES: usize = 400;
const MAX_LOG_FILE_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsoleLogEntry {
    pub id: u64,
    pub timestamp: String,
    pub level: String,    // "info" | "warn" | "error" | "success"
    pub category: String, // "launch" | "crash" | "install_api" | "download" | "auth" | "system"
    pub message: String,
    pub details: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FortniteCrashDiagnosis {
    pub crash_dir_name: String,
    pub timestamp: String,
    pub build_version: Option<String>,
    pub error_message: String,
    pub summary_tr: String,
    pub redacted_command_line: Option<String>,
    pub key_log_lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryStats {
    pub rust_working_set_bytes: u64,
    pub shop_ram_cache_bytes: u64,
    pub shop_ram_cache_count: usize,
    pub image_data_url_count: usize,
    pub manifest_cache_count: usize,
    pub library_cache_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryCleanupResult {
    pub before: MemoryStats,
    pub after: MemoryStats,
    pub freed_bytes: u64,
}

pub struct DiagnosticConsole {
    entries: Mutex<VecDeque<ConsoleLogEntry>>,
    next_id: AtomicU64,
    log_file: PathBuf,
    app_handle: Mutex<Option<AppHandle>>,
}

impl DiagnosticConsole {
    pub fn new(base_dir: &Path) -> Self {
        let log_file = base_dir.join("launcher.log");
        Self {
            entries: Mutex::new(VecDeque::with_capacity(MAX_LOG_ENTRIES)),
            next_id: AtomicU64::new(1),
            log_file,
            app_handle: Mutex::new(None),
        }
    }

    pub fn attach_app_handle(&self, handle: AppHandle) {
        *self.app_handle.lock() = Some(handle);
    }

    pub fn push(
        &self,
        level: &str,
        category: &str,
        message: impl Into<String>,
        details: Option<String>,
    ) -> ConsoleLogEntry {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let timestamp = Local::now().format("%H:%M:%S").to_string();
        let clean_msg = redact_secrets(&message.into());
        let clean_details = details
            .map(|d| redact_secrets(&d))
            .filter(|s| !s.trim().is_empty());

        let entry = ConsoleLogEntry {
            id,
            timestamp,
            level: level.to_ascii_lowercase(),
            category: category.to_ascii_lowercase(),
            message: clean_msg,
            details: clean_details,
        };

        {
            let mut guard = self.entries.lock();
            if guard.len() >= MAX_LOG_ENTRIES {
                guard.pop_front();
            }
            guard.push_back(entry.clone());
        }

        self.append_to_file(&entry);

        if let Some(ref app) = *self.app_handle.lock() {
            let _ = app.emit("console-log", &entry);
        }

        entry
    }

    pub fn info(&self, category: &str, message: impl Into<String>, details: Option<String>) {
        self.push("info", category, message, details);
    }

    pub fn success(&self, category: &str, message: impl Into<String>, details: Option<String>) {
        self.push("success", category, message, details);
    }

    pub fn warn(&self, category: &str, message: impl Into<String>, details: Option<String>) {
        self.push("warn", category, message, details);
    }

    pub fn error(&self, category: &str, message: impl Into<String>, details: Option<String>) {
        self.push("error", category, message, details);
    }

    pub fn list(&self) -> Vec<ConsoleLogEntry> {
        self.entries.lock().iter().cloned().collect()
    }

    pub fn clear(&self) {
        self.entries.lock().clear();
        let _ = fs::write(&self.log_file, b"");
    }

    pub fn log_file_path(&self) -> &Path {
        &self.log_file
    }

    fn append_to_file(&self, entry: &ConsoleLogEntry) {
        if let Ok(meta) = fs::metadata(&self.log_file) {
            if meta.len() > MAX_LOG_FILE_BYTES {
                let _ = fs::write(&self.log_file, b"");
            }
        }
        if let Some(parent) = self.log_file.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_file)
        {
            let _ = writeln!(
                f,
                "[{}] [{}] [{}] {}",
                entry.timestamp,
                entry.level.to_uppercase(),
                entry.category,
                entry.message
            );
            if let Some(ref d) = entry.details {
                for line in d.lines() {
                    let _ = writeln!(f, "    {line}");
                }
            }
        }
    }
}

/// Masks sensitive tokens (exchange codes, bearer tokens, device secrets, caldera JWTs)
/// so logs can be safely copied and shared in Discord without leaking account credentials.
pub fn redact_secrets(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;

    const KEYS: [&str; 7] = [
        "-AUTH_PASSWORD=",
        "-auth_password=",
        "exchangeCode=",
        "exchangecode=",
        "-caldera=",
        "Bearer ",
        "secret=",
    ];

    while !rest.is_empty() {
        let mut earliest: Option<(usize, &str)> = None;
        for key in KEYS {
            if let Some(pos) = rest.find(key) {
                match earliest {
                    None => earliest = Some((pos, key)),
                    Some((best_pos, _)) if pos < best_pos => earliest = Some((pos, key)),
                    _ => {}
                }
            }
        }
        let Some((pos, key)) = earliest else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..pos]);
        out.push_str(key);
        let after = &rest[pos + key.len()..];
        let val_end = after
            .find(|c: char| c.is_whitespace() || matches!(c, '&' | '"' | '\'' | ',' | '}' | ')'))
            .unwrap_or(after.len());
        out.push_str("***");
        rest = &after[val_end..];
    }

    out
}

/// Trims unused heap pages from the Windows process Working Set so RAM usage drops immediately
/// after temporary large allocations (such as parsing a 10.9 MB Fortnite manifest) or when
/// minimizing to the System Tray.
pub fn trim_process_working_set() {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut core::ffi::c_void;
            fn SetProcessWorkingSetSize(
                h_process: *mut core::ffi::c_void,
                dw_minimum_working_set_size: usize,
                dw_maximum_working_set_size: usize,
            ) -> i32;
        }
        unsafe {
            let proc_handle = GetCurrentProcess();
            let _ = SetProcessWorkingSetSize(proc_handle, usize::MAX, usize::MAX);
        }
    }
}

/// Returns the current Rust process Working Set size in bytes on Windows.
pub fn get_rust_working_set_bytes() -> u64 {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct ProcessMemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }

        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut core::ffi::c_void;
            fn K32GetProcessMemoryInfo(
                process: *mut core::ffi::c_void,
                ppsmem_counters: *mut ProcessMemoryCounters,
                cb: u32,
            ) -> i32;
        }

        let mut pmc = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            page_fault_count: 0,
            peak_working_set_size: 0,
            working_set_size: 0,
            quota_peak_paged_pool_usage: 0,
            quota_paged_pool_usage: 0,
            quota_peak_non_paged_pool_usage: 0,
            quota_non_paged_pool_usage: 0,
            pagefile_usage: 0,
            peak_pagefile_usage: 0,
        };
        let ok = unsafe {
            K32GetProcessMemoryInfo(GetCurrentProcess(), &mut pmc, pmc.cb)
        };
        if ok != 0 {
            return pmc.working_set_size as u64;
        }
        0
    }
    #[cfg(not(windows))]
    {
        0
    }
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    let val = xml[start..end].trim();
    if val.is_empty() {
        None
    } else {
        Some(
            val.replace("&amp;", "&")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\""),
        )
    }
}

/// Diagnoses a Fortnite crash folder (`CrashContext.runtime-xml` + `FortniteGame.log`) into
/// a clear Turkish summary + redacted diagnostic lines.
pub fn parse_fortnite_crash_dir(crash_dir: &Path) -> Option<FortniteCrashDiagnosis> {
    let xml_path = crash_dir.join("CrashContext.runtime-xml");
    let xml = fs::read_to_string(&xml_path).ok()?;

    let error_message = extract_xml_tag(&xml, "ErrorMessage")
        .unwrap_or_else(|| "Bilinmeyen Fortnite çökme hatası".into());
    let build_version = extract_xml_tag(&xml, "BuildVersion");
    let redacted_command_line = extract_xml_tag(&xml, "CommandLine").map(|c| redact_secrets(&c));

    let mut priority_lines: Vec<String> = Vec::new();
    let mut secondary_lines: Vec<String> = Vec::new();
    let mut mounted_pak_count = 0usize;
    let log_path = crash_dir.join("FortniteGame.log");
    if let Ok(raw_log) = fs::read_to_string(&log_path) {
        for line in raw_log.lines() {
            let l = line.trim();
            if l.contains("Mounted Pak file") {
                mounted_pak_count += 1;
            }
            let is_priority = l.contains("Failed to find manifest file")
                || l.contains("Attempted to create a package with a short package name")
                || l.contains("InstallBundleSourceLauncher: Error:")
                || l.contains("InstallBundleSourceLauncher: Warning:")
                || l.contains("InstallBundleSourceLauncher: Initialization Failed")
                || l.contains("InstallBundleSourceLauncher: Discovered base install")
                || l.contains("Running from EGLv2")
                || l.contains("EOSH")
                || l.contains("LogHttp: Warning:")
                || l.contains("LogOnline: Error:")
                || l.contains("Fatal error")
                || l.contains("LogD3D12RHI: Error:")
                || l.contains("GPU Crashed")
                || l.contains("EasyAntiCheat")
                || l.contains("LogOnlineIdentity: Error:")
                || l.contains("LogWindows: Error:");
            if is_priority {
                let clean = redact_secrets(l);
                if !priority_lines.contains(&clean) && priority_lines.len() < 10 {
                    priority_lines.push(clean);
                }
            } else if l.contains("CDO Constructor") || l.contains("LogOnlineIdentity: Warning:") {
                let clean = redact_secrets(l);
                if !secondary_lines.contains(&clean) && secondary_lines.len() < 5 {
                    secondary_lines.push(clean);
                }
            }
        }
    }
    let mut key_log_lines: Vec<String> = Vec::new();
    if mounted_pak_count > 0 || !secondary_lines.is_empty() {
        key_log_lines.push(format!("Bağlanan .pak sayısı: {mounted_pak_count}"));
    }
    key_log_lines.extend(priority_lines);
    for l in secondary_lines {
        if key_log_lines.len() >= 15 {
            break;
        }
        key_log_lines.push(l);
    }

    let joined_lower = format!("{error_message}\n{}", key_log_lines.join("\n")).to_ascii_lowercase();
    let summary_tr = if joined_lower.contains("failed to find manifest file") {
        "Fortnite manifest dosyası bulunamadı veya yanlış eklenti manifesti okundu (pak dosyaları bağlanamadı). Dosyaları doğrulayın veya v1.0.2+ ile tekrar deneyin.".to_string()
    } else if joined_lower.contains("short package name")
        || joined_lower.contains("0x000000000000002c")
    {
        "Fortnite IoStore/pak şifre çözme veya paket bağlama hatası (-obfuscationid veya manifest/tag uyumsuzluğu).".to_string()
    } else if joined_lower.contains("d3d12")
        || joined_lower.contains("gpu crashed")
        || joined_lower.contains("dxgi_error_device")
    {
        "Ekran kartı / DirectX 12 sürücü çökmesi tespit edildi. GPU sürücüsünü güncelleyin veya başlatma argümanına -d3d11 ekleyin.".to_string()
    } else if joined_lower.contains("easyanticheat") || joined_lower.contains("anticheat") {
        "Easy Anti-Cheat başlatma veya doğrulama hatası tespit edildi.".to_string()
    } else if joined_lower.contains("out of video memory") || joined_lower.contains("out of memory") {
        "Bellek (RAM/VRAM) yetersizliği nedeniyle Fortnite çöktü.".to_string()
    } else {
        format!("Fortnite çöktü: {error_message}")
    };

    let mtime = fs::metadata(&xml_path)
        .and_then(|m| m.modified())
        .unwrap_or_else(|_| SystemTime::now());
    let dt: chrono::DateTime<Local> = mtime.into();

    Some(FortniteCrashDiagnosis {
        crash_dir_name: crash_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("UECC")
            .to_string(),
        timestamp: dt.format("%Y-%m-%d %H:%M:%S").to_string(),
        build_version,
        error_message: redact_secrets(&error_message),
        summary_tr,
        redacted_command_line,
        key_log_lines,
    })
}

/// Scans `%LOCALAPPDATA%\FortniteGame\Saved\Crashes` for the newest Fortnite crash report.
/// When `since` is provided, only returns crashes modified at or after `since - 5s`.
pub fn inspect_latest_fortnite_crash(since: Option<SystemTime>) -> Option<FortniteCrashDiagnosis> {
    let crashes_dir = dirs::data_local_dir()?
        .join("FortniteGame")
        .join("Saved")
        .join("Crashes");
    if !crashes_dir.is_dir() {
        return None;
    }

    let cutoff = since.map(|s| s.checked_sub(Duration::from_secs(5)).unwrap_or(s));

    let mut dirs_found: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in fs::read_dir(&crashes_dir).ok()?.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let xml = p.join("CrashContext.runtime-xml");
        if !xml.is_file() {
            continue;
        }
        let mtime = fs::metadata(&xml)
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        if let Some(min_t) = cutoff {
            if mtime < min_t {
                continue;
            }
        }
        dirs_found.push((mtime, p));
    }

    dirs_found.sort_by(|a, b| b.0.cmp(&a.0));
    let (_, newest) = dirs_found.into_iter().next()?;
    parse_fortnite_crash_dir(&newest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_secrets_masks_auth_passwords_and_tokens() {
        let raw = r#"FortniteLauncher.exe -AUTH_LOGIN=unused -AUTH_PASSWORD=10724961ed7841f795e91971218937a1 -AUTH_TYPE=exchangecode -caldera=eyJhbGciOiJFUzI1NiJ9.abc.def -obfuscationid=euet46UsYvBN9pQPOkeAyZqkRp5sog"#;
        let clean = redact_secrets(raw);
        assert!(clean.contains("-AUTH_PASSWORD=***"));
        assert!(!clean.contains("10724961ed7841f795e91971218937a1"));
        assert!(clean.contains("-caldera=***"));
        assert!(!clean.contains("eyJhbGci"));
        assert!(clean.contains("-obfuscationid=euet46UsYvBN9pQPOkeAyZqkRp5sog"));
    }

    #[test]
    fn parse_fortnite_crash_dir_diagnoses_manifest_and_obfuscation_errors() {
        let tmp = std::env::temp_dir().join(format!(
            "nexus_crash_parse_{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&tmp).unwrap();
        fs::write(
            tmp.join("CrashContext.runtime-xml"),
            r#"<FGenericCrashContext>
  <RuntimeProperties>
    <ErrorMessage>Unhandled Exception: EXCEPTION_ACCESS_VIOLATION reading address 0x000000000000002c</ErrorMessage>
    <BuildVersion>++Fortnite+Release-44.10-CL-61568780</BuildVersion>
    <CommandLine>-AUTH_LOGIN=unused -AUTH_PASSWORD=deadbeef12345678 -AUTH_TYPE=exchangecode -epicapp=Fortnite</CommandLine>
  </RuntimeProperties>
</FGenericCrashContext>"#,
        )
        .unwrap();
        fs::write(
            tmp.join("FortniteGame.log"),
            "[0005.32] LogFortInstallBundleManager: Error: InstallBundleSourceLauncher: Failed to find manifest file 'C:\\Fortnite\\.egstore\\ABC.manifest', file does not exist\n",
        )
        .unwrap();

        let diag = parse_fortnite_crash_dir(&tmp).expect("must parse crash dir");
        assert!(diag.summary_tr.contains("manifest"));
        assert!(diag
            .redacted_command_line
            .as_deref()
            .unwrap()
            .contains("-AUTH_PASSWORD=***"));
        assert!(!diag
            .redacted_command_line
            .as_deref()
            .unwrap()
            .contains("deadbeef12345678"));
        assert_eq!(diag.key_log_lines.len(), 1);

        let _ = fs::remove_dir_all(&tmp);
    }
}
