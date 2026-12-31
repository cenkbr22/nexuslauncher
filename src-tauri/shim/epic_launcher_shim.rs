#![cfg_attr(windows, windows_subsystem = "windows")]

use std::env;
use std::process::{Command, ExitCode};

/// Minimal silent trampoline compiled as `EpicGamesLauncher.exe`.
///
/// Third-party companion launchers (most notably Rockstar Games Launcher for GTA V / RDR2 on Epic)
/// walk their Windows ancestor process chain and abort if neither `EpicGamesLauncher.exe` nor
/// `EGLv2.exe` is present, bouncing back to the official Epic client even when a valid Epic
/// exchange code was supplied.
///
/// This helper performs zero injection or modification: it simply forwards Nexus Launcher's exact
/// target executable, working directory, and official Epic OAuth launch arguments verbatim, waits
/// for the spawned child to exit so the parent process remains alive during launcher handoff, and
/// returns the child's exit code.
fn main() -> ExitCode {
    let target_exe = match env::var_os("NEXUS_TRAMPOLINE_EXE") {
        Some(v) if !v.is_empty() => v,
        _ => return ExitCode::from(2),
    };
    let target_cwd = env::var_os("NEXUS_TRAMPOLINE_CWD");
    let forward_args: Vec<_> = env::args_os().skip(1).collect();

    let mut cmd = Command::new(&target_exe);
    cmd.env_remove("NEXUS_TRAMPOLINE_EXE")
        .env_remove("NEXUS_TRAMPOLINE_CWD")
        .args(&forward_args);

    if let Some(cwd) = target_cwd {
        if !cwd.is_empty() {
            cmd.current_dir(cwd);
        }
    }

    match cmd.spawn() {
        Ok(mut child) => match child.wait() {
            Ok(status) => {
                let code = status.code().unwrap_or(0);
                ExitCode::from((code & 0xFF) as u8)
            }
            Err(_) => ExitCode::from(1),
        },
        Err(_) => ExitCode::from(3),
    }
}
