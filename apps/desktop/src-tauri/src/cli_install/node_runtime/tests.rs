use super::*;

fn plan() -> Plan {
    Plan {
        agent_id: "gemini".into(),
        method_id: "managed-npm".into(),
        action: "install".into(),
        system: system().into(),
        architecture: std::env::consts::ARCH.into(),
        managed: true,
        packages: BTreeMap::new(),
        script_hash: None,
        dependencies: BTreeMap::new(),
        blockers: vec![],
        notice: String::new(),
        previous: None,
        digest: String::new(),
        node_runtime: None,
        archive: None,
        homebrew: None,
        winget: None,
        script: None,
    }
}

#[test]
fn harness_checks_both_supported_node_lines() {
    let catalog = Catalog::bundled().unwrap();
    let (_, method) = catalog
        .select("dsh", "managed-npm", "windows", "x86_64")
        .unwrap();
    let requirement = method.node.as_deref().unwrap();
    for version in [
        "v24.9.0",
        "24.22.2",
        "25.1.0",
        "26.13.0",
        "26.13.1-rc.1",
        "invalid",
    ] {
        assert!(!version_at_least(version, requirement), "{version}");
    }
    for version in ["v24.22.3", "24.24.0", "26.13.1", "27.0.0"] {
        assert!(version_at_least(version, requirement), "{version}");
    }
    assert!(version_at_least("v24.10.0", "24.9"));
    assert!(!version_at_least("v22.9.0", "22.19"));
}

#[cfg(windows)]
async fn windows_node_plan(agent: &str, path: &str) -> Plan {
    let mut review = plan();
    review.agent_id = agent.into();
    let catalog = Catalog::bundled().unwrap();
    let (_, method) = catalog
        .select(agent, "managed-npm", "windows", std::env::consts::ARCH)
        .unwrap();
    prepare(method.node.as_deref(), path, &mut review)
        .await
        .unwrap();
    assert!(review.blockers.is_empty());
    review
}

#[cfg(windows)]
#[tokio::test]
async fn windows_checks_both_path_node_and_the_node_used_by_npm_cmd() {
    let root = std::env::temp_dir().join(format!("Lumo 双 Node {}", uuid::Uuid::new_v4()));
    let first = root.join("node only");
    let full = root.join("with npm");
    let node = |dir: &Path, version: &str| {
        std::fs::create_dir_all(dir).unwrap();
        let versions = json!({"npm":"11.0.0","node":version,"v8":"12.0.0"});
        std::fs::write(dir.join("node.cmd"), format!(
            "@echo off\r\nif \"%~1\"==\"--version\" echo v{version}\r\nif \"%~1 %~2\"==\"version --json\" echo {versions}\r\n"
        )).unwrap();
    };
    node(&first, "24.24.0");
    node(&full, "24.22.2");
    // Like the official shim, prefer the sibling Node regardless of PATH order.
    std::fs::write(full.join("npm.cmd"),
        "@echo off\r\nif \"%~1\"==\"--version\" (echo 11.0.0& exit /b 0)\r\ncall \"%~dp0node.cmd\" %*\r\n"
    ).unwrap();
    let path = std::env::join_paths([&first, &full]).unwrap();
    let path = path.to_str().unwrap();
    let review = windows_node_plan("dsh", path).await;
    assert!(review.node_runtime.is_some());
    assert!(review.dependencies.is_empty());
    assert!(windows_node_plan("openclaude", path)
        .await
        .node_runtime
        .is_none());

    node(&full, "22.22.1");
    assert!(windows_node_plan("openclaude", path)
        .await
        .node_runtime
        .is_some());
    assert!(windows_node_plan("pi", path).await.node_runtime.is_none());

    node(&full, "24.24.0");
    for agent in ["dsh", "openclaude", "pi", "codex"] {
        for search in [full.to_str().unwrap(), path] {
            let review = windows_node_plan(agent, search).await;
            assert!(review.node_runtime.is_none(), "{agent}");
            for name in ["node", "npm"] {
                assert_eq!(
                    review.dependencies[name],
                    crate::resolve_command(name, search).unwrap()
                );
            }
        }
    }
    node(&first, "25.1.0");
    assert!(windows_node_plan("dsh", path).await.node_runtime.is_some());
    for invalid in ["24.22.1-rc.0", "24.24.bad", "24.24"] {
        for (front, npm) in [(invalid, "24.24.0"), ("24.24.0", invalid)] {
            node(&first, front);
            node(&full, npm);
            let review = windows_node_plan("openclaude", path).await;
            assert!(review.node_runtime.is_some(), "PATH {front}, npm {npm}");
            assert!(review.dependencies.is_empty());
        }
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn windows_falls_back_when_npm_cannot_confirm_its_runtime() {
    let root = std::env::temp_dir().join(format!("Lumo npm {}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("node.cmd"), "@echo v24.24.0\r\n").unwrap();
    let path = root.to_str().unwrap();
    assert!(windows_node_plan("dsh", path).await.node_runtime.is_some());
    for (output, code) in [
        ("11.0.0", 0),
        (r#"{"npm":"11.0.0","dependencies":{"node":"24.24.0"}}"#, 0),
        (r#"{"npm":"invalid","node":"24.24.0"}"#, 0),
        (r#"{"npm":"11.0.0","node":"24.24.invalid"}"#, 0),
        (r#"{"npm":"11.0.0","node":"26.13.1-rc.1"}"#, 0),
        (r#"{"npm":"11.0.0","node":"24.24.0"}"#, 1),
    ] {
        std::fs::write(root.join("npm.cmd"), format!(
            "@echo off\r\nif \"%~1\"==\"--version\" (echo 11.0.0& exit /b 0)\r\necho {output}\r\nexit /b {code}\r\n"
        )).unwrap();
        for agent in ["dsh", "openclaude"] {
            let review = windows_node_plan(agent, path).await;
            assert!(review.node_runtime.is_some(), "{agent}: {output}");
            assert!(review.dependencies.is_empty());
        }
    }
    // Recipes without a Node requirement still use the regular --version probe.
    let mut other = plan();
    prepare(None, path, &mut other).await.unwrap();
    assert!(other.node_runtime.is_none());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn official_runtime_covers_platforms_and_catalog_requirements() {
    for os in ["macos", "windows", "linux"] {
        for arch in ["aarch64", "x86_64"] {
            for method in Catalog::bundled()
                .unwrap()
                .agents
                .iter()
                .flat_map(|a| &a.methods)
                .filter(|m| m.kind == Kind::NodePackage && m.supports(os, arch))
            {
                let runtime = resolve(method.node.as_deref(), os, arch).unwrap();
                assert!(runtime.url.starts_with("https://nodejs.org/dist/v24."));
                assert_eq!(runtime.sha256.as_ref().unwrap().len(), 64);
                assert_eq!(runtime.entry.ends_with(".exe"), os == "windows");
                assert_eq!(runtime.url.ends_with(".zip"), os == "windows");
            }
        }
    }
    assert!(resolve(Some("99"), "macos", "aarch64").is_err());
    assert!(resolve(None, "windows", "x86").is_err());
    assert!(resolve(None, "unknown", "x86_64").is_err());
}

#[tokio::test]
async fn absent_environment_bootstraps_without_removing_unrelated_blockers() {
    let mut review = plan();
    review.blockers.push("fixture unrelated blocker".into());
    prepare(Some("22"), "", &mut review).await.unwrap();
    assert!(review.node_runtime.is_some());
    assert!(review.dependencies.is_empty());
    assert_eq!(review.blockers, ["fixture unrelated blocker"]);
    let digest = fingerprint(&serde_json::to_value(&review).unwrap());
    review.node_runtime.as_mut().unwrap().version.push('1');
    assert_ne!(digest, fingerprint(&serde_json::to_value(&review).unwrap()));
}

#[cfg(unix)]
#[tokio::test]
async fn usable_system_environment_is_reused_but_missing_npm_and_old_node_are_private() {
    let root = std::env::temp_dir().join(format!("lumo system node {}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    write_executable(&root.join("node"), "#!/bin/sh\necho v24.24.0\n").unwrap();
    write_executable(&root.join("npm"), "#!/bin/sh\necho 11.0.0\n").unwrap();
    let path = root.to_str().unwrap();
    let mut review = plan();
    prepare(Some("22"), path, &mut review).await.unwrap();
    assert!(review.node_runtime.is_none());
    assert_eq!(review.dependencies.len(), 2);
    let mut previous_private = plan();
    previous_private.previous = Some(serde_json::from_value(json!({
        "agentId":"gemini", "methodId":"managed-npm", "generation":uuid::Uuid::new_v4().to_string(),
        "managed":true, "version":"1.2.3", "bins":["gemini"], "entry":null,
        "packages":{"lumoNodeVersion":"24.24.0"}, "installedAt":0
    })).unwrap());
    prepare(Some("22"), path, &mut previous_private)
        .await
        .unwrap();
    assert!(previous_private.node_runtime.is_some());
    assert!(previous_private.dependencies.is_empty());
    std::fs::remove_file(root.join("npm")).unwrap();
    let mut missing = plan();
    prepare(Some("22"), path, &mut missing).await.unwrap();
    assert!(missing.node_runtime.is_some());
    assert!(missing.blockers.is_empty());
    write_executable(&root.join("node"), "#!/bin/sh\necho v16.0.0\n").unwrap();
    write_executable(&root.join("npm"), "#!/bin/sh\nexit 1\n").unwrap();
    let mut old = plan();
    prepare(Some("22"), path, &mut old).await.unwrap();
    assert!(old.node_runtime.is_some());
    assert!(old.blockers.is_empty());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn windows_launchers_are_relocatable_and_wrap_runtime_dependencies() {
    let root = std::env::temp_dir().join(format!("Lumo 中文 windows {}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("node_modules/.bin")).unwrap();
    for name in ["pi-acp", "pi"] {
        std::fs::write(
            root.join(format!("node_modules/.bin/{name}.cmd")),
            "@echo fixture",
        )
        .unwrap();
    }
    launchers(&root, &["pi-acp".into()], &["pi".into()], "windows").unwrap();
    for name in ["pi-acp", "pi"] {
        let text = std::fs::read_to_string(root.join(format!("{LAUNCHERS}/{name}.cmd"))).unwrap();
        assert!(text.contains("setlocal\r\n"));
        assert!(text.contains("%~dp0..\\.lumo-node"));
        assert!(text.contains("%*\r\nexit /b %errorlevel%"));
        assert!(!text.contains(root.to_str().unwrap()));
    }
    assert!(launchers(&root, &["../outside".into()], &[], "windows").is_err());
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn private_runtime_performance_stays_within_install_budgets() {
    use std::time::Instant;
    let root = std::env::temp_dir().join(format!("Lumo 性能基准 {}", uuid::Uuid::new_v4()));
    let stage = root.join("generation");
    std::fs::create_dir_all(stage.join("node_modules/.bin")).unwrap();
    std::fs::create_dir_all(stage.join(format!("{DIRECTORY}/bin"))).unwrap();
    write_executable(
        &stage.join(format!("{DIRECTORY}/bin/node")),
        "#!/bin/sh\nexit 0\n",
    )
    .unwrap();
    write_executable(
        &stage.join("node_modules/.bin/bench"),
        "#!/bin/sh\nexit 0\n",
    )
    .unwrap();
    launchers(&stage, &["bench".into()], &[], "macos").unwrap();
    let entry = stage.join(format!("{LAUNCHERS}/bench"));
    let mut launches = Vec::new();
    for _ in 0..20 {
        let started = Instant::now();
        let status = Command::new(&entry)
            .env("PATH", "/usr/bin:/bin")
            .status()
            .await
            .unwrap();
        assert!(status.success());
        launches.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    launches.sort_by(f64::total_cmp);
    let p95 = launches[((launches.len() as f64 * 0.95).ceil() as usize).saturating_sub(1)];
    assert!(
        p95 < 500.0,
        "private launcher p95 exceeded 500ms: {p95:.1}ms"
    );

    let archive = root.join("payload.tgz");
    let content = vec![b'x'; 1024 * 1024];
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::fast(),
    ));
    let mut header = tar::Header::new_gnu();
    header.set_size(content.len() as u64);
    header.set_mode(0o644);
    header.set_cksum();
    tar.append_data(
        &mut header,
        "node/lib/node_modules/npm/package.json",
        content.as_slice(),
    )
    .unwrap();
    std::fs::write(&archive, tar.into_inner().unwrap().finish().unwrap()).unwrap();
    let mut extraction = Vec::new();
    for index in 0..5 {
        let target = root.join(format!("extract-{index}"));
        let started = Instant::now();
        archive::extract::extract_node(&archive, &target, "node", None).unwrap();
        extraction.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    extraction.sort_by(f64::total_cmp);
    let extract_p95 =
        extraction[((extraction.len() as f64 * 0.95).ceil() as usize).saturating_sub(1)];
    assert!(
        extract_p95 < 1500.0,
        "1MiB extraction p95 exceeded 1.5s: {extract_p95:.1}ms"
    );
    println!(
        "CLI_PERF {{\"launcherP95Ms\":{p95:.2},\"extract1MiBP95Ms\":{extract_p95:.2},\"launchSamples\":20,\"extractSamples\":5}}"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn relocated_launcher_uses_its_own_node_and_preserves_arguments_and_status() {
    let root = std::env::temp_dir().join(format!("Lumo 中文 runtime {}", uuid::Uuid::new_v4()));
    let stage = root.join("staging");
    std::fs::create_dir_all(stage.join("node_modules/.bin")).unwrap();
    std::fs::create_dir_all(stage.join(format!("{DIRECTORY}/bin"))).unwrap();
    write_executable(
        &stage.join(format!("{DIRECTORY}/bin/node")),
        "#!/bin/sh\nprintf 'PRIVATE_NODE\\n'\nprintf '<%s>\\n' \"$@\"\nexit 7\n",
    )
    .unwrap();
    write_executable(
        &stage.join("node_modules/.bin/gemini"),
        "#!/usr/bin/env node\n",
    )
    .unwrap();
    launchers(&stage, &["gemini".into()], &[], "macos").unwrap();
    let active = root.join("active generation");
    std::fs::rename(&stage, &active).unwrap();
    let output = Command::new(active.join(format!("{LAUNCHERS}/gemini")))
        .args(["two words", "中文参数", "$(literal)"])
        .env("PATH", "/usr/bin:/bin")
        .output()
        .await
        .unwrap();
    let text = String::from_utf8(output.stdout).unwrap();
    assert!(text.starts_with("PRIVATE_NODE\n"));
    assert!(text.contains("<two words>\n<中文参数>\n<$(literal)>"));
    assert_eq!(output.status.code(), Some(7));
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn private_runtime_install_update_failure_cancel_and_remove_are_atomic() {
    use axum::{routing::get, Router};
    let root = std::env::temp_dir().join(format!("Lumo no environment {}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
        Vec::new(),
        flate2::Compression::fast(),
    ));
    let node = br##"#!/bin/sh
case "$1" in
  --version) echo v24.24.0;;
  *npm-cli.js)
    shift
    case "$1" in
      --version) echo 11.0.0;;
      view) echo 1.2.3;;
      install)
        /bin/mkdir -p node_modules/.bin
        printf '#!/usr/bin/env node\n' > node_modules/.bin/gemini
        /bin/chmod +x node_modules/.bin/gemini;;
      *) exit 9;;
    esac;;
  *) echo fixture-gemini-1.2.3;;
esac
"##;
    for (name, bytes) in [
        ("bin/node", &node[..]),
        ("lib/node_modules/npm/bin/npm-cli.js", &b"fixture"[..]),
    ] {
        let mut header = tar::Header::new_gnu();
        header.set_size(bytes.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        tar.append_data(&mut header, format!("node-fixture/{name}"), bytes)
            .unwrap();
    }
    let bytes = tar.into_inner().unwrap().finish().unwrap();
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let routes = Router::new().route(
        "/node.tar.gz",
        get(move || {
            let bytes = bytes.clone();
            async move { bytes }
        }),
    );
    let server = tokio::spawn(async move {
        axum::serve(listener, routes).await.unwrap();
    });
    let manager = crate::installations::Installations::open(&root.join("tasks")).unwrap();
    let begin = || {
        let Begin::New(lease) = manager
            .begin(
                &uuid::Uuid::new_v4().to_string(),
                Target {
                    kind: TargetKind::Cli,
                    id: "gemini".into(),
                },
                &json!({}),
            )
            .unwrap()
        else {
            panic!()
        };
        lease
    };
    let mut review = plan();
    review
        .packages
        .insert("@google/gemini-cli".into(), "1.2.3".into());
    review.node_runtime = Some(archive::Resolved {
        format: archive::Format::TarGz,
        version: "24.24.0".into(),
        url: format!("http://{address}/node.tar.gz"),
        sha256: Some(sha),
        size: None,
        prefix: "node-fixture".into(),
        entry: "bin/node".into(),
        metadata_sha256: "fixture".into(),
    });
    // No node or npm on PATH. Only operating-system utilities are available.
    let lease = begin();
    execute(&root, "/usr/bin:/bin", &review, &lease.context())
        .await
        .unwrap();
    lease.finish(Ok(())).unwrap();
    let old = installed(&root, "gemini").unwrap().unwrap();
    assert!(old.packages.contains_key("lumoNodeVersion"));
    let search = managed_path(&root, "/usr/bin:/bin");
    let entry = crate::resolve_command("gemini", &search).unwrap();
    assert!(entry.contains(LAUNCHERS));
    let output = Command::new(&entry)
        .arg("--version")
        .env("PATH", "/usr/bin:/bin")
        .output()
        .await
        .unwrap();
    assert!(output.status.success());
    assert!(String::from_utf8_lossy(&output.stdout).contains("fixture-gemini-1.2.3"));
    review.action = "update".into();
    review.previous = Some(old.clone());
    // Bad runtime bytes fail before activation and do not poison the cache.
    review.node_runtime.as_mut().unwrap().sha256 = Some("0".repeat(64));
    let lease = begin();
    let result = execute(&root, "/usr/bin:/bin", &review, &lease.context()).await;
    assert!(result.is_err());
    lease.finish(result).unwrap();
    assert_eq!(installed(&root, "gemini").unwrap(), Some(old.clone()));
    let cancel_id = uuid::Uuid::new_v4().to_string();
    let Begin::New(lease) = manager
        .begin(
            &cancel_id,
            Target {
                kind: TargetKind::Cli,
                id: "gemini".into(),
            },
            &json!({}),
        )
        .unwrap()
    else {
        panic!()
    };
    manager.cancel(&cancel_id).unwrap();
    let result = execute(&root, "/usr/bin:/bin", &review, &lease.context()).await;
    assert!(result.is_err());
    lease.finish(result).unwrap();
    assert_eq!(installed(&root, "gemini").unwrap(), Some(old.clone()));
    // Retrying after failure/cancellation can use the verified download cache
    // and activates a new private generation; the old one remains intact.
    review.node_runtime.as_mut().unwrap().sha256 = Some(old.packages["lumoNodeSha256"].clone());
    let lease = begin();
    execute(&root, "/usr/bin:/bin", &review, &lease.context())
        .await
        .unwrap();
    lease.finish(Ok(())).unwrap();
    let updated = installed(&root, "gemini").unwrap().unwrap();
    assert_ne!(updated.generation, old.generation);
    assert!(root
        .join("cli/gemini/releases")
        .join(&old.generation)
        .exists());
    review.previous = Some(updated);
    review.action = "remove".into();
    review.node_runtime = None;
    let lease = begin();
    execute(&root, "/usr/bin:/bin", &review, &lease.context())
        .await
        .unwrap();
    lease.finish(Ok(())).unwrap();
    assert!(installed(&root, "gemini").unwrap().is_none());
    assert!(crate::resolve_command("gemini", &managed_path(&root, "/usr/bin:/bin")).is_none());
    server.abort();
    std::fs::remove_dir_all(root).unwrap();
}

/// Explicit network acceptance, also runnable on Windows CI. The Agent package
/// is a local fixture; the Node/npm distribution and process execution are real.
#[tokio::test]
#[ignore = "downloads the official Node distribution; run explicitly for native acceptance"]
async fn official_distribution_runs_npm_and_relocated_cli_without_system_node() {
    let root = std::env::temp_dir().join(format!("Lumo 纯净环境 {}", uuid::Uuid::new_v4()));
    let stage = root.join("stage");
    std::fs::create_dir_all(&stage).unwrap();
    let manager = crate::installations::Installations::open(&root.join("tasks")).unwrap();
    let Begin::New(lease) = manager
        .begin(
            &uuid::Uuid::new_v4().to_string(),
            Target {
                kind: TargetKind::Cli,
                id: "gemini".into(),
            },
            &json!({}),
        )
        .unwrap()
    else {
        panic!()
    };
    let context = lease.context();
    let runtime = resolve(Some("24.22.1"), system(), std::env::consts::ARCH).unwrap();
    let base = if cfg!(windows) {
        let system_root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap();
        std::env::join_paths([system_root.join("System32"), system_root])
            .unwrap()
            .to_string_lossy()
            .into_owned()
    } else {
        "/usr/bin:/bin:/usr/sbin:/sbin".into()
    };
    let mut dependencies = BTreeMap::new();
    let search = install(&runtime, &stage, &root, &base, &context, &mut dependencies)
        .await
        .unwrap();
    let package = root.join("fixture.tgz");
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
        std::fs::File::create(&package).unwrap(),
        flate2::Compression::fast(),
    ));
    for (name, bytes) in [
        ("package.json", &br#"{"name":"lumo-runtime-smoke","version":"1.0.0","bin":{"gemini":"cli.js"}}"#[..]),
        ("cli.js", &b"#!/usr/bin/env node\nconsole.log(JSON.stringify({node:process.execPath,args:process.argv.slice(2)}));\n"[..]),
    ] {
        let mut header = tar::Header::new_gnu(); header.set_size(bytes.len() as u64); header.set_mode(0o755); header.set_cksum();
        tar.append_data(&mut header, format!("package/{name}"), bytes).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap();
    std::fs::write(
        stage.join("package.json"),
        br#"{"name":"lumo-smoke","version":"1.0.0","private":true}"#,
    )
    .unwrap();
    run(
        dependencies.get("npm").unwrap(),
        &vec![
            "install".into(),
            "--offline".into(),
            "--ignore-scripts".into(),
            "--no-audit".into(),
            "--no-fund".into(),
            "--package-lock=false".into(),
            package.to_string_lossy().into_owned(),
        ],
        &stage,
        &search,
        &context,
    )
    .await
    .unwrap();
    launchers(&stage, &["gemini".into()], &[], system()).unwrap();
    let active = root.join("active generation");
    // Exercise the production activation path, including its bounded retry
    // for Windows sharing locks after the real Node/npm processes exit.
    activate_directory(&stage, &active).await.unwrap();
    let suffix = if cfg!(windows) {
        "gemini.cmd"
    } else {
        "gemini"
    };
    let output = Command::new(active.join(LAUNCHERS).join(suffix))
        .args(["two words", "中文参数", "$(literal)"])
        .env("PATH", &base)
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(std::fs::canonicalize(answer["node"].as_str().unwrap())
        .unwrap()
        .starts_with(std::fs::canonicalize(active.join(DIRECTORY)).unwrap()));
    assert_eq!(
        answer["args"],
        json!(["two words", "中文参数", "$(literal)"])
    );
    println!(
        "official Node {}: real npm install and relocated CLI passed on {} {} with an OS-only PATH",
        runtime.version,
        system(),
        std::env::consts::ARCH
    );
    lease.finish(Ok(())).unwrap();
    // A just-exited Node process or a Windows scanner can briefly hold files.
    let mut attempt = 0u32;
    loop {
        match tokio::fs::remove_dir_all(&root).await {
            Ok(()) => break,
            Err(error)
                if cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)) && attempt < 7 =>
            {
                tokio::time::sleep(std::time::Duration::from_millis(50 * (1 << attempt.min(4))))
                    .await;
                attempt += 1;
            }
            Err(error) => panic!("Failed to clean up the Node/npm test fixture: {error}"),
        }
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "downloads Node and the official Codex npm package; explicit end-to-end acceptance"]
async fn official_codex_install_runs_without_system_node_or_npm() {
    let root = std::env::temp_dir().join(format!("Lumo Codex 纯净环境 {}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let manager = crate::installations::Installations::open(&root.join("tasks")).unwrap();
    let Begin::New(lease) = manager
        .begin(
            &uuid::Uuid::new_v4().to_string(),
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
    let base = "/usr/bin:/bin:/usr/sbin:/sbin";
    let review = super::super::prepare(
        &root,
        base,
        "codex",
        "managed-npm",
        "install",
        system(),
        std::env::consts::ARCH,
    )
    .await
    .unwrap();
    assert!(review.blockers.is_empty(), "{:?}", review.blockers);
    assert!(review.node_runtime.is_some());
    execute(&root, base, &review, &lease.context())
        .await
        .unwrap();
    let record = installed(&root, "codex").unwrap().unwrap();
    let entry = crate::resolve_command("codex", &managed_path(&root, base)).unwrap();
    assert!(entry.contains(LAUNCHERS));
    let output = Command::new(&entry)
        .arg("--version")
        .env("PATH", base)
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("codex"));
    println!("official @openai/codex {} installed and launched with private Node {} on {} {} (OS-only PATH)", record.version, record.packages["lumoNodeVersion"], system(), std::env::consts::ARCH);
    lease.finish(Ok(())).unwrap();
    std::fs::remove_dir_all(root).unwrap();
}
