//! 记事本与月历共享数据库和仓库，分别跟踪本地编辑版本和远端文件版本。
use crate::{
    github::{load_token, should_refetch_after_write, Github},
    message,
    store::Store,
    sync::lock,
    vault, Calendar,
};
use anyhow::{anyhow, ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

fn header(data: &str) -> Option<&str> {
    if data.starts_with("<!--rili-note:") {
        data.lines().next()
    } else {
        None
    }
}

fn calendar_header(id: &str, line: &str) -> Option<String> {
    // 原始 Markdown 中的旧编号用于标识冲突副本；日历链接必须定位到实际文件。
    let raw = line.strip_prefix("<!--rili-note:")?.strip_suffix("-->")?;
    let mut meta = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    if meta.get("id")?.as_str()? == id {
        return Some(line.to_owned());
    }
    meta["id"] = id.into();
    Some(format!("<!--rili-note:{meta}-->"))
}

pub(crate) const MAX_NOTE_BYTES: usize = 64 * 1024 * 1024;
const PRIVATE: &str = "rili:private:1\n";
const STALE: &str = "NOTE_STALE 笔记已有新版本，请刷新后再保存";
const VAULT_CONFLICT: &str = "本机与仓库的私密配置不同，已暂停记事本同步。请核对仓库和原设备的配置";

pub(crate) fn valid_id(id: &str) -> bool {
    id == "vault" || Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
}

fn check_data(id: &str, data: &str, config: Option<&str>) -> Result<()> {
    ensure!(valid_id(id), "笔记编号无效");
    ensure!(
        !data.is_empty() && data.len() <= MAX_NOTE_BYTES,
        "笔记为空或超过 64 MiB"
    );
    if id == "vault" {
        vault::validate_config(data)?;
    } else if let Some(cipher) = data.strip_prefix(PRIVATE) {
        vault::validate_cipher(config.context("缺少私密配置，请先同步原设备")?, cipher)?;
    } else {
        ensure!(!data.starts_with("rili:private:"), "暂不支持此私密笔记版本");
    }
    Ok(())
}

#[derive(Serialize)]
pub struct Note {
    id: String,
    data: String,
    rev: i64,
}

#[derive(Serialize)]
pub struct DayMatch {
    date: String,
    body: String,
}

impl Store {
    fn note_dates(&self) -> Result<Vec<String>> {
        let mut statement = self
            .db
            .prepare("SELECT id,header FROM notebook WHERE header IS NOT NULL")?;
        let rows = statement.query_map([], |r| {
            Ok(calendar_header(
                &r.get::<_, String>(0)?,
                &r.get::<_, String>(1)?,
            ))
        })?;
        Ok(rows
            .filter_map(Result::transpose)
            .collect::<rusqlite::Result<_>>()?)
    }

    fn config(&self) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT data FROM notebook WHERE id='vault'", [], |r| {
                r.get(0)
            })
            .optional()?)
    }

    fn notes(&self, known: Option<&HashMap<String, i64>>) -> Result<Vec<Note>> {
        // SQLite 在 step 时即会读取所选列，先比较版本，避免触碰未变动的大附件。
        let mut statement = self.db.prepare("SELECT id,rev FROM notebook ORDER BY id")?;
        let mut body = self.db.prepare("SELECT data FROM notebook WHERE id=?1")?;
        let mut rows = statement.query([])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let rev = row.get(1)?;
            if known.and_then(|m| m.get(&id)) != Some(&rev) {
                let data = body.query_row([&id], |r| r.get(0))?;
                result.push(Note { id, rev, data });
            }
        }
        Ok(result)
    }

    fn note(&self, id: &str) -> Result<Option<Note>> {
        ensure!(valid_id(id), "笔记编号无效");
        Ok(self
            .db
            .query_row("SELECT data,rev FROM notebook WHERE id=?1", [id], |row| {
                Ok(Note {
                    id: id.into(),
                    data: row.get(0)?,
                    rev: row.get(1)?,
                })
            })
            .optional()?)
    }

    fn save_note(&self, id: &str, data: &str, rev: i64) -> Result<i64> {
        check_data(id, data, self.config()?.as_deref())?;
        let changed = if rev == 0 {
            self.db.execute(
                "INSERT OR IGNORE INTO notebook(id,data,header) VALUES(?1,?2,?3)",
                params![id, data, header(data)],
            )?
        } else {
            ensure!(id != "vault", "无法替换私密配置");
            self.db.execute(
                "UPDATE notebook SET data=?2,rev=rev+1,dirty=1,conflict_sha=NULL,header=?4
                WHERE id=?1 AND rev=?3",
                params![id, data, rev, header(data)],
            )?
        };
        ensure!(changed == 1, STALE);
        Ok(rev + 1)
    }

    fn resolve_note(&self, id: &str, rev: i64, remote_sha: &str) -> Result<()> {
        // 仅用户已确认的这一对版本可以用本机密文覆盖远端明文。
        let changed = self.db.execute(
            "UPDATE notebook SET sha=?3,conflict_sha=NULL,sent=NULL
             WHERE id=?1 AND rev=?2 AND conflict_sha=?3 AND id!='vault' AND dirty=1",
            params![id, rev, remote_sha],
        )?;
        ensure!(changed == 1, STALE);
        Ok(())
    }

    pub(crate) fn pending_notes(&self) -> Result<usize> {
        Ok(self
            .db
            .query_row("SELECT count(*) FROM notebook WHERE dirty=1", [], |r| {
                r.get(0)
            })?)
    }

    fn search_days(
        &self,
        query: &str,
        before: Option<&str>,
        start: Option<&str>,
        end: Option<&str>,
    ) -> Result<Vec<DayMatch>> {
        // The WebView decodes rich text runs before matching phrases across style boundaries.
        let mut statement = self.db.prepare(
            "SELECT date,body FROM days WHERE body<>'' AND (?2 IS NULL OR date<?2)
             AND date BETWEEN coalesce(?3,'0001-01-01') AND coalesce(?4,'9999-12-31')
             AND (instr(lower(body),lower(?1))>0 OR instr(date,?1)>0 OR instr(body,'<!--rili:format-v1-->')>0)
             ORDER BY date DESC LIMIT 100",
        )?;
        let rows = statement.query_map(params![query.trim(), before, start, end], |r| {
            Ok(DayMatch {
                date: r.get(0)?,
                body: r.get(1)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

#[tauri::command(async)]
pub fn notebook_dates(state: State<Calendar>) -> Result<Vec<String>, String> {
    lock(&state.store)
        .and_then(|db| db.note_dates())
        .map_err(message)
}

#[tauri::command(async)]
pub fn notebook_list(
    state: State<Calendar>,
    known: Option<HashMap<String, i64>>,
) -> Result<Vec<Note>, String> {
    lock(&state.store)
        .and_then(|db| db.notes(known.as_ref()))
        .map_err(message)
}

#[tauri::command(async)]
pub fn notebook_get(state: State<Calendar>, id: String) -> Result<Option<Note>, String> {
    lock(&state.store)
        .and_then(|db| db.note(&id))
        .map_err(message)
}

#[tauri::command(async)]
pub fn notebook_put(
    state: State<Calendar>,
    id: String,
    data: String,
    rev: i64,
) -> Result<i64, String> {
    lock(&state.store)
        .and_then(|db| db.save_note(&id, &data, rev))
        .map_err(message)
}

#[tauri::command(async)]
pub fn notebook_resolve(
    state: State<Calendar>,
    id: String,
    rev: i64,
    remote_sha: String,
) -> Result<(), String> {
    lock(&state.store)
        .and_then(|db| db.resolve_note(&id, rev, &remote_sha))
        .map_err(message)
}

#[tauri::command(async)]
pub fn notebook_pending(state: State<Calendar>) -> Result<usize, String> {
    lock(&state.store)
        .and_then(|db| db.pending_notes())
        .map_err(message)
}

#[tauri::command(async)]
pub fn notebook_search_days(
    state: State<Calendar>,
    query: String,
    before: Option<String>,
    start: Option<String>,
    end: Option<String>,
) -> Result<Vec<DayMatch>, String> {
    lock(&state.store)
        .and_then(|db| db.search_days(&query, before.as_deref(), start.as_deref(), end.as_deref()))
        .map_err(message)
}

#[tauri::command]
pub async fn notebook_sync(app: AppHandle, pull_only: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let state = app.state::<Calendar>();
        let _serial = lock(&state.network)?;
        let Some(repo) = lock(&state.store)?.repo()? else {
            return Ok(());
        };
        let remote = Github::new(&repo, &load_token(&repo)?)?;
        remote.validate_private()?;
        if pull_only {
            sync_once(&state.store, &remote, true)
        } else {
            synchronize(&state.store, &remote)
        }
    })
    .await
    .map_err(|_| "记事本同步意外中断，本机笔记仍保留".to_string())?
    .map_err(message)
}

pub(crate) trait NoteRemote {
    fn index(&self) -> Result<BTreeMap<String, String>>;
    fn fetch(&self, sha: &str) -> Result<String>;
    fn put(&self, id: &str, data: &str, sha: Option<&str>) -> Result<String>;
}

fn synchronize(store: &Mutex<Store>, remote: &impl NoteRemote) -> Result<()> {
    match sync_once(store, remote, false) {
        Err(error) if should_refetch_after_write(&error) => sync_once(store, remote, false),
        result => result,
    }
}

fn sync_once(store: &Mutex<Store>, remote: &impl NoteRemote, pull_only: bool) -> Result<()> {
    let mut files = remote.index()?;
    let known = {
        let db = lock(store)?;
        let mut stmt = db
            .db
            .prepare("SELECT id,sha FROM notebook WHERE sha IS NOT NULL")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<rusqlite::Result<HashMap<_, _>>>()?
    };

    // 配置只允许创建，永不覆盖。先核验同一目录快照中的密钥归属，才允许交换密文。
    let remote_vault = files.remove("vault");
    let mut config = if let Some(sha) = remote_vault {
        if known.get("vault") != Some(&sha) {
            let data = remote.fetch(&sha)?;
            check_data("vault", &data, None)?;
            let db = lock(store)?;
            let tx = Transaction::new_unchecked(&db.db, TransactionBehavior::Immediate)?;
            if let Some(local) = db.config()? {
                ensure!(local == data, VAULT_CONFLICT);
                acknowledge(&tx, "vault", &sha, true)?;
            } else {
                install(&tx, "vault", &data, &sha)?;
            }
            tx.commit()?;
        }
        lock(store)?.config()?
    } else {
        ensure!(
            !known.contains_key("vault"),
            "仓库的私密配置已丢失，请先恢复 notes/vault.md"
        );
        None
    };

    let mut conflict = None;
    for (id, sha) in &files {
        if known.get(id) == Some(sha) {
            continue;
        }
        let data = remote.fetch(sha)?;
        // 缺少远端配置但目录已有密文时，不能把本机新配置绑定到这些文件。
        check_data(id, &data, config.as_deref())?;
        if let Some(error) = observe(&lock(store)?.db, id, &data, sha)? {
            conflict.get_or_insert(error);
        }
    }

    if pull_only {
        return conflict.map_or(Ok(()), Err);
    }
    if config.is_none() {
        let local = lock(store)?.config()?;
        if let Some(data) = &local {
            let sha = remote.put("vault", data, None)?;
            acknowledge(&lock(store)?.db, "vault", &sha, true)?;
        }
        config = local;
    }

    let pending = {
        let db = lock(store)?;
        let mut stmt = db
            .db
            .prepare("SELECT id FROM notebook WHERE dirty=1 AND id!='vault'")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for id in pending {
        let sha = files.get(&id).map(String::as_str);
        let upload = prepare(&lock(store)?.db, &id, sha, config.as_deref())?;
        if let Some((data, rev)) = upload {
            let sha = remote.put(&id, &data, sha)?;
            let db = lock(store)?;
            // 上传过程中允许继续保存。只确认实际发送的版本，后续编辑保持待同步。
            db.db.execute(
                "UPDATE notebook SET sha=?2,dirty=(rev<>?3),sent=NULL,conflict_sha=NULL WHERE id=?1",
                params![id,sha,rev],
            )?;
        }
    }
    conflict.map_or(Ok(()), Err)
}

fn prepare(
    db: &Connection,
    id: &str,
    sha: Option<&str>,
    config: Option<&str>,
) -> Result<Option<(String, i64)>> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let Some((data, rev)) = tx
        .query_row(
            "SELECT data,rev FROM notebook WHERE id=?1 AND dirty=1 AND (sha IS ?2 OR ?2 IS NULL)",
            params![id, sha],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )
        .optional()?
    else {
        return Ok(None); // 明密冲突尚未解决
    };
    check_data(id, &data, config)?;
    let digest = Sha256::digest(data.as_bytes());
    tx.execute(
        "UPDATE notebook SET sent=?2 WHERE id=?1",
        params![id, digest.as_slice()],
    )?;
    tx.commit()?;
    Ok(Some((data, rev)))
}

fn acknowledge(db: &Connection, id: &str, sha: &str, clean: bool) -> Result<()> {
    db.execute(
        "UPDATE notebook SET sha=?2,dirty=?3,sent=NULL,conflict_sha=NULL WHERE id=?1",
        params![id, sha, !clean],
    )?;
    Ok(())
}

fn install(db: &Connection, id: &str, data: &str, sha: &str) -> Result<()> {
    db.execute(
        "INSERT INTO notebook(id,sha,data,header,dirty) VALUES(?1,?2,?3,?4,0)
         ON CONFLICT(id) DO UPDATE SET sha=?2,data=?3,header=?4,rev=rev+1,
                                      dirty=0,sent=NULL,conflict_sha=NULL",
        params![id, sha, data, header(data)],
    )?;
    Ok(())
}

fn observe(db: &Connection, id: &str, data: &str, sha: &str) -> Result<Option<anyhow::Error>> {
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)?;
    let local = tx
        .query_row(
            "SELECT data,sent FROM notebook WHERE id=?1 AND dirty=1",
            [id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<Vec<u8>>>(1)?)),
        )
        .optional()?;
    if let Some((current, sent)) = local {
        // 若上次提交成功但丢了回执，比较已持久化的摘要，避免产生虚假冲突副本。
        if current == data || sent.is_some_and(|v| v == Sha256::digest(data.as_bytes()).as_slice())
        {
            acknowledge(&tx, id, sha, current == data)?;
            tx.commit()?;
            return Ok(None);
        }
        if current.starts_with(PRIVATE) != data.starts_with(PRIVATE) {
            if current.starts_with(PRIVATE) {
                tx.execute(
                    "UPDATE notebook SET conflict_sha=?2 WHERE id=?1",
                    params![id, sha],
                )?;
                tx.commit()?;
                return Ok(Some(anyhow!("NOTE_PRIVACY_CONFLICT {id} {sha} 仓库明文已有修改，请确认是否用本机私密版本覆盖")));
            }
            return Ok(Some(anyhow!(
                "NOTE_ENCRYPT_FIRST {id} 仓库版本已加密，请先将本机笔记转为私密再同步"
            )));
        }
        // 本机副本和原编号的远端版本必须同时落盘。密文与文件编号无关。
        tx.execute(
            "INSERT INTO notebook(id,data,header) SELECT ?2,data,header FROM notebook WHERE id=?1",
            params![id, Uuid::new_v4().to_string()],
        )?;
    }
    install(&tx, id, data, sha)?;
    tx.commit()?;
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{test_cipher, test_config};
    use std::{
        cell::{Cell, RefCell},
        path::Path,
    };

    const ID: &str = "4f705619-5a24-4d38-b3cb-c11fcf150ca1";

    fn local() -> Mutex<Store> {
        Mutex::new(Store::open(Path::new(":memory:")).unwrap())
    }

    #[derive(Default)]
    struct Fake {
        files: RefCell<BTreeMap<String, (String, String)>>,
        lost: Cell<bool>,
        writes: Cell<usize>,
        during_upload: RefCell<Option<Box<dyn FnOnce()>>>,
    }

    impl NoteRemote for Fake {
        fn index(&self) -> Result<BTreeMap<String, String>> {
            Ok(self
                .files
                .borrow()
                .iter()
                .map(|(id, (_, sha))| (id.clone(), sha.clone()))
                .collect())
        }
        fn fetch(&self, sha: &str) -> Result<String> {
            self.files
                .borrow()
                .values()
                .find(|(_, s)| s == sha)
                .map(|(data, _)| data.clone())
                .context("找不到版本")
        }
        fn put(&self, id: &str, data: &str, sha: Option<&str>) -> Result<String> {
            let mut files = self.files.borrow_mut();
            ensure!(files.get(id).map(|(_, s)| s.as_str()) == sha, "版本已变化");
            let version = self.writes.get() + 1;
            self.writes.set(version);
            let sha = format!("v{version}");
            files.insert(id.into(), (data.into(), sha.clone()));
            if let Some(edit) = self.during_upload.take() {
                edit();
            }
            ensure!(!self.lost.replace(false), "断网，回执丢失");
            Ok(sha)
        }
    }

    fn plain(body: &str) -> String {
        format!("<!--rili-note:{{\"id\":\"{ID}\"}}-->\n{body}")
    }

    fn secret(config: &str, body: &str) -> String {
        format!("{PRIVATE}{}", test_cipher(config, body))
    }

    #[test]
    fn gets_one_current_note_in_the_same_shape_as_list() -> Result<()> {
        let db = local();
        let store = lock(&db)?;
        assert!(store.note(ID)?.is_none());
        assert!(store.note("../vault").is_err());
        store.save_note("vault", &test_config(), 0)?;
        store.save_note(ID, &plain("旧版"), 0)?;
        store.save_note(ID, &plain("新版"), 1)?;
        for note in store.notes(None)? {
            let single = store.note(&note.id)?.unwrap();
            assert_eq!(serde_json::to_value(single)?, serde_json::to_value(note)?);
        }
        assert_eq!(store.note(ID)?.unwrap().rev, 2);
        Ok(())
    }

    #[test]
    fn startup_download_never_uploads_new_notes_or_vault() -> Result<()> {
        let remote = Fake::default();
        let db = local();
        let other = "10000000-0000-4000-8000-000000001000";
        remote.put(other, "remote", None)?;
        lock(&db)?.save_note(ID, &plain("local"), 0)?;
        lock(&db)?.save_note("vault", &test_config(), 0)?;
        sync_once(&db, &remote, true)?;
        assert_eq!(lock(&db)?.note(other)?.unwrap().data, "remote");
        assert_eq!(lock(&db)?.pending_notes()?, 2);
        assert_eq!(remote.writes.get(), 1);
        Ok(())
    }

    #[test]
    fn saves_large_notes_offline_and_rejects_stale_edits() -> Result<()> {
        let db = local();
        let data = plain(&"a".repeat(12 * 1024 * 1024));
        let server = Fake::default();
        {
            let store = lock(&db)?;
            for id in ["../vault", &ID.to_uppercase(), &ID.replace('-', "")] {
                assert!(store.save_note(id, "bad", 0).is_err());
            }
            assert_eq!(store.save_note(ID, &data, 0)?, 1);
            assert!(store.save_note(ID, "stale", 0).is_err());
            assert!(store.save_note(ID, "stale", 2).is_err());
            assert_eq!(store.pending_notes()?, 1);
            assert!(store
                .notes(Some(&HashMap::from([(ID.into(), 1)])))?
                .is_empty());
            assert_eq!(store.note_dates()?, vec![plain("").trim()]);
        }
        synchronize(&db, &server)?;
        let other = local();
        synchronize(&other, &server)?;
        assert_eq!(lock(&other)?.notes(None)?[0].data, data);
        Ok(())
    }

    #[test]
    fn old_receipt_does_not_clear_a_newer_edit() -> Result<()> {
        let db = std::rc::Rc::new(local());
        let server = Fake::default();
        lock(&db)?.save_note(ID, "已发送", 0)?;
        let writer = db.clone();
        server.during_upload.replace(Some(Box::new(move || {
            writer
                .try_lock()
                .unwrap()
                .save_note(ID, "新修改", 1)
                .unwrap();
        })));
        synchronize(&db, &server)?;
        assert_eq!(server.files.borrow()[ID].0, "已发送");
        assert_eq!(lock(&db)?.pending_notes()?, 1);
        synchronize(&db, &server)?;
        assert_eq!(server.files.borrow()[ID].0, "新修改");
        assert_eq!(lock(&db)?.pending_notes()?, 0);
        Ok(())
    }

    #[test]
    fn edits_survive_lost_receipt_and_restart() -> Result<()> {
        let path = std::env::temp_dir().join(format!("{}.sqlite3", Uuid::new_v4()));
        let server = Fake::default();
        {
            let db = Mutex::new(Store::open(&path)?);
            lock(&db)?.save_note(ID, "一", 0)?;
            server.lost.set(true);
            assert!(synchronize(&db, &server).is_err());
            lock(&db)?.save_note(ID, "二", 1)?;
        }
        {
            let db = Mutex::new(Store::open(&path)?);
            synchronize(&db, &server)?;
            assert_eq!(server.writes.get(), 2);
            assert_eq!(server.files.borrow()[ID].0, "二");
            assert_eq!(lock(&db)?.pending_notes()?, 0);
            assert_eq!(lock(&db)?.notes(None)?.len(), 1);
        }
        std::fs::remove_file(path)?;
        Ok(())
    }

    #[test]
    fn keeps_both_concurrent_versions_and_calendar_links() -> Result<()> {
        let (a, b, server) = (local(), local(), Fake::default());
        lock(&a)?.save_note(ID, &plain("初稿"), 0)?;
        synchronize(&a, &server)?;
        synchronize(&b, &server)?;
        lock(&a)?.save_note(ID, &plain("家"), 1)?;
        lock(&b)?.save_note(ID, &plain("公司"), 1)?;
        synchronize(&a, &server)?;
        synchronize(&b, &server)?;
        synchronize(&a, &server)?;
        assert_eq!(server.files.borrow().len(), 2);
        for db in [a, b] {
            let db = lock(&db)?;
            let notes = db.notes(None)?;
            let headers = db.note_dates()?;
            assert_eq!(notes.len(), 2);
            for note in notes {
                assert_eq!(note.data, plain(if note.id == ID { "家" } else { "公司" }));
                assert!(headers.iter().any(|line| line.contains(&note.id)));
            }
            assert_eq!(db.pending_notes()?, 0);
        }
        Ok(())
    }

    #[test]
    fn immutable_config_prevents_cross_vault_uploads_and_orphan_binding() -> Result<()> {
        let (db, server) = (local(), Fake::default());
        let (a, b) = (test_config(), test_config());
        lock(&db)?.save_note("vault", &a, 0)?;
        assert!(lock(&db)?.save_note("vault", &b, 1).is_err());
        assert!(lock(&db)?
            .save_note(ID, &secret(&b, "错误密钥"), 0)
            .is_err());
        lock(&db)?.save_note(ID, &secret(&a, "本机"), 0)?;
        server.put("vault", &b, None)?;
        assert!(synchronize(&db, &server).is_err());
        assert_eq!(server.files.borrow()["vault"].0, b);
        assert_eq!(lock(&db)?.config()?, Some(a));
        assert_eq!(server.files.borrow().len(), 1);
        server.files.borrow_mut().clear();
        server.put(ID, &secret(&b, "无配置"), None)?;
        assert!(synchronize(&db, &server).is_err());
        assert!(!server.files.borrow().contains_key("vault"));
        Ok(())
    }

    #[test]
    fn converts_in_place_and_blocks_plaintext_conflict_copies() -> Result<()> {
        let (a, b, server) = (local(), local(), Fake::default());
        let config = test_config();
        lock(&a)?.save_note(ID, &plain("初稿"), 0)?;
        synchronize(&a, &server)?;
        synchronize(&b, &server)?;
        let cipher = secret(&config, "私密版本");
        lock(&a)?.save_note("vault", &config, 0)?;
        lock(&a)?.save_note(ID, &cipher, 1)?;
        assert!(lock(&a)?.note_dates()?.is_empty());
        lock(&b)?.save_note(ID, &plain("其他修改"), 1)?;
        synchronize(&b, &server)?;
        let err = synchronize(&a, &server).unwrap_err().to_string();
        let sha = server.files.borrow()[ID].1.clone();
        assert!(err.starts_with(&format!("NOTE_PRIVACY_CONFLICT {ID} {sha}")));
        assert!(lock(&a)?.resolve_note(ID, 1, &sha).is_err());
        assert!(lock(&a)?.resolve_note(ID, 2, "unknown").is_err());
        lock(&a)?.resolve_note(ID, 2, &sha)?;
        synchronize(&a, &server)?;
        assert_eq!(server.files.borrow()[ID].0, cipher);
        lock(&b)?.save_note(ID, &plain("更多修改"), 2)?;
        assert!(synchronize(&b, &server)
            .unwrap_err()
            .to_string()
            .starts_with("NOTE_ENCRYPT_FIRST"));
        assert_eq!(server.files.borrow().len(), 2);
        lock(&b)?.save_note(ID, &secret(&config, "更多修改"), 3)?;
        synchronize(&b, &server)?;
        assert_eq!(server.files.borrow().len(), 3);
        assert!(server
            .files
            .borrow()
            .iter()
            .all(|(id, (data, _))| id == "vault" || data.starts_with(PRIVATE)));
        Ok(())
    }

    #[test]
    fn searches_calendar_literally_in_reverse_date_order() -> Result<()> {
        let db = local();
        let db = lock(&db)?;
        for n in 1..=101 {
            db.edit(&format!("{n:04}-01-01"), "", "ABC %_")?;
        }
        assert_eq!(db.search_days("", None, None, None)?.len(), 100);
        assert!(db.search_days("a%", None, None, None)?.is_empty());
        let days = db.search_days("abc %_", None, None, None)?;
        assert_eq!(days.len(), 100);
        assert_eq!(days[0].date, "0101-01-01");
        let tail = db.search_days("abc %_", Some(&days.last().unwrap().date), None, None)?;
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].date, "0001-01-01");
        assert_eq!(db.search_days("0003-01", None, None, None)?.len(), 1);
        let bounded = db.search_days("", None, Some("0002-01-01"), Some("0003-01-01"))?;
        assert_eq!(
            bounded
                .iter()
                .map(|day| day.date.as_str())
                .collect::<Vec<_>>(),
            ["0003-01-01", "0002-01-01"]
        );
        db.edit(
            "2028-02-29",
            "",
            "春<strong>游</strong><!--rili:format-v1-->",
        )?;
        assert_eq!(
            db.search_days("春游", None, None, None)?[0].date,
            "2028-02-29"
        );
        Ok(())
    }
}
