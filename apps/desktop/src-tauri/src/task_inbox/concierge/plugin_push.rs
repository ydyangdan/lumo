//! Plugin push channel into the Lumo concierge (`kind: "lumo"`).
//! Supports zero-token `notify` cards and setting-gated `wake` execution turns.
use super::*;
use crate::host_store::StoredEvent;
use crate::types::SingleTurnPreparation;

const MAX_TITLE_CHARS: usize = 160;
const MAX_TEXT_BYTES: usize = 32 * 1024;
const MAX_SOURCE_LABEL_CHARS: usize = 120;
const MAX_SOURCE_URL_CHARS: usize = 2048;
const MAX_WORKSPACES: usize = 12;
const RATE_WINDOW_MS: u64 = 60_000;
const MAX_NOTIFY_PER_MINUTE: i64 = 10;
const MAX_WAKE_PER_MINUTE: i64 = 3;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceRef {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PushRequest {
    pub idempotency_key: String,
    pub mode: String,
    #[serde(default)]
    pub title: Option<String>,
    pub text: String,
    #[serde(default)]
    pub source_ref: Option<SourceRef>,
    #[serde(default)]
    pub workspace_ids: Option<Vec<String>>,
    #[serde(default)]
    pub desktop_notify: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PushReceipt {
    pub session_id: String,
    pub message_id: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub deduplicated: bool,
    pub status: String,
}

#[derive(Debug)]
pub(super) struct PushOutcome {
    pub receipt: PushReceipt,
    pub events: Vec<StoredEvent>,
    pub start_queue: bool,
    pub notify_banner: Option<(String, String)>,
}

pub(super) fn schema(db: &rusqlite::Connection) -> Result<(), String> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS lumo_plugin_pushes(
            plugin_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            mode TEXT NOT NULL,
            session_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            run_id TEXT,
            created_at INTEGER NOT NULL,
            PRIMARY KEY(plugin_id,idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS lumo_plugin_pushes_rate
            ON lumo_plugin_pushes(plugin_id,created_at);",
    )
    .map_err(error)
}

fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let suffix = "…";
    let budget = max_bytes.saturating_sub(suffix.len());
    let mut end = 0;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > budget {
            break;
        }
        end = next;
    }
    format!("{}{suffix}", &text[..end])
}

struct ValidatedPush {
    idempotency_key: String,
    mode: String,
    title: Option<String>,
    text: String,
    source_ref: Option<SourceRef>,
    workspace_ids: Vec<String>,
    desktop_notify: bool,
}

fn validate_request(request: PushRequest) -> Result<ValidatedPush, String> {
    let idempotency_key = request.idempotency_key.trim().to_owned();
    if idempotency_key.is_empty()
        || idempotency_key.chars().count() > 160
        || idempotency_key.chars().any(char::is_control)
    {
        return Err("idempotencyKey 不能为空，最多 160 个字符且不能包含控制字符".into());
    }
    let mode = request.mode.trim().to_owned();
    if !matches!(mode.as_str(), "notify" | "wake") {
        return Err("mode 必须为 notify 或 wake".into());
    }
    let title = match request.title {
        Some(raw) => {
            let cleaned = raw.replace(['\r', '\n'], " ").trim().to_owned();
            if cleaned.is_empty() {
                None
            } else if cleaned.chars().count() > MAX_TITLE_CHARS
                || cleaned.chars().any(char::is_control)
            {
                return Err(format!(
                    "标题最多 {MAX_TITLE_CHARS} 个字符且不能包含控制字符"
                ));
            } else {
                Some(cleaned)
            }
        }
        None => None,
    };
    let text = request.text.trim().to_owned();
    if text.is_empty() {
        return Err("推送正文不能为空".into());
    }
    if text.len() > MAX_TEXT_BYTES {
        return Err("推送正文不能超过 32 KiB".into());
    }
    let source_ref = match request.source_ref {
        Some(sr) => {
            let label = sr.label.replace(['\r', '\n'], " ").trim().to_owned();
            if label.is_empty()
                || label.chars().count() > MAX_SOURCE_LABEL_CHARS
                || label.chars().any(char::is_control)
            {
                return Err(format!(
                    "sourceRef.label 不能为空，最多 {MAX_SOURCE_LABEL_CHARS} 个字符且不能包含控制字符"
                ));
            }
            let url = match sr.url {
                Some(raw_url) => {
                    let trimmed = raw_url.trim().to_owned();
                    if trimmed.is_empty() {
                        None
                    } else {
                        if trimmed.chars().count() > MAX_SOURCE_URL_CHARS
                            || trimmed.chars().any(char::is_control)
                            || !reqwest::Url::parse(&trimmed).is_ok_and(|url| {
                                matches!(url.scheme(), "http" | "https") && url.has_host()
                            })
                        {
                            return Err(
                                "sourceRef.url 必须为合法的 http:// 或 https:// 链接".into()
                            );
                        }
                        Some(trimmed)
                    }
                }
                None => None,
            };
            Some(SourceRef { label, url })
        }
        None => None,
    };
    let mut workspace_ids = Vec::new();
    if let Some(ids) = request.workspace_ids {
        if ids.len() > MAX_WORKSPACES {
            return Err(format!("workspaceIds 最多指定 {MAX_WORKSPACES} 个项目"));
        }
        for id in ids {
            let trimmed = id.trim().to_owned();
            host_store::valid_id(&trimmed)?;
            if !workspace_ids.contains(&trimmed) {
                workspace_ids.push(trimmed);
            }
        }
    }
    Ok(ValidatedPush {
        idempotency_key,
        mode,
        title,
        text,
        source_ref,
        workspace_ids,
        desktop_notify: request.desktop_notify.unwrap_or(true),
    })
}

fn authorized_plugin<'a>(snapshot: &'a Value, plugin_id: &str) -> Result<&'a Value, String> {
    let plugin = snapshot["plugins"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["id"] == plugin_id && p["enabled"] == true)
        .ok_or("插件已停用")?;
    if !plugin["manifest"]["permissions"]
        .as_array()
        .is_some_and(|list| list.iter().any(|p| p == "concierge.push"))
    {
        return Err("插件缺少 concierge.push 权限".into());
    }
    Ok(plugin)
}

/// Read the atomically published settings and plugin list without opening another
/// database connection or hydrating message history during queue admission.
pub(crate) fn wake_allowed(file: &std::path::Path, plugin_id: &str) -> Result<bool, String> {
    let snapshot: Value = match std::fs::File::open(file) {
        Ok(file) => serde_json::from_reader(std::io::BufReader::new(file)).map_err(error)?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(error(err)),
    };
    Ok(snapshot["lumoSettings"]["allowPluginWake"] == true
        && authorized_plugin(&snapshot, plugin_id).is_ok())
}

fn initial_permission<'a>(snapshot: &'a Value, settings: &'a Value) -> &'a str {
    let legacy = snapshot["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|session| session["id"] == snapshot["activeSession"]);
    [
        settings["permissionMode"].as_str(),
        snapshot["defaultPermissionMode"].as_str(),
        legacy.and_then(|session| session["permissionMode"].as_str()),
    ]
    .into_iter()
    .flatten()
    .find(|mode| matches!(*mode, "ask" | "auto" | "full"))
    .unwrap_or("auto")
}

fn resolve_concierge_agent(snapshot: &Value) -> Result<(String, Value), String> {
    let settings = &snapshot["lumoSettings"];
    let agents = snapshot["agents"].as_array();
    let usable = |id: &str| {
        agents.is_some_and(|list| {
            list.iter()
                .any(|a| a["id"] == id && a["protocol"].as_str() != Some("a2a"))
        })
    };
    let agent_id = settings["agentId"]
        .as_str()
        .filter(|id| !id.is_empty() && usable(id))
        .map(str::to_owned)
        .or_else(|| {
            agents.and_then(|list| {
                list.iter()
                    .find(|a| a["protocol"].as_str() != Some("a2a") && a["id"].is_string())
                    .and_then(|a| a["id"].as_str())
                    .map(str::to_owned)
            })
        })
        .ok_or_else(|| "请先在「设置 → Lumo 管家」中配置可用的 Agent".to_owned())?;
    Ok((agent_id, settings.clone()))
}

fn ensure_concierge_session(
    tx: &rusqlite::Transaction<'_>,
    snapshot: &mut Value,
    stamp: &str,
    at: u64,
    cwd_fallback: impl FnOnce(&str) -> Result<String, String>,
) -> Result<(Value, Vec<StoredEvent>), String> {
    if let Some(active) = snapshot["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|s| s["kind"] == "lumo" && !s["archivedAt"].is_number())
        .cloned()
    {
        return Ok((active, vec![]));
    }
    if let Some(archived_id) = snapshot["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|s| s["kind"] == "lumo" && s["archivedAt"].is_number())
        .and_then(|s| s["id"].as_str())
        .map(str::to_owned)
    {
        let committed = crate::host_sessions::commit_change(
            tx,
            &format!("lumo-plugin-unarchive-{stamp}"),
            &archived_id,
            snapshot,
            crate::host_sessions::Change {
                collection: crate::host_sessions::Collection::Sessions,
                id: archived_id.clone(),
                value: json!({"archivedAt": Value::Null}),
            },
        )?;
        snapshot["hostSessionRevision"] = json!(committed.publication.revision);
        if let Some(sessions) = snapshot["sessions"].as_array_mut() {
            if let Some(item) = sessions.iter_mut().find(|s| s["id"] == archived_id) {
                item["archivedAt"] = Value::Null;
            }
        }
        let session = snapshot["sessions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|s| s["id"] == archived_id)
            .cloned()
            .ok_or("恢复 Lumo 管家会话失败")?;
        return Ok((session, committed.event.into_iter().collect()));
    }
    let (agent_id, settings) = resolve_concierge_agent(snapshot)?;
    let id = format!("lumo-concierge-{}", uuid::Uuid::new_v4());
    let directory = cwd_fallback(&id)?;
    let mut session = json!({
        "id": id,
        "kind": "lumo",
        "name": "Lumo",
        "renamed": true,
        "workspaceId": "",
        "directory": directory,
        "agentId": agent_id,
        "profileId": settings["profileId"].as_str().unwrap_or(""),
        "mode": "single",
        "roleIds": [],
        "permissionMode": initial_permission(snapshot, &settings),
        "contextIds": [],
        "status": "idle",
        "messages": [],
        "nativeIds": {},
        "created": at,
    });
    for key in ["providerInstanceId", "nativeModel", "reasoningEffort"] {
        if let Some(value) = settings.get(key).filter(|v| !v.is_null()) {
            session[key] = value.clone();
        }
    }
    let committed = crate::host_sessions::commit_creation(
        tx,
        &format!("lumo-plugin-create-{stamp}"),
        &id,
        "lumo.session.create",
        snapshot,
        &crate::host_sessions::Mutation {
            changes: vec![],
            create: vec![session.clone()],
            invalidate_native: vec![],
            archive: Default::default(),
            relocate: Default::default(),
        },
    )?;
    snapshot["hostSessionRevision"] = json!(committed.publication.revision);
    if !snapshot["sessions"].is_array() {
        snapshot["sessions"] = json!([]);
    }
    snapshot["sessions"]
        .as_array_mut()
        .ok_or("会话列表无效")?
        .push(session.clone());
    Ok((session, committed.event.into_iter().collect()))
}

pub(super) fn execute(
    store: &HostStore,
    mut snapshot: Value,
    plugin_id: &str,
    request: PushRequest,
    root: &std::path::Path,
    cwd_fallback: impl FnOnce(&str) -> Result<String, String>,
) -> Result<PushOutcome, String> {
    let plugin = authorized_plugin(&snapshot, plugin_id)?;
    let plugin_name: String = plugin["manifest"]["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(plugin_id)
        .chars()
        .take(120)
        .collect();
    let validated = validate_request(request)?;
    let fingerprint = host_store::fingerprint(&json!({
        "mode": validated.mode,
        "title": validated.title,
        "text": validated.text,
        "sourceRef": validated.source_ref,
        "workspaceIds": validated.workspace_ids,
        "desktopNotify": validated.desktop_notify,
    }));
    let db = store.connection()?;
    runtime::schema(&db)?;
    let tx = write_transaction(&db)?;
    let existing: Option<(String, String, String, String, Option<String>)> = tx
        .query_row(
            "SELECT fingerprint,mode,session_id,message_id,run_id FROM lumo_plugin_pushes WHERE plugin_id=?1 AND idempotency_key=?2",
            params![plugin_id, validated.idempotency_key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()
        .map_err(error)?;
    if let Some((old_fp, old_mode, session_id, message_id, run_id)) = existing {
        if old_fp != fingerprint {
            return Err("相同的 idempotencyKey 已用于不同内容，请更换新的 idempotencyKey".into());
        }
        let status = if old_mode == "wake" {
            "queued".to_owned()
        } else {
            "delivered".to_owned()
        };
        tx.commit().map_err(error)?;
        return Ok(PushOutcome {
            receipt: PushReceipt {
                session_id,
                message_id,
                mode: old_mode,
                run_id,
                deduplicated: true,
                status,
            },
            events: vec![],
            start_queue: false,
            notify_banner: None,
        });
    }
    if validated.mode == "wake" && snapshot["lumoSettings"]["allowPluginWake"] != true {
        return Err(
            "未开启「允许插件唤醒 Lumo 管家自动处理事件」，请在「设置 → Lumo 管家」中开启后重试"
                .into(),
        );
    }
    let at = host_store::now();
    let cutoff = at.saturating_sub(RATE_WINDOW_MS) as i64;
    let recent: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM lumo_plugin_pushes WHERE plugin_id=?1 AND mode=?2 AND created_at>=?3",
            params![plugin_id, validated.mode, cutoff],
            |row| row.get(0),
        )
        .map_err(error)?;
    let limit = if validated.mode == "wake" {
        MAX_WAKE_PER_MINUTE
    } else {
        MAX_NOTIFY_PER_MINUTE
    };
    if recent >= limit {
        return Err(format!(
            "插件向 Lumo 管家推送过于频繁，请稍后重试（{} 模式每分钟最多 {} 次）",
            validated.mode, limit
        ));
    }
    let stamp = host_store::fingerprint(&json!([plugin_id, validated.idempotency_key]));
    let mut cwd_holder = Some(cwd_fallback);
    let (session, mut events) = ensure_concierge_session(&tx, &mut snapshot, &stamp, at, |id| {
        cwd_holder.take().ok_or("会话目录生成器不可用")?(id)
    })?;
    let session_id = session["id"].as_str().ok_or("管家会话缺少标识")?.to_owned();
    let mut plugin_push_meta = json!({
        "pluginId": plugin_id,
        "pluginName": plugin_name,
        "mode": validated.mode,
        "idempotencyKey": validated.idempotency_key,
    });
    if let Some(title) = &validated.title {
        plugin_push_meta["title"] = json!(title);
    }
    if let Some(source_ref) = &validated.source_ref {
        plugin_push_meta["sourceRef"] = json!(source_ref);
    }
    if !validated.workspace_ids.is_empty() {
        plugin_push_meta["workspaceIds"] = json!(validated.workspace_ids);
    }
    let (message_id, run_id, status, start_queue) = if validated.mode == "notify" {
        let message_id = format!("lumo-plugin-push-{stamp}");
        let row = json!({
            "id": message_id,
            "role": "assistant",
            "name": plugin_name,
            "time": at,
            "status": "completed",
            "lumoProgress": true,
            "pluginPush": plugin_push_meta,
            "blocks": [{"id": format!("{message_id}-text"), "type": "text", "text": validated.text}]
        });
        let publication =
            crate::host_sessions::commit_lumo_message(&tx, &session_id, &snapshot, row)?;
        events.extend(publication.event);
        (message_id, None, "delivered".to_owned(), false)
    } else {
        let message_id = format!("lumo-plugin-wake-{stamp}");
        let run_id = format!("lumo-plugin-run-{stamp}");
        let assistant_id = format!("lumo-plugin-reply-{stamp}");
        let message = json!({
            "id": message_id,
            "role": "user",
            "name": plugin_name,
            "time": at,
            "mentionIds": ["lumo:guide"],
            "pluginPush": plugin_push_meta,
            "blocks": [{"id": format!("{message_id}-text"), "type": "text", "text": validated.text}]
        });
        let mut logical = session.clone();
        logical["messages"]
            .as_array_mut()
            .ok_or("管家会话缺少消息列表")?
            .push(message.clone());
        let cwd = match session["directory"].as_str().filter(|s| !s.is_empty()) {
            Some(path) => path.to_owned(),
            None => match snapshot["workspaces"]
                .as_array()
                .and_then(|ws| ws.iter().find(|w| w["id"] == session["workspaceId"]))
                .and_then(|w| w["path"].as_str())
                .filter(|s| !s.is_empty())
            {
                Some(path) => path.to_owned(),
                None => cwd_holder.take().ok_or("管家执行目录不可用")?(&session_id)?,
            },
        };
        let plan = crate::host_preparation::prepare_with_history(
            SingleTurnPreparation {
                configuration: crate::host_preparation::execution_configuration(&snapshot),
                session: logical,
                agent_id: session["agentId"].as_str().unwrap_or("codex").into(),
                profile_id: session["profileId"].as_str().unwrap_or("").into(),
                cwd,
                run_id: run_id.clone(),
                assistant_id,
                time: at,
                retry: false,
                queued: true,
            },
            Some(root),
        )?;
        let spec = crate::host_queue_runtime::PreparedTurn {
            request: plan.request,
            assistant: plan.assistant,
            resume_prompt: plan.resume_prompt,
            context_runs: plan.context_runs,
            predecessor: None,
            allow_failure: true,
            immediate: false,
            require_confirmation: false,
            replay: false,
        };
        let (_, queue_events) = crate::host_queue::mutate_on(
            &tx,
            &format!("lumo-plugin-wake-{stamp}"),
            &session_id,
            crate::host_queue::Mutation::Schedule { message, spec },
        )?;
        events.extend(queue_events);
        (message_id, Some(run_id), "queued".to_owned(), true)
    };
    tx.execute(
        "INSERT INTO lumo_plugin_pushes(plugin_id,idempotency_key,fingerprint,mode,session_id,message_id,run_id,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            plugin_id,
            validated.idempotency_key,
            fingerprint,
            validated.mode,
            session_id,
            message_id,
            run_id,
            at as i64
        ],
    )
    .map_err(error)?;
    tx.commit().map_err(error)?;
    let notify_banner = if validated.desktop_notify
        && snapshot["activeSession"].as_str() != Some(session_id.as_str())
    {
        let banner_title = match validated.title.as_deref() {
            Some(title) => format!("{plugin_name} · {title}"),
            None => format!("{plugin_name} · Lumo 管家"),
        };
        let banner_body = truncate_utf8(&validated.text, 500);
        Some((banner_title, banner_body))
    } else {
        None
    };
    Ok(PushOutcome {
        receipt: PushReceipt {
            session_id,
            message_id,
            mode: validated.mode,
            run_id,
            deduplicated: false,
            status,
        },
        events,
        start_queue,
        notify_banner,
    })
}

#[tauri::command]
pub(crate) async fn plugin_concierge_push(
    app: AppHandle,
    plugin_id: String,
    request: PushRequest,
) -> Result<PushReceipt, String> {
    let next = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let hub = next.state::<crate::Hub>();
        let _lock = hub.save_lock.blocking_lock();
        let snapshot = crate::host_snapshot::load_compact(&hub.file, &hub.host)?;
        let hub_file = hub.file.clone();
        let root = hub_file.parent().ok_or("应用目录不可用")?;
        execute(&hub.host, snapshot, &plugin_id, request, root, |id| {
            let dir = root.join("chats").join(id);
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            Ok(dir.to_string_lossy().into())
        })
    })
    .await
    .map_err(error)??;
    if !outcome.events.is_empty() {
        crate::host_execution::publish(&app, outcome.events);
    }
    if outcome.start_queue {
        crate::host_queue_runtime::start(app.clone(), outcome.receipt.session_id.clone());
    }
    if let Some((title, body)) = outcome.notify_banner {
        let _ = crate::notifications::show_system(&app, &title, &body);
    }
    Ok(outcome.receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task_inbox::tests::Directory;

    struct Fixture {
        root: std::path::PathBuf,
        store: HostStore,
        snapshot: Value,
        _cleanup: Directory,
    }

    impl Fixture {
        fn new(permissions: &[&str], allow_plugin_wake: bool) -> Self {
            let root = std::env::temp_dir().join(format!("lumo-push-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            let cleanup = Directory(root.clone());
            let store = HostStore::open(&root).unwrap();
            crate::host_queue::schema(&store).unwrap();
            super::super::super::schema(&store).unwrap();
            let fixture: Value = serde_json::from_str(include_str!(
                "../../../../../../packages/protocol/fixtures/single-turn-preparation-v1.json"
            ))
            .unwrap();
            let mut snapshot = fixture["samples"][0]["input"]["configuration"].clone();
            snapshot["sessions"] = json!([{
                "id": "manager",
                "kind": "lumo",
                "mode": "single",
                "agentId": "codex",
                "profileId": "",
                "permissionMode": "ask",
                "directory": root,
                "messages": []
            }]);
            snapshot["workspaces"] = json!([{"id": "project", "name": "项目", "path": root}]);
            snapshot["version"] = json!(1);
            snapshot["hostEventCursor"] = json!(0);
            snapshot["hostSessionRevision"] = json!(0);
            snapshot["activeSession"] = json!("other-session");
            snapshot["lumoSettings"] = json!({
                "agentId": "codex",
                "allowPluginWake": allow_plugin_wake
            });
            snapshot["plugins"] = json!([{
                "id": "madoka.wecom-bridge",
                "enabled": true,
                "manifest": {
                    "id": "madoka.wecom-bridge",
                    "name": "魔法小圆 · 企微助手",
                    "permissions": permissions
                }
            }]);
            Self {
                root,
                store,
                snapshot,
                _cleanup: cleanup,
            }
        }

        fn push(&mut self, request: PushRequest) -> Result<PushOutcome, String> {
            let dir = self.root.clone();
            execute(
                &self.store,
                crate::host_sessions::rebase(&self.store, &self.snapshot)?,
                "madoka.wecom-bridge",
                request,
                &self.root,
                move |id| {
                    let path = dir.join(id);
                    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
                    Ok(path.to_string_lossy().into())
                },
            )
        }
    }

    #[test]
    fn dropping_fixture_removes_its_database_and_directory() {
        let fixture = Fixture::new(&["concierge.push"], false);
        let root = fixture.root.clone();
        assert!(fixture.store.identity().is_file());
        drop(fixture);
        assert!(!root.try_exists().unwrap());
    }

    fn sample_request(key: &str, mode: &str) -> PushRequest {
        PushRequest {
            idempotency_key: key.into(),
            mode: mode.into(),
            title: Some("企微新需求".into()),
            text: "请检查线上构建告警并生成摘要。".into(),
            source_ref: Some(SourceRef {
                label: "查看企微原始会话".into(),
                url: Some("https://example.com/chat/123".into()),
            }),
            workspace_ids: Some(vec!["project".into()]),
            desktop_notify: Some(true),
        }
    }

    #[test]
    fn rejects_missing_permission_or_disabled_plugin() {
        let mut f = Fixture::new(&["notifications.send"], false);
        assert!(f
            .push(sample_request("k1", "notify"))
            .unwrap_err()
            .contains("concierge.push"));
        f.snapshot["plugins"][0]["manifest"]["permissions"] = json!(["concierge.push"]);
        f.snapshot["plugins"][0]["enabled"] = json!(false);
        assert!(f
            .push(sample_request("k1", "notify"))
            .unwrap_err()
            .contains("停用"));
    }

    #[test]
    fn notify_delivers_idempotently_and_rejects_conflicting_payload() {
        let mut f = Fixture::new(&["concierge.push"], false);
        let first = f.push(sample_request("notify-1", "notify")).unwrap();
        assert_eq!(first.receipt.session_id, "manager");
        assert_eq!(first.receipt.status, "delivered");
        assert!(!first.receipt.deduplicated);
        assert!(!first.start_queue);
        assert!(first.receipt.run_id.is_none());
        assert_eq!(first.events.len(), 1);
        assert!(first.notify_banner.is_some());

        let replay = f.push(sample_request("notify-1", "notify")).unwrap();
        assert_eq!(replay.receipt.message_id, first.receipt.message_id);
        assert!(replay.receipt.deduplicated);
        assert!(replay.events.is_empty());
        assert!(replay.notify_banner.is_none());

        let mut conflict = sample_request("notify-1", "notify");
        conflict.text = "篡改后的内容".into();
        assert!(f.push(conflict).unwrap_err().contains("idempotencyKey"));
        let mut conflict = sample_request("notify-1", "notify");
        conflict.desktop_notify = Some(false);
        assert!(f.push(conflict).unwrap_err().contains("idempotencyKey"));

        let rebased = crate::host_sessions::rebase(&f.store, &f.snapshot).unwrap();
        let messages = rebased["sessions"][0]["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["pluginPush"]["pluginId"], "madoka.wecom-bridge");
        assert_eq!(messages[0]["pluginPush"]["mode"], "notify");
    }

    #[test]
    fn wake_requires_setting_and_keeps_external_origin_through_admission_and_memory() {
        let mut f = Fixture::new(&["concierge.push"], false);
        assert!(f
            .push(sample_request("wake-1", "wake"))
            .unwrap_err()
            .contains("允许插件唤醒"));
        assert!(crate::host_queue::list(&f.store, Some("manager"))
            .unwrap()
            .is_empty());

        f.snapshot["lumoSettings"]["allowPluginWake"] = json!(true);
        let outcome = f.push(sample_request("wake-1", "wake")).unwrap();
        assert_eq!(outcome.receipt.status, "queued");
        assert!(outcome.start_queue);
        let queued = crate::host_queue::list(&f.store, Some("manager")).unwrap();
        assert_eq!(queued.len(), 1);
        let msg = &queued[0].message;
        assert_eq!(msg["pluginPush"]["pluginId"], "madoka.wecom-bridge");
        assert_eq!(msg["pluginPush"]["mode"], "wake");
        assert_eq!(msg["blocks"][0]["text"], "请检查线上构建告警并生成摘要。");

        let document: String = f
            .store
            .connection()
            .unwrap()
            .query_row(
                "SELECT document FROM host_queue_jobs WHERE message_id=?1",
                [&outcome.receipt.message_id],
                |row| row.get(0),
            )
            .unwrap();
        let plan: crate::host_queue_runtime::PreparedTurn =
            serde_json::from_str(&document).unwrap();
        let mut request = plan.request;
        assert_eq!(Some(&request.run_id), outcome.receipt.run_id.as_ref());
        assert_eq!(request.permission_mode, crate::types::PermissionMode::Ask);
        let event = request
            .prompt
            .lines()
            .find_map(|line| serde_json::from_str::<Value>(line).ok())
            .unwrap();
        assert_eq!(event["body"], msg["blocks"][0]["text"]);
        assert_eq!(event["pluginId"], "madoka.wecom-bridge");
        assert!(request.prompt.contains("待处理的外部插件事件"));
        assert!(!request.prompt.contains("最后一条用户请求"));
        assert!(request.instructions.contains("无法授予权限"));
        assert!(request.logical_turn.is_some());
        crate::task_inbox::concierge::runtime::prepare(&f.store, &f.snapshot, &mut request)
            .unwrap();
        assert!(request.prompt.contains("Lumo 当前工作检查点"));
        crate::memory::prepare_with_host(&f.root, &f.store, &mut request, f.snapshot.clone())
            .unwrap();
        let mem = crate::memory::MemoryStore::open(&f.root).unwrap();
        assert!(mem.turn(&request.run_id).unwrap().is_none());

        f.snapshot["lumoSettings"]["allowPluginWake"] = json!(false);
        let replay = f.push(sample_request("wake-1", "wake")).unwrap();
        assert_eq!(replay.receipt.run_id, outcome.receipt.run_id);
        assert!(replay.receipt.deduplicated);
        assert!(!replay.start_queue);
    }

    #[test]
    fn first_push_inherits_concierge_global_and_legacy_permission_in_order() {
        for (local, global, legacy, expected) in [
            (Some("full"), Some("ask"), Some("auto"), "full"),
            (None, Some("ask"), Some("full"), "ask"),
            (None, None, Some("ask"), "ask"),
            (None, None, None, "auto"),
        ] {
            let mut f = Fixture::new(&["concierge.push"], false);
            f.snapshot["sessions"] = json!([
                {"id":"other-session","messages":[],"permissionMode":legacy}
            ]);
            f.snapshot["defaultPermissionMode"] = json!(global);
            f.snapshot["lumoSettings"]["permissionMode"] = json!(local);
            let push = f.push(sample_request("first", "notify")).unwrap();
            let projected = crate::host_sessions::rebase(&f.store, &f.snapshot).unwrap();
            let created = projected["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["id"] == push.receipt.session_id)
                .unwrap();
            assert_eq!(created["permissionMode"], expected);
            assert_eq!(created["messages"].as_array().unwrap().len(), 1);
        }
    }

    #[test]
    fn concurrent_retries_share_one_durable_delivery() {
        let f = Fixture::new(&["concierge.push"], false);
        let mut receipts = std::thread::scope(|scope| {
            let deliver = || {
                execute(
                    &f.store,
                    f.snapshot.clone(),
                    "madoka.wecom-bridge",
                    sample_request("same-key", "notify"),
                    &f.root,
                    |_| unreachable!("already has a concierge session"),
                )
                .unwrap()
                .receipt
            };
            let other = scope.spawn(deliver);
            vec![deliver(), other.join().unwrap()]
        });
        receipts.sort_by_key(|receipt| receipt.deduplicated);
        assert!(!receipts[0].deduplicated);
        assert!(receipts[1].deduplicated);
        assert_eq!(receipts[0].message_id, receipts[1].message_id);
        let snapshot = crate::host_sessions::rebase(&f.store, &f.snapshot).unwrap();
        assert_eq!(
            snapshot["sessions"][0]["messages"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(crate::host_queue::list(&f.store, Some("manager"))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn rate_limits_notify_and_wake_independently() {
        let mut f = Fixture::new(&["concierge.push"], true);
        for i in 0..MAX_WAKE_PER_MINUTE {
            assert!(f.push(sample_request(&format!("w-{i}"), "wake")).is_ok());
        }
        assert!(f
            .push(sample_request("w-overflow", "wake"))
            .unwrap_err()
            .contains("过于频繁"));
        for i in 0..MAX_NOTIFY_PER_MINUTE {
            let mut request = sample_request(&format!("n-{i}"), "notify");
            request.desktop_notify = Some(false);
            assert!(f.push(request).unwrap().notify_banner.is_none());
        }
        assert!(f
            .push(sample_request("n-overflow", "notify"))
            .unwrap_err()
            .contains("过于频繁"));
        f.store
            .connection()
            .unwrap()
            .execute("UPDATE lumo_plugin_pushes SET created_at=0", [])
            .unwrap();
        assert!(f.push(sample_request("n-overflow", "notify")).is_ok());
        assert!(f.push(sample_request("w-overflow", "wake")).is_ok());
    }

    #[test]
    fn creates_concierge_session_when_missing_and_rejects_unsafe_source_url() {
        let mut f = Fixture::new(&["concierge.push"], false);
        f.snapshot["sessions"] = json!([]);
        let mut bad = sample_request("bad-url", "notify");
        bad.source_ref.as_mut().unwrap().url = Some("javascript:alert(1)".into());
        assert!(f.push(bad).unwrap_err().contains("http://"));

        let created = f.push(sample_request("first-notify", "notify")).unwrap();
        assert!(created.receipt.session_id.starts_with("lumo-concierge-"));
        assert_eq!(created.events.len(), 2);
    }
}
