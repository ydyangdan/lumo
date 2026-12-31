import assert from "node:assert/strict";
import spawn from "cross-spawn";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { closeQaAgent, vendorCommand } from "./lib/desktop-agent-qa.mjs";

const allowed = ["cline", "hermes", "omp", "kimi-code", "pi"];
if (process.argv.includes("--help")) {
  console.log(
    "Usage: node scripts/verify-desktop-agent-runtimes.mjs [" +
      allowed.join("|") +
      "]\nUses installed CLIs with an isolated localhost model fixture; no provider inference. Override LUMO_QA_<AGENT>_COMMAND and LUMO_DESKTOP_AGENT_EVAL_OUTPUT as needed.",
  );
  process.exit(0);
}
const selected = process.argv.slice(2).length ? process.argv.slice(2) : allowed;
for (const id of selected) assert.ok(allowed.includes(id), `unknown agent ${id}`);

// Actual vendor programs, temporary native configs, and a deterministic local
// model endpoint. This checks transport and persistence, not provider inference.
const output = resolve(
  process.env.LUMO_DESKTOP_AGENT_EVAL_OUTPUT || "work/qa/desktop-agent-evaluation",
);
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(tmpdir(), "lumo-desktop-agent-eval-"));
const fixtureKey = "lumo-local-evaluation-only";
const model = "gpt-4o-mini";
const records = [];
const requests = [];
const server = createServer(async (request, response) => {
  try {
    let raw = "";
    for await (const chunk of request) {
      raw += chunk;
      assert.ok(raw.length < 4 * 1024 * 1024, "fixture request too large");
    }
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          object: "list",
          data: [{ id: model, object: "model", owned_by: "lumo-evaluation" }],
        }),
      );
      return;
    }
    const body = JSON.parse(raw);
    const history = JSON.stringify(body.messages || body.input || []);
    const text = history.includes("LUMO_EVAL_TURN_1") ? "LUMO_EVAL_RESTORED" : "LUMO_EVAL_TURN_1";
    requests.push({
      path: request.url,
      model: body.model,
      credentialFromConfig: request.headers.authorization === `Bearer ${fixtureKey}`,
      containsPreviousReply: history.includes("LUMO_EVAL_TURN_1"),
      tools: (body.tools || []).map((tool) => tool.function?.name || tool.name),
    });
    const completion = {
      id: "chatcmpl-lumo-evaluation",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    };
    if (!body.stream) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(completion));
      return;
    }
    response.setHeader("content-type", "text/event-stream");
    for (const delta of [{ role: "assistant", content: text }, {}]) {
      const chunk = {
        ...completion,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: delta.content ? null : "stop" }],
      };
      response.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  } catch (error) {
    response.statusCode = 500;
    response.end(JSON.stringify({ error: { message: String(error) } }));
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}/v1`;
const environment = {
  ...process.env,
  NO_PROXY: "localhost,127.0.0.1",
  no_proxy: "localhost,127.0.0.1",
  DO_NOT_TRACK: "1",
  CLINE_TELEMETRY_DISABLED: "1",
  CI: "true",
};
for (const key of Object.keys(environment)) {
  if (/TOKEN|SECRET|PASSWORD|API_KEY/.test(key) || /^(ALL|HTTP|HTTPS)_PROXY$/i.test(key))
    delete environment[key];
}
delete environment.NODE_OPTIONS;
delete environment.ELECTRON_RUN_AS_NODE;

class Acp {
  constructor(command, args, env, cwd, log) {
    this.pending = new Map();
    this.notifications = [];
    this.next = 1;
    this.stderr = "";
    this.child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.log = log;
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-16000);
    });
    this.child.stdin.on("error", () => {});
    this.exited = new Promise((done) =>
      this.child.once("close", (code, signal) => {
        this.exit = { code, signal };
        done();
      }),
    );
    this.child.on("error", (error) => {
      this.error = error;
      for (const pending of this.pending.values()) pending.reject(error);
    });
    this.child.on("exit", () => {
      this.error ||= Error(`Agent exited: ${JSON.stringify(this.exit)}`);
      for (const pending of this.pending.values())
        pending.reject(
          Error(`Agent exited: ${JSON.stringify(this.exit)} ${this.stderr.slice(-1500)}`),
        );
    });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.method) {
        this.notifications.push(message);
        if (message.id !== undefined)
          this.send({
            jsonrpc: "2.0",
            id: message.id,
            result:
              message.method === "session/request_permission"
                ? { outcome: { outcome: "cancelled" } }
                : {},
          });
      } else if (this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) pending.reject(Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      }
    });
  }
  send(value) {
    this.child.stdin.write(JSON.stringify(value) + "\n");
  }
  rpc(method, params, deadline = 30000) {
    if (this.error) return Promise.reject(this.error);
    const id = this.next++;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(Error(`${method} timed out`));
      }, deadline);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveRequest(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectRequest(error);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }
  initialize() {
    return this.rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "lumo-desktop-agent-evaluation", version: "1" },
    });
  }
  async prompt(sessionId, text) {
    this.notifications = [];
    const result = await this.rpc(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text }] },
      45000,
    );
    const answer = this.notifications
      .filter((message) => message.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((message) => message.params.update.content?.text || "")
      .join("");
    return { result, answer };
  }
  async close() {
    await closeQaAgent(this.child, this.exited, 1500);
    this.lines.close();
    await writeFile(this.log, this.stderr);
  }
}

try {
  for (const id of selected) {
    const [command, args] = vendorCommand(id);
    const folder = join(root, id);
    const project = join(folder, "project");
    const config = join(folder, "config");
    await Promise.all([mkdir(project, { recursive: true }), mkdir(config, { recursive: true })]);
    const env = { ...environment };
    const record = {
      id,
      command,
      args,
      modelEndpoint: base,
      evidenceKind: "real-agent-local-model-fixture",
      cases: [],
      requests: [],
    };
    const check = (name, value, detail) => {
      record.cases.push({
        name,
        status: value ? "passed" : "failed",
        ...(detail ? { detail } : {}),
      });
      assert.ok(value, name);
    };
    let agent;
    const firstRequest = requests.length;
    try {
      if (id === "cline") {
        Object.assign(env, {
          CLINE_DIR: config,
          CLINE_DATA_DIR: join(folder, "data"),
          CLINE_HUB_DISCOVERY_PATH: join(folder, "hub.json"),
        });
        const setup = spawn(
          command,
          [
            "auth",
            "--provider",
            "openai-compatible",
            "--apikey",
            fixtureKey,
            "--modelid",
            model,
            "--baseurl",
            base,
            "--config",
            config,
          ],
          { cwd: project, env, stdio: "ignore", windowsHide: true },
        );
        const code = await new Promise((done, reject) => {
          setup.on("error", reject);
          setup.on("exit", done);
        });
        check("temporary-native-model-config", code === 0);
        // Cline 3 ACP only restores OAuth providers automatically; API-backed
        // accounts need these child-only values (also supplied by Lumo's launcher).
        Object.assign(env, {
          CLINE_PROVIDER: "openai-compatible",
          CLINE_API_KEY: fixtureKey,
          CLINE_MODEL: model,
        });
      } else if (id === "kimi-code") {
        env.KIMI_CODE_HOME = config;
        await writeFile(
          join(config, "config.toml"),
          `default_model = "fixture/${model}"\ntelemetry = false\nauto_session_title = false\ncloud_instructions = false\n[providers.fixture]\ntype = "openai"\nbase_url = "${base}"\napi_key = "${fixtureKey}"\n[models."fixture/${model}"]\nprovider = "fixture"\nmodel = "${model}"\nmax_context_size = 128000\ncapabilities = ["tool_use"]\n`,
        );
      } else if (id === "hermes") {
        env.HERMES_HOME = config;
        env.HERMES_RUNTIME_DIR = join(dirname(dirname(command)), "tools");
        env.PYTHONPYCACHEPREFIX = join(folder, "pycache");
        await writeFile(
          join(config, "config.yaml"),
          `model:\n  default: ${model}\n  provider: custom\n  base_url: ${base}\n  api_key: ${fixtureKey}\nagent:\n  max_turns: 2\n`,
        );
        await writeFile(
          join(config, ".env"),
          `OPENAI_API_KEY=${fixtureKey}\nOPENAI_BASE_URL=${base}\n`,
        );
      } else {
        env.PI_CODING_AGENT_DIR = config;
        if (id === "pi") {
          if (process.env.LUMO_QA_PI_COMMAND)
            env.PI_ACP_PI_COMMAND = process.env.LUMO_QA_PI_COMMAND;
          // A spread of process.env is case-sensitive even on Windows. Keep
          // the original Path key and don't prepend "." for a bare pi-acp.
          if (isAbsolute(command)) {
            const key =
              process.platform === "win32"
                ? (Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "Path")
                : "PATH";
            env[key] = [dirname(command), env[key]].filter(Boolean).join(delimiter);
          }
          await writeFile(
            join(config, "models.json"),
            JSON.stringify({
              providers: {
                fixture: {
                  baseUrl: base,
                  api: "openai-completions",
                  apiKey: fixtureKey,
                  models: [{ id: model, name: model, contextWindow: 128000, maxTokens: 1024 }],
                },
              },
            }),
          );
          await writeFile(
            join(config, "settings.json"),
            JSON.stringify({
              defaultProvider: "fixture",
              defaultModel: model,
              checkForUpdates: false,
            }),
          );
        } else {
          await writeFile(
            join(config, "models.yml"),
            `providers:\n  fixture:\n    baseUrl: ${base}\n    api: openai-completions\n    apiKey: ${fixtureKey}\n    models:\n      - id: ${model}\n        name: ${model}\n        contextWindow: 128000\n        maxTokens: 1024\n`,
          );
          await writeFile(join(config, "config.yml"), `modelRoles:\n  default: fixture/${model}\n`);
        }
      }
      agent = new Acp(command, args, env, project, join(output, `${id}-first-stderr.log`));
      const init = await agent.initialize();
      record.agentInfo = init.agentInfo;
      check("acp-v1-initialize", init.protocolVersion === 1);
      const session = await agent.rpc("session/new", { cwd: project, mcpServers: [] });
      record.sessionId = session.sessionId;
      check(
        "native-session-created",
        typeof session.sessionId === "string" && session.sessionId.length > 0,
      );
      if (id === "cline" && session.models?.currentModelId !== model) {
        // Cline's initial picker filters ids through its built-in catalog.
        // Select the fixture's custom id through the same ACP setter as Lumo.
        await agent.rpc("session/set_model", { sessionId: session.sessionId, modelId: model });
      }
      const first = await agent.prompt(
        session.sessionId,
        "Reply with the evaluation marker from the configured local model. Do not call tools.",
      );
      record.firstReply = first;
      check(
        "first-conversation",
        first.answer.includes("LUMO_EVAL_TURN_1") && first.result.stopReason === "end_turn",
      );
      check(
        "reused-saved-model-config",
        requests
          .slice(firstRequest)
          .some((request) => request.model === model && request.credentialFromConfig),
      );
      const firstPid = agent.child.pid;
      await agent.close();
      agent = undefined;
      check("supports-native-session-load", init.agentCapabilities?.loadSession === true);
      agent = new Acp(command, args, env, project, join(output, `${id}-restart-stderr.log`));
      await agent.initialize();
      check("new-agent-process", agent.child.pid !== firstPid);
      const loaded = await agent.rpc("session/load", {
        sessionId: session.sessionId,
        cwd: project,
        mcpServers: [],
      });
      check("same-session-restored", !loaded.sessionId || loaded.sessionId === session.sessionId);
      if (id === "cline" && loaded.models?.currentModelId !== model) {
        await agent.rpc("session/set_model", { sessionId: session.sessionId, modelId: model });
      }
      const next = await agent.prompt(
        session.sessionId,
        "Continue this existing evaluation conversation. Do not call tools.",
      );
      record.resumedReply = next;
      check(
        "history-survives-process-restart",
        next.answer.includes("LUMO_EVAL_RESTORED") && next.result.stopReason === "end_turn",
      );
      record.status = "passed";
    } catch (error) {
      record.status = "failed";
      record.error = String(error.stack || error);
      if (agent) record.stderrTail = agent.stderr.slice(-2000);
    } finally {
      if (agent) await agent.close();
      record.requests = requests.slice(firstRequest);
      records.push(record);
      await writeFile(join(output, `${id}-result.json`), JSON.stringify(record, null, 2) + "\n");
      console.log(
        `${record.status.toUpperCase()} ${id}: ${record.cases.filter((item) => item.status === "passed").length} checks${record.error ? `; ${record.error.split("\n")[0]}` : ""}`,
      );
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await writeFile(
    join(output, "vendor-results.json"),
    JSON.stringify(
      { root, modelFixture: true, liveProviderInference: "not-run", records },
      null,
      2,
    ) + "\n",
  );
}
if (records.some((record) => record.status !== "passed")) process.exitCode = 1;
