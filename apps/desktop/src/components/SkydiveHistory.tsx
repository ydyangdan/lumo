import { getLocale, t as translate } from "../lib/i18n";
import { Button } from "@lumo/ui";
import {
  activityDetails,
  activityLabel,
  activityRunning,
  isToolActivity,
  type ToolBlock,
} from "@lumo/protocol/activity";
import { useMemo, useState } from "react";
import { ChevronRight, CircleAlert, CircleCheck, CirclePause, Clock3, History } from "lucide-react";
import { useHub } from "../lib/store";
import { call, errorText } from "../lib/bridge";
import { skydiveToolIssue, skydiveTurnStatus } from "../lib/skydive-history";
import type { Message, Session } from "../lib/types";
import { ApprovalCard } from "./ApprovalCard";
import { Modal } from "./Modal";

type Turn = { user: Message; replies: Message[]; session: Session; queued?: boolean };
const pageSize = 30;

function receiptTitle(block: ToolBlock) {
  const { label, detail } = activityLabel(block, translate);
  switch (detail.split(" · ").at(-1)) {
    case "computer_apps":
      return translate("查看运行中的应用", "List running apps");
    case "computer_open":
      return translate("打开应用", "Open app");
    case "computer_activate":
      return translate("切换到应用", "Switch to app");
    case "computer_snapshot":
      return translate("读取应用界面", "Read app interface");
    case "computer_batch":
      return translate("执行批量操作", "Run action batch");
    case "computer_screenshot":
      return translate("截取应用画面", "Capture screenshot");
    case "computer_click":
      return translate("点击控件", "Click control");
    case "computer_fill":
      return translate("填写内容", "Fill field");
    case "computer_key":
      return translate("发送按键", "Send key");
    default:
      return detail || label;
  }
}

function ToolReceipt({ block }: { block: ToolBlock }) {
  const [open, setOpen] = useState(false);
  const issue = skydiveToolIssue(block);
  const running = activityRunning(block);
  const title = receiptTitle(block);
  return (
    <details
      className="skydive-history__receipt"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="skydive-history__title" title={title}>
          {title}
        </span>
        {issue && <small className="skydive-history__failed">{translate("失败", "Failed")}</small>}
        {running && !issue && <small>{translate("进行中", "Running")}</small>}
        <ChevronRight className="skydive-history__chevron" aria-hidden size={14} />
      </summary>
      {open && (
        <div className="skydive-history__payload">
          {activityLabel(block).detail && <code>{activityLabel(block).detail}</code>}
          {activityDetails(block, translate).map(({ label, text }, index) => (
            <div key={index}>
              <small>{label}</small>
              <pre>{text}</pre>
            </div>
          ))}
        </div>
      )}
    </details>
  );
}

export function SkydiveHistory({ onClose }: { onClose: () => void }) {
  const sessions = useHub((hub) => hub.sessions);
  const [limit, setLimit] = useState(pageSize);
  const locale = getLocale();
  const dateTime = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    [locale],
  );
  const turns = useMemo(() => {
    const history: Turn[] = [];
    for (const session of sessions) {
      if (!session.skydive) continue;
      const executed = new Set<string>();
      let turn: Turn | undefined;
      for (const message of session.messages) {
        if (message.role === "user") {
          turn = { user: message, replies: [], session };
          history.push(turn);
          executed.add(message.id);
        } else if (message.role === "assistant") turn?.replies.push(message);
      }
      for (const user of session.queuedMessages || []) {
        if (!executed.has(user.id)) history.push({ user, replies: [], session, queued: true });
      }
    }
    return history.sort((a, b) => b.user.time - a.user.time);
  }, [sessions]);
  const act = (action: () => void | Promise<void>) => {
    void Promise.resolve()
      .then(action)
      .catch((error) => useHub.getState().notify(errorText(error)));
  };
  return (
    <Modal
      title={translate("Skydive 执行历史", "Skydive history")}
      className="skydive-panel-modal skydive-history-modal"
      onClose={onClose}
    >
      <div className="skydive-history" lang={locale}>
        {turns.length === 0 && (
          <div className="skydive-history__empty">
            <History aria-hidden size={24} />
            <p>{translate("暂无执行记录", "No runs yet")}</p>
          </div>
        )}
        {turns.slice(0, limit).map(({ user, replies, session, queued }) => {
          const result = skydiveTurnStatus(user, replies, queued);
          const status =
            queued && session.queuePaused ? translate("队列已暂停", "Queue paused") : result.label;
          const last = replies.at(-1);
          const stopped = last?.status === "cancelled";
          const completed = !queued && !result.issue && last?.status === "completed";
          const StatusIcon = result.issue
            ? CircleAlert
            : stopped
              ? CirclePause
              : completed
                ? CircleCheck
                : Clock3;
          const response = completed
            ? last.blocks
                .filter((block) => block.type === "text" && block.phase !== "commentary")
                .map((block) => block.text)
                .join("\n")
                .trim()
            : "";
          const tools = replies.flatMap((reply) =>
            reply.blocks
              .filter(isToolActivity)
              .map((block) => ({ key: `${reply.id}:${block.id}`, block })),
          );
          const time = new Date(user.time);
          const hasTime = Number.isFinite(time.getTime());
          const command = user.blocks
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join(" ");
          return (
            <details key={`${session.id}:${user.id}`} className="skydive-history__turn">
              <summary>
                <StatusIcon
                  className={result.issue ? "skydive-history__failed" : "skydive-history__icon"}
                  aria-hidden
                  size={16}
                />
                <span className="skydive-history__summary">
                  <span className="skydive-history__title" title={command}>
                    {command || translate("Skydive 指令", "Skydive command")}
                  </span>
                  <small>
                    <span className={result.issue ? "skydive-history__failed" : undefined}>
                      {status}
                    </span>
                    {hasTime && (
                      <>
                        <span aria-hidden>·</span>
                        <time dateTime={time.toISOString()} title={time.toLocaleString(locale)}>
                          {dateTime.format(time)}
                        </time>
                      </>
                    )}
                  </small>
                </span>
                <ChevronRight className="skydive-history__chevron" aria-hidden size={16} />
              </summary>
              <div className="skydive-history__details">
                {result.issue?.detail && (
                  <p className="skydive-history__issue">{result.issue.detail}</p>
                )}
                {response && <p className="skydive-history__result">{response}</p>}
                {tools.length > 0 && (
                  <div className="skydive-history__steps">
                    <div className="skydive-history__caption">{translate("执行步骤", "Steps")}</div>
                    {tools.map(({ key, block }) => (
                      <ToolReceipt key={key} block={block} />
                    ))}
                  </div>
                )}
                {result.issue?.permission && (
                  <Button
                    className="secondary"
                    onClick={() =>
                      act(() =>
                        call<void>("skydive_open_permission_settings", {
                          section: result.issue?.permission,
                        }),
                      )
                    }
                  >
                    {translate("打开系统设置", "Open System Settings")}
                  </Button>
                )}
                {last?.status === "approval" && last.approval && <ApprovalCard message={last} />}
                {queued && (
                  <Button
                    className="secondary"
                    onClick={() => act(() => useHub.getState().removeQueued(session.id, user.id))}
                  >
                    {translate("取消排队", "Remove from queue")}
                  </Button>
                )}
                {queued && session.queuePaused && !session.archivedAt && (
                  <Button
                    className="secondary"
                    onClick={() => act(() => useHub.getState().sendQueued(session.id, user.id))}
                  >
                    {translate("继续执行", "Resume")}
                  </Button>
                )}
                {(last?.status === "thinking" || last?.status === "approval") && (
                  <Button
                    className="secondary"
                    onClick={() => act(() => useHub.getState().stop(session.id))}
                  >
                    {translate("停止执行", "Stop")}
                  </Button>
                )}
              </div>
            </details>
          );
        })}
        {turns.length > limit && (
          <Button
            className="secondary skydive-history__more"
            onClick={() => setLimit(limit + pageSize)}
          >
            {translate("加载更多", "Load more")}
          </Button>
        )}
      </div>
    </Modal>
  );
}
