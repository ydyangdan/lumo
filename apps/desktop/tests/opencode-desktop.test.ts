// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Detection } from "../src/lib/types";
import { SettingsPage } from "../src/components/Management";

const hub = vi.hoisted(() => ({
  settingsTarget: { tab: "agents" },
  agents: [
    { id: "opencode", name: "OpenCode", protocol: "acp", command: "opencode" },
    { id: "zcode", name: "ZCode", protocol: "zcode", command: "zcode" },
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
