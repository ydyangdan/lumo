//! Run bounded, noninteractive Git commands selected by the host.
use std::{path::Path, process::Stdio, sync::LazyLock, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

const LIMIT: usize = 2 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(25);
const REMOTE_DEADLINE: Duration = Duration::from_secs(45);

pub(super) struct Output {
    pub code: Option<i32>,
    pub text: String,
    pub error: String,
    pub truncated: bool,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }

    pub fn check(self) -> Result<Self, String> {
        if self.success() {
            Ok(self)
        } else {
            Err(if self.error.trim().is_empty() {
                format!("Git 退出状态 {}", self.code.unwrap_or(-1))
            } else {
                redact_urls(self.error.trim()).chars().take(1600).collect()
            })
        }
    }
}

// Git and credential helpers can echo the configured URL in their error text.
static URL: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r#"(?i)https?://[^\s<>'"]+"#).expect("literal URL pattern"));
pub(super) fn redact_urls(text: &str) -> String {
    URL.replace_all(text, |matches: &regex::Captures<'_>| {
        let Ok(mut url) = reqwest::Url::parse(&matches[0]) else {
            return "[远程地址]".to_owned();
        };
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_query(None);
        url.set_fragment(None);
        url.into()
    })
    .into_owned()
}

async fn capture(
    mut stream: impl AsyncRead + Unpin,
    limit: usize,
) -> std::io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    let mut buffer = vec![0; 8192];
    let mut truncated = false;
    loop {
        let size = stream.read(&mut buffer).await?;
        if size == 0 {
            break;
        }
        let remaining = (limit - bytes.len()).min(size);
        bytes.extend_from_slice(&buffer[..remaining]);
        truncated |= remaining < size;
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}

pub(super) async fn git(cwd: &Path, args: &[&str]) -> Result<Output, String> {
    run(cwd, args, None).await
}

pub(super) async fn run(cwd: &Path, args: &[&str], input: Option<&str>) -> Result<Output, String> {
    run_git(cwd, args, input, None, false).await
}

pub(super) async fn remote(cwd: &Path, args: &[&str]) -> Result<Output, String> {
    let custom_ssh = std::env::var_os("GIT_SSH_COMMAND").is_some()
        || std::env::var_os("GIT_SSH").is_some()
        || std::env::var_os("GIT_SSH_VARIANT").is_some()
        || git(cwd, &["config", "--get", "core.sshCommand"])
            .await?
            .success()
        || git(cwd, &["config", "--get", "ssh.variant"])
            .await?
            .success();
    let mut options = Vec::new();
    if !custom_ssh {
        options.extend(["-c", "core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=3"]);
    }
    options.extend_from_slice(args);
    run_git(cwd, &options, None, None, true).await
}

pub(super) async fn credential_fill(cwd: &Path, search_path: &str, query: &str) -> Option<String> {
    let output = run_git(
        cwd,
        &["credential", "fill"],
        Some(query),
        Some(search_path),
        false,
    )
    .await
    .ok()?;
    (output.success() && !output.truncated).then_some(output.text)
}

async fn run_git(
    cwd: &Path,
    args: &[&str],
    input: Option<&str>,
    credential_path: Option<&str>,
    remote: bool,
) -> Result<Output, String> {
    let mut command = crate::git_worktree::background_git();
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
        "GIT_EXTERNAL_DIFF",
        "GIT_LITERAL_PATHSPECS",
        "GIT_GLOB_PATHSPECS",
        "GIT_NOGLOB_PATHSPECS",
        "GIT_ICASE_PATHSPECS",
        "GIT_PREFIX",
        "GIT_TRACE",
        "GIT_TRACE_PACKET",
        "GIT_TRACE_CURL",
        "GIT_CURL_VERBOSE",
    ] {
        command.env_remove(key);
    }
    if let Some(search_path) = credential_path {
        command
            .env("PATH", search_path)
            .env("GIT_CEILING_DIRECTORIES", cwd.parent().unwrap_or(cwd))
            .env(
                "GIT_DIR",
                cwd.join(".lumo").join("credential-context-no-repo"),
            )
            .env_remove("GIT_ASKPASS")
            .env_remove("SSH_ASKPASS")
            .args(["-c", "core.askPass="]);
    }
    command
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .args([
            "--no-pager",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "color.ui=false",
            "-c",
            "protocol.ext.allow=never",
        ])
        .args(args)
        .current_dir(cwd)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);

    let mut child = command
        .spawn()
        .map_err(|error| {
            crate::cli_process::workspace_start_error(cwd, &error, format!("无法在此目录运行 Git：{error}"))
        })?;
    #[cfg(unix)]
    let pid = child.id();
    let stdout = child.stdout.take().ok_or("Git 输出不可用")?;
    let stderr = child.stderr.take().ok_or("Git 错误输出不可用")?;
    let mut stdin = child.stdin.take();
    let write = async {
        if let (Some(mut writer), Some(input)) = (stdin.take(), input) {
            writer.write_all(input.as_bytes()).await?;
        }
        Ok::<_, std::io::Error>(())
    };
    let deadline = if credential_path.is_some() {
        Duration::from_secs(4)
    } else if remote {
        REMOTE_DEADLINE
    } else {
        DEADLINE
    };
    let result = tokio::time::timeout(deadline, async {
        tokio::try_join!(
            capture(stdout, LIMIT),
            capture(stderr, 8192),
            child.wait(),
            write
        )
    })
    .await;
    match result {
        Ok(Ok(((text, truncated), (error, _), status, ()))) => Ok(Output {
            code: status.code(),
            text,
            error,
            truncated,
        }),
        Ok(Err(error)) => Err(format!("读取 Git 进程失败：{error}")),
        Err(_) => {
            #[cfg(unix)]
            if let Some(pid) = pid {
                // The child leads its own process group, including SSH and helpers.
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
            let _ = child.kill().await;
            if remote {
                Err(format!(
                    "远端 Git 操作超过 {} 秒。请检查网络或 SSH 登录，然后刷新核对结果",
                    deadline.as_secs()
                ))
            } else {
                Err("Git 操作超时。请刷新仓库并核对实际状态后再操作".into())
            }
        }
    }
}

pub(super) async fn value(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = git(cwd, args).await?.check()?;
    if output.truncated {
        return Err("Git 返回的数据超过可读取范围，请缩小查询范围".into());
    }
    Ok(output.text)
}
