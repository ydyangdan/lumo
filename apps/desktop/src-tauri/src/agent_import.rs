//! Read existing CLI resources without changing the source installation.
use crate::{
    skills, storage,
    types::{Agent, Resource},
};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    id: String,
    name: String,
    kind: String,
    source: String,
    description: String,
    enabled: bool,
    already_imported: bool,
    #[serde(skip)]
    content: String,
    #[serde(skip)]
    package: Option<PathBuf>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    directory: String,
    items: Vec<Item>,
    warnings: Vec<String>,
}
#[derive(Serialize)]
pub struct ImportResult {
    imported: Vec<Resource>,
    skipped: usize,
    errors: Vec<String>,
}
fn registry_path(library: &Path) -> PathBuf {
    crate::data_home::resource_path(library, "agent-imports.json")
}
fn registry(library: &Path) -> BTreeMap<String, String> {
    fs::read_to_string(registry_path(library))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}
fn key(path: &Path, suffix: &str) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.into());
    format!(
        "{:x}",
        Sha256::digest(format!("{}\0{suffix}", canonical.display()))
    )
}
fn source_directory(agent: &Agent, home: &Path) -> PathBuf {
    let variable = match agent.protocol.as_str() {
        "codex" => "CODEX_HOME",
        "claude" => "CLAUDE_CONFIG_DIR",
        _ => "",
    };
    if let Some(path) = agent
        .env
        .get(variable)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os(variable).map(PathBuf::from))
    {
        return path;
    }
    home.join(match agent.id.as_str() {
        "cursor" => ".cursor",
        "opencode" => ".config/opencode",
        "gemini" => ".gemini",
        "codebuddy" => ".codebuddy",
        "cline" => ".cline",
        "kimi" => ".kimi",
        "kiro" => ".kiro",
        _ if agent.protocol == "codex" => ".codex",
        _ if agent.protocol == "claude" => ".claude",
        _ => {
            return home.join(format!(
                ".{}",
                agent
                    .id
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
                    .collect::<String>()
            ))
        }
    })
}
fn openclaude_preview(agent: &Agent, home: &Path, library: &Path) -> Result<Preview, String> {
    let (config, global) = crate::agent_storage::openclaude_dirs(agent, home);
    if !config.is_absolute() {
        return Err("无法确定 OPENCLAUDE_CONFIG_DIR，请手动选择 OpenClaude 配置目录。".into());
    }
    let file = crate::agent_storage::openclaude_global_file(agent, Some(&config), &global);
    let mut result = Preview {
        directory: config.to_string_lossy().into(),
        items: vec![],
        warnings: vec![],
    };
    // The default global file lives in HOME. Never scan its siblings or
    // unrelated project configurations under a custom profile.
    if !config.is_dir() && !file.is_file() {
        result
            .warnings
            .push("未找到此 Agent 的配置目录，可以手动选择目录。".into());
    }
    scan_config(&file, &mut result);
    scan_rule(&config.join("CLAUDE.md"), &mut result);
    scan_rules(&config.join("rules"), 0, &mut result);
    scan_skills(&config.join("skills"), &mut result);
    finish_preview(&mut result, library);
    Ok(result)
}
pub fn preview(agent: &Agent, directory: Option<&str>, library: &Path) -> Result<Preview, String> {
    if directory.is_none() && crate::agent_storage::is_openclaude(agent) {
        return openclaude_preview(agent, &crate::user_home::directory()?, library);
    }
    let home = crate::user_home::directory()?;
    preview_from_home(agent, directory, library, &home)
}
fn preview_from_home(
    agent: &Agent,
    directory: Option<&str>,
    library: &Path,
    home: &Path,
) -> Result<Preview, String> {
    if agent.id == "qwen" {
        let (root, mode) = qwen_source(agent, directory, home)?;
        return scan_directory(&root, library, mode);
    }
    let root = directory
        .map(PathBuf::from)
        .unwrap_or_else(|| source_directory(agent, home));
    let mut result = scan(&root, library)?;
    // These two locations are shared by the official CLIs, outside their config roots.
    if directory.is_none() {
        if agent.protocol == "codex" {
            scan_skills(&home.join(".agents/skills"), &mut result);
        }
        if agent.protocol == "claude" {
            scan_config(&home.join(".claude.json"), &mut result);
        }
    } else if root.is_absolute() && crate::agent_storage::is_openclaude(agent) {
        // A manually selected profile may resolve a relative OPENCLAUDE_CONFIG_DIR.
        // Never reach outside the selection or treat arbitrary .config.json files
        // in unrelated project directories as OpenClaude profiles.
        let (configured, _) = crate::agent_storage::openclaude_dirs(agent, &home);
        let configured = configured.strip_prefix(".").unwrap_or(&configured);
        let profile = root.ends_with(".openclaude")
            || (!configured.as_os_str().is_empty() && root.ends_with(configured));
        let file = crate::agent_storage::openclaude_global_file(
            agent,
            profile.then_some(root.as_path()),
            &root,
        );
        scan_config(&file, &mut result);
    }
    finish_preview(&mut result, library);
    Ok(result)
}
fn finish_preview(result: &mut Preview, library: &Path) {
    let registry = registry(library);
    let mut seen = HashSet::new();
    result.items.retain(|i| seen.insert(i.id.clone()));
    result
        .items
        .sort_by(|a, b| a.kind.cmp(&b.kind).then(a.name.cmp(&b.name)));
    for item in &mut result.items {
        item.already_imported = registry
            .get(&item.id)
            .is_some_and(|p| library.join(p).is_file());
    }
}
enum ScanMode {
    Generic,
    QwenOnly,
    SelectedQwenHome,
}
fn qwen_source(
    agent: &Agent,
    directory: Option<&str>,
    home: &Path,
) -> Result<(PathBuf, ScanMode), String> {
    let profile = crate::agent_storage::qwen_home(agent, home);
    let root = directory
        .map(Path::new)
        .or_else(|| profile.as_deref().ok())
        .filter(|root| root.is_absolute())
        .ok_or(crate::agent_storage::QWEN_HOME_GUIDANCE)?;
    let is_profile = match profile.as_deref() {
        Ok(config) => root == config,
        Err(relative) => {
            // Only choose the parser for the selected root's settings.json.
            // Never join the relative setting onto the selection or search its parents.
            let mut suffix = PathBuf::new();
            for part in relative.components() {
                match part {
                    std::path::Component::CurDir => {}
                    std::path::Component::ParentDir => {
                        suffix.pop();
                    }
                    std::path::Component::Normal(name) => suffix.push(name),
                    _ => return Ok((root.to_owned(), ScanMode::Generic)),
                }
            }
            // A path like ".", ".." or "missing/.." leaves no name to match.
            // The user has explicitly selected the profile in this case.
            suffix.as_os_str().is_empty() || root.ends_with(suffix)
        }
    };
    let mode = if root == home.join(".qwen") || !is_profile {
        ScanMode::Generic
    } else if directory.is_some() {
        ScanMode::SelectedQwenHome
    } else {
        ScanMode::QwenOnly
    };
    Ok((root.to_owned(), mode))
}
fn scan(root: &Path, library: &Path) -> Result<Preview, String> {
    scan_directory(root, library, ScanMode::Generic)
}
fn scan_directory(root: &Path, library: &Path, mode: ScanMode) -> Result<Preview, String> {
    let mut result = Preview {
        directory: root.to_string_lossy().into(),
        items: vec![],
        warnings: vec![],
    };
    if !root.is_dir() {
        result
            .warnings
            .push("未找到此 Agent 的配置目录，可以手动选择目录。".into());
        return Ok(result);
    }
    // A custom QWEN_HOME can be the home directory itself. Do not scan its
    // other providers or nested project settings as part of this profile.
    if matches!(mode, ScanMode::QwenOnly) {
        scan_config_as(&root.join("settings.json"), &mut result, ConfigFormat::Qwen);
        scan_rule(&root.join("QWEN.md"), &mut result);
        scan_rules(&root.join("rules"), 0, &mut result);
        scan_skills(&root.join("skills"), &mut result);
        finish_preview(&mut result, library);
        return Ok(result);
    }
    for scope in [
        "",
        ".agents",
        ".codex",
        ".claude",
        ".cursor",
        ".gemini",
        ".kiro",
        ".qwen",
        ".opencode",
    ] {
        // A selected profile may also be a project. Only its own settings
        // use the custom Qwen format; keep scanning other files as usual.
        let qwen_root = scope.is_empty() && matches!(mode, ScanMode::SelectedQwenHome);
        let scope = root.join(scope);
        for file in [
            "config.toml",
            "settings.json",
            "mcp.json",
            ".mcp.json",
            "opencode.json",
            "config.json",
        ] {
            if qwen_root && file == "settings.json" {
                scan_config_as(&scope.join(file), &mut result, ConfigFormat::Qwen);
            } else {
                scan_config(&scope.join(file), &mut result);
            }
        }
        for file in [
            "AGENTS.md",
            "AGENT.md",
            "AGENTS.override.md",
            "CLAUDE.md",
            "GEMINI.md",
            "QWEN.md",
            ".cursorrules",
        ] {
            scan_rule(&scope.join(file), &mut result);
        }
        scan_skills(&scope.join("skills"), &mut result);
        for dir in ["rules", "instructions"] {
            scan_rules(&scope.join(dir), 0, &mut result);
        }
    }
    finish_preview(&mut result, library);
    Ok(result)
}
enum ConfigFormat {
    Toml,
    Json,
    Qwen,
}
fn scan_config(path: &Path, result: &mut Preview) {
    let format = if path.ends_with(".qwen/settings.json") {
        ConfigFormat::Qwen
    } else if path.extension().is_some_and(|e| e == "toml") {
        ConfigFormat::Toml
    } else {
        ConfigFormat::Json
    };
    scan_config_as(path, result, format);
}
fn scan_config_as(path: &Path, result: &mut Preview, format: ConfigFormat) {
    if !path.is_file() {
        return;
    }
    let parsed = storage::read_text(path).and_then(|s| {
        if matches!(format, ConfigFormat::Toml) {
            toml::from_str::<toml::Value>(&s)
                .ok()
                .and_then(|v| serde_json::to_value(v).ok())
                .ok_or_else(|| "TOML 格式无效".into())
        } else {
            serde_json::from_str::<Value>(&s).map_err(|_| "JSON 格式无效".into())
        }
    });
    let value = match parsed {
        // OpenClaude's global file only contributes user-scoped MCP servers.
        Ok(v)
            if matches!(
                path.file_name().and_then(|name| name.to_str()),
                Some(".config.json" | ".openclaude.json" | ".openclaude-custom-oauth.json")
            ) =>
        {
            json!({"mcpServers": v["mcpServers"]})
        }
        Ok(v) => v,
        Err(_) => {
            result.warnings.push(format!(
                "{} 解析失败，请检查文件格式。",
                path.file_name().unwrap_or_default().to_string_lossy()
            ));
            return;
        }
    };
    let servers = value
        .get("mcpServers")
        .or_else(|| value.get("mcp_servers"))
        .or_else(|| value.get("mcp"));
    if let Some(servers) = servers.and_then(Value::as_object) {
        for (name, source) in servers {
            if !source.is_object() {
                continue;
            }
            let mut server = source.clone();
            // Qwen's mcp add writes httpUrl for Streamable HTTP and url for SSE.
            // Other clients use plain url for HTTP, so only infer in Qwen settings.
            if matches!(format, ConfigFormat::Qwen)
                && value.get("mcpServers").is_some()
                && source.get("type").is_none()
                && source.get("transport").is_none()
                && source.get("command").is_none()
            {
                match (source.get("httpUrl"), source.get("url")) {
                    (Some(Value::String(url)), None) if !url.trim().is_empty() => {
                        server.as_object_mut().unwrap().remove("httpUrl");
                        server["type"] = json!("http");
                        server["url"] = json!(url);
                    }
                    (None, Some(Value::String(url))) if !url.trim().is_empty() => {
                        server["type"] = json!("sse");
                    }
                    _ => {}
                }
            }
            // OpenCode calls its two transports local/remote and command is an argv array.
            if let Some(args) = source["command"].as_array() {
                if let Some(command) = args.first().and_then(Value::as_str) {
                    server["command"] = json!(command);
                    server["args"] = json!(&args[1..]);
                }
            }
            if matches!(server["type"].as_str(), Some("local" | "remote")) {
                server.as_object_mut().unwrap().remove("type");
            }
            if let Some(env) = source.get("environment") {
                server["env"] = env.clone();
            }
            if !server["command"].is_string() && !server["url"].is_string() {
                result
                    .warnings
                    .push(format!("MCP {name} 缺少命令或地址，已略过。"));
                continue;
            }
            if let Some(command) = server["command"].as_str() {
                if command.starts_with("./") || command.starts_with("../") {
                    server["command"] = json!(path.parent().unwrap().join(command));
                }
            }
            let enabled = source["enabled"] != false && source["disabled"] != true;
            result.items.push(Item {
                id: key(path, name),
                name: name.clone(),
                kind: "mcp".into(),
                source: path.to_string_lossy().into(),
                description: if server["command"].is_string() {
                    "本地 MCP 服务"
                } else {
                    "远程 MCP 服务"
                }
                .into(),
                enabled,
                already_imported: false,
                content: json!({"mcpServers":{name:server}}).to_string(),
                package: None,
            });
        }
    }
    if let Some(configs) = value["skills"]["config"].as_array() {
        for item in configs {
            if let Some(location) = item["path"].as_str() {
                let skill = if let Some(rest) = location.strip_prefix("~/") {
                    let Ok(home) = crate::user_home::directory() else {
                        continue;
                    };
                    home.join(rest)
                } else {
                    path.parent().unwrap_or(Path::new(".")).join(location)
                };
                let package = if skill.is_file() {
                    skill.parent().unwrap_or(&skill)
                } else {
                    &skill
                };
                scan_skill(package, item["enabled"] != false, result);
            }
        }
    }
}
fn scan_rule(path: &Path, result: &mut Preview) {
    if !path.is_file() {
        return;
    }
    match storage::read_text(path) {
        Ok(content) => result.items.push(Item {
            id: key(path, "rule"),
            name: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into(),
            kind: "rule".into(),
            source: path.to_string_lossy().into(),
            description: "工作指引与规则".into(),
            enabled: true,
            already_imported: false,
            content,
            package: None,
        }),
        Err(_) => result.warnings.push(format!(
            "{} 无法读取或超过 2 MiB。",
            path.file_name().unwrap_or_default().to_string_lossy()
        )),
    }
}
fn scan_rules(root: &Path, depth: usize, result: &mut Preview) {
    if depth > 4 || result.items.len() >= 500 {
        return;
    }
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten().take(500) {
            let path = entry.path();
            if entry.file_type().is_ok_and(|t| t.is_symlink()) {
                continue;
            }
            if path.is_dir() {
                scan_rules(&path, depth + 1, result);
            } else if path
                .extension()
                .is_some_and(|e| e == "md" || e == "mdc" || e == "txt")
            {
                scan_rule(&path, result);
            }
        }
    }
}
fn scan_skills(root: &Path, result: &mut Preview) {
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten().take(500) {
            if entry.file_name() == ".system" {
                scan_skills(&entry.path(), result);
                continue;
            }
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            scan_skill(&entry.path(), true, result);
        }
    }
}
fn scan_skill(directory: &Path, enabled: bool, result: &mut Preview) {
    let path = directory.join("SKILL.md");
    if let Ok(content) = storage::read_text(&path) {
        let (name, description) = skills::metadata(&content).unwrap_or_default();
        result.items.push(Item {
            id: key(&path, "skill"),
            name: name.unwrap_or_else(|| {
                directory
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into()
            }),
            kind: "skill".into(),
            source: path.to_string_lossy().into(),
            description: description.unwrap_or_else(|| "包含脚本与参考文件的 Skill 包".into()),
            enabled,
            already_imported: false,
            content,
            package: Some(directory.into()),
        });
    }
}
pub fn import(
    agent: &Agent,
    directory: Option<&str>,
    ids: &[String],
    library: &Path,
) -> Result<ImportResult, String> {
    let preview = preview(agent, directory, library)?;
    apply(preview, ids, library)
}
fn apply(preview: Preview, ids: &[String], library: &Path) -> Result<ImportResult, String> {
    // Skill imports return canonical paths (e.g. macOS /private/var). Store
    // provenance relative to the same real root even when opened via an alias.
    fs::create_dir_all(library).map_err(|e| e.to_string())?;
    let canonical = fs::canonicalize(library).map_err(|e| e.to_string())?;
    let library = canonical.as_path();
    let mut registry = registry(library);
    let mut result = ImportResult {
        imported: vec![],
        skipped: 0,
        errors: vec![],
    };
    for item in preview.items.into_iter().filter(|i| ids.contains(&i.id)) {
        if item.already_imported {
            result.skipped += 1;
            continue;
        }
        let imported = (|| {
            if let Some(package) = &item.package {
                return skills::import(&library.to_string_lossy(), package);
            }
            let dir = crate::data_home::resource_path(
                library,
                if item.kind == "mcp" { "mcp" } else { "rules" },
            );
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let safe: String = item
                .name
                .chars()
                .filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
                .take(60)
                .collect();
            let path = dir.join(format!(
                "import-{}-{}.{}",
                safe,
                &item.id[..10],
                if item.kind == "mcp" { "json" } else { "md" }
            ));
            use std::io::Write;
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            options
                .open(&path)
                .map_err(|e| e.to_string())?
                .write_all(item.content.as_bytes())
                .map_err(|e| e.to_string())?;
            Ok(Resource {
                id: path.to_string_lossy().into(),
                name: item.name.clone(),
                kind: item.kind.clone(),
                path: path.to_string_lossy().into(),
                content: item.content.clone(),
                enabled: item.enabled,
            })
        })();
        match imported {
            Ok(mut resource) => {
                resource.enabled = item.enabled;
                registry.insert(
                    item.id,
                    Path::new(&resource.path)
                        .strip_prefix(library)
                        .map_err(|e| e.to_string())?
                        .to_string_lossy()
                        .into(),
                );
                // Save provenance after every successful item, so retrying partial imports is safe.
                storage::save(&registry_path(library), &json!(registry))?;
                result.imported.push(resource);
            }
            Err(error) => result.errors.push(format!("{}：{error}", item.name)),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relative_qwen_home_never_previews_a_same_named_profile_from_home() {
        let temp = std::env::temp_dir().join(format!("qwen-profile-{}", uuid::Uuid::new_v4()));
        let home = temp.join("user");
        let selected = temp.join("workspace/qwen-profile");
        let library = temp.join("library");
        for (dir, marker) in [
            (home.join("qwen-profile"), "from-home"),
            (selected.clone(), "from-workspace"),
        ] {
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("QWEN.md"), marker).unwrap();
            fs::write(
                dir.join("settings.json"),
                json!({"mcpServers":{(marker):{"httpUrl":"http://127.0.0.1:1/mcp"}}}).to_string(),
            )
            .unwrap();
        }
        let mut agent: Agent = serde_json::from_value(json!({
            "id":"qwen","name":"Qwen Code","command":"qwen","protocol":"acp",
            "args":["--acp"],"env":{"QWEN_HOME":"qwen-profile"}
        }))
        .unwrap();
        let scan = |agent: &Agent, directory: Option<&str>| {
            preview_from_home(agent, directory, &library, &home)
        };
        let error = scan(&agent, None).err().expect("missing session cwd");
        assert!(error.contains("QWEN_HOME") && error.contains("绝对路径"));
        for value in [
            "./qwen-profile",
            "./missing/../qwen-profile",
            "../qwen-profile",
        ] {
            agent.env.insert("QWEN_HOME".into(), value.into());
            assert!(scan(&agent, None).is_err());
            assert!(matches!(
                qwen_source(&agent, selected.to_str(), &home).unwrap().1,
                ScanMode::SelectedQwenHome
            ));
            assert!(matches!(
                qwen_source(&agent, temp.join("other-profile").to_str(), &home)
                    .unwrap()
                    .1,
                ScanMode::Generic
            ));
        }
        agent.env.insert("QWEN_HOME".into(), "qwen-profile".into());
        assert!(scan(&agent, Some("qwen-profile")).is_err());
        for directory in [selected.to_str(), None] {
            if directory.is_none() {
                agent
                    .env
                    .insert("QWEN_HOME".into(), selected.to_str().unwrap().into());
            }
            let preview = scan(&agent, directory).unwrap();
            assert!(preview.warnings.is_empty(), "{:?}", preview.warnings);
            assert_eq!(preview.items.len(), 2);
            assert_eq!(preview.items[0].name, "from-workspace");
            assert_eq!(preview.items[1].name, "QWEN.md");
            assert!(preview
                .items
                .iter()
                .all(|item| Path::new(&item.source).starts_with(&selected)));
        }
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn selected_qwen_dot_profiles_infer_transports_only_in_root_settings() {
        fn server(preview: &Preview, name: &str) -> Value {
            let item = preview.items.iter().find(|item| item.name == name).unwrap();
            let data: Value = serde_json::from_str(&item.content).unwrap();
            data["mcpServers"][name].clone()
        }
        let temp = std::env::temp_dir().join(format!("qwen-dot-{}", uuid::Uuid::new_v4()));
        let selected = temp.join("project");
        let home = temp.join("user");
        let library = temp.join("library");
        fs::create_dir_all(selected.join(".claude")).unwrap();
        let http = "http://127.0.0.1:1/mcp";
        let events = "http://127.0.0.1:1/events";
        fs::write(
            selected.join("settings.json"),
            json!({"mcpServers":{"stream":{"httpUrl":http},"events":{"url":events}}}).to_string(),
        )
        .unwrap();
        for (file, name) in [
            (temp.join("settings.json"), "parent"),
            (selected.join("mcp.json"), "project"),
            (selected.join(".claude/settings.json"), "claude"),
        ] {
            fs::write(
                file,
                json!({"mcpServers":{(name):{"url":events}}}).to_string(),
            )
            .unwrap();
        }
        let mut agent: Agent = serde_json::from_value(json!({
            "id":"qwen","name":"Qwen Code","command":"qwen","protocol":"acp",
            "args":["--acp"],"env":{"QWEN_HOME":"."}
        }))
        .unwrap();
        let scan = |agent: &Agent, directory: Option<&str>| {
            preview_from_home(agent, directory, &library, &home)
        };
        for setting in [".", "..", "./..", "../..", "missing/.."] {
            agent.env.insert("QWEN_HOME".into(), setting.into());
            assert_eq!(
                scan(&agent, None).err().as_deref(),
                Some(crate::agent_storage::QWEN_HOME_GUIDANCE)
            );
            assert!(scan(&agent, Some(setting)).is_err());
            let preview = scan(&agent, selected.to_str()).unwrap();
            assert!(preview.warnings.is_empty(), "{:?}", preview.warnings);
            assert_eq!(preview.items.len(), 4);
            assert_eq!(
                server(&preview, "stream"),
                json!({"type":"http","url":http})
            );
            assert_eq!(
                server(&preview, "events"),
                json!({"type":"sse","url":events})
            );
            for name in ["project", "claude"] {
                assert_eq!(server(&preview, name), json!({"url":events}));
            }
        }
        // A nonmatching profile and a different agent keep generic URL semantics.
        agent.env.insert("QWEN_HOME".into(), "other-profile".into());
        let ordinary = scan(&agent, selected.to_str()).unwrap();
        assert_eq!(server(&ordinary, "events"), json!({"url":events}));
        agent.id = "gemini".into();
        agent.env.insert("QWEN_HOME".into(), ".".into());
        let other = scan(&agent, selected.to_str()).unwrap();
        assert_eq!(server(&other, "events"), json!({"url":events}));
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn qwen_resources_follow_the_active_home_without_merging_other_profiles() {
        let home = std::env::temp_dir().join(format!("qwen-import-{}", uuid::Uuid::new_v4()));
        let library = home.join("library");
        let custom = home.join("工作 profile");
        let manual = home.join("project");
        for (root, name) in [
            (home.join(".qwen"), "default"),
            (home.join(".claude"), "unrelated"),
            (home.join(".codex"), "other"),
            (home.clone(), "direct"),
            (custom.clone(), "custom"),
            (custom.join(".qwen"), "nested"),
            (manual.join(".qwen"), "manual"),
        ] {
            fs::create_dir_all(&root).unwrap();
            fs::write(
                root.join("settings.json"),
                json!({"mcpServers":{(name):{"command":"fixture"}}}).to_string(),
            )
            .unwrap();
        }
        fs::create_dir_all(custom.join("skills/example")).unwrap();
        fs::create_dir_all(custom.join("rules")).unwrap();
        fs::write(custom.join("skills/example/SKILL.md"), "# Example").unwrap();
        fs::write(custom.join("QWEN.md"), "Guidance").unwrap();
        fs::write(custom.join("rules/style.md"), "Style").unwrap();
        let mut agent: Agent = serde_json::from_value(json!({
            "id":"qwen", "name":"Qwen Code", "command":"qwen", "protocol":"acp",
            "args":["--acp"], "env":{"QWEN_HOME":""}
        }))
        .unwrap();
        let names = |agent: &Agent, directory: Option<&str>| {
            let preview = preview_from_home(agent, directory, &library, &home).unwrap();
            assert!(preview.warnings.is_empty(), "{:?}", preview.warnings);
            preview
                .items
                .into_iter()
                .map(|item| item.name)
                .collect::<Vec<_>>()
        };
        let selected_profile = |agent: &Agent, root: &Path| {
            matches!(
                qwen_source(agent, root.to_str(), &home).unwrap().1,
                ScanMode::SelectedQwenHome
            )
        };
        assert_eq!(names(&agent, None), ["default"]);
        assert!(!selected_profile(&agent, &custom));
        agent.env.insert("QWEN_HOME".into(), "~".into());
        assert_eq!(names(&agent, None), ["direct"]);
        let absolute = home.join("missing/../工作 profile");
        for value in ["~/工作 profile", absolute.to_str().unwrap()] {
            agent.env.insert("QWEN_HOME".into(), value.into());
            assert_eq!(
                names(&agent, None),
                ["custom", "QWEN.md", "style.md", "example"]
            );
            assert!(selected_profile(&agent, &custom));
        }
        assert!(!selected_profile(&agent, &manual));
        assert_eq!(
            names(&agent, custom.to_str()),
            ["custom", "nested", "QWEN.md", "style.md", "example"]
        );
        assert_eq!(names(&agent, manual.to_str()), ["manual"]);
        #[cfg(windows)]
        {
            agent.env.insert("QWEN_HOME".into(), "C:profile".into());
            assert!(preview_from_home(&agent, None, &library, &home).is_err());
            assert!(!selected_profile(&agent, &custom));
            assert_eq!(names(&agent, manual.to_str()), ["manual"]);
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn imports_codex_toml_rules_and_complete_skill_packages_without_modifying_source() {
        let root = std::env::temp_dir().join(format!("lumo-import-{}", uuid::Uuid::new_v4()));
        let source = root.join("codex");
        let library = root.join("library");
        fs::create_dir_all(source.join("skills/sample/references")).unwrap();
        fs::create_dir_all(&library).unwrap();
        let config="[mcp_servers.files]\ncommand = 'npx'\nargs = ['-y', 'example']\n[mcp_servers.files.env]\nTOKEN = 'fixture-private-value'\n[mcp_servers.off]\nurl='https://example.com/mcp'\nenabled=false\n";
        fs::write(source.join("config.toml"), config).unwrap();
        fs::write(source.join("AGENTS.md"), "Keep tests meaningful").unwrap();
        fs::write(
            source.join("skills/sample/SKILL.md"),
            "---\nname: sample\ndescription: Fixture\n---\n# Use sample",
        )
        .unwrap();
        fs::write(
            source.join("skills/sample/references/guide.md"),
            "full package",
        )
        .unwrap();
        let preview = scan(&source, &library).unwrap();
        assert_eq!(preview.items.len(), 4);
        let json = serde_json::to_string(&preview).unwrap();
        assert!(!json.contains("fixture-private-value"));
        let ids = preview
            .items
            .iter()
            .map(|i| i.id.clone())
            .collect::<Vec<_>>();
        let result = apply(preview, &ids, &library).unwrap();
        assert_eq!(result.imported.len(), 4);
        assert!(result.errors.is_empty());
        assert!(
            !result
                .imported
                .iter()
                .find(|r| r.name == "off")
                .unwrap()
                .enabled
        );
        let skill = result.imported.iter().find(|r| r.kind == "skill").unwrap();
        assert_eq!(
            fs::read_to_string(
                Path::new(&skill.path)
                    .parent()
                    .unwrap()
                    .join("references/guide.md")
            )
            .unwrap(),
            "full package"
        );
        assert_eq!(
            fs::read_to_string(source.join("config.toml")).unwrap(),
            config
        );
        let scanned = storage::scan(library.to_str().unwrap());
        assert!(scanned.iter().any(|r| r.name == "files"));
        assert!(scanned.iter().any(|r| r.name == "AGENTS.md"));
        let again = apply(scan(&source, &library).unwrap(), &ids, &library).unwrap();
        assert_eq!(again.skipped, 4);
        assert!(again.imported.is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn imports_linked_agent_skill_packages_and_records_the_shared_copy() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!("lumo-import-links-{}", uuid::Uuid::new_v4()));
        let source = root.join("agent");
        let package = root.join("shared/linked-skill");
        let library = root.join("library");
        fs::create_dir_all(source.join("skills")).unwrap();
        fs::create_dir_all(package.join("assets")).unwrap();
        fs::write(
            package.join("SKILL.md"),
            "---\nname: linked-skill\n---\nRead references/guide.md",
        )
        .unwrap();
        fs::write(package.join("assets/guide.md"), "LINKED_REFERENCE_RETAINED").unwrap();
        symlink("assets", package.join("references")).unwrap();
        symlink("missing-repository", package.join(".git")).unwrap();
        symlink(&package, source.join("skills/linked-skill")).unwrap();

        let preview = scan(&source, &library).unwrap();
        assert_eq!(preview.items.len(), 1);
        let ids = vec![preview.items[0].id.clone()];
        let result = apply(preview, &ids, &library).unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.imported.len(), 1);
        let resource = &result.imported[0];
        let target = Path::new(&resource.path).parent().unwrap();
        assert!(target.ends_with(".lumo/skills/linked-skill"));
        assert_eq!(
            fs::read_to_string(target.join("references/guide.md")).unwrap(),
            "LINKED_REFERENCE_RETAINED"
        );
        assert!(fs::symlink_metadata(target.join("references"))
            .unwrap()
            .is_dir());
        assert_eq!(
            fs::read_link(source.join("skills/linked-skill")).unwrap(),
            package
        );
        assert_eq!(
            fs::read_link(package.join("references")).unwrap(),
            Path::new("assets")
        );
        assert_eq!(
            fs::read_to_string(package.join("assets/guide.md")).unwrap(),
            "LINKED_REFERENCE_RETAINED"
        );
        assert!(fs::symlink_metadata(package.join(".git"))
            .unwrap()
            .file_type()
            .is_symlink());

        let preview = scan(&source, &library).unwrap();
        assert!(preview.items[0].already_imported);
        let again = apply(preview, &ids, &library).unwrap();
        assert_eq!(again.skipped, 1);
        assert!(again.imported.is_empty());
        assert!(again.errors.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn invalid_skill_links_report_the_package_and_path_without_blocking_other_imports() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(format!(
            "lumo-import-invalid-links-{}",
            uuid::Uuid::new_v4()
        ));
        let source = root.join("agent");
        let library = root.join("library");
        for name in ["valid", "broken"] {
            let package = source.join("skills").join(name);
            fs::create_dir_all(&package).unwrap();
            fs::write(
                package.join("SKILL.md"),
                format!("---\nname: {name}\n---\nInstructions"),
            )
            .unwrap();
        }
        symlink("missing.md", source.join("skills/broken/guide.md")).unwrap();
        let preview = scan(&source, &library).unwrap();
        let ids = preview
            .items
            .iter()
            .map(|item| item.id.clone())
            .collect::<Vec<_>>();
        let result = apply(preview, &ids, &library).unwrap();
        assert_eq!(result.imported.len(), 1);
        assert_eq!(result.imported[0].name, "valid");
        assert_eq!(result.errors.len(), 1);
        assert!(result.errors[0].contains("broken："));
        assert!(result.errors[0].contains("guide.md"));
        assert!(!library.join(".lumo/skills/broken").exists());
        let preview = scan(&source, &library).unwrap();
        assert!(
            !preview
                .items
                .iter()
                .find(|item| item.name == "broken")
                .unwrap()
                .already_imported
        );
        assert!(
            preview
                .items
                .iter()
                .find(|item| item.name == "valid")
                .unwrap()
                .already_imported
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn qwen_remote_mcp_import_preserves_transport_through_agent_selection() {
        let root = std::env::temp_dir().join(format!("qwen-mcp-{}", uuid::Uuid::new_v4()));
        let source = root.join(".qwen");
        let library = root.join("library");
        fs::create_dir_all(&source).unwrap();
        let config = json!({"mcpServers":{
            "a":{"httpUrl":"http://127.0.0.1:1/mcp","headers":{"X-Test":"fixture"}},
            "b":{"url":"http://127.0.0.1:1/events"}
        }})
        .to_string();
        fs::write(source.join("settings.json"), &config).unwrap();
        let preview = scan(&root, &library).unwrap();
        assert!(preview.warnings.is_empty(), "{:?}", preview.warnings);
        assert_eq!(preview.items.len(), 2);
        assert!(!serde_json::to_string(&preview).unwrap().contains("X-Test"));
        let ids = preview
            .items
            .iter()
            .map(|i| i.id.clone())
            .collect::<Vec<_>>();
        let result = apply(preview, &ids, &library).unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let mut servers = Vec::new();
        for resource in result.imported {
            let data: Value =
                serde_json::from_str(&fs::read_to_string(resource.path).unwrap()).unwrap();
            let mut server = data["mcpServers"][resource.name.as_str()].clone();
            assert!(server.get("httpUrl").is_none());
            server["name"] = json!(resource.name);
            servers.push(server);
        }
        let caps = json!({"http":true,"sse":true});
        let acp = crate::mcp::normalize(&servers, "acp", Some(&caps), |_| {});
        assert_eq!(acp.len(), 2);
        assert_eq!(acp[0]["type"], "http");
        assert_eq!(acp[0]["url"], "http://127.0.0.1:1/mcp");
        assert_eq!(acp[0]["headers"][0]["value"], "fixture");
        assert_eq!(acp[1]["type"], "sse");
        assert_eq!(acp[1]["url"], "http://127.0.0.1:1/events");
        let codex = crate::mcp::normalize(&servers, "codex", None, |_| {});
        assert_eq!(codex.len(), 1);
        assert_eq!(codex[0]["name"], "a");
        let again = apply(scan(&root, &library).unwrap(), &ids, &library).unwrap();
        assert_eq!(again.skipped, 2);
        assert_eq!(
            fs::read_to_string(source.join("settings.json")).unwrap(),
            config
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn qwen_transport_inference_ignores_generic_files_and_ambiguous_entries() {
        let root = std::env::temp_dir().join(format!("qwen-mcp-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".qwen")).unwrap();
        fs::create_dir_all(root.join(".claude")).unwrap();
        let url = "http://127.0.0.1:1/mcp";
        let generic = json!({"mcpServers":{"generic":{"url":url}}});
        for path in ["settings.json", ".qwen/mcp.json", ".claude/settings.json"] {
            fs::write(root.join(path), generic.to_string()).unwrap();
        }
        let qwen = json!({"mcpServers":{
            "explicit":{"type":"http","url":url},
            "transport":{"transport":"http","url":url},
            "both":{"httpUrl":url,"url":url},
            "stdio":{"command":"example","args":["--test"]},
            "mixed":{"command":"example","url":url}
        }});
        fs::write(root.join(".qwen/settings.json"), qwen.to_string()).unwrap();
        let preview = scan(&root, &root.join("library")).unwrap();
        assert!(preview.warnings.is_empty());
        assert_eq!(preview.items.len(), 8);
        for item in preview.items {
            let data: Value = serde_json::from_str(&item.content).unwrap();
            let expected = if item.name == "generic" {
                &generic
            } else {
                &qwen
            };
            let name = item.name.as_str();
            assert_eq!(data["mcpServers"][name], expected["mcpServers"][name]);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_claude_json_and_nested_rules_and_does_not_read_history() {
        let root = std::env::temp_dir().join(format!("lumo-import-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("rules/sub")).unwrap();
        fs::write(root.join("settings.json"),r#"{"mcpServers":{"remote":{"type":"http","url":"https://example.com/mcp","headers":{"X-Test":"fixture"}}}}"#).unwrap();
        fs::write(root.join("CLAUDE.md"), "Work carefully").unwrap();
        fs::write(root.join("rules/sub/style.md"), "Prefer clear names").unwrap();
        fs::write(root.join("history.jsonl"), "not a resource").unwrap();
        let preview = scan(&root, &root.join("library")).unwrap();
        assert_eq!(preview.items.len(), 3);
        assert!(!serde_json::to_string(&preview)
            .unwrap()
            .contains("history.jsonl"));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn discovers_system_skills_relative_config_paths_and_project_agent_directories() {
        let root = std::env::temp_dir().join(format!("lumo-import-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".codex/skills/.system/builtin")).unwrap();
        fs::create_dir_all(root.join(".claude/rules/team")).unwrap();
        fs::write(
            root.join(".codex/skills/.system/builtin/SKILL.md"),
            "---\nname: builtin\n---\nUse this",
        )
        .unwrap();
        fs::write(
            root.join(".codex/config.toml"),
            "[[skills.config]]\npath='skills/.system/builtin/SKILL.md'\nenabled=false",
        )
        .unwrap();
        fs::write(root.join(".codex/AGENTS.md"), "project work guidance").unwrap();
        fs::write(root.join(".claude/rules/team/style.md"), "project style").unwrap();
        let preview = scan(&root, &root.join("library")).unwrap();
        assert_eq!(preview.items.len(), 3);
        assert!(
            !preview
                .items
                .iter()
                .find(|i| i.kind == "skill")
                .unwrap()
                .enabled
        );
        assert!(preview.items.iter().any(|i| i.name == "AGENTS.md"));
        assert!(preview.items.iter().any(|i| i.name == "style.md"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn openclaude_manual_profile_import_stays_inside_the_selected_directory() {
        let parent = std::env::temp_dir().join(format!("oc-picker-{}", uuid::Uuid::new_v4()));
        let root = parent.join("自选 profile");
        let library = parent.join("library");
        fs::create_dir_all(&root).unwrap();
        let write = |path, name: &str| {
            let data = json!({
                "mcpServers":{(name):{"command":"fixture"}},
                "projects":{"private":{"mcpServers":{"hidden":{"command":"other"}}}}
            });
            fs::write(path, data.to_string()).unwrap();
        };
        let mut agent: Agent = serde_json::from_value(json!({
            "id":"openclaude","protocol":"claude","name":"OpenClaude","command":"openclaude",
            "args":[],"env":{"OPENCLAUDE_CONFIG_DIR":"自选 profile","OPENCLAUDE_CUSTOM_OAUTH_URL":""}
        })).unwrap();
        write(parent.join(".openclaude.json"), "outside");
        assert!(preview(&agent, None, &library).is_err());
        assert!(preview(&agent, root.to_str(), &library)
            .unwrap()
            .items
            .is_empty());
        for (file, name) in [
            (".openclaude.json", "standard"),
            (".openclaude-custom-oauth.json", "oauth"),
            (".config.json", "legacy"),
        ] {
            if name == "oauth" {
                agent.env.insert(
                    "OPENCLAUDE_CUSTOM_OAUTH_URL".into(),
                    "https://example.invalid".into(),
                );
            }
            write(root.join(file), name);
            let p = preview(&agent, root.to_str(), &library).unwrap();
            assert_eq!(p.items.len(), 1);
            assert_eq!(p.items[0].name, name);
            let result = import(&agent, root.to_str(), &[p.items[0].id.clone()], &library).unwrap();
            assert_eq!(result.imported.len(), 1, "{:?}", result.errors);
            assert_eq!(result.imported[0].name, name);
        }
        agent
            .env
            .insert("OPENCLAUDE_CONFIG_DIR".into(), "./自选 profile".into());
        let p = preview(&agent, root.to_str(), &library).unwrap();
        assert_eq!(p.items[0].name, "legacy");
        let project = parent.join("ordinary");
        fs::create_dir_all(&project).unwrap();
        write(project.join(".config.json"), "unrelated");
        write(project.join("settings.json"), "generic");
        for configured in [
            "自选 profile",
            "",
            ".",
            "./",
            "other/ordinary",
            root.to_str().unwrap(),
        ] {
            agent
                .env
                .insert("OPENCLAUDE_CONFIG_DIR".into(), configured.into());
            let p = preview(&agent, project.to_str(), &library).unwrap();
            assert_eq!(p.items.len(), 1, "{configured}");
            assert_eq!(p.items[0].name, "generic");
        }
        fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn openclaude_import_uses_only_its_selected_profile_and_keeps_manual_scans() {
        let home = std::env::temp_dir().join(format!("openclaude-import-{}", uuid::Uuid::new_v4()));
        let library = home.join("library");
        let config = home.join(".openclaude");
        let claude = home.join(".claude");
        fs::create_dir_all(config.join("skills/example")).unwrap();
        fs::create_dir_all(config.join("rules")).unwrap();
        fs::create_dir_all(&claude).unwrap();
        let write = |path, name: &str| {
            fs::write(
                path,
                json!({"mcpServers":{(name):{"command":"fixture"}}}).to_string(),
            )
            .unwrap();
        };
        write(claude.join("settings.json"), "manual");
        write(home.join(".claude.json"), "foreign");
        write(home.join(".openclaude.json"), "default");
        write(home.join(".openclaude-custom-oauth.json"), "oauth");
        write(config.join("settings.json"), "unrelated");
        fs::write(config.join("CLAUDE.md"), "Guidance").unwrap();
        fs::write(config.join("rules/style.md"), "Style").unwrap();
        fs::write(config.join("skills/example/SKILL.md"), "# Example").unwrap();
        let mut agent: Agent = serde_json::from_value(json!({
            "id":"openclaude","protocol":"claude","command":"openclaude","args":[],
            "name":"OpenClaude","env":{"OPENCLAUDE_CONFIG_DIR":"","CLAUDE_CONFIG_DIR":claude,
                "OPENCLAUDE_CUSTOM_OAUTH_URL":""}
        }))
        .unwrap();
        let names = |result: Preview| {
            assert!(result.warnings.is_empty(), "{:?}", result.warnings);
            result
                .items
                .into_iter()
                .map(|item| item.name)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names(openclaude_preview(&agent, &home, &library).unwrap()),
            ["default", "CLAUDE.md", "style.md", "example"]
        );
        // HOME itself is also a valid explicit profile. Never descend into .claude.
        agent.env.insert(
            "OPENCLAUDE_CONFIG_DIR".into(),
            home.to_string_lossy().into(),
        );
        agent.env.insert(
            "OPENCLAUDE_CUSTOM_OAUTH_URL".into(),
            "https://example.invalid".into(),
        );
        assert_eq!(names(preview(&agent, None, &library).unwrap()), ["oauth"]);
        write(home.join(".config.json"), "legacy");
        assert_eq!(names(preview(&agent, None, &library).unwrap()), ["legacy"]);
        agent
            .env
            .insert("OPENCLAUDE_CONFIG_DIR".into(), "relative".into());
        assert!(preview(&agent, None, &library).is_err());
        assert_eq!(
            names(preview(&agent, claude.to_str(), &library).unwrap()),
            ["manual"]
        );
        fs::remove_dir_all(home).unwrap();
    }
}
