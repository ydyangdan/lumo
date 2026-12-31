import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join } from "node:path";

const variable = (id) => id.toUpperCase().replaceAll("-", "_");

export async function closeQaAgent(child, closed, grace) {
  if (!child.pid) return closed;
  const windows = process.platform === "win32";
  const timer = setTimeout(() => {
    if (windows) {
      // A .cmd shim owns the PID but the Agent inherits the ACP pipes. Killing
      // only cmd.exe leaves the Agent running and "close" waiting indefinitely.
      if (child.exitCode !== null || child.signalCode !== null) return;
      execFile(
        join(process.env.SystemRoot, "System32", "taskkill.exe"),
        ["/pid", String(child.pid), "/t", "/f"],
        { windowsHide: true, timeout: 5000 },
        (error) => {
          if (error) child.kill("SIGKILL");
        },
      );
    } else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    }
  }, grace);
  try {
    if (windows) child.stdin.end();
    else process.kill(-child.pid, "SIGTERM");
  } catch {}
  await closed;
  clearTimeout(timer);
}

export function redactQa(value, env) {
  if (typeof value === "string")
    return Object.entries(env).reduce(
      (text, [key, secret]) =>
        /key|token|secret|password/i.test(key) && typeof secret === "string" && secret.length > 5
          ? text.split(secret).join("<REDACTED>")
          : text,
      value,
    );
  if (Array.isArray(value)) return value.map((item) => redactQa(item, env));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactQa(item, env)]),
    );
  return value;
}

export function desktopApp(id, name, env = process.env, home = homedir()) {
  const explicit = env[`LUMO_QA_${variable(id)}_APP`];
  if (explicit) return explicit;
  const app = [join(home, "Applications", name), join("/Applications", name)].find(existsSync);
  if (!app)
    throw new Error(`Missing ${name}; set LUMO_QA_${variable(id)}_APP to its installation.`);
  return app;
}

// A quoted bare command in cmd.exe can expand %~dp0 to the temporary project
// directory, breaking npm shims that load scripts relative to their own path.
function cliEntry(command, env) {
  if (process.platform !== "win32" || basename(command) !== command) return command;
  const path = env.PATH ?? env.Path ?? "";
  const extensions = extname(command)
    ? [""]
    : (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
        .split(delimiter)
        .filter((ext) => /^\.(exe|com|bat|cmd)$/i.test(ext));
  for (const raw of path.split(delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(dir)) continue;
    for (const ext of extensions) {
      const file = join(dir, command + ext);
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
  }
  return command;
}

export function vendorCommand(id, env = process.env, home = homedir()) {
  const defaults = {
    cline: ["cline", ["--acp"], "Cline.app", "Contents/MacOS/cline-cli"],
    hermes: ["hermes", ["acp"], "Hermes Agent.app", "Contents/Resources/agent-payload/bin/hermes"],
    omp: ["omp", ["acp"]],
    "kimi-code": ["kimi", ["acp"]],
    pi: ["pi-acp", []],
  };
  const spec = defaults[id];
  if (!spec) throw new Error(`Unknown CLI Agent: ${id}`);
  const override = env[`LUMO_QA_${id === "pi" ? "PI_ACP" : variable(id)}_COMMAND`];
  if (override) return [cliEntry(override, env), spec[1]];
  if (spec[2]) {
    try {
      const command = join(desktopApp(id, spec[2], env, home), spec[3]);
      if (existsSync(command)) return [command, spec[1]];
    } catch {
      /* A standalone CLI may still be on PATH. */
    }
  }
  if (id === "kimi-code") {
    const command = join(home, ".kimi-code/bin/kimi");
    if (existsSync(command)) return [command, spec[1]];
  }
  return [cliEntry(spec[0], env), spec[1]];
}
