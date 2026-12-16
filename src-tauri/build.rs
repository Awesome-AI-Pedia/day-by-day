use std::{env, path::PathBuf, process::Command};

fn build_macos() {
    println!("cargo:rerun-if-changed=src/notebook_mac.m");
    println!("cargo:rerun-if-changed=src/vault_touch.swift");
    cc::Build::new()
        .file("src/notebook_mac.m")
        .flag("-fobjc-arc")
        .flag("-fblocks")
        .compile("notebook_mac");
    for name in [
        "AppKit",
        "UserNotifications",
        "Carbon",
        "LocalAuthentication",
        "Security",
        "CryptoKit",
    ] {
        println!("cargo:rustc-link-lib=framework={name}");
    }

    // Tauri's universal build invokes Cargo separately for each architecture.
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        _ => panic!("不支持此 macOS 架构"),
    };
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let compiler = Command::new("xcrun")
        .args(["--find", "swiftc"])
        .output()
        .unwrap();
    assert!(compiler.status.success(), "需要 Xcode Command Line Tools");
    let swiftc = PathBuf::from(std::str::from_utf8(&compiler.stdout).unwrap().trim());
    let status = Command::new("xcrun")
        .args([
            "--sdk",
            "macosx",
            "swiftc",
            "-target",
            &format!("{arch}-apple-macosx13.0"),
            "-parse-as-library",
            "-emit-library",
            "-static",
            "-O",
            "src/vault_touch.swift",
            "-o",
        ])
        .arg(out.join("libvault_touch.a"))
        .status()
        .unwrap();
    assert!(status.success(), "无法编译 Touch ID 模块");
    let runtime = swiftc.parent().unwrap().join("../lib/swift/macosx");
    println!("cargo:rustc-link-search=native={}", runtime.display());
    println!("cargo:rustc-link-search=native=/usr/lib/swift");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=vault_touch");
}

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_macos();
    }
    tauri_build::build()
}
