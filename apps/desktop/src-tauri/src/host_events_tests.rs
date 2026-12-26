use super::*;
use serde_json::Value;

#[test]
fn provider_thought_bursts_are_coalesced_and_budget_counts_retained_bytes() {
    let queue = Arc::new((Mutex::new(Pending::default()), Condvar::new()));
    let (failure, failed) = watch::channel(0);
    let publisher = Publisher {
        queue: queue.clone(),
        bytes: Arc::new(AtomicUsize::new(0)),
        failure,
        drained: watch::channel(false).1,
    };
    // Keep the consumer stalled deterministically, as during a busy SQLite
    // writer. These envelopes exceed 32 MiB in total; the actual buffered
    // content is less than 1 MiB and must remain accepted without loss.
    for kind in ["thought", "text"] {
        for _ in 0..80_000 {
            let mut data = json!({"id":"body","text":"\\\n中"});
            if kind == "text" {
                data["delta"] = json!(true);
            }
            publisher.submit(AgentEvent {
                run_id: "r".repeat(200),
                session_id: "s".repeat(200),
                kind: kind.into(),
                data,
            });
        }
    }
    assert_eq!(*failed.borrow(), 0);
    let (lock, _) = &*queue;
    let pending = lock.lock().unwrap();
    assert_eq!(pending.events.len(), 2);
    let encoded = pending
        .events
        .iter()
        .map(|(event, counted)| {
            let actual = serde_json::to_vec(event).unwrap().len();
            assert_eq!(*counted, actual);
            assert_eq!(event.data["text"], "\\\n中".repeat(80_000));
            actual
        })
        .sum::<usize>();
    assert_eq!(publisher.bytes.load(Ordering::Acquire), encoded);
    drop(pending);
}
#[test]
fn thought_coalescing_preserves_block_boundaries_and_other_metadata() {
    let thought = |id: &str, text: &str| AgentEvent {
        run_id: "r".into(),
        session_id: "s".into(),
        kind: "thought".into(),
        data: json!({"id":id,"text":text}),
    };
    let mut first = thought("one", "思考");
    assert!(merge_growth(&first, &thought("one", "继续")).is_some());
    merge_delta(&mut first, &thought("one", "继续"));
    assert_eq!(first.data["text"], "思考继续");
    assert!(merge_growth(&first, &thought("two", "新段落")).is_none());
    let mut other_run = thought("one", "新轮次");
    other_run.run_id = "other".into();
    assert!(merge_growth(&first, &other_run).is_none());
    let mut replacement = thought("one", "完整快照");
    replacement.data["delta"] = json!(false);
    assert!(merge_growth(&first, &replacement).is_none());
}
#[tokio::test]
async fn stalled_consumer_recovers_a_real_provider_thought_burst_and_completion() {
    let root = std::env::temp_dir().join(format!("lumo-outbox-thought-{}", uuid::Uuid::new_v4()));
    let store = HostStore::open(&root).unwrap();
    store.claim("r", "s", "agent.run", &json!({})).unwrap();
    store.transition("r", "running", &Value::Null).unwrap();
    let paused = Arc::new((Mutex::new(false), Condvar::new()));
    let gate = paused.clone();
    let output = Arc::new(Mutex::new(String::new()));
    let seen = output.clone();
    let (ready, received) = std::sync::mpsc::sync_channel(1);
    let (publisher, mut failed) = start(
        store.clone(),
        Arc::new(move |event, _| {
            if event.kind == "ready" {
                ready.send(()).unwrap();
                let (lock, resume) = &*gate;
                let mut released = lock.lock().unwrap();
                while !*released {
                    released = resume.wait(released).unwrap();
                }
            }
            if event.kind == "thought" {
                seen.lock()
                    .unwrap()
                    .push_str(event.data["text"].as_str().unwrap());
            }
        }),
    );
    publisher.submit(AgentEvent {
        run_id: "r".into(),
        session_id: "s".into(),
        kind: "ready".into(),
        data: json!({}),
    });
    received.recv_timeout(Duration::from_secs(3)).unwrap();
    for _ in 0..12_000 {
        publisher.submit(AgentEvent {
            run_id: "r".into(),
            session_id: "s".into(),
            kind: "thought".into(),
            data: json!({"id":"reasoning","text":"思考"}),
        });
    }
    publisher.submit(AgentEvent {
        run_id: "r".into(),
        session_id: "s".into(),
        kind: "done".into(),
        data: json!({"status":"completed"}),
    });
    let submitted = *failed.borrow();
    let (lock, resume) = &*paused;
    *lock.lock().unwrap() = true;
    resume.notify_one();
    assert_eq!(submitted, 0);
    tokio::time::timeout(
        Duration::from_secs(10),
        failed.wait_for(|status| *status != 0),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(*failed.borrow(), 2);
    assert_eq!(*output.lock().unwrap(), "思考".repeat(12_000));
    assert_eq!(store.get("r").unwrap().unwrap().status, "succeeded");
    drop(publisher);
    crate::host_store::close_test_store(store).await;
    std::fs::remove_dir_all(root).unwrap();
}
#[tokio::test]
async fn failed_terminal_persistence_retries_until_storage_recovers() {
    let root = std::env::temp_dir().join(format!("lumo-terminal-retry-{}", uuid::Uuid::new_v4()));
    let store = HostStore::open(&root).unwrap();
    store.claim("r", "s", "agent.run", &json!({})).unwrap();
    store.transition("r", "running", &Value::Null).unwrap();
    store.connection().unwrap().execute_batch("CREATE TRIGGER fail_terminal BEFORE INSERT ON host_events WHEN NEW.kind='agent.done' BEGIN SELECT RAISE(ABORT,'temporary unavailable storage'); END;").unwrap();
    let mut retries = 0;
    let checking = store.clone();
    persist_terminal_with_retry(
        store.clone(),
        AgentEvent {
            run_id: "r".into(),
            session_id: "s".into(),
            kind: "done".into(),
            data: json!({"status":"error","error":"storage recovered"}),
        },
        || {
            retries += 1;
            assert_eq!(checking.get("r").unwrap().unwrap().status, "running");
            if retries == 3 {
                checking
                    .connection()
                    .unwrap()
                    .execute_batch("DROP TRIGGER fail_terminal")
                    .unwrap();
            }
            std::future::ready(())
        },
    )
    .await;
    assert_eq!(retries, 3);
    assert_eq!(store.get("r").unwrap().unwrap().status, "failed");
    assert_eq!(
        store
            .replay(0, None, 100)
            .unwrap()
            .events
            .iter()
            .filter(|event| event.kind == "agent.done")
            .count(),
        1
    );
    drop(checking);
    drop(store);
    std::fs::remove_dir_all(root).unwrap();
}
#[tokio::test]
async fn fallback_terminal_never_overwrites_a_committed_completion() {
    let root = std::env::temp_dir().join(format!("lumo-terminal-final-{}", uuid::Uuid::new_v4()));
    let store = HostStore::open(&root).unwrap();
    store.claim("r", "s", "agent.run", &json!({})).unwrap();
    store.transition("r", "running", &Value::Null).unwrap();
    store
        .record_agent_events(&[AgentEvent {
            run_id: "r".into(),
            session_id: "s".into(),
            kind: "done".into(),
            data: json!({"status":"completed"}),
        }])
        .unwrap();
    persist_terminal_with_retry(
        store.clone(),
        AgentEvent {
            run_id: "r".into(),
            session_id: "s".into(),
            kind: "done".into(),
            data: json!({"status":"error","error":"late storage failure"}),
        },
        || async { panic!("committed completion must remain final") },
    )
    .await;
    assert_eq!(store.get("r").unwrap().unwrap().status, "succeeded");
    assert_eq!(
        store
            .replay(0, None, 100)
            .unwrap()
            .events
            .iter()
            .filter(|event| event.kind == "agent.done")
            .count(),
        1
    );
    drop(store);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn oversized_escaped_text_is_split_without_losing_thought_or_replacement_semantics() {
    for kind in ["text", "thought"] {
        let queue = Arc::new((Mutex::new(Pending::default()), Condvar::new()));
        let (failure, failed) = watch::channel(0);
        let publisher = Publisher {
            queue: queue.clone(),
            bytes: Arc::new(AtomicUsize::new(0)),
            failure,
            drained: watch::channel(false).1,
        };
        let text = "\n".repeat(MAX_EVENT / 2 + 20);
        let mut data = json!({"id":"body","text":text});
        if kind == "text" {
            data["delta"] = json!(false);
        }
        publisher.submit(AgentEvent {
            run_id: "r".into(),
            session_id: "s".into(),
            kind: kind.into(),
            data,
        });
        assert_eq!(*failed.borrow(), 0, "{kind} was rejected instead of split");
        let (lock, _) = &*queue;
        let pending = lock.lock().unwrap();
        assert!(pending.events.len() > 1);
        let mut collected = String::new();
        for (index, (event, counted)) in pending.events.iter().enumerate() {
            assert!(*counted <= MAX_EVENT);
            assert_eq!(*counted, serde_json::to_vec(event).unwrap().len());
            if kind == "text" {
                assert_eq!(event.data["delta"], index > 0);
            } else {
                assert!(event.data.get("delta").is_none());
            }
            collected.push_str(event.data["text"].as_str().unwrap());
        }
        assert_eq!(collected, text);
        drop(pending);
    }
}

#[tokio::test]
async fn failure_recovery_drains_accepted_output_before_committing_the_fallback_terminal() {
    let root = std::env::temp_dir().join(format!("lumo-terminal-drain-{}", uuid::Uuid::new_v4()));
    let store = HostStore::open(&root).unwrap();
    store.claim("r", "s", "agent.run", &json!({})).unwrap();
    store.transition("r", "running", &Value::Null).unwrap();
    let paused = Arc::new((Mutex::new(false), Condvar::new()));
    let gate = paused.clone();
    let (ready, received) = std::sync::mpsc::sync_channel(1);
    let (publisher, _) = start(
        store.clone(),
        Arc::new(move |event, _| {
            if event.kind == "ready" {
                ready.send(()).unwrap();
                let (lock, resume) = &*gate;
                let mut released = lock.lock().unwrap();
                while !*released {
                    released = resume.wait(released).unwrap();
                }
            }
        }),
    );
    let drain = publisher.drain_handle();
    publisher.submit(AgentEvent {
        run_id: "r".into(),
        session_id: "s".into(),
        kind: "ready".into(),
        data: json!({}),
    });
    received.recv_timeout(Duration::from_secs(3)).unwrap();
    publisher.submit(AgentEvent {
        run_id: "r".into(),
        session_id: "s".into(),
        kind: "text".into(),
        data: json!({"id":"body","text":"accepted before failure","delta":true}),
    });
    let writing = store.clone();
    let mut recovery = tokio::spawn(async move {
        drain.wait().await;
        persist_terminal(
            writing,
            AgentEvent {
                run_id: "r".into(),
                session_id: "s".into(),
                kind: "done".into(),
                data: json!({"status":"error","error":"stream failed"}),
            },
        )
        .await;
    });
    let blocked = tokio::time::timeout(Duration::from_millis(30), &mut recovery)
        .await
        .is_err();
    let waiting_status = store.get("r").unwrap().unwrap().status;
    let (lock, resume) = &*paused;
    *lock.lock().unwrap() = true;
    resume.notify_one();
    tokio::time::timeout(Duration::from_secs(5), recovery)
        .await
        .unwrap()
        .unwrap();
    assert!(blocked, "fallback terminal raced ahead of accepted output");
    assert_eq!(waiting_status, "running");
    let replay = store.replay(0, None, 100).unwrap();
    let text = replay
        .events
        .iter()
        .position(|event| event.kind == "agent.text")
        .unwrap();
    let done = replay
        .events
        .iter()
        .position(|event| event.kind == "agent.done")
        .unwrap();
    assert!(text < done);
    assert_eq!(replay.events[text].data["text"], "accepted before failure");
    assert_eq!(store.get("r").unwrap().unwrap().status, "failed");
    drop(publisher);
    crate::host_store::close_test_store(store).await;
    std::fs::remove_dir_all(root).unwrap();
}
