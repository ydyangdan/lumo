//! Host-owned Git workcopies. No branch, index or working file in the source
//! project is changed while preparing or capturing an execution.
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(30);

pub(crate) fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
    git_index(cwd, args, None)
}

fn git_index(cwd: &Path, args: &[&str], index: Option<&Path>) -> Result<String, String> {
    let mut command = Command::new("git");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_EXTERNAL_DIFF",
        "GIT_LITERAL_PATHSPECS",
        "GIT_GLOB_PATHSPECS",
        "GIT_NOGLOB_PATHSPECS",
        "GIT_ICASE_PATHSPECS",
        "GIT_PREFIX",
    ] {
        command.env_remove(key);
    }
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index);
    }
    // Deep tracked files can still exceed MAX_PATH under a short checkout.
    // Limit the setting to this Git invocation, including later status/add.
    #[cfg(windows)]
    command.args(["-c", "core.longpaths=true"]);
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("LC_ALL", "C")
        .env("GIT_AUTHOR_NAME", "Lumo Collaboration")
        .env("GIT_AUTHOR_EMAIL", "collaboration@local.invalid")
        .env("GIT_COMMITTER_NAME", "Lumo Collaboration")
        .env("GIT_COMMITTER_EMAIL", "collaboration@local.invalid")
        .args([
            "--no-pager",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "color.ui=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "protocol.ext.allow=never",
        ])
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|_| "无法启动 Git 准备协作工作副本")?;
    let stdout = child.stdout.take().ok_or("Git 输出不可用")?;
    let stderr = child.stderr.take().ok_or("Git 错误输出不可用")?;
    // Drain both pipes even after the retained budget, so a large error cannot
    // deadlock the process or allocate an unbounded buffer.
    let collect = |mut stream: Box<dyn Read + Send>| {
        let mut out = Vec::new();
        let mut buffer = [0; 8192];
        let mut truncated = false;
        loop {
            let n = stream.read(&mut buffer).map_err(|_| "无法读取 Git 输出")?;
            if n == 0 {
                break;
            }
            let retain = n.min(OUTPUT_LIMIT.saturating_sub(out.len()));
            out.extend_from_slice(&buffer[..retain]);
            truncated |= retain < n;
        }
        Ok::<_, String>((out, truncated))
    };
    let output = std::thread::spawn(move || collect(Box::new(stdout)));
    let errors = std::thread::spawn(move || collect(Box::new(stderr)));
    let deadline = Instant::now() + DEADLINE;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break Err("Git 协作操作超时或中断；已保留原项目与工作副本");
            }
        }
    };
    let (out, truncated) = output.join().map_err(|_| "Git 输出线程中断")??;
    let (err, _) = errors.join().map_err(|_| "Git 错误线程中断")??;
    if !status?.success() {
        // Git errors can contain remote URLs or local configuration values.
        // Return the operation and keep private diagnostics out of events.
        let _ = err;
        if args == ["rev-parse", "--show-toplevel"] {
            return Err("无法确认 Git 仓库根目录，请检查项目或上级目录的 .git 和访问权限".into());
        }
        return Err(format!(
            "Git 协作操作未完成（{}）；请检查工作副本或冲突",
            args.first().unwrap_or(&"git")
        ));
    }
    if truncated {
        return Err("Git 协作结果超过读取上限，未接受不完整成果".into());
    }
    String::from_utf8(out)
        .map(|s| s.trim_end_matches(['\r', '\n']).into())
        .map_err(|_| "Git 协作结果不是有效 UTF-8".into())
}

pub(super) fn clean(cwd: &Path) -> Result<(), String> {
    if !git(
        cwd,
        &["status", "--porcelain=v1", "--untracked-files=normal"],
    )?
    .is_empty()
    {
        return Err(
            "项目存在未提交改动，请先保存到明确基线后准备代码隔离；不会覆盖或提交原工作区".into(),
        );
    }
    Ok(())
}

pub(super) fn head(cwd: &Path) -> Result<String, String> {
    git(cwd, &["rev-parse", "--verify", "HEAD^{commit}"])
}

// Planning can read an unborn branch without claiming an immutable input.
// Keep the strict HEAD check for writers and any required remote baseline.
pub(super) fn readonly_head(cwd: &Path) -> Result<String, String> {
    head(cwd).or_else(|error| {
        // A missing object or a corrupt ref is not evidence of an unborn
        // branch. Require a valid branch ref and Git's explicit initial state.
        let branch = git(cwd, &["symbolic-ref", "--quiet", "HEAD"]);
        if branch.is_ok_and(|name| name.starts_with("refs/heads/"))
            && git(
                cwd,
                &[
                    "status",
                    "--porcelain=v2",
                    "--branch",
                    "--untracked-files=no",
                    "--ignore-submodules=all",
                    "--",
                    ".git",
                ],
            )
            .is_ok_and(|s| s.lines().any(|line| line == "# branch.oid (initial)"))
        {
            Ok(String::new())
        } else {
            Err(error)
        }
    })
}

pub(super) fn commit_tree(cwd: &Path, tree: &str, parents: &[String]) -> Result<String, String> {
    let mut args = vec!["commit-tree", tree];
    for parent in parents {
        args.extend(["-p", parent]);
    }
    args.extend(["-m", "Lumo immutable collaboration snapshot"]);
    git(cwd, &args)
}

pub(crate) fn snapshot(
    cwd: &Path,
    parent: &str,
    scratch: &Path,
) -> Result<(String, String), String> {
    fs::create_dir_all(scratch).map_err(|_| "无法建立协作快照目录")?;
    let index = scratch.join(format!("index-{}", uuid::Uuid::new_v4()));
    let result = (|| {
        git_index(cwd, &["read-tree", parent], Some(&index))?;
        git_index(cwd, &["add", "--all", "--", "."], Some(&index))?;
        let tree = git_index(cwd, &["write-tree"], Some(&index))?;
        let commit = commit_tree(cwd, &tree, &[parent.into()])?;
        Ok((commit, tree))
    })();
    let _ = fs::remove_file(&index);
    let _ = fs::remove_file(index.with_extension("lock"));
    result
}

pub(super) fn merge(cwd: &Path, base: &str, commits: &[String]) -> Result<String, String> {
    let mut current = base.to_owned();
    for next in commits {
        if next == &current {
            continue;
        }
        let tree = git(cwd, &["merge-tree", "--write-tree", &current, next])?;
        // A successful merge-tree starts with exactly one tree object ID.
        let tree = tree.lines().next().ok_or("整合未生成完整树")?;
        if !tree.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("整合树标识无效".into());
        }
        current = commit_tree(cwd, tree, &[current, next.clone()])?;
    }
    Ok(current)
}

pub(crate) fn create(cwd: &Path, path: &Path, commit: &str) -> Result<(), String> {
    if path.exists() {
        if head(path)? != commit {
            return Err("已有工作副本与本次输入版本不匹配，未重置现场".into());
        }
        return clean(path);
    }
    fs::create_dir_all(path.parent().ok_or("工作副本位置无效")?)
        .map_err(|_| "无法建立工作副本目录")?;
    let target = path.to_str().ok_or("工作副本路径不是有效 UTF-8")?;
    #[cfg(not(windows))]
    git(cwd, &["worktree", "add", "--detach", "--", target, commit])?;
    #[cfg(windows)]
    {
        // Git for Windows passes the absolute .git path to a child reset.
        // That can hit "$GIT_DIR too big" even with core.longpaths enabled.
        // Discover .git from the new directory instead. Only populate a
        // freshly created worktree, never an existing or interrupted one.
        git(
            cwd,
            &[
                "worktree",
                "add",
                "--detach",
                "--no-checkout",
                "--",
                target,
                commit,
            ],
        )?;
        if let Err(error) = git(path, &["read-tree", "-mu", "HEAD"]) {
            // Let Git refuse removal if there are local changes.
            let _ = git(cwd, &["worktree", "remove", "--", target]);
            return Err(error);
        }
    }
    Ok(())
}

pub(super) fn retain(cwd: &Path, namespace: &str, commit: &str) -> Result<(), String> {
    git(
        cwd,
        &[
            "update-ref",
            &format!("refs/lumo/collaboration/{namespace}"),
            commit,
        ],
    )?;
    Ok(())
}

/// A placeholder in a parent directory must not hide a real repository farther up.
/// Leave gitfiles, links and the project's own marker to Git, even if malformed.
pub(crate) fn requires_isolation(cwd: &Path) -> Result<bool, String> {
    const INACCESSIBLE: &str = "无法检查项目或上级目录的 .git，请核对访问权限";
    for directory in cwd.ancestors() {
        let marker = directory.join(".git");
        let info = match fs::symlink_metadata(&marker) {
            Ok(info) => info,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(INACCESSIBLE.into()),
        };
        if directory != cwd && ordinary_directory(&info) {
            let mut entries = fs::read_dir(&marker).map_err(|_| INACCESSIBLE)?;
            if entries
                .next()
                .transpose()
                .map_err(|_| INACCESSIBLE)?
                .is_none()
            {
                continue;
            }
        }
        root(cwd)?;
        return Ok(true);
    }
    Ok(false)
}

fn ordinary_directory(info: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    info.is_dir()
}

pub(crate) fn root(cwd: &Path) -> Result<PathBuf, String> {
    let root = PathBuf::from(git(cwd, &["rev-parse", "--show-toplevel"])?);
    let requested = dunce::canonicalize(cwd).map_err(|_| "项目目录不可访问")?;
    let actual = dunce::canonicalize(&root).map_err(|_| "Git 项目目录不可访问")?;
    if requested != actual {
        return Err("任务隔离当前需要以仓库根目录作为项目，未猜测子目录映射".into());
    }
    Ok(actual)
}

pub(super) fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "无法建立不可变成果文件")?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "无法保存不可变成果文件".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_team::tests::TestRoot;

    fn sandbox() -> TestRoot {
        let path = std::env::temp_dir().join(format!("lumo-workcopy-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        TestRoot(path)
    }

    #[test]
    fn readonly_head_only_tolerates_a_git_confirmed_unborn_branch() {
        let repo = sandbox();
        git(&repo, &["init", "--quiet"]).unwrap();
        fs::write(repo.join("note.txt"), "staged input").unwrap();
        git(&repo, &["add", "note.txt"]).unwrap();
        let index = fs::read(repo.join(".git/index")).unwrap();
        assert!(readonly_head(&repo).unwrap().is_empty());
        assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
        assert!(head(&repo).is_err());

        fs::write(repo.join(".git/HEAD"), "broken\n").unwrap();
        assert!(readonly_head(&repo).is_err());
    }

    #[test]
    fn only_empty_ancestor_markers_allow_plain_projects() {
        let parent = sandbox();
        let project = parent.join("资料 project");
        fs::create_dir(&project).unwrap();
        assert!(!requires_isolation(&project).unwrap());
        fs::create_dir(parent.join(".git")).unwrap();
        assert!(!requires_isolation(&project).unwrap());
        assert!(requires_isolation(&parent).unwrap_err().contains(".git"));
        fs::write(parent.join(".git/config"), "broken").unwrap();
        assert!(requires_isolation(&project).unwrap_err().contains(".git"));
    }

    #[test]
    fn placeholder_does_not_bypass_outer_repository() {
        let repo = sandbox();
        git(&repo, &["init", "--quiet"]).unwrap();
        assert!(requires_isolation(&repo).unwrap());
        let project = repo.join("nested/project");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir(repo.join("nested/.git")).unwrap();
        assert!(requires_isolation(&project)
            .unwrap_err()
            .contains("仓库根目录"));
    }

    #[test]
    fn linked_worktrees_keep_isolation_and_broken_gitfiles_fail_closed() {
        let parent = sandbox();
        let repo = parent.join("repo");
        fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "--quiet"]).unwrap();
        git(&repo, &["commit", "--allow-empty", "-m", "base"]).unwrap();
        git(&repo, &["worktree", "add", "--detach", "../linked"]).unwrap();
        let linked = parent.join("linked");
        assert!(linked.join(".git").is_file());
        assert!(requires_isolation(&linked).unwrap());
        fs::write(parent.join(".git"), "broken").unwrap();
        assert!(requires_isolation(&parent).unwrap_err().contains(".git"));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_to_an_empty_ancestor_marker_is_not_a_placeholder() {
        let parent = sandbox();
        let project = parent.join("project");
        fs::create_dir(&project).unwrap();
        let empty = parent.join("empty");
        fs::create_dir(&empty).unwrap();
        std::os::unix::fs::symlink(empty, parent.join(".git")).unwrap();
        assert!(requires_isolation(&project).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn locked_ancestor_marker_cannot_be_treated_as_empty() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
        };
        let parent = sandbox();
        let project = parent.join("project");
        let marker = parent.join(".git");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&marker).unwrap();
        let _lock = fs::OpenOptions::new()
            .read(true)
            .access_mode(FILE_LIST_DIRECTORY)
            .share_mode(0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&marker)
            .unwrap();
        assert!(requires_isolation(&project)
            .unwrap_err()
            .contains("访问权限"));
    }
}
