import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { parseEnv } from "node:util";
import { resolve, delimiter } from "node:path";
import { serviceOrigin } from "./deployment-environment.mjs";
import { buildDevPlugins } from "./desktop-dev-plugins.mjs";
import { macosBuildConfig, verifyMacosApp } from "./macos-signing.mjs";
const root = resolve(import.meta.dirname, "..");
const desktop = resolve(root, "apps/desktop");
const env = { ...process.env };
const args = process.argv.slice(2);
if (!args.length) args.push("dev");
const production = ["build", "bundle"].includes(args[0]);
const targetIndex = args.findIndex((arg) => arg === "--target" || arg === "-t");
const target =
  targetIndex < 0
    ? args.find((arg) => arg.startsWith("--target="))?.slice(9)
    : args[targetIndex + 1];
const macos = process.platform === "darwin" && (!target || target.endsWith("-apple-darwin"));
// A packaged app uses the origin explicitly selected by its builder.
const api = env.VITE_LUMO_API ?? env.LUMO_PUBLIC_ORIGIN;
const dotenv = resolve(root, ".env");
if (existsSync(dotenv))
  for (const [key, value] of Object.entries(parseEnv(readFileSync(dotenv, "utf8"))))
    if (
      env[key] === undefined &&
      !(production && ["VITE_LUMO_API", "LUMO_UPDATE_SERVICE"].includes(key))
    )
      env[key] = value;
env.VITE_LUMO_API = serviceOrigin(
  api ?? (production ? undefined : env.VITE_LUMO_API || "http://127.0.0.1:4545"),
  "VITE_LUMO_API or LUMO_PUBLIC_ORIGIN",
  { allowLoopback: true },
);
env.LUMO_UPDATE_SERVICE = serviceOrigin(
  env.LUMO_UPDATE_SERVICE || env.VITE_LUMO_API,
  "LUMO_UPDATE_SERVICE",
  { allowLoopback: true },
);
const updaterKey =
  env.LUMO_UPDATER_PUBLIC_KEY?.trim() ||
  (env.LUMO_UPDATER_PUBLIC_KEY_FILE &&
    readFileSync(env.LUMO_UPDATER_PUBLIC_KEY_FILE, "utf8").trim());
if (production && env.TAURI_SIGNING_PRIVATE_KEY && !updaterKey)
  throw Error("Set LUMO_UPDATER_PUBLIC_KEY or LUMO_UPDATER_PUBLIC_KEY_FILE to sign updates");
const signUpdates = Boolean(updaterKey && env.TAURI_SIGNING_PRIVATE_KEY);
const macosConfig = macos
  ? macosBuildConfig(env, {
      development: !production || args.includes("--debug") || args.includes("-d"),
    })
  : {};
// Keep the established bundle filename for debug packaging; its TCC identity is still separate.
if (macos && production && macosConfig.identifier === "studio.lumo.desktop.dev")
  macosConfig.productName = "Lumo";
if (existsSync(resolve(root, ".tools/cargo/bin/cargo"))) {
  env.CARGO_HOME = resolve(root, ".tools/cargo");
  env.RUSTUP_HOME = resolve(root, ".tools/rustup");
  env.PATH = resolve(root, ".tools/cargo/bin") + delimiter + env.PATH;
}
function availablePort(port) {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

if (args[0] === "dev") {
  env.LUMO_DESKTOP_DEV_PLUGINS = JSON.stringify(await buildDevPlugins(root, env));
  const configuredPort = env.LUMO_DESKTOP_DEV_PORT;
  if (configuredPort !== undefined) {
    const port = Number(configuredPort);
    if (!/^\d+$/.test(configuredPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("LUMO_DESKTOP_DEV_PORT must be between 1 and 65535");
    }
  } else {
    let port;
    try {
      port = await availablePort(1420);
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      port = await availablePort(0);
      console.log(`[Lumo] Port 1420 is in use. Starting desktop development on port ${port}.`);
    }
    env.LUMO_DESKTOP_DEV_PORT = String(port);
  }
}
// Write Finder layout metadata directly. The native Tauri DMG script otherwise
// needs Apple Events, and CI skips its background and icon positioning entirely.
let makeDmg = false;
if (macos && ["build", "bundle"].includes(args[0]) && !args.includes("--no-bundle")) {
  const index = args.findIndex(
    (arg) => arg === "--bundles" || arg === "-b" || arg.startsWith("--bundles="),
  );
  const end = index < 0 ? -1 : args.findIndex((arg, i) => i > index && arg.startsWith("-"));
  const stop = end < 0 ? args.length : end;
  const bundles =
    index < 0
      ? JSON.parse(readFileSync(resolve(desktop, "src-tauri/tauri.conf.json"), "utf8")).bundle
          .targets
      : (args[index].includes("=")
          ? args[index].split("=")[1]
          : args.slice(index + 1, stop).join(",")
        ).split(",");
  makeDmg = Array.isArray(bundles) && bundles.includes("dmg");
  if (makeDmg) {
    const nativeBundles = [
      ...new Set(["app", ...bundles.filter((bundle) => bundle !== "dmg")]),
    ].join(",");
    if (index < 0) args.push("--bundles", nativeBundles);
    else args.splice(index, stop - index, "--bundles", nativeBundles);
  }
}
// Pass a file to Tauri and leave trailing arguments exclusively for Cargo.
const overrideDirectory = mkdtempSync(resolve(tmpdir(), "lumo-tauri-"));
process.on("exit", () => rmSync(overrideDirectory, { recursive: true, force: true }));
const overridePath = resolve(overrideDirectory, "tauri.override.json");
writeFileSync(
  overridePath,
  JSON.stringify({
    ...macosConfig,
    ...(args[0] === "dev"
      ? { build: { devUrl: `http://127.0.0.1:${Number(env.LUMO_DESKTOP_DEV_PORT)}` } }
      : {}),
    bundle: {
      createUpdaterArtifacts: signUpdates,
      ...macosConfig.bundle,
    },
    plugins: {
      updater: {
        dangerousInsecureTransportProtocol: env.LUMO_UPDATE_SERVICE.startsWith("http://"),
        ...(updaterKey ? { pubkey: updaterKey } : {}),
      },
    },
  }),
);
const runnerArgs = args.indexOf("--");
args.splice(runnerArgs === -1 ? args.length : runnerArgs, 0, "--config", overridePath);
const child = spawn(
  process.execPath,
  [resolve(root, "node_modules/@tauri-apps/cli/tauri.js"), ...(args.length ? args : ["dev"])],
  { cwd: desktop, env, stdio: "inherit" },
);
child.on("exit", (code) => {
  if (code !== 0) process.exit(code ?? 1);
  if (
    macos &&
    production &&
    !args.includes("--no-bundle") &&
    !args.includes("--debug") &&
    !args.includes("-d")
  ) {
    try {
      const targetDirectory = resolve(
        root,
        env.CARGO_TARGET_DIR || "apps/desktop/src-tauri/target",
      );
      verifyMacosApp(
        resolve(targetDirectory, ...(target ? [target] : []), "release/bundle/macos/Lumo.app"),
        env,
      );
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }
  if (!makeDmg) process.exit(0);
  const result = spawnSync(
    process.execPath,
    [
      resolve(root, "scripts/build-macos-installer.mjs"),
      ...(target ? [`--target=${target}`] : []),
      ...(args.includes("--debug") || args.includes("-d") ? ["--debug"] : []),
    ],
    { cwd: root, env, stdio: "inherit" },
  );
  if (result.error) console.error(result.error.message);
  process.exit(result.status ?? 1);
});
