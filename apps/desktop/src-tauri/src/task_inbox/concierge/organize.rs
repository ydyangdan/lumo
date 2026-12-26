//! Read and apply a bounded plan for turning scattered conversations into
//! project-owned work. The preview is deterministic and the write path uses
//! the host session publication transaction.
use super::*;
use crate::host_sessions;
use rusqlite::OptionalExtension;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const DEFAULT_DAYS: u64 = 30;
const MAX_DAYS: u64 = 3650;
const MAX_ITEMS: usize = 40;

fn text(message: &Value) -> String {
    message["blocks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text" && block["textReference"].is_null())
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn last_activity(session: &Value) -> u64 {
    session["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|message| message["time"].as_u64())
        .max()
        .or_else(|| session["created"].as_u64())
        .unwrap_or(0)
}

fn recent_text(session: &Value) -> String {
    session["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .filter(|message| crate::session_tools::search::public_message(message))
        .map(text)
        .find(|value| !value.trim().is_empty())
        .unwrap_or_default()
}

fn excerpt(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn roots(snapshot: &Value, workspace_id: &str) -> Vec<PathBuf> {
    snapshot["workspaces"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|workspace| workspace["id"] == workspace_id && workspace["hidden"] != true)
        .map(crate::projects::roots)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|root| root["path"].as_str().map(PathBuf::from))
        .filter(|path| path.is_dir())
        .collect()
}

fn workspace_name(snapshot: &Value, workspace_id: Option<&str>) -> Option<String> {
    workspace_id.and_then(|id| {
        snapshot["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|workspace| workspace["id"] == id && workspace["hidden"] != true)
            .and_then(|workspace| workspace["name"].as_str())
            .map(str::to_owned)
    })
}

fn workspace_for_directory(snapshot: &Value, directory: &str) -> Option<(String, String)> {
    let directory = dunce::canonicalize(directory).ok()?;
    let mut matches = Vec::new();
    for workspace in snapshot["workspaces"].as_array().into_iter().flatten() {
        if workspace["hidden"] == true {
            continue;
        }
        let Some(id) = workspace["id"].as_str() else { continue };
        if roots(snapshot, id)
            .iter()
            .filter_map(|root| dunce::canonicalize(root).ok())
            .any(|root| directory.starts_with(&root))
        {
            matches.push((id.to_owned(), workspace["name"].as_str().unwrap_or(id).to_owned()));
        }
    }
    (matches.len() == 1).then(|| matches.remove(0))
}

fn task_owner(db: &rusqlite::Connection, session_id: &str) -> Result<Option<String>, String> {
    let initialized: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_inbox')",
            [],
            |row| row.get(0),
        )
        .map_err(error)?;
    if !initialized {
        return Ok(None);
    }
    db.query_row(
        "SELECT id FROM task_inbox WHERE json_extract(document,'$.sessionId')=?1
         AND state<>'dismissed' LIMIT 1",
        [session_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(error)
}

fn busy(db: &rusqlite::Connection, session_id: &str) -> Result<bool, String> {
    let queued = if db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='host_queue')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(error)?
    {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM host_queue WHERE session_id=?1 AND status IN ('queued','running'))",
            [session_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(error)?
    } else {
        false
    };
    let running = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM host_commands WHERE session_id=?1 AND kind='agent.run' AND status IN ('accepted','running'))",
            [session_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(error)?;
    Ok(queued || running)
}

fn topic_candidates(snapshot: &Value, session: &Value) -> Vec<Value> {
    let title = session["name"].as_str().unwrap_or("");
    let latest = recent_text(session);
    let body = format!("{title} {latest}").to_lowercase();
    let terms = crate::knowledge::terms(title);
    let mut matches = crate::personal_tools::entries(snapshot, "workspaces")
        .filter(|project| project["hidden"] != true)
        .filter_map(|project| {
            let label = project["name"].as_str()?.trim();
            if label.chars().count() < 2 { return None; }
            let exact = body.contains(&label.to_lowercase());
            let shared = crate::knowledge::terms(label).iter().filter(|term| terms.contains(term)).count();
            if !exact && shared < 2 { return None; }
            Some((exact, shared, json!({"workspaceId":project["id"],"name":label,
                "reason":if exact {"会话标题或近期正文提到项目名称"}else{"会话与项目名称含有共同主题"},
                "evidence":excerpt(if title.to_lowercase().contains(&label.to_lowercase()) || !exact {title} else {&latest},240),
                "requiresConfirmation":true})))
        }).collect::<Vec<_>>();
    matches.sort_by(|a,b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    matches.into_iter().take(3).map(|(_,_,value)|value).collect()
}

fn candidate(snapshot: &Value, db: &rusqlite::Connection, session: &Value) -> Result<Value, String> {
    let id = session["id"].as_str().ok_or("会话标识缺失")?;
    let current_id = session["workspaceId"].as_str().filter(|id| !id.is_empty());
    let current_name = workspace_name(snapshot, current_id);
    let (suggested_id, suggested_name, reason) = if let (Some(id), Some(name)) =
        (current_id, current_name.clone())
    {
        (Some(id.to_owned()), Some(name), "已有项目关联")
    } else if let Some(directory) = session["directory"].as_str() {
        match workspace_for_directory(snapshot, directory) {
            Some((id, name)) => (Some(id), Some(name), "工作目录匹配项目"),
            None => (None, None, "没有唯一的项目目录匹配"),
        }
    } else {
        (None, None, "会话没有工作目录")
    };
    let managed_task = task_owner(db, id)?;
    let is_busy = busy(db, id)?;
    let archived = session["archivedAt"].is_number();
    let scheduled = session["scheduleId"].is_string();
    let ordinary = super::followup::ordinary_session(session, "", false)
        && crate::session_tools::search::local_session(session)
        && session["lumoDelegation"].is_null()
        && !session["inboxId"].is_string()
        && !scheduled;
    let skip_reason = if archived {
        Some("会话已归档")
    } else if managed_task.is_some() || session["inboxId"].is_string() {
        Some("会话已由任务管理")
    } else if is_busy {
        Some("会话正在执行")
    } else if scheduled {
        Some("定时会话不自动整理")
    } else if !ordinary {
        Some("仅支持普通单人会话")
    } else if suggested_id.is_none() {
        Some(reason)
    } else {
        None
    };
    let summary = excerpt(&recent_text(session), 700);
    let can_confirm = ordinary && !archived && !is_busy && managed_task.is_none();
    let topics = if can_confirm && suggested_id.is_none() { topic_candidates(snapshot,session) } else {vec![]};
    Ok(json!({
        "sessionId": id,
        "title": session["name"],
        "currentWorkspaceId": current_id,
        "currentWorkspaceName": current_name,
        "suggestedWorkspaceId": suggested_id,
        "suggestedWorkspaceName": suggested_name,
        "matchReason": reason,
        "summary": summary,
        "lastActivity": last_activity(session),
        "messageCount": session["messages"].as_array().map_or(0, Vec::len),
        "managedTaskId": managed_task,
        "busy": is_busy,
        "archived": archived,
        "scheduled": scheduled,
        "skipReason": skip_reason,
        "assignable": skip_reason.is_none(),
        "canConfirmProject": can_confirm,
        "topicCandidates": topics,
    }))
}

fn options(args: &Value) -> (u64, usize, String) {
    let days = args["sinceDays"].as_u64().unwrap_or(DEFAULT_DAYS).clamp(1, MAX_DAYS);
    let limit = (args["limit"].as_u64().unwrap_or(20) as usize).clamp(1, MAX_ITEMS);
    let query = args["query"].as_str().unwrap_or("").trim().to_lowercase();
    (days, limit, query)
}

pub(super) fn preview(
    store: &HostStore,
    snapshot: &Value,
    parent: &str,
    args: &Value,
) -> Result<Value, String> {
    preview_on(&store.connection()?,snapshot,parent,args)
}

fn preview_on(db: &rusqlite::Connection, snapshot: &Value, parent: &str, args: &Value) -> Result<Value,String> {
    let owner = super::owner(snapshot, parent)?;
    let (days, limit, query) = options(args);
    let now = host_store::now();
    let cutoff = now.saturating_sub(days.saturating_mul(86_400_000));
    let mut recent = snapshot["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|session| session["id"] != owner["id"])
        .filter(|session| session["kind"] != "lumo")
        .map(|session| (last_activity(session), session))
        .filter(|(at, _)| *at >= cutoff)
        .filter(|(_, session)| {
            query.is_empty()
                || session["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&query)
                || recent_text(session).to_lowercase().contains(&query)
        })
        .collect::<Vec<_>>();
    recent.sort_by_key(|(at, session)| (std::cmp::Reverse(*at), session["id"].as_str()));
    let items = recent.into_iter().take(limit)
        .map(|(_, session)| candidate(snapshot, db, session))
        .collect::<Result<Vec<_>, _>>()?;
    let fingerprint = host_store::fingerprint(&json!({
        "revision": snapshot["hostSessionRevision"],
        "sinceDays": days,
        "limit": limit,
        "query": query,
        "projects": crate::personal_tools::entries(snapshot,"workspaces").map(|p|
            json!({"id":p["id"],"revision":p["revision"],"hidden":p["hidden"],"name":p["name"],"roots":crate::projects::roots(p)})
        ).collect::<Vec<_>>(),
        "items": items.iter().map(|item| json!({
            "sessionId": item["sessionId"],
            "suggestedWorkspaceId": item["suggestedWorkspaceId"],
            "title": item["title"],
            "lastActivity": item["lastActivity"],
            "topicCandidates": item["topicCandidates"],
            "canConfirmProject": item["canConfirmProject"],
        })).collect::<Vec<_>>(),
    }));
    let mut groups = serde_json::Map::new();
    for item in &items {
        let key = item["suggestedWorkspaceId"]
            .as_str()
            .or(item["currentWorkspaceId"].as_str())
            .unwrap_or("unassigned");
        groups
            .entry(key.to_owned())
            .or_insert_with(|| json!({"workspaceId":if key=="unassigned" {Value::Null}else{json!(key)},"workspaceName":item["suggestedWorkspaceName"].as_str().or(item["currentWorkspaceName"].as_str()).unwrap_or("未关联项目"),"sessionIds":[]}))
            ["sessionIds"].as_array_mut().unwrap().push(item["sessionId"].clone());
    }
    Ok(json!({
        "fingerprint": fingerprint,
        "sinceDays": days,
        "items": items,
        "groups": groups.into_values().collect::<Vec<_>>(),
        "nextActions": [
            "对有唯一项目匹配的会话，可用 lumo_organize_apply 批量关联并重命名",
            "对仍无唯一匹配的会话，先向用户确认项目，再应用整理",
            "整理完成后，对有明确未完成事项的分组用 lumo_dispatch 创建任务"
        ],
    }))
}

fn location_for(
    snapshot: &Value,
    session: &Value,
    workspace_id: &str,
    name: Option<String>,
) -> Result<host_sessions::Location, String> {
    let project = project_work::project(snapshot, workspace_id)?;
    let directories = crate::projects::roots(project)
        .into_iter()
        .filter_map(|root| {
            Some(json!({"id":root["id"],"name":root["name"],"path":root["path"],"projectId":workspace_id}))
        })
        .collect::<Vec<_>>();
    let directory = session["directory"]
        .as_str()
        .filter(|path| Path::new(path).is_dir())
        .map(str::to_owned)
        .or_else(|| directories.iter().find_map(|root|root["path"].as_str().filter(|p|Path::new(p).is_dir()).map(str::to_owned)))
        .or_else(|| project["homePath"].as_str().filter(|p|Path::new(p).is_dir()).map(str::to_owned))
        .ok_or("目标项目没有可用工作目录，请先编辑项目")?;
    Ok(host_sessions::Location {
        directory,
        project_directories: directories,
        workspace_id: Some(workspace_id.to_owned()),
        workspace_ids: vec![workspace_id.to_owned()],
        name,
    })
}

fn selected_project<'a>(item: &'a Value, input: &'a Value) -> Result<(&'a str,bool),String> {
    let suggested = item["suggestedWorkspaceId"].as_str();
    let target = input["workspaceId"].as_str().or(suggested)
        .ok_or("会话没有唯一目录匹配，请选择一个项目并确认")?;
    let confirm = suggested != Some(target);
    if (confirm && item["canConfirmProject"] != true) || (!confirm && item["assignable"] != true) {
        return Err(item["skipReason"].as_str().unwrap_or("当前会话无法整理").into());
    }
    Ok((target,confirm))
}

pub(super) fn confirmation(
    store: &HostStore, snapshot: &Value, parent: &str, args: &Value,
) -> Result<Value,String> {
    let input = args["items"].as_array().ok_or("缺少整理项目")?;
    if input.iter().all(|item| item["workspaceId"].is_null()) {
        return Ok(Value::Null);
    }
    let preview = preview(store,snapshot,parent,args)?;
    if preview["fingerprint"] != args["fingerprint"] { return Err("整理预览已过期，请重新读取".into()); }
    let mut choices = Vec::new();
    for input in input {
        let item = crate::personal_tools::entries(&preview,"items")
            .find(|item| item["sessionId"] == input["sessionId"])
            .ok_or("整理项目不在最近会话预览中")?;
        let (target, confirm) = selected_project(item,input)?;
        if confirm {
            let project = project_work::project(snapshot,target)?;
            choices.push(json!({"sessionId":item["sessionId"],"title":item["title"],
                "workspaceId":target,"project":project["name"],"name":input["name"],
                "evidence":item["topicCandidates"]}));
        }
    }
    Ok(if choices.is_empty() { Value::Null } else { json!({"items":choices}) })
}

pub(super) async fn apply(
    app: &AppHandle,
    run: &crate::engine::Process,
    args: &Value,
    confirmed: bool,
) -> Result<Value, String> {
    let hub = app.state::<crate::Hub>();
    let parent = run.request.session_id.clone();
    let command = args["requestId"]
        .as_str()
        .ok_or("缺少整理请求标识")?
        .to_owned();
    let input_items = args["items"].as_array().ok_or("缺少整理项目")?;
    if input_items.is_empty() || input_items.len() > MAX_ITEMS {
        return Err("整理项目数量需为 1–40 项".into());
    }
    let file = hub.file.clone();
    let store = hub.host.clone();
    let app = app.clone();
    let args = args.clone();
    let _lock = hub.save_lock.lock().await;
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = crate::host_snapshot::load_compact(&file, &store)?;
        host_store::valid_id(&command)?;
        let (since_days, limit, query) = options(&args);
        let request_hash = host_store::fingerprint(&json!({
            "fingerprint": args["fingerprint"],
            "sinceDays": since_days,
            "limit": limit,
            "query": query,
            "items": args["items"],
        }));
        let db = store.connection()?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS lumo_organize_receipts(
                parent_id TEXT NOT NULL,
                request_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                result TEXT NOT NULL,
                PRIMARY KEY(parent_id, request_id)
            );",
        )
        .map_err(error)?;
        if let Some((previous, raw)) = db
            .query_row(
                "SELECT fingerprint,result FROM lumo_organize_receipts
                 WHERE parent_id=?1 AND request_id=?2",
                rusqlite::params![parent, command],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(error)?
        {
            if previous != request_hash {
                return Err("相同整理请求标识已用于不同内容".into());
            }
            let mut replay: Value = serde_json::from_str(&raw).map_err(error)?;
            replay["replayed"] = json!(true);
            return Ok(replay);
        }
        let tx = crate::task_inbox::write_transaction(&db)?;
        let preview = preview_on(
            &tx,
            &snapshot,
            &parent,
            &json!({
                "sinceDays": since_days,
                "limit": limit,
                "query": query
            }),
        )?;
        if preview["fingerprint"] != args["fingerprint"] {
            return Err("整理预览已过期，请重新读取最近会话后再应用".into());
        }
        let allowed = preview["items"].as_array().into_iter().flatten().collect::<Vec<_>>();
        let sessions = snapshot["sessions"].as_array().ok_or("会话列表无效")?;
        let mut locations = BTreeMap::new();
        let mut changed = Vec::new();
        for input in args["items"].as_array().ok_or("缺少整理项目")? {
            let id = input["sessionId"].as_str().ok_or("整理项目缺少会话标识")?;
            if locations.contains_key(id) {
                return Err("整理项目不能重复包含同一会话".into());
            }
            let item = allowed
                .iter()
                .find(|candidate| candidate["sessionId"] == id)
                .ok_or("整理项目不在最近会话预览中")?;
            let (target, needs_confirmation) = selected_project(item,input)?;
            if needs_confirmation && !confirmed {
                return Err("没有目录匹配的项目关联需要用户确认".into());
            }
            let session = sessions
                .iter()
                .find(|session| session["id"] == id)
                .ok_or("会话不存在")?;
            let location = location_for(
                &snapshot,
                session,
                target,
                input["name"].as_str().map(str::to_owned),
            )?;
            locations.insert(id.to_owned(), location);
            changed.push(json!({
                "sessionId": id,
                "workspaceId": target,
                "name": input["name"],
                "title": item["title"]
            }));
        }
        let host_command = format!("lumo-organize-{}",host_store::fingerprint(&json!([parent,command])));
        let committed = host_sessions::commit_relocations(
            &tx,
            &host_command,
            &parent,
            &snapshot,
            locations,
        )?;
        let result = json!({
            "applied": true,
            "changed": changed,
            "publication": committed.publication,
            "message": "已整理会话项目关联。对有明确未完成事项的分组可以继续用 lumo_dispatch 创建任务。"
        });
        tx.execute(
            "INSERT INTO lumo_organize_receipts(parent_id,request_id,fingerprint,result)
             VALUES(?1,?2,?3,?4)",
            rusqlite::params![parent, command, request_hash, result.to_string()],
        )
        .map_err(error)?;
        tx.commit().map_err(error)?;
        if let Err(error) = crate::host_snapshot::load_compact(&file,&store) {
            eprintln!("会话整理已保存，更新投影失败：{error}");
        }
        if let Some(event) = committed.event {
            crate::host_execution::publish(&app, vec![event]);
        }
        crate::task_inbox::changed(&app);
        Ok(result)
    })
    .await
    .map_err(error)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thematic_match_requires_confirmation_and_keeps_directory_match_separate() {
        let snapshot = json!({"workspaces":[
            {"id":"checkout","name":"结算流程"},{"id":"b","name":"商品目录","hidden":true}
        ]});
        let session = json!({"name":"结算流程的回归","messages":[]});
        let candidates = topic_candidates(&snapshot,&session);
        assert_eq!(candidates.len(),1);
        assert_eq!(candidates[0]["workspaceId"],"checkout");
        assert_eq!(candidates[0]["requiresConfirmation"],true);
        let item = json!({"canConfirmProject":true,"assignable":false,"topicCandidates":candidates});
        assert!(selected_project(&item,&json!({})).is_err());
        assert_eq!(selected_project(&item,&json!({"workspaceId":"checkout"})).unwrap(),("checkout",true));
        assert!(selected_project(&json!({"archived":true}),&json!({"workspaceId":"checkout"})).is_err());
    }

    #[test]
    fn preview_matches_recent_unassigned_session_to_a_unique_project() {
        let root = std::env::temp_dir().join(format!("lumo-organize-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let project = root.join("repo");
        std::fs::create_dir_all(&project).unwrap();
        let store = HostStore::open(&root).unwrap();
        let snapshot = json!({
            "hostSessionRevision": 3,
            "lumoSettings": {},
            "workspaces": [{"id":"p","name":"仓库","path":project,"roots":[{"id":"r","name":"repo","path":project}]}],
            "sessions": [{"id":"manager","kind":"lumo","mode":"single","messages":[{"role":"user","blocks":[{"type":"text","text":"整理"}]}]},
                {"id":"chat","name":"散落登录修复","mode":"single","workspaceId":"","directory":project,"created":host_store::now(),"messages":[{"role":"user","time":host_store::now(),"blocks":[{"type":"text","text":"修复登录回跳并验证"}]}]}]
        });
        let preview = preview(&store, &snapshot, "manager", &json!({"sinceDays":30,"limit":20})).unwrap();
        assert_eq!(preview["items"][0]["suggestedWorkspaceId"], "p");
        assert_eq!(preview["items"][0]["assignable"], true);
        assert_eq!(preview["groups"][0]["workspaceId"], "p");
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preview_keeps_overlapping_projects_unassigned() {
        let root = std::env::temp_dir().join(format!("lumo-organize-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let project = root.join("repo");
        std::fs::create_dir_all(&project).unwrap();
        let store = HostStore::open(&root).unwrap();
        let now = host_store::now();
        let snapshot = json!({
            "hostSessionRevision": 1,
            "workspaces": [
                {"id":"first","name":"第一个仓库","roots":[{"path":project}]},
                {"id":"second","name":"第二个仓库","roots":[{"path":project}]}
            ],
            "sessions": [
                {"id":"manager","kind":"lumo","mode":"single","messages":[]},
                {"id":"chat","name":"待确认","mode":"single","workspaceId":"","directory":project,
                 "created":now,"messages":[{"role":"user","time":now,"blocks":[{"type":"text","text":"检查重叠目录"}]}]}
            ]
        });
        let preview = preview(&store, &snapshot, "manager", &json!({})).unwrap();
        assert_eq!(preview["items"][0]["suggestedWorkspaceId"], Value::Null);
        assert_eq!(preview["items"][0]["assignable"], false);
        assert_eq!(preview["items"][0]["matchReason"], "没有唯一的项目目录匹配");
        assert_eq!(preview["items"][0]["skipReason"], "没有唯一的项目目录匹配");
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preview_reports_archived_sessions_instead_of_hiding_them() {
        let root = std::env::temp_dir().join(format!("lumo-organize-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let project = root.join("repo");
        std::fs::create_dir_all(&project).unwrap();
        let store = HostStore::open(&root).unwrap();
        let now = host_store::now();
        let snapshot = json!({
            "hostSessionRevision": 1,
            "workspaces": [{"id":"p","name":"仓库","roots":[{"path":project}]}],
            "sessions": [
                {"id":"manager","kind":"lumo","mode":"single","messages":[]},
                {"id":"archived","name":"已归档","mode":"single","directory":project,
                 "archivedAt":now,"created":now,"messages":[{"role":"user","time":now,"blocks":[{"type":"text","text":"已归档工作"}]}]}
            ]
        });
        let preview = preview(&store, &snapshot, "manager", &json!({})).unwrap();
        assert_eq!(preview["items"].as_array().unwrap().len(), 1);
        assert_eq!(preview["items"][0]["archived"], true);
        assert_eq!(preview["items"][0]["assignable"], false);
        assert_eq!(preview["items"][0]["skipReason"], "会话已归档");
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn preview_reports_running_and_task_managed_sessions() {
        let root = std::env::temp_dir().join(format!("lumo-organize-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let project = root.join("repo");
        std::fs::create_dir_all(&project).unwrap();
        let store = HostStore::open(&root).unwrap();
        let db = store.connection().unwrap();
        db.execute_batch(
            "CREATE TABLE task_inbox(id TEXT PRIMARY KEY, document TEXT NOT NULL, state TEXT NOT NULL);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at)
             VALUES('running-command','running','agent.run','fixture','running',1,1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO task_inbox(id,document,state) VALUES('managed-task','{\"sessionId\":\"managed\"}','started')",
            [],
        )
        .unwrap();
        let now = host_store::now();
        let message = |id: &str| {
            json!({"role":"user","time":now,"blocks":[{"type":"text","text":id}]})
        };
        let snapshot = json!({
            "hostSessionRevision": 1,
            "workspaces": [{"id":"p","name":"仓库","roots":[{"path":project}]}],
            "sessions": [
                {"id":"manager","kind":"lumo","mode":"single","messages":[]},
                {"id":"running","name":"执行中","mode":"single","directory":project,"created":now,"messages":[message("running")]},
                {"id":"managed","name":"任务管理中","mode":"single","directory":project,"created":now,"messages":[message("managed")]}
            ]
        });
        let preview = preview(&store, &snapshot, "manager", &json!({})).unwrap();
        let running = preview["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["sessionId"] == "running")
            .unwrap();
        assert_eq!(running["busy"], true);
        assert_eq!(running["skipReason"], "会话正在执行");
        assert_eq!(running["assignable"], false);
        let managed = preview["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["sessionId"] == "managed")
            .unwrap();
        assert_eq!(managed["managedTaskId"], "managed-task");
        assert_eq!(managed["skipReason"], "会话已由任务管理");
        assert_eq!(managed["assignable"], false);
        drop(db);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
}
