import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopReleaseVersion } from "./desktop-release-version.mjs";
import {
  githubClient,
  hasVerifiedMain,
  tagCommit,
  requireVerifiedMain,
  requireVerifiedRelease,
  versionTag,
  requireReusableBuild,
} from "./lib/release-github.mjs";
import { assertReleaseChange, git as runGit, versionAt } from "./verify-release-policy.mjs";

export async function planRelease({
  eventName,
  event,
  repository,
  workflowSha,
  api,
  git = runGit,
  readVersion = desktopReleaseVersion,
  workflowRef,
}) {
  const automatic = eventName === "push";
  const scheduled = eventName === "schedule";
  if (scheduled && workflowRef !== "refs/heads/main")
    throw Error("Scheduled cache warming requires main");
  const mode = automatic ? "publish" : scheduled ? "check" : event.inputs?.mode || "draft";
  const source = scheduled ? "build" : event.inputs?.source || "build";
  const artifactRunId = scheduled ? "" : event.inputs?.artifact_run_id || "";
  if (
    !["check", "draft", "publish", "sync"].includes(mode) ||
    !["build", "archive"].includes(source)
  )
    throw Error("Invalid release mode or source");
  if (mode === "check" && source !== "build")
    throw Error("Check mode builds clients; use draft to validate imported release archives");
  if (
    artifactRunId &&
    (mode === "check" || source !== "build" || !/^[1-9]\d*$/.test(artifactRunId))
  )
    throw Error(
      "Artifact reuse requires a numeric run ID, source=build and draft, publish or sync mode",
    );
  const ref = automatic ? workflowRef : scheduled ? workflowSha : event.inputs?.ref || workflowSha;
  const namedTag = ref.replace(/^refs\/tags\//, "");
  const tagged = versionTag.test(namedTag);
  if (automatic && (!tagged || !ref.startsWith("refs/tags/") || event.deleted || !event.created))
    throw Error("A new stable vX.Y.Z tag is required for automatic publication");
  // Resolve dispatch input as an argument, never as shell code.
  const sha = git(
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${tagged ? `refs/tags/${namedTag}` : ref}^{commit}`,
  );
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    (automatic && sha !== git("rev-parse", `${workflowSha}^{commit}`))
  )
    throw Error("Invalid source commit or moved release tag");
  const version = versionAt(git, sha);
  const tag = `v${version}`;
  if (!versionTag.test(tag) || (tagged && namedTag !== tag))
    throw Error("Tag must match the desktop version at the source commit");

  const release =
    mode === "check" ? undefined : await api(`releases/tags/${tag}`, { missing: true });
  const published = release && !release.draft;
  const branch = `release/${tag}`;
  const main = "origin/main";
  const base = git("merge-base", main, sha);
  let releaseBranch = "";
  let toolingSha = workflowSha;
  if (scheduled) {
    if (sha !== workflowSha) throw Error("Invalid scheduled workflow commit");
  } else if (base === sha && tagged && published) {
    // Legacy tags were verified on main. For new tags, retain release branch
    // provenance so a merge job can resume after the PR already merged.
    if (automatic || !(await hasVerifiedMain(api, repository, sha))) {
      await requireVerifiedRelease(api, repository, sha, branch);
      releaseBranch = branch;
      if (automatic) toolingSha = sha;
    }
  } else if (automatic || base !== sha || (tagged && mode !== "check" && !published)) {
    if (!tagged || (await tagCommit(api, tag)) !== sha)
      throw Error("Create the matching version tag before running the release");
    const tip = await api(`git/ref/heads/${branch}`, { missing: true });
    if (tip?.object?.sha !== sha) throw Error(`${tag} must identify the current head of ${branch}`);
    assertReleaseChange(git, base, sha, tag);
    if (versionAt(git, base) !== versionAt(git, main))
      throw Error("main already contains another version; prepare a new release from main");
    await requireVerifiedRelease(api, repository, sha, branch);
    releaseBranch = branch;
    if (automatic) toolingSha = base;
  } else {
    await requireVerifiedMain(api, repository, sha);
  }
  if (toolingSha !== sha) await requireVerifiedMain(api, repository, toolingSha);

  const result = {
    sha,
    tooling_sha: toolingSha,
    release_branch: releaseBranch,
    version,
    tag,
    mode,
    source,
    artifact_run_id: artifactRunId,
    build: false,
    sync: false,
  };
  if (scheduled && (base !== sha || !(await hasVerifiedMain(api, repository, sha)))) return result;
  git("checkout", "--detach", sha);
  await readVersion();
  // Check builds never create or reuse public tags. They can verify a later
  // main commit before the next version is proposed, even while v<version>
  // still identifies the preceding public release.
  if (mode === "check") return { ...result, build: true };
  const existingSha = await tagCommit(api, tag);
  if (existingSha && existingSha !== sha)
    throw Error(`Tag ${tag} already belongs to a different source commit`);
  if (published) {
    if (!existingSha || release.prerelease)
      throw Error("Expected a stable published release with a source tag");
    result.sync = ["publish", "sync"].includes(mode);
  } else {
    if (!releaseBranch) throw Error("New publications require a verified release branch and tag");
    if (mode === "sync") throw Error("Sync requires an already published release");
    if (artifactRunId) await requireReusableBuild(api, repository, artifactRunId);
    result.build = true;
    result.sync = mode === "publish";
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await planRelease({
    eventName: process.env.GITHUB_EVENT_NAME,
    event: JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8")),
    repository: process.env.GITHUB_REPOSITORY,
    workflowSha: process.env.GITHUB_SHA,
    workflowRef: process.env.RELEASE_REF,
    api: githubClient(process.env.GITHUB_REPOSITORY),
  });
  for (const [key, value] of Object.entries(result)) {
    if (/[\r\n]/.test(String(value))) throw Error("Invalid workflow output");
    await appendFile(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
  console.log(JSON.stringify(result));
}
