import { getLocale, t as translate } from "../lib/i18n";
import { Button as UiButton } from "@lumo/ui";
import { ChevronRight, Gauge, Info, X } from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  refreshAccountQuota,
  refreshAccountQuotas,
  refreshStaleAccountQuota,
  supportsQuota,
  useQuotaReads,
  type QuotaAccount,
} from "../lib/account-quota";
import {
  formatUsageNumber,
  mostUsedQuotaWindow,
  quotaLevel,
  quotaRemaining,
  quotaWindows,
  summarizeUsage,
  usageTrend,
  type UsageRecord,
  type UsageTrendPoint,
} from "../lib/agent-usage";
import { agentDiscoveryLabel, initialAgentDiscovery } from "../lib/agent-detection";
import { agentSelection, rememberAgentSelection } from "../lib/agent-selection";
import {
  useComputerConnection,
  useComputerWorkspace,
  type ComputerSessionTarget,
} from "../lib/computer-workspace";
import { accountKey, supportsInstances } from "../lib/provider-instances";
import { errorText } from "../lib/bridge";
import { setSessionProviderAccount, useHub } from "../lib/store";
import type { Agent } from "../lib/types";
import { AgentMark } from "./AgentMark";
import { QuotaReadings } from "./AccountQuota";
import { Popover } from "./Popover";
import { ProviderAccounts, ProviderInstancePicker } from "./ProviderAccounts";
import { RefreshButton } from "./RefreshButton";
import { ToolIconButton } from "./Tooltip";
import "../agent-usage.less";

const cachePercent = () =>
  new Intl.NumberFormat(getLocale(), { style: "percent", maximumFractionDigits: 1 });
const trendDate = () =>
  new Intl.DateTimeFormat(getLocale(), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function UsageViewer({
  showCurrentAgent = true,
  remoteTarget,
}: {
  showCurrentAgent?: boolean;
  remoteTarget?: ComputerSessionTarget;
}) {
  const [open, setOpen] = useState(false);
  const [managedAccount, setManagedAccount] = useState<{ agent: Agent; instanceId?: string }>();
  const [now, setNow] = useState(Date.now);
  const remote = showCurrentAgent ? remoteTarget : undefined;
  const connection = useComputerConnection(remote?.deviceId || "");
  const snapshot = connection?.authorization === "revoked" ? undefined : connection?.snapshot;
  const remoteSummary = useComputerWorkspace((state) =>
    remote?.sessionId
      ? state.indexes[remote.deviceId]?.items.find((session) => session.id === remote.sessionId)
      : undefined,
  );
  const remoteSession =
    snapshot?.sessions.find((session) => session.id === remote?.sessionId) ||
    (connection?.authorization === "revoked" ? undefined : remoteSummary);
  const {
    agents,
    discovery,
    detections,
    instances,
    selectedAgentId,
    selectedInstanceId,
    profileId,
  } = useHub(
    useShallow((state) => {
      const selected =
        showCurrentAgent && !remote
          ? state.sessions.find((item) => item.id === state.activeSession)
          : undefined;
      return {
        agents: state.agents,
        discovery: initialAgentDiscovery(state),
        detections: state.detections,
        instances: state.providerInstances,
        selectedAgentId: selected?.agentId,
        selectedInstanceId: selected?.providerInstanceId,
        profileId: selected?.profileId,
      };
    }),
  );
  const switchableSessionId = useHub((state) => {
    if (!showCurrentAgent || remote) return undefined;
    const session = state.sessions.find((item) => item.id === state.activeSession);
    if (session && !session.profileId && session.mode !== "team" && session.kind !== "lumo")
      return session.id;
  });
  const defaultAgentId =
    showCurrentAgent && !remote && !selectedAgentId
      ? agents.find((agent) => detections.some((d) => d.id === agent.id && d.installed))?.id
      : undefined;
  const agentId = remote ? remoteSession?.agentId : selectedAgentId || defaultAgentId;
  const instanceId = remote ? remoteSession?.providerInstanceId : selectedInstanceId;
  const agent = agents.find((item) => item.id === agentId);
  const remoteAgent = snapshot?.agents.find((item) => item.id === agentId);
  const activeAgent = remoteAgent
    ? { ...agent, ...remoteAgent }
    : agent || (agentId ? { id: agentId, name: agentId } : undefined);
  const instance = (remote ? snapshot?.providerInstances : instances)?.find(
    (item) => item.id === instanceId && item.agentId === agentId,
  );
  const installed = detections.some((d) => d.id === agentId && d.installed);
  const activeKey = agentId && !remote ? accountKey(agentId, instanceId) : undefined;
  const canReadActive = !!(
    !remote &&
    agent &&
    installed &&
    supportsQuota(agent, instanceId) &&
    (!instanceId || instance) &&
    !profileId
  );
  const quota = useHub((state) => (activeKey ? state.agentQuotas?.[activeKey] : undefined));
  const read = useQuotaReads((state) => (activeKey ? state[activeKey] : undefined));
  const windows = canReadActive ? quotaWindows(quota) : [];
  const summary =
    quota?.ordinaryUsageAllowed === false ? undefined : mostUsedQuotaWindow(windows, now);
  const used = summary?.window.usedPercent;
  const hasCredits = quota?.limits?.some(
    ({ credits }) => credits?.unlimited || credits?.balance != null,
  );

  useEffect(() => {
    if (!canReadActive && !open) return;
    const refreshCurrent = () => {
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
      if (canReadActive && agentId) void refreshStaleAccountQuota({ agentId, instanceId });
    };
    refreshCurrent();
    const timer = window.setInterval(refreshCurrent, 60_000);
    window.addEventListener("focus", refreshCurrent);
    document.addEventListener("visibilitychange", refreshCurrent);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshCurrent);
      document.removeEventListener("visibilitychange", refreshCurrent);
    };
  }, [agentId, canReadActive, instanceId, open, quota?.updatedAt]);

  let status = translate("暂无额度数据", "No quota data available.");
  if (remote)
    status = translate("远程会话额度暂不可查看", "Remote session amount is not yet visible");
  else if (profileId)
    status = translate(
      "自定义模型配置的额度由服务商提供",
      "The amount of the custom model configuration is provided by the service provider",
    );
  else if (instanceId && !instance) status = translate("账号已移除", "Account removed");
  else if (!agent || !supportsQuota(agent, instanceId))
    status = translate("暂不支持查询订阅额度", "Subscription quota checks are unavailable");
  else if (!installed)
    status =
      agentDiscoveryLabel(discovery) ??
      translate("未检测到 CLI，暂无法查询额度", "CLI not detected, cannot query amount");
  else if (summary)
    status = `${summary.name} ${read?.error ? translate("上次剩余", "Tasks remaining from last round") : translate("剩余", "Remaining")} ${quotaRemaining(summary.window.usedPercent)}`;
  else if (read?.error) status = read.error;
  else if (read?.reading) status = translate("正在查询额度…", "Querying amount...");
  else if (quota?.ordinaryUsageAllowed === false)
    status = translate("订阅额度当前不可用", "Current subscription quota is unavailable");
  else if (windows.length) status = translate("额度待刷新", "Amount to be refreshed");
  else if (hasCredits) status = translate("查看账号点数", "View account points");
  else if (quota)
    status =
      quota.reason ||
      translate("当前账号未返回订阅额度", "Current account has not returned subscription quota.");
  const hint = activeAgent
    ? [
        activeAgent.name,
        instance?.name ||
          (!instanceId && !profileId ? translate("默认账号", "Default account") : undefined),
        status,
      ]
        .filter(Boolean)
        .join(" · ")
    : remote
      ? status
      : translate("用量统计", "Usage statistics");

  const refreshAccounts = (refresh?: typeof refreshStaleAccountQuota) => {
    const accounts = agents.flatMap((item) => {
      if (!detections.some((d) => d.id === item.id && d.installed) || !supportsQuota(item))
        return [];
      return [
        { agentId: item.id },
        ...(instances || [])
          .filter((entry) => entry.agentId === item.id && supportsQuota(item, entry.id))
          .map((entry) => ({ agentId: item.id, instanceId: entry.id })),
      ];
    });
    return refreshAccountQuotas(accounts, refresh);
  };

  return (
    <>
      <Popover
        label={translate("用量统计", "Usage statistics")}
        side="bottom"
        align="end"
        className="usage-overview-popover"
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            setNow(Date.now());
            void refreshAccounts(refreshStaleAccountQuota);
          }
        }}
        trigger={
          <UiButton
            type="button"
            className="icon-button usage-overview-trigger"
            title={hint}
            aria-label={translate("用量统计", "Usage statistics")}
            aria-description={hint === translate("用量统计", "Usage statistics") ? undefined : hint}
          >
            {activeAgent ? (
              <span
                className="usage-agent-ring"
                aria-hidden="true"
                data-state={
                  used !== undefined
                    ? "measured"
                    : canReadActive && read?.reading
                      ? "loading"
                      : "unavailable"
                }
                data-stale={!!read?.error || undefined}
                data-usage-level={quotaLevel(used)}
                style={
                  used === undefined
                    ? undefined
                    : ({ "--quota-percent": `${100 - used}%` } as CSSProperties)
                }
              >
                <AgentMark agent={activeAgent} size={13} />
              </span>
            ) : (
              <Gauge size={16} aria-hidden="true" />
            )}
          </UiButton>
        }
      >
        <UsageOverview
          activeAccount={!remote && agentId ? { agentId, instanceId } : undefined}
          usingProfile={!!profileId}
          remote={!!remote}
          now={now}
          switchableSessionId={switchableSessionId}
          onManage={(agent, instanceId) => {
            setOpen(false);
            setManagedAccount({ agent, instanceId });
          }}
          refreshAccounts={refreshAccounts}
        />
      </Popover>
      {managedAccount && (
        <ProviderAccounts
          key={managedAccount.agent.id}
          agent={managedAccount.agent}
          initialInstanceId={managedAccount.instanceId || ""}
          onClose={() => setManagedAccount(undefined)}
        />
      )}
    </>
  );
}

function UsageOverview({
  activeAccount,
  usingProfile,
  remote,
  now,
  switchableSessionId,
  onManage,
  refreshAccounts,
}: {
  activeAccount?: QuotaAccount;
  usingProfile: boolean;
  remote: boolean;
  now: number;
  switchableSessionId?: string;
  onManage: (agent: Agent, instanceId?: string) => void;
  refreshAccounts: () => Promise<void>;
}) {
  const state = useHub(
    useShallow((hub) => ({
      agents: hub.agents,
      discovery: initialAgentDiscovery(hub),
      detections: hub.detections,
      providerInstances: hub.providerInstances,
      usageRecords: hub.usageRecords,
    })),
  );
  const quotas = useHub((hub) => hub.agentQuotas);
  const reads = useQuotaReads();
  const rows = new Map<string, QuotaAccount & { records: UsageRecord[] }>();
  const include = (identity: QuotaAccount) => {
    const key = accountKey(identity.agentId, identity.instanceId);
    const existing = rows.get(key);
    if (existing) return existing;
    const row = { ...identity, records: [] as UsageRecord[] };
    rows.set(key, row);
    return row;
  };
  for (const record of Object.values(state.usageRecords || {})) {
    if (record.scope !== "context" && record.totalTokens !== undefined) {
      include({ agentId: record.agentId, instanceId: record.providerInstanceId }).records.push(
        record,
      );
    }
  }
  for (const detection of state.detections) {
    if (detection.installed && state.agents.some((agent) => agent.id === detection.id))
      include({ agentId: detection.id });
  }
  for (const instance of state.providerInstances || [])
    include({ agentId: instance.agentId, instanceId: instance.id });
  if (activeAccount) include(activeAccount);
  const activeKey = activeAccount && accountKey(activeAccount.agentId, activeAccount.instanceId);

  const accounts = [...rows]
    .map(([key, row]) => {
      const agent = state.agents.find((item) => item.id === row.agentId);
      const instance = state.providerInstances?.find(
        (item) => item.id === row.instanceId && item.agentId === row.agentId,
      );
      const detection = state.detections.find((item) => item.id === row.agentId);
      const supported = agent && supportsQuota(agent, row.instanceId);
      const canQuery = !!(supported && detection?.installed && (!row.instanceId || instance));
      const unavailable =
        row.instanceId && !instance
          ? translate("账号已移除", "Account removed")
          : !supported
            ? translate("暂不支持查询订阅额度", "Subscription quota checks are unavailable")
            : (agentDiscoveryLabel(state.discovery) ??
              translate("未检测到 CLI", "CLI not detected"));
      return {
        ...row,
        key,
        agent,
        canQuery,
        unavailable,
        agentName: agent?.name || row.agentId,
        accountName: row.instanceId
          ? instance?.name || translate("已移除账号", "Removed Account")
          : translate("默认账号", "Default account"),
      };
    })
    .sort(
      (a, b) =>
        Number(b.key === activeKey) - Number(a.key === activeKey) ||
        Number(b.canQuery) - Number(a.canQuery) ||
        a.agentName.localeCompare(b.agentName, getLocale()) ||
        Number(!!a.instanceId) - Number(!!b.instanceId) ||
        a.accountName.localeCompare(b.accountName, getLocale()),
    );
  const accountsByAgent = new Map<string, typeof accounts>();
  for (const account of accounts) {
    const group = accountsByAgent.get(account.agentId);
    if (group) group.push(account);
    else accountsByAgent.set(account.agentId, [account]);
  }
  const someQueryable = accounts.some((account) => account.canQuery);

  return (
    <>
      <header className="usage-overview-header">
        <div>
          <h2>{translate("订阅额度", "Subscription quota")}</h2>
          {remote && (
            <p>
              {translate(
                "以下为本机 Agent 账号的额度",
                "Below are the quotas for the local Agent accounts.",
              )}
            </p>
          )}
        </div>
        <div className="usage-overview-actions">
          {state.discovery === "failed" && (
            <RefreshButton
              className="text-button"
              aria-label={translate("重新检测 Agent", "Recheck agents")}
              onRefresh={() => useHub.getState().detect()}
            >
              {translate("重新检测", "Recheck")}
            </RefreshButton>
          )}
          {someQueryable && (
            <RefreshButton className="text-button" onRefresh={refreshAccounts}>
              {translate("刷新全部", "Refresh All")}
            </RefreshButton>
          )}
        </div>
      </header>
      <div
        className="usage-overview-scroll"
        role="region"
        aria-label={translate("各 Agent 订阅额度", "Quotas for each Agent subscription.")}
        tabIndex={0}
      >
        {accounts.length === 0 && (
          <p className="usage-empty">
            {translate("暂无 Agent 额度或用量记录", "No Agent quota or usage records.")}
          </p>
        )}
        {[...accountsByAgent].map(([agentId, group]) => {
          const [{ agent, agentName }] = group;
          const canSwitch =
            agent &&
            supportsInstances(agent) &&
            state.providerInstances?.some((item) => item.agentId === agentId);
          const sessionId = activeAccount?.agentId === agentId ? switchableSessionId : undefined;
          const groupRecords = group.flatMap((account) => account.records);
          const queryableAccounts = group.filter((account) => account.canQuery);
          return (
            <section key={agentId} className="usage-agent-group" aria-label={agentName}>
              <header className="usage-agent-heading">
                <AgentMark agent={agent || { id: agentId, name: agentName }} size={22} />
                <h3>{agentName}</h3>
                <div className="usage-agent-actions">
                  {canSwitch && (
                    <UsageAccountPicker
                      agent={agent}
                      sessionId={sessionId}
                      sessionInstanceId={activeAccount?.instanceId}
                      onManage={onManage}
                    />
                  )}
                  {groupRecords.length > 0 && (
                    <UsageDetails name={agentName} records={groupRecords} />
                  )}
                  {queryableAccounts.length > 0 && (
                    <RefreshButton
                      title={translate("刷新 {0} 额度", "Refresh {0}", agentName)}
                      loading={queryableAccounts.some((account) => reads[account.key]?.reading)}
                      onRefresh={() =>
                        refreshAccountQuotas(
                          queryableAccounts.map(({ agentId, instanceId }) => ({
                            agentId,
                            instanceId,
                          })),
                          refreshAccountQuota,
                        )
                      }
                    />
                  )}
                </div>
              </header>
              {group.map(({ key, accountName, canQuery, unavailable }) => {
                return (
                  <article
                    key={key}
                    className="usage-overview-row"
                    aria-label={`${agentName} · ${accountName}`}
                  >
                    <div className="usage-overview-row-heading">
                      <span title={accountName}>{accountName}</span>
                      {key === activeKey && !usingProfile && (
                        <b className="usage-current-account">{translate("当前", "This device")}</b>
                      )}
                    </div>
                    {canQuery ? (
                      <QuotaReadings quota={quotas?.[key]} read={reads[key]} now={now} />
                    ) : (
                      <p>{unavailable}</p>
                    )}
                  </article>
                );
              })}
            </section>
          );
        })}
      </div>
    </>
  );
}

function UsageAccountPicker({
  agent,
  sessionId,
  sessionInstanceId,
  onManage,
}: {
  agent: Agent;
  sessionId?: string;
  sessionInstanceId?: string;
  onManage: (agent: Agent, instanceId?: string) => void;
}) {
  const [preferredInstanceId, setPreferredInstanceId] = useState(
    () => agentSelection(agent.id).providerInstanceId,
  );
  const instanceId = sessionId ? sessionInstanceId : preferredInstanceId;
  return (
    <ProviderInstancePicker
      agent={agent}
      value={instanceId}
      label={translate("切换 {0} 账号", "Toggle account {0}", agent.name)}
      className="usage-account-picker"
      disabled={false}
      onManage={() => onManage(agent, instanceId)}
      onChange={(next) => {
        try {
          if (sessionId) setSessionProviderAccount(sessionId, agent.id, next);
          else {
            if (next === preferredInstanceId) return;
            rememberAgentSelection({
              ...agentSelection(agent.id),
              agentId: agent.id,
              providerInstanceId: next,
              nativeModel: undefined,
              reasoningEffort: undefined,
            });
            useHub
              .getState()
              .notify(
                translate(
                  "已更新 {0} 新会话使用的账号",
                  "{0} new accounts using the session have been updated.",
                  agent.name,
                ),
              );
          }
          setPreferredInstanceId(next);
        } catch (cause) {
          useHub.getState().notify(errorText(cause));
        }
      }}
    />
  );
}

function UsageDetails({ name, records }: { name: string; records: UsageRecord[] }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      label={translate("{0} 用量明细", "Usage details for {0}", name)}
      className="usage-metrics-popover"
      side="bottom"
      sideOffset={6}
      align="end"
      showArrow
      open={open}
      onOpenChange={setOpen}
      trigger={
        <UiButton className="text-button usage-details-trigger">
          {translate("用量明细 ", "Use the volume details. ")}
          <ChevronRight size={12} aria-hidden="true" />
        </UiButton>
      }
    >
      <header className="usage-overview-header">
        <div>
          <h2>{translate("用量明细", "Use the volume details.")}</h2>
          <p>{name}</p>
        </div>
        <UiButton
          className="icon-button"
          aria-label={translate("关闭用量明细", "Close Use Details")}
          onClick={() => setOpen(false)}
        >
          <X size={16} />
        </UiButton>
      </header>
      <UsageMetrics records={records} />
    </Popover>
  );
}

function UsageMetrics({ records }: { records: UsageRecord[] }) {
  const profiles = useHub((state) => state.profiles);
  const total = summarizeUsage(records);
  const trend = usageTrend(records);
  const cache = total.cache;
  return (
    <div className="usage-metrics">
      <UsageMetric
        label={translate("累计 Token", "Total tokens")}
        value={total.known ? total.total : undefined}
        detail={
          total.cost === undefined
            ? undefined
            : translate("已报告费用 ${0}", "Reported cost $ {0}", total.cost.toFixed(4))
        }
        trend={<UsageSparkline points={trend} kind="tokens" />}
      />
      <UsageMetric
        label={translate("输入（含缓存）", "Input (including cached tokens)")}
        value={total.known ? total.input : undefined}
      />
      <UsageMetric
        label={translate("输出（含推理）", "Output (including reasoning)")}
        value={total.known ? total.output : undefined}
      />
      <div className="usage-metric">
        <div className="usage-metric-label">
          <small>{translate("缓存命中率", "Cache Hit Rate")}</small>
          <ToolIconButton
            className="icon-button usage-cache-info"
            tooltip={translate("缓存命中率说明", "About cache hit rates")}
            tooltipSide="top"
            tooltipOpenOnClick
            tooltipContent={
              <>
                {cache
                  ? translate(
                      "读取 {0} / {1} Token",
                      "Reading {0} / {1} Token",
                      cache.read.toLocaleString(getLocale()),
                      cache.input.toLocaleString(getLocale()),
                    )
                  : translate("未报告缓存", "Unreported Cache")}
                {cache && cache.input < total.input && (
                  <div>
                    {translate(
                      "仅含已报告缓存的输入",
                      "Includes only inputs with a reported cache count",
                    )}
                  </div>
                )}
              </>
            }
          >
            <Info size={13} aria-hidden="true" />
          </ToolIconButton>
        </div>
        <div className="usage-metric-main">
          <strong>{cache ? cachePercent().format(cache.ratio) : "—"}</strong>
          <UsageSparkline points={trend} kind="cacheRatio" />
        </div>
      </div>
      {cache && total.cacheByProfile.length > 1 && (
        <div className="usage-cache-profiles">
          <h4>{translate("各模型配置的缓存命中率", "Cache hit rate by model configuration")}</h4>
          {total.cacheByProfile.map(({ profileId, read, input, total: all }) => (
            <div key={profileId}>
              <span>
                {profileId
                  ? profiles.find((profile) => profile.id === profileId)?.name ||
                    translate("已移除的配置", "Removed configuration")
                  : translate("CLI 默认配置", "CLI default configuration")}
              </span>
              <span>
                {input
                  ? `${cachePercent().format(read / input)} · ${formatUsageNumber(read)} / ${formatUsageNumber(input)}${input < all ? translate("（部分输入）", " (partial input)") : ""}`
                  : translate("未报告缓存读取量", "Cache reads were not reported")}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function UsageMetric({
  label,
  value,
  detail,
  trend,
}: {
  label: string;
  value?: number;
  detail?: string;
  trend?: ReactNode;
}) {
  const full =
    value === undefined
      ? translate("暂无任务返回的 Token 用量", "No token usage reported")
      : `${value.toLocaleString(getLocale())} Token`;
  return (
    <div className="usage-metric">
      <small>{label}</small>
      <div className="usage-metric-main">
        <strong title={full} aria-label={`${label} ${full}`} data-selectable="true">
          {value === undefined ? "—" : formatUsageNumber(value)}
        </strong>
        {trend}
      </div>
      {detail && <span className="usage-metric-detail">{detail}</span>}
    </div>
  );
}

function UsageSparkline({
  points,
  kind,
}: {
  points: UsageTrendPoint[];
  kind: "tokens" | "cacheRatio";
}) {
  const values = points.map((point) => point[kind]);
  const measured = values.filter((value): value is number => value !== undefined);
  if (!measured.length) return <span className="usage-sparkline-empty" aria-hidden="true" />;
  const width = 72;
  const height = 30;
  const padding = 3;
  const max = kind === "cacheRatio" ? 1 : Math.max(...measured, 1);
  const coordinates = values.map((value, index) =>
    value === undefined
      ? undefined
      : {
          x:
            values.length === 1
              ? width / 2
              : padding + (index * (width - padding * 2)) / (values.length - 1),
          y: height - padding - (value / max) * (height - padding * 2),
        },
  );
  let connected = false;
  const path = coordinates
    .map((point) => {
      if (!point) {
        connected = false;
        return "";
      }
      const command = `${connected ? "L" : "M"}${point.x.toFixed(2)},${point.y.toFixed(2)}`;
      connected = true;
      return command;
    })
    .join(" ");
  const label =
    kind === "tokens"
      ? translate("近期用量趋势", "Recent usage")
      : translate("缓存命中率趋势", "Cache hit rate");
  const last = values.reduce<number>(
    (latest, value, index) => (value === undefined ? latest : index),
    -1,
  );
  return (
    <svg
      className={`usage-sparkline usage-sparkline-${kind}`}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={translate("{0}，{1} 条记录", "{0}, {1} records", label, measured.length)}
    >
      <title>
        {label}
        {translate(" · 按更新时间排列", " • By date of update")}
      </title>
      <path className="usage-sparkline-baseline" d={`M3,${height - padding} H${width - padding}`} />
      <path d={path} />
      {coordinates.map(
        (point, index) =>
          point && (
            <g key={index}>
              <circle
                cx={point.x}
                cy={point.y}
                r={index === last || (!coordinates[index - 1] && !coordinates[index + 1]) ? 2 : 0}
              />
              <circle className="usage-sparkline-hit" cx={point.x} cy={point.y} r={5}>
                <title>
                  {trendDate().format(points[index].at)} ·{" "}
                  {kind === "tokens"
                    ? `${values[index]!.toLocaleString(getLocale())} Token`
                    : cachePercent().format(values[index]!)}
                </title>
              </circle>
            </g>
          ),
      )}
    </svg>
  );
}
