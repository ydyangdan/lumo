import { afterEach, expect, test } from "vitest";
import { setLanguagePreference } from "../src/lib/i18n";
import { agentStatusText, agentVersionText } from "../src/lib/agent-status-text";

afterEach(() => setLanguagePreference("system"));

test("re-renders cached sign-in results and setup hints when changing languages", async () => {
  const ready = "登录状态检查通过。";
  const unsupported = "当前 CLI 暂不支持在 Lumo 中检查登录状态。";
  const hint = "可在认证详情中选择模型或配置凭据。";
  await setLanguagePreference("en");
  expect(agentStatusText(ready)).toBe("Sign-in verified.");
  expect(agentStatusText(unsupported)).toContain("can’t check");
  expect(agentStatusText(hint)).toContain("configure credentials");
  await setLanguagePreference("zh-CN");
  for (const text of [ready, unsupported, hint]) expect(agentStatusText(text)).toBe(text);
});

test("localizes the ZCode desktop label without changing unrelated versions or diagnostics", async () => {
  const version = "ZCode 桌面版 · 内置 Agent 0.18.0";
  const detail =
    "已找到桌面版内置 Agent。请在 ZCode 中确认账号和模型可用，首次对话将验证连接。也可单独安装 CLI。";
  await setLanguagePreference("en");
  expect(agentStatusText(detail)).toContain("ZCode");
  expect(agentStatusText(detail)).toContain("standalone CLI");
  expect(agentVersionText(version, true)).toBe("ZCode Desktop · Bundled agent 0.18.0");
  expect(agentVersionText(version, false)).toBe(version);
  expect(agentVersionText("0.18.1", true)).toBe("0.18.1");
  expect(agentStatusText("provider: 尚未登录。")).toBe("provider: 尚未登录。");
  expect(agentStatusText()).toBe("");
  await setLanguagePreference("zh-CN");
  expect(agentVersionText(version, true)).toBe(version);
  expect(agentStatusText(detail)).toBe(detail);
});
