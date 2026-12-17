mod backup;
mod github;
mod notebook;
mod notebook_mac;
mod paper_sound;
mod store;
mod sync;
mod updates;
mod vault;

use anyhow::{bail, Result};
use github::{load_token, save_token, Github};
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use store::{Day, Store};
use sync::{lock, validate_month};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};

struct Calendar {
    store: Mutex<Store>,
    // A single remote writer, including when credentials are being changed.
    network: Mutex<()>,
    closing: AtomicBool,
}

#[derive(Serialize)]
struct Snapshot {
    days: Vec<Day>,
    scheduled: Vec<Day>,
    repo: Option<String>,
    #[serde(rename = "suggestedRepo")]
    suggested_repo: Option<&'static str>,
    pending: usize,
    #[serde(rename = "pendingNotes")]
    pending_notes: usize,
    conflicts: usize,
    #[serde(rename = "signedOut")]
    signed_out: bool,
}

fn message(error: anyhow::Error) -> String {
    if github::needs_reconnect(&error) {
        format!("AUTH_REQUIRED 请重新连接 GitHub。{error}")
    } else {
        format!("{error:#}")
    }
}

#[tauri::command(async)]
fn snapshot(
    state: State<Calendar>,
    start: Option<String>,
    end: Option<String>,
) -> Result<Snapshot, String> {
    (|| {
        let db = lock(&state.store)?;
        let start = start.as_deref().unwrap_or("0001-01-01");
        let end = end.as_deref().unwrap_or("9999-12-31");
        let days = db.window(start, end)?;
        let (pending, conflicts) = db.counts()?;
        Ok(Snapshot {
            scheduled: db.scheduled(start, end)?,
            pending,
            pending_notes: db.pending_notes()?,
            conflicts,
            days,
            repo: db.repo()?,
            signed_out: db.db.query_row(
                "SELECT EXISTS(SELECT 1 FROM settings WHERE name='signed_out')",
                [],
                |r| r.get(0),
            )?,
            suggested_repo: option_env!("RILI_DEFAULT_REPO"),
        })
    })()
    .map_err(message)
}

#[tauri::command(async)]
fn save_day(
    app: AppHandle,
    state: State<Calendar>,
    date: String,
    before: String,
    body: String,
) -> Result<(), String> {
    lock(&state.store)
        .and_then(|db| db.edit(&date, &before, &body))
        .map_err(message)?;
    let _ = app.emit("calendar-changed", ());
    Ok(())
}

#[tauri::command(async)]
fn edit_plans(
    app: AppHandle,
    state: State<Calendar>,
    edits: Vec<store::PlanEdit>,
) -> Result<(), String> {
    lock(&state.store)
        .and_then(|db| db.edit_plans(edits))
        .map_err(message)?;
    let _ = app.emit("calendar-changed", ());
    Ok(())
}

#[tauri::command(async)]
fn resolve_day(
    app: AppHandle,
    state: State<Calendar>,
    date: String,
    body: String,
    remote_sha: Option<String>,
    revision: i64,
) -> Result<(), String> {
    lock(&state.store)
        .and_then(|db| db.resolve_at_revision(&date, &body, remote_sha.as_deref(), revision))
        .map_err(message)?;
    let _ = app.emit("calendar-changed", ());
    Ok(())
}

#[tauri::command]
async fn connect_repo(app: AppHandle, repo: String, token: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let state = app.state::<Calendar>();
        let _serial = lock(&state.network)?;
        let repo = repo.trim().to_ascii_lowercase();
        if lock(&state.store)?
            .repo()?
            .is_some_and(|bound| !bound.eq_ignore_ascii_case(&repo))
        {
            bail!("这台 Mac 上的心迹已绑定其他仓库，请填写原仓库名称");
        }
        let token = token.trim();
        let remote = Github::new(&repo, token)?;
        remote.validate_private()?;
        save_token(&repo, token)?;
        lock(&state.store)?.bind(&repo)?;
        let _ = app.emit("calendar-changed", ());
        Ok(())
    })
    .await
    .map_err(|_| "连接 GitHub 的任务意外中断".to_string())?
    .map_err(message)
}

#[tauri::command]
async fn sync_probe(app: AppHandle, pull_only: bool) -> Result<store::Changes, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<store::Changes> {
        let state = app.state::<Calendar>();
        let _serial = lock(&state.network)?;
        let Some(repo) = lock(&state.store)?.repo()? else {
            return Ok(store::Changes::default());
        };
        Github::new(&repo, &load_token(&repo)?)?.changes(&state.store, pull_only)
    })
    .await
    .map_err(|_| "同步检查意外中断".to_string())?
    .map_err(message)
}

#[tauri::command]
async fn sync_month(app: AppHandle, month: String, pull_only: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        validate_month(&month)?;
        let state = app.state::<Calendar>();
        let _serial = lock(&state.network)?;
        let Some(repo) = lock(&state.store)?.repo()? else {
            return Ok(());
        };
        let token = load_token(&repo)?;
        let remote = Github::new(&repo, &token)?;
        remote.validate_private()?;
        let result = sync::exchange(&state.store, &remote, &month, pull_only);
        // Pulls and writes completed before a later error are already durable.
        let _ = app.emit("calendar-changed", ());
        result
    })
    .await
    .map_err(|_| "同步任务意外中断，本地记录仍保留".to_string())?
    .map_err(message)
}

#[tauri::command]
fn finish_close(app: AppHandle) {
    app.state::<Calendar>()
        .closing
        .store(true, Ordering::Release);
    app.exit(0);
}

fn flush_before_close(app: &AppHandle) {
    if notebook_mac::close_panels(app) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(
            r#"
            (async () => {
                if (window.__riliClosing) return;
                window.__riliClosing = true;
                try {
                    if (!window.riliPrepareClose || await window.riliPrepareClose()) {
                        await window.__TAURI__.core.invoke('finish_close');
                    }
                } finally { window.__riliClosing = false; }
            })()
        "#,
        );
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Available::default())
        .manage(vault::Vault::default())
        .setup(|app| {
            notebook_mac::setup(app.handle());
            let directory = app.path().app_data_dir()?;
            std::fs::create_dir_all(&directory)?;
            let store = Store::open(&directory.join("calendar.sqlite3"))?;
            app.manage(Calendar {
                store: Mutex::new(store),
                network: Mutex::new(()),
                closing: AtomicBool::new(false),
            });
            Ok(())
        })
        .menu(|app| {
            use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
            let quit = MenuItemBuilder::with_id("quit-calendar", "退出心迹")
                .accelerator("CmdOrCtrl+Q")
                .build(app)?;
            let application = SubmenuBuilder::new(app, "心迹")
                .hide_with_text("隐藏心迹")
                .separator()
                .item(&quit)
                .build()?;
            let edit = SubmenuBuilder::new(app, "编辑")
                .undo_with_text("撤销")
                .redo_with_text("重做")
                .separator()
                .cut_with_text("剪切")
                .copy_with_text("复制")
                .paste_with_text("粘贴")
                .select_all_with_text("全选")
                .build()?;
            let navigation_item = |id, label, accelerator| {
                MenuItemBuilder::with_id(id, label)
                    .accelerator(accelerator)
                    .build(app)
            };
            let month = navigation_item("view-month", "月视图", "CmdOrCtrl+1")?;
            let year = navigation_item("view-year", "年视图", "CmdOrCtrl+2")?;
            let notes = navigation_item("view-book", "记事本", "CmdOrCtrl+3")?;
            let agenda = navigation_item("view-agenda", "今日日程", "CmdOrCtrl+4")?;
            let new_note = navigation_item("new-note", "新建笔记", "CmdOrCtrl+N")?;
            let search = navigation_item("search-notes", "全局搜索", "CmdOrCtrl+K")?;
            let previous = navigation_item("prev", "向前翻页", "CmdOrCtrl+BracketLeft")?;
            let next = navigation_item("next", "向后翻页", "CmdOrCtrl+BracketRight")?;
            let view = SubmenuBuilder::new(app, "显示")
                .items(&[&month, &year, &notes, &agenda, &new_note, &search])
                .separator()
                .items(&[&previous, &next])
                .build()?;
            let window = SubmenuBuilder::new(app, "窗口")
                .minimize_with_text("最小化")
                .close_window_with_text("关闭窗口")
                .build()?;
            MenuBuilder::new(app)
                .items(&[&application, &edit, &view, &window])
                .build()
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quit-calendar" => flush_before_close(app),
            command @ ("view-month" | "view-year" | "view-book" | "view-agenda" | "new-note"
            | "search-notes" | "prev" | "next") => {
                notebook_mac::show_main(app);
                let _ = app.emit_to("main", "calendar-navigate", command);
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            backup::backup_run,
            backup::backup_index,
            backup::backup_record,
            notebook::notebook_get,
            notebook::notebook_dates,
            notebook::notebook_list,
            notebook::notebook_put,
            notebook::notebook_sync,
            notebook::notebook_pending,
            notebook::notebook_search_days,
            notebook::notebook_resolve,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_open,
            vault::vault_seal,
            vault::vault_touch,
            vault::vault_enable_touch,
            vault::vault_lock,
            notebook_mac::book_browse,
            notebook_mac::book_download,
            notebook_mac::book_remind,
            notebook_mac::plan_permission,
            notebook_mac::sync_plan_notifications,
            notebook_mac::test_reminder,
            notebook_mac::book_panel_open,
            notebook_mac::book_panel,
            notebook_mac::book_close,
            notebook_mac::book_shortcut,
            notebook_mac::panel_config,
            notebook_mac::panel_data,
            notebook_mac::book_changed,
            snapshot,
            save_day,
            edit_plans,
            updates::check_update,
            updates::install_update,
            resolve_day,
            connect_repo,
            github::login::github_account,
            sync_probe,
            sync_month,
            paper_sound::play_paper_sound,
            finish_close
        ])
        .build(tauri::generate_context!())
        .expect("心迹启动失败")
        .run(|app, event| {
            if app
                .try_state::<Calendar>()
                .is_some_and(|calendar| calendar.closing.load(Ordering::Acquire))
            {
                return;
            }
            match event {
                RunEvent::WindowEvent {
                    event: WindowEvent::CloseRequested { api, .. },
                    label,
                    ..
                } => {
                    api.prevent_close();
                    if label.starts_with("jot-") {
                        notebook_mac::request_close(app, &label);
                    } else if notebook_mac::resident() {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.eval("window.riliHide?.()");
                            let _ = window.hide();
                        }
                    } else {
                        flush_before_close(app);
                    }
                }
                RunEvent::WindowEvent {
                    event: WindowEvent::Destroyed,
                    label,
                    ..
                } if label.starts_with("jot-") => notebook_mac::panel_closed(app),
                RunEvent::Reopen { .. } => notebook_mac::show_main(app),
                RunEvent::ExitRequested { api, .. } if app.get_webview_window("main").is_some() => {
                    api.prevent_exit();
                    flush_before_close(app);
                }
                _ => {}
            }
        });
}
