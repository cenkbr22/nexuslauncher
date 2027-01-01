pub mod android_notify;
pub mod commands;
pub mod diagnostics;
pub mod discord_rpc;
pub mod epic;
pub mod error;
pub mod remote_control;
pub mod storage;
pub mod twitch;
pub mod updater;
pub mod viewer3d;
pub mod windows_notify;

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::Manager;
use commands::AppState;

/// Monotonic generation guard + suspended flag preventing WebView2 `TrySuspend` async races
/// or bare Win32 `ShowWindow` reveals from leaving the window blank/black (`IsVisible == false`).
static TRAY_WEBVIEW_GEN: AtomicU64 = AtomicU64::new(0);
static TRAY_WEBVIEW_SUSPENDED: AtomicBool = AtomicBool::new(false);

/// Applies WebView2's official `LOW` memory usage target level on Windows so Chromium
/// aggressively discards idle GPU textures, compositor surfaces, and V8 caches.
#[cfg(windows)]
fn configure_webview_low_memory(win: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    };
    use windows_core::Interface;

    let _ = win.with_webview(|wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                let _ = core19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
        }
    });
}

#[cfg(not(mobile))]
#[cfg(not(windows))]
fn configure_webview_low_memory(_win: &tauri::WebviewWindow) {}

/// Suspends WebView2 when hidden to the Windows System Tray (after clearing transient Rust
/// caches & trimming working set) so background idle RAM drops dramatically (~20-45 MB).
#[cfg(windows)]
fn suspend_webview_for_tray(app: &tauri::AppHandle) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;

    let my_gen = TRAY_WEBVIEW_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    TRAY_WEBVIEW_SUSPENDED.store(true, Ordering::SeqCst);

    let st = app.state::<AppState>();
    st.viewer3d.stop_sidecar();
    st.clear_transient_ram_caches();

    if let Some(win) = app.get_webview_window("main") {
        let app_after = app.clone();
        let _ = win.with_webview(move |wv| unsafe {
            if TRAY_WEBVIEW_GEN.load(Ordering::SeqCst) != my_gen {
                return;
            }
            let controller = wv.controller();
            let _ = controller.SetIsVisible(false);
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                    let handler = TrySuspendCompletedHandler::create(Box::new(move |_hr, _ok| {
                        // If the user reopened the window while `TrySuspend` was in flight,
                        // immediately resume and restore visibility so it can never stick black!
                        if TRAY_WEBVIEW_GEN.load(Ordering::SeqCst) != my_gen {
                            let h = app_after.clone();
                            let _ = app_after.run_on_main_thread(move || {
                                if let Some(w) = h.get_webview_window("main") {
                                    resume_webview_from_tray(&w);
                                }
                            });
                        }
                        Ok(())
                    }));
                    let _ = core3.TrySuspend(&handler);
                }
            }
        });
    }
}

#[cfg(not(mobile))]
#[cfg(not(windows))]
fn suspend_webview_for_tray(app: &tauri::AppHandle) {
    app.state::<AppState>().clear_transient_ram_caches();
}

#[cfg(windows)]
fn resume_webview_from_tray(win: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use windows_core::Interface;

    TRAY_WEBVIEW_GEN.fetch_add(1, Ordering::SeqCst);
    TRAY_WEBVIEW_SUSPENDED.store(false, Ordering::SeqCst);

    let _ = win.with_webview(|wv| unsafe {
        let controller = wv.controller();
        if let Ok(core) = controller.CoreWebView2() {
            if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                let _ = core3.Resume();
            }
        }
        let _ = controller.SetIsVisible(true);
        let _ = controller.NotifyParentWindowPositionChanged();
    });
}

#[cfg(not(mobile))]
#[cfg(not(windows))]
fn resume_webview_from_tray(_win: &tauri::WebviewWindow) {}

/// Spawns a lightweight background thread listening for `Local\NexusLauncherRevealEventV1`
/// signaled whenever the user relaunches the app shortcut while an instance is already in tray.
#[cfg(windows)]
fn spawn_single_instance_reveal_listener(app: tauri::AppHandle) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::{
        CreateEventW, WaitForSingleObject, INFINITE,
    };

    std::thread::Builder::new()
        .name("nexus-reveal-listener".into())
        .spawn(move || {
            let name: Vec<u16> = OsStr::new("Local\\NexusLauncherRevealEventV1")
                .encode_wide()
                .chain(Some(0))
                .collect();
            let ev = unsafe { CreateEventW(ptr::null(), 0, 0, name.as_ptr()) };
            if ev.is_null() {
                return;
            }
            loop {
                let wait = unsafe { WaitForSingleObject(ev, INFINITE) };
                if wait != WAIT_OBJECT_0 {
                    break;
                }
                let h = app.clone();
                let _ = app.run_on_main_thread(move || {
                    reveal_main_window(&h);
                });
            }
        })
        .ok();
}

#[cfg(not(windows))]
fn spawn_single_instance_reveal_listener(_app: tauri::AppHandle) {}

/// Handles `nexus-launcher.exe --launch "<app_name>"` triggered from a Windows Desktop shortcut.
/// Returns `true` if the game launched cleanly so `main` can exit without opening a duplicate UI.
pub fn run_cli_launch(app_name: &str) -> bool {
    let Ok(rt) = tokio::runtime::Runtime::new() else {
        return false;
    };
    rt.block_on(commands::quick_launch_from_cli(app_name)).is_ok()
}

#[cfg(not(mobile))]
pub(crate) fn reveal_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        resume_webview_from_tray(&win);
        let _ = win.set_focus();
    }
    app.state::<AppState>()
        .discord_rpc
        .set_window_visible(true);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(mobile)]
    run_mobile();
    #[cfg(not(mobile))]
    run_with_options(false);
}

#[cfg(mobile)]
fn run_mobile() {
    use parking_lot::RwLock;
    use std::sync::Arc;

    let img_cache_slot: Arc<RwLock<Option<Arc<epic::img_cache::ShopImageCache>>>> =
        Arc::new(RwLock::new(None));
    let img_cache_proto = img_cache_slot.clone();

    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("shopimg", move |_ctx, request, responder| {
            let slot = img_cache_proto.clone();
            let path = request.uri().path().to_string();
            tauri::async_runtime::spawn(async move {
                let cache_opt = slot.read().clone();
                let Some(cache) = cache_opt else {
                    let resp = tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::SERVICE_UNAVAILABLE)
                        .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .body(Vec::new())
                        .unwrap();
                    responder.respond(resp);
                    return;
                };
                let Some(target_url) = epic::img_cache::decode_protocol_url(&path) else {
                    let resp = tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::FORBIDDEN)
                        .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .body(Vec::new())
                        .unwrap();
                    responder.respond(resp);
                    return;
                };
                match cache.get_or_fetch(&target_url).await {
                    Some(img) => {
                        let resp = tauri::http::Response::builder()
                            .status(tauri::http::StatusCode::OK)
                            .header(tauri::http::header::CONTENT_TYPE, img.content_type)
                            .header(
                                tauri::http::header::CACHE_CONTROL,
                                "public, max-age=604800, immutable",
                            )
                            .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                            .body(img.bytes.as_ref().clone())
                            .unwrap();
                        responder.respond(resp);
                    }
                    None => {
                        let resp = tauri::http::Response::builder()
                            .status(tauri::http::StatusCode::BAD_GATEWAY)
                            .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                            .body(Vec::new())
                            .unwrap();
                        responder.respond(resp);
                    }
                }
            });
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("NexusLauncher"));
            android_notify::init_ipc_dir(app_data_dir.clone());
            let storage = storage::StorageManager::with_dir(app_data_dir)
                .expect("Android depolama klasörü oluşturulamadı");
            let state = AppState::initialize_with_storage(storage)
                .expect("Nexus Launcher Mobile başlatılamadı");
            *img_cache_slot.write() = Some(state.shop_img_cache.clone());
            state.console.attach_app_handle(app.handle().clone());
            state.twitch_drops.attach_app_handle(app.handle().clone());
            android_notify::spawn_reply_listener(app.handle().clone());

            let twitch_mgr = state.twitch_drops.clone();
            app.manage(state);

            let handle_quest_login = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::startup_quest_login_all_accounts(handle_quest_login).await;
            });
            let handle_shop_warm = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::startup_warm_shop_images(handle_shop_warm).await;
            });
            tauri::async_runtime::spawn(async move {
                twitch_mgr.startup_resume_all().await;
            });
            // Auto-start Epic Connect realtime chat & DM notification socket natively at boot
            let handle_social = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let st = handle_social.state::<AppState>();
                if let Ok((_tid, acc)) = st.checkout_account(None).await {
                    {
                        let s = st.settings.lock();
                        st.social_chat.set_presence_label(
                            s.epic_presence_custom_enabled,
                            &s.epic_presence_custom_text,
                        );
                    }
                    st.social_chat.start_realtime(
                        handle_social.clone(),
                        st.http.clone(),
                        st.console.clone(),
                        acc,
                    );
                }
            });
            Ok(())
        })
        .invoke_handler(nexus_invoke_handler!())
        .run(tauri::generate_context!())
        .expect("error while running tauri mobile application");
}

#[cfg(not(mobile))]
pub fn run_with_options(start_minimized: bool) {
    let state = AppState::initialize().expect("Nexus Launcher başlatılamadı");
    state.discord_rpc.set_window_visible(!start_minimized);
    let img_cache = state.shop_img_cache.clone();

    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("shopimg", move |_ctx, request, responder| {
            let cache = img_cache.clone();
            let path = request.uri().path().to_string();
            tauri::async_runtime::spawn(async move {
                let Some(target_url) = epic::img_cache::decode_protocol_url(&path) else {
                    let resp = tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::FORBIDDEN)
                        .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .body(Vec::new())
                        .unwrap();
                    responder.respond(resp);
                    return;
                };

                match cache.get_or_fetch(&target_url).await {
                    Some(img) => {
                        let resp = tauri::http::Response::builder()
                            .status(tauri::http::StatusCode::OK)
                            .header(tauri::http::header::CONTENT_TYPE, img.content_type)
                            .header(
                                tauri::http::header::CACHE_CONTROL,
                                "public, max-age=604800, immutable",
                            )
                            .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                            .body(img.bytes.as_ref().clone())
                            .unwrap();
                        responder.respond(resp);
                    }
                    None => {
                        let resp = tauri::http::Response::builder()
                            .status(tauri::http::StatusCode::BAD_GATEWAY)
                            .header(tauri::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                            .body(Vec::new())
                            .unwrap();
                        responder.respond(resp);
                    }
                }
            });
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(state)
        .setup(move |app| {
            // Native Windows System Tray with quick show, Fortnite launch & exit actions
            if let Ok(show_item) = tauri::menu::MenuItemBuilder::with_id(
                "tray_show",
                "Nexus Launcher'ı Göster",
            )
            .build(app)
            {
                if let Ok(fn_item) =
                    tauri::menu::MenuItemBuilder::with_id("tray_launch_fn", "Fortnite Başlat")
                        .build(app)
                {
                    if let Ok(quit_item) =
                        tauri::menu::MenuItemBuilder::with_id("tray_quit", "Çıkış").build(app)
                    {
                        if let Ok(menu) = tauri::menu::MenuBuilder::new(app)
                            .item(&show_item)
                            .item(&fn_item)
                            .separator()
                            .item(&quit_item)
                            .build()
                        {
                            let mut builder = tauri::tray::TrayIconBuilder::with_id("nexus-tray")
                                .tooltip("Nexus Launcher")
                                .menu(&menu)
                                .show_menu_on_left_click(false)
                                .on_menu_event(|app_handle, event| match event.id().as_ref() {
                                    "tray_show" => reveal_main_window(app_handle),
                                    "tray_launch_fn" => {
                                        let h = app_handle.clone();
                                        tauri::async_runtime::spawn(async move {
                                            commands::quick_launch_from_tray(
                                                h,
                                                "Fortnite".to_string(),
                                            )
                                            .await;
                                        });
                                    }
                                    "tray_quit" => {
                                        let st = app_handle.state::<AppState>();
                                        st.discord_rpc.request_shutdown();
                                        st.twitch_drops.shutdown_all();
                                        st.fortnite_presence.stop_all();
                                        st.viewer3d.stop_sidecar();
                                        let h = app_handle.clone();
                                        std::thread::spawn(move || {
                                            std::thread::sleep(std::time::Duration::from_millis(80));
                                            h.exit(0);
                                        });
                                    }
                                    _ => {}
                                })
                                .on_tray_icon_event(|tray, event| {
                                    if let tauri::tray::TrayIconEvent::Click {
                                        button: tauri::tray::MouseButton::Left,
                                        button_state: tauri::tray::MouseButtonState::Up,
                                        ..
                                    }
                                    | tauri::tray::TrayIconEvent::DoubleClick {
                                        button: tauri::tray::MouseButton::Left,
                                        ..
                                    } = event
                                    {
                                        reveal_main_window(tray.app_handle());
                                    }
                                });

                            if let Some(icon) = app.default_window_icon() {
                                builder = builder.icon(icon.clone());
                            }
                            let _ = builder.build(app);
                        }
                    }
                }
            }

            app.state::<AppState>()
                .console
                .attach_app_handle(app.handle().clone());
            app.state::<AppState>()
                .twitch_drops
                .attach_app_handle(app.handle().clone());
            spawn_single_instance_reveal_listener(app.handle().clone());

            if let Some(win) = app.get_webview_window("main") {
                if let Some(icon) = app.default_window_icon() {
                    let _ = win.set_icon(icon.clone());
                }
                configure_webview_low_memory(&win);
                if start_minimized {
                    let _ = win.hide();
                    let h_suspend = app.handle().clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
                        let still_hidden = h_suspend
                            .get_webview_window("main")
                            .and_then(|w| w.is_visible().ok())
                            .map(|v| !v)
                            .unwrap_or(false);
                        if still_hidden {
                            suspend_webview_for_tray(&h_suspend);
                        }
                    });
                } else {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }

            // Ensure `nexus://` URL protocol points to the current executable, keep Windows
            // autostart registry synced with `settings.start_with_windows` (minimized to tray),
            // refresh Windows Explorer icon cache whenever Nexus Launcher updates to a new version,
            // and migrate any legacy Desktop `.lnk` game shortcuts.
            let (autostart_enabled, version_changed, toast_storage_dir) = {
                let st = app.state::<AppState>();
                let mut settings = st.settings.lock();
                let changed =
                    settings.last_seen_version.as_deref() != Some(updater::CURRENT_APP_VERSION);
                if changed {
                    settings.last_seen_version = Some(updater::CURRENT_APP_VERSION.to_string());
                    let _ = st.storage.save_settings(&settings);
                }
                (
                    settings.start_with_windows,
                    changed,
                    st.storage.base_dir.clone(),
                )
            };
            tauri::async_runtime::spawn_blocking(move || {
                let _ = storage::apply_windows_autostart(autostart_enabled);
                let _ = epic::launcher::ensure_nexus_protocol_registered();
                let _ = epic::launcher::migrate_legacy_desktop_shortcuts();
                let _ = windows_notify::ensure_windows_toast_registered(&toast_storage_dir);
                if version_changed {
                    updater::refresh_windows_app_icons();
                }
            });

            // Start native Discord Rich Presence background worker (App ID 1586339490786582591)
            {
                let st = app.state::<AppState>();
                discord_rpc::spawn_discord_rpc_worker(discord_rpc::RpcStateSources {
                    settings: st.settings.clone(),
                    library_cache: st.library_cache.clone(),
                    running_games: st.running_games.clone(),
                    active_download_ctrl: st.active_download_ctrl.clone(),
                    latest_download_event: st.latest_download_event.clone(),
                    fortnite_snapshot: st.discord_fn_snapshot.clone(),
                    controller: st.discord_rpc.clone(),
                });
            }

            let handle_discord_fn = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::background_discord_fortnite_sync(handle_discord_fn).await;
            });

            let handle_api = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::start_install_api_service(handle_api).await;
            });
            let handle_resume = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::resume_pending_download_on_startup(handle_resume).await;
            });
            let handle_watch = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::background_update_watcher(handle_watch).await;
            });
            let handle_quest_login = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::startup_quest_login_all_accounts(handle_quest_login).await;
            });
            let handle_egl_sync = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::startup_sync_installed_to_egl(handle_egl_sync).await;
            });
            let handle_shop_warm = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                commands::startup_warm_shop_images(handle_shop_warm).await;
            });
            let twitch_mgr = app.state::<AppState>().twitch_drops.clone();
            tauri::async_runtime::spawn(async move {
                twitch_mgr.startup_resume_all().await;
            });
            // Start encrypted LAN + ntfy.sh remote PC download control host
            app.state::<AppState>()
                .remote_control
                .start_host_services(app.handle().clone());
            // Auto-start Epic Connect realtime chat & DM notification socket natively at boot
            let handle_social = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let st = handle_social.state::<AppState>();
                if let Ok((_tid, acc)) = st.checkout_account(None).await {
                    {
                        let s = st.settings.lock();
                        st.social_chat.set_presence_label(
                            s.epic_presence_custom_enabled,
                            &s.epic_presence_custom_text,
                        );
                    }
                    st.social_chat.start_realtime(
                        handle_social.clone(),
                        st.http.clone(),
                        st.console.clone(),
                        acc,
                    );
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Only apply close-to-tray / app-shutdown / RPC visibility lifecycle to the main window;
            // secondary popups (e.g. `epic-checkout`) must close cleanly on their own!
            if window.label() != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    let st = window.state::<AppState>();
                    let close_to_tray = st.settings.lock().close_to_tray;
                    if close_to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                        st.discord_rpc.set_window_visible(false);
                        suspend_webview_for_tray(window.app_handle());
                    } else {
                        st.discord_rpc.request_shutdown();
                        st.twitch_drops.shutdown_all();
                        st.viewer3d.stop_sidecar();
                    }
                }
                tauri::WindowEvent::Focused(true) => {
                    if TRAY_WEBVIEW_SUSPENDED.load(Ordering::SeqCst) {
                        if let Some(w) = window.app_handle().get_webview_window("main") {
                            resume_webview_from_tray(&w);
                        }
                    }
                    let st = window.state::<AppState>();
                    st.discord_rpc.set_window_visible(true);
                    // Keep taskbar blinking until the unread DM is actually opened/read
                    if st.social_chat.has_unread_dms() {
                        windows_notify::set_taskbar_flash(window.app_handle(), true);
                    }
                }
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                    if TRAY_WEBVIEW_SUSPENDED.load(Ordering::SeqCst)
                        && window.is_visible().unwrap_or(false)
                    {
                        if let Some(w) = window.app_handle().get_webview_window("main") {
                            resume_webview_from_tray(&w);
                        }
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(nexus_invoke_handler!())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[macro_export]
macro_rules! nexus_invoke_handler {
    () => {
        tauri::generate_handler![
            commands::get_accounts,
            commands::start_browser_auth,
            commands::poll_browser_auth,
            commands::login_with_exchange_code,
            commands::login_with_device_auth,
            commands::switch_account,
            commands::refresh_account,
            commands::refresh_all_accounts,
            commands::remove_account,
            commands::get_exchange_code,
            commands::get_account_tokens,
            commands::get_library,
            commands::import_existing_game,
            commands::uninstall_game,
            commands::update_game_launch_args,
            commands::set_game_preferred_account,
            commands::launch_game,
            commands::get_third_party_launchers,
            commands::get_third_party_overview,
            commands::open_third_party_launcher,
            commands::launch_third_party_game,
            commands::stop_game,
            commands::generate_launch_cmd,
            commands::get_running_games,
            commands::open_install_folder,
            commands::analyze_install,
            commands::start_install_or_update,
            commands::check_for_updates_now,
            commands::reload_installed_db,
            commands::pause_download,
            commands::resume_download,
            commands::cancel_download,
            commands::get_active_download,
            commands::verify_game_files,
            commands::repair_game_files,
            commands::create_game_shortcut,
            commands::sync_all_games_to_egl,
            commands::get_settings,
            commands::save_settings,
            commands::get_discord_rpc_status,
            commands::refresh_discord_rpc_stats,
            commands::get_app_version,
            commands::check_app_update,
            commands::install_app_update,
            commands::get_fortnite_locker,
            commands::get_fortnite_gg_url,
            commands::get_fortnite_overview,
            commands::get_fortnite_match_info,
            commands::get_bulk_vbucks,
            commands::set_creator_code,
            commands::redeem_epic_code,
            commands::check_ban_status,
            commands::get_stw_profile,
            commands::get_friends_list,
            commands::get_fortnite_custom_statuses,
            commands::set_fortnite_custom_status,
            commands::clear_fortnite_custom_status,
            commands::clear_all_fortnite_custom_statuses,
            commands::search_epic_users,
            commands::add_friend,
            commands::remove_friend,
            commands::update_friend_meta,
            commands::social_connect_start,
            commands::social_connect_stop,
            commands::social_get_connection_state,
            commands::social_get_summary,
            commands::social_get_conversations,
            commands::social_get_dm_conversation,
            commands::social_get_messages,
            commands::social_send_message,
            commands::social_mark_read,
            commands::social_set_active_chat,
            commands::social_get_last_online,
            commands::social_get_live_presences,
            commands::social_get_initial_presences,
            commands::get_stw_daily_quests,
            commands::get_all_stw_daily_quests,
            commands::reroll_stw_daily_quest,
            commands::set_stw_pinned_quests,
            commands::get_stw_mission_alerts,
            commands::get_fortnite_server_status,
            commands::get_rewards_and_crew,
            commands::get_all_accounts_rewards,
            commands::get_winterfest_overview,
            commands::claim_winterfest_node,
            commands::claim_winterfest_bulk,
            commands::get_item_shop,
            commands::purchase_shop_item,
            commands::gift_shop_item,
            commands::get_supporter_history,
            commands::set_supporter_discord_id,
            commands::get_refundable_purchases,
            commands::refund_shop_purchase,
            commands::fetch_images_as_data_urls,
            commands::save_base64_file,
            commands::get_epic_free_games,
            commands::get_store_web_login_url,
            commands::get_free_game_purchase_url,
            commands::claim_free_game_quick,
            commands::get_epic_100_percent_off_games,
            commands::claim_all_100_percent_off_games,
            commands::open_epic_checkout_popup,
            commands::focus_epic_checkout_popup,
            commands::close_epic_checkout_popup,
            commands::get_wishlist,
            commands::add_wishlist_item,
            commands::remove_wishlist_item,
            commands::search_fortnite_cosmetics,
            commands::get_console_logs,
            commands::clear_console_logs,
            commands::scan_latest_fortnite_crash,
            commands::get_memory_stats,
            commands::optimize_memory_now,
            commands::get_twitch_drops_state,
            commands::start_twitch_auth,
            commands::poll_twitch_auth,
            commands::login_twitch_with_token,
            commands::refresh_twitch_account,
            commands::remove_twitch_account,
            commands::set_twitch_auto_start,
            commands::get_twitch_campaigns,
            commands::get_twitch_inventory,
            commands::add_twitch_drop_game,
            commands::remove_twitch_drop_game,
            commands::prioritize_twitch_drop_game,
            commands::start_twitch_miner,
            commands::stop_twitch_miner,
            commands::wake_twitch_miner,
            commands::start_all_twitch_miners,
            commands::stop_all_twitch_miners,
            commands::claim_twitch_drop,
            commands::send_test_drop_notification,
            commands::send_mobile_notification,
            commands::open_battery_optimization_settings,
            commands::get_viewer3d_status,
            commands::ensure_viewer3d_started,
            commands::prewarm_viewer3d,
            commands::set_viewer3d_modal_active,
            commands::stop_viewer3d_sidecar,
            commands::install_viewer3d_module,
            commands::clear_viewer3d_cache,
            commands::uninstall_viewer3d_module,
            commands::get_all_fortnite_emotes,
            commands::get_all_fortnite_shoes,
            commands::get_all_fortnite_backpacks,
            commands::get_all_fortnite_pickaxes,
            commands::remote_get_host_status,
            commands::remote_set_host_enabled,
            commands::remote_regenerate_host_secret,
            commands::remote_pair_pc,
            commands::remote_unpair_pc,
            commands::remote_fetch_pc_state,
            commands::remote_send_pc_command,
            commands::remote_import_accounts_from_pc,
        ]
    };
}
