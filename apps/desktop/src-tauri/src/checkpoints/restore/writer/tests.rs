use super::super::tests::{fixture, fork, reserve_fixture};
use super::*;
fn prepared() -> (crate::checkpoints::tests::Repo, String) {
    let (r, fingerprint) = fixture();
    begin(
        &r.store,
        "write-command",
        "session",
        "restore",
        &fingerprint,
    )
    .unwrap();
    provider_ready(&r.store, "write-command", fork()).unwrap();
    reserve_fixture(&r.store, "write-command");
    capture_rescue(&r.store, "write-command").unwrap();
    (r, "write-command".into())
}

#[test]
fn legacy_goal_proof_blocks_writes_but_keeps_old_file_transactions_compensatable() {
    use super::super::tests::remove_goal_proof;
    for applied in [false, true] {
        let (r, id) = prepared();
        let original = fs::read(r.project.join("a.txt")).unwrap();
        let index = fs::read(r.project.join(".git/index")).unwrap();
        if applied {
            apply(&r.store, &id).unwrap();
        }
        remove_goal_proof(&r.store, &id);
        let reopened = HostStore::open(r.store.identity().parent().unwrap()).unwrap();
        assert!(
            !read(&reopened.connection().unwrap(), &id)
                .unwrap()
                .unwrap()
                .fork
                .unwrap()
                .goal_detached
        );
        assert!(apply(&reopened, &id).unwrap_err().contains("继承目标"));
        if applied {
            assert!(publication_guard(&reopened, &id)
                .err()
                .unwrap()
                .contains("继承目标"));
            compensate(&reopened, &id).unwrap();
        } else {
            assert_eq!(
                read(&reopened.connection().unwrap(), &id)
                    .unwrap()
                    .unwrap()
                    .phase,
                Phase::RescueReady
            );
            abandon(&reopened, &id).unwrap();
        }
        assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), original);
        assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
        assert_unblocked(&reopened, r.project.to_str().unwrap()).unwrap();
    }
}

#[test]
fn file_transaction_requires_reserved_conversation_before_any_file_move() {
    let (r, fingerprint) = fixture();
    begin(&r.store, "unreserved", "session", "restore", &fingerprint).unwrap();
    provider_ready(&r.store, "unreserved", fork()).unwrap();
    capture_rescue(&r.store, "unreserved").unwrap();
    let before = fs::read(r.project.join("a.txt")).unwrap();
    let index = fs::read(r.project.join(".git/index")).unwrap();
    assert!(apply(&r.store, "unreserved")
        .unwrap_err()
        .contains("会话尚未准备"));
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), before);
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
    assert_eq!(
        read(&r.store.connection().unwrap(), "unreserved")
            .unwrap()
            .unwrap()
            .phase,
        Phase::RescueReady
    );
    let moved: i64 = r
        .store
        .connection()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM task_checkpoint_restore_moves",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(moved, 0);
}

#[test]
fn file_transaction_rechecks_account_identity_after_preparation_before_any_file_move() {
    let (r, id) = prepared();
    let (request, _) = context::load(&r.store, "restore", "session").unwrap();
    let (_, directory) = crate::agent_storage::prepare_agent(
        Path::new(request.state_root.as_ref().unwrap()),
        &request.agent,
    )
    .unwrap()
    .unwrap();
    fs::write(
        directory.join("auth.json"),
        br#"{"tokens":{"account_id":"different-account"}}"#,
    )
    .unwrap();
    let before = fs::read(r.project.join("a.txt")).unwrap();
    let index = fs::read(r.project.join(".git/index")).unwrap();
    assert!(apply(&r.store, &id).unwrap_err().contains("已改变"));
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), before);
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
    assert_eq!(
        read(&r.store.connection().unwrap(), &id)
            .unwrap()
            .unwrap()
            .phase,
        Phase::RescueReady
    );
    let moved: i64 = r
        .store
        .connection()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM task_checkpoint_restore_moves WHERE restore_id=?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(moved, 0);
}
#[test]
fn file_transaction_restores_worktree_and_exact_staged_index_and_compensates_without_changing_head()
{
    let (r, id) = prepared();
    let after_index = fs::read(r.project.join(".git/index")).unwrap();
    let before = manifest(
        &r.store,
        &get_phase(&r.store, "restore", "session", "before")
            .unwrap()
            .unwrap()
            .id,
        "session",
    )
    .unwrap();
    let head = r.git(&["rev-parse", "HEAD"]);
    r.write("later-unrelated.txt", b"leave these user bytes\r\n");
    let result = apply(&r.store, &id).unwrap();
    assert_eq!(result.phase, Phase::FilesApplied);
    assert_eq!(
        apply(&r.store, &id).unwrap().files.unwrap().stage,
        result.files.unwrap().stage
    );
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"user unstaged\r\n"
    );
    assert!(r.project.join("delete.txt").is_file());
    assert!(!r.project.join("created.bin").exists());
    assert_eq!(
        fs::read(r.project.join(".git/index")).unwrap(),
        STANDARD.decode(before.index.unwrap()).unwrap()
    );
    assert!(!r.project.join(".git/index.lock").exists());
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
    assert!(assert_unblocked(&r.store, r.project.to_str().unwrap()).is_err());
    assert!(activity::terminal(r.project.to_str().unwrap(), "after-files-applied").is_err());
    let result = compensate(&r.store, &id).unwrap();
    assert_eq!(result.phase, Phase::Failed);
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
    assert!(!r.project.join("delete.txt").exists());
    assert_eq!(
        fs::read(r.project.join("created.bin")).unwrap(),
        [0, 1, 2, 255]
    );
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), after_index);
    assert_eq!(
        fs::read(r.project.join("later-unrelated.txt")).unwrap(),
        b"leave these user bytes\r\n"
    );
    assert!(!r.project.join(".git/index.lock").exists());
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
    assert_unblocked(&r.store, r.project.to_str().unwrap()).unwrap();
}
#[test]
fn file_transaction_fault_after_displacement_compensates_earlier_moves() {
    let (r, id) = prepared();
    let after_index = fs::read(r.project.join(".git/index")).unwrap();
    let error = transaction::injected(&r.store, &id, |point, _| {
        if point == "displaced:a.txt" {
            Err("injected I/O failure".into())
        } else {
            Ok(())
        }
    })
    .unwrap_err();
    assert!(error.contains("已补偿"), "{error}");
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), after_index);
    assert!(!r.project.join(".git/index.lock").exists());
    assert_unblocked(&r.store, r.project.to_str().unwrap()).unwrap();
}
#[test]
fn file_transaction_preserves_concurrent_new_file_and_backup_instead_of_overwriting() {
    let (r, id) = prepared();
    let path = r.project.join("a.txt");
    let error = transaction::injected(&r.store, &id, |point, _| {
        if point == "before-install:a.txt" {
            fs::write(&path, b"new editor bytes").unwrap();
        }
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("保护工作区"), "{error}");
    assert_eq!(fs::read(path).unwrap(), b"new editor bytes");
    let intent = read(&r.store.connection().unwrap(), &id).unwrap().unwrap();
    assert_eq!(intent.phase, Phase::RecoveryRequired);
    let stage = r.project.join(".git").join(intent.files.unwrap().stage);
    assert_eq!(fs::read(stage.join("file-backup-0")).unwrap(), b"agent\n");
    assert!(assert_unblocked(&r.store, r.project.to_str().unwrap()).is_err());
}
#[test]
fn file_transaction_preserves_edit_after_install_and_keeps_explicit_rescue_required() {
    let (r, id) = prepared();
    let path = r.project.join("a.txt");
    let error = transaction::injected(&r.store, &id, |point, _| {
        if point == "installed:a.txt" {
            fs::write(&path, b"edited restored file").unwrap();
            return Err("injected failure after user edit".into());
        }
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("保护工作区"), "{error}");
    assert_eq!(fs::read(path).unwrap(), b"edited restored file");
    assert_eq!(
        read(&r.store.connection().unwrap(), &id)
            .unwrap()
            .unwrap()
            .phase,
        Phase::RecoveryRequired
    );
}
#[test]
fn file_transaction_crash_gap_after_rename_reconciles_planned_move_on_explicit_compensation() {
    let (r, id) = prepared();
    apply(&r.store, &id).unwrap();
    // Model process exit between the last rename and its durable acknowledgement.
    let db = r.store.connection().unwrap();
    let (seq,raw):(u32,String)=db.query_row("SELECT sequence,document FROM task_checkpoint_restore_moves WHERE restore_id=?1 ORDER BY sequence DESC LIMIT 1",[&id],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
    let mut m: Move = serde_json::from_str(&raw).unwrap();
    m.state = MoveState::Planned;
    db.execute("UPDATE task_checkpoint_restore_moves SET state='planned',document=?3 WHERE restore_id=?1 AND sequence=?2",params![id,seq,serde_json::to_string(&m).unwrap()]).unwrap();
    let reopened = HostStore::open(r.store.identity().parent().unwrap()).unwrap();
    recover(&reopened).unwrap();
    assert_eq!(
        read(&reopened.connection().unwrap(), &id)
            .unwrap()
            .unwrap()
            .phase,
        Phase::RecoveryRequired
    );
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"user unstaged\r\n"
    );
    compensate(&reopened, &id).unwrap();
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
    assert!(!r.project.join(".git/index.lock").exists());
}

fn custom(
    prepare: impl FnOnce(&crate::checkpoints::tests::Repo),
    change: impl FnOnce(&crate::checkpoints::tests::Repo),
) -> (crate::checkpoints::tests::Repo, String) {
    use crate::types::{AgentEvent, RunRequest};
    let r = crate::checkpoints::tests::Repo::new();
    r.baseline();
    prepare(&r);
    r.store
        .claim("restore", "session", "agent.run", &json!({}))
        .unwrap();
    let activity = activity::run(&r.store, r.project.to_str().unwrap(), "restore", "session")
        .unwrap()
        .unwrap();
    r.capture("restore", "before");
    let mut request:RunRequest=serde_json::from_value(json!({"runId":"restore","sessionId":"session","cwd":r.project,"prompt":"test","agent":{"id":"codex","name":"Codex","command":"codex","args":[],"protocol":"codex"}})).unwrap();
    request.state_root = Some(r.dir.join("private").to_string_lossy().into());
    context::fixture_identity(&mut request);
    let data: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../packages/protocol/fixtures/logical-turn-v1.json"
    )))
    .unwrap();
    request.logical_turn = Some(serde_json::from_value(data["reference"].clone()).unwrap());
    context::record(&r.store, &request).unwrap();
    change(&r);
    r.capture("restore", "after");
    r.store.record_agent_events(&[AgentEvent{run_id:"restore".into(),session_id:"session".into(),kind:"done".into(),data:json!({"status":"completed","nativeBoundary":{"protocol":"codex","threadId":"native-source","turnId":"native-turn"}})}]).unwrap();
    activity.complete().unwrap();
    let p = preflight::inspect(&r.store, "session", "restore").unwrap();
    assert!(p.report.file_ready, "{:?}", p.report);
    begin(
        &r.store,
        "write-command",
        "session",
        "restore",
        &p.report.fingerprint,
    )
    .unwrap();
    provider_ready(&r.store, "write-command", fork()).unwrap();
    reserve_fixture(&r.store, "write-command");
    capture_rescue(&r.store, "write-command").unwrap();
    (r, "write-command".into())
}
#[test]
fn file_transaction_restores_changed_index_exactly_and_compensates_index_failure() {
    let (r, id) = custom(
        |r| {
            r.write("a.txt", b"staged user\n");
            r.git(&["add", "a.txt"]);
            r.write("a.txt", b"unstaged user\r\n");
        },
        |r| {
            r.write("a.txt", b"staged agent\n");
            r.git(&["add", "a.txt"]);
            r.write("a.txt", b"unstaged agent\n");
        },
    );
    let old = manifest(
        &r.store,
        &get_phase(&r.store, "restore", "session", "before")
            .unwrap()
            .unwrap()
            .id,
        "session",
    )
    .unwrap();
    let new_index = fs::read(r.project.join(".git/index")).unwrap();
    apply(&r.store, &id).unwrap();
    assert_eq!(
        fs::read(r.project.join(".git/index")).unwrap(),
        STANDARD.decode(old.index.unwrap()).unwrap()
    );
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"unstaged user\r\n"
    );
    compensate(&r.store, &id).unwrap();
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), new_index);
    // A second independent command can compensate an actual post-index failure.
    let p = preflight::inspect(&r.store, "session", "restore").unwrap();
    begin(
        &r.store,
        "index-failure",
        "session",
        "restore",
        &p.report.fingerprint,
    )
    .unwrap();
    provider_ready(&r.store, "index-failure", fork()).unwrap();
    reserve_fixture(&r.store, "index-failure");
    capture_rescue(&r.store, "index-failure").unwrap();
    let e = transaction::injected(&r.store, "index-failure", |point, _| {
        if point == "index-applied" {
            Err("index fault".into())
        } else {
            Ok(())
        }
    })
    .unwrap_err();
    assert!(e.contains("已补偿"), "{e}");
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), new_index);
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"unstaged agent\n"
    );
}
#[test]
fn file_transaction_preserves_absent_index_and_recreates_exact_index_on_compensation() {
    let (r, id) = custom(
        |r| fs::remove_file(r.project.join(".git/index")).unwrap(),
        |r| {
            r.write("a.txt", b"agent with index");
            r.git(&["add", "."]);
        },
    );
    let index = fs::read(r.project.join(".git/index")).unwrap();
    apply(&r.store, &id).unwrap();
    assert!(!r.project.join(".git/index").exists());
    compensate(&r.store, &id).unwrap();
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
}
#[cfg(unix)]
#[test]
fn file_transaction_handles_file_directory_transitions_binary_links_and_executable_modes() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let (r, id) = custom(
        |r| {
            r.write("file-to-directory", b"original file");
            r.write("directory-to-file/nested/data.bin", &[0, 13, 10, 255]);
            r.write("script.sh", b"#!/bin/sh\r\n");
            fs::set_permissions(
                r.project.join("script.sh"),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            symlink("a.txt", r.project.join("link")).unwrap();
            r.git(&["add", "."]);
        },
        |r| {
            fs::remove_file(r.project.join("file-to-directory")).unwrap();
            r.write("file-to-directory/nested.txt", b"new child");
            fs::remove_dir_all(r.project.join("directory-to-file")).unwrap();
            r.write("directory-to-file", b"replacement file");
            fs::set_permissions(
                r.project.join("script.sh"),
                fs::Permissions::from_mode(0o644),
            )
            .unwrap();
            r.write("script.sh", b"changed script\n");
            fs::remove_file(r.project.join("link")).unwrap();
            symlink("delete.txt", r.project.join("link")).unwrap();
            r.git(&["add", "."]);
        },
    );
    let head = r.git(&["rev-parse", "HEAD"]);
    let after_index = fs::read(r.project.join(".git/index")).unwrap();
    apply(&r.store, &id).unwrap();
    assert_eq!(
        fs::read(r.project.join("file-to-directory")).unwrap(),
        b"original file"
    );
    assert_eq!(
        fs::read(r.project.join("directory-to-file/nested/data.bin")).unwrap(),
        [0, 13, 10, 255]
    );
    assert_eq!(
        fs::read_link(r.project.join("link")).unwrap(),
        Path::new("a.txt")
    );
    assert_ne!(
        fs::metadata(r.project.join("script.sh"))
            .unwrap()
            .permissions()
            .mode()
            & 0o111,
        0
    );
    compensate(&r.store, &id).unwrap();
    assert_eq!(
        fs::read(r.project.join("file-to-directory/nested.txt")).unwrap(),
        b"new child"
    );
    assert_eq!(
        fs::read(r.project.join("directory-to-file")).unwrap(),
        b"replacement file"
    );
    assert_eq!(
        fs::read_link(r.project.join("link")).unwrap(),
        Path::new("delete.txt")
    );
    assert_eq!(
        fs::metadata(r.project.join("script.sh"))
            .unwrap()
            .permissions()
            .mode()
            & 0o111,
        0
    );
    assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), after_index);
    assert_eq!(r.git(&["rev-parse", "HEAD"]), head);
}
#[test]
fn file_transaction_restores_large_binary_blob_beyond_git_listing_limit() {
    let bytes = vec![173; 9 * 1024 * 1024];
    let (r, id) = custom(
        |r| r.write("large.bin", &bytes),
        |r| r.write("large.bin", b"small after"),
    );
    apply(&r.store, &id).unwrap();
    assert_eq!(fs::read(r.project.join("large.bin")).unwrap(), bytes);
    compensate(&r.store, &id).unwrap();
    assert_eq!(
        fs::read(r.project.join("large.bin")).unwrap(),
        b"small after"
    );
}
#[cfg(unix)]
#[test]
fn file_transaction_honors_index_lock_and_refuses_symlink_parent_substitution() {
    let (r, id) = prepared();
    fs::write(r.project.join(".git/index.lock"), b"other Git operation").unwrap();
    assert!(apply(&r.store, &id).is_err());
    assert_eq!(
        fs::read(r.project.join(".git/index.lock")).unwrap(),
        b"other Git operation"
    );
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
    fs::remove_file(r.project.join(".git/index.lock")).unwrap();
    let outside = r.dir.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("a.txt"), b"outside secret").unwrap();
    let p = r.project.join("a.txt");
    let error = transaction::injected(&r.store, &id, |point, _| {
        if point == "displaced:a.txt" {
            std::os::unix::fs::symlink(outside.join("a.txt"), &p).unwrap();
        }
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("保护工作区"), "{error}");
    assert_eq!(fs::read(outside.join("a.txt")).unwrap(), b"outside secret");
    assert!(fs::symlink_metadata(p).unwrap().file_type().is_symlink());
}
#[test]
#[ignore = "spawned by actual_process_exit_test with private fixture"]
fn file_transaction_child_process() {
    let path = std::env::var("LUMO_RESTORE_CHILD_STORE").unwrap();
    let point = std::env::var("LUMO_RESTORE_CHILD_POINT").unwrap();
    let store = HostStore::open(Path::new(&path)).unwrap();
    let _ = transaction::injected(&store, "write-command", |at, _| {
        if at == point {
            std::process::exit(79);
        }
        Ok(())
    });
    panic!("child did not reach exit point");
}
#[test]
fn file_transaction_actual_process_exit_requires_explicit_recovery_and_compensates() {
    for point in [
        "barrier-claimed",
        "displaced:a.txt",
        "installed:a.txt",
        "index-applied",
        "files-applied",
    ] {
        let (r, id) = if point == "index-applied" {
            custom(
                |r| {
                    r.write("a.txt", b"user before");
                    r.git(&["add", "a.txt"]);
                },
                |r| {
                    r.write("a.txt", b"agent\n");
                    r.git(&["add", "a.txt"]);
                },
            )
        } else {
            prepared()
        };
        let index = fs::read(r.project.join(".git/index")).unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "checkpoints::restore::writer::tests::file_transaction_child_process",
                "--ignored",
                "--nocapture",
            ])
            .env(
                "LUMO_RESTORE_CHILD_STORE",
                r.store.identity().parent().unwrap(),
            )
            .env("LUMO_RESTORE_CHILD_POINT", point)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(79), "{point}");
        let reopened = HostStore::open(r.store.identity().parent().unwrap()).unwrap();
        recover(&reopened).unwrap();
        assert_eq!(
            read(&reopened.connection().unwrap(), &id)
                .unwrap()
                .unwrap()
                .phase,
            Phase::RecoveryRequired
        );
        assert!(assert_unblocked(&reopened, r.project.to_str().unwrap()).is_err());
        // A separate host has no copy of this intent. It must still reject both
        // Agent and PTY admission after the child has lost all OS file locks.
        let other = HostStore::open(&r.dir.join("other-host")).unwrap();
        crate::checkpoints::schema(&other).unwrap();
        other
            .claim(
                "new-run",
                "other-session",
                "agent.run",
                &serde_json::json!({}),
            )
            .unwrap();
        assert!(
            activity::run(
                &other,
                r.project.to_str().unwrap(),
                "new-run",
                "other-session"
            )
            .is_err(),
            "{point}"
        );
        assert!(
            activity::terminal(r.project.to_str().unwrap(), "other-session").is_err(),
            "{point}"
        );
        compensate(&reopened, &id).unwrap();
        assert_eq!(
            fs::read(r.project.join("a.txt")).unwrap(),
            b"agent\n",
            "{point}"
        );
        assert_eq!(fs::read(r.project.join(".git/index")).unwrap(), index);
        assert!(!r.project.join(".git/index.lock").exists());
        activity::terminal(r.project.to_str().unwrap(), "other-session")
            .unwrap()
            .unwrap()
            .complete()
            .unwrap();
    }
}

#[cfg(unix)]
#[test]
fn file_transaction_parent_symlink_swap_never_writes_external_directory() {
    let (r, id) = custom(
        |r| r.write("sub/task.txt", b"before"),
        |r| r.write("sub/task.txt", b"after"),
    );
    let outside = r.dir.join("external");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("task.txt"), b"external protected").unwrap();
    let error = transaction::injected(&r.store, &id, |point, _| {
        if point == "displaced:sub/task.txt" {
            fs::rename(r.project.join("sub"), r.project.join("sub-preserved")).unwrap();
            std::os::unix::fs::symlink(&outside, r.project.join("sub")).unwrap();
        }
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("保护工作区"), "{error}");
    assert_eq!(
        fs::read(outside.join("task.txt")).unwrap(),
        b"external protected"
    );
    assert!(fs::symlink_metadata(r.project.join("sub"))
        .unwrap()
        .file_type()
        .is_symlink());
}
#[test]
fn file_transaction_new_ignored_directory_content_is_preserved_during_compensation() {
    let (r, id) = custom(
        |r| {
            r.write("tree", b"before file");
            r.write(".gitignore", b"*.tmp\n");
        },
        |r| {
            fs::remove_file(r.project.join("tree")).unwrap();
            r.write("tree/after.txt", b"after child");
        },
    );
    let error = transaction::injected(&r.store, &id, |point, _| {
        if point == "displaced:tree/after.txt" {
            r.write("tree/user.tmp", b"new ignored user file");
        }
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("已补偿"), "{error}");
    assert_eq!(
        fs::read(r.project.join("tree/user.tmp")).unwrap(),
        b"new ignored user file"
    );
    assert_eq!(
        fs::read(r.project.join("tree/after.txt")).unwrap(),
        b"after child"
    );
    assert!(!r.project.join(".git/index.lock").exists());
}
#[cfg(unix)]
#[test]
fn file_transaction_cross_instance_lock_and_stage_identity_are_enforced() {
    use std::os::unix::fs::PermissionsExt;
    let (r, id) = prepared();
    let git = r.project.join(".git");
    let first =
        filesystem::Locked::acquire(r.project.to_str().unwrap(), git.to_str().unwrap()).unwrap();
    assert!(
        filesystem::Locked::acquire(r.project.to_str().unwrap(), git.to_str().unwrap()).is_err()
    );
    drop(first);
    let applied = apply(&r.store, &id).unwrap();
    let stage = git.join(applied.files.unwrap().stage);
    let saved = git.join("preserved-private-stage");
    fs::rename(&stage, &saved).unwrap();
    fs::create_dir(&stage).unwrap();
    fs::set_permissions(&stage, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(compensate(&r.store, &id)
        .unwrap_err()
        .contains("备份目录已被替换"));
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"user unstaged\r\n"
    );
    assert_eq!(fs::read(saved.join("file-backup-0")).unwrap(), b"agent\n");
    assert!(assert_unblocked(&r.store, r.project.to_str().unwrap()).is_err());
}
#[test]
fn file_transaction_corrupt_journal_cannot_target_head_or_escape_worktree() {
    let (r, id) = prepared();
    apply(&r.store, &id).unwrap();
    let head = fs::read(r.project.join(".git/HEAD")).unwrap();
    let db = r.store.connection().unwrap();
    let (seq,raw):(u32,String)=db.query_row("SELECT sequence,document FROM task_checkpoint_restore_moves WHERE restore_id=?1 ORDER BY sequence DESC LIMIT 1",[&id],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
    let mut m: Move = serde_json::from_str(&raw).unwrap();
    m.from = Address::git("HEAD");
    db.execute(
        "UPDATE task_checkpoint_restore_moves SET document=?3 WHERE restore_id=?1 AND sequence=?2",
        params![id, seq, serde_json::to_string(&m).unwrap()],
    )
    .unwrap();
    assert!(compensate(&r.store, &id).unwrap_err().contains("Git 路径"));
    assert_eq!(fs::read(r.project.join(".git/HEAD")).unwrap(), head);
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"user unstaged\r\n"
    );
}
