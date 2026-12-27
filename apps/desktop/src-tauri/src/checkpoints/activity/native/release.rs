//! Durable finalization across the global worktree and private host databases.
//! The caller has already verified its committed host publication. This ledger
//! knows only an opaque publication digest, native binding, and workspace epoch.
use super::*;

pub(in crate::checkpoints) struct PublishedContext<'a> {
    pub id: &'a str,
    pub request: &'a RunRequest,
    pub session: &'a str,
    pub thread: &'a str,
    pub stamp: &'a Stamp,
    pub digest: &'a str,
}
struct Proof<'a> {
    published: &'a PublishedContext<'a>,
    owner: String,
    namespace: String,
    binding: String,
}
impl Proof<'_> {
    fn released(&self, db: &rusqlite::Connection) -> Result<bool, String> {
        let p = self.published;
        let previous: Option<(String, i64, String)> = db
            .query_row(
                "SELECT binding,epoch,proof FROM native_releases WHERE owner=?1 AND id=?2",
                params![self.owner, p.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(failure)?;
        let Some((binding, epoch, digest)) = previous else {
            return Ok(false);
        };
        let inactive: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM restores WHERE owner=?1 AND id=?2 AND state='published' AND active=0)",
            params![self.owner,p.id], |r|r.get(0),
        ).map_err(failure)?;
        if binding != self.binding || epoch != p.stamp.epoch || digest != p.digest || !inactive {
            return Err("工作区解除回执与本次发布不一致，已停止处理。".into());
        }
        Ok(true)
    }
    fn commit(&self, tx: rusqlite::Transaction<'_>) -> Result<(), String> {
        let p = self.published;
        if self.released(&tx)? {
            return Ok(());
        }
        let authorized: Option<(String, i64)> = tx
            .query_row(
                "SELECT binding,epoch FROM native_restores WHERE owner=?1 AND id=?2",
                params![self.owner, p.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(failure)?;
        if authorized != Some((self.binding.clone(), p.stamp.epoch))
            || epoch(&tx)? != p.stamp.epoch
            || saved_epoch(&tx, &self.namespace, p.thread)? != Some(p.stamp.epoch)
        {
            return Err("恢复发布缺少匹配的原生上下文授权，已保留工作区保护。".into());
        }
        let changed = tx.execute(
            "UPDATE restores SET state='published',active=0 WHERE owner=?1 AND id=?2 AND state='files-applied' AND active=1",
            params![self.owner,p.id],
        ).map_err(failure)?;
        if changed != 1 {
            return Err("恢复保护归属或文件完成状态已改变，未解除工作区保护。".into());
        }
        #[cfg(test)]
        crash_point("barrier-updated");
        tx.execute(
            "INSERT INTO native_releases(owner,id,binding,epoch,proof) VALUES(?1,?2,?3,?4,?5)",
            params![self.owner, p.id, self.binding, p.stamp.epoch, p.digest],
        )
        .map_err(failure)?;
        #[cfg(test)]
        crash_point("release-recorded");
        // Barrier removal and its immutable receipt become durable together.
        tx.commit().map_err(failure)
    }
}

#[cfg(test)]
fn crash_point(phase: &str) {
    if std::env::var("LUMO_FINISH_POINT").as_deref() == Ok(phase) {
        std::process::exit(83);
    }
}

pub(in crate::checkpoints) fn finish(
    store: &HostStore,
    root: &str,
    git_dir: &str,
    published: &PublishedContext<'_>,
) -> Result<(), String> {
    for id in [published.id, published.session, published.thread] {
        valid_id(id)?;
    }
    let scope = registration_scope(root)?.ok_or("原 Git 工作区已不可用")?;
    if scope.git != fs::canonicalize(git_dir).map_err(failure)?
        || published.stamp.scope != fingerprint(&json!(scope.runtime))
        || published.stamp.epoch <= 0
        || published.digest.len() != 64
        || !published.digest.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("解除保护的工作区或发布证明无效，已停止处理。".into());
    }
    let ns = namespace(store, published.request, published.session);
    let proof = Proof {
        published,
        owner: fingerprint(&json!({"store":store.identity()})),
        binding: fingerprint(&json!({"namespace":ns,"thread":published.thread})),
        namespace: ns,
    };
    let shared = platform::Lock::open(scope.clone())?;
    shared.shared()?;
    let released = {
        let db = shared.db()?;
        proof.released(&db)?
    };
    if released {
        return Ok(());
    }
    drop(shared);
    let lock = platform::Lock::open(scope)?;
    if !lock.wait_exclusive()? {
        // Another finalizer may have just released the barrier and admitted a
        // task. A duplicate acknowledgement must not demand task cancellation.
        lock.shared()?;
        let db = lock.db()?;
        return if proof.released(&db)? {
            Ok(())
        } else {
            Err("工作区仍有执行或恢复正在使用，已保留恢复保护。".into())
        };
    }
    let mut db = lock.db()?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(failure)?;
    proof.commit(tx)
}

#[cfg(test)]
#[path = "release_tests.rs"]
mod tests;
