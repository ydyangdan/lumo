//! A pinned official Node distribution owned by one CLI generation. No machine
//! PATH changes, shared mutable runtime, or administrator installation.
use super::*;

pub(super) const DIRECTORY: &str = ".lumo-node";
pub(super) const LAUNCHERS: &str = ".lumo-bin";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: String,
    sha256: BTreeMap<String, String>,
}

fn resolve(minimum: Option<&str>, os: &str, arch: &str) -> Result<archive::Resolved, String> {
    let manifest: Manifest =
        serde_json::from_str(include_str!("../../resources/cli-node-runtime.json"))
            .map_err(|_| "Node.js 运行环境目录损坏")?;
    let version = semver::Version::parse(&manifest.version).map_err(|_| "Node.js 版本无效")?;
    if !version.pre.is_empty() || minimum.is_some_and(|m| !version_at_least(&manifest.version, m)) {
        return Err("此 Agent 需要更新的 Node.js，请更新 Lumo 或自行安装所需版本。".into());
    }
    let platform = match os {
        "macos" => "darwin",
        "windows" => "win",
        "linux" => "linux",
        _ => return Err("当前系统没有适配的 Node.js 运行环境".into()),
    };
    let architecture = match arch {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        _ => return Err("当前架构没有适配的 Node.js 运行环境".into()),
    };
    let prefix = format!("node-v{version}-{platform}-{architecture}");
    let extension = if os == "windows" { "zip" } else { "tar.gz" };
    let name = format!("{prefix}.{extension}");
    let sha = manifest
        .sha256
        .get(&name)
        .filter(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or("Node.js 运行环境缺少有效官方摘要")?;
    Ok(archive::Resolved {
        format: if os == "windows" {
            archive::Format::Zip
        } else {
            archive::Format::TarGz
        },
        version: version.to_string(),
        url: format!("https://nodejs.org/dist/v{version}/{name}"),
        sha256: Some(sha.clone()),
        size: None,
        prefix,
        entry: if os == "windows" {
            "node.exe"
        } else {
            "bin/node"
        }
        .into(),
        metadata_sha256: format!(
            "{:x}",
            Sha256::digest(include_bytes!("../../resources/cli-node-runtime.json"))
        ),
    })
}

// Both Node executables must report a full stable version, even when the
// catalog only specifies a major or minor minimum.
fn windows_node_matches(actual: &str, required: &str) -> bool {
    let actual = actual.strip_prefix('v').unwrap_or(actual);
    semver::Version::parse(actual).is_ok_and(|version| version.pre.is_empty())
        && version_at_least(actual, required)
}

// On Windows npm.cmd can prefer a sibling node.exe over the first Node
// on PATH. Ask the exact installer that will run view/install/rebuild.
async fn windows_npm(required: &str, path: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Versions {
        npm: String,
        node: String,
    }

    let npm = crate::resolve_command("npm", path)?;
    let mut command = Command::new(&npm);
    command
        .args(["version", "--json", "--no-update-notifier"])
        .current_dir(std::env::temp_dir())
        .env("PATH", path)
        .env("CI", "1")
        .env("NONINTERACTIVE", "1");
    let output = crate::cli_process::output(&mut command, Duration::from_secs(8))
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let versions: Versions = serde_json::from_slice(&output.stdout).ok()?;
    semver::Version::parse(&versions.npm).ok()?;
    windows_node_matches(&versions.node, required).then_some(npm)
}

pub(super) async fn prepare(
    minimum: Option<&str>,
    path: &str,
    plan: &mut Plan,
) -> Result<(), String> {
    // Keep an existing private installation private on updates, even if a
    // system Node has since appeared. A broken system runtime is a fallback
    // signal, not a reason to block a clean private installation.
    let was_private = plan
        .previous
        .as_ref()
        .is_some_and(|r| r.packages.contains_key("lumoNodeVersion"));
    let blocker_count = plan.blockers.len();
    if !was_private {
        if let Some(required) = minimum.filter(|_| cfg!(windows) && plan.system == "windows") {
            dependency_with_version_check("node", minimum, path, plan, windows_node_matches).await;
            if let Some(npm) = windows_npm(required, path).await {
                plan.dependencies.insert("npm".into(), npm);
            }
        } else {
            dependency("node", minimum, path, plan).await;
            dependency("npm", None, path, plan).await;
        }
        if plan.blockers.len() == blocker_count && plan.dependencies.contains_key("npm") {
            return Ok(());
        }
        plan.blockers.truncate(blocker_count);
        plan.dependencies.remove("node");
        plan.dependencies.remove("npm");
    }
    plan.node_runtime = Some(resolve(minimum, &plan.system, &plan.architecture)?);
    Ok(())
}

fn with_bin(directory: &Path, path: &str) -> Result<String, String> {
    std::env::join_paths(std::iter::once(directory.to_owned()).chain(std::env::split_paths(path)))
        .map(|s| s.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

pub(super) async fn install(
    runtime: &archive::Resolved,
    stage: &Path,
    root: &Path,
    path: &str,
    context: &Context,
    dependencies: &mut BTreeMap<String, String>,
) -> Result<String, String> {
    context.log(&format!("准备私有 Node.js {} 和 npm…", runtime.version))?;
    let scratch = stage.join(".lumo-node-download");
    tokio::fs::create_dir_all(&scratch)
        .await
        .map_err(|e| e.to_string())?;
    let directory = stage.join(DIRECTORY);
    archive::node_dependency(runtime, &scratch, root, &directory, context).await?;
    let (bin, node, npm, cli) = if cfg!(windows) {
        (
            directory.clone(),
            directory.join("node.exe"),
            directory.join("npm.cmd"),
            directory.join("node_modules/npm/bin/npm-cli.js"),
        )
    } else {
        let bin = directory.join("bin");
        for name in ["npm", "npx"] {
            write_executable(&bin.join(name), &format!(
                "#!/bin/sh\nexec \"$(/usr/bin/dirname \"$0\")/node\" \"$(/usr/bin/dirname \"$0\")/../lib/node_modules/npm/bin/{name}-cli.js\" \"$@\"\n"
            ))?;
        }
        if directory
            .join("lib/node_modules/corepack/dist/corepack.js")
            .is_file()
        {
            write_executable(&bin.join("corepack"), "#!/bin/sh\nexec \"$(/usr/bin/dirname \"$0\")/node\" \"$(/usr/bin/dirname \"$0\")/../lib/node_modules/corepack/dist/corepack.js\" \"$@\"\n")?;
        }
        (
            bin.clone(),
            bin.join("node"),
            bin.join("npm"),
            directory.join("lib/node_modules/npm/bin/npm-cli.js"),
        )
    };
    if !node.is_file() || !npm.is_file() || !cli.is_file() {
        return Err("Node.js 运行环境不完整，未激活此安装。".into());
    }
    let search = with_bin(&bin, path)?;
    let version = probe::verify(
        &node.to_string_lossy(),
        &search,
        &crate::cli_catalog::Probe::Version,
        &Default::default(),
        Some(context),
    )
    .await?;
    if version.trim().trim_start_matches('v') != runtime.version {
        return Err("Node.js 运行版本与安装计划不一致".into());
    }
    probe::verify(
        &npm.to_string_lossy(),
        &search,
        &crate::cli_catalog::Probe::Version,
        &Default::default(),
        Some(context),
    )
    .await?;
    dependencies.insert("node".into(), node.to_string_lossy().into_owned());
    dependencies.insert("npm".into(), npm.to_string_lossy().into_owned());
    tokio::fs::remove_dir_all(scratch)
        .await
        .map_err(|e| e.to_string())?;
    Ok(search)
}

fn write_executable(path: &Path, text: &str) -> Result<(), String> {
    std::fs::write(path, text).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(super) fn launchers(
    stage: &Path,
    bins: &[String],
    runtime_bins: &[String],
    os: &str,
) -> Result<(), String> {
    let directory = stage.join(LAUNCHERS);
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    for name in bins.iter().chain(runtime_bins) {
        // Names originate from the audited catalog, never from package output.
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return Err("Agent 启动入口名称无效".into());
        }
        let source = stage.join("node_modules/.bin");
        if os == "windows" {
            if !source.join(format!("{name}.cmd")).is_file() {
                continue;
            }
            write_executable(&directory.join(format!("{name}.cmd")), &format!(
                "@echo off\r\nsetlocal\r\nset \"PATH=%~dp0..\\{DIRECTORY};%~dp0..\\node_modules\\.bin;%PATH%\"\r\ncall \"%~dp0..\\node_modules\\.bin\\{name}.cmd\" %*\r\nexit /b %errorlevel%\r\n"
            ))?;
        } else {
            if !source.join(name).is_file() {
                continue;
            }
            write_executable(&directory.join(name), &format!(
                "#!/bin/sh\nLUMO_CLI_DIR=$(CDPATH= cd -- \"$(/usr/bin/dirname \"$0\")/..\" && pwd) || exit 1\nPATH=\"$LUMO_CLI_DIR/{DIRECTORY}/bin:$LUMO_CLI_DIR/node_modules/.bin:$PATH\"\nexport PATH\nexec \"$LUMO_CLI_DIR/node_modules/.bin/{name}\" \"$@\"\n"
            ))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
