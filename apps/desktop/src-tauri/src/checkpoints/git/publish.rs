//! Reconcile an ambiguous Git publication without retrying or deleting refs.
use super::{Git, TIMEOUT};
use std::time::{Duration, Instant};

pub(super) fn reject_symbolic_ref(git: &Git, reference: &str) -> Result<(), String> {
    if git
        .optional_text(&["symbolic-ref", "--no-recurse", "-q", reference])?
        .is_some()
    {
        return Err("检查点目标已是符号引用，未修改现有引用".into());
    }
    Ok(())
}

pub(super) fn create(
    git: &Git,
    reference: &str,
    commit: &str,
    update: impl FnOnce(&Git, &[&str]) -> Result<Vec<u8>, String>,
) -> Result<(), String> {
    if !matches!(commit.len(), 40 | 64) || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Git 检查点提交标识无效".into());
    }
    // Reserve part of the current budget. Do not restart the capture timer.
    let remaining = git.deadline.saturating_duration_since(Instant::now());
    // Avoid starting a mutation with only a few milliseconds left. Leave
    // at least one process launch window for both the CAS and its read-back.
    let min_window = Duration::from_millis(if cfg!(windows) { 100 } else { 10 });
    if remaining < min_window * 2 {
        return Err(TIMEOUT.into());
    }
    let writer = Git {
        cwd: git.cwd.clone(),
        deadline: git.deadline - (remaining / 2).min(Duration::from_millis(350)),
    };
    // A second capture of the same tree can produce the exact same commit.
    // Bind a possible late acknowledgement to this particular create-only CAS.
    let marker = format!("Lumo checkpoint {}", uuid::Uuid::new_v4());
    let result = update(
        &writer,
        &[
            "update-ref",
            "--no-deref",
            "--create-reflog",
            "-m",
            &marker,
            reference,
            commit,
            &"0".repeat(commit.len()),
        ],
    );
    match result {
        Ok(_) => Ok(()),
        Err(error) if error == TIMEOUT && confirmed(git, reference, commit, &marker) => Ok(()),
        Err(error) => Err(error),
    }
}

fn confirmed(git: &Git, reference: &str, commit: &str, marker: &str) -> bool {
    // Read the newest reflog entry and the live, direct ref under the same
    // deadline. Never delete a ref another writer might already have replaced.
    let check_log = || {
        git.output_limited(
            &[
                "-c",
                "log.showSignature=false",
                "reflog",
                "show",
                "--no-patch",
                "--no-notes",
                "--no-color",
                "--max-count=1",
                "--format=%H%x00%gs",
                reference,
                "--",
            ],
            &[],
            256,
        )
        .is_ok_and(|data| data.trim_ascii_end() == format!("{commit}\0{marker}").as_bytes())
    };
    let check_ref = || {
        git.output_limited(
            &[
                "for-each-ref",
                "--count=1",
                "--format=%(refname)%00%(objectname)%00%(symref)",
                reference,
            ],
            &[],
            512,
        )
        .is_ok_and(|data| data.trim_ascii_end() == format!("{reference}\0{commit}\0").as_bytes())
    };
    std::thread::scope(|scope| {
        let Ok(log) = std::thread::Builder::new().spawn_scoped(scope, check_log) else {
            return false;
        };
        let direct = check_ref();
        log.join().unwrap_or(false) && direct
    })
}

#[cfg(test)]
mod tests;
