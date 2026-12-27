use super::*;
use std::fs;

struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("lumo-history-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&p).unwrap();
        Self(p)
    }
    fn file(&self, name: &str, text: &str) -> PathBuf {
        let p = self.0.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, text).unwrap();
        p
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn agent(id: &str, protocol: &str) -> Agent {
    serde_json::from_value(json!({"id":id,"name":id,"protocol":protocol,"command":"uninstalled-history-fixture","args":[],"env":{}})).unwrap()
}
fn parsed(agent: &Agent, path: &Path) -> parse::Transcript {
    let mut p = parse::Transcript::new(&agent.name, 1, None);
    files::read(path, &mut p, false).unwrap();
    p.finish().unwrap()
}

#[test]
fn codex_preview_uses_the_request_title_and_keeps_injected_context() {
    let tmp = Sandbox::new();
    let rows = [
        json!({"type":"session_meta","payload":{"id":"native","cwd":"/project"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>context</environment_context>"}]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /project\nproject rules"}]}}),
        json!({"type":"event_msg","payload":{"type":"user_message","message":"Fix the navigation bug"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Fix the navigation bug"}]}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Fixed"}]}}),
    ];
    let raw = rows
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    let path = tmp.file("sessions/task.jsonl", &raw);
    let a = agent("codex", "codex");
    let (items, warnings) = files::discover(&a, Some(tmp.0.to_str().unwrap())).unwrap();
    assert!(warnings.is_empty());
    assert_eq!(items[0].title, "Fix the navigation bug");
    let p = parsed(&a, &path);
    assert_eq!(p.title, "Fix the navigation bug");
    assert_eq!(p.messages.len(), 4);
    assert!(p.messages[0]["blocks"][0]["text"]
        .as_str()
        .unwrap()
        .contains("<environment_context>"));
    assert_eq!(fs::read_to_string(&path).unwrap(), raw);
}

#[test]
fn every_bundled_agent_has_native_history_discovery_and_no_installation_requirement() {
    let tmp = Sandbox::new();
    let catalog: Value =
        serde_json::from_str(include_str!("../../resources/cli-installers.json")).unwrap();
    let ids = catalog["agents"].as_array().unwrap();
    assert!(!ids.is_empty());
    for row in ids {
        let mut a = agent(row["id"].as_str().unwrap(), "acp");
        a.env.insert("OPENCLAUDE_CONFIG_DIR".into(), String::new());
        a.env.insert("QWEN_HOME".into(), String::new());
        assert!(
            !files::roots(&a, &tmp.0).is_empty(),
            "missing source: {}",
            a.id
        );
    }
    let mut openclaude = agent("openclaude", "claude");
    openclaude
        .env
        .insert("OPENCLAUDE_CONFIG_DIR".into(), String::new());
    let roots = files::roots(&openclaude, &tmp.0);
    assert_eq!(roots, [tmp.0.join(".openclaude/projects")]);
    assert!(
        roots
            .iter()
            .all(|p| !p.to_string_lossy().contains("/.claude/")),
        "OpenClaude must not borrow Claude's history"
    );
}

#[test]
fn qwen_history_uses_only_the_selected_home_unless_a_directory_is_chosen() {
    let tmp = Sandbox::new();
    let raw = r#"{"type":"user","message":{"role":"user","parts":[{"text":"question"}]}}"#;
    let selected = tmp.file("Qwen 工作/projects/demo/chats/selected.jsonl", raw);
    let manual = tmp.file("manual/another.jsonl", raw);
    let mut a = agent("qwen", "acp");
    let dir = tmp.0.join("Qwen 工作");
    a.env
        .insert("QWEN_HOME".into(), dir.to_string_lossy().into_owned());
    assert_eq!(
        files::roots(&a, &tmp.0),
        [dir.join("projects"), dir.join("tmp")]
    );
    let manual_dir = tmp.0.join("manual");
    for (directory, expected) in [(None, selected), (manual_dir.to_str(), manual)] {
        let (items, warnings) = files::discover(&a, directory).unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(items.len(), 1);
        assert_eq!(
            Path::new(&items[0].source),
            expected.canonicalize().unwrap()
        );
        assert_eq!(fs::read_to_string(expected).unwrap(), raw);
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dir.join("projects"), tmp.0.join("alias")).unwrap();
        a.env
            .insert("QWEN_HOME".into(), "~/alias/../Qwen 工作".into());
        assert_eq!(files::roots(&a, &tmp.0)[0], dir.join("projects"));
    }
}

#[test]
fn relative_qwen_home_never_imports_a_same_named_profile_from_home() {
    let tmp = Sandbox::new();
    let home = tmp.0.join("user");
    let project = tmp.0.join("workspace");
    let profile = project.join("qwen-profile");
    let mut a = agent("qwen", "acp");
    a.env.insert("QWEN_HOME".into(), "qwen-profile".into());
    for (base, marker) in [("user", "from-home"), ("workspace", "from-workspace")] {
        tmp.file(
            &format!("{base}/qwen-profile/projects/demo/chats/{marker}.jsonl"),
            &json!({"type":"user","message":{"role":"user","parts":[{"text":marker}]}}).to_string(),
        );
    }
    let error = files::discover_from_home(&a, None, &home).err().expect(
        "global import cannot resolve the session cwd or fall back to ACP in the home directory",
    );
    assert!(error.contains("QWEN_HOME") && error.contains("绝对路径"));
    let absolute = project.join("missing/../qwen-profile");
    for (setting, directory) in [
        ("qwen-profile", profile.to_str()),
        (profile.to_str().unwrap(), None),
        (absolute.to_str().unwrap(), None),
    ] {
        a.env.insert("QWEN_HOME".into(), setting.into());
        let (items, warnings) = files::discover_from_home(&a, directory, &home).unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(items.len(), 1);
        assert_eq!(
            Path::new(&items[0].source),
            profile
                .join("projects/demo/chats/from-workspace.jsonl")
                .canonicalize()
                .unwrap()
        );
    }
}

#[test]
fn qwen_history_expands_only_home_relative_paths_without_a_session_cwd() {
    let tmp = Sandbox::new();
    let mut a = agent("qwen", "acp");
    for (value, child) in [
        ("", ".qwen"),
        ("~", ""),
        ("~/profile A", "profile A"),
        ("~//profile A///nested", "profile A/nested"),
        (r"~\profile B\child", "profile B/child"),
        ("~/missing/../profile", "profile"),
        (r"~\missing\..\profile", "profile"),
    ] {
        a.env.insert("QWEN_HOME".into(), value.into());
        let dir = tmp.0.join(child);
        assert_eq!(
            files::roots(&a, &tmp.0),
            [dir.join("projects"), dir.join("tmp")],
            "{value:?}"
        );
    }
    for value in [
        "a/b/../../profile",
        "relative/~/data",
        "  ",
        ".",
        "..",
        "~other/data",
    ] {
        a.env.insert("QWEN_HOME".into(), value.into());
        assert!(files::roots(&a, &tmp.0).is_empty(), "{value:?}");
    }
    let root = tmp.0.ancestors().last().unwrap();
    let absolute = root.join("../../missing/../profile");
    a.env
        .insert("QWEN_HOME".into(), absolute.to_string_lossy().into_owned());
    assert_eq!(files::roots(&a, &tmp.0)[0], root.join("profile/projects"));
    #[cfg(windows)]
    {
        a.env.clear();
        for value in ["C:profile", r"\profile", "/profile"] {
            a.env.insert("qwen_home".into(), value.into());
            assert!(files::roots(&a, &tmp.0).is_empty(), "{value:?}");
        }
        a.env.insert(
            "qwen_home".into(),
            r"\\server\share\..\missing\..\profile".into(),
        );
        assert_eq!(
            files::roots(&a, &tmp.0)[0],
            Path::new(r"\\server\share\profile\projects")
        );
        a.env.insert("qwen_home".into(), "~/C:/outside".into());
        let paths = files::roots(&a, &tmp.0);
        assert_eq!(paths.len(), 2);
        assert!(paths.iter().all(|path| path.starts_with(&tmp.0)));
    }
}

#[test]
fn claude_parallel_tool_results_survive_main_chain_selection() {
    let mut p = parse::Transcript::new("Claude", 1, None);
    for row in [
        json!({"uuid":"u","parentUuid":null,"message":{"role":"user","content":"question"}}),
        json!({"uuid":"a","parentUuid":"u","message":{"id":"batch","role":"assistant","content":[{"type":"tool_use","id":"call-1","name":"read","input":{}},{"type":"tool_use","id":"call-2","name":"read","input":{}}]}}),
        json!({"uuid":"r1","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call-1","content":"first result"}]}}),
        json!({"uuid":"r2","parentUuid":"a","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call-2","content":"second result"}]}}),
        json!({"uuid":"done","parentUuid":"r2","message":{"role":"assistant","content":"answer"}}),
    ] {
        p.push(row).unwrap();
    }
    let p = p.finish().unwrap();
    let text = serde_json::to_string(&p.messages).unwrap();
    assert!(text.contains("first result"));
    assert!(text.contains("second result"));
    assert_eq!(p.messages.len(), 5);
}

#[test]
fn imports_cursor_blob_store_and_kiro_payload_records() {
    let tmp = Sandbox::new();
    let path = tmp.0.join("store.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE meta(key TEXT,value TEXT);CREATE TABLE blobs(id TEXT,data BLOB)",
    )
    .unwrap();
    let meta = json!({"agentId":"cursor-native","name":"Cursor task","latestRootBlobId":"root"})
        .to_string();
    let hex = meta
        .as_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    db.execute("INSERT INTO meta VALUES('0',?1)", [hex])
        .unwrap();
    let mut root = vec![10, 1, 1, 10, 1, 2];
    // Cursor stores file URLs. Windows needs a drive letter to resolve a local path.
    let (uri, expected_cwd) = if cfg!(windows) {
        ("file:///C:/Cursor%20Project", r"C:\Cursor Project")
    } else {
        ("file:///project", "/project")
    };
    root.extend([74, uri.len() as u8]);
    root.extend_from_slice(uri.as_bytes());
    db.execute("INSERT INTO blobs VALUES('root',?1)", [root])
        .unwrap();
    for (id, role, text) in [("01", "user", "question"), ("02", "assistant", "answer")] {
        db.execute(
            "INSERT INTO blobs VALUES(?1,?2)",
            rusqlite::params![id, json!({"role":role,"content":text}).to_string()],
        )
        .unwrap();
    }
    drop(db);
    let mut p = parse::Transcript::new("Cursor", 1, None);
    databases::read(&path, "cursor-native", None, &mut p).unwrap();
    let p = p.finish().unwrap();
    assert_eq!(p.messages.len(), 2);
    assert_eq!(p.cwd, expected_cwd);
    let mut p = parse::Transcript::new("Kiro", 1, None);
    for (kind, text) in [("user", "question"), ("assistant", "answer")] {
        p.push(json!({"payload":{"type":kind,"content":text}}))
            .unwrap();
    }
    assert_eq!(p.finish().unwrap().messages.len(), 2);
}

#[test]
fn file_families_import_user_answers_and_tools_without_source_mutation() {
    let tmp = Sandbox::new();
    let fixtures=[
        ("codex","codex",concat!("{\"type\":\"session_meta\",\"payload\":{\"id\":\"native\",\"cwd\":\"/project\"}}\n","{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"question\"}]}}\n","{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"answer\"}]}}\n")),
        ("claude","claude","{\"type\":\"user\",\"uuid\":\"u\",\"parentUuid\":null,\"message\":{\"role\":\"user\",\"content\":\"question\"}}\n{\"type\":\"assistant\",\"uuid\":\"a\",\"parentUuid\":\"u\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"answer\"}]}}\n"),
        ("qwen","acp","{\"type\":\"user\",\"message\":{\"role\":\"user\",\"parts\":[{\"text\":\"question\"}]}}\n{\"type\":\"assistant\",\"message\":{\"role\":\"model\",\"parts\":[{\"text\":\"answer\"},{\"functionCall\":{\"name\":\"read\",\"args\":{}}}]}}\n"),
        ("pi","acp","{\"type\":\"session\",\"version\":3,\"id\":\"native\",\"cwd\":\"/project\"}\n{\"type\":\"message\",\"id\":\"u\",\"parentId\":null,\"message\":{\"role\":\"user\",\"content\":\"question\"}}\n{\"type\":\"message\",\"id\":\"a\",\"parentId\":\"u\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"answer\"}]}}\n"),
        ("kimi","acp","{\"role\":\"user\",\"content\":\"question\"}\n{\"role\":\"assistant\",\"content\":\"answer\"}\n"),
    ];
    for (name, protocol, raw) in fixtures {
        let path = tmp.file(&format!("{name}/session.jsonl"), raw);
        let p = parsed(&agent(name, protocol), &path);
        assert_eq!(p.messages[0]["role"], "user", "{name}");
        assert_eq!(p.messages[1]["role"], "assistant", "{name}");
        assert_eq!(p.messages[1]["blocks"][0]["text"], "answer", "{name}");
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
    }
    for name in ["gemini", "cline"] {
        let value = if name == "gemini" {
            json!({"sessionId":"native","messages":[{"id":"u","type":"user","content":"question"},{"id":"a","type":"gemini","content":"answer"}]})
        } else {
            json!([{"role":"user","content":"question"},{"role":"assistant","content":[{"type":"text","text":"answer"}]}])
        };
        let path = tmp.file(
            &format!("{name}/api_conversation_history.json"),
            &value.to_string(),
        );
        let p = parsed(&agent(name, "acp"), &path);
        assert_eq!(p.messages.len(), 2);
    }
}

#[test]
fn imports_hermes_opencode_and_deveco_sqlite_read_only() {
    let tmp = Sandbox::new();
    for name in ["hermes", "opencode", "deveco"] {
        let path = if name == "deveco" {
            let directory = tmp.0.join("data/deveco");
            fs::create_dir_all(&directory).unwrap();
            directory.join("deveco-stable.db")
        } else {
            tmp.0.join(format!("{name}.db"))
        };
        let db = rusqlite::Connection::open(&path).unwrap();
        if name == "hermes" {
            db.execute_batch("CREATE TABLE sessions(id TEXT,title TEXT,cwd TEXT);CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp INTEGER);INSERT INTO sessions VALUES('s','old task','/project');INSERT INTO messages VALUES(1,'s','user','question',1000);INSERT INTO messages VALUES(2,'s','assistant','answer',1001);").unwrap();
        } else {
            db.execute_batch("CREATE TABLE session(id TEXT,title TEXT,directory TEXT);CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT);CREATE TABLE part(id TEXT,message_id TEXT,time_created INTEGER,data TEXT);INSERT INTO session VALUES('s','old task','/project');INSERT INTO message VALUES('u','s',1,'{\"role\":\"user\"}');INSERT INTO message VALUES('a','s',2,'{\"role\":\"assistant\"}');INSERT INTO part VALUES('p1','u',1,'{\"type\":\"text\",\"text\":\"question\"}');INSERT INTO part VALUES('p2','a',2,'{\"type\":\"text\",\"text\":\"answer\"}');").unwrap();
        }
        drop(db);
        let before = fs::read(&path).unwrap();
        let mut a = agent(name, "acp");
        if name == "deveco" {
            a.env.insert(
                "XDG_DATA_HOME".into(),
                tmp.0.join("data").to_string_lossy().into_owned(),
            );
            let (discovered, warnings) = files::discover(&a, None).unwrap();
            assert!(warnings.is_empty(), "{warnings:?}");
            assert_eq!(discovered.len(), 1);
            assert_eq!(discovered[0].title, "old task");
        }
        let list = databases::list(&a, &path).unwrap();
        assert_eq!(list.len(), 1);
        let mut p = parse::Transcript::new(name, 1, None);
        databases::read(&path, "s", Some(&list[0].revision), &mut p).unwrap();
        let p = p.finish().unwrap();
        assert_eq!(p.messages.len(), 2);
        if name != "hermes" {
            assert_eq!(p.messages[0]["time"], 1000);
            assert_eq!(p.messages[1]["time"], 2000);
        }
        assert_eq!(fs::read(&path).unwrap(), before);
    }
}

#[test]
fn import_publication_survives_restarts_and_does_not_duplicate_or_bind_native_state() {
    let tmp = Sandbox::new();
    let file = tmp.0.join("workspace.json");
    let store = host_store::HostStore::open(&tmp.0.join("host")).unwrap();
    let mut snapshot = json!({"version":1,"sessions":[],"workspaces":[{"id":"w","path":"/mapped"}],"agents":[],"profiles":[],"roles":[],"resources":[],"plugins":[],"hostEventCursor":0});
    crate::host_snapshot::save(&file, &store, &mut snapshot).unwrap();
    let path=tmp.file("source/session.jsonl","{\"role\":\"user\",\"content\":\"old question\"}\n{\"role\":\"assistant\",\"content\":\"old answer\"}\n");
    let a = agent("kimi", "acp");
    let item = files::discover(&a, path.parent().unwrap().to_str())
        .unwrap()
        .0
        .remove(0);
    let (id, events) = publish(&file, &store, &a, &item, parsed(&a, &path), "w").unwrap();
    assert!(id.is_some());
    assert_eq!(events.len(), 1);
    let saved = crate::host_snapshot::load_compact(&file, &store).unwrap();
    let session = &saved["sessions"][0];
    assert_eq!(session["nativeIds"], json!({}));
    assert_eq!(session["directory"], "/mapped");
    assert_eq!(session["status"], "idle");
    assert_eq!(session["messages"].as_array().unwrap().len(), 2);
    assert!(publish(&file, &store, &a, &item, parsed(&a, &path), "w")
        .unwrap()
        .0
        .is_none());
    assert_eq!(
        crate::host_snapshot::load_compact(&file, &store).unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let mut changed = item.clone();
    changed.revision.push_str("-next");
    assert!(publish(&file, &store, &a, &changed, parsed(&a, &path), "w")
        .unwrap()
        .0
        .is_some());
    assert_eq!(
        crate::host_snapshot::load_compact(&file, &store).unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let saved = crate::host_snapshot::load_compact(&file, &store).unwrap();
    let ids = saved["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|s| s["messages"].as_array().unwrap())
        .map(|m| m["id"].as_str().unwrap())
        .collect::<HashSet<_>>();
    assert_eq!(
        ids.len(),
        4,
        "message IDs must be unique across imported sessions"
    );
}

#[test]
fn corrupt_records_and_symlinks_are_not_imported_as_partial_history() {
    let tmp = Sandbox::new();
    let a = agent("codex", "codex");
    let path = tmp.file(
        "broken.jsonl",
        "{\"role\":\"user\",\"content\":\"valid prefix\"}\n{broken\n",
    );
    let mut p = parse::Transcript::new("codex", 1, None);
    assert!(files::read(&path, &mut p, false).is_err());
    #[cfg(unix)]
    {
        let link = tmp.0.join("linked.jsonl");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(files::version(&link).is_err());
        let rows = files::discover(&a, Some(tmp.0.to_str().unwrap()))
            .unwrap()
            .0;
        assert!(rows.iter().all(|r| r.source != link.to_string_lossy()));
    }
}

#[test]
fn archiving_codex_history_does_not_change_import_identity() {
    let tmp = Sandbox::new();
    let path=tmp.file("sessions/a.jsonl","{\"type\":\"session_meta\",\"payload\":{\"id\":\"stable-id\"}}\n{\"role\":\"user\",\"content\":\"question\"}\n");
    let mut a = agent("codex", "codex");
    a.env
        .insert("CODEX_HOME".into(), tmp.0.to_string_lossy().into());
    let first = files::discover(&a, None).unwrap().0.remove(0);
    fs::create_dir_all(tmp.0.join("archived_sessions")).unwrap();
    fs::rename(path, tmp.0.join("archived_sessions/b.jsonl")).unwrap();
    let next = files::discover(&a, None).unwrap().0.remove(0);
    assert_eq!(first.id, next.id);
    assert_eq!(first.command(), next.command());
}

#[test]
fn only_native_codex_rollout_conversion_allows_a_new_copy() {
    let tmp = Sandbox::new();
    tmp.file(
        "renamed.jsonl",
        concat!(
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"native\"}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":\"question\"}}\n",
        ),
    );
    tmp.file(
        "rollout-export.jsonl",
        "{\"role\":\"user\",\"content\":\"ordinary transcript\"}\n",
    );
    let a = agent("custom-codex", "codex");
    let (items, warnings) = files::discover(&a, tmp.0.to_str()).unwrap();
    assert!(warnings.is_empty());
    assert_eq!(items.len(), 2);

    let rollout = items
        .iter()
        .find(|item| item.source.ends_with("renamed.jsonl"))
        .unwrap();
    let mut previous = rollout.clone();
    previous.format_version = IMPORT_FORMAT_VERSION;
    assert_ne!(rollout.command(), previous.command());
    assert_ne!(rollout.session_id(), previous.session_id());

    let ordinary = items
        .iter()
        .find(|item| item.source.ends_with("rollout-export.jsonl"))
        .unwrap();
    let previous_fingerprint = hash(&format!("2\0{}\0{}", ordinary.id, ordinary.revision));
    assert_eq!(
        ordinary.command(),
        format!("history-import-{previous_fingerprint}")
    );
    assert_eq!(
        ordinary.session_id(),
        format!("imported-{previous_fingerprint}")
    );
}

#[test]
fn dsh_reads_concatenated_zstd_frames_and_selects_highest_generation() {
    let tmp = Sandbox::new();
    let dir = tmp.0.join("sessions/project/native");
    fs::create_dir_all(&dir).unwrap();
    let header=json!({"type":"session","version":4,"id":"dsh-native","createdAt":1797292800000u64,"cwd":"/project","isSeeded":false,"delegationDepth":0}).to_string()+"\n";
    let events=[json!({"type":"user/message","seq":0,"data":{"role":"user","content":"question"}}),json!({"type":"assistant/message","seq":1,"data":{"message":{"role":"assistant","content":"answer"}}})].iter().map(|v|v.to_string()+"\n").collect::<String>();
    let mut bytes = zstd::stream::encode_all(header.as_bytes(), 0).unwrap();
    bytes.extend(zstd::stream::encode_all(events.as_bytes(), 0).unwrap());
    let path = dir.join("session.v4.jsonl.zstd");
    fs::write(&path, &bytes).unwrap();
    fs::write(dir.join("session.v3.jsonl"), header).unwrap();
    let a = agent("dsh", "acp");
    let list = files::discover(&a, Some(tmp.0.to_str().unwrap()))
        .unwrap()
        .0;
    assert_eq!(list.len(), 1);
    assert!(list[0].source.ends_with("session.v4.jsonl.zstd"));
    let p = parsed(&a, &path);
    assert_eq!(p.messages.len(), 2);
    assert_eq!(p.messages[1]["blocks"][0]["text"], "answer");
    assert_eq!(fs::read(path).unwrap(), bytes);
}

#[test]
fn openclaude_history_never_defaults_to_a_claude_code_or_process_directory() {
    let tmp = Sandbox::new();
    let mut a = agent("openclaude", "claude");
    a.env.insert(
        "CLAUDE_CONFIG_DIR".into(),
        tmp.0.to_string_lossy().into_owned(),
    );
    a.env.insert("OPENCLAUDE_CONFIG_DIR".into(), String::new());
    assert_eq!(
        files::roots(&a, &tmp.0),
        [tmp.0.join(".openclaude/projects")]
    );
    a.env
        .insert("OPENCLAUDE_CONFIG_DIR".into(), "relative".into());
    assert!(files::roots(&a, &tmp.0).is_empty());
    #[cfg(windows)]
    for relative in [r"\profile", "D:profile"] {
        a.env
            .insert("OPENCLAUDE_CONFIG_DIR".into(), relative.into());
        assert!(files::roots(&a, &tmp.0).is_empty());
    }
    let dir = tmp.0.join("OpenClaude 工作");
    a.env.insert(
        "OPENCLAUDE_CONFIG_DIR".into(),
        dir.to_string_lossy().into_owned(),
    );
    assert_eq!(files::roots(&a, &tmp.0), [dir.join("projects")]);
}

#[test]
fn sqlite_updates_are_scoped_to_the_conversation_and_read_rejects_stale_revision() {
    let tmp = Sandbox::new();
    let path = tmp.0.join("state.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE sessions(id TEXT,title TEXT);CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp INTEGER);INSERT INTO sessions VALUES('a','A'),('b','B');INSERT INTO messages VALUES(1,'a','user','question',100);INSERT INTO messages VALUES(2,'b','user','other',101);").unwrap();
    let agent = agent("hermes", "acp");
    let first = databases::list(&agent, &path).unwrap();
    let old = first.iter().find(|r| r.title == "A").unwrap();
    db.execute_batch("INSERT INTO messages VALUES(3,'b','assistant','unrelated update',102)")
        .unwrap();
    let next = databases::list(&agent, &path).unwrap();
    let current = next.iter().find(|r| r.title == "A").unwrap();
    assert_eq!(old.revision, current.revision);
    let mut p = parse::Transcript::new("Hermes", 1, None);
    databases::read(&path, "a", Some(&old.revision), &mut p).unwrap();
    db.execute_batch("INSERT INTO messages VALUES(4,'a','assistant','answer',103)")
        .unwrap();
    let mut p = parse::Transcript::new("Hermes", 1, None);
    assert!(databases::read(&path, "a", Some(&old.revision), &mut p).is_err());
    let next = databases::list(&agent, &path).unwrap();
    assert_ne!(
        old.revision,
        next.iter().find(|r| r.title == "A").unwrap().revision
    );
}

#[test]
fn pi_context_edits_only_apply_on_the_selected_branch() {
    let mut p = parse::Transcript::new("Pi", 1, None);
    for row in [
        json!({"id":"u","parentId":null,"message":{"role":"user","content":"question"}}),
        json!({"id":"a","parentId":"u","message":{"role":"assistant","content":"original answer"}}),
        json!({"type":"context_edit","id":"discarded","parentId":"a","targetId":"a","replacement":{"content":"wrong branch edit"}}),
        json!({"id":"b","parentId":"a","message":{"role":"user","content":"continue"}}),
        json!({"type":"context_edit","id":"kept","parentId":"b","targetId":"u","replacement":{"content":"updated question"}}),
    ] {
        p.push(row).unwrap();
    }
    let p = p.finish().unwrap();
    assert_eq!(p.messages[0]["blocks"][0]["text"], "updated question");
    assert_eq!(p.messages[1]["blocks"][0]["text"], "original answer");
    assert!(!serde_json::to_string(&p.messages)
        .unwrap()
        .contains("wrong branch edit"));
}

#[test]
fn legacy_opencode_rejects_paths_outside_its_store() {
    let tmp = Sandbox::new();
    fs::create_dir_all(tmp.0.join("storage/message")).unwrap();
    tmp.file(
        "outside/a.json",
        &json!({"id":"u","role":"user","content":"outside data"}).to_string(),
    );
    let path = tmp.file(
        "storage/session/project/a.json",
        &json!({"id":"../../outside","directory":"/project"}).to_string(),
    );
    let mut p = parse::Transcript::new("OpenCode", 1, None);
    assert!(files::read(&path, &mut p, false).is_err());
    #[cfg(unix)]
    {
        let path = tmp.file(
            "storage/session/project/a.json",
            &json!({"id":"native","directory":"/project"}).to_string(),
        );
        std::os::unix::fs::symlink(tmp.0.join("outside"), tmp.0.join("storage/message/native"))
            .unwrap();
        let mut p = parse::Transcript::new("OpenCode", 1, None);
        assert!(files::read(&path, &mut p, false).is_err());
    }
}

#[test]
fn codex_pairs_compacted_tool_calls_without_crossing_turns() {
    let tmp = Sandbox::new();
    let mut p = parse::Transcript::new("Codex", 1, Some(&tmp.0));
    let input = "large patch ".repeat(1800);
    let output = "large output ".repeat(1800);
    for row in [
        json!({"type":"response_item","payload":{"type":"custom_tool_call","id":"item-one","call_id":"call","name":"apply_patch","input":input}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call","output":output}}),
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"next"}}),
        json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call","output":"unmatched result"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":"next answer"}}),
    ] {
        p.push(row).unwrap();
    }
    let messages = p.finish().unwrap().messages;
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0]["blocks"].as_array().unwrap().len(), 1);
    let tool = &messages[0]["blocks"][0];
    let full =
        crate::transcript_payload::read(&tmp.0, tool["textSource"].as_str().unwrap()).unwrap();
    let payload: Value = serde_json::from_str(&full).unwrap();
    assert_eq!(payload["input"], input);
    assert_eq!(payload["output"], output);
    assert_eq!(tool["status"], "completed");
    assert_eq!(messages[1]["blocks"][0]["title"], "工具调用结果");
    assert!(messages[1]["blocks"][0]["text"]
        .as_str()
        .unwrap()
        .contains("unmatched result"));
    assert_eq!(messages[1]["blocks"][1]["text"], "next answer");
}

#[test]
fn codex_reports_failure_in_batched_command_outputs() {
    let mut p = parse::Transcript::new("Codex", 1, None);
    let command_output = |code, output| {
        json!({"type":"input_text","text":json!({
            "chunk_id":"fixture","wall_time_seconds":0.1,"exit_code":code,"output":output
        }).to_string()})
    };
    p.push(json!({"type":"response_item","payload":{
        "type":"custom_tool_call","name":"exec","call_id":"batch","input":"run two commands"
    }}))
    .unwrap();
    p.push(json!({"type":"response_item","payload":{
        "type":"custom_tool_call_output","call_id":"batch","output":[
            {"type":"input_text","text":"batched output"},
            command_output(2, "first command failed"),
            command_output(0, "second command succeeded")
        ]
    }}))
    .unwrap();
    let messages = p.finish().unwrap().messages;
    let tool = &messages[0]["blocks"][0];
    let data: Value = serde_json::from_str(tool["text"].as_str().unwrap()).unwrap();
    assert_eq!(tool["status"], "failed");
    assert_eq!(data["exitCode"], 2);
    assert_eq!(data["output"][0]["text"], "batched output");
    assert_eq!(data["output"][1]["text"], "first command failed");
    assert_eq!(data["output"][2]["text"], "second command succeeded");
}

#[test]
fn codex_rollback_removes_abandoned_turns_and_keeps_new_message_ids_unique() {
    let mut p = parse::Transcript::new("Codex", 1, None);
    p.push(json!({"role":"user","content":"<environment_context>context</environment_context>"}))
        .unwrap();
    for turn in ["keep", "discard-one", "discard-two"] {
        p.push(json!({"type":"event_msg","payload":{"type":"user_message","message":turn}}))
            .unwrap();
        p.push(json!({"type":"response_item","payload":{"role":"user","content":turn}}))
            .unwrap();
        p.push(json!({"type":"response_item","payload":{"role":"assistant","content":format!("answer {turn}")}})).unwrap();
    }
    p.push(json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":2}}))
        .unwrap();
    p.push(json!({"type":"event_msg","payload":{"type":"user_message","message":"retry"}}))
        .unwrap();
    p.push(json!({"type":"response_item","payload":{"role":"user","content":"retry"}}))
        .unwrap();
    let p = p.finish().unwrap();
    assert_eq!(p.messages.len(), 4);
    let text = serde_json::to_string(&p.messages).unwrap();
    assert!(text.contains("answer keep") && text.contains("retry"));
    assert!(!text.contains("discard-one") && !text.contains("discard-two"));
    assert_eq!(
        p.messages
            .iter()
            .map(|m| m["id"].as_str())
            .collect::<HashSet<_>>()
            .len(),
        4
    );
    let mut p = parse::Transcript::new("Codex", 1, None);
    assert!(p
        .push(json!({"type":"event_msg","payload":{"type":"thread_rolled_back","num_turns":1}}))
        .is_err());
}

#[test]
fn malformed_dsh_user_event_is_a_read_error() {
    let mut p = parse::Transcript::new("DSH", 1, None);
    assert!(p
        .push(json!({"type":"user/message","data":"invalid"}))
        .is_err());
}

#[test]
fn legacy_opencode_preserves_part_order() {
    let tmp = Sandbox::new();
    let path = tmp.file(
        "storage/session/project/a.json",
        &json!({"id":"native","directory":"/project"}).to_string(),
    );
    tmp.file(
        "storage/message/native/u.json",
        &json!({"id":"u","role":"user","time":{"created":1234}}).to_string(),
    );
    tmp.file(
        "storage/part/u/z.json",
        &json!({"type":"text","text":"second"}).to_string(),
    );
    tmp.file(
        "storage/part/u/a.json",
        &json!({"type":"text","text":"first"}).to_string(),
    );
    let p = parsed(&agent("opencode", "acp"), &path);
    assert_eq!(p.messages[0]["blocks"][0]["text"], "first");
    assert_eq!(p.messages[0]["blocks"][1]["text"], "second");
    assert_eq!(p.messages[0]["time"], 1234000);
}

#[test]
fn conversion_upgrade_keeps_the_old_copy_and_does_not_reuse_its_receipt() {
    let tmp = Sandbox::new();
    let file = tmp.0.join("workspace.json");
    let store = host_store::HostStore::open(&tmp.0.join("host")).unwrap();
    let mut snapshot = json!({"version":1,"sessions":[],"workspaces":[],"agents":[],"profiles":[],"roles":[],"resources":[],"plugins":[],"hostEventCursor":0});
    crate::host_snapshot::save(&file, &store, &mut snapshot).unwrap();
    let path = tmp.file(
        "source/session.jsonl",
        "{\"role\":\"user\",\"content\":\"correct content\"}\n",
    );
    let a = agent("kimi", "acp");
    let item = files::discover(&a, path.parent().unwrap().to_str())
        .unwrap()
        .0
        .remove(0);
    let legacy_hash = hash(&format!("{}\0{}", item.id, item.revision));
    let legacy_id = format!("imported-{legacy_hash}");
    let legacy_command = format!("history-import-{legacy_hash}");
    let mut old = session(&a, &item, parsed(&a, &path), &snapshot, "").unwrap();
    old["id"] = json!(legacy_id);
    old["messages"][0]["id"] = json!("legacy-message");
    old["messages"][0]["blocks"][0]["id"] = json!("legacy-block");
    old["messages"][0]["blocks"][0]["text"] = json!("old conversion");
    let mut db = store.connection().unwrap();
    let tx = db.transaction().unwrap();
    host_sessions::commit_creation(
        &tx,
        &legacy_command,
        &legacy_id,
        "history.import",
        &snapshot,
        &host_sessions::Mutation {
            changes: vec![],
            create: vec![old],
            invalidate_native: vec![],
            archive: Default::default(),
            relocate: Default::default(),
        },
    )
    .unwrap();
    tx.commit().unwrap();
    let (new_id, _) = publish(&file, &store, &a, &item, parsed(&a, &path), "").unwrap();
    assert!(new_id.is_some() && new_id.as_deref() != Some(legacy_id.as_str()));
    let saved = crate::host_snapshot::load_compact(&file, &store).unwrap();
    assert_eq!(saved["sessions"].as_array().unwrap().len(), 2);
    assert_eq!(
        saved["sessions"][0]["messages"][0]["blocks"][0]["text"],
        "old conversion"
    );
    assert_eq!(
        saved["sessions"][1]["messages"][0]["blocks"][0]["text"],
        "correct content"
    );
    assert!(publish(&file, &store, &a, &item, parsed(&a, &path), "")
        .unwrap()
        .0
        .is_none());
}
