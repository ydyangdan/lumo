//! External transcripts become independent Lumo conversations; import never dispatches a task.
mod codex;
mod databases;
mod files;
mod parse;
#[cfg(test)]
mod tests;

use crate::{host_sessions, host_store, types::Agent, Hub};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, State};

// Conversion fixes must permit a new copy without overwriting an earlier import.
const IMPORT_FORMAT_VERSION: u32 = 2;
const CODEX_FORMAT_VERSION: u32 = 6;

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

#[derive(Clone)]
enum Location {
    File(PathBuf),
    Database(PathBuf, String),
    Protocol(String),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    id: String,
    title: String,
    cwd: String,
    created: u64,
    revision: String,
    source: String,
    already_imported: bool,
    has_update: bool,
    #[serde(skip)]
    format_version: u32,
    #[serde(skip)]
    location: Location,
}
impl Candidate {
    fn file(
        agent: &Agent,
        path: &Path,
        native: &str,
        title: String,
        cwd: String,
        created: u64,
        revision: String,
        is_codex_rollout: bool,
    ) -> Self {
        let mut candidate = Self::new(
            agent,
            path.to_string_lossy().into_owned(),
            native,
            title,
            cwd,
            created,
            revision,
            Location::File(path.into()),
        );
        if is_codex_rollout {
            candidate.format_version = CODEX_FORMAT_VERSION;
        }
        candidate
    }
    fn database(
        agent: &Agent,
        path: &Path,
        native: &str,
        title: String,
        cwd: String,
        created: u64,
        revision: String,
    ) -> Self {
        let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.into());
        Self::new(
            agent,
            path.to_string_lossy().into_owned(),
            native,
            title,
            cwd,
            created,
            revision,
            Location::Database(path, native.into()),
        )
    }
    fn new(
        agent: &Agent,
        source: String,
        native: &str,
        title: String,
        cwd: String,
        created: u64,
        revision: String,
        location: Location,
    ) -> Self {
        let namespace = match &location {
            Location::File(path) => path
                .ancestors()
                .find(|p| {
                    p.file_name().is_some_and(|n| {
                        [
                            "sessions",
                            "archived_sessions",
                            "projects",
                            "chats",
                            "tasks",
                        ]
                        .iter()
                        .any(|s| n == *s)
                    })
                })
                .and_then(Path::parent)
                .unwrap_or_else(|| path.parent().unwrap_or(path))
                .to_string_lossy()
                .into_owned(),
            _ => source.clone(),
        };
        let format_version = match &location {
            Location::Protocol(_) if agent.protocol == "codex" => CODEX_FORMAT_VERSION,
            _ => IMPORT_FORMAT_VERSION,
        };
        Self {
            id: hash(&format!("{}\0{namespace}\0{native}", agent.id)),
            title,
            cwd,
            created,
            revision,
            source,
            already_imported: false,
            has_update: false,
            format_version,
            location,
        }
    }
    fn import_fingerprint(&self) -> String {
        hash(&format!(
            "{}\0{}\0{}",
            self.format_version, self.id, self.revision
        ))
    }
    fn command(&self) -> String {
        format!("history-import-{}", self.import_fingerprint())
    }
    fn session_id(&self) -> String {
        format!("imported-{}", self.import_fingerprint())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    items: Vec<Candidate>,
    warnings: Vec<String>,
}
#[derive(Default, Serialize)]
pub(crate) struct ImportResult {
    imported: Vec<String>,
    skipped: usize,
    errors: Vec<String>,
}

async fn discover(
    agent: &Agent,
    directory: Option<&str>,
    path: &str,
    root: &Path,
) -> Result<Preview, String> {
    let mut a = agent.clone();
    if directory.is_none() && a.id == "hermes" {
        if let Some(profile) = crate::cli_install::managed_hermes_profile(root, &a.command, path) {
            // The managed launcher overrides even an explicit HERMES_HOME.
            // Change only the file scan, never the user's saved configuration.
            #[cfg(windows)]
            a.env.retain(|k, _| !k.eq_ignore_ascii_case("HERMES_HOME"));
            a.env
                .insert("HERMES_HOME".into(), profile.to_string_lossy().into_owned());
        }
    }
    let d = directory.map(String::from);
    let (mut items, mut warnings) =
        tauri::async_runtime::spawn_blocking(move || files::discover(&a, d.as_deref()))
            .await
            .map_err(|e| e.to_string())??;
    if directory.is_none()
        && items.is_empty()
        && matches!(agent.protocol.as_str(), "acp" | "codex" | "zcode")
    {
        if crate::resolve_command(&agent.command, path).is_some() {
            match crate::engine::history::list(agent.clone(), path.into()).await {
                Ok(rows) => {
                    for row in rows {
                        let id = parse::string(&row, &["sessionId", "id"]);
                        if id.is_empty() {
                            continue;
                        }
                        let cwd = parse::string(&row, &["cwd", "directory"]);
                        let title = parse::string(&row, &["title", "name", "preview"]);
                        let created = ["updatedAt", "createdAt", "updated_at"]
                            .iter()
                            .find_map(|key| parse::timestamp(&row[*key]))
                            .unwrap_or(0);
                        let namespace =
                            hash(&json!([agent.command, agent.args, agent.env]).to_string());
                        let source =
                            format!("{}://{}/{}", agent.protocol, agent.id, &namespace[..12]);
                        let revision = hash(&row.to_string());
                        items.push(Candidate::new(
                            agent,
                            source,
                            id,
                            if title.is_empty() {
                                id.into()
                            } else {
                                title.chars().take(120).collect()
                            },
                            cwd.into(),
                            created,
                            revision,
                            Location::Protocol(id.into()),
                        ));
                    }
                }
                Err(e) => warnings.push(e),
            }
        }
    }
    let mut seen = HashSet::new();
    items.retain(|item| seen.insert(item.id.clone()));
    items.sort_by(|a, b| b.created.cmp(&a.created).then(a.title.cmp(&b.title)));
    if items.is_empty() && warnings.is_empty() {
        warnings.push(
            "未发现历史会话，可选择此 Agent 的会话目录重新扫描。".into(),
        );
    }
    Ok(Preview { items, warnings })
}

fn imported(store: &host_store::HostStore) -> Result<HashSet<String>, String> {
    let db = store.connection()?;
    let mut q=db.prepare("SELECT command_id FROM host_commands WHERE kind='history.import' AND status='succeeded'").map_err(|e|e.to_string())?;
    let rows = q.query_map([], |r| r.get(0)).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn preview_agent_history(
    state: State<'_, Hub>,
    agent: Agent,
    directory: Option<String>,
) -> Result<Preview, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?;
    let path = crate::cli_install::managed_path(root, &state.path);
    let mut preview = discover(&agent, directory.as_deref(), &path, root).await?;
    let store = state.host.clone();
    let file = state.file.clone();
    let (commands, previous) = tauri::async_runtime::spawn_blocking(move || {
        let commands = imported(&store)?;
        let snapshot = crate::host_snapshot::load_compact(&file, &store)?;
        let previous = snapshot["sessions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| s["historyImport"]["key"].as_str().map(String::from))
            .collect::<HashSet<_>>();
        Ok::<_, String>((commands, previous))
    })
    .await
    .map_err(|e| e.to_string())??;
    for item in &mut preview.items {
        item.already_imported = commands.contains(&item.command());
        item.has_update = !item.already_imported && previous.contains(&item.id);
    }
    Ok(preview)
}

async fn read(
    agent: &Agent,
    item: &Candidate,
    path: &str,
    root: &Path,
) -> Result<parse::Transcript, String> {
    if let Location::Protocol(id) = &item.location {
        let cwd = if item.cwd.is_empty() {
            crate::user_home::directory()?
                .to_string_lossy()
                .into_owned()
        } else {
            item.cwd.clone()
        };
        let rows =
            crate::engine::history::read(agent.clone(), path.into(), id.clone(), cwd).await?;
        let mut parser = parse::Transcript::new(&agent.name, item.created, Some(root));
        parser.cwd = item.cwd.clone();
        parser.title = item.title.clone();
        let push = if agent.protocol == "codex" {
            parse::Transcript::push_codex_protocol
        } else {
            parse::Transcript::push
        };
        for row in rows {
            push(&mut parser, row)?;
        }
        return parser.finish();
    }
    let a = agent.clone();
    let item = item.clone();
    let root = root.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let mut parser = parse::Transcript::new(&a.name, item.created, Some(&root));
        parser.cwd = item.cwd.clone();
        parser.title = item.title.clone();
        match &item.location {
            Location::File(path) => {
                if files::version(path)? != item.revision {
                    return Err("来源历史已变化，请重新扫描后导入。".into());
                }
                files::read(path, &mut parser, false)?;
                if files::version(path)? != item.revision {
                    return Err("读取期间来源历史发生变化，请稍后重新扫描。".into());
                }
            }
            Location::Database(path, id) => {
                databases::read(path, id, Some(&item.revision), &mut parser)?
            }
            _ => unreachable!(),
        }
        parser.finish()
    })
    .await
    .map_err(|e| e.to_string())?
}

fn session(
    agent: &Agent,
    item: &Candidate,
    transcript: parse::Transcript,
    snapshot: &Value,
    workspace: &str,
) -> Result<Value, String> {
    let workspaces = snapshot["workspaces"].as_array().ok_or("项目列表无效")?;
    let chosen = if workspace.is_empty() {
        workspaces
            .iter()
            .find(|w| w["path"].as_str() == Some(transcript.cwd.as_str()))
    } else {
        Some(
            workspaces
                .iter()
                .find(|w| w["id"] == workspace)
                .ok_or("选择的项目已不存在")?,
        )
    };
    let cwd = chosen
        .and_then(|w| w["path"].as_str())
        .unwrap_or(&transcript.cwd);
    let native_id = match &item.location {
        Location::Protocol(id) | Location::Database(_, id) => id.clone(),
        Location::File(_) => transcript.native_id,
    };
    let id = item.session_id();
    let mut messages = transcript.messages;
    for message in &mut messages {
        message["id"] = json!(format!(
            "{id}-{}",
            message["id"].as_str().ok_or("历史消息标识无效")?
        ));
        for block in message["blocks"].as_array_mut().ok_or("历史内容格式无效")? {
            block["id"] = json!(format!(
                "{id}-{}",
                block["id"].as_str().ok_or("历史内容标识无效")?
            ));
        }
    }
    let mut value = json!({"id":id,"workspaceId":chosen.and_then(|w|w["id"].as_str()).unwrap_or(""),"name":item.title.chars().take(120).collect::<String>(),"renamed":true,"agentId":agent.id,"profileId":"","mode":"single","roleIds":[],"permissionMode":"ask","status":"idle","messages":messages,"nativeIds":{},"created":transcript.created,"historyImport":{"key":item.id,"revision":item.revision,"agentId":agent.id,"source":item.source,"sourceSessionId":native_id,"sourceDirectory":transcript.cwd,"importedAt":host_store::now()}});
    if !cwd.is_empty() {
        value["directory"] = json!(cwd);
    }
    Ok(value)
}

fn publish(
    file: &Path,
    store: &host_store::HostStore,
    agent: &Agent,
    item: &Candidate,
    transcript: parse::Transcript,
    workspace: &str,
) -> Result<(Option<String>, Vec<host_store::StoredEvent>), String> {
    let snapshot = crate::host_snapshot::load_compact(file, store)?;
    if imported(store)?.contains(&item.command()) {
        return Ok((None, vec![]));
    }
    let session = session(agent, item, transcript, &snapshot, workspace)?;
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let committed = host_sessions::commit_creation(
        &tx,
        &item.command(),
        &item.session_id(),
        "history.import",
        &snapshot,
        &host_sessions::Mutation {
            changes: vec![],
            create: vec![session],
            invalidate_native: vec![],
            archive: Default::default(),
            relocate: Default::default(),
        },
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok((
        Some(item.session_id()),
        committed.event.into_iter().collect(),
    ))
}

#[tauri::command]
pub(crate) async fn import_agent_history(
    app: AppHandle,
    state: State<'_, Hub>,
    agent: Agent,
    directory: Option<String>,
    ids: Vec<String>,
    workspace_id: String,
) -> Result<ImportResult, String> {
    if ids.is_empty() || ids.len() > 100 {
        return Err("请选择 1–100 个会话分批导入。".into());
    }
    let selected = ids.iter().cloned().collect::<HashSet<_>>();
    if selected.len() != ids.len() {
        return Err("选择的会话存在重复".into());
    }
    let root = state.file.parent().ok_or("应用目录不存在")?.to_owned();
    let path = crate::cli_install::managed_path(&root, &state.path);
    let preview = discover(&agent, directory.as_deref(), &path, &root).await?;
    let mut result = ImportResult::default();
    let known = preview
        .items
        .iter()
        .map(|i| i.id.clone())
        .collect::<HashSet<_>>();
    if !selected.is_subset(&known) {
        return Err("部分来源会话已变化或不再可用，请重新扫描。".into());
    }
    for item in preview
        .items
        .into_iter()
        .filter(|i| selected.contains(&i.id))
    {
        if imported(&state.host)?.contains(&item.command()) {
            result.skipped += 1;
            continue;
        }
        let transcript = match read(&agent, &item, &path, &root).await {
            Ok(t) => t,
            Err(e) => {
                result.errors.push(format!("{}：{e}", item.title));
                continue;
            }
        };
        let file = state.file.clone();
        let store = state.host.clone();
        let a = agent.clone();
        let workspace = workspace_id.clone();
        let lock = state.save_lock.clone().lock_owned().await;
        let published = tauri::async_runtime::spawn_blocking(move || {
            let _lock = lock;
            publish(&file, &store, &a, &item, transcript, &workspace)
        })
        .await
        .map_err(|e| e.to_string())?;
        match published {
            Ok((id, events)) => {
                if let Some(id) = id {
                    result.imported.push(id);
                } else {
                    result.skipped += 1;
                }
                crate::host_execution::publish(&app, events);
            }
            Err(e) => result.errors.push(e),
        }
    }
    Ok(result)
}
