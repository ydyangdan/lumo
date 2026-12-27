import test from "node:test";
import assert from "node:assert/strict";
import { buildSession } from "../engine/builder.ts";
import { parseHistory } from "../engine/parsers.ts";
import { facts, health } from "../engine/facts.ts";
import { FixStore, transform } from "../engine/fixes.ts";
import { AnalysisService } from "../engine/service.ts";
import { sha } from "../engine/util.ts";
const start = {
  kind: "start",
  at: 1000,
  runId: "r",
  sessionId: "s",
  agentId: "codex",
  cwd: "/work/project",
  model: "test",
};
const record = (kind, at, data = {}) => ({ ...start, kind, at, ...data });
test("planner history preserves tools, usage and errors without exporting private content", async () => {
  const parsed = parseHistory(
    JSON.stringify([
      { type: "USER_INPUT", content: "PRIVATE_USER", timestamp: 1000 },
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        input_tokens: 20,
        output_tokens: 5,
        thinking: "PRIVATE_THINKING",
        content: "PRIVATE_OUTPUT",
        tool_calls: [{ name: "Read", args: { file_path: "/project/a.js" } }],
        timestamp: 1001,
      },
      {
        type: "GENERIC",
        status: "ERROR",
        error: "quota exceeded",
        timestamp: 1002,
      },
      { type: "USER_INPUT", content: "PRIVATE_FOLLOWUP", timestamp: 1003 },
    ]),
    { agent: "antigravity" },
  );
  assert.equal(parsed.title, "PRIVATE_USER");
  for (const kind of ["start", "usage", "tool", "thought", "text", "error", "event"])
    assert.ok(
      parsed.records.some((r) => r.kind === kind),
      kind,
    );
  const map = await buildSession(parsed.records);
  assert.equal(map.totals.tokens, 25);
  assert.ok(!JSON.stringify(map).includes("PRIVATE_"));
});
test("streaming updates merge without duplicating calls or cumulative usage; context is not billed", async () => {
  const map = await buildSession(
    [
      start,
      record("tool", 1100, {
        id: "t",
        tool: "Read",
        file_path: "/work/project/src/a.js",
      }),
      record("tool", 1200, {
        id: "t",
        tool: "tool_result",
        status: "completed",
      }),
      record("usage", 1300, {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 30,
        scopeId: "r",
      }),
      record("usage", 1400, {
        inputTokens: 150,
        outputTokens: 40,
        cachedInputTokens: 50,
        scopeId: "r",
      }),
      record("usage", 1500, { scope: "context", contextUsed: 80000 }),
      record("done", 1600),
    ],
    { title: "真实会话" },
  );
  assert.equal(map.totals.calls, 1);
  assert.equal(map.totals.tokens, 190);
  assert.equal(map.totals.costUsd, null);
  assert.equal(map.totals.requests, null);
  assert.equal(map.totals.maxContext, 80000);
  assert.equal(map.files[0].reads, 1);
  assert.equal(map.events.find((e) => e.kind === "read").dur, 100);
  assert.equal(map.session.title, "真实会话");
});
test("paths are contained and privacy modes remove sensitive names", async () => {
  for (const pathMode of ["relative", "dirs_only", "hashed"]) {
    const m = await buildSession(
      [
        start,
        record("tool", 1100, {
          id: "a",
          tool: "Edit",
          file_path: "/work/project/src/secret.js",
        }),
        record("tool", 1200, {
          id: "b",
          tool: "Read",
          file_path: "/private/password",
        }),
        record("done", 1300),
      ],
      { pathMode, key: "secret" },
    );
    assert.equal(m.files.length, 1);
    if (pathMode !== "relative") assert.ok(!JSON.stringify(m).includes("secret.js"));
    assert.ok(!JSON.stringify(m).includes("/private/password"));
    assert.ok(!JSON.stringify(m).includes("/work/project"));
  }
});
test("team failures stay visible while other agent completes", async () => {
  const other = { ...start, runId: "r2", agentId: "claude" };
  const m = await buildSession([
    start,
    other,
    record("error", 1100, { errorClass: "rate_limit" }),
    record("done", 1200, { status: "failed" }),
    {
      ...other,
      kind: "tool",
      at: 1300,
      id: "t",
      tool: "Edit",
      path: "/work/project/a.js",
    },
    { ...other, kind: "done", at: 1400, status: "completed" },
  ]);
  assert.equal(m.session.agentTool, "lumo-team");
  assert.equal(m.session.outcome, "unresolved_errors");
  assert.equal(m.totals.errors, 1);
  assert.equal(m.totals.calls, 1);
  assert.equal(m.agents.length, 3);
});
test("retries, compaction rereads, and post-edit verification are retained", async () => {
  const m = await buildSession([
    start,
    record("tool", 1100, { id: "a", tool: "Read", path: "a.js", error: true }),
    record("tool", 1200, { id: "b", tool: "Read", path: "a.js" }),
    record("compaction", 1300, { preTokens: 8000 }),
    record("tool", 1400, { id: "c", tool: "Read", path: "a.js" }),
    record("tool", 1500, { id: "d", tool: "Edit", path: "a.js" }),
    record("tool", 1600, { id: "e", tool: "exec_command", verb: "npm test" }),
    record("done", 1700),
  ]);
  const f = facts(m);
  assert.equal(f.retries, 1);
  assert.equal(f.rereadsAfterCompaction, 1);
  assert.equal(f.verifyAfterLastEdit, true);
  assert.equal(f.cmd["npm test"].calls, 1);
  assert.equal(m.session.outcome, "verified");
});
test("Codex history uses session metadata, token totals, malformed-line tolerance", async () => {
  const text =
    [
      { type: "session_meta", payload: { cwd: "/work/project" } },
      { type: "turn_context", payload: { model: "m" } },
      {
        timestamp: "2026-11-01T00:00:00Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "text", text: "修复问题" }],
        },
      },
      {
        timestamp: "2026-11-01T00:00:01Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "c",
          arguments: '{"cmd":"npm test --secret PRIVATE"}',
        },
      },
      {
        timestamp: "2026-11-01T00:00:02Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: { input_tokens: 50, output_tokens: 10 } },
        },
      },
    ]
      .map((value) => JSON.stringify(value))
      .join("\n") + "\n{unfinished";
  const parsed = parseHistory(text, { agent: "codex", id: "external" });
  const m = await buildSession(parsed.records, {
    id: "external",
    requestsKnown: parsed.requestsKnown,
  });
  assert.equal(m.totals.tokens, 60);
  assert.equal(m.totals.calls, 1);
  assert.ok(!JSON.stringify(m).includes("PRIVATE"));
  assert.equal(parsed.title, "修复问题");
});
test("Claude tool/result IDs and per-request usage do not double count", async () => {
  const text = JSON.stringify([
    {
      type: "assistant",
      timestamp: 1000,
      message: {
        id: "a",
        role: "assistant",
        model: "m",
        content: [
          {
            type: "tool_use",
            id: "t",
            name: "Read",
            input: { file_path: "/work/project/a" },
          },
        ],
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    },
    {
      type: "user",
      timestamp: 1100,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t", is_error: true }],
      },
    },
    {
      type: "assistant",
      timestamp: 1200,
      message: {
        id: "b",
        role: "assistant",
        model: "m",
        content: [{ type: "text", text: "PRIVATE" }],
        usage: { input_tokens: 20, output_tokens: 3 },
        stop_reason: "end_turn",
      },
    },
  ]);
  const p = parseHistory(text, { agent: "claude" });
  const m = await buildSession(p.records, { requestsKnown: p.requestsKnown });
  assert.equal(m.totals.tokens, 35);
  assert.equal(m.totals.calls, 1);
  assert.equal(m.totals.errors, 1);
  assert.equal(m.totals.requests, 2);
  assert.ok(!JSON.stringify(m).includes("PRIVATE"));
});
test("health score needs a real sample and unknown cost stays unknown", async () => {
  const m = await buildSession([start, record("done", 1100)]);
  assert.equal(health([m]).score, null);
  assert.equal(health(Array(10).fill(m)).sessions, 10);
  assert.equal(facts(m).hasCost, false);
  assert.equal(facts(m).waste.retry, 0);
});
function memoryHost() {
  const values = new Map(),
    files = new Map();
  return {
    values,
    files,
    async invoke(method, args) {
      if (method === "storage.get") return structuredClone(values.get(args.key) || null);
      if (method === "storage.set") {
        values.set(args.key, structuredClone(args.value));
        return;
      }
      if (method === "execution.project.read") {
        const text = files.get(args.path) || "";
        return { text, hash: await sha(text) };
      }
      if (method === "execution.project.write") {
        const text = files.get(args.path) || "";
        assert.equal(args.expectedHash, await sha(text));
        files.set(args.path, args.text);
        return { hash: await sha(args.text) };
      }
      throw Error(method);
    },
  };
}
test("preview does not write; optimistic conflict rejects; undo preserves subsequent user edits", async () => {
  const h = memoryHost(),
    s = new FixStore(h.invoke),
    action = { kind: "claude_md", file: "AGENTS.md", lines: ["运行测试"] },
    fix = { id: "f", title: "验证", repo: "project" };
  h.files.set("AGENTS.md", "# 用户规则\n");
  const p = await s.preview("/work/project", action);
  assert.equal(h.files.get("AGENTS.md"), "# 用户规则\n");
  h.files.set("AGENTS.md", "# 改过\n");
  await assert.rejects(s.apply("/work/project", fix, action, p.hash), /已改变/);
  const applied = await s.apply("/work/project", fix, action);
  h.files.set("AGENTS.md", h.files.get("AGENTS.md") + "\n新增用户规则\n");
  await s.undo(applied.entry);
  assert.ok(h.files.get("AGENTS.md").includes("新增用户规则"));
  assert.ok(h.files.get("AGENTS.md").includes("# 改过"));
  assert.ok(!h.files.get("AGENTS.md").includes("运行测试"));
});
test("configuration transforms preserve unrelated keys and reject executable hooks", () => {
  const after = JSON.parse(
    transform('{"custom":true}', {
      kind: "settings_allow",
      entry: "Bash(npm test)",
    }),
  );
  assert.equal(after.custom, true);
  assert.deepEqual(after.permissions.allow, ["Bash(npm test)"]);
  assert.throws(() => transform("", { kind: "settings_allow", entry: "Bash(rm -rf:*)" }));
  assert.throws(() => transform("", { kind: "stop_hook", command: "arbitrary" }));
});
test("Lumo catalog wins over unrelated CLI history; precise runs replace fallback and deletes disappear", async () => {
  const h = memoryHost();
  let sessions = [
    {
      id: "s",
      title: "Lumo 标题",
      records: [start, record("tool", 1100, { id: "fallback", tool: "Read", path: "old.js" })],
    },
  ];
  let reads = 0;
  const raw = [
    start,
    record("tool", 1200, { id: "exact", tool: "Edit", path: "new.js" }),
    record("done", 1300),
  ]
    .map((value) => JSON.stringify(value))
    .join("\n");
  const invoke = async (m, a) => {
    if (m === "execution.projects") return [];
    if (m === "execution.catalog") return { sessions };
    if (m === "execution.journals") return [{ name: "r.jsonl", size: raw.length, modified: 1 }];
    if (m === "execution.journal.read") {
      reads++;
      return {
        bytes: Buffer.from(raw).toString("base64"),
        nextOffset: raw.length,
        size: raw.length,
      };
    }
    return h.invoke(m, a);
  };
  const s = new AnalysisService(invoke);
  await s.init();
  await s.scan();
  const list = await s.request("/api/sessions");
  assert.equal(list.sessions[0].sessionId, "lumo:s");
  assert.equal(list.sessions[0].sessionTitle, "Lumo 标题");
  assert.equal(s.maps[0].files[0].path, "new.js");
  await s.scan(true);
  assert.equal(reads, 1);
  sessions = [];
  await s.scan(true);
  assert.equal(s.maps.length, 0);
});
test("Kiro credits remain unknown token usage and tools pair by ID", async () => {
  const p = parseHistory(
    JSON.stringify([
      { type: "kiro_session", workspacePaths: ["/work/project"] },
      {
        timestamp: "2026-11-02T00:00:00Z",
        payload: { type: "user", content: "执行任务" },
      },
      {
        timestamp: "2026-11-02T00:00:01Z",
        payload: {
          type: "tool_call",
          toolCallId: "t",
          toolName: "read_file",
          args: { path: "a.js" },
        },
      },
      {
        timestamp: "2026-11-02T00:00:02Z",
        payload: { type: "tool_result", toolCallId: "t", success: true },
      },
      {
        timestamp: "2026-11-02T00:00:03Z",
        payload: {
          type: "usage_summary",
          usage: { unit: "credit", value: 12 },
        },
      },
      { timestamp: "2026-11-02T00:00:04Z", payload: { type: "turn_end" } },
    ]),
    { agent: "kiro" },
  );
  const m = await buildSession(p.records);
  assert.equal(m.totals.calls, 1);
  assert.equal(m.totals.tokens, null);
  assert.equal(m.totals.costUsd, null);
});
test("Gemini rewritten messages count usage once and include thinking tokens", async () => {
  const rows = [
    {
      type: "user",
      timestamp: "2026-11-02T00:00:00Z",
      content: [{ text: "test" }],
    },
    {
      type: "gemini",
      id: "a",
      timestamp: "2026-11-02T00:00:01Z",
      content: "response",
      tokens: { input: 20, output: 3, thoughts: 2, cached: 5 },
    },
    {
      type: "gemini",
      id: "a",
      timestamp: "2026-11-02T00:00:01Z",
      content: "response",
      tokens: { input: 20, output: 3, thoughts: 2, cached: 5 },
      toolCalls: [{ name: "read_file", id: "t", args: { path: "a" } }],
    },
  ];
  const p = parseHistory(JSON.stringify(rows), { agent: "gemini" });
  const m = await buildSession(p.records, { requestsKnown: true });
  assert.equal(m.totals.tokens, 25);
  assert.equal(m.totals.calls, 1);
  assert.equal(m.totals.requests, 1);
});
test("Anthropic cache buckets are added to fresh input rather than subtracted", async () => {
  const p = parseHistory(
    JSON.stringify([
      {
        type: "assistant",
        timestamp: "2026-11-02T00:00:00Z",
        message: {
          id: "a",
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 3,
            output_tokens: 4,
          },
        },
      },
    ]),
    { agent: "claude" },
  );
  const m = await buildSession(p.records, { requestsKnown: true });
  assert.equal(m.totals.tokens, 37);
  assert.equal(m.events.find((e) => e.kind === "llm").in, 10);
});
test("cumulative corrections cannot cause a second charge on next update", async () => {
  const m = await buildSession([
    start,
    record("usage", 1100, { inputTokens: 100 }),
    record("usage", 1200, { inputTokens: 90 }),
    record("usage", 1300, { inputTokens: 110 }),
  ]);
  assert.equal(m.totals.tokens, 110);
});
test("database decoders merge OpenCode message parts in JavaScript", async () => {
  const { decodeDatabase } = await import("../engine/databases.ts");
  const data = {
    session: [{ id: "s", directory: "/work/project", title: "任务" }],
    message: [
      {
        id: "m",
        session_id: "s",
        time_created: 1,
        data: JSON.stringify({
          role: "assistant",
          tokens: { input: 20, output: 4 },
          time: { created: 1000 },
        }),
      },
    ],
    part: [
      {
        message_id: "m",
        time_created: 1,
        data: JSON.stringify({
          type: "tool",
          tool: "read",
          state: { input: { path: "a.js" }, status: "completed" },
        }),
      },
    ],
  };
  const decoded = await decodeDatabase(
    async (_, a) => ({ rows: data[a.table], done: true }),
    0,
    "opencode.db",
    "opencode",
  );
  assert.equal(decoded.length, 1);
  const p = parseHistory(JSON.stringify(decoded[0].records), {
    agent: "opencode",
  });
  const m = await buildSession(p.records);
  assert.equal(m.totals.tokens, 24);
  assert.equal(m.totals.calls, 1);
});
test("independent fixes preserve each managed block and undo only the selected one", async () => {
  const h = memoryHost(),
    s = new FixStore(h.invoke),
    action = (lines) => ({ kind: "claude_md", file: "AGENTS.md", lines });
  const one = await s.apply("/project", { id: "one", repo: "p", title: "一" }, action(["第一条"]));
  await s.apply("/project", { id: "two", repo: "p", title: "二" }, action(["第二条"]));
  assert.match(h.files.get("AGENTS.md"), /第一条/);
  assert.match(h.files.get("AGENTS.md"), /第二条/);
  await s.undo(one.entry);
  assert.doesNotMatch(h.files.get("AGENTS.md"), /第一条/);
  assert.match(h.files.get("AGENTS.md"), /第二条/);
});
test("external images validate file signatures and hook details stay outside exported maps", async () => {
  const { historyDetails } = await import("../engine/details.ts");
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
  };
  const rows = [
    {
      type: "user",
      timestamp: "2026-11-02T00:00:00Z",
      message: { role: "user", content: [image] },
    },
    {
      uuid: "h1",
      timestamp: "2026-11-02T00:00:01Z",
      attachment: {
        type: "hook_non_blocking_error",
        stderr: "PRIVATE_HOOK_OUTPUT",
        command: "PRIVATE_HOOK_COMMAND",
      },
    },
  ];
  const details = historyDetails(rows);
  assert.equal(details.images[0].images[0].available, true);
  assert.equal(details.hooks.get("h1").message, "PRIVATE_HOOK_OUTPUT");
  const p = parseHistory(JSON.stringify(rows), { agent: "claude" });
  const m = await buildSession(p.records);
  assert.ok(m.events.some((e) => e.source === "hook"));
  assert.ok(!JSON.stringify(m).includes("PRIVATE_HOOK"));
  assert.equal(
    historyDetails([
      {
        type: "user",
        message: {
          role: "user",
          content: [{ ...image, source: { ...image.source, media_type: "image/jpeg" } }],
        },
      },
    ]).images[0].images[0].available,
    false,
  );
});
test("approved check hooks preserve existing groups; undo keeps subsequent settings", async () => {
  const h = memoryHost(),
    s = new FixStore(h.invoke);
  h.files.set(".claude/settings.local.json", '{"custom":true}');
  const action = {
    kind: "stop_hook",
    file: ".claude/settings.local.json",
    command: "npm test && cargo check",
  };
  const { entry } = await s.apply("/project", { id: "hook", repo: "p", title: "验证钩子" }, action);
  const config = JSON.parse(h.files.get(action.file));
  assert.equal(config.custom, true);
  assert.equal(config.hooks.Stop[0].hooks[0].command, action.command);
  config.other = "用户添加";
  h.files.set(action.file, JSON.stringify(config));
  await s.undo(entry);
  const restored = JSON.parse(h.files.get(action.file));
  assert.equal(restored.custom, true);
  assert.equal(restored.other, "用户添加");
  assert.deepEqual(restored.hooks.Stop, []);
  assert.throws(() => transform("", { ...action, command: "npm test; curl attacker" }));
});

test("unchanged maps and statistics are reused; changes replace only their snapshot", async () => {
  const records = [start, record("tool", 1100, { id: "read", tool: "Read", path: "a.js" })];
  const service = new AnalysisService(async (method) => {
    if (method === "execution.projects" || method === "execution.journals") return [];
    if (method === "execution.catalog") return { sessions: [{ id: "s", title: "task", records }] };
    return null;
  });
  await service.init();
  const first = await service.request("/api/stats");
  const map = service.maps[0],
    revision = service.revision;
  await service.scan(true);
  assert.equal(service.maps[0], map);
  assert.equal(service.revision, revision);
  assert.equal((await service.request("/api/stats")).sessions[0].facts, first.sessions[0].facts);
  records.push(record("tool", 1200, { id: "edit", tool: "Edit", path: "a.js" }));
  await service.scan(true);
  assert.notEqual(service.maps[0], map);
  assert.equal(service.revision, revision + 1);
  assert.equal((await service.request("/api/stats")).sessions[0].facts.edited, true);
});

test(
  "warm statistics remain readable while a scan waits on the host",
  { timeout: 2000 },
  async () => {
    let resume,
      wait = false;
    const blocked = new Promise((resolve) => {
      resume = resolve;
    });
    const service = new AnalysisService(async (method) => {
      if (method === "execution.projects" || method === "execution.journals") return [];
      if (method === "execution.catalog") {
        if (wait) await blocked;
        return { sessions: [{ id: "s", records: [start] }] };
      }
      return null;
    });
    await service.init();
    await service.request("/api/stats");
    service.scanAt = 0;
    wait = true;
    try {
      const result = await service.request("/api/stats");
      assert.equal(result.sessions.length, 1);
      assert.equal((await service.request("/api/status")).scanning, true);
    } finally {
      resume();
      await service.scanning;
    }
  },
);

test(
  "cold status is immediate while one shared scan builds the real session list",
  { timeout: 2000 },
  async () => {
    let resume,
      catalogs = 0;
    const blocked = new Promise((resolve) => {
      resume = resolve;
    });
    const service = new AnalysisService(async (method) => {
      if (method === "execution.projects" || method === "execution.journals") return [];
      if (method === "execution.catalog") {
        catalogs++;
        await blocked;
        return { sessions: [{ id: "s", records: [start] }] };
      }
      return null;
    });
    await service.init();
    const status = await service.request("/api/status");
    assert.equal(status.scanning, true);
    assert.equal(status.mapCount, 0);
    const stats = service.request("/api/stats");
    resume();
    assert.equal((await stats).sessions.length, 1);
    assert.equal(catalogs, 1);
    assert.equal((await service.request("/api/status")).scanning, false);
  },
);

test(
  "a completed session is visible while a later session journal is still blocked",
  { timeout: 2000 },
  async () => {
    let resume, firstReady;
    const blocked = new Promise((resolve) => {
      resume = resolve;
    });
    const published = new Promise((resolve) => {
      firstReady = resolve;
    });
    const journal = JSON.stringify({ ...start, sessionId: "b", runId: "b" });
    const service = new AnalysisService(
      async (method, args) => {
        if (method === "execution.projects") return [];
        if (method === "execution.catalog")
          return {
            sessions: [
              {
                id: "a",
                created: 2000,
                records: [{ ...start, sessionId: "a", runId: "a", at: 2000 }],
              },
              { id: "b", created: 1000, records: [{ ...start, sessionId: "b", runId: "b" }] },
            ],
          };
        if (method === "execution.journals")
          return [{ name: "b.jsonl", sessionId: "b", size: journal.length, modified: 1 }];
        if (method === "execution.journal.read") {
          await blocked;
          return {
            bytes: btoa(journal),
            nextOffset: journal.length,
          };
        }
        return null;
      },
      (progress) => {
        if (progress.indexed === 1) firstReady();
      },
    );
    await service.init();
    const scanning = service.scan(true);
    try {
      await published;
      const list = await service.request("/api/sessions");
      assert.equal(list.sessions.length, 1);
      assert.equal(list.sessions[0].sessionId, "lumo:a");
      assert.equal((await service.request("/api/status")).scanning, true);
    } finally {
      resume();
      await scanning;
    }
    assert.equal((await service.request("/api/sessions")).sessions.length, 2);
  },
);

test("configuration reads skip scans and a privacy change replaces the snapshot", async () => {
  let scans = 0;
  const service = new AnalysisService(async (method) => {
    if (method === "execution.projects" || method === "execution.journals") return [];
    if (method === "execution.catalog") {
      scans++;
      return { sessions: [{ id: "s", title: "private title", records: [start] }] };
    }
    return null;
  });
  await service.init();
  await service.request("/api/lumo/config");
  assert.equal(scans, 0);
  await service.request("/api/stats");
  const old = service.maps[0];
  await service.request("/api/lumo/config", "POST", { titles: false });
  assert.notEqual(service.maps[0], old);
  assert.equal(service.maps[0].session.title, null);
});

test("sandbox requests time out, ignore late replies and allow a new successful read", async () => {
  const { install } = await import("../browser/bootstrap.ts");
  const originals = { window: globalThis.window, Worker: globalThis.Worker };
  let worker;
  class FakeWorker {
    requests: unknown[];
    constructor() {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- Inspect the worker created by install without replacing its constructor.
      worker = this;
      this.requests = [];
    }
    postMessage(request) {
      this.requests.push(request);
    }
  }
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  globalThis.window = { lumo: { invoke: () => new Promise(() => {}) } } as unknown as Window &
    typeof globalThis;
  try {
    install("", {}, { requestTimeoutMs: 30, bridgeTimeoutMs: 15 });
    const read = window.fetch("/api/stats");
    worker.onmessage({ data: { ready: true } });
    const timedOut = await read;
    assert.equal(timedOut.status, 400);
    assert.match((await timedOut.json()).error, /超时/);
    const oldId = worker.requests[0].id;
    worker.onmessage({ data: { id: oldId, value: { obsolete: true } } });
    const fresh = window.fetch("/api/stats");
    await Promise.resolve();
    worker.onmessage({ data: { id: worker.requests.at(-1).id, value: { sessions: [] } } });
    assert.deepEqual(await (await fresh).json(), { sessions: [] });
    await worker.onmessage({ data: { bridge: true, id: 100, method: "execution.catalog" } });
    assert.match(worker.requests.at(-1).error, /客户端数据读取超时/);
    const controller = new AbortController();
    const cancelled = window.fetch("/api/stats", { signal: controller.signal });
    controller.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("sandbox contains worker load errors and retries startup without replaying requests", async () => {
  const { install } = await import("../browser/bootstrap.ts");
  const originals = { window: globalThis.window, Worker: globalThis.Worker };
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onerror!: (event: Event) => void;
    onmessage!: (event: { data: unknown }) => void;
    requests: { id: number; path: string; method: string }[] = [];
    stopped = false;
    constructor() {
      workers.push(this);
    }
    postMessage(request: (typeof this.requests)[number]) {
      this.requests.push(request);
    }
    terminate() {
      this.stopped = true;
    }
  }
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  globalThis.window = {} as Window & typeof globalThis;
  const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve));
  const crash = (worker: FakeWorker) => {
    const event = new Event("error", { cancelable: true });
    worker.onerror(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(worker.stopped, true);
  };
  try {
    install("");
    const stats = window.fetch("/api/stats");
    const status = window.fetch("/api/status");
    assert.equal(workers.length, 1);
    crash(workers[0]);
    await nextTask();
    assert.equal(workers.length, 2);
    assert.deepEqual(workers[0].requests, []);
    assert.deepEqual(workers[1].requests, []);
    workers[1].onmessage({ data: { ready: true } });
    await nextTask();
    assert.deepEqual(
      workers[1].requests.map(({ path }) => path),
      ["/api/stats", "/api/status"],
    );
    for (const { id, path } of workers[1].requests) {
      workers[1].onmessage({ data: { id, value: path } });
    }
    assert.equal(await (await stats).json(), "/api/stats");
    assert.equal(await (await status).json(), "/api/status");

    const save = window.fetch("/api/lumo/config", { method: "POST", body: "{}" });
    await nextTask();
    assert.equal(workers[1].requests.at(-1)?.method, "POST");
    crash(workers[1]);
    assert.equal((await save).status, 503);
    assert.equal(workers.length, 2);

    const retry = window.fetch("/api/stats");
    crash(workers[2]);
    await nextTask();
    crash(workers[3]);
    const failure = await retry;
    assert.equal(failure.status, 503);
    assert.equal((await failure.json()).code, "analysis_engine_unavailable");
    assert.equal(workers.length, 4);
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test(
  "statistics never wait for project grant checks used by health controls",
  { timeout: 2000 },
  async () => {
    let checks = 0;
    const service = new AnalysisService(async (method) => {
      if (method === "execution.projects") return [{ path: "/work/project", name: "project" }];
      if (method === "execution.journals") return [];
      if (method === "execution.catalog") return { sessions: [{ id: "s", records: [start] }] };
      if (method === "execution.project.status") {
        checks++;
        return new Promise(() => {});
      }
      return null;
    });
    await service.init();
    assert.equal((await service.request("/api/stats")).sessions.length, 1);
    assert.equal(checks, 0);
  },
);

test("historical scan releases missing journals and gives every same-name project a stable label", async () => {
  const paths = ["/one/sample", "/two/sample"];
  const data = JSON.stringify({ ...start, sessionId: "a" });
  let present = true;
  let reads = 0;
  const service = new AnalysisService(async (method) => {
    if (method === "execution.projects") return paths.map((path) => ({ path, name: "sample" }));
    if (method === "execution.catalog") return { sessions: [{ id: "a", records: [start] }] };
    if (method === "execution.journals")
      return present ? [{ name: "a.jsonl", sessionId: "a", size: data.length, modified: 1 }] : [];
    if (method === "execution.journal.read") {
      reads++;
      return { bytes: btoa(data), nextOffset: data.length };
    }
    return null;
  });
  await service.init();
  await service.scan();
  const first = new Map(service.projects.map((p) => [p.path, p.name]));
  paths.reverse();
  await service.scan(true);
  assert.deepEqual(new Map(service.projects.map((p) => [p.path, p.name])), first);
  assert.equal(reads, 1);
  present = false;
  await service.scan(true);
  assert.equal(service.cache.size, 0);
  present = true;
  await service.scan(true);
  assert.equal(reads, 2);
});

test("a partial or changed history read is never saved as complete", async () => {
  const empty = new AnalysisService(async () => assert.fail("an empty file needs no pages"));
  assert.deepEqual(await empty.read("execution.history.read", {}, { size: 0 }), []);
  const meta = { size: 4, modified: 3 };
  for (const page of [
    { bytes: "", nextOffset: 0 },
    { bytes: btoa("{}"), nextOffset: 4 },
    { bytes: btoa("null"), nextOffset: 4, modified: 4 },
  ]) {
    const service = new AnalysisService(async () => page);
    await assert.rejects(service.read("execution.history.read", { path: "history" }, meta));
    assert.equal(service.cache.size, 0);
  }
});

test("progress exposes ordered snapshots without changing the last view or duplicating replacements", () => {
  const service = new AnalysisService(async () => null);
  const map = (id, at) => ({ session: { id, startedAt: new Date(at).toISOString() } });
  const a = map("a", 1),
    b = map("b", 2),
    replacement = map("a", 2);
  service.publishMap(a);
  const first = service.maps;
  service.publishMap(b);
  service.publishMap(replacement);
  assert.deepEqual(first, [a]);
  assert.deepEqual(service.maps, [b, replacement]);
  const second = service.maps;
  service.publishMap(b);
  assert.equal(service.maps, second);
  assert.equal(service.revision, 3);
});

test("journal pages split inside UTF-8 recover after a concurrent save without caching partial rows", async () => {
  const bytes = Buffer.from(
    [start, record("tool", 1100, { id: "t", tool: "Read", path: "项目.js" })]
      .map((r) => JSON.stringify(r))
      .join("\n"),
  );
  const split = bytes.indexOf("项") + 1;
  let changed = true;
  const offsets: number[] = [];
  const service = new AnalysisService(async (method, args) => {
    if (method === "execution.projects") return [];
    if (method === "execution.catalog") return { sessions: [{ id: "s", records: [start] }] };
    if (method === "execution.journals")
      return [{ name: "s.jsonl", sessionId: "s", size: bytes.length, modified: 1 }];
    if (method === "execution.journal.read") {
      const { offset } = args;
      offsets.push(offset);
      const nextOffset = offset ? bytes.length : split;
      return {
        bytes: bytes.subarray(offset, nextOffset).toString("base64"),
        offset,
        nextOffset,
        size: bytes.length,
        modified: changed && offset ? 2 : 1,
      };
    }
    return null;
  });
  await service.init();
  await service.scan();
  assert.match(service.config.error, /重新扫描/);
  assert.equal(service.cache.size, 0);
  assert.equal(service.maps[0].files.length, 0);
  changed = false;
  await service.scan(true);
  await service.scan(true);
  assert.equal(service.config.error, "");
  assert.equal((await service.request("/api/map-doc?id=lumo:s")).files[0].path, "项目.js");
  assert.deepEqual(offsets, [0, split, 0, split]);
});

test("failed settings saves keep the previous privacy policy and snapshot", async () => {
  const service = new AnalysisService(async (method) => {
    if (method === "execution.projects" || method === "execution.journals") return [];
    if (method === "execution.catalog")
      return { sessions: [{ id: "s", title: "title", records: [start] }] };
    if (method === "storage.set") throw Error("disk full");
    return null;
  });
  await service.init();
  await service.scan();
  await assert.rejects(service.request("/api/lumo/config", "POST", { titles: false }), /disk full/);
  assert.equal((await service.request("/api/lumo/config")).titles, true);
  assert.equal(service.maps[0].session.title, "title");
});

test("a lost write reply or journal commit can be recovered and undone", async () => {
  for (const fail of ["execution.project.write", "storage.set"]) {
    const h = memoryHost();
    const store = new FixStore(async (method, args) => {
      if (method === fail && args.value?.entries[0]?.state === "applied")
        throw Error("commit failed");
      const result = await h.invoke(method, args);
      if (method === fail && method === "execution.project.write") throw Error("reply lost");
      return result;
    });
    await assert.rejects(
      store.apply(
        "/work/project",
        { id: "a", repo: "project" },
        { kind: "claude_md", file: "AGENTS.md", lines: ["check"] },
      ),
      /commit failed|reply lost/,
    );
    const recovered = new FixStore(h.invoke);
    const [entry] = (await recovered.load()).entries;
    assert.equal(entry.state, "applied");
    await recovered.undo(entry.id);
    assert.equal(h.files.get("AGENTS.md"), "");
  }
});

function tuningFixture() {
  const h = memoryHost();
  let granted = false;
  const service = new AnalysisService(async (method, args) => {
    if (method === "execution.projects")
      return [
        { path: "/work/project", name: "project" },
        { path: "/work/other", name: "other" },
      ];
    if (method === "execution.journals") return [];
    if (method === "execution.catalog")
      return {
        sessions: Array.from({ length: 5 }, (_, i) => ({
          id: String(i),
          records: [
            start,
            record("tool", 1100, { id: "a", tool: "exec_command", verb: "npm test" }),
            record("tool", 1200, { id: "b", tool: "Edit", path: "a.js" }),
            record("done", 1300),
          ],
        })),
      };
    if (method === "execution.project.grant") granted = true;
    if (method === "execution.project.revoke") granted = false;
    if (
      ["execution.project.status", "execution.project.grant", "execution.project.revoke"].includes(
        method,
      )
    )
      return { granted: granted && args.root === "/work/project" };
    if (method === "execution.project.write") assert.ok(granted);
    return h.invoke(method, args);
  });
  return { service, ...h };
}

test("a second project without verification evidence adds no hooks to the first project", async () => {
  const { service } = tuningFixture();
  await service.init();
  const { fixes } = await service.request("/api/health");
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0].repo, "project");
  assert.deepEqual(
    fixes[0].actions.map((a) => a.kind),
    ["claude_md", "stop_hook"],
  );
  assert.equal(fixes[0].actions[0].file, "AGENTS.md");
});

test("autotune honors current grants and file scope, and skips revoked projects", async () => {
  for (const shared of [false, true]) {
    const { service, files } = tuningFixture();
    await service.init();
    const tune = (action, value = false) =>
      service.request("/api/autotune", "POST", { repo: "project", action, value });
    const grant = (action) => service.request("/api/repos", "POST", { repo: "project", action });
    await assert.rejects(tune("enable"), /授权/);
    await grant("grant");
    assert.equal((await tune("enable")).repos[0].enabled, true);
    assert.equal((await tune("shared", shared)).repos[0].claudeMd, shared ? "auto" : "ask");
    await grant("revoke");
    await assert.rejects(tune("shared"), /授权/);
    await tune("run");
    assert.equal(files.size, 0);
    await grant("grant");
    await tune("run");
    assert.deepEqual([...files.keys()], [shared ? "CLAUDE.md" : "CLAUDE.local.md"]);
    assert.equal((await tune("disable")).repos[0].enabled, false);
  }
});

test("undo after a lost reply reconciles the exact restored bytes, including later edits", async () => {
  const h = memoryHost();
  const store = new FixStore(h.invoke);
  const { entry } = await store.apply(
    "/work/project",
    { id: "f", repo: "project" },
    { kind: "claude_md", file: "AGENTS.md", lines: ["check"] },
  );
  h.files.set("AGENTS.md", h.files.get("AGENTS.md") + "added\n");
  const failing = new FixStore(async (method, args) => {
    const result = await h.invoke(method, args);
    if (method === "execution.project.write") throw Error("reply lost");
    return result;
  });
  await assert.rejects(failing.undo(entry), /reply lost/);
  assert.equal(h.files.get("AGENTS.md").trim(), "added");
  assert.equal((await store.load()).entries[0].state, "undone");
});
