use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::NaiveDate;
use reqwest::{
    blocking::{Client, RequestBuilder, Response},
    header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, RETRY_AFTER},
    redirect::Policy,
    StatusCode,
};
use security_framework::passwords::{generic_password, set_generic_password, PasswordOptions};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::BTreeMap, fmt, io::Read, time::Duration};

use crate::notebook::{valid_id, NoteRemote, MAX_NOTE_BYTES};

pub mod login;

const KEYCHAIN_SERVICE: &str = "app.rili.calendar.github";
const KEYCHAIN_ACCOUNT: &str = "current-repository";

#[derive(Debug)]
enum GithubFailure {
    Reconnect(&'static str),
    Refetch(&'static str),
    InvalidDay(&'static str),
}

impl fmt::Display for GithubFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Reconnect(message) | Self::Refetch(message) | Self::InvalidDay(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for GithubFailure {}

pub fn is_per_day_error(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<GithubFailure>(),
        Some(GithubFailure::InvalidDay(_))
    )
}

pub fn needs_reconnect(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<GithubFailure>(),
        Some(GithubFailure::Reconnect(_))
    )
}

pub fn should_refetch_after_write(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<GithubFailure>(),
        Some(GithubFailure::Refetch(_))
    )
}

fn validate_repo(repo: &str) -> Result<()> {
    let message = "请按 owner/repo 格式填写 GitHub 仓库名";
    let (owner, name) = repo.split_once('/').context(message)?;
    ensure!(
        !owner.is_empty() && owner.len() <= 39 && !name.is_empty() && name.len() <= 100,
        message
    );
    ensure!(
        owner.as_bytes()[0].is_ascii_alphanumeric()
            && owner.as_bytes()[owner.len() - 1].is_ascii_alphanumeric(),
        message
    );
    ensure!(
        owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)),
        message
    );
    ensure!(
        name != "."
            && name != ".."
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
        message
    );
    Ok(())
}

fn validate_token(token: &str) -> Result<()> {
    ensure!(
        !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic()),
        GithubFailure::Reconnect("请重新填写 GitHub 访问令牌")
    );
    Ok(())
}

fn valid_date(date: &str) -> bool {
    date.len() == 10
        && date.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        })
        && !date.starts_with("0000")
        && NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok()
}

fn month_path(month: &str) -> Result<String> {
    ensure!(
        month.len() == 7 && valid_date(&format!("{month}-01")),
        "月份格式应为 YYYY-MM"
    );
    Ok(month.replace('-', "/"))
}

fn day_path(date: &str) -> Result<String> {
    ensure!(
        valid_date(date),
        GithubFailure::InvalidDay("日期格式应为 YYYY-MM-DD，且日期必须有效")
    );
    Ok(format!("/contents/{}.md", date.replace('-', "/")))
}

#[derive(Deserialize, Serialize)]
struct Credential {
    repo: String,
    token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    oauth: Option<login::OAuth>,
}

pub fn save_token(repo: &str, token: &str) -> Result<()> {
    validate_repo(repo)?;
    validate_token(token)?;
    save_credential(&Credential {
        repo: repo.to_lowercase(),
        token: token.to_owned(),
        oauth: None,
    })
}
fn save_credential(credential: &Credential) -> Result<()> {
    let bytes = serde_json::to_vec(credential)?;
    set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, &bytes)
        .context("无法将 GitHub 凭据存入本机钥匙串")
}

fn credential_token(repo: &str, bytes: &[u8]) -> Result<String> {
    let stored: Credential = serde_json::from_slice(bytes)
        .map_err(|_| GithubFailure::Reconnect("钥匙串凭据无效，请重新连接 GitHub"))?;
    ensure!(
        stored.repo.eq_ignore_ascii_case(repo),
        GithubFailure::Reconnect("钥匙串中没有此仓库的凭据，请重新连接 GitHub")
    );
    validate_token(&stored.token)?;
    login::refresh_if_needed(stored, "https://github.com/login", save_credential)
}

pub fn load_token(repo: &str) -> Result<String> {
    validate_repo(repo)?;
    let options = PasswordOptions::new_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    let bytes = generic_password(options).context(GithubFailure::Reconnect(
        "无法读取本机钥匙串凭据，请重新连接 GitHub",
    ))?;
    credential_token(repo, &bytes)
}

pub struct Github {
    client: Client,
    repo_url: String,
}

#[derive(Deserialize)]
struct Repository {
    private: bool,
    visibility: Option<String>,
    permissions: Option<Permissions>,
}

#[derive(Deserialize)]
struct Permissions {
    push: Option<bool>,
}

#[derive(Deserialize)]
struct Blob {
    content: String,
    encoding: String,
    sha: String,
}

#[derive(Deserialize)]
struct File {
    #[serde(rename = "type")]
    kind: String,
    #[serde(flatten)]
    blob: Blob,
}

#[derive(Deserialize)]
struct Uploaded {
    content: UploadedBlob,
}

#[derive(Deserialize)]
struct UploadedBlob {
    sha: String,
}

#[derive(Deserialize)]
struct Deleted {
    #[serde(rename = "content")]
    _removed: (),
}

#[derive(Deserialize)]
struct Tree {
    tree: Vec<Entry>,
    truncated: bool,
}

#[derive(Deserialize)]
struct Entry {
    path: String,
    mode: String,
    sha: String,
}

fn valid_sha(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

fn checked(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    if status == StatusCode::FORBIDDEN || status == StatusCode::TOO_MANY_REQUESTS {
        let headers = response.headers();
        let rate_limited = status == StatusCode::TOO_MANY_REQUESTS
            || headers.contains_key(RETRY_AFTER)
            || headers
                .get("x-ratelimit-remaining")
                .and_then(|v| v.to_str().ok())
                == Some("0")
            || response
                .json::<serde_json::Value>()
                .ok()
                .and_then(|v| {
                    v["message"]
                        .as_str()
                        .map(|m| m.to_ascii_lowercase().contains("rate limit"))
                })
                .unwrap_or(false);
        if rate_limited {
            bail!("GitHub 请求已达频率限制，请稍后同步");
        }
        bail!(GithubFailure::Reconnect(
            "GitHub 拒绝访问，请检查仓库 Contents 读写权限后重新连接"
        ));
    }
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::NOT_FOUND) {
        bail!(GithubFailure::Reconnect(
            "无法访问此 GitHub 私有仓库，请核对仓库名和访问令牌后重新连接"
        ));
    }
    if status.is_redirection() {
        bail!(GithubFailure::Reconnect(
            "GitHub 仓库位置已改变，请核对仓库名后重新连接"
        ));
    }
    bail!("GitHub 请求失败（HTTP {}）", status.as_u16());
}

impl Github {
    pub fn new(repo: &str, token: &str) -> Result<Self> {
        validate_repo(repo)?;
        validate_token(token)?;
        let mut auth =
            HeaderValue::from_str(&format!("Bearer {token}")).context("GitHub 访问令牌格式无效")?;
        auth.set_sensitive(true);
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, auth);
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/vnd.github+json"),
        );
        headers.insert(
            "x-github-api-version",
            HeaderValue::from_static("2022-11-28"),
        );
        let client = Client::builder()
            .user_agent("Rili-Calendar/0.1")
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(25))
            .default_headers(headers)
            .build()?;
        Ok(Self {
            client,
            repo_url: format!("https://api.github.com/repos/{repo}"),
        })
    }

    fn get(&self, suffix: &str) -> RequestBuilder {
        self.client.get(format!("{}{suffix}", self.repo_url))
    }

    fn check_repository(&self) -> Result<()> {
        let repo: Repository = checked(self.get("").send().context("无法连接 GitHub")?)?.json()?;
        ensure!(
            repo.private && repo.visibility.as_deref().is_none_or(|v| v == "private"),
            GithubFailure::Reconnect("请选择 GitHub 私有仓库")
        );
        ensure!(
            repo.permissions.and_then(|p| p.push) != Some(false),
            GithubFailure::Reconnect("当前账号没有此仓库的写入权限，请重新连接 GitHub")
        );
        Ok(())
    }

    pub fn validate_private(&self) -> Result<()> {
        self.check_repository()?;
        // Metadata access alone cannot distinguish a missing file from a token without Contents.
        checked(
            self.get("/branches?per_page=1")
                .send()
                .context("无法核验 GitHub 仓库读取权限")?,
        )?;
        Ok(())
    }

    fn get_content(&self, request: RequestBuilder) -> Result<Option<Response>> {
        let response = request.send().context("无法读取 GitHub 仓库")?;
        if response.status() == StatusCode::NOT_FOUND {
            self.validate_private()?;
            return Ok(None);
        }
        Ok(Some(checked(response)?))
    }

    pub fn list_month(&self, month: &str) -> Result<BTreeMap<String, String>> {
        let path = month_path(month)?;
        let mut dates = BTreeMap::new();
        let Some(response) = self.get_content(self.get(&format!("/contents/{path}")))? else {
            return Ok(dates);
        };
        let entries: Vec<serde_json::Value> = response.json().context("GitHub 月份目录格式无效")?;
        ensure!(
            entries.len() < 1000,
            "GitHub 月份目录文件太多，无法确认完整列表"
        );
        for entry in entries {
            let name = entry["name"]
                .as_str()
                .context("GitHub 月份目录条目缺少文件名")?;
            let Some(day) = name.strip_suffix(".md") else {
                continue;
            };
            let date = format!("{month}-{day}");
            if valid_date(&date) {
                // An empty SHA reports this date's invalid entry to the queue without treating it as a deletion.
                let sha = if entry["type"] == "file" {
                    entry["sha"].as_str().unwrap_or_default()
                } else {
                    ""
                };
                dates.insert(date, sha.to_owned());
            }
        }
        Ok(dates)
    }

    pub fn read(&self, date: &str) -> Result<Option<(String, String)>> {
        let path = day_path(date)?;
        let Some(response) = self.get_content(
            self.get(&path)
                .header(ACCEPT, "application/vnd.github.object+json"),
        )?
        else {
            return Ok(None);
        };
        let bytes = response.bytes().context("未能完整读取 GitHub 日期文件")?;
        let file: File = serde_json::from_slice(&bytes)
            .context(GithubFailure::InvalidDay("GitHub 日期文件格式无效"))?;
        ensure!(
            file.kind == "file" && !file.blob.sha.is_empty(),
            GithubFailure::InvalidDay("GitHub 日期路径不是普通文件或缺少 SHA")
        );
        let mut blob = file.blob;
        if blob.encoding == "none" {
            // GitHub omits inline content for files over 1 MiB. Pin the fallback to this exact version.
            ensure!(
                valid_sha(&blob.sha),
                GithubFailure::InvalidDay("GitHub 文件 SHA 无效")
            );
            let response = self
                .get(&format!("/git/blobs/{}", blob.sha))
                .send()
                .context("无法读取 GitHub 文件内容")?;
            if response.status() == StatusCode::NOT_FOUND {
                self.validate_private()?;
                bail!(GithubFailure::InvalidDay("GitHub 上找不到此日期的文件版本"));
            }
            let bytes = checked(response)?
                .bytes()
                .context("未能完整读取 GitHub 文件内容")?;
            let full: Blob = serde_json::from_slice(&bytes)
                .context(GithubFailure::InvalidDay("GitHub 文件内容格式无效"))?;
            ensure!(
                full.sha == blob.sha,
                GithubFailure::InvalidDay("GitHub 返回的文件版本不一致")
            );
            blob = full;
        }
        ensure!(
            blob.encoding == "base64",
            GithubFailure::InvalidDay("GitHub 返回了不支持的文件编码")
        );
        blob.content.retain(|c| !c.is_ascii_whitespace());
        let bytes = STANDARD
            .decode(blob.content)
            .context(GithubFailure::InvalidDay("GitHub 文件的 Base64 编码无效"))?;
        let body = String::from_utf8(bytes)
            .map_err(|_| GithubFailure::InvalidDay("GitHub 日期文件不是有效的 UTF-8 文本"))?;
        Ok(Some((body, blob.sha)))
    }

    pub fn write(
        &self,
        date: &str,
        body: &str,
        previous_sha: Option<&str>,
    ) -> Result<Option<String>> {
        let path = day_path(date)?;
        if body.is_empty() && previous_sha.is_none() {
            return Ok(None);
        }
        let url = format!("{}{path}", self.repo_url);
        let (request, mut payload) = if body.is_empty() {
            (
                self.client.delete(url),
                json!({"message":format!("清空 {date}")}),
            )
        } else {
            (
                self.client.put(url),
                json!({"message":format!("更新 {date}"), "content":STANDARD.encode(body)}),
            )
        };
        if let Some(sha) = previous_sha {
            ensure!(
                !sha.is_empty(),
                GithubFailure::InvalidDay("已知文件 SHA 为空")
            );
            payload["sha"] = json!(sha);
        }
        self.send_write(request, payload, body.is_empty())
    }

    fn send_write(
        &self,
        request: RequestBuilder,
        payload: serde_json::Value,
        delete: bool,
    ) -> Result<Option<String>> {
        let response = request
            .json(&payload)
            .send()
            .context(GithubFailure::Refetch(
                "GitHub 未确认此次写入，将重新读取远端版本",
            ))?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            self.validate_private()?;
        }
        if matches!(
            status,
            StatusCode::NOT_FOUND | StatusCode::CONFLICT | StatusCode::UNPROCESSABLE_ENTITY
        ) {
            bail!(GithubFailure::Refetch(
                "GitHub 未接受此文件版本，请重新读取后同步"
            ));
        }
        if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT {
            bail!(GithubFailure::Refetch(
                "GitHub 未确认此次写入，将重新读取远端版本"
            ));
        }
        let response = checked(response)?;
        let incomplete = || GithubFailure::Refetch("GitHub 写入回执不完整，将重新读取远端版本");
        if delete {
            ensure!(status == StatusCode::OK, incomplete());
            response.json::<Deleted>().context(incomplete())?;
            return Ok(None);
        }
        ensure!(
            matches!(status, StatusCode::OK | StatusCode::CREATED),
            incomplete()
        );
        let uploaded: Uploaded = response.json().context(incomplete())?;
        ensure!(
            !uploaded.content.sha.is_empty(),
            GithubFailure::Refetch("GitHub 写入回执缺少 SHA，将重新读取远端版本")
        );
        Ok(Some(uploaded.content.sha))
    }

    pub fn changes(
        &self,
        store: &std::sync::Mutex<crate::store::Store>,
        pull_only: bool,
    ) -> Result<crate::store::Changes> {
        self.check_repository()?;
        let mut days = BTreeMap::new();
        let mut notes = BTreeMap::new();
        for entry in self.tree("HEAD", true)? {
            if entry.path == "notes" {
                ensure!(entry.mode == "040000", "GitHub 的 notes 路径不是目录");
            }
            let Some(path) = entry.path.strip_suffix(".md") else {
                continue;
            };
            let regular =
                matches!(entry.mode.as_str(), "100644" | "100755") && valid_sha(&entry.sha);
            if let Some(id) = path.strip_prefix("notes/").filter(|id| valid_id(id)) {
                ensure!(regular, "GitHub 笔记不是有效的普通文件");
                notes.insert(id.to_owned(), entry.sha);
            } else {
                let date = path.replace('/', "-");
                if valid_date(&date) && date.replace('-', "/") == path {
                    ensure!(regular, "GitHub 日期文件无效");
                    days.insert(date, entry.sha);
                }
            }
        }
        crate::sync::lock(store)?.changes(days, notes, pull_only)
    }

    fn tree(&self, reference: &str, recursive: bool) -> Result<Vec<Entry>> {
        let query = if recursive { "?recursive=1" } else { "" };
        let response = self
            .get(&format!("/git/trees/{reference}{query}"))
            .send()
            .context("无法读取 GitHub 目录")?;
        if reference == "HEAD" && response.status() == StatusCode::CONFLICT {
            // 空仓库没有 HEAD。只有确认无分支时才按空目录处理。
            let branches: Vec<serde_json::Value> =
                checked(self.get("/branches?per_page=1").send()?)?.json()?;
            if branches.is_empty() {
                return Ok(vec![]);
            }
        }
        let tree: Tree = checked(response)?.json().context("GitHub 目录格式无效")?;
        ensure!(!tree.truncated, "GitHub 目录不完整，已暂停同步");
        Ok(tree.tree)
    }
}

impl NoteRemote for Github {
    fn index(&self) -> Result<BTreeMap<String, String>> {
        // 逐层读取 Git 树，绕开 Contents 目录接口的 1000 条上限。
        let mut files = BTreeMap::new();
        let Some(dir) = self
            .tree("HEAD", false)?
            .into_iter()
            .find(|e| e.path == "notes")
        else {
            return Ok(files);
        };
        ensure!(
            dir.mode == "040000" && valid_sha(&dir.sha),
            "GitHub 的 notes 路径不是目录"
        );
        for entry in self.tree(&dir.sha, false)? {
            let Some(id) = entry.path.strip_suffix(".md").filter(|id| valid_id(id)) else {
                continue;
            };
            ensure!(
                matches!(entry.mode.as_str(), "100644" | "100755") && valid_sha(&entry.sha),
                "GitHub 的 notes/{id}.md 不是有效的普通文件"
            );
            files.insert(id.to_owned(), entry.sha);
        }
        Ok(files)
    }

    fn fetch(&self, sha: &str) -> Result<String> {
        ensure!(valid_sha(sha), "笔记版本无效");
        let response = checked(
            self.get(&format!("/git/blobs/{sha}"))
                .header(ACCEPT, "application/vnd.github.raw+json")
                .timeout(Duration::from_secs(180))
                .send()
                .context("无法读取 GitHub 笔记")?,
        )?;
        let mut data = String::new();
        response
            .take(MAX_NOTE_BYTES as u64 + 1)
            .read_to_string(&mut data)
            .context("无法完整读取 UTF-8 笔记")?;
        ensure!(data.len() <= MAX_NOTE_BYTES, "GitHub 笔记过大");
        Ok(data)
    }

    fn put(&self, id: &str, data: &str, sha: Option<&str>) -> Result<String> {
        ensure!(valid_id(id), "笔记编号无效");
        let mut payload = json!({"message":"同步记事本", "content":STANDARD.encode(data)});
        if let Some(sha) = sha {
            ensure!(valid_sha(sha), "笔记版本无效");
            payload["sha"] = json!(sha);
        }
        let request = self
            .client
            .put(format!("{}/contents/notes/{id}.md", self.repo_url))
            .timeout(Duration::from_secs(180));
        self.send_write(request, payload, false)?
            .filter(|sha| valid_sha(sha))
            .context(GithubFailure::Refetch("GitHub 未确认笔记版本"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::thread::{self, JoinHandle};

    const DAY: &str = "2024-02-29";

    pub(super) struct Request {
        pub(super) line: String,
        pub(super) auth: String,
        pub(super) body: Value,
    }

    pub(super) fn fixture(responses: Vec<(u16, Value)>) -> (Github, JoinHandle<Vec<Request>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut github = Github::new("me/calendar", "fixture-only").unwrap();
        github.repo_url = format!(
            "http://{}/repos/me/calendar",
            listener.local_addr().unwrap()
        );
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, response) in responses {
                let (stream, _) = listener.accept().unwrap();
                let mut input = BufReader::new(stream);
                let mut line = String::new();
                input.read_line(&mut line).unwrap();
                let mut auth = String::new();
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    input.read_line(&mut header).unwrap();
                    if header.trim().is_empty() {
                        break;
                    }
                    let (name, value) = header.split_once(':').unwrap();
                    match name.to_ascii_lowercase().as_str() {
                        "authorization" => auth = value.trim().to_owned(),
                        "content-length" => length = value.trim().parse().unwrap(),
                        _ => {}
                    }
                }
                let mut bytes = vec![0; length];
                input.read_exact(&mut bytes).unwrap();
                let body = if bytes.is_empty() {
                    Value::Null
                } else {
                    serde_json::from_slice(&bytes)
                        .unwrap_or_else(|_| Value::String(String::from_utf8(bytes).unwrap()))
                };
                requests.push(Request {
                    line: line.trim().to_owned(),
                    auth,
                    body,
                });
                let bytes = serde_json::to_vec(&response).unwrap();
                let stream = input.get_mut();
                write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).unwrap();
                stream.write_all(&bytes).unwrap();
            }
            requests
        });
        (github, handle)
    }

    fn private_repo() -> Value {
        json!({"private":true, "permissions":{"push":true}})
    }

    #[test]
    fn probe_only_schedules_changed_months_and_notes() -> Result<()> {
        use crate::store::{Changes, Store};
        use std::{path::Path, sync::Mutex};
        let db = Mutex::new(Store::open(Path::new(":memory:"))?);
        let sha = "ab".repeat(20);
        let tree = json!({"truncated":false,"tree":[
            {"path":"notes/vault.md","mode":"100644","sha":sha},
            {"path":"2028/02/29.md","mode":"100644","sha":sha},
            {"path":"2027/02/29.md","mode":"100644","sha":sha},
            {"path":"2027-03-08.md","mode":"100644","sha":sha},
            {"path":"notes/other.md","mode":"100644","sha":sha}
        ]});
        let probe = |tree: Value| -> Result<Changes> {
            let (gh, log) = fixture(vec![(200, private_repo()), (200, tree)]);
            let result = gh.changes(&db, false);
            let calls = log.join().unwrap();
            assert_eq!(calls.len(), 2);
            assert_eq!(
                calls[1].line,
                "GET /repos/me/calendar/git/trees/HEAD?recursive=1 HTTP/1.1"
            );
            result
        };
        let both = Changes {
            months: ["2028-02".to_owned()].into(),
            notebook: true,
        };
        assert_eq!(probe(tree.clone())?, both);
        {
            let store = db.lock().unwrap();
            store.observe("2028-02-29", "remote", Some(&sha))?;
            store.db.execute(
                "INSERT INTO notebook(id,sha,dirty,data) VALUES('vault',?1,0,'placeholder')",
                [&sha],
            )?;
        }
        assert_eq!(probe(tree.clone())?, Changes::default());
        assert_eq!(probe(json!({"truncated":false,"tree":[]}))?, both);
        {
            let store = db.lock().unwrap();
            store.edit("2029-01-01", "", "new")?;
            store.db.execute("UPDATE notebook SET dirty=1", [])?;
        }
        assert_eq!(
            probe(tree)?,
            Changes {
                months: ["2029-01".to_owned()].into(),
                notebook: true
            }
        );
        assert!(probe(json!({"truncated":true,"tree":[]})).is_err());
        Ok(())
    }

    #[test]
    fn notebook_uses_immutable_tree_and_blob_paths_beyond_a_thousand_notes() -> Result<()> {
        let tree = "12".repeat(20);
        let blob = "ab".repeat(20);
        let id = "10000000-0000-4000-8000-000000001000";
        let entries: Vec<_> = (0..1001).map(|n|
            json!({"path":format!("10000000-0000-4000-8000-{n:012}.md"), "mode":"100644", "sha":blob})
        ).collect();
        let (gh, log) = fixture(vec![
            (
                200,
                json!({"truncated":false,"tree":[{"path":"notes","mode":"040000","sha":tree}]}),
            ),
            (200, json!({"truncated":false,"tree":entries})),
            (200, json!("raw")),
            (200, json!({"content":{"sha":blob}})),
            (409, json!({})),
        ]);
        let index = gh.index()?;
        assert_eq!(index.len(), 1001);
        assert_eq!(gh.fetch(&index[id])?, r#""raw""#);
        assert_eq!(gh.put(id, "更新", Some(&blob))?, blob);
        assert!(should_refetch_after_write(
            &gh.put(id, "过期", Some(&blob)).unwrap_err()
        ));
        let calls = log.join().unwrap();
        assert_eq!(
            calls[0].line,
            "GET /repos/me/calendar/git/trees/HEAD HTTP/1.1"
        );
        assert_eq!(
            calls[1].line,
            format!("GET /repos/me/calendar/git/trees/{tree} HTTP/1.1")
        );
        assert_eq!(
            calls[2].line,
            format!("GET /repos/me/calendar/git/blobs/{blob} HTTP/1.1")
        );
        assert_eq!(
            calls[3].line,
            format!("PUT /repos/me/calendar/contents/notes/{id}.md HTTP/1.1")
        );
        assert_eq!(calls[3].body["sha"], blob);
        assert_eq!(calls[3].body["content"], STANDARD.encode("更新"));
        Ok(())
    }

    #[test]
    fn notebook_distinguishes_an_empty_repository_from_an_incomplete_tree() {
        let (gh, _) = fixture(vec![
            (409, json!({})),
            (200, json!([])),
            (200, json!({"truncated":true,"tree":[]})),
            (
                200,
                json!({"truncated":false,"tree":[{"path":"notes","mode":"120000","sha":"a".repeat(40)}]}),
            ),
        ]);
        assert!(gh.index().unwrap().is_empty());
        assert!(gh.index().is_err());
        assert!(gh.index().is_err());
        assert!(gh.fetch("../bad").is_err());
        assert!(gh.put("../bad", "a", None).is_err());
    }

    #[test]
    fn rejects_untrusted_paths_before_any_request() {
        for repo in [
            "me/..",
            "https://host/me/r",
            "me/%2e%2e",
            "me/r?q",
            "me/r#x",
            "me/r/s",
            "a\\b/r",
            "a b/r",
            "/r",
            "me/",
        ] {
            assert!(Github::new(repo, "x").is_err(), "{repo}");
        }
        assert!(Github::new("me/r", "bad\r\nx").is_err());
        let (gh, _) = fixture(vec![]);
        for day in [
            "2026-02-29",
            "2024-2-29",
            "2024-12-32",
            "2024/02/29",
            "2024-02-29?q",
        ] {
            assert!(gh.write(day, "", None).is_err(), "{day}");
        }
        assert!(month_path("2024-13").is_err());
        assert_eq!(gh.write(DAY, "", None).unwrap(), None);
    }

    #[test]
    fn stored_credential_matches_only_its_repository() {
        let bytes =
            serde_json::to_vec(&json!({"repo":"me/calendar", "token":"fixture-only"})).unwrap();
        assert_eq!(
            credential_token("ME/Calendar", &bytes).unwrap(),
            "fixture-only"
        );
        assert!(needs_reconnect(
            &credential_token("me/other", &bytes).unwrap_err()
        ));
        assert!(credential_token("me/calendar", b"bad record").is_err());
    }

    #[test]
    fn validates_private_repo_and_checks_contents_access() {
        let (gh, log) = fixture(vec![(200, private_repo()), (200, json!([]))]);
        gh.validate_private().unwrap();
        let calls = log.join().unwrap();
        assert_eq!(calls[0].line, "GET /repos/me/calendar HTTP/1.1");
        assert_eq!(
            calls[1].line,
            "GET /repos/me/calendar/branches?per_page=1 HTTP/1.1"
        );
        for response in [
            json!({"private":false}),
            json!({"private":true,"permissions":{"push":false}}),
        ] {
            let (gh, _) = fixture(vec![(200, response)]);
            assert!(needs_reconnect(&gh.validate_private().unwrap_err()));
        }
    }

    #[test]
    fn rejects_internal_visibility_and_unconfirmed_delete_receipts() {
        let (gh, _) = fixture(vec![(
            200,
            json!({"private":true, "visibility":"internal"}),
        )]);
        assert!(needs_reconnect(&gh.validate_private().unwrap_err()));
        for response in [(202, json!({"content":null})), (200, json!({}))] {
            let (gh, _) = fixture(vec![response]);
            assert!(should_refetch_after_write(
                &gh.write(DAY, "", Some("v1")).unwrap_err()
            ));
        }
    }

    #[test]
    fn verifies_contents_permission_after_ambiguous_not_found() {
        let (gh, _) = fixture(vec![
            (404, json!({})),
            (200, private_repo()),
            (200, json!([])),
        ]);
        assert_eq!(gh.read(DAY).unwrap(), None);
        let (gh, _) = fixture(vec![(404, json!({})), (404, json!({}))]);
        assert!(needs_reconnect(&gh.list_month("2024-02").unwrap_err()));
        let (gh, _) = fixture(vec![
            (404, json!({})),
            (200, private_repo()),
            (403, json!({})),
        ]);
        assert!(needs_reconnect(&gh.read(DAY).unwrap_err()));
        let (gh, _) = fixture(vec![(401, json!({"message":"fixture-only"}))]);
        let error = gh.read(DAY).unwrap_err();
        assert!(needs_reconnect(&error));
        assert!(!format!("{error:#}").contains("fixture-only"));
        let (gh, _) = fixture(vec![(503, json!({}))]);
        assert!(!needs_reconnect(&gh.read(DAY).unwrap_err()));
    }

    #[test]
    fn lists_only_actual_dates_and_decodes_wrapped_base64_verbatim() {
        let body = "  取蛋糕\r\n- [ ] 带蜡烛\n\n";
        let encoded = STANDARD.encode(body.as_bytes());
        let wrapped = format!("{}\n{}\n", &encoded[..4], &encoded[4..]);
        let (gh, log) = fixture(vec![
            (
                200,
                json!([{"name":"29.md", "type":"file","sha":"v1"},{"name":"30.md","type":"file","sha":"skip"},{"name":"2.md","type":"file","sha":"skip"},{"name":"extra","type":"dir","sha":"skip"}]),
            ),
            (
                200,
                json!({"type":"file","encoding":"base64","content":wrapped,"sha":"v1"}),
            ),
        ]);
        assert_eq!(
            gh.list_month("2024-02").unwrap(),
            BTreeMap::from([(DAY.to_owned(), "v1".to_owned())])
        );
        assert_eq!(
            gh.read(DAY).unwrap(),
            Some((body.to_owned(), "v1".to_owned()))
        );
        let requests = log.join().unwrap();
        assert_eq!(
            requests[0].line,
            "GET /repos/me/calendar/contents/2024/02 HTTP/1.1"
        );
        assert_eq!(
            requests[1].line,
            "GET /repos/me/calendar/contents/2024/02/29.md HTTP/1.1"
        );
        assert!(requests.iter().all(|r| r.auth == "Bearer fixture-only"));
    }

    #[test]
    fn preserves_long_file_using_immutable_blob_sha_and_rejects_invalid_utf8() {
        let sha = "ab".repeat(20);
        let (gh, log) = fixture(vec![
            (
                200,
                json!({"type":"file","encoding":"none","content":"","sha":sha}),
            ),
            (200, json!({"encoding":"base64","content":"YQ==","sha":sha})),
            (
                200,
                json!({"type":"file","encoding":"base64","content":"/w==","sha":"x"}),
            ),
        ]);
        assert_eq!(gh.read(DAY).unwrap(), Some(("a".into(), sha.clone())));
        assert!(gh.read(DAY).is_err());
        assert_eq!(
            log.join().unwrap()[1].line,
            format!("GET /repos/me/calendar/git/blobs/{sha} HTTP/1.1")
        );
    }

    #[test]
    fn malformed_day_files_are_isolated_but_transport_and_access_errors_are_not() {
        for file in [
            json!({"type":"file","encoding":"base64","content":"bad?","sha":"s"}),
            json!({"type":"file","encoding":"base64","content":"/w==","sha":"s"}),
            json!({"type":"dir","entries":[]}),
            json!({"type":"file","sha":"s","encoding":"none","content":""}),
            json!({"type":"file","encoding":"unknown","content":"","sha":"s"}),
            json!({"type":"file","encoding":"base64","content":"YQ==","sha":""}),
        ] {
            let (gh, _) = fixture(vec![(200, file)]);
            let e = gh.read(DAY).unwrap_err();
            assert!(is_per_day_error(&e) && !needs_reconnect(&e), "{e:#}");
        }
        for status in [401, 403, 429, 500] {
            let (gh, _) = fixture(vec![(status, json!({}))]);
            assert!(!is_per_day_error(&gh.read(DAY).unwrap_err()));
        }

        let (mut gh, _) = fixture(vec![]);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        gh.repo_url = format!("http://{}", listener.local_addr().unwrap());
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&stream);
            let mut line = String::new();
            while reader.read_line(&mut line).unwrap() != 0 && !line.trim().is_empty() {
                line.clear();
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 30\r\nConnection: close\r\n\r\n{")
                .unwrap();
        });
        assert!(!is_per_day_error(&gh.read(DAY).unwrap_err()));
        handle.join().unwrap();
    }

    #[test]
    fn monthly_index_retains_an_invalid_date_entry_without_hiding_valid_dates() {
        let (gh, _) = fixture(vec![(
            200,
            json!([
                {"type":"symlink","name":"01.md","sha":"s1"},
                {"type":"file","name":"02.md","sha":"s2"},
                {"type":"file","name":"03.md","sha":null}
            ]),
        )]);
        let dates = gh.list_month("2024-02").unwrap();
        assert_eq!(dates["2024-02-01"], "");
        assert_eq!(dates["2024-02-02"], "s2");
        assert_eq!(dates["2024-02-03"], "");
    }

    #[test]
    fn uploads_and_deletes_with_optimistic_concurrency() {
        let (gh, log) = fixture(vec![
            (201, json!({"content":{"sha":"v1"}})),
            (200, json!({"content":{"sha":"v2"}})),
            (409, json!({})),
            (422, json!({})),
            (200, json!({"content":null})),
            (503, json!({})),
        ]);
        let body = "你好\n";
        assert_eq!(gh.write(DAY, body, None).unwrap().as_deref(), Some("v1"));
        assert_eq!(
            gh.write(DAY, body, Some("v1")).unwrap().as_deref(),
            Some("v2")
        );
        assert!(should_refetch_after_write(
            &gh.write(DAY, "", Some("stale")).unwrap_err()
        ));
        assert!(should_refetch_after_write(
            &gh.write(DAY, body, None).unwrap_err()
        ));
        assert!(gh.write(DAY, "", Some("v2")).unwrap().is_none());
        assert!(should_refetch_after_write(
            &gh.write(DAY, body, None).unwrap_err()
        ));
        let calls = log.join().unwrap();
        assert_eq!(
            calls[0].line,
            "PUT /repos/me/calendar/contents/2024/02/29.md HTTP/1.1"
        );
        assert!(calls[0].body.get("sha").is_none());
        assert_eq!(calls[0].body["content"], STANDARD.encode(body));
        assert_eq!(calls[1].body["sha"], "v1");
        assert_eq!(
            calls[4].line,
            "DELETE /repos/me/calendar/contents/2024/02/29.md HTTP/1.1"
        );
        assert_eq!(calls[4].body["sha"], "v2");
    }
}
