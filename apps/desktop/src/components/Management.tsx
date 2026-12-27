import { t as translate, useLocale } from "../lib/i18n";
import { agentStatusText, agentVersionText } from "../lib/agent-status-text";
import { officialPluginMetadata } from "@lumo/i18n/official-plugins";
import { ModelProfileForm } from "./ModelProfileForm";
import { ModelRecommendations, modelProtocols, type ModelEndpoints } from "./ModelRecommendations";
import { A2aAgents, newA2aAgent } from "./A2aAgents";
import { LumoSettingsPanel } from "./LumoSettings";
import { saveRole } from "../lib/role-persistence";
import { DictationSettings } from "./VoiceInput";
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
import {
  roleDisplayName,
  roleGroupLabel,
  rolePreset,
  rolePresetSummary,
  ROLE_GROUPS,
} from "../lib/role-catalog";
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
import type { Agent, Profile, Role } from "../lib/types";
import { Companion } from "./Companion";
import { Select, SelectField } from "./Select";
import { KnowledgeLibrary } from "./KnowledgeLibrary";
import { RuleManagement } from "./RuleManagement";
import { Resources } from "./ResourceManagement";
import { AvatarPicker } from "./AvatarPicker";
import { Appearance } from "./Appearance";
import LanguageSetting from "./LanguageSetting";
import type { CompanionState } from "../lib/companion-motion";
import { AgentImport } from "./AgentImport";
import { DevicesSettings } from "./DevicesSettings";
import { PluginPermissions } from "./PluginPermissions";
import { permissionName } from "../lib/plugin-permissions";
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
  useLocale();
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
      <nav className="settings-tabs" aria-label={translate("设置分类", "Settings sections")}>
        {settingsGroups
          .filter((group) => !toolsOnly || group.tools)
          .map((group) => (
            <div
              key={group.tabs[0].id}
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
                    <span>{t.label}</span>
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
          <Download size={16} />
          {translate("从 Agent 导入", "Import from Agent")}
        </UiButton>
      </nav>
      <main
        className={`settings-content ${["roles", "skill", "mcp", "rule", "knowledge", "plugins", "agents", "models", "import", "shortcuts"].includes(tab) ? "management-catalog" : ""}`}
      >
        <div className="settings-page-body" key={tab}>
          {tab === "import" ? (
            <section className="agent-import-page">
              <Heading
                title={translate("从 Agent 导入", "Import from Agent")}
                description={translate(
                  "导入历史会话与配置",
                  "Importing history sessions and configurations",
                )}
              />
              <AgentImport />
            </section>
          ) : tab === "updates" ? (
            <ClientUpdateSettings />
          ) : tab === "storage" ? (
            <Suspense
              fallback={
                <p role="status">{translate("正在加载存储空间…", "Loading storage usage…")}</p>
              }
            >
              <StorageSettings />
            </Suspense>
          ) : tab === "archive" ? (
            <ArchivedSessions />
          ) : tab === "shares" ? (
            <Suspense
              fallback={
                <section className="share-settings-content">
                  <div className="settings-heading share-settings-heading">
                    <div>
                      <h1>{translate("分享管理", "Conversation Share Management")}</h1>
                    </div>
                  </div>
                  <div
                    className="panel-loading"
                    role="status"
                    aria-label={translate("正在读取分享…", "Loading shared links…")}
                  >
                    <Loader2 className="spin" size={22} aria-hidden="true" />
                  </div>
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
              <Heading
                title={translate("键盘快捷键", "Keyboard shortcuts")}
                description={translate(
                  "查看命令或自定义常用操作的按键组合。",
                  "Views a command or custom combination of keys that you customize.",
                )}
              />
              <ShortcutSettings />
            </>
          ) : tab === "notifications" ? (
            <Suspense
              fallback={
                <p role="status">
                  {translate("正在加载通知设置…", "Loading notification settings…")}
                </p>
              }
            >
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
      <Heading title={translate("通用", "General")} />
      <LanguageSetting />
      <Appearance />
      <section className="setting-section">
        <h2>{translate("桌面宠物", "Desktop pet")}</h2>
        <div className="pet-settings">
          <div className="pet-showcase">
            <Companion status={state} />
          </div>
          <div className="pet-controls">
            <Select
              label={translate("预览Lumo状态", "Preview Lumo's status")}
              value={state}
              options={[
                { value: "idle", label: translate("陪伴", "Idle") },
                { value: "thinking", label: translate("思考", "Thinking") },
                { value: "running", label: translate("执行任务", "Running task") },
                { value: "queued", label: translate("排队等待", "Queued") },
                { value: "paused", label: translate("暂停等待", "Paused") },
                { value: "approval", label: translate("等待授权", "Awaiting approval") },
                { value: "completed", label: translate("任务完成", "Task complete") },
                { value: "stopping", label: translate("停止中", "Stopping") },
                { value: "error", label: translate("执行异常", "Run failed") },
                { value: "cancelled", label: translate("已停止", "Stopped") },
              ]}
              onValueChange={(v) => setState(v as CompanionState)}
            />
            <UiButton className="primary" onClick={() => void s.setPetEnabled(!s.petEnabled)}>
              <Sparkles size={15} />
              {s.petEnabled
                ? translate("隐藏桌面 Lumo", "Hide desktop Lumo")
                : translate("显示桌面 Lumo", "Show desktop Lumo")}
            </UiButton>
            <p className="form-hint">
              {translate(
                "拖动调整位置 · 双击返回聊天",
                "Drag to move · Double-click to return to chat",
              )}
            </p>
          </div>
        </div>
      </section>
      <DictationSettings />
      <section
        className="setting-section"
        aria-label={translate("资源与帮助", "Resources and help")}
      >
        <div className="setting-row">
          <div>
            <strong>{translate("本机资源目录", "Local resource folder")}</strong>
            <code className="resource-directory">{s.libraryRoot || "~/.lumo"}</code>
          </div>
          <UiButton
            className="secondary"
            onClick={() =>
              void navigator.clipboard
                .writeText(s.libraryRoot || "~/.lumo")
                .then(() => s.notify(translate("资源目录已复制", "Resource folder copied")))
                .catch((error) => s.notify(errorText(error)))
            }
          >
            {translate("复制路径", "Copy path")}
          </UiButton>
        </div>
        <div className="setting-row">
          <div>
            <strong>{translate("开始使用 Lumo", "Get started with Lumo")}</strong>
          </div>
          <UiButton
            className="secondary"
            onClick={() => window.dispatchEvent(new CustomEvent("lumo:onboarding"))}
          >
            {translate("开始设置", "Start setup")}
          </UiButton>
          <UiButton
            className="secondary"
            onClick={() => window.dispatchEvent(new CustomEvent("lumo:feature-tour"))}
          >
            {translate("了解功能", "Explore features")}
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
        <div
          className="import-tabs"
          role="tablist"
          aria-label={translate("Agent 类型", "Agent type")}
        >
          {(
            [
              ["local", translate("本地 Agent", "Local Agent")],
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
              {isLocal
                ? translate("重新检测", "Recheck")
                : translate("检测连接", "Detection connection")}
            </UiButton>
          )}
          {isLocal ? (
            <UiButton className="primary" onClick={() => setInstalling("")}>
              <Download size={14} />
              {translate("安装管理", "Installation management")}
            </UiButton>
          ) : (
            <UiButton className="primary" onClick={() => setEditingA2a(newA2aAgent())}>
              <Plus size={14} />
              {translate("添加 A2A Agent", "Add A2A Agent")}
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
  const [query, setQuery] = useState("");
  const s = useHub(),
    [editing, setEditing] = useState<Agent | null>(null);
  const missingDesktop = s.agents.filter(
    (a) =>
      (a.id === "zcode" || a.id === "opencode" || a.id === "qwen") &&
      matchesSearch(query, a.name) &&
      s.detections.some((d) => d.id === a.id && d.desktopBundle && !d.installed),
  );
  const installed = s.agents.filter(
    (a) => a.protocol !== "a2a" && s.detections.some((d) => d.id === a.id && d.installed),
  );
  return (
    <>
      <ManagementSearch
        value={query}
        onChange={setQuery}
        label={translate("搜索 Agent", "Searching for Agent")}
      />
      <div className="settings-list">
        {missingDesktop.map((a) => (
          <article className="setting-row" key={a.id}>
            <div>
              <strong>{a.name}</strong>
              <p>
                {a.id === "opencode"
                  ? translate(
                      "OpenCode 桌面版的内置 ACP 未通过检查。请更新桌面版后重新检测，或安装独立 CLI。",
                      "OpenCode Desktop failed its ACP check. Update the app and scan again, or install the standalone CLI.",
                    )
                  : agentStatusText(s.detections.find((d) => d.id === a.id)?.detail)}
              </p>
            </div>
            <UiButton className="secondary" onClick={() => onInstall(a.id)}>
              {translate("安装独立 CLI", "Install standalone CLI")}
            </UiButton>
          </article>
        ))}
        {installed
          .filter((a) => matchesSearch(query, a.name, a.command, a.description))
          .map((a) => {
            const d = s.detections.find((d) => d.id === a.id);
            const desktopZcode = a.id === "zcode" && d?.desktopBundle;
            const desktopOpenCode = a.id === "opencode" && d?.desktopBundle;
            const version = d?.version
              ? agentVersionText(d.version, !!desktopZcode)
              : d?.path || a.command;
            const detail =
              d?.readiness === "login_required" && a.protocol === "claude"
                ? translate(
                    "可选择已配置 API Key 的自定义模型直接运行。使用 Claude 原生模型时，请从「账号」登录。",
                    'Select a custom model that has been configured for API Key to run directly. If using the Claude original model, log in from " account ".',
                  )
                : agentStatusText(d?.detail);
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
                            ready: translate("已就绪", "Ready"),
                            login_required: translate("CLI 账号未登录", "Not signed in"),
                            unknown:
                              a.id === "deveco"
                                ? translate("已安装", "Installed")
                                : translate("状态待确认", "Unverified"),
                            unavailable: translate("需要修复", "Needs attention"),
                          }[d?.readiness || "unknown"]
                        }
                      </span>
                    </span>
                  </div>
                  <p className="agent-version" title={version}>
                    {desktopOpenCode && translate("桌面版 · 内置 ACP ", "Desktop · Bundled ACP ")}
                    {version}
                  </p>
                  {desktopOpenCode && (
                    <p className="agent-readiness unknown">
                      {translate(
                        "已连接内置 ACP。请在 OpenCode 中确认模型和账号，首次对话将验证模型是否可用。",
                        "Bundled ACP connected. Check your model and account in OpenCode. The first chat verifies model access.",
                      )}
                    </p>
                  )}
                  {detail && d?.readiness !== "ready" && (
                    <p className={`agent-readiness ${d?.readiness || "unknown"}`}>{detail}</p>
                  )}
                </div>
                {desktopZcode ? (
                  <UiButton className="secondary" onClick={() => onInstall(a.id)}>
                    {translate("安装独立 CLI", "Install standalone CLI")}
                  </UiButton>
                ) : (
                  <UiButton className="secondary" onClick={() => setAccounts(a)}>
                    {a.id === "deveco"
                      ? translate("使用设置", "Use Settings")
                      : translate("账号", "Account")}
                  </UiButton>
                )}
                <UiButton className="secondary" onClick={() => setEditing(a)}>
                  {translate("配置", "Configuring")}
                </UiButton>
              </article>
            );
          })}
        {!missingDesktop.length &&
          !installed.filter((a) => matchesSearch(query, a.name, a.command, a.description)).length &&
          (s.detecting ? (
            <div className="empty-state" role="status">
              {translate("正在检测…", "Checking…")}
            </div>
          ) : (
            <Empty
              title={
                query
                  ? translate("没有匹配的 Agent", "No match, Agent.")
                  : translate("尚未检测到已安装的 CLI", "Installed CLI not detected")
              }
              size="compact"
            />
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
            description: translate("自定义 Agent", "Custom Agent"),
          })
        }
      >
        <Plus size={15} />
        {translate("添加自定义 CLI", "Add Custom CLI")}
      </UiButton>
      <details className="supported-list">
        <summary>{translate("支持的 Agent CLI", "Supported Agent CLI")}</summary>
        <p>
          {s.agents
            .filter((a) => a.protocol !== "a2a")
            .map((a) => a.name)
            .join(" · ")}
        </p>
        <p>
          {translate(
            "Codex app-server、Claude stream-json、ZCode Protocol v1，以及支持 ACP 的 CLI。Pi 通过独立安装的 pi-acp 入口连接。不同版本的 ACP 启动参数可在配置中调整。",
            "Codex app-server, Claude stream-json, ZCode Protocol v1, and CLI-supported ACP. Pi connects via the independent pi-acp entry. Different versions of ACP can be adjusted in the configuration.",
          )}
        </p>
      </details>
      {editing && <AgentForm agent={editing} onClose={() => setEditing(null)} />}
      {accounts &&
        (accounts.id === "deveco" ? (
          <DevecoSetup agent={accounts} onClose={() => setAccounts(null)} />
        ) : (
          <ProviderAccounts agent={accounts} allowAccountSwitch onClose={() => setAccounts(null)} />
        ))}
    </>
  );
}

function Models() {
  const [query, setQuery] = useState("");
  const s = useHub(),
    [editing, setEditing] = useState<{ profile: Profile; endpoints?: ModelEndpoints } | null>(null),
    [testing, setTesting] = useState(""),
    [results, setResults] = useState<Record<string, string>>({});
  function addModel(name = "", endpoints?: ModelEndpoints) {
    const protocol = modelProtocols.find((key) => endpoints?.[key]);
    setEditing({
      endpoints: protocol ? endpoints : undefined,
      profile: {
        id: uid(),
        name,
        protocol: protocol ?? "auto",
        baseUrl: protocol ? (endpoints?.[protocol] ?? "") : name ? "" : "https://api.openai.com/v1",
        model: "",
        hasKey: false,
      },
    });
  }
  return (
    <>
      <Heading title={translate("模型", "Model")}>
        <UiButton className="primary" onClick={() => addModel()}>
          <Plus size={15} />
          {translate("添加模型", "Add Model")}
        </UiButton>
      </Heading>
      {!query && <ModelRecommendations configure={addModel} />}
      <ManagementSearch
        value={query}
        onChange={setQuery}
        label={translate("搜索模型", "Search Models")}
      />
      {matchesSearch(
        query,
        translate(
          "Agent 原生配置 默认 CLI 登录 模型",
          "Agent Original Configuration Default CLI Login Model",
        ),
      ) && (
        <article className="setting-row">
          <ShieldCheck size={22} />
          <div>
            <strong>{translate("Agent 原生配置", "Agent Native Configuration")}</strong>
            <p>{translate("沿用 CLI 登录与模型", "Carry Over CLI Login and Model")}</p>
          </div>
          <Badge>{translate("默认", "Default")}</Badge>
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
                      [p.id]: translate("模型推理成功", "Model reasoning has been successful."),
                    })),
                  )
                  .catch((e) => setResults((x) => ({ ...x, [p.id]: errorText(e) })))
                  .finally(() => setTesting(""));
              }}
            >
              {translate("测试推理", "Test reasoning")}
            </UiButton>
            <UiButton
              className="icon-button"
              title={translate("编辑模型 {0}", "Edit Model {0}", p.name)}
              onClick={() => setEditing({ profile: p })}
            >
              <Settings2 size={16} />
            </UiButton>
          </article>
        ))}
      <details className="settings-help">
        <summary>{translate("接口兼容性", "Interface Compatibility")}</summary>
        <p className="form-hint">
          {translate(
            "Codex 使用 Responses API；Claude Code 使用 Anthropic Messages；ACP 按 CLI 支持的模型能力切换。",
            "Codex uses Responses API; Claude Code uses Anthropic Messages; ACP switches based on the model capabilities supported by the CLI.",
          )}
        </p>
      </details>
      {editing && <ModelProfileForm {...editing} onClose={() => setEditing(null)} />}
    </>
  );
}
export const Roles = memo(function Roles({ target }: { target?: SettingsTarget } = {}) {
  useLocale();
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
        <Suspense
          fallback={<p role="status">{translate("正在加载角色记录…", "Loading role records…")}</p>}
        >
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
        roleDisplayName(r, preset),
        r.identity,
        preset?.summary,
        preset?.group,
        preset && rolePresetSummary(preset),
        preset && roleGroupLabel(preset.group),
        ...(preset?.skills || []),
        s.agents.find((a) => a.id === r.agentId)?.name,
      )
    );
  });
  return (
    <>
      <Heading title={translate("团队角色", "Team roles")}>
        <UiButton className="secondary" onClick={() => setShowConcurrency(true)}>
          <Settings2 size={15} />
          {translate("并发设置", "Concurrency Settings")}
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
          {translate("添加角色", "Add Role")}
        </UiButton>
      </Heading>
      {showConcurrency && <TeamConcurrencyDialog onClose={() => setShowConcurrency(false)} />}
      <div className="role-catalog-filters">
        <ManagementSearch
          value={query}
          onChange={setQuery}
          label={translate("搜索角色、职责或技能", "Search Roles, Duties, or Skills")}
        />
        <SelectField
          aria-label={translate("角色分类", "Role Categories")}
          value={group}
          onChange={(event) => setGroup(event.target.value)}
        >
          <option value="">
            {translate("全部角色（{0}）", "All roles ({0})", s.roles.length)}
          </option>
          {ROLE_GROUPS.map((category) => (
            <option key={category} value={category}>
              {roleGroupLabel(category)}
            </option>
          ))}
          <option value="custom">{translate("自定义角色", "Custom Roles")}</option>
        </SelectField>
        <SelectField
          aria-label={translate("角色归档状态", "Role archiving status")}
          value={visibility}
          onChange={(e) => setVisibility(e.target.value)}
        >
          <option value="active">{translate("当前角色", "Current role")}</option>
          <option value="archived">{translate("已归档角色", "Archived roles")}</option>
          <option value="all">{translate("全部角色", "All roles")}</option>
        </SelectField>
      </div>
      {!filtered.length && (
        <Empty
          image={<Users />}
          size="compact"
          title={translate("没有匹配的角色", "No matching roles")}
          description={translate(
            "试试其他职责关键词或切换分类。",
            "Try other duty keywords or switch the category.",
          )}
        >
          <UiButton
            className="secondary"
            onClick={() => {
              setQuery("");
              setGroup("");
            }}
          >
            {translate("清除筛选", "Clear filter")}
          </UiButton>
        </Empty>
      )}
      <div className="role-catalog-list">
        {filtered.map((r) => {
          const preset = rolePreset(r.id);
          const name = roleDisplayName(r, preset);
          return (
            <article className="setting-row" key={r.id}>
              <Avatar avatar={r.avatar} name={name} size={32} />
              <div>
                <strong>{name}</strong>
                <p>
                  {s.agents.find((a) => a.id === r.agentId)?.name} ·{" "}
                  {preset ? rolePresetSummary(preset) : r.identity}
                </p>
                <small className="muted">
                  {roleReadiness(r, s.detections)} · {runningByRole.get(r.id) || 0}
                  {translate(" 项执行中", " running")}
                </small>
              </div>
              <UiButton
                className="secondary"
                data-role-records-id={r.id}
                aria-label={translate(
                  "查看 {0} 的记录与资料",
                  "View records and resources for {0}",
                  name,
                )}
                onClick={(event) => {
                  listPosition.current = {
                    roleId: r.id,
                    scroll: event.currentTarget.closest(".settings-content")?.scrollTop || 0,
                  };
                  setRecordsRoleId(r.id);
                }}
              >
                {translate("记录与资料", "Records and documents")}
              </UiButton>
              <UiButton
                className="secondary"
                aria-label={translate("编辑 {0}", "Edit {0}", name)}
                onClick={() => setEditing(r)}
              >
                {translate("编辑", "Edit")}
              </UiButton>
            </article>
          );
        })}
      </div>
      {editing && <RoleForm role={editing} onClose={() => setEditing(null)} />}
    </>
  );
});
function Plugins({ target }: { target?: SettingsTarget }) {
  const locale = useLocale();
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
      <Heading title={translate("插件", "Plugins")}>
        <div className="heading-actions">
          <UiButton className="secondary" onClick={() => setGuide(true)}>
            <BookOpen size={15} />
            {translate("开发文档", "Development documentation")}
          </UiButton>
          <UiButton
            className="primary"
            onClick={() =>
              void s.installPlugin().then((plugin) => {
                if (plugin?.id === "lumo.skydive") setPermissionPlugin(plugin.id);
              })
            }
          >
            <Download size={15} />
            {translate("导入插件", "Import plugins")}
          </UiButton>
        </div>
      </Heading>
      <div
        className="plugin-view-tabs"
        role="tablist"
        aria-label={translate("插件来源", "Plugin sources")}
      >
        <UiButton
          role="tab"
          aria-selected={view === "installed"}
          onClick={() => setView("installed")}
        >
          {translate("已安装 ", "Installed ")}
          <small>{s.plugins.length}</small>
        </UiButton>
        <UiButton role="tab" aria-selected={view === "market"} onClick={() => setView("market")}>
          {translate("插件市场", "Plugin market")}
        </UiButton>
      </div>
      {view === "market" ? (
        <Marketplace
          pluginId={target?.itemId}
          onInstalled={(id) => {
            setView("installed");
            setPermissionPlugin(id);
          }}
        />
      ) : (
        <>
          <ManagementSearch
            value={query}
            onChange={setQuery}
            label={translate("搜索已安装插件", "Search installed plugins")}
          />
          {s.plugins
            .map((p) => ({ p, copy: officialPluginMetadata(locale, p.id, p.manifest) }))
            .filter(({ p, copy }) =>
              matchesSearch(
                query,
                copy.name,
                copy.description,
                p.manifest.name,
                p.manifest.description,
                p.id,
              ),
            )
            .map(({ p, copy }) => (
              <article className="setting-row" key={p.id}>
                <PluginIcon plugin={p} size={22} />
                <div>
                  <strong>
                    {copy.name} <small>{p.manifest.version}</small>
                  </strong>
                  <p>{copy.description}</p>
                  <p className="permission-list">
                    {[
                      p.manifest.contributes?.sidebar && translate("左侧页面", "Sidebar page"),
                      p.manifest.contributes?.tool && translate("右侧工具", "Side tool"),
                      !p.manifest.contributes?.sidebar &&
                        !p.manifest.contributes?.tool &&
                        translate("纯逻辑", "Background only"),
                      ...p.manifest.permissions.map((permission) => permissionName(permission)),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <UiButton className="secondary" onClick={() => setPermissionPlugin(p.id)}>
                  <ShieldCheck size={14} />
                  {p.id === "lumo.skydive"
                    ? translate("权限与设置", "Permissions and settings")
                    : translate("权限", "Permissions")}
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
                      {translate("打开", "Open")}
                    </UiButton>
                  )}
                <UiButton
                  className={`toggle ${p.enabled ? "on" : ""}`}
                  aria-label={translate(
                    "{0}插件 {1}",
                    "{0} plugin {1}",
                    p.enabled ? translate("停用", "Disabled") : translate("启用", "Enable"),
                    copy.name,
                  )}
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
                  title={translate("移除插件", "Remove plugin")}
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
            <Empty
              title={translate("尚未安装插件", "Uninstalled plugins")}
              description={translate(
                "从插件市场添加你需要的工具。",
                "Add the tools you need from the plugin market.",
              )}
            />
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
    <Modal
      title={
        agent.name
          ? translate("配置 {0}", "Configure {0}", agent.name)
          : translate("接入一个 Agent", "Connect an agent")
      }
      onClose={onClose}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          try {
            const parsed = JSON.parse(args),
              environment = JSON.parse(env);
            if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string"))
              throw Error(
                translate("启动参数需要字符串数组", "Start parameters require string arrays"),
              );
            if (
              !environment ||
              Array.isArray(environment) ||
              typeof environment !== "object" ||
              !Object.values(environment).every((v) => typeof v === "string")
            )
              throw Error(
                translate(
                  "环境变量需要字符串键值对象",
                  "Management Environment variables need string key-value objects.",
                ),
              );
            if (Object.keys(environment).some((k) => /key|token|secret|password/i.test(k)))
              throw Error(
                translate(
                  "请在模型中心保存密钥，Agent 环境变量不接受凭据字段",
                  "Please save the key in the model centre. The Agent environment variable does not accept the supporting field",
                ),
              );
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
          label={translate("Agent 头像", "Agent avatar")}
          onChange={(avatar) => setForm((v) => ({ ...v, avatar }))}
        />
        <label>
          {translate("显示名称", "Display name")}
          <UiInput
            required
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder={translate("我的 Agent", "My Agents")}
          />
        </label>
        <div className="form-row">
          <label>
            {translate("接入协议", "Access protocol")}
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
          {translate("可执行命令", "Executable command")}
          <UiInput
            required
            value={form.command}
            placeholder={translate("命令名或绝对路径", "Command name or absolute path")}
            onChange={(e) => setForm({ ...form, command: e.target.value })}
          />
        </label>
        <label>
          {translate("启动参数（JSON 数组）", "Start parameters (JSON array)")}
          <UiInput value={args} onChange={(e) => setArgs(e.target.value)} />
        </label>
        <label>
          {translate(
            "环境变量（JSON 对象，不含密钥）",
            "Environment variables (JSON object, excluding keys)",
          )}
          <UiTextarea value={env} onChange={(e) => setEnv(e.target.value)} />
        </label>
        <p className="form-hint">
          {translate(
            "Codex 和 Claude 的启动参数会自动补充。",
            "Codex and Claude start parameters are automatically supplemented.",
          )}
        </p>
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
              {translate("移除", "Remove")}
            </UiButton>
          )}
          <UiButton type="button" className="secondary" onClick={onClose}>
            {translate("取消", "Cancel")}
          </UiButton>
          <UiButton className="primary">
            <Save size={14} />
            {translate("保存配置", "Save configuration")}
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
      setError(
        translate(
          "角色配置未保存，原配置已保留。{0}",
          "Role configuration not saved, original configuration retained. {0}",
          errorText(cause),
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={
        s.roles.some((r) => r.id === role.id)
          ? translate("编辑团队角色", "Edit team role")
          : translate("创建一个团队角色", "Create a team role")
      }
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!form.identity.trim()) {
            s.notify(
              translate(
                "请填写角色身份与工作方式",
                "Management Please fill in the role identity and working style.",
              ),
            );
            return;
          }
          if (form.profileId && agent?.protocol === "acp") {
            s.notify(
              translate(
                "当前 Agent 不支持自定义模型接口，请选择 Agent 原生配置或切换 Agent。",
                "The current Agent does not support custom model interfaces. Please select the Agent native configuration or switch to Agent.",
              ),
            );
            return;
          }
          void persistRole(form);
        }}
      >
        <AvatarPicker
          value={form.avatar}
          name={form.name || translate("角色", "Role")}
          label={translate("角色头像", "Role avatar")}
          onChange={(avatar) => setForm((v) => ({ ...v, avatar }))}
        />
        <label>
          {translate("角色名称", "Role name")}
          <UiInput
            required
            value={form.name}
            placeholder={translate("例如：设计师、测试专家", "For example: designer, test expert")}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <div className="form-row">
          <label>
            {translate("使用 Agent", "Use Agent")}
            <SelectField
              aria-label={translate("使用 Agent", "Use Agent")}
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
              {translate("账号", "Account")}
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
          <p className="form-hint">
            {translate(
              "ACP 仅支持账号内模型；自定义接口请使用 Codex 或 Claude Code。",
              "ACP only supports models within the account; for custom interfaces, use Codex or Claude Code.",
            )}
          </p>
        )}
        <label>
          {translate("预定义身份与工作方式", "Predefined identities and behaviors")}
          <div className="schedule-rich-editor">
            <RichEditor
              label={translate("角色身份与能力", "Role identities and capabilities")}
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
              onFiles={() =>
                s.notify(
                  translate(
                    "请通过 @ 引用 Skill、知识库或项目资源",
                    "Please go through @reference Skill, knowledge base or project resources",
                  ),
                )
              }
              placeholder={translate(
                "说明适合的任务类型、复杂度、交付标准；@ 引用 Skill、知识库等能力…",
                "Description of appropriate mission type, complexity, delivery criteria;@reference Skill, knowledge base, etc....",
              )}
              resources={s.resources.map((r) => ({
                id: "resource:" + r.id,
                name: r.name,
                kind: r.kind,
                description: translate("引用 ", "Cite ") + r.kind,
              }))}
              commands={[]}
            />
          </div>
          {!!form.mentionIds?.length && (
            <div className="schedule-references">
              {form.mentionIds.map((id) => (
                <span className="context-chip" key={id}>
                  {s.resources.find((r) => "resource:" + r.id === id)?.name ||
                    translate("资源已移除", "Resource Removed")}
                  <UiButton
                    type="button"
                    aria-label={translate("移除角色资源引用", "Remove role resource references")}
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
            {translate("暂停后续自动调用", "Pause subsequent auto-invocations")}
            <small className="muted">
              {translate(
                "保留明确 @ 指派；不停止当前执行。",
                "Keep explicit @ assignments; do not stop current execution.",
              )}
            </small>
          </span>
        </label>
        <p className="form-hint">
          {translate(
            "新协作和角色新任务使用新配置，当前团队保留原配置；撤销电脑立即限制后续派发。",
            "New collaborations and role tasks use new configurations, while the current team retains the original configurations; cancel execution immediately to restrict future dispatches.",
          )}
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
              {role.archivedAt
                ? translate("恢复角色", "Restoring roles")
                : translate("归档角色", "Archive Role")}
            </UiButton>
          )}
          <UiButton type="button" className="secondary" disabled={busy} onClick={onClose}>
            {translate("取消", "Cancel")}
          </UiButton>
          <UiButton className="primary" loading={busy} disabled={busy}>
            <Check size={14} />
            {translate("保存角色", "Save role")}
          </UiButton>
        </div>
      </form>
    </Modal>
  );
}
