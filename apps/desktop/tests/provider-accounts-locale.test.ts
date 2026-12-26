// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ProviderAccounts } from "../src/components/ProviderAccounts";
import { setLanguagePreference, useLocale } from "../src/lib/i18n";
import type { Agent } from "../src/lib/types";

const native = vi.hoisted(() => ({ call: vi.fn(), exitSuccess: true }));
vi.mock("../src/lib/bridge", () => ({
  desktop: false,
  call: native.call,
  errorText: String,
  uid: () => "id",
}));
vi.mock("../src/lib/store", () => {
  const state = { detections: [] };
  return {
    useHub: Object.assign((select: (s: typeof state) => unknown) => select(state), {
      getState: () => state,
      setState: vi.fn(),
    }),
  };
});
vi.mock("../src/lib/tool-resources", () => ({
  useTerminals: () => ({ id: "login", exitSuccess: native.exitSuccess }),
  watchTerminals: vi.fn(),
}));
vi.mock("../src/lib/account-quota", () => ({ clearAccountQuota: vi.fn() }));
vi.mock("../src/components/TerminalPane", () => ({ TerminalPane: () => null }));
vi.mock("../src/components/Modal", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
}));

const agent = { id: "opencode", name: "OpenCode", protocol: "acp" } as Agent;
function Settings({ current = agent }: { current?: Agent }) {
  useLocale();
  return createElement(ProviderAccounts, { agent: current, launchLogin: true, onClose: vi.fn() });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  native.call.mockReset();
  await setLanguagePreference("system");
});

test("Harness shows setup guidance instead of launching an optional profile", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.exitSuccess = true;
  const current = {
    ...agent,
    id: "dsh",
    name: "DeepSeek Harness",
    command: "dsh",
    args: ["--profile", "acp"],
  };
  const path = "D:\\Agent Tools\\dsh.cmd";
  native.call.mockImplementation(async (method: string) => {
    if (method === "provider_account_options")
      return { interactive: true, hint: "可在认证详情中选择模型或配置凭据。" };
    if (method === "detect_agents") return [{ id: current.id, installed: true, path }];
    if (method === "provider_account_login") return { id: "login" };
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const click = async (text: string) => {
    const control = Array.from(container.querySelectorAll<HTMLElement>("button, summary")).find(
      (el) => el.textContent?.includes(text),
    );
    if (!control) throw new Error(`Missing control: ${text}`);
    await act(async () => control.click());
    if (control.tagName === "SUMMARY") expect(control.closest("details")?.open).toBe(true);
  };
  try {
    await setLanguagePreference("zh-CN");
    await act(async () => root.render(createElement(Settings, { current })));
    expect(container.textContent).toContain("DEEPSEEK_API_KEY");
    await click("在本机配置 Harness");
    expect(container.querySelector("code")?.textContent).toBe("dsh");
    expect(container.textContent).toContain("设置 → 模型");
    expect(container.textContent).not.toContain("打开认证设置");
    await click("重新检测");
    expect(container.textContent).toContain(path);
    await act(() => setLanguagePreference("en"));
    expect(container.textContent).toContain("Settings → Models");
    expect(container.textContent).toContain("--profile web --host 127.0.0.1 --port 0");
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
    expect(native.call.mock.calls.map(([method]) => method)).toEqual([
      "provider_account_options",
      "detect_agents",
    ]);
    await click("Already installed");
    await click("Open TUI");
    expect(
      native.call.mock.calls.filter(([method]) => method === "provider_account_login"),
    ).toHaveLength(1);
    expect(current.args).toEqual(["--profile", "acp"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test.each([true, false])(
  "updates the open account dialog after login success=%s",
  async (success) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    native.exitSuccess = success;
    native.call.mockImplementation(async (method: string) => {
      if (method === "provider_account_options")
        return { interactive: true, hint: "支持登录模型服务或配置 API Key。" };
      if (method === "provider_account_login") return { id: "login" };
      if (method === "detect_agents")
        return [{ id: agent.id, installed: true, detail: "尚未登录。" }];
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Settings)));
      const original = container.textContent;
      expect(original).toContain(success ? "认证命令已结束" : "认证未完成");
      await act(() => setLanguagePreference("en"));
      expect(container.textContent).toContain("Sign in to a model provider");
      expect(container.textContent).toContain("You’re not signed in.");
      expect(container.textContent).toContain(
        success ? "Your next task will verify model access." : "Authentication is incomplete",
      );
      expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
      await act(() => setLanguagePreference("zh-CN"));
      expect(container.textContent).toBe(original);
      expect(native.call).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => root.unmount());
    }
  },
);
