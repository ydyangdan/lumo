//! Restricted local execution identity, never returned to the WebView. Native
//! boundaries live in the atomic done receipt; configurations are captured
//! before ephemeral MCP/browser injection, not reconstructed from UI settings.
use super::*;
use crate::{engine::context::NativeBoundary, types::RunRequest};
use serde_json::Value;
mod identity;

#[derive(Serialize, Deserialize)]
struct Document {
    version: u8,
    request: RunRequest,
    state_root: Option<String>,
    #[serde(default)]
    identity: Option<identity::Stamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task_timeline_stamp: Option<String>,
}

/// Reuse a summary only when the previous successful run delivered it to
/// this exact native thread. Missing or compacted evidence refreshes it.
pub(crate) fn previous_task_timeline_stamp(
    db: &rusqlite::Connection,
    request: &RunRequest,
) -> Result<Option<String>, String> {
    let Some(thread) = request.resume_id.as_deref().filter(|thread| !thread.is_empty()) else {
        return Ok(None);
    };
    let stamp: Option<Option<String>> = db
        .query_row(
            "SELECT CASE WHEN c.status='succeeded'
               AND json_extract(p.document,'$.request.agent.id')=?3
               AND json_extract(p.document,'$.request.agent.protocol')=?4
               AND json_extract(p.document,'$.request.agent.instanceId') IS ?5
               AND json_extract(p.document,'$.request.profile.id') IS ?6
               AND COALESCE(json_extract(c.result,'$.nativeBoundary.threadId'),(
                   SELECT json_extract(e.data,'$.id') FROM host_events e
                   WHERE e.command_id=c.command_id AND e.session_id=c.session_id
                     AND e.kind='agent.session' ORDER BY e.sequence DESC LIMIT 1
               ))=?7 THEN json_extract(p.document,'$.task_timeline_stamp') END
             FROM host_commands c LEFT JOIN task_checkpoint_context p
               ON p.run_id=c.command_id AND p.session_id=c.session_id
             WHERE c.session_id=?1 AND c.command_id!=?2 AND c.kind='agent.run'
               AND c.status NOT IN ('accepted','running')
             ORDER BY c.created_at DESC,c.rowid DESC LIMIT 1",
            params![
                request.session_id,
                request.run_id,
                request.agent.id,
                request.agent.protocol,
                request.agent.instance_id,
                request.profile.as_ref().map(|profile| profile.id.as_str()),
                thread,
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(failure)?;
    Ok(stamp.flatten())
}

/// Internal background continuation reads the exact saved input, never a UI
/// label or an inferred latest thread. This does not authorize native restore
/// and deliberately does not require a successful native-boundary receipt.
pub(crate) fn continuation_prompt(
    db: &rusqlite::Connection,
    run: &str,
    session: &str,
) -> Result<Option<String>, String> {
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_checkpoint_context')",
        [], |row| row.get(0),
    ).map_err(failure)?;
    if !exists {
        return Ok(None);
    }
    let saved: Option<(String, String)> = db.query_row(
        "SELECT document,fingerprint FROM task_checkpoint_context WHERE run_id=?1 AND session_id=?2",
        params![run,session], |row| Ok((row.get(0)?,row.get(1)?)),
    ).optional().map_err(failure)?;
    let Some((raw, expected)) = saved else {
        return Ok(None);
    };
    let value: Value = serde_json::from_str(&raw).map_err(failure)?;
    if crate::host_store::fingerprint(&value) != expected {
        return Err("前序任务输入记录完整性校验失败，未继续执行".into());
    }
    let document: Document = serde_json::from_value(value).map_err(failure)?;
    if !matches!(document.version, 1 | 2)
        || document.request.run_id != run
        || document.request.session_id != session
    {
        return Err("前序任务输入不属于当前会话，未继续执行".into());
    }
    Ok(Some(document.request.prompt))
}

#[cfg(test)]
pub(crate) fn record(store: &HostStore, request: &RunRequest) -> Result<(), String> {
    record_with_key(store, request, None, None)
}

pub(crate) fn record_with_key(
    store: &HostStore,
    request: &RunRequest,
    key: Option<&str>,
    task_timeline_stamp: Option<&str>,
) -> Result<(), String> {
    let receipt = store
        .get(&request.run_id)?
        .ok_or("原生上下文缺少任务回执")?;
    if receipt.session_id != request.session_id
        || receipt.kind != "agent.run"
        || !matches!(receipt.status.as_str(), "accepted" | "running")
    {
        return Err("原生上下文不属于当前待执行任务".into());
    }
    let document = Document {
        version: 2,
        request: request.clone(),
        state_root: request.state_root.clone(),
        identity: Some(identity::capture(request, key)),
        task_timeline_stamp: task_timeline_stamp.map(str::to_owned),
    };
    let value = serde_json::to_value(&document).map_err(failure)?;
    let fingerprint = crate::host_store::fingerprint(&value);
    let db = store.connection()?;
    db.execute("INSERT OR IGNORE INTO task_checkpoint_context(run_id,session_id,fingerprint,document) VALUES(?1,?2,?3,?4)",params![request.run_id,request.session_id,fingerprint,value.to_string()]).map_err(failure)?;
    let (session, existing): (String, String) = db
        .query_row(
            "SELECT session_id,fingerprint FROM task_checkpoint_context WHERE run_id=?1",
            [&request.run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(failure)?;
    if session != request.session_id || existing != fingerprint {
        return Err("任务的原生上下文已经保存，不能用不同配置覆盖。".into());
    }
    Ok(())
}

/// Missing records and old done receipts fail closed. Never infer a native turn
/// from the latest UI bubble, a mutable session ID or compacted event history.
#[allow(dead_code)]
pub(crate) fn load(
    store: &HostStore,
    run: &str,
    session: &str,
) -> Result<(RunRequest, NativeBoundary), String> {
    let (document, boundary) = load_checked(store, run, session)?;
    Ok((document.request, boundary))
}

fn load_checked(
    store: &HostStore,
    run: &str,
    session: &str,
) -> Result<(Document, NativeBoundary), String> {
    let receipt = store.get(run)?.ok_or("找不到原任务回执")?;
    if receipt.session_id != session || receipt.kind != "agent.run" {
        return Err("任务不属于当前会话".into());
    }
    if !matches!(
        receipt.status.as_str(),
        "succeeded" | "failed" | "cancelled"
    ) {
        return Err("任务尚未结束，不能准备恢复分支。".into());
    }
    let saved: Option<(String,String)> = store.connection()?.query_row("SELECT document,fingerprint FROM task_checkpoint_context WHERE run_id=?1 AND session_id=?2",params![run,session],|row|Ok((row.get(0)?,row.get(1)?))).optional().map_err(failure)?;
    let (raw, fingerprint) = saved.ok_or("旧任务没有可靠的原生配置记录，无法联合恢复。")?;
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(failure)?;
    if crate::host_store::fingerprint(&value) != fingerprint {
        return Err("原生任务配置的完整性校验失败，已拒绝恢复。".into());
    }
    let mut document: Document = serde_json::from_value(value).map_err(failure)?;
    if !matches!(document.version, 1 | 2)
        || document.request.run_id != run
        || document.request.session_id != session
    {
        return Err("原生上下文版本或任务身份不匹配".into());
    }
    document.request.state_root = document.state_root.clone();
    let boundary: NativeBoundary = serde_json::from_value(
        receipt
            .result
            .get("nativeBoundary")
            .cloned()
            .ok_or("此任务未保存精确的原生轮次边界，无法联合恢复。")?,
    )
    .map_err(failure)?;
    boundary.validate()?;
    if boundary.protocol != document.request.agent.protocol {
        return Err("原生边界与任务的 Agent 协议不一致".into());
    }
    Ok((document, boundary))
}

/// Re-read the actual model credential and effective CLI state. A settings ID
/// alone cannot prove that the original credential still belongs to that task.
pub(super) fn validate_identity(store: &HostStore, run: &str, session: &str) -> Result<(), String> {
    let (document, _) = load_checked(store, run, session)?;
    let request = document.request;
    let identity = document
        .identity
        .ok_or("此旧任务未记录账号与 CLI 身份，不能安全联合恢复。")?;
    let key = request
        .profile
        .as_ref()
        .map(|profile| {
            let root = request
                .state_root
                .as_ref()
                .and_then(|p| std::path::Path::new(p).parent())
                .ok_or("原任务缺少模型凭据目录")?;
            crate::storage::get_key(root, &profile.id)
                .map_err(|_| "原任务的模型密钥不可用，未执行恢复。".to_string())
        })
        .transpose()?;
    identity::verify(&identity, &request, key.as_deref())
}

/// Validate the effective launch, not just a mutable model/settings ID. This
/// applies only when continuing the verified restored native thread; selecting
/// another model/account and starting a new context remains an ordinary launch.
pub(super) fn validate_continuation(
    store: &HostStore,
    run: &str,
    session: &str,
    next: &RunRequest,
    key: Option<&str>,
) -> Result<(), String> {
    let (document, _) = load_checked(store, run, session)?;
    let original = &document.request;
    let identity = document
        .identity
        .as_ref()
        .ok_or("原任务未保存可验证的恢复身份，不能继续此原生分支。")?;
    let same_root = std::fs::canonicalize(&original.cwd)
        .ok()
        .zip(std::fs::canonicalize(&next.cwd).ok())
        .is_some_and(|(a, b)| a == b);
    if !same_root
        || original.project_file != next.project_file
        || original.native_model != next.native_model
    {
        return Err(
            "恢复分支的项目范围或原生模型已改变，请恢复原设置，或选择其他模型开启新的上下文。"
                .into(),
        );
    }
    // Labels and the cached hasKey indicator do not change model routing.
    // Permission/effort/instructions can legitimately change between turns.
    let mut effective = original.clone();
    effective.agent = next.agent.clone();
    effective.agent.name = original.agent.name.clone();
    effective.profile = next.profile.clone();
    if let (Some(before), Some(after)) = (&original.profile, &mut effective.profile) {
        after.name = before.name.clone();
        after.has_key = before.has_key;
    }
    effective.state_root = next.state_root.clone();
    identity::verify(identity, &effective, key).map_err(|_| {
        "恢复分支的账号、CLI 或模型实际配置已改变，请恢复原配置，或选择其他模型/账号开启新的上下文。".into()
    })
}

#[cfg(test)]
pub(super) fn fixture_identity(request: &mut RunRequest) {
    let root = request.state_root.clone().unwrap_or_else(|| {
        std::path::Path::new(&request.cwd)
            .join("private")
            .to_string_lossy()
            .into()
    });
    request.state_root = Some(root.clone());
    request.agent.command = std::env::current_exe().unwrap().to_string_lossy().into();
    request.agent.instance_id = Some(uuid::Uuid::new_v4().to_string());
    let (_, directory) =
        crate::agent_storage::prepare_agent(std::path::Path::new(&root), &request.agent)
            .unwrap()
            .unwrap();
    std::fs::write(directory.join("auth.json"), br#"{"auth_mode":"chatgpt","tokens":{"account_id":"isolated-qa-account","access_token":"synthetic-token"}}"#).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn continuation_rechecks_same_profile_routing_and_key_but_allows_turn_preferences() {
        let root = std::env::temp_dir().join(format!("lumo-continuation-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = HostStore::open(&root).unwrap();
        schema(&store).unwrap();
        let mut request: RunRequest = serde_json::from_value(json!({"runId":"source","sessionId":"session","cwd":root,"prompt":"first",
            "agent":{"id":"codex","name":"Codex","command":"codex","args":[],"protocol":"codex"},
            "profile":{"id":"same-id","name":"Original","protocol":"openai","baseUrl":"https://original.example.test/v1","model":"original-model"}})).unwrap();
        fixture_identity(&mut request);
        store
            .claim("source", "session", "agent.run", &json!({}))
            .unwrap();
        record_with_key(&store, &request, Some("synthetic-first-key"), None).unwrap();
        store.record_agent_events(&[crate::types::AgentEvent {run_id:"source".into(),session_id:"session".into(),kind:"done".into(),data:json!({"status":"completed","nativeBoundary":{"protocol":"codex","threadId":"source-thread","turnId":"first-turn"}})}]).unwrap();
        let mut next = request.clone();
        next.run_id = "next".into();
        next.session_id = "branch".into();
        next.prompt = "another user request".into();
        next.agent.name = "New label".into();
        next.profile.as_mut().unwrap().name = "New label".into();
        next.profile.as_mut().unwrap().has_key = true;
        next.reasoning_effort = Some("high".into());
        next.permission_mode = crate::types::PermissionMode::Full;
        next.instructions = "new rules".into();
        validate_continuation(
            &store,
            "source",
            "session",
            &next,
            Some("synthetic-first-key"),
        )
        .unwrap();
        assert!(validate_continuation(
            &store,
            "source",
            "session",
            &next,
            Some("synthetic-changed-key")
        )
        .is_err());
        let original_profile = next.profile.clone();
        next.profile.as_mut().unwrap().base_url = "https://changed.example.test/v1".into();
        let error = validate_continuation(
            &store,
            "source",
            "session",
            &next,
            Some("synthetic-first-key"),
        )
        .unwrap_err();
        assert!(error.contains("实际配置已改变"));
        assert!(!error.contains("example.test") && !error.contains("synthetic"));
        next.profile = original_profile.clone();
        next.profile.as_mut().unwrap().model = "different-model".into();
        assert!(validate_continuation(
            &store,
            "source",
            "session",
            &next,
            Some("synthetic-first-key")
        )
        .is_err());
        next.profile = original_profile;
        next.profile.as_mut().unwrap().protocol = "anthropic".into();
        assert!(validate_continuation(
            &store,
            "source",
            "session",
            &next,
            Some("synthetic-first-key")
        )
        .is_err());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn unavailable_restore_identity_does_not_block_normal_task_recording() {
        let root = std::env::temp_dir().join(format!(
            "lumo-unavailable-identity-{}",
            uuid::Uuid::new_v4()
        ));
        let store = HostStore::open(&root).unwrap();
        schema(&store).unwrap();
        let mut request: RunRequest = serde_json::from_value(json!({"runId":"run","sessionId":"session","cwd":root,"prompt":"normal task","agent":{"id":"codex","name":"Codex","command":"missing-fixture-cli","args":[],"protocol":"codex"}})).unwrap();
        fixture_identity(&mut request);
        request.agent.command = root.join("missing-cli").to_string_lossy().into();
        store
            .claim("run", "session", "agent.run", &json!({}))
            .unwrap();
        record(&store, &request).unwrap();
        store.record_agent_events(&[crate::types::AgentEvent {run_id:"run".into(),session_id:"session".into(),kind:"done".into(),data:json!({"status":"completed","nativeBoundary":{"protocol":"codex","threadId":"t","turnId":"turn"}})}]).unwrap();
        assert_eq!(
            load(&store, "run", "session").unwrap().0.prompt,
            "normal task"
        );
        assert!(validate_identity(&store, "run", "session")
            .unwrap_err()
            .contains("CLI 文件"));
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn context_is_immutable_owned_and_boundary_survives_event_cleanup() {
        let root = std::env::temp_dir().join(format!("lumo-context-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root).unwrap();
        schema(&store).unwrap();
        let mut request: RunRequest = serde_json::from_value(json!({"runId":"run","sessionId":"session","agent":{"id":"codex","name":"Codex","command":"codex","args":[],"protocol":"codex"},"cwd":root,"prompt":"original"})).unwrap();
        request.state_root = Some(root.join("private").to_string_lossy().into());
        fixture_identity(&mut request);
        assert!(record(&store, &request).is_err());
        store
            .claim("run", "session", "agent.run", &json!({}))
            .unwrap();
        record(&store, &request).unwrap();
        record(&store, &request).unwrap();
        assert!(load(&store, "run", "session").is_err());
        let mut changed = request.clone();
        changed.agent.command = "different".into();
        assert!(record(&store, &changed).is_err());
        store.record_agent_events(&[crate::types::AgentEvent {run_id:"run".into(),session_id:"session".into(),kind:"done".into(),data:json!({"status":"completed","nativeBoundary":{"protocol":"codex","threadId":"thread","turnId":"turn"}})}]).unwrap();
        store
            .connection()
            .unwrap()
            .execute("DELETE FROM host_events", [])
            .unwrap();
        let reopened = HostStore::open(&root).unwrap();
        let (saved, boundary) = load(&reopened, "run", "session").unwrap();
        assert_eq!(saved.state_root, request.state_root);
        assert_eq!(saved.prompt, "original");
        assert_eq!(boundary.thread_id, "thread");
        assert_eq!(boundary.turn_id, "turn");
        assert!(load(&reopened, "run", "foreign").is_err());
        assert!(record(&reopened, &request).is_err());
        reopened.connection().unwrap().execute("UPDATE task_checkpoint_context SET document=replace(document,'original','tampered') WHERE run_id='run'",[]).unwrap();
        assert!(load(&reopened, "run", "session")
            .unwrap_err()
            .contains("完整性"));
        drop((reopened, store));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn missing_or_mismatched_native_boundary_is_not_inferred() {
        let root =
            std::env::temp_dir().join(format!("lumo-context-missing-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root).unwrap();
        schema(&store).unwrap();
        for (id, boundary) in [
            ("old", serde_json::Value::Null),
            (
                "wrong",
                json!({"protocol":"claude","threadId":"t","turnId":"r"}),
            ),
            (
                "empty",
                json!({"protocol":"codex","threadId":"t","turnId":""}),
            ),
        ] {
            store.claim(id, "session", "agent.run", &json!({})).unwrap();
            let mut request:RunRequest=serde_json::from_value(json!({"runId":id,"sessionId":"session","agent":{"id":"codex","name":"Codex","command":"codex","args":[],"protocol":"codex"},"cwd":root,"prompt":""})).unwrap();
            fixture_identity(&mut request);
            record(&store, &request).unwrap();
            store
                .record_agent_events(&[crate::types::AgentEvent {
                    run_id: id.into(),
                    session_id: "session".into(),
                    kind: "done".into(),
                    data: json!({"status":"completed","nativeBoundary":boundary}),
                }])
                .unwrap();
            assert!(load(&store, id, "session").is_err());
        }
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
}
