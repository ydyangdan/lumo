use super::*;
use crate::remote_tasks::{self, Caller};
use std::path::Path;

fn open(root: &Path) -> HostStore {
    let store = HostStore::open(&root.join("host-runtime")).unwrap();
    store.execution_schema().unwrap();
    crate::task_inbox::schema(&store).unwrap();
    crate::host_queue::schema(&store).unwrap();
    crate::host_team::schema(&store).unwrap();
    crate::checkpoints::schema(&store).unwrap();
    remote_tasks::initialize(&store).unwrap();
    recover(&store).unwrap();
    store
}

fn start(store: &HostStore, root: &Path, args: Value) -> Job {
    let (created, _) =
        remote_tasks::submit(store, &root.join("workspace.json"), &Caller::Local, args).unwrap();
    let Step::Launch(job, _) = claim_next(store, created["sessionId"].as_str().unwrap()).unwrap()
    else {
        panic!("expected a runnable turn")
    };
    job
}

fn complete(store: &HostStore, job: &Job, receipt: Value, status: &str) {
    let request = &job.spec.request;
    let id = &request.run_id;
    store
        .claim(id, &request.session_id, "agent.run", &json!({}))
        .unwrap();
    store.transition(id, "running", &Value::Null).unwrap();
    store.append(id, "agent.session", &receipt).unwrap();
    store.transition(id, status, &json!({})).unwrap();
    finish(
        store,
        &job.entry.message_id,
        TurnResult {
            status: status.into(),
            thread: Some("thread-a".into()),
            goal: None,
            text: "previous answer".into(),
        },
    )
    .unwrap();
}

fn first(root: &Path, agent: &str) -> (HostStore, Job) {
    let store = open(root);
    let saved = json!({
        "version":1,"hostEventCursor":0,"hostSessionRevision":0,
        "agents":[{"id":agent,"name":"Test","protocol":"acp","command":agent,"args":["acp"]}],
        "profiles":[],"roles":[],"resources":[],"plugins":[],"sessions":[],
        "workspaces":[{"id":"project","name":"QA","path":root}]
    });
    crate::storage::save(&root.join("workspace.json"), &saved).unwrap();
    let job = start(
        &store,
        root,
        json!({"requestId":"first","workspaceId":"project","agentId":agent,"text":"remember this"}),
    );
    assert!(job.spec.request.resume_id.is_none());
    (store, job)
}

#[test]
fn local_acp_restarts_without_a_renderer_keep_the_first_native_thread() {
    for agent in ["qwen", "opencode"] {
        let root = crate::data_paths::scratch(&format!("acp-{}", uuid::Uuid::new_v4())).unwrap();
        let (store, first) = first(root.path(), agent);
        let session = first.spec.request.session_id.clone();
        let receipt = json!({"id":"thread-a","acpCanRestore":true});
        complete(&store, &first, receipt.clone(), "succeeded");
        drop(store);
        for request in ["second", "third"] {
            let store = open(root.path());
            let job = start(
                &store,
                root.path(),
                json!({"sessionId":session,"requestId":request,"text":"continue"}),
            );
            assert_eq!(job.spec.request.resume_id.as_deref(), Some("thread-a"));
            assert_eq!(job.spec.request.prompt, "continue");
            complete(&store, &job, receipt.clone(), "succeeded");
        }
    }
}

#[test]
fn local_acp_replays_without_bound_capability_or_matching_execution() {
    for case in [
        "legacy",
        "unsupported",
        "wrong-thread",
        "foreign",
        "failed",
        "cancelled",
        "model",
        "directory",
        "account",
        "invalidated",
        "projected",
        "different-agent",
        "non-acp",
        "permission",
        "stale",
    ] {
        let root = crate::data_paths::scratch(&format!("acp-{}", uuid::Uuid::new_v4())).unwrap();
        let (store, job) = first(root.path(), "qwen");
        let session = &job.spec.request.session_id;
        let receipt = match case {
            "legacy" => json!({"id":"thread-a"}),
            "unsupported" => json!({"id":"thread-a","acpCanRestore":false}),
            "wrong-thread" => json!({"id":"other","acpCanRestore":true}),
            _ => json!({"id":"thread-a","acpCanRestore":true}),
        };
        let status = if matches!(case, "failed" | "cancelled") {
            case
        } else {
            "succeeded"
        };
        complete(&store, &job, receipt, status);
        let db = store.connection().unwrap();
        let file = root.path().join("workspace.json");
        let mut saved = crate::host_snapshot::load(&file, &store).unwrap();
        let mut args = json!({"sessionId":session,"requestId":"second","text":"continue"});
        match case {
            "foreign" => {
                db.execute("UPDATE remote_tasks SET room='paired'", [])
                    .unwrap();
            }
            "model" => args["nativeModel"] = json!("different-model"),
            "directory" => {
                let sub = root.path().join("other");
                std::fs::create_dir(&sub).unwrap();
                saved["workspaces"][0]["path"] = json!(sub);
            }
            "account" => saved["agents"][0]["env"] = json!({"TEST_ACCOUNT":"other"}),
            "invalidated" => {
                saved["sessions"][0]["nativeContextInvalidated"] = json!({"commandId":"reset"})
            }
            "projected" => {
                saved["sessions"][0]["messages"] =
                    json!([{"role":"user","id":"recorded","time":0,"blocks":[]}])
            }
            "different-agent" => {
                saved["agents"].as_array_mut().unwrap().push(json!({"id":"opencode","name":"Test","protocol":"acp","command":"opencode","args":["acp"]}));
                args["agentId"] = json!("opencode");
            }
            "non-acp" => saved["agents"][0]["protocol"] = json!("codex"),
            "permission" => {
                db.execute("UPDATE host_queue_jobs SET document=json_set(document,'$.request.permissionMode','full')",[]).unwrap();
            }
            "stale" => {
                db.execute("UPDATE host_queue_jobs SET dispatch_sequence=0", [])
                    .unwrap();
            }
            _ => {}
        }
        crate::storage::save(&file, &saved).unwrap();
        let next = start(&store, root.path(), args);
        assert!(next.spec.request.resume_id.is_none(), "{case}");
        assert!(next.spec.request.prompt.contains("remember this"), "{case}");
    }
}

#[test]
fn local_acp_does_not_admit_a_stale_thread_during_another_run() {
    let root = crate::data_paths::scratch(&format!("acp-{}", uuid::Uuid::new_v4())).unwrap();
    let (store, job) = first(root.path(), "opencode");
    let session = &job.spec.request.session_id;
    complete(
        &store,
        &job,
        json!({"id":"thread-a","acpCanRestore":true}),
        "succeeded",
    );
    store
        .claim("another", session, "agent.run", &json!({}))
        .unwrap();
    let (accepted, _) = remote_tasks::submit(
        &store,
        &root.path().join("workspace.json"),
        &Caller::Local,
        json!({"sessionId":session,"requestId":"second","text":"continue"}),
    )
    .unwrap();
    let document: String = store.connection().unwrap().query_row(
        "SELECT document FROM host_queue_jobs WHERE json_extract(document,'$.request.runId')=?1",
        [accepted["runId"].as_str().unwrap()], |row| row.get(0),
    ).unwrap();
    let next: PreparedTurn = serde_json::from_str(&document).unwrap();
    assert!(next.request.resume_id.is_none());
    assert!(next.request.prompt.contains("remember this"));
}

#[test]
fn local_openclaude_resume_requires_the_persisted_final_answer() {
    const MESSAGE: &str = "msg_0123456789abcdef0123456789abcdef";
    const ANSWER: &str = "previous answer";
    for case in [
        "persisted",
        "missing",
        "older-id",
        "older-text",
        "disabled",
        "orphan",
        "wrong-input",
    ] {
        let temp = crate::data_paths::scratch(&format!("oc-{}", uuid::Uuid::new_v4())).unwrap();
        let root = temp.path();
        let config = root.join("openclaude");
        let cwd = root.join("Project 中文 🚀");
        std::fs::create_dir(&cwd).unwrap();
        let cwd = dunce::canonicalize(cwd).unwrap();
        let store = open(root);
        let args = if case == "disabled" {
            vec!["--no-session-persistence"]
        } else {
            vec![]
        };
        let saved = json!({
            "version":1,"hostEventCursor":0,"hostSessionRevision":0,
            "agents":[{"id":"openclaude","name":"OpenClaude","protocol":"claude",
                "command":"openclaude","args":args,"env":{"OPENCLAUDE_CONFIG_DIR":config}}],
            "profiles":[],"roles":[],"resources":[],"plugins":[],"sessions":[],
            "workspaces":[{"id":"project","name":"QA","path":cwd}]
        });
        crate::storage::save(&root.join("workspace.json"), &saved).unwrap();
        let job = start(
            &store,
            root,
            json!({"requestId":"first","workspaceId":"project","agentId":"openclaude","text":"remember this"}),
        );
        let request = &job.spec.request;
        let run = &request.run_id;
        let thread = uuid::Uuid::new_v4().to_string();
        store
            .claim(run, &request.session_id, "agent.run", &json!({}))
            .unwrap();
        store.transition(run, "running", &Value::Null).unwrap();
        store
            .append(run, "agent.session", &json!({"id":thread}))
            .unwrap();
        store
            .append(
                run,
                "agent.text",
                &json!({
                    "id":format!("claude:{MESSAGE}:0"),"text":ANSWER,"delta":false
                }),
            )
            .unwrap();
        store.transition(run, "succeeded", &json!({})).unwrap();
        finish(
            &store,
            &job.entry.message_id,
            TurnResult {
                status: "succeeded".into(),
                thread: Some(thread.clone()),
                goal: None,
                text: ANSWER.into(),
            },
        )
        .unwrap();
        drop(store);

        if case != "missing" {
            let key: String = request
                .cwd
                .encode_utf16()
                .map(|unit| {
                    char::from_u32(u32::from(unit))
                        .filter(char::is_ascii_alphanumeric)
                        .unwrap_or('-')
                })
                .collect();
            let dir = config.join("projects").join(key);
            std::fs::create_dir_all(&dir).unwrap();
            let id = if case == "older-id" {
                "msg_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            } else {
                MESSAGE
            };
            let text = if case == "older-text" {
                "old answer"
            } else {
                ANSWER
            };
            let input_id = uuid::Uuid::new_v4().to_string();
            let input = if case == "wrong-input" {
                "other prompt"
            } else {
                &request.prompt
            };
            let user = json!({
                "type":"user","sessionId":thread,"cwd":request.cwd,"isSidechain":false,
                "uuid":input_id,"parentUuid":null,"timestamp":"2026-01-01T00:00:00Z",
                "message":{"role":"user","content":[{"type":"text","text":input}]}
            });
            let parent = (case != "orphan").then_some(input_id);
            let row = json!({
                "type":"assistant","sessionId":thread,"cwd":request.cwd,"isSidechain":false,
                "uuid":uuid::Uuid::new_v4().to_string(),"parentUuid":parent,"timestamp":"2026-01-01T00:00:01Z",
                "message":{"id":id,"role":"assistant","model":"test-model","stop_reason":"end_turn",
                    "content":[{"type":"text","text":text}]}
            });
            let log = if case == "orphan" {
                format!("{row}\n")
            } else {
                format!("{user}\n{row}\n")
            };
            std::fs::write(dir.join(format!("{thread}.jsonl")), log).unwrap();
        }
        let store = open(root);
        let next = start(
            &store,
            root,
            json!({"sessionId":request.session_id,"requestId":"second","text":"continue"}),
        )
        .spec
        .request;
        if case == "persisted" {
            assert_eq!(next.resume_id.as_deref(), Some(thread.as_str()));
            assert_eq!(next.prompt, "continue");
        } else {
            assert!(next.resume_id.is_none(), "{case}");
            assert!(next.prompt.contains("remember this"), "{case}");
            assert!(next.prompt.contains(ANSWER), "{case}");
        }
    }
}
