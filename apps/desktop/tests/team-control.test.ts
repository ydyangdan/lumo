import { describe, it, expect, vi } from "vitest";
import { visibleTeamText, visibleTeamBlocks } from "../src/lib/team-control";
import { requestsTeam } from "../src/lib/team-mention";
import { createSaveCoordinator, createScheduledSave } from "../src/lib/save-coordinator";

describe("team output and invocation", () => {
  it("keeps user-facing results while hiding each observed planning representation", () => {
    for (const plan of [
      '<lumo-team>{"state":"continue","tasks":[]}</lumo-team>',
      '<lumo-plan>{"workflow":{},"tasks":[]}</lumo-plan>',
      '<workflow>{"kind":"general"}</workflow><requirements>[]</requirements><tasks>[]</tasks>',
      '```json\n{"workflow":{},"requirements":[],"tasks":[]}\n```',
    ])
      expect(visibleTeamText("已分配工作。\n" + plan + "\n将自动执行。")).toBe(
        "已分配工作。\n\n将自动执行。",
      );
  });
  it("hides split and unfinished controls without losing later replies or process blocks", () => {
    const blocks = visibleTeamBlocks([
      { id: "a", type: "text", text: "准备派工。<lumo-" },
      { id: "tool", type: "tool", text: '{"status":"completed"}' },
      {
        id: "b",
        type: "text",
        text: 'team>{"tasks":[]}\n</lumo-team>已安排。',
      },
    ]);
    // Providers normally keep a tag in one item; partial fragments across items
    // cannot expose the scheduling body either.
    expect(blocks.map((b) => b.text).join("")).not.toContain('"tasks"');
    expect(blocks.find((b) => b.id === "tool")?.text).toContain("completed");
    expect(visibleTeamText("正在准备<lumo-te")).toBe("正在准备");
  });
  it("preserves ordinary code fences with long indentation while hiding workflow JSON", () => {
    const indentation = " ".repeat(10_000);
    const ordinary = "结果\n```\n" + indentation + "example\n```";
    const workflow = "结果\n```json\n" + indentation + '{"tasks":[]}\n```';
    expect(visibleTeamText(ordinary)).toBe(ordinary);
    expect(visibleTeamText(workflow)).toBe("结果");
  });
  it("only treats an explicit team mention as a command", () => {
    expect(requestsTeam("@team 请完成开发")).toBe(true);
    expect(requestsTeam("请 @team 完成开发")).toBe(true);
    expect(requestsTeam("引用", ["team:auto"])).toBe(true);
    for (const text of ["mail@team.org", "@teammate", "`@team` 示例", "```text\n@team\n```"])
      expect(requestsTeam(text)).toBe(false);
  });
});
it("releases earlier save callers while newer streaming snapshots continue saving", async () => {
  const writes: (() => void)[] = [];
  const flush = createSaveCoordinator(() => new Promise<void>((resolve) => writes.push(resolve)));
  let firstDone = false,
    secondDone = false;
  const first = flush().then(() => {
    firstDone = true;
  });
  await Promise.resolve();
  const second = flush().then(() => {
    secondDone = true;
  });
  writes.shift()!();
  await first;
  expect(firstDone).toBe(true);
  expect(secondDone).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const third = flush();
  writes.shift()!();
  await second;
  await new Promise((resolve) => setTimeout(resolve, 5));
  writes.shift()!();
  await third;
});
it("shares one snapshot write between explicit saves requested in the same event turn", async () => {
  const write = vi.fn(async () => {});
  const flush = createSaveCoordinator(write);
  await Promise.all([flush(), flush(), flush()]);
  expect(write).toHaveBeenCalledTimes(1);
});

it("only joins an in-flight save of the same state, never a completed or superseded save", async () => {
  const original = { cursor: 1 };
  let state = original;
  const writes: (() => void)[] = [];
  const flush = createSaveCoordinator(
    () => new Promise<void>((resolve) => writes.push(resolve)),
    () => state,
  );
  const first = flush();
  await Promise.resolve();
  const duplicate = flush();
  state = { cursor: 2 };
  const changed = flush();
  state = original;
  let revertedSaved = false;
  const reverted = flush().then(() => {
    revertedSaved = true;
  });
  writes.shift()!();
  await Promise.all([first, duplicate]);
  expect(revertedSaved).toBe(false);
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  writes.shift()!();
  await Promise.all([changed, reverted]);
  const later = flush();
  await Promise.resolve();
  expect(writes).toHaveLength(1);
  writes.shift()!();
  await later;
});

it("propagates a shared failure and lets the same snapshot be retried", async () => {
  const state = {};
  const write = vi.fn(async () => {}).mockRejectedValueOnce(Error("write failed"));
  const flush = createSaveCoordinator(write, () => state);
  const first = flush();
  await Promise.resolve();
  const retry = flush();
  await Promise.all([first, retry].map((result) => expect(result).rejects.toThrow("write failed")));
  expect(write).toHaveBeenCalledTimes(1);
  await flush();
  expect(write).toHaveBeenCalledTimes(2);
});

it("batches replayable output without postponing edits or explicit saves", async () => {
  vi.useFakeTimers();
  try {
    let cursor = 0;
    const snapshots: number[] = [];
    const onError = vi.fn();
    const save = createScheduledSave(async () => {
      snapshots.push(cursor);
    }, onError);
    for (let event = 1; event <= 10; event++) {
      cursor = event;
      save.schedule(true);
      await vi.advanceTimersByTimeAsync(1900);
    }
    expect(snapshots).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(snapshots).toEqual([10]);

    save.schedule(true);
    save.schedule(false);
    await vi.advanceTimersByTimeAsync(350);
    cursor = 11;
    save.schedule(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(snapshots).toEqual([10, 11]);

    cursor = 12;
    save.schedule(true);
    await save.flush();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(snapshots).toEqual([10, 11, 12]);
    expect(onError).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
