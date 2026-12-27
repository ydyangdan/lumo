//! The Git for Windows launcher can exit before the process holding its pipes.
//! Only a job created for this invocation may be terminated.
use std::{
    os::windows::{
        io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle},
        process::{ChildExt, CommandExt},
    },
    process::{Child, Command, ExitStatus},
    ptr,
    sync::{Arc, Weak},
    thread::JoinHandle,
    time::Instant,
};
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{
        JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject},
        Threading::{ResumeThread, WaitForMultipleObjects, CREATE_NO_WINDOW, CREATE_SUSPENDED},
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

fn spawn_with(
    mut command: Command,
    assign_job: impl FnOnce(&Child) -> Option<OwnedHandle>,
) -> Result<(Child, Job), String> {
    let mut child = command
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .spawn()
        .map_err(|_| "无法启动 Git 保存检查点")?;
    // A restrictive parent job may forbid nesting. Resume the same process
    // once in that case and retain direct-child cleanup. Never break away or
    // retry a command (it could be an update-ref).
    let job = Job {
        handle: assign_job(&child),
        pipes: Vec::new(),
    };
    // SAFETY: the child's main thread was created suspended and is still owned.
    if unsafe { ResumeThread(child.main_thread_handle().as_raw_handle()) } != 1 {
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
                    Err("检查点保存超时，工作区未被修改".into())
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
