import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Cold Markdown, very tall rows and real history windowing. The worker gate
 * makes geometry change after scroll intent, without depending on network speed. */
export async function verifyHistoryViewport(page, output) {
  const checks = [];
  await page.addInitScript(() => {
    window.__viewportErrors = [];
    addEventListener("error", (event) => window.__viewportErrors.push(event.message));
    addEventListener("unhandledrejection", (event) =>
      window.__viewportErrors.push(String(event.reason)),
    );
    const OriginalWorker = window.Worker;
    window.__holdMarkdown = true;
    window.__pendingMarkdown = [];
    window.__releaseMarkdown = () => {
      window.__holdMarkdown = false;
      for (const deliver of window.__pendingMarkdown.splice(0)) deliver();
    };
    window.Worker = class extends OriginalWorker {
      constructor(url, options) {
        super(url, options);
        if (!String(url).includes("markdown.worker")) return;
        let listener;
        Object.defineProperty(this, "onmessage", {
          configurable: true,
          get: () => listener,
          set: (next) => {
            listener = next;
          },
        });
        this.addEventListener("message", (event) => {
          const deliver = () => listener?.call(this, event);
          if (window.__holdMarkdown) window.__pendingMarkdown.push(deliver);
          else deliver();
        });
      }
    };
    window.__viewportSnapshot = () => {
      const viewport = document.querySelector(".conversation-scroll");
      const box = viewport.getBoundingClientRect();
      const rows = [...viewport.querySelectorAll(".messages > article.message")];
      return {
        time: performance.now(),
        y: viewport.scrollTop,
        height: viewport.scrollHeight,
        mounted: rows.length,
        visible: rows
          .filter((row) => {
            const rect = row.getBoundingClientRect();
            return rect.bottom > box.top && rect.top < box.bottom;
          })
          .map((row) => row.id),
      };
    };
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__qa?.hub.getState().ready);
  for (const immediate of [false, true]) {
    await page.evaluate((immediate) => {
      const hub = window.__qa.hub;
      const base = hub.getState().sessions[0];
      window.__holdMarkdown = true;
      const seed = immediate ? "race" : "settled";
      const messages = Array.from({ length: 24 }, (_, index) => ({
        id: seed + "-" + index,
        role: index === 0 || index % 2 ? "assistant" : "user",
        name: index === 0 || index % 2 ? "Codex" : "你",
        time: 1,
        status: index === 0 ? "thinking" : "completed",
        blocks:
          index % 2
            ? Array.from({ length: 203 }, (_, block) => ({
                id: seed + "-" + index + "-" + block,
                type: block % 4 ? "tool" : "text",
                text:
                  block % 4
                    ? JSON.stringify({
                        tool: "exec_command",
                        status: "completed",
                        output: "执行记录".repeat(500),
                      })
                    : `${seed} 步骤 ${block}\n\n` + "当前正在验证历史内容的持续展示。".repeat(20),
              }))
            : [
                {
                  id: seed + "-" + index + "-text",
                  type: "text",
                  text:
                    `${seed} 历史记录 ${index}\n\n` +
                    Array.from(
                      { length: 500 },
                      (_, line) =>
                        `[参考 ${index}-${line}](https://example.com/${"long-source-directory/".repeat(24)}${line})`,
                    ).join("\n\n"),
                },
              ],
      }));
      hub.setState({
        activeSession: seed,
        page: "workbench",
        sessions: [{ ...base, id: seed, status: "completed", messages }],
      });
    }, immediate);
    await page.waitForFunction(
      () =>
        !!document.getElementById("message-" + window.__qa.hub.getState().activeSession + "-23"),
    );
    await page.evaluate(() => {
      document.querySelector(".conversation-scroll").scrollTop = 0;
    });
    await page.waitForFunction(() => !!document.querySelector(".messages > .message[id$='-0']"));
    await page.waitForFunction(() => window.__pendingMarkdown.length > 0);
    const before = await page.evaluate(async (immediate) => {
      const viewport = document.querySelector(".conversation-scroll");
      const row = viewport.querySelector(".message[id$='-0']");
      const oldHeight = row.getBoundingClientRect().height;
      window.__viewportFrames = [];
      window.__viewportRecording = true;
      const sample = () => {
        if (!window.__viewportRecording) return;
        window.__viewportFrames.push(window.__viewportSnapshot());
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
      viewport.scrollTop = oldHeight * 0.65;
      if (!immediate) await new Promise(requestAnimationFrame);
      window.__releaseMarkdown();
      return { oldHeight, y: viewport.scrollTop };
    }, immediate);
    await page.waitForFunction(() => {
      const row = document.querySelector(".messages > .message[id$='-0']");
      return row && row.querySelectorAll(".markdown a").length === 500;
    });
    await page.evaluate(
      () =>
        new Promise((done) => {
          let frames = 0;
          const next = () => (++frames >= 24 ? done() : requestAnimationFrame(next));
          requestAnimationFrame(next);
        }),
    );
    const after = await page.evaluate(() => {
      window.__viewportRecording = false;
      const row = document.querySelector(".messages > .message[id$='-0']");
      return {
        ...window.__viewportSnapshot(),
        rowHeight: row?.getBoundingClientRect().height,
        frames: window.__viewportFrames,
      };
    });
    const blank = after.frames.filter((frame) => frame.mounted && !frame.visible.length);
    assert(before.oldHeight > after.rowHeight * 2, "the test must shrink a genuinely tall message");
    assert.equal(
      blank.length,
      0,
      "message parsing exposed a virtual spacer " + JSON.stringify(blank[0]),
    );
    assert(after.visible.length, "the final viewport is empty");
    assert(Math.max(...after.frames.map((frame) => frame.mounted)) < 100);
    checks.push({
      name: immediate ? "scroll and parse completion in the same task" : "cold parse after scroll",
      passed: true,
      before,
      ...after,
      blankFrames: blank.length,
    });
    await page.screenshot({
      path: join(output, immediate ? "history-immediate.png" : "history-cold-parse.png"),
    });
  }
  await page.evaluate(() => {
    document.querySelector(".conversation-scroll").scrollTop = 0;
  });
  await page.waitForFunction(() => !!document.querySelector(".message[id$='-0']"));
  const reading = await page.evaluate(() => window.__viewportSnapshot());
  await page.evaluate(() => {
    const hub = window.__qa.hub;
    let updates = 0;
    return new Promise((done) => {
      const timer = setInterval(() => {
        const session = hub.getState().sessions[0];
        const last = session.messages.at(-1);
        hub.setState({
          sessions: [
            {
              ...session,
              messages: [
                ...session.messages.slice(0, -1),
                {
                  ...last,
                  status: "thinking",
                  blocks: [
                    ...last.blocks,
                    { id: "live-" + updates, type: "text", text: "后台继续输出。".repeat(30) },
                  ],
                },
              ],
            },
          ],
        });
        if (++updates === 30) {
          clearInterval(timer);
          done();
        }
      }, 30);
    });
  });
  const streamed = await page.evaluate(() => window.__viewportSnapshot());
  assert.equal(streamed.y, reading.y, "background output moved history reading");
  assert.deepEqual(streamed.visible, reading.visible);
  checks.push({
    name: "30 background updates preserve historical reading",
    passed: true,
    reading,
    streamed,
  });
  for (const fraction of [0.1, 0.9, 0.3, 0, 0.7, 0.2, 1, 0]) {
    await page.evaluate((fraction) => {
      const viewport = document.querySelector(".conversation-scroll");
      viewport.scrollTop = (viewport.scrollHeight - viewport.clientHeight) * fraction;
    }, fraction);
    await page.waitForFunction(() => window.__viewportSnapshot().visible.length > 0);
    const snapshot = await page.evaluate(() => window.__viewportSnapshot());
    assert(snapshot.mounted < 100);
    checks.push({ name: "history jump " + fraction, passed: true, ...snapshot });
  }

  await page.evaluate(() => {
    const hub = window.__qa.hub;
    const session = hub.getState().sessions[0];
    window.__holdMarkdown = true;
    const message = {
      id: "reading-anchor",
      role: "assistant",
      name: "Codex",
      status: "thinking",
      time: 1,
      blocks: [
        {
          id: "format-above",
          type: "text",
          text: Array.from(
            { length: 60 },
            (_, i) =>
              `[Delayed reference ${i}](https://example.com/${"long-path/".repeat(75)}${i})`,
          ).join("\n\n"),
        },
        {
          id: "reading-target",
          type: "text",
          text: "Keep this section at the same place in the viewport. ".repeat(50),
        },
      ],
    };
    hub.setState({
      activeSession: "reading",
      sessions: [
        {
          ...session,
          id: "reading",
          messages: [
            message,
            ...Array.from({ length: 12 }, (_, i) => ({
              id: "reading-next-" + i,
              role: "user",
              name: "你",
              time: i + 2,
              blocks: [{ id: "next-text-" + i, type: "text", text: "Later message " + i }],
            })),
          ],
        },
      ],
    });
  });
  const block = page.locator("#message-reading-anchor [data-message-body]").last();
  await block.waitFor();
  const readSection = (el) => {
    const viewport = el.closest(".conversation-scroll");
    const previous = el.parentElement.querySelector("[data-message-body]");
    return {
      offset: el.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
      previousHeight: previous.getBoundingClientRect().height,
    };
  };
  await block.evaluate(async (el) => {
    const viewport = el.closest(".conversation-scroll");
    viewport.scrollTop +=
      el.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 40;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
  await page.waitForFunction(() => window.__pendingMarkdown.length > 0);
  const beforeSection = await block.evaluate(readSection);
  assert(Math.abs(beforeSection.offset + 40) <= 1);
  await block.evaluate((el) => {
    const viewport = el.closest(".conversation-scroll");
    window.__readingOffsets = [];
    const record = () => {
      if (!window.__readingOffsets) return;
      window.__readingOffsets.push(
        el.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
      );
      requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
    window.__releaseMarkdown();
  });
  await page.waitForFunction(
    () =>
      document.querySelector("#message-reading-anchor [data-message-body]")?.querySelectorAll("a")
        .length === 60,
  );
  const afterSection = await block.evaluate(readSection);
  assert(beforeSection.previousHeight - afterSection.previousHeight > 500);
  await page.evaluate(() => {
    const hub = window.__qa.hub;
    const session = hub.getState().sessions[0];
    const older = Array.from({ length: 25 }, (_, i) => ({
      id: "prepended-" + i,
      role: "user",
      name: "你",
      time: 0,
      blocks: [{ id: "older-text-" + i, type: "text", text: "Earlier message " + i }],
    }));
    hub.setState({ sessions: [{ ...session, messages: [...older, ...session.messages] }] });
  });
  await page.waitForFunction(() => document.getElementById("message-prepended-24"));
  const offsets = await page.evaluate(async () => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const offsets = window.__readingOffsets;
    window.__readingOffsets = undefined;
    return offsets;
  });
  const maxDrift = Math.max(
    ...[...offsets, afterSection.offset].map((offset) => Math.abs(offset - beforeSection.offset)),
  );
  assert(
    maxDrift <= 1,
    `updating history above the reading section moved it: ${JSON.stringify({ beforeSection, afterSection, maxDrift })}`,
  );
  checks.push({
    name: "formatting and prepending history above the reading section",
    beforeSection,
    afterSection,
    maxDrift,
  });

  await page.evaluate(() => {
    const hub = window.__qa.hub;
    const session = hub.getState().sessions[0];
    hub.setState({
      activeSession: "concierge-reading",
      sessions: [
        {
          ...session,
          id: "concierge-reading",
          kind: "lumo",
          status: "idle",
          messages: Array.from({ length: 13 }, (_, i) => ({
            id: `concierge-turn-${i}`,
            role: "user",
            name: "QA",
            time: i + 1,
            blocks: [
              {
                id: `concierge-text-${i}`,
                type: "text",
                text: `Earlier request ${i}\n\n`.repeat(12),
              },
            ],
          })),
        },
      ],
    });
  });
  const concierge = page.locator(".lumo-conversation .conversation-scroll");
  await concierge.waitFor();
  await page.waitForFunction(() => {
    const viewport = document.querySelector(".lumo-conversation .conversation-scroll");
    return (
      viewport.scrollHeight - viewport.clientHeight > 1000 &&
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2
    );
  });
  await concierge.evaluate(async (viewport) => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -800, bubbles: true }));
    viewport.scrollTop = 440;
  });
  await page.waitForFunction(() => {
    const viewport = document.querySelector(".lumo-conversation .conversation-scroll");
    return (
      viewport.scrollTop > 10 &&
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 500
    );
  });
  await page.locator(".lumo-conversation .conversation-bottom").waitFor();
  const beforeSettings = await concierge.evaluate((viewport) => viewport.scrollTop);
  await page.evaluate(() => window.__qa.hub.setState({ page: "settings" }));
  await concierge.waitFor({ state: "hidden" });
  await page.evaluate(() => window.__qa.hub.setState({ page: "workbench" }));
  await concierge.waitFor();
  const afterSettings = await concierge.evaluate(async (viewport) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return viewport.scrollTop;
  });
  assert(
    Math.abs(afterSettings - beforeSettings) < 3,
    `returning from Settings moved the concierge reader from ${beforeSettings} to ${afterSettings}`,
  );
  checks.push({
    name: "concierge reading position survives Settings",
    beforeSettings,
    afterSettings,
  });
  const errors = await page.evaluate(() => window.__viewportErrors);
  assert.deepEqual(errors, []);
  const result = { passed: true, checks, errors };
  await writeFile(join(output, "history-viewport.json"), JSON.stringify(result, null, 2));
  console.log("PASS long message history: " + checks.length + " checks, zero blank frames");
  return result;
}
