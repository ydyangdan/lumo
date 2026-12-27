//! Native tests: compiling them is necessary, but is not NTFS/ReFS runtime or
//! power-loss durability evidence.
use super::*;
use std::{
    fs,
    io::Read,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

struct Fixture(std::path::PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("lumo-mutations-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(fs::canonicalize(path).unwrap())
    }
    fn root(&self) -> Directory {
        Directory::open(&self.0).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn exact_source_is_pinned_through_move_and_reverse_without_replacing_target() {
    let f = Fixture::new();
    fs::write(f.0.join("source.txt"), b"original").unwrap();
    fs::write(f.0.join("occupied.txt"), b"do not overwrite").unwrap();
    let root = f.root();
    let stage = root.private_child("stage", true).unwrap();
    let source = root.entry("source.txt", None).unwrap().unwrap();
    let id = source.identity().unwrap();
    assert!(fs::write(f.0.join("source.txt"), b"changed").is_err());
    assert!(source.rename_to(&root, "occupied.txt").is_err());
    assert_eq!(
        fs::read(f.0.join("occupied.txt")).unwrap(),
        b"do not overwrite"
    );
    let source = root.entry("source.txt", Some(&id)).unwrap().unwrap();
    assert_eq!(source.read().unwrap(), b"original");
    let moved = source.rename_to(&stage, "backup").unwrap();
    assert_eq!(moved.identity().unwrap(), id);
    assert_eq!(moved.read().unwrap(), b"original");
    assert!(!f.0.join("source.txt").exists());
    assert!(fs::rename(f.0.join("stage/backup"), f.0.join("stolen")).is_err());
    assert!(fs::rename(f.0.join("stage"), f.0.join("elsewhere")).is_err());
    drop(moved);
    let restored = stage
        .entry("backup", Some(&id))
        .unwrap()
        .unwrap()
        .rename_to(&root, "source.txt")
        .unwrap();
    assert_eq!(restored.identity().unwrap(), id);
    assert_eq!(restored.read().unwrap(), b"original");
    drop((restored, stage, root));
    assert_eq!(fs::read(f.0.join("source.txt")).unwrap(), b"original");
}

#[test]
fn recovery_refuses_replaced_id_and_missing_or_inherited_stage() {
    let f = Fixture::new();
    fs::write(f.0.join("original"), b"old").unwrap();
    let root = f.root();
    let id = root
        .entry("original", None)
        .unwrap()
        .unwrap()
        .identity()
        .unwrap();
    // Keep the old inode allocated so identity reuse cannot weaken this check.
    fs::rename(f.0.join("original"), f.0.join("keep")).unwrap();
    fs::write(f.0.join("original"), b"new").unwrap();
    assert!(root.entry("original", Some(&id)).is_err());
    assert!(root.private_child("missing", false).is_err());
    assert!(!f.0.join("missing").exists());
    fs::create_dir(f.0.join("inherited")).unwrap();
    fs::write(f.0.join("inherited/keep"), b"private is not implicit").unwrap();
    assert!(root.private_child("inherited", false).is_err());
    assert_eq!(fs::read(f.0.join("original")).unwrap(), b"new");
    assert_eq!(
        fs::read(f.0.join("inherited/keep")).unwrap(),
        b"private is not implicit"
    );
}

#[test]
fn unrepresented_streams_and_readonly_sources_remain_untouched() {
    let f = Fixture::new();
    fs::write(f.0.join("stream.txt"), b"main data").unwrap();
    fs::write(f.0.join("stream.txt:extra"), b"keep extra data").unwrap();
    fs::write(f.0.join("readonly.txt"), b"keep readonly data").unwrap();
    let mut permissions = fs::metadata(f.0.join("readonly.txt"))
        .unwrap()
        .permissions();
    permissions.set_readonly(true);
    fs::set_permissions(f.0.join("readonly.txt"), permissions.clone()).unwrap();
    let root = f.root();
    assert!(root.entry("stream.txt", None).is_err());
    assert!(root.entry("readonly.txt", None).is_err());
    drop(root);
    assert_eq!(fs::read(f.0.join("stream.txt")).unwrap(), b"main data");
    assert_eq!(
        fs::read(f.0.join("stream.txt:extra")).unwrap(),
        b"keep extra data"
    );
    assert_eq!(
        fs::read(f.0.join("readonly.txt")).unwrap(),
        b"keep readonly data"
    );
    assert!(fs::metadata(f.0.join("readonly.txt"))
        .unwrap()
        .permissions()
        .readonly());
    permissions.set_readonly(false);
    fs::set_permissions(f.0.join("readonly.txt"), permissions).unwrap();
}

#[test]
fn private_preparation_is_exclusive_bounded_and_repeatably_readable() {
    let f = Fixture::new();
    let root = f.root();
    let stage = root.private_child("stage", true).unwrap();
    assert!(root.create_file("outside-stage", b"no").is_err());
    let entry = stage.create_file("prepared", b"new contents").unwrap();
    assert_eq!(entry.read().unwrap(), b"new contents");
    assert_eq!(entry.read().unwrap(), b"new contents");
    assert!(stage.create_file("prepared", b"overwrite").is_err());
    assert!(stage.create_directory("prepared").is_err());
    let id = entry.identity().unwrap();
    drop(entry);
    let reopened = root.private_child("stage", false).unwrap();
    assert_eq!(reopened.identity().unwrap(), stage.identity().unwrap());
    assert_eq!(
        reopened
            .entry("prepared", Some(&id))
            .unwrap()
            .unwrap()
            .read()
            .unwrap(),
        b"new contents"
    );
    assert!(stage.create_file("x:stream", b"hidden").is_err());
    assert!(stage.create_file("../escape", b"escape").is_err());
    assert!(!f.0.join("outside-stage").exists());
}

#[test]
fn hardlinks_cannot_be_prepared_or_displaced_as_single_owned_files() {
    let f = Fixture::new();
    fs::write(f.0.join("one"), b"shared").unwrap();
    fs::hard_link(f.0.join("one"), f.0.join("two")).unwrap();
    let root = f.root();
    let stage = root.private_child("stage", true).unwrap();
    assert!(root.entry("one", None).is_err());
    fs::hard_link(f.0.join("one"), f.0.join("stage/occupied")).unwrap();
    assert!(stage.create_file("occupied", b"replacement").is_err());
    assert_eq!(fs::read(f.0.join("one")).unwrap(), b"shared");
    assert_eq!(fs::read(f.0.join("two")).unwrap(), b"shared");
    assert_eq!(fs::read(f.0.join("stage/occupied")).unwrap(), b"shared");
}

#[test]
fn empty_directories_move_and_reverse_but_populated_directories_stay_put() {
    let f = Fixture::new();
    fs::create_dir(f.0.join("populated")).unwrap();
    fs::write(f.0.join("populated/keep"), b"kept").unwrap();
    let root = f.root();
    let stage = root.private_child("stage", true).unwrap();
    let populated = root.entry("populated", None).unwrap().unwrap();
    assert!(populated.rename_to(&stage, "not-moved").is_err());
    assert_eq!(fs::read(f.0.join("populated/keep")).unwrap(), b"kept");
    assert!(!f.0.join("stage/not-moved").exists());
    let empty = stage.create_directory("empty").unwrap();
    let id = empty.identity().unwrap();
    let moved = empty.rename_to(&root, "installed").unwrap();
    assert_eq!(moved.identity().unwrap(), id);
    assert!(moved.children().unwrap().is_empty());
    drop(moved);
    drop(
        root.entry("installed", Some(&id))
            .unwrap()
            .unwrap()
            .rename_to(&stage, "empty")
            .unwrap(),
    );
    assert!(!f.0.join("installed").exists());
    assert!(f.0.join("stage/empty").is_dir());
}

#[test]
#[ignore = "requires Windows symlink privilege or developer mode"]
fn refuses_file_and_parent_reparse_points_without_touching_the_target() {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    let f = Fixture::new();
    let outside = Fixture::new();
    fs::write(outside.0.join("keep"), b"outside").unwrap();
    symlink_file(outside.0.join("keep"), f.0.join("file-link")).unwrap();
    symlink_dir(&outside.0, f.0.join("dir-link")).unwrap();
    let root = f.root();
    assert!(root.entry("file-link", None).is_err());
    assert!(root.directory("dir-link").is_err());
    assert!(root.lookup("dir-link/keep").is_err());
    assert_eq!(fs::read(outside.0.join("keep")).unwrap(), b"outside");
    drop(root);
    fs::remove_file(f.0.join("file-link")).unwrap();
    fs::remove_dir(f.0.join("dir-link")).unwrap();
}

#[test]
#[ignore = "Windows move subprocess endpoint, invoked by parent test"]
fn mutation_peer() {
    let path = std::path::PathBuf::from(
        std::env::var_os("LUMO_QA_WINDOWS_MUTATION_ROOT").expect("fixture only"),
    );
    let root = Directory::open(&path).unwrap();
    let stage = root.private_child("stage", false).unwrap();
    let moved = root
        .entry("source", None)
        .unwrap()
        .unwrap()
        .rename_to(&stage, "backup")
        .unwrap();
    let pending = path.join("ready.tmp");
    let mut marker = fs::File::create(&pending).unwrap();
    marker
        .write_all(&serde_json::to_vec(&moved.identity().unwrap()).unwrap())
        .unwrap();
    marker.sync_all().unwrap();
    drop(marker);
    fs::rename(pending, path.join("ready")).unwrap();
    let _ = std::io::stdin().read(&mut [0]);
    drop(moved);
}

#[test]
fn killed_peer_leaves_exact_source_available_for_explicit_reverse_move() {
    let f = Fixture::new();
    fs::write(f.0.join("source"), b"process death must preserve this").unwrap();
    let root = f.root();
    let stage = root.private_child("stage", true).unwrap();
    let id = root
        .entry("source", None)
        .unwrap()
        .unwrap()
        .identity()
        .unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "checkpoints::windows::mutations::tests::mutation_peer",
            "--ignored",
            "--nocapture",
        ])
        .env("LUMO_QA_WINDOWS_MUTATION_ROOT", &f.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    struct Peer<'a>(&'a mut std::process::Child);
    impl Drop for Peer<'_> {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let peer = Peer(&mut child);
    let deadline = Instant::now() + Duration::from_secs(15);
    while !f.0.join("ready").exists() {
        assert!(
            peer.0.try_wait().unwrap().is_none(),
            "child exited before move"
        );
        assert!(Instant::now() < deadline, "move readiness timeout");
        std::thread::sleep(Duration::from_millis(5));
    }
    peer.0.kill().unwrap();
    peer.0.wait().unwrap();
    let saved: Identity = serde_json::from_slice(&fs::read(f.0.join("ready")).unwrap()).unwrap();
    assert_eq!(saved, id);
    assert!(!f.0.join("source").exists());
    let restored = stage
        .entry("backup", Some(&saved))
        .unwrap()
        .unwrap()
        .rename_to(&root, "source")
        .unwrap();
    assert_eq!(restored.identity().unwrap(), id);
    assert_eq!(
        restored.read().unwrap(),
        b"process death must preserve this"
    );
}
