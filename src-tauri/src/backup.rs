//! Local, read-only snapshots. Restoration creates copies through the normal editor.
use anyhow::{ensure, Context, Result};
use chrono::NaiveDate;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::{
    fs::{self, DirBuilder},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::Path,
    sync::Mutex,
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

static WRITER: Mutex<()> = Mutex::new(());

fn parse(name: &str) -> Result<NaiveDate> {
    let date = name.strip_suffix("-manual").unwrap_or(name);
    let value = NaiveDate::parse_from_str(date, "%Y-%m-%d")?;
    ensure!(value.to_string() == date, "备份日期无效");
    Ok(value)
}

fn readonly(path: &Path) -> Result<Connection> {
    ensure!(path.symlink_metadata()?.is_file(), "备份路径无效");
    Ok(Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?)
}

fn snapshot(root: &Path, today: NaiveDate, manual: bool) -> Result<Vec<String>> {
    let _lock = crate::sync::lock(&WRITER)?;
    let folder = root.join("Backups");
    DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(&folder)?;
    ensure!(folder.symlink_metadata()?.is_dir(), "备份目录无效");
    let key = if manual {
        format!("{today}-manual")
    } else {
        today.to_string()
    };
    let dest = folder.join(format!("{key}.sqlite3"));
    if manual || !dest.exists() {
        let db = readonly(&root.join("calendar.sqlite3"))?;
        let has_data: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM days WHERE body<>'') OR EXISTS(SELECT 1 FROM notebook)",
            [],
            |r| r.get(0),
        )?;
        if has_data {
            // VACUUM INTO includes committed WAL pages and omits discarded rows.
            let tmp = folder.join(format!(".{}.tmp", Uuid::new_v4()));
            let write = || -> Result<()> {
                db.execute("VACUUM INTO ?1", [tmp.to_str().context("备份路径无效")?])?;
                fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
                let check: String =
                    readonly(&tmp)?.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
                ensure!(check == "ok", "备份校验未通过");
                fs::File::open(&tmp)?.sync_all()?;
                fs::rename(&tmp, &dest)?;
                Ok(())
            };
            if let Err(error) = write() {
                let _ = fs::remove_file(&tmp);
                return Err(error);
            }
        }
    }
    let mut result = vec![];
    for entry in fs::read_dir(&folder)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let name = entry.file_name();
        let Some(key) = name.to_str().and_then(|f| f.strip_suffix(".sqlite3")) else {
            continue;
        };
        let Ok(date) = parse(key) else { continue };
        if (today - date).num_days() >= 30 {
            fs::remove_file(entry.path())?;
        } else {
            result.push(key.to_owned());
        }
    }
    result.sort_unstable_by(|a, b| b.cmp(a));
    Ok(result)
}

#[tauri::command]
pub async fn backup_run(app: AppHandle, manual: bool) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<_> {
        let root = app.path().app_data_dir()?;
        let today: String =
            Connection::open_in_memory()?
                .query_row("SELECT date('now','localtime')", [], |r| r.get(0))?;
        snapshot(&root, parse(&today)?, manual)
    })
    .await
    .map_err(|_| "备份任务意外中断".to_string())?
    .map_err(crate::message)
}

fn open(root: &Path, key: &str) -> Result<Connection> {
    parse(key)?;
    readonly(&root.join("Backups").join(format!("{key}.sqlite3")))
}

#[derive(Serialize)]
pub struct Item {
    id: String,
    header: Option<String>,
    private: bool,
}

fn index(db: &Connection) -> Result<Vec<Item>> {
    let mut query=db.prepare("SELECT date,NULL,0 FROM days WHERE body<>'' UNION ALL
        SELECT id,header,substr(data,1,15)='rili:private:1'||char(10) FROM notebook WHERE id<>'vault' ORDER BY 1 DESC")?;
    let rows = query.query_map([], |r| {
        Ok(Item {
            id: r.get(0)?,
            header: r.get(1)?,
            private: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[tauri::command(async)]
pub fn backup_index(app: AppHandle, key: String) -> Result<Vec<Item>, String> {
    (|| index(&open(&app.path().app_data_dir()?, &key)?))().map_err(crate::message)
}

fn record(db: &Connection, id: &str) -> Result<String> {
    let sql = if Uuid::parse_str(id).is_ok() {
        "SELECT data FROM notebook WHERE id=?1"
    } else {
        ensure!(id.len() == 10, "备份条目无效");
        parse(id)?;
        "SELECT body FROM days WHERE date=?1"
    };
    Ok(db.query_row(sql, [id], |r| r.get(0))?)
}

#[tauri::command(async)]
pub fn backup_record(app: AppHandle, key: String, id: String) -> Result<String, String> {
    (|| record(&open(&app.path().app_data_dir()?, &key)?, &id))().map_err(crate::message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    #[test]
    fn snapshots_include_wal_and_preserve_private_payload_and_old_versions() -> Result<()> {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&root)?;
        let db = Store::open(&root.join("calendar.sqlite3"))?;
        let day = parse("2028-03-01")?;
        assert!(snapshot(&root, day, false)?.is_empty());
        db.edit("2028-02-29", "", "old")?;
        let id = Uuid::new_v4().to_string();
        db.db.execute(
            "INSERT INTO notebook(id,data) VALUES(?1,?2)",
            [&id, "rili:private:1\ncipher"],
        )?;
        snapshot(&root, day, false)?;
        db.edit("2028-02-29", "old", "new")?;
        snapshot(&root, day, false)?;
        snapshot(&root, day, true)?;
        let original = open(&root, "2028-03-01")?;
        assert_eq!(record(&original, "2028-02-29")?, "old");
        assert_eq!(
            record(&open(&root, "2028-03-01-manual")?, "2028-02-29")?,
            "new"
        );
        assert!(index(&original)?
            .iter()
            .any(|item| item.id == id && item.private && item.header.is_none()));
        assert_eq!(record(&original, &id)?, "rili:private:1\ncipher");
        assert!(open(&root, "../calendar").is_err());
        assert!(record(&original, "vault").is_err());
        assert!(original.execute("DELETE FROM days", []).is_err());
        let extra = root.join("Backups/user.sqlite3");
        fs::write(&extra, "keep")?;
        assert_eq!(snapshot(&root, parse("2028-03-30")?, false)?.len(), 3);
        assert_eq!(snapshot(&root, parse("2028-03-31")?, false)?.len(), 2);
        assert!(extra.exists());
        fs::remove_dir_all(root)?;
        Ok(())
    }
}
