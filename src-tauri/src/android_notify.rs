//! Lightweight file-IPC bridge between Rust and the native Android `NexusBgService`
//! ForegroundService (zero JNI coupling, zero extra crates, works while screen is locked).

use std::path::PathBuf;

#[cfg(target_os = "android")]
mod imp {
    use super::*;
    use parking_lot::Mutex;
    use serde_json::json;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::sync::OnceLock;
    use tauri::{Emitter, Manager};

    static IPC_DIR: OnceLock<PathBuf> = OnceLock::new();
    static WRITE_LOCK: Mutex<()> = Mutex::new(());
    static LAST_DROP_KEY: Mutex<String> = Mutex::new(String::new());

    fn ensure_dir() -> Option<PathBuf> {
        let dir = IPC_DIR.get()?.clone();
        let _ = fs::create_dir_all(&dir);
        Some(dir)
    }

    fn append_event(val: serde_json::Value) {
        let Some(dir) = ensure_dir() else {
            return;
        };
        let path = dir.join("events.jsonl");
        let _guard = WRITE_LOCK.lock();
        // Rotate gently if events.jsonl exceeds 256 KB so disk never grows
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() > 256 * 1024 {
                let _ = fs::write(&path, "");
            }
        }
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{}", val);
        }
    }

    pub fn init_ipc_dir(base_dir: PathBuf) {
        let ipc = base_dir.join("android_ipc");
        let _ = fs::create_dir_all(&ipc);
        let _ = fs::write(ipc.join("events.jsonl"), "");
        let _ = fs::write(ipc.join("ipc_ready"), "1");
        let _ = IPC_DIR.set(ipc);
    }

    pub fn push_drop_progress(
        active: bool,
        title: &str,
        body: &str,
        percent: u8,
        indeterminate: bool,
    ) {
        let key = format!("{active}|{title}|{body}|{percent}|{indeterminate}");
        {
            let mut last = LAST_DROP_KEY.lock();
            if *last == key {
                return;
            }
            *last = key;
        }
        append_event(json!({
            "type": "drop_progress",
            "active": active,
            "title": title,
            "body": body,
            "percent": percent,
            "indeterminate": indeterminate,
        }));
    }

    pub fn push_dm_notification(
        account_id: &str,
        conv_id: &str,
        to_account_id: &str,
        sender_name: &str,
        text: &str,
        avatar_url: Option<&str>,
        self_name: &str,
        self_avatar_url: Option<&str>,
    ) {
        append_event(json!({
            "type": "dm",
            "account_id": account_id,
            "conversation_id": conv_id,
            "to_account_id": to_account_id,
            "sender_name": sender_name,
            "text": text,
            "avatar_url": avatar_url.unwrap_or(""),
            "self_name": self_name,
            "self_avatar_url": self_avatar_url.unwrap_or(""),
        }));
    }

    pub fn push_alert(title: &str, body: &str, tab: &str, image_url: Option<&str>) {
        append_event(json!({
            "type": "alert",
            "title": title,
            "body": body,
            "tab": tab,
            "image_url": image_url.unwrap_or(""),
        }));
    }

    pub fn request_open_battery_settings() {
        append_event(json!({
            "type": "open_battery",
        }));
    }

    /// Background task polling `replies.jsonl` written by `SocialReplyReceiver` / `NexusBgService`.
    pub fn spawn_reply_listener(app: tauri::AppHandle) {
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(450)).await;
                let Some(dir) = ensure_dir() else {
                    continue;
                };
                let path = dir.join("replies.jsonl");
                if !path.is_file() {
                    continue;
                }
                let content = {
                    let _guard = WRITE_LOCK.lock();
                    match fs::read_to_string(&path) {
                        Ok(s) if !s.trim().is_empty() => {
                            let _ = fs::write(&path, "");
                            s
                        }
                        _ => continue,
                    }
                };
                for raw in content.lines() {
                    let line = raw.trim();
                    if line.is_empty() {
                        continue;
                    }
                    let Ok(obj) = serde_json::from_str::<serde_json::Value>(line) else {
                        continue;
                    };
                    match obj.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                        "dm_reply" => {
                            let acc_id = obj
                                .get("account_id")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string());
                            let conv_id = obj
                                .get("conversation_id")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string());
                            let to_id = obj
                                .get("to_account_id")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .map(|s| s.to_string());
                            let text = obj
                                .get("text")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if text.is_empty() {
                                continue;
                            }
                            let h = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let st = h.state::<crate::commands::AppState>();
                                if let Ok((tid, mut acc)) = st.checkout_account(acc_id).await {
                                    if let Ok(sent) = crate::epic::social::send_signed_message(
                                        &st.http,
                                        &st.social_chat,
                                        &mut acc,
                                        conv_id.as_deref(),
                                        to_id.as_deref(),
                                        &text,
                                    )
                                    .await
                                    {
                                        let _ = h.emit("social:new-message", sent.message);
                                    }
                                    st.commit_account(tid, acc).await;
                                }
                            });
                        }
                        "stop_drops" => {
                            let st = app.state::<crate::commands::AppState>();
                            let _ = st.twitch_drops.stop_all_miners().await;
                        }
                        "open_tab" => {
                            if let Some(tab) = obj.get("tab").and_then(|v| v.as_str()) {
                                let _ = app.emit("mobile:open-tab", tab.to_string());
                            }
                        }
                        _ => {}
                    }
                }
            }
        });
    }
}

#[cfg(target_os = "android")]
pub use imp::*;

#[cfg(not(target_os = "android"))]
pub fn init_ipc_dir(_base_dir: PathBuf) {}

#[cfg(not(target_os = "android"))]
pub fn push_drop_progress(
    _active: bool,
    _title: &str,
    _body: &str,
    _percent: u8,
    _indeterminate: bool,
) {
}

#[cfg(not(target_os = "android"))]
pub fn push_dm_notification(
    _account_id: &str,
    _conv_id: &str,
    _to_account_id: &str,
    _sender_name: &str,
    _text: &str,
    _avatar_url: Option<&str>,
    _self_name: &str,
    _self_avatar_url: Option<&str>,
) {
}

#[cfg(not(target_os = "android"))]
pub fn push_alert(_title: &str, _body: &str, _tab: &str, _image_url: Option<&str>) {}

#[cfg(not(target_os = "android"))]
pub fn request_open_battery_settings() {}

#[cfg(not(target_os = "android"))]
pub fn spawn_reply_listener(_app: tauri::AppHandle) {}
