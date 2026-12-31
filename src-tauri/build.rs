use std::env;
use std::path::PathBuf;
use std::process::Command;

fn build_epic_trampoline_shim() {
    println!("cargo:rerun-if-changed=shim/epic_launcher_shim.rs");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
    let out_exe = out_dir.join("EpicGamesLauncher.exe");
    let rustc = env::var("RUSTC").unwrap_or_else(|_| "rustc".to_string());
    let target = env::var("TARGET").unwrap_or_default();

    let mut cmd = Command::new(&rustc);
    cmd.arg("shim/epic_launcher_shim.rs")
        .arg("--edition=2021")
        .arg("--crate-type=bin")
        .arg("-C")
        .arg("opt-level=s")
        .arg("-C")
        .arg("panic=abort")
        .arg("-C")
        .arg("strip=symbols")
        .arg("-o")
        .arg(&out_exe);

    if !target.is_empty() {
        cmd.arg("--target").arg(&target);
    }
    if target.ends_with("-windows-gnu") {
        cmd.arg("-C")
            .arg("linker=rust-lld")
            .arg("-C")
            .arg("linker-flavor=ld.lld");
    }

    let status = cmd
        .status()
        .expect("Failed to invoke rustc for EpicGamesLauncher trampoline shim");
    assert!(
        status.success(),
        "Failed to compile shim/epic_launcher_shim.rs (exit: {status})"
    );
}

fn main() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-changed=icons/128x128@2x.png");
    build_epic_trampoline_shim();
    tauri_build::build()
}
