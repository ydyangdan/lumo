//! Durable preparation, rescue and file transaction journal.
//! The public coordinator owns IPC admission. Unknown in-flight filesystem phases block launches
//! after restart instead of automatically repeating a task or guessing rollback.
use super::*;
use crate::engine::context::{NativeBoundary, PreparedFork};
use rusqlite::TransactionBehavior;
use serde_json::json;
use std::{collections::BTreeMap, fs, path::Path};
// Compile the same durable publication/finalization policy for the Windows
// backend. Public coordination and startup completion remain capability-gated
// until native Windows acceptance; an internal writer is not that authority.
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[allow(dead_code)]
mod completion;
pub(crate) mod continuation;
pub(crate) mod coordinator;
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[allow(dead_code)]
mod publication;
#[allow(dead_code)]
mod writer;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Publication {
    pub invalidated: Vec<String>,
    pub receipt: crate::host_sessions::Publication,
    #[serde(default)]
    pub native_context: Option<activity::native::Stamp>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Phase {
    Prepared,
    ProviderReady,
    RescueCapturing,
    RescueReady,
    FilesApplying,
    FilesApplied,
    FilesCompensating,
    RecoveryRequired,
    Published,
    Abandoned,
    Failed,
}
impl Phase {
    fn key(&self) -> &'static str {
        match self {
            Self::Prepared => "prepared",
            Self::ProviderReady => "provider-ready",
            Self::RescueCapturing => "rescue-capturing",
            Self::RescueReady => "rescue-ready",
            Self::FilesApplying => "files-applying",
            Self::FilesApplied => "files-applied",
            Self::FilesCompensating => "files-compensating",
            Self::RecoveryRequired => "recovery-required",
            Self::Published => "published",
            Self::Abandoned => "abandoned",
            Self::Failed => "failed",
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Rescue {
    pub id: String,
    pub commit: String,
    pub reference: String,
    pub manifest: Manifest,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Intent {
    pub version: u8,
    pub id: String,
    pub request_digest: String,
    pub session_id: String,
    pub run_id: String,
    pub root: String,
    pub before_id: String,
    pub after_id: String,
    pub plan_fingerprint: String,
    pub boundary: NativeBoundary,
    pub phase: Phase,
    pub fork: Option<PreparedFork>,
    #[serde(default)]
    pub branch: Option<super::branches::Draft>,
    pub rescue: Option<Rescue>,
    #[serde(default)]
    pub files: Option<writer::Journal>,
    #[serde(default)]
    pub publication: Option<Publication>,
    /// Startup reconciliation hint, never authority to bypass the global
    /// release receipt. Set only after both durable commits have completed.
    #[serde(default)]
    pub completed: bool,
    /// A compensation acknowledgement is written only after its cross-instance
    /// barrier was released. Failed-before-release journals remain discoverable.
    #[serde(default)]
    pub compensated: bool,
    pub detail: Option<String>,
}
fn read(db: &rusqlite::Connection, id: &str) -> Result<Option<Intent>, String> {
    let saved: Option<(String, String, String)> = db
        .query_row(
            "SELECT root,state,document FROM task_checkpoint_restores WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(failure)?;
    saved
        .map(|(root, state, raw)| {
            let intent: Intent = serde_json::from_str(&raw).map_err(failure)?;
            if intent.version != 1
                || intent.id != id
                || intent.root != root
                || intent.phase.key() != state
            {
                return Err("恢复日志身份或阶段不一致，已停止执行。".into());
            }
            if let Some(branch) = &intent.branch {
                branch.validate()?;
                let ids = branch.session["nativeIds"]
                    .as_object()
                    .ok_or("恢复会话缺少原生分支")?;
                if branch.restore_id != intent.id
                    || branch.source_session_id != intent.session_id
                    || branch.source_run_id != intent.run_id
                    || ids.len() != 1
                    || intent.fork.as_ref().is_none_or(|fork| {
                        ids.values().next() != Some(&json!(fork.thread_id))
                            || branch.session["checkpointRestore"]["bootstrapTranscript"]
                                != json!(
                                    fork.retained_turns == 0
                                        && branch.session["messages"]
                                            .as_array()
                                            .is_some_and(|m| !m.is_empty())
                                )
                    })
                {
                    return Err("保留的会话与恢复日志的来源不一致。".into());
                }
            }
            if let Some(publication) = &intent.publication {
                if intent.phase != Phase::Published || intent.branch.is_none()
                    || intent.files.is_none() || intent.rescue.is_none()
                    || !publication.invalidated.contains(&intent.session_id)
                    || publication.invalidated.windows(2).any(|v| v[0] >= v[1])
                    || publication.native_context.as_ref().is_some_and(|s|
                        s.epoch <= 0 || s.scope.len()!=64 || !s.scope.bytes().all(|b|b.is_ascii_hexdigit()))
                {
                    return Err("恢复发布回执与阶段或来源不一致。".into());
                }
                let saved: Option<(String,String,String,String)> = db.query_row(
                    "SELECT session_id,status,result,fingerprint FROM host_commands WHERE command_id=?1 AND kind='checkpoint.restore'",
                    [id], |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
                ).optional().map_err(failure)?;
                let (session, status, raw, hash) = saved.ok_or("恢复发布缺少宿主持久回执")?;
                let receipt: crate::host_sessions::Publication = serde_json::from_str(&raw).map_err(failure)?;
                let expected = crate::host_store::fingerprint(&json!({"kind":"checkpoint.restore","session":intent.session_id,
                    "mutation":{"create":[intent.branch.as_ref().unwrap().session],"invalidateNative":publication.invalidated}}));
                if session != intent.session_id || status != "succeeded" || receipt != publication.receipt || hash != expected {
                    return Err("恢复日志与宿主发布回执不一致。".into());
                }
            }
            if intent.completed && (intent.phase != Phase::Published || intent.publication.is_none()) {
                return Err("恢复完成标记缺少持久发布记录。".into());
            }
            if intent.compensated && (intent.phase != Phase::Failed || intent.files.is_none()) {
                return Err("救援补偿确认与恢复阶段不一致。".into());
            }
            Ok(intent)
        })
        .transpose()
}
fn save(db: &rusqlite::Connection, intent: &Intent) -> Result<(), String> {
    db.execute(
        "UPDATE task_checkpoint_restores SET state=?2,document=?3 WHERE id=?1",
        params![
            intent.id,
            intent.phase.key(),
            serde_json::to_string(intent).map_err(failure)?
        ],
    )
    .map_err(failure)?;
    Ok(())
}
fn mutate(
    store: &HostStore,
    id: &str,
    change: impl FnOnce(&mut Intent) -> Result<(), String>,
) -> Result<Intent, String> {
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let mut intent = read(&tx, id)?.ok_or("恢复意图不存在")?;
    change(&mut intent)?;
    save(&tx, &intent)?;
    tx.commit().map_err(failure)?;
    Ok(intent)
}

pub(super) fn begin(
    store: &HostStore,
    id: &str,
    session: &str,
    run: &str,
    expected_fingerprint: &str,
) -> Result<Intent, String> {
    for value in [id, session, run] {
        valid_id(value)?;
    }
    let digest = crate::host_store::fingerprint(
        &json!({"id":id,"session":session,"run":run,"expected":expected_fingerprint}),
    );
    let existing = read(&store.connection()?, id)?;
    if let Some(existing) = existing {
        return if existing.request_digest == digest {
            Ok(existing)
        } else {
            Err("该恢复命令标识已用于不同内容".into())
        };
    }
    if store.get(id)?.is_some() {
        return Err("该恢复标识已用于其他宿主命令，请使用新的恢复标识。".into());
    }
    let plan = preflight::inspect(store, session, run)?;
    if !plan.report.file_ready || plan.report.fingerprint != expected_fingerprint {
        return Err("恢复条件已改变或存在文件冲突，请重新检查。".into());
    }
    activity::source_ready(store, run, session, &plan.after.root)?;
    let (request, boundary) = context::load(store, run, session)?;
    context::validate_identity(store, run, session)?;
    if !crate::engine::provider_capabilities(&request.agent.protocol)?.context_fork
        || request.goal.is_some()
        || request.action.is_some()
    {
        return Err("此 Agent 或任务模式尚未提供经过验证的联合恢复边界。".into());
    }
    let intent = Intent {
        version: 1,
        id: id.into(),
        request_digest: digest.clone(),
        session_id: session.into(),
        run_id: run.into(),
        root: plan.after.root,
        before_id: plan.before_id,
        after_id: plan.after_id,
        plan_fingerprint: expected_fingerprint.into(),
        boundary,
        phase: Phase::Prepared,
        fork: None,
        branch: None,
        rescue: None,
        files: None,
        publication: None,
        completed: false,
        compensated: false,
        detail: None,
    };
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    if let Some(existing) = read(&tx, id)? {
        return if existing.request_digest == digest {
            Ok(existing)
        } else {
            Err("该恢复命令标识已用于不同内容".into())
        };
    }
    let busy:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM task_checkpoint_restores WHERE root=?1 AND state NOT IN ('published','abandoned','failed'))",[&intent.root],|row|row.get(0)).map_err(failure)?;
    if busy {
        return Err("此工作区已有恢复操作，请先完成或处理该恢复。".into());
    }
    tx.execute(
        "INSERT INTO task_checkpoint_restores(id,root,state,document) VALUES(?1,?2,?3,?4)",
        params![
            intent.id,
            intent.root,
            intent.phase.key(),
            serde_json::to_string(&intent).map_err(failure)?
        ],
    )
    .map_err(failure)?;
    tx.commit().map_err(failure)?;
    Ok(intent)
}

#[allow(dead_code)]
pub(super) fn provider_ready(
    store: &HostStore,
    id: &str,
    fork: PreparedFork,
) -> Result<Intent, String> {
    fork.require_detached_goal()?;
    mutate(store, id, |intent| {
        if intent.phase == Phase::ProviderReady {
            return if intent.fork.as_ref().is_some_and(|saved| {
                serde_json::to_value(saved).ok() == serde_json::to_value(&fork).ok()
            }) {
                Ok(())
            } else {
                Err("恢复操作已绑定另一个原生会话分支".into())
            };
        }
        if intent.phase != Phase::Prepared {
            return Err("恢复操作不在原生分支准备阶段".into());
        }
        if fork.protocol != intent.boundary.protocol
            || fork.source_thread_id != intent.boundary.thread_id
            || fork.before_turn_id != intent.boundary.turn_id
            || fork.thread_id.is_empty()
            || fork.thread_id == fork.source_thread_id
            || fork.thread_id.len() > 200
            || fork.thread_id.chars().any(char::is_control)
            || fork.history_digest.len() != 64
            || !fork.history_digest.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("原生分支不属于本次恢复的准确任务边界".into());
        }
        intent.fork = Some(fork);
        intent.phase = Phase::ProviderReady;
        Ok(())
    })
}

/// Reserve a stable public branch view before any filesystem mutation. The
/// private launch configuration remains in its original immutable context row.
#[allow(dead_code)]
pub(super) fn reserve_branch(
    store: &HostStore,
    id: &str,
    source: &serde_json::Value,
    workspace: Option<&serde_json::Value>,
    new_session_id: &str,
) -> Result<Intent, String> {
    let previous = read(&store.connection()?, id)?.ok_or("恢复意图不存在")?;
    let (request, boundary) = context::load(store, &previous.run_id, &previous.session_id)?;
    context::validate_identity(store, &previous.run_id, &previous.session_id)?;
    let fork = previous.fork.as_ref().ok_or("原生分支尚未验证")?;
    let created = previous
        .branch
        .as_ref()
        .and_then(|d| d.session["created"].as_u64())
        .unwrap_or_else(now);
    let branch = super::branches::build(
        &request,
        source,
        workspace,
        &boundary,
        fork,
        id,
        new_session_id,
        created,
    )?;
    mutate(store, id, |intent| {
        if let Some(saved) = &intent.branch {
            return if serde_json::to_value(saved).map_err(failure)?
                == serde_json::to_value(&branch).map_err(failure)?
            {
                Ok(())
            } else {
                Err("此恢复已经保留了不同的会话，请重新检查恢复状态。".into())
            };
        }
        if intent.phase != Phase::ProviderReady
            || serde_json::to_value(&intent.fork).map_err(failure)?
                != serde_json::to_value(Some(fork)).map_err(failure)?
        {
            return Err("原生分支或恢复阶段已改变，未保留会话。".into());
        }
        intent.branch = Some(branch);
        Ok(())
    })
}

#[allow(dead_code)]
pub(super) fn capture_rescue(store: &HostStore, id: &str) -> Result<Intent, String> {
    let current = read(&store.connection()?, id)?.ok_or("恢复意图不存在")?;
    if current.phase == Phase::RescueReady {
        return Ok(current);
    }
    let current = mutate(store, id, |intent| {
        if intent.phase != Phase::ProviderReady {
            return Err("恢复操作尚未准备原生分支，或救援捕获正在进行".into());
        }
        intent.phase = Phase::RescueCapturing;
        Ok(())
    })?;
    let result = (|| {
        let _guard = capture_guard()?;
        let plan = preflight::inspect(store, &current.session_id, &current.run_id)?;
        if !plan.report.file_ready || plan.report.fingerprint != current.plan_fingerprint {
            return Err("救援保存前文件条件发生变化，已停止恢复。".into());
        }
        activity::source_ready(
            store,
            &current.run_id,
            &current.session_id,
            &plan.after.root,
        )?;
        let rescue_id = uuid::Uuid::new_v4().to_string();
        let namespace = crate::host_store::fingerprint(&json!({"database":store.identity()}));
        let saved = git::snapshot(&current.root, &rescue_id, &namespace[..16])?;
        let rescue = Rescue {
            id: rescue_id,
            commit: saved.commit,
            reference: saved.reference,
            manifest: saved.manifest,
        };
        // Save the rescue reference immediately; even a subsequent precondition
        // failure must not leave an unrecorded orphan or discard captured bytes.
        let captured = mutate(store, id, |intent| {
            if intent.phase != Phase::RescueCapturing {
                return Err("救援保存阶段已变化".into());
            }
            intent.rescue = Some(rescue.clone());
            Ok(())
        })?;
        let entries = rescue
            .manifest
            .entries
            .iter()
            .map(|e| (&*e.path, e))
            .collect::<BTreeMap<_, _>>();
        if rescue.manifest.root != plan.after.root
            || rescue.manifest.format != plan.before.format
            || rescue.manifest.git_dir != plan.after.git_dir
            || rescue.manifest.common_dir != plan.after.common_dir
            || rescue.manifest.head != plan.after.head
            || rescue.manifest.branch != plan.after.branch
            || rescue.manifest.index_digest != plan.after.index_digest
            || plan
                .operations
                .iter()
                .any(|op| entries.get(&*op.path).copied() != op.after.as_ref())
        {
            return Err("救援快照与预期当前文件不一致，未修改工作区。".into());
        }
        let recheck = preflight::inspect(store, &captured.session_id, &captured.run_id)?;
        if !recheck.report.file_ready || recheck.report.fingerprint != captured.plan_fingerprint {
            return Err("救援保存期间出现后续编辑，未修改工作区。".into());
        }
        mutate(store, id, |intent| {
            if intent.phase != Phase::RescueCapturing {
                return Err("救援保存阶段已变化".into());
            }
            intent.phase = Phase::RescueReady;
            Ok(())
        })
    })();
    if let Err(error) = &result {
        // This phase has never written worktree/index bytes and can release its
        // root safely. Keep any already saved rescue reference for inspection.
        let _ = mutate(store, id, |intent| {
            if intent.phase == Phase::RescueCapturing {
                intent.phase = Phase::Failed;
                intent.detail = Some(error.clone());
            }
            Ok(())
        });
    }
    result
}

#[allow(dead_code)]
pub(super) fn abandon(store: &HostStore, id: &str) -> Result<Intent, String> {
    mutate(store, id, |intent| {
        if !matches!(
            intent.phase,
            Phase::Prepared | Phase::ProviderReady | Phase::RescueReady | Phase::Abandoned
        ) {
            return Err("此恢复已进入文件写入或救援处理中，不能直接放弃日志。".into());
        }
        intent.phase = Phase::Abandoned;
        Ok(())
    })
}

pub(super) fn recover(store: &HostStore) -> Result<(), String> {
    let mut db = store.connection()?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(failure)?;
    let ids = {
        let mut q=tx.prepare("SELECT id FROM task_checkpoint_restores WHERE state NOT IN ('published','abandoned','failed')").map_err(failure)?;
        let rows = q
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(failure)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(failure)?;
        rows
    };
    for id in ids {
        let mut intent = read(&tx, &id)?.ok_or("恢复日志缺失")?;
        if matches!(
            intent.phase,
            Phase::Prepared | Phase::ProviderReady | Phase::RescueCapturing | Phase::RescueReady
        ) {
            intent.phase = Phase::Abandoned;
            intent.detail = Some(
                "宿主在文件修改前退出；已保留救援记录和未发布分支，未自动恢复或执行任务。".into(),
            );
        } else {
            intent.phase = Phase::RecoveryRequired;
            intent.detail = Some("上次文件恢复尚未完成。已保护此工作区，请先处理救援恢复。".into());
        }
        save(&tx, &intent)?;
    }
    tx.commit().map_err(failure)?;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    completion::recover(store)?;
    Ok(())
}

pub(crate) fn assert_unblocked(store: &HostStore, cwd: &str) -> Result<(), String> {
    let db = store.connection()?;
    let mut q=db.prepare("SELECT root FROM task_checkpoint_restores WHERE state NOT IN ('published','abandoned','failed')").map_err(failure)?;
    let roots = q
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(failure)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(failure)?;
    if roots.is_empty() {
        return Ok(());
    }
    let cwd = fs::canonicalize(cwd).map_err(|_| "工作目录不存在")?;
    if roots.iter().any(|root| cwd.starts_with(Path::new(root))) {
        Err("此工作区正在恢复或有未完成的救援恢复，请先完成恢复后再启动任务。".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    pub(crate) struct SeedFixture {
        pub store: HostStore,
        pub dir: std::path::PathBuf,
        pub request: crate::types::RunRequest,
        // Release the cloned store before the repo removes its directory.
        _repo: crate::checkpoints::tests::Repo,
    }
    /// Only a test build may simulate publication; no production mutation
    /// exposes a shortcut around coordinated filesystem restoration.
    pub(crate) fn seed_fixture(node: &str, peer: &Path, lost: bool) -> SeedFixture {
        let (repo, fingerprint) = tests::fixture_with(|repo, request| {
            request.agent.command = node.into();
            request.agent.args = vec![peer.to_string_lossy().into()];
            for (name, file) in [
                ("LUMO_SEED_HISTORY", "native-history.json"),
                ("LUMO_SEED_LOG", "native-wire.jsonl"),
                ("LUMO_SEED_MODE", "native-mode"),
            ] {
                request
                    .agent
                    .env
                    .insert(name.into(), repo.dir.join(file).to_string_lossy().into());
            }
            if lost {
                fs::write(repo.dir.join("native-mode"), "lose-ack").unwrap();
            }
        });
        begin(&repo.store, "continue", "session", "restore", &fingerprint).unwrap();
        provider_ready(&repo.store, "continue", tests::fork()).unwrap();
        tests::reserve_fixture(&repo.store, "continue");
        mutate(&repo.store, "continue", |i| {
            i.phase = Phase::Published;
            Ok(())
        })
        .unwrap();
        let (mut request, _) = context::load(&repo.store, "restore", "session").unwrap();
        request.session_id = "branch-continue".into();
        request.resume_id = Some("verified-fork".into());
        SeedFixture {
            store: repo.store.clone(),
            dir: repo.dir.clone(),
            request,
            _repo: repo,
        }
    }
}
