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
    // Mix known and missing objects at both ends and across batch boundaries.
    let mut entries = vec![existing; 2049];
    let indices = [0, 256, 257, 512, 513, 1026, 1539, 2047];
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
    assert!(store_blobs(&git, &entries, false)
        .unwrap_err()
        .contains("类型不匹配"));
    assert_missing();
    entries[2048].0.size -= 1;
    store_blobs(&git, &entries, false).unwrap();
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
    assert!(store_blobs(&expired, &entries, false)
        .unwrap_err()
        .contains("超时"));
}

#[test]
fn thousand_file_captures_remain_serial_and_require_a_local_only_probe() {
    use super::serial_bulk_capture;
    let repo = Repo::new();
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(15),
    };
    assert!(!serial_bulk_capture(&git, 999));
    assert!(!parallel_blob_checks(&git, 1000));
    assert_eq!(serial_bulk_capture(&git, 1000), super::local_batches(&git));
    assert_eq!(serial_bulk_capture(&git, 2047), super::local_batches(&git));
    assert!(!serial_bulk_capture(&git, 2048));
    repo.git(&["config", "remote.fixture.promisor", "true"]);
    assert!(!serial_bulk_capture(&git, 1000));
    assert!(!serial_bulk_capture(&git, 2047));
}

#[test]
fn windows_bulk_capture_has_one_fixed_extension_and_never_renews_it() {
    use super::{bulk_deadline, TIME_LIMIT};
    let start = Instant::now();
    let original = start + TIME_LIMIT;
    let cap = original + Duration::from_secs(3);
    assert_eq!(bulk_deadline(original, start), original);
    let progress = start + Duration::from_millis(300);
    assert_eq!(bulk_deadline(original, progress), progress + TIME_LIMIT);
    assert_eq!(bulk_deadline(original, original), original + TIME_LIMIT);
    assert_eq!(
        bulk_deadline(original, original + Duration::from_secs(1)),
        cap
    );
    assert_eq!(bulk_deadline(original, cap + TIME_LIMIT), cap);
}

#[test]
fn wrong_loose_object_in_last_chunk_cannot_be_masked_by_a_new_pack() {
    let repo = Repo::new();
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(15),
    };
    let format = git.text(&["rev-parse", "--show-object-format"]).unwrap();
    let objects = repo.project.join(".git/objects");
    let loose = |id: &str| objects.join(&id[..2]).join(&id[2..]);
    let known = pending(&format, 0);
    assert_eq!(git.blob(&known.1).unwrap(), known.0.oid);
    let mut entries = vec![known; 2049];
    entries[0] = pending(&format, 1);
    entries[2048] = pending(&format, 2);
    let unrelated = git.blob(b"wrong size").unwrap();
    let target = loose(&entries[2048].0.oid);
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::copy(loose(&unrelated), &target).unwrap();
    assert!(store_blobs(&git, &entries, false)
        .unwrap_err()
        .contains("类型不匹配"));
    assert!(git.text(&["cat-file", "-t", &entries[0].0.oid]).is_err());
    assert_eq!(
        std::fs::read(target).unwrap(),
        std::fs::read(loose(&unrelated)).unwrap()
    );
}

#[test]
fn deep_batches_keep_only_large_imports_packed_without_changing_config() {
    for (count, unique, packed) in [(63, 63, false), (64, 1, false), (64, 64, true)] {
        let repo = Repo::new();
        let git = Git {
            cwd: repo.project.clone(),
            deadline: Instant::now() + Duration::from_secs(15),
        };
        repo.git(&["config", "fastimport.unpackLimit", "100"]);
        let format = git.text(&["rev-parse", "--show-object-format"]).unwrap();
        let inputs = (0..count)
            .map(|i| pending(&format, i % unique))
            .collect::<Vec<_>>();
        store_blobs(&git, &inputs, true).unwrap();
        let stats = git.text(&["count-objects", "-v"]).unwrap();
        let expected = if packed { unique } else { 0 };
        assert!(
            stats.lines().any(|l| l == format!("in-pack: {expected}")),
            "{stats}"
        );
        assert_eq!(
            git.text(&["config", "fastimport.unpackLimit"]).unwrap(),
            "100"
        );
        for i in [0, count - 1] {
            assert_eq!(
                git.output(&["cat-file", "blob", &inputs[i].0.oid], &[])
                    .unwrap(),
                inputs[i].1
            );
        }
    }
}

#[test]
fn narrow_packages_capture_untracked_files_and_keep_the_original_index() {
    let repo = Repo::new();
    repo.baseline();
    // 32 independent packages, 7 nested folders per package, 64 new files.
    for i in 0..32 {
        let dir = format!("pkg-{i}/src/widgets/a/b/c/d");
        repo.write(&format!("{dir}/a.txt"), format!("first {i}\n").as_bytes());
        repo.write(&format!("{dir}/b.txt"), format!("second {i}\n").as_bytes());
    }
    let index = std::fs::read(repo.project.join(".git/index")).unwrap();
    let head = repo.git(&["rev-parse", "HEAD"]);
    let captured = repo.capture("packages", "before");
    assert_eq!(captured.state, "captured", "{:?}", captured.reason);
    let manifest = repo.manifest(&captured);
    assert_eq!(manifest.entries.len(), 66);
    let commit = captured.commit.unwrap();
    for i in [0, 15, 16, 31] {
        let path = format!("{commit}:worktree/pkg-{i}/src/widgets/a/b/c/d/b.txt");
        assert_eq!(
            repo.git(&["cat-file", "blob", &path]),
            format!("second {i}\n").as_bytes()
        );
    }
    assert_eq!(
        std::fs::read(repo.project.join(".git/index")).unwrap(),
        index
    );
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn narrow_packages_across_many_levels_match_the_git_index() {
    let repo = Repo::new();
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(15),
    };
    let format = git.text(&["rev-parse", "--show-object-format"]).unwrap();
    let mut tree = super::Tree::default();
    // Branch across multiple parents. Some child trees are identical, the
    // split is uneven and the deepest level has no left-hand siblings.
    for i in 0..25 {
        let (mut entry, data) = pending(&format, i % 4);
        let project = if i < 10 { "p1" } else { "p2" };
        let extra = if i == 24 { "更深/" } else { "" };
        entry.path =
            format!("{project}/pkg{i:02}/src/components/card/views/ui/{extra}file name.txt");
        repo.write(&entry.path, &data);
        tree.insert(&entry).unwrap();
    }
    let mut levels = vec![];
    tree.collect_levels(&mut levels, 0, "", 0);
    assert!(super::windows_tree::needs_batches(&levels));
    repo.git(&["-c", "core.autocrlf=false", "add", "-f", "."]);
    let actual = tree.write(&git).unwrap();
    let expected = git.text(&["write-tree"]).unwrap();
    assert_eq!(actual, expected);
    let prepare = |count, deadline| {
        let git = Git {
            cwd: repo.project.clone(),
            deadline,
        };
        super::windows_tree::prepare(git, &tree, count, |g, _| Ok(g.deadline))
    };
    let original = Instant::now() + super::TIME_LIMIT;
    for count in [63, 1000, 2048] {
        let (query, plan) = prepare(count, original).unwrap();
        assert_eq!(query.deadline, original);
        assert!(plan.is_none());
    }
    assert!(matches!(prepare(64, Instant::now()), Err(e) if e == super::TIMEOUT));
    let local = super::local_batches(&git);
    let original = Instant::now() + super::TIME_LIMIT;
    let (query, plan) = prepare(64, original).unwrap();
    assert_eq!(query.deadline > original, local);
    assert!(query.deadline <= original + super::TIME_LIMIT);
    let plan = plan.unwrap();
    assert_eq!(plan.limit, local.then_some(original + super::TIME_LIMIT));
    assert_eq!(plan.write(&git).unwrap(), expected);
    repo.git(&["config", "remote.fixture.promisor", "true"]);
    let original = Instant::now() + super::TIME_LIMIT;
    let (query, plan) = prepare(999, original).unwrap();
    assert_eq!(query.deadline, original);
    let plan = plan.unwrap();
    assert_eq!(plan.limit, None);
    assert_eq!(plan.write(&git).unwrap(), expected);
    repo.git(&["config", "--unset", "remote.fixture.promisor"]);

    // A missing object on just one side must not yield a partial root.
    let (mut missing, _) = pending(&format, 999);
    missing.path = "p2/pkg24/src/unknown.txt".into();
    tree.insert(&missing).unwrap();
    let (query, plan) = super::windows_tree::prepare(
        Git {
            cwd: repo.project.clone(),
            deadline: git.deadline,
        },
        &tree,
        64,
        |g, _| Ok(g.deadline),
    )
    .unwrap();
    assert!(plan.unwrap().write(&query).is_err());
    assert_eq!(git.text(&["write-tree"]).unwrap(), expected);
}

#[test]
fn deep_layers_crossing_the_wide_threshold_keep_every_tree() {
    let repo = Repo::new();
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(30),
    };
    let format = git.text(&["rev-parse", "--show-object-format"]).unwrap();
    let mut tree = super::Tree::default();
    // Four levels with 127, 128 and 129 siblings, more than 512 trees in total.
    for i in 0..129 {
        let (mut entry, data) = pending(&format, i);
        entry.path = format!("p/src/views/shared/pkg-{i}/a/b/c/f.txt");
        repo.write(&entry.path, &data);
        tree.insert(&entry).unwrap();
        if i < 126 {
            continue;
        }
        assert_eq!(
            tree.levels().iter().map(Vec::len).sum::<usize>(),
            5 + 4 * (i + 1)
        );
        // Pre-create the objects for deterministic index comparison. The
        // end-to-end capture below exercises an edited path in the wide tree.
        repo.git(&["-c", "core.autocrlf=false", "add", "-f", "."]);
        let expected = git.text(&["write-tree"]).unwrap();
        let (query, plan) = super::windows_tree::prepare(
            Git {
                cwd: repo.project.clone(),
                deadline: Instant::now() + super::TIME_LIMIT,
            },
            &tree,
            i + 1,
            |g, _| Ok(g.deadline),
        )
        .unwrap();
        let plan = plan.unwrap();
        assert_eq!(plan.limit.is_some(), super::local_batches(&git));
        assert_eq!(plan.write(&query).unwrap(), expected);
    }
    repo.git(&["commit", "-qm", "packages"]);
    let path = "p/src/views/shared/pkg-128/a/b/c/f.txt";
    repo.write(path, b"changed\n");
    let index = std::fs::read(repo.project.join(".git/index")).unwrap();
    let head = repo.git(&["rev-parse", "HEAD"]);
    let snapshot = repo.capture("wide-packages", "before");
    assert_eq!(snapshot.state, "captured", "{:?}", snapshot.reason);
    let object = format!("{}:worktree/{path}", snapshot.commit.unwrap());
    assert_eq!(repo.git(&["cat-file", "blob", &object]), b"changed\n");
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(
        std::fs::read(repo.project.join(".git/index")).unwrap(),
        index
    );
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
    // 153 leaves and 17 parents exercise uneven groups at the four-worker cap.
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
