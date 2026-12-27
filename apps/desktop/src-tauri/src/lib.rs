mod a2a;
mod voice;
mod skydive_window;
mod file_access;
mod agent_import;
mod agent_history;
mod agent_storage;
mod agent_usage;
mod agent_products;
mod antigravity_quota;
mod attachments;
mod browser;
mod browser_tools;
mod computer_tools;
mod office_tools;
mod checkpoints;
pub mod cli;
mod cli_catalog;
mod cli_install;
mod cli_process;
mod client_updates;
mod cursor_models;
mod data_home;
#[cfg(windows)]
mod windows_reopen;
mod resource_removal;
mod resource_policy;
mod data_paths;
mod deployment;
mod device_controller;
mod device_tools;
mod diagnostics;
mod deveco_auth;
mod deveco_quota;
mod deveco_server;
mod embeddings;
mod engine;
mod execution_snapshot;
mod execution_trace;
mod design;
mod document_editor;
mod editor_extensions;
mod figma;
mod figma_cache;
mod file_preview;
mod git_change_cache;
mod git_change_watch;
mod clipboard;
mod clipboard_staging;
mod host_authority;
mod host_events;
mod host_execution;
mod host_preparation;
mod host_queue;
mod host_queue_runtime;
mod host_sessions;
mod host_snapshot;
mod host_store;
mod task_inbox;
mod schedule_tools;
mod management_tools;
mod tool_gateway;
mod personal_tools;
mod session_tools;
mod resource_tools;
mod host_team;
mod host_team_runtime;
mod html_preview;
mod installations;
mod knowledge;
mod language;
#[cfg(target_os = "macos")]
mod macos;
mod marketplace;
mod mcp;
mod memory;
mod menu;
mod model_formats;
mod model_gateway;
mod model_selection;
mod session_title;
mod model_stream;
mod network;
mod notifications;
mod onboarding;
mod pet_preferences;
mod plugin_api;
mod composer_references;
mod plugin_authorization;
mod plugin_contract;
mod plugin_surface;
mod startup_payload;
mod workspace_history;
mod transcript_payload;
mod requirements;
mod requirements_workflow;
mod client_storage;
mod plugin_execution;
mod plugin_tools;
mod plugin_usage;
mod session_deliveries;
mod plugin_tool_runtime;
mod tool_catalog;
mod project_apps;
mod projects;
mod provider_accounts;
mod remote;
mod remote_availability;
mod remote_tasks;
mod remote_projects;
mod relay_io;
mod resource_files;
mod control_mcp;
mod credentials;
mod plugin_git;
mod oauth;
mod provider_connections;
mod skills;
mod storage;
mod storage_inventory;
mod storage_cleanup;
mod storage_maintenance;
mod terminal;
mod terminal_tools;
mod types;
mod user_home;
#[cfg(windows)]
mod opencode_desktop;
#[cfg(windows)]
mod qwen_desktop;
#[cfg(any(windows, target_os = "macos"))]
mod zcode_desktop;
use serde_json::{json, Value};
use std::{collections::HashMap, io::Write, path::PathBuf, sync::Arc};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

// WebView2 requires a consistent style for views sharing a data directory.
fn webview_scroll_bar_style() -> tauri::webview::ScrollBarStyle {
    #[cfg(windows)]
    return tauri::webview::ScrollBarStyle::FluentOverlay;
    #[cfg(not(windows))]
    tauri::webview::ScrollBarStyle::Default
}
use tokio::{process::Command, sync::Mutex};
use types::*;
fn background_command(program: &str) -> Command {
    let mut command = Command::new(program);
    cli_process::hide_console(&mut command);
    command
}
struct Hub {
    host: host_store::HostStore,
    installations: installations::Installations,
    runs: Mutex<HashMap<String, Arc<engine::Process>>>,
    terminals: terminal::Terminals,
    file: PathBuf,
    save_lock: Arc<Mutex<()>>,
    save_preparation: Mutex<()>,
    lifecycle: Mutex<()>,
    quota_reads: provider_accounts::QuotaReads,
    deveco_login_sessions: deveco_auth::LoginSessions,
    checkpoint_ops: Mutex<()>,
    path: String,
}
#[tauri::command]
async fn detect_project_apps(
    state: State<'_, Hub>,
) -> Result<Vec<project_apps::ProjectApp>, String> {
    let path = state.path.clone();
    tauri::async_runtime::spawn_blocking(move || project_apps::detect(&path))
        .await
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn open_project(state: State<'_, Hub>, path: String, target: String) -> Result<(), String> {
    let search = state.path.clone();
    tauri::async_runtime::spawn_blocking(move || project_apps::open(&path, &target, &search))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn import_attachment(state: State<'_, Hub>, name: String, data: String, session_id: Option<String>) -> Result<Attachment, String> {
    use base64::Engine;
    if data.len() > 28 * 1024 * 1024 {
        return Err("单个附件不能超过 20 MB".into());
    }
    let file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| "附件内容无效")?;
        attachments::save(&data_paths::attachment_root(&file, session_id.as_deref())?, &name, &bytes)
    }).await.map_err(|error| error.to_string())?
}
#[tauri::command]
fn inspect_attachment_path(path: String) -> Result<Value, String> {
    let path = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if !metadata.is_dir() && !metadata.is_file() { return Err("请选择文件或文件夹".into()); }
    Ok(serde_json::json!({"path":path,"directory":metadata.is_dir()}))
}
#[tauri::command]
fn import_attachment_path(state: State<Hub>, path: String, session_id: Option<String>) -> Result<Attachment, String> {
    let path = std::path::Path::new(&path);
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > 20 * 1024 * 1024 {
        return Err("请选择不超过 20 MB 的文件".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    attachments::save(
        &data_paths::attachment_root(&state.file, session_id.as_deref())?,
        &path.file_name().unwrap_or_default().to_string_lossy(),
        &bytes,
    )
}
#[cfg(windows)]
fn shell_path() -> String {
    let mut paths: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        paths.push(PathBuf::from(appdata).join("npm"));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        let profile = PathBuf::from(profile);
        append_user_cli_paths(&mut paths, &profile);
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        paths.push(PathBuf::from(local).join("Microsoft/WinGet/Links"));
    }
    std::env::join_paths(paths)
        .unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
        .to_string_lossy()
        .into_owned()
}
#[cfg(not(windows))]
fn login_shell(value: Option<&str>) -> String {
    value
        .filter(|shell| {
            let path = std::path::Path::new(shell);
            path.is_absolute() && path.is_file()
        })
        .unwrap_or(if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/sh"
        })
        .into()
}
#[cfg(not(windows))]
fn shell_path() -> String {
    let shell = login_shell(std::env::var("SHELL").ok().as_deref());
    let result = std::process::Command::new(shell)
        .args(["-lc", "printf '%s' \"$PATH\""])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let mut paths: Vec<PathBuf> = std::env::split_paths(&result)
        .chain(std::env::split_paths(
            &std::env::var("PATH").unwrap_or_default(),
        ))
        .collect();
    if let Some(home) = std::env::var_os("HOME") {
        append_user_cli_paths(&mut paths, std::path::Path::new(&home));
    }
    paths.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    std::env::join_paths(paths)
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn append_user_cli_paths(paths: &mut Vec<PathBuf>, home: &std::path::Path) {
    for folder in [
        ".local/bin",
        ".cargo/bin",
        ".cursor/bin",
        ".gemini/bin",
        ".npm-global/bin",
        ".volta/bin",
        ".asdf/shims",
        ".local/share/mise/shims",
        ".bun/bin",
        ".local/share/pnpm",
    ] {
        let candidate = home.join(folder);
        if !paths.contains(&candidate) {
            paths.push(candidate);
        }
    }
    // Finder/Start Menu launches do not always inherit shell-managed Node paths.
    for (root, suffix) in [
        (".nvm/versions/node", "bin"),
        (".local/share/fnm/node-versions", "installation/bin"),
        (
            "Library/Application Support/fnm/node-versions",
            "installation/bin",
        ),
    ] {
        if let Ok(entries) = std::fs::read_dir(home.join(root)) {
            let mut bins: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path().join(suffix))
                .filter(|path| path.is_dir())
                .collect();
            bins.sort();
            bins.reverse();
            for path in bins {
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
        }
    }
}
#[cfg(windows)]
fn registry_agent_paths() -> &'static std::sync::Mutex<Vec<PathBuf>> {
    static PATHS: std::sync::OnceLock<std::sync::Mutex<Vec<PathBuf>>> = std::sync::OnceLock::new();
    PATHS.get_or_init(Default::default)
}
fn local_agent_path(base: &str) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = std::env::split_paths(base).collect();
    if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        append_user_cli_paths(&mut paths, std::path::Path::new(&home));
    }
    for key in ["NVM_SYMLINK", "PNPM_HOME", "VOLTA_HOME"] {
        if let Some(value) = std::env::var_os(key) {
            let path = PathBuf::from(value);
            paths.push(if key == "VOLTA_HOME" {
                path.join("bin")
            } else {
                path
            });
        }
    }
    #[cfg(windows)]
    if let Ok(saved) = registry_agent_paths().lock() {
        paths.extend(saved.iter().cloned());
    }
    paths
}
#[cfg(windows)]
const WINDOWS_PATH_QUERY: &str = concat!(
    // Windows PowerShell otherwise encodes piped output with the legacy
    // console code page, losing characters before Rust can decode the path.
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); ",
    "[Environment]::GetEnvironmentVariable('Path','User'); ",
    "[Environment]::GetEnvironmentVariable('Path','Machine')",
);

async fn refreshed_agent_path(base: &str) -> String {
    let paths = local_agent_path(base);
    #[cfg(windows)]
    {
        let mut paths = paths;
        // A running GUI process does not inherit PATH changes made by a CLI installer.
        let mut registry_path = Command::new("powershell.exe");
        registry_path.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            WINDOWS_PATH_QUERY,
        ]);
        let result = cli_process::output(&mut registry_path, std::time::Duration::from_secs(5)).await;
        if let Ok(output) = result {
            if output.status.success() {
                let registry = String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .flat_map(|line| std::env::split_paths(line.trim()).collect::<Vec<_>>())
                    .collect::<Vec<_>>();
                paths.extend(registry.iter().cloned());
                if let Ok(mut saved) = registry_agent_paths().lock() {
                    *saved = registry;
                }
            }
        }
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let root = PathBuf::from(appdata);
            paths.push(root.join("npm"));
            if let Ok(entries) = std::fs::read_dir(root.join("nvm")) {
                for entry in entries.flatten() {
                    if entry.path().is_dir() {
                        paths.push(entry.path());
                    }
                }
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let root = PathBuf::from(local);
            paths.push(root.join("Microsoft/WinGet/Links"));
            paths.push(root.join("agy/bin"));
        }
        return std::env::join_paths(paths)
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
    }
    #[cfg(not(windows))]
    std::env::join_paths(paths)
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
async fn prepare_agent_launch(agent: &mut Agent, base: &str) -> Result<String, String> {
    #[cfg(any(windows, target_os = "macos"))]
    if zcode_desktop::default_agent(agent) {
        let search = refreshed_agent_path(base).await;
        if let Some(command) = resolve_command(&agent.command, &search) {
            agent.command = command;
        } else {
            zcode_desktop::prepare(agent)?;
        }
        return Ok(search);
    }
    let (command, search) = agent_entry(agent, base).await?;
    agent.command = command;
    Ok(search)
}

// Keep desktop fallback scoped to the built-in agent. The CLI installer
// must still be able to tell that there is no standalone command.
async fn agent_entry(agent: &Agent, base: &str) -> Result<(String, String), String> {
    #[cfg(windows)]
    if opencode_desktop::default_agent(agent) || qwen_desktop::default_agent(agent) {
        let local = local_search_path(base);
        if let Some(command) = resolve_command(&agent.command, &local) {
            return Ok((command, local));
        }
        let search = refreshed_agent_path(base).await;
        let command = if agent.id == "qwen" {
            qwen_desktop::command(&search)?
        } else {
            opencode_desktop::command(&search)?
        };
        return Ok((command, search));
    }
    agent_launch_path(&agent.command, base).await
}

fn local_search_path(base: &str) -> String {
    std::env::join_paths(local_agent_path(base))
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

// Normal turns already know the CLI. Resolve locally first; only an explicit
// re-detection or a missing executable needs a Windows registry PATH refresh.
// Keep the full search path for child tools (including Node/npm wrappers).
async fn agent_launch_path(command: &str, base: &str) -> Result<(String, String), String> {
    let local = local_search_path(base);
    if let Some(command) = resolve_command(command, &local) {
        return Ok((command, local));
    }
    let search = refreshed_agent_path(base).await;
    resolve_command(command, &search)
        .map(|command| (command, search))
        .ok_or_else(|| "没有找到 Agent CLI。请在执行任务的电脑上打开「设置 → Agents」，安装 CLI 或配置可执行文件后重试。".into())
}
#[tauri::command]
fn claim_onboarding(state: State<Hub>, legacy_complete: bool) -> Result<bool, String> {
    onboarding::claim(&state.file, legacy_complete)
}
#[tauri::command]
fn load_onboarding_progress(state: State<Hub>) -> Result<Value, String> {
    onboarding::load_progress(&state.file)
}
#[tauri::command]
fn save_onboarding_progress(state: State<Hub>, progress: Value) -> Result<(), String> {
    onboarding::save_progress(&state.file, progress)
}
#[tauri::command]
async fn load_state(app: AppHandle, state: State<'_, Hub>) -> Result<Value, String> {
    load_workspace(app, state, false, false).await.map(|(state,_)|state)
}

async fn load_workspace(app: AppHandle, state: State<'_, Hub>, include_base: bool, paged:bool) -> Result<(Value,Option<workspace_history::StartupPages>), String> {
    let _lock = state.save_lock.lock().await;
    let file = state.file.clone();
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let phase_started = std::time::Instant::now();
        let mut pages=paged.then(workspace_history::StartupPages::default);
        let (mut snapshot, generation) = host_snapshot::load_profiled(&file, &host, pages.as_mut(), |operation,started|app.state::<diagnostics::Diagnostics>().phase(operation,started))?;
        app.state::<diagnostics::Diagnostics>().phase("startup_snapshot_read", phase_started);
        let phase_started = std::time::Instant::now();
        if !snapshot.is_null() {
            snapshot.as_object_mut().unwrap().remove("_historyBase");
            if include_base {
                if let Some(id) = generation { snapshot["_historyBase"] = Value::String(id); }
            }
            pet_preferences::apply(&file, &mut snapshot)?;
            storage::refresh_installed_plugins(&file, &mut snapshot);
            storage::defer_managed_plugin_assets(&file, &mut snapshot);
        }
        app.state::<diagnostics::Diagnostics>().phase("startup_plugins_refresh", phase_started);
        Ok((snapshot,pages))
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Serialize large local snapshots on the blocking pool and send their UTF-8
/// bytes through native IPC, preserving every field without a UI-thread encode.
#[tauri::command]
async fn load_state_fast(
    app: AppHandle,
    view: tauri::Webview,
    state: State<'_, Hub>,
    gzip: Option<bool>,
    paged_history: Option<bool>,
    preferred_session: Option<String>,
    preferred_workspace: Option<String>,
    on_preview: Option<tauri::ipc::JavaScriptChannelId>,
) -> Result<tauri::ipc::Response, String> {
    if !matches!(view.label(), "main" | "pet") {
        return Err("只有客户端能读取工作台状态".into());
    }
    // Optional IPC arguments deserialize the channel ID before it is bound to this view.
    let channel = on_preview.map(|id| id.channel_on(view));
    let (mut snapshot, pages) = load_workspace(app.clone(), state, true, paged_history == Some(true)).await?;
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(channel) = channel {
            if let Some(preview) = startup_payload::preview(
                &snapshot,
                preferred_session.as_deref(),
                preferred_workspace.as_deref(),
            ) {
                let _ = channel.send(preview);
            }
        }
        let phase_started = std::time::Instant::now();
        let bytes = match pages.map(|p|p.encode(&mut snapshot)).transpose()?.flatten() {
            Some(bytes)=>bytes,
            None=>startup_payload::encode(&snapshot, gzip.unwrap_or(false))?,
        };
        app.state::<diagnostics::Diagnostics>()
            .phase("startup_encode", phase_started);
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn save_state(app: AppHandle, state: State<'_, Hub>, snapshot: Value) -> Result<(), String> {
    let receipt = save_workspace(&app, &state, || Ok(snapshot)).await?;
    receipt.post_commit_error.map_or(Ok(()),Err)
}

#[tauri::command]
async fn save_state_fast(app: AppHandle, state: State<'_, Hub>, request: tauri::ipc::Request<'_>) -> Result<SaveReceipt, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("状态保存需要二进制数据".into());
    };
    let bytes = bytes.clone();
    let decoder_app = app.clone();
    save_workspace(&app, &state, move || {
        let decoding = std::time::Instant::now();
        let snapshot = startup_payload::decode(&bytes);
        if snapshot.is_err() || decoding.elapsed() >= std::time::Duration::from_secs(1) {
            decoder_app.state::<diagnostics::Diagnostics>().outcome("snapshot_save_decode", decoding, snapshot.is_ok());
        }
        snapshot
    }).await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveReceipt {
    generation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    post_commit_error: Option<String>,
}

async fn save_workspace(
    app: &AppHandle,
    hub: &Hub,
    decode: impl FnOnce() -> Result<Value, String> + Send + 'static,
) -> Result<SaveReceipt, String> {
    // Keep IPC saves ordered while readers and native publishers can use the
    // committed workspace during compression, archive creation and disk writes.
    let _order = hub.save_preparation.lock().await;
    let file = hub.file.clone();
    let preparing = std::time::Instant::now();
    let prepared = tauri::async_runtime::spawn_blocking(move || {
        let mut snapshot = decode()?;
        pet_preferences::apply(&file, &mut snapshot)?;
        storage::defer_managed_plugin_assets(&file, &mut snapshot);
        let prepared = host_snapshot::prepare_save(&file, &mut snapshot)?;
        Ok::<_, String>((snapshot, prepared))
    }).await.map_err(|e| e.to_string())?;
    if prepared.is_err() || preparing.elapsed() >= std::time::Duration::from_secs(1) {
        app.state::<diagnostics::Diagnostics>().outcome("snapshot_save_prepare", preparing, prepared.is_ok());
    }
    let (snapshot, prepared) = prepared?;
    let waiting = std::time::Instant::now();
    let lock = hub.save_lock.clone().lock_owned().await;
    let file = hub.file.clone();
    let host = hub.host.clone();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = lock;
        let log = app.state::<diagnostics::Diagnostics>();
        if waiting.elapsed() >= std::time::Duration::from_secs(1) {
            log.phase("snapshot_save_wait", waiting);
        }
        let started = std::time::Instant::now();
        let generation = prepared.generation().map(str::to_owned);
        let saved = host_snapshot::commit_save(&file, &host, &snapshot, prepared);
        if saved.is_err() || started.elapsed() >= std::time::Duration::from_secs(1) {
            log.outcome("snapshot_save_persist", started, saved.is_ok());
        }
        let projection = saved?;
        let snapshot = projection.as_ref().unwrap_or(&snapshot);
        let projections = host_team::role_policy::publish(&host, snapshot)
            .and_then(|_| host.execution_reconcile_completed(snapshot));
        let post_commit_error = match projections {
            Ok(events) => {
                if !events.is_empty() { host_execution::publish(&app, events); }
                None
            }
            Err(error) => {
                log.outcome("snapshot_save_projection", started, false);
                Some(error)
            }
        };
        Ok(SaveReceipt { generation, post_commit_error })
    }).await.map_err(|e|e.to_string())?
}
#[tauri::command]
async fn detect_agents(state: State<'_, Hub>, agents: Vec<Agent>) -> Result<Vec<Value>, String> {
    let root = state
        .file
        .parent()
        .ok_or("应用目录不存在")?
        .join("agent-state");
    let base = cli_install::managed_path(state.file.parent().ok_or("应用目录不存在")?, &state.path);
    let search = refreshed_agent_path(&base).await;
    let mut jobs = tokio::task::JoinSet::new();
    for a in agents {
        // Explicit re-detection also refreshes credentials stored by the CLI
        // outside a watched file (for example its own OS credential service).
        provider_connections::invalidate_account(&a);
        let path = search.clone();
        let root = root.clone();
        jobs.spawn(async move {
            if a.protocol == "a2a" {
                return a2a::detection(root.parent().expect("Agent state root"), &a).await;
            }
            let Some(command) = resolve_command(&a.command, &path) else {
                #[cfg(any(windows, target_os = "macos"))]
                if zcode_desktop::default_agent(&a) {
                    return zcode_desktop::detect().await;
                }
                #[cfg(windows)]
                if opencode_desktop::default_agent(&a) {
                    return opencode_desktop::detect(&path).await;
                }
                #[cfg(windows)]
                if qwen_desktop::default_agent(&a) {
                    return qwen_desktop::detect(&path).await;
                }
                return json!({"id":a.id,"installed":false});
            };
            let prepared = match agent_storage::prepare_agent(&root,&a) {
                Ok(value)=>value,
                Err(error)=>return json!({"id":a.id,"installed":true,"path":command,"readiness":"unavailable","detail":error}),
            };
            // Pi's ACP adapter intentionally has no --version command. Only
            // initialize the protocol; never create a session or infer login.
            if a.id == "pi" {
                return match cli_install::probe::verify(&command, &path, &cli_catalog::Probe::Acp, &a.env, None).await {
                    Ok(version) => json!({"id":a.id,"installed":true,"path":command,"version":version,"readiness":"unknown","detail":"已验证 ACP 入口；模型凭据由 Pi 管理，首次任务会检查可用状态。"}),
                    Err(error) => json!({"id":a.id,"installed":true,"path":command,"readiness":"unknown","detail":format!("已找到 Pi，但 ACP 初始化检查失败：{error}")}),
                };
            }
            let mut version_command = Command::new(&command);
            version_command.arg("--version").env("PATH", &path).envs(&a.env);
            agent_storage::configure(&mut version_command, &prepared, &a);
            if cursor_models::is_cursor(&a) {
                version_command.env("NO_OPEN_BROWSER", "1");
            }
            let version = cli_process::output(&mut version_command, std::time::Duration::from_secs(7)).await;
            let output = match version {
                Ok(output) if output.status.success() => output,
                Ok(output) => {
                    let text=format!("{} {}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr)).to_lowercase();
                    let unsupported=["unknown option","unexpected argument","unrecognized option","unknown command"].iter().any(|part|text.contains(part));
                    return json!({"id":a.id,"installed":true,"path":command,"readiness":if unsupported {"unknown"} else {"unavailable"},"detail":if unsupported {"已找到 CLI，但此版本不支持版本查询；请检查 CLI 版本及协议启动参数。".to_string()} else {format!("CLI 无法正常启动，请在终端运行 {} --version 检查运行环境。",a.command)}});
                },
                Err(error) => return json!({"id":a.id,"installed":true,"path":command,"readiness":"unknown","detail":format!("已找到 CLI，但版本检查未完成：{error}。请检查运行环境或重新检测。")}),
            };
            let ver: String = String::from_utf8_lossy(&output.stdout).trim().chars().take(160).collect();
            let auth = provider_accounts::Auth::for_agent(&a);
            let (readiness, detail) = if let Some(args) = auth.and_then(|auth| auth.status) {
                provider_accounts::read_status(args, &a, &command, &path, &prepared, None).await
            } else if a.id == "deveco" {
                ("unknown".to_string(), "在「使用设置」中登录华为账号，以使用 DevEco Code 内置模型。".to_string())
            } else { ("unknown".into(), "当前 CLI 暂不支持在 Lumo 中检查登录状态。".into()) };
            json!({"id":a.id,"installed":true,"path":command,"version":ver,"readiness":readiness,"detail":detail})
        });
    }
    let mut result = vec![];
    while let Some(Ok(v)) = jobs.join_next().await {
        result.push(v);
    }
    Ok(result)
}
fn auth_readiness(success: bool, stdout: &str, stderr: &str) -> (String, String) {
    let lower = format!("{stdout} {stderr}").to_lowercase();
    let json_logged_out = serde_json::from_str::<Value>(stdout.trim())
        .ok()
        .and_then(|v| v.get("loggedIn").and_then(Value::as_bool))
        == Some(false);
    if json_logged_out
        || [
            "not logged in",
            "not authenticated",
            "not signed in",
            "login required",
            "authentication required",
            "no active account",
            "logged out",
            "please log in",
            "please login",
        ]
        .iter()
        .any(|text| lower.contains(text))
    {
        return ("login_required".into(), "尚未登录。".into());
    }
    if lower.contains("unknown command")
        || lower.contains("unrecognized subcommand")
        || lower.contains("unknown option")
    {
        return (
            "unknown".into(),
            "当前 CLI 版本不支持登录状态查询。".into(),
        );
    }
    if success && !lower.trim().is_empty() {
        ("ready".into(), "登录状态检查通过。".into())
    } else {
        ("unknown".into(), "暂时无法确认登录状态。".into())
    }
}
fn resolve_command(command: &str, path: &str) -> Option<String> {
    // Do not count a GUI executable as a CLI in detection or installation inventory.
    #[cfg(any(windows, target_os = "macos"))]
    if command == "zcode" {
        return zcode_desktop::standalone(path);
    }
    let p = std::path::Path::new(command);
    if p.is_absolute() {
        return executable_candidate(p);
    }
    if command.contains(std::path::MAIN_SEPARATOR) {
        return None;
    }
    #[cfg(windows)]
    let accept = |file: &std::path::Path| command != "opencode" || !opencode_desktop::is_gui(file);
    #[cfg(not(windows))]
    let accept = |_: &std::path::Path| true;
    for dir in std::env::split_paths(path) {
        if let Some(found) = executable_candidate_matching(&dir.join(command), accept) {
            return Some(found);
        }
    }
    if command == "cursor-agent" {
        if let Some(found) = resolve_command("agent", path) {
            return Some(found);
        }
    }
    // Other applications' private executables are not installed CLIs. On
    // macOS their security-policy checks can stall before any stdio response,
    // even though the file exists. Keep detection and launch on the same PATH
    // contract; an explicitly configured absolute path is still respected.
    None
}
fn executable_candidate(candidate: &std::path::Path) -> Option<String> {
    executable_candidate_matching(candidate, |_| true)
}
fn executable_candidate_matching(
    candidate: &std::path::Path,
    accept: impl Fn(&std::path::Path) -> bool,
) -> Option<String> {
    #[cfg(windows)]
    if candidate.extension().is_none() {
        // npm installs both a Unix shell file and a Windows .cmd shim. Never
        // select the extensionless shell file before its runnable Windows peer.
        for extension in std::env::var("PATHEXT")
            .unwrap_or(".EXE;.CMD;.BAT;.COM".into())
            .split(';')
            .filter(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    ".exe" | ".cmd" | ".bat" | ".com"
                )
            })
        {
            let mut name = candidate.as_os_str().to_os_string();
            name.push(extension);
            let expanded = PathBuf::from(name);
            // A rejected GUI can have a CLI shim later in PATHEXT in this same directory.
            if expanded.is_file() && accept(&expanded) {
                return Some(expanded.to_string_lossy().into());
            }
        }
        // An explicitly extensionless native PE executable is still valid.
        // Reading two bytes avoids loading large Agent binaries just to detect.
        use std::io::Read;
        let mut magic = [0u8; 2];
        let native = std::fs::File::open(candidate)
            .and_then(|mut file| file.read_exact(&mut magic))
            .is_ok()
            && magic == *b"MZ";
        return (native && accept(candidate)).then(|| candidate.to_string_lossy().into());
    }
    (candidate.is_file() && accept(candidate)).then(|| candidate.to_string_lossy().into())
}

#[cfg(all(test, windows))]
mod windows_command_resolution_tests {
    use super::*;
    #[tokio::test]
    async fn windows_agent_path_query_preserves_unicode_when_redirected() {
        // Use a process-only fixture so the test never writes the user's PATH.
        let root = std::env::temp_dir().join(format!("lumo-路径 é {}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let cli = root.join("unicode-agent.exe");
        std::fs::write(&cli, b"fixture").unwrap();
        let mut command = Command::new("powershell.exe");
        let query = format!(
            "[Console]::OutputEncoding=[Text.Encoding]::ASCII; {WINDOWS_PATH_QUERY}; $env:LUMO_TEST_BIN"
        );
        command.args(["-NoProfile", "-NonInteractive", "-Command", &query])
            .env("LUMO_TEST_BIN", &root);
        let output = cli_process::output(&mut command, std::time::Duration::from_secs(10))
            .await.unwrap();
        let found = std::str::from_utf8(&output.stdout).ok()
            .and_then(|text| text.lines().last())
            .and_then(|line| resolve_command("unicode-agent", line))
            .and_then(|file| std::fs::canonicalize(file).ok());
        let expected = std::fs::canonicalize(&cli).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        assert!(output.status.success());
        assert_eq!(found, Some(expected));
    }

    #[tokio::test]
    async fn npm_style_windows_shims_precede_unix_siblings_and_execute_from_space_paths() {
        let root =
            std::env::temp_dir().join(format!("lumo command & shim {}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("fixture"), b"#!/bin/sh\nexit 99\n").unwrap();
        std::fs::write(root.join("fixture.cmd"), b"@echo windows-resolver-ok\r\n").unwrap();
        let path = std::env::join_paths([&root])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let found = resolve_command("fixture", &path).unwrap();
        assert!(found.to_ascii_lowercase().ends_with("fixture.cmd"));
        assert_eq!(
            resolve_command(root.join("fixture").to_str().unwrap(), &path),
            Some(found.clone())
        );
        let mut command = Command::new(found);
        command.arg("--version");
        let output = cli_process::output(&mut command, std::time::Duration::from_secs(8))
            .await
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap().trim(),
            "windows-resolver-ok"
        );
        std::fs::remove_file(root.join("fixture.cmd")).unwrap();
        assert!(resolve_command("fixture", &path).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}
#[tauri::command]
async fn discover_agent_models(
    state: State<'_, Hub>,
    mut agent: Agent,
    cwd: Option<String>,
    reasoning_model: Option<String>,
) -> Result<Vec<Value>, String> {
    if reasoning_model.as_ref().is_some_and(|model| {
        model.is_empty() || model.len() > 200 || model.chars().any(char::is_control)
    }) {
        return Err("模型标识无效".into());
    }
    let usage = state.installations.use_cli(&agent.id)?;
    let path = cli_install::managed_path(state.file.parent().ok_or("应用目录不存在")?, &state.path);
    let search = prepare_agent_launch(&mut agent, &path).await?;
    let fallback_cwd = state
        .file
        .parent()
        .ok_or("应用目录不存在")?
        .join("model-discovery");
    std::fs::create_dir_all(&fallback_cwd).map_err(|e| e.to_string())?;
    let cwd = cwd.map(std::path::PathBuf::from).unwrap_or(fallback_cwd);
    let state_root = state
        .file
        .parent()
        .unwrap()
        .join("agent-state")
        .to_string_lossy()
        .into_owned();
    usage
        .run(async move {
            engine::discover_models(
                agent,
                cwd.to_string_lossy().into(),
                search,
                Some(state_root),
                reasoning_model,
            )
            .await
        })
        .await
}
#[tauri::command]
async fn agent_quota(app: AppHandle, state: State<'_, Hub>, agent: Agent) -> Result<Value, String> {
    agent_storage::validate_instance(&agent)?;
    let _reading = {
        let _lifecycle = state.lifecycle.lock().await;
        if agent.instance_id.is_some()
            && provider_accounts::login_in_progress(&state.terminals, &agent)?
        {
            return Err("此账号正在登录，请在登录完成后刷新额度。".into());
        }
        state.quota_reads.begin(agent.instance_id.as_deref())?
    };
    agent_products::read_quota(&state, agent, language::current_locale(&app)).await
}
#[tauri::command]
fn provider_account_options(state: State<'_, Hub>, agent: Agent) -> Result<Option<Value>, String> {
    agent_storage::validate_instance(&agent)?;
    let Some(auth) = provider_accounts::Auth::for_agent(&agent) else {
        return Ok(None);
    };
    let mut options = auth.options();
    options["login"] = json!(provider_accounts::latest_login(&state.terminals, &agent)?);
    Ok(Some(options))
}

#[tauri::command]
async fn provider_account_status(state: State<'_, Hub>, agent: Agent) -> Result<Value, String> {
    agent_storage::validate_instance(&agent)?;
    let args = provider_accounts::Auth::for_agent(&agent)
        .and_then(|auth| auth.status)
        .ok_or("当前 CLI 暂不支持在 Lumo 中检查登录状态。")?;
    let usage = state.installations.use_cli(&agent.id)?;
    let root = state.file.parent().ok_or("应用目录不存在")?;
    let path = cli_install::managed_path(root, &state.path);
    let Ok((command, search)) = agent_launch_path(&agent.command, &path).await else {
        return Ok(json!({"id":agent.id,"installed":false}));
    };
    let root = root.join("agent-state");
    usage.run(async move {
        let prepared = agent_storage::prepare_agent(&root, &agent)?;
        let cwd = provider_accounts::account_directory(&root, &agent, &prepared)?;
        provider_connections::invalidate_account(&agent);
        let (readiness, detail) = provider_accounts::read_status(
            args, &agent, &command, &search, &prepared, Some(&cwd),
        ).await;
        Ok(json!({"id":agent.id,"path":command,"installed":true,"readiness":readiness,"detail":detail}))
    }).await
}
#[tauri::command]
async fn provider_account_login(
    app: AppHandle,
    state: State<'_, Hub>,
    agent: Agent,
    sign_out: Option<bool>,
    restart: Option<bool>,
) -> Result<Value, String> {
    agent_storage::validate_instance(&agent)?;
    let usage = state.installations.use_cli(&agent.id)?;
    let root = state.file.parent().ok_or("应用目录不存在")?;
    let path = cli_install::managed_path(root, &state.path);
    let (command, search) = agent_entry(&agent, &path).await?;
    // The Pi adapter has no interactive mode. Use its companion from the
    // same installation first, including managed Node launchers.
    let command = if agent.id == "pi" {
        let sibling = std::path::Path::new(&command).with_file_name("pi");
        executable_candidate(&sibling)
            .or_else(|| resolve_command("pi", &search))
            .ok_or("未找到 Pi 的交互式程序，请在安装管理中重新安装 Pi。")?
    } else {
        command
    };
    let id = uuid::Uuid::new_v4().to_string();
    let session = provider_accounts::login_session(&agent);
    let _lifecycle = state.lifecycle.lock().await;
    state.installations.assert_cli_available(&agent.id)?;
    let _login = state.quota_reads.begin(agent.instance_id.as_deref())?;
    if state
        .runs
        .lock()
        .await
        .values()
        .any(|run| {
            run.request.agent.id == agent.id
                && run.request.agent.instance_id == agent.instance_id
                && (agent.instance_id.is_some() || run.request.profile.is_none())
                && !*run.done.borrow()
        })
    {
        return Err("该账号仍有任务执行中，请先停止任务再重新登录。".into());
    }
    let signing_out = sign_out.unwrap_or(false);
    let restarting = restart.unwrap_or(false) && !signing_out;
    if !restarting && provider_accounts::login_in_progress(&state.terminals, &agent)? {
        return Err("此账号的认证仍在运行，请先完成或取消认证。".into());
    }
    let (cwd, launch) = provider_accounts::login_plan(&root.join("agent-state"), &agent, command, signing_out)?;
    let options = terminal::Options {
        session_id: session.clone(),
        title: Some(format!("{} {}", agent.name, if signing_out { "退出登录" } else { "账号登录" })),
        command: None,
        run_id: None,
        launch: Some(launch),
        cli_use: Some(usage),
    };
    provider_connections::invalidate_account(&agent);
    if app
        .state::<client_updates::Updates>()
        .installing
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return Err("正在安装应用更新，请重启后登录账号".into());
    }
    let terminals = state.terminals.clone();
    let next = id.clone();
    let directory = cwd.clone();
    tauri::async_runtime::spawn_blocking(move || {
        provider_accounts::close_previous_login(&app, &terminals, &options.session_id)?;
        terminal::open(app, directory, next, terminals, search, options)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(json!({"id":id,"cwd":cwd,"sessionId":session}))
}
#[tauri::command]
async fn run_agent(
    app: AppHandle,
    state: State<'_, Hub>,
    mut request: RunRequest,
    watch_git: Option<bool>,
) -> Result<(), String> {
    let automation = app.state::<Arc<task_inbox::automation::Runtime>>();
    let _admission = automation.gate.lock().await;
    let next = app.clone();
    let session = request.session_id.clone();
    let (request, events) = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let hub = next.state::<Hub>();
        let _lock = hub.save_lock.blocking_lock();
        let events = task_inbox::relocation::reconcile(&hub.host, &hub.file, &session)?;
        let resumed = request.resume_id.is_some();
        task_inbox::automation::guard_request(&hub.host, &mut request)?;
        task_inbox::concierge::runtime::guard(&hub.host.connection()?, &request)?;
        if std::iter::once(&request.cwd)
            .chain(&request.additional_directories)
            .any(|path| !std::path::Path::new(path).is_dir())
        {
            return Err("执行目录不可用，请核对项目后重试".into());
        }
        if resumed && request.resume_id.is_none() {
            host_preparation::preserve_relocated_context(&hub.file, &hub.host, &mut request)?;
        }
        Ok((request, events))
    })
    .await
    .map_err(|e| e.to_string())??;
    host_execution::publish(&app, events);
    let store = state.host.clone();
    let id = request.run_id.clone();
    let session = request.session_id.clone();
    let payload = serde_json::to_value(&request).map_err(|e| e.to_string())?;
    let claimed = tauri::async_runtime::spawn_blocking(move || {
        store.claim(&id, &session, "agent.run", &payload)
    })
    .await
    .map_err(|e| e.to_string())??;
    if matches!(claimed, host_store::Claim::Existing(_)) {
        return Ok(());
    }
    let session = request.session_id.clone();
    let _ = app.emit("task-inbox-session-changed", &session);
    drop(_admission);
    let id = request.run_id.clone();
    let store = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || store.transition(&id, "running", &Value::Null))
        .await
        .map_err(|e| e.to_string())??;
    let id = request.run_id.clone();
    let result = launch_agent(app.clone(), &state, request, watch_git.unwrap_or(false)).await;
    if result.is_err() {
        let store = state.host.clone();
        // Receipts intentionally omit raw startup errors, which can include
        // environment values supplied by third-party CLIs.
        let recorded = tauri::async_runtime::spawn_blocking(move || {
            store.transition(
                &id,
                "failed",
                &json!({"reason":"启动失败，请查看当前任务的错误提示。"}),
            )
        })
        .await;
        if matches!(recorded, Ok(Ok(_))) {
            let _ = app.emit("task-inbox-session-changed", &session);
            task_inbox::scheduling_changed(&app);
        }
    }
    result
}

async fn launch_agent(
    app: AppHandle,
    state: &Hub,
    mut request: RunRequest,
    watch_git: bool,
) -> Result<(), String> {
    if state.runs.lock().await.contains_key(&request.run_id) {
        return Err("任务 ID 已存在".into());
    }
    engine::validate_request(&request)?;
    let use_task_timeline = request.action.is_none()
        && !(request.agent.protocol == "claude" && request.prompt.trim_start().starts_with('/'));
    let mut skipped_mcp = Vec::new();
    request.mcp_servers.retain(|server| {
        let reserved = matches!(
            server["name"].as_str(),
            Some("lumo_tools" | "lumo_browser" | "lumo_plugins" | "lumo_memory" | "lumo_knowledge")
        );
        if reserved {
            skipped_mcp.push(mcp::unavailable(server, "此名称由 Lumo 内置工具使用"));
        }
        !reserved
    });
    let activity_store = state.host.clone();
    let activity_request = request.clone();
    let (activity, native_context) = tauri::async_runtime::spawn_blocking(move || {
        let activity = checkpoints::activity::run(
            &activity_store,
            &activity_request.cwd,
            &activity_request.run_id,
            &activity_request.session_id,
        )?;
        let native = checkpoints::activity::native::admit(
            activity.as_ref(),
            &activity_store,
            &activity_request,
        )?;
        Ok::<_, String>((activity, native))
    })
    .await
    .map_err(|e| e.to_string())??;
    let checkpoint_store = state.host.clone();
    let checkpoint_cwd = request.cwd.clone();
    let checkpoint_run = request.run_id.clone();
    let checkpoint_session = request.session_id.clone();
    // Prepare a bounded capture alongside CLI/config preparation; the CLI
    // receives no task until its before-state has settled.
    let checkpoint = tauri::async_runtime::spawn_blocking(move || {
        checkpoints::capture(
            &checkpoint_store,
            &checkpoint_cwd,
            &checkpoint_run,
            &checkpoint_session,
            "before",
        )
    });
    let root = state.file.parent().ok_or("应用目录不存在")?;
    let a2a = request.agent.protocol == "a2a";
    let direct_model = request.agent.protocol == engine::skydive_direct::ID;
    request.state_root = Some(
        state
            .file
            .parent()
            .ok_or("应用目录不存在")?
            .join("agent-state")
            .to_string_lossy()
            .into(),
    );
    // Preserve the real launch identity before adding per-run OAuth/plugin
    // endpoints. Historical recovery must not replay expired credentials.
    if native_context
        .as_ref()
        .is_some_and(|fence| fence.requires_file_refresh())
    {
        request.instructions.push_str("\n当前工作区曾经过检查点恢复，本次使用新的原生上下文。历史对话中关于文件内容、执行结果及变更的假设可能已失效；请先检查当前实际文件与 Git 状态，再继续任务，不要将历史描述当作当前文件事实。\n");
    }
    // Admission and recall must see the same durable turn. Only the snapshot
    // read (including recovery) needs the save lock. Memory stays best effort.
    let mut skydive_tools = false;
    let mut local_command = None;
    let model_snapshot = if !a2a {
        let file = state.file.clone();
        let host = state.host.clone();
        let waiting = std::time::Instant::now();
        let save = state.save_lock.clone().lock_owned().await;
        let loading = std::time::Instant::now();
        let (admitted, snapshot, skydive, intent) = tauri::async_runtime::spawn_blocking(move || {
            let snapshot = host_snapshot::load_compact(&file, &host)?;
            drop(save);
            task_inbox::concierge::runtime::prepare(&host, &snapshot, &mut request)?;
            let session = snapshot["sessions"].as_array().into_iter().flatten()
                .find(|session| session["id"] == request.session_id && session["skydive"] == true);
            let skydive = cfg!(target_os = "macos") && session.is_some();
            if skydive {
                computer_tools::skydive::require_voice(&file)?;
            }
            let intent = session.filter(|_| skydive).and_then(|session| {
                engine::skydive_apps::queued_intent(&host, &request, session).ok().flatten()
            });
            Ok::<_, String>((request, snapshot, skydive, intent))
        }).await.map_err(|e| e.to_string())??;
        request = admitted;
        skydive_tools = skydive;
        if skydive {
            let log = app.state::<diagnostics::Diagnostics>();
            log.duration("skydive_launch_wait_for_save", loading.duration_since(waiting), true);
            log.phase("skydive_launch_snapshot", loading);
        }
        if direct_model {
            engine::skydive_direct::authorize(&request, &snapshot, skydive)?;
        }
        if let Some(intent) = intent {
            local_command = engine::skydive_apps::resolve(&app, intent).await;
        }
        (!direct_model && local_command.is_none()).then_some(snapshot)
    } else {
        None
    };
    let native_command = local_command.is_some();
    let (search, key) = if native_command {
        (String::new(), None)
    } else {
        let path = cli_install::managed_path(root, &state.path);
        if a2a {
            (path, a2a::stored_credentials(root, &request.agent)?)
        } else {
            let search = if direct_model { String::new() } else {
                prepare_agent_launch(&mut request.agent, &path).await?
            };
            let key = request.profile.as_ref().map(|p| storage::get_key(root, &p.id))
                .transpose().map_err(|_| "无法读取模型密钥，请在模型设置中重新保存 API Key")?;
            (search, key)
        }
    };
    let continuation_store = state.host.clone();
    let continuation_request = request.clone();
    let continuation_key = key.clone();
    tauri::async_runtime::spawn_blocking(move || {
        checkpoints::restore::continuation::validate_launch(
            &continuation_store,
            &continuation_request,
            continuation_key.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(snapshot) = model_snapshot {
        let started = std::time::Instant::now();
        let file = state.file.clone();
        let host = state.host.clone();
        let memory_request = request.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            let mut next = memory_request;
            let lumo_context = snapshot["sessions"].as_array().into_iter().flatten()
                .any(|s|s["id"]==next.session_id && task_inbox::concierge::is_lumo_turn(s))
                .then(||task_inbox::concierge::task_page(&host,&next.session_id,0,20)).transpose()?.filter(|v|v["total"].as_u64().unwrap_or(0)>0);
            host_queue_runtime::refresh_title_request(&mut next, &snapshot);
            let memory = memory::prepare_with_host(file.parent().ok_or("应用目录不存在")?, &host, &mut next, snapshot);
            Ok::<_, String>((next.request_title, memory.map(|()| next), lumo_context))
        })
        .await;
        app.state::<diagnostics::Diagnostics>().outcome("memory_prepare", started, matches!(&result, Ok(Ok((_, Ok(_), _)))));
        if let Ok(Ok((title, prepared, lumo_context))) = result {
            request = prepared.unwrap_or(request);
            request.request_title = title;
            if let Some(tasks) = lumo_context {
                request.prompt.push_str(&format!("\n\n[Lumo 已派发任务，宿主状态参考] {tasks}\n使用 concierge 模块 lumo_task 读取具体结果或翻页；已有任务不要重复派发。"));
            }
        }
    }
    if a2a {
        request.mcp_servers.clear();
        request.knowledge_paths.clear();
    }
    let mut checkpoint_request = request.clone();
    if !native_command && !direct_model && !request.knowledge_paths.is_empty() {
        if request
            .mcp_servers
            .iter()
            .any(|s| s["name"] == "lumo_knowledge")
        {
            return Err("lumo_knowledge 为内置知识库服务名称，请重命名同名 MCP".into());
        }
        let root = state.file.parent().ok_or("应用目录不存在")?;
        let library = resource_root(&state.file)?;
        let ids =
            knowledge::prepare(root, &library, &request.cwd, &request.knowledge_paths).await?;
        request.mcp_servers.push(json!({"name":"lumo_knowledge","command":std::env::current_exe().map_err(|e|e.to_string())?,"args":["--knowledge-mcp",knowledge::database(root),serde_json::to_string(&ids).map_err(|e|e.to_string())?]}));
    }
    if !a2a && !native_command && !direct_model {
        let root = state.file.parent().ok_or("应用目录不存在")?;
        plugin_tools::inject(root, &request.session_id, &mut request.mcp_servers)?;
        skipped_mcp.extend(oauth::inject(root, &mut request.mcp_servers).await);
    }
    checkpoint_request.state_root = request.state_root.clone();
    // These reads can take time in a large worktree. Complete them before
    // entering the shared install/restore/launch lock.
    let (_, git_capture, git_watch) = tokio::join!(
        checkpoint,
        plugin_git::history::start(&state.file, &request),
        async {
            if watch_git {
                git_change_watch::Watch::new(request.cwd.clone()).await
            } else {
                None
            }
        },
    );
    let _lifecycle = state.lifecycle.lock().await;
    if !native_command && !direct_model {
        state.installations.assert_cli_available(&request.agent.id)?;
    }
    let restore_store = state.host.clone();
    let restore_cwd = request.cwd.clone();
    tauri::async_runtime::spawn_blocking(move || {
        checkpoints::restore::assert_unblocked(&restore_store, &restore_cwd)
    })
    .await
    .map_err(|e| e.to_string())??;
    if !native_command && !direct_model && request.agent.instance_id.is_some()
        && provider_accounts::login_in_progress(&state.terminals, &request.agent)?
    {
        return Err("独立账号正在登录，请先完成或取消认证。".into());
    }
    if app
        .state::<client_updates::Updates>()
        .installing
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return Err("正在安装应用更新，请重启后继续任务".into());
    }
    if !a2a && !direct_model {
        request.instructions.push_str(crate::tool_catalog::INSTRUCTIONS);
        if skydive_tools {
            request.instructions.push_str("\nSkydive 的普通问答和算式直接回答，输入疑似缺少运算符时先确认。桌面指令直接使用 lumo_tools 中的电脑操作工具。已知 bundleId 时直接用 computer_snapshot 读取运行中的应用，需要打开并操作界面时用 computer_open 的 snapshot:true 一次完成打开和读取。查找未知应用用 computer_apps，明确要求切到前台时用 computer_activate。已知多步操作用 computer_batch，需核对结果时附带 snapshotBundleId。结果不确定时先读取界面。只有需要其他工具时才搜索和加载。完成后简短回复。");
        }
    }
    checkpoint_request.instructions = request.instructions.clone();
    let seed_store = state.host.clone();
    let seed_request = checkpoint_request.clone();
    let input_guard = tauri::async_runtime::spawn_blocking(move || {
        checkpoints::restore::continuation::input_guard(&seed_store, &seed_request)
    })
    .await
    .map_err(|e| e.to_string())??;
    let context_store = state.host.clone();
    let context_key = key.clone();
    let timeline_prompt = tauri::async_runtime::spawn_blocking(move || {
        let timeline = if use_task_timeline && !native_command && !direct_model {
            task_inbox::timeline::context::prepare(&context_store, &checkpoint_request)?
        } else {
            None
        };
        // Persist the stamp separately so old summaries are never replayed
        // as a part of the original prompt during queue or checkpoint recovery.
        checkpoints::context::record_with_key(
            &context_store,
            &checkpoint_request,
            context_key.as_deref(),
            timeline.as_ref().map(|context| context.stamp.as_str()),
        )?;
        Ok::<_, String>(timeline.and_then(|context| context.prompt))
    })
    .await
    .map_err(|e| e.to_string())??;
    if let Some(timeline) = timeline_prompt {
        if request.resource_installation.is_none() {
            request.resource_installation = Some(resource_policy::installation_request(&request.prompt));
        }
        request.prompt.push_str("\n\n");
        request.prompt.push_str(&timeline);
    }
    host_authority::check_app(app.clone(), request.clone(), false).await?;
    let mode = if native_command {
        if input_guard.is_some() {
            return Err("Skydive 本地指令不能用于待恢复上下文".into());
        }
        engine::LaunchMode::SkydiveLocal
    } else if direct_model {
        engine::LaunchMode::SkydiveDirect
    } else {
        engine::LaunchMode::Turn { skydive_tools }
    };
    let direct_key = if direct_model && !native_command { key.clone() } else { None };
    let p = engine::launch(
        app.clone(),
        request,
        key,
        search,
        state.host.clone(),
        native_context,
        mode,
    )
    .await?;
    if let Some(guard) = input_guard {
        let _ = p.input_guard.set(guard);
    }
    let _ = p
        .dispatch_guard
        .set(std::sync::Arc::new(host_authority::Gate(app.clone())));
    let id = p.request.run_id.clone();
    state.runs.lock().await.insert(id.clone(), p.clone());
    client_updates::runs_changed(&app);
    engine::report_skipped_mcp(&p, skipped_mcp);
    if let Some(mut watch) = git_watch {
        let app = app.clone();
        let cwd = p.request.cwd.clone();
        let mut done = p.done.subscribe();
        tauri::async_runtime::spawn(async move {
            while !*done.borrow() {
                tokio::select! {
                    _ = done.changed() => break,
                    _ = watch.wait_due() => {
                        let Some(changed) = watch.take_due() else { continue };
                        if git_changes_since(cwd.clone(), changed).await.is_ok() && !*done.borrow() {
                            let _ = app.emit_to("main", "git-changes-observed", json!({"cwd":cwd}));
                        }
                    }
                }
            }
        });
    }
    tauri::async_runtime::spawn(async move {
        let mut done = p.done.subscribe();
        let execution = if let Some(command) = local_command {
            engine::skydive_apps::execute(&app, &p, command).await
        } else if let Some(key) = direct_key {
            engine::skydive_direct::execute(&app, &p, &key).await
        } else {
            engine::execute(p.clone()).await
        };
        if let Err(e) = execution {
            p.finish(json!({"status":"error","error":e}));
        }
        if !*done.borrow() {
            let _ = done.changed().await;
        }
        app.state::<Hub>().runs.lock().await.remove(&id);
        client_updates::runs_changed(&app);
        let memory_root = app
            .state::<Hub>()
            .file
            .parent()
            .map(std::path::Path::to_path_buf);
        let memory_host = app.state::<Hub>().host.clone();
        let memory_run = id.clone();
        if let Some(root) = memory_root {
            let started = std::time::Instant::now();
            let completed = tauri::async_runtime::spawn_blocking(move || {
                memory::complete(&root, &memory_host, &memory_run)
            })
            .await;
            app.state::<diagnostics::Diagnostics>().outcome("memory_complete", started, matches!(completed, Ok(Ok(_))));
            let _ = app.emit("memory-changed", ());
        }
        if let Some(capture) = git_capture {
            let hub = app.state::<Hub>();
            let started = std::time::Instant::now();
            let result = capture.finish(&hub.file, &hub.host, &p.request).await;
            app.state::<diagnostics::Diagnostics>().outcome("git_agent_history", started, result.is_ok());
        }
        let checkpoint_store = app.state::<Hub>().host.clone();
        let checkpoint_cwd = p.request.cwd.clone();
        let checkpoint_run = p.request.run_id.clone();
        let checkpoint_session = p.request.session_id.clone();
        // Completion remains a provider milestone. Git finalization is a
        // separate bounded follow-up and does not keep the UI in running state.
        let report_session = checkpoint_session.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            checkpoints::capture(
                &checkpoint_store,
                &checkpoint_cwd,
                &checkpoint_run,
                &checkpoint_session,
                "after",
            )
        })
        .await;
        if let Some(activity) = activity {
            let _ = tauri::async_runtime::spawn_blocking(move || activity.complete()).await;
            task_inbox::automation::wake(&app);
        }
        let _ = app.emit(
            "task-checkpoints-changed",
            json!({"sessionId":report_session,"runId":id}),
        );
    });
    Ok(())
}
#[tauri::command]
async fn host_schedule_seal_unaccepted(
    state: State<'_, Hub>, session_id: String,
) -> Result<Value, String> {
    let store = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || store.seal_unaccepted_session(&session_id))
        .await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn host_command_receipt(
    state: State<'_, Hub>,
    command_id: String,
) -> Result<Option<host_store::Receipt>, String> {
    let store = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || store.get(&command_id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn host_event_replay(
    state: State<'_, Hub>,
    cursor: u64,
    session_id: Option<String>,
    limit: Option<usize>,
) -> Result<host_store::Replay, String> {
    let store = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.replay(cursor, session_id.as_deref(), limit.unwrap_or(200))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn host_event_head(state: State<'_, Hub>) -> Result<u64, String> {
    let store = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || store.head())
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn host_event_snapshot(
    state: State<'_, Hub>,
    local_snapshot: Option<Value>,
) -> Result<host_store::Checkpoint, String> {
    let _lock = state.save_lock.lock().await;
    let file = state.file.clone();
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut checkpoint = host_snapshot::recovery(&file, &host)?;
        pet_preferences::apply(&file, &mut checkpoint.snapshot)?;
        if let Some(mut local) = local_snapshot {
            transcript_payload::expand(file.parent().ok_or("会话目录不存在")?, &mut local)?;
            host_snapshot::valid_workspace(&local)?;
            let backup = file.with_extension(format!("recovery-ui-{}.json", uuid::Uuid::new_v4()));
            storage::save(&backup, &local)?;
        }
        transcript_payload::compact(file.parent().ok_or("会话目录不存在")?, &mut checkpoint.snapshot)?;
        Ok(checkpoint)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn host_event_compact(
    state: State<'_, Hub>,
    keep_events: Option<u64>,
) -> Result<u64, String> {
    let _lock = state.save_lock.lock().await;
    let file = state.file.clone();
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        host_snapshot::compact(&file, &host, keep_events.unwrap_or(20_000).min(1_000_000))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn steer_agent(
    state: State<'_, Hub>,
    run_id: String,
    text: String,
    attachments: Vec<Attachment>,
) -> Result<(), String> {
    let process = state
        .runs
        .lock()
        .await
        .get(&run_id)
        .cloned()
        .ok_or("当前执行已结束")?;
    engine::steer(process, text, attachments).await
}
#[tauri::command]
async fn stop_agent(app: AppHandle, run_id: String) -> Result<(), String> {
    let state = app.state::<Hub>();
    let children = task_inbox::concierge::runtime::stop_parent(&state.host, &run_id)?;
    for child in children {
        if let Some(p) = state.runs.lock().await.get(&child) { let _ = p.cancel.send(true); }
    }
    task_inbox::concierge::runtime::wake(&app);
    if let Some(p) = state.runs.lock().await.get(&run_id) {
        let _ = p.cancel.send(true);
    }
    Ok(())
}
#[tauri::command]
async fn control_agent_goal(
    state: State<'_, Hub>,
    run_id: String,
    action: String,
) -> Result<(), String> {
    let p = state.runs.lock().await.get(&run_id).cloned();
    if let Some(p) = p {
        engine::control_goal(p, action).await?;
    }
    Ok(())
}
#[tauri::command]
async fn set_session_permission(
    app: AppHandle,
    state: State<'_, Hub>,
    session_id: String,
    mode: types::PermissionMode,
) -> Result<(), String> {
    let processes: Vec<_> = state
        .runs
        .lock()
        .await
        .values()
        .filter(|p| p.request.session_id == session_id && !*p.done.borrow())
        .cloned()
        .collect();
    for process in processes {
        process.set_permission(mode).await?;
    }
    let store = state.host.clone();
    let session = session_id.clone();
    // Future host turns use the same persisted permission as the active CLI.
    let records = tauri::async_runtime::spawn_blocking(move || {
        let mut records = store.execution_permission(&session, mode)?;
        records.extend(host_team::permission(&store, &session, mode)?);
        Ok::<_, String>(records)
    })
    .await
    .map_err(|e| e.to_string())??;
    host_execution::publish(&app, records);
    Ok(())
}
#[tauri::command]
async fn respond_approval(
    app: AppHandle,
    state: State<'_, Hub>,
    run_id: String,
    id: String,
    allow: bool,
    answer: Option<String>,
    allow_screen_capture_for_run: Option<bool>,
) -> Result<(), String> {
    if task_inbox::automation::defer_answer(&app, &run_id, &id, allow, answer.clone(), allow_screen_capture_for_run.unwrap_or(false)).await? { return Ok(()); }
    let p = state
        .runs
        .lock()
        .await
        .get(&run_id)
        .cloned()
        .ok_or("任务已结束")?;
    p.approve_with_screen_capture_scope(&id, allow, answer, allow_screen_capture_for_run.unwrap_or(false)).await
}
#[tauri::command]
fn save_model_key(state: State<Hub>, profile_id: String, key: String) -> Result<(), String> {
    storage::set_key(
        state.file.parent().ok_or("应用目录不存在")?,
        &profile_id,
        &key,
    )
}
#[tauri::command]
fn load_model_key(state: State<Hub>, profile_id: String) -> Result<String, String> {
    storage::get_key(state.file.parent().ok_or("应用目录不存在")?, &profile_id)
}
#[tauri::command]
async fn probe_model(state: State<'_, Hub>, profile: Profile) -> Result<Value, String> {
    let key = storage::get_key(state.file.parent().ok_or("应用目录不存在")?, &profile.id)
        .map_err(|_| "没有保存 API Key")?;
    model_gateway::probe(&profile, &key).await
}
fn managed_directory(state: &Hub, group: &str, id: &str) -> Result<String, String> {
    if id.is_empty() || id.len() > 128 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("目录标识无效".into());
    }
    let root = state
        .file
        .parent()
        .ok_or("应用目录不可用")?
        .join(group)
        .join(id);
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    Ok(root.to_string_lossy().into())
}
#[tauri::command]
fn session_directory(state: State<Hub>, id: String) -> Result<String, String> {
    managed_directory(&state, "chats", &id)
}
fn resource_root(file: &std::path::Path) -> Result<String, String> {
    // The resource scanner and managed project homes both return canonical paths.
    let root = file.parent().ok_or("应用目录不可用")?;
    std::fs::canonicalize(root)
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| format!("应用目录不可用：{error}"))
}
#[tauri::command]
fn library_directory(state: State<Hub>) -> Result<String, String> {
    resource_root(&state.file)
}

// Resource operations only need the registered project roots. Missing or
// unreadable indexes still go through the normal host recovery path.
fn resource_workspaces(
    file: &std::path::Path,
    host: &host_store::HostStore,
) -> Result<Value, String> {
    let mut catalog = plugin_authorization::read(file)
        .or_else(|_| host_snapshot::load_compact(file, host))?;
    Ok(catalog.get_mut("workspaces").map(Value::take).unwrap_or_default())
}
#[tauri::command]
async fn remove_resource(state: State<'_, Hub>, cwd: String, path: String) -> Result<String, String> {
    let file = state.file.clone();
    let host = state.host.clone();
    let global = resource_root(&state.file)?;
    tauri::async_runtime::spawn_blocking(move || {
        let workspaces = resource_workspaces(&file, &host)?;
        let allowed = cwd == global || workspaces.as_array().is_some_and(|items| {
            items.iter().any(|w| w["path"].as_str() == Some(cwd.as_str()))
        });
        if !allowed {
            return Err("资源不属于已选择的项目或 Lumo 全局空间".into());
        }
        resource_removal::remove(&cwd, &path)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn preview_agent_import(
    state: State<Hub>,
    agent: Agent,
    directory: Option<String>,
) -> Result<agent_import::Preview, String> {
    let root = resource_root(&state.file)?;
    agent_import::preview(&agent, directory.as_deref(), std::path::Path::new(&root))
}
#[tauri::command]
fn import_agent_resources(
    state: State<Hub>,
    agent: Agent,
    directory: Option<String>,
    ids: Vec<String>,
) -> Result<agent_import::ImportResult, String> {
    let root = resource_root(&state.file)?;
    agent_import::import(
        &agent,
        directory.as_deref(),
        &ids,
        std::path::Path::new(&root),
    )
}
fn resource_destination_root(
    library: &str,
    file: &std::path::Path,
    host: &host_store::HostStore,
    kind: &str,
    cwd: Option<&str>,
) -> Result<String, String> {
    let Some(cwd) = cwd else {
        return Ok(library.into());
    };
    resource_files::destination(library, kind, cwd, &resource_workspaces(file, host)?)
}
#[tauri::command]
async fn create_resource(
    state: State<'_, Hub>,
    kind: String,
    name: String,
    content: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let library = resource_root(&state.file)?;
    let file = state.file.clone();
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = resource_destination_root(&library, &file, &host, &kind, cwd.as_deref())?;
        resource_files::create(&root, &kind, &name, content)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn save_knowledge(
    state: State<'_, Hub>,
    path: Option<String>,
    name: String,
    sources: Vec<knowledge::Source>,
    cwd: Option<String>,
) -> Result<Resource, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?;
    let library = resource_root(&state.file)?;
    let destination = if path.is_none() {
        let library = library.clone();
        let file = state.file.clone();
        let host = state.host.clone();
        let cwd = cwd.clone();
        Some(
            tauri::async_runtime::spawn_blocking(move || {
                resource_destination_root(&library, &file, &host, "knowledge", cwd.as_deref())
            })
            .await
            .map_err(|e| e.to_string())??,
        )
    } else {
        cwd
    };
    knowledge::save(
        root,
        &library,
        path.as_deref(),
        &name,
        sources,
        destination.as_deref(),
    )
    .await
}
#[tauri::command]
async fn search_knowledge(
    state: State<'_, Hub>,
    paths: Vec<String>,
    query: String,
    cwd: Option<String>,
) -> Result<knowledge::SearchResult, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?;
    let library = resource_root(&state.file)?;
    let ids =
        knowledge::prepare(root, &library, cwd.as_deref().unwrap_or(&library), &paths).await?;
    let path = knowledge::database(root);
    tokio::task::spawn_blocking(move || knowledge::search_detailed(&path, &ids, &query, 6))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn knowledge_embedding_status(state: State<'_, Hub>) -> Result<Value, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let mut status = serde_json::to_value(embeddings::status(&root)).map_err(|e| e.to_string())?;
        if let Ok(db) = rusqlite::Connection::open_with_flags(
            knowledge::database(&root),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ) {
            status["chunks"] = json!(db
                .query_row("SELECT COUNT(*) FROM knowledge_chunks", [], |r| r.get::<_, i64>(0))
                .unwrap_or(0));
            status["indexed"] = json!(db
                .query_row(
                    "SELECT COUNT(*) FROM knowledge_vectors WHERE model=?1",
                    [embeddings::VERSION],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap_or(0));
        }
        Ok(status)
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn prepare_knowledge_embeddings(
    state: State<'_, Hub>,
    paths: Vec<String>,
) -> Result<Value, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?.to_path_buf();
    embeddings::download(&root).await?;
    let library = resource_root(&state.file)?;
    let file = state.file.clone();
    let host = state.host.clone();
    let save = state.save_lock.clone().lock_owned().await;
    let workspaces = tauri::async_runtime::spawn_blocking(move || {
        let _save = save;
        resource_workspaces(&file, &host)
    })
    .await
    .map_err(|e| e.to_string())??;
    for path in paths.iter().take(100) {
        let cwd = if path.starts_with(&(library.clone() + "/")) {
            library.clone()
        } else {
            workspaces
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|w| w["path"].as_str())
                .filter(|p| path.starts_with(&format!("{p}/")))
                .max_by_key(|p| p.len())
                .ok_or("知识库项目未注册")?
                .to_string()
        };
        knowledge::prepare(&root, &library, &cwd, &[path.clone()]).await?;
    }
    let target = root.clone();
    let result = tokio::task::spawn_blocking(move || knowledge::backfill_embeddings(&target, None))
        .await
        .map_err(|e| e.to_string())?;
    if let Err(error) = result {
        embeddings::failed(&root, &error);
        return Err(error);
    }
    knowledge_embedding_status(state).await
}
#[tauri::command]
async fn pick_skill_sources(app: AppHandle) -> Result<Vec<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    #[cfg(target_os = "macos")]
    app.run_on_main_thread(move || {
        let _ = tx.send(macos::pick_skills());
    })
    .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    {
        use tauri_plugin_dialog::DialogExt;
        app.dialog()
            .file()
            .set_title("导入 Skill")
            .add_filter("Skill 文件或包", &["md", "zip", "skill"])
            .pick_files(move |files| {
                let paths = files
                    .unwrap_or_default()
                    .into_iter()
                    .map(|f| {
                        f.into_path()
                            .map(|p| p.to_string_lossy().into_owned())
                            .map_err(|e| e.to_string())
                    })
                    .collect::<Result<Vec<_>, _>>();
                let _ = tx.send(paths.and_then(|p| {
                    if p.len() > 30 {
                        Err("一次最多导入 30 个 Skill".into())
                    } else {
                        Ok(p)
                    }
                }));
            });
    }
    rx.await.map_err(|_| "文件选择器已关闭".to_string())?
}
#[tauri::command]
async fn import_resource(
    state: State<'_, Hub>,
    kind: String,
    path: String,
    cwd: Option<String>,
) -> Result<Resource, String> {
    let library = resource_root(&state.file)?;
    let file = state.file.clone();
    let host = state.host.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = resource_destination_root(&library, &file, &host, &kind, cwd.as_deref())?;
        resource_files::import(&root, &kind, &path)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn search_workspace_files(cwd: String, query: String) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || file_access::search_files(&cwd, &query)).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn search_project_files(cwd: String, query: String, offset: Option<usize>, limit: Option<usize>) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || project_file_matches(
        &cwd, &query, offset.unwrap_or(0), limit.unwrap_or(40).clamp(1, 100)
    )).await.map_err(|e| e.to_string())?
}
fn project_file_matches(cwd: &str, query: &str, offset: usize, limit: usize) -> Result<Vec<Value>, String> {
    let root = std::fs::canonicalize(&cwd).map_err(|e| e.to_string())?;
    let query = query.to_lowercase();
    #[cfg(windows)]
    let query = query.replace('\\', "/");
    let mut dirs = vec![(root.clone(), 0)];
    let mut files = vec![];
    let mut visited = 0;
    while let Some((dir, depth)) = dirs.pop() {
        if depth > 8 {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                visited += 1;
                if visited > 12000 {
                    break;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.')
                    || ["node_modules", "target", "dist", "build", "vendor"]
                        .contains(&name.as_str())
                {
                    continue;
                }
                let meta = entry.file_type().map_err(|e| e.to_string())?;
                if meta.is_symlink() {
                    continue;
                }
                let path = entry.path();
                let relative = path
                    .strip_prefix(&root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/");
                if (meta.is_dir() || meta.is_file()) && relative.to_lowercase().contains(&query) {
                    let directory = meta.is_dir();
                    files.push(json!({"id":format!("{}:{}",if directory {"directory"}else{"file"},path.to_string_lossy()),"name":if directory{format!("{relative}/")}else{relative},"kind":if directory{"directory"}else{"file"}}));
                }
                if meta.is_dir() {
                    dirs.push((path, depth + 1));
                }
            }
        }
        if visited > 12000 {
            break;
        }
    }
    files.sort_by_cached_key(|v| (
        v["name"].as_str().unwrap_or("").to_lowercase(),
        v["id"].as_str().unwrap_or("").to_owned(),
    ));
    Ok(files.into_iter().skip(offset).take(limit).collect())
}
#[tauri::command]
fn agent_commands(cwd: String, protocol: String) -> Vec<Value> {
    let mut result = vec![];
    let folders = if protocol == "claude" {
        vec![".claude/commands", ".agents/commands"]
    } else {
        vec![".codex/prompts", ".agents/commands"]
    };
    for folder in folders {
        if let Ok(root) = storage::within(&cwd, folder) {
            if let Ok(entries) = std::fs::read_dir(root) {
                for entry in entries.flatten().take(100) {
                    if entry.path().extension().and_then(|x| x.to_str()) != Some("md") {
                        continue;
                    }
                    if let Ok(path) = storage::within(&cwd, &entry.path().to_string_lossy()) {
                        if let Ok(content) = storage::read_text(&path) {
                            let name = entry
                                .path()
                                .file_stem()
                                .unwrap_or_default()
                                .to_string_lossy()
                                .to_string();
                            result.push(json!({"id":format!("command:{name}"),"name":name,"description":"项目自定义命令","prompt":content}));
                        }
                    }
                }
            }
        }
    }
    result
}
#[tauri::command]
async fn mcp_authorization_status(state: State<'_, Hub>, server: Value) -> Result<Value, String> {
    oauth::authorization_status(state.file.parent().ok_or("应用目录不存在")?, &server).await
}
#[tauri::command]
async fn mcp_inspect(state: State<'_, Hub>, server: Value) -> Result<Value, String> {
    let root=state.file.parent().ok_or("应用目录不存在")?;
    if server["command"].is_string() {
        return mcp::inventory(server, cli_install::managed_path(root, &state.path)).await;
    }
    oauth::inspect(root, &server).await
}
#[tauri::command]
async fn mcp_connect(
    app: AppHandle,
    state: State<'_, Hub>,
    server: Value,
) -> Result<Value, String> {
    use tauri_plugin_opener::OpenerExt;
    if server["command"].is_string() {
        return mcp::inventory(server, cli_install::managed_path(state.file.parent().ok_or("应用目录不存在")?, &state.path)).await;
    }
    oauth::connect(
        state.file.parent().ok_or("应用目录不存在")?,
        &server,
        |url| {
            app.opener()
                .open_url(url, None::<String>)
                .map_err(|e| e.to_string())
        },
    )
    .await
}
#[tauri::command]
fn scan_resources(cwd: String) -> Vec<Resource> {
    storage::scan(&cwd)
}
#[tauri::command]
async fn browse_remote_projects(path: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || remote_projects::browse(&path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
fn select_remote_project(path: String) -> Result<Value, String> {
    remote_projects::select(&path)
}
#[tauri::command]
fn workspace_target(path: String) -> Result<Value, String> {
    remote_projects::target(std::path::Path::new(&path))
}
#[tauri::command]
async fn desktop_device_info(state: State<'_, Hub>) -> Result<Value, String> {
    let file = state
        .file
        .parent()
        .ok_or("应用目录不存在")?
        .join("device-id");
    let id = match std::fs::read_to_string(&file) {
        Ok(id) if uuid::Uuid::parse_str(id.trim()).is_ok() => id.trim().to_string(),
        _ => {
            let id = uuid::Uuid::new_v4().to_string();
            std::fs::write(&file, &id).map_err(|e| e.to_string())?;
            id
        }
    };
    let mut name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    #[cfg(target_os = "macos")]
    if let Ok(Ok(output)) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        tokio::process::Command::new("/usr/sbin/scutil")
            .args(["--get", "ComputerName"])
            .output(),
    )
    .await
    {
        if output.status.success() {
            name = String::from_utf8_lossy(&output.stdout).trim().to_string();
        }
    }
    if name.trim().is_empty() {
        name = if cfg!(target_os = "macos") {
            "Mac"
        } else if cfg!(windows) {
            "Windows 电脑"
        } else {
            "Lumo 电脑"
        }
        .into();
    }
    Ok(json!({"id":id,"name":name.chars().take(60).collect::<String>()}))
}
#[tauri::command]
async fn read_tool_image(
    state: State<'_, Hub>,
    session_id: String,
    path: String,
) -> Result<Value, String> {
    let file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        file_preview::tool_image(&file, &session_id, &path)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn read_message_image(
    state: State<'_, Hub>,
    session_id: String,
    message_id: String,
    reference: String,
    attachment: bool,
    thumbnail: bool,
) -> Result<Value, String> {
    let file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        file_preview::message_image(
            &file,
            &session_id,
            &message_id,
            &reference,
            attachment,
            thumbnail,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn open_html_preview(
    view: tauri::Webview,
    state: State<'_, html_preview::Previews>,
    cwd: String,
    path: String,
    content: String,
    portable: Option<bool>,
) -> Result<Value, String> {
    if view.label() != "main" { return Err("只有客户端可以打开文件预览".into()); }
    if portable.unwrap_or(false) { return state.open_document(content).await; }
    state.open(&cwd, &path, content).await
}
#[tauri::command]
async fn open_media_preview(view: tauri::Webview, state: State<'_, html_preview::Previews>, cwd: String, path: String) -> Result<Value, String> {
    if view.label() != "main" { return Err("只有客户端可以打开文件预览".into()); }
    state.open_media(&cwd, &path).await
}
#[tauri::command]
async fn open_chat_image_preview(
    view: tauri::Webview,
    state: State<'_, Hub>,
    previews: State<'_, html_preview::Previews>,
    session_id: String,
    attachment_id: String,
) -> Result<Value, String> {
    if view.label() != "main" { return Err("只有客户端可以打开文件预览".into()); }
    let file = state.file.clone();
    let path = tauri::async_runtime::spawn_blocking(move || {
        file_preview::chat_attachment_path(&file, &session_id, &attachment_id)
    }).await.map_err(|error| error.to_string())??;
    previews.stream_media(path, true).await
}
#[tauri::command]
async fn open_preview_in_system(view: tauri::Webview, cwd: String, path: String) -> Result<(), String> {
    if view.label() != "main" { return Err("只有客户端可以打开文件".into()); }
    let file = file_access::preview_path(&cwd, &path)?;
    if !file.is_file() { return Err("文件不存在或无法打开".into()); }
    tauri_plugin_opener::open_path(file, None::<&str>).map_err(|error| error.to_string())
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum ConversationImage {
    Attachment { attachment_id: String },
    Tool { path: String },
}

#[tauri::command]
async fn open_conversation_image_in_system(
    view: tauri::Webview,
    state: State<'_, Hub>,
    session_id: String,
    source: ConversationImage,
) -> Result<(), String> {
    if view.label() != "main" { return Err("只有客户端可以打开图片".into()); }
    let snapshot = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = match source {
            ConversationImage::Attachment { attachment_id } =>
                file_preview::chat_attachment_path(&snapshot, &session_id, &attachment_id)?,
            ConversationImage::Tool { path } => file_preview::tool_image_path(&snapshot, &session_id, &path)?,
        };
        let file = std::fs::canonicalize(path).map_err(|error| error.to_string())?;
        let extension = file.extension().and_then(|value| value.to_str()).unwrap_or_default().to_ascii_lowercase();
        if !file.is_file() || !matches!(extension.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "avif") {
            return Err("请选择受支持的图片文件".into());
        }
        tauri_plugin_opener::open_path(file, None::<&str>).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn export_image_copy(view: tauri::Webview, name: String, data: String) -> Result<(), String> {
    use base64::Engine;
    use tauri_plugin_dialog::DialogExt;
    if view.label() != "main" { return Err("只有客户端可以导出图片".into()); }
    if name.contains(['/', '\\']) || !name.ends_with(".png") { return Err("图片名称无效".into()); }
    if data.len() > 96 * 1024 * 1024 { return Err("图片副本过大".into()); }
    let app = view.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| "图片内容无效")?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") { return Err("图片副本必须为 PNG".into()); }
        if let Some(file) = app.dialog().file().set_title("导出图片副本").set_file_name(&name)
            .add_filter("PNG 图片", &["png"]).blocking_save_file() {
            let path = file.into_path().map_err(|error| error.to_string())?;
            std::fs::write(path, bytes).map_err(|error| error.to_string())?;
        }
        Ok(())
    }).await.map_err(|error| error.to_string())?
}
#[tauri::command]
fn close_html_preview(state: State<'_, html_preview::Previews>, id: String) {
    state.close(&id);
}
#[tauri::command]
async fn reveal_chat_attachment(state: State<'_, Hub>, session_id: String, attachment_id: String) -> Result<(), String> {
    let state_file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let file = file_preview::chat_attachment_path(&state_file, &session_id, &attachment_id)?;
        tauri_plugin_opener::reveal_item_in_dir(file).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn reveal_workspace_file(view: tauri::Webview, cwd: String, path: String) -> Result<(), String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let file = file_access::preview_path(&cwd, &path)?;
        if !file.exists() { return Err("文件不存在，无法在文件夹中显示".into()); }
        tauri_plugin_opener::reveal_item_in_dir(file).map_err(|e| e.to_string())
    }).await.map_err(|e| e.to_string())?
}
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum MessageFileTarget {
    Workspace { cwd: String, path: String },
    Attachment { session_id: String, attachment_id: String },
}

#[tauri::command]
async fn message_file_directory(
    view: tauri::Webview,
    state: State<'_, Hub>,
    target: MessageFileTarget,
) -> Result<String, String> {
    if view.label() != "main" {
        return Err("只有客户端可以打开本地文件目录".into());
    }
    let state_file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let file = match target {
            MessageFileTarget::Workspace { cwd, path } => file_access::preview_path(&cwd, &path)?,
            MessageFileTarget::Attachment { session_id, attachment_id } => {
                file_preview::chat_attachment_path(&state_file, &session_id, &attachment_id)?
            }
        };
        let directory = if file.is_dir() {
            &file
        } else if file.is_file() {
            file.parent().ok_or("文件目录不可用")?
        } else {
            return Err("文件或文件夹不存在".into());
        };
        Ok(directory.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
async fn read_workspace_asset(
    view: tauri::Webview,
    cwd: String,
    path: String,
    linked_artifact: Option<bool>,
) -> Result<Value, String> {
    if linked_artifact == Some(true) && view.label() != "main" {
        return Err("只有客户端可以查看产物".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        if linked_artifact == Some(true) {
            let file = file_access::linked_artifact_path(&cwd, &path)?;
            return file_preview::asset_file(&file);
        }
        file_preview::asset(&cwd, &path)
    })
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn git_file_original(view: tauri::Webview, cwd: String, path: String, workspace_only: Option<bool>) -> Result<Option<String>, String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    if workspace_only.unwrap_or(false) { storage::within(&cwd, &path)?; }
    file_preview::original(cwd, path).await
}
#[tauri::command]
async fn list_session_artifacts(
    view: tauri::Webview,
    state: State<'_, Hub>,
    cwd: String,
    session_id: String,
    run_id: Option<String>,
    paths: Vec<String>,
    linked_paths: Option<Vec<String>>,
) -> Result<Vec<Value>, String> {
    if linked_paths.is_some() && view.label() != "main" {
        return Err("只有客户端可以查看产物".into());
    }
    let file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut files = data_paths::list_artifacts(&cwd, &session_id, run_id.as_deref(), &paths)?;
        for home in data_paths::project_content_roots(&file, &session_id)? {
            if home != std::path::Path::new(&cwd) {
                for mut entry in data_paths::list_artifacts(&home.to_string_lossy(), &session_id, run_id.as_deref(), &paths)? {
                    if let Some(path) = entry["path"].as_str() { entry["path"] = json!(home.join(path)); }
                    if !files.iter().any(|file|file["path"] == entry["path"]) { files.push(entry); }
                }
            }
        }
        for path in linked_paths.into_iter().flatten().take(200) {
            if files.iter().any(|entry| entry["path"] == path)
                || storage::within(&cwd, &path).is_ok()
            {
                continue;
            }
            let Ok(file) = file_access::linked_artifact_path(&cwd, &path) else { continue; };
            let Ok(metadata) = file.metadata() else { continue; };
            let modified = metadata.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as u64);
            files.push(json!({"path":path,"size":metadata.len(),"modified":modified}));
        }
        Ok(files)
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
fn read_workspace_file(cwd: String, path: String) -> Result<String, String> {
    storage::read_text(&storage::within(&cwd, &path)?)
}
#[tauri::command]
async fn read_preview_size(view: tauri::Webview, cwd: String, path: String) -> Result<u64, String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    tauri::async_runtime::spawn_blocking(move || file_preview::preview_size(&cwd, &path))
        .await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn read_preview_page(
    view: tauri::Webview,
    cwd: String,
    path: String,
    offset: u64,
    workspace_only: bool,
    text: bool,
    max_bytes: Option<u64>,
    linked_artifact: Option<bool>,
) -> Result<Value, String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let file = if workspace_only {
            storage::within(&cwd, &path)?
        } else if linked_artifact == Some(true) {
            file_access::linked_artifact_path(&cwd, &path)?
        } else {
            file_access::preview_path(&cwd, &path)?
        };
        match (text, max_bytes) {
            (false, Some(max_bytes)) => file_preview::binary_page(&file, offset, max_bytes),
            _ => file_preview::file_page(&file, offset, text),
        }
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn read_workspace_diff(view: tauri::Webview, cwd: String, path: String, offset: usize) -> Result<Value, String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    file_preview::git_diff(cwd, path, offset).await
}
#[tauri::command]
async fn read_preview_file(
    view: tauri::Webview,
    cwd: String,
    path: String,
    linked_artifact: Option<bool>,
) -> Result<String, String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        if linked_artifact == Some(true) {
            let file = file_access::linked_artifact_path(&cwd, &path)?;
            return file_preview::text_file(&file);
        }
        file_preview::text(&cwd, &path)
    }).await.map_err(|e|e.to_string())?
}
#[tauri::command]
async fn read_preview_asset(view: tauri::Webview, cwd: String, path: String) -> Result<Value, String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    tauri::async_runtime::spawn_blocking(move || file_preview::preview_asset(&cwd,&path)).await.map_err(|e|e.to_string())?
}
async fn file_access_snapshot(state: &State<'_, Hub>, session_id: &str) -> Result<Value,String> {
    let _lock=state.save_lock.lock().await;
    let file=state.file.clone();let host=state.host.clone();
    let mut snapshot=tauri::async_runtime::spawn_blocking(move || host_snapshot::load_compact(&file,&host)).await.map_err(|e|e.to_string())??;
    add_managed_session_directory(state, &mut snapshot, session_id)?;
    Ok(snapshot)
}
fn add_managed_session_directory(state: &Hub, snapshot: &mut Value, id: &str) -> Result<(), String> {
    if let Some(session) = snapshot["sessions"].as_array_mut().and_then(|items| items.iter_mut().find(|s| s["id"] == id)) {
        if session["directory"].as_str().is_none_or(str::is_empty) {
            session["directory"] = json!(managed_directory(state, "chats", id)?);
        }
    }
    Ok(())
}
#[tauri::command]
async fn file_preview_access(app: AppHandle, view: tauri::Webview, cwd: String, path: String, session_id: Option<String>) -> Result<Value,String> {
    if view.label() != "main" { return Err("只有客户端可以查看本地文件".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = if let Some(id) = &session_id {
            let state = app.state::<Hub>();
            let mut snapshot = plugin_authorization::read(&state.file)?;
            add_managed_session_directory(&state, &mut snapshot, id)?;
            snapshot
        } else {
            Value::Null
        };
        Ok(json!({"editable":file_access::write_path(&snapshot,session_id.as_deref(),&cwd,&path).is_ok()}))
    }).await.map_err(|e| e.to_string())?
}
#[tauri::command]
async fn write_workspace_file(view: tauri::Webview, state: State<'_, Hub>, cwd: String, path: String, content: String, session_id: Option<String>) -> Result<(), String> {
    if view.label() != "main" { return Err("只有客户端可以编辑本地文件".into()); }
    let snapshot = if let Some(id) = &session_id {
        file_access_snapshot(&state, id).await?
    } else {
        Value::Null
    };
    tauri::async_runtime::spawn_blocking(move || {
        let path=file_access::write_path(&snapshot,session_id.as_deref(),&cwd,&path)?;
        std::fs::write(path,content).map_err(|e|e.to_string())
    }).await.map_err(|e|e.to_string())?
}
#[tauri::command]
async fn list_workspace_files(cwd: String, path: String) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || workspace_files(&cwd, &path))
        .await
        .map_err(|e| e.to_string())?
}
fn workspace_files(cwd: &str, path: &str) -> Result<Vec<Value>, String> {
    let path = storage::within(cwd, path)?;
    let mut list = vec![];
    for e in std::fs::read_dir(path)
        .map_err(|e| e.to_string())?
        .flatten()
        .take(1000)
    {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if [".git", "target", ".DS_Store"].contains(&name.as_str()) {
            continue;
        }
        if storage::within(cwd, &p.to_string_lossy()).is_err() {
            continue;
        }
        list.push(json!({"name":name,"path":p.strip_prefix(cwd).unwrap_or(&p).to_string_lossy(),"directory":p.is_dir()}));
    }
    list.sort_by_key(|v| {
        (
            !v["directory"].as_bool().unwrap_or(false),
            v["name"].as_str().unwrap_or("").to_lowercase(),
        )
    });
    Ok(list)
}
#[tauri::command]
async fn read_chat_attachment(
    state: State<'_, Hub>,
    session_id: String,
    attachment_id: String,
) -> Result<Value, String> {
    let file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        file_preview::chat_attachment(&file, &session_id, &attachment_id)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
async fn git_changes(cwd: String, fresh: Option<bool>, cached_only: Option<bool>) -> Result<Value, String> {
    if cached_only == Some(true) {
        return git_change_cache::cached(cwd).await;
    }
    let since = fresh.unwrap_or(false).then(std::time::Instant::now);
    git_change_cache::read(cwd, true, since).await
}
#[tauri::command]
async fn git_change_baseline(cwd: String) -> Result<Value, String> {
    git_change_cache::read(cwd, false, Some(std::time::Instant::now())).await
}
pub(crate) async fn git_changes_since(
    cwd: String,
    since: std::time::Instant,
) -> Result<Value, String> {
    git_change_cache::read(cwd, true, Some(since)).await
}
fn read_git_snapshot(cwd: &str, details: bool) -> Result<Value, String> {
    let git = || {
        let mut command = std::process::Command::new("git");
        #[cfg(windows)]
        cli_process::hide_console_std(&mut command);
        command.current_dir(cwd);
        command
    };
    let status = git()
        // A read-only changes view must not race checkpoint capture for the index.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args([
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !status.status.success() {
        let error = String::from_utf8_lossy(&status.stderr);
        if error.contains("not a git repository") {
            // A workspace can be a container for several independent projects.
            // Aggregate their real Git records instead of showing an empty board.
            let mut queue = vec![(PathBuf::from(cwd), 0)];
            let mut files = vec![];
            while let Some((directory, depth)) = queue.pop() {
                if let Ok(entries) = std::fs::read_dir(&directory) {
                    for entry in entries.flatten() {
                        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                            continue;
                        }
                        if [
                            "node_modules",
                            "target",
                            "dist",
                            "build",
                            ".git",
                            ".tools",
                            ".venv",
                            "venv",
                        ]
                        .contains(&entry.file_name().to_string_lossy().as_ref())
                        {
                            continue;
                        }
                        let child = entry.path();
                        if child.join(".git").exists() {
                            if let Ok(result) = read_git_snapshot(&child.to_string_lossy(), details) {
                                let prefix = child
                                    .strip_prefix(cwd)
                                    .unwrap_or(&child)
                                    .to_string_lossy()
                                    .replace('\\', "/");
                                for mut file in
                                    result["files"].as_array().cloned().unwrap_or_default()
                                {
                                    file["path"] = json!(format!(
                                        "{prefix}/{}",
                                        file["path"].as_str().unwrap_or("")
                                    ));
                                    files.push(file);
                                }
                            }
                        } else if depth < 2 {
                            queue.push((child, depth + 1));
                        }
                    }
                }
            }
            return Ok(json!({"repository":false,"branch":"","files":files}));
        }
        return Err(format!("无法读取 Git 变更：{}", error.trim()));
    }
    let branch = if details {
        git()
            .args(["branch", "--show-current"])
            .output()
            .map_err(|e| e.to_string())?
            .stdout
    } else {
        vec![]
    };
    let branch = String::from_utf8_lossy(&branch);
    let branch = branch.trim();
    if status.stdout.is_empty() {
        return Ok(json!({"repository":true,"branch":branch,"files":[]}));
    }
    let mut entries = String::from_utf8_lossy(&status.stdout)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>()
        .into_iter();
    let mut files = vec![];
    let prefix_output = git()
        .args(["rev-parse", "--show-prefix"])
        .output()
        .map_err(|e| e.to_string())?;
    let prefix = String::from_utf8_lossy(&prefix_output.stdout)
        .trim()
        .to_string();
    let stats = if details {
        git()
            .args(["-c", "diff.autoRefreshIndex=false"])
            .args(["diff", "--numstat", "-z", "HEAD", "--", "."])
            .output()
            .ok()
    } else {
        None
    };
    let stats = stats
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let mut numstats: HashMap<&str, (Option<usize>, Option<usize>)> = HashMap::new();
    let mut records = stats.split_terminator('\0');
    while let Some(record) = records.next() {
        let mut columns = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(mut path)) =
            (columns.next(), columns.next(), columns.next())
        else {
            continue;
        };
        // With -z, renames and copies have an empty path followed by old and new names.
        if path.is_empty() {
            let Some(destination) = records.nth(1) else { break };
            path = destination;
        }
        numstats.insert(path, (added.parse().ok(), removed.parse().ok()));
    }
    while let Some(entry) = entries.next() {
        if entry.len() < 4 {
            continue;
        }
        let code = &entry[..2];
        let repo_path = &entry[3..];
        let path = repo_path.strip_prefix(&prefix).unwrap_or(repo_path);
        if !path.starts_with("../") {
            let file = std::path::Path::new(cwd).join(path);
            if file.is_dir() && file.join(".git").exists() {
                if let Ok(nested) = read_git_snapshot(&file.to_string_lossy(), details) {
                    for mut change in nested["files"].as_array().cloned().unwrap_or_default() {
                        change["path"] = json!(format!(
                            "{}/{}",
                            path.trim_end_matches('/'),
                            change["path"].as_str().unwrap_or("")
                        ));
                        files.push(change);
                    }
                }
                continue;
            }
            let stamp = format!(
                "{:?}",
                std::fs::metadata(&file)
                    .ok()
                    .map(|m| (m.len(), m.modified().ok()))
            );
            if !details {
                files.push(json!({"path":path,"stamp":stamp}));
                if code.contains('R') || code.contains('C') {
                    entries.next();
                }
                continue;
            }
            let (mut added, mut removed) = numstats.get(repo_path).copied().unwrap_or_default();
            if code == "??" {
                let bytes = storage::within(cwd, path).ok().and_then(|p| {
                    std::fs::metadata(&p)
                        .ok()
                        .filter(|m| m.len() <= 8 * 1024 * 1024)
                        .and_then(|_| std::fs::read(p).ok())
                });
                if let Some(text) = bytes.as_ref().and_then(|b| std::str::from_utf8(b).ok()) {
                    added = Some(text.lines().count());
                    removed = Some(0);
                }
            }
            files.push(json!({"status":code.trim(),"path":path,"stamp":stamp,"additions":added,"deletions":removed}));
        }
        if code.contains('R') || code.contains('C') {
            entries.next();
        }
    }
    Ok(json!({"repository":true,"branch":branch,"files":files}))
}
#[tauri::command]
async fn git_diff(cwd: String, path: String) -> Result<String, String> {
    storage::within(&cwd, &path)?;
    let result = background_command("git")
        .args(["diff", "HEAD", "--", &path])
        .current_dir(&cwd)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if result.status.success() && !result.stdout.is_empty() {
        return Ok(String::from_utf8_lossy(&result.stdout).into());
    }
    let tracked = background_command("git")
        .args(["ls-files", "--error-unmatch", "--", &path])
        .current_dir(&cwd)
        .output()
        .await
        .map_err(|e| e.to_string())?
        .status
        .success();
    if result.status.success() && tracked {
        return Ok(String::new());
    }
    let repo = background_command("git")
        .args(["rev-parse", "--is-inside-work-tree"])
        .current_dir(&cwd)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !repo.status.success() {
        return Err("当前目录不是 Git 仓库".into());
    }
    let file = storage::within(&cwd, &path)?;
    if file.is_file() {
        storage::read_text(&file).map(|text| {
            format!(
                "--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{} @@\n{}",
                text.lines().count(),
                text.lines().map(|l| format!("+{l}\n")).collect::<String>()
            )
        })
    } else {
        Ok(String::new())
    }
}
#[tauri::command]
fn install_plugin(state: State<Hub>, directory: String) -> Result<Value, String> {
    let mut plugin = storage::load_plugin(&directory)?;
    storage::persist_plugin(state.file.parent().ok_or("应用目录不存在")?, &mut plugin)?;
    Ok(plugin)
}
#[tauri::command]
async fn plugin_read_file(
    app: AppHandle,
    state: State<'_, Hub>,
    plugin_id: String,
    cwd: String,
    path: String,
) -> Result<String, String> {
    let data = load_state(app.clone(), state).await?;
    let plugins = data["plugins"].as_array().ok_or("插件不存在")?;
    let plugin = plugins
        .iter()
        .find(|p| p["id"] == plugin_id && p["enabled"] == true)
        .ok_or("插件未启用")?;
    if !plugin["manifest"]["permissions"]
        .as_array()
        .is_some_and(|p| p.contains(&json!("workspace.read")))
    {
        return Err("插件没有 workspace.read 权限".into());
    }
    let known = data["workspaces"]
        .as_array()
        .is_some_and(|ws| ws.iter().any(|w| w["path"] == cwd));
    if !known {
        return Err("工作区未注册".into());
    }
    storage::read_text(&storage::within(&cwd, &path)?)
}
#[tauri::command]
async fn terminal_open(
    app: AppHandle,
    state: State<'_, Hub>,
    cwd: String,
    id: String,
    session_id: Option<String>,
) -> Result<Value, String> {
    let terminals = state.terminals.clone();
    let path = state.path.clone();
    let root = state.file.parent().ok_or("应用目录不存在")?.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let path = cli_install::managed_path(&root, &path);
        terminal::open(
            app,
            cwd,
            id,
            terminals,
            path,
            terminal::Options {
                session_id: session_id.unwrap_or_default(),
                title: None,
                command: None,
                run_id: None,
                launch: None,
                cli_use: None,
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
fn terminal_list(state: State<Hub>) -> Result<Value, String> {
    terminal::list(&state.terminals)
}
#[tauri::command]
fn terminal_write(state: State<Hub>, id: String, data: String) -> Result<(), String> {
    let mut terminals = state.terminals.lock().unwrap();
    let t = terminals.get_mut(&id).ok_or("终端已关闭")?;
    if !t.output.lock().map_err(|_| "终端状态不可用")?.running() {
        return Err("终端进程已退出，请新建交互终端后输入。".into());
    }
    t.writer
        .write_all(data.as_bytes())
        .map_err(|_| "终端输入连接已断开，请重新打开交互终端。".to_string())?;
    t.writer.flush().map_err(|_| "终端输入连接已断开，请重新打开交互终端。".into())
}
#[tauri::command]
fn terminal_resize(state: State<Hub>, id: String, rows: u16, cols: u16) -> Result<(), String> {
    let terminals = state.terminals.lock().unwrap();
    let t = terminals.get(&id).ok_or("终端已关闭")?;
    t.master
        .resize(portable_pty::PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn terminal_close(app: AppHandle, state: State<'_, Hub>, id: String) -> Result<(), String> {
    let terminals = state.terminals.clone();
    let closing = id.clone();
    tauri::async_runtime::spawn_blocking(move || terminal::close(&terminals, &closing))
        .await
        .map_err(|error| error.to_string())??;
    let _ = app.emit("terminal-state", json!({"id":id}));
    Ok(())
}
#[tauri::command]
fn load_companion() -> Result<String, String> {
    use base64::Engine;
    use std::io::Read;
    let compressed = include_bytes!(concat!(env!("OUT_DIR"), "/lumo.glb.gz"));
    let mut bytes = Vec::new();
    flate2::read::GzDecoder::new(&compressed[..])
        .read_to_end(&mut bytes)
        .map_err(|_| "Lumo 模型资源解压失败")?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}
#[tauri::command]
fn companion_diagnostic(state: State<Hub>, message: String) -> Result<(), String> {
    std::fs::write(
        state.file.with_file_name("companion-diagnostic.json"),
        message,
    )
    .map_err(|e| e.to_string())
}
#[tauri::command]
fn show_pet(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("pet") {
        w.show().map_err(|e| e.to_string())?;
    } else {
        WebviewWindowBuilder::new(&app, "pet", WebviewUrl::App("index.html?pet=1".into()))
            .scroll_bar_style(webview_scroll_bar_style())
            .title("Lumo · 桌面伙伴")
            .inner_size(254., 260.)
            .min_inner_size(189., 200.)
            .max_inner_size(380., 580.)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .background_color(tauri::webview::Color(0, 0, 0, 0))
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .build()
            .map_err(|e| e.to_string())?;
    }
    persist_pet_visibility(&app, true)
}
fn persist_pet_visibility(app: &AppHandle, enabled: bool) -> Result<(), String> {
    use tauri::Emitter;
    pet_preferences::save(&app.state::<Hub>().file, enabled)?;
    app.emit_to("main", "pet-visibility-changed", enabled)
        .map_err(|error| error.to_string())
}
#[tauri::command]
fn hide_pet(app: AppHandle) -> Result<(), String> {
    persist_pet_visibility(&app, false)?;
    if let Some(window) = app.get_webview_window("pet") {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}
#[tauri::command]
fn watch_pet_overlay(app: AppHandle, open: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        app.run_on_main_thread(move || macos::watch_pet_overlay(handle, open))
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, open);
    Ok(())
}
#[tauri::command]
fn focus_main(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_window("main") {
        w.show().map_err(|e| e.to_string())?;
        w.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
fn set_app_theme(app: AppHandle, dark: bool) -> Result<(), String> {
    let theme = if dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    };
    if let Some(window) = app.get_webview_window("main") {
        window.set_theme(Some(theme)).map_err(|e| e.to_string())?;
        window
            .set_background_color(Some(if dark {
                tauri::webview::Color(25, 26, 29, 255)
            } else {
                tauri::webview::Color(248, 248, 248, 255)
            }))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
#[tauri::command]
fn open_browser(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = reqwest::Url::parse(&url).map_err(|_| "地址无效")?;
    if !["https", "http"].contains(&parsed.scheme()) {
        return Err("仅支持 HTTP(S) 地址".into());
    }
    WebviewWindowBuilder::new(
        &app,
        format!("browser-{}", uuid::Uuid::new_v4()),
        WebviewUrl::External(parsed),
    )
    .scroll_bar_style(webview_scroll_bar_style())
    .title("Lumo 浏览器")
    .inner_size(1100., 780.)
    .build()
    .map_err(|e| e.to_string())?;
    Ok(())
}
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launch_started = std::time::Instant::now();
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    macos::enable_overlay_scrollbars();
    #[cfg(windows)]
    let context = {
        let mut context = context;
        for window in &mut context.config_mut().app.windows {
            window.scroll_bar_style = tauri::utils::config::ScrollBarStyle::FluentOverlay;
        }
        context
    };
    let home = user_home::directory().expect("Lumo 无法读取用户目录");
    let destination = data_home::root(&home, &context.config().identifier);
    // Startup recovery owns every interrupted receipt in this data root.
    let Some(lease) = data_home::try_lease(&destination).expect("Lumo 无法锁定客户端数据目录") else {
        #[cfg(windows)]
        if std::env::args_os().len() == 1 {
            windows_reopen::activate(&context.config().identifier);
        }
        eprintln!("Lumo 已在运行，此实例未打开共享数据目录。");
        return;
    };
    #[cfg(windows)]
    let context = {
        let mut context = context;
        windows_reopen::configure(context.config_mut());
        context
    };
    #[cfg(target_os = "macos")]
    if context.config().identifier == "studio.lumo.desktop" {
        if let Err(error) = cli::macos_command::register(&home) {
            eprintln!("无法注册 Lumo 终端命令：{error}");
        }
    }
    let mut lease = Some(lease);
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|view| {
        if view.label().starts_with("plugin-") {
            plugin_surface::on_webview_terminated(&view);
            return;
        }
        let app = view.app_handle().clone();
        let label = view.label().to_owned();
        if label == "main" {
            browser::hide_workspace_browsers(&app);
        }
        let operation = match label.as_str() {
            "main" => "main_webview_process_terminated",
            label if label.starts_with("browser-") => "browser_webview_process_terminated",
            _ => "auxiliary_webview_process_terminated",
        };
        // Match Tauri's usual recovery while recording whether the main UI
        // or one of the child surfaces lost its WebKit content process.
        let recovered = view.reload().is_ok();
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(log) = app.try_state::<diagnostics::Diagnostics>() {
                log.outcome(operation, std::time::Instant::now(), recovered);
            }
        });
    });
    let main_loaded = std::sync::atomic::AtomicBool::new(false);
    builder
        .on_page_load(move |view, payload| {
            if view.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                // The previous renderer may disappear without running React
                // cleanup. Its native child views can still be attached.
                voice::shutdown(view.app_handle());
                browser::hide_workspace_browsers(view.app_handle());
                plugin_surface::close_all(view.app_handle());
                editor_extensions::close_all(view.app_handle());
                if main_loaded.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    let app = view.app_handle().clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Some(log) = app.try_state::<diagnostics::Diagnostics>() {
                            log.phase("main_webview_navigation_restarted", std::time::Instant::now());
                        }
                    });
                }
            }
        })
        .manage(voice::Voice::default())
        .manage(client_updates::Updates::default())
        .manage(html_preview::Previews::default())
        .manage(editor_extensions::Hosts::default())
        .manage(plugin_api::Grants::default())
        .manage(plugin_surface::Surfaces::default())
        .manage(remote::access::restore(&destination))
        .manage(device_controller::ControllerSockets::default())
        .manage(control_mcp::Control::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_menu_event(|app, event| menu::action(app, event.id().as_ref()))
        .setup(move |app| {
            let setup_started = std::time::Instant::now();
            let locale = language::install(app.handle())?;
            menu::install(app.handle(), locale)?;
            #[cfg(target_os = "macos")]
            {
                macos::observe_application_activation(app.handle().clone());
                macos::install_search_shortcut(app.handle().clone());
                macos::align_titlebar(app.handle());
            }
            let previous = app.path().app_data_dir()?;
            let previous = if !previous.join("workspace.json").exists()
                && app.config().identifier == "studio.lumo.desktop"
            {
                previous
                    .parent()
                    .unwrap_or(&previous)
                    .join("studio.bearhub.desktop")
            } else {
                previous
            };
            let file =
                data_home::initialize(&destination, &previous).map_err(std::io::Error::other)?;
            // The bundled tool instructions remain available even if the
            // user's shared library cannot currently accept new files.
            if let Err(error) = skills::online::install_builtin(&destination.to_string_lossy()) {
                eprintln!("无法写入内置 find-skills 共享包：{error}");
            }
            let diagnostics = diagnostics::Diagnostics::new(destination.clone());
            diagnostics.startup();
            diagnostics.phase("startup_data_home", setup_started);
            app.manage(diagnostics);
            app.manage(notifications::Notifications::new(destination.clone()));
            let phase_started = std::time::Instant::now();
            let path = shell_path();
            app.state::<diagnostics::Diagnostics>().phase("startup_shell_path", phase_started);
            let phase_started = std::time::Instant::now();
            let host = host_store::HostStore::open(&destination.join("host-runtime"))
                .map_err(std::io::Error::other)?;
            client_storage::initialize(&destination).map_err(std::io::Error::other)?;
            deployment::recover(&destination).map_err(std::io::Error::other)?;
            host.recover_interrupted().map_err(std::io::Error::other)?;
            host.execution_schema().map_err(std::io::Error::other)?;
            host.execution_recover().map_err(std::io::Error::other)?;
            host_queue::schema(&host).map_err(std::io::Error::other)?;
            session_tools::assignment::schema(&host).map_err(std::io::Error::other)?;
            task_inbox::schema(&host).map_err(std::io::Error::other)?;
            host_queue_runtime::recover(&host).map_err(std::io::Error::other)?;
            host_team::schema(&host).map_err(std::io::Error::other)?;
            host_team::recover(&host).map_err(std::io::Error::other)?;
            checkpoints::schema(&host).map_err(std::io::Error::other)?;
            checkpoints::recover(&host).map_err(std::io::Error::other)?;
            control_mcp::initialize(&host).map_err(std::io::Error::other)?;
            remote_tasks::initialize(&host).map_err(std::io::Error::other)?;
            if tauri::is_dev() {
                if let Ok(paths) = std::env::var("LUMO_DESKTOP_DEV_PLUGINS") {
                    let paths: Vec<String> = serde_json::from_str(&paths)?;
                    storage::sync_dev_plugins(&file, &host, &paths).map_err(std::io::Error::other)?;
                }
            }
            app.state::<diagnostics::Diagnostics>().phase("startup_native_recovery", phase_started);
            app.manage(Arc::new(host_team_runtime::Runtime::default()));
            app.manage(Arc::new(host_execution::Runtime::default()));
            app.manage(Arc::new(host_queue_runtime::Runtime::default()));
            app.manage(Arc::new(task_inbox::automation::Runtime::default()));
            app.manage(task_inbox::concierge::runtime::Scheduler::default());
            app.manage(
                host_authority::Policies::new(vec![control_mcp::authority_policy()])
                    .map_err(std::io::Error::other)?,
            );
            let installations =
                installations::Installations::open(&destination.join("installation-tasks"))
                    .map_err(std::io::Error::other)?;
            app.manage(Hub {
                host,
                installations,
                runs: Mutex::new(HashMap::new()),
                terminals: Default::default(),
                file,
                save_lock: Arc::new(Mutex::new(())),
                save_preparation: Mutex::new(()),
                lifecycle: Mutex::new(()),
                quota_reads: provider_accounts::QuotaReads::default(),
                deveco_login_sessions: deveco_auth::LoginSessions::default(),
                checkpoint_ops: Mutex::new(()),
                path,
            });
            app.state::<diagnostics::Diagnostics>().phase("startup_native_setup", setup_started);
            app.state::<diagnostics::Diagnostics>().phase("startup_native_launch", launch_started);
            transcript_payload::start_maintenance(destination.clone());
            let history_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                // Short sessions should also get a pass. Stagger with startup
                // and the first checkpoint sweep, outside the host writer.
                tokio::time::sleep(std::time::Duration::from_secs(90)).await;
                loop {
                    let file = history_app.state::<Hub>().file.clone();
                    let started=std::time::Instant::now();
                    let result = tauri::async_runtime::spawn_blocking(move || {
                        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
                        workspace_history::maintain(&file, now.as_secs())
                    }).await;
                    if !matches!(result,Ok(Ok(()))) {
                        history_app.state::<diagnostics::Diagnostics>().outcome("history_maintenance",started,false);
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                }
            });
            let maintenance_root = destination.clone();
            let maintenance_installations = app.state::<Hub>().installations.clone();
            tauri::async_runtime::spawn_blocking(move || {
                // Older releases exported a second catalog that the plugin never reads.
                let _ = std::fs::remove_file(maintenance_root.join("execution-traces/sessions.json"));
                let bytes=maintenance_installations.maintain_logs().unwrap_or(0);
                storage_maintenance::maintain(&maintenance_root,bytes);
            });
            remote_availability::start(app.handle(), destination.clone());
            plugin_tool_runtime::watch_queue(app.handle().clone(), destination.clone());
            if std::env::args().any(|arg| arg == "--background") {
                if let Some(window) = app.get_webview_window("main") { let _ = window.hide(); }
            }
            host_queue_runtime::start_all(app.handle().clone());
            task_inbox::automation::start(app.handle().clone());
            task_inbox::concierge::runtime::start(app.handle().clone());
            notifications::wechat::start(app.handle().clone());
            notifications::control::start(app.handle().clone());
            memory::start_worker(app.handle().clone());
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use tauri::Emitter;
                let mut tick = tokio::time::interval(std::time::Duration::from_secs(5));
                loop {
                    tick.tick().await;
                    let _ = app_handle.emit_to("main", "scheduler-tick", ());
                }
            });
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    let hub = app_handle.state::<Hub>();
                    if let Ok(_lock) = hub.save_lock.try_lock() {
                        let file = hub.file.clone();
                        let host = hub.host.clone();
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            host_snapshot::maintain(&file, &host)
                        })
                        .await;
                    }
                    // Maintenance yields to UI saves, restore preparation and
                    // launch admission, using the same lock order as recovery.
                    if let Ok(_operation) = hub.checkpoint_ops.try_lock() {
                        if let Ok(_lifecycle) = hub.lifecycle.try_lock() {
                            if let Ok(_save) = hub.save_lock.try_lock() {
                                let file = hub.file.clone();
                                let host = hub.host.clone();
                                let _ = tauri::async_runtime::spawn_blocking(move || {
                                    checkpoints::retention::maintain(&file, &host)
                                })
                                .await;
                            }
                        }
                    };
                    let host = hub.host.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        checkpoints::retention::collect(&host)
                    })
                    .await;
                    if let Some(root) = hub.file.parent().map(std::path::Path::to_owned) {
                        let hub_installations=hub.installations.clone();
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            let installation_bytes=hub_installations.maintain_logs().unwrap_or(0);
                            storage_maintenance::maintain(&root,installation_bytes);
                            cli_install::generations::maintain(&root)
                        })
                        .await;
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            editor_extensions::editor_extensions_status,
            editor_extensions::editor_extensions_cancel,
            editor_extensions::editor_extensions_open,
            editor_extensions::editor_extensions_action,
            editor_extensions::editor_extensions_close,
            editor_extensions::editor_extensions_detach,
            editor_extensions::surface::editor_extensions_layout,
            editor_extensions::surface::editor_extensions_snapshot,
            editor_extensions::surface::editor_extensions_sidebar,
            editor_extensions::surface::editor_extensions_inspect,
            editor_extensions::surface::editor_extensions_key,
            notifications::notification_channels,
            notifications::control::notification_control_pending,
            notifications::control::notification_control_propose,
            notifications::control::notification_control_claim,
            notifications::control::notification_control_reply,
            notifications::control::notification_control_status,
            notifications::notification_channel_save,
            notifications::notification_channel_delete,
            notifications::notification_test,
            notifications::notification_deliver,
            notifications::plugin_notification_send,
            notifications::notification_qq_recipient,
            notifications::wechat::notification_wechat_login_start,
            notifications::wechat::notification_wechat_login_poll,
            device_tools::device_tool_reply,
            host_preparation::host_prepare_single,
            host_preparation::host_prepare_single_fast,
            control_mcp::control_mcp_status,
            control_mcp::control_mcp_toggle,
            control_mcp::control_mcp_verify,
            control_mcp::control_mcp_test_proposal,
            control_mcp::control_mcp_register,
            control_mcp::control_mcp_update_client,
            control_mcp::control_mcp_decide,
            control_mcp::control_mcp_revoke,
            client_updates::client_update_status,
            client_updates::client_update_active_sessions,
            client_updates::client_update_check,
            client_updates::client_update_download,
            client_updates::client_update_install,
            client_updates::client_update_discard,
            storage_inventory::storage_inventory,
            storage_inventory::cancel_storage_inventory,
            storage_inventory::clear_storage_web_cache,
            storage_maintenance::compact_storage_database,
            storage_cleanup::clear_storage_directory,
            storage_maintenance::maintain_storage,
            diagnostics::client_log,
            diagnostics::collect_client_logs,
            diagnostics::submit_feedback,
            browser::browser_open,
            browser::browser_layout,
            browser::browser_snapshot,
            browser::browser_close,
            browser::browser_action,
            browser::browser_external,
            import_attachment,
            inspect_attachment_path,
            import_attachment_path,
            import_resource,
            pick_skill_sources,
            search_project_files,
            search_workspace_files,
            agent_commands,
            mcp_connect,
            mcp_inspect,
            mcp_authorization_status,
            session_directory,
            library_directory,
            preview_agent_import,
            import_agent_resources,
            agent_history::preview_agent_history,
            agent_history::import_agent_history,
            create_resource,
            remove_resource,
            memory::memory_overview,
            memory::memory_detail,
            memory::memory_configure,
            memory::memory_mutate,
            memory::memory_prune,
            memory::memory_prepare_embeddings,
            save_knowledge,
            search_knowledge,
            knowledge_embedding_status,
            prepare_knowledge_embeddings,
            load_state,
            load_state_fast,
            claim_onboarding,
            load_onboarding_progress,
            save_onboarding_progress,
            save_state,
            save_state_fast,
            transcript_payload::read_transcript_text,
            transcript_payload::archive_transcript_message,
            transcript_payload::transcript_digests,
            detect_agents,
            cli_catalog::cli_install_catalog,
            cli_install::cli_installations,
            cli_install::cli_install_inventory,
            cli_install::cli_install_plan,
            cli_install::cli_install_execute,
            installations::installation_tasks,
            installations::installation_task,
            installations::cancel_installation,
            detect_project_apps,
            open_project,
            discover_agent_models,
            agent_quota,
            provider_account_options,
            provider_account_status,
            provider_account_login,
            deveco_auth::deveco_setup_status,
            deveco_auth::deveco_agreement,
            deveco_auth::deveco_login,
            deveco_auth::deveco_login_status,
            run_agent,
            host_command_receipt,
            host_schedule_seal_unaccepted,
            checkpoints::preview::task_checkpoint_list,
            checkpoints::preview::task_checkpoint_preview,
            checkpoints::preview::task_checkpoint_file,
            checkpoints::preflight::task_checkpoint_preflight,
            checkpoints::restore::coordinator::task_checkpoint_restore,
            checkpoints::restore::coordinator::task_checkpoint_restores,
            checkpoints::restore::coordinator::task_checkpoint_resolve,
            checkpoints::restore::continuation::recovery::task_checkpoint_seed_pending,
            checkpoints::restore::continuation::recovery::task_checkpoint_seed_detach,
            host_event_replay,
            host_team_runtime::host_team_start,
            host_team::collaboration::host_collaboration_read,
            host_team::collaboration::host_collaboration_prepare_integration,
            host_team::collaboration::host_collaboration_finalize,
            host_team::collaboration::host_collaboration_export,
            host_team::collaboration::host_collaboration_import,
            host_team::collaboration::host_collaboration_diff,
            host_team::collaboration::host_collaboration_reconcile,
            host_team::collaboration::host_collaboration_track_remote,
            host_team::collaboration::host_collaboration_resolve_remote,
            host_team::collaboration::host_collaboration_execution_state,
            host_team::collaboration::host_collaboration_supplement,
            host_team_runtime::host_team_list,
            host_team_runtime::host_team_control,
            host_team_runtime::host_team_respond,
            host_execution::host_execution_start,
            host_execution::host_execution_list,
            host_execution::host_execution_control,
            host_execution::host_execution_guide,
            host_queue::host_queue_list,
            task_inbox::task_inbox_list,
            task_inbox::concierge::lumo_work_list,
            task_inbox::concierge::plugin_push::plugin_concierge_push,
            task_inbox::automation::task_automation_settings,
            task_inbox::automation::task_automation_save,
            task_inbox::defaults::task_defaults_settings,
            task_inbox::defaults::task_defaults_save,
            task_inbox::task_inbox_get,
            task_inbox::timeline::task_inbox_timeline,
            task_inbox::timeline::task_inbox_note_save,
            task_inbox::timeline::task_inbox_note_attachment,
            task_inbox::task_inbox_submit,
            task_inbox::task_inbox_plugin_propose,
            task_inbox::task_inbox_update,
            task_inbox::task_inbox_start,
            task_inbox::task_inbox_action,
            task_inbox::task_inbox_record,
            task_inbox::connections::task_inbox_from_session,
            task_inbox::connections::task_inbox_resource,
            task_inbox::connections::task_inbox_resources,
            task_inbox::summary::task_inbox_summarize,
            task_inbox::summary::task_inbox_cancel_summary,
            task_inbox::summary::task_inbox_summary_start,
            task_inbox::summary::task_inbox_summary_list,
            task_inbox::summary::task_inbox_summary_dismiss,
            schedule_tools::schedule_tool_reply,
            tool_gateway::plugin_tool_gateway,
            host_queue::host_queue_enqueue,
            host_queue::host_queue_schedule,
            host_queue_runtime::host_queue_control,
            host_queue_runtime::host_queue_retry,
            host_queue_runtime::host_queue_lease,
            host_queue_runtime::host_queue_snapshot,
            host_queue::host_queue_edit,
            host_queue::host_queue_remove,
            host_queue::host_queue_reorder,
            host_event_head,
            host_event_snapshot,
            host_event_compact,
            stop_agent,
            steer_agent,
            control_agent_goal,
            respond_approval,
            set_session_permission,
            a2a::a2a_discover,
            a2a::a2a_test,
            a2a::a2a_load_auth,
            a2a::a2a_save_auth,
            save_model_key,
            load_model_key,
            probe_model,
            scan_resources,
            read_workspace_file,
            read_preview_file,
            read_preview_size,
            read_preview_page,
            read_workspace_diff,
            read_preview_asset,
            file_preview_access,
            list_session_artifacts,
            read_workspace_asset,
            reveal_workspace_file,
            message_file_directory,
            reveal_chat_attachment,
            open_html_preview,
            open_media_preview,
            open_chat_image_preview,
            open_preview_in_system,
            open_conversation_image_in_system,
            export_image_copy,
            clipboard::copy_image_to_clipboard,
            clipboard::copy_local_file_to_clipboard,
            clipboard_staging::copy_remote_file_to_clipboard,
            clipboard::copy_chat_attachment_to_clipboard,
            close_html_preview,
            read_chat_attachment,
            read_tool_image,
            read_message_image,
            browse_remote_projects,
            select_remote_project,
            workspace_target,
            projects::prepare_project,
            desktop_device_info,
            git_file_original,
            write_workspace_file,
            list_workspace_files,
            git_changes,
            git_change_baseline,
            git_diff,
            marketplace::model_recommendations,
            marketplace::report_sponsor_click,
            marketplace::marketplace_catalog,
            marketplace::marketplace_install,
            plugin_surface::plugin_surface_open,
            plugin_surface::plugin_surface_assets,
            plugin_surface::plugin_surface_send,
            plugin_surface::plugin_surface_layout,
            plugin_surface::plugin_surface_snapshot,
            plugin_surface::plugin_surface_close,
            plugin_surface::plugin_surface_diagnostic,
            plugin_execution::plugin_execution,
            plugin_tool_runtime::plugin_tool_runtime,
            plugin_tool_runtime::plugin_tool_pending,
            figma::plugin_figma,
            design::plugin_design,
            plugin_api::plugin_storage,
            plugin_api::plugin_database,
            plugin_api::plugin_requirements,
            composer_references::plugin_composer_reference,
            session_deliveries::session_deliveries,
            deployment::plugin_deploy,
            plugin_git::plugin_git,
            plugin_git::project_git_info,
            plugin_git::project_git_branch,
            document_editor::plugin_editor,
            plugin_api::plugin_knowledge,
            plugin_api::plugin_pick_knowledge,
            remote_availability::remote_availability_status,
            remote_availability::remote_availability_update,
            remote::access::remote_access_status,
            remote::access::remote_access_open,
            remote::access::remote_access_open_for_pairing,
            remote::access::remote_access_end,
            remote::screen::remote_screen_check,
            remote::screen::remote_set_screen_permission,
            remote::remote_credentials,
            remote::remote_conversation_share,
            remote::remote_pair,
            remote::remote_open_mobile_download,
            remote::device_controller_storage,
            device_controller::device_socket_open,
            device_controller::device_socket_send,
            device_controller::device_socket_close,
            remote::remote_connect,
            remote::remote_send,
            remote::remote_disconnect,
            remote::remote_revoke,
            remote::report_metrics,
            plugin_usage::collect_plugin_usage,
            install_plugin,
            plugin_read_file,
            terminal_open,
            terminal_list,
            terminal_write,
            terminal_resize,
            terminal_close,
            load_companion,
            companion_diagnostic,
            show_pet,
            hide_pet,
            watch_pet_overlay,
            focus_main,
            set_app_theme,
            language::get_app_language,
            language::set_app_language,
            menu::set_app_shortcuts,
            menu::set_app_shortcut_recording,
            open_browser,
            voice::voice_start,
            voice::voice_stop,
            voice::voice_open_settings,
            skydive_window::skydive_window_visible,
            skydive_window::skydive_window_save_position,
            skydive_window::skydive_window_action,
            skydive_window::skydive_open_permission_settings,
            engine::skydive_warm::skydive_prewarm,
            engine::skydive_warm::skydive_release_prewarm
        ])
        .on_window_event(|window, event| {
            if window.label() == "skydive" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = window.app_handle().emit_to(
                        "main",
                        "skydive-window-action",
                        skydive_window::Action::Close,
                    );
                }
            }
            if window.label() == "pet" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if persist_pet_visibility(window.app_handle(), false).is_ok() {
                        let _ = window.hide();
                    }
                }
            }
            if window.label() != "pet" && matches!(event, tauri::WindowEvent::Focused(true)) {
                use tauri::Emitter;
                let _ = window
                    .app_handle()
                    .emit_to("pet", "pet-dismiss-overlays", ());
            }
            if window.label() == "main" {
                #[cfg(target_os = "macos")]
                if matches!(
                    event,
                    tauri::WindowEvent::Resized(_)
                        | tauri::WindowEvent::ScaleFactorChanged { .. }
                        | tauri::WindowEvent::Focused(true)
                ) {
                    macos::align_titlebar(window.app_handle());
                }
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .build(context)
        .expect("Lumo 无法启动")
        .run(move |app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &event {
                let _ = focus_main(app.clone());
            }
            if let tauri::RunEvent::Exit = event {
                voice::shutdown(app);
                app.state::<diagnostics::Diagnostics>().phase("native_exit", std::time::Instant::now());
                provider_connections::close_all();
                editor_extensions::close_all(app);
                let state = app.state::<Hub>();
                if let Ok(mut terms) = state.terminals.lock() {
                    for (_, mut t) in terms.drain() {
                        let _ = t.killer.kill();
                    }
                }
                if let Ok(runs) = state.runs.try_lock() {
                    for p in runs.values() {
                        let _ = p.cancel.send(true);
                    }
                };
                // Tauri starts an updater relaunch immediately after this callback.
                drop(lease.take());
            }
        });
}

#[cfg(test)]
mod git_tests {
    use super::*;
    #[test]
    fn workspace_tree_includes_dependency_directories_and_reads_only_the_opened_level() {
        let root = std::env::temp_dir().join(format!("lumo-tree-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        std::fs::write(root.join("node_modules/pkg/index.js"), "export default 1").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let cwd = root.to_string_lossy();
        let top = workspace_files(&cwd, "").unwrap();
        assert!(top.iter().any(|entry| entry["name"] == "node_modules" && entry["directory"] == true));
        assert!(!top.iter().any(|entry| entry["name"] == "pkg" || entry["name"] == ".git"));
        let dependencies = workspace_files(&cwd, "node_modules").unwrap();
        assert!(dependencies.iter().any(|entry| entry["name"] == "pkg"));
        assert!(workspace_files(&cwd, "..").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn installed_cli_uses_local_search_path_and_missing_commands_still_fail() {
        let root = std::env::temp_dir().join(format!("lumo-cli-path-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let cli = root.join(if cfg!(windows) {
            "fixture.exe"
        } else {
            "fixture"
        });
        std::fs::write(&cli, "test executable path only").unwrap();
        let base = std::env::join_paths([&root])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let (command, search) = agent_launch_path("fixture", &base).await.unwrap();
        assert_eq!(
            std::fs::canonicalize(command).unwrap(),
            std::fs::canonicalize(&cli).unwrap()
        );
        assert!(std::env::split_paths(&search).any(|path| path == root));
        // Absolute paths retain the environment needed by their child tools.
        let (command, search) = agent_launch_path(cli.to_str().unwrap(), &base)
            .await
            .unwrap();
        assert_eq!(PathBuf::from(command), cli);
        assert!(std::env::split_paths(&search).any(|path| path == root));
        assert!(agent_launch_path("lumo-nonexistent-cli-fixture", &base)
            .await
            .is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn codex_resolution_requires_path_installation_or_explicit_configuration() {
        let root = std::env::temp_dir().join(format!("lumo-codex-path-{}", uuid::Uuid::new_v4()));
        let managed = root.join("managed");
        let external = root.join("external");
        std::fs::create_dir_all(&managed).unwrap();
        std::fs::create_dir_all(&external).unwrap();
        let empty = root.to_string_lossy();
        // This must also hold on Macs with ChatGPT or Codex.app installed.
        assert!(resolve_command("codex", &empty).is_none());
        let filename = if cfg!(windows) { "codex.exe" } else { "codex" };
        for directory in [&managed, &external] {
            std::fs::write(directory.join(filename), b"fixture").unwrap();
        }
        // Windows may return codex.EXE from PATHEXT for a codex.exe file.
        // Check the selected file, including directory precedence, in both orders.
        for (first, second) in [(&managed, &external), (&external, &managed)] {
            let search = std::env::join_paths([first, second]).unwrap();
            let found = resolve_command("codex", &search.to_string_lossy()).unwrap();
            assert_eq!(
                std::fs::canonicalize(found).unwrap(),
                std::fs::canonicalize(first.join(filename)).unwrap()
            );
        }
        let explicit = external.join(filename).to_string_lossy().into_owned();
        assert_eq!(resolve_command(&explicit, &empty), Some(explicit));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn nested_project_changes_have_stamps_counts_and_correct_originals() {
        let root = std::env::temp_dir().join(format!("lumo-nested-{}", uuid::Uuid::new_v4()));
        let repo = root.join("project");
        std::fs::create_dir_all(repo.join("src")).unwrap();
        std::fs::write(repo.join("src/a.txt"), "one\n").unwrap();
        std::fs::write(repo.join("old.txt"), "first\nsecond\nthird\nfourth\n").unwrap();
        let unchanged = repo.join("src/unchanged.txt");
        std::fs::write(&unchanged, "unchanged\n").unwrap();
        for args in [
            vec!["init"],
            vec!["config", "user.name", "Fixture"],
            vec!["config", "user.email", "fixture@example.test"],
            vec!["config", "diff.renames", "true"],
            vec!["add", "."],
            vec!["commit", "-m", "initial"],
            vec!["mv", "old.txt", "new name.txt"],
        ] {
            assert!(Command::new("git")
                .args(args)
                .current_dir(&repo)
                .output()
                .await
                .unwrap()
                .status
                .success());
        }
        std::fs::write(repo.join("src/a.txt"), "two\nthree\n").unwrap();
        std::fs::write(repo.join("new name.txt"), "first\nsecond\nthird\nfourth\nlast\n").unwrap();
        std::fs::create_dir_all(repo.join("new-folder")).unwrap();
        std::fs::write(repo.join("new-folder/new.txt"), "new\n").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&unchanged)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(
                std::time::SystemTime::now() - std::time::Duration::from_secs(3600),
            ))
            .unwrap();
        let index = repo.join(".git/index");
        let index_before = std::fs::read(&index).unwrap();
        let changes = git_changes(root.to_string_lossy().into(), None, None)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&index).unwrap(), index_before);
        let files = changes["files"].as_array().unwrap();
        let changed = files
            .iter()
            .find(|f| f["path"] == "project/src/a.txt")
            .unwrap();
        assert_eq!(changed["additions"], 2);
        assert_eq!(changed["deletions"], 1);
        assert!(changed["stamp"].as_str().is_some_and(|stamp| stamp != "None"));
        assert!(changed.get("fingerprint").is_none());
        let renamed = files.iter().find(|f| f["path"] == "project/new name.txt").unwrap();
        assert_eq!(renamed["additions"], 1);
        assert_eq!(renamed["deletions"], 0);
        assert!(files
            .iter()
            .any(|f| f["path"] == "project/new-folder/new.txt" && f["additions"] == 1));
        let baseline = git_change_baseline(root.to_string_lossy().into())
            .await
            .unwrap();
        let light = baseline["files"].as_array().unwrap();
        assert_eq!(light.len(), files.len());
        for file in light {
            let full = files.iter().find(|f| f["path"] == file["path"]).unwrap();
            assert_eq!(file["stamp"], full["stamp"]);
            assert!(file.get("additions").is_none());
        }
        assert_eq!(
            baseline,
            git_change_baseline(root.to_string_lossy().into())
                .await
                .unwrap()
        );
        let sub = git_changes(repo.join("src").to_string_lossy().into(), None, None)
            .await
            .unwrap();
        assert_eq!(sub["files"][0]["path"], "a.txt");
        assert_eq!(
            file_preview::original(root.to_string_lossy().into(), "project/src/a.txt".into())
                .await
                .unwrap()
                .as_deref(),
            Some("one\n")
        );
        assert_eq!(
            file_preview::original(repo.join("src").to_string_lossy().into(), "a.txt".into())
                .await
                .unwrap()
                .as_deref(),
            Some("one\n")
        );
        assert!(file_preview::original(root.to_string_lossy().into(), "project/new-folder/new.txt".into())
            .await.unwrap().is_none());
        std::fs::write(
            repo.join("src/a.txt"),
            "later content with a different size\n",
        )
        .unwrap();
        let next = git_change_baseline(root.to_string_lossy().into())
            .await
            .unwrap();
        assert_ne!(
            changed["stamp"],
            next["files"]
                .as_array()
                .unwrap()
                .iter()
                .find(|f| f["path"] == changed["path"])
                .unwrap()["stamp"]
        );
        std::fs::remove_file(repo.join("src/a.txt")).unwrap();
        let deleted = git_change_baseline(root.to_string_lossy().into())
            .await
            .unwrap();
        assert!(deleted["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["path"] == changed["path"] && f["stamp"] == "None"));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn directory_mentions_respect_repository_boundaries() {
        let root = std::env::temp_dir().join(format!("lumo-project-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("docs/headless")).unwrap();
        let cwd = root.to_string_lossy().to_string();
        std::fs::write(root.join("docs/headless/guide.md"), "guide").unwrap();
        let found = project_file_matches(&cwd, "docs/headless", 0, 40).unwrap();
        assert!(found
            .iter()
            .any(|v| v["kind"] == "directory" && v["name"] == "docs/headless/"));
        assert!(found
            .iter()
            .any(|v| v["kind"] == "file" && v["name"] == "docs/headless/guide.md"));
        std::fs::create_dir_all(root.join("node_modules/private")).unwrap();
        assert!(project_file_matches(&cwd, "private", 0, 40)
            .unwrap()
            .is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn distinguishes_clean_modified_untracked_and_unborn_files() {
        let root = std::env::temp_dir().join(format!("lumo-git-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let cwd = root.to_string_lossy().to_string();
        for args in [
            vec!["init"],
            vec!["config", "user.name", "Fixture"],
            vec!["config", "user.email", "fixture@example.test"],
        ] {
            assert!(Command::new("git")
                .args(args)
                .current_dir(&root)
                .output()
                .await
                .unwrap()
                .status
                .success())
        }
        std::fs::write(root.join("a.txt"), "one\n").unwrap();
        assert!(git_diff(cwd.clone(), "a.txt".into())
            .await
            .unwrap()
            .contains("+one"));
        for args in [vec!["add", "a.txt"], vec!["commit", "-m", "fixture"]] {
            assert!(Command::new("git")
                .args(args)
                .current_dir(&root)
                .output()
                .await
                .unwrap()
                .status
                .success())
        }
        assert!(git_diff(cwd.clone(), "a.txt".into())
            .await
            .unwrap()
            .is_empty());
        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        assert!(git_diff(cwd.clone(), "a.txt".into())
            .await
            .unwrap()
            .contains("-one"));
        std::fs::write(root.join("new.txt"), "new\n").unwrap();
        assert!(git_diff(cwd.clone(), "new.txt".into())
            .await
            .unwrap()
            .contains("+++ b/new.txt"));
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod agent_discovery_tests {
    use super::*;
    #[cfg(not(windows))]
    #[test]
    fn missing_or_invalid_shell_uses_the_platform_fallback() {
        let fallback = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/sh"
        };
        assert_eq!(login_shell(None), fallback);
        assert_eq!(login_shell(Some("")), fallback);
        assert_eq!(login_shell(Some("relative-shell")), fallback);
        assert_eq!(login_shell(Some("/lumo/no-such-shell")), fallback);
        assert_eq!(login_shell(Some("/bin/sh")), "/bin/sh");
    }
    #[test]
    fn shell_fallbacks_cover_cursor_kiro_and_node_managers_without_overriding_path() {
        let root = std::env::temp_dir().join(format!("lumo-path-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".nvm/versions/node/v26.0.0/bin")).unwrap();
        std::fs::create_dir_all(root.join(".local/bin")).unwrap();
        let file = root.join(if cfg!(windows) {
            ".local/bin/cursor-agent.cmd"
        } else {
            ".local/bin/cursor-agent"
        });
        std::fs::write(&file, b"fixture").unwrap();
        let first = root.join("priority");
        let mut paths = vec![first.clone()];
        append_user_cli_paths(&mut paths, &root);
        assert_eq!(paths[0], first);
        assert!(paths.contains(&root.join(".nvm/versions/node/v26.0.0/bin")));
        assert!(paths.contains(&root.join(".volta/bin")));
        assert_eq!(
            std::fs::canonicalize(
                resolve_command(
                    "cursor-agent",
                    &std::env::join_paths(&paths).unwrap().to_string_lossy()
                )
                .unwrap()
            )
            .unwrap(),
            std::fs::canonicalize(file).unwrap()
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn finds_antigravity_when_its_user_bin_is_missing_from_path() {
        let root = std::env::temp_dir().join(format!("lumo-path-{}", uuid::Uuid::new_v4()));
        let bin = root.join(".gemini/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let agy = bin.join("agy");
        std::fs::write(&agy, b"fixture").unwrap();

        let mut paths = vec![root.join("system-bin")];
        let initial_path = std::env::join_paths(&paths).unwrap();
        assert!(resolve_command("agy", &initial_path.to_string_lossy()).is_none());
        append_user_cli_paths(&mut paths, &root);
        let search = std::env::join_paths(&paths).unwrap();
        assert_eq!(
            resolve_command("agy", &search.to_string_lossy()).as_deref(),
            agy.to_str()
        );

        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn login_errors_are_distinguished_from_network_errors_and_unsupported_queries() {
        assert_eq!(
            auth_readiness(false, "Not logged in", "").0,
            "login_required"
        );
        assert_eq!(
            auth_readiness(true, r#"{"loggedIn":false}"#, "说明").0,
            "login_required"
        );
        assert_eq!(
            auth_readiness(false, "network timeout", "").0,
            "unknown"
        );
        assert_eq!(
            auth_readiness(false, "unknown command status", "").0,
            "unknown"
        );
        assert_eq!(auth_readiness(true, "", "").0, "unknown");
        assert_eq!(auth_readiness(true, "Logged out", "").0, "login_required");
        let ready = auth_readiness(true, "Logged in as private@example.test", "");
        assert_eq!(ready.0, "ready");
        assert!(!ready.1.contains("private@example"));
    }
}
