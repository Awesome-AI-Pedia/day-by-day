use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    ffi::CString,
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

static APP: OnceLock<AppHandle> = OnceLock::new();
static QUITTING: AtomicBool = AtomicBool::new(false);

extern "C" {
    fn book_register(choice: i32, callback: extern "C" fn()) -> i32;
    fn book_save_file(name: *const std::ffi::c_char, bytes: *const u8, size: usize) -> i32;
    fn book_install_notifications();
    fn book_watch_wake(callback: extern "C" fn());
    fn book_test_notification() -> i32;
    fn book_notification(id: *const std::ffi::c_char, seconds: f64) -> i32;
    fn plan_authorize() -> i32;
    fn plan_reconcile(times: *const i64, count: usize) -> i32;
}

pub fn setup(app: &AppHandle) {
    let _ = APP.set(app.clone());
    unsafe {
        book_install_notifications();
        book_watch_wake(wake);
    }
}

extern "C" fn wake() {
    if let Some(app) = APP.get() {
        let _ = app.emit_to("main", "calendar-navigate", "sync-wake");
    }
}

extern "C" fn jot() {
    if let Some(app) = APP.get().cloned() {
        tauri::async_runtime::spawn(async move {
            if let Err(error) = book_panel(app.clone(), None).await {
                let _ = app.emit_to("main", "book-error", error);
            }
        });
    }
}

#[tauri::command]
pub fn book_shortcut(choice: i32) -> Result<(), String> {
    if !(0..=3).contains(&choice) {
        return Err("无效快捷键".into());
    }
    // Synchronous commands run on the WebView's main thread.
    if unsafe { book_register(choice, jot) } != 0 {
        return Err("快捷键已被占用，请在设置中换一个组合".into());
    }
    Ok(())
}

#[tauri::command]
pub fn book_panel_open(app: AppHandle, id: String) -> bool {
    app.get_webview_window(&format!("jot-{id}")).is_some()
}

#[tauri::command]
pub async fn book_panel(app: AppHandle, id: Option<String>) -> Result<(), String> {
    let key = match id {
        None => "quick".to_string(),
        Some(id) => uuid::Uuid::parse_str(&id)
            .map_err(|_| "无效笔记标识")?
            .to_string(),
    };
    let label = format!("jot-{key}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        return window.set_focus().map_err(|e| e.to_string());
    }
    WebviewWindowBuilder::new(
        &app,
        label,
        WebviewUrl::App(format!("jot.html#{key}").into()),
    )
    .title(if key == "quick" {
        "随手记"
    } else {
        "笔记"
    })
    .inner_size(490., 380.)
    .min_inner_size(340., 240.)
    .disable_drag_drop_handler()
    .always_on_top(true)
    .center()
    .focused(true)
    .build()
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn request_close(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.eval("window.closeJot?.()");
    }
}

pub fn close_panels(app: &AppHandle) -> bool {
    let panels: Vec<_> = app
        .webview_windows()
        .into_keys()
        .filter(|l| l.starts_with("jot-"))
        .collect();
    if panels.is_empty() {
        return false;
    }
    QUITTING.store(true, Ordering::Release);
    for label in panels {
        request_close(app, &label);
    }
    true
}

#[tauri::command]
pub fn book_changed(app: AppHandle) {
    let _ = app.emit_to("main", "book-changed", ());
}

#[tauri::command]
pub async fn book_close(window: WebviewWindow, saved: bool) -> Result<(), String> {
    if !window.label().starts_with("jot-") {
        return Err("无效的笔记窗口".into());
    }
    if !saved {
        QUITTING.store(false, Ordering::Release);
        return Ok(());
    }
    window.destroy().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn panel_closed(app: &AppHandle) {
    if QUITTING.load(Ordering::Acquire)
        && !app.webview_windows().keys().any(|s| s.starts_with("jot-"))
        && QUITTING.swap(false, Ordering::AcqRel)
    {
        crate::flush_before_close(app);
    }
}

#[tauri::command]
pub fn book_browse(url: String) -> Result<(), String> {
    let url = reqwest::Url::parse(&url).map_err(|_| "链接格式有误")?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err("仅支持网页链接".into());
    }
    std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .spawn()
        .map_err(|_| "无法打开此链接")?;
    Ok(())
}

#[tauri::command]
pub fn book_download(name: String, base64: String) -> Result<(), String> {
    let name = CString::new(name).map_err(|_| "文件名无效")?;
    let bytes = STANDARD.decode(base64).map_err(|_| "附件格式有误")?;
    // The system save panel chooses the destination and confirms replacements.
    if unsafe { book_save_file(name.as_ptr(), bytes.as_ptr(), bytes.len()) } != 0 {
        return Err("文件保存失败".into());
    }
    Ok(())
}

#[tauri::command(async)]
pub fn plan_permission() -> Result<(), String> {
    if unsafe { plan_authorize() } != 0 {
        return Err("请在系统设置中允许心迹发送通知，或取消勾选提醒".into());
    }
    Ok(())
}

#[tauri::command(async)]
pub fn sync_plan_notifications(times: Vec<i64>) -> Result<(), String> {
    if times.len() > 48 || times.iter().any(|t| !(1..=253402300799).contains(t)) {
        return Err("提醒时间无效".into());
    }
    if unsafe { plan_reconcile(times.as_ptr(), times.len()) } != 0 {
        return Err("计划已保存，提醒未能安排。请检查系统通知权限后重试".into());
    }
    Ok(())
}

#[tauri::command(async)]
pub fn book_remind(id: String, seconds: f64) -> Result<(), String> {
    let id = uuid::Uuid::parse_str(&id).map_err(|_| "无效笔记标识")?;
    let key = CString::new(format!("note-{id}")).unwrap();
    if unsafe { book_notification(key.as_ptr(), seconds) } != 0 {
        return Err("未能安排提醒，请在系统设置中允许心迹发送通知".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn test_reminder() -> Result<(), String> {
    match tauri::async_runtime::spawn_blocking(|| unsafe { book_test_notification() }).await {
        Ok(0) => Ok(()),
        Ok(1) => Err("请在系统设置 → 通知中允许心迹发送通知".into()),
        _ => Err("未确认送达，请检查专注模式和通知设置".into()),
    }
}

static RESIDENT: AtomicBool = AtomicBool::new(false);
extern "C" {
    fn book_panel_config(enabled: i32, shortcut: i32, callback: extern "C" fn(i32)) -> i32;
    fn book_panel_data(today: *const std::ffi::c_char, tomorrow: *const std::ffi::c_char);
}

pub fn resident() -> bool {
    RESIDENT.load(Ordering::Acquire)
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = app.show();
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

extern "C" fn panel_action(action: i32) {
    let Some(app) = APP.get() else {
        return;
    };
    let command = match action {
        0 => "panel-refresh",
        1 => "panel-today",
        2 => "panel-tomorrow",
        3 => return jot(),
        4 => "search-notes",
        5 => return show_main(app),
        6 => return crate::flush_before_close(app),
        7 => "view-agenda",
        _ => return,
    };
    if action != 0 {
        show_main(app);
    }
    let _ = app.emit_to("main", "calendar-navigate", command);
}

#[tauri::command]
pub fn panel_config(enabled: bool, shortcut: i32) -> Result<(), String> {
    if !(0..=2).contains(&shortcut) {
        return Err("无效搜索快捷键".into());
    }
    RESIDENT.store(enabled, Ordering::Release);
    if unsafe { book_panel_config(enabled.into(), shortcut, panel_action) } != 0 {
        return Err("全局搜索快捷键被占用，请换一个组合".into());
    }
    Ok(())
}

#[tauri::command]
pub fn panel_data(today: String, tomorrow: String) -> Result<(), String> {
    let text = |s: String| CString::new(s.replace('\0', " ")).map_err(|_| "计划文本无效");
    let a = text(today)?;
    let b = text(tomorrow)?;
    unsafe { book_panel_data(a.as_ptr(), b.as_ptr()) };
    Ok(())
}
