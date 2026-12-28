use super::git::{read_bounded, safe_read, valid_path};
use super::preview::{file, preview};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};

use super::*;

#[cfg(windows)]
#[test]
fn blob_import_does_not_modify_legacy_inherited_spool_directory() {
    let r = Repo::new();
    r.baseline();
    r.write("new-content.txt", b"new blob uses length-framed stdin");
    let base = r.store.identity().parent().unwrap();
    let legacy = base.join("checkpoint-spool");
    fs::create_dir(&legacy).unwrap();
    fs::write(legacy.join("keep"), b"legacy data").unwrap();
    let captured = r.capture("private-spool", "before");
    assert_eq!(captured.state, "captured", "{:?}", captured.reason);
    assert_eq!(fs::read(legacy.join("keep")).unwrap(), b"legacy data");
    assert!(!base.join("checkpoint-spool-private-v1").exists());
}

struct RepoCleanup(PathBuf);

impl Drop for RepoCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) struct Repo {
    pub(super) dir: PathBuf,
    pub(super) project: PathBuf,
    pub(super) store: HostStore,
    // Fields drop in declaration order. Windows cannot delete an open SQLite file.
    _cleanup: RepoCleanup,
}
impl Drop for Repo {
    fn drop(&mut self) {
        #[cfg(any(target_os = "macos", target_os = "linux", windows))]
        activity::cleanup_test_scope(self.project.to_str().unwrap());
    }
}

#[test]
fn repository_identity_distinguishes_linked_worktrees_with_spaces() {
    use std::time::{Duration, Instant};

    let repo = Repo::new();
    repo.baseline();
    let linked = repo.dir.join("中文 linked tree");
    repo.git(&[
        "worktree",
        "add",
        "--quiet",
        "--detach",
        linked.to_str().unwrap(),
        "HEAD",
    ]);
    let probe = |root: &std::path::Path| git::Git {
        cwd: root.to_owned(),
        deadline: Instant::now() + Duration::from_secs(15),
    };
    let main = probe(&repo.project);
    let (dir, common, format) = main.repository_identity().unwrap();
    assert_eq!(dir, fs::canonicalize(repo.project.join(".git")).unwrap());
    assert_eq!(dir, common);
    assert_eq!(
        format,
        main.text(&["rev-parse", "--show-object-format"]).unwrap()
    );

    let mut worktree = probe(&linked);
    let (linked_dir, shared, object_format) = worktree.repository_identity().unwrap();
    assert_ne!(linked_dir, dir);
    assert_eq!(shared, common);
    assert_eq!(object_format, format);
    assert_eq!(
        linked_dir,
        fs::canonicalize(worktree.text(&["rev-parse", "--absolute-git-dir"]).unwrap()).unwrap()
    );
    worktree.deadline = Instant::now();
    assert!(worktree.repository_identity().is_err());
}

#[test]
fn dropping_a_checkpoint_repo_removes_its_database_and_worktree() {
    let repo = Repo::new();
    let dir = repo.dir.clone();
    assert!(repo.store.identity().is_file());
    drop(repo);
    assert!(!dir.try_exists().unwrap());
}

impl Repo {
    pub(super) fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("lumo-checkpoints-{}", uuid::Uuid::new_v4()));
        let project = dir.join("project");
        fs::create_dir_all(&project).unwrap();
        let store = HostStore::open(&dir.join("host")).unwrap();
        schema(&store).unwrap();
        let repo = Self {
            _cleanup: RepoCleanup(dir.clone()),
            dir,
            project,
            store,
        };
        repo.git(&["init"]);
        repo.git(&["config", "user.name", "QA"]);
        repo.git(&["config", "user.email", "qa@example.test"]);
        repo
    }
    pub(super) fn git(&self, args: &[&str]) -> Vec<u8> {
        let out = Command::new("git")
            .args(args)
            .current_dir(&self.project)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    }
    pub(super) fn baseline(&self) {
        self.write("a.txt", b"base\n");
        self.write("delete.txt", b"preserve deleted\n");
        self.git(&["add", "."]);
        self.git(&["commit", "-m", "baseline"]);
    }
    pub(super) fn write(&self, name: &str, bytes: &[u8]) {
        let path = self.project.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
    pub(super) fn capture(&self, run: &str, phase: &str) -> Checkpoint {
        self.store
            .claim(run, "session", "agent.run", &serde_json::json!({}))
            .unwrap();
        capture(
            &self.store,
            self.project.to_str().unwrap(),
            run,
            "session",
            phase,
        )
        .unwrap()
    }
    pub(super) fn manifest(&self, c: &Checkpoint) -> Manifest {
        manifest(&self.store, &c.id, "session").unwrap()
    }
    fn blob(&self, c: &Checkpoint, path: &str) -> Vec<u8> {
        self.git(&[
            "cat-file",
            "blob",
            &format!("{}:worktree/{path}", c.commit.as_deref().unwrap()),
        ])
    }
}
#[test]
fn captures_staged_unstaged_untracked_deleted_and_exact_index_without_changing_branch() {
    let r = Repo::new();
    r.baseline();
    r.write("a.txt", b"staged\n");
    r.git(&["add", "a.txt"]);
    r.write("a.txt", b"unstaged\r\n");
    let untracked = if cfg!(windows) {
        "untracked/中文 space.txt"
    } else {
        "untracked/中文 \t\n.txt"
    };
    r.write(untracked, b"untracked\0binary");
    fs::remove_file(r.project.join("delete.txt")).unwrap();
    r.write(".gitignore", b"ignored\n");
    r.write("ignored/secret", b"not snapshotted");
    let index = fs::read(r.project.join(".git/index")).unwrap();
    let head = r.git(&["rev-parse", "HEAD"]);
    let status = r.git(&["status", "--porcelain=v1", "-z"]);
    let c = r.capture("run", "before");
    assert_eq!(c.state, "captured", "{:?}", c.reason);
    assert_eq!(r.blob(&c, "a.txt"), b"unstaged\r\n");
    assert_eq!(r.blob(&c, untracked), b"untracked\0binary");
    let m = r.manifest(&c);
    assert_eq!(STANDARD.decode(m.index.unwrap()).unwrap(), index);
    assert!(!m
        .entries
        .iter()
        .any(|e| e.path == "delete.txt" || e.path.starts_with("ignored/")));
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(r.git(&["status", "--porcelain=v1", "-z"]), status);
    assert!(c.reference.unwrap().starts_with("refs/lumo/checkpoints/"));
    assert_eq!(r.git(&["log", "--format=%s"]), b"baseline\n");
}
#[test]
fn snapshots_do_not_run_filters_or_hooks_and_preserve_crlf() {
    let r = Repo::new();
    r.baseline();
    let marker = r.dir.join("filter-ran");
    r.git(&[
        "config",
        "filter.evil.clean",
        &format!("touch '{}'", marker.display()),
    ]);
    r.write(".gitattributes", b"*.txt filter=evil text eol=lf\n");
    r.write("a.txt", b"raw\r\nbytes\r\n");
    r.write(".git/hooks/reference-transaction", b"#!/bin/sh\nexit 1\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            r.project.join(".git/hooks/reference-transaction"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }
    let c = r.capture("filters", "before");
    assert_eq!(c.state, "captured", "{:?}", c.reason);
    assert_eq!(r.blob(&c, "a.txt"), b"raw\r\nbytes\r\n");
    assert!(!marker.exists());
}
#[test]
fn captures_unborn_repository_without_creating_branch_commit_or_index() {
    let r = Repo::new();
    r.write("a.txt", b"new");
    let c = r.capture("unborn", "before");
    assert_eq!(c.state, "captured", "{:?}", c.reason);
    assert!(r.manifest(&c).head.is_none());
    assert!(!r.project.join(".git/index").exists());
    assert_eq!(r.blob(&c, "a.txt"), b"new");
    assert!(!Command::new("git")
        .args(["rev-parse", "--verify", "HEAD"])
        .current_dir(&r.project)
        .output()
        .unwrap()
        .status
        .success());
}
#[test]
fn linked_worktree_has_own_index_and_identity() {
    let r = Repo::new();
    r.baseline();
    let linked = r.dir.join("linked");
    r.git(&["worktree", "add", "-b", "linked", linked.to_str().unwrap()]);
    fs::write(linked.join("a.txt"), b"linked dirty\n").unwrap();
    let main_index = fs::read(r.project.join(".git/index")).unwrap();
    r.store
        .claim("linked", "session", "agent.run", &serde_json::json!({}))
        .unwrap();
    let c = capture(
        &r.store,
        linked.to_str().unwrap(),
        "linked",
        "session",
        "before",
    )
    .unwrap();
    assert_eq!(c.state, "captured", "{:?}", c.reason);
    let m = r.manifest(&c);
    assert_ne!(m.git_dir, m.common_dir);
    assert_eq!(m.branch.as_deref(), Some("refs/heads/linked"));
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), main_index);
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"base\n");
}
#[test]
fn immutable_idempotent_captures_and_session_bound_preview() {
    let r = Repo::new();
    r.baseline();
    let c = r.capture("run", "before");
    r.write("a.txt", b"changed");
    assert_eq!(r.capture("run", "before").id, c.id);
    r.write("new.txt", b"new");
    fs::remove_file(r.project.join("delete.txt")).unwrap();
    let after = r.capture("run", "after");
    let preview = preview(&r.store, "session", "run").unwrap();
    assert_eq!(
        preview
            .changes
            .iter()
            .map(|c| (&*c.path, &*c.status))
            .collect::<Vec<_>>(),
        vec![
            ("a.txt", "modified"),
            ("delete.txt", "deleted"),
            ("new.txt", "added")
        ]
    );
    assert!(!preview.can_restore);
    assert!(preview.restore_reason.contains("上下文"));
    assert_eq!(preview.after.id, after.id);
    assert_eq!(list(&r.store, "session", Some("run")).unwrap().len(), 2);
    assert!(super::preview::preview(&r.store, "other-session", "run").is_err());
}
#[test]
fn refuses_submodules_conflicts_and_split_index_instead_of_partial_success() {
    let r = Repo::new();
    r.baseline();
    let oid = String::from_utf8(r.git(&["rev-parse", "HEAD"])).unwrap();
    r.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{},sub", oid.trim()),
    ]);
    let c = r.capture("sub", "before");
    assert_eq!(c.state, "unavailable");
    assert!(c.reason.unwrap().contains("子模块"));
    r.git(&["update-index", "--force-remove", "sub"]);
    r.git(&["update-index", "--split-index"]);
    let c = r.capture("split", "before");
    assert_eq!(c.state, "unavailable");
    assert!(c.reason.unwrap().contains("共享索引"));
    r.git(&["update-index", "--no-split-index"]);
    let blob = String::from_utf8(r.git(&["hash-object", "a.txt"])).unwrap();
    let mut child = Command::new("git")
        .args(["update-index", "--index-info"])
        .current_dir(&r.project)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            format!(
                "0 {}\ta.txt\n100644 {} 1\ta.txt\n100644 {} 2\ta.txt\n",
                "0".repeat(40),
                blob.trim(),
                blob.trim()
            )
            .as_bytes(),
        )
        .unwrap();
    assert!(child.wait().unwrap().success());
    let c = r.capture("conflict", "before");
    assert_eq!(c.state, "unavailable");
    assert!(c.reason.unwrap().contains("冲突"));
}
#[test]
fn refuses_large_or_non_git_projects_and_invalid_paths() {
    let r = Repo::new();
    let file = fs::File::create(r.project.join("large.bin")).unwrap();
    file.set_len(MAX_FILE + 1).unwrap();
    // Close the writer before testing the size boundary. Windows correctly
    // rejects a file still held writable, which is a separate guard.
    drop(file);
    let c = r.capture("large", "before");
    assert_eq!(c.state, "unavailable");
    assert!(
        c.reason.as_ref().unwrap().contains("16 MiB"),
        "{:?}",
        c.reason
    );
    let outside = r.dir.join("not-git");
    fs::create_dir(&outside).unwrap();
    r.store
        .claim("non-git", "session", "agent.run", &serde_json::json!({}))
        .unwrap();
    let c = capture(
        &r.store,
        outside.to_str().unwrap(),
        "non-git",
        "session",
        "before",
    )
    .unwrap();
    assert_eq!(c.state, "unavailable");
    for path in [
        "../outside",
        "/tmp/file",
        "a/.git/config",
        "a/../b",
        "a\\b",
        "a//b",
    ] {
        assert!(valid_path(path).is_err(), "{path}");
    }
    assert!(capture(&r.store, "/", "", "session", "before").is_err());
    assert!(capture(&r.store, "/", "run", "session", "other").is_err());
    assert_eq!(list(&r.store, "session", None).unwrap().len(), 2);
}
#[cfg(unix)]
#[test]
fn symlinks_and_executable_bits_are_saved_without_following_outside_links() {
    use std::os::unix::{
        ffi::OsStrExt,
        fs::{symlink, PermissionsExt},
    };
    let r = Repo::new();
    r.baseline();
    let outside = r.dir.join("secret");
    fs::write(&outside, b"OUTSIDE_PRIVATE").unwrap();
    symlink(&outside, r.project.join("link")).unwrap();
    r.write("run.sh", b"#!/bin/sh\n");
    fs::set_permissions(r.project.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    let c = r.capture("links", "before");
    assert_eq!(c.state, "captured", "{:?}", c.reason);
    assert_eq!(r.blob(&c, "link"), outside.as_os_str().as_bytes());
    let m = r.manifest(&c);
    assert_eq!(
        m.entries.iter().find(|e| e.path == "link").unwrap().mode,
        "120000"
    );
    assert_eq!(
        m.entries.iter().find(|e| e.path == "run.sh").unwrap().mode,
        "100755"
    );
    assert!(!serde_json::to_string(&m)
        .unwrap()
        .contains("OUTSIDE_PRIVATE"));
    assert!(read_bounded(&r.project.join("link"), MAX_FILE).is_err());
}
#[test]
fn captured_views_do_not_expose_raw_index_credentials_or_file_contents() {
    let r = Repo::new();
    r.write("api.env", b"SECRET_API_KEY");
    let c = r.capture("private", "before");
    assert_eq!(c.state, "captured", "{:?}", c.reason);
    let value = serde_json::to_value(&c).unwrap();
    assert!(value.get("index").is_none());
    assert!(value.get("entries").is_none());
    assert!(!value.to_string().contains("SECRET_API_KEY"));
    assert!(value.get("commit").unwrap().is_string());
    assert_eq!(schema(&r.store), Ok(()));
    let reopened = HostStore::open(&r.dir.join("host")).unwrap();
    assert_eq!(list(&reopened, "session", None).unwrap()[0].id, c.id);
}
#[test]
fn preview_reads_saved_blobs_instead_of_the_current_worktree() {
    let r = Repo::new();
    r.baseline();
    r.capture("preview", "before");
    r.write("a.txt", b"after\n");
    r.write("binary", b"\0\xff");
    r.capture("preview", "after");
    r.write("a.txt", b"newer unrelated edit\n");
    let value = file(&r.store, "session", "preview", "a.txt").unwrap();
    assert_eq!(value.before.as_deref(), Some("base\n"));
    assert_eq!(value.after.as_deref(), Some("after\n"));
    assert!(!value.binary);
    let value = file(&r.store, "session", "preview", "binary").unwrap();
    assert!(value.binary);
    assert!(value.before.is_none());
    assert!(value.after.is_none());
    assert!(file(&r.store, "foreign", "preview", "a.txt").is_err());
    assert!(file(&r.store, "session", "preview", "../a.txt").is_err());
}
#[test]
fn supports_sha256_git_repositories() {
    let r = Repo::new();
    fs::remove_dir_all(r.project.join(".git")).unwrap();
    r.git(&["init", "--object-format=sha256"]);
    r.write("raw.txt", b"raw\r\n");
    let c = r.capture("sha256", "before");
    assert_eq!(c.state, "captured", "{:?}", c.reason);
    assert_eq!(c.commit.as_ref().unwrap().len(), 64);
    assert_eq!(r.blob(&c, "raw.txt"), b"raw\r\n");
    assert_eq!(r.manifest(&c).format, "sha256");
}
#[cfg(unix)]
#[test]
fn file_reads_reject_directory_symlinks_and_special_files() {
    use std::os::unix::fs::symlink;
    let r = Repo::new();
    let outside = r.dir.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("secret"), b"OUTSIDE").unwrap();
    symlink(&outside, r.project.join("parent")).unwrap();
    assert!(safe_read(&r.project, "parent/secret").is_err());
    let fifo = std::ffi::CString::new(r.project.join("fifo").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    assert!(safe_read(&r.project, "fifo").is_err());
}
#[test]
fn batch_capture_reuses_objects_for_a_real_thousand_file_project() {
    let r = Repo::new();
    for i in 0..1000 {
        r.write(
            &format!("src/group-{}/part-{}/{i:04}.txt", i / 50, i / 10),
            format!("file {i}\n").as_bytes(),
        );
    }
    let start = Instant::now();
    let before = r.capture("batch", "before");
    let cold = start.elapsed();
    assert_eq!(before.state, "captured", "{:?}", before.reason);
    let start = Instant::now();
    let after = r.capture("batch", "after");
    let warm = start.elapsed();
    assert_eq!(after.state, "captured", "{:?}", after.reason);
    assert_eq!(before.file_count, 1000);
    assert_eq!(r.manifest(&before).entries, r.manifest(&after).entries);
    let tree = |c: &Checkpoint| {
        r.git(&[
            "rev-parse",
            &format!("{}:worktree", c.commit.as_deref().unwrap()),
        ])
    };
    assert_eq!(tree(&before), tree(&after));
    assert_eq!(r.blob(&before, "src/group-0/part-0/0000.txt"), b"file 0\n");
    assert_eq!(r.blob(&after, "src/group-19/part-99/0999.txt"), b"file 999\n");
    eprintln!(
        "CHECKPOINT_CAPTURE_1000_FILES cold={}ms warm={}ms",
        cold.as_millis(),
        warm.as_millis()
    );
    assert!(preview(&r.store, "session", "batch")
        .unwrap()
        .changes
        .is_empty());
}
#[cfg(windows)]
#[test]
fn sibling_reads_distinguish_parents_and_release_handles_between_captures() {
    let r = Repo::new();
    for parent in ["src/a", "src/ab", "src/设计"] {
        for i in 0..30 {
            r.write(&format!("{parent}/{i:02}.txt"), parent.as_bytes());
        }
    }
    r.write("z.txt", b"root");
    let before = r.capture("siblings", "before");
    assert_eq!(before.state, "captured", "{:?}", before.reason);
    assert_eq!(before.file_count, 91);
    for parent in ["src/a", "src/ab", "src/设计"] {
        assert_eq!(
            r.blob(&before, &format!("{parent}/29.txt")),
            parent.as_bytes()
        );
    }
    assert_eq!(r.blob(&before, "z.txt"), b"root");
    fs::rename(r.project.join("src/a"), r.project.join("src/old")).unwrap();
    r.write("src/a/29.txt", b"replacement");
    let after = r.capture("siblings", "after");
    assert_eq!(after.state, "captured", "{:?}", after.reason);
    assert_eq!(r.blob(&after, "src/a/29.txt"), b"replacement");
    assert_eq!(r.blob(&after, "src/old/29.txt"), b"src/a");
}

#[test]
fn large_capture_cannot_replace_an_existing_checkpoint_ref() {
    let r = Repo::new();
    r.baseline();
    for i in 0..64 {
        r.write(&format!("group-{}/file-{i}", i / 8), b"untracked");
    }
    let reference = "refs/lumo/checkpoints/fixture/existing";
    r.git(&["update-ref", reference, "HEAD"]);
    let refs = r.git(&["for-each-ref"]);
    let head = r.git(&["rev-parse", "HEAD"]);
    let index = fs::read(r.project.join(".git/index")).unwrap();
    let result = {
        let _guard = capture_guard().unwrap();
        snapshot(r.project.to_str().unwrap(), "existing", "fixture")
    };
    let error = result
        .err()
        .expect("an existing checkpoint ref must not be overwritten");
    assert!(error.contains("Git 无法完成检查点操作"), "{error}");
    assert_eq!(refs, r.git(&["for-each-ref"]));
    assert_eq!(head, r.git(&["rev-parse", "HEAD"]));
    assert_eq!(index, fs::read(r.project.join(".git/index")).unwrap());
}

#[test]
fn blob_import_length_frames_command_shaped_binary_without_changing_refs_or_index() {
    let r = Repo::new();
    r.baseline();
    let refs = r.git(&["for-each-ref", "refs/heads", "refs/tags"]);
    let head = r.git(&["rev-parse", "HEAD"]);
    let index = fs::read(r.project.join(".git/index")).unwrap();
    let mut bytes = b"\0\xff\ncommit refs/heads/injected\nmark :999\ndata 0\n\nreset refs/heads/main\nfrom :999\n\ndone\n".to_vec();
    bytes.extend((0..=255).cycle().take(8192));
    r.write("command-shaped.bin", &bytes);
    let captured = r.capture("framed-import", "before");
    assert_eq!(captured.state, "captured", "{:?}", captured.reason);
    assert_eq!(r.blob(&captured, "command-shaped.bin"), bytes);
    // A capture may add its own private ref, but must never interpret file
    // bytes as import commands that alter a user's branch or index.
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
    assert_eq!(r.git(&["for-each-ref", "refs/heads", "refs/tags"]), refs);
}
#[test]
fn unchanged_content_reuses_git_objects_and_handles_binary_exactly() {
    let r = Repo::new();
    r.baseline();
    let bytes = (0..=255).cycle().take(65536).collect::<Vec<u8>>();
    r.write("binary", &bytes);
    let a = r.capture("dedup", "before");
    let b = r.capture("dedup", "after");
    assert_eq!(a.state, "captured", "{:?}", a.reason);
    assert_eq!(b.state, "captured", "{:?}", b.reason);
    assert_eq!(r.blob(&a, "binary"), bytes);
    assert!(preview(&r.store, "session", "dedup")
        .unwrap()
        .changes
        .is_empty());
    let a = r.manifest(&a);
    let b = r.manifest(&b);
    assert_eq!(a.entries, b.entries);
}

#[test]
fn restart_marks_missing_end_snapshot_unavailable_without_recapturing_newer_files() {
    let r = Repo::new();
    r.baseline();
    let before = r.capture("interrupted", "before");
    r.store
        .transition("interrupted", "running", &serde_json::Value::Null)
        .unwrap();
    r.store
        .transition("interrupted", "interrupted", &serde_json::Value::Null)
        .unwrap();
    r.write("a.txt", b"newer edits after host crash\n");
    recover(&r.store).unwrap();
    recover(&r.store).unwrap();
    let records = list(&r.store, "session", Some("interrupted")).unwrap();
    assert_eq!(records.len(), 2);
    let after = records.iter().find(|v| v.phase == "after").unwrap();
    assert_eq!(after.state, "unavailable");
    assert!(after.commit.is_none());
    assert!(after.reason.as_ref().unwrap().contains("宿主退出"));
    assert_eq!(r.blob(&before, "a.txt"), b"base\n");
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"newer edits after host crash\n"
    );
}

#[test]
fn restore_preflight_preserves_unrelated_edits_and_reports_later_file_and_index_changes() {
    let r = Repo::new();
    r.baseline();
    r.write("unrelated.txt", b"original");
    r.write("a.txt", b"user staged\n");
    r.git(&["add", "a.txt"]);
    r.write("a.txt", b"user unstaged\r\n");
    r.capture("restore", "before");
    r.write("a.txt", b"agent output\n");
    r.write("created.bin", &[0, 1, 2, 255]);
    fs::remove_file(r.project.join("delete.txt")).unwrap();
    r.capture("restore", "after");
    let index = fs::read(r.project.join(".git/index")).unwrap();
    let head = r.git(&["rev-parse", "HEAD"]);
    let refs = r.git(&[
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/lumo/checkpoints/",
    ]);
    r.write("unrelated.txt", b"new user text outside changed paths");
    let plan = super::preflight::inspect(&r.store, "session", "restore").unwrap();
    assert!(plan.report.file_ready, "{:?}", plan.report.conflicts);
    assert_eq!(plan.operations.len(), 3);
    assert_eq!(
        plan.before
            .entries
            .iter()
            .find(|e| e.path == "a.txt")
            .unwrap()
            .oid,
        super::git::oid("sha1", b"user unstaged\r\n")
    );
    r.write("a.txt", b"new edits after agent");
    let report = super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report;
    assert!(!report.file_ready);
    assert!(report
        .conflicts
        .iter()
        .any(|c| c.path.as_deref() == Some("a.txt") && c.kind == "fileChanged"));
    r.write("a.txt", b"agent output\n");
    r.git(&["add", "a.txt"]);
    let report = super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report;
    assert!(report.conflicts.iter().any(|c| c.kind == "indexChanged"));
    fs::write(r.project.join(".git/index"), &index).unwrap();
    assert!(
        super::preflight::inspect(&r.store, "session", "restore")
            .unwrap()
            .report
            .file_ready
    );
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(
        r.git(&[
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/lumo/checkpoints/"
        ]),
        refs,
        "preflight created or changed hidden snapshots"
    );
    assert_eq!(
        fs::read(r.project.join("unrelated.txt")).unwrap(),
        b"new user text outside changed paths"
    );
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
    assert!(super::preflight::inspect(&r.store, "foreign", "restore").is_err());
}

#[test]
fn restore_preflight_detects_ignored_collisions_inside_directory_to_file_transition() {
    let r = Repo::new();
    r.baseline();
    r.write("node", b"original file");
    r.write(".gitignore", b"node/hidden\n");
    r.capture("transition", "before");
    fs::remove_file(r.project.join("node")).unwrap();
    r.write("node/deep/child", b"agent child");
    r.capture("transition", "after");
    let report = super::preflight::inspect(&r.store, "session", "transition")
        .unwrap()
        .report;
    assert!(report.file_ready, "{:?}", report.conflicts);
    r.write(
        "node/hidden/private.txt",
        b"ignored bytes must not be removed",
    );
    let report = super::preflight::inspect(&r.store, "session", "transition")
        .unwrap()
        .report;
    assert!(!report.file_ready);
    assert!(report
        .conflicts
        .iter()
        .any(|c| c.kind == "directoryCollision"
            && c.path.as_deref() == Some("node/hidden/private.txt")));
    assert_eq!(
        fs::read(r.project.join("node/hidden/private.txt")).unwrap(),
        b"ignored bytes must not be removed"
    );
}

#[test]
fn restore_preflight_accepts_file_to_directory_transition_without_following_replaced_ancestors() {
    let r = Repo::new();
    r.baseline();
    r.write("node/child", b"original nested file");
    let before = r.capture("transition", "before");
    assert_eq!(before.state, "captured", "{:?}", before.reason);
    fs::remove_dir_all(r.project.join("node")).unwrap();
    r.write("node", b"agent file");
    let after = r.capture("transition", "after");
    assert_eq!(after.state, "captured", "{:?}", after.reason);
    let report = super::preflight::inspect(&r.store, "session", "transition")
        .unwrap()
        .report;
    assert!(report.file_ready, "{:?}", report.conflicts);
    assert_eq!(report.changed_files, 2);
}

#[test]
fn restore_preflight_blocks_new_git_heads_index_locks_and_unavailable_snapshot_objects() {
    let r = Repo::new();
    r.baseline();
    r.capture("restore", "before");
    r.write("a.txt", b"agent");
    let after = r.capture("restore", "after");
    fs::write(r.project.join(".git/index.lock"), b"busy").unwrap();
    assert!(super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report
        .conflicts
        .iter()
        .any(|c| c.kind == "indexBusy"));
    fs::remove_file(r.project.join(".git/index.lock")).unwrap();
    r.git(&["commit", "--allow-empty", "-m", "later commit"]);
    assert!(super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report
        .conflicts
        .iter()
        .any(|c| c.kind == "headChanged"));
    r.git(&["update-ref", "-d", after.reference.as_deref().unwrap()]);
    assert!(super::preflight::inspect(&r.store, "session", "restore").is_err());
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent");
}

#[test]
fn restore_preflight_rejects_task_commit_changes_and_tampered_saved_manifests() {
    let r = Repo::new();
    r.baseline();
    r.capture("restore", "before");
    r.write("a.txt", b"agent");
    r.git(&["add", "a.txt"]);
    r.git(&["commit", "-m", "agent commit"]);
    let after = r.capture("restore", "after");
    let report = super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report;
    assert!(report.conflicts.iter().any(|c| c.kind == "taskChangedHead"));
    let mut m = r.manifest(&after);
    m.entries[0].oid = "0".repeat(40);
    r.store
        .connection()
        .unwrap()
        .execute(
            "UPDATE task_checkpoints SET manifest=?1 WHERE id=?2",
            params![serde_json::to_string(&m).unwrap(), after.id],
        )
        .unwrap();
    assert!(super::preflight::inspect(&r.store, "session", "restore")
        .unwrap_err()
        .contains("清单"));
}

#[cfg(unix)]
#[test]
fn restore_preflight_checks_symlink_target_bytes_executable_modes_and_special_files() {
    use std::os::unix::{
        ffi::OsStrExt,
        fs::{symlink, PermissionsExt},
    };
    let r = Repo::new();
    r.baseline();
    symlink("before", r.project.join("link")).unwrap();
    r.capture("restore", "before");
    fs::remove_file(r.project.join("link")).unwrap();
    symlink("after", r.project.join("link")).unwrap();
    r.write("a.txt", b"agent");
    r.capture("restore", "after");
    assert!(
        super::preflight::inspect(&r.store, "session", "restore")
            .unwrap()
            .report
            .file_ready
    );
    fs::set_permissions(r.project.join("a.txt"), fs::Permissions::from_mode(0o755)).unwrap();
    assert!(super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report
        .conflicts
        .iter()
        .any(|c| c.path.as_deref() == Some("a.txt")));
    fs::set_permissions(r.project.join("a.txt"), fs::Permissions::from_mode(0o644)).unwrap();
    fs::remove_file(r.project.join("link")).unwrap();
    symlink("later user target", r.project.join("link")).unwrap();
    assert!(super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report
        .conflicts
        .iter()
        .any(|c| c.path.as_deref() == Some("link")));
    fs::remove_file(r.project.join("a.txt")).unwrap();
    let path = std::ffi::CString::new(r.project.join("a.txt").as_os_str().as_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
    assert!(super::preflight::inspect(&r.store, "session", "restore").is_err());
}

#[cfg(unix)]
#[test]
fn restore_preflight_does_not_traverse_new_parent_symlinks() {
    use std::os::unix::fs::symlink;
    let r = Repo::new();
    r.baseline();
    r.write("node/child", b"before");
    r.capture("restore", "before");
    r.write("node/child", b"after");
    r.capture("restore", "after");
    fs::remove_dir_all(r.project.join("node")).unwrap();
    let external = r.dir.join("external");
    fs::create_dir(&external).unwrap();
    fs::write(external.join("child"), b"external private bytes").unwrap();
    symlink(&external, r.project.join("node")).unwrap();
    let report = super::preflight::inspect(&r.store, "session", "restore")
        .unwrap()
        .report;
    assert!(!report.file_ready);
    assert!(report
        .conflicts
        .iter()
        .any(|c| c.path.as_deref() == Some("node/child")));
    assert_eq!(
        fs::read(external.join("child")).unwrap(),
        b"external private bytes"
    );
}
