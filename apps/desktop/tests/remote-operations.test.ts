import { beforeEach, expect, test, vi } from "vitest";
import { RemoteUploads } from "../src/lib/remoteUploads";
const mock = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../src/lib/bridge", () => ({
  call: mock.call,
  desktop: false,
  uid: () => crypto.randomUUID(),
  chooseDirectory: vi.fn(),
  errorText: (e: unknown) => String(e),
}));
import { useHub, patchSession } from "../src/lib/store";
import { dispatchRemote, useRemote, remoteClose } from "../src/lib/remote";
import { useRemoteAccess } from "../src/lib/remote-access";
import { invalidateModelCatalogs } from "../src/lib/agent-models";
import { useTaskInbox, emptyInboxPage } from "../src/lib/task-inbox";
import type { TaskInboxItem } from "@lumo/protocol/task-inbox";
import { createContextSnapshot } from "@lumo/protocol/context-sharing";
const seed = useHub.getState();
const request = (method: string, args = {}) => dispatchRemote({ type: "request", method, args });

test("workspace search scans once across pages and invalidates on query, body or schedule changes", async () => {
  const read = vi.fn(() => [{ type: "text", text: "needle" }]);
  const sessions = Array.from({ length: 501 }, (_, i) => ({
    id: "s-" + i,
    name: "chat",
    messages: [Object.defineProperty({}, "blocks", { get: read })],
  }));
  useHub.setState({ sessions, schedules: [] });
  const page = (offset: number, query = "needle") => request("workspace_search", { query, offset });
  const first = await page(0);
  expect(first.items).toHaveLength(100);
  expect(first.total).toBe(501);
  for (let offset = 100; offset <= 500; offset += 100) {
    const next = await page(offset);
    expect(next.version).toBe(first.version);
    expect(next.items[0]).toEqual({ kind: "session", id: "s-" + offset });
  }
  expect(read).toHaveBeenCalledTimes(501);
  await expect(page(0, "different")).resolves.toMatchObject({ total: 0 });
  await expect(page(0)).resolves.toMatchObject({ total: 501 });
  expect(read).toHaveBeenCalledTimes(1503);
  useHub.setState({ sessions: [{ ...sessions[0], messages: [] }, ...sessions.slice(1)] });
  const changed = await page(0);
  expect(changed.version).not.toBe(first.version);
  expect(changed.total).toBe(500);
  useHub.setState({ schedules: [{ id: "task", name: "task", prompt: "needle" }] });
  const scheduled = await page(500);
  expect(scheduled.version).not.toBe(changed.version);
  expect(scheduled.items).toEqual([{ kind: "schedule", id: "task" }]);
  await expect(page(-1)).rejects.toThrow("分页位置无效");
});

test("remote transcript carries reference labels and distinguishes diagnostics from partial replies", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  useHub.setState({
    resources: [
      { id: "guide", name: "设计 说明", kind: "skill", path: "/private/guide", content: "PRIVATE" },
    ],
  });
  patchSession(id, (session) => ({
    ...session,
    status: "error",
    messages: [
      {
        id: "question",
        role: "user",
        name: "你",
        time: 1,
        mentionIds: ["resource:guide", "directory:/private/src/", "file:/private/设计 说明.md"],
        blocks: [{ id: "question-text", type: "text", text: "使用 @设计 说明 和 @src/ 继续" }],
      },
      {
        id: "reply",
        role: "assistant",
        name: "Codex",
        time: 2,
        status: "error",
        sendError: "模型服务连接失败，执行已停止。",
        blocks: [
          { id: "partial", type: "text", text: "已保留本轮改动。" },
          { id: "diagnostic", type: "text", text: "模型服务连接失败，执行已停止。" },
        ],
      },
    ],
  }));
  const snapshot = await request("snapshot", { sessionId: id });
  const [question, reply] = snapshot.sessions.find((session: any) => session.id === id)!.messages;
  expect(question.mentionNames).toEqual(["设计 说明", "src/", "src", "设计 说明.md"]);
  expect(reply.sendError).toBe("模型服务连接失败，执行已停止。");
  expect(reply.blocks).toEqual([
    expect.objectContaining({ id: "partial", text: "已保留本轮改动。", status: undefined }),
    expect.objectContaining({ id: "diagnostic", status: "error" }),
  ]);
  expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
  expect(JSON.stringify(question.mentionNames)).not.toContain("/private/");
});

test("opening a remote delegated conversation keeps the parent selected and its queue visible", async () => {
  const { id: parent } = await request("lumo_open");
  const { id: child } = await request("new_session", { agentId: "codex" });
  patchSession(parent, (session) => ({
    ...session,
    queuedMessages: [
      {
        id: "waiting",
        role: "user",
        name: "你",
        time: 1,
        hostQueued: true,
        queueRevision: 2,
        blocks: [{ id: "text", type: "text", text: "待执行的补充要求" }],
      },
    ],
  }));
  patchSession(child, (session) => ({
    ...session,
    lumoDelegation: { parentSessionId: parent, sourceRunId: "manager-run", kind: "task" },
  }));
  await request("snapshot", { sessionId: parent });
  const snapshot = await request("snapshot", { sideSessionId: child });
  expect(snapshot.selectedSessionId).toBe(parent);
  expect(snapshot.sessions.find((item: any) => item.id === parent)).toMatchObject({
    messageView: "full",
    queuedMessages: [{ id: "waiting", revision: 2 }],
  });
  expect(snapshot.sessions.find((item: any) => item.id === child)).toMatchObject({
    messageView: "full",
    lumoDelegation: { parentSessionId: parent },
  });
  await request("manage_queue", { sessionId: parent, action: "resume" });
  await expect(
    request("manage_queue", {
      sessionId: parent,
      action: "reorder",
      order: [{ messageId: "waiting", revision: 1 }],
    }),
  ).rejects.toThrow("队列已变化");
  await request("manage_queue", {
    sessionId: parent,
    action: "reorder",
    order: [{ messageId: "waiting", revision: 2 }],
  });
  expect(mock.call).toHaveBeenCalledWith(
    "host_queue_control",
    expect.objectContaining({ sessionId: parent, action: "resume" }),
  );
  expect(mock.call).toHaveBeenCalledWith(
    "host_queue_reorder",
    expect.objectContaining({ sessionId: parent, order: [{ messageId: "waiting", revision: 2 }] }),
  );
});

test("desktop message edits preserve native edit semantics and bind the original session", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const keep = { id: "keep", name: "keep.txt", mime: "text/plain", size: 8, path: "/qa/keep.txt" };
  useHub.setState({
    libraryRoot: "/qa",
    roles: [],
    resources: [
      { id: "new", name: "new", kind: "skill", content: "new skill", path: "/qa/new.md" },
    ],
  });
  patchSession(id, (session) => ({
    ...session,
    messages: [
      {
        id: "user",
        role: "user",
        name: "你",
        time: 1,
        blocks: [{ id: "text", type: "text", text: "before" }],
        attachments: [keep, { ...keep, id: "remove", name: "remove.txt" }],
        mentionIds: ["resource:old"],
      },
    ],
  }));
  expect(
    await request("get_message", { sessionId: id, messageId: "user", edit: true }),
  ).toMatchObject({
    text: "before",
    mentionIds: ["resource:old"],
  });
  await request("send_message", {
    sessionId: id,
    sourceMessageId: "user",
    edit: true,
    text: "after",
    attachmentIds: [keep.id],
    mentionIds: ["resource:new"],
    clientMessageId: crypto.randomUUID(),
  });
  expect(useHub.getState().send).toHaveBeenCalledWith(
    "after",
    [keep],
    expect.objectContaining({ sessionId: id, editMessageId: "user", mentionIds: ["resource:new"] }),
  );
});

test("desktop message removal validates ownership and current session state", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const remove = vi.fn();
  useHub.setState({ removeMessages: remove });
  patchSession(id, (session) => ({
    ...session,
    messages: [
      { id: "owned", role: "assistant", name: "Codex", time: 1, status: "completed", blocks: [] },
    ],
  }));
  await expect(request("remove_message", { sessionId: id, messageId: "foreign" })).rejects.toThrow(
    "消息不存在",
  );
  patchSession(id, (session) => ({ ...session, status: "thinking" }));
  await expect(request("remove_message", { sessionId: id, messageId: "owned" })).rejects.toThrow(
    "停止任务",
  );
  patchSession(id, (session) => ({ ...session, status: "idle" }));
  await request("remove_message", { sessionId: id, messageId: "owned" });
  expect(remove).toHaveBeenCalledExactlyOnceWith(id, ["owned"]);
});
beforeEach(async () => {
  useRemoteAccess.setState({ access: { id: "test-access", accepting: true } });
  invalidateModelCatalogs();
  mock.call.mockReset();
  useTaskInbox.setState({ page: emptyInboxPage, error: "" });
  await remoteClose(false);
  useHub.setState({
    ...seed,
    sessions: [],
    detections: [{ id: "codex", installed: true } as any],
    roles: [{ id: "writer", name: "作者", agentId: "codex" } as any],
    save: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
  });
  useRemote.setState({ approved: true });
  mock.call.mockReset();
  mock.call.mockImplementation(async (command, args) =>
    command === "import_attachment"
      ? {
          id: "saved",
          name: args.name,
          size: Buffer.from(args.data, "base64").length,
          path: "/local/copied/notes.txt",
          mime: "text/plain",
        }
      : command === "agent_commands"
        ? []
        : null,
  );
});

test("can select a context resource offered from a secondary project mount", async () => {
  useHub.setState({
    roles: [],
    workspaces: [
      {
        id: "project",
        name: "Project",
        path: "/web",
        roots: [
          { id: "web", name: "Web", path: "/web" },
          { id: "api", name: "API", path: "/api" },
        ],
      },
    ],
    resources: [
      {
        id: "api-notes",
        name: "API notes",
        kind: "knowledge",
        path: "/api/.lumo/notes.md",
        content: "Notes",
      },
    ],
    scan: vi.fn(async () => {}),
  });
  const selection = { agentId: "codex", workspaceId: "project" };
  const catalog = await request("composer_catalog", selection);
  expect(catalog.mentions).toContainEqual(expect.objectContaining({ id: "resource:api-notes" }));
  const { id } = await request("new_session", selection);
  await request("set_session_context", { sessionId: id, contextIds: ["api-notes"] });
  expect(useHub.getState().sessions.find((session) => session.id === id)?.contextIds).toEqual([
    "api-notes",
  ]);
  const created = await request("new_session", { ...selection, contextIds: ["api-notes"] });
  expect(
    useHub.getState().sessions.find((session) => session.id === created.id)?.contextIds,
  ).toEqual(["api-notes"]);
});

test.each([
  { runId: "continued" },
  { stage: "done" },
  { executionWaiting: "permission" },
  { controlPending: "stop" },
])("notifies remote task views when lifecycle metadata changes: %o", async (patch) => {
  const item = {
    id: "task",
    revision: 7,
    runId: "original",
    stage: "running",
    executionStatus: "running",
  } as TaskInboxItem;
  const publish = (value: TaskInboxItem) =>
    useTaskInbox.setState({ page: { ...emptyInboxPage, total: 1, items: [value] } });
  publish(item);
  const before = (await request("snapshot")).taskCenterVersion;
  publish({ ...item, ...patch } as TaskInboxItem);
  expect((await request("snapshot")).taskCenterVersion).not.toBe(before);
});

test("task attachments resolve only completed uploads from the current approved connection", async () => {
  const upload = await request("upload_begin", { name: "notes.txt", size: 3 });
  await expect(request("task_inbox_import_attachment", { uploadId: upload.id })).rejects.toThrow(
    "附件已失效",
  );
  await request("upload_chunk", { uploadId: upload.id, offset: 0, data: "YWJj" });
  await request("upload_finish", { uploadId: upload.id });
  expect(await request("task_inbox_import_attachment", { uploadId: upload.id })).toMatchObject({
    id: "saved",
    name: "notes.txt",
    path: "/local/copied/notes.txt",
    size: 3,
  });
  await remoteClose(false);
  useRemote.setState({ approved: true });
  await expect(request("task_inbox_import_attachment", { uploadId: upload.id })).rejects.toThrow(
    "附件已失效",
  );
});

const mountedScope = { agentId: "codex", workspaceId: "mounted" };
const secondary = "\\\\server\\share\\team";
function mountedProject() {
  useHub.setState({
    roles: [],
    libraryRoot: "D:\\data",
    workspaces: [
      {
        id: "mounted",
        name: "Team",
        path: "C:\\project",
        roots: [
          { id: "main", name: "Main", path: "C:\\project" },
          { id: "remote", name: "Remote", path: secondary },
        ],
      },
      {
        id: "private",
        name: "Private",
        path: "D:\\private",
        homePath: "D:\\data\\projects\\private",
      },
    ],
  });
  return request("new_session", mountedScope);
}

test("plain sends acknowledge without waiting on a slow secondary mount", async () => {
  const { id } = await mountedProject();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const scanning = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const scan = vi.fn(async () => {
    entered();
    await blocked;
  });
  useHub.setState({ scan });
  const args = { sessionId: id, text: "hello", mentionIds: [] };
  const sent = request("send_message", args);
  try {
    expect(await Promise.race([sent, scanning.then(() => "blocked")])).toEqual({ ok: true });
    for (const value of [false, "", null, {}, 0]) {
      await expect(request("send_message", { ...args, mentionIds: value })).rejects.toThrow(
        "引用内容",
      );
    }
    expect(scan).not.toHaveBeenCalled();
  } finally {
    release();
    await sent;
  }
});

test("remote sends validate an extended UNC mention and exclude another managed home", async () => {
  const { id } = await mountedProject();
  const scan = vi.fn(async () => {});
  useHub.setState({
    scan,
    resources: [
      {
        id: "mounted",
        name: "Report",
        kind: "skill",
        enabled: true,
        content: "",
        path: "\\\\?\\UNC\\SERVER\\share\\team\\skills\\report\\SKILL.md",
      },
      {
        id: "private",
        name: "Other",
        kind: "skill",
        enabled: true,
        content: "",
        path: "\\\\?\\D:\\data\\projects\\private\\skills\\other\\SKILL.md",
      },
    ],
  });
  mock.call.mockResolvedValue([]);
  const catalog = await request("composer_catalog", { ...mountedScope, refresh: true });
  expect(scan).toHaveBeenCalledWith(["C:\\project", secondary]);
  expect(catalog.mentions.map((m: { id: string }) => m.id)).toContain("resource:mounted");
  const args = { sessionId: id, text: "read", mentionIds: ["resource:mounted"] };
  await expect(request("send_message", args)).resolves.toEqual({ ok: true });
  expect(useHub.getState().send).toHaveBeenCalledWith(
    "read",
    [],
    expect.objectContaining({ mentionIds: args.mentionIds }),
  );
  await expect(
    request("send_message", { ...args, mentionIds: ["resource:private"] }),
  ).rejects.toThrow("引用内容");
  expect(useHub.getState().send).toHaveBeenCalledTimes(1);
});

test("mobile catalog exposes scoped metadata and sends only host-validated references and commands", async () => {
  useHub.setState({
    workspaces: [{ id: "composer-project", name: "项目", path: "/project" }],
    roles: [],
    resources: [
      {
        id: "skill",
        name: "review",
        kind: "skill",
        path: "/project/.agents/skills/review/SKILL.md",
        content: "PRIVATE_SKILL_BODY",
      },
      {
        id: "mcp",
        name: "project mcp",
        kind: "mcp",
        path: "/project/.mcp.json",
        content: JSON.stringify({
          mcpServers: { qa: { command: "local", env: { SECRET: "PRIVATE_MCP_SECRET" } } },
        }),
      },
      {
        id: "other",
        name: "other project",
        kind: "skill",
        path: "/other/SKILL.md",
        content: "hidden",
      },
    ] as any,
  });
  mock.call.mockImplementation(async (command) =>
    command === "agent_commands"
      ? [
          {
            id: "command:qa",
            name: "qa",
            description: "项目命令",
            prompt: "PRIVATE_COMMAND_BODY $ARGUMENTS",
          },
        ]
      : null,
  );
  const scope = { agentId: "codex", workspaceId: "composer-project" };
  const catalog = await request("composer_catalog", scope);
  expect(catalog.mentions.map((item: any) => item.id)).toEqual(
    expect.arrayContaining(["resource:skill", "resource:mcp"]),
  );
  expect(JSON.stringify(catalog)).not.toMatch(/PRIVATE_|\/project|other project/);
  expect(catalog.commands).toContainEqual(expect.objectContaining({ name: "qa" }));
  await request("composer_catalog", scope);
  expect(mock.call.mock.calls.filter(([command]) => command === "agent_commands")).toHaveLength(1);
  await request("composer_catalog", { ...scope, refresh: true });
  expect(mock.call.mock.calls.filter(([command]) => command === "agent_commands")).toHaveLength(2);
  const { id } = await request("new_session", scope);
  await request("send_message", { sessionId: id, text: "  /qa plain", mentionIds: [] });
  expect(useHub.getState().send).toHaveBeenCalledWith(
    "  /qa plain",
    [],
    expect.objectContaining({
      mentionIds: [],
      commands: expect.arrayContaining([expect.objectContaining({ name: "qa" })]),
    }),
  );
  await request("send_message", {
    sessionId: id,
    text: "/qa task",
    mentionIds: ["resource:skill", "resource:skill"],
  });
  expect(useHub.getState().send).toHaveBeenCalledWith(
    "/qa task",
    [],
    expect.objectContaining({
      mentionIds: ["resource:skill"],
      commands: expect.arrayContaining([
        expect.objectContaining({ prompt: "PRIVATE_COMMAND_BODY $ARGUMENTS" }),
      ]),
    }),
  );
  await expect(
    request("send_message", { sessionId: id, text: "task", mentionIds: ["resource:other"] }),
  ).rejects.toThrow("引用内容已变更");
  await expect(
    request("send_message", { sessionId: id, text: "task", mentionIds: "resource:skill" }),
  ).rejects.toThrow("引用内容已变更");
  useHub.setState({ resources: [] });
  await expect(
    request("send_message", { sessionId: id, text: "task", mentionIds: ["resource:skill"] }),
  ).rejects.toThrow("引用内容已变更");
});

test("scheduled executions stay out of the default mobile list but can be opened from task history", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const normal = useHub.getState().sessions.find((s) => s.id === id)!;
  useHub.setState({
    sessions: [
      {
        ...normal,
        id: "scheduled-background",
        scheduleId: "daily",
        name: "后台日报",
        status: "thinking",
      },
      normal,
    ],
  });
  expect((await request("snapshot")).sessions.map((s: any) => s.id)).toEqual([id]);
  expect(
    (await request("snapshot", { sessionId: "scheduled-background" })).sessions[0],
  ).toMatchObject({ id: "scheduled-background", scheduleId: "daily" });
});

test("approved mobile uploads multiple chunks and sends only desktop-issued attachment references", async () => {
  const data = Buffer.alloc(300000, "a");
  const { id: uploadId } = await request("upload_begin", {
    name: "notes.txt",
    size: data.length,
  });
  let offset = 0;
  for (let start = 0; start < data.length; start += 196608) {
    const result = await request("upload_chunk", {
      uploadId,
      offset,
      data: data.subarray(start, start + 196608).toString("base64"),
    });
    offset = result.received;
  }
  const file = await request("upload_finish", { uploadId });
  expect(file).toEqual({
    id: uploadId,
    name: "notes.txt",
    size: 300000,
    mime: "text/plain",
  });
  expect(mock.call).toHaveBeenCalledWith("import_attachment", {
    name: "notes.txt",
    data: data.toString("base64"),
  });
  const { id } = await request("new_session", { agentId: "codex" });
  await request("send_message", {
    sessionId: id,
    text: "",
    attachmentIds: [file.id],
  });
  expect(useHub.getState().send).toHaveBeenCalledWith(
    "",
    [expect.objectContaining({ path: "/local/copied/notes.txt" })],
    expect.objectContaining({ sessionId: id, clientMessageId: expect.any(String) }),
  );
  await expect(
    request("send_message", {
      sessionId: id,
      text: "bad",
      attachmentIds: ["/etc/passwd"],
    }),
  ).rejects.toThrow("附件已失效");
  useRemote.setState({ approved: false });
  await expect(request("upload_begin", { name: "bad", size: 1 })).rejects.toThrow("确认连接");
});

test("mobile selects only existing accounts for the requested provider without receiving credential directories", async () => {
  const instance = {
    id: "e412a2c7-ed82-424a-a191-d1922cb23ee6",
    agentId: "codex",
    name: "工作账号",
    createdAt: 1,
  };
  useHub.setState({ providerInstances: [instance] });
  const { id } = await request("new_session", {
    agentId: "codex",
    providerInstanceId: instance.id,
  });
  expect(useHub.getState().sessions.find((session) => session.id === id)?.providerInstanceId).toBe(
    instance.id,
  );
  const snapshot = await request("snapshot");
  expect(snapshot.providerInstances).toEqual([
    { id: instance.id, agentId: "codex", name: "工作账号" },
  ]);
  expect(snapshot.sessions.find((session: any) => session.id === id).providerInstanceId).toBe(
    instance.id,
  );
  const before = useHub.getState().sessions.length;
  await expect(
    request("new_session", {
      agentId: "codex",
      providerInstanceId: "not-a-real-account",
    }),
  ).rejects.toThrow("重新选择账号");
  for (const providerInstanceId of [null, 42, {}, []])
    await expect(request("new_session", { agentId: "codex", providerInstanceId })).rejects.toThrow(
      "重新选择账号",
    );
  expect(useHub.getState().sessions).toHaveLength(before);
});

test("session mode, member validation and management persist and reject changes during execution", async () => {
  const { id } = await request("new_session", {
    agentId: "codex",
    mode: "team",
    roleIds: ["writer"],
  });
  expect(useHub.getState().sessions[0]).toMatchObject({
    mode: "team",
    roleIds: ["writer"],
    permissionMode: "ask",
  });
  await expect(
    request("configure_session", {
      sessionId: id,
      mode: "team",
      roleIds: ["unknown"],
    }),
  ).rejects.toThrow("成员不可用");
  await request("configure_session", { sessionId: id, mode: "single" });
  await request("manage_session", { sessionId: id, name: "手机会话" });
  await request("manage_session", { sessionId: id, action: "pin" });
  const snapshot = await request("snapshot");
  expect(snapshot.sessions[0]).toMatchObject({
    name: "手机会话",
    mode: "single",
    pinnedAt: expect.any(Number),
  });
  patchSession(id, (s) => ({ ...s, status: "thinking" }));
  await expect(request("manage_session", { sessionId: id, action: "delete" })).rejects.toThrow(
    "先停止",
  );
  await expect(request("configure_session", { sessionId: id, mode: "team" })).rejects.toThrow(
    "先停止",
  );
  patchSession(id, (s) => ({ ...s, status: "idle" }));
  await request("manage_session", { sessionId: id, action: "archive" });
  expect((await request("snapshot")).sessions[0].archivedAt).toBeTruthy();
  await expect(request("send_message", { sessionId: id, text: "no" })).rejects.toThrow("恢复归档");
  await request("manage_session", { sessionId: id, action: "restore" });
  await request("manage_session", { sessionId: id, action: "delete" });
  expect(useHub.getState().sessions).toHaveLength(0);
});

test("upload assembler bounds memory, rejects incomplete/reordered data and revokes references on reset", async () => {
  const save = vi.fn(async (name: string, data: string) => ({
    id: "file",
    name,
    size: Buffer.from(data, "base64").length,
    path: "/local/file",
    mime: "text/plain",
  }));
  const files = new RemoteUploads(save);
  expect(() => files.begin("../file", 1)).toThrow("文件名");
  expect(() => files.begin("file", 21 * 1024 * 1024)).toThrow("20 MB");
  const { id } = files.begin("file", 6);
  await expect(files.finish(id)).rejects.toThrow("完整传输");
  expect(() => files.chunk(id, 3, "YWJj")).toThrow("顺序");
  files.chunk(id, 0, "YWJj");
  expect(() => files.chunk(id, 3, "YQ==")).toThrow("大小");
  files.chunk(id, 3, "ZGVm");
  await files.finish(id);
  expect(save).toHaveBeenCalledWith("file", "YWJjZGVm");
  files.reset();
  expect(() => files.files([id])).toThrow("失效");
});

test("accepted messages consume upload references while retrying the receipt remains safe", async () => {
  const { id: sessionId } = await request("new_session", { agentId: "codex" });
  const { id: uploadId } = await request("upload_begin", { name: "release.txt", size: 3 });
  await request("upload_chunk", { uploadId, offset: 0, data: "YWJj" });
  await request("upload_finish", { uploadId });
  const args = {
    sessionId,
    clientMessageId: crypto.randomUUID(),
    text: "",
    attachmentIds: [uploadId],
  };
  await request("send_message", args);
  await expect(request("task_inbox_import_attachment", { uploadId })).rejects.toThrow("失效");
  await expect(request("send_message", args)).resolves.toEqual({ ok: true });
  expect(useHub.getState().send).toHaveBeenCalledTimes(1);
});

test("failed mobile turns restore full text and persisted attachments without exposing native paths", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const text = "完整原文".repeat(1200);
  const attachment = {
    id: "persisted-file",
    name: "notes.txt",
    path: "/private/notes.txt",
    size: 12,
    mime: "text/plain",
  };
  patchSession(id, (s) => ({
    ...s,
    status: "error",
    messages: [
      {
        id: "failed-user",
        role: "user",
        name: "你",
        time: 1,
        blocks: [{ id: "text", type: "text", text }],
        attachments: [attachment],
      },
    ],
  }));
  const original = await request("get_message", {
    sessionId: id,
    messageId: "failed-user",
  });
  expect(original.text).toBe(text);
  expect(original.attachments).toEqual([
    { id: attachment.id, name: attachment.name, size: 12, mime: "text/plain" },
  ]);
  expect(JSON.stringify(original)).not.toContain("/private");
  expect((await request("snapshot", { sessionId: id })).sessions[0].messages[0].failed).toBe(true);
  await request("send_message", {
    sessionId: id,
    sourceMessageId: "failed-user",
    retry: true,
    text: "ignored",
    attachmentIds: [attachment.id],
  });
  expect(useHub.getState().send).toHaveBeenCalledWith(
    text,
    [attachment],
    expect.objectContaining({ sessionId: id, retryMessageId: "failed-user" }),
  );
  await request("send_message", {
    sessionId: id,
    sourceMessageId: "failed-user",
    text: "修改后",
    attachmentIds: [],
  });
  expect(useHub.getState().send).toHaveBeenLastCalledWith(
    "修改后",
    [],
    expect.objectContaining({ sessionId: id }),
  );
  await expect(request("get_message", { sessionId: id, messageId: "unknown" })).rejects.toThrow(
    "消息不存在",
  );
  patchSession(id, (s) => ({ ...s, status: "thinking" }));
  await expect(
    request("send_message", {
      sessionId: id,
      sourceMessageId: "failed-user",
      text,
      attachmentIds: [attachment.id],
    }),
  ).rejects.toThrow("任务仍在执行");
});

test("mobile switches an existing session both ways while retaining its history and team result", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (s) => ({
    ...s,
    messages: [
      {
        id: "user",
        role: "user",
        name: "user",
        time: 1,
        blocks: [{ id: "prompt", type: "text", text: "task" }],
      },
    ],
  }));
  const configure = (mode: "single" | "team") =>
    request("configure_session", { sessionId: id, mode });
  const team = await configure("team");
  expect(team.sessions[0]).toMatchObject({ id, mode: "team", modeLocked: false, messageTotal: 1 });
  patchSession(id, (s) => ({
    ...s,
    teamRun: {
      id: "team",
      userMessageId: "user",
      coordinatorId: "writer",
      status: "waiting",
      tasks: [],
    },
  }));
  await expect(configure("single")).rejects.toThrow("团队待确认");
  patchSession(id, (s) => ({ ...s, teamRun: { ...s.teamRun!, status: "complete" } }));
  const single = await configure("single");
  expect(single.sessions[0]).toMatchObject({
    id,
    mode: "single",
    modeLocked: false,
    messageTotal: 1,
  });
  expect(single.sessions[0].teamRun).toBeUndefined();
  expect((await configure("team")).sessions[0].teamRun).toMatchObject({
    id: "team",
    status: "complete",
  });
});

test("mobile cannot switch modes while messages are still queued", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (s) => ({
    ...s,
    queuedMessages: [{ id: "queued", role: "user", name: "你", time: 1, blocks: [] }],
  }));
  await expect(request("configure_session", { sessionId: id, mode: "team" })).rejects.toThrow(
    "先处理待发送消息",
  );
  expect((await request("snapshot")).sessions[0]).toMatchObject({
    mode: "single",
    modeLocked: true,
    queueCount: 1,
  });
});

test("mobile file projects stay distinct from folders and other files sharing a parent", async () => {
  useHub.setState({
    workspaces: [{ id: "folder", path: "/projects", name: "projects" }],
  });
  mock.call.mockImplementation(async (_command, args) => ({
    path: "/projects",
    filePath: args.path,
    name: args.path.split("/").pop(),
  }));
  const first = await request("select_project", { path: "/projects/one.md" });
  const second = await request("select_project", { path: "/projects/two.pdf" });
  const again = await request("select_project", { path: "/projects/one.md" });
  expect(first.workspace.id).not.toBe(second.workspace.id);
  expect(again.workspace.id).toBe(first.workspace.id);
  expect(useHub.getState().workspaces).toHaveLength(3);
});

test("mobile receives ordered tool/thought blocks and can read long assistant output in bounded pages", async () => {
  const session = useHub.getState().newSession()!;
  const long = "执行详情".repeat(20000);
  const blocks = [
    { id: "comment", type: "text" as const, text: "first update" },
    { id: "thought", type: "thought" as const, text: "thinking summary" },
    { id: "tool", type: "tool" as const, text: long },
  ];
  patchSession(session.id, (s) => ({
    ...s,
    messages: [{ id: "assistant", name: "Codex", role: "assistant", time: 1, blocks }],
  }));
  const snapshot = await request("snapshot", { sessionId: session.id });
  const message = snapshot.sessions.find((s: any) => s.id === session.id).messages[0];
  expect(message.blocks.map((b: any) => b.type)).toEqual(["text", "thought", "tool"]);
  expect(message.blocks[2].text).toContain("内容已截取");
  let offset = 0,
    text = "",
    page;
  do {
    page = await request("get_message", {
      sessionId: session.id,
      messageId: "assistant",
      blockId: "tool",
      offset,
    });
    expect(page.text.length).toBeLessThanOrEqual(32000);
    text += page.text;
    offset = page.nextOffset || 0;
  } while (page.nextOffset !== null);
  expect(text).toBe(long);
  await expect(
    request("get_message", {
      sessionId: session.id,
      messageId: "assistant",
      blockId: "tool",
      offset: -1,
    }),
  ).rejects.toThrow();
  await expect(
    request("get_message", { sessionId: session.id, messageId: "assistant" }),
  ).rejects.toThrow("只能编辑用户消息");
});

test("mobile execution snapshots keep compact summaries and changes; image pages require recorded references and consent", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const original = JSON.stringify({
    type: "commandExecution",
    command: "echo " + "long ".repeat(1000),
    aggregatedOutput: "done",
  });
  patchSession(id, (s) => ({
    ...s,
    messages: [
      {
        id: "trace",
        status: "thinking",
        role: "assistant",
        name: "Codex",
        time: 1,
        blocks: [
          { id: "shell", type: "tool", text: original },
          {
            id: "picture",
            type: "tool",
            text: JSON.stringify({
              type: "imageView",
              path: "/private/screenshot.png",
            }),
          },
        ],
        fileChanges: Array.from({ length: 70 }, (_, i) => ({
          path: `src/file-${i}.ts`,
          status: "M",
          additions: i,
          deletions: 1,
        })),
      },
    ],
  }));
  const running = await request("snapshot", { sessionId: id });
  expect(running.sessions[0].messages[0].fileChanges).toBeUndefined();
  expect(await request("get_message_changes", { sessionId: id, messageId: "trace" })).toMatchObject(
    { total: 0, changes: [] },
  );
  patchSession(id, (s) => ({
    ...s,
    messages: s.messages.map((m) => ({ ...m, status: "completed" })),
  }));
  const snap = await request("snapshot", { sessionId: id });
  const m = snap.sessions[0].messages[0];
  expect(m.blocks[0].summary.label).toBe("运行命令");
  expect(m.blocks[0].summary.detail.length).toBeLessThanOrEqual(500);
  expect(m.blocks[1].image).toBe(true);
  expect(m.fileChanges).toHaveLength(10);
  expect(m.fileChangeCount).toBe(70);
  expect(
    await request("get_message_changes", {
      sessionId: id,
      messageId: "trace",
      offset: 10,
    }),
  ).toMatchObject({ total: 70, nextOffset: 60, changes: expect.any(Array) });
  const data = "a".repeat(300000);
  mock.call.mockImplementation(async (c) =>
    c === "read_message_image" ? { data, mime: "image/png", width: 300, height: 200 } : null,
  );
  const args = {
    sessionId: id,
    messageId: "trace",
    reference: "picture",
    thumbnail: true,
  };
  const first = await request("get_message_image", args);
  expect(first.data).toHaveLength(196608);
  expect(first.nextOffset).toBe(196608);
  const last = await request("get_message_image", {
    ...args,
    offset: first.nextOffset,
  });
  expect(first.data + last.data).toBe(data);
  expect(last.nextOffset).toBeNull();
  expect(mock.call.mock.calls.filter((c) => c[0] === "read_message_image")).toHaveLength(1);
  expect(mock.call).toHaveBeenCalledWith("read_message_image", {
    sessionId: id,
    messageId: "trace",
    reference: "picture",
    attachment: false,
    thumbnail: true,
  });
  await expect(request("get_message_image", { ...args, reference: "/etc/passwd" })).rejects.toThrow(
    "当前消息",
  );
  await expect(request("get_message_image", { ...args, messageId: "missing" })).rejects.toThrow(
    "当前消息",
  );
  await expect(request("get_message_image", { ...args, offset: -1 })).rejects.toThrow("范围");
  useRemote.setState({ approved: false });
  await expect(request("get_message_image", args)).rejects.toThrow("确认连接");
});

test("mobile sends during an active single-agent task and receives the same host queue projection", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (s) => ({
    ...s,
    status: "thinking",
    queuePaused: true,
    queueDetail: "请继续",
    queuedMessages: [
      {
        id: "queued",
        role: "user",
        name: "你",
        time: 1,
        hostQueued: true,
        queueRevision: 3,
        blocks: [{ id: "b", type: "text", text: "等待执行" }],
      },
    ],
  }));
  await request("send_message", { sessionId: id, text: "继续排队" });
  expect(useHub.getState().send).toHaveBeenCalledWith(
    "继续排队",
    [],
    expect.objectContaining({ sessionId: id, clientMessageId: expect.any(String) }),
  );
  const snapshot = await request("snapshot", { sessionId: id });
  expect(snapshot.capabilities).toContain("host_queue");
  expect(snapshot.sessions[0].queuedMessages[0]).toEqual({
    id: "queued",
    text: "等待执行",
    revision: 3,
    attachments: undefined,
  });
  expect(snapshot.sessions[0].queuePaused).toBe(true);
  await request("manage_queue", {
    sessionId: id,
    messageId: "queued",
    revision: 3,
    action: "send",
  });
  expect(mock.call).toHaveBeenCalledWith(
    "host_queue_control",
    expect.objectContaining({
      sessionId: id,
      messageId: "queued",
      revision: 3,
      action: "send",
    }),
  );
  await expect(
    request("manage_queue", {
      sessionId: id,
      messageId: "queued",
      revision: 2,
      action: "remove",
    }),
  ).rejects.toThrow("已被更新");
  useRemote.setState({ approved: false });
  await expect(
    request("manage_queue", {
      sessionId: id,
      messageId: "queued",
      revision: 3,
      action: "send",
    }),
  ).rejects.toThrow("确认连接");
});

test("mobile team controls bind the selected session and current team, preserve native errors and hide private instructions", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (s) => ({
    ...s,
    mode: "team",
    teamRun: {
      id: "team",
      hostManaged: true,
      hostRevision: 1,
      status: "active",
      userMessageId: "u",
      coordinatorId: "writer",
      tasks: [
        {
          id: "task",
          title: "任务",
          roleId: "writer",
          instruction: "PRIVATE_TASK_PROMPT",
          paths: [],
          dependsOn: [],
          access: "read",
          phase: "work",
          status: "running",
        },
      ],
    },
  }));
  const snapshot = await request("snapshot", { sessionId: id });
  expect(snapshot.sessions[0].teamRun.tasks[0].name).toBe("作者");
  expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_TASK_PROMPT");
  await expect(
    request("manage_team", { sessionId: id, teamId: "old", action: "pause" }),
  ).rejects.toThrow("团队任务已变化");
  await expect(
    request("manage_team", { sessionId: id, teamId: "team", action: "shell" }),
  ).rejects.toThrow("不支持");
  mock.call.mockRejectedValueOnce(new Error("成员正在停止"));
  await expect(
    request("manage_team", { sessionId: id, teamId: "team", action: "resume" }),
  ).rejects.toThrow("成员正在停止");
  mock.call.mockResolvedValueOnce({
    id: "team",
    sessionId: id,
    revision: 2,
    teamRun: {
      ...useHub.getState().sessions[0].teamRun,
      status: "paused",
      hostRevision: 2,
    },
    execution: null,
    status: "cancelled",
  });
  await request("manage_team", {
    sessionId: id,
    teamId: "team",
    action: "pause",
  });
  expect(useHub.getState().sessions[0].teamRun?.status).toBe("paused");
  expect(mock.call).toHaveBeenLastCalledWith(
    "host_team_control",
    expect.objectContaining({ id: "team", sessionId: id, action: "pause" }),
  );
});

test("device tasks persist correlation before execution and replay never launches twice or changes desktop focus", async () => {
  useHub.setState({
    workspaces: [{ id: "work-a", name: "A", path: "/fixture/a" }],
    page: "settings",
    activeSession: "existing",
    activeWorkspace: "other",
  });
  let release!: () => void;
  const saved = new Promise<void>((resolve) => {
    release = resolve;
  });
  const save = vi.fn(() => saved),
    send = vi.fn(async () => {});
  useHub.setState({ save, send });
  const args = {
    taskId: "device-task-123",
    text: "检查项目",
    workspaceId: "work-a",
    agentId: "codex",
  };
  const pending = request("dispatch_device_task", args);
  expect(send).not.toHaveBeenCalled();
  expect(useHub.getState().sessions).toHaveLength(1);
  const replay = await request("dispatch_device_task", args);
  expect(useHub.getState().activeSession).toBe("existing");
  expect(useHub.getState().activeWorkspace).toBe("other");
  expect(useHub.getState().page).toBe("settings");
  await expect(request("dispatch_device_task", { ...args, text: "冲突任务" })).rejects.toThrow(
    "未重复派发",
  );
  release();
  const result = await pending;
  expect(result).toEqual(replay);
  expect(save).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledExactlyOnceWith("检查项目", [], {
    sessionId: result.id,
  });
  expect(await request("find_device_task", { taskId: args.taskId })).toEqual(result);
  expect(await request("find_device_task", { taskId: "missing-task" })).toBeNull();
  const snapshot = await request("snapshot");
  expect(snapshot.capabilities).toContain("device_tasks");
  expect(snapshot.sessions[0].deviceTask).toEqual({
    id: args.taskId,
    error: undefined,
  });
  expect(JSON.stringify(snapshot.sessions[0].deviceTask)).not.toContain("检查项目");
});

test("failed durable device admission never runs and reports the failure for reconciliation", async () => {
  useHub.setState({
    workspaces: [{ id: "work-a", name: "A", path: "/fixture/a" }],
    save: vi.fn(async () => {
      throw Error("disk full");
    }),
  });
  const args = {
    taskId: "device-task-fail",
    text: "任务",
    workspaceId: "work-a",
    agentId: "codex",
  };
  await expect(request("dispatch_device_task", args)).rejects.toThrow("disk full");
  expect(useHub.getState().send).not.toHaveBeenCalled();
  expect(useHub.getState().sessions[0].deviceTask?.error).toContain("任务没有启动");
  await request("dispatch_device_task", args);
  expect(useHub.getState().send).not.toHaveBeenCalled();
});

test("device results page actual assistant text only and cannot read other conversations through arbitrary session IDs", async () => {
  useHub.setState({
    workspaces: [{ id: "work-a", name: "A", path: "/fixture/a" }],
  });
  const { id } = await request("dispatch_device_task", {
    taskId: "device-task-result",
    text: "任务",
    workspaceId: "work-a",
    agentId: "codex",
  });
  const text = "结果".repeat(17000);
  patchSession(id, (session) => ({
    ...session,
    messages: [
      {
        id: "reply",
        role: "assistant",
        name: "Codex",
        time: 1,
        status: "completed",
        blocks: [
          { id: "output", type: "text", text },
          { id: "private-thinking", type: "thinking", text: "内部思考" },
        ],
      } as any,
    ],
  }));
  const first = await request("device_task_result", {
    taskId: "device-task-result",
  });
  expect(first).toEqual({ text: text.slice(0, 32000), nextOffset: 32000 });
  const second = await request("device_task_result", {
    taskId: "device-task-result",
    offset: first.nextOffset,
  });
  expect(second).toEqual({ text: text.slice(32000), nextOffset: null });
  await expect(request("device_task_result", { taskId: "unknown", sessionId: id })).rejects.toThrow(
    "不存在",
  );
  await expect(
    request("device_task_result", { taskId: "device-task-result", offset: -1 }),
  ).rejects.toThrow("范围无效");
});

test("mobile pages to the earliest message while repeated live snapshots preserve prior agent history", async () => {
  const { mergeHistory } = await import("../../../packages/protocol/message-history");
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (s) => ({
    ...s,
    messages: Array.from({ length: 103 }, (_, i) => ({
      id: "history-" + i,
      role: i % 2 ? "assistant" : "user",
      name: i % 2 ? "角色" + (i % 3) : "你",
      time: i,
      blocks: [{ id: "text-" + i, type: "text", text: "历史消息" + i }],
    })) as any,
  }));
  let state = await request("snapshot", { sessionId: id });
  expect(state.sessions.find((s: any) => s.id === id).messageTotal).toBe(103);
  for (let i = 0; i < 5; i++) {
    const session = state.sessions.find((s: any) => s.id === id);
    if (session.messages.length === 103) break;
    const history = await request("message_history", {
      sessionId: id,
      before: session.messages[0].id,
    });
    expect(history.messages.length).toBeGreaterThan(0);
    state = mergeHistory(state, {
      ...state,
      sessions: state.sessions.map((s: any) =>
        s.id === id ? { ...s, messages: [...history.messages, ...s.messages] } : s,
      ),
    });
    state = mergeHistory(state, await request("snapshot", { sessionId: id }));
  }
  const messages = state.sessions.find((s: any) => s.id === id).messages;
  expect(messages).toHaveLength(103);
  expect(messages[0].id).toBe("history-0");
  expect(new Set(messages.map((m: any) => m.id)).size).toBe(103);
  await expect(request("message_history", { sessionId: id, before: "absent" })).rejects.toThrow(
    "历史消息位置已失效",
  );
});

test("cached conversation switches select the source and return only a version receipt when unchanged", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (session) => ({
    ...session,
    messages: [
      {
        id: "cached-message",
        role: "assistant",
        name: "Agent",
        time: 1,
        status: "completed",
        blocks: [{ id: "block", type: "text", text: "缓存正文" }],
      },
    ],
  }));
  const first = await request("view_session", { sessionId: id });
  expect(first.unchanged).toBe(false);
  const original = first.snapshot.sessions.find((session: any) => session.id === id);
  expect(original.messageView).toBe("full");
  expect(original.blocks).toBeUndefined();
  expect(original.messages[0].blocks[0].contentVersion).toBeTypeOf("string");
  const second = await request("view_session", { sessionId: id, version: first.version });
  expect(second).toEqual({ sessionId: id, version: first.version, unchanged: true });
  expect((await request("snapshot")).selectedSessionId).toBe(id);
  expect(JSON.stringify(second).length).toBeLessThan(200);
});

test("source message updates invalidate cached views and long text even when the preview prefix is unchanged", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const text = "长正文".repeat(8000);
  patchSession(id, (session) => ({
    ...session,
    messages: [
      {
        id: "long-reply",
        role: "assistant",
        name: "Agent",
        time: 1,
        status: "completed",
        blocks: [{ id: "long-block", type: "text", text: text + "旧结尾" }],
      },
    ],
  }));
  const first = await request("view_session", { sessionId: id });
  const block = first.snapshot.sessions.find((s: any) => s.id === id).messages[0].blocks[0];
  patchSession(id, (session) => ({
    ...session,
    messages: session.messages.map((message) => ({
      ...message,
      blocks: message.blocks.map((block) => ({ ...block, text: text + "新结尾" })),
    })),
  }));
  const changed = await request("view_session", { sessionId: id, version: first.version });
  expect(changed.unchanged).toBe(false);
  expect(changed.version).not.toBe(first.version);
  const next = changed.snapshot.sessions.find((s: any) => s.id === id).messages[0].blocks[0];
  expect(next.text).toBe(block.text);
  expect(next.contentVersion).not.toBe(block.contentVersion);
});

test("other conversations do not invalidate a cached view and removed conversations cannot be restored", async () => {
  const first = await request("new_session", { agentId: "codex" });
  const second = await request("new_session", { agentId: "codex" });
  const cached = await request("view_session", { sessionId: first.id });
  patchSession(second.id, (session) => ({ ...session, name: "其他会话更新" }));
  expect(
    (await request("view_session", { sessionId: first.id, version: cached.version })).unchanged,
  ).toBe(true);
  useHub.setState({
    sessions: useHub.getState().sessions.filter((session) => session.id !== first.id),
  });
  await expect(
    request("view_session", { sessionId: first.id, version: cached.version }),
  ).rejects.toThrow("找不到");
});

test("viewing a session result updates the host, other controllers and their indexes without clearing a newer result", async () => {
  const { createRemote } = await import("../src/lib/remote");
  const other = createRemote("qa-result-reader");
  other.useRemote.setState({ approved: true });
  const observe = (method: string) => other.dispatchRemote({ type: "request", method });
  const { id } = await request("new_session", { agentId: "codex" });
  const updateResult = (status: "completed" | "error", finishedAt: number) =>
    patchSession(id, (session) => ({
      ...session,
      status,
      messages: [{ id: "reply", role: "assistant", time: 1, finishedAt, status, blocks: [] }],
    }));
  updateResult("completed", 2);
  const history = await request("view_session", { sessionId: id });
  const green = history.snapshot.sessions[0].result;
  expect(green).toMatchObject({ kind: "completed", at: 2 });
  const before = await observe("session_index");
  const ack = (resultId: string) => request("mark_session_viewed", { sessionId: id, resultId });
  const save = useHub.getState().save;
  await expect(ack(green.id)).resolves.toEqual({ ok: true });
  expect(save).toHaveBeenCalled();
  expect(useHub.getState().sessions[0].viewedResultId).toBe(green.id);
  expect((await observe("snapshot")).sessions[0].result).toEqual({ ...green, viewed: true });
  expect(await request("view_session", { sessionId: id, version: history.version })).toMatchObject({
    unchanged: true,
    version: history.version,
  });
  const after = await observe("session_index");
  expect(after.items[0].result?.viewed).toBe(true);
  expect(after.version).not.toBe(before.version);

  updateResult("error", 3);
  expect(await request("view_session", { sessionId: id, version: history.version })).toMatchObject({
    unchanged: false,
  });
  await ack(green.id);
  const red = (await observe("snapshot")).sessions[0].result;
  expect(red).toMatchObject({ kind: "error", at: 3 });
  expect(red.viewed).toBeUndefined();
  expect(useHub.getState().markSessionViewed(id)).toBe(true);
  expect((await request("snapshot")).sessions[0].result).toEqual({ ...red, viewed: true });
  updateResult("error", 4);
  expect((await request("snapshot")).sessions[0].result?.viewed).toBeUndefined();
});

test("mobile team decisions require the exact pending question and explicit role consent", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const respond = vi.fn(async () => {});
  useHub.setState({
    respondTeam: respond,
    roles: [
      {
        id: "research",
        name: "研究员",
        identity: "检索核验资料",
        agentId: "codex",
        profileId: "",
        color: "gray",
      },
    ],
  });
  patchSession(id, (s) => ({
    ...s,
    mode: "team",
    teamRun: {
      id: "team",
      userMessageId: "u",
      coordinatorId: "lead",
      status: "waiting",
      tasks: [],
      hostManaged: true,
      governance: {
        kind: "general",
        reviewerId: "qa",
        reason: "独立复核",
        artifacts: [],
        finalArtifacts: [],
        interaction: {
          id: "decision",
          kind: "add_role",
          question: "需要研究员加入吗？",
          options: [],
          roleIds: ["research"],
          requestedBy: "lead",
        },
      },
    },
  }));
  const snapshot = await request("snapshot", { sessionId: id });
  expect(snapshot.sessions[0].teamRun.interaction.id).toBe("decision");
  await expect(
    request("manage_team", {
      sessionId: id,
      teamId: "team",
      action: "respond",
      interactionId: "old",
      approve: true,
      roleId: "research",
    }),
  ).rejects.toThrow("确认问题已变化");
  expect(respond).not.toHaveBeenCalled();
  await request("manage_team", {
    sessionId: id,
    teamId: "team",
    action: "respond",
    interactionId: "decision",
    approve: false,
  });
  expect(respond).toHaveBeenLastCalledWith(id, "decision", "", false, undefined);
  await expect(
    request("manage_team", {
      sessionId: id,
      teamId: "team",
      action: "respond",
      interactionId: "decision",
      approve: true,
      roleId: "arbitrary-role",
    }),
  ).rejects.toThrow("本次请求");
  await request("manage_team", {
    sessionId: id,
    teamId: "team",
    action: "respond",
    interactionId: "decision",
    approve: true,
    roleId: "research",
  });
  expect(respond).toHaveBeenLastCalledWith(
    id,
    "decision",
    "",
    true,
    expect.objectContaining({ id: "research" }),
  );
});

test("device dispatch retains source conversation identity and rejects reusing it for another origin", async () => {
  useHub.setState({
    workspaces: [{ id: "remote-project", name: "远程项目", path: "/tmp" } as any],
  });
  const origin = {
    sessionId: "origin-session",
    userMessageId: "origin-message",
    sessionName: "来源对话",
    deviceName: "办公室电脑",
  };
  const args = {
    taskId: "device-source-123",
    text: "远端独立核验",
    workspaceId: "remote-project",
    agentId: "codex",
    origin,
  };
  const { id } = await request("dispatch_device_task", args);
  const session = useHub.getState().sessions.find((s) => s.id === id)!;
  expect(session.deviceTask?.origin).toEqual(origin);
  await expect(
    request("dispatch_device_task", {
      ...args,
      origin: { ...origin, sessionId: "another-session" },
    }),
  ).rejects.toThrow("未重复派发");
  await expect(
    request("dispatch_device_task", {
      ...args,
      taskId: "invalid-source-123",
      origin: { ...origin, deviceName: 42 },
    }),
  ).rejects.toThrow("来源会话信息");
});

test("device dispatch persists an immutable context snapshot and exposes ordered task state", async () => {
  useHub.setState({
    workspaces: [{ id: "context-project", name: "上下文项目", path: "/tmp" } as any],
  });
  const contextSnapshot = createContextSnapshot({
    taskId: "device-context-123",
    attemptId: "attempt-context-123",
    title: "远端上下文",
    instruction: "执行带版本上下文的检查",
    projectRefs: [{ logicalProjectId: "context-project", role: "primary" }],
    history: { mode: "new_run_with_pack", sourceSessionId: "source-session" },
    executionPolicy: { allowQueue: true, allowBackground: false },
  });
  const result = await request("dispatch_device_task", {
    taskId: contextSnapshot.taskId,
    commandId: "command-context-123",
    attemptId: contextSnapshot.attemptId,
    text: contextSnapshot.intent.instruction,
    workspaceId: "context-project",
    agentId: "codex",
    contextSnapshot,
  });
  const session = useHub.getState().sessions.find((item) => item.id === result.id)!;
  expect(session.deviceTask?.contextSnapshot?.digest).toBe(contextSnapshot.digest);
  expect(session.deviceTask?.contextProjection).toMatchObject({
    taskId: contextSnapshot.taskId,
    attemptId: contextSnapshot.attemptId,
    state: "accepted",
    eventSeq: 1,
  });
  expect(session.deviceTask?.contextEvents).toHaveLength(1);
  const visible = await request("snapshot");
  expect(visible.sessions[0].deviceTask).toMatchObject({
    id: contextSnapshot.taskId,
    commandId: "command-context-123",
    attemptId: contextSnapshot.attemptId,
    contextDigest: contextSnapshot.digest,
  });
  expect(JSON.stringify(visible)).not.toContain("执行带版本上下文的检查");
  expect(await request("device_task_state", { taskId: contextSnapshot.taskId })).toMatchObject({
    taskId: contextSnapshot.taskId,
    attemptId: contextSnapshot.attemptId,
    state: "accepted",
    eventSeq: 1,
  });
  patchSession(session.id, (current) => ({
    ...current,
    messages: [
      {
        id: "context-reply",
        role: "assistant",
        name: "Codex",
        time: 2,
        status: "completed",
        blocks: [{ id: "context-text", type: "text", text: "通过" }],
      },
    ],
    status: "idle",
  }));
  const events = await request("device_task_events", {
    taskId: contextSnapshot.taskId,
    afterSeq: 0,
  });
  expect(events.events.map((item: any) => item.seq)).toEqual([1, 2]);
  expect(events.events.at(-1)).toMatchObject({ state: "succeeded", data: { result: "通过" } });
  expect(
    useHub.getState().sessions.find((item) => item.id === session.id)?.deviceTask?.contextEvents,
  ).toHaveLength(2);
});

test("context attachments are accepted only after the received bytes match the snapshot digest", async () => {
  useHub.setState({
    workspaces: [{ id: "digest-project", name: "摘要项目", path: "/tmp" } as any],
  });
  const upload = await request("upload_begin", { name: "digest.txt", size: 3 });
  await request("upload_chunk", { uploadId: upload.id, offset: 0, data: "YWJj" });
  await request("upload_finish", { uploadId: upload.id });
  const attachment = {
    attachmentId: upload.id,
    digest: "sha256-ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    size: 3,
    mediaType: "text/plain",
  };
  const contextSnapshot = createContextSnapshot({
    taskId: "device-digest-123",
    attemptId: "attempt-digest-123",
    instruction: "使用已核验附件执行检查",
    projectRefs: [{ logicalProjectId: "digest-project", role: "primary" }],
    attachments: [attachment],
  });
  const args = {
    taskId: contextSnapshot.taskId,
    text: contextSnapshot.intent.instruction,
    workspaceId: "digest-project",
    agentId: "codex",
    contextSnapshot,
  };
  await expect(request("dispatch_device_task", { ...args, commandId: "a\nb" })).rejects.toThrow(
    "命令标识",
  );
  await expect(request("dispatch_device_task", { ...args, attemptId: "other" })).rejects.toThrow(
    "执行标识",
  );
  const accepted = await request("dispatch_device_task", args);
  expect(accepted).toMatchObject({ state: "accepted" });
  expect(useHub.getState().send).toHaveBeenCalledExactlyOnceWith(
    args.text,
    [expect.objectContaining({ id: "saved", name: "digest.txt", path: "/local/copied/notes.txt" })],
    { sessionId: accepted.id },
  );
  const invalid = createContextSnapshot({
    taskId: "device-digest-invalid",
    attemptId: "attempt-digest-invalid",
    instruction: contextSnapshot.intent.instruction,
    projectRefs: [{ logicalProjectId: "digest-project", role: "primary" }],
    attachments: [{ ...attachment, digest: "sha256-invalid" }],
  });
  await expect(
    request("dispatch_device_task", {
      taskId: invalid.taskId,
      text: invalid.intent.instruction,
      workspaceId: "digest-project",
      agentId: "codex",
      contextSnapshot: invalid,
    }),
  ).rejects.toThrow("附件");
  await request("upload_remove", { uploadId: upload.id });
  await expect(request("dispatch_device_task", args)).resolves.toEqual(accepted);
  expect(useHub.getState().send).toHaveBeenCalledTimes(1);
});

test("mobile keeps every project conversation beyond the former snapshot cap under verbose histories", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const base = useHub.getState().sessions.find((s) => s.id === id)!;
  useHub.setState({
    sessions: Array.from({ length: 140 }, (_, i) => ({
      ...base,
      id: i === 0 ? id : "project-chat-" + i,
      name: "项目会话 " + i,
      workspaceId: "shared-project",
      created: i,
      messages: [
        {
          id: "m-" + i,
          role: "assistant",
          name: "Agent",
          time: i,
          blocks: [
            { id: "b-" + i, type: "tool", text: "大段执行记录".repeat(20000) },
            { id: "reply-" + i, type: "text", text: "当前答复" + i },
          ],
        },
      ] as any,
    })),
  });
  const snapshot = await request("snapshot", { sessionId: id });
  expect(snapshot.sessions).toHaveLength(140);
  expect(snapshot.sessions.every((s: any) => s.workspaceId === "shared-project")).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(snapshot)).length).toBeLessThan(384 * 1024 + 50);
  const selected = await request("snapshot", { sessionId: "project-chat-139" });
  expect(selected.sessions.find((s: any) => s.id === "project-chat-139").messages.at(-1).text).toBe(
    "当前答复139",
  );
});

test("mobile detail reads the complete archived process record rather than its compact preview", async () => {
  const session = useHub.getState().newSession()!;
  const full = "完整执行日志".repeat(18000);
  const hash = "a".repeat(64);
  patchSession(session.id, (s) => ({
    ...s,
    messages: [
      {
        id: "archived",
        name: "Agent",
        role: "assistant",
        time: 1,
        status: "completed",
        blocks: [
          {
            id: "tool",
            type: "tool",
            text: "按需读取预览",
            textSource: hash,
            textBytes: full.length * 3,
          },
        ],
      },
    ],
  }));
  mock.call.mockImplementation(async (command, args) =>
    command === "read_transcript_text" && args.hash === hash ? full : null,
  );
  let received = "",
    offset = 0;
  for (;;) {
    const page = await request("get_message", {
      sessionId: session.id,
      messageId: "archived",
      blockId: "tool",
      offset,
    });
    expect(page.text.length).toBeLessThanOrEqual(32000);
    received += page.text;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  expect(received).toBe(full);
  expect(mock.call).toHaveBeenCalledWith("read_transcript_text", { hash });
});

test("mobile can change Agent and model mid-run and branch with chat history", async () => {
  useHub.setState({
    detections: [
      { id: "codex", installed: true },
      { id: "claude", installed: true },
    ] as any,
  });
  mock.call.mockImplementation(async (command) =>
    command === "discover_agent_models"
      ? [{ id: "claude-model", name: "Claude model", internal: "private" }]
      : null,
  );
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (session) => ({
    ...session,
    status: "thinking",
    nativeIds: { old: "old-thread" },
    messages: [
      {
        id: "previous",
        role: "user",
        name: "你",
        time: 1,
        blocks: [{ id: "text", type: "text", text: "历史消息" }],
      },
    ],
  }));
  const choices = await request("agent_models", { sessionId: id, agentId: "claude" });
  expect(choices.native).toEqual([{ id: "claude-model", name: "Claude model" }]);
  const snapshot = await request("set_session_agent", {
    sessionId: id,
    agentId: "claude",
    nativeModel: "claude-model",
  });
  expect(snapshot.sessions.find((session: any) => session.id === id)).toMatchObject({
    status: "thinking",
    agentId: "claude",
    nativeModel: "claude-model",
  });
  const fork = await request("fork_session", { sessionId: id });
  expect(fork.id).not.toBe(id);
  expect(fork.snapshot.sessions.find((session: any) => session.id === fork.id)).toMatchObject({
    status: "idle",
    agentId: "claude",
    nativeModel: "claude-model",
    messages: [expect.objectContaining({ text: "历史消息" })],
  });
  expect(useHub.getState().sessions.find((session) => session.id === id)).toMatchObject({
    status: "thinking",
    nativeIds: {},
  });
});

test("mobile model metadata and reasoning settings reach new and existing sessions", async () => {
  const models = [
    {
      id: "reasoning-model",
      name: "支持思考的模型",
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "较快" },
        { reasoningEffort: "high", description: "更深入" },
        { reasoningEffort: "ultra" },
      ],
      privateConfig: "must-not-leave-host",
    },
  ];
  mock.call.mockImplementation(async (command) =>
    command === "discover_agent_models" ? models : null,
  );
  const choices = await request("agent_models", { agentId: "codex" });
  expect(choices.native[0]).toMatchObject({
    isDefault: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low" },
      { reasoningEffort: "high" },
      { reasoningEffort: "ultra" },
    ],
  });
  expect(JSON.stringify(choices)).not.toContain("must-not-leave-host");
  const { id } = await request("new_session", {
    agentId: "codex",
    nativeModel: "reasoning-model",
    reasoningEffort: "ultra",
  });
  let snapshot = await request("snapshot", { sessionId: id });
  expect(snapshot.capabilities).toContain("session_reasoning");
  expect(snapshot.sessions.find((session: any) => session.id === id).reasoningEffort).toBe("ultra");
  patchSession(id, (session) => ({
    ...session,
    status: "thinking",
    nativeIds: { keep: "thread" },
  }));
  await request("set_session_agent", {
    sessionId: id,
    agentId: "codex",
    nativeModel: "reasoning-model",
    reasoningEffort: "low",
  });
  expect(useHub.getState().sessions.find((session) => session.id === id)).toMatchObject({
    status: "thinking",
    reasoningEffort: "low",
    nativeIds: { keep: "thread" },
  });
  // Existing clients that omit the new field preserve an unchanged selection.
  await request("set_session_agent", {
    sessionId: id,
    agentId: "codex",
    nativeModel: "reasoning-model",
  });
  expect(useHub.getState().sessions.find((session) => session.id === id)?.reasoningEffort).toBe(
    "low",
  );
  snapshot = await request("set_session_agent", {
    sessionId: id,
    agentId: "codex",
    nativeModel: "reasoning-model",
    reasoningEffort: "",
  });
  expect(
    snapshot.sessions.find((session: any) => session.id === id).reasoningEffort,
  ).toBeUndefined();
  await request("set_session_agent", {
    sessionId: id,
    agentId: "codex",
    nativeModel: "reasoning-model",
    reasoningEffort: "high",
  });
  await request("set_session_agent", {
    sessionId: id,
    agentId: "codex",
    nativeModel: "other-model",
  });
  expect(
    useHub.getState().sessions.find((session) => session.id === id)?.reasoningEffort,
  ).toBeUndefined();
});

test.each(["ultra", "high\n", "x".repeat(33)])(
  "mobile rejects an unsupported or invalid reasoning effort: %s",
  async (reasoningEffort) => {
    mock.call.mockImplementation(async (command) =>
      command === "discover_agent_models"
        ? [
            {
              id: "reasoning-model",
              name: "模型",
              supportedReasoningEfforts: [{ reasoningEffort: "low" }],
            },
          ]
        : null,
    );
    await expect(
      request("new_session", { agentId: "codex", nativeModel: "reasoning-model", reasoningEffort }),
    ).rejects.toThrow("思考深度");
    expect(useHub.getState().sessions).toHaveLength(0);
  },
);

test("mobile explicit model refresh bypasses the host model cache", async () => {
  mock.call.mockImplementation(async (command) =>
    command === "discover_agent_models" ? [{ id: "model", name: "模型" }] : null,
  );
  await request("agent_models", { agentId: "codex" });
  await request("agent_models", { agentId: "codex" });
  expect(mock.call.mock.calls.filter(([name]) => name === "discover_agent_models")).toHaveLength(1);
  await request("agent_models", { agentId: "codex", refresh: true });
  expect(mock.call.mock.calls.filter(([name]) => name === "discover_agent_models")).toHaveLength(2);
});

test.each(["claude", "opencode", "codebuddy", "dsh", "kimi"])(
  "remote sessions use the model-specific reasoning options for %s",
  async (agentId) => {
    useHub.setState({ detections: [{ id: agentId, installed: true }] as any });
    const capability = { reasoningEffort: "high", label: "Deep", description: "Provider setting" };
    const independentCatalog = agentId === "claude";
    mock.call.mockImplementation(async (command, args) =>
      command === "discover_agent_models"
        ? [
            {
              id: "deep",
              name: "Deep Model",
              supportedReasoningEfforts:
                independentCatalog || args.reasoningModel === "deep" ? [capability] : [],
            },
            { id: "plain", name: "Plain model" },
          ]
        : null,
    );
    const catalog = await request("agent_models", { agentId, reasoningModel: "deep" });
    expect(catalog.native[0].supportedReasoningEfforts).toEqual([capability]);
    const { id } = await request("new_session", {
      agentId,
      nativeModel: "deep",
      reasoningEffort: "high",
    });
    expect(useHub.getState().sessions.find((session) => session.id === id)?.reasoningEffort).toBe(
      "high",
    );
    await expect(
      request("new_session", { agentId, nativeModel: "plain", reasoningEffort: "high" }),
    ).rejects.toThrow("不支持选择思考深度");
    await request("set_session_agent", {
      sessionId: id,
      agentId,
      nativeModel: "deep",
      reasoningEffort: "",
    });
    expect(
      useHub.getState().sessions.find((session) => session.id === id)?.reasoningEffort,
    ).toBeUndefined();
  },
);

test("Cursor remote sessions select CLI variants without a model-specific catalog request", async () => {
  useHub.setState({ detections: [{ id: "cursor", installed: true }] as any });
  const variants = [
    { id: "grok-4.7-low", name: "Grok 4.7 Low", supportedReasoningEfforts: [] },
    { id: "grok-4.7-xhigh-fast", name: "Grok 4.7 Extra High Fast", supportedReasoningEfforts: [] },
  ];
  mock.call.mockImplementation(async (command) =>
    command === "discover_agent_models" ? variants : null,
  );
  const { id } = await request("new_session", { agentId: "cursor", nativeModel: "grok-4.7-low" });
  patchSession(id, (session) => ({ ...session, reasoningEffort: "high" }));
  const catalog = await request("agent_models", {
    agentId: "cursor",
    reasoningModel: "grok-4.7-low",
  });
  expect(catalog.native).toEqual(variants);
  await request("set_session_agent", {
    sessionId: id,
    agentId: "cursor",
    nativeModel: "grok-4.7-xhigh-fast",
  });
  await request("agent_models", { agentId: "cursor", reasoningModel: "grok-4.7-xhigh-fast" });
  const discovery = mock.call.mock.calls.filter(([command]) => command === "discover_agent_models");
  expect(discovery).toHaveLength(1);
  expect(discovery[0][1].reasoningModel).toBeUndefined();
  const session = useHub.getState().sessions.find((session) => session.id === id);
  expect(session?.nativeModel).toBe("grok-4.7-xhigh-fast");
  expect(session?.reasoningEffort).toBeUndefined();
});

test("ACP catalogs expose native models without offering unsupported custom providers", async () => {
  useHub.setState({
    detections: [{ id: "cursor", installed: true }] as any,
    profiles: [{ id: "custom", name: "自定义模型", apiKey: "must-not-leave-host" }] as any,
  });
  mock.call.mockImplementation(async (command) =>
    command === "discover_agent_models"
      ? [{ id: "cursor-model", name: "Cursor 模型", isDefault: true }]
      : null,
  );
  const catalog = await request("agent_models", { agentId: "cursor" });
  expect(catalog.native).toEqual([{ id: "cursor-model", name: "Cursor 模型", isDefault: true }]);
  expect(catalog.profiles).toEqual([]);
  expect(JSON.stringify(catalog)).not.toContain("must-not-leave-host");
  const snapshot = await request("snapshot");
  expect(snapshot.agents).toContainEqual({ id: "cursor", name: "Cursor", customModels: false });
  await expect(request("new_session", { agentId: "cursor", profileId: "custom" })).rejects.toThrow(
    "不支持自定义模型",
  );
  expect(useHub.getState().sessions).toHaveLength(0);
});

test.each(["codex", "claude", "zcode"])(
  "%s catalogs keep compatible custom provider choices",
  async (agentId) => {
    useHub.setState({
      detections: [{ id: agentId, installed: true }] as any,
      profiles: [{ id: "custom", name: "自定义模型", apiKey: "private-key" }] as any,
    });
    mock.call.mockImplementation(async (command) =>
      command === "discover_agent_models" ? [] : null,
    );
    const catalog = await request("agent_models", { agentId });
    expect(catalog.profiles).toEqual([{ id: "custom", name: "自定义模型" }]);
    expect((await request("snapshot")).agents[0].customModels).toBe(true);
  },
);

test("failed ACP model discovery offers a working default and a retry", async () => {
  useHub.setState({ detections: [{ id: "cursor", installed: true }] as any });
  mock.call.mockRejectedValue(new Error("offline"));
  const catalog = await request("agent_models", { agentId: "cursor" });
  expect(catalog.native).toEqual([]);
  expect(catalog.profiles).toEqual([]);
  expect(catalog.error).toContain("CLI 默认模型");
  expect(catalog.error).not.toContain("选择自定义模型");
});

test("mobile reasoning applies to the CLI default and custom profiles in new and existing sessions", async () => {
  mock.call.mockImplementation(async (command) =>
    command === "discover_agent_models"
      ? [
          {
            id: "default-model",
            name: "默认模型",
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          },
        ]
      : null,
  );
  const { id } = await request("new_session", { agentId: "codex", reasoningEffort: "high" });
  const session = useHub.getState().sessions.find((item) => item.id === id);
  expect(session?.reasoningEffort).toBe("high");
  expect(session?.nativeModel).toBeUndefined();
  useHub.setState({ profiles: [{ id: "custom", name: "自定义模型" }] as any });
  const calls = mock.call.mock.calls.length;
  await request("set_session_agent", {
    sessionId: id,
    agentId: "codex",
    profileId: "custom",
    reasoningEffort: "high",
  });
  expect(useHub.getState().sessions.find((item) => item.id === id)).toMatchObject({
    profileId: "custom",
    nativeModel: undefined,
    reasoningEffort: "high",
  });
  const created = await request("new_session", {
    agentId: "codex",
    profileId: "custom",
    reasoningEffort: "xhigh",
  });
  expect(useHub.getState().sessions.find((item) => item.id === created.id)).toMatchObject({
    profileId: "custom",
    reasoningEffort: "xhigh",
  });
  expect(mock.call.mock.calls.slice(calls).some(([name]) => name === "discover_agent_models")).toBe(
    false,
  );
  await request("set_session_agent", {
    sessionId: id,
    agentId: "codex",
    profileId: "custom",
    reasoningEffort: "",
  });
  expect(
    useHub.getState().sessions.find((item) => item.id === id)?.reasoningEffort,
  ).toBeUndefined();
});

test.each([{ models: [] }, { models: [{ id: "other", name: "Other" }] }])(
  "mobile uses Agent reasoning capabilities when the selected model has no metadata: %j",
  async ({ models }) => {
    mock.call.mockImplementation(async (command) =>
      command === "discover_agent_models" ? models : null,
    );
    const { id } = await request("new_session", {
      agentId: "codex",
      nativeModel: "unlisted-model",
      reasoningEffort: "high",
    });
    expect(useHub.getState().sessions.find((item) => item.id === id)?.reasoningEffort).toBe("high");
  },
);

test("Agent reasoning metadata survives failed model discovery and remains usable", async () => {
  mock.call.mockRejectedValue(new Error("offline"));
  const catalog = await request("agent_models", { agentId: "codex" });
  expect(catalog.native).toEqual([]);
  expect(catalog.reasoningEfforts.map((item: any) => item.reasoningEffort)).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  const { id } = await request("new_session", { agentId: "codex", reasoningEffort: "medium" });
  expect(useHub.getState().sessions.find((item) => item.id === id)?.reasoningEffort).toBe("medium");
});

test("unsupported Agents still reject reasoning settings with custom models", async () => {
  useHub.setState({
    profiles: [{ id: "custom", name: "自定义模型" }] as any,
    detections: [{ id: "claude", installed: true }] as any,
  });
  await expect(
    request("new_session", {
      agentId: "claude",
      profileId: "custom",
      reasoningEffort: "high",
    }),
  ).rejects.toThrow("不支持选择思考深度");
});

test("authorization revoked while reasoning discovery is pending cannot create a session", async () => {
  let finish!: (value: unknown) => void;
  mock.call.mockImplementation((command) =>
    command === "discover_agent_models"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(null),
  );
  const pending = request("new_session", {
    agentId: "codex",
    nativeModel: "model",
    reasoningEffort: "high",
  });
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  useRemote.setState({ approved: false });
  finish([{ id: "model", name: "模型", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }]);
  await expect(pending).rejects.toThrow("授权已失效");
  expect(useHub.getState().sessions).toHaveLength(0);
});

test("mobile send waits for queue receipt, reports rejection, and deduplicates retries", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const clientMessageId = crypto.randomUUID();
  const args = { sessionId: id, clientMessageId, text: "继续" };
  const send = vi
    .fn()
    .mockRejectedValueOnce(new Error("任务无法入队"))
    .mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        accept = () => {
          patchSession(id, (session) => ({
            ...session,
            queuedMessages: [
              {
                id: clientMessageId,
                role: "user",
                name: "你",
                time: 1,
                blocks: [{ id: "content", type: "text", text: args.text }],
              },
            ],
          }));
          resolve();
        };
      });
    });
  let accept!: () => void;
  useHub.setState({ send });
  await expect(request("send_message", args)).rejects.toThrow("任务无法入队");
  const pending = request("send_message", args);
  const duplicate = request("send_message", args);
  let received = false;
  void pending.then(() => {
    received = true;
  });
  await Promise.resolve();
  expect(received).toBe(false);
  accept();
  await expect(Promise.all([pending, duplicate, request("send_message", args)])).resolves.toEqual([
    { ok: true },
    { ok: true },
    { ok: true },
  ]);
  expect(send).toHaveBeenCalledTimes(2);
});

test("desktop creation retries return the durable original session without changing source focus", async () => {
  const { id: localId } = await request("new_session", { agentId: "codex" });
  const creationId = crypto.randomUUID();
  const args = { agentId: "codex", clientSessionId: creationId };
  expect(await request("new_session", args)).toEqual({ id: creationId });
  expect(useHub.getState().activeSession).toBe(localId);
  expect(
    useHub.getState().sessions.find((session) => session.id === creationId)?.remoteCreationId,
  ).toBe(creationId);
  expect(await request("new_session", args)).toEqual({ id: creationId });
  expect(useHub.getState().sessions.filter((session) => session.id === creationId)).toHaveLength(1);
  expect(useHub.getState().save).toHaveBeenCalled();
  await expect(request("new_session", { ...args, clientSessionId: localId })).rejects.toThrow(
    "已被使用",
  );
});

test("desktop stop tokens cannot stop a later execution and receipt checks survive full snapshot limits", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const stop = vi.fn(async () => {});
  useHub.setState({ stop });
  patchSession(id, (session) => ({
    ...session,
    status: "thinking",
    messages: [
      {
        id: "old-message",
        runId: "old-run",
        role: "assistant",
        blocks: [],
        time: 1,
        status: "completed",
        segmentClosed: true,
      },
      { id: "user-durable-id", role: "user", blocks: [], time: 2 },
      {
        id: "new-message",
        runId: "new-run",
        role: "assistant",
        blocks: [],
        time: 3,
        status: "thinking",
      },
    ],
  }));
  expect(await request("execution_state", { sessionId: id })).toMatchObject({
    executionToken: "new-run",
    busy: true,
  });
  await expect(request("stop_run", { sessionId: id, executionToken: "old-run" })).rejects.toThrow(
    "已变化",
  );
  expect(stop).not.toHaveBeenCalled();
  await request("stop_run", { sessionId: id, executionToken: "new-run" });
  expect(stop).toHaveBeenCalledExactlyOnceWith(id);
  expect(
    await request("message_receipt", { sessionId: id, clientMessageId: "user-durable-id" }),
  ).toEqual({ accepted: true });
});

test("two authorized controller channels cannot resolve the same approval twice", async () => {
  const { createRemote } = await import("../src/lib/remote");
  const other = createRemote("qa-second-controller");
  other.useRemote.setState({ approved: true });
  const { id } = await request("new_session", { agentId: "codex" });
  patchSession(id, (session) => ({
    ...session,
    status: "approval",
    messages: [
      {
        id: "approval-message",
        role: "assistant",
        blocks: [],
        time: 1,
        status: "approval",
        runId: "run",
        approval: { id: "approval-instance", question: false, title: "确认检查", input: {} },
      },
    ],
  }));
  let finish!: () => void;
  const approve = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  useHub.setState({ approve });
  const args = {
    sessionId: id,
    messageId: "approval-message",
    approvalId: "approval-instance",
    allow: true,
  };
  const first = request("respond_approval", args);
  await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
  await expect(
    other.dispatchRemote({ type: "request", method: "respond_approval", args }),
  ).rejects.toThrow("正在处理");
  finish();
  await first;
  patchSession(id, (session) => ({
    ...session,
    messages: session.messages.map((message) => ({
      ...message,
      status: "completed",
      approval: undefined,
    })),
  }));
  await expect(request("respond_approval", args)).rejects.toThrow("已过期");
  expect(approve).toHaveBeenCalledTimes(1);
});

test.each(["approval", "window", "screen"])(
  "a %s pairing sends neither cards nor workspace history",
  async (scope) => {
    const { id } = await request("new_session", { agentId: "codex" });
    const read = vi.fn(() => "approval" as const);
    patchSession(id, (session) => ({
      ...session,
      messages: [
        {
          id: "pending",
          role: "assistant",
          blocks: [],
          time: 1,
          runId: "run",
          get status() {
            return read();
          },
          approval: {
            id: "approval-check",
            question: false,
            title: "确认",
            input: { command: "pnpm check" },
          },
        },
      ],
    }));
    const approve = vi.fn(async () => {});
    useHub.setState({ approve });
    useRemote.setState({
      config: { ...useRemote.getState().config!, scope: scope as "screen" | "approval" },
    });
    useRemoteAccess.setState({ access: null });
    const snapshot = await request("snapshot");
    expect(snapshot).toMatchObject({
      agents: [],
      workspaces: [],
      sessions: [],
      capabilities:
        scope === "screen"
          ? ["approval_only_v1", "remote_screen_v1", "remote_screen_positioned_scroll"]
          : ["approval_only_v1"],
    });
    expect(read).not.toHaveBeenCalled();
    for (const method of [
      "get_message",
      "native_run",
      "view_session",
      "pairing_invitation_create",
      "remote_window_open",
      "respond_approval",
      "share_history",
      "share_create_part",
    ])
      await expect(
        request(method, {
          sessionId: id,
          messageId: "pending",
          approvalId: "approval-check",
          allow: true,
        }),
      ).rejects.toThrow("当前无法使用 Lumo 远程连接");
    expect(approve).not.toHaveBeenCalled();
  },
);

test("explicit combined permission keeps Lumo operations and advertises desktop control", async () => {
  useRemote.setState({
    config: { ...useRemote.getState().config!, scope: "collaboration_screen" },
  });
  const { id } = await request("new_session", { agentId: "codex" });
  const snapshot = await request("snapshot");
  expect(snapshot.sessions.some((session: { id: string }) => session.id === id)).toBe(true);
  expect(snapshot.capabilities).toEqual(
    expect.arrayContaining(["device_tasks", "remote_screen_v1", "remote_screen_positioned_scroll"]),
  );
  expect(snapshot.capabilities).not.toContain("approval_only_v1");
});

test("full transcript paging rejects mixed revisions when the source text changes", async () => {
  const { id } = await request("new_session", { agentId: "codex" });
  const text = "source output\n".repeat(4000);
  patchSession(id, (session) => ({
    ...session,
    messages: [
      {
        id: "long",
        role: "assistant",
        blocks: [{ id: "block", type: "text", text }],
        time: 1,
        status: "completed",
      },
    ],
  }));
  const first = await request("get_message", {
    sessionId: id,
    messageId: "long",
    blockId: "block",
    offset: 0,
  });
  expect(first.nextOffset).toBe(32000);
  patchSession(id, (session) => ({
    ...session,
    messages: session.messages.map((message) => ({
      ...message,
      blocks: [{ ...message.blocks[0], text: "changed\n" + text }],
    })),
  }));
  await expect(
    request("get_message", {
      sessionId: id,
      messageId: "long",
      blockId: "block",
      offset: first.nextOffset,
      revision: first.revision,
    }),
  ).rejects.toThrow("已变化");
});

test("readonly environment describes the source project directory, executor, run and permissions", async () => {
  useHub.setState({
    workspaces: [{ id: "source-project", name: "源项目", path: "/source-B/full/project" }],
  });
  mock.call.mockImplementation(async (command) =>
    command === "desktop_device_info" ? { id: "source-B", name: "源电脑 B" } : null,
  );
  const { id } = await request("new_session", {
    agentId: "codex",
    workspaceId: "source-project",
    permissionMode: "ask",
  });
  const environment = await request("session_environment", { sessionId: id });
  expect(environment).toMatchObject({
    computer: { id: "source-B", name: "源电脑 B" },
    sessionId: id,
    project: { id: "source-project", name: "源项目", directory: "/source-B/full/project" },
    executor: { id: "codex" },
    run: { busy: false, token: "" },
    permissionMode: "ask",
    authorized: true,
    checkedAt: expect.any(Number),
  });
  expect(environment.executor).not.toHaveProperty("command");
  expect(environment.executor).not.toHaveProperty("env");
});
