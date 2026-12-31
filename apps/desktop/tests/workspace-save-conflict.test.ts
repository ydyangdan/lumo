import { expect, it } from "vitest";
import { initial } from "../src/lib/hub-defaults";
import { mergeWorkspaceSave } from "../src/lib/workspace-save-conflict";
import type { ScheduledTask, Session, Snapshot } from "../src/lib/types";

const plan: ScheduledTask = {
  id: "plan",
  name: "Plan",
  prompt: "Fixture",
  agentId: "codex",
  profileId: "",
  workspaceId: "",
  permissionMode: "ask",
  frequency: "once",
  time: "2020-01-01T00:00",
  intervalMinutes: 5,
  nextRun: 0,
  enabled: false,
  runs: [
    {
      id: "first",
      sessionId: "s",
      started: 1,
      status: "completed",
      notification: { state: "sending", channelIds: ["webhook"] },
      result: { text: "result", files: [] },
    },
  ],
};
const delivered = {
  ...plan.runs[0],
  notification: {
    state: "sent" as const,
    channelIds: ["webhook"],
    receipts: [{ channelId: "webhook", name: "Webhook", status: "sent" as const, at: 2 }],
  },
};

it("merges different runs and preserves new plan settings and the existing receipt", () => {
  const base: Snapshot = { ...initial, schedules: [plan] };
  const current = { ...base, schedules: [{ ...plan, runs: [delivered] }] };
  const disk = {
    ...base,
    schedules: [
      {
        ...plan,
        name: "Renamed",
        runs: [
          ...plan.runs,
          { id: "next", sessionId: "next", started: 3, status: "thinking" as const },
        ],
      },
    ],
  };
  expect(mergeWorkspaceSave(base, current, disk)?.schedules).toEqual([
    { ...disk.schedules[0], runs: [delivered, disk.schedules[0].runs[1]] },
  ]);
});

it("protects conflicting receipts and rejects a changed delivery binding", () => {
  const base: Snapshot = { ...initial, schedules: [plan] };
  const current = { ...base, schedules: [{ ...plan, runs: [delivered] }] };
  for (const notification of [
    { state: "error" as const, channelIds: ["webhook"] },
    { state: "sending" as const, channelIds: ["other"] },
  ]) {
    const disk = { ...base, schedules: [{ ...plan, runs: [{ ...plan.runs[0], notification }] }] };
    expect(mergeWorkspaceSave(base, current, disk)).toBeUndefined();
  }
});

const chat = (id: string): Session => ({
  id,
  name: id,
  agentId: "codex",
  profileId: "",
  workspaceId: "",
  mode: "single",
  roleIds: [],
  nativeIds: {},
  status: "completed",
  created: 1,
  messages: [
    {
      id: `${id}-reply`,
      role: "assistant",
      name: "Agent",
      status: "completed",
      time: 1,
      finishedAt: 2,
      blocks: [{ id: "text", type: "text", text: "Initial answer" }],
    },
  ],
});

it("requires the exact observed Host creation before accepting a concurrent insert", () => {
  const created = { ...chat("cli"), messages: [] };
  const edited = chat("cli");
  const base: Snapshot = { ...initial, sessions: [], hostSessionRevision: 3 };
  const disk = { ...base, sessions: [created], hostSessionRevision: 4 };
  const local = { ...disk, sessions: [edited] };
  const seen = (revision: number) => new Map([[created.id, { session: created, revision }]]);
  expect(mergeWorkspaceSave(base, local, disk, false, seen(4))?.sessions).toEqual([edited]);
  expect(mergeWorkspaceSave(base, local, disk)).toBeUndefined();
  for (const revision of [3, 5])
    expect(mergeWorkspaceSave(base, local, disk, false, seen(revision))).toBeUndefined();
  for (const changed of [{ name: "other" }, { messages: [{ ...edited.messages[0], id: "other" }] }])
    expect(
      mergeWorkspaceSave(
        base,
        local,
        { ...disk, sessions: [{ ...created, ...changed }] },
        false,
        seen(4),
      ),
    ).toBeUndefined();
  expect(
    mergeWorkspaceSave(
      base,
      { ...local, sessions: [{ ...edited, created: 10 }] },
      disk,
      false,
      seen(4),
    ),
  ).toBeUndefined();
  expect(mergeWorkspaceSave(base, local, disk, true, seen(4))).toBeUndefined();
});

it("preserves independent session reordering and never acknowledges a newer result by mistake", () => {
  const first = chat("first"),
    other = chat("other");
  const base: Snapshot = { ...initial, sessions: [first, other] };
  const current = {
    ...base,
    sessions: [
      { ...first, viewedResultId: JSON.stringify(["completed", "first-reply", 2]) },
      other,
    ],
  };
  const revised = {
    ...first,
    messages: [...first.messages, { ...first.messages[0], id: "new-result", finishedAt: 4 }],
  };
  const disk = { ...base, sessions: [other, revised] };
  expect(mergeWorkspaceSave(base, current, disk)?.sessions).toEqual([
    other,
    { ...revised, viewedResultId: undefined },
  ]);
});
