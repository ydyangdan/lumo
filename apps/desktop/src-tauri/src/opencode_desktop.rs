//! OpenCode Desktop's native Windows installer (2.6+) ships its own ACP
//! binary beside the GUI. Never add that directory to PATH or install state.
use crate::{cli_catalog::Probe, types::Agent};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

const GUIDE: &str = "请更新 OpenCode 桌面版，或在安装管理中安装独立 OpenCode CLI。";

pub(crate) fn default_agent(a: &Agent) -> bool {
    a.id == "opencode"
        && a.command == "opencode"
        && a.protocol == "acp"
        && a.args == ["acp"]
        && a.instance_id.is_none()
        && a.env.is_empty()
        && a.a2a.is_none()
}

// A legacy Electron GUI can shadow a CLI in the same or a later PATH directory.
pub(crate) fn is_gui(p: &Path) -> bool {
    p.extension().is_some_and(|s| s.eq_ignore_ascii_case("exe"))
        && p.parent()
            .is_some_and(|dir| dir.join("resources/app.asar").is_file())
}

struct Bundle {
    program: String,
    version: String,
}

fn root() -> Option<PathBuf> {
    dirs::data_local_dir()
        .filter(|p| p.is_absolute())
        .map(|p| p.join("Programs/ai.opencode.desktop"))
}

// Re-evaluate the stable install on every launch, including after updates.
// Never execute a path from the installer JSON or a versioned staging cache.
fn bundle(dir: &Path) -> Option<Bundle> {
    let base = dunce::canonicalize(dir.parent()?)
        .ok()?
        .join("ai.opencode.desktop");
    if dunce::canonicalize(dir).ok()? != base {
        return None;
    }
    let file = |name: &str| {
        let p = base.join(name);
        (p.is_file() && dunce::canonicalize(&p).ok()? == p).then_some(p)
    };
    let small = |name: &str, max: u64| {
        let p = file(name)?;
        if p.metadata().ok()?.len() > max {
            return None;
        }
        fs::read_to_string(p).ok()
    };
    file("opencode-desktop.exe")?;
    file("opencode-desktop.dll")?;
    let info: Value = serde_json::from_str(&small("install.json", 4096)?).ok()?;
    if info["app_id"] != "ai.opencode.desktop"
        || info["app"] != "opencode"
        || info["artifact"] != "desktop"
        || info["channel"] != "stable"
    {
        return None;
    }
    let version = semver::Version::parse(small("opencode-cli.version", 80)?.trim()).ok()?;
    Some(Bundle {
        program: file("opencode-cli.exe")?.to_str()?.to_owned(),
        version: version.to_string(),
    })
}

fn resolve(search: &str, dir: Option<&Path>) -> Option<String> {
    crate::resolve_command("opencode", search).or_else(|| dir.and_then(bundle).map(|b| b.program))
}

pub(crate) fn command(search: &str) -> Result<String, String> {
    resolve(search, root().as_deref()).ok_or_else(|| GUIDE.into())
}

pub(crate) async fn detect(search: &str) -> Value {
    let Some(dir) = root().filter(|d| d.join("opencode-desktop.exe").is_file()) else {
        return json!({"id":"opencode","installed":false});
    };
    let unavailable =
        || json!({"id":"opencode","installed":false,"desktopBundle":true,"detail":GUIDE});
    let Some(b) = bundle(&dir) else {
        return unavailable();
    };
    let result = crate::cli_install::probe::verify(
        &b.program,
        search,
        &Probe::AcpSubcommand,
        &Default::default(),
        None,
    )
    .await;
    if result.as_deref().ok() != Some(b.version.as_str()) {
        return unavailable();
    }
    json!({"id":"opencode","installed":true,"desktopBundle":true,
        "path":b.program,"version":b.version,"readiness":"unknown"})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent() -> Agent {
        serde_json::from_value(json!({"id":"opencode","name":"OpenCode","command":"opencode","args":["acp"],"protocol":"acp"})).unwrap()
    }

    #[test]
    fn only_unmodified_builtin_can_use_the_private_binary() {
        assert!(default_agent(&agent()));
        let custom: [fn(&mut Agent); 6] = [
            |a| a.id = "custom".into(),
            |a| a.protocol = "claude".into(),
            |a| a.command = "C:\\custom\\opencode.cmd".into(),
            |a| a.args.push("--extra".into()),
            |a| {
                a.env.insert("OPENCODE_CONFIG".into(), "custom".into());
            },
            |a| a.instance_id = Some("named".into()),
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
        let dir = std::env::temp_dir().join(format!("OpenCode 桌面 & {}", uuid::Uuid::new_v4()));
        let root = dir.join("ai.opencode.desktop");
        fs::create_dir_all(&root).unwrap();
        for name in [
            "opencode-desktop.exe",
            "opencode-desktop.dll",
            "opencode-cli.exe",
        ] {
            fs::write(root.join(name), b"fixture").unwrap();
        }
        fs::write(root.join("opencode-cli.version"), "2.6.7\r\n").unwrap();
        fs::write(root.join("install.json"),json!({"app":"opencode","app_id":"ai.opencode.desktop","artifact":"desktop","channel":"stable","root":"C:/untrusted"}).to_string()).unwrap();
        Fixture(dir)
    }

    #[test]
    fn rechecks_layout_and_version_after_desktop_updates() {
        let f = fixture();
        let root = f.0.join("ai.opencode.desktop");
        let bin = root.join("opencode-cli.exe");
        let first = bundle(&root).unwrap();
        assert_eq!(
            PathBuf::from(first.program),
            dunce::canonicalize(&bin).unwrap()
        );
        assert_eq!(first.version, "2.6.7");
        fs::write(root.join("opencode-cli.version"), "2.7.0").unwrap();
        assert_eq!(bundle(&root).unwrap().version, "2.7.0");
        for file in [
            "opencode-cli.exe",
            "opencode-desktop.exe",
            "opencode-desktop.dll",
            "opencode-cli.version",
            "install.json",
        ] {
            let p = root.join(file);
            let data = fs::read(&p).unwrap();
            fs::remove_file(&p).unwrap();
            assert!(bundle(&root).is_none(), "{file}");
            fs::write(p, data).unwrap();
        }
        fs::write(root.join("opencode-cli.version"), "../x.exe").unwrap();
        assert!(bundle(&root).is_none());
        fs::write(root.join("opencode-cli.version"), "2.6.7").unwrap();
        for body in [
            "{}",
            "not-json",
            r#"{"app":"opencode","app_id":"ai.opencode.desktop","artifact":"desktop","channel":"dev"}"#,
        ] {
            fs::write(root.join("install.json"), body).unwrap();
            assert!(bundle(&root).is_none());
        }
    }

    #[test]
    fn gui_does_not_hide_a_cli_shim_in_the_same_directory() {
        let f = fixture();
        let first = f.0.join("first");
        let later = f.0.join("later");
        fs::create_dir_all(first.join("resources")).unwrap();
        fs::create_dir_all(&later).unwrap();
        let gui = first.join("opencode.exe");
        let shim = first.join("opencode.cmd");
        fs::write(first.join("resources/app.asar"), b"").unwrap();
        fs::write(&gui, b"").unwrap();
        fs::write(&shim, b"").unwrap();
        fs::write(later.join("opencode.exe"), b"").unwrap();

        let search = std::env::join_paths([&first, &later]).unwrap();
        for path in [first.to_str().unwrap(), search.to_str().unwrap()] {
            let found = crate::resolve_command("opencode", path).unwrap();
            assert_eq!(
                dunce::canonicalize(found).unwrap(),
                dunce::canonicalize(&shim).unwrap()
            );
        }
        let explicit = gui.to_str().unwrap();
        assert_eq!(
            crate::resolve_command(explicit, first.to_str().unwrap()).as_deref(),
            Some(explicit)
        );
    }

    #[test]
    fn standalone_precedes_desktop_and_gui_cannot_shadow_it() {
        let f = fixture();
        let root = f.0.join("ai.opencode.desktop");
        let gui = f.0.join("gui");
        let cli = f.0.join("standalone");
        fs::create_dir_all(gui.join("resources")).unwrap();
        fs::create_dir_all(&cli).unwrap();
        fs::write(gui.join("resources/app.asar"), b"").unwrap();
        fs::write(gui.join("OpenCode.exe"), b"").unwrap();
        let wrapper = cli.join("opencode.cmd");
        fs::write(&wrapper, b"").unwrap();
        let search = std::env::join_paths([&gui, &cli])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            dunce::canonicalize(resolve(&search, Some(&root)).unwrap()).unwrap(),
            dunce::canonicalize(&wrapper).unwrap()
        );
        fs::remove_file(wrapper).unwrap();
        assert!(crate::resolve_command("opencode", &search).is_none());
        assert!(resolve(&search, None).is_none());
        assert_eq!(
            resolve(&search, Some(&root)).unwrap(),
            bundle(&root).unwrap().program
        );
    }
}
