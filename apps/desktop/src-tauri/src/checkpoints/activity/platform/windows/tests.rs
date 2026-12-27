use super::*;
use std::{fs, path::PathBuf};
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let p =
            std::env::temp_dir().join(format!("lumo-windows-activity-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&p).unwrap();
        Self(fs::canonicalize(p).unwrap())
    }
    fn scope(&self) -> Scope {
        Scope {
            root: self.0.clone(),
            git: self.0.join("git"),
            runtime: self.0.join("runtime/worktree"),
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn shared_activity_ledger_records_overlap_and_keeps_exclusive_restore_out() {
    let f = Fixture::new();
    let mut a = Active::start(f.scope(), "host-a", Some("a"), "s-a", "agent").unwrap();
    let mut b = Active::start(f.scope(), "host-b", None, "s-b", "terminal").unwrap();
    let lock = Lock::open(f.scope()).unwrap();
    assert!(!lock.try_exclusive().unwrap());
    a.finish("completed").unwrap();
    b.finish("completed").unwrap();
    let db = lock.db().unwrap();
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM activities WHERE overlapped=1 AND state='completed'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        2
    );
    drop(db);
    drop((a, b));
    assert!(lock.try_exclusive().unwrap());
}

#[test]
fn crashed_interval_closes_as_interrupted_and_restore_barrier_survives_lock_drop() {
    let f = Fixture::new();
    let mut a = Active::start(f.scope(), "host-a", Some("a"), "s-a", "agent").unwrap();
    a.finished = true; // Model a persisted interval whose process exited before finish.
    drop(a);
    let mut b = Active::start(f.scope(), "host-b", Some("b"), "s-b", "agent").unwrap();
    assert_eq!(
        b.lock
            .db()
            .unwrap()
            .query_row("SELECT state FROM activities WHERE run_id='a'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
        "interrupted"
    );
    b.finish("completed").unwrap();
    drop(b);
    let lock = Lock::open(f.scope()).unwrap();
    assert!(lock.try_exclusive().unwrap());
    lock.db()
        .unwrap()
        .execute(
            "INSERT INTO restores(owner,id,state,active) VALUES('host-a','restore','restoring',1)",
            [],
        )
        .unwrap();
    drop(lock);
    assert!(Active::start(f.scope(), "host-c", None, "s-c", "terminal").is_err());
    let lock = Lock::open(f.scope()).unwrap();
    assert!(lock.try_exclusive().unwrap());
}

#[test]
fn restore_epoch_and_publication_release_the_protected_ledger() {
    use crate::{checkpoints::tests::Repo, types::RunRequest};
    use serde_json::json;
    let r = Repo::new();
    let root = r.project.to_str().unwrap();
    let git = r.project.join(".git");
    let request: RunRequest = serde_json::from_value(json!({
        "runId":"internal-restore", "sessionId":"branch", "cwd":root, "prompt":"fixture",
        "agent":{"id":"codex","name":"Codex","command":"node","args":[],"protocol":"codex","env":{}}
    }))
    .unwrap();
    let scope = discover(root).unwrap().unwrap();
    let lock = exclusive(root, git.to_str().unwrap()).unwrap();
    lock.begin_restore(&r.store, "restore").unwrap();
    assert!(lock
        .advance_native(&r.store, "restore", &request, "branch", "fork")
        .is_err());
    lock.restore_state(&r.store, "restore", "files-applied", false)
        .unwrap();
    let stamp = lock
        .advance_native(&r.store, "restore", &request, "branch", "fork")
        .unwrap();
    assert_eq!(stamp.epoch, 1);
    assert_eq!(
        lock.advance_native(&r.store, "restore", &request, "branch", "fork")
            .unwrap(),
        stamp
    );
    assert!(lock
        .advance_native(&r.store, "restore", &request, "branch", "different")
        .is_err());
    assert_eq!(
        lock.affected_sessions(
            &r.store,
            &json!({
                "sessions":[{"id":"local", "workspaceId":"project"}],
                "workspaces":[{"id":"project", "path":root}]
            })
        )
        .unwrap(),
        ["local"]
    );
    drop(lock);
    assert!(Active::start(scope.clone(), "unrelated", None, "other", "terminal").is_err());
    let digest = "a".repeat(64);
    let mut published = native::PublishedContext {
        id: "restore",
        request: &request,
        session: "branch",
        thread: "wrong",
        stamp: &stamp,
        digest: &digest,
    };
    assert!(native::finish(&r.store, root, git.to_str().unwrap(), &published).is_err());
    assert!(Active::start(scope.clone(), "unrelated", None, "other", "agent").is_err());
    published.thread = "fork";
    native::finish(&r.store, root, git.to_str().unwrap(), &published).unwrap();
    native::finish(&r.store, root, git.to_str().unwrap(), &published).unwrap();
    let other_digest = "b".repeat(64);
    published.digest = &other_digest;
    assert!(native::finish(&r.store, root, git.to_str().unwrap(), &published).is_err());
    let mut after = Active::start(scope.clone(), "test", None, "after", "terminal").unwrap();
    after.finish("completed").unwrap();
    drop(after);
    terminal(root, "public")
        .unwrap()
        .unwrap()
        .complete()
        .unwrap();
    assert!(source_ready(&r.store, "old", "old", root).is_err());
    fs::remove_dir_all(scope.runtime).unwrap();
}

#[test]
fn admission_requires_a_fixed_local_ntfs_volume() {
    assert!(!local_ntfs(Path::new(r"\\server\share\repo")).unwrap());
    assert!(!local_ntfs(Path::new(r"\\?\UNC\server\share\repo")).unwrap());
    assert!(!local_ntfs(Path::new(r"\\.\PhysicalDrive0")).unwrap());
    assert!(!local_ntfs(Path::new("repo")).unwrap());
    let ntfs: Vec<_> = "NTFS".encode_utf16().collect();
    assert!(supported_volume(DRIVE_FIXED, &ntfs));
    assert!(!supported_volume(4, &ntfs)); // DRIVE_REMOTE
    for name in ["ReFS", "exFAT", "FAT32", ""] {
        assert!(!supported_volume(
            DRIVE_FIXED,
            &name.encode_utf16().collect::<Vec<_>>()
        ));
    }
    assert!(local_ntfs(&Fixture::new().0).unwrap());
}
