use super::{
    parse::{self, Transcript},
    Candidate,
};
use crate::types::Agent;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};

fn configured(agent: &Agent, key: &str, fallback: PathBuf) -> PathBuf {
    // Match Command::envs(&agent.env): Windows folds case and the last
    // spelling in this map's iteration order supplies the child's value.
    #[cfg(windows)]
    let key = agent
        .env
        .keys()
        .filter(|name| name.eq_ignore_ascii_case(key))
        .last()
        .map_or(key, String::as_str);
    agent
        .env
        .get(key)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os(key).map(PathBuf::from))
        .unwrap_or(fallback)
}

pub(super) fn roots(agent: &Agent, home: &Path) -> Vec<PathBuf> {
    let root = |name: &str| home.join(name);
    match agent.id.as_str() {
        "codex" => {
            let p = configured(agent, "CODEX_HOME", root(".codex"));
            vec![p.join("sessions"), p.join("archived_sessions")]
        }
        "claude" => vec![configured(agent, "CLAUDE_CONFIG_DIR", root(".claude")).join("projects")],
        "openclaude" => {
            let (config, _) = crate::agent_storage::openclaude_dirs(agent, home);
            // A relative config is scoped to an individual project's cwd.
            // Import it with the directory picker, never from Lumo's cwd.
            if !config.is_absolute() {
                return vec![];
            }
            vec![config.join("projects")]
        }
        "codebuddy" => vec![root(".codebuddy/projects"), root(".codebuddy/sessions")],
        "cursor" => vec![
            root(".cursor/chats"),
            root(".cursor/acp-sessions"),
            root(".cursor/projects"),
        ],
        "opencode" | "deveco" => {
            vec![configured(agent, "XDG_DATA_HOME", root(".local/share")).join(&agent.id)]
        }
        "gemini" => vec![
            configured(agent, "GEMINI_CLI_HOME", home.into()).join(".gemini/tmp"),
            root(".gemini/projects"),
        ],
        "antigravity" => vec![
            root(".gemini/antigravity-cli/brain"),
            root(".gemini/antigravity/brain"),
        ],
        "kiro" => vec![
            root(".kiro/sessions"),
            dirs::data_local_dir()
                .unwrap_or_else(|| root(".local/share"))
                .join("kiro-cli"),
            root(".local/share/kiro-cli"),
        ],
        "qwen" => crate::agent_storage::qwen_home(agent, home)
            .map(|dir| vec![dir.join("projects"), dir.join("tmp")])
            .unwrap_or_default(),
        "dsh" => vec![configured(agent, "DSH_HOME", root(".dsh")).join("sessions")],
        "zcode" => vec![configured(agent, "ZCODE_DATA_BASE_DIR", root(".zcode")).join("sessions")],
        "pi" | "omp" => {
            let (key, fallback) = if agent.id == "pi" {
                ("PI_CODING_AGENT_DIR", ".pi/agent")
            } else {
                ("PI_CODING_AGENT_DIR", ".omp/agent")
            };
            let p = configured(agent, key, root(fallback));
            let custom = fs::read(p.join("settings.json"))
                .ok()
                .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
                .and_then(|v| v["sessionDir"].as_str().map(String::from));
            vec![custom
                .map(|s| {
                    if let Some(s) = s.strip_prefix("~/") {
                        home.join(s)
                    } else {
                        let s = PathBuf::from(s);
                        if s.is_absolute() {
                            s
                        } else {
                            p.join(s)
                        }
                    }
                })
                .unwrap_or_else(|| p.join("sessions"))]
        }
        "hermes" => {
            let p = configured(agent, "HERMES_HOME", root(".hermes"));
            vec![p.join("state.db"), p.join("sessions"), p.join("profiles")]
        }
        "cline" => vec![root(".cline/data/tasks"), root(".cline/tasks")],
        "kimi" | "kimi-code" => vec![configured(agent, "KIMI_SHARE_DIR", root(".kimi")).join("sessions")],
        _ if agent.protocol == "codex" => {
            vec![configured(agent, "CODEX_HOME", root(".codex")).join("sessions")]
        }
        _ if agent.protocol == "claude" => {
            vec![configured(agent, "CLAUDE_CONFIG_DIR", root(".claude")).join("projects")]
        }
        _ => vec![],
    }
}

pub(super) fn version(path: &Path) -> Result<String, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err("历史来源必须是普通文件".into());
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|t| t.as_nanos())
        .unwrap_or(0);
    let wal = PathBuf::from(format!("{}-wal", path.display()));
    let extra = fs::metadata(wal)
        .ok()
        .map(|m| format!("{}:{:?}", m.len(), m.modified().ok()))
        .unwrap_or_default();
    Ok(format!("{}:{modified}:{extra}", meta.len()))
}

pub(super) fn discover(
    agent: &Agent,
    directory: Option<&str>,
) -> Result<(Vec<Candidate>, Vec<String>), String> {
    discover_from_home(agent, directory, &crate::user_home::directory()?)
}

pub(super) fn discover_from_home(
    agent: &Agent,
    directory: Option<&str>,
    home: &Path,
) -> Result<(Vec<Candidate>, Vec<String>), String> {
    let locations = directory
        .map(|s| vec![PathBuf::from(s)])
        .unwrap_or_else(|| roots(agent, home));
    // An empty successful scan would fall back to an ACP probe launched in
    // the user's home, which may have a different profile with the same name.
    if agent.id == "qwen" && locations.first().is_none_or(|root| !root.is_absolute()) {
        return Err(crate::agent_storage::QWEN_HOME_GUIDANCE.into());
    }
    let mut paths = Vec::new();
    let mut warnings = Vec::new();
    let mut seen = HashSet::new();
    for root in locations {
        walk(&root, 0, &mut paths, &mut seen, &mut warnings)?;
    }
    paths.sort();
    let mut generations = HashMap::<PathBuf, u32>::new();
    for path in &paths {
        if let Some(version) = generation(path) {
            let parent = path.parent().unwrap().to_owned();
            generations
                .entry(parent)
                .and_modify(|v| *v = (*v).max(version))
                .or_insert(version);
        }
    }
    paths.retain(|path| {
        generation(path).is_none_or(|v| generations.get(path.parent().unwrap()) == Some(&v))
    });
    let mut items = Vec::new();
    for path in paths {
        let path = fs::canonicalize(path).map_err(|e| e.to_string())?;
        if is_database(&path) {
            match super::databases::list(agent, &path) {
                Ok(mut rows) => items.append(&mut rows),
                Err(e) => warnings.push(format!("{}：{e}", path.display())),
            }
            continue;
        }
        let version = version(&path)?;
        let mut parser = Transcript::new(&agent.name, modified(&path), None);
        if let Err(error) = read(&path, &mut parser, true) {
            warnings.push(format!("{}：{error}", path.display()));
            continue;
        }
        if parser.messages.is_empty()
            && parser.native_id.is_empty()
            && fs::metadata(&path).map_err(|e| e.to_string())?.len() <= 2 * 1024 * 1024
        {
            continue;
        }
        let native_id = if parser.native_id.is_empty() {
            format!("file:{}", path.display())
        } else {
            parser.native_id
        };
        let title = if parser.title.is_empty() {
            path.file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        } else {
            parser.title
        };
        let path = fs::canonicalize(&path).map_err(|e| e.to_string())?;
        items.push(Candidate::file(
            agent,
            &path,
            &native_id,
            title,
            parser.cwd,
            parser.created,
            version,
            parser.is_codex_rollout,
        ));
    }
    Ok((items, warnings))
}

pub(super) fn modified(path: &Path) -> u64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|t| t.as_millis() as u64)
        .unwrap_or(0)
}

fn is_database(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|s| s.to_str()),
        Some("db" | "sqlite" | "sqlite3" | "vscdb")
    )
}

fn generation(path: &Path) -> Option<u32> {
    let name = path.file_name()?.to_str()?;
    let name = name
        .strip_suffix(".zstd")
        .or_else(|| name.strip_suffix(".zst"))
        .or_else(|| name.strip_suffix(".gz"))
        .unwrap_or(name);
    if name == "session.jsonl" {
        Some(0)
    } else {
        name.strip_prefix("session.v")?
            .strip_suffix(".jsonl")?
            .parse()
            .ok()
    }
}

fn walk(
    path: &Path,
    depth: usize,
    out: &mut Vec<PathBuf>,
    seen: &mut HashSet<PathBuf>,
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            warnings.push(format!("{}：{e}", path.display()));
            return Ok(());
        }
    };
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    if !seen.insert(fs::canonicalize(path).map_err(|e| e.to_string())?) {
        return Ok(());
    }
    if seen.len() > 30_000 {
        return Err("历史目录条目过多，请选择具体的项目历史目录。".into());
    }
    if meta.is_dir() {
        if depth >= 12 {
            warnings.push(format!(
                "{}：目录层级过深，请直接选择此目录导入。",
                path.display()
            ));
            return Ok(());
        }
        for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if matches!(
                name.as_ref(),
                "node_modules"
                    | ".git"
                    | "cache"
                    | "plugins"
                    | "credentials"
                    | "auth"
                    | "snapshots"
            ) {
                continue;
            }
            if matches!(name.as_ref(), "message" | "part")
                && path.file_name().is_some_and(|n| n == "storage")
            {
                continue;
            }
            walk(&entry.path(), depth + 1, out, seen, warnings)?;
        }
    } else if meta.is_file() {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if is_database(path)
            || name.ends_with(".jsonl.zstd")
            || name.ends_with(".jsonl.zst")
            || name.ends_with(".jsonl.gz")
            || (matches!(ext, "json" | "jsonl" | "txt")
                && ![
                    "history.jsonl",
                    "wire.jsonl",
                    "settings.json",
                    "config.json",
                    "auth.json",
                    "task_metadata.json",
                    "ui_messages.json",
                    "session_state.json",
                    "kimi.json",
                ]
                .contains(&name.as_ref())
                && !name.contains("credential")
                && !name.contains("token")
                && !name.ends_with(".meta.json"))
        {
            out.push(path.into());
        }
    }
    Ok(())
}

pub(super) fn read(path: &Path, parser: &mut Transcript, preview: bool) -> Result<(), String> {
    version(path)?;
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let file: Box<dyn Read> = if name.ends_with(".zstd") || name.ends_with(".zst") {
        let mut decoder = zstd::stream::read::Decoder::new(file).map_err(|e| e.to_string())?;
        decoder.window_log_max(27).map_err(|e| e.to_string())?;
        Box::new(decoder)
    } else if name.ends_with(".gz") {
        Box::new(flate2::read::MultiGzDecoder::new(file))
    } else {
        Box::new(file)
    };
    let extension = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    if extension == "jsonl"
        || name.ends_with(".jsonl.zstd")
        || name.ends_with(".jsonl.zst")
        || name.ends_with(".jsonl.gz")
    {
        let mut stream = BufReader::new(file);
        let mut line = Vec::new();
        let mut total = 0usize;
        loop {
            line.clear();
            let n = stream
                .by_ref()
                .take(32 * 1024 * 1024 + 1)
                .read_until(b'\n', &mut line)
                .map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            if n > 32 * 1024 * 1024 {
                return Err("历史单条记录超过 32 MiB，请通过 Agent 接口读取。".into());
            }
            total += n;
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            match serde_json::from_slice(&line) {
                Ok(row) => parser.push(row)?,
                Err(_) if !line.ends_with(b"\n") => {
                    return Err("来源正在写入或尾部不完整，请稍后重新扫描。".into())
                }
                Err(e) => return Err(format!("历史记录格式无效：{e}")),
            }
            if preview
                && (total >= 256 * 1024
                    || (!parser.messages.is_empty() && !parser.title.is_empty()))
            {
                break;
            }
        }
    } else if extension == "txt" {
        let mut text = String::new();
        file.take(if preview {
            256 * 1024
        } else {
            32 * 1024 * 1024 + 1
        })
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())?;
        if text.len() > 32 * 1024 * 1024 {
            return Err("文本历史超过单次读取范围".into());
        }
        let mut role = "";
        let mut body = String::new();
        for line in text.lines() {
            let marker = match line.trim() {
                "user:" | "User:" => "user",
                "assistant:" | "Assistant:" => "assistant",
                _ => "",
            };
            if marker.is_empty() {
                body.push_str(line);
                body.push('\n');
            } else {
                if !role.is_empty() {
                    parser.push(serde_json::json!({"role":role,"content":body}))?;
                }
                role = marker;
                body.clear();
            }
        }
        if !role.is_empty() {
            parser.push(serde_json::json!({"role":role,"content":body}))?;
        }
        if parser.messages.is_empty() {
            return Err("未识别到 user/assistant 格式的文本会话".into());
        }
    } else {
        let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
        if preview && size > 2 * 1024 * 1024 {
            return Ok(());
        }
        let mut raw = Vec::new();
        file.take(64 * 1024 * 1024 + 1)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if raw.len() > 64 * 1024 * 1024 {
            return Err("JSON 会话超过 64 MiB，请使用 JSONL 或 Agent 会话接口导入。".into());
        }
        let value: Value =
            serde_json::from_slice(&raw).map_err(|e| format!("JSON 历史格式无效：{e}"))?;
        // OpenCode's legacy store keeps each message and its parts in separate files.
        if let Some(storage) = path
            .ancestors()
            .find(|p| p.file_name().is_some_and(|n| n == "storage"))
        {
            if path
                .parent()
                .and_then(|p| p.parent())
                .is_some_and(|p| p.file_name().is_some_and(|n| n == "session"))
            {
                parser.push(value.clone())?;
                let id = parse::string(&value, &["id"]);
                if !id.is_empty() && !preview {
                    let mut bytes = 0;
                    let mut records = 0;
                    let mut messages =
                        read_json_directory(storage, "message", id, &mut bytes, &mut records)?;
                    messages.sort_by_key(|v| v["time"]["created"].as_u64().unwrap_or(0));
                    for mut message in messages {
                        let id = parse::string(&message, &["id"]);
                        message["parts"] = serde_json::json!(read_json_directory(
                            storage,
                            "part",
                            id,
                            &mut bytes,
                            &mut records
                        )?);
                        parser.push(message)?;
                    }
                }
                return Ok(());
            }
        }
        parser.push(value)?;
    }
    Ok(())
}

fn read_json_directory(
    storage: &Path,
    kind: &str,
    id: &str,
    bytes: &mut usize,
    records: &mut usize,
) -> Result<Vec<Value>, String> {
    let mut components = Path::new(id).components();
    if id.contains(['/', '\\'])
        || !matches!(
            (components.next(), components.next()),
            (Some(std::path::Component::Normal(_)), None)
        )
    {
        return Err("历史存储标识包含无效路径，未读取外部目录".into());
    }
    let parent = storage.join(kind);
    let path = parent.join(id);
    for directory in [&parent, &path] {
        let metadata = match fs::symlink_metadata(directory) {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e.to_string()),
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err("历史存储目录必须是普通目录，不能是链接".into());
        }
    }
    let mut rows = Vec::new();
    let mut paths = Vec::new();
    for entry in fs::read_dir(&path).map_err(|e| e.to_string())? {
        *records += 1;
        if *records > 50_000 {
            return Err("历史存储条目过多，请分批导入".into());
        }
        let path = entry.map_err(|e| e.to_string())?.path();
        if path.extension().is_some_and(|e| e == "json") {
            paths.push(path);
        }
    }
    paths.sort();
    for path in paths {
        version(&path)?;
        let mut raw = Vec::new();
        fs::File::open(&path)
            .map_err(|e| e.to_string())?
            .take((64 * 1024 * 1024 - *bytes + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        *bytes += raw.len();
        if *bytes > 64 * 1024 * 1024 {
            return Err("历史存储总量超过 64 MiB，请分批导入".into());
        }
        rows.push(serde_json::from_slice(&raw).map_err(|e| e.to_string())?);
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_directory_budgets_include_previous_directories() {
        let root =
            std::env::temp_dir().join(format!("lumo-legacy-budget-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("message/native")).unwrap();
        fs::write(root.join("message/native/u.json"), "{\"role\":\"user\"}").unwrap();
        let mut bytes = 64 * 1024 * 1024 - 1;
        let mut records = 0;
        assert!(read_json_directory(&root, "message", "native", &mut bytes, &mut records).is_err());
        let mut bytes = 0;
        let mut records = 50_000;
        assert!(read_json_directory(&root, "message", "native", &mut bytes, &mut records).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
