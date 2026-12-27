//! Windows implementation of the common persistent file transaction.
use super::*;
use crate::checkpoints::windows::{
    self, Kind, Lookup, MutableDirectory as Directory, MutableEntry,
};

pub(super) struct Locked {
    root: Directory,
    git: Directory,
    root_path: std::path::PathBuf,
    git_path: std::path::PathBuf,
    lock: activity::Exclusive,
}
impl Locked {
    pub fn acquire(root: &str, git: &str) -> Result<Self, String> {
        let root_path = std::path::PathBuf::from(root);
        let git_path = std::path::PathBuf::from(git);
        let root = Directory::open(&root_path)?;
        let git = Directory::open(&git_path)?;
        if !root.identity()?.same_volume(&git.identity()?) {
            return Err("Windows 恢复不允许跨卷备份".into());
        }
        let lock = activity::exclusive(
            root_path.to_str().ok_or("工作区路径编码无效")?,
            git_path.to_str().ok_or("Git 路径编码无效")?,
        )?;
        Ok(Self {
            root,
            git,
            root_path,
            git_path,
            lock,
        })
    }
    pub fn identities(&self) -> Result<(Identity, Identity), String> {
        Ok((self.root.identity()?, self.git.identity()?))
    }
    pub fn claim_barrier(&self, store: &HostStore, id: &str) -> Result<(), String> {
        self.lock.begin_restore(store, id)
    }
    pub fn finish_barrier(&self, store: &HostStore, id: &str) -> Result<(), String> {
        self.lock.restore_state(store, id, "compensated", true)
    }
    pub fn create(self, journal: &Journal) -> Result<Backend, String> {
        if self.identities()? != (journal.root_identity.clone(), journal.git_identity.clone()) {
            return Err("Windows 工作区或 Git 目录身份发生变化".into());
        }
        let stage = self.git.private_child(&journal.stage, true)?;
        Ok(Backend {
            locked: self,
            stage,
        })
    }
    pub fn open(self, journal: &Journal, require_identity: bool) -> Result<Backend, String> {
        if self.identities()? != (journal.root_identity.clone(), journal.git_identity.clone()) {
            return Err("Windows 工作区或 Git 目录身份发生变化".into());
        }
        let stage = self.git.private_child(&journal.stage, false)?;
        if require_identity && journal.stage_identity.as_ref() != Some(&stage.identity()?) {
            return Err("Windows 恢复备份目录已被替换，未读取或修改备份".into());
        }
        Ok(Backend {
            locked: self,
            stage,
        })
    }
}

pub(super) struct Backend {
    locked: Locked,
    stage: Directory,
}
impl Backend {
    pub fn affected_sessions(
        &self,
        store: &HostStore,
        snapshot: &serde_json::Value,
    ) -> Result<Vec<String>, String> {
        self.locked.lock.affected_sessions(store, snapshot)
    }
    pub fn advance_native(
        &self,
        store: &HostStore,
        id: &str,
        request: &crate::types::RunRequest,
        session: &str,
        thread: &str,
    ) -> Result<activity::native::Stamp, String> {
        self.locked
            .lock
            .advance_native(store, id, request, session, thread)
    }
    pub fn applied_barrier(&self, store: &HostStore, id: &str) -> Result<(), String> {
        self.locked
            .lock
            .restore_state(store, id, "files-applied", false)
    }
    pub fn finish_barrier(&self, store: &HostStore, id: &str) -> Result<(), String> {
        self.locked.finish_barrier(store, id)
    }
    pub fn stage_identity(&self) -> Result<Identity, String> {
        self.stage.identity()
    }
    fn parent_optional(&self, address: &Address) -> Result<Option<(Directory, String)>, String> {
        if Directory::open(&self.locked.root_path)?.identity()? != self.locked.root.identity()?
            || Directory::open(&self.locked.git_path)?.identity()? != self.locked.git.identity()?
        {
            return Err("Windows 恢复期间工作区或 Git 根目录被替换".into());
        }
        if address.area == Area::Worktree {
            git::valid_path(&address.path)?;
        } else {
            windows::valid_component(&address.path)?;
            if address.area == Area::Git
                && !["index", "index.lock"].contains(&address.path.as_str())
            {
                return Err("Windows 恢复日志包含不允许写入的 Git 路径".into());
            }
        }
        let base = match address.area {
            Area::Worktree => &self.locked.root,
            Area::Git => &self.locked.git,
            Area::Stage => &self.stage,
        };
        let (parent, name) = address.path.rsplit_once('/').unwrap_or(("", &address.path));
        let directory = if parent.is_empty() {
            Some(base.try_clone()?)
        } else {
            base.directory(parent)?
        };
        Ok(directory.map(|directory| (directory, name.to_string())))
    }
    fn parent(&self, address: &Address) -> Result<(Directory, String), String> {
        self.parent_optional(address)?
            .ok_or_else(|| "Windows 恢复父目录已消失".into())
    }
    pub fn inspect(&self, address: &Address, format: &str) -> Result<Option<Node>, String> {
        let Some((parent, name)) = self.parent_optional(address)? else {
            return Ok(None);
        };
        match parent.lookup(&name)? {
            Lookup::Missing => Ok(None),
            Lookup::Blocked(_) => Err("Windows 恢复父路径包含普通文件".into()),
            Lookup::Found(node) => {
                let identity = node.identity()?;
                let spec = if node.kind == Kind::Directory {
                    if !node.entries()?.is_empty() {
                        return Err("Windows 恢复目录出现新内容，不能移动或覆盖".into());
                    }
                    Spec::Directory
                } else {
                    Spec::bytes(format, &node.read(MAX_FILE.max(MAX_INDEX))?)
                };
                Ok(Some(Node { identity, spec }))
            }
        }
    }
    pub fn move_node(
        &self,
        from: &Address,
        to: &Address,
        expected: &Node,
        format: &str,
        purpose: MovePurpose,
    ) -> Result<(), String> {
        if (from.area == Area::Stage) == (to.area == Area::Stage) {
            return Err("Windows 恢复移动必须经过私有备份目录".into());
        }
        let (source, name) = self.parent(from)?;
        let (target, target_name) = self.parent(to)?;
        let publish = matches!(purpose, MovePurpose::Apply) && from.area == Area::Stage;
        let entry = if publish {
            source.publication_entry(&name, &expected.identity)?
        } else {
            source.entry(&name, Some(&expected.identity))?
        }
        .ok_or("Windows 恢复源对象已不存在")?;
        if pinned(&entry, format)? != *expected {
            return Err("Windows 恢复源内容在持久记录之后改变，未移动文件".into());
        }
        let moved = if publish {
            entry.publish_to(&target, &target_name)?
        } else {
            entry.rename_to(&target, &target_name)?
        };
        if pinned(&moved, format)? != *expected {
            return Err("Windows 恢复移动后的内容或身份不一致，已保留事务现场".into());
        }
        Ok(())
    }
    pub fn prepare(
        &self,
        token: &str,
        spec: &Spec,
        bytes: &[u8],
        format: &str,
    ) -> Result<Node, String> {
        windows::valid_component(token)?;
        let entry = match spec {
            Spec::Directory if bytes.is_empty() => self.stage.create_directory(token)?,
            Spec::Directory => return Err("Windows 恢复目录不能包含文件数据".into()),
            Spec::File { mode, .. } if mode != "100644" => {
                return Err("Windows 恢复尚未验证此文件模式或符号链接，未安装目标文件".into())
            }
            Spec::File { .. } => {
                if &Spec::bytes(format, bytes) != spec {
                    return Err("Windows 恢复准备内容与检查点不一致".into());
                }
                self.stage.create_file(token, bytes)?
            }
        };
        let node = pinned(&entry, format)?;
        if &node.spec != spec {
            return Err("Windows 恢复准备内容校验失败".into());
        }
        Ok(node)
    }
    pub fn children(&self, address: &Address) -> Result<Vec<String>, String> {
        let (parent, name) = self.parent(address)?;
        match parent.lookup(&name)? {
            Lookup::Found(node) if node.kind == Kind::Directory => {
                Ok(node.entries()?.into_iter().map(|(name, _)| name).collect())
            }
            _ => Err("Windows 恢复枚举的目录已消失或改变".into()),
        }
    }
    pub fn is_directory(&self, address: &Address) -> Result<Option<bool>, String> {
        let Some((parent, name)) = self.parent_optional(address)? else {
            return Ok(None);
        };
        match parent.lookup(&name)? {
            Lookup::Missing => Ok(None),
            Lookup::Found(node) => Ok(Some(node.kind == Kind::Directory)),
            Lookup::Blocked(_) => Err("Windows 恢复父路径包含普通文件".into()),
        }
    }
}
fn pinned(entry: &MutableEntry, format: &str) -> Result<Node, String> {
    let identity = entry.identity()?;
    let spec = if entry.kind() == Kind::Directory {
        if !entry.children()?.is_empty() {
            return Err("Windows 恢复目录出现新内容，未移动或覆盖".into());
        }
        Spec::Directory
    } else {
        Spec::bytes(format, &entry.read()?)
    };
    Ok(Node { identity, spec })
}

#[cfg(test)]
#[path = "windows/tests.rs"]
mod tests;
