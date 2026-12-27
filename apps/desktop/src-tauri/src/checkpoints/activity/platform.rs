//! Durable activity intervals shared by platform-specific ownership and storage.
use super::*;
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod unix;
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) use unix::Lock;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(super) use windows::{missing_worktree, writer_scope, Lock};

fn initialize(db: &rusqlite::Connection) -> Result<(), String> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS timeline(sequence INTEGER PRIMARY KEY AUTOINCREMENT,activity_id TEXT NOT NULL,phase TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS activities(id TEXT PRIMARY KEY,owner TEXT NOT NULL,run_id TEXT,session_id TEXT NOT NULL,kind TEXT NOT NULL,start_sequence INTEGER NOT NULL,end_sequence INTEGER,state TEXT NOT NULL,overlapped INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS activities_open ON activities(end_sequence);").map_err(failure)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS restores(owner TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,active INTEGER NOT NULL,PRIMARY KEY(owner,id)); CREATE UNIQUE INDEX IF NOT EXISTS restores_active ON restores(active) WHERE active=1;").map_err(failure)?;
    native::schema(db)?;
    Ok(())
}

pub(super) struct Active {
    pub lock: Lock,
    pub id: String,
    finished: bool,
}
impl Active {
    pub fn start(
        scope: Scope,
        owner: &str,
        run: Option<&str>,
        session: &str,
        kind: &str,
    ) -> Result<Self, String> {
        let lock = Lock::open(scope)?;
        // If no shared leases exist, stale open intervals belong to exited
        // processes. Close them as interrupted, never as successful captures.
        if lock.try_exclusive()? {
            let mut db = lock.db()?;
            let tx = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(failure)?;
            let ids = {
                let mut q = tx
                    .prepare("SELECT id FROM activities WHERE end_sequence IS NULL")
                    .map_err(failure)?;
                let ids = q
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(failure)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(failure)?;
                ids
            };
            for id in ids {
                tx.execute(
                    "INSERT INTO timeline(activity_id,phase) VALUES(?1,'interrupted')",
                    [&id],
                )
                .map_err(failure)?;
                let end = tx.last_insert_rowid();
                tx.execute(
                    "UPDATE activities SET end_sequence=?2,state='interrupted' WHERE id=?1",
                    params![id, end],
                )
                .map_err(failure)?;
            }
            tx.commit().map_err(failure)?;
        }
        lock.shared()?;
        let id = uuid::Uuid::new_v4().to_string();
        let mut db = lock.db()?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(failure)?;
        clear(&tx)?;
        let overlap: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM activities WHERE end_sequence IS NULL)",
                [],
                |r| r.get(0),
            )
            .map_err(failure)?;
        tx.execute(
            "UPDATE activities SET overlapped=1 WHERE end_sequence IS NULL",
            [],
        )
        .map_err(failure)?;
        tx.execute(
            "INSERT INTO timeline(activity_id,phase) VALUES(?1,'start')",
            [&id],
        )
        .map_err(failure)?;
        let seq = tx.last_insert_rowid();
        tx.execute("INSERT INTO activities(id,owner,run_id,session_id,kind,start_sequence,state,overlapped) VALUES(?1,?2,?3,?4,?5,?6,'active',?7)",params![id,owner,run,session,kind,seq,overlap]).map_err(failure)?;
        tx.commit().map_err(failure)?;
        Ok(Self {
            lock,
            id,
            finished: false,
        })
    }
    pub fn finish(&mut self, state: &str) -> Result<(), String> {
        if self.finished {
            return Ok(());
        }
        let mut db = self.lock.db()?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(failure)?;
        tx.execute(
            "INSERT INTO timeline(activity_id,phase) VALUES(?1,?2)",
            params![self.id, state],
        )
        .map_err(failure)?;
        let end = tx.last_insert_rowid();
        let updated=tx.execute("UPDATE activities SET end_sequence=?2,state=?3 WHERE id=?1 AND end_sequence IS NULL",params![self.id,end,state]).map_err(failure)?;
        if updated != 1 {
            return Err("活动记录在执行期间失去所有权".into());
        }
        tx.commit().map_err(failure)?;
        self.finished = true;
        Ok(())
    }
}
pub(super) fn clear(db: &rusqlite::Connection) -> Result<(), String> {
    let busy: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM restores WHERE active=1)",
            [],
            |r| r.get(0),
        )
        .map_err(failure)?;
    if busy {
        Err("工作区有未完成的文件恢复，请先完成恢复或处理救援，不能启动任务或终端。".into())
    } else {
        Ok(())
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.finish("aborted");
        }
    }
}
