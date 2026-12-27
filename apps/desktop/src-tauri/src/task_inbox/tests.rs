use super::*;
#[path = "admission_tests.rs"]
mod admission_tests;
#[path = "session_link_tests.rs"]
mod session_link_tests;
#[path = "relocation_tests.rs"]
mod relocation_tests;
#[path = "scheduling_tests.rs"]
mod scheduling_tests;
#[path = "workspace_tool_tests.rs"]
mod workspace_tool_tests;
#[path = "execution_location_tests.rs"]
mod execution_location_tests;

#[test]
fn conversation_followup_reuses_original_and_tracks_real_runs_without_dispatch() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    snapshot["sessions"] = json!([{"id":"original-chat","name":"原会话","mode":"single","workspaceId":"","agentId":"codex","permissionMode":"ask","messages":[{"id":"original-message","role":"user","blocks":[{"type":"text","text":"原始事项"}]}]}]);
    crate::storage::save(&file, &snapshot).unwrap();
    let first = connections::from_session(&store, &snapshot, "original-chat", None, true, ready_proposal("follow")).unwrap();
    assert_eq!(first.session_id.as_deref(), Some("original-chat"));
    assert_eq!(first.draft.permission_mode, "ask");
    assert!(first.execution_linked);
    assert_eq!(first.stage.as_deref(), Some("ready"));
    assert!(first.run_id.is_none());
    let duplicate = connections::from_session(&store, &snapshot, "original-chat", None, true, ready_proposal("duplicate")).unwrap();
    assert_eq!(first.id, duplicate.id);
    let db = store.connection().unwrap();
    assert_eq!(db.query_row("SELECT COUNT(*) FROM host_queue", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    db.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES('original-run','original-chat','agent.run','fixture','running',1,1)", []).unwrap();
    let running = get_on(&db, &first.id).unwrap();
    assert_eq!(running.stage.as_deref(), Some("running"));
    assert_eq!(running.run_id.as_deref(), Some("original-run"));
    db.execute("UPDATE host_commands SET status='succeeded' WHERE command_id='original-run'", []).unwrap();
    let review = get_on(&db, &first.id).unwrap();
    assert_eq!(review.stage.as_deref(), Some("review"));
    let done = board::apply(&store, &action(&review, "accept-follow", "accept")).unwrap();
    assert_eq!(done.stage.as_deref(), Some("done"));
    let independent = || {
        let mut proposal = ready_proposal("message");
        proposal.draft.permission_mode = "default".into();
        proposal
    };
    let item = connections::from_session(&store, &snapshot, "original-chat", Some("original-message"), false, independent()).unwrap();
    assert_eq!(item.state, "pending");
    assert_eq!(item.draft.permission_mode, "default");
    assert!(item.session_id.is_none());
    assert_eq!(item.source.session_id.as_deref(), Some("original-chat"));
    assert_eq!(item.source.evidence.as_deref(), Some("原始事项"));
    assert!(connections::from_session(&store, &snapshot, "missing", None, true, ready_proposal("missing")).is_err());
    assert!(connections::from_session(&store, &snapshot, "original-chat", Some("missing"), false, ready_proposal("missing-message")).is_err());
}

#[test]
fn attached_resources_are_authoritative_current_deduplicated_and_revision_guarded() {
    let (dir, store) = store();
    let snapshot = json!({"sessions":[{"id":"source"}],"plugins":[{"id":"lumo.requirements","enabled":true,"manifest":{"name":"需求空间","permissions":["requirements.read"],"contributes":{"resourceNavigation":true}}}]});
    std::fs::write(dir.path().join("workspace.json"), snapshot.to_string()).unwrap();
    let doc = crate::requirements::execute(dir.path(), "lumo.requirements", "create", &json!({"title":"任务需求","text":"PRIVATE_BODY","commandId":"create-resource"}), "source", Value::Null).unwrap();
    let key = format!("lumo.requirements:requirement:{}", doc["id"].as_str().unwrap());
    let first = submit(&store, ready_proposal("resource-task"), source()).unwrap();
    assert!(connections::resource(&store, dir.path(), &snapshot, &first.id, first.revision, "source", "missing", false).is_err());
    let attached = connections::resource(&store, dir.path(), &snapshot, &first.id, first.revision, "source", &key, false).unwrap();
    assert_eq!(attached.resources.len(), 1);
    assert!(!json!(attached.resources).to_string().contains("PRIVATE_BODY"));
    assert!(connections::resource(&store, dir.path(), &snapshot, &first.id, first.revision, "source", &key, true).is_err());
    let duplicate = connections::resource(&store, dir.path(), &snapshot, &attached.id, attached.revision, "source", &key, false).unwrap();
    assert_eq!(duplicate.revision, attached.revision);
    crate::requirements::execute(dir.path(), "lumo.requirements", "edit", &json!({"id":doc["id"],"expectedRevision":1,"commandId":"edit-resource","text":"PRIVATE_NEW_BODY"}), "source", Value::Null).unwrap();
    let current = connections::resolve_resources(dir.path(), &snapshot, &attached);
    assert_eq!(current["resources"][0]["documentRevision"], 2);
    assert!(!current.to_string().contains("PRIVATE"));
    let context = connections::resource_context(&dir.path().join("workspace.json"), &snapshot, &attached).unwrap();
    assert!(context.contains("任务需求") && context.contains(doc["id"].as_str().unwrap()));
    let mut disabled = snapshot.clone(); disabled["plugins"][0]["enabled"] = json!(false);
    assert_eq!(connections::resolve_resources(dir.path(), &disabled, &attached)["resources"][0]["unavailable"], true);
    let reopened = HostStore::open(dir.path()).unwrap();
    assert_eq!(get_on(&reopened.connection().unwrap(), &attached.id).unwrap().resources.len(), 1);
    let removed = connections::resource(&store, dir.path(), &disabled, &attached.id, attached.revision, "source", &key, true).unwrap();
    assert!(removed.resources.is_empty());
    assert!(crate::requirements::execute(dir.path(), "lumo.requirements", "get", &json!({"id":doc["id"]}), "source", Value::Null).is_ok());
}
fn proposal(key: &str) -> Proposal {
    Proposal {
        idempotency_key: key.into(),
        draft: Draft {
            automation: None,
            title: "修复连接反馈".into(),
            instruction: "复现后修复".into(),
            note: "".into(),
            mention_ids: vec![],
            attachments: vec![],
            workspace_id: "".into(),
            workspace_ids: vec![],
            workspace_mode: None,
            workspace_path: String::new(),
            agent_id: "codex".into(),
            profile_id: "".into(),
            native_model: None,
            reasoning_effort: None,
            permission_mode: "ask".into(),
            parameters: BTreeMap::new(),
        },
        project_required: true,
        required_parameters: vec![],
        clarification_required: false,
        clarification_note: None,
    }
}
fn source() -> Source {
    Source {
        kind: "manual".into(),
        id: "test".into(),
        name: "测试".into(),
        event_id: "event".into(),
        session_id: None,
        evidence: None,
    }
}
// Place this guard after HostStore in fixture structs. Fields drop in declaration
// order, and Windows cannot remove a database while SQLite holds it open.
pub(super) struct Directory(pub(super) std::path::PathBuf);
impl Directory {
    pub(super) fn path(&self) -> &std::path::Path {
        &self.0
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn store() -> (Directory, HostStore) {
    let dir = Directory(std::env::temp_dir().join(format!("lumo-inbox-{}", uuid::Uuid::new_v4())));
    let store = HostStore::open(dir.path()).unwrap();
    crate::host_queue::schema(&store).unwrap();
    schema(&store).unwrap();
    (dir, store)
}

fn seed_ordered_tasks(store: &HostStore, count: i64) {
    let item = submit(store, ready_proposal("seed-template"), source()).unwrap();
    let db = store.connection().unwrap();
    db.execute("WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x+1<?1)
      INSERT INTO task_inbox SELECT 'seed-'||x,'seed',CAST(x AS TEXT),'seed',
        CASE x%3 WHEN 0 THEN 'dismissed' WHEN 1 THEN 'pending' ELSE 'started' END,1,
        json_set(?2,'$.id','seed-'||x,'$.state',CASE x%3 WHEN 0 THEN 'dismissed' WHEN 1 THEN 'pending' ELSE 'started' END,
          '$.order',CASE x%7 WHEN 0 THEN NULL ELSE (x%19)*17 END),1000+x,1000+x FROM seq",
      params![count, serde_json::to_string(&item).unwrap()]).unwrap();
}

#[test]
fn indexed_pages_preserve_legacy_order_and_wal_readers_do_not_block_edits() {
    let (_dir, store) = store();
    seed_ordered_tasks(&store, 240);
    let mut db = store.connection().unwrap();
    let reader = db.transaction().unwrap();
    for state in [None, Some("pending"), Some("started"), Some("dismissed")] {
        for offset in [0, 50, 200] {
            let expected: Vec<String> = reader.prepare("SELECT id FROM task_inbox WHERE (?1 IS NULL OR state=?1) ORDER BY COALESCE(json_extract(document,'$.order'),-created_at),id LIMIT 50 OFFSET ?2").unwrap()
                .query_map(params![state, offset], |r| r.get(0)).unwrap().collect::<Result<_,_>>().unwrap();
            let page = list(&store, state, offset as u64, 50).unwrap();
            assert_eq!(page.items.iter().map(|i| &i.id).collect::<Vec<_>>(), expected.iter().collect::<Vec<_>>());
            assert_eq!(page.counts.values().sum::<u64>(), 241);
        }
    }
    for (sql, index) in [
        ("SELECT id FROM task_inbox ORDER BY COALESCE(json_extract(document,'$.order'),-created_at),id LIMIT 50", "task_inbox_order"),
        ("SELECT id FROM task_inbox WHERE state='pending' ORDER BY COALESCE(json_extract(document,'$.order'),-created_at),id LIMIT 50", "task_inbox_state_order"),
        ("SELECT COUNT(*) FROM task_inbox WHERE json_extract(document,'$.automation.columnId')='queue'", "task_inbox_column"),
        ("SELECT command_id,status FROM host_commands WHERE session_id='session' AND kind='agent.run' ORDER BY created_at DESC,rowid DESC LIMIT 1", "host_commands_run"),
        ("SELECT status FROM host_queue WHERE session_id='session' ORDER BY position DESC LIMIT 1", "host_queue_history"),
    ] {
        let plan = reader.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap().query_map([], |r| r.get::<_,String>(3)).unwrap().collect::<Result<Vec<_>,_>>().unwrap().join("\n");
        assert!(plan.contains(index), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    }
    let first = get_on(&reader, "seed-1").unwrap();
    let started = std::time::Instant::now();
    let saved = update(&store, &first.id, 1, "edit", Some(first.draft)).unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
    assert_eq!(saved.revision, 2);
    assert_eq!(get_on(&reader, &saved.id).unwrap().revision, 1);
    reader.commit().unwrap();
    assert_eq!(get_on(&db, &saved.id).unwrap().revision, 2);
}

#[test]
#[ignore = "explicit local storage benchmark"]
fn task_storage_benchmark() {
    let (_dir, store) = store();
    seed_ordered_tasks(&store, 20_000);
    let db = store.connection().unwrap();
    db.execute_batch("DROP INDEX task_inbox_order; DROP INDEX task_inbox_state_order;").unwrap();
    let mut timings = serde_json::Map::new();
    let mut baseline = Vec::new();
    for (name, sql) in [
        ("before", "SELECT id FROM task_inbox WHERE (?1 IS NULL OR state=?1) ORDER BY COALESCE(json_extract(document,'$.order'),-created_at),id LIMIT 100 OFFSET 1000"),
        ("after", "SELECT id FROM task_inbox WHERE state=?1 ORDER BY COALESCE(json_extract(document,'$.order'),-created_at),id LIMIT 100 OFFSET 1000"),
    ] {
        if name == "after" { schema(&store).unwrap(); }
        let mut samples = Vec::new();
        for _ in 0..15 {
            let start = std::time::Instant::now();
            let ids = db.prepare(sql).unwrap().query_map(["pending"], |r| r.get::<_,String>(0)).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
            samples.push(start.elapsed().as_secs_f64()*1000.0);
            if baseline.is_empty() { baseline = ids; } else { assert_eq!(ids, baseline); }
        }
        samples.sort_by(f64::total_cmp);
        timings.insert(name.into(), json!({"medianMs":samples[7],"p95Ms":samples[14]}));
    }
    let start = std::time::Instant::now();
    let page = list(&store, None, 0, 100).unwrap();
    timings.insert("projectedPageMs".into(), json!(start.elapsed().as_secs_f64()*1000.0));
    assert_eq!(page.items.len(), 100);
    let mut revisions = get_on(&db, "seed-1").unwrap();
    let mut writes = Vec::new();
    for i in 0..30 {
        revisions.draft.note = format!("saved-{i}");
        let start = std::time::Instant::now();
        revisions = update(&store, &revisions.id, revisions.revision, "edit", Some(revisions.draft)).unwrap();
        writes.push(start.elapsed().as_secs_f64()*1000.0);
    }
    writes.sort_by(f64::total_cmp);
    timings.insert("save".into(), json!({"medianMs":writes[15],"p95Ms":writes[28],"finalRevision":revisions.revision}));
    eprintln!("TASK_STORAGE_BENCHMARK {}", Value::Object(timings));
}

#[test]
fn task_links_only_need_public_text_and_compact_resource_metadata() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut snapshot = crate::host_snapshot::load_compact(&file, &store).unwrap();
    snapshot["sessions"] = json!([{"id":"source-chat","name":"会话","mode":"single","messages":[{"id":"source-message","role":"assistant","status":"completed","blocks":[
        {"type":"text","text":"保留公开的交付说明"},
        {"type":"tool","text":"工具摘要","textSource":"a".repeat(64)}
    ]}]}]);
    crate::storage::save(&file, &snapshot).unwrap();
    assert!(crate::host_snapshot::load(&file, &store).is_err());
    let compact = crate::host_snapshot::load_compact(&file, &store).unwrap();
    let item = connections::from_session(&store, &compact, "source-chat", Some("source-message"), false, ready_proposal("compact-link")).unwrap();
    assert_eq!(item.source.evidence.as_deref(), Some("保留公开的交付说明"));
}
#[test]
fn durable_idempotency_and_revision_guards() {
    let (dir, store) = store();
    let first = submit(&store, proposal("one"), source()).unwrap();
    assert_eq!(
        submit(&store, proposal("one"), source()).unwrap().id,
        first.id
    );
    let mut conflict = proposal("one");
    conflict.draft.title = "不同内容".into();
    assert!(submit(&store, conflict, source()).is_err());
    let cleared = update(&store, &first.id, 1, "dismiss", None).unwrap();
    assert!(update(&store, &first.id, 1, "restore", None).is_err());
    let restored = update(&store, &first.id, cleared.revision, "restore", None).unwrap();
    assert_eq!(restored.state, "pending");
    let reopened = HostStore::open(dir.path()).unwrap();
    assert_eq!(
        get_on(&reopened.connection().unwrap(), &first.id)
            .unwrap()
            .revision,
        3
    );
    assert_eq!(list(&reopened, Some("pending"), 0, 50).unwrap().total, 1);
}
#[test]
fn permanent_delete_preserves_revision_and_prevents_source_replay() {
    let (_dir, store) = store();
    let item = submit(&store, proposal("delete"), source()).unwrap();
    let dismissed = update(&store, &item.id, item.revision, "dismiss", None).unwrap();
    assert!(update(&store, &item.id, item.revision, "delete", None).is_err());
    update(&store, &item.id, dismissed.revision, "delete", None).unwrap();
    assert!(get_on(&store.connection().unwrap(), &item.id).is_err());
    assert_eq!(list(&store, None, 0, 50).unwrap().total, 0);
    assert!(submit(&store, proposal("delete"), source()).is_err());
    let pending = submit(&store, proposal("delete-pending"), source()).unwrap();
    update(&store, &pending.id, pending.revision, "delete", None).unwrap();
    assert!(get_on(&store.connection().unwrap(), &pending.id).is_err());
}

#[test]
fn unlinked_deletion_commits_once_without_running_the_session_stop_path() {
    let (_dir, store) = store();
    let item = submit(&store, proposal("unlinked-delete"), source()).unwrap();
    let mut request = action(&item, "unlinked-remove-command", "delete");
    request.revision += 1;
    assert!(board::delete_unlinked(&store, &request).is_err());
    request.revision = item.revision;
    let deleted = board::delete_unlinked(&store, &request).unwrap().unwrap();
    assert_eq!(deleted.id, item.id);
    assert!(store.get(&request.command_id).unwrap().is_none());
    let retry = board::delete_unlinked(&store, &request).unwrap().unwrap();
    assert_eq!(retry.id, item.id);
    assert!(retry.draft.instruction.is_empty());
    assert!(submit(&store, proposal("unlinked-delete"), source()).is_err());

    let linked = submit(&store, proposal("linked-delete"), source()).unwrap();
    let db = store.connection().unwrap();
    db.execute(
        "UPDATE task_inbox SET document = json_set(document, '$.sessionId', 'linked') WHERE id=?1",
        [&linked.id],
    ).unwrap();
    assert!(board::delete_unlinked(&store, &action(&linked, "linked-command", "delete"))
        .unwrap().is_none());
    assert!(get_on(&db, &linked.id).is_ok());
}

#[test]
fn listing_keeps_one_snapshot_while_tasks_are_permanently_deleted() {
    let (_dir, store) = store();
    let tasks = (0..48).map(|i| submit(&store, proposal(&format!("concurrent-delete-{i}")), source()).unwrap()).collect::<Vec<_>>();
    let finished = std::sync::atomic::AtomicBool::new(false);
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            barrier.wait();
            for item in &tasks {
                update(&store, &item.id, item.revision, "delete", None).unwrap();
            }
            finished.store(true, std::sync::atomic::Ordering::Release);
        });
        barrier.wait();
        while !finished.load(std::sync::atomic::Ordering::Acquire) {
            let page = list(&store, None, 0, 100).unwrap();
            assert_eq!(page.total as usize, page.items.len());
        }
    });
    assert_eq!(list(&store, None, 0, 100).unwrap().total, 0);
}

fn action(item: &Item, command: &str, operation: &str) -> board::Action {
    board::Action {
        id: item.id.clone(),
        revision: item.revision,
        command_id: command.into(),
        action: operation.into(),
        note: None,
        before_id: None,
        run_id: item.run_id.clone(),
        draft: None,
    }
}
fn ready_proposal(key: &str) -> Proposal {
    let mut value = proposal(key);
    value.project_required = false;
    value
}

#[test]
fn task_save_waits_for_writer_without_replaying_or_overwriting_a_new_revision() {
    let (_dir, store) = store();
    let first = submit(&store, ready_proposal("busy-save"), source()).unwrap();
    let writer = store.connection().unwrap();
    let tx = Transaction::new_unchecked(&writer, TransactionBehavior::Immediate).unwrap();
    let worker = store.clone();
    let id = first.id.clone();
    let mut draft = first.draft.clone();
    draft.note = "保存时不丢失补充说明".into();
    let job = std::thread::spawn(move || update(&worker, &id, 1, "edit", Some(draft)));
    // Longer than the previous fixed five-second SQLite busy timeout.
    std::thread::sleep(std::time::Duration::from_millis(5300));
    tx.commit().unwrap();
    let saved = job.join().unwrap().expect("save must resume after the writer releases");
    assert_eq!(saved.revision, 2);
    assert_eq!(saved.draft.note, "保存时不丢失补充说明");
    assert!(update(&store, &saved.id, 1, "edit", Some(first.draft)).unwrap_err().contains("其他设备更新"));
    assert_eq!(get_on(&store.connection().unwrap(), &saved.id).unwrap().revision, 2);
}

#[test]
fn repeated_notifications_do_not_take_the_writer_and_concurrent_reservations_are_unique() {
    let (_dir, store) = store();
    assert!(automation::reserve_notice(&store, "recorded", "task").unwrap());
    let writer = store.connection().unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    assert!(!automation::reserve_notice(&store, "recorded", "task").unwrap());
    writer.execute_batch("ROLLBACK").unwrap();
    let workers = (0..8).map(|_| {
        let store = store.clone();
        std::thread::spawn(move || automation::reserve_notice(&store, "concurrent", "task").unwrap())
    }).collect::<Vec<_>>();
    assert_eq!(workers.into_iter().map(|worker| worker.join().unwrap()).filter(|reserved| *reserved).count(), 1);
}

#[tokio::test(flavor = "current_thread")]
async fn scheduler_writes_wait_without_stalling_the_runtime_or_overwriting_newer_edits() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use std::time::{Duration, Instant};
    let (_dir, store) = store();
    let first = submit(&store, ready_proposal("async-stale-error"), source()).unwrap();
    let second = submit(&store, ready_proposal("async-current-error"), source()).unwrap();
    let busy = Arc::new(AtomicBool::new(true));
    let (ready, acquired) = tokio::sync::oneshot::channel();
    let writer_store = store.clone();
    let writer_id = first.id.clone();
    let writer_busy = busy.clone();
    let writer = std::thread::spawn(move || {
        let db = writer_store.connection().unwrap();
        let tx = write_transaction(&db).unwrap();
        let mut item = get_on(&tx, &writer_id).unwrap();
        item.revision += 1;
        item.draft.note = "并发保存的新说明".into();
        write_on(&tx, &item).unwrap();
        ready.send(()).unwrap();
        std::thread::sleep(Duration::from_millis(450));
        tx.commit().unwrap();
        writer_busy.store(false, Ordering::SeqCst);
    });
    acquired.await.unwrap();
    let started = Instant::now();
    let mut ticks_during_write = 0;
    let mut read_during_write = false;
    let writes = async {
        tokio::join!(
            automation::save_error(&store, &first.id, first.revision, "过期的执行错误"),
            automation::save_error(&store, &second.id, second.revision, "保留执行错误")
        )
    };
    tokio::pin!(writes);
    let mut pulse = tokio::time::interval(Duration::from_millis(15));
    let (a, b) = loop {
        tokio::select! {
            result = &mut writes => break result,
            _ = pulse.tick() => {
                if busy.load(Ordering::SeqCst) {
                    ticks_during_write += 1;
                    let reader = store.clone();
                    let id = first.id.clone();
                    let saved = tokio::task::spawn_blocking(move || get_on(&reader.connection()?, &id))
                        .await.unwrap().unwrap();
                    if busy.load(Ordering::SeqCst) {
                        assert_eq!(saved.revision, first.revision);
                        read_during_write = true;
                    }
                }
            }
        }
    };
    writer.join().unwrap();
    a.unwrap();
    b.unwrap();
    assert!(
        ticks_during_write >= 8,
        "runtime stalled: {ticks_during_write} ticks"
    );
    assert!(
        read_during_write,
        "reader waited for the uncommitted writer"
    );
    let db = store.connection().unwrap();
    let saved = get_on(&db, &first.id).unwrap();
    assert_eq!(saved.revision, first.revision + 1);
    assert_eq!(saved.draft.note, "并发保存的新说明");
    assert!(saved.management.error.is_none());
    let saved = get_on(&db, &second.id).unwrap();
    assert_eq!(saved.revision, second.revision + 1);
    assert_eq!(saved.management.error.as_deref(), Some("保留执行错误"));
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        db.query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "wal"
    );
    assert_eq!(
        db.query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
    println!(
        "ASYNC_STORAGE_PROBE {}",
        json!({"writerHoldMs":450,"elapsedMs":started.elapsed().as_secs_f64()*1000.0,"ticksDuringWrite":ticks_during_write,"readerDuringWrite":read_during_write,"staleWriteRejected":true,"integrity":"ok","journalMode":"wal","synchronous":"FULL"})
    );
}

#[test]
fn saving_clarification_and_confirming_readiness_are_distinct_atomic_actions() {
    let (_dir, store) = store();
    let mut request = proposal("clarify-edit");
    request.clarification_required = true;
    let first = submit(&store, request, source()).unwrap();
    let mut draft = first.draft.clone();
    draft.note = "保留当前编辑".into();
    let saved = update(&store, &first.id, first.revision, "edit", Some(draft.clone())).unwrap();
    assert_eq!(saved.stage.as_deref(), Some("clarify"));
    assert!(update(&store, &saved.id, saved.revision, "ready", Some(draft.clone())).is_err());
    assert_eq!(get_on(&store.connection().unwrap(), &saved.id).unwrap().revision, saved.revision);
    draft.workspace_id = "confirmed-project".into();
    let ready = update(&store, &saved.id, saved.revision, "ready", Some(draft)).unwrap();
    assert_eq!(ready.stage.as_deref(), Some("ready"));
    assert_eq!(ready.revision, saved.revision + 1);
    assert!(!ready.clarification_required);
    assert_eq!(ready.draft.note, "保留当前编辑");
    assert_eq!(ready.draft.workspace_id, "confirmed-project");
    assert!(ready.session_id.is_none());
}

#[test]
fn forced_clarification_is_atomic_and_blocks_execution_until_explicitly_ready() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut proposal = ready_proposal("forced");
    proposal.clarification_required = true;
    proposal.clarification_note = Some("请确认范围".into());
    let first = submit(&store, proposal, source()).unwrap();
    assert_eq!(first.stage.as_deref(), Some("clarify"));
    let mut draft = first.draft.clone();
    draft.workspace_id = "project".into();
    assert!(dispatch::start(
        &store,
        &file,
        &first.id,
        first.revision,
        draft,
        |_| unreachable!()
    )
    .is_err());
    let ready = board::apply(&store, &action(&first, "ready", "ready")).unwrap();
    assert_eq!(ready.stage.as_deref(), Some("ready"));
    assert!(!ready.clarification_required);
    let repeated = board::apply(&store, &action(&first, "ready", "ready")).unwrap();
    assert_eq!(repeated.revision, ready.revision);
    assert!(board::apply(&store, &action(&first, "old", "clarify")).is_err());
}

#[test]
fn manual_delivery_needs_evidence_and_never_creates_a_run() {
    let (_dir, store) = store();
    assert!(board::record(&store, ready_proposal("no-evidence"), "done", "").is_err());
    let review = board::record(
        &store,
        ready_proposal("manual-review"),
        "review",
        "已附需求说明文档",
    )
    .unwrap();
    assert_eq!(review.stage.as_deref(), Some("review"));
    assert!(review.session_id.is_none() && review.run_id.is_none());
    assert!(!review.execution_linked);
    let accepted = board::apply(&store, &action(&review, "accept-manual", "accept")).unwrap();
    assert_eq!(accepted.stage.as_deref(), Some("done"));
    let replay = board::record(
        &store,
        ready_proposal("manual-review"),
        "review",
        "已附需求说明文档",
    )
    .unwrap();
    assert_eq!(replay.stage.as_deref(), Some("done"));
    assert!(board::record(
        &store,
        ready_proposal("manual-review"),
        "done",
        "已附需求说明文档"
    )
    .is_err());
    let db = store.connection().unwrap();
    assert_eq!(db.query_row("SELECT COUNT(*) FROM host_queue", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn ordering_survives_restart_and_rejects_cross_column_insert() {
    let (dir, store) = store();
    let first = submit(&store, ready_proposal("order-a"), source()).unwrap();
    let second = submit(&store, ready_proposal("order-b"), source()).unwrap();
    let mut reorder = action(&first, "reorder-a", "reorder");
    reorder.before_id = Some(second.id.clone());
    let changed = board::apply(&store, &reorder).unwrap();
    assert_eq!(changed.order, Some(0));
    let reopened = HostStore::open(dir.path()).unwrap();
    let page = list(&reopened, None, 0, 50).unwrap();
    assert_eq!(page.items[0].id, first.id);
    assert_eq!(page.items[1].id, second.id);
    let mut forced = ready_proposal("order-clarify");
    forced.clarification_required = true;
    let clarify = submit(&store, forced, source()).unwrap();
    let mut invalid = action(&changed, "cross-order", "reorder");
    invalid.before_id = Some(clarify.id);
    assert!(board::apply(&store, &invalid).is_err());
}

fn started_fixture(dir: &Directory, store: &HostStore, key: &str) -> (std::path::PathBuf, Item) {
    let file = launch_fixture(dir);
    let item = submit(store, proposal(key), source()).unwrap();
    let mut draft = item.draft.clone();
    draft.workspace_id = "project".into();
    draft.workspace_mode = Some("worktree".into());
    let (started, _) = dispatch::start(
        store,
        &file,
        &item.id,
        item.revision,
        draft,
        |_| unreachable!(),
    )
    .unwrap();
    (file, started)
}
fn complete_queue(store: &HostStore, item: &Item) {
    let db = store.connection().unwrap();
    db.execute(
        "UPDATE host_queue SET status='completed' WHERE session_id=?1",
        [item.session_id.as_ref().unwrap()],
    )
    .unwrap();
    db.execute("UPDATE host_queue_jobs SET state='completed' WHERE message_id IN (SELECT message_id FROM host_queue WHERE session_id=?1)",[item.session_id.as_ref().unwrap()]).unwrap();
}
#[test]
fn inherited_task_permission_is_resolved_for_each_turn_and_explicit_mode_wins() {
    use crate::types::PermissionMode;

    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut inherited = ready_proposal("inherited-permission");
    inherited.draft.workspace_id = "project".into();
    inherited.draft.permission_mode = "default".into();
    let mut explicit = ready_proposal("explicit-permission");
    explicit.draft.workspace_id = "project".into();
    let inherited = submit(&store, inherited, source()).unwrap();
    let explicit = submit(&store, explicit, source()).unwrap();

    let mut settings = automation::settings(&store).unwrap();
    assert_eq!(settings.default_permission_mode, Some(PermissionMode::Ask));
    settings.default_permission_mode = Some(PermissionMode::Full);
    let mut settings = automation::save_settings(&store, settings).unwrap();
    settings.default_permission_mode = None;
    let mut settings = automation::save_settings(&store, settings).unwrap();
    assert_eq!(settings.default_permission_mode, Some(PermissionMode::Full));

    let start = |item: Item| {
        dispatch::start(&store, &file, &item.id, item.revision, item.draft, |_| unreachable!())
            .unwrap()
            .0
    };
    let queued_permission = |item: &Item| -> String {
        store.connection().unwrap().query_row(
            "SELECT json_extract(document, '$.request.permissionMode') FROM host_queue_jobs WHERE json_extract(document, '$.request.runId')=?1",
            [item.run_id.as_deref()],
            |row| row.get(0),
        ).unwrap()
    };
    let inherited = start(inherited);
    let explicit = start(explicit);
    assert_eq!(inherited.draft.permission_mode, "default");
    assert_eq!(queued_permission(&inherited), "full");
    assert_eq!(queued_permission(&explicit), "ask");

    settings.default_permission_mode = Some(PermissionMode::Auto);
    automation::save_settings(&store, settings).unwrap();
    complete_queue(&store, &inherited);
    let review = get_on(&store.connection().unwrap(), &inherited.id).unwrap();
    let mut rework = action(&review, "inherited-rework", "rework");
    rework.note = Some("复核任务执行权限".into());
    let (reworking, _) = dispatch::rework(&store, &file, &rework).unwrap();
    assert_eq!(reworking.draft.permission_mode, "default");
    assert_eq!(queued_permission(&reworking), "auto");
}

#[test]
fn review_waits_for_both_queue_and_executor_completion_receipts() {
    let (dir, store) = store();
    let (_file, started) = started_fixture(&dir, &store, "completion-barrier");
    complete_queue(&store, &started);
    let db = store.connection().unwrap();
    db.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES(?1,?2,'agent.run','fixture','running',?3,?3)",params![started.run_id,started.session_id,host_store::now() as i64]).unwrap();
    let closing = get_on(&db, &started.id).unwrap();
    assert_eq!(closing.stage.as_deref(), Some("running"));
    assert_eq!(closing.execution_status.as_deref(), Some("running"));
    db.execute("UPDATE host_commands SET status='succeeded' WHERE command_id=?1",[started.run_id.as_ref().unwrap()]).unwrap();
    assert_eq!(get_on(&db, &started.id).unwrap().stage.as_deref(), Some("review"));
}
#[test]
fn completed_execution_requires_review_and_rework_reuses_session_with_new_run() {
    let (dir, store) = store();
    let (file, started) = started_fixture(&dir, &store, "rework");
    assert_eq!(started.stage.as_deref(), Some("running"));
    assert!(board::apply(&store, &action(&started, "premature", "accept")).is_err());
    complete_queue(&store, &started);
    let review = get_on(&store.connection().unwrap(), &started.id).unwrap();
    assert_eq!(review.stage.as_deref(), Some("review"));
    let mut request = action(&review, "rework-one", "rework");
    request.note = Some("请补充断网恢复的验证".into());
    let (reworking, events) = dispatch::rework(&store, &file, &request).unwrap();
    assert_eq!(reworking.session_id, review.session_id);
    assert_ne!(reworking.run_id, review.run_id);
    assert_eq!(reworking.reviews[0].run_id, review.run_id);
    assert!(!events.is_empty());
    let (replay, events) = dispatch::rework(&store, &file, &request).unwrap();
    assert_eq!(replay.run_id, reworking.run_id);
    assert!(events.is_empty());
    let db = store.connection().unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM host_queue", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        2
    );
    drop(db);
    complete_queue(&store, &reworking);
    let review2 = get_on(&store.connection().unwrap(), &started.id).unwrap();
    let mut stale = action(&review2, "stale-accept", "accept");
    stale.run_id = review.run_id;
    assert!(board::apply(&store, &stale).is_err());
    let done = board::apply(&store, &action(&review2, "accept-current", "accept")).unwrap();
    assert_eq!(done.stage.as_deref(), Some("done"));
    let snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    assert_eq!(snapshot["sessions"].as_array().unwrap().len(), 1);
}

#[test]
fn latest_conversation_turn_invalidates_old_acceptance_and_projects_question() {
    let (dir, store) = store();
    let (_file, started) = started_fixture(&dir, &store, "latest");
    complete_queue(&store, &started);
    let review = get_on(&store.connection().unwrap(), &started.id).unwrap();
    board::apply(&store, &action(&review, "accept-old", "accept")).unwrap();
    let db = store.connection().unwrap();
    let time = host_store::now() + 1000;
    db.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES('conversation-new',?1,'agent.run','test','running',?2,?2)",params![started.session_id,time as i64]).unwrap();
    db.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES('conversation-new',?1,'agent.approval',?2,?3)",params![started.session_id,json!({"id":"question-one","question":true}).to_string(),time as i64]).unwrap();
    let current = get_on(&db, &started.id).unwrap();
    assert_eq!(current.stage.as_deref(), Some("running"));
    assert_eq!(current.run_id.as_deref(), Some("conversation-new"));
    assert_eq!(current.execution_waiting.as_deref(), Some("question"));
    db.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES('conversation-new',?1,'agent.approval_resolved',?2,?3)",params![started.session_id,json!({"id":"question-one"}).to_string(),time as i64]).unwrap();
    assert!(get_on(&db, &started.id)
        .unwrap()
        .execution_waiting
        .is_none());
    db.execute(
        "UPDATE host_commands SET status='succeeded' WHERE command_id='conversation-new'",
        [],
    )
    .unwrap();
    assert_eq!(
        get_on(&db, &started.id).unwrap().stage.as_deref(),
        Some("review")
    );
}

#[test]
fn stop_claim_cancels_pending_dispatch_and_deletion_keeps_tombstone() {
    let (dir, store) = store();
    let (_file, started) = started_fixture(&dir, &store, "stop-delete");
    assert!(update(&store, &started.id, started.revision, "delete", None).is_err());
    let request = action(&started, "stop-delete-one", "delete");
    let (stopping, events) = board::pause_for_control(&store, &request).unwrap();
    assert!(!events.is_empty());
    assert!(stopping.control_pending.is_some());
    assert!(crate::host_store::ensure_dispatch_open(
        &store.connection().unwrap(),
        started.session_id.as_deref().unwrap()
    )
    .is_err());
    let deleted = board::apply(&store, &request).unwrap();
    assert_eq!(deleted.id, started.id);
    assert!(get_on(&store.connection().unwrap(), &started.id).is_err());
    assert!(submit(&store, proposal("stop-delete"), source()).is_err());
    let replay = board::apply(&store, &request).unwrap();
    assert!(replay.draft.instruction.is_empty());
    assert!(replay.reviews.is_empty());
}

#[test]
fn stopped_task_restarts_in_same_session_without_duplicate_runs() {
    let (dir, store) = store();
    let (file, started) = started_fixture(&dir, &store, "stop-restart");
    let request = action(&started, "stop-one", "stop");
    board::pause_for_control(&store, &request).unwrap();
    let stopped = board::apply(&store, &request).unwrap();
    assert_eq!(stopped.stage.as_deref(), Some("ready"));
    assert_eq!(stopped.state, "started");
    let (restarted, _) = dispatch::start(
        &store,
        &file,
        &stopped.id,
        stopped.revision,
        stopped.draft.clone(),
        |_| unreachable!(),
    )
    .unwrap();
    assert_eq!(restarted.session_id, started.session_id);
    assert_ne!(restarted.run_id, started.run_id);
    let (replayed, events) = dispatch::start(
        &store,
        &file,
        &stopped.id,
        stopped.revision,
        stopped.draft,
        |_| unreachable!(),
    )
    .unwrap();
    assert_eq!(replayed.run_id, restarted.run_id);
    assert!(events.is_empty());
    assert_eq!(
        store
            .connection()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM host_queue", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
fn failed_rework_admission_rolls_back_review_and_new_run() {
    let (dir, store) = store();
    let (file, started) = started_fixture(&dir, &store, "rework-rollback");
    complete_queue(&store, &started);
    let review = get_on(&store.connection().unwrap(), &started.id).unwrap();
    let mut request = action(&review, "rework-fails", "rework");
    request.note = Some("补充验收证据".into());
    store.connection().unwrap().execute_batch("CREATE TRIGGER reject_rework BEFORE INSERT ON host_queue_jobs BEGIN SELECT RAISE(ABORT,'storage unavailable'); END;").unwrap();
    assert!(dispatch::rework(&store, &file, &request).is_err());
    let retained = get_on(&store.connection().unwrap(), &started.id).unwrap();
    assert_eq!(retained.stage.as_deref(), Some("review"));
    assert_eq!(retained.run_id, review.run_id);
    assert_eq!(retained.revision, review.revision);
    assert!(retained.reviews.is_empty());
    assert_eq!(
        store
            .connection()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM host_queue", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn legacy_document_defaults_project_without_inventing_execution_link() {
    let (_dir, store) = store();
    let item = submit(&store, ready_proposal("legacy"), source()).unwrap();
    let mut legacy = serde_json::to_value(&item).unwrap();
    for key in [
        "stage",
        "order",
        "clarificationRequired",
        "clarificationNote",
        "recordedStage",
        "recordedEvidence",
        "reviews",
        "executionWaiting",
        "executionLinked",
        "controlPending",
    ] {
        legacy.as_object_mut().unwrap().remove(key);
    }
    legacy["source"]["sessionId"] = json!("ordinary-source-session");
    store
        .connection()
        .unwrap()
        .execute(
            "UPDATE task_inbox SET document=?2 WHERE id=?1",
            params![item.id, legacy.to_string()],
        )
        .unwrap();
    let loaded = get_on(&store.connection().unwrap(), &item.id).unwrap();
    assert_eq!(loaded.stage.as_deref(), Some("ready"));
    assert!(loaded.session_id.is_none());
    assert!(loaded.run_id.is_none());
    assert!(!loaded.execution_linked);
}
#[test]
fn concurrent_submission_has_one_item() {
    let (_dir, store) = store();
    let handles = (0..8)
        .map(|_| {
            let s = store.clone();
            std::thread::spawn(move || submit(&s, proposal("same"), source()).unwrap().id)
        })
        .collect::<Vec<_>>();
    let ids = handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect::<std::collections::HashSet<_>>();
    assert_eq!(ids.len(), 1);
    assert_eq!(list(&store, None, 0, 50).unwrap().total, 1);
}
#[test]
fn concurrent_edit_and_clear_cannot_overwrite() {
    let (_dir, store) = store();
    let first = submit(&store, proposal("edit"), source()).unwrap();
    let mut draft = first.draft.clone();
    draft.note = "已补充".into();
    let edited = update(&store, &first.id, 1, "edit", Some(draft)).unwrap();
    assert_eq!(edited.draft.note, "已补充");
    assert_eq!(edited.original.as_ref().unwrap().note, "");
    assert!(update(&store, &first.id, 1, "dismiss", None).is_err());
    assert_eq!(
        get_on(&store.connection().unwrap(), &first.id)
            .unwrap()
            .state,
        "pending"
    );
}

fn launch_fixture(dir: &Directory) -> std::path::PathBuf {
    if !dir.path().join(".git").exists() {
        let git = crate::host_team::workcopy::git;
        git(dir.path(), &["init", "-q"]).unwrap();
        std::fs::write(dir.path().join(".gitignore"), "*\n!.gitignore\n!baseline.txt\n").unwrap();
        std::fs::write(dir.path().join("baseline.txt"), "original baseline").unwrap();
        git(dir.path(), &["add", ".gitignore", "baseline.txt"]).unwrap();
        git(dir.path(), &["commit", "-qm", "baseline"]).unwrap();
    }
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../packages/protocol/fixtures/single-turn-preparation-v1.json"
    ))
    .unwrap();
    let mut snapshot = fixture["samples"][0]["input"]["configuration"].clone();
    snapshot["version"] = json!(1);
    snapshot["sessions"] = json!([]);
    snapshot["plugins"] = json!([]);
    snapshot["hostEventCursor"] = json!(0);
    snapshot["hostSessionRevision"] = json!(0);
    snapshot["workspaces"][0]["path"] = json!(dir.path().to_string_lossy());
    let file = dir.path().join("workspace.json");
    crate::storage::save(&file, &snapshot).unwrap();
    file
}
#[test]
fn acceptance_atomically_creates_one_session_and_one_native_job() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let item = submit(&store, proposal("start"), source()).unwrap();
    let mut draft = item.draft.clone();
    draft.workspace_id = "project".into();
    draft.note = "用户批准的补充".into();
    let (started, events) = dispatch::start(
        &store,
        &file,
        &item.id,
        item.revision,
        draft.clone(),
        |_| unreachable!(),
    )
    .unwrap();
    assert_eq!(started.state, "started");
    assert!(events.iter().any(|e| e.kind == "session.changed"));
    crate::data_paths::run_artifacts(
        dir.path(),
        started.session_id.as_ref().unwrap(),
        started.run_id.as_ref().unwrap(),
    )
    .unwrap();
    let (repeated, replay) = dispatch::start(
        &store,
        &file,
        &item.id,
        item.revision,
        draft,
        |_| unreachable!(),
    )
    .unwrap();
    assert_eq!(repeated.session_id, started.session_id);
    assert!(replay.is_empty());
    let snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    assert_eq!(snapshot["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(
        store
            .connection()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM host_queue_jobs", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert!(update(&store, &item.id, started.revision, "dismiss", None).is_err());
}
#[test]
fn rejected_native_admission_rolls_back_item_and_conversation() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let item = submit(&store, proposal("rollback"), source()).unwrap();
    let mut draft = item.draft.clone();
    draft.workspace_id = "project".into();
    store.connection().unwrap().execute_batch("CREATE TRIGGER reject_inbox_job BEFORE INSERT ON host_queue_jobs BEGIN SELECT RAISE(ABORT,'disk unavailable'); END;").unwrap();
    assert!(dispatch::start(&store, &file, &item.id, 1, draft, |_| unreachable!()).is_err());
    assert_eq!(
        get_on(&store.connection().unwrap(), &item.id)
            .unwrap()
            .state,
        "pending"
    );
    let snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    assert!(snapshot["sessions"].as_array().unwrap().is_empty());
    assert_eq!(
        store
            .connection()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM host_queue", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn deletion_and_archival_commit_together_and_rollback_together() {
    let (dir, store) = store();
    let (file, started) = started_fixture(&dir, &store, "archive-delete");
    let request = action(&started, "archive-delete", "delete");
    board::pause_for_control(&store, &request).unwrap();
    let snapshot = crate::host_snapshot::load_compact(&file, &store).unwrap();
    let db = store.connection().unwrap();
    db.execute_batch("CREATE TRIGGER reject_delete BEFORE DELETE ON task_inbox BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
    assert!(board::apply_with_snapshot(&store, &request, Some(&snapshot)).is_err());
    assert!(get_on(&db, &started.id).is_ok());
    let recovered = crate::host_snapshot::load_compact(&file, &store).unwrap();
    assert!(recovered["sessions"][0]["archivedAt"].is_null());
    db.execute_batch("DROP TRIGGER reject_delete;").unwrap();
    let (_, events) = board::apply_with_snapshot(&store, &request, Some(&snapshot)).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, "session.changed");
    assert!(get_on(&db, &started.id).is_err());
    let recovered = crate::host_snapshot::load_compact(&file, &store).unwrap();
    let session = recovered["sessions"].as_array().unwrap().iter().find(|s| s["id"] == started.session_id.as_ref().unwrap().as_str()).unwrap();
    assert!(session["archivedAt"].as_u64().unwrap() > 0);
    assert!(board::apply_with_snapshot(&store, &request, Some(&recovered)).unwrap().1.is_empty());
}

#[test]
fn task_deletion_keeps_a_host_change_published_after_its_snapshot_was_read() {
    let (dir, store) = store();
    let (file, started) = started_fixture(&dir, &store, "delete-with-new-project");
    let request = action(&started, "delete-with-new-project", "delete");
    board::pause_for_control(&store, &request).unwrap();
    let snapshot = crate::host_snapshot::load_compact(&file, &store).unwrap();
    let db = store.connection().unwrap();
    let tx = write_transaction(&db).unwrap();
    crate::host_sessions::commit_change(&tx, "another-project", "source", &snapshot,
        crate::host_sessions::Change {
            collection: crate::host_sessions::Collection::Workspaces,
            id: "another-project".into(),
            value: json!({"id":"another-project","name":"同时创建的项目"}),
        },
    ).unwrap();
    tx.commit().unwrap();

    let (_, events) = board::apply_latest(&store, &request, Some(snapshot)).unwrap();
    assert_eq!(events[0].kind, "session.changed");
    assert!(get_on(&db, &started.id).is_err());
    let saved = crate::host_snapshot::load_compact(&file, &store).unwrap();
    assert!(saved["sessions"][0]["archivedAt"].is_number());
    assert!(saved["workspaces"].as_array().unwrap().iter().any(|p| p["id"] == "another-project"));
}

#[test]
fn native_model_and_reasoning_are_preserved_in_task_admission() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut proposal = ready_proposal("model-choice");
    proposal.draft.workspace_id = "project".into();
    proposal.draft.native_model = Some("gpt-5.4".into());
    proposal.draft.reasoning_effort = Some("high".into());
    let item = submit(&store, proposal, source()).unwrap();
    dispatch::start(&store, &file, &item.id, item.revision, item.draft, |_| unreachable!()).unwrap();
    let raw: String = store.connection().unwrap().query_row("SELECT document FROM host_queue_jobs LIMIT 1", [], |r| r.get(0)).unwrap();
    let job: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(job["request"]["nativeModel"], "gpt-5.4");
    assert_eq!(job["request"]["reasoningEffort"], "high");
}

#[test]
fn supplementary_inputs_survive_storage_and_reach_first_continue_and_rework_turns() {
    let (dir, store) = store();
    let project = Directory(dir.path().join("project"));
    std::fs::create_dir_all(project.path()).unwrap();
    let file = launch_fixture(&project);
    let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    let file = dir.path().join("workspace.json");
    snapshot.as_object_mut().unwrap().remove("libraryRoot");
    snapshot["resources"] = json!([
        {"id":"selected-skill","kind":"skill","name":"任务验收技能","path":dir.path().join(".lumo/skills/qa/SKILL.md"),"content":"TASK_SELECTED_SKILL_BODY","enabled":false},
        {"id":"selected-mcp","kind":"mcp","name":"任务 MCP","path":dir.path().join(".lumo/mcp/qa.json"),"content":"{\"mcpServers\":{\"task-qa\":{\"command\":\"fixture-only\"}}}","enabled":false}
    ]);
    crate::storage::save(&file, &snapshot).unwrap();
    let mut bytes = std::io::Cursor::new(vec![]);
    image::DynamicImage::new_rgb8(4, 4).write_to(&mut bytes, image::ImageFormat::Png).unwrap();
    let picture = crate::attachments::save(dir.path(), "task.png", bytes.get_ref()).unwrap();
    let document = crate::attachments::save(dir.path(), "notes.txt", b"TASK_FILE_CONTENT").unwrap();
    let mut proposal = ready_proposal("supplementary-inputs");
    proposal.draft.workspace_id = "project".into();
    proposal.draft.note = r#"TASK_SUPPLEMENTARY_NOTE [@ id="resource:selected-skill" label="任务验收技能"]"#.into();
    proposal.draft.mention_ids = vec!["resource:selected-skill".into(), "resource:selected-mcp".into()];
    proposal.draft.attachments = vec![picture.clone(), document];
    let pending = submit(&store, proposal, source()).unwrap();
    let reopened = HostStore::open(dir.path()).unwrap();
    let restored = get_on(&reopened.connection().unwrap(), &pending.id).unwrap();
    assert_eq!(restored.draft.attachments.len(), 2);
    assert_eq!(restored.draft.mention_ids, pending.draft.mention_ids);
    assert!(list(&store, None, 0, 30).unwrap().items[0].draft.attachments.is_empty());
    let (started, _) = dispatch::start(&store, &file, &restored.id, restored.revision, restored.draft.clone(), |_| unreachable!()).unwrap();
    let assert_job = |run: &str| {
        let rows: Vec<String> = store.connection().unwrap().prepare("SELECT document FROM host_queue_jobs").unwrap()
            .query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect();
        let job = rows.iter().map(|raw| serde_json::from_str::<Value>(raw).unwrap()).find(|job| job["request"]["runId"] == run).unwrap();
        assert!(job["request"]["instructions"].as_str().unwrap().contains("TASK_SELECTED_SKILL_BODY"));
        assert!(job["request"]["mcpServers"].as_array().unwrap().iter().any(|server| server["name"] == "task-qa"));
        assert_eq!(job["request"]["attachments"][0]["path"], picture.path);
        assert_eq!(job["request"]["attachments"].as_array().unwrap().len(), 2);
        assert!(job["request"]["prompt"].as_str().unwrap().contains("TASK_SUPPLEMENTARY_NOTE"));
        assert!(job["request"]["prompt"].as_str().unwrap().contains("@任务验收技能"));
        assert!(!job["request"]["prompt"].as_str().unwrap().contains("[@ id="));
    };
    assert_job(started.run_id.as_ref().unwrap());
    complete_queue(&store, &started);
    let review = get_on(&store.connection().unwrap(), &started.id).unwrap();
    let mut change = action(&review, "supplementary-rework", "rework");
    change.note = Some("继续检查附件内容".into());
    let (reworked, _) = dispatch::rework(&store, &file, &change).unwrap();
    assert_job(reworked.run_id.as_ref().unwrap());
    store.connection().unwrap().execute("UPDATE host_queue SET status='cancelled' WHERE session_id=?1", [reworked.session_id.as_ref().unwrap()]).unwrap();
    store.connection().unwrap().execute("UPDATE host_queue_jobs SET state='cancelled' WHERE message_id IN (SELECT message_id FROM host_queue WHERE session_id=?1)", [reworked.session_id.as_ref().unwrap()]).unwrap();
    let ready = get_on(&store.connection().unwrap(), &started.id).unwrap();
    assert_eq!(ready.stage.as_deref(), Some("ready"));
    let (continued, _) = dispatch::start(&store, &file, &ready.id, ready.revision, ready.draft.clone(), |_| unreachable!()).unwrap();
    assert_job(continued.run_id.as_ref().unwrap());
}

#[test]
fn independent_tasks_use_selected_shared_resources_without_a_saved_library_root() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    snapshot.as_object_mut().unwrap().remove("libraryRoot");
    snapshot["resources"] = json!([
        {"id":"shared-skill","kind":"skill","name":"Shared Skill","path":dir.path().join("skills/qa/SKILL.md"),"content":"SHARED_SKILL_BODY","enabled":false},
        {"id":"shared-rule","kind":"rule","name":"Shared Rule","path":dir.path().join("rules/qa.md"),"content":"SHARED_RULE_BODY","enabled":false},
        {"id":"shared-mcp","kind":"mcp","name":"Shared MCP","path":dir.path().join("mcp/qa.json"),"content":"{\"mcpServers\":{\"shared-qa\":{\"command\":\"fixture-only\"}}}","enabled":false},
        {"id":"shared-knowledge","kind":"knowledge","name":"Shared Knowledge","path":dir.path().join("knowledge/qa"),"content":"","enabled":false}
    ]);
    crate::storage::save(&file, &snapshot).unwrap();
    let mut proposal = ready_proposal("independent-shared-inputs");
    proposal.draft.mention_ids = ["shared-skill", "shared-rule", "shared-mcp", "shared-knowledge"]
        .iter().map(|id| format!("resource:{id}")).collect();
    let pending = submit(&store, proposal, source()).unwrap();
    let (started, _) = dispatch::start(&store, &file, &pending.id, pending.revision, pending.draft.clone(), |_| Ok(dir.path().to_string_lossy().into_owned())).unwrap();
    let raw: String = store.connection().unwrap().query_row("SELECT document FROM host_queue_jobs LIMIT 1", [], |row| row.get(0)).unwrap();
    let job: Value = serde_json::from_str(&raw).unwrap();
    let instructions = job["request"]["instructions"].as_str().unwrap();
    assert!(instructions.contains("SHARED_SKILL_BODY") && instructions.contains("SHARED_RULE_BODY"));
    assert!(job["request"]["mcpServers"].as_array().unwrap().iter().any(|server| server["name"] == "shared-qa"));
    assert_eq!(job["request"]["knowledgePaths"], json!([dir.path().join("knowledge/qa")]));
    assert_eq!(started.stage.as_deref(), Some("running"));
    let snapshot = crate::host_snapshot::load_compact(&file, &store).unwrap();
    assert!(snapshot.get("libraryRoot").is_none());
}

#[test]
fn supplementary_inputs_reject_limits_missing_files_and_references_from_another_project() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut proposal = ready_proposal("invalid-inputs");
    proposal.draft.workspace_id = "project".into();
    let attachment = crate::attachments::save(dir.path(), "notes.txt", b"task input").unwrap();
    proposal.draft.attachments = vec![attachment.clone(); 13];
    assert!(submit(&store, proposal, source()).unwrap_err().contains("最多 12"));
    let mut proposal = ready_proposal("missing-input");
    proposal.draft.workspace_id = "project".into();
    proposal.draft.attachments = vec![attachment.clone()];
    let pending = submit(&store, proposal, source()).unwrap();
    std::fs::remove_file(&attachment.path).unwrap();
    assert!(dispatch::start(&store, &file, &pending.id, pending.revision, pending.draft.clone(), |_| unreachable!()).unwrap_err().contains("附件已丢失"));
    let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    snapshot["resources"] = json!([{"id":"foreign-skill","kind":"skill","path":"/another-project/.lumo/skills/foreign/SKILL.md"}]);
    crate::storage::save(&file, &snapshot).unwrap();
    let mut draft = pending.draft;
    draft.attachments.clear();
    draft.mention_ids = vec!["resource:foreign-skill".into()];
    assert!(dispatch::start(&store, &file, &pending.id, pending.revision, draft, |_| unreachable!()).unwrap_err().contains("不属于执行项目"));
    assert_eq!(get_on(&store.connection().unwrap(), &pending.id).unwrap().state, "pending");
    let count: i64 = store.connection().unwrap().query_row("SELECT COUNT(*) FROM host_queue_jobs", [], |row| row.get(0)).unwrap();
    assert_eq!(count, 0);
    let legacy: Draft = serde_json::from_value(json!({"title":"旧任务","instruction":"继续工作"})).unwrap();
    assert!(legacy.mention_ids.is_empty() && legacy.attachments.is_empty());
}


#[test]
fn failed_delete_preparation_releases_only_its_control_owner() {
    let (_dir, store) = store();
    let item = submit(&store, ready_proposal("delete-retry"), source()).unwrap();
    let failed = action(&item, "failed-delete-preparation", "delete");
    board::pause_for_control(&store, &failed).unwrap();
    assert_eq!(get_on(&store.connection().unwrap(), &item.id).unwrap().control_pending.as_deref(), Some(failed.command_id.as_str()));

    board::release_failed_control(&store, &failed).unwrap();
    let latest = get_on(&store.connection().unwrap(), &item.id).unwrap();
    assert!(latest.control_pending.is_none());
    let status: String = store.connection().unwrap().query_row("SELECT status FROM host_commands WHERE command_id=?1", [&failed.command_id], |row| row.get(0)).unwrap();
    assert_eq!(status, "failed");

    let retry = action(&latest, "retry-delete-preparation", "delete");
    board::pause_for_control(&store, &retry).unwrap();
    board::release_failed_control(&store, &failed).unwrap();
    assert_eq!(get_on(&store.connection().unwrap(), &item.id).unwrap().control_pending.as_deref(), Some(retry.command_id.as_str()));
}

#[test]
fn automation_dependencies_are_versioned_and_cycles_are_rejected() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let a = submit(&store, ready_proposal("dep-a"), source()).unwrap();
    let b = submit(&store, ready_proposal("dep-b"), source()).unwrap();
    let mut draft = b.draft.clone();
    draft.automation = Some(automation::Policy { dependencies: vec![a.id.clone()], ..Default::default() });
    let b = update(&store, &b.id, b.revision, "policy", Some(draft)).unwrap();
    assert_eq!(get_on(&store.connection().unwrap(), &b.id).unwrap().management.waiting_reason.as_deref(), Some("等待前置任务验收"));
    let mut draft = a.draft.clone(); draft.automation = Some(automation::Policy { dependencies: vec![b.id.clone()], ..Default::default() });
    assert!(update(&store, &a.id, a.revision, "policy", Some(draft)).unwrap_err().contains("循环"));
    automation::manage_on(&store, &file, &action(&b, "archive-dependency", "archive")).unwrap();
    assert!(automation::manage_on(&store, &file, &action(&b, "stale-pause", "pause-auto")).is_err());
}

#[test]
fn archive_and_dismiss_exclude_tasks_until_restore() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    automation::save_settings(&store, automation::Settings { enabled: true, ..Default::default() }).unwrap();
    let db = store.connection().unwrap();
    let mut proposal = ready_proposal("archive-auto");
    proposal.draft.automation = Some(automation::Policy { enabled: true, ..Default::default() });
    let item = submit(&store, proposal, source()).unwrap();
    let original = serde_json::to_value(&item.draft.automation).unwrap();
    let request = action(&item, "archive-auto", "archive");
    let archived = automation::manage_on(&store, &file, &request).unwrap();
    assert!(archived.management.archived_at.is_some());
    assert!(!automation::automatic_dispatch_allowed_on(&db, &archived).unwrap());
    assert_eq!(automation::manage_on(&store, &file, &request).unwrap().revision, archived.revision);
    let restored = automation::manage_on(&store, &file, &action(&archived, "restore-auto", "unarchive")).unwrap();
    assert!(restored.management.archived_at.is_none());
    assert!(automation::automatic_dispatch_allowed_on(&db, &restored).unwrap());
    let cleared = update(&store, &restored.id, restored.revision, "dismiss", None).unwrap();
    assert!(!automation::automatic_dispatch_allowed_on(&db, &cleared).unwrap());
    let recovered = update(&store, &cleared.id, cleared.revision, "restore", None).unwrap();
    assert!(automation::automatic_dispatch_allowed_on(&db, &recovered).unwrap());
    for task in [archived, restored, cleared, recovered] {
        assert_eq!(serde_json::to_value(&task.draft.automation).unwrap(), original);
    }
}

#[test]
fn isolated_worktree_retains_code_and_bundle_without_changing_original() {
    let (dir, store) = store(); let (file, mut item) = started_fixture(&dir, &store, "saved-worktree");
    let workspace = item.management.workspace.clone().unwrap();
    assert_ne!(std::path::Path::new(&workspace.path), dir.path());
    std::fs::write(std::path::Path::new(&workspace.path).join("baseline.txt"), "task changed").unwrap();
    complete_queue(&store, &item);
    item = get_on(&store.connection().unwrap(), &item.id).unwrap();
    workspace::checkpoint(&file, &mut item).unwrap();
    assert_eq!(std::fs::read_to_string(dir.path().join("baseline.txt")).unwrap(), "original baseline");
    let commit = item.management.workspace.as_ref().unwrap().retained_commit.clone().unwrap();
    assert!(std::path::Path::new(&workspace.output_root).join(format!("task-source-{commit}.bundle")).is_file());
    item.stage = Some("done".into());
    workspace::release(&file, &mut item).unwrap();
    assert!(!std::path::Path::new(&workspace.path).exists());
    assert_eq!(crate::host_team::workcopy::git(dir.path(), &["show", &format!("{commit}:baseline.txt")]).unwrap(), "task changed");
}

#[test]
fn worktree_cleanup_refuses_unsaved_ignored_files_and_foreign_manifests() {
    let (dir, store) = store(); let (file, mut item) = started_fixture(&dir, &store, "guard-cleanup");
    complete_queue(&store, &item);
    item = get_on(&store.connection().unwrap(), &item.id).unwrap(); item.stage = Some("done".into());
    let work = item.management.workspace.clone().unwrap(); let path = std::path::Path::new(&work.path);
    std::fs::write(path.join("ignored-unique.txt"), "do not lose").unwrap();
    assert!(workspace::release(&file, &mut item).unwrap_err().contains("忽略")); assert!(path.exists());
    std::fs::write(path.parent().unwrap().join("manifest.json"), "{}").unwrap();
    assert!(workspace::release(&file, &mut item).unwrap_err().contains("清单")); assert!(path.exists());
}

#[test]
fn ordinary_workspace_cannot_lose_files_outside_the_artifacts_folder() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let mut item = submit(&store, ready_proposal("ordinary"), source()).unwrap();
    item.session_id = Some("ordinary-session".into()); item.run_id = Some("ordinary-run".into());
    let work = workspace::prepare(&file, &item, "", "ordinary-session").unwrap();
    std::fs::write(std::path::Path::new(&work.path).join("important.txt"), "unique work").unwrap();
    item.management.workspace = Some(work.clone()); item.stage = Some("done".into());
    workspace::release(&file, &mut item).unwrap();
    assert_eq!(std::fs::read_to_string(std::path::Path::new(&work.output_root).join("workspace/ordinary-run/important.txt")).unwrap(), "unique work");
    assert!(!std::path::Path::new(&work.path).exists());
}

fn custom_directory() -> Directory {
    let dir = Directory(std::env::temp_dir().join(format!("lumo-custom-space-{}", uuid::Uuid::new_v4())));
    std::fs::create_dir_all(dir.path()).unwrap();
    dir
}

#[test]
fn reviewed_custom_path_is_the_actual_execution_directory_and_survives_delete_cleanup() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let custom = custom_directory();
    let path = custom.path().join("新任务 with spaces");
    let item = submit(&store, ready_proposal("custom-reviewed"), source()).unwrap();
    let mut draft = item.draft.clone();
    draft.workspace_path = path.to_string_lossy().into();
    let (mut started, _) = dispatch::start(&store, &file, &item.id, item.revision, draft, |_| Ok("unused".into())).unwrap();
    let workspace = started.management.workspace.clone().unwrap();
    assert!(workspace.custom);
    assert_eq!(std::path::Path::new(&workspace.path), dunce::canonicalize(&path).unwrap());
    assert_eq!(started.draft.workspace_path, path.to_string_lossy());
    let snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    assert_eq!(snapshot["sessions"][0]["directory"], workspace.path);
    std::fs::write(path.join("keep.txt"), "unique user work").unwrap();
    complete_queue(&store, &started); started.stage = Some("done".into());
    assert!(workspace::release(&file, &mut started).unwrap_err().contains("用户管理"));
    workspace::before_delete(&file, &mut started, &[]).unwrap();
    assert_eq!(std::fs::read_to_string(path.join("keep.txt")).unwrap(), "unique user work");
    let saved = std::path::Path::new(&workspace.output_root).join("workspace").join(started.run_id.as_ref().unwrap()).join("keep.txt");
    assert_eq!(std::fs::read_to_string(saved).unwrap(), "unique user work");
}

#[test]
fn existing_custom_directory_and_its_files_are_reused_without_replacement() {
    let (dir, store) = store(); let file = launch_fixture(&dir); let custom = custom_directory();
    std::fs::write(custom.path().join("existing.txt"), "original user file").unwrap();
    let mut item = submit(&store, ready_proposal("custom-existing"), source()).unwrap();
    item.draft.workspace_path = custom.path().to_string_lossy().into();
    let workspace = workspace::prepare(&file, &item, "", "custom-existing-session").unwrap();
    item.management.workspace = Some(workspace.clone());
    assert_eq!(workspace::prepare(&file, &item, "", "custom-existing-session").unwrap().path, workspace.path);
    assert_eq!(std::fs::read_to_string(custom.path().join("existing.txt")).unwrap(), "original user file");
    item.draft.workspace_path = custom.path().join("different").to_string_lossy().into();
    assert!(workspace::prepare(&file, &item, "", "custom-existing-session").unwrap_err().contains("归属"));
}

#[test]
fn selected_project_folders_execute_directly_and_keep_files_when_deleted() {
    for mode in ["empty", "existing", "unborn-git"] {
        let (dir, store) = store();
        let file = launch_fixture(&dir);
        let parent = custom_directory();
        let selected = parent.path().join("用户目录 with spaces");
        std::fs::create_dir(&selected).unwrap();
        if mode == "existing" {
            std::fs::write(selected.join("original.txt"), "existing user content").unwrap();
        }
        if mode == "unborn-git" {
            crate::host_team::workcopy::git(&selected, &["init", "-q"]).unwrap();
        }
        let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
        snapshot["workspaces"][0]["path"] = json!(selected.to_string_lossy());
        crate::storage::save(&file, &snapshot).unwrap();
        let item = submit(&store, ready_proposal(&format!("selected-folder-{mode}")), source()).unwrap();
        let mut draft = item.draft.clone();
        draft.workspace_id = snapshot["workspaces"][0]["id"].as_str().unwrap().into();
        draft.workspace_path = selected.to_string_lossy().into();
        let (mut started, _) = dispatch::start(&store, &file, &item.id, item.revision, draft, |_| Ok("unused".into())).unwrap();
        let work = started.management.workspace.clone().unwrap();
        assert!(work.custom);
        assert_eq!(work.kind, "directory");
        assert_eq!(std::path::Path::new(&work.path), dunce::canonicalize(&selected).unwrap());
        let saved = crate::host_snapshot::load(&file, &store).unwrap();
        assert_eq!(saved["sessions"][0]["directory"], work.path);
        std::fs::write(selected.join("output.txt"), "task result").unwrap();
        complete_queue(&store, &started);
        workspace::before_delete(&file, &mut started, &[]).unwrap();
        // A repeat checkpoint must remain bounded when the backup lives inside
        // the selected folder, and must never recursively copy itself.
        workspace::before_delete(&file, &mut started, &[]).unwrap();
        assert_eq!(std::fs::read_to_string(selected.join("output.txt")).unwrap(), "task result");
        if mode == "existing" {
            assert_eq!(std::fs::read_to_string(selected.join("original.txt")).unwrap(), "existing user content");
        }
        let backup = std::path::Path::new(&work.output_root).join("workspace").join(started.run_id.as_ref().unwrap());
        assert_eq!(std::fs::read_to_string(backup.join("output.txt")).unwrap(), "task result");
        let selected = dunce::canonicalize(&selected).unwrap();
        let relative_output = std::path::Path::new(&work.output_root).strip_prefix(&selected).unwrap();
        assert!(!backup.join(relative_output).exists());
    }
}

#[test]
fn ready_tasks_can_be_manually_moved_to_review_or_done_without_a_run() {
    let (_dir, store) = store();
    let review = submit(&store, ready_proposal("manual-review"), source()).unwrap();
    let done = submit(&store, ready_proposal("manual-done"), source()).unwrap();
    let review = board::apply(&store, &action(&review, "mark-review", "mark-review")).unwrap();
    assert_eq!(review.stage.as_deref(), Some("review"));
    let done = board::apply(&store, &action(&done, "mark-done", "mark-done")).unwrap();
    assert_eq!(done.stage.as_deref(), Some("done"));
    for item in [&review, &done] {
        assert_eq!(item.reviews.len(), 1);
        assert_eq!(item.reviews[0].verdict, "record");
        assert!(item.session_id.is_none() && item.run_id.is_none());
        assert!(item.recorded_evidence.is_none());
    }
    assert!(board::apply(&store, &action(&done, "mark-again", "mark-review")).is_err());
    let accepted = board::apply(&store, &action(&review, "accept-manual-review", "accept")).unwrap();
    assert_eq!(accepted.stage.as_deref(), Some("done"));
    let db = store.connection().unwrap();
    assert_eq!(db.query_row("SELECT COUNT(*) FROM host_queue", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn deleting_a_task_keeps_other_activity_in_its_project() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut proposal = ready_proposal("delete-from-busy-project");
    proposal.draft.workspace_id = "project".into();
    let item = submit(&store, proposal, source()).unwrap();
    let (mut started, _) = dispatch::start(&store, &file, &item.id, item.revision, item.draft, |_| unreachable!()).unwrap();
    complete_queue(&store, &started);
    store.claim("unrelated-run", "other-session", "agent.run", &json!({})).unwrap();
    store.transition("unrelated-run", "running", &Value::Null).unwrap();
    let path = dir.path().to_str().unwrap();
    let lease = crate::checkpoints::activity::terminal(path, "other-session").unwrap().unwrap();
    assert!(crate::checkpoints::activity::cleanup(path).is_err());

    workspace::before_delete(&file, &mut started, &[]).unwrap();
    board::apply(&store, &action(&started, "delete-busy-project", "delete")).unwrap();
    assert!(get_on(&store.connection().unwrap(), &started.id).is_err());
    assert_eq!(store.get("unrelated-run").unwrap().unwrap().status, "running");
    assert_eq!(std::fs::read_to_string(dir.path().join("baseline.txt")).unwrap(), "original baseline");
    lease.complete().unwrap();
}

#[cfg(unix)]
#[test]
fn deleting_a_project_task_leaves_already_persisted_artifacts_in_place() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let mut proposal = ready_proposal("delete-with-large-artifact");
    proposal.draft.workspace_id = "project".into();
    let item = submit(&store, proposal, source()).unwrap();
    let (mut started, _) = dispatch::start(
        &store, &file, &item.id, item.revision, item.draft, |_| unreachable!(),
    ).unwrap();
    complete_queue(&store, &started);
    let work = started.management.workspace.as_ref().unwrap();
    assert_eq!(work.kind, "project");
    let session = started.session_id.as_deref().unwrap();
    let artifacts = crate::data_paths::artifacts(std::path::Path::new(&work.path), session).unwrap();
    assert_eq!(artifacts, std::path::Path::new(&work.output_root));
    let artifact = artifacts.join("retained.bin");
    let bytes = 512 * 1024 * 1024 + 1;
    std::fs::File::create(&artifact).unwrap().set_len(bytes).unwrap();

    workspace::before_delete(&file, &mut started, &[]).unwrap();
    board::apply(&store, &action(&started, "delete-with-large-artifact", "delete")).unwrap();
    assert_eq!(artifact.metadata().unwrap().len(), bytes);
}

#[cfg(unix)]
#[test]
fn deleting_a_task_in_a_busy_non_git_directory_only_saves_session_artifacts() {
    let (dir, store) = store();
    let file = launch_fixture(&dir);
    let custom = custom_directory();
    let mut proposal = ready_proposal("delete-shared-directory");
    proposal.draft.workspace_path = custom.path().to_string_lossy().into_owned();
    let item = submit(&store, proposal, source()).unwrap();
    let (mut started, _) = dispatch::start(
        &store, &file, &item.id, item.revision, item.draft, |_| Ok("unused".into()),
    ).unwrap();
    complete_queue(&store, &started);
    let work = started.management.workspace.as_ref().unwrap();
    assert_eq!(work.kind, "directory");
    let path = std::path::Path::new(&work.path);
    assert!(crate::checkpoints::activity::cleanup(&work.path).unwrap().is_none());
    let unrelated = path.join("other-session");
    std::fs::create_dir(&unrelated).unwrap();
    let bytes = 512 * 1024 * 1024 + 1;
    std::fs::File::create(unrelated.join("active.bin")).unwrap().set_len(bytes).unwrap();
    let artifacts = crate::data_paths::artifacts(path, started.session_id.as_deref().unwrap()).unwrap();
    std::fs::write(artifacts.join("report.md"), "task delivery").unwrap();
    let output = std::path::PathBuf::from(&work.output_root);

    workspace::before_delete(&file, &mut started, std::slice::from_ref(&unrelated)).unwrap();
    assert!(!output.join("workspace").exists());
    let error = workspace::before_delete(&file, &mut started.clone(), &[]).unwrap_err();
    assert!(error.contains("成果超过 512 MB"), "{error}");
    board::apply(&store, &action(&started, "delete-shared-directory", "delete")).unwrap();
    assert_eq!(std::fs::read_to_string(output.join("report.md")).unwrap(), "task delivery");
    assert_eq!(unrelated.join("active.bin").metadata().unwrap().len(), bytes);
}

#[test]
fn multiple_projects_reach_native_scope_and_default_to_existing_directories() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let second = custom_directory();
    std::fs::write(second.path().join("original.txt"), "second original").unwrap();
    let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    snapshot["workspaces"].as_array_mut().unwrap().push(json!({"id":"second","name":"第二项目","path":second.path()}));
    snapshot["resources"] = json!([{"id":"second-rule","name":"第二项目规则","kind":"rule","path":second.path().join(".lumo/rules/rule.md"),"enabled":true,"content":"SECOND_PROJECT_RULE"}]);
    crate::storage::save(&file, &snapshot).unwrap();
    let mut proposal = ready_proposal("multi-direct");
    proposal.draft.workspace_id = "project".into();
    proposal.draft.workspace_ids = vec!["project".into(), "second".into()];
    proposal.draft.mention_ids = vec!["resource:second-rule".into()];
    let pending = submit(&store, proposal, source()).unwrap();
    let (mut started, _) = dispatch::start(&store, &file, &pending.id, pending.revision, pending.draft.clone(), |_| unreachable!()).unwrap();
    let work = started.management.workspace.as_ref().unwrap();
    assert_eq!(work.kind, "project"); assert_eq!(work.additional[0].kind, "project");
    assert_eq!(std::path::Path::new(&work.path), dunce::canonicalize(dir.path()).unwrap());
    let raw: String = store.connection().unwrap().query_row("SELECT document FROM host_queue_jobs LIMIT 1", [], |row| row.get(0)).unwrap();
    let job: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(job["request"]["additionalDirectories"][0], dunce::canonicalize(second.path()).unwrap().to_string_lossy().as_ref());
    assert!(job["request"]["instructions"].as_str().unwrap().contains("SECOND_PROJECT_RULE"));
    let saved = crate::host_snapshot::load(&file, &store).unwrap();
    let session = &saved["sessions"][0];
    assert_eq!(session["projectDirectories"].as_array().unwrap().len(), 2);
    assert!(crate::file_access::write_path(&saved, session["id"].as_str(), "", second.path().join("new.txt").to_str().unwrap()).is_ok());
    let outside = custom_directory();
    assert!(crate::file_access::write_path(&saved, session["id"].as_str(), "", outside.path().join("new.txt").to_str().unwrap()).is_err());
    complete_queue(&store, &started);
    workspace::before_delete(&file, &mut started, &[]).unwrap();
    assert_eq!(std::fs::read_to_string(second.path().join("original.txt")).unwrap(), "second original");
    assert_eq!(std::fs::read_to_string(dir.path().join("baseline.txt")).unwrap(), "original baseline");
}

#[test]
fn explicit_multiple_worktrees_keep_originals_and_restore_all_project_files() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let second = custom_directory(); launch_fixture(&second);
    let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    snapshot["workspaces"].as_array_mut().unwrap().push(json!({"id":"second","name":"第二项目","path":second.path()}));
    crate::storage::save(&file, &snapshot).unwrap();
    let mut proposal = ready_proposal("multi-worktree");
    proposal.draft.workspace_id = "project".into();
    proposal.draft.workspace_ids = vec!["project".into(), "second".into()];
    proposal.draft.workspace_mode = Some("worktree".into());
    let pending = submit(&store, proposal, source()).unwrap();
    let (mut started, _) = dispatch::start(&store, &file, &pending.id, pending.revision, pending.draft.clone(), |_| unreachable!()).unwrap();
    let work = started.management.workspace.as_ref().unwrap().clone();
    let saved = crate::host_snapshot::load(&file, &store).unwrap();
    let editable = crate::file_access::write_path(&saved, started.session_id.as_deref(), "", "baseline.txt").unwrap();
    assert_eq!(editable, std::path::Path::new(&work.path).join("baseline.txt").canonicalize().unwrap());
    for (index, work) in std::iter::once(&work).chain(work.additional.iter()).enumerate() {
        assert_eq!(work.kind, "worktree"); assert!(!work.custom);
        std::fs::write(std::path::Path::new(&work.path).join("baseline.txt"), format!("project result {index}")).unwrap();
    }
    complete_queue(&store, &started); started.stage = Some("done".into());
    workspace::release(&file, &mut started).unwrap();
    assert!(!std::path::Path::new(&work.path).exists());
    assert!(!std::path::Path::new(&work.additional[0].path).exists());
    assert_eq!(std::fs::read_to_string(dir.path().join("baseline.txt")).unwrap(), "original baseline");
    assert_eq!(std::fs::read_to_string(second.path().join("baseline.txt")).unwrap(), "original baseline");
    let projects = projects::resolve(&snapshot, &started.draft).unwrap();
    let restored = projects::prepare(&file, &started, &projects, started.session_id.as_deref().unwrap()).unwrap();
    for (index, work) in std::iter::once(&restored).chain(restored.additional.iter()).enumerate() {
        assert_eq!(std::fs::read_to_string(std::path::Path::new(&work.path).join("baseline.txt")).unwrap(), format!("project result {index}"));
    }
}

#[test]
fn custom_project_worktree_is_created_at_requested_empty_directory_and_never_removed() {
    let (dir, store) = store(); let file = launch_fixture(&dir); let custom = custom_directory();
    let mut item = submit(&store, ready_proposal("custom-project"), source()).unwrap();
    item.draft.workspace_path = custom.path().to_string_lossy().into();
    let workspace = workspace::prepare(&file, &item, dir.path().to_str().unwrap(), "custom-project-session").unwrap();
    assert!(workspace.custom); assert_eq!(workspace.kind, "worktree");
    assert_eq!(std::fs::read_to_string(custom.path().join("baseline.txt")).unwrap(), "original baseline");
    item.management.workspace = Some(workspace.clone());
    item.session_id = Some("custom-project-session".into()); item.run_id = Some("custom-project-run".into()); item.stage = Some("done".into());
    std::fs::write(custom.path().join("baseline.txt"), "task output").unwrap();
    workspace::before_delete(&file, &mut item, &[]).unwrap();
    assert!(custom.path().is_dir());
    assert!(item.management.workspace.as_ref().unwrap().retained_commit.is_some());
    assert_eq!(std::fs::read_to_string(dir.path().join("baseline.txt")).unwrap(), "original baseline");
}

#[test]
fn custom_project_accepts_its_existing_repository_without_switching_branch_or_index() {
    let (dir, store) = store(); let custom = custom_directory();
    let project_file = launch_fixture(&custom);
    let file = dir.path().join("workspace.json"); std::fs::copy(project_file, &file).unwrap();
    let git = crate::host_team::workcopy::git;
    let branch = git(custom.path(), &["symbolic-ref", "HEAD"]).unwrap();
    std::fs::write(custom.path().join("baseline.txt"), "already edited").unwrap();
    let status = git(custom.path(), &["status", "--porcelain"]).unwrap();
    let mut item = submit(&store, ready_proposal("custom-original"), source()).unwrap();
    item.draft.workspace_path = custom.path().to_string_lossy().into();
    let workspace = workspace::prepare(&file, &item, custom.path().to_str().unwrap(), "custom-original-session").unwrap();
    assert_eq!(workspace.kind, "worktree");
    assert_eq!(git(custom.path(), &["symbolic-ref", "HEAD"]).unwrap(), branch);
    assert_eq!(git(custom.path(), &["status", "--porcelain"]).unwrap(), status);
    item.draft.workspace_mode = Some("worktree".into());
    item.id = "cannot-isolate-in-original".into();
    assert!(workspace::prepare(&file, &item, custom.path().to_str().unwrap(), "invalid-isolation").unwrap_err().contains("不能使用项目原目录"));
    item.draft.workspace_mode = None;
    let unrelated = custom_directory(); launch_fixture(&unrelated);
    item.id = "different-project-task".into();
    assert!(workspace::prepare(&file, &item, unrelated.path().to_str().unwrap(), "unrelated-session").unwrap_err().contains("不属于"));
}

#[test]
fn custom_directory_validation_and_missing_directory_recovery_preserve_user_ownership() {
    let (dir, store) = store(); let file = launch_fixture(&dir); let custom = custom_directory();
    for value in ["relative/path", "/tmp/../elsewhere", "/tmp/bad\nname"] {
        assert!(workspace::validate_path(value).is_err());
    }
    let mut item = submit(&store, ready_proposal("custom-missing"), source()).unwrap();
    item.draft.workspace_path = dir.path().to_string_lossy().into();
    assert!(workspace::prepare(&file, &item, "", "custom-missing-session").unwrap_err().contains("应用数据"));
    item.draft.workspace_path = custom.path().join("work").to_string_lossy().into();
    let workspace = workspace::prepare(&file, &item, "", "custom-missing-session").unwrap();
    item.management.workspace = Some(workspace.clone()); item.session_id = Some("custom-missing-session".into());
    std::fs::remove_dir(&workspace.path).unwrap();
    assert!(workspace::recover(&file, &item).unwrap_err().contains("不会自动重建"));
    assert!(workspace::prepare(&file, &item, "", "custom-missing-session").unwrap_err().contains("未创建替代"));
    assert!(workspace::before_delete(&file, &mut item, &[]).unwrap_err().contains("恢复并保存"));
    assert!(!std::path::Path::new(&workspace.path).exists());
}

#[test]
fn shared_and_nested_custom_directories_execute_alongside_an_active_task() {
    let (dir, store) = store(); let custom = custom_directory();
    let file = launch_fixture(&dir);
    let mut a = submit(&store, ready_proposal("shared-a"), source()).unwrap();
    a.draft.workspace_path = custom.path().to_string_lossy().into();
    let (a, _) = dispatch::start(&store, &file, &a.id, a.revision, a.draft.clone(), |_| Ok("unused".into())).unwrap();
    store.claim("shared-custom-active", a.session_id.as_deref().unwrap(), "agent.run", &json!({})).unwrap();
    store.transition("shared-custom-active", "running", &Value::Null).unwrap();
    let db = store.connection().unwrap();
    for path in [custom.path().to_path_buf(), custom.path().join("new/nested")] {
        let mut b = submit(&store, ready_proposal(&format!("shared-b-{}", uuid::Uuid::new_v4())), source()).unwrap();
        b.draft.workspace_path = path.to_string_lossy().into();
        automation::capacity_on(&db, &b, &automation::Settings::default()).unwrap();
        let (started, _) = dispatch::start(&store, &file, &b.id, b.revision, b.draft.clone(), |_| Ok("unused".into())).unwrap();
        assert_eq!(std::path::Path::new(&started.management.workspace.unwrap().path), dunce::canonicalize(path).unwrap());
        assert!(automation::can_claim_on(&db, started.session_id.as_deref().unwrap()).unwrap());
    }
}

#[cfg(unix)]
#[test]
fn custom_directory_symlinks_cannot_redirect_an_owned_manifest() {
    let (dir, store) = store(); let file = launch_fixture(&dir); let custom = custom_directory();
    let mut item = submit(&store, ready_proposal("custom-symlink"), source()).unwrap();
    let path = custom.path().join("work"); item.draft.workspace_path = path.to_string_lossy().into();
    let workspace = workspace::prepare(&file, &item, "", "custom-link-session").unwrap();
    item.management.workspace = Some(workspace); item.session_id = Some("custom-link-session".into());
    std::fs::remove_dir(&path).unwrap();
    std::os::unix::fs::symlink(custom.path(), &path).unwrap();
    assert!(workspace::checkpoint(&file, &mut item).unwrap_err().contains("符号链接"));
    assert!(custom.path().is_dir());
}

#[test]
fn external_proposal_flags_cannot_override_the_global_switch() {
    let (_dir, store) = store();
    let mut proposal = ready_proposal("external-auto");
    proposal.draft.automation = Some(automation::Policy { enabled: true, ..Default::default() });
    let mut external = source(); external.kind = "plugin".into();
    let task = submit(&store, proposal, external).unwrap();
    let db = store.connection().unwrap();
    assert!(!automation::automatic_dispatch_allowed_on(&db, &task).unwrap());
    automation::save_settings(&store, automation::Settings { enabled: true, ..Default::default() }).unwrap();
    assert!(automation::automatic_dispatch_allowed_on(&db, &task).unwrap());
}

#[test]
fn tool_proposals_persist_explicit_stages_and_preserve_the_legacy_receipt() {
    let (_dir, store) = store();
    let mut plugin = source();
    plugin.kind = "plugin".into();
    let create = |key: &str, stage, evidence: Option<&str>| {
        let mut source = plugin.clone();
        source.evidence = evidence.map(str::to_owned);
        submit_with_stage(&store, ready_proposal(key), source, stage, None)
    };

    let original = submit(&store, ready_proposal("legacy"), plugin.clone()).unwrap();
    assert_eq!(create("legacy", None, None).unwrap().id, original.id);
    assert!(create("legacy", Some(InitialStage::Ready), None).is_err());

    let clarify = create("clarify", Some(InitialStage::Clarify), None).unwrap();
    assert_eq!(clarify.stage.as_deref(), Some("clarify"));
    assert!(clarify.clarification_required);
    let ready = create("ready", Some(InitialStage::Ready), None).unwrap();
    assert_eq!(ready.stage.as_deref(), Some("ready"));
    assert_eq!(ready.state, "pending");
    assert!(ready.run_id.is_none());
    assert!(submit_with_stage(
        &store, proposal("missing"), plugin.clone(), Some(InitialStage::Ready), None,
    ).is_err());
    assert!(create("no-evidence", Some(InitialStage::Review), Some(" ")).is_err());

    let evidence = "导入结果已保存在报告中";
    let review = create("delivery", Some(InitialStage::Review), Some(evidence)).unwrap();
    assert_eq!(review.stage.as_deref(), Some("review"));
    assert_eq!(review.source.kind, "plugin");
    assert!(review.session_id.is_none() && review.run_id.is_none());
    let accepted = board::apply(&store, &action(&review, "accept-delivery", "accept")).unwrap();
    let replay = create("delivery", Some(InitialStage::Review), Some(evidence)).unwrap();
    assert_eq!(accepted.id, replay.id);
    assert_eq!(replay.stage.as_deref(), Some("done"));
    assert!(create("delivery", Some(InitialStage::Review), Some("不同的成果")).is_err());

    let imported = create("completed", Some(InitialStage::Done), Some(evidence)).unwrap();
    assert_eq!(imported.stage.as_deref(), Some("done"));
    assert_eq!(imported.recorded_evidence.as_deref(), Some(evidence));
    assert_eq!(imported.reviews.len(), 1);
    assert_eq!(imported.reviews[0].verdict, "record");
    assert_eq!(list(&store, None, 0, 10).unwrap().total, 5);
}

#[test]
fn generated_task_permissions_preserve_existing_proposal_and_deletion_receipts() {
    let (_dir, store) = store();
    let mut source = source();
    source.kind = "schedule".into();
    let legacy = submit(&store, ready_proposal("old-proposal"), source.clone()).unwrap();
    let create = |key: &str, title: &str| {
        let mut proposal = ready_proposal(key);
        proposal.draft.title = title.into();
        proposal.draft.permission_mode = "default".into();
        submit_with_stage(&store, proposal, source.clone(), None, Some("ask"))
    };
    let title = &legacy.draft.title;
    let replay = create("old-proposal", title).unwrap();
    assert_eq!(replay.id, legacy.id);
    assert_eq!(replay.draft.permission_mode, "ask");
    assert!(create("old-proposal", "不同的任务").unwrap_err().contains("不同内容"));

    let generated = create("new-proposal", title).unwrap();
    assert_eq!(generated.draft.permission_mode, "default");
    assert_eq!(create("new-proposal", title).unwrap().id, generated.id);

    board::apply(&store, &action(&legacy, "delete-old", "delete")).unwrap();
    assert!(create("old-proposal", title).unwrap_err().contains("已被永久删除"));
}

#[test]
fn externally_running_tasks_can_record_a_delivery_without_starting_a_run() {
    let (_dir, store) = store();
    let mut plugin = source();
    plugin.kind = "plugin".into();
    let create = |evidence: Option<&str>| {
        let mut source = plugin.clone();
        source.evidence = evidence.map(str::to_owned);
        submit_with_stage(&store, ready_proposal("track"), source, Some(InitialStage::Running), None)
    };
    assert!(create(None).is_err());
    assert_eq!(list(&store, None, 0, 10).unwrap().total, 0);

    let running = create(Some("外部运行 #17 正在同步")).unwrap();
    assert_eq!(running.state, "pending");
    assert_eq!(running.stage.as_deref(), Some("running"));
    assert!(running.session_id.is_none() && running.run_id.is_none() && !running.execution_linked);
    assert!(running.reviews.is_empty());
    assert!(board::apply(&store, &action(&running, "stop", "stop")).is_err());
    let mut review = action(&running, "delivery", "record-review");
    assert!(board::apply(&store, &review).is_err());
    review.note = Some("外部运行 #17 的交付报告".into());
    let submitted = board::apply(&store, &review).unwrap();
    assert_eq!(submitted.stage.as_deref(), Some("review"));
    assert_eq!(submitted.reviews[0].verdict, "record");
    assert_eq!(board::apply(&store, &review).unwrap().revision, submitted.revision);
    let replay = create(Some("外部运行 #17 正在同步")).unwrap();
    assert_eq!(replay.id, running.id);
    assert_eq!(replay.recorded_evidence, review.note);
    assert_eq!(replay.stage.as_deref(), Some("review"));

    let db = store.connection().unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM host_queue", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn restart_never_replays_an_unconfirmed_approval_delivery() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let mut item = submit(&store, ready_proposal("approval-recover"), source()).unwrap();
    item.management.resumed_approval = Some("old-request".into());
    write_on(&store.connection().unwrap(), &item).unwrap();
    store.connection().unwrap().execute("INSERT INTO task_automation_answers VALUES('run','old-request','{}','sending')", []).unwrap();
    automation::recover_answers(&store).unwrap();
    let db = store.connection().unwrap();
    let item = get_on(&db, &item.id).unwrap();
    assert!(item.management.resumed_approval.is_none());
    assert!(item.management.error.as_deref().unwrap().contains("旧授权不会重放"));
    automation::save_settings(&store, automation::Settings { enabled: true, ..Default::default() }).unwrap();
    assert!(!automation::automatic_dispatch_allowed_on(&db, &item).unwrap());
    assert!(automation::manage_on(&store, &file, &action(&submit(&store, ready_proposal("other"), source()).unwrap(), "bad", "unknown")).is_err());
}

#[test]
fn deferred_approvals_preserve_the_first_decision_and_roll_back_stale_requests() {
    let (dir, store) = store();
    let (_file, started) = started_fixture(&dir, &store, "deferred-answer");
    let db = store.connection().unwrap();
    let run = started.run_id.as_deref().unwrap();
    db.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES(?1,?2,'agent.run','fixture','running',1,1)", params![run, started.session_id]).unwrap();
    for request in ["approve", "stale"] {
        db.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES(?1,?2,'agent.approval',?3,1)", params![run,started.session_id,json!({"id":request,"schedulerSuspended":true}).to_string()]).unwrap();
    }
    let decision = |allow| {
        serde_json::from_value::<automation::Answer>(json!({
            "allow":allow,"answer":"保留审批内容","screenCapture":true
        }))
        .unwrap()
    };
    assert!(automation::save_answer(&store, &started.id, run, "approve", decision(true)).unwrap());
    assert!(automation::save_answer(&store, &started.id, run, "approve", decision(true)).unwrap());
    assert!(
        automation::save_answer(&store, &started.id, run, "approve", decision(false))
            .unwrap_err()
            .contains("已有处理决定")
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM task_automation_answers", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    let saved = get_on(&db, &started.id).unwrap();
    assert_eq!(
        saved.management.resumed_approval.as_deref(),
        Some("approve")
    );
    let raw: String = db
        .query_row("SELECT document FROM task_automation_answers", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&raw).unwrap()["screenCapture"],
        true
    );

    db.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES(?1,?2,'agent.approval_resolved','{\"id\":\"stale\"}',2)", params![run,started.session_id]).unwrap();
    assert!(
        automation::save_answer(&store, &started.id, run, "stale", decision(true))
            .unwrap_err()
            .contains("已处理")
    );
    // Even a valid approval cannot be attached to a different task.
    let other = submit(&store, ready_proposal("different-task"), source()).unwrap();
    assert!(
        automation::save_answer(&store, &other.id, run, "approve", decision(true))
            .unwrap_err()
            .contains("运行已更新")
    );
    assert_eq!(get_on(&db, &other.id).unwrap().revision, other.revision);
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM task_automation_answers", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    automation::recover_answers(&store).unwrap();
    let saved = get_on(&db, &started.id).unwrap();
    assert!(saved.management.resumed_approval.is_none());
    assert_eq!(
        db.query_row("SELECT state FROM task_automation_answers", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "interrupted"
    );
}

#[cfg(windows)]
#[test]
fn desktop_only_zcode_is_an_automatic_role_candidate() {
    // The child gets isolated Windows installation roots without changing other tests' environment.
    if std::env::var_os("LUMO_ZCODE_ROLE_TEST").is_none() {
        let scratch = crate::data_paths::scratch(&format!("zcode-role-{}", uuid::Uuid::new_v4()))
            .unwrap();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "task_inbox::tests::desktop_only_zcode_is_an_automatic_role_candidate",
                "--nocapture",
            ])
            .env("LUMO_ZCODE_ROLE_TEST", "1")
            .env("LOCALAPPDATA", scratch.path())
            .env_remove("ProgramFiles")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&child.stdout);
        assert!(
            child.status.success() && stdout.contains("1 passed"),
            "{stdout}{}",
            String::from_utf8_lossy(&child.stderr)
        );
        return;
    }

    let local = std::path::PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap());
    let root = local.join("Programs/ZCode");
    let path = std::env::join_paths([&root]).unwrap();
    let path = path.to_str().unwrap();
    let mut snapshot = json!({
        "agents": [{
            "id": "zcode", "name": "ZCode", "protocol": "zcode",
            "command": "zcode", "args": ["app-server"]
        }],
        "roles": [{"id": "writer", "name": "文档专家", "agentId": "zcode", "identity": "写文档"}]
    });
    assert!(roles::automatic_candidates(&snapshot, path).is_empty());

    std::fs::create_dir_all(root.join("resources/glm")).unwrap();
    std::fs::create_dir_all(root.join("resources/config/provider")).unwrap();
    for name in ["ZCode.exe", "resources/app.asar", "resources/glm/zcode.cjs"] {
        std::fs::write(root.join(name), "").unwrap();
    }
    std::fs::write(
        root.join("resources/glm/.node-bundle-meta.json"),
        json!({"runtime": "electron-node", "entry": "zcode.cjs", "platform": "win32-x64"})
            .to_string(),
    )
    .unwrap();
    assert!(roles::automatic_candidates(&snapshot, path).is_empty());

    std::fs::write(root.join("resources/config/provider/zcode-builtin.json"), "{}").unwrap();
    assert_eq!(
        roles::automatic_candidates(&snapshot, path),
        vec![json!({"id": "writer", "name": "文档专家", "responsibilities": "写文档"})]
    );

    snapshot["agents"][0]["args"] = json!(["app-server", "--custom"]);
    assert!(roles::automatic_candidates(&snapshot, path).is_empty());
}

#[cfg(target_os = "macos")]
#[test]
fn macos_desktop_zcode_can_be_selected_without_a_cli() {
    use std::{os::unix::fs::PermissionsExt, path::PathBuf};

    // Use a separate home so the check never launches the developer's ZCode.
    const FIXTURE_HOME: &str = "LUMO_ZCODE_MACOS_TEST_HOME";
    if std::env::var_os(FIXTURE_HOME).is_none() {
        let scratch = crate::data_paths::scratch(&format!("zcode-role-{}", uuid::Uuid::new_v4()))
            .unwrap();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "task_inbox::tests::macos_desktop_zcode_can_be_selected_without_a_cli",
                "--nocapture",
            ])
            .env(FIXTURE_HOME, scratch.path())
            .env("HOME", scratch.path())
            .output()
            .unwrap();
        std::fs::remove_dir_all(scratch.path()).unwrap();
        let stdout = String::from_utf8_lossy(&child.stdout);
        assert!(
            child.status.success() && stdout.contains("1 passed"),
            "{stdout}{}",
            String::from_utf8_lossy(&child.stderr)
        );
        return;
    }

    let home = PathBuf::from(std::env::var_os(FIXTURE_HOME).unwrap());
    let root = home.join("Applications/ZCode.app/Contents");
    let exe = root.join("MacOS/ZCode");
    let resources = root.join("Resources");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    std::fs::create_dir_all(resources.join("glm")).unwrap();
    std::fs::create_dir_all(resources.join("config/provider")).unwrap();
    std::fs::write(&exe, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
    for name in ["app.asar", "glm/zcode.cjs", "config/provider/zcode-builtin.json"] {
        std::fs::write(resources.join(name), "{}").unwrap();
    }
    std::fs::write(
        resources.join("glm/.node-bundle-meta.json"),
        json!({"runtime": "electron-node", "entry": "zcode.cjs", "platform": "darwin-arm64"})
            .to_string(),
    )
    .unwrap();

    let mut snapshot = json!({
        "agents": [{
            "id": "zcode", "name": "ZCode", "protocol": "zcode",
            "command": "zcode", "args": ["app-server"]
        }],
        "roles": [{"id": "writer", "name": "文档专家", "agentId": "zcode", "identity": "写文档"}]
    });
    let path = home.to_str().unwrap();
    assert!(crate::resolve_command("zcode", path).is_none());
    let mut agent: crate::types::Agent =
        serde_json::from_value(snapshot["agents"][0].clone()).unwrap();
    crate::zcode_desktop::prepare(&mut agent).unwrap();
    assert_eq!(PathBuf::from(agent.command), dunce::canonicalize(exe).unwrap());
    assert_eq!(
        roles::automatic_candidates(&snapshot, path),
        vec![json!({"id": "writer", "name": "文档专家", "responsibilities": "写文档"})]
    );
    snapshot["agents"][0]["args"] = json!(["app-server", "--custom"]);
    assert!(roles::automatic_candidates(&snapshot, path).is_empty());
}

#[test]
fn selected_role_reaches_actual_executor_model_and_instructions() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let mut snapshot = crate::host_snapshot::load(&file, &store).unwrap();
    snapshot["roles"] = json!([{"id":"writer","name":"文档专家","identity":"ROLE_SPECIALIST_INSTRUCTIONS","agentId":"codex","profileId":"","nativeModel":"specialist-model","configurationVersion":4}]);
    crate::storage::save(&file, &snapshot).unwrap();
    let mut item = submit(&store, ready_proposal("role-executor"), source()).unwrap();
    item.management.role = Some(roles::Choice { id: Some("writer".into()), name: "old".into(), version: 1, reason: "指定".into() });
    item.management.role_policy = "specified:writer".into();
    item.draft.native_model = Some("direct-model".into());
    item.draft.automation = Some(automation::Policy {
        role_mode: "specified".into(),
        role_id: Some("writer".into()),
        ..Default::default()
    });
    write_on(&store.connection().unwrap(), &item).unwrap();
    let (started, _) = dispatch::start(&store, &file, &item.id, item.revision, item.draft.clone(), |session| { let path = dir.path().join("chats").join(session); std::fs::create_dir_all(&path).unwrap(); Ok(path.to_string_lossy().into()) }).unwrap();
    assert_eq!(started.management.role.as_ref().unwrap().version, 4);
    let queued_job = |task: &Item| -> Value {
        let raw: String = store.connection().unwrap().query_row(
            "SELECT document FROM host_queue_jobs WHERE json_extract(document,'$.request.runId')=?1",
            [task.run_id.as_deref()],
            |row| row.get(0),
        ).unwrap();
        serde_json::from_str(&raw).unwrap()
    };
    let job = queued_job(&started);
    assert_eq!(job["request"]["nativeModel"], "specialist-model");
    assert!(job["request"]["instructions"].as_str().unwrap().contains("ROLE_SPECIALIST_INSTRUCTIONS"));

    complete_queue(&store, &started);
    let delivered = get_on(&store.connection().unwrap(), &started.id).unwrap();
    let mut draft = delivered.draft.clone();
    draft.automation = Some(automation::Policy { role_mode: "direct".into(), ..Default::default() });
    let updated = update(&store, &delivered.id, delivered.revision, "policy", Some(draft)).unwrap();
    assert_eq!(updated.management.role_policy, "specified:writer");
    assert_eq!(updated.management.role.as_ref().unwrap().version, 4);

    let mut request = action(&updated, "direct-rework", "rework");
    request.note = Some("由所选执行器复核".into());
    let (next, _) = dispatch::rework(&store, &file, &request).unwrap();
    assert!(next.management.role.is_none());
    let job = queued_job(&next);
    assert_eq!(job["request"]["nativeModel"], "direct-model");
    assert!(!job["request"]["instructions"].as_str().unwrap().contains("ROLE_SPECIALIST_INSTRUCTIONS"));
}

#[test]
fn direct_role_policy_clears_previous_role_selection_and_mentions() {
    let (_dir, store) = store();
    let mut item = submit(&store, ready_proposal("direct-role-policy"), source()).unwrap();
    item.management.role = Some(roles::Choice { id: Some("writer".into()), name: "文档专家".into(), version: 1, reason: "之前选择".into() });
    let mut draft = item.draft.clone();
    draft.automation = Some(automation::Policy { role_mode: "direct".into(), ..Default::default() });
    draft.mention_ids = vec!["writer".into(), "resource:notes".into()];
    let snapshot = json!({"roles":[{"id":"writer"}]});

    roles::apply(&snapshot, &mut item, &mut draft, false).unwrap();

    assert!(item.management.role.is_none());
    assert!(item.management.role_policy.is_empty());
    assert_eq!(draft.mention_ids, vec!["resource:notes"]);
}

#[test]
fn saving_direct_role_policy_clears_persisted_role() {
    let (_dir, store) = store();
    for action in ["policy", "edit", "ready"] {
        let mut item = submit(&store, ready_proposal(action), source()).unwrap();
        item.management.role = Some(roles::Choice { id: Some("writer".into()), name: "文档专家".into(), version: 1, reason: "之前选择".into() });
        item.management.role_policy = "specified:writer".into();
        item.draft.mention_ids = vec!["writer".into(), "resource:notes".into()];
        write_on(&store.connection().unwrap(), &item).unwrap();
        let mut draft = item.draft.clone();
        draft.automation = Some(automation::Policy { role_mode: "direct".into(), ..Default::default() });

        let updated = update(&store, &item.id, item.revision, action, Some(draft)).unwrap();
        assert!(updated.management.role.is_none(), "{action}");
        assert!(updated.management.role_policy.is_empty());
        assert_eq!(updated.draft.mention_ids, vec!["resource:notes"]);
    }
}

#[test]
fn new_conversation_runs_get_current_rules_even_when_projection_already_points_at_them() {
    let (dir, store) = store(); let (_file, started) = started_fixture(&dir, &store, "conversation-policy");
    complete_queue(&store, &started);
    let config = automation::Settings { rules: "LATEST_TASK_RULE".into(), ..Default::default() };
    let db = store.connection().unwrap();
    let mut delivered = get_on(&db, &started.id).unwrap();
    delivered.management.role = Some(roles::Choice { id: Some("writer".into()), ..Default::default() });
    delivered.management.role_policy = "specified:writer".into();
    delivered.draft.automation = Some(automation::Policy { role_mode: "direct".into(), ..Default::default() });
    write_on(&db, &delivered).unwrap();
    db.execute("INSERT INTO task_automation_settings VALUES(1,0,?1)", [serde_json::to_string(&config).unwrap()]).unwrap();
    let raw: String = db.query_row("SELECT document FROM host_queue_jobs LIMIT 1", [], |r| r.get(0)).unwrap();
    let value: Value = serde_json::from_str(&raw).unwrap();
    let mut request: crate::types::RunRequest = serde_json::from_value(value["request"].clone()).unwrap();
    request.run_id = "new-conversation-run".into(); request.instructions = "manual input".into();
    let time = host_store::now() + 1000;
    db.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES('new-conversation-run',?1,'agent.run','test','running',?2,?2)", params![started.session_id,time as i64]).unwrap();
    assert_eq!(get_on(&db, &started.id).unwrap().run_id.as_deref(), Some("new-conversation-run"));
    automation::guard_request(&store, &mut request).unwrap();
    assert!(request.instructions.contains("LATEST_TASK_RULE"));
    let after = get_on(&db, &started.id).unwrap();
    assert!(after.management.role.is_none());
    assert!(after.management.role_policy.is_empty());
    assert_eq!(after.management.rules_run.as_deref(), Some("new-conversation-run"));
    assert_eq!(after.management.attempt, 2);
    request.instructions = "manual input".into();
    automation::guard_request(&store, &mut request).unwrap();
    assert!(request.instructions.contains("LATEST_TASK_RULE"));
    assert_eq!(get_on(&db, &started.id).unwrap().management.attempt, 2);
    request.cwd = dir.path().to_string_lossy().into();
    assert!(automation::guard_request(&store, &mut request).is_err());
}

#[test]
fn cleanup_reconciles_a_removed_worktree_after_crash_without_losing_the_retained_commit() {
    let (dir, store) = store(); let (file, started) = started_fixture(&dir, &store, "cleanup-restart");
    complete_queue(&store, &started);
    let mut item = get_on(&store.connection().unwrap(), &started.id).unwrap();
    item = board::apply(&store, &action(&item, "accept-before-cleanup", "accept")).unwrap();
    let work = item.management.workspace.as_ref().unwrap().path.clone();
    std::fs::write(std::path::Path::new(&work).join("baseline.txt"), "retained across crash").unwrap();
    let mut captured = item.clone();
    workspace::release(&file, &mut captured).unwrap();
    let retained = captured.management.workspace.as_ref().unwrap().retained_commit.clone();
    item.management.workspace.as_mut().unwrap().status = "releasing".into();
    write_on(&store.connection().unwrap(), &item).unwrap();
    cleanup::recover(&store, &file).unwrap();
    let saved = get_on(&store.connection().unwrap(), &item.id).unwrap();
    assert_eq!(saved.management.workspace.as_ref().unwrap().status, "released");
    assert_eq!(saved.management.workspace.as_ref().unwrap().retained_commit, retained);
    let restored = automation::manage_on(&store, &file, &action(&saved, "restore-crash", "restore-workspace")).unwrap();
    assert_eq!(restored.management.workspace.as_ref().unwrap().status, "ready");
    assert_eq!(std::fs::read_to_string(std::path::Path::new(&work).join("baseline.txt")).unwrap(), "retained across crash");
    assert_eq!(serde_json::to_value(&restored.draft.automation).unwrap(), serde_json::to_value(&started.draft.automation).unwrap());
}

#[test]
fn a_missing_ordinary_workspace_is_not_silently_replaced_with_an_empty_directory() {
    let (dir, store) = store(); let file = launch_fixture(&dir);
    let mut item = submit(&store, ready_proposal("missing-ordinary"), source()).unwrap();
    item.session_id = Some("missing-session".into()); item.run_id = Some("missing-run".into());
    let work = workspace::prepare(&file, &item, "", "missing-session").unwrap();
    std::fs::remove_dir_all(&work.path).unwrap(); item.management.workspace = Some(work.clone());
    write_on(&store.connection().unwrap(), &item).unwrap();
    cleanup::recover(&store, &file).unwrap();
    let saved = get_on(&store.connection().unwrap(), &item.id).unwrap();
    assert_eq!(saved.management.workspace.as_ref().unwrap().status, "cleanup-error");
    assert!(!std::path::Path::new(&work.path).exists());
}


#[test]
fn only_confirmed_quiet_approval_waits_release_the_logical_execution_slot() {
    let (dir, store) = store(); let (_file, started) = started_fixture(&dir, &store, "suspension");
    automation::save_settings(&store, automation::Settings { concurrency: 1, ..Default::default() }).unwrap();
    let db = store.connection().unwrap();
    db.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES(?1,?2,'agent.run','fixture','running',1,1)", params![started.run_id, started.session_id]).unwrap();
    for (id, safe) in [("unsafe", false), ("safe", true)] {
        db.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES(?1,?2,'agent.approval',?3,1)", params![started.run_id,started.session_id,json!({"id":id,"schedulerSuspended":safe}).to_string()]).unwrap();
        assert_eq!(get_on(&db, &started.id).unwrap().management.waiting_suspended, safe);
    }
    let (_, other) = started_fixture(&dir, &store, "approval-slot-contender");
    db.execute("INSERT INTO task_automation_answers VALUES(?1,'safe','{}','pending')", [started.run_id.as_deref()]).unwrap();
    assert!(get_on(&db, &started.id).unwrap().management.waiting_suspended);
    assert!(automation::can_claim_on(&db, other.session_id.as_deref().unwrap()).unwrap());
    for state in ["sending", "resolved"] {
        db.execute("UPDATE task_automation_answers SET state=?1", [state]).unwrap();
        assert!(!get_on(&db, &started.id).unwrap().management.waiting_suspended);
        assert!(!automation::can_claim_on(&db, other.session_id.as_deref().unwrap()).unwrap());
    }
    db.execute("UPDATE task_automation_answers SET state='pending'", []).unwrap();
    db.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES(?1,?2,'agent.tool',?3,2)", params![started.run_id,started.session_id,json!({"id":"parallel-tool","status":"running"}).to_string()]).unwrap();
    let busy = get_on(&db, &started.id).unwrap();
    assert_eq!(busy.execution_waiting.as_deref(), Some("permission"));
    assert!(!busy.management.waiting_suspended);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn workspace_cleanup_keeps_the_site_while_a_registered_terminal_is_active() {
    let (dir, store) = store(); let (file, started) = started_fixture(&dir, &store, "active-terminal-cleanup");
    let workspace = started.management.workspace.as_ref().unwrap();
    let lease = crate::checkpoints::activity::terminal(&workspace.path, started.session_id.as_deref().unwrap()).unwrap().unwrap();
    complete_queue(&store, &started);
    let mut item = get_on(&store.connection().unwrap(), &started.id).unwrap(); item.stage = Some("done".into());
    assert!(workspace::release(&file, &mut item).unwrap_err().contains("活动"));
    assert!(std::path::Path::new(&workspace.path).is_dir());
    lease.complete().unwrap();
    workspace::release(&file, &mut item).unwrap();
    assert!(!std::path::Path::new(&workspace.path).exists());
}
