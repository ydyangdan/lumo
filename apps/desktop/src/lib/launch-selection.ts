import type { AgentSelection } from "./agent-selection";
import { t } from "./i18n";
import { agentStatusText } from "./agent-status-text";
import type { Detection, Session, Snapshot } from "./types";
import { supportsInstances } from "./provider-instances";

export type LaunchSelection = AgentSelection & { agentId: string };

/** The shared model picker also resets session-only state such as nativeIds. */
export function applyLaunchModelPatch(
  choice: LaunchSelection,
  patch: Partial<Session>,
): LaunchSelection {
  const { profileId, nativeModel, reasoningEffort } = { ...choice, ...patch };
  return { ...choice, profileId, nativeModel, reasoningEffort };
}

export type LaunchState = Pick<Snapshot, "agents" | "profiles" | "providerInstances"> & {
  detections: Detection[];
};
export type LaunchStatus = {
  state: "connected" | "unverified" | "install" | "login" | "configure" | "unavailable";
  reason: string;
};
export const supportsCustomModel = (protocol?: string) =>
  protocol === "codex" || protocol === "claude";

export function detectedLaunchAgents(state: Pick<LaunchState, "agents" | "detections">) {
  const detections = new Map(state.detections.map((item) => [item.id, item]));
  return state.agents.flatMap((agent) => {
    const detection = detections.get(agent.id);
    return detection?.installed ? [{ agent, detection }] : [];
  });
}

/** Detection of a default account never proves another account is authenticated. */
export function inspectLaunchSelection(
  state: LaunchState,
  choice: LaunchSelection,
  accountDetection?: Detection,
): LaunchStatus {
  const agent = state.agents.find((item) => item.id === choice.agentId);
  if (!agent) return { state: "install", reason: t("请先连接一个 Agent。", "Connect an agent.") };
  if (
    choice.providerInstanceId &&
    (!supportsInstances(agent) ||
      !state.providerInstances?.some(
        (item) => item.agentId === agent.id && item.id === choice.providerInstanceId,
      ))
  )
    return {
      state: "configure",
      reason: t(
        "所选账号已移除，请重新选择账号。",
        "The selected account was removed. Choose another account.",
      ),
    };
  const detection = accountDetection || state.detections.find((item) => item.id === agent.id);
  if (!detection?.installed)
    return {
      state: "install",
      reason: t("请先安装或检测 {0}。", "Install {0} or check its connection.", agent.name),
    };
  if (detection.readiness === "unavailable")
    return {
      state: "unavailable",
      reason:
        agentStatusText(detection.detail) ||
        t("工具暂时无法启动，请检查安装。", "The tool could not start. Check its installation."),
    };
  if (choice.profileId) {
    const profile = state.profiles.find((item) => item.id === choice.profileId);
    if (!supportsCustomModel(agent.protocol))
      return {
        state: "configure",
        reason: t(
          "此 Agent 使用自己的模型配置。自定义 API 请使用 Codex 或 Claude Code。",
          "This agent uses its own model configuration. For a custom API, choose Codex or Claude Code.",
        ),
      };
    if (!profile?.hasKey || !profile.baseUrl?.trim() || !profile.model?.trim())
      return {
        state: "configure",
        reason: t(
          "请补齐自定义模型的地址、模型 ID 和 API Key。",
          "Enter the base URL, model ID, and API key for the custom model.",
        ),
      };
    return {
      state: "unverified",
      reason: t(
        "已保存模型配置，实际可用性将在首次任务中确认。",
        "The model configuration is saved. Your first task will check whether it works.",
      ),
    };
  }
  if (choice.providerInstanceId && !accountDetection)
    return {
      state: "unverified",
      reason: t(
        "请检查所选账号，或通过首次任务确认可用性。",
        "Check the selected account or run your first task to verify it.",
      ),
    };
  if (detection.readiness === "login_required")
    return {
      state: "login",
      reason:
        agentStatusText(detection.detail) ||
        t("请先连接所选 Agent 的账号。", "Sign in to the selected agent."),
    };
  if (detection.readiness === "ready")
    return {
      state: "connected",
      reason: t(
        "连接已配置，可以开始第一项任务。",
        "The connection is ready. You can start your first task.",
      ),
    };
  return {
    state: "unverified",
    reason:
      agentStatusText(detection.detail) ||
      t(
        "实际可用性将在首次任务中确认。",
        "Your first task will check whether the connection works.",
      ),
  };
}

export function canStartLaunch(status: LaunchStatus) {
  return status.state === "connected" || status.state === "unverified";
}

export function recommendedLaunchSelection(
  state: LaunchState,
  saved: Record<string, AgentSelection> = {},
  last?: LaunchSelection,
  suggestProfiles = true,
): LaunchSelection | undefined {
  if (last && canStartLaunch(inspectLaunchSelection(state, last))) return last;
  const candidates = state.agents.flatMap((agent) => {
    const previous = saved[agent.id];
    const choices: LaunchSelection[] = [
      ...(previous ? [{ agentId: agent.id, ...previous }] : []),
      { agentId: agent.id, profileId: "" },
      ...(suggestProfiles && supportsCustomModel(agent.protocol)
        ? state.profiles.map((profile) => ({ agentId: agent.id, profileId: profile.id }))
        : []),
    ];
    const choice = choices.find((item) => canStartLaunch(inspectLaunchSelection(state, item)));
    return choice ? [{ choice, status: inspectLaunchSelection(state, choice) }] : [];
  });
  return (
    candidates.find((item) => item.status.state === "connected")?.choice || candidates[0]?.choice
  );
}

/** Ordinary tasks keep the user's choice; only setup may propose an unused API profile. */
export function defaultLaunchSelection(
  state: LaunchState,
  saved: Record<string, AgentSelection> = {},
  last?: LaunchSelection,
): LaunchSelection | undefined {
  if (last && state.agents.some((agent) => agent.id === last.agentId)) return last;
  return recommendedLaunchSelection(state, saved, undefined, false);
}
