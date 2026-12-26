use super::*;
use context::{NativeBoundary, PreparedFork};

#[tokio::test]
async fn restored_history_seeds_through_actual_stdio_and_recovers_lost_ack_without_duplication() {
    use crate::checkpoints::restore;
    use tokio::sync::mpsc;
    let path = std::env::var("PATH").unwrap();
    let (node, _) = crate::agent_launch_path("node", &path).await.unwrap();
    let peer = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/context-seed-peer.mjs");
    for lost in [false, true] {
        let repo = restore::testing::seed_fixture(&node, &peer, lost);
        let mut request = repo.request.clone();
        for round in 0..3 {
            request.run_id = format!("native-seed-{round}");
            request.prompt = format!("CURRENT_REQUEST_{round}");
            request.goal = if !lost && round == 0 {
                Some(json!({"objective":"isolated fixture goal","origin":"user"}))
            } else {
                None
            };
            repo.store
                .claim(
                    &request.run_id,
                    &request.session_id,
                    "agent.run",
                    &serde_json::to_value(&request).unwrap(),
                )
                .unwrap();
            restore::continuation::validate_launch(&repo.store, &request, None).unwrap();
            let guard = restore::continuation::input_guard(&repo.store, &request).unwrap();
            assert_eq!(guard.is_some(), round == 0 || (lost && round == 1));
            let store = repo.store.clone();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let p = launch_with_sink(
                request.clone(),
                None,
                path.clone(),
                Arc::new(move |event| {
                    store.record_agent_events(&[event.clone()]).unwrap();
                    let _ = tx.send(event);
                }),
            )
            .await
            .unwrap();
            if let Some(guard) = guard {
                assert!(p.input_guard.set(guard).is_ok());
            }
            let task = p.clone();
            tokio::spawn(async move {
                if let Err(error) = execute(task.clone()).await {
                    task.finish(json!({"status":"error","error":error}));
                }
            });
            let outcome = timeout(Duration::from_secs(12), async {
                let mut trace = Vec::new();
                while let Some(event) = rx.recv().await {
                    trace.push(serde_json::to_value(&event).unwrap());
                    if event.kind == "done" {
                        if event.data["status"] != "completed" {
                            eprintln!("SEED_TRACE {trace:?}");
                        }
                        return event.data;
                    }
                }
                panic!("missing done")
            })
            .await
            .unwrap();
            if lost && round == 0 {
                assert_ne!(outcome["status"], "completed");
            } else {
                assert_eq!(outcome["status"], "completed", "{outcome}");
            }
            assert_eq!(
                repo.store.get(&request.run_id).unwrap().unwrap().session_id,
                request.session_id
            );
            p.connection.close();
            #[cfg(windows)]
            p.connection.wait_closed().await.unwrap();
        }
        let native: Value =
            serde_json::from_slice(&std::fs::read(repo.dir.join("native-history.json")).unwrap())
                .unwrap();
        assert_eq!(native.as_array().unwrap().len(), 3);
        assert!(native[0]["items"][0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Agent: 保留历史"));
        assert!(native[0]["items"][0]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("CURRENT_REQUEST_0"));
        for round in 1..3 {
            let text = native[round]["items"][0]["content"][0]["text"].as_str().unwrap();
            assert_eq!(text.split("\n\n[Lumo 文件归属]").next().unwrap(), format!("CURRENT_REQUEST_{round}"));
            let separator = std::path::MAIN_SEPARATOR;
            assert!(text.contains(&format!("artifacts{separator}native-seed-{round}")), "each turn must receive its own output path");
            assert!(!text.contains(&format!("CURRENT_REQUEST_{}", round - 1)), "prior requests must not be replayed");
        }
        let wire = std::fs::read_to_string(repo.dir.join("native-wire.jsonl")).unwrap();
        let calls = wire
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            calls
                .iter()
                .filter(|c| c["method"] == "thread/turns/list")
                .count(),
            if lost { 2 } else { 1 }
        );
        assert_eq!(
            calls.iter().filter(|c| c["method"] == "turn/start").count(),
            3
        );
    }
}

fn boundary(turn: &str) -> NativeBoundary {
    NativeBoundary {
        protocol: "codex".into(),
        thread_id: "source".into(),
        turn_id: turn.into(),
    }
}

#[tokio::test]
async fn context_fork_verifies_exact_paginated_prefix_and_rejects_ignored_boundaries() {
    let root = std::env::temp_dir().join(format!("lumo-fork-peer-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let peer = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/context-fork-peer.mjs");
    for mode in [
        "valid",
        "ignored",
        "drop",
        "changed",
        "same-thread",
        "active",
        "summary",
        "missing-view",
        "duplicate",
        "cursor",
        "malformed-cursor",
        "source-changed",
        "goal-inherited",
        "goal-unsupported",
        "goal-missing",
        "goal-wrong-thread",
        "goal-malformed",
        "goal-source-changed",
        "goal-clear-failed",
        "goal-clear-ignored",
        "goal-clear-missing",
        "goal-clear-false",
        "goal-clear-changed-history",
    ] {
        let log = root.join(format!("{mode}.jsonl"));
        let request:RunRequest=serde_json::from_value(json!({"runId":"control","sessionId":"control","cwd":root,"prompt":"NEVER SEND THIS","mcpServers":[{"name":"transient","command":"must-not-run"}],"agent":{"id":"codex","name":"Codex","command":"node","args":[peer],"protocol":"codex","env":{"LUMO_FORK_MODE":mode,"LUMO_FORK_LOG":log}}})).unwrap();
        let result = context::prepare(
            request,
            None,
            std::env::var("PATH").unwrap(),
            boundary("turn-2"),
        )
        .await;
        if mode == "valid" || mode == "goal-inherited" {
            let fork = result.unwrap();
            assert_eq!(fork.thread_id, "fork");
            assert_eq!(fork.retained_turns, 1);
            assert!(fork.goal_detached);
        } else {
            assert!(result.is_err(), "accepted unsafe {mode}");
        }
        let requests = std::fs::read_to_string(log).unwrap();
        assert!(!requests.contains("turn/start"));
        assert!(!requests.contains("thread/resume"));
        assert!(!requests.contains("NEVER SEND THIS"));
        assert!(!requests.contains("must-not-run"));
        let calls = requests
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        for call in calls.iter().filter(|c| c["method"] == "thread/goal/clear") {
            assert_eq!(call["params"]["threadId"], "fork");
            assert_eq!(call["params"]["origin"], "automatic");
        }
        if mode == "goal-inherited" {
            assert_eq!(
                calls
                    .iter()
                    .filter(|c| c["method"] == "thread/goal/clear")
                    .count(),
                1
            );
            assert_eq!(
                calls
                    .iter()
                    .filter(
                        |c| c["method"] == "thread/goal/get" && c["params"]["threadId"] == "fork"
                    )
                    .count(),
                2
            );
            assert_eq!(
                calls
                    .iter()
                    .filter(
                        |c| c["method"] == "thread/goal/get" && c["params"]["threadId"] == "source"
                    )
                    .count(),
                2
            );
        } else if mode == "valid" {
            assert!(!requests.contains("thread/goal/clear"));
        }
    }
    // Empty history before the first actual turn is a valid, verified prefix.
    let request:RunRequest=serde_json::from_value(json!({"runId":"first","sessionId":"control","cwd":root,"prompt":"","agent":{"id":"codex","name":"Codex","command":"node","args":[peer],"protocol":"codex"}})).unwrap();
    let fork = context::prepare(
        request.clone(),
        None,
        std::env::var("PATH").unwrap(),
        boundary("turn-1"),
    )
    .await
    .unwrap();
    assert_eq!(fork.retained_turns, 0);
    assert!(context::prepare(
        request,
        None,
        std::env::var("PATH").unwrap(),
        boundary("missing")
    )
    .await
    .is_err());
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn context_fork_capability_rejection_happens_before_launching_any_cli() {
    for protocol in ["claude", "acp", "zcode"] {
        let request:RunRequest=serde_json::from_value(json!({"runId":"unsupported","sessionId":"control","cwd":"/does-not-exist","prompt":"","agent":{"id":protocol,"name":protocol,"command":"never-launch","args":[],"protocol":protocol}})).unwrap();
        let mut b = boundary("turn-1");
        b.protocol = protocol.into();
        let error = context::prepare(request, None, String::new(), b)
            .await
            .unwrap_err();
        assert!(error.contains("不支持"), "{error}");
    }
}

#[tokio::test]
#[ignore = "Requires LUMO_REAL_CODEX; isolated real CLI with local synthetic model, no subscription usage"]
async fn real_codex_forks_before_first_and_middle_turn_without_model_execution() {
    use axum::{extract::Json, routing::post, Router};
    use tokio::sync::mpsc;
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = requests.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let server=Router::new().route("/v1/chat/completions",post(move|Json(body):Json<Value>|{let seen=seen.clone();async move{
        let mut all=seen.lock().await;all.push(body);let marker=format!("FORK_RESPONSE_{}",all.len());
        let wire=format!("data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",json!({"id":"fork-fixture","choices":[{"index":0,"delta":{"content":marker},"finish_reason":null}]}),json!({"id":"fork-fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":10}}));
        ([("content-type","text/event-stream")],wire)
    }}));
    let server = tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
    let root = std::env::temp_dir().join(format!("lumo-real-context-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("empty")).unwrap();
    std::fs::create_dir_all(root.join("workspace")).unwrap();
    let mut request:RunRequest=serde_json::from_value(json!({"runId":"first","sessionId":"fork-verification","cwd":root.join("workspace"),"prompt":"NATIVE_FIRST. Reply briefly. Do not use tools.","profile":{"id":"fork","name":"Local fork fixture","protocol":"openai","baseUrl":base,"model":"fork-fixture","hasKey":true},"agent":{"id":"codex","name":"Codex","command":std::env::var("LUMO_REAL_CODEX").expect("LUMO_REAL_CODEX"),"args":["-c","web_search=\"disabled\""],"protocol":"codex","env":{"CODEX_HOME":root.join("empty"),"DISABLE_TELEMETRY":"1"}},"permissionMode":"ask"})).unwrap();
    request.state_root = Some(root.join("private").to_string_lossy().into());
    let key = Some("local-fork-fixture-key".to_string());
    let path = std::env::var("PATH").unwrap();
    let mut boundaries = vec![];
    for round in 0..2 {
        request.run_id = format!("round-{round}");
        if round == 1 {
            request.prompt = "NATIVE_SECOND. Reply briefly. Do not use tools.".into();
        }
        let (tx, mut rx) = mpsc::unbounded_channel();
        let p = launch_with_sink(
            request.clone(),
            key.clone(),
            path.clone(),
            Arc::new(move |event| {
                let _ = tx.send(event);
            }),
        )
        .await
        .unwrap();
        let task = p.clone();
        tokio::spawn(async move {
            if let Err(error) = execute(task.clone()).await {
                task.finish(json!({"status":"error","error":error}));
            }
        });
        let outcome = timeout(Duration::from_secs(40), async {
            while let Some(event) = rx.recv().await {
                if event.kind == "done" {
                    return event.data;
                }
            }
            panic!("missing outcome")
        })
        .await
        .unwrap();
        assert_eq!(outcome["status"], "completed", "{outcome}");
        let boundary: NativeBoundary =
            serde_json::from_value(outcome["nativeBoundary"].clone()).unwrap();
        request.resume_id = Some(boundary.thread_id.clone());
        boundaries.push(boundary);
        // Ensure the prior control connection has closed and persisted history.
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(requests.lock().await.len(), 2);
    // Attach a paused native goal to the real persisted source. This setup
    // does not start a model turn; the preparation helper must detach any
    // inherited goal while keeping this source goal byte-for-byte unchanged.
    let goal_control =
        launch_with_sink(request.clone(), key.clone(), path.clone(), Arc::new(|_| {}))
            .await
            .unwrap();
    goal_control.initialize_codex().await.unwrap();
    let source_thread = &boundaries[0].thread_id;
    let goal_set = goal_control
        .rpc(
            "thread/goal/set",
            json!({"threadId":source_thread,
        "objective":"SOURCE_ONLY_PAUSED_GOAL", "status":"paused", "origin":"user"}),
        )
        .await
        .unwrap();
    assert_eq!(goal_set["goal"]["status"], "paused");
    let original_goal = goal_control
        .rpc("thread/goal/get", json!({"threadId":source_thread}))
        .await
        .unwrap();
    goal_control.connection.close();
    let mut prepared = Vec::<PreparedFork>::new();
    for (i, boundary) in boundaries.iter().enumerate() {
        let fork = context::prepare(request.clone(), key.clone(), path.clone(), boundary.clone())
            .await
            .unwrap();
        assert_eq!(fork.retained_turns, i);
        assert!(fork.goal_detached);
        prepared.push(fork);
    }
    let probe = launch_with_sink(request.clone(), key.clone(), path.clone(), Arc::new(|_| {}))
        .await
        .unwrap();
    probe.initialize_codex().await.unwrap();
    assert_eq!(
        probe
            .rpc("thread/goal/get", json!({"threadId":source_thread}))
            .await
            .unwrap(),
        original_goal,
        "fork preparation changed the actual source goal"
    );
    for fork in &prepared {
        assert_eq!(
            probe
                .rpc("thread/goal/get", json!({"threadId":fork.thread_id}))
                .await
                .unwrap()["goal"],
            Value::Null
        );
    }
    probe.connection.close();
    assert_eq!(
        requests.lock().await.len(),
        2,
        "control-only fork consumed a model request"
    );
    // Resume the middle fork against the real CLI: model context includes the
    // first turn and excludes the second, not merely a UI-history truncation.
    request.run_id = "fork-continuation".into();
    request.prompt = "FORK_NEXT. Reply briefly. Do not use tools.".into();
    request.resume_id = Some(prepared[1].thread_id.clone());
    let (tx, mut rx) = mpsc::unbounded_channel();
    let p = launch_with_sink(
        request.clone(),
        key.clone(),
        path.clone(),
        Arc::new(move |event| {
            let _ = tx.send(event);
        }),
    )
    .await
    .unwrap();
    let task = p.clone();
    tokio::spawn(async move {
        if let Err(error) = execute(task.clone()).await {
            task.finish(json!({"status":"error","error":error}));
        }
    });
    let outcome = timeout(Duration::from_secs(40), async {
        while let Some(event) = rx.recv().await {
            if event.kind == "done" {
                return event.data;
            }
        }
        panic!("missing continuation")
    })
    .await
    .unwrap();
    assert_eq!(outcome["status"], "completed", "{outcome}");
    let middle = requests.lock().await;
    assert_eq!(middle.len(), 3);
    let context = middle[2]["messages"].to_string();
    assert!(context.contains("NATIVE_FIRST"));
    assert!(context.contains("FORK_NEXT"));
    assert!(!context.contains("NATIVE_SECOND"));
    assert!(!context.contains("FORK_RESPONSE_2"));
    drop(middle);
    struct NativeSeedProbe {
        thread: String,
        expected: Option<Vec<String>>,
    }
    impl context::InputGuard for NativeSeedProbe {
        fn prepare(
            &self,
            thread: &str,
            head: context::FirstInput,
            mut input: Vec<Value>,
        ) -> Result<Vec<Value>, String> {
            assert_eq!(thread, self.thread);
            match (&self.expected, head) {
                (None, context::FirstInput::Empty) => {
                    input[0]["text"] = json!(format!(
                        "HISTORICAL_LUMO_中文😀\u{2028}\u{2029}\n{}",
                        input[0]["text"].as_str().unwrap()
                    ))
                }
                (Some(expected), context::FirstInput::Turn { texts, .. }) => {
                    assert_eq!(&texts, expected)
                }
                _ => panic!("real CLI returned an unexpected first-turn boundary"),
            }
            Ok(input)
        }
    }
    // This probe tests the actual CLI's native-head format and input hook.
    // Durable dispatch/reconciliation policy is covered independently by the
    // host-store + real stdio fixture test above, not fabricated by this probe.
    request.resume_id = Some(prepared[0].thread_id.clone());
    let artifacts = root
        .join("workspace")
        .canonicalize()
        .unwrap()
        .join(".lumo/sessions/fork-verification/artifacts");
    let scratch = crate::data_paths::scratch(&request.session_id).unwrap();
    let mut first_text = None;
    for round in 0..2 {
        request.run_id = format!("real-seed-{round}");
        request.prompt = format!("SEED_CURRENT_{round}. Reply briefly. Do not use tools.");
        let (tx, mut rx) = mpsc::unbounded_channel();
        let p = launch_with_sink(
            request.clone(),
            key.clone(),
            path.clone(),
            Arc::new(move |event| {
                let _ = tx.send(event);
            }),
        )
        .await
        .unwrap();
        assert!(p
            .input_guard
            .set(Arc::new(NativeSeedProbe {
                thread: prepared[0].thread_id.clone(),
                expected: first_text.clone()
            }))
            .is_ok());
        let task = p.clone();
        tokio::spawn(async move {
            if let Err(error) = execute(task.clone()).await {
                task.finish(json!({"status":"error","error":error}));
            }
        });
        let outcome = timeout(Duration::from_secs(40), async {
            while let Some(event) = rx.recv().await {
                if event.kind == "done" {
                    return event.data;
                }
            }
            panic!("missing real seed outcome")
        })
        .await
        .unwrap();
        assert_eq!(outcome["status"], "completed", "{outcome}");
        let expected = format!(
            "{}\n\n{}",
            request.prompt,
            crate::data_paths::instructions(&artifacts.join(&request.run_id), scratch.path())
        );
        assert_eq!(p.request.prompt, expected);
        if round == 0 {
            first_text = Some(vec![format!(
                "HISTORICAL_LUMO_中文😀\u{2028}\u{2029}\n{expected}"
            )]);
        }
        p.connection.close();
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let all = requests.lock().await;
    assert_eq!(all.len(), 5);
    let last_context = all[4]["messages"].to_string();
    assert_eq!(last_context.matches("HISTORICAL_LUMO_").count(), 1);
    assert!(last_context.contains("SEED_CURRENT_1"));
    assert!(!last_context.contains("NATIVE_FIRST") && !last_context.contains("NATIVE_SECOND"));
    let report = json!({"passed":true,"realCli":true,"modelSource":"isolated local synthetic service","emptyPrefix":prepared[0].retained_turns==0,"exactMiddlePrefix":prepared[1].retained_turns==1,"noModelCallDuringFork":true,"sourceNativeGoalPreserved":true,"forkNativeGoalsAbsent":true,"goalProofPersistable":prepared.iter().all(|f|f.goal_detached),"continuedContextExcludesRevertedTurn":true,"nativeEmptyHeadVerified":true,"nativeSeedInputHook":true,"nativePersistedFirstInputMatched":true,"unicodeLineSeparatorsPreserved":true,"historicalPrefixOccursOnce":true,"controlForks":2,"modelCalls":all.len()});
    println!("REAL_CONTEXT_FORK {report}");
    std::fs::write(
        cli_test_report("context-fork-real-result.json"),
        serde_json::to_string_pretty(&report).unwrap(),
    )
    .unwrap();
    drop(all);
    server.abort();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let _ = std::fs::remove_dir_all(root);
}
