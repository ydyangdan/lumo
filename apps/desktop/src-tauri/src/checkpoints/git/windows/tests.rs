use super::*;
use std::{
    fs,
    io::{Read, Write},
    os::windows::fs::OpenOptionsExt,
    process::{self, Stdio},
    thread,
    time::Duration,
};

const ROLE: &str = "LUMO_QA_GIT_PEER";
const MARKER: &str = "LUMO_QA_GIT_PIPE_LOCK";

fn peer(role: &str) -> Command {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "checkpoints::git::windows::tests::wrapper_peer",
        "--ignored",
        "--nocapture",
    ])
    .creation_flags(CREATE_NO_WINDOW)
    .env(ROLE, role)
    .stderr(Stdio::null());
    cmd
}

#[test]
#[ignore = "Windows Git launcher fixture invoked by the parent tests"]
fn wrapper_peer() {
    let Some(role) = std::env::var_os(ROLE) else {
        return;
    };
    let role = role.to_str().expect("invalid peer role");
    match role {
        "hold" => {
            // Deny opening or deleting the marker while the pipe owner lives.
            let path = std::path::PathBuf::from(std::env::var_os(MARKER).unwrap());
            let release = path.with_extension("release");
            let mut marker = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .share_mode(0)
                .open(path)
                .unwrap();
            marker.write_all(b"started").unwrap();
            let limit = Instant::now() + Duration::from_secs(12);
            while Instant::now() < limit {
                if fs::remove_file(&release).is_ok() {
                    marker.write_all(b"-released").unwrap();
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            process::exit(42);
        }
        "echo" => {
            let mut data = Vec::new();
            std::io::stdin().read_to_end(&mut data).unwrap();
            std::io::stdout().write_all(&data).unwrap();
            std::io::stdout().flush().unwrap();
            process::exit(1);
        }
        "detach" => {
            // A successful Git invocation can schedule independent maintenance.
            // Even with null stdio, Windows can pass on other inheritable handles.
            use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
            for handle in [
                std::io::stdin().as_raw_handle(),
                std::io::stdout().as_raw_handle(),
            ] {
                // SAFETY: this fixture owns both standard handles for its lifetime.
                assert_ne!(
                    unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) },
                    0
                );
            }
            peer("background")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .spawn()
                .unwrap();
            process::exit(0);
        }
        "background" => {
            let marker = std::path::PathBuf::from(std::env::var_os(MARKER).unwrap());
            let go = marker.with_extension("go");
            let limit = Instant::now() + Duration::from_secs(5);
            while Instant::now() < limit {
                if fs::rename(&go, &marker).is_ok() {
                    process::exit(0);
                }
                thread::sleep(Duration::from_millis(10));
            }
            process::exit(42);
        }
        "relay" | "wait" | "exit" => {
            // Inherit both pipes like cmd/git.exe launching the native binary.
            let mut child = peer(if role == "relay" { "echo" } else { "hold" })
                .spawn()
                .unwrap();
            if role == "exit" {
                process::exit(0);
            }
            process::exit(child.wait().unwrap().code().unwrap());
        }
        _ => panic!("unexpected role"),
    }
}

fn exercise(role: &str, nested: bool) {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let marker =
        std::env::temp_dir().join(format!("lumo-git-pipes-{}-{role}-{nonce}", process::id()));
    let mut cmd = peer(role);
    cmd.env(MARKER, &marker)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let (mut child, mut job) = if nested {
        spawn(cmd).unwrap()
    } else {
        spawn_with(cmd, |_| None).unwrap()
    };
    if nested && job.handle.is_none() {
        // A runner may itself prohibit nested jobs. Still exercise the
        // fallback there, but require assignment on an unrestricted host.
        use windows_sys::Win32::System::JobObjects::IsProcessInJob;
        let mut inside = 0;
        // SAFETY: the process handle is live and inside is writable.
        assert_ne!(
            unsafe { IsProcessInJob(child.as_raw_handle(), ptr::null_mut(), &mut inside) },
            0
        );
        assert_ne!(inside, 0);
    } else {
        assert_eq!(job.handle.is_some(), nested);
    }
    let nested = job.handle.is_some();
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let input_guard = job.watch_pipe(&input);
    let output_guard = job.watch_pipe(&output);
    let size = if role == "detach" { 0 } else { 1024 * 1024 };
    let writer = thread::spawn(move || {
        let _guard = input_guard;
        input.write_all(&vec![b'x'; size])
    });
    let reader = thread::spawn(move || {
        let _guard = output_guard;
        let mut data = Vec::new();
        if let Err(error) = output.read_to_end(&mut data) {
            assert!(!nested);
            assert_eq!(
                error.raw_os_error(),
                Some(windows_sys::Win32::Foundation::ERROR_OPERATION_ABORTED as i32)
            );
        }
        data
    });
    let ready = Instant::now() + Duration::from_secs(8);
    if role == "detach" {
        let status = job.wait(&mut child, &writer, &reader, ready).unwrap();
        assert!(status.success());
        writer.join().unwrap().unwrap();
        reader.join().unwrap();
        fs::write(marker.with_extension("go"), b"after completion").unwrap();
        while !marker.exists() {
            assert!(Instant::now() < ready, "background helper was terminated");
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(fs::read(&marker).unwrap(), b"after completion");
        fs::remove_file(marker).unwrap();
        return;
    }
    if role == "relay" || role == "echo" {
        let status = job.wait(&mut child, &writer, &reader, ready).unwrap();
        assert_eq!(status.code(), Some(1), "optional Git query exit code");
        writer.join().unwrap().unwrap();
        assert!(reader.join().unwrap().ends_with(&vec![b'x'; 1024 * 1024]));
        return;
    }
    while !marker.exists() || (role == "exit" && child.try_wait().unwrap().is_none()) {
        assert!(Instant::now() < ready, "peer never acquired the pipes");
        thread::sleep(Duration::from_millis(10));
    }
    assert!(!writer.is_finished() && !reader.is_finished());
    let start = Instant::now();
    let result = job.wait(
        &mut child,
        &writer,
        &reader,
        start + Duration::from_millis(150),
    );
    if result.is_err() {
        let _ = child.kill();
        child.wait().unwrap();
    }
    assert!(result.unwrap_err().contains("检查点保存超时"));
    assert!(writer.join().unwrap().is_err());
    reader.join().unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(3),
        "inherited pipes stalled the joins"
    );
    if !nested && matches!(role, "wait" | "exit") {
        // The unassigned worker must still be alive after our pipe threads
        // finish. Release only this test's helper and verify that it exited.
        fs::write(marker.with_extension("release"), b"done").unwrap();
        while fs::read(&marker).is_err() {
            assert!(Instant::now() < ready, "unassigned worker did not exit");
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(fs::read(&marker).unwrap(), b"started-released");
    } else {
        assert_eq!(fs::read(&marker).unwrap(), b"started");
    }
    fs::remove_file(marker).unwrap();
}

#[test]
fn timeout_releases_both_pipes_even_if_the_launcher_has_already_exited() {
    exercise("wait", true);
    exercise("exit", true);
}

#[test]
fn nested_output_and_optional_exit_code_are_preserved() {
    exercise("relay", true);
}

#[test]
fn successful_completion_does_not_kill_detached_work() {
    exercise("detach", true);
}

#[test]
fn restricted_parent_job_keeps_direct_child_wait_and_cleanup() {
    exercise("echo", false);
    exercise("relay", false);
    exercise("hold", false);
}

#[test]
fn restricted_parent_job_cancels_our_io_without_terminating_the_worker() {
    exercise("wait", false);
    exercise("exit", false);
}
