//! CLI product capabilities and compatibility, alongside protocol adapters.
use crate::{agent_entry, cli_install, deveco_auth, language::Locale, types::Agent, Hub};
use serde_json::Value;
use std::{future::Future, path::PathBuf, pin::Pin};

pub(crate) struct QuotaRequest {
    pub agent: Agent,
    pub cwd: PathBuf,
    pub path: String,
    pub state_root: Option<String>,
    pub locale: Locale,
}

type QuotaFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

pub(crate) trait AgentProduct: Send + Sync {
    fn quota_directory(&self) -> &'static str {
        "usage-discovery"
    }

    fn read_quota(&self, request: QuotaRequest) -> QuotaFuture {
        Box::pin(crate::engine::read_quota(
            request.agent,
            request.cwd.to_string_lossy().into_owned(),
            request.path,
            request.state_root,
        ))
    }

    fn validate_acp_session(&self, _session: &Value) -> Result<(), String> {
        Ok(())
    }

    fn acp_message<'a>(
        &self,
        _update: &Value,
        text: &'a str,
        _pending: &mut Option<String>,
    ) -> (Option<String>, Option<&'a str>) {
        (None, Some(text))
    }

    fn acp_prompt_error<'a>(
        &self,
        _stop_reason: Option<&str>,
        _warning: Option<&'a str>,
    ) -> Option<&'a str> {
        None
    }
}

struct ProtocolProduct;
impl AgentProduct for ProtocolProduct {}

struct Deveco;
impl AgentProduct for Deveco {
    fn quota_directory(&self) -> &'static str {
        deveco_auth::AUTH_DIRECTORY
    }

    fn read_quota(&self, request: QuotaRequest) -> QuotaFuture {
        Box::pin(async move {
            deveco_auth::default_agent(&request.agent)?;
            deveco_auth::read_quota(
                || {
                    deveco_auth::command(
                        &request.agent.command,
                        &request.path,
                        &request.cwd,
                        &request.agent,
                    )
                },
                request.locale,
            )
            .await
        })
    }

    fn validate_acp_session(&self, session: &Value) -> Result<(), String> {
        if session["configOptions"].as_array().is_some_and(|options| {
            options.iter().any(|option| {
                option["category"] == "model"
                    && option["currentValue"] == "unknown/unknown"
                    && option["options"].as_array().is_some_and(Vec::is_empty)
            })
        }) {
            return Err("DevEco Code 没有可用模型。请在「设置 → Agents → DevEco Code → 使用设置」中登录华为账号，或在 DevEco Code 中配置其他模型后重试。".into());
        }
        Ok(())
    }

    fn acp_message<'a>(
        &self,
        update: &Value,
        text: &'a str,
        pending: &mut Option<String>,
    ) -> (Option<String>, Option<&'a str>) {
        if update["_meta"]["error"].is_object() && deveco_auth::is_agreement_rejection(text) {
            // DevEco sends the agreement refusal as a chunk before the terminal reply.
            *pending = Some(text.to_owned());
            (None, None)
        } else {
            (None, Some(text))
        }
    }

    fn acp_prompt_error<'a>(
        &self,
        stop_reason: Option<&str>,
        warning: Option<&'a str>,
    ) -> Option<&'a str> {
        (stop_reason == Some("refusal") && warning.is_some())
            .then_some(deveco_auth::AGREEMENT_REQUIRED)
    }
}

struct Antigravity;
impl AgentProduct for Antigravity {
    fn read_quota(&self, request: QuotaRequest) -> QuotaFuture {
        Box::pin(async move {
            crate::antigravity_quota::read(
                &request.agent,
                &request.cwd.to_string_lossy(),
                &request.path,
            )
            .await
        })
    }

    fn acp_message<'a>(
        &self,
        _update: &Value,
        text: &'a str,
        pending: &mut Option<String>,
    ) -> (Option<String>, Option<&'a str>) {
        // A standalone model warning can precede end_turn or a normal reply.
        if pending.is_some() && text.trim().is_empty() {
            return (None, None);
        }
        let previous = pending.take();
        if text.len() <= 2048 && antigravity_bad_request(text).is_some() {
            *pending = Some(text.to_owned());
            (previous, None)
        } else {
            (previous, Some(text))
        }
    }

    fn acp_prompt_error<'a>(
        &self,
        _stop_reason: Option<&str>,
        warning: Option<&'a str>,
    ) -> Option<&'a str> {
        warning.and_then(antigravity_bad_request)
    }
}

fn antigravity_bad_request(text: &str) -> Option<&str> {
    let diagnostic = text.strip_prefix("\n⚠")?.strip_suffix('\n')?;
    let diagnostic = diagnostic.trim_start_matches('\u{fe0f}').trim_start();
    let message = diagnostic.strip_prefix("INVALID_ARGUMENT (code 400): ")?;
    (!message.is_empty() && !message.contains(['\r', '\n'])).then_some(diagnostic)
}

pub(crate) fn adapter(agent: &Agent) -> &'static dyn AgentProduct {
    match (agent.protocol.as_str(), agent.id.as_str()) {
        ("acp", "deveco") => &Deveco,
        ("acp", "antigravity") => &Antigravity,
        _ => &ProtocolProduct,
    }
}

pub(crate) async fn read_quota(
    hub: &Hub,
    mut agent: Agent,
    locale: Locale,
) -> Result<Value, String> {
    let product = adapter(&agent);
    let usage = hub.installations.use_cli(&agent.id)?;
    let root = hub.file.parent().ok_or("应用目录不存在")?;
    let path = cli_install::managed_path(root, &hub.path);
    let (program, path) = agent_entry(&agent, &path).await?;
    agent.command = program;
    let cwd = root.join(product.quota_directory());
    tokio::fs::create_dir_all(&cwd)
        .await
        .map_err(|e| e.to_string())?;
    let state_root = Some(root.join("agent-state").to_string_lossy().into_owned());
    usage
        .run(product.read_quota(QuotaRequest {
            agent,
            cwd,
            path,
            state_root,
            locale,
        }))
        .await
}
