import { t as translate } from "../lib/i18n";
import { agentStatusText } from "../lib/agent-status-text";
import { RefreshButton } from "./RefreshButton";
import { Empty } from "@lumo/ui";
import { Button as UiButton, Input as UiInput, MessageFeedback } from "@lumo/ui";
import { useEffect, useId, useState } from "react";
import { Check, Download, FileText, FolderOpen, Loader2, Plug, Sparkles } from "lucide-react";
import { useHub } from "../lib/store";
import { call, chooseDirectory, desktop, errorText } from "../lib/bridge";
import type { Resource } from "../lib/types";
import { Select } from "./Select";
import { AgentHistoryImport } from "./AgentHistoryImport";
type Item = {
  id: string;
  name: string;
  kind: string;
  source: string;
  description: string;
  enabled: boolean;
  alreadyImported: boolean;
};
type Preview = { directory: string; items: Item[]; warnings: string[] };
type Result = { imported: Resource[]; skipped: number; errors: string[] };
const labels: Record<string, string> = {
  get mcp() {
    return translate("MCP 工具", "MCP tool");
  },
  skill: "Skills",
  get rule() {
    return translate("规则", "Rules");
  },
  instruction: "AGENTS.md",
};
const categories = ["mcp", "skill", "rule", "instruction"] as const;
type Category = (typeof categories)[number];
const icons = {
  mcp: Plug,
  skill: Sparkles,
  rule: FileText,
  instruction: FileText,
};
const group = (item: Item) =>
  item.kind === "rule" && /^(AGENTS?(?:\.override)?|CLAUDE|GEMINI|QWEN)\.md$/i.test(item.name)
    ? "instruction"
    : item.kind;
const emptyLabels: Record<string, string> = {
  get mcp() {
    return translate(
      "未发现 MCP 配置，支持 config.toml、settings.json、mcp.json 等。",
      "No MCP configuration found; supports config.toml, settings.json, mcp.json, etc.",
    );
  },
  get skill() {
    return translate(
      "未发现 Skills，扫描 skills、共享 Skills 和 .system 内置目录。",
      "No Skills found, scan Skills, share Skills, and .system internal directories.",
    );
  },
  get rule() {
    return translate(
      "未发现规则，扫描 rules、instructions 和 .cursor/rules 等目录。",
      "No rules found; scan rules, instructions, and .cursor/rules directories.",
    );
  },
  get instruction() {
    return translate(
      "未发现 AGENTS.md、AGENT.md、CLAUDE.md 等工作指引，可选择包含这些文件的项目目录。",
      "No work guidelines found for AGENTS.md, AGENT.md, or CLAUDE.md; choose the project directory containing these files.",
    );
  },
};
export function AgentImport({
  onImported,
  initialAgentId = "",
  onOpenSession,
}: {
  onImported?: () => void;
  initialAgentId?: string;
  onOpenSession?: () => void;
}) {
  const [history, setHistory] = useState(false);
  return (
    <div>
      <div
        className="import-tabs"
        role="group"
        aria-label={translate("导入内容", "Import Contents")}
      >
        <UiButton aria-pressed={!history} onClick={() => setHistory(false)}>
          {translate("资源配置", "Allocation of resources")}
        </UiButton>
        <UiButton aria-pressed={history} onClick={() => setHistory(true)}>
          {translate("历史会话", "History Session")}
        </UiButton>
      </div>
      {history ? (
        <AgentHistoryImport
          onImported={onImported}
          initialAgentId={initialAgentId}
          onOpenSession={onOpenSession}
        />
      ) : (
        <ResourceImport onImported={onImported} initialAgentId={initialAgentId} />
      )}
    </div>
  );
}
function ResourceImport({
  onImported,
  initialAgentId,
}: {
  onImported?: () => void;
  initialAgentId: string;
}) {
  const hub = useHub();
  const agents = hub.agents.filter((a) => hub.detections.some((d) => d.id === a.id && d.installed));
  const [agentId, setAgentId] = useState(initialAgentId);
  const [directory, setDirectory] = useState<string>();
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Result>();
  const [revision, setRevision] = useState(0);
  const [category, setCategory] = useState<Category>("mcp");
  const tabsId = useId();
  const current = agents.find((a) => a.id === agentId) || agents[0];
  useEffect(() => {
    if (!current || !desktop) return;
    let alive = true;
    setLoading(true);
    setError("");
    setPreview(undefined);
    setResult(undefined);
    void call<Preview>("preview_agent_import", {
      agent: current,
      directory: directory || null,
    })
      .then((p) => {
        if (!alive) return;
        setPreview(p);
        setSelected(p.items.filter((i) => i.enabled && !i.alreadyImported).map((i) => i.id));
      })
      .catch((e) => {
        if (alive) setError(errorText(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [current?.id, directory, revision]);
  const items = preview?.items.filter((i) => group(i) === category) || [];
  const available = items.filter((i) => !i.alreadyImported);
  const allSelected = available.length > 0 && available.every((i) => selected.includes(i.id));
  const importSelected = async () => {
    if (!current) return;
    setImporting(true);
    setError("");
    try {
      const result = await call<Result>("import_agent_resources", {
        agent: current,
        directory: directory || null,
        ids: selected,
      });
      const latest = useHub.getState();
      latest.update({
        resources: [
          ...latest.resources.filter((r) => !result.imported.some((i) => i.id === r.id)),
          ...result.imported,
        ],
      });
      await useHub.getState().scan();
      await useHub.getState().save();
      setResult(result);
      setSelected([]);
      setPreview(
        (p) =>
          p && {
            ...p,
            items: p.items.map((i) => ({
              ...i,
              alreadyImported:
                i.alreadyImported ||
                (!result.errors.some((e) => e.startsWith(i.name + "：")) &&
                  selected.includes(i.id)),
            })),
          },
      );
      if (!result.errors.length) onImported?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setImporting(false);
    }
  };
  return (
    <div className="agent-import">
      <div className="import-source-row">
        <Select
          label={translate("导入来源 Agent", "Import from agent")}
          value={current?.id || ""}
          placeholder={
            hub.detecting
              ? translate("检测 Agent 中…", "Detecting Agent…")
              : translate("未检测到 Agent", "Not detected")
          }
          disabled={importing || !agents.length}
          options={agents.map((a) => ({ value: a.id, label: a.name }))}
          onValueChange={(id) => {
            setAgentId(id);
            setDirectory(undefined);
          }}
        />
        <UiButton
          className="secondary"
          disabled={importing || !current}
          onClick={() =>
            void chooseDirectory(
              translate(
                "选择 Agent 配置目录或项目目录",
                "Choose the Agent configuration directory or project directory.",
              ),
            )
              .then((path) => {
                if (path) setDirectory(path);
              })
              .catch((e) => setError(errorText(e)))
          }
        >
          <FolderOpen size={14} />
          {translate("选择目录", "Select Directory")}
        </UiButton>
        <RefreshButton
          title={translate("重新扫描配置", "Rescan Configuration")}
          loading={loading}
          disabled={importing || !current}
          onRefresh={() => setRevision((n) => n + 1)}
        />
      </div>
      {preview && (
        <p className="import-source-path" title={preview.directory}>
          {preview.directory.replace(/^\/Users\/[^/]+/, "~")}
        </p>
      )}
      {!current && (
        <Empty
          title={translate("暂无可导入的 Agent", "No Agent to import.")}
          description={
            desktop
              ? translate(
                  "安装并登录 Agent 后读取已有配置。",
                  "Install and log in the Agent to read existing configurations.",
                )
              : translate(
                  "请在桌面应用中导入本机配置。",
                  "Please import the local configuration in the desktop application.",
                )
          }
        >
          <UiButton
            className="secondary"
            disabled={hub.detecting}
            onClick={() => void hub.detect()}
          >
            {translate("检测本机 Agent", "Scanning local Agent")}
          </UiButton>
        </Empty>
      )}
      {loading && (
        <div className="import-empty" role="status">
          <Loader2 className="spin" size={22} />
          <span>{translate("读取已有配置…", "Read Existing Configuration...")}</span>
        </div>
      )}
      {preview && !loading && (
        <>
          <div
            className="import-tabs"
            role="tablist"
            aria-label={translate("配置类型", "Configure Type")}
          >
            {categories.map((kind, index) => {
              const Icon = icons[kind];
              const count = preview.items.filter((i) => group(i) === kind).length;
              return (
                <UiButton
                  key={kind}
                  type="button"
                  role="tab"
                  id={`${tabsId}-${kind}`}
                  aria-controls={`${tabsId}-panel`}
                  aria-selected={category === kind}
                  tabIndex={category === kind ? 0 : -1}
                  onClick={() => setCategory(kind)}
                  onKeyDown={(event) => {
                    const next =
                      event.key === "ArrowRight"
                        ? (index + 1) % categories.length
                        : event.key === "ArrowLeft"
                          ? (index + categories.length - 1) % categories.length
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? categories.length - 1
                              : -1;
                    if (next < 0) return;
                    event.preventDefault();
                    setCategory(categories[next]);
                    document.getElementById(`${tabsId}-${categories[next]}`)?.focus();
                  }}
                >
                  <Icon size={14} />
                  <span>{labels[kind]}</span>
                  <small>{count}</small>
                </UiButton>
              );
            })}
          </div>
          <div className="import-selection-bar">
            <span>
              {preview.items.length
                ? translate(
                    "共 {0} 项配置 · 已选 {1} 项",
                    "{0} Item Configuration. Selected {1} Item",
                    preview.items.length,
                    selected.length,
                  )
                : translate(
                    "此目录没有可导入的资源",
                    "This directory does not have an imported resource",
                  )}
            </span>
            {available.length > 0 && (
              <UiButton
                className="text-button"
                disabled={importing}
                onClick={() =>
                  setSelected(
                    allSelected
                      ? selected.filter((id) => !available.some((i) => i.id === id))
                      : [...new Set([...selected, ...available.map((i) => i.id)])],
                  )
                }
              >
                {allSelected
                  ? translate("取消选择此类", "Unselect this type")
                  : translate("全选此类", "Select all of them.")}
              </UiButton>
            )}
          </div>
          <div
            className="import-items"
            role="tabpanel"
            id={`${tabsId}-panel`}
            aria-labelledby={`${tabsId}-${category}`}
          >
            <section className="import-group" key={category}>
              {!items.length && <p className="import-group-empty">{emptyLabels[category]}</p>}
              {items.map((item) => (
                <label
                  className={`import-item ${item.alreadyImported ? "imported" : ""}`}
                  key={item.id}
                  title={item.source}
                >
                  <UiInput
                    type="checkbox"
                    checked={item.alreadyImported || selected.includes(item.id)}
                    disabled={importing || item.alreadyImported}
                    onChange={(e) =>
                      setSelected((ids) =>
                        e.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                      )
                    }
                  />
                  <span>
                    <strong>{item.name}</strong>
                    <small>{item.description}</small>
                  </span>
                  {item.alreadyImported ? (
                    <small className="import-tag">
                      <Check size={11} />
                      {translate("已导入", "Imported")}
                    </small>
                  ) : !item.enabled ? (
                    <small className="import-tag">
                      {translate("原配置已停用", "The original configuration was disabled")}
                    </small>
                  ) : null}
                </label>
              ))}
            </section>
          </div>
          {preview.warnings.length > 0 && (
            <div className="import-notices">
              {preview.warnings.map((w, i) => (
                <p key={i}>{w}</p>
              ))}
            </div>
          )}
        </>
      )}
      {error && <MessageFeedback>{agentStatusText(error)}</MessageFeedback>}
      {result && (
        <div role="status" className="import-result">
          <p>
            <Check size={14} />
            {translate("已导入 ", "Imported ")}
            {result.imported.length}
            {translate(" 项配置", " Item Configuration")}
            {result.skipped
              ? translate(
                  "，略过 {0} 项已有资源",
                  "Skip {0} items that already have resources.",
                  result.skipped,
                )
              : ""}
          </p>
          {result.errors.map((e, i) => (
            <MessageFeedback key={i}>{e}</MessageFeedback>
          ))}
        </div>
      )}
      <div className="import-footer">
        <small>
          {translate(
            "复制到 Lumo 资源库，保留 Skill 包内文件；已有 Agent 配置保持原样。",
            "Copy to Lumo resource library, retain files within the Skill package; keep existing Agent configurations unchanged.",
          )}
        </small>
        <UiButton
          loading={importing}
          className="primary"
          disabled={!selected.length || importing || loading}
          onClick={() => void importSelected()}
        >
          <Download size={14} />
          {translate("导入", "Import")}
          {selected.length
            ? translate(" {0} 项", " {0} item", selected.length)
            : translate("配置", "Configuring")}
        </UiButton>
      </div>
    </div>
  );
}
