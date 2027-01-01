//! Bounded Git object capture. Real index, branches and files are read only.
mod publish;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
mod windows_tree;
use super::{
    failure, Entry, Manifest, MAX_FILE, MAX_FILES, MAX_INDEX, MAX_OUTPUT, MAX_TOTAL, TIME_LIMIT,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::Instant,
};
const TIMEOUT: &str = "检查点保存超时，工作区未被修改";
pub(super) struct Git {
    pub(super) cwd: PathBuf,
    pub(super) deadline: Instant,
}
impl Git {
    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = crate::git_worktree::command();
        // Ambient Git variables can redirect a capture into a different repo
        // or index. Disable optional index refresh and replacement objects.
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_COMMON_DIR",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            "GIT_NAMESPACE",
            "GIT_CONFIG_COUNT",
            "GIT_CONFIG_PARAMETERS",
        ] {
            cmd.env_remove(key);
        }
        cmd.env("GIT_AUTHOR_NAME", "Lumo Checkpoints")
            .env("GIT_AUTHOR_EMAIL", "checkpoints@local.invalid")
            .env("GIT_COMMITTER_NAME", "Lumo Checkpoints")
            .env("GIT_COMMITTER_EMAIL", "checkpoints@local.invalid");
        cmd.env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.untrackedCache=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(args)
            .current_dir(&self.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        cmd
    }
    pub(super) fn output(&self, args: &[&str], input: &[u8]) -> Result<Vec<u8>, String> {
        self.output_limited(args, input, MAX_OUTPUT)
    }
    pub(super) fn output_limited(
        &self,
        args: &[&str],
        input: &[u8],
        limit: u64,
    ) -> Result<Vec<u8>, String> {
        self.output_inner(args, input, limit, false)
    }
    fn output_inner(
        &self,
        args: &[&str],
        input: &[u8],
        limit: u64,
        allow_absent: bool,
    ) -> Result<Vec<u8>, String> {
        if Instant::now() >= self.deadline {
            return Err(TIMEOUT.into());
        }
        #[cfg(windows)]
        let (mut child, mut job) = windows::spawn(self.command(args))?;
        #[cfg(not(windows))]
        let mut child = self
            .command(args)
            .spawn()
            .map_err(|_| "无法启动 Git 保存检查点")?;
        let mut stdin = child.stdin.take().ok_or("Git 输入不可用")?;
        let bytes = input.to_vec();
        #[cfg(windows)]
        let input_guard = job.watch_pipe(&stdin);
        let writer = std::thread::spawn(move || {
            #[cfg(windows)]
            let _guard = input_guard;
            stdin.write_all(&bytes)
        });
        let output = child.stdout.take().ok_or("Git 输出不可用")?;
        #[cfg(windows)]
        let output_guard = job.watch_pipe(&output);
        let reader = std::thread::spawn(move || {
            #[cfg(windows)]
            let _guard = output_guard;
            let mut result = vec![];
            output
                .take(limit + 1)
                .read_to_end(&mut result)
                .map(|_| result)
        });
        #[cfg(windows)]
        let status = job.wait(&mut child, &writer, &reader, self.deadline);
        #[cfg(not(windows))]
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Err(_) => break Err("无法读取 Git 检查点进程".to_string()),
                Ok(None) if Instant::now() >= self.deadline => break Err(TIMEOUT.to_string()),
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(2)),
            }
        };
        if status.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        // A timed-out launcher can leave descendants holding a pipe. Never
        // let an unbounded join consume the time reserved for confirmation.
        let status = status?;
        let write = writer.join().map_err(|_| "Git 输入线程退出")?;
        let data = reader
            .join()
            .map_err(|_| "Git 输出线程退出")?
            .map_err(failure)?;
        if data.len() as u64 > limit {
            return Err("检查点文件列表超过处理上限".into());
        }
        if (!status.success() && !(allow_absent && status.code() == Some(1))) || write.is_err() {
            return Err("Git 无法完成检查点操作；请检查仓库状态、对象完整性和磁盘空间".into());
        }
        Ok(data)
    }
    pub(super) fn optional_text(&self, args: &[&str]) -> Result<Option<String>, String> {
        let bytes = self.output_inner(args, &[], MAX_OUTPUT, true)?;
        let text = String::from_utf8(bytes).map_err(failure)?;
        let text = text.trim_end_matches(['\r', '\n']);
        Ok((!text.is_empty()).then(|| text.to_owned()))
    }
    pub(super) fn text(&self, args: &[&str]) -> Result<String, String> {
        let bytes = self.output(args, &[])?;
        String::from_utf8(bytes)
            .map(|s| s.trim_end_matches(['\r', '\n']).to_string())
            .map_err(|_| "仓库路径不是有效的 UTF-8，未创建不完整检查点".into())
    }
    // A restore reads both manifests and rechecks the repository at each
    // transaction boundary. Keep those checks independent, but obtain the
    // three fields in a single process, as snapshot() does.
    pub(super) fn repository_identity(&self) -> Result<(PathBuf, PathBuf, String), String> {
        let fields = self.text(&[
            "rev-parse",
            "--path-format=absolute",
            "--absolute-git-dir",
            "--git-common-dir",
            "--show-object-format",
        ])?;
        let fields = fields.lines().collect::<Vec<_>>();
        let [git, common, format] = fields.as_slice() else {
            return Err("无法确认 Git 仓库目录和对象格式".into());
        };
        if !Path::new(git).is_absolute() || !Path::new(common).is_absolute() {
            return Err("Git 未返回绝对仓库路径".into());
        }
        Ok((
            fs::canonicalize(git).map_err(failure)?,
            fs::canonicalize(common).map_err(failure)?,
            (*format).to_owned(),
        ))
    }
    fn blob(&self, bytes: &[u8]) -> Result<String, String> {
        String::from_utf8(self.output(&["hash-object", "-w", "--stdin", "--no-filters"], bytes)?)
            .map(|s| s.trim().into())
            .map_err(failure)
    }
}
fn str_path(path: &Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "文件路径不是有效的 UTF-8，未创建不完整检查点".into())
}
pub(super) fn valid_path(path: &str) -> Result<(), String> {
    #[cfg(windows)]
    super::windows::valid_path(path)?;
    if path.is_empty()
        || path.contains('\0')
        || path.contains('\\')
        || Path::new(path)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        || path.split('/').any(|part| {
            part.is_empty() || part == "." || part == ".." || part.eq_ignore_ascii_case(".git")
        })
    {
        return Err("仓库包含不支持安全恢复的路径，未创建不完整检查点".into());
    }
    Ok(())
}
fn read_from(file: fs::File, max: u64) -> Result<Vec<u8>, String> {
    if !file.metadata().map_err(failure)?.is_file() {
        return Err("工作区包含特殊文件，未创建不完整检查点".into());
    }
    let mut bytes = vec![];
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(failure)?;
    if bytes.len() as u64 > max {
        return Err("单个检查点文件超过 16 MiB；任务可继续，但本轮不能安全回退".into());
    }
    Ok(bytes)
}
#[cfg(not(windows))]
pub(super) fn read_bounded(path: &Path, max: u64) -> Result<Vec<u8>, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options
        .open(path)
        .map_err(|_| "文件在保存检查点时变化或不可读")?;
    read_from(file, max)
}
#[cfg(unix)]
pub(super) fn safe_read(root: &Path, path: &str) -> Result<Vec<u8>, String> {
    use std::os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::OpenOptionsExt,
    };
    let mut parent = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(root)
        .map_err(failure)?;
    let parts = path.split('/').collect::<Vec<_>>();
    for (i, part) in parts.iter().enumerate() {
        let name = std::ffi::CString::new(*part).map_err(failure)?;
        let directory = i + 1 < parts.len();
        let flags = libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_CLOEXEC
            | if directory {
                libc::O_DIRECTORY
            } else {
                libc::O_NONBLOCK
            };
        let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err("文件或父目录在保存检查点时发生变化，未跟随符号链接".into());
        }
        let file = unsafe { fs::File::from_raw_fd(fd) };
        if !directory {
            return read_from(file, MAX_FILE);
        }
        parent = file;
    }
    Err("检查点文件路径无效".into())
}
#[cfg(windows)]
pub(super) fn read_bounded(path: &Path, max: u64) -> Result<Vec<u8>, String> {
    use super::windows::{Anchor, Lookup};
    let parent = path.parent().ok_or("Windows 检查点文件缺少父目录")?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("Windows 检查点文件名称无效")?;
    match Anchor::open(parent)?.lookup(name)? {
        Lookup::Found(node) => node.read(max),
        _ => Err("Windows 检查点文件不存在或父目录已经改变".into()),
    }
}
#[cfg(windows)]
pub(super) fn safe_read(root: &Path, path: &str) -> Result<Vec<u8>, String> {
    use super::windows::{Anchor, Lookup};
    valid_path(path)?;
    match Anchor::open(root)?.lookup(path)? {
        Lookup::Found(node) => node.read(MAX_FILE),
        _ => Err("Windows 检查点文件不存在或父目录已经改变".into()),
    }
}
#[cfg(not(any(unix, windows)))]
pub(super) fn safe_read(root: &Path, path: &str) -> Result<Vec<u8>, String> {
    let file = root.join(path);
    let resolved = fs::canonicalize(&file).map_err(failure)?;
    if !resolved.starts_with(root) {
        return Err("文件超出工作区边界".into());
    }
    read_bounded(&file, MAX_FILE)
}
pub(super) fn index_bytes(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(failure(e)),
        Ok(meta) if meta.is_file() && meta.len() <= MAX_INDEX => {
            read_bounded(path, MAX_INDEX).map(Some)
        }
        _ => Err("Git 索引无效或超过检查点保存上限".into()),
    }
}
pub(super) fn digest_index(index: &Option<Vec<u8>>) -> String {
    match index {
        Some(bytes) => format!("present:{:x}", Sha256::digest(bytes)),
        None => "absent".into(),
    }
}
pub(super) fn oid(format: &str, bytes: &[u8]) -> String {
    let header = format!("blob {}\0", bytes.len());
    if format == "sha256" {
        let mut hash = Sha256::new();
        hash.update(header.as_bytes());
        hash.update(bytes);
        format!("{:x}", hash.finalize())
    } else {
        let mut hash = sha1::Sha1::new();
        hash.update(header.as_bytes());
        hash.update(bytes);
        format!("{:x}", hash.finalize())
    }
}
#[cfg(windows)]
fn local_batches(git: &Git) -> bool {
    // Probe the effective config, including includes, without reading values.
    // The marker requires explicit success even when no promisor keys exist.
    // Older Git without --no-lazy-fetch falls back to one ordinary query.
    const KEYS: &str = r"^(lumo\.checkpointprobe|extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$";
    git.output_limited(
        &[
            "--no-lazy-fetch",
            "-c",
            "lumo.checkpointprobe=1",
            "config",
            "--name-only",
            "--get-regexp",
            KEYS,
        ],
        &[],
        64,
    )
    .is_ok_and(|names| names.trim_ascii() == b"lumo.checkpointprobe")
}
#[cfg(windows)]
fn parallel_blob_checks(git: &Git, count: usize) -> bool {
    count >= 2048 && local_batches(git)
}

// When a level contains many loose Git objects, process only independent
// siblings together. The next level must still wait for every child OID.
#[cfg(windows)]
fn split_batch<'a, T: Sync, U: Send>(
    items: &'a [T],
    limit: usize,
    run: impl Fn(&'a [T]) -> Result<Vec<U>, String> + Sync,
) -> Result<Vec<U>, String> {
    // Leave headroom for the desktop and the agent. These bounded Git
    // queries mostly wait for loose-object reads on Windows.
    let workers = std::thread::available_parallelism()
        .map_or(1, |n| (n.get() * 2 / 3).max(1))
        .min(limit);
    if workers <= 1 {
        return run(items);
    }
    let run = &run;
    std::thread::scope(|scope| {
        let workers = items
            .chunks(items.len().div_ceil(workers).max(1))
            .map(|part| {
                std::thread::Builder::new()
                    .spawn_scoped(scope, move || run(part))
                    .map_err(failure)
            })
            .collect::<Vec<_>>();
        // Reap every worker before propagating errors, preserving input order.
        let results = workers
            .into_iter()
            .map(|worker| {
                worker.and_then(|handle| {
                    handle
                        .join()
                        .map_err(|_| "检查点对象处理线程退出".to_string())?
                })
            })
            .collect::<Vec<_>>();
        let mut output = Vec::new();
        for result in results {
            output.extend(result?);
        }
        Ok(output)
    })
}
fn check_blobs<'a>(
    git: &Git,
    pending: &'a [(Entry, Vec<u8>)],
    local_only: bool,
) -> Result<Vec<(&'a Entry, &'a [u8])>, String> {
    let check = pending
        .iter()
        .map(|(entry, _)| format!("{}\n", entry.oid))
        .collect::<String>();
    let known = if local_only {
        // Even a SHA-256 name, type, u64 size and CRLF fit in 96 bytes.
        git.output_limited(
            &["--no-lazy-fetch", "cat-file", "--batch-check", "--buffer"],
            check.as_bytes(),
            96 * pending.len() as u64,
        )?
    } else {
        git.output(&["cat-file", "--batch-check"], check.as_bytes())?
    };
    let known = String::from_utf8(known).map_err(failure)?;
    let lines = known.lines().collect::<Vec<_>>();
    if lines.len() != pending.len() {
        return Err("检查点对象查询不完整".into());
    }
    lines
        .iter()
        .zip(pending)
        .filter_map(|(line, (entry, bytes))| {
            let fields = line.split(' ').collect::<Vec<_>>();
            if fields.get(1) == Some(&"missing")
                && (!local_only || (fields.len() == 2 && fields[0] == entry.oid))
            {
                Some(Ok((entry, bytes.as_slice())))
            } else if fields.len() == 3
                && fields[0] == entry.oid
                && fields[1] == "blob"
                && fields[2].parse::<u64>().ok() == Some(entry.size)
            {
                None
            } else {
                Some(Err("检查点对象损坏或类型不匹配".to_string()))
            }
        })
        .collect()
}
#[cfg(windows)]
fn serial_bulk_capture(git: &Git, count: usize) -> bool {
    // A fresh checkout can have many untracked files. Keep the existing
    // parallelism threshold, even for a full thousand-file capture.
    (1000..2048).contains(&count) && local_batches(git)
}
#[cfg(windows)]
fn bulk_deadline(initial: Instant, now: Instant) -> Instant {
    // A cold 2,400-file checkout can spend over two seconds on loose
    // object headers alone. Only completed work earns time for the next
    // batch. Cap the whole capture at five seconds from the original
    // start, and each query or finalization phase at the normal two.
    (initial + std::time::Duration::from_secs(3)).min(now + TIME_LIMIT)
}
fn store_blobs(
    git: &Git,
    pending: &[(Entry, Vec<u8>)],
    keep_batch: bool,
) -> Result<Instant, String> {
    #[cfg(windows)]
    let (missing, deadline) = if parallel_blob_checks(git, pending.len()) {
        // Only reach this path after a full first pass and a successful
        // local-only probe, both within the original capture budget.
        if Instant::now() >= git.deadline {
            return Err("检查点保存超时，工作区未被修改".into());
        }
        let missing = split_batch(pending, 10, |part| {
            // Split long queries over cold loose objects into at most two
            // calls per worker, sharing the same absolute deadline. Check
            // every chunk before importing any missing bytes.
            let mut missing = Vec::new();
            for chunk in part.chunks(part.len().div_ceil(2).max(128)) {
                let query = Git {
                    cwd: git.cwd.clone(),
                    deadline: bulk_deadline(git.deadline, Instant::now()),
                };
                missing.extend(check_blobs(&query, chunk, true)?);
            }
            Ok(missing)
        })?;
        (missing, bulk_deadline(git.deadline, Instant::now()))
    } else if serial_bulk_capture(git, pending.len()) {
        if Instant::now() >= git.deadline {
            return Err("检查点保存超时，工作区未被修改".into());
        }
        let query = Git {
            cwd: git.cwd.clone(),
            deadline: bulk_deadline(git.deadline, Instant::now()),
        };
        let missing = check_blobs(&query, pending, true)?;
        (missing, bulk_deadline(git.deadline, Instant::now()))
    } else {
        (check_blobs(git, pending, false)?, git.deadline)
    };
    #[cfg(not(windows))]
    let (missing, deadline) = (check_blobs(git, pending, false)?, git.deadline);
    if missing.is_empty() {
        return Ok(deadline);
    }
    let git = Git {
        cwd: git.cwd.clone(),
        deadline,
    };
    // Only blob records are emitted: no commit, branch, tag, reset or file-path
    // commands. Length framing keeps arbitrary binary bytes out of the command
    // grammar; get-mark verifies Git's actual OID against our independent hash.
    // This avoids per-file spool writes/ACL checks and never asks Git to reopen
    // mutable worktree paths or execute clean filters.
    let mut input = Vec::new();
    let mut expected = Vec::with_capacity(missing.len());
    for (i, (entry, bytes)) in missing.iter().enumerate() {
        let mark = i + 1;
        input.extend(format!("blob\nmark :{mark}\ndata {}\n", bytes.len()).as_bytes());
        input.extend_from_slice(bytes);
        input.extend(format!("\nget-mark :{mark}\n").as_bytes());
        expected.push(entry.oid.as_str());
    }
    input.extend_from_slice(b"done\n");
    // Let Git count *distinct* objects in the new pack. A batch of repeated
    // file contents should still unpack as usual. Never change repo config.
    let args: &[&str] = if cfg!(windows) && keep_batch && missing.len() >= 64 {
        &[
            "-c",
            "fastimport.unpackLimit=63",
            "fast-import",
            "--quiet",
            "--done",
        ]
    } else {
        &["fast-import", "--quiet", "--done"]
    };
    let result = String::from_utf8(git.output(args, &input)?).map_err(failure)?;
    if result.lines().collect::<Vec<_>>() != expected {
        return Err("检查点对象校验失败".into());
    }
    Ok(deadline)
}
#[cfg(all(windows, test))]
mod blob_tests;

#[derive(Default)]
struct Tree {
    files: BTreeMap<String, (String, String)>,
    children: BTreeMap<String, Tree>,
}
struct TreeRecord<'a> {
    name: &'a str,
    parent: usize,
    input: Vec<u8>,
}
impl Tree {
    fn insert(&mut self, entry: &Entry) -> Result<(), String> {
        let mut tree = self;
        let mut parts = entry.path.split('/').peekable();
        while let Some(part) = parts.next() {
            if parts.peek().is_some() {
                if tree.files.contains_key(part) {
                    return Err("检查点路径同时是文件和目录".into());
                }
                tree = tree.children.entry(part.into()).or_default();
            } else {
                if tree.children.contains_key(part) {
                    return Err("检查点路径同时是文件和目录".into());
                }
                tree.files
                    .insert(part.into(), (entry.mode.clone(), entry.oid.clone()));
            }
        }
        Ok(())
    }
    fn write_level(
        git: &Git,
        level: &[TreeRecord<'_>],
        local_only: bool,
    ) -> Result<Vec<String>, String> {
        let mut input = Vec::new();
        for tree in level {
            input.extend_from_slice(&tree.input);
            input.push(0);
        }
        let bytes = if local_only {
            git.output_limited(
                &["--no-lazy-fetch", "mktree", "-z", "--batch"],
                &input,
                66 * level.len() as u64,
            )?
        } else {
            git.output(&["mktree", "-z", "--batch"], &input)?
        };
        let output = String::from_utf8(bytes).map_err(failure)?;
        let hashes = output.lines().map(str::to_owned).collect::<Vec<_>>();
        if hashes.len() != level.len()
            || (local_only
                && hashes.iter().any(|oid| {
                    !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|b| b.is_ascii_hexdigit())
                }))
        {
            return Err("Git 检查点文件树输出不完整".into());
        }
        Ok(hashes)
    }
    fn levels(&self) -> Vec<Vec<TreeRecord<'_>>> {
        let mut levels = Vec::new();
        self.collect_levels(&mut levels, 0, "", 0);
        levels
    }
    fn write(&self, git: &Git) -> Result<String, String> {
        let levels = self.levels();
        #[cfg(windows)]
        return windows_tree::Plan::new(levels).write(git);
        #[cfg(not(windows))]
        Self::write_levels(git, levels)
    }
    fn write_levels(git: &Git, mut levels: Vec<Vec<TreeRecord<'_>>>) -> Result<String, String> {
        #[cfg(windows)]
        let wide = levels.iter().any(|level| level.len() >= 128) && local_batches(git);
        // Split only between entire trees. Children are complete before
        // parents are built, and a narrow level still uses one invocation.
        while let Some(level) = levels.pop() {
            #[cfg(windows)]
            let hashes = if wide && level.len() >= 16 {
                let limit = if level.len() >= 128 { 8 } else { 4 };
                split_batch(&level, limit, |part| Self::write_level(git, part, true))?
            } else {
                Self::write_level(git, &level, false)?
            };
            #[cfg(not(windows))]
            let hashes = Self::write_level(git, &level, false)?;
            let Some(parents) = levels.last_mut() else {
                return hashes
                    .into_iter()
                    .next()
                    .ok_or_else(|| "Git 检查点文件树缺少根目录".into());
            };
            for (tree, hash) in level.into_iter().zip(hashes) {
                write!(
                    parents[tree.parent].input,
                    "040000 tree {hash}\t{}\0",
                    tree.name
                )
                .map_err(failure)?;
            }
        }
        Err("Git 检查点文件树缺少根目录".into())
    }
    fn collect_levels<'a>(
        &'a self,
        levels: &mut Vec<Vec<TreeRecord<'a>>>,
        depth: usize,
        name: &'a str,
        parent: usize,
    ) {
        if levels.len() == depth {
            levels.push(Vec::new());
        }
        let index = levels[depth].len();
        let mut input = Vec::new();
        for (name, (mode, oid)) in &self.files {
            input.extend(format!("{mode} blob {oid}\t{name}\0").bytes());
        }
        levels[depth].push(TreeRecord {
            name,
            parent,
            input,
        });
        for (name, child) in &self.children {
            child.collect_levels(levels, depth + 1, name, index);
        }
    }
}
// Each chunk of each pass owns one reader. Never share a directory handle
// between the initial capture and the independent verification pass.
struct WorktreeReader<'a> {
    #[cfg(windows)]
    root: &'a super::windows::Anchor,
    #[cfg(windows)]
    parent: Option<(String, super::windows::Anchor)>,
    #[cfg(not(windows))]
    root: &'a Path,
}
impl WorktreeReader<'_> {
    fn validate_path(&mut self, path: &str) -> Result<(), String> {
        valid_path(path)?;
        // Also release a pinned parent when the next entry is absent or
        // a symlink and won't pass through read().
        #[cfg(windows)]
        if let Some((old, _)) = &self.parent {
            if path.rsplit_once('/').map(|(dir, _)| dir) != Some(old.as_str()) {
                self.parent = None;
            }
        }
        Ok(())
    }

    #[cfg(not(windows))]
    fn read(&mut self, path: &str) -> Result<Vec<u8>, String> {
        safe_read(self.root, path)
    }

    #[cfg(windows)]
    fn read(&mut self, path: &str) -> Result<Vec<u8>, String> {
        use super::windows::Lookup;
        valid_path(path)?;
        let missing = "Windows 检查点文件不存在或父目录已经改变";
        // Sorted siblings can reuse their pinned, no-delete parent. Match the
        // exact spelling, revalidate all ancestors and reopen every leaf.
        let (base, leaf) = if let Some((dir, leaf)) = path.rsplit_once('/') {
            if self.parent.as_ref().is_none_or(|(name, _)| name != dir) {
                self.parent = None;
                let Lookup::Found(node) = self.root.try_clone()?.lookup(dir)? else {
                    return Err(missing.into());
                };
                self.parent = Some((dir.to_owned(), node.into_directory()?));
            }
            (&self.parent.as_ref().ok_or(missing)?.1, leaf)
        } else {
            self.parent = None;
            (self.root, path)
        };
        match base.try_clone()?.lookup(leaf)? {
            Lookup::Found(node) => node.read(MAX_FILE),
            _ => Err(missing.into()),
        }
    }
}

pub(super) struct Captured {
    pub(super) manifest: Manifest,
    pub(super) commit: String,
    pub(super) reference: String,
    pub(super) total: u64,
}
#[cfg(test)]
fn snapshot_timing(deadline: Instant, stage: &str) {
    if std::env::var_os("LUMO_CHECKPOINT_TIMING").is_some() {
        eprintln!(
            "CHECKPOINT_STAGE {stage} {}ms",
            (Instant::now() + TIME_LIMIT)
                .saturating_duration_since(deadline)
                .as_millis()
        );
    }
}
pub(super) fn snapshot(cwd: &str, id: &str, namespace: &str) -> Result<Captured, String> {
    let deadline = Instant::now() + TIME_LIMIT;
    let cwd = fs::canonicalize(cwd).map_err(|_| "工作区目录不存在")?;
    if !cwd.ancestors().any(|path| path.join(".git").exists()) {
        return Err("当前项目未关联 Git 仓库；可正常执行任务，暂不提供 Git 检查点恢复。".into());
    }
    let probe = Git { cwd, deadline };
    // rev-parse can return all required repository metadata in one process.
    // HEAD and symbolic-ref remain independent optional queries. In particular,
    // --show-toplevel itself refuses bare/non-worktree repositories.
    let (metadata, head, branch) = std::thread::scope(|scope| {
        let metadata = scope.spawn(|| {
            probe.text(&[
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--absolute-git-dir",
                "--git-common-dir",
                "--show-object-format",
                "--shared-index-path",
            ])
        });
        let head =
            scope.spawn(|| probe.optional_text(&["rev-parse", "--verify", "--quiet", "HEAD"]));
        let branch = scope.spawn(|| probe.optional_text(&["symbolic-ref", "-q", "HEAD"]));
        Ok::<_, String>((
            metadata.join().map_err(|_| "Git 元数据查询线程退出")??,
            head.join().map_err(|_| "Git 元数据查询线程退出")??,
            branch.join().map_err(|_| "Git 元数据查询线程退出")??,
        ))
    })?;
    let fields = metadata.lines().collect::<Vec<_>>();
    // Shared indexes add another line. Newlines in repository paths are also
    // ambiguous here: reject them rather than accept a misbound manifest.
    let [root, git_dir, common_dir, format] = fields.as_slice() else {
        return Err("Git 使用共享索引或工作区路径包含换行，无法创建完整检查点".into());
    };
    let root = fs::canonicalize(root).map_err(failure)?;
    let git_dir = fs::canonicalize(git_dir).map_err(failure)?;
    let common_dir = fs::canonicalize(common_dir).map_err(failure)?;
    let format = (*format).to_owned();
    // One capture owns one pinned Windows root. Reopening every absolute
    // ancestor twice per file adds thousands of native opens on large trees.
    // Keep reads handle-relative and retain all existing type/content checks.
    #[cfg(windows)]
    let worktree_anchor = super::windows::Anchor::open(&root)?;
    let reader = || WorktreeReader {
        #[cfg(windows)]
        root: &worktree_anchor,
        #[cfg(windows)]
        parent: None,
        #[cfg(not(windows))]
        root: &root,
    };
    let git = Git {
        cwd: root.clone(),
        deadline,
    };
    let index_file = git_dir.join("index");
    if git_dir.join("index.lock").exists() {
        return Err("Git 索引正在被其他操作占用，本轮检查点未创建".into());
    }
    let index = index_bytes(&index_file)?;
    if !["sha1", "sha256"].contains(&format.as_str()) {
        return Err("Git 对象格式不支持检查点".into());
    }
    // Reject conflicts, submodules and intent-to-add. A truncated manifest must
    // never be advertised as a complete recoverable state.
    // Both views refer to the same saved index and are checked again below.
    // Query them concurrently without changing the capture's time budget.
    let (stages, names) = std::thread::scope(|scope| {
        let stages = scope.spawn(|| git.output(&["ls-files", "--stage", "-z"], &[]));
        let names = scope.spawn(|| {
            git.output(
                &[
                    "ls-files",
                    "-z",
                    "--cached",
                    "--others",
                    "--exclude-standard",
                ],
                &[],
            )
        });
        Ok::<_, String>((
            stages.join().map_err(|_| "Git 文件列表查询线程退出")??,
            names.join().map_err(|_| "Git 文件列表查询线程退出")??,
        ))
    })?;
    for line in stages.split(|b| *b == 0).filter(|s| !s.is_empty()) {
        let header = line
            .split(|b| *b == b'\t')
            .next()
            .ok_or("Git 索引条目无效")?;
        let header = std::str::from_utf8(header).map_err(failure)?;
        let columns = header.split(' ').collect::<Vec<_>>();
        if columns.len() != 3 || columns[2] != "0" {
            return Err("Git 存在未解决的合并冲突，本轮检查点未创建".into());
        }
        if !["100644", "100755", "120000", "160000"].contains(&columns[0]) {
            return Err("Git 索引包含尚不支持的条目类型".into());
        }
        if columns[0] == "160000" {
            return Err("工作区包含子模块，尚不支持跨仓库安全检查点".into());
        }
    }
    let original_names = names.clone();
    #[cfg(test)]
    snapshot_timing(deadline, "metadata-and-names");
    let names = names
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .map(|s| {
            String::from_utf8(s.to_vec())
                .map_err(|_| "文件名不是有效的 UTF-8，未创建不完整检查点".to_string())
        })
        .collect::<Result<BTreeSet<_>, _>>()?;
    if names.len() > MAX_FILES {
        return Err("检查点文件超过 20000 个，本轮未保存".into());
    }
    let total = std::sync::atomic::AtomicU64::new(0);
    let capture_file = |reader: &mut WorktreeReader<'_>, name: &str| -> Result<_, String> {
        if Instant::now() >= deadline {
            return Err("检查点保存超时，工作区未被修改".into());
        }
        reader.validate_path(name)?;
        // Refuse directory symlink traversal even if Git has a tracked child.
        let relative = Path::new(name);
        let mut parent = root.clone();
        for part in relative
            .components()
            .take(relative.components().count().saturating_sub(1))
        {
            parent.push(part);
            match fs::symlink_metadata(&parent) {
                Ok(meta) if meta.is_dir() => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                _ => return Err("文件父目录包含符号链接或特殊文件，本轮检查点未创建".into()),
            }
        }
        let path = root.join(name);
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("文件在保存检查点时不可读".into()),
        };
        let (mode, bytes) = if meta.file_type().is_symlink() {
            let target = fs::read_link(&path).map_err(failure)?;
            #[cfg(unix)]
            let bytes = {
                use std::os::unix::ffi::OsStrExt;
                target.as_os_str().as_bytes().to_vec()
            };
            #[cfg(not(unix))]
            let bytes = str_path(&target)?.into_bytes();
            ("120000", bytes)
        } else if meta.is_file() {
            #[cfg(unix)]
            let executable = {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode() & 0o111 != 0
            };
            #[cfg(not(unix))]
            let executable = false;
            (
                if executable { "100755" } else { "100644" },
                reader.read(name)?,
            )
        } else {
            return Err("工作区包含嵌套仓库或特殊文件，本轮检查点未创建".into());
        };
        total
            .try_update(
                std::sync::atomic::Ordering::Relaxed,
                std::sync::atomic::Ordering::Relaxed,
                |size| {
                    size.checked_add(bytes.len() as u64)
                        .filter(|size| *size <= MAX_TOTAL)
                },
            )
            .map_err(|_| "工作区检查点超过 128 MiB，本轮未保存")?;
        let expected = oid(&format, &bytes);
        let entry = Entry {
            path: name.into(),
            mode: mode.into(),
            oid: expected,
            size: bytes.len() as u64,
        };
        Ok(Some((entry, bytes)))
    };
    let names = names.into_iter().collect::<Vec<_>>();
    let workers = if cfg!(windows) && names.len() >= 64 {
        4
    } else {
        1
    };
    let pending = std::thread::scope(|scope| {
        let handles = names
            .chunks(names.len().div_ceil(workers).max(1))
            .map(|chunk| {
                let capture_file = &capture_file;
                scope.spawn(move || {
                    let mut reader = reader();
                    chunk
                        .iter()
                        .map(|name| capture_file(&mut reader, name))
                        .collect::<Result<Vec<_>, String>>()
                })
            })
            .collect::<Vec<_>>();
        handles
            .into_iter()
            .map(|handle| handle.join().map_err(|_| "检查点文件读取线程退出")?)
            .collect::<Result<Vec<_>, String>>()
    })?
    .into_iter()
    .flatten()
    .flatten()
    .collect::<Vec<_>>();
    let total = total.into_inner();
    let entries = pending
        .iter()
        .map(|(entry, _)| entry.clone())
        .collect::<Vec<_>>();
    #[cfg(test)]
    snapshot_timing(deadline, "read-files");
    #[cfg(not(windows))]
    let git = Git {
        deadline: store_blobs(&git, &pending, false)?,
        ..git
    };
    let mut worktree = Tree::default();
    for entry in &entries {
        worktree.insert(entry)?;
    }
    #[cfg(windows)]
    let (git, ready) = windows_tree::prepare(git, &worktree, entries.len(), |query, local| {
        store_blobs(query, &pending, local)
    })?;
    #[cfg(test)]
    snapshot_timing(deadline, "store-blobs");
    #[cfg(windows)]
    let tree_limit = ready.as_ref().and_then(|plan| plan.limit);
    let reference = format!("refs/lumo/checkpoints/{namespace}/{id}");
    let verify = || -> Result<Manifest, String> {
        // Leave initial reads at four workers. Only widen the second pass
        // when we know the retained file contents fit in one file budget.
        #[cfg(windows)]
        let workers = if entries.len() >= 2048 && total <= MAX_FILE && git.deadline > deadline {
            std::thread::available_parallelism()
                .map_or(workers, |n| n.get().div_ceil(2).clamp(workers, 8))
        } else {
            workers
        };
        recheck_files(&git, &original_names, &entries, &format, workers, reader)?;
        #[cfg(test)]
        snapshot_timing(deadline, "recheck-files");
        let (head_after, branch_after) = std::thread::scope(|scope| {
            let head =
                scope.spawn(|| git.optional_text(&["rev-parse", "--verify", "--quiet", "HEAD"]));
            let branch = scope.spawn(|| git.optional_text(&["symbolic-ref", "-q", "HEAD"]));
            // An all-zero old OID alone permits replacing a dangling symref.
            let direct = scope.spawn(|| publish::reject_symbolic_ref(&git, &reference));
            direct.join().map_err(|_| "Git 引用核验线程退出")??;
            Ok::<_, String>((
                head.join().map_err(|_| "Git 分支核验线程退出")??,
                branch.join().map_err(|_| "Git 分支核验线程退出")??,
            ))
        })?;
        if index_bytes(&index_file)? != index || head_after != head || branch_after != branch {
            return Err("Git 索引或分支在保存期间发生变化，本轮检查点未创建".into());
        }
        Ok(Manifest {
            version: 1,
            root: str_path(&root)?,
            git_dir: str_path(&git_dir)?,
            common_dir: str_path(&common_dir)?,
            head,
            branch,
            format,
            index_digest: digest_index(&index),
            index: index.map(|bytes| STANDARD.encode(bytes)),
            entries,
        })
    };

    let (manifest, files, manifest_oid) = std::thread::scope(|scope| {
        // A tree depends only on the stored blobs. On larger Windows snapshots,
        // overlap its construction with the second read, never with publication.
        let write_tree = || worktree.write(&git);
        let early = (cfg!(windows) && workers > 1).then(|| {
            #[cfg(windows)]
            if let Some(plan) = ready {
                return scope.spawn(|| plan.write(&git));
            }
            scope.spawn(write_tree)
        });
        let manifest = match verify() {
            Ok(manifest) => manifest,
            Err(error) => {
                if let Some(worker) = early {
                    let _ = worker.join();
                }
                return Err(error);
            }
        };
        // Smaller captures and other platforms retain the original ordering.
        let files = early.unwrap_or_else(|| scope.spawn(write_tree));
        let manifest_oid = serde_json::to_vec(&manifest)
            .map_err(failure)
            .and_then(|data| git.blob(&data));
        let files = files.join().map_err(|_| "Git 文件树写入线程退出")??;
        Ok::<_, String>((manifest, files, manifest_oid?))
    })?;
    #[cfg(test)]
    snapshot_timing(deadline, "write-tree");
    // Publication is only reached after both the tree and the independent
    // verification succeeded. Never restart either worker on timeout.
    #[cfg(windows)]
    let git = match tree_limit {
        Some(limit) => Git {
            deadline: limit.min(Instant::now() + TIME_LIMIT),
            ..git
        },
        None => git,
    };
    let contents = format!("040000 tree {files}\tworktree\0")
        + &format!("100644 blob {manifest_oid}\tmanifest.json\0");
    let tree =
        String::from_utf8(git.output(&["mktree", "-z"], contents.as_bytes())?).map_err(failure)?;
    // commit-tree never executes user hooks or changes a branch.
    let commit = String::from_utf8(git.output(
        &[
            "-c",
            "user.name=Lumo Checkpoints",
            "-c",
            "user.email=checkpoints@local.invalid",
            "-c",
            "commit.gpgSign=false",
            "commit-tree",
            tree.trim(),
        ],
        b"Lumo task checkpoint\n",
    )?)
    .map_err(failure)?
    .trim()
    .to_string();
    publish::create(&git, &reference, &commit, |writer, args| {
        writer.output(args, &[])
    })?;
    Ok(Captured {
        manifest,
        commit,
        reference,
        total,
    })
}

fn recheck_files<'a>(
    git: &Git,
    original_names: &[u8],
    entries: &[Entry],
    format: &str,
    workers: usize,
    reader: impl Fn() -> WorktreeReader<'a> + Sync,
) -> Result<(), String> {
    let root = &git.cwd;
    let deadline = git.deadline;
    let names_after = git.output(
        &[
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ],
        &[],
    )?;
    if names_after != original_names {
        return Err("文件列表在保存检查点时发生变化".into());
    }
    let entries_by_name = entries
        .iter()
        .map(|entry| (&*entry.path, entry))
        .collect::<BTreeMap<_, _>>();
    let recheck_file = |reader: &mut WorktreeReader<'_>, name: &[u8]| -> Result<(), String> {
        if Instant::now() >= deadline {
            return Err("检查点保存超时，工作区未被修改".into());
        }
        let name = std::str::from_utf8(name).map_err(failure)?;
        reader.validate_path(name)?;
        let Some(entry) = entries_by_name.get(name) else {
            if fs::symlink_metadata(root.join(name)).is_ok() {
                return Err("保存检查点时新增了文件，本轮未创建不完整快照".into());
            }
            return Ok(());
        };
        let metadata = fs::symlink_metadata(root.join(name)).map_err(|_| "文件在保存期间被删除")?;
        #[cfg(unix)]
        if entry.mode != "120000" {
            use std::os::unix::fs::PermissionsExt;
            if (metadata.permissions().mode() & 0o111 != 0) != (entry.mode == "100755") {
                return Err("文件权限在保存期间变化".into());
            }
        }
        #[cfg(not(unix))]
        let _ = metadata;
        let bytes = if entry.mode == "120000" {
            let target = fs::read_link(root.join(name)).map_err(|_| "符号链接在保存期间变化")?;
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStrExt;
                target.as_os_str().as_bytes().to_vec()
            }
            #[cfg(not(unix))]
            {
                str_path(&target)?.into_bytes()
            }
        } else {
            reader.read(name)?
        };
        if oid(format, &bytes) != entry.oid {
            return Err("文件在保存检查点时发生变化，本轮检查点未创建".into());
        }
        Ok(())
    };
    let names = names_after
        .split(|b| *b == 0)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    std::thread::scope(|scope| {
        let handles = names
            .chunks(names.len().div_ceil(workers).max(1))
            .map(|chunk| {
                let recheck_file = &recheck_file;
                let reader = &reader;
                scope.spawn(move || {
                    let mut reader = reader();
                    chunk
                        .iter()
                        .try_for_each(|name| recheck_file(&mut reader, name))
                })
            })
            .collect::<Vec<_>>();
        handles
            .into_iter()
            .map(|handle| handle.join().map_err(|_| "检查点文件核验线程退出")?)
            .collect::<Result<Vec<_>, String>>()
    })?;
    Ok(())
}
