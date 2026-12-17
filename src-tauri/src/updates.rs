use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Default)]
pub struct Available(Mutex<Option<Update>>);

fn valid_asset(version: &str, url: &str) -> bool {
    url == format!("https://github.com/Awesome-AI-Pedia/day-by-day/releases/download/v{version}/Xinji.app.tar.gz")
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    available: State<'_, Available>,
) -> Result<Option<String>, String> {
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "无法读取更新配置")?;
    let mut found = updater
        .check()
        .await
        .map_err(|_| "无法检查更新，请确认能访问 GitHub 后重试")?;
    if let Some(next) = &mut found {
        if !valid_asset(&next.version, next.download_url.as_str()) {
            return Err("更新地址不匹配，请检查官方发布页".into());
        }
        next.timeout = Some(Duration::from_secs(180));
    }
    let version = found.as_ref().map(|u| u.version.clone());
    *available.0.lock().map_err(|_| "请重启心迹后重试")? = found;
    Ok(version)
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    window: WebviewWindow,
    version: String,
    available: State<'_, Available>,
) -> Result<(), String> {
    if window.label() != "main" || cfg!(debug_assertions) {
        return Err("请在正式版主窗口中更新".into());
    }
    let update = available
        .0
        .lock()
        .map_err(|_| "请重启心迹后重试")?
        .clone()
        .filter(|u| u.version == version)
        .ok_or("版本已变化，请重新检查")?;
    let check_panels = || {
        if app.webview_windows().keys().any(|l| l.starts_with("jot-")) {
            Err("请先关闭随手记和置顶窗口，再安装更新")
        } else {
            Ok(())
        }
    };
    check_panels()?;
    // Only the native updater can supply bytes to install. download verifies the pinned signature.
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|_| "下载或签名校验失败，未安装更新")?;
    check_panels()?;
    let state = app.state::<crate::Calendar>();
    let _network = state
        .network
        .try_lock()
        .map_err(|_| "同步正在进行，请稍后再试")?;
    update
        .install(bytes)
        .map_err(|_| "安装失败，请检查磁盘空间与应用目录写入权限")?;
    drop(_network);
    state
        .closing
        .store(true, std::sync::atomic::Ordering::Release);
    app.restart()
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_expected_version_and_release_path() {
        let url="https://github.com/Awesome-AI-Pedia/day-by-day/releases/download/v0.7.1/Xinji.app.tar.gz";
        assert!(super::valid_asset("0.7.1", url));
        assert!(!super::valid_asset("0.7.2", url));
        assert!(!super::valid_asset(
            "0.7.1",
            &url.replace("github.com", "example.org")
        ));
    }
}
