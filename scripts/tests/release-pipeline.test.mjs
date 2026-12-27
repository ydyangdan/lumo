import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { desktopReleaseVersion, releaseNotes } from "../desktop-release-version.mjs";
import { assembleRelease, platforms, releaseBase } from "../github-release.mjs";
import { validateReleaseSource } from "../release-source.mjs";
import {
  githubClient,
  requireReusableBuild,
  requireVerifiedMain,
  tagCommit,
  verifiedMainRun,
} from "../lib/release-github.mjs";
import { prepareRelease, publishRelease, validateProvenance } from "../lib/release-publication.mjs";
import { publishedRelease, verifyDistribution } from "../lib/release-distribution.mjs";
import { planRelease } from "../plan-client-release.mjs";
import { mergeClientRelease } from "../merge-client-release.mjs";
import { verifyReleasePull } from "../verify-release-policy.mjs";

const repository = "example/lumo",
  version = "0.1.70",
  mobileVersion = "0.1.25",
  sha = "a".repeat(40);
const tag = "v" + version;
const publicOrigin = "https://lumo.example.com";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "lumo-release-pipeline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function put(root, path, contents) {
  await mkdir(resolve(root, path, ".."), { recursive: true });
  await writeFile(resolve(root, path), contents);
}

async function versionFixture(t) {
  const root = await directory(t);
  await put(root, "apps/desktop/version.txt", version + "\n");
  await put(root, "apps/desktop/package.json", json({ name: "@lumo/desktop", version: "0.1.69" }));
  await put(root, "apps/desktop/src-tauri/tauri.conf.json", json({ version: "0.1.69" }));
  await put(
    root,
    "apps/desktop/src-tauri/Cargo.toml",
    '[package]\nname = "lumo"\nversion = "0.1.69"\n[dependencies]\nserde = "1.0.0"\n',
  );
  await put(
    root,
    "apps/desktop/src-tauri/Cargo.lock",
    'version = 4\n[[package]]\nname = "lumo"\nversion = "0.1.69"\n[[package]]\nname = "serde"\nversion = "1.0.0"\n',
  );
  await put(root, ".release-please-manifest.json", json({ ".": "0.1.69" }));
  await put(root, "apps/mobile/package.json", json({ version: mobileVersion }));
  await put(root, "package.json", json({ version: "0.1.0", private: true }));
  await put(
    root,
    "docs/releases/CHANGELOG.md",
    `# Changelog\n\n## [${version}](https://example.test) (2026-12-15)\n\n### Bug Fixes\n\n* Correct task recovery.\n\n## 0.1.69\n\nOld notes.\n`,
  );
  return root;
}

test("synchronizes every desktop version and update notes without changing dependencies, mobile or root", async (t) => {
  const root = await versionFixture(t);
  await assert.rejects(desktopReleaseVersion(root), /version mismatch/);
  const result = await desktopReleaseVersion(root, { write: true });
  assert.equal(result.version, version);
  assert.equal(result.notes, "### Bug Fixes\n\n* Correct task recovery.");
  assert.deepEqual(await desktopReleaseVersion(root), result);
  const cargo = await readFile(resolve(root, "apps/desktop/src-tauri/Cargo.toml"), "utf8");
  const lock = await readFile(resolve(root, "apps/desktop/src-tauri/Cargo.lock"), "utf8");
  assert.match(cargo, /serde = "1.0.0"/);
  assert.match(lock, /name = "serde"\nversion = "1.0.0"/);
  assert.equal(
    JSON.parse(await readFile(resolve(root, "apps/mobile/package.json"))).version,
    mobileVersion,
  );
  assert.equal(JSON.parse(await readFile(resolve(root, "package.json"))).version, "0.1.0");
});

test("missing release notes fail before writing any version file", async (t) => {
  const root = await versionFixture(t);
  await put(root, "docs/releases/CHANGELOG.md", "# Changelog\n\n## 0.1.69\n\nPrevious release\n");
  await assert.rejects(desktopReleaseVersion(root, { write: true }), /Missing changelog entry/);
  assert.equal(
    JSON.parse(await readFile(resolve(root, "apps/desktop/package.json"))).version,
    "0.1.69",
  );
  assert.throws(() => releaseNotes(`## ${version}\n\n## 0.1.69\nOld`, version), /Empty changelog/);
});

test("release validation detects a stale Cargo lockfile even when JSON versions agree", async (t) => {
  const root = await versionFixture(t);
  await desktopReleaseVersion(root, { write: true });
  const path = resolve(root, "apps/desktop/src-tauri/Cargo.lock");
  await writeFile(path, (await readFile(path, "utf8")).replace(version, "0.1.69"));
  await assert.rejects(desktopReleaseVersion(root), /Cargo.lock/);
});

test("desktop version synchronization supports Windows CRLF Cargo files", async (t) => {
  const root = await versionFixture(t);
  for (const relative of [
    "apps/desktop/src-tauri/Cargo.toml",
    "apps/desktop/src-tauri/Cargo.lock",
    "docs/releases/CHANGELOG.md",
  ]) {
    const path = resolve(root, relative);
    await writeFile(path, (await readFile(path, "utf8")).replaceAll("\n", "\r\n"));
  }
  await desktopReleaseVersion(root, { write: true });
  assert.equal((await desktopReleaseVersion(root)).version, version);
  assert.match(
    await readFile(resolve(root, "apps/desktop/src-tauri/Cargo.lock"), "utf8"),
    /\r\nname = "lumo"\r\nversion = "0.1.70"/,
  );
});

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const key = Buffer.from(
    `untrusted comment: test key\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`,
  ).toString("base64");
  return {
    key,
    signature(bytes) {
      const signature = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
      const record = Buffer.concat([Buffer.from("ED"), keyId, signature]);
      const comment = `timestamp:123 version:${version}`;
      const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
      return Buffer.from(
        `untrusted comment: test\n${record.toString("base64")}\ntrusted comment: ${comment}\n${global.toString("base64")}\n`,
      ).toString("base64");
    },
  };
}
async function artifacts(t) {
  const root = await directory(t),
    input = join(root, "input"),
    output = join(root, "output");
  const signing = signer();
  for (const [platform, target] of Object.entries(platforms)) {
    const dir = join(input, platform);
    const installer = Buffer.from("installer " + platform);
    const filename = `Lumo-${platform}${platform.startsWith("mac-") ? ".zip" : platform === "android" ? ".apk" : ".exe"}`;
    const entry = {
      platform,
      version: platform === "android" ? mobileVersion : version,
      url: "/downloads/" + filename,
      bytes: installer.length,
      sha256: hash(installer),
      preview: true,
    };
    await put(dir, filename, installer);
    await put(dir, "latest.json", json({ artifacts: [entry] }));
    await put(
      dir,
      "release-source.json",
      json({
        schemaVersion: 1,
        sourceSha: sha,
        desktopVersion: version,
        mobileVersion,
        platform,
        kind: "release",
        publicOrigin,
      }),
    );
    if (target) {
      const bytes = Buffer.from("signed update " + target);
      const file = `Update-${platform}${platform.startsWith("mac-") ? ".app.tar.gz" : ".exe"}`;
      await put(dir, file, bytes);
      await put(
        dir,
        "updates.json",
        json({
          version,
          notes: "Verified fixes",
          artifacts: [
            {
              target,
              url: "/downloads/" + file,
              bytes: bytes.length,
              sha256: hash(bytes),
              signature: signing.signature(bytes),
            },
          ],
        }),
      );
    }
  }
  const assemble = () =>
    assembleRelease(input, output, repository, tag, signing.key, {
      sourceSha: sha,
      mobileVersion,
      publicOrigin,
    });
  return { root, input, output, signing, assemble };
}

test("assembles and verifies all platforms, signatures, source commits and an asset inventory", async (t) => {
  const fixture = await artifacts(t);
  await fixture.assemble();
  const provenance = JSON.parse(await readFile(join(fixture.output, "release-provenance.json")));
  validateProvenance(provenance, { repository, tag, sourceSha: sha });
  assert.equal(provenance.assets.length + 1, (await readdir(fixture.output)).length);
  const updates = JSON.parse(await readFile(join(fixture.output, "updates.json")));
  assert.equal(updates.artifacts.length, 3);
  assert.ok(updates.artifacts.every((a) => a.url.startsWith(releaseBase(repository, tag))));
});

for (const [field, value] of [
  ["sourceSha", "b".repeat(40)],
  ["mobileVersion", "9.9.9"],
  ["kind", "check"],
  ["publicOrigin", "https://private.example.com"],
])
  test(`rejects mixed source artifacts: ${field}`, async (t) => {
    const fixture = await artifacts(t);
    const path = join(fixture.input, "android/release-source.json");
    const source = JSON.parse(await readFile(path));
    source[field] = value;
    await writeFile(path, json(source));
    await assert.rejects(fixture.assemble(), /Release source mismatch/);
  });

test("rejects corrupt archives, missing platforms and wrong signing keys", async (t) => {
  const corrupt = await artifacts(t);
  await writeFile(join(corrupt.input, "mac-arm64/Lumo-mac-arm64.zip"), "corrupt");
  await assert.rejects(corrupt.assemble(), /size|SHA-256/);
  const missing = await artifacts(t);
  await rm(join(missing.input, "windows-x64"), { recursive: true });
  await assert.rejects(missing.assemble(), /ENOENT/);
  const wrongKey = await artifacts(t);
  await assert.rejects(
    assembleRelease(wrongKey.input, wrongKey.output, repository, tag, signer().key, {
      sourceSha: sha,
      mobileVersion,
      publicOrigin,
    }),
    /key mismatch/,
  );
});

function fakeGitHub() {
  const state = {
    sourceSha: undefined,
    release: undefined,
    extraReleases: [],
    assets: [],
    calls: [],
    nextId: 10,
    failUpload: false,
    latest: undefined,
  };
  const asset = (name, bytes) => ({
    id: state.nextId++,
    name,
    state: "uploaded",
    size: bytes.length,
    digest: "sha256:" + hash(bytes),
    browser_download_url: releaseBase(repository, tag) + name,
    bytes,
  });
  const api = async (path, options = {}) => {
    const method = options.method || "GET";
    state.calls.push({ path, method });
    if (path === "") return { private: false };
    if (path.startsWith("git/ref/tags/"))
      return state.sourceSha ? { object: { type: "commit", sha: state.sourceSha } } : undefined;
    if (path === "git/refs" && method === "POST") {
      state.sourceSha = options.body.sha;
      return {};
    }
    if (path === "releases/latest") return state.latest;
    if (path === "releases/tags/" + tag)
      return state.release && !state.release.draft
        ? { ...state.release, assets: state.assets }
        : undefined;
    if (path.startsWith("releases?per_page=")) {
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      return [...state.extraReleases, ...(state.release ? [state.release] : [])].slice(
        (page - 1) * 100,
        page * 100,
      );
    }
    if (path === "releases" && method === "POST") {
      state.release = { id: 1, ...options.body, prerelease: false };
      return state.release;
    }
    if (path === "releases/1" && method === "PATCH") {
      Object.assign(state.release, options.body);
      // Reproduce the untagged association seen when PATCH omits tag_name.
      if (!options.body.tag_name) state.release.tag_name = "untagged-fixture";
      if (!state.release.draft) state.release.published_at = "2026-12-15T03:00:00Z";
      return state.release;
    }
    if (path.startsWith("releases/1/assets?per_page=")) return state.assets;
    if (path.startsWith("releases/1/assets?name=") && method === "POST") {
      if (state.failUpload) {
        state.failUpload = false;
        throw Error("temporary upload failure");
      }
      const uploaded = asset(decodeURIComponent(path.split("name=")[1]), options.body);
      state.assets.push(uploaded);
      return uploaded;
    }
    if (path.startsWith("releases/assets/")) {
      const id = Number(path.split("/").pop());
      if (method === "DELETE") {
        state.assets = state.assets.filter((a) => a.id !== id);
        return;
      }
      return state.assets.find((a) => a.id === id).bytes;
    }
    throw Error("Unexpected fake API call: " + method + " " + path);
  };
  return { api, state, asset };
}
async function publication(t) {
  const fixture = await artifacts(t);
  await fixture.assemble();
  const github = fakeGitHub();
  const publish = (mode = "publish") =>
    publishRelease({
      api: github.api,
      directory: fixture.output,
      repository,
      sourceSha: sha,
      mode,
      notes: "Verified fixes",
    });
  return { ...fixture, ...github, publish };
}

test("publication preflight creates only a same-source tag and private recoverable draft", async (t) => {
  const fixture = await publication(t);
  const options = {
    api: fixture.api,
    repository,
    sourceSha: sha,
    tag,
    mode: "publish",
    notes: "Preparing verified builds",
  };
  assert.equal((await prepareRelease(options)).status, "draft-ready");
  assert.equal(fixture.state.sourceSha, sha);
  assert.equal(fixture.state.release.draft, true);
  assert.equal(fixture.state.assets.length, 0);
  const writes = fixture.state.calls.filter((c) => c.method !== "GET").length;
  await prepareRelease(options);
  assert.equal(fixture.state.calls.filter((c) => c.method !== "GET").length, writes);
  assert.equal((await fixture.publish()).status, "published");
  const publishedWrites = fixture.state.calls.filter((c) => c.method !== "GET").length;
  assert.equal((await prepareRelease(options)).status, "already-published");
  assert.equal(fixture.state.calls.filter((c) => c.method !== "GET").length, publishedWrites);
});

test("tag or draft permission denials stop preparation and partial preparation resumes without moving tags", async (t) => {
  for (const deniedPath of ["git/refs", "releases"]) {
    const fixture = await publication(t);
    const options = { repository, sourceSha: sha, tag, mode: "publish", notes: "Preparing" };
    const denied = async (path, request = {}) => {
      if (request.method === "POST" && path === deniedPath) throw Error("HTTP 403: denied");
      return fixture.api(path, request);
    };
    await assert.rejects(prepareRelease({ ...options, api: denied }), /403/);
    assert.equal(fixture.state.release, undefined);
    assert.equal(fixture.state.assets.length, 0);
    await prepareRelease({ ...options, api: fixture.api });
    assert.equal(
      fixture.state.calls.filter((c) => c.path === "git/refs" && c.method === "POST").length,
      1,
    );
    assert.equal(fixture.state.release.draft, true);
  }
});

test("publishes only after every upload is verified and retries public publication without any mutation", async (t) => {
  const fixture = await publication(t);
  const result = await fixture.publish();
  assert.equal(result.status, "published");
  assert.equal(fixture.state.sourceSha, sha);
  assert.equal(fixture.state.release.draft, false);
  const writes = fixture.state.calls.filter((c) => c.method !== "GET").length;
  assert.equal((await fixture.publish()).status, "already-published");
  assert.equal(fixture.state.calls.filter((c) => c.method !== "GET").length, writes);
  const loaded = await publishedRelease({
    api: fixture.api,
    repository,
    tag,
    expectedSourceSha: sha,
  });
  assert.equal(loaded.provenance.sourceSha, sha);
  await assert.rejects(
    publishedRelease({
      api: fixture.api,
      repository,
      tag,
      expectedSourceSha: sha,
      expectedOrigin: "https://other.example.com",
    }),
    /different public origin/,
  );
});

test("an interrupted upload leaves a draft that can be completed at the same source and version", async (t) => {
  const fixture = await publication(t);
  fixture.state.failUpload = true;
  await assert.rejects(fixture.publish(), /temporary upload/);
  assert.equal(fixture.state.release.draft, true);
  assert.equal(fixture.state.sourceSha, sha);
  assert.equal((await fixture.publish()).status, "published");
  assert.equal(
    fixture.state.calls.filter((call) => call.path === "releases" && call.method === "POST").length,
    1,
  );
});

test("publication rejects a successful API response that loses the verified release tag", async (t) => {
  const fixture = await publication(t);
  const api = async (path, options = {}) => {
    const result = await fixture.api(path, options);
    return options.method === "PATCH" && options.body?.draft === false
      ? { ...result, tag_name: "untagged-fixture" }
      : result;
  };
  await assert.rejects(
    publishRelease({
      api,
      directory: fixture.output,
      repository,
      sourceSha: sha,
      mode: "publish",
      notes: "Verified fixes",
    }),
    /verified tag/,
  );
});

test("publication finds paginated drafts and consistently resumes the oldest matching draft", async (t) => {
  const fixture = await publication(t);
  await fixture.publish("draft");
  fixture.state.extraReleases = Array.from({ length: 100 }, (_, index) => ({
    id: 100 + index,
    tag_name: index === 0 ? tag : `v0.0.${index}`,
    draft: true,
  }));
  assert.equal((await fixture.publish()).status, "published");
  assert.equal(fixture.state.release.id, 1);
  assert.equal(fixture.state.extraReleases[0].draft, true);
  assert.ok(fixture.state.calls.some((call) => call.path === "releases?per_page=100&page=2"));
  assert.equal(
    fixture.state.calls.filter((call) => call.path === "releases" && call.method === "POST").length,
    1,
  );
});

test("draft mode retains privacy until a later verified publication", async (t) => {
  const fixture = await publication(t);
  assert.equal((await fixture.publish("draft")).status, "draft");
  assert.equal(fixture.state.release.draft, true);
  fixture.state.assets.push(fixture.asset("obsolete.tmp", Buffer.from("unused")));
  await fixture.publish();
  assert.equal(
    fixture.state.assets.some((a) => a.name === "obsolete.tmp"),
    false,
  );
});

test("a published asset mismatch never causes a delete, replacement or release edit", async (t) => {
  const fixture = await publication(t);
  await fixture.publish();
  fixture.state.assets[0].digest = "sha256:" + "0".repeat(64);
  const count = fixture.state.calls.filter((c) => c.method !== "GET").length;
  await assert.rejects(fixture.publish(), /immutable/);
  assert.equal(fixture.state.calls.filter((c) => c.method !== "GET").length, count);
  await assert.rejects(
    publishedRelease({ api: fixture.api, repository, tag, expectedSourceSha: sha }),
    /inventory|checksum/,
  );
});

test("rejects a different source tag and an attempt to publish an older stable version", async (t) => {
  const fixture = await publication(t);
  fixture.state.sourceSha = "b".repeat(40);
  await assert.rejects(fixture.publish(), /different source/);
  assert.equal(
    fixture.state.calls.some((c) => c.method !== "GET"),
    false,
  );
  fixture.state.sourceSha = undefined;
  fixture.state.latest = { tag_name: "v0.2.0" };
  await assert.rejects(fixture.publish(), /advance the latest/);
  assert.equal(
    fixture.state.calls.some((c) => c.method !== "GET"),
    false,
  );
});

test("distribution checks actual download bytes, signatures, website metadata and update endpoints", async (t) => {
  const fixture = await publication(t);
  await fixture.publish();
  const release = await publishedRelease({
    api: fixture.api,
    repository,
    tag,
    expectedSourceSha: sha,
  });
  const checks = [];
  let corrupt = false,
    feedMismatch = false;
  const request = async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/downloads/latest.json") return Response.json(release.latest);
    if (url.pathname.startsWith("/v1/client-updates/")) {
      if (url.pathname.endsWith("/" + version)) return new Response(null, { status: 204 });
      const target = url.pathname.split("/").slice(3, 5).join("-");
      const item = release.updates.artifacts.find((a) => a.target === target);
      return Response.json({
        version: feedMismatch ? "0.1.69" : version,
        url: item.url,
        signature: item.signature,
      });
    }
    const file = fixture.state.assets.find((a) => a.browser_download_url === url.href);
    assert.ok(file, url.href);
    return new Response(corrupt ? Buffer.alloc(file.bytes.length) : file.bytes);
  };
  const verify = () =>
    verifyDistribution({
      ...release,
      origin: "https://lumo.example.com",
      publicKey: fixture.signing.key,
      fetch: request,
      onCheck: (check) => checks.push(check),
    });
  await verify();
  assert.equal(checks.filter((check) => check.startsWith("Verified update feed")).length, 3);
  corrupt = true;
  await assert.rejects(verify(), /SHA-256 mismatch/);
  corrupt = false;
  feedMismatch = true;
  await assert.rejects(verify(), /Update feed differs/);
});

test("verification gate accepts only exact successful main push or dispatch runs from this repository", async () => {
  const run = {
    head_sha: sha,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    head_repository: { full_name: repository },
    path: ".github/workflows/verify.yml",
  };
  assert.equal(verifiedMainRun(run, repository, sha), true);
  assert.equal(verifiedMainRun({ ...run, event: "workflow_dispatch" }, repository, sha), true);
  for (const changes of [
    { head_sha: "b".repeat(40) },
    { event: "pull_request" },
    { conclusion: "failure" },
    { head_repository: { full_name: "other/lumo" } },
  ])
    assert.equal(verifiedMainRun({ ...run, ...changes }, repository, sha), false);
  await requireVerifiedMain(async () => run, repository, sha, 1);
  await assert.rejects(
    requireVerifiedMain(async () => ({ ...run, path: "other.yml" }), repository, sha, 1),
    /successful Verify/,
  );
  await assert.rejects(
    requireVerifiedMain(async () => ({ workflow_runs: [] }), repository, sha),
    /No successful/,
  );
});

test("GitHub requests use the canonical repository endpoint and preserve API and upload paths", async () => {
  const urls = [];
  const api = githubClient(repository, {
    fetch: async (url) => {
      urls.push(url);
      return Response.json({ private: false });
    },
  });
  assert.deepEqual(await api(""), { private: false });
  await api("releases/latest");
  await api("releases/1/assets?name=sample.zip", {
    upload: true,
    method: "POST",
    body: Buffer.from("artifact"),
  });
  assert.deepEqual(urls, [
    "https://api.github.com/repos/example/lumo",
    "https://api.github.com/repos/example/lumo/releases/latest",
    "https://uploads.github.com/repos/example/lumo/releases/1/assets?name=sample.zip",
  ]);
});

test("GitHub errors retain actionable response details without exposing credentials or query strings", async () => {
  const token = "fixture-only-credential";
  const api = githubClient(repository, {
    token,
    fetch: async () =>
      Response.json(
        { message: `Resource not accessible by integration\n${token} Bearer another-secret` },
        {
          status: 403,
          headers: {
            "x-github-request-id": "fixture-request",
            "x-accepted-github-permissions": "contents=write",
          },
        },
      ),
  });
  await assert.rejects(api("releases?private=value", { method: "POST", body: {} }), (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.requestId, "fixture-request");
    assert.match(error.message, /Resource not accessible by integration/);
    assert.match(error.message, /contents=write/);
    assert.doesNotMatch(error.message, /fixture-only-credential|another-secret|private=value|\n/);
    return true;
  });
});

test("tag resolution handles annotated tags and treats API failures as failures", async () => {
  const result = await tagCommit(
    async (path) =>
      path.startsWith("git/ref/")
        ? { object: { type: "tag", sha: "b".repeat(40) } }
        : { object: { type: "commit", sha } },
    tag,
  );
  assert.equal(result, sha);
  const api = githubClient(repository, {
    fetch: async () => new Response("denied", { status: 403 }),
  });
  await assert.rejects(api("releases/tags/" + tag, { missing: true }), /HTTP 403/);
});

test("artifact recovery accepts publication failures only after all trusted platform builds succeeded", async () => {
  const run = {
    head_repository: { full_name: repository },
    head_branch: "main",
    head_sha: sha,
    path: ".github/workflows/client-release.yml",
    event: "workflow_run",
    status: "completed",
    conclusion: "failure",
  };
  const jobs = Object.keys(platforms).map((platform) => ({
    name: `build (${platform}, runner)`,
    conclusion: "success",
  }));
  const artifacts = Object.keys(platforms).map((platform) => ({
    name: `client-${platform}`,
    expired: false,
  }));
  let changes = {};
  let verified = true;
  const api = async (path) => {
    if (path === "actions/runs/41") return { ...run, ...changes };
    if (path.startsWith("actions/runs/41/jobs?")) return { jobs };
    if (path.startsWith("actions/runs/41/artifacts?")) return { artifacts };
    if (path.startsWith("actions/workflows/verify.yml/runs?"))
      return {
        workflow_runs: verified ? [{ ...run, event: "push", conclusion: "success" }] : [],
      };
    throw Error("Unexpected recovery API call: " + path);
  };
  await requireReusableBuild(api, repository, "41");
  for (const job of jobs) job.name = `clients / ${job.name}`;
  await requireReusableBuild(api, repository, "41");
  artifacts[0].expired = true;
  await assert.rejects(requireReusableBuild(api, repository, "41"), /unexpired client-mac-arm64/);
  artifacts[0].expired = false;
  const missingArtifact = artifacts.pop();
  await assert.rejects(requireReusableBuild(api, repository, "41"), /unexpired client-android/);
  artifacts.push(missingArtifact);
  for (changes of [
    { head_repository: { full_name: "fork/lumo" } },
    { head_branch: "untrusted" },
    { path: ".github/workflows/other.yml" },
    { event: "pull_request" },
    { status: "in_progress" },
  ])
    await assert.rejects(requireReusableBuild(api, repository, "41"), /completed Client release/);
  changes = {};
  verified = false;
  await assert.rejects(requireReusableBuild(api, repository, "41"), /No successful main Verify/);
  verified = true;
  jobs[0].conclusion = "failure";
  await assert.rejects(requireReusableBuild(api, repository, "41"), /successful mac-arm64 build/);
  await assert.rejects(
    requireReusableBuild(api, repository, "41/../../"),
    /Invalid artifact run ID/,
  );
});

test("source validation requires all version and build-kind fields", () => {
  const source = {
    schemaVersion: 1,
    sourceSha: sha,
    desktopVersion: version,
    mobileVersion,
    platform: "android",
    kind: "release",
    publicOrigin,
  };
  assert.equal(validateReleaseSource(source, source), source);
  assert.throws(() => validateReleaseSource({ ...source, kind: "check" }, source), /kind/);
});

test("a delayed website sync cannot roll back a newer download or signed-update manifest", async (t) => {
  const root = await directory(t),
    target = join(root, "published"),
    incoming = join(root, "incoming");
  await mkdir(target);
  await mkdir(incoming);
  const current = {
    platform: "mac-arm64",
    version: "0.2.0",
    sha256: "b".repeat(64),
    bytes: 3,
    url: "/downloads/new.zip",
    downloadUrl: releaseBase(repository, "v0.2.0") + "new.zip",
  };
  await put(target, "latest.json", json({ artifacts: [current] }));
  await put(target, "updates.json", json({ version: "0.2.0", artifacts: [] }));
  await put(
    incoming,
    "latest.json",
    json({
      artifacts: [{ ...current, version, downloadUrl: releaseBase(repository, tag) + "new.zip" }],
    }),
  );
  await put(incoming, "updates.json", json({ version, artifacts: [] }));
  const publisher = resolve(import.meta.dirname, "../publish-downloads-remote.mjs");
  const result = spawnSync(process.execPath, [publisher, incoming, target], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot replace a newer/);
  assert.equal(
    JSON.parse(await readFile(join(target, "latest.json"))).artifacts[0].version,
    "0.2.0",
  );
  assert.equal(JSON.parse(await readFile(join(target, "updates.json"))).version, "0.2.0");
  assert.equal((await readdir(target)).includes("github-redirects.json"), false);
});

async function planFixture(t, { mode = "check", existingSha } = {}) {
  const root = await versionFixture(t);
  await desktopReleaseVersion(root, { write: true });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Release test");
  git("config", "user.email", "release@example.test");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-m", "fix: initial release");
  await put(root, "ci.txt", "workflow change\n");
  git("add", ".");
  git("commit", "-m", "ci: improve workflows");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", head);
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    if (path.startsWith("actions/workflows/"))
      return {
        workflow_runs: [
          {
            head_sha: head,
            head_branch: "main",
            event: "push",
            status: "completed",
            conclusion: "success",
            head_repository: { full_name: repository },
          },
        ],
      };
    if (path.startsWith("git/ref/"))
      return { object: { type: "commit", sha: existingSha || head } };
    if (path.startsWith("releases/tags/"))
      return { tag_name: tag, draft: false, prerelease: false };
    throw Error("Unexpected plan API call: " + path);
  };
  const options = {
    eventName: "workflow_dispatch",
    event: { inputs: { mode } },
    repository,
    workflowSha: head,
    git,
    api,
    readVersion: () => desktopReleaseVersion(root),
  };
  return { options, calls, root };
}

test("check mode can build a later main commit without touching an existing public tag", async (t) => {
  const { options, calls } = await planFixture(t, { existingSha: "b".repeat(40) });
  const result = await planRelease(options);
  assert.equal(result.build, true);
  assert.equal(result.sync, false);
  assert.equal(
    calls.some((path) => path.startsWith("git/") || path.startsWith("releases/")),
    false,
  );
});

test("scheduled cache warming only builds a verified main commit in check mode", async (t) => {
  const { options, calls } = await planFixture(t);
  const scheduled = {
    ...options,
    eventName: "schedule",
    event: { inputs: { mode: "publish", ref: "v0.1.70" } },
    workflowRef: "refs/heads/main",
  };
  const result = await planRelease(scheduled);
  assert.equal(result.sha, options.workflowSha);
  assert.equal(result.mode, "check");
  assert.equal(result.build, true);
  assert.equal(result.sync, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^actions\/workflows\/verify\.yml\/runs\?/);
  const unverified = await planRelease({ ...scheduled, api: async () => ({ workflow_runs: [] }) });
  assert.equal(unverified.build, false);
  assert.equal(unverified.sync, false);
  await assert.rejects(
    planRelease({ ...scheduled, workflowRef: "refs/tags/v0.1.70" }),
    /requires main/,
  );
});

test("publish still rejects reusing a public version at a different source commit", async (t) => {
  const { options } = await planFixture(t, { mode: "publish", existingSha: "b".repeat(40) });
  await assert.rejects(planRelease(options), /different source commit/);
});

test("a published release enters synchronization directly without rebuilding", async (t) => {
  const { options } = await planFixture(t, { mode: "sync" });
  const result = await planRelease(options);
  assert.equal(result.build, false);
  assert.equal(result.sync, true);
});

async function taggedPlanFixture(t) {
  const { options, root } = await planFixture(t);
  const { git } = options;
  const base = options.workflowSha;
  const tag = "v0.1.71";
  const branch = `release/${tag}`;
  git("switch", "-c", branch);
  await put(root, "apps/desktop/version.txt", "0.1.71\n");
  await put(root, "docs/releases/CHANGELOG.md", "# Changelog\n\n## 0.1.71\n\nRelease notes.\n");
  await desktopReleaseVersion(root, { write: true });
  git("add", ".");
  git("commit", "-m", `chore(release): prepare ${tag}`);
  const source = git("rev-parse", "HEAD");
  git("tag", "-a", tag, "-m", tag);
  const verify = (head_sha, head_branch) => ({
    head_sha,
    head_branch,
    event: "push",
    status: "completed",
    conclusion: "success",
    head_repository: { full_name: repository },
  });
  options.api = async (path) => {
    if (path === `releases/tags/${tag}`) return undefined;
    if (path === `git/ref/heads/${branch}`) return { object: { type: "commit", sha: source } };
    if (path === `git/ref/tags/${tag}`) return { object: { type: "commit", sha: source } };
    if (path.startsWith("actions/workflows/verify.yml/runs?")) {
      const params = new URLSearchParams(path.split("?")[1]);
      return {
        workflow_runs: [verify(base, "main"), verify(source, branch)].filter(
          (run) =>
            run.head_sha === params.get("head_sha") && run.head_branch === params.get("branch"),
        ),
      };
    }
    throw Error("Unexpected API call: " + path);
  };
  return { options, base, source, branch, tag, verify };
}

test("a new annotated version tag builds only the verified matching release branch", async (t) => {
  const { options, base, source, branch, tag } = await taggedPlanFixture(t);
  const automatic = {
    ...options,
    eventName: "push",
    event: { created: true },
    workflowRef: `refs/tags/${tag}`,
    workflowSha: options.git("rev-parse", tag),
  };
  const result = await planRelease(automatic);
  assert.equal(result.sha, source);
  assert.equal(result.tooling_sha, base);
  assert.equal(result.release_branch, branch);
  assert.equal(result.build, true);
  assert.equal(result.sync, true);
  const api = options.api;
  await assert.rejects(
    planRelease({
      ...automatic,
      api: async (path) =>
        path === `git/ref/heads/${branch}` ? { object: { sha: base } } : api(path),
    }),
    /current head/,
  );
  await assert.rejects(
    planRelease({
      ...automatic,
      api: async (path) => (path.includes("branch=release%2F") ? { workflow_runs: [] } : api(path)),
    }),
    /successful Verify push run/,
  );
  await assert.rejects(
    planRelease({
      ...automatic,
      workflowRef: "refs/heads/main",
    }),
    /stable vX.Y.Z tag/,
  );
});

test("publication recovery validates the previous tag build run and keeps the original source", async (t) => {
  const { options, source, tag, verify } = await taggedPlanFixture(t);
  const baseApi = options.api;
  options.event.inputs = { mode: "publish", ref: tag, artifact_run_id: "41" };
  options.api = async (path) => {
    if (path === "actions/runs/41")
      return {
        ...verify(source, tag),
        path: ".github/workflows/client-release.yml",
        conclusion: "failure",
      };
    if (path.startsWith("actions/runs/41/jobs?"))
      return {
        jobs: Object.keys(platforms).map((platform) => ({
          name: `build (${platform}, runner)`,
          conclusion: "success",
        })),
      };
    if (path.startsWith("actions/runs/41/artifacts?"))
      return {
        artifacts: Object.keys(platforms).map((platform) => ({
          name: `client-${platform}`,
          expired: false,
        })),
      };
    return baseApi(path);
  };
  const result = await planRelease(options);
  assert.equal(result.artifact_run_id, "41");
  assert.equal(result.sha, source);
  assert.equal(result.build, true);
  assert.equal(result.sync, true);
});

test("main cannot publish a new client version and a release PR needs its published tag", async (t) => {
  const { options } = await planFixture(t, { mode: "publish" });
  const api = options.api;
  await assert.rejects(
    planRelease({
      ...options,
      api: (path) => (path.startsWith("releases/tags/") ? undefined : api(path)),
    }),
    /require a verified release branch and tag/,
  );

  const tagged = await taggedPlanFixture(t);
  const input = {
    event: {
      pull_request: {
        base: { ref: "main", sha: tagged.base },
        head: { ref: tagged.branch, sha: tagged.source, repo: { full_name: repository } },
      },
    },
    repository,
    api: tagged.options.api,
    runGit: tagged.options.git,
  };
  await assert.rejects(verifyReleasePull(input), /matching source tag is published/);
  await verifyReleasePull({
    ...input,
    api: (path) => (path.startsWith("releases/tags/") ? { draft: false } : input.api(path)),
  });
});

test("the release back-merge pins the PR to its published tag and retries without creating another PR", async () => {
  const branch = `release/${tag}`;
  const resultSha = "b".repeat(40);
  const url = "https://github.com/example/lumo/pull/17";
  const pull = { html_url: url, number: 17, head: { sha, repo: { full_name: repository } } };
  let merged = false;
  let dispatched = false;
  const writes = [];
  const api = async (path, options = {}) => {
    if (options.method) writes.push([path, options]);
    if (path === `releases/tags/${tag}`) return {};
    if (path === `git/ref/tags/${tag}` || path === `git/ref/heads/${branch}`)
      return { object: { type: "commit", sha } };
    if (path.startsWith("pulls?"))
      return merged ? [{ ...pull, merged_at: "2026-12-24", merge_commit_sha: resultSha }] : [];
    if (path === "pulls") return pull;
    if (path === "pulls/17/merge") {
      merged = true;
      return { merged, sha: resultSha };
    }
    if (path.startsWith("actions/workflows/verify.yml/runs?"))
      return { workflow_runs: dispatched ? [{ status: "queued" }] : [] };
    if (path === "actions/workflows/verify.yml/dispatches") {
      dispatched = true;
      return;
    }
    throw Error("Unexpected API call: " + path);
  };
  const input = { api, repository, branch, sha, tag };
  assert.equal(await mergeClientRelease(input), url);
  assert.equal(await mergeClientRelease(input), url);
  assert.deepEqual(
    writes.map(([path]) => path),
    ["pulls", "pulls/17/merge", "actions/workflows/verify.yml/dispatches"],
  );
  assert.deepEqual(writes[1][1].body, { merge_method: "merge", sha });
});

test("artifact reuse rejects check mode, archive imports and malformed run IDs", async (t) => {
  const { options } = await planFixture(t);
  for (const inputs of [
    { mode: "check", source: "build", artifact_run_id: "41" },
    { mode: "publish", source: "archive", artifact_run_id: "41" },
    { mode: "publish", source: "build", artifact_run_id: "41\nother=value" },
  ])
    await assert.rejects(planRelease({ ...options, event: { inputs } }), /Artifact reuse requires/);
});

test("sync validates the current tooling commit and does not require expired build archives", async (t) => {
  const { options, calls } = await planFixture(t, { mode: "sync" });
  const sourceSha = options.git("rev-parse", "HEAD^");
  options.event.inputs.ref = sourceSha;
  options.event.inputs.artifact_run_id = "41";
  const baseApi = options.api;
  let verifiedTooling = true;
  options.api = async (path) => {
    if (path.startsWith("git/ref/")) return { object: { type: "commit", sha: sourceSha } };
    if (path.startsWith("actions/workflows/verify.yml/runs?")) {
      const requestedSha = new URLSearchParams(path.split("?")[1]).get("head_sha");
      return {
        workflow_runs:
          !verifiedTooling && requestedSha === options.workflowSha
            ? []
            : [
                {
                  head_sha: requestedSha,
                  head_branch: "main",
                  event: "push",
                  status: "completed",
                  conclusion: "success",
                  head_repository: { full_name: repository },
                },
              ],
      };
    }
    return baseApi(path);
  };
  const result = await planRelease(options);
  assert.equal(result.build, false);
  assert.equal(result.sync, true);
  assert.equal(result.sha, sourceSha);
  assert.equal(
    calls.some((path) => path.startsWith("actions/runs/41")),
    false,
  );
  verifiedTooling = false;
  await assert.rejects(planRelease(options), /No successful main Verify/);
});

test("GitHub reads retry transient HTTP and network errors, with a bounded delay", async () => {
  for (const failure of [
    () => new Response("unavailable", { status: 503 }),
    () => new Response("limited", { status: 429, headers: { "retry-after": "2" } }),
    () => new Response("limited", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    () => {
      throw new TypeError("fetch failed");
    },
  ]) {
    let attempts = 0;
    const delays = [];
    const api = githubClient(repository, {
      fetch: async () => (++attempts < 3 ? failure() : Response.json({ ok: true })),
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });
    assert.deepEqual(await api("releases/latest"), { ok: true });
    assert.equal(attempts, 3);
    assert.equal(delays.length, 2);
    assert.ok(delays.every((milliseconds) => milliseconds <= 5000));
  }
});

test("GitHub permission errors, long rate limits and writes fail without blind retries", async () => {
  for (const [method, status, headers] of [
    ["GET", 403, {}],
    ["GET", 404, {}],
    ["GET", 429, { "retry-after": "60" }],
    ["POST", 503, {}],
    ["PATCH", 502, {}],
  ]) {
    let attempts = 0;
    const api = githubClient(repository, {
      fetch: async () => {
        attempts++;
        return new Response("failed", { status, headers });
      },
      sleep: async () => assert.fail("Must not retry"),
    });
    await assert.rejects(api("releases", { method }), new RegExp(`HTTP ${status}`));
    assert.equal(attempts, 1);
  }
  let attempts = 0;
  const unavailable = githubClient(repository, {
    fetch: async () => {
      attempts++;
      return new Response(null, { status: 502 });
    },
    sleep: async () => {},
  });
  await assert.rejects(unavailable("releases/latest"), /HTTP 502/);
  assert.equal(attempts, 3);
});
