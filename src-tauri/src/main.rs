#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
struct SingleInstanceGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn set_process_app_user_model_id(app_id: &str) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    let wide: Vec<u16> = OsStr::new(app_id).encode_wide().chain(Some(0)).collect();
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}

/// Ensures only one interactive Nexus Launcher window runs at a time.
/// If another instance is already running (even hidden in the System Tray) and `reveal_existing`
/// is true, reveals and focuses it.
#[cfg(windows)]
fn acquire_single_instance(reveal_existing: bool) -> Option<SingleInstanceGuard> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, OpenEventW, SetEvent, EVENT_MODIFY_STATE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    let mutex_name = to_wide("Local\\NexusLauncherSingleInstanceV1");
    let handle = unsafe { CreateMutexW(ptr::null(), 0, mutex_name.as_ptr()) };
    if handle.is_null() {
        return None;
    }

    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        if reveal_existing {
            // Wake the running instance's Tauri main window via named event so it calls
            // `reveal_main_window` (resuming WebView2 + SetIsVisible(true) before/with showing).
            let ev_name = to_wide("Local\\NexusLauncherRevealEventV1");
            let ev = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, ev_name.as_ptr()) };
            if !ev.is_null() {
                unsafe {
                    let _ = SetEvent(ev);
                    CloseHandle(ev);
                }
            }
            let title = to_wide("Nexus Launcher");
            let hwnd = unsafe { FindWindowW(ptr::null(), title.as_ptr()) };
            if !hwnd.is_null() {
                unsafe {
                    ShowWindow(hwnd, SW_SHOW);
                    ShowWindow(hwnd, SW_RESTORE);
                    SetForegroundWindow(hwnd);
                }
            }
        }
        unsafe { CloseHandle(handle) };
        return None;
    }

    Some(SingleInstanceGuard(handle))
}

fn main() {
    let mut start_minimized = false;
    let mut launch_app_name: Option<String> = None;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--launch" {
            if let Some(app_name) = args.next() {
                let trimmed = app_name.trim();
                if !trimmed.is_empty() {
                    launch_app_name = Some(trimmed.to_string());
                }
            }
            break;
        } else if let Some(app_name) = nexus_launcher_lib::epic::launcher::parse_nexus_launch_uri(&arg) {
            launch_app_name = Some(app_name);
            break;
        } else if arg == "--minimized" {
            start_minimized = true;
        }
    }

    if let Some(app_name) = launch_app_name {
        // Keep headless shortcut launches under a distinct AUMID so Windows never mixes them
        // with the interactive Nexus Launcher taskbar identity.
        #[cfg(windows)]
        set_process_app_user_model_id("com.nexus.launcher.cli");

        if nexus_launcher_lib::run_cli_launch(&app_name) {
            return;
        }
    }

    // Bind Nexus Launcher to its own explicit Windows AppUserModelID so Windows Taskbar and
    // Explorer always display Nexus Launcher's own icon and never steal an icon from game shortcuts.
    #[cfg(windows)]
    set_process_app_user_model_id("com.nexus.launcher");

    #[cfg(windows)]
    let _instance_guard = match acquire_single_instance(!start_minimized) {
        Some(g) => g,
        None => return,
    };

    nexus_launcher_lib::run_with_options(start_minimized)
}
