import { closeProjectEditor } from "../src/lib/project-editor";
import { ROLE_CATALOG_VERSION } from "../src/lib/role-catalog";
import { openLumo, sendLumoMessage } from "../src/lib/lumo";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Session } from "../src/lib/types";
import type { StoredHostEvent } from "../src/lib/host-stream";
import { flushScheduledNotifications } from "../src/lib/schedule-notifications";
import { SnapshotCommittedError } from "../src/lib/snapshot-delta";
const mock = vi.hoisted(() => ({
  call: vi.fn(),
  outcome: vi.fn(),
  feature: vi.fn(),
  phase: vi.fn(),
  pickDirectory: vi.fn(),
  pickFile: vi.fn(),
  listener: null as null | ((e: { payload: AgentEvent }) => void),
}));
vi.mock("../src/lib/usage", () => ({
  recordAgentOutcome: mock.outcome,
  recordFeatureUsage: mock.feature,
}));
vi.mock("../src/lib/diagnostics", () => ({ diagnostic: mock.phase }));
vi.mock("../src/lib/bridge", () => ({
  desktop: true,
  uid: () => crypto.randomUUID(),
  chooseDirectory: mock.pickDirectory,
  chooseFile: mock.pickFile,
  errorText: (e: unknown) => String(e),
  call: mock.call,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, handler: typeof mock.listener) => {
    mock.listener = handler;
    return () => {};
  }),
  emit: vi.fn(async () => {}),
}));
import {
  useHub,
  handleEvent,
  publishPet,
  setSessionMode,
  setSessionPermission,
  syncHostEvents,
  restoreHostSnapshot,
  refreshAgentDetections,
  syncTaskConfiguration,
} from "../src/lib/store";
import {
  cachedModels,
  discoverModels,
  invalidateModelCatalogs,
  modelCacheKey,
} from "../src/lib/agent-models";
import { permissionPreference } from "../src/lib/permission-preferences";
import { agentConnectionStatus } from "../src/lib/agent-detection";
import { emit, listen } from "@tauri-apps/api/event";
const seed = useHub.getState();
it("clears memory and stored model catalogs only after a successful Agent recheck", async () => {
  const storage = new Map<string, string>();
  const storageKey = "lumo.agent-model-catalogs.v1";
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  invalidateModelCatalogs();
  const agent = seed.agents.find((agent) => agent.id === "cline")!;
  expect(agent).toBeDefined();
  useHub.setState({ agents: [agent] });
  let changed = false;
  let failed = true;
  mock.call.mockImplementation(async (command) => {
    if (command === "detect_agents") {
      if (failed) throw Error("IPC unavailable");
      return [{ id: "cline", installed: true }];
    }
    if (command === "discover_agent_models")
      return [{ id: changed ? "cline/deepseek/model" : "gemini-model", name: "fixture" }];
    return null;
  });
  try {
    await discoverModels(agent);
    expect(cachedModels(modelCacheKey(agent))?.[0].id).toBe("gemini-model");
    await vi.waitFor(() => expect(storage.get(storageKey)).toContain("gemini-model"));
    const saved = storage.get(storageKey);
    changed = true;
    await expect(refreshAgentDetections()).rejects.toThrow("IPC unavailable");
    expect(cachedModels(modelCacheKey(agent))?.[0].id).toBe("gemini-model");
    expect(storage.get(storageKey)).toBe(saved);
    failed = false;
    await refreshAgentDetections();
    expect(cachedModels(modelCacheKey(agent))).toBeUndefined();
    expect(storage.has(storageKey)).toBe(false);
    expect((await discoverModels(agent))[0].id).toBe("cline/deepseek/model");
    await vi.waitFor(() => expect(storage.get(storageKey)).toContain("cline/deepseek/model"));
    expect(storage.get(storageKey)).not.toContain("gemini-model");
  } finally {
    invalidateModelCatalogs();
    vi.unstubAllGlobals();
  }
});
function emptyReplay(cursor: unknown) {
  return { events: [], nextCursor: cursor, snapshotRequired: false, hasMore: false };
}

it("publishes the user turn before starting visible desktop preparation", async () => {
  let frame: FrameRequestCallback | undefined;
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  useHub.setState({ sessions: [session()] });
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") complete(args.request);
  });
  try {
    const accepted = vi.fn();
    const sending = useHub.getState().send("显示正在发送的消息", undefined, {
      clientMessageId: "visible-turn",
      onAccepted: accepted,
    });
    expect(accepted).toHaveBeenCalledOnce();
    expect(useHub.getState().sessions[0].messages[0]).toMatchObject({
      id: "visible-turn",
      blocks: [expect.objectContaining({ text: "显示正在发送的消息" })],
    });
    expect(frame).toBeDefined();
    expect(mock.call).not.toHaveBeenCalledWith("run_agent", expect.anything());
    frame?.(0);
    await sending;
    expect(mock.call).toHaveBeenCalledWith("run_agent", expect.anything());
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a full role context resets without opening older message bodies before acceptance", async () => {
  const role = useHub.getState().roles.find(({ agentId }) => agentId === "codex")!;
  expect(role).toBeDefined();
  const input = new TextEncoder().encode(JSON.stringify({ role, memories: [] }));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const signature = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const oldBlocks = vi.fn(() => [
    { id: "before", type: "text" as const, text: "previous context" },
  ]);
  useHub.setState({
    roleRecords: {
      version: 1,
      memories: [],
      conversations: [{ sessionId: "task", workspaceId: "work", roleId: role.id, createdAt: 0 }],
    },
    sessions: [
      {
        ...session(),
        roleContext: { signature, fromMessage: 0 },
        messages: [
          {
            id: "old",
            time: 1,
            role: "assistant",
            name: "Agent",
            get blocks() {
              return oldBlocks();
            },
          },
          {
            id: "recent",
            time: 2,
            role: "assistant",
            name: "Agent",
            blocks: [{ id: "full", type: "text", text: "x".repeat(24_000) }],
          },
        ],
      },
    ],
  });
  const accepted = vi.fn(() => {
    expect(oldBlocks).not.toHaveBeenCalled();
    expect(useHub.getState().sessions[0].roleContext?.fromMessage).toBe(2);
  });
  await useHub.getState().send("下一项", undefined, { onAccepted: accepted });
  expect(accepted).toHaveBeenCalledOnce();
});

function session(mode: "single" | "team" = "single"): Session {
  return {
    id: "task",
    workspaceId: "work",
    name: "test",
    agentId: "codex",
    profileId: "",
    mode,
    roleIds: ["architect", "reviewer"],
    status: "idle",
    messages: [],
    nativeIds: {},
    created: 0,
  };
}
function complete(request: Record<string, unknown>, text = "Actual reply") {
  const runId = String(request.runId);
  queueMicrotask(() => {
    handleEvent({
      runId,
      sessionId: String(request.sessionId || "task"),
      kind: "session",
      data: { id: `native-${runId}` },
    });
    handleEvent({
      runId,
      sessionId: String(request.sessionId || "task"),
      kind: "text",
      data: { id: "text", text, delta: true },
    });
    handleEvent({
      runId,
      sessionId: String(request.sessionId || "task"),
      kind: "done",
      data: { status: "completed" },
    });
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  useHub.setState({
    ...seed,
    workspaces: [{ id: "work", name: "fixture", path: "/fixture" }],
    activeWorkspace: "work",
    sessions: [session()],
    activeSession: "task",
    resources: [],
    detections: [
      { id: "codex", installed: true },
      { id: "claude", installed: true },
    ],
    ready: true,
  });
  mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "run_agent") complete(args!.request as Record<string, unknown>);
  });
});
describe("Agent execution lifecycle", () => {
  it.each(
    ["hermes", "cline", "kimi", "pi-roam", "pi"].filter((id) =>
      seed.agents.some((agent) => agent.id === id),
    ),
  )("shows %s as conversation-verified after a successful native conversation", async (agentId) => {
    useHub.setState({
      sessions: [{ ...session(), agentId }],
      detections: [
        {
          id: agentId,
          installed: true,
          readiness: "unknown",
          detail: "首次对话将验证模型访问。",
        },
      ],
    });
    await useHub.getState().send("验证这条连接");
    expect(useHub.getState().sessions[0].status).toBe("completed");
    const state = useHub.getState();
    const detection = state.detections.find((item) => item.id === agentId);
    expect(agentConnectionStatus(agentId, detection, state.sessions).state).toBe("verified");
    expect(detection?.readiness).toBe("unknown");
  });
  it("opens one persistent Lumo conversation and keeps forks as ordinary conversations", () => {
    openLumo();
    const first = useHub.getState().sessions.find((item) => item.kind === "lumo")!;
    expect(first).toMatchObject({ name: "Lumo", workspaceId: "", renamed: true, mode: "single" });
    openLumo();
    expect(useHub.getState().activeSession).toBe(first.id);
    expect(useHub.getState().sessions.filter((item) => item.kind === "lumo")).toHaveLength(1);
    expect(() => setSessionMode(first.id, "team")).toThrow("独立任务");
    useHub.getState().archiveSession(first.id);
    openLumo();
    expect(
      useHub.getState().sessions.find((item) => item.id === first.id)?.archivedAt,
    ).toBeUndefined();
    const fork = useHub.getState().forkSession(first.id);
    expect(fork?.kind).toBeUndefined();
    expect(useHub.getState().sessions.filter((item) => item.kind === "lumo")).toHaveLength(1);
  });
  it("submits by message ID to the canonical Lumo conversation and returns on acceptance", async () => {
    const send = vi.fn<typeof seed.send>(async (_text, _files, options) => {
      options?.onAccepted?.();
      await new Promise<void>(() => {});
    });
    useHub.setState({ send });

    const first = await sendLumoMessage("核对进度", "speech-first");
    expect(first.messageId).toBe("speech-first");
    expect(send).toHaveBeenCalledWith(
      "核对进度",
      [],
      expect.objectContaining({
        sessionId: first.sessionId,
        clientMessageId: "speech-first",
        mentionIds: ["lumo:guide"],
      }),
    );
    expect(useHub.getState()).toMatchObject({ activeSession: "task", activeWorkspace: "work" });
    expect(useHub.getState().sessions.find((item) => item.id === first.sessionId)).toMatchObject({
      kind: "lumo",
      workspaceId: "",
      mode: "single",
    });

    useHub.getState().archiveSession(first.sessionId);
    await expect(sendLumoMessage("继续追问", "speech-second")).resolves.toEqual({
      sessionId: first.sessionId,
      messageId: "speech-second",
    });
    expect(useHub.getState().sessions.filter((item) => item.kind === "lumo")).toHaveLength(1);
    expect(
      useHub.getState().sessions.find((item) => item.id === first.sessionId)?.archivedAt,
    ).toBeUndefined();

    useHub.setState((state) => ({
      sessions: state.sessions.map((item) =>
        item.id === first.sessionId
          ? {
              ...item,
              queuedMessages: [
                {
                  id: "speech-second",
                  role: "user",
                  name: "你",
                  time: 0,
                  blocks: [],
                  hostQueued: true,
                },
              ],
            }
          : item,
      ),
    }));
    await expect(sendLumoMessage("继续追问", "speech-second")).resolves.toMatchObject({
      messageId: "speech-second",
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("returns an accepted Lumo message even when the send operation resolves afterward", async () => {
    const send = vi.fn<typeof seed.send>(async (_text, _files, options) => {
      options?.onAccepted?.();
      return;
    });
    useHub.setState({ send });
    await expect(sendLumoMessage("打开浏览器", "speech-resolves-after-accept")).resolves.toEqual({
      sessionId: expect.any(String),
      messageId: "speech-resolves-after-accept",
    });
    expect(send).toHaveBeenCalledOnce();
  });
  it("surfaces a voice send failure before acceptance and avoids creating a session for silence", async () => {
    const send = vi.fn<typeof seed.send>().mockRejectedValue(new Error("queue unavailable"));
    useHub.setState({ send });
    await expect(sendLumoMessage(" ", "empty")).rejects.toThrow("请输入");
    expect(useHub.getState().sessions).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();

    await expect(sendLumoMessage("核对进度", "speech-failed")).rejects.toThrow("queue unavailable");
    send.mockResolvedValue(undefined);
    await expect(sendLumoMessage("核对进度", "speech-failed")).rejects.toThrow("未接收");
  });
  it("lets Lumo handle a spoken team request without converting its conversation", async () => {
    mock.call.mockImplementation(async (command, args) => {
      if (command === "session_directory") return "/fixture/lumo";
      if (command === "run_agent") complete(args.request);
    });
    const { sessionId, messageId } = await sendLumoMessage("@team 检查项目", "speech-team");
    await vi.waitFor(() => {
      const concierge = useHub.getState().sessions.find((item) => item.id === sessionId);
      expect(concierge).toMatchObject({ kind: "lumo", mode: "single", status: "completed" });
      expect(concierge?.messages.find((item) => item.id === messageId)?.mentionIds).toContain(
        "lumo:guide",
      );
    });
  });
  it("starts the Lumo manager without a project file baseline, while retaining the durable save gate", async () => {
    useHub.setState({ sessions: [{ ...session(), kind: "lumo" }] });
    let releaseSave!: () => void;
    const saving = new Promise<void>((resolve) => (releaseSave = resolve));
    mock.call.mockImplementation(async (command, args) => {
      if (command === "save_state") await saving;
      if (command === "run_agent") complete(args.request);
    });
    const sending = useHub.getState().send("核对管家进度");
    await vi.waitFor(() => expect(mock.call).toHaveBeenCalledWith("save_state", expect.anything()));
    expect(mock.call.mock.calls.some(([command]) => command === "git_change_baseline")).toBe(false);
    expect(mock.call.mock.calls.some(([command]) => command === "run_agent")).toBe(false);
    releaseSave();
    await sending;
    expect(mock.call.mock.calls.filter(([command]) => command === "run_agent")).toHaveLength(1);
    expect(mock.call.mock.calls.some(([command]) => command === "git_changes")).toBe(false);
    expect(useHub.getState().sessions[0].status).toBe("completed");
  });
  it.each([false, true])(
    "keeps project file tracking on ordinary and Lumo-delegated execution sessions (delegated=%s)",
    async (delegated) => {
      useHub.setState({
        sessions: [
          {
            ...session(),
            ...(delegated
              ? {
                  lumoDelegation: {
                    parentSessionId: "manager",
                    sourceRunId: "manager-run",
                    kind: "task" as const,
                  },
                }
              : {}),
          },
        ],
      });
      mock.call.mockImplementation(async (command, args) => {
        if (command === "git_change_baseline" || command === "git_changes") return { files: [] };
        if (command === "run_agent") complete(args.request);
      });
      await useHub.getState().send("检查并修复项目文件");
      const baseline = mock.call.mock.calls.findIndex(
        ([command]) => command === "git_change_baseline",
      );
      const launch = mock.call.mock.calls.findIndex(([command]) => command === "run_agent");
      expect(baseline).toBeGreaterThanOrEqual(0);
      expect(launch).toBeGreaterThan(baseline);
      expect(mock.call.mock.calls[launch]?.[1]).toMatchObject({ watchGit: true });
      expect(mock.call).toHaveBeenCalledWith("git_changes", { cwd: "/fixture", fresh: true });
    },
  );
  it("does not launch the Lumo manager when its durable snapshot fails", async () => {
    useHub.setState({ sessions: [{ ...session(), kind: "lumo" }] });
    mock.call.mockImplementation(async (command) => {
      if (command === "save_state") throw Error("snapshot unavailable");
    });
    await useHub.getState().send("打开浏览器");
    expect(mock.call.mock.calls.some(([command]) => command === "run_agent")).toBe(false);
    expect(mock.call.mock.calls.some(([command]) => command === "git_change_baseline")).toBe(false);
    expect(useHub.getState().sessions[0].status).toBe("error");
    expect(useHub.getState().sessions[0].messages.at(-1)?.sendError).toContain(
      "snapshot unavailable",
    );
  });
  it("keeps the full A2A mention on the user turn while launching the local Lumo executor", async () => {
    useHub.setState({
      sessions: [{ ...session(), kind: "lumo" }],
      agents: [
        ...seed.agents,
        {
          id: "merlin-a2a",
          name: "Merlin 排查助手",
          protocol: "a2a",
          command: "",
          args: [],
          env: {},
          description: "",
          color: "#777",
          a2a: {
            url: "https://example.com/a2a",
            version: "1.0",
            binding: "JSONRPC",
            streaming: false,
          },
        },
      ],
    });

    await useHub
      .getState()
      .send('[@ id="a2a:merlin-a2a" label="Merlin 排查助手" escaped="true"]分析一下', [], {
        mentionIds: ["a2a:merlin-a2a"],
      });

    const runs = mock.call.mock.calls.filter(([command]) => command === "run_agent");
    expect(runs).toHaveLength(1);
    expect(runs[0][1].request.agent.id).toBe("codex");
    expect(useHub.getState().sessions[0].messages[0]).toMatchObject({
      mentionIds: ["a2a:merlin-a2a"],
      mentionNames: ["Merlin 排查助手"],
      blocks: [{ text: "@Merlin 排查助手分析一下" }],
    });
  });
  it.each([{ detections: [] }, { detections: [{ id: "codex", installed: false }] }])(
    "lets the native launcher resolve a configured CLI when detection is empty or stale ($detections)",
    async ({ detections }) => {
      useHub.setState({ detections, detecting: true });
      await useHub.getState().send("继续任务");
      expect(mock.call.mock.calls.filter(([command]) => command === "run_agent")).toHaveLength(1);
      expect(mock.call.mock.calls.some(([command]) => command === "detect_agents")).toBe(false);
      expect(useHub.getState().sessions[0].status).toBe("completed");
    },
  );
  it("reports an actual native CLI launch failure without claiming the task completed", async () => {
    useHub.setState({ detections: [] });
    mock.call.mockImplementation(async (command) => {
      if (command === "run_agent")
        throw Error("没有找到 Agent CLI，请在 Agent 管理中配置可执行文件");
    });
    await useHub.getState().send("继续任务");
    const current = useHub.getState().sessions[0];
    expect(current.status).toBe("error");
    expect(
      current.messages.some((message) =>
        message.blocks.some((block) => block.text.includes("没有找到 Agent CLI")),
      ),
    ).toBe(true);
    expect(current.messages.filter((message) => message.role === "user")).toHaveLength(1);
    expect(current.messages.filter((message) => message.role === "system")).toHaveLength(0);
    expect(current.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(current.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "error",
      sendError: "Error: 没有找到 Agent CLI，请在 Agent 管理中配置可执行文件",
      finishedAt: expect.any(Number),
    });
    expect(current.messages.find((message) => message.role === "user")?.sendError).toBeUndefined();
  });
  it("retains one Agent diagnostic when a terminal failure arrives before launch IPC rejects", async () => {
    mock.call.mockImplementation(async (command, args) => {
      if (command !== "run_agent") return;
      const event = { runId: args.request.runId, sessionId: "task" };
      handleEvent({ ...event, kind: "text", data: { id: "partial", text: "已保留阶段成果。" } });
      handleEvent({
        ...event,
        kind: "done",
        data: { status: "error", error: "没有可执行槽位，请稍后重试" },
      });
      throw new Error("启动请求失败：没有可执行槽位，请稍后重试");
    });
    await useHub.getState().send("继续任务");
    const messages = useHub.getState().sessions[0].messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messages[1].sendError).toBe("没有可执行槽位，请稍后重试");
    expect(messages[1].blocks.map((block) => block.text)).toEqual([
      "已保留阶段成果。",
      "没有可执行槽位，请稍后重试",
    ]);
    expect(mock.outcome.mock.calls).toEqual([["error", "codex"]]);
  });
  it("attaches a preparation failure to the sending turn when no Agent message exists", async () => {
    useHub.setState({ sessions: [{ ...session(), agentId: "removed-agent" }] });
    await useHub.getState().send("继续任务");
    const messages = useHub.getState().sessions[0].messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "user",
      status: "error",
      sendError: expect.any(String),
    });
    expect(messages[0].sendError).toBeTruthy();
    expect(mock.call.mock.calls.some(([command]) => command === "run_agent")).toBe(false);
  });
  it("sends @lumo as the concierge without requiring a matching role or plugin", async () => {
    await useHub
      .getState()
      .send('[@ id="lumo:guide" label="lumo"] 如何在 Lumo 中开发并验收网页？', [], {
        mentionIds: ["lumo:guide"],
      });
    const runs = mock.call.mock.calls.filter(([command]) => command === "run_agent");
    expect(runs).toHaveLength(1);
    expect(runs[0][1].request.instructions).toContain("## @lumo 统一管家");
    expect(runs[0][1].request.instructions).toContain("lumo_guide");
    expect(runs[0][1].request.prompt).toContain("@lumo 如何在 Lumo 中开发并验收网页？");
    expect(
      useHub.getState().sessions[0].messages.find((m) => m.role === "user")?.mentionIds,
    ).toEqual(["lumo:guide"]);
  });
  it("keeps the workbench gated until the startup snapshot has loaded", async () => {
    const canonical = useHub.getState().sessions;
    let rejectLoad!: (error: Error) => void;
    const reading = new Promise<never>((_, reject) => {
      rejectLoad = reject;
    });
    const captured = vi.fn();
    mock.call.mockImplementation(async (command, args) => {
      if (command !== "load_state") return;
      captured(args);
      return reading;
    });
    const init = useHub.getState().init();
    await vi.waitFor(() => expect(captured).toHaveBeenCalledOnce());
    expect(captured.mock.calls[0][0]).not.toHaveProperty("onPreview");
    expect(useHub.getState().sessions).toBe(canonical);
    expect(useHub.getState().ready).toBe(false);
    const result = expect(init).rejects.toThrow("snapshot read failed");
    rejectLoad(new Error("snapshot read failed"));
    await result;
    expect(useHub.getState().ready).toBe(false);
    expect(mock.call.mock.calls.map(([command]) => command)).toEqual(["load_state"]);
  });
  it("does not reconcile or write an empty workspace when the saved workspace cannot be read", async () => {
    useHub.setState({ ready: false });
    mock.call.mockRejectedValueOnce(new Error("cannot read workspace"));
    await expect(useHub.getState().init()).rejects.toThrow("cannot read workspace");
    expect(useHub.getState().ready).toBe(false);
    expect(mock.call.mock.calls.map(([name]) => name)).toEqual(["load_state"]);
    expect(listen).not.toHaveBeenCalled();
  });
  it("accepts repeated retry clicks while the failed turn is still saving and launches once", async () => {
    let launches = 0;
    let releaseSave!: () => void;
    let launchRetry!: () => void;
    const saving = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    const retried = new Promise<void>((resolve) => {
      launchRetry = resolve;
    });
    mock.call.mockImplementation(async (command, args) => {
      if (command === "save_state" && launches === 1) await saving;
      if (command !== "run_agent") return;
      const request = args.request;
      if (++launches > 1) {
        complete(request);
        launchRetry();
      } else {
        queueMicrotask(() =>
          handleEvent({
            runId: request.runId,
            sessionId: "task",
            kind: "done",
            data: {
              status: "error",
              error: "Agent 连接已关闭",
            },
          }),
        );
      }
    });
    const first = useHub.getState().send("Try this first");
    await vi.waitFor(() => expect(useHub.getState().sessions[0].status).toBe("error"));
    const user = useHub.getState().sessions[0].messages.find((message) => message.role === "user")!;
    const retry = { sessionId: "task", retryMessageId: user.id };
    try {
      await useHub.getState().send("Try this first", [], retry);
      await useHub.getState().send("Try this first", [], retry);
      expect(launches).toBe(1);
      expect(useHub.getState().notice).toBe(seed.notice);
    } finally {
      releaseSave();
    }
    await first;
    await retried;
    await vi.waitFor(() => expect(useHub.getState().sessions[0].status).toBe("completed"));
    expect(launches).toBe(2);
    expect(
      useHub.getState().sessions[0].messages.filter((message) => message.role === "user"),
    ).toHaveLength(1);
  });
  it("replays the latest edit after a stopped turn settles and finishes saving", async () => {
    let launches = 0;
    let releaseSave!: () => void;
    let firstRun = "";
    const saving = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    mock.call.mockImplementation(async (command, args) => {
      if (command === "save_state" && launches === 1) await saving;
      if (command !== "run_agent") return;
      if (++launches === 1) firstRun = args.request.runId;
      else complete(args.request);
    });
    const first = useHub.getState().send("Original request");
    await vi.waitFor(() => expect(firstRun).not.toBe(""));
    const userId = useHub.getState().sessions[0].messages[0].id;
    try {
      await useHub.getState().stop("task");
      const options = { sessionId: "task", editMessageId: userId };
      await expect(useHub.getState().send("First edit", [], options)).resolves.toBeUndefined();
      await expect(useHub.getState().send("Latest edit", [], options)).resolves.toBeUndefined();
      expect(launches).toBe(1);
      handleEvent({
        sessionId: "task",
        runId: firstRun,
        kind: "done",
        data: {
          status: "error",
          error: "任务已停止，协议请求已取消",
        },
      });
      expect(useHub.getState().sessions[0].status).toBe("cancelled");
      expect(useHub.getState().sessions[0].messages.at(-1)?.blocks).toEqual([]);
    } finally {
      releaseSave();
    }
    await first;
    await vi.waitFor(() => expect(useHub.getState().sessions[0].status).toBe("completed"));
    expect(launches).toBe(2);
    const messages = useHub.getState().sessions[0].messages;
    expect(messages.filter((message) => message.role === "user")).toEqual([
      expect.objectContaining({
        id: userId,
        blocks: [expect.objectContaining({ text: "Latest edit" })],
      }),
    ]);
    expect(
      messages.some((message) => message.status === "error" || message.role === "system"),
    ).toBe(false);
    const request = mock.call.mock.calls.filter(([command]) => command === "run_agent").at(-1)![1]
      .request;
    expect(request.prompt).toContain("Latest edit");
    expect(request.prompt).not.toContain("Original request");
    expect(request.resumeId).toBeFalsy();
  });
  it("does not dispatch a task stopped while its initial snapshot is saving", async () => {
    useHub.setState({
      sessions: [{ ...session(), id: "stopped-before-dispatch" }],
      activeSession: "stopped-before-dispatch",
    });
    let releaseSave!: () => void;
    const saving = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    mock.call.mockImplementation(async (command) => {
      if (command === "save_state") await saving;
    });
    const sending = useHub.getState().send("Stop before dispatch");
    await vi.waitFor(() =>
      expect(mock.call.mock.calls.some(([command]) => command === "save_state")).toBe(true),
    );
    try {
      await useHub.getState().stop("stopped-before-dispatch");
    } finally {
      releaseSave();
    }
    await sending;
    expect(mock.call.mock.calls.some(([command]) => command === "run_agent")).toBe(false);
    expect(useHub.getState().sessions[0].status).toBe("cancelled");
    expect(useHub.getState().sessions[0].messages.at(-1)).toMatchObject({
      status: "cancelled",
      blocks: [],
    });
  });
  it("keeps a cancelled launch rejection out of the failure transcript", async () => {
    useHub.setState({
      sessions: [{ ...session(), id: "cancelled-during-launch" }],
      activeSession: "cancelled-during-launch",
    });
    let rejectLaunch!: (error: Error) => void;
    const launching = new Promise<never>((_, reject) => {
      rejectLaunch = reject;
    });
    mock.call.mockImplementation(async (command) => {
      if (command === "run_agent") return launching;
    });
    const sending = useHub.getState().send("Stop during launch");
    await vi.waitFor(() =>
      expect(mock.call.mock.calls.some(([command]) => command === "run_agent")).toBe(true),
    );
    await useHub.getState().stop("cancelled-during-launch");
    rejectLaunch(new Error("任务已停止，协议请求已取消"));
    await sending;
    expect(useHub.getState().sessions[0].status).toBe("cancelled");
    expect(useHub.getState().sessions[0].messages.at(-1)).toMatchObject({
      status: "cancelled",
      blocks: [],
    });
    expect(
      useHub
        .getState()
        .sessions[0].messages.some(
          (message) => message.role === "system" || message.status === "error",
        ),
    ).toBe(false);
  });
  it("cleans up and retries a failed host replay without interrupting an active run", async () => {
    const liveSession: Session = {
      ...session(),
      status: "thinking",
      messages: [
        {
          id: "pending",
          role: "assistant",
          name: "Codex",
          agentId: "codex",
          runId: "running-command",
          status: "thinking",
          blocks: [],
          time: 1,
        },
      ],
    };
    const listeners = new Set<string>();
    vi.mocked(listen).mockImplementation(async (name) => {
      expect(listeners.has(name)).toBe(false);
      listeners.add(name);
      return () => {
        listeners.delete(name);
      };
    });
    let replayFails = true;
    mock.call.mockImplementation(async (name, args) => {
      if (name === "load_state") return { ...seed, hostEventCursor: 0, sessions: [liveSession] };
      if (name === "host_event_replay") {
        if (args.cursor === 0) {
          return {
            events: [
              {
                sequence: 1,
                commandId: "running-command",
                sessionId: liveSession.id,
                kind: "command.running",
                data: {},
                at: 1,
              },
            ],
            nextCursor: 1,
            snapshotRequired: false,
            hasMore: replayFails,
          };
        }
        if (replayFails) throw new Error("host replay unavailable");
        return emptyReplay(args.cursor);
      }
      if (name === "host_command_receipt") return { status: "running" };
    });
    vi.useFakeTimers();
    try {
      await expect(useHub.getState().init()).rejects.toThrow("host replay unavailable");
      await vi.advanceTimersByTimeAsync(500);
      expect(listeners.size).toBe(0);
      expect(useHub.getState().ready).toBe(false);
      expect(useHub.getState().hostEventCursor).toBe(1);
      expect(mock.call).not.toHaveBeenCalledWith("host_command_receipt", expect.anything());
      expect(mock.call).not.toHaveBeenCalledWith("save_state", expect.anything());
      replayFails = false;
      await useHub.getState().init();
      expect(useHub.getState().ready).toBe(true);
      expect(useHub.getState().sessions[0].messages[0].status).toBe("thinking");
      expect([...listeners.keys()].sort()).toEqual([
        "host-event",
        "host-record",
        "host-stream-failure",
        "lumo:workflows-changed",
        "pet-open-session",
        "pet-ready",
        "pet-visibility-changed",
        "resources-changed",
      ]);
      expect(mock.call).not.toHaveBeenCalledWith("run_agent", expect.anything());
    } finally {
      vi.useRealTimers();
      vi.mocked(listen).mockImplementation(async (_name, handler) => {
        mock.listener = handler as typeof mock.listener;
        return () => {};
      });
    }
  });
  it("shows effective model and provider failure as readable text without replaying the turn", () => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          messages: [
            {
              id: "pending",
              role: "assistant",
              name: "统筹",
              runId: "r",
              blocks: [],
              status: "thinking",
              time: 1,
            },
          ],
        },
      ],
    });
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "configuration",
      data: {
        model: "native-model",
        reasoningEffort: "medium",
        provider: "local",
        secret: "NEVER EXPOSE",
      },
    });
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "health",
      at: 1000,
      data: { state: "retrying", detail: "模型服务连接中断（HTTP 502）", idleMs: 5000 },
    });
    const m = useHub.getState().sessions[0].messages[0];
    expect(m.agentConfiguration).toEqual({
      model: "native-model",
      reasoningEffort: "medium",
      provider: "local",
    });
    expect(m.agentHealth?.state).toBe("retrying");
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "done",
      data: {
        status: "error",
        error: {
          code: "model_connection_stalled",
          message: "模型服务连接失败（HTTP 502），请检查后继续。",
        },
      },
    });
    expect(useHub.getState().sessions[0].messages[0].blocks.at(-1)?.text).toBe(
      "模型服务连接失败（HTTP 502），请检查后继续。",
    );
    expect(useHub.getState().sessions[0].messages[0].sendError).toBe(
      "模型服务连接失败（HTTP 502），请检查后继续。",
    );
    const failed = useHub.getState().sessions[0].messages[0];
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "done",
      data: { status: "error", error: "迟到的重复错误" },
    });
    expect(useHub.getState().sessions[0].messages[0]).toBe(failed);
    expect(mock.call.mock.calls.filter(([name]) => name === "run_agent")).toHaveLength(0);
  });
  it("keeps accepted output visible while a failed stream waits for its durable terminal record", () => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          status: "thinking",
          messages: [
            {
              id: "pending",
              role: "assistant",
              name: "Codex",
              runId: "r",
              blocks: [],
              status: "thinking",
              time: 1,
            },
          ],
        },
      ],
    });
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "health",
      data: { state: "stopped_pending_record", detail: "执行输出积压，正在保存已接收内容" },
    });
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "text",
      data: { id: "accepted", text: "已接收的阶段输出", delta: false },
    });
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "thought",
      data: { id: "accepted-thought", text: "已接收的过程记录" },
    });
    let current = useHub.getState().sessions[0].messages[0];
    expect(current.status).toBe("thinking");
    expect(current.agentHealth?.state).toBe("stopped_pending_record");
    expect(current.blocks.map((block) => block.text)).toEqual([
      "已接收的阶段输出",
      "已接收的过程记录",
    ]);
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "done",
      data: { status: "error", error: "执行输出积压超过本机处理队列容量" },
    });
    current = useHub.getState().sessions[0].messages[0];
    expect(current.status).toBe("error");
    expect(current.sendError).toBe("执行输出积压超过本机处理队列容量");
    expect(current.blocks.map((block) => block.text)).toEqual([
      "已接收的阶段输出",
      "已接收的过程记录",
      "执行输出积压超过本机处理队列容量",
    ]);
  });
  it("orders delayed replay output before the terminal event after an exceptional stop notification", async () => {
    const listeners = new Map<string, (event: { payload: any }) => void>();
    vi.mocked(listen).mockImplementation(async (name, callback) => {
      listeners.set(name, callback as (event: { payload: any }) => void);
      return () => {
        listeners.delete(name);
      };
    });
    let release!: (page: unknown) => void;
    const reading = new Promise((resolve) => {
      release = resolve;
    });
    let first = true;
    const live = {
      ...session(),
      status: "thinking" as const,
      messages: [
        {
          id: "pending",
          role: "assistant" as const,
          name: "Codex",
          agentId: "codex",
          runId: "r",
          blocks: [],
          status: "thinking" as const,
          time: 1,
        },
      ],
    };
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") return { ...seed, sessions: [live], hostEventCursor: 0 };
      if (command === "host_event_replay") {
        if (first) {
          first = false;
          return reading;
        }
        return emptyReplay(args.cursor);
      }
    });
    const initializing = useHub.getState().init();
    try {
      await vi.waitFor(() => expect(listeners.has("host-stream-failure")).toBe(true));
      listeners.get("host-stream-failure")!({
        payload: {
          runId: "r",
          sessionId: "task",
          kind: "health",
          data: { state: "stopped_pending_record", detail: "已停止，等待保存执行输出" },
        },
      });
      listeners.get("host-event")!({
        payload: {
          sequence: 3,
          event: {
            runId: "r",
            sessionId: "task",
            kind: "done",
            data: { status: "error", error: "执行输出积压" },
          },
        },
      });
      expect(useHub.getState().sessions[0].messages[0]).toMatchObject({
        status: "thinking",
        agentHealth: { state: "stopped_pending_record" },
      });
      expect(useHub.getState().sessions[0].messages[0].sendError).toBeUndefined();
      release({
        events: [
          {
            sequence: 1,
            commandId: "r",
            sessionId: "task",
            kind: "agent.text",
            data: { id: "accepted", text: "停止前接纳的输出", delta: false },
            at: 2,
          },
          {
            sequence: 2,
            commandId: "r",
            sessionId: "task",
            kind: "agent.thought",
            data: { id: "accepted-thought", text: "停止前接纳的过程记录" },
            at: 3,
          },
        ],
        nextCursor: 2,
        snapshotRequired: false,
        hasMore: false,
      });
      await initializing;
      const messages = useHub.getState().sessions[0].messages;
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ status: "error", sendError: "执行输出积压" });
      expect(messages[0].blocks.map((block) => block.text)).toEqual([
        "停止前接纳的输出",
        "停止前接纳的过程记录",
        "执行输出积压",
      ]);
      expect(useHub.getState().hostEventCursor).toBe(3);
    } finally {
      release(emptyReplay(0));
      await initializing.catch(() => {});
      vi.mocked(listen).mockImplementation(async (_name, handler) => {
        mock.listener = handler as typeof mock.listener;
        return () => {};
      });
    }
  });
  it("does not serialize the transcript for navigation but still persists content changes", async () => {
    vi.useFakeTimers();
    try {
      useHub.getState().update({ activeSession: "task", activeWorkspace: "work" });
      await vi.advanceTimersByTimeAsync(500);
      expect(mock.call.mock.calls.filter(([name]) => name === "save_state")).toHaveLength(0);
      useHub.getState().update({ sessions: [...useHub.getState().sessions] });
      await vi.advanceTimersByTimeAsync(500);
      expect(mock.call.mock.calls.filter(([name]) => name === "save_state")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("persists reverted task configuration ahead of dispatch when an older save is in flight", async () => {
    const initial = useHub.getState();
    const original = initial.workspaces;
    const changed = original.map((workspace) => ({ ...workspace, name: "Pending change" }));
    let writes = 0;
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let nativeWorkspaces = original;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") return { ...initial, hostEventCursor: 0 };
      if (command === "host_event_replay") return emptyReplay(args.cursor);
      if (command === "save_state") {
        if (++writes === 2) await writeGate;
        nativeWorkspaces = args.snapshot.workspaces;
      }
    });
    await useHub.getState().init();
    await useHub.getState().save();
    expect(syncTaskConfiguration()).toBeUndefined();
    useHub.setState({ workspaces: changed });
    const olderSave = useHub.getState().save();
    await vi.waitFor(() => expect(writes).toBe(2));
    useHub.setState({ workspaces: original });
    const beforeDispatch = syncTaskConfiguration();
    releaseWrite();
    try {
      expect(beforeDispatch).toBeInstanceOf(Promise);
      await beforeDispatch;
      expect(nativeWorkspaces).toEqual(original);
      expect(writes).toBe(3);
      expect(syncTaskConfiguration()).toBeUndefined();
    } finally {
      await olderSave;
    }
  });
  it("does not send a manual role assignment as the answer to a pending team question", async () => {
    const respondTeam = vi.fn();
    const accepted = vi.fn();
    useHub.setState({
      respondTeam,
      sessions: [
        {
          ...session("team"),
          teamRun: {
            id: "team",
            userMessageId: "original",
            coordinatorId: "architect",
            status: "waiting",
            tasks: [],
            hostManaged: true,
            governance: {
              kind: "delivery",
              reviewerId: "reviewer",
              reason: "",
              artifacts: [],
              finalArtifacts: [],
              interaction: { id: "question", kind: "question", title: "如何调整？" },
            },
          },
        },
      ],
    });
    const send = useHub.getState().send;
    await expect(
      send('[@ id="role-assignment:architect" label="架构师"] 核对项目结构', [], {
        mentionIds: ["role-assignment:architect"],
        onAccepted: accepted,
      }),
    ).rejects.toThrow("请等待当前任务结束");
    expect(respondTeam).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
  });
  it("retains design mentions as team guidance while a question is pending", async () => {
    const respondTeam = vi.fn();
    const teamSession: Session = {
      ...session("team"),
      teamRun: {
        id: "team",
        userMessageId: "original",
        coordinatorId: "architect",
        status: "waiting",
        tasks: [],
        hostManaged: true,
        governance: {
          kind: "delivery",
          reviewerId: "reviewer",
          reason: "",
          artifacts: [],
          finalArtifacts: [],
          interaction: { id: "question", kind: "question", title: "如何调整？" },
        },
      },
      pluginContexts: [
        {
          id: "ref-node",
          pluginId: "lumo.figma",
          label: "主标题",
          scope: { fileKey: "doc", projectId: "doc", nodeId: "title", access: "write" },
          dataKey: "studio:doc",
        },
      ],
    };
    useHub.setState({
      sessions: [teamSession],
      respondTeam,
      plugins: [{ id: "lumo.figma", enabled: true } as never],
    });
    mock.call.mockImplementation(async (command) =>
      command === "host_team_control"
        ? {
            id: "team",
            sessionId: "task",
            revision: 1,
            teamRun: teamSession.teamRun,
            execution: null,
            status: "idle",
          }
        : undefined,
    );
    await useHub.getState().send("请调整这个节点", [], { mentionIds: ["design:ref-node"] });
    expect(respondTeam).not.toHaveBeenCalled();
    expect(mock.call).toHaveBeenCalledWith(
      "host_team_control",
      expect.objectContaining({
        action: "guide",
        user: expect.objectContaining({
          mentionIds: ["design:ref-node"],
          blocks: [expect.objectContaining({ text: "请调整这个节点" })],
        }),
      }),
    );
    expect(useHub.getState().sessions[0].messages.at(-1)?.mentionIds).toEqual(["design:ref-node"]);
  });
  it("preserves host event time for progress age across replay and ignores log heartbeats", () => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          status: "thinking",
          messages: [
            {
              id: "pending",
              role: "assistant",
              name: "Claude",
              agentId: "claude",
              runId: "r",
              blocks: [],
              status: "thinking",
              time: 1,
            },
          ],
        },
      ],
    });
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "text",
      at: 1000,
      data: { id: "t", text: "规划", delta: true },
    });
    expect(useHub.getState().sessions[0].messages[0].agentLastOutputAt).toBe(1000);
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "notice",
      at: 9000,
      data: { text: "connection alive" },
    });
    expect(useHub.getState().sessions[0].messages[0].agentLastOutputAt).toBe(1000);
    handleEvent({
      sessionId: "task",
      runId: "r",
      kind: "thought",
      at: 11000,
      data: { text: "正在检查依赖" },
    });
    expect(useHub.getState().sessions[0].messages[0].agentLastOutputAt).toBe(11000);
  });
  it("coalesces durable execution updates and recovers them from an earlier snapshot", async () => {
    const listeners = new Map<string, (event: { payload: unknown }) => void>();
    vi.mocked(listen).mockImplementation(async (name, callback) => {
      listeners.set(name, callback as (event: { payload: unknown }) => void);
      return () => {
        listeners.delete(name);
      };
    });
    const live: Session = {
      ...session(),
      status: "thinking",
      messages: [
        {
          id: "pending",
          role: "assistant",
          name: "Codex",
          agentId: "codex",
          runId: "r",
          blocks: [],
          status: "thinking",
          time: 1,
        },
      ],
    };
    const saved = { ...seed, sessions: [live], hostEventCursor: 0 };
    const files = [{ path: "report.md", additions: 3, deletions: 0 }];
    const records = (
      [
        ["agent.health", { state: "active", detail: "working" }],
        ["agent.commands", { commands: ["/compact"] }],
        ["agent.configuration", { model: "test-model" }],
        ["agent.usage", { scope: "run", scopeId: "r", totalTokens: 12 }],
        ["agent.quota", { limits: [] }],
        ["execution.files", { runId: "r", files }],
        ["queue.files", { runId: "r", files: [] }],
        ["team.files", { runId: "r", files }],
        ["agent.goal", { status: "active", tokensUsed: 12 }],
      ] as const
    ).map(([kind, data], index) => ({
      sequence: index + 1,
      commandId: "r",
      sessionId: live.id,
      kind,
      data,
      at: index + 1,
    }));
    let replay = false;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") return saved;
      if (command === "host_event_replay") {
        return replay && args.cursor === 0
          ? { ...emptyReplay(records.length), events: records }
          : emptyReplay(args.cursor);
      }
      if (command === "host_command_receipt") return { status: "running" };
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    vi.useFakeTimers();
    try {
      await useHub.getState().init();
      await useHub.getState().save();
      mock.call.mockClear();
      for (const record of records) {
        listeners.get("host-record")!({ payload: record });
        await vi.advanceTimersByTimeAsync(500);
      }
      const saves = () => mock.call.mock.calls.filter(([command]) => command === "save_state");
      expect(saves()).toHaveLength(0);
      const state = useHub.getState();
      expect(state.hostEventCursor).toBe(records.length);
      expect(state.sessions[0].messages[0]).toMatchObject({
        agentHealth: { state: "active" },
        agentConfiguration: { model: "test-model" },
        fileChanges: files,
      });
      expect(Object.values(state.usageRecords)[0]?.totalTokens).toBe(12);
      expect(state.agentQuotas.codex?.limits).toEqual([]);
      await vi.advanceTimersByTimeAsync(20_000 - 500 * records.length);
      expect(saves()).toHaveLength(1);
      expect(saves()[0][1].snapshot).toMatchObject({
        hostEventCursor: records.length,
        sessions: [{ messages: [{ fileChanges: files }] }],
      });
      replay = true;
      await useHub.getState().init();
      const recovered = useHub.getState();
      expect(recovered.hostEventCursor).toBe(records.length);
      expect(recovered.sessions[0].messages[0]).toMatchObject({
        agentHealth: { state: "active" },
        fileChanges: files,
      });
      expect(Object.values(recovered.usageRecords)[0]?.totalTokens).toBe(12);
      expect(recovered.agentQuotas.codex?.limits).toEqual([]);
      await recovered.save();
      mock.call.mockClear();
      listeners.get("host-record")!({
        payload: {
          ...records.at(-1),
          sequence: records.length + 1,
          data: { status: "complete", tokensUsed: 15 },
        },
      });
      await vi.advanceTimersByTimeAsync(400);
      expect(saves()).toHaveLength(1);
      expect(saves()[0][1].snapshot.hostEventCursor).toBe(records.length + 1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("saves the one-time role catalog migration and keeps removed specialists removed after restart", async () => {
    const original = {
      ...seed,
      roleCatalogVersion: undefined,
      roles: seed.roles.slice(0, 3),
      hostEventCursor: 0,
    };
    mock.call.mockImplementation(async (command, args) =>
      command === "load_state"
        ? original
        : command === "host_event_replay"
          ? emptyReplay(args.cursor)
          : command === "detect_agents" || command === "scan_resources"
            ? []
            : "",
    );
    await useHub.getState().init();
    expect(useHub.getState().roles.some((r) => r.id === "qa-lead")).toBe(true);
    useHub.getState().update({ roles: useHub.getState().roles.filter((r) => r.id !== "qa-lead") });
    await useHub.getState().save();
    const saved = structuredClone(
      mock.call.mock.calls.filter((c) => c[0] === "save_state").at(-1)![1].snapshot,
    );
    expect(saved.roleCatalogVersion).toBe(ROLE_CATALOG_VERSION);
    mock.call.mockImplementation(async (command, args) =>
      command === "load_state"
        ? saved
        : command === "host_event_replay"
          ? emptyReplay(args.cursor)
          : command === "detect_agents" || command === "scan_resources"
            ? []
            : "",
    );
    await useHub.getState().init();
    expect(useHub.getState().roles.some((r) => r.id === "qa-lead")).toBe(false);
    useHub.setState({ detections: [{ id: "codex", installed: true }] });
    const team = useHub.getState().newSession("team");
    expect(team?.roleIds).toEqual([]);
  });
  it("records CLI readiness once without replacing the native conversation on command updates", () => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          status: "thinking",
          messages: [
            {
              id: "pending",
              role: "assistant",
              name: "Claude",
              agentId: "claude",
              runId: "r",
              blocks: [],
              status: "thinking",
              time: 1,
            },
          ],
        },
      ],
    });
    handleEvent({ sessionId: "task", runId: "r", kind: "session", data: { id: "native" } });
    const ready = useHub.getState().sessions[0].messages[0].agentReadyAt;
    expect(ready).toBeGreaterThan(0);
    handleEvent({ sessionId: "task", runId: "r", kind: "commands", data: { commands: [] } });
    expect(useHub.getState().sessions[0].messages[0].agentReadyAt).toBe(ready);
    expect(Object.values(useHub.getState().sessions[0].nativeIds)).toContain("native");
  });
  it("records preparation, readiness and first output as separate metadata-only timings", async () => {
    await useHub.getState().send("startup timing check");
    const phases = mock.phase.mock.calls.map((args) => args[1]);
    expect(phases.filter((p) => p === "agent_prepare")).toHaveLength(1);
    expect(phases.filter((p) => p === "agent_ready")).toHaveLength(1);
    expect(phases.filter((p) => p === "agent_first_output")).toHaveLength(1);
    const message = useHub.getState().sessions[0].messages.find((m) => m.role === "assistant")!;
    expect(message.agentFirstOutputAt).toBeGreaterThanOrEqual(message.agentReadyAt!);
    expect(JSON.stringify(mock.phase.mock.calls)).not.toContain("startup timing check");
  });
  it("replays a running Cursor permission switch before saving and restores the default after restart", async () => {
    const running: Session = {
      ...session(),
      agentId: "cursor",
      status: "approval",
      permissionMode: "ask",
      nativeIds: { cursor: "native-thread" },
      messages: [
        {
          id: "reply",
          role: "assistant",
          name: "Cursor",
          time: 1,
          runId: "run",
          status: "approval",
          blocks: [],
          approval: { id: "approval", title: "MCP tool", input: {}, question: false },
        },
      ],
    };
    const events: StoredHostEvent[] = [];
    const record = (kind: string, data: Record<string, unknown>) => {
      events.push({
        kind,
        data,
        sequence: events.length + 1,
        commandId: kind === "session.changed" ? "settings" : "run",
        sessionId: "task",
        at: events.length + 1,
      });
    };
    let saved = {
      ...seed,
      sessions: [running, { ...session(), id: "other", permissionMode: "ask" as const }],
    };
    const beforePermissionChange = saved;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") return saved;
      if (command === "host_event_replay") {
        return { ...emptyReplay(events.length), events: events.slice(args.cursor) };
      }
      if (command === "host_command_receipt") return { status: "running" };
      if (command === "set_session_permission") {
        record("session.changed", {
          revision: 1,
          mutation: {
            create: [],
            invalidateNative: ["task"],
            changes: [{ collection: "sessions", id: "task", value: { permissionMode: "full" } }],
          },
        });
        record("agent.approval_resolved", { id: "approval" });
        record("agent.text", { id: "result", text: "MCP completed", delta: true });
        record("agent.done", { status: "completed" });
      }
      if (command === "save_state") {
        // The native writer rejects a renderer that has not consumed the settings event.
        if (events.length && args.snapshot.hostSessionRevision !== 1)
          throw Error("会话列表尚未同步宿主变更");
        saved = structuredClone(args.snapshot);
      }
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    await setSessionPermission("task", "full");
    expect(saved.defaultPermissionMode).toBe("full");
    expect(saved.hostSessionRevision).toBe(1);
    expect(saved.hostEventCursor).toBe(4);
    expect(saved.sessions[0]).toMatchObject({
      permissionMode: "full",
      nativeIds: {},
      status: "completed",
      messages: [{ id: "reply", status: "completed", blocks: [{ text: "MCP completed" }] }],
    });
    expect(saved.sessions[0].messages[0].approval).toBeUndefined();
    expect(saved.sessions[1].permissionMode).toBe("ask");
    useHub.setState({ ...seed });
    await useHub.getState().init();
    expect(useHub.getState().defaultPermissionMode).toBe("full");
    expect(useHub.getState().newSession()?.permissionMode).toBe("full");

    // A renderer that failed to save the settings event can still recover
    // the old transcript, the permission change and the subsequent result.
    saved = beforePermissionChange;
    useHub.setState({ ...seed });
    await useHub.getState().init();
    expect(useHub.getState().hostSessionRevision).toBe(1);
    expect(useHub.getState().hostEventCursor).toBe(4);
    expect(useHub.getState().sessions[0]).toMatchObject({
      permissionMode: "full",
      status: "completed",
      messages: [{ id: "reply", status: "completed" }],
    });
    expect(useHub.getState().sessions[0].messages[0].approval).toBeUndefined();
  });
  it("saves a permission preference before a conversation is created", async () => {
    useHub.setState({ sessions: [], activeSession: "" });
    await setSessionPermission("", "ask");
    expect(mock.call.mock.calls.some((c) => c[0] === "set_session_permission")).toBe(false);
    expect(useHub.getState().newSession()?.permissionMode).toBe("ask");
  });
  it("serializes rapid permission changes and remembers the last confirmed mode", async () => {
    const original = {
      ...seed,
      sessions: [
        {
          ...session(),
          permissionMode: "ask",
          messages: [{ id: "m", role: "user", name: "User", time: 1, blocks: [] }],
        },
      ],
    };
    const events: StoredHostEvent[] = [];
    let finishFull!: () => void;
    let disk = original;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") return disk;
      if (command === "host_event_replay")
        return { ...emptyReplay(events.length), events: events.slice(args.cursor) };
      if (command === "set_session_permission") {
        const revision = events.length + 1;
        events.push({
          kind: "session.changed",
          sequence: revision,
          at: revision,
          commandId: `c${revision}`,
          sessionId: "task",
          data: {
            revision,
            mutation: {
              create: [],
              invalidateNative: ["task"],
              changes: [
                { collection: "sessions", id: "task", value: { permissionMode: args.mode } },
              ],
            },
          },
        });
        if (args.mode === "full")
          await new Promise<void>((resolve) => {
            finishFull = resolve;
          });
      }
      if (command === "save_state") disk = structuredClone(args.snapshot);
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    const first = setSessionPermission("task", "full");
    await vi.waitFor(() => expect(finishFull).toBeTypeOf("function"));
    const second = setSessionPermission("task", "ask");
    await Promise.resolve();
    expect(events).toHaveLength(1);
    finishFull();
    await Promise.all([first, second]);
    expect(disk.sessions[0].permissionMode).toBe("ask");
    expect(disk.defaultPermissionMode).toBe("ask");
    expect(useHub.getState().newSession()?.permissionMode).toBe("ask");
  });
  it("recovers a structural event that raced local removal and keeps unrelated edits", async () => {
    const original = {
      ...seed,
      workspaces: [{ id: "work", name: "Original project", path: "/project" }],
      sessions: [
        { ...session(), permissionMode: "ask" as const },
        { ...session(), id: "other" },
      ],
    };
    const disk = {
      ...original,
      workspaces: [{ ...original.workspaces[0], name: "Persisted external change" }],
      hostSessionRevision: 1,
      sessions: [
        {
          ...original.sessions[0],
          permissionMode: "full" as const,
          nativeContextInvalidated: { commandId: "permission" },
        },
        original.sessions[1],
      ],
    };
    const events: StoredHostEvent[] = [
      {
        sequence: 1,
        commandId: "permission",
        sessionId: "task",
        kind: "session.changed",
        at: 1,
        data: {
          revision: 1,
          mutation: {
            create: [],
            invalidateNative: ["task"],
            changes: [{ collection: "sessions", id: "task", value: { permissionMode: "full" } }],
          },
        },
      },
      {
        sequence: 2,
        commandId: "other-event",
        sessionId: "other",
        kind: "agent.notice",
        at: 2,
        data: { message: "next event" },
      },
    ];
    let committed = false;
    let savedWorkspaces = original.workspaces;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") {
        if (!args.reconcile) return original;
        args.reconcile(disk);
        return disk;
      }
      if (command === "host_event_replay")
        return committed
          ? { ...emptyReplay(events.length), events: events.slice(args.cursor) }
          : emptyReplay(args.cursor);
      if (command === "save_state") savedWorkspaces = args.snapshot.workspaces;
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    await useHub.getState().save();
    expect(syncTaskConfiguration()).toBeUndefined();
    useHub.getState().removeSession("task");
    useHub.getState().renameSession("other", "Unrelated local edit");
    committed = true;
    await syncHostEvents();
    const state = useHub.getState();
    expect(state.workspaces).toEqual(disk.workspaces);
    savedWorkspaces = disk.workspaces;
    state.update({ workspaces: original.workspaces });
    const beforeDispatch = syncTaskConfiguration();
    expect(beforeDispatch).toBeInstanceOf(Promise);
    await beforeDispatch;
    expect(savedWorkspaces).toEqual(original.workspaces);
    expect(state.hostEventCursor).toBe(2);
    expect(state.hostSessionRevision).toBe(1);
    expect(state.sessions.find((s) => s.id === "task")?.permissionMode).toBe("full");
    expect(state.sessions.find((s) => s.id === "other")?.name).toBe("Unrelated local edit");
  });
  it("replays a settings revision that raced a save and retries with the latest state", async () => {
    const saved = { ...seed, sessions: [{ ...session(), permissionMode: "ask" }] };
    const event: StoredHostEvent = {
      sequence: 1,
      commandId: "permission",
      sessionId: "task",
      kind: "session.changed",
      at: 1,
      data: {
        revision: 1,
        mutation: {
          create: [],
          invalidateNative: ["task"],
          changes: [{ collection: "sessions", id: "task", value: { permissionMode: "full" } }],
        },
      },
    };
    let committed = false;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") return saved;
      if (command === "host_event_replay")
        return committed && args.cursor === 0
          ? { ...emptyReplay(1), events: [event] }
          : emptyReplay(args.cursor);
      if (command === "save_state" && args.snapshot.hostSessionRevision === 0) {
        committed = true;
        throw Error("会话列表尚未同步宿主变更，请同步后重试；已发布会话未被覆盖");
      }
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    useHub.getState().update({ defaultPermissionMode: "ask" });
    await useHub.getState().save();
    const saves = mock.call.mock.calls.filter(([command]) => command === "save_state");
    expect(saves).toHaveLength(2);
    expect(saves[1][1].snapshot).toMatchObject({
      hostSessionRevision: 1,
      hostEventCursor: 1,
      defaultPermissionMode: "ask",
      sessions: [{ permissionMode: "full" }],
    });
  });
  it("saves a CLI chat after replay has already added output to its on-disk creation", async () => {
    const created = session();
    const event: StoredHostEvent = {
      sequence: 1,
      commandId: "cli-create",
      sessionId: created.id,
      kind: "session.changed",
      at: 1,
      data: { revision: 1, mutation: { create: [created], invalidateNative: [] } },
    };
    const original = { ...seed, sessions: [], hostSessionRevision: 0, hostEventCursor: 0 };
    const disk = { ...original, sessions: [created], hostSessionRevision: 1 };
    let published = false;
    let refreshed = false;
    let saved: any;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") {
        if (!args.reconcile) return original;
        args.reconcile(disk);
        refreshed = true;
        return disk;
      }
      if (command === "host_event_replay")
        return published && args.cursor === 0
          ? { ...emptyReplay(1), events: [event] }
          : emptyReplay(args.cursor);
      if (command === "save_state") {
        if (published && !refreshed) throw "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖";
        saved = args.snapshot;
      }
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    published = true;
    await syncHostEvents();
    const message = { id: "m", role: "user" as const, name: "User", time: 2, blocks: [] };
    useHub.getState().update({ sessions: [{ ...created, messages: [message] }] });
    await useHub.getState().save();
    expect(refreshed).toBe(true);
    expect(saved.hostSessionRevision).toBe(1);
    expect(saved.hostEventCursor).toBe(1);
    expect(saved.sessions).toEqual([{ ...created, messages: [message] }]);
  });
  it("preserves another conversation when a permission revision races a newer history generation", async () => {
    const original = {
      ...seed,
      sessions: [
        { ...session(), permissionMode: "ask" as const },
        { ...session(), id: "other" },
      ],
    };
    const event: StoredHostEvent = {
      sequence: 1,
      commandId: "permission",
      sessionId: "task",
      kind: "session.changed",
      at: 1,
      data: {
        revision: 1,
        mutation: {
          create: [],
          invalidateNative: ["task"],
          changes: [{ collection: "sessions", id: "task", value: { permissionMode: "full" } }],
        },
      },
    };
    const updatedOther = {
      ...original.sessions[1],
      name: "New title",
      messages: [
        {
          id: "new",
          role: "user",
          name: "User",
          time: 3,
          blocks: [{ id: "content", type: "text", text: "New message" }],
        },
      ],
    };
    const disk = {
      ...original,
      hostSessionRevision: 1,
      sessions: [
        {
          ...original.sessions[0],
          permissionMode: "full",
          nativeContextInvalidated: { commandId: "permission" },
        },
        updatedOther,
      ],
    };
    let committed = false;
    let refreshed = false;
    let final: any;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") {
        if (!args.reconcile) return original;
        args.reconcile(disk);
        refreshed = true;
        return disk;
      }
      if (command === "host_event_replay")
        return committed && args.cursor === 0
          ? { ...emptyReplay(1), events: [event] }
          : emptyReplay(args.cursor);
      if (command === "save_state") {
        if (!committed) {
          committed = true;
          throw Error("会话列表尚未同步宿主变更");
        }
        if (!refreshed) throw "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖";
        final = args.snapshot;
      }
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    useHub.getState().update({ defaultPermissionMode: "full" });
    await useHub.getState().save();
    expect(final.hostSessionRevision).toBe(1);
    expect(final.hostEventCursor).toBe(1);
    expect(final.sessions[0].permissionMode).toBe("full");
    expect(final.sessions[1]).toEqual(updatedOther);
  });
  it("persists the real notification receipt together with a concurrent edit to its plan", async () => {
    const task = {
      id: "plan",
      name: "Daily",
      prompt: "fixture",
      agentId: "codex",
      profileId: "",
      workspaceId: "work",
      permissionMode: "ask" as const,
      frequency: "once" as const,
      time: "2020-01-01T00:00",
      intervalMinutes: 5,
      nextRun: 0,
      enabled: false,
      runs: [
        {
          id: "receipt",
          sessionId: "task",
          started: 1,
          status: "completed" as const,
          notification: { state: "pending" as const, channelIds: ["webhook"] },
          result: { text: "Done", files: [] },
        },
      ],
    };
    let disk = { ...seed, sessions: [session()], schedules: [task] };
    let conflict = false;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") {
        args.reconcile?.(disk);
        conflict = false;
        return disk;
      }
      if (command === "host_event_replay") return emptyReplay(args.cursor);
      if (command === "notification_deliver") {
        disk = {
          ...disk,
          schedules: [{ ...disk.schedules[0], name: "Renamed by another operation" }],
        };
        conflict = true;
        return [{ channelId: "webhook", name: "Local webhook", status: "sent", at: 2 }];
      }
      if (command === "save_state") {
        if (conflict) throw "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖";
        disk = structuredClone(args.snapshot);
      }
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    await flushScheduledNotifications();
    await flushScheduledNotifications();
    expect(disk.schedules[0]).toMatchObject({
      name: "Renamed by another operation",
      runs: [
        { notification: { state: "sent", receipts: [{ channelId: "webhook", status: "sent" }] } },
      ],
    });
    expect(
      mock.call.mock.calls.filter(([command]) => command === "notification_deliver"),
    ).toHaveLength(1);
  });
  it.each([
    "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖",
    "保存期间会话发生变化，请同步后重试",
  ])(
    "refreshes the guarded disk generation and merges disjoint edits after %s",
    async (conflict) => {
      const original = { ...seed, sessions: [session()] };
      const disk = {
        ...original,
        sessions: [session(), { ...session(), id: "other", name: "Saved by the host" }],
      };
      let refreshed = false;
      mock.call.mockImplementation(async (command, args) => {
        if (command === "load_state") {
          if (!args.reconcile) return original;
          args.reconcile(disk);
          refreshed = true;
          return disk;
        }
        if (command === "host_event_replay") return emptyReplay(args.cursor);
        if (command === "save_state" && !refreshed) throw conflict;
        if (command === "detect_agents" || command === "scan_resources") return [];
      });
      await useHub.getState().init();
      useHub.getState().update({
        activeSession: "task",
        defaultPermissionMode: "full",
        sessions: [{ ...useHub.getState().sessions[0], name: "Local conversation edit" }],
      });
      await useHub.getState().save();
      const writes = mock.call.mock.calls.filter(([command]) => command === "save_state");
      expect(writes).toHaveLength(2);
      expect(writes[1][1].snapshot).toMatchObject({
        activeSession: "task",
        defaultPermissionMode: "full",
        sessions: [{ id: "task", name: "Local conversation edit" }, { id: "other" }],
      });
      expect(useHub.getState().sessions.map((s) => s.id)).toEqual(["task", "other"]);
      expect(useHub.getState().notice).toBe("");
    },
  );
  it("keeps the local edit and refuses to overwrite a concurrent edit to the same field", async () => {
    const original = { ...seed, sessions: [session()] };
    const disk = { ...original, sessions: [{ ...session(), name: "Other writer" }] };
    const conflict = "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖";
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") {
        if (!args.reconcile) return original;
        args.reconcile(disk);
        return disk;
      }
      if (command === "host_event_replay") return emptyReplay(args.cursor);
      if (command === "save_state") throw conflict;
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    useHub.getState().update({ sessions: [{ ...session(), name: "Local edit" }] });
    await expect(useHub.getState().save()).rejects.toBe(conflict);
    expect(mock.call.mock.calls.filter(([command]) => command === "save_state")).toHaveLength(1);
    expect(useHub.getState().sessions[0].name).toBe("Local edit");
    expect(disk.sessions[0].name).toBe("Other writer");
  });
  it("preserves concurrent conversation changes when opening an unread result", async () => {
    const completed: Session = {
      ...session(),
      status: "completed",
      messages: [
        {
          id: "reply",
          role: "assistant",
          name: "Agent",
          time: 1,
          finishedAt: 2,
          status: "completed",
          blocks: [{ id: "text", type: "text", text: "Original result" }],
        },
      ],
    };
    const original = { ...seed, sessions: [completed] };
    const disk = { ...original, sessions: [{ ...completed, name: "Renamed while opening" }] };
    let refreshed = false;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") {
        if (!args.reconcile) return original;
        args.reconcile(disk);
        refreshed = true;
        return disk;
      }
      if (command === "host_event_replay") return emptyReplay(args.cursor);
      if (command === "save_state" && !refreshed)
        throw "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖";
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    expect(useHub.getState().markSessionViewed("task")).toBe(true);
    const viewedResultId = useHub.getState().sessions[0].viewedResultId;
    expect(viewedResultId).toBeTruthy();
    await useHub.getState().save();
    expect(useHub.getState().sessions[0]).toMatchObject({
      name: "Renamed while opening",
      viewedResultId,
      messages: completed.messages,
    });
  });
  it("does not change the remembered mode when the native permission update fails", async () => {
    mock.call.mockImplementation(async (command, args) => {
      if (command === "host_event_replay") return emptyReplay(args.cursor);
      if (command === "set_session_permission") throw Error("failed");
    });
    await expect(setSessionPermission("task", "full")).rejects.toThrow("failed");
    expect(useHub.getState().defaultPermissionMode).toBe("auto");
  });
  it("reconciles an already committed permission event even if a live process update failed", async () => {
    const original = {
      ...seed,
      sessions: [
        {
          ...session(),
          permissionMode: "ask",
          messages: [{ id: "m", role: "user", name: "User", time: 1, blocks: [] }],
        },
      ],
    };
    let committed = false;
    const event: StoredHostEvent = {
      sequence: 1,
      commandId: "permission",
      sessionId: "task",
      kind: "session.changed",
      at: 1,
      data: {
        revision: 1,
        mutation: {
          create: [],
          invalidateNative: ["task"],
          changes: [{ collection: "sessions", id: "task", value: { permissionMode: "full" } }],
        },
      },
    };
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") return original;
      if (command === "host_event_replay")
        return committed && args.cursor === 0
          ? { ...emptyReplay(1), events: [event] }
          : emptyReplay(args.cursor);
      if (command === "set_session_permission") {
        committed = true;
        throw Error("live process disconnected");
      }
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    await expect(setSessionPermission("task", "full", { rememberDefault: false })).rejects.toThrow(
      "live process disconnected",
    );
    expect(useHub.getState().sessions[0].permissionMode).toBe("full");
    expect(useHub.getState().hostEventCursor).toBe(1);
    expect(useHub.getState().defaultPermissionMode).toBe(original.defaultPermissionMode);
    await useHub.getState().save();
    expect(
      mock.call.mock.calls.filter(([command]) => command === "save_state").at(-1)?.[1].snapshot
        .hostSessionRevision,
    ).toBe(1);
  });
  it("uses the committed baseline when a later host projection failed before a history conflict", async () => {
    let disk = { ...seed, sessions: [session()] };
    let first = true,
      conflict = false;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "load_state") {
        args.reconcile?.(disk);
        conflict = false;
        return disk;
      }
      if (command === "host_event_replay") return emptyReplay(args.cursor);
      if (command === "save_state") {
        if (conflict) throw "会话已由其他操作更新，请重新载入后重试，原数据未被覆盖";
        disk = structuredClone(args.snapshot);
        if (first) {
          first = false;
          throw new SnapshotCommittedError("projection unavailable");
        }
      }
      if (command === "detect_agents" || command === "scan_resources") return [];
    });
    await useHub.getState().init();
    useHub.getState().renameSession("task", "Committed title");
    await expect(useHub.getState().save()).rejects.toThrow("projection unavailable");
    disk = { ...disk, sessions: [{ ...disk.sessions[0], name: "External title after commit" }] };
    conflict = true;
    useHub.getState().update({ sidebarWidth: 321 });
    await useHub.getState().save();
    expect(disk.sessions[0].name).toBe("External title after commit");
    expect(disk.sidebarWidth).toBe(321);
  });
  it("migrates only the selected old conversation's explicit preference", () => {
    expect(
      permissionPreference({
        activeSession: "task",
        sessions: [{ ...session(), permissionMode: "full" }],
      }),
    ).toBe("full");
    expect(
      permissionPreference({
        activeSession: "missing",
        sessions: [{ ...session(), permissionMode: "full" }],
      }),
    ).toBe("auto");
    expect(
      permissionPreference({
        defaultPermissionMode: "ask",
        activeSession: "task",
        sessions: [{ ...session(), permissionMode: "full" }],
      }),
    ).toBe("ask");
  });
  it("counts live Agent results once and ignores duplicate terminal events", async () => {
    await useHub.getState().send("synthetic task");
    const request = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
    handleEvent({
      runId: request.runId,
      sessionId: "task",
      kind: "done",
      data: { status: "completed" },
    });
    expect(mock.outcome.mock.calls).toEqual([["completed", "codex"]]);
    expect(mock.feature.mock.calls).toEqual([["feature_task"]]);
  });
  it("classifies scheduled requests separately and does not recount queued requests", async () => {
    useHub.setState({ sessions: [{ ...session(), scheduleId: "daily" }] });
    await useHub.getState().send("scheduled request");
    expect(mock.feature.mock.calls).toEqual([["feature_schedule"]]);
    await useHub
      .getState()
      .send("previously accepted queue item", [], { queuedMessageId: "queued" });
    expect(mock.feature).toHaveBeenCalledOnce();
  });
  it("counts direct and catalog knowledge searches once as tool arguments arrive", async () => {
    mock.call.mockImplementation(async (command, args) => {
      if (command !== "run_agent") return;
      const request = args.request;
      const tool = (data) =>
        handleEvent({ runId: request.runId, sessionId: "task", kind: "tool", data });
      tool({ id: "direct", name: "mcp__knowledge__knowledge_search", status: "running" });
      tool({ id: "direct", name: "mcp__knowledge__knowledge_search", status: "completed" });
      tool({ id: "catalog", name: "mcp__lumo_tools__tools_read", status: "running" });
      const input = JSON.stringify({
        module: "knowledge",
        tool: "knowledge_search",
        arguments: { query: "private text" },
      });
      tool({ id: "catalog", name: "mcp__lumo_tools__tools_read", input, status: "running" });
      tool({ id: "catalog", name: "mcp__lumo_tools__tools_read", input, status: "completed" });
      tool({
        id: "other",
        name: "mcp__lumo_tools__tools_read",
        input: { module: "memory", tool: "search" },
      });
      complete(request);
    });
    await useHub.getState().send("inspect knowledge");
    expect(mock.feature.mock.calls).toEqual([
      ["feature_task"],
      ["feature_knowledge"],
      ["feature_knowledge"],
    ]);
  });
  it("counts a launch failure once even if its terminal error event arrived first", async () => {
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const request = args!.request as Record<string, unknown>;
      handleEvent({
        runId: String(request.runId),
        sessionId: "task",
        kind: "done",
        data: { status: "error" },
      });
      throw new Error("synthetic launch failure");
    });
    await useHub.getState().send("synthetic task");
    expect(mock.outcome.mock.calls).toEqual([["error", "codex"]]);
  });
  it("records an invocation failure when no terminal event was emitted", async () => {
    mock.call.mockImplementation(async (command: string) => {
      if (command === "run_agent") throw new Error("synthetic invocation failure");
    });
    await useHub.getState().send("synthetic task");
    expect(mock.outcome.mock.calls).toEqual([["error", "codex"]]);
    expect(useHub.getState().sessions[0].messages.find((m) => m.role === "user")?.status).toBe(
      "error",
    );
    mock.call.mockImplementation(async (command, args) => {
      if (command === "run_agent") complete(args.request);
    });
    await useHub.getState().send("success after failure");
    expect(useHub.getState().sessions[0].status).toBe("completed");
    expect(useHub.getState().sessions[0].messages.find((m) => m.role === "user")?.status).toBe(
      "error",
    );
  });
  it("passes the selected native model without creating a provider profile", async () => {
    useHub.setState({
      sessions: [{ ...session(), nativeModel: "gpt-fixture" }],
    });
    await useHub.getState().send("Inspect");
    const request = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
    expect(request.nativeModel).toBe("gpt-fixture");
    expect(request.profile).toBeNull();
  });
  it("continues a goal until the native agent reports completion and keeps a single user request", async () => {
    let turns = 0;
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const request = args!.request as Record<string, unknown>;
      const turn = ++turns;
      queueMicrotask(() =>
        handleEvent({
          runId: String(request.runId),
          sessionId: "task",
          kind: "goal",
          data: {
            status: turn === 2 ? "complete" : "active",
            tokensUsed: turn * 50,
          },
        }),
      );
      complete(request, turn === 2 ? "Verified result" : "First implementation");
    });
    await useHub.getState().send("/goal build and verify");
    const current = useHub.getState().sessions[0];
    expect(turns).toBe(2);
    expect(current.execution).toBeUndefined();
    expect(current.messages.filter((m) => m.role === "user")).toHaveLength(1);
    const requests = mock.call.mock.calls.filter((c) => c[0] === "run_agent");
    expect(requests[0][1].request.goal.origin).toBe("user");
    expect(requests[1][1].request.goal.origin).toBe("automatic");
  });
  it("resumes a blocked goal clarification in the same execution session", async () => {
    const executionId = "blocked-goal";
    const requests: Record<string, unknown>[] = [];
    useHub.setState({
      sessions: [
        {
          ...session(),
          status: "completed",
          execution: {
            id: executionId,
            kind: "goal",
            objective: "继续完成并验证目标",
            status: "blocked",
            detail: "需要补充信息或外部条件，处理后继续。",
            createdAt: 0,
            elapsedMs: 100,
            iterations: 1,
          },
        },
      ],
    });
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const request = args!.request as Record<string, unknown>;
      requests.push(request);
      complete(request, "澄清已收到并完成验证\n<lumo-goal>complete</lumo-goal>");
    });

    await useHub.getState().send("澄清：可以使用现有 Docker 环境继续验证");

    expect(requests).toHaveLength(1);
    expect(requests[0].sessionId).toBe("task");
    expect(String(requests[0].prompt)).toContain("可以使用现有 Docker 环境继续验证");
    expect(useHub.getState().sessions[0].execution).toBeUndefined();
    expect(useHub.getState().sessions[0].messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(
      useHub.getState().sessions[0].messages.find((m) => m.role === "assistant")?.executionId,
    ).toBe(executionId);
  });
  it.each([
    { kind: "loop", status: "paused", editMessageId: undefined },
    { kind: "goal", status: "blocked", editMessageId: "original" },
  ] as const)("does not restart a $status $kind when sending an ordinary turn", async (test) => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          messages: [
            {
              id: "original",
              role: "user",
              name: "你",
              time: 1,
              blocks: [{ id: "original-text", type: "text", text: "旧消息" }],
            },
          ],
          execution: {
            id: "workflow",
            kind: test.kind,
            status: test.status,
            hostManaged: true,
            objective: "验证工作流",
            createdAt: 0,
            elapsedMs: 100,
            iterations: 1,
          },
        },
      ],
    });
    await useHub.getState().send("普通会话消息", undefined, { editMessageId: test.editMessageId });
    expect(mock.call.mock.calls.map(([command]) => command)).not.toContain("host_execution_guide");
    expect(mock.call.mock.calls.map(([command]) => command)).toContain("run_agent");
    if (!test.editMessageId) expect(useHub.getState().sessions[0].execution?.status).toBe("paused");
  });
  it("retries a failed goal as a fresh goal generation and removes its failure bar after completion", async () => {
    let turns = 0;
    const requests: Record<string, unknown>[] = [];
    mock.call.mockImplementation(async (command, args) => {
      if (command !== "run_agent") return;
      const request = args.request;
      requests.push(request);
      if (++turns === 1)
        queueMicrotask(() =>
          handleEvent({
            runId: request.runId,
            sessionId: "task",
            kind: "done",
            data: { status: "error" },
          }),
        );
      else complete(request, "Verified\n<lumo-goal>complete</lumo-goal>");
    });
    await useHub.getState().send("/goal implement and verify");
    const failed = useHub.getState().sessions[0];
    expect(failed.execution?.status).toBe("error");
    await useHub.getState().send("implement and verify", [], {
      retryMessageId: failed.messages.find((message) => message.role === "user")!.id,
    });
    expect(requests[1].goal).toMatchObject({ objective: "implement and verify", origin: "user" });
    expect(useHub.getState().sessions[0].execution).toBeUndefined();
    expect(useHub.getState().sessions[0].status).toBe("completed");
  });
  it("runs a loop once per due time, prevents duplicate launches and pauses future executions", async () => {
    await useHub.getState().send("/loop 10s inspect status");
    let current = useHub.getState().sessions[0];
    expect(current.execution).toMatchObject({
      kind: "loop",
      status: "active",
      iterations: 1,
      intervalMs: 10000,
    });
    expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(1);
    useHub.setState({
      sessions: [
        {
          ...current,
          execution: { ...current.execution!, nextRun: Date.now() - 1 },
        },
      ],
    });
    await Promise.all([useHub.getState().tickExecutions(), useHub.getState().tickExecutions()]);
    await vi.waitFor(() => expect(useHub.getState().sessions[0].execution?.iterations).toBe(2));
    expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(2);
    await useHub.getState().controlExecution("task", "pause");
    current = useHub.getState().sessions[0];
    expect(current.execution?.status).toBe("paused");
    await useHub.getState().tickExecutions();
    expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(2);
  });
  it("ignores a paused generation's late goal events and treats resume as a user action", async () => {
    const requests: Record<string, unknown>[] = [];
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "run_agent") requests.push(args!.request as Record<string, unknown>);
    });
    const firstRun = useHub.getState().send("/goal build and verify");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const current = useHub.getState().sessions[0];
    useHub.setState({
      sessions: [
        {
          ...current,
          execution: {
            ...current.execution!,
            iterations: 3,
            origin: "automatic",
          },
        },
      ],
    });
    const oldGeneration = current.execution!.id;
    await useHub.getState().controlExecution("task", "pause");
    await useHub.getState().controlExecution("task", "resume");
    expect(useHub.getState().sessions[0].execution!.id).not.toBe(oldGeneration);
    const event = { runId: String(requests[0].runId), sessionId: "task" };
    handleEvent({ ...event, kind: "goal", data: { status: "complete" } });
    handleEvent({ ...event, kind: "done", data: { status: "cancelled" } });
    await firstRun;
    expect(useHub.getState().sessions[0].execution!.status).toBe("active");
    await useHub.getState().tickExecutions();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect((requests[1].goal as { origin: string }).origin).toBe("user");
    handleEvent({
      runId: String(requests[1].runId),
      sessionId: "task",
      kind: "goal",
      data: { status: "complete" },
    });
    complete(requests[1]);
    await vi.waitFor(() => expect(useHub.getState().sessions[0].execution).toBeUndefined());
  });
  it("keeps Lumo messages while discarding shared native session ids on storage migration", async () => {
    const saved = {
      ...seed,
      version: 1,
      agentStateVersion: undefined,
      petEnabled: false,
      sessions: [
        {
          ...session(),
          nativeIds: { "codex//": "shared-thread" },
          messages: [
            {
              id: "history",
              name: "你",
              role: "user",
              time: 1,
              blocks: [
                {
                  id: "body",
                  type: "text",
                  text: "Existing Lumo conversation",
                },
              ],
            },
          ],
        },
      ],
    };
    mock.call.mockImplementation(async (command: string, args) =>
      command === "load_state"
        ? saved
        : command === "host_event_replay"
          ? emptyReplay(args.cursor)
          : command === "detect_agents"
            ? []
            : command === "scan_resources"
              ? { resources: [], libraryRoot: "" }
              : undefined,
    );
    await useHub.getState().init();
    const migrated = useHub.getState().sessions[0];
    expect(migrated.nativeIds).toEqual({});
    expect(migrated.messages[0].blocks[0].text).toBe("Existing Lumo conversation");
    expect(useHub.getState().agentStateVersion).toBe(1);
    expect(mock.outcome).not.toHaveBeenCalled();
  });
  it("publishes only active tasks to the pet, including tasks waiting for approval", async () => {
    useHub.setState({
      petEnabled: true,
      sessions: ["thinking", "approval", "completed", "error", "cancelled", "idle"].map(
        (status) => ({
          ...session(),
          id: status,
          status: status as Session["status"],
        }),
      ),
    });
    publishPet();
    await vi.waitFor(() =>
      expect(emit).toHaveBeenLastCalledWith(
        "companion-status",
        expect.objectContaining({
          count: 2,
          status: "approval",
          tasks: [
            expect.objectContaining({ id: "approval", status: "approval" }),
            expect.objectContaining({ id: "thinking", status: "thinking" }),
          ],
        }),
      ),
    );
    useHub.setState({ sessions: [{ ...session(), status: "completed" }] });
    publishPet();
    await vi.waitFor(() =>
      expect(emit).toHaveBeenLastCalledWith(
        "companion-status",
        expect.objectContaining({ count: 0, tasks: [] }),
      ),
    );
  });
  it("cancels pet updates when the companion is disabled", async () => {
    vi.useFakeTimers();
    try {
      useHub.setState({ petEnabled: true });
      publishPet();
      useHub.setState({ petEnabled: false });
      publishPet();
      await vi.advanceTimersByTimeAsync(100);
      expect(emit).not.toHaveBeenCalledWith("companion-status", expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps a stream delta and its final text once, and resumes the native thread", async () => {
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "run_agent") {
        const request = args!.request as Record<string, unknown>;
        queueMicrotask(() => {
          for (const event of [
            { kind: "session", data: { id: "native-thread" } },
            {
              kind: "text",
              data: { id: "answer", text: "hello", delta: true },
            },
            {
              kind: "text",
              data: { id: "answer", text: " world", delta: true },
            },
            {
              kind: "text",
              data: { id: "answer", text: "hello world", delta: false },
            },
            { kind: "done", data: { status: "completed" } },
          ])
            handleEvent({
              runId: String(request.runId),
              sessionId: "task",
              ...event,
            });
        });
      }
    });
    await useHub.getState().send("one");
    expect(useHub.getState().sessions[0].messages[1].blocks[0].text).toBe("hello world");
    await useHub.getState().send("two");
    const calls = mock.call.mock.calls.filter((c) => c[0] === "run_agent");
    expect(calls[1][1].request.resumeId).toBe("native-thread");
  });
  it("plans tasks, shares each dependency result and lets the coordinator review delivery", async () => {
    useHub.setState({ sessions: [session("team")] });
    let turn = 0;
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const responses = [
        '需求分工<lumo-team>{"state":"continue","tasks":[{"id":"spec","title":"需求","instruction":"写清验收","roleId":"architect","dependsOn":[],"access":"read","paths":[]},{"id":"check","title":"验收","instruction":"检查需求","roleId":"reviewer","dependsOn":["spec"],"access":"read","paths":[]}]}</lumo-team>',
        'SPEC_RESULT<lumo-team>{"state":"complete","tasks":[]}</lumo-team>',
        'CHECK_RESULT<lumo-team>{"state":"complete","tasks":[]}</lumo-team>',
        '交付已验证<lumo-team>{"state":"complete","tasks":[]}</lumo-team>',
      ];
      complete(args!.request as Record<string, unknown>, responses[turn++]);
    });
    await useHub.getState().send("Discuss architecture");
    const runs = mock.call.mock.calls.filter((c) => c[0] === "run_agent");
    expect(runs).toHaveLength(4);
    expect(mock.feature.mock.calls).toEqual([["feature_team"]]);
    expect(runs[2][1].request.instructions).toContain("审阅者");
    expect(runs[2][1].request.prompt).toContain("架构师: SPEC_RESULT");
    expect(runs[2][1].request.prompt).toContain("## 原始目标（完整）\nDiscuss architecture");
    expect(runs[2][1].request.prompt.match(/Discuss architecture/g)).toHaveLength(1);
    expect(runs[2][1].request.prompt).not.toContain("## 最新用户补充");
    expect(runs[2][1].request.prompt).not.toMatch(/\n{3,}/);
    expect(runs[2][1].request.prompt).not.toContain("<lumo-team>");
    expect(runs[3][1].request.prompt).toContain("CHECK_RESULT");
    expect(useHub.getState().sessions[0].teamRun?.status).toBe("complete");
    expect(useHub.getState().sessions[0].status).toBe("completed");
  });
  it("stops the team on a failed member and discards late output", async () => {
    useHub.setState({ sessions: [session("team")] });
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "run_agent") {
        const req = args!.request as Record<string, unknown>;
        queueMicrotask(() => {
          handleEvent({
            runId: String(req.runId),
            sessionId: "task",
            kind: "done",
            data: { status: "error", error: "provider offline" },
          });
          handleEvent({
            runId: String(req.runId),
            sessionId: "task",
            kind: "text",
            data: { text: "late", id: "late", delta: true },
          });
        });
      }
    });
    await useHub.getState().send("Discuss");
    expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(1);
    expect(useHub.getState().sessions[0].status).toBe("error");
    expect(JSON.stringify(useHub.getState().sessions)).not.toContain("late");
  });
  it("isolates resources from other workspaces", async () => {
    useHub.setState({
      resources: [
        {
          id: "a",
          name: "local",
          kind: "rule",
          path: "/fixture/AGENTS.md",
          content: "local-rule",
          enabled: true,
        },
        {
          id: "b",
          name: "elsewhere",
          kind: "rule",
          path: "/private/AGENTS.md",
          content: "private-unrelated",
          enabled: true,
        },
      ],
    });
    await useHub.getState().send("Inspect");
    const req = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
    expect(req.instructions).toContain("local-rule");
    expect(req.instructions).not.toContain("private-unrelated");
  });
  it("invalidates native history when adapter or model configuration changes", () => {
    useHub.setState({
      sessions: [{ ...session(), nativeIds: { "codex//": "old" } }],
    });
    useHub.getState().update({ agents: [...seed.agents] });
    expect(useHub.getState().sessions[0].nativeIds).toEqual({});
  });
  it("allows a configured Anthropic model to launch a Codex task through host adaptation", async () => {
    useHub.setState({
      profiles: [
        {
          id: "anthropic",
          name: "shared model",
          protocol: "anthropic",
          baseUrl: "https://example.com",
          model: "x",
          hasKey: true,
        },
      ],
      sessions: [{ ...session(), profileId: "anthropic" }],
    });
    await useHub.getState().send("test");
    expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(1);
    const request = mock.call.mock.calls.find((c) => c[0] === "run_agent")?.[1].request;
    expect(request.profile.protocol).toBe("anthropic");
    expect(request.agent.protocol).toBe("codex");
    expect(useHub.getState().sessions[0].status).toBe("completed");
  });
  it("returns sessions and team roles to native configuration when a model is removed", () => {
    useHub.setState({
      sessions: [{ ...session(), profileId: "removed" }],
      roles: seed.roles.map((r) => ({ ...r, profileId: "removed" })),
    });
    useHub.getState().update({ profiles: [] });
    expect(useHub.getState().sessions[0].profileId).toBe("");
    expect(useHub.getState().roles.every((r) => r.profileId === "")).toBe(true);
  });
});

describe("Optional workspace and attachments", () => {
  it("uses a managed directory and delivers file/image metadata without a workspace", async () => {
    useHub.setState({
      activeWorkspace: "",
      sessions: [{ ...session(), workspaceId: "" }],
    });
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "session_directory") return "/managed/chat-task";
      if (command === "run_agent") complete(args!.request as Record<string, unknown>);
    });
    const attachments = [
      {
        id: "image",
        name: "image.png",
        path: "/managed/image.png",
        mime: "image/png",
        size: 100,
      },
    ];
    await useHub.getState().send("", attachments);
    const request = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
    expect(request.cwd).toBe("/managed/chat-task");
    expect(request.attachments).toEqual(attachments);
    expect(useHub.getState().sessions[0].messages[0].attachments).toEqual(attachments);
    expect(useHub.getState().sessions[0].status).toBe("completed");
  });
  it("uses the run's captured session key when the UI switches profiles while running", async () => {
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const req = args!.request as Record<string, unknown>;
      const before = useHub.getState().sessions[0];
      useHub.setState({
        sessions: [{ ...before, profileId: "changed-in-settings" }],
      });
      complete(req);
    });
    await useHub.getState().send("test");
    const t = useHub.getState().sessions[0];
    expect(Object.keys(t.nativeIds)).toEqual([t.messages[1].nativeKey]);
    expect(Object.keys(t.nativeIds)[0]).not.toContain("changed-in-settings");
  });
});

describe("Directed team work and composer context", () => {
  it("switches the next turn between Agent and team execution using the same history", async () => {
    await useHub.getState().send("第一轮对话");
    const firstTurn = useHub.getState().sessions[0].messages;

    setSessionMode("task", "team");
    await useHub.getState().send("请审阅上一轮结果", [], { mentionIds: ["reviewer"] });
    const teamSession = useHub.getState().sessions[0];
    expect(teamSession.messages.slice(0, firstTurn.length)).toEqual(firstTurn);
    expect(teamSession.teamRun?.status).toBe("complete");
    expect(teamSession.messages.some((message) => message.roleId === "reviewer")).toBe(true);

    setSessionMode("task", "single");
    await useHub.getState().send("总结刚才的协作");
    const runs = mock.call.mock.calls.filter(([command]) => command === "run_agent");
    expect(runs).toHaveLength(3);
    expect(runs[1][1].request.prompt).toContain("第一轮对话");
    expect(runs[2][1].request).toMatchObject({ resumeId: null });
    expect(runs[2][1].request.prompt).toContain("请审阅上一轮结果");
    const current = useHub.getState().sessions[0];
    expect(current.messages.slice(0, teamSession.messages.length)).toEqual(teamSession.messages);
    expect(current.messages.at(-1)?.teamRunId).toBeUndefined();
  });
  it("runs only explicitly mentioned members once, retaining the rest of the team", async () => {
    useHub.setState({ sessions: [session("team")] });
    await useHub.getState().send('[@ id="reviewer" label="审阅者"] 检查方案', [], {
      mentionIds: ["reviewer"],
    });
    const runs = mock.call.mock.calls.filter((c) => c[0] === "run_agent");
    expect(runs).toHaveLength(1);
    expect(runs[0][1].request.instructions).toContain("审阅者");
    expect(runs[0][1].request.prompt).toContain("@审阅者 检查方案");
    expect(useHub.getState().sessions[0].roleIds).toEqual(["architect", "reviewer"]);
  });
  it("pauses and resumes the unfinished task without replaying completed work, rejecting late events", async () => {
    useHub.setState({ sessions: [session("team")] });
    const requests: Record<string, unknown>[] = [];
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const request = args!.request as Record<string, unknown>;
      requests.push(request);
      if (requests.length === 1)
        complete(
          request,
          '计划<lumo-team>{"state":"continue","tasks":[{"id":"build","roleId":"reviewer","title":"执行任务","instruction":"检查方案","dependsOn":[],"access":"read","paths":[]}]}</lumo-team>',
        );
      if (requests.length > 2)
        complete(request, '已完成<lumo-team>{"state":"complete","tasks":[]}</lumo-team>');
    });
    const job = useHub.getState().send("完成方案");
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const oldGeneration = useHub.getState().sessions[0].teamRun!.id;
    await useHub.getState().controlTeam("task", "pause");
    await job;
    expect(useHub.getState().sessions[0].teamRun!.status).toBe("paused");
    expect(useHub.getState().sessions[0].teamRun!.tasks[0].status).toBe("completed");
    await useHub.getState().controlTeam("task", "resume");
    expect(useHub.getState().sessions[0].teamRun!.id).not.toBe(oldGeneration);
    expect(requests).toHaveLength(4);
    handleEvent({
      runId: String(requests[1].runId),
      sessionId: "task",
      kind: "text",
      data: { id: "late", text: "LATE_OUTPUT", delta: true },
    });
    expect(JSON.stringify(useHub.getState().sessions)).not.toContain("LATE_OUTPUT");
    expect(useHub.getState().sessions[0].teamRun!.status).toBe("complete");
  });
  it("replans after a mid-task user supplement, keeps shared attachments and aggregate approvals", async () => {
    useHub.setState({ sessions: [session("team")] });
    const requests: Record<string, unknown>[] = [];
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const request = args!.request as Record<string, unknown>;
      requests.push(request);
      if (requests.length === 1)
        complete(
          request,
          '计划<lumo-team>{"state":"continue","tasks":[{"id":"a","roleId":"architect","title":"分析","instruction":"分析需求","dependsOn":[],"access":"read","paths":[]},{"id":"b","roleId":"reviewer","title":"审阅","instruction":"审阅需求","dependsOn":[],"access":"read","paths":[]},{"id":"later","roleId":"reviewer","title":"旧任务","instruction":"旧要求","dependsOn":["b"],"access":"read","paths":[]}]}</lumo-team>',
        );
      if (requests.length > 3)
        complete(request, '按补充交付<lumo-team>{"state":"complete","tasks":[]}</lumo-team>');
    });
    const attachment = {
      id: "a",
      name: "spec.png",
      path: "/fixture/spec.png",
      mime: "image/png",
      size: 1,
    };
    const job = useHub.getState().send("完成方案", [attachment]);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    handleEvent({
      runId: String(requests[1].runId),
      sessionId: "task",
      kind: "approval",
      data: { id: "approval", title: "确认" },
    });
    handleEvent({
      runId: String(requests[2].runId),
      sessionId: "task",
      kind: "text",
      data: { id: "result", text: "当前产物", delta: true },
    });
    expect(useHub.getState().sessions[0].status).toBe("approval");
    await useHub.getState().send("补充：增加移动端验收");
    complete(
      requests[1],
      '旧结果<lumo-team>{"state":"continue","tasks":[{"id":"stale","roleId":"reviewer","title":"过时安排","instruction":"旧要求","dependsOn":[],"access":"read","paths":[]}]}</lumo-team>',
    );
    complete(requests[2], '检查完成<lumo-team>{"state":"complete","tasks":[]}</lumo-team>');
    await job;
    expect(requests).toHaveLength(5);
    expect(requests[3].prompt).toContain("补充：增加移动端验收");
    expect(requests[3].attachments).toEqual([attachment]);
    const run = useHub.getState().sessions[0].teamRun!;
    expect(run.tasks.find((t) => t.id === "later")?.status).toBe("superseded");
    expect(run.tasks.some((t) => t.id === "stale")).toBe(false);
    expect(run.status).toBe("complete");
  });
  it("pauses and resumes a team goal through the execution controls without losing the task list", async () => {
    useHub.setState({ sessions: [session("team")] });
    const requests: Record<string, unknown>[] = [];
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const request = args!.request as Record<string, unknown>;
      requests.push(request);
      if (requests.length > 1)
        complete(request, '已完成<lumo-team>{"state":"complete","tasks":[]}</lumo-team>');
    });
    const job = useHub.getState().send("/goal 完成团队验收");
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await useHub.getState().controlExecution("task", "pause");
    await job;
    expect(useHub.getState().sessions[0].teamRun!.status).toBe("paused");
    await useHub.getState().controlExecution("task", "resume");
    await vi.waitFor(() => expect(useHub.getState().sessions[0].execution).toBeUndefined());
    expect(requests).toHaveLength(3);
    expect(useHub.getState().sessions[0].teamRun!.tasks).toHaveLength(2);
  });
  it("rejects a mention of a role removed from the library", async () => {
    useHub.setState({
      sessions: [session("team")],
      roles: seed.roles.filter((role) => role.id !== "builder"),
    });
    await useHub.getState().send("@工程师 检查", [], { mentionIds: ["builder"] });
    expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(0);
    expect(useHub.getState().sessions[0].messages).toHaveLength(0);
  });
  it("injects the selected skill, attaches knowledge retrieval without its full text, and passes the permission mode", async () => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          permissionMode: "ask",
          contextIds: ["skill", "knowledge"],
        },
      ],
      resources: [
        {
          id: "skill",
          name: "review",
          kind: "skill",
          path: "/fixture/.lumo/skills/review/SKILL.md",
          content: "SKILL_EXPLICIT_CONTENT",
          enabled: false,
        },
        {
          id: "knowledge",
          name: "docs",
          kind: "knowledge",
          path: "/fixture/.lumo/knowledge/docs.md",
          content: "KNOWLEDGE_EXPLICIT_CONTENT",
          enabled: false,
        },
      ],
    });
    await useHub.getState().send("review");
    const req = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
    expect(req.instructions).toContain("SKILL_EXPLICIT_CONTENT");
    expect(req.instructions).not.toContain("KNOWLEDGE_EXPLICIT_CONTENT");
    expect(req.prompt).not.toContain("KNOWLEDGE_EXPLICIT_CONTENT");
    expect(req.instructions).toContain("knowledge_search");
    expect(req.knowledgePaths).toEqual(["/fixture/.lumo/knowledge/docs.md"]);
    expect(req.permissionMode).toBe("ask");
  });
  it("separates native threads when the available knowledge scope changes", async () => {
    const resource = {
      id: "kb",
      name: "restricted",
      kind: "knowledge" as const,
      path: "/fixture/.lumo/knowledge/a.md",
      content: "BODY_MUST_NOT_BE_IN_PROMPT",
      enabled: true,
    };
    useHub.setState({ resources: [resource] });
    await useHub.getState().send("查询知识库");
    useHub.getState().update({ resources: [{ ...resource, enabled: false }] });
    await useHub.getState().send("普通任务");
    const requests = mock.call.mock.calls
      .filter((c) => c[0] === "run_agent")
      .map((c) => c[1].request);
    expect(requests[0].knowledgePaths).toEqual([resource.path]);
    expect(requests[0].instructions).not.toContain(resource.content);
    expect(requests[1].knowledgePaths).toEqual([]);
    expect(requests[1].resumeId).toBeNull();
    expect(requests[1].instructions).not.toContain("knowledge_search");
  });
  it("runs a scheduled session without switching or borrowing the visible session", async () => {
    useHub.setState({
      sessions: [
        session(),
        { ...session(), id: "other", permissionMode: "ask", agentId: "claude" },
      ],
    });
    mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== "run_agent") return;
      const req = args!.request as Record<string, unknown>;
      queueMicrotask(() =>
        handleEvent({
          runId: String(req.runId),
          sessionId: String(req.sessionId),
          kind: "done",
          data: { status: "completed" },
        }),
      );
    });
    await useHub.getState().send("background", [], { sessionId: "other" });
    expect(useHub.getState().activeSession).toBe("task");
    expect(useHub.getState().sessions[0].messages).toHaveLength(0);
    const req = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
    expect(req.agent.id).toBe("claude");
    expect(req.permissionMode).toBe("ask");
  });
});

describe("Session management", () => {
  it("persists pin, archive and restore without dropping history or pin state", async () => {
    const s = useHub.getState();
    s.pinSession("task");
    expect(useHub.getState().sessions[0].pinnedAt).toBeGreaterThan(0);
    s.archiveSession("task");
    expect(useHub.getState().activeSession).toBe("");
    expect(useHub.getState().sessions[0].archivedAt).toBeGreaterThan(0);
    await useHub.getState().save();
    const saved = mock.call.mock.calls.filter((c) => c[0] === "save_state").at(-1)![1].snapshot;
    expect(saved.sessions[0].archivedAt).toBeGreaterThan(0);
    s.archiveSession("task", false);
    expect(useHub.getState().sessions[0].archivedAt).toBeUndefined();
    expect(useHub.getState().sessions[0].pinnedAt).toBeGreaterThan(0);
    s.pinSession("task");
    expect(useHub.getState().sessions[0].pinnedAt).toBeUndefined();
  });
  it("keeps a renamed empty session title after its first message", async () => {
    useHub.getState().renameSession("task", "  我的需求  ");
    await useHub.getState().send("A new task");
    expect(useHub.getState().sessions[0].name).toBe("我的需求");
    useHub.getState().renameSession("task", " ");
    expect(useHub.getState().sessions[0].name).toBe("我的需求");
  });
  it("forks history independently and does not resume the source agent session", async () => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          nativeIds: { "codex//": "native-source" },
          pinnedAt: 1,
          archivedAt: 1,
          messages: [
            {
              id: "old",
              role: "user",
              name: "You",
              time: 1,
              blocks: [{ type: "text", text: "Shared context" }],
            },
          ],
        },
      ],
    });
    const fork = useHub.getState().forkSession("task")!;
    expect(fork.id).not.toBe("task");
    expect(fork.messages[0].id).not.toBe("old");
    expect(fork.nativeIds).toEqual({});
    expect(fork.archivedAt).toBeUndefined();
    expect(fork.pinnedAt).toBeUndefined();
    expect(fork.forkedFrom).toBe("task");
    await useHub.getState().send("Continue only in fork");
    const req = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
    expect(req.sessionId).toBe(fork.id);
    expect(req.resumeId).toBeNull();
    expect(req.prompt).toContain("Shared context");
    expect(useHub.getState().sessions.find((t) => t.id === "task")!.messages).toHaveLength(1);
  });
  it("blocks deletion of active work and allows archiving it without stopping", () => {
    useHub.setState({ sessions: [{ ...session(), status: "thinking" }] });
    useHub.getState().removeSession("task");
    expect(useHub.getState().sessions).toHaveLength(1);
    useHub.getState().archiveSession("task");
    expect(useHub.getState().sessions[0].status).toBe("thinking");
    expect(mock.call).not.toHaveBeenCalledWith("stop_agent", expect.anything());
    useHub.setState({ sessions: [{ ...session(), archivedAt: 1 }] });
    useHub.getState().removeSession("task");
    expect(useHub.getState().sessions).toHaveLength(0);
  });
});

it("Kiro CLI uses the standard ACP execution and installed-agent detection path", async () => {
  const kiro = useHub.getState().agents.find((a) => a.id === "kiro");
  expect(kiro).toMatchObject({ command: "kiro-cli", args: ["acp"], protocol: "acp" });
  useHub.setState({
    detections: [{ id: "kiro", installed: true }] as any,
    sessions: [{ ...session(), agentId: "kiro" }],
  });
  await useHub.getState().send("Kiro fixture task");
  const request = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
  expect(request.agent).toMatchObject({
    id: "kiro",
    command: "kiro-cli",
    args: ["acp"],
    protocol: "acp",
  });
  expect(useHub.getState().sessions[0].status).toBe("completed");
});

it("file project executes in its parent while explicitly targeting the selected file", async () => {
  useHub.setState({
    workspaces: [
      { id: "work", name: "report.pdf", path: "/fixture", filePath: "/fixture/report.pdf" },
    ],
  });
  await useHub.getState().send("review this document");
  const request = mock.call.mock.calls.find((c) => c[0] === "run_agent")![1].request;
  expect(request.cwd).toBe("/fixture");
  expect(request.instructions).toContain('"/fixture/report.pdf"');
  expect(request.instructions).toContain("父目录仅作为工具工作目录");
});

it("creates a new session directly under a known project and keeps ordinary new sessions independent", () => {
  const created = useHub.getState().newSession("single", "work")!;
  expect(created.workspaceId).toBe("work");
  expect(useHub.getState().activeWorkspace).toBe("work");
  expect(useHub.getState().newSession()!.workspaceId).toBe("");
});
it("preserves commentary and separate reasoning segments around later tool calls", () => {
  const s = session();
  s.status = "thinking";
  s.messages = [
    {
      id: "assistant",
      name: "Codex",
      role: "assistant",
      runId: "timeline",
      time: 1,
      status: "thinking",
      blocks: [],
    },
  ];
  useHub.setState({ sessions: [s] });
  const event = (kind: string, data: Record<string, unknown>) =>
    handleEvent({ runId: "timeline", sessionId: s.id, kind, data });
  event("thought", { text: "first thought" });
  event("text", { id: "comment-1", text: "first update", delta: true });
  for (let i = 0; i < 10; i++)
    event("tool", {
      id: `tool-${i}`,
      type: "commandExecution",
      command: `echo ${i}`,
      status: "idle",
    });
  event("thought", { text: "second thought" });
  event("text", { id: "comment-2", text: "second update", delta: true });
  const blocks = useHub.getState().sessions[0].messages[0].blocks;
  expect(blocks[0].text).toBe("first thought");
  expect(blocks[1].text).toBe("first update");
  expect(blocks.at(-2)!.text).toBe("second thought");
  expect(blocks.at(-1)!.text).toBe("second update");
  expect(blocks[0].id).not.toBe(blocks.at(-2)!.id);
});

it("keeps ACP streaming commentary after intervening tools instead of merging it above them", () => {
  const s = session();
  s.messages = [
    {
      id: "a",
      role: "assistant",
      name: "Cursor",
      runId: "acp-order",
      time: 1,
      status: "thinking",
      blocks: [],
    },
  ];
  useHub.setState({ sessions: [s] });
  const event = (kind: string, data: Record<string, unknown>) =>
    handleEvent({ runId: "acp-order", sessionId: s.id, kind, data });
  event("text", { id: "acp", text: "before ", delta: true });
  event("text", { id: "acp", text: "tool", delta: true });
  event("tool", { id: "t", type: "commandExecution", command: "pwd", status: "idle" });
  event("text", { id: "acp", text: "after ", delta: true });
  event("text", { id: "acp", text: "tool", delta: true });
  const blocks = useHub.getState().sessions[0].messages[0].blocks;
  expect(blocks.map((b) => b.type)).toEqual(["text", "tool", "text"]);
  expect(blocks[0].text).toBe("before tool");
  expect(blocks[2].text).toBe("after tool");
});

it("shares a false claim, independent rebuttal, and corrective handoff through the actual team store", async () => {
  useHub.setState({ sessions: [session("team")] });
  const directive = (tasks: unknown[] = [], state = "complete") =>
    "<lumo-team>" + JSON.stringify({ state, tasks }) + "</lumo-team>";
  const task = (id: string, roleId: string, dependsOn: string[] = []) => ({
    id,
    title: id,
    instruction: "Check the evidence, correct false claims",
    roleId,
    dependsOn,
    access: "read",
    paths: [],
  });
  const responses = [
    "Plan" +
      directive(
        [task("proposal", "architect"), task("verify", "reviewer", ["proposal"])],
        "continue",
      ),
    "UNVERIFIED: 2 + 2 = 5" + directive(),
    "REBUTTAL: 2 + 2 = 4. The proposal is wrong." +
      directive([task("correct", "architect", ["verify"])], "continue"),
    "CORRECTED: 2 + 2 = 4, verified by arithmetic." + directive(),
    "Final review accepts the correction." + directive(),
  ];
  let turn = 0;
  mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "run_agent")
      complete(args!.request as Record<string, unknown>, responses[turn++]);
  });
  await useHub.getState().send("Discuss and verify arithmetic");
  const calls = mock.call.mock.calls.filter((c) => c[0] === "run_agent");
  expect(calls).toHaveLength(5);
  expect(calls[2][1].request.prompt).toContain("UNVERIFIED: 2 + 2 = 5");
  expect(calls[3][1].request.prompt).toContain("REBUTTAL: 2 + 2 = 4");
  expect(calls[4][1].request.prompt).toContain("CORRECTED: 2 + 2 = 4");
  expect(useHub.getState().sessions[0].teamRun?.status).toBe("complete");
});

it("sends stop_agent to an executing peer when another parallel member exhausts quota", async () => {
  useHub.setState({ sessions: [session("team")] });
  let runCount = 0,
    peerRun = "";
  let peerReady!: () => void;
  const peerStarted = new Promise<void>((resolve) => {
    peerReady = resolve;
  });
  const task = (id: string, roleId: string, dependsOn: string[] = []) => ({
    id,
    title: id,
    instruction: id,
    roleId,
    dependsOn,
    access: "read",
    paths: [],
  });
  mock.call.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command !== "run_agent") return;
    const req = args!.request as Record<string, unknown>;
    runCount++;
    if (runCount === 1)
      complete(
        req,
        "Plan<lumo-team>" +
          JSON.stringify({
            state: "continue",
            tasks: [
              task("work-a", "architect"),
              task("work-b", "reviewer"),
              task("dependent", "architect", ["work-b"]),
            ],
          }) +
          "</lumo-team>",
      );
    else {
      // Concurrent preparation (including the history digest) may finish in
      // either order. Assign the quota failure by task identity, never call order.
      const taskId = useHub
        .getState()
        .sessions[0].messages.find((m) => m.runId === req.runId)?.teamTaskId;
      if (taskId === "work-a") {
        peerRun = String(req.runId);
        queueMicrotask(() => {
          handleEvent({
            runId: peerRun,
            sessionId: "task",
            kind: "text",
            data: { id: "partial", text: "peer is still working", delta: true },
          });
          peerReady();
        });
      } else if (taskId === "work-b") {
        await peerStarted;
        queueMicrotask(() =>
          handleEvent({
            runId: String(req.runId),
            sessionId: "task",
            kind: "done",
            data: { status: "error", error: "insufficient_quota: allowance exhausted" },
          }),
        );
      }
    }
  });
  await useHub.getState().send("Parallel quota test");
  expect(runCount).toBe(3);
  expect(peerRun).not.toBe("");
  expect(mock.call).toHaveBeenCalledWith("stop_agent", { runId: peerRun });
  const run = useHub.getState().sessions[0].teamRun!;
  expect(run.status).toBe("error");
  expect(run.tasks.find((t) => t.id === "work-a")?.status).toBe("cancelled");
  expect(run.tasks.find((t) => t.id === "dependent")?.status).toBe("pending");
  expect(JSON.stringify(useHub.getState().sessions)).toContain("insufficient_quota");
});

it("queues messages during execution and dispatches them once in FIFO order", async () => {
  let first: Record<string, unknown> | undefined;
  mock.call.mockImplementation(async (command, args) => {
    if (command !== "run_agent") return;
    if (!first) first = args.request;
    else complete(args.request, "queued reply");
  });
  const running = useHub.getState().send("first");
  await vi.waitFor(() => expect(first).toBeDefined());
  await useHub.getState().send("second");
  await useHub.getState().send("third");
  expect(useHub.getState().sessions[0].queuedMessages?.map((m) => m.blocks[0].text)).toEqual([
    "second",
    "third",
  ]);
  expect(
    useHub.getState().sessions[0].queuedMessages?.every((m) => m.guidanceObjective === "first"),
  ).toBe(true);
  expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(1);
  complete(first!, "first reply");
  await running;
  await vi.waitFor(() =>
    expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(3),
  );
  await vi.waitFor(() => expect(useHub.getState().sessions[0].status).toBe("completed"));
  expect(useHub.getState().sessions[0].queuedMessages).toEqual([]);
  expect(useHub.getState().sessions[0].messages.map((m) => m.role)).toEqual([
    "user",
    "assistant",
    "user",
    "assistant",
    "user",
    "assistant",
  ]);
  const followups = mock.call.mock.calls.filter((c) => c[0] === "run_agent").slice(1);
  expect(followups.every((c) => String(c[1].request.prompt).includes("原任务：\nfirst"))).toBe(
    true,
  );
});

it("keeps new names neutral until the Agent summarizes the task and preserves manual names", async () => {
  let request: Record<string, unknown> | undefined;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") request = args.request;
  });
  const job = useHub.getState().send("请帮我分析整个客户端架构并提出重构建议");
  await vi.waitFor(() => expect(request).toBeDefined());
  expect(useHub.getState().sessions[0].name).not.toContain("/goal");
  handleEvent({
    sessionId: "task",
    runId: String(request!.runId),
    kind: "session_title",
    data: { title: "客户端架构评审与重构" },
  });
  expect(useHub.getState().sessions[0].name).toBe("客户端架构评审与重构");
  useHub.getState().renameSession("task", "我的架构评审");
  handleEvent({
    sessionId: "task",
    runId: String(request!.runId),
    kind: "session_title",
    data: { title: "不应覆盖手动名称" },
  });
  expect(useHub.getState().sessions[0].name).toBe("我的架构评审");
  complete(request!, "完成");
  await job;
});

it("keeps guided output after the latest user message and preserves earlier segments", async () => {
  let request: Record<string, unknown> | undefined;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") request = args.request;
  });
  const job = useHub.getState().send("first");
  await vi.waitFor(() => expect(request).toBeDefined());
  const event = (kind: string, data: Record<string, unknown>) =>
    handleEvent({ sessionId: "task", runId: String(request!.runId), kind, data });
  event("text", { id: "same", text: "earlier", delta: true });
  await useHub.getState().send("guide", [], { immediate: true });
  expect(mock.call).toHaveBeenCalledWith(
    "steer_agent",
    expect.objectContaining({ text: expect.stringContaining("用户补充：\nguide") }),
  );
  event("text", { id: "same", text: "later", delta: true });
  event("tool", {
    id: "shell",
    name: "Bash",
    input: { command: "pwd" },
    output: "here",
    status: "idle",
  });
  complete(request!, "end");
  await job;
  const messages = useHub.getState().sessions[0].messages;
  expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(messages[2].guidanceObjective).toBe("first");
  expect(messages[2].blocks[0].text).toBe("guide");
  expect(messages[1].blocks[0].text).toBe("earlier");
  expect(messages[3].blocks[0].text).toBe("later");
  expect(
    messages.filter((m) => m.role === "assistant").every((m) => m.status === "completed"),
  ).toBe(true);
});

it("falls back to interrupt and resume when native steering is unavailable", async () => {
  let request: Record<string, unknown> | undefined;
  let launches = 0;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") {
      launches++;
      request = args.request;
      if (launches > 1) complete(request!, "resumed");
    }
    if (command === "steer_agent") throw Error("unsupported");
    if (command === "stop_agent")
      queueMicrotask(() =>
        handleEvent({
          sessionId: "task",
          runId: args.runId,
          kind: "done",
          data: { status: "cancelled" },
        }),
      );
  });
  const job = useHub.getState().send("first");
  await vi.waitFor(() => expect(request).toBeDefined());
  await useHub.getState().send("guide", [], { immediate: true });
  await job;
  await vi.waitFor(() => expect(launches).toBe(2));
  await vi.waitFor(() => expect(useHub.getState().sessions[0].status).toBe("completed"));
  expect(
    useHub
      .getState()
      .sessions[0].messages.filter((m) => m.role === "user")
      .map((m) => m.blocks[0].text),
  ).toEqual(["first", "guide"]);
  expect(String(request!.prompt)).toContain("原任务：\nfirst");
  expect(String(request!.prompt)).toContain("不得将原任务缩减为只处理最新消息");
});

it("preserves output before more than 250 tool calls", async () => {
  let request: Record<string, unknown> | undefined;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") request = args.request;
  });
  const job = useHub.getState().send("many tools");
  await vi.waitFor(() => expect(request).toBeDefined());
  handleEvent({
    sessionId: "task",
    runId: String(request!.runId),
    kind: "text",
    data: { id: "opening", text: "keep this" },
  });
  for (let i = 0; i < 260; i++)
    handleEvent({
      sessionId: "task",
      runId: String(request!.runId),
      kind: "tool",
      data: { id: "tool-" + i, name: "Read" },
    });
  complete(request!);
  await job;
  expect(useHub.getState().sessions[0].messages[1].blocks[0].text).toBe("keep this");
});

it("registering a project never moves the active conversation, including busy sessions", async () => {
  mock.pickDirectory.mockResolvedValue("/new-project");
  useHub.setState({
    sessions: [
      {
        ...session(),
        status: "thinking",
        messages: [
          {
            id: "u",
            role: "user",
            name: "你",
            time: 1,
            blocks: [{ id: "x", type: "text", text: "original" }],
          },
        ],
      },
    ],
  });
  const choosing = useHub.getState().addWorkspace();
  const project = { id: "new-project", name: "新项目", path: "/new-project", roots: [] };
  useHub.getState().update({ workspaces: [...useHub.getState().workspaces, project] });
  closeProjectEditor(project);
  await choosing;
  expect(useHub.getState().activeSession).toBe("task");
  expect(useHub.getState().activeWorkspace).toBe("work");
  expect(useHub.getState().sessions[0].workspaceId).toBe("work");
  expect(useHub.getState().workspaces.some((w) => w.path === "/new-project")).toBe(true);
});

it("explicitly choosing a different project creates a new session after the original has messages", async () => {
  mock.pickDirectory.mockResolvedValue("/new-project");
  useHub.setState({
    sessions: [
      {
        ...session(),
        messages: [
          {
            id: "u",
            role: "user",
            name: "你",
            time: 1,
            blocks: [{ id: "x", type: "text", text: "original" }],
          },
        ],
      },
    ],
  });
  const choosing = useHub.getState().addWorkspace("directory", true);
  const project = { id: "new-project", name: "新项目", path: "/new-project", roots: [] };
  useHub.getState().update({ workspaces: [...useHub.getState().workspaces, project] });
  closeProjectEditor(project);
  await choosing;
  expect(useHub.getState().sessions.find((t) => t.id === "task")!.workspaceId).toBe("work");
  expect(useHub.getState().activeSession).not.toBe("task");
  expect(useHub.getState().sessions[0].messages).toEqual([]);
});

it("reserves the user turn before a steering adapter streams prior to its RPC response", async () => {
  let req: Record<string, unknown> | undefined;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") req = args.request;
    if (command === "steer_agent")
      handleEvent({
        sessionId: "task",
        runId: args.runId,
        kind: "text",
        data: { id: "answer", text: "early guided output", delta: true },
      });
  });
  const first = useHub.getState().send("first");
  await vi.waitFor(() => expect(req).toBeDefined());
  await useHub.getState().send("guide", [], { immediate: true });
  const messages = useHub.getState().sessions[0].messages;
  expect(messages[2].role).toBe("user");
  expect(messages[2].blocks[0].text).toBe("guide");
  expect(messages[3].role).toBe("assistant");
  expect(messages[3].blocks[0].text).toBe("early guided output");
  complete(req!);
  await first;
});

it("holds the edited queue head until save and preserves its attachments", async () => {
  let first: Record<string, unknown> | undefined;
  let launches = 0;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") {
      launches++;
      if (launches === 1) first = args.request;
      else complete(args.request, "queued completed");
    }
  });
  const running = useHub.getState().send("first");
  await vi.waitFor(() => expect(first).toBeDefined());
  const attachment = {
    id: "design",
    name: "设计.json",
    path: "/local/design.json",
    size: 2,
    mime: "text/plain",
  };
  await useHub.getState().send("original", [attachment]);
  await useHub.getState().send("last");
  const queued = useHub.getState().sessions[0].queuedMessages![0];
  useHub.getState().setQueueEditing("task", queued.id, true);
  complete(first!);
  await running;
  expect(launches).toBe(1);
  expect(useHub.getState().editQueued("task", queued.id, "edited")).toBe(true);
  expect(useHub.getState().sessions[0].queuedMessages![0].attachments).toEqual([attachment]);
  useHub.getState().setQueueEditing("task", queued.id, false);
  await vi.waitFor(() => expect(launches).toBe(3));
  await vi.waitFor(() => expect(useHub.getState().sessions[0].status).toBe("completed"));
  expect(
    useHub
      .getState()
      .sessions[0].messages.filter((m) => m.role === "user")
      .map((m) => m.blocks[0].text),
  ).toEqual(["first", "edited", "last"]);
  expect(useHub.getState().editQueued("task", queued.id, "too late")).toBe(false);
});

it("continues an unmarked non-native goal automatically and removes it only after verified completion", async () => {
  const agent = { ...useHub.getState().agents[0], id: "fixture-goal", protocol: "acp" as const };
  useHub.setState({
    agents: [agent],
    detections: [{ id: agent.id, installed: true }],
    sessions: [{ ...session(), agentId: agent.id }],
  });
  let turns = 0;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") {
      turns++;
      complete(
        args.request,
        turns === 1
          ? "已完成第一步，继续执行下一步"
          : "已实现并验证\n<lumo-goal>complete</lumo-goal>",
      );
    }
  });
  await useHub.getState().send("/goal 实现并测试");
  expect(turns).toBe(2);
  expect(useHub.getState().sessions[0].execution).toBeUndefined();
  expect(useHub.getState().sessions[0].status).toBe("completed");
});
it("a stream update preserves unrelated sessions and completed messages by reference", () => {
  const stable = {
    id: "old",
    role: "assistant" as const,
    name: "Agent",
    time: 1,
    status: "idle" as const,
    blocks: [{ id: "text", type: "text" as const, text: "历史回复" }],
  };
  const active = {
    ...stable,
    id: "active",
    runId: "stream-run",
    status: "thinking" as const,
    blocks: [],
  };
  const other = { ...session(), id: "other" };
  useHub.setState({ sessions: [{ ...session(), messages: [stable, active] }, other] });
  handleEvent({
    sessionId: "task",
    runId: "stream-run",
    kind: "text",
    data: { id: "response", text: "新内容", delta: true },
  });
  expect(useHub.getState().sessions[1]).toBe(other);
  expect(useHub.getState().sessions[0].messages[0]).toBe(stable);
});
it("manual and scenario rules are scoped to matching tasks and slash references", async () => {
  const { serializeRule } = await import("../src/lib/rules");
  const base = { kind: "rule" as const, enabled: true };
  useHub.setState({
    resources: [
      { ...base, id: "always", name: "始终", path: "/fixture/always.md", content: "ALWAYS_RULE" },
      {
        ...base,
        id: "manual",
        name: "手动",
        path: "/fixture/manual.md",
        content: serializeRule("MANUAL_RULE", "manual", [], ""),
      },
      {
        ...base,
        id: "ui",
        name: "界面",
        path: "/fixture/ui.md",
        content: serializeRule("UI_RULE", "scenario", ["ui"], ""),
      },
    ],
  });
  await useHub.getState().send("数据库迁移", [], { mentionIds: ["resource:manual"] });
  let req = mock.call.mock.calls.filter((c) => c[0] === "run_agent").at(-1)![1].request;
  expect(req.instructions).toContain("ALWAYS_RULE");
  expect(req.instructions).toContain("MANUAL_RULE");
  expect(req.instructions).not.toContain("UI_RULE");
  await useHub.getState().send("修复 UI 页面布局");
  req = mock.call.mock.calls.filter((c) => c[0] === "run_agent").at(-1)![1].request;
  expect(req.instructions).toContain("UI_RULE");
  expect(req.instructions).not.toContain("MANUAL_RULE");
});

it("restores a terminal host projection without relaunching the waiting task or recounting its outcome", async () => {
  let request: Record<string, unknown> | undefined;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") request = args.request;
  });
  const job = useHub.getState().send("snapshot task");
  await vi.waitFor(() => expect(request).toBeDefined());
  const recovered = JSON.parse(JSON.stringify(useHub.getState()));
  recovered.hostEventCursor = 15;
  recovered.sessions[0].status = "completed";
  recovered.sessions[0].nativeIds = { "codex//": "canonical-thread" };
  const assistant = recovered.sessions[0].messages.find(
    (m: { role: string }) => m.role === "assistant",
  );
  assistant.status = "completed";
  assistant.blocks = [{ id: "answer", type: "text", text: "canonical recovered answer" }];
  useHub.setState({ page: "settings", tool: "browser" });
  restoreHostSnapshot(recovered);
  await job;
  expect(mock.call.mock.calls.filter((c) => c[0] === "run_agent")).toHaveLength(1);
  expect(mock.outcome).not.toHaveBeenCalled();
  expect(useHub.getState().hostEventCursor).toBe(15);
  expect(useHub.getState().sessions[0].nativeIds).toEqual({ "codex//": "canonical-thread" });
  expect(useHub.getState().sessions[0].messages.at(-1)!.blocks[0].text).toBe(
    "canonical recovered answer",
  );
  expect(useHub.getState().page).toBe("settings");
  expect(useHub.getState().tool).toBe("browser");
  handleEvent({
    sessionId: "task",
    runId: String(request!.runId),
    kind: "done",
    data: { status: "idle" },
  });
  expect(mock.outcome).not.toHaveBeenCalled();
});
it("does not mutate the current workspace if a recovered snapshot is invalid", () => {
  const original = useHub.getState();
  const broken = { ...original, hostEventCursor: 7, sessions: null };
  expect(() =>
    restoreHostSnapshot(broken as unknown as import("../src/lib/types").Snapshot),
  ).toThrow("快照格式无效");
  expect(useHub.getState()).toBe(original);
});

it("keeps native historical retry output at its original position after renderer-local retry state is gone", () => {
  const oldUser = {
    id: "old-user",
    role: "user" as const,
    name: "你",
    time: 1,
    blocks: [{ id: "u", type: "text" as const, text: "original" }],
  };
  const reply = {
    id: "retry-reply",
    role: "assistant" as const,
    name: "Agent",
    agentId: "codex",
    nativeKey: "codex/default",
    retryOf: "old-user",
    runId: "retry-run",
    status: "thinking" as const,
    time: 2,
    blocks: [],
  };
  const laterUser = { ...oldUser, id: "later-user", time: 3 };
  const laterReply = {
    ...reply,
    id: "later-reply",
    runId: "later-run",
    retryOf: undefined,
    status: "idle" as const,
    time: 4,
  };
  useHub.setState({
    sessions: [
      {
        ...session(),
        messages: [oldUser, reply, laterUser, laterReply],
        nativeIds: { "codex/default": "later-thread" },
        status: "thinking",
      },
    ],
  });
  handleEvent({
    sessionId: "task",
    runId: "retry-run",
    kind: "session",
    data: { id: "historical-thread" },
  });
  handleEvent({
    sessionId: "task",
    runId: "retry-run",
    kind: "text",
    data: { id: "answer", text: "retry output", delta: true },
  });
  expect(useHub.getState().sessions[0].messages.map((m) => m.id)).toEqual([
    "old-user",
    "retry-reply",
    "later-user",
    "later-reply",
  ]);
  expect(
    useHub.getState().sessions[0].messages[1].blocks.some((b) => b.text === "retry output"),
  ).toBe(true);
  expect(useHub.getState().sessions[0].nativeIds["codex/default"]).toBeUndefined();
});

it("persists a promoted project after completion, archiving and snapshot reload", async () => {
  const workspaces = [
    { id: "first", name: "First", path: "/first" },
    { id: "work", name: "Working", path: "/work" },
  ];
  useHub.setState({ workspaces, sessions: [session()] });
  useHub.getState().update({ sessions: [{ ...session(), status: "thinking" }] });
  expect(useHub.getState().workspaces.map((w) => w.id)).toEqual(["work", "first"]);
  useHub.getState().update({ sessions: [{ ...session(), status: "idle" }] });
  useHub.getState().update({ sessions: [{ ...session(), archivedAt: 100 }] });
  await useHub.getState().save();
  const stored = mock.call.mock.calls.filter((c) => c[0] === "save_state").at(-1)![1].snapshot;
  expect(stored.workspaces.map((w: any) => w.id)).toEqual(["work", "first"]);
  useHub.setState({ ...stored });
  expect(useHub.getState().workspaces.map((w) => w.id)).toEqual(["work", "first"]);
});

it("does not publish or save an unchanged resource scan during repeated navigation", async () => {
  const resource = {
    id: "nav-rule",
    kind: "rule" as const,
    name: "Rule",
    path: "/fixture/project/rule.md",
    content: "unchanged",
    enabled: false,
  };
  const resources = [resource];
  useHub.setState({
    libraryRoot: "/fixture/library",
    resources,
    workspaces: [{ id: "work", name: "Project", path: "/fixture/project" }],
  });
  mock.call.mockImplementation(async (command, args) =>
    command === "scan_resources" && args.cwd === "/fixture/project"
      ? [{ ...resource, enabled: true }]
      : [],
  );
  const updates = vi.fn();
  const unsubscribe = useHub.subscribe(updates);
  try {
    await Promise.all([useHub.getState().scan(), useHub.getState().scan()]);
    expect(mock.call.mock.calls.filter((call) => call[0] === "scan_resources")).toHaveLength(2);
    expect(useHub.getState().resources).toBe(resources);
    expect(updates).not.toHaveBeenCalled();
    expect(mock.call.mock.calls.some((call) => call[0] === "save_state")).toBe(false);
  } finally {
    unsubscribe();
  }
});

it("merges a delayed scan into the current workspace resources without reverting a user toggle", async () => {
  let finish!: (resources: unknown[]) => void;
  const first = {
    id: "first-rule",
    kind: "rule" as const,
    name: "First",
    path: "/fixture/project/rule.md",
    content: "first",
    enabled: true,
  };
  useHub.setState({
    libraryRoot: "/fixture/library",
    resources: [first],
    workspaces: [{ id: "work", name: "Project", path: "/fixture/project" }],
  });
  mock.call.mockImplementation(async (command, args) => {
    if (command === "scan_resources" && args.cwd === "/fixture/project")
      return new Promise((resolve) => {
        finish = resolve;
      });
    return [];
  });
  const scan = useHub.getState().scan();
  const second = { ...first, id: "second-rule", path: "/other/rule.md" };
  useHub.setState({ resources: [{ ...first, enabled: false }, second] });
  finish([{ ...first, content: "changed" }]);
  await scan;
  expect(useHub.getState().resources).toEqual([
    second,
    { ...first, content: "changed", enabled: false },
  ]);
});
it("edits a historical message in place and preserves later turns", async () => {
  const accepted = vi.fn();
  let runningRequest: Record<string, unknown> | undefined;
  mock.call.mockImplementation(async (command, args) => {
    if (command === "run_agent") runningRequest = args.request;
  });
  const attachment = (name: string) => ({
    id: name,
    name,
    path: `/fixture/${name}`,
    mime: "text/plain",
    size: 12,
  });
  const originalFile = attachment("original.txt");
  const keptFile = attachment("keep.txt");
  const addedFile = attachment("added.txt");
  const user = {
    id: "edit-user",
    role: "user" as const,
    name: "你",
    time: 1,
    blocks: [{ id: "text", type: "text" as const, text: "original @old" }],
    attachments: [originalFile, keptFile],
    mentionIds: ["resource:old"],
  };
  const later = {
    ...user,
    id: "later-user",
    time: 3,
    blocks: [{ id: "later-text", type: "text" as const, text: "later request" }],
  };
  const reply = {
    id: "old-answer",
    role: "assistant" as const,
    name: "Codex",
    time: 2,
    status: "completed" as const,
    blocks: [{ id: "answer", type: "text" as const, text: "old reply" }],
  };
  useHub.setState({
    resources: [
      { id: "new", kind: "rule", name: "new", path: "/fixture/new.md", content: "NEW RULE" },
    ],
    sessions: [
      {
        ...session(),
        nativeIds: { "codex//": "old-thread" },
        messages: [user, reply, later, { ...reply, id: "later-answer", time: 4 }],
      },
    ],
  });
  let finished = false;
  const sending = useHub
    .getState()
    .send('edited request [@ id="resource:new" label="new"]', [keptFile, addedFile], {
      sessionId: "task",
      editMessageId: "edit-user",
      mentionIds: ["resource:new"],
      onAccepted: accepted,
    })
    .then(() => {
      finished = true;
    });
  await vi.waitFor(() => expect(runningRequest).toBeDefined());
  expect(accepted).toHaveBeenCalledOnce();
  expect(finished).toBe(false);
  expect(useHub.getState().sessions[0].status).toBe("thinking");
  complete(runningRequest!);
  await sending;
  const messages = useHub.getState().sessions[0].messages;
  expect(messages.map((m) => m.id)).toEqual([
    "edit-user",
    expect.any(String),
    "later-user",
    "later-answer",
  ]);
  expect(messages[0]).toMatchObject({
    time: 1,
    blocks: [expect.objectContaining({ text: "edited request @new" })],
    mentionIds: ["resource:new"],
    attachments: [keptFile, addedFile],
  });
  const request = mock.call.mock.calls.find(([command]) => command === "run_agent")?.[1]?.request;
  expect(request.prompt).toContain("edited request");
  expect(request.attachments).toEqual([keptFile, addedFile]);
  expect(request.prompt).not.toContain("later request");
  expect(request.resumeId).toBeFalsy();
});
it("removes selected messages and invalidates the old native context", () => {
  const messages = ["keep", "remove", "keep-too"].map((id) => ({
    id,
    role: "user" as const,
    name: "你",
    time: 1,
    blocks: [{ id: id + "-text", type: "text" as const, text: id }],
  }));
  useHub.setState({ sessions: [{ ...session(), nativeIds: { key: "old" }, messages }] });
  const before = useHub.getState().sessions;
  useHub.getState().removeMessages("task", ["already-removed"]);
  expect(useHub.getState().sessions).toBe(before);
  useHub.getState().removeMessages("task", ["remove"]);
  expect(useHub.getState().sessions[0].messages.map((m) => m.id)).toEqual(["keep", "keep-too"]);
  expect(useHub.getState().sessions[0].nativeIds).toEqual({});
});

it("loads a role-referenced disabled skill and knowledge scope without leaking them to another role", async () => {
  const roles = seed.roles
    .filter((role) => ["architect", "reviewer"].includes(role.id))
    .map((role) =>
      role.id === "architect"
        ? { ...role, mentionIds: ["resource:role-skill", "resource:role-knowledge"] }
        : role,
    );
  useHub.setState({
    sessions: [session("team")],
    roles,
    resources: [
      {
        id: "role-skill",
        kind: "skill",
        name: "角色技能",
        path: "/fixture/.lumo/skills/role/SKILL.md",
        content: "ROLE_ONLY_CAPABILITY",
        enabled: false,
      },
      {
        id: "role-knowledge",
        kind: "knowledge",
        name: "角色知识库",
        path: "/fixture/.lumo/knowledge/role",
        content: "",
        enabled: false,
      },
    ] as any,
  });
  let turn = 0;
  mock.call.mockImplementation(async (command, args) => {
    if (command !== "run_agent") return;
    const responses = [
      '安排<lumo-team>{"state":"continue","tasks":[{"id":"check","title":"检查","instruction":"检查","roleId":"reviewer","dependsOn":[],"access":"read","paths":[]}]}</lumo-team>',
      '完成<lumo-team>{"state":"complete","tasks":[]}</lumo-team>',
      '交付<lumo-team>{"state":"complete","tasks":[]}</lumo-team>',
    ];
    complete(args!.request as any, responses[turn++]);
  });
  await useHub.getState().send("按角色能力执行");
  const calls = mock.call.mock.calls.filter((c) => c[0] === "run_agent");
  expect(calls[0][1].request.instructions).toContain("ROLE_ONLY_CAPABILITY");
  expect(calls[0][1].request.knowledgePaths).toContain("/fixture/.lumo/knowledge/role");
  expect(calls[1][1].request.instructions).not.toContain("ROLE_ONLY_CAPABILITY");
  expect(calls[1][1].request.knowledgePaths).not.toContain("/fixture/.lumo/knowledge/role");
});

describe("@team and prompt queue acknowledgement", () => {
  it("promotes an existing ordinary conversation and preserves its history", async () => {
    const prior = {
      id: "old",
      role: "assistant" as const,
      name: "Agent",
      time: 1,
      status: "completed" as const,
      blocks: [{ id: "body", type: "text" as const, text: "已有结论" }],
    };
    useHub.setState({
      sessions: [
        {
          ...session(),
          messages: [
            {
              id: "old-user",
              role: "user",
              name: "你",
              time: 0,
              blocks: [{ id: "q", type: "text", text: "前一轮请求" }],
            },
            prior,
          ],
        },
      ],
    });
    mock.call.mockImplementation(async (command, args) => {
      if (command === "run_agent") {
        const request = args!.request;
        const phase = String(request.instructions);
        const control = phase.includes("作为协调者，分析用户需求")
          ? {
              state: "continue",
              tasks: [
                {
                  id: "do-work",
                  roleId: "architect",
                  title: "执行",
                  instruction: "实际执行",
                  dependsOn: [],
                  access: "read",
                  paths: [],
                },
              ],
            }
          : { state: "complete", tasks: [] };
        complete(request, "真实结果\n<lumo-team>" + JSON.stringify(control) + "</lumo-team>");
      }
    });
    await useHub.getState().send("@team 请一起完成这项工作");
    const current = useHub.getState().sessions[0];
    expect(current.mode).toBe("team");
    expect(current.messages.slice(0, 2)).toEqual([
      {
        id: "old-user",
        role: "user",
        name: "你",
        time: 0,
        blocks: [{ id: "q", type: "text", text: "前一轮请求" }],
      },
      prior,
    ]);
    expect(current.teamRun).toBeDefined();
    expect(current.messages.some((m) => m.role === "assistant" && m.roleId)).toBe(true);
  });
  it("starts a queued @team request after the ordinary turn ends, without requeuing itself", async () => {
    useHub.setState({
      sessions: [
        {
          ...session(),
          status: "thinking",
          messages: [
            {
              id: "previous",
              role: "assistant",
              runId: "old",
              name: "Agent",
              time: 1,
              status: "thinking",
              blocks: [],
            },
          ],
        },
      ],
    });
    await useHub.getState().send("@team 请一起完成后续任务");
    expect(useHub.getState().sessions[0].mode).toBe("single");
    expect(useHub.getState().sessions[0].queuedMessages?.[0]?.teamRequested).toBe(true);
    useHub.setState({
      sessions: useHub.getState().sessions.map((s) => ({
        ...s,
        status: "completed",
        messages: s.messages.map((m) => ({ ...m, status: "completed" })),
      })),
    });
    mock.call.mockImplementation(async (command, args) => {
      if (command === "run_agent")
        complete(
          args!.request,
          "结果\n<lumo-team>" + JSON.stringify({ state: "complete", tasks: [] }) + "</lumo-team>",
        );
    });
    await useHub.getState().tickExecutions();
    await vi.waitFor(() => expect(useHub.getState().sessions[0].teamRun).toBeDefined());
    await vi.waitFor(() => expect(useHub.getState().sessions[0].status).not.toBe("thinking"));
    expect(useHub.getState().sessions[0].mode).toBe("team");
    expect(useHub.getState().sessions[0].queuedMessages).toHaveLength(0);
  });
  it("acknowledges the durable queue before native preparation finishes", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const running = {
      id: "active",
      role: "assistant" as const,
      name: "Agent",
      runId: "active-run",
      time: 1,
      status: "thinking" as const,
      blocks: [],
    };
    useHub.setState({
      sessions: [
        {
          ...session(),
          status: "thinking",
          messages: [
            {
              id: "u",
              role: "user",
              name: "你",
              time: 0,
              blocks: [{ id: "t", type: "text", text: "原任务" }],
            },
            running,
          ],
        },
      ],
    });
    let release!: (value: unknown) => void;
    mock.call.mockImplementation(async (command, args) => {
      if (command === "host_prepare_single")
        return new Promise((resolve) => {
          release = resolve;
        });
      if (command === "host_queue_enqueue" || command === "host_queue_schedule") {
        const preparing = command === "host_queue_enqueue";
        return {
          messageId: args!.message.id,
          sessionId: "task",
          revision: preparing ? 0 : 1,
          ordinal: 1,
          status: "queued",
          message: args!.message,
          createdAt: 1,
          updatedAt: 1,
          preparing,
        };
      }
    });
    const job = useHub.getState().send("执行时的补充");
    expect(useHub.getState().sessions[0].queuedMessages?.[0]).toMatchObject({ queuePending: true });
    await job;
    expect(useHub.getState().sessions[0].queuedMessages?.[0]).toMatchObject({
      hostQueued: true,
      queuePreparing: true,
    });
    expect(useHub.getState().sessions[0].queuedMessages?.[0]?.queuePending).toBeUndefined();
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release({ request: {}, assistant: {}, resumePrompt: "补充", contextRuns: [] });
    await vi.waitFor(() =>
      expect(useHub.getState().sessions[0].queuedMessages?.[0]?.queuePreparing).toBe(false),
    );
    vi.unstubAllGlobals();
  });
  it("moves the authoritative queued task into the composer while preparation updates the projection", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const waiting = {
      id: "waiting-edit",
      role: "user" as const,
      name: "你",
      time: 1,
      blocks: [{ id: "body", type: "text" as const, text: "旧快照" }],
      hostQueued: true,
      queuePreparing: true,
      queueRevision: 0,
    };
    useHub.setState({ sessions: [{ ...session(), queuedMessages: [waiting] }] });
    mock.call.mockImplementation(async (command) => {
      if (command === "host_queue_take")
        return {
          messageId: waiting.id,
          sessionId: "task",
          ordinal: 1,
          revision: 2,
          status: "removed",
          message: { ...waiting, blocks: [{ ...waiting.blocks[0], text: "宿主中的任务正文" }] },
        };
      throw Error("Unexpected queue mutation: " + command);
    });
    try {
      const extracted = await useHub.getState().takeQueued("task", waiting.id);
      expect(extracted?.blocks[0].text).toBe("宿主中的任务正文");
      expect(useHub.getState().sessions[0].queuedMessages).toEqual([]);
      expect(mock.call).toHaveBeenCalledWith("host_queue_take", {
        commandId: expect.any(String),
        sessionId: "task",
        messageId: waiting.id,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("removes a local team request without migrating it to the native single-agent queue", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const waiting = {
      id: "waiting-team",
      role: "user" as const,
      name: "你",
      time: 1,
      blocks: [{ id: "body", type: "text" as const, text: "@team 核对项目" }],
      teamRequested: true,
    };
    const remove = useHub.getState().removeQueued;
    const retry = vi.fn(() => {
      throw Error("Unexpected retry for local queue item");
    });
    // Reject an accidental recursive retry without letting it loop indefinitely.
    useHub.setState({
      sessions: [{ ...session(), queuedMessages: [waiting] }],
      removeQueued: retry,
    });
    try {
      await remove("task", waiting.id);
      expect(retry).not.toHaveBeenCalled();
      expect(useHub.getState().sessions[0].queuedMessages).toEqual([]);
      expect(mock.call).not.toHaveBeenCalledWith("host_queue_snapshot");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
