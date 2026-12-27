//! File/index transaction behind the public restore lifecycle coordinator.
//! Native fork, execution quiescence and session publication remain separate
//! responsibilities, with durable barriers held across their transitions.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

#[cfg(not(windows))]
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Identity {
    dev: u64,
    ino: u64,
}
#[cfg(not(windows))]
impl Identity {
    fn same_volume(&self, other: &Self) -> bool {
        self.dev == other.dev
    }
}
#[cfg(windows)]
type Identity = crate::checkpoints::windows::Identity;

#[derive(Clone, Copy)]
enum MovePurpose {
    Apply,
    Compensate,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Area {
    Worktree,
    Git,
    Stage,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Address {
    area: Area,
    path: String,
}
impl Address {
    fn stage(path: &str) -> Self {
        Self {
            area: Area::Stage,
            path: path.into(),
        }
    }
    fn worktree(path: &str) -> Self {
        Self {
            area: Area::Worktree,
            path: path.into(),
        }
    }
    fn git(path: &str) -> Self {
        Self {
            area: Area::Git,
            path: path.into(),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Spec {
    File {
        mode: String,
        oid: String,
        size: u64,
    },
    Directory,
}
impl Spec {
    fn entry(e: &Entry) -> Self {
        Self::File {
            mode: e.mode.clone(),
            oid: e.oid.clone(),
            size: e.size,
        }
    }
    fn bytes(format: &str, bytes: &[u8]) -> Self {
        Self::File {
            mode: "100644".into(),
            oid: git::oid(format, bytes),
            size: bytes.len() as u64,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Node {
    identity: Identity,
    spec: Spec,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum MoveState {
    Planned,
    Moved,
    Reversing,
    Reversed,
}
impl MoveState {
    fn key(&self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::Moved => "moved",
            Self::Reversing => "reversing",
            Self::Reversed => "reversed",
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Move {
    sequence: u32,
    from: Address,
    to: Address,
    node: Node,
    state: MoveState,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(in crate::checkpoints) struct Journal {
    version: u8,
    stage: String,
    format: String,
    root_identity: Identity,
    git_identity: Identity,
    stage_identity: Option<Identity>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod filesystem;
#[cfg(windows)]
#[path = "writer/windows.rs"]
mod filesystem;
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[allow(dead_code)]
mod transaction;
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[allow(unused_imports)]
pub(super) use transaction::{apply, compensate, publication_guard};

#[cfg(test)]
#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod tests;
