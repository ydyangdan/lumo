//! Versioned, vendor-owned installation metadata. This is deliberately not a
//! shell-command API: clients select a known agent and method, never a program,
//! URL, package name or command line supplied by the UI.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog {
    pub version: u32,
    pub checked_at: String,
    pub agents: Vec<AgentInstaller>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentInstaller {
    pub id: String,
    pub name: String,
    pub documentation: String,
    pub bins: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe_config: Option<ProbeConfig>,
    pub methods: Vec<Method>,
}
/// Reviewed vendor config overrides for credential-free installation checks.
/// Kept on the Agent so every installation strategy uses the same policy.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProbeConfig {
    Claude,
    Cursor,
    Cline,
    Deveco,
}
impl ProbeConfig {
    pub fn environment(
        &self,
        directory: &std::path::Path,
    ) -> std::collections::HashMap<String, String> {
        let variable = match self {
            Self::Claude => "CLAUDE_CONFIG_DIR",
            Self::Cursor => "CURSOR_CONFIG_DIR",
            Self::Cline => "CLINE_DIR",
            Self::Deveco => {
                return ["CONFIG", "DATA", "STATE", "CACHE"]
                    .into_iter()
                    .map(|kind| {
                        (
                            format!("XDG_{kind}_HOME"),
                            directory
                                .join(kind.to_ascii_lowercase())
                                .to_string_lossy()
                                .into_owned(),
                        )
                    })
                    .collect();
            }
        };
        let mut environment = std::collections::HashMap::from([(
            variable.into(),
            directory.to_string_lossy().into_owned(),
        )]);
        if matches!(self, Self::Cline) {
            environment.insert(
                "CLINE_DATA_DIR".into(),
                directory.join("data").to_string_lossy().into_owned(),
            );
            environment.insert(
                "CLINE_HUB_DISCOVERY_PATH".into(),
                directory
                    .join("data/locks/hub/production.json")
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        environment
    }
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    NodePackage,
    VendorScript,
    VendorArchive,
    Homebrew,
    Winget,
    SourceBuild,
    BunPackage,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArchiveSource {
    Cursor,
    Kiro,
    Omp,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum SourceRecipe {
    Hermes,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Probe {
    #[default]
    Version,
    Acp,
    AcpSubcommand,
    AcpFlag,
}
/// Only reviewed vendor installers which support a relocatable, independent
/// prefix may participate in generation activation and managed removal.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VendorInstall {
    pub bin_directory: String,
    pub environment: BTreeMap<String, String>,
    /// Some official wrappers embed their installation path. Their unique
    /// generation must stay at that path; activation still commits current.json.
    #[serde(default)]
    pub stable_prefix: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub systems: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Method {
    pub id: String,
    pub kind: Kind,
    pub label: String,
    pub systems: Vec<String>,
    pub architectures: Vec<String>,
    #[serde(default)]
    pub probe: Probe,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub platform_architectures: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub npm_dist_tag: Option<String>,
    /// Some npm lifecycle scripts store absolute paths to dependencies.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stable_prefix: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pnpm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bun: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow_build: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runtime_bins: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub urls: BTreeMap<String, Option<String>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fallback_urls: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_source: Option<ArchiveSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub formula: Option<String>,
    #[serde(default)]
    pub cask: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_recipe: Option<SourceRecipe>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub build: Vec<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub posix_args: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub windows_args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vendor_install: Option<VendorInstall>,
}
impl Method {
    pub fn managed_bin_directory_for(&self, system: &str) -> Option<&str> {
        if self
            .vendor_install
            .as_ref()
            .is_some_and(|v| !v.systems.is_empty() && !v.systems.iter().any(|s| s == system))
        {
            return None;
        }
        self.managed_bin_directory()
    }
    pub fn supports(&self, system: &str, arch: &str) -> bool {
        self.systems.iter().any(|s| s == system)
            && self
                .platform_architectures
                .get(system)
                .unwrap_or(&self.architectures)
                .iter()
                .any(|a| a == arch)
    }
    pub fn managed_bin_directory(&self) -> Option<&str> {
        match self.kind {
            Kind::NodePackage | Kind::BunPackage => Some("node_modules/.bin"),
            Kind::SourceBuild | Kind::VendorArchive => Some("bin"),
            Kind::VendorScript => self
                .vendor_install
                .as_ref()
                .map(|v| v.bin_directory.as_str()),
            _ => None,
        }
    }
}
fn token(value: &str) -> bool {
    !value.is_empty()
        && value.len() < 150
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
        && !value.starts_with(['-', '.', '/'])
        && !value.contains("..")
        && !value.ends_with('/')
}
fn package(value: &str) -> bool {
    if let Some(scope) = value.strip_prefix('@') {
        scope
            .split_once('/')
            .is_some_and(|(s, p)| token(s) && !s.contains('/') && token(p) && !p.contains('/'))
    } else {
        token(value) && !value.contains('/')
    }
}
fn https(value: &str) -> bool {
    reqwest::Url::parse(value).is_ok_and(|u| {
        u.scheme() == "https"
            && u.host_str().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && u.fragment().is_none()
            && u.port_or_known_default() == Some(443)
    })
}
impl Catalog {
    pub fn bundled() -> Result<Self, String> {
        let catalog: Self = serde_json::from_str(include_str!("../resources/cli-installers.json"))
            .map_err(|e| format!("安装目录格式无效：{e}"))?;
        catalog.validate()?;
        Ok(catalog)
    }
    fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err("不支持的安装目录版本".into());
        }
        let mut ids = HashSet::new();
        for agent in &self.agents {
            if !token(&agent.id)
                || agent.id.contains('/')
                || !ids.insert(&agent.id)
                || !https(&agent.documentation)
                || agent.bins.is_empty()
                || !agent.bins.iter().all(|b| token(b) && !b.contains('/'))
            {
                return Err("安装目录含无效或重复的 Agent 定义".into());
            }
            let mut methods = HashSet::new();
            if agent.methods.is_empty() {
                return Err("Agent 缺少官方安装方式".into());
            }
            for method in &agent.methods {
                if !token(&method.id)
                    || method.id.contains('/')
                    || !methods.insert(&method.id)
                    || method.systems.is_empty()
                    || !method
                        .systems
                        .iter()
                        .all(|s| ["macos", "windows", "linux"].contains(&s.as_str()))
                    || method.architectures.is_empty()
                    || !method
                        .architectures
                        .iter()
                        .all(|a| ["aarch64", "x86_64"].contains(&a.as_str()))
                    || method
                        .platform_architectures
                        .iter()
                        .any(|(system, architectures)| {
                            !method.systems.contains(system)
                                || architectures.is_empty()
                                || architectures
                                    .iter()
                                    .any(|a| !method.architectures.contains(a))
                        })
                {
                    return Err("安装方式的平台定义无效".into());
                }
                if let Some(vendor) = &method.vendor_install {
                    if method.kind != Kind::VendorScript
                        || vendor.systems.iter().any(|s| !method.systems.contains(s))
                        || !token(&vendor.bin_directory)
                        || vendor.environment.is_empty()
                        || !vendor
                            .environment
                            .values()
                            .any(|v| v.contains("{installDir}"))
                        || vendor.environment.iter().any(|(name, value)| {
                            name.is_empty()
                                || !name.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
                                || [
                                    "HOME",
                                    "USERPROFILE",
                                    "PATH",
                                    "CODEX_HOME",
                                    "SHELL",
                                    "ENV",
                                    "BASH_ENV",
                                ]
                                .contains(&name.as_str())
                                || value.is_empty()
                                || value.len() > 250
                                || value.chars().any(char::is_control)
                                || value.replace("{installDir}", "").contains(['{', '}'])
                        })
                    {
                        return Err("官方脚本的独立安装目录定义无效".into());
                    }
                }
                if method.fallback_urls.iter().any(|(system, urls)| {
                    method.kind != Kind::VendorScript
                        || !method.systems.contains(system)
                        || urls.is_empty()
                        || urls.len() > 3
                        || !urls.iter().all(|url| https(url))
                }) {
                    return Err("官方脚本备用地址定义无效".into());
                }
                if method.archive_source.is_some() && method.kind != Kind::VendorArchive {
                    return Err("压缩包解析器只能用于独立压缩包安装方式".into());
                }
                if method.source_recipe.is_some() && method.kind != Kind::SourceBuild {
                    return Err("源码配方只能用于源码安装方式".into());
                }
                if ((method.stable_prefix || method.npm_dist_tag.is_some())
                    && method.kind != Kind::NodePackage)
                    || method
                        .npm_dist_tag
                        .as_ref()
                        .is_some_and(|tag| !token(tag) || tag.contains(['/', '.']))
                {
                    return Err("npm 安装方式的发布标签或目录定义无效".into());
                }
                match method.kind {
                    Kind::VendorArchive => {
                        if method.archive_source.is_none()
                            || method.systems.iter().any(|s| {
                                !method
                                    .urls
                                    .get(s)
                                    .and_then(Option::as_deref)
                                    .is_some_and(https)
                            })
                        {
                            return Err("官方独立压缩包定义无效".into());
                        }
                    }
                    Kind::NodePackage | Kind::BunPackage => {
                        if method.packages.is_empty()
                            || !method.packages.iter().all(|s| package(s))
                            || !method
                                .allow_build
                                .iter()
                                .all(|s| package(s) && method.packages.contains(s))
                            || !method
                                .runtime_bins
                                .iter()
                                .all(|s| token(s) && !s.contains('/'))
                        {
                            return Err("官方包名或运行入口无效".into());
                        }
                    }
                    Kind::VendorScript => {
                        for system in &method.systems {
                            if !method
                                .urls
                                .get(system)
                                .and_then(Option::as_deref)
                                .is_some_and(https)
                            {
                                return Err("官方安装脚本地址无效".into());
                            }
                        }
                        if method
                            .posix_args
                            .iter()
                            .chain(&method.windows_args)
                            .any(|s| s.len() > 100 || s.chars().any(char::is_control))
                        {
                            return Err("安装脚本参数无效".into());
                        }
                    }
                    Kind::Homebrew => {
                        if !method.formula.as_deref().is_some_and(token)
                            || method.systems.iter().any(|s| s == "windows")
                        {
                            return Err("Homebrew 安装定义无效".into());
                        }
                    }
                    Kind::Winget => {
                        if !method
                            .package_id
                            .as_deref()
                            .is_some_and(|s| token(s) && !s.contains('/'))
                            || method.systems != ["windows"]
                        {
                            return Err("WinGet 安装定义无效".into());
                        }
                    }
                    Kind::SourceBuild => {
                        let invalid_recipe = if method.source_recipe == Some(SourceRecipe::Hermes) {
                            agent.id != "hermes"
                                || method.repository.as_deref()
                                    != Some("https://github.com/NousResearch/hermes-agent.git")
                                || method.entry.as_deref() != Some("hermes_cli/main.py")
                                || !method.build.is_empty()
                        } else {
                            method.build.is_empty()
                                || method.build.iter().any(|s| {
                                    s.first().map(String::as_str) != Some("pnpm")
                                        || s.iter().any(|arg| arg.chars().any(char::is_control))
                                })
                        };
                        if !method.repository.as_deref().is_some_and(https)
                            || !method.entry.as_deref().is_some_and(token)
                            || invalid_recipe
                        {
                            return Err("官方源码构建定义无效".into());
                        }
                    }
                }
            }
        }
        Ok(())
    }
    /// Platform selection is informational until an executor validates the same
    /// selection against the actual host. Windows and WSL remain separate.
    pub fn select(
        &self,
        agent: &str,
        method: &str,
        system: &str,
        arch: &str,
    ) -> Result<(&AgentInstaller, &Method), String> {
        let a = self
            .agents
            .iter()
            .find(|a| a.id == agent)
            .ok_or("未知 Agent，不能指定任意安装源")?;
        let m = a
            .methods
            .iter()
            .find(|m| m.id == method)
            .ok_or("该 Agent 没有此官方安装方式")?;
        if !m.supports(system, arch) {
            return Err("此安装方式不支持所选系统或架构".into());
        }
        Ok((a, m))
    }
}
#[tauri::command]
pub fn cli_install_catalog() -> Result<serde_json::Value, String> {
    let system = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    };
    Ok(
        serde_json::json!({"catalog":Catalog::bundled()?,"system":system,"architecture":std::env::consts::ARCH}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn covers_every_built_in_without_substituting_unrelated_packages() {
        let c = Catalog::bundled().unwrap();
        assert_eq!(c.agents.len(), 17);
        for id in [
            "codex",
            "claude",
            "cursor",
            "opencode",
            "deveco",
            "codebuddy",
            "gemini",
            "kiro",
            "qwen",
            "dsh",
            "zcode",
            "openclaude",
            "pi",
            "omp",
            "hermes",
            "cline",
            "kimi",
        ] {
            assert!(c.agents.iter().any(|a| a.id == id), "{id}");
        }
        assert_eq!(
            c.select("openclaude", "managed-npm", "macos", "aarch64")
                .unwrap()
                .1
                .packages,
            ["@twigpine/openclaude"]
        );
        assert_eq!(
            c.select("opencode", "managed-npm", "windows", "x86_64")
                .unwrap()
                .1
                .packages,
            ["@opencode/cli"]
        );
        assert_eq!(
            c.select("pi", "managed-npm", "linux", "x86_64")
                .unwrap()
                .1
                .packages
                .len(),
            2
        );
        assert_eq!(
            c.agents.iter().find(|a| a.id == "zcode").unwrap().methods[0].kind,
            Kind::SourceBuild
        );
    }
    #[test]
    fn deveco_installs_the_stable_vendor_package_with_an_acp_probe() {
        let catalog = Catalog::bundled().unwrap();
        for (system, architecture) in [
            ("macos", "aarch64"),
            ("macos", "x86_64"),
            ("windows", "x86_64"),
        ] {
            let (agent, method) = catalog
                .select("deveco", "managed-npm", system, architecture)
                .unwrap();
            assert_eq!(agent.bins, ["deveco"]);
            assert_eq!(method.packages, ["@deveco/deveco-code"]);
            assert_eq!(method.npm_dist_tag.as_deref(), Some("stable"));
            assert!(method.stable_prefix);
            assert!(matches!(method.probe, Probe::AcpSubcommand));
        }
        for (system, architecture) in [("linux", "x86_64"), ("windows", "aarch64")] {
            assert!(catalog
                .select("deveco", "managed-npm", system, architecture)
                .is_err());
        }
    }
    #[test]
    fn rejects_unrecognized_sources_platforms_and_shell_inputs() {
        let c = Catalog::bundled().unwrap();
        for (agent, method, system, arch) in [
            ("codex; touch /tmp/pwn", "managed-npm", "macos", "aarch64"),
            (
                "codex",
                "https://evil.example/install.sh",
                "macos",
                "aarch64",
            ),
            ("codex", "managed-npm", "wsl", "x86_64"),
            ("codex", "managed-npm", "macos", "armv7"),
            ("codex", "homebrew", "windows", "x86_64"),
        ] {
            assert!(c.select(agent, method, system, arch).is_err());
        }
        for invalid in [
            "--userconfig=x",
            "foo;curl",
            "$(whoami)",
            "../foo",
            "@/foo",
            "@foo/bar/baz",
            "foo@https://evil.example",
            "@foo/bar\n",
        ] {
            assert!(!package(invalid), "{invalid}");
        }
        for invalid in [
            "http://example.com/install",
            "https://user:secret@example.com/install",
            "https://example.com:8443/install",
        ] {
            assert!(!https(invalid));
        }
    }
    #[test]
    fn validates_every_declared_platform_and_fails_closed_on_catalog_corruption() {
        let c = Catalog::bundled().unwrap();
        for a in &c.agents {
            for m in &a.methods {
                for s in &m.systems {
                    for arch in &m.architectures {
                        assert_eq!(c.select(&a.id, &m.id, s, arch).is_ok(), m.supports(s, arch));
                    }
                }
            }
        }
        let mut bad = c.clone();
        bad.agents[0].methods[0].packages = vec!["--config=/tmp/x".into()];
        assert!(bad.validate().is_err());
        let mut bad = c.clone();
        bad.agents.push(c.agents[0].clone());
        assert!(bad.validate().is_err());
        let mut bad = c;
        bad.agents
            .iter_mut()
            .find(|a| a.id == "cursor")
            .unwrap()
            .methods
            .iter_mut()
            .find(|m| m.id == "official-installer")
            .unwrap()
            .urls
            .remove("windows");
        assert!(bad.validate().is_err());
    }
    #[test]
    fn isolated_vendor_policy_requires_a_scoped_prefix_without_home_overrides() {
        let catalog = Catalog::bundled().unwrap();
        let (_, method) = catalog
            .select("kimi", "official-installer", "windows", "aarch64")
            .unwrap();
        assert_eq!(method.managed_bin_directory(), Some("bin"));
        for (key, value) in [
            ("HOME", "{installDir}"),
            ("KIMI_INSTALL_DIR", "{unknown}"),
            ("KIMI_INSTALL_DIR", "\n"),
        ] {
            let mut bad = catalog.clone();
            bad.agents
                .iter_mut()
                .find(|a| a.id == "kimi")
                .unwrap()
                .methods
                .iter_mut()
                .find(|m| m.id == "official-installer")
                .unwrap()
                .vendor_install
                .as_mut()
                .unwrap()
                .environment
                .insert(key.into(), value.into());
            assert!(bad.validate().is_err());
        }
        let mut bad = catalog;
        bad.agents
            .iter_mut()
            .find(|a| a.id == "kimi")
            .unwrap()
            .methods
            .iter_mut()
            .find(|m| m.id == "official-installer")
            .unwrap()
            .vendor_install
            .as_mut()
            .unwrap()
            .bin_directory = "../outside".into();
        assert!(bad.validate().is_err());
    }
    #[test]
    fn platform_architecture_constraints_do_not_offer_x64_msi_as_arm64() {
        let c = Catalog::bundled().unwrap();
        assert!(c
            .select("kiro", "official-installer", "windows", "aarch64")
            .is_err());
        assert!(c
            .select("kiro", "official-installer", "windows", "x86_64")
            .is_ok());
        assert!(c
            .select("kiro", "official-installer", "macos", "aarch64")
            .is_ok());
        let mut bad = c;
        bad.agents[0].methods[0]
            .platform_architectures
            .insert("unknown".into(), vec!["x86_64".into()]);
        assert!(bad.validate().is_err());
    }
    #[test]
    fn source_recipe_is_bound_to_reviewed_vendor_and_supported_platforms() {
        let c = Catalog::bundled().unwrap();
        let (_, method) = c
            .select("hermes", "official-source", "macos", "aarch64")
            .unwrap();
        assert_eq!(method.source_recipe, Some(SourceRecipe::Hermes));
        assert!(c
            .select("hermes", "official-source", "windows", "x86_64")
            .is_ok());
        for mutation in 0..3 {
            let mut bad = c.clone();
            let method = &mut bad
                .agents
                .iter_mut()
                .find(|a| a.id == "hermes")
                .unwrap()
                .methods[0];
            match mutation {
                0 => method.repository = Some("https://example.com/source.git".into()),
                1 => method.systems.push("unknown".into()),
                _ => method.build.push(vec!["bash".into(), "unreviewed".into()]),
            }
            assert!(bad.validate().is_err());
        }
        let mut bad = c;
        bad.agents[0].methods[0].source_recipe = Some(SourceRecipe::Hermes);
        assert!(bad.validate().is_err());
    }
}
