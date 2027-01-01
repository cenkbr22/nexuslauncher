use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::twitch::miner::TwitchDropClaimedEvent;

pub const NEXUS_TOAST_AUMID: &str = "com.nexus.launcher";
const NEXUS_APP_ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");
const MAX_TOAST_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CACHED_TOAST_IMAGES: usize = 40;

static REGISTERED_APP_ICON: OnceLock<Option<PathBuf>> = OnceLock::new();

fn toast_cache_dir(storage_dir: &Path) -> PathBuf {
    storage_dir.join("cache").join("toast_images")
}

/// Ensures Nexus Launcher's AppUserModelID (`com.nexus.launcher`) and app icon are registered in
/// `HKCU\Software\Classes\AppUserModelId\` so Windows 10/11 Toasts display "Nexus Launcher" with
/// our real icon (zero admin permissions needed).
pub fn ensure_windows_toast_registered(storage_dir: &Path) -> Option<PathBuf> {
    REGISTERED_APP_ICON
        .get_or_init(|| {
            let dir = toast_cache_dir(storage_dir);
            let _ = fs::create_dir_all(&dir);
            let icon_path = dir.join("nexus_app_icon.png");
            let needs_write = match fs::metadata(&icon_path) {
                Ok(m) => m.len() != NEXUS_APP_ICON_PNG.len() as u64,
                Err(_) => true,
            };
            if needs_write {
                let _ = fs::write(&icon_path, NEXUS_APP_ICON_PNG);
            }
            let abs_icon = icon_path.canonicalize().unwrap_or(icon_path.clone());
            // Strip Windows verbatim `\\?\` prefix because WinRT Toast XML rejects `\\?\` paths
            let clean_icon = strip_verbatim_prefix(&abs_icon);
            #[cfg(windows)]
            {
                let _ = winrt_toast_reborn::register(
                    NEXUS_TOAST_AUMID,
                    "Nexus Launcher",
                    Some(clean_icon.as_path()),
                );
            }
            Some(clean_icon)
        })
        .clone()
}

fn strip_verbatim_prefix(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

fn detect_supported_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("jpg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("gif");
    }
    None
}

fn prune_toast_image_cache(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        if p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("nexus_app_icon.png"))
        {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        files.push((mtime, p));
    }
    if files.len() <= MAX_CACHED_TOAST_IMAGES {
        return;
    }
    files.sort_by_key(|(t, _)| *t);
    let to_remove = files.len() - MAX_CACHED_TOAST_IMAGES;
    for (_, p) in files.into_iter().take(to_remove) {
        let _ = fs::remove_file(p);
    }
}

/// Downloads a remote drop reward image into a local Windows-Toast-compatible file path.
pub async fn download_toast_image(
    http: &reqwest::Client,
    storage_dir: &Path,
    image_url: &str,
) -> Option<PathBuf> {
    let trimmed = image_url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return None;
    }

    let dir = toast_cache_dir(storage_dir);
    let _ = fs::create_dir_all(&dir);

    let hash = hex::encode(Sha256::digest(trimmed.as_bytes()));
    let stem = &hash[..24];
    for ext in ["png", "jpg", "gif"] {
        let existing = dir.join(format!("drop_{stem}.{ext}"));
        if existing.is_file() {
            return Some(strip_verbatim_prefix(
                &existing.canonicalize().unwrap_or(existing),
            ));
        }
    }

    let resp = http
        .get(trimmed)
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > MAX_TOAST_IMAGE_BYTES {
        return None;
    }

    let ext = detect_supported_image_ext(&bytes)?;
    let target = dir.join(format!("drop_{stem}.{ext}"));
    if fs::write(&target, &bytes).is_ok() {
        prune_toast_image_cache(&dir);
        return Some(strip_verbatim_prefix(
            &target.canonicalize().unwrap_or(target),
        ));
    }
    None
}

/// Formats the detail line shown underneath the item title in the Windows Toast.
pub fn format_drop_toast_details(ev: &TwitchDropClaimedEvent) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !ev.game_name.trim().is_empty() {
        parts.push(ev.game_name.trim().to_string());
    }
    let account_label = if !ev.display_name.trim().is_empty() {
        ev.display_name.trim().to_string()
    } else if !ev.login.trim().is_empty() {
        format!("@{}", ev.login.trim())
    } else {
        String::new()
    };
    if !account_label.is_empty() {
        parts.push(account_label);
    }
    if let Some(ref ch) = ev.channel {
        let clean_ch = ch.trim();
        if !clean_ch.is_empty() {
            parts.push(format!("twitch.tv/{clean_ch}"));
        }
    }
    let mut line = parts.join(" • ");
    if ev.required_minutes > 0 {
        if !line.is_empty() {
            line.push_str(&format!(" ({} dk)", ev.required_minutes));
        } else {
            line = format!("{} dk", ev.required_minutes);
        }
    }
    if line.is_empty() {
        ev.status_text.clone()
    } else {
        line
    }
}

/// Sends a native Windows 10/11 Toast notification featuring the claimed item's image,
/// `"Drop Alındı"` headline, item name, and full game/account/channel details.
pub async fn show_twitch_drop_windows_notification(
    http: &reqwest::Client,
    storage_dir: &Path,
    ev: &TwitchDropClaimedEvent,
) -> std::result::Result<(), String> {
    let fallback_icon = ensure_windows_toast_registered(storage_dir);
    let item_img = if let Some(ref url) = ev.benefit_image {
        download_toast_image(http, storage_dir, url).await
    } else {
        None
    };

    let image_path = item_img.or(fallback_icon);
    let item_name = if !ev.benefit_name.trim().is_empty() {
        ev.benefit_name.trim().to_string()
    } else if !ev.drop_name.trim().is_empty() {
        ev.drop_name.trim().to_string()
    } else {
        "Twitch Drop Ödülü".to_string()
    };
    let details = format_drop_toast_details(ev);

    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || show_windows_toast_blocking(image_path, item_name, details))
            .await
            .map_err(|e| format!("Bildirim görevi hatası: {e}"))?
    }

    #[cfg(not(windows))]
    {
        let _ = (image_path, item_name, details);
        Ok(())
    }
}

#[cfg(windows)]
fn show_windows_toast_blocking(
    image_path: Option<PathBuf>,
    item_name: String,
    details: String,
) -> std::result::Result<(), String> {
    use winrt_toast_reborn::content::audio::Sound;
    use winrt_toast_reborn::content::image::ImagePlacement;
    use winrt_toast_reborn::{Audio, Image, Toast, ToastDuration, ToastManager};

    let build_toast = || {
        let mut toast = Toast::new();
        toast
            .text1("Drop Alındı")
            .text2(&item_name)
            .text3(&details)
            .duration(ToastDuration::Short)
            .audio(Audio::new(Sound::Default));

        if let Some(ref p) = image_path {
            if let Ok(img) = Image::new_local(p) {
                toast.image(1, img.with_placement(ImagePlacement::AppLogoOverride));
            }
        }
        toast
    };

    let primary = ToastManager::new(NEXUS_TOAST_AUMID);
    let toast = build_toast();
    if primary.show(&toast).is_ok() {
        return Ok(());
    }

    // Fallback to standard Windows PowerShell AUMID if custom AUMID is blocked by policy
    let fallback = ToastManager::new(ToastManager::POWERSHELL_AUM_ID);
    let toast_fb = build_toast();
    fallback
        .show(&toast_fb)
        .map_err(|e| format!("Windows bildirimi gösterilemedi: {e}"))
}

// ── Windows Taskbar Flash (Win32 FlashWindowEx) & Social DM Toast ────────────

/// Starts or stops continuous Windows taskbar flashing on the window's owning Win32 GUI
/// main thread until explicitly cleared.
#[cfg(windows)]
pub fn set_taskbar_flash(app: &AppHandle, active: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FlashWindowEx, FLASHWINFO, FLASHW_ALL, FLASHW_STOP, FLASHW_TIMER,
    };

    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(win) = h.get_webview_window("main") else {
            return;
        };
        if active {
            if !win.is_visible().unwrap_or(false) {
                return;
            }
            if let Ok(raw_hwnd) = win.hwnd() {
                let mut info = FLASHWINFO {
                    cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                    hwnd: raw_hwnd.0 as _,
                    dwFlags: FLASHW_ALL | FLASHW_TIMER,
                    uCount: u32::MAX,
                    dwTimeout: 0,
                };
                unsafe {
                    FlashWindowEx(&mut info);
                }
            }
        } else {
            let _ = win.request_user_attention(None);
            if let Ok(raw_hwnd) = win.hwnd() {
                let mut info = FLASHWINFO {
                    cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                    hwnd: raw_hwnd.0 as _,
                    dwFlags: FLASHW_STOP,
                    uCount: 0,
                    dwTimeout: 0,
                };
                unsafe {
                    FlashWindowEx(&mut info);
                }
            }
        }
    });
}

#[cfg(not(windows))]
pub fn set_taskbar_flash(_app: &AppHandle, _active: bool) {}

pub fn dm_toast_tag(conv_id: &str) -> String {
    let hash = hex::encode(Sha256::digest(conv_id.as_bytes()));
    format!("dm_{}", &hash[..12])
}

/// Removes any active Windows Action Center DM toast for the given conversation.
#[cfg(windows)]
pub fn dismiss_dm_toast(conv_id: &str) {
    let tag = dm_toast_tag(conv_id);
    std::thread::spawn(move || {
        let mgr = winrt_toast_reborn::ToastManager::new(NEXUS_TOAST_AUMID);
        let _ = mgr.remove_grouped_tag("social_dm", &tag);
    });
}

#[cfg(not(windows))]
pub fn dismiss_dm_toast(_conv_id: &str) {}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SocialOpenChatEvent {
    pub conversation_id: String,
    pub peer_id: String,
    pub sender_name: String,
    pub avatar_url: Option<String>,
}

/// Shows a native Windows 10/11 DM Toast notification with the friend's circular Fortnite avatar,
/// inline quick-reply input, and click-to-open-chat activation.
pub async fn show_dm_windows_notification(
    app: AppHandle,
    http: &reqwest::Client,
    storage_dir: &Path,
    account_id: String,
    conv_id: String,
    peer_id: String,
    sender_name: String,
    message_text: String,
    avatar_url: Option<String>,
) -> std::result::Result<(), String> {
    let fallback_icon = ensure_windows_toast_registered(storage_dir);
    let avatar_img = if let Some(ref url) = avatar_url {
        download_toast_image(http, storage_dir, url).await
    } else {
        None
    };
    let image_path = avatar_img.or(fallback_icon);

    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(move || {
            show_dm_toast_blocking(
                app,
                image_path,
                account_id,
                conv_id,
                peer_id,
                sender_name,
                message_text,
                avatar_url,
            )
        })
        .await
        .map_err(|e| format!("DM bildirim görevi hatası: {e}"))?
    }

    #[cfg(not(windows))]
    {
        let _ = (
            app,
            image_path,
            account_id,
            conv_id,
            peer_id,
            sender_name,
            message_text,
            avatar_url,
        );
        Ok(())
    }
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn show_dm_toast_blocking(
    app: AppHandle,
    image_path: Option<PathBuf>,
    account_id: String,
    conv_id: String,
    peer_id: String,
    sender_name: String,
    message_text: String,
    avatar_url: Option<String>,
) -> std::result::Result<(), String> {
    use winrt_toast_reborn::content::action::Action;
    use winrt_toast_reborn::content::audio::Sound;
    use winrt_toast_reborn::content::image::{ImageHintCrop, ImagePlacement};
    use winrt_toast_reborn::content::input::{Input, InputType};
    use winrt_toast_reborn::{Audio, Image, Toast, ToastDuration, ToastManager};

    let tag = dm_toast_tag(&conv_id);
    let preview: String = message_text.chars().take(240).collect();

    let build_toast = || {
        let mut toast = Toast::new();
        toast
            .text1(&sender_name)
            .text2(&preview)
            .tag(&tag)
            .group("social_dm")
            .launch("open")
            .duration(ToastDuration::Short)
            .audio(Audio::new(Sound::IM))
            .input(Input::new("reply", InputType::Text).with_placeholder("Hızlı yanıt yaz..."))
            .action(Action::new("Yanıtla", "reply", "reply").with_input_id("reply"));

        if let Some(ref p) = image_path {
            if let Ok(img) = Image::new_local(p) {
                toast.image(
                    1,
                    img.with_placement(ImagePlacement::AppLogoOverride)
                        .with_hint_crop(ImageHintCrop::Circle),
                );
            }
        }
        toast
    };

    let make_manager = |aum_id: &str| {
        let app_act = app.clone();
        let acc_act = account_id.clone();
        let conv_act = conv_id.clone();
        let peer_act = peer_id.clone();
        let name_act = sender_name.clone();
        let av_act = avatar_url.clone();

        ToastManager::new(aum_id).on_activated(Some("reply"), move |action_opt| {
            if let Some(act) = action_opt {
                if act.arg == "reply" {
                    if let Some(reply_text) = act
                        .values
                        .get("reply")
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                    {
                        let h = app_act.clone();
                        let a = acc_act.clone();
                        let c = conv_act.clone();
                        let p = peer_act.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = h.state::<crate::commands::AppState>();
                            if let Ok((tid, mut acc)) = st.checkout_account(Some(a)).await {
                                if let Ok(sent) = crate::epic::social::send_signed_message(
                                    &st.http,
                                    &st.social_chat,
                                    &mut acc,
                                    Some(&c),
                                    Some(&p),
                                    &reply_text,
                                )
                                .await
                                {
                                    let _ = crate::epic::social::mark_conversation_read(
                                        &st.http,
                                        &st.social_chat,
                                        &mut acc,
                                        &sent.conversation_id,
                                        &sent.message.msg_id,
                                    )
                                    .await;
                                    let _ = h.emit("social:new-message", sent.message);
                                }
                                st.commit_account(tid, acc).await;
                            }
                            if st.social_chat.mark_dm_read(&c) {
                                set_taskbar_flash(&h, false);
                            }
                        });
                        return;
                    }
                }
            }

            // Clicking the toast opens Nexus Launcher and jumps straight into the friend's chat
            let h_open = app_act.clone();
            let ev = SocialOpenChatEvent {
                conversation_id: conv_act.clone(),
                peer_id: peer_act.clone(),
                sender_name: name_act.clone(),
                avatar_url: av_act.clone(),
            };
            let _ = app_act.run_on_main_thread(move || {
                crate::reveal_main_window(&h_open);
                let _ = h_open.emit("social:open-chat", ev);
            });
        })
    };

    let primary = make_manager(NEXUS_TOAST_AUMID);
    let toast = build_toast();
    if primary.show(&toast).is_ok() {
        return Ok(());
    }

    let fallback = make_manager(ToastManager::POWERSHELL_AUM_ID);
    let toast_fb = build_toast();
    fallback
        .show(&toast_fb)
        .map_err(|e| format!("Windows DM bildirimi gösterilemedi: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_drop_toast_details_cleanly() {
        let ev = TwitchDropClaimedEvent {
            user_id: "1".into(),
            login: "withsay".into(),
            display_name: "Withsay".into(),
            game_name: "Delta Force".into(),
            drop_name: "Armament Voucher".into(),
            benefit_name: "Armament Voucher".into(),
            benefit_image: None,
            channel: Some("nekomitumia".into()),
            required_minutes: 15,
            status_text: "Alındı".into(),
        };
        assert_eq!(
            format_drop_toast_details(&ev),
            "Delta Force • Withsay • twitch.tv/nekomitumia (15 dk)"
        );
    }

    #[test]
    fn detects_supported_toast_image_magic_bytes() {
        assert_eq!(
            detect_supported_image_ext(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00]),
            Some("png")
        );
        assert_eq!(detect_supported_image_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(detect_supported_image_ext(b"GIF89a..."), Some("gif"));
        assert_eq!(detect_supported_image_ext(b"RIFF....WEBP"), None);
    }
}
