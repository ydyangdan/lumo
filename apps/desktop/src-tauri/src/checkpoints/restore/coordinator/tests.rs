use super::*;
use crate::checkpoints::restore::tests::{fixture, fork, source_fixture};

fn setup() -> (crate::checkpoints::tests::Repo, String, std::path::PathBuf) {
    let (r, fp) = fixture();
    r.store.execution_schema().unwrap();
    crate::host_queue::schema(&r.store).unwrap();
    crate::host_team::schema(&r.store).unwrap();
    let (source, workspace) = source_fixture(&r.store);
    let snapshot = json!({"version":1,"sessions":[source],"workspaces":[workspace],"agents":[],"profiles":[],"resources":[],"plugins":[],"roles":[],
        "activeSession":"session","hostEventCursor":r.store.head().unwrap(),"hostSessionRevision":0});
    let file = r.dir.join("workspace.json");
    host_snapshot::save(&file, &r.store, &mut snapshot.clone()).unwrap();
    (r, fp, file)
}
fn prepared(r: &crate::checkpoints::tests::Repo, fp: &str, file: &Path) {
    let snapshot = host_snapshot::load(file, &r.store).unwrap();
    eligible(
        &r.store,
        &snapshot,
        "session",
        "restore",
        r.project.to_str().unwrap(),
    )
    .unwrap();
    begin(&r.store, "public", "session", "restore", fp).unwrap();
    provider_ready(&r.store, "public", fork()).unwrap();
    reserve_saved(&r.store, file, "public").unwrap();
    capture_rescue(&r.store, "public").unwrap();
    writer::apply(&r.store, "public").unwrap();
}

#[test]
fn persisted_source_files_native_publication_and_release_form_one_public_lifecycle() {
    let (r, fp, file) = setup();
    prepared(&r, &fp, &file);
    let status = view(&owned(&r.store, "public", "session", "restore").unwrap());
    assert!(status.can_publish && status.can_compensate && status.rescue_saved);
    assert!(!status.completed);
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"user unstaged\r\n"
    );
    assert!(activity::terminal(r.project.to_str().unwrap(), "another").is_err());
    let published = publish_saved(&r.store, &file, "public").unwrap();
    assert!(published.event.is_some());
    let state = view(&owned(&r.store, "public", "session", "restore").unwrap());
    assert!(state.completed && !state.can_compensate && !state.can_publish);
    let saved = host_snapshot::load(&file, &r.store).unwrap();
    assert_eq!(saved["activeSession"], "session");
    assert_eq!(saved["sessions"].as_array().unwrap().len(), 2);
    assert_eq!(saved["sessions"][1]["id"], state.branch_session_id.unwrap());
    activity::terminal(r.project.to_str().unwrap(), "another")
        .unwrap()
        .unwrap()
        .complete()
        .unwrap();
    r.write("a.txt", b"later edit\n");
    let head = r.store.head().unwrap();
    let retry = publish_saved(&r.store, &file, "public").unwrap();
    assert!(retry.event.is_none());
    assert_eq!(retry.publication, published.publication);
    assert_eq!(r.store.head().unwrap(), head);
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"later edit\n");
}

#[test]
fn stale_projection_blocks_publication_and_retry_never_reapplies_files() {
    let (r, fp, file) = setup();
    prepared(&r, &fp, &file);
    r.store
        .claim("other-event", "unrelated", "noop", &Value::Null)
        .unwrap();
    let error = publish_saved(&r.store, &file, "public").unwrap_err();
    assert!(error.contains("未同步"), "{error}");
    assert_eq!(
        owned(&r.store, "public", "session", "restore")
            .unwrap()
            .phase,
        Phase::FilesApplied
    );
    assert!(activity::terminal(r.project.to_str().unwrap(), "another").is_err());
    let mut snapshot = host_snapshot::load(&file, &r.store).unwrap();
    snapshot["hostEventCursor"] = json!(r.store.head().unwrap());
    host_snapshot::save(&file, &r.store, &mut snapshot.clone()).unwrap();
    assert!(publish_saved(&r.store, &file, "public")
        .unwrap()
        .event
        .is_some());
}

#[test]
fn edited_history_during_native_preparation_is_rejected_before_any_file_change() {
    let (r, fp, file) = setup();
    begin(&r.store, "public", "session", "restore", &fp).unwrap();
    provider_ready(&r.store, "public", fork()).unwrap();
    let mut snapshot = host_snapshot::load(&file, &r.store).unwrap();
    snapshot["sessions"][0]["messages"][0]["blocks"][0]["text"] = json!("edited prefix");
    host_snapshot::save(&file, &r.store, &mut snapshot.clone()).unwrap();
    let error = reserve_saved(&r.store, &file, "public").unwrap_err();
    assert!(error.contains("已经改变"), "{error}");
    saved_error(&r.store, "public", &error);
    let status = owned(&r.store, "public", "session", "restore").unwrap();
    assert_eq!(status.phase, Phase::Abandoned);
    assert!(status.files.is_none() && status.rescue.is_none());
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
}

#[test]
fn interrupted_public_restore_requires_explicit_compensation_and_preserves_source() {
    let (r, fp, file) = setup();
    prepared(&r, &fp, &file);
    recover(&r.store).unwrap();
    let intent = owned(&r.store, "public", "session", "restore").unwrap();
    assert_eq!(intent.phase, Phase::RecoveryRequired);
    assert!(view(&intent).can_compensate && !view(&intent).can_publish);
    assert!(publish_saved(&r.store, &file, "public").is_err());
    writer::compensate(&r.store, "public").unwrap();
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
    assert_eq!(
        host_snapshot::load(&file, &r.store).unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    activity::terminal(r.project.to_str().unwrap(), "another")
        .unwrap()
        .unwrap()
        .complete()
        .unwrap();
    writer::compensate(&r.store, "public").unwrap();
    assert!(owned(&r.store, "public", "foreign", "restore").is_err());
    let public = serde_json::to_value(view(
        &owned(&r.store, "public", "session", "restore").unwrap(),
    ))
    .unwrap();
    for key in [
        "request",
        "root",
        "fork",
        "boundary",
        "files",
        "rescue",
        "nativeContext",
    ] {
        assert!(public.get(key).is_none());
    }
}

#[test]
fn queued_work_blocks_restore_even_before_any_native_process_starts() {
    let (r, _, file) = setup();
    let (request, _) = context::load(&r.store, "restore", "session").unwrap();
    let job = json!({"request":request,"assistant":{},"resumePrompt":""});
    let db = r.store.connection().unwrap();
    db.execute("INSERT INTO host_queue(message_id,session_id,revision,status,message,created_at,updated_at) VALUES('queued','another',1,'queued','{}',1,1)", []).unwrap();
    db.execute(
        "INSERT INTO host_queue_jobs(message_id,document) VALUES('queued',?1)",
        [job.to_string()],
    )
    .unwrap();
    let snapshot = host_snapshot::load(&file, &r.store).unwrap();
    assert!(eligible(
        &r.store,
        &snapshot,
        "session",
        "restore",
        r.project.to_str().unwrap()
    )
    .unwrap_err()
    .contains("待执行消息"));
    #[cfg(windows)]
    {
        let check = |path: &std::path::Path| {
            let mut pending = job.clone();
            pending["request"]["cwd"] = json!(path);
            db.execute(
                "UPDATE host_queue_jobs SET document=?1 WHERE message_id='queued'",
                [pending.to_string()],
            )
            .unwrap();
            let result = scheduled_work(&r.store, r.project.to_str().unwrap());
            let saved: String = db
                .query_row(
                    "SELECT j.document FROM host_queue_jobs j JOIN host_queue q USING(message_id)
                     WHERE q.message_id='queued' AND q.status='queued'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(saved, pending.to_string());
            result
        };
        let child = r.project.join("queued");
        r.write("queued/.git", b"not a gitfile");
        assert!(check(&child).unwrap_err().contains("待执行消息"));
        r.write("queued/.git", b"gitdir: missing");
        assert!(check(&child).is_err());
        let other = r.dir.join("other");
        std::fs::create_dir(&other).unwrap();
        std::fs::write(other.join(".git"), b"gitdir: missing").unwrap();
        check(&other).unwrap();
        let renamed = r.dir.join("renamed");
        std::fs::rename(&other, &renamed).unwrap();
        check(&other).unwrap();
        check(&other.join("missing/child")).unwrap();
        std::fs::remove_file(renamed.join(".git")).unwrap();
        std::fs::remove_dir(&renamed).unwrap();
        check(&renamed).unwrap();
        assert!(check(&r.project.join("missing/child"))
            .unwrap_err()
            .contains("待执行消息"));
        assert!(check(&other.join("../unknown")).is_err());
        r.git(&["init", "nested"]);
        let nested = r.project.join("nested");
        check(&nested).unwrap();
        let queued = nested.join("sub/queued");
        std::fs::create_dir_all(&queued).unwrap();
        check(&queued).unwrap();
        std::fs::rename(&queued, nested.join("sub/renamed")).unwrap();
        check(&queued).unwrap();
        check(&queued.join("missing")).unwrap();
        std::fs::rename(&nested, r.project.join("moved")).unwrap();
        assert!(check(&nested).unwrap_err().contains("待执行消息"));
        assert!(check(&queued).unwrap_err().contains("待执行消息"));
    }
    db.execute(
        "UPDATE host_queue SET status='cancelled' WHERE message_id='queued'",
        [],
    )
    .unwrap();
    eligible(
        &r.store,
        &snapshot,
        "session",
        "restore",
        r.project.to_str().unwrap(),
    )
    .unwrap();
}

#[test]
fn committed_restore_can_finish_after_source_deletion_without_republishing() {
    let (r, fp, file) = setup();
    prepared(&r, &fp, &file);
    let ledger: String = r
        .store
        .connection()
        .unwrap()
        .query_row(
            "SELECT ledger FROM task_checkpoint_activities WHERE run_id='restore'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let global = rusqlite::Connection::open(ledger).unwrap();
    global.execute_batch("CREATE TRIGGER reject_release BEFORE INSERT ON native_releases BEGIN SELECT RAISE(ABORT,'release unavailable'); END;").unwrap();
    assert!(publish_saved(&r.store, &file, "public")
        .unwrap_err()
        .contains("release unavailable"));
    let state = owned(&r.store, "public", "session", "restore").unwrap();
    assert_eq!(state.phase, Phase::Published);
    assert!(view(&state).can_publish && !view(&state).can_compensate && !state.completed);
    let head = r.store.head().unwrap();
    let mut snapshot = host_snapshot::load(&file, &r.store).unwrap();
    snapshot["sessions"]
        .as_array_mut()
        .unwrap()
        .retain(|s| s["id"] != "session");
    host_snapshot::save(&file, &r.store, &mut snapshot.clone()).unwrap();
    global.execute_batch("DROP TRIGGER reject_release").unwrap();
    let acknowledgement = publish_saved(&r.store, &file, "public").unwrap();
    assert!(acknowledgement.event.is_none());
    assert_eq!(r.store.head().unwrap(), head);
    assert!(
        owned(&r.store, "public", "session", "restore")
            .unwrap()
            .completed
    );
    assert_eq!(
        host_snapshot::load(&file, &r.store).unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn compensation_local_ack_failure_is_discoverable_and_retry_preserves_later_edits() {
    let (r, fp, file) = setup();
    prepared(&r, &fp, &file);
    r.store.connection().unwrap().execute_batch("CREATE TRIGGER reject_compensation_ack BEFORE UPDATE ON task_checkpoint_restores WHEN json_extract(NEW.document,'$.compensated')=1 BEGIN SELECT RAISE(ABORT,'ack unavailable'); END;").unwrap();
    assert!(writer::compensate(&r.store, "public")
        .unwrap_err()
        .contains("ack unavailable"));
    let state = owned(&r.store, "public", "session", "restore").unwrap();
    assert_eq!(state.phase, Phase::RecoveryRequired);
    assert!(view(&state).can_compensate && !state.compensated);
    r.write("a.txt", b"later edit after compensation\n");
    r.store
        .connection()
        .unwrap()
        .execute_batch("DROP TRIGGER reject_compensation_ack")
        .unwrap();
    let completed = writer::compensate(&r.store, "public").unwrap();
    assert!(completed.compensated && !view(&completed).can_compensate);
    assert_eq!(
        fs::read(r.project.join("a.txt")).unwrap(),
        b"later edit after compensation\n"
    );
}

#[test]
fn restore_cannot_take_over_an_existing_agent_command_id() {
    let (r, fp, _) = setup();
    assert!(begin(&r.store, "restore", "session", "restore", &fp)
        .unwrap_err()
        .contains("其他宿主命令"));
    assert!(read(&r.store.connection().unwrap(), "restore")
        .unwrap()
        .is_none());
    assert_eq!(fs::read(r.project.join("a.txt")).unwrap(), b"agent\n");
}
