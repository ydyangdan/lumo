import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  certificateSha1,
  macosBuildConfig,
  verifyMacosApp,
  verifyMacosUpdate,
} from "../macos-signing.mjs";

const release = {
  APPLE_SIGNING_IDENTITY: certificateSha1,
};

test("desktop build merges the updater configuration before Cargo timing arguments", async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), "lumo-desktop-config 测试-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const probe = resolve(directory, "probe.cjs");
  const config = resolve(directory, "probe.json");
  await writeFile(
    probe,
    `const assert = require("node:assert/strict");
const { bundle, plugins } = JSON.parse(process.env.TAURI_CONFIG);
assert.equal(bundle.createUpdaterArtifacts, false);
assert.equal(plugins.updater.pubkey, "release-config-test");
assert.equal(plugins.updater.dangerousInsecureTransportProtocol, false);
console.log("Desktop config merged");
process.exit(37);
`,
  );
  await writeFile(
    config,
    JSON.stringify({ build: { beforeBuildCommand: { script: "node probe.cjs", cwd: directory } } }),
  );
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      resolve(import.meta.dirname, "../desktop.mjs"),
      "build",
      "--no-bundle",
      "--config",
      config,
      "--",
      "--timings",
    ],
    {
      env: {
        ...process.env,
        CI: "true",
        VITE_LUMO_API: "https://lumo.example.com",
        LUMO_UPDATE_SERVICE: "https://lumo.example.com",
        TAURI_SIGNING_PRIVATE_KEY: "",
        LUMO_UPDATER_PUBLIC_KEY: "release-config-test",
        LUMO_MACOS_PREPARE: "1",
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.ifError(result.error);
  assert.match(result.stdout, /Desktop config merged/, result.stderr);
  assert.match(result.stderr, /failed with exit code 37/);
});

test(
  "desktop entry point pins the certificate only for macOS release builds",
  { skip: process.platform !== "darwin" },
  () => {
    const env = {
      ...process.env,
      VITE_LUMO_API: "http://127.0.0.1:4545",
      LUMO_UPDATE_SERVICE: "http://127.0.0.1:4545",
      APPLE_SIGNING_IDENTITY: "-",
      APPLE_TEAM_ID: "",
      LUMO_MACOS_CHECK_BUILD: "0",
      TAURI_SIGNING_PRIVATE_KEY: "",
      LUMO_UPDATER_PUBLIC_KEY: "",
      LUMO_UPDATER_PUBLIC_KEY_FILE: "",
    };
    const build = (args) =>
      spawnSync(
        process.execPath,
        [
          resolve(import.meta.dirname, "../desktop.mjs"),
          "build",
          ...args,
          "--lumo-permission-test",
        ],
        { env, encoding: "utf8" },
      );
    assert.match(build([]).stderr, /macOS releases must use the pinned signing certificate/);
    for (const args of [
      ["--debug"],
      ["--target", "x86_64-pc-windows-msvc"],
      ["--target=x86_64-pc-windows-msvc"],
    ]) {
      const result = build(args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /unexpected argument.*--lumo-permission-test/);
      assert.doesNotMatch(result.stderr, /macOS releases must use/);
    }
  },
);

test("macOS releases pin the persistent certificate; dev and CI checks use separate identities", () => {
  for (const environment of [
    { APPLE_SIGNING_IDENTITY: "-" },
    { APPLE_SIGNING_IDENTITY: "certificate" },
    { APPLE_SIGNING_IDENTITY: "A".repeat(40) },
  ])
    assert.throws(() => macosBuildConfig(environment));
  assert.equal(
    macosBuildConfig(release).bundle.macOS.signingIdentity,
    release.APPLE_SIGNING_IDENTITY,
  );
  assert.deepEqual(macosBuildConfig({}, { development: true }), {
    identifier: "studio.lumo.desktop.dev",
    productName: "Lumo Dev",
    bundle: { macOS: { signingIdentity: "-" } },
  });
  assert.equal(
    macosBuildConfig({ LUMO_MACOS_CHECK_BUILD: "1" }).identifier,
    "studio.lumo.desktop.check",
  );
  assert.equal(macosBuildConfig({}).bundle.macOS.signingIdentity, certificateSha1);
});

test(
  "real macOS code-signature checks reject ad hoc releases, stale updater versions and wrong bundle IDs",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const directory = await mkdtemp(resolve(tmpdir(), "lumo-signing-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const app = resolve(directory, "Lumo.app");
    await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
    await copyFile("/usr/bin/true", resolve(app, "Contents/MacOS/lumo"));
    const plist = (identifier) =>
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${identifier}</string><key>CFBundleExecutable</key><string>lumo</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>1.2.3</string></dict></plist>`;
    const sign = async (identifier) => {
      await writeFile(resolve(app, "Contents/Info.plist"), plist(identifier));
      const result = spawnSync(
        "/usr/bin/codesign",
        ["--force", "--sign", "-", "--identifier", identifier, app],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
    };
    await sign("studio.lumo.desktop");
    assert.throws(() => verifyMacosApp(app, release), /hash-bound identity/);
    const before = spawnSync("/usr/bin/codesign", ["--display", "--requirements", "-", app], {
      encoding: "utf8",
    });
    const oldRequirement = (before.stdout + before.stderr).match(/designated => (.+)/)?.[1];
    assert.match(oldRequirement, /cdhash/);
    await copyFile("/usr/bin/false", resolve(app, "Contents/MacOS/lumo"));
    await sign("studio.lumo.desktop");
    assert.notEqual(
      spawnSync("/usr/bin/codesign", ["--verify", "-R=" + oldRequirement, app]).status,
      0,
      "an ad hoc rebuild no longer satisfies the identity that held the previous permission",
    );
    const check = { LUMO_MACOS_CHECK_BUILD: "1" };
    assert.throws(() => verifyMacosApp(app, check), /signing identifier/);
    await sign("studio.lumo.desktop.check");
    verifyMacosApp(app, check, { version: "1.2.3" });
    await writeFile(resolve(app, "Contents/Info.plist"), plist("studio.lumo.desktop"));
    assert.equal(
      spawnSync("/usr/bin/codesign", [
        "--force",
        "--sign",
        "-",
        "--identifier",
        "studio.lumo.desktop.check",
        app,
      ]).status,
      0,
    );
    assert.throws(() => verifyMacosApp(app, check), /bundle identifier/);
    await sign("studio.lumo.desktop.check");
    assert.throws(() => verifyMacosApp(app, check, { version: "1.2.4" }), /version/);
    const archive = resolve(directory, "Lumo.app.tar.gz");
    assert.equal(
      spawnSync("/usr/bin/tar", ["-czf", archive, "-C", directory, "Lumo.app"]).status,
      0,
    );
    await verifyMacosUpdate(archive, check, { version: "1.2.3" });
    await assert.rejects(() => verifyMacosUpdate(archive, check, { version: "1.2.4" }), /version/);
    await writeFile(resolve(app, "Contents/MacOS/lumo"), "tampered");
    assert.throws(() => verifyMacosApp(app, check), /codesign.*failed/);
  },
);

test(
  "the persistent self-signed certificate retains identity across rebuilt application versions",
  { skip: process.platform !== "darwin" || process.env.LUMO_VERIFY_SELF_SIGNED !== "1" },
  async (t) => {
    const directory = await mkdtemp(resolve(tmpdir(), "lumo-persistent-certificate-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const app = resolve(directory, "Lumo.app");
    await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
    await writeFile(
      resolve(app, "Contents/Info.plist"),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>studio.lumo.desktop</string><key>CFBundleExecutable</key><string>lumo</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>1.2.3</string></dict></plist>',
    );
    let firstRequirement;
    for (const binary of ["/usr/bin/true", "/usr/bin/false"]) {
      await copyFile(binary, resolve(app, "Contents/MacOS/lumo"));
      const signed = spawnSync(
        "/usr/bin/codesign",
        ["--force", "--sign", certificateSha1, "--timestamp=none", app],
        { encoding: "utf8" },
      );
      assert.equal(signed.status, 0, signed.stderr);
      verifyMacosApp(app, release, { version: "1.2.3" });
      const details = spawnSync("/usr/bin/codesign", ["--display", "--requirements", "-", app], {
        encoding: "utf8",
      });
      const requirement = (details.stdout + details.stderr).match(/designated => (.+)/)?.[1];
      assert.ok(requirement);
      firstRequirement ||= requirement;
      assert.equal(requirement, firstRequirement);
      assert.equal(
        spawnSync("/usr/bin/codesign", ["--verify", "--strict", "-R=" + firstRequirement, app])
          .status,
        0,
      );
    }
  },
);
