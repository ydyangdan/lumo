use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{Read, Write},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};
const OUTPUT_LIMIT: usize = 256 * 1024;
#[derive(Default)]
pub struct Output {
    bytes: VecDeque<u8>,
    end: u64,
    running: bool,
    exit_success: Option<bool>,
}
impl Output {
    pub fn running(&self) -> bool {
        self.running
    }
    fn append(&mut self, bytes: &[u8]) -> u64 {
        let offset = self.end;
        self.end += bytes.len() as u64;
        self.bytes.extend(bytes);
        if self.bytes.len() > OUTPUT_LIMIT {
            self.bytes.drain(..self.bytes.len() - OUTPUT_LIMIT);
        }
        offset
    }
    pub fn snapshot(&self) -> Value {
        json!({"bytes":self.bytes.iter().copied().collect::<Vec<_>>(), "start":self.end-self.bytes.len() as u64, "end":self.end, "running":self.running,"exitSuccess":self.exit_success})
    }
}
pub struct Terminal {
    pub master: Box<dyn MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub killer: Box<dyn ChildKiller + Send + Sync>,
    pub output: Arc<Mutex<Output>>,
    account_pid: Option<Arc<Mutex<Option<u32>>>>,
    pub account_sign_out: Option<bool>,
    pub cwd: String,
    pub session_id: String,
    pub title: String,
    pub run_id: Option<String>,
    pub started_at: u64,
}
pub type Terminals = Arc<Mutex<HashMap<String, Terminal>>>;
pub struct Options {
    pub session_id: String,
    pub title: Option<String>,
    pub command: Option<String>,
    pub run_id: Option<String>,
    pub launch: Option<Launch>,
    pub cli_use: Option<crate::installations::CliUse>,
}
pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub remove_env: Vec<String>,
    pub sign_out: bool,
}
fn launch_command(launch: &Launch) -> Result<CommandBuilder, String> {
    #[cfg(windows)]
    let batch = if std::path::Path::new(&launch.program)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
        }) {
        // CreateProcess cannot execute npm batch shims. Keep the path in an
        // environment variable so cmd expands it once, inside the quotes.
        // Login arguments are fixed native tokens, never arbitrary shell text.
        if launch.program.chars().any(|c| c == '"' || c.is_control())
            || launch.args.iter().any(|argument| {
                !argument
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
            })
        {
            return Err("CLI 登录命令包含无法通过批处理启动的参数".into());
        }
        let shell = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into());
        let command = format!(r#""{}" {}"#, launch.program, launch.args.join(" "));
        let mut batch = CommandBuilder::new(shell);
        batch.args(["/D", "/V:OFF", "/S", "/C", "%LUMO_ACCOUNT_SHIM_COMMAND%"]);
        Some((batch, command))
    } else {
        None
    };
    #[cfg(not(windows))]
    let batch: Option<(CommandBuilder, String)> = None;
    let (mut cmd, command) = if let Some((batch, command)) = batch {
        (batch, Some(command))
    } else {
        let mut direct = CommandBuilder::new(&launch.program);
        direct.args(&launch.args);
        (direct, None)
    };
    for variable in &launch.remove_env {
        cmd.env_remove(variable);
    }
    for (name, value) in &launch.env {
        cmd.env(name, value);
    }
    if let Some(command) = command {
        cmd.env("LUMO_ACCOUNT_SHIM_COMMAND", command);
    }
    Ok(cmd)
}

pub fn open(
    app: AppHandle,
    cwd: String,
    id: String,
    terminals: Terminals,
    path: String,
    options: Options,
) -> Result<Value, String> {
    if id.is_empty() || id.len() > 100 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("终端标识无效".into());
    }
    let cwd = std::fs::canonicalize(&cwd)
        .map_err(|_| "终端工作目录不存在")?
        .to_string_lossy()
        .into_owned();
    let mut registry = terminals.lock().map_err(|_| "终端注册表不可用")?;
    let mut id = id;
    let mut reused_output = None;
    if options.run_id.is_some() && options.command.is_some() {
        // Reuse only an exited agent-owned slot. Concurrent services keep independent PTYs.
        if let Some(existing) = registry
            .iter()
            .filter(|(_, t)| {
                t.session_id == options.session_id
                    && t.cwd == cwd
                    && t.run_id.is_some()
                    && t.output.lock().is_ok_and(|o| !o.running)
            })
            .min_by_key(|(_, t)| t.started_at)
            .map(|(id, _)| id.clone())
        {
            id = existing;
            reused_output = registry.remove(&id).map(|terminal| terminal.output);
        }
    }
    if let Some(terminal) = registry.get(&id) {
        if terminal.cwd != cwd || terminal.session_id != options.session_id {
            return Err("终端已属于另一个工作区或会话".into());
        }
        return Ok(terminal
            .output
            .lock()
            .map_err(|_| "终端输出不可用")?
            .snapshot());
    }
    if options.launch.is_none() && options.session_id.starts_with("account:") {
        return Err("账号登录终端已关闭，请重新发起登录。".into());
    }
    if registry.len() >= 32 {
        let finished_login = registry
            .iter()
            .filter(|(_, terminal)| {
                terminal.account_sign_out.is_some()
                    && terminal.output.lock().is_ok_and(|output| !output.running())
            })
            .min_by_key(|(_, terminal)| terminal.started_at)
            .map(|(id, _)| id.clone());
        if let Some(id) = finished_login {
            registry.remove(&id);
        } else {
            return Err("最多同时保留 32 个终端，请关闭不再使用的标签页".into());
        }
    }
    let activity = crate::checkpoints::activity::terminal(&cwd, &options.session_id)?;
    let pty = native_pty_system()
        .openpty(PtySize {
            rows: 30,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let shell = std::env::var("COMSPEC").unwrap_or("cmd.exe".into());
    #[cfg(not(windows))]
    let shell = crate::login_shell(std::env::var("SHELL").ok().as_deref());
    let path = if options.launch.is_none() {
        crate::cli::terminal_path(path)
    } else {
        path
    };
    let generations = crate::cli_install::generations::use_search_path(&path)?;
    let generation = options
        .launch
        .as_ref()
        .map(|launch| crate::cli_install::generations::use_program(&launch.program))
        .transpose()?;
    let mut cmd = if let Some(launch) = &options.launch {
        launch_command(launch)?
    } else {
        let mut cmd = CommandBuilder::new(shell);
        if let Some(command) = &options.command {
            #[cfg(windows)]
            cmd.args(["/D", "/S", "/C", command]);
            #[cfg(not(windows))]
            cmd.args(["-lc", command]);
        } else {
            #[cfg(not(windows))]
            cmd.arg("-l");
        }
        cmd
    };
    // cmd.exe treats verbatim drive paths returned by canonicalize as UNC and
    // silently falls back to C:\Windows. Only simplify unambiguous paths for
    // the child; retain the canonical spelling for terminal ownership checks.
    cmd.cwd(dunce::simplified(std::path::Path::new(&cwd)));
    cmd.env("TERM", "xterm-256color");
    cmd.env("PATH", path);
    let mut reader = pty.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pty.master.take_writer().map_err(|e| e.to_string())?;
    // Complete fallible PTY setup before starting the process. A setup error
    // must not leave a login child alive after releasing its CLI-use permit.
    let mut child: Box<dyn Child + Send + Sync> =
        pty.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    for lease in &generations {
        lease.bind_child(child.process_id());
    }
    if let Some(Some(lease)) = &generation {
        lease.bind_child(child.process_id());
    }
    let killer = child.clone_killer();
    let account_pid = options
        .launch
        .as_ref()
        .map(|_| Arc::new(Mutex::new(child.process_id())));
    let reused = reused_output.is_some();
    let output = reused_output.unwrap_or_else(|| Arc::new(Mutex::new(Output::default())));
    {
        let mut current = output.lock().map_err(|_| "终端输出不可用")?;
        current.running = true;
        current.exit_success = None;
    }
    let title = options
        .title
        .unwrap_or_else(|| options.command.clone().unwrap_or_else(|| "交互终端".into()));
    registry.insert(
        id.clone(),
        Terminal {
            master: pty.master,
            writer,
            killer,
            output: output.clone(),
            account_pid: account_pid.clone(),
            account_sign_out: options.launch.as_ref().map(|launch| launch.sign_out),
            cwd,
            session_id: options.session_id,
            title,
            run_id: options.run_id,
            started_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        },
    );
    let mut snapshot = output.lock().unwrap().snapshot();
    snapshot["terminalId"] = json!(id);
    snapshot["reused"] = json!(reused);
    drop(registry);
    drop(pty.slave);
    let _ = app.emit("terminal-state", json!({"id":id}));
    std::thread::spawn(move || {
        let _cli_use = options.cli_use;
        let publish = |bytes: &[u8]| {
            let offset = output.lock().unwrap().append(bytes);
            let _ = app.emit(
                "terminal-output",
                json!({"id":id,"offset":offset,"bytes":bytes}),
            );
        };
        if reused {
            publish("\r\n--- 下一条命令 ---\r\n".as_bytes());
        }
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            publish(&buf[..n]);
        }
        let status = if let Some(account_pid) = account_pid {
            loop {
                let result = {
                    let mut pid = account_pid.lock().unwrap();
                    let result = child.try_wait();
                    if !matches!(result, Ok(None)) {
                        // Pin the recorded PID through reaping so a retry cannot
                        // signal a process group whose ID has been reused.
                        *pid = None;
                    }
                    result
                };
                match result {
                    Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                    Ok(Some(status)) => break Ok(status),
                    Err(error) => break Err(error),
                }
            }
        } else {
            child.wait()
        };
        drop(generation);
        drop(generations);
        drop(_cli_use);
        if let Some(activity) = activity {
            let _ = activity.complete();
        }
        publish(format!("\r\n[终端已退出：{status:?}]\r\n").as_bytes());
        let success = status.is_ok_and(|status| status.success());
        {
            let mut current = output.lock().unwrap();
            current.running = false;
            current.exit_success = Some(success);
        }
        let _ = app.emit(
            "terminal-state",
            json!({"id":id,"running":false,"exitSuccess":success}),
        );
        crate::task_inbox::automation::wake(&app);
        // Keep the bounded output until the user closes this resource. Hiding UI never kills it.
    });
    Ok(snapshot)
}
pub fn list(terminals: &Terminals) -> Result<Value, String> {
    let registry = terminals.lock().map_err(|_| "终端注册表不可用")?;
    Ok(Value::Array(
        registry
            .iter()
            .map(|(id, terminal)| {
                let output = terminal.output.lock().ok();
                json!({
                    "id": id,
                    "cwd": terminal.cwd,
                    "sessionId": terminal.session_id,
                    "title": terminal.title,
                    "running": output.as_ref().is_some_and(|output| output.running),
                    "exitSuccess": output.and_then(|output| output.exit_success),
                    "startedAt": terminal.started_at,
                    "runId": terminal.run_id,
                })
            })
            .collect(),
    ))
}
pub fn close(terminals: &Terminals, id: &str) -> Result<(), String> {
    let mut registry = terminals.lock().map_err(|_| "终端注册表不可用")?;
    if let Some(terminal) = registry.get_mut(id) {
        if let Some(account_pid) = terminal.account_pid.clone() {
            let output = terminal.output.clone();
            let mut killer = terminal.killer.clone_killer();
            drop(registry);
            {
                let pid = account_pid.lock().map_err(|_| "账号认证进程状态不可用")?;
                if let Some(pid) = *pid {
                    stop_account_child(pid, &mut *killer)?;
                }
            }
            // Login helpers can outlive their launcher. Wait for terminal
            // output to drain and its CLI-use permit to be released before
            // allowing a replacement to use the same credentials.
            let deadline = Instant::now() + Duration::from_secs(5);
            while output.lock().map_err(|_| "终端输出不可用")?.running() {
                if Instant::now() >= deadline {
                    return Err("上一轮账号认证尚未退出，请稍后重试。".into());
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let mut registry = terminals.lock().map_err(|_| "终端注册表不可用")?;
            if registry
                .get(id)
                .is_some_and(|terminal| Arc::ptr_eq(&terminal.output, &output))
            {
                registry.remove(id);
            }
            return Ok(());
        }
        let running = terminal
            .output
            .lock()
            .map_err(|_| "终端输出不可用")?
            .running;
        if running {
            if let Err(error) = terminal.killer.kill() {
                #[cfg(unix)]
                let exited = error.raw_os_error() == Some(libc::ESRCH);
                #[cfg(not(unix))]
                let exited = false;
                if !exited {
                    return Err(format!("无法停止终端进程：{error}"));
                }
            }
        }
        // Retain control when stopping fails. An exited or missing resource can
        // be closed repeatedly, including after a short-lived login command.
        registry.remove(id);
    }
    Ok(())
}

#[cfg(unix)]
fn stop_account_child(pid: u32, _killer: &mut dyn ChildKiller) -> Result<(), String> {
    // portable-pty creates a separate session for each child. Stop the full
    // login process group, including npm/Node launcher descendants.
    if unsafe { libc::kill(-(pid as i32), libc::SIGKILL) } == -1 {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ESRCH) {
            return Err(format!("无法停止账号认证：{error}"));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn stop_account_child(pid: u32, killer: &mut dyn ChildKiller) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let mut command = Command::new("taskkill.exe");
    crate::cli_process::hide_console_std(&mut command);
    if let Ok(mut taskkill) = command
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        let deadline = Instant::now() + Duration::from_secs(3);
        while matches!(taskkill.try_wait(), Ok(None)) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        match taskkill.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => {}
            _ => {
                let _ = taskkill.kill();
                let _ = taskkill.wait();
            }
        }
    }
    killer
        .kill()
        .map_err(|error| format!("无法停止账号认证：{error}"))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn stopping_an_account_launcher_also_closes_its_child_output() {
        use std::{
            io::{BufRead, BufReader},
            os::unix::process::CommandExt,
            process::{Command, Stdio},
        };

        let mut child = Command::new("/bin/sh")
            .args(["-c", "/bin/sleep 30 & printf '%s\\n' \"$!\"; wait"])
            .process_group(0)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut reader = BufReader::new(child.stdout.take().unwrap());
        let mut descendant = String::new();
        reader.read_line(&mut descendant).unwrap();
        assert!(descendant.trim().parse::<u32>().is_ok());

        stop_account_child(child.id(), &mut *child.clone_killer()).unwrap();
        assert!(!child.wait().unwrap().success());
        let (done, drained) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = done.send(reader.read(&mut [0; 1]).unwrap());
        });
        assert_eq!(drained.recv_timeout(Duration::from_secs(2)).unwrap(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn windows_conpty_killer_reports_actual_success_and_accepts_exited_child() {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = CommandBuilder::new("cmd.exe");
        cmd.args(["/D", "/C", "pause"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        let mut killer = child.clone_killer();
        killer
            .kill()
            .expect("successful Win32 termination must not return ERROR_SUCCESS as an error");
        child.wait().unwrap();
        killer
            .kill()
            .expect("closing an exited process must be idempotent");
    }

    #[cfg(windows)]
    #[test]
    fn windows_account_pty_starts_a_batch_shim_from_a_path_with_spaces_and_ampersands() {
        let directory =
            std::env::temp_dir().join(format!("lumo login & test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let file = directory.join("agent.cmd");
        std::fs::write(
            &file,
            "@echo off\r\nif not \"%*\"==\"auth login\" exit /b 17\r\necho AUTH_PTY_OK\r\n",
        )
        .unwrap();
        let pty = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut reader = pty.master.try_clone_reader().unwrap();
        let mut child = pty
            .slave
            .spawn_command(
                launch_command(&Launch {
                    program: file.to_str().unwrap().into(),
                    args: vec!["auth".into(), "login".into()],
                    env: HashMap::new(),
                    remove_env: Vec::new(),
                    sign_out: false,
                })
                .unwrap(),
            )
            .unwrap();
        drop(pty.slave);
        // An account command must be able to start before any terminal viewer
        // attaches. Bound the wait even if ConPTY is waiting for a cursor reply.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if std::time::Instant::now() >= deadline {
                child.kill().unwrap();
                child.wait().unwrap();
                drop(pty.master);
                let _ = std::fs::remove_dir_all(&directory);
                panic!("account command stalled without a terminal viewer");
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        drop(pty.master);
        let mut output = String::new();
        reader.read_to_string(&mut output).unwrap();
        assert!(status.success(), "{output}");
        assert!(output.contains("AUTH_PTY_OK"), "{output}");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_terminal_child_keeps_the_selected_directory() {
        let directory =
            std::env::temp_dir().join(format!("lumo 终端 cwd-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let canonical = std::fs::canonicalize(&directory).unwrap();
        // A redirected cmd may replace non-ASCII directory names with '?'.
        // Read a unique marker by relative path instead of decoding "cd".
        let marker = uuid::Uuid::new_v4().to_string();
        let file = directory.join("cwd.txt");
        std::fs::write(&file, &marker).unwrap();
        let output = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "type cwd.txt"])
            .current_dir(dunce::simplified(&canonical))
            .output()
            .unwrap();
        assert!(output.status.success());
        assert!(!String::from_utf8_lossy(&output.stderr).contains("UNC"));
        assert_eq!(output.stdout, marker.as_bytes());
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }
    #[test]
    fn bounded_output_keeps_absolute_cursor_for_reattachment() {
        let mut output = Output::default();
        assert_eq!(output.append(b"abc"), 0);
        assert_eq!(output.append(&vec![b'x'; OUTPUT_LIMIT]), 3);
        let snapshot = output.snapshot();
        assert_eq!(snapshot["start"], 3);
        assert_eq!(snapshot["end"], OUTPUT_LIMIT as u64 + 3);
        assert_eq!(snapshot["bytes"].as_array().unwrap().len(), OUTPUT_LIMIT);
    }
}
