import { afterEach, describe, expect, it, vi } from "vitest";
import { createHubRuntime } from "../src/lib/hub-runtime";
import {
  resolveTeamConcurrency,
  saveTeamConcurrency,
  useNextTeamConcurrency,
} from "../src/lib/team-concurrency";
import { acceptRoleMemory, emptyRoleRecords, proposeRoleMemory } from "../src/lib/role-records";
import type { Hub } from "../src/lib/hub-types";
import type { Session, Role, TeamTask } from "../src/lib/types";
const mock = vi.hoisted(() => ({ call: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../src/lib/bridge", () => ({
  desktop: true,
  call: mock.call,
  errorText: String,
  uid: () => crypto.randomUUID(),
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn() }));
afterEach(() => {
  useNextTeamConcurrency.setState(new Map(), true);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function setup() {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  const session = {
    id: "s",
    mode: "team",
    status: "idle",
    roleIds: ["lead"],
    workspaceId: "w",
    messages: [{ id: "u", role: "user", blocks: [{ type: "text", text: "组织团队一起开发系统" }] }],
    nativeIds: {},
  } as Session;
  const hub = {
    sessions: [session],
    roles: [
      {
        id: "lead",
        name: "产品负责人",
        agentId: "cursor",
        profileId: "custom",
        identity: "协调团队",
      },
    ],
    agents: [{ id: "cursor", name: "Cursor", protocol: "acp" }],
    profiles: [{ id: "custom", model: "custom" }],
    detections: [{ id: "cursor", installed: true }],
    workspaces: [{ id: "w", path: "/fixture" }],
    providerInstances: [],
    save: vi.fn(async () => {}),
    update(patch: Partial<Hub>) {
      Object.assign(hub, patch);
    },
  } as unknown as Hub;
  return { hub, runtime: createHubRuntime(() => hub) };
}
describe("native team startup failure", () => {
  it("archives only large process blocks when a turn finishes and preserves the original reply", async () => {
    const { hub, runtime } = setup();
    const reply = { id: "answer", type: "text", text: "正文".repeat(12_000) } as const;
    const output = { id: "output", type: "tool", text: "x".repeat(17_000) } as const;
    const unicode = { id: "unicode", type: "log", text: "记录".repeat(3_000) } as const;
    const short = { id: "short", type: "thought", text: "x".repeat(16_384) } as const;
    const archived = { ...output, text: "缩略内容", textSource: "a".repeat(64) };
    const archivedUnicode = { ...unicode, text: "缩略内容", textSource: "b".repeat(64) };
    const update = vi.spyOn(hub, "update");
    hub.sessions[0].messages = [
      {
        id: "m",
        runId: "r",
        role: "assistant",
        name: "负责人",
        time: 1,
        status: "thinking",
        blocks: [reply, output, short, unicode],
      },
    ];
    mock.call.mockResolvedValueOnce({ blocks: [archived, archivedUnicode] });
    runtime.handleEvent({
      runId: "r",
      sessionId: "s",
      kind: "done",
      data: { status: "completed" },
    });
    expect(mock.call).toHaveBeenCalledWith("archive_transcript_message", {
      message: { status: "completed", blocks: [output, unicode] },
    });
    await Promise.resolve();
    expect(hub.sessions[0].messages[0].blocks).toEqual([reply, archived, short, archivedUnicode]);
    expect(update).toHaveBeenLastCalledWith(expect.anything(), { replayableOutput: true });
  });

  it("keeps hidden scheduling and thought activity from resetting visible progress", () => {
    const { hub, runtime } = setup();
    hub.sessions[0].messages = [
      {
        id: "m",
        runId: "r",
        role: "assistant",
        name: "负责人",
        time: 1,
        status: "thinking",
        blocks: [],
      },
    ];
    const send = (at: number, kind: string, data: Record<string, unknown>) =>
      runtime.handleEvent({ runId: "r", sessionId: "s", at, kind, data });
    send(100, "text", { id: "answer", text: "准备分工。", delta: true });
    send(200, "text", { id: "answer", text: '<lumo-team>{"tasks":[', delta: true });
    send(300, "text", { id: "answer", text: '{"id":"a"}', delta: true });
    send(400, "thought", { id: "think", text: "PRIVATE" });
    expect(hub.sessions[0].messages[0]).toMatchObject({
      agentVisibleProgressAt: 100,
      agentLastOutputAt: 400,
    });
    send(500, "tool", { id: "check", name: "核对", status: "completed" });
    expect(hub.sessions[0].messages[0].agentVisibleProgressAt).toBe(500);
  });
  it("closes both conversation and workflow when a member has an unsupported custom model", async () => {
    const { hub, runtime } = setup();
    await expect(runtime.startTeam("s", "u")).rejects.toThrow("ACP");
    expect(hub.sessions[0].status).toBe("error");
    expect(hub.sessions[0].teamRun?.status).toBe("error");
    expect(hub.sessions[0].teamRun?.detail).toContain("产品负责人");
    expect(mock.call).not.toHaveBeenCalledWith("host_team_start", expect.anything());
  });
  it("allows the failed workflow to be retried and reports a fresh failure instead of leaving it active", async () => {
    const { hub, runtime } = setup();
    await runtime.startTeam("s", "u").catch(() => {});
    await expect(runtime.resumeTeam("s")).rejects.toThrow("ACP");
    expect(hub.sessions[0].teamRun?.status).toBe("error");
    expect(hub.sessions[0].status).toBe("error");
    expect(hub.save).toHaveBeenCalledTimes(2);
  });
});

it("passes the role native model and effort to actual prepared member requests and separates model resume keys", async () => {
  const { hub, runtime } = setup();
  hub.roles = [
    {
      id: "lead",
      name: "设计师",
      agentId: "cursor",
      profileId: "",
      identity: "设计与预览复核",
      nativeModel: "native-design",
      reasoningEffort: "high",
    },
  ];
  hub.resources = [];
  hub.libraryRoot = "/fixture/library";
  hub.sessions[0].created = 1;
  hub.sessions[0].permissionMode = "full";
  const task = {
    id: "t",
    title: "设计",
    instruction: "在画布设计",
    roleId: "lead",
    phase: "work",
    access: "write",
    paths: [],
    dependsOn: [],
    status: "pending",
  } as TeamTask;
  const prepare = () =>
    runtime.prepareMember(
      "s",
      "cursor",
      "",
      hub.roles[0] as Role,
      { generation: "g", task, instructions: "" },
      true,
    );
  const first = await prepare();
  expect(first.request.nativeModel).toBe("native-design");
  expect(first.request.reasoningEffort).toBe("high");
  expect(first.request.instructions).toContain("你的身份：设计师\n设计与预览复核");
  expect(first.request.instructions).toContain("先打磨一个真实核心画面");
  expect(first.message.nativeKey).toContain("/model:native-design");
  hub.roles[0].nativeModel = "native-review";
  const second = await prepare();
  expect(second.request.nativeModel).toBe("native-review");
  expect(second.message.nativeKey).not.toBe(first.message.nativeKey);
  hub.sessions[0].mode = "single";
  hub.sessions[0].messages[0].mentionIds = ["lead"];
  const direct = await runtime.prepareMember("s", "cursor", "", hub.roles[0] as Role);
  expect(direct.request.instructions).toContain("用户本条消息通过 @ 指派给：设计师");
  expect(direct.request.instructions).toContain("先打磨一个真实核心画面");
});

it("starts with an empty roster, admits available library roles and skips unrelated invalid configurations", async () => {
  const { hub, runtime } = setup();
  hub.sessions[0].roleIds = [];
  hub.resources = [];
  hub.libraryRoot = "/fixture/library";
  hub.sessions[0].created = 1;
  hub.roles.push({
    id: "builder",
    name: "工程师",
    agentId: "cursor",
    profileId: "",
    identity: "只负责实现",
  });
  mock.call.mockImplementation(async (command, args) =>
    command === "host_team_start"
      ? {
          id: args.spec.team.id,
          sessionId: "s",
          revision: 1,
          teamRun: { ...args.spec.team, hostManaged: true },
          execution: null,
          status: "thinking",
        }
      : undefined,
  );
  await runtime.startTeam("s", "u");
  const spec = mock.call.mock.calls.find(([command]) => command === "host_team_start")?.[1].spec;
  expect(spec.members.map((m: any) => m.id)).toEqual(["builder"]);
  expect(spec.team).toMatchObject({ selectionMode: "auto", coordinatorId: "builder" });
  expect(spec.team.detail).toBeUndefined();
  expect(spec.sharedContext.objective).toBe("组织团队一起开发系统");
  expect(spec.members[0].request.prompt).toBe("");
  expect(spec.members[0].request.instructions).toContain("以下指导适用于本轮涉及产品界面的工作");
  expect(spec.members[0].request.resumeId).toBe(null);
  expect(spec.governance.reviewerId).toBe("");
});
it("does not silently substitute a different role for an explicitly mentioned unavailable role", async () => {
  const { hub, runtime } = setup();
  hub.resources = [];
  hub.sessions[0].roleIds = [];
  hub.sessions[0].messages[0].blocks = [{ id: "text", type: "text", text: "请直接回答" }];
  hub.roles.push({
    id: "builder",
    name: "工程师",
    agentId: "cursor",
    profileId: "",
    identity: "实现",
  });
  await expect(runtime.startTeam("s", "u", ["lead"])).rejects.toThrow("指定角色配置不可用");
  expect(mock.call).not.toHaveBeenCalledWith("host_team_start", expect.anything());
});

function prepareReadyHub() {
  const state = setup();
  state.hub.roles[0].profileId = "";
  state.hub.resources = [];
  state.hub.libraryRoot = "/fixture/library";
  state.hub.sessions[0].created = 1;
  state.hub.sessions[0].agentId = "cursor";
  state.hub.sessions[0].profileId = "";
  mock.call.mockImplementation(async (command, args) =>
    command === "host_team_start"
      ? {
          id: args.spec.team.id,
          sessionId: "s",
          revision: 1,
          teamRun: { ...args.spec.team, hostManaged: true },
          execution: null,
          status: "thinking",
        }
      : undefined,
  );
  return state;
}

it("captures the global team policy at launch without changing the active run on settings edits", async () => {
  const { hub, runtime } = prepareReadyHub();
  hub.teamConcurrency = { mode: "custom", limit: 6 };
  await runtime.startTeam("s", "u");
  hub.teamConcurrency.limit = 2;
  const spec = mock.call.mock.calls.find(([command]) => command === "host_team_start")?.[1].spec;
  expect(spec.team.concurrency).toEqual({ mode: "custom", limit: 6 });
  expect(hub.sessions[0].teamRun?.concurrency).toEqual({ mode: "custom", limit: 6 });
});

it("consumes a one-off limit only once the host accepts the run, restoring the session policy", async () => {
  const { hub, runtime } = prepareReadyHub();
  hub.teamConcurrency = { mode: "custom", limit: 2 };
  hub.sessions[0].teamConcurrency = { mode: "unlimited" };
  await saveTeamConcurrency(() => hub, { mode: "custom", limit: 5 }, "s", true);
  mock.call.mockRejectedValueOnce(Error("project unavailable"));
  await expect(runtime.startTeam("s", "u")).rejects.toThrow("project unavailable");
  expect(resolveTeamConcurrency(hub, hub.sessions[0])).toEqual({ mode: "custom", limit: 5 });
  await runtime.startTeam("s", "u");
  expect(hub.sessions[0].teamRun?.concurrency).toEqual({ mode: "custom", limit: 5 });
  expect(resolveTeamConcurrency(hub, hub.sessions[0])).toEqual({ mode: "unlimited" });
});

it.each([
  ["检查 Redis", true],
  ["总结内容", false],
  ["？", false],
  ["", false],
])("uses only the user's own words for team role memory with body %j", async (body, match) => {
  const { hub, runtime } = prepareReadyHub();
  const proposal = proposeRoleMemory(emptyRoleRecords(), {
    roleId: "lead",
    content: "Redis 缓存有效期 3 分钟",
    scope: { kind: "global" },
    source: { sessionId: "prior", title: "缓存", createdAt: 1 },
  });
  hub.roleRecords = acceptRoleMemory(proposal, proposal.memories[0].id);
  const user = hub.sessions[0].messages[0];
  user.blocks[0].text = body;
  user.blocks.push({
    id: "ref",
    type: "text",
    text: "Redis",
    textReference: { sessionId: "other" },
  });
  await runtime.startTeam("s", "u");
  const spec = mock.call.mock.calls.find(([command]) => command === "host_team_start")?.[1].spec;
  expect(spec.sharedContext.objective).toContain("Redis");
  if (match) expect(spec.members[0].roleMemoryContext.text).toContain("3 分钟");
  else expect(spec.members[0].roleMemoryContext).toBeUndefined();
});

it("fixes a copied role execution policy on each prepared attempt", async () => {
  const { hub, runtime } = prepareReadyHub();
  const role = hub.roles[0];
  role.configurationVersion = 3;
  role.execution = { allowedDeviceIds: ["remote-a"], preferredDeviceId: "remote-a" };
  const first = await runtime.prepareMember("s", "cursor", "", role);
  expect(first.message.roleExecution).toEqual({
    configurationVersion: 3,
    allowedDeviceIds: ["remote-a"],
    preferredDeviceId: "remote-a",
  });
  expect(first.message.roleExecution?.allowedDeviceIds).not.toBe(role.execution.allowedDeviceIds);
  role.execution.allowedDeviceIds!.push("remote-b");
  role.execution.preferredDeviceId = "remote-b";
  role.configurationVersion = 4;
  const second = await runtime.prepareMember("s", "cursor", "", role);
  expect(first.message.roleExecution).toMatchObject({
    configurationVersion: 3,
    allowedDeviceIds: ["remote-a"],
    preferredDeviceId: "remote-a",
  });
  expect(second.message.roleExecution).toMatchObject({
    configurationVersion: 4,
    allowedDeviceIds: ["remote-a", "remote-b"],
    preferredDeviceId: "remote-b",
  });
});

it("rejects preparing a new archived role execution while preserving the definition", async () => {
  const { hub, runtime } = prepareReadyHub();
  hub.roles[0].archivedAt = 123;
  const original = hub.roles[0];
  await expect(runtime.prepareMember("s", "cursor", "", original)).rejects.toThrow("已归档");
  expect(hub.roles[0]).toBe(original);
  expect(hub.roles[0].archivedAt).toBe(123);
  expect(mock.call).not.toHaveBeenCalledWith("host_team_start", expect.anything());
});

it("uses actual user mentions for native explicit admission and leaves normal workflows unscoped", async () => {
  const { hub, runtime } = prepareReadyHub();
  hub.roles.push(
    { ...hub.roles[0], id: "paused", name: "工程师", automaticPaused: true },
    { ...hub.roles[0], id: "archived", name: "旧成员", archivedAt: 1 },
  );
  hub.sessions[0].messages[0].mentionIds = ["paused", "archived", "resource:specification"];
  // A caller's selection argument is not a user grant for an unrelated role.
  await runtime.startTeam("s", "u", ["lead"]);
  const spec = mock.call.mock.calls.find(([command]) => command === "host_team_start")?.[1].spec;
  expect(spec.members.map((member: any) => member.id)).toEqual(["lead", "paused"]);
  expect(spec.explicitRoleIds).toEqual(["paused"]);
  expect(spec.scopedRoleIds).toEqual([]);
});

it("scopes only isolated remote workers and never marks its synthetic role as a user mention", async () => {
  const { hub, runtime } = prepareReadyHub();
  hub.sessions[0].deviceTask = {
    id: "remote-task",
    execution: { isolated: true, roleName: "远端工程师", expectedInputCommit: "base" },
  } as Session["deviceTask"];
  hub.sessions[0].messages[0].mentionIds = ["lead"];
  await runtime.startTeam("s", "u", ["lead"]);
  const spec = mock.call.mock.calls.find(([command]) => command === "host_team_start")?.[1].spec;
  expect(spec.members.map((member: any) => member.id)).toEqual(["device-worker:remote-task"]);
  expect(spec.explicitRoleIds).toEqual([]);
  expect(spec.scopedRoleIds).toEqual(["device-worker:remote-task"]);
  expect(spec.expectedBaseCommit).toBe("base");
});

it("reads the persisted session before deciding whether to isolate Git work", async () => {
  const { hub, runtime } = prepareReadyHub();
  const invoke = mock.call.getMockImplementation()!;
  mock.call.mockImplementation(async (command, args) => {
    if (command !== "project_git_branch") return invoke(command, args);
    expect(hub.save).toHaveBeenCalled();
    expect(args).toEqual({ projectId: "w", sessionId: "s", list: false });
    return { branch: null, branches: [] };
  });
  await runtime.startTeam("s", "u");
  const spec = mock.call.mock.calls.find(([command]) => command === "host_team_start")?.[1].spec;
  expect(spec.workcopyPolicy).toBe("git-task-isolated");
});

it("does not dispatch shared writers if the session-scoped Git lookup fails", async () => {
  const { hub, runtime } = prepareReadyHub();
  mock.call.mockImplementation(async (command) => {
    if (command === "project_git_branch") throw Error("无法核对项目目录");
  });
  await expect(runtime.startTeam("s", "u")).rejects.toThrow("无法核对项目目录");
  expect(hub.sessions[0].teamRun?.status).toBe("error");
  expect(mock.call).not.toHaveBeenCalledWith("host_team_start", expect.anything());
});
