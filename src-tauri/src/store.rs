use anyhow::{ensure, Result};
use chrono::NaiveDate;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Conflict {
    pub remote: String,
    pub sha: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Day {
    pub date: String,
    pub body: String,
    pub revision: i64,
    pub conflict: Option<Conflict>,
    #[serde(skip)]
    pub base: String,
    #[serde(skip)]
    pub sha: Option<String>,
    #[serde(skip)]
    pub dirty: bool,
    #[serde(skip)]
    pub inflight: Option<String>,
    #[serde(skip)]
    delete_requested: bool,
    // 发生冲突后编辑器仍可能提交更早打开的草稿。依次展示多出来的版本。
    #[serde(skip)]
    alternatives: Vec<String>,
}

impl Day {
    fn remember(&mut self, body: String) {
        if self.conflict.as_ref().is_some_and(|c| c.remote == body)
            || self.alternatives.contains(&body)
        {
            return;
        }
        self.alternatives.push(body);
    }

    fn set_baseline(&mut self, text: &str, sha: Option<&str>) {
        self.base = text.to_owned();
        self.sha = sha.map(str::to_owned);
        if let Some(conflict) = &mut self.conflict {
            conflict.sha.clone_from(&self.sha);
        }
    }

    fn acknowledge(&mut self, text: &str, sha: Option<&str>) {
        self.inflight = None;
        self.set_baseline(text, sha);
        self.delete_requested = self.body.is_empty() && sha.is_some();
    }

    fn record_delete_intent(&mut self) {
        self.delete_requested = self.body.is_empty()
            && (self.sha.is_some() || self.inflight.as_ref().is_some_and(|s| !s.is_empty()));
    }

    fn set_conflict(&mut self, alternative: String) {
        self.conflict = Some(Conflict {
            remote: alternative,
            sha: self.sha.clone(),
        });
    }
}

#[derive(serde::Serialize, Debug, Default, PartialEq)]
pub struct Changes {
    pub months: std::collections::BTreeSet<String>,
    pub notebook: bool,
}

pub struct Store {
    pub(crate) db: Connection,
}

const DAY_COLUMNS: &str =
    "date, body, revision, base, sha, alternate, alternatives, inflight, delete_requested";
const PENDING: &str =
    "(body<>base OR alternate IS NOT NULL OR inflight IS NOT NULL OR delete_requested)";
const CONFLICTED: &str = "alternate IS NOT NULL";
// Match candidate days only. The calendar's Markdown parser handles formatting,
// completion and time in the same way for both reminders and continuations.
const SCHEDULED: &str = "alternate IS NULL AND (instr(body,'⏰')>0 OR instr(body,'天〕')>0)";

#[derive(Deserialize)]
pub struct PlanEdit {
    date: String,
    before: String,
    body: String,
}

impl Store {
    pub fn edit_plans(&self, edits: Vec<PlanEdit>) -> Result<()> {
        ensure!((1..=367).contains(&edits.len()), "请选择要修改的日期");
        let mut seen = std::collections::HashSet::new();
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        for edit in edits {
            ensure!(seen.insert(edit.date.clone()), "日期重复");
            Self::update_in(&tx, &edit.date, |day| {
                ensure!(day.conflict.is_none(), "{} 有冲突，请先处理", day.date);
                ensure!(
                    day.body == edit.before,
                    "{} 的内容已变化，请刷新后重试",
                    day.date
                );
                if day.body != edit.body {
                    day.body = edit.body;
                    day.record_delete_intent();
                }
                Ok(())
            })?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS days (
                 date TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL,
                 revision INTEGER NOT NULL, base TEXT NOT NULL, sha TEXT,
                 alternate TEXT, alternatives TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS notebook (
                 id TEXT PRIMARY KEY NOT NULL, rev INTEGER NOT NULL DEFAULT 1, sha TEXT,
                 dirty INTEGER NOT NULL DEFAULT 1, sent BLOB, conflict_sha TEXT,
                 header TEXT, data TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS notebook_pending ON notebook(id) WHERE dirty=1;
             CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);",
        )?;
        let tx = Transaction::new_unchecked(&db, TransactionBehavior::Immediate)?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version == 0 {
            tx.execute_batch(
                "ALTER TABLE days ADD COLUMN inflight TEXT;
                 ALTER TABLE days ADD COLUMN delete_requested INTEGER NOT NULL DEFAULT 0;
                 UPDATE days SET delete_requested=1 WHERE body='' AND base<>'' AND sha IS NOT NULL;
                 PRAGMA user_version=1;",
            )?;
        }
        tx.execute_batch(&format!(
            "CREATE INDEX IF NOT EXISTS days_pending ON days(date) WHERE {PENDING};
             CREATE INDEX IF NOT EXISTS days_conflicted ON days(date) WHERE {CONFLICTED};
             CREATE INDEX IF NOT EXISTS days_scheduled ON days(date) WHERE {SCHEDULED};"
        ))?;
        tx.commit()?;
        Ok(Self { db })
    }

    #[cfg(test)]
    pub fn days(&self) -> Result<Vec<Day>> {
        self.window("0001-01-01", "9999-12-31")
    }

    pub fn window(&self, start: &str, end: &str) -> Result<Vec<Day>> {
        self.window_including(start, end, CONFLICTED)
    }

    pub fn scheduled(&self, start: &str, end: &str) -> Result<Vec<Day>> {
        // A range lasts at most 366 days. Include future alarms even while
        // browsing another year. Keep the ordinary editor window unchanged.
        let mut query = self.db.prepare_cached(&format!(
            "SELECT {DAY_COLUMNS}, {PENDING} FROM days INDEXED BY days_scheduled
             WHERE {SCHEDULED} AND (
               (date BETWEEN COALESCE(date(?1,'-365 days'),'0001-01-01') AND ?2)
               OR (date>=date('now','localtime') AND instr(body,'⏰')>0)
             ) ORDER BY date"
        ))?;
        let rows = query.query_map([start, end], decode_day)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn sync_candidates(&self, start: &str, end: &str) -> Result<Vec<Day>> {
        self.window_including(start, end, PENDING)
    }

    fn window_including(&self, start: &str, end: &str, extra: &str) -> Result<Vec<Day>> {
        validate_date(start)?;
        validate_date(end)?;
        ensure!(start <= end, "日期范围无效");
        // 先从日期索引与局部索引选出主键，只读取实际需要传回的正文。
        let sql = format!(
            "SELECT {DAY_COLUMNS}, {PENDING} FROM days WHERE date IN (
                 SELECT date FROM days WHERE date BETWEEN ?1 AND ?2
                 UNION SELECT date FROM days WHERE {extra}
             ) ORDER BY date"
        );
        let mut query = self.db.prepare_cached(&sql)?;
        let rows = query.query_map([start, end], decode_day)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    // Compare only file versions. Never load note bodies or hold SQLite during network I/O.
    pub fn changes(
        &self,
        mut days: std::collections::BTreeMap<String, String>,
        mut notes: std::collections::BTreeMap<String, String>,
        pull_only: bool,
    ) -> Result<Changes> {
        let mut changes = Changes::default();
        let mut query = self
            .db
            .prepare(&format!("SELECT date, sha, {PENDING} FROM days"))?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let date: String = row.get(0)?;
            let sha: Option<String> = row.get(1)?;
            if days.remove(&date) != sha || (!pull_only && row.get::<_, bool>(2)?) {
                validate_date(&date)?;
                changes.months.insert(date[..7].to_owned());
            }
        }
        changes
            .months
            .extend(days.keys().map(|date| date[..7].to_owned()));

        let mut query = self.db.prepare("SELECT id, sha, dirty FROM notebook")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let sha: Option<String> = row.get(1)?;
            if notes.remove(&id) != sha || (!pull_only && row.get::<_, bool>(2)?) {
                changes.notebook = true;
                break;
            }
        }
        changes.notebook |= !notes.is_empty();
        Ok(changes)
    }

    pub fn counts(&self) -> Result<(usize, usize)> {
        let sql = format!(
            "SELECT (SELECT COUNT(*) FROM days WHERE {PENDING}),
                    (SELECT COUNT(*) FROM days WHERE {CONFLICTED})"
        );
        Ok(self
            .db
            .prepare_cached(&sql)?
            .query_row([], |row| Ok((row.get(0)?, row.get(1)?)))?)
    }

    pub fn day(&self, date: &str) -> Result<Day> {
        validate_date(date)?;
        read_day(&self.db, date)
    }

    pub fn repo(&self) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM settings WHERE name='repo'", [], |row| {
                row.get(0)
            })
            .optional()?)
    }

    pub fn bind(&self, repo: &str) -> Result<()> {
        ensure!(!repo.trim().is_empty(), "仓库名称为空");
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT OR IGNORE INTO settings(name, value) VALUES ('repo', ?1)",
            [repo],
        )?;
        let bound: String =
            tx.query_row("SELECT value FROM settings WHERE name='repo'", [], |r| {
                r.get(0)
            })?;
        ensure!(bound.eq_ignore_ascii_case(repo), "心迹已绑定仓库 {bound}");
        tx.execute("DELETE FROM settings WHERE name='signed_out'", [])?;
        tx.commit()?;
        Ok(())
    }

    pub fn edit(&self, date: &str, before: &str, body: &str) -> Result<()> {
        self.update(date, |day| {
            if before == body {
                return Ok(());
            }
            if let Some(merged) = merge_text(before, body, &day.body) {
                day.body = merged;
            } else {
                let previous = std::mem::replace(&mut day.body, body.to_owned());
                if day.conflict.is_some() {
                    day.remember(previous);
                } else {
                    day.set_conflict(previous);
                }
            }
            day.record_delete_intent();
            Ok(())
        })
    }

    pub fn begin_upload(&self, date: &str, sent_body: &str) -> Result<()> {
        self.update(date, |day| {
            ensure!(day.conflict.is_none(), "日期内容已出现冲突，请先处理");
            ensure!(day.inflight.is_none(), "上次同步仍待确认，请先核对远端版本");
            day.inflight = Some(sent_body.to_owned());
            if day.body.is_empty() && !sent_body.is_empty() {
                day.delete_requested = true;
            }
            Ok(())
        })
    }

    pub fn observe(&self, date: &str, remote_body: &str, remote_sha: Option<&str>) -> Result<()> {
        ensure!(
            remote_sha.is_some() || remote_body.is_empty(),
            "远端文件缺少 SHA"
        );
        self.update(date, |day| {
            let sent = day.inflight.take();
            if sent.as_deref() == Some(remote_body)
                && remote_body.is_empty() == remote_sha.is_none()
            {
                day.acknowledge(remote_body, remote_sha);
                return Ok(());
            }
            if day.base == remote_body && day.sha.is_some() == remote_sha.is_some() {
                day.set_baseline(remote_body, remote_sha);
                if remote_sha.is_none() {
                    day.delete_requested = false;
                }
                return Ok(());
            }
            if let Some(previous) = day.conflict.take() {
                // 若以前的比较对象还包括未上传的本地修改，不能让一次拉取把它丢掉。
                if previous.remote != day.base && previous.remote != remote_body {
                    day.remember(previous.remote);
                }
                day.set_conflict(remote_body.to_owned());
            } else {
                let mut merged = merge_text(&day.base, &day.body, remote_body);
                if let Some(sent) = sent.filter(|s| s != &day.body) {
                    // 两种时序都可能：此前提交未落地，或落地后又被其他设备更新。
                    // 仅两种基线得到同一结果时才自动合并，防止覆盖用户撤回的文字。
                    if merged != merge_text(&sent, &day.body, remote_body) {
                        merged = None;
                    }
                }
                if day.delete_requested && !remote_body.is_empty() && day.base != remote_body {
                    merged = None;
                }
                if let Some(body) = merged {
                    day.body = body;
                } else {
                    day.set_conflict(remote_body.to_owned());
                }
            }
            day.set_baseline(remote_body, remote_sha);
            if remote_sha.is_none() || !day.body.is_empty() {
                day.delete_requested = false;
            }
            Ok(())
        })
    }

    pub fn ack(&self, date: &str, sent_body: &str, sha: Option<&str>) -> Result<()> {
        ensure!(
            sent_body.is_empty() == sha.is_none(),
            "远端回执与文件操作不一致"
        );
        self.update(date, |day| {
            ensure!(
                day.inflight.as_deref().is_none_or(|s| s == sent_body),
                "同步回执与在途版本不一致"
            );
            day.acknowledge(sent_body, sha);
            Ok(())
        })
    }

    #[cfg(test)]
    pub fn resolve(&self, date: &str, body: &str, remote_sha: Option<&str>) -> Result<()> {
        self.resolve_checked(date, body, remote_sha, None)
    }

    pub fn resolve_at_revision(
        &self,
        date: &str,
        body: &str,
        remote_sha: Option<&str>,
        revision: i64,
    ) -> Result<()> {
        self.resolve_checked(date, body, remote_sha, Some(revision))
    }

    fn resolve_checked(
        &self,
        date: &str,
        body: &str,
        sha: Option<&str>,
        revision: Option<i64>,
    ) -> Result<()> {
        self.update(date, |day| {
            let Some(conflict) = &day.conflict else {
                anyhow::bail!("此日期的冲突已经处理");
            };
            ensure!(
                conflict.sha.as_deref() == sha && revision.is_none_or(|r| r == day.revision),
                "此日期的版本已更新，请重新查看后处理"
            );
            day.body = body.to_owned();
            day.record_delete_intent();
            day.conflict = None;
            day.alternatives.retain(|text| text != body);
            if !day.alternatives.is_empty() {
                let next = day.alternatives.remove(0);
                day.set_conflict(next);
            }
            Ok(())
        })
    }

    fn update(&self, date: &str, change: impl FnOnce(&mut Day) -> Result<()>) -> Result<()> {
        // 先占用写事务，防止两个进程从同一旧版本分别构造覆盖写。
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        Self::update_in(&tx, date, change)?;
        tx.commit()?;
        Ok(())
    }

    fn update_in(
        tx: &Transaction<'_>,
        date: &str,
        change: impl FnOnce(&mut Day) -> Result<()>,
    ) -> Result<()> {
        validate_date(date)?;
        let previous = read_day(tx, date)?;
        let mut day = previous.clone();
        change(&mut day)?;
        if day != previous {
            let alternatives = serde_json::to_string(&day.alternatives)?;
            tx.execute(
                "INSERT INTO days(date, body, revision, base, sha, alternate, alternatives, inflight, delete_requested)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(date) DO UPDATE SET body=excluded.body, revision=excluded.revision,
                   base=excluded.base, sha=excluded.sha, alternate=excluded.alternate,
                   alternatives=excluded.alternatives, inflight=excluded.inflight,
                   delete_requested=excluded.delete_requested",
                params![
                    date,
                    day.body,
                    previous.revision + 1,
                    day.base,
                    day.sha,
                    day.conflict.as_ref().map(|c| &c.remote),
                    alternatives,
                    day.inflight,
                    day.delete_requested
                ],
            )?;
        }
        Ok(())
    }
}

fn validate_date(date: &str) -> Result<()> {
    let valid = date.len() == 10
        && !date.starts_with("0000")
        && NaiveDate::parse_from_str(date, "%Y-%m-%d")
            .is_ok_and(|parsed| parsed.format("%Y-%m-%d").to_string() == date);
    ensure!(valid, "日期无效，请使用 YYYY-MM-DD");
    Ok(())
}

fn read_day(db: &Connection, date: &str) -> Result<Day> {
    let sql = format!("SELECT {DAY_COLUMNS}, {PENDING} FROM days WHERE date=?1");
    let stored = db
        .prepare_cached(&sql)?
        .query_row([date], decode_day)
        .optional()?;
    Ok(stored.unwrap_or_else(|| Day {
        date: date.to_owned(),
        ..Day::default()
    }))
}

fn decode_day(row: &Row<'_>) -> rusqlite::Result<Day> {
    let body: String = row.get(1)?;
    let base: String = row.get(3)?;
    let sha: Option<String> = row.get(4)?;
    let alternate: Option<String> = row.get(5)?;
    let conflict = alternate.map(|remote| Conflict {
        remote,
        sha: sha.clone(),
    });
    let alternatives = serde_json::from_str(&row.get::<_, String>(6)?).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let inflight: Option<String> = row.get(7)?;
    let delete_requested = row.get(8)?;
    Ok(Day {
        date: row.get(0)?,
        revision: row.get(2)?,
        dirty: row.get(9)?,
        body,
        base,
        sha,
        conflict,
        alternatives,
        inflight,
        delete_requested,
    })
}

fn merge_text(base: &str, local: &str, other: &str) -> Option<String> {
    if local == other || other == base {
        return Some(local.to_owned());
    }
    if local == base {
        return Some(other.to_owned());
    }
    if local.is_empty() || other.is_empty() {
        return None;
    }
    if let Ok(merged) = diffy::merge(base, local, other) {
        return Some(merged);
    }
    merge_adjacent(base, local, other)
}

// diff3 会把相邻两行的修改归到同一冲突块。按原文行范围重放不相交的修改，
// 保留每一行的内容和行尾；同一位置的不同插入仍然需要用户决定先后顺序。
fn merge_adjacent(base: &str, local: &str, other: &str) -> Option<String> {
    fn terminated(text: &str) -> Cow<'_, str> {
        if text.is_empty() || text.ends_with('\n') {
            Cow::Borrowed(text)
        } else {
            Cow::Owned(format!("{text}\n"))
        }
    }

    let trailing_newline = if base.ends_with('\n') == local.ends_with('\n') {
        other.ends_with('\n')
    } else {
        local.ends_with('\n')
    };
    let base = terminated(base);
    let lines: Vec<_> = base.split_inclusive('\n').collect();
    let mut patches = Vec::new();
    let mut options = diffy::DiffOptions::new();
    options.set_context_len(0);
    for version in [local, other] {
        let version = terminated(version);
        for hunk in options.create_patch(&base, &version).hunks() {
            let range = hunk.old_range();
            let start = range.start() - usize::from(!range.is_empty());
            let replacement: String = hunk
                .lines()
                .iter()
                .filter_map(|line| match line {
                    diffy::Line::Insert(s) | diffy::Line::Context(s) => Some(*s),
                    diffy::Line::Delete(_) => None,
                })
                .collect();
            patches.push((start, start + range.len(), replacement));
        }
    }
    patches.sort_unstable();
    patches.dedup();
    let mut merged = String::new();
    let mut cursor = 0;
    let mut insertion = None;
    for (start, end, replacement) in patches {
        if start < cursor || (start == end && insertion == Some(start)) {
            return None;
        }
        merged.extend(lines[cursor..start].iter().copied());
        merged.push_str(&replacement);
        cursor = end;
        insertion = (start == end).then_some(start);
    }
    merged.extend(lines[cursor..].iter().copied());
    if !trailing_newline && merged.ends_with('\n') {
        merged.pop();
    }
    Some(merged)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DATE: &str = "2026-12-10";

    fn memory() -> Store {
        Store::open(Path::new(":memory:")).unwrap()
    }

    #[test]
    fn scheduled_days_include_earlier_starts_and_future_alarms() -> Result<()> {
        let db = memory();
        db.edit("2026-12-31", "", "〔3天〕 跨年")?;
        db.edit("2027-01-01", "", "普通计划")?;
        db.edit("9998-05-01", "", "⏰08:30 出发")?;
        let read = || db.scheduled("2027-01-01", "2027-01-31");
        assert_eq!(
            read()?.into_iter().map(|d| d.date).collect::<Vec<_>>(),
            ["2026-12-31", "9998-05-01"]
        );
        db.edit("2026-12-31", "〔3天〕 跨年", "跨年")?;
        db.edit("9998-05-01", "⏰08:30 出发", "")?;
        assert!(read()?.is_empty());
        Ok(())
    }

    #[test]
    fn plan_move_is_atomic_across_years_and_rejects_stale_targets() -> Result<()> {
        let db = memory();
        let from = "2026-12-31";
        let to = "2027-01-01";
        db.edit(from, "", "跨年")?;
        db.ack(from, "跨年", Some("sha"))?;
        db.edit(to, "", "会议")?;
        let changes = |before: &str| {
            vec![
                PlanEdit {
                    date: from.into(),
                    before: "跨年".into(),
                    body: String::new(),
                },
                PlanEdit {
                    date: to.into(),
                    before: before.into(),
                    body: "会议\n跨年".into(),
                },
            ]
        };
        assert!(db.edit_plans(changes("")).is_err());
        assert_eq!(db.day(from)?.body, "跨年");
        db.edit_plans(changes("会议"))?;
        assert!(db.day(from)?.delete_requested);
        assert_eq!(db.day(to)?.body, "会议\n跨年");
        assert_eq!(db.counts()?, (2, 0));
        Ok(())
    }

    #[test]
    fn rejects_invalid_dates_at_every_entry_point() {
        let store = memory();
        for date in ["2026-02-29", "2026-2-03", "0000-01-01", "2026/01/02", "日"] {
            assert!(store.day(date).is_err());
            assert!(store.edit(date, "", "x").is_err());
            assert!(store.observe(date, "", None).is_err());
            assert!(store.ack(date, "", None).is_err());
            assert!(store.resolve(date, "", None).is_err());
        }
        assert!(store.day("2028-02-29").is_ok());
    }

    #[test]
    fn offline_edits_and_repository_binding_survive_reopening() {
        let path = std::env::temp_dir().join(format!(
            "rili-store-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let store = Store::open(&path).unwrap();
            assert!(store.days().unwrap().is_empty());
            assert_eq!(store.repo().unwrap(), None);
            store.bind("owner/calendar").unwrap();
            store.edit(DATE, "", "买蛋糕").unwrap();
        }
        {
            let store = Store::open(&path).unwrap();
            assert_eq!(store.repo().unwrap().as_deref(), Some("owner/calendar"));
            store.bind("owner/calendar").unwrap();
            assert!(store.bind("another/calendar").is_err());
            let days = store.days().unwrap();
            assert_eq!(days.len(), 1);
            assert_eq!(days[0].date, DATE);
            assert_eq!(days[0].body, "买蛋糕");
            assert!(days[0].dirty && days[0].revision > 0);
            let json = serde_json::to_value(&days[0]).unwrap();
            for private in ["base", "sha", "dirty", "inflight", "delete_requested"] {
                assert!(json.get(private).is_none());
            }
            assert_eq!(json["body"], "买蛋糕");
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn window_keeps_only_visible_dates_and_out_of_window_conflicts() {
        let store = memory();
        store.observe("2024-01-01", "不用加载", Some("s")).unwrap();
        store.edit("2025-01-01", "", "另一月草稿").unwrap();
        store.observe("2025-03-01", "原文", Some("s")).unwrap();
        store.edit("2025-03-01", "原文", "本地").unwrap();
        store.observe("2025-03-01", "远端", Some("r")).unwrap();
        store
            .observe("2026-12-01", "窗口第一天", Some("s"))
            .unwrap();
        store.edit(DATE, "", "待同步").unwrap();
        store
            .observe("2026-12-31", "窗口最后一天", Some("s"))
            .unwrap();
        store.observe("2027-01-01", "不可见", Some("s")).unwrap();
        let dates = |days: Vec<Day>| days.into_iter().map(|day| day.date).collect::<Vec<_>>();
        assert_eq!(
            dates(store.window("2026-12-01", "2026-12-31").unwrap()),
            ["2025-03-01", "2026-12-01", DATE, "2026-12-31"]
        );
        assert_eq!(
            dates(store.sync_candidates("2026-12-01", "2026-12-31").unwrap()),
            ["2025-01-01", "2025-03-01", "2026-12-01", DATE, "2026-12-31"]
        );
        assert_eq!(store.counts().unwrap(), (3, 1));
        assert!(store.window(DATE, "无效").is_err());
        assert!(store.sync_candidates("2026-12-02", "2026-12-01").is_err());
    }

    #[test]
    fn global_counts_track_inflight_undos_and_explicit_zero_byte_deletions() {
        let store = memory();
        store.observe(DATE, "旧", Some("a")).unwrap();
        store.edit(DATE, "旧", "发送中").unwrap();
        store.begin_upload(DATE, "发送中").unwrap();
        store.edit(DATE, "发送中", "旧").unwrap();
        store.observe("2020-01-01", "", Some("zero")).unwrap();
        store.edit("2020-01-01", "", "输入").unwrap();
        store.edit("2020-01-01", "输入", "").unwrap();
        assert_eq!(store.counts().unwrap(), (2, 0));
        assert_eq!(
            store
                .sync_candidates("2028-01-01", "2028-01-01")
                .unwrap()
                .len(),
            2
        );
        assert!(store.window("2028-01-01", "2028-01-01").unwrap().is_empty());
        store.observe(DATE, "旧", Some("a")).unwrap();
        store.observe("2020-01-01", "", None).unwrap();
        assert_eq!(store.counts().unwrap(), (0, 0));
    }

    #[test]
    fn old_upload_ack_preserves_newer_edit_and_delete_ack_preserves_recreation() {
        let store = memory();
        store.edit(DATE, "", "原文").unwrap();
        store.edit(DATE, "原文", "新稿").unwrap();
        store.ack(DATE, "原文", Some("s1")).unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(
            (day.body.as_str(), day.base.as_str(), day.sha.as_deref()),
            ("新稿", "原文", Some("s1"))
        );
        assert!(day.dirty);
        store.edit(DATE, "新稿", "").unwrap();
        assert!(store.day(DATE).unwrap().dirty);
        store.edit(DATE, "", "重建").unwrap();
        store.ack(DATE, "", None).unwrap();
        let day = store.day(DATE).unwrap();
        assert!(day.dirty && day.sha.is_none());
        assert_eq!(day.body, "重建");
        store.observe(DATE, "重建", Some("s2")).unwrap();
        assert!(!store.day(DATE).unwrap().dirty);
    }

    #[test]
    fn different_adjacent_lines_merge_without_changing_the_final_newline() {
        let store = memory();
        store.observe(DATE, "甲\r\n乙\r\n丙", Some("a")).unwrap();
        store
            .edit(DATE, "甲\r\n乙\r\n丙", "甲改\r\n乙\r\n丙")
            .unwrap();
        store.observe(DATE, "甲\r\n乙改\r\n丙", Some("b")).unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "甲改\r\n乙改\r\n丙");
        assert_eq!(day.base, "甲\r\n乙改\r\n丙");
        assert!(day.conflict.is_none() && day.dirty);
    }

    #[test]
    fn stale_editor_uses_displayed_text_as_ancestor() {
        let store = memory();
        store.observe(DATE, "甲\n乙", Some("a")).unwrap();
        store.observe(DATE, "网络\n乙", Some("b")).unwrap();
        store.edit(DATE, "甲\n乙", "甲\n输入").unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "网络\n输入");
        assert!(day.conflict.is_none() && day.dirty);
        store.edit(DATE, "网络\n乙", "网络\n同时").unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "网络\n同时");
        assert_eq!(day.conflict.unwrap().remote, "网络\n输入");
        store.observe(DATE, "网络\n乙", Some("b")).unwrap();
        assert_eq!(
            store.day(DATE).unwrap().conflict.unwrap().remote,
            "网络\n输入"
        );
        store.resolve(DATE, "网络\n输入", Some("b")).unwrap();
        assert!(store.day(DATE).unwrap().dirty);
    }

    #[test]
    fn overlapping_delete_conflict_is_saved_and_resolution_checks_remote_version() {
        let path = std::env::temp_dir().join(format!("rili-conflict-{}.db", std::process::id()));
        {
            let store = Store::open(&path).unwrap();
            store.observe(DATE, "原文", Some("a")).unwrap();
            store.edit(DATE, "原文", "我的修改").unwrap();
            store.observe(DATE, "", None).unwrap();
        }
        let store = Store::open(&path).unwrap();
        let day = store.day(DATE).unwrap();
        let conflict = day.conflict.unwrap();
        assert_eq!(day.body, "我的修改");
        assert_eq!((conflict.remote.as_str(), conflict.sha), ("", None));
        store.edit(DATE, "我的修改", "我的新稿").unwrap();
        store.observe(DATE, "另一台重建", Some("b")).unwrap();
        assert!(store.resolve(DATE, "", None).is_err());
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "我的新稿");
        assert_eq!(day.conflict.unwrap().remote, "另一台重建");
        store.resolve(DATE, "合并稿", Some("b")).unwrap();
        let day = store.day(DATE).unwrap();
        assert!(day.conflict.is_none() && day.dirty);
        assert_eq!(
            (day.body.as_str(), day.base.as_str(), day.sha.as_deref()),
            ("合并稿", "另一台重建", Some("b"))
        );
        assert!(store.resolve(DATE, "误点", Some("b")).is_err());
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_third_overlapping_edit_is_recoverable_after_the_first_resolution() {
        let store = memory();
        store.observe(DATE, "最初", Some("a")).unwrap();
        store.edit(DATE, "最初", "前一份本地").unwrap();
        store.observe(DATE, "另一台", Some("b")).unwrap();
        let snapshot = store.day(DATE).unwrap();
        store.edit(DATE, "最初", "新一份本地").unwrap();
        assert!(store
            .resolve_at_revision(DATE, "过时的选择", Some("b"), snapshot.revision)
            .is_err());
        let first = store.day(DATE).unwrap();
        assert_eq!(first.body, "新一份本地");
        assert_eq!(first.conflict.unwrap().remote, "另一台");
        store
            .resolve_at_revision(DATE, "第一步合并", Some("b"), first.revision)
            .unwrap();
        let second = store.day(DATE).unwrap();
        assert_eq!(second.body, "第一步合并");
        assert_eq!(second.conflict.unwrap().remote, "前一份本地");
        store
            .resolve_at_revision(DATE, "三份已合并", Some("b"), second.revision)
            .unwrap();
        assert!(store.day(DATE).unwrap().conflict.is_none());
    }

    #[test]
    fn appending_a_line_and_editing_the_previous_last_line_can_merge() {
        let store = memory();
        store.observe(DATE, "第一行", Some("a")).unwrap();
        store.edit(DATE, "第一行", "本地修改").unwrap();
        store.observe(DATE, "第一行\n远端新增", Some("b")).unwrap();
        assert_eq!(store.day(DATE).unwrap().body, "本地修改\n远端新增");
        assert!(store.day(DATE).unwrap().conflict.is_none());
    }

    #[test]
    fn clearing_a_file_and_extending_it_is_a_conflict() {
        let store = memory();
        store.observe(DATE, "保留\n", Some("a")).unwrap();
        store.edit(DATE, "保留\n", "").unwrap();
        store.observe(DATE, "保留\n新增\n", Some("b")).unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "");
        assert_eq!(day.conflict.unwrap().remote, "保留\n新增\n");
    }

    #[test]
    fn restarts_after_an_uncertain_upload_and_preserves_an_undo_to_the_old_baseline() {
        let path = std::env::temp_dir().join(format!("rili-pending-{}.db", std::process::id()));
        {
            let store = Store::open(&path).unwrap();
            store.observe(DATE, "起始", Some("a")).unwrap();
            store.edit(DATE, "起始", "已发送").unwrap();
            store.begin_upload(DATE, "已发送").unwrap();
            store.edit(DATE, "已发送", "起始").unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert!(store.day(DATE).unwrap().dirty);
        store.observe(DATE, "已发送", Some("b")).unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "起始");
        assert_eq!(day.base, "已发送");
        assert!(day.dirty && day.conflict.is_none());
        store.begin_upload(DATE, "起始").unwrap();
        store.ack(DATE, "起始", Some("a")).unwrap();
        assert!(!store.day(DATE).unwrap().dirty);
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_upload_and_third_version_keep_the_local_undo() {
        let store = memory();
        store.observe(DATE, "起始", Some("a")).unwrap();
        store.edit(DATE, "起始", "已发送").unwrap();
        store.begin_upload(DATE, "已发送").unwrap();
        store.edit(DATE, "已发送", "起始").unwrap();
        store.observe(DATE, "第三份内容", Some("c")).unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "起始");
        assert_eq!(day.conflict.unwrap().remote, "第三份内容");
    }

    #[test]
    fn an_inflight_creation_cancelled_locally_is_finished_or_retried_as_needed() {
        let store = memory();
        store.edit(DATE, "", "临时").unwrap();
        store.begin_upload(DATE, "临时").unwrap();
        store.edit(DATE, "临时", "").unwrap();
        store.observe(DATE, "", None).unwrap();
        assert!(!store.day(DATE).unwrap().dirty);

        store.edit(DATE, "", "临时").unwrap();
        store.begin_upload(DATE, "临时").unwrap();
        store.edit(DATE, "临时", "").unwrap();
        store.observe(DATE, "临时", Some("v")).unwrap();
        let day = store.day(DATE).unwrap();
        assert_eq!(day.body, "");
        assert!(day.dirty && day.conflict.is_none());
    }

    #[test]
    fn a_stale_editor_can_request_deletion_when_the_remote_became_zero_bytes() {
        let store = memory();
        store.observe(DATE, "旧正文", Some("a")).unwrap();
        store.observe(DATE, "", Some("zero")).unwrap();
        store.edit(DATE, "旧正文", "").unwrap();
        assert!(store.day(DATE).unwrap().dirty);
    }

    #[test]
    fn deletion_of_an_existing_zero_byte_file_requires_a_missing_remote() {
        let store = memory();
        store.observe(DATE, "", Some("zero")).unwrap();
        assert!(!store.day(DATE).unwrap().dirty);
        store.edit(DATE, "", "本地").unwrap();
        store.edit(DATE, "本地", "").unwrap();
        assert!(store.day(DATE).unwrap().dirty);
        store.begin_upload(DATE, "").unwrap();
        store.observe(DATE, "", Some("zero")).unwrap();
        assert!(store.day(DATE).unwrap().dirty);
        store.begin_upload(DATE, "").unwrap();
        store.observe(DATE, "", None).unwrap();
        let day = store.day(DATE).unwrap();
        assert!(day.sha.is_none() && !day.dirty);
    }

    #[test]
    fn matching_remote_after_timeout_confirms_update_and_deletion_exactly_once() {
        let store = memory();
        store.edit(DATE, "", "计划").unwrap();
        store.observe(DATE, "计划", Some("a")).unwrap();
        assert!(!store.day(DATE).unwrap().dirty);
        store.edit(DATE, "计划", "").unwrap();
        store.observe(DATE, "", None).unwrap();
        let deleted = store.day(DATE).unwrap();
        assert!(deleted.body.is_empty() && !deleted.dirty);
        store.observe(DATE, "", None).unwrap();
        assert_eq!(store.day(DATE).unwrap().revision, deleted.revision);
        store.edit(DATE, "", "再写").unwrap();
        assert!(store.day(DATE).unwrap().revision > deleted.revision);
    }
}
