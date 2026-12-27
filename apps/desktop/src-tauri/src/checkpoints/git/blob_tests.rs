use super::super::tests::Repo;
use super::{oid, parallel_blob_checks, store_blobs, Entry, Git, MAX_FILES};
use std::time::{Duration, Instant};

fn pending(format: &str, id: usize) -> (Entry, Vec<u8>) {
    let data = format!("entry {id}\n").into_bytes();
    let entry = Entry {
        path: format!("{id}.txt"),
        mode: "100644".into(),
        oid: oid(format, &data),
        size: data.len() as u64,
    };
    (entry, data)
}

#[test]
fn bulk_queries_stay_serial_for_small_sets_and_promisor_repositories() {
    let repo = Repo::new();
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(15),
    };
    assert!(!parallel_blob_checks(&git, 0));
    assert!(!parallel_blob_checks(&git, 2047));
    // Effective configuration can include a user's global promisor settings.
    let ambient = git.optional_text(&[
        "config",
        "--name-only",
        "--get-regexp",
        r"^(lumo\.checkpointprobe|extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$",
    ]).unwrap();
    if ambient.is_none() && git.output(&["--no-lazy-fetch", "--version"], &[]).is_ok() {
        assert!(parallel_blob_checks(&git, 2048));
    }
    repo.git(&["config", "remote.fixture.promisor", "true"]);
    assert!(!parallel_blob_checks(&git, MAX_FILES));
}

#[test]
fn bulk_queries_check_every_chunk_before_importing_any_missing_blobs() {
    let repo = Repo::new();
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(15),
    };
    let format = git.text(&["rev-parse", "--show-object-format"]).unwrap();
    let existing = pending(&format, 0);
    assert_eq!(git.blob(&existing.1).unwrap(), existing.0.oid);
    // 2,049 entries split into uneven chunks. Mix known objects and new
    // content at boundaries so an incomplete result will fail.
    let mut entries = vec![existing; 2049];
    let indices = [0, 512, 513, 1026, 1539, 2047];
    for i in indices {
        entries[i] = pending(&format, i + 1);
    }
    let missing = entries[0].0.oid.clone();
    let assert_missing = || {
        let result = git
            .output(
                &["cat-file", "--batch-check"],
                format!("{missing}\n").as_bytes(),
            )
            .unwrap();
        assert_eq!(
            String::from_utf8(result).unwrap().trim_end(),
            format!("{missing} missing")
        );
    };
    assert_missing();
    entries[2048].0.size += 1;
    assert!(store_blobs(&git, &entries)
        .unwrap_err()
        .contains("类型不匹配"));
    assert_missing();
    entries[2048].0.size -= 1;
    store_blobs(&git, &entries).unwrap();
    for i in indices {
        let (entry, bytes) = &entries[i];
        assert_eq!(
            git.output(&["cat-file", "blob", &entry.oid], &[]).unwrap(),
            *bytes
        );
    }
    let expired = Git {
        cwd: git.cwd.clone(),
        deadline: Instant::now(),
    };
    assert!(store_blobs(&expired, &entries)
        .unwrap_err()
        .contains("超时"));
}

#[test]
fn wide_trees_preserve_all_children_and_match_the_git_index() {
    let repo = Repo::new();
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(30),
    };
    let format = git.text(&["rev-parse", "--show-object-format"]).unwrap();
    let mut tree = super::Tree::default();
    // Both 153 leaves and 17 parents have an uneven final batch.
    for i in 0..153 {
        let (mut entry, data) = pending(&format, i);
        entry.path = format!("group-{}/area-{}/file {i}.txt", i / 9, i % 9);
        repo.write(&entry.path, &data);
        tree.insert(&entry).unwrap();
    }
    repo.git(&["-c", "core.autocrlf=false", "add", "-f", "."]);
    let expected = git.text(&["write-tree"]).unwrap();
    assert_eq!(tree.write(&git).unwrap(), expected);
    // The serial fallback must produce the same tree without fetching.
    repo.git(&["config", "remote.fixture.promisor", "true"]);
    assert_eq!(tree.write(&git).unwrap(), expected);
}
