use super::*;
use crate::checkpoints::tests::Repo;
#[test]
fn ordinary_chat_admission_accepts_empty_directories_and_invalid_ancestor_git_markers() {
    let r=Repo::new();
    let empty=r.dir.join("empty");
    fs::create_dir(&empty).unwrap();
    for invalid in [false,true] {
        if invalid {fs::create_dir(r.dir.join(".git")).unwrap();}
        let id=if invalid {"invalid-ancestor"} else {"no-project"};
        r.store.claim(id,"chat","agent.run",&serde_json::json!({})).unwrap();
        assert!(run(&r.store,empty.to_str().unwrap(),id,"chat").unwrap().is_none());
        let capture=crate::checkpoints::capture(&r.store,empty.to_str().unwrap(),id,"chat","before").unwrap();
        assert_eq!(capture.state,"unavailable");
        assert!(terminal(empty.to_str().unwrap(),"chat").unwrap().is_none());
    }
}
fn start(r: &Repo, id: &str) -> Lease {
    r.store
        .claim(id, "session", "agent.run", &serde_json::json!({}))
        .unwrap();
    run(&r.store, r.project.to_str().unwrap(), id, "session")
        .unwrap()
        .unwrap()
}
#[test]
fn activity_proves_normal_capture_interval_and_blocks_restore_until_after_finalization() {
    let r = Repo::new();
    r.baseline();
    let lease = start(&r, "one");
    assert!(
        source_ready(&r.store, "one", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("仍有")
    );
    lease.complete().unwrap();
    source_ready(&r.store, "one", "session", r.project.to_str().unwrap()).unwrap();
    assert!(source_ready(&r.store, "one", "foreign", r.project.to_str().unwrap()).is_err());
    let next = start(&r, "two");
    next.complete().unwrap();
    source_ready(&r.store, "one", "session", r.project.to_str().unwrap()).unwrap();
}
#[test]
fn activity_records_historical_overlap_across_instances_and_distinguishes_linked_worktrees() {
    let r = Repo::new();
    r.baseline();
    let first = start(&r, "one");
    let other = HostStore::open(&r.dir.join("other-instance")).unwrap();
    crate::checkpoints::schema(&other).unwrap();
    other
        .claim("two", "other-session", "agent.run", &serde_json::json!({}))
        .unwrap();
    let second = run(&other, r.project.to_str().unwrap(), "two", "other-session")
        .unwrap()
        .unwrap();
    first.complete().unwrap();
    second.complete().unwrap();
    assert!(
        source_ready(&r.store, "one", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("重叠")
    );
    assert!(
        source_ready(&other, "two", "other-session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("重叠")
    );
    let linked = r.dir.join("linked");
    r.git(&["worktree", "add", "-b", "other", linked.to_str().unwrap()]);
    let a = start(&r, "original");
    let b = terminal(linked.to_str().unwrap(), "pty").unwrap().unwrap();
    a.complete().unwrap();
    source_ready(&r.store, "original", "session", r.project.to_str().unwrap()).unwrap();
    b.complete().unwrap();
    cleanup_test_scope(linked.to_str().unwrap());
}
#[test]
fn activity_pty_lease_marks_overlap_and_restore_exclusive_lock_blocks_new_launches() {
    let r = Repo::new();
    r.baseline();
    let agent = start(&r, "source");
    let pty = terminal(r.project.to_str().unwrap(), "pty")
        .unwrap()
        .unwrap();
    agent.complete().unwrap();
    assert!(
        source_ready(&r.store, "source", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("仍有")
    );
    pty.complete().unwrap();
    assert!(
        source_ready(&r.store, "source", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("重叠")
    );
    let lock =
        platform::Lock::open(discover(r.project.to_str().unwrap()).unwrap().unwrap()).unwrap();
    assert!(lock.try_exclusive().unwrap());
    assert!(terminal(r.project.to_str().unwrap(), "new-pty").is_err());
    drop(lock);
    terminal(r.project.to_str().unwrap(), "new-pty")
        .unwrap()
        .unwrap()
        .complete()
        .unwrap();
}
#[test]
fn activity_missing_or_aborted_sources_are_never_guessed_as_exclusive() {
    let r = Repo::new();
    r.baseline();
    assert!(
        source_ready(&r.store, "old", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("旧任务")
    );
    drop(start(&r, "aborted"));
    assert!(
        source_ready(&r.store, "aborted", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("未正常结束")
    );
    let outside = r.dir.join("non-git");
    fs::create_dir(&outside).unwrap();
    assert!(terminal(outside.to_str().unwrap(), "none")
        .unwrap()
        .is_none());
}
#[test]
#[ignore = "spawned by activity crash test"]
fn activity_child_exit() {
    let root = std::env::var("LUMO_ACTIVITY_STORE").unwrap();
    let cwd = std::env::var("LUMO_ACTIVITY_CWD").unwrap();
    let store = HostStore::open(Path::new(&root)).unwrap();
    let _lease = run(&store, &cwd, "crashed", "session").unwrap().unwrap();
    std::process::exit(79);
}
#[test]
fn activity_process_exit_preserves_unfinished_evidence_and_next_admission_reconciles_it_as_interrupted(
) {
    let r = Repo::new();
    r.baseline();
    r.store
        .claim("crashed", "session", "agent.run", &serde_json::json!({}))
        .unwrap();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "checkpoints::activity::tests::activity_child_exit",
            "--ignored",
            "--nocapture",
        ])
        .env("LUMO_ACTIVITY_STORE", r.store.identity().parent().unwrap())
        .env("LUMO_ACTIVITY_CWD", &r.project)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(79));
    assert!(
        source_ready(&r.store, "crashed", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("未正常结束")
    );
    start(&r, "later").complete().unwrap();
    let scope = discover(r.project.to_str().unwrap()).unwrap().unwrap();
    let lock = platform::Lock::open(scope).unwrap();
    let state: String = lock
        .db()
        .unwrap()
        .query_row(
            "SELECT state FROM activities WHERE run_id='crashed'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(state, "interrupted");
    source_ready(&r.store, "later", "session", r.project.to_str().unwrap()).unwrap();
    assert!(source_ready(&r.store, "crashed", "session", r.project.to_str().unwrap()).is_err());
}

#[test]
#[ignore = "isolated worktree admission timing; run explicitly"]
fn activity_admission_timing_with_ten_thousand_historical_intervals() {
    let r = Repo::new();
    r.baseline();
    let lock =
        platform::Lock::open(discover(r.project.to_str().unwrap()).unwrap().unwrap()).unwrap();
    assert!(lock.try_exclusive().unwrap());
    let mut db = lock.db().unwrap();
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Deferred)
        .unwrap();
    for i in 0..10_000 {
        let id = format!("history-{i}");
        tx.execute(
            "INSERT INTO timeline(activity_id,phase) VALUES(?1,'start')",
            [&id],
        )
        .unwrap();
        let start = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO timeline(activity_id,phase) VALUES(?1,'completed')",
            [&id],
        )
        .unwrap();
        let end = tx.last_insert_rowid();
        tx.execute("INSERT INTO activities(id,owner,run_id,session_id,kind,start_sequence,end_sequence,state,overlapped) VALUES(?1,'benchmark',?1,'benchmark','agent',?2,?3,'completed',0)",params![id,start,end]).unwrap();
    }
    tx.commit().unwrap();
    drop(db);
    drop(lock);
    let mut admission = vec![];
    let mut completion = vec![];
    for i in 0..30 {
        let id = format!("sample-{i}");
        r.store
            .claim(&id, "session", "agent.run", &serde_json::json!({}))
            .unwrap();
        let start = Instant::now();
        let lease = run(&r.store, r.project.to_str().unwrap(), &id, "session")
            .unwrap()
            .unwrap();
        admission.push(start.elapsed().as_micros() as u64);
        let start = Instant::now();
        lease.complete().unwrap();
        completion.push(start.elapsed().as_micros() as u64);
    }
    admission.sort_unstable();
    completion.sort_unstable();
    println!(
        "{}",
        serde_json::json!({"history":10000,"samples":30,"admissionMedianUs":admission[15],"admissionP95Us":admission[28],"completionMedianUs":completion[15],"completionP95Us":completion[28],"scope":"worktree admission only, no model/CLI/capture"})
    );
    source_ready(
        &r.store,
        "sample-29",
        "session",
        r.project.to_str().unwrap(),
    )
    .unwrap();
}

#[cfg(unix)]
#[test]
fn activity_does_not_require_git_directory_writes_and_legacy_bindings_cannot_be_adopted() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let r = Repo::new();
    r.baseline();
    let git = r.project.join(".git");
    let original = fs::metadata(&git).unwrap().permissions();
    struct Reset(PathBuf, fs::Permissions);
    impl Drop for Reset {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.0, self.1.clone());
        }
    }
    let _reset = Reset(git.clone(), original);
    fs::set_permissions(&git, fs::Permissions::from_mode(0o555)).unwrap();
    start(&r, "readonly").complete().unwrap();
    source_ready(&r.store, "readonly", "session", r.project.to_str().unwrap()).unwrap();
    assert!(!git.join("lumo-checkpoint-restore.lock").exists());
    assert!(!git.join("lumo-checkpoint-activity.sqlite").exists());
    let ledger: String = r
        .store
        .connection()
        .unwrap()
        .query_row(
            "SELECT ledger FROM task_checkpoint_activities WHERE run_id='readonly'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(!Path::new(&ledger).starts_with(&r.project));
    assert_eq!(fs::metadata(&ledger).unwrap().mode() & 0o777, 0o600);
    r.store
        .connection()
        .unwrap()
        .execute(
            "UPDATE task_checkpoint_activities SET ledger='' WHERE run_id='readonly'",
            [],
        )
        .unwrap();
    assert!(
        source_ready(&r.store, "readonly", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("旧活动记录")
    );
}

#[test]
fn activity_durable_restore_barrier_blocks_other_instances_after_os_lock_is_released() {
    let r = Repo::new();
    r.baseline();
    start(&r, "source").complete().unwrap();
    let scope = discover(r.project.to_str().unwrap()).unwrap().unwrap();
    let guard = exclusive(r.project.to_str().unwrap(), scope.git.to_str().unwrap()).unwrap();
    guard.begin_restore(&r.store, "restore").unwrap();
    guard.begin_restore(&r.store, "restore").unwrap();
    drop(guard);
    let other = HostStore::open(&r.dir.join("another-host")).unwrap();
    crate::checkpoints::schema(&other).unwrap();
    other
        .claim(
            "new-run",
            "other-session",
            "agent.run",
            &serde_json::json!({}),
        )
        .unwrap();
    assert!(run(
        &other,
        r.project.to_str().unwrap(),
        "new-run",
        "other-session"
    )
    .is_err());
    assert!(terminal(r.project.to_str().unwrap(), "new-pty").is_err());
    assert!(
        source_ready(&r.store, "source", "session", r.project.to_str().unwrap())
            .unwrap_err()
            .contains("未完成")
    );
    let guard = exclusive(r.project.to_str().unwrap(), scope.git.to_str().unwrap()).unwrap();
    assert!(guard
        .restore_state(&other, "restore", "compensated", true)
        .is_err());
    assert!(guard.begin_restore(&other, "foreign").is_err());
    drop(guard);
    assert!(terminal(r.project.to_str().unwrap(), "new-pty").is_err());
    let guard = exclusive(r.project.to_str().unwrap(), scope.git.to_str().unwrap()).unwrap();
    guard
        .restore_state(&r.store, "restore", "compensated", true)
        .unwrap();
    drop(guard);
    terminal(r.project.to_str().unwrap(), "new-pty")
        .unwrap()
        .unwrap()
        .complete()
        .unwrap();
}
