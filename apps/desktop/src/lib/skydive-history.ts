import {
  activityDetails,
  activityFailed,
  activityLabel,
  activityRunning,
  isToolActivity,
  type ToolBlock,
} from "@lumo/protocol/activity";
import type { Message, Session } from "./types";
import { t } from "./i18n";

export type SkydiveIssue = {
  title: string;
  detail?: string;
  permission?: "accessibility" | "screen";
};
type TurnStatus = { label: string; issue?: SkydiveIssue };

function toolIssue(detail?: string): SkydiveIssue {
  if (detail?.includes("仅后台执行不能操作当前前台应用"))
    return {
      title: t("目标应用在前台", "Target app is in the foreground"),
      detail: t(
        "请切到其他应用后重试，或关闭 Skydive 的「仅后台执行」。",
        "Switch to another app and retry, or turn off Background only in Skydive settings.",
      ),
    };
  if (detail?.includes("仅后台执行检测到前台变化"))
    return {
      title: t("前台应用已变化", "Foreground app changed"),
      detail: t(
        "后续操作已停止。请先核对目标应用，部分操作可能已完成。",
        "Remaining actions were stopped. Check the target app first, as some actions may have completed.",
      ),
    };
  if (detail?.includes("macOS 尚未允许当前运行的应用使用辅助功能"))
    return {
      title: t("需要辅助功能权限", "Accessibility access required"),
      detail,
      permission: "accessibility",
    };
  if (detail?.includes("macOS 尚未允许当前运行的应用使用屏幕录制"))
    return {
      title: t("需要屏幕录制权限", "Screen recording access required"),
      detail,
      permission: "screen",
    };
  return { title: t("工具执行遇到问题", "Tool action failed"), detail };
}

export function skydiveToolIssue(block: ToolBlock) {
  const checksReceipt = /computer_(?:batch|open)$/.test(activityLabel(block).detail);
  const failed = activityFailed(block);
  if (!checksReceipt && !failed) return;
  const detail = activityDetails(block).findLast(
    ({ label }) => label === "错误" || label === "输出",
  )?.text;
  // An open or batch can succeed while its requested observation fails.
  if (detail && checksReceipt) {
    try {
      const result = JSON.parse(detail);
      const failure = result?.ok === false ? result.error : result?.observation?.error;
      if (typeof failure === "string") return toolIssue(failure);
    } catch {
      // The provider may return plain text instead of a batch receipt.
    }
  }
  if (failed) return toolIssue(detail);
}

export function skydiveTurnStatus(user: Message, replies: Message[], queued = false): TurnStatus {
  if (queued) return { label: t("等待执行", "Queued") };
  if (user.sendError)
    return {
      label: t("提交失败", "Submit failed"),
      issue: { title: t("提交失败", "Submit failed"), detail: user.sendError },
    };
  const reply = replies.at(-1);
  if (reply?.status === "cancelled") return { label: t("已停止", "Stopped") };
  if (reply?.status === "approval") return { label: t("等待你的输入", "Waiting for input") };
  let label = t("正在执行", "Running");
  let issue: SkydiveIssue | undefined;
  for (let index = replies.length - 1; index >= 0; index--) {
    const tool = replies[index].blocks.findLast(
      (block) =>
        isToolActivity(block) &&
        !/^lumo_tools · tools_(?:search|load)$/.test(activityLabel(block).detail),
    );
    if (!tool) continue;
    issue = skydiveToolIssue(tool);
    if (!issue) {
      label = activityRunning(tool)
        ? t("工具执行中", "Running tool")
        : t("已收到工具回执", "Tool result received");
    }
    break;
  }
  if (issue?.permission) return { label: issue.title, issue };
  if (reply?.status === "error") {
    const detail = reply.blocks.findLast((block) => block.type === "text")?.text;
    const connectionFailed =
      reply.agentHealth?.state === "retrying" ||
      /无法连接模型供应商|模型服务连接失败/.test(detail || "");
    if (detail?.startsWith("仅后台执行") || detail?.startsWith("macOS 尚未允许")) {
      const issue = toolIssue(detail);
      return { label: issue.title, issue };
    }
    if (issue && !connectionFailed) return { label: issue.title, issue };
    const title = connectionFailed
      ? t("模型连接失败", "Model connection failed")
      : t("执行失败", "Execution failed");
    return { label: title, issue: { title, detail: detail || issue?.detail } };
  }
  if (reply?.agentHealth?.state === "retrying" && reply.status === "thinking")
    return { label: t("模型连接重试中", "Reconnecting to model") };
  if (issue) return { label: issue.title, issue };
  if (reply && reply.status !== "thinking") return { label: t("已完成", "Completed") };
  return { label };
}

export function skydiveStatus(session: Session | undefined): TurnStatus {
  if (!session) return { label: "" };
  const last = session.messages.findLastIndex((message) => message.role === "user");
  if (
    session.queuedMessages?.length &&
    (last < 0 || !["thinking", "approval"].includes(session.status))
  ) {
    if (!session.queuePaused) return { label: t("等待执行", "Queued") };
    const title = t("队列已暂停", "Queue paused");
    return {
      label: title,
      issue: {
        title,
        detail: t(
          "打开执行历史，可继续执行或取消排队。",
          "Open execution history to resume the queue or remove a command.",
        ),
      },
    };
  }
  if (last < 0) return { label: "" };
  return skydiveTurnStatus(
    session.messages[last],
    session.messages.slice(last + 1).filter((message) => message.role === "assistant"),
  );
}
