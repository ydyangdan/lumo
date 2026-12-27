use super::*;
use crate::checkpoints::tests::Repo;
use serde_json::json;

fn setup() -> (Repo, Checkpoint, Checkpoint, Value, u64) {
    let r = Repo::new();
    r.store.execution_schema().unwrap();
    crate::host_team::schema(&r.store).unwrap();
    crate::host_queue::schema(&r.store).unwrap();
    r.baseline();
    let before = r.capture("run", "before");
    r.write("a.txt", b"keep current changes\n");
    let after = r.capture("run", "after");
    r.store.transition("run", "running", &Value::Null).unwrap();
    r.store
        .transition("run", "succeeded", &Value::Null)
        .unwrap();
    let snapshot = json!({"version":1,"sessions":[],"workspaces":[],"agents":[],"profiles":[],"roles":[],"resources":[],"plugins":[],"hostEventCursor":r.store.head().unwrap()});
    let at = now() + 1000;
    (r, before, after, snapshot, at)
}
fn state(r: &Repo) -> String {
    list(&r.store, "session", Some("run")).unwrap()[0]
        .state
        .clone()
}
fn observe(r: &Repo, snapshot: &Value, at: u64) {
    assert_eq!(prepare(&r.store, snapshot, at).unwrap(), 0);
    assert_eq!(state(r), "captured");
}
fn ref_exists(r: &Repo, c: &Checkpoint) -> bool {
    !r.git(&[
        "for-each-ref",
        "--format=%(refname)",
        c.reference.as_deref().unwrap(),
    ])
    .is_empty()
}

#[test]
fn only_unreachable_tasks_expire_after_observation_and_git_cas_preserves_worktree() {
    let (r, before, after, snapshot, at) = setup();
    let index = std::fs::read(r.project.join(".git/index")).unwrap();
    let head = r.git(&["rev-parse", "HEAD"]);
    let status = r.git(&["status", "--porcelain=v1", "-z"]);
    observe(&r, &snapshot, at);
    observe(&r, &snapshot, at + RETAIN_MS - 1);
    assert_eq!(prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap(), 1);
    assert_eq!(state(&r), "expired");
    // SQLite first commits a retryable plan; refs still exist until sweep.
    assert!(ref_exists(&r, &before) && ref_exists(&r, &after));
    assert_eq!(sweep(&r.store).unwrap(), 1);
    assert_eq!(sweep(&r.store).unwrap(), 0);
    assert!(!ref_exists(&r, &before) && !ref_exists(&r, &after));
    assert_eq!(std::fs::read(r.project.join(".git/index")).unwrap(), index);
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(r.git(&["status", "--porcelain=v1", "-z"]), status);
    assert_eq!(
        std::fs::read(r.project.join("a.txt")).unwrap(),
        b"keep current changes\n"
    );
    assert_eq!(r.store.get("run").unwrap().unwrap().status, "succeeded");
    // The immutable tombstone prevents old receipt IDs from recapturing files.
    assert_eq!(r.capture("run", "before").state, "expired");
}

#[test]
fn expiring_one_task_keeps_shared_git_manifest_reachable_from_copied_history() {
    let (r, before, after, mut snapshot, at) = setup();
    // Two further task snapshots share the original after-state manifest.
    let retained = r.capture("retained", "before");
    r.capture("retained", "after");
    r.store
        .transition("retained", "running", &Value::Null)
        .unwrap();
    r.store
        .transition("retained", "succeeded", &Value::Null)
        .unwrap();
    snapshot["sessions"] = json!([{"id":"copy","messages":[{"runId":"retained"}]}]);
    snapshot["hostEventCursor"] = json!(r.store.head().unwrap());
    let raw = |id: &str| {
        r.store
            .connection()
            .unwrap()
            .query_row(
                "SELECT manifest FROM task_checkpoints WHERE id=?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .unwrap()
    };
    let first: Value = serde_json::from_str(&raw(&after.id)).unwrap();
    let second: Value = serde_json::from_str(&raw(&retained.id)).unwrap();
    assert_eq!(first["oid"], second["oid"]);
    let expected =
        serde_json::to_string(&manifest(&r.store, &retained.id, "session").unwrap()).unwrap();
    observe(&r, &snapshot, at);
    assert_eq!(prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap(), 1);
    assert_eq!(sweep(&r.store).unwrap(), 1);
    assert!(!ref_exists(&r, &before) && !ref_exists(&r, &after));
    assert!(ref_exists(&r, &retained));
    assert_eq!(
        serde_json::to_string(&manifest(&r.store, &retained.id, "session").unwrap()).unwrap(),
        expected
    );
}

#[test]
fn no_live_checkpoints_skip_even_the_workspace_read() {
    let r = Repo::new();
    let file = r.dir.join("workspace.json");
    std::fs::write(&file, b"invalid JSON").unwrap();
    prepare_file(&file, &r.store, now()).unwrap();
}

#[test]
fn idle_and_stale_indexes_skip_history_but_references_reset_only_after_validation() {
    let (r, _, _, mut snapshot, at) = setup();
    let file = r.dir.join("workspace.json");
    let mut disk = snapshot.clone();
    disk["version"] = json!(2);
    disk["_historyGeneration"] = json!("generation");
    disk["sessions"] = json!([{"id":"session","messages":[{"_history":["0".repeat(64)]}]}]);
    std::fs::write(&file, disk.to_string()).unwrap();
    // The session is visible and no observation needs to be reset. Reading
    // history (which deliberately doesn't exist here) would fail.
    prepare_file(&file, &r.store, at).unwrap();
    observe(&r, &snapshot, at);
    assert!(prepare_file(&file, &r.store, at + RETAIN_MS).is_err());
    disk["hostEventCursor"] = json!(0);
    std::fs::write(&file, disk.to_string()).unwrap();
    prepare_file(&file, &r.store, at + RETAIN_MS).unwrap();
    let observed = || {
        r.store
            .connection()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM task_checkpoint_retention", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
    };
    assert_eq!(observed(), 1);
    snapshot["sessions"] = json!([{"id":"session","messages":[]}]);
    std::fs::write(&file, snapshot.to_string()).unwrap();
    prepare_file(&file, &r.store, at + RETAIN_MS).unwrap();
    assert_eq!(observed(), 0);
    assert_eq!(state(&r), "captured");
}

#[test]
fn identity_index_keeps_shared_sessions_and_exact_nested_ids_only() {
    let (r, _, after, mut snapshot, _) = setup();
    r.capture("other", "before");
    r.store
        .transition("other", "running", &Value::Null)
        .unwrap();
    r.store
        .transition("other", "succeeded", &Value::Null)
        .unwrap();
    let db = r.store.connection().unwrap();
    snapshot["extra"] = json!({"items":["other text",format!("prefix-{}",after.id)]});
    assert!(pinned_runs(&db, &snapshot).unwrap().is_empty());
    snapshot["extra"]["items"][1] = json!(after.id);
    assert_eq!(
        pinned_runs(&db, &snapshot).unwrap(),
        BTreeSet::from(["run".to_string()])
    );
    snapshot["extra"]["items"][1] = json!("session");
    assert_eq!(
        pinned_runs(&db, &snapshot).unwrap(),
        BTreeSet::from(["run".to_string(), "other".to_string()])
    );
}

#[test]
fn archived_blocks_pin_copied_restore_points_and_missing_history_stops_expiry() {
    let (r, before, _, mut snapshot, at) = setup();
    observe(&r, &snapshot, at);
    let file = r.dir.join("workspace.json");
    snapshot["sessions"] = json!([{"id":"another","messages":[{"id":"m","blocks":[
        {"type":"tool","checkpointId":before.id,"text":"x".repeat(8192)}
    ]}]}]);
    crate::workspace_history::save(&file, &snapshot).unwrap();
    let mut disk: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert!(disk["sessions"][0]["messages"][0]["_history"].is_array());
    prepare_file(&file, &r.store, at + RETAIN_MS).unwrap();
    assert_eq!(state(&r), "captured");
    snapshot["sessions"] = json!([]);
    observe(&r, &snapshot, at + RETAIN_MS);
    disk["sessions"][0]["messages"][0]["_history"] = json!(["0".repeat(64)]);
    std::fs::write(&file, disk.to_string()).unwrap();
    assert!(prepare_file(&file, &r.store, at + RETAIN_MS * 2).is_err());
    assert_eq!(state(&r), "captured");
}

#[test]
fn current_and_fallback_history_restore_journals_and_uncertain_seeds_pin_snapshots() {
    for pin in [
        "session", "history", "fallback", "restore", "seed", "workflow", "queue",
    ] {
        let (r, before, _, mut snapshot, at) = setup();
        let db = r.store.connection().unwrap();
        match pin {
            "session" => snapshot["sessions"] = json!([{"id":"session","messages":[]}]),
            "history" => {
                snapshot["sessions"] = json!([{"id":"another","messages":[{"runId":"run"}]}])
            }
            "fallback" => {
                let mut old = snapshot.clone();
                old["sessions"] = json!([{"id":"session","messages":[]}]);
                r.store.compact(&old, 0).unwrap();
            }
            "restore" => {
                db.execute("INSERT INTO task_checkpoint_restores(id,root,state,document) VALUES('restore','root','prepared',?1)",[json!({"beforeId":before.id}).to_string()]).unwrap();
            }
            "seed" => {
                db.execute("INSERT INTO task_checkpoint_restores(id,root,state,document) VALUES('restore','root','published','{}')",[]).unwrap();
                db.execute("INSERT INTO task_checkpoint_seeds(restore_id,command_id,fingerprint,document) VALUES('restore','run','hash',?1)",[json!({"runId":"run","detached":false}).to_string()]).unwrap();
            }
            "workflow" => {
                db.execute(
                    "INSERT INTO host_teams(id,session_id,document) VALUES('team','session',?1)",
                    [json!({"sessionId":"session"}).to_string()],
                )
                .unwrap();
            }
            "queue" => {
                db.execute("INSERT INTO host_queue(message_id,session_id,revision,status,message,created_at,updated_at) VALUES('m','session',0,'queued','{}',1,1)",[]).unwrap();
            }
            _ => unreachable!(),
        }
        observe(&r, &snapshot, at);
        observe(&r, &snapshot, at + RETAIN_MS * 2);
        assert!(ref_exists(&r, &before), "{pin}");
        let count: i64 = db
            .query_row("SELECT COUNT(*) FROM task_checkpoint_retention", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 0, "{pin}");
    }
}

#[test]
fn reintroduced_reference_resets_observation_and_active_sessions_are_never_expired() {
    let (r, _, _, mut snapshot, at) = setup();
    observe(&r, &snapshot, at);
    snapshot["sessions"] = json!([{"id":"session","messages":[]}]);
    observe(&r, &snapshot, at + RETAIN_MS);
    snapshot["sessions"] = json!([]);
    observe(&r, &snapshot, at + RETAIN_MS + 1);
    observe(&r, &snapshot, at + RETAIN_MS * 2);
    r.store
        .claim("new", "session", "agent.run", &json!({}))
        .unwrap();
    snapshot["hostEventCursor"] = json!(r.store.head().unwrap());
    observe(&r, &snapshot, at + RETAIN_MS * 3);
}

#[test]
fn unsynchronized_or_corrupt_projection_cannot_expire_or_forget_protection() {
    let (r, before, _, snapshot, at) = setup();
    observe(&r, &snapshot, at);
    let mut stale = snapshot.clone();
    stale["hostEventCursor"] = json!(0);
    observe(&r, &stale, at + RETAIN_MS * 2);
    let mut invalid = snapshot.clone();
    invalid["sessions"] = json!(null);
    assert!(prepare(&r.store, &invalid, at + RETAIN_MS * 2).is_err());
    let db = r.store.connection().unwrap();
    db.execute(
        "INSERT INTO host_teams(id,session_id,document) VALUES('bad','session','{broken')",
        [],
    )
    .unwrap();
    assert!(prepare(&r.store, &snapshot, at + RETAIN_MS * 2).is_err());
    assert_eq!(state(&r), "captured");
    assert!(ref_exists(&r, &before));
}

#[test]
fn offline_repo_changed_ref_and_active_worktree_keep_durable_sweep_intent() {
    let (r, before, after, snapshot, at) = setup();
    observe(&r, &snapshot, at);
    prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap();
    let moved = r.dir.join("temporarily-offline");
    std::fs::rename(&r.project, &moved).unwrap();
    assert_eq!(sweep(&r.store).unwrap(), 0);
    std::fs::rename(&moved, &r.project).unwrap();
    r.git(&[
        "update-ref",
        before.reference.as_deref().unwrap(),
        after.commit.as_deref().unwrap(),
    ]);
    assert_eq!(sweep(&r.store).unwrap(), 0);
    assert!(ref_exists(&r, &before));
    r.git(&[
        "update-ref",
        before.reference.as_deref().unwrap(),
        before.commit.as_deref().unwrap(),
    ]);
    r.store
        .claim("active", "other", "agent.run", &json!({}))
        .unwrap();
    let lease = activity::registered_run(&r.store, r.project.to_str().unwrap(), "active", "other")
        .unwrap()
        .unwrap();
    assert_eq!(sweep(&r.store).unwrap(), 0);
    lease.complete().unwrap();
    assert_eq!(sweep(&r.store).unwrap(), 1);
}

#[test]
fn sweep_keeps_symbolic_refs_and_their_targets_until_the_direct_ref_is_restored() {
    let (r, before, after, snapshot, at) = setup();
    observe(&r, &snapshot, at);
    assert_eq!(prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap(), 1);
    let name = before.reference.as_deref().unwrap();
    let commit = before.commit.as_deref().unwrap();
    let branch = "refs/heads/keep-checkpoint";
    let link = "refs/heads/checkpoint-link";
    r.git(&["update-ref", branch, commit]);
    let branch_oid = r.git(&["rev-parse", "--verify", branch]);
    let preserve = |target: &str| {
        r.git(&["symbolic-ref", name, target]);
        assert_eq!(sweep(&r.store).unwrap(), 0);
        let saved = r.git(&["symbolic-ref", "--no-recurse", name]);
        assert_eq!(String::from_utf8(saved).unwrap().trim(), target);
        assert_eq!(r.git(&["rev-parse", "--verify", branch]), branch_oid);
    };
    preserve(branch);
    r.git(&["symbolic-ref", link, branch]);
    preserve(link);
    preserve("refs/heads/missing-checkpoint");

    r.git(&["update-ref", "--no-deref", name, commit]);
    assert_eq!(sweep(&r.store).unwrap(), 1);
    assert_eq!(sweep(&r.store).unwrap(), 0);
    assert!(!ref_exists(&r, &before) && !ref_exists(&r, &after));
    assert_eq!(r.git(&["rev-parse", "--verify", branch]), branch_oid);
}

#[test]
fn durable_restore_barrier_and_private_staging_are_preserved() {
    let (r, before, _, snapshot, at) = setup();
    observe(&r, &snapshot, at);
    prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap();
    let stage = r.project.join(".git/lumo-restore-qa-preserved");
    std::fs::create_dir(&stage).unwrap();
    std::fs::write(stage.join("backup"), b"rescue evidence").unwrap();
    let lease = activity::exclusive(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap(),
    )
    .unwrap();
    lease.begin_restore(&r.store, "pending-restore").unwrap();
    drop(lease);
    assert_eq!(sweep(&r.store).unwrap(), 0);
    assert!(ref_exists(&r, &before));
    let lease = activity::exclusive(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap(),
    )
    .unwrap();
    lease
        .restore_state(&r.store, "pending-restore", "compensated", true)
        .unwrap();
    drop(lease);
    assert_eq!(sweep(&r.store).unwrap(), 1);
    assert_eq!(
        std::fs::read(stage.join("backup")).unwrap(),
        b"rescue evidence"
    );
}

#[test]
fn tampered_sweep_plan_cannot_delete_foreign_refs() {
    let (r, before, _, snapshot, at) = setup();
    observe(&r, &snapshot, at);
    prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap();
    let db = r.store.connection().unwrap();
    let raw: String = db
        .query_row("SELECT document FROM task_checkpoint_retention", [], |r| {
            r.get(0)
        })
        .unwrap();
    let mut value: Value = serde_json::from_str(&raw).unwrap();
    value["refs"][0]["reference"] = json!("refs/heads/main");
    db.execute(
        "UPDATE task_checkpoint_retention SET document=?1,fingerprint=?2",
        params![value.to_string(), fingerprint(&value)],
    )
    .unwrap();
    assert_eq!(sweep(&r.store).unwrap(), 0);
    assert!(ref_exists(&r, &before));
    db.execute(
        "UPDATE task_checkpoint_retention SET fingerprint='corrupt'",
        [],
    )
    .unwrap();
    assert!(sweep(&r.store).is_err());
}

#[test]
fn ref_maintenance_does_not_block_new_agents() {
    let (r, _, _, _, _) = setup();
    let maintenance = activity::maintenance(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap(),
    )
    .unwrap();
    r.store
        .claim("new", "session", "agent.run", &json!({}))
        .unwrap();
    let lease = activity::registered_run(&r.store, r.project.to_str().unwrap(), "new", "session")
        .unwrap()
        .unwrap();
    assert!(activity::exclusive(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap()
    )
    .is_err());
    lease.complete().unwrap();
    drop(maintenance);
    assert!(activity::exclusive(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap()
    )
    .is_ok());
}

#[test]
fn batches_observe_new_candidates_without_starving_and_unavailable_records_expire() {
    let (r, _, _, snapshot, _) = setup();
    for n in 0..BATCH * 2 {
        let run = format!("unavailable-{n:02}");
        r.store
            .claim(&run, "deleted", "agent.run", &json!({}))
            .unwrap();
        let c = capture(&r.store, r.dir.to_str().unwrap(), &run, "deleted", "before").unwrap();
        assert_eq!(c.state, "unavailable");
        r.store.transition(&run, "running", &Value::Null).unwrap();
        r.store.transition(&run, "succeeded", &Value::Null).unwrap();
    }
    let at = now() + 1000;
    let mut snapshot = snapshot;
    snapshot["hostEventCursor"] = json!(r.store.head().unwrap());
    for _ in 0..3 {
        prepare(&r.store, &snapshot, at).unwrap();
    }
    let db = r.store.connection().unwrap();
    let observed: i64 = db
        .query_row("SELECT COUNT(*) FROM task_checkpoint_retention", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(observed, BATCH as i64 * 2 + 1);
    let mut expired = 0;
    for _ in 0..3 {
        expired += prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap();
    }
    assert_eq!(expired, BATCH * 2 + 1);
    let mut swept = 0;
    for _ in 0..3 {
        swept += sweep(&r.store).unwrap();
    }
    assert_eq!(swept, BATCH * 2 + 1);
    assert_eq!(list(&r.store, "deleted", None).unwrap().len(), BATCH * 2);
    assert!(list(&r.store, "deleted", None)
        .unwrap()
        .iter()
        .all(|c| c.state == "expired"));
}

#[test]
#[ignore = "subprocess helper run by the crash regression"]
fn crash_child() {
    let root = std::path::PathBuf::from(std::env::var_os("LUMO_QA_RETENTION_ROOT").unwrap());
    let store = HostStore::open(&root.join("host")).unwrap();
    let snapshot: Value =
        serde_json::from_slice(&std::fs::read(root.join("workspace.json")).unwrap()).unwrap();
    prepare(&store, &snapshot, now() + RETAIN_MS * 2).unwrap();
    // Crash after expiry committed and the first ref was removed, without
    // acknowledging the plan. A second process must finish idempotently.
    let raw: String = store
        .connection()
        .unwrap()
        .query_row("SELECT document FROM task_checkpoint_retention", [], |r| {
            r.get(0)
        })
        .unwrap();
    let plan: Plan = serde_json::from_str(&raw).unwrap();
    let first = &plan.refs[0];
    let git = git::Git {
        cwd: first.root.clone().into(),
        deadline: Instant::now() + TIME_LIMIT,
    };
    git.output(
        &[
            "update-ref",
            "--no-deref",
            "-d",
            &first.reference,
            &first.commit,
        ],
        &[],
    )
    .unwrap();
    std::process::exit(79);
}

#[test]
fn independent_process_resumes_after_committed_expiry_and_partial_git_deletion() {
    let (r, before, after, snapshot, at) = setup();
    observe(&r, &snapshot, at);
    std::fs::write(r.dir.join("workspace.json"), snapshot.to_string()).unwrap();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "checkpoints::retention::tests::crash_child",
            "--ignored",
            "--nocapture",
        ])
        .env("LUMO_QA_RETENTION_ROOT", &r.dir)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(79));
    assert_eq!(state(&r), "expired");
    assert_eq!(
        usize::from(ref_exists(&r, &before)) + usize::from(ref_exists(&r, &after)),
        1
    );
    let reopened = HostStore::open(&r.dir.join("host")).unwrap();
    assert_eq!(sweep(&reopened).unwrap(), 1);
    assert!(!ref_exists(&r, &before) && !ref_exists(&r, &after));
}

#[test]
fn maintenance_refuses_another_git_directory_without_touching_either_repository() {
    let (r, before, _, snapshot, at) = setup();
    let other = Repo::new();
    other.baseline();
    assert!(activity::maintenance(
        r.project.to_str().unwrap(),
        other.project.join(".git").to_str().unwrap()
    )
    .is_err());
    let original_index = std::fs::read(r.project.join(".git/index")).unwrap();
    let other_index = std::fs::read(other.project.join(".git/index")).unwrap();
    observe(&r, &snapshot, at);
    prepare(&r.store, &snapshot, at + RETAIN_MS).unwrap();
    assert_eq!(sweep(&r.store).unwrap(), 1);
    assert!(!ref_exists(&r, &before));
    assert_eq!(
        std::fs::read(r.project.join(".git/index")).unwrap(),
        original_index
    );
    assert_eq!(
        std::fs::read(other.project.join(".git/index")).unwrap(),
        other_index
    );
}

#[test]
#[ignore = "subprocess helper run by maintenance process ownership regression"]
fn maintenance_child() {
    let root = std::path::PathBuf::from(std::env::var_os("LUMO_QA_RETENTION_ROOT").unwrap());
    let _maintenance = activity::maintenance(
        root.join("project").to_str().unwrap(),
        root.join("project/.git").to_str().unwrap(),
    )
    .unwrap();
    std::fs::write(root.join("maintenance-ready"), b"ready").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !root.join("maintenance-release").exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    // No destructors: the OS must release the real shared maintenance lock.
    std::process::exit(78);
}

#[test]
fn independent_maintenance_process_allows_agents_but_blocks_file_restoration() {
    struct Child(std::process::Child);
    impl Drop for Child {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let (r, before, _, _, _) = setup();
    let index = std::fs::read(r.project.join(".git/index")).unwrap();
    let mut child = Child(
        std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "checkpoints::retention::tests::maintenance_child",
                "--ignored",
                "--nocapture",
            ])
            .env("LUMO_QA_RETENTION_ROOT", &r.dir)
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !r.dir.join("maintenance-ready").exists() {
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "maintenance child exited before admission"
        );
        assert!(
            Instant::now() < deadline,
            "maintenance child did not acquire its lock"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    r.store
        .claim("during-maintenance", "session", "agent.run", &json!({}))
        .unwrap();
    let lease = activity::registered_run(
        &r.store,
        r.project.to_str().unwrap(),
        "during-maintenance",
        "session",
    )
    .unwrap()
    .unwrap();
    assert!(activity::exclusive(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap(),
    )
    .is_err());
    lease.complete().unwrap();
    // Maintenance alone must continue excluding an exclusive file writer.
    assert!(activity::exclusive(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap(),
    )
    .is_err());
    std::fs::write(r.dir.join("maintenance-release"), b"release").unwrap();
    assert_eq!(child.0.wait().unwrap().code(), Some(78));
    assert!(activity::exclusive(
        r.project.to_str().unwrap(),
        r.project.join(".git").to_str().unwrap(),
    )
    .is_ok());
    assert!(ref_exists(&r, &before));
    assert_eq!(std::fs::read(r.project.join(".git/index")).unwrap(), index);
    assert_eq!(
        std::fs::read(r.project.join("a.txt")).unwrap(),
        b"keep current changes\n"
    );
}
