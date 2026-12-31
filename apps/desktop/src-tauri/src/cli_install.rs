//! Host-owned installation plans. The renderer selects a catalog entry; it
//! never supplies executable commands. A reviewed digest binds the resolved
//! versions, script bytes, dependencies and previous installation generation.
mod archive;
pub(crate) mod generations;
mod homebrew;
mod metadata;
mod node_runtime;
use metadata::bytes;
pub(crate) mod probe;
mod runner;
mod source;
use runner::{run, run_with_environment, run_with_statuses};
mod vendor;
mod winget;
use crate::{
    cli_catalog::{installer_id, Catalog, Kind},
    host_store::fingerprint,
    installations::{Begin, Context, Phase, Target, TargetKind},
    storage,
};
#[cfg(feature = "desktop")]
use crate::Hub;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Installed {
    pub agent_id: String,
    pub method_id: String,
    pub generation: String,
    pub managed: bool,
    pub version: String,
    pub bins: Vec<String>,
    pub entry: Option<String>,
    pub packages: BTreeMap<String, String>,
    pub installed_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homebrew: Option<homebrew::Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winget: Option<winget::Receipt>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub agent_id: String,
    pub method_id: String,
    pub action: String,
    pub system: String,
    pub architecture: String,
    pub managed: bool,
    pub packages: BTreeMap<String, String>,
    pub script_hash: Option<String>,
    pub dependencies: BTreeMap<String, String>,
    pub blockers: Vec<String>,
    pub notice: String,
    pub previous: Option<Installed>,
    pub digest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    node_runtime: Option<archive::Resolved>,
    #[serde(skip_serializing_if = "Option::is_none")]
    homebrew: Option<homebrew::Snapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    winget: Option<winget::Snapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    archive: Option<archive::Resolved>,
    #[serde(skip)]
    script: Option<Vec<u8>>,
}
fn system() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}
fn agent_root(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !Catalog::bundled()?.agents.iter().any(|a| a.id == id) {
        return Err("未知 Agent".into());
    }
    Ok(root.join("cli").join(id))
}
pub fn installed(root: &Path, id: &str) -> Result<Option<Installed>, String> {
    let id = installer_id(id);
    let file = agent_root(root, id)?.join("current.json");
    if !file.exists() {
        return Ok(None);
    }
    let value: Installed =
        serde_json::from_slice(&std::fs::read(&file).map_err(|e| e.to_string())?)
            .map_err(|_| "CLI 安装记录损坏")?;
    let catalog = Catalog::bundled()?;
    let agent = catalog
        .agents
        .iter()
        .find(|a| a.id == id)
        .ok_or("未知 Agent")?;
    let method = agent
        .methods
        .iter()
        .find(|m| m.id == value.method_id)
        .ok_or("CLI 安装方式记录无效")?;
    if value.agent_id != id
        || !uuid::Uuid::parse_str(&value.generation)
            .is_ok_and(|v| v.to_string() == value.generation)
        || value.bins != agent.bins
        || value.entry != method.entry
        || (value.managed && method.managed_bin_directory_for(system()).is_none())
        || value
            .homebrew
            .as_ref()
            .is_some_and(|r| value.managed || !homebrew::valid(&r.snapshot, method))
        || value
            .winget
            .as_ref()
            .is_some_and(|r| value.managed || !winget::valid_receipt(r, method))
    {
        return Err("CLI 安装记录无效".into());
    }
    Ok(Some(value))
}
#[cfg(feature = "desktop")]
pub(crate) fn managed_hermes_profile(root: &Path, command: &str, path: &str) -> Option<PathBuf> {
    let record = installed(root, "hermes").ok()??;
    if !record.managed || record.method_id != "official-source" {
        return None;
    }
    let target = root.join("cli").join("hermes");
    let launcher = target
        .join("releases")
        .join(record.generation)
        .join("bin")
        .join(if cfg!(windows) { "hermes.cmd" } else { "hermes" });
    let selected = PathBuf::from(crate::resolve_command(command, path)?);
    if !selected.is_file() || !launcher.is_file() {
        return None;
    }
    // The Windows wrapper derives its profile from %~dp0. An alias in a
    // different directory need not use the installed wrapper's profile.
    #[cfg(windows)]
    let matches = std::path::absolute(&selected)
        .ok()?
        .as_os_str()
        .eq_ignore_ascii_case(std::path::absolute(&launcher).ok()?.as_os_str());
    // The Unix launcher exports a fixed profile, including through symlinks.
    #[cfg(not(windows))]
    let matches = dunce::canonicalize(&selected).ok()? == dunce::canonicalize(&launcher).ok()?;
    matches.then(|| target.join("profile"))
}

pub fn managed_path(root: &Path, base: &str) -> String {
    let mut paths = Vec::new();
    if let Ok(catalog) = Catalog::bundled() {
        for agent in catalog.agents {
            if let Ok(Some(record)) = installed(root, &agent.id) {
                if record.managed {
                    let generation = root
                        .join("cli")
                        .join(&agent.id)
                        .join("releases")
                        .join(&record.generation);
                    if let Some(method) = agent.methods.iter().find(|m| m.id == record.method_id) {
                        if let Some(bin) = method.managed_bin_directory_for(system()) {
                            if record.packages.contains_key("lumoNodeVersion") {
                                paths.push(generation.join(node_runtime::LAUNCHERS));
                            } else {
                                paths.push(generation.join(bin));
                            }
                        }
                    }
                }
            }
        }
    }
    paths.extend(std::env::split_paths(base));
    std::env::join_paths(paths)
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn version_at_least(actual: &str, required: &str) -> bool {
    // Disjoint Node.js ranges exclude unsupported intermediate releases.
    // Keep the numeric minimum check for existing catalog entries.
    if required.contains("||") {
        let Ok(version) = semver::Version::parse(actual.trim().trim_start_matches('v')) else {
            return false;
        };
        return required.split("||").any(|part| {
            semver::VersionReq::parse(part.trim()).is_ok_and(|range| range.matches(&version))
        });
    }
    let parse = |s: &str| {
        s.trim()
            .trim_start_matches('v')
            .split('.')
            .take(3)
            .map(|p| {
                p.chars()
                    .take_while(char::is_ascii_digit)
                    .collect::<String>()
                    .parse::<u32>()
                    .unwrap_or(0)
            })
            .chain(std::iter::repeat(0))
            .take(3)
            .collect::<Vec<_>>()
    };
    parse(actual) >= parse(required)
}
async fn activate_directory(stage: &Path, active: &Path) -> Result<(), String> {
    // Windows virus scanners and a just-exited native CLI can retain a short
    // sharing lock. Retry only those OS errors, with a fixed upper bound; the
    // authoritative current.json is untouched until this move has succeeded.
    // Allow about 4.8 seconds: real Node/npm shutdown locks can outlive the
    // previous 1.6-second window on Windows runners and user machines.
    const ATTEMPTS: u32 = 16;
    for attempt in 0..ATTEMPTS {
        match tokio::fs::rename(stage, active).await {
            Ok(()) => return Ok(()),
            Err(error) => {
                if cfg!(windows)
                    && matches!(error.raw_os_error(), Some(5 | 32 | 33))
                    && attempt + 1 < ATTEMPTS
                    && !active.exists()
                {
                    tokio::time::sleep(Duration::from_millis(25 * (1 << attempt.min(4)))).await;
                    continue;
                }
                return Err(format!("激活 CLI 安装目录失败：{error}；已保留旧版本。"));
            }
        }
    }
    unreachable!()
}
async fn dependency(name: &str, minimum: Option<&str>, path: &str, plan: &mut Plan) {
    dependency_with_version_check(name, minimum, path, plan, version_at_least).await
}
async fn dependency_with_version_check(
    name: &str,
    minimum: Option<&str>,
    path: &str,
    plan: &mut Plan,
    accepts: fn(&str, &str) -> bool,
) {
    let Some(program) = crate::resolve_command(name, path) else {
        plan.blockers.push(format!(
            "请先安装 {name}{}，然后重新检查。",
            minimum
                .map(|v| format!(" {v} 或更高版本"))
                .unwrap_or_default()
        ));
        return;
    };
    let mut command = Command::new(&program);
    command
        .args(dependency_version_args(name))
        // pnpm can select a different binary from the current project's
        // packageManager field. Check the resolved tool outside that
        // project; actual installation/build commands use their own stage.
        .current_dir(std::env::temp_dir())
        .env("PATH", path);
    match crate::cli_process::output(&mut command, Duration::from_secs(8)).await {
        Ok(output) if output.status.success() => {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            // Node/pnpm/bun print a bare version. git/brew versions are only
            // informational; no misleading numeric check on their text.
            if let Some(min) = minimum {
                if !accepts(&version, min) {
                    plan.blockers.push(format!(
                        "{name} 需要 {min} 或更高版本，当前为 {}。",
                        version.chars().take(80).collect::<String>()
                    ));
                }
            }
            plan.dependencies.insert(name.into(), program);
        }
        _ => plan
            .blockers
            .push(format!("{name} 无法启动，请检查运行依赖。")),
    }
}
fn dependency_version_args(name: &str) -> Vec<&'static str> {
    if name.eq_ignore_ascii_case("powershell.exe") {
        vec![
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$PSVersionTable.PSVersion.ToString()",
        ]
    } else {
        vec!["--version"]
    }
}
async fn prepare(
    root: &Path,
    path: &str,
    id: &str,
    method: &str,
    action: &str,
    os: &str,
    arch: &str,
) -> Result<Plan, String> {
    if !["install", "update", "remove"].contains(&action) {
        return Err("未知安装操作".into());
    }
    let catalog = Catalog::bundled()?;
    let (agent, m) = catalog.select(id, method, os, arch)?;
    let previous = installed(root, &agent.id)?;
    let managed = m.managed_bin_directory_for(os).is_some();
    let mut plan = Plan {
        agent_id: agent.id.clone(),
        method_id: method.into(),
        action: action.into(),
        system: os.into(),
        architecture: arch.into(),
        managed,
        packages: BTreeMap::new(),
        script_hash: None,
        dependencies: BTreeMap::new(),
        blockers: Vec::new(),
        notice: String::new(),
        previous,
        digest: String::new(),
        node_runtime: None,
        script: None,
        archive: None,
        homebrew: None,
        winget: None,
    };
    if os != system() || arch != std::env::consts::ARCH {
        plan.blockers.push(
            "所选系统或架构与当前电脑不同；请在对应系统中安装，WSL 与 Windows 安装互相独立。"
                .into(),
        );
    }
    if action != "install" && plan.previous.is_none() {
        return Err("没有此 Agent 的 Lumo 安装记录".into());
    }
    if let Some(old) = &plan.previous {
        if old.method_id != method {
            return Err("更新或卸载须使用原安装方式；如需更换，请先处理原安装。".into());
        }
    }
    if action == "remove" {
        if !plan.previous.as_ref().is_some_and(can_remove) {
            return Err("此安装由官方脚本或系统包管理器管理，请使用对应的官方卸载方式；Lumo 不会删除外部安装。".into());
        }
        if m.kind == Kind::Homebrew {
            dependency("brew", None, path, &mut plan).await;
            if let Some(program) = plan.dependencies.get("brew") {
                let current = homebrew::snapshot(program, path, m).await?;
                homebrew::check_remove(plan.previous.as_ref().unwrap(), &current)?;
                plan.homebrew = Some(current);
            }
            plan.notice="通过 Homebrew 卸载归属回执中的包及其保留版本，保留 Lumo 账号配置，不自动移除依赖。若包的版本、安装时间或前缀已被外部修改，则拒绝卸载。".into();
        } else if m.kind == Kind::Winget {
            prepare_winget(path, m, &mut plan).await?;
            if let Some(current) = &plan.winget {
                winget::check_remove(plan.previous.as_ref().unwrap(), current)?;
            }
            plan.notice="通过 WinGet 卸载归属记录对应的用户便携包，保留 Lumo 账号配置。不删除整个安装目录、不自动提权；外部修改过的版本、路径或文件将拒绝卸载。".into();
        } else {
            plan.notice="移除 Lumo 的启动入口，保留账号配置。有归属记录且无人使用的旧版本保留七天后由后台回收；运行中的版本和旧版无归属目录会保留。".into();
        }
    } else {
        match m.kind {
            Kind::VendorArchive => {
                plan.blockers.extend(archive::prerequisites(
                    m.archive_source.as_ref().ok_or("缺少官方压缩包解析器")?,
                    os,
                    arch,
                ));
                let resolved = archive::resolve(
                    m.archive_source.as_ref().ok_or("缺少官方压缩包解析器")?,
                    m.urls
                        .get(os)
                        .and_then(Option::as_deref)
                        .ok_or("缺少官方压缩包元数据")?,
                    os,
                    arch,
                )
                .await?;
                plan.packages
                    .insert("archiveVersion".into(), resolved.version.clone());
                plan.notice = if resolved.sha256.is_some() {
                    "下载官方独立压缩包并核对厂商 SHA-256，安全解压到独立目录；验证通过后才切换入口。可在 Lumo 中更新和卸载，不修改用户 Shell 或外部安装。"
                } else {
                    "按官方版本声明通过 HTTPS 下载独立压缩包；厂商未提供独立摘要，Lumo 记录实际 SHA-256，不将其当作厂商签名。安全解压和运行验证后才切换入口，可在 Lumo 中更新和卸载。"
                }.into();
                plan.archive = Some(resolved);
            }
            Kind::NodePackage | Kind::BunPackage => {
                if m.kind == Kind::NodePackage {
                    node_runtime::prepare(m.node.as_deref(), path, &mut plan).await?;
                } else {
                    dependency("bun", m.bun.as_deref(), path, &mut plan).await;
                }
                for package in &m.packages {
                    let tag = m.npm_dist_tag.as_deref().unwrap_or("latest");
                    let metadata: Value = serde_json::from_slice(
                        &bytes(
                            &format!(
                                "https://registry.npmjs.org/{}/{tag}",
                                package.replace('/', "%2f")
                            ),
                            2 * 1024 * 1024,
                        )
                        .await?,
                    )
                    .map_err(|_| "npm 返回了无效包元数据")?;
                    let version = metadata["version"]
                        .as_str()
                        .filter(|v| {
                            !v.is_empty()
                                && v.len() < 100
                                && v.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
                        })
                        .ok_or("官方包版本无效")?;
                    if metadata["name"] != *package {
                        return Err("npm 包身份与官方目录不一致".into());
                    }
                    plan.packages.insert(package.clone(), version.into());
                }
                plan.notice="安装到 Lumo 独立目录，不修改全局 npm 包。官方依赖的安装脚本将在本机执行。更新失败时保持原版本可用。".into();
                if let Some(runtime) = &plan.node_runtime {
                    plan.notice.push_str(&format!(
                        "\n将自动安装私有 Node.js {} 和 npm，仅供此 Agent 使用，不修改系统环境。",
                        runtime.version
                    ));
                }
            }
            Kind::VendorScript => {
                dependency(
                    if cfg!(windows) {
                        "powershell.exe"
                    } else {
                        "bash"
                    },
                    None,
                    path,
                    &mut plan,
                )
                .await;
                let script = vendor::download_script(
                    m.urls
                        .get(os)
                        .and_then(Option::as_deref)
                        .ok_or("缺少官方脚本")?,
                    m.fallback_urls.get(os).map(Vec::as_slice).unwrap_or(&[]),
                    os == "windows",
                )
                .await?;
                plan.script_hash = Some(format!("{:x}", Sha256::digest(&script)));
                plan.script = Some(script);
                plan.notice = if managed {
                    "官方脚本使用独立安装目录，不改写用户 PATH 或全局软件；验证通过后才切换入口，失败保留原版本，可在 Lumo 中更新和卸载。"
                } else {
                    "官方脚本会按厂商约定修改用户目录，并可能安装依赖。取消会停止安装进程，但脚本已完成的外部修改可能保留；卸载请使用官方方式。"
                }.into();
            }
            Kind::Homebrew => {
                dependency("brew", None, path, &mut plan).await;
                if let Some(program) = plan.dependencies.get("brew") {
                    plan.homebrew = Some(homebrew::snapshot(program, path, m).await?);
                }
                plan.notice="使用当前用户的 Homebrew，包和依赖由 Homebrew 管理。仅对由 Lumo 新安装且版本记录仍匹配的包提供卸载；已有安装不会被接管。取消后可能保留包管理器已完成的修改，不自动提权或清理依赖。".into();
                if action == "update" {
                    plan.notice.push_str("更新前先运行 brew update 刷新 Homebrew 和各软件源，再仅升级此 Agent；刷新失败会停止，不会将旧目录的无变化结果当作更新成功。");
                }
            }
            Kind::Winget => {
                prepare_winget(path, m, &mut plan).await?;
                plan.notice =
                    "使用官方 WinGet 来源，为当前用户安装便携包。已有安装不被接管；只有 Lumo 新装且归属记录匹配的包可在此卸载。取消后可能保留包管理器已完成的修改，请重新检测。"
                        .into();
            }
            Kind::SourceBuild => {
                source::prepare(m, path, &mut plan).await?;
            }
        }
        if let Some(note) = &m.notice {
            plan.notice.push('\n');
            plan.notice.push_str(note);
        }
    }
    plan.digest = fingerprint(&serde_json::to_value(&plan).map_err(|e| e.to_string())?);
    Ok(plan)
}
fn can_remove(record: &Installed) -> bool {
    record.managed
        || record.homebrew.as_ref().is_some_and(|r| r.owned)
        || record.winget.as_ref().is_some_and(|r| r.owned)
}
async fn prepare_winget(
    path: &str,
    method: &crate::cli_catalog::Method,
    plan: &mut Plan,
) -> Result<(), String> {
    dependency("winget", None, path, plan).await;
    dependency("powershell.exe", None, path, plan).await;
    if let Some(program) = plan.dependencies.get("powershell.exe") {
        let snapshot = winget::snapshot(program, path, method).await?;
        if plan.action != "remove"
            && (snapshot.entries.len() > 1 || snapshot.entries.iter().any(|p| p.scope != "user"))
        {
            plan.blockers.push("检测到机器级或多个 WinGet 包实例，请先使用原安装方式管理；Lumo 只新装当前用户的便携包。".into());
        }
        plan.winget = Some(snapshot);
    }
    Ok(())
}
fn arguments(values: &[&str]) -> Vec<String> {
    values.iter().map(|s| s.to_string()).collect()
}
async fn execute(root: &Path, path: &str, plan: &Plan, context: &Context) -> Result<(), String> {
    let catalog = Catalog::bundled()?;
    let (agent, m) = catalog.select(
        &plan.agent_id,
        &plan.method_id,
        &plan.system,
        &plan.architecture,
    )?;
    if !plan.blockers.is_empty() {
        return Err(plan.blockers.join("\n"));
    }
    let target = agent_root(root, &agent.id)?;
    let _operation = generations::operation(&target)?;
    if installed(root, &agent.id)? != plan.previous {
        return Err("安装状态已改变，请重新检查安装计划。".into());
    }
    if m.kind == Kind::Homebrew {
        let program = plan.dependencies.get("brew").ok_or("缺少 Homebrew")?;
        let current = homebrew::snapshot(program, path, m).await?;
        if plan.homebrew.as_ref() != Some(&current) {
            return Err("Homebrew 安装状态已变化，请重新检查并确认计划。".into());
        }
    }
    if m.kind == Kind::Winget {
        let current = winget::snapshot(
            plan.dependencies
                .get("powershell.exe")
                .ok_or("缺少 PowerShell")?,
            path,
            m,
        )
        .await?;
        if plan.winget.as_ref() != Some(&current) {
            return Err("WinGet 安装状态已变化，请重新检查并确认计划。".into());
        }
    }
    if plan.action == "remove" {
        if m.kind == Kind::Homebrew {
            let before = plan.homebrew.as_ref().ok_or("缺少 Homebrew 安装状态")?;
            homebrew::check_remove(plan.previous.as_ref().ok_or("缺少安装记录")?, before)?;
            if !before.versions.is_empty() {
                context
                    .step(Phase::Executing, "通过 Homebrew 卸载本次安装的包…")
                    .await?;
                run_with_environment(
                    plan.dependencies.get("brew").ok_or("缺少 Homebrew")?,
                    &homebrew::command(m, "remove")?,
                    &target,
                    path,
                    context,
                    &homebrew::environment(),
                )
                .await?;
                context
                    .step(Phase::Verifying, "确认 Homebrew 包已移除…")
                    .await?;
                let after =
                    homebrew::snapshot(plan.dependencies.get("brew").unwrap(), path, m).await?;
                if !after.versions.is_empty() {
                    return Err(
                        "Homebrew 卸载结束后仍存在该包，安装记录已保留，请检查后重试。".into(),
                    );
                }
            }
        } else if m.kind == Kind::Winget {
            let before = plan.winget.as_ref().ok_or("缺少 WinGet 安装状态")?;
            winget::check_remove(plan.previous.as_ref().ok_or("缺少安装记录")?, before)?;
            if !before.entries.is_empty() {
                context
                    .step(Phase::Executing, "通过 WinGet 卸载本次安装的包…")
                    .await?;
                run(
                    plan.dependencies.get("winget").ok_or("缺少 WinGet")?,
                    &winget::command(m, "remove", before)?,
                    &target,
                    path,
                    context,
                )
                .await?;
                context
                    .step(Phase::Verifying, "确认 WinGet 包已移除…")
                    .await?;
                let after =
                    winget::snapshot(plan.dependencies.get("powershell.exe").unwrap(), path, m)
                        .await?;
                if !after.entries.is_empty() {
                    return Err(
                        "WinGet 卸载结束后仍存在该包，安装记录已保留，请检查后重试。".into(),
                    );
                }
            }
        }
        context
            .step(Phase::Activating, "移除 Lumo 启动入口…")
            .await?;
        tokio::fs::remove_file(target.join("current.json"))
            .await
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let generation = uuid::Uuid::new_v4().to_string();
    let active = target.join("releases").join(&generation);
    let stable_prefix = plan.managed
        && (m.stable_prefix
            || m.vendor_install.as_ref().is_some_and(|v| v.stable_prefix)
            || source::stable_prefix(m));
    let stage = if stable_prefix {
        active.clone()
    } else {
        target.join("releases").join(format!(".stage-{generation}"))
    };
    tokio::fs::create_dir_all(&stage)
        .await
        .map_err(|e| e.to_string())?;
    if plan.managed {
        generations::register(&stage, &agent.id, &generation)?;
    }
    let mut generation_use = if plan.managed {
        Some(generations::protect(&stage)?)
    } else {
        None
    };
    let result = async {
        context
            .step(
                if m.kind == Kind::VendorArchive {
                    Phase::Downloading
                } else {
                    Phase::Executing
                },
                "运行已审核的官方安装计划…",
            )
            .await?;
        let mut dependencies = plan.dependencies.clone();
        let runtime_path = if let Some(runtime) = &plan.node_runtime {
            node_runtime::install(runtime, &stage, root, path, context, &mut dependencies)
                .await?
        } else {
            path.to_owned()
        };
        let path = runtime_path.as_str();
        let mut archive_digest = None;
        let tool = |name: &str| {
            dependencies
                .get(name)
                .cloned()
                .ok_or_else(|| format!("缺少 {name}"))
        };
        match m.kind {
            Kind::VendorArchive => {
                archive_digest = Some(
                    archive::install(
                        plan.archive.as_ref().ok_or("缺少已审核的压缩包计划")?,
                        &stage,
                        root,
                        &agent.bins,
                        context,
                    )
                    .await?,
                );
            }
            Kind::NodePackage | Kind::BunPackage => {
                // Modern npm/Bun require explicit lifecycle approvals. Bind
                // approvals to reviewed direct packages; do not alter global
                // package-manager configuration or approve every dependency.
                let approvals = m
                    .allow_build
                    .iter()
                    .map(|name| {
                        let version = plan
                            .packages
                            .get(name)
                            .ok_or("安装脚本许可缺少已审核版本")?;
                        Ok((format!("{name}@{version}"), true))
                    })
                    .collect::<Result<BTreeMap<_, _>, String>>()?;
                let manifest = json!({
                    "name": "lumo-managed-cli",
                    "private": true,
                    "version": "0.0.0",
                    "allowScripts": approvals,
                    "trustedDependencies": m.allow_build,
                });
                tokio::fs::write(
                    stage.join("package.json"),
                    serde_json::to_vec(&manifest).map_err(|e| e.to_string())?,
                )
                .await
                .map_err(|e| e.to_string())?;
                if m.kind == Kind::NodePackage {
                    context
                        .step(Phase::Executing, "正在核对官方 npm 包版本…")
                        .await?;
                    // Refresh the reviewed direct-package metadata separately.
                    // Applying prefer-online to installation itself bypasses
                    // pacote's integrity-addressed tarball cache, forcing large
                    // native archives to download again after interrupted runs.
                    for (name, version) in &plan.packages {
                        run(
                            &tool("npm")?,
                            &arguments(&[
                                "view",
                                &format!("{name}@{version}"),
                                "version",
                                "--prefer-online",
                                "--fetch-timeout=20000",
                                "--fetch-retries=1",
                                "--fetch-retry-mintimeout=1000",
                                "--no-update-notifier",
                                "--registry=https://registry.npmjs.org",
                            ]),
                            &stage,
                            path,
                            context,
                        )
                        .await
                        .map_err(|e| format!("核对官方 npm 包 {name}@{version} 失败：{e}"))?;
                    }
                    context
                        .step(
                            Phase::Executing,
                            "正在下载并安装 npm 依赖。大文件传输期间日志可能暂时没有更新。",
                        )
                        .await?;
                }
                let mut args = if m.kind == Kind::NodePackage {
                    arguments(&[
                        "install",
                        "--no-audit",
                        "--no-fund",
                        // Direct versions were just refreshed. Reuse cached
                        // transitive metadata and tarballs when available.
                        "--prefer-offline",
                        "--prefer-online=false",
                        "--no-update-notifier",
                        "--loglevel=http",
                        "--registry=https://registry.npmjs.org",
                    ])
                } else {
                    arguments(&["add", "--registry=https://registry.npmjs.org"])
                };
                args.extend(
                    plan.packages
                        .iter()
                        .map(|(name, version)| format!("{name}@{version}")),
                );
                let install_environment = agent
                    .probe_config
                    .as_ref()
                    .map(|config| config.environment(&stage.join(".version-probe")))
                    .unwrap_or_default()
                    .into_iter()
                    .collect::<BTreeMap<_, _>>();
                run_with_environment(
                    &tool(if m.kind == Kind::NodePackage {
                        "npm"
                    } else {
                        "bun"
                    })?,
                    &args,
                    &stage,
                    path,
                    context,
                    &install_environment,
                )
                .await?;
                if m.kind == Kind::NodePackage {
                    let bin = stage.join("node_modules/.bin");
                    let bin_path = std::env::join_paths([bin])
                        .map_err(|e| e.to_string())?
                        .to_string_lossy()
                        .into_owned();
                    if !agent
                        .bins
                        .iter()
                        .any(|b| crate::resolve_command(b, &bin_path).is_some())
                    {
                        // Some packages expose the same bin in their optional
                        // native dependency. npm can remove the direct shim
                        // while pruning other platforms. Relink only reviewed
                        // direct packages, without network or lifecycle scripts.
                        context.log("修复官方 npm 包缺失的启动入口（不运行安装脚本）…")?;
                        let mut args = arguments(&[
                            "rebuild",
                            "--offline",
                            "--ignore-scripts",
                            "--bin-links=true",
                            "--no-audit",
                            "--no-fund",
                        ]);
                        args.extend(
                            plan.packages
                                .iter()
                                .map(|(name, version)| format!("{name}@{version}")),
                        );
                        run(&tool("npm")?, &args, &stage, path, context).await?;
                    }
                }
            }
            Kind::VendorScript => {
                let script = stage.join(if cfg!(windows) {
                    "installer.ps1"
                } else {
                    "installer.sh"
                });
                tokio::fs::write(&script, plan.script.as_ref().ok_or("未校验安装脚本")?)
                    .await
                    .map_err(|e| e.to_string())?;
                let mut args = if cfg!(windows) {
                    arguments(&[
                        "-NoProfile",
                        "-NonInteractive",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-File",
                    ])
                } else {
                    vec![]
                };
                args.push(script.to_string_lossy().into_owned());
                args.extend(if cfg!(windows) {
                    m.windows_args.clone()
                } else {
                    m.posix_args.clone()
                });
                run_with_environment(
                    &tool(if cfg!(windows) {
                        "powershell.exe"
                    } else {
                        "bash"
                    })?,
                    &args,
                    &stage,
                    path,
                    context,
                    &vendor::environment(m, &stage, &plan.system),
                )
                .await?;
            }
            Kind::Homebrew => {
                let brew = tool("brew")?;
                if plan.action == "update" {
                    context
                        .step(Phase::Executing, "刷新 Homebrew 和软件源，检查上游新版本…")
                        .await?;
                    run_with_environment(
                        &brew,
                        &arguments(&["update"]),
                        &stage,
                        path,
                        context,
                        &homebrew::environment(),
                    )
                    .await
                    .map_err(|error| {
                        format!("Homebrew 软件源刷新未完成，已停止升级并保留安装记录：{error}")
                    })?;
                    // Homebrew can migrate packages while refreshing taps.
                    // Do not silently adopt that change or continue a plan
                    // whose reviewed package identity is no longer current.
                    let current = homebrew::snapshot(&brew, path, m).await?;
                    if plan.homebrew.as_ref() != Some(&current) {
                        return Err(
                            "刷新后 Homebrew 安装状态已变化，请重新检查并确认更新计划。".into()
                        );
                    }
                    context
                        .step(Phase::Executing, "软件源已刷新，升级选定的 Agent…")
                        .await?;
                }
                run_with_environment(
                    &brew,
                    &homebrew::command(m, &plan.action)?,
                    &stage,
                    path,
                    context,
                    &homebrew::environment(),
                )
                .await?;
            }
            Kind::Winget => {
                run_with_statuses(
                    &tool("winget")?,
                    &winget::command(
                        m,
                        &plan.action,
                        plan.winget.as_ref().ok_or("缺少 WinGet 安装状态")?,
                    )?,
                    &stage,
                    path,
                    context,
                    &BTreeMap::new(),
                    // Official APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE is
                    // a no-op. An install reporting ALREADY_INSTALLED must fail:
                    // it may be an external install racing this operation.
                    if plan.action == "update" {
                        &[0x8A15002B]
                    } else {
                        &[]
                    },
                )
                .await?;
            }
            Kind::SourceBuild => {
                source::install(&stage, &target, path, plan, m, agent, context).await?;
            }
        }
        context
            .step(Phase::Verifying, "检查安装入口及运行依赖…")
            .await?;
        let homebrew = if m.kind == Kind::Homebrew {
            let after = homebrew::snapshot(&tool("brew")?, path, m).await?;
            if after.versions.is_empty() {
                return Err(
                    "Homebrew 结束后未找到对应的包记录；不会将外部同名命令当作安装成功。".into(),
                );
            }
            Some(homebrew::receipt(
                plan.homebrew.as_ref().ok_or("缺少 Homebrew 安装状态")?,
                after,
                plan.previous.as_ref().and_then(|p| p.homebrew.as_ref()),
            ))
        } else {
            None
        };
        let winget = if m.kind == Kind::Winget {
            let after = winget::snapshot(&tool("powershell.exe")?, path, m).await?;
            if after.entries.len() != 1
                || after.entries[0].actual_sha256.as_deref()
                    != Some(after.entries[0].sha256.as_str())
            {
                return Err(
                    "WinGet 结束后未找到唯一且文件摘要匹配的包入口；不会接管外部同名命令。".into(),
                );
            }
            Some(winget::receipt(
                plan.winget.as_ref().ok_or("缺少 WinGet 安装状态")?,
                after,
                plan.previous.as_ref().and_then(|p| p.winget.as_ref()),
            ))
        } else {
            None
        };
        if plan.node_runtime.is_some() {
            node_runtime::launchers(&stage, &agent.bins, &m.runtime_bins, &plan.system)?;
        }
        let search = if plan.managed {
            let bin = stage.join(
                m.managed_bin_directory_for(&plan.system)
                    .ok_or("缺少隔离安装入口目录")?,
            );
            let launchers = plan
                .node_runtime
                .as_ref()
                .map(|_| stage.join(node_runtime::LAUNCHERS));
            std::env::join_paths(
                launchers.into_iter().chain(std::iter::once(bin)).chain(std::env::split_paths(path)),
            )
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .into_owned()
        } else if let Some(receipt) = &homebrew {
            let prefix = Path::new(&receipt.snapshot.prefix);
            std::env::join_paths(
                [prefix.join("bin"), prefix.join("sbin")]
                    .into_iter()
                    .chain(std::env::split_paths(path)),
            )
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .into_owned()
        } else {
            crate::refreshed_agent_path(path).await
        };
        let found = if let Some(receipt) = &winget {
            receipt.snapshot.entries[0].target.clone()
        } else {
            agent
                .bins
                .iter()
                .find_map(|bin| crate::resolve_command(bin, &search))
                .ok_or("安装结束但未找到 CLI 入口，请查看安装日志。")?
        };
        if plan.managed && !Path::new(&found).starts_with(&stage) {
            return Err("官方安装包未生成预期入口；不会切换到外部同名命令。".into());
        }
        if homebrew
            .as_ref()
            .is_some_and(|r| !Path::new(&found).starts_with(&r.snapshot.prefix))
        {
            return Err(
                "Homebrew 包未生成其安装前缀下的 CLI 入口；不会接管其他来源的同名命令。".into(),
            );
        }
        for bin in &m.runtime_bins {
            let located = crate::resolve_command(bin, &search)
                .ok_or_else(|| format!("缺少运行依赖 {bin}"))?;
            if plan.managed && !Path::new(&located).starts_with(&stage) {
                return Err(format!("官方包未安装运行依赖 {bin}"));
            }
        }
        let verification_environment = agent
            .probe_config
            .as_ref()
            .map(|config| config.environment(&stage.join(".version-probe")))
            .unwrap_or_default();
        let version = probe::verify(
            &found,
            &search,
            &m.probe,
            &verification_environment,
            Some(context),
        )
        .await
        .map_err(|e| format!("CLI 入口运行校验失败：{e}"))?;
        if !verification_environment.is_empty() {
            tokio::fs::remove_dir_all(stage.join(".version-probe"))
                .await
                .or_else(|e| {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        Ok(())
                    } else {
                        Err(e)
                    }
                })
                .map_err(|e| format!("清理 CLI 隔离校验目录失败：{e}"))?;
        }
        context
            .step(Phase::Activating, "切换已验证的 CLI 版本…")
            .await?;
        if !stable_prefix {
            // The Agent operation lock still excludes every collector. Close
            // our staging receipt before moving the directory on Windows;
            // staging is never published in managed PATH/current.json.
            drop(generation_use.take());
            activate_directory(&stage, &active).await?;
        }
        let mut packages = plan.packages.clone();
        if let Some(runtime) = &plan.node_runtime {
            packages.insert("lumoNodeVersion".into(), runtime.version.clone());
            packages.insert(
                "lumoNodeSha256".into(),
                runtime.sha256.clone().ok_or("缺少 Node.js 摘要")?,
            );
        }
        if let Some(digest) = archive_digest {
            packages.insert("archiveSha256".into(), digest);
        }
        let record = Installed {
            agent_id: agent.id.clone(),
            method_id: m.id.clone(),
            generation: generation.clone(),
            managed: plan.managed,
            version,
            bins: agent.bins.clone(),
            entry: m.entry.clone(),
            packages,
            installed_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            homebrew,
            winget,
        };
        let file = target.join("current.json");
        tokio::task::spawn_blocking(move || {
            storage::save(
                &file,
                &serde_json::to_value(record).map_err(|e| e.to_string())?,
            )
        })
        .await
        .map_err(|e| e.to_string())?
    }
    .await;
    drop(generation_use);
    // A stable prefix is the new active directory after a successful commit.
    // Even a failed metadata save may have committed before its error surfaced;
    // do not remove a generation referenced by the authoritative record.
    let referenced = match installed(root, &agent.id) {
        Ok(Some(record)) => record.generation == generation,
        Ok(None) => false,
        Err(_) => true,
    };
    if !referenced {
        let _ = tokio::fs::remove_dir_all(stage).await;
    }
    result
}
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn cli_installations(state: tauri::State<'_, Hub>) -> Result<Vec<Installed>, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut result = Vec::new();
        for agent in Catalog::bundled()?.agents {
            if let Some(value) = installed(&root, &agent.id)? {
                result.push(value)
            }
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}
/// Presence inventory deliberately resolves files only. Opening installation
/// management must not log in, probe a model or invalidate live CLI connections.
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn cli_install_inventory(
    state: tauri::State<'_, Hub>,
    agents: Option<Vec<crate::Agent>>,
) -> Result<Value, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?.to_owned();
    let base = managed_path(&root, &state.path);
    let path = crate::refreshed_agent_path(&base).await;
    let configured = agents.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        let mut records = vec![];
        let mut discovered = vec![];
        for agent in Catalog::bundled()?.agents {
            if let Some(record) = installed(&root, &agent.id)? {
                records.push(record);
            }
            if let Some(program) = agent
                .bins
                .iter()
                .find_map(|bin| crate::resolve_command(bin, &path))
                .or_else(|| {
                    configured
                        .iter()
                        .filter(|a| installer_id(&a.id) == agent.id)
                        .find_map(|a| crate::resolve_command(&a.command, &path))
                })
            {
                discovered.push(json!({"agentId":agent.id,"path":program}));
            }
        }
        Ok(json!({"installations":records,"discovered":discovered}))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn cli_install_plan(
    state: tauri::State<'_, Hub>,
    agent_id: String,
    method_id: String,
    action: String,
    system: String,
    architecture: String,
) -> Result<Plan, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?;
    prepare(
        root,
        &state.path,
        &agent_id,
        &method_id,
        &action,
        &system,
        &architecture,
    )
    .await
}
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn cli_install_execute(
    state: tauri::State<'_, Hub>,
    task_id: String,
    agent_id: String,
    method_id: String,
    action: String,
    expected_digest: String,
) -> Result<Value, String> {
    let root = state.file.parent().ok_or("应用目录不存在")?.to_owned();
    let agent_id = installer_id(&agent_id).to_owned();
    // Idempotent replay is checked before fetching fresh, mutable metadata.
    let request =
        json!({"agent":agent_id,"method":method_id,"action":action,"review":expected_digest});
    let lease = {
        let _lifecycle = state.lifecycle.lock().await;
        match state
            .installations
            .start(
                task_id,
                Target {
                    kind: TargetKind::Cli,
                    id: agent_id.clone(),
                },
                request,
            )
            .await?
        {
            Begin::New(lease) => lease,
            Begin::Existing(task) => {
                return Ok(serde_json::to_value(task).map_err(|e| e.to_string())?)
            }
        }
    };
    let context = lease.context();
    let result=async{
        context.step(Phase::Downloading,"重新验证安装计划与官方版本…").await?;
        let mut cancellation=context.clone();let plan=tokio::select!{biased;_=cancellation.wait_cancelled()=>return Err("安装已取消".into()),value=prepare(&root,&state.path,&agent_id,&method_id,&action,system(),std::env::consts::ARCH)=>value?};
        if plan.digest!=expected_digest{return Err("安装计划或依赖已变化，请重新检查并确认安装。".into());}
        {
            let _lifecycle=state.lifecycle.lock().await;
            if (action == "remove" || !plan.managed) && state.runs.lock().await.values().any(|run| {
                installer_id(&run.request.agent.id) == agent_id && !*run.done.borrow()
            }) {
                return Err("此 Agent 仍有任务执行中，请结束后再更新或卸载。".into());
            }
            if !plan.managed { crate::provider_connections::invalidate_agent(&agent_id); }
        }
        let result=execute(&root,&state.path,&plan,&context).await;
        if result.is_ok() { crate::provider_connections::invalidate_agent(&agent_id); }
        result
    }.await;
    let task = lease.complete(result.clone()).await?;
    result?;
    Ok(serde_json::to_value(task).map_err(|e| e.to_string())?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn kimi_code_reuses_the_existing_kimi_generation_and_installation_lock() {
        let temp =
            crate::data_paths::scratch(&format!("kimi-cli-{}", uuid::Uuid::new_v4())).unwrap();
        let root = temp.path();
        let generation = uuid::Uuid::new_v4().to_string();
        let directory = root.join("cli/kimi");
        let bin = directory
            .join("releases")
            .join(&generation)
            .join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        let record = json!({
            "agentId":"kimi", "methodId":"managed-npm", "generation":generation,
            "managed":true, "version":"2.10.0", "bins":["kimi"], "entry":null,
            "packages":{"@moonshot-ai/kimi-code":"2.10.0"}, "installedAt":1
        });
        storage::save(&directory.join("current.json"), &record).unwrap();
        let old = installed(root, "kimi").unwrap().unwrap();
        assert_eq!(installed(root, "kimi-code").unwrap().as_ref(), Some(&old));
        let paths = managed_path(root, "");
        assert_eq!(std::env::split_paths(&paths).next(), Some(bin));
        let plan = prepare(
            root,
            "",
            "kimi-code",
            "managed-npm",
            "remove",
            system(),
            std::env::consts::ARCH,
        )
        .await
        .unwrap();
        assert_eq!(plan.agent_id, "kimi");
        assert_eq!(plan.previous, Some(old));
        assert!(!root.join("cli/kimi-code").exists());

        let tasks = crate::installations::Installations::open(&root.join("tasks")).unwrap();
        let _login = tasks.use_cli("kimi-code").unwrap();
        let target = Target {
            kind: TargetKind::Cli,
            id: plan.agent_id,
        };
        assert!(tasks
            .begin(&uuid::Uuid::new_v4().to_string(), target, &json!({}))
            .is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn activation_waits_for_a_transient_windows_directory_lock() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = std::env::temp_dir().join(format!("lumo-activate-{}", uuid::Uuid::new_v4()));
        let stage = root.join("stage");
        let active = root.join("active");
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::write(stage.join("cli.exe"), b"verified-content").unwrap();
        let file = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(stage.join("cli.exe"))
            .unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            drop(file);
        });
        activate_directory(&stage, &active).await.unwrap();
        release.join().unwrap();
        assert_eq!(
            std::fs::read(active.join("cli.exe")).unwrap(),
            b"verified-content"
        );
        assert!(!stage.exists());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn activation_preserves_an_existing_generation_and_the_staged_files() {
        let root = std::env::temp_dir().join(format!("lumo-activate-existing-{}", uuid::Uuid::new_v4()));
        let stage = root.join("stage");
        let active = root.join("active");
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::create_dir_all(&active).unwrap();
        std::fs::write(stage.join("content"), b"new-generation").unwrap();
        std::fs::write(active.join("content"), b"old-generation").unwrap();

        let error = activate_directory(&stage, &active).await.unwrap_err();

        assert!(error.contains("已保留旧版本"));
        assert_eq!(std::fs::read(stage.join("content")).unwrap(), b"new-generation");
        assert_eq!(std::fs::read(active.join("content")).unwrap(), b"old-generation");
        std::fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn absolute_vendor_wrappers_survive_activation_and_failed_updates_preserve_the_old_entry()
    {
        let root =
            std::env::temp_dir().join(format!("lumo-vendor-prefix-{}", uuid::Uuid::new_v4()));
        let manager = crate::installations::Installations::open(&root).unwrap();
        let begin = || {
            let Begin::New(lease) = manager
                .begin(
                    &uuid::Uuid::new_v4().to_string(),
                    Target {
                        kind: TargetKind::Cli,
                        id: "qwen".into(),
                    },
                    &json!({}),
                )
                .unwrap()
            else {
                panic!()
            };
            lease
        };
        let mut plan = Plan {
            agent_id: "qwen".into(),
            method_id: "official-installer".into(),
            action: "install".into(),
            system: system().into(),
            architecture: std::env::consts::ARCH.into(),
            managed: true,
            packages: BTreeMap::new(),
            script_hash: None,
            dependencies: BTreeMap::from([("bash".into(), "/bin/bash".into())]),
            blockers: vec![],
            notice: String::new(),
            previous: None,
            digest: String::new(),
            node_runtime: None,
            archive: None,
            homebrew: None,
            winget: None,
            script: Some(
                br##"#!/bin/bash
set -eu
mkdir -p "$QWEN_INSTALL_BIN_DIR"
printf 'fixture-qwen-1.2\n' > "$QWEN_INSTALL_ROOT/version"
printf '#!/bin/sh\ncat "%s/version"\n' "$QWEN_INSTALL_ROOT" > "$QWEN_INSTALL_BIN_DIR/qwen"
chmod +x "$QWEN_INSTALL_BIN_DIR/qwen"
"##
                .to_vec(),
            ),
        };
        let lease = begin();
        let result = execute(&root, "/usr/bin:/bin", &plan, &lease.context()).await;
        assert_eq!(result, Ok(()));
        lease.complete(result).await.unwrap();
        let record = installed(&root, "qwen").unwrap().unwrap();
        let path = managed_path(&root, "/usr/bin:/bin");
        let found = crate::resolve_command("qwen", &path).unwrap();
        assert!(found.contains(&format!("/releases/{}/bin/", record.generation)));
        let output = Command::new(&found)
            .arg("--version")
            .output()
            .await
            .unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            "fixture-qwen-1.2\n"
        );
        plan.action = "update".into();
        plan.previous = Some(record.clone());
        plan.script = Some(b"#!/bin/bash\nexit 12\n".to_vec());
        let lease = begin();
        let result = execute(&root, "/usr/bin:/bin", &plan, &lease.context()).await;
        assert!(result.is_err());
        lease.complete(result).await.unwrap();
        assert_eq!(installed(&root, "qwen").unwrap().unwrap(), record);
        let entries = std::fs::read_dir(root.join("cli/qwen/releases"))
            .unwrap()
            .count();
        assert_eq!(entries, 1, "failed inactive generation was not removed");
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn versions_are_numeric_and_records_cannot_escape_managed_directory() {
        assert!(version_at_least("v24.10.0", "24.9"));
        assert!(!version_at_least("v22.9.0", "22.19"));
        assert!(agent_root(Path::new("/tmp/qa"), "../codex").is_err());
        let root = std::env::temp_dir().join(format!("lumo-cli-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("cli/codex")).unwrap();
        let record = json!({"agentId":"codex","methodId":"managed-npm","generation":"../external","managed":true,"version":"1","bins":["codex"],"entry":null,"packages":{},"installedAt":0});
        storage::save(&root.join("cli/codex/current.json"), &record).unwrap();
        assert!(installed(&root, "codex").is_err());
        let mut record = record;
        record["generation"] = json!(uuid::Uuid::new_v4().to_string());
        storage::save(&root.join("cli/codex/current.json"), &record).unwrap();
        assert!(installed(&root, "codex").unwrap().is_some());
        for (field, value) in [
            ("entry", json!("../../outside")),
            ("bins", json!(["elsewhere"])),
            ("methodId", json!("unknown")),
        ] {
            let mut bad = record.clone();
            bad[field] = value;
            storage::save(&root.join("cli/codex/current.json"), &bad).unwrap();
            assert!(installed(&root, "codex").is_err(), "{field}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn windows_powershell_probe_is_noninteractive_and_uses_its_version_table() {
        assert_eq!(
            dependency_version_args("powershell.exe"),
            [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$PSVersionTable.PSVersion.ToString()"
            ]
        );
        assert_eq!(dependency_version_args("node"), ["--version"]);
    }
    #[tokio::test]
    async fn cancel_terminates_the_installer_and_keeps_previous_generation() {
        let root = std::env::temp_dir().join(format!("lumo-cli-cancel-{}", uuid::Uuid::new_v4()));
        let manager = crate::installations::Installations::open(&root).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let Begin::New(lease) = manager
            .begin(
                &id,
                Target {
                    kind: TargetKind::Cli,
                    id: "codex".into(),
                },
                &json!({}),
            )
            .unwrap()
        else {
            panic!()
        };
        let context = lease.context();
        #[cfg(unix)]
        {
            let manager = manager.clone();
            let task = id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(150)).await;
                manager.cancel(&task).unwrap();
            });
            let result = run(
                "/bin/sh",
                &arguments(&["-c", "sleep 30"]),
                &root,
                "/usr/bin:/bin",
                &context,
            )
            .await;
            assert!(result.is_err());
            assert_eq!(
                lease.complete(result).await.unwrap().phase,
                Phase::Cancelled
            );
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
