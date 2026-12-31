//! Durable actual execution targets and immutable Git deliverables. All paths
//! are host-created, and source project files remain unchanged until finalize.
use super::{workcopy, *};
use std::{
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

pub const POLICY: &str = "git-task-isolated";

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub policy: String,
    pub source_root: String,
    pub base_commit: Option<String>,
    pub repository_id: Option<String>,
    #[serde(default)]
    pub target_ref: Option<String>,
    pub attempts: Vec<ExecutionTarget>,
    pub manifests: Vec<ArtifactManifest>,
    #[serde(default)]
    pub imports: Vec<ImportedArtifact>,
    #[serde(default)]
    pub remote_executions: Vec<RemoteExecution>,
    #[serde(default)]
    pub continuations: Vec<Continuation>,
    #[serde(default)]
    pub waiting_for_remote: bool,
    pub integration: Option<Integration>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionTarget {
    pub attempt_id: String,
    pub task_id: String,
    pub role_id: String,
    pub source_attempt_id: Option<String>,
    pub device_id: String,
    pub working_directory: String,
    pub workcopy_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub input_commit: String,
    pub input_manifest_ids: Vec<String>,
    pub context_sources: Vec<String>,
    pub state: String,
    pub result_status: Option<String>,
    pub created_at: u64,
    pub finished_at: Option<u64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestFile {
    pub path: String,
    pub object_id: Option<String>,
    pub mode: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactManifest {
    pub id: String,
    pub task_id: String,
    pub attempt_id: String,
    pub workcopy_id: String,
    pub input_commit: String,
    pub commit: String,
    pub tree: String,
    pub files: Vec<ManifestFile>,
    pub succeeded: bool,
    pub checkpoint: bool,
    pub created_at: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSource {
    #[serde(default)]
    pub device_task_id: Option<String>,
    pub device_id: String,
    pub workflow_id: String,
    pub task_id: String,
    pub attempt_id: String,
    pub session_id: String,
    pub local_task_id: String,
    pub local_attempt_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteExecution {
    pub local_task_id: String,
    pub local_attempt_id: String,
    pub device_task_id: String,
    pub device_id: String,
    pub remote_session_id: Option<String>,
    pub status: String,
    pub updated_at: u64,
    #[serde(default)]
    pub confirmation: Option<RemoteConfirmation>,
    #[serde(default)]
    pub confirmation_received_at: Option<u64>,
    #[serde(default)]
    pub disposition: Option<RemoteDisposition>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfirmation {
    pub task_id: String,
    pub session_id: String,
    pub terminal_state: String,
    pub quiescent: bool,
    pub receipt_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDisposition {
    pub action: String,
    pub reason: String,
    pub side_effects_checked: bool,
    pub command_id: String,
    pub continuation_task_id: Option<String>,
    pub at: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Continuation {
    pub task_id: String,
    pub device_task_id: String,
    pub source_local_attempt_id: String,
    pub reuse_manifest_ids: Vec<String>,
    pub command_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedArtifact {
    pub id: String,
    pub task_id: String,
    pub source: RemoteSource,
    pub manifest: ArtifactManifest,
    pub imported_at: u64,
    #[serde(default)]
    pub working_directory: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Integration {
    pub id: String,
    pub manifest_ids: Vec<String>,
    pub base_commit: String,
    pub commit: String,
    pub tree: String,
    pub working_directory: String,
    pub state: String,
    pub finalized_at: Option<u64>,
}

pub struct Prepared {
    pub target: ExecutionTarget,
    pub events: Vec<StoredEvent>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskGuidance {
    pub id: String,
    pub task_id: String,
    pub attempt_id: String,
    pub message: Value,
    pub state: String,
    pub delivered_attempt_id: Option<String>,
    pub created_at: u64,
}

pub fn guidance_text(message: &Value) -> String {
    message["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn supplement(
    store: &HostStore,
    command_id: &str,
    id: &str,
    session: &str,
    task_id: &str,
    attempt_id: &str,
    message: Value,
) -> Result<(Workflow, Vec<StoredEvent>), String> {
    valid(message["id"].as_str().unwrap_or(""), "补充消息标识")?;
    if message["role"] != "user"
        || message.to_string().len() > 1024 * 1024
        || guidance_text(&message).trim().is_empty()
    {
        return Err("任务补充消息内容无效或过大".into());
    }
    for attachment in message["attachments"].as_array().into_iter().flatten() {
        let _: crate::types::Attachment =
            serde_json::from_value(attachment.clone()).map_err(|_| "补充附件引用无效")?;
    }
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut value = read(&tx, id)?;
    if value.spec.session_id != session {
        return Err("补充目标不属于当前会话".into());
    }
    let payload =
        json!({"workflowId":id,"taskId":task_id,"attemptId":attempt_id,"message":message});
    if !command(
        &tx,
        command_id,
        session,
        "collaboration.supplement",
        &payload,
    )? {
        return Ok((value, vec![]));
    }
    if value.cleared
        || value.spec.team.status != "active"
        || !value
            .active
            .iter()
            .any(|a| a.run_id == attempt_id && a.task_id == task_id)
        || !value
            .spec
            .team
            .tasks
            .iter()
            .any(|t| t.id == task_id && t.status == "running")
    {
        return Err("目标执行已变化或不再活动，请重新定位当前任务后补充；未转成全局要求".into());
    }
    if value.task_guidance.len() >= 128 {
        return Err("本轮任务补充已达上限，请拆分为新工作流".into());
    }
    if let Some(existing) = value
        .task_guidance
        .iter()
        .find(|g| g.id == message["id"].as_str().unwrap())
    {
        if existing.task_id != task_id
            || existing.attempt_id != attempt_id
            || existing.message != message
        {
            return Err("补充消息标识已用于不同目标或内容".into());
        }
        return Ok((value, vec![]));
    }
    let guidance = TaskGuidance {
        id: message["id"].as_str().unwrap().into(),
        task_id: task_id.into(),
        attempt_id: attempt_id.into(),
        message: message.clone(),
        state: "queued".into(),
        delivered_attempt_id: None,
        created_at: now(),
    };
    value.task_guidance.push(guidance);
    value.last_review = None;
    let events = save(
        &tx,
        &mut value,
        Some((
            "team.guidance",
            json!({"message":message,"taskId":task_id,"attemptId":attempt_id,"scoped":true}),
        )),
    )?;
    tx.commit().map_err(database)?;
    Ok((value, events))
}

pub fn guidance_state(
    store: &HostStore,
    id: &str,
    guidance_id: &str,
    expected: &str,
    next: &str,
) -> Result<(bool, Vec<StoredEvent>), String> {
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut value = read(&tx, id)?;
    let Some(guidance) = value
        .task_guidance
        .iter_mut()
        .find(|g| g.id == guidance_id && g.state == expected)
    else {
        return Ok((false, vec![]));
    };
    if !value
        .active
        .iter()
        .any(|a| a.run_id == guidance.attempt_id && a.task_id == guidance.task_id)
    {
        return Ok((false, vec![]));
    }
    guidance.state = next.into();
    if next == "steered" {
        guidance.delivered_attempt_id = Some(guidance.attempt_id.clone());
    }
    let events = save(&tx, &mut value, None)?;
    tx.commit().map_err(database)?;
    Ok((true, events))
}

fn gate() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    static GATE: OnceLock<Mutex<()>> = OnceLock::new();
    GATE.get_or_init(Default::default)
        .lock()
        .map_err(|_| "协作工作副本锁不可用".into())
}

fn directory(store: &HostStore, id: &str) -> Result<PathBuf, String> {
    Ok(store
        .identity()
        .parent()
        .ok_or("协作存储位置无效")?
        .join("collaboration")
        .join(fingerprint(&json!(id))))
}

fn checkout_path(team_dir: &Path, key: &str) -> Result<PathBuf, String> {
    let legacy = team_dir.join(key);
    #[cfg(windows)]
    {
        // Every checkout key already hashes the workflow id. Avoid repeating its
        // 64-character directory in Git's worktree paths, but reuse a checkout
        // left by an older version (including an interrupted prepare).
        if !legacy
            .try_exists()
            .map_err(|_| "无法检查已有协作工作副本")?
        {
            return Ok(team_dir.parent().ok_or("协作存储位置无效")?.join(key));
        }
    }
    Ok(legacy)
}

pub fn new(spec: &Spec) -> Option<State> {
    (spec.workcopy_policy.as_deref() == Some(POLICY)).then(|| State {
        policy: POLICY.into(),
        source_root: spec.members[0].request.cwd.clone(),
        ..Default::default()
    })
}

pub fn task_root<'a>(value: &'a Workflow, task: &Task) -> &'a str {
    value
        .collaboration
        .as_ref()
        .and_then(|c| {
            c.attempts
                .iter()
                .rev()
                .find(|a| a.task_id == task.id)
                .map(|a| a.working_directory.as_str())
        })
        .unwrap_or(&value.spec.members[0].request.cwd)
}

pub fn actual_target<'a>(value: &'a Workflow, run: &str) -> Option<&'a ExecutionTarget> {
    value
        .collaboration
        .as_ref()?
        .attempts
        .iter()
        .find(|a| a.attempt_id == run)
}

pub fn remote_blocker(value: &Workflow) -> Option<String> {
    let state = value.collaboration.as_ref()?;
    for remote in &state.remote_executions {
        if remote.disposition.is_some() && ["error", "completed"].contains(&remote.status.as_str())
        {
            continue;
        }
        if remote.status != "completed" {
            return Some(format!(
                "远端任务 {} 的实际状态为 {}，请先核对执行与成果；不会提前确认整体交付",
                remote.device_task_id, remote.status
            ));
        }
        if !state.imports.iter().any(|i| {
            i.source.device_task_id.as_deref() == Some(remote.device_task_id.as_str())
                && i.source.device_id == remote.device_id
                && i.source.local_attempt_id == remote.local_attempt_id
                && i.manifest.succeeded
                && !i.manifest.checkpoint
        }) {
            return Some(format!(
                "远端任务 {} 已结束，但版本化成果尚未取回并校验，不能开始最终复核或合入",
                remote.device_task_id
            ));
        }
    }
    None
}

fn resume_remote_wait(value: &mut Workflow) {
    let waiting = value
        .collaboration
        .as_ref()
        .is_some_and(|c| c.waiting_for_remote);
    if waiting && remote_blocker(value).is_none() {
        if !value.cleared && value.spec.team.status == "waiting" {
            value.spec.team.status = "active".into();
            value.spec.team.detail = None;
        }
        if let Some(state) = &mut value.collaboration {
            state.waiting_for_remote = false;
        }
    }
}

fn import_is_active(state: &State, imported: &ImportedArtifact) -> bool {
    !state.remote_executions.iter().any(|remote| {
        imported.source.device_task_id.as_deref() == Some(remote.device_task_id.as_str())
            && remote.disposition.is_some()
    })
}

pub fn track_remote(
    store: &HostStore,
    id: &str,
    session: &str,
    mut remote: RemoteExecution,
) -> Result<(Workflow, Vec<StoredEvent>), String> {
    let _guard = gate()?;
    for identity in [
        &remote.local_task_id,
        &remote.local_attempt_id,
        &remote.device_task_id,
        &remote.device_id,
    ] {
        valid(identity, "远端执行标识")?;
    }
    if let Some(session) = &remote.remote_session_id {
        valid(session, "远端会话标识")?;
    }
    if ![
        "dispatching",
        "running",
        "approval",
        "completed",
        "error",
        "uncertain",
    ]
    .contains(&remote.status.as_str())
    {
        return Err("远端执行状态无效".into());
    }
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut current = read(&tx, id)?;
    if current.spec.session_id != session {
        return Err("远端执行不属于当前会话".into());
    }
    let state = current
        .collaboration
        .as_mut()
        .ok_or("此运行没有隔离执行记录")?;
    if state.base_commit.is_none() {
        // A source-only planning read need not reject the user's dirty
        // project. Admission of a remote writer does require a known clean
        // baseline, and this hook runs durably before the remote side effect.
        let root = workcopy::root(Path::new(&state.source_root))?;
        workcopy::clean(&root)?;
        let base = workcopy::head(&root)?;
        state.repository_id = Some(fingerprint(&json!(workcopy::git(
            &root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"]
        )?)));
        state.target_ref = workcopy::git(&root, &["symbolic-ref", "--quiet", "HEAD"]).ok();
        state.base_commit = Some(base.clone());
        workcopy::retain(&root, &format!("{}/base", fingerprint(&json!(id))), &base)?;
    }
    if !state
        .attempts
        .iter()
        .any(|a| a.attempt_id == remote.local_attempt_id && a.task_id == remote.local_task_id)
    {
        return Err("远端执行未关联本轮真实任务与执行尝试".into());
    }
    remote.updated_at = now();
    if let Some(confirmation) = &remote.confirmation {
        if confirmation.task_id != remote.device_task_id
            || remote.remote_session_id.as_deref() != Some(confirmation.session_id.as_str())
            || !["failed", "cancelled", "completed"].contains(&confirmation.terminal_state.as_str())
            || !confirmation.quiescent
            || confirmation.receipt_id.is_empty()
            || confirmation.receipt_id.len() > 200
        {
            return Err("远端终止核对回执与已登记任务不匹配".into());
        }
        if !["error", "completed"].contains(&remote.status.as_str()) {
            return Err("远端任务仍未结束，不能记录终止确认".into());
        }
        if (remote.status == "completed") != (confirmation.terminal_state == "completed") {
            return Err("远端状态与实际终止回执不一致，请重新核对原会话".into());
        }
        remote.confirmation_received_at = Some(now());
    }
    if let Some(existing) = state
        .remote_executions
        .iter_mut()
        .find(|r| r.device_task_id == remote.device_task_id)
    {
        if existing.local_task_id != remote.local_task_id
            || existing.local_attempt_id != remote.local_attempt_id
            || existing.device_id != remote.device_id
            || existing
                .remote_session_id
                .as_ref()
                .zip(remote.remote_session_id.as_ref())
                .is_some_and(|(a, b)| a != b)
        {
            return Err("远端任务身份已绑定不同来源，未替换旧执行".into());
        }
        if existing.status == "completed" && remote.status != "completed" {
            return Ok((current, vec![]));
        }
        if remote.remote_session_id.is_none() {
            remote.remote_session_id = existing.remote_session_id.clone();
        }
        remote.disposition = existing.disposition.clone();
        if remote.confirmation.is_none() {
            remote.confirmation = existing.confirmation.clone();
            remote.confirmation_received_at = existing.confirmation_received_at;
        }
        if existing.status == remote.status
            && existing.remote_session_id == remote.remote_session_id
            && json!(existing.confirmation) == json!(remote.confirmation)
            && existing.confirmation_received_at == remote.confirmation_received_at
        {
            return Ok((current, vec![]));
        }
        *existing = remote.clone();
    } else {
        if state.remote_executions.len() >= 512 {
            return Err("本轮远端执行数量已达上限".into());
        }
        state.remote_executions.push(remote.clone());
    }
    resume_remote_wait(&mut current);
    let events = save(&tx, &mut current, Some(("team.remote", json!(remote))))?;
    tx.commit().map_err(database)?;
    Ok((current, events))
}

fn confirmed_terminal(remote: &RemoteExecution) -> Result<(), String> {
    let confirmed = remote
        .confirmation
        .as_ref()
        .ok_or("请先从原电脑核对真实终止回执；离线或错误提示不等于执行已停止")?;
    if !confirmed.quiescent
        || confirmed.task_id != remote.device_task_id
        || remote.remote_session_id.as_deref() != Some(confirmed.session_id.as_str())
        || !["error", "completed"].contains(&remote.status.as_str())
    {
        return Err("原执行尚未确认停止，不能放弃或在本机重新执行".into());
    }
    if !remote
        .confirmation_received_at
        .is_some_and(|at| now().saturating_sub(at) <= 60000)
    {
        return Err("原执行核对回执已超过60秒，请重新核对后继续".into());
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveRemote {
    pub device_task_id: String,
    pub action: String,
    pub reason: String,
    pub side_effects_checked: bool,
    #[serde(default)]
    pub role_id: Option<String>,
    #[serde(default)]
    pub instruction: Option<String>,
    #[serde(default)]
    pub reuse_manifest_ids: Vec<String>,
}

pub fn resolve_remote(
    store: &HostStore,
    command_id: &str,
    id: &str,
    session: &str,
    request: ResolveRemote,
) -> Result<(Workflow, Vec<StoredEvent>), String> {
    let _guard = gate()?;
    if !["abandon", "reassign-local"].contains(&request.action.as_str())
        || request.reason.trim().is_empty()
        || request.reason.chars().count() > 1000
        || !request.side_effects_checked
        || request.reuse_manifest_ids.len() > 32
    {
        return Err("请明确选择放弃或本机接续、填写原因，并确认已核对外部副作用".into());
    }
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut value = read(&tx, id)?;
    if value.spec.session_id != session {
        return Err("远端执行不属于当前会话".into());
    }
    let payload = json!({"workflowId":id,"request":request});
    if !command(
        &tx,
        command_id,
        session,
        "collaboration.resolve_remote",
        &payload,
    )? {
        return Ok((value, vec![]));
    }
    if value.cleared {
        return Err("此工作流已清除，不能创建新的接续任务".into());
    }
    if !value.active.is_empty() {
        return Err("请先等待或暂停本机执行并收齐停止回执，再调整远端任务".into());
    }
    let state = value
        .collaboration
        .as_ref()
        .ok_or("此运行没有隔离协作记录")?;
    let remote = state
        .remote_executions
        .iter()
        .find(|r| r.device_task_id == request.device_task_id)
        .ok_or("远端任务不存在")?
        .clone();
    if remote.disposition.is_some() {
        return Err("此远端尝试已有明确处理记录，不能重复改派".into());
    }
    confirmed_terminal(&remote)?;
    let source_task = value
        .spec
        .team
        .tasks
        .iter()
        .find(|t| t.id == remote.local_task_id)
        .ok_or("来源任务不存在")?
        .clone();
    let continuation_task = if request.action == "reassign-local" {
        let role = request.role_id.as_deref().unwrap_or(&source_task.role_id);
        if !value.spec.members.iter().any(|m| m.id == role) {
            return Err("本次运行未准备该角色的执行配置，不能静默更换账号或模型".into());
        }
        let instruction = request
            .instruction
            .as_ref()
            .filter(|s| !s.trim().is_empty() && s.chars().count() <= 10000)
            .ok_or("请提供明确的本机接续范围与验收说明，不能自动重播原远端指令")?;
        let mut seen = HashSet::new();
        for manifest_id in &request.reuse_manifest_ids {
            if !seen.insert(manifest_id) {
                return Err("接续成果重复".into());
            }
            if !state.imports.iter().any(|i| {
                i.manifest.id == *manifest_id
                    && i.source.device_task_id.as_deref() == Some(remote.device_task_id.as_str())
                    && i.source.local_attempt_id == remote.local_attempt_id
            }) {
                return Err("指定阶段成果未从该远端任务取回并验证，不能承诺接续".into());
            }
        }
        let task_id = format!("continued-{}", uuid::Uuid::new_v4());
        let task=Task {stage:source_task.stage.clone(),id:task_id.clone(),title:format!("本机接续：{}",source_task.title).chars().take(200).collect(),
            instruction:format!("用户明确要求在本机接续已确认停止的远端任务 {}。处理原因：{}。\n本轮要求：{}\n仅复用宿主明确列出的阶段成果；未复用的部分需要按本轮要求重新实现，不假装远端环境或外部副作用已迁移。不得重新派发原远端任务。",remote.device_task_id,request.reason,instruction),
            role_id:role.into(),depends_on:vec![],handoff_from:vec![source_task.id.clone()],context_sources:vec![],access:"write".into(),paths:source_task.paths.clone(),phase:"work".into(),status:"pending".into(),message_id:None};
        validate_task(&task, &value.spec.members)?;
        Some(task)
    } else {
        if !request.reuse_manifest_ids.is_empty() {
            return Err("放弃远端任务不能同时将其未验收阶段成果加入交付".into());
        }
        None
    };
    let continuation_task_id = continuation_task.as_ref().map(|t| t.id.clone());
    let disposition = RemoteDisposition {
        action: request.action,
        reason: request.reason,
        side_effects_checked: true,
        command_id: command_id.into(),
        continuation_task_id: continuation_task_id.clone(),
        at: now(),
    };
    let state = value.collaboration.as_mut().unwrap();
    state
        .remote_executions
        .iter_mut()
        .find(|r| r.device_task_id == remote.device_task_id)
        .unwrap()
        .disposition = Some(disposition.clone());
    state.integration = None;
    if let Some(task_id) = &continuation_task_id {
        state.continuations.push(Continuation {
            task_id: task_id.clone(),
            device_task_id: remote.device_task_id.clone(),
            source_local_attempt_id: remote.local_attempt_id.clone(),
            reuse_manifest_ids: request.reuse_manifest_ids,
            command_id: command_id.into(),
        });
    }
    value.spec.team.revision += 1;
    value.last_review = None;
    if let Some(g) = &mut value.governance {
        g.coordinated_through = None;
        g.proposals.clear();
        if continuation_task_id.is_none() {
            g.proposals.push(json!({"from":"user","taskId":remote.local_task_id,"issue":"用户已明确放弃原远端尝试；原验收目标仍需重新判断和安排，不能把放弃当完成","disposition":disposition}));
        }
    }
    if let Some(next) = &continuation_task_id {
        for requirement in &mut value.requirements {
            if requirement.task_ids.contains(&remote.local_task_id)
                && !requirement.task_ids.contains(next)
            {
                requirement.task_ids.push(next.clone());
            }
        }
    }
    for task in &mut value.spec.team.tasks {
        if task.status == "pending"
            && ["review", "deliver", "coordinate"].contains(&task.phase.as_str())
        {
            task.status = "superseded".into();
        }
        if let Some(next) = &continuation_task_id {
            if task.status == "pending"
                && task.depends_on.contains(&remote.local_task_id)
                && !task.depends_on.contains(next)
            {
                task.depends_on.push(next.clone());
            }
        }
    }
    if let Some(task) = continuation_task {
        value.spec.team.tasks.push(task);
    }
    resume_remote_wait(&mut value);
    if value.spec.team.status == "complete" {
        value.spec.team.status = "paused".into();
        value.spec.team.detail =
            Some("协作安排已明确调整；请继续执行并重新验收新的组合成果".into());
    }
    let events = save(
        &tx,
        &mut value,
        Some((
            "team.remote.disposition",
            json!({"deviceTaskId":remote.device_task_id,"disposition":disposition}),
        )),
    )?;
    tx.commit().map_err(database)?;
    Ok((value, events))
}

pub fn prepare(store: &HostStore, id: &str, run: &str) -> Result<Option<Prepared>, String> {
    let _guard = gate()?;
    let value = get(store, id)?;
    let Some(mut state) = value.collaboration.clone() else {
        return Ok(None);
    };
    if state.attempts.len() >= 2048 {
        return Err("协作执行记录已达上限，请保留成果并在新会话继续".into());
    }
    let attempt = value
        .active
        .iter()
        .find(|a| a.run_id == run)
        .ok_or("执行已不再活动")?;
    if value.cleared || value.spec.team.status != "active" {
        return Err("团队已暂停，未准备新执行".into());
    }
    if let Some(target) = state.attempts.iter().find(|a| a.attempt_id == run) {
        return Ok(Some(Prepared {
            target: target.clone(),
            events: vec![],
        }));
    }
    let task = value
        .spec
        .team
        .tasks
        .iter()
        .find(|t| t.id == attempt.task_id)
        .ok_or("任务不存在")?;
    let source = if task.access == "read" && state.base_commit.is_none() {
        dunce::canonicalize(&state.source_root).map_err(|_| "只读项目目录不可访问")?
    } else {
        workcopy::root(Path::new(&state.source_root))?
    };
    if state.base_commit.is_none() {
        if let Some(expected) = &value.spec.expected_base_commit {
            if workcopy::head(&source)? != *expected {
                return Err("目标电脑代码输入版本与来源任务不同；请先同步明确版本后重试，未重置或修改目标项目".into());
            }
        }
    }
    let root = directory(store, id)?;
    if task.access == "read" && state.base_commit.is_none() {
        let target = ExecutionTarget {
            attempt_id: run.into(),
            task_id: task.id.clone(),
            role_id: task.role_id.clone(),
            source_attempt_id: None,
            device_id: "local".into(),
            working_directory: source.to_string_lossy().into(),
            workcopy_id: format!("source-readonly-{}", fingerprint(&json!([id, run]))),
            input_commit: match &value.spec.expected_base_commit {
                Some(expected) => expected.clone(), // Verified above, never optional.
                None => workcopy::readonly_head(&source)?,
            },
            input_manifest_ids: vec![],
            context_sources: task.context_sources.clone(),
            state: "prepared".into(),
            result_status: None,
            created_at: now(),
            finished_at: None,
        };
        let mut db = store.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database)?;
        let mut current = read(&tx, id)?;
        if current.cleared
            || current.spec.team.status != "active"
            || !current.active.iter().any(|a| a.run_id == run)
        {
            return Err("只读准备期间执行已停止，未启动任务".into());
        }
        current
            .collaboration
            .as_mut()
            .ok_or("协作策略已变化")?
            .attempts
            .push(target.clone());
        let events = save(
            &tx,
            &mut current,
            Some(("team.execution", json!({"runId":run,"target":target}))),
        )?;
        tx.commit().map_err(database)?;
        return Ok(Some(Prepared { target, events }));
    }
    let base = match &state.base_commit {
        Some(base) => base.clone(),
        None => {
            workcopy::clean(&source)?;
            let base = workcopy::head(&source)?;
            let common = workcopy::git(
                &source,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
            )?;
            state.repository_id = Some(fingerprint(&json!(common)));
            state.base_commit = Some(base.clone());
            state.target_ref = workcopy::git(&source, &["symbolic-ref", "--quiet", "HEAD"]).ok();
            workcopy::retain(&source, &format!("{}/base", fingerprint(&json!(id))), &base)?;
            base
        }
    };
    let source_attempt = state
        .attempts
        .iter()
        .rev()
        .find(|a| a.task_id == task.id && a.state == "finished");
    let mut manifests = Vec::new();
    if let Some(previous) = source_attempt {
        if let Some(manifest) = state
            .manifests
            .iter()
            .find(|m| m.attempt_id == previous.attempt_id)
        {
            manifests.push(manifest.clone());
        } else if !previous.workcopy_id.starts_with("source-readonly-") {
            return Err(
                "上次执行未形成可接续快照，请先检查保留的工作副本，不能静默丢弃阶段文件".into(),
            );
        }
    }
    let continuation = state.continuations.iter().find(|c| c.task_id == task.id);
    if source_attempt.is_none() {
        if let Some(continuation) = continuation {
            for manifest_id in &continuation.reuse_manifest_ids {
                let imported = state
                    .imports
                    .iter()
                    .find(|i| {
                        i.manifest.id == *manifest_id
                            && i.source.device_task_id.as_deref()
                                == Some(continuation.device_task_id.as_str())
                    })
                    .ok_or("接续指定的阶段成果尚未取回，未用空目录冒充接续")?;
                if !manifests.iter().any(|m| m.id == imported.manifest.id) {
                    manifests.push(imported.manifest.clone());
                }
            }
        }
    }
    // Work tasks receive only their actual dependency chain. Management,
    // review and delivery receive all completed work, never an active writer.
    let mut wanted: HashSet<String> = task.depends_on.iter().cloned().collect();
    let mut pending = task.depends_on.clone();
    while let Some(dependency) = pending.pop() {
        if let Some(prior) = value.spec.team.tasks.iter().find(|t| t.id == dependency) {
            for input in &prior.depends_on {
                if wanted.insert(input.clone()) {
                    pending.push(input.clone());
                }
            }
        }
    }
    for prior in &value.spec.team.tasks {
        if prior.id == task.id || prior.status != "completed" || prior.phase != "work" {
            continue;
        }
        if task.phase == "work" && !wanted.contains(&prior.id) {
            continue;
        }
        if let Some(manifest) = state
            .manifests
            .iter()
            .rev()
            .find(|m| m.task_id == prior.id && m.succeeded && !m.checkpoint)
        {
            if !manifests.iter().any(|m| m.id == manifest.id) {
                manifests.push(manifest.clone());
            }
        }
    }
    for imported in &state.imports {
        if !import_is_active(&state, imported) {
            continue;
        }
        if !imported.manifest.succeeded || imported.manifest.checkpoint {
            continue;
        }
        if task.phase == "work"
            && imported.task_id != task.id
            && !wanted.contains(&imported.task_id)
        {
            continue;
        }
        if !manifests.iter().any(|m| m.id == imported.manifest.id) {
            manifests.push(imported.manifest.clone());
        }
    }
    let commits = manifests
        .iter()
        .map(|m| m.commit.clone())
        .collect::<Vec<_>>();
    let input = workcopy::merge(&source, &base, &commits)?;
    let workcopy_id = format!("workcopy-{}", fingerprint(&json!([id, run])));
    let cwd = checkout_path(&root, &workcopy_id)?;
    workcopy::create(&source, &cwd, &input)?;
    let mut context_sources = task.context_sources.clone();
    context_sources.extend(manifests.iter().map(|m| format!("artifact:{}", m.id)));
    let target = ExecutionTarget {
        attempt_id: run.into(),
        task_id: task.id.clone(),
        role_id: task.role_id.clone(),
        source_attempt_id: source_attempt
            .map(|a| a.attempt_id.clone())
            .or_else(|| continuation.map(|c| c.source_local_attempt_id.clone())),
        device_id: "local".into(),
        working_directory: cwd.to_string_lossy().into(),
        workcopy_id,
        input_commit: input,
        input_manifest_ids: manifests.iter().map(|m| m.id.clone()).collect(),
        context_sources,
        state: "prepared".into(),
        result_status: None,
        created_at: now(),
        finished_at: None,
    };
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut current = read(&tx, id)?;
    if current.cleared
        || current.spec.team.status != "active"
        || !current.active.iter().any(|a| a.run_id == run)
    {
        return Err("准备期间执行已停止，工作副本已保留且不会启动".into());
    }
    let current_state = current
        .collaboration
        .as_mut()
        .ok_or("协作工作副本策略已变化")?;
    // CLI completion can be reconciled while Git prepares this independent
    // copy. Preserve its latest receipt instead of overwriting the whole state
    // with the earlier filesystem preparation snapshot.
    current_state.base_commit = state.base_commit;
    current_state.repository_id = state.repository_id;
    current_state.target_ref = state.target_ref;
    current_state.attempts.push(target.clone());
    if let Some(task) = current
        .spec
        .team
        .tasks
        .iter_mut()
        .find(|t| t.id == target.task_id)
    {
        task.context_sources = target.context_sources.clone();
    }
    let message_id = current
        .active
        .iter()
        .find(|a| a.run_id == run)
        .unwrap()
        .message_id
        .clone();
    let events = save(
        &tx,
        &mut current,
        Some((
            "team.execution",
            json!({
                "runId":run,"messageId":message_id,"target":target
            }),
        )),
    )?;
    tx.commit().map_err(database)?;
    Ok(Some(Prepared { target, events }))
}

pub fn capture(
    store: &HostStore,
    id: &str,
    run: &str,
    result: &TurnResult,
) -> Result<Vec<StoredEvent>, String> {
    let _guard = gate()?;
    let value = get(store, id)?;
    let Some(state) = &value.collaboration else {
        return Ok(vec![]);
    };
    let Some(target) = actual_target(&value, run) else {
        return Ok(vec![]);
    };
    if target.workcopy_id.starts_with("source-readonly-") {
        return Ok(vec![]);
    }
    if state.manifests.iter().any(|m| m.attempt_id == run) {
        return Ok(vec![]);
    }
    let task = value
        .spec
        .team
        .tasks
        .iter()
        .find(|t| t.id == target.task_id)
        .ok_or("任务不存在")?;
    let cwd = Path::new(&target.working_directory);
    let (commit, tree) = if task.access == "write" {
        workcopy::snapshot(
            cwd,
            &target.input_commit,
            &directory(store, id)?.join("scratch"),
        )?
    } else {
        // A review validates its immutable input, not new source edits made
        // during testing. Untracked evidence is allowed, tracked edits are not.
        if !workcopy::git(cwd, &["diff", "--name-only", &target.input_commit, "--"])?.is_empty() {
            return Err("只读执行改变了受验收文件，不能以原快照确认成果".into());
        }
        // Include new evidence files in a separate immutable output snapshot;
        // the acceptance still identifies input_commit as the reviewed code.
        workcopy::snapshot(
            cwd,
            &target.input_commit,
            &directory(store, id)?.join("scratch"),
        )?
    };
    workcopy::retain(
        Path::new(&state.source_root),
        &format!("{}/{}", fingerprint(&json!(id)), fingerprint(&json!(run))),
        &commit,
    )?;
    let files = manifest_files(cwd, &target.input_commit, &commit)?;
    let checkpoint = result.status == "succeeded"
        && (value.task_guidance.iter().any(|g| {
            g.task_id == task.id
                && g.attempt_id == run
                && ["queued", "steering", "delivery-uncertain"].contains(&g.state.as_str())
        }) || (value
            .active
            .iter()
            .any(|a| a.run_id == run && a.checkpoint_revision.is_some())
            && result
                .text
                .contains("<lumo-checkpoint>partial</lumo-checkpoint>")));
    let manifest = ArtifactManifest {
        id: format!(
            "artifact-{}",
            fingerprint(&json!([id, run, &target.input_commit, &commit, &tree]))
        ),
        task_id: target.task_id.clone(),
        attempt_id: run.into(),
        workcopy_id: target.workcopy_id.clone(),
        input_commit: target.input_commit.clone(),
        commit,
        tree,
        files,
        succeeded: result.status == "succeeded" && !checkpoint,
        checkpoint,
        created_at: now(),
    };
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut current = read(&tx, id)?;
    if !current.active.iter().any(|a| a.run_id == run) {
        return Ok(vec![]);
    }
    let state = current.collaboration.as_mut().ok_or("协作记录丢失")?;
    let record = state
        .attempts
        .iter_mut()
        .find(|a| a.attempt_id == run)
        .ok_or("执行目标记录丢失")?;
    record.state = "finished".into();
    record.result_status = Some(result.status.clone());
    record.finished_at = Some(now());
    state.manifests.push(manifest.clone());
    // A newly captured write makes an older integration a historical record.
    if task.access == "write" {
        state.integration = None;
    }
    let events = save(
        &tx,
        &mut current,
        Some(("team.artifact", json!({"runId":run,"manifest":manifest}))),
    )?;
    tx.commit().map_err(database)?;
    Ok(events)
}

pub fn prepare_integration(
    store: &HostStore,
    id: &str,
    session: &str,
) -> Result<(Workflow, Vec<StoredEvent>), String> {
    let _guard = gate()?;
    let value = get(store, id)?;
    if value.spec.session_id != session {
        return Err("协作任务不属于当前会话".into());
    }
    if !value.active.is_empty() {
        return Err("请等待或停止当前执行并核对结果后整合成果".into());
    }
    let state = value
        .collaboration
        .as_ref()
        .ok_or("此运行未启用任务工作副本隔离")?;
    let base = state.base_commit.as_ref().ok_or("尚无可整合的代码基线")?;
    let mut manifests = Vec::new();
    for task in &value.spec.team.tasks {
        if task.phase != "work" || task.status != "completed" {
            continue;
        }
        if let Some(manifest) = state
            .manifests
            .iter()
            .rev()
            .find(|m| m.task_id == task.id && m.succeeded && !m.checkpoint)
        {
            manifests.push(manifest.clone());
        }
    }
    for imported in &state.imports {
        if !import_is_active(state, imported) {
            continue;
        }
        if imported.manifest.succeeded
            && !imported.manifest.checkpoint
            && !manifests.iter().any(|m| m.id == imported.manifest.id)
        {
            manifests.push(imported.manifest.clone());
        }
    }
    let source = Path::new(&state.source_root);
    let manifest_ids = manifests.iter().map(|m| m.id.clone()).collect::<Vec<_>>();
    if let Some(existing) = &state.integration {
        if existing.manifest_ids == manifest_ids {
            return Ok((value, vec![]));
        }
    }
    let commit = workcopy::merge(
        source,
        base,
        &manifests
            .iter()
            .map(|m| m.commit.clone())
            .collect::<Vec<_>>(),
    )?;
    let integration_id = format!(
        "integration-{}",
        fingerprint(&json!([id, &manifest_ids, &commit]))
    );
    let path = checkout_path(&directory(store, id)?, &integration_id)?;
    workcopy::create(source, &path, &commit)?;
    let integration = Integration {
        id: integration_id,
        manifest_ids,
        base_commit: base.clone(),
        tree: workcopy::git(source, &["rev-parse", &format!("{commit}^{{tree}}")])?,
        commit,
        working_directory: path.to_string_lossy().into(),
        state: "prepared".into(),
        finalized_at: None,
    };
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut current = read(&tx, id)?;
    if !current.active.is_empty() || current.spec.team.revision != value.spec.team.revision {
        return Err("整合准备期间任务发生变化，请重新核对成果".into());
    }
    current
        .collaboration
        .as_mut()
        .ok_or("协作记录丢失")?
        .integration = Some(integration.clone());
    let events = save(
        &tx,
        &mut current,
        Some(("team.integration", json!(integration))),
    )?;
    tx.commit().map_err(database)?;
    Ok((current, events))
}

pub fn finalize(
    store: &HostStore,
    command_id: &str,
    id: &str,
    session: &str,
    integration_id: &str,
) -> Result<(Workflow, Vec<StoredEvent>), String> {
    let _guard = gate()?;
    let value = get(store, id)?;
    if value.spec.session_id != session {
        return Err("协作任务不属于当前会话".into());
    }
    if !value.active.is_empty() {
        return Err("当前仍有执行，不能合入正在变化的成果".into());
    }
    if let Some(blocker) = remote_blocker(&value) {
        return Err(blocker);
    }
    let state = value.collaboration.as_ref().ok_or("此运行没有隔离成果")?;
    let integration = state
        .integration
        .as_ref()
        .filter(|i| i.id == integration_id)
        .ok_or("整合版本已失效，请重新准备")?;
    if integration.state == "finalized" {
        return Ok((value, vec![]));
    }
    let receipt = value
        .last_review
        .as_ref()
        .filter(|r| r.verdict == "pass" && r.snapshot == review::snapshot(&value))
        .ok_or("当前成果尚未通过独立复核，不能合入")?;
    let reviewed = state.attempts.iter().rev().find(|a| {
        value
            .spec
            .team
            .tasks
            .iter()
            .any(|t| t.id == a.task_id && t.phase == "review" && t.status == "completed")
    });
    let reviewed = reviewed.ok_or("缺少当前组合版本的实际复核执行")?;
    let reviewed_tree = workcopy::git(
        Path::new(&state.source_root),
        &["rev-parse", &format!("{}^{{tree}}", reviewed.input_commit)],
    )?;
    if reviewed_tree != integration.tree {
        return Err("复核输入与临时整合成果不同，必须重新验收该组合版本".into());
    }
    workcopy::clean(Path::new(&integration.working_directory))?;
    let source = Path::new(&state.source_root);
    let common = workcopy::git(
        source,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    let _writer = crate::git_writer::writer(&common).blocking_lock();
    workcopy::clean(source)?;
    if workcopy::head(source)? != integration.base_commit {
        return Err("目标分支基线已变化，旧验收不能直接合入".into());
    }
    let branch = workcopy::git(source, &["symbolic-ref", "--quiet", "HEAD"])?;
    if state.target_ref.as_deref() != Some(branch.as_str()) {
        return Err("目标分支与本轮派发时不同，必须重新核对目标后再合入".into());
    }
    let request = json!({"workflowId":id,"integrationId":integration_id,"commit":integration.commit,"expectedHead":integration.base_commit,"branch":branch,"reviewSnapshot":receipt.snapshot});
    match store.claim(command_id, session, "collaboration.finalize", &request)? {
        crate::host_store::Claim::Existing(previous) if previous.status == "succeeded" => {
            return Ok((get(store, id)?, vec![]))
        }
        crate::host_store::Claim::Existing(_) => {
            return Err("合入回执待核对，请检查原命令；不会重复执行".into())
        }
        crate::host_store::Claim::New(_) => {}
    }
    store.transition(command_id,"running",&json!({"integrationId":integration_id,"expectedHead":integration.base_commit,"commit":integration.commit,"branch":branch}))?;
    if let Err(error) = workcopy::git(
        source,
        &["merge", "--ff-only", "--no-edit", "--", &integration.commit],
    ) {
        let _ = store.transition(
            command_id,
            "failed",
            &json!({"error":error,"reconcileRequired":true}),
        );
        return Err(error);
    }
    if workcopy::head(source)? != integration.commit {
        return Err("合入结果待核对，未生成成功回执".into());
    }
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut current = read(&tx, id)?;
    let record = current
        .collaboration
        .as_mut()
        .and_then(|c| c.integration.as_mut())
        .filter(|i| i.id == integration_id)
        .ok_or("合入现场记录已变化，请核对原命令")?;
    record.state = "finalized".into();
    record.finalized_at = Some(now());
    let data = json!(record);
    let events = save(&tx, &mut current, Some(("team.integration", data)))?;
    tx.commit().map_err(database)?;
    store.transition(
        command_id,
        "succeeded",
        &json!({"integrationId":integration_id,"commit":integration.commit}),
    )?;
    Ok((current, events))
}

pub fn reconcile_finalization(
    store: &HostStore,
    command_id: &str,
    id: &str,
    session: &str,
    integration_id: &str,
) -> Result<(Workflow, Vec<StoredEvent>, bool), String> {
    let _guard = gate()?;
    let value = get(store, id)?;
    if value.spec.session_id != session {
        return Err("协作任务不属于当前会话".into());
    }
    let receipt = store
        .get(command_id)?
        .ok_or("原合入命令不存在；未重新执行")?;
    if receipt.session_id != session
        || receipt.kind != "collaboration.finalize"
        || receipt.result["integrationId"] != integration_id
    {
        return Err("原合入命令与当前成果不匹配".into());
    }
    if receipt.status == "succeeded" {
        return Ok((value, vec![], true));
    }
    let state = value.collaboration.as_ref().ok_or("成果记录不存在")?;
    let integration = state
        .integration
        .as_ref()
        .filter(|i| i.id == integration_id)
        .ok_or("当前整合记录已变化，请检查原现场")?;
    let source = Path::new(&state.source_root);
    let actual_head = workcopy::head(source)?;
    let actual_branch = workcopy::git(source, &["symbolic-ref", "--quiet", "HEAD"])?;
    if actual_head != integration.commit || receipt.result["branch"] != actual_branch {
        return Ok((value, vec![], false));
    }
    workcopy::clean(source)?;
    let commit = integration.commit.clone();
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut current = read(&tx, id)?;
    let record = current
        .collaboration
        .as_mut()
        .and_then(|c| c.integration.as_mut())
        .filter(|i| i.id == integration_id)
        .ok_or("整合记录已变化")?;
    record.state = "finalized".into();
    record.finalized_at = Some(now());
    let data = json!(record);
    let events = save(&tx, &mut current, Some(("team.integration", data)))?;
    tx.commit().map_err(database)?;
    // Failed commands remain failed; a separate reconciliation event records
    // the observed success without changing their original error receipt.
    if ["accepted", "running"].contains(&receipt.status.as_str()) {
        if receipt.status == "accepted" {
            store.transition(command_id, "running", &receipt.result)?;
        }
        store.transition(
            command_id,
            "succeeded",
            &json!({"integrationId":integration_id,"commit":commit,"reconciled":true}),
        )?;
    }
    Ok((current, events, true))
}

const MAX_BUNDLE: usize = 20 * 1024 * 1024;

pub fn export_bundle(
    store: &HostStore,
    id: &str,
    session: &str,
    manifest_id: &str,
) -> Result<Value, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let _guard = gate()?;
    let value = get(store, id)?;
    if value.spec.session_id != session {
        return Err("成果不属于当前会话".into());
    }
    let state = value
        .collaboration
        .as_ref()
        .ok_or("此运行没有版本化协作成果")?;
    let manifest = state
        .manifests
        .iter()
        .find(|m| m.id == manifest_id)
        .ok_or("版本化成果不存在")?;
    let root = directory(store, id)?.join("transfer");
    std::fs::create_dir_all(&root).map_err(|_| "无法建立成果传输目录")?;
    let path = root.join(format!("{}.bundle", uuid::Uuid::new_v4()));
    let source = Path::new(&state.source_root);
    // Git for Windows can stat the full loose-ref path during bundle creation
    // even with core.longpaths enabled. Keep both identities in one full key.
    #[cfg(windows)]
    let reference = format!(
        "refs/lumo/export/{}",
        fingerprint(&json!([id, manifest_id]))
    );
    #[cfg(not(windows))]
    let reference = format!(
        "refs/lumo/collaboration/{}/export-{}",
        fingerprint(&json!(id)),
        fingerprint(&json!(manifest_id))
    );
    workcopy::git(source, &["update-ref", &reference, &manifest.commit])?;
    let result = (|| {
        workcopy::git(
            source,
            &[
                "bundle",
                "create",
                path.to_str().ok_or("成果路径无效")?,
                &reference,
                &format!("^{}", manifest.input_commit),
            ],
        )?;
        let size = std::fs::metadata(&path)
            .map_err(|_| "成果包不可访问")?
            .len();
        if size > MAX_BUNDLE as u64 {
            return Err("成果包超过20MiB，请拆分成果后取回".into());
        }
        let bytes = std::fs::read(&path).map_err(|_| "成果包读取失败")?;
        Ok(json!({"manifest":manifest,"bundleBase64":STANDARD.encode(bytes)}))
    })();
    let _ = std::fs::remove_file(&path);
    result
}

pub fn import_bundle(
    store: &HostStore,
    command_id: &str,
    id: &str,
    session: &str,
    source: RemoteSource,
    manifest: ArtifactManifest,
    bundle_base64: &str,
) -> Result<(Workflow, Vec<StoredEvent>), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let _guard = gate()?;
    for identity in [
        &source.device_id,
        &source.workflow_id,
        &source.task_id,
        &source.attempt_id,
        &source.session_id,
        &source.local_task_id,
        &source.local_attempt_id,
    ] {
        valid(identity, "成果来源标识")?;
    }
    let hash_valid =
        |s: &str| (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_hexdigit());
    if manifest.task_id != source.task_id
        || manifest.attempt_id != source.attempt_id
        || !hash_valid(&manifest.input_commit)
        || !hash_valid(&manifest.commit)
        || !hash_valid(&manifest.tree)
        || manifest.files.len() > 2048
        || manifest.id
            != format!(
                "artifact-{}",
                fingerprint(&json!([
                    &source.workflow_id,
                    &source.attempt_id,
                    &manifest.input_commit,
                    &manifest.commit,
                    &manifest.tree
                ]))
            )
    {
        return Err("成果清单与远端执行身份或版本不匹配".into());
    }
    if bundle_base64.len() > ((MAX_BUNDLE + 2) / 3) * 4 {
        return Err("成果包超过20MiB传输上限".into());
    }
    let bytes = STANDARD
        .decode(bundle_base64)
        .map_err(|_| "成果包编码无效")?;
    if bytes.len() > MAX_BUNDLE {
        return Err("成果包超过20MiB传输上限".into());
    }
    let value = get(store, id)?;
    if value.spec.session_id != session {
        return Err("成果不属于当前会话".into());
    }
    if value.cleared {
        return Err("此工作流已清除，不能接收新的执行成果；原成果仍可查看".into());
    }
    let state = value
        .collaboration
        .as_ref()
        .ok_or("此运行未启用版本化成果接收")?;
    if !state
        .attempts
        .iter()
        .any(|a| a.attempt_id == source.local_attempt_id && a.task_id == source.local_task_id)
    {
        return Err("成果未关联当前工作流的实际来源任务与执行".into());
    }
    if let Some(device_task_id) = &source.device_task_id {
        if !state.remote_executions.iter().any(|r| {
            r.device_task_id == *device_task_id
                && r.device_id == source.device_id
                && r.local_task_id == source.local_task_id
                && r.local_attempt_id == source.local_attempt_id
                && r.remote_session_id
                    .as_ref()
                    .is_none_or(|s| *s == source.session_id)
        }) {
            return Err("远端成果与已登记派发身份不一致".into());
        }
    }
    let import_id = format!(
        "import-{}",
        fingerprint(&json!([
            id,
            &source.device_id,
            &source.workflow_id,
            &source.attempt_id,
            &source.local_task_id,
            &source.local_attempt_id,
            &manifest.id
        ]))
    );
    if let Some(existing) = state.imports.iter().find(|m| m.id == import_id) {
        if json!(existing.manifest) != json!(manifest) || json!(existing.source) != json!(source) {
            return Err("同一远端成果身份返回了不同清单，未替换已接收成果".into());
        }
        return Ok((value, vec![]));
    }
    if state.imports.len() >= 512 {
        return Err("本轮远端成果已达上限，请拆分任务".into());
    }
    let original = workcopy::root(Path::new(&state.source_root))?;
    let base = state
        .base_commit
        .as_ref()
        .ok_or("当前工作流尚未建立明确代码基线")?;
    workcopy::git(
        &original,
        &[
            "cat-file",
            "-e",
            &format!("{}^{{commit}}", manifest.input_commit),
        ],
    )
    .map_err(|_| "本机缺少远端成果的输入基线，请先核对同一仓库与依赖版本")?;
    workcopy::git(
        &original,
        &["merge-base", "--is-ancestor", base, &manifest.input_commit],
    )
    .map_err(|_| "远端成果不属于本轮代码基线，未接受或写入工作区")?;
    let request = json!({"workflowId":id,"source":source,"manifest":manifest,"bundleDigest":fingerprint(&json!(bundle_base64))});
    match store.claim(command_id, session, "collaboration.import", &request)? {
        crate::host_store::Claim::Existing(receipt) if receipt.status == "succeeded" => {
            return Ok((get(store, id)?, vec![]))
        }
        crate::host_store::Claim::Existing(_) => {
            return Err("该成果取回命令需要核对原回执，未重复接收".into())
        }
        crate::host_store::Claim::New(_) => {}
    }
    store.transition(
        command_id,
        "running",
        &json!({"importId":import_id,"manifestId":manifest.id}),
    )?;
    let root = directory(store, id)?.join("transfer");
    std::fs::create_dir_all(&root).map_err(|_| "无法建立成果接收目录")?;
    let path = root.join(format!("{}.bundle", uuid::Uuid::new_v4()));
    let importing = (|| {
        workcopy::write_file(&path, &bytes)?;
        let bundle_path = path.to_str().ok_or("成果路径无效")?;
        workcopy::git(&original, &["bundle", "verify", bundle_path])?;
        let heads = workcopy::git(&original, &["bundle", "list-heads", bundle_path])?;
        if !heads
            .lines()
            .any(|line| line.split_whitespace().next() == Some(manifest.commit.as_str()))
        {
            return Err("成果包不包含清单声明的输出版本".into());
        }
        workcopy::git(&original, &["bundle", "unbundle", bundle_path])?;
        workcopy::git(
            &original,
            &[
                "merge-base",
                "--is-ancestor",
                &manifest.input_commit,
                &manifest.commit,
            ],
        )?;
        let actual_tree = workcopy::git(
            &original,
            &["rev-parse", &format!("{}^{{tree}}", manifest.commit)],
        )?;
        if actual_tree != manifest.tree {
            return Err("成果树校验失败，未接受文件".into());
        }
        let actual = manifest_files(&original, &manifest.input_commit, &manifest.commit)?;
        if json!(actual) != json!(manifest.files) {
            return Err("成果文件摘要与Git对象不匹配，未接受不完整清单".into());
        }
        workcopy::retain(
            &original,
            &format!("{}/{}", fingerprint(&json!(id)), import_id),
            &manifest.commit,
        )?;
        Ok::<_, String>(())
    })();
    let _ = std::fs::remove_file(&path);
    if let Err(error) = importing {
        let _ = store.transition(
            command_id,
            "failed",
            &json!({"error":error,"sourceFilesChanged":false}),
        );
        return Err(error);
    }
    let imported_path = checkout_path(&directory(store, id)?, &import_id)?;
    workcopy::create(&original, &imported_path, &manifest.commit)?;
    let imported = ImportedArtifact {
        id: import_id.clone(),
        task_id: source.local_task_id.clone(),
        source,
        manifest,
        imported_at: now(),
        working_directory: imported_path.to_string_lossy().into(),
    };
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut current = read(&tx, id)?;
    let state = current.collaboration.as_mut().ok_or("协作记录丢失")?;
    if !state.imports.iter().any(|m| m.id == import_id) {
        state.imports.push(imported.clone());
    }
    state.integration = None;
    current.last_review = None;
    if let Some(g) = &mut current.governance {
        g.coordinated_through = None;
    }
    resume_remote_wait(&mut current);
    // Imports do not mark a local task complete. If the old workflow had
    // delivered, the user-visible import opens a new review of the new facts.
    if current.spec.team.status == "complete" && !current.spec.team.directed {
        current.spec.team.status = "active".into();
        current.spec.team.detail = Some("新远端成果已取回，需对新的组合版本重新复核".into());
        coordinator(
            &mut current,
            "review",
            "核验刚取回的远端成果与本机组合版本，再确认交付".into(),
        );
    } else if current.spec.team.status == "complete" {
        current.spec.team.status = "waiting".into();
        current.spec.team.detail =
            Some("远端成果已取回；直接指派的运行需要明确安排组合验收后才能合入".into());
    }
    let events = save(
        &tx,
        &mut current,
        Some(("team.artifact.imported", json!(imported))),
    )?;
    tx.commit().map_err(database)?;
    store.transition(command_id, "succeeded", &json!({"importId":import_id}))?;
    Ok((current, events))
}

fn manifest_files(cwd: &Path, input: &str, commit: &str) -> Result<Vec<ManifestFile>, String> {
    let changed = workcopy::git(
        cwd,
        &[
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "-r",
            "-z",
            input,
            commit,
        ],
    )?;
    let entries = workcopy::git(cwd, &["ls-tree", "-r", "-z", commit])?;
    let mut files = Vec::new();
    for path in changed.split('\0').filter(|p| !p.is_empty()) {
        let entry = entries
            .split('\0')
            .filter_map(|line| line.split_once('\t'))
            .find(|(_, name)| *name == path)
            .map(|(metadata, _)| metadata.split_whitespace().collect::<Vec<_>>());
        files.push(ManifestFile {
            path: path.into(),
            object_id: entry.as_ref().and_then(|p| p.get(2)).map(|s| (*s).into()),
            mode: entry.as_ref().and_then(|p| p.first()).map(|s| (*s).into()),
        });
        if files.len() > 2048 {
            return Err("成果文件超过2048项，请拆分任务".into());
        }
    }
    Ok(files)
}

pub fn immutable_diff(
    store: &HostStore,
    id: &str,
    session: &str,
    manifest_id: &str,
    path: Option<&str>,
    offset: usize,
) -> Result<Value, String> {
    let value = get(store, id)?;
    if value.spec.session_id != session {
        return Err("成果不属于当前会话".into());
    }
    let state = value.collaboration.as_ref().ok_or("此运行没有不可变成果")?;
    let manifest = state
        .manifests
        .iter()
        .find(|m| m.id == manifest_id)
        .or_else(|| {
            state
                .imports
                .iter()
                .find(|m| m.manifest.id == manifest_id || m.id == manifest_id)
                .map(|m| &m.manifest)
        })
        .ok_or("此成果不属于当前工作流")?;
    if let Some(path) = path {
        if !manifest.files.iter().any(|file| file.path == path) {
            return Err("文件不属于当前不可变成果清单".into());
        }
    }
    let mut args = vec![
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--binary",
        &manifest.input_commit,
        &manifest.commit,
        "--",
    ];
    if let Some(path) = path {
        args.push(path);
    }
    let text = workcopy::git(Path::new(&state.source_root), &args)?;
    let total = text.chars().count();
    if offset > total {
        return Err("成果差异读取位置无效".into());
    }
    let page = text.chars().skip(offset).take(32000).collect::<String>();
    let end = offset + page.chars().count();
    Ok(
        json!({"text":page,"nextOffset":(end<total).then_some(end),"total":total,"version":manifest.commit,"baseCommit":manifest.input_commit,"manifestId":manifest.id,"immutable":true}),
    )
}

pub fn projection(value: &Workflow, inspect_target: bool) -> Value {
    let Some(state) = &value.collaboration else {
        return Value::Null;
    };
    let blocker = remote_blocker(value);
    let mut prepare_reason = if !value.active.is_empty() {
        Some("仍有本机执行，请等待或暂停并核对回执".to_owned())
    } else if state.base_commit.is_none() {
        Some("尚未建立可整合的代码基线".to_owned())
    } else {
        None
    };
    if value.cleared {
        prepare_reason = Some("此工作流已清除".into());
    }
    let mut finalize_reason = prepare_reason.clone().or_else(|| blocker.clone());
    if finalize_reason.is_none() {
        finalize_reason = match &state.integration {
            None => Some("请先准备临时整合版本".into()),
            Some(i) if i.state == "finalized" => Some("此成果已经合入".into()),
            Some(_)
                if value.last_review.as_ref().is_none_or(|r| {
                    r.verdict != "pass" || r.snapshot != review::snapshot(value)
                }) =>
            {
                Some("当前组合成果尚未通过独立复核".into())
            }
            _ => None,
        };
    }
    if inspect_target && finalize_reason.is_none() {
        finalize_reason = (|| {
            let integration = state.integration.as_ref().ok_or("临时整合版本不存在")?;
            let reviewed = state
                .attempts
                .iter()
                .rev()
                .find(|a| {
                    value.spec.team.tasks.iter().any(|t| {
                        t.id == a.task_id && t.phase == "review" && t.status == "completed"
                    })
                })
                .ok_or("缺少当前组合版本的实际复核执行")?;
            let root = Path::new(&state.source_root);
            if workcopy::git(
                root,
                &["rev-parse", &format!("{}^{{tree}}", reviewed.input_commit)],
            )? != integration.tree
            {
                return Err("复核版本与临时整合版本不同，需要重新验收".into());
            }
            workcopy::clean(Path::new(&integration.working_directory))?;
            workcopy::clean(root)?;
            if workcopy::head(root)? != integration.base_commit {
                return Err("目标代码基线已变化，请重新准备并验收".into());
            }
            if state.target_ref.as_deref()
                != Some(workcopy::git(root, &["symbolic-ref", "--quiet", "HEAD"])?.as_str())
            {
                return Err("目标分支已变化，请重新核对".into());
            }
            Ok::<(), String>(())
        })()
        .err();
    }
    let mut data = json!(state);
    data["summary"] = json!({
        "localAttemptCount":state.attempts.len(),"remoteExecutionCount":state.remote_executions.len(),
        "pendingRemoteCount":state.remote_executions.iter().filter(|r|r.disposition.is_none()&&r.status!="completed").count(),
        "resolvedRemoteCount":state.remote_executions.iter().filter(|r|r.disposition.is_some()).count(),
        "manifestCount":state.manifests.len(),"importedManifestCount":state.imports.len(),
        "canPrepareIntegration":prepare_reason.is_none(),"prepareBlockedReason":prepare_reason,
        "canFinalize":inspect_target&&finalize_reason.is_none(),"finalizeBlockedReason":finalize_reason,
        "targetChecked":inspect_target,"remoteBlockedReason":blocker,
        "integrationState":state.integration.as_ref().map(|i|i.state.as_str()),
        "remoteActions":state.remote_executions.iter().filter(|r|r.disposition.is_none()).map(|r|json!({
            "deviceTaskId":r.device_task_id,"canResolve":value.active.is_empty()&&confirmed_terminal(r).is_ok(),
            "blockedReason":if !value.active.is_empty(){Some("请先等待或暂停本机执行并核对停止".to_owned()) }else{confirmed_terminal(r).err()},
            "confirmationFresh":confirmed_terminal(r).is_ok()
        })).collect::<Vec<_>>()
    });
    data
}

pub fn execution_state(store: &HostStore, id: &str, session: &str) -> Result<Value, String> {
    let value = get(store, id)?;
    if value.spec.session_id != session {
        return Err("原任务不属于当前会话".into());
    }
    let state = value
        .collaboration
        .as_ref()
        .ok_or("此任务没有原生执行回执")?;
    let Some(attempt) = state.attempts.last() else {
        return Ok(json!({"quiescent":false,"terminalState":"unknown","receiptId":""}));
    };
    if !value.active.is_empty() || attempt.state != "finished" {
        return Ok(
            json!({"quiescent":false,"terminalState":"unknown","receiptId":attempt.attempt_id}),
        );
    }
    let Some(receipt) = store.execution_result(&attempt.attempt_id)? else {
        return Ok(
            json!({"quiescent":false,"terminalState":"unknown","receiptId":attempt.attempt_id}),
        );
    };
    let terminal = match receipt.status.as_str() {
        "succeeded" => "completed",
        "failed" => "failed",
        "cancelled" => "cancelled",
        _ => "unknown",
    };
    let quiescent = terminal != "unknown"
        && ["complete", "error", "paused", "waiting"].contains(&value.spec.team.status.as_str());
    Ok(
        json!({"quiescent":quiescent,"terminalState":if quiescent{terminal}else{"unknown"},"receiptId":attempt.attempt_id}),
    )
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_read(
    view: tauri::Webview,
    state: tauri::State<'_, crate::Hub>,
    id: String,
    session_id: String,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以查看协作执行现场".into());
    }
    let db = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let value = get(&db, &id)?;
        if value.spec.session_id != session_id {
            return Err("协作任务不属于当前会话".into());
        }
        Ok(projection(&value, true))
    })
    .await
    .map_err(database)?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_supplement(
    view: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::Hub>,
    command_id: String,
    id: String,
    session_id: String,
    task_id: String,
    attempt_id: String,
    message: Value,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以发送明确任务补充".into());
    }
    let db = state.host.clone();
    let guidance_id = message["id"].as_str().unwrap_or("").to_owned();
    let (value, events) = tauri::async_runtime::spawn_blocking(move || {
        supplement(
            &db,
            &command_id,
            &id,
            &session_id,
            &task_id,
            &attempt_id,
            message,
        )
    })
    .await
    .map_err(database)??;
    crate::host_execution::publish(&app, events);
    crate::host_team_runtime::start(app, value.spec.team.id.clone());
    let mut result = value.view();
    result["supplement"] = json!({"id":guidance_id,"state":value.task_guidance.iter().find(|g|g.id==guidance_id).map(|g|g.state.as_str()).unwrap_or("queued"),"scope":"task","message":"已绑定本任务；将在安全窗口投递，未完成投递时按本任务阶段接续处理"});
    Ok(result)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_execution_state(
    view: tauri::Webview,
    state: tauri::State<'_, crate::Hub>,
    id: String,
    session_id: String,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以核对原生终止回执".into());
    }
    let db = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || execution_state(&db, &id, &session_id))
        .await
        .map_err(database)?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_track_remote(
    view: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::Hub>,
    id: String,
    session_id: String,
    local_task_id: String,
    local_attempt_id: String,
    device_task_id: String,
    device_id: String,
    remote_session_id: Option<String>,
    status: String,
    confirmation: Option<RemoteConfirmation>,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以登记实际远端执行回执".into());
    }
    let db = state.host.clone();
    let remote = RemoteExecution {
        local_task_id,
        local_attempt_id,
        device_task_id,
        device_id,
        remote_session_id,
        status,
        updated_at: 0,
        confirmation,
        confirmation_received_at: None,
        disposition: None,
    };
    let (value, events) =
        tauri::async_runtime::spawn_blocking(move || track_remote(&db, &id, &session_id, remote))
            .await
            .map_err(database)??;
    crate::host_execution::publish(&app, events);
    if value.spec.team.status == "active" {
        crate::host_team_runtime::start(app, value.spec.team.id.clone());
    }
    Ok(value.view())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_resolve_remote(
    view: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::Hub>,
    command_id: String,
    id: String,
    session_id: String,
    device_task_id: String,
    action: String,
    reason: String,
    side_effects_checked: bool,
    role_id: Option<String>,
    instruction: Option<String>,
    reuse_manifest_ids: Option<Vec<String>>,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台的明确用户操作可以放弃或改派执行".into());
    }
    let db = state.host.clone();
    let request = ResolveRemote {
        device_task_id,
        action,
        reason,
        side_effects_checked,
        role_id,
        instruction,
        reuse_manifest_ids: reuse_manifest_ids.unwrap_or_default(),
    };
    let (value, events) = tauri::async_runtime::spawn_blocking(move || {
        resolve_remote(&db, &command_id, &id, &session_id, request)
    })
    .await
    .map_err(database)??;
    crate::host_execution::publish(&app, events);
    if value.spec.team.status == "active" {
        crate::host_team_runtime::start(app, value.spec.team.id.clone());
    }
    Ok(value.view())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_prepare_integration(
    view: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::Hub>,
    id: String,
    session_id: String,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以准备整合成果".into());
    }
    let db = state.host.clone();
    let (value, events) =
        tauri::async_runtime::spawn_blocking(move || prepare_integration(&db, &id, &session_id))
            .await
            .map_err(database)??;
    crate::host_execution::publish(&app, events);
    Ok(value.view())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_finalize(
    view: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::Hub>,
    command_id: String,
    id: String,
    session_id: String,
    integration_id: String,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以确认合入成果".into());
    }
    let db = state.host.clone();
    let (value, events) = tauri::async_runtime::spawn_blocking(move || {
        finalize(&db, &command_id, &id, &session_id, &integration_id)
    })
    .await
    .map_err(database)??;
    crate::host_execution::publish(&app, events);
    Ok(value.view())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_export(
    view: tauri::Webview,
    state: tauri::State<'_, crate::Hub>,
    id: String,
    session_id: String,
    manifest_id: String,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以读取版本化成果包".into());
    }
    let db = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || export_bundle(&db, &id, &session_id, &manifest_id))
        .await
        .map_err(database)?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_import(
    view: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::Hub>,
    command_id: String,
    id: String,
    session_id: String,
    source: RemoteSource,
    manifest: ArtifactManifest,
    bundle_base64: String,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以接收版本化成果包".into());
    }
    let db = state.host.clone();
    let (value, events) = tauri::async_runtime::spawn_blocking(move || {
        import_bundle(
            &db,
            &command_id,
            &id,
            &session_id,
            source,
            manifest,
            &bundle_base64,
        )
    })
    .await
    .map_err(database)??;
    crate::host_execution::publish(&app, events);
    if value.spec.team.status == "active" {
        crate::host_team_runtime::start(app, value.spec.team.id.clone());
    }
    Ok(value.view())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_reconcile(
    view: tauri::Webview,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::Hub>,
    command_id: String,
    id: String,
    session_id: String,
    integration_id: String,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以核对原合入回执".into());
    }
    let db = state.host.clone();
    let (value, events, confirmed) = tauri::async_runtime::spawn_blocking(move || {
        reconcile_finalization(&db, &command_id, &id, &session_id, &integration_id)
    })
    .await
    .map_err(database)??;
    crate::host_execution::publish(&app, events);
    let mut result = value.view();
    result["reconciliation"] = json!({"confirmed":confirmed,"replayed":false});
    Ok(result)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn host_collaboration_diff(
    view: tauri::Webview,
    state: tauri::State<'_, crate::Hub>,
    id: String,
    session_id: String,
    manifest_id: String,
    path: Option<String>,
    offset: Option<usize>,
) -> Result<Value, String> {
    if view.label() != "main" {
        return Err("只有主工作台可以读取不可变成果差异".into());
    }
    let db = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        immutable_diff(
            &db,
            &id,
            &session_id,
            &manifest_id,
            path.as_deref(),
            offset.unwrap_or(0),
        )
    })
    .await
    .map_err(database)?
}

#[cfg(test)]
mod tests;
