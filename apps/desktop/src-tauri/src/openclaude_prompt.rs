//! Rust rejects CR/LF arguments for Windows batch files. OpenClaude accepts a
//! file name instead. Stream the exact instructions once, without a disk copy.
use std::{
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::Path,
};
use tokio::{
    io::AsyncWriteExt,
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
    process::Command,
};
use windows_sys::Win32::{
    Security::*,
    Storage::FileSystem::FILE_GENERIC_READ,
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};
pub(super) type Prompt = NamedPipeServer;
pub(super) const UNSUPPORTED: &str =
    "OpenClaude 无法读取多行系统指令。请更新到支持 --append-system-prompt-file 的版本后重试。";
pub(super) const TIMED_OUT: &str =
    "OpenClaude 读取系统指令超时，任务未发送。请检查 CLI 版本与启动状态。";

fn private_pipe(name: &str) -> io::Result<NamedPipeServer> {
    let mut handle = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: OpenProcessToken succeeded and ownership is transferred once.
    let token = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut user = [0u64; 32];
    let mut acl = [0u32; 64];
    let mut size = 0;
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let desc = std::ptr::addr_of_mut!(descriptor).cast();
    // SAFETY: The buffers are aligned for TOKEN_USER and ACL, respectively.
    // All pointers remain live until Windows copies the descriptor on creation.
    unsafe {
        if GetTokenInformation(
            token.as_raw_handle().cast(),
            TokenUser,
            user.as_mut_ptr().cast(),
            size_of_val(&user) as u32,
            &mut size,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let access = acl.as_mut_ptr().cast();
        if InitializeAcl(access, size_of_val(&acl) as u32, ACL_REVISION) == 0
            || AddAccessAllowedAce(access, ACL_REVISION, FILE_GENERIC_READ, sid) == 0
            || InitializeSecurityDescriptor(desc, 1) == 0
            || SetSecurityDescriptorOwner(desc, sid, 0) == 0
            || SetSecurityDescriptorDacl(desc, 1, access, 0) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: desc,
            bInheritHandle: 0,
        };
        ServerOptions::new()
            .access_inbound(false)
            .first_pipe_instance(true)
            .max_instances(1)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(name, std::ptr::addr_of_mut!(attributes).cast())
    }
}

pub(super) fn configure(
    cmd: &mut Command,
    instructions: &str,
) -> Result<Option<NamedPipeServer>, String> {
    let program = Path::new(cmd.as_std().get_program());
    if !instructions.contains(['\r', '\n'])
        || !program
            .file_name()
            .is_some_and(|f| f.eq_ignore_ascii_case("openclaude.cmd"))
    {
        return Ok(None);
    }
    let name = format!(r"\\.\pipe\lumo-openclaude-{}", uuid::Uuid::new_v4());
    let server = private_pipe(&name)
        .map_err(|_| "无法为 OpenClaude 创建本地指令管道，任务未发送。请检查 Windows 权限。")?;
    cmd.args(["--append-system-prompt-file", &name]);
    Ok(Some(server))
}

pub(super) async fn send(
    mut pipe: Prompt,
    instructions: &str,
    timeout: std::time::Duration,
) -> Result<(), &'static str> {
    tokio::time::timeout(timeout, async {
        pipe.connect().await?;
        pipe.write_all(instructions.as_bytes()).await
    })
    .await
    .map_err(|_| TIMED_OUT)?
    .map_err(|_| UNSUPPORTED)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs::File, io::Read};

    #[tokio::test]
    async fn windows_openclaude_batch_streams_the_exact_prompt_once() {
        for text in [
            "中文\r\nsecond & %PATH%\n🙂".to_owned(),
            "一行\r\n😀\n".repeat(32000),
        ] {
            let mut command = Command::new(r"C:\带 空格\OpenClaude.CMD");
            let server = configure(&mut command, &text).unwrap().unwrap();
            let args: Vec<_> = command.as_std().get_args().collect();
            assert_eq!(args.len(), 2);
            assert_eq!(args[0], "--append-system-prompt-file");
            let path = args[1].to_str().unwrap().to_owned();
            assert!(private_pipe(&path).is_err());
            assert!(File::options().write(true).open(&path).is_err());
            let reader = path.clone();
            let received = tokio::task::spawn_blocking(move || {
                let mut data = Vec::new();
                File::open(reader).unwrap().read_to_end(&mut data).unwrap();
                data
            });
            send(server, &text, std::time::Duration::from_secs(10))
                .await
                .unwrap();
            assert_eq!(received.await.unwrap(), text.as_bytes());
            assert!(File::open(path).is_err());
        }
    }

    #[tokio::test]
    async fn windows_openclaude_unread_pipe_times_out_and_disappears() {
        let mut cmd = Command::new("openclaude.cmd");
        let pipe = configure(&mut cmd, "a\nb").unwrap().unwrap();
        let name = cmd.as_std().get_args().nth(1).unwrap();
        assert_eq!(
            send(pipe, "a\nb", std::time::Duration::from_millis(30)).await,
            Err(TIMED_OUT)
        );
        // Cancellation of ConnectNamedPipe is delivered asynchronously by IOCP.
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while private_pipe(name.to_str().unwrap()).is_err() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }

    #[test]
    fn windows_openclaude_preserves_other_commands_and_single_line_prompts() {
        for (program, text) in [
            ("openclaude.cmd", "single"),
            ("openclaude.exe", "a\nb"),
            ("custom.cmd", "a\rb"),
        ] {
            let mut cmd = Command::new(program);
            assert!(configure(&mut cmd, text).unwrap().is_none());
            assert_eq!(cmd.as_std().get_args().count(), 0);
        }
    }
}
