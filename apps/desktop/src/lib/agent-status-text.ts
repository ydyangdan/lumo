import { getLocale } from "./i18n";

// Native probes and sign-in options can outlive the language they were fetched in.
// Translate only known Lumo messages at render time. Keep third-party output intact.
const english = new Map<string, string>([
  [
    "无法确定 QWEN_HOME 的相对路径基准。请手动选择 Qwen Code 配置目录，或将 QWEN_HOME 设为绝对路径。",
    "QWEN_HOME is relative to the session’s working directory. Select the Qwen Code configuration folder manually or set QWEN_HOME to an absolute path.",
  ],
  [
    "OpenClaude 未找到 Git Bash。请在执行任务的 Windows 电脑上安装 Git for Windows，或将 OPENCLAUDE_GIT_BASH_PATH 设为 bash.exe 的完整路径，然后重启 Lumo。",
    "OpenClaude could not find Git Bash. Install Git for Windows on the PC running the task or set OPENCLAUDE_GIT_BASH_PATH to the full path to bash.exe, then restart Lumo.",
  ],
  [
    "OpenClaude 找不到 OPENCLAUDE_GIT_BASH_PATH 指定的文件。请在执行任务的 Windows 电脑上将它改为 Git Bash 的 bash.exe 完整路径，然后重启 Lumo。",
    "OpenClaude could not find the configured Git Bash executable. Update OPENCLAUDE_GIT_BASH_PATH on the Windows PC running the task to point to bash.exe, then restart Lumo.",
  ],
  [
    "OpenClaude 无法读取多行系统指令。请更新到支持 --append-system-prompt-file 的版本后重试。",
    "OpenClaude could not read multiline instructions. Update to a version supporting --append-system-prompt-file and try again.",
  ],
  [
    "OpenClaude 读取系统指令超时，任务未发送。请检查 CLI 版本与启动状态。",
    "OpenClaude timed out reading instructions. No task was sent. Check the CLI version and startup status.",
  ],
  [
    "无法为 OpenClaude 创建本地指令管道，任务未发送。请检查 Windows 权限。",
    "Could not create a local pipe for OpenClaude. No task was sent. Check Windows permissions.",
  ],
  ["登录状态检查通过。", "Sign-in verified."],
  ["尚未登录。", "You’re not signed in."],
  [
    "登录状态检查超时或不可用，可在「账号」中重新检查。",
    "The sign-in check timed out or is unavailable. Try again under Account.",
  ],
  ["当前 CLI 暂不支持在 Lumo 中检查登录状态。", "Lumo can’t check the sign-in status of this CLI."],
  ["当前 CLI 版本不支持登录状态查询。", "This CLI version doesn’t support sign-in checks."],
  ["暂时无法确认登录状态。", "Unable to verify sign-in right now."],
  [
    "在「使用设置」中登录华为账号，以使用 DevEco Code 内置模型。",
    "Sign in with your HUAWEI ID under Use Settings to access DevEco Code’s built-in models.",
  ],
  [
    "已验证 ACP 入口；模型凭据由 Pi 管理，首次任务会检查可用状态。",
    "ACP verified. Pi manages model credentials. The first task will check model access.",
  ],
  [
    "已找到 CLI，但此版本不支持版本查询；请检查 CLI 版本及协议启动参数。",
    "The CLI was found but can’t report its version. Check the CLI version and protocol arguments.",
  ],
  [
    "可在认证详情中选择模型或配置凭据。",
    "Open authentication settings to select a model or configure credentials.",
  ],
  ["支持登录模型服务或配置 API Key。", "Sign in to a model provider or configure an API key."],
  [
    "支持选择登录方式或配置模型服务凭据。",
    "Choose a sign-in method or configure your model provider credentials.",
  ],
  ["支持选择模型服务并完成认证。", "Choose a model provider and sign in."],
  [
    "可在认证详情中查看 CodeBuddy 的登录选项。",
    "Open authentication settings to see CodeBuddy sign-in options.",
  ],
  [
    "首次使用可选择认证方式，也可通过「打开登录菜单」重新配置。",
    "Choose a sign-in method on first use or open the sign-in menu to change it.",
  ],
  ["可通过「打开登录菜单」选择认证方式。", "Open the sign-in menu to choose a sign-in method."],
  ["可通过「打开登录菜单」选择模型服务。", "Open the sign-in menu to choose a model provider."],
  [
    "已检测到 Qwen Code 桌面版内置 CLI。如需配置模型，请在「账号」的认证详情中打开登录菜单。",
    "Qwen Code Desktop’s bundled CLI was detected. To configure a model, open the sign-in menu under Account.",
  ],
  [
    "Qwen Code 桌面版检测超时。首次启动可能较慢，请稍后重新检测。",
    "Qwen Code Desktop took too long to respond. The first launch can be slow. Please scan again shortly.",
  ],
  [
    "Qwen Code 桌面版的内置 CLI 不可用。请更新桌面版后重新检测，或安装独立 Qwen Code CLI。",
    "Qwen Code Desktop’s bundled CLI is unavailable. Update the app and scan again, or install the standalone Qwen Code CLI.",
  ],
  [
    "已找到桌面版内置 Agent。请在 ZCode 中确认账号和模型可用，首次对话将验证连接。也可单独安装 CLI。",
    "Bundled agent detected. Check your account and model in ZCode. The first chat verifies the connection. You can also install the standalone CLI.",
  ],
  [
    "ZCode 桌面版内置组件不可用。请打开安装管理，选择 ZCode → 官方源码构建，检查独立 CLI 安装计划。",
    "ZCode Desktop’s bundled agent is unavailable. In Installation management, select ZCode and review the standalone CLI build from the official source.",
  ],
]);

export function agentStatusText(value = "") {
  if (getLocale() !== "en" || !value) return value;
  // Match the wrappers from detect_agents, including multiline diagnostics.
  return (
    english.get(value) ??
    value
      .replace(
        /^已找到 Pi，但 ACP 初始化检查失败：/,
        "Pi was found, but ACP initialization failed: ",
      )
      .replace(
        /^CLI 无法正常启动，请在终端运行 (.+) --version 检查运行环境。$/s,
        "The CLI failed to start. Run $1 --version in a terminal to check your environment.",
      )
      .replace(
        /^已找到 CLI，但版本检查未完成：(.+)。请检查运行环境或重新检测。$/s,
        "The CLI was found, but the version check did not finish: $1. Check your environment or scan again.",
      )
  );
}

export function agentVersionText(version: string, isZcodeDesktop: boolean) {
  if (isZcodeDesktop && getLocale() === "en") {
    return version.replace(/^ZCode 桌面版 · 内置 Agent /, "ZCode Desktop · Bundled agent ");
  }
  return version;
}
