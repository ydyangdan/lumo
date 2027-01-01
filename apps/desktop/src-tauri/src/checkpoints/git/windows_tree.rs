//! Reuse local mktree processes across dependent levels. Each parent
//! still receives the actual child OIDs returned by Git.
use super::{failure, windows, Git, TreeRecord, TIMEOUT, TIME_LIMIT};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::Command,
    sync::mpsc,
    thread,
    time::Instant,
};

const INVALID: &str = "Git 检查点文件树输出不完整";

fn read_hashes(
    mut output: impl BufRead,
    count: usize,
    tx: mpsc::Sender<String>,
) -> Result<(), String> {
    for _ in 0..count {
        let mut line = String::new();
        output
            .by_ref()
            .take(67)
            .read_line(&mut line)
            .map_err(failure)?;
        let oid = line.strip_suffix('\n').ok_or(INVALID)?;
        let oid = oid.strip_suffix('\r').unwrap_or(oid);
        if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(INVALID.into());
        }
        tx.send(oid.to_owned()).map_err(|_| INVALID)?;
    }
    if !output.fill_buf().map_err(failure)?.is_empty() {
        return Err(INVALID.into());
    }
    Ok(())
}

// Small, deep trees use the existing single-process path. Only a
// successful prepare may stream a larger capture, one batch at a time.
pub(super) fn needs_batches(levels: &[Vec<TreeRecord<'_>>]) -> bool {
    levels.len() >= 8 && levels.iter().map(Vec::len).sum::<usize>() >= 128
}

type Levels<'a> = Vec<Vec<TreeRecord<'a>>>;
type Roots = Vec<(String, usize, String)>;

pub(super) struct Plan<'a> {
    levels: Levels<'a>,
    pub(super) limit: Option<Instant>,
}

impl<'a> Plan<'a> {
    pub(super) fn new(levels: Levels<'a>) -> Self {
        Self {
            levels,
            limit: None,
        }
    }

    pub(super) fn write(self, git: &Git) -> Result<String, String> {
        let small = self.levels.len() >= 8 && !needs_batches(&self.levels);
        if self.limit.is_some() || (small && super::local_batches(git)) {
            write(git, self.levels, self.limit)
        } else {
            super::Tree::write_levels(git, self.levels)
        }
    }
}

// A narrow package tree can require hundreds of loose objects even for
// fewer than 1,000 files. Only completed blob storage and a successful
// local probe within the original budget allow phased writes. Fix the
// absolute four-second limit here, before the second read or any tree.
// Never renew a bulk capture's deadline or retry a timed-out operation.
pub(super) fn prepare(
    mut git: Git,
    tree: &super::Tree,
    files: usize,
    store: impl FnOnce(&Git, bool) -> Result<Instant, String>,
) -> Result<(Git, Option<Plan<'_>>), String> {
    if !(64..1000).contains(&files) {
        git.deadline = store(&git, false)?;
        return Ok((git, None));
    }
    let mut plan = Plan::new(tree.levels());
    let batched = needs_batches(&plan.levels);
    let local = batched && super::local_batches(&git);
    git.deadline = store(&git, local)?;
    if batched {
        let now = Instant::now();
        if now >= git.deadline {
            return Err(TIMEOUT.into());
        }
        if local {
            plan.limit = Some(git.deadline + TIME_LIMIT);
            git.deadline = super::bulk_deadline(git.deadline, now);
        }
    }
    Ok((git, Some(plan)))
}

// Keep complete levels together. A wide layer always goes through the
// existing local-only bulk writer, even when it is the last layer.
fn batch_start(levels: &[Vec<TreeRecord<'_>>]) -> usize {
    let mut count = 0;
    let mut first = levels.len() - 1;
    for i in (1..levels.len()).rev() {
        count += levels[i].len();
        if count > 128 {
            break;
        }
        first = i;
    }
    // Splitting on a shared ancestor would serialize otherwise independent
    // packages. Leave that prefix for the next batch.
    first
        + levels[first..]
            .iter()
            .position(|level| level.len() >= 8)
            .unwrap_or(0)
}

fn write(git: &Git, mut levels: Levels<'_>, limit: Option<Instant>) -> Result<String, String> {
    let mut phase = Git {
        cwd: git.cwd.clone(),
        deadline: git.deadline,
    };
    if let Some(limit) = limit {
        let cpus = thread::available_parallelism().map_or(1, |n| n.get());
        while levels.iter().map(Vec::len).sum::<usize>() > 64 {
            let at = batch_start(&levels);
            let batch = levels.split_off(at);
            let width = batch[0].len();
            let roots = if width >= 128 {
                let [layer] = batch.as_slice() else {
                    return Err(INVALID.into());
                };
                let hashes = super::split_batch(layer, 8, |part| {
                    super::Tree::write_level(&phase, part, true)
                })?;
                layer
                    .iter()
                    .zip(hashes)
                    .map(|(tree, hash)| (tree.name.to_owned(), tree.parent, hash))
                    .collect()
            } else {
                let workers = match (cpus, width) {
                    (4.., 8..) => 4,
                    (2.., 4..) => 2,
                    _ => 1,
                };
                write_forest(&phase, batch, workers)?
            };
            let parents = levels.last_mut().ok_or(INVALID)?;
            for (name, parent, oid) in roots {
                let target = parents.get_mut(parent).ok_or(INVALID)?;
                write!(target.input, "040000 tree {oid}\t{name}\0").map_err(failure)?;
            }
            phase.deadline = next_phase(phase.deadline, limit, Instant::now())?;
        }
    }
    let roots = write_forest(&phase, levels, 1)?;
    match roots.as_slice() {
        [(_, _, root)] => Ok(root.clone()),
        _ => Err(INVALID.into()),
    }
}

fn next_phase(current: Instant, limit: Instant, now: Instant) -> Result<Instant, String> {
    if now >= current || now >= limit {
        return Err(TIMEOUT.into());
    }
    Ok(limit.min(now + TIME_LIMIT))
}

// At most two splits. All workers share the phase deadline. Join both
// halves even on failure, then construct the parents only if both succeeded.
fn write_forest(git: &Git, mut left: Levels<'_>, workers: usize) -> Result<Roots, String> {
    if workers <= 1 {
        let command = git.command(&["--no-lazy-fetch", "mktree", "-z", "--batch"]);
        return run(command, git.deadline, left);
    }
    let right = split_siblings(&mut left)?;
    thread::scope(|scope| {
        let peer = thread::Builder::new()
            .spawn_scoped(scope, || write_forest(git, right, workers / 2))
            .map_err(failure)?;
        let main = write_forest(git, left, workers / 2);
        let peer = peer.join().map_err(|_| "Git 检查点文件树线程退出")?;
        let mut roots = main?;
        roots.extend(peer?);
        Ok(roots)
    })
}

// collect_levels visits parents in order. A contiguous group of siblings
// therefore owns a contiguous range on every deeper level. Keep each root's
// original parent index and rebase only the right-hand descendants.
fn split_siblings<'a>(left: &mut Levels<'a>) -> Result<Levels<'a>, String> {
    let (roots, levels) = left.split_first_mut().ok_or(INVALID)?;
    let mut boundary = roots.len().div_ceil(2);
    let mut right = vec![roots.split_off(boundary)];
    for level in levels {
        let at = level.partition_point(|tree| tree.parent < boundary);
        let mut children = level.split_off(at);
        for tree in &mut children {
            tree.parent = tree.parent.checked_sub(boundary).ok_or(INVALID)?;
        }
        boundary = at;
        right.push(children);
    }
    Ok(right)
}

fn run(command: Command, deadline: Instant, levels: Levels<'_>) -> Result<Roots, String> {
    let count = levels.iter().map(Vec::len).sum();
    // The pipe workers own their buffers, so cancellation never requires
    // an unbounded join on a borrowed tree.
    let mut levels = levels
        .into_iter()
        .map(|level| {
            level
                .into_iter()
                .map(|r| (r.name.to_owned(), r.parent, r.input))
                .collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    if Instant::now() >= deadline {
        return Err(TIMEOUT.into());
    }
    let (mut child, mut job) = windows::spawn(command)?;
    let pipes = (child.stdin.take(), child.stdout.take());
    // Even a restrictive parent job may have left us a live direct child.
    let mut abort = |message: String| {
        let _ = child.kill();
        let _ = child.wait();
        message
    };
    let (Some(mut stdin), Some(stdout)) = pipes else {
        return Err(abort("Git 输入输出不可用".into()));
    };
    let input_guard = job.watch_pipe(&stdin);
    let output_guard = job.watch_pipe(&stdout);
    let (tx, rx) = mpsc::channel();
    // Do not block on a pipe if the other worker could not be created.
    let (ready, start) = mpsc::channel();
    let reader = thread::Builder::new()
        .spawn(move || {
            let _guard = output_guard;
            start.recv().map_err(|_| INVALID)?;
            read_hashes(BufReader::new(stdout), count, tx)
        })
        .map_err(|e| abort(failure(e)))?;
    let writer = thread::Builder::new()
        .spawn(move || -> Result<Roots, String> {
            let _guard = input_guard;
            ready.send(()).map_err(|_| INVALID)?;
            let mut roots = Vec::new();
            while let Some(level) = levels.pop() {
                // Siblings are independent. The reader drains stdout while we
                // send the level. Git returns the OIDs in the same order.
                for (_, _, input) in &level {
                    stdin.write_all(input).map_err(failure)?;
                    stdin.write_all(&[0]).map_err(failure)?;
                }
                for (name, parent, _) in level {
                    let hash = rx
                        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                        .map_err(|e| match e {
                            mpsc::RecvTimeoutError::Timeout => TIMEOUT,
                            mpsc::RecvTimeoutError::Disconnected => INVALID,
                        })?;
                    if let Some(parents) = levels.last_mut() {
                        let target = parents.get_mut(parent).ok_or(INVALID)?;
                        write!(target.2, "040000 tree {hash}\t{name}\0").map_err(failure)?;
                    } else {
                        roots.push((name, parent, hash));
                    }
                }
            }
            Ok(roots)
        })
        .map_err(|e| abort(failure(e)))?;
    let status = job.wait(&mut child, &writer, &reader, deadline);
    if status.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if !status?.success() {
        return Err("Git 无法写入检查点文件树".into());
    }
    reader.join().map_err(|_| "Git 输出线程退出")??;
    writer.join().map_err(|_| "Git 输入线程退出")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, process::Stdio, time::Duration};

    #[test]
    fn tree_batches_do_not_split_levels_or_renew_an_expired_budget() {
        let level = |n| {
            (0..n)
                .map(|_| TreeRecord {
                    name: "",
                    parent: 0,
                    input: Vec::new(),
                })
                .collect()
        };
        let levels = [level(1), level(32), level(64), level(32), level(32)];
        assert_eq!(batch_start(&levels), 2);
        assert_eq!(batch_start(&levels[..4]), 1);
        assert_eq!(batch_start(&[level(1), level(3), level(64)]), 2);
        assert_eq!(batch_start(&[level(1), level(64), level(128)]), 2);
        assert_eq!(batch_start(&[level(1), level(64), level(999)]), 2);
        assert_eq!(batch_start(&[level(1), level(127), level(127)]), 2);
        let start = Instant::now();
        let current = start + TIME_LIMIT;
        let limit = current + TIME_LIMIT;
        let progress = start + Duration::from_secs(1);
        let phase = next_phase(current, limit, progress).unwrap();
        assert_eq!(phase, progress + TIME_LIMIT);
        assert_eq!(next_phase(phase, limit, current).unwrap(), limit);
        assert_eq!(next_phase(current, limit, current).unwrap_err(), TIMEOUT);
        assert_eq!(next_phase(limit, limit, limit).unwrap_err(), TIMEOUT);
    }

    #[test]
    fn split_rebases_only_descendants_even_when_one_side_ends_early() {
        let node = |parent| TreeRecord {
            name: "same",
            parent,
            input: Vec::new(),
        };
        for (child, on_right) in [(1, false), (2, true)] {
            let mut left = vec![
                vec![node(0), node(1), node(1)],
                vec![node(child), node(child)],
                vec![node(1)],
                vec![node(0)],
            ];
            let right = split_siblings(&mut left).unwrap();
            assert_eq!(left[0].len(), 2);
            assert_eq!(right[0][0].parent, 1);
            let (full, empty) = if on_right {
                (right, left)
            } else {
                (left, right)
            };
            assert!(empty[1..].iter().all(Vec::is_empty));
            assert_eq!(full[1][0].parent, if on_right { 0 } else { 1 });
            assert_eq!(full[2][0].parent, 1);
            assert_eq!(full[3][0].parent, 0);
        }
    }

    #[test]
    fn only_deep_trees_with_many_directories_need_batches() {
        let eligible = |sizes: &[usize]| {
            let levels: Vec<Vec<_>> = sizes
                .iter()
                .map(|&size| {
                    (0..size)
                        .map(|_| TreeRecord {
                            name: "",
                            parent: 0,
                            input: Vec::new(),
                        })
                        .collect()
                })
                .collect();
            needs_batches(&levels)
        };
        assert!(!eligible(&[1; 7]));
        assert!(!eligible(&[1; 8]));
        assert!(eligible(&[1, 1, 1, 1, 1, 1, 1, 127]));
        assert!(eligible(&[1, 1, 1, 1, 1, 1, 1, 128]));
        assert!(eligible(&[1, 1, 10, 100, 100, 100, 100, 100]));
        assert!(eligible(&[1, 1, 11, 100, 100, 100, 100, 100]));
    }

    #[test]
    fn mktree_rejects_missing_malformed_or_extra_replies() {
        let valid = "a".repeat(40);
        for output in [
            String::new(),
            valid.clone(),
            format!("{valid}\nextra\n"),
            format!("{}\n", "g".repeat(40)),
            format!("{}\n", "a".repeat(65)),
        ] {
            let (tx, _rx) = mpsc::channel();
            assert!(read_hashes(output.as_bytes(), 1, tx).is_err());
        }
        let (tx, rx) = mpsc::channel();
        let sha256 = "2".repeat(64);
        let data = format!("{valid}\n{sha256}\r\n");
        read_hashes(data.as_bytes(), 2, tx).unwrap();
        assert_eq!(rx.into_iter().collect::<Vec<_>>(), [valid, sha256]);
    }

    #[test]
    fn mktree_reaps_silent_or_early_exit_peers_before_returning() {
        for (case, script) in [
            ("silent", "setTimeout(() => process.exit(1), 10000)"),
            ("eof", "process.exit(0)"),
        ] {
            let root = std::env::temp_dir().join(format!("lumo-mktree-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let mut command = Command::new("node");
            command
                .arg("-e")
                .arg(format!(
                    "require('fs').writeFileSync('ready', 'yes'); {script}"
                ))
                .current_dir(&root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            let levels = vec![vec![TreeRecord {
                name: "",
                parent: 0,
                input: Vec::new(),
            }]];
            let start = Instant::now();
            let error = run(command, start + Duration::from_secs(2), levels).unwrap_err();
            if case == "silent" {
                assert_eq!(error, TIMEOUT);
            } else {
                assert_eq!(error, INVALID);
            }
            assert!(start.elapsed() < Duration::from_secs(5));
            // Windows holds a live process' current directory open.
            fs::remove_file(root.join("ready")).unwrap();
            fs::remove_dir(root).unwrap();
        }
    }
}
