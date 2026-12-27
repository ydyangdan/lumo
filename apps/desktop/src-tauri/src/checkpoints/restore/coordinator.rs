//! Public restore lifecycle. Native preparation never holds the UI save lock.
//! File application and publication are separate acknowledgements: publication
//! accepts only the persisted projection at the actual host event head. A lost
//! response never causes a second fork, file transaction or conversation.
use super::*;
use crate::{host_snapshot, types::CheckpointRestoreView, Hub};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

fn view(intent: &Intent) -> CheckpointRestoreView {
    CheckpointRestoreView {
        id: intent.id.clone(),
        session_id: intent.session_id.clone(),
        run_id: intent.run_id.clone(),
        phase: intent.phase.key().into(),
        detail: intent.detail.clone(),
        rescue_saved: intent.rescue.is_some(),
        completed: intent.completed,
        branch_session_id: intent
            .branch
            .as_ref()
            .and_then(|b| b.session["id"].as_str().map(str::to_owned)),
        can_publish: intent.phase == Phase::FilesApplied
            || intent.phase == Phase::Published && !intent.completed,
        can_compensate: matches!(
            intent.phase,
            Phase::FilesApplying
                | Phase::FilesApplied
                | Phase::FilesCompensating
                | Phase::RecoveryRequired
        ) || intent.phase == Phase::Failed
            && intent.files.is_some()
            && !intent.compensated,
        can_abandon: matches!(
            intent.phase,
            Phase::Prepared | Phase::ProviderReady | Phase::RescueReady
        ),
    }
}

fn owned(store: &HostStore, id: &str, session: &str, run: &str) -> Result<Intent, String> {
    for value in [id, session, run] {
        valid_id(value)?;
    }
    let intent = read(&store.connection()?, id)?.ok_or("恢复记录不存在")?;
    if intent.session_id != session || intent.run_id != run {
        return Err("恢复记录不属于当前会话和任务".into());
    }
    Ok(intent)
}

fn source<'a>(
    snapshot: &'a Value,
    session: &str,
) -> Result<(&'a Value, Option<&'a Value>), String> {
    let source = snapshot["sessions"]
        .as_array()
        .and_then(|items| items.iter().find(|s| s["id"] == session))
        .ok_or("已保存的会话中没有该任务，请同步后重新检查。")?;
    let workspace = snapshot["workspaces"]
        .as_array()
        .and_then(|items| items.iter().find(|w| w["id"] == source["workspaceId"]));
    Ok((source, workspace))
}

// A sleeping loop/queued turn owns future work even without a live process.
// Never let restoration quietly turn that work into a startup failure. Match
// the canonical Git worktree rather than prefix-matching a neighbouring repo.
fn scheduled_work(store: &HostStore, root: &str) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(failure)?;
    let same = |cwd: &str| -> Result<bool, String> { activity::same_worktree(cwd, &root) };
    for workflow in store.execution_list()? {
        if !workflow.cleared
            && (workflow.run_id.is_some() || workflow.spec.execution.status == "active")
            && same(&workflow.spec.request.cwd)?
        {
            return Err("此工作区有持续任务，请先暂停并等待执行结束后恢复。".into());
        }
    }
    for workflow in crate::host_team::list(store)? {
        if !workflow.cleared
            && (!workflow.active.is_empty() || workflow.spec.team.status == "active")
        {
            for member in &workflow.spec.members {
                if same(&member.request.cwd)? {
                    return Err("此工作区有群聊任务，请先暂停并等待成员结束后恢复。".into());
                }
            }
        }
    }
    let db = store.connection()?;
    let mut query = db.prepare("SELECT j.document FROM host_queue_jobs j JOIN host_queue q ON q.message_id=j.message_id WHERE q.status IN ('queued','running')").map_err(failure)?;
    let pending = query
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(failure)?;
    for row in pending {
        let job: crate::host_queue_runtime::PreparedTurn =
            serde_json::from_str(&row.map_err(failure)?).map_err(failure)?;
        if same(&job.request.cwd)? {
            return Err("此工作区有待执行消息，请先处理任务队列后恢复。".into());
        }
    }
    Ok(())
}

pub(in crate::checkpoints) fn eligible(
    store: &HostStore,
    snapshot: &Value,
    session: &str,
    run: &str,
    root: &str,
) -> Result<(), String> {
    let (request, _) = context::load(store, run, session)?;
    context::validate_identity(store, run, session)?;
    if !crate::engine::provider_capabilities(&request.agent.protocol)?.context_fork
        || request.goal.is_some()
        || request.action.is_some()
    {
        return Err("此 Agent 或任务模式尚未提供经过验证的联合恢复边界。".into());
    }
    let (source, _) = source(snapshot, session)?;
    turns::prepare(&request, source)?;
    scheduled_work(store, root)?;
    activity::source_ready(store, run, session, root)
}

fn saved_error(store: &HostStore, id: &str, error: &str) {
    let _ = mutate(store, id, |intent| {
        if matches!(
            intent.phase,
            Phase::Prepared | Phase::ProviderReady | Phase::RescueReady
        ) {
            intent.phase = Phase::Abandoned;
        }
        intent.detail = Some(error.into());
        Ok(())
    });
}

// Only this short critical section reads the saved source and reserves the
// immutable new session. Rechecking here protects edits during CLI preparation.
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
fn reserve_saved(store: &HostStore, file: &Path, id: &str) -> Result<(), String> {
    let intent = read(&store.connection()?, id)?.ok_or("恢复记录不存在")?;
    let snapshot = host_snapshot::load(file, store)?;
    eligible(
        store,
        &snapshot,
        &intent.session_id,
        &intent.run_id,
        &intent.root,
    )?;
    let (source, workspace) = source(&snapshot, &intent.session_id)?;
    let new_id = format!(
        "restored-{}",
        &crate::host_store::fingerprint(&json!([store.identity(), id]))[..32]
    );
    reserve_branch(store, id, source, workspace, &new_id)?;
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
fn publish_saved(
    store: &HostStore,
    file: &Path,
    id: &str,
) -> Result<crate::host_sessions::Committed, String> {
    let intent = read(&store.connection()?, id)?.ok_or("恢复记录不存在")?;
    // A committed operation can finish even after its source has been removed.
    if intent.phase == Phase::Published {
        let committed = publication::commit(store, id, &Value::Null, vec![])?;
        completion::finish(store, id)?;
        return Ok(committed);
    }
    scheduled_work(store, &intent.root)?;
    let snapshot = host_snapshot::load(file, store)?;
    let committed = publication::commit(store, id, &snapshot, vec![])?;
    completion::finish(store, id)?;
    Ok(committed)
}

#[tauri::command]
pub async fn task_checkpoint_restores(
    state: State<'_, Hub>,
    session_id: Option<String>,
    run_id: Option<String>,
) -> Result<Vec<CheckpointRestoreView>, String> {
    if session_id.is_some() != run_id.is_some() {
        return Err("会话和任务筛选必须同时提供".into());
    }
    if let Some(id) = &session_id {
        valid_id(id)?;
    }
    if let Some(id) = &run_id {
        valid_id(id)?;
    }
    let store = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let db = store.connection()?;
        let mut q = db.prepare("SELECT id FROM task_checkpoint_restores WHERE (?1 IS NOT NULL AND json_extract(document,'$.session_id')=?1 AND json_extract(document,'$.run_id')=?2) OR (?1 IS NULL AND (state NOT IN ('published','abandoned','failed') OR (state='published' AND COALESCE(json_extract(document,'$.completed'),0)=0) OR (state='failed' AND json_type(document,'$.files')='object' AND COALESCE(json_extract(document,'$.compensated'),0)=0))) ORDER BY rowid DESC LIMIT 30").map_err(failure)?;
        let ids = q.query_map(params![session_id, run_id], |r| r.get::<_, String>(0)).map_err(failure)?;
        ids.map(|id| read(&store.connection()?, &id.map_err(failure)?)?.map(|intent| view(&intent)).ok_or("恢复记录不存在".into())).collect()
    }).await.map_err(failure)?
}

#[tauri::command]
pub async fn task_checkpoint_restore(
    app: AppHandle,
    state: State<'_, Hub>,
    id: String,
    session_id: String,
    run_id: String,
    fingerprint: String,
) -> Result<CheckpointRestoreView, String> {
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (app, state, id, session_id, run_id, fingerprint);
        return Err("此系统尚未提供经过验证的工作区恢复锁。".into());
    }
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    {
        let _operation = state.checkpoint_ops.lock().await;
        let store = state.host.clone();
        let file = state.file.clone();
        let sid = session_id.clone();
        let run = run_id.clone();
        let command = id.clone();
        let initial = {
            let _lifecycle = state.lifecycle.lock().await;
            let _save = state.save_lock.lock().await;
            let store = store.clone();
            tauri::async_runtime::spawn_blocking(move || {
                // begin binds the exact inputs even on retry; eligibility checks
                // must not reject an already committed acknowledgement.
                if read(&store.connection()?, &command)?.is_none() {
                    let plan = preflight::inspect(&store, &sid, &run)?;
                    let snapshot = host_snapshot::load(&file, &store)?;
                    eligible(&store, &snapshot, &sid, &run, &plan.after.root)?;
                }
                begin(&store, &command, &sid, &run, &fingerprint)
            })
            .await
            .map_err(failure)??
        };
        if initial.phase != Phase::Prepared {
            return Ok(view(&initial));
        }
        let result: Result<(), String> = async {
            let store_for_context = store.clone();
            let sid = session_id.clone();
            let run = run_id.clone();
            let (request, boundary) = tauri::async_runtime::spawn_blocking(move || {
                context::load(&store_for_context, &run, &sid)
            })
            .await
            .map_err(failure)??;
            let root = state.file.parent().ok_or("应用目录不存在")?;
            let key = request
                .profile
                .as_ref()
                .map(|p| crate::storage::get_key(root, &p.id))
                .transpose()
                .map_err(|_| "无法读取原任务模型密钥，请检查模型设置")?;
            // The recorded request already contains the exact resolved CLI.
            // Do not replace it using the current edited Agent configuration.
            let path = crate::cli_install::managed_path(root, &state.path);
            let mut secrets = key.clone().into_iter().collect::<Vec<_>>();
            secrets.extend(
                request
                    .agent
                    .env
                    .iter()
                    .filter(|(name, _)| {
                        let name = name.to_ascii_lowercase();
                        ["key", "token", "secret", "auth", "password"]
                            .iter()
                            .any(|part| name.contains(part))
                    })
                    .map(|(_, value)| value.clone()),
            );
            let fork = crate::engine::context::prepare(request, key, path, boundary)
                .await
                .map_err(|mut error| {
                    for value in secrets.iter().filter(|s| !s.is_empty()) {
                        error = error.replace(value, "[已隐藏]");
                    }
                    error
                })?;
            let s = store.clone();
            let command = id.clone();
            let file = state.file.clone();
            {
                let _lifecycle = state.lifecycle.lock().await;
                let _save = state.save_lock.lock().await;
                tauri::async_runtime::spawn_blocking(move || {
                    provider_ready(&s, &command, fork)?;
                    reserve_saved(&s, &file, &command)
                })
                .await
                .map_err(failure)??;
            }
            let s = store.clone();
            let command = id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                capture_rescue(&s, &command)?;
                writer::apply(&s, &command)?;
                Ok::<_, String>(())
            })
            .await
            .map_err(failure)??;
            Ok(())
        }
        .await;
        if let Err(error) = result {
            let s = store.clone();
            let command = id.clone();
            let diagnostic = error.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                saved_error(&s, &command, &diagnostic)
            })
            .await;
            let _ = app.emit("task-restore-changed", ());
            return Err(error);
        }
        let intent = owned(&store, &id, &session_id, &run_id)?;
        let _ = app.emit("task-restore-changed", ());
        Ok(view(&intent))
    }
}

#[tauri::command]
pub async fn task_checkpoint_resolve(
    app: AppHandle,
    state: State<'_, Hub>,
    id: String,
    session_id: String,
    run_id: String,
    action: String,
) -> Result<CheckpointRestoreView, String> {
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (app, state, id, session_id, run_id, action);
        return Err("此系统尚未提供经过验证的工作区恢复锁。".into());
    }
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    {
        if !["publish", "compensate", "abandon"].contains(&action.as_str()) {
            return Err("未知的恢复处理方式".into());
        }
        let _operation = state.checkpoint_ops.lock().await;
        let _lifecycle = state.lifecycle.lock().await;
        let _save = state.save_lock.lock().await;
        let store = state.host.clone();
        let file = state.file.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            owned(&store, &id, &session_id, &run_id)?;
            let operation = (|| {
                let event = match action.as_str() {
                    "publish" => publish_saved(&store, &file, &id)?.event,
                    "compensate" => {
                        writer::compensate(&store, &id)?;
                        None
                    }
                    "abandon" => {
                        abandon(&store, &id)?;
                        None
                    }
                    _ => unreachable!(),
                };
                Ok::<_, String>((view(&owned(&store, &id, &session_id, &run_id)?), event))
            })();
            if let Err(error) = &operation {
                // Publication can fail after durable commit. Keep its phase and
                // retry completion; never convert published to compensatable.
                let _ = mutate(&store, &id, |i| {
                    if !i.completed && !i.compensated {
                        i.detail = Some(error.clone());
                    }
                    Ok(())
                });
            }
            operation
        })
        .await
        .map_err(failure)?;
        let _ = app.emit("task-restore-changed", ());
        let result = result?;
        if let Some(event) = result.1 {
            let _ = app.emit("host-record", event);
        }
        Ok(result.0)
    }
}

#[cfg(test)]
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod tests;
