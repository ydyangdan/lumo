use crate::git_worktree::background_git;
use base64::Engine;
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;

const PREVIEW_LIMIT: usize = 50 * 1024 * 1024;
const PREVIEW_LIMIT_ERROR: &str = "文件超过 50 MiB，请使用系统应用打开";

pub fn text(cwd: &str, path: &str) -> Result<String, String> {
    let path = crate::file_access::preview_path(cwd, path)?;
    text_file(&path)
}

pub(crate) fn text_file(path: &std::path::Path) -> Result<String, String> {
    let bytes = preview_bytes(path)?;
    String::from_utf8(bytes).map_err(|_| "文件不是有效的 UTF-8 文本".into())
}

fn preview_bytes(file: &std::path::Path) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(file).map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("请选择文件".into());
    }
    if metadata.len() > PREVIEW_LIMIT as u64 {
        return Err(PREVIEW_LIMIT_ERROR.into());
    }
    let input = std::fs::File::open(file).map_err(|error| error.to_string())?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    input.take(PREVIEW_LIMIT as u64 + 1).read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() > PREVIEW_LIMIT {
        return Err(PREVIEW_LIMIT_ERROR.into());
    }
    Ok(bytes)
}

pub fn file_page(file: &std::path::Path, offset: u64, text: bool) -> Result<Value, String> {
    read_page(file, offset, text, 144 * 1024)
}

pub fn binary_page(file: &std::path::Path, offset: u64, max_bytes: u64) -> Result<Value, String> {
    // The page is base64-encoded, then the encrypted relay envelope is
    // base64-encoded again. Keep the result below the relay's 1 MiB frame limit.
    read_page(file, offset, false, max_bytes.clamp(1, 384 * 1024))
}

fn read_page(file: &std::path::Path, offset: u64, text: bool, limit: u64) -> Result<Value, String> {
    use std::io::{Seek, SeekFrom};
    let mut input = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let metadata = input.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() || offset > metadata.len() {
        return Err("文件读取位置无效".into());
    }
    let total = metadata.len();
    let modified = metadata.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| format!("{}:{}", time.as_secs(), time.subsec_nanos()));
    input.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buffer = Vec::new();
    input.take(limit.min(total - offset)).read_to_end(&mut buffer).map_err(|e| e.to_string())?;
    let mut end = offset + buffer.len() as u64;
    let data = if text {
        if let Err(error) = std::str::from_utf8(&buffer) {
            if error.error_len().is_none() && end < total {
                buffer.truncate(error.valid_up_to());
                end = offset + buffer.len() as u64;
            }
        }
        Value::String(String::from_utf8_lossy(&buffer).into_owned())
    } else {
        Value::String(base64::engine::general_purpose::STANDARD.encode(buffer))
    };
    Ok(json!({"data":data,"bytes":total,"revision": modified,"offset":offset,
        "nextOffset":if end < total && end > offset {Some(end)} else {None}}))
}

pub fn preview_size(cwd: &str, path: &str) -> Result<u64, String> {
    let metadata = std::fs::metadata(crate::file_access::preview_path(cwd, path)?)
        .map_err(|e| e.to_string())?;
    if !metadata.is_file() { return Err("请选择文件".into()); }
    Ok(metadata.len())
}

// git rm can remove every empty parent directory. For read-only Git views,
// keep the missing suffix as a literal pathspec under a verified directory.
// Do not change how the filesystem read or write APIs resolve paths.
fn deleted_git_target(cwd: &str, path: &str) -> Option<(PathBuf, PathBuf)> {
    use std::path::Component;
    if cwd.trim().is_empty() {
        return None;
    }
    let base = Path::new(cwd).canonicalize().ok()?;
    let path = Path::new(path);
    let relative = if path.is_absolute() {
        path.strip_prefix(cwd).or_else(|_| path.strip_prefix(&base)).ok()?
    } else {
        path
    };
    if !relative.components().all(|part| {
        matches!(part, Component::Normal(name) if !name.eq_ignore_ascii_case(".git"))
    }) {
        return None;
    }
    let file = base.join(relative);
    let parent = file.parent()?;
    for ancestor in parent.ancestors().take_while(|p| p.starts_with(&base)) {
        match std::fs::symlink_metadata(ancestor) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(_) if ancestor != parent => {
                let directory = ancestor.canonicalize().ok()?;
                if !directory.starts_with(&base) || !directory.is_dir() {
                    return None;
                }
                return Some((directory.join(file.strip_prefix(ancestor).ok()?), directory));
            }
            _ => return None,
        }
    }
    None
}

fn git_target(
    cwd: &str,
    path: &str,
    resolved: Result<PathBuf, String>,
) -> Result<(PathBuf, PathBuf), String> {
    match resolved {
        Ok(file) => {
            let parent = file.parent().ok_or("文件父目录不存在")?.to_owned();
            Ok((file, parent))
        }
        Err(error) => deleted_git_target(cwd, path).ok_or(error),
    }
}

pub(crate) fn workspace_git_target(cwd: &str, path: &str) -> Result<(PathBuf, PathBuf), String> {
    git_target(cwd, path, crate::storage::within(cwd, path))
}

// Even with core.longpaths, Windows can reject a deep process working directory.
// Start Git from a shorter ancestor and keep the complete literal pathspec.
// Never climb out of a nested repository, including a worktree with a .git file.
pub(crate) fn git_directory(directory: &Path) -> Result<&Path, String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        for ancestor in directory.ancestors() {
            // CreateProcess also needs space for the trailing slash and NUL.
            if ancestor.as_os_str().encode_wide().count() < 259 {
                return Ok(ancestor);
            }
            match std::fs::symlink_metadata(ancestor.join(".git")) {
                Ok(_) => break,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
        }
    }
    Ok(directory)
}

pub async fn git_diff(cwd: String, path: String, offset: usize) -> Result<Value, String> {
    let (file, parent) = workspace_git_target(&cwd, &path)?;
    // The change list can contain files from nested repositories. Git must
    // discover the repository from the file's directory, including for deletions.
    let directory = git_directory(&parent)?;
    let relative = file.strip_prefix(directory).map_err(|_| "请选择文件")?;
    let head = background_git()
        .args(["rev-parse", "--verify", "HEAD"])
        .current_dir(directory)
        .output().await.map_err(|e| crate::cli_process::workspace_start_error(directory, &e, e.to_string()))?;
    let base = if head.status.success() {
        "HEAD".to_owned()
    } else {
        let worktree = background_git().args(["rev-parse", "--is-inside-work-tree"])
            .current_dir(directory).output().await.map_err(|e| e.to_string())?;
        if !worktree.status.success() || !worktree.stdout.starts_with(b"true") {
            return Err("文件所在目录不是 Git 工作树".into());
        }
        // A newly initialized repository has no HEAD. Compare its index and
        // working tree with the empty tree in the repository's hash format.
        let empty = background_git().args(["hash-object", "-t", "tree", "--stdin"])
            .stdin(std::process::Stdio::null())
            .current_dir(directory).output().await.map_err(|e| e.to_string())?;
        if !empty.status.success() {
            return Err("无法读取 Git 比较基准".into());
        }
        String::from_utf8_lossy(&empty.stdout).trim().to_owned()
    };
    let mut child = background_git()
        .args(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color"])
        .arg(base).arg("--").arg(relative).current_dir(directory)
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null())
        .kill_on_drop(true).spawn().map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().ok_or("无法读取 Git 差异")?;
    let mut remaining = offset;
    let mut scratch = [0u8; 8192];
    while remaining > 0 {
        let count = remaining.min(scratch.len());
        let read = stdout.read(&mut scratch[..count]).await.map_err(|e| e.to_string())?;
        if read == 0 { break; }
        remaining -= read;
    }
    let mut bytes = Vec::new();
    stdout.take(48 * 1024 + 1).read_to_end(&mut bytes).await.map_err(|e| e.to_string())?;
    let more = bytes.len() > 48 * 1024;
    if more {
        bytes.truncate(48 * 1024);
        if let Some(index) = bytes.iter().rposition(|byte| *byte == b'\n') { bytes.truncate(index + 1); }
        let _ = child.kill().await;
    } else if !child.wait().await.map_err(|e| e.to_string())?.success() {
        return Err("无法读取当前工作区的 Git 差异".into());
    }
    if bytes.is_empty() && file.is_file() {
        let tracked = background_git()
            .args(["--literal-pathspecs", "ls-files", "--error-unmatch", "--"])
            .arg(relative).current_dir(directory)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .status().await.map_err(|error| error.to_string())?;
        if !tracked.success() {
            let page = file_page(&file, offset as u64, true)?;
            let data = page["data"].as_str().unwrap_or_default();
            if data.contains('\0') {
                return Ok(json!({"text":"二进制文件已添加","nextOffset":null}));
            }
            let mut diff = if offset == 0 { format!("新增文件 {path}\n") } else { String::new() };
            for line in data.split_inclusive('\n') {
                diff.push('+');
                diff.push_str(line);
            }
            return Ok(json!({"text":diff,"nextOffset":page["nextOffset"]}));
        }
    }
    let next = more.then_some(offset + bytes.len());
    Ok(json!({"text":String::from_utf8_lossy(&bytes),"nextOffset":next}))
}

pub fn asset(cwd: &str, path: &str) -> Result<Value, String> {
    let file = crate::storage::within(cwd, path)?;
    asset_file(&file)
}
pub fn preview_asset(cwd: &str, path: &str) -> Result<Value, String> {
    let file = crate::file_access::preview_path(cwd, path)?;
    if office_file(&file) {
        let input = std::fs::File::open(&file).map_err(|error| error.to_string())?;
        validate_office(input)?;
        let bytes = std::fs::read(&file).map_err(|error| error.to_string())?;
        return encoded_asset(bytes);
    }
    asset_file(&file)
}
fn office_file(file: &std::path::Path) -> bool {
    matches!(
        file.extension().and_then(|ext| ext.to_str()).map(str::to_lowercase).as_deref(),
        Some("pptx" | "docx" | "xlsx")
    )
}
fn validate_office(input: impl std::io::Read + std::io::Seek) -> Result<(), String> {
    let mut zip = zip::ZipArchive::new(input).map_err(|_| "Office 文件格式无效")?;
    if zip.len() > 10000 { return Err("Office 文件包含过多条目".into()); }
    let mut expanded = 0u64;
    let mut compressed = 0u64;
    for index in 0..zip.len() {
        let entry = zip.by_index(index).map_err(|error| error.to_string())?;
        expanded = expanded.saturating_add(entry.size());
        compressed = compressed.saturating_add(entry.compressed_size());
        if expanded > 200 * 1024 * 1024 || compressed > 200 * 1024 * 1024 || entry.size() > 100 * 1024 * 1024 {
            return Err("Office 文件的解压开销超出内嵌渲染能力".into());
        }
    }
    Ok(())
}
fn encoded_asset(bytes: Vec<u8>) -> Result<Value, String> {
    Ok(json!({"data":base64::engine::general_purpose::STANDARD.encode(&bytes),"bytes":bytes.len()}))
}
pub(crate) fn asset_file(file: &std::path::Path) -> Result<Value, String> {
    let bytes = preview_bytes(file)?;
    if office_file(file) { validate_office(std::io::Cursor::new(&bytes))?; }
    encoded_asset(bytes)
}

pub async fn original(cwd: String, path: String) -> Result<Option<String>, String> {
    let target = git_target(&cwd, &path, crate::file_access::preview_path(&cwd, &path))?;
    git_original(target).await
}

pub(crate) async fn git_original((file, parent): (PathBuf, PathBuf)) -> Result<Option<String>, String> {
    let directory = git_directory(&parent)?;
    let base = background_git()
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(directory)
        .output()
        .await
        .map_err(|e| crate::cli_process::workspace_start_error(directory, &e, e.to_string()))?;
    if !base.status.success() {
        return Ok(None);
    }
    let base = std::fs::canonicalize(String::from_utf8_lossy(&base.stdout).trim())
        .map_err(|e| e.to_string())?;
    let relative = file
        .strip_prefix(&base)
        .map_err(|_| "文件不在仓库内")?
        .to_string_lossy()
        .replace('\\', "/");
    let mut child = background_git()
        .args(["show", &format!("HEAD:{relative}")])
        .current_dir(base)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        stdout.take(PREVIEW_LIMIT as u64 + 1).read_to_end(&mut bytes).await
            .map_err(|error| error.to_string())?;
    }
    if bytes.len() > PREVIEW_LIMIT {
        let _ = child.kill().await;
        return Err("原始文件超过 50 MiB".into());
    }
    if !child.wait().await.map_err(|error| error.to_string())?.success() {
        return Ok(None);
    }
    if bytes.contains(&0) {
        return Err("二进制文件不支持代码差异预览".into());
    }
    String::from_utf8(bytes).map(Some).map_err(|_| "二进制文件不支持代码差异预览".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::process::Command;
    #[test]
    fn large_utf8_preview_uses_the_viewer_limit() {
        let root = std::env::temp_dir().join(format!("lumo-text-preview-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("report.md");
        let content = "工作进展\n".repeat(200_000);
        assert!(content.len() > 2 * 1024 * 1024);
        std::fs::write(&path, &content).unwrap();
        assert_eq!(text(root.to_str().unwrap(), "report.md").unwrap(), content);
        assert!(crate::storage::read_text(&path).is_err());
        std::fs::File::options().write(true).open(&path).unwrap()
            .set_len(PREVIEW_LIMIT as u64 + 1).unwrap();
        assert_eq!(text(root.to_str().unwrap(), "report.md").unwrap_err(), PREVIEW_LIMIT_ERROR);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn diff_reads_tracked_edits_and_new_files() {
        let root = std::env::temp_dir().join(format!("lumo-diff-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let cwd = root.to_string_lossy().into_owned();
        let tracked = "tracked[1].txt";
        std::fs::write(root.join(tracked), "old\n").unwrap();
        for args in [
            vec!["init", "-q"],
            vec!["add", "."],
            vec!["-c", "user.email=qa@example.test", "-c", "user.name=QA", "commit", "-qm", "base"],
        ] {
            assert!(Command::new("git").args(args).current_dir(&root).status().await.unwrap().success());
        }
        std::fs::write(root.join(tracked), "changed\n").unwrap();
        std::fs::write(root.join("new.vue"), "<template/>\n").unwrap();
        let edit = git_diff(cwd.clone(), tracked.into(), 0).await.unwrap();
        assert!(edit["text"].as_str().unwrap().contains("-old\n+changed"));
        let addition = git_diff(cwd.clone(), "new.vue".into(), 0).await.unwrap();
        assert!(addition["text"].as_str().unwrap().contains("+<template/>"));
        assert!(git_diff(cwd, "../outside.txt".into(), 0).await.is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn diff_uses_nested_repository_head_and_supports_first_commit() {
        let workspace = std::env::temp_dir().join(format!("lumo-nested-diff-{}", uuid::Uuid::new_v4()));
        let repo = workspace.join("nested");
        let file = repo.join("src/changed[1].txt");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let git = |args: &[&str]| {
            assert!(std::process::Command::new("git")
                .args(args).current_dir(&repo).status().unwrap().success());
        };
        git(&["init", "-q"]);
        std::fs::write(&file, "first\n").unwrap();
        let cwd = workspace.to_string_lossy().into_owned();
        let path = "nested/src/changed[1].txt".to_owned();
        let new_file = git_diff(cwd.clone(), path.clone(), 0).await.unwrap();
        assert!(new_file["text"].as_str().unwrap().contains("+first"));
        git(&["add", "."]);
        let staged = git_diff(cwd.clone(), path.clone(), 0).await.unwrap();
        assert!(staged["text"].as_str().unwrap().contains("+first"));
        git(&["-c", "user.email=qa@example.test", "-c", "user.name=QA", "commit", "-qm", "base"]);
        std::fs::write(&file, "second\n").unwrap();
        let edit = git_diff(cwd.clone(), path.clone(), 0).await.unwrap();
        assert!(edit["text"].as_str().unwrap().contains("-first\n+second"));
        std::fs::remove_file(&file).unwrap();
        let deletion = git_diff(cwd.clone(), path.clone(), 0).await.unwrap();
        assert!(deletion["text"].as_str().unwrap().contains("-first"));
        std::fs::remove_dir(file.parent().unwrap()).unwrap();
        assert!(crate::storage::within(&cwd, &path).is_err());
        let deletion = git_diff(cwd.clone(), path.clone(), 0).await.unwrap();
        assert!(deletion["text"].as_str().unwrap().contains("-first"));
        assert_eq!(original(cwd.clone(), path).await.unwrap().as_deref(), Some("first\n"));
        assert!(!file.parent().unwrap().exists());
        assert!(workspace_git_target(&cwd, "../missing/other").is_err());
        assert!(workspace_git_target(&cwd, "nested/.git/removed/file").is_err());
        assert!(deleted_git_target(&cwd, "nested/removed/../other").is_none());
        std::fs::remove_dir_all(workspace).unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_deleted_preview_uses_nested_git_launch_directory() {
        use std::fs;
        use windows_sys::Win32::Foundation::ERROR_DIRECTORY;

        // Set up the commit at a short path even if Windows rejects a long cwd.
        let workspace = std::env::temp_dir().join(format!("lumo-preview-{}", uuid::Uuid::new_v4()));
        let staging = workspace.join("staging");
        fs::create_dir_all(staging.join("gone")).unwrap();
        fs::write(staging.join("gone/file.txt"), "before\n").unwrap();
        let git = |args: &[&str]| {
            assert!(crate::git_worktree::command()
                .current_dir(&staging)
                .args(args)
                .status().unwrap().success());
        };
        git(&["init", "-q"]);
        git(&["add", "gone/file.txt"]);
        git(&["-c", "user.email=qa@example.test", "-c", "user.name=QA", "commit", "-qm", "base"]);
        fs::remove_dir_all(staging.join("gone")).unwrap();
        let repo = workspace.join("nested".repeat(24)).join("project".repeat(20));
        fs::create_dir_all(repo.parent().unwrap()).unwrap();
        fs::rename(&staging, &repo).unwrap();

        let cwd = workspace.to_str().unwrap();
        let file = repo.strip_prefix(&workspace).unwrap().join("gone/file.txt");
        let path = file.to_str().unwrap();
        let target = workspace_git_target(cwd, path).unwrap();
        let directory = git_directory(&target.1).unwrap();
        assert_eq!(directory, repo.canonicalize().unwrap());
        // Some Windows versions allow this launch. Never reject it in advance.
        let probe = background_git().current_dir(directory).arg("--version").output().await;
        let original = git_original(target).await;
        #[cfg(feature = "desktop")]
        let diff = crate::git_diff(cwd.into(), path.into()).await;
        fs::remove_dir_all(workspace).unwrap();
        match probe {
            Ok(output) => {
                assert!(output.status.success());
                assert_eq!(original.unwrap().as_deref(), Some("before\n"));
                #[cfg(feature = "desktop")]
                assert!(diff.unwrap().contains("-before"));
            }
            Err(error) => {
                assert_eq!(error.raw_os_error(), Some(ERROR_DIRECTORY as i32));
                assert!(original.unwrap_err().contains(r"D:\src"));
                #[cfg(feature = "desktop")]
                assert!(diff.unwrap_err().contains(r"D:\src"));
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn missing_directories_do_not_allow_git_preview_through_external_or_dangling_links() {
        let root = std::env::temp_dir().join(format!("lumo-git-links-{}", uuid::Uuid::new_v4()));
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let cwd = workspace.to_str().unwrap();
        for (name, target) in [("outside", root.clone()), ("dangling", root.join("gone"))] {
            std::os::unix::fs::symlink(target, workspace.join(name)).unwrap();
            assert!(workspace_git_target(cwd, &format!("{name}/removed/file.txt")).is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn ranges_read_beyond_fifty_mib_and_keep_utf8_boundaries() {
        use std::io::{Seek, SeekFrom, Write};
        let root = std::env::temp_dir().join(format!("lumo-page-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("large.txt");
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(&vec![b'x'; 144 * 1024 - 1]).unwrap();
        file.write_all("你好".as_bytes()).unwrap();
        file.seek(SeekFrom::Start(56 * 1024 * 1024)).unwrap();
        file.write_all(b"end").unwrap();
        let first = file_page(&path, 0, true).unwrap();
        assert_eq!(first["nextOffset"], 144 * 1024 - 1);
        let second = file_page(&path, first["nextOffset"].as_u64().unwrap(), true).unwrap();
        assert!(second["data"].as_str().unwrap().starts_with("你好"));
        let tail = file_page(&path, 56 * 1024 * 1024, true).unwrap();
        assert_eq!(tail["data"], "end");
        assert_eq!(tail["nextOffset"], Value::Null);
        let binary = binary_page(&path, 0, u64::MAX).unwrap();
        assert_eq!(binary["nextOffset"], 384 * 1024);
        let data = binary["data"].as_str().unwrap();
        assert_eq!(data.len(), 512 * 1024);
        assert!(
            base64::engine::general_purpose::STANDARD
                .decode(data)
                .unwrap()
                .starts_with(b"xxx")
        );
        let legacy = file_page(&path, 0, false).unwrap();
        assert_eq!(legacy["nextOffset"], 144 * 1024);
        let probe = binary_page(&path, 0, 1).unwrap();
        assert_eq!(probe["data"], "eA==");
        assert_eq!(probe["bytes"], 56 * 1024 * 1024 + 3);
        assert_eq!(probe["revision"], legacy["revision"]);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn previews_only_recorded_chat_images_with_real_pixels() {
        let root = std::env::temp_dir().join(format!("lumo-tool-image-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let image_path = root.join("screenshot.png");
        let pixels = image::RgbaImage::from_pixel(3, 2, image::Rgba([12, 34, 56, 255]));
        pixels.save(&image_path).unwrap();
        let path = image_path.to_str().unwrap();
        let file = root.join("state.json");
        let snapshot = json!({"workspaces":[{"id":"project","path":root}],"sessions":[{"id":"chat","workspaceId":"project","messages":[{"blocks":[{"type":"tool","text":json!({"type":"imageView","path":path}).to_string()}]}]},{"id":"other","workspaceId":"project","messages":[]}]});
        std::fs::write(&file, serde_json::to_vec(&snapshot).unwrap()).unwrap();
        let result = tool_image(&file, "chat", path).unwrap();
        assert_eq!(result["mime"], "image/png");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(result["data"].as_str().unwrap())
            .unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap().into_rgba8();
        assert_eq!(decoded.dimensions(), (3, 2));
        assert_eq!(decoded.get_pixel(1, 1), &image::Rgba([12, 34, 56, 255]));
        assert!(tool_image(&file, "other", path).is_err());
        assert!(tool_image(&file, "missing", path).is_err());
        assert!(tool_image(&file, "chat", file.to_str().unwrap()).is_err());
        std::fs::write(&image_path, b"not an image").unwrap();
        assert!(tool_image(&file, "chat", path).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn restricts_binary_preview_to_workspace_and_bounds_size() {
        let root = std::env::temp_dir().join(format!("lumo-preview-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("test.pdf"), b"%PDF-test").unwrap();
        let cwd = root.to_str().unwrap();
        assert_eq!(asset(cwd, "test.pdf").unwrap()["bytes"], 9);
        assert!(asset(cwd, "../outside.pdf").is_err());
        let large = std::fs::File::create(root.join("large.pdf")).unwrap();
        large.set_len(51 * 1024 * 1024).unwrap();
        assert!(asset(cwd, "large.pdf").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn desktop_asset_preview_can_read_outside_without_widening_workspace_reads() {
        let root=std::env::temp_dir().join(format!("lumo-preview-access-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("workspace")).unwrap();
        let file=root.join("outside.pdf");std::fs::write(&file,b"%PDF-test").unwrap();
        let cwd=root.join("workspace");let path=file.to_str().unwrap();
        assert!(asset(cwd.to_str().unwrap(),path).is_err());
        assert_eq!(preview_asset(cwd.to_str().unwrap(),path).unwrap()["bytes"],9);
        assert_eq!(preview_asset("",path).unwrap()["bytes"],9);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn mobile_images_are_bound_to_the_message_and_resize_real_pixels() {
        let root = std::env::temp_dir().join(format!("lumo-mobile-image-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let image = root.join("shot.png");
        image::RgbaImage::from_pixel(960, 600, image::Rgba([42, 56, 78, 255]))
            .save(&image)
            .unwrap();
        let state = root.join("state.json");
        std::fs::write(&state,serde_json::to_vec(&json!({"sessions":[{"id":"chat","messages":[{"id":"one","blocks":[{"id":"tool","type":"tool","text":json!({"type":"imageView","path":image}).to_string()}],"attachments":[{"id":"attachment","path":image,"mime":"image/png"}]},{"id":"two","blocks":[]}]}]})).unwrap()).unwrap();
        let thumb = message_image(&state, "chat", "one", "tool", false, true).unwrap();
        assert_eq!(thumb["width"], 320);
        assert_eq!(thumb["height"], 200);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(thumb["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(image::load_from_memory(&bytes).unwrap().width(), 320);
        assert_eq!(
            message_image(&state, "chat", "one", "attachment", true, false).unwrap()["width"],
            960
        );
        assert!(message_image(&state, "chat", "two", "tool", false, true).is_err());
        assert!(message_image(&state, "chat", "one", "/etc/passwd", true, true).is_err());
        assert!(message_image(&state, "missing", "one", "tool", false, true).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn mobile_preview_accepts_importable_images_above_eight_mib() {
        use image::ImageEncoder;
        let root = std::env::temp_dir().join(format!("lumo-large-image-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("large.png");
        let mut random = 0x1234_5678u32;
        let pixels: Vec<u8> = (0..1800 * 1800 * 3).map(|_| {
            random ^= random << 13;
            random ^= random >> 17;
            random ^= random << 5;
            random as u8
        }).collect();
        image::codecs::png::PngEncoder::new_with_quality(
            std::fs::File::create(&path).unwrap(),
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::NoFilter,
        ).write_image(&pixels, 1800, 1800, image::ExtendedColorType::Rgb8).unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() > 8 * 1024 * 1024);
        let state = root.join("state.json");
        std::fs::write(&state, serde_json::to_vec(&json!({"sessions":[{"id":"chat","messages":[{
            "id":"message","attachments":[{"id":"large","path":path,"mime":"image/png"}]
        }]}]})).unwrap()).unwrap();
        let thumbnail = message_image(&state, "chat", "message", "large", true, true).unwrap();
        assert_eq!(thumbnail["width"], 320);
        assert_eq!(thumbnail["height"], 320);
        let original = image::load_from_memory(&base64::engine::general_purpose::STANDARD
            .decode(thumbnail["data"].as_str().unwrap()).unwrap()).unwrap();
        assert_eq!(original.width(), 320);
        std::fs::OpenOptions::new().write(true).open(&path).unwrap()
            .set_len(20 * 1024 * 1024 + 1).unwrap();
        assert!(message_image(&state, "chat", "message", "large", true, true)
            .unwrap_err().contains("20 MB"));
        std::fs::remove_dir_all(root).unwrap();
    }
}

/// Preview only images explicitly returned by a tool in the selected chat.
/// This permits temporary screenshot paths outside the workspace without
/// granting the file viewer unrestricted filesystem access.
pub fn tool_image(
    state_file: &std::path::Path,
    session_id: &str,
    path: &str,
) -> Result<Value, String> {
    decode_image(&tool_image_path(state_file, session_id, path)?, None)
}

pub fn tool_image_path(
    state_file: &std::path::Path,
    session_id: &str,
    path: &str,
) -> Result<std::path::PathBuf, String> {
    let mut snapshot: Value =
        serde_json::from_slice(&std::fs::read(state_file).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    crate::workspace_history::hydrate(state_file, &mut snapshot, Some(session_id))?;
    let session = snapshot["sessions"]
        .as_array()
        .and_then(|items| items.iter().find(|s| s["id"] == session_id))
        .ok_or("会话不存在")?;
    let permitted = session["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|m| m["blocks"].as_array().into_iter().flatten())
        .any(|block| {
            if block["type"] != "tool" {
                return false;
            }
            let Ok(data) = serde_json::from_str::<Value>(block["text"].as_str().unwrap_or(""))
            else {
                return false;
            };
            let name = data["tool"]
                .as_str()
                .or(data["name"].as_str())
                .or(block["title"].as_str())
                .unwrap_or("");
            (data["type"] == "imageView" || ["view_image", "image_view"].contains(&name))
                && data["path"]
                    .as_str()
                    .or(data["input"]["path"].as_str())
                    .or(data["arguments"]["path"].as_str())
                    == Some(path)
        });
    if !permitted {
        return Err("此图片不属于当前会话的工具产物".into());
    }
    let workspace = snapshot["workspaces"]
        .as_array()
        .and_then(|items| items.iter().find(|w| w["id"] == session["workspaceId"]));
    let cwd = workspace
        .and_then(|w| w["path"].as_str())
        .or(session["directory"].as_str())
        .ok_or("会话目录不存在")?;
    let target = std::path::Path::new(path);
    let target = if target.is_absolute() {
        target.to_path_buf()
    } else {
        std::path::Path::new(cwd).join(target)
    };
    Ok(target)
}

pub fn message_image(
    state_file: &std::path::Path,
    session_id: &str,
    message_id: &str,
    reference: &str,
    attachment: bool,
    thumbnail: bool,
) -> Result<Value, String> {
    let mut snapshot: Value =
        serde_json::from_slice(&std::fs::read(state_file).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    if !attachment {
        crate::workspace_history::hydrate(state_file, &mut snapshot, Some(session_id))?;
    }
    let session = snapshot["sessions"]
        .as_array()
        .and_then(|a| a.iter().find(|s| s["id"] == session_id))
        .ok_or("会话不存在")?;
    let message = session["messages"]
        .as_array()
        .and_then(|a| a.iter().find(|m| m["id"] == message_id))
        .ok_or("消息不存在")?;
    let path = if attachment {
        let file = message["attachments"]
            .as_array()
            .and_then(|a| a.iter().find(|f| f["id"] == reference))
            .ok_or("图片附件不存在")?;
        if !file["mime"].as_str().unwrap_or("").starts_with("image/") {
            return Err("此附件不是图片".into());
        }
        file["path"].as_str().ok_or("图片附件不可读")?.to_string()
    } else {
        let block = message["blocks"]
            .as_array()
            .and_then(|a| {
                a.iter()
                    .find(|b| b["id"] == reference && b["type"] == "tool")
            })
            .ok_or("图片执行记录不存在")?;
        let data: Value = serde_json::from_str(block["text"].as_str().unwrap_or(""))
            .map_err(|_| "执行记录不是图片")?;
        let name = data["tool"]
            .as_str()
            .or(data["name"].as_str())
            .or(block["title"].as_str())
            .unwrap_or("");
        if data["type"] != "imageView" && !["view_image", "image_view"].contains(&name) {
            return Err("执行记录不是图片".into());
        }
        data["path"]
            .as_str()
            .or(data["input"]["path"].as_str())
            .or(data["arguments"]["path"].as_str())
            .ok_or("图片路径不存在")?
            .to_string()
    };
    let cwd = snapshot["workspaces"]
        .as_array()
        .and_then(|a| a.iter().find(|w| w["id"] == session["workspaceId"]))
        .and_then(|w| w["path"].as_str())
        .or(session["directory"].as_str())
        .unwrap_or("");
    let target = std::path::Path::new(&path);
    let target = if target.is_absolute() {
        target.to_path_buf()
    } else {
        std::path::Path::new(cwd).join(target)
    };
    decode_image(&target, Some(if thumbnail { 320 } else { 1600 }))
}

fn decode_image(target: &std::path::Path, max_side: Option<u32>) -> Result<Value, String> {
    let metadata = std::fs::metadata(target).map_err(|_| "图片已被移除或暂不可读")?;
    if !metadata.is_file() || metadata.len() > 20 * 1024 * 1024 {
        return Err("请选择不超过 20 MB 的图片".into());
    }
    let bytes = std::fs::read(target).map_err(|e| e.to_string())?;
    let format = image::guess_format(&bytes).map_err(|_| "文件不是可预览的图片")?;
    // Decode within limits, then return PNG so MIME and payload agree.
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(160 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().map_err(|_| "图片损坏或尺寸过大")?;
    let image = if let Some(side) =
        max_side.filter(|side| image.width() > *side || image.height() > *side)
    {
        image.thumbnail(side, side)
    } else {
        image
    };
    let (width, height) = (image.width(), image.height());
    let mut output = std::io::Cursor::new(Vec::new());
    image
        .write_to(&mut output, image::ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    if output.get_ref().len() > 16 * 1024 * 1024 {
        return Err("图片解码后过大".into());
    }
    Ok(
        json!({"data":base64::engine::general_purpose::STANDARD.encode(output.into_inner()),"mime":"image/png","width":width,"height":height}),
    )
}

/// Resolve imports by session and id, never by an arbitrary path from the renderer.
pub fn chat_attachment(
    state_file: &std::path::Path,
    session_id: &str,
    attachment_id: &str,
) -> Result<Value, String> {
    asset_file(&chat_attachment_path(state_file, session_id, attachment_id)?)
}
pub fn chat_attachment_path(
    state_file: &std::path::Path,
    session_id: &str,
    attachment_id: &str,
) -> Result<std::path::PathBuf, String> {
    crate::data_paths::valid_id(session_id)?;
    let bytes = std::fs::read(state_file).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "会话不存在".to_owned()
        } else {
            error.to_string()
        }
    })?;
    let snapshot: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    let session = snapshot["sessions"]
        .as_array()
        .and_then(|items| items.iter().find(|s| s["id"] == session_id))
        .ok_or("会话不存在")?;
    let attachment = session["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|message| message["role"] == "user")
        .flat_map(|message| message["attachments"].as_array().into_iter().flatten())
        .find(|item| item["id"] == attachment_id)
        .ok_or("此来源不属于当前会话")?;
    imported_attachment_path(state_file, &snapshot, attachment_id, attachment)
}

/// The caller must find this attachment in a user message in the requested session.
pub(crate) fn imported_attachment_path(
    state_file: &std::path::Path,
    snapshot: &Value,
    attachment_id: &str,
    attachment: &Value,
) -> Result<std::path::PathBuf, String> {
    use std::path::Path;

    if attachment_id.is_empty()
        || !attachment_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("来源标识无效".into());
    }
    let path = Path::new(attachment["path"].as_str().ok_or("来源路径不存在")?);
    let name = path.file_name().ok_or("附件路径无效")?;
    let suffix = Path::new("attachments").join(attachment_id).join(name);
    let wrong_root = "来源路径不属于当前会话";
    let source_root = path
        .ancestors()
        .nth(3)
        .filter(|root| path.is_absolute() && root.join(&suffix) == path)
        .ok_or(wrong_root)?;
    let data = state_file.parent().ok_or("附件目录不存在")?;
    let canonical_data = data.canonicalize().map_err(|error| error.to_string())?;
    let app_location = source_root
        .strip_prefix(data)
        .or_else(|_| source_root.strip_prefix(&canonical_data))
        .ok()
        .map(|relative| relative.iter().map(std::ffi::OsStr::to_str).collect::<Vec<_>>());
    // A sent message can retain imports from another draft or an earlier project association.
    let expected_root = match app_location.as_deref() {
        Some([]) => canonical_data,
        Some([Some("chats"), Some(id)]) => {
            crate::data_paths::valid_id(id)?;
            let root = canonical_data
                .join("chats")
                .join(id)
                .canonicalize()
                .map_err(|_| "附件已被移除或暂不可读")?;
            if !root.starts_with(canonical_data) {
                return Err(wrong_root.into());
            }
            root
        }
        Some([Some("projects"), Some(project), Some(".lumo"), Some("sessions"), Some(id)]) => {
            crate::data_paths::valid_id(project)?;
            let base = canonical_data.join("projects").join(project);
            let root = crate::data_paths::existing_session_content(&base, id)?;
            if !root.starts_with(base) {
                return Err(wrong_root.into());
            }
            root
        }
        _ => legacy_attachment_root(snapshot, source_root).ok_or(wrong_root)?,
    };
    let file = path.canonicalize().map_err(|_| "附件已被移除或暂不可读")?;
    if file != expected_root.join(suffix) || !file.is_file() {
        return Err(wrong_root.into());
    }
    Ok(file)
}

fn legacy_attachment_root(snapshot: &Value, source_root: &std::path::Path) -> Option<std::path::PathBuf> {
    use std::path::Path;

    let id = source_root.file_name()?.to_str()?;
    crate::data_paths::valid_id(id).ok()?;
    let relative = Path::new(".lumo/sessions").join(id);
    let project_dir = if source_root.parent()?.file_name()?.to_str()? == "chats" {
        source_root
    } else {
        source_root.ancestors().nth(3).filter(|base| base.join(&relative) == source_root)?
    };
    let mut projects = snapshot["workspaces"]
        .as_array()?
        .iter()
        .flat_map(|project| {
            let path = if project["roots"].is_array() { None } else { project["path"].as_str() };
            [project["legacyPath"].as_str(), path].into_iter().flatten()
        })
        .map(Path::new)
        .filter(|base| base.is_absolute());
    let project = if let Some(base) = projects
        .clone()
        .find(|base| dunce::simplified(base) == dunce::simplified(project_dir))
    {
        base.canonicalize().ok()?
    } else {
        projects.find_map(|base| {
            let canonical = base.canonicalize().ok()?;
            (project_dir == canonical).then_some(canonical)
        })?
    };
    crate::data_paths::existing_session_content(&project, id).ok()
}

#[cfg(test)]
mod source_tests {
    use super::*;
    #[test]
    fn history_images_use_only_the_requested_session_and_keep_attachment_access() {
        let root = std::env::temp_dir().join(format!("lumo-images-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("workspace.json");
        let picture = root.join("image.png");
        image::RgbImage::new(2, 3).save(&picture).unwrap();
        let snapshot = json!({
            "version":1, "agents":[], "profiles":[], "plugins":[], "resources":[],
            "roles":[], "workspaces":[], "sessions":[
                {"id":"owner", "directory":root, "messages":[{
                    "id":"message", "role":"assistant",
                    "attachments":[{"id":"attachment","mime":"image/png","path":picture}],
                    "blocks":[
                        {"id":"tool","type":"tool","text":json!({"type":"imageView","path":"image.png"}).to_string()},
                        {"type":"text","text":"x".repeat(8192)}
                    ]
                }]},
                {"id":"other","directory":root,"messages":[{"id":"second","blocks":[{"type":"text","text":"y".repeat(8192)}]}]}
            ]
        });
        crate::workspace_history::save(&file, &snapshot).unwrap();
        let mut disk: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert!(disk["sessions"][0]["messages"][0]["_history"].is_array());
        assert!(tool_image_path(&file, "other", "image.png").is_err());
        disk["sessions"][1]["messages"][0]["_history"] = json!(["0".repeat(64)]);
        std::fs::write(&file, disk.to_string()).unwrap();
        assert_eq!(
            tool_image_path(&file, "owner", "image.png").unwrap(),
            picture
        );
        assert!(tool_image_path(&file, "owner", "unlisted.png").is_err());
        assert_eq!(
            message_image(&file, "owner", "message", "tool", false, true).unwrap()["width"],
            2
        );
        disk["sessions"][0]["messages"][0]["_history"] = json!(["0".repeat(64)]);
        std::fs::write(&file, disk.to_string()).unwrap();
        assert!(tool_image_path(&file, "owner", "image.png").is_err());
        assert_eq!(
            message_image(&file, "owner", "message", "attachment", true, true).unwrap()["height"],
            3
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn imported_source_requires_session_membership_and_managed_path() {
        let root = std::env::temp_dir().join(format!("lumo-source-{}", uuid::Uuid::new_v4()));
        let attachment = crate::attachments::save(&root, "notes.md", b"source content").unwrap();
        let file = root.join("workspace.json");
        let mut state = json!({"sessions":[{"id":"owner","messages":[{"role":"user","attachments":[attachment]}]},{"id":"other","messages":[]}]});
        let id = state["sessions"][0]["messages"][0]["attachments"][0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(
            chat_attachment(&file, "owner", &id).unwrap_err(),
            "会话不存在"
        );
        std::fs::write(&file, state.to_string()).unwrap();
        assert!(
            chat_attachment(&file, "owner", &id).unwrap()["data"]
                .as_str()
                .unwrap()
                .len()
                > 0
        );
        assert!(chat_attachment(&file, "other", &id).is_err());
        assert!(chat_attachment(&file, "owner", "../outside").is_err());
        // Offline projects must not prevent reading existing global attachments.
        state["workspaces"] = json!([{"id":"project","path":root.join("offline")}]);
        state["sessions"][0]["workspaceId"] = json!("project");
        std::fs::write(&file, state.to_string()).unwrap();
        assert!(chat_attachment(&file, "owner", &id).is_ok());
        // New project attachments are still tied to the saved session membership.
        let project = root.join("project");
        std::fs::create_dir(&project).unwrap();
        state["workspaces"][0]["path"] = json!(project);
        std::fs::write(&file, state.to_string()).unwrap();
        let scoped = crate::data_paths::attachment_root(&file, Some("owner")).unwrap();
        let attachment = crate::attachments::save(&scoped, "brief.md", b"project source").unwrap();
        let scoped_id = attachment.id.clone();
        state["sessions"][0]["messages"][0]["attachments"] = json!([attachment]);
        std::fs::write(&file, state.to_string()).unwrap();
        assert!(chat_attachment(&file, "owner", &scoped_id).is_ok());
        assert!(chat_attachment(&file, "other", &scoped_id).is_err());
        // Editing a legacy project may remove every code directory; old sources stay readable.
        state["workspaces"][0]["legacyPath"] = json!(project);
        state["workspaces"][0]["roots"] = json!([]);
        state["workspaces"][0]["path"] = json!(root.join("projects/project"));
        std::fs::write(&file, state.to_string()).unwrap();
        assert!(chat_attachment(&file, "owner", &scoped_id).is_ok());
        let managed = crate::data_paths::attachment_root(&file, Some("owner")).unwrap();
        assert!(managed.starts_with(root.canonicalize().unwrap().join("projects/project")));
        assert!(chat_attachment(&file, "other", &scoped_id).is_err());
        state["sessions"][0]["messages"][0]["attachments"][0]["path"] = json!(file);
        std::fs::write(&file, state.to_string()).unwrap();
        assert!(chat_attachment(&file, "owner", &scoped_id).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sent_images_remain_readable_from_their_original_import_location() {
        let root = std::env::temp_dir().join(format!("lumo-sent-image-{}", uuid::Uuid::new_v4()));
        let file = root.join("workspace.json");
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(2, 3)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let project = root.join("legacy-project");
        std::fs::create_dir_all(&project).unwrap();
        let direct = root.join("external/chats/source");
        std::fs::create_dir_all(&direct).unwrap();
        #[cfg(unix)]
        {
            let chats = root.join("chat-storage");
            std::fs::create_dir_all(&chats).unwrap();
            std::os::unix::fs::symlink(chats, root.join("chats")).unwrap();
            for base in [&project, &root.join("projects/new")] {
                let storage = base.join("lumo-data");
                std::fs::create_dir_all(&storage).unwrap();
                std::os::unix::fs::symlink(storage, base.join(".lumo")).unwrap();
            }
        }
        let mut snapshot = json!({
            "workspaces": [{"id":"old", "path":project}, {"id":"new", "roots":[]}, {"id":"direct", "path":direct}],
            "sessions": [
                {"id":"source", "workspaceId":"old", "messages":[]},
                {"id":"target", "workspaceId":"new", "messages":[{"role":"user"}]}
            ]
        });

        for workspace_id in ["old", "", "new", "direct"] {
            snapshot["sessions"][0]["workspaceId"] = json!(workspace_id);
            std::fs::write(&file, snapshot.to_string()).unwrap();
            let import_root = crate::data_paths::attachment_root(&file, Some("source")).unwrap();
            let attachment =
                crate::attachments::save(&import_root, "photo.png", png.get_ref()).unwrap();
            snapshot["sessions"][1]["messages"][0]["attachments"] = json!([attachment]);
            std::fs::write(&file, snapshot.to_string()).unwrap();

            let path = chat_attachment_path(&file, "target", &attachment.id).unwrap();
            assert_eq!(std::fs::read(path).unwrap(), *png.get_ref());
            assert_eq!(
                chat_attachment(&file, "target", &attachment.id).unwrap()["data"],
                base64::engine::general_purpose::STANDARD.encode(png.get_ref())
            );
            assert_eq!(
                chat_attachment_path(&file, "source", &attachment.id).unwrap_err(),
                "此来源不属于当前会话"
            );

            std::fs::remove_file(&attachment.path).unwrap();
            assert!(chat_attachment_path(&file, "target", &attachment.id).is_err());

            #[cfg(unix)]
            {
                // Even an attachment directory with the right ID must stay inside its storage root.
                let attachment_dir = std::path::Path::new(&attachment.path).parent().unwrap();
                std::fs::remove_dir(attachment_dir).unwrap();
                let external_dir = root.join("external");
                std::fs::create_dir_all(&external_dir).unwrap();
                std::fs::write(external_dir.join("photo.png"), png.get_ref()).unwrap();
                std::os::unix::fs::symlink(external_dir, attachment_dir).unwrap();
                assert!(chat_attachment_path(&file, "target", &attachment.id).is_err());
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
