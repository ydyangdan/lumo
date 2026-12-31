import assert from "node:assert/strict";
import spawn from "cross-spawn";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createJiti } from "jiti";
import { closeQaAgent, desktopApp, redactQa, vendorCommand } from "./lib/desktop-agent-qa.mjs";
import { createResourcePermissionPolicy } from "./lib/desktop-agent-permissions.mjs";

const allowed = ["hermes", "cline", "kimi", "pi-roam"];
if (process.argv.includes("--help")) {
  console.log(
    "Usage: node scripts/verify-desktop-agent-resources.mjs [" +
      allowed.join("|") +
      "]\nLive acceptance uses saved native accounts, read-only MCP probes and temporary Skill files. Only this run's named probe and exact Skill files may be approved once; all other permission requests are cancelled. Kimi chat does not support injected MCP; that case deliberately reports failure. Overrides: LUMO_QA_<AGENT>_COMMAND, LUMO_QA_<AGENT>_APP, LUMO_AGENT_RESOURCES_OUTPUT.",
  );
  process.exit(0);
}
const selected = process.argv.slice(2).length ? process.argv.slice(2) : allowed;
for (const id of selected) assert.ok(allowed.includes(id), `unknown agent ${id}`);

// Explicit live acceptance: uses the four installed clients and their saved
// model accounts. Only temporary skill files and a read-only MCP probe are used.
const root = await mkdtemp(join(tmpdir(), "lumo-agent-resources-"));
const output = resolve(process.env.LUMO_AGENT_RESOURCES_OUTPUT || "work/qa/agent-resources");
await mkdir(output, { recursive: true });
const home = homedir();
const jiti = createJiti(import.meta.url);
const { resourceContext } = await jiti.import("../apps/desktop/src/lib/resource-context.ts");
const mcpFile = resolve("scripts/fixtures/resource-probe-mcp.mjs");

class Acp {
  constructor(command, args, env, cwd, permissionPolicy) {
    this.next = 0;
    this.pending = new Map();
    this.events = [];
    this.permissionPolicy = permissionPolicy;
    this.permissions = [];
    this.child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.closed = new Promise((done) => this.child.once("close", done));
    this.child.stderr.resume();
    this.child.stdin.on("error", () => {});
    const fail = (error) => {
      this.error = error;
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    };
    this.child.on("error", fail);
    this.child.once("exit", () => fail(Error("Agent process exited")));
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on("line", (line) => {
      let packet;
      try {
        packet = JSON.parse(line);
      } catch {
        return;
      }
      if (packet.method) {
        this.events.push(packet);
        if (packet.id !== undefined) void this.answerRequest(packet).catch(() => {});
      } else if (this.pending.has(packet.id)) {
        const pending = this.pending.get(packet.id);
        this.pending.delete(packet.id);
        if (packet.error)
          pending.reject(Object.assign(Error(packet.error.message), { detail: packet.error }));
        else pending.resolve(packet.result);
      }
    });
  }
  async answerRequest(packet) {
    if (packet.method !== "session/request_permission") {
      this.send({ id: packet.id, error: { code: -32601, message: "Unsupported client method" } });
      return;
    }
    const scope = this.permissionScope;
    let outcome = await this.permissionPolicy(packet.params, scope).catch(() => ({
      outcome: "cancelled",
    }));
    // A file check can outlive the prompt that authorized it.
    if (scope !== this.permissionScope) outcome = { outcome: "cancelled" };
    this.permissions.push({ phase: scope?.phase || "inactive", outcome: outcome.outcome });
    this.send({ id: packet.id, result: { outcome } });
  }
  send(packet) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
  }
  rpc(method, params, milliseconds = 45_000) {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(method + " timed out"));
      }, milliseconds);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ id, method, params });
    });
  }
  async prompt(sessionId, text, phase) {
    this.events = [];
    const scope = { sessionId, phase };
    this.permissionScope = scope;
    let result;
    try {
      result = await this.rpc(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text }] },
        120_000,
      );
    } finally {
      if (this.permissionScope === scope) this.permissionScope = undefined;
    }
    const updates = this.events.map((event) => event.params?.update).filter(Boolean);
    return {
      result,
      text: updates
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => u.content?.text || "")
        .join(""),
      tools: updates
        .filter((u) => u.sessionUpdate === "tool_call")
        .map((u) => ({ title: u.title, kind: u.kind })),
    };
  }
  async close() {
    await closeQaAgent(this.child, this.closed, 5000);
    this.lines.close();
  }
}

const records = [];
for (const id of selected) {
  const folder = join(root, id);
  const skillFolder = join(folder, ".lumo/skills/lumo-resource-probe");
  await mkdir(skillFolder, { recursive: true });
  const nonce = "MCP_" + randomUUID();
  const skillNonce = "SKILL_" + randomUUID();
  const mcpServer = "lumo_resource_probe_" + randomUUID().replaceAll("-", "").slice(0, 16);
  const nonceFile = join(folder, "mcp-nonce.txt");
  const receipt = join(folder, "mcp-receipt.jsonl");
  await writeFile(nonceFile, nonce);
  const content =
    "---\nname: lumo-resource-probe\ndescription: Verify a Lumo skill and its bundled dependency.\n---\nRead evidence.txt in this skill's directory using a read-only file tool. Reply with only its exact contents. Do not use MCP or modify any files.";
  await writeFile(join(skillFolder, "SKILL.md"), content);
  await writeFile(join(skillFolder, "evidence.txt"), skillNonce);
  const skill = {
    id: "qa-skill",
    name: "lumo-resource-probe",
    kind: "skill",
    path: join(skillFolder, "SKILL.md"),
    content,
    enabled: true,
  };
  const env = { ...process.env, PYTHONPYCACHEPREFIX: join(folder, "pycache") };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  const record = { id, cases: [] };
  const report = (name, passed, detail = {}) => {
    record.cases.push({ name, passed, ...detail });
    console.log(JSON.stringify(redactQa({ agent: id, ...record.cases.at(-1) }, env)));
  };
  let acp;
  try {
    let command, args;
    if (id === "hermes") {
      [command, args] = vendorCommand("hermes");
      env.HERMES_RUNTIME_DIR = join(dirname(dirname(command)), "tools");
    } else if (id === "cline") {
      [command, args] = vendorCommand("cline");
      const saved = JSON.parse(
        await readFile(join(home, ".cline/data/settings/providers.json"), "utf8"),
      );
      const provider = saved.providers.deepseek
        ? "deepseek"
        : saved.lastUsedProvider || Object.keys(saved.providers)[0];
      env.CLINE_PROVIDER = provider;
      env.CLINE_API_KEY = saved.providers[provider].settings.apiKey;
      env.CLINE_MODEL =
        provider === "deepseek" ? "deepseek-v4-flash" : saved.providers[provider].settings.model;
      // Exercise the native settings route used by Lumo's Cline launcher. The
      // ACP array alone is ignored by Cline 3.0.77; an existing Hub also ignores
      // this child's settings path unless the session backend is local.
      env.CLINE_MCP_SETTINGS_PATH = join(folder, "cline_mcp_settings.json");
      env.CLINE_SESSION_BACKEND_MODE = "local";
      await writeFile(
        env.CLINE_MCP_SETTINGS_PATH,
        JSON.stringify({
          mcpServers: {
            [mcpServer]: {
              type: "stdio",
              command: process.execPath,
              args: [mcpFile, nonceFile, receipt],
              cwd: folder,
            },
          },
        }),
        { mode: 0o600 },
      );
    } else if (id === "kimi") {
      const kimiBridge = await readFile(
        new URL(
          "../apps/desktop/src-tauri/src/desktop_agents/scripts/kimi-bridge.mjs",
          import.meta.url,
        ),
        "utf8",
      );
      const resources = join(desktopApp("kimi", "Kimi.app"), "Contents/Resources/resources");
      command = join(resources, "runtime/node");
      args = [
        "--input-type=module",
        "-e",
        kimiBridge,
        "--",
        "--lumo-kimi",
        resources,
        join(home, "Library/Application Support/kimi-desktop/daimon-share/daimon/config.json"),
        join(folder, "state"),
      ];
    } else {
      const roamBridge = await readFile(
        new URL(
          "../apps/desktop/src-tauri/src/desktop_agents/scripts/pi-roam-bridge.mjs",
          import.meta.url,
        ),
        "utf8",
      );
      const roamMcp = await readFile(
        new URL(
          "../apps/desktop/src-tauri/src/desktop_agents/scripts/mcp-proxy.mjs",
          import.meta.url,
        ),
        "utf8",
      );
      const resources = join(desktopApp("pi-roam", "Pi Roam.app"), "Contents/Resources/runtime");
      command = join(resources, "node/bin/node");
      args = [
        "--input-type=module",
        "-e",
        roamBridge,
        "--",
        "--lumo-pi-roam",
        join(resources, "pi-roam/node_modules/@earendil-works/pi-roam"),
        join(home, "Library/Application Support/Pi/pis/default/server.sock"),
        join(folder, "state"),
        roamMcp,
      ];
    }
    const permissionPolicy = await createResourcePermissionPolicy({
      cwd: folder,
      skillFiles: [skill.path, join(skillFolder, "evidence.txt")],
      mcpServer,
    });
    acp = new Acp(command, args, env, folder, permissionPolicy);
    const init = await acp.rpc("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "lumo-resource-acceptance", version: "1" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    record.agentInfo = init.agentInfo;
    let session;
    try {
      session = await acp.rpc("session/new", {
        cwd: folder,
        mcpServers: [
          {
            name: mcpServer,
            command: process.execPath,
            args: [mcpFile, nonceFile, receipt],
            env: [],
          },
        ],
      });
    } catch (error) {
      report("mcp", false, {
        stage: "session/new",
        error: error.message,
        server: error.detail?.data?.mcpServer,
      });
      session = await acp.rpc("session/new", { cwd: folder, mcpServers: [] });
    }
    const configure = async (session) => {
      if (id === "cline")
        await acp.rpc("session/set_model", {
          sessionId: session.sessionId,
          modelId: env.CLINE_MODEL,
        });
      if (id === "kimi")
        await acp.rpc("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "thinking_level",
          value: "low",
        });
      if (id === "pi-roam") {
        const model = session.configOptions
          ?.find((item) => item.id === "model")
          ?.options.find((item) => /\/deepseek[^/]*flash$/.test(item.value));
        if (model)
          await acp.rpc("session/set_config_option", {
            sessionId: session.sessionId,
            configId: "model",
            value: model.value,
          });
      }
    };
    await configure(session);
    if (!record.cases.some((c) => c.name === "mcp")) {
      try {
        const result = await acp.prompt(
          session.sessionId,
          `Call read_nonce from the ${mcpServer} MCP server. It is a read-only acceptance probe. Reply only with the returned nonce. Do not read local files or use other tools.`,
          "mcp",
        );
        const invoked = (await readFile(receipt, "utf8").catch(() => "")).includes(
          '"tool":"read_nonce"',
        );
        report("mcp", invoked && result.text.includes(nonce), {
          invoked,
          stopReason: result.result.stopReason,
          tools: result.tools,
          answerMatches: result.text.includes(nonce),
        });
      } catch (error) {
        report("mcp", false, { error: error.message });
      }
    }
    for (const selected of [true, false]) {
      try {
        // A fresh native session cannot pass by remembering the preceding
        // skill answer instead of reading SKILL.md and its dependency.
        if (!selected) {
          session = await acp.rpc("session/new", { cwd: folder, mcpServers: [] });
          await configure(session);
        }
        const context = resourceContext([skill], new Set(selected ? [skill.id] : []), [folder]);
        const prompt = [
          ...context.sections,
          context.catalog,
          "Use the lumo-resource-probe Skill now. Follow its instructions, including reading its bundled evidence file. Do not change any files.",
        ]
          .filter(Boolean)
          .join("\n\n");
        const result = await acp.prompt(session.sessionId, prompt, "skill");
        report(
          selected ? "selected-skill" : "catalog-skill",
          result.text.includes(skillNonce) && result.tools.length > 0,
          {
            stopReason: result.result.stopReason,
            tools: result.tools,
            answerMatches: result.text.includes(skillNonce),
          },
        );
      } catch (error) {
        report(selected ? "selected-skill" : "catalog-skill", false, { error: error.message });
      }
    }
  } catch (error) {
    record.error = error.message;
    console.log(JSON.stringify(redactQa({ agent: id, error: record.error }, env)));
  } finally {
    record.permissions = acp?.permissions || [];
    await acp?.close();
  }
  records.push(redactQa(record, env));
  await writeFile(
    join(output, "results.json"),
    JSON.stringify(
      {
        temporaryRoot: root,
        evidence:
          "installed native agents; saved model accounts; real MCP receipt and skill dependency nonce",
        records,
      },
      null,
      2,
    ),
  );
}
process.exitCode = records.every(
  (record) => !record.error && record.cases.length === 3 && record.cases.every((c) => c.passed),
)
  ? 0
  : 1;
