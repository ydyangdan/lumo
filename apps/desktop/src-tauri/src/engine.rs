#[path = "turn_health.rs"]
mod health;
use crate::types::*;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, OnceLock,
    },
};
#[cfg(feature = "desktop")]
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::{oneshot, watch, Mutex},
    time::{timeout, Duration},
};

#[path = "engine_cline.rs"]
mod cline;
#[cfg(windows)]
#[path = "openclaude_prompt.rs"]
mod openclaude_prompt;
#[path = "provider_context.rs"]
pub(crate) mod context;
#[path = "providers/mod.rs"]
mod providers;
#[cfg(feature = "desktop")]
#[path = "skydive_apps.rs"]
pub(crate) mod skydive_apps;
#[path = "skydive_direct.rs"]
pub(crate) mod skydive_direct;
#[cfg(feature = "desktop")]
#[path = "skydive_warm.rs"]
pub(crate) mod skydive_warm;
#[path = "engine_history.rs"]
pub(crate) mod history;
type EventSink = Arc<dyn Fn(AgentEvent) + Send + Sync>;
type Pending = HashMap<u64, oneshot::Sender<Result<Value, String>>>;
pub(crate) struct Connection {
    pub id: String,
    pub agent_id: String,
    pub(crate) session_id: String,
    pub instance_id: Option<String>,
    pub account_generation: u64,
    pub(crate) native_stamp: OnceLock<context::WorkspaceStamp>,
    // Outer None is a remote connection; the inner handle can be closed
    // independently of readers holding the shared connection.
    writer: Option<Mutex<Option<ChildStdin>>>,
    next: Arc<AtomicU64>,
    current: std::sync::Mutex<std::sync::Weak<Process>>,
    alive: AtomicBool,
    stop: watch::Sender<bool>,
    pub(crate) exited: watch::Sender<bool>,
    initialized: Mutex<Option<Value>>,
    openclaude_startup: Option<watch::Receiver<Option<&'static str>>>,
    #[cfg(windows)]
    openclaude_prompt: Mutex<Option<openclaude_prompt::Prompt>>,
    acp_options: Mutex<Value>,
    effective_profile: Option<Profile>,
    effective_mcp: OnceLock<Vec<Value>>,
    secrets: Vec<String>,
    a2a_endpoint: Option<crate::a2a::Endpoint>,
    bridge: OnceLock<crate::browser_tools::Lease>,
    warm_identity: Option<String>,
    pid: Option<u32>,
}
impl Connection {
    async fn openclaude_startup_error(&self) -> Option<&'static str> {
        let mut diagnostics = self.openclaude_startup.clone()?;
        // stderr and process exit can be observed in either order. A child
        // holding the pipe open must not delay a diagnostic we already read.
        let hint = timeout(Duration::from_millis(250), diagnostics.wait_for(Option::is_some))
            .await.ok()?.ok()?;
        *hint
    }
    pub(crate) fn alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && !*self.stop.borrow()
    }
    pub(crate) fn close(&self) {
        self.alive.store(false, Ordering::Release);
        let _ = self.stop.send(true);
    }
    pub(crate) async fn wait_closed(&self) -> Result<(), String> {
        let mut exited = self.exited.subscribe();
        timeout(Duration::from_secs(10), exited.wait_for(|value| *value))
            .await.map_err(|_| "旧的 Agent 进程仍在退出，请稍后重试")?
            .map_err(|_| "无法确认旧 Agent 进程已退出")?;
        Ok(())
    }
    fn active(&self) -> Option<Arc<Process>> {
        self.current.lock().unwrap().upgrade()
    }
}
pub struct Process {
    history_capture: std::sync::Mutex<Option<history::Capture>>,
    title_stream: std::sync::Mutex<crate::session_title::Stream>,
    adapter: &'static dyn providers::ProviderAdapter,
    progress: std::sync::Mutex<health::Progress>,
    pub(crate) input_guard: std::sync::OnceLock<Arc<dyn context::InputGuard>>,
    pub(crate) dispatch_guard: std::sync::OnceLock<Arc<dyn context::DispatchGuard>>,
    native_context: Option<Arc<dyn context::NativeContext>>,
    journal: Option<crate::execution_trace::Journal>,
    pending: Mutex<Pending>,
    next: Arc<AtomicU64>,
    connection: Arc<Connection>,
    reused_thread: Option<String>,
    connection_reused: bool,
    successful: AtomicBool,
    outcome_claimed: AtomicBool,
    pub cancel: watch::Sender<bool>,
    _cancel_guard: watch::Receiver<bool>,
    pub request: RunRequest,
    pub permission_mode: Mutex<PermissionMode>,
    sink: EventSink,
    secrets: Vec<String>,
    model_header_secrets: Vec<String>,
    finishing: AtomicBool,
    finalizer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    driver_started: AtomicBool,
    acp_prompt_started: AtomicBool,
    acp_output_received: AtomicBool,
    acp_cancel_sent: AtomicBool,
    acp_prompt_warning: std::sync::Mutex<Option<String>>,
    driver_done: watch::Sender<bool>,
    lease_returned: watch::Sender<bool>,
    previous: Mutex<std::collections::HashSet<String>>,
    event_ids: Mutex<std::collections::HashSet<String>>,
    codex_message_phases: std::sync::Mutex<HashMap<String, String>>,
    codex_file_previews: std::sync::Mutex<providers::codex_files::Previews>,
    claude_streams: Mutex<HashMap<String, providers::ClaudeStream>>,
    pub done: watch::Sender<bool>,
    pub approvals: Mutex<HashMap<String, Value>>,
    host_approvals: Mutex<HashMap<String, oneshot::Sender<HostApprovalResponse>>>,
    #[cfg(target_os = "macos")]
    screen_capture_approval: Mutex<()>,
    screen_capture_allowed: AtomicBool,
    pub thread: Mutex<String>,
    pub turn: Mutex<String>,
}
struct HostApprovalResponse {
    allow: bool,
    answer: Option<String>,
}

pub(crate) async fn update_permissions(processes: Vec<Arc<Process>>, mode: PermissionMode) -> Result<(), String> {
    let mut failure = None;
    for process in processes {
        if let Err(error) = process.set_permission(mode).await { failure.get_or_insert(error); }
    }
    failure.map_or(Ok(()), Err)
}

impl Process {
    pub(crate) fn a2a_endpoint(&self) -> Result<&crate::a2a::Endpoint, String> {
        self.connection
            .a2a_endpoint
            .as_ref()
            .ok_or_else(|| "A2A 连接配置已移除".into())
    }
    /// Task deletion requires an exited executor, not merely a cancel signal.
    pub(crate) async fn stop_and_wait(&self) -> Result<(), String> {
        // A successful completed turn may have returned its connection to the
        // pool. Its work is terminal; do not close another turn's reused CLI.
        if *self.done.borrow() && self.successful.load(Ordering::Acquire) {
            return Ok(());
        }
        timeout(Duration::from_secs(12), self.stop_probe())
            .await
            .map_err(|_| "执行器尚未确认退出，任务记录已保留".to_string())?;
        Ok(())
    }
    pub(crate) async fn checkpoint_ready(&self) -> bool {
        !*self.done.borrow()
            && !*self.cancel.borrow()
            && self.approvals.lock().await.is_empty()
            && self.host_approvals.lock().await.is_empty()
            && !self.turn.lock().await.is_empty()
            && self.adapter.capabilities().live_steering
    }
    pub(crate) fn checkpoint_due(&self) -> bool {
        self.progress
            .lock()
            .unwrap()
            .checkpoint_due(std::time::Instant::now())
    }
    pub(crate) fn checkpoint_safe(&self) -> bool {
        self.progress.lock().unwrap().checkpoint_safe()
    }
    async fn stop_probe(&self) {
        let mut exited = self.connection.exited.subscribe();
        let _ = self.cancel.send(true);
        self.cancel_acp_prompt().await;
        self.connection.close();
        let _ = exited.wait_for(|exited| *exited).await;
    }
    async fn cancel_acp_prompt(&self) {
        if self.request.agent.protocol != "acp"
            || !self.acp_prompt_started.load(Ordering::Acquire)
            || *self.driver_done.borrow()
        {
            return;
        }
        if !self.acp_cancel_sent.swap(true, Ordering::AcqRel) {
            let session = self.thread.lock().await.clone();
            // The ACP process can be a viewer of a shared desktop daemon.
            // Killing that viewer does not cancel work owned by the daemon.
            let _ = timeout(
                Duration::from_secs(1),
                self.write(json!({
                    "jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}
                })),
            )
            .await;
        }
        let mut driver = self.driver_done.subscribe();
        let _ = timeout(Duration::from_secs(3), driver.wait_for(|done| *done)).await;
    }
    async fn authorize_dispatch(&self) -> Result<(), String> {
        if *self.done.borrow() || *self.cancel.borrow() {
            return Err("任务已停止，未发送任务内容".into());
        }
        if let Some(guard) = self.dispatch_guard.get() {
            guard.authorize(self.request.clone()).await?;
        }
        if *self.done.borrow() || *self.cancel.borrow() {
            return Err("任务已停止，未发送任务内容".into());
        }
        Ok(())
    }
    async fn bind_native_thread(&self, thread: &str) -> Result<(), String> {
        if let Some(fence) = self.native_context.clone() {
            let id = thread.to_string();
            tokio::task::spawn_blocking(move || fence.bind(&id))
                .await
                .map_err(|_| "原生上下文登记任务中断")??;
        }
        *self.thread.lock().await = thread.to_string();
        Ok(())
    }
    /// EOF is not a protocol outcome. A final response can already be in a
    /// caller's oneshot while its continuation is waiting for an executor slot.
    async fn settle_protocol_completion(&self, startup_error: Option<&str>) {
        for (id, sender) in self.pending.lock().await.drain() {
            let hint = startup_error.filter(|_| id == 0);
            let _ = sender.send(Err(hint.unwrap_or("Agent 进程已结束").into()));
        }
        if self.driver_started.load(Ordering::Acquire) {
            let mut settled = self.driver_done.subscribe();
            let _ = timeout(Duration::from_secs(2), settled.wait_for(|done| *done)).await;
        }
        let finalizer = self.finalizer.lock().await.take();
        if let Some(mut task) = finalizer {
            if timeout(Duration::from_secs(2), &mut task).await.is_err() {
                task.abort();
            }
        }
    }
    pub fn emit(&self, kind: &str, data: Value) {
        if kind != "done" && *self.done.borrow() {
            return;
        }
        self.progress
            .lock()
            .unwrap()
            .observe(kind, &data, std::time::Instant::now());
        let mut data = data;
        if kind == "approval" { data["schedulerSuspended"] = json!(self.checkpoint_safe()); }
        if kind == "text" {
            let title = self.title_stream.lock().unwrap().filter(&mut data);
            if let Some(title) = title { self.emit("session_title", json!({"title":title})); }
            if data["text"] == "" { return; }
        }
        let output = if self.connection.a2a_endpoint.is_some() {
            // The A2A adapter redacts response text before splitting it into
            // deltas. Routing header values may overlap with event metadata.
            match kind {
                "session_title" => Some(&mut data),
                "done" => data.get_mut("error"),
                _ => None,
            }
        } else {
            Some(&mut data)
        };
        if let Some(output) = output {
            for secret in &self.secrets {
                redact(output, secret);
            }
        }
        let model_output = match kind {
            "log" => data.get_mut("text"),
            "done" => data.get_mut("error"),
            "error" | "notice" => Some(&mut data),
            _ => None,
        };
        if let Some(output) = model_output {
            for secret in &self.model_header_secrets {
                redact(output, secret);
            }
        }
        if kind == "log" {
            if let Some(text) = data["text"].as_str() {
                data["text"] = json!(text.chars().take(4000).collect::<String>());
            }
        }
        let event = AgentEvent {
            run_id: self.request.run_id.clone(),
            session_id: self.request.session_id.clone(),
            kind: kind.into(),
            data,
        };
        if let Some(journal) = &self.journal {
            journal.record(kind, &event.data);
        }
        (self.sink)(event);
    }
    fn redact_response_text(&self, mut text: String) -> String {
        for secret in &self.secrets {
            text = text.replace(secret, "[redacted]");
        }
        text
    }
    pub fn finish(&self, mut data: Value) {
        // A cancelled RPC may settle before the turn supervisor sees the stop.
        if data["status"] == "error" && *self.cancel.borrow() {
            data["status"] = json!("cancelled");
        }
        if data["status"] == "cancelled" {
            if let Some(fields) = data.as_object_mut() {
                fields.remove("error");
            }
        }
        if self.outcome_claimed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.successful
            .store(data["status"] == "completed", Ordering::Release);
        if self.done.send_if_modified(|done| {
            if *done {
                false
            } else {
                *done = true;
                true
            }
        }) {
            self.emit("done", data);
        }
    }
    pub async fn write(&self, mut value: Value) -> Result<(), String> {
        self.adapter.wire_message(&mut value);
        let mut writer = self.connection.writer.as_ref().ok_or("此 Agent 没有本地输入流")?.lock().await;
        let w = writer.as_mut().ok_or("Agent 连接已关闭")?;
        // These are valid JSON string characters, but some CLI line readers
        // split on Unicode line/paragraph separators as well as ASCII LF.
        // Escape only on the wire; the provider receives identical text.
        let mut line = value.to_string();
        if line.contains('\u{2028}') || line.contains('\u{2029}') {
            line = line
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029");
        }
        line.push('\n');
        w.write_all(line.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        w.flush().await.map_err(|e| e.to_string())
    }
    pub async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        self.rpc_wait(method, params, Some(40)).await
    }
    async fn rpc_wait(
        &self,
        method: &str,
        params: Value,
        seconds: Option<u64>,
    ) -> Result<Value, String> {
        #[cfg(test)]
        let started = std::time::Instant::now();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, mut rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        if let Err(error) = self
            .write(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await
        {
            self.pending.lock().await.remove(&id);
            return Err(error);
        }
        let mut cancellation = self.cancel.subscribe();
        let receive = async {
            tokio::select! {
                biased;
                result = &mut rx => result.map_err(|_| "Agent 连接已关闭".to_string())?,
                _ = async { let _ = cancellation.wait_for(|cancelled| *cancelled).await; } => {
                    if self.request.agent.protocol == "acp" && method == "session/prompt" {
                        // Keep the prompt response routable while the supervisor
                        // sends session/cancel and waits for the owner to settle.
                        let _ = timeout(Duration::from_secs(4), &mut rx).await;
                    }
                    Err("任务已停止，协议请求已取消".to_string())
                },
            }
        };
        let result = if let Some(s) = seconds {
            timeout(Duration::from_secs(s), receive)
                .await
                .unwrap_or_else(|_| Err(self.rpc_timeout_error(method)))
        } else {
            receive.await
        };
        self.pending.lock().await.remove(&id);
        #[cfg(test)]
        eprintln!("AGENT_RPC {method} {}ms", started.elapsed().as_millis());
        result
    }
    fn rpc_timeout_error(&self, method: &str) -> String {
        if method == "initialize" {
            format!("{} 启动后未响应，任务尚未开始执行。请在执行任务的电脑上打开「设置 → Agents」，重新检测或重新安装 CLI 后重试。", self.request.agent.name)
        } else {
            format!("Agent 协议请求超时：{method}")
        }
    }
    pub async fn reply(&self, id: Value, result: Value) -> Result<(), String> {
        self.write(json!({"jsonrpc":"2.0","id":id,"result":result}))
            .await
    }
    pub async fn set_permission(&self, mode: PermissionMode) -> Result<(), String> {
        let mut permission = self.permission_mode.lock().await;
        *permission = mode;
        if mode == PermissionMode::Full {
            let pending: Vec<_> = self
                .approvals
                .lock()
                .await
                .iter()
                .filter(|(_, record)| {
                    !matches!(
                        record["method"].as_str(),
                        Some("item/tool/requestUserInput" | "interaction/requestUserInput" | "lumo/confirmation")
                    ) && record["request"]["tool_name"] != "AskUserQuestion"
                })
                .map(|(id, _)| id.clone())
                .collect();
            let mut failure = None;
            for id in pending {
                if let Err(error) = self.resolve_approval(&id, true, None, false, true).await {
                    failure.get_or_insert(error);
                }
            }
            if let Some(error) = failure { return Err(error); }
        }
        Ok(())
    }

    pub(crate) async fn register_protocol_approval(&self, id: String, record: Value, presentation: Value) {
        // Register and publish under the same lock as a permission change. An
        // approval cannot appear after the switch has already resolved it.
        let permission = self.permission_mode.lock().await;
        if *self.done.borrow() || *self.cancel.borrow() { return; }
        self.approvals.lock().await.insert(id.clone(), record);
        if *permission == PermissionMode::Full && presentation["question"] != true {
            let _ = self.resolve_approval(&id, true, None, false, true).await;
        } else {
            self.emit("approval", presentation);
        }
    }
    #[cfg(target_os = "macos")]
    pub async fn authorize_screen_capture(&self) -> Result<(), String> {
        let _request = self.screen_capture_approval.lock().await;
        if *self.done.borrow() || *self.cancel.borrow() {
            return Err("任务已停止".into());
        }
        if self.screen_capture_allowed.load(Ordering::Acquire) {
            return Ok(());
        }
        self.authorize_host_operation("读取当前电脑屏幕", json!({"tool":"computer_screenshot"})).await
    }
    pub async fn authorize_host_operation(&self, title: &str, input: Value) -> Result<(), String> {
        if *self.done.borrow() || *self.cancel.borrow() {
            return Err("任务已停止".into());
        }
        self.request_host_approval(title, input, false).await.map(|_| ())
    }
    pub async fn authorize_host_confirmation(&self, title: &str, input: Value) -> Result<(), String> {
        self.request_host_confirmation(title, input).await.map(|_| ())
    }
    pub(crate) async fn request_host_confirmation(&self, title: &str, input: Value) -> Result<Option<String>, String> {
        self.request_host_approval(title, input, true).await
    }
    async fn request_host_approval(&self, title: &str, input: Value, explicit: bool) -> Result<Option<String>, String> {
        if *self.done.borrow() || *self.cancel.borrow() {return Err("任务已停止".into());}
        let id = format!("host-{}", uuid::Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        {
            let permission = self.permission_mode.lock().await;
            if *self.done.borrow() || *self.cancel.borrow() { return Err("任务已停止".into()); }
            if !explicit && *permission == PermissionMode::Full { return Ok(None); }
            self.host_approvals.lock().await.insert(id.clone(), tx);
            self.approvals
                .lock()
                .await
                .insert(id.clone(), json!({"method":if explicit { "lumo/confirmation" } else { "lumo/terminal" },"params":input}));
            self.emit("approval", json!({"id":id,"title":title,"input":input,"question":false}));
        }
        let mut cancel = self.cancel.subscribe();
        let mut done = self.done.subscribe();
        let response = tokio::select! {result=rx=>result.ok(), _=cancel.wait_for(|v|*v)=>None, _=done.wait_for(|v|*v)=>None};
        {
            let mut waiting = self.host_approvals.lock().await;
            let mut approvals = self.approvals.lock().await;
            waiting.remove(&id);
            approvals.remove(&id);
        }
        response.filter(|response| response.allow && !*self.done.borrow() && !*self.cancel.borrow())
            .map(|response| response.answer).ok_or_else(|| "工具操作未获授权或任务已结束".into())
    }
    pub async fn approve(
        &self,
        id: &str,
        allow: bool,
        answer: Option<String>,
    ) -> Result<(), String> {
        self.approve_with_screen_capture_scope(id, allow, answer, false).await
    }
    pub async fn approve_with_screen_capture_scope(
        &self,
        id: &str,
        allow: bool,
        answer: Option<String>,
        allow_screen_capture_for_run: bool,
    ) -> Result<(), String> {
        self.resolve_approval(id, allow, answer, allow_screen_capture_for_run, false).await
    }
    async fn resolve_approval(
        &self,
        id: &str,
        allow: bool,
        answer: Option<String>,
        allow_screen_capture_for_run: bool,
        already_resolved_ok: bool,
    ) -> Result<(), String> {
        // Atomically claim the record and its host response channel. A manual
        // answer racing an automatic sweep is allowed to win exactly once.
        let (host_sender, record) = {
            let mut waiting = self.host_approvals.lock().await;
            let mut approvals = self.approvals.lock().await;
            if allow && allow_screen_capture_for_run {
                let capture = approvals.get(id).is_some_and(|record|
                    record["method"] == "lumo/terminal" && record["params"]["tool"] == "computer_screenshot");
                if !capture || !waiting.contains_key(id) || *self.done.borrow() || *self.cancel.borrow() {
                    return Err("此操作无法授权本次任务继续截图".into());
                }
                self.screen_capture_allowed.store(true, Ordering::Release);
            }
            (waiting.remove(id), approvals.remove(id))
        };
        if let Some(sender) = host_sender {
            let _ = sender.send(HostApprovalResponse { allow, answer });
            self.emit("approval_resolved", json!({"id":id}));
            self.emit("status", json!({"status":"thinking"}));
            return Ok(());
        }
        let Some(record) = record else {
            return if already_resolved_ok { Ok(()) } else { Err("授权请求已失效".into()) };
        };
        let response = self.adapter.approval_response(&record, allow, answer)?;
        self.write(response).await?;
        self.emit("approval_resolved", json!({"id":id}));
        self.emit("status", json!({"status":"thinking"}));
        Ok(())
    }
    async fn incoming(self: &Arc<Self>, v: Value) {
        if let Some(id) = v["id"].as_u64() {
            if v.get("method").is_none() {
                if let Some(tx) = self.pending.lock().await.remove(&id) {
                    let _ = tx.send(if v.get("error").is_some() {
                        Err(v["error"].to_string())
                    } else {
                        Ok(v["result"].clone())
                    });
                }
                return;
            }
        }
        if *self.done.borrow() {
            return;
        }
        if history::capture(self, &v).await {
            return;
        }
        self.adapter.incoming(self.clone(), v).await;
    }
    async fn initialize_codex(&self) -> Result<Value, String> {
        let mut initialized = self.connection.initialized.lock().await;
        if let Some(value) = initialized.as_ref() {
            return Ok(value.clone());
        }
        let value=self.rpc("initialize",json!({"clientInfo":{"name":"lumo","version":"0.1.0"},"capabilities":{"experimentalApi":true}})).await?;
        self.write(json!({"method":"initialized","params":{}}))
            .await?;
        *initialized = Some(value.clone());
        Ok(value)
    }
    async fn initialize_acp(&self) -> Result<Value, String> {
        let mut initialized = self.connection.initialized.lock().await;
        if let Some(value) = initialized.as_ref() { return Ok(value.clone()); }
        let mut capabilities = json!({"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false});
        if crate::cursor_models::is_cursor(&self.request.agent)
            && self.request.session_id != "model-discovery"
        {
            capabilities["_meta"] = json!({"parameterizedModelPicker":true});
        }
        let value = self.rpc("initialize", json!({"protocolVersion":1,"clientInfo":{"name":"lumo","version":"0.1.0"},"clientCapabilities":capabilities})).await?;
        if value["protocolVersion"] != 1 { return Err("ACP 版本不兼容".into()); }
        *initialized = Some(value.clone());
        Ok(value)
    }
    async fn initialize_claude(&self) -> Result<Value, String> {
        let mut initialized = self.connection.initialized.lock().await;
        if let Some(value) = initialized.as_ref() {
            return Ok(value.clone());
        }
        #[cfg(windows)]
        {
            let prompt = self.connection.openclaude_prompt.lock().await.take();
            if let Some(prompt) = prompt {
                let mut exited = self.connection.exited.subscribe();
                let sent = tokio::select! {
                    _ = exited.wait_for(|done| *done) => Err(openclaude_prompt::UNSUPPORTED),
                    result = openclaude_prompt::send(prompt, &self.request.instructions, Duration::from_secs(20)) => result,
                };
                if let Err(reason) = sent {
                    self.connection.close();
                    return Err(self.connection.openclaude_startup_error().await
                        .unwrap_or(reason).into());
                }
            }
        }
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            if self.connection.openclaude_startup.is_some() && !self.connection.alive() {
                drop(pending);
                return Err(self.connection.openclaude_startup_error().await
                    .unwrap_or("Agent 进程已结束").into());
            }
            pending.insert(0, tx);
        }
        if let Err(error) = self.write(json!({"type":"control_request","request_id":"lumo-init","request":{"subtype":"initialize","hooks":{}}})).await {
            return Err(self.connection.openclaude_startup_error().await.map(String::from).unwrap_or(error));
        }
        let value = timeout(Duration::from_secs(40), rx)
            .await
            .map_err(|_| "Claude 初始化超时")?
            .map_err(|_| "Claude 已断开")??;
        *initialized = Some(value.clone());
        Ok(value)
    }
}
pub async fn discover_models(
    agent: Agent,
    cwd: String,
    path: String,
    state_root: Option<String>,
    reasoning_model: Option<String>,
) -> Result<Vec<Value>, String> {
    if let Some(catalog) =
        crate::desktop_agents::cline::catalog(&agent, Some(std::path::Path::new(&cwd)))?
    {
        return cline::discover(agent, cwd, path, state_root, reasoning_model, catalog).await;
    }
    discover_models_single(agent, cwd, path, state_root, reasoning_model).await
}
async fn discover_models_single(
    mut agent: Agent,
    cwd: String,
    path: String,
    state_root: Option<String>,
    reasoning_model: Option<String>,
) -> Result<Vec<Value>, String> {
    crate::agent_storage::validate_instance(&agent)?;
    let cursor = crate::cursor_models::is_cursor(&agent);
    if cursor {
        agent.env.insert("NO_OPEN_BROWSER".into(), "1".into());
    }
    let cursor_error = if cursor {
        match crate::cursor_models::discover(&agent, &cwd, &path).await {
            Ok(models) => return Ok(models),
            Err(error) => Some(error),
        }
    } else {
        None
    };
    let reasoning_model = if cursor { None } else { reasoning_model };
    let mut req: RunRequest = serde_json::from_value(json!({"runId":uuid::Uuid::new_v4().to_string(),"sessionId":"model-discovery","agent":agent,"cwd":cwd,"prompt":"","profile":null,"resumeId":null,"nativeModel":reasoning_model})).map_err(|e| e.to_string())?;
    req.state_root = state_root;
    let p = launch_with_sink(req, None, path.clone(), Arc::new(|_| {}))
        .await
        .map_err(|error| cursor_error.clone().unwrap_or(error))?;
    let result: Result<Vec<Value>, String> = timeout(Duration::from_secs(15), async {
        let models=p.adapter.models(p.clone()).await?;
        let mut seen = std::collections::HashSet::new();
        Ok(models.iter().filter_map(|m| {
            let id = m["model"].as_str().or(m["modelId"].as_str()).or(m["value"].as_str()).or(m["id"].as_str()).or(m.as_str())?;
            if !seen.insert(id.to_string()) { return None; }
            Some(json!({"id":id,"name":m["displayName"].as_str().or(m["name"].as_str()).or(m["label"].as_str()).unwrap_or(id),"description":m["description"].as_str().unwrap_or(""),"isDefault":m["isDefault"].as_bool().unwrap_or(false),"defaultSource":m["defaultSource"],"supportedReasoningEfforts":m["supportedReasoningEfforts"].as_array().cloned().unwrap_or_default(),"defaultReasoningEffort":m["defaultReasoningEffort"]}))
        }).collect())
    }).await.unwrap_or_else(|_|Err("模型列表读取超时，可继续使用 CLI 默认模型或手动刷新".into()));
    p.stop_probe().await;
    let mut items = match (result, cursor_error) {
        (Ok(items), _) if !items.is_empty() => Ok(items),
        (_, Some(error)) => Err(error),
        (result, None) => result,
    }?;
    if agent.protocol == "acp" && agent.id == "opencode" {
        providers::opencode_models::enrich(&mut items, &agent, &cwd, &path).await;
    }
    Ok(items)
}
/// Read account limits without creating a thread or consuming a model turn.
pub async fn read_quota(
    agent: Agent,
    cwd: String,
    path: String,
    state_root: Option<String>,
) -> Result<Value, String> {
    crate::agent_storage::validate_instance(&agent)?;
    if !providers::adapter(&agent.protocol)?
        .capabilities()
        .account_limits
    {
        return Err(
            "此 CLI 暂未提供可读取的账号剩余额度；可查看任务返回的用量，或到供应商账号页面查询。"
                .into(),
        );
    }
    let mut req:RunRequest=serde_json::from_value(json!({"runId":uuid::Uuid::new_v4().to_string(),"sessionId":"usage-discovery","agent":agent,"cwd":cwd,"prompt":"","action":"accountQuota"})).map_err(|e|e.to_string())?;
    req.state_root = state_root;
    let p = launch_with_sink(req, None, path, Arc::new(|_| {})).await?;
    let result = timeout(Duration::from_secs(25), p.adapter.read_quota(p.clone()))
        .await
        .unwrap_or_else(|_| Err("订阅额度查询超时，请稍后重试。".into()));
    p.stop_probe().await;
    result
}
#[derive(Default)]
pub(crate) struct LaunchServices {
    pub(crate) app: Option<crate::worker_host::Host>,
    pub(crate) diagnostics: Option<crate::diagnostics::Diagnostics>,
}

#[cfg(feature = "desktop")]
pub async fn launch(
    app: AppHandle,
    req: RunRequest,
    key: Option<String>,
    path: String,
    store: crate::host_store::HostStore,
    native_context: Option<Arc<dyn context::NativeContext>>,
    mode: LaunchMode,
) -> Result<Arc<Process>, String> {
    let publish = crate::host_events::app_publication(app.clone(), store.clone());
    let services = LaunchServices {
        diagnostics: app.try_state::<crate::diagnostics::Diagnostics>()
            .map(|diagnostics| diagnostics.inner().clone()),
        app: Some(app.clone()),
    };
    launch_durable(req, key, path, store, native_context, mode, services, publish, move |event| {
        let _ = app.emit("host-stream-failure", event);
    }).await
}

pub(crate) async fn launch_durable(
    req: RunRequest,
    key: Option<String>,
    path: String,
    store: crate::host_store::HostStore,
    native_context: Option<Arc<dyn context::NativeContext>>,
    mode: LaunchMode,
    services: LaunchServices,
    publish: crate::host_events::Publish,
    on_failure: impl Fn(AgentEvent) + Send + 'static,
) -> Result<Arc<Process>, String> {
    let (publisher, mut failed) = crate::host_events::start(store.clone(), publish.clone());
    let drain = publisher.drain_handle();
    let diagnostics = services.diagnostics.clone();
    let process = launch_context_mode(
        req, key, path, Arc::new(move |event| { publisher.submit(event); }),
        services, true, native_context, mode,
    ).await?;
    let running = process.clone();
    tokio::spawn(async move {
        if *failed.borrow() == 0 {
            let _ = failed.changed().await;
        }
        let failure = *failed.borrow();
        let (operation, reason) = match failure {
            3 => ("host_event_queue_full", "执行输出积压超过本机处理队列容量，任务已停止；已保存的历史仍保留，可从当前位置恢复。"),
            4 => ("host_event_oversize", "Agent 返回的单条执行事件超过 8 MiB，任务已停止；请减少单次工具输出后恢复。"),
            5 => ("host_event_database_busy", "本机执行数据库持续被占用，任务已停止；已保存的历史仍保留，等待其他写入完成后可恢复。"),
            6 => ("host_event_disk_full", "本机磁盘空间不足，无法保存执行记录；任务已停止，请释放磁盘空间后恢复。"),
            7 => ("host_event_permission", "本机执行记录目录不可写，任务已停止；请恢复 Lumo 数据目录的写入权限后恢复。"),
            1 => ("host_event_store_failed", "本机执行记录写入失败，任务已停止；请检查磁盘空间、目录写入权限及数据库状态后恢复。"),
            _ => return,
        };
        let _ = running.cancel.send(true);
        if let Some(diagnostics) = diagnostics {
            diagnostics.outcome(operation, std::time::Instant::now(), false);
        }
        // Keep the logical slot until the executor has exited and the outbox
        // has drained. The transient notice never advances a client's cursor.
        while running.stop_and_wait().await.is_err() {
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        drain.wait().await;
        let run_id = running.request.run_id.clone();
        let session_id = running.request.session_id.clone();
        on_failure(AgentEvent {
            run_id: run_id.clone(),
            session_id: session_id.clone(),
            kind: "health".into(),
            data: json!({"state":"stopped_pending_record","detail":reason}),
        });
        let event = AgentEvent {
            run_id,
            session_id,
            kind: "done".into(),
            data: json!({"status":"error","error":reason}),
        };
        let records = crate::host_events::persist_terminal(store, event.clone()).await;
        let _ = tokio::task::spawn_blocking(move || {
            for record in records {
                publish(&event, record.sequence);
            }
        }).await;
    });
    Ok(process)
}

pub(crate) async fn launch_with_sink(
    req: RunRequest,
    key: Option<String>,
    path: String,
    sink: EventSink,
) -> Result<Arc<Process>, String> {
    launch_context(req, key, path, sink, false, None).await
}
pub(crate) async fn text_draft(
    request: RunRequest,
    path: String,
    cancel: Option<watch::Receiver<bool>>,
    key: Option<String>,
) -> Result<String, String> {
    text_draft_with_progress(request, path, cancel, key, None, false).await
}

pub(crate) async fn text_draft_with_budget(
    request: RunRequest,
    path: String,
    key: Option<String>,
    budget: Duration,
) -> Result<String, String> {
    draft_with_deadline(request, path, None, key, None, false, budget).await
}

pub(crate) async fn text_draft_with_progress(
    request: RunRequest,
    path: String,
    cancel: Option<watch::Receiver<bool>>,
    key: Option<String>,
    progress: Option<EventSink>,
    reuse: bool,
) -> Result<String, String> {
    let deadline = Duration::from_secs(if cancel.is_some() { 120 } else { 48 });
    draft_with_deadline(request, path, cancel, key, progress, reuse, deadline).await
}

async fn draft_with_deadline(
    request: RunRequest,
    path: String,
    cancel: Option<watch::Receiver<bool>>,
    key: Option<String>,
    progress: Option<EventSink>,
    reuse: bool,
    deadline: Duration,
) -> Result<String, String> {
    let limit = if cancel.is_some() { 512 * 1024 } else { 10_000 };
    let text = Arc::new(std::sync::Mutex::new(Vec::<(Value, String)>::new()));
    let buffer = text.clone();
    let (finished, mut result) = watch::channel(None);
    let sink = Arc::new(move |event: AgentEvent| {
      if let Some(progress) = &progress { progress(event.clone()); }
      match event.kind.as_str() {
        "text" => {
            let Some(chunk) = event.data["text"].as_str() else { return };
            let mut buffer = buffer.lock().unwrap();
            let id = &event.data["id"];
            let delta = event.data["delta"] == true;
            if let Some((_, output)) = buffer.iter_mut().find(|(prior, _)| prior == id) {
                if !delta {
                    *output = chunk.chars().take(limit).collect();
                } else if output.len() < limit {
                    output.extend(chunk.chars().take(limit - output.len()));
                }
            } else if buffer.len() < 16 {
                buffer.push((id.clone(), chunk.chars().take(limit).collect()));
            }
        }
        "done" => { finished.send_replace(Some(event.data)); }
        _ => {}
    }});
    let started = std::time::Instant::now();
    let cancelled = async {
        if let Some(mut cancel) = cancel {
            let _ = cancel.wait_for(|value| *value).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::pin!(cancelled);
    // Cancellation also covers preparation/startup. launch_context has no
    // suspension point between spawning a child and registering its supervisor.
    let process = tokio::select! {
        biased;
        _ = &mut cancelled => return Err("已停止生成".into()),
        process = timeout(deadline, launch_context(request, key, path, sink, reuse, None)) =>
            process.map_err(|_| "Agent 启动超时，请重试")??,
    };
    let outcome = timeout(deadline.saturating_sub(started.elapsed()), async {
        execute(process.clone()).await?;
        let outcome = result.wait_for(Option::is_some).await.map_err(|_| "Agent 已断开")?;
        let outcome = outcome.as_ref().unwrap();
        if outcome["status"] != "completed" {
            return Err(outcome["error"].as_str().unwrap_or("Agent 生成失败").into());
        }
        Ok(text.lock().unwrap().iter().rev().find_map(|(_, text)| {
            let text = text.trim();
            (!text.is_empty()).then(|| text.to_owned())
        }).ok_or("Agent 没有返回生成内容")?)
    });
    let outcome = tokio::select! {
        result = outcome => result.unwrap_or_else(|_| Err("Agent 生成超时，请重试".into())),
        _ = &mut cancelled => Err("已停止生成".into()),
    };
    if outcome.is_ok() && reuse {
        let mut returned = process.lease_returned.subscribe();
        if timeout(Duration::from_secs(2), returned.wait_for(|value| *value)).await.is_err() {
            process.connection.close();
        }
    } else {
        if timeout(Duration::from_secs(2), process.stop_probe()).await.is_err() {
            process.connection.close();
        }
    }
    outcome
}

pub(crate) fn report_skipped_mcp(process: &Process, messages: Vec<String>) {
    if !messages.is_empty() {
        process.emit("notice", json!({"message": messages.join("\n")}));
    }
}
async fn launch_context(
    req: RunRequest,
    key: Option<String>,
    path: String,
    sink: EventSink,
    allow_pool: bool,
    native_context: Option<Arc<dyn context::NativeContext>>,
) -> Result<Arc<Process>, String> {
    launch_context_mode(req, key, path, sink, LaunchServices::default(), allow_pool, native_context, LaunchMode::Turn { skydive_tools: false }).await
}

#[derive(Clone, Copy)]
pub(crate) enum LaunchMode {
    Turn { skydive_tools: bool },
    SkydiveLocal,
    SkydiveDirect,
    Prewarm,
}

async fn launch_context_mode(
    mut req: RunRequest,
    key: Option<String>,
    path: String,
    sink: EventSink,
    services: LaunchServices,
    allow_pool: bool,
    native_context: Option<Arc<dyn context::NativeContext>>,
    mode: LaunchMode,
) -> Result<Arc<Process>, String> {
    let prewarming = matches!(mode, LaunchMode::Prewarm);
    let skydive_tools = matches!(mode, LaunchMode::Turn { skydive_tools: true });
    if !std::path::Path::new(&req.cwd).is_dir() {
        return Err("工作目录不存在".into());
    }
    validate_request(&req)?;
    if req.agent.protocol == "a2a" || matches!(mode, LaunchMode::SkydiveLocal | LaunchMode::SkydiveDirect) {
        let adapter = providers::adapter(&req.agent.protocol)?;
        let (endpoint, secrets) = if req.agent.protocol == "a2a" {
            let (endpoint, secrets) = crate::a2a::Endpoint::for_run(&req.agent, key)?;
            (Some(endpoint), secrets)
        } else {
            (None, key.into_iter().filter(|value| !value.is_empty()).collect())
        };
        let (stop, _) = watch::channel(false);
        let connection = Arc::new(Connection {
            id: uuid::Uuid::new_v4().to_string(),
            agent_id: req.agent.id.clone(),
            session_id: req.session_id.clone(),
            instance_id: None,
            account_generation: 0,
            native_stamp: OnceLock::new(),
            writer: None,
            next: Arc::new(AtomicU64::new(1)),
            current: Default::default(),
            alive: AtomicBool::new(true),
            stop,
            exited: watch::channel(false).0,
            initialized: Mutex::new(None),
            openclaude_startup: None,
            #[cfg(windows)]
            openclaude_prompt: Mutex::new(None),
            acp_options: Mutex::new(Value::Null),
            effective_profile: None,
            effective_mcp: OnceLock::new(),
            secrets,
            a2a_endpoint: endpoint,
            bridge: OnceLock::new(),
            warm_identity: None,
            pid: None,
        });
        let process = make_process(req, sink, connection, None, adapter, native_context);
        supervise_turn(process.clone(), None);
        return Ok(process);
    }
    // Resolve turn-only metadata after history/queue preparation and before
    // computing the CLI identity. Never promote these hints to persistent rules.
    let install = req.resource_installation.take();
    // The shared library lives beside agent-state, which only holds CLI data.
    if let Some(global) = req.state_root.as_deref().and_then(|root| std::path::Path::new(root).parent()) {
        // A resumed CLI thread or installer skill can retain an old private
        // destination. Supply the concrete shared paths on installation turns.
        if install.unwrap_or_else(|| crate::resource_policy::installation_request(&req.prompt)) {
            let policy = crate::resource_policy::installation_context(&req.cwd, global);
            req.prompt = format!("{}\n\n{}", req.prompt, policy);
        }
    }
    if req.request_title.take() == Some(true) && req.action.is_none() {
        let title = serde_json::from_str::<String>(include_str!("../resources/session-title.json"))
            .expect("embedded title instructions");
        req.prompt.push_str("\n\n");
        req.prompt.push_str(&title);
    }
    if !prewarming && req.state_root.is_some() && !req.session_id.is_empty() {
        let state_file = req.state_root.as_deref().and_then(|root| std::path::Path::new(root).parent()).map(|root|root.join("workspace.json"));
        let project_home = state_file.as_ref().filter(|file|file.is_file())
            .map(|file| crate::data_paths::project_home_for_session(file, &req.session_id)).transpose()?.flatten();
        let output = crate::data_paths::run_artifacts(
            project_home.as_deref().unwrap_or_else(||std::path::Path::new(&req.cwd)),
            &req.session_id,
            &req.run_id,
        )?;
        let scratch = crate::data_paths::scratch(&req.session_id)?;
        if project_home.is_some() {
            // A stable per-session output grant keeps native continuation valid.
            for path in [output.parent().ok_or("成果目录不可用")?, scratch.path()] {
                let path = path.to_string_lossy().into_owned();
                if path != req.cwd && !req.additional_directories.contains(&path) { req.additional_directories.push(path); }
            }
            if req.additional_directories.len() > 12 { return Err("项目目录与成果目录超过执行器的目录数量限制".into()); }
        }
        if !req.instructions.contains("[Lumo 文件归属]") {
            // The output directory changes each run; keep it in this turn's input
            // so a completed connection can retain stable system instructions.
            req.prompt = format!(
                "{}\n\n{}",
                req.prompt,
                crate::data_paths::instructions(&output, scratch.path())
            );
        }
    }
    if req.agent.instance_id.is_some() && req.state_root.is_none() {
        return Err("账号实例缺少宿主配置目录".into());
    }
    let adapter = providers::adapter(&req.agent.protocol)?;
    let skipped_mcp = crate::mcp::filter_launch(
        &mut req.mcp_servers,
        &req.agent.protocol,
        &req.cwd,
        req.agent.env.get("PATH").map(String::as_str).unwrap_or(&path),
    );
    let prepared = req
        .state_root
        .as_ref()
        .map(|root| crate::agent_storage::prepare_agent(std::path::Path::new(root), &req.agent))
        .transpose()?
        .flatten();
    let fresh = req.action.as_deref() == Some("textDraft");
    // Claude stream-json retains one conversation per process.
    let can_pool = allow_pool && adapter.reusable()
        && (!fresh || matches!(req.agent.protocol.as_str(), "codex" | "acp"));
    #[cfg(not(feature = "desktop"))]
    let warming = false;
    #[cfg(feature = "desktop")]
    let warming = req.agent.protocol == "codex" && req.action.is_none() && req.resume_id.is_none()
        && (prewarming || skydive_warm::pending(&req.session_id));
    let configuration = if warming || can_pool {
        Some(crate::agent_storage::connection_stamp(
            &req.agent,
            &prepared,
            std::path::Path::new(&req.cwd),
        )?)
    } else {
        None
    };
    #[cfg(not(feature = "desktop"))]
    let warm_identity = None;
    #[cfg(feature = "desktop")]
    let warm_identity = if warming {
        Some(skydive_warm::identity(&req, &path, key.as_deref(), configuration.as_deref().unwrap_or_default()))
    } else {
        None
    };
    let pool_key = if can_pool {
        let native_stamp = native_context.as_ref().map(|fence| fence.stamp());
        if let Some(stamp) = &native_stamp {
            crate::provider_connections::invalidate_worktree(stamp);
        }
        let stamp = crate::host_store::fingerprint(&json!([configuration, native_stamp]));
        Some((
            crate::provider_connections::identity(&req, &path, key.as_deref(), &stamp),
            crate::provider_connections::slot(&req),
        ))
    } else {
        None
    };
    if let Some((identity, slot)) = &pool_key {
        if let Some((connection, thread)) =
            crate::provider_connections::take(identity, slot, req.resume_id.as_deref(), &req.session_id, fresh)
        {
            req.profile = connection.effective_profile.clone();
            req.mcp_servers = connection.effective_mcp.get().cloned().unwrap_or_default();
            if let Some(bridge) = connection.bridge.get() {
                bridge.bind(Some(req.run_id.clone())).await;
            }
            let process =
                make_process(req, sink, connection, Some(thread), adapter, native_context);
            report_skipped_mcp(&process, skipped_mcp);
            supervise_turn(process.clone(), pool_key);
            return Ok(process);
        }
    }
    // A retiring idle Codex still owns its thread writer until the OS reaps it.
    crate::provider_connections::wait_retired(req.resume_id.as_deref(), &req.session_id).await?;
    let bridge = if let Some(app) = services.app.as_ref().filter(|_| !prewarming) {
        Some(crate::browser_tools::attach(app.clone(), req.run_id.clone(), &req.session_id, &mut req.mcp_servers)?)
    } else {
        None
    };
    if !matches!(req.action.as_deref(), Some("textDraft" | "accountQuota")) {
        crate::tool_catalog::inject(&mut req.mcp_servers, skydive_tools)?;
    }
    #[cfg(feature = "desktop")]
    if !prewarming {
        if let Some(connection) = skydive_warm::take(&req.session_id, warm_identity.as_deref()).await {
            if let Some(bridge) = bridge {
                let _ = connection.bridge.set(bridge);
            }
            if let Some(fence) = &native_context {
                let _ = connection.native_stamp.set(fence.stamp());
            }
            let _ = connection.effective_mcp.set(req.mcp_servers.clone());
            req.profile = connection.effective_profile.clone();
            let process = make_process(req, sink, connection, Some(String::new()), adapter, native_context);
            process.emit("prewarmed", json!({}));
            report_skipped_mcp(&process, skipped_mcp);
            supervise_turn(process.clone(), pool_key);
            return Ok(process);
        }
    }
    let disable_thinking = req.profile.as_ref().is_some_and(|profile| {
        crate::model_gateway::disables_deepseek_thinking(profile, req.reasoning_effort.as_deref())
    });
    let deepseek = req.profile.as_ref().is_some_and(crate::model_gateway::is_official_deepseek);
    let gateway = if let Some(profile) = &req.profile {
        Some(
            crate::model_gateway::Gateway::start_for_effort(
                profile,
                key.as_deref().unwrap_or(""),
                services.diagnostics,
                req.reasoning_effort.as_deref(),
            )
            .await?,
        )
    } else {
        None
    };
    let process_key = if let Some(gateway) = &gateway {
        if let Some(profile) = &mut req.profile {
            profile.base_url = gateway.base_url.clone();
        }
        Some(gateway.token.clone())
    } else {
        key.clone()
    };
    let mut cmd = Command::new(&req.agent.command);
    let native_bridge = crate::desktop_agents::is_bridge(&req.agent);
    crate::cli_process::hide_console(&mut cmd);
    adapter.configure_prefix(&mut cmd, &req)?;
    cmd.args(&req.agent.args)
        .current_dir(&req.cwd)
        .env("PATH", &path)
        .envs(&req.agent.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let scratch = if req.state_root.is_some() && !req.session_id.is_empty() {
        let scratch = crate::data_paths::scratch(&req.session_id)?;
        cmd.env("TMPDIR", scratch.path())
            .env("TMP", scratch.path())
            .env("TEMP", scratch.path());
        Some(scratch)
    } else {
        None
    };
    if req.state_root.is_some() {
        crate::agent_storage::configure(&mut cmd, &prepared, &req.agent);
        if let Some((_, directory)) = &prepared {
            adapter.configure_storage(&mut cmd, &directory)?;
        }
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    let prompt = if crate::agent_storage::is_openclaude(&req.agent) && req.agent.args.is_empty() {
        openclaude_prompt::configure(&mut cmd, &req.instructions)?
    } else {
        None
    };
    #[cfg(windows)]
    let piped = prompt.as_ref().map(|_| std::mem::take(&mut req.instructions));
    if disable_thinking && req.agent.protocol == "claude" {
        let mut launch = req.clone();
        launch.reasoning_effort = None;
        adapter.configure(&mut cmd, &launch)?;
    } else {
        adapter.configure(&mut cmd, &req)?;
    }
    #[cfg(windows)]
    if let Some(instructions) = piped {
        req.instructions = instructions;
    }
    if deepseek && req.agent.protocol == "codex" {
        // DeepSeek has no Responses-managed web_search. Lumo's local tools
        // continue to be attached to the actual thread through MCP.
        cmd.args(["-c", "web_search=\"disabled\""]);
    }
    let mut native_secrets = crate::desktop_agents::configure(&mut cmd, &req.agent, req.native_model.as_deref())?;
    let cline_mcp = crate::desktop_agents::cline_mcp::configure(&mut cmd, &req)?;
    if let Some(settings) = &cline_mcp {
        native_secrets.extend(settings.secrets.iter().cloned());
    }
    if let Some(profile) = &req.profile {
        let secret = process_key.clone().unwrap_or_default();
        let excluded = req
            .agent
            .env
            .get("NO_PROXY")
            .or(req.agent.env.get("no_proxy"))
            .cloned()
            .or_else(|| std::env::var("NO_PROXY").ok())
            .or_else(|| std::env::var("no_proxy").ok())
            .unwrap_or_default();
        let excluded = format!("{excluded},127.0.0.1,localhost");
        cmd.env("NO_PROXY", &excluded).env("no_proxy", excluded);
        adapter.configure_model(&mut cmd, &req, profile, &secret)?;
    }
    #[cfg(windows)]
    let agent_shim = std::path::Path::new(&req.agent.command)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    let generation = crate::cli_install::generations::use_program(&req.agent.command)?;
    let pi_mcp = crate::desktop_agents::pi_mcp::configure(&mut cmd, &req, &path)?;
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 {}：{e}", req.agent.name))?;
    let pid = child.id();
    if let Some(lease) = &generation {
        lease.bind_child(pid);
    }
    let stdin = child.stdin.take().ok_or("Agent stdin 不可用")?;
    let stdout = child.stdout.take().ok_or("Agent stdout 不可用")?;
    let stderr = child.stderr.take().ok_or("Agent stderr 不可用")?;
    let (stop, mut stopped) = watch::channel(false);
    let mut secrets = key
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    secrets.extend(native_secrets);
    if let Some(token) = process_key {
        if !secrets.contains(&token) {
            secrets.push(token)
        }
    }
    let (mut git_bash_sender, openclaude_startup) = if cfg!(windows)
        && req.agent.id == "openclaude" && req.agent.protocol == "claude"
    {
        let (tx, rx) = watch::channel(None);
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    let connection = Arc::new(Connection {
        id: uuid::Uuid::new_v4().to_string(),
        agent_id: req.agent.id.clone(),
        session_id: req.session_id.clone(),
        instance_id: req.agent.instance_id.clone(),
        account_generation: crate::provider_connections::generation(
            &req.agent.id,
            req.agent.instance_id.as_deref(),
        ),
        native_stamp: native_context.as_ref().map(|fence| OnceLock::from(fence.stamp())).unwrap_or_default(),
        writer: Some(Mutex::new(Some(stdin))),
        next: Arc::new(AtomicU64::new(1)),
        current: Default::default(),
        alive: AtomicBool::new(true),
        stop,
        exited: watch::channel(false).0,
        initialized: Mutex::new(None),
        openclaude_startup,
        #[cfg(windows)]
        openclaude_prompt: Mutex::new(prompt),
        acp_options: Mutex::new(Value::Null),
        effective_profile: req.profile.clone(),
        effective_mcp: if prewarming { OnceLock::new() } else { OnceLock::from(req.mcp_servers.clone()) },
        secrets,
        a2a_endpoint: None,
        bridge: bridge.map(OnceLock::from).unwrap_or_default(),
        warm_identity: if prewarming { warm_identity } else { None },
        pid,
    });
    let proc = make_process(req, sink, connection.clone(), None, adapter, native_context);
    report_skipped_mcp(&proc, skipped_mcp);
    let link = connection.clone();
    let mut reader = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.len() > 8 * 1024 * 1024 {
                if let Some(p) = link.active() {
                    p.emit("notice", json!({"message":"忽略过大的协议事件"}));
                }
                continue;
            }
            if let Ok(v) = serde_json::from_str(&line) {
                if let Some(p) = link.active() {
                    p.incoming(v).await;
                }
            }
        }
        link.close();
    });
    let link = connection.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if link.openclaude_startup.is_some() {
                if let Some(hint) = openclaude_startup_hint(&line) {
                    // OpenClaude checks Git Bash before it starts reading stdin.
                    // Never put the original path in a conversation log.
                    if let Some(sender) = git_bash_sender.take() {
                        let _ = sender.send(Some(hint));
                    }
                    continue;
                }
            }
            if let Some(p) = link.active() {
                p.emit("log", json!({"text":line}));
            }
        }
    });
    let link = connection.clone();
    tokio::spawn(async move {
        // The local listener and in-flight requests end with the child process.
        let _gateway = gateway;
        let exit = tokio::select! {
            exit=child.wait()=>Some(exit),
            _=stopped.changed()=>None
        };
        #[cfg(unix)]
        if let Some(pid) = pid {
            unsafe {
                libc::kill(-(pid as i32), libc::SIGTERM);
            }
        }
        // Batch launchers run as cmd -> node -> codex, or cmd -> PowerShell -> ACP.
        // Killing cmd alone leaves the worker and its session lock alive. Target the
        // still-running launcher before reaping it, never a retired PID.
        #[cfg(windows)]
        if agent_shim && exit.is_none() && matches!(child.try_wait(), Ok(None)) {
            if let (Some(id), Some(root)) = (child.id(), std::env::var_os("SystemRoot")) {
                let mut kill = Command::new(std::path::PathBuf::from(root).join("System32/taskkill.exe"));
                crate::cli_process::hide_console(&mut kill);
                kill.args(["/PID", &id.to_string(), "/T", "/F"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .kill_on_drop(true);
                let _ = timeout(Duration::from_secs(5), kill.status()).await;
            }
        }
        if native_bridge && exit.is_none() {
            let _ = timeout(Duration::from_millis(4500), async {
                // Windows has no SIGTERM. The bridge uses EOF to remove its
                // session MCP registrations. Bound the lock wait as well.
                #[cfg(windows)]
                if let Some(writer) = &link.writer {
                    drop(writer.lock().await.take());
                }
                child.wait().await
            }).await;
        }
        let _ = child.kill().await;
        let _ = child.wait().await;
        drop(cline_mcp);
        drop(scratch);
        drop(pi_mcp);
        drop(generation);
        #[cfg(windows)]
        drop(link.openclaude_prompt.lock().await.take());
        link.exited.send_replace(true);
        // The reader also closes the connection at EOF. Both select branches
        // must drain stdout and join protocol continuations before failing.
        if timeout(Duration::from_secs(2), &mut reader).await.is_err() {
            reader.abort();
        }
        link.alive.store(false, Ordering::Release);
        if let Some(p) = link.active() {
            // Only the initial Claude handshake uses request 0. Never hold the
            // initialization mutex while waiting for an outstanding response.
            let starting = if link.openclaude_startup.is_some() {
                let pending = p.pending.lock().await.contains_key(&0);
                pending || link.initialized.lock().await.is_none()
            } else {
                false
            };
            let startup_error = if starting {
                link.openclaude_startup_error().await
            } else {
                None
            };
            p.settle_protocol_completion(startup_error).await;
            if !*p.done.borrow() {
                let error = startup_error.map(str::to_owned).unwrap_or_else(|| {
                    exit.map(|status| format!("Agent 进程在完成前退出：{status:?}"))
                        .unwrap_or_else(|| "Agent 连接已关闭".into())
                });
                p.finish(json!({"status":"error","error":error}));
            }
            p.approvals.lock().await.clear();
        }
    });
    if !prewarming {
        supervise_turn(proc.clone(), pool_key);
    }
    Ok(proc)
}
fn openclaude_startup_hint(line: &str) -> Option<&'static str> {
    #[cfg(windows)]
    if line.starts_with("error: unknown option '--append-system-prompt-file'") {
        return Some(openclaude_prompt::UNSUPPORTED);
    }
    if line.starts_with("Claude Code on Windows requires git-bash (https://git-scm.com/downloads/win).")
        && line.contains("OPENCLAUDE_GIT_BASH_PATH=")
    {
        Some("OpenClaude 未找到 Git Bash。请在执行任务的 Windows 电脑上安装 Git for Windows，或将 OPENCLAUDE_GIT_BASH_PATH 设为 bash.exe 的完整路径，然后重启 Lumo。")
    } else if line.starts_with("Claude Code was unable to find OPENCLAUDE_GIT_BASH_PATH path \"")
        && line.ends_with('"')
    {
        Some("OpenClaude 找不到 OPENCLAUDE_GIT_BASH_PATH 指定的文件。请在执行任务的 Windows 电脑上将它改为 Git Bash 的 bash.exe 完整路径，然后重启 Lumo。")
    } else {
        None
    }
}
fn make_process(
    req: RunRequest,
    sink: EventSink,
    connection: Arc<Connection>,
    reused_thread: Option<String>,
    adapter: &'static dyn providers::ProviderAdapter,
    native_context: Option<Arc<dyn context::NativeContext>>,
) -> Arc<Process> {
    let reused_connection = reused_thread.is_some();
    let reused_thread = reused_thread.filter(|thread| !thread.is_empty());
    let (cancel, cancel_guard) = watch::channel(false);
    let (done, _) = watch::channel(false);
    let mut secrets = connection.secrets.clone();
    for server in &req.mcp_servers {
        for field in ["headers", "http_headers", "env"] {
            if let Some(map) = server[field].as_object() {
                for (k, v) in map {
                    if k.eq_ignore_ascii_case("authorization")
                        || k.to_lowercase().contains("token")
                        || k.to_lowercase().contains("key")
                        || k.to_lowercase().contains("secret")
                    {
                        if let Some(s) = v.as_str().filter(|s| !s.is_empty()) {
                            secrets.push(s.to_string());
                            if let Some(t) = s.strip_prefix("Bearer ") {
                                secrets.push(t.to_string())
                            }
                        }
                    }
                }
            }
        }
    }
    let mut model_header_secrets = crate::types::model_header_secrets(req.profile.as_ref());
    model_header_secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
    let proc = Arc::new(Process {
        history_capture: Default::default(),
        adapter,
        progress: Default::default(),
        input_guard: std::sync::OnceLock::new(),
        dispatch_guard: std::sync::OnceLock::new(),
        native_context,
        journal: crate::execution_trace::Journal::new(&req),
        next: connection.next.clone(),
        pending: Mutex::new(HashMap::new()),
        cancel,
        _cancel_guard: cancel_guard,
        done,
        permission_mode: Mutex::new(req.permission_mode),
        title_stream: Default::default(),
        request: req,
        sink,
        secrets,
        model_header_secrets,
        connection: connection.clone(),
        reused_thread,
        connection_reused: reused_connection,
        successful: AtomicBool::new(false),
        outcome_claimed: AtomicBool::new(false),
        finishing: AtomicBool::new(false),
        finalizer: Mutex::new(None),
        driver_started: AtomicBool::new(false),
        acp_prompt_started: AtomicBool::new(false),
        acp_output_received: AtomicBool::new(false),
        acp_cancel_sent: AtomicBool::new(false),
        acp_prompt_warning: Default::default(),
        driver_done: watch::channel(false).0,
        lease_returned: watch::channel(false).0,
        previous: Mutex::new(Default::default()),
        event_ids: Mutex::new(Default::default()),
        codex_message_phases: Default::default(),
        codex_file_previews: Default::default(),
        claude_streams: Mutex::new(HashMap::new()),
        approvals: Mutex::new(HashMap::new()),
        host_approvals: Mutex::new(HashMap::new()),
        #[cfg(target_os = "macos")]
        screen_capture_approval: Mutex::new(()),
        screen_capture_allowed: AtomicBool::new(false),
        thread: Mutex::new(String::new()),
        turn: Mutex::new(String::new()),
    });
    *connection.current.lock().unwrap() = Arc::downgrade(&proc);
    proc.emit("connection",json!({"reused":reused_connection,"pid":connection.pid,"connectionId":connection.id}));
    proc
}
fn supervise_turn(p: Arc<Process>, pool_key: Option<(String, String)>) {
    tokio::spawn(async move {
        let mut done = p.done.subscribe();
        let mut cancel = p.cancel.subscribe();
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        let mut last_report = std::time::Instant::now();
        let mut last_state = String::new();
        while !*done.borrow() && !*cancel.borrow() {
            tokio::select! {
                _=done.changed()=>{}, _=cancel.changed()=>{},
                _=tick.tick()=>{
                    let approval = !p.approvals.lock().await.is_empty() || !p.host_approvals.lock().await.is_empty();
                    let at=std::time::Instant::now();
                    let (snapshot,failure)={let progress=p.progress.lock().unwrap();(progress.snapshot(at,approval),progress.timeout_error(at,approval))};
                    if snapshot["state"].as_str().unwrap_or("") != last_state || last_report.elapsed() >= Duration::from_secs(30) {
                        last_state=snapshot["state"].as_str().unwrap_or("").to_owned();last_report=at;
                        p.emit("health", snapshot);
                    }
                    if let Some(error) = failure {
                        p.emit("error",error.clone());
                        p.finish(json!({"status":"error","error":error}));
                        let _=p.cancel.send(true);
                    }
                }
            }
        }
        if p.connection.writer.is_none() {
            if p.driver_started.load(Ordering::Acquire) {
                let mut driver = p.driver_done.subscribe();
                let _ = driver.wait_for(|done| *done).await;
            }
            p.connection.exited.send_replace(true);
        }
        let cancelled = *cancel.borrow();
        if cancelled {
            p.cancel_acp_prompt().await;
        }
        if !*p.done.borrow() {
            p.finish(json!({"status":"cancelled"}));
        }
        let reusable = pool_key.is_some()
            && p.successful.load(Ordering::Acquire)
            && !*p.cancel.borrow()
            && p.pending.lock().await.is_empty()
            && p.approvals.lock().await.is_empty()
            && p.connection.initialized.lock().await.is_some();
        if let Some(bridge) = p.connection.bridge.get() {
            bridge.bind(None).await;
        }
        for (_, tx) in p.pending.lock().await.drain() {
            let _ = tx.send(Err("当前轮次已结束".into()));
        }
        p.approvals.lock().await.clear();
        p.host_approvals.lock().await.clear();
        if reusable {
            let thread = p.thread.lock().await.clone();
            let (identity, slot) = pool_key.unwrap();
            crate::provider_connections::release(
                p.connection.clone(),
                identity,
                slot,
                thread,
                p.request.action.as_deref() == Some("textDraft"),
            );
        } else {
            p.connection.close();
        }
        p.lease_returned.send_replace(true);
    });
}
fn json_to_toml_provider(provider: &Value) -> Result<String, String> {
    // JSON quoted strings are also valid TOML basic strings for these fields.
    Ok(format!("{{name={},base_url={},env_key=\"LUMO_MODEL_KEY\",wire_api=\"responses\",supports_websockets=false}}",serde_json::to_string(&provider["name"]).map_err(|e|e.to_string())?,serde_json::to_string(&provider["base_url"]).map_err(|e|e.to_string())?))
}
pub fn validate_profile(_agent: &str, p: &Profile) -> Result<(), String> {
    let u = reqwest::Url::parse(&p.base_url).map_err(|_| "模型地址无效")?;
    if !["http", "https"].contains(&u.scheme())
        || u.host_str().is_none()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
    {
        return Err("模型地址必须是无凭据和查询参数的 HTTP(S) URL".into());
    }
    if p.model.trim().is_empty() {
        return Err("请填写模型 ID".into());
    }
    if !["auto", "responses", "anthropic", "openai"].contains(&p.protocol.as_str()) {
        return Err("未知的模型接口适配方式".into());
    }
    Ok(())
}
pub async fn execute(p: Arc<Process>) -> Result<(), String> {
    p.driver_started.store(true, Ordering::Release);
    let result = match providers::adapter(&p.request.agent.protocol) {
        Ok(adapter) => adapter.execute(p.clone()).await,
        Err(error) => Err(error),
    };
    p.driver_done.send_replace(true);
    result
}
pub(crate) fn provider_capabilities(protocol: &str) -> Result<providers::Capabilities, String> {
    Ok(providers::adapter(protocol)?.capabilities())
}
pub(crate) fn validate_request(req: &RunRequest) -> Result<(), String> {
    if req.additional_directories.len() > 12 || req.additional_directories.iter().any(|path|
        path.len() > 16000 || !std::path::Path::new(path).is_absolute() || path.chars().any(char::is_control)) {
        return Err("附加项目目录无效，请重新选择执行项目".into());
    }
    crate::agent_storage::validate_instance(&req.agent)?;
    if req
        .project_file
        .as_ref()
        .is_some_and(|file| !std::path::Path::new(file).is_absolute())
    {
        return Err("项目文件路径无效，请重新选择文件。".into());
    }
    if let Some(reference) = &req.logical_turn {
        crate::checkpoints::turns::validate(reference)?;
    }
    if req.agent.protocol == "a2a" {
        crate::a2a::validate(crate::a2a::config(&req.agent)?)?;
        if req.profile.is_some() || req.native_model.is_some() {
            return Err("A2A Agent 使用服务端配置的模型".into());
        }
    }
    let capabilities = provider_capabilities(&req.agent.protocol)?;
    if req.profile.is_some() && !capabilities.custom_models {
        return Err(format!("{} 当前的 ACP 接口不提供自定义模型供应商配置；设置 OPENAI_BASE_URL 不能改变它的账号模型。请使用该 CLI 自身模型，或切换到 Codex / Claude Code 使用已配置的 OpenAI 兼容模型。",req.agent.name));
    }
    if req.goal.is_some() && !capabilities.native_goals {
        return Err("当前 Agent 不支持原生目标控制".into());
    }
    if let Some(profile) = &req.profile {
        validate_profile(&req.agent.protocol, profile)?;
    }
    Ok(())
}
pub(crate) async fn steer(
    p: Arc<Process>,
    text: String,
    attachments: Vec<Attachment>,
) -> Result<(), String> {
    providers::adapter(&p.request.agent.protocol)?
        .steer(p, text, attachments)
        .await
}
pub(crate) async fn control_goal(p: Arc<Process>, action: String) -> Result<(), String> {
    providers::adapter(&p.request.agent.protocol)?
        .control_goal(p, action)
        .await
}

fn redact(value: &mut Value, secret: &str) {
    match value {
        Value::String(s) => *s = s.replace(secret, "[redacted]"),
        Value::Array(items) => items.iter_mut().for_each(|v| redact(v, secret)),
        Value::Object(map) => map.values_mut().for_each(|v| redact(v, secret)),
        _ => {}
    }
}
#[cfg(test)]
fn cli_test_report(name: &str) -> std::path::PathBuf {
    std::env::var_os("LUMO_BRIDGE_TEST_OUTPUT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../../work/agent-install-research")
        })
        .join(name)
}

#[cfg(all(test, feature = "desktop"))]
#[path = "engine_context_tests.rs"]
mod context_tests;
#[cfg(test)]
#[path = "engine_tests.rs"]
mod tests;
