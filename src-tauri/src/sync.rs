use super::github::Github;
use super::store::{Day, Store};
use anyhow::{anyhow, bail, Context, Result};
use chrono::{Months, NaiveDate};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Mutex, MutexGuard};

pub trait Remote {
    fn month(&self, month: &str) -> Result<BTreeMap<String, String>>;
    fn get(&self, date: &str) -> Result<Option<(String, String)>>;
    fn put(&self, date: &str, body: &str, sha: Option<&str>) -> Result<Option<String>>;
    fn should_refetch(&self, error: &anyhow::Error) -> bool;
    fn file_error(&self, error: &anyhow::Error) -> bool;
}

impl Remote for Github {
    fn month(&self, month: &str) -> Result<BTreeMap<String, String>> {
        self.list_month(month)
    }
    fn get(&self, date: &str) -> Result<Option<(String, String)>> {
        self.read(date)
    }
    fn put(&self, date: &str, body: &str, sha: Option<&str>) -> Result<Option<String>> {
        self.write(date, body, sha)
    }
    fn should_refetch(&self, error: &anyhow::Error) -> bool {
        super::github::should_refetch_after_write(error)
    }
    fn file_error(&self, error: &anyhow::Error) -> bool {
        super::github::is_per_day_error(error)
    }
}

pub fn lock<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>> {
    mutex
        .lock()
        .map_err(|_| anyhow!("本机日历暂时不可用，请重新打开应用"))
}

pub fn validate_month(month: &str) -> Result<()> {
    let value = format!("{month}-01");
    if month.starts_with("0000")
        || !NaiveDate::parse_from_str(&value, "%Y-%m-%d")
            .is_ok_and(|date| date.format("%Y-%m-%d").to_string() == value && value.len() == 10)
    {
        bail!("无效的年月");
    }
    Ok(())
}

fn pull(store: &Mutex<Store>, remote: &impl Remote, date: &str) -> Result<Day> {
    let file = remote.get(date)?;
    let (text, sha) = file.as_ref().map_or(("", None), |(body, sha)| {
        (body.as_str(), Some(sha.as_str()))
    });
    let db = lock(store)?;
    db.observe(date, text, sha)?;
    db.day(date)
}

// A remote operation may take seconds. Only hold the database lock for local transactions.
pub fn exchange(
    store: &Mutex<Store>,
    remote: &impl Remote,
    month: &str,
    pull_only: bool,
) -> Result<()> {
    validate_month(month)?;
    let index = remote.month(month)?;
    let first = format!("{month}-01");
    let last = NaiveDate::parse_from_str(&first, "%Y-%m-%d")?
        .checked_add_months(Months::new(1))
        .and_then(|next| next.pred_opt())
        .context("无法确定该月的最后一天")?
        .format("%Y-%m-%d")
        .to_string();
    let cached = lock(store)?.sync_candidates(&first, &last)?;
    let mut dates: BTreeSet<_> = index.keys().cloned().collect();
    for day in cached {
        if day.date.starts_with(month) || (!pull_only && day.dirty) {
            dates.insert(day.date);
        }
    }

    let mut first_error = None;
    for date in dates {
        if index.get(&date).is_some_and(String::is_empty) {
            first_error.get_or_insert_with(|| anyhow!("{date} 的仓库路径不是有效的日期文件"));
            continue;
        }
        let cached = lock(store)?.day(&date)?;
        if (pull_only || (!cached.dirty && cached.conflict.is_none()))
            && cached.sha.as_ref() == index.get(&date)
        {
            continue;
        }
        // Writes still use the exact SHA from our base. A concurrent creation or edit
        // after listing is rejected by GitHub and reconciled by sync_day.
        let known_base = date.starts_with(month)
            && cached.inflight.is_none()
            && cached.sha.as_ref() == index.get(&date);
        let result = if known_base {
            Ok(cached)
        } else {
            pull(store, remote, &date)
        }
        .and_then(|day| {
            if pull_only {
                Ok(())
            } else {
                sync_day(store, remote, day)
            }
        });
        if let Err(error) = result {
            if !remote.file_error(&error) {
                return Err(error).with_context(|| format!("同步 {date} 时出错"));
            }
            first_error.get_or_insert_with(|| error.context(format!("无法读取 {date} 的日期文件")));
        }
    }
    first_error.map_or(Ok(()), Err)
}

fn sync_day(store: &Mutex<Store>, remote: &impl Remote, mut day: Day) -> Result<()> {
    let key = day.date.clone();
    let date = key.as_str();
    for attempt in 0..2 {
        if !day.dirty || day.conflict.is_some() {
            return Ok(());
        }
        lock(store)?.begin_upload(date, &day.body)?;
        match remote.put(date, &day.body, day.sha.as_deref()) {
            Ok(sha) => return lock(store)?.ack(date, &day.body, sha.as_deref()),
            Err(error) if remote.should_refetch(&error) => {
                // observe reconciles the durable in-flight version with the actual remote file.
                day = pull(store, remote, date)?;
                if attempt == 1 && day.dirty && day.conflict.is_none() {
                    return Err(error);
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::path::Path;

    fn synchronize(store: &Mutex<Store>, remote: &impl Remote, month: &str) -> Result<()> {
        exchange(store, remote, month, false)
    }

    #[test]
    fn multi_day_plan_syncs_once_and_stays_linked_on_both_macs() -> Result<()> {
        let (home, work, server) = (mac(), mac(), TestRemote::default());
        let date = "2026-12-31";
        let body = "⏰16:30 〔3天〕 旅行";
        lock(&work)?.edit(date, "", body)?;
        synchronize(&work, &server, MONTH)?;
        synchronize(&home, &server, MONTH)?;
        assert_eq!(
            lock(&home)?.scheduled("2027-01-01", "2027-01-31")?[0].body,
            body
        );
        assert_eq!(lock(&home)?.day("2027-01-01")?.body, "");
        let done = format!("- [x] {body}");
        lock(&home)?.edit(date, body, &done)?;
        synchronize(&home, &server, MONTH)?;
        synchronize(&work, &server, MONTH)?;
        assert_eq!(lock(&work)?.day(date)?.body, done);
        assert_eq!(server.files.borrow().len(), 1);
        Ok(())
    }

    #[test]
    fn startup_download_keeps_local_drafts_offline() -> Result<()> {
        let db = Mutex::new(Store::open(Path::new(":memory:"))?);
        let server = TestRemote::default();
        server.put("2028-04-01", "remote", None)?;
        lock(&db)?.edit("2028-04-02", "", "unsent")?;
        lock(&db)?.edit("2027-12-02", "", "other month")?;
        exchange(&db, &server, "2028-04", true)?;
        assert_eq!(lock(&db)?.day("2028-04-01")?.body, "remote");
        assert_eq!(lock(&db)?.counts()?.0, 2);
        assert_eq!(server.files.borrow().len(), 1);
        Ok(())
    }

    #[derive(Default)]
    struct TestRemote {
        files: RefCell<BTreeMap<String, (String, String)>>,
        version: Cell<u32>,
        lose_response: Cell<bool>,
    }

    impl Remote for TestRemote {
        fn month(&self, month: &str) -> Result<BTreeMap<String, String>> {
            Ok(self
                .files
                .borrow()
                .iter()
                .filter(|(date, _)| date.starts_with(month))
                .map(|(date, (_, sha))| (date.clone(), sha.clone()))
                .collect())
        }
        fn get(&self, date: &str) -> Result<Option<(String, String)>> {
            Ok(self.files.borrow().get(date).cloned())
        }
        fn put(&self, date: &str, body: &str, sha: Option<&str>) -> Result<Option<String>> {
            let mut files = self.files.borrow_mut();
            if files.get(date).map(|(_, value)| value.as_str()) != sha {
                bail!("版本已变化");
            }
            let version = self.version.get() + 1;
            self.version.set(version);
            let sha = if body.is_empty() {
                files.remove(date);
                None
            } else {
                let sha = format!("v{version}");
                files.insert(date.into(), (body.into(), sha.clone()));
                Some(sha)
            };
            if self.lose_response.replace(false) {
                bail!("服务端已写入但回执丢失");
            }
            Ok(sha)
        }
        fn should_refetch(&self, _: &anyhow::Error) -> bool {
            true
        }
        fn file_error(&self, _: &anyhow::Error) -> bool {
            false
        }
    }

    fn mac() -> Mutex<Store> {
        Mutex::new(Store::open(Path::new(":memory:")).unwrap())
    }

    const FRIDAY: &str = "2026-12-11";
    const MONTH: &str = "2026-12";

    #[test]
    fn two_macs_continue_writing_and_propagate_deletion() -> Result<()> {
        let (home, work, server) = (mac(), mac(), TestRemote::default());
        lock(&work)?.edit(FRIDAY, "", "下班取蛋糕")?;
        synchronize(&work, &server, MONTH)?;
        synchronize(&home, &server, MONTH)?;
        let day = lock(&home)?.day(FRIDAY)?;
        assert_eq!(day.body, "下班取蛋糕");
        lock(&home)?.edit(FRIDAY, &day.body, "下班取蛋糕\n记得带蜡烛")?;
        synchronize(&home, &server, MONTH)?;
        synchronize(&work, &server, MONTH)?;
        let latest = lock(&work)?.day(FRIDAY)?.body;
        assert_eq!(latest, "下班取蛋糕\n记得带蜡烛");
        lock(&work)?.edit(FRIDAY, &latest, "")?;
        synchronize(&work, &server, MONTH)?;
        synchronize(&home, &server, MONTH)?;
        assert_eq!(lock(&home)?.day(FRIDAY)?.body, "");
        assert!(server.files.borrow().is_empty());
        Ok(())
    }

    #[test]
    fn conflicts_leave_other_dates_free_to_sync() -> Result<()> {
        let (home, work, server) = (mac(), mac(), TestRemote::default());
        lock(&home)?.edit(FRIDAY, "", "原计划")?;
        synchronize(&home, &server, MONTH)?;
        synchronize(&work, &server, MONTH)?;
        lock(&home)?.edit(FRIDAY, "原计划", "在家")?;
        lock(&work)?.edit(FRIDAY, "原计划", "去公司")?;
        lock(&work)?.edit("2027-01-01", "", "跨月草稿")?;
        synchronize(&home, &server, MONTH)?;
        synchronize(&work, &server, MONTH)?;
        let day = lock(&work)?.day(FRIDAY)?;
        assert_eq!(day.body, "去公司");
        let conflict = day.conflict.unwrap();
        assert_eq!(conflict.remote, "在家");
        assert_eq!(server.files.borrow()["2027-01-01"].0, "跨月草稿");
        lock(&work)?.resolve_at_revision(
            FRIDAY,
            "上午在家，下午去公司",
            conflict.sha.as_deref(),
            day.revision,
        )?;
        synchronize(&work, &server, MONTH)?;
        synchronize(&home, &server, MONTH)?;
        assert_eq!(lock(&home)?.day(FRIDAY)?.body, "上午在家，下午去公司");
        Ok(())
    }

    #[test]
    fn malformed_remote_entry_does_not_prevent_other_dates_from_syncing() -> Result<()> {
        let (work, server) = (mac(), TestRemote::default());
        server
            .files
            .borrow_mut()
            .insert("2026-12-01".into(), (String::new(), String::new()));
        lock(&work)?.edit(FRIDAY, "", "照常同步")?;
        assert!(synchronize(&work, &server, MONTH).is_err());
        assert_eq!(server.files.borrow()[FRIDAY].0, "照常同步");
        assert!(!lock(&work)?.day(FRIDAY)?.dirty);
        Ok(())
    }

    #[test]
    fn uncertain_write_is_acknowledged_without_another_commit() -> Result<()> {
        let (work, server) = (mac(), TestRemote::default());
        lock(&work)?.edit(FRIDAY, "", "明天")?;
        server.lose_response.set(true);
        synchronize(&work, &server, MONTH)?;
        assert_eq!(server.version.get(), 1);
        assert!(!lock(&work)?.day(FRIDAY)?.dirty);
        Ok(())
    }
}
