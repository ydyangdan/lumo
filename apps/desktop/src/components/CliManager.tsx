import { RefreshButton } from "./RefreshButton";
import { Empty } from "@lumo/ui";
import { Button as UiButton, Input as UiInput, MessageFeedback } from "@lumo/ui";
import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Check, Download, ExternalLink, Loader2, Search, Trash2, X } from "lucide-react";

import { call, errorText, uid } from "../lib/bridge";
import { useHub } from "../lib/store";
import { Select } from "./Select";
import { InstallationProgress } from "./InstallationProgress";
import { DevecoSetup } from "./DevecoSetup";
import {
  preferredInstallMethod,
  supportsInstallMethod as supports,
} from "../lib/cli-install-methods";

type Method = {
  id: string;
  kind: string;
  label: string;
  systems: string[];
  architectures: string[];
  platformArchitectures?: Record<string, string[]>;
  notice?: string;
  vendorInstall?: { systems?: string[] };
  sourceRecipe?: string;
};
type Installer = { id: string; name: string; documentation: string; methods: Method[] };
type Catalog = {
  catalog: { checkedAt: string; agents: Installer[] };
  system: string;
  architecture: string;
};
type Installed = {
  agentId: string;
  methodId: string;
  managed: boolean;
  version: string;
  homebrew?: { owned: boolean };
  winget?: { owned: boolean };
};
type Discovered = { agentId: string; path: string };
type Inventory = { installations: Installed[]; discovered: Discovered[] };
type Plan = {
  agentId: string;
  methodId: string;
  action: string;
  digest: string;
  packages: Record<string, string>;
  dependencies: Record<string, string>;
  scriptHash?: string;
  nodeRuntime?: { version: string };
  blockers: string[];
  notice: string;
};
const systems = [
  { value: "macos", label: "macOS" },
  { value: "windows", label: "Windows" },
  { value: "linux", label: "Linux" },
];
const actions: Record<string, string> = { install: "安装", update: "更新", remove: "卸载" };

/** Shared lifecycle UI; only catalog IDs, platform selections and reviewed
 * digests cross IPC. CLI host permissions remain separate from plugin grants. */
export function CliManager({
  onClose,
  initialAgent,
}: {
  onClose: () => void;
  initialAgent?: string;
}) {
  const detections = useHub((s) => s.detections);
  const deveco = useHub((s) => s.agents.find((agent) => agent.id === "deveco"));
  const [setup, setSetup] = useState(false);
  const [catalog, setCatalog] = useState<Catalog>();
  const [installed, setInstalled] = useState<Installed[]>([]);
  const [discovered, setDiscovered] = useState<Discovered[]>([]);
  const [view, setView] = useState<"available" | "installed">("available");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const system = catalog?.system || "";
  const architecture = catalog?.architecture || "";
  const [method, setMethod] = useState("");
  const [plan, setPlan] = useState<Plan>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("load");
  const [taskId, setTaskId] = useState("");
  const [taskAgent, setTaskAgent] = useState("");
  const [taskDone, setTaskDone] = useState(false);
  const [taskOperation, setTaskOperation] = useState<"install" | "update">("install");
  const running = busy === "execute" || busy === "resume";
  const mounted = useRef(true);
  const request = useRef(0);
  const working = useRef(false);
  const refresh = async () => {
    const inventory = await call<Inventory>("cli_install_inventory", {
      agents: useHub.getState().agents,
    });
    if (mounted.current) {
      setInstalled(inventory.installations);
      setDiscovered(inventory.discovered);
    }
    return inventory;
  };
  useEffect(() => {
    mounted.current = true;
    void (async () => {
      try {
        const [value, inventory, tasks] = await Promise.all([
          call<Catalog>("cli_install_catalog"),
          call<Inventory>("cli_install_inventory", { agents: useHub.getState().agents }),
          call<Array<{ id: string; target: { kind: string; id: string }; phase: string }>>(
            "installation_tasks",
          ),
        ]);
        if (!mounted.current) return;
        setCatalog(value);
        setInstalled(inventory.installations);
        setDiscovered(inventory.discovered);
        const active = tasks.find(
          (t) =>
            t.target.kind === "cli" &&
            !["succeeded", "failed", "cancelled", "interrupted"].includes(t.phase),
        );
        if (active) {
          setTaskId(active.id);
          setTaskAgent(active.target.id);
          setSelected(active.target.id);
          setView(
            inventory.installations.some((item) => item.agentId === active.target.id) ||
              inventory.discovered.some((item) => item.agentId === active.target.id)
              ? "installed"
              : "available",
          );
          setMethod(
            preferredInstallMethod(
              value.catalog.agents.find((item) => item.id === active.target.id)?.methods || [],
              value.system,
              value.architecture,
              inventory.installations.find((item) => item.agentId === active.target.id)?.methodId,
            )?.id || "",
          );
          working.current = true;
          setBusy("resume");
        } else {
          const target = value.catalog.agents.find((item) => item.id === initialAgent);
          if (target) {
            const old = inventory.installations.find((item) => item.agentId === target.id);
            setView(
              old || inventory.discovered.some((item) => item.agentId === target.id)
                ? "installed"
                : "available",
            );
            setSelected(target.id);
            setQuery(target.name);
            setMethod(
              preferredInstallMethod(
                target.methods,
                value.system,
                value.architecture,
                old?.methodId,
              )?.id || "",
            );
          }
          setBusy("");
        }
      } catch (e) {
        if (mounted.current) {
          setError(errorText(e));
          setBusy("");
        }
      }
    })();
    return () => {
      mounted.current = false;
      request.current++;
    };
  }, [initialAgent]);
  const agent = catalog?.catalog.agents.find((a) => a.id === selected);
  const record = installed.find((a) => a.agentId === selected);
  const removable = record?.managed || record?.homebrew?.owned || record?.winget?.owned;
  const detection = detections.find((d) => d.id === selected && d.installed);
  const localPath = discovered.find((d) => d.agentId === selected)?.path || detection?.path;
  const hostSelected = system === catalog?.system && architecture === catalog?.architecture;
  const present = new Set([
    ...installed.map((a) => a.agentId),
    ...discovered.map((a) => a.agentId),
  ]);
  const shown =
    catalog?.catalog.agents.filter(
      (a) =>
        ((a.id === selected && a.id === taskAgent) ||
          (view === "available"
            ? !hostSelected || !present.has(a.id)
            : hostSelected && present.has(a.id))) &&
        a.name.toLowerCase().includes(query.trim().toLowerCase()),
    ) || [];
  useEffect(() => {
    if (
      selected &&
      selected !== taskAgent &&
      hostSelected &&
      (view === "available" ? present.has(selected) : !present.has(selected))
    ) {
      request.current++;
      setSelected("");
      setPlan(undefined);
    }
  }, [selected, taskAgent, hostSelected, view, installed, discovered]);
  const methods = agent?.methods.filter((m) => supports(m, system, architecture)) || [];
  const invalidate = () => {
    request.current++;
    setPlan(undefined);
    setError("");
    setTaskId("");
    setTaskAgent("");
    setTaskDone(false);
    if (!working.current) setBusy("");
  };
  const choose = (id: string) => {
    if (working.current) return;
    invalidate();
    setSelected(id);
    const item = catalog?.catalog.agents.find((a) => a.id === id);
    const old = installed.find((a) => a.agentId === id);
    setMethod(
      preferredInstallMethod(item?.methods || [], system, architecture, old?.methodId)?.id || "",
    );
  };
  const inspect = async (action: string) => {
    if (working.current) return;
    const current = ++request.current;
    setBusy("plan");
    setPlan(undefined);
    setError("");
    try {
      const value = await call<Plan>("cli_install_plan", {
        agentId: selected,
        methodId: method,
        action,
        system,
        architecture,
      });
      if (mounted.current && request.current === current) setPlan(value);
    } catch (e) {
      if (mounted.current && request.current === current) setError(errorText(e));
    } finally {
      if (mounted.current && request.current === current) setBusy("");
    }
  };
  const execute = async () => {
    if (!plan || working.current) return;
    working.current = true;
    const id = uid();
    setTaskId(id);
    setTaskAgent(plan.agentId);
    setTaskDone(false);
    setBusy("execute");
    setTaskOperation(plan.action === "update" ? "update" : "install");
    setError("");
    try {
      const result = await call<{ phase: string; detail: string }>("cli_install_execute", {
        taskId: id,
        agentId: plan.agentId,
        methodId: plan.methodId,
        action: plan.action,
        expectedDigest: plan.digest,
      });
      if (result.phase === "cancelled") return;
      if (result.phase !== "succeeded") throw new Error(result.detail);
      if (mounted.current) {
        setPlan(undefined);
        await refresh();
        setView(plan.action === "remove" ? "available" : "installed");
      }
      void useHub.getState().detect();
    } catch (e) {
      if (mounted.current) setError(errorText(e));
      // Admission can reject before a durable task is created (for example an
      // active login/query). Do not leave an endless preparing spinner for an
      // ID which the host confirms does not exist. Keep actual failed tasks
      // and uncertain transport failures available for progress/diagnostics.
      const receipt = await call<{ id: string } | null>("installation_task", { taskId: id }).catch(
        () => undefined,
      );
      if (mounted.current && receipt === null)
        setTaskId((current) => (current === id ? "" : current));
    } finally {
      working.current = false;
      if (mounted.current) setBusy("");
    }
  };
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-shade" />
        <Dialog.Content className="modal cli-manager" aria-describedby={undefined}>
          <header>
            <div>
              <Dialog.Title>Agent 安装管理</Dialog.Title>
            </div>
            <Dialog.Close className="icon-button" aria-label="关闭安装管理">
              <X size={18} />
            </Dialog.Close>
          </header>
          {!catalog && busy && (
            <div role="status">
              <Loader2 className="spin" size={18} />
              正在读取安装目录
            </div>
          )}
          {catalog && (
            <>
              <div className="cli-platforms" role="status">
                当前电脑：{systems.find((s) => s.value === catalog.system)?.label || catalog.system}{" "}
                ·{" "}
                {catalog.architecture === "aarch64"
                  ? "ARM 64"
                  : catalog.architecture === "x86_64"
                    ? "x64"
                    : catalog.architecture}
              </div>
              <div className="cli-inventory-tabs" role="group" aria-label="安装列表筛选">
                {(
                  [
                    ["available", "可安装"],
                    ["installed", "已安装"],
                  ] as const
                ).map(([value, label]) => (
                  <UiButton
                    key={value}
                    className={view === value ? "active" : ""}
                    aria-pressed={view === value}
                    disabled={running || (value === "installed" && !hostSelected)}
                    onClick={() => {
                      invalidate();
                      setView(value);
                      setSelected("");
                    }}
                  >
                    {label}
                  </UiButton>
                ))}
              </div>
              <label className="management-search">
                <Search size={15} />
                <UiInput
                  aria-label="搜索 Agent 安装列表"
                  placeholder="搜索 Agent"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <div className="cli-manager-body">
                <div className="cli-installer-list" aria-label="官方 Agent 列表">
                  {shown.map((a) => {
                    const old = installed.find((i) => i.agentId === a.id);
                    const supported = a.methods.some((m) => supports(m, system, architecture));
                    return (
                      <UiButton
                        key={a.id}
                        className={selected === a.id ? "active" : ""}
                        aria-pressed={selected === a.id}
                        disabled={running}
                        onClick={() => choose(a.id)}
                      >
                        <span>{a.name}</span>
                        <small>
                          {view === "installed" ? (
                            <>
                              <Check size={12} />
                              {old?.version ||
                                detections.find((d) => d.id === a.id)?.version ||
                                "本机已安装"}
                            </>
                          ) : supported ? (
                            "可安装"
                          ) : (
                            "所选环境不支持"
                          )}
                        </small>
                      </UiButton>
                    );
                  })}
                  {!shown.length && (
                    <Empty
                      size="compact"
                      title={
                        query.trim()
                          ? "没有匹配的 Agent"
                          : view === "installed"
                            ? "当前电脑暂无已安装的 Agent"
                            : "当前列表中的 Agent 均已安装"
                      }
                    />
                  )}
                </div>
                <section className="cli-install-detail">
                  {agent ? (
                    <>
                      <div className="cli-detail-heading">
                        <h3>{agent.name}</h3>
                        <UiButton
                          className="text-button"
                          onClick={() =>
                            void call("browser_external", { url: agent.documentation }).catch((e) =>
                              setError(errorText(e)),
                            )
                          }
                        >
                          <ExternalLink size={14} />
                          官方文档
                        </UiButton>
                      </div>
                      {record && (
                        <p className="cli-install-current">
                          {record.managed ? "Lumo 隔离安装" : "官方工具管理"} · {record.version}
                        </p>
                      )}
                      {view === "installed" && selected === deveco?.id && present.has(selected) && (
                        <div className="cli-install-actions">
                          <UiButton
                            className="secondary"
                            disabled={!!busy}
                            onClick={() => setSetup(true)}
                          >
                            使用设置
                          </UiButton>
                        </div>
                      )}
                      {view === "installed" && !record ? (
                        <>
                          <p className="cli-install-current">已在本机安装 · 由原安装方式维护</p>
                          {localPath && <code className="cli-external-path">{localPath}</code>}
                          <p className="cli-install-current">
                            如需更新或卸载，请使用原包管理器或官方文档。
                          </p>
                        </>
                      ) : (
                        <>
                          <div className="cli-method-action">
                            <Select
                              value={method}
                              label="官方安装方式"
                              disabled={!!busy}
                              options={methods.map((m) => ({ value: m.id, label: m.label }))}
                              onValueChange={(v) => {
                                invalidate();
                                setMethod(v);
                              }}
                            />
                            <UiButton
                              loading={busy === "plan"}
                              className="secondary"
                              disabled={!!busy || !method}
                              onClick={() => void inspect(record ? "update" : "install")}
                            >
                              <Download size={14} />
                              {record ? "检查更新计划" : "检查安装计划"}
                            </UiButton>
                          </div>
                          {!methods.length && <p>此系统和架构暂没有已适配的官方安装方式。</p>}
                          {removable && (
                            <div className="cli-install-actions">
                              <UiButton
                                className="secondary"
                                disabled={!!busy}
                                onClick={() => void inspect("remove")}
                              >
                                <Trash2 size={14} />
                                卸载
                              </UiButton>
                            </div>
                          )}
                          {record && !record.managed && (
                            <p className="cli-install-current">
                              {record.homebrew?.owned
                                ? "此包由 Lumo 通过 Homebrew 新安装，可在此更新或卸载；不自动移除依赖。"
                                : record.winget?.owned
                                  ? "此包由 Lumo 通过 WinGet 新安装，可在此更新或卸载；仅移除匹配归属的用户便携包。"
                                  : "此版本由官方安装器或系统包管理器维护，卸载请按官方文档操作。"}
                            </p>
                          )}
                          {(plan || (taskId && taskAgent === selected)) && (
                            <div
                              className="cli-install-review"
                              role="region"
                              aria-label="CLI 安装确认"
                            >
                              <strong>
                                {plan ? actions[plan.action] : "安装"} {agent.name}
                              </strong>
                              {plan && (
                                <>
                                  {Object.entries(plan.packages).map(([name, version]) => (
                                    <div className="cli-plan-package" key={name}>
                                      <span>{name === "sourceRevision" ? "源码提交" : name}</span>
                                      <code>{version}</code>
                                    </div>
                                  ))}
                                  {plan.nodeRuntime && (
                                    <p>
                                      将自动安装私有 Node.js {plan.nodeRuntime.version} 和
                                      npm，无需预装环境。
                                    </p>
                                  )}
                                  <details className="cli-plan-details">
                                    <summary>安装详情</summary>
                                    <p>{plan.notice}</p>
                                    {!!Object.keys(plan.dependencies).length && (
                                      <details>
                                        <summary>已检查的运行依赖</summary>
                                        {Object.entries(plan.dependencies).map(([name, path]) => (
                                          <p key={name} title={path}>
                                            {name}
                                            <code>{path}</code>
                                          </p>
                                        ))}
                                      </details>
                                    )}
                                    {plan.scriptHash && (
                                      <details>
                                        <summary>官方脚本校验</summary>
                                        <code>{plan.scriptHash}</code>
                                      </details>
                                    )}
                                  </details>
                                  {!!plan.blockers.length && (
                                    <ul className="cli-install-blockers">
                                      {plan.blockers.map((blocker) => (
                                        <li key={blocker}>{blocker}</li>
                                      ))}
                                    </ul>
                                  )}
                                  {(!taskId || taskDone) && (
                                    <UiButton
                                      className="primary"
                                      disabled={!!busy || !!plan.blockers.length}
                                      onClick={() => void execute()}
                                    >
                                      <Check size={14} />
                                      确认{actions[plan.action]}
                                    </UiButton>
                                  )}
                                </>
                              )}
                              {taskId && taskAgent === selected && (
                                <InstallationProgress
                                  key={taskId}
                                  taskId={taskId}
                                  inline
                                  operation={taskOperation}
                                  onComplete={() => {
                                    setTaskDone(true);
                                    if (busy === "resume") {
                                      working.current = false;
                                      setBusy("");
                                      void refresh()
                                        .then((inventory) => {
                                          if (mounted.current)
                                            setView(
                                              inventory.installations.some(
                                                (item) => item.agentId === selected,
                                              ) ||
                                                inventory.discovered.some(
                                                  (item) => item.agentId === selected,
                                                )
                                                ? "installed"
                                                : "available",
                                            );
                                        })
                                        .catch((e) => {
                                          if (mounted.current) setError(errorText(e));
                                        });
                                      void useHub.getState().detect();
                                    }
                                  }}
                                />
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </>
                  ) : (
                    <Empty size="compact" title="选择一个 Agent" />
                  )}
                </section>
              </div>
            </>
          )}
          {error && <MessageFeedback>{error}</MessageFeedback>}
          <footer>
            <RefreshButton
              className="text-button"
              disabled={!!busy}
              onRefresh={() => refresh().catch((e) => setError(errorText(e)))}
            >
              刷新安装状态
            </RefreshButton>
          </footer>
          {setup && deveco && <DevecoSetup agent={deveco} onClose={() => setSetup(false)} />}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
