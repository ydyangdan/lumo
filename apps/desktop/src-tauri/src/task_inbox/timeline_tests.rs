use super::*;
use crate::task_inbox::tests::Directory;

struct Fixture(std::path::PathBuf, HostStore, Directory);

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("lumo-timeline-{}", uuid::Uuid::new_v4()));
        let cleanup = Directory(root.clone());
        let store = HostStore::open(&root).unwrap();
        crate::host_queue::schema(&store).unwrap();
        super::super::schema(&store).unwrap();
        Self(root, store, cleanup)
    }

    fn task(&self, key: &str) -> Item {
        let proposal = serde_json::from_value(json!({"idempotencyKey":key,"draft":{
            "title":"初始任务", "instruction":"核对交付", "agentId":"codex"
        }}))
        .unwrap();
        submit(
            &self.1,
            proposal,
            Source {
                kind: "manual".into(),
                id: "manual".into(),
                name: "手动添加".into(),
                event_id: key.into(),
                session_id: None,
                evidence: None,
            },
        )
        .unwrap()
    }
}

#[test]
fn dropping_fixture_removes_its_database_and_directory() {
    let fixture = Fixture::new();
    let root = fixture.0.clone();
    assert_eq!(fixture.2.path(), root.as_path());
    assert!(fixture.1.identity().is_file());
    drop(fixture);
    assert!(!root.try_exists().unwrap());
}

fn link_for_execution(fixture: &Fixture, mut task: Item, session: &str) -> Item {
    let db = fixture.1.connection().unwrap();
    let tx = write_transaction(&db).unwrap();
    super::super::connections::link_session_on(
        &tx,
        &json!({"sessions":[{"id":session,"mode":"single","agentId":"codex","permissionMode":"ask"}]}),
        &mut task,
        session,
    )
    .unwrap();
    write_on(&tx, &task).unwrap();
    tx.commit().unwrap();
    task
}

fn request(fixture: &Fixture, session: &str, run: &str) -> crate::types::RunRequest {
    serde_json::from_value(json!({
        "runId":run,"sessionId":session,"cwd":fixture.0,"prompt":"继续检查交付",
        "agent":{"id":"codex","name":"Codex","protocol":"codex","command":"codex","args":[]}
    }))
    .unwrap()
}

fn save_context_note(
    fixture: &Fixture,
    task: &Item,
    id: &str,
    text: &str,
    revision: Option<u64>,
    parent_id: Option<String>,
    attachments: Option<Vec<Attachment>>,
) -> Entry {
    save_note(
        &fixture.1,
        &fixture.0,
        &task.id,
        NoteInput {
            id: id.into(),
            revision,
            text: text.into(),
            mention_ids: None,
            attachments,
            parent_id,
        },
    )
    .unwrap()
}

fn finish_run(store: &HostStore, request: &crate::types::RunRequest, thread: &str, status: &str) {
    store
        .record_agent_events(&[
            crate::types::AgentEvent {
                run_id: request.run_id.clone(),
                session_id: request.session_id.clone(),
                kind: "session".into(),
                data: json!({"id":thread}),
            },
            crate::types::AgentEvent {
                run_id: request.run_id.clone(),
                session_id: request.session_id.clone(),
                kind: "done".into(),
                data: json!({"status":status}),
            },
        ])
        .unwrap();
}

#[test]
fn execution_context_uses_current_task_edits_replies_and_state_within_a_fixed_budget() {
    let fixture = Fixture::new();
    let task = link_for_execution(&fixture, fixture.task("context"), "own");
    let other = link_for_execution(&fixture, fixture.task("foreign"), "foreign");
    let original = save_context_note(&fixture, &task, "old", "旧说明已作废", None, None, None);
    for index in 0..7 {
        save_context_note(
            &fixture,
            &task,
            &format!("note-{index}"),
            &format!("旧细节-{index} {}", "早期记录".repeat(70)),
            None,
            None,
            None,
        );
    }
    save_context_note(
        &fixture,
        &other,
        "foreign",
        "排他任务标记",
        None,
        None,
        None,
    );
    let queued = request(&fixture, "own", "run-next");
    let prior = request(&fixture, "own", "run-before");
    fixture
        .1
        .claim("run-before", "own", "agent.run", &json!({}))
        .unwrap();
    finish_run(&fixture.1, &prior, "thread", "error");
    let mut updated = get_on(&fixture.1.connection().unwrap(), &task.id).unwrap();
    updated.draft.instruction = "更新后的任务目标：复查筛选与验收步骤".into();
    updated.reviews.push(Review {
        id: "review".into(),
        run_id: Some(prior.run_id.clone()),
        verdict: "rework".into(),
        note: "请补齐窄窗验收".into(),
        at: host_store::now(),
    });
    let db = fixture.1.connection().unwrap();
    let tx = write_transaction(&db).unwrap();
    write_on(&tx, &updated).unwrap();
    tx.commit().unwrap();
    // The turn was already constructed when these notes were saved.
    save_context_note(
        &fixture,
        &task,
        "old",
        "更新说明：移动端也需验证",
        Some(1),
        None,
        None,
    );
    let file =
        crate::attachments::save(&fixture.0, "验收清单.md", b"FILE_CONTENT_IS_NOT_PROMPT").unwrap();
    save_context_note(
        &fixture,
        &task,
        "reply",
        "请先验证窄窗并记录截图",
        None,
        Some(original.id),
        Some(vec![file.clone()]),
    );
    fixture
        .1
        .claim("run-next", "own", "agent.run", &json!({}))
        .unwrap();
    let summary = context::prepare(&fixture.1, &queued)
        .unwrap()
        .unwrap()
        .prompt
        .unwrap();
    for expected in [
        "执行中",
        "上一轮执行：失败",
        "请补齐窄窗验收",
        "任务信息变更：任务说明",
        "更新后的任务目标",
        "更新说明：移动端也需验证",
        "所回复的记录",
        "请先验证窄窗并记录截图",
        "验收清单.md",
    ] {
        assert!(summary.contains(expected), "{summary}");
    }
    assert!(summary.chars().count() <= 1600);
    for private in [
        "旧说明已作废",
        "旧细节-0",
        "排他任务标记",
        "FILE_CONTENT_IS_NOT_PROMPT",
        file.path.as_str(),
    ] {
        assert!(!summary.contains(private), "{summary}");
    }
    assert!(
        context::prepare(&fixture.1, &request(&fixture, "ordinary", "run-unrelated"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn unchanged_context_is_reused_only_in_the_same_successful_native_thread() {
    let fixture = Fixture::new();
    crate::checkpoints::schema(&fixture.1).unwrap();
    let task = link_for_execution(&fixture, fixture.task("dedup"), "own");
    save_context_note(&fixture, &task, "note", "先核对导出格式", None, None, None);

    let baseline = request(&fixture, "own", "baseline");
    fixture
        .1
        .claim("baseline", "own", "agent.run", &json!({}))
        .unwrap();
    finish_run(&fixture.1, &baseline, "thread", "completed");
    let initial = request(&fixture, "own", "recorded");
    fixture
        .1
        .claim("recorded", "own", "agent.run", &json!({}))
        .unwrap();
    let first = context::prepare(&fixture.1, &initial).unwrap().unwrap();
    assert!(first.prompt.unwrap().contains("先核对导出格式"));
    crate::checkpoints::context::record_with_key(&fixture.1, &initial, None, Some(&first.stamp))
        .unwrap();
    finish_run(&fixture.1, &initial, "thread", "completed");
    let mut resumed = request(&fixture, "own", "resumed");
    fixture
        .1
        .claim("resumed", "own", "agent.run", &json!({}))
        .unwrap();
    for other_thread in [None, Some("another-thread".into())] {
        resumed.resume_id = other_thread;
        assert!(context::prepare(&fixture.1, &resumed)
            .unwrap()
            .unwrap()
            .prompt
            .is_some());
    }
    resumed.resume_id = Some("thread".into());
    assert!(context::prepare(&fixture.1, &resumed)
        .unwrap()
        .unwrap()
        .prompt
        .is_none());

    save_context_note(
        &fixture,
        &task,
        "note",
        "导出已通过，接着核对目录",
        Some(1),
        None,
        None,
    );
    let changed = context::prepare(&fixture.1, &resumed)
        .unwrap()
        .unwrap()
        .prompt
        .unwrap();
    assert!(changed.contains("导出已通过，接着核对目录"));
    assert!(!changed.contains("先核对导出格式"));
    assert_eq!(
        crate::checkpoints::context::continuation_prompt(
            &fixture.1.connection().unwrap(),
            "recorded",
            "own"
        )
        .unwrap()
        .as_deref(),
        Some("继续检查交付"),
    );
}

#[test]
fn committed_changes_capture_content_and_stage_but_rejected_edits_leave_no_entry() {
    let fixture = Fixture::new();
    let store = &fixture.1;
    let task = fixture.task("change");
    let mut draft = task.draft.clone();
    draft.title = "更新任务".into();
    draft.instruction.clear();
    let updated = update(store, &task.id, task.revision, "edit", Some(draft)).unwrap();
    assert_eq!(updated.stage.as_deref(), Some("clarify"));
    assert!(update(store, &task.id, task.revision, "edit", Some(task.draft)).is_err());
    let page = read(store, &task.id, None).unwrap();
    assert_eq!(page.entries.len(), 2);
    assert!(page.entries.iter().any(|entry| matches!(&entry.detail, Detail::Change { fields }
        if fields.iter().any(|field| field.field == "title" && field.before.as_deref() == Some("初始任务") && field.after.as_deref() == Some("更新任务")))));
    assert!(page.entries.iter().any(
        |entry| matches!(&entry.detail, Detail::Stage { from, to, .. }
        if from == "ready" && to == "clarify")
    ));
}

#[test]
fn notes_survive_reopen_keep_their_time_and_handle_retries_and_conflicts() {
    let fixture = Fixture::new();
    let store = &fixture.1;
    let task = fixture.task("notes");
    let save = |revision, text: &str| {
        save_note(
            store,
            &fixture.0,
            &task.id,
            NoteInput {
                id: "update".into(),
                revision,
                text: text.into(),
                mention_ids: None,
                attachments: None,
                parent_id: None,
            },
        )
    };
    let created = save(None, "原始记录").unwrap();
    let retried = save(None, "原始记录").unwrap();
    assert_eq!(retried.at, created.at);
    let edited = save(Some(1), "补充了交付链接").unwrap();
    let retried_edit = save(Some(1), "补充了交付链接").unwrap();
    assert_eq!(edited.at, created.at);
    assert_eq!(retried_edit.at, created.at);
    assert!(save(Some(1), "旧窗口覆盖").is_err());
    assert!(save(Some(2), "  ").is_err());

    let reopened = HostStore::open(&fixture.0).unwrap();
    let page = read(&reopened, &task.id, None).unwrap();
    assert_eq!(page.entries.len(), 1);
    assert!(
        matches!(&page.entries[0].detail, Detail::Note { revision: 2, text, edited_at: Some(_), .. }
        if text == "补充了交付链接")
    );
    let current = get_on(&reopened.connection().unwrap(), &task.id).unwrap();
    assert_eq!(current.revision, task.revision);
    assert!(current.notes_updated_at.unwrap() as i64 > created.at);
    update(&reopened, &task.id, task.revision, "delete", None).unwrap();
    assert!(read(&reopened, &task.id, None).is_err());
    let remaining: i64 = reopened
        .connection()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM task_inbox_timeline WHERE task_id=?1",
            [&task.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0);
}

#[test]
fn rich_replies_follow_their_parent_page_and_keep_scoped_attachments() {
    let fixture = Fixture::new();
    let store = &fixture.1;
    let task = fixture.task("with-replies");
    let other = fixture.task("other-task");
    let input = |id: &str, parent: Option<&str>| NoteInput {
        id: id.into(),
        text: "记录内容".into(),
        revision: None,
        parent_id: parent.map(str::to_owned),
        mention_ids: None,
        attachments: None,
    };
    let save = |note: NoteInput| save_note(store, &fixture.0, &task.id, note);
    let parent = save(input("first", None)).unwrap();
    for index in 0..PAGE_SIZE {
        save(input(&format!("following-{index}"), None)).unwrap();
    }
    let file = crate::attachments::save(&fixture.0, "交付.md", b"accepted").unwrap();
    let mut reply = input("reply", Some(&parent.id));
    reply.text.clear();
    reply.mention_ids = Some(vec!["session:followup".into()]);
    reply.attachments = Some(vec![file.clone()]);
    let reply = save(reply).unwrap();
    let nested = save(input("nested", Some(&reply.id))).unwrap();
    let origin = save(input("origin-comment", Some("origin"))).unwrap();
    assert!(save_note(
        store,
        &fixture.0,
        &other.id,
        input("unrelated", Some(&parent.id))
    )
    .is_err());
    let page = read(store, &task.id, None).unwrap();
    assert_eq!(page.entries.len(), PAGE_SIZE);
    assert_eq!(
        page.replies
            .iter()
            .map(|entry| &entry.id)
            .collect::<Vec<_>>(),
        vec![&origin.id]
    );
    let page = read(store, &task.id, page.before).unwrap();
    assert_eq!(page.entries[0].id, parent.id);
    assert_eq!(
        page.replies
            .iter()
            .map(|entry| &entry.id)
            .collect::<Vec<_>>(),
        vec![&reply.id, &nested.id]
    );
    assert!(
        matches!(&page.replies[0].detail, Detail::Note { mention_ids, attachments, .. }
        if mention_ids == &["session:followup"] && attachments[0].id == file.id)
    );
    assert_eq!(
        attachment_page(store, &fixture.0, &task.id, &reply.id, &file.id, 0).unwrap()["data"],
        "YWNjZXB0ZWQ="
    );
    assert!(attachment_page(store, &fixture.0, &other.id, &reply.id, &file.id, 0).is_err());
    let mut forged = file;
    forged.path = fixture.0.join("host.sqlite").to_string_lossy().into();
    let mut invalid = input("forged", Some(&reply.id));
    invalid.attachments = Some(vec![forged]);
    assert!(save(invalid).is_err());
}

#[test]
fn timeline_pages_use_real_run_receipts_and_keep_only_the_adopted_earlier_turn() {
    let fixture = Fixture::new();
    let store = &fixture.1;
    let task = fixture.task("runs");
    let db = store.connection().unwrap();
    let run = |id: &str, session: &str, start: i64, status: &str| {
        db.execute(
        "INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at)
         VALUES(?1,?2,'agent.run','fixture',?3,?4,?4+1)", params![id,session,status,start],
    ).unwrap()
    };
    let at = host_store::now() as i64;
    run("unrelated-previous", "linked", at - 2, "succeeded");
    run("adopted", "linked", at - 1, "succeeded");
    let tx = write_transaction(&db).unwrap();
    let mut linked = task.clone();
    linked.state = "started".into();
    linked.session_id = Some("linked".into());
    linked.execution_linked = true;
    linked.updated_at = at as u64;
    linked.revision += 1;
    write_on(&tx, &linked).unwrap();
    tx.commit().unwrap();
    run("other-task", "another-session", at + 5, "failed");
    for index in 0..PAGE_SIZE + 2 {
        run(
            &format!("following-{index:02}"),
            "linked",
            at + 1,
            "succeeded",
        );
    }

    let first = read(store, &task.id, None).unwrap();
    assert_eq!(first.entries.len(), PAGE_SIZE);
    let second = read(store, &task.id, first.before).unwrap();
    assert!(second.before.is_none());
    let all = first
        .entries
        .into_iter()
        .chain(second.entries)
        .collect::<Vec<_>>();
    assert_eq!(all.len(), PAGE_SIZE + 4);
    assert_eq!(
        all.iter()
            .map(|entry| &entry.id)
            .collect::<std::collections::HashSet<_>>()
            .len(),
        all.len()
    );
    assert!(all.iter().any(|entry| entry.id == "run/adopted" && matches!(&entry.detail,
        Detail::Run { status, finished_at: Some(time), .. } if status == "succeeded" && *time == at as u64)));
    assert!(!all.iter().any(|entry| matches!(
        entry.id.as_str(),
        "run/unrelated-previous" | "run/other-task"
    )));
}

#[test]
fn execution_text_recovers_escaped_reference_labels_without_changing_legacy_text() {
    let text = r#"查看 [@ id="file:plan.md" label="计划&#93; &#34;草案&#34; &#38; 审查" escaped="true"] 和 [@ id="old" label="&#93;"]"#;
    assert_eq!(
        super::dispatch::display_text(text),
        "查看 @计划] \"草案\" & 审查 和 @&#93;"
    );
}
