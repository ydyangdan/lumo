import { spawn } from "node:child_process";
import { readFile, mkdir, access } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, delimiter } from "node:path";
import { deploymentEnvironment, deploymentOrigin } from "./deployment-environment.mjs";
import { macosBuildConfig, verifyMacosApp } from "./macos-signing.mjs";
import { recordReleaseSource } from "./release-source.mjs";
const root = resolve(import.meta.dirname, "..");
const platform = process.argv[2];
const phase = process.argv[3];
const prepareMacos = phase === "--prepare-macos";
const stageMacos = phase === "--stage-macos";
if (phase && ((!prepareMacos && !stageMacos) || !platform?.startsWith("mac-")))
  throw Error("Invalid client build phase");
const targets = {
  "mac-arm64": "aarch64-apple-darwin",
  "mac-x64": "x86_64-apple-darwin",
  "windows-x64": "x86_64-pc-windows-msvc",
};
const operator = deploymentEnvironment();
const origin = deploymentOrigin(operator);
const env = {
  ...operator,
  VITE_LUMO_API: origin,
  EXPO_PUBLIC_LUMO_API: origin,
  CI: "true",
  EXPO_OFFLINE: "1",
  ...(prepareMacos ? { LUMO_MACOS_PREPARE: "1" } : {}),
  ...(stageMacos ? { LUMO_MACOS_DEVELOPER_ID: "1" } : {}),
};
if (prepareMacos) {
  delete env.TAURI_SIGNING_PRIVATE_KEY;
  delete env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
}
if (platform === "windows-x64" && process.platform === "darwin") {
  // NSIS string conversion fails under the C locale on macOS. Tauri also
  // removes NSISDIR, so the local wrapper restores the relocated bottle path.
  env.LC_ALL = "en_US.UTF-8";
  env.LANG = "en_US.UTF-8";
  const localNsis = resolve(root, ".tools/makensis/makensis/3.13");
  const paths = [resolve(root, ".tools/bin")];
  if (existsSync(resolve(localNsis, "bin/makensis"))) {
    env.LUMO_NSIS_ROOT = localNsis;
    env.NSIS_PATH = resolve(localNsis, "share/nsis");
    paths.unshift(resolve(root, "scripts/native-tools"));
  }
  env.PATH = [...paths, env.PATH].join(delimiter);
}
const packageFile = ["android", "ios"].includes(platform)
  ? "apps/mobile/package.json"
  : "apps/desktop/package.json";
const version = JSON.parse(await readFile(resolve(root, packageFile), "utf8")).version;
function run(command, args, cwd = root) {
  return new Promise((done, reject) => {
    const windowsPnpm = process.platform === "win32" && command === "pnpm";
    const child = spawn(windowsPnpm ? "pnpm.cmd" : command, args, {
      cwd,
      env,
      stdio: "inherit",
      shell: windowsPnpm,
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? done() : reject(new Error(`${command} exited ${code}`)),
    );
  });
}
let artifact;
await mkdir(resolve(root, "work/artifacts"), { recursive: true });
if (platform in targets) {
  if (platform.startsWith("mac-") && process.platform !== "darwin")
    throw new Error("macOS packages require a macOS builder");
  if (platform.startsWith("mac-")) macosBuildConfig(env);
  if (!prepareMacos && !env.TAURI_SIGNING_PRIVATE_KEY)
    throw new Error("Set TAURI_SIGNING_PRIVATE_KEY to build a signed client release");
  if (!env.LUMO_UPDATER_PUBLIC_KEY && env.LUMO_UPDATER_PUBLIC_KEY_FILE)
    env.LUMO_UPDATER_PUBLIC_KEY = (await readFile(env.LUMO_UPDATER_PUBLIC_KEY_FILE, "utf8")).trim();
  if (!env.LUMO_UPDATER_PUBLIC_KEY?.trim())
    throw new Error("Set LUMO_UPDATER_PUBLIC_KEY or LUMO_UPDATER_PUBLIC_KEY_FILE");
  const target = targets[platform];
  const args = [
    "--experimental-strip-types",
    resolve(root, "scripts/desktop.mjs"),
    "build",
    "--target",
    target,
    "--bundles",
    platform.startsWith("mac-") ? "app" : "nsis",
  ];
  if (platform === "windows-x64" && process.platform !== "win32")
    args.push("--runner", "cargo-xwin");
  if (env.LUMO_CARGO_TIMINGS === "1") args.push("--", "--timings");
  if (!stageMacos) await run(process.execPath, args);
  const bundle = resolve(root, "apps/desktop/src-tauri/target", target, "release/bundle");
  if (platform.startsWith("mac-")) {
    const app = stageMacos
      ? resolve(root, "work/macos-release/Lumo.app")
      : resolve(bundle, "macos/Lumo.app");
    verifyMacosApp(app, env, { version });
    if (prepareMacos) {
      const output = resolve(root, "work/macos-prepared");
      await mkdir(output, { recursive: true });
      await run("/usr/bin/ditto", [
        "-c",
        "-k",
        "--sequesterRsrc",
        "--keepParent",
        app,
        resolve(output, "Lumo.app.zip"),
      ]);
      process.exit(0);
    }
    if (stageMacos) {
      const updaterArchive = resolve(bundle, "macos/Lumo.app.tar.gz");
      await mkdir(resolve(bundle, "macos"), { recursive: true });
      await run("/usr/bin/tar", [
        "--disable-copyfile",
        "-czf",
        updaterArchive,
        "-C",
        resolve(app, ".."),
        "Lumo.app",
      ]);
      await run(process.execPath, [
        resolve(root, "node_modules/@tauri-apps/cli/tauri.js"),
        "signer",
        "sign",
        "--app-version",
        version,
        updaterArchive,
      ]);
    }
    artifact = resolve(root, `work/artifacts/Lumo-${version}-${platform}.zip`);
    await run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, artifact]);
  } else {
    artifact = resolve(bundle, `nsis/Lumo_${version}_x64-setup.exe`);
  }
} else if (platform === "android") {
  await run("pnpm", ["run", "mobile:android"]);
  artifact = resolve(root, "apps/mobile/android/app/build/outputs/apk/release/app-release.apk");
} else if (platform === "ios") {
  if (process.platform !== "darwin" || !process.env.LUMO_IOS_EXPORT_OPTIONS)
    throw new Error(
      "iOS requires full Xcode, an Apple signing team/provisioning profile and LUMO_IOS_EXPORT_OPTIONS",
    );
  await run(
    "pnpm",
    ["exec", "expo", "prebuild", "--platform", "ios", "--no-install"],
    resolve(root, "apps/mobile"),
  );
  await run("pod", ["install"], resolve(root, "apps/mobile/ios"));
  await run(
    "xcodebuild",
    [
      "-workspace",
      "Lumo.xcworkspace",
      "-scheme",
      "Lumo",
      "-configuration",
      "Release",
      "-archivePath",
      resolve(root, "work/artifacts/Lumo.xcarchive"),
      "-destination",
      "generic/platform=iOS",
      "archive",
    ],
    resolve(root, "apps/mobile/ios"),
  );
  await run("xcodebuild", [
    "-exportArchive",
    "-archivePath",
    resolve(root, "work/artifacts/Lumo.xcarchive"),
    "-exportPath",
    resolve(root, "work/artifacts/ios"),
    "-exportOptionsPlist",
    process.env.LUMO_IOS_EXPORT_OPTIONS,
  ]);
  artifact = resolve(root, "work/artifacts/ios/Lumo.ipa");
} else
  throw new Error("Usage: node scripts/build-client.mjs mac-arm64|mac-x64|windows-x64|android|ios");
await access(artifact);
await run("node", [
  "--experimental-strip-types",
  "scripts/stage-web-release.mjs",
  "--file",
  artifact,
  "--platform",
  platform,
  "--version",
  version,
  "--preview",
]);
if (platform in targets) await run("node", ["scripts/stage-client-update.mjs", platform]);
if (platform !== "ios")
  await recordReleaseSource(
    platform,
    resolve(root, env.LUMO_CLIENT_OUTPUT || "apps/web/public/downloads"),
    {
      check: env.LUMO_RELEASE_CHECK === "1",
      publicOrigin: origin,
    },
  );
console.log(`Verified package staged: ${artifact}`);
