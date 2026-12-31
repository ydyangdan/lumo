use super::{artifacts, lookup, read, str_arg};
use crate::{
    checkpoints, file_access, file_preview, host_snapshot,
    remote_tasks::{composer, conversation},
    storage,
    worker_host::Host,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub(super) fn directory(file: &Path, snapshot: &Value, session: &Value) -> Result<String, String> {
    if session["inboxId"].is_string() {
        // The task dispatcher records the chosen worktree or custom directory.
        // Workbench clients cannot set these execution fields on a session.
        if let Some(path) = session["directory"].as_str().filter(|path| !path.is_empty()) {
            let directory = storage::within(path, "")?;
            if !directory.is_dir() {
                return Err("任务工作目录不可用".into());
            }
            return directory.into_os_string().into_string().map_err(|_| "任务目录编码无效".into());
        }
    }
    if session["workspaceId"].as_str().is_none_or(str::is_empty) {
        return crate::data_paths::managed_directory(file, "chats", str_arg(session, "id")?);
    }
    let project = composer::workspace(
        snapshot,
        session["workspaceId"].as_str().ok_or("会话没有关联项目")?,
    )?;
    let root = match session["directory"]
        .as_str()
        .filter(|path| !path.is_empty())
    {
        Some(path) => {
            let allowed = crate::projects::roots(project);
            allowed
                .iter()
                .filter_map(|entry| entry["path"].as_str())
                .find_map(|root| storage::within(root, path).ok())
                .ok_or("会话目录不属于已保存的项目")?
        }
        None => composer::workspace_directory(project)?,
    };
    root.into_os_string()
        .into_string()
        .map_err(|_| "项目路径编码无效".into())
}

fn checked_path(cwd: &str, path: PathBuf) -> Result<PathBuf, String> {
    let base = Path::new(cwd)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let relative = path
        .strip_prefix(base)
        .map_err(|_| "路径超出了已选择的工作区")?;
    if artifacts::inside_git(relative) {
        return Err("不能通过工作区文件入口访问 Git 内部数据".into());
    }
    Ok(path)
}

pub(super) fn workspace_file(cwd: &str, path: &str) -> Result<PathBuf, String> {
    checked_path(cwd, storage::within(cwd, path)?)?.canonicalize().map_err(|error| error.to_string())
}

fn offset(args: &Value) -> Result<u64, String> {
    match args.get("offset") {
        None => Ok(0),
        Some(value) => value
            .as_u64()
            .filter(|v| *v <= 9_007_199_254_740_991)
            .ok_or_else(|| "文件读取位置无效".into()),
    }
}

pub(crate) async fn dispatch(app: &Host, request: Value) -> Result<Value, String> {
    let session_id = str_arg(&request, "sessionId")?.to_owned();
    let command = str_arg(&request, "command")?.to_owned();
    let mut args = request
        .get("args")
        .filter(|value| value.is_object())
        .ok_or("文件操作参数无效")?
        .clone();

    match command.as_str() {
        "task_checkpoint_list"
        | "task_checkpoint_preview"
        | "task_checkpoint_file"
        | "task_checkpoint_preflight"
        | "task_checkpoint_restores"
        | "task_checkpoint_restore"
        | "task_checkpoint_resolve" => {
            let sid = session_id.clone();
            read(app, move |file, store| {
                lookup(&host_snapshot::load_compact(file, store)?, &sid)?;
                Ok(())
            })
            .await?;
            args["sessionId"] = json!(session_id);
            return app.checkpoint(&command, args).await;
        }
        "git_changes" | "git_file_original" => {
            let cwd = read(app, move |file, store| {
                let snapshot = host_snapshot::load_compact(file, store)?;
                directory(file, &snapshot, lookup(&snapshot, &session_id)?)
            })
            .await?;
            if command == "git_changes" {
                if args["cachedOnly"] == true {
                    return crate::git_change_cache::cached(cwd).await;
                }
                let since = (args["fresh"] == true).then(std::time::Instant::now);
                return crate::git_change_cache::read(cwd, true, since).await;
            }
            let path = str_arg(&args, "path")?.to_owned();
            let (file, parent) = file_preview::workspace_git_target(&cwd, &path)?;
            let file = checked_path(&cwd, file)?;
            let position = offset(&args)?;
            let original = file_preview::git_original((file, parent)).await?;
            return text_page(original, position);
        }
        _ => {}
    }

    read(app, move |file, store| {
        let snapshot = host_snapshot::load_compact(file, store)?;
        let mut session = lookup(&snapshot, &session_id)?.clone();
        let position = offset(&args)?;
        if matches!(
            command.as_str(),
            "attachment_page" | "list_session_artifacts"
        ) || args["artifactMessageId"].is_string() {
            conversation::hydrate(&store.connection()?, &mut session)?;
        }
        if command == "attachment_page" {
            let id = str_arg(&args, "attachmentId")?;
            let attachment = session["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|message| message["role"] == "user")
                .flat_map(|message| message["attachments"].as_array().into_iter().flatten())
                .find(|attachment| attachment["id"] == id)
                .ok_or("此附件不属于当前会话")?;
            let path = file_preview::imported_attachment_path(file, &snapshot, id, attachment)?;
            return file_preview::binary_page(&path, position, 192 * 1024);
        }
        let cwd = directory(file, &snapshot, &session)?;
        match command.as_str() {
            "directory" => Ok(json!(cwd)),
            "list_workspace_files" => {
                let path = args["path"].as_str().unwrap_or("");
                workspace_file(&cwd, path)?;
                Ok(json!(file_access::workspace_files(&cwd, path)?))
            }
            "search_workspace_files" => {
                let query = args["query"]
                    .as_str()
                    .filter(|query| query.len() <= 1000)
                    .ok_or("搜索内容无效")?;
                Ok(json!(file_access::search_files(&cwd, query)?))
            }
            "list_session_artifacts" => {
                let roots = artifacts::roots(file, &snapshot, &session, &cwd)?;
                Ok(json!(artifacts::list(file, &session, &roots, &cwd, &args)?))
            }
            "read_preview_page"
            | "read_preview_size"
            | "file_preview_access"
            | "write_workspace_file" => {
                let input = str_arg(&args, "path")?;
                let path = match workspace_file(&cwd, input) {
                    Ok(path) => path,
                    Err(error) if matches!(command.as_str(), "read_preview_size" | "read_preview_page")
                        && error == "路径超出了已选择的工作区" =>
                    {
                        let id = args["artifactMessageId"].as_str().ok_or(error)?;
                        let roots = artifacts::roots(file, &snapshot, &session, &cwd)?;
                        artifacts::linked(file, &session, &roots, &cwd, id, input)?
                    }
                    Err(error) => return Err(error),
                };
                match command.as_str() {
                    "read_preview_size" => {
                        let page = file_preview::binary_page(&path, 0, 1)?;
                        Ok(page["bytes"].clone())
                    }
                    "read_preview_page" => {
                        if args["text"] == true {
                            file_preview::file_page(&path, position, true)
                        } else {
                            file_preview::binary_page(
                                &path,
                                position,
                                args["maxBytes"].as_u64().unwrap_or(144 * 1024),
                            )
                        }
                    }
                    _ => {
                        let writable = !session["archivedAt"].is_number()
                            && path.is_file()
                            && file_access::write_path(&snapshot, Some(&session_id), &cwd, input)
                                .is_ok();
                        if command == "file_preview_access" {
                            return Ok(json!({"editable":writable}));
                        }
                        if !writable {
                            return Err("此会话无权编辑此文件".into());
                        }
                        let content = args["content"]
                            .as_str()
                            .filter(|text| text.len() <= 4 * 1024 * 1024)
                            .ok_or("文件内容无效或超过编辑上限")?;
                        let parent = path.parent().and_then(Path::to_str).ok_or("文件目录无效")?;
                        let activity = checkpoints::activity::terminal(parent, &session_id)?;
                        checkpoints::restore::assert_unblocked(store, parent)?;
                        std::fs::write(path, content).map_err(|error| error.to_string())?;
                        if let Some(activity) = activity {
                            activity.complete()?;
                        }
                        Ok(json!({"ok":true}))
                    }
                }
            }
            _ => Err("不支持的远程文件操作".into()),
        }
    })
    .await
}

fn text_page(text: Option<String>, offset: u64) -> Result<Value, String> {
    let Some(text) = text else {
        return Ok(json!({"data":"","bytes":0,"nextOffset":null,"missing":true}));
    };
    let start = usize::try_from(offset).map_err(|_| "文件读取位置无效")?;
    if start > text.len() || !text.is_char_boundary(start) {
        return Err("文件读取位置无效".into());
    }
    let end = text.floor_char_boundary(start.saturating_add(144 * 1024).min(text.len()));
    let revision = crate::host_store::fingerprint(&json!(text));
    Ok(
        json!({"data":&text[start..end],"bytes":text.len(),"revision":revision,"offset":offset,
        "nextOffset":(end < text.len()).then_some(end)}),
    )
}


pub(super) async fn message_artifact(app: &Host, args: Value) -> Result<Value, String> {
    read(app, move |file, store| {
        let snapshot = host_snapshot::load_compact(file, store)?;
        let mut session = lookup(&snapshot, str_arg(&args, "sessionId")?)?.clone();
        conversation::hydrate(&store.connection()?, &mut session)?;
        let cwd = directory(file, &snapshot, &session)?;
        let roots = artifacts::roots(file, &snapshot, &session, &cwd)?;
        let path = artifacts::linked(
            file, &session, &roots, &cwd, str_arg(&args, "messageId")?, str_arg(&args, "path")?,
        )?;
        artifacts::page(&path, offset(&args)?, args["format"].as_str().unwrap_or("binary"))
    }).await
}
