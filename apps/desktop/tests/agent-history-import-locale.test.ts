// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { AgentHistoryImport } from "../src/components/AgentHistoryImport";
import { setLanguagePreference } from "../src/lib/i18n";

const call = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/bridge", () => ({
  desktop: true,
  call,
  errorText: String,
  chooseDirectory: vi.fn(),
}));
vi.mock("../src/lib/store", () => {
  const hub = {
    agents: [{ id: "qwen", name: "Qwen Code" }],
    detections: [{ id: "qwen", installed: true }],
    workspaces: [],
  };
  return { useHub: () => hub, syncHostProjection: vi.fn() };
});

afterEach(async () => {
  vi.unstubAllGlobals();
  call.mockReset();
  await setLanguagePreference("system");
});

test.each([
  ["en", 0, 0, 0, "0 sessions · 0 selected", "Import session history", ""],
  ["en", 1, 1, 0, "1 session · 1 selected", "Import 1 session", "Sessions imported: 1"],
  ["en", 2, 1, 0, "2 sessions · 1 selected", "Import 1 session", "Sessions imported: 1"],
  ["en", 2, 2, 0, "2 sessions · 2 selected", "Import 2 sessions", "Sessions imported: 2"],
  [
    "en",
    2,
    2,
    1,
    "2 sessions · 2 selected",
    "Import 2 sessions",
    "Sessions imported: 1 · Existing sessions skipped: 1",
  ],
  [
    "en",
    2,
    2,
    2,
    "2 sessions · 2 selected",
    "Import 2 sessions",
    "Sessions imported: 0 · Existing sessions skipped: 2",
  ],
  ["zh-CN", 0, 0, 0, "共 0 个会话 · 已选 0 个", "导入历史会话", ""],
  ["zh-CN", 1, 1, 0, "共 1 个会话 · 已选 1 个", "导入 1 个会话", "已导入 1 个会话"],
  ["zh-CN", 2, 1, 0, "共 2 个会话 · 已选 1 个", "导入 1 个会话", "已导入 1 个会话"],
  ["zh-CN", 2, 2, 0, "共 2 个会话 · 已选 2 个", "导入 2 个会话", "已导入 2 个会话"],
  [
    "zh-CN",
    2,
    2,
    1,
    "共 2 个会话 · 已选 2 个",
    "导入 2 个会话",
    "已导入 1 个会话，略过 1 个已有会话",
  ],
  [
    "zh-CN",
    2,
    2,
    2,
    "共 2 个会话 · 已选 2 个",
    "导入 2 个会话",
    "已导入 0 个会话，略过 2 个已有会话",
  ],
] as const)(
  "history import in %s with %i available, %i selected and %i skipped",
  async (locale, total, selected, skipped, summary, label, result) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await setLanguagePreference(locale);
    const items = Array.from({ length: total }, (_, i) => ({ id: String(i), title: String(i) }));
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    call.mockImplementation((command: string) =>
      command === "import_agent_history" ? pending : Promise.resolve({ items, warnings: [] }),
    );
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(AgentHistoryImport)));
      const button = container.querySelector<HTMLButtonElement>(".import-footer button")!;
      expect(button.disabled).toBe(true);
      const inputs = container.querySelectorAll<HTMLInputElement>(".import-item input");
      for (const input of Array.from(inputs).slice(0, selected)) {
        await act(async () => input.click());
      }
      expect.soft(container.querySelector(".import-selection-bar span")?.textContent).toBe(summary);
      expect.soft(button.textContent).toBe(label);
      if (!selected) return;
      expect(button.disabled).toBe(false);
      await act(async () => button.click());
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect.soft(button.textContent).toBe(label);
      await act(async () =>
        finish({
          imported: items.slice(skipped, selected).map((item) => item.id),
          skipped,
          errors: [],
        }),
      );
      expect.soft(container.querySelector(".import-result p")?.textContent).toBe(result);
      expect(button.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
