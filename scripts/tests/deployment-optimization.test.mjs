import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { deploymentBash } from "./deployment-bash.mjs";
import { nativeVerificationPlan } from "../plan-native-verification.mjs";
import { desktopReleaseVersion } from "../desktop-release-version.mjs";
import { deploymentValidation } from "../lib/deployment-validation.mjs";
import { mapConcurrent, readWithRetry } from "../lib/release-io.mjs";
import { githubClient } from "../lib/release-github.mjs";

const repository = "example/lumo";
async function fixture(t) {
  const root = await mkdtemp(resolve(tmpdir(), "lumo-deployment-optimization-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:example/lumo.git");
  const put = async (file, text = "fixture\n") => {
    await mkdir(resolve(root, file, ".."), { recursive: true });
    await writeFile(resolve(root, file), text);
  };
  const commit = (message) => {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      message,
    );
    return git("rev-parse", "HEAD");
  };
  await put("README.md");
  const base = commit("baseline");
  const api = async () => ({
    workflow_runs: [
      {
        head_sha: base,
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        head_repository: { full_name: repository },
      },
    ],
  });
  return { root, git, put, commit, base, api };
}

test("publication preparation runs in an isolated checkout without installing workspace dependencies", async (t) => {
  const f = await fixture(t);
  for (const file of [
    "scripts/prepare-github-release.mjs",
    "scripts/deployment-environment.mjs",
    "scripts/lib/release-github.mjs",
    "scripts/lib/release-location.mjs",
    "scripts/lib/release-publication.mjs",
    "scripts/lib/release-platforms.mjs",
  ])
    await f.put("isolated/" + file, await readFile(resolve(import.meta.dirname, "../..", file)));
  const program = `
    import assert from 'node:assert/strict';
    import {writeFile} from 'node:fs/promises';
    const writes=[];
    globalThis.fetch=async (url, options={})=>{
      const path=new URL(url).pathname;
      if(options.method==='POST') {
        const body=JSON.parse(options.body); writes.push({path,body});
        if(path.endsWith('/releases')) { assert.equal(body.draft,true); assert.equal(body.target_commitish,process.env.LUMO_RELEASE_SHA); }
        return Response.json({id:1,...body});
      }
      if(path.endsWith('/actions/workflows/verify.yml/runs')) return Response.json({workflow_runs:[{head_sha:process.env.LUMO_RELEASE_SHA,head_branch:'main',event:'push',status:'completed',conclusion:'success',head_repository:{full_name:'example/lumo'}}]});
      if(path.endsWith('/releases')) return Response.json([]);
      if(path==='/repos/example/lumo') return Response.json({private:false});
      return Response.json({message:'Not Found'},{status:404});
    };
    await import('./scripts/prepare-github-release.mjs');
    await writeFile('writes.json',JSON.stringify(writes));
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", program], {
    cwd: resolve(f.root, "isolated"),
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: "",
      GH_TOKEN: "fixture-only",
      GITHUB_REPOSITORY: repository,
      LUMO_RELEASE_SHA: f.base,
      TAG: "v0.1.70",
      MODE: "publish",
      GITHUB_OUTPUT: resolve(f.root, "output"),
      GITHUB_STEP_SUMMARY: resolve(f.root, "summary"),
    },
  });
  const writes = JSON.parse(await readFile(resolve(f.root, "isolated/writes.json"), "utf8"));
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body.sha, f.base);
  assert.equal(await readFile(resolve(f.root, "output"), "utf8"), "published=false\n");
});

for (const path of [
  "docs/release.md",
  "apps/desktop/src/Conversation.tsx",
  "apps/server/src/routes.ts",
]) {
  test(`unchanged native inputs can reuse a successful main baseline: ${path}`, async (t) => {
    const f = await fixture(t);
    await f.put(path);
    const head = f.commit("non-native change");
    const result = await nativeVerificationPlan({
      eventName: "push",
      event: { before: f.base },
      workflowSha: head,
      git: f.git,
      api: f.api,
      repository,
    });
    assert.equal(result.run, false);
    assert.equal(result.changedFiles, 1);
  });
}

for (const path of [
  "apps/desktop/src-tauri/src/lib.rs",
  "pnpm-lock.yaml",
  ".github/workflows/verify.yml",
  "packages/protocol/index.ts",
  ".lumo/skills/find-skills/SKILL.md",
  "packages/design-tokens/editor-light.json",
  "plugins/figma/lumo.plugin.json",
  "unknown-input.cfg",
]) {
  test(`native and unknown inputs require verification: ${path}`, async (t) => {
    const f = await fixture(t);
    await f.put(path);
    const head = f.commit("changed input");
    const result = await nativeVerificationPlan({
      eventName: "push",
      event: { before: f.base },
      workflowSha: head,
      git: f.git,
      api: () => {
        throw Error("must not request reuse");
      },
      repository,
    });
    assert.equal(result.run, true);
  });
}

test("native verification remains required for missing comparisons, dispatches and unverified baselines", async (t) => {
  const f = await fixture(t);
  await f.put("docs/release.md");
  const head = f.commit("docs");
  const options = {
    eventName: "push",
    event: { before: f.base },
    workflowSha: head,
    git: f.git,
    api: async () => ({ workflow_runs: [] }),
    repository,
  };
  assert.equal((await nativeVerificationPlan(options)).run, true);
  assert.equal(
    (await nativeVerificationPlan({ ...options, eventName: "workflow_dispatch" })).run,
    true,
  );
  assert.equal(
    (
      await nativeVerificationPlan({
        ...options,
        git: () => {
          throw Error("missing base");
        },
      })
    ).run,
    true,
  );
  assert.equal(
    (await nativeVerificationPlan({ ...options, event: { before: "0".repeat(40) } })).run,
    true,
  );
});

test("a version-only release push reuses the verified main parent and rejects other inputs", async (t) => {
  const f = await fixture(t);
  const desktop = "apps/desktop";
  await f.put(`${desktop}/package.json`, '{\n  "version": "0.3.3"\n}\n');
  const tauriConfig = (version) =>
    `{\n  "version": "${version}",\n  "bundle": {\n    "targets": ["app", "dmg"]\n  }\n}\n`;
  await f.put(`${desktop}/src-tauri/tauri.conf.json`, tauriConfig("0.3.3"));
  await f.put(`${desktop}/src-tauri/Cargo.toml`, '[package]\nname = "lumo"\nversion = "0.3.3"\n');
  await f.put(`${desktop}/src-tauri/Cargo.lock`, '[[package]]\nname = "lumo"\nversion = "0.3.3"\n');
  await f.put(`${desktop}/version.txt`, "0.3.3\n");
  await f.put(".release-please-manifest.json", '{".":"0.3.3"}\n');
  await f.put("docs/releases/CHANGELOG.md", "# Changelog\n\n## 0.3.3\n\nPrevious update.\n");
  await desktopReleaseVersion(f.root, { write: true });
  const parent = f.commit("main before release");
  await f.put(`${desktop}/version.txt`, "0.3.4\n");
  await f.put("docs/releases/CHANGELOG.md", "# Changelog\n\n## 0.3.4\n\nNew update.\n");
  await desktopReleaseVersion(f.root, { write: true });
  await f.put(`${desktop}/src-tauri/tauri.conf.json`, tauriConfig("0.3.4"));
  const head = f.commit("prepare release");
  const options = {
    eventName: "push",
    event: { ref: "refs/heads/release/v0.3.4", before: "0".repeat(40) },
    workflowSha: head,
    git: f.git,
    api: async (path) => {
      assert.match(path, new RegExp(`head_sha=${parent}&branch=main&`));
      const { workflow_runs } = await f.api();
      return { workflow_runs: [{ ...workflow_runs[0], head_sha: parent }] };
    },
    repository,
  };
  assert.equal((await nativeVerificationPlan(options)).run, false);
  assert.equal((await nativeVerificationPlan({ ...options, api: f.api })).run, true);

  for (const [path, content] of [
    [
      `${desktop}/src-tauri/Cargo.toml`,
      '[package]\nname = "lumo"\nversion = "0.3.4"\n[profile.release]\nlto = true\n',
    ],
    [`${desktop}/src-tauri/tauri.conf.json`, '{\n  "version": "0.3.4",\n  "app": {}\n}\n'],
    [
      `${desktop}/src-tauri/Cargo.lock`,
      '[[package]]\nname = "lumo"\nversion = "0.3.4"\n\n[[package]]\nname = "new-dependency"\nversion = "1.0.0"\n',
    ],
    [`${desktop}/package.json`, '{\n  "version": "0.3.4",\n  "scripts": {}\n}\n'],
    [`${desktop}/src-tauri/src/lib.rs`, "fn example() {}\n"],
  ]) {
    f.git("switch", "--quiet", "--detach", head);
    await f.put(path, content);
    f.git("add", "--", path);
    f.git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--amend",
      "--no-edit",
    );
    const changed = f.git("rev-parse", "HEAD");
    assert.equal(
      (await nativeVerificationPlan({ ...options, workflowSha: changed })).run,
      true,
      path,
    );
  }
});

test("the actual Verified shell gate rejects failed classification, workspace and native checks", async () => {
  const workflow = await readFile(
    resolve(import.meta.dirname, "../../.github/workflows/verify.yml"),
    "utf8",
  );
  const block = workflow
    .replaceAll("\r\n", "\n")
    .match(
      / {6}- name: Require every verification job[\s\S]*? {8}run: \|\n((?: {10}[^\n]*\n?)*)/,
    )?.[1];
  assert.ok(block, "Verified gate must be present");
  const bash = deploymentBash();
  const script = block.replace(/^ {10}/gm, "");
  const base = {
    CHANGES: "success",
    WORKSPACE: "success",
    NATIVE_REQUIRED: "true",
    NATIVE: "success",
  };
  for (const [changes, expected] of [
    [{}, true],
    [{ NATIVE_REQUIRED: "false", NATIVE: "skipped" }, true],
    [{ CHANGES: "failure", NATIVE_REQUIRED: "false", NATIVE: "skipped" }, false],
    [{ WORKSPACE: "failure" }, false],
    [{ NATIVE: "failure" }, false],
    [{ NATIVE: "cancelled" }, false],
    [{ NATIVE: "skipped" }, false],
    [{ NATIVE_REQUIRED: "", NATIVE: "skipped" }, false],
    [{ NATIVE_REQUIRED: "false", NATIVE: "success" }, false],
  ]) {
    const result = spawnSync(bash, ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, ...base, ...changes },
    });
    assert.ifError(result.error);
    assert.equal(result.status === 0, expected, JSON.stringify(changes) + result.stderr);
  }
});

test("deployment reuses only the exact clean source and falls back to full local checks", async (t) => {
  const f = await fixture(t);
  const options = { root: f.root, git: f.git, api: f.api, repository };
  const result = await deploymentValidation(options);
  assert.equal(result.mode, "verified");
  assert.equal(result.sourceSha, f.base);
  assert.equal(
    (await deploymentValidation({ ...options, api: async () => ({ workflow_runs: [] }) })).mode,
    "full",
  );
  await assert.rejects(
    deploymentValidation({
      ...options,
      mode: "verified",
      api: async () => ({ workflow_runs: [] }),
    }),
    /No successful main/,
  );
  await f.put("untracked-source.ts");
  assert.equal((await deploymentValidation(options)).mode, "full");
  await assert.rejects(deploymentValidation({ ...options, mode: "verified" }), /clean worktree/);
});

test("deployment cannot reuse another repository or source changed during validation", async (t) => {
  const f = await fixture(t);
  const options = { root: f.root, git: f.git, api: f.api, repository, mode: "verified" };
  await assert.rejects(
    deploymentValidation({ ...options, repository: "other/lumo" }),
    /does not match/,
  );
  await assert.rejects(
    deploymentValidation({ ...options, expectedSha: "f".repeat(40) }),
    /source changed/,
  );
  await assert.rejects(
    deploymentValidation({
      ...options,
      api: async () => {
        await f.put("README.md", "changed during CI query");
        return f.api();
      },
    }),
    /source changed while/,
  );
  assert.equal((await deploymentValidation({ ...options, mode: "full" })).mode, "full");
});

test("optional CI reuse can fail quickly without spending the full release retry budget", async () => {
  let calls = 0;
  const api = githubClient(repository, {
    timeout: 5000,
    readAttempts: 1,
    fetch: async () => {
      calls++;
      return Response.json({ message: "Temporarily unavailable" }, { status: 503 });
    },
    sleep: () => {
      throw Error("optional lookup must not wait for another attempt");
    },
  });
  await assert.rejects(api("actions/workflows/verify.yml/runs"), /HTTP 503/);
  assert.equal(calls, 1);
});

test("parallel reads preserve ordering, cap active work and abort outstanding reads after failure", async () => {
  let active = 0,
    peak = 0;
  const values = await mapConcurrent([3, 2, 1, 0], 2, async (value) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((done) => setImmediate(done));
    active--;
    return value * 2;
  });
  assert.equal(peak, 2);
  assert.deepEqual(values, [6, 4, 2, 0]);
  const started = [];
  let abortObserved = false;
  await assert.rejects(
    mapConcurrent([0, 1, 2, 3], 2, async (value, _index, signal) => {
      started.push(value);
      if (value === 0) {
        await new Promise((done) => setImmediate(done));
        throw Error("checksum mismatch");
      }
      await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
      abortObserved = true;
    }),
    /checksum mismatch/,
  );
  assert.deepEqual(started, [0, 1]);
  assert.equal(abortObserved, true);
});

test("temporary read failures retry with a cap, permanent HTTP and content errors do not", async () => {
  const url = "https://downloads.example.test/package.zip";
  let calls = 0;
  const waits = [];
  const result = await readWithRetry(url, {
    fetch: async () =>
      ++calls < 3 ? new Response(null, { status: 503 }) : Response.json({ ok: true }),
    sleep: async (n) => waits.push(n),
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(waits, [1000, 2000]);
  for (const status of [403, 404]) {
    calls = 0;
    await assert.rejects(
      readWithRetry(url, {
        fetch: async () => {
          calls++;
          return new Response(null, { status });
        },
      }),
      new RegExp("HTTP " + status),
    );
    assert.equal(calls, 1);
  }
  calls = 0;
  await assert.rejects(
    readWithRetry(url, {
      fetch: async () => {
        calls++;
        return new Response("bad bytes");
      },
      consume: async () => {
        throw new TypeError("Invalid signing key or checksum");
      },
    }),
    /Invalid signing key/,
  );
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(
    readWithRetry(url, {
      fetch: async () => {
        calls++;
        throw new TypeError("fetch failed");
      },
      sleep: async () => {},
    }),
    /fetch failed/,
  );
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    readWithRetry(url, {
      timeout: 100,
      fetch: async () => {
        calls++;
        throw new TypeError("fetch failed within total budget");
      },
      sleep: () => {
        throw Error("must not exceed total read budget by sleeping");
      },
    }),
    /total budget/,
  );
  assert.equal(calls, 1);
});

test("stream transport interruption restarts a read while external cancellation prevents retries", async () => {
  let calls = 0;
  const bytes = await readWithRetry("https://downloads.example.test/package.zip", {
    fetch: async () =>
      ++calls === 1
        ? new Response(
            new ReadableStream({
              start(controller) {
                controller.error(
                  new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }),
                );
              },
            }),
          )
        : new Response("complete bytes"),
    consume: async (response) => response.text(),
    sleep: async () => {},
  });
  assert.equal(bytes, "complete bytes");
  assert.equal(calls, 2);
  const controller = new AbortController();
  controller.abort(Error("cancelled by sibling verification"));
  await assert.rejects(
    readWithRetry("https://downloads.example.test/package.zip", {
      signal: controller.signal,
      fetch: () => {
        throw Error("must not fetch");
      },
    }),
    /cancelled by sibling/,
  );
});
