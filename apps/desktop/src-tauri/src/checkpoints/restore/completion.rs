//! Finish only an already committed restoration. No file transactions, native
//! CLI calls or conversation publication are replayed by this final step.
use super::*;

fn digest(intent: &Intent) -> Result<String, String> {
    let fork = intent.fork.as_ref().ok_or("恢复缺少已验证原生分支")?;
    let branch = intent.branch.as_ref().ok_or("恢复缺少已发布会话")?;
    Ok(crate::host_store::fingerprint(
        &json!({"id":intent.id,"request":intent.request_digest,
        "run":intent.run_id,"session":intent.session_id,"root":intent.root,
        "before":intent.before_id,"after":intent.after_id,"fork":fork,"branch":branch.digest,
        "publication":intent.publication}),
    ))
}

pub(super) fn finish(
    store: &HostStore,
    id: &str,
) -> Result<crate::host_sessions::Publication, String> {
    // read validates branch integrity and the actual terminal host receipt.
    let intent = read(&store.connection()?, id)?.ok_or("恢复日志不存在")?;
    if intent.phase != Phase::Published {
        return Err("恢复会话尚未完成持久发布，不能解除工作区保护。".into());
    }
    let publication = intent.publication.as_ref().ok_or("恢复缺少持久发布回执")?;
    let stamp = publication
        .native_context
        .as_ref()
        .ok_or("恢复缺少工作区原生上下文版本证明")?;
    let fork = intent.fork.as_ref().ok_or("恢复缺少已验证原生分支")?;
    fork.require_detached_goal()?;
    let branch = intent.branch.as_ref().ok_or("恢复缺少已发布会话")?;
    let session = branch.session["id"].as_str().ok_or("恢复会话标识无效")?;
    let (request, boundary) = context::load(store, &intent.run_id, &intent.session_id)?;
    if boundary != intent.boundary
        || fork.protocol != boundary.protocol
        || fork.source_thread_id != boundary.thread_id
        || fork.before_turn_id != boundary.turn_id
        || fork.thread_id == boundary.thread_id
    {
        return Err("恢复分支与私有任务边界不一致，未解除工作区保护。".into());
    }
    let original = manifest(store, &intent.after_id, &intent.session_id)?;
    if original.root != intent.root {
        return Err("恢复工作区与检查点不一致".into());
    }
    let proof = digest(&intent)?;
    activity::native::finish(
        store,
        &intent.root,
        &original.git_dir,
        &activity::native::PublishedContext {
            id,
            request: &request,
            session,
            thread: &fork.thread_id,
            stamp,
            digest: &proof,
        },
    )?;
    #[cfg(test)]
    if std::env::var("LUMO_FINISH_POINT").as_deref() == Ok("global-committed") {
        std::process::exit(83);
    }
    if !intent.completed {
        // A crash before this local hint is harmless: the next startup reads
        // the immutable global receipt. It never repeats the file transaction.
        mutate(store, id, |current| {
            if current.phase != Phase::Published || digest(current)? != proof {
                return Err("恢复发布记录在解除保护时发生变化，请重新核对。".into());
            }
            current.completed = true;
            current.detail = None;
            Ok(())
        })?;
    }
    Ok(publication.receipt.clone())
}

pub(super) fn recover(store: &HostStore) -> Result<(), String> {
    let db = store.connection()?;
    let mut query=db.prepare("SELECT id FROM task_checkpoint_restores WHERE state='published' AND COALESCE(json_extract(document,'$.completed'),0)=0").map_err(failure)?;
    let pending = query
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(failure)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(failure)?;
    drop(query);
    drop(db);
    for id in pending {
        if let Err(error) = finish(store, &id) {
            // Keep other projects usable while this worktree remains fenced.
            // The recovery UI can read the durable diagnostic; never change a
            // published phase back into a compensatable pre-publication phase.
            let diagnostic = format!("会话已发布，但工作区保护尚未完成核验：{error}");
            if mutate(store, &id, |intent| {
                intent.detail = Some(diagnostic.clone());
                Ok(())
            })
            .is_err()
            {
                eprintln!("恢复完成对账失败 {id}: {diagnostic}");
            }
        }
    }
    Ok(())
}

// These full public-flow fixtures require production activity admission.
#[cfg(all(test, any(target_os = "macos", target_os = "linux", windows)))]
mod tests;
