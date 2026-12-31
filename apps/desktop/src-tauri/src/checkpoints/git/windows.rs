//! The Git for Windows launcher can exit before the process holding its pipes.
//! Only a job created for this invocation may be terminated.
use std::{
    os::windows::{
        io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    },
    process::{Child, Command, ExitStatus},
    ptr,
    sync::{Arc, Weak},
    thread::JoinHandle,
    time::Instant,
};
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
        },
        JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject},
        Threading::{
            OpenThread, ResumeThread, WaitForMultipleObjects, CREATE_NO_WINDOW, CREATE_SUSPENDED,
            THREAD_SUSPEND_RESUME,
        },
        IO::CancelIoEx,
    },
};

pub(super) struct Job {
    handle: Option<OwnedHandle>,
    pipes: Vec<Weak<OwnedHandle>>,
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Some(handle) = &self.handle {
            // SAFETY: this non-inherited handle belongs to our private job.
            unsafe { TerminateJobObject(handle.as_raw_handle(), 1) };
        }
    }
}

fn assign(child: &Child) -> Option<OwnedHandle> {
    // SAFETY: null attributes and name create a non-inheritable, anonymous job.
    let raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: CreateJobObjectW transferred this live, unique handle to us.
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    // SAFETY: both handles are live throughout assignment.
    (unsafe { AssignProcessToJobObject(raw, child.as_raw_handle()) } != 0).then_some(job)
}

pub(super) fn spawn(command: Command) -> Result<(Child, Job), String> {
    spawn_with(command, assign)
}

fn resume_suspended_child(child: &Child) -> bool {
    // The child has not executed yet. Find its initial thread without relying
    // on the unstable std::os::windows::process::ChildExt API.
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if raw == INVALID_HANDLE_VALUE {
        return false;
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut entry = THREADENTRY32 {
        dwSize: std::mem::size_of::<THREADENTRY32>() as u32,
        ..Default::default()
    };
    let mut found = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        if entry.th32OwnerProcessID == child.id() {
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread.is_null() {
                return false;
            }
            let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
            return unsafe { ResumeThread(thread.as_raw_handle()) } == 1;
        }
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        found = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    false
}

fn spawn_with(
    mut command: Command,
    assign_job: impl FnOnce(&Child) -> Option<OwnedHandle>,
) -> Result<(Child, Job), String> {
    let mut child = command
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .spawn()
        .map_err(|e| {
            let message = "无法启动 Git 保存检查点";
            match command.get_current_dir() {
                Some(cwd) => crate::cli_process::workspace_start_error(cwd, &e, message),
                None => message.to_owned(),
            }
        })?;
    // A restrictive parent job may forbid nesting. Resume the same process
    // once in that case and retain direct-child cleanup. Never break away or
    // retry a command (it could be an update-ref).
    let job = Job {
        handle: assign_job(&child),
        pipes: Vec::new(),
    };
    if !resume_suspended_child(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err("无法运行 Git 检查点进程".into());
    }
    Ok((child, job))
}

impl Job {
    // Only needed when the host forbids a nested job. The worker owns the
    // duplicate so that finishing a write still closes stdin and delivers EOF.
    pub(super) fn watch_pipe(&mut self, pipe: &impl AsHandle) -> Option<Arc<OwnedHandle>> {
        if self.handle.is_some() {
            return None;
        }
        let handle = Arc::new(pipe.as_handle().try_clone_to_owned().ok()?);
        self.pipes.push(Arc::downgrade(&handle));
        Some(handle)
    }

    fn cancel_pipes(&self, threads: &[HANDLE]) {
        // Rust's Windows child pipes can use overlapped I/O. Cancel only our
        // own pending operations, not the unassigned descendant. Retry briefly
        // if a worker was between calls when the deadline expired.
        for _ in 0..10 {
            for pipe in self.pipes.iter().filter_map(Weak::upgrade) {
                // SAFETY: the duplicate is live and private to this invocation.
                unsafe { CancelIoEx(pipe.as_raw_handle(), ptr::null()) };
            }
            // SAFETY: the caller retains both thread handles until we return.
            if unsafe { WaitForMultipleObjects(threads.len() as u32, threads.as_ptr(), 1, 10) }
                != WAIT_TIMEOUT
            {
                break;
            }
        }
    }

    pub(super) fn wait<W, R>(
        mut self,
        child: &mut Child,
        writer: &JoinHandle<W>,
        reader: &JoinHandle<R>,
        deadline: Instant,
    ) -> Result<ExitStatus, String> {
        // Include both pipe threads in the original deadline. The launcher
        // alone can finish while its worker still holds stdin or stdout open.
        let handles = [
            child.as_raw_handle(),
            writer.as_raw_handle(),
            reader.as_raw_handle(),
        ];
        let millis = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .saturating_add(1)
            .min(u32::MAX as u128 - 1) as u32;
        // SAFETY: all handles are distinct and borrowed until the wait ends.
        match unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 1, millis) } {
            WAIT_OBJECT_0 => {
                let status = child.wait().map_err(|_| "无法读取 Git 检查点进程")?;
                // Normal completion must not kill independent background work.
                self.handle.take();
                Ok(status)
            }
            outcome => {
                if self.handle.is_none() {
                    let _ = child.kill();
                    self.cancel_pipes(&handles[1..]);
                }
                if outcome == WAIT_TIMEOUT {
                    Err(super::TIMEOUT.into())
                } else {
                    Err("无法等待 Git 检查点进程".into())
                }
            }
        }
        // On failure Drop terminates the assigned tree before the caller
        // reaps the launcher.
    }
}

#[cfg(test)]
mod tests;
