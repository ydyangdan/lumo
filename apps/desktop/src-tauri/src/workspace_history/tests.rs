use super::*;
use crate::{host_snapshot, host_store::HostStore};
use std::path::PathBuf;

struct Fixture {
    root: PathBuf,
    file: PathBuf,
    host: HostStore,
    snapshot: Value,
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("history-test-{}", uuid::Uuid::new_v4()));
        let file = root.join("workspace.json");
        let host = HostStore::open(&root.join("host")).unwrap();
        let large = json!({"type":"text","text":"中文👩‍💻".repeat(500)});
        let snapshot = json!({"version":1,"hostEventCursor":0,"agents":[],"profiles":[],"resources":[],"roles":[],"workspaces":[],"plugins":[],"sessions":[
            {"id":"s","messages":[{"id":"long","role":"assistant","status":"completed","blocks":[large]},
            {"id":"short","role":"user","blocks":[{"type":"text","text":"ok"}]}]},
            {"id":"other","messages":[{"id":"dup","blocks":[large]}]}]});
        Self {
            root,
            file,
            host,
            snapshot,
        }
    }
    fn disk(&self) -> Value {
        serde_json::from_slice(&fs::read(&self.file).unwrap()).unwrap()
    }
    fn count(&self) -> i64 {
        connect(&self.file, false)
            .unwrap()
            .query_row("SELECT count(*) FROM pages", [], |row| row.get(0))
            .unwrap()
    }
    fn write(&self, mut snapshot: Value) {
        host_snapshot::save(&self.file, &self.host, &mut snapshot).unwrap();
    }
    fn load(&self) -> Value {
        host_snapshot::load_compact(&self.file, &self.host).unwrap()
    }
    fn delta(&self) -> Value {
        let mut value = self.snapshot.clone();
        let messages = value["sessions"][0]["messages"].as_array_mut().unwrap();
        messages.reverse();
        for message in messages {
            message.as_object_mut().unwrap().remove("blocks");
        }
        value["sessions"].as_array_mut().unwrap().truncate(1);
        value["_historyDelta"] =
            json!({"base":self.disk()["_historyGeneration"],"reuse":[[0,0,0,1],[0,1,0,0]]});
        value
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn history_v1_migrates_on_save_and_reordered_deltas_preserve_exact_data() {
    let f = Fixture::new();
    crate::storage::save(&f.file, &f.snapshot).unwrap();
    let old = fs::read(&f.file).unwrap();
    assert_eq!(f.load(), f.snapshot);
    assert_eq!(fs::read(&f.file).unwrap(), old);
    f.write(f.snapshot.clone());
    assert_eq!(f.disk()["version"], 2);
    let backup = f.root.join("workspace.before-history-v2.json");
    assert_eq!(fs::read(&backup).unwrap(), old);
    assert_eq!(f.count(), 1);
    assert!(fs::metadata(&f.file).unwrap().len() < old.len() as u64 / 4);
    assert_eq!(f.load(), f.snapshot);
    let mut next = f.delta();
    next["sessions"][0]["messages"][1]["note"] = json!("retained");
    f.write(next);
    let mut expected = f.snapshot.clone();
    expected["sessions"].as_array_mut().unwrap().truncate(1);
    expected["sessions"][0]["messages"]
        .as_array_mut()
        .unwrap()
        .reverse();
    expected["sessions"][0]["messages"][1]["note"] = json!("retained");
    assert_eq!(f.load(), expected);
    assert_eq!(f.count(), 1);
    assert!(f.disk().get("_historyDelta").is_none());
    assert_eq!(fs::read(&backup).unwrap(), old);
}

#[test]
fn identical_delta_keeps_the_committed_index_and_rechecks_the_base() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let before = stamp(&f.file);
    let base = f.disk()["_historyGeneration"].clone();
    let mut delta = f.snapshot.clone();
    for session in delta["sessions"].as_array_mut().unwrap() {
        session["messages"] = json!([]);
    }
    delta["_historyDelta"] = json!({"base":base,"reuse":[],"histories":[[0,0],[1,1]]});

    let prepared = prepare(&f.file, &delta).unwrap();
    assert!(prepared.staged.is_none());
    assert_eq!(prepared.generation.as_deref(), base.as_str());
    let projection = prepared.commit(&f.file, &delta).unwrap().unwrap();
    assert_eq!(projection["sessions"], f.disk()["sessions"]);
    assert!(stamp(&f.file) == before);
    assert_eq!(f.load(), f.snapshot);

    let prepared = prepare(&f.file, &delta).unwrap();
    let mut next = f.snapshot.clone();
    next["settings"] = json!("changed");
    f.write(next.clone());
    assert!(prepared.commit(&f.file, &delta).is_err());
    assert_eq!(f.load(), next);
}

#[test]
fn history_prepared_write_and_corrupt_delta_leave_committed_state_readable() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let mut delta = f.delta();
    let old = host_snapshot::prepare_save(&f.file, &mut delta).unwrap();
    let mut latest = f.snapshot.clone();
    latest["extra"] = json!("newer");
    f.write(latest.clone());
    assert!(host_snapshot::publish_save(&f.file, &f.host, &delta, old).is_err());
    assert_eq!(prepare(&f.file, &delta).err().unwrap(), STALE);
    for bad in [
        json!([[0, 0, 0, 0]]),
        json!([[0, 0, 1, 0]]),
        json!([[0, 0, 5, 1]]),
        json!([[0, 0, 0, 1], [0, 0, 0, 1]]),
    ] {
        let mut next = f.delta();
        next["_historyDelta"]["reuse"] = bad;
        assert!(prepare(&f.file, &next).is_err());
    }
    let mut fake = f.snapshot.clone();
    fake["sessions"][0]["messages"][0]["_history"] = json!(["a".repeat(64)]);
    assert!(prepare(&f.file, &fake).is_err());
    assert_eq!(f.load(), latest);
}

#[test]
fn settings_delta_moves_verified_histories_and_preserves_message_headers() {
    let f = Fixture::new();
    let mut initial = f.snapshot.clone();
    initial["sessions"][0]["messages"][0]["executionId"] = json!("goal");
    initial["sessions"][0]["messages"][0]["runId"] = json!("goal-run");
    f.write(initial.clone());
    let mut expected = initial.clone();
    expected["settings"] = json!("updated");
    expected["sessions"].as_array_mut().unwrap().reverse();
    expected["sessions"][0]["name"] = json!("renamed");
    let mut delta = expected.clone();
    delta["sessions"][0]["messages"] = json!([]);
    delta["sessions"][1]["messages"] = json!([]);
    delta["_historyDelta"] = json!({
        "base": f.disk()["_historyGeneration"], "reuse": [], "histories": [[0, 1], [1, 0]]
    });
    let original = fs::read(&f.file).unwrap();
    for invalid in [json!([[0, 0]]), json!([[0, 1], [0, 1]]), json!([[1, 10]])] {
        let mut bad = delta.clone();
        bad["_historyDelta"]["histories"] = invalid;
        assert!(prepare(&f.file, &bad).is_err());
        assert_eq!(fs::read(&f.file).unwrap(), original);
    }
    let mut conflicting = delta.clone();
    conflicting["sessions"][0]["messages"] = initial["sessions"][1]["messages"].clone();
    assert!(prepare(&f.file, &conflicting).is_err());

    let prepared = host_snapshot::prepare_save(&f.file, &mut delta).unwrap();
    let projection = host_snapshot::commit_save(&f.file, &f.host, &delta, prepared)
        .unwrap()
        .unwrap();
    assert_eq!(projection["sessions"][1]["messages"][0]["executionId"], "goal");
    assert_eq!(projection["sessions"][1]["messages"][0]["runId"], "goal-run");
    assert_eq!(f.load(), expected);
    assert_eq!(f.count(), 1);
    assert!(prepare(&f.file, &delta).is_err());
}

#[test]
fn history_large_stream_appends_one_page_and_reuses_completed_prefixes() {
    let f = Fixture::new();
    let mut next = f.snapshot.clone();
    let blocks: Vec<_> = (0..128)
        .map(|n| json!({"type":"tool","id":n,"text":"long".repeat(400)}))
        .collect();
    next["sessions"][0]["messages"][0]["status"] = json!("thinking");
    next["sessions"][0]["messages"][0]["blocks"] = json!(blocks);
    f.write(next.clone());
    assert_eq!(f.count(), 3);
    next["sessions"][0]["messages"][0]["blocks"]
        .as_array_mut()
        .unwrap()
        .push(json!({"text":"last"}));
    f.write(next.clone());
    assert_eq!(f.count(), 4);
    assert_eq!(f.load(), next);
}

#[test]
fn history_zero_or_missing_pages_never_turn_into_empty_messages() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let db = connect(&f.file, true).unwrap();
    db.execute(
        "UPDATE pages SET body=?1",
        [zstd::encode_all(&b"[]"[..], 1).unwrap()],
    )
    .unwrap();
    assert!(host_snapshot::load_compact(&f.file, &f.host)
        .unwrap_err()
        .contains("校验失败"));
    f.write(f.snapshot.clone());
    assert_eq!(f.load(), f.snapshot);
    let bytes = fs::read(&f.file).unwrap();
    db.execute("DELETE FROM pages", []).unwrap();
    assert!(prepare(&f.file, &f.delta()).is_err());
    assert!(host_snapshot::load_compact(&f.file, &f.host).is_err());
    assert_eq!(fs::read(&f.file).unwrap(), bytes);
}

#[test]
fn history_interrupted_write_sweeps_only_expired_unreferenced_pages() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let mut abandoned = f.snapshot.clone();
    abandoned["sessions"][0]["messages"][0]["blocks"][0]["text"] = json!("abandoned".repeat(1000));
    let staged = prepare(&f.file, &abandoned).unwrap();
    assert_eq!(f.count(), 2);
    maintain(&f.file, 1).unwrap();
    maintain(&f.file, 100000).unwrap();
    assert_eq!(f.count(), 2);
    drop(staged);
    assert_eq!(f.load(), f.snapshot);
    maintain(&f.file, 100001).unwrap();
    assert_eq!(f.count(), 2);
    maintain(&f.file, 186401).unwrap();
    assert_eq!(f.count(), 1);
    fs::copy(&f.file, f.file.with_extension("recovery-keep.json")).unwrap();
    let mut empty = f.snapshot.clone();
    empty["sessions"] = json!([]);
    f.write(empty.clone());
    maintain(&f.file, 200000).unwrap();
    maintain(&f.file, 300000).unwrap();
    assert_eq!(f.count(), 1);
    assert_eq!(f.load(), empty);
}

#[test]
fn history_independent_checkpoint_restores_missing_pages_after_restart() {
    let mut f = Fixture::new();
    f.host.claim("run", "s", "agent.run", &json!({})).unwrap();
    f.host.transition("run", "running", &Value::Null).unwrap();
    f.host.transition("run", "succeeded", &Value::Null).unwrap();
    f.snapshot["hostEventCursor"] = json!(3);
    f.write(f.snapshot.clone());
    f.host.compact(&f.snapshot, 0).unwrap();
    let index = fs::read(&f.file).unwrap();
    connect(&f.file, true)
        .unwrap()
        .execute("DELETE FROM pages", [])
        .unwrap();
    let recovered = f.load();
    assert!(recovered["recoveryNotice"].is_string());
    assert_eq!(recovered["sessions"], f.snapshot["sessions"]);
    assert_eq!(f.load(), f.snapshot);
    let backup = fs::read_dir(&f.root)
        .unwrap()
        .flatten()
        .find(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("workspace.recovery-")
        })
        .unwrap();
    assert_eq!(fs::read(backup.path()).unwrap(), index);
}

#[test]
fn history_database_unavailable_does_not_overwrite_newer_index_from_checkpoint() {
    let mut f = Fixture::new();
    f.host.claim("run", "s", "agent.run", &json!({})).unwrap();
    f.host.transition("run", "running", &Value::Null).unwrap();
    f.host.transition("run", "succeeded", &Value::Null).unwrap();
    f.snapshot["hostEventCursor"] = json!(3);
    let mut older = f.snapshot.clone();
    older["sessions"] = json!([]);
    f.host.compact(&older, 0).unwrap();
    f.write(f.snapshot.clone());
    let bytes = fs::read(&f.file).unwrap();
    let db = f.root.join(DB);
    let temp = f.root.join("offline");
    fs::rename(&db, &temp).unwrap();
    assert!(host_snapshot::load_compact(&f.file, &f.host).is_err());
    assert_eq!(fs::read(&f.file).unwrap(), bytes);
    fs::rename(&temp, &db).unwrap();
    assert_eq!(f.load(), f.snapshot);
}

#[test]
fn history_same_cursor_external_edit_or_corrupt_body_invalidates_reuse() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let delta = f.delta();
    let original = fs::read(&f.file).unwrap();
    let mut edited = f.disk();
    edited["settings"] = json!("external edit");
    fs::write(&f.file, serde_json::to_vec(&edited).unwrap()).unwrap();
    assert_eq!(prepare(&f.file, &delta).err().unwrap(), STALE);
    fs::write(&f.file, &original).unwrap();
    connect(&f.file, true)
        .unwrap()
        .execute("UPDATE pages SET body=x'0102'", [])
        .unwrap();
    assert_eq!(prepare(&f.file, &delta).err().unwrap(), CORRUPT);
    assert_eq!(fs::read(&f.file).unwrap(), original);
}

#[test]
fn history_concurrent_readers_and_revisions_observe_only_committed_pages() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let file = &f.file;
    let start = std::sync::Barrier::new(2);
    let barrier = &start;
    std::thread::scope(|inner| {
        let reader = inner.spawn(move || {
            barrier.wait();
            for _ in 0..20 {
                let mut projected: Value =
                    serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
                hydrate(file, &mut projected, None).unwrap();
                if let Some(n) = projected["edit"].as_u64() {
                    let expected = format!("revision-{n}").repeat(1024);
                    assert_eq!(
                        projected["sessions"][0]["messages"][0]["blocks"][0]["text"],
                        expected
                    );
                }
            }
        });
        barrier.wait();
        for n in 0..8 {
            let mut next = f.snapshot.clone();
            next["sessions"][0]["messages"][0]["blocks"][0]["text"] =
                json!(format!("revision-{n}").repeat(1024));
            next["edit"] = json!(n);
            f.write(next);
        }
        reader.join().unwrap();
    });
    assert_eq!(f.load()["edit"], 7);
}

#[test]
fn history_metadata_update_reuses_unique_pages_without_rewriting_the_database() {
    let f = Fixture::new();
    let mut snapshot = f.snapshot.clone();
    let messages:Vec<_>=(0..256).map(|i|json!({"id":format!("m{i}"),"status":"completed","blocks":[{"type":"tool","text":format!("asset-{:04}-中文",i).repeat(600)}]})).collect();
    snapshot["sessions"] = json!([{"id":"s","messages":messages}]);
    let original = serde_json::to_vec(&snapshot).unwrap().len();
    f.write(snapshot.clone());
    assert_eq!(f.count(), 256);
    let db = f.root.join(DB);
    let before = fs::read(&db).unwrap();
    let modified = fs::metadata(&db).unwrap().modified().unwrap();
    let mut delta = snapshot.clone();
    for message in delta["sessions"][0]["messages"].as_array_mut().unwrap() {
        message.as_object_mut().unwrap().remove("blocks");
    }
    let reuse: Vec<_> = (0..256).map(|i| [0, i, 0, i]).collect();
    delta["_historyDelta"] = json!({"base":f.disk()["_historyGeneration"],"reuse":reuse});
    delta["activeSession"] = json!("s");
    let sent = serde_json::to_vec(&delta).unwrap().len();
    let start = std::time::Instant::now();
    f.write(delta);
    let elapsed = start.elapsed().as_micros();
    let index = fs::metadata(&f.file).unwrap().len() as usize;
    eprintln!(
        "history sample full={original} delta={sent} index={index} db={} metadata_us={elapsed}",
        before.len()
    );
    assert!(index < original / 10 && sent < original / 10);
    assert_eq!(fs::metadata(&db).unwrap().modified().unwrap(), modified);
    assert_eq!(fs::read(&db).unwrap(), before);
    snapshot["activeSession"] = json!("s");
    assert_eq!(f.load(), snapshot);
}

#[test]
fn active_prefix_delta_reuses_only_complete_pages_and_restores_the_exact_tail() {
    let f = Fixture::new();
    let mut state = f.snapshot.clone();
    let msg = &mut state["sessions"][0]["messages"][0];
    msg["status"] = json!("thinking");
    msg["blocks"] = json!((0..130).map(|i| json!({"text":i})).collect::<Vec<_>>());
    f.write(state.clone());
    let mut next = state.clone();
    let msg = &mut next["sessions"][0]["messages"][0];
    msg["blocks"] = json!([{"text":"新末尾"}]);
    next["_historyDelta"] =
        json!({"base":f.disk()["_historyGeneration"],"reuse":[],"prefixes":[[0,0,0,0,2]]});
    for bad in [
        json!([[0, 0, 0, 0, 0]]),
        json!([[0, 0, 0, 0, 3]]),
        json!([[0, 0, 0, 1, 1]]),
        json!([[0, 0, 0, 0, 1], [0, 0, 0, 0, 1]]),
    ] {
        let mut invalid = next.clone();
        invalid["_historyDelta"]["prefixes"] = bad;
        assert!(prepare(&f.file, &invalid).is_err());
    }
    let mut completed = next.clone();
    completed["sessions"][0]["messages"][0]["status"] = json!("completed");
    assert!(prepare(&f.file, &completed).is_err());
    let mut empty = next.clone();
    empty["sessions"][0]["messages"][0]["blocks"] = json!([]);
    assert!(prepare(&f.file, &empty).is_err());
    f.write(next.clone());
    let blocks = state["sessions"][0]["messages"][0]["blocks"]
        .as_array_mut()
        .unwrap();
    blocks.truncate(128);
    blocks.push(json!({"text":"新末尾"}));
    assert_eq!(f.load(), state);
    assert!(prepare(&f.file, &next).is_err());
    let mut multi = next;
    multi["_historyDelta"]["base"] = f.disk()["_historyGeneration"].clone();
    let tail = vec![json!({"text":"a".repeat(4096)}); 70];
    multi["sessions"][0]["messages"][0]["blocks"] = json!(tail);
    f.write(multi);
    let blocks = state["sessions"][0]["messages"][0]["blocks"]
        .as_array_mut()
        .unwrap();
    blocks.truncate(128);
    blocks.extend(tail);
    assert_eq!(f.load(), state);
}

#[test]
fn staged_unrelated_save_must_not_certify_damaged_pages_for_future_reuse() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    connect(&f.file, true)
        .unwrap()
        .execute("UPDATE pages SET body=x'00'", [])
        .unwrap();
    let mut other = f.snapshot.clone();
    other["sessions"].as_array_mut().unwrap().truncate(1);
    other["sessions"][0]["messages"][0]["blocks"] = json!([{"text":"Other".repeat(2000)}]);
    drop(prepare(&f.file, &other).unwrap());
    assert_eq!(prepare(&f.file, &f.delta()).err().unwrap(), CORRUPT);
}

#[test]
fn only_an_exact_reloaded_index_can_seed_the_next_delta() {
    let f = Fixture::new();
    crate::storage::save(&f.file, &f.snapshot).unwrap();
    let receipt = || host_snapshot::load_profiled(&f.file, &f.host, None, |_, _| {}).unwrap();
    assert_eq!(receipt(), (f.snapshot.clone(), None));
    f.write(f.snapshot.clone());
    let mut disk = f.disk();
    assert_eq!(
        receipt(),
        (
            f.snapshot.clone(),
            Some(disk["_historyGeneration"].as_str().unwrap().to_owned())
        )
    );
    disk["settings"] = json!("changed outside");
    fs::write(&f.file, serde_json::to_vec(&disk).unwrap()).unwrap();
    let (state, base) = receipt();
    assert_eq!(base, None);
    assert_eq!(state["settings"], "changed outside");
    let mut initial = f.snapshot.clone();
    initial["sessions"][0]["messages"][0]["blocks"] =
        json!([{"type":"tool","text":"legacy".repeat(5000)}]);
    save(&f.file, &initial).unwrap();
    let (compact, base) = receipt();
    assert!(compact["sessions"][0]["messages"][0]["blocks"][0]["textSource"].is_string());
    assert_eq!(base, None);
}

#[test]
fn missing_delta_body_cannot_publish_an_empty_transcript() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let mut broken = f.delta();
    broken["_historyDelta"]["reuse"] = json!([[0, 0, 0, 1]]);
    assert_eq!(prepare(&f.file, &broken).err().unwrap(), INVALID);
    assert_eq!(f.load(), f.snapshot);
}

#[test]
fn collection_preserves_unpublished_temp_until_removed_and_rejects_torn_index() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let tmp = f
        .file
        .with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    fs::copy(&f.file, &tmp).unwrap();
    let mut next = f.snapshot.clone();
    next["sessions"].as_array_mut().unwrap().truncate(1);
    next["sessions"][0]["messages"][0]["blocks"] = json!([{"text":"updated".repeat(1000)}]);
    f.write(next.clone());
    maintain(&f.file, 1).unwrap();
    maintain(&f.file, 86402).unwrap();
    assert_eq!(f.count(), 2);
    fs::remove_file(tmp).unwrap();
    maintain(&f.file, 86403).unwrap();
    let original = fs::read(&f.file).unwrap();
    let mut edited = f.disk();
    edited["sessions"] = json!([]);
    fs::write(&f.file, serde_json::to_vec(&edited).unwrap()).unwrap();
    assert!(maintain(&f.file, 200000).is_err());
    assert_eq!(f.count(), 2);
    fs::write(&f.file, original).unwrap();
    maintain(&f.file, 200001).unwrap();
    assert_eq!(f.count(), 1);
    assert_eq!(f.load(), next);
}

#[test]
fn committed_base_survives_a_transient_role_projection_failure() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let db = f.host.connection().unwrap();
    db.execute_batch("CREATE TRIGGER fail_policy BEFORE INSERT ON host_role_policy BEGIN SELECT RAISE(FAIL, 'offline'); END").unwrap();
    let mut next = f.delta();
    next["roles"] = json!([{"id":"test","name":"test"}]);
    let prepared = host_snapshot::prepare_save(&f.file, &mut next).unwrap();
    let base = prepared.generation().unwrap().to_owned();
    host_snapshot::commit_save(&f.file, &f.host, &next, prepared).unwrap();
    assert!(crate::host_team::role_policy::publish(&f.host, &next).is_err());
    assert_eq!(f.disk()["_historyGeneration"], base);
    db.execute_batch("DROP TRIGGER fail_policy").unwrap();
    next["_historyDelta"] = json!({"base":base,"reuse":[[0,0,0,0],[0,1,0,1]]});
    next["note"] = json!("retry");
    f.write(next);
    assert_eq!(f.load()["note"], "retry");
}

#[test]
fn a_reader_creating_an_empty_wal_does_not_invalidate_verified_history() {
    let f = Fixture::new();
    f.write(f.snapshot.clone());
    let clean = sidecar(&f.file).unwrap();
    let mut on_disk = f.disk();
    hydrate(&f.file, &mut on_disk, None).unwrap();
    assert_eq!(on_disk, f.snapshot);
    assert!(sidecar(&f.file).as_ref() == Some(&clean));
    let db = connect(&f.file, true).unwrap();
    db.execute("UPDATE pages SET body=x'00'", []).unwrap();
    assert!(sidecar(&f.file).as_ref() != Some(&clean));
    assert_eq!(prepare(&f.file, &f.delta()).err().unwrap(), CORRUPT);
}

#[test]
fn startup_packet_uses_validated_bodies_and_never_publishes_partial_state() {
    let f = Fixture::new();
    let mut state = f.snapshot.clone();
    let msg = &mut state["sessions"][0]["messages"][0];
    msg["blocks"] = json!((0..130)
        .map(|i| json!({"text":format!("{i}中文").repeat(9000)}))
        .collect::<Vec<_>>());
    state["sessions"][1]["messages"][0]["status"] = json!("thinking");
    f.write(state.clone());
    let mut pages = StartupPages::default();
    let (mut loaded, base) =
        host_snapshot::load_profiled(&f.file, &f.host, Some(&mut pages), |_, _| {}).unwrap();
    assert_eq!(loaded, state);
    loaded["_historyBase"] = json!(base.unwrap());
    let bytes = pages.encode(&mut loaded).unwrap().unwrap();
    assert_eq!(&bytes[..4], b"LWP1");
    let end = 8 + u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let (head, entries): (Value, Vec<MessageSpan>) =
        serde_json::from_slice(&bytes[8..end]).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].3, vec![-1; 130]);
    assert!(entries[0].4 > 3_000_000);
    assert_eq!((entries[0].0, entries[0].1), (0, 0));
    assert!(head["sessions"][0]["messages"][0].get("blocks").is_none());
    assert_eq!(head["sessions"][1], state["sessions"][1]);
    let mut at = end;
    let mut restored = Vec::new();
    for &(size, length, count) in &entries[0].2 {
        let raw = zstd::decode_all(&bytes[at..at + size]).unwrap();
        assert_eq!(raw.len(), length);
        let blocks: Vec<Value> = serde_json::from_slice(&raw).unwrap();
        assert_eq!(blocks.len(), count);
        restored.extend(blocks);
        at += size;
    }
    assert_eq!(at, bytes.len());
    assert_eq!(
        json!(restored),
        state["sessions"][0]["messages"][0]["blocks"]
    );
    let small = StartupPages::default();
    let mut other = f.snapshot.clone();
    other["_historyBase"] = json!("a".repeat(64));
    assert!(small.encode(&mut other).unwrap().is_none());
    let mut interrupted = StartupPages::default();
    let (mut unsafe_state, _) =
        host_snapshot::load_profiled(&f.file, &f.host, Some(&mut interrupted), |_, _| {}).unwrap();
    assert!(interrupted.encode(&mut unsafe_state).unwrap().is_none());
    assert_eq!(unsafe_state, state);
}
