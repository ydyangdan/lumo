use super::*;
use crate::checkpoints::tests::Repo;

const REFERENCE: &str = "refs/lumo/checkpoints/fixture/delayed";

fn setup() -> (Repo, Git, String) {
    let repo = Repo::new();
    repo.write("snapshot.txt", b"original\n");
    repo.git(&["add", "snapshot.txt"]);
    repo.git(&["-c", "commit.gpgSign=false", "commit", "-qm", "baseline"]);
    let git = Git {
        cwd: repo.project.clone(),
        deadline: Instant::now() + Duration::from_secs(15),
    };
    let commit = git.text(&["rev-parse", "HEAD"]).unwrap();
    (repo, git, commit)
}

#[test]
fn delayed_real_update_is_confirmed_under_the_original_deadline() {
    let (repo, mut git, commit) = setup();
    repo.git(&["config", "log.showSignature", "true"]);
    repo.git(&["notes", "add", "-m", "extra notes", &commit]);
    let index = std::fs::read(repo.project.join(".git/index")).unwrap();
    git.deadline = Instant::now() + Duration::from_secs(2);
    let mut delayed = false;
    let result = create(&git, REFERENCE, &commit, |writer, args| {
        // Delay the acknowledgement, not the write. Forward the real argument
        // vector to Git without interpolating data into the shell command.
        let mut command = vec![
            "-c",
            r#"alias.lumo-delay=!f() { git "$@" || exit $?; exec sleep 8 </dev/null >/dev/null 2>&1; }; f"#,
            "lumo-delay",
        ];
        command.extend_from_slice(args);
        let result = writer.output(&command, &[]);
        delayed = result.as_ref().is_err_and(|error| error == TIMEOUT);
        result
    });
    assert!(delayed, "the real Git launcher did not hit its deadline");
    result.unwrap();
    assert!(Instant::now() < git.deadline + Duration::from_millis(250));
    assert_eq!(
        repo.git(&["show", &format!("{REFERENCE}:snapshot.txt")]),
        b"original\n"
    );
    assert_eq!(
        repo.git(&["rev-parse", REFERENCE]),
        repo.git(&["rev-parse", "HEAD"])
    );
    assert_eq!(
        std::fs::read(repo.project.join(".git/index")).unwrap(),
        index
    );
}

#[test]
fn an_unrelated_ref_cannot_acknowledge_an_ambiguous_create() {
    let (repo, git, commit) = setup();
    let timeout = |_: &Git, _: &[&str]| Err(TIMEOUT.to_string());
    assert_eq!(
        create(&git, REFERENCE, &commit, timeout).unwrap_err(),
        TIMEOUT
    );
    assert!(repo.git(&["for-each-ref", REFERENCE]).is_empty());
    // An earlier attempt can legitimately point at the exact same commit.
    create(&git, REFERENCE, &commit, |g, args| g.output(args, &[])).unwrap();
    assert_eq!(
        create(&git, REFERENCE, &commit, timeout).unwrap_err(),
        TIMEOUT
    );
    assert!(create(&git, REFERENCE, &commit, |g, args| g.output(args, &[])).is_err());
    assert_eq!(
        repo.git(&["rev-parse", REFERENCE]),
        repo.git(&["rev-parse", "HEAD"])
    );
}

#[test]
fn a_moved_or_symbolic_ref_is_never_removed_or_adopted() {
    let (repo, git, commit) = setup();
    repo.git(&[
        "-c",
        "commit.gpgSign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "new head",
    ]);
    let head = repo.git(&["rev-parse", "HEAD"]);
    let moved = create(&git, REFERENCE, &commit, |writer, args| {
        writer.output(args, &[])?;
        repo.git(&["update-ref", REFERENCE, "HEAD"]);
        Err(TIMEOUT.into())
    });
    assert_eq!(moved.unwrap_err(), TIMEOUT);
    assert_eq!(repo.git(&["rev-parse", REFERENCE]), head);
    let other = "refs/lumo/checkpoints/fixture/symbolic";
    repo.git(&["symbolic-ref", other, "refs/heads/absent"]);
    assert!(reject_symbolic_ref(&git, other).is_err());
    assert_eq!(repo.git(&["symbolic-ref", other]), b"refs/heads/absent\n");
}

#[test]
fn definite_failures_are_not_reclassified_as_timeouts() {
    let (_repo, git, commit) = setup();
    let error = create(&git, REFERENCE, &commit, |writer, args| {
        writer.output(args, &[])?;
        Err("failed for another reason".into())
    });
    assert_eq!(error.unwrap_err(), "failed for another reason");
}

#[test]
fn a_tiny_remaining_budget_never_starts_the_write() {
    let (_repo, mut git, commit) = setup();
    git.deadline = Instant::now() + Duration::from_millis(1);
    assert_eq!(
        create(&git, REFERENCE, &commit, |_, _| panic!(
            "started update-ref"
        ))
        .unwrap_err(),
        TIMEOUT
    );
}
