use crate::storage;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf};

pub(crate) fn read_git_snapshot(cwd: &str, details: bool) -> Result<Value, String> {
    let git = || {
        let mut command = crate::git_worktree::command();
        command.current_dir(cwd);
        command
    };
    let status = git()
        // A read-only changes view must not race checkpoint capture for the index.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args([
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ])
        .output()
        .map_err(|e| crate::cli_process::workspace_start_error(std::path::Path::new(cwd), &e, e.to_string()))?;
    if !status.status.success() {
        let error = String::from_utf8_lossy(&status.stderr);
        if error.contains("not a git repository") {
            // A workspace can be a container for several independent projects.
            // Aggregate their real Git records instead of showing an empty board.
            let mut queue = vec![(PathBuf::from(cwd), 0)];
            let mut files = vec![];
            while let Some((directory, depth)) = queue.pop() {
                if let Ok(entries) = std::fs::read_dir(&directory) {
                    for entry in entries.flatten() {
                        if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                            continue;
                        }
                        if [
                            "node_modules",
                            "target",
                            "dist",
                            "build",
                            ".git",
                            ".tools",
                            ".venv",
                            "venv",
                        ]
                        .contains(&entry.file_name().to_string_lossy().as_ref())
                        {
                            continue;
                        }
                        let child = entry.path();
                        if child.join(".git").exists() {
                            if let Ok(result) = read_git_snapshot(&child.to_string_lossy(), details)
                            {
                                let prefix = child
                                    .strip_prefix(cwd)
                                    .unwrap_or(&child)
                                    .to_string_lossy()
                                    .replace('\\', "/");
                                for mut file in
                                    result["files"].as_array().cloned().unwrap_or_default()
                                {
                                    file["path"] = json!(format!(
                                        "{prefix}/{}",
                                        file["path"].as_str().unwrap_or("")
                                    ));
                                    files.push(file);
                                }
                            }
                        } else if depth < 2 {
                            queue.push((child, depth + 1));
                        }
                    }
                }
            }
            return Ok(json!({"repository":false,"branch":"","files":files}));
        }
        return Err(format!("无法读取 Git 变更：{}", error.trim()));
    }
    let branch = if details {
        git()
            .args(["branch", "--show-current"])
            .output()
            .map_err(|e| e.to_string())?
            .stdout
    } else {
        vec![]
    };
    let branch = String::from_utf8_lossy(&branch);
    let branch = branch.trim();
    if status.stdout.is_empty() {
        return Ok(json!({"repository":true,"branch":branch,"files":[]}));
    }
    let mut entries = String::from_utf8_lossy(&status.stdout)
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>()
        .into_iter();
    let mut files = vec![];
    let prefix_output = git()
        .args(["rev-parse", "--show-prefix"])
        .output()
        .map_err(|e| crate::cli_process::workspace_start_error(std::path::Path::new(cwd), &e, e.to_string()))?;
    let prefix = String::from_utf8_lossy(&prefix_output.stdout)
        .trim()
        .to_string();
    let stats = if details {
        git()
            .args(["-c", "diff.autoRefreshIndex=false"])
            .args(["diff", "--numstat", "-z", "HEAD", "--", "."])
            .output()
            .ok()
    } else {
        None
    };
    let stats = stats
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let mut numstats: HashMap<&str, (Option<usize>, Option<usize>)> = HashMap::new();
    let mut records = stats.split_terminator('\0');
    while let Some(record) = records.next() {
        let mut columns = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(mut path)) =
            (columns.next(), columns.next(), columns.next())
        else {
            continue;
        };
        // With -z, renames and copies have an empty path followed by old and new names.
        if path.is_empty() {
            let Some(destination) = records.nth(1) else {
                break;
            };
            path = destination;
        }
        numstats.insert(path, (added.parse().ok(), removed.parse().ok()));
    }
    while let Some(entry) = entries.next() {
        if entry.len() < 4 {
            continue;
        }
        let code = &entry[..2];
        let repo_path = &entry[3..];
        let path = repo_path.strip_prefix(&prefix).unwrap_or(repo_path);
        if !path.starts_with("../") {
            let file = std::path::Path::new(cwd).join(path);
            if file.is_dir() && file.join(".git").exists() {
                if let Ok(nested) = read_git_snapshot(&file.to_string_lossy(), details) {
                    for mut change in nested["files"].as_array().cloned().unwrap_or_default() {
                        change["path"] = json!(format!(
                            "{}/{}",
                            path.trim_end_matches('/'),
                            change["path"].as_str().unwrap_or("")
                        ));
                        files.push(change);
                    }
                }
                continue;
            }
            let stamp = format!(
                "{:?}",
                std::fs::metadata(&file)
                    .ok()
                    .map(|m| (m.len(), m.modified().ok()))
            );
            if !details {
                files.push(json!({"path":path,"stamp":stamp}));
                if code.contains('R') || code.contains('C') {
                    entries.next();
                }
                continue;
            }
            let (mut added, mut removed) = numstats.get(repo_path).copied().unwrap_or_default();
            if code == "??" {
                let bytes = storage::within(cwd, path).ok().and_then(|p| {
                    std::fs::metadata(&p)
                        .ok()
                        .filter(|m| m.len() <= 8 * 1024 * 1024)
                        .and_then(|_| std::fs::read(p).ok())
                });
                if let Some(text) = bytes.as_ref().and_then(|b| std::str::from_utf8(b).ok()) {
                    added = Some(text.lines().count());
                    removed = Some(0);
                }
            }
            files.push(json!({"status":code.trim(),"path":path,"stamp":stamp,"additions":added,"deletions":removed}));
        }
        if code.contains('R') || code.contains('C') {
            entries.next();
        }
    }
    Ok(json!({"repository":true,"branch":branch,"files":files}))
}
