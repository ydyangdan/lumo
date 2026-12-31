use super::*;
use crate::host_team::tests::{spec, task, TestRoot};
use std::{fs, process::Command};

struct Fixture {
    source: PathBuf,
    store: HostStore,
    root: TestRoot,
}
impl Fixture {
    fn new(tasks: Vec<Task>) -> Self {
        let root =
            std::env::temp_dir().join(format!("lumo-collaboration-{}", uuid::Uuid::new_v4()));
        let source = root.join("project");
        fs::create_dir_all(&source).unwrap();
        for args in [
            vec!["init", "--quiet"],
            vec!["config", "core.autocrlf", "false"],
            vec!["config", "user.name", "QA"],
            vec!["config", "user.email", "qa@local.invalid"],
        ] {
            assert!(Command::new("git")
                .args(args)
                .current_dir(&source)
                .status()
                .unwrap()
                .success());
        }
        fs::write(source.join("base.txt"), "baseline\n").unwrap();
        workcopy::git(&source, &["add", "."]).unwrap();
        workcopy::git(&source, &["commit", "--quiet", "-m", "baseline"]).unwrap();
        let store = HostStore::open(&root.join("state")).unwrap();
        schema(&store).unwrap();
        let mut spec = spec();
        spec.workcopy_policy = Some(POLICY.into());
        for member in &mut spec.members {
            member.request.cwd = source.to_string_lossy().into();
        }
        spec.team.tasks = tasks;
        submit(&store, spec).unwrap();
        Self {
            source,
            store,
            root: TestRoot(root),
        }
    }
    fn dispatch(&self) -> (Launch, ExecutionTarget) {
        let launch = dispatch(&self.store, "team").unwrap().unwrap();
        let prepared = prepare(&self.store, "team", &launch.attempt.run_id)
            .unwrap()
            .unwrap();
        (launch, prepared.target)
    }
    fn clone_from(source: &Path, tasks: Vec<Task>) -> Self {
        Self::clone_into(source, tasks, "project")
    }
    fn clone_into(source: &Path, tasks: Vec<Task>, name: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "lumo-collaboration-remote-{}",
            uuid::Uuid::new_v4()
        ));
        let project = root.join(name);
        fs::create_dir_all(&root).unwrap();
        assert!(Command::new("git")
            .args([
                "clone",
                "--quiet",
                "--no-hardlinks",
                "--config",
                "core.autocrlf=false",
                source.to_str().unwrap(),
                project.to_str().unwrap()
            ])
            .status()
            .unwrap()
            .success());
        let store = HostStore::open(&root.join("state")).unwrap();
        schema(&store).unwrap();
        let mut spec = spec();
        spec.workcopy_policy = Some(POLICY.into());
        for member in &mut spec.members {
            member.request.cwd = project.to_string_lossy().into();
        }
        spec.team.tasks = tasks;
        submit(&store, spec).unwrap();
        Self {
            source: project,
            store,
            root: TestRoot(root),
        }
    }
    fn finish(&self, launch: &Launch, text: String) {
        let result = TurnResult {
            status: "succeeded".into(),
            text,
            thread: None,
            goal: None,
        };
        capture(&self.store, "team", &launch.attempt.run_id, &result).unwrap();
        finish(&self.store, "team", &launch.attempt.run_id, result).unwrap();
    }
}

#[test]
fn fixture_releases_the_database_before_removing_the_project() {
    let f = Fixture::new(vec![task("code", "role1", "write", &[], &[])]);
    let path = f.root.to_path_buf();
    assert!(path.try_exists().unwrap());
    drop(f);
    assert!(!path.try_exists().unwrap());
}

fn report() -> String {
    "<lumo-team>{\"state\":\"continue\",\"tasks\":[]}</lumo-team>".into()
}

fn record_success(store: &HostStore, run: &str) {
    store.claim(run, "session", "agent.run", &json!({})).unwrap();
    store.transition(run, "running", &Value::Null).unwrap();
    store.transition(run, "succeeded", &Value::Null).unwrap();
}

#[test]
fn restart_requires_the_writers_own_snapshot_before_releasing_dependents() {
    for captured in [false, true] {
        let f = Fixture::new(vec![
            task("write", "role1", "write", &["a.txt"], &[]),
            task("review", "role2", "read", &[], &["write"]),
        ]);
        let (launch, target) = f.dispatch();
        let run = &launch.attempt.run_id;
        let path = Path::new(&target.working_directory).join("a.txt");
        fs::write(&path, "original\n").unwrap();
        record_success(&f.store, run);
        if captured {
            let result = f.store.execution_result(run).unwrap().unwrap();
            capture(&f.store, "team", run, &result).unwrap();
        }
        // Simulate an edit between the persisted receipt and host recovery.
        fs::write(&path, "later\n").unwrap();
        recover(&f.store).unwrap();
        let value = get(&f.store, "team").unwrap();
        assert!(value.active.is_empty());
        assert_eq!(value.spec.team.tasks[1].status, "pending");
        let state = value.collaboration.as_ref().unwrap();
        assert_eq!(state.manifests.len(), usize::from(captured));
        assert_eq!(fs::read_to_string(&path).unwrap(), "later\n");
        assert!(!f.source.join("a.txt").exists());
        let head = f.store.head().unwrap();
        recover(&f.store).unwrap();
        assert_eq!(f.store.head().unwrap(), head);
        if captured {
            assert_eq!(value.spec.team.tasks[0].status, "completed");
            control(&f.store, "resume", "team", "session", "resume", None).unwrap();
            let (_, next) = f.dispatch();
            assert_eq!(next.task_id, "review");
            let input = Path::new(&next.working_directory).join("a.txt");
            assert_eq!(fs::read_to_string(input).unwrap(), "original\n");
        } else {
            assert_eq!(value.spec.team.tasks[0].status, "error");
            assert_eq!(value.spec.team.status, "error");
            assert_eq!(state.attempts[0].result_status.as_deref(), Some("failed"));
            assert!(dispatch(&f.store, "team").unwrap().is_none());
        }
    }
}

#[test]
fn restart_accepts_source_readonly_success_without_a_manifest() {
    let f = Fixture::new(vec![task("read", "role1", "read", &[], &[])]);
    let (launch, target) = f.dispatch();
    assert!(target.workcopy_id.starts_with("source-readonly-"));
    record_success(&f.store, &launch.attempt.run_id);
    recover(&f.store).unwrap();
    let value = get(&f.store, "team").unwrap();
    assert_eq!(value.spec.team.tasks[0].status, "completed");
}

#[test]
fn parallel_writers_are_isolated_and_review_reads_the_combined_snapshot_before_final_merge() {
    let a = task("a", "role1", "write", &["a.txt"], &[]);
    let b = task("b", "role2", "write", &["b.txt"], &[]);
    let mut review = task("review", "role3", "read", &[], &["a", "b"]);
    review.phase = "review".into();
    let f = Fixture::new(vec![a, b, review]);
    let original_head = workcopy::head(&f.source).unwrap();
    let (a, at) = f.dispatch();
    let (b, bt) = f.dispatch();
    assert_ne!(at.working_directory, bt.working_directory);
    assert_eq!(get(&f.store, "team").unwrap().active.len(), 2);
    fs::write(Path::new(&at.working_directory).join("a.txt"), "A\n").unwrap();
    fs::write(Path::new(&bt.working_directory).join("b.txt"), "B\n").unwrap();
    assert!(!f.source.join("a.txt").exists());
    assert!(!Path::new(&at.working_directory).join("b.txt").exists());
    f.finish(&a, report());
    f.finish(&b, report());
    let (review, rt) = f.dispatch();
    assert_eq!(
        fs::read_to_string(Path::new(&rt.working_directory).join("a.txt")).unwrap(),
        "A\n"
    );
    assert_eq!(
        fs::read_to_string(Path::new(&rt.working_directory).join("b.txt")).unwrap(),
        "B\n"
    );
    let value = get(&f.store, "team").unwrap();
    let snapshot = review::snapshot(&value);
    f.finish(&review,format!("<lumo-team>{}</lumo-team>",json!({"state":"complete","tasks":[],"review":{"snapshot":snapshot,"verdict":"pass","evidence":["read actual a.txt and b.txt in combined workcopy"],"checks":[]}})));
    let (value, _) = prepare_integration(&f.store, "team", "session").unwrap();
    let integration = value
        .collaboration
        .as_ref()
        .unwrap()
        .integration
        .as_ref()
        .unwrap();
    assert_eq!(workcopy::head(&f.source).unwrap(), original_head);
    assert!(!f.source.join("a.txt").exists());
    fs::write(f.source.join("user-note.txt"), "preserve user draft\n").unwrap();
    assert!(finalize(
        &f.store,
        "reject-dirty-target",
        "team",
        "session",
        &integration.id
    )
    .is_err());
    assert_eq!(
        fs::read_to_string(f.source.join("user-note.txt")).unwrap(),
        "preserve user draft\n"
    );
    fs::remove_file(f.source.join("user-note.txt")).unwrap();
    let original_branch = workcopy::git(&f.source, &["symbolic-ref", "--short", "HEAD"]).unwrap();
    workcopy::git(&f.source, &["switch", "-c", "user-other-target"]).unwrap();
    assert!(finalize(
        &f.store,
        "reject-changed-branch",
        "team",
        "session",
        &integration.id
    )
    .is_err());
    workcopy::git(&f.source, &["switch", &original_branch]).unwrap();
    finalize(
        &f.store,
        "accept-integration",
        "team",
        "session",
        &integration.id,
    )
    .unwrap();
    assert_eq!(fs::read_to_string(f.source.join("a.txt")).unwrap(), "A\n");
    assert_eq!(fs::read_to_string(f.source.join("b.txt")).unwrap(), "B\n");
    finalize(
        &f.store,
        "accept-integration",
        "team",
        "session",
        &integration.id,
    )
    .unwrap();
    assert_eq!(workcopy::head(&f.source).unwrap(), integration.commit);
}

#[test]
fn overlapping_writes_keep_separate_workcopies_and_conflicts_never_touch_the_source() {
    let f = Fixture::new(vec![
        task("a", "role1", "write", &["base.txt"], &[]),
        task("b", "role2", "write", &["base.txt"], &[]),
    ]);
    let (a, at) = f.dispatch();
    let (b, bt) = f.dispatch();
    fs::write(
        Path::new(&at.working_directory).join("base.txt"),
        "change A\n",
    )
    .unwrap();
    fs::write(
        Path::new(&bt.working_directory).join("base.txt"),
        "change B\n",
    )
    .unwrap();
    f.finish(&a, report());
    f.finish(&b, report());
    assert!(prepare_integration(&f.store, "team", "session").is_err());
    assert_eq!(
        fs::read_to_string(f.source.join("base.txt")).unwrap(),
        "baseline\n"
    );
    assert!(Path::new(&at.working_directory).exists());
    assert!(Path::new(&bt.working_directory).exists());
}

#[test]
fn checkpoint_continuation_uses_the_saved_attempt_snapshot_and_keeps_the_old_scene() {
    let f = Fixture::new(vec![task("large", "role1", "write", &[], &[])]);
    let (first, target) = f.dispatch();
    fs::write(
        Path::new(&target.working_directory).join("partial.txt"),
        "saved stage\n",
    )
    .unwrap();
    let mut db = f.store.connection().unwrap();
    let tx = db.transaction().unwrap();
    let mut value = read(&tx, "team").unwrap();
    value.active[0].checkpoint_revision = Some(value.spec.team.revision);
    save(&tx, &mut value, None).unwrap();
    tx.commit().unwrap();
    f.finish(
        &first,
        "saved stage <lumo-checkpoint>partial</lumo-checkpoint>".into(),
    );
    let (second, next) = f.dispatch();
    assert_ne!(first.attempt.run_id, second.attempt.run_id);
    assert_eq!(
        next.source_attempt_id.as_deref(),
        Some(first.attempt.run_id.as_str())
    );
    assert_ne!(target.working_directory, next.working_directory);
    assert_eq!(
        fs::read_to_string(Path::new(&next.working_directory).join("partial.txt")).unwrap(),
        "saved stage\n"
    );
    assert!(Path::new(&target.working_directory).exists());
}

#[test]
fn dirty_source_refuses_isolation_and_preserves_the_index_and_files() {
    let f = Fixture::new(vec![task("a", "role1", "write", &[], &[])]);
    fs::write(f.source.join("base.txt"), "user uncommitted\n").unwrap();
    workcopy::git(&f.source, &["add", "base.txt"]).unwrap();
    let before = workcopy::git(&f.source, &["diff", "--cached", "--binary"]).unwrap();
    let launch = dispatch(&f.store, "team").unwrap().unwrap();
    assert!(prepare(&f.store, "team", &launch.attempt.run_id)
        .unwrap_err_string()
        .contains("未提交"));
    assert_eq!(
        workcopy::git(&f.source, &["diff", "--cached", "--binary"]).unwrap(),
        before
    );
    assert_eq!(
        fs::read_to_string(f.source.join("base.txt")).unwrap(),
        "user uncommitted\n"
    );
}

#[test]
fn final_merge_requires_a_current_independent_review_and_clean_unchanged_target() {
    let f = Fixture::new(vec![task("a", "role1", "write", &[], &[])]);
    let (a, target) = f.dispatch();
    fs::write(Path::new(&target.working_directory).join("a.txt"), "A\n").unwrap();
    f.finish(&a, report());
    let (value, _) = prepare_integration(&f.store, "team", "session").unwrap();
    let integration = value
        .collaboration
        .as_ref()
        .unwrap()
        .integration
        .as_ref()
        .unwrap();
    assert!(finalize(
        &f.store,
        "missing-review",
        "team",
        "session",
        &integration.id
    )
    .is_err());
    assert!(!f.source.join("a.txt").exists());
    assert!(prepare_integration(&f.store, "team", "other-session").is_err());
}

#[test]
fn real_bundle_transfer_checks_remote_objects_and_combined_review_sees_the_import() {
    check_bundle_transfer("project");
}

#[cfg(windows)]
#[test]
fn windows_long_source_exports_and_imports_a_real_bundle() {
    use std::os::windows::ffi::OsStrExt;
    // Even a short TEMP should put the original loose export ref beyond MAX_PATH.
    let temp_len = std::env::temp_dir().as_os_str().encode_wide().count();
    let project = format!("项目 & x{}", "x".repeat(51usize.saturating_sub(temp_len)));
    check_bundle_transfer(&project);
}

fn check_bundle_transfer(project: &str) {
    let local_task = task("delegated", "role1", "read", &[], &[]);
    let mut reviewer = task("review", "role3", "read", &[], &["delegated"]);
    reviewer.phase = "review".into();
    let local = Fixture::new(vec![local_task, reviewer]);
    let remote = Fixture::clone_into(
        &local.source,
        vec![task("remote-code", "role1", "write", &[], &[])],
        project,
    );
    let (local_launch, _) = local.dispatch();
    let (remote_launch, target) = remote.dispatch();
    fs::write(
        Path::new(&target.working_directory).join("remote.txt"),
        "real transferred output\n",
    )
    .unwrap();
    remote.finish(&remote_launch, report());
    let remote_state = get(&remote.store, "team").unwrap().collaboration.unwrap();
    let manifest = remote_state.manifests[0].clone();
    let exported = export_bundle(&remote.store, "team", "session", &manifest.id).unwrap();
    let source = RemoteSource {
        device_task_id: Some("device-task-real".into()),
        device_id: "remote-device".into(),
        workflow_id: "team".into(),
        task_id: "remote-code".into(),
        attempt_id: remote_launch.attempt.run_id.clone(),
        session_id: "session".into(),
        local_task_id: "delegated".into(),
        local_attempt_id: local_launch.attempt.run_id.clone(),
    };
    let mut remote_record = RemoteExecution {
        local_task_id: "delegated".into(),
        local_attempt_id: local_launch.attempt.run_id.clone(),
        device_task_id: "device-task-real".into(),
        device_id: "remote-device".into(),
        remote_session_id: Some("session".into()),
        status: "running".into(),
        updated_at: 0,
        confirmation: None,
        confirmation_received_at: None,
        disposition: None,
    };
    track_remote(&local.store, "team", "session", remote_record.clone()).unwrap();
    local.finish(&local_launch, report());
    let blocked = dispatch(&local.store, "team").unwrap().unwrap();
    assert!(blocked.attempt.run_id.is_empty());
    assert_eq!(
        get(&local.store, "team").unwrap().spec.team.status,
        "waiting"
    );
    remote_record.status = "completed".into();
    track_remote(&local.store, "team", "session", remote_record.clone()).unwrap();
    assert_eq!(
        get(&local.store, "team").unwrap().spec.team.status,
        "waiting"
    );
    let revision = get(&local.store, "team").unwrap().revision;
    track_remote(&local.store, "team", "session", remote_record).unwrap();
    assert_eq!(get(&local.store, "team").unwrap().revision, revision);
    let (imported, _) = import_bundle(
        &local.store,
        "take-remote-output",
        "team",
        "session",
        source.clone(),
        manifest.clone(),
        exported["bundleBase64"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(imported.collaboration.as_ref().unwrap().imports.len(), 1);
    assert_eq!(imported.spec.team.status, "active");
    assert!(!local.source.join("remote.txt").exists());
    let diff = immutable_diff(
        &local.store,
        "team",
        "session",
        &manifest.id,
        Some("remote.txt"),
        0,
    )
    .unwrap();
    assert!(diff["text"]
        .as_str()
        .unwrap()
        .contains("+real transferred output"));
    assert!(immutable_diff(
        &local.store,
        "team",
        "session",
        &manifest.id,
        Some("unrelated.txt"),
        0
    )
    .is_err());
    let mut publish = imported.clone();
    publish.governance = Some(governance::State {
        kind: "general".into(),
        complexity: None,
        brief: String::new(),
        reviewer_id: "role3".into(),
        reason: "QA".into(),
        proposals: vec![],
        coordinated_through: None,
        interaction: None,
        artifacts: vec![],
        final_artifacts: vec![],
    });
    let task = publish
        .spec
        .team
        .tasks
        .iter()
        .find(|t| t.id == "delegated")
        .unwrap()
        .clone();
    governance::finish(&mut publish,&task,&format!("<lumo-team>{}</lumo-team>",json!({"state":"continue","tasks":[],"artifacts":[{"path":"remote.txt","title":"远端成果","workingDirectory":"/forged-directory"}]})),true).unwrap();
    let registered = &publish.governance.as_ref().unwrap().artifacts[0];
    assert_eq!(
        registered.manifest_id.as_deref(),
        Some(manifest.id.as_str())
    );
    assert_ne!(
        registered.working_directory.as_deref(),
        Some(local.source.to_str().unwrap())
    );
    assert!(Path::new(registered.working_directory.as_ref().unwrap())
        .join("remote.txt")
        .is_file());
    assert_eq!(
        immutable_diff(
            &local.store,
            "team",
            "session",
            &imported.collaboration.as_ref().unwrap().imports[0].id,
            None,
            0
        )
        .unwrap()["manifestId"],
        manifest.id
    );
    import_bundle(
        &local.store,
        "take-remote-output",
        "team",
        "session",
        source,
        manifest,
        exported["bundleBase64"].as_str().unwrap(),
    )
    .unwrap();
    let (_review, review_target) = local.dispatch();
    assert_eq!(
        fs::read_to_string(Path::new(&review_target.working_directory).join("remote.txt")).unwrap(),
        "real transferred output\n"
    );
    assert!(!local.source.join("remote.txt").exists());
}

#[test]
fn tampered_remote_manifest_and_unrelated_attempt_are_rejected_without_source_writes() {
    let local = Fixture::new(vec![task("delegated", "role1", "read", &[], &[])]);
    let remote = Fixture::clone_from(
        &local.source,
        vec![task("remote-code", "role1", "write", &[], &[])],
    );
    let (local_launch, _) = local.dispatch();
    let (remote_launch, target) = remote.dispatch();
    fs::write(
        Path::new(&target.working_directory).join("remote.txt"),
        "actual\n",
    )
    .unwrap();
    remote.finish(&remote_launch, report());
    let manifest = get(&remote.store, "team")
        .unwrap()
        .collaboration
        .unwrap()
        .manifests[0]
        .clone();
    let exported = export_bundle(&remote.store, "team", "session", &manifest.id).unwrap();
    let mut source = RemoteSource {
        device_task_id: None,
        device_id: "remote-device".into(),
        workflow_id: "team".into(),
        task_id: "remote-code".into(),
        attempt_id: remote_launch.attempt.run_id.clone(),
        session_id: "session".into(),
        local_task_id: "delegated".into(),
        local_attempt_id: "wrong-attempt".into(),
    };
    assert!(import_bundle(
        &local.store,
        "wrong-origin",
        "team",
        "session",
        source.clone(),
        manifest.clone(),
        exported["bundleBase64"].as_str().unwrap()
    )
    .is_err());
    source.local_attempt_id = local_launch.attempt.run_id;
    let mut forged = manifest;
    forged.files[0].object_id = Some("0".repeat(40));
    assert!(import_bundle(
        &local.store,
        "tampered-manifest",
        "team",
        "session",
        source,
        forged,
        exported["bundleBase64"].as_str().unwrap()
    )
    .is_err());
    assert!(get(&local.store, "team")
        .unwrap()
        .collaboration
        .unwrap()
        .imports
        .is_empty());
    assert!(!local.source.join("remote.txt").exists());
}

#[test]
fn immutable_diff_is_paginated_and_ignores_later_live_workcopy_edits() {
    let f = Fixture::new(vec![task("a", "role1", "write", &[], &[])]);
    let (launch, target) = f.dispatch();
    let content = (0..12000)
        .map(|i| format!("line {i}\n"))
        .collect::<String>();
    fs::write(
        Path::new(&target.working_directory).join("large.txt"),
        &content,
    )
    .unwrap();
    f.finish(&launch, report());
    let manifest = get(&f.store, "team")
        .unwrap()
        .collaboration
        .unwrap()
        .manifests[0]
        .clone();
    let first = immutable_diff(
        &f.store,
        "team",
        "session",
        &manifest.id,
        Some("large.txt"),
        0,
    )
    .unwrap();
    assert!(first["nextOffset"].as_u64().is_some());
    assert_eq!(first["text"].as_str().unwrap().chars().count(), 32000);
    fs::write(
        Path::new(&target.working_directory).join("large.txt"),
        "unrelated later edit\n",
    )
    .unwrap();
    let unchanged = immutable_diff(
        &f.store,
        "team",
        "session",
        &manifest.id,
        Some("large.txt"),
        0,
    )
    .unwrap();
    assert_eq!(first, unchanged);
    assert!(immutable_diff(&f.store, "team", "other-session", &manifest.id, None, 0).is_err());
}

#[test]
fn remote_abandon_requires_a_fresh_terminal_receipt_and_explicit_side_effect_check() {
    let f = Fixture::new(vec![task("delegated", "role1", "read", &[], &[])]);
    let (launch, _) = f.dispatch();
    let remote = RemoteExecution {
        local_task_id: "delegated".into(),
        local_attempt_id: launch.attempt.run_id.clone(),
        device_task_id: "remote-failed".into(),
        device_id: "remote-device".into(),
        remote_session_id: Some("remote-session".into()),
        status: "error".into(),
        updated_at: 0,
        confirmation: None,
        confirmation_received_at: None,
        disposition: None,
    };
    track_remote(&f.store, "team", "session", remote.clone()).unwrap();
    f.finish(&launch, report());
    let request = ResolveRemote {
        device_task_id: remote.device_task_id.clone(),
        action: "abandon".into(),
        reason: "远端测试环境已停止，保留失败证据".into(),
        side_effects_checked: true,
        role_id: None,
        instruction: None,
        reuse_manifest_ids: vec![],
    };
    assert!(resolve_remote(
        &f.store,
        "no-stop-proof",
        "team",
        "session",
        request.clone()
    )
    .is_err());
    let mut confirmed = remote.clone();
    confirmed.confirmation = Some(RemoteConfirmation {
        task_id: remote.device_task_id.clone(),
        session_id: "remote-session".into(),
        terminal_state: "failed".into(),
        quiescent: true,
        receipt_id: "actual-host-receipt".into(),
    });
    track_remote(&f.store, "team", "session", confirmed).unwrap();
    let mut unchecked = request.clone();
    unchecked.side_effects_checked = false;
    assert!(resolve_remote(
        &f.store,
        "no-side-effect-check",
        "team",
        "session",
        unchecked
    )
    .is_err());
    let (resolved, _) = resolve_remote(
        &f.store,
        "explicit-abandon",
        "team",
        "session",
        request.clone(),
    )
    .unwrap();
    assert!(remote_blocker(&resolved).is_none());
    let disposition = resolved.collaboration.as_ref().unwrap().remote_executions[0]
        .disposition
        .as_ref()
        .unwrap();
    assert_eq!(disposition.command_id, "explicit-abandon");
    assert_eq!(disposition.action, "abandon");
    let (replayed, events) =
        resolve_remote(&f.store, "explicit-abandon", "team", "session", request).unwrap();
    assert!(events.is_empty());
    assert_eq!(
        replayed
            .collaboration
            .as_ref()
            .unwrap()
            .remote_executions
            .len(),
        1
    );
    let mut late = remote;
    late.status = "running".into();
    track_remote(&f.store, "team", "session", late).unwrap();
    assert!(get(&f.store, "team")
        .unwrap()
        .collaboration
        .unwrap()
        .remote_executions[0]
        .disposition
        .is_some());
    assert!(remote_blocker(&get(&f.store, "team").unwrap()).is_some());
}

#[test]
fn explicit_local_continuation_reuses_only_selected_remote_snapshot_and_preserves_user_pause() {
    let local = Fixture::new(vec![task("delegated", "role1", "read", &[], &[])]);
    let remote = Fixture::clone_from(
        &local.source,
        vec![task("remote-code", "role1", "write", &[], &[])],
    );
    let (local_launch, _) = local.dispatch();
    let (remote_launch, target) = remote.dispatch();
    fs::write(
        Path::new(&target.working_directory).join("stage.txt"),
        "verified stage\n",
    )
    .unwrap();
    let failed = TurnResult {
        status: "failed".into(),
        text: "partial stage saved before failure".into(),
        thread: None,
        goal: None,
    };
    capture(
        &remote.store,
        "team",
        &remote_launch.attempt.run_id,
        &failed,
    )
    .unwrap();
    finish(&remote.store, "team", &remote_launch.attempt.run_id, failed).unwrap();
    let manifest = get(&remote.store, "team")
        .unwrap()
        .collaboration
        .unwrap()
        .manifests[0]
        .clone();
    assert!(!manifest.succeeded);
    let record = RemoteExecution {
        local_task_id: "delegated".into(),
        local_attempt_id: local_launch.attempt.run_id.clone(),
        device_task_id: "remote-stopped".into(),
        device_id: "remote-device".into(),
        remote_session_id: Some("session".into()),
        status: "error".into(),
        updated_at: 0,
        confirmation: Some(RemoteConfirmation {
            task_id: "remote-stopped".into(),
            session_id: "session".into(),
            terminal_state: "failed".into(),
            quiescent: true,
            receipt_id: "receipt-stopped".into(),
        }),
        confirmation_received_at: None,
        disposition: None,
    };
    track_remote(&local.store, "team", "session", record).unwrap();
    let exported = export_bundle(&remote.store, "team", "session", &manifest.id).unwrap();
    let source = RemoteSource {
        device_task_id: Some("remote-stopped".into()),
        device_id: "remote-device".into(),
        workflow_id: "team".into(),
        task_id: "remote-code".into(),
        attempt_id: remote_launch.attempt.run_id,
        session_id: "session".into(),
        local_task_id: "delegated".into(),
        local_attempt_id: local_launch.attempt.run_id.clone(),
    };
    import_bundle(
        &local.store,
        "receive-stage",
        "team",
        "session",
        source,
        manifest.clone(),
        exported["bundleBase64"].as_str().unwrap(),
    )
    .unwrap();
    local.finish(&local_launch, report());
    control(
        &local.store,
        "pause-before-reassign",
        "team",
        "session",
        "pause",
        None,
    )
    .unwrap();
    let request = ResolveRemote {
        device_task_id: "remote-stopped".into(),
        action: "reassign-local".into(),
        reason: "失败已核对；在本机补齐剩余实现".into(),
        side_effects_checked: true,
        role_id: Some("role1".into()),
        instruction: Some("保留stage.txt，新增remaining.txt并实际验证，勿重复外部写入".into()),
        reuse_manifest_ids: vec![manifest.id.clone()],
    };
    let (updated, _) = resolve_remote(
        &local.store,
        "reassign-to-local",
        "team",
        "session",
        request,
    )
    .unwrap();
    assert_eq!(updated.spec.team.status, "paused");
    let next_task = updated.collaboration.as_ref().unwrap().continuations[0]
        .task_id
        .clone();
    control(
        &local.store,
        "continue-local-task",
        "team",
        "session",
        "resume",
        None,
    )
    .unwrap();
    let (continued, actual) = local.dispatch();
    assert_eq!(continued.attempt.task_id, next_task);
    assert_eq!(
        actual.source_attempt_id.as_deref(),
        Some(local_launch.attempt.run_id.as_str())
    );
    assert_eq!(
        fs::read_to_string(Path::new(&actual.working_directory).join("stage.txt")).unwrap(),
        "verified stage\n"
    );
    assert!(actual.input_manifest_ids.contains(&manifest.id));
    assert!(!local.source.join("stage.txt").exists());
}

#[test]
fn native_terminal_state_requires_the_persisted_agent_receipt_as_well_as_a_finished_projection() {
    let f = Fixture::new(vec![task("a", "role1", "write", &[], &[])]);
    let (launch, target) = f.dispatch();
    assert_eq!(
        execution_state(&f.store, "team", "session").unwrap()["quiescent"],
        false
    );
    fs::write(Path::new(&target.working_directory).join("a.txt"), "real\n").unwrap();
    f.finish(&launch, report());
    // A finished team projection alone is not evidence of CLI termination.
    assert_eq!(
        execution_state(&f.store, "team", "session").unwrap()["quiescent"],
        false
    );
    let receipt_id = &launch.attempt.run_id;
    f.store
        .claim(
            receipt_id,
            "session",
            "agent.run",
            &json!({"fixture":"native terminal receipt"}),
        )
        .unwrap();
    f.store
        .transition(receipt_id, "running", &Value::Null)
        .unwrap();
    f.store
        .transition(receipt_id, "succeeded", &json!({"status":"succeeded"}))
        .unwrap();
    let db = f.store.connection().unwrap();
    db.execute("UPDATE host_teams SET document=json_set(document,'$.spec.team.status','complete') WHERE id='team'",[]).unwrap();
    let result = execution_state(&f.store, "team", "session").unwrap();
    assert_eq!(result["quiescent"], true);
    assert_eq!(result["terminalState"], "completed");
    assert_eq!(result["receiptId"], *receipt_id);
    assert!(execution_state(&f.store, "team", "other-session").is_err());
}

#[test]
fn supplement_targets_one_exact_parallel_attempt_without_replanning_or_stopping_the_other() {
    let a = task("a", "role1", "write", &["a.txt"], &[]);
    let b = task("b", "role2", "write", &["b.txt"], &[]);
    let f = Fixture::new(vec![a, b]);
    let (a, at) = f.dispatch();
    let (b, _bt) = f.dispatch();
    let original = get(&f.store, "team").unwrap();
    let message = json!({"id":"scoped-guidance","role":"user","name":"用户","blocks":[{"id":"scoped-text","type":"text","text":"SCOPED_ALPHA_ONLY 给a.txt增加真实验证"}]});
    let (updated, _) = supplement(
        &f.store,
        "guide-only-a",
        "team",
        "session",
        "a",
        &a.attempt.run_id,
        message.clone(),
    )
    .unwrap();
    assert_eq!(updated.spec.team.revision, original.spec.team.revision);
    assert_eq!(updated.spec.team.directed, original.spec.team.directed);
    assert_eq!(updated.active.len(), 2);
    assert!(updated
        .active
        .iter()
        .any(|attempt| attempt.run_id == b.attempt.run_id));
    assert_eq!(
        updated
            .spec
            .team
            .tasks
            .iter()
            .find(|t| t.id == "b")
            .unwrap()
            .status,
        "running"
    );
    assert!(supplement(
        &f.store,
        "wrong-attempt",
        "team",
        "session",
        "b",
        &a.attempt.run_id,
        message.clone()
    )
    .is_err());
    fs::write(
        Path::new(&at.working_directory).join("a.txt"),
        "old stage\n",
    )
    .unwrap();
    // No live delivery proof: the original attempt's finish cannot release
    // dependants or discard the new requirement. Only a is continued.
    f.finish(&a, report());
    let after = get(&f.store, "team").unwrap();
    assert_eq!(
        after
            .spec
            .team
            .tasks
            .iter()
            .find(|t| t.id == "a")
            .unwrap()
            .status,
        "pending"
    );
    assert_eq!(
        after
            .spec
            .team
            .tasks
            .iter()
            .find(|t| t.id == "b")
            .unwrap()
            .status,
        "running"
    );
    let (continued, target) = f.dispatch();
    assert_eq!(continued.attempt.task_id, "a");
    assert!(continued.request.prompt.contains("SCOPED_ALPHA_ONLY"));
    assert_eq!(
        fs::read_to_string(Path::new(&target.working_directory).join("a.txt")).unwrap(),
        "old stage\n"
    );
    assert!(get(&f.store, "team")
        .unwrap()
        .active
        .iter()
        .any(|attempt| attempt.run_id == b.attempt.run_id));
}

#[test]
fn unborn_project_allows_readonly_planning_but_not_writes_or_a_required_base() {
    for (writer, pinned) in [(false, false), (true, false), (false, true)] {
        let root = TestRoot(
            std::env::temp_dir().join(format!("lumo-unborn-{}", uuid::Uuid::new_v4())),
        );
        let source = root.join("新 project");
        fs::create_dir_all(&source).unwrap();
        workcopy::git(&source, &["init", "--quiet"]).unwrap();
        let store = HostStore::open(&root.join("state")).unwrap();
        schema(&store).unwrap();
        let mut spec = spec();
        spec.workcopy_policy = Some(POLICY.into());
        for member in &mut spec.members {
            member.request.cwd = source.to_string_lossy().into_owned();
        }
        if writer {
            spec.team.tasks = vec![task("code", "role1", "write", &[], &[])];
        }
        if pinned {
            spec.expected_base_commit = Some("a".repeat(40));
        }
        submit(&store, spec).unwrap();
        let launch = dispatch(&store, "team").unwrap().unwrap();
        let prepared = prepare(&store, "team", &launch.attempt.run_id);
        if writer || pinned {
            assert!(prepared.is_err());
        } else {
            let target = prepared.unwrap().unwrap().target;
            assert!(target.workcopy_id.starts_with("source-readonly-"));
            assert!(json!(target).get("inputCommit").is_none());
            let run = get(&store, "team").unwrap();
            assert_eq!(run.spec.team.tasks[0].phase, "plan");
            let state = run.collaboration.unwrap();
            assert!(state.base_commit.is_none());
            assert!(state.manifests.is_empty());
            assert!(state.attempts[0].input_commit.is_empty());
        }
        assert!(workcopy::head(&source).is_err());
        assert!(workcopy::git(&source, &["for-each-ref"]).unwrap().is_empty());
        workcopy::clean(&source).unwrap();
    }
}

#[test]
fn dirty_read_only_project_keeps_user_files_and_has_no_immutable_delivery_claim() {
    let f = Fixture::new(vec![task("analysis", "role1", "read", &[], &[])]);
    fs::write(f.source.join("base.txt"), "user unsaved code\n").unwrap();
    let (launch, target) = f.dispatch();
    assert_eq!(target.input_commit, workcopy::head(&f.source).unwrap());
    assert_eq!(
        dunce::canonicalize(&target.working_directory).unwrap(),
        dunce::canonicalize(&f.source).unwrap()
    );
    assert!(target.workcopy_id.starts_with("source-readonly-"));
    assert!(get(&f.store, "team")
        .unwrap()
        .collaboration
        .as_ref()
        .unwrap()
        .base_commit
        .is_none());
    let remote = RemoteExecution {
        local_task_id: "analysis".into(),
        local_attempt_id: launch.attempt.run_id.clone(),
        device_task_id: "remote-code".into(),
        device_id: "remote-device".into(),
        remote_session_id: None,
        status: "dispatching".into(),
        updated_at: 0,
        confirmation: None,
        confirmation_received_at: None,
        disposition: None,
    };
    assert!(track_remote(&f.store, "team", "session", remote).is_err());
    f.finish(&launch, report());
    assert!(get(&f.store, "team")
        .unwrap()
        .collaboration
        .unwrap()
        .manifests
        .is_empty());
    assert_eq!(
        fs::read_to_string(f.source.join("base.txt")).unwrap(),
        "user unsaved code\n"
    );
}

#[test]
fn remote_expected_input_version_must_match_before_any_workcopy_or_writer_is_started() {
    let f = Fixture::new(vec![task("code", "role1", "write", &[], &[])]);
    let original = workcopy::head(&f.source).unwrap();
    let db = f.store.connection().unwrap();
    db.execute("UPDATE host_teams SET document=json_set(document,'$.spec.expectedBaseCommit',?1) WHERE id='team'",["0".repeat(40)]).unwrap();
    let launch = dispatch(&f.store, "team").unwrap().unwrap();
    let error = prepare(&f.store, "team", &launch.attempt.run_id).unwrap_err_string();
    assert!(error.contains("输入版本"));
    assert_eq!(workcopy::head(&f.source).unwrap(), original);
    assert!(get(&f.store, "team")
        .unwrap()
        .collaboration
        .unwrap()
        .attempts
        .is_empty());
}

trait ErrorText {
    fn unwrap_err_string(self) -> String;
}
impl ErrorText for Result<Option<Prepared>, String> {
    fn unwrap_err_string(self) -> String {
        match self {
            Err(error) => error,
            Ok(_) => panic!("expected explicit preparation failure"),
        }
    }
}

#[test]
fn checkout_paths_preserve_existing_workcopies_and_full_keys() {
    let root = std::env::temp_dir().join(format!("lumo-path-{}", uuid::Uuid::new_v4()));
    let team = root.join(fingerprint(&json!("team")));
    for kind in ["workcopy", "integration", "import"] {
        let key = format!("{kind}-{}", fingerprint(&json!(["team", "run"])));
        let legacy = team.join(&key);
        #[cfg(windows)]
        assert_eq!(checkout_path(&team, &key).unwrap(), root.join(&key));
        #[cfg(not(windows))]
        assert_eq!(checkout_path(&team, &key).unwrap(), legacy);
        fs::create_dir_all(&legacy).unwrap();
        assert_eq!(checkout_path(&team, &key).unwrap(), legacy);
    }
    fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_workcopy_checks_out_deep_files_without_changing_source() {
    use std::os::windows::ffi::OsStrExt;

    let f = Fixture::new(vec![task("a", "role1", "write", &[], &[])]);
    let relative = PathBuf::from("nested-component/".repeat(12)).join("deep.txt");
    let file = f.source.join(&relative);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "original").unwrap();
    workcopy::git(&f.source, &["add", "."]).unwrap();
    workcopy::git(&f.source, &["commit", "--quiet", "-m", "nested"]).unwrap();
    let (_, target) = f.dispatch();
    let cwd = Path::new(&target.working_directory);
    let copy = cwd.join(&relative);
    assert!(copy.as_os_str().encode_wide().count() > 260);
    assert_eq!(fs::read_to_string(&copy).unwrap(), "original");
    workcopy::clean(cwd).unwrap();
    fs::write(copy, "changed").unwrap();
    assert!(workcopy::clean(cwd).is_err());
    assert_eq!(fs::read_to_string(file).unwrap(), "original");
    workcopy::clean(&f.source).unwrap();
}

#[cfg(windows)]
#[test]
fn windows_long_worktree_root_populates_index_and_preserves_local_edits() {
    use std::os::windows::ffi::OsStrExt;
    let f = Fixture::new(vec![task("code", "role1", "write", &[], &[])]);
    let commit = workcopy::head(&f.source).unwrap();
    let parent = f.root.join("项目 & long worktree");
    let len = parent.as_os_str().encode_wide().count();
    let path = parent.join("w".repeat(230usize.saturating_sub(len).max(1)));
    workcopy::create(&f.source, &path, &commit).unwrap();
    workcopy::clean(&path).unwrap();
    let file = path.join("base.txt");
    assert_eq!(fs::read_to_string(&file).unwrap(), "baseline\n");
    fs::write(&file, "local edit").unwrap();
    assert!(workcopy::create(&f.source, &path, &commit).is_err());
    assert_eq!(fs::read_to_string(file).unwrap(), "local edit");
    workcopy::clean(&f.source).unwrap();
}
