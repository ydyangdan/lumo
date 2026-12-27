use crate::{
    agent_entry, cli_install, cli_process,
    deveco_server::{self, Server},
    diagnostics::Diagnostics,
    language::{self, Locale},
    provider_connections,
    types::Agent,
    Hub,
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    process::Output,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle, State};
use tokio::{
    process::Command,
    sync::{watch, Mutex},
};

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Agreement {
    terms_url: String,
    privacy_url: String,
    version: String,
}

impl Agreement {
    fn is_valid(&self) -> bool {
        !self.version.is_empty()
            && self.version.len() <= 40
            && !self.version.chars().any(char::is_control)
            && [&self.terms_url, &self.privacy_url].iter().all(|url| {
                reqwest::Url::parse(url).is_ok_and(|url| {
                    url.scheme() == "https" && url.host_str() == Some("legal.cloud.huawei.com")
                })
            })
    }
}

#[derive(Deserialize, Serialize)]
pub(crate) struct AgreementStatus {
    #[serde(flatten)]
    agreement: Agreement,
    accepted: bool,
}

#[derive(Deserialize)]
struct AgreementResponse {
    #[serde(flatten)]
    status: AgreementStatus,
    upload: AgreementUpload,
}

#[derive(Deserialize)]
struct AgreementUpload {
    state: String,
}

#[derive(Serialize)]
pub(crate) struct SetupStatus {
    agreement: Result<AgreementStatus, String>,
    login: Option<Result<bool, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credential {
    #[serde(rename = "providerID")]
    provider_id: String,
    #[serde(rename = "type")]
    kind: String,
}

fn status_error(
    status: Option<StatusCode>,
    locale: Locale,
    zh: &'static str,
    en: &'static str,
) -> &'static str {
    if status == Some(StatusCode::NOT_FOUND) {
        locale.text(
            "当前 DevEco Code CLI 版本未提供此状态查询，请更新后重试。",
            "This DevEco Code CLI version does not report this status. Update the CLI and try again.",
        )
    } else {
        locale.text(zh, en)
    }
}

async fn logged_in(server: &Server, locale: Locale) -> Result<bool, String> {
    let credentials: Vec<Credential> = server.request("/auth", None).await.map_err(|status| {
        status_error(
            status,
            locale,
            "无法确认 DevEco Code 的华为账号登录状态，请重试。",
            "Could not verify Huawei sign-in for DevEco Code. Try again.",
        )
    })?;
    Ok(credentials
        .iter()
        .any(|credential| credential.provider_id == "deveco" && credential.kind == "oauth"))
}

const AGREEMENT_PATH: &str = "/global/product-agreement";

async fn agreement(server: &Server, locale: Locale) -> Result<AgreementStatus, String> {
    let agreement: AgreementStatus =
        server
            .request(AGREEMENT_PATH, None)
            .await
            .map_err(|status| {
                status_error(
                    status,
                    locale,
                    "无法读取 DevEco Code 产品协议，请重试。",
                    "Could not read the DevEco Code product agreements. Try again.",
                )
            })?;
    if !agreement.agreement.is_valid() {
        return Err(locale.text(
            "DevEco Code 未返回有效的华为产品协议，请检查或更新 CLI 后重试。",
            "DevEco Code returned invalid Huawei product agreements. Check or update the CLI and try again.",
        ).into());
    }
    Ok(agreement)
}

struct Cli {
    program: String,
    path: String,
    cwd: PathBuf,
    agent: Agent,
}

impl Cli {
    async fn resolve(
        state: &Hub,
        agent: Agent,
    ) -> Result<(Self, crate::installations::CliUse), String> {
        default_agent(&agent)?;
        let usage = state.installations.use_cli(&agent.id)?;
        let root = state.file.parent().ok_or("应用目录不存在")?;
        let managed = cli_install::managed_path(root, &state.path);
        let (program, path) = agent_entry(&agent, &managed).await?;
        let cwd = root.join(AUTH_DIRECTORY);
        tokio::fs::create_dir_all(&cwd)
            .await
            .map_err(|e| e.to_string())?;
        Ok((
            Self {
                program,
                path,
                cwd,
                agent,
            },
            usage,
        ))
    }

    fn command(&self) -> Command {
        command(&self.program, &self.path, &self.cwd, &self.agent)
    }

    fn login_command(&self) -> Command {
        let mut command = self.command();
        command.args([
            "auth",
            "login",
            "--provider",
            "deveco",
            "--method",
            "Sign in with HUAWEI ID",
        ]);
        // DevEco 0.3.1 can wait on a second models.dev fetch before showing
        // the Huawei sign-in page. Login only needs the built-in provider.
        command.env("DEVECO_DISABLE_MODELS_FETCH", "true");
        command
    }
}

pub(crate) const AUTH_DIRECTORY: &str = "agent-auth/deveco";

pub(crate) fn command(program: &str, path: &str, cwd: &std::path::Path, agent: &Agent) -> Command {
    let mut command = Command::new(program);
    command
        .current_dir(cwd)
        .env("PATH", path)
        .envs(&agent.env)
        .env("NO_COLOR", "1");
    command
}

pub(crate) const AGREEMENT_REQUIRED: &str = "DevEco Code 需要确认产品协议。请在运行 Agent 的电脑上打开「设置 → Agents → DevEco Code → 使用设置」，阅读并确认产品协议后重试。";

pub(crate) fn is_agreement_rejection(text: &str) -> bool {
    matches!(text.trim(),
        "Review the product agreements in DevEco Code or run `deveco auth consent` on the server before continuing."
        | "The DevEco Code service agreements changed. Review and accept them before retrying your request.")
}

pub(crate) fn default_agent(agent: &Agent) -> Result<(), String> {
    if agent.id != "deveco" || agent.protocol != "acp" || agent.instance_id.is_some() {
        return Err("请选择 DevEco Code 的默认账号。".into());
    }
    Ok(())
}

pub(crate) async fn read_quota(
    command: impl Fn() -> Command,
    locale: Locale,
) -> Result<Value, String> {
    deveco_server::inspect(command, locale, |server| async move {
        if !logged_in(&server, locale).await? {
            return Err(crate::deveco_quota::sign_in_required(locale).into());
        }
        crate::deveco_quota::read(&server, locale).await
    })
    .await
}

#[tauri::command]
pub(crate) async fn deveco_setup_status(
    app: AppHandle,
    state: State<'_, Hub>,
    agent: Agent,
) -> Result<SetupStatus, String> {
    let (cli, usage) = Cli::resolve(&state, agent).await?;
    let pending = state.deveco_login_sessions.pending().await.is_some();
    let locale = language::current_locale(&app);
    usage
        .run(async move {
            deveco_server::inspect(
                || cli.command(),
                locale,
                |server| async move {
                    let (agreement, login) = tokio::join!(agreement(&server, locale), async {
                        if pending {
                            None
                        } else {
                            Some(logged_in(&server, locale).await)
                        }
                    });
                    Ok(SetupStatus { agreement, login })
                },
            )
            .await
        })
        .await
}

#[tauri::command]
pub(crate) async fn deveco_agreement(
    app: AppHandle,
    state: State<'_, Hub>,
    agent: Agent,
    reviewed: Option<Agreement>,
) -> Result<AgreementStatus, String> {
    let (cli, usage) = Cli::resolve(&state, agent).await?;
    let locale = language::current_locale(&app);
    usage
        .run(async move {
            let agent = &cli.agent;
            deveco_server::inspect(
                || cli.command(),
                locale,
                |server| async move {
                    let current = agreement(&server, locale).await?;
                    let Some(reviewed) = reviewed else {
                        return Ok(current);
                    };
                    let changed = locale.text(
                "DevEco Code 协议已更新，请重新读取并阅读最新协议。",
                "The DevEco Code agreements changed. Re-read and review the latest agreements.",
            );
                    if reviewed != current.agreement {
                        return Err(changed.into());
                    }
                    let result: AgreementResponse = server
                        .request(
                            AGREEMENT_PATH,
                            Some(json!({
                                "version": reviewed.version,
                                "accepted": true,
                            })),
                        )
                        .await
                        .map_err(|status| {
                            if status == Some(StatusCode::CONFLICT) {
                                changed
                            } else {
                                locale.text(
                        "DevEco Code 未确认接受协议，请重试。",
                        "DevEco Code did not confirm acceptance of the agreements. Try again.",
                    )
                            }
                        })?;
                    if result.status.agreement != reviewed
                        || result.upload.state == "review_required"
                    {
                        return Err(changed.into());
                    }
                    if !result.status.accepted {
                        return Err(locale.text(
                    "DevEco Code 未确认接受协议，请重试。",
                    "DevEco Code did not confirm acceptance of the agreements. Try again.",
                ).into());
                    }
                    provider_connections::invalidate_account(agent);
                    Ok(result.status)
                },
            )
            .await
        })
        .await
}

#[derive(Clone)]
enum LoginState {
    Starting,
    BrowserRequested,
    BrowserUnconfirmed,
    Finished(Result<(), String>),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LoginProgress {
    Starting,
    BrowserRequested,
    BrowserUnconfirmed,
}

struct ActiveLogin {
    updates: watch::Receiver<LoginState>,
    cancel: watch::Sender<bool>,
}

#[derive(Default)]
pub(crate) struct LoginSessions(Mutex<Option<ActiveLogin>>);

impl LoginSessions {
    async fn pending(&self) -> Option<watch::Receiver<LoginState>> {
        let active = self.0.lock().await;
        active
            .as_ref()
            .filter(|login| !matches!(*login.updates.borrow(), LoginState::Finished(_)))
            .map(|login| login.updates.clone())
    }

    async fn start(
        &self,
        hub: &Hub,
        agent: Agent,
        restart: bool,
        diagnostics: Diagnostics,
    ) -> Result<watch::Receiver<LoginState>, String> {
        default_agent(&agent)?;
        let mut active = self.0.lock().await;
        if let Some(previous) = active.as_mut() {
            if !matches!(*previous.updates.borrow(), LoginState::Finished(_)) {
                if !restart {
                    return Ok(previous.updates.clone());
                }
                // Release the previous CLI's local callback listener before relaunching.
                previous.cancel.send_replace(true);
                let _ = previous
                    .updates
                    .wait_for(|state| matches!(state, LoginState::Finished(_)))
                    .await;
            }
        }
        let (cli, usage) = Cli::resolve(hub, agent).await?;
        let (status, updates) = watch::channel(LoginState::Starting);
        let (cancel, cancelled) = watch::channel(false);
        let cancel_active = cancel.clone();
        tokio::spawn(async move {
            let _usage = usage;
            let result = cli.login(&status, cancelled, &diagnostics).await;
            status.send_replace(LoginState::Finished(result));
        });
        *active = Some(ActiveLogin {
            updates: updates.clone(),
            cancel: cancel_active,
        });
        Ok(updates)
    }
}

impl Cli {
    async fn login(
        &self,
        status: &watch::Sender<LoginState>,
        cancelled: watch::Receiver<bool>,
        diagnostics: &Diagnostics,
    ) -> Result<(), String> {
        let output = run_login(
            &mut self.login_command(),
            status,
            cancelled,
            Duration::from_secs(15),
            |requested, started| {
                diagnostics.outcome("deveco_login_browser_start", started, requested)
            },
        )
        .await?;
        login_result(&output)?;
        provider_connections::invalidate_account(&self.agent);
        Ok(())
    }
}

async fn run_login(
    command: &mut Command,
    status: &watch::Sender<LoginState>,
    cancelled: watch::Receiver<bool>,
    startup: Duration,
    on_startup: impl Fn(bool, Instant),
) -> Result<Output, String> {
    // The CLI prints the marker before running its Huawei login callback.
    // Reaching that step does not confirm that the browser has opened.
    let started = Instant::now();
    let (send, mut launch) = tokio::sync::oneshot::channel();
    let output = cli_process::output_until_cancelled(
        command,
        Duration::from_secs(300),
        cancelled,
        Some((b"Opening browser for login".to_vec(), send)),
    );
    tokio::pin!(output);
    let output = tokio::select! {
        result = &mut output => result,
        launched = tokio::time::timeout(startup, &mut launch) => match launched {
            Ok(Ok(())) => {
                on_startup(true, started);
                status.send_replace(LoginState::BrowserRequested);
                output.await
            }
            Ok(Err(_)) => output.await,
            Err(_) => {
                on_startup(false, started);
                status.send_replace(LoginState::BrowserUnconfirmed);
                tokio::select! {
                    result = &mut output => result,
                    launched = &mut launch => {
                        if launched.is_ok() {
                            on_startup(true, started);
                            status.send_replace(LoginState::BrowserRequested);
                        }
                        output.await
                    }
                }
            }
        }
    };
    output.map_err(|error| format!("华为账号登录未完成。{error}，请重试。"))
}

#[tauri::command]
pub(crate) async fn deveco_login_status(
    app: AppHandle,
    state: State<'_, Hub>,
    agent: Agent,
    on_progress: Channel<LoginProgress>,
) -> Result<bool, String> {
    default_agent(&agent)?;
    if let Some(updates) = state.deveco_login_sessions.pending().await {
        wait_for_login(updates, on_progress).await?;
        return Ok(true);
    }
    let (cli, usage) = Cli::resolve(&state, agent).await?;
    let locale = language::current_locale(&app);
    usage
        .run(async move {
            deveco_server::inspect(
                || cli.command(),
                locale,
                |server| async move { logged_in(&server, locale).await },
            )
            .await
        })
        .await
}

#[tauri::command]
pub(crate) async fn deveco_login(
    state: State<'_, Hub>,
    diagnostics: State<'_, Diagnostics>,
    agent: Agent,
    restart: Option<bool>,
    on_progress: Channel<LoginProgress>,
) -> Result<(), String> {
    let updates = state
        .deveco_login_sessions
        .start(
            &state,
            agent,
            restart.unwrap_or(false),
            diagnostics.inner().clone(),
        )
        .await?;
    wait_for_login(updates, on_progress).await
}

async fn wait_for_login(
    mut updates: watch::Receiver<LoginState>,
    on_progress: Channel<LoginProgress>,
) -> Result<(), String> {
    loop {
        let status = updates.borrow_and_update().clone();
        match status {
            LoginState::Starting => {
                let _ = on_progress.send(LoginProgress::Starting);
            }
            LoginState::BrowserRequested => {
                let _ = on_progress.send(LoginProgress::BrowserRequested);
            }
            LoginState::BrowserUnconfirmed => {
                let _ = on_progress.send(LoginProgress::BrowserUnconfirmed);
            }
            LoginState::Finished(result) => return result,
        }
        updates
            .changed()
            .await
            .map_err(|_| "DevEco Code 登录意外中断，请重试。")?;
    }
}

fn login_result(output: &Output) -> Result<(), String> {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if output.status.success() && stdout.contains("Login successful") {
        return Ok(());
    }
    if stdout.contains("only supports China-region accounts")
        || stderr.contains("only supports China-region accounts")
    {
        return Err("DevEco Code 当前仅支持中国区华为账号。".into());
    }
    if stdout.contains("only available in Mainland China")
        || stderr.contains("only available in Mainland China")
    {
        return Err("DevEco Code 当前仅在中国大陆提供登录服务。".into());
    }
    for text in [&stdout, &stderr] {
        if text.contains("Failed to open login page") || text.contains("Failed to open browser") {
            return Err("DevEco Code 无法打开系统浏览器，请检查默认浏览器设置后重试。".into());
        }
        if text.contains("All ports are in use") {
            return Err("DevEco Code 的本机授权回调端口已被占用，请结束其他登录后重试。".into());
        }
    }
    Err("DevEco Code 未确认华为账号登录成功，请重试。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deveco_auth_only_reports_agreements_with_official_links_and_valid_versions() {
        let mut status: AgreementStatus = serde_json::from_value(json!({
            "version": "2",
            "termsUrl": "https://legal.cloud.huawei.com/terms",
            "privacyUrl": "https://legal.cloud.huawei.com/privacy",
            "accepted": true
        }))
        .unwrap();
        assert!(status.agreement.is_valid());
        assert!(status.accepted);
        status.agreement.version.clear();
        assert!(!status.agreement.is_valid());
        status.agreement.version = "1".into();
        status.agreement.terms_url = "https://legal.cloud.huawei.com.example.test/terms".into();
        assert!(!status.agreement.is_valid());
    }

    #[cfg(unix)]
    #[test]
    fn deveco_auth_requires_a_login_confirmation_even_on_zero_exit() {
        use std::os::unix::process::ExitStatusExt;
        let mut output = Output {
            status: std::process::ExitStatus::from_raw(0),
            stdout: b"Opening browser for login...\nDone".to_vec(),
            stderr: vec![],
        };
        assert!(login_result(&output).is_err());
        output.stdout = b"Login successful\nDone".to_vec();
        assert!(login_result(&output).is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn deveco_auth_reports_browser_request_while_the_cli_waits() {
        let mut command = Command::new("/bin/sh");
        command.args([
            "-c",
            "printf 'Opening browser for login...\\n'; exec /bin/sleep 30",
        ]);
        let (status, mut updates) = watch::channel(LoginState::Starting);
        let (cancel, cancelled) = watch::channel(false);
        let output = run_login(
            &mut command,
            &status,
            cancelled,
            Duration::from_secs(5),
            |_, _| {},
        );
        tokio::pin!(output);
        tokio::select! {
            result = &mut output => panic!("CLI stopped before authorization: {result:?}"),
            changed = updates.changed() => {
                changed.unwrap();
                assert!(matches!(*updates.borrow(), LoginState::BrowserRequested));
            }
        }
        cancel.send_replace(true);
        assert!(output.await.unwrap_err().contains("CLI 操作已取消"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn deveco_auth_offers_retry_without_stopping_a_slow_launch() {
        let mut command = Command::new("/bin/sleep");
        command.arg("30");
        let (status, mut updates) = watch::channel(LoginState::Starting);
        let (cancel, cancelled) = watch::channel(false);
        let output = run_login(
            &mut command,
            &status,
            cancelled,
            Duration::from_millis(40),
            |_, _| {},
        );
        tokio::pin!(output);
        tokio::select! {
            result = &mut output => panic!("Stopped a pending CLI: {result:?}"),
            changed = updates.changed() => {
                changed.unwrap();
                assert!(matches!(*updates.borrow(), LoginState::BrowserUnconfirmed));
            }
        }
        cancel.send_replace(true);
        assert!(output.await.unwrap_err().contains("CLI 操作已取消"));
    }
}
