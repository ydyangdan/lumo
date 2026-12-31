//! Bounded read-only CLI subprocesses with host-owned lifetime and release leases.
use std::process::Stdio;
use tokio::{
    io::AsyncReadExt,
    process::Command,
    time::{timeout, Duration},
};

/// Background CLI commands communicate through pipes, so Windows needs no console.
pub(crate) fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = command;
}

#[cfg(windows)]
pub(crate) fn hide_console_std(command: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
}

/// Windows can reject an existing directory as a process CWD even when
/// ordinary file access succeeds. Never retry in a different workspace.
pub(crate) fn workspace_start_error(
    cwd: &std::path::Path,
    error: &std::io::Error,
    fallback: impl Into<String>,
) -> String {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::ERROR_DIRECTORY;
        if error.raw_os_error() == Some(ERROR_DIRECTORY as i32)
            && cwd.as_os_str().encode_wide().count() >= 259
            && cwd.is_dir()
        {
            return crate::language::host_locale()
                .text(
                    r"Windows 无法在过长的工作目录中启动进程。请将项目移至较短的路径（如 D:\src），然后重新打开项目。",
                    r"Windows could not start a process because the working directory path is too long. Move the project to a shorter path (such as D:\src) and reopen it.",
                )
                .into();
        }
    }
    #[cfg(not(windows))]
    let _ = (cwd, error);
    fallback.into()
}

/// A batch launcher may still have workers holding pipes or session locks.
/// Keep the live child handle until taskkill finishes; the caller reaps it.
#[cfg(windows)]
pub(crate) async fn stop_windows_tree(child: &mut tokio::process::Child) {
    if !matches!(child.try_wait(), Ok(None)) {
        return;
    }
    let (Some(pid), Some(root)) = (child.id(), std::env::var_os("SystemRoot")) else {
        return;
    };
    let mut kill = Command::new(std::path::PathBuf::from(root).join("System32/taskkill.exe"));
    hide_console(&mut kill);
    kill.args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let _ = timeout(Duration::from_secs(5), kill.status()).await;
}

/// A read-only query must reap its process before its installation-use permit
/// is released. Dropping Command::output on timeout only requests termination.
pub(crate) async fn output(
    command: &mut Command,
    deadline: Duration,
) -> Result<std::process::Output, String> {
    output_with_limits(command, deadline, 1024 * 1024, 1024 * 1024).await
}

/// Different read-only metadata formats have different bounded sizes. The
/// supervisor and process ownership stay identical for all callers.
pub(crate) async fn output_with_limits(
    command: &mut Command,
    deadline: Duration,
    stdout_limit: usize,
    stderr_limit: usize,
) -> Result<std::process::Output, String> {
    supervised_output(
        command,
        deadline,
        stdout_limit,
        stderr_limit,
        std::future::pending(),
        None,
    )
    .await
}

pub(crate) async fn output_until_cancelled(
    command: &mut Command,
    deadline: Duration,
    mut cancelled: tokio::sync::watch::Receiver<bool>,
    progress: Option<(Vec<u8>, tokio::sync::oneshot::Sender<()>)>,
) -> Result<std::process::Output, String> {
    supervised_output(
        command,
        deadline,
        1024 * 1024,
        1024 * 1024,
        async move {
            let _ = cancelled.wait_for(|cancelled| *cancelled).await;
        },
        progress,
    )
    .await
}

async fn supervised_output(
    command: &mut Command,
    deadline: Duration,
    stdout_limit: usize,
    stderr_limit: usize,
    cancelled: impl std::future::Future<Output = ()> + Send + 'static,
    progress: Option<(Vec<u8>, tokio::sync::oneshot::Sender<()>)>,
) -> Result<std::process::Output, String> {
    let program = command
        .as_std()
        .get_program()
        .to_str()
        .ok_or("CLI 入口编码无效")?;
    let generation = crate::cli_install::generations::use_program(program)?;
    hide_console(command);
    #[cfg(unix)]
    command.process_group(0);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|_| "无法启动 CLI 查询，请检查可执行文件与参数".to_string())?;
    if let Some(lease) = &generation {
        lease.bind_child(child.id());
    }
    // The host supervisor owns the child and lease even if an IPC waiter or
    // discovery JoinSet is dropped. A deadline always terminates and reaps it.
    tokio::spawn(async move {
        let _generation = generation;
        let stdout = child.stdout.take().ok_or("CLI 查询标准输出不可用")?;
        let stderr = child.stderr.take().ok_or("CLI 查询错误输出不可用")?;
        async fn read(
            reader: impl tokio::io::AsyncRead + Unpin,
            limit: usize,
            mut progress: Option<(Vec<u8>, tokio::sync::oneshot::Sender<()>)>,
        ) -> Result<Vec<u8>, String> {
            let mut bytes = Vec::new();
            let mut reader = reader.take(limit as u64 + 1);
            let mut chunk = [0; 4096];
            while let Some((marker, _)) = &progress {
                let count = reader.read(&mut chunk).await.map_err(|_| "CLI 查询输出读取失败")?;
                if count == 0 { break; }
                let previous = bytes.len();
                bytes.extend_from_slice(&chunk[..count]);
                let start = previous.saturating_sub(marker.len() - 1);
                if bytes[start..].windows(marker.len()).any(|window| window == marker.as_slice()) {
                    if let Some((_, found)) = progress.take() {
                        let _ = found.send(());
                    }
                }
            }
            reader.read_to_end(&mut bytes).await.map_err(|_| "CLI 查询输出读取失败")?;
            if bytes.len() > limit {
                return Err("CLI 查询输出超过大小限制".into());
            }
            Ok(bytes)
        }
        let mut out = tokio::spawn(read(stdout, stdout_limit, progress));
        let mut err = tokio::spawn(read(stderr, stderr_limit, None));
        let collect = async {
            let stdout = (&mut out).await.map_err(|_| "CLI 查询标准输出任务中断")??;
            let stderr = (&mut err).await.map_err(|_| "CLI 查询错误输出任务中断")??;
            let status = child.wait().await.map_err(|_| "CLI 查询进程等待失败")?;
            Ok(std::process::Output {
                status,
                stdout,
                stderr,
            })
        };
        let result = tokio::select! {
            result = timeout(deadline, collect) => result.unwrap_or_else(|_| Err("CLI 查询超时".into())),
            _ = cancelled => Err("CLI 操作已取消".into()),
        };
        if result.is_err() {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                // Keep the leader unreaped until pipe collection finishes, so a
                // timeout cannot signal a group whose ID has already been reused.
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
            #[cfg(windows)]
            stop_windows_tree(&mut child).await;
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        out.abort();
        err.abort();
        result
    })
    .await
    .map_err(|_| "CLI 查询监督任务中断")?
}

#[cfg(all(test, windows))]
mod windows_tests;

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn metadata_limits_are_independent_and_exact_boundaries_succeed() {
        for (stdout, stderr, valid) in [(6, 3, true), (5, 3, false), (6, 2, false)] {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "printf abcdef; printf xyz >&2"]);
            let result =
                output_with_limits(&mut command, Duration::from_secs(5), stdout, stderr).await;
            if valid {
                let output = result.unwrap();
                assert!(output.status.success());
                assert_eq!(output.stdout, b"abcdef");
                assert_eq!(output.stderr, b"xyz");
            } else {
                assert!(result.unwrap_err().contains("大小限制"));
            }
        }
    }
}
