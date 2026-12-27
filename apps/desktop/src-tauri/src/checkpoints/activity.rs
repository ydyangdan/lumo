//! Cross-instance evidence for checkpoint ownership. Shared leases cover CLI
//! preparation through after-capture, and actual PTY lifetime. An exclusive
//! restore lock proves present quiescence; the durable ledger proves whether
//! the original capture interval overlapped another registered activity.
use super::*;
use std::{
    fs,
    path::{Path, PathBuf},
};
pub(crate) mod native;

#[derive(Clone, Debug)]
struct Scope {
    root: PathBuf,
    git: PathBuf,
    runtime: PathBuf,
}
fn discover(cwd: &str) -> Result<Option<Scope>, String> {
    let cwd = fs::canonicalize(cwd).map_err(|_| "活动工作目录不存在")?;
    if !cwd.ancestors().any(|p| p.join(".git").exists()) {
        return Ok(None);
    }
    let g = git::Git {
        cwd: cwd.clone(),
        deadline: Instant::now() + TIME_LIMIT,
    };
    // A .git entry in an ancestor can be stale, a bare repository, or not a
    // repository at all. Checkpoint availability must not become an admission
    // requirement for ordinary conversations. Valid worktrees still acquire
    // their restore/activity lease below; lease errors remain blocking.
    let root = match g.text(&["rev-parse", "--show-toplevel"]) {
        Ok(root) => fs::canonicalize(root).map_err(failure)?,
        Err(_) => return Ok(None),
    };
    let git = fs::canonicalize(g.text(&["rev-parse", "--absolute-git-dir"])?).map_err(failure)?;
    if !cwd.starts_with(&root) {
        return Err("活动目录不属于所检测的 Git 工作区".into());
    }
    identify(root, git).map(Some)
}

fn identify(root: PathBuf, git: PathBuf) -> Result<Scope, String> {
    #[cfg(unix)]
    let inode_identity = {
        use std::os::unix::fs::MetadataExt;
        let a = fs::metadata(&root).map_err(failure)?;
        let b = fs::metadata(&git).map_err(failure)?;
        serde_json::json!([a.dev(), a.ino(), b.dev(), b.ino()])
    };
    #[cfg(windows)]
    let inode_identity = serde_json::json!([
        super::windows::Anchor::open(&root)?.identity()?,
        super::windows::Anchor::open(&git)?.identity()?,
    ]);
    #[cfg(not(any(unix, windows)))]
    let inode_identity = serde_json::Value::Null;
    let key = crate::host_store::fingerprint(
        &serde_json::json!({"root":root,"git":git,"inodes":inode_identity}),
    );
    #[cfg(test)]
    let base = std::env::temp_dir().join(if cfg!(windows) {
        "lumo-worktree-runtime-private-v1-tests"
    } else {
        "lumo-worktree-runtime-tests"
    });
    #[cfg(not(test))]
    let base = {
        crate::user_home::directory()?
            .join(".lumo")
            .join(if cfg!(windows) {
                "worktree-runtime-private-v1"
            } else {
                "worktree-runtime"
            })
    };
    let runtime = base.join(key);
    Ok(Scope { root, git, runtime })
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
struct Registration {
    scope: Scope,
    verified_by_git: bool,
}

#[cfg(windows)]
use platform::writer_scope;

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn writer_scope(cwd: &str) -> Result<Option<Registration>, String> {
    Ok(discover(cwd)?.map(|scope| Registration {
        scope,
        verified_by_git: true,
    }))
}

// A conservative writer lease can never authorize a restore or release.
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
fn registration_scope(cwd: &str) -> Result<Option<Scope>, String> {
    match writer_scope(cwd)? {
        Some(Registration {
            scope,
            verified_by_git: true,
        }) => Ok(Some(scope)),
        Some(_) => Err("无法确认 Git 工作区身份，请检查 Git 后重试。".into()),
        None => Ok(None),
    }
}

pub(super) fn same_worktree(cwd: &str, root: &Path) -> Result<bool, String> {
    #[cfg(windows)]
    {
        // A failed Git probe can still admit a writer under a conservative
        // lease. Match that scope for pending work as well. Do not let an
        // unrelated project's broken Git metadata block this restore.
        let path = match fs::canonicalize(cwd) {
            Ok(path) => path,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return platform::missing_worktree(Path::new(cwd), root);
            }
            Err(e) => return Err(failure(e)),
        };
        if !path.starts_with(root) {
            return Ok(false);
        }
        Ok(writer_scope(cwd)?.is_some_and(|entry| entry.scope.root == root))
    }
    #[cfg(not(windows))]
    {
        Ok(discover(cwd)?.is_some_and(|scope| scope.root == root))
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod platform;

pub(crate) struct Lease {
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    active: platform::Active,
}
impl Lease {
    pub(crate) fn complete(mut self) -> Result<(), String> {
        #[cfg(any(target_os = "macos", target_os = "linux", windows))]
        self.active.finish("completed")?;
        Ok(())
    }
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(crate) struct Exclusive {
    _lock: platform::Lock,
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
impl Exclusive {
    pub(super) fn begin_restore(&self, store: &HostStore, id: &str) -> Result<(), String> {
        valid_id(id)?;
        let owner = crate::host_store::fingerprint(&serde_json::json!({"store":store.identity()}));
        let mut db = self._lock.db()?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(failure)?;
        let active: Option<(String, String)> = tx
            .query_row("SELECT owner,id FROM restores WHERE active=1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()
            .map_err(failure)?;
        if let Some((saved_owner, saved_id)) = active {
            return if saved_owner == owner && saved_id == id {
                Ok(())
            } else {
                Err("此工作区已有另一个未完成恢复，已停止文件写入。".into())
            };
        }
        let previous: Option<String> = tx
            .query_row(
                "SELECT state FROM restores WHERE owner=?1 AND id=?2",
                params![owner, id],
                |r| r.get(0),
            )
            .optional()
            .map_err(failure)?;
        if let Some(previous) = previous {
            if previous != "compensated" {
                return Err("此恢复保护已完成其他终态，不能重新认领。".into());
            }
            // The global release can commit before the local compensation hint.
            // Explicit retry may reclaim that exact compensated record while
            // holding the exclusive OS lock, then verify all reversed moves.
            tx.execute("UPDATE restores SET state='restoring',active=1 WHERE owner=?1 AND id=?2 AND state='compensated' AND active=0", params![owner,id]).map_err(failure)?;
            tx.commit().map_err(failure)?;
            return Ok(());
        }
        tx.execute(
            "INSERT INTO restores(owner,id,state,active) VALUES(?1,?2,'restoring',1)",
            params![owner, id],
        )
        .map_err(failure)?;
        tx.commit().map_err(failure)
    }
    pub(super) fn restore_state(
        &self,
        store: &HostStore,
        id: &str,
        state: &str,
        release: bool,
    ) -> Result<(), String> {
        if !["files-applied", "compensated"].contains(&state) || release != (state == "compensated")
        {
            return Err("工作区恢复阶段无效".into());
        }
        let owner = crate::host_store::fingerprint(&serde_json::json!({"store":store.identity()}));
        let changed = self
            ._lock
            .db()?
            .execute(
                "UPDATE restores SET state=?3,active=?4 WHERE owner=?1 AND id=?2",
                params![owner, id, state, !release],
            )
            .map_err(failure)?;
        if changed != 1 {
            return Err("恢复保护记录不属于当前宿主或恢复操作，未解除工作区保护。".into());
        }
        Ok(())
    }
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(super) fn exclusive(root: &str, git_dir: &str) -> Result<Exclusive, String> {
    let scope = registration_scope(root)?.ok_or("原 Git 工作区已不可用")?;
    if scope.git != fs::canonicalize(git_dir).map_err(failure)? {
        return Err("工作区恢复锁对应的 Git 目录已改变".into());
    }
    let lock = platform::Lock::open(scope)?;
    if !lock.wait_exclusive()? {
        return Err("此工作区正在由另一个恢复操作或执行进程使用".into());
    }
    Ok(Exclusive { _lock: lock })
}
/// Hold registered Agent and PTY writers out while removing a task worktree.
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(crate) fn cleanup(root: &str) -> Result<Option<Exclusive>, String> {
    match try_cleanup(root)? {
        Cleanup::Available(lock) => Ok(lock),
        Cleanup::Busy => Err("工作区仍有活动执行或终端，现场已保留".into()),
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(crate) enum Cleanup {
    Available(Option<Exclusive>),
    Busy,
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(crate) fn try_cleanup(root: &str) -> Result<Cleanup, String> {
    let Some(scope) = discover(root)? else {
        #[cfg(windows)]
        if writer_scope(root)?.is_some() {
            return Err("无法确认 Git 工作区身份，已保留现场。".into());
        }
        return Ok(Cleanup::Available(None));
    };
    let lock = platform::Lock::open(scope)?;
    if !lock.try_exclusive()? {
        return Ok(Cleanup::Busy);
    }
    {
        let db = lock.db()?;
        platform::clear(&db)?;
    }
    Ok(Cleanup::Available(Some(Exclusive { _lock: lock })))
}
/// Ref-only collection starts when idle, then permits new shared Agent/PTY
/// leases. A separate type prevents its lock being used for file restoration.
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[cfg_attr(windows, allow(dead_code))]
pub(super) struct Maintenance {
    _lock: platform::Lock,
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[cfg_attr(windows, allow(dead_code))]
pub(super) fn maintenance(root: &str, git_dir: &str) -> Result<Maintenance, String> {
    let scope = discover(root)?.ok_or("原 Git 工作区已不可用")?;
    if scope.git != fs::canonicalize(git_dir).map_err(failure)? {
        return Err("检查点清理对应的 Git 目录已改变".into());
    }
    let lock = platform::Lock::open(scope)?;
    if !lock.try_exclusive()? {
        return Err("工作区正忙，暂缓检查点引用清理".into());
    }
    {
        let db = lock.db()?;
        platform::clear(&db)?;
    }
    lock.shared()?;
    // Conversion may briefly yield ownership on some platforms.
    {
        let db = lock.db()?;
        platform::clear(&db)?;
    }
    Ok(Maintenance { _lock: lock })
}
pub(super) fn schema(db: &rusqlite::Connection) -> Result<(), String> {
    let has_ledger:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('task_checkpoint_activities') WHERE name='ledger')",[],|r|r.get(0)).map_err(failure)?;
    if !has_ledger {
        db.execute_batch(
            "ALTER TABLE task_checkpoint_activities ADD COLUMN ledger TEXT NOT NULL DEFAULT ''",
        )
        .map_err(failure)?;
    }
    Ok(())
}
pub(crate) fn run(
    store: &HostStore,
    cwd: &str,
    run: &str,
    session: &str,
) -> Result<Option<Lease>, String> {
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    {
        registered_run(store, cwd, run, session)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        validate_run(store, run, session)?;
        let _ = cwd;
        Ok(None)
    }
}
fn validate_run(store: &HostStore, run: &str, session: &str) -> Result<(), String> {
    let receipt = store.get(run)?.ok_or("工作区活动缺少任务回执")?;
    if receipt.session_id != session
        || receipt.kind != "agent.run"
        || !matches!(receipt.status.as_str(), "accepted" | "running")
    {
        return Err("工作区活动不属于当前待执行任务".into());
    }
    Ok(())
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(super) fn registered_run(
    store: &HostStore,
    cwd: &str,
    run: &str,
    session: &str,
) -> Result<Option<Lease>, String> {
    validate_run(store, run, session)?;
    let Some(Registration {
        scope,
        verified_by_git,
    }) = writer_scope(cwd)?
    else {
        return Ok(None);
    };
    let owner = crate::host_store::fingerprint(&serde_json::json!({"store":store.identity()}));
    let active = platform::Active::start(scope, &owner, Some(run), session, "agent")?;
    if !verified_by_git {
        // Keep the shared lock, overlap history and epoch fence. Do not bind
        // a checkpoint to a scope that Git itself has not confirmed.
        return Ok(Some(Lease { active }));
    }
    store.connection()?.execute("INSERT INTO task_checkpoint_activities(run_id,session_id,root,git_dir,activity_id,owner,ledger) VALUES(?1,?2,?3,?4,?5,?6,?7)",params![run,session,active.lock.scope.root.to_str().ok_or("项目路径编码无效")?,active.lock.scope.git.to_str().ok_or("Git 路径编码无效")?,active.id,owner,active.lock.scope.runtime.join("activity.sqlite").to_str().ok_or("活动记录路径编码无效")?]).map_err(failure)?;
    Ok(Some(Lease { active }))
}
pub(crate) fn terminal(cwd: &str, session: &str) -> Result<Option<Lease>, String> {
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    {
        registered_terminal(cwd, session)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (cwd, session);
        Ok(None)
    }
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
fn registered_terminal(cwd: &str, session: &str) -> Result<Option<Lease>, String> {
    let Some(Registration { scope, .. }) = writer_scope(cwd)? else {
        return Ok(None);
    };
    let active = platform::Active::start(scope, "terminal", None, session, "terminal")?;
    Ok(Some(Lease { active }))
}
/// Present quiescence plus durable historical interval evidence. This check
/// alone is not a restore lease: the coordinator must keep exclusive ownership
/// throughout the eventual file transaction/publication window.
pub(super) fn source_ready(
    store: &HostStore,
    run: &str,
    session: &str,
    root: &str,
) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    {
        registered_source_ready(store, run, session, root)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (store, run, session, root);
        Err("此系统尚未提供经过验证的工作区恢复锁。".into())
    }
}
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
fn registered_source_ready(
    store: &HostStore,
    run: &str,
    session: &str,
    root: &str,
) -> Result<(), String> {
    let binding:Option<(String,String,String,String,String,String)>=store.connection()?.query_row("SELECT session_id,root,git_dir,activity_id,owner,ledger FROM task_checkpoint_activities WHERE run_id=?1",[run],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional().map_err(failure)?;
    let (saved_session, saved_root, git_dir, id, owner, ledger) = binding
        .ok_or("此旧任务没有跨实例工作区执行记录，无法证明检查点没有混入其他任务的修改。")?;
    if owner != crate::host_store::fingerprint(&serde_json::json!({"store":store.identity()})) {
        return Err("工作区活动来自另一个宿主实例，不能移用执行记录。".into());
    }
    let canonical_root = fs::canonicalize(root).map_err(|_| "原工作区已不可用")?;
    if saved_session != session || Path::new(&saved_root) != canonical_root {
        return Err("工作区活动与任务检查点身份不一致".into());
    }
    let scope = registration_scope(root)?.ok_or("原 Git 工作区已不可用")?;
    if scope.root != canonical_root || scope.git != Path::new(&git_dir) {
        return Err("工作区活动对应的 Git 目录已经变化".into());
    }
    if scope.runtime.join("activity.sqlite") != Path::new(&ledger) {
        return Err("旧活动记录缺少当前工作区的准确身份，无法安全恢复。".into());
    }
    let lock = platform::Lock::open(scope)?;
    if !lock.wait_exclusive()? {
        return Err("此工作区仍有 Agent 或真实终端运行，请先结束后再恢复。".into());
    }
    let db = lock.db()?;
    platform::clear(&db)?;
    let row:Option<(String,Option<String>,String,String,String,bool,Option<i64>)>=db.query_row("SELECT owner,run_id,session_id,kind,state,overlapped,end_sequence FROM activities WHERE id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?))).optional().map_err(failure)?;
    let Some((saved_owner, saved_run, saved_session, kind, state, overlapped, end)) = row else {
        return Err("原工作区执行记录已丢失".into());
    };
    if saved_owner != owner
        || saved_run.as_deref() != Some(run)
        || saved_session != session
        || kind != "agent"
    {
        return Err("原工作区执行记录归属不一致".into());
    }
    if state != "completed" || end.is_none() {
        return Err("原执行的检查点保存阶段未正常结束，无法安全恢复。".into());
    }
    if overlapped {
        return Err("原执行与其他 Agent 或终端在同一工作区发生重叠；检查点可能包含其他操作，不能作为独占任务恢复。".into());
    }
    Ok(())
}

#[cfg(test)]
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
pub(crate) fn cleanup_test_scope(cwd: &str) {
    if let Ok(Some(scope)) = discover(cwd) {
        if let Ok(lock) = platform::Lock::open(scope.clone()) {
            if lock.try_exclusive().unwrap_or(false) {
                drop(lock);
                let _ = fs::remove_dir_all(&scope.runtime);
            }
        }
    }
}

#[cfg(test)]
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod tests;

#[cfg(all(test, any(target_os = "macos", target_os = "linux", windows)))]
mod registration_tests;
