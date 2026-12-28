use super::{
    filesystem::{Backend, Locked},
    *,
};

fn journal(intent: &Intent) -> Result<&Journal, String> {
    let j = intent.files.as_ref().ok_or("缺少文件恢复日志")?;
    if j.version != 1
        || !["sha1", "sha256"].contains(&j.format.as_str())
        || !j.stage.starts_with("lumo-restore-")
        || uuid::Uuid::parse_str(&j.stage[13..]).is_err()
    {
        return Err("文件恢复日志身份无效".into());
    }
    Ok(j)
}
fn moves(store: &HostStore, id: &str, journal: &Journal) -> Result<Vec<Move>, String> {
    let db = store.connection()?;
    let mut q = db.prepare("SELECT sequence,state,document FROM task_checkpoint_restore_moves WHERE restore_id=?1 ORDER BY sequence").map_err(failure)?;
    let rows = q
        .query_map([id], |r| {
            Ok((
                r.get::<_, u32>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(failure)?;
    let mut result = vec![];
    for row in rows {
        let (seq, state, raw) = row.map_err(failure)?;
        let m: Move = serde_json::from_str(&raw).map_err(failure)?;
        if m.sequence != seq || m.state.key() != state || seq as usize != result.len() {
            return Err("文件恢复步骤顺序或阶段不一致".into());
        }
        let cross_stage = (m.from.area == Area::Stage) != (m.to.area == Area::Stage);
        let valid_spec = match &m.node.spec {
            Spec::Directory => m.from.area != Area::Git && m.to.area != Area::Git,
            Spec::File { mode, oid, size } => {
                ["100644", "100755", "120000"].contains(&mode.as_str())
                    && *size <= MAX_FILE.max(MAX_INDEX)
                    && oid.len() == (if journal.format == "sha256" { 64 } else { 40 })
                    && oid.bytes().all(|b| b.is_ascii_hexdigit())
            }
        };
        if !cross_stage || !valid_spec || !m.node.identity.same_volume(&journal.git_identity) {
            return Err("文件恢复步骤的对象类型或移动范围无效".into());
        }
        result.push(m);
        if result.len() > MAX_FILES * 8 + 16 {
            return Err("文件恢复日志超过上限".into());
        }
    }
    Ok(result)
}
fn save_move(store: &HostStore, id: &str, m: &Move) -> Result<(), String> {
    let db = store.connection()?;
    let changed=db.execute("UPDATE task_checkpoint_restore_moves SET state=?3,document=?4 WHERE restore_id=?1 AND sequence=?2", params![id,m.sequence,m.state.key(),serde_json::to_string(m).map_err(failure)?]).map_err(failure)?;
    if changed != 1 {
        return Err("文件恢复步骤丢失".into());
    }
    Ok(())
}
struct Writer<'a> {
    store: &'a HostStore,
    id: &'a str,
    backend: Backend,
    format: String,
    next: u32,
}
impl Writer<'_> {
    fn move_checked(&mut self, from: Address, to: Address, expected: &Spec) -> Result<(), String> {
        let node = self
            .backend
            .inspect(&from, &self.format)?
            .ok_or("要恢复的源文件已消失")?;
        if &node.spec != expected {
            return Err(format!(
                "恢复路径 {} 的内容或类型已改变，已停止写入",
                from.path
            ));
        }
        if !node.identity.same_volume(&self.backend.stage_identity()?) {
            return Err("此恢复路径位于另一个文件系统，未移动原文件。".into());
        }
        let mut m = Move {
            sequence: self.next,
            from,
            to,
            node,
            state: MoveState::Planned,
        };
        let mut db = self.store.connection()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(failure)?;
        let intent = read(&tx, self.id)?.ok_or("恢复意图丢失")?;
        if intent.phase != Phase::FilesApplying {
            return Err("文件恢复阶段已改变".into());
        }
        let next:u32=tx.query_row("SELECT COALESCE(MAX(sequence)+1,0) FROM task_checkpoint_restore_moves WHERE restore_id=?1",[self.id],|r|r.get(0)).map_err(failure)?;
        if next != self.next || next as usize >= MAX_FILES * 8 + 16 {
            return Err("文件恢复步骤发生并发变化或超过上限".into());
        }
        tx.execute("INSERT INTO task_checkpoint_restore_moves(restore_id,sequence,state,document) VALUES(?1,?2,'planned',?3)",params![self.id,m.sequence,serde_json::to_string(&m).map_err(failure)?]).map_err(failure)?;
        tx.commit().map_err(failure)?;
        self.next += 1;
        self.backend
            .move_node(&m.from, &m.to, &m.node, &self.format, MovePurpose::Apply)?;
        // The source was displaced without overwriting anything. Verify the
        // actual moved inode/content, not only a pre-rename path observation.
        if self.backend.inspect(&m.to, &self.format)?.as_ref() != Some(&m.node) {
            return Err("移动期间文件发生变化，已保留原始对象并要求救援处理".into());
        }
        m.state = MoveState::Moved;
        save_move(self.store, self.id, &m)
    }
    fn remove_empty_tree(&mut self, path: &str) -> Result<(), String> {
        let mut pending = vec![path.to_string()];
        let mut dirs = vec![];
        while let Some(path) = pending.pop() {
            if dirs.len() > MAX_FILES {
                return Err("恢复目录超过上限".into());
            }
            for name in self.backend.children(&Address::worktree(&path))? {
                let child = format!("{path}/{name}");
                if self.backend.is_directory(&Address::worktree(&child))? != Some(true) {
                    return Err(format!("目录 {path} 中出现新的文件，未覆盖或删除"));
                }
                pending.push(child);
            }
            dirs.push(path);
        }
        dirs.sort_by_key(|p| std::cmp::Reverse(p.matches('/').count()));
        for path in dirs {
            let backup = format!("directory-backup-{}", self.next);
            self.move_checked(
                Address::worktree(&path),
                Address::stage(&backup),
                &Spec::Directory,
            )?;
        }
        Ok(())
    }
    fn ensure_parents(&mut self, path: &str) -> Result<(), String> {
        for (i, _) in path.match_indices('/') {
            let parent = &path[..i];
            match self.backend.is_directory(&Address::worktree(parent))? {
                Some(true) => {}
                Some(false) => return Err(format!("父目录 {parent} 出现新的文件，未覆盖")),
                None => {
                    let token = format!("directory-target-{}", self.next);
                    self.backend
                        .prepare(&token, &Spec::Directory, &[], &self.format)?;
                    self.move_checked(
                        Address::stage(&token),
                        Address::worktree(parent),
                        &Spec::Directory,
                    )?;
                }
            }
        }
        Ok(())
    }
}
fn verify_git(root: &str, manifest: &Manifest) -> Result<(), String> {
    let git = git::Git {
        cwd: root.into(),
        deadline: Instant::now() + TIME_LIMIT,
    };
    let (actual_git, actual_common, format) = git.repository_identity()?;
    if actual_git != Path::new(&manifest.git_dir)
        || actual_common != Path::new(&manifest.common_dir)
        || format != manifest.format
        || git.text(&["rev-parse", "--verify", "HEAD"]).ok() != manifest.head
        || git.text(&["symbolic-ref", "-q", "HEAD"]).ok() != manifest.branch
    {
        return Err("恢复期间仓库、提交或分支发生变化".into());
    }
    Ok(())
}
fn check_index(backend: &Backend, manifest: &Manifest) -> Result<(), String> {
    let expected = manifest
        .index
        .as_ref()
        .map(|s| STANDARD.decode(s).map_err(failure))
        .transpose()?;
    let actual = backend
        .inspect(&Address::git("index"), &manifest.format)?
        .map(|n| n.spec);
    if actual != expected.as_ref().map(|b| Spec::bytes(&manifest.format, b)) {
        return Err("恢复期间 Git 暂存区发生变化，未覆盖新的暂存内容".into());
    }
    Ok(())
}

fn verify_result(backend: &Backend, plan: &preflight::Plan) -> Result<(), String> {
    check_index(backend, &plan.before)?;
    let target_names = plan
        .before
        .entries
        .iter()
        .map(|e| e.path.as_str())
        .collect::<std::collections::BTreeSet<_>>();
    for op in &plan.operations {
        if let Some(target) = &op.before {
            if backend
                .inspect(&Address::worktree(&op.path), &plan.before.format)?
                .map(|n| n.spec)
                != Some(Spec::entry(target))
            {
                return Err(format!("恢复结束前文件 {} 又发生变化", op.path));
            }
        } else {
            let blocked = op
                .path
                .match_indices('/')
                .any(|(i, _)| target_names.contains(&op.path[..i]));
            if blocked {
                continue;
            }
            let prefix = format!("{}/", op.path);
            let children = target_names
                .range(prefix.as_str()..)
                .next()
                .is_some_and(|p| p.starts_with(&prefix));
            match backend.is_directory(&Address::worktree(&op.path))? {
                None => {}
                Some(true) if children => {}
                _ => return Err(format!("恢复删除的路径 {} 出现后续内容", op.path)),
            }
        }
    }
    verify_git(&plan.after.root, &plan.after)
}

/// Keep exclusive worktree ownership from the final byte/index verification
/// through the host publication commit. The durable barrier remains active
/// afterwards until the full coordinator explicitly completes its cleanup.
pub(in crate::checkpoints::restore) struct PublicationGuard {
    _backend: Backend,
}
impl PublicationGuard {
    pub(in crate::checkpoints::restore) fn affected_sessions(
        &self,
        store: &HostStore,
        snapshot: &serde_json::Value,
    ) -> Result<Vec<String>, String> {
        self._backend.affected_sessions(store, snapshot)
    }
    pub(in crate::checkpoints::restore) fn advance_native(
        &self,
        store: &HostStore,
        id: &str,
        request: &crate::types::RunRequest,
        session: &str,
        thread: &str,
    ) -> Result<activity::native::Stamp, String> {
        self._backend
            .advance_native(store, id, request, session, thread)
    }
}
pub(in crate::checkpoints::restore) fn publication_guard(
    store: &HostStore,
    id: &str,
) -> Result<PublicationGuard, String> {
    let intent = read(&store.connection()?, id)?.ok_or("恢复日志不存在")?;
    intent
        .fork
        .as_ref()
        .ok_or("恢复分支尚未准备")?
        .require_detached_goal()?;
    if intent.phase != Phase::FilesApplied || intent.branch.is_none() || intent.rescue.is_none() {
        return Err("文件恢复尚未完成，不能发布会话。".into());
    }
    let j = journal(&intent)?;
    let plan = preflight::inspect(store, &intent.session_id, &intent.run_id)?;
    let original = crate::host_store::fingerprint(
        &json!({"run":intent.run_id,"session":intent.session_id,
        "before":plan.before_id,"after":plan.after_id,"operations":plan.operations,
        "index":plan.after.index_digest,"head":plan.after.head,"branch":plan.after.branch,"conflicts":[]}),
    );
    if intent.before_id != plan.before_id
        || intent.after_id != plan.after_id
        || intent.root != plan.after.root
        || intent.plan_fingerprint != original
        || moves(store, id, j)?
            .iter()
            .any(|m| m.state != MoveState::Moved)
    {
        return Err("文件恢复计划或移动记录与发布意图不一致。".into());
    }
    let locked = Locked::acquire(&intent.root, &plan.after.git_dir)?;
    locked.claim_barrier(store, id)?;
    let backend = locked.open(j, true)?;
    if backend
        .inspect(&Address::git("index.lock"), &j.format)?
        .is_some()
    {
        return Err("Git 索引仍被占用，请结束 Git 操作后再发布恢复会话。".into());
    }
    verify_result(&backend, &plan)?;
    Ok(PublicationGuard { _backend: backend })
}
/// Internal entry point only. The public coordinator must also quiesce all
/// tasks/PTYs and verify historical account identity before reaching this point.
pub(in crate::checkpoints::restore) fn apply(
    store: &HostStore,
    id: &str,
) -> Result<Intent, String> {
    apply_with_hook(store, id, |_, _| Ok(()))
}
fn apply_with_hook(
    store: &HostStore,
    id: &str,
    mut hook: impl FnMut(&str, &Backend) -> Result<(), String>,
) -> Result<Intent, String> {
    let current = read(&store.connection()?, id)?.ok_or("恢复意图不存在")?;
    current
        .fork
        .as_ref()
        .ok_or("恢复分支尚未准备")?
        .require_detached_goal()?;
    if current.phase == Phase::FilesApplied {
        return Ok(current);
    }
    if current.phase != Phase::RescueReady || current.rescue.is_none() {
        return Err("恢复尚未完成原生分支与救援准备".into());
    }
    if current.branch.is_none() {
        return Err("恢复会话尚未准备，未修改任何文件。".into());
    }
    let plan = preflight::inspect(store, &current.session_id, &current.run_id)?;
    if !plan.report.file_ready || plan.report.fingerprint != current.plan_fingerprint {
        return Err("写入前恢复条件发生变化，请重新检查".into());
    }
    activity::source_ready(
        store,
        &current.run_id,
        &current.session_id,
        &plan.after.root,
    )?;
    context::validate_identity(store, &current.run_id, &current.session_id)?;
    let locked = Locked::acquire(&current.root, &plan.after.git_dir)?;
    let (root_identity, git_identity) = locked.identities()?;
    let j = Journal {
        version: 1,
        stage: format!("lumo-restore-{}", uuid::Uuid::new_v4()),
        format: plan.before.format.clone(),
        root_identity,
        git_identity,
        stage_identity: None,
    };
    mutate(store, id, |i| {
        if i.phase != Phase::RescueReady || i.files.is_some() {
            return Err("此恢复的文件阶段已被其他调用认领".into());
        }
        i.phase = Phase::FilesApplying;
        i.files = Some(j.clone());
        Ok(())
    })?;
    let outcome = (|| {
        locked.claim_barrier(store, id)?;
        let backend = locked.create(&j)?;
        hook("barrier-claimed", &backend)?;
        let stage_identity = backend.stage_identity()?;
        mutate(store, id, |i| {
            i.files.as_mut().ok_or("恢复日志缺失")?.stage_identity = Some(stage_identity);
            Ok(())
        })?;
        let mut w = Writer {
            store,
            id,
            backend,
            format: j.format.clone(),
            next: 0,
        };
        // Prepare every target blob before moving a worktree path. No smudge
        // filters or shell commands are used; hashes verify exact captured bytes.
        for (i, op) in plan.operations.iter().enumerate() {
            if let Some(target) = &op.before {
                let g = git::Git {
                    cwd: current.root.clone().into(),
                    deadline: Instant::now() + TIME_LIMIT,
                };
                let bytes = g.output_limited(&["cat-file", "blob", &target.oid], &[], MAX_FILE)?;
                w.backend.prepare(
                    &format!("file-target-{i}"),
                    &Spec::entry(target),
                    &bytes,
                    &j.format,
                )?;
            }
        }
        let index = plan
            .before
            .index
            .as_ref()
            .map(|s| STANDARD.decode(s).map_err(failure))
            .transpose()?;
        if let Some(bytes) = &index {
            w.backend.prepare(
                "index-target",
                &Spec::bytes(&j.format, bytes),
                bytes,
                &j.format,
            )?;
        }
        let lock = Spec::bytes(&j.format, &[]);
        w.backend.prepare("index-lock", &lock, &[], &j.format)?;
        w.move_checked(
            Address::stage("index-lock"),
            Address::git("index.lock"),
            &lock,
        )?;
        hook("locked", &w.backend)?;
        verify_git(&current.root, &plan.after)?;
        check_index(&w.backend, &plan.after)?;
        // Displace all affected leaves before handling file/directory changes.
        // Backups are on the same filesystem; no replace and no recursive delete.
        let mut order = (0..plan.operations.len()).collect::<Vec<_>>();
        order.sort_by_key(|&i| std::cmp::Reverse(plan.operations[i].path.matches('/').count()));
        for i in order {
            let op = &plan.operations[i];
            if let Some(expected) = &op.after {
                hook(&format!("before-displace:{}", op.path), &w.backend)?;
                w.move_checked(
                    Address::worktree(&op.path),
                    Address::stage(&format!("file-backup-{i}")),
                    &Spec::entry(expected),
                )?;
                hook(&format!("displaced:{}", op.path), &w.backend)?;
            }
        }
        for op in &plan.operations {
            if op.before.is_some()
                && w.backend.is_directory(&Address::worktree(&op.path))? == Some(true)
            {
                w.remove_empty_tree(&op.path)?;
            }
        }
        for (i, op) in plan.operations.iter().enumerate() {
            if let Some(target) = &op.before {
                w.ensure_parents(&op.path)?;
                hook(&format!("before-install:{}", op.path), &w.backend)?;
                w.move_checked(
                    Address::stage(&format!("file-target-{i}")),
                    Address::worktree(&op.path),
                    &Spec::entry(target),
                )?;
                hook(&format!("installed:{}", op.path), &w.backend)?;
            }
        }
        verify_git(&current.root, &plan.after)?;
        check_index(&w.backend, &plan.after)?;
        if plan.before.index_digest != plan.after.index_digest {
            if let Some(raw) = &plan.after.index {
                let bytes = STANDARD.decode(raw).map_err(failure)?;
                w.move_checked(
                    Address::git("index"),
                    Address::stage("index-backup"),
                    &Spec::bytes(&j.format, &bytes),
                )?;
            }
            if let Some(bytes) = &index {
                w.move_checked(
                    Address::stage("index-target"),
                    Address::git("index"),
                    &Spec::bytes(&j.format, bytes),
                )?;
            }
        }
        hook("index-applied", &w.backend)?;
        // Prove the whole affected result, including deletions. Concurrent files
        // created after displacement must not be reported as a completed restore.
        verify_result(&w.backend, &plan)?;
        w.move_checked(
            Address::git("index.lock"),
            Address::stage("index-lock-released"),
            &lock,
        )?;
        hook("files-applied", &w.backend)?;
        w.backend.applied_barrier(store, id)?;
        mutate(store, id, |i| {
            if i.phase != Phase::FilesApplying {
                return Err("恢复阶段发生变化".into());
            }
            i.phase = Phase::FilesApplied;
            Ok(())
        })
    })();
    if let Err(error) = outcome {
        // Drop the forward lock before the compensator reacquires it. Each move
        // has a durable intent, so even an error after rename/fsync is inspected.
        let recovery = compensate(store, id);
        return Err(match recovery {
            Ok(_) => format!("恢复未完成，已补偿回原文件状态：{error}"),
            Err(detail) => format!("恢复中断，已保留备份并保护工作区：{error}；{detail}"),
        });
    }
    outcome
}

/// Explicit rescue operation, also used after caught forward failures. Startup
/// never invokes it: interrupted writes remain blocked until explicitly handled.
pub(in crate::checkpoints::restore) fn compensate(
    store: &HostStore,
    id: &str,
) -> Result<Intent, String> {
    let intent = read(&store.connection()?, id)?.ok_or("恢复意图不存在")?;
    if intent.phase == Phase::Failed {
        if let Some(j) = &intent.files {
            if moves(store, id, j)?
                .iter()
                .any(|m| m.state != MoveState::Reversed)
            {
                return Err("失败记录仍包含未补偿步骤，不能解除工作区保护。".into());
            }
            let record = get_phase(store, &intent.run_id, &intent.session_id, "after")?
                .ok_or("缺少执行后检查点")?;
            let after = manifest(store, &record.id, &intent.session_id)?;
            Locked::acquire(&intent.root, &after.git_dir)?.finish_barrier(store, id)?;
        }
        return if intent.files.is_some() {
            acknowledge_compensation(store, id)
        } else {
            Ok(intent)
        };
    }
    if !matches!(
        intent.phase,
        Phase::FilesApplying
            | Phase::FilesApplied
            | Phase::FilesCompensating
            | Phase::RecoveryRequired
    ) {
        return Err("此操作没有需要补偿的文件阶段".into());
    }
    let j = journal(&intent)?;
    let records = moves(store, id, j)?;
    let (_, after) = get_phase(store, &intent.run_id, &intent.session_id, "after")?
        .map(|r| manifest(store, &r.id, &intent.session_id).map(|m| (r, m)))
        .transpose()?
        .ok_or("缺少执行后检查点")?;
    let locked = Locked::acquire(&intent.root, &after.git_dir)?;
    // OS locks disappear after process exit. Re-establish ownership against the
    // durable ledger before changing either compensation state or file bytes.
    locked.claim_barrier(store, id)?;
    let result = (|| {
        mutate(store, id, |i| {
            i.phase = Phase::FilesCompensating;
            Ok(())
        })?;
        if records.is_empty() {
            let saved = mutate(store, id, |i| {
                i.phase = Phase::Failed;
                i.detail = Some("文件事务在首次路径移动前结束，未修改工作区或索引。".into());
                Ok(())
            })?;
            locked.finish_barrier(store, id)?;
            let _ = saved;
            return acknowledge_compensation(store, id);
        }
        let backend = locked.open(j, true)?;
        for mut m in records.into_iter().rev() {
            // Reversed is committed only after the reverse rename and identity
            // verification. Intermediate addresses (notably index.lock) may be
            // consumed by an earlier reverse step, so probing them again cannot
            // distinguish a finished move from a conflict. Never replay it.
            if m.state == MoveState::Reversed {
                continue;
            }
            let source = backend.inspect(&m.from, &j.format)?;
            let target = backend.inspect(&m.to, &j.format)?;
            if source.as_ref().map(|n| &n.identity) == Some(&m.node.identity) && target.is_none() {
                // Rename was never applied, or was already reversed before the
                // crash. A later edit of the restored source remains untouched.
                m.state = MoveState::Reversed;
                save_move(store, id, &m)?;
                continue;
            }
            if source.is_some() || target.as_ref() != Some(&m.node) {
                return Err(format!(
                    "路径 {} 存在后续修改或对象身份不一致；已保留当前位置及私有备份",
                    m.from.path
                ));
            }
            m.state = MoveState::Reversing;
            save_move(store, id, &m)?;
            backend.move_node(&m.to, &m.from, &m.node, &j.format, MovePurpose::Compensate)?;
            if backend.inspect(&m.from, &j.format)?.as_ref() != Some(&m.node) {
                return Err("补偿移动时出现并发编辑，已停止后续补偿".into());
            }
            m.state = MoveState::Reversed;
            save_move(store, id, &m)?;
        }
        let saved = mutate(store, id, |i| {
            i.phase = Phase::Failed;
            i.detail =
                Some("文件与索引已按持久步骤补偿，原生分支未发布；私有事务资料保留供审计。".into());
            Ok(())
        })?;
        backend.finish_barrier(store, id)?;
        let _ = saved;
        acknowledge_compensation(store, id)
    })();
    if let Err(error) = &result {
        let _ = mutate(store, id, |i| {
            i.phase = Phase::RecoveryRequired;
            i.detail = Some(error.clone());
            Ok(())
        });
    }
    result
}

fn acknowledge_compensation(store: &HostStore, id: &str) -> Result<Intent, String> {
    mutate(store, id, |intent| {
        if intent.phase != Phase::Failed || intent.files.is_none() {
            return Err("文件救援尚未补偿完成，不能确认解除保护".into());
        }
        intent.compensated = true;
        Ok(())
    })
}

#[cfg(test)]
pub(super) fn injected(
    store: &HostStore,
    id: &str,
    hook: impl FnMut(&str, &Backend) -> Result<(), String>,
) -> Result<Intent, String> {
    apply_with_hook(store, id, hook)
}

#[cfg(test)]
#[path = "transaction_tests.rs"]
mod tests;
