import { getLocale, t } from "./i18n";

export interface UsageRecord {
  providerInstanceId?: string;
  agentId: string;
  profileId: string;
  scope: "thread" | "run" | "context";
  scopeId: string;
  source: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  /** Input total on the same report as cachedInputTokens. Older ledgers lack this evidence. */
  cacheReportedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
  costUsd?: number;
  contextUsed?: number;
  contextWindow?: number;
  firstSeen: number;
  updatedAt: number;
}
export interface QuotaWindow {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAt?: number | string | null;
}
export interface AgentQuota {
  source: string;
  updatedAt: number;
  available?: boolean;
  reason?: string;
  ordinaryUsageAllowed?: boolean | null;
  limits: {
    id?: string | null;
    name?: string | null;
    primary?: QuotaWindow | null;
    secondary?: QuotaWindow | null;
    credits?: {
      balance?: string | null;
      hasCredits?: boolean | null;
      unlimited?: boolean | null;
    } | null;
    spendControlReached?: boolean | null;
    planType?: string | null;
  }[];
}

function quotaDurationName(minutes?: number | null) {
  if (minutes === 300) return t("五小时额度", "5-hour limit");
  if (minutes === 10080) return t("七天额度", "7-day limit");
  return undefined;
}

function devecoWindowName(id?: string | null, minutes?: number | null) {
  if (id === "weekly") return t("每周额度", "Weekly quota");
  if (id === "monthly") return t("每月额度", "Monthly quota");
  if (id === "hourly") {
    if (minutes && minutes % 60 === 0 && minutes > 60)
      return t("{0} 小时额度", "{0}-hour quota", minutes / 60);
    return t("小时额度", "Hourly quota");
  }
}

/** Persisted/partial responses may contain a bucket without a measured window. */
export function quotaWindows(quota?: AgentQuota) {
  return (quota?.limits || []).flatMap((limit, index) =>
    (["primary", "secondary"] as const).flatMap((kind) => {
      const window = limit[kind];
      if (
        !window ||
        !Number.isFinite(window.usedPercent) ||
        window.usedPercent < 0 ||
        window.usedPercent > 100
      )
        return [];
      return [
        {
          key: `${index}:${kind}`,
          name:
            (quota?.source === "deveco" && devecoWindowName(limit.id, window.windowDurationMins)) ||
            [
              limit.name,
              quotaDurationName(window.windowDurationMins) ||
                (limit.name && kind === "primary"
                  ? undefined
                  : kind === "primary"
                    ? t("主要额度", "Primary limit")
                    : t("次级额度", "Secondary limit")),
            ]
              .filter((part, index, parts) => part && parts.indexOf(part) === index)
              .join(" · "),
          window,
        },
      ];
    }),
  );
}

export function quotaResetTime(window: QuotaWindow) {
  const reset = window.resetsAt;
  if (!reset) return undefined;
  const time = typeof reset === "number" ? reset * 1000 : Date.parse(reset);
  return Number.isFinite(time) && time > 0 ? time : undefined;
}

export function quotaRemaining(usedPercent: number) {
  return formatQuotaPercent(100 - usedPercent);
}

export function quotaLevel(usedPercent?: number) {
  if (usedPercent === undefined) return undefined;
  return usedPercent >= 95 ? "critical" : usedPercent >= 80 ? "high" : undefined;
}

export function formatQuotaPercent(value: number) {
  if (value > 0 && value < 0.1) return "<0.1%";
  if (value < 100 && value > 99.9) return ">99.9%";
  return `${Number(value.toFixed(1))}%`;
}

export function mostUsedQuotaWindow(windows: ReturnType<typeof quotaWindows>, now = Date.now()) {
  if (windows.some(({ window }) => (quotaResetTime(window) ?? Infinity) <= now)) return undefined;
  return windows.reduce<(typeof windows)[number] | undefined>(
    (mostUsed, candidate) =>
      !mostUsed || candidate.window.usedPercent > mostUsed.window.usedPercent
        ? candidate
        : mostUsed,
    undefined,
  );
}
const numeric = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;

const usageNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const englishUsageNumber = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
const englishUsageCompactNumber = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 2,
});
const usageCompactNumber = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2,
  useGrouping: false,
});
const usageUnits = [
  { value: 1e12, label: "万亿" },
  { value: 1e8, label: "亿" },
  { value: 1e7, label: "千万" },
  { value: 1e4, label: "万" },
];

/** Keep large usage values readable without losing their full value in the accessible label. */
export function formatUsageNumber(value: number) {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (getLocale() === "en")
    return (value < 1e4 ? englishUsageNumber : englishUsageCompactNumber).format(value);
  if (value < 1e4) return usageNumber.format(value);
  // Select after rounding so values near a boundary never read as "10千万".
  const index = usageUnits.findIndex((unit) => value >= unit.value);
  const unit = usageUnits[index];
  const formatted = usageCompactNumber.format(value / unit.value);
  const larger = usageUnits[index - 1];
  return larger && Number(formatted) * unit.value >= larger.value
    ? `${usageCompactNumber.format(value / larger.value)}${larger.label}`
    : `${formatted}${unit.label}`;
}

export interface UsageTrendPoint {
  at: number;
  tokens: number;
  cacheRatio?: number;
}

/**
 * Recent scope snapshots ordered by update time. A resumed thread replaces
 * its previous measurement; this is a per-scope trend, not daily consumption.
 */
export function usageTrend(records: UsageRecord[], pointCount = 14): UsageTrendPoint[] {
  const count = Number.isFinite(pointCount) ? Math.max(1, Math.floor(pointCount)) : 14;
  const measured = records
    .filter(
      (record) =>
        record.scope !== "context" &&
        numeric(record.totalTokens) &&
        numeric(record.updatedAt || record.firstSeen),
    )
    .sort((a, b) => (a.updatedAt || a.firstSeen) - (b.updatedAt || b.firstSeen))
    .slice(-count);
  return measured.map((record) => {
    const cacheMeasured =
      numeric(record.inputTokens) &&
      numeric(record.cacheReportedInputTokens) &&
      record.cacheReportedInputTokens > 0 &&
      numeric(record.cachedInputTokens) &&
      record.cacheReportedInputTokens <= record.inputTokens &&
      record.cachedInputTokens <= record.cacheReportedInputTokens;
    return {
      at: record.updatedAt || record.firstSeen,
      tokens: record.totalTokens!,
      ...(cacheMeasured
        ? { cacheRatio: record.cachedInputTokens! / record.cacheReportedInputTokens! }
        : {}),
    };
  });
}

export function recordUsage(
  records: Record<string, UsageRecord>,
  agentId: string,
  profileId: string,
  data: Record<string, unknown>,
  now = Date.now(),
  providerInstanceId?: string,
) {
  if (
    !["thread", "run", "context"].includes(String(data.scope)) ||
    typeof data.scopeId !== "string" ||
    !data.scopeId ||
    data.scopeId.length > 200
  )
    return records;
  const identity = providerInstanceId ? [agentId, providerInstanceId] : agentId;
  const key = JSON.stringify([identity, profileId, data.scope, data.scopeId]);
  const previous = records[key];
  const { inputTokens, cachedInputTokens, totalTokens } = data;
  const measured =
    numeric(inputTokens) &&
    Number.isInteger(inputTokens) &&
    numeric(cachedInputTokens) &&
    Number.isInteger(cachedInputTokens) &&
    cachedInputTokens <= inputTokens &&
    cachedInputTokens >= (previous?.cachedInputTokens ?? 0) &&
    (totalTokens == null || (numeric(totalTokens) && inputTokens <= totalTokens));
  // A resumed thread can replay a better cache measurement than the latest
  // partial report. Only that pair can advance on an older snapshot.
  if (
    data.scope === "thread" &&
    previous &&
    ((numeric(totalTokens) && totalTokens < (previous.totalTokens ?? 0)) ||
      (numeric(inputTokens) && inputTokens < (previous.inputTokens ?? 0)))
  ) {
    if (
      !measured ||
      inputTokens <= (previous.cacheReportedInputTokens ?? 0) ||
      inputTokens > (previous.inputTokens ?? 0)
    )
      return records;
    return {
      ...records,
      [key]: { ...previous, cachedInputTokens, cacheReportedInputTokens: inputTokens },
    };
  }
  const next: UsageRecord = {
    agentId,
    ...(providerInstanceId ? { providerInstanceId } : {}),
    profileId,
    scope: data.scope as UsageRecord["scope"],
    scopeId: data.scopeId,
    source: String(data.source || "cli").slice(0, 30),
    firstSeen: previous?.firstSeen || now,
    updatedAt: now,
  };
  let valid = false;
  for (const field of [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cacheWriteInputTokens",
    "reasoningOutputTokens",
    "costUsd",
    "contextUsed",
    "contextWindow",
  ] as const) {
    const value = data[field];
    if (numeric(value)) {
      next[field] = field.startsWith("context") ? value : Math.max(value, previous?.[field] || 0);
      valid = true;
    } else if (previous?.[field] !== undefined) next[field] = previous[field];
  }
  // Keep the last measured pair together when a later event omits cache usage.
  if (measured && inputTokens === next.inputTokens) {
    next.cachedInputTokens = cachedInputTokens;
    next.cacheReportedInputTokens = inputTokens;
  } else if (previous?.cachedInputTokens !== undefined) {
    next.cachedInputTokens = previous.cachedInputTokens;
    next.cacheReportedInputTokens = previous.cacheReportedInputTokens;
  }
  if (!valid) return records;
  return { ...records, [key]: next };
}
export function summarizeUsage(records: UsageRecord[]) {
  const tokens = records.filter((r) => r.totalTokens !== undefined && r.scope !== "context");
  const byProfile = new Map<string, { read: number; input: number; total: number }>();
  let input = 0;
  let read = 0;
  for (const { profileId, inputTokens, cacheReportedInputTokens, cachedInputTokens } of tokens) {
    if (!numeric(inputTokens) || !inputTokens) continue;
    const profile = byProfile.get(profileId) ?? { read: 0, input: 0, total: 0 };
    byProfile.set(profileId, profile);
    profile.total += inputTokens;
    if (
      numeric(cacheReportedInputTokens) &&
      numeric(cachedInputTokens) &&
      cacheReportedInputTokens <= inputTokens &&
      cachedInputTokens <= cacheReportedInputTokens
    ) {
      input += cacheReportedInputTokens;
      read += cachedInputTokens;
      profile.input += cacheReportedInputTokens;
      profile.read += cachedInputTokens;
    }
  }
  const sum = (
    field:
      | "inputTokens"
      | "outputTokens"
      | "totalTokens"
      | "cachedInputTokens"
      | "cacheWriteInputTokens"
      | "reasoningOutputTokens"
      | "costUsd",
  ) => tokens.reduce((n, r) => n + (r[field] || 0), 0);
  return {
    known: tokens.length > 0,
    input: sum("inputTokens"),
    output: sum("outputTokens"),
    total: sum("totalTokens"),
    cache: input ? { read, input, ratio: read / input } : undefined,
    cacheByProfile: Array.from(byProfile, ([profileId, counts]) => ({ profileId, ...counts })),
    cached: tokens.some((r) => r.cachedInputTokens !== undefined)
      ? sum("cachedInputTokens")
      : undefined,
    cacheWrite: tokens.some((r) => r.cacheWriteInputTokens !== undefined)
      ? sum("cacheWriteInputTokens")
      : undefined,
    reasoning: tokens.some((r) => r.reasoningOutputTokens !== undefined)
      ? sum("reasoningOutputTokens")
      : undefined,
    cost: tokens.some((r) => r.costUsd !== undefined) ? sum("costUsd") : undefined,
  };
}
