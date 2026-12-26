import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  developerIdRequirement,
  developerIdTeam,
  verifyMacosApp,
  verifyMacosUpdate,
} from "./macos-signing.mjs";

const root = resolve(import.meta.dirname, "..");
const app = resolve(root, "work/macos-release/Lumo.app");
const official = { LUMO_MACOS_DEVELOPER_ID: "1" };
const release = "0.29.0";
const signers = {
  arm64: ["aarch64", "d1a532150adaf90048260d76359261aa716abafc45c53c5dc18845029184334a"],
  x64: ["x86_64", "14ef11bedd51a8d95eafd767939ae96d5900e5a61511bef75bb21db6e7c74140"],
};
const version = JSON.parse(
  await readFile(resolve(root, "apps/desktop/package.json"), "utf8"),
).version;
const commandEnv = { HOME: process.env.HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" };

function run(command, args, operation, timeout = 60_000, env = commandEnv) {
  try {
    return execFileSync(command, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout,
    });
  } catch (error) {
    // Never print command arguments, child output, or inherited credentials to Actions logs.
    const status = String(error.stderr || "").match(/HTTP (40[13]|429|5\d\d)/)?.[0];
    throw Error(`${operation} failed${status ? ` (${status})` : ""}`);
  }
}

function assertTarget(bundle, platform) {
  const expected = { "mac-arm64": "arm64", "mac-x64": "x86_64" }[platform];
  if (!expected) throw Error("Expected a macOS release platform");
  const actual = run(
    "/usr/bin/lipo",
    ["-archs", resolve(bundle, "Contents/MacOS/lumo")],
    "Architecture check",
  ).trim();
  if (actual !== expected) throw Error(`Invalid ${platform} executable architecture`);
  return expected;
}

async function sign(directory, platform) {
  const encoded = process.env.LUMO_DEVELOPER_ID_P12;
  const password = process.env.LUMO_DEVELOPER_ID_P12_PASSWORD;
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || !password)
    throw Error("Configure the Developer ID P12 and its password in the macos-release environment");
  assertTarget(app, platform);
  const [architecture, digest] = signers[process.arch];
  const prefix = `apple-codesign-${release}-${architecture}-apple-darwin`;
  // A local cache is useful for offline builders; both paths must match the same pin.
  const cachedSigner = process.env.LUMO_MACOS_SIGNER_ARCHIVE;
  const archive = cachedSigner ? resolve(cachedSigner) : resolve(directory, "signer.tar.gz");
  if (!cachedSigner)
    run(
      "/usr/bin/curl",
      [
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--max-time",
        "180",
        "--retry",
        "2",
        "--retry-max-time",
        "175",
        "--output",
        archive,
        `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F${release}/${prefix}.tar.gz`,
      ],
      "Fetch the pinned macOS signer",
      190_000,
    );
  if (
    createHash("sha256")
      .update(await readFile(archive))
      .digest("hex") !== digest
  )
    throw Error("The macOS signer failed its pinned SHA-256 integrity check");
  run(
    "/usr/bin/tar",
    ["-xzf", archive, "-C", directory, `${prefix}/rcodesign`],
    "Extract the verified macOS signer",
  );
  const signer = resolve(directory, prefix, "rcodesign");
  await chmod(signer, 0o700);
  const p12 = resolve(directory, "identity.p12");
  const passwordFile = resolve(directory, "password");
  await writeFile(p12, Buffer.from(encoded, "base64"), { mode: 0o600 });
  await writeFile(passwordFile, password, { mode: 0o600 });
  run(
    signer,
    [
      "sign",
      "--config-file",
      "/dev/null",
      "--p12-file",
      p12,
      "--p12-password-file",
      passwordFile,
      "--for-notarization",
      "--timestamp-url",
      "http://timestamp.apple.com/ts01",
      "--entitlements-xml-file",
      resolve(root, "apps/desktop/src-tauri/Entitlements.plist"),
      app,
    ],
    "Create the timestamped Developer ID signature",
    120_000,
  );
  run(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", "--all-architectures", "-R=" + developerIdRequirement, app],
    "Validate the Apple code signing identity",
  );
}

async function notarize(directory, platform) {
  assertTarget(app, platform);
  const profile = process.env.LUMO_LOCAL_NOTARY_PROFILE;
  const { LUMO_NOTARY_APPLE_ID: appleId, LUMO_NOTARY_APP_PASSWORD: password } = process.env;
  if (!profile && (!appleId || !password))
    throw Error(
      "Configure the Apple account and App-specific password in the macos-release environment",
    );
  if (profile) {
    await submitForNotarization(directory, platform, ["--keychain-profile", profile]);
    return;
  }
  const keychain = resolve(directory, "notary.keychain-db");
  const keychainPassword = randomBytes(24).toString("base64");
  run(
    "/usr/bin/security",
    ["create-keychain", "-p", keychainPassword, keychain],
    "Create the temporary notarization keychain",
  );
  try {
    run(
      "/usr/bin/security",
      ["unlock-keychain", "-p", keychainPassword, keychain],
      "Unlock the temporary notarization keychain",
    );
    run(
      "/usr/bin/python3",
      [resolve(root, "scripts/store-notary-credentials.py"), keychain, developerIdTeam],
      "Authenticate with Apple notarization",
      60_000,
      {
        ...commandEnv,
        LUMO_NOTARY_APPLE_ID: appleId,
        LUMO_NOTARY_APP_PASSWORD: password,
      },
    );
    await submitForNotarization(directory, platform, [
      "--keychain",
      keychain,
      "--keychain-profile",
      "lumo-ci-notary",
    ]);
  } finally {
    run(
      "/usr/bin/security",
      ["delete-keychain", keychain],
      "Delete the temporary notarization keychain",
    );
  }
}

async function submitForNotarization(directory, platform, auth) {
  const archive = resolve(directory, `Lumo-${version}-${platform}.zip`);
  const notary = (args, operation, timeout) =>
    run("/usr/bin/xcrun", ["notarytool", ...args, ...auth], operation, timeout);
  run(
    "/usr/bin/ditto",
    ["-c", "-k", "--sequesterRsrc", "--keepParent", app, archive],
    "Create the notarization submission ZIP",
  );
  const submission = JSON.parse(
    notary(["submit", archive, "--output-format", "json"], "Submit to Apple notarization", 180_000),
  );
  const id = submission.id;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw Error("Apple did not return a submission ID");
  console.log(`Apple notarization upload complete for ${platform}.`);
  const receipt = JSON.parse(
    notary(
      ["wait", id, "--timeout", "25m", "--output-format", "json"],
      "Wait for Apple notarization",
      1_530_000,
    ),
  );
  if (receipt.id !== id || receipt.status !== "Accepted")
    throw Error(
      `Apple notarization did not accept ${platform}. Review this team's submissions with notarytool history.`,
    );
  run(
    "/usr/bin/xcrun",
    ["stapler", "staple", app],
    "Attach the Apple notarization ticket",
    120_000,
  );
  verifyMacosApp(app, official, { version });
  run(
    "/usr/sbin/spctl",
    ["--assess", "--type", "execute", app],
    "Assess the notarized app with Gatekeeper",
  );
  console.log(`Apple accepted ${platform}; its stapled ticket and Apple identity were verified.`);
}

async function verifyArtifacts(directory, source, platform) {
  const names = await readdir(source);
  const zip = names.filter((name) => /^Lumo-.+\.zip$/.test(name));
  const updater = names.filter((name) => /^Lumo-.+\.app\.tar\.gz$/.test(name));
  if (zip.length !== 1 || updater.length !== 1)
    throw Error("Expected one macOS install ZIP and one macOS update archive");
  run(
    "/usr/bin/ditto",
    ["-x", "-k", resolve(source, zip[0]), directory],
    "Extract macOS installation ZIP",
  );
  const installed = resolve(directory, "Lumo.app");
  const architecture = assertTarget(installed, platform);
  verifyMacosApp(installed, official, { version });
  run(
    "/usr/sbin/spctl",
    ["--assess", "--type", "execute", installed],
    "Assess the final ZIP with Gatekeeper",
  );
  await verifyMacosUpdate(resolve(source, updater[0]), official, { version, architecture });
  console.log(`Verified notarized installation and update artifacts for ${platform}.`);
}

async function main() {
  const [operation, platform, source] = process.argv.slice(2);
  if (process.platform !== "darwin") throw Error("macOS release operations require a macOS runner");
  const directory = await mkdtemp(resolve(tmpdir(), `lumo-macos-${operation}-`));
  try {
    if (operation === "sign") await sign(directory, platform);
    else if (operation === "notarize") await notarize(directory, platform);
    else if (operation === "verify") await verifyArtifacts(directory, resolve(source), platform);
    else throw Error("Expected sign, notarize or verify");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
