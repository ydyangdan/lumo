//! Cross-instance native context admission. Worktree leases protect the epoch
//! while tasks execute; UI native IDs alone are never authority after restore.
use super::*;
use crate::{engine::context::NativeContext, host_store::fingerprint, types::RunRequest};
use serde_json::json;
use std::sync::Arc;

pub(crate) use crate::engine::context::WorkspaceStamp as Stamp;
struct Fence {
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    scope: Scope,
    stamp: Stamp,
    namespace: String,
    resume: Option<String>,
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod release;
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(in crate::checkpoints) use release::{finish, PublishedContext};
pub(super) fn schema(db: &rusqlite::Connection) -> Result<(), String> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS native_epoch(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL CHECK(epoch>=0));
        CREATE TABLE IF NOT EXISTS native_contexts(namespace TEXT NOT NULL,thread TEXT NOT NULL,epoch INTEGER NOT NULL CHECK(epoch>=0),PRIMARY KEY(namespace,thread));
        CREATE TABLE IF NOT EXISTS native_restores(owner TEXT NOT NULL,id TEXT NOT NULL,binding TEXT NOT NULL,epoch INTEGER NOT NULL CHECK(epoch>0),PRIMARY KEY(owner,id));
        CREATE TABLE IF NOT EXISTS native_releases(owner TEXT NOT NULL,id TEXT NOT NULL,binding TEXT NOT NULL,epoch INTEGER NOT NULL CHECK(epoch>0),proof TEXT NOT NULL,PRIMARY KEY(owner,id));").map_err(failure)?;
    // A damaged epoch row must never silently turn a used ledger back into
    // legacy mode. Initialize only an entirely unused native-context ledger.
    db.execute("INSERT OR IGNORE INTO native_epoch(id,epoch) SELECT 1,0 WHERE NOT EXISTS(SELECT 1 FROM native_contexts) AND NOT EXISTS(SELECT 1 FROM native_restores) AND NOT EXISTS(SELECT 1 FROM native_releases)",[]).map_err(failure)?;
    epoch(db).map(|_| ())
}
fn epoch(db: &rusqlite::Connection) -> Result<i64, String> {
    db.query_row("SELECT epoch FROM native_epoch WHERE id=1", [], |r| {
        r.get(0)
    })
    .map_err(failure)
}
fn namespace(store: &HostStore, request: &RunRequest, session: &str) -> String {
    fingerprint(&json!({"owner":store.identity(),"agent":request.agent.id,
        "protocol":request.agent.protocol,"instance":request.agent.instance_id,"session":session}))
}
fn saved_epoch(db: &rusqlite::Connection, ns: &str, thread: &str) -> Result<Option<i64>, String> {
    db.query_row(
        "SELECT epoch FROM native_contexts WHERE namespace=?1 AND thread=?2",
        params![ns, thread],
        |r| r.get(0),
    )
    .optional()
    .map_err(failure)
}
const STALE: &str = "工作区已恢复，原生会话的文件上下文已失效。请使用恢复后的新会话，或开启新的原生上下文；不能继续使用恢复前的会话 ID。";
fn check_resume(
    db: &rusqlite::Connection,
    ns: &str,
    current: i64,
    resume: Option<&str>,
) -> Result<(), String> {
    if let Some(thread) = resume {
        valid_id(thread)?;
        match saved_epoch(db, ns, thread)? {
            Some(saved) if saved == current => (),
            None if current == 0 => (), // Compatibility only before the first restore.
            _ => return Err(STALE.into()),
        }
    }
    Ok(())
}
impl NativeContext for Fence {
    fn requires_file_refresh(&self) -> bool {
        self.stamp.epoch > 0 && self.resume.is_none()
    }
    fn stamp(&self) -> Stamp {
        self.stamp.clone()
    }
    fn bind(&self, thread: &str) -> Result<(), String> {
        valid_id(thread)?;
        if self
            .resume
            .as_deref()
            .is_some_and(|expected| expected != thread)
        {
            return Err("Agent 返回的原生会话与请求的恢复 ID 不一致，已停止任务。".into());
        }
        #[cfg(any(target_os = "macos", target_os = "linux", windows))]
        {
            let lock = platform::Lock::open(self.scope.clone())?;
            lock.shared()?;
            let mut db = lock.db()?;
            let tx = db
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(failure)?;
            platform::clear(&tx)?;
            if epoch(&tx)? != self.stamp.epoch {
                return Err(STALE.into());
            }
            check_resume(
                &tx,
                &self.namespace,
                self.stamp.epoch,
                self.resume.as_deref(),
            )?;
            if saved_epoch(&tx, &self.namespace, thread)?
                .is_some_and(|saved| saved != self.stamp.epoch)
            {
                return Err(STALE.into());
            }
            tx.execute(
                "INSERT OR IGNORE INTO native_contexts(namespace,thread,epoch) VALUES(?1,?2,?3)",
                params![self.namespace, thread, self.stamp.epoch],
            )
            .map_err(failure)?;
            tx.commit().map_err(failure)?;
        }
        Ok(())
    }
}

pub(crate) fn admit(
    lease: Option<&Lease>,
    store: &HostStore,
    request: &RunRequest,
) -> Result<Option<Arc<dyn NativeContext>>, String> {
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    {
        let Some(lease) = lease else {
            return Ok(None);
        };
        let db = lease.active.lock.db()?;
        let owner = fingerprint(&json!({"store":store.identity()}));
        let owns: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM activities WHERE id=?1 AND owner=?2 AND run_id=?3 AND session_id=?4 AND kind='agent' AND end_sequence IS NULL)",params![lease.active.id,owner,request.run_id,request.session_id],|r|r.get(0)).map_err(failure)?;
        if !owns {
            return Err("原生上下文校验不属于当前活动任务。".into());
        }
        platform::clear(&db)?;
        let epoch = epoch(&db)?;
        let namespace = namespace(store, request, &request.session_id);
        check_resume(&db, &namespace, epoch, request.resume_id.as_deref())?;
        let scope = lease.active.lock.scope.clone();
        let stamp = Stamp {
            scope: fingerprint(&json!(scope.runtime)),
            epoch,
        };
        Ok(Some(Arc::new(Fence {
            scope,
            stamp,
            namespace,
            resume: request.resume_id.clone(),
        })))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (lease, store, request);
        Ok(None)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
impl Exclusive {
    pub(in crate::checkpoints) fn affected_sessions(
        &self,
        store: &HostStore,
        snapshot: &serde_json::Value,
    ) -> Result<Vec<String>, String> {
        let db = store.connection()?;
        let mut query = db.prepare("SELECT DISTINCT session_id FROM task_checkpoint_activities WHERE root=?1 AND git_dir=?2").map_err(failure)?;
        let previous = query
            .query_map(
                params![
                    self._lock.scope.root.to_str(),
                    self._lock.scope.git.to_str()
                ],
                |r| r.get::<_, String>(0),
            )
            .map_err(failure)?
            .collect::<Result<std::collections::HashSet<_>, _>>()
            .map_err(failure)?;
        let sessions = snapshot["sessions"]
            .as_array()
            .ok_or("恢复发布缺少会话列表")?;
        let workspaces = snapshot["workspaces"]
            .as_array()
            .ok_or("恢复发布缺少项目列表")?;
        let mut ids = vec![];
        for session in sessions {
            let id = session["id"].as_str().ok_or("会话标识无效")?;
            let cwd = session["directory"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    workspaces
                        .iter()
                        .find(|w| w["id"] == session["workspaceId"])
                        .and_then(|w| w["path"].as_str())
                });
            let same = if let Some(cwd) = cwd {
                let path = fs::canonicalize(cwd).ok();
                if path
                    .as_ref()
                    .is_some_and(|p| p.starts_with(&self._lock.scope.root))
                {
                    discover(cwd)?.is_some_and(|scope| scope.runtime == self._lock.scope.runtime)
                } else {
                    false
                }
            } else {
                false
            };
            if same || previous.contains(id) {
                ids.push(id.to_string());
            }
        }
        Ok(ids)
    }
    /// Called only while the file-publication guard owns this exclusive lock.
    /// Both DB commits remain separated by the durable restoration barrier.
    pub(in crate::checkpoints) fn advance_native(
        &self,
        store: &HostStore,
        id: &str,
        request: &RunRequest,
        session: &str,
        thread: &str,
    ) -> Result<Stamp, String> {
        valid_id(id)?;
        valid_id(session)?;
        valid_id(thread)?;
        let owner = fingerprint(&json!({"store":store.identity()}));
        let ns = namespace(store, request, session);
        let binding = fingerprint(&json!({"namespace":ns,"thread":thread}));
        let mut db = self._lock.db()?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(failure)?;
        let active: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM restores WHERE owner=?1 AND id=?2 AND active=1 AND state='files-applied')", params![owner,id], |r|r.get(0)).map_err(failure)?;
        if !active {
            return Err("工作区原生上下文变更缺少当前恢复操作的文件完成保护。".into());
        }
        let previous: Option<(String, i64)> = tx
            .query_row(
                "SELECT binding,epoch FROM native_restores WHERE owner=?1 AND id=?2",
                params![owner, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(failure)?;
        let current = epoch(&tx)?;
        let next = if let Some((saved, saved_epoch)) = previous {
            if saved != binding
                || saved_epoch != current
                || saved_epoch == 0
                || super::native::saved_epoch(&tx, &ns, thread)? != Some(current)
            {
                return Err("恢复命令的原生上下文授权已改变，已保留工作区保护。".into());
            }
            current
        } else {
            let next = current.checked_add(1).ok_or("原生上下文版本已达上限")?;
            if saved_epoch(&tx, &ns, thread)?.is_some() {
                return Err("恢复分支已被另一个上下文使用，不能重复授权。".into());
            }
            tx.execute("UPDATE native_epoch SET epoch=?1 WHERE id=1", [next])
                .map_err(failure)?;
            tx.execute(
                "INSERT INTO native_contexts(namespace,thread,epoch) VALUES(?1,?2,?3)",
                params![ns, thread, next],
            )
            .map_err(failure)?;
            tx.execute(
                "INSERT INTO native_restores(owner,id,binding,epoch) VALUES(?1,?2,?3,?4)",
                params![owner, id, binding, next],
            )
            .map_err(failure)?;
            next
        };
        tx.commit().map_err(failure)?;
        let stamp = Stamp {
            scope: fingerprint(&json!(self._lock.scope.runtime)),
            epoch: next,
        };
        crate::provider_connections::invalidate_worktree(&stamp);
        Ok(stamp)
    }
}

#[cfg(test)]
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod tests;

// Windows public admission remains disabled. The CLI pool fixture needs a
// real activity lease to exercise the same ledger and fence as backend tests.
#[cfg(all(test, windows))]
pub(crate) fn register_for_protocol_test(
    store: &HostStore,
    request: &RunRequest,
) -> Result<Option<Lease>, String> {
    registered_run(store, &request.cwd, &request.run_id, &request.session_id)
}

/// Protocol/pool tests change only the ledger, not workspace files. Actual
/// filesystem publication is independently covered by restoration tests.
#[cfg(test)]
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn advance_for_protocol_test(
    store: &HostStore,
    request: &RunRequest,
    id: &str,
    session: &str,
    thread: &str,
) -> Result<Stamp, String> {
    let scope = discover(&request.cwd)?.ok_or("test requires Git worktree")?;
    let lock = exclusive(&request.cwd, scope.git.to_str().ok_or("invalid Git path")?)?;
    lock.begin_restore(store, id)?;
    lock.restore_state(store, id, "files-applied", false)?;
    let stamp = lock.advance_native(store, id, request, session, thread)?;
    lock.restore_state(store, id, "compensated", true)?;
    Ok(stamp)
}
