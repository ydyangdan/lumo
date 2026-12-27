//! Disk v2 keeps the workspace and message headers in an atomic JSON index.
//! Immutable history pages are committed first, so readers of either index
//! generation can finish without sharing the host event database's writer lock.
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    path::Path,
    time::Duration,
};

const DB: &str = "workspace-history.sqlite";
const INLINE: usize = 4096;
const PAGE_BLOCKS: usize = 64;
const INVALID: &str = "会话历史索引无效，原数据未被覆盖";
const STALE: &str = "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖";
const MISSING: &str = "会话历史正文缺失，原数据未被覆盖";
const CORRUPT: &str = "会话历史正文校验失败，原数据未被覆盖";

pub(crate) fn damaged(error: &str) -> bool {
    matches!(error, INVALID | MISSING | CORRUPT)
}

// Checking a page on load and when the sidecar changes keeps a damaged page
// out of future indexes without decompressing all history on every edit.
#[derive(PartialEq, Eq)]
struct Stamp {
    modified: std::time::SystemTime,
    len: u64,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}
fn stamp(path: &Path) -> Option<Stamp> {
    stamp_metadata(&fs::metadata(path).ok()?)
}
fn stamp_metadata(meta: &fs::Metadata) -> Option<Stamp> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Some(Stamp {
        modified: meta.modified().ok()?,
        len: meta.len(),
        #[cfg(unix)]
        identity: (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()),
    })
}

struct DeltaBase {
    digest: String,
    #[cfg(unix)]
    stamp: Option<Stamp>,
}

impl DeltaBase {
    fn matches(&self, path: &Path) -> Result<bool, String> {
        #[cfg(unix)]
        if let Some(before) = self.stamp.as_ref() {
            if stamp(path).as_ref() == Some(before) {
                return Ok(true);
            }
        }
        Ok(digest(&fs::read(path).map_err(failure)?) == self.digest)
    }
}
type Verified = (std::path::PathBuf, Stamp, Option<Stamp>);
// Verification covers exactly the pages of one index. A failed or abandoned
// prepare may have touched a different set in the same database.
static VERIFIED: std::sync::Mutex<Option<(Verified, String)>> = std::sync::Mutex::new(None);
fn sidecar(file: &Path) -> Option<Verified> {
    let path = file.with_file_name(DB);
    let wal = path.with_extension("sqlite-wal");
    let db = stamp(&path)?;
    // SQLite readers may create a zero-length WAL next to a fully checkpointed
    // database. It carries no frames and is equivalent to an absent WAL.
    let log = match fs::symlink_metadata(&wal) {
        Ok(meta) if !meta.is_file() => return None,
        Ok(meta) if meta.len() == 0 => None,
        Ok(_) => Some(stamp(&wal)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return None,
    };
    Some((path, db, log))
}

fn read_page(
    query: &mut rusqlite::Statement<'_>,
    hash: &str,
) -> Result<(Vec<Value>, Vec<u8>, usize), String> {
    let body: Vec<u8> = query
        .query_row([hash], |row| row.get(0))
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => MISSING.into(),
            _ => failure(e),
        })?;
    let bytes = zstd::decode_all(body.as_slice()).map_err(|_| CORRUPT)?;
    if digest(&bytes) != hash {
        return Err(CORRUPT.into());
    }
    let page: Vec<Value> = serde_json::from_slice(&bytes).map_err(|_| CORRUPT)?;
    if page.is_empty() || page.len() > PAGE_BLOCKS {
        return Err(INVALID.into());
    }
    Ok((page, body, bytes.len()))
}

fn failure(error: impl std::fmt::Display) -> String {
    format!("读取或写入会话历史失败：{error}")
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn private_file(path: &Path) -> Result<File, String> {
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path).map_err(failure)
}

struct HistoryPin(File);

impl Drop for HistoryPin {
    fn drop(&mut self) {
        // A concurrent child launch can temporarily inherit the file description.
        let _ = self.0.unlock();
    }
}
fn connect(file: &Path, write: bool) -> Result<Connection, String> {
    // macOS exposes its temporary directory via /var -> /private/var. Resolve
    // the parent only, retaining SQLite's no-follow check on the database.
    let path = dunce::canonicalize(file.parent().ok_or(INVALID)?)
        .map_err(failure)?
        .join(DB);
    let flags = if write {
        private_file(&path)?;
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)
        .map_err(failure)?;
    db.busy_timeout(Duration::from_secs(3)).map_err(failure)?;
    if write {
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS pages(hash TEXT PRIMARY KEY, body BLOB NOT NULL);
             CREATE TABLE IF NOT EXISTS orphans(hash TEXT PRIMARY KEY, since INTEGER NOT NULL);",
        )
        .map_err(failure)?;
    }
    Ok(db)
}

fn refs(message: &Value) -> Result<&[Value], String> {
    if message.get("blocks").is_some() {
        return Err(INVALID.into());
    }
    let ids = message["_history"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or(INVALID)?;
    if ids.iter().any(|id| {
        !id.as_str().is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        })
    }) {
        return Err(INVALID.into());
    }
    Ok(ids)
}

pub(crate) fn restore_session(
    file: &Path,
    session: &mut Value,
    db: &mut Option<Connection>,
    cancelled: impl Fn() -> bool,
) -> Result<(), String> {
    restore_session_with_pages(file, session, db, 0, None, cancelled)
}

// Reuse the actual validated compressed bytes. An index is only eligible if
// neither the host nor transcript compaction subsequently rewrote its messages.
type PageSpan = (usize, usize, usize);
type MessageSpan = (usize, usize, Vec<PageSpan>, Vec<i32>, usize);
#[derive(Default)]
pub(crate) struct StartupPages {
    messages: Vec<MessageSpan>,
    data: Vec<u8>,
    expanded: usize,
}

impl StartupPages {
    pub fn encode(self, snapshot: &mut Value) -> Result<Option<Vec<u8>>, String> {
        if self.expanded < 8 * 1024 * 1024 || !snapshot["_historyBase"].is_string() {
            return Ok(None);
        }
        for (si, mi, ..) in &self.messages {
            snapshot["sessions"][*si]["messages"][*mi]
                .as_object_mut()
                .ok_or(INVALID)?
                .remove("blocks");
        }
        // LWP1, little-endian header length, [snapshot, message spans], zstd frames.
        let mut bytes = b"LWP1\0\0\0\0".to_vec();
        serde_json::to_writer(&mut bytes, &(snapshot, self.messages)).map_err(failure)?;
        let size = u32::try_from(bytes.len() - 8).map_err(failure)?;
        bytes[4..8].copy_from_slice(&size.to_le_bytes());
        bytes.extend_from_slice(&self.data);
        Ok(Some(bytes))
    }
}

fn restore_session_with_pages(
    file: &Path,
    session: &mut Value,
    db: &mut Option<Connection>,
    si: usize,
    mut pages: Option<&mut StartupPages>,
    cancelled: impl Fn() -> bool,
) -> Result<(), String> {
    for (mi, message) in session
        .get_mut("messages")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .enumerate()
    {
        if cancelled() {
            return Err("会话历史读取已取消".into());
        }
        if message.get("_history").is_none() {
            continue;
        }
        if db.is_none() {
            *db = Some(connect(file, false)?);
        }
        let mut query = db
            .as_ref()
            .unwrap()
            .prepare_cached("SELECT body FROM pages WHERE hash=?1")
            .map_err(failure)?;
        let mut blocks = Vec::new();
        let mut deferred = pages.as_deref_mut().filter(|_| !active(message));
        let mut parts = Vec::new();
        for id in refs(message)? {
            if cancelled() {
                return Err("会话历史读取已取消".into());
            }
            let hash = id.as_str().ok_or(INVALID)?;
            let (page, body, len) = read_page(&mut query, hash)?;
            if let Some(packet) = deferred.as_deref_mut() {
                packet.expanded += len;
                packet.data.extend_from_slice(&body);
                parts.push((body.len(), len, page.len()));
            }
            blocks.extend(page);
        }
        if let Some(packet) = deferred {
            // JS uses UTF-16 code units for both its viewport budgets and line estimates.
            let mut characters = 0;
            let lengths = blocks
                .iter()
                .map(|b| {
                    let text = b["text"].as_str().unwrap_or_default();
                    let length = if text.is_ascii() {
                        text.len()
                    } else {
                        text.encode_utf16().count()
                    };
                    characters += length;
                    if b["type"] == "text" {
                        length.min(12000) as i32
                    } else {
                        -1
                    }
                })
                .collect();
            packet.messages.push((si, mi, parts, lengths, characters));
        }
        message.as_object_mut().unwrap().remove("_history");
        message["blocks"] = Value::Array(blocks);
    }
    Ok(())
}

pub(crate) fn hydrate_session(file: &Path, session: &mut Value) -> Result<(), String> {
    restore_session(file, session, &mut None, || false)
}
// Only hand the renderer a base for the exact validated on-disk generation.
// Externally edited metadata can still be loaded, but requires a full save.
pub(crate) fn load_index(
    file: &Path,
    snapshot: &mut Value,
    pages: Option<&mut StartupPages>,
) -> Result<Option<String>, String> {
    if snapshot["version"] != 2 {
        return Ok(None);
    }
    let id = snapshot
        .as_object_mut()
        .unwrap()
        .remove("_historyGeneration")
        .ok_or(INVALID)?;
    let matches = id == digest(&serde_json::to_vec(snapshot).map_err(failure)?);
    snapshot["_historyGeneration"] = id.clone();
    let before = sidecar(file);
    hydrate_inner(file, snapshot, None, pages)?;
    if !matches {
        return Ok(None);
    }
    let generation = id.as_str().ok_or(INVALID)?.to_owned();
    if before == sidecar(file) {
        if let Ok(mut saved) = VERIFIED.lock() {
            *saved = before.map(|stamp| (stamp, generation.clone()));
        }
    }
    Ok(Some(generation))
}

pub(crate) fn hydrate(
    file: &Path,
    snapshot: &mut Value,
    session_id: Option<&str>,
) -> Result<(), String> {
    hydrate_inner(file, snapshot, session_id, None)
}
fn hydrate_inner(
    file: &Path,
    snapshot: &mut Value,
    session_id: Option<&str>,
    mut pages: Option<&mut StartupPages>,
) -> Result<(), String> {
    if snapshot["version"] != 2 {
        return Ok(());
    }
    if !snapshot["_historyGeneration"].is_string() {
        return Err(INVALID.into());
    }
    let mut db = None;
    for (si, session) in snapshot["sessions"]
        .as_array_mut()
        .ok_or(INVALID)?
        .iter_mut()
        .enumerate()
    {
        if session_id.is_none_or(|id| session["id"] == id) {
            restore_session_with_pages(file, session, &mut db, si, pages.as_deref_mut(), || false)?;
        }
    }
    if session_id.is_none() {
        snapshot["version"] = json!(1);
        snapshot
            .as_object_mut()
            .unwrap()
            .remove("_historyGeneration");
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Delta {
    base: String,
    reuse: Vec<[usize; 4]>,
    #[serde(default)]
    histories: Vec<[usize; 2]>,
    #[serde(default)]
    prefixes: Vec<[usize; 5]>,
}
fn active(message: &Value) -> bool {
    matches!(message["status"].as_str(), Some("thinking" | "approval"))
}

// References only come from the previous durable index, never from the renderer.
// Indices are positional hints. Both stable identities must match after reordering.
fn apply_delta(
    file: &Path,
    index: &mut Value,
    delta: &Delta,
    pages: &mut HashMap<String, Vec<u8>>,
) -> Result<DeltaBase, String> {
    let mut handle = File::open(file).map_err(failure)?;
    #[cfg(unix)]
    let before = handle.metadata().ok().as_ref().and_then(stamp_metadata);
    let mut raw = Vec::new();
    std::io::Read::read_to_end(&mut handle, &mut raw).map_err(failure)?;
    #[cfg(unix)]
    let unchanged = before.filter(|value| {
        handle.metadata().ok().as_ref().and_then(stamp_metadata).as_ref() == Some(value)
    });
    let mut previous: Value = serde_json::from_slice(&raw).map_err(failure)?;
    if previous["version"] != 2 || previous["_historyGeneration"] != delta.base {
        return Err(STALE.into());
    }
    previous
        .as_object_mut()
        .unwrap()
        .remove("_historyGeneration");
    if digest(&serde_json::to_vec(&previous).map_err(failure)?) != delta.base {
        return Err(STALE.into());
    }
    let mut prefixed = HashSet::new();
    for ([si, mi, old_si, old_mi], prefix) in delta.reuse.iter().map(|&pos| (pos, None)).chain(
        delta
            .prefixes
            .iter()
            .map(|&[si, mi, os, om, n]| ([si, mi, os, om], Some(n))),
    ) {
        let old = &previous["sessions"][old_si];
        let old_message = &old["messages"][old_mi];
        let session = index["sessions"].get_mut(si).ok_or(INVALID)?;
        if !old["id"].is_string() || session["id"] != old["id"] {
            return Err(INVALID.into());
        }
        let message = session["messages"].get_mut(mi).ok_or(INVALID)?;
        if !old_message["id"].is_string()
            || old_message["id"] != message["id"]
            || active(old_message) != prefix.is_some()
            || active(message) != prefix.is_some()
        {
            return Err(INVALID.into());
        }
        if let Some(count) = prefix {
            // Only the host can supply page IDs. The old last page may have
            // been partial, so the renderer always sends that tail again.
            let previous = refs(old_message)?;
            if count == 0 || count >= previous.len() || !prefixed.insert((si, mi)) {
                return Err(INVALID.into());
            }
            let mut ids = previous[..count].to_vec();
            if message.get("_history").is_some() {
                ids.extend_from_slice(refs(message)?);
            } else {
                let blocks = message["blocks"]
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .ok_or(INVALID)?;
                ids.push(archive_page(
                    pages,
                    &serde_json::to_vec(blocks).map_err(failure)?,
                )?);
                message.as_object_mut().unwrap().remove("blocks");
            }
            message["_history"] = Value::Array(ids);
        } else if message.get("blocks").is_some() || message.get("_history").is_some() {
            return Err(INVALID.into());
        } else if old_message.get("_history").is_some() {
            refs(old_message)?;
            message["_history"] = old_message["_history"].clone();
        } else if old_message["blocks"].is_array() {
            message["blocks"] = old_message["blocks"].clone();
        } else {
            return Err(INVALID.into());
        }
    }
    for &[si, old_si] in &delta.histories {
        let old = previous["sessions"].get_mut(old_si).ok_or(INVALID)?;
        let session = index["sessions"].get_mut(si).ok_or(INVALID)?;
        if !old["id"].is_string()
            || session["id"] != old["id"]
            || !session["messages"].as_array().is_some_and(Vec::is_empty)
            || !old["messages"].as_array().is_some_and(|rows| !rows.is_empty())
        {
            return Err(INVALID.into());
        }
        session["messages"] = old["messages"].take();
    }
    Ok(DeltaBase {
        digest: digest(&raw),
        #[cfg(unix)]
        stamp: unchanged,
    })
}

fn without(value: &Value, key: &str) -> Value {
    Value::Object(
        value
            .as_object()
            .unwrap()
            .iter()
            .filter(|(k, _)| *k != key)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    )
}

fn archive_page(pages: &mut HashMap<String, Vec<u8>>, bytes: &[u8]) -> Result<Value, String> {
    let hash = digest(bytes);
    if !pages.contains_key(&hash) {
        pages.insert(hash.clone(), zstd::encode_all(bytes, 1).map_err(failure)?);
    }
    Ok(Value::String(hash))
}

// Keep large blocks out of the second in-memory copy. Bound repeated work on a
// streaming message to new pages and its final partial page.
fn build_index(snapshot: &Value) -> Result<(Value, HashMap<String, Vec<u8>>), String> {
    let mut index = without(snapshot, "sessions");
    let mut sessions = Vec::new();
    let mut pages = HashMap::new();
    for session in snapshot["sessions"].as_array().ok_or(INVALID)? {
        let mut entry = without(session, "messages");
        let mut messages = Vec::new();
        for message in session["messages"].as_array().ok_or(INVALID)? {
            if message.get("_history").is_some() {
                return Err(INVALID.into());
            }
            let Some(blocks) = message["blocks"].as_array() else {
                messages.push(message.clone());
                continue;
            };
            let mut ids = Vec::new();
            for page in blocks.chunks(PAGE_BLOCKS) {
                let bytes = serde_json::to_vec(page).map_err(failure)?;
                if blocks.len() <= PAGE_BLOCKS && bytes.len() <= INLINE {
                    break;
                }
                ids.push(archive_page(&mut pages, &bytes)?);
            }
            if ids.is_empty() {
                messages.push(message.clone());
            } else {
                let mut row = without(message, "blocks");
                row["_history"] = Value::Array(ids);
                messages.push(row);
            }
        }
        entry["messages"] = Value::Array(messages);
        sessions.push(entry);
    }
    index["sessions"] = Value::Array(sessions);
    Ok((index, pages))
}

fn referenced(index: &Value, require_body: bool) -> Result<HashSet<&str>, String> {
    let mut hashes = HashSet::new();
    for session in index["sessions"].as_array().ok_or(INVALID)? {
        for message in session["messages"].as_array().ok_or(INVALID)? {
            if message.get("_history").is_some() {
                for id in refs(message)? {
                    hashes.insert(id.as_str().ok_or(INVALID)?);
                }
            } else if require_body && !message["blocks"].is_array() {
                // A missing reuse entry must not erase an omitted body.
                return Err(INVALID.into());
            }
        }
    }
    Ok(hashes)
}

pub(crate) struct Prepared {
    staged: Option<crate::storage::PreparedSave>,
    pub generation: Option<String>,
    base: Option<DeltaBase>,
    // Post-commit reconciliation needs the message headers omitted by the renderer.
    projection: Option<Value>,
    // Collection never races a staged or unpublished set of pages.
    _pin: Option<HistoryPin>,
}

pub(crate) fn prepare(file: &Path, snapshot: &Value) -> Result<Prepared, String> {
    crate::host_snapshot::valid_workspace(snapshot)?;
    if snapshot.get("_historyGeneration").is_some() || snapshot.get("_historyBase").is_some() {
        return Err(INVALID.into());
    }
    let (mut index, mut pages) = build_index(snapshot)?;
    let delta: Option<Delta> = index
        .as_object_mut()
        .unwrap()
        .remove("_historyDelta")
        .map(serde_json::from_value)
        .transpose()
        .map_err(failure)?;
    let base = delta
        .as_ref()
        .map(|d| apply_delta(file, &mut index, d, &mut pages))
        .transpose()?;
    let hashes = referenced(&index, delta.is_some())?;
    let mut pin = None;
    let mut generation = None;
    if !hashes.is_empty() {
        fs::create_dir_all(file.parent().ok_or(INVALID)?).map_err(failure)?;
        let guard = private_file(&file.with_file_name("workspace-history.lock"))?;
        guard.lock_shared().map_err(failure)?;
        pin = Some(HistoryPin(guard));
        let current = sidecar(file);
        let verified = VERIFIED.lock().is_ok_and(|saved| {
            saved.as_ref().is_some_and(|(stamp, id)| {
                Some(stamp) == current.as_ref() && delta.as_ref().is_some_and(|d| d.base == *id)
            })
        });
        if !verified || !pages.is_empty() {
            let mut db = connect(file, !pages.is_empty())?;
            let tx = db
                .transaction_with_behavior(if pages.is_empty() {
                    TransactionBehavior::Deferred
                } else {
                    TransactionBehavior::Immediate
                })
                .map_err(failure)?;
            {
                let mut check = tx
                    .prepare("SELECT body FROM pages WHERE hash=?1")
                    .map_err(failure)?;
                let mut resurrect = tx
                    .prepare("DELETE FROM orphans WHERE hash=?1")
                    .map_err(failure)?;
                let mut insert=tx.prepare("INSERT INTO pages(hash,body) VALUES(?1,?2)
                        ON CONFLICT(hash) DO UPDATE SET body=excluded.body WHERE body<>excluded.body").map_err(failure)?;
                for hash in hashes {
                    if let Some(body) = pages.get(hash) {
                        // Never republish a damaged page when we have the actual content.
                        insert.execute(params![hash, body]).map_err(failure)?;
                        resurrect.execute([hash]).map_err(failure)?;
                    } else if !verified {
                        read_page(&mut check, hash)?;
                    }
                }
            }
            tx.commit().map_err(failure)?;
            drop(db);
        }
        index["version"] = json!(2);
        let id = digest(&serde_json::to_vec(&index).map_err(failure)?);
        index["_historyGeneration"] = json!(id);
        if let Ok(mut saved) = VERIFIED.lock() {
            // A no-write prepare must not bless an external change.
            let stamp = if pages.is_empty() {
                current
            } else {
                sidecar(file)
            };
            *saved = stamp.map(|stamp| (stamp, id.clone()));
        }
        generation = Some(id);
    }
    // apply_delta validated the base contents above. If the resulting
    // generation is identical, commit only needs to recheck that base.
    // This avoids staging and syncing the whole index for a redundant save.
    let unchanged = delta
        .as_ref()
        .is_some_and(|delta| generation.as_ref() == Some(&delta.base));
    let staged = if unchanged {
        None
    } else {
        Some(crate::storage::prepare_save(file, &index)?)
    };
    Ok(Prepared {
        staged,
        generation,
        base,
        projection: delta.filter(|d| !d.histories.is_empty()).map(|_| index),
        _pin: pin,
    })
}

impl Prepared {
    pub fn commit(self, file: &Path, snapshot: &Value) -> Result<Option<Value>, String> {
        if let Some(base) = self.base {
            if !base.matches(file)? {
                return Err("保存期间会话发生变化，请同步后重试".into());
            }
        } else if self.generation.is_some() {
            preserve_legacy(file)?;
        }
        if let Some(staged) = self.staged {
            staged.commit(snapshot)?;
        }
        Ok(self.projection)
    }
}

// A one-time snapshot of the original v1 bytes, independent of the new DB.
// Published only after fsync. Never overwrite a previous migration backup.
fn preserve_legacy(file: &Path) -> Result<(), String> {
    let backup = file.with_file_name("workspace.before-history-v2.json");
    if backup.try_exists().map_err(failure)? {
        return Ok(());
    }
    let mut source = match File::open(file) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(failure(e)),
    };
    #[derive(Deserialize)]
    struct Header {
        version: u64,
    }
    let mut reader = std::io::BufReader::new(&mut source);
    match serde_json::from_reader::<_, Header>(&mut reader) {
        Ok(Header { version: 1 }) => (),
        Err(error) if error.is_io() => return Err(failure(error)),
        _ => return Ok(()),
    }
    use std::io::Seek;
    source.rewind().map_err(failure)?;
    let tmp = file.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut target = options.open(&tmp).map_err(failure)?;
    let result = std::io::copy(&mut source, &mut target).and_then(|_| target.sync_all());
    drop(target);
    let result = result.and_then(|_| fs::rename(&tmp, &backup));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(failure)?;
    #[cfg(unix)]
    File::open(file.parent().ok_or(INVALID)?)
        .and_then(|dir| dir.sync_all())
        .map_err(failure)?;
    Ok(())
}
pub(crate) fn save(file: &Path, snapshot: &Value) -> Result<(), String> {
    prepare(file, snapshot)?.commit(file, snapshot).map(|_| ())
}

// Scan potentially large recovery copies without blocking new saves. Once we
// have the exclusive pin, verify both membership and file identities again.
fn indexes(file: &Path) -> Result<HashMap<std::path::PathBuf, Stamp>, String> {
    let mut inputs = HashMap::new();
    inputs.insert(file.to_owned(), stamp(file).ok_or(INVALID)?);
    for entry in fs::read_dir(file.parent().ok_or(INVALID)?).map_err(failure)? {
        let entry = entry.map_err(failure)?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if (name.starts_with("workspace.recovery-") && name.ends_with(".json"))
            || (crate::storage_maintenance::is_workspace_temp(&name)
                && entry.file_type().map_err(failure)?.is_file())
        {
            inputs.insert(entry.path(), stamp(&entry.path()).ok_or(INVALID)?);
        }
    }
    Ok(inputs)
}

// Background collection runs outside the host DB writer. Pins protect staged
// pages. Two passes a day apart protect readers of a recently replaced index.
pub(crate) fn maintain(file: &Path, now: u64) -> Result<(), String> {
    if !file.with_file_name(DB).is_file() {
        return Ok(());
    }
    let inputs = indexes(file)?;
    let mut live = HashSet::new();
    let mut mark = |path: &Path, temporary: bool| -> Result<(), String> {
        if !fs::symlink_metadata(path).map_err(failure)?.is_file() {
            return Err(INVALID.into());
        }
        let bytes = fs::read(path).map_err(failure)?;
        let mut value: Value = match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            // A torn temporary write was never published. A damaged recovery
            // backup, on the other hand, must stop reclamation.
            Err(_) if temporary => return Ok(()),
            Err(error) => return Err(failure(error)),
        };
        if value["version"] == 2 {
            // An incomplete current index cannot authorize page deletion.
            if path == file {
                let generation = value
                    .as_object_mut()
                    .unwrap()
                    .remove("_historyGeneration")
                    .ok_or(INVALID)?;
                if generation != digest(&serde_json::to_vec(&value).map_err(failure)?) {
                    return Err(INVALID.into());
                }
            }
            live.extend(referenced(&value, false)?.into_iter().map(str::to_owned));
        } else if !temporary {
            crate::host_snapshot::valid_workspace(&value)?;
        }
        Ok(())
    };
    for path in inputs.keys() {
        mark(path, path.extension().is_some_and(|s| s == "tmp"))?;
    }
    let lock = private_file(&file.with_file_name("workspace-history.lock"))?;
    if lock.try_lock().is_err() {
        return Ok(());
    }
    let _pin = HistoryPin(lock);
    if indexes(file)? != inputs {
        return Ok(());
    }
    let mut db = connect(file, true)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    tx.execute_batch("CREATE TEMP TABLE live(hash TEXT PRIMARY KEY) WITHOUT ROWID;")
        .map_err(failure)?;
    {
        let mut pin = tx
            .prepare("INSERT INTO live(hash) VALUES(?1)")
            .map_err(failure)?;
        for hash in live {
            pin.execute([hash]).map_err(failure)?;
        }
    }
    tx.execute(
        "DELETE FROM orphans WHERE hash IN (SELECT hash FROM live)",
        [],
    )
    .map_err(failure)?;
    tx.execute("INSERT OR IGNORE INTO orphans SELECT hash,?1 FROM pages WHERE hash NOT IN (SELECT hash FROM live)",[now as i64]).map_err(failure)?;
    tx.execute("DELETE FROM pages WHERE hash IN (SELECT hash FROM orphans WHERE since + 86400 <= ?1 LIMIT 256)",[now as i64]).map_err(failure)?;
    tx.execute(
        "DELETE FROM orphans WHERE hash NOT IN (SELECT hash FROM pages)",
        [],
    )
    .map_err(failure)?;
    tx.commit().map_err(failure)
}

#[cfg(test)]
mod tests;
