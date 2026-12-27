//! The durable end of restoration, invoked by the public coordinator.
//! The caller must hold the workspace projection save lock,
//! quiesce all same-worktree sessions and resolve inherited native goal state.
//! This commit deliberately keeps the durable worktree barrier in place.
use super::*;
use crate::host_sessions::{self, Committed, Mutation};
use serde_json::Value;

fn mutation(intent: &Intent, invalidated: Vec<String>) -> Result<Mutation, String> {
    let branch = intent.branch.as_ref().ok_or("恢复会话尚未保留")?;
    branch.validate()?;
    Ok(Mutation {
        changes: vec![],
        archive: Default::default(),
        relocate: Default::default(),
        create: vec![branch.session.clone()],
        invalidate_native: invalidated,
    })
}

pub(super) fn commit(
    store: &HostStore,
    id: &str,
    snapshot: &Value,
    mut invalidated: Vec<String>,
) -> Result<Committed, String> {
    let initial = read(&store.connection()?, id)?.ok_or("恢复日志不存在")?;
    // A lost response can be acknowledged after files or conversations have
    // subsequently changed. It must neither restore again nor republish them.
    if initial.phase == Phase::Published {
        let published = initial
            .publication
            .as_ref()
            .ok_or("恢复会话缺少最终发布记录")?;
        return Ok(Committed {
            publication: published.receipt.clone(),
            event: None,
        });
    }
    let files = writer::publication_guard(store, id)?;
    context::validate_identity(store, &initial.run_id, &initial.session_id)?;
    let (request, _) = context::load(store, &initial.run_id, &initial.session_id)?;
    let source = snapshot["sessions"]
        .as_array()
        .and_then(|s| s.iter().find(|s| s["id"] == initial.session_id))
        .ok_or("原会话已从已保存的列表移除，不能发布恢复会话。")?;
    let turn = turns::prepare(&request, source)?;
    if initial
        .branch
        .as_ref()
        .is_none_or(|b| b.turn_fingerprint != turn.fingerprint)
    {
        return Err("原会话轮次在恢复期间发生变化，未发布新会话。".into());
    }
    invalidated.extend(files.affected_sessions(store, snapshot)?);
    invalidated.push(initial.session_id.clone());
    invalidated.sort();
    invalidated.dedup();
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let mut current = read(&tx, id)?.ok_or("恢复日志不存在")?;
    if current.phase != Phase::FilesApplied
        || current.branch.as_ref().map(|b| &b.digest) != initial.branch.as_ref().map(|b| &b.digest)
    {
        return Err("恢复阶段或保留会话已改变，未发布新会话。".into());
    }
    let change = mutation(&current, invalidated.clone())?;
    let committed = host_sessions::commit(
        &tx,
        id,
        &current.session_id,
        "checkpoint.restore",
        snapshot,
        &change,
    )?;
    let branch = current.branch.as_ref().ok_or("恢复会话尚未保留")?;
    let fork = current.fork.as_ref().ok_or("恢复分支尚未准备")?;
    // The global activity DB and host DB are separate durability domains. The
    // barrier stays active even if the host commit fails after this epoch bump.
    // Retrying the exact restore authorizes the same branch, never another one.
    let native_context = files.advance_native(
        store,
        id,
        &request,
        branch.session["id"].as_str().ok_or("恢复会话标识缺失")?,
        &fork.thread_id,
    )?;
    current.phase = Phase::Published;
    current.publication = Some(Publication {
        invalidated,
        receipt: committed.publication.clone(),
        native_context: Some(native_context),
    });
    save(&tx, &current)?;
    // Validate the final private journal and terminal receipt inside the same
    // transaction before either becomes visible to an event consumer.
    read(&tx, id)?.ok_or("恢复发布日志缺失")?;
    tx.commit().map_err(failure)?;
    Ok(committed)
}

// Public-flow fixtures are enabled only where the actual coordinator is on.
#[cfg(all(test, any(target_os = "macos", target_os = "linux", windows)))]
mod tests;
