//! ZCode Desktop v4 for Windows and macOS ships a private Electron/Node agent bundle.
//! Only use a complete installation for the unmodified built-in agent.
use crate::types::Agent;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tokio::process::Command;

const GUIDE: &str = "ZCode 桌面版内置组件不可用。请打开安装管理，选择 ZCode → 官方源码构建，检查独立 CLI 安装计划。";

pub(crate) fn default_agent(a: &Agent) -> bool {
    a.id == "zcode"
        && a.protocol == "zcode"
        && a.command == "zcode"
        && a.args == ["app-server"]
        && a.instance_id.is_none()
}

struct Bundle {
    exe: String,
    entry: String,
    config: String,
}

#[cfg(windows)]
const EXE: &str = "ZCode.exe";
#[cfg(windows)]
const RESOURCES: &str = "resources";
#[cfg(windows)]
const PLATFORMS: [&str; 2] = ["win32-x64", "win32-arm64"];

#[cfg(target_os = "macos")]
const EXE: &str = "Contents/MacOS/ZCode";
#[cfg(target_os = "macos")]
const RESOURCES: &str = "Contents/Resources";
#[cfg(target_os = "macos")]
const PLATFORMS: [&str; 2] = ["darwin-x64", "darwin-arm64"];

#[cfg(target_os = "macos")]
fn roots() -> impl Iterator<Item = PathBuf> {
    crate::user_home::directory()
        .ok()
        .map(|home| home.join("Applications/ZCode.app"))
        .into_iter()
        .chain([PathBuf::from("/Applications/ZCode.app")])
}

#[cfg(windows)]
fn roots() -> impl Iterator<Item = PathBuf> {
    [
        std::env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join("Programs/ZCode")),
        std::env::var_os("ProgramFiles").map(|p| PathBuf::from(p).join("ZCode")),
    ]
    .into_iter()
    .flatten()
    .filter(|p| p.is_absolute())
}

fn runnable(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(windows)]
    path.is_file()
}

// Re-read the bundle contract at launch too. An updater may have replaced
// the app since detection. Never execute a path taken from its metadata.
fn bundle(root: &Path) -> Option<Bundle> {
    let root = dunce::canonicalize(root).ok()?;
    let file = |name: &str| {
        let path = root.join(name);
        (path.is_file() && dunce::canonicalize(&path).ok()? == path).then_some(path)
    };
    let exe = file(EXE)?;
    if !runnable(&exe) {
        return None;
    }
    let resource = |name: &str| file(&format!("{RESOURCES}/{name}"));
    resource("app.asar")?;
    let meta = resource("glm/.node-bundle-meta.json")?;
    if meta.metadata().ok()?.len() > 4096 {
        return None;
    }
    let info: Value = serde_json::from_slice(&std::fs::read(meta).ok()?).ok()?;
    if info["runtime"] != "electron-node"
        || info["entry"] != "zcode.cjs"
        || !PLATFORMS.contains(&info["platform"].as_str()?)
    {
        return None;
    }
    Some(Bundle {
        exe: exe.to_str()?.into(),
        entry: resource("glm/zcode.cjs")?.to_str()?.into(),
        config: resource("config/provider/zcode-builtin.json")?
            .to_str()?
            .into(),
    })
}

// Reject the GUI while searching PATHEXT so a sibling CLI can still win.
pub(crate) fn standalone(path: &str) -> Option<String> {
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| {
            crate::agent_launch_path::executable_candidate_matching(&dir.join("zcode"), |file| {
                runnable(file) && !desktop_exe(&file.to_string_lossy())
            })
        })
}

#[cfg(target_os = "macos")]
fn desktop_exe(path: &str) -> bool {
    // A symlink on PATH may point to the GUI even when the agent is missing.
    let Ok(p) = dunce::canonicalize(path) else {
        return true;
    };
    p.parent()
        .is_some_and(|dir| dir.ends_with("Contents/MacOS"))
}

#[cfg(windows)]
fn desktop_exe(path: &str) -> bool {
    let p = Path::new(path);
    p.file_name()
        .is_some_and(|f| f.eq_ignore_ascii_case("ZCode.exe"))
        && p.parent()
            .is_some_and(|dir| dir.join("resources/app.asar").is_file())
}

fn locate() -> Result<Option<Bundle>, String> {
    let mut seen = false;
    for root in roots() {
        if root.join(EXE).is_file() {
            seen = true;
            if let Some(b) = bundle(&root) {
                return Ok(Some(b));
            }
        }
    }
    if seen {
        Err(GUIDE.into())
    } else {
        Ok(None)
    }
}

impl Bundle {
    fn apply(self, a: &mut Agent) {
        a.command = self.exe;
        a.args.insert(0, self.entry);
        a.env.insert("ELECTRON_RUN_AS_NODE".into(), "1".into());
        a.env
            .insert("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE".into(), self.config);
    }
}

pub(crate) fn prepare(a: &mut Agent) -> Result<(), String> {
    locate()?.ok_or(GUIDE)?.apply(a);
    Ok(())
}

pub(crate) async fn detect() -> Value {
    let failed = || json!({"id":"zcode","installed":false,"desktopBundle":true,"detail":GUIDE});
    let b = match locate() {
        Ok(Some(b)) => b,
        Ok(None) => return json!({"id":"zcode","installed":false}),
        Err(_) => return failed(),
    };
    let mut c = Command::new(&b.exe);
    c.arg(&b.entry)
        .arg("--version")
        .env("ELECTRON_RUN_AS_NODE", "1")
        .env("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE", &b.config)
        .env_remove("NODE_OPTIONS");
    // The first launch of a newly installed or updated macOS app can exceed
    // the usual seven seconds. Keep the subprocess bounded on both platforms.
    let seconds = if cfg!(target_os = "macos") { 20 } else { 7 };
    let Ok(out) = crate::cli_process::output(&mut c, std::time::Duration::from_secs(seconds)).await
    else {
        return failed();
    };
    let version = String::from_utf8_lossy(&out.stdout);
    let version = version.trim();
    if !out.status.success()
        || version.is_empty()
        || version.len() > 80
        || version.contains(char::is_control)
    {
        return failed();
    }
    json!({
        "id":"zcode", "installed":true, "desktopBundle":true,
        "version":format!("ZCode 桌面版 · 内置 Agent {version}"),
        "readiness":"unknown",
        "detail":"已找到桌面版内置 Agent。请在 ZCode 中确认账号和模型可用，首次对话将验证连接。也可单独安装 CLI。"
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn windows_zcode_gui_does_not_mask_a_sibling_cli() {
        let tmp = crate::data_paths::scratch(&format!("zcode-{}", uuid::Uuid::new_v4())).unwrap();
        let gui = tmp.path().join("桌面 安装");
        let other = tmp.path().join("second");
        std::fs::create_dir_all(gui.join(RESOURCES)).unwrap();
        std::fs::create_dir(&other).unwrap();
        std::fs::write(gui.join(EXE), "").unwrap();
        std::fs::write(gui.join("resources/app.asar"), "").unwrap();
        let sibling = gui.join("zcode.cmd");
        let later = other.join("zcode.cmd");
        let path = std::env::join_paths([&gui, &other]).unwrap();
        let selected = || {
            crate::resolve_command("zcode", path.to_str().unwrap())
                .map(|file| dunce::canonicalize(file).unwrap())
        };
        assert_eq!(selected(), None);
        std::fs::write(&later, "").unwrap();
        assert_eq!(selected(), Some(dunce::canonicalize(&later).unwrap()));
        std::fs::write(&sibling, "").unwrap();
        assert_eq!(selected(), Some(dunce::canonicalize(&sibling).unwrap()));
    }

    #[test]
    fn only_default_zcode_can_use_desktop() {
        let mut a: Agent = serde_json::from_value(json!({"id":"zcode","protocol":"zcode","command":"zcode","args":["app-server"],"name":"ZCode"})).unwrap();
        assert!(default_agent(&a));
        a.command = "C:\\custom\\zcode.cmd".into();
        assert!(!default_agent(&a));
        a.command = "zcode".into();
        a.args.push("--other".into());
        assert!(!default_agent(&a));
        a.args.pop();
        a.protocol = "acp".into();
        assert!(!default_agent(&a));
    }

    #[test]
    fn incomplete_or_wrong_runtime_is_not_a_cli() {
        let tmp = crate::data_paths::scratch(&format!("zcode-{}", uuid::Uuid::new_v4())).unwrap();
        let root = tmp.path().join("桌面 安装");
        let resources = root.join(RESOURCES);
        let exe = root.join(EXE);
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::create_dir_all(resources.join("glm")).unwrap();
        std::fs::create_dir_all(resources.join("config/provider")).unwrap();
        std::fs::write(&exe, "").unwrap();
        for name in ["app.asar", "glm/zcode.cjs"] {
            std::fs::write(resources.join(name), "").unwrap();
        }
        assert!(desktop_exe(root.join(EXE).to_str().unwrap()));
        let other = tmp.path().join("independent CLI");
        std::fs::create_dir(&other).unwrap();
        let cli = other.join(if cfg!(windows) { "zcode.cmd" } else { "zcode" });
        std::fs::write(&cli, "").unwrap();
        #[cfg(windows)]
        let gui = root.clone();
        #[cfg(target_os = "macos")]
        let gui = {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let gui = tmp.path().join("bin");
            std::fs::create_dir(&gui).unwrap();
            symlink(&exe, gui.join("zcode")).unwrap();
            assert!(standalone(other.to_str().unwrap()).is_none());
            for path in [&cli, &exe] {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            gui
        };
        let search = std::env::join_paths([&gui, &other]).unwrap();
        assert!(crate::resolve_command("zcode", gui.to_str().unwrap()).is_none());
        let selected = crate::resolve_command("zcode", search.to_str().unwrap()).unwrap();
        assert_eq!(
            dunce::canonicalize(selected).unwrap(),
            dunce::canonicalize(cli).unwrap()
        );
        let meta = resources.join("glm/.node-bundle-meta.json");
        let info = json!({"runtime":"electron-node","entry":"zcode.cjs","platform":PLATFORMS[0]});
        std::fs::write(&meta, info.to_string()).unwrap();
        assert!(bundle(&root).is_none());
        std::fs::write(resources.join("config/provider/zcode-builtin.json"), "{}").unwrap();
        let mut agent: Agent = serde_json::from_value(json!({"id":"zcode","protocol":"zcode","command":"zcode","args":["app-server"],"name":"ZCode"})).unwrap();
        bundle(&root).unwrap().apply(&mut agent);
        assert!(desktop_exe(&agent.command));
        assert_eq!(agent.args.len(), 2);
        assert!(Path::new(&agent.args[0]).ends_with("glm/zcode.cjs"));
        assert_eq!(agent.args[1], "app-server");
        assert_eq!(agent.env["ELECTRON_RUN_AS_NODE"], "1");
        assert!(Path::new(&agent.env["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"]).is_file());
        // Simulate an in-place upgrade without caching a stale positive or negative.
        let mut update = info.clone();
        update["platform"] = json!(PLATFORMS[1]);
        update["version"] = json!("next");
        std::fs::write(&meta, update.to_string()).unwrap();
        assert!(bundle(&root).is_some());
        for (key, val) in [
            ("runtime", "other"),
            ("platform", "unknown"),
            ("entry", "../other.cjs"),
        ] {
            let mut incompatible = update.clone();
            incompatible[key] = json!(val);
            std::fs::write(&meta, incompatible.to_string()).unwrap();
            assert!(bundle(&root).is_none());
        }
        std::fs::write(&meta, "{").unwrap();
        assert!(bundle(&root).is_none());
        std::fs::write(&meta, info.to_string()).unwrap();
        assert!(bundle(&root).is_some());
    }
}
