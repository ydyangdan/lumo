// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { VoiceEvent } from "../src/lib/voice-controller";
import type { Hub } from "../src/lib/hub-types";
import { skydiveStatus, skydiveTurnStatus } from "../src/lib/skydive-history";
import type { Message, Plugin, Session } from "../src/lib/types";

const skydive: Plugin = {
  id: "lumo.skydive",
  enabled: true,
  path: "/isolated/skydive",
  manifest: {
    apiVersion: 1,
    id: "lumo.skydive",
    name: "Skydive",
    description: "",
    version: "0.1.6",
    permissions: ["computer.control", "skydive.voice"],
  },
};

const fixture = vi.hoisted(() => ({
  call: vi.fn(async (_name: string, _args?: Record<string, unknown>) => undefined),
  openSearchTarget: vi.fn(),
  receive: undefined as ((event: { payload: VoiceEvent }) => void) | undefined,
  hub: {} as Hub,
}));
vi.mock("../src/lib/bridge", () => ({
  desktop: true,
  call: fixture.call,
  uid: () => crypto.randomUUID(),
  errorText: String,
}));
vi.mock("../src/lib/diagnostics", () => ({ diagnostic: vi.fn() }));
vi.mock("../src/lib/search-navigation", () => ({ openSearchTarget: fixture.openSearchTarget }));
vi.mock("../src/lib/store", () => ({
  useHub: { getState: () => fixture.hub, subscribe: () => () => {} },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, receive: NonNullable<typeof fixture.receive>) => {
    fixture.receive = receive;
    return () => {};
  },
}));

it("leaves the microphone closed until the installed upgrade is enabled", async () => {
  const { openSkydive, useVoice } = await import("../src/lib/voice");
  const { skydiveVoiceEnabled } = await import("../src/lib/skydive-settings");
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const legacy = {
    ...skydive,
    manifest: { ...skydive.manifest, version: "0.1.5", permissions: ["computer.control"] },
  };
  fixture.call.mockClear();
  try {
    for (const plugins of [[], [legacy], [{ ...skydive, enabled: false }]]) {
      fixture.hub.plugins = plugins;
      expect(skydiveVoiceEnabled(fixture.hub)).toBe(false);
      await openSkydive();
      expect(useVoice.getState().state.continuous).toBeFalsy();
    }
    expect(fixture.call).not.toHaveBeenCalled();
    expect(skydiveVoiceEnabled({ plugins: [skydive] })).toBe(true);
  } finally {
    platform.mockRestore();
  }
});

it("keeps Skydive listening across confirmed turns and ignores duplicate or late segments", async () => {
  const { openSkydive, closeVoice, useVoice } = await import("../src/lib/voice");
  const { useSkydiveSelection } = await import("../src/lib/skydive-settings");
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const firstRun = Promise.withResolvers<void>();
  const firstSave = Promise.withResolvers<void>();
  const send = vi.fn<Hub["send"]>((_text, _files, options) => {
    options?.onAccepted?.();
    return send.mock.calls.length === 1 ? firstRun.promise : Promise.resolve();
  });
  Object.assign(fixture.hub, {
    plugins: [skydive],
    agents: [{ id: "qa", protocol: "codex", name: "QA", command: "codex", args: [], env: {} }],
    detections: [{ id: "qa", installed: true }],
    profiles: [{ id: "model", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-pro" }],
    workspaces: [],
    sessions: [],
    newSession: vi.fn((_mode, _workspace, { skydive, id }) => {
      const session = { id, workspaceId: "", skydive };
      fixture.hub.sessions.push(session as Hub["sessions"][number]);
      return session;
    }),
    update: (patch: Partial<Hub>) => Object.assign(fixture.hub, patch),
    save: vi.fn(() => firstSave.promise),
    notify: vi.fn(),
    send,
  });
  const legacySelection = {
    agentId: "qa",
    profileId: "model",
    reasoningEffort: "high",
    providerInstanceId: "removed-account",
  };
  useSkydiveSelection.setState({ selection: legacySelection });
  try {
    await openSkydive();
    const { id } = useVoice.getState().state;
    expect(fixture.call).toHaveBeenCalledWith("voice_start", {
      id,
      language: "zh-CN",
      continuous: true,
    });
    expect(fixture.call).toHaveBeenCalledWith(
      "skydive_prewarm",
      expect.objectContaining({
        agentId: "qa",
        reasoningEffort: "none",
        providerInstanceId: undefined,
      }),
    );
    const receive = (event: Omit<VoiceEvent, "id"> & { id?: string }) =>
      fixture.receive!({ payload: { id, ...event } });
    receive({ kind: "ready" });
    expect(fixture.hub.save).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    receive({ kind: "partial", text: "部分指令" });
    expect(fixture.hub.save).toHaveBeenCalledOnce();
    receive({ kind: "segment", text: "读取列表", sequence: 1, confirmed: true });
    expect(useVoice.getState().state).toMatchObject({ phase: "listening", submitting: true });
    expect(send).not.toHaveBeenCalled();
    receive({ kind: "segment", text: "读取列表", sequence: 1, confirmed: true });
    receive({ kind: "segment", id: "old", text: "迟到指令", sequence: 2, confirmed: true });
    receive({ kind: "segment", text: "继续读取", sequence: 2, confirmed: true });
    firstSave.resolve();
    await vi.waitFor(() =>
      expect(send.mock.calls.map(([text]) => text)).toEqual(["读取列表", "继续读取"]),
    );
    expect(useVoice.getState().state).toMatchObject({
      id,
      phase: "listening",
      text: "",
      submitting: false,
    });
    expect(fixture.hub.newSession).toHaveBeenCalledOnce();
    expect(fixture.hub.sessions[0]).toMatchObject({
      skydive: true,
      agentId: "qa",
      profileId: "model",
      reasoningEffort: "none",
      providerInstanceId: undefined,
    });
  } finally {
    firstSave.resolve();
    firstRun.resolve();
    await closeVoice();
    platform.mockRestore();
  }
});

it("uses a detected Agent's default model when the saved Agent is unavailable", async () => {
  const { resolveSkydiveAgent, skydiveAgents } = await import("../src/lib/skydive-settings");
  const agent = {
    id: "claude",
    protocol: "claude",
    name: "Claude",
    command: "claude",
    args: [],
    env: {},
  };
  const hub = {
    ...fixture.hub,
    agents: [{ ...agent, id: "offline" }, agent, { ...agent, id: "unprobed" }],
    detections: [
      { id: "offline", installed: false },
      { id: "claude", installed: true },
    ],
  };
  const saved = { agentId: "offline", profileId: "unavailable", nativeModel: "old-model" };
  expect(skydiveAgents(hub)).toEqual([agent]);
  await expect(resolveSkydiveAgent(hub, saved)).resolves.toMatchObject({
    selection: { agentId: "claude", profileId: "", nativeModel: undefined, reasoningEffort: "off" },
  });
});

it("discards the prepared session when recording closes before any speech", async () => {
  const { openSkydive, closeVoice, useVoice } = await import("../src/lib/voice");
  const { useSkydiveSelection } = await import("../src/lib/skydive-settings");
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const save = Promise.withResolvers<void>();
  const removeSession = vi.fn();
  const send = vi.fn<Hub["send"]>();
  Object.assign(fixture.hub, {
    plugins: [skydive],
    profiles: [
      { id: "direct", name: "QA", baseUrl: "http://localhost", model: "qa", hasKey: true },
    ],
    sessions: [],
    newSession: vi.fn((_mode, _workspace, { id }) => {
      const session = { id, messages: [], workspaceId: "", skydive: true };
      fixture.hub.sessions.push(session as Hub["sessions"][number]);
      return session;
    }),
    update: (patch: Partial<Hub>) => Object.assign(fixture.hub, patch),
    removeSession,
    save: () => save.promise,
    notify: vi.fn(),
    send,
  });
  useSkydiveSelection.setState({
    selection: { agentId: "", profileId: "", direct: true, directProfileId: "direct" },
  });
  try {
    await openSkydive();
    const { id } = useVoice.getState().state;
    fixture.receive!({ payload: { id, kind: "ready" } });
    const sessionId = useVoice.getState().state.target?.sessionId;
    expect(sessionId).toBeTruthy();
    await closeVoice();
    expect(removeSession).toHaveBeenCalledWith(sessionId);
    expect(send).not.toHaveBeenCalled();
  } finally {
    save.resolve();
    await closeVoice();
    platform.mockRestore();
  }
});

it("queues Skydive direct model requests without an installed Agent or CLI prewarm", async () => {
  const { openSkydive, closeVoice, skydiveAction } = await import("../src/lib/voice");
  const { setSkydiveSelection, skydiveDirectId } = await import("../src/lib/skydive-settings");
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const send = vi.fn<Hub["send"]>(async (_text, _files, options) => options?.onAccepted?.());
  fixture.call.mockClear();
  Object.assign(fixture.hub, {
    plugins: [skydive],
    agents: [],
    detections: [],
    profiles: [
      {
        id: "direct-model",
        name: "QA 模型",
        baseUrl: "http://localhost:12345/v1",
        model: "qa-model",
        protocol: "openai",
        hasKey: true,
      },
    ],
    workspaces: [],
    sessions: [],
    newSession: vi.fn((_mode, _workspace, { skydive, id }) => {
      const session = { id, workspaceId: "", skydive };
      fixture.hub.sessions.push(session as Hub["sessions"][number]);
      return session;
    }),
    update: (patch: Partial<Hub>) => Object.assign(fixture.hub, patch),
    save: async () => {},
    notify: vi.fn(),
    send,
  });
  setSkydiveSelection({
    agentId: "codex",
    profileId: "agent-model",
    direct: true,
    directProfileId: "direct-model",
  });
  try {
    await openSkydive();
    skydiveAction("send", "哪个应用在最前面？");
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "哪个应用在最前面？",
        [],
        expect.objectContaining({ enqueue: true }),
      ),
    );
    expect(fixture.hub.sessions[0]).toMatchObject({
      skydive: true,
      agentId: skydiveDirectId,
      profileId: "direct-model",
    });
    expect(fixture.call.mock.calls.map(([name]) => name)).not.toContain("skydive_prewarm");
  } finally {
    await closeVoice();
    platform.mockRestore();
  }
});

it("opens model settings when Skydive direct mode has no configured API model", async () => {
  const { openSkydive, closeVoice } = await import("../src/lib/voice");
  const { useSkydiveSelection } = await import("../src/lib/skydive-settings");
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  fixture.call.mockClear();
  fixture.openSearchTarget.mockClear();
  Object.assign(fixture.hub, {
    plugins: [skydive],
    profiles: [
      {
        id: "incomplete-model",
        name: "未配置密钥的模型",
        baseUrl: "http://localhost:12345/v1",
        model: "qa-model",
        hasKey: false,
      },
    ],
    notify: vi.fn(),
  });
  useSkydiveSelection.setState({
    selection: { agentId: "", profileId: "", direct: true, directProfileId: "incomplete-model" },
  });
  try {
    await openSkydive();
    expect(fixture.openSearchTarget).toHaveBeenCalledWith({
      kind: "settings",
      target: { tab: "models" },
    });
    expect(fixture.hub.notify).toHaveBeenCalledWith(expect.stringContaining("添加支持工具调用"));
    expect(fixture.call).not.toHaveBeenCalled();
  } finally {
    await closeVoice();
    platform.mockRestore();
  }
});

it("keeps a permission failure visible after the Agent turn ends and clears it after recovery", () => {
  const user: Message = { id: "user", role: "user", name: "User", time: 0, blocks: [] };
  const missing = "macOS 尚未允许当前运行的应用使用辅助功能。";
  const receipt = (id: string, status: string, detail: string, tool = "computer_snapshot") => ({
    id,
    type: "tool" as const,
    status,
    text: JSON.stringify({
      type: "mcpToolCall",
      server: "lumo_tools",
      tool,
      result: { content: [{ type: "text", text: detail }] },
    }),
  });
  const reply: Message = {
    id: "agent",
    role: "assistant",
    name: "Agent",
    time: 0,
    status: "completed",
    blocks: [receipt("first", "failed", missing)],
  };
  expect(skydiveTurnStatus(user, [reply])).toEqual({
    label: "需要辅助功能权限",
    issue: { title: "需要辅助功能权限", detail: missing, permission: "accessibility" },
  });
  expect(
    skydiveTurnStatus(user, [
      {
        ...reply,
        blocks: [
          receipt(
            "open",
            "completed",
            JSON.stringify({ opened: true, observation: { error: missing } }),
            "computer_open",
          ),
        ],
      },
    ]),
  ).toEqual({
    label: "需要辅助功能权限",
    issue: { title: "需要辅助功能权限", detail: missing, permission: "accessibility" },
  });
  expect(
    skydiveTurnStatus(user, [
      { ...reply, blocks: [...reply.blocks, receipt("next", "completed", "ok")] },
    ]),
  ).toEqual({ label: "已完成" });
  expect(
    skydiveTurnStatus(user, [
      {
        ...reply,
        blocks: [],
        status: "error",
        agentHealth: {
          state: "retrying",
          detail: "",
          at: 0,
          idleMs: 0,
        },
      },
    ]),
  ).toMatchObject({ label: "模型连接失败" });
});

it("reports a foreground block in old batch receipts and in native startup failures", () => {
  const detail = "仅后台执行不能操作当前前台应用；请将目标留在后台，或关闭此设置";
  const user: Message = { id: "user", role: "user", name: "User", time: 0, blocks: [] };
  const reply: Message = {
    id: "assistant",
    role: "assistant",
    name: "Skydive",
    time: 1,
    blocks: [],
  };
  for (const failed of [
    {
      ...reply,
      status: "completed" as const,
      blocks: [
        {
          id: "batch",
          type: "tool" as const,
          status: "completed",
          text: JSON.stringify({
            type: "mcpToolCall",
            tool: "computer_batch",
            result: {
              content: [{ type: "text", text: JSON.stringify({ ok: false, error: detail }) }],
            },
          }),
        },
      ],
    },
    {
      ...reply,
      status: "error" as const,
      blocks: [{ id: "error", type: "text" as const, text: detail }],
    },
  ]) {
    expect(skydiveTurnStatus(user, [failed])).toMatchObject({
      label: "目标应用在前台",
      issue: { detail: expect.stringContaining("切到其他应用后重试") },
    });
  }
});

it("offers a route to resume commands after the host pauses the queue", () => {
  const session: Session = {
    id: "skydive",
    name: "Skydive",
    skydive: true,
    workspaceId: "",
    mode: "single",
    agentId: "skydive-direct",
    profileId: "model",
    roleIds: [],
    nativeIds: {},
    created: 0,
    status: "idle",
    messages: [],
    queuedMessages: [{ id: "queued", role: "user", name: "User", time: 1, blocks: [] }],
    queuePaused: true,
  };
  expect(skydiveStatus(session)).toMatchObject({
    label: "队列已暂停",
    issue: { detail: expect.stringContaining("继续执行或取消排队") },
  });
  expect(skydiveStatus({ ...session, queuePaused: false })).toEqual({ label: "等待执行" });
});
