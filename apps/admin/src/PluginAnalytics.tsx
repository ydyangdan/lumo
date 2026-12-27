import { adminError } from "./errors";
import { useWebsiteLanguage, getWebsiteLocale } from "@lumo/web-shared/language";
import { Button, Empty, Input, MessageFeedback, Select } from "@lumo/web-shared/primitives";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EChartsCoreOption } from "echarts/core";
import { Chart } from "./AnalyticsChart";
import {
  Donut,
  DistributionToggle,
  distributionColors,
  type DistributionView,
} from "./AnalyticsDistribution";
import { LoadingState } from "./LoadingState";
import { AdminPagination, useListPagination } from "./AdminPagination";

const count = (n: number) => n.toLocaleString(getWebsiteLocale());
const calls = (row) => row.toolCompleted + row.toolFailed;
const rate = (row) => (calls(row) ? (row.toolCompleted / calls(row)) * 100 : null);
const percent = (n: number | null) => (n === null ? "—" : `${n.toFixed(1)}%`);

export function PluginAnalytics({ request, days, platform, revision }) {
  const { t, locale } = useWebsiteLanguage();
  const labels = {
    opens: t("打开次数", "Opens"),
    toolCalls: t("工具调用", "Tool calls"),
    activeInstallations: t("活跃设备估计", "Est. active devices"),
    successRate: t("工具成功率", "Tool success rate"),
  };

  const [pluginId, setPluginId] = useState("");
  const [query, setQuery] = useState("");
  const [metric, setMetric] = useState("opens");
  const [view, setView] = useState<DistributionView>("chart");
  const [distributionMetric, setDistributionMetric] = useState<"opens" | "toolCalls">("opens");
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<any>({});
  const [catalog, setCatalog] = useState<any[]>([]);
  const requester = useRef(request);
  requester.current = request;
  const identity = JSON.stringify([days, platform, pluginId]);
  useEffect(() => {
    let active = true;
    setResult({ identity, busy: true });
    const params = new URLSearchParams({ days: String(days), platform });
    if (pluginId) params.set("pluginId", pluginId);
    requester.current(`/v1/admin/analytics/plugins?${params}`).then(
      (data) => {
        if (active) {
          setCatalog((previous) =>
            data.items.some((row) => row.id === pluginId)
              ? data.items
              : [...data.items, ...previous.filter((row) => row.id === pluginId)],
          );
          setResult({ identity, data, busy: false });
        }
      },
      (error) => {
        if (active) setResult({ identity, error: error.message, busy: false });
      },
    );
    return () => {
      active = false;
    };
  }, [identity, days, platform, pluginId, revision, attempt]);
  const data = result.identity === identity ? result.data : undefined;
  const busy = (!data && !result.error) || result.identity !== identity || result.busy;
  const selected = catalog.find((row) => row.id === pluginId);
  const name = pluginId ? selected?.name || pluginId : t("全部插件", "All plugins");
  const distributionValue = (row) => (distributionMetric === "opens" ? row.opens : calls(row));
  const shown = (data?.items || [])
    .filter((row) =>
      `${row.name} ${row.id} ${row.packageName}`.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort((a, b) => distributionValue(b) - distributionValue(a) || a.id.localeCompare(b.id));
  const colorIds = (data?.items || []).map((row) => row.id).sort();
  const distributionData = shown.map((row) => ({
    id: row.id,
    name: row.name,
    value: distributionValue(row),
    color: distributionColors[colorIds.indexOf(row.id) % distributionColors.length],
  }));
  const distributionTotal = distributionData.reduce((total, row) => total + row.value, 0);
  const dailyPages = useListPagination<any>(data?.daily || [], identity);
  const pluginPages = useListPagination<any>(
    shown,
    JSON.stringify([identity, distributionMetric, query.trim().toLowerCase()]),
  );
  const option = useMemo<EChartsCoreOption>(
    () => ({
      color: ["#326ce5"],
      grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
      tooltip: {
        trigger: "axis",
        renderMode: "richText",
        valueFormatter: (value) =>
          metric === "successRate" ? percent(value as number) : count(value as number),
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: data?.daily.map((row) => row.day) || [],
        axisLabel: { formatter: (day) => day.slice(5), hideOverlap: true },
        axisTick: { show: false },
      },
      yAxis: {
        type: "value",
        minInterval: metric === "successRate" ? undefined : 1,
        ...(metric === "successRate"
          ? { min: 0, max: 100, axisLabel: { formatter: "{value}%" } }
          : {}),
      },
      series: [
        {
          type: "line",
          name: labels[metric],
          data:
            data?.daily.map((row) =>
              metric === "toolCalls"
                ? calls(row)
                : metric === "successRate"
                  ? rate(row)
                  : row[metric],
            ) || [],
          showSymbol: days <= 7,
          lineStyle: { width: 2.5 },
          areaStyle: { opacity: 0.06 },
        },
      ],
    }),
    [data, metric, days, locale],
  );
  return (
    <section
      className="card plugin-analytics"
      aria-labelledby="plugin-analytics-title"
      aria-busy={!!busy}
    >
      <header className="analytics-heading">
        <h2 id="plugin-analytics-title">{t("插件使用分析", "Plugin analytics")}</h2>
        <span>{t("沿用上方时间与平台筛选 · UTC", "Uses the filters above · UTC")}</span>
      </header>
      <div className="plugin-analytics-controls">
        <label>
          <span>{t("分析插件", "Select plugin")}</span>
          <Select
            label={t("分析插件", "Select plugin")}
            value={pluginId}
            onValueChange={setPluginId}
            options={[
              { value: "", label: t("全部插件", "All plugins") },
              ...catalog.map((row) => ({ value: row.id, label: row.name })),
            ]}
          />
        </label>
        <Input
          type="search"
          aria-label={t("搜索插件使用数据", "Search plugin usage")}
          placeholder={t("搜索插件名称、标识或包名", "Search by name, ID or package")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {busy ? (
        <LoadingState label={t("正在读取插件使用数据…", "Loading plugin usage…")} />
      ) : result.error ? (
        <div role="alert">
          <MessageFeedback>{adminError(result.error)}</MessageFeedback>
          <Button onClick={() => setAttempt((n) => n + 1)}>
            {t("重试插件统计", "Retry plugin analytics")}
          </Button>
        </div>
      ) : (
        data && (
          <>
            <div
              className="plugin-usage-metrics"
              role="group"
              aria-label={t(`${name}使用统计`, `Usage for ${name}`)}
            >
              {[
                [
                  t("打开次数", "Opens"),
                  count(data.summary.opens),
                  t("面板加载完成并显示时计数", "Counts when the panel becomes visible"),
                ],
                [
                  t("活跃设备估计", "Est. active devices"),
                  t(
                    `约 ${count(data.summary.activeInstallations)} 台`,
                    `≈ ${count(data.summary.activeInstallations)}`,
                  ),
                  pluginId
                    ? t("按匿名设备跨日期去重", "Unique devices across dates")
                    : t("按匿名设备跨日期、跨插件去重", "Unique devices across dates and plugins"),
                ],
                [
                  t("工具调用", "Tool calls"),
                  count(calls(data.summary)),
                  t(
                    `成功 ${count(data.summary.toolCompleted)} · 失败 ${count(data.summary.toolFailed)}`,
                    `${count(data.summary.toolCompleted)} succeeded · ${count(data.summary.toolFailed)} failed`,
                  ),
                ],
                [
                  t("工具成功率", "Tool success rate"),
                  percent(rate(data.summary)),
                  t("成功 /（成功 + 失败）", "Successful / total calls"),
                ],
              ].map(([label, value, caption]) => (
                <article key={label}>
                  <span>{label}</span>
                  <strong>{value}</strong>
                  <small>{caption}</small>
                </article>
              ))}
            </div>
            {!data.summary.opens && !calls(data.summary) && (
              <Empty
                size="compact"
                title={t("当前范围尚无插件使用数据", "No plugin usage for this selection")}
                description={t(
                  "支持插件明细统计的客户端上报后，将显示数据。已有插件打开总量无法追溯拆分到具体插件。",
                  "Per-plugin data starts when compatible clients report usage. Older totals cannot be broken down by plugin.",
                )}
              />
            )}
            <div className="plugin-trend-heading">
              <h3>
                {name} {t("· 每日趋势", "· Daily trend")}
              </h3>
              <div
                className="segmented chart-metrics"
                role="group"
                aria-label={t("插件趋势指标", "Plugin trend metric")}
              >
                {Object.entries(labels).map(([id, label]) => (
                  <Button key={id} aria-pressed={metric === id} onClick={() => setMetric(id)}>
                    {label}
                  </Button>
                ))}
              </div>
            </div>
            <div className="trend-plot">
              <Chart
                label={t(
                  `${name}${labels[metric]}，近 ${data.range.days} 天每日趋势`,
                  `${name} · ${labels[metric]} over the last ${data.range.days} days`,
                )}
                option={option}
              />
            </div>
            <details className="daily-data">
              <summary>{t("查看插件每日数值", "View daily plugin usage")}</summary>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>{t("日期（UTC）", "Date (UTC)")}</th>
                      <th>{t("打开次数", "Opens")}</th>
                      <th>{t("活跃设备估计", "Est. active devices")}</th>
                      <th>{t("调用成功", "Successful calls")}</th>
                      <th>{t("调用失败", "Failed calls")}</th>
                      <th>{t("工具成功率", "Tool success rate")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dailyPages.items.map((row) => (
                      <tr key={row.day}>
                        <td>{row.day}</td>
                        <td>{count(row.opens)}</td>
                        <td>{count(row.activeInstallations)}</td>
                        <td>{count(row.toolCompleted)}</td>
                        <td>{count(row.toolFailed)}</td>
                        <td>{percent(rate(row))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <AdminPagination
                {...dailyPages.pagination}
                label={t("插件每日数值分页", "Daily plugin usage pages")}
              />
            </details>
            <header className="analytics-heading plugin-distribution-heading">
              <h3>{t("插件使用分布", "Usage by plugin")}</h3>
              <DistributionToggle
                label={t("插件使用分布", "Usage by plugin")}
                value={view}
                onChange={setView}
              />
            </header>
            <div className="distribution-controls">
              <div
                className="segmented"
                role="group"
                aria-label={t("插件分布指标", "Plugin distribution metric")}
              >
                {(["opens", "toolCalls"] as const).map((id) => (
                  <Button
                    key={id}
                    aria-pressed={distributionMetric === id}
                    onClick={() => setDistributionMetric(id)}
                  >
                    {labels[id]}
                  </Button>
                ))}
              </div>
              <span>
                {shown.length}{" "}
                {t("个插件 · 点击名称查看趋势", "plugins · Select a name to view trends")}{" "}
                {query.trim() && t(" · 占比按搜索结果计算", " · Shares reflect search results")}
              </span>
            </div>
            {view === "table" && shown.length ? (
              <div
                className="table-scroll plugin-usage-table"
                tabIndex={0}
                role="region"
                aria-label={t(
                  "插件使用明细，可横向滚动",
                  "Plugin usage details, scroll horizontally",
                )}
              >
                <table aria-label={t("各插件使用明细", "Usage by plugin")}>
                  <thead>
                    <tr>
                      <th>{t("插件", "Plugins")}</th>
                      <th>{t("打开次数", "Opens")}</th>
                      <th>{t("活跃设备估计", "Est. active devices")}</th>
                      <th>{t("工具调用", "Tool calls")}</th>
                      <th>{t("调用失败", "Failed calls")}</th>
                      <th>{t("工具成功率", "Tool success rate")}</th>
                      <th>
                        {labels[distributionMetric]}
                        {t("占比", " share")}
                      </th>
                      <th>{t("最近上报使用", "Last reported")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pluginPages.items.map((row) => (
                      <tr key={row.id} data-selected={row.id === pluginId}>
                        <td>
                          <Button
                            className="plugin-usage-name"
                            aria-label={t(`分析 ${row.name}`, `Analyze ${row.name}`)}
                            aria-pressed={row.id === pluginId}
                            onClick={() => setPluginId(row.id)}
                          >
                            <strong>{row.name}</strong>
                            <small>{row.id}</small>
                          </Button>
                        </td>
                        <td>{count(row.opens)}</td>
                        <td>{count(row.activeInstallations)}</td>
                        <td>{count(calls(row))}</td>
                        <td>{count(row.toolFailed)}</td>
                        <td>{percent(rate(row))}</td>
                        <td>
                          {percent(
                            distributionTotal
                              ? (distributionValue(row) / distributionTotal) * 100
                              : null,
                          )}
                        </td>
                        <td>
                          {row.lastUsedAt
                            ? new Date(row.lastUsedAt).toLocaleString(getWebsiteLocale(), {
                                dateStyle: "short",
                                timeStyle: "short",
                              })
                            : t("尚无上报", "No reports")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : view === "chart" && distributionTotal ? (
              <div className="plugin-distribution">
                <Donut
                  label={t(
                    `各插件${labels[distributionMetric]}分布`,
                    `${labels[distributionMetric]} by plugin`,
                  )}
                  value={count(distributionTotal)}
                  caption={labels[distributionMetric]}
                  data={distributionData}
                  selectedId={pluginId}
                  onSelect={setPluginId}
                />
              </div>
            ) : (
              <Empty
                size="compact"
                title={
                  !shown.length
                    ? query.trim()
                      ? t("没有匹配的插件", "No matching plugins")
                      : t("暂无插件", "No plugins yet")
                    : t(
                        `当前范围尚无插件${labels[distributionMetric]}数据`,
                        `No plugin data for ${labels[distributionMetric]} in this period`,
                      )
                }
                description={
                  !shown.length
                    ? query.trim()
                      ? t("尝试搜索插件名称、标识或包名。", "Search by plugin name, ID or package.")
                      : t(
                          "插件登记或客户端首次上报后将在此显示。",
                          "Plugins appear after registration or the first client report.",
                        )
                    : t(
                        "可切换分布指标或表格查看详情；支持插件明细统计的客户端上报后将显示占比。",
                        "Try another metric or switch to the table. Percentages appear when compatible clients send reports.",
                      )
                }
              />
            )}
            {view === "table" && (
              <AdminPagination
                {...pluginPages.pagination}
                label={t("插件使用明细分页", "Plugin usage pages")}
              />
            )}
            <p className="chart-note">
              {t(
                "打开次数与工具调用分别统计；后台预加载不计为打开。活跃设备为去重估计，各插件活跃设备数不能直接相加；关闭匿名统计的设备不计入。工具调用按 Agent 进入插件执行入口的调用计数，面板内部自动读取不计入。失败包括执行错误、执行期间权限撤销和超时，成功不代表任务最终完成。离线数据按服务端收到批次的 UTC 日期归档。",
                "Opens exclude background preloads. Active device estimates overlap across plugins and exclude opt-outs. Tool calls count agent requests and exclude automated panel reads. Errors, revoked permissions and timeouts count as failures. A successful call does not guarantee task completion. Offline data uses the UTC date the server received it.",
              )}
            </p>
            {data.firstReportAt && (
              <p className="chart-note">
                {t("插件明细开始采集于", "Plugin reporting started on")}{" "}
                {new Date(data.firstReportAt).toLocaleDateString(getWebsiteLocale())}
                {t("；旧客户端仅上报插件打开总量。", ". Older clients only report total opens.")}
              </p>
            )}
          </>
        )
      )}
    </section>
  );
}
