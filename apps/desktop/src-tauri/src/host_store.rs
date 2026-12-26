//! Transactional command receipts and local event outbox. UI listeners are
//! consumers of this store; a lost response must never cause a second command.
use rusqlite::{params, Connection, ErrorCode, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone)]
pub struct HostStore {
    file: PathBuf,
    _anchor: Arc<Mutex<Connection>>,
}

type Anchors = HashMap<PathBuf, Weak<Mutex<Connection>>>;
static ANCHORS: OnceLock<Mutex<Anchors>> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub command_id: String,
    pub session_id: String,
    pub kind: String,
    pub status: String,
    pub result: Value,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoredEvent {
    pub sequence: u64,
    pub command_id: String,
    pub session_id: String,
    pub kind: String,
    pub data: Value,
    pub at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Replay {
    pub events: Vec<StoredEvent>,
    pub next_cursor: u64,
    pub snapshot_required: bool,
    pub has_more: bool,
}

/// The UI projection and the cursor it has actually consumed are one value.
/// A checkpoint is a recovery source, never permission to re-execute a command.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub cursor: u64,
    pub snapshot: Value,
    pub created_at: u64,
}

#[derive(Debug, PartialEq)]
pub enum Claim {
    New(Receipt),
    Existing(Receipt),
}

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn err(e: impl std::fmt::Display) -> String {
    format!("本机执行存储失败：{e}")
}

pub(crate) fn is_busy_error(error: &str) -> bool {
    ["database is locked", "database is busy", "database table is locked"]
        .iter().any(|message| error.contains(message))
}

fn retry_setup<T>(mut setup: impl FnMut() -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match setup() {
            Err(rusqlite::Error::SqliteFailure(error, _))
                if matches!(error.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
                    && Instant::now() < deadline =>
            {
                // SQLite may skip the busy handler when opening a WAL snapshot
                // or upgrading the journal lock. Setup is safe to retry.
                std::thread::sleep(Duration::from_millis(25));
            }
            result => return result,
        }
    }
}
pub(crate) fn valid_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 200 || id.chars().any(char::is_control) {
        return Err("执行标识无效".into());
    }
    Ok(())
}
fn canonical(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let sorted: std::collections::BTreeMap<_, _> =
                map.iter().map(|(k, v)| (k.clone(), canonical(v))).collect();
            serde_json::to_value(sorted).expect("JSON values serialize")
        }
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        _ => value.clone(),
    }
}
pub fn fingerprint(value: &Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(canonical(value).to_string().as_bytes())
    )
}
pub fn projection_cursor(snapshot: &Value) -> Result<Option<u64>, String> {
    match snapshot.get("hostEventCursor") {
        None => Ok(None),
        Some(value) => value
            .as_u64()
            .filter(|cursor| *cursor <= 9_007_199_254_740_991)
            .map(Some)
            .ok_or_else(|| "会话快照的事件游标无效".into()),
    }
}
/// Unlike the event cursor, this version changes only when the host mutates
/// conversations. Old WebViews may share an event cursor without possessing
/// the newly published session; they must not save over that publication.
pub(crate) fn session_revision(snapshot: &Value) -> Result<u64, String> {
    match snapshot.get("hostSessionRevision") {
        None => Ok(0),
        Some(value) => value
            .as_u64()
            .filter(|n| *n <= 9_007_199_254_740_991)
            .ok_or_else(|| "会话快照的宿主变更版本无效".into()),
    }
}

pub(crate) fn validate_projection_on(db: &Connection, snapshot: &Value) -> Result<(), String> {
    let (retained, checkpoint, head, revision): (u64, u64, u64, u64) = db.query_row(
        "SELECT (SELECT value FROM host_meta WHERE key='retained_after'),COALESCE((SELECT cursor FROM host_checkpoint WHERE id=1),0),COALESCE((SELECT MAX(sequence) FROM host_events),0),(SELECT value FROM host_meta WHERE key='session_revision')",
        [], |r| Ok((r.get::<_,i64>(0)? as u64, r.get::<_,i64>(1)? as u64, r.get::<_,i64>(2)? as u64, r.get::<_,i64>(3)? as u64)),
    ).map_err(err)?;
    if session_revision(snapshot)? != revision {
        return Err("会话列表尚未同步宿主变更，请同步后重试；已发布会话未被覆盖".into());
    }
    let minimum = retained.max(checkpoint);
    let Some(cursor) = projection_cursor(snapshot)? else {
        return if minimum == 0 {
            Ok(())
        } else {
            Err("当前会话快照已过期，正在从宿主恢复；原数据未被覆盖".into())
        };
    };
    if cursor < minimum {
        return Err("当前会话快照已过期，正在从宿主恢复；原数据未被覆盖".into());
    }
    if cursor > head.max(retained) {
        return Err("会话快照游标超过宿主事件位置".into());
    }
    Ok(())
}
pub(crate) fn ensure_dispatch_open(db: &Connection, session: &str) -> Result<(), String> {
    let sealed: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM host_dispatch_seals WHERE session_id=?1)", [session], |r| r.get(0)).map_err(err)?;
    if sealed { return Err("此会话已核对为未派发并封存，请从定时计划创建新一轮执行。".into()); }
    let inbox:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_inbox')",[],|r|r.get(0)).map_err(err)?;
    if inbox {
        let stopping:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM task_inbox WHERE json_extract(document,'$.sessionId')=?1 AND json_extract(document,'$.controlPending') IS NOT NULL)",[session],|r|r.get(0)).map_err(err)?;
        if stopping {return Err("关联任务正在停止，请等待停止回执后继续执行。".into());}
        let cleaning:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM task_inbox WHERE json_extract(document,'$.sessionId')=?1 AND json_extract(document,'$.management.workspace.status') IN ('releasing','restoring'))",[session],|r|r.get(0)).map_err(err)?;
        if cleaning {return Err("任务空间正在清理或恢复，请等待完成后继续。".into());}
    }
    Ok(())
}
fn receipt(row: &rusqlite::Row<'_>) -> rusqlite::Result<Receipt> {
    let result: String = row.get(4)?;
    Ok(Receipt {
        command_id: row.get(0)?,
        session_id: row.get(1)?,
        kind: row.get(2)?,
        status: row.get(3)?,
        result: serde_json::from_str(&result).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e))
        })?,
        created_at: row.get::<_, i64>(5)? as u64,
        updated_at: row.get::<_, i64>(6)? as u64,
    })
}
const RECEIPT_COLUMNS: &str =
    "command_id, session_id, kind, status, result, created_at, updated_at";

impl HostStore {
    pub(crate) fn identity(&self) -> &std::path::Path {
        &self.file
    }
    pub fn head(&self) -> Result<u64, String> {
        self.connection()?.query_row("SELECT MAX(COALESCE((SELECT MAX(sequence) FROM host_events),0),(SELECT value FROM host_meta WHERE key='retained_after'))",[],|r|r.get::<_,i64>(0).map(|n|n as u64)).map_err(err)
    }
    pub fn open(root: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(root).map_err(err)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o700)).map_err(err)?;
        }
        let file = root.join("host.sqlite");
        // Checkpoint namespaces already depend on the configured path returned by identity().
        let anchor_key = dunce::canonicalize(root).map_err(err)?.join("host.sqlite");
        {
            let anchors = ANCHORS.get_or_init(Default::default).lock().map_err(err)?;
            if let Some(anchor) = anchors.get(&anchor_key).and_then(Weak::upgrade) {
                return Ok(Self { file, _anchor: anchor });
            }
        }
        // Opening or migrating one file must not hold the registry lock for other databases.
        let connection = Self::open_connection(&file).map_err(err)?;
        retry_setup(|| {
            let mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
            if mode != "wal" {
                connection.pragma_update(None, "journal_mode", "WAL")?;
            }
            connection.execute_batch("
            CREATE TABLE IF NOT EXISTS host_commands (
                command_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL,
                fingerprint TEXT NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL DEFAULT 'null',
                created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS host_commands_session ON host_commands(session_id, created_at);
            CREATE INDEX IF NOT EXISTS host_commands_run ON host_commands(session_id, created_at) WHERE kind='agent.run';
            CREATE INDEX IF NOT EXISTS host_commands_live ON host_commands(kind, command_id)
                WHERE status IN ('accepted','running');
            CREATE TABLE IF NOT EXISTS host_events (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                command_id TEXT NOT NULL REFERENCES host_commands(command_id),
                session_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS host_events_session ON host_events(session_id, sequence);
            CREATE INDEX IF NOT EXISTS host_events_command ON host_events(command_id, sequence);
            CREATE TABLE IF NOT EXISTS host_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
            INSERT OR IGNORE INTO host_meta(key,value) VALUES ('retained_after',0);
            INSERT OR IGNORE INTO host_meta(key,value) VALUES ('session_revision',0);
            CREATE TABLE IF NOT EXISTS host_checkpoint (
                id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL,
                snapshot TEXT NOT NULL, created_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS host_dispatch_seals (session_id TEXT PRIMARY KEY, sealed_at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS host_session_creations (
                revision INTEGER PRIMARY KEY CHECK(revision>0),
                command_id TEXT NOT NULL UNIQUE REFERENCES host_commands(command_id),
                mutation TEXT NOT NULL);")
        }).map_err(err)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // SQLite WAL and SHM files inherit the database's restrictive mode.
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))
                .map_err(err)?;
        }
        // Keep one idle connection open while the host is live. Otherwise each
        // IPC burst can race the last connection's exclusive WAL close/checkpoint.
        let anchor = Arc::new(Mutex::new(connection));
        let mut anchors = ANCHORS.get_or_init(Default::default).lock().map_err(err)?;
        if let Some(existing) = anchors.get(&anchor_key).and_then(Weak::upgrade) {
            drop(anchors);
            return Ok(Self { file, _anchor: existing });
        }
        anchors.retain(|_, weak| weak.strong_count() > 0);
        anchors.insert(anchor_key, Arc::downgrade(&anchor));
        Ok(Self { file, _anchor: anchor })
    }
    pub(crate) fn connection(&self) -> Result<Connection, String> {
        Self::open_connection(&self.file).map_err(err)
    }
    fn open_connection(file: &Path) -> rusqlite::Result<Connection> {
        retry_setup(|| {
            let db = Connection::open(file)?;
            db.busy_timeout(Duration::from_secs(5))?;
            db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
            Ok(db)
        })
    }
    pub fn checkpoint(&self) -> Result<Option<Checkpoint>, String> {
        self.connection()?
            .query_row(
                "SELECT cursor,snapshot,created_at FROM host_checkpoint WHERE id=1",
                [],
                |r| {
                    let raw = r.get_ref(1)?;
                    let bytes = match raw {
                        rusqlite::types::ValueRef::Text(bytes) | rusqlite::types::ValueRef::Blob(bytes) => bytes,
                        _ => return Err(rusqlite::Error::InvalidColumnType(1, "snapshot".into(), raw.data_type())),
                    };
                    let snapshot = crate::startup_payload::decode(bytes).map_err(|e| {
                        rusqlite::Error::FromSqlConversionFailure(
                            1,
                            raw.data_type(),
                            Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
                        )
                    })?;
                    Ok(Checkpoint {
                        cursor: r.get::<_, i64>(0)? as u64,
                        snapshot,
                        created_at: r.get::<_, i64>(2)? as u64,
                    })
                },
            )
            .optional()
            .map_err(err)
    }
    pub fn retained_after(&self) -> Result<u64, String> {
        self.connection()?
            .query_row(
                "SELECT value FROM host_meta WHERE key='retained_after'",
                [],
                |r| r.get::<_, i64>(0).map(|v| v as u64),
            )
            .map_err(err)
    }
    pub fn has_running_agents(&self) -> Result<bool, String> {
        self.connection()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM host_commands WHERE kind='agent.run' AND status IN ('accepted','running'))",
            [],
            |row| row.get(0),
        ).map_err(err)
    }
    /// Refuse an obsolete WebView's save after compaction. Otherwise that save
    /// could overwrite the only recoverable transcript with an older prefix.
    pub fn validate_projection(&self, snapshot: &Value) -> Result<(), String> {
        validate_projection_on(&self.connection()?, snapshot)
    }
    /// Called with the workspace save lock. A snapshot is committed in the
    /// same SQLite transaction as deleting the event prefix it replaces.
    pub fn compact(&self, snapshot: &Value, keep_events: u64) -> Result<u64, String> {
        let cursor =
            projection_cursor(snapshot)?.ok_or("旧版快照尚未迁移事件游标，不能清理执行记录")?;
        if snapshot["version"] != 1 || !snapshot["sessions"].is_array() {
            return Err("无法使用无效会话快照清理执行记录".into());
        }
        let raw = crate::startup_payload::encode(snapshot, true).map_err(err)?;
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        validate_projection_on(&tx, snapshot)?;
        let retained: u64 = tx
            .query_row(
                "SELECT value FROM host_meta WHERE key='retained_after'",
                [],
                |r| r.get::<_, i64>(0).map(|v| v as u64),
            )
            .map_err(err)?;
        let head: u64 = tx
            .query_row(
                "SELECT MAX(COALESCE((SELECT MAX(sequence) FROM host_events),0),?1)",
                [retained as i64],
                |r| r.get::<_, i64>(0).map(|v| v as u64),
            )
            .map_err(err)?;
        if cursor < retained || cursor > head {
            return Err("恢复快照游标无效；执行记录未清理".into());
        }
        let previous: u64 = tx
            .query_row(
                "SELECT COALESCE((SELECT cursor FROM host_checkpoint WHERE id=1),0)",
                [],
                |r| r.get::<_, i64>(0).map(|v| v as u64),
            )
            .map_err(err)?;
        if cursor < previous {
            return Err("不能使用更旧的投影替换恢复快照".into());
        }
        let through = cursor.saturating_sub(keep_events);
        // Probe the first event of each live command to avoid walking historical events under the writer lock.
        let boundary: u64 = tx.query_row(
            "SELECT COALESCE(MIN((
                SELECT sequence FROM host_events WHERE command_id=c.command_id AND sequence<=?1
                 ORDER BY sequence LIMIT 1
            ))-1,?1) FROM host_commands c WHERE c.status IN ('accepted','running')",
            [through as i64],
            |row| row.get::<_, i64>(0).map(|value| value as u64),
        ).map_err(err)?;
        if boundary <= retained {
            return Ok(retained);
        }
        tx.execute("INSERT INTO host_checkpoint(id,cursor,snapshot,created_at) VALUES(1,?1,?2,?3) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor,snapshot=excluded.snapshot,created_at=excluded.created_at",params![cursor as i64,raw,now() as i64]).map_err(err)?;
        tx.execute(
            "DELETE FROM host_session_creations WHERE revision<=?1",
            [session_revision(snapshot)? as i64],
        )
        .map_err(err)?;
        tx.execute(
            "DELETE FROM host_events WHERE sequence<=?1",
            [boundary as i64],
        )
        .map_err(err)?;
        tx.execute(
            "UPDATE host_meta SET value=?1 WHERE key='retained_after'",
            [boundary as i64],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(boundary)
    }
    /// Claims ownership and writes the first outbox event in the same commit.
    /// The request is hashed, not copied into receipts or diagnostic logs.
    pub fn claim(
        &self,
        id: &str,
        session: &str,
        kind: &str,
        request: &Value,
    ) -> Result<Claim, String> {
        for value in [id, session, kind] {
            valid_id(value)?;
        }
        let hash = fingerprint(request);
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        ensure_dispatch_open(&tx, session)?;
        let previous: Option<(Receipt, String)> = tx
            .query_row(
                &format!(
                    "SELECT {RECEIPT_COLUMNS}, fingerprint FROM host_commands WHERE command_id=?1"
                ),
                [id],
                |row| Ok((receipt(row)?, row.get(7)?)),
            )
            .optional()
            .map_err(err)?;
        if let Some((previous, previous_hash)) = previous {
            if previous.session_id != session || previous.kind != kind || previous_hash != hash {
                return Err("该命令 ID 已用于不同内容，请重新生成命令标识".into());
            }
            return Ok(Claim::Existing(previous));
        }
        let time = now();
        tx.execute("INSERT INTO host_commands(command_id,session_id,kind,fingerprint,status,created_at,updated_at) VALUES (?1,?2,?3,?4,'accepted',?5,?5)", params![id,session,kind,hash,time as i64]).map_err(err)?;
        tx.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES (?1,?2,'command.accepted',?3,?4)", params![id,session,serde_json::json!({"kind":kind}).to_string(),time as i64]).map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(Claim::New(Receipt {
            command_id: id.into(),
            session_id: session.into(),
            kind: kind.into(),
            status: "accepted".into(),
            result: Value::Null,
            created_at: time,
            updated_at: time,
        }))
    }
    /// A negative receipt is safe only when future delayed admission is fenced
    /// in the same SQLite transaction. Never infer non-dispatch from absence alone.
    pub fn seal_unaccepted_session(&self, session: &str) -> Result<Value, String> {
        valid_id(session)?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM host_commands WHERE session_id=?1", [session], |r| r.get(0)).map_err(err)?;
        if count != 0 {
            return Err("宿主已有该会话的接纳或操作记录，请查看原会话并核对回执；不能按未派发解除。".into());
        }
        tx.execute("INSERT OR IGNORE INTO host_dispatch_seals(session_id,sealed_at) VALUES(?1,?2)", rusqlite::params![session,now() as i64]).map_err(err)?;
        let at: i64 = tx.query_row("SELECT sealed_at FROM host_dispatch_seals WHERE session_id=?1", [session], |r|r.get(0)).map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(serde_json::json!({"sessionId":session,"status":"not-started","sealedAt":at}))
    }
    pub fn get(&self, id: &str) -> Result<Option<Receipt>, String> {
        self.connection()?
            .query_row(
                &format!("SELECT {RECEIPT_COLUMNS} FROM host_commands WHERE command_id=?1"),
                [id],
                receipt,
            )
            .optional()
            .map_err(err)
    }
    /// Only the owning coordinator transitions state; terminal receipts cannot
    /// be reopened by a late callback or reused by a retry.
    pub fn transition(&self, id: &str, status: &str, result: &Value) -> Result<Receipt, String> {
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let previous = tx
            .query_row(
                &format!("SELECT {RECEIPT_COLUMNS} FROM host_commands WHERE command_id=?1"),
                [id],
                receipt,
            )
            .optional()
            .map_err(err)?
            .ok_or("命令不存在")?;
        let permitted = match previous.status.as_str() {
            "accepted" => matches!(status, "running" | "failed" | "cancelled"),
            "running" => matches!(status, "succeeded" | "failed" | "cancelled" | "interrupted"),
            _ => false,
        };
        if previous.status == status && previous.result == *result {
            return Ok(previous);
        }
        if !permitted {
            return Err(format!("命令不能从 {} 切换为 {status}", previous.status));
        }
        let time = now();
        tx.execute(
            "UPDATE host_commands SET status=?2,result=?3,updated_at=?4 WHERE command_id=?1",
            params![id, status, result.to_string(), time as i64],
        )
        .map_err(err)?;
        tx.execute(
            "INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES (?1,?2,?3,?4,?5)",
            params![
                id,
                previous.session_id,
                format!("command.{status}"),
                result.to_string(),
                time as i64
            ],
        )
        .map_err(err)?;
        if previous.kind == "agent.run" && status != "running" {
            crate::task_inbox::concierge::runtime::record_child_result_on(&tx, id)?;
        }
        tx.commit().map_err(err)?;
        Ok(Receipt {
            status: status.into(),
            result: result.clone(),
            updated_at: time,
            ..previous
        })
    }
    pub fn append(&self, id: &str, kind: &str, data: &Value) -> Result<u64, String> {
        valid_id(kind)?;
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let (session, status): (String, String) = tx
            .query_row(
                "SELECT session_id,status FROM host_commands WHERE command_id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(err)?
            .ok_or("命令不存在")?;
        if !matches!(status.as_str(), "accepted" | "running") {
            return Err("命令已结束，拒绝迟到事件".into());
        }
        tx.execute(
            "INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES (?1,?2,?3,?4,?5)",
            params![id, session, kind, data.to_string(), now() as i64],
        )
        .map_err(err)?;
        let sequence = tx.last_insert_rowid() as u64;
        tx.commit().map_err(err)?;
        Ok(sequence)
    }
    /// A batch is committed before any member is published to a UI. A terminal
    /// Agent event and its command receipt become visible in the same commit.
    pub fn record_agent_events(
        &self,
        events: &[crate::types::AgentEvent],
    ) -> Result<Vec<StoredEvent>, String> {
        let deadline = Instant::now() + Duration::from_secs(45);
        loop {
            match self.record_agent_batch(events) {
                Err(error) if is_busy_error(&error) && Instant::now() < deadline => {
                    // An unsuccessful transaction rolls back in full before
                    // retry. The publisher emits only the committed batch.
                    std::thread::sleep(Duration::from_millis(40));
                }
                result => return result,
            }
        }
    }
    fn record_agent_batch(&self, events: &[crate::types::AgentEvent]) -> Result<Vec<StoredEvent>, String> {
        let mut db = self.connection()?;
        // Large recovery checkpoints may briefly hold the SQLite writer. The
        // bounded publisher coalesces queued deltas while this worker waits;
        // a short shared connection timeout must not abort healthy CLI output.
        db.busy_timeout(Duration::from_secs(4)).map_err(err)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let mut stored = Vec::with_capacity(events.len());
        for event in events {
            let (session, status): (String, String) = tx
                .query_row(
                    "SELECT session_id,status FROM host_commands WHERE command_id=?1",
                    [&event.run_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(err)?
                .ok_or("执行事件对应的命令不存在")?;
            if session != event.session_id {
                return Err("执行事件不属于当前会话".into());
            }
            // stderr/cleanup callbacks can arrive after the final result. They
            // must neither reopen the command nor corrupt a newer UI segment.
            if !matches!(status.as_str(), "accepted" | "running") {
                continue;
            }
            let time = now();
            let kind = format!("agent.{}", event.kind);
            tx.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES (?1,?2,?3,?4,?5)",params![event.run_id,session,kind,event.data.to_string(),time as i64]).map_err(err)?;
            stored.push(StoredEvent {
                sequence: tx.last_insert_rowid() as u64,
                command_id: event.run_id.clone(),
                session_id: session,
                kind,
                data: event.data.clone(),
                at: time,
            });
            if event.kind == "done" {
                let next = match event.data["status"].as_str() {
                    Some("completed") => "succeeded",
                    Some("cancelled") => "cancelled",
                    _ => "failed",
                };
                tx.execute("UPDATE host_commands SET status=?2,result=?3,updated_at=?4 WHERE command_id=?1",params![event.run_id,next,event.data.to_string(),time as i64]).map_err(err)?;
            }
            crate::task_inbox::concierge::runtime::record_event_on(&tx, event)?;
        }
        tx.commit().map_err(err)?;
        Ok(stored)
    }
    /// A global cursor is advanced only to the last delivered row. Callers must
    /// keep a separate cursor per optional session filter.
    pub fn replay(
        &self,
        cursor: u64,
        session: Option<&str>,
        limit: usize,
    ) -> Result<Replay, String> {
        if cursor > i64::MAX as u64 {
            return Err("事件游标无效".into());
        }
        let mut connection = self.connection()?;
        // Read the horizon and rows from the same WAL snapshot. Compaction
        // between two independent reads must not masquerade as a replay gap.
        let db = connection.transaction().map_err(err)?;
        let retained: u64 = db
            .query_row(
                "SELECT value FROM host_meta WHERE key='retained_after'",
                [],
                |r| r.get::<_, i64>(0).map(|v| v as u64),
            )
            .map_err(err)?;
        if cursor < retained {
            return Ok(Replay {
                events: vec![],
                next_cursor: retained,
                snapshot_required: true,
                has_more: false,
            });
        }
        let limit = limit.clamp(1, 1000);
        let columns = "SELECT sequence,command_id,session_id,kind,data,at FROM host_events";
        let predicate = match session {
            Some(_) => "WHERE session_id=?2 AND sequence>?1",
            None => "WHERE sequence>?1",
        };
        let mut query = db.prepare(&format!("{columns} {predicate} ORDER BY sequence LIMIT ?3")).map_err(err)?;
        let rows = query
            .query_map(params![cursor as i64, session, limit as i64 + 1], |row| {
                let raw: String = row.get(4)?;
                let data = serde_json::from_str(&raw).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(
                        4,
                        rusqlite::types::Type::Text,
                        Box::new(e),
                    )
                })?;
                Ok(StoredEvent {
                    sequence: row.get::<_, i64>(0)? as u64,
                    command_id: row.get(1)?,
                    session_id: row.get(2)?,
                    kind: row.get(3)?,
                    data,
                    at: row.get::<_, i64>(5)? as u64,
                })
            })
            .map_err(err)?;
        // A count-only page can contain hundreds of multi-megabyte tool
        // payloads. Bound transfer bytes too, retaining exact cursor order.
        let mut events = Vec::new();
        let mut bytes = 0usize;
        let mut has_more = false;
        for row in rows {
            let event = row.map_err(err)?;
            let size = serde_json::to_vec(&event).map_err(err)?.len();
            if events.len() >= limit || (!events.is_empty() && bytes + size > 2 * 1024 * 1024) {
                has_more = true;
                break;
            }
            bytes += size;
            events.push(event);
        }
        Ok(Replay {
            next_cursor: events.last().map(|e| e.sequence).unwrap_or(cursor),
            events,
            snapshot_required: false,
            has_more,
        })
    }
    /// Called once by the process owner on startup, never by a reconnecting UI.
    pub fn recover_interrupted(&self) -> Result<usize, String> {
        let mut db = self.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let ids: Vec<(String, String)> = {
            let mut query = tx
                .prepare("SELECT command_id,session_id FROM host_commands WHERE status='running' OR (status='accepted' AND kind='agent.run')")
                .map_err(err)?;
            let rows = query
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(err)?;
            rows.collect::<Result<_, _>>().map_err(err)?
        };
        let time = now();
        let result =
            serde_json::json!({"reason":"宿主进程已退出，任务可能已产生部分修改；请检查后恢复。"})
                .to_string();
        for (id, session) in &ids {
            // Forge already persists a conservative dispatch receipt. Preserve
            // it on restart rather than replacing remote-write evidence with
            // the generic Agent interruption message.
            tx.execute("UPDATE host_commands SET status='interrupted',result=CASE WHEN kind='forge.write' THEN result ELSE ?2 END,updated_at=?3 WHERE command_id=?1",params![id,result,time as i64]).map_err(err)?;
            tx.execute("INSERT INTO host_events(command_id,session_id,kind,data,at) VALUES (?1,?2,'command.interrupted',?3,?4)",params![id,session,result,time as i64]).map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok(ids.len())
    }
}

// A publisher can signal completion just before its worker releases the store.
// Own the final connection and close it here before deleting the test database.
#[cfg(test)]
pub(crate) async fn close_test_store(store: HostStore) {
    tokio::time::timeout(Duration::from_secs(5), async move {
        let mut anchor = store._anchor;
        while let Err(shared) = Arc::try_unwrap(anchor) {
            anchor = shared;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("background worker still holds the test database");
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn store() -> (PathBuf, HostStore) {
        let root = std::env::temp_dir().join(format!("lumo-host-test-{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&root).unwrap();
        (root, store)
    }

    #[test]
    fn a_busy_writer_preserves_the_batch_and_commits_each_event_once() {
        let (root, store) = store();
        store.claim("run", "session", "agent.run", &Value::Null).unwrap();
        store.transition("run", "running", &Value::Null).unwrap();
        let mut blocker = store.connection().unwrap();
        let transaction = blocker.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        let writer = std::thread::spawn({
            let store = store.clone();
            move || store.record_agent_events(&[
                crate::types::AgentEvent {
                    run_id: "run".into(), session_id: "session".into(), kind: "text".into(),
                    data: json!({"text":"kept"}),
                },
                crate::types::AgentEvent {
                    run_id: "run".into(), session_id: "session".into(), kind: "done".into(),
                    data: json!({"status":"completed"}),
                },
            ]).unwrap()
        });
        // Hold the writer beyond one SQLite wait so the entire batch is retried.
        std::thread::sleep(Duration::from_millis(4200));
        transaction.commit().unwrap();
        let stored = writer.join().unwrap();
        assert_eq!(stored.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["agent.text", "agent.done"]);
        let replay = store.replay(0, Some("session"), 100).unwrap();
        assert_eq!(replay.events.iter().filter(|e| e.kind == "agent.text").count(), 1);
        assert_eq!(store.get("run").unwrap().unwrap().status, "succeeded");
        drop(blocker);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_first_opens_share_one_anchor_and_preserve_receipts() {
        let root = std::env::temp_dir().join(format!("lumo-anchor-startup-{}", uuid::Uuid::new_v4()));
        let barrier = std::sync::Barrier::new(8);
        let stores = std::thread::scope(|scope| {
            let threads: Vec<_> = (0..8).map(|worker| {
                let root = &root;
                let barrier = &barrier;
                scope.spawn(move || {
                    barrier.wait();
                    let store = HostStore::open(root).unwrap();
                    store.claim(&format!("worker-{worker}"),"session","probe",&serde_json::json!({})).unwrap();
                    store
                })
            }).collect();
            threads.into_iter().map(|t|t.join().unwrap()).collect::<Vec<_>>()
        });
        assert!(stores.iter().all(|s| Arc::ptr_eq(&s._anchor,&stores[0]._anchor)));
        assert_eq!(stores[0].replay(0,None,100).unwrap().events.len(),8);
        drop(stores);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn blocked_database_initialization_does_not_block_an_independent_store() {
        let root = std::env::temp_dir().join(format!("lumo-anchor-isolation-{}", uuid::Uuid::new_v4()));
        let blocked = root.join("blocked");
        std::fs::create_dir_all(&blocked).unwrap();
        let mut legacy = Connection::open(blocked.join("host.sqlite")).unwrap();
        legacy.execute_batch("CREATE TABLE retained(value INTEGER); INSERT INTO retained VALUES(42)").unwrap();
        let reader = legacy.transaction().unwrap();
        assert_eq!(reader.query_row("SELECT value FROM retained", [], |r| r.get::<_,i64>(0)).unwrap(), 42);
        let opening = std::thread::spawn(move || HostStore::open(&blocked));
        std::thread::sleep(Duration::from_millis(150));
        let (send, receive) = std::sync::mpsc::channel();
        let other = root.join("independent");
        let independent = std::thread::spawn(move || { send.send(HostStore::open(&other)).unwrap(); });
        let result = receive.recv_timeout(Duration::from_secs(1));
        reader.commit().unwrap();
        drop(legacy);
        let first = opening.join().unwrap().unwrap();
        let second = match result {
            Ok(store) => store.unwrap(),
            Err(error) => {
                let _ = receive.recv_timeout(Duration::from_secs(5));
                independent.join().unwrap();
                panic!("independent database waited for another database's WAL initialization: {error}");
            }
        };
        independent.join().unwrap();
        assert_eq!(first.head().unwrap(), 0);
        assert_eq!(second.head().unwrap(), 0);
        drop((first, second));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn initializes_wal_after_a_concurrent_reader_releases_the_legacy_database() {
        let root = std::env::temp_dir().join(format!("lumo-host-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let mut legacy = Connection::open(root.join("host.sqlite")).unwrap();
        legacy.execute_batch("CREATE TABLE retained (value INTEGER); INSERT INTO retained VALUES (42);").unwrap();
        let reader = legacy.transaction().unwrap();
        assert_eq!(reader.query_row("SELECT value FROM retained", [], |row| row.get::<_, u32>(0)).unwrap(), 42);
        let opening = std::thread::spawn({
            let root = root.clone();
            move || HostStore::open(&root)
        });
        std::thread::sleep(Duration::from_millis(200));
        reader.commit().unwrap();
        drop(legacy);
        let store = opening.join().unwrap().unwrap();
        let db = store.connection().unwrap();
        assert_eq!(db.query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0)).unwrap(), "wal");
        assert_eq!(db.query_row("SELECT value FROM retained", [], |row| row.get::<_, u32>(0)).unwrap(), 42);
        assert_eq!(store.head().unwrap(), 0);
        drop(db);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn negative_receipt_fences_delayed_admission_and_survives_restart() {
        let (root, s) = store();
        let proof = s.seal_unaccepted_session("scheduled").unwrap();
        assert_eq!(proof["status"], "not-started");
        let reopened = HostStore::open(&root).unwrap();
        assert_eq!(proof, reopened.seal_unaccepted_session("scheduled").unwrap());
        assert!(reopened.claim("late", "scheduled", "agent.run", &json!({})).is_err());
        assert!(reopened.get("late").unwrap().is_none());
        reopened.claim("accepted", "other", "agent.run", &json!({})).unwrap();
        assert!(reopened.seal_unaccepted_session("other").is_err());
        drop((reopened, s));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn seal_and_admission_race_have_exactly_one_winner() {
        let (root, s) = store();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let worker = { let s = s.clone(); let barrier = barrier.clone();
            std::thread::spawn(move || { barrier.wait(); s.claim("late", "scheduled", "agent.run", &json!({})).is_ok() }) };
        barrier.wait();
        let sealed = s.seal_unaccepted_session("scheduled").is_ok();
        assert_ne!(sealed, worker.join().unwrap());
        assert_eq!(s.get("late").unwrap().is_none(), sealed);
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn duplicate_receipts_survive_reopen_and_reject_changed_payload() {
        let (root, s) = store();
        assert!(matches!(
            s.claim("c", "s", "run", &json!({"prompt":"one"})).unwrap(),
            Claim::New(_)
        ));
        let reopened = HostStore::open(&root).unwrap();
        assert!(matches!(
            reopened
                .claim("c", "s", "run", &json!({"prompt":"one"}))
                .unwrap(),
            Claim::Existing(_)
        ));
        assert!(reopened
            .claim("c", "s", "run", &json!({"prompt":"two"}))
            .is_err());
        assert!(reopened
            .claim("c", "another", "run", &json!({"prompt":"one"}))
            .is_err());
        assert_eq!(s.replay(0, None, 20).unwrap().events.len(), 1);
        drop((reopened, s));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn concurrent_claim_has_exactly_one_owner() {
        let (root, s) = store();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let s = s.clone();
                let b = barrier.clone();
                std::thread::spawn(move || {
                    b.wait();
                    matches!(
                        s.claim("same", "s", "run", &json!({"x":1})).unwrap(),
                        Claim::New(_)
                    )
                })
            })
            .collect();
        assert_eq!(
            handles
                .into_iter()
                .filter_map(|h| h.join().ok())
                .filter(|v| *v)
                .count(),
            1
        );
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn transition_and_outbox_are_atomic_and_terminal_is_final() {
        let (root, s) = store();
        s.claim("c", "s", "run", &json!({})).unwrap();
        assert!(s.transition("c", "succeeded", &Value::Null).is_err());
        s.transition("c", "running", &Value::Null).unwrap();
        s.append("c", "text", &json!({"text":"hello"})).unwrap();
        s.transition("c", "succeeded", &json!({"answer":1}))
            .unwrap();
        assert!(s.transition("c", "running", &Value::Null).is_err());
        assert!(s.append("c", "text", &json!({})).is_err());
        assert!(s
            .transition("c", "succeeded", &json!({"answer":2}))
            .is_err());
        assert!(s.transition("c", "succeeded", &json!({"answer":1})).is_ok());
        let replay = s.replay(0, None, 100).unwrap();
        assert_eq!(replay.events.len(), 4);
        assert_eq!(replay.events.last().unwrap().kind, "command.succeeded");
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn replay_pages_filter_sessions_without_skipping_events() {
        let (root, s) = store();
        for id in ["a", "b"] {
            s.claim(id, id, "run", &json!({})).unwrap();
            s.transition(id, "running", &Value::Null).unwrap();
        }
        let page = s.replay(0, Some("a"), 1).unwrap();
        assert!(page.has_more);
        assert_eq!(page.events.len(), 1);
        let next = s.replay(page.next_cursor, Some("a"), 1).unwrap();
        assert!(!next.has_more);
        assert_eq!(next.events[0].kind, "command.running");
        assert_eq!(
            s.replay(next.next_cursor, Some("b"), 100)
                .unwrap()
                .events
                .len(),
            2
        );
        assert!(s.replay(u64::MAX, None, 1).is_err());
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn replay_bounds_large_payload_pages_and_keeps_every_event_in_order() {
        let (root,s)=store();s.claim("large","s","run",&json!({})).unwrap();
        for i in 0..5 {s.append("large","tool",&json!({"index":i,"output":"x".repeat(900_000)})).unwrap();}
        let mut cursor=0;let mut seen=vec![];let mut pages=0;
        loop {let page=s.replay(cursor,None,200).unwrap();assert!(!page.events.is_empty());
            assert!(serde_json::to_vec(&page.events).unwrap().len()<2*1024*1024);
            for e in &page.events {assert!(e.sequence>cursor);if e.kind=="tool"{seen.push(e.data["index"].as_u64().unwrap());}}
            cursor=page.next_cursor;pages+=1;if !page.has_more{break;}
        }
        assert_eq!(seen,vec![0,1,2,3,4]);assert!(pages>=3);
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn recovery_preserves_queued_and_never_reexecutes_running() {
        let (root, s) = store();
        for id in ["queued", "running", "done"] {
            s.claim(id, "s", "run", &json!({})).unwrap();
        }
        s.claim("launch-gap", "s", "agent.run", &json!({})).unwrap();
        s.transition("running", "running", &Value::Null).unwrap();
        s.transition("done", "running", &Value::Null).unwrap();
        s.transition("done", "succeeded", &Value::Null).unwrap();
        assert_eq!(s.recover_interrupted().unwrap(), 2);
        assert_eq!(s.recover_interrupted().unwrap(), 0);
        assert_eq!(s.get("queued").unwrap().unwrap().status, "accepted");
        assert_eq!(s.get("running").unwrap().unwrap().status, "interrupted");
        assert_eq!(s.get("launch-gap").unwrap().unwrap().status, "interrupted");
        assert_eq!(s.get("done").unwrap().unwrap().status, "succeeded");
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pruning_requires_snapshot_and_preserves_active_prefix() {
        let (root, s) = store();
        s.claim("a", "s", "run", &json!({})).unwrap();
        s.transition("a", "running", &Value::Null).unwrap();
        s.transition("a", "succeeded", &Value::Null).unwrap();
        s.claim("b", "s", "run", &json!({})).unwrap();
        let maximum = s.replay(0, None, 100).unwrap().next_cursor;
        let snapshot = json!({"version":1,"sessions":[],"hostEventCursor":maximum});
        s.compact(&snapshot, 0).unwrap();
        let replay = s.replay(0, None, 100).unwrap();
        assert!(replay.snapshot_required);
        assert_eq!(replay.next_cursor, maximum - 1);
        let replay = s.replay(replay.next_cursor, None, 100).unwrap();
        assert_eq!(replay.events.len(), 1);
        assert_eq!(replay.events[0].command_id, "b");
        assert_eq!(s.checkpoint().unwrap().unwrap().snapshot, snapshot);
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn fingerprint_is_order_invariant_and_receipts_do_not_contain_request_secrets() {
        assert_eq!(
            fingerprint(&json!({"a":1,"b":{"z":2,"x":3}})),
            fingerprint(&json!({"b":{"x":3,"z":2},"a":1}))
        );
        let (root, s) = store();
        s.claim("c", "s", "run", &json!({"key":"PRIVATE_SECRET"}))
            .unwrap();
        assert!(!std::fs::read(&s.file)
            .unwrap()
            .windows(14)
            .any(|w| w == b"PRIVATE_SECRET"));
        assert!(!serde_json::to_string(&s.get("c").unwrap())
            .unwrap()
            .contains("PRIVATE_SECRET"));
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_outbox_insert_rolls_back_the_entire_command_claim() {
        let (root, s) = store();
        s.connection().unwrap().execute_batch("CREATE TRIGGER refuse_event BEFORE INSERT ON host_events BEGIN SELECT RAISE(ABORT,'disk fixture'); END;").unwrap();
        assert!(s.claim("c", "s", "run", &json!({})).is_err());
        assert!(s.get("c").unwrap().is_none());
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn agent_batch_is_atomic_with_final_receipt_and_preserves_order() {
        let (root, s) = store();
        s.claim("r", "s", "agent.run", &json!({})).unwrap();
        s.transition("r", "running", &Value::Null).unwrap();
        let event = |kind: &str, data: Value| crate::types::AgentEvent {
            run_id: "r".into(),
            session_id: "s".into(),
            kind: kind.into(),
            data,
        };
        let events = vec![
            event("text", json!({"text":"a"})),
            event("text", json!({"text":"b"})),
            event("done", json!({"status":"completed"})),
            event("log", json!({"text":"late stderr"})),
        ];
        let stored = s.record_agent_events(&events).unwrap();
        assert_eq!(stored.len(), 3);
        assert!(stored.windows(2).all(|w| w[1].sequence > w[0].sequence));
        assert_eq!(s.get("r").unwrap().unwrap().status, "succeeded");
        assert_eq!(
            s.replay(0, None, 100).unwrap().events.last().unwrap().kind,
            "agent.done"
        );
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn invalid_member_rolls_back_all_events_and_final_state() {
        let (root, s) = store();
        s.claim("r", "s", "agent.run", &json!({})).unwrap();
        s.transition("r", "running", &Value::Null).unwrap();
        let events = vec![
            crate::types::AgentEvent {
                run_id: "r".into(),
                session_id: "s".into(),
                kind: "done".into(),
                data: json!({"status":"completed"}),
            },
            crate::types::AgentEvent {
                run_id: "missing".into(),
                session_id: "s".into(),
                kind: "text".into(),
                data: Value::Null,
            },
        ];
        assert!(s.record_agent_events(&events).is_err());
        assert_eq!(s.get("r").unwrap().unwrap().status, "running");
        assert_eq!(s.replay(0, None, 100).unwrap().events.len(), 2);
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    fn completed(s: &HostStore, id: &str) {
        s.claim(id, "s", "agent.run", &json!({})).unwrap();
        s.transition(id, "running", &Value::Null).unwrap();
        s.transition(id, "succeeded", &Value::Null).unwrap();
    }
    fn snapshot(cursor: u64) -> Value {
        json!({"version":1,"sessions":[],"hostEventCursor":cursor})
    }
    #[test]
    fn checkpoint_and_compaction_survive_reopen_with_exact_replay_suffix() {
        let (root, s) = store();
        completed(&s, "a");
        completed(&s, "b");
        let saved = snapshot(6);
        assert_eq!(s.compact(&saved, 2).unwrap(), 4);
        let reopened = HostStore::open(&root).unwrap();
        assert_eq!(reopened.checkpoint().unwrap().unwrap().snapshot, saved);
        assert!(reopened.replay(3, None, 20).unwrap().snapshot_required);
        assert_eq!(
            reopened
                .replay(4, None, 20)
                .unwrap()
                .events
                .iter()
                .map(|e| e.sequence)
                .collect::<Vec<_>>(),
            vec![5, 6]
        );
        completed(&reopened, "c");
        assert_eq!(
            reopened
                .replay(6, None, 20)
                .unwrap()
                .events
                .iter()
                .map(|e| e.sequence)
                .collect::<Vec<_>>(),
            vec![7, 8, 9]
        );
        assert!(matches!(
            reopened.claim("a", "s", "agent.run", &json!({})).unwrap(),
            Claim::Existing(_)
        ));
        assert!(reopened.validate_projection(&snapshot(5)).is_err());
        assert!(reopened.validate_projection(&snapshot(6)).is_ok());
        drop((reopened, s));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn checkpoint_reads_legacy_json_and_replaces_it_with_lossless_compressed_data() {
        let (root, store) = store();
        completed(&store, "a");
        let mut previous = snapshot(2);
        previous["sessions"] = json!([{"messages":[{"text":"可恢复的历史😀".repeat(10_000)}]}]);
        let db = store.connection().unwrap();
        db.execute("INSERT INTO host_checkpoint VALUES(1,2,?1,0)", [previous.to_string()]).unwrap();
        assert_eq!(store.checkpoint().unwrap().unwrap().snapshot, previous);
        let mut current = previous;
        current["hostEventCursor"] = json!(3);
        assert_eq!(store.compact(&current, 0).unwrap(), 3);
        assert_eq!(store.checkpoint().unwrap().unwrap().snapshot, current);
        let bytes: Vec<u8> = db.query_row("SELECT snapshot FROM host_checkpoint", [], |r| r.get(0)).unwrap();
        assert!(bytes.len() < current.to_string().len() / 10);
        db.execute("UPDATE host_checkpoint SET snapshot=?1", [&bytes[..bytes.len()-5]]).unwrap();
        assert!(store.checkpoint().is_err());
        drop(db);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn compaction_rejects_missing_malformed_future_and_regressive_projections() {
        let (root, s) = store();
        completed(&s, "a");
        for invalid in [
            json!({"version":1,"sessions":[]}),
            json!({"hostEventCursor":-1}),
            snapshot(4),
            json!({"version":2,"sessions":[],"hostEventCursor":3}),
            json!({"version":1,"sessions":[],"hostEventCursor":"3"}),
            json!({"version":1,"sessions":[],"hostEventCursor":9_007_199_254_740_992u64}),
        ] {
            assert!(s.compact(&invalid, 0).is_err());
        }
        assert_eq!(s.head().unwrap(), 3);
        assert_eq!(s.retained_after().unwrap(), 0);
        assert!(s.checkpoint().unwrap().is_none());
        s.compact(&snapshot(3), 2).unwrap();
        assert!(s.compact(&snapshot(2), 0).is_err());
        assert!(s
            .validate_projection(&json!({"version":1,"sessions":[]}))
            .is_err());
        assert_eq!(s.retained_after().unwrap(), 1);
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_checkpoint_or_deletion_rolls_back_snapshot_and_retention_together() {
        for trigger in [
            "BEFORE INSERT ON host_checkpoint",
            "BEFORE DELETE ON host_events",
        ] {
            let (root, s) = store();
            completed(&s, "a");
            s.connection().unwrap().execute_batch(&format!("CREATE TRIGGER fail_compact {trigger} BEGIN SELECT RAISE(ABORT,'fixture failure'); END;")).unwrap();
            assert!(s.compact(&snapshot(3), 0).is_err());
            assert_eq!(s.retained_after().unwrap(), 0);
            assert!(s.checkpoint().unwrap().is_none());
            assert_eq!(s.replay(0, None, 20).unwrap().events.len(), 3);
            drop(s);
            std::fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn compaction_never_deletes_unacknowledged_or_concurrent_events() {
        let (root, s) = store();
        completed(&s, "a");
        completed(&s, "b");
        let writer = s.clone();
        let job = std::thread::spawn(move || completed(&writer, "concurrent"));
        assert_eq!(s.compact(&snapshot(3), 0).unwrap(), 3);
        job.join().unwrap();
        let suffix = s.replay(3, None, 100).unwrap();
        assert_eq!(
            suffix.events.iter().map(|e| e.sequence).collect::<Vec<_>>(),
            vec![4, 5, 6, 7, 8, 9]
        );
        assert_eq!(s.checkpoint().unwrap().unwrap().cursor, 3);
        drop(s);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bundled_sqlite_concurrent_wal_open_close_keeps_host_progressing() {
        // SQLite 3.51.1 can deadlock in unixClose/unixIsSharingShmNode when
        // independent connections close concurrently. A busy_timeout cannot
        // interrupt that internal mutex. Keep the stress worker in a bounded
        // child so this regression reports failure instead of hanging CI.
        assert!(
            rusqlite::version_number() >= 3_051_003,
            "bundled SQLite must include the POSIX lock and WAL-reset fixes"
        );
        let root = std::env::temp_dir().join(format!("lumo-wal-stress-{}", uuid::Uuid::new_v4()));
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "host_store::tests::sqlite_wal_concurrency_child",
                "--ignored",
                "--nocapture",
            ])
            .env("LUMO_SQLITE_CONCURRENCY_ROOT", &root)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(25);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        let output = child.wait_with_output().unwrap();
        let _ = std::fs::remove_dir_all(root);
        assert!(
            status.is_some_and(|s| s.success()),
            "concurrent WAL host worker stalled or failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    #[ignore = "isolated bounded child invoked by concurrent WAL regression"]
    fn sqlite_wal_concurrency_child() {
        let root =
            std::env::var_os("LUMO_SQLITE_CONCURRENCY_ROOT").expect("private stress fixture");
        let s = HostStore::open(&std::path::PathBuf::from(root)).unwrap();
        let start = std::sync::Arc::new(std::sync::Barrier::new(8));
        let workers = (0..8)
            .map(|worker| {
                let s = s.clone();
                let start = start.clone();
                std::thread::spawn(move || {
                    start.wait();
                    for turn in 0..40 {
                        completed(&s, &format!("worker-{worker}-{turn}"));
                        // Replay and receipt queries exercise read/close while
                        // other workers create, update and finalize real commands.
                        assert!(!s.replay(0, None, 20).unwrap().events.is_empty());
                        assert_eq!(
                            s.get(&format!("worker-{worker}-{turn}"))
                                .unwrap()
                                .unwrap()
                                .status,
                            "succeeded"
                        );
                    }
                })
            })
            .collect::<Vec<_>>();
        for worker in workers {
            worker.join().unwrap();
        }
        assert_eq!(s.head().unwrap(), 8 * 40 * 3);
    }
}
