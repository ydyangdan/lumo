import { t as translate } from "../lib/i18n";
import { Button as UiButton, MessageFeedback } from "@lumo/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, Loader2, XCircle } from "lucide-react";
import { call, errorText } from "../lib/bridge";

type Phase =
  | "queued"
  | "downloading"
  | "executing"
  | "verifying"
  | "activating"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";
type Task = {
  id: string;
  phase: Phase;
  detail: string;
  cancelRequested: boolean;
  logs: string;
  createdAt: number;
};
const terminal = (phase: Phase) =>
  ["succeeded", "failed", "cancelled", "interrupted"].includes(phase);
// Install methods report lifecycle milestones. A running stage may take any length of time.
const installationSteps = ["downloading", "executing", "verifying", "activating"] as const;
const duration = (seconds: number) =>
  seconds < 60
    ? translate("{0} 秒", "{0} seconds", seconds)
    : translate("{0} 分 {1} 秒", "{0} minutes {1} seconds", Math.floor(seconds / 60), seconds % 60);
function installationLabel(phase: Phase, operation: "install" | "update") {
  const updating = operation === "update";
  switch (phase) {
    case "queued":
      return updating
        ? translate("等待更新", "Waiting to update")
        : translate("等待安装", "Waiting to install");
    case "downloading":
      return translate("正在下载", "Downloading");
    case "executing":
      return updating ? translate("正在更新", "Updating") : translate("正在安装", "Installing");
    case "verifying":
      return translate("正在校验", "Currently validating");
    case "activating":
      return translate("正在切换版本", "Switching versions");
    case "succeeded":
      return updating
        ? translate("更新完成", "Update complete")
        : translate("安装完成", "Installation complete");
    case "failed":
      return updating
        ? translate("更新失败", "Update failed")
        : translate("安装失败", "Installation failed");
    case "cancelled":
      return translate("已取消", "Canceled");
    case "interrupted":
      return updating
        ? translate("更新中断", "Update interrupted")
        : translate("安装中断", "Installation interrupted");
  }
}
/** CLI and plugin strategies expose the same lifecycle without sharing permissions. */
export function InstallationProgress({
  taskId,
  operation = "install",
  inline = false,
  onComplete,
}: {
  taskId: string;
  operation?: "install" | "update";
  inline?: boolean;
  onComplete?: () => void;
}) {
  const [task, setTask] = useState<Task>();
  const [observedAt, setObservedAt] = useState(0);
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const logView = useRef<HTMLPreElement>(null);
  const followLog = useRef(true);
  const completed = useRef(onComplete);
  completed.current = onComplete;
  useLayoutEffect(() => {
    followLog.current = true;
  }, [taskId]);
  const scrollToLatest = () => {
    const view = logView.current;
    if (view && followLog.current) view.scrollTop = view.scrollHeight;
  };
  useLayoutEffect(scrollToLatest, [taskId, task?.logs]);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    setTask(undefined);
    setError("");
    setCancelling(false);
    const refresh = async () => {
      let done = false;
      try {
        const next = await call<Task | null>("installation_task", { taskId });
        if (!live) return;
        if (next) {
          setTask(next);
          if (inline) setObservedAt(Date.now());
          done = terminal(next.phase);
          if (done) completed.current?.();
        }
        setError("");
      } catch (error) {
        if (live) setError(errorText(error));
      }
      if (live && !done) timer = setTimeout(() => void refresh(), 800);
    };
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [taskId, inline]);
  const cancel = async () => {
    setCancelling(true);
    setError("");
    try {
      setTask(await call<Task>("cancel_installation", { taskId }));
    } catch (error) {
      setError(errorText(error));
      setCancelling(false);
    }
  };
  const done = task && terminal(task.phase);
  const elapsed = task?.createdAt ? Math.floor(Math.max(0, observedAt - task.createdAt) / 1000) : 0;
  const stage = Math.max(
    0,
    installationSteps.findIndex((phase) => phase === task?.phase),
  );
  const succeeded = task?.phase === "succeeded";
  const completedSteps = succeeded ? installationSteps.length : stage;
  const stageText = translate(
    "第 {0} / {1} 步",
    "Step {0} of {1}",
    stage + 1,
    installationSteps.length,
  );
  const label =
    inline && task?.phase === "downloading"
      ? translate("正在准备安装资源", "Preparing installation files")
      : task
        ? installationLabel(task.phase, operation)
        : operation === "update"
          ? translate("正在准备更新", "Preparing update")
          : translate("正在准备安装", "Preparing installation");
  const log = task?.logs && (
    <pre
      ref={logView}
      aria-label={translate("安装日志", "Installation Log")}
      tabIndex={0}
      onScroll={(event) => {
        const view = event.currentTarget;
        if (view.clientHeight > 0) {
          followLog.current = view.scrollHeight - view.clientHeight - view.scrollTop <= 2;
        }
      }}
    >
      {task.logs}
    </pre>
  );
  return (
    <section
      className={`installation-progress${inline ? " installation-progress-inline" : ""}`}
      aria-label={translate("安装进度", "Installation Progress")}
    >
      <div className="installation-progress-heading">
        <span role="status" aria-live="polite">
          {done ? (
            task.phase === "succeeded" ? (
              <Check size={15} />
            ) : (
              <XCircle size={15} />
            )
          ) : (
            <Loader2 size={15} className="spin" />
          )}
          {label}
        </span>
        {!done && (
          <UiButton
            className={inline ? "secondary" : "text-button"}
            disabled={!task || cancelling || task.cancelRequested || task.phase === "activating"}
            onClick={() => void cancel()}
          >
            {cancelling || task?.cancelRequested
              ? translate("正在取消", "Canceling")
              : operation === "update"
                ? translate("取消更新", "Cancel update")
                : translate("取消安装", "Cancel installation")}
          </UiButton>
        )}
      </div>
      {inline && (!done || succeeded) && (
        <>
          <div
            className="installation-stage-track"
            role="progressbar"
            aria-label={translate("安装阶段进度", "Installation stage progress")}
            aria-valuemin={0}
            aria-valuemax={installationSteps.length}
            aria-valuenow={completedSteps}
            aria-valuetext={succeeded ? label : `${stageText} · ${label}`}
          >
            {installationSteps.map((step, index) => (
              <span
                key={step}
                data-state={
                  index < completedSteps
                    ? "complete"
                    : index === stage && !!task
                      ? "active"
                      : "pending"
                }
              />
            ))}
          </div>
          {!done && (
            <div className="installation-stage-meta">
              <span>{stageText}</span>
              {elapsed > 0 && (
                <span>{translate("已用时 {0}", "Elapsed: {0}", duration(elapsed))}</span>
              )}
            </div>
          )}
        </>
      )}
      {task?.detail && (!inline || task.phase === "failed" || task.phase === "interrupted") && (
        <p title={task.detail}>{task.detail}</p>
      )}
      {log && (
        <details
          key={taskId}
          className={inline ? "installation-log-disclosure" : undefined}
          onToggle={scrollToLatest}
        >
          <summary>
            {inline && <ChevronRight size={14} aria-hidden="true" />}
            {inline
              ? translate("查看安装日志", "View installation log")
              : translate("安装日志", "Installation Log")}
          </summary>
          {log}
        </details>
      )}
      {error && <MessageFeedback>{error}</MessageFeedback>}
    </section>
  );
}
