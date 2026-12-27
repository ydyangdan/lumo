use super::*;
use crate::checkpoints::windows::{FileLock, Ledger, PrivateDirectory};

// GetDriveTypeW also returns a fixed-drive classification for other local
// filesystems. Conversely a mapped network drive may report NTFS.
const DRIVE_FIXED: u32 = 3;
fn supported_volume(kind: u32, filesystem: &[u16]) -> bool {
    kind == DRIVE_FIXED && filesystem.iter().copied().eq("NTFS".encode_utf16())
}

fn local_ntfs(path: &Path) -> Result<bool, String> {
    use std::{
        os::windows::ffi::OsStrExt,
        path::{Component, Prefix},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetDriveTypeW, GetVolumeInformationW, GetVolumePathNameW,
    };
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Ok(false);
    };
    if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) || !path.is_absolute() {
        return Ok(false);
    }
    // Query the containing volume, not just the drive letter. The writer
    // independently pins all ancestors and refuses reparse points.
    let units: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut root = vec![0u16; units.len() + 1];
    let ok = unsafe { GetVolumePathNameW(units.as_ptr(), root.as_mut_ptr(), root.len() as u32) };
    if ok == 0 {
        return Err(format!(
            "Windows 工作区卷查询失败：{}",
            std::io::Error::last_os_error()
        ));
    }
    let kind = unsafe { GetDriveTypeW(root.as_ptr()) };
    if kind <= 1 {
        return Err("无法确定工作区所在的 Windows 磁盘类型".into());
    }
    if kind != DRIVE_FIXED {
        return Ok(false);
    }
    let mut name = [0u16; 64];
    let ok = unsafe {
        GetVolumeInformationW(
            root.as_ptr(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            name.as_mut_ptr(),
            name.len() as u32,
        )
    };
    if ok == 0 {
        return Err(format!(
            "Windows 文件系统查询失败：{}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(supported_volume(
        kind,
        name.split(|n| *n == 0).next().unwrap_or_default(),
    ))
}

const UNKNOWN: &str = "无法确认 Git 工作区身份，请检查 Git 后重试。";

// Git may be missing from the desktop PATH. Recognize only an ordinary
// repository; never follow a gitfile or trust a reparse point. Skip stale
// markers without hiding a possible outer repository.
fn ordinary_marker(path: &Path) -> Result<bool, String> {
    use crate::checkpoints::windows::{Anchor, Kind, Lookup};
    use std::{
        io::Read,
        os::windows::fs::{MetadataExt, OpenOptionsExt},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let info = fs::symlink_metadata(path).map_err(failure)?;
    if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("无法验证 Windows 工作区的 Git 重解析点".into());
    }
    if info.is_dir() {
        let git = Anchor::open(path)?;
        let mut found = 0;
        for (name, kind) in [
            ("HEAD", Kind::File),
            ("objects", Kind::Directory),
            ("refs", Kind::Directory),
        ] {
            match git.try_clone()?.lookup(name)? {
                Lookup::Found(entry) if entry.kind == kind => found += 1,
                Lookup::Missing => (),
                _ => return Err(UNKNOWN.into()),
            }
        }
        if !matches!(git.lookup("commondir")?, Lookup::Missing) {
            return Err(UNKNOWN.into());
        }
        return match found {
            0 => Ok(false),
            3 => Ok(true),
            _ => Err(UNKNOWN.into()),
        };
    }
    let mut prefix = Vec::new();
    fs::File::options()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(failure)?
        .take(8)
        .read_to_end(&mut prefix)
        .map_err(failure)?;
    if prefix == b"gitdir: " {
        return Err(UNKNOWN.into());
    }
    Ok(false)
}

// A queued cwd can outlive a rename. Ignore it only if the nearest live
// ancestor is outside this worktree and the next component is still missing.
// Pin the original path so a junction or concurrent replacement cannot be
// mistaken for a deleted directory.
pub(in crate::checkpoints::activity) fn missing_worktree(
    path: &Path,
    root: &Path,
) -> Result<bool, String> {
    use crate::checkpoints::windows::{valid_component, Anchor, Lookup};
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return Err(UNKNOWN.into());
    }
    let _worktree = Anchor::open(root)?;
    for missing in path.ancestors() {
        let parent = missing.parent().ok_or(UNKNOWN)?;
        let name = missing
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or(UNKNOWN)?;
        valid_component(name)?;
        let resolved = match fs::canonicalize(parent) {
            Ok(dir) => dir,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(failure(e)),
        };
        let pinned = Anchor::open(parent)?;
        if !local_ntfs(&resolved)?
            || pinned.identity()? != Anchor::open(&resolved)?.identity()?
            || !matches!(pinned.try_clone()?.lookup(name)?, Lookup::Missing)
        {
            return Err(UNKNOWN.into());
        }
        if !resolved.starts_with(root) {
            return Ok(false);
        }
        // Only a surviving, independent nested repository can exempt a
        // missing child inside root. No Git process for ordinary paths.
        for nested in resolved.ancestors().take_while(|p| *p != root) {
            let marker = nested.join(".git");
            match fs::symlink_metadata(&marker) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(failure(e)),
                Ok(_) => (),
            }
            let _git = Anchor::open(&marker)?;
            if !ordinary_marker(&marker)? {
                return Ok(true);
            }
            let probe = git::Git {
                cwd: resolved.clone(),
                deadline: Instant::now() + TIME_LIMIT,
            };
            let Ok(paths) = probe.text(&["rev-parse", "--show-toplevel", "--absolute-git-dir"])
            else {
                return Ok(true);
            };
            let mut lines = paths.lines();
            let (Some(top), Some(git_dir), None) = (lines.next(), lines.next(), lines.next())
            else {
                return Ok(true);
            };
            // Keep the parent and .git pinned through the probe and recheck
            // the missing component before allowing the outer restore.
            return Ok(fs::canonicalize(top).map_err(failure)? != nested
                || fs::canonicalize(git_dir).map_err(failure)? != marker
                || !matches!(pinned.lookup(name)?, Lookup::Missing));
        }
        return Ok(true);
    }
    Err(UNKNOWN.into())
}

// Unsupported storage remains usable for chat, but cannot supply restore
// evidence. Once a scope is admitted all errors from the lock remain fatal.
pub(in crate::checkpoints::activity) fn writer_scope(
    cwd: &str,
) -> Result<Option<Registration>, String> {
    let path = fs::canonicalize(cwd).map_err(|_| "活动工作目录不存在")?;
    let mut markers = Vec::new();
    for root in path.ancestors() {
        let git = root.join(".git");
        if git.try_exists().map_err(failure)? {
            markers.push((root, git));
        }
    }
    if markers.is_empty() || !local_ntfs(&path)? {
        return Ok(None);
    }
    let registration = if let Some(scope) = discover(cwd)? {
        // A custom core.worktree must not pick a different lock from the
        // ordinary .git fallback for the very same directory.
        if markers[0].1.is_dir()
            && scope.git == fs::canonicalize(&markers[0].1).map_err(failure)?
            && scope.root != markers[0].0
        {
            return Err(UNKNOWN.into());
        }
        Registration {
            scope,
            verified_by_git: true,
        }
    } else {
        let mut candidate = None;
        for (root, git) in markers {
            if ordinary_marker(&git)? {
                if candidate.is_some() {
                    return Err(UNKNOWN.into());
                }
                candidate = Some((root, git));
            }
        }
        let Some((root, git)) = candidate else {
            return Ok(None);
        };
        Registration {
            scope: identify(root.to_owned(), fs::canonicalize(git).map_err(failure)?)?,
            verified_by_git: false,
        }
    };
    let scope = &registration.scope;
    let home = scope
        .runtime
        .parent()
        .and_then(Path::parent)
        .ok_or("工作区活动目录无效")?;
    for directory in [
        &scope.root,
        &scope.git,
        &fs::canonicalize(home).map_err(failure)?,
    ] {
        if !local_ntfs(directory)? {
            return Ok(None);
        }
    }
    Ok(Some(registration))
}

pub(in crate::checkpoints::activity) struct Lock {
    pub scope: Scope,
    file: FileLock,
    directory: PrivateDirectory,
}
impl Lock {
    pub fn open(scope: Scope) -> Result<Self, String> {
        let base = scope.runtime.parent().ok_or("工作区活动目录无效")?;
        let name = scope
            .runtime
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("工作区活动目录名称无效")?;
        let directory = PrivateDirectory::open_or_create(base)?.open_child(name)?;
        let file = FileLock::new(directory.file("restore.lock", false)?);
        Ok(Self {
            scope,
            file,
            directory,
        })
    }
    pub fn try_exclusive(&self) -> Result<bool, String> {
        self.file.exclusive()
    }
    pub fn wait_exclusive(&self) -> Result<bool, String> {
        for _ in 0..40 {
            if self.try_exclusive()? {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(false)
    }
    pub fn shared(&self) -> Result<(), String> {
        for _ in 0..20 {
            if self.file.shared()? {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Err("工作区正在恢复，暂时不能启动任务或终端。".into())
    }
    pub fn db(&self) -> Result<Ledger, String> {
        let db = Ledger::open(&self.directory, &self.scope.runtime.join("activity.sqlite"))?;
        initialize(&db)?;
        Ok(db)
    }
}

#[cfg(test)]
mod tests;
