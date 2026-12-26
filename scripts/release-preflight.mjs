import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { certificateSha1 } from "./macos-signing.mjs";
import { serviceOrigin } from "./deployment-environment.mjs";
import { verifyUpdateSignature } from "./update-signature.mjs";

const root = resolve(import.meta.dirname, "..");
function run(command, args, env, message) {
  try {
    return execFileSync(command, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
  } catch {
    // Signing tools may echo their arguments. Keep credentials out of annotations.
    throw Error(message);
  }
}

export async function verifyUpdaterSigning(environment) {
  if (!environment.TAURI_SIGNING_PRIVATE_KEY || !environment.LUMO_UPDATER_PUBLIC_KEY)
    throw Error("Set the existing updater private key and LUMO_UPDATER_PUBLIC_KEY");
  const directory = await mkdtemp(resolve(tmpdir(), "lumo-updater-preflight-"));
  try {
    const file = resolve(directory, "probe");
    const bytes = Buffer.from("Lumo release signing preflight\n");
    await writeFile(file, bytes);
    run(
      process.execPath,
      [
        resolve(root, "node_modules/@tauri-apps/cli/tauri.js"),
        "signer",
        "sign",
        "--app-version",
        "0.0.0",
        file,
      ],
      {
        ...environment,
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: environment.TAURI_SIGNING_PRIVATE_KEY_PASSWORD || "",
      },
      "Updater signing failed; restore the existing private key and its password",
    );
    verifyUpdateSignature(
      environment.LUMO_UPDATER_PUBLIC_KEY,
      { signature: (await readFile(file + ".sig", "utf8")).trim() },
      "0.0.0",
      bytes,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function verifyMacosCertificate(environment) {
  if (process.platform !== "darwin") throw Error("Certificate preflight requires macOS");
  const encoded = environment.APPLE_CERTIFICATE?.replace(/\s/g, "") || "";
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    throw Error("APPLE_CERTIFICATE must contain the existing P12 as base64");
  if (!environment.APPLE_CERTIFICATE_PASSWORD)
    throw Error("Set APPLE_CERTIFICATE_PASSWORD for the existing P12");
  const directory = await mkdtemp(resolve(tmpdir(), "lumo-certificate-preflight-"));
  const keychain = resolve(directory, "signing.keychain-db");
  const password = randomBytes(32).toString("base64");
  const security = (...args) =>
    run(
      "/usr/bin/security",
      args,
      environment,
      "macOS certificate preflight failed; check the existing P12, password and private key",
    );
  const previousKeychains = security("list-keychains", "-d", "user")
    .split("\n")
    .map((line) => line.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  let created = false;
  try {
    const file = resolve(directory, "signing.p12");
    await writeFile(file, Buffer.from(encoded, "base64"), { mode: 0o600 });
    security("create-keychain", "-p", password, keychain);
    created = true;
    security("unlock-keychain", "-p", password, keychain);
    security(
      "import",
      file,
      "-k",
      keychain,
      "-P",
      environment.APPLE_CERTIFICATE_PASSWORD,
      "-T",
      "/usr/bin/codesign",
    );
    security(
      "set-key-partition-list",
      "-S",
      "apple-tool:,apple:,codesign:",
      "-k",
      password,
      keychain,
    );
    if (!security("find-certificate", "-a", "-Z", keychain).toUpperCase().includes(certificateSha1))
      throw Error("The P12 does not contain the pinned macOS signing certificate");
    // --keychain limits certificate lookup; private-key access also needs the
    // temporary keychain in the search list to avoid an authorization wait.
    security("list-keychains", "-d", "user", "-s", keychain, ...previousKeychains);
    const binary = resolve(directory, "probe");
    await copyFile("/usr/bin/true", binary);
    run(
      "/usr/bin/codesign",
      ["--force", "--sign", certificateSha1, "--keychain", keychain, "--timestamp=none", binary],
      environment,
      "The pinned macOS certificate cannot sign; restore its matching private key",
    );
    run(
      "/usr/bin/codesign",
      ["--verify", "--strict", binary],
      environment,
      "The macOS signing preflight produced an invalid signature",
    );
  } finally {
    try {
      if (created) security("list-keychains", "-d", "user", "-s", ...previousKeychains);
    } finally {
      try {
        if (created) security("delete-keychain", keychain);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  serviceOrigin(process.env.LUMO_PUBLIC_ORIGIN, "LUMO_PUBLIC_ORIGIN");
  await verifyUpdaterSigning(process.env);
  if (!process.argv.includes("--updater-only")) await verifyMacosCertificate(process.env);
  console.log("Release signing preflight passed.");
}
