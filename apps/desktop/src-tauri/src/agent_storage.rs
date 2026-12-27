use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

// Only named instances opt out of the legacy/default CLI login import.
// The UI cannot choose a credential path through an instance identifier.
pub const AUTH_ENV: &[&str] = &[
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN_FD",
    "CLAUDE_CODE_API_KEY_FD",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

pub(crate) fn is_openclaude(agent: &crate::types::Agent) -> bool {
    agent.id == "openclaude" && agent.protocol == "claude"
}

fn openclaude_env(agent: &crate::types::Agent, key: &str) -> Option<std::ffi::OsString> {
    #[cfg(windows)]
    let key = agent
        .env
        .keys()
        .find(|name| name.eq_ignore_ascii_case(key))
        .map_or(key, String::as_str);
    agent
        .env
        .get(key)
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os(key))
        .filter(|value| !value.is_empty())
}

// OpenClaude keeps its global file beside ~/.openclaude by default, but
// inside the configured directory when OPENCLAUDE_CONFIG_DIR is nonempty.
pub(crate) fn openclaude_dirs(agent: &crate::types::Agent, home: &Path) -> (PathBuf, PathBuf) {
    match openclaude_env(agent, "OPENCLAUDE_CONFIG_DIR").map(PathBuf::from) {
        Some(dir) => (dir.clone(), dir),
        None => (home.join(".openclaude"), home.to_owned()),
    }
}

pub(crate) fn openclaude_global_file(
    agent: &crate::types::Agent,
    config: Option<&Path>,
    global: &Path,
) -> PathBuf {
    // OpenClaude uses an existing legacy file before checking the OAuth suffix.
    if let Some(legacy) = config
        .map(|dir| dir.join(".config.json"))
        .filter(|f| f.is_file())
    {
        legacy
    } else if openclaude_env(agent, "OPENCLAUDE_CUSTOM_OAUTH_URL").is_some() {
        global.join(".openclaude-custom-oauth.json")
    } else {
        global.join(".openclaude.json")
    }
}

pub fn validate_instance(agent: &crate::types::Agent) -> Result<(), String> {
    if let Some(id) = &agent.instance_id {
        uuid::Uuid::parse_str(id).map_err(|_| "账号实例标识无效")?;
        if is_openclaude(agent) || !matches!(agent.protocol.as_str(), "codex" | "claude") {
            return Err("此 Agent 尚未提供已验证的独立账号配置目录，请使用默认账号实例。".into());
        }
    }
    Ok(())
}

pub fn prepare_agent(
    root: &Path,
    agent: &crate::types::Agent,
) -> Result<Option<(String, PathBuf)>, String> {
    validate_instance(agent)?;
    // OpenClaude speaks Claude stream-json and manages its own account files.
    if is_openclaude(agent) {
        return Ok(None);
    }
    if let Some(id) = &agent.instance_id {
        let id = uuid::Uuid::parse_str(id).map_err(|_| "账号实例标识无效")?;
        let parent = root.join("instances").join(id.to_string());
        let directory = parent.join(&agent.protocol);
        fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [&parent, &directory] {
                fs::set_permissions(path, fs::Permissions::from_mode(0o700))
                    .map_err(|e| e.to_string())?;
            }
        }
        // Never import a default account's credentials or synchronize subsequent
        // external logins into an explicitly isolated instance.
        let variable = if agent.protocol == "codex" {
            sanitize_codex_at(&directory)?;
            "CODEX_HOME"
        } else {
            "CLAUDE_CONFIG_DIR"
        };
        return Ok(Some((variable.into(), directory)));
    }
    prepare(root, &agent.protocol, &agent.env)
}

pub fn configure(
    cmd: &mut tokio::process::Command,
    prepared: &Option<(String, PathBuf)>,
    agent: &crate::types::Agent,
) {
    if agent.instance_id.is_some() {
        for variable in AUTH_ENV {
            cmd.env_remove(variable);
        }
    }
    if let Some((variable, directory)) = prepared {
        cmd.env(variable, directory);
    }
}

/// Detect a subsequent login/configuration edit before borrowing an idle CLI.
/// Only the digest is retained; authentication contents never leave this call.
pub fn connection_stamp(
    agent: &crate::types::Agent,
    prepared: &Option<(String, PathBuf)>,
    cwd: &Path,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    let mut openclaude_global = None;
    let mut roots = prepared
        .iter()
        .map(|(_, directory)| directory.clone())
        .collect::<Vec<_>>();
    if agent.instance_id.is_none() {
        let home = crate::user_home::directory()?;
        let configuration_root = if agent.protocol == "codex" {
            agent
                .env
                .get("CODEX_HOME")
                .map(PathBuf::from)
                .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
                .unwrap_or(home.join(".codex"))
        } else if is_openclaude(agent) {
            let (config, global) = openclaude_dirs(agent, &home);
            let config = cwd.join(config);
            openclaude_global = Some(openclaude_global_file(
                agent,
                Some(&config),
                &cwd.join(global),
            ));
            config
        } else if agent.protocol == "acp" {
            let variable = |name: &str| agent.env.get(name).cloned().or_else(|| std::env::var(name).ok()).filter(|value| !value.trim().is_empty());
            // Cursor is an ACP provider with its own auth/configuration roots.
            // A CLI login performed outside Lumo must invalidate a warm lease.
            for name in ["CURSOR_API_KEY", "CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME"] {
                digest.update(name);
                digest.update(variable(name).unwrap_or_default());
            }
            let config = variable("CURSOR_CONFIG_DIR").map(PathBuf::from)
                .or_else(|| variable("XDG_CONFIG_HOME").map(|root| PathBuf::from(root).join("cursor")))
                .unwrap_or_else(|| home.join(".cursor"));
            #[cfg(target_os="macos")]
            roots.push(home.join(".cursor"));
            #[cfg(target_os="windows")]
            roots.push(variable("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData/Roaming")).join("Cursor"));
            #[cfg(not(any(target_os="macos",target_os="windows")))]
            roots.push(variable("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".config")).join("cursor"));
            config
        } else {
            agent
                .env
                .get("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from))
                .unwrap_or(home.join(".claude"))
        };
        roots.push(configuration_root);
        for variable in AUTH_ENV {
            digest.update(variable);
            digest.update(std::env::var(variable).unwrap_or_default());
        }
    }
    let files: &[&str] = if openclaude_global.is_some() {
        &[
            "settings.json",
            ".credentials.json",
            ".openclaude-profile.json",
            ".openclaude.json",
        ]
    } else {
        &[
            "auth.json",
            "config.toml",
            "settings.json",
            ".credentials.json",
            ".claude.json",
            "cli-config.json",
        ]
    };
    for root in roots {
        digest.update(root.to_string_lossy().as_bytes());
        for &name in files {
            let path = match (name, &openclaude_global) {
                (".openclaude.json", Some(global)) => global.clone(),
                // OpenClaude falls back to the project profile only when
                // the user profile is absent.
                (".openclaude-profile.json", Some(_))
                    if !root.join(name).exists() && cwd.join(name).is_file() =>
                {
                    cwd.join(name)
                }
                _ => root.join(name),
            };
            digest.update(name);
            match fs::read(&path) {
                Ok(bytes) => {
                    // Claude writes first-start/migration/usage bookkeeping on
                    // launch. Preserve unknown settings in the digest, but do
                    // not mistake these documented local counters for a login
                    // or connection configuration change.
                    let bytes = if matches!(name, ".claude.json" | ".openclaude.json") {
                        connection_config(&bytes)
                    } else {
                        bytes
                    };
                    if bytes.is_empty() {
                        digest.update([0]);
                    } else {
                        digest.update([1]);
                        digest.update(bytes);
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => digest.update([0]),
                Err(_) => return Err("无法校验账号配置，请重新检查 CLI 登录。".into()),
            }
        }
    }
    for path in std::iter::once(&agent.command).chain(agent.args.iter()) {
        if let Ok(metadata) = fs::metadata(path) {
            digest.update(path);
            digest.update(metadata.len().to_le_bytes());
            if let Ok(time) = metadata.modified().and_then(|time| {
                time.duration_since(std::time::UNIX_EPOCH)
                    .map_err(std::io::Error::other)
            }) {
                digest.update(time.as_nanos().to_le_bytes());
            }
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}
fn connection_config(bytes: &[u8]) -> Vec<u8> {
    let Ok(mut value) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return bytes.to_vec();
    };
    let Some(object) = value.as_object_mut() else {
        return bytes.to_vec();
    };
    for name in [
        "firstStartTime",
        "firstStartVersion",
        "machineID",
        "opusProMigrationComplete",
        "sonnet1m45MigrationComplete",
        "seenNotifications",
        "hasResetAutoModeOptInForDefaultOffer",
        "migrationVersion",
        "userID",
        "pluginUsage",
        "numStartups",
    ] {
        object.remove(name);
    }
    if object.is_empty() {
        vec![]
    } else {
        serde_json::to_vec(&value).unwrap_or_else(|_| bytes.to_vec())
    }
}

fn copy_initial(source: &Path, target: &Path, names: &[&str]) -> Result<(), String> {
    for name in names {
        let from = source.join(name);
        let to = target.join(name);
        if !from.is_file() || to.exists() {
            continue;
        }
        fs::copy(&from, &to).map_err(|e| format!("无法初始化 Agent 本地配置：{e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&to, fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

// A local token refresh must survive ordinary launches. An explicit subsequent
// CLI login changes the source file and should propagate to the isolated client.
fn sync_external_login(source: &Path, target: &Path) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let from = source.join("auth.json");
    let to = target.join("auth.json");
    if source == target || !from.is_file() {
        return Ok(());
    }
    let data = fs::read(&from).map_err(|e| e.to_string())?;
    let fingerprint = format!("{:x}", Sha256::digest(&data));
    let marker = target.join(".lumo-source-auth");
    let previous = fs::read_to_string(&marker).ok();
    let changed = previous
        .as_ref()
        .map(|old| old != &fingerprint)
        .unwrap_or_else(|| {
            let source_time = fs::metadata(&from).and_then(|m| m.modified()).ok();
            let target_time = fs::metadata(&to).and_then(|m| m.modified()).ok();
            source_time
                .zip(target_time)
                .map(|(a, b)| a > b)
                .unwrap_or(false)
        });
    if changed {
        fs::write(to, &data).map_err(|e| e.to_string())?;
    }
    fs::write(marker, fingerprint).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) const QWEN_HOME_GUIDANCE: &str =
    "无法确定 QWEN_HOME 的相对路径基准。请手动选择 Qwen Code 配置目录，或将 QWEN_HOME 设为绝对路径。";

/// Qwen resolves ordinary relative values against the CLI session's cwd.
/// Neither global importer has that cwd. Return the unresolved setting in
/// Err only for recognizing an explicitly selected profile, never for I/O.
pub(crate) fn qwen_home(agent: &crate::types::Agent, home: &Path) -> Result<PathBuf, PathBuf> {
    use std::path::Component;

    let key = "QWEN_HOME";
    #[cfg(windows)]
    let key = agent
        .env
        .keys()
        .find(|k| k.eq_ignore_ascii_case(key))
        .map_or(key, String::as_str);
    let value = agent
        .env
        .get(key)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os(key).map(PathBuf::from))
        .unwrap_or_default();
    let (mut dir, path) = match value.to_str() {
        Some("") => return Ok(home.join(".qwen")),
        Some("~") => return Ok(home.to_owned()),
        Some(s) if s.starts_with("~/") || s.starts_with("~\\") => (
            home.to_owned(),
            PathBuf::from(format!("./{}", s[2..].replace('\\', "/"))),
        ),
        _ if value.is_absolute() => (PathBuf::new(), value),
        _ => return Err(value),
    };
    // Qwen's path.join/resolve collapses '..' before looking up any symlinks.
    for part in path.components() {
        match part {
            Component::Prefix(_) | Component::RootDir => dir.push(part.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                dir.pop();
            }
            Component::Normal(name) => {
                // Append literally so a nested "C:" cannot replace the drive.
                dir.push("");
                dir.as_mut_os_string().push(name);
            }
        }
    }
    Ok(dir)
}

pub fn prepare(
    root: &Path,
    protocol: &str,
    env: &HashMap<String, String>,
) -> Result<Option<(String, PathBuf)>, String> {
    let home = crate::user_home::directory()?;
    let (variable, source, directory, names): (&str, PathBuf, &str, &[&str]) = match protocol {
        "codex" => (
            "CODEX_HOME",
            env.get("CODEX_HOME")
                .map(PathBuf::from)
                .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
                .unwrap_or_else(|| home.join(".codex")),
            "codex",
            &["config.toml", "auth.json"],
        ),
        "claude" => (
            "CLAUDE_CONFIG_DIR",
            env.get("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from))
                .unwrap_or_else(|| home.join(".claude")),
            "claude",
            &["settings.json", ".credentials.json"],
        ),
        _ => return Ok(None),
    };
    let target = root.join(directory);
    fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    // Import configuration and authentication only. Sessions, logs, caches and
    // databases always start in Lumo's directory and are never linked back.
    copy_initial(&source, &target, names)?;
    if protocol == "codex" {
        sync_external_login(&source, &target)?;
    }
    // Configuration follows the user's CLI settings; refreshed private credentials
    // and all session/history data stay in the isolated directory.
    if protocol == "codex" && source != target && source.join("config.toml").is_file() {
        let data = codex_config(&fs::read(source.join("config.toml")).map_err(|e| e.to_string())?);
        if fs::read(target.join("config.toml")).ok().as_deref() != Some(data.as_slice()) {
            fs::write(target.join("config.toml"), data).map_err(|e| e.to_string())?;
        }
    }
    if protocol == "codex" { sanitize_codex_at(&target)?; }
    Ok(Some((variable.into(), target)))
}

fn sanitize_codex_at(directory: &Path) -> Result<(), String> {
    let file = directory.join("config.toml");
    if !file.is_file() { return Ok(()); }
    let original = fs::read(&file).map_err(|error| error.to_string())?;
    let cleaned = codex_config(&original);
    if cleaned != original { fs::write(file, cleaned).map_err(|error|error.to_string())?; }
    Ok(())
}

fn codex_config(bytes: &[u8]) -> Vec<u8> {
    let Ok(text) = std::str::from_utf8(bytes) else { return bytes.to_vec(); };
    let Ok(mut value) = toml::from_str::<toml::Value>(text) else { return bytes.to_vec(); };
    let Some(root) = value.as_table_mut() else { return bytes.to_vec(); };
    let mut changed = root.remove("disable_response_storage").is_some();
    let mut fallback = None;
    if let Some(providers) = root.get_mut("model_providers").and_then(toml::Value::as_table_mut) {
        for provider in providers.iter_mut().filter_map(|(_, value)| value.as_table_mut()) {
            changed |= provider.remove("approval_mode").is_some();
            if let Some(names) = provider.remove("project_doc_fallback_filenames") {
                changed = true;
                fallback.get_or_insert(names);
            }
        }
    }
    if let Some(names) = fallback { root.entry("project_doc_fallback_filenames").or_insert(names); }
    if changed { toml::to_string(&value).map(String::into_bytes).unwrap_or_else(|_| bytes.to_vec()) } else { bytes.to_vec() }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_import_removes_ignored_fields_without_losing_provider_or_document_settings() {
        let original = b"disable_response_storage = true\nmodel = 'fixture'\n[mcp_servers.files]\ncommand = 'node'\n[model_providers.codexcn]\nbase_url = 'https://fixture.invalid/v1'\napproval_mode = 'auto'\nproject_doc_fallback_filenames = ['NOTES.md']\n";
        let cleaned = codex_config(original);
        let config: toml::Value = toml::from_str(std::str::from_utf8(&cleaned).unwrap()).unwrap();
        assert!(config.get("disable_response_storage").is_none());
        assert!(config["model_providers"]["codexcn"].get("approval_mode").is_none());
        assert_eq!(config["project_doc_fallback_filenames"][0].as_str(), Some("NOTES.md"));
        assert_eq!(config["mcp_servers"]["files"]["command"].as_str(), Some("node"));
        assert_eq!(config["model_providers"]["codexcn"]["base_url"].as_str(), Some("https://fixture.invalid/v1"));
        assert_eq!(codex_config(&cleaned), cleaned);
    }
    #[test]
    fn claude_bookkeeping_does_not_hide_real_configuration_edits() {
        assert!(
            connection_config(br#"{"firstStartTime":"now","pluginUsage":{"count":1}}"#).is_empty()
        );
        let first = connection_config(
            br#"{"firstStartTime":"now","mcpServers":{"a":{}},"futureSetting":true}"#,
        );
        assert_eq!(
            first,
            connection_config(
                br#"{"firstStartTime":"later","mcpServers":{"a":{}},"futureSetting":true}"#
            )
        );
        assert_ne!(
            first,
            connection_config(br#"{"mcpServers":{"b":{}},"futureSetting":true}"#)
        );
        assert_ne!(
            first,
            connection_config(br#"{"mcpServers":{"a":{}},"futureSetting":false}"#)
        );
    }
    #[test]
    fn openclaude_does_not_import_claude_code_settings_or_credentials() {
        let root = std::env::temp_dir().join(format!("lumo-openclaude-{}", uuid::Uuid::new_v4()));
        let source = root.join("claude-code");
        let private = root.join("private");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("settings.json"), "{}").unwrap();
        fs::write(source.join(".credentials.json"), "fixture").unwrap();
        let mut agent: crate::types::Agent = serde_json::from_value(serde_json::json!({
            "id":"openclaude", "name":"OpenClaude", "protocol":"claude",
            "command":"openclaude", "args":[], "env":{"CLAUDE_CONFIG_DIR":source}
        })).unwrap();
        let prepared = prepare_agent(&private, &agent).unwrap();
        assert!(prepared.is_none());
        assert!(!private.exists());
        agent.instance_id = Some(uuid::Uuid::new_v4().to_string());
        assert!(prepare_agent(&private, &agent).is_err());
        agent.instance_id = None;
        for id in ["claude", "custom-claude"] {
            agent.id = id.into();
            let (key, path) = prepare_agent(&private, &agent).unwrap().unwrap();
            assert_eq!(key, "CLAUDE_CONFIG_DIR");
            assert_eq!(fs::read_to_string(path.join(".credentials.json")).unwrap(), "fixture");
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn openclaude_empty_config_dir_uses_the_native_home_layout() {
        let mut agent: crate::types::Agent = serde_json::from_value(serde_json::json!({
            "id":"openclaude", "name":"OpenClaude", "protocol":"claude",
            "command":"openclaude", "args":[], "env":{"OPENCLAUDE_CONFIG_DIR":""}
        })).unwrap();
        let home = Path::new("fixture");
        assert_eq!(
            openclaude_dirs(&agent, home),
            (home.join(".openclaude"), home.to_owned())
        );
        let explicit = home.join("custom");
        agent.env.insert(
            "OPENCLAUDE_CONFIG_DIR".into(),
            explicit.to_string_lossy().into_owned(),
        );
        assert_eq!(openclaude_dirs(&agent, home), (explicit.clone(), explicit));
    }
    #[test]
    fn openclaude_profiles_follow_the_task_directory_and_prefer_the_user_profile() {
        let cwd = std::env::temp_dir().join(format!("lumo-openclaude-{}", uuid::Uuid::new_v4()));
        let config = cwd.join("config");
        fs::create_dir_all(&config).unwrap();
        let mut agent: crate::types::Agent = serde_json::from_value(serde_json::json!({
            "id":"openclaude", "name":"OpenClaude", "protocol":"claude",
            "command":"openclaude", "args":[], "env":{"OPENCLAUDE_CUSTOM_OAUTH_URL":""}
        })).unwrap();
        let key = if cfg!(windows) {
            "openclaude_config_dir"
        } else {
            "OPENCLAUDE_CONFIG_DIR"
        };
        agent.env.insert(key.into(), "config".into());
        let stamp = || connection_stamp(&agent, &None, &cwd).unwrap();
        let initial = stamp();
        let profile = ".openclaude-profile.json";
        fs::write(cwd.join(profile), "legacy").unwrap();
        let legacy = stamp();
        assert_ne!(initial, legacy);
        fs::write(config.join(profile), "primary").unwrap();
        let primary = stamp();
        assert_ne!(legacy, primary);
        fs::write(cwd.join(profile), "unrelated").unwrap();
        assert_eq!(primary, stamp());
        agent.env.insert("OPENCLAUDE_CUSTOM_OAUTH_URL".into(), "https://example.invalid".into());
        let custom = connection_stamp(&agent, &None, &cwd).unwrap();
        fs::write(config.join(".openclaude-custom-oauth.json"), "changed").unwrap();
        assert_ne!(custom, connection_stamp(&agent, &None, &cwd).unwrap());
        fs::write(config.join(".config.json"), "legacy-global").unwrap();
        let legacy_global = connection_stamp(&agent, &None, &cwd).unwrap();
        fs::write(config.join(".openclaude-custom-oauth.json"), "ignored").unwrap();
        assert_eq!(legacy_global, connection_stamp(&agent, &None, &cwd).unwrap());
        fs::write(config.join(".config.json"), "updated").unwrap();
        assert_ne!(legacy_global, connection_stamp(&agent, &None, &cwd).unwrap());
        fs::remove_dir_all(cwd).unwrap();
    }
    #[test]
    fn openclaude_connection_follows_its_own_provider_and_settings() {
        let root = std::env::temp_dir().join(format!("lumo-openclaude-{}", uuid::Uuid::new_v4()));
        let config = root.join("openclaude");
        fs::create_dir_all(&config).unwrap();
        let agent: crate::types::Agent = serde_json::from_value(serde_json::json!({
            "id":"openclaude", "name":"OpenClaude", "protocol":"claude",
            "command":"openclaude", "args":[],
            "env":{"OPENCLAUDE_CONFIG_DIR":config,"CLAUDE_CONFIG_DIR":root,"OPENCLAUDE_CUSTOM_OAUTH_URL":""}
        })).unwrap();
        let stamp = || connection_stamp(&agent, &None, &root).unwrap();
        let initial = stamp();
        fs::write(root.join("settings.json"), "unrelated").unwrap();
        assert_eq!(initial, stamp());
        for name in [
            ".openclaude-profile.json",
            "settings.json",
            ".openclaude.json",
            ".credentials.json",
        ] {
            let before = stamp();
            fs::write(config.join(name), r#"{"provider":"fixture"}"#).unwrap();
            assert_ne!(before, stamp(), "{name}");
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn named_instances_never_import_or_resynchronize_other_accounts() {
        use serde_json::json;
        let root = std::env::temp_dir().join(format!("lumo-named-{}", uuid::Uuid::new_v4()));
        let source = root.join("external");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("auth.json"), "external-account").unwrap();
        fs::write(source.join("config.toml"), "external-model").unwrap();
        let mut agent:crate::types::Agent=serde_json::from_value(json!({"id":"codex","name":"Codex","command":"codex","args":[],"protocol":"codex","env":{"CODEX_HOME":source},"instanceId":uuid::Uuid::new_v4().to_string()})).unwrap();
        let private = root.join("private");
        let (_, first) = prepare_agent(&private, &agent).unwrap().unwrap();
        assert!(!first.join("auth.json").exists());
        assert!(!first.join("config.toml").exists());
        fs::write(first.join("auth.json"), "first-account").unwrap();
        let first_id = agent.instance_id.clone();
        agent.instance_id = Some(uuid::Uuid::new_v4().to_string());
        let (_, second) = prepare_agent(&private, &agent).unwrap().unwrap();
        assert_ne!(first, second);
        assert!(!second.join("auth.json").exists());
        fs::write(second.join("auth.json"), "second-account").unwrap();
        fs::write(source.join("auth.json"), "changed-external-account").unwrap();
        agent.instance_id = first_id;
        prepare_agent(&private, &agent).unwrap();
        assert_eq!(
            fs::read_to_string(first.join("auth.json")).unwrap(),
            "first-account"
        );
        assert_eq!(
            fs::read_to_string(second.join("auth.json")).unwrap(),
            "second-account"
        );
        let mut cmd = tokio::process::Command::new("test-cli");
        cmd.env("OPENAI_API_KEY", "test-inherited");
        configure(
            &mut cmd,
            &Some(("CODEX_HOME".into(), first.clone())),
            &agent,
        );
        let env = cmd.as_std().get_envs().collect::<HashMap<_, _>>();
        assert_eq!(env[std::ffi::OsStr::new("OPENAI_API_KEY")], None);
        assert_eq!(
            env[std::ffi::OsStr::new("CODEX_HOME")],
            Some(first.as_os_str())
        );
        agent.instance_id = Some("../../external".into());
        assert!(prepare_agent(&private, &agent).is_err());
        agent.instance_id = Some(uuid::Uuid::new_v4().to_string());
        agent.protocol = "acp".into();
        assert!(prepare_agent(&private, &agent).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn imports_configuration_once_without_copying_history_or_replacing_private_credentials() {
        let root = std::env::temp_dir().join(format!("lumo-isolation-{}", uuid::Uuid::new_v4()));
        let source = root.join("shared");
        let target = root.join("private");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(source.join("config.toml"), "model = 'fixture'").unwrap();
        fs::write(source.join("auth.json"), "fixture-auth").unwrap();
        fs::write(source.join("history.jsonl"), "shared history").unwrap();
        copy_initial(&source, &target, &["config.toml", "auth.json"]).unwrap();
        assert!(!target.join("history.jsonl").exists());
        fs::write(target.join("auth.json"), "private-refreshed-auth").unwrap();
        copy_initial(&source, &target, &["config.toml", "auth.json"]).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("auth.json")).unwrap(),
            "private-refreshed-auth"
        );
        assert_eq!(
            fs::read_to_string(source.join("auth.json")).unwrap(),
            "fixture-auth"
        );
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod settings_refresh_tests {
    use super::*;
    #[test]
    fn acp_cursor_configuration_and_external_login_changes_invalidate_connection_identity() {
        let root=std::env::temp_dir().join(format!("lumo-cursor-stamp-{}",uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let mut agent:crate::types::Agent=serde_json::from_value(serde_json::json!({"id":"cursor","name":"Cursor","protocol":"acp","command":"cursor-agent","args":["acp"],"env":{"CURSOR_CONFIG_DIR":root}})).unwrap();
        let before=connection_stamp(&agent,&None,&root).unwrap();
        fs::write(root.join("cli-config.json"),"{\"model\":\"one\"}").unwrap();
        let configured=connection_stamp(&agent,&None,&root).unwrap();
        assert_ne!(before,configured);
        fs::write(root.join("auth.json"),"fixture-auth-one").unwrap();
        let first=connection_stamp(&agent,&None,&root).unwrap();
        fs::write(root.join("auth.json"),"fixture-auth-two").unwrap();
        assert_ne!(first,connection_stamp(&agent,&None,&root).unwrap());
        agent.env.insert("CURSOR_API_KEY".into(),"fixture-env-key".into());
        let explicit=connection_stamp(&agent,&None,&root).unwrap();
        agent.env.insert("CURSOR_API_KEY".into(),"changed-env-key".into());
        assert_ne!(explicit,connection_stamp(&agent,&None,&root).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn codex_model_settings_refresh_without_replacing_private_auth_or_importing_history() {
        let root =
            std::env::temp_dir().join(format!("lumo-config-refresh-{}", uuid::Uuid::new_v4()));
        let source = root.join("source");
        std::fs::create_dir_all(&source).unwrap();
        fs::write(source.join("config.toml"), "model='old'").unwrap();
        fs::write(source.join("auth.json"), "source-auth").unwrap();
        let env = HashMap::from([("CODEX_HOME".into(), source.to_string_lossy().into_owned())]);
        let (_, target) = prepare(&root.join("private"), "codex", &env)
            .unwrap()
            .unwrap();
        fs::write(target.join("auth.json"), "refreshed-private-auth").unwrap();
        fs::write(source.join("config.toml"), "model='new'").unwrap();
        fs::write(source.join("history.jsonl"), "do not import").unwrap();
        prepare(&root.join("private"), "codex", &env).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("config.toml")).unwrap(),
            "model='new'"
        );
        assert_eq!(
            fs::read_to_string(target.join("auth.json")).unwrap(),
            "refreshed-private-auth"
        );
        assert!(!target.join("history.jsonl").exists());
        fs::write(source.join("auth.json"), "explicit-new-login").unwrap();
        prepare(&root.join("private"), "codex", &env).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("auth.json")).unwrap(),
            "explicit-new-login"
        );
        fs::remove_dir_all(root).unwrap();
    }
}
