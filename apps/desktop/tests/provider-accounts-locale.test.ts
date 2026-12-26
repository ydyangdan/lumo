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
function Settings() {
  useLocale();
  return createElement(ProviderAccounts, { agent, launchLogin: true, onClose: vi.fn() });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  native.call.mockReset();
  await setLanguagePreference("system");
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
