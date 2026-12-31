use std::fs;

#[tokio::test]
async fn deep_workspace_files_keep_status_diff_and_original_in_sync() {
    let cwd = &std::env::temp_dir().join(format!("lumo-long-git-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(cwd).unwrap();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .current_dir(cwd)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .unwrap()
            .trim_end()
            .to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "core.autocrlf", "false"]);
    git(&["config", "core.longpaths", "false"]);
    let path = format!("{}change[1].txt", "nested folder 0123456789/".repeat(12));
    let file = cwd.join(&path);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "first\n").unwrap();
    git(&["-c", "core.longpaths=true", "add", "."]);
    git(&[
        "-c",
        "core.longpaths=true",
        "-c",
        "user.name=QA",
        "-c",
        "user.email=qa@example.test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "deep",
    ]);
    fs::write(&file, "second\n").unwrap();

    let workspace = cwd.to_str().unwrap();
    let change = crate::read_git_snapshot(workspace, true).unwrap();
    assert_eq!(change["files"][0]["path"], path);
    assert_eq!(change["files"][0]["status"], "M");
    assert_eq!(change["files"][0]["additions"], 1);
    assert_eq!(change["files"][0]["deletions"], 1);
    let status = super::repository::summary(cwd).await.unwrap();
    assert_eq!(status["files"][0]["tree"], "M");
    let diff = crate::file_preview::git_diff(workspace.into(), path.clone(), 0)
        .await
        .unwrap();
    assert!(diff["text"].as_str().unwrap().contains("-first\n+second"));
    let original = crate::file_preview::original(workspace.into(), path.clone())
        .await
        .unwrap();
    assert_eq!(original.as_deref(), Some("first\n"));

    fs::remove_file(&file).unwrap();
    let deletion = crate::read_git_snapshot(workspace, true).unwrap();
    assert_eq!(deletion["files"][0]["status"], "D");
    assert_eq!(git(&["config", "--local", "core.longpaths"]), "false");
    // A deep nested repository must not accidentally show the outer HEAD.
    fs::write(file.parent().unwrap().join(".git"), "gitdir: missing").unwrap();
    assert!(crate::file_preview::git_diff(workspace.into(), path.clone(), 0)
        .await
        .is_err());
    // A deletion can also remove the entire directory chain.
    fs::remove_dir_all(cwd.join("nested folder 0123456789")).unwrap();
    let diff = crate::file_preview::git_diff(workspace.into(), path.clone(), 0)
        .await
        .unwrap();
    assert!(diff["text"].as_str().unwrap().contains("-first"));
    let original = crate::file_preview::original(workspace.into(), path)
        .await
        .unwrap();
    assert_eq!(original.as_deref(), Some("first\n"));
    assert!(!file.parent().unwrap().exists());
    assert_eq!(git(&["config", "--local", "core.longpaths"]), "false");
    fs::remove_dir_all(cwd).unwrap();
}
