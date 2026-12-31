import { afterEach, expect, test } from "vitest";
import { setLanguagePreference } from "../src/lib/i18n";
import { agentStatusText, agentVersionText } from "../src/lib/agent-status-text";

afterEach(() => setLanguagePreference("system"));

test("explains how to select a relative Qwen profile without guessing a session", async () => {
  const detail =
    "无法确定 QWEN_HOME 的相对路径基准。请手动选择 Qwen Code 配置目录，或将 QWEN_HOME 设为绝对路径。";
  await setLanguagePreference("en");
  expect(agentStatusText(detail)).toContain("Select the Qwen Code configuration folder");
  expect(agentStatusText(detail)).toContain("absolute path");
  await setLanguagePreference("zh-CN");
  expect(agentStatusText(detail)).toBe(detail);
});

test.each([
  [
    "OpenClaude 未找到 Git Bash。请在执行任务的 Windows 电脑上安装 Git for Windows，或将 OPENCLAUDE_GIT_BASH_PATH 设为 bash.exe 的完整路径，然后重启 Lumo。",
    "Install Git for Windows",
  ],
  [
    "OpenClaude 找不到 OPENCLAUDE_GIT_BASH_PATH 指定的文件。请在执行任务的 Windows 电脑上将它改为 Git Bash 的 bash.exe 完整路径，然后重启 Lumo。",
    "Update OPENCLAUDE_GIT_BASH_PATH",
  ],
])("localizes a known Windows startup failure: %s", async (detail, action) => {
  await setLanguagePreference("en");
  expect(agentStatusText(detail)).toContain(action);
  expect(agentStatusText(detail)).toContain("restart Lumo");
  expect(agentStatusText("OpenClaude requires git-bash")).toBe("OpenClaude requires git-bash");
  await setLanguagePreference("zh-CN");
  expect(agentStatusText(detail)).toBe(detail);
});

test.each([
  [
    "OpenClaude 无法读取多行系统指令。请更新到支持 --append-system-prompt-file 的版本后重试。",
    "--append-system-prompt-file",
  ],
  ["OpenClaude 读取系统指令超时，任务未发送。请检查 CLI 版本与启动状态。", "Check the CLI version"],
  ["无法为 OpenClaude 创建本地指令管道，任务未发送。请检查 Windows 权限。", "Check Windows permissions"],
])("localizes OpenClaude instruction failures: %s", async (detail, action) => {
  await setLanguagePreference("en");
  expect(agentStatusText(detail)).toContain(action);
  expect(agentStatusText(detail)).toContain("OpenClaude");
  await setLanguagePreference("zh-CN");
  expect(agentStatusText(detail)).toBe(detail);
});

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

test.each([
  [
    "已找到 Pi，但 ACP 初始化检查失败：provider: 尚未登录。\ncode $1",
    "Pi was found, but ACP initialization failed: provider: 尚未登录。\ncode $1",
  ],
  [
    "CLI 无法正常启动，请在终端运行 D:\\开发 工具\\cli.cmd --version 检查运行环境。",
    "The CLI failed to start. Run D:\\开发 工具\\cli.cmd --version in a terminal to check your environment.",
  ],
  [
    "已找到 CLI，但版本检查未完成：timeout\n错误 $&。请检查运行环境或重新检测。",
    "The CLI was found, but the version check did not finish: timeout\n错误 $&. Check your environment or scan again.",
  ],
])("translates only the Lumo diagnostic around %s", async (detail, translated) => {
  await setLanguagePreference("en");
  expect(agentStatusText(detail)).toBe(translated);
  expect(agentStatusText(`provider: ${detail}`)).toBe(`provider: ${detail}`);
  await setLanguagePreference("zh-CN");
  expect(agentStatusText(detail)).toBe(detail);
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
