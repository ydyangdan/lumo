//! Qwen Code Desktop's current-user NSIS package bundles a private Node and CLI.
//! Only the built-in ACP agent may use it. It stays out of installation inventory.
use crate::{cli_catalog::Probe, types::Agent};
use serde_json::{json, Value};
use std::{fs, path::Path};

const DESKTOP: &str = "Qwen Code Desktop";
const GUIDE: &str =
    "Qwen Code 桌面版的内置 CLI 不可用。请更新桌面版后重新检测，或安装独立 Qwen Code CLI。";
const RETRY: &str = "Qwen Code 桌面版检测超时。首次启动可能较慢，请稍后重新检测。";

pub(crate) fn default_agent(a: &Agent) -> bool {
    a.id == "qwen"
        && a.command == "qwen"
        && a.protocol == "acp"
        && a.args == ["--acp"]
        && a.instance_id.is_none()
        && a.env.is_empty()
        && a.a2a.is_none()
}

#[derive(PartialEq)]
struct Bundle {
    program: String,
    version: String,
    modified: Vec<std::time::SystemTime>,
}

// Automatic selection is synchronous. Reuse a successful handshake only while
// the installed runtime is unchanged, without starting Node for every role.
#[derive(Default)]
struct Verification {
    generation: u64,
    verified: Option<Bundle>,
}

impl Verification {
    fn begin(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    fn finish(&mut self, generation: u64, verified: Option<Bundle>) {
        // Account management and startup can trigger overlapping probes.
        if self.generation == generation {
            self.verified = verified;
        }
    }
}

fn verification() -> std::sync::MutexGuard<'static, Verification> {
    use std::sync::{LazyLock, Mutex};
    static STATE: LazyLock<Mutex<Verification>> = LazyLock::new(Default::default);
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

fn bundle(local: &Path) -> Option<Bundle> {
    // Resolve only the fixed installation layout. Neither the manifest nor the
    // desktop updater can supply paths to executables in another directory.
    if !local.is_absolute() {
        return None;
    }
    let desktop = dunce::canonicalize(local).ok()?.join(DESKTOP);
    let mut modified = Vec::new();
    let mut file = |path: &Path| {
        let metadata = fs::metadata(path).ok()?;
        modified.push(metadata.modified().ok()?);
        (metadata.is_file() && metadata.len() > 0 && dunce::canonicalize(path).ok()? == path)
            .then_some(metadata.len())
    };
    file(&desktop.join("qwen-code-desktop.exe"))?;
    let runtime = desktop.join("runtime").join("qwen-code");
    let mut small = |name: &str| -> Option<Value> {
        let path = runtime.join(name);
        if file(&path)? > 16 * 1024 {
            return None;
        }
        serde_json::from_slice(&fs::read(path).ok()?).ok()
    };
    let manifest = small("manifest.json")?;
    let package = small("lib/package.json")?;
    if manifest["name"] != "@qwen-code/qwen-code"
        || manifest["target"] != "win32-x64"
        || package["name"] != manifest["name"]
        || package["version"] != manifest["qwenCodeVersion"]
        || package["bin"]["qwen"] != "cli-entry.js"
    {
        return None;
    }
    let version = semver::Version::parse(manifest["qwenCodeVersion"].as_str()?).ok()?;
    for name in ["node/node.exe", "lib/cli-entry.js", "lib/cli.js"] {
        file(&runtime.join(name))?;
    }
    let launcher = runtime.join("bin").join("qwen.cmd");
    file(&launcher)?;
    Some(Bundle {
        program: launcher.to_str()?.to_owned(),
        version: version.to_string(),
        modified,
    })
}

fn resolve(search: &str, local: Option<&Path>) -> Option<String> {
    crate::resolve_command("qwen", search).or_else(|| local.and_then(bundle).map(|b| b.program))
}

pub(crate) fn command(search: &str) -> Result<String, String> {
    resolve(search, dirs::data_local_dir().as_deref()).ok_or_else(|| GUIDE.into())
}

pub(crate) fn launchable(search: &str) -> bool {
    launchable_in(search, dirs::data_local_dir().as_deref())
}

fn launchable_in(search: &str, local: Option<&Path>) -> bool {
    crate::resolve_command("qwen", search).is_some()
        || local
            .and_then(bundle)
            .is_some_and(|current| verification().verified.as_ref() == Some(&current))
}

pub(crate) async fn detect(search: &str) -> Value {
    detect_in(search, dirs::data_local_dir().as_deref()).await
}

async fn detect_in(search: &str, local: Option<&Path>) -> Value {
    let generation = verification().begin();
    let (detection, verified) = probe(search, local).await;
    verification().finish(generation, verified);
    detection
}

fn unavailable(error: Option<&str>) -> (Value, Option<Bundle>) {
    let detail = match error {
        Some(crate::cli_install::probe::TIMEOUT_ERROR) => RETRY,
        _ => GUIDE,
    };
    (
        json!({"id":"qwen","installed":false,"desktopBundle":true,"detail":detail}),
        None,
    )
}

async fn probe(search: &str, local: Option<&Path>) -> (Value, Option<Bundle>) {
    let Some(local) = local.filter(|p| p.join(DESKTOP).join("qwen-code-desktop.exe").is_file())
    else {
        return (json!({"id":"qwen","installed":false}), None);
    };
    let Some(b) = bundle(local) else {
        return unavailable(None);
    };
    // The ACP handshake checks the runtime without opening a session or signing in.
    let result = crate::cli_install::probe::verify(
        &b.program,
        search,
        &Probe::AcpFlag,
        &Default::default(),
        None,
    )
    .await;
    if result.as_deref().ok() != Some(b.version.as_str()) || bundle(local).as_ref() != Some(&b) {
        return unavailable(result.as_ref().err().map(String::as_str));
    }
    let detected = json!({"id":"qwen","installed":true,"desktopBundle":true,
        "path":b.program,"version":b.version,"readiness":"unknown",
        "detail":"已检测到 Qwen Code 桌面版内置 CLI。如需配置模型，请在「账号」的认证详情中打开登录菜单。"});
    (detected, Some(b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn only_the_builtin_qwen_acp_command_uses_the_bundle() {
        let agent = || {
            serde_json::from_value::<Agent>(json!({
            "id":"qwen", "name":"Qwen Code", "command":"qwen", "args":["--acp"], "protocol":"acp"
        })).unwrap()
        };
        assert!(default_agent(&agent()));
        let custom: [fn(&mut Agent); 6] = [
            |a| a.id = "custom".into(),
            |a| a.command = r"C:\custom\qwen.cmd".into(),
            |a| a.protocol = "claude".into(),
            |a| a.args.push("--extra".into()),
            |a| a.instance_id = Some("other".into()),
            |a| {
                a.env.insert("QWEN_HOME".into(), "other".into());
            },
        ];
        for change in custom {
            let mut a = agent();
            change(&mut a);
            assert!(!default_agent(&a));
        }
    }

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fixture() -> Fixture {
        let f = Fixture(std::env::temp_dir().join(format!("Qwen 桌面 {}", uuid::Uuid::new_v4())));
        let root = f.0.join(DESKTOP);
        let runtime = root.join("runtime/qwen-code");
        for subdir in ["bin", "lib", "node"] {
            fs::create_dir_all(runtime.join(subdir)).unwrap();
        }
        fs::write(root.join("qwen-code-desktop.exe"), "fixture").unwrap();
        for file in ["node/node.exe", "lib/cli-entry.js", "lib/cli.js"] {
            fs::write(runtime.join(file), "fixture").unwrap();
        }
        fs::write(
            runtime.join("manifest.json"),
            r#"{"name":"@qwen-code/qwen-code","target":"win32-x64","qwenCodeVersion":"0.32.0"}"#,
        )
        .unwrap();
        fs::write(
            runtime.join("lib/package.json"),
            r#"{"name":"@qwen-code/qwen-code","version":"0.32.0","bin":{"qwen":"cli-entry.js"}}"#,
        )
        .unwrap();
        fs::write(runtime.join("bin/qwen.cmd"), concat!(
            "@echo off\r\nif not \"%~1\"==\"--acp\" exit /b 2\r\nset /p req=\r\n",
            r#"echo {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"version":"0.32.0"}}}"#,
            "\r\n"
        )).unwrap();
        f
    }

    #[test]
    fn standalone_wins_and_incomplete_desktop_updates_are_rejected() {
        let f = fixture();
        let local = &f.0;
        let search = local.to_str().unwrap();
        let runtime = local.join(DESKTOP).join("runtime/qwen-code");
        let standalone = local.join("qwen.cmd");
        fs::write(&standalone, "fixture").unwrap();
        assert!(launchable_in(search, Some(local)));
        assert_eq!(
            dunce::canonicalize(resolve(search, Some(local)).unwrap()).unwrap(),
            dunce::canonicalize(&standalone).unwrap()
        );
        fs::remove_file(standalone).unwrap();
        assert!(crate::resolve_command("qwen", search).is_none());
        assert_eq!(
            PathBuf::from(resolve(search, Some(local)).unwrap()),
            dunce::canonicalize(runtime.join("bin/qwen.cmd")).unwrap()
        );
        for file in [
            "node/node.exe",
            "lib/cli-entry.js",
            "lib/cli.js",
            "bin/qwen.cmd",
            "manifest.json",
            "lib/package.json",
        ] {
            let path = runtime.join(file);
            let data = fs::read(&path).unwrap();
            fs::remove_file(&path).unwrap();
            assert!(resolve(search, Some(local)).is_none(), "{file}");
            fs::write(path, data).unwrap();
        }
        fs::write(
            runtime.join("lib/package.json"),
            r#"{"name":"@qwen-code/qwen-code","version":"0.32.1","bin":{"qwen":"cli-entry.js"}}"#,
        )
        .unwrap();
        assert!(bundle(local).is_none());
    }

    #[test]
    fn slow_desktop_startup_suggests_retry_without_claiming_availability() {
        let (slow, verified) = unavailable(Some(crate::cli_install::probe::TIMEOUT_ERROR));
        assert_eq!(slow["installed"], false);
        assert_eq!(slow["desktopBundle"], true);
        assert_eq!(slow["detail"], RETRY);
        assert!(verified.is_none());
        assert_eq!(unavailable(Some("invalid handshake")).0["detail"], GUIDE);
    }

    #[test]
    fn only_the_latest_probe_can_change_role_availability() {
        let f = fixture();
        let mut state = Verification::default();
        let first = state.begin();
        state.finish(first, bundle(&f.0));
        let slow = state.begin();
        let latest = state.begin();
        assert!(state.verified.is_some());
        state.finish(latest, None);
        state.finish(slow, bundle(&f.0));
        assert!(state.verified.is_none());
        let retry = state.begin();
        state.finish(retry, bundle(&f.0));
        state.finish(latest, None);
        assert!(state.verified.is_some());
    }

    #[tokio::test]
    async fn probe_requires_matching_acp_version_and_never_implies_sign_in() {
        let f = fixture();
        let search = f.0.to_str().unwrap();
        assert!(!launchable_in(search, Some(&f.0)));
        let result = detect_in(search, Some(&f.0)).await;
        assert_eq!(result["installed"], true, "{result}");
        assert!(launchable_in(search, Some(&f.0)));
        assert_eq!(result["desktopBundle"], true);
        assert_eq!(result["readiness"], "unknown");
        assert_eq!(result["version"], "0.32.0");
        let shim = f.0.join(DESKTOP).join("runtime/qwen-code/bin/qwen.cmd");
        let updated = fs::read_to_string(&shim)
            .unwrap()
            .replace("0.32.0", "0.32.1");
        fs::write(&shim, updated).unwrap();
        assert!(!launchable_in(search, Some(&f.0)));
        let failed = detect_in(search, Some(&f.0)).await;
        assert_eq!(failed["installed"], false);
        assert!(!launchable_in(search, Some(&f.0)));
        assert_eq!(failed["detail"], GUIDE);
        let restored = fs::read_to_string(&shim)
            .unwrap()
            .replace("0.32.1", "0.32.0");
        fs::write(shim, restored).unwrap();
        assert_eq!(detect_in(search, Some(&f.0)).await["installed"], true);
        assert!(launchable_in(search, Some(&f.0)));
        assert_eq!(
            detect_in(search, None).await,
            json!({"id":"qwen","installed":false})
        );
        assert!(!launchable_in(search, Some(&f.0)));
    }
}
