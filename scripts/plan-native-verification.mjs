import { execFileSync } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { githubClient, requireVerifiedMain, versionTag } from "./lib/release-github.mjs";
import { assertReleaseChange } from "./verify-release-policy.mjs";

const commitSha = /^[a-f0-9]{40}$/;
const desktop = "apps/desktop";

async function releaseVersionBaseline({ event, workflowSha, git, api, repository }) {
  const tag = event.ref.slice("refs/heads/release/".length);
  if (!commitSha.test(workflowSha) || !versionTag.test(tag) || event.deleted) return;

  // A new release branch has an all-zero push base. Use its sole parent, and
  // require evidence that this exact commit passed Verify on main.
  const [commit, parent, ...otherParents] = git("rev-list", "--parents", "-n", "1", workflowSha)
    .trim()
    .split(" ");
  if (commit !== workflowSha || !commitSha.test(parent || "") || otherParents.length) return;
  assertReleaseChange(git, parent, workflowSha, tag);

  const diff = git("diff", "--raw", "--no-renames", "-z", parent, workflowSha, "--").split("\0");
  for (let index = 0; index + 1 < diff.length; index += 2) {
    if (!/^:(100644|000000) 100644 /.test(diff[index])) return;
  }

  const version = tag.slice(1);
  const show = (sha, path) => git("show", `${sha}:${desktop}/${path}`).trimEnd();
  for (const path of ["package.json", "src-tauri/tauri.conf.json"]) {
    const previous = show(parent, path);
    const current = show(workflowSha, path);
    const expected = previous.replace(
      /^([ \t]*"version"\s*:\s*)"[^"\r\n]+"/m,
      (_match, key) => `${key}"${version}"`,
    );
    if (expected === previous || current !== expected || JSON.parse(current).version !== version)
      return;
  }
  for (const [path, versionLine] of [
    ["src-tauri/Cargo.toml", /^(\[package\]\r?\nname = "lumo"\r?\nversion = )"[^"\r\n]+"/m],
    ["src-tauri/Cargo.lock", /^(\[\[package\]\]\r?\nname = "lumo"\r?\nversion = )"[^"\r\n]+"/m],
  ]) {
    const previous = show(parent, path);
    const expected = previous.replace(versionLine, (_match, key) => `${key}"${version}"`);
    if (expected === previous || show(workflowSha, path) !== expected) return;
  }
  await requireVerifiedMain(api, repository, parent);
  return parent;
}

export async function nativeVerificationPlan({
  eventName,
  event,
  workflowSha,
  git,
  api,
  repository,
}) {
  if (!["push", "pull_request"].includes(eventName))
    return { run: true, reason: "Manual and merge queue runs perform full native verification" };
  if (eventName === "push" && event.ref?.startsWith("refs/heads/release/v")) {
    try {
      const baseline = await releaseVersionBaseline({ event, workflowSha, git, api, repository });
      if (baseline)
        return {
          run: false,
          reason: `Only the release version changed since verified main ${baseline}`,
        };
    } catch {
      // Missing history, a policy violation, or API failure requires native checks.
    }
    return { run: true, reason: "Release source could not reuse a verified main baseline" };
  }
  const base = eventName === "push" ? event.before : event.pull_request?.base?.sha;
  if (![base, workflowSha].every((sha) => commitSha.test(sha || "") && !/^0+$/.test(sha)))
    return { run: true, reason: "No trustworthy comparison base" };
  let files;
  try {
    files = git("diff", "--name-only", "--no-renames", "-z", base, workflowSha, "--")
      .split("\0")
      .filter(Boolean);
  } catch {
    return { run: true, reason: "Comparison unavailable; require native verification" };
  }
  const native =
    /^(?:apps\/desktop\/src-tauri\/|\.cargo\/|rust-toolchain(?:\.toml)?$|packages\/(?:protocol|native-contract)\/|scripts\/|\.github\/workflows\/verify\.yml$|(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$)|\.(?:rs|swift|m|mm|h|c|cpp|toml)$/;
  const nonNative =
    /^(?:docs\/|apps\/desktop\/(?:src|tests|public)\/|apps\/(?:server|web|admin|mobile)\/|packages\/ui\/|[^/]+\.md$)/i;
  const required = files.some((file) => native.test(file) || !nonNative.test(file));
  if (required)
    return {
      run: true,
      reason: "Native or unclassified inputs changed",
      changedFiles: files.length,
    };
  try {
    await requireVerifiedMain(api, repository, base);
  } catch {
    return { run: true, reason: "Unchanged native inputs have no successful main Verify baseline" };
  }
  return {
    run: false,
    reason: `Native inputs match successful main Verify at ${base}`,
    changedFiles: files.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await nativeVerificationPlan({
    eventName: process.env.GITHUB_EVENT_NAME,
    event: JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8")),
    workflowSha: process.env.GITHUB_SHA,
    git: (...args) => execFileSync("git", args, { encoding: "utf8" }),
    api: githubClient(process.env.GITHUB_REPOSITORY),
    repository: process.env.GITHUB_REPOSITORY,
  });
  await appendFile(process.env.GITHUB_OUTPUT, `run=${result.run}\n`);
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    `Native verification: ${result.run ? "required" : "unchanged since verified baseline"}\n\n${result.reason}\n`,
  );
  console.log(JSON.stringify(result));
}
