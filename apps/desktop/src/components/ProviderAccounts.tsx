import { t as translate } from "../lib/i18n";
import { RefreshButton } from "./RefreshButton";
import { Button as UiButton, Input as UiInput } from "@lumo/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, LogIn, Plus, Save, Trash2 } from "lucide-react";
import { call, errorText, uid } from "../lib/bridge";
import { clearAccountQuota, refreshAccountQuota } from "../lib/account-quota";
import {
  accountKey,
  instanceAgent,
  supportsInstances,
  invalidateInstanceSessions,
} from "../lib/provider-instances";
import { useHub } from "../lib/store";
import type { Agent, Detection } from "../lib/types";
import { Modal } from "./Modal";
import { AgentMark } from "./AgentMark";
import { Select } from "./Select";
import { TerminalPane } from "./TerminalPane";
import { AccountQuota } from "./AccountQuota";
import { invalidateModelCatalogs } from "../lib/agent-models";
import { agentDetectionKey } from "../lib/agent-detection";
import { agentStatusText } from "../lib/agent-status-text";
import { agentSelection, rememberAgentSelection } from "../lib/agent-selection";
import { providerAccountSelection } from "../lib/provider-account-selection";
import { useTerminals, watchTerminals } from "../lib/tool-resources";
import "../provider-accounts.less";

type PendingAccountAction = "login" | "logout" | "check" | "cancel";
type AccountLogin = { id: string; cwd: string; sessionId: string; signOut: boolean };
type AccountAuth = {
  hint: string;
  interactive: boolean;
  canLogout: boolean;
  canCheck: boolean;
  menu?: string;
  login?: AccountLogin | null;
};
type AccountNotice = [chinese: string, english: string];
const loginRequests = new Map<string, Promise<void>>();

async function queueLogin(account: string, start: () => Promise<void>) {
  const previous = loginRequests.get(account);
  const request = (previous?.catch(() => {}) ?? Promise.resolve()).then(start);
  loginRequests.set(account, request);
  try {
    await request;
  } finally {
    if (loginRequests.get(account) === request) loginRequests.delete(account);
  }
}

export function ProviderInstancePicker({
  agent,
  value,
  disabled,
  label = translate("选择账号实例", "Choose account instance."),
  className,
  onChange,
  onManage,
}: {
  agent?: Agent;
  value?: string;
  disabled: boolean;
  label?: string;
  className?: string;
  onChange: (id?: string) => void;
  onManage?: () => void;
}) {
  const saved = useHub((s) => s.providerInstances);
  const [managing, setManaging] = useState(false);
  if (!agent || (!supportsInstances(agent) && !value)) return null;
  const instances = saved?.filter((item) => item.agentId === agent.id) || [];
  return (
    <>
      <Select
        label={label}
        className={className}
        value={value || ""}
        disabled={disabled}
        options={[
          { value: "", label: translate("默认账号", "Default account") },
          ...instances.map((item) => ({ value: item.id, label: item.name })),
          ...(value && !instances.some((item) => item.id === value)
            ? [
                {
                  value,
                  label: translate("账号已移除，请重新选择", "Account removed. Please re-select"),
                },
              ]
            : []),
          ...(supportsInstances(agent)
            ? [{ value: "manage", label: translate("管理账号…", "Manage Account...") }]
            : []),
        ]}
        onValueChange={(id) => {
          if (id === "manage") {
            if (onManage) onManage();
            else setManaging(true);
          } else onChange(id || undefined);
        }}
      />
      {managing && supportsInstances(agent) && (
        <ProviderAccounts
          key={agent.id}
          agent={agent}
          initialInstanceId={value}
          onClose={() => setManaging(false)}
        />
      )}
    </>
  );
}

function HarnessSetup({ command }: { command: string }) {
  return (
    <>
      <p>
        {translate(
          "默认模型需要 DeepSeek API Key。请在 Harness 中保存密钥，或设置环境变量 DEEPSEEK_API_KEY 后重启 Lumo。发送一条消息即可验证。",
          "The default model needs a DeepSeek API key. Start Lumo with DEEPSEEK_API_KEY set or save the key in Harness. Send a message to verify access.",
        )}
      </p>
      <details>
        <summary>
          <ChevronRight size={14} aria-hidden="true" />
          {translate("在本机配置 Harness", "Configure Harness locally")}
        </summary>
        <p>
          {translate("启动程序", "Launcher")} <code>{command}</code>
        </p>
        <p>
          {translate(
            "在终端运行上述程序并附加以下参数。如果自定义了 DSH_HOME，请确保与 Lumo 一致。",
            "Run the launcher above in a terminal with these arguments. If you set a custom DSH_HOME, use the same one as Lumo.",
          )}
        </p>
        <p>
          <code>--profile web --host 127.0.0.1 --port 0</code>
        </p>
        <p>
          {translate(
            "在浏览器的「设置 → 模型」中保存 DeepSeek API Key，然后回到终端按 Ctrl+C 停止服务。",
            "Save your DeepSeek API key under Settings → Models in the browser. Then press Ctrl+C in the terminal to stop the service.",
          )}
        </p>
      </details>
    </>
  );
}

export function ProviderAccounts({
  agent,
  initialInstanceId,
  allowAccountSwitch = false,
  onSelect,
  accountDetections,
  onAccountDetection,
  className = "",
  overlayClassName,
  launchLogin = false,
  onClose,
}: {
  agent: Agent;
  initialInstanceId?: string;
  allowAccountSwitch?: boolean;
  onSelect?: (instanceId?: string) => void;
  accountDetections?: Readonly<Record<string, Detection>>;
  onAccountDetection?: (agent: Agent, detection: Detection) => void;
  className?: string;
  overlayClassName?: string;
  launchLogin?: boolean;
  onClose: () => void;
}) {
  const saved = useHub((s) => s.providerInstances);
  const instances = (saved || []).filter((item) => item.agentId === agent.id);
  const [activeAccount, setActiveAccount] = useState(() =>
    supportsInstances(agent) ? agentSelection(agent.id).providerInstanceId || "" : "",
  );
  const [selected, setSelected] = useState(() =>
    supportsInstances(agent) && !launchLogin ? (initialInstanceId ?? activeAccount) : "",
  );
  const [name, setName] = useState("");
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | AccountNotice>("");
  const [pending, setPending] = useState<PendingAccountAction>();
  const pendingAction = useRef<PendingAccountAction>(undefined);
  const busy = pending !== undefined;
  const [checkedStatus, setStatus] = useState<Detection>();
  const [auth, setAuth] = useState<AccountAuth | null>();
  const initialCheck = useRef<AccountAuth>(undefined);
  const [authError, setAuthError] = useState("");
  const [authRequest, setAuthRequest] = useState(0);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [resultHint, setResultHint] = useState<AccountNotice>();
  const hasInstances = supportsInstances(agent);
  const [loggingIn, setLoggingIn] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const loginDetails = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (detailsOpen) loginDetails.current?.scrollIntoView({ block: "nearest" });
  }, [detailsOpen]);
  const mounted = useRef(false);
  const loginTerminal = useRef<string>(undefined);
  const observedTerminal = useRef<string>(undefined);
  const checkedTerminal = useRef<{ id: string; account: string }>(undefined);
  const launched = useRef(false);
  const [login, setLogin] = useState<AccountLogin>();
  const terminal = useTerminals((state) => state.items.find((item) => item.id === login?.id));
  useEffect(() => {
    if (login?.id) return watchTerminals();
  }, [login?.id]);
  const instance = instances.find((item) => item.id === selected);
  const defaultDetection = useHub((s) => s.detections.find((entry) => entry.id === agent.id));
  const status =
    checkedStatus ??
    (selected
      ? instance && accountDetections?.[agentDetectionKey({ ...agent, instanceId: instance.id })]
      : defaultDetection);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const checked = checkedTerminal.current;
      if (checked && checked.id === loginTerminal.current) {
        void queueLogin(checked.account, () => call("terminal_close", { id: checked.id })).catch(
          () => {},
        );
      }
    };
  }, []);
  useEffect(() => {
    setName(instance?.name || "");
  }, [instance?.name]);
  useEffect(() => {
    let active = true;
    setStatus(undefined);
    setAuth(undefined);
    setAuthError("");
    setConfirmLogout(false);
    setResultHint(undefined);
    setError("");
    const current = { ...agent, instanceId: instance?.id };
    const previous = loginRequests.get(accountKey(agent.id, instance?.id));
    void (previous?.catch(() => {}) ?? Promise.resolve())
      .then(() =>
        active ? call<AccountAuth | null>("provider_account_options", { agent: current }) : null,
      )
      .then((value) => {
        if (!active) return;
        setAuth(value ?? null);
        if (value?.login && loginTerminal.current !== value.login.id) {
          loginTerminal.current = value.login.id;
          setLogin(value.login);
          setLoggingIn(true);
        }
      })
      .catch((cause) => {
        if (active) setAuthError(errorText(cause));
      });
    return () => {
      active = false;
    };
  }, [agent, authRequest, instance?.id, selected]);
  const begin = useCallback((action: PendingAccountAction) => {
    if (pendingAction.current) return false;
    pendingAction.current = action;
    setPending(action);
    return true;
  }, []);
  const finish = useCallback(() => {
    pendingAction.current = undefined;
    if (mounted.current) setPending(undefined);
  }, []);
  const closeLogin = useCallback(async () => {
    const id = loginTerminal.current;
    if (!id) return;
    await call("terminal_close", { id });
    if (loginTerminal.current === id) loginTerminal.current = undefined;
  }, []);
  const dismissLogin = async (cancel = false) => {
    if (!begin("cancel")) return false;
    try {
      await closeLogin();
      if (!mounted.current) return false;
      setLogin(undefined);
      setLoggingIn(false);
      setDetailsOpen(false);
      if (cancel) {
        setError("");
        setResultHint(["已取消认证。", "Authentication cancelled."]);
      }
      return true;
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
      return false;
    } finally {
      finish();
    }
  };
  const read = useCallback(
    async (refreshQuota = false, keepError = false) => {
      if (!begin("check")) return;
      if (!keepError) setError("");
      try {
        const checkedAgent = instanceAgent(
          agent,
          useHub.getState().providerInstances,
          selected || undefined,
        );
        const result = auth?.canCheck
          ? await call<Detection>("provider_account_status", { agent: checkedAgent })
          : (await call<Detection[]>("detect_agents", { agents: [checkedAgent] }))[0];
        if (!mounted.current) return;
        setStatus(result);
        invalidateModelCatalogs();
        if (!selected && result) {
          useHub.setState((state) => ({
            detections: state.detections.some((item) => item.id === agent.id)
              ? state.detections.map((item) => {
                  if (item.id !== agent.id) return item;
                  return result.installed ? { ...item, ...result } : result;
                })
              : [...state.detections, result],
          }));
        }
        if (selected && result) onAccountDetection?.(checkedAgent, result);
        if (refreshQuota && hasInstances && result?.readiness === "ready")
          void refreshAccountQuota({ agentId: agent.id, instanceId: selected || undefined });
        return result;
      } catch (error) {
        if (!keepError && mounted.current) setError(errorText(error));
      } finally {
        finish();
      }
    },
    [agent, auth?.canCheck, begin, finish, hasInstances, onAccountDetection, selected],
  );
  useEffect(() => {
    if (!login || !loggingIn || loginTerminal.current !== login.id) return;
    if (terminal) observedTerminal.current = login.id;
    if (busy) return;
    const disappeared = !terminal && observedTerminal.current === login.id;
    const exitSuccess = terminal?.exitSuccess;
    if (exitSuccess == null && !disappeared) return;
    setLoggingIn(false);
    if (disappeared) {
      loginTerminal.current = undefined;
      setLogin(undefined);
      setDetailsOpen(false);
      setError(
        (current) =>
          current || ["认证进程已关闭，请重新登录。", "Authentication closed. Sign in again."],
      );
      return;
    }
    void read(exitSuccess === true, exitSuccess === false).then((result) => {
      if (!mounted.current || loginTerminal.current !== login.id) return;
      checkedTerminal.current = { id: login.id, account: accountKey(agent.id, instance?.id) };
      if (!exitSuccess) return;
      if (auth?.interactive) {
        setResultHint([
          "认证命令已结束，模型访问权限将在执行任务时验证。",
          "The authentication command finished. Your next task will verify model access.",
        ]);
      } else if (result?.readiness === (login.signOut ? "login_required" : "ready")) {
        const hub = useHub.getState();
        hub.update({ sessions: invalidateInstanceSessions(hub.sessions, agent.id, instance?.id) });
        setResultHint(
          login.signOut ? ["已退出登录。", "Signed out."] : ["账号认证已完成。", "Signed in."],
        );
      } else if (result) {
        setResultHint(
          login.signOut
            ? [
                "已执行退出命令，请核对账号状态。",
                "Sign-out command finished. Check your account status.",
              ]
            : [
                "登录状态待确认，可查看认证详情。",
                "Sign-in is unverified. Review the authentication details.",
              ],
        );
      }
    });
    if (exitSuccess === false)
      setError([
        "认证未完成。可展开认证详情查看原因后重试。",
        "Authentication is incomplete. Review the details and try again.",
      ]);
  }, [agent.id, auth?.interactive, busy, instance?.id, loggingIn, login, read, terminal]);
  const start = useCallback(
    async (signOut = false) => {
      if (!auth || (selected && !instance) || (loggingIn && (signOut || login?.signOut))) return;
      if (!begin(signOut ? "logout" : "login")) return;
      setError("");
      setResultHint(undefined);
      try {
        await queueLogin(accountKey(agent.id, instance?.id), async () => {
          if (!mounted.current) return;
          if (signOut) {
            await closeLogin();
            setLogin(undefined);
          }
          const result = await call<{ id: string; cwd: string; sessionId: string }>(
            "provider_account_login",
            {
              agent: instanceAgent(agent, useHub.getState().providerInstances, instance?.id),
              signOut,
              restart: loggingIn && !signOut,
            },
          );
          clearAccountQuota(agent.id, instance?.id);
          if (!mounted.current) return;
          loginTerminal.current = result.id;
          setConfirmLogout(false);
          setDetailsOpen(false);
          setLoggingIn(true);
          setLogin({ ...result, signOut });
        });
      } catch (error) {
        if (mounted.current) setError(errorText(error));
      } finally {
        finish();
      }
    },
    [agent, auth, begin, closeLogin, finish, instance, loggingIn, login?.signOut, selected],
  );
  // Harness ships ACP independently of the optional TUI profile.
  const harness = agent.id === "dsh" && agent.protocol === "acp";
  useEffect(() => {
    if (!auth || initialCheck.current === auth) return;
    initialCheck.current = auth;
    const autoStart = launchLogin && !harness && !launched.current;
    if (autoStart) launched.current = true;
    if (auth.login) return;
    if (auth.canCheck) {
      void read().then((result) => {
        if (autoStart && result?.readiness === "login_required") void start();
      });
    } else if (autoStart) {
      void start();
    }
  }, [auth, harness, launchLogin, read, start]);
  const accountLabel = instance?.name || translate("本机默认账号", "Default account");
  const statusDetail =
    agentStatusText(status?.detail) ||
    (status?.installed === false ? translate("未找到 CLI。", "No CLI found.") : "");
  const activeLabel =
    instances.find((item) => item.id === activeAccount)?.name ||
    (activeAccount
      ? translate("账号已移除，请重新选择", "Account removed. Please re-select")
      : translate("本机默认账号", "Default account"));
  const canRetry = loggingIn && !login?.signOut && !auth?.interactive;
  const loginLabel = canRetry
    ? translate("重新发起登录", "Relaunch Login")
    : auth?.interactive
      ? translate("打开认证设置", "Open authentication settings")
      : status?.readiness === "ready"
        ? translate("重新登录", "Relog")
        : instance
          ? translate("登录此账号", "Log in to this account number")
          : translate("登录账号", "Login account");
  const accountHint =
    auth === null
      ? translate(
          "请通过 CLI 或服务提供方管理认证。",
          "Please manage certification through CLI or service provider.",
        )
      : auth?.interactive
        ? agentStatusText(auth.hint)
        : !selected && auth
          ? translate(
              "可沿用现有 CLI 登录、API Key 或自定义模型配置。",
              "The existing CLI login, API Key or custom model configuration can be used.",
            )
          : "";

  const selectAccount = async (id: string) => {
    if (await dismissLogin()) setSelected(id);
  };

  return (
    <Modal
      title={translate("{0} 账号管理", "{0} Account Management", agent.name)}
      className={`provider-accounts-modal ${className}`}
      overlayClassName={overlayClassName}
      onClose={onClose}
    >
      <div className="provider-accounts">
        <div className="provider-account-heading">
          <AgentMark agent={agent} size={32} />
          <div>
            <h3>{accountLabel}</h3>
            {harness && auth ? (
              <HarnessSetup command={status?.path || "dsh"} />
            ) : (
              accountHint && <p>{accountHint}</p>
            )}
            {!auth && auth !== null && !authError && (
              <p role="status">
                {translate("正在读取认证方式…", "Reading authentication mode...")}
              </p>
            )}
          </div>
        </div>
        {authError && (
          <div className="provider-account-actions">
            <p role="alert">{authError}</p>
            <UiButton
              className="text-button"
              onClick={() => setAuthRequest((request) => request + 1)}
            >
              {translate("重新读取", "Re-read")}
            </UiButton>
          </div>
        )}
        {hasInstances && (
          <div className="provider-account-selection">
            <Select
              label={translate("管理账号实例", "Examples of managing accounts")}
              value={selected}
              options={[
                { value: "", label: translate("本机默认账号", "Default account") },
                ...instances.map((item) => ({ value: item.id, label: item.name })),
              ]}
              disabled={busy || loggingIn}
              onValueChange={(id) => void selectAccount(id)}
            />
            {allowAccountSwitch && (
              <UiButton
                className="secondary"
                disabled={
                  busy ||
                  loggingIn ||
                  activeAccount === selected ||
                  (!!selected && status?.readiness !== "ready")
                }
                onClick={() => {
                  try {
                    const hub = useHub.getState();
                    const instanceId = selected || undefined;
                    hub.update(providerAccountSelection(hub, agent.id, instanceId));
                    rememberAgentSelection({
                      agentId: agent.id,
                      ...agentSelection(agent.id),
                      providerInstanceId: instanceId,
                      nativeModel: undefined,
                      reasoningEffort: undefined,
                    });
                    setActiveAccount(selected);
                    setError("");
                    invalidateModelCatalogs();
                  } catch (cause) {
                    setError(errorText(cause));
                  }
                }}
              >
                {translate("使用此账号", "Use this account number")}
              </UiButton>
            )}
            {allowAccountSwitch && (
              <p role="status">
                {translate("当前使用 ", "Current Use ")}
                {activeLabel}
                {translate(
                  "。切换后应用于此 Agent 的普通会话和新会话。",
                  "After switching, this agent's ordinary sessions and new sessions will apply the new settings.",
                )}
              </p>
            )}
            {onSelect && (
              <UiButton
                className="secondary"
                disabled={busy || loggingIn}
                onClick={() => onSelect(selected || undefined)}
              >
                {translate("为本次连接选择此账号", "Choose this account for this connection")}
              </UiButton>
            )}
          </div>
        )}
        {auth && (!selected || instance) && (
          <div className="provider-auth">
            <div className="provider-account-actions provider-auth-actions">
              {confirmLogout ? (
                <>
                  <UiButton
                    className="secondary"
                    disabled={busy}
                    onClick={() => setConfirmLogout(false)}
                  >
                    {translate("取消", "Cancel")}
                  </UiButton>
                  <UiButton
                    className="text-button danger"
                    loading={pending === "logout"}
                    disabled={busy}
                    onClick={() => void start(true)}
                  >
                    {translate("确认退出登录", "Confirm exit login")}
                  </UiButton>
                </>
              ) : (
                <>
                  {harness ? (
                    <details>
                      <summary>
                        <ChevronRight size={14} aria-hidden="true" />
                        {translate(
                          "已安装可选的 tui 配置？",
                          "Already installed the optional tui profile?",
                        )}
                      </summary>
                      <UiButton
                        className="secondary"
                        loading={pending === "login"}
                        disabled={busy || loggingIn}
                        onClick={() => void start()}
                      >
                        {translate("打开 TUI", "Open TUI")}
                      </UiButton>
                    </details>
                  ) : (
                    <UiButton
                      className="primary"
                      loading={pending === "login"}
                      disabled={busy || (loggingIn && !canRetry)}
                      onClick={() => void start()}
                    >
                      {pending !== "login" && <LogIn size={14} aria-hidden="true" />}
                      {loginLabel}
                    </UiButton>
                  )}
                  {auth.canLogout && (
                    <UiButton
                      className="text-button"
                      disabled={busy || loggingIn || status?.readiness === "login_required"}
                      onClick={() => setConfirmLogout(true)}
                    >
                      {translate("退出登录", "Quit Login")}
                    </UiButton>
                  )}
                  <RefreshButton
                    className="secondary provider-auth-refresh"
                    disabled={busy || loggingIn}
                    onRefresh={() => {
                      setResultHint(undefined);
                      return read();
                    }}
                  >
                    {harness
                      ? translate("重新检测", "Detect again")
                      : translate("检查登录", "Check login")}
                  </RefreshButton>
                </>
              )}
            </div>
            {pending === "login" && (
              <p role="status">{translate("正在启动登录命令…", "Starting login command...")}</p>
            )}
            {pending === "logout" && (
              <p role="status">{translate("正在启动退出命令…", "Starting exit command...")}</p>
            )}
            {pending === "check" && (
              <p role="status">{translate("正在检查登录状态…", "Checking login status...")}</p>
            )}
            {resultHint && <p role="status">{translate(...resultHint)}</p>}
            {statusDetail && !loggingIn && pending !== "check" && (
              <p role="status">{statusDetail}</p>
            )}
            {login && (
              <section
                className="provider-login"
                aria-label={translate("CLI 认证", "CLI Authentication")}
              >
                {loggingIn && pending !== "login" && (
                  <div className="provider-login-status">
                    <div>
                      <strong role="status">
                        {pending === "cancel"
                          ? translate("正在取消认证…", "Canceling Authentication…")
                          : login.signOut
                            ? translate("正在退出登录", "Exiting login")
                            : auth.interactive
                              ? translate("认证设置已启动", "Authentication settings started")
                              : translate("登录命令已启动", "Login command started")}
                      </strong>
                      {!login.signOut && pending !== "cancel" && (
                        <p>
                          {auth.interactive
                            ? translate(
                                "展开认证详情，按 CLI 提示继续。",
                                "Expands the authentication details and continues with the CLI hint.",
                              )
                            : translate(
                                "如果浏览器未打开，请展开认证详情查看链接或验证码。",
                                "If the browser is not open, expand the authentication details to view the link or code.",
                              )}
                        </p>
                      )}
                    </div>
                    <UiButton
                      className="text-button"
                      disabled={busy}
                      onClick={() => void dismissLogin(true)}
                    >
                      {translate("取消认证", "Cancel authentication")}
                    </UiButton>
                  </div>
                )}
                <details
                  ref={loginDetails}
                  open={detailsOpen}
                  onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
                >
                  <summary>
                    <ChevronRight size={14} aria-hidden="true" />
                    {translate("认证详情", "Authentication details")}
                  </summary>
                  {detailsOpen && (
                    <div
                      className="provider-login-terminal"
                      aria-label={translate("账号登录终端", "Account Login Terminal")}
                    >
                      {auth.menu && loggingIn && (
                        <div className="provider-login-menu">
                          <UiButton
                            className="secondary"
                            disabled={busy}
                            onClick={() =>
                              void call("terminal_write", {
                                id: login.id,
                                data: auth.menu + "\r",
                              }).catch((cause) => setError(errorText(cause)))
                            }
                          >
                            {translate("打开登录菜单", "Open Login Menu")}
                          </UiButton>
                        </div>
                      )}
                      <TerminalPane
                        key={login.id}
                        cwd={login.cwd}
                        terminalId={login.id}
                        sessionId={login.sessionId}
                        visible
                      />
                    </div>
                  )}
                </details>
              </section>
            )}
          </div>
        )}
        {error && <p role="alert">{typeof error === "string" ? error : translate(...error)}</p>}
        {hasInstances && auth && (
          <AccountQuota
            agentId={agent.id}
            instanceId={selected || undefined}
            disabled={busy || loggingIn}
          />
        )}
        {hasInstances && (
          <details className="provider-account-edit">
            <summary>
              <ChevronRight size={14} aria-hidden="true" />
              {translate("新增或编辑账号", "Add or edit an account")}
            </summary>
            <div className="provider-account-edit-content">
              <p>
                {translate(
                  "新增账号的登录信息单独保存。",
                  "Login information for newly added accounts is saved separately.",
                )}
              </p>
              <form
                className="provider-account-create"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!newName.trim() || busy || loggingIn) return;
                  const nextName = newName.trim();
                  void dismissLogin().then((closed) => {
                    if (!closed) return;
                    const id = uid();
                    const hub = useHub.getState();
                    hub.update({
                      providerInstances: [
                        ...(hub.providerInstances || []),
                        { id, agentId: agent.id, name: nextName, createdAt: Date.now() },
                      ],
                    });
                    setSelected(id);
                    setNewName("");
                  });
                }}
              >
                <UiInput
                  aria-label={translate("新账号名称", "New Account Name")}
                  placeholder={translate("例如：工作账号", "For example, working account number")}
                  value={newName}
                  maxLength={80}
                  disabled={busy || loggingIn}
                  onChange={(event) => setNewName(event.target.value)}
                />
                <UiButton className="secondary" disabled={!newName.trim() || busy || loggingIn}>
                  <Plus size={14} aria-hidden="true" />
                  {translate("新增账号", "Add new account")}
                </UiButton>
              </form>
              {instance && (
                <>
                  <form
                    className="provider-account-create"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!name.trim() || busy || loggingIn) return;
                      const hub = useHub.getState();
                      hub.update({
                        providerInstances: (hub.providerInstances || []).map((item) =>
                          item.id === instance.id ? { ...item, name: name.trim() } : item,
                        ),
                      });
                    }}
                  >
                    <UiInput
                      aria-label={translate("账号实例名称", "Name of account instance")}
                      value={name}
                      disabled={busy || loggingIn}
                      maxLength={80}
                      onChange={(event) => setName(event.target.value)}
                    />
                    <UiButton
                      className="secondary"
                      disabled={!name.trim() || name.trim() === instance.name || busy || loggingIn}
                    >
                      <Save size={14} aria-hidden="true" />
                      {translate("保存名称", "Save name")}
                    </UiButton>
                  </form>
                  <div className="provider-account-actions">
                    <UiButton
                      className="text-button danger"
                      disabled={busy || loggingIn}
                      onClick={() => {
                        const hub = useHub.getState();
                        if (
                          hub.sessions.some((session) =>
                            session.messages.some(
                              (message) =>
                                message.providerInstanceId === instance.id &&
                                ["thinking", "approval"].includes(message.status || ""),
                            ),
                          )
                        ) {
                          setError([
                            "该账号仍有任务执行中，请先停止任务再移除。",
                            "Stop this account’s running tasks before removing it.",
                          ]);
                          return;
                        }
                        void dismissLogin().then((closed) => {
                          if (!closed) return;
                          const current = useHub.getState();
                          current.update({
                            providerInstances: (current.providerInstances || []).filter(
                              (item) => item.id !== instance.id,
                            ),
                          });
                          clearAccountQuota(agent.id, instance.id);
                          setSelected("");
                          invalidateModelCatalogs();
                        });
                      }}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      {translate("移除实例", "Remove instance")}
                    </UiButton>
                    <p>
                      {translate(
                        "本机账号数据会保留，已有会话需重新选择账号。",
                        "This account number will be maintained and a new account will have to be selected if the session is already available.",
                      )}
                    </p>
                  </div>
                </>
              )}
            </div>
          </details>
        )}
      </div>
    </Modal>
  );
}
