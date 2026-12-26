//! Workspace projection recovery. Publishing and recovery hold Hub.save_lock.
//! The JSON file serves routine saves; SQLite stores a checkpoint only when
//! compacting, so large transcripts are not duplicated on every UI update.
use crate::host_store::{projection_cursor, Checkpoint, HostStore};
use serde_json::{json, Value};
use std::path::Path;

const KEEP_EVENTS: u64 = 20_000;
pub fn valid_workspace(snapshot: &Value) -> Result<(), String> {
    if snapshot["version"] != 1
        || [
            "sessions",
            "workspaces",
            "agents",
            "profiles",
            "roles",
            "resources",
            "plugins",
        ]
        .iter()
        .any(|field| !snapshot[*field].is_array())
        || snapshot["sessions"].as_array().is_some_and(|sessions| {
            sessions
                .iter()
                .any(|session| !session["id"].is_string() || !session["messages"].is_array())
        })
    {
        return Err("本地会话快照格式无效，原数据未被覆盖".into());
    }
    projection_cursor(snapshot)?;
    crate::host_store::session_revision(snapshot)?;
    Ok(())
}
// An unavailable database must not cause a valid workspace to be rolled back.
enum ReadFailure {
    Damaged(String),
    Unavailable(String),
}
fn read_profiled(file: &Path, pages: Option<&mut crate::workspace_history::StartupPages>, phase: &impl Fn(&str, std::time::Instant)) -> Result<Option<(Value, Option<String>)>, ReadFailure> {
    let started=std::time::Instant::now();
    #[cfg(unix)]
    let stamp = std::fs::metadata(file).ok();
    let bytes=std::fs::read(file);
    phase("startup_disk_read",started);
    match bytes {
        Ok(raw) => {
            let started=std::time::Instant::now();
            let mut snapshot:Value=serde_json::from_slice(&raw).map_err(|_| ReadFailure::Damaged("本地会话快照无法读取，原数据已保留".into()))?;
            phase("startup_json_parse",started);
            let started=std::time::Instant::now();
            let generation = crate::workspace_history::load_index(file, &mut snapshot,pages).map_err(|error| {
                if crate::workspace_history::damaged(&error) { ReadFailure::Damaged(error) }
                else { ReadFailure::Unavailable(error) }
            })?;
            phase("startup_history_read",started);
            #[cfg(unix)]
            if let Some(stamp) = stamp.filter(|stamp| same_generation(file,stamp)) {
                remember_saved(file, &stamp, &snapshot);
            }
            Ok(Some((snapshot,generation)))
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(ReadFailure::Unavailable(format!("无法读取本地会话快照：{error}"))),
    }
}
fn read(file: &Path) -> Result<Option<Value>, String> {
    read_profiled(file,None,&|_,_|{}).map(|loaded| loaded.map(|(snapshot,_)| snapshot)).map_err(|failure| match failure {
        ReadFailure::Damaged(error) | ReadFailure::Unavailable(error) => error,
    })
}
fn valid(store: &HostStore, snapshot: &Value) -> Result<(), String> {
    valid_workspace(snapshot)?;
    store.validate_projection(snapshot)
}
pub fn load(file: &Path, store: &HostStore) -> Result<Value, String> {
    let mut snapshot=load_compact(file,store)?;
    crate::transcript_payload::expand(file.parent().ok_or("会话目录不存在")?,&mut snapshot)?;
    Ok(snapshot)
}
/// Public text and execution metadata are sufficient for memory and UI reads.
pub fn load_compact(file: &Path, store: &HostStore) -> Result<Value,String> {
    load_profiled(file,store,None,|_,_|{}).map(|(snapshot,_)| snapshot)
}

/// Authorize built-in computer calls from the latest validated workspace metadata.
/// A new/changed file or pending host revision requires the regular snapshot read.
#[cfg(unix)]
pub(crate) fn current_tool_permissions(file: &Path, store: &HostStore) -> Option<Value> {
    let stamp = std::fs::metadata(file).ok()?;
    let cursor = {
        let saved = SAVED_GENERATION.lock().ok()?;
        let (path, known, cursor) = saved.as_ref()?;
        if path != file || !same_metadata(&stamp, known) {
            return None;
        }
        *cursor
    };
    tool_permissions_at(file, store, &stamp, cursor)
}

#[cfg(unix)]
fn tool_permissions_at(
    file: &Path,
    store: &HostStore,
    stamp: &std::fs::Metadata,
    cursor: Option<u64>,
) -> Option<Value> {
    let permissions = crate::plugin_authorization::read(file).ok()?;
    if projection_cursor(&permissions).ok()? != cursor {
        return None;
    }
    store.validate_projection(&permissions).ok()?;
    same_generation(file, stamp).then_some(permissions)
}

pub fn load_profiled(file: &Path, store: &HostStore, pages: Option<&mut crate::workspace_history::StartupPages>, phase: impl Fn(&str,std::time::Instant)) -> Result<(Value,Option<String>),String> {
    let root = file.parent().ok_or("会话目录不存在")?;
    let current = read_profiled(file,pages,&phase);
    let started=std::time::Instant::now();
    let failure = match current {
        Ok(Some((snapshot,generation))) => match crate::host_sessions::rebase_owned(store, snapshot) {
            Ok((mut projected, changed)) => {
                phase("startup_projection",started);
                let compacted = crate::transcript_payload::compact(root, &mut projected)?;
                if changed {
                    crate::workspace_history::save(file, &projected)?;
                }
                crate::host_team::role_policy::publish(store,&projected)?;
                return Ok((projected, generation.filter(|_| !changed && !compacted)));
            }
            Err(error) => error.clone(),
        },
        Ok(None) if store.checkpoint()?.is_none() => return Ok((Value::Null,None)),
        Ok(None) => "本地会话快照缺失".into(),
        Err(ReadFailure::Unavailable(error)) => return Err(error),
        Err(ReadFailure::Damaged(error)) => error,
    };
    let checkpoint = store.checkpoint()?.ok_or(failure)?;
    if projection_cursor(&checkpoint.snapshot)? != Some(checkpoint.cursor) {
        return Err("宿主恢复快照与游标不一致，原数据未被覆盖".into());
    }
    // Validate the complete recovery source before producing any backup. A
    // broken checkpoint/delta must not create another private copy per read.
    let mut snapshot = crate::host_sessions::rebase(store, &checkpoint.snapshot)?;
    crate::transcript_payload::compact(root, &mut snapshot)?;
    // Keep the exact original bytes before replacing any stale/corrupt file.
    // Backups may contain conversations, so copy into a private new file.
    let backup = if file.exists() {
        use std::io::Write;
        let path = file.with_extension(format!("recovery-{}.json", uuid::Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut target = options.open(&path).map_err(|e| e.to_string())?;
        target
            .write_all(&std::fs::read(file).map_err(|e| e.to_string())?)
            .and_then(|_| target.sync_all())
            .map_err(|e| e.to_string())?;
        Some(path)
    } else {
        None
    };
    crate::workspace_history::save(file, &snapshot)?;
    snapshot["recoveryNotice"] = json!(if backup.is_some() {
        "已从宿主快照恢复会话，原数据已另存为恢复备份；任务不会重复执行。"
    } else {
        "已从宿主快照恢复会话；任务不会重复执行。"
    });
    crate::host_team::role_policy::publish(store,&snapshot)?;
    Ok((snapshot,None))
}
pub(crate) struct PreparedSnapshot {
    staged: crate::workspace_history::Prepared,
    #[cfg(unix)]
    previous: Option<(std::fs::Metadata, Result<Option<u64>, String>)>,
}

impl PreparedSnapshot {
    pub(crate) fn generation(&self) -> Option<&str> {
        self.staged.generation.as_deref()
    }
}

fn validated_cursor(snapshot: &Value) -> Result<Option<u64>, String> {
    valid_workspace(snapshot)?;
    projection_cursor(snapshot)
}

#[cfg(unix)]
// Cache only a generation we durably wrote or validated on read.
static SAVED_GENERATION: std::sync::Mutex<Option<(std::path::PathBuf, std::fs::Metadata, Option<u64>)>> = std::sync::Mutex::new(None);

pub(crate) fn remember_saved(file: &Path, metadata: &std::fs::Metadata, snapshot: &Value) {
    #[cfg(unix)]
    if file.file_name().is_some_and(|name| name == "workspace.json") {
        if let (Ok(cursor), Ok(mut saved)) = (validated_cursor(snapshot), SAVED_GENERATION.lock()) {
            *saved = Some((file.to_path_buf(), metadata.clone(), cursor));
        }
    }
    #[cfg(not(unix))]
    let _ = (file, metadata, snapshot);
}

#[cfg(unix)]
fn previous_generation(file: &Path) -> Option<(std::fs::Metadata, Result<Option<u64>, String>)> {
    let mut handle = std::fs::File::open(file).ok()?;
    let metadata = handle.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    if let Ok(saved) = SAVED_GENERATION.lock() {
        if let Some((path, stamp, cursor)) = saved.as_ref() {
            if path == file && same_metadata(&metadata, stamp) {
                return Some((metadata, Ok(*cursor)));
            }
        }
    }
    let mut bytes = Vec::new();
    let cursor = std::io::Read::read_to_end(&mut handle, &mut bytes)
        .map_err(|error| error.to_string())
        .and_then(|_| serde_json::from_slice(&bytes).map_err(|_| "本地会话快照无法读取，原数据已保留".into()))
        .and_then(|mut snapshot| {
            crate::workspace_history::hydrate(file, &mut snapshot, None)?;
            validated_cursor(&snapshot)
        });
    Some((metadata, cursor))
}

#[cfg(unix)]
fn same_generation(file: &Path, old: &std::fs::Metadata) -> bool {
    std::fs::metadata(file).is_ok_and(|new| same_metadata(&new, old))
}

#[cfg(unix)]
fn same_metadata(new: &std::fs::Metadata, old: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (old.dev(), old.ino(), old.len(), old.ctime(), old.ctime_nsec(), old.mtime(), old.mtime_nsec()) ==
    (new.dev(), new.ino(), new.len(), new.ctime(), new.ctime_nsec(), new.mtime(), new.mtime_nsec())
}

pub(crate) fn prepare_save(file: &Path, snapshot: &mut Value) -> Result<PreparedSnapshot, String> {
    valid_workspace(snapshot)?;
    crate::transcript_payload::compact(file.parent().ok_or("会话目录不存在")?, snapshot)?;
    let staged = crate::workspace_history::prepare(file, snapshot)?;
    Ok(PreparedSnapshot {
        staged,
        #[cfg(unix)]
        previous: previous_generation(file),
    })
}

pub(crate) fn publish_save(
    file: &Path,
    store: &HostStore,
    snapshot: &Value,
    prepared: PreparedSnapshot,
) -> Result<(), String> {
    let projection = commit_save(file, store, snapshot, prepared)?;
    crate::host_team::role_policy::publish(store, projection.as_ref().unwrap_or(snapshot))
}

// Successful return is the publication boundary. Subsequent host projections
// can fail independently and must not leave the renderer on the previous base.
pub(crate) fn commit_save(
    file: &Path,
    store: &HostStore,
    snapshot: &Value,
    prepared: PreparedSnapshot,
) -> Result<Option<Value>, String> {
    store.validate_projection(snapshot)?;
    // An obsolete WebView must not roll back an already saved projection,
    // even before it reaches the compaction horizon.
    let read_previous = || -> Result<Option<u64>, String> {
        match read(file)? {
            Some(previous) => validated_cursor(&previous),
            None => Ok(None),
        }
    };
    #[cfg(unix)]
    let previous = match prepared.previous {
        Some((stamp, cursor)) if same_generation(file, &stamp) => cursor?,
        _ => read_previous()?,
    };
    #[cfg(not(unix))]
    let previous = read_previous()?;
    if let Some(cursor) = previous {
        if projection_cursor(snapshot)?.is_none_or(|next| next < cursor) {
            return Err("当前执行投影落后于已保存会话，正在恢复；原数据未被覆盖".into());
        }
    }
    prepared.staged.commit(file, snapshot)
}

#[cfg(test)]
pub fn save(file: &Path, store: &HostStore, snapshot: &mut Value) -> Result<(), String> {
    let prepared = prepare_save(file, snapshot)?;
    publish_save(file, store, snapshot, prepared)
}
pub fn recovery(file: &Path, store: &HostStore) -> Result<Checkpoint, String> {
    let snapshot = load(file, store)?;
    let cursor = projection_cursor(&snapshot)?.ok_or("尚无带游标的宿主恢复快照")?;
    Ok(Checkpoint {
        cursor,
        snapshot,
        created_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    })
}
pub fn compact(file: &Path, store: &HostStore, keep_events: u64) -> Result<u64, String> {
    let snapshot = load(file, store)?;
    if snapshot.is_null() {
        return store.retained_after();
    }
    store.compact(&snapshot, keep_events)
}
pub fn maintain(file: &Path, store: &HostStore) -> Result<(), String> {
    let retained = store.retained_after()?;
    if store.head()?.saturating_sub(retained) <= KEEP_EVENTS + 5_000 {
        return Ok(());
    }
    // Compaction takes the writer lock across checkpoint replacement and event
    // deletion. Let live event streams finish before that maintenance.
    if store.has_running_agents()? {
        return Ok(());
    }
    let Some(snapshot) = read(file)? else {
        return Ok(());
    };
    let Some(cursor) = projection_cursor(&snapshot)? else {
        return Ok(());
    };
    if cursor.saturating_sub(retained) > KEEP_EVENTS + 5_000 {
        valid(store, &snapshot)?;
        store.compact(&snapshot, KEEP_EVENTS)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (std::path::PathBuf, HostStore, Value) {
        let root = std::env::temp_dir().join(format!("lumo-snapshot-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root.join("host")).unwrap();
        store.claim("a", "s", "agent.run", &json!({})).unwrap();
        store.transition("a", "running", &Value::Null).unwrap();
        store.transition("a", "succeeded", &Value::Null).unwrap();
        let snapshot = json!({"version":1,"sessions":[{"id":"s","messages":[{"text":"kept"}]}],"workspaces":[],"agents":[],"profiles":[],"roles":[],"resources":[],"plugins":[],"hostEventCursor":3});
        (root, store, snapshot)
    }
    #[cfg(unix)]
    #[test]
    fn tool_permissions_require_the_validated_file_and_current_host_revision() {
        let (root, store, mut snapshot) = setup();
        let file = root.join("workspace.json");
        save(&file, &store, &mut snapshot).unwrap();
        let cursor = projection_cursor(&snapshot).unwrap();
        let stamp = std::fs::metadata(&file).unwrap();
        let data = tool_permissions_at(&file, &store, &stamp, cursor).unwrap();
        assert_eq!(data["sessions"][0]["id"], "s");
        assert!(data["sessions"][0].get("messages").is_none());
        store.connection().unwrap().execute(
            "UPDATE host_meta SET value=1 WHERE key='session_revision'", [],
        ).unwrap();
        assert!(tool_permissions_at(&file, &store, &stamp, cursor).is_none());
        snapshot["hostSessionRevision"] = json!(1);
        snapshot["sessions"][0]["archivedAt"] = json!(1);
        save(&file, &store, &mut snapshot).unwrap();
        assert!(tool_permissions_at(&file, &store, &stamp, cursor).is_none());
        let stamp = std::fs::metadata(&file).unwrap();
        let archived = tool_permissions_at(&file, &store, &stamp, cursor).unwrap();
        assert_eq!(archived["sessions"][0]["archivedAt"], 1);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn missing_stale_and_corrupt_files_recover_without_losing_original_bytes() {
        for original in [
            None,
            Some("{broken".to_string()),
            Some(json!({"version":1,"sessions":[],"hostEventCursor":0}).to_string()),
        ] {
            let (root, store, snapshot) = setup();
            let file = root.join("workspace.json");
            store.compact(&snapshot, 0).unwrap();
            if let Some(raw) = &original {
                std::fs::write(&file, raw).unwrap();
            }
            let recovered = load(&file, &store).unwrap();
            assert_eq!(recovered["sessions"], snapshot["sessions"]);
            assert_eq!(recovered["hostEventCursor"], 3);
            assert!(recovered["recoveryNotice"]
                .as_str()
                .unwrap()
                .contains("不会重复执行"));
            let backups: Vec<_> = std::fs::read_dir(&root)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().contains("recovery-"))
                .collect();
            assert_eq!(backups.len(), usize::from(original.is_some()));
            if let Some(raw) = original {
                assert_eq!(std::fs::read_to_string(backups[0].path()).unwrap(), raw);
            }
            assert_eq!(load(&file, &store).unwrap(), snapshot);
            assert_eq!(store.get("a").unwrap().unwrap().status, "succeeded");
            drop(store);
            std::fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn checkpoint_recovery_archives_large_tool_output_before_returning_to_the_renderer() {
        let (root, store, mut snapshot) = setup();
        let file = root.join("workspace.json");
        let text = "output ".repeat(10_000);
        snapshot["sessions"][0]["messages"][0] = json!({"blocks":[{"type":"tool","text":text} ]});
        store.compact(&snapshot, 0).unwrap();
        let compact = load_compact(&file, &store).unwrap();
        let block = &compact["sessions"][0]["messages"][0]["blocks"][0];
        assert!(block["textSource"].is_string());
        assert!(block["text"].as_str().unwrap().len() < text.len());
        assert_eq!(load(&file, &store).unwrap(), snapshot);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn routine_save_does_not_create_checkpoint_and_rejects_stale_or_future_state() {
        let (root, store, snapshot) = setup();
        let file = root.join("workspace.json");
        save(&file, &store, &mut snapshot.clone()).unwrap();
        assert!(store.checkpoint().unwrap().is_none());
        for cursor in [0, 2, 4] {
            let mut stale = snapshot.clone();
            stale["hostEventCursor"] = json!(cursor);
            assert!(save(&file, &store, &mut stale.clone()).is_err());
            assert_eq!(load(&file, &store).unwrap(), snapshot);
        }
        let mut legacy = snapshot.clone();
        legacy.as_object_mut().unwrap().remove("hostEventCursor");
        assert!(save(&file, &store, &mut legacy.clone()).is_err());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn fresh_file_takes_precedence_over_checkpoint_including_updated_preferences() {
        let (root, store, snapshot) = setup();
        let file = root.join("workspace.json");
        store.compact(&snapshot, 0).unwrap();
        store.claim("b", "s", "agent.run", &json!({})).unwrap();
        let mut fresh = snapshot;
        fresh["hostEventCursor"] = json!(4);
        fresh["activityFloatEnabled"] = json!(false);
        save(&file, &store, &mut fresh.clone()).unwrap();
        let recovery = recovery(&file, &store).unwrap();
        assert_eq!(recovery.cursor, 4);
        assert_eq!(recovery.snapshot, fresh);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn staged_save_checks_the_latest_workspace_and_discards_a_stale_temporary_file() {
        let (root, store, mut snapshot) = setup();
        let file = root.join("workspace.json");
        save(&file, &store, &mut snapshot).unwrap();
        let old = prepare_save(&file, &mut snapshot).unwrap();
        assert_eq!(read(&file).unwrap().unwrap(), snapshot);

        store.claim("b", "s", "agent.run", &json!({})).unwrap();
        let mut fresh = snapshot.clone();
        fresh["hostEventCursor"] = json!(4);
        save(&file, &store, &mut fresh).unwrap();
        let error = publish_save(&file, &store, &snapshot, old).unwrap_err();
        assert!(error.contains("落后于已保存会话"));
        assert_eq!(read(&file).unwrap().unwrap(), fresh);
        assert!(!std::fs::read_dir(&root).unwrap().flatten().any(|entry| {
            entry.path().extension().is_some_and(|extension| extension == "tmp")
        }));

        let prepared = prepare_save(&file, &mut fresh).unwrap();
        std::fs::write(&file, "corrupted by external replacement").unwrap();
        assert!(publish_save(&file, &store, &fresh, prepared).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "corrupted by external replacement");
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn corrupt_file_without_checkpoint_is_preserved_and_cannot_be_saved_over() {
        let (root, store, snapshot) = setup();
        let file = root.join("workspace.json");
        std::fs::write(&file, "original broken bytes").unwrap();
        assert!(load(&file, &store).is_err());
        assert!(save(&file, &store, &mut snapshot.clone()).is_err());
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "original broken bytes"
        );
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn saved_cursor_cache_rejects_same_size_external_changes_even_with_restored_mtime() {
        let (root, store, snapshot) = setup();
        let file = root.join("workspace.json");
        save(&file, &store, &mut snapshot.clone()).unwrap();
        assert_eq!(previous_generation(&file).unwrap().1.unwrap(), Some(3));
        let stamp = std::fs::metadata(&file).unwrap();
        let mut external = snapshot.clone();
        external["hostEventCursor"] = json!(4);
        std::fs::write(&file, serde_json::to_vec(&external).unwrap()).unwrap();
        std::fs::File::options().write(true).open(&file).unwrap().set_times(
            std::fs::FileTimes::new().set_modified(stamp.modified().unwrap())
        ).unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().len(), stamp.len());
        assert_eq!(previous_generation(&file).unwrap().1.unwrap(), Some(4));
        assert!(save(&file, &store, &mut snapshot.clone()).is_err());
        assert_eq!(read(&file).unwrap().unwrap(), external);
        std::fs::remove_dir_all(root).unwrap();
    }
}
