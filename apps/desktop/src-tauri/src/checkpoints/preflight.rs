//! Read-only filesystem preconditions for coordinated restore. A clean report
//! is not permission to write: the coordinator must still own the worktree,
//! verify native context, capture rescue state and recheck each mutation.
#[cfg(not(any(unix, windows)))]
use super::git::safe_read;
use super::git::{digest_index, index_bytes, oid, valid_path, Git};
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub path: Option<String>,
    pub kind: String,
    pub reason: String,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub file_ready: bool,
    pub conversation_ready: bool,
    pub conversation_reason: Option<String>,
    pub conflicts: Vec<Conflict>,
    pub changed_files: usize,
    pub index_changed: bool,
    pub fingerprint: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Operation {
    pub path: String,
    pub before: Option<Entry>,
    pub after: Option<Entry>,
}
#[derive(Debug)]
pub(super) struct Plan {
    pub before_id: String,
    pub after_id: String,
    pub before: Manifest,
    pub after: Manifest,
    pub operations: Vec<Operation>,
    pub report: Report,
}
fn conflict(path: Option<&str>, kind: &str, reason: &str) -> Conflict {
    Conflict {
        path: path.map(str::to_owned),
        kind: kind.into(),
        reason: reason.into(),
    }
}
fn valid_oid(format: &str, value: &str) -> bool {
    value.len() == if format == "sha256" { 64 } else { 40 }
        && value.bytes().all(|b| b.is_ascii_hexdigit())
}
fn validate(m: &Manifest) -> Result<(), String> {
    if m.version != 1
        || !["sha1", "sha256"].contains(&m.format.as_str())
        || !Path::new(&m.root).is_absolute()
        || !Path::new(&m.git_dir).is_absolute()
        || !Path::new(&m.common_dir).is_absolute()
        || m.entries.len() > MAX_FILES
    {
        return Err("检查点清单版本、路径或文件数量无效".into());
    }
    let index = m
        .index
        .as_ref()
        .map(|s| STANDARD.decode(s).map_err(failure))
        .transpose()?;
    if index.as_ref().is_some_and(|v| v.len() as u64 > MAX_INDEX)
        || digest_index(&index) != m.index_digest
    {
        return Err("检查点原始索引完整性校验失败".into());
    }
    let mut names = BTreeMap::new();
    let mut total = 0u64;
    for entry in &m.entries {
        valid_path(&entry.path)?;
        total = total.checked_add(entry.size).ok_or("检查点大小溢出")?;
        if entry.size > MAX_FILE
            || total > MAX_TOTAL
            || !valid_oid(&m.format, &entry.oid)
            || !["100644", "100755", "120000"].contains(&entry.mode.as_str())
            || names.insert(entry.path.as_str(), entry).is_some()
        {
            return Err("检查点条目重复、类型无效或超过保存上限".into());
        }
    }
    for path in names.keys() {
        for (i, _) in path.match_indices('/') {
            if names.contains_key(&path[..i]) {
                return Err("检查点中的文件路径与父目录冲突".into());
            }
        }
    }
    Ok(())
}

enum Actual {
    Missing,
    File(Entry),
    Directory,
    Blocked(String),
}
#[cfg(not(any(unix, windows)))]
fn actual(root: &Path, path: &str, format: &str) -> Result<Actual, String> {
    valid_path(path)?;
    // Do not follow a parent symlink. A planned ancestor file -> directory
    // transition is represented as Blocked and considered by the planner.
    for (i, _) in path.match_indices('/') {
        let parent = &path[..i];
        match fs::symlink_metadata(root.join(parent)) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Ok(Actual::Blocked(parent.into())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Actual::Missing),
            Err(_) => return Err("当前文件父目录无法安全读取".into()),
        }
    }
    let metadata = match fs::symlink_metadata(root.join(path)) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Actual::Missing),
        Err(_) => return Err("当前文件无法安全读取".into()),
    };
    if metadata.is_dir() {
        return Ok(Actual::Directory);
    }
    let (mode, bytes) = if metadata.file_type().is_symlink() {
        let target = fs::read_link(root.join(path)).map_err(failure)?;
        #[cfg(unix)]
        let bytes = {
            use std::os::unix::ffi::OsStrExt;
            target.as_os_str().as_bytes().to_vec()
        };
        #[cfg(not(unix))]
        let bytes = target
            .to_str()
            .ok_or("符号链接目标编码无法安全读取")?
            .as_bytes()
            .to_vec();
        ("120000", bytes)
    } else if metadata.is_file() {
        #[cfg(unix)]
        let executable = {
            use std::os::unix::fs::PermissionsExt;
            metadata.permissions().mode() & 0o111 != 0
        };
        #[cfg(not(unix))]
        let executable = false;
        (
            if executable { "100755" } else { "100644" },
            safe_read(root, path)?,
        )
    } else {
        return Err("恢复路径出现特殊文件，不能覆盖".into());
    };
    if bytes.len() as u64 > MAX_FILE {
        return Err("当前文件超过安全读取上限".into());
    }
    Ok(Actual::File(Entry {
        path: path.into(),
        mode: mode.into(),
        oid: oid(format, &bytes),
        size: bytes.len() as u64,
    }))
}

#[cfg(windows)]
fn actual(root: &Path, path: &str, format: &str) -> Result<Actual, String> {
    use super::windows::{Anchor, Kind, Lookup};
    valid_path(path)?;
    match Anchor::open(root)?.lookup(path)? {
        Lookup::Missing => Ok(Actual::Missing),
        Lookup::Blocked(path) => Ok(Actual::Blocked(path)),
        Lookup::Found(node) if node.kind == Kind::Directory => Ok(Actual::Directory),
        Lookup::Found(node) => {
            let bytes = node.read(MAX_FILE)?;
            Ok(Actual::File(Entry {
                path: path.into(),
                mode: "100644".into(),
                oid: oid(format, &bytes),
                size: bytes.len() as u64,
            }))
        }
    }
}

#[cfg(unix)]
fn open_directory(root: &Path, path: &str) -> Result<fs::File, String> {
    use std::os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::OpenOptionsExt,
    };
    let mut directory = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root)
        .map_err(failure)?;
    if path.is_empty() {
        return Ok(directory);
    }
    valid_path(path)?;
    for component in path.split('/') {
        let name = std::ffi::CString::new(component).map_err(failure)?;
        let fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err("目录在检查期间改变或包含符号链接，未跟随外部路径".into());
        }
        directory = unsafe { fs::File::from_raw_fd(fd) };
    }
    Ok(directory)
}

#[cfg(unix)]
fn actual(root: &Path, path: &str, format: &str) -> Result<Actual, String> {
    use std::{
        io::Read,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::fs::OpenOptionsExt,
        },
    };
    valid_path(path)?;
    let mut parent = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root)
        .map_err(failure)?;
    let parts = path.split('/').collect::<Vec<_>>();
    for (i, part) in parts.iter().enumerate() {
        let name = std::ffi::CString::new(*part).map_err(failure)?;
        let mut info = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe {
            libc::fstatat(
                parent.as_raw_fd(),
                name.as_ptr(),
                info.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } < 0
        {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::NotFound {
                return Ok(Actual::Missing);
            }
            return Err("文件或父目录在检查期间改变，无法安全读取".into());
        }
        let info = unsafe { info.assume_init() };
        let kind = info.st_mode & libc::S_IFMT;
        if i + 1 < parts.len() {
            if kind != libc::S_IFDIR {
                return Ok(Actual::Blocked(parts[..=i].join("/")));
            }
            let fd = unsafe {
                libc::openat(
                    parent.as_raw_fd(),
                    name.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return Err("父目录在检查期间改变，未跟随符号链接".into());
            }
            parent = unsafe { fs::File::from_raw_fd(fd) };
            continue;
        }
        if kind == libc::S_IFDIR {
            return Ok(Actual::Directory);
        }
        let (mode, bytes) = if kind == libc::S_IFLNK {
            let capacity = (info.st_size.max(0) as usize)
                .saturating_add(1)
                .clamp(256, MAX_FILE as usize + 1);
            let mut bytes = vec![0u8; capacity];
            let len = unsafe {
                libc::readlinkat(
                    parent.as_raw_fd(),
                    name.as_ptr(),
                    bytes.as_mut_ptr().cast(),
                    bytes.len(),
                )
            };
            if len < 0 || len as usize == bytes.len() || len as u64 > MAX_FILE {
                return Err("符号链接在检查期间改变或超过上限".into());
            }
            bytes.truncate(len as usize);
            ("120000", bytes)
        } else if kind == libc::S_IFREG {
            let fd = unsafe {
                libc::openat(
                    parent.as_raw_fd(),
                    name.as_ptr(),
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                )
            };
            if fd < 0 {
                return Err("文件在检查期间改变，未跟随符号链接".into());
            }
            let file = unsafe { fs::File::from_raw_fd(fd) };
            let metadata = file.metadata().map_err(failure)?;
            if !metadata.is_file() {
                return Err("当前路径已变为特殊文件".into());
            }
            let mut bytes = vec![];
            file.take(MAX_FILE + 1)
                .read_to_end(&mut bytes)
                .map_err(failure)?;
            if bytes.len() as u64 > MAX_FILE {
                return Err("当前文件超过安全读取上限".into());
            }
            (
                if info.st_mode & 0o111 != 0 {
                    "100755"
                } else {
                    "100644"
                },
                bytes,
            )
        } else {
            return Err("恢复路径出现特殊文件，不能覆盖".into());
        };
        return Ok(Actual::File(Entry {
            path: path.into(),
            mode: mode.into(),
            oid: oid(format, &bytes),
            size: bytes.len() as u64,
        }));
    }
    Err("恢复文件路径无效".into())
}

#[cfg(unix)]
fn directory_entries(root: &Path, path: &str) -> Result<Vec<(String, bool)>, String> {
    use std::os::fd::IntoRawFd;
    let directory = open_directory(root, path)?;
    let fd = directory.into_raw_fd();
    let stream = unsafe { libc::fdopendir(fd) };
    if stream.is_null() {
        unsafe { libc::close(fd) };
        return Err("无法读取恢复目录".into());
    }
    struct Directory(*mut libc::DIR);
    impl Drop for Directory {
        fn drop(&mut self) {
            unsafe { libc::closedir(self.0) };
        }
    }
    let stream = Directory(stream);
    let mut entries = vec![];
    loop {
        // readdir uses errno to distinguish EOF from failure.
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        unsafe {
            *libc::__error() = 0;
        }
        #[cfg(target_os = "linux")]
        unsafe {
            *libc::__errno_location() = 0;
        }
        let entry = unsafe { libc::readdir(stream.0) };
        if entry.is_null() {
            if std::io::Error::last_os_error().raw_os_error().unwrap_or(0) != 0 {
                return Err("读取恢复目录时发生变化或 I/O 错误".into());
            }
            break;
        }
        let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };
        if name.to_bytes() == b"." || name.to_bytes() == b".." {
            continue;
        }
        let mut info = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe {
            libc::fstatat(
                libc::dirfd(stream.0),
                name.as_ptr(),
                info.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } < 0
        {
            return Err("恢复目录内容在检查期间变化".into());
        }
        let info = unsafe { info.assume_init() };
        let name = name
            .to_str()
            .map_err(|_| "目录存在无法安全恢复的非 UTF-8 文件名")?
            .to_string();
        entries.push((name, info.st_mode & libc::S_IFMT == libc::S_IFDIR));
        if entries.len() > MAX_FILES {
            return Err("目录条目超过安全检查上限".into());
        }
    }
    entries.sort();
    Ok(entries)
}
#[cfg(windows)]
fn directory_entries(root: &Path, path: &str) -> Result<Vec<(String, bool)>, String> {
    use super::windows::{Anchor, Lookup};
    valid_path(path)?;
    match Anchor::open(root)?.lookup(path)? {
        Lookup::Found(node) => node.entries(),
        _ => Err("Windows 恢复目录在检查期间变化".into()),
    }
}
#[cfg(not(any(unix, windows)))]
fn directory_entries(root: &Path, path: &str) -> Result<Vec<(String, bool)>, String> {
    let directory = fs::canonicalize(root.join(path)).map_err(failure)?;
    if !directory.starts_with(root) {
        return Err("目录超出原工作区边界".into());
    }
    let mut result = vec![];
    for entry in fs::read_dir(directory).map_err(failure)? {
        let entry = entry.map_err(failure)?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "目录文件名无法安全读取")?;
        result.push((name, entry.file_type().map_err(failure)?.is_dir()));
        if result.len() > MAX_FILES {
            return Err("目录条目超过安全检查上限".into());
        }
    }
    result.sort();
    Ok(result)
}

/// Inspect actual directory contents, including ignored files which do not
/// appear in Git ls-files or in the rescue manifest. Never remove such bytes.
fn directory_collisions(
    root: &Path,
    path: &str,
    operations: &BTreeMap<&str, &Operation>,
    deadline: Instant,
) -> Result<Vec<Conflict>, String> {
    let mut pending = vec![path.to_string()];
    let mut visited = 0usize;
    let mut conflicts = vec![];
    while let Some(directory) = pending.pop() {
        if Instant::now() >= deadline {
            return Err("恢复目录检查超时，文件尚未改变".into());
        }
        for (name, is_directory) in directory_entries(root, &directory)? {
            visited += 1;
            if visited > MAX_FILES {
                return Err("恢复目录内容超过安全检查上限".into());
            }
            let child = format!("{directory}/{name}");
            valid_path(&child)?;
            if is_directory {
                pending.push(child);
                continue;
            }
            if !operations
                .get(child.as_str())
                .is_some_and(|op| op.before.is_none() && op.after.is_some())
            {
                conflicts.push(conflict(
                    Some(&child),
                    "directoryCollision",
                    "此目录中存在未纳入本轮变更的文件，包含忽略文件时也不能覆盖。",
                ));
            }
        }
    }
    Ok(conflicts)
}

fn verify_saved(git: &Git, record: &Checkpoint, manifest: &Manifest) -> Result<(), String> {
    let commit = record
        .commit
        .as_deref()
        .filter(|v| valid_oid(&manifest.format, v))
        .ok_or("检查点缺少有效的 Git 对象标识")?;
    let reference = record
        .reference
        .as_deref()
        .filter(|v| {
            v.strip_prefix("refs/lumo/checkpoints/").is_some_and(|s| {
                s.bytes()
                    .all(|b| b.is_ascii_hexdigit() || b == b'/' || b == b'-')
            }) && v.ends_with(&format!("/{}", record.id))
        })
        .ok_or("检查点缺少有效的隐藏引用")?;
    if git.text(&["rev-parse", "--verify", reference])? != commit {
        return Err("检查点隐藏引用已改变或不可用".into());
    }
    let bytes = serde_json::to_vec(manifest).map_err(failure)?;
    if git.text(&["rev-parse", "--verify", &format!("{commit}:manifest.json")])?
        != oid(&manifest.format, &bytes)
    {
        return Err("检查点清单与已保存 Git 对象不一致".into());
    }
    Ok(())
}

#[allow(dead_code)]
pub(super) fn inspect(store: &HostStore, session: &str, run: &str) -> Result<Plan, String> {
    let before = get_phase(store, run, session, "before")?.ok_or("缺少执行前检查点")?;
    let after = get_phase(store, run, session, "after")?.ok_or("缺少执行后检查点")?;
    if before.state != "captured" || after.state != "captured" {
        return Err("此任务没有完整的执行前后检查点".into());
    }
    let a = manifest(store, &before.id, session)?;
    let b = manifest(store, &after.id, session)?;
    validate(&a)?;
    validate(&b)?;
    if a.root != b.root
        || a.git_dir != b.git_dir
        || a.common_dir != b.common_dir
        || a.format != b.format
    {
        return Err("任务期间仓库或 worktree 身份发生变化，不能恢复".into());
    }
    let root = fs::canonicalize(&a.root).map_err(|_| "原工作区已移动或不可用")?;
    if root != PathBuf::from(&a.root) {
        return Err("原工作区路径已被符号链接替换".into());
    }
    let deadline = Instant::now() + TIME_LIMIT;
    let git = Git {
        cwd: root.clone(),
        deadline,
    };
    let (actual_git, actual_common, format) = git.repository_identity()?;
    if actual_git != PathBuf::from(&a.git_dir)
        || actual_common != PathBuf::from(&a.common_dir)
        || format != a.format
    {
        return Err("原 Git 仓库或 worktree 已被替换".into());
    }
    verify_saved(&git, &before, &a)?;
    verify_saved(&git, &after, &b)?;
    let old = a
        .entries
        .iter()
        .map(|e| (&*e.path, e))
        .collect::<BTreeMap<_, _>>();
    let new = b
        .entries
        .iter()
        .map(|e| (&*e.path, e))
        .collect::<BTreeMap<_, _>>();
    let names = old
        .keys()
        .chain(new.keys())
        .copied()
        .collect::<std::collections::BTreeSet<_>>();
    let operations = names
        .into_iter()
        .filter_map(|path| {
            let before = old.get(path).copied();
            let after = new.get(path).copied();
            (before != after).then(|| Operation {
                path: path.into(),
                before: before.cloned(),
                after: after.cloned(),
            })
        })
        .collect::<Vec<_>>();
    let by_path = operations
        .iter()
        .map(|op| (&*op.path, op))
        .collect::<BTreeMap<_, _>>();
    let mut conflicts = vec![];
    if a.head != b.head || a.branch != b.branch {
        conflicts.push(conflict(
            None,
            "taskChangedHead",
            "本轮执行改变了 Git 提交或分支；不能仅恢复文件而保留不一致的提交状态。",
        ));
    }
    if git.text(&["rev-parse", "--verify", "HEAD"]).ok() != b.head
        || git.text(&["symbolic-ref", "-q", "HEAD"]).ok() != b.branch
    {
        conflicts.push(conflict(
            None,
            "headChanged",
            "当前提交或分支与任务结束时不同，请先处理后续 Git 操作。",
        ));
    }
    let index_path = actual_git.join("index");
    if actual_git.join("index.lock").exists() {
        conflicts.push(conflict(None, "indexBusy", "Git 索引正在被其他操作占用。"));
    }
    let index = index_bytes(&index_path)?;
    if digest_index(&index) != b.index_digest {
        conflicts.push(conflict(
            None,
            "indexChanged",
            "任务结束后 Git 暂存区发生变化，不能覆盖新的暂存内容。",
        ));
    }
    for op in &operations {
        if Instant::now() >= deadline {
            return Err("恢复文件检查超时，文件尚未改变".into());
        }
        let current = actual(&root, &op.path, &a.format)?;
        let same = match (&op.after, current) {
            (Some(expected), Actual::File(current)) => expected == &current,
            (None, Actual::Missing) => true,
            (None, Actual::Blocked(parent)) => by_path
                .get(parent.as_str())
                .is_some_and(|op| op.before.is_none() && op.after.is_some()),
            (None, Actual::Directory) if op.before.is_some() => {
                conflicts.extend(directory_collisions(&root, &op.path, &by_path, deadline)?);
                true
            }
            _ => false,
        };
        if !same {
            conflicts.push(conflict(
                Some(&op.path),
                "fileChanged",
                "当前内容、类型或权限与任务结束时不同，已保留后续编辑。",
            ));
        }
    }
    // Detect index/checkout changes during the read-only scan as well.
    if index_bytes(&index_path)? != index
        || git.text(&["rev-parse", "--verify", "HEAD"]).ok() != b.head
        || git.text(&["symbolic-ref", "-q", "HEAD"]).ok() != b.branch
    {
        if !conflicts
            .iter()
            .any(|c| c.kind == "indexChanged" || c.kind == "headChanged")
        {
            conflicts.push(conflict(
                None,
                "concurrentGitChange",
                "检查过程中 Git 索引或分支发生变化，请稍后重新检查。",
            ));
        }
    }
    let fingerprint = crate::host_store::fingerprint(
        &json!({"run":run,"session":session,"before":before.id,"after":after.id,"operations":operations,"index":b.index_digest,"head":b.head,"branch":b.branch,"conflicts":conflicts}),
    );
    let report = Report {
        file_ready: conflicts.is_empty(),
        conversation_ready: false,
        conversation_reason: None,
        changed_files: operations.len(),
        index_changed: a.index_digest != b.index_digest,
        conflicts,
        fingerprint,
    };
    Ok(Plan {
        before_id: before.id,
        after_id: after.id,
        before: a,
        after: b,
        operations,
        report,
    })
}

#[tauri::command]
pub async fn task_checkpoint_preflight(
    state: tauri::State<'_, crate::Hub>,
    session_id: String,
    run_id: String,
) -> Result<Report, String> {
    let _save = state.save_lock.lock().await;
    let store = state.host.clone();
    let file = state.file.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut report = inspect(&store, &session_id, &run_id)?.report;
        let conversation = (|| {
            let snapshot = crate::host_snapshot::load(&file, &store)?;
            let plan = inspect(&store, &session_id, &run_id)?;
            super::restore::coordinator::eligible(
                &store,
                &snapshot,
                &session_id,
                &run_id,
                &plan.after.root,
            )
        })();
        match conversation {
            Ok(_) => report.conversation_ready = true,
            Err(reason) => report.conversation_reason = Some(reason),
        }
        Ok(report)
    })
    .await
    .map_err(failure)?
}
