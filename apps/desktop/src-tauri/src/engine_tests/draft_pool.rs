use super::*;
use std::path::Path;

fn request(root: &Path, protocol: &str) -> RunRequest {
    let fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/draft-pool-peer.mjs");
    serde_json::from_value(json!({
        "runId":"first", "sessionId":"", "action":"textDraft", "cwd":root,
        "prompt":"FIRST_SOURCE", "instructions":"Return a task draft", "permissionMode":"ask",
        "agent":{"id":format!("draft-pool-{protocol}"),"name":protocol,"command":"node","args":[fixture],"protocol":protocol,
        "env":{"LUMO_DRAFT_POOL_LOG":root.join(format!("{protocol}.jsonl")),"CODEX_HOME":root,"CLAUDE_CONFIG_DIR":root}}
    })).unwrap()
}
async fn draft(request: RunRequest) -> (String, Vec<AgentEvent>, Duration) {
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = events.clone();
    let (_stop, cancel) = watch::channel(false);
    let started = std::time::Instant::now();
    let text = text_draft_with_progress(
        request,
        std::env::var("PATH").unwrap(),
        Some(cancel),
        None,
        Some(Arc::new(move |event| observed.lock().unwrap().push(event))),
        true,
    )
    .await
    .unwrap();
    let output = events.lock().unwrap().clone();
    (text, output, started.elapsed())
}
fn connection(events: &[AgentEvent]) -> &Value {
    &events
        .iter()
        .find(|event| event.kind == "connection")
        .unwrap()
        .data
}
fn native_session(events: &[AgentEvent]) -> &Value {
    &events
        .iter()
        .find(|event| event.kind == "session")
        .unwrap()
        .data["id"]
}

#[tokio::test]
async fn acp_routes_session_events_to_the_requested_thread_during_reconnect() {
    let root = std::env::temp_dir().join(format!("lumo-acp-route-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let mut req = request(&root, "acp");
    req.action = None;
    req.session_id = "conversation".into();
    req.resume_id = Some("current".into());
    let (tx, mut events) = mpsc::unbounded_channel();
    let p = launch_with_sink(
        req,
        None,
        std::env::var("PATH").unwrap(),
        Arc::new(move |event| {
            let _ = tx.send(event);
        }),
    )
    .await
    .unwrap();

    // Initialization metadata can arrive before the reconnect RPC returns.
    for session in ["previous", "current"] {
        p.incoming(json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": { "sessionId": session, "update": {
                "sessionUpdate": "available_commands_update",
                "availableCommands": [{"name": session}]
            }}
        }))
        .await;
    }
    p.bind_native_thread("current").await.unwrap();
    for (id, session) in [(1, "previous"), (2, "current")] {
        p.incoming(json!({
            "jsonrpc": "2.0", "id": id, "method": "session/request_permission",
            "params": { "sessionId": session, "toolCall": {"title": "Preview"},
                "options": [{"kind": "reject_once", "optionId": "no"}] }
        }))
        .await;
    }
    let mut commands = Vec::new();
    let mut approvals = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event.kind.as_str() {
            "commands" => commands.push(event.data["commands"][0]["name"].clone()),
            "approval" => approvals.push(event.data["input"]["sessionId"].clone()),
            _ => {}
        }
    }
    let response = timeout(Duration::from_secs(5), async {
        loop {
            let log = std::fs::read_to_string(root.join("acp.jsonl")).unwrap_or_default();
            if let Some(entry) = log
                .lines()
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|entry| entry["response"]["id"] == 1)
            {
                return entry["response"]["result"]["outcome"]["outcome"].clone();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    p.stop_probe().await;
    let _ = std::fs::remove_dir_all(root);
    assert_eq!(
        (commands, approvals),
        (vec![json!("current")], vec![json!("current")])
    );
    assert_eq!(response.unwrap(), "cancelled");
}

#[tokio::test]
async fn draft_connections_deny_interactive_approval_and_unknown_client_tools() {
    let root = std::env::temp_dir().join(format!("lumo-draft-denial-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    for protocol in ["codex", "acp"] {
        let request = request(&root, protocol);
        let (tx, mut events) = mpsc::unbounded_channel();
        let p = launch_with_sink(
            request,
            None,
            std::env::var("PATH").unwrap(),
            Arc::new(move |event| {
                let _ = tx.send(event);
            }),
        )
        .await
        .unwrap();
        let method = if protocol == "codex" {
            "item/commandExecution/requestApproval"
        } else {
            "session/request_permission"
        };
        p.incoming(json!({"jsonrpc":"2.0","id":900,"method":method,"params":{"options":[{"kind":"reject_once","optionId":"denied"}]}})).await;
        p.incoming(json!({"jsonrpc":"2.0","id":901,"method":"fs/read_text_file","params":{"path":"/private"}})).await;
        timeout(Duration::from_secs(5), async {
            loop {
                let text = std::fs::read_to_string(root.join(format!("{protocol}.jsonl")))
                    .unwrap_or_default();
                if text
                    .lines()
                    .filter(|line| line.contains("\"response\""))
                    .count()
                    == 2
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let entries = std::fs::read_to_string(root.join(format!("{protocol}.jsonl")))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        let denied = &entries
            .iter()
            .find(|value| value["response"]["id"] == 900)
            .unwrap()["response"]["result"];
        assert!(denied["decision"] == "decline" || denied["outcome"]["optionId"] == "denied");
        assert_eq!(
            entries
                .iter()
                .find(|value| value["response"]["id"] == 901)
                .unwrap()["response"]["error"]["code"],
            -32601
        );
        assert!(p.approvals.lock().await.is_empty());
        while let Ok(event) = events.try_recv() {
            assert_ne!(event.kind, "approval");
        }
        p.stop_probe().await;
    }
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn independent_drafts_reuse_codex_and_acp_processes_with_fresh_native_contexts() {
    let _pool = pool_test_lock().lock().await;
    let root = std::env::temp_dir().join(format!("lumo-draft-pool-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    for protocol in ["codex", "acp", "claude"] {
        let mut request = request(&root, protocol);
        let (first, cold, cold_time) = draft(request.clone()).await;
        assert!(first.contains("FIRST_SOURCE"));
        request.run_id = "second".into();
        request.prompt = "SECOND_SOURCE".into();
        let (second, warm, warm_time) = draft(request.clone()).await;
        assert!(second.contains("SECOND_SOURCE"));
        assert!(
            !second.contains("FIRST_SOURCE"),
            "prior draft history leaked: {second}"
        );
        assert!(!serde_json::to_string(&warm).unwrap().contains("OLD_OUTPUT"));
        assert!(!serde_json::to_string(&warm)
            .unwrap()
            .contains("OLD_COMMAND"));
        assert_ne!(native_session(&cold), native_session(&warm));
        if protocol == "claude" {
            assert_ne!(
                connection(&cold)["connectionId"],
                connection(&warm)["connectionId"]
            );
            assert_eq!(connection(&warm)["reused"], false);
        } else {
            assert_eq!(
                connection(&cold)["connectionId"],
                connection(&warm)["connectionId"]
            );
            assert_eq!(connection(&warm)["reused"], true);
            assert!(
                warm_time < cold_time,
                "warm transport should skip the fixture's 250ms startup handshake"
            );
            let log = std::fs::read_to_string(root.join(format!("{protocol}.jsonl"))).unwrap();
            let entries = log
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .collect::<Vec<_>>();
            assert_eq!(
                entries
                    .iter()
                    .filter(|entry| entry["method"] == "initialize")
                    .count(),
                1
            );
            assert_eq!(
                entries
                    .iter()
                    .filter(|entry| entry["method"]
                        == if protocol == "codex" {
                            "thread/start"
                        } else {
                            "session/new"
                        })
                    .count(),
                2
            );
            assert!(!entries.iter().any(
                |entry| entry["method"] == "thread/resume" || entry["method"] == "session/load"
            ));
        }
        println!(
            "{protocol} draft controlled peer cold={}ms warm={}ms",
            cold_time.as_millis(),
            warm_time.as_millis()
        );
        crate::provider_connections::invalidate_account(&request.agent);
    }
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn acp_keeps_a_completed_live_session_without_loading_and_cannot_borrow_an_active_lease() {
    let _pool = pool_test_lock().lock().await;
    let root = std::env::temp_dir().join(format!("lumo-acp-live-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let mut request = request(&root, "acp");
    request.action = None;
    request.session_id = "chat".into();
    let launch = |request| async move {
        let (tx, rx) = mpsc::unbounded_channel();
        let p = launch_context(
            request,
            None,
            std::env::var("PATH").unwrap(),
            Arc::new(move |e| {
                let _ = tx.send(e);
            }),
            None,
            true,
            None,
        )
        .await
        .unwrap();
        (p, rx)
    };
    let (first, rx) = launch(request.clone()).await;
    execute(first.clone()).await.unwrap();
    collect(&first, rx, true).await;
    let mut returned = first.lease_returned.subscribe();
    returned.wait_for(|value| *value).await.unwrap();
    request.resume_id = Some(first.thread.lock().await.clone());
    request.run_id = "second".into();
    request.prompt = "SECOND_SOURCE".into();
    let (second, rx) = launch(request.clone()).await;
    assert_eq!(first.connection.id, second.connection.id);
    execute(second.clone()).await.unwrap();
    let events = collect(&second, rx, true).await;
    let text = events
        .iter()
        .filter(|event| event.kind == "text")
        .map(|event| event.data["text"].as_str().unwrap())
        .collect::<String>();
    assert!(
        text.contains("FIRST_SOURCE") && text.contains("SECOND_SOURCE"),
        "same-conversation history must be preserved"
    );
    let mut returned = second.lease_returned.subscribe();
    returned.wait_for(|value| *value).await.unwrap();
    request.run_id = "holding".into();
    request.prompt = "HOLD".into();
    let (holding, _) = launch(request.clone()).await;
    let driver = tokio::spawn(execute(holding.clone()));
    timeout(Duration::from_secs(5), async {
        while !holding.acp_prompt_started.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let (other, _) = launch(request.clone()).await;
    assert_ne!(holding.connection.id, other.connection.id);
    holding.cancel.send_replace(true);
    other.cancel.send_replace(true);
    driver.abort();
    crate::provider_connections::invalidate_account(&request.agent);
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn draft_cancellation_during_initialization_and_protocol_failures_never_reenter_the_pool() {
    let _pool = pool_test_lock().lock().await;
    let root = std::env::temp_dir().join(format!("lumo-draft-cancel-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    for protocol in ["codex", "acp"] {
        let request = request(&root, protocol);
        let (stop, cancel) = watch::channel(false);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let running = tokio::spawn(text_draft_with_progress(
            request.clone(),
            std::env::var("PATH").unwrap(),
            Some(cancel),
            None,
            Some(Arc::new(move |e| {
                let _ = tx.send(e);
            })),
            true,
        ));
        let started = timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started.kind, "connection");
        stop.send_replace(true);
        assert!(timeout(Duration::from_secs(3), running)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err()
            .contains("停止"));
        let (_, fresh, _) = draft(request.clone()).await;
        assert_ne!(
            connection(&fresh)["connectionId"],
            started.data["connectionId"]
        );
        for mode in ["FAIL", "CRASH"] {
            let mut failed = request.clone();
            failed.prompt = mode.into();
            let (_stop, cancel) = watch::channel(false);
            assert!(text_draft_with_progress(
                failed,
                std::env::var("PATH").unwrap(),
                Some(cancel),
                None,
                None,
                true
            )
            .await
            .is_err());
            let (_, next, _) = draft(request.clone()).await;
            assert_eq!(
                connection(&next)["reused"],
                false,
                "failed connection was reused"
            );
        }
        crate::provider_connections::invalidate_account(&request.agent);
    }
    let _ = std::fs::remove_dir_all(root);
}
