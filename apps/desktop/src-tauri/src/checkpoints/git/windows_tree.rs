//! Reuse one local mktree process across dependent levels. Each parent
//! still receives the actual child OIDs returned by Git.
use super::{failure, windows, Git, TreeRecord, TIMEOUT};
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

pub(super) fn can_stream(levels: &[Vec<TreeRecord<'_>>]) -> bool {
    // The parallel path depends on sibling count, not the total across
    // levels. Keep it for wide trees and cap a stream at 512 replies
    // (33 KiB even with SHA-256 and CRLF) regardless of directory depth.
    levels.len() >= 8
        && levels.iter().all(|level| level.len() < 128)
        && levels.iter().map(Vec::len).sum::<usize>() <= 512
}

pub(super) fn write(git: &Git, levels: Vec<Vec<TreeRecord<'_>>>) -> Result<String, String> {
    let command = git.command(&["--no-lazy-fetch", "mktree", "-z", "--batch"]);
    run(command, git.deadline, levels)
}

fn run(
    command: Command,
    deadline: Instant,
    levels: Vec<Vec<TreeRecord<'_>>>,
) -> Result<String, String> {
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
    let mut stdin = child.stdin.take().ok_or("Git 输入不可用")?;
    let stdout = child.stdout.take().ok_or("Git 输出不可用")?;
    let input_guard = job.watch_pipe(&stdin);
    let output_guard = job.watch_pipe(&stdout);
    let (tx, rx) = mpsc::channel();
    let reader = thread::spawn(move || {
        let _guard = output_guard;
        read_hashes(BufReader::new(stdout), count, tx)
    });
    let writer = thread::spawn(move || -> Result<String, String> {
        let _guard = input_guard;
        while let Some(level) = levels.pop() {
            for (name, parent, input) in level {
                stdin.write_all(&input).map_err(failure)?;
                stdin.write_all(&[0]).map_err(failure)?;
                let hash = rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|e| match e {
                        mpsc::RecvTimeoutError::Timeout => TIMEOUT,
                        mpsc::RecvTimeoutError::Disconnected => INVALID,
                    })?;
                let Some(parents) = levels.last_mut() else {
                    return Ok(hash);
                };
                write!(parents[parent].2, "040000 tree {hash}\t{name}\0").map_err(failure)?;
            }
        }
        Err(INVALID.into())
    });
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
    fn stream_limits_distinguish_width_from_total_tree_count() {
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
            can_stream(&levels)
        };
        assert!(!eligible(&[1; 7]));
        assert!(eligible(&[1; 8]));
        assert!(eligible(&[1, 1, 1, 1, 1, 1, 1, 127]));
        assert!(!eligible(&[1, 1, 1, 1, 1, 1, 1, 128]));
        assert!(eligible(&[1, 1, 10, 100, 100, 100, 100, 100]));
        assert!(!eligible(&[1, 1, 11, 100, 100, 100, 100, 100]));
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
