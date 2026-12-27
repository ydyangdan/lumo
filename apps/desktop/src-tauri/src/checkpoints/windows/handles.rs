use super::{names, security::Descriptor};
use crate::checkpoints::{failure, MAX_FILES};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io,
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        fs::FileExt,
        io::{AsRawHandle, FromRawHandle},
    },
    path::{Component, Path, Prefix},
    ptr,
    sync::Arc,
};
use windows_sys::{
    Wdk::{
        Foundation::OBJECT_ATTRIBUTES,
        Storage::FileSystem::{
            FileNamesInformation, NtCreateFile, NtQueryDirectoryFile, FILE_CREATE,
            FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_IF,
            FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
        },
    },
    Win32::{
        Foundation::{
            RtlNtStatusToDosError, ERROR_HANDLE_EOF, ERROR_INSUFFICIENT_BUFFER, ERROR_MORE_DATA,
            HANDLE, INVALID_HANDLE_VALUE, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE,
            STATUS_NO_MORE_FILES, UNICODE_STRING,
        },
        Storage::FileSystem::*,
        System::IO::IO_STATUS_BLOCK,
    },
};

/// Keep the entire FILE_ID_128. ReFS identities cannot be truncated to an inode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::checkpoints) struct Identity {
    volume: u64,
    file_id: [u8; 16],
}
impl Identity {
    pub(in crate::checkpoints) fn same_volume(&self, other: &Self) -> bool {
        self.volume == other.volume
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::checkpoints) enum Kind {
    File,
    Directory,
}

/// Directory handles deny delete sharing, pinning every ancestor against
/// replacement. They allow write sharing because Windows must open a target
/// parent for child renames and hardlinks. File reads still deny write/delete
/// sharing. Each component is opened relative to its pinned parent with reparse
/// traversal disabled; directory kinds are rechecked before and after opens.
pub(in crate::checkpoints) struct Anchor {
    chain: Vec<Arc<File>>,
}
pub(in crate::checkpoints) struct Node {
    pub kind: Kind,
    file: Arc<File>,
    _ancestors: Vec<Arc<File>>,
}
pub(in crate::checkpoints) enum Lookup {
    Missing,
    Blocked(String),
    Found(Node),
}

pub(super) fn handle(file: &File) -> HANDLE {
    file.as_raw_handle().cast()
}
pub(super) fn query<T: Default>(
    file: &File,
    class: FILE_INFO_BY_HANDLE_CLASS,
) -> Result<T, String> {
    let mut info = T::default();
    // T is always the corresponding initialized, fixed-size Win32 structure.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            handle(file),
            class,
            (&mut info as *mut T).cast(),
            size_of::<T>() as u32,
        )
    };
    if ok == 0 {
        return Err(format!(
            "Windows 文件句柄查询失败：{}",
            io::Error::last_os_error()
        ));
    }
    Ok(info)
}
pub(super) fn identity(file: &File) -> Result<Identity, String> {
    let id: FILE_ID_INFO = query(file, FileIdInfo)?;
    if id.FileId.Identifier == [0; 16] {
        return Err("Windows 文件系统没有提供稳定的文件身份".into());
    }
    Ok(Identity {
        volume: id.VolumeSerialNumber,
        file_id: id.FileId.Identifier,
    })
}
/// Called immediately after SQLite's native xOpen, before SQLite may read or
/// write the file. Compare the real native handle, not a reopened pathname.
pub(super) unsafe fn verify_sqlite(
    file: *mut rusqlite::ffi::sqlite3_file,
    expected: &File,
) -> bool {
    use std::os::windows::io::BorrowedHandle;
    let Some(methods) = file.as_ref().and_then(|f| f.pMethods.as_ref()) else {
        return false;
    };
    let Some(control) = methods.xFileControl else {
        return false;
    };
    let mut raw: HANDLE = ptr::null_mut();
    if control(
        file,
        rusqlite::ffi::SQLITE_FCNTL_WIN32_GET_HANDLE,
        (&mut raw as *mut HANDLE).cast(),
    ) != rusqlite::ffi::SQLITE_OK
        || raw.is_null()
        || raw == INVALID_HANDLE_VALUE
    {
        return false;
    }
    // Duplicate a borrowed handle instead of taking ownership of SQLite's.
    let Ok(owned) = BorrowedHandle::borrow_raw(raw).try_clone_to_owned() else {
        return false;
    };
    let actual = File::from(owned);
    match (identity(expected), identity(&actual), kind(&actual)) {
        (Ok(a), Ok(b), Ok(Kind::File)) => a == b,
        _ => false,
    }
}
pub(super) fn kind(file: &File) -> Result<Kind, String> {
    if unsafe { GetFileType(handle(file)) } != FILE_TYPE_DISK {
        return Err("Windows 检查点只能读取真实磁盘文件或目录".into());
    }
    let tag: FILE_ATTRIBUTE_TAG_INFO = query(file, FileAttributeTagInfo)?;
    if tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || tag.ReparseTag != 0 {
        return Err(
            "Windows 检查点路径包含重解析点，未跟随符号链接、目录联接或云文件占位符".into(),
        );
    }
    let info: FILE_STANDARD_INFO = query(file, FileStandardInfo)?;
    if info.DeletePending {
        return Err("Windows 检查点路径正在被删除".into());
    }
    Ok(if info.Directory {
        Kind::Directory
    } else {
        Kind::File
    })
}

fn unnamed_stream_size(file: &File) -> Result<Option<u64>, String> {
    for words in [512, 4096, 16384] {
        let mut buffer = vec![0u64; words];
        let ok = unsafe {
            GetFileInformationByHandleEx(
                handle(file),
                FileStreamInfo,
                buffer.as_mut_ptr().cast(),
                (buffer.len() * 8) as u32,
            )
        };
        if ok != 0 {
            let bytes = unsafe {
                std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), buffer.len() * 8)
            };
            return super::streams::unnamed_size(bytes);
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(code) if code == ERROR_HANDLE_EOF as i32 => return Ok(None),
            Some(code)
                if code == ERROR_MORE_DATA as i32 || code == ERROR_INSUFFICIENT_BUFFER as i32 =>
            {
                ()
            }
            _ => {
                return Err(format!(
                    "Windows 无法确认文件数据流完整性，已保留原内容：{error}"
                ))
            }
        }
    }
    Err("Windows 文件数据流记录超过安全检查上限，已保留原内容。".into())
}
pub(super) fn os_error(status: i32) -> io::Error {
    io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32)
}
pub(super) fn verify_name(file: &File, requested: &str) -> Result<(), String> {
    for words in [512, 4096, 16384] {
        let mut buffer = vec![0u64; words];
        let ok = unsafe {
            GetFileInformationByHandleEx(
                handle(file),
                FileNameInfo,
                buffer.as_mut_ptr().cast(),
                (buffer.len() * 8) as u32,
            )
        };
        if ok != 0 {
            let bytes = unsafe {
                std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), buffer.len() * 8)
            };
            return names::opened_name(bytes, requested);
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_MORE_DATA as i32) {
            return Err(format!("Windows 无法校验实际文件名称：{error}"));
        }
    }
    Err("Windows 文件实际名称超过安全读取上限".into())
}
fn open_child(parent: &File, name: &str) -> Result<Option<File>, String> {
    let Some(file) = open_relative(
        parent,
        name,
        ChildOpen {
            access: FILE_GENERIC_READ,
            share: FILE_SHARE_READ,
            disposition: FILE_OPEN,
            options: 0,
            security: None,
        },
    )?
    else {
        return Ok(None);
    };
    if kind(&file)? != Kind::Directory {
        return Ok(Some(file));
    }
    // Keep the first no-delete handle live until the compatible directory
    // handle is verified. There is no close/reopen pathname replacement gap.
    let directory = open_relative(
        parent,
        name,
        ChildOpen {
            access: FILE_GENERIC_READ,
            share: FILE_SHARE_READ | FILE_SHARE_WRITE,
            disposition: FILE_OPEN,
            options: FILE_DIRECTORY_FILE,
            security: None,
        },
    )?
    .ok_or("Windows 固定目录在重新打开时消失")?;
    if identity(&file)? != identity(&directory)? || kind(&directory)? != Kind::Directory {
        return Err("Windows 固定目录身份或类型已改变".into());
    }
    Ok(Some(directory))
}
pub(super) struct ChildOpen<'a> {
    pub access: FILE_ACCESS_RIGHTS,
    pub share: FILE_SHARE_MODE,
    pub disposition: u32,
    pub options: u32,
    pub security: Option<&'a Descriptor>,
}
pub(super) fn open_relative(
    parent: &File,
    name: &str,
    policy: ChildOpen<'_>,
) -> Result<Option<File>, String> {
    if kind(parent)? != Kind::Directory {
        return Err("Windows 固定父路径已不再是普通目录".into());
    }
    names::component(name)?;
    let requested = name;
    let mut units = name.encode_utf16().collect::<Vec<_>>();
    let name = UNICODE_STRING {
        Length: (units.len() * 2) as u16,
        MaximumLength: (units.len() * 2) as u16,
        Buffer: units.as_mut_ptr(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: handle(parent),
        ObjectName: &name,
        Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        SecurityDescriptor: policy.security.map_or(ptr::null(), Descriptor::as_ptr),
        ..Default::default()
    };
    let mut output = ptr::null_mut();
    let mut iosb = IO_STATUS_BLOCK::default();
    let status = unsafe {
        NtCreateFile(
            &mut output,
            policy.access,
            &attributes,
            &mut iosb,
            ptr::null(),
            0,
            policy.share,
            policy.disposition,
            policy.options | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            ptr::null(),
            0,
        )
    };
    if status < 0 {
        let error = os_error(status);
        if error.kind() == io::ErrorKind::NotFound {
            return Ok(None);
        }
        return Err(format!(
            "Windows 检查点目录项无法安全打开（未跟随重解析点）：{error}"
        ));
    }
    // NtCreateFile returns an owned, non-inheritable handle (no OBJ_INHERIT).
    let file = unsafe { File::from_raw_handle(output) };
    if kind(parent)? != Kind::Directory {
        return Err("Windows 固定父目录在打开期间发生类型变化".into());
    }
    verify_name(&file, requested)?;
    Ok(Some(file))
}

impl Anchor {
    pub(super) fn validate(&self) -> Result<(), String> {
        for ancestor in &self.chain {
            if kind(ancestor)? != Kind::Directory {
                return Err("Windows 固定祖先路径已不再是普通目录".into());
            }
        }
        Ok(())
    }
    pub(super) fn file(&self) -> &File {
        self.chain.last().unwrap()
    }
    pub(super) fn node(&self, file: File) -> Result<Node, String> {
        Ok(Node {
            kind: kind(&file)?,
            file: Arc::new(file),
            _ancestors: self.chain.clone(),
        })
    }
    pub(in crate::checkpoints) fn try_clone(&self) -> Result<Self, String> {
        self.validate()?;
        Ok(Self {
            chain: self.chain.clone(),
        })
    }
    pub(super) fn private_directory(
        mut self,
        name: &str,
        security: &Descriptor,
        new: bool,
    ) -> Result<Self, String> {
        let file = open_relative(
            self.chain.last().unwrap(),
            name,
            ChildOpen {
                access: FILE_GENERIC_READ,
                share: FILE_SHARE_READ | FILE_SHARE_WRITE,
                disposition: if new { FILE_CREATE } else { FILE_OPEN_IF },
                options: FILE_DIRECTORY_FILE,
                security: Some(security),
            },
        )?
        .ok_or("Windows 私有目录创建后丢失")?;
        if kind(&file)? != Kind::Directory {
            return Err("Windows 私有路径不是目录".into());
        }
        security.validate(&file)?;
        self.chain.push(Arc::new(file));
        Ok(self)
    }
    pub(super) fn validate_private(&self, security: &Descriptor) -> Result<(), String> {
        self.validate()?;
        let file = self.chain.last().unwrap();
        if kind(file)? != Kind::Directory {
            return Err("Windows 私有目录类型已经改变".into());
        }
        security.validate(file)
    }
    pub(super) fn private_file(
        &self,
        name: &str,
        security: &Descriptor,
        new: bool,
    ) -> Result<File, String> {
        self.validate_private(security)?;
        let file = open_relative(
            self.chain.last().unwrap(),
            name,
            ChildOpen {
                access: FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                share: FILE_SHARE_READ | FILE_SHARE_WRITE,
                disposition: if new { FILE_CREATE } else { FILE_OPEN_IF },
                options: FILE_NON_DIRECTORY_FILE,
                security: Some(security),
            },
        )?
        .ok_or("Windows 私有文件创建后丢失")?;
        if kind(&file)? != Kind::File {
            return Err("Windows 私有记录不是普通文件".into());
        }
        let info: FILE_STANDARD_INFO = query(&file, FileStandardInfo)?;
        if info.NumberOfLinks != 1 {
            return Err("Windows 私有记录包含硬链接，拒绝使用".into());
        }
        security.validate(&file)?;
        Ok(file)
    }
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut parts = path.components();
        let Some(Component::Prefix(prefix)) = parts.next() else {
            return Err("Windows 检查点根目录必须是绝对磁盘路径".into());
        };
        if !matches!(parts.next(), Some(Component::RootDir)) {
            return Err("Windows 检查点根目录不能是驱动器相对路径".into());
        }
        // Start at the drive/share, then open each component relative to the
        // preceding handle. Device namespace and arbitrary NT paths are refused.
        let root = match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => {
                format!("\\\\?\\{}:\\", char::from(drive))
            }
            Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
                let server = server.to_str().ok_or("Windows 服务器名称编码无效")?;
                let share = share.to_str().ok_or("Windows 共享名称编码无效")?;
                names::component(server)?;
                names::component(share)?;
                format!("\\\\?\\UNC\\{server}\\{share}\\")
            }
            _ => return Err("Windows 检查点不能使用设备命名空间".into()),
        };
        let units = std::ffi::OsStr::new(&root)
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let raw = unsafe {
            CreateFileW(
                units.as_ptr(),
                FILE_GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                ptr::null_mut(),
            )
        };
        if raw == INVALID_HANDLE_VALUE {
            return Err(format!(
                "Windows 检查点根目录无法打开：{}",
                io::Error::last_os_error()
            ));
        }
        let root = unsafe { File::from_raw_handle(raw) };
        if kind(&root)? != Kind::Directory {
            return Err("Windows 检查点根路径不是目录".into());
        }
        let mut chain = vec![Arc::new(root)];
        for part in parts {
            let Component::Normal(name) = part else {
                return Err("Windows 检查点根目录包含路径跳转".into());
            };
            let name = name.to_str().ok_or("Windows 检查点目录编码无效")?;
            let file =
                open_child(chain.last().unwrap(), name)?.ok_or("Windows 检查点根目录已不存在")?;
            if kind(&file)? != Kind::Directory {
                return Err("Windows 检查点根路径包含非目录项".into());
            }
            chain.push(Arc::new(file));
        }
        Ok(Self { chain })
    }
    pub fn identity(&self) -> Result<Identity, String> {
        self.validate()?;
        identity(self.chain.last().unwrap())
    }
    pub fn lookup(mut self, path: &str) -> Result<Lookup, String> {
        self.validate()?;
        if path.is_empty() {
            let file = self.chain.pop().unwrap();
            return Ok(Lookup::Found(Node {
                kind: Kind::Directory,
                file,
                _ancestors: self.chain,
            }));
        }
        let parts = names::relative(path)?;
        for (i, name) in parts.iter().enumerate() {
            let Some(file) = open_child(self.chain.last().unwrap(), name)? else {
                return Ok(Lookup::Missing);
            };
            let kind = kind(&file)?;
            if i + 1 == parts.len() {
                return Ok(Lookup::Found(Node {
                    kind,
                    file: Arc::new(file),
                    _ancestors: self.chain,
                }));
            }
            if kind != Kind::Directory {
                return Ok(Lookup::Blocked(parts[..=i].join("/")));
            }
            self.chain.push(Arc::new(file));
        }
        unreachable!("nonempty relative path")
    }
}
impl Node {
    pub(super) fn file(&self) -> &File {
        &self.file
    }
    pub(in crate::checkpoints) fn identity(&self) -> Result<Identity, String> {
        identity(&self.file)
    }
    pub(in crate::checkpoints) fn into_directory(self) -> Result<Anchor, String> {
        if self.kind != Kind::Directory {
            return Err("Windows 恢复父路径不是目录".into());
        }
        let mut chain = self._ancestors;
        chain.push(self.file);
        Ok(Anchor { chain })
    }
    pub(super) fn require_restorable(&self) -> Result<(), String> {
        for ancestor in &self._ancestors {
            if kind(ancestor)? != Kind::Directory {
                return Err("Windows 固定祖先路径已不再是普通目录".into());
            }
        }
        let basic: FILE_BASIC_INFO = query(&self.file, FileBasicInfo)?;
        super::streams::attributes(basic.FileAttributes, self.kind == Kind::Directory)?;
        let info: FILE_STANDARD_INFO = query(&self.file, FileStandardInfo)?;
        let size = unnamed_stream_size(&self.file)?;
        if kind(&self.file)? != self.kind
            || info.DeletePending
            || info.EndOfFile < 0
            || self.kind == Kind::File && size.unwrap_or(0) != info.EndOfFile as u64
            || self.kind == Kind::Directory && size.is_some_and(|size| size != 0)
        {
            return Err("Windows 文件数据流或类型在检查期间改变，已保留原内容。".into());
        }
        Ok(())
    }
    pub fn read(&self, max: u64) -> Result<Vec<u8>, String> {
        if self.kind != Kind::File {
            return Err("Windows 检查点读取目标不是普通文件".into());
        }
        self.require_restorable()?;
        let before: FILE_STANDARD_INFO = query(&self.file, FileStandardInfo)?;
        let basic: FILE_BASIC_INFO = query(&self.file, FileBasicInfo)?;
        if before.EndOfFile < 0 || before.EndOfFile as u64 > max {
            return Err(format!(
                "Windows 检查点文件超过 {max} 字节（{} MiB）安全读取上限",
                max / (1024 * 1024)
            ));
        }
        let mut bytes = Vec::new();
        let limit = max.checked_add(1).ok_or("Windows 检查点读取上限无效")?;
        let mut chunk = [0u8; 65536];
        while (bytes.len() as u64) < limit {
            let capacity = (limit - bytes.len() as u64).min(chunk.len() as u64) as usize;
            let read = self
                .file
                .seek_read(&mut chunk[..capacity], bytes.len() as u64)
                .map_err(failure)?;
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk[..read]);
        }
        let after: FILE_STANDARD_INFO = query(&self.file, FileStandardInfo)?;
        let updated: FILE_BASIC_INFO = query(&self.file, FileBasicInfo)?;
        if bytes.len() as u64 > max
            || bytes.len() as i64 != before.EndOfFile
            || before.EndOfFile != after.EndOfFile
            || after.DeletePending
            || basic.LastWriteTime != updated.LastWriteTime
            || basic.ChangeTime != updated.ChangeTime
            || basic.FileAttributes != updated.FileAttributes
            || kind(&self.file)? != Kind::File
        {
            return Err("Windows 检查点文件在读取期间改变或超过上限".into());
        }
        self.require_restorable()?;
        Ok(bytes)
    }
    pub fn entries(&self) -> Result<Vec<(String, bool)>, String> {
        if self.kind != Kind::Directory {
            return Err("Windows 检查点枚举目标不是目录".into());
        }
        self.require_restorable()?;
        let mut entries = vec![];
        // Aligned storage for the native variable-length directory structure.
        let mut buffer = vec![0u64; 512];
        let mut restart = true;
        loop {
            let mut iosb = IO_STATUS_BLOCK::default();
            let status = unsafe {
                NtQueryDirectoryFile(
                    handle(&self.file),
                    ptr::null_mut(),
                    None,
                    ptr::null(),
                    &mut iosb,
                    buffer.as_mut_ptr().cast(),
                    (buffer.len() * 8) as u32,
                    FileNamesInformation,
                    true,
                    ptr::null(),
                    restart,
                )
            };
            restart = false;
            if status == STATUS_NO_MORE_FILES {
                break;
            }
            if status < 0 {
                return Err(format!("Windows 检查点目录枚举失败：{}", os_error(status)));
            }
            if iosb.Information > buffer.len() * 8 {
                return Err("Windows 目录记录超过缓冲区".into());
            }
            let bytes = unsafe {
                std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), iosb.Information)
            };
            let name = names::directory_name(bytes)?;
            if name == "." || name == ".." {
                continue;
            }
            let file = open_child(&self.file, &name)?.ok_or("Windows 目录内容在检查期间变化")?;
            entries.push((name, kind(&file)? == Kind::Directory));
            if entries.len() > MAX_FILES {
                return Err("Windows 目录条目超过安全检查上限".into());
            }
        }
        entries.sort();
        self.require_restorable()?;
        Ok(entries)
    }
}

#[cfg(test)]
mod tests;
