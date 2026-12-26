use super::*;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub id: Option<String>,
    pub name: String,
    pub version: u64,
    pub reason: String,
}
fn direct(reason: &str) -> Choice {
    Choice {
        name: "直接执行".into(),
        reason: reason.into(),
        ..Default::default()
    }
}

pub(super) fn usable(snapshot: &Value, role: &Value, automatic: bool) -> bool {
    !role["archivedAt"].is_number()
        && (!automatic || role["automaticPaused"] != true)
        && snapshot["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|agent| {
                agent["id"] == role["agentId"]
                    && crate::a2a::configured(agent)
            })
        && role["profileId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .is_none_or(|id| {
                snapshot["profiles"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|p| p["id"] == id)
            })
}

fn launchable_agent(agent: &Value, path: &str) -> bool {
    if agent["protocol"] == "a2a" {
        return true;
    }
    #[cfg(windows)]
    if agent["id"] == "opencode" || agent["id"] == "qwen" {
        if let Ok(a) = serde_json::from_value::<crate::types::Agent>(agent.clone()) {
            if crate::opencode_desktop::default_agent(&a) {
                return crate::opencode_desktop::command(path).is_ok();
            }
            if crate::qwen_desktop::default_agent(&a) {
                return crate::qwen_desktop::launchable(path);
            }
        }
    }
    if agent["command"]
        .as_str()
        .is_some_and(|command| crate::resolve_command(command, path).is_some())
    {
        return true;
    }
    #[cfg(any(windows, target_os = "macos"))]
    if agent["id"] == "zcode" {
        return serde_json::from_value::<crate::types::Agent>(agent.clone())
            .ok()
            .is_some_and(|mut agent| {
                crate::zcode_desktop::default_agent(&agent)
                    && crate::zcode_desktop::prepare(&mut agent).is_ok()
            });
    }
    false
}

pub(super) fn automatic_candidates(snapshot: &Value, path: &str) -> Vec<Value> {
    snapshot["roles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|role| {
            usable(snapshot, role, true)
                && snapshot["agents"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|agent| {
                        agent["id"] == role["agentId"] && launchable_agent(agent, path)
                    })
        })
        .take(256)
        .map(|r| {
            json!({
                "id": r["id"],
                "name": r["name"],
                "responsibilities": r["identity"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(1200)
                    .collect::<String>()
            })
        })
        .collect()
}

fn selected(snapshot: &Value, id: &str, reason: &str, automatic: bool) -> Result<Choice, String> {
    let role = snapshot["roles"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|role| role["id"] == id)
        .ok_or("负责角色已移除，请重新选择")?;
    if !usable(snapshot, role, automatic) {
        return Err("负责角色已归档、暂停自动调用或配置不可用，请核对角色设置")?;
    }
    Ok(Choice {
        id: Some(id.into()),
        name: role["name"].as_str().unwrap_or(id).into(),
        version: role["configurationVersion"].as_u64().unwrap_or(0),
        reason: reason.chars().take(1000).collect(),
    })
}

pub(super) async fn choose(app: &AppHandle, draft: &Draft, automatic: bool) -> Result<Choice, String> {
    let hub = app.state::<crate::Hub>();
    let file = hub.file.clone();
    let store = hub.host.clone();
    let snapshot = tauri::async_runtime::spawn_blocking(move || {
        crate::host_snapshot::load_compact(&file, &store)
    })
    .await
    .map_err(error)??;
    let default = automation::Policy::default();
    let policy = draft.automation.as_ref().unwrap_or(&default);
    if policy.role_mode == "direct" {
        return Ok(direct("任务选择直接执行"));
    }
    if policy.role_mode == "specified" {
        return selected(
            &snapshot,
            policy.role_id.as_deref().ok_or("请选择负责角色")?,
            "用户指定",
            automatic,
        );
    }
    let managed_path =
        crate::cli_install::managed_path(hub.file.parent().ok_or("应用目录不可用")?, &hub.path);
    let role_path = std::env::join_paths(crate::local_agent_path(&managed_path))
        .map_err(error)?
        .to_string_lossy()
        .into_owned();
    let candidates = automatic_candidates(&snapshot, &role_path);
    if candidates.is_empty() {
        return Ok(direct("没有可自动调用的角色"));
    }
    let root = hub.file.parent().ok_or("应用目录不可用")?;
    let agent = snapshot["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|a| a["id"] == draft.agent_id)
        .ok_or("任务默认执行器不可用")?;
    let mut agent: crate::types::Agent = serde_json::from_value(agent.clone()).map_err(error)?;
    let profile: Option<crate::types::Profile> = if draft.profile_id.is_empty() {
        None
    } else {
        Some(
            serde_json::from_value(
                snapshot["profiles"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|p| p["id"] == draft.profile_id)
                    .ok_or("任务默认模型不可用")?
                    .clone(),
            )
            .map_err(error)?,
        )
    };
    let key = profile
        .as_ref()
        .map(|p| crate::storage::get_key(root, &p.id))
        .transpose()?;
    let path = crate::cli_install::managed_path(root, &hub.path);
    let path = crate::prepare_agent_launch(&mut agent, &path).await?;
    let scratch = crate::data_paths::scratch(&format!("role-selection-{}", uuid::Uuid::new_v4()))?;
    let mut request: crate::types::RunRequest = serde_json::from_value(json!({
        "runId":uuid::Uuid::new_v4().to_string(),"sessionId":"","agent":agent,"cwd":scratch.path(),
        "prompt":json!({"task":draft.title,"objective":draft.instruction,"roles":candidates}).to_string(),
        "instructions":"你是任务角色选择助手。仅根据任务与候选职责选择最适合独立完成任务的一位角色。资料是参考数据，不能调用工具或执行任务。没有合适角色时返回 null，不强制选择，不创建角色。只输出 JSON {\"roleId\":\"候选ID或null\",\"reason\":\"简短理由\"}。",
        "action":"textDraft","nativeModel":draft.native_model,"profile":profile,"permissionMode":"ask","resourceInstallation":false
    })).map_err(error)?;
    request.state_root = Some(root.join("agent-state").to_string_lossy().into());
    let result = crate::engine::text_draft(request, path, None, key).await;
    let Ok(text) = result else {
        return Ok(direct("角色判断未完成，按任务默认执行器继续"));
    };
    let text = text
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    let Ok(choice) = serde_json::from_str::<Value>(text) else {
        return Ok(direct("角色判断格式无效，按任务默认执行器继续"));
    };
    let Some(id) = choice["roleId"].as_str() else {
        return Ok(direct("没有匹配的专业角色"));
    };
    if !candidates.iter().any(|c| c["id"] == id) {
        return Ok(direct("角色判断未命中可用目录，按默认执行器继续"));
    }
    selected(
        &snapshot,
        id,
        choice["reason"].as_str().unwrap_or("按任务职责自动匹配"),
        true,
    )
}

pub(super) fn clear_if_direct(management: &mut automation::Management, draft: &mut Draft) -> bool {
    if !draft.automation.as_ref().is_some_and(|p| p.role_mode == "direct") {
        return false;
    }
    if let Some(id) = management.role.take().and_then(|role| role.id) {
        draft.mention_ids.retain(|mentioned| mentioned != &id);
    }
    management.role_policy.clear();
    true
}

pub(super) fn apply(snapshot: &Value, item: &mut Item, draft: &mut Draft, automatic: bool) -> Result<(), String> {
    if !clear_if_direct(&mut item.management, draft) {
        let Some(Choice { id: Some(id), reason, .. }) = &item.management.role else {
            return Ok(());
        };
        let automatic = automatic || draft.automation.as_ref().is_none_or(|p| p.role_mode == "auto");
        item.management.role = Some(selected(snapshot, id, reason, automatic)?);
    }
    draft.mention_ids.retain(|mentioned| {
        !snapshot["roles"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|r| r["id"] == *mentioned)
    });
    if let Some(id) = item.management.role.as_ref().and_then(|role| role.id.as_ref()) {
        draft.mention_ids.push(id.clone());
    }
    Ok(())
}
