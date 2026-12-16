// All device codes and bearer credentials stay in the native process.
use super::*;
use crate::{sync::lock, Calendar};
use serde_json::Value;
use std::{
    process::Command,
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, WebviewWindow};

const CLIENT_ID: &str = "Iv23lizVOTM5s28kPqsF";
const SLUG: &str = "day-by-day-for-mac";
const DEFAULT_REPO: &str = "day-by-day-content";
const LOGIN: &str = "https://github.com/login";
const API: &str = "https://api.github.com";
const VERIFY: &str = "https://github.com/login/device";
const EXPIRED: GithubFailure = GithubFailure::Reconnect("GitHub 授权已过期，请重新登录");

#[derive(Deserialize, Serialize)]
pub(super) struct OAuth {
    client: String,
    refresh: Option<String>,
    expires: Option<u64>,
}
#[derive(Deserialize)]
struct Device {
    device_code: String,
    user_code: String,
    expires_in: u64,
    interval: u64,
}
struct Session {
    id: String,
    client: String,
    create: bool,
    deadline: Instant,
    next: Instant,
    interval: u64,
    device: String,
    grant: Option<Credential>,
}
static SESSION: Mutex<Option<Session>> = Mutex::new(None);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn http() -> Result<Client> {
    Ok(Client::builder()
        .user_agent("Rili-Calendar")
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(20))
        .build()?)
}
fn post(client: &Client, url: &str, form: &[(&str, &str)]) -> Result<Value> {
    let response = client
        .post(url)
        .header(ACCEPT, "application/json")
        .form(form)
        .send()
        .context("连接 GitHub 失败，请检查网络")?;
    ensure!(
        response.status().is_success(),
        "GitHub 授权服务返回 HTTP {}",
        response.status().as_u16()
    );
    response.json().context("GitHub 授权响应无效")
}
fn tokens(value: &Value, client: &str, repo: String) -> Result<Credential> {
    if let Some(error) = value["error"].as_str() {
        match error {
            "access_denied" => bail!("你已取消 GitHub 授权"),
            "expired_token" | "bad_refresh_token" | "invalid_grant" => bail!(EXPIRED),
            "incorrect_client_credentials" | "device_flow_disabled" => {
                bail!("请检查 Client ID 并启用 GitHub App 的 Device Flow")
            }
            _ => bail!("GitHub 授权未完成，请重新登录"),
        }
    }
    let token = value["access_token"]
        .as_str()
        .context("GitHub 未返回访问凭据")?;
    validate_token(token)?;
    let expires = value["expires_in"]
        .as_u64()
        .map(|s| now().saturating_add(s));
    let refresh = value["refresh_token"].as_str().map(String::from);
    ensure!(
        expires.is_none() || refresh.as_ref().is_some_and(|s| !s.is_empty()),
        "GitHub 未返回刷新凭据"
    );
    Ok(Credential {
        repo,
        token: token.to_owned(),
        oauth: Some(OAuth {
            client: client.into(),
            refresh,
            expires,
        }),
    })
}
pub(super) fn refresh_if_needed(
    cred: Credential,
    endpoint: &str,
    save: impl FnOnce(&Credential) -> Result<()>,
) -> Result<String> {
    let Some(oauth) = cred.oauth else {
        return Ok(cred.token);
    };
    if oauth.expires.is_none_or(|at| at > now() + 300) {
        return Ok(cred.token);
    }
    let refresh = oauth.refresh.context(EXPIRED)?;
    let value = post(
        &http()?,
        &format!("{endpoint}/oauth/access_token"),
        &[
            ("client_id", &oauth.client),
            ("grant_type", "refresh_token"),
            ("refresh_token", &refresh),
        ],
    )?;
    let new = tokens(&value, &oauth.client, cred.repo)?;
    save(&new)?;
    Ok(new.token)
}

fn open(url: &str) -> Result<()> {
    ensure!(
        Command::new("/usr/bin/open").arg(url).status()?.success(),
        "请在浏览器打开 GitHub"
    );
    Ok(())
}
fn start(client: String, id: String, create: bool) -> Result<Value> {
    ensure!(
        (8..=32).contains(&client.len())
            && client
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
        "请填写 GitHub App 的公开 Client ID"
    );
    let mut slot = lock(&SESSION)?;
    *slot = None;
    let value = post(
        &http()?,
        &format!("{LOGIN}/device/code"),
        &[("client_id", &client)],
    )?;
    if value["error"].is_string() {
        tokens(&value, &client, String::new())?;
    }
    let device: Device = serde_json::from_value(value)
        .context("无法获取设备码，请在 GitHub App 启用 Device Flow")?;
    let interval = device.interval.clamp(1, 900);
    let start = Instant::now();
    *slot = Some(Session {
        id,
        client,
        create,
        deadline: start + Duration::from_secs(device.expires_in.min(1800)),
        next: start + Duration::from_secs(interval),
        interval,
        device: device.device_code,
        grant: None,
    });
    Ok(json!({"code":device.user_code,"wait":interval}))
}
impl Session {
    fn poll(&mut self, endpoint: &str) -> Result<Value> {
        if self.grant.is_some() {
            return Ok(json!({"ready":true}));
        }
        let wait = self.next.saturating_duration_since(Instant::now());
        if !wait.is_zero() {
            return Ok(json!({"wait":wait.as_secs()+1}));
        }
        let value = post(
            &http()?,
            &format!("{endpoint}/oauth/access_token"),
            &[
                ("client_id", &self.client),
                ("device_code", &self.device),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ],
        )?;
        match value["error"].as_str() {
            Some("slow_down") => {
                self.interval = (self.interval + 5)
                    .max(value["interval"].as_u64().unwrap_or(0))
                    .min(1800)
            }
            Some("authorization_pending") => {}
            _ => {
                self.grant = Some(tokens(&value, &self.client, String::new())?);
                self.device.clear();
                self.deadline = Instant::now() + Duration::from_secs(900);
                return Ok(json!({"ready":true}));
            }
        }
        self.next = Instant::now() + Duration::from_secs(self.interval);
        Ok(json!({"wait":self.interval}))
    }
}
fn api(client: &Client, token: &str, url: &str) -> Result<Value> {
    Ok(checked(client.get(url).bearer_auth(token).send()?)?.json()?)
}
fn pages(client: &Client, token: &str, route: &str, key: &str) -> Result<Vec<Value>> {
    let mut result = vec![];
    for page in 1.. {
        let mut response = api(client, token, &format!("{route}?per_page=100&page={page}"))?;
        let items = response[key]
            .as_array_mut()
            .context("GitHub 仓库清单无效")?;
        let last = items.len() < 100;
        result.append(items);
        if last {
            break;
        }
    }
    Ok(result)
}
fn repositories(
    token: &str,
    base: &str,
    bound: Option<&str>,
    owner: Option<&str>,
) -> Result<(Vec<String>, bool)> {
    let client = http()?;
    let mut repos = vec![];
    let mut can_create = false;
    for installation in pages(
        &client,
        token,
        &format!("{base}/user/installations"),
        "installations",
    )? {
        let Some(id) = installation["id"].as_u64() else {
            continue;
        };
        if installation["permissions"]["contents"] != "write"
            || !installation["suspended_at"].is_null()
        {
            continue;
        }
        if let Some(owner) = owner {
            if !installation["account"]["login"]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(owner))
            {
                continue;
            }
            can_create |= installation["permissions"]["administration"] == "write";
        }
        for repo in pages(
            &client,
            token,
            &format!("{base}/user/installations/{id}/repositories"),
            "repositories",
        )? {
            if repo["private"] != true
                || repo["visibility"] == "internal"
                || repo["archived"] == true
                || repo["permissions"]["push"] == false
            {
                continue;
            }
            if let Some(name) = repo["full_name"].as_str().filter(|name| {
                validate_repo(name).is_ok()
                    && bound.as_ref().is_none_or(|b| b.eq_ignore_ascii_case(name))
            }) {
                repos.push(name.to_string())
            }
        }
    }
    repos.sort();
    repos.dedup();
    Ok((repos, can_create))
}
fn list(token: &str, base: &str, bound: Option<String>) -> Result<Value> {
    let (repos, _) = repositories(token, base, bound.as_deref(), None)?;
    Ok(json!({"repos":repos}))
}

// The quick path only uses this Mac's binding or the signed-in user's own
// dedicated repository. Never select a different accessible repo by position.
fn quick_target(token: &str, base: &str, bound: Option<String>) -> Result<Value> {
    if let Some(repo) = bound {
        let (repos, _) = repositories(token, base, Some(&repo), None)?;
        return Ok(if repos.is_empty() {
            json!({"install":repo})
        } else {
            json!({"repo":repo})
        });
    }
    let user = api(&http()?, token, &format!("{base}/user"))?;
    let owner = user["login"].as_str().context("未能确认 GitHub 账户")?;
    let target = format!("{owner}/{DEFAULT_REPO}");
    validate_repo(&target)?;
    let (repos, can_create) = repositories(token, base, Some(&target), Some(owner))?;
    if !repos.is_empty() {
        return Ok(json!({"repo":target}));
    }
    if !can_create {
        return Ok(json!({"install":target}));
    }
    let result = create_repo(token, base, DEFAULT_REPO)?;
    ensure!(
        result["repo"]
            .as_str()
            .is_some_and(|r| r.eq_ignore_ascii_case(&target)),
        "新仓库与登录账户不符，已停止同步"
    );
    Ok(result)
}
fn create_repo(token: &str, base: &str, name: &str) -> Result<Value> {
    validate_repo(&format!("me/{name}"))?;
    let response = http()?
        .post(format!("{base}/user/repos"))
        .bearer_auth(token)
        .json(&json!({"name":name,"private":true}))
        .send()?;
    match response.status() {
        StatusCode::FORBIDDEN => {
            bail!("请在 GitHub 确认仓库管理写权限（Administration），然后重试")
        }
        StatusCode::UNPROCESSABLE_ENTITY => {
            bail!("仓库名不可用。若已有同名仓库，请确认它是私有的，并为心迹授权。")
        }
        StatusCode::CREATED => {}
        _ => bail!(
            "创建结果未确认，请先在 GitHub 检查仓库（HTTP {}）",
            response.status().as_u16()
        ),
    }
    let repo: Value = response.json()?;
    let full = repo["full_name"]
        .as_str()
        .context("GitHub 未返回仓库名称")?;
    validate_repo(full)?;
    ensure!(
        repo["private"] == true
            && full
                .split_once('/')
                .is_some_and(|(_, n)| n.eq_ignore_ascii_case(name)),
        "请在 GitHub 核对新仓库及可见性"
    );
    Ok(json!({"repo":full}))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Action {
    Config,
    Start { client: String, create: bool },
    OpenDevice,
    Register,
    Owner,
    Install { slug: String },
    Poll,
    Quick,
    List,
    Bind { repo: String },
    Create { name: String },
    Cancel,
    Logout,
}
fn account(state: &Calendar, id: String, action: Action) -> Result<Value> {
    match action {
        Action::Config => {
            return Ok(json!({
                "client":CLIENT_ID,"slug":SLUG,
                "creator":option_env!("RILI_CREATE_CLIENT_ID"),"creatorSlug":option_env!("RILI_CREATE_APP_SLUG")
            }))
        }
        Action::Start { client, create } => {
            if create {
                ensure!(client != CLIENT_ID, "请使用独立的建库应用");
                ensure!(
                    lock(&state.store)?.repo()?.is_none(),
                    "已绑定仓库，不能新建"
                )
            }
            if !create {
                ensure!(client == CLIENT_ID, "建库应用不能用于同步");
            }
            return start(client, id, create);
        }
        Action::Register => {
            open("https://github.com/settings/apps/new")?;
            return Ok(Value::Null);
        }
        Action::Install { slug } => {
            ensure!(
                slug.len() <= 100 && slug.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
                "GitHub App 名称无效"
            );
            if slug.is_empty() {
                open("https://github.com/settings/installations")?
            } else {
                open(&format!("https://github.com/apps/{slug}/installations/new"))?
            }
            return Ok(Value::Null);
        }
        Action::Logout => {
            let _serial = lock(&state.network)?;
            match security_framework::passwords::delete_generic_password(
                KEYCHAIN_SERVICE,
                KEYCHAIN_ACCOUNT,
            ) {
                Ok(()) => {}
                Err(e) if e.code() == -25300 => {}
                Err(_) => bail!("未能移除本机钥匙串凭据，请重试"),
            }
            lock(&state.store)?.db.execute(
                "INSERT OR REPLACE INTO settings(name,value) VALUES ('signed_out','1')",
                [],
            )?;
            return Ok(Value::Null);
        }
        _ => {}
    }
    let mut slot = lock(&SESSION)?;
    if matches!(action, Action::Cancel) {
        if slot.as_ref().is_some_and(|s| s.id == id) {
            *slot = None;
        }
        return Ok(Value::Null);
    }
    let s = slot
        .as_mut()
        .filter(|s| s.id == id)
        .context("请重新登录 GitHub")?;
    if Instant::now() >= s.deadline {
        *slot = None;
        bail!("设备授权已过期，请重新登录");
    }
    if matches!(action, Action::OpenDevice) {
        open(VERIFY)?;
        return Ok(Value::Null);
    }
    if matches!(action, Action::Poll) {
        return s.poll(LOGIN);
    }
    let grant = s.grant.as_mut().context("请先完成 GitHub 授权")?;
    let result = match action {
        Action::Owner if s.create => {
            let owner = api(&http()?, &grant.token, &format!("{API}/user"))?;
            let name = owner["login"].as_str().context("未能确认建库账户")?;
            return Ok(json!({"owner":name}));
        }
        Action::List if !s.create => {
            let bound = lock(&state.store)?.repo()?;
            return list(&grant.token, API, bound);
        }
        Action::Quick if !s.create => {
            let _serial = lock(&state.network)?;
            let bound = lock(&state.store)?.repo()?;
            return quick_target(&grant.token, API, bound);
        }
        Action::Bind { repo } if !s.create => {
            let _serial = lock(&state.network)?;
            let repo = repo.to_ascii_lowercase();
            ensure!(
                lock(&state.store)?
                    .repo()?
                    .is_none_or(|r| r.eq_ignore_ascii_case(&repo)),
                "请保留本机已绑定的仓库"
            );
            Github::new(&repo, &grant.token)?.validate_private()?;
            grant.repo = repo.clone();
            save_credential(grant)?;
            lock(&state.store)?.bind(&repo)?;
            Value::Null
        }
        Action::Create { name } if s.create => {
            let _serial = lock(&state.network)?;
            ensure!(
                lock(&state.store)?.repo()?.is_none(),
                "已绑定仓库，不能新建"
            );
            create_repo(&grant.token, API, &name)?
        }
        _ => bail!("该授权不能用于此操作"),
    };
    *slot = None;
    Ok(result)
}

#[tauri::command]
pub async fn github_account(
    app: AppHandle,
    window: WebviewWindow,
    id: String,
    request: Action,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("请在主窗口操作".into());
    }
    tauri::async_runtime::spawn_blocking(move || account(&app.state::<Calendar>(), id, request))
        .await
        .map_err(|_| "授权任务意外中断".to_string())?
        .map_err(crate::message)
}

#[cfg(test)]
mod tests {
    use super::super::tests::fixture;
    use super::*;

    #[test]
    #[ignore = "仅在联调时向 GitHub 申请一次未授权设备码"]
    fn live_device_request_without_authorization() -> Result<()> {
        let reply = start(CLIENT_ID.into(), "integration".into(), false)?;
        ensure!(
            reply["code"].as_str().is_some_and(|s| !s.is_empty()),
            "缺少用户码"
        );
        std::thread::sleep(Duration::from_secs(reply["wait"].as_u64().unwrap() + 1));
        let mut session = lock(&SESSION)?.take().unwrap();
        let pending = session.poll(LOGIN)?;
        ensure!(
            pending["wait"].is_u64() && session.grant.is_none(),
            "未处于等待授权状态"
        );
        Ok(())
    }

    #[test]
    fn device_poll_obeys_backoff_and_keeps_tokens_native() -> Result<()> {
        let (server, log) = fixture(vec![
            (200, json!({"error":"authorization_pending"})),
            (200, json!({"error":"slow_down"})),
            (
                200,
                json!({"access_token":"test-access","expires_in":28800,"refresh_token":"test-refresh"}),
            ),
        ]);
        let mut session = Session {
            id: "sample".into(),
            client: "fixture-test".into(),
            create: false,
            next: Instant::now(),
            interval: 5,
            deadline: Instant::now() + Duration::from_secs(900),
            device: "fixture-device".into(),
            grant: None,
        };
        assert_eq!(session.poll(&server.repo_url)?, json!({"wait":5}));
        assert!(session.poll(&server.repo_url)?["wait"].as_u64().unwrap() > 0);
        session.next = Instant::now();
        assert_eq!(session.poll(&server.repo_url)?, json!({"wait":10}));
        session.next = Instant::now();
        assert_eq!(session.poll(&server.repo_url)?, json!({"ready":true}));
        assert_eq!(session.grant.unwrap().token, "test-access");
        assert!(session.device.is_empty());
        for req in log.join().unwrap() {
            assert!(req
                .line
                .starts_with("POST /repos/me/calendar/oauth/access_token "));
            assert!(req
                .body
                .as_str()
                .unwrap()
                .contains("device_code=fixture-device"));
            assert!(!req.body.as_str().unwrap().contains("client_secret"));
        }
        Ok(())
    }
    #[test]
    fn refresh_rotates_both_secrets_without_rebinding() -> Result<()> {
        let (server, log) = fixture(vec![(
            200,
            json!({"access_token":"new-access","refresh_token":"new-refresh","expires_in":28800}),
        )]);
        let old = tokens(
            &json!({"access_token":"old","refresh_token":"old-refresh","expires_in":120}),
            "fixture-test",
            "a/b".into(),
        )?;
        let mut persisted = vec![];
        assert_eq!(
            refresh_if_needed(old, &server.repo_url, |cred| {
                persisted = serde_json::to_vec(cred)?;
                Ok(())
            })?,
            "new-access"
        );
        let next: Credential = serde_json::from_slice(&persisted)?;
        assert_eq!(next.repo, "a/b");
        assert_eq!(
            next.oauth.as_ref().unwrap().refresh.as_deref(),
            Some("new-refresh")
        );
        assert_eq!(
            refresh_if_needed(next, "unused", |_| panic!("valid credential rewritten"))?,
            "new-access"
        );
        let request = log.join().unwrap().pop().unwrap();
        let body = request.body.as_str().unwrap();
        assert!(
            body.contains("grant_type=refresh_token")
                && body.contains("refresh_token=old-refresh")
                && !body.contains("client_secret")
        );
        let error = tokens(&json!({"error":"bad_refresh_token"}), "test", String::new())
            .err()
            .unwrap();
        assert!(needs_reconnect(&error));
        Ok(())
    }

    #[test]
    fn list_limits_access_to_writable_private_repositories() -> Result<()> {
        let installed = json!({"installations":[{"id":1,"permissions":{"contents":"read"}},{"id":2,"permissions":{"contents":"write"}}]});
        let repos = json!({"repositories":[
            {"full_name":"me/one","private":true},
            {"full_name":"me/another","private":true},
            {"full_name":"me/public","private":false},
            {"full_name":"me/archive","private":true,"archived":true},
            {"full_name":"me/internal","private":true,"visibility":"internal"},
            {"full_name":"me/read","private":true,"permissions":{"push":false}}
        ]});
        let (server, log) = fixture(vec![
            (200, installed.clone()),
            (200, repos.clone()),
            (200, installed),
            (200, repos),
        ]);
        assert_eq!(
            list("fixture", &server.repo_url, None)?,
            json!({"repos":["me/another","me/one"]})
        );
        assert_eq!(
            list("fixture", &server.repo_url, Some("Me/One".into()))?,
            json!({"repos":["me/one"]})
        );
        let requests = log.join().unwrap();
        assert!(requests[1]
            .line
            .contains("/user/installations/2/repositories?per_page=100&page=1"));
        assert!(requests.iter().all(|r| r.auth == "Bearer fixture"));
        Ok(())
    }

    #[test]
    fn quick_sync_only_creates_personal_private_repo_with_approved_permissions() -> Result<()> {
        let user = json!({"login":"me"});
        let admin = json!({"id":2,"account":{"login":"me"},"permissions":{"contents":"write","administration":"write"}});
        let other = json!({"id":1,"account":{"login":"someone-else"},"permissions":{"contents":"write","administration":"write"}});
        let (server, log) = fixture(vec![
            (200, user.clone()),
            (200, json!({"installations":[other]})),
            (200, user.clone()),
            (
                200,
                json!({"installations":[{"id":2,"account":{"login":"me"},"permissions":{"contents":"write"}}]}),
            ),
            (200, json!({"repositories":[]})),
            (200, user),
            (200, json!({"installations":[admin]})),
            (
                200,
                json!({"repositories":[{"full_name":"me/other","private":true}]}),
            ),
            (
                201,
                json!({"full_name":"me/day-by-day-content","private":true}),
            ),
        ]);
        for _ in 0..2 {
            assert_eq!(
                quick_target("fixture", &server.repo_url, None)?,
                json!({"install":"me/day-by-day-content"})
            );
        }
        assert_eq!(
            quick_target("fixture", &server.repo_url, None)?,
            json!({"repo":"me/day-by-day-content"})
        );
        let requests = log.join().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r.line.starts_with("POST"))
                .count(),
            1
        );
        assert_eq!(
            requests.last().unwrap().body,
            json!({"name":"day-by-day-content","private":true})
        );
        Ok(())
    }

    #[test]
    fn quick_sync_respects_binding_and_reuses_existing_repo_without_admin() -> Result<()> {
        let installed = json!({"installations":[{"id":2,"account":{"login":"me"},"permissions":{"contents":"write"}}]});
        let repos = json!({"repositories":[{"full_name":"me/day-by-day-content","private":true}]});
        let (server, log) = fixture(vec![
            (200, installed.clone()),
            (200, repos.clone()),
            (200, json!({"login":"me"})),
            (200, installed),
            (200, repos),
        ]);
        assert_eq!(
            quick_target("fixture", &server.repo_url, Some("me/old".into()))?,
            json!({"install":"me/old"})
        );
        assert_eq!(
            quick_target("fixture", &server.repo_url, None)?,
            json!({"repo":"me/day-by-day-content"})
        );
        assert!(log
            .join()
            .unwrap()
            .iter()
            .all(|r| r.line.starts_with("GET")));
        Ok(())
    }

    #[test]
    fn creation_always_requests_private_and_checks_result() -> Result<()> {
        let (server, log) = fixture(vec![
            (201, json!({"private":true,"full_name":"test/new"})),
            (201, json!({"private":false,"full_name":"test/new"})),
            (403, json!({})),
        ]);
        assert!(create_repo("fixture", &server.repo_url, "other/new").is_err());
        assert_eq!(
            create_repo("fixture", &server.repo_url, "new")?,
            json!({"repo":"test/new"})
        );
        assert!(create_repo("fixture", &server.repo_url, "new").is_err());
        assert!(create_repo("fixture", &server.repo_url, "new")
            .unwrap_err()
            .to_string()
            .contains("Administration"));
        for r in log.join().unwrap() {
            assert_eq!(r.body, json!({"name":"new","private":true}));
            assert!(r.line.contains("/user/repos "));
        }
        Ok(())
    }
}
