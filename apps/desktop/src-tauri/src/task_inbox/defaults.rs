use super::*;

/// Settings shared by tasks on one execution computer. Scheduling controls
/// live in `automation`, while these values also apply to manually started
/// tasks and therefore have their own durable record.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub revision: u64,
    pub permission_mode: crate::types::PermissionMode,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub native_model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            revision: 0,
            permission_mode: crate::types::PermissionMode::Ask,
            agent_id: None,
            profile_id: None,
            native_model: None,
            reasoning_effort: None,
            role_mode: None,
            role_id: None,
        }
    }
}

pub(super) fn schema(store: &HostStore) -> Result<(), String> {
    store
        .connection()?
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS task_defaults_settings(
                id INTEGER PRIMARY KEY CHECK(id=1),
                revision INTEGER NOT NULL,
                document TEXT NOT NULL
            );",
        )
        .map_err(error)
}

fn settings_on(db: &rusqlite::Connection) -> Result<Settings, String> {
    let raw: Option<String> = db
        .query_row(
            "SELECT document FROM task_defaults_settings WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(error)?;
    if let Some(raw) = raw {
        return serde_json::from_str(&raw).map_err(error);
    }
    // Older installations stored the permission fallback next to scheduling
    // controls. Read it once so upgrading does not change task behavior.
    let legacy = super::automation::settings_on(db)?;
    Ok(Settings {
        permission_mode: legacy
            .default_permission_mode
            .unwrap_or(crate::types::PermissionMode::Ask),
        ..Default::default()
    })
}

pub(crate) fn settings(store: &HostStore) -> Result<Settings, String> {
    settings_on(&store.connection()?)
}

pub(super) fn apply_role_on(db: &rusqlite::Connection, draft: &mut Draft) -> Result<(), String> {
    if draft.automation.is_none() {
        let settings = settings_on(db)?;
        if let Some(role_mode) = settings.role_mode.filter(|mode| mode != "auto") {
            draft.automation = Some(automation::Policy {
                role_mode,
                role_id: settings.role_id,
                ..Default::default()
            });
        }
    }
    Ok(())
}

pub(super) fn apply(settings: &Settings, draft: &mut Draft) {
    if draft.permission_mode == "default" {
        draft.permission_mode = match settings.permission_mode {
            crate::types::PermissionMode::Ask => "ask",
            crate::types::PermissionMode::Auto => "auto",
            crate::types::PermissionMode::Full => "full",
        }
        .into();
    }
    if draft.agent_id.is_empty() {
        if let Some(agent_id) = settings.agent_id.as_deref() {
            draft.agent_id = agent_id.into();
        }
    }
    let model_defaults_apply = settings
        .agent_id
        .as_deref()
        .is_none_or(|agent_id| agent_id == draft.agent_id);
    if model_defaults_apply {
        let inherits_model = draft.profile_id.is_empty() && draft.native_model.is_none();
        if inherits_model {
            if let Some(profile_id) = settings.profile_id.as_deref() {
                draft.profile_id = profile_id.into();
            } else if let Some(native_model) = settings.native_model.as_deref() {
                draft.native_model = Some(native_model.into());
            }
        }
        if draft.reasoning_effort.is_none() && (draft.agent_id != "cursor" || inherits_model) {
            draft.reasoning_effort = settings.reasoning_effort.clone();
        }
    }
}

fn valid_text(value: &Option<String>, max: usize) -> bool {
    value
        .as_deref()
        .is_none_or(|value| value.len() <= max && !value.chars().any(char::is_control))
}

fn validate(settings: &Settings) -> Result<(), String> {
    if !valid_text(&settings.agent_id, 200)
        || !valid_text(&settings.profile_id, 200)
        || !valid_text(&settings.native_model, 200)
        || !valid_text(&settings.reasoning_effort, 200)
    {
        return Err("任务默认模型配置无效".into());
    }
    for id in [&settings.agent_id, &settings.profile_id]
        .into_iter()
        .flatten()
        .filter(|id| !id.is_empty())
    {
        host_store::valid_id(id)?;
    }
    if settings.profile_id.is_some() && settings.native_model.is_some() {
        return Err("任务默认模型只能选择一种模型配置".into());
    }
    match (settings.role_mode.as_deref(), settings.role_id.as_deref()) {
        (Some("specified"), Some(id)) => host_store::valid_id(id)?,
        (Some("specified"), None) => return Err("请选择默认负责角色".into()),
        (None | Some("auto" | "direct"), None) => {}
        _ => return Err("默认角色分配无效".into()),
    }
    Ok(())
}

fn validate_role(snapshot: &Value, role_id: &str) -> Result<(), String> {
    let available = snapshot["roles"].as_array().into_iter().flatten().any(|role| {
        role["id"] == role_id && super::roles::usable(snapshot, role, false)
    });
    if !available {
        return Err("默认负责角色已移除、归档或配置不可用，请重新选择".into());
    }
    Ok(())
}

fn empty_to_none(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

fn save_on(db: &rusqlite::Connection, mut settings: Settings) -> Result<Settings, String> {
    settings.agent_id = empty_to_none(settings.agent_id);
    settings.profile_id = empty_to_none(settings.profile_id);
    settings.native_model = empty_to_none(settings.native_model);
    settings.reasoning_effort = empty_to_none(settings.reasoning_effort);
    validate(&settings)?;
    let revision: i64 = db
        .query_row(
            "SELECT revision FROM task_defaults_settings WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(error)?
        .unwrap_or(0);
    if settings.revision != revision as u64 {
        return Err("任务默认设置已更新，请重新载入后保存".into());
    }
    if settings.role_mode.is_none() && revision > 0 {
        let previous = settings_on(db)?;
        settings.role_mode = previous.role_mode;
        settings.role_id = previous.role_id;
    }
    settings.revision += 1;
    db.execute(
        "INSERT INTO task_defaults_settings VALUES(1,?1,?2)
         ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,document=excluded.document",
        rusqlite::params![
            settings.revision as i64,
            serde_json::to_string(&settings).map_err(error)?
        ],
    )
    .map_err(error)?;
    Ok(settings)
}

fn save_settings(store: &HostStore, settings: Settings) -> Result<Settings, String> {
    let db = store.connection()?;
    let tx = write_transaction(&db)?;
    let settings = save_on(&tx, settings)?;
    tx.commit().map_err(error)?;
    Ok(settings)
}

#[tauri::command]
pub async fn task_defaults_settings(app: AppHandle) -> Result<Settings, String> {
    let store = app.state::<crate::Hub>().host.clone();
    tauri::async_runtime::spawn_blocking(move || settings(&store))
        .await
        .map_err(error)?
}

#[tauri::command]
pub async fn task_defaults_save(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    let hub = app.state::<crate::Hub>();
    let store = hub.host.clone();
    let file = hub.file.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        if let Some(role_id) = settings.role_id.as_deref() {
            validate_role(&crate::host_snapshot::load_compact(&file, &store)?, role_id)?;
        }
        save_settings(&store, settings)
    })
        .await
        .map_err(error)??;
    let _ = app.emit("task-defaults-settings-changed", ());
    super::scheduling_changed(&app);
    Ok(result)
}

pub(crate) fn tools() -> Vec<Value> {
    use crate::personal_tools::spec;
    let optional =
        json!({"type":"string","maxLength":200,"description":"省略或传空字符串清除该默认值。"});
    vec![
        spec("task_inbox_defaults_get", "读取本机全局任务默认权限、执行器、模型、思考深度、角色分配和修订号。", json!({}), &[], true),
        spec("task_inbox_defaults_save", "使用最新 revision 保存任务默认设置。profileId 和 nativeModel 只能选一种。角色分配省略时保留，选择 specified 时须填写 roleId。", json!({
            "commandId":crate::personal_tools::id(),"revision":{"type":"integer","minimum":0,"maximum":9007199254740990u64},
            "permissionMode":{"enum":["ask","auto","full"]},
            "agentId":optional,"profileId":optional,"nativeModel":optional,"reasoningEffort":optional,
            "roleMode":{"enum":["auto","specified","direct"]},"roleId":{"type":"string","minLength":1,"maxLength":200}
        }), &["commandId","revision","permissionMode"], false),
    ]
}

pub(crate) async fn dispatch(
    context: &crate::tool_gateway::Context,
    tool: &str,
    args: &Value,
) -> Result<Value, String> {
    if tool == "task_inbox_defaults_get" {
        return serde_json::to_value(task_defaults_settings(context.app.clone()).await?)
            .map_err(error);
    }
    let mut input = args.clone();
    input
        .as_object_mut()
        .ok_or("默认设置无效")?
        .remove("commandId");
    let settings: Settings = serde_json::from_value(input).map_err(error)?;
    let snapshot = context.snapshot().await?;
    if let Some(role_id) = settings.role_id.as_deref() {
        validate_role(&snapshot, role_id)?;
    }
    let exists = |collection: &str, field: &Option<String>| {
        field
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .is_none_or(|id| {
                crate::personal_tools::record(&snapshot, collection, &json!(id)).is_some()
            })
    };
    if !exists("agents", &settings.agent_id) || !exists("profiles", &settings.profile_id) {
        return Err("默认 Agent 或模型配置已移除".into());
    }
    if settings
        .profile_id
        .as_deref()
        .is_some_and(|id| !id.trim().is_empty())
        && crate::personal_tools::record(&snapshot, "agents", &json!(settings.agent_id))
            .is_some_and(|agent| agent["protocol"] == "acp")
    {
        return Err("此 Agent 不支持自定义模型配置".into());
    }
    if settings.permission_mode == crate::types::PermissionMode::Full {
        context
            .run()
            .await?
            .authorize_host_confirmation("确认修改全局任务默认权限", args.clone())
            .await?;
        context.run().await?;
    } else if context.lineage.run_id.is_some() {
        context
            .run()
            .await?
            .authorize_host_operation("更新任务默认设置", args.clone())
            .await?;
        context.run().await?;
    }
    let store = context.app.state::<crate::Hub>().host.clone();
    let source = context.lineage.session_id.clone();
    let command = context
        .lineage
        .parent_id
        .clone()
        .ok_or("缺少工具请求标识")?;
    let request = json!({"module":"task_inbox","tool":tool,"arguments":args});
    let result = tauri::async_runtime::spawn_blocking(move || {
        let db = store.connection()?;
        let tx = write_transaction(&db)?;
        let result = serde_json::to_value(save_on(&tx, settings)?).map_err(error)?;
        crate::personal_tools::record_receipt(&tx, &source, &command, &request, &result)?;
        tx.commit().map_err(error)?;
        Ok::<_, String>(result)
    })
    .await
    .map_err(error)??;
    let _ = context.app.emit("task-defaults-settings-changed", ());
    super::scheduling_changed(&context.app);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_defaults_are_saved_into_new_task_drafts_and_preserve_explicit_choices() {
        let root = crate::data_paths::scratch(&format!("task-role-defaults-{}", uuid::Uuid::new_v4())).unwrap();
        let store = HostStore::open(root.path()).unwrap();
        crate::host_queue::schema(&store).unwrap();
        super::super::schema(&store).unwrap();
        let saved = save_settings(
            &store,
            Settings {
                role_mode: Some("specified".into()),
                role_id: Some("reviewer".into()),
                ..Default::default()
            },
        ).unwrap();
        let saved = save_settings(
            &store,
            Settings { revision: saved.revision, ..Default::default() },
        ).unwrap();
        assert_eq!(saved.role_id.as_deref(), Some("reviewer"));

        let submit_task = |key: &str, policy: Option<automation::Policy>| {
            let mut draft: Draft = serde_json::from_value(json!({
                "title":"评审变更", "instruction":"检查任务交付", "agentId":"codex"
            })).unwrap();
            draft.automation = policy;
            let proposal = Proposal {
                idempotency_key: key.into(),
                draft,
                project_required: false,
                required_parameters: vec![],
                clarification_required: false,
                clarification_note: None,
            };
            let source = Source {
                kind: "schedule".into(),
                id: "review-plan".into(),
                name: "定时评审".into(),
                event_id: key.into(),
                session_id: None,
                evidence: None,
            };
            submit(&store, proposal, source).unwrap()
        };
        let inherited = submit_task("first", None);
        let selected = inherited.draft.automation.as_ref().unwrap();
        assert_eq!(selected.role_mode, "specified");
        assert_eq!(selected.role_id.as_deref(), Some("reviewer"));
        let explicit = submit_task("explicit", Some(automation::Policy::default()));
        assert_eq!(explicit.draft.automation.unwrap().role_mode, "auto");

        save_settings(
            &store,
            Settings { revision: saved.revision, role_mode: Some("direct".into()), ..Default::default() },
        ).unwrap();
        let replay = submit_task("first", None);
        assert_eq!(replay.id, inherited.id);
        assert_eq!(replay.draft.automation.unwrap().role_mode, "specified");
        assert_eq!(submit_task("next", None).draft.automation.unwrap().role_mode, "direct");
        drop(store);
        std::fs::remove_dir_all(root.path()).unwrap();
    }

    #[test]
    fn a_task_inherits_defaults_and_can_override_each_execution_setting() {
        let root =
            std::env::temp_dir().join(format!("lumo-task-defaults-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root).unwrap();
        super::super::schema(&store).unwrap();
        let settings = Settings {
            permission_mode: crate::types::PermissionMode::Auto,
            agent_id: Some("codex".into()),
            native_model: Some("shared-model".into()),
            reasoning_effort: Some("high".into()),
            ..Settings::default()
        };
        let saved = save_settings(&store, settings.clone()).unwrap();
        assert_eq!(saved.revision, 1);
        assert!(save_settings(&store, settings)
            .unwrap_err()
            .contains("已更新"));
        let mut draft: Draft = serde_json::from_value(json!({
            "title":"工作","instruction":"核对默认任务设置","permissionMode":"default"
        }))
        .unwrap();
        let mut overridden: Draft = serde_json::from_value(json!({
            "title":"工作","instruction":"核对独立任务设置","permissionMode":"ask",
            "agentId":"codex","nativeModel":"task-model","reasoningEffort":"low"
        }))
        .unwrap();
        let mut different_agent = draft.clone();
        different_agent.agent_id = "other".into();
        let current = super::settings(&store).unwrap();
        apply(&current, &mut draft);
        apply(&current, &mut overridden);
        apply(&current, &mut different_agent);
        assert_eq!(draft.permission_mode, "auto");
        assert_eq!(draft.agent_id, "codex");
        assert_eq!(draft.native_model.as_deref(), Some("shared-model"));
        assert_eq!(draft.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(overridden.permission_mode, "ask");
        assert_eq!(overridden.native_model.as_deref(), Some("task-model"));
        assert_eq!(overridden.reasoning_effort.as_deref(), Some("low"));
        assert_eq!(different_agent.agent_id, "other");
        assert!(
            different_agent.native_model.is_none() && different_agent.reasoning_effort.is_none()
        );
        let cursor_defaults = Settings {
            agent_id: Some("cursor".into()),
            ..current
        };
        let mut cursor_task: Draft = serde_json::from_value(json!({
            "title":"工作","instruction":"使用指定版本","agentId":"cursor",
            "nativeModel":"grok-4.7-xhigh"
        }))
        .unwrap();
        apply(&cursor_defaults, &mut cursor_task);
        assert_eq!(cursor_task.native_model.as_deref(), Some("grok-4.7-xhigh"));
        assert!(cursor_task.reasoning_effort.is_none());
        cursor_task.native_model = None;
        apply(&cursor_defaults, &mut cursor_task);
        assert_eq!(cursor_task.native_model.as_deref(), Some("shared-model"));
        assert_eq!(cursor_task.reasoning_effort.as_deref(), Some("high"));
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
}
