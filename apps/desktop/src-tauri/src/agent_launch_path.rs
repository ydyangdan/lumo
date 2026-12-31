//! Resolve and launch the same installed CLI from either Host.
use crate::types::Agent;
use std::path::PathBuf;
#[cfg(windows)]
use tokio::process::Command;

pub(crate) fn append_user_cli_paths(paths: &mut Vec<PathBuf>, home: &std::path::Path) {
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
        ".kimi-code/bin",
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
#[derive(Default)]
struct RegistryPaths {
    current: Vec<PathBuf>,
    retired: std::collections::HashSet<PathBuf>,
}
#[cfg(windows)]
fn registry_agent_paths() -> &'static std::sync::Mutex<RegistryPaths> {
    static PATHS: std::sync::OnceLock<std::sync::Mutex<RegistryPaths>> = std::sync::OnceLock::new();
    PATHS.get_or_init(Default::default)
}
fn base_agent_path(base: &str) -> Vec<PathBuf> {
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
    paths
}

pub(crate) fn local_agent_path(base: &str) -> Vec<PathBuf> {
    let paths = base_agent_path(base);
    #[cfg(windows)]
    let paths = with_registry_paths(paths, registry_agent_paths(), None, Vec::new());
    paths
}

#[cfg(windows)]
fn with_registry_paths(
    mut paths: Vec<PathBuf>,
    cache: &std::sync::Mutex<RegistryPaths>,
    refresh: Option<&str>,
    fallback: Vec<PathBuf>,
) -> Vec<PathBuf> {
    let key = |path: &PathBuf| PathBuf::from(path.as_os_str().to_ascii_lowercase());
    let mut saved = cache.lock().unwrap_or_else(|e| e.into_inner());
    let RegistryPaths { current, retired } = &mut *saved;
    if let Some(output) = refresh {
        let registry: Vec<_> = output
            .lines()
            .flat_map(|line| std::env::split_paths(line.trim()))
            .filter(|path| !path.as_os_str().is_empty())
            .collect();
        if *current != registry {
            // The GUI keeps its initial PATH for the rest of the process. Only
            // retire entries observed disappearing between successful reads:
            // managed launchers and process-only overrides must still win.
            let inherited: std::collections::HashSet<_> =
                paths.iter().chain(&fallback).map(key).collect();
            retired.extend(
                current
                    .iter()
                    .map(key)
                    .filter(|path| inherited.contains(path)),
            );
            for path in &registry {
                retired.remove(&key(path));
            }
            *current = registry;
        }
    }
    paths.extend(current.iter().cloned());
    paths.extend(fallback);
    if !retired.is_empty() {
        paths.retain(|path| !retired.contains(&key(path)));
    }
    paths
}

#[cfg(windows)]
pub(crate) const WINDOWS_PATH_QUERY: &str = concat!(
    // Windows PowerShell otherwise encodes piped output with the legacy
    // console code page, losing characters before Rust can decode the path.
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); ",
    "[Environment]::GetEnvironmentVariable('Path','User'); ",
    "[Environment]::GetEnvironmentVariable('Path','Machine')",
);

pub(crate) async fn refreshed_agent_path(base: &str) -> String {
    let paths = base_agent_path(base);
    #[cfg(windows)]
    {
        // A running GUI process does not inherit PATH changes made by a CLI installer.
        let mut registry_path = Command::new("powershell.exe");
        registry_path.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            WINDOWS_PATH_QUERY,
        ]);
        let result =
            crate::cli_process::output(&mut registry_path, std::time::Duration::from_secs(5)).await;
        let refresh = result
            .as_ref()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| std::str::from_utf8(&output.stdout).ok());
        let mut fallback = Vec::new();
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let root = PathBuf::from(appdata);
            fallback.push(root.join("npm"));
            if let Ok(entries) = std::fs::read_dir(root.join("nvm")) {
                for entry in entries.flatten() {
                    if entry.path().is_dir() {
                        fallback.push(entry.path());
                    }
                }
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let root = PathBuf::from(local);
            fallback.push(root.join("Microsoft/WinGet/Links"));
            fallback.push(root.join("agy/bin"));
        }
        let paths = with_registry_paths(paths, registry_agent_paths(), refresh, fallback);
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

#[cfg(all(test, windows))]
#[test]
fn windows_registry_refresh_replaces_stale_cli_on_first_detection() {
    let root = crate::data_paths::scratch(&format!("lumo-path-{}", uuid::Uuid::new_v4())).unwrap();
    let old = root.path().join("old");
    let new = root.path().join("新 安装");
    let managed = root.path().join("managed");
    let name = "path-check.cmd";
    for dir in [&old, &new, &managed] {
        std::fs::create_dir(dir).unwrap();
        std::fs::write(dir.join(name), b"@exit /b 0").unwrap();
    }
    let cache = std::sync::Mutex::new(RegistryPaths::default());
    let search = |base, refresh| {
        std::env::join_paths(with_registry_paths(base, &cache, refresh, Vec::new()))
            .unwrap()
            .to_string_lossy()
            .into_owned()
    };
    let found = |path: &str| resolve_command(name, path).map(PathBuf::from);
    let previous = old.to_string_lossy();
    assert_eq!(
        found(&search(vec![], Some(&previous))),
        Some(old.join(name))
    );
    assert_eq!(found(&search(vec![], None)), Some(old.join(name)));
    let registry = format!("{};\r\n", new.display());
    // Start Menu launches can inherit the previously registered CLI in PATH.
    let startup = vec![old.clone()];
    let refreshed = search(startup.clone(), Some(&registry));
    assert_eq!(found(&refreshed), Some(new.join(name)));
    assert_eq!(search(startup.clone(), None), refreshed);
    assert_eq!(search(startup.clone(), Some(&registry)), refreshed);
    assert_eq!(search(vec![root.path().join("OLD")], None), refreshed);
    assert_eq!(
        found(&search(vec![managed.clone(), old.clone()], None)),
        Some(managed.join(name))
    );
    let explicit = old.join(name);
    assert_eq!(
        resolve_command(explicit.to_str().unwrap(), &refreshed).map(PathBuf::from),
        Some(explicit)
    );
    assert!(
        with_registry_paths(vec![], &cache, Some(""), vec![old.clone(), new.clone()]).is_empty()
    );
    assert!(with_registry_paths(vec![], &cache, None, Vec::new()).is_empty());
    assert!(search(startup.clone(), None).is_empty());
    assert_eq!(
        found(&search(startup, Some(&previous))),
        Some(old.join(name))
    );
}

#[cfg(all(test, windows))]
#[test]
fn windows_registry_refresh_keeps_unrelated_overrides_and_recovers_after_a_failed_read() {
    let cache = std::sync::Mutex::new(RegistryPaths::default());
    let custom = PathBuf::from(r"C:\custom");
    let old = PathBuf::from(r"C:\Old");
    let new = PathBuf::from(r"C:\New");
    let search = |refresh| {
        with_registry_paths(
            vec![custom.clone(), old.clone()],
            &cache,
            refresh,
            vec![old.clone()],
        )
    };
    assert_eq!(search(None)[0], custom);
    search(Some(r"c:\old"));
    assert!(search(None).contains(&old));
    assert_eq!(search(Some(r"C:\New")), [custom.clone(), new.clone()]);
    assert_eq!(search(None), [custom, new]);
}

pub(crate) async fn prepare_agent_launch(agent: &mut Agent, base: &str) -> Result<String, String> {
    if crate::desktop_agents::pi_roam_cli::native_agent(agent) {
        return crate::desktop_agents::pi_roam_cli::prepare(agent, base).await;
    }
    #[cfg(all(feature = "desktop", any(windows, target_os = "macos")))]
    if crate::zcode_desktop::default_agent(agent) {
        let search = refreshed_agent_path(base).await;
        if let Some(command) = resolve_command(&agent.command, &search) {
            agent.command = command;
        } else {
            crate::zcode_desktop::prepare(agent)?;
        }
        return Ok(search);
    }
    if crate::desktop_agents::default_agent(agent) {
        // The standalone `kimi` command belongs to Kimi Code, even when
        // the chat desktop runtime is missing.
        if agent.id == "kimi" {
            crate::desktop_agents::prepare(agent)?;
            return Ok(refreshed_agent_path(base).await);
        }
        let local = std::env::join_paths(local_agent_path(base))
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        if let Some(command) = resolve_command(&agent.command, &local) {
            crate::desktop_agents::resolved(agent, command)?;
            return Ok(local);
        }
        let search = refreshed_agent_path(base).await;
        if let Some(command) = resolve_command(&agent.command, &search) {
            crate::desktop_agents::resolved(agent, command)?;
        } else {
            crate::desktop_agents::prepare(agent)?;
        }
        return Ok(search);
    }
    let (command, search) = agent_entry(agent, base).await?;
    agent.command = command;
    Ok(search)
}

// Keep desktop fallback scoped to the built-in agent. The CLI installer
// must still be able to tell that there is no standalone command.
pub(crate) async fn agent_entry(agent: &Agent, base: &str) -> Result<(String, String), String> {
    #[cfg(all(feature = "desktop", windows))]
    if crate::opencode_desktop::default_agent(agent) || crate::qwen_desktop::default_agent(agent) {
        let local = local_search_path(base);
        if let Some(command) = resolve_command(&agent.command, &local) {
            return Ok((command, local));
        }
        let search = refreshed_agent_path(base).await;
        let command = if agent.id == "qwen" {
            crate::qwen_desktop::command(&search)?
        } else {
            crate::opencode_desktop::command(&search)?
        };
        return Ok((command, search));
    }
    agent_launch_path(&agent.command, base).await
}

pub(crate) fn local_search_path(base: &str) -> String {
    std::env::join_paths(local_agent_path(base))
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

// Normal turns already know the CLI. Resolve locally first; only an explicit
// re-detection or a missing executable needs a Windows registry PATH refresh.
// Keep the full search path for child tools (including Node/npm wrappers).
pub(crate) async fn agent_launch_path(
    command: &str,
    base: &str,
) -> Result<(String, String), String> {
    let local = local_search_path(base);
    if let Some(command) = resolve_command(command, &local) {
        return Ok((command, local));
    }
    let search = refreshed_agent_path(base).await;
    resolve_command(command, &search)
        .map(|command| (command, search))
        .ok_or_else(|| "没有找到 Agent CLI。请在执行任务的电脑上打开「设置 → Agents」，安装 CLI 或配置可执行文件后重试。".into())
}
pub(crate) fn resolve_command(command: &str, path: &str) -> Option<String> {
    // Do not count a GUI executable as a CLI in detection or installation inventory.
    #[cfg(all(feature = "desktop", any(windows, target_os = "macos")))]
    if command == "zcode" {
        return crate::zcode_desktop::standalone(path);
    }
    let p = std::path::Path::new(command);
    if p.is_absolute() {
        return executable_candidate(p);
    }
    if command.contains(std::path::MAIN_SEPARATOR) {
        return None;
    }
    #[cfg(all(feature = "desktop", windows))]
    let accept =
        |file: &std::path::Path| command != "opencode" || !crate::opencode_desktop::is_gui(file);
    #[cfg(not(all(feature = "desktop", windows)))]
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
pub(crate) fn executable_candidate(candidate: &std::path::Path) -> Option<String> {
    executable_candidate_matching(candidate, |_| true)
}
pub(crate) fn executable_candidate_matching(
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
