import { A2aAgents } from "./A2aAgents";
import { LumoSettingsPanel } from "./LumoSettings";
import { saveRole } from "../lib/role-persistence";
import { VoiceSettingsPanel } from "./VoiceInput";
import { ShortcutSettings } from "./ShortcutSettings";
import { useShallow } from "zustand/react/shallow";
import { Empty } from "@lumo/ui";
import {
  Button as UiButton,
  Input as UiInput,
  Textarea as UiTextarea,
  MessageFeedback,
  Checkbox,
} from "@lumo/ui";
import { RichEditor } from "./RichEditor";
import { ModelPicker } from "./ModelPicker";
import { Avatar } from "./Avatar";
import { version as clientVersion } from "../../package.json";
import { rolePreset, ROLE_GROUPS } from "../lib/role-catalog";
import { ManagementSearch, matchesSearch } from "./ManagementSearch";
import { PluginIcon } from "./PluginIcon";
import { memo, useState, useEffect, useRef, lazy, Suspense } from "react";
const RoleRecords = lazy(() => import("./RoleRecords").then((m) => ({ default: m.RoleRecords })));
const MemorySettings = lazy(() =>
  import("./MemorySettings").then((m) => ({ default: m.MemorySettings })),
);
const NotificationSettings = lazy(() =>
  import("./NotificationSettings").then((m) => ({ default: m.NotificationSettings })),
);
const StorageSettings = lazy(() => import("./StorageSettings"));
const ConversationShareManager = lazy(() =>
  import("./ConversationShare").then((module) => ({ default: module.ConversationShareManager })),
);
import { AgentMark as SharedAgentMark } from "./AgentMark";
import {
  Check,
  Eye,
  EyeOff,
  Archive,
  BookOpen,
  Bell,
  BrainCircuit,
  HardDrive,
  Keyboard,
  Download,
  FileText,
  Layers3,
  Link2,
  Loader2,
  Plus,
  Plug,
  Puzzle,
  RefreshCw,
  Save,
  Settings2,
  Share2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";
import { useHub } from "../lib/store";
import { call, errorText, uid } from "../lib/bridge";
import { defaultA2aConnection } from "../lib/a2a";
import type { Agent, Profile, Role } from "../lib/types";
import { Companion } from "./Companion";
import { Select, SelectField } from "./Select";
import { KnowledgeLibrary } from "./KnowledgeLibrary";
import { RuleManagement } from "./RuleManagement";
import { Resources } from "./ResourceManagement";
import { AvatarPicker } from "./AvatarPicker";
import { Appearance } from "./Appearance";
import type { CompanionState } from "../lib/companion-motion";
import { AgentImport } from "./AgentImport";
import { DevicesSettings } from "./DevicesSettings";
import { PluginPermissions } from "./PluginPermissions";
import { permissionNames } from "../lib/plugin-permissions";
import { Marketplace } from "./Marketplace";
import { CliManager } from "./CliManager";
import { DevecoSetup } from "./DevecoSetup";
import { ProviderAccounts, ProviderInstancePicker } from "./ProviderAccounts";
import { supportsInstances } from "../lib/provider-instances";
import { PluginGuide } from "./PluginGuide";
import { ArchivedSessions } from "./ArchivedSessions";
import { ClientUpdateSettings } from "./ClientUpdates";
import { Modal } from "./Modal";
import { RoleExecutionSettings } from "./RoleExecutionSettings";
import { TeamConcurrencyDialog } from "./TeamConcurrencyDialog";
import { roleReadiness } from "../lib/role-mode";
import "../management-catalog.less";
import { settingsGroups, type SettingsTab, type SettingsTarget } from "../lib/settings-navigation";
export { Modal } from "./Modal";
export function Badge({
  children,
  tone = "neutral",
}: {
  children: React.ReactNode;
  tone?: string;
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}
const AgentMark = SharedAgentMark;

const settingsIcons = {
  lumo: Settings2,
  general: Settings2,
  shortcuts: Keyboard,
  notifications: Bell,
  updates: RefreshCw,
  storage: HardDrive,
  archive: Archive,
  shares: Share2,
  remote: Link2,
  agents: Sparkles,
  models: Layers3,
  roles: Users,
  memory: BrainCircuit,
  mcp: Plug,
  skill: Sparkles,
  rule: FileText,
  knowledge: FileText,
  plugins: Puzzle,
  import: Download,
};
export function SettingsPage({ toolsOnly = false }: { toolsOnly?: boolean }) {
  const archiveWorkspaceId = useHub((s) => s.archiveWorkspaceId);
  const request = useHub((s) => s.settingsTarget);
  const [target, setTarget] = useState<SettingsTarget | undefined>(request);
  const [tab, setTab] = useState<SettingsTab>(
    request?.tab || (toolsOnly ? "mcp" : archiveWorkspaceId ? "archive" : "general"),
  );
  useEffect(() => {
    if (!request) return;
    setTarget(request);
    setTab(request.tab);
    useHub.getState().update({ settingsTarget: undefined });
  }, [request]);
  useEffect(() => {
    if (archiveWorkspaceId) setTab("archive");
  }, [archiveWorkspaceId]);
  return (
    <div className="settings-layout">
      <nav className="settings-tabs" aria-label="设置分类">
        {settingsGroups
          .filter((group) => !toolsOnly || group.tools)
          .map((group) => (
            <div
              key={group.label}
              className="settings-nav-group"
              role="group"
              aria-label={group.label}
            >
              <div className="settings-nav-caption" aria-hidden="true">
                {group.label}
              </div>
              {group.tabs.map((t) => {
                const Icon = settingsIcons[t.id];
                return (
                  <UiButton
                    key={t.id}
                    className={tab === t.id ? "active" : ""}
                    aria-current={tab === t.id ? "page" : undefined}
                    onClick={() => {
                      setTab(t.id);
                      setTarget(undefined);
                      if (t.id !== "archive")
                        useHub.getState().update({ archiveWorkspaceId: undefined });
                    }}
                  >
                    <Icon size={16} />
                    {t.label}
                  </UiButton>
                );
              })}
            </div>
          ))}
        <UiButton
          className={`import-agent-entry ${tab === "import" ? "active" : ""}`}
          aria-current={tab === "import" ? "page" : undefined}
          onClick={() => setTab("import")}
        >
          <Download size={16} />从 Agent 导入
        </UiButton>
      </nav>
      <main
        className={`settings-content ${["roles", "skill", "mcp", "rule", "knowledge", "plugins", "agents", "models", "import", "shortcuts"].includes(tab) ? "management-catalog" : ""}`}
      >
        <div className="settings-page-body" key={tab}>
          {tab === "import" ? (
            <section className="agent-import-page">
              <Heading title="从 Agent 导入" description="导入历史会话与配置" />
              <AgentImport />
            </section>
          ) : tab === "updates" ? (
            <ClientUpdateSettings />
          ) : tab === "storage" ? (
            <Suspense fallback={<p role="status">正在加载存储空间…</p>}>
              <StorageSettings />
            </Suspense>
          ) : tab === "archive" ? (
            <ArchivedSessions />
          ) : tab === "shares" ? (
            <Suspense
              fallback={
                <section>
                  <Heading title="分享管理" />
                  <p role="status">正在加载分享…</p>
                </section>
              }
            >
              <ConversationShareManager />
            </Suspense>
          ) : tab === "remote" ? (
            <DevicesSettings target={target?.tab === "remote" ? target.itemId : undefined} />
          ) : tab === "lumo" ? (
            <LumoSettingsPanel />
          ) : tab === "general" ? (
            <General />
          ) : tab === "shortcuts" ? (
            <>
              <Heading title="键盘快捷键" description="查看命令或自定义常用操作的按键组合。" />
              <ShortcutSettings />
            </>
          ) : tab === "notifications" ? (
            <Suspense fallback={<p role="status">正在加载通知设置…</p>}>
              <NotificationSettings />
            </Suspense>
          ) : tab === "agents" ? (
            <Agents />
          ) : tab === "models" ? (
            <Models />
          ) : tab === "memory" ? (
            <Suspense
              fallback={
                <div className="memory-empty">
                  <Loader2 className="spin" />
                </div>
              }
            >
              <MemorySettings />
            </Suspense>
          ) : tab === "roles" ? (
            <Roles target={target} />
          ) : tab === "knowledge" ? (
            <KnowledgeLibrary target={target} />
          ) : tab === "plugins" ? (
            <Plugins target={target} />
          ) : tab === "rule" ? (
            <RuleManagement target={target} />
          ) : (
            <Resources key={tab} kind={tab} target={target} />
          )}
        </div>
      </main>
    </div>
  );
}
function Heading({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="settings-heading">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {children}
    </div>
  );
}
function General() {
  const s = useHub();
  const [state, setState] = useState<CompanionState>("idle");
  return (
    <>
      <Heading title="通用" />
      <Appearance />
      <section className="setting-section">
        <h2>桌面宠物</h2>
        <div className="pet-settings">
          <div className="pet-showcase">
            <Companion status={state} />
          </div>
          <div className="pet-controls">
            <Select
              label="预览Lumo状态"
              value={state}
              options={[
                { value: "idle", label: "陪伴" },
                { value: "thinking", label: "思考" },
                { value: "running", label: "执行任务" },
                { value: "queued", label: "排队等待" },
                { value: "paused", label: "暂停等待" },
                { value: "approval", label: "等待授权" },
                { value: "completed", label: "任务完成" },
                { value: "stopping", label: "停止中" },
                { value: "error", label: "执行异常" },
                { value: "cancelled", label: "已停止" },
              ]}
              onValueChange={(v) => setState(v as CompanionState)}
            />
            <UiButton className="primary" onClick={() => void s.setPetEnabled(!s.petEnabled)}>
              <Sparkles size={15} />
              {s.petEnabled ? "隐藏桌面 Lumo" : "显示桌面 Lumo"}
            </UiButton>
            <p className="form-hint">拖动调整位置 · 双击返回聊天</p>
          </div>
        </div>
      </section>
      <VoiceSettingsPanel />
      <section className="setting-section" aria-label="资源与帮助">
        <div className="setting-row">
          <div>
            <strong>本机资源目录</strong>
            <code className="resource-directory">{s.libraryRoot || "~/.lumo"}</code>
          </div>
          <UiButton
            className="secondary"
            onClick={() =>
              void navigator.clipboard
                .writeText(s.libraryRoot || "~/.lumo")
                .then(() => s.notify("资源目录已复制"))
                .catch((error) => s.notify(errorText(error)))
            }
          >
            复制路径
          </UiButton>
        </div>
        <div className="setting-row">
          <div>
            <strong>新手引导</strong>
          </div>
          <UiButton
            className="secondary"
            onClick={() => window.dispatchEvent(new CustomEvent("lumo:onboarding"))}
          >
            查看引导
          </UiButton>
        </div>
      </section>
      <p className="version">Lumo {clientVersion}</p>
    </>
  );
}
function Agents() {
  const [tab, setTab] = useState<"local" | "a2a">("local");
  const [installing, setInstalling] = useState<string>();
  const [editingA2a, setEditingA2a] = useState<Agent>();
  const hasA2aAgents = useHub((s) => s.agents.some((agent) => agent.protocol === "a2a"));
  const detecting = useHub((s) => s.detecting);
  const detect = useHub((s) => s.detect);
  const isLocal = tab === "local";
  return (
    <>
      <Heading title="Agents" />
      <div className="agent-management-toolbar">
        <div className="import-tabs" role="tablist" aria-label="Agent 类型">
          {(
            [
              ["local", "本地 Agent"],
              ["a2a", "A2A Agent"],
            ] as const
          ).map(([id, label]) => (
            <UiButton
              key={id}
              id={`agents-tab-${id}`}
              role="tab"
              aria-selected={tab === id}
              tabIndex={tab === id ? 0 : -1}
              aria-controls="agents-tab-panel"
              onClick={() => setTab(id)}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const next =
                  event.key === "Home"
                    ? "local"
                    : event.key === "End"
                      ? "a2a"
                      : id === "local"
                        ? "a2a"
                        : "local";
                setTab(next);
                document.getElementById(`agents-tab-${next}`)?.focus();
              }}
            >
              {label}
            </UiButton>
          ))}
        </div>
        <div className="agent-management-actions">
          {(isLocal || hasA2aAgents) && (
            <UiButton className="secondary" loading={detecting} onClick={() => void detect()}>
              <RefreshCw size={14} />
              {isLocal ? "重新检测" : "检测连接"}
            </UiButton>
          )}
          {isLocal ? (
            <UiButton className="primary" onClick={() => setInstalling("")}>
              <Download size={14} />
              安装管理
            </UiButton>
          ) : (
            <UiButton
              className="primary"
              onClick={() =>
                setEditingA2a({
                  id: uid(),
                  protocol: "a2a",
                  command: "",
                  args: [],
                  env: {},
                  name: "",
                  description: "",
                  color: "var(--accent)",
                  a2a: defaultA2aConnection,
                })
              }
            >
              <Plus size={14} />
              添加 A2A Agent
            </UiButton>
          )}
        </div>
      </div>
      <div id="agents-tab-panel" role="tabpanel" aria-labelledby={`agents-tab-${tab}`}>
        {isLocal ? (
          <LocalAgents onInstall={setInstalling} />
        ) : (
          <A2aAgents editing={editingA2a} onEdit={setEditingA2a} />
        )}
      </div>
      {installing !== undefined && (
        <CliManager initialAgent={installing} onClose={() => setInstalling(undefined)} />
      )}
    </>
  );
}

function LocalAgents({ onInstall }: { onInstall: (id: string) => void }) {
  const [accounts, setAccounts] = useState<Agent | null>(null);
  const [devecoSetup, setDevecoSetup] = useState<Agent>();
  const [query, setQuery] = useState("");
  const s = useHub(),
    [editing, setEditing] = useState<Agent | null>(null);
  const missingDesktop = s.detections.find(
    (d) => d.id === "zcode" && d.desktopBundle && !d.installed && matchesSearch(query, "ZCode"),
  );
  const installed = s.agents.filter(
    (a) => a.protocol !== "a2a" && s.detections.some((d) => d.id === a.id && d.installed),
  );
  return (
    <>
      <ManagementSearch value={query} onChange={setQuery} label="搜索 Agent" />
      <div className="settings-list">
        {missingDesktop && (
          <article className="setting-row">
            <div>
              <strong>ZCode</strong>
              <p>{missingDesktop.detail}</p>
            </div>
            <UiButton className="secondary" onClick={() => onInstall("zcode")}>
              安装独立 CLI
            </UiButton>
          </article>
        )}
        {installed
          .filter((a) => matchesSearch(query, a.name, a.command, a.description))
          .map((a) => {
            const d = s.detections.find((d) => d.id === a.id);
            return (
              <article className="setting-row" key={a.id}>
                <AgentMark agent={a} />
                <div>
                  <div className="agent-name-line">
                    <strong>{a.name}</strong>
                    <span className={`agent-readiness ${d?.readiness || "unknown"}`}>
                      <span>
                        {
                          {
                            ready: "已就绪",
                            login_required: a.protocol === "claude" ? "原生账号未登录" : "需要登录",
                            unknown: a.id === "deveco" ? "已安装" : "状态待确认",
                            unavailable: "需要修复",
                          }[d?.readiness || "unknown"]
                        }
                      </span>
                    </span>
                  </div>
                  <p className="agent-version" title={d?.version || d?.path || a.command}>
                    {d?.version || d?.path || a.command}
                  </p>
                  {d?.readiness !== "ready" && (
                    <p className={`agent-readiness ${d?.readiness || "unknown"}`}>
                      {d?.readiness === "login_required" && a.protocol === "claude"
                        ? "可选择已配置 API Key 的自定义模型直接运行；使用 Claude 原生模型时，请先运行 claude auth login。"
                        : d?.detail || "已检测到 CLI，首次任务时验证可用性。"}
                    </p>
                  )}
                </div>
                {d?.desktopBundle && a.id === "zcode" && (
                  <UiButton className="secondary" onClick={() => onInstall(a.id)}>
                    安装独立 CLI
                  </UiButton>
                )}
                {supportsInstances(a) && (
                  <UiButton className="secondary" onClick={() => setAccounts(a)}>
                    账号
                  </UiButton>
                )}
                {a.id === "deveco" && (
                  <UiButton className="secondary" onClick={() => setDevecoSetup(a)}>
                    使用设置
                  </UiButton>
                )}
                <UiButton className="secondary" onClick={() => setEditing(a)}>
                  配置
                </UiButton>
              </article>
            );
          })}
        {!missingDesktop &&
          !installed.filter((a) => matchesSearch(query, a.name, a.command, a.description)).length &&
          (s.detecting ? (
            <div className="empty-state" role="status">
              正在检测…
            </div>
          ) : (
            <Empty title={query ? "没有匹配的 Agent" : "尚未检测到已安装的 CLI"} size="compact" />
          ))}
      </div>
      <UiButton
        className="text-button"
        onClick={() =>
          setEditing({
            id: uid(),
            name: "",
            command: "",
            args: [],
            protocol: "acp",
            env: {},
            color: "#777777",
            description: "自定义 Agent",
          })
        }
      >
        <Plus size={15} />
        添加自定义 CLI
      </UiButton>
      <details className="supported-list">
        <summary>支持的 Agent CLI</summary>
        <p>
          {s.agents
            .filter((a) => a.protocol !== "a2a")
            .map((a) => a.name)
            .join(" · ")}
        </p>
        <p>
          Codex app-server、Claude stream-json、ZCode Protocol v1，以及支持 ACP 的 CLI。Pi
          通过独立安装的 pi-acp 入口连接。不同版本的 ACP 启动参数可在配置中调整。
        </p>
      </details>
      {editing && <AgentForm agent={editing} onClose={() => setEditing(null)} />}
      {devecoSetup && <DevecoSetup agent={devecoSetup} onClose={() => setDevecoSetup(undefined)} />}
      {accounts && (
        <ProviderAccounts agent={accounts} allowAccountSwitch onClose={() => setAccounts(null)} />
      )}
    </>
  );
}
function Models() {
  const [query, setQuery] = useState("");
  const s = useHub(),
    [editing, setEditing] = useState<Profile | null>(null),
    [testing, setTesting] = useState(""),
    [results, setResults] = useState<Record<string, string>>({});
  return (
    <>
      <Heading title="模型">
        <UiButton
          className="primary"
          onClick={() =>
            setEditing({
              id: uid(),
              name: "",
              protocol: "auto",
              baseUrl: "https://api.openai.com/v1",
              model: "",
              hasKey: false,
            })
          }
        >
          <Plus size={15} />
          添加模型
        </UiButton>
      </Heading>
      <ManagementSearch value={query} onChange={setQuery} label="搜索模型" />
      {matchesSearch(query, "Agent 原生配置 默认 CLI 登录 模型") && (
        <article className="setting-row">
          <ShieldCheck size={22} />
          <div>
            <strong>Agent 原生配置</strong>
            <p>沿用 CLI 登录与模型</p>
          </div>
          <Badge>默认</Badge>
        </article>
      )}
      {s.profiles
        .filter((p) => matchesSearch(query, p.name, p.model, p.baseUrl))
        .map((p) => (
          <article className="setting-row" key={p.id}>
            <Layers3 size={22} />
            <div>
              <strong>{p.name}</strong>
              <p>{p.model}</p>
              {results[p.id] && <p className="probe-result">{results[p.id]}</p>}
            </div>
            <UiButton
              loading={testing === p.id}
              className="secondary"
              disabled={testing === p.id}
              onClick={() => {
                setTesting(p.id);
                void call<{ models: string[] }>("probe_model", { profile: p })
                  .then(() =>
                    setResults((x) => ({
                      ...x,
                      [p.id]: "模型推理成功",
                    })),
                  )
                  .catch((e) => setResults((x) => ({ ...x, [p.id]: errorText(e) })))
                  .finally(() => setTesting(""));
              }}
            >
              {"测试推理"}
            </UiButton>
            <UiButton
              className="icon-button"
              title={`编辑模型 ${p.name}`}
              onClick={() => setEditing(p)}
            >
              <Settings2 size={16} />
            </UiButton>
          </article>
        ))}
      <details className="settings-help">
        <summary>接口兼容性</summary>
        <p className="form-hint">
          Codex 使用 Responses API；Claude Code 使用 Anthropic Messages；ACP 按 CLI
          支持的模型能力切换。
        </p>
      </details>
      {editing && <ModelForm profile={editing} onClose={() => setEditing(null)} />}
    </>
  );
}
export const Roles = memo(function Roles({ target }: { target?: SettingsTarget } = {}) {
  const [showConcurrency, setShowConcurrency] = useState(false);
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("");
  const [visibility, setVisibility] = useState("active");
  const [recordsRoleId, setRecordsRoleId] = useState(target?.itemId || "");
  const listPosition = useRef<{ scroll: number; roleId: string }>({
    scroll: 0,
    roleId: target?.itemId || "",
  });
  const s = useHub(
      useShallow((state) => ({
        roles: state.roles,
        agents: state.agents,
        detections: state.detections,
      })),
    ),
    [editing, setEditing] = useState<Role | null>(null);
  const runningByRole = useHub(
    useShallow((state) => {
      const counts = new Map<string, number>();
      for (const session of state.sessions)
        for (const task of session.teamRun?.tasks || [])
          if (task.status === "running")
            counts.set(task.roleId, (counts.get(task.roleId) || 0) + 1);
      return counts;
    }),
  );
  useEffect(() => {
    if (target?.itemId) {
      listPosition.current = { scroll: 0, roleId: target.itemId };
      setRecordsRoleId(target.itemId);
    }
  }, [target?.itemId]);
  const recordsRole = s.roles.find((role) => role.id === recordsRoleId);
  if (recordsRole)
    return (
      <>
        <Suspense fallback={<p role="status">正在加载角色记录…</p>}>
          <RoleRecords
            key={recordsRole.id}
            role={recordsRole}
            onEdit={() => setEditing(recordsRole)}
            onClose={() => {
              setRecordsRoleId("");
              requestAnimationFrame(() => {
                const button = document.querySelector<HTMLButtonElement>(
                  `[data-role-records-id="${CSS.escape(listPosition.current.roleId)}"]`,
                );
                button?.focus({ preventScroll: true });
                const content = button?.closest(".settings-content");
                if (content) content.scrollTop = listPosition.current.scroll;
              });
            }}
          />
        </Suspense>
        {editing && <RoleForm role={editing} onClose={() => setEditing(null)} />}
      </>
    );
  const filtered = s.roles.filter((r) => {
    const preset = rolePreset(r.id);
    return (
      (visibility === "all" || (visibility === "archived" ? !!r.archivedAt : !r.archivedAt)) &&
      (!group || (group === "custom" ? !preset : preset?.group === group)) &&
      matchesSearch(
        query,
        r.name,
        r.identity,
        preset?.summary,
        preset?.group,
        ...(preset?.skills || []),
        s.agents.find((a) => a.id === r.agentId)?.name,
      )
    );
  });
  return (
    <>
      <Heading title="团队角色">
        <UiButton className="secondary" onClick={() => setShowConcurrency(true)}>
          <Settings2 size={15} />
          并发设置
        </UiButton>
        <UiButton
          className="primary"
          onClick={() =>
            setEditing({
              id: uid(),
              name: "",
              agentId: s.detections.find((d) => d.installed)?.id || "",
              profileId: "",
              identity: "",
              color: "#777777",
            })
          }
        >
          <Plus size={15} />
          添加角色
        </UiButton>
      </Heading>
      {showConcurrency && <TeamConcurrencyDialog onClose={() => setShowConcurrency(false)} />}
      <div className="role-catalog-filters">
        <ManagementSearch value={query} onChange={setQuery} label="搜索角色、职责或技能" />
        <SelectField
          aria-label="角色分类"
          value={group}
          onChange={(event) => setGroup(event.target.value)}
        >
          <option value="">全部角色（{s.roles.length}）</option>
          {ROLE_GROUPS.map((category) => (
            <option key={category} value={category}>
              {category}
            </option>
          ))}
          <option value="custom">自定义角色</option>
        </SelectField>
        <SelectField
          aria-label="角色归档状态"
          value={visibility}
          onChange={(e) => setVisibility(e.target.value)}
        >
          <option value="active">当前角色</option>
          <option value="archived">已归档角色</option>
          <option value="all">全部角色</option>
        </SelectField>
      </div>
      {!filtered.length && (
        <Empty
          image={<Users />}
          size="compact"
          title="没有匹配的角色"
          description="试试其他职责关键词或切换分类。"
        >
          <UiButton
            className="secondary"
            onClick={() => {
              setQuery("");
              setGroup("");
            }}
          >
            清除筛选
          </UiButton>
        </Empty>
      )}
      <div className="role-catalog-list">
        {filtered.map((r) => (
          <article className="setting-row" key={r.id}>
            <Avatar avatar={r.avatar} name={r.name} size={32} />
            <div>
              <strong>{r.name}</strong>
              <p>
                {s.agents.find((a) => a.id === r.agentId)?.name} ·{" "}
                {rolePreset(r.id)?.summary || r.identity}
              </p>
              <small className="muted">
                {roleReadiness(r, s.detections)} · {runningByRole.get(r.id) || 0} 项执行中
              </small>
            </div>
            <UiButton
              className="secondary"
              data-role-records-id={r.id}
              aria-label={`查看 ${r.name} 的记录与资料`}
              onClick={(event) => {
                listPosition.current = {
                  roleId: r.id,
                  scroll: event.currentTarget.closest(".settings-content")?.scrollTop || 0,
                };
                setRecordsRoleId(r.id);
              }}
            >
              记录与资料
            </UiButton>
            <UiButton
              className="secondary"
              aria-label={`编辑 ${r.name}`}
              onClick={() => setEditing(r)}
            >
              编辑
            </UiButton>
          </article>
        ))}
      </div>
      {editing && <RoleForm role={editing} onClose={() => setEditing(null)} />}
    </>
  );
});
function Plugins({ target }: { target?: SettingsTarget }) {
  const [permissionPlugin, setPermissionPlugin] = useState("");
  const [query, setQuery] = useState("");
  const s = useHub();
  const [guide, setGuide] = useState(false);
  const [view, setView] = useState<"installed" | "market">("installed");
  useEffect(() => {
    setGuide(false);
    setView(target?.view || "installed");
    setQuery(target?.itemId || "");
  }, [target]);
  if (guide) return <PluginGuide onBack={() => setGuide(false)} />;
  return (
    <>
      <Heading title="插件">
        <div className="heading-actions">
          <UiButton className="secondary" onClick={() => setGuide(true)}>
            <BookOpen size={15} />
            开发文档
          </UiButton>
          <UiButton className="primary" onClick={() => void s.installPlugin()}>
            <Download size={15} />
            导入插件
          </UiButton>
        </div>
      </Heading>
      <div className="plugin-view-tabs" role="tablist" aria-label="插件来源">
        <UiButton
          role="tab"
          aria-selected={view === "installed"}
          onClick={() => setView("installed")}
        >
          已安装 <small>{s.plugins.length}</small>
        </UiButton>
        <UiButton role="tab" aria-selected={view === "market"} onClick={() => setView("market")}>
          插件市场
        </UiButton>
      </div>
      {view === "market" ? (
        <Marketplace
          onInstalled={(id) => {
            setView("installed");
            setPermissionPlugin(id);
          }}
        />
      ) : (
        <>
          <ManagementSearch value={query} onChange={setQuery} label="搜索已安装插件" />
          {s.plugins
            .filter((p) => matchesSearch(query, p.manifest.name, p.manifest.description, p.id))
            .map((p) => (
              <article className="setting-row" key={p.id}>
                <PluginIcon plugin={p} size={22} />
                <div>
                  <strong>
                    {p.manifest.name} <small>{p.manifest.version}</small>
                  </strong>
                  <p>{p.manifest.description}</p>
                  <p className="permission-list">
                    {[
                      p.manifest.contributes?.sidebar && "左侧页面",
                      p.manifest.contributes?.tool && "右侧工具",
                      !p.manifest.contributes?.sidebar && !p.manifest.contributes?.tool && "纯逻辑",
                      ...p.manifest.permissions.map(
                        (permission) => permissionNames[permission] || permission,
                      ),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <UiButton className="secondary" onClick={() => setPermissionPlugin(p.id)}>
                  <ShieldCheck size={14} />
                  {p.id === "lumo.skydive" ? "权限与设置" : "权限"}
                </UiButton>
                {p.enabled &&
                  p.manifest.panel &&
                  (p.manifest.contributes?.sidebar || p.manifest.contributes?.tool) && (
                    <UiButton
                      className="secondary"
                      onClick={() =>
                        s.update(
                          p.manifest.contributes?.sidebar
                            ? {
                                page: "plugin",
                                pluginId: p.id,
                                pluginSurface: "sidebar",
                                tool: null,
                              }
                            : {
                                page: "workbench",
                                pluginId: p.id,
                                pluginSurface: "tool",
                                tool: s.tool || "changes",
                              },
                        )
                      }
                    >
                      打开
                    </UiButton>
                  )}
                <UiButton
                  className={`toggle ${p.enabled ? "on" : ""}`}
                  aria-label={`${p.enabled ? "停用" : "启用"}插件 ${p.manifest.name}`}
                  onClick={() =>
                    p.enabled
                      ? s.update({
                          plugins: s.plugins.map((x) =>
                            x.id === p.id ? { ...x, enabled: false } : x,
                          ),
                        })
                      : setPermissionPlugin(p.id)
                  }
                >
                  <span />
                </UiButton>
                <UiButton
                  className="icon-button danger"
                  title="移除插件"
                  onClick={() =>
                    s.update({
                      plugins: s.plugins.filter((x) => x.id !== p.id),
                      pluginId: "",
                    })
                  }
                >
                  <Trash2 size={15} />
                </UiButton>
              </article>
            ))}
          {s.plugins.find((p) => p.id === permissionPlugin) && (
            <PluginPermissions
              plugin={s.plugins.find((p) => p.id === permissionPlugin)!}
              onClose={() => setPermissionPlugin("")}
              onChangeEnabled={(enabled) =>
                s.update({
                  plugins: s.plugins.map((p) =>
                    p.id === permissionPlugin ? { ...p, enabled } : p,
                  ),
                })
              }
            />
          )}
          {!s.plugins.length && (
            <Empty title="尚未安装插件" description="从插件市场添加你需要的工具。" />
          )}
        </>
      )}
    </>
  );
}
function AgentForm({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const s = useHub();
  const [form, setForm] = useState(agent);
  const [args, setArgs] = useState(JSON.stringify(agent.args));
  const [env, setEnv] = useState(JSON.stringify(agent.env, null, 2));
  const [error, setError] = useState("");
  return (
    <Modal title={agent.name ? `配置 ${agent.name}` : "接入一个 Agent"} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          try {
            const parsed = JSON.parse(args),
              environment = JSON.parse(env);
            if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string"))
              throw Error("启动参数需要字符串数组");
            if (
              !environment ||
              Array.isArray(environment) ||
              typeof environment !== "object" ||
              !Object.values(environment).every((v) => typeof v === "string")
            )
              throw Error("环境变量需要字符串键值对象");
            if (Object.keys(environment).some((k) => /key|token|secret|password/i.test(k)))
              throw Error("请在模型中心保存密钥，Agent 环境变量不接受凭据字段");
            s.update({
              agents: [
                ...s.agents.filter((a) => a.id !== form.id),
                { ...form, args: parsed, env: environment },
              ],
            });
            void s.detect();
            onClose();
          } catch (e) {
            setError(errorText(e));
          }
        }}
      >
        <AvatarPicker
          value={form.avatar}
          name={form.name || "Agent"}
          label="Agent 头像"
          onChange={(avatar) => setForm((v) => ({ ...v, avatar }))}
        />
        <label>
          显示名称
          <UiInput
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder="我的 Agent"
          />
        </label>
        <div className="form-row">
          <label>
            接入协议
            <SelectField
              value={form.protocol}
              onChange={(e) =>
                setForm({
                  ...form,
                  protocol: e.target.value as Agent["protocol"],
                })
              }
            >
              <option value="codex">Codex app-server</option>
              <option value="claude">Claude stream-json</option>
              <option value="acp">ACP</option>
              <option value="zcode">ZCode Protocol v1</option>
            </SelectField>
          </label>
        </div>
        <label>
          可执行命令
          <UiInput
            required
            value={form.command}
            placeholder="命令名或绝对路径"
            onChange={(e) => setForm({ ...form, command: e.target.value })}
          />
        </label>
        <label>
          启动参数（JSON 数组）
          <UiInput value={args} onChange={(e) => setArgs(e.target.value)} />
        </label>
        <label>
          环境变量（JSON 对象，不含密钥）
          <UiTextarea value={env} onChange={(e) => setEnv(e.target.value)} />
        </label>
        <p className="form-hint">Codex 和 Claude 的启动参数会自动补充。</p>
        {error && <MessageFeedback>{error}</MessageFeedback>}
        <div className="modal-actions">
          {s.agents.some((a) => a.id === agent.id) && (
            <UiButton
              type="button"
              className="danger text-button"
              onClick={() => {
                s.update({ agents: s.agents.filter((a) => a.id !== agent.id) });
                onClose();
              }}
            >
              移除
            </UiButton>
          )}
          <UiButton type="button" className="secondary" onClick={onClose}>
            取消
          </UiButton>
          <UiButton className="primary">
            <Save size={14} />
            保存配置
          </UiButton>
        </div>
      </form>
    </Modal>
  );
}
function ModelForm({ profile, onClose }: { profile: Profile; onClose: () => void }) {
  const s = useHub();
  const [form, setForm] = useState(profile);
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [keyLoading, setKeyLoading] = useState(profile.hasKey);
  useEffect(() => {
    let alive = true;
    if (profile.hasKey)
      void call<string>("load_model_key", { profileId: profile.id })
        .then((value) => {
          if (alive) setKey(value);
        })
        .catch(() => {
          if (alive) setError("已配置密钥，但读取失败，请重新打开或输入新密钥");
        })
        .finally(() => {
          if (alive) setKeyLoading(false);
        });
    return () => {
      alive = false;
    };
  }, [profile.id, profile.hasKey]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal title={profile.name ? "编辑模型配置" : "添加模型配置"} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void (async () => {
            setBusy(true);
            setError("");
            try {
              const url = new URL(form.baseUrl);
              if (!["https:", "http:"].includes(url.protocol)) throw Error("地址必须使用 HTTP(S)");
              if (!profile.hasKey && !key) throw Error("请填写 API Key");
              if (key) await call("save_model_key", { profileId: form.id, key });
              s.update({
                profiles: [
                  ...s.profiles.filter((p) => p.id !== form.id),
                  { ...form, hasKey: !!key || profile.hasKey },
                ],
              });
              await s.save();
              onClose();
            } catch (e) {
              setError(errorText(e));
            } finally {
              setBusy(false);
            }
          })();
        }}
      >
        <label>
          配置名称
          <UiInput
            required
            value={form.name}
            placeholder="例如：我的 OpenAI / 公司网关"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <details className="model-advanced">
          <summary>高级设置</summary>
          <label>
            供应商接口
            <SelectField
              value={form.protocol}
              onChange={(e) =>
                setForm({
                  ...form,
                  protocol: e.target.value as Profile["protocol"],
                })
              }
            >
              <option value="auto">自动识别（推荐）</option>
              <option value="responses">OpenAI Responses</option>
              <option value="anthropic">Anthropic Messages</option>
              <option value="openai">OpenAI Chat Completions</option>
            </SelectField>
          </label>
          <p className="form-hint">自动识别失败时再手动选择。</p>
        </details>
        <label>
          Base URL
          <UiInput
            required
            type="url"
            value={form.baseUrl}
            onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
          />
        </label>
        <label>
          模型 ID
          <UiInput
            required
            value={form.model}
            placeholder="填写供应商实际支持的模型 ID"
            onChange={(e) => setForm({ ...form, model: e.target.value })}
          />
        </label>
        <label>
          API Key
          <span className="secret-input">
            <UiInput
              aria-label="API Key"
              type={showKey ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              value={key}
              disabled={keyLoading}
              placeholder={keyLoading ? "正在读取已保存的密钥…" : "输入你的 API Key"}
              onChange={(e) => setKey(e.target.value)}
            />
            <UiButton
              type="button"
              className="icon-button"
              disabled={keyLoading || !key}
              aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
              aria-pressed={showKey}
              onClick={() => setShowKey((value) => !value)}
            >
              {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </UiButton>
          </span>
        </label>
        <p className="form-hint">
          <ShieldCheck size={13} />
          API Key 保存在本机，仅当前用户可读写。
        </p>
        {error && <MessageFeedback>{error}</MessageFeedback>}
        <div className="modal-actions">
          {s.profiles.some((p) => p.id === profile.id) && (
            <UiButton
              type="button"
              className="text-button danger"
              onClick={() =>
                void call("save_model_key", { profileId: profile.id, key: "" })
                  .then(() => {
                    s.update({
                      profiles: s.profiles.filter((p) => p.id !== profile.id),
                    });
                    onClose();
                  })
                  .catch((e) => setError(errorText(e)))
              }
            >
              删除配置与密钥
            </UiButton>
          )}
          <UiButton type="button" className="secondary" onClick={onClose}>
            取消
          </UiButton>
          <UiButton loading={busy} className="primary" disabled={busy || keyLoading}>
            <Save size={14} />
            保存配置
          </UiButton>
        </div>
      </form>
    </Modal>
  );
}
export function RoleForm({ role, onClose }: { role: Role; onClose: () => void }) {
  const s = useHub(
    useShallow((state) => ({
      roles: state.roles,
      agents: state.agents,
      detections: state.detections,
      resources: state.resources,
      update: state.update,
      notify: state.notify,
    })),
  );
  const [form, setForm] = useState(role);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const agent = s.agents.find((agent) => agent.id === form.agentId);
  async function persistRole(nextRole: Role) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await saveRole(nextRole);
      onClose();
    } catch (cause) {
      setError(`角色配置未保存，原配置已保留。${errorText(cause)}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={s.roles.some((r) => r.id === role.id) ? "编辑团队角色" : "创建一个团队角色"}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!form.identity.trim()) {
            s.notify("请填写角色身份与工作方式");
            return;
          }
          if (form.profileId && agent?.protocol === "acp") {
            s.notify("当前 Agent 不支持自定义模型接口，请选择 Agent 原生配置或切换 Agent。");
            return;
          }
          void persistRole(form);
        }}
      >
        <AvatarPicker
          value={form.avatar}
          name={form.name || "角色"}
          label="角色头像"
          onChange={(avatar) => setForm((v) => ({ ...v, avatar }))}
        />
        <label>
          角色名称
          <UiInput
            required
            value={form.name}
            placeholder="例如：设计师、测试专家"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <div className="form-row">
          <label>
            使用 Agent
            <SelectField
              aria-label="使用 Agent"
              value={form.agentId}
              onChange={(e) =>
                setForm({
                  ...form,
                  agentId: e.target.value,
                  profileId: "",
                  nativeModel: undefined,
                  reasoningEffort: undefined,
                  providerInstanceId: undefined,
                })
              }
            >
              {s.agents
                .filter((a) => s.detections.some((d) => d.id === a.id && d.installed))
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </SelectField>
          </label>
          {agent && (supportsInstances(agent) || form.providerInstanceId) && (
            <label>
              账号
              <ProviderInstancePicker
                agent={agent}
                value={form.providerInstanceId}
                disabled={false}
                onChange={(providerInstanceId) =>
                  setForm({
                    ...form,
                    providerInstanceId,
                    nativeModel: undefined,
                    reasoningEffort: undefined,
                  })
                }
              />
            </label>
          )}
        </div>
        <ModelPicker
          variant="form"
          agent={agent ? { ...agent, instanceId: form.providerInstanceId } : undefined}
          session={form}
          disabled={false}
          patch={(data) =>
            setForm((v) => ({
              ...v,
              ...("profileId" in data ? { profileId: data.profileId! } : {}),
              ...("nativeModel" in data ? { nativeModel: data.nativeModel } : {}),
              ...("reasoningEffort" in data ? { reasoningEffort: data.reasoningEffort } : {}),
            }))
          }
        />
        {agent?.protocol === "acp" && (
          <p className="form-hint">ACP 仅支持账号内模型；自定义接口请使用 Codex 或 Claude Code。</p>
        )}
        <label>
          预定义身份与工作方式
          <div className="schedule-rich-editor">
            <RichEditor
              label="角色身份与能力"
              submitOnEnter={false}
              value={form.identity}
              onChange={(identity, ids) =>
                setForm((v) => ({
                  ...v,
                  identity,
                  mentionIds: [...new Set([...(v.mentionIds || []), ...ids])],
                }))
              }
              onSubmit={() => {}}
              onFiles={() => s.notify("请通过 @ 引用 Skill、知识库或项目资源")}
              placeholder="说明适合的任务类型、复杂度、交付标准；@ 引用 Skill、知识库等能力…"
              resources={s.resources.map((r) => ({
                id: "resource:" + r.id,
                name: r.name,
                kind: r.kind,
                description: "引用 " + r.kind,
              }))}
              commands={[]}
            />
          </div>
          {!!form.mentionIds?.length && (
            <div className="schedule-references">
              {form.mentionIds.map((id) => (
                <span className="context-chip" key={id}>
                  {s.resources.find((r) => "resource:" + r.id === id)?.name || "资源已移除"}
                  <UiButton
                    type="button"
                    aria-label="移除角色资源引用"
                    onClick={() =>
                      setForm((v) => ({
                        ...v,
                        mentionIds: v.mentionIds?.filter((item) => item !== id),
                      }))
                    }
                  >
                    ×
                  </UiButton>
                </span>
              ))}
            </div>
          )}
        </label>
        <RoleExecutionSettings
          role={form}
          onChange={(execution) => setForm((value) => ({ ...value, execution }))}
        />
        <label className="role-execution-device">
          <Checkbox
            checked={!!form.automaticPaused}
            onChange={(event) =>
              setForm((value) => ({ ...value, automaticPaused: event.target.checked }))
            }
          />
          <span>
            暂停后续自动调用<small className="muted">保留明确 @ 指派；不停止当前执行。</small>
          </span>
        </label>
        <p className="form-hint">
          新协作和角色新任务使用新配置，当前团队保留原配置；撤销电脑立即限制后续派发。
        </p>
        {error && (
          <p className="form-hint" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          {s.roles.some((r) => r.id === role.id) && (
            <UiButton
              type="button"
              className="text-button danger"
              disabled={busy}
              onClick={() => {
                void persistRole({ ...role, archivedAt: role.archivedAt ? undefined : Date.now() });
              }}
            >
              {role.archivedAt ? "恢复角色" : "归档角色"}
            </UiButton>
          )}
          <UiButton type="button" className="secondary" disabled={busy} onClick={onClose}>
            取消
          </UiButton>
          <UiButton className="primary" loading={busy} disabled={busy}>
            <Check size={14} />
            保存角色
          </UiButton>
        </div>
      </form>
    </Modal>
  );
}
