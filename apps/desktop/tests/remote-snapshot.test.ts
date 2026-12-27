import { expect, test } from "vitest";
import { limitSnapshot, SNAPSHOT_BYTES } from "../src/lib/remoteSnapshot";

test("large Chinese histories fit an encrypted relay frame and keep the selected latest message", () => {
  const sessions = Array.from({ length: 30 }, (_, i) => ({
    id: String(i),
    messages: Array.from({ length: i === 4 ? 35 : 3 }, (_, j) => ({
      text: "任务进展".repeat(1000) + j,
    })),
  }));
  const latest = sessions[4].messages.at(-1)!.text;
  const result = limitSnapshot({ sessions }, "4");
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES + 30,
  );
  expect(result.sessions.find((s) => s.id === "4")!.messages.at(-1)!.text).toBe(latest);
  expect(result.truncated).toBe(true);
});

test("small snapshots retain history and approval payloads", () => {
  const value = {
    sessions: [
      {
        id: "current",
        messages: [
          {
            text: "请确认",
            approval: {
              question: true,
              input: {
                questions: [{ id: "choice", options: ["继续", "暂停"] }],
              },
            },
          },
        ],
      },
    ],
  };
  const result = limitSnapshot(structuredClone(value), "current");
  expect(result).toEqual(value);
});

test("execution details stay within encrypted frame budget without losing block identities", () => {
  const value = {
    sessions: [
      {
        id: "current",
        messages: [
          {
            text: "working",
            blocks: Array.from({ length: 120 }, (_, i) => ({
              id: `call-${i}`,
              text: "工具输出".repeat(8000),
              truncated: false,
            })),
          },
        ],
      },
    ],
  };
  const result = limitSnapshot(value, "current");
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES + 30,
  );
  expect(result.sessions[0].messages[0].blocks.map((b) => b.id)).toEqual(
    Array.from({ length: 120 }, (_, i) => `call-${i}`),
  );
  expect(result.sessions[0].messages[0].blocks.some((b) => b.text.endsWith("…[内容已截取]"))).toBe(
    true,
  );
  expect(
    result.sessions[0].messages[0].blocks
      .filter((b) => b.text.endsWith("…[内容已截取]"))
      .every((b) => b.truncated),
  ).toBe(true);
});

test("queued task previews fit the encrypted snapshot without dropping identity or revision", () => {
  const value = {
    sessions: [
      {
        id: "current",
        messages: [{ text: "working" }],
        queuedMessages: Array.from({ length: 50 }, (_, i) => ({
          id: `queued-${i}`,
          revision: i,
          text: "队列任务".repeat(2000),
        })),
      },
    ],
  };
  const result = limitSnapshot(value, "current");
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES + 30,
  );
  expect(result.sessions[0].queuedMessages.map((m) => [m.id, m.revision])).toEqual(
    Array.from({ length: 50 }, (_, i) => [`queued-${i}`, i]),
  );
});

test("byte accounting handles JSON escapes, surrogate boundaries and oversized catalog strings", () => {
  const text = '😀"\\\n\u0000'.repeat(18000);
  const approval = {
    question: true,
    input: { questions: [{ id: "approval", options: ["继续", "暂停"] }] },
  };
  const value = {
    sessions: [
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `other-${i}`,
        metadata: "x".repeat(10000),
        messages: [{ text: "history" }, { text, blocks: [{ id: `block-${i}`, text }] }],
      })),
      {
        id: "current",
        messages: [{ text: "older" }, { text, approval, blocks: [{ id: "selected", text }] }],
      },
    ],
  };
  const result = limitSnapshot(value, "current");
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES + 30,
  );
  const selected = result.sessions.find((s) => s.id === "current")!;
  expect(result.sessions.length).toBe(41);
  expect(selected.messages).toHaveLength(1);
  expect(selected.messages[0].approval).toEqual(approval);
  expect(selected.messages[0].blocks![0].id).toBe("selected");
  expect(result.truncated).toBe(true);
});

test("verbose tool output does not collapse the selected conversation to a single message", () => {
  const messages = Array.from({ length: 25 }, (_, i) => ({
    text: "Turn " + i,
    blocks: [{ id: "tool-" + i, text: "大段工具结果".repeat(5000) }],
  }));
  const result = limitSnapshot({ sessions: [{ id: "selected", messages }] }, "selected");
  expect(result.sessions[0].messages).toHaveLength(25);
  expect(result.sessions[0].messages.map((m) => m.text)).toEqual(
    Array.from({ length: 25 }, (_, i) => "Turn " + i),
  );
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES + 30,
  );
});

test("trimming reaches previews before the selected conversation and stops when the packet fits", () => {
  const selectedText = "s".repeat(1600);
  const result = limitSnapshot(
    {
      metadata: "m".repeat(SNAPSHOT_BYTES - 2850),
      sessions: [
        {
          id: "selected",
          messages: [{ text: "selected", blocks: [{ id: "selected-block", text: selectedText }] }],
        },
        {
          id: "preview",
          messages: [
            { text: "preview", blocks: [{ id: "preview-block", text: "p".repeat(1600) }] },
          ],
        },
      ],
    },
    "selected",
  );
  expect(result.sessions.map((session) => session.id)).toEqual(["selected", "preview"]);
  expect(result.sessions[0].messages[0].blocks[0].text).toBe(selectedText);
  expect(result.sessions[1].messages[0].blocks[0]).toEqual({
    id: "preview-block",
    text: "p".repeat(800) + "…[内容已截取]",
    truncated: true,
  });
  expect(result.truncated).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES,
  );
});

test("a single reply with many short tool summaries fits without losing tool identities", () => {
  const messages = [
    {
      text: "working",
      blocks: Array.from({ length: 900 }, (_, i) => ({
        id: "b-" + i,
        text: "输出".repeat(260),
        summary: { label: "运行工具", detail: "冗长命令参数".repeat(100) },
      })),
    },
  ];
  const result = limitSnapshot({ sessions: [{ id: "current", messages }] }, "current");
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES + 30,
  );
  expect(result.sessions[0].messages[0].blocks).toHaveLength(900);
  expect(result.sessions[0].messages[0].blocks.at(-1)?.id).toBe("b-899");
});

test("tool-heavy replies keep the current user turn and its attachment in the selected snapshot", () => {
  const user = {
    id: "queued-user",
    role: "user",
    text: "继续检查启动问题",
    attachments: [{ id: "image", name: "截图.png" }],
  };
  const reply = (id: string) => ({
    id,
    role: "assistant",
    text: "收到",
    blocks: Array.from({ length: 130 }, (_, index) => ({
      id: `${id}-${index}`,
      text: "排查记录".repeat(131),
    })),
  });
  const first = reply("first-reply");
  const second = reply("second-reply");
  const result = limitSnapshot(
    {
      sessions: [
        {
          id: "selected",
          messages: [{ id: "earlier", role: "user", text: "旧消息" }, user, first, second],
        },
      ],
    },
    "selected",
  );
  const messages = result.sessions[0].messages;
  expect(messages.map((message) => message.id)).toEqual([user.id, first.id, second.id]);
  expect(messages[0]).toEqual(user);
  expect(
    messages.slice(1).flatMap((message) => ("blocks" in message ? message.blocks : [])),
  ).toHaveLength(260);
  expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(
    SNAPSHOT_BYTES + 30,
  );
});
