// @vitest-environment jsdom
import { createElement } from "react";
import { setLanguagePreference } from "../src/lib/i18n";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Detection } from "../src/lib/types";
import { SettingsPage } from "../src/components/Management";

const hub = vi.hoisted(() => ({
  settingsTarget: { tab: "agents" },
  agents: [
    { id: "opencode", name: "OpenCode", protocol: "acp", command: "opencode" },
    { id: "zcode", name: "ZCode", protocol: "zcode", command: "zcode" },
    { id: "qwen", name: "Qwen Code", protocol: "acp", command: "qwen" },
  ],
  detections: [] as Detection[],
}));

vi.mock(import("../src/lib/store"), async (importOriginal) => ({
  ...(await importOriginal()),
  useHub: Object.assign((select?: (state: typeof hub) => unknown) => (select ? select(hub) : hub), {
    getState: () => hub,
  }),
}));

function rows(...detections: Detection[]) {
  hub.detections = detections;
  const root = document.createElement("div");
  root.innerHTML = renderToStaticMarkup(createElement(SettingsPage));
  return [...root.querySelectorAll("article.setting-row")];
}

it("shows both desktop repair options without hiding the ZCode guidance", () => {
  const found = rows(
    { id: "zcode", desktopBundle: true, installed: false, detail: "Repair ZCode" },
    { id: "opencode", desktopBundle: true, installed: false },
  );
  expect(found).toHaveLength(2);
  expect(found[0].textContent).toContain("ACP");
  expect(found[1].textContent).toContain("Repair ZCode");
  expect(found.map((row) => row.querySelectorAll("button").length)).toEqual([1, 1]);
});

it("labels only the bundled OpenCode runtime and retains the account action", () => {
  const available = { id: "opencode", installed: true, version: "2.6.7" };
  const [desktop] = rows({ ...available, desktopBundle: true });
  expect(desktop.querySelector(".agent-version")?.textContent).toContain("ACP");
  expect(desktop.querySelectorAll("button")).toHaveLength(2);
  const [cli] = rows(available);
  expect(cli.querySelector(".agent-version")?.textContent).toBe("2.6.7");
  expect(rows({ id: "opencode", installed: false })).toHaveLength(0);
});

it("offers Qwen desktop repair or its own account menu based on the ACP check", async () => {
  const detection = { id: "qwen", desktopBundle: true };
  try {
    await setLanguagePreference("en");
    const [repair] = rows({
      ...detection,
      installed: false,
      detail:
        "Qwen Code 桌面版的内置 CLI 不可用。请更新桌面版后重新检测，或安装独立 Qwen Code CLI。",
    });
    expect(repair.textContent).toContain("Qwen Code Desktop");
    expect(repair.querySelector("button")?.textContent).toBe("Install standalone CLI");
    const [slow] = rows({
      ...detection,
      installed: false,
      detail: "Qwen Code 桌面版检测超时。首次启动可能较慢，请稍后重新检测。",
    });
    expect(slow.textContent).toContain("scan again shortly");
    expect(slow.textContent).not.toMatch(/Update the app|[\u4e00-\u9fff]/);
    const [available] = rows({
      ...detection,
      installed: true,
      readiness: "unknown",
      version: "0.32.0",
      detail:
        "已检测到 Qwen Code 桌面版内置 CLI。如需配置模型，请在「账号」的认证详情中打开登录菜单。",
    });
    expect(available.textContent).toContain("sign-in menu");
    expect(available.querySelector("button")?.textContent).toBe("Account");
    expect(available.textContent).not.toMatch(/OpenCode|ZCode|[\u4e00-\u9fff]/);
  } finally {
    await setLanguagePreference("system");
  }
});

it("renders cached ZCode desktop detection in the selected language", async () => {
  const detection: Detection = {
    id: "zcode",
    desktopBundle: true,
    installed: true,
    readiness: "unknown",
    version: "ZCode 桌面版 · 内置 Agent 0.18.0",
    detail:
      "已找到桌面版内置 Agent。请在 ZCode 中确认账号和模型可用，首次对话将验证连接。也可单独安装 CLI。",
  };
  try {
    await setLanguagePreference("en");
    const [row] = rows(detection);
    expect(row.textContent).toContain("standalone CLI");
    expect(row.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(row.querySelector(".agent-version")?.getAttribute("title")).toBe(
      "ZCode Desktop · Bundled agent 0.18.0",
    );
    await setLanguagePreference("zh-CN");
    expect(rows(detection)[0].textContent).toContain(detection.detail);
  } finally {
    await setLanguagePreference("system");
  }
});
