//! Keep the existing TCC identity when replacing a macOS application.
use flate2::read::GzDecoder;
use std::{
    ffi::CString,
    fs,
    mem::MaybeUninit,
    os::unix::ffi::OsStrExt,
    path::{Component, Path, PathBuf},
    process::Command,
};

#[derive(Clone, Copy, Debug, serde::Serialize)]
pub(super) struct InstallBlock {
    pub message: &'static str,
    #[serde(skip)]
    pub operation: &'static str,
}

const TRANSLOCATED: InstallBlock = InstallBlock {
    message: "macOS 正在从临时位置运行 Lumo。请退出应用，在 Finder 中将 Lumo 拖到「应用程序」，再从那里打开并继续更新。",
    operation: "client_update_app_translocation",
};
const READ_ONLY: InstallBlock = InstallBlock {
    message:
        "Lumo 所在的磁盘为只读。请退出应用，将 Lumo 拖到「应用程序」，再从那里打开并继续更新。",
    operation: "client_update_read_only_volume",
};
const NOT_BUNDLED: InstallBlock = InstallBlock {
    message: "请从已安装的 Lumo.app 中执行更新，开发进程不能替换正式应用。",
    operation: "client_update_not_bundled",
};
const LOCATION_UNAVAILABLE: InstallBlock = InstallBlock {
    message: "无法读取 Lumo 的安装位置。请退出应用，然后从 Finder 的「应用程序」重新打开 Lumo。",
    operation: "client_update_location_unavailable",
};

fn install_bundle(executable: &Path) -> Result<&Path, InstallBlock> {
    let binary_dir = executable.parent().ok_or(NOT_BUNDLED)?;
    if !binary_dir.ends_with("Contents/MacOS") {
        return Err(NOT_BUNDLED);
    }
    binary_dir
        .parent()
        .and_then(Path::parent)
        .filter(|path| path.extension().is_some_and(|extension| extension == "app"))
        .ok_or(NOT_BUNDLED)
}

fn install_location(executable: &Path) -> Result<&Path, InstallBlock> {
    let bundle = install_bundle(executable)?;
    if bundle.ancestors().any(|ancestor| {
        ancestor.ends_with("d")
            && ancestor
                .parent()
                .and_then(Path::parent)
                .is_some_and(|path| path.ends_with("T/AppTranslocation"))
    }) {
        return Err(TRANSLOCATED);
    }

    let path = CString::new(bundle.as_os_str().as_bytes()).map_err(|_| LOCATION_UNAVAILABLE)?;
    let mut volume = MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: path is NUL terminated and statfs initializes volume on success.
    let flags = unsafe {
        if libc::statfs(path.as_ptr(), volume.as_mut_ptr()) != 0 {
            return Err(LOCATION_UNAVAILABLE);
        }
        volume.assume_init().f_flags
    };
    if flags & libc::MNT_RDONLY as u32 != 0 {
        return Err(READ_ONLY);
    }
    Ok(bundle)
}

pub(super) fn check_install_location() -> Result<(), InstallBlock> {
    // Use the same starting executable as Tauri's updater.
    let executable = tauri::utils::platform::current_exe().map_err(|_| LOCATION_UNAVAILABLE)?;
    install_location(&executable).map(|_| ())
}

fn codesign(arguments: &[&str], app: &Path) -> Result<String, String> {
    let output = Command::new("/usr/bin/codesign")
        .args(arguments)
        .arg(app)
        .output()
        .map_err(|error| format!("无法校验应用的 macOS 签名：{error}"))?;
    if !output.status.success() {
        return Err("更新应用的 macOS 签名无效或与当前签名身份不一致，已阻止安装以保留现有权限。请联系发布者。".into());
    }
    Ok(format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    ))
}

fn stable_requirement(details: &str) -> Result<&str, String> {
    let certificate =
        serde_json::from_str::<serde_json::Value>(include_str!("../../macos-signing.json"))
            .map_err(|_| "应用签名身份配置无效")?;
    let fingerprint = certificate["certificateSha1"]
        .as_str()
        .filter(|value| value.len() == 40)
        .ok_or("应用签名证书指纹无效")?;
    let requirement = details
        .lines()
        .find_map(|line| line.strip_prefix("designated => "));
    requirement.filter(|value| {
        !value.contains("cdhash") && value.to_ascii_uppercase().contains(fingerprint)
            && value.contains("identifier \"studio.lumo.desktop\"")
    }).ok_or_else(|| "当前应用或更新包没有使用 Lumo 固定的签名证书。请安装使用长期签名证书的正式版；旧 ad hoc 版本的授权可能需要在首次迁移时重新确认。".into())
}

fn developer_id_requirement() -> Result<String, String> {
    let config: serde_json::Value = serde_json::from_str(include_str!("../../macos-signing.json"))
        .map_err(|_| "应用签名身份配置无效")?;
    let team = config["developerIdTeam"]
        .as_str()
        .filter(|team| {
            team.len() == 10
                && team
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        })
        .ok_or("Apple Developer Team ID 无效")?;
    Ok(format!(
        "identifier \"studio.lumo.desktop\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"{team}\""
    ))
}

struct Extraction(PathBuf);
impl Drop for Extraction {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn unpack(bytes: &[u8], directory: &Path) -> Result<PathBuf, String> {
    let mut archive = tar::Archive::new(GzDecoder::new(bytes));
    let mut total = 0u64;
    let mut count = 0usize;
    for entry in archive.entries().map_err(|error| error.to_string())? {
        let mut entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path().map_err(|error| error.to_string())?;
        let components: Vec<_> = path.components().collect();
        if components.first() != Some(&Component::Normal(std::ffi::OsStr::new("Lumo.app")))
            || components
                .iter()
                .any(|part| !matches!(part, Component::Normal(_)))
            || entry.header().entry_type().is_hard_link()
        {
            return Err("更新包必须只包含 Lumo.app，且不能包含不安全的路径或硬链接".into());
        }
        if let Some(target) = entry.link_name().map_err(|error| error.to_string())? {
            let mut depth = components.len() - 1;
            for part in target.components() {
                match part {
                    Component::Normal(_) => depth += 1,
                    Component::CurDir => {}
                    Component::ParentDir if depth > 1 => depth -= 1,
                    _ => return Err("更新包包含指向应用外部的链接".into()),
                }
            }
        }
        count += 1;
        total = total.saturating_add(entry.size());
        if count > 100_000 || total > 2 * 1024 * 1024 * 1024 {
            return Err("解压后的更新包超过安全限额".into());
        }
        if !entry
            .unpack_in(directory)
            .map_err(|error| error.to_string())?
        {
            return Err("更新包路径无效".into());
        }
    }
    let app = directory.join("Lumo.app");
    if !app.join("Contents/Info.plist").is_file() || !app.join("Contents/MacOS/lumo").is_file() {
        return Err("更新包缺少完整的 Lumo.app".into());
    }
    Ok(app)
}

fn plist(app: &Path, key: &str) -> Result<String, String> {
    let output = Command::new("/usr/bin/plutil")
        .args(["-extract", key, "raw", "-o", "-"])
        .arg(app.join("Contents/Info.plist"))
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("应用信息不完整，已阻止安装".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub(super) fn verify_update(bytes: &[u8], cache: &Path, version: &str) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    let executable =
        tauri::utils::platform::current_exe().map_err(|_| LOCATION_UNAVAILABLE.message)?;
    let current = install_bundle(&executable).map_err(|block| block.message)?;
    codesign(
        &["--verify", "--deep", "--strict", "--all-architectures"],
        current,
    )?;
    let apple_requirement = developer_id_requirement()?;
    let is_developer_id =
        codesign(&["--verify", &format!("-R={apple_requirement}")], current).is_ok();
    let requirement = if is_developer_id {
        apple_requirement
    } else {
        let details = codesign(&["--display", "--requirements", "-"], current)?;
        stable_requirement(&details)?.to_owned()
    };
    let temporary = cache.join(format!("identity-check-{}", uuid::Uuid::new_v4()));
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&temporary)
        .map_err(|error| error.to_string())?;
    let extraction = Extraction(temporary);
    let candidate = unpack(bytes, &extraction.0)?;
    if plist(&candidate, "CFBundleIdentifier")? != plist(current, "CFBundleIdentifier")? {
        return Err("更新包更改了应用标识，已阻止安装以保留现有权限".into());
    }
    if plist(&candidate, "CFBundleShortVersionString")? != version {
        return Err("更新包内的应用版本与已签名的更新版本不一致，已阻止安装".into());
    }
    if !is_developer_id {
        let details = codesign(&["--display", "--requirements", "-"], &candidate)?;
        stable_requirement(&details)?;
    }
    codesign(
        &[
            "--verify",
            "--deep",
            "--strict",
            "--all-architectures",
            &format!("-R={requirement}"),
        ],
        &candidate,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};

    #[test]
    fn rejects_the_translocated_bundle_before_trying_to_write() {
        let executable = Path::new(
            "/private/var/folders/qa/T/AppTranslocation/123/d/Lumo.app/Contents/MacOS/lumo",
        );
        let block = install_location(executable).unwrap_err();
        assert_eq!(block.operation, TRANSLOCATED.operation);
        assert!(block.message.contains("应用程序"));
    }

    #[test]
    fn allows_writable_bundles_and_rejects_bare_binaries() {
        let directory =
            std::env::temp_dir().join(format!("lumo-update-location-{}", uuid::Uuid::new_v4()));
        let extraction = Extraction(directory);
        let bundle = extraction.0.join("AppTranslocation").join("Lumo.app");
        let binaries = bundle.join("Contents/MacOS");
        fs::create_dir_all(&binaries).unwrap();
        assert_eq!(install_location(&binaries.join("lumo")).unwrap(), bundle);
        assert_eq!(
            install_location(&extraction.0.join("lumo"))
                .unwrap_err()
                .operation,
            NOT_BUNDLED.operation
        );
    }

    #[test]
    fn rejects_hash_bound_or_missing_permission_identities() {
        for requirement in [
            "",
            "designated => cdhash H\"123\"",
            "designated => identifier \"studio.lumo.desktop\"",
        ] {
            assert!(stable_requirement(requirement).is_err());
        }
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../macos-signing.json")).unwrap();
        let requirement = format!(
            "identifier \"studio.lumo.desktop\" and anchor H\"{}\"",
            config["certificateSha1"].as_str().unwrap()
        );
        assert_eq!(
            stable_requirement(&format!("designated => {requirement}\n")).unwrap(),
            requirement.as_str()
        );
    }

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut archive = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
        for (path, data) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            archive.append_data(&mut header, path, *data).unwrap();
        }
        archive.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn validates_archive_shape_before_the_official_installer_runs() {
        let directory =
            std::env::temp_dir().join(format!("lumo-update-identity-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let extraction = Extraction(directory);
        for files in [
            vec![],
            vec![("Other.app/Contents/Info.plist", b"".as_slice())],
            vec![("Lumo.app/Contents/Info.plist", b"".as_slice())],
        ] {
            assert!(unpack(&archive(&files), &extraction.0).is_err());
        }
        let bytes = archive(&[
            ("Lumo.app/Contents/Info.plist", b"plist"),
            ("Lumo.app/Contents/MacOS/lumo", b"binary"),
        ]);
        assert_eq!(
            unpack(&bytes, &extraction.0).unwrap(),
            extraction.0.join("Lumo.app")
        );
        let candidate = extraction.0.join("Lumo.app");
        assert!(codesign(&["--verify", "--deep", "--strict"], &candidate).is_err());
    }

    #[test]
    fn rejects_links_outside_the_app_but_accepts_internal_framework_links() {
        let directory =
            std::env::temp_dir().join(format!("lumo-update-links-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let extraction = Extraction(directory.clone());
        for (target, rejected) in [
            ("/tmp/outside", true),
            ("../../outside", true),
            ("Versions/Current", false),
        ] {
            let mut archive = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
            let mut header = tar::Header::new_gnu();
            header.set_size(0);
            header.set_mode(0o777);
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_link_name(target).unwrap();
            header.set_cksum();
            archive
                .append_data(&mut header, "Lumo.app/Contents/Framework", std::io::empty())
                .unwrap();
            let bytes = archive.into_inner().unwrap().finish().unwrap();
            let error = unpack(&bytes, &extraction.0).unwrap_err();
            if rejected {
                assert!(error.contains("外部的链接"));
            } else {
                assert!(error.contains("缺少完整"));
            }
        }
        drop(extraction);
        assert!(!directory.exists());
    }
}
