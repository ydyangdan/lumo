//! Actual platform locks/SQLite with the common internal registration policy.
use super::*;
use crate::checkpoints::tests::Repo;
use serde_json::json;

fn claim(r: &Repo, id: &str) {
    r.store
        .claim(id, "session", "agent.run", &json!({}))
        .unwrap();
}
fn start(r: &Repo, id: &str) -> Lease {
    claim(r, id);
    registered_run(&r.store, r.project.to_str().unwrap(), id, "session")
        .unwrap()
        .unwrap()
}
fn ready(r: &Repo, id: &str) -> Result<(), String> {
    registered_source_ready(&r.store, id, "session", r.project.to_str().unwrap())
}

#[test]
fn receipt_ownership_is_checked_before_any_activity_is_registered() {
    let r = Repo::new();
    let root = r.project.to_str().unwrap();
    assert!(registered_run(&r.store, root, "missing", "session").is_err());
    claim(&r, "wrong-session");
    assert!(registered_run(&r.store, root, "wrong-session", "other").is_err());
    r.store
        .claim("wrong-kind", "session", "terminal", &json!({}))
        .unwrap();
    assert!(registered_run(&r.store, root, "wrong-kind", "session").is_err());
    assert_eq!(
        r.store
            .connection()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM task_checkpoint_activities",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn completed_interval_becomes_ready_and_reopen_checks_session_and_exact_ledger_identity() {
    let r = Repo::new();
    let active = start(&r, "completed");
    assert!(ready(&r, "completed").is_err());
    active.complete().unwrap();
    ready(&r, "completed").unwrap();
    let reopened = HostStore::open(r.store.identity().parent().unwrap()).unwrap();
    let root = r.project.to_str().unwrap();
    registered_source_ready(&reopened, "completed", "session", root).unwrap();
    assert!(registered_source_ready(&reopened, "completed", "different", root).is_err());
    let db = reopened.connection().unwrap();
    let ledger: String = db
        .query_row(
            "SELECT ledger FROM task_checkpoint_activities WHERE run_id='completed'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    db.execute(
        "UPDATE task_checkpoint_activities SET ledger=ledger || '.alias' WHERE run_id='completed'",
        [],
    )
    .unwrap();
    assert!(registered_source_ready(&reopened, "completed", "session", root).is_err());
    db.execute(
        "UPDATE task_checkpoint_activities SET ledger=?1 WHERE run_id='completed'",
        [&ledger],
    )
    .unwrap();
    registered_source_ready(&reopened, "completed", "session", root).unwrap();
    db.execute(
        "UPDATE task_checkpoint_activities SET owner='different-host' WHERE run_id='completed'",
        [],
    )
    .unwrap();
    assert!(registered_source_ready(&reopened, "completed", "session", root).is_err());
}

#[test]
fn overlapping_terminal_and_aborted_intervals_never_become_restore_evidence() {
    let r = Repo::new();
    let task = start(&r, "overlapped");
    let terminal = registered_terminal(r.project.to_str().unwrap(), "other-session")
        .unwrap()
        .unwrap();
    task.complete().unwrap();
    terminal.complete().unwrap();
    assert!(ready(&r, "overlapped").unwrap_err().contains("重叠"));
    drop(start(&r, "aborted"));
    assert!(ready(&r, "aborted").unwrap_err().contains("未正常结束"));
    start(&r, "later-independent").complete().unwrap();
    ready(&r, "later-independent").unwrap();
}

#[test]
fn persisted_restore_barrier_rejects_agent_terminal_and_historical_source_admission() {
    let r = Repo::new();
    start(&r, "original").complete().unwrap();
    let root = r.project.to_str().unwrap();
    let git = r.project.join(".git");
    let lock = exclusive(root, git.to_str().unwrap()).unwrap();
    lock.begin_restore(&r.store, "unfinished").unwrap();
    drop(lock);
    claim(&r, "blocked");
    assert!(registered_run(&r.store, root, "blocked", "session").is_err());
    assert!(registered_terminal(root, "terminal").is_err());
    assert!(ready(&r, "original").is_err());
    let lock = exclusive(root, git.to_str().unwrap()).unwrap();
    lock.restore_state(&r.store, "unfinished", "compensated", true)
        .unwrap();
    drop(lock);
    ready(&r, "original").unwrap();
}

#[cfg(windows)]
#[test]
fn windows_public_registration_holds_the_fence_through_capture_and_terminal_overlap() {
    let r = Repo::new();
    claim(&r, "public");
    let root = r.project.to_str().unwrap();
    let lease = run(&r.store, root, "public", "session").unwrap();
    assert!(lease.is_some());
    assert!(native::admit(
        lease.as_ref(),
        &r.store,
        &serde_json::from_value(json!({
            "runId":"public", "sessionId":"session", "cwd":root, "prompt":"fixture",
            "agent":{"id":"codex","name":"Codex","command":"node","args":[],"protocol":"codex"}
        }))
        .unwrap()
    )
    .unwrap()
    .is_some());
    let pty = terminal(root, "session").unwrap().unwrap();
    lease.unwrap().complete().unwrap();
    assert!(source_ready(&r.store, "public", "session", root).is_err());
    pty.complete().unwrap();
    assert!(source_ready(&r.store, "public", "session", root).is_err());
}

#[cfg(windows)]
#[test]
fn windows_uses_the_same_lease_for_nested_directories_and_preserves_non_git_chat() {
    let r = Repo::new();
    let root = r.project.to_str().unwrap();
    let child = r.project.join("中文 folder");
    fs::create_dir(&child).unwrap();
    let git = r.project.join(".git");
    let guard = exclusive(root, git.to_str().unwrap()).unwrap();
    assert!(terminal(child.to_str().unwrap(), "blocked").is_err());
    drop(guard);
    let terminal_lease = terminal(child.to_str().unwrap(), "pty").unwrap().unwrap();
    assert!(exclusive(root, git.to_str().unwrap()).is_err());
    terminal_lease.complete().unwrap();
    let other = r.dir.join("not a repo");
    fs::create_dir(&other).unwrap();
    assert!(terminal(other.to_str().unwrap(), "outside")
        .unwrap()
        .is_none());
    fs::write(other.join(".git"), b"not a gitfile").unwrap();
    assert!(terminal(other.to_str().unwrap(), "outside")
        .unwrap()
        .is_none());
    fs::write(other.join(".git"), b"gitdir: missing").unwrap();
    assert!(terminal(other.to_str().unwrap(), "unresolved").is_err());
}

#[cfg(windows)]
#[test]
fn windows_missing_git_preserves_shared_leases_without_authorizing_restore() {
    let r = Repo::new();
    let cwd = r.project.join("工作目录");
    fs::create_dir(&cwd).unwrap();
    r.git(&["init", "nested"]);
    let child = |mode: &str| {
        // Do not change PATH in the parent, even while running tests in parallel.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "checkpoints::activity::registration_tests::windows_missing_git_child",
                "--ignored",
            ])
            .env("PATH", "")
            .env("LUMO_ACTIVITY_CWD", &cwd)
            .env("LUMO_ACTIVITY_STORE", r.store.identity().parent().unwrap())
            .env("LUMO_ACTIVITY_MODE", mode)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout} {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    let lease = start(&r, "normal");
    child("shared");
    lease.complete().unwrap();
    assert!(ready(&r, "normal").unwrap_err().contains("重叠"));
    assert!(ready(&r, "shared").unwrap_err().contains("没有跨实例"));
    let root = r.project.to_str().unwrap();
    let git = r.project.join(".git");
    let guard = exclusive(root, git.to_str().unwrap()).unwrap();
    child("exclusive");
    guard.begin_restore(&r.store, "restore").unwrap();
    drop(guard);
    child("interrupted");
}

#[cfg(windows)]
#[test]
#[ignore = "child process without Git, started by the shared lease test"]
fn windows_missing_git_child() {
    let cwd = std::env::var("LUMO_ACTIVITY_CWD").unwrap();
    let root = Path::new(&cwd).parent().unwrap();
    let run_id = std::env::var("LUMO_ACTIVITY_MODE").unwrap();
    let store = HostStore::open(Path::new(&std::env::var("LUMO_ACTIVITY_STORE").unwrap())).unwrap();
    assert!(discover(&cwd).unwrap().is_none());
    store
        .claim(&run_id, "session", "agent.run", &json!({}))
        .unwrap();
    let lease = run(&store, &cwd, &run_id, "session");
    let pty = terminal(&cwd, "pty");
    if run_id != "shared" {
        assert!(lease.is_err() && pty.is_err());
        return;
    }
    let lease = lease.unwrap().unwrap();
    let request = serde_json::from_value(json!({
        "runId":run_id, "sessionId":"session", "cwd":cwd, "prompt":"fixture",
        "agent":{"id":"codex","name":"Codex","command":"node","args":[],"protocol":"codex"}
    }))
    .unwrap();
    assert!(native::admit(Some(&lease), &store, &request)
        .unwrap()
        .is_some());
    pty.unwrap().unwrap().complete().unwrap();
    lease.complete().unwrap();
    assert!(cleanup(root.to_str().unwrap()).is_err());
    assert!(registration_scope(&cwd).is_err());
    assert!(terminal(root.join("nested").to_str().unwrap(), "ambiguous").is_err());
    assert!(same_worktree(
        root.join("nested/missing").to_str().unwrap(),
        &fs::canonicalize(root).unwrap()
    )
    .unwrap());
}
