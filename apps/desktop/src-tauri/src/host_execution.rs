//! Durable single-agent goals and loops. The WebView is a projection, never
//! the clock or continuation owner. A process restart requires explicit resume.
use crate::{
    git_change_watch::Watch,
    host_store::{fingerprint, HostStore, StoredEvent},
    types::RunRequest,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Mutex, Notify};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn database(e: impl std::fmt::Display) -> String {
    format!("持续任务存储失败：{e}")
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    pub id: String,
    pub kind: String,
    pub objective: String,
    pub status: String,
    pub created_at: u64,
    pub elapsed_ms: u64,
    pub iterations: u64,
    #[serde(default)]
    pub resumed_at: Option<u64>,
    #[serde(default)]
    pub interval_ms: Option<u64>,
    #[serde(default)]
    pub next_run: Option<u64>,
    #[serde(default)]
    pub token_budget: Option<u64>,
    #[serde(default)]
    pub tokens_used: Option<u64>,
    #[serde(default)]
    pub native: bool,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub host_managed: bool,
}
impl Execution {
    pub(crate) fn pause(&mut self, status: &str, detail: Option<String>) {
        if self.status == "active" {
            self.elapsed_ms += now().saturating_sub(self.resumed_at.unwrap_or_else(now));
        }
        self.status = status.into();
        self.resumed_at = None;
        self.next_run = None;
        self.detail = detail;
    }
    fn instructions(&self) -> &'static str {
        if self.kind == "loop" {
            return "每次只执行一次检查或操作并报告实际结果；不要在 CLI 内再次创建计时器或循环。";
        }
        "当前处于持续目标模式。按用户的目标和验收要求推进实现和验证，不能只给计划。目标已实现且所需验证通过时，在回复最后单独输出 <lumo-goal>complete</lumo-goal>。还有可执行工作时输出 <lumo-goal>continue</lumo-goal>。只有缺少达成目标必需的信息或外部条件且无法自行补齐时，才在最后输出 <lumo-goal>blocked</lumo-goal>，并在标记前一行用“阻塞原因：”说明具体缺什么。补充验证的限制可以在结果中注明。"
    }
    fn prompt(&self) -> String {
        if self.kind == "loop" {
            return format!(
                "这是循环任务的第 {} 次执行。任务：{}",
                self.iterations + 1,
                self.objective
            );
        }
        let mut prompt = format!("目标：{}", self.objective);
        if self.iterations > 0 {
            prompt.push_str("\n以上一轮实际结果为基础继续推进。");
        }
        prompt
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub execution: Execution,
    pub request: RunRequest,
    /// Assistant display metadata only; the request and MCP credentials stay
    /// in the local restricted database and are never sent in projection events.
    pub message: Value,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workflow {
    pub revision: u64,
    pub spec: Spec,
    pub run_id: Option<String>,
    pub resume_id: Option<String>,
    #[serde(default)]
    pub prior_text: String,
    #[serde(default)]
    pub cleared: bool,
    #[serde(default)]
    pub started: u64,
    #[serde(default)]
    pub guidance: Vec<Value>,
    #[serde(default)]
    pub restart_requested: bool,
    #[serde(default)]
    pub baseline: Option<Value>,
}
impl Workflow {
    fn turn_request(&self) -> Result<RunRequest, String> {
        let task = &self.spec.execution;
        let mut request = self.spec.request.clone();
        // The renderer supplies initial context only. A resumed thread already
        // has it. On cold recovery keep the original context and prior outcome.
        if self.started > 0 {
            request.run_id = uuid::Uuid::new_v4().to_string();
            request.resume_id = self.resume_id.clone();
            request.request_title = None;
            request.attachments.clear();
            if request.resume_id.is_some() {
                request.prompt.clear();
            } else if !self.prior_text.is_empty() {
                if !request.prompt.is_empty() {
                    request.prompt.push_str("\n\n");
                }
                request.prompt.push_str("上一轮结果：\n");
                request.prompt.push_str(&self.prior_text);
            }
        }
        if !request.prompt.is_empty() {
            request.prompt.push_str("\n\n");
        }
        request.prompt.push_str(&task.prompt());
        request.instructions.push_str("\n\n## 目标与执行要求\n");
        request.instructions.push_str(task.instructions());
        if let Some(latest) = self.guidance.last() {
            if crate::resource_policy::installation_guidance(latest) {
                request.resource_installation = Some(true);
            }
            if let Some(guide) = crate::tool_catalog::lumo::message_instructions(latest) {
                if !request.instructions.contains(&guide) {
                    request.instructions.push_str(&format!("\n\n{guide}"));
                }
            }
            let notes = self
                .guidance
                .iter()
                .map(|m| {
                    m["blocks"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|v| v["type"] == "text")
                        .filter_map(|v| v["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .collect::<Vec<_>>();
            // Bound older notes without losing the start of a long correction.
            let budget = 32_000.max(notes.last().map_or(0, |s| s.chars().count()));
            request.prompt.push_str("\n\n用户补充（以最新要求为准）：\n");
            request.prompt.push_str(&tail(&notes.join("\n\n"), budget));
            for message in &self.guidance {
                if let Some(attachments) = message["attachments"].as_array() {
                    for raw in attachments {
                        let attachment: crate::types::Attachment =
                            serde_json::from_value(raw.clone()).map_err(database)?;
                        if !request
                            .attachments
                            .iter()
                            .any(|old| old.id == attachment.id)
                        {
                            request.attachments.push(attachment)
                        }
                    }
                }
            }
        }
        if let Some(goal) = request.goal.as_mut() {
            goal["origin"] = json!(task.origin.as_deref().unwrap_or("automatic"));
        }
        Ok(request)
    }
    pub fn view(&self) -> Value {
        json!({"id":self.spec.execution.id,"sessionId":self.spec.request.session_id,"revision":self.revision,
            "lifecycle":if self.cleared {"cleared"}else{self.spec.execution.status.as_str()},

            "execution":if self.cleared || self.spec.execution.status=="complete" {Value::Null}else{serde_json::to_value(&self.spec.execution).unwrap()},
            "status":if self.spec.execution.status=="active" && self.run_id.is_some(){"thinking"}else if self.spec.execution.status=="error"{"error"}else if self.spec.execution.status=="paused"{"cancelled"}else{"completed"}})
    }
}

/// State, idempotent receipt and outbox are committed together. Revision CAS
/// prevents an old completion from undoing pause/clear/resume.
impl HostStore {
    pub fn execution_schema(&self) -> Result<(), String> {
        self.connection()?.execute_batch("CREATE TABLE IF NOT EXISTS host_executions(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,document TEXT NOT NULL); CREATE INDEX IF NOT EXISTS host_executions_session ON host_executions(session_id);").map_err(database)
    }
    pub fn execution_get(&self, id: &str) -> Result<Option<Workflow>, String> {
        let raw: Option<String> = self
            .connection()?
            .query_row(
                "SELECT document FROM host_executions WHERE id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(database)?;
        raw.map(|v| serde_json::from_str(&v).map_err(database))
            .transpose()
    }
    pub fn execution_list(&self) -> Result<Vec<Workflow>, String> {
        let db = self.connection()?;
        let mut query = db
            .prepare("SELECT document FROM host_executions ORDER BY rowid")
            .map_err(database)?;
        let rows = query
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(database)?;
        rows.map(|raw| serde_json::from_str(&raw.map_err(database)?).map_err(database))
            .collect()
    }
    pub fn execution_submit(&self, mut spec: Spec) -> Result<(Workflow, Vec<StoredEvent>), String> {
        crate::engine::validate_request(&spec.request)?;
        let task = &mut spec.execution;
        if task.id.is_empty()
            || task.id.len() > 200
            || task.id.chars().any(char::is_control)
            || !["goal", "loop"].contains(&task.kind.as_str())
            || task.objective.trim().is_empty()
            || task.objective.chars().count() > 100000
            || task.status != "active"
            || task.iterations != 0
            || spec.message["runId"] != spec.request.run_id
            || spec.message["role"] != "assistant"
            || spec.message["executionId"] != task.id
        {
            return Err("持续任务参数无效".into());
        }
        if task.kind == "loop" && !(10000..=86400000).contains(&task.interval_ms.unwrap_or(300000))
        {
            return Err("循环间隔需在 10 秒至 24 小时之间".into());
        }
        task.host_managed = true;
        let payload = serde_json::to_value(&spec).map_err(database)?;
        if payload.to_string().len() > 4 * 1024 * 1024 {
            return Err("持续任务上下文过大".into());
        }
        let id = task_id(&spec).to_owned();
        let session = spec.request.session_id.clone();
        let hash = fingerprint(&payload);
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database)?;
        crate::host_store::ensure_dispatch_open(&tx, &session)?;
        if let Some((old_hash, kind)) = tx
            .query_row(
                "SELECT fingerprint,kind FROM host_commands WHERE command_id=?1",
                [&id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(database)?
        {
            if old_hash != hash || kind != "execution.start" {
                return Err("该命令 ID 已用于不同内容".into());
            }
            let raw: String = tx
                .query_row(
                    "SELECT document FROM host_executions WHERE id=?1",
                    [&id],
                    |r| r.get(0),
                )
                .map_err(database)?;
            return Ok((serde_json::from_str(&raw).map_err(database)?, vec![]));
        }
        let rows: Vec<String> = {
            let mut q = tx
                .prepare("SELECT document FROM host_executions WHERE session_id=?1")
                .map_err(database)?;
            let result = q
                .query_map([&session], |r| r.get(0))
                .map_err(database)?
                .collect::<Result<_, _>>()
                .map_err(database)?;
            result
        };
        for raw in rows {
            let prior: Workflow = serde_json::from_str(&raw).map_err(database)?;
            if !prior.cleared && prior.spec.execution.status != "complete" {
                return Err("当前会话已有持续任务，请先结束后再创建".into());
            }
        }
        let time = now();
        tx.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES(?1,?2,'execution.start',?3,'running',?4,?4)",params![id,session,hash,time as i64]).map_err(database)?;
        let workflow = Workflow {
            revision: 1,
            resume_id: spec.request.resume_id.clone(),
            run_id: None,
            prior_text: String::new(),
            spec,
            cleared: false,
            started: 0,
            guidance: vec![],
            restart_requested: false,
            baseline: None,
        };
        let events = write(&tx, &workflow, None)?;
        tx.commit().map_err(database)?;
        Ok((workflow, events))
    }
    pub fn execution_update(
        &self,
        expected: u64,
        mut next: Workflow,
        turn: Option<Value>,
    ) -> Result<Vec<StoredEvent>, String> {
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database)?;
        let raw: String = tx
            .query_row(
                "SELECT document FROM host_executions WHERE id=?1",
                [task_id(&next.spec)],
                |r| r.get(0),
            )
            .map_err(database)?;
        let old: Workflow = serde_json::from_str(&raw).map_err(database)?;
        if old.revision != expected {
            return Ok(vec![]);
        }
        next.revision = expected + 1;
        let events = write(&tx, &next, turn)?;
        tx.commit().map_err(database)?;
        Ok(events)
    }
    pub(crate) fn execution_reconcile_completed(&self, snapshot: &Value) -> Result<Vec<StoredEvent>, String> {
        let mut events = Vec::new();
        for value in self.execution_list()?.into_iter().filter(|value| {
            !value.cleared && value.spec.execution.kind == "goal" && value.spec.execution.status == "error"
        }) {
            let Some(session) = snapshot["sessions"].as_array().and_then(|sessions| sessions.iter().find(|session| session["id"] == value.spec.request.session_id)) else { continue; };
            for message in session["messages"].as_array().into_iter().flatten().filter(|message| {
                message["role"] == "assistant" && message["status"] == "completed" && message["executionId"] == value.spec.execution.id
            }) {
                let Some(run) = message["runId"].as_str() else { continue; };
                let owner: Option<String> = self.connection()?.query_row("SELECT session_id FROM host_commands WHERE command_id=?1", [run], |row| row.get(0)).optional().map_err(database)?;
                if owner.as_deref() != Some(value.spec.request.session_id.as_str()) { continue; }
                let Some(result) = self.execution_result(run)? else { continue; };
                if result.status != "succeeded" || !(result.goal.as_deref() == Some("complete") || outcome(&result.text) == Some("complete")) { continue; }
                let revision = value.revision;
                events.extend(self.execution_update(revision, advance(value.clone(), result), None)?);
                break;
            }
        }
        Ok(events)
    }
    pub fn execution_control(
        &self,
        command: &str,
        id: &str,
        session: &str,
        action: &str,
    ) -> Result<(Workflow, Vec<StoredEvent>), String> {
        if command.is_empty()
            || command.len() > 200
            || !["pause", "resume", "clear"].contains(&action)
        {
            return Err("持续任务操作无效".into());
        }
        let hash = fingerprint(&json!({"id":id,"sessionId":session,"action":action}));
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database)?;
        let raw: String = tx
            .query_row(
                "SELECT document FROM host_executions WHERE id=?1 AND session_id=?2",
                params![id, session],
                |r| r.get(0),
            )
            .map_err(database)?;
        let mut value: Workflow = serde_json::from_str(&raw).map_err(database)?;
        if let Some((old_hash, kind)) = tx
            .query_row(
                "SELECT fingerprint,kind FROM host_commands WHERE command_id=?1",
                [command],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(database)?
        {
            if old_hash != hash || kind != "execution.control" {
                return Err("该命令 ID 已用于不同内容".into());
            }
            return Ok((value, vec![]));
        }
        if value.cleared || value.spec.execution.status == "complete" {
            return Err("持续任务已经结束".into());
        }
        let time = now();
        tx.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES(?1,?2,'execution.control',?3,'succeeded',?4,?4)",params![command,session,hash,time as i64]).map_err(database)?;
        if action == "resume" {
            if value.spec.execution.status == "active" {
                return Err("任务已在执行中".into());
            }
            value.spec.execution.status = "active".into();
            value.spec.execution.resumed_at = Some(time);
            value.spec.execution.next_run = None;
            value.spec.execution.detail = None;
            value.spec.execution.origin = Some("user".into());
            if let Some(run) = &value.run_id {
                let status: Option<String> = tx
                    .query_row(
                        "SELECT status FROM host_commands WHERE command_id=?1",
                        [run],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(database)?;
                if status.as_deref() != Some("succeeded") {
                    if status
                        .as_deref()
                        .is_some_and(|s| ["accepted", "running"].contains(&s))
                    {
                        return Err("上一轮仍在停止中，请稍后继续。".into());
                    }
                    let thread:Option<String>=tx.query_row("SELECT json_extract(data,'$.id') FROM host_events WHERE command_id=?1 AND kind='agent.session' ORDER BY sequence DESC LIMIT 1",[run],|r|r.get(0)).optional().map_err(database)?;
                    if let Some(thread) = thread {
                        value.resume_id = Some(thread);
                    }
                    value.run_id = None;
                }
            }
        } else {
            value.spec.execution.pause("paused", None);
            value.cleared = action == "clear";
        }
        value.revision += 1;
        let events = write(&tx, &value, None)?;
        tx.commit().map_err(database)?;
        Ok((value, events))
    }
    pub fn execution_recover(&self) -> Result<usize, String> {
        let mut count = 0;
        for mut value in self.execution_list()? {
            if value.spec.execution.status == "active" {
                let revision = value.revision;
                value.spec.execution.pause(
                    "paused",
                    Some("宿主重新启动，任务已中断；确认后继续，不会自动重跑。".into()),
                );
                // Keep the old run ID until its receipt/result has been reconciled
                // on resume. A completed but unapplied turn must not run twice.
                self.execution_update(revision, value, None)?;
                count += 1;
            }
        }
        Ok(count)
    }
    fn execution_guide(
        &self,
        id: &str,
        session: &str,
        user: Value,
        restart: bool,
    ) -> Result<(Workflow, Vec<StoredEvent>, bool), String> {
        if user["role"] != "user"
            || user["id"]
                .as_str()
                .is_none_or(|v| v.is_empty() || v.len() > 200)
            || user.to_string().len() > 1024 * 1024
        {
            return Err("引导消息无效".into());
        }
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database)?;
        let raw: String = tx
            .query_row(
                "SELECT document FROM host_executions WHERE id=?1 AND session_id=?2",
                params![id, session],
                |r| r.get(0),
            )
            .map_err(database)?;
        let mut value: Workflow = serde_json::from_str(&raw).map_err(database)?;
        if let Some(old) = value.guidance.iter().find(|v| v["id"] == user["id"]) {
            if old != &user {
                return Err("引导消息标识已用于不同内容".into());
            }
            return Ok((value, vec![], true));
        }
        if value.cleared || value.spec.execution.status == "complete" {
            return Ok((value, vec![], false));
        }
        if value.spec.execution.status != "active" {
            return Err("持续任务当前没有执行，请先恢复任务。".into());
        }
        if value.guidance.len() >= 100 {
            return Err("本次目标的补充消息已达上限，请结束目标后新建。".into());
        }
        value.guidance.push(user.clone());
        value.restart_requested |= restart && value.run_id.is_some();
        value.revision += 1;
        if value.run_id.is_none() {
            value.spec.execution.next_run = None;
        }
        let mut events = write(&tx, &value, None)?;
        let time = now();
        let data = json!({"message":user});
        tx.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES(?1,?2,'execution.guidance',?3,?4)",params![id,session,data.to_string(),time as i64]).map_err(database)?;
        events.push(StoredEvent {
            sequence: tx.last_insert_rowid() as u64,
            command_id: id.into(),
            session_id: session.into(),
            kind: "execution.guidance".into(),
            data,
            at: time,
        });
        tx.commit().map_err(database)?;
        Ok((value, events, true))
    }
    pub fn execution_permission(
        &self,
        session: &str,
        mode: crate::types::PermissionMode,
    ) -> Result<Vec<StoredEvent>, String> {
        // A short database transaction per workflow; retry CAS on concurrent
        // completions, never allow an older UI snapshot to revert authority.
        let mut events = vec![];
        for value in self.execution_list()?.into_iter().filter(|v| {
            v.spec.request.session_id == session
                && !v.cleared
                && v.spec.execution.status != "complete"
        }) {
            let id = value.spec.execution.id;
            loop {
                let Some(mut next) = self.execution_get(&id)? else {
                    break;
                };
                if next.cleared || next.spec.execution.status == "complete" {
                    break;
                }
                let revision = next.revision;
                next.spec.request.permission_mode = mode;
                let records = self.execution_update(revision, next, None)?;
                if !records.is_empty() {
                    events.extend(records);
                    break;
                }
            }
        }
        Ok(events)
    }
    pub(crate) fn execution_result(&self, run: &str) -> Result<Option<TurnResult>, String> {
        Self::execution_result_in(&self.connection()?, run)
    }
    /// Queue dispatch already owns a transaction. Read the receipt and output
    /// from that snapshot instead of repeatedly opening independent readers.
    pub(crate) fn execution_result_in(db: &rusqlite::Connection, run: &str) -> Result<Option<TurnResult>, String> {
        let status: Option<String> = db.query_row("SELECT status FROM host_commands WHERE command_id=?1", [run], |r| r.get(0)).optional().map_err(database)?;
        let Some(status) = status else {
            return Ok(None);
        };
        if ["accepted", "running"].contains(&status.as_str()) {
            return Ok(None);
        }
        let mut query=db.prepare("SELECT kind,data FROM host_events WHERE command_id=?1 AND kind IN ('agent.text','agent.session','agent.goal','agent.done') ORDER BY sequence").map_err(database)?;
        let rows = query
            .query_map([run], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(database)?;
        let mut output: Vec<(String, String)> = vec![];
        let mut result = TurnResult {
            status,
            thread: None,
            goal: None,
            text: String::new(),
        };
        for row in rows {
            let (kind, raw) = row.map_err(database)?;
            let data: Value = serde_json::from_str(&raw).map_err(database)?;
            match kind.as_str() {
                "agent.session" => result.thread = data["id"].as_str().map(str::to_owned),
                "agent.goal" => result.goal = data["status"].as_str().map(str::to_owned),
                "agent.text" => {
                    let id = data["id"].as_str().unwrap_or("response");
                    let text = data["text"].as_str().unwrap_or("");
                    if let Some((_, old)) = output.iter_mut().find(|(key, _)| key == id) {
                        if data["delta"] == true {
                            old.push_str(text)
                        } else {
                            *old = text.into()
                        }
                    } else {
                        output.push((id.into(), text.into()))
                    }
                }
                "agent.done" => {
                    if output.is_empty() {
                        result.text = data["result"].as_str().unwrap_or("").into()
                    }
                }
                _ => {}
            }
        }
        if !output.is_empty() {
            result.text = output
                .into_iter()
                .map(|(_, v)| v)
                .collect::<Vec<_>>()
                .join("\n");
        }
        Ok(Some(result))
    }
}
fn task_id(spec: &Spec) -> &str {
    &spec.execution.id
}
fn write(
    tx: &rusqlite::Transaction<'_>,
    value: &Workflow,
    turn: Option<Value>,
) -> Result<Vec<StoredEvent>, String> {
    let time = now();
    let id = task_id(&value.spec);
    let session = &value.spec.request.session_id;
    tx.execute("INSERT INTO host_executions(id,session_id,document) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET document=excluded.document",params![id,session,serde_json::to_string(value).map_err(database)?]).map_err(database)?;
    let status = if value.cleared {
        "cancelled"
    } else if value.spec.execution.status == "complete" {
        "succeeded"
    } else {
        "running"
    };
    tx.execute(
        "UPDATE host_commands SET status=?2,updated_at=?3 WHERE command_id=?1",
        params![id, status, time as i64],
    )
    .map_err(database)?;
    let mut events = vec![];
    for (kind, data) in std::iter::once(("execution.state", value.view()))
        .chain(turn.map(|v| ("execution.turn", v)))
    {
        tx.execute(
            "INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES(?1,?2,?3,?4,?5)",
            params![id, session, kind, data.to_string(), time as i64],
        )
        .map_err(database)?;
        events.push(StoredEvent {
            sequence: tx.last_insert_rowid() as u64,
            command_id: id.into(),
            session_id: session.clone(),
            kind: kind.into(),
            data,
            at: time,
        });
    }
    Ok(events)
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct TurnResult {
    pub status: String,
    pub thread: Option<String>,
    pub goal: Option<String>,
    pub text: String,
}
fn outcome(text: &str) -> Option<&'static str> {
    let last = text.trim().lines().last()?.trim();
    match last {
        "<lumo-goal>complete</lumo-goal>" => Some("complete"),
        "<lumo-goal>blocked</lumo-goal>" => Some("blocked"),
        "<lumo-goal>continue</lumo-goal>" => Some("continue"),
        _ => None,
    }
}
fn blocker(text: &str) -> Option<String> {
    if outcome(text) != Some("blocked") {
        return None;
    }
    let line = text
        .trim()
        .lines()
        .rev()
        .skip(1)
        .find(|line| !line.trim().is_empty())?
        .trim();
    let reason = line
        .strip_prefix("阻塞原因：")
        .or_else(|| line.strip_prefix("阻塞原因:"))
        .or_else(|| line.strip_prefix("Blocker:"))?
        .trim();
    (!reason.is_empty()).then(|| reason.chars().take(240).collect())
}
fn advance(mut value: Workflow, result: TurnResult) -> Workflow {
    if let Some(thread) = result.thread {
        value.resume_id = Some(thread)
    }
    value.run_id = None;
    value.spec.execution.iterations += 1;
    if value.restart_requested {
        value.prior_text = tail(&result.text, 32000);
        value.restart_requested = false;
        value.spec.execution.next_run = None;
        return value;
    }
    if result.status != "succeeded" {
        value.spec.execution.pause(
            if result.status == "failed" {
                "error"
            } else {
                "paused"
            },
            Some("任务中断，请检查执行过程后继续。".into()),
        );
        return value;
    }
    let task = &mut value.spec.execution;
    value.prior_text = tail(&result.text, 32000);
    if task.kind == "loop" {
        task.next_run = Some(now() + task.interval_ms.unwrap_or(300000));
        return value;
    }
    let state = match result.goal.as_deref() {
        Some("complete") => Some("complete"),
        Some("paused") => Some("paused"),
        Some("blocked" | "budgetLimited" | "usageLimited") => Some("blocked"),
        _ => outcome(&result.text),
    };
    match state {
        Some("complete") => task.pause("complete", None),
        Some("blocked") => {
            let detail = match result.goal.as_deref() {
                Some("budgetLimited") => Some("已达到 Token 预算".into()),
                Some("usageLimited") => Some("已达到模型用量限制".into()),
                _ => blocker(&result.text),
            };
            task.pause(
                "blocked",
                Some(detail.unwrap_or_else(|| "需要补充信息或外部条件，处理后继续。".into())),
            );
        }
        Some("paused") => task.pause(
            "paused",
            Some("需要补充信息或外部条件，处理后继续。".into()),
        ),
        _ => {
            task.origin = Some("automatic".into());
            task.next_run = Some(now() + 250)
        }
    }
    value
}
fn tail(text: &str, max: usize) -> String {
    text.chars()
        .rev()
        .take(max)
        .collect::<String>()
        .chars()
        .rev()
        .collect()
}

#[derive(Default)]
pub struct Runtime {
    workers: Mutex<HashSet<String>>,
    pub changed: Notify,
}
pub fn publish(app: &AppHandle, events: Vec<StoredEvent>) {
    let scheduling_changed = events.iter().any(|record| {
        matches!(
            record.kind.as_str(),
            "queue.enqueued" | "queue.updated" | "queue.finished" | "queue.removed"
                | "queue.paused" | "queue.resumed"
                | "team.state" | "team.finished" | "execution.state"
        )
    });
    for record in events {
        let _ = app.emit("host-record", record);
    }
    if scheduling_changed {
        crate::task_inbox::scheduling_changed(app);
    }
    app.state::<Arc<Runtime>>().changed.notify_waiters();
}
pub fn start(app: AppHandle, id: String) {
    let runtime = app.state::<Arc<Runtime>>().inner().clone();
    tauri::async_runtime::spawn(async move {
        if !runtime.workers.lock().await.insert(id.clone()) {
            runtime.changed.notify_waiters();
            return;
        }
        if drive(&app, &id).await.is_err() {
            // Do not put raw provider startup errors or MCP environment values
            // in the outbox. The detailed process error remains on its run.
            let store = app.state::<crate::Hub>().host.clone();
            let key = id.clone();
            let events = tauri::async_runtime::spawn_blocking(move || {
                let Some(mut value) = store.execution_get(&key)? else {
                    return Ok(vec![]);
                };
                let rev = value.revision;
                value.spec.execution.pause(
                    "error",
                    Some("持续任务无法推进，请检查 CLI、模型配置和本机磁盘后继续。".into()),
                );
                store.execution_update(rev, value, None)
            })
            .await;
            if let Ok(Ok(events)) = events {
                publish(&app, events);
            }
        }
        runtime.workers.lock().await.remove(&id);
        // Resume can race with an exiting paused actor. Recheck after removal;
        // start() still admits exactly one owner for each workflow.
        let store = app.state::<crate::Hub>().host.clone();
        let key = id.clone();
        let active = tauri::async_runtime::spawn_blocking(move || store.execution_get(&key))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .is_some_and(|v| v.spec.execution.status == "active" && !v.cleared);
        if active {
            start(app, id);
        }
    });
}
async fn drive(app: &AppHandle, id: &str) -> Result<(), String> {
    let runtime = app.state::<Arc<Runtime>>().inner().clone();
    let store = app.state::<crate::Hub>().host.clone();
    let mut files: Option<(String, Option<Watch>)> = None;
    let mut published_files = None;
    loop {
        let wake = runtime.changed.notified();
        let db = store.clone();
        let key = id.to_owned();
        let Some(mut value) = tauri::async_runtime::spawn_blocking(move || db.execution_get(&key))
            .await
            .map_err(database)??
        else {
            return Ok(());
        };
        if value.cleared || value.spec.execution.status != "active" {
            return Ok(());
        }
        if let Some(run) = value.run_id.clone() {
            let db = store.clone();
            let result_run = run.clone();
            let next = tauri::async_runtime::spawn_blocking(move || db.execution_result(&result_run))
                .await
                .map_err(database)??;
            if next.is_none()
                && value.baseline.is_some()
                && files.as_ref().is_none_or(|(id, _)| id != &run)
            {
                let watch = Watch::new(value.spec.request.cwd.clone()).await;
                files = Some((run, watch));
            }
            let since = if next.is_some() {
                Some(std::time::Instant::now())
            } else {
                files.as_mut().and_then(|(_, watch)| watch.as_mut()?.take_due())
            };
            if let Some(since) = since {
                capture_files(app, &store, &value, &mut published_files, since).await;
            }
            if let Some(result) = next {
                files = None;
                let revision = value.revision;
                let next = advance(value, result);
                let db = store.clone();
                let records = tauri::async_runtime::spawn_blocking(move || {
                    db.execution_update(revision, next, None)
                })
                .await
                .map_err(database)??;
                publish(app, records);
                continue;
            }
            tokio::select! {_ = wake=>{},_ = tokio::time::sleep(std::time::Duration::from_millis(500))=>{}};
            continue;
        }
        if let Some(due) = value.spec.execution.next_run.filter(|due| *due > now()) {
            tokio::select! {_ = wake=>{},_ = tokio::time::sleep(std::time::Duration::from_millis(due.saturating_sub(now()).min(1000)))=>{}};
            continue;
        }
        let mut request = value.turn_request()?;
        let mut message = value.spec.message.clone();
        message["id"] = json!(if value.started == 0 {
            message["id"].as_str().unwrap_or("").to_owned()
        } else {
            uuid::Uuid::new_v4().to_string()
        });
        message["runId"] = json!(request.run_id);
        message["time"] = json!(now());
        message["blocks"] = json!([]);
        message["status"] = json!("thinking");
        crate::checkpoints::turns::rebind(&mut request, &message, None)?;
        value.run_id = Some(request.run_id.clone());
        value.spec.execution.next_run = None;
        let watch = Watch::new(request.cwd.clone()).await;
        value.baseline = crate::git_change_baseline(request.cwd.clone()).await.ok();
        files = value.baseline.as_ref().map(|_| (request.run_id.clone(), watch));
        value.started += 1;
        let revision = value.revision;
        let db = store.clone();
        let events = tauri::async_runtime::spawn_blocking(move || {
            db.execution_update(revision, value, Some(json!({"message":message})))
        })
        .await
        .map_err(database)??;
        if events.is_empty() {
            continue;
        }
        publish(app, events);
        let run = request.run_id.clone();
        let result = crate::run_agent(app.clone(), app.state::<crate::Hub>(), request, None).await;
        // A pause can arrive during launch registration. Recheck the durable
        // authority after registration so cancellation cannot be lost.
        let db = store.clone();
        let key = id.to_owned();
        let current = tauri::async_runtime::spawn_blocking(move || db.execution_get(&key))
            .await
            .map_err(database)??;
        if current
            .as_ref()
            .is_none_or(|v| v.cleared || v.spec.execution.status != "active" || v.restart_requested)
        {
            let _ = crate::stop_agent(app.clone(), run).await;
        }
        result?;
    }
}
pub(crate) fn file_delta(before: &Value, after: &Value) -> Vec<Value> {
    fn stamp(file: &Value) -> &Value {
        file.get("stamp")
            .or_else(|| file.get("fingerprint"))
            .unwrap_or(file)
    }
    let Some(before) = before["files"].as_array() else {
        return vec![];
    };
    let mut by_path = HashMap::with_capacity(before.len());
    for file in before {
        by_path.entry(&file["path"]).or_insert(file);
    }
    let mut files = vec![];
    for file in after["files"].as_array().into_iter().flatten() {
        if by_path
            .get(&file["path"])
            .is_some_and(|old| stamp(old) == stamp(file))
        {
            continue;
        }
        let mut file = file.clone();
        if let Some(v) = file.as_object_mut() {
            v.remove("stamp");
            v.remove("fingerprint");
        }
        files.push(file);
    }
    files
}

async fn capture_files(
    app: &AppHandle,
    store: &HostStore,
    value: &Workflow,
    published: &mut Option<Value>,
    since: std::time::Instant,
) {
    let Some(before) = value.baseline.as_ref() else {
        return;
    };
    let cwd = &value.spec.request.cwd;
    let Ok(after) = crate::git_changes_since(cwd.clone(), since).await else {
        return;
    };
    let _ = app.emit_to("main", "git-changes-observed", json!({"cwd":cwd}));
    let files = file_delta(before, &after);
    let data = json!({"runId":value.run_id,"files":files});
    if published.as_ref() == Some(&data) {
        return;
    }
    let db = store.clone();
    let id = value.spec.execution.id.clone();
    let session = value.spec.request.session_id.clone();
    if let Ok(Ok(record)) = tauri::async_runtime::spawn_blocking(move || {
        let sequence = db.append(&id, "execution.files", &data)?;
        Ok::<_, String>(StoredEvent {
            sequence,
            command_id: id,
            session_id: session,
            kind: "execution.files".into(),
            data,
            at: now(),
        })
    })
    .await
    {
        *published = Some(record.data.clone());
        publish(app, vec![record]);
    }
}

#[tauri::command]
pub async fn host_execution_start(
    app: AppHandle,
    state: tauri::State<'_, crate::Hub>,
    spec: Spec,
) -> Result<Value, String> {
    let store = state.host.clone();
    let (value, events) =
        tauri::async_runtime::spawn_blocking(move || store.execution_submit(spec))
            .await
            .map_err(database)??;
    let id = value.spec.execution.id.clone();
    publish(&app, events);
    start(app, id);
    Ok(value.view())
}
#[tauri::command]
pub async fn host_execution_list(
    app: AppHandle,
    state: tauri::State<'_, crate::Hub>,
) -> Result<Vec<Value>, String> {
    let store = state.host.clone();
    let file = state.file.clone();
    let (views, events) = tauri::async_runtime::spawn_blocking(move || {
        let snapshot = crate::host_snapshot::load_compact(&file, &store)?;
        let events = store.execution_reconcile_completed(&snapshot)?;
        Ok::<_, String>((store.execution_list()?.iter().map(Workflow::view).collect(), events))
    })
    .await
    .map_err(database)??;
    if !events.is_empty() { publish(&app, events); }
    Ok(views)
}
#[tauri::command]
pub async fn host_execution_control(
    app: AppHandle,
    state: tauri::State<'_, crate::Hub>,
    command_id: String,
    id: String,
    session_id: String,
    action: String,
) -> Result<Value, String> {
    let store = state.host.clone();
    let resume = action == "resume";
    let (value, events) = tauri::async_runtime::spawn_blocking(move || {
        store.execution_control(&command_id, &id, &session_id, &action)
    })
    .await
    .map_err(database)??;
    publish(&app, events);
    if !resume {
        if let Some(run) = value.run_id.clone() {
            crate::stop_agent(app.clone(), run).await?;
        }
    }
    start(app, value.spec.execution.id.clone());
    Ok(value.view())
}
#[tauri::command]
pub async fn host_execution_guide(
    app: AppHandle,
    state: tauri::State<'_, crate::Hub>,
    id: String,
    session_id: String,
    user: Value,
) -> Result<Option<Value>, String> {
    let store = state.host.clone();
    let key = id.clone();
    let session = session_id.clone();
    let message = user.clone();
    // Persist before steering. A lost IPC response can safely retry the same
    // message ID without delivering it to the CLI twice.
    let (value, events, accepted) = tauri::async_runtime::spawn_blocking(move || {
        store.execution_guide(&key, &session, message, true)
    })
    .await
    .map_err(database)??;
    if !accepted {
        return Ok(Some(value.view()));
    }
    if events.is_empty() {
        return Ok(None);
    }
    publish(&app, events);
    if let Some(run) = value.run_id {
        crate::stop_agent(app.clone(), run).await?;
    }
    start(app, id);
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn file_delta_preserves_first_match_order_and_legacy_fingerprints() {
        let before = json!({"files":[
            {"path":"a","fingerprint":"old"}, {"path":"a","stamp":"new"},
            {"path":"b","stamp":"same"}, {"path":"c","status":"D"}
        ]});
        let after = json!({"files":[
            {"path":"d","stamp":"new","status":"??"}, {"path":"c","status":"D"},
            {"path":"b","fingerprint":"same"}, {"path":"a","stamp":"new","status":"M"}
        ]});
        assert_eq!(
            file_delta(&before, &after),
            vec![
                json!({"path":"d","status":"??"}),
                json!({"path":"a","status":"M"})
            ]
        );
    }
    fn store() -> (std::path::PathBuf, HostStore) {
        let root = std::env::temp_dir().join(format!("lumo-execution-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root).unwrap();
        store.execution_schema().unwrap();
        (root, store)
    }
    fn spec() -> Spec {
        serde_json::from_value(json!({"execution":{"id":"goal","kind":"goal","objective":"实现并验证","status":"active","createdAt":1,"elapsedMs":0,"iterations":0},"request":{"runId":"first","sessionId":"s","agent":{"id":"codex","name":"Codex","protocol":"codex","command":"codex","args":[]},"cwd":"/tmp","prompt":"request","profile":null,"resumeId":null,"mcpServers":[{"name":"secret","env":{"TOKEN":"LOCAL_SECRET"}}]},"message":{"id":"reply","role":"assistant","runId":"first","executionId":"goal","blocks":[]}})).unwrap()
    }
    fn result(status: &str, text: &str) -> TurnResult {
        TurnResult {
            status: status.into(),
            text: text.into(),
            thread: Some("thread".into()),
            goal: None,
        }
    }
    #[test]
    fn successful_continuation_reconciles_failed_goal_once_with_native_proof() {
        let (root, store) = store();
        let (mut value, _) = store.execution_submit(spec()).unwrap();
        value.spec.execution.pause("error", Some("first attempt failed".into()));
        store.execution_update(value.revision, value, None).unwrap();
        let snapshot = json!({"sessions":[{"id":"s","messages":[{"role":"assistant","executionId":"goal","runId":"retry","status":"completed","blocks":[{"type":"text","text":"<lumo-goal>complete</lumo-goal>"}]}]}]});
        assert!(store.execution_reconcile_completed(&snapshot).unwrap().is_empty());
        store.claim("retry", "s", "agent.run", &json!({})).unwrap();
        store.record_agent_events(&[
            crate::types::AgentEvent { run_id:"retry".into(),session_id:"s".into(),kind:"text".into(),data:json!({"id":"answer","text":"Verified\n<lumo-goal>complete</lumo-goal>"}) },
            crate::types::AgentEvent { run_id:"retry".into(),session_id:"s".into(),kind:"done".into(),data:json!({"status":"completed"}) },
        ]).unwrap();
        let events = store.execution_reconcile_completed(&snapshot).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data["lifecycle"], "complete");
        assert!(events[0].data["execution"].is_null());
        assert_eq!(store.execution_get("goal").unwrap().unwrap().spec.execution.status, "complete");
        assert!(store.execution_reconcile_completed(&snapshot).unwrap().is_empty());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn execution_context_is_stable_across_live_and_cold_continuations() {
        for kind in ["goal", "loop"] {
            let (root, store) = store();
            let mut spec = spec();
            spec.execution.kind = kind.into();
            spec.execution.origin = Some("user".into());
            spec.request.instructions = "保留规则".into();
            spec.request.request_title = Some(true);
            spec.request.prompt = "既有背景".into();
            if kind == "goal" {
                spec.request.goal = Some(json!({"objective":spec.execution.objective}));
            }
            let (mut workflow, _) = store.execution_submit(spec).unwrap();
            let first = workflow.turn_request().unwrap();
            assert_eq!(first.request_title, Some(true));
            assert!(first.prompt.contains("既有背景"));
            assert!(first.instructions.starts_with("保留规则"));
            assert!(!first.instructions.contains("实现并验证"));
            assert!(!first.instructions.contains("第 1 次"));
            workflow.started = 1;
            workflow = advance(workflow, result("succeeded", "上轮已核实"));
            let latest = format!("优先修复开头{}末尾核验", "长".repeat(32_000));
            workflow.guidance.push(json!({"blocks":[{"type":"text","text":latest}]}));
            let resumed = workflow.turn_request().unwrap();
            assert_eq!(resumed.resume_id.as_deref(), Some("thread"));
            assert!(!resumed.prompt.contains("既有背景"));
            assert!(!resumed.prompt.contains("上轮已核实"));
            workflow.resume_id = None;
            workflow.spec.execution.origin = Some("user".into());
            let cold = workflow.turn_request().unwrap();
            assert!(cold.prompt.contains("既有背景"));
            assert!(cold.prompt.contains("上轮已核实"));
            for next in [&resumed, &cold] {
                assert_eq!(next.instructions, first.instructions);
                assert_eq!(next.request_title, None);
                assert!(next.prompt.ends_with(&latest));
            }
            for turn in [&first, &resumed, &cold] {
                assert_eq!(turn.prompt.matches("实现并验证").count(), 1);
                assert!(!turn.prompt.contains(workflow.spec.execution.instructions()));
            }
            if kind == "goal" {
                assert!(first.instructions.contains("<lumo-goal>complete</lumo-goal>"));
                assert_eq!(resumed.goal.unwrap()["origin"], "automatic");
                assert_eq!(cold.goal.unwrap()["origin"], "user");
            } else {
                assert!(first.prompt.contains("第 1 次"));
                assert!(resumed.prompt.contains("第 2 次"));
                assert!(cold.prompt.contains("第 2 次"));
                assert!(!cold.prompt.contains("第 1 次"));
            }
            drop(store);
            std::fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn sealed_session_cannot_start_a_delayed_workflow() {
        let (root, store) = store();
        store.seal_unaccepted_session("s").unwrap();
        assert!(store.execution_submit(spec()).is_err());
        assert!(store.execution_get("goal").unwrap().is_none());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn completed_and_cleared_workflows_have_distinct_durable_evidence() {
        let (root, store) = store();
        let (value, _) = store.execution_submit(spec()).unwrap();
        let finished = advance(value, result("succeeded", "<lumo-goal>complete</lumo-goal>"));
        store.execution_update(1, finished, None).unwrap();
        let complete = store.execution_get("goal").unwrap().unwrap().view();
        assert!(complete["execution"].is_null());
        assert_eq!(complete["lifecycle"], "complete");
        let mut next = spec(); next.execution.id = "loop".into(); next.execution.kind = "loop".into(); next.execution.interval_ms = Some(60000); next.message["executionId"] = json!("loop");
        store.execution_submit(next).unwrap();
        let (cleared, _) = store.execution_control("clear", "loop", "s", "clear").unwrap();
        assert_eq!(cleared.view()["lifecycle"], "cleared");
        assert!(cleared.view()["execution"].is_null());
        assert_eq!(store.get("loop").unwrap().unwrap().status, "cancelled");
        let reopened = HostStore::open(&root).unwrap();
        assert_eq!(reopened.execution_get("loop").unwrap().unwrap().view()["lifecycle"], "cleared");
        drop((reopened, store));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn submit_is_atomic_idempotent_and_does_not_expose_request_credentials() {
        let (root, store) = store();
        let (value, events) = store.execution_submit(spec()).unwrap();
        assert_eq!(events.len(), 1);
        assert!(value.spec.execution.host_managed);
        assert!(store.execution_submit(spec()).unwrap().1.is_empty());
        let mut changed = spec();
        changed.request.prompt = "different".into();
        assert!(store.execution_submit(changed).is_err());
        let mut another = spec();
        another.execution.id = "other".into();
        another.message["executionId"] = json!("other");
        assert!(store.execution_submit(another).is_err());
        assert!(!serde_json::to_string(&store.replay(0, None, 100).unwrap())
            .unwrap()
            .contains("LOCAL_SECRET"));
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn outbox_failure_rolls_back_state_and_receipt() {
        let (root, store) = store();
        store.connection().unwrap().execute_batch("CREATE TRIGGER fail BEFORE INSERT ON host_events BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        assert!(store.execution_submit(spec()).is_err());
        assert!(store.execution_get("goal").unwrap().is_none());
        assert!(store.get("goal").unwrap().is_none());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pause_wins_against_stale_completion_and_clear_cannot_be_reopened() {
        let (root, store) = store();
        let (value, _) = store.execution_submit(spec()).unwrap();
        let (paused, _) = store
            .execution_control("pause", "goal", "s", "pause")
            .unwrap();
        assert_eq!(paused.spec.execution.status, "paused");
        assert!(store
            .execution_update(
                value.revision,
                advance(
                    value,
                    result("succeeded", "<lumo-goal>complete</lumo-goal>")
                ),
                None
            )
            .unwrap()
            .is_empty());
        assert!(store
            .execution_control("pause", "goal", "s", "pause")
            .unwrap()
            .1
            .is_empty());
        assert!(store
            .execution_control("pause", "goal", "s", "resume")
            .is_err());
        assert!(store
            .execution_control("wrong", "goal", "elsewhere", "clear")
            .is_err());
        store
            .execution_control("clear", "goal", "s", "clear")
            .unwrap();
        assert!(store
            .execution_control("resume", "goal", "s", "resume")
            .is_err());
        assert!(store.execution_get("goal").unwrap().unwrap().cleared);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn restart_requires_explicit_resume_and_reconciles_completed_turn_once() {
        let (root, store) = store();
        let (mut value, _) = store.execution_submit(spec()).unwrap();
        value.run_id = Some("first".into());
        value.started = 1;
        store.execution_update(value.revision, value, None).unwrap();
        store.claim("first", "s", "agent.run", &json!({})).unwrap();
        store
            .record_agent_events(&[
                crate::types::AgentEvent {
                    run_id: "first".into(),
                    session_id: "s".into(),
                    kind: "text".into(),
                    data: json!({"id":"m","text":"done\n<lumo-goal>complete</lumo-goal>"}),
                },
                crate::types::AgentEvent {
                    run_id: "first".into(),
                    session_id: "s".into(),
                    kind: "done".into(),
                    data: json!({"status":"completed"}),
                },
            ])
            .unwrap();
        let reopened = HostStore::open(&root).unwrap();
        reopened.recover_interrupted().unwrap();
        assert_eq!(reopened.execution_recover().unwrap(), 1);
        assert_eq!(reopened.execution_recover().unwrap(), 0);
        let (paused, _) = reopened
            .execution_control("resume", "goal", "s", "resume")
            .unwrap();
        assert_eq!(paused.run_id.as_deref(), Some("first"));
        let finished = advance(paused, reopened.execution_result("first").unwrap().unwrap());
        assert_eq!(finished.spec.execution.status, "complete");
        assert_eq!(finished.spec.execution.iterations, 1);
        drop((reopened, store));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn unclaimed_or_interrupted_turn_uses_a_new_run_after_resume() {
        for claimed in [false, true] {
            let (root, store) = store();
            let (mut value, _) = store.execution_submit(spec()).unwrap();
            value.run_id = Some("first".into());
            value.started = 1;
            store.execution_update(value.revision, value, None).unwrap();
            if claimed {
                store.claim("first", "s", "agent.run", &json!({})).unwrap();
            }
            store.recover_interrupted().unwrap();
            store.execution_recover().unwrap();
            let (value, _) = store
                .execution_control("resume", "goal", "s", "resume")
                .unwrap();
            assert!(value.run_id.is_none());
            assert_eq!(value.started, 1);
            drop(store);
            std::fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn goal_control_only_accepts_final_markers_and_loops_wait_for_host_time() {
        let (root, store) = store();
        let (value, _) = store.execution_submit(spec()).unwrap();
        let continued = advance(
            value.clone(),
            result(
                "succeeded",
                "<lumo-goal>complete</lumo-goal>\nactually more work",
            ),
        );
        assert_eq!(continued.spec.execution.status, "active");
        assert_eq!(continued.resume_id.as_deref(), Some("thread"));
        let blocked = advance(
            value.clone(),
            result("succeeded", "explanation\n<lumo-goal>blocked</lumo-goal>"),
        );
        assert_eq!(blocked.spec.execution.status, "blocked");
        let mut native_blocked = result(
            "succeeded",
            "桌面端和 Android 已验收。\n\n阻塞原因：缺少 iOS 模拟器。\n\n<lumo-goal>blocked</lumo-goal>",
        );
        native_blocked.goal = Some("blocked".into());
        let blocked = advance(value.clone(), native_blocked);
        assert_eq!(blocked.view()["lifecycle"], "blocked");
        assert_eq!(blocked.view()["execution"]["detail"], "缺少 iOS 模拟器。");
        assert!(blocked.spec.execution.next_run.is_none());
        let completed = advance(
            value.clone(),
            result("succeeded", "所需验证已通过。\n<lumo-goal>complete</lumo-goal>"),
        );
        assert_eq!(completed.view()["lifecycle"], "complete");
        assert!(completed.view()["execution"].is_null());
        let mut looped = value;
        looped.spec.execution.kind = "loop".into();
        looped.spec.execution.interval_ms = Some(10000);
        let looped = advance(
            looped,
            result("succeeded", "<lumo-goal>complete</lumo-goal>"),
        );
        assert_eq!(looped.spec.execution.status, "active");
        assert!(looped.spec.execution.next_run.unwrap() >= now() + 9900);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn guidance_arriving_after_completion_can_be_sent_as_a_new_turn() {
        let (root, store) = store();
        let (value, _) = store.execution_submit(spec()).unwrap();
        let revision = value.revision;
        let finished = advance(value, result("succeeded", "<lumo-goal>complete</lumo-goal>"));
        store.execution_update(revision, finished, None).unwrap();
        let user = json!({"id":"late","role":"user","blocks":[{"type":"text","text":"新的补充"}]});
        let (finished, events, accepted) = store.execution_guide("goal", "s", user, true).unwrap();
        assert!(!accepted);
        assert!(events.is_empty());
        assert_eq!(finished.view()["lifecycle"], "complete");
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn guidance_and_future_permissions_are_durable_and_do_not_restart_twice() {
        let (root, store) = store();
        let (mut value, _) = store.execution_submit(spec()).unwrap();
        value.run_id = Some("first".into());
        store.execution_update(value.revision, value, None).unwrap();
        let user = json!({"id":"u","role":"user","blocks":[{"type":"text","text":"最新要求"}]});
        let (value, events, accepted) = store
            .execution_guide("goal", "s", user.clone(), true)
            .unwrap();
        assert!(accepted);
        assert_eq!(events.last().unwrap().kind, "execution.guidance");
        assert!(value.restart_requested);
        assert!(store
            .execution_guide("goal", "s", user, true)
            .unwrap()
            .1
            .is_empty());
        store
            .execution_permission("s", crate::types::PermissionMode::Ask)
            .unwrap();
        assert_eq!(
            store
                .execution_get("goal")
                .unwrap()
                .unwrap()
                .spec
                .request
                .permission_mode,
            crate::types::PermissionMode::Ask
        );
        let next = advance(value, result("cancelled", ""));
        assert_eq!(next.spec.execution.status, "active");
        assert!(!next.restart_requested);
        assert!(next.run_id.is_none());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
}
