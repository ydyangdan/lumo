use super::*;
use crate::{
    checkpoints::tests::Repo,
    types::{AgentEvent, RunRequest},
};
use serde_json::Value;

pub(super) fn fixture() -> (Repo, String) {
    fixture_with(|_, _| {})
}
pub(super) fn fixture_with(configure: impl FnOnce(&Repo, &mut RunRequest)) -> (Repo, String) {
    let r = Repo::new();
    r.baseline();
    r.write("a.txt", b"user staged\n");
    r.git(&["add", "a.txt"]);
    r.write("a.txt", b"user unstaged\r\n");
    r.store
        .claim("restore", "session", "agent.run", &json!({}))
        .unwrap();
    let activity = activity::run(&r.store, r.project.to_str().unwrap(), "restore", "session")
        .unwrap()
        .unwrap();
    let before = r.capture("restore", "before");
    assert_eq!(before.state, "captured", "{:?}", before.reason);
    let mut request:RunRequest=serde_json::from_value(json!({"runId":"restore","sessionId":"session","cwd":r.project,"prompt":"original task","agent":{"id":"codex","name":"Codex","command":"codex","args":[],"protocol":"codex"}})).unwrap();
    request.state_root = Some(r.dir.join("private").to_string_lossy().into());
    context::fixture_identity(&mut request);
    configure(&r, &mut request);
    let turn_fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/protocol/fixtures/logical-turn-v1.json"
    )))
    .unwrap();
    request.logical_turn = Some(serde_json::from_value(turn_fixture["reference"].clone()).unwrap());
    context::record(&r.store, &request).unwrap();
    r.write("a.txt", b"agent\n");
    r.write("created.bin", &[0, 1, 2, 255]);
    fs::remove_file(r.project.join("delete.txt")).unwrap();
    let after = r.capture("restore", "after");
    assert_eq!(after.state, "captured", "{:?}", after.reason);
    r.store.record_agent_events(&[AgentEvent{run_id:"restore".into(),session_id:"session".into(),kind:"done".into(),data:json!({"status":"completed","nativeBoundary":{"protocol":"codex","threadId":"native-source","turnId":"native-turn"}})}]).unwrap();
    activity.complete().unwrap();
    let fingerprint = preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report
        .fingerprint;
    (r, fingerprint)
}
pub(super) fn fork() -> PreparedFork {
    PreparedFork {
        protocol: "codex".into(),
        source_thread_id: "native-source".into(),
        before_turn_id: "native-turn".into(),
        thread_id: "verified-fork".into(),
        retained_turns: 0,
        history_digest: "a".repeat(64),
        goal_detached: true,
    }
}

pub(super) fn remove_goal_proof(store: &HostStore, id: &str) {
    store.connection().unwrap().execute(
        "UPDATE task_checkpoint_restores SET document=json_remove(document,'$.fork.goalDetached') WHERE id=?1",
        [id],
    ).unwrap();
}

#[test]
fn unverified_or_legacy_fork_goal_cannot_advance_preparation() {
    let (r, fingerprint) = fixture();
    begin(
        &r.store,
        "unproven-goal",
        "session",
        "restore",
        &fingerprint,
    )
    .unwrap();
    let mut legacy = serde_json::to_value(fork()).unwrap();
    legacy.as_object_mut().unwrap().remove("goalDetached");
    let legacy: PreparedFork = serde_json::from_value(legacy).unwrap();
    assert!(!legacy.goal_detached);
    assert!(provider_ready(&r.store, "unproven-goal", legacy)
        .unwrap_err()
        .contains("继承目标"));
    assert_eq!(
        read(&r.store.connection().unwrap(), "unproven-goal")
            .unwrap()
            .unwrap()
            .phase,
        Phase::Prepared
    );
    provider_ready(&r.store, "unproven-goal", fork()).unwrap();
    let reopened = HostStore::open(r.store.identity().parent().unwrap()).unwrap();
    assert!(
        read(&reopened.connection().unwrap(), "unproven-goal")
            .unwrap()
            .unwrap()
            .fork
            .unwrap()
            .goal_detached
    );
}

pub(super) fn source_fixture(store: &HostStore) -> (Value, Value) {
    let (request, _) = context::load(store, "restore", "session").unwrap();
    let data: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/protocol/fixtures/logical-turn-v1.json"
    )))
    .unwrap();
    let mut messages = data["prefix"].as_array().unwrap().clone();
    messages.push(data["user"].clone());
    let mut answer = data["assistant"].clone();
    answer["runId"] = json!("restore");
    answer["providerInstanceId"] = json!(request.agent.instance_id);
    messages.push(answer);
    let source = json!({"id":"session","mode":"single","name":"原会话","workspaceId":"w","messages":messages});
    let workspace = json!({"id":"w","path":request.cwd});
    (source, workspace)
}
pub(super) fn reserve_fixture(store: &HostStore, id: &str) {
    let (source, workspace) = source_fixture(store);
    reserve_branch(
        store,
        id,
        &source,
        Some(&workspace),
        &format!("branch-{id}"),
    )
    .unwrap();
}

#[test]
fn restore_branch_reservation_is_durable_idempotent_private_and_never_publishes_early() {
    let (r, fingerprint) = fixture();
    let (request, _) = context::load(&r.store, "restore", "session").unwrap();
    let data: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/protocol/fixtures/logical-turn-v1.json"
    )))
    .unwrap();
    let mut messages = data["prefix"].as_array().unwrap().clone();
    messages.push(data["user"].clone());
    let mut answer = data["assistant"].clone();
    answer["runId"] = json!("restore");
    answer["providerInstanceId"] = json!(request.agent.instance_id);
    messages.push(answer);
    let source = json!({"id":"session","mode":"single","name":"保留原会话","workspaceId":"w","messages":messages});
    let workspace = json!({"id":"w","path":r.project});
    let original = source.clone();
    begin(&r.store, "reserved", "session", "restore", &fingerprint).unwrap();
    assert!(reserve_branch(
        &r.store,
        "reserved",
        &source,
        Some(&workspace),
        "new-session"
    )
    .is_err());
    provider_ready(&r.store, "reserved", fork()).unwrap();
    let saved = reserve_branch(
        &r.store,
        "reserved",
        &source,
        Some(&workspace),
        "new-session",
    )
    .unwrap();
    let duplicate = reserve_branch(
        &r.store,
        "reserved",
        &source,
        Some(&workspace),
        "new-session",
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(saved.branch).unwrap(),
        serde_json::to_value(duplicate.branch).unwrap()
    );
    assert!(reserve_branch(
        &r.store,
        "reserved",
        &source,
        Some(&workspace),
        "different-session"
    )
    .is_err());
    assert_eq!(source, original);
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
    let reopened = HostStore::open(r.store.identity().parent().unwrap()).unwrap();
    let intent = read(&reopened.connection().unwrap(), "reserved")
        .unwrap()
        .unwrap();
    assert_eq!(intent.phase, Phase::ProviderReady);
    let mut collision = intent.clone();
    collision.id = "collision".into();
    collision.root.push_str("-other");
    let collision_branch = collision.branch.as_mut().unwrap();
    collision_branch.restore_id = "collision".into();
    collision_branch.session["checkpointRestore"]["restoreId"] = json!("collision");
    let db = reopened.connection().unwrap();
    assert!(db
        .execute(
            "INSERT INTO task_checkpoint_restores(id,root,state,document) VALUES(?1,?2,?3,?4)",
            params![
                collision.id,
                collision.root,
                collision.phase.key(),
                serde_json::to_string(&collision).unwrap()
            ]
        )
        .is_err());
    let draft = intent.branch.unwrap();
    assert_eq!(draft.session["id"], "new-session");
    assert_eq!(draft.session["workspaceId"], "w");
    assert_eq!(draft.session["messages"].as_array().unwrap().len(), 2);
    assert!(!draft.session.to_string().contains("original task"));
    assert_eq!(
        draft.session["nativeIds"],
        json!({"codex/default/full":"verified-fork"})
    );
    let mut changed = source;
    changed["messages"][0]["blocks"][0]["text"] = json!("changed");
    assert!(reserve_branch(
        &reopened,
        "reserved",
        &changed,
        Some(&workspace),
        "new-session"
    )
    .is_err());
}

#[test]
fn restore_rejects_old_identity_and_changed_account_before_creating_any_intent() {
    let (r, fingerprint) = fixture();
    let original_index = fs::read(r.project.join(".git/index")).unwrap();
    let (request, _) = context::load(&r.store, "restore", "session").unwrap();
    let (_, directory) = crate::agent_storage::prepare_agent(
        Path::new(request.state_root.as_ref().unwrap()),
        &request.agent,
    )
    .unwrap()
    .unwrap();
    fs::write(
        directory.join("auth.json"),
        br#"{"tokens":{"account_id":"switched-account"}}"#,
    )
    .unwrap();
    assert!(
        begin(&r.store, "switched", "session", "restore", &fingerprint)
            .unwrap_err()
            .contains("已改变")
    );
    let db = r.store.connection().unwrap();
    let raw: String = db
        .query_row(
            "SELECT document FROM task_checkpoint_context WHERE run_id='restore'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap();
    value["version"] = json!(1);
    value.as_object_mut().unwrap().remove("identity");
    db.execute(
        "UPDATE task_checkpoint_context SET document=?1,fingerprint=?2 WHERE run_id='restore'",
        params![value.to_string(), crate::host_store::fingerprint(&value)],
    )
    .unwrap();
    assert!(context::load(&r.store, "restore", "session").is_ok());
    assert!(
        begin(&r.store, "legacy", "session", "restore", &fingerprint)
            .unwrap_err()
            .contains("旧任务")
    );
    let count: i64 = db
        .query_row("SELECT COUNT(*) FROM task_checkpoint_restores", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(count, 0);
    assert_eq!(
        fs::read(r.project.join(".git/index")).unwrap(),
        original_index
    );
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
}

#[test]
fn restore_journal_binds_confirmation_native_fork_and_exact_rescue_without_touching_worktree() {
    let (r, fingerprint) = fixture();
    let index = fs::read(r.project.join(".git/index")).unwrap();
    let status = r.git(&["status", "--porcelain=v1", "-z"]);
    let head = r.git(&["rev-parse", "HEAD"]);
    let first = begin(&r.store, "command", "session", "restore", &fingerprint).unwrap();
    assert_eq!(first.phase, Phase::Prepared);
    let duplicate = begin(&r.store, "command", "session", "restore", &fingerprint).unwrap();
    assert_eq!(first.id, duplicate.id);
    assert!(begin(
        &r.store,
        "command",
        "session",
        "restore",
        "different confirmation"
    )
    .is_err());
    assert!(begin(
        &r.store,
        "other-command",
        "session",
        "restore",
        &fingerprint
    )
    .unwrap_err()
    .contains("已有恢复"));
    assert!(assert_unblocked(&r.store, r.project.to_str().unwrap()).is_err());
    assert!(assert_unblocked(&r.store, r.dir.to_str().unwrap()).is_ok());
    let mut wrong = fork();
    wrong.before_turn_id = "wrong-turn".into();
    assert!(provider_ready(&r.store, "command", wrong).is_err());
    provider_ready(&r.store, "command", fork()).unwrap();
    provider_ready(&r.store, "command", fork()).unwrap();
    // Unrelated edits are captured in the rescue without becoming task deltas.
    r.write("outside-task.txt", b"later user bytes\r\n");
    let saved = capture_rescue(&r.store, "command").unwrap();
    assert_eq!(saved.phase, Phase::RescueReady);
    let rescue = saved.rescue.as_ref().unwrap();
    assert!(rescue
        .manifest
        .entries
        .iter()
        .any(|e| e.path == "outside-task.txt"));
    assert_eq!(
        rescue.manifest.index_digest,
        super::super::git::digest_index(&Some(index.clone()))
    );
    assert_eq!(
        rescue
            .manifest
            .entries
            .iter()
            .find(|e| e.path == "a.txt")
            .unwrap()
            .oid,
        super::super::git::oid("sha1", b"agent\n")
    );
    let refs = r.git(&[
        "for-each-ref",
        "--format=%(refname)",
        "refs/lumo/checkpoints/",
    ]);
    assert_eq!(String::from_utf8_lossy(&refs).lines().count(), 3);
    let again = capture_rescue(&r.store, "command").unwrap();
    assert_eq!(again.rescue.unwrap().id, rescue.id);
    assert_eq!(
        r.git(&[
            "for-each-ref",
            "--format=%(refname)",
            "refs/lumo/checkpoints/"
        ]),
        refs
    );
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
    let status_after = r.git(&["status", "--porcelain=v1", "-z"]);
    assert_eq!(
        status_after,
        [status.as_slice(), b"?? outside-task.txt\0"].concat()
    );
    assert_eq!(
        fs::read(r.project.join("outside-task.txt")).unwrap(),
        b"later user bytes\r\n"
    );
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
    assert!(!r.project.join("delete.txt").exists());
    assert_eq!(
        fs::read(r.project.join("created.bin")).unwrap(),
        [0, 1, 2, 255]
    );
    abandon(&r.store, "command").unwrap();
    assert_unblocked(&r.store, r.project.to_str().unwrap()).unwrap();
    assert_eq!(
        read(&r.store.connection().unwrap(), "command")
            .unwrap()
            .unwrap()
            .rescue
            .unwrap()
            .id,
        rescue.id
    );
}

#[test]
fn restore_journal_refuses_stale_confirmation_and_preserves_edits_during_rescue_preparation() {
    let (r, fingerprint) = fixture();
    r.write("a.txt", b"later edit");
    assert!(begin(&r.store, "command", "session", "restore", &fingerprint).is_err());
    r.write("a.txt", b"agent\n");
    begin(&r.store, "command", "session", "restore", &fingerprint).unwrap();
    provider_ready(&r.store, "command", fork()).unwrap();
    r.write("a.txt", b"new user content while provider was preparing");
    assert!(capture_rescue(&r.store, "command").is_err());
    let saved = read(&r.store.connection().unwrap(), "command")
        .unwrap()
        .unwrap();
    assert_eq!(saved.phase, Phase::Failed);
    assert!(saved.rescue.is_none());
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"new user content while provider was preparing"
    );
    assert_unblocked(&r.store, r.project.to_str().unwrap()).unwrap();
}

#[test]
fn restore_journal_restart_abandons_only_prewrite_phases_and_blocks_uncertain_filesystem_phases() {
    for phase in [
        Phase::Prepared,
        Phase::ProviderReady,
        Phase::RescueCapturing,
        Phase::RescueReady,
        Phase::FilesApplying,
        Phase::FilesApplied,
        Phase::FilesCompensating,
        Phase::RecoveryRequired,
    ] {
        let (r, fingerprint) = fixture();
        begin(&r.store, "command", "session", "restore", &fingerprint).unwrap();
        mutate(&r.store, "command", |intent| {
            intent.phase = phase.clone();
            Ok(())
        })
        .unwrap();
        let index = fs::read(r.project.join(".git/index")).unwrap();
        let content = fs::read(r.project.join("a.txt")).unwrap();
        let reopened = HostStore::open(r.store.identity().parent().unwrap()).unwrap();
        recover(&reopened).unwrap();
        recover(&reopened).unwrap();
        let saved = read(&reopened.connection().unwrap(), "command")
            .unwrap()
            .unwrap();
        if matches!(
            phase,
            Phase::FilesApplying
                | Phase::FilesApplied
                | Phase::FilesCompensating
                | Phase::RecoveryRequired
        ) {
            assert_eq!(saved.phase, Phase::RecoveryRequired);
            assert!(assert_unblocked(&reopened, r.project.to_str().unwrap()).is_err());
            assert!(abandon(&reopened, "command").is_err());
        } else {
            assert_eq!(saved.phase, Phase::Abandoned);
            assert_unblocked(&reopened, r.project.to_str().unwrap()).unwrap();
        }
        assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
        assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), content);
    }
}

#[test]
fn restore_journal_serializes_concurrent_claims_per_actual_worktree() {
    let (r, fingerprint) = fixture();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let tasks = (0..2)
        .map(|i| {
            let store = r.store.clone();
            let fingerprint = fingerprint.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                begin(
                    &store,
                    &format!("concurrent-{i}"),
                    "session",
                    "restore",
                    &fingerprint,
                )
            })
        })
        .collect::<Vec<_>>();
    let results = tasks
        .into_iter()
        .map(|t| t.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    let active: i64 = r
        .store
        .connection()
        .unwrap()
        .query_row(
            "SELECT count(*) FROM task_checkpoint_restores WHERE state='prepared'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(active, 1);
}
