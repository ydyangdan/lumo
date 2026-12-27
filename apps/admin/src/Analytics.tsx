import { useWebsiteLanguage, getWebsiteLocale } from "@lumo/web-shared/language";
import { Button, Empty, Select, Slider } from "@lumo/web-shared/primitives";
import { useMemo, useState } from "react";
import {
  ArrowUpRight,
  ShieldCheck,
  Users,
  Download,
  Power,
  ListChecks,
  CircleCheck,
} from "lucide-react";
import type { EChartsCoreOption } from "echarts/core";
import { Chart } from "./AnalyticsChart";
import {
  Donut,
  DistributionToggle,
  distributionColors,
  type DistributionView,
} from "./AnalyticsDistribution";
import { PluginAnalytics } from "./PluginAnalytics";
import { ShareAnalytics } from "./ShareAnalytics";
import { AdminPagination, DEFAULT_PAGE_SIZE, useListPagination } from "./AdminPagination";
import "./analytics.less";

const colors = distributionColors;
const trendColor = distributionColors[0];
const metricIcons = [Users, Download, Power, ListChecks, CircleCheck];
const sum = (rows, metric) =>
  (rows || []).reduce((n, row) => n + (row.metric === metric ? row.value : 0), 0);
const number = (value) => value.toLocaleString(getWebsiteLocale());
const time = (value) =>
  new Date(value).toLocaleString(getWebsiteLocale(), { dateStyle: "medium", timeStyle: "short" });

export default function Analytics({
  stats,
  days,
  platform,
  busy,
  setDays,
  setPlatform,
  pending,
  onReview,
  request,
}) {
  const { t, locale } = useWebsiteLanguage();
  const platforms = {
    all: t("全部平台", "All platforms"),
    macos: "macOS",
    windows: "Windows",
    linux: "Linux",
    ios: "iOS",
    android: "Android",
  };
  const metrics = {
    active_users: t("活跃用户", "Active users"),
    active_installations: t("活跃安装量", "Active installations"),
    launch: t("应用启动", "App launches"),
    task_completed: t("任务完成", "Completed tasks"),
    task_failed: t("任务失败", "Failed tasks"),
    agent_codex: t("Codex 执行", "Codex runs"),
    agent_claude: t("Claude 执行", "Claude runs"),
    agent_cursor: t("Cursor 执行", "Cursor runs"),
    agent_codebuddy: t("CodeBuddy 执行", "CodeBuddy runs"),
    agent_gemini: t("Gemini 执行", "Gemini runs"),
    agent_opencode: t("OpenCode 执行", "OpenCode runs"),
    agent_other: t("其他 Agent 执行", "Other agent runs"),
  };
  const features = {
    feature_task: t("普通任务", "Tasks"),
    feature_team: t("团队任务", "Team tasks"),
    feature_schedule: t("定时任务", "Scheduled tasks"),
    feature_plugin: t("插件打开", "Plugin opens"),
    feature_knowledge: t("知识库检索", "Knowledge searches"),
  };

  const [metric, setMetric] = useState("active_users");
  const [selectedDay, setSelectedDay] = useState("");
  const [agentView, setAgentView] = useState<DistributionView>("chart");
  const daily = useMemo(
    () =>
      Array.from({ length: stats.range.days }, (_, i) => {
        const day = new Date(Date.parse(stats.range.since) + i * 86400000)
          .toISOString()
          .slice(0, 10);
        return {
          day,
          value:
            metric === "active_users"
              ? stats.dailyActiveUsers?.find((row) => row.day === day)?.value || 0
              : sum(
                  stats.days.filter((row) => row.day === day),
                  metric,
                ),
        };
      }),
    [stats, metric],
  );
  const selectedIndex = daily.findIndex((row) => row.day === selectedDay);
  const selected = selectedIndex >= 0 ? selectedIndex : Math.max(0, daily.length - 1);
  const trendOption = useMemo<EChartsCoreOption>(
    () => ({
      color: [colors[0]],
      grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
      tooltip: {
        trigger: "axis",
        renderMode: "richText",
        valueFormatter: (value) =>
          metric === "active_users"
            ? t(`约 ${number(value)} 人`, `≈ ${number(value)}`)
            : number(value),
      },
      xAxis: {
        type: "category",
        boundaryGap: false,
        data: daily.map((row) => row.day),
        axisLabel: { formatter: (day) => day.slice(5), hideOverlap: true, fontSize: 11 },
        axisTick: { show: false },
      },
      yAxis: {
        type: "value",
        minInterval: 1,
        axisLabel: { fontSize: 11 },
      },
      series: [
        {
          type: "line",
          name: metrics[metric],
          data: daily.map((row) => row.value),
          smooth: 0.2,
          showSymbol: daily.length <= 7,
          symbolSize: 6,
          lineStyle: { width: 2.5 },
          itemStyle: { color: trendColor },
          areaStyle: { color: trendColor, opacity: 0.09 },
          markLine: {
            silent: true,
            symbol: "none",
            label: { show: false },
            lineStyle: { color: trendColor, width: 1.5, type: "dashed" },
            data: daily[selected] ? [{ xAxis: daily[selected].day }] : [],
          },
          markPoint: {
            silent: true,
            symbol: "circle",
            symbolSize: 9,
            itemStyle: { color: trendColor },
            label: {
              show: true,
              position:
                selected < daily.length * 0.15
                  ? "right"
                  : selected > daily.length * 0.85
                    ? "left"
                    : "top",
              formatter: (point) =>
                `${point.name} · ${metric === "active_users" ? t("约 ", "≈ ") : ""}${number(point.value)}${metric === "active_users" ? t(" 人", "") : ""}`,
              borderRadius: 4,
              padding: [4, 6],
            },
            data: daily[selected]
              ? [
                  {
                    name: daily[selected].day.slice(5),
                    value: daily[selected].value,
                    coord: [daily[selected].day, daily[selected].value],
                  },
                ]
              : [],
          },
        },
      ],
    }),
    [daily, metric, selected, locale],
  );
  const completed = sum(stats.days, "task_completed"),
    failed = sum(stats.days, "task_failed"),
    tasks = completed + failed;
  const rate = tasks ? `${((completed / tasks) * 100).toFixed(1)}%` : "—";
  const actualDays = stats.range.days;
  const actualPlatform = platforms[stats.range.platform];
  const cards = [
    [
      t(`近 ${actualDays} 天活跃用户估计`, `Active users · ${actualDays}d`),
      stats.activeInstallations
        ? t(`约 ${number(stats.activeInstallations)} 人`, `≈ ${number(stats.activeInstallations)}`)
        : t("0 人", "0"),
      t("按匿名设备去重估算", "Estimated by unique device"),
    ],
    [
      t("累计安装估计", "Total installs"),
      number(stats.estimatedInstallations || 0),
      t("全部平台 · 约 1.6% 标准误差", "All platforms · ±1.6% std. error"),
    ],
    [
      t("应用启动", "App launches"),
      number(sum(stats.days, "launch")),
      t("所选范围内累计启动次数", "In the selected period"),
    ],
    [
      t("已完成任务", "Tasks completed"),
      number(completed),
      t(`Agent 执行失败 ${number(failed)} 次`, `Failed agent runs · ${number(failed)}`),
    ],
    [
      t("任务成功率", "Success rate"),
      rate,
      tasks
        ? t("完成 /（完成 + 失败）", "Completed / total runs")
        : t("尚无任务上报", "No runs reported"),
    ],
  ];
  const featureData = Object.entries(features).map(([key, name]) => ({
    key,
    name,
    value: sum(stats.days, key),
  }));
  const featureTotal = featureData.reduce((n, row) => n + row.value, 0);
  const platformData = Object.entries(platforms)
    .filter(([id]) => id !== "all")
    .map(([id, name], i) => ({
      id,
      name,
      value: sum(
        stats.platforms.filter((row) => row.platform === id),
        "active_installations",
      ),
      color: colors[i],
    }));
  const agentData = Object.entries(metrics)
    .filter(([key]) => key.startsWith("agent_"))
    .map(([id, name], index) => ({
      id,
      name: name.replace(/ (执行|runs)$/, ""),
      value: sum(stats.days, id),
      color: distributionColors[index],
    }))
    .sort((a, b) => b.value - a.value);
  const agentTotal = agentData.reduce((n, row) => n + row.value, 0);
  const rangeKey = `${days}/${platform}`;
  const dailyPages = useListPagination(daily, `${rangeKey}/${metric}`);
  const agentPages = useListPagination(agentData, rangeKey);
  const reportedVersions: { version: string; activeInstallations: number }[] =
    stats.clientVersions?.rows ?? [];
  const unreportedVersions = stats.clientVersions?.unreported ?? 0;
  const versionPages = useListPagination(reportedVersions, rangeKey);

  return (
    <div className="analytics-content" aria-busy={busy}>
      <div className="analytics-filters">
        <div className="segmented" role="group" aria-label={t("统计时间范围", "Reporting period")}>
          {[7, 30, 90].map((n) => (
            <Button key={n} disabled={busy} aria-pressed={days === n} onClick={() => setDays(n)}>
              {t(`近 ${n} 天`, `Last ${n} days`)}
            </Button>
          ))}
        </div>
        <div
          className="platform-filters"
          role="group"
          aria-label={t("筛选统计平台", "Filter by platform")}
        >
          {Object.entries(platforms).map(([id, label]) => (
            <Button
              key={id}
              disabled={busy}
              aria-pressed={platform === id}
              onClick={() => setPlatform(id)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {!stats.days.length && (
        <div className="analytics-notice" role="status">
          <strong>
            {t("当前范围尚未收到匿名统计", "No anonymous reports for this selection")}
          </strong>
          <p>
            {t(
              "新版客户端默认开启匿名统计；用户可在设置中关闭。旧版需在「设置 → 移动连接 → 匿名使用统计」开启。关闭统计的设备不会计入。",
              "Newer clients report anonymous statistics by default. For older clients, enable usage statistics in Settings → Mobile connection. Devices that opt out are excluded.",
            )}
          </p>
        </div>
      )}
      <section className="metric-grid" aria-label={t("使用统计", "Usage statistics")}>
        {cards.map(([title, value, caption], index) => {
          const Icon = metricIcons[index];
          return (
            <article key={title}>
              <span>
                <Icon size={15} aria-hidden="true" />
                {title}
              </span>
              <strong>{value}</strong>
              <small>{caption}</small>
            </article>
          );
        })}
      </section>
      <div className="analytics-primary-grid">
        <section className="card trend-card">
          <header className="analytics-heading">
            <h2>{t("使用趋势", "Usage trends")}</h2>
            <Select
              className="trend-metric"
              label={t("趋势指标", "Trend metric")}
              value={metric}
              onValueChange={setMetric}
              options={Object.entries(metrics).map(([value, label]) => ({ value, label }))}
            />
          </header>
          <div className="trend-plot">
            <Chart
              label={t(
                `${metrics[metric]}，近 ${actualDays} 天每日趋势`,
                `${metrics[metric]} over the last ${actualDays} days`,
              )}
              onSelect={(i) => setSelectedDay(daily[i]?.day || "")}
              option={trendOption}
            />
          </div>
          <div className="chart-inspector">
            <p className="chart-reading" role="status">
              {t(
                `${daily[selected]?.day}（UTC） · ${metrics[metric]}：${number(daily[selected]?.value || 0)}`,
                `${daily[selected]?.day} (UTC) · ${metrics[metric]} · ${number(daily[selected]?.value || 0)}`,
              )}
              {metric === "active_users" && t(" 人（估计）", " (estimate)")}
            </p>
            <Slider
              aria-label={t("选择趋势日期", "Select date on chart")}
              aria-valuetext={daily[selected]?.day}
              min={0}
              max={Math.max(1, daily.length - 1)}
              value={[selected]}
              onValueChange={([index]) => setSelectedDay(daily[index]?.day || "")}
            />
          </div>
          {metric === "active_users" && (
            <p className="chart-note">
              {t(
                "每日按匿名设备去重估算；同一用户可能在不同日期重复活跃。",
                "Each device counts once per day and can be active on multiple days.",
              )}
            </p>
          )}
          <details className="daily-data">
            <summary>{t("查看每日数值", "View daily figures")}</summary>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t("日期（UTC）", "Date (UTC)")}</th>
                    <th>{metrics[metric]}</th>
                  </tr>
                </thead>
                <tbody>
                  {dailyPages.items.map((row) => (
                    <tr key={row.day}>
                      <td>{row.day}</td>
                      <td>{number(row.value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <AdminPagination
              {...dailyPages.pagination}
              label={t("每日概览分页", "Daily statistics pages")}
            />
          </details>
        </section>
        <section className="card task-card">
          <header className="analytics-heading">
            <h2>{t("任务完成情况", "Task outcomes")}</h2>
            <span>{t(`近 ${actualDays} 天`, `Last ${actualDays} days`)}</span>
          </header>
          <Donut
            label={t("任务完成与失败分布", "Completed and failed tasks")}
            value={rate}
            caption={t("成功率", "Success rate")}
            data={[
              { name: t("已完成", "Completed"), value: completed, color: colors[0] },
              { name: t("失败", "Failed"), value: failed, color: colors[3] },
            ]}
          />
          <p className="chart-note">
            {t(
              `共 ${number(tasks)} 次 Agent 执行；取消和审批等待不计入。`,
              `${number(tasks)} agent runs. Canceled tasks and pending approvals are excluded.`,
            )}
          </p>
        </section>
      </div>
      <section className="card client-version-card" aria-labelledby="client-version-title">
        <header className="analytics-heading">
          <h2 id="client-version-title">{t("客户端版本分布", "Client versions")}</h2>
          <span>
            {actualPlatform} · {t(`近 ${actualDays} 天`, `Last ${actualDays} days`)}
          </span>
        </header>
        {reportedVersions.length || unreportedVersions ? (
          <>
            <div className="table-scroll">
              <table className="client-version-table" aria-labelledby="client-version-title">
                <thead>
                  <tr>
                    <th scope="col">{t("版本", "Version")}</th>
                    <th scope="col">{t("活跃设备估计", "Est. active devices")}</th>
                    <th scope="col">{t("占活跃设备比例", "Share of active devices")}</th>
                  </tr>
                </thead>
                <tbody>
                  {versionPages.items.map(({ version, activeInstallations }) => {
                    const percent = (activeInstallations / stats.activeInstallations) * 100;
                    return (
                      <tr key={version}>
                        <th scope="row">{version}</th>
                        <td>{number(activeInstallations)}</td>
                        <td>
                          <div className="client-version-share">
                            <span className="client-version-track" aria-hidden="true">
                              <span style={{ width: `${percent}%` }} />
                            </span>
                            <span>{percent.toFixed(1)}%</span>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {!!unreportedVersions && (
                  <tfoot>
                    <tr>
                      <th scope="row">{t("未归入版本", "Unknown version")}</th>
                      <td>{number(unreportedVersions)}</td>
                      <td>
                        {((unreportedVersions / stats.activeInstallations) * 100).toFixed(1)}%
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            {reportedVersions.length > DEFAULT_PAGE_SIZE && (
              <AdminPagination
                {...versionPages.pagination}
                label={t("客户端版本分页", "Client version pages")}
              />
            )}
            <p className="chart-note">
              {t(
                "同一设备在所选时间内使用多个版本时，会计入各版本，比例之和可能超过 100%。",
                "A device can run multiple versions during this period, so percentages can add up to more than 100%.",
              )}
            </p>
          </>
        ) : (
          <Empty size="compact" title={t("尚无客户端版本数据", "No client version data")} />
        )}
      </section>
      <div className="analytics-secondary-grid">
        <section className="card feature-card">
          <header className="analytics-heading">
            <h2>{t("功能使用", "Feature usage")}</h2>
            <span>
              {actualPlatform} · {t(`近 ${actualDays} 天`, `Last ${actualDays} days`)}
            </span>
          </header>
          {featureTotal ? (
            <>
              <div className="feature-plot">
                <Chart
                  label={t("五类功能使用次数", "Usage across five features")}
                  option={{
                    grid: { left: 0, right: 40, top: 8, bottom: 0, containLabel: true },
                    xAxis: { type: "value", show: false },
                    yAxis: {
                      type: "category",
                      inverse: true,
                      data: featureData.map((row) => row.name),
                      axisLine: { show: false },
                      axisTick: { show: false },
                      axisLabel: { color: "currentColor", fontSize: 12 },
                    },
                    series: [
                      {
                        type: "bar",
                        barWidth: 12,
                        data: featureData.map((row, i) => ({
                          value: row.value,
                          itemStyle: { color: colors[i], borderRadius: [0, 3, 3, 0] },
                        })),
                        label: { show: true, position: "right", color: "currentColor" },
                      },
                    ],
                  }}
                />
              </div>
              <details className="daily-data">
                <summary>{t("查看功能数值与统计口径", "View counts and methodology")}</summary>
                <table>
                  <thead>
                    <tr>
                      <th>{t("功能", "Feature")}</th>
                      <th>{t("使用次数", "Count")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {featureData.map((row) => (
                      <tr key={row.key}>
                        <td>{row.name}</td>
                        <td>{number(row.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="chart-note">
                  {t(
                    "任务按已接收请求计数，队列实际执行时不重复计数；团队补充引导不计入新任务。插件按打开计数，知识库按每次检索计数。",
                    "Each request counts once, even if it waits in a queue. Follow-ups to a team do not count as new tasks. Plugin opens and knowledge searches count individually.",
                  )}
                </p>
              </details>
            </>
          ) : (
            <Empty
              size="compact"
              title={t("尚无功能使用数据", "No feature usage data")}
              description={t(
                "支持功能统计的客户端上报后，将显示五类功能的使用次数。",
                "Counts will appear when clients that support feature reporting send data.",
              )}
            />
          )}
        </section>
        <section className="card platform-card">
          <header className="analytics-heading">
            <h2>{t("平台分布", "Platforms")}</h2>
            <span>
              {t(`近 ${actualDays} 天`, `Last ${actualDays} days`)}{" "}
              {t("· 全部平台", "· All platforms")}
            </span>
          </header>
          <Donut
            label={t("各平台活跃安装日分布", "Active device-days by platform")}
            value={number(platformData.reduce((n, row) => n + row.value, 0))}
            caption={t("活跃安装日", "Device-days")}
            data={platformData}
          />
          <p className="chart-note">
            {t(
              "活跃安装日为每日活跃设备数之和，同一设备跨天会重复计数。",
              "Device-days sum daily active devices. One device can count on multiple days.",
            )}
          </p>
          <details className="daily-data">
            <summary>{t("查看平台明细", "View platform details")}</summary>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t("平台", "Platform")}</th>
                    <th>{t("活跃安装日", "Device-days")}</th>
                    <th>{t("启动次数", "Launches")}</th>
                    <th>{t("任务完成", "Completed tasks")}</th>
                    <th>{t("任务失败", "Failed tasks")}</th>
                  </tr>
                </thead>
                <tbody>
                  {platformData.map((item) => (
                    <tr key={item.id}>
                      <td>{item.name}</td>
                      {["active_installations", "launch", "task_completed", "task_failed"].map(
                        (key) => (
                          <td key={key}>
                            {number(
                              sum(
                                stats.platforms.filter((row) => row.platform === item.id),
                                key,
                              ),
                            )}
                          </td>
                        ),
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>
      </div>
      <section className="card agent-distribution" aria-labelledby="agent-distribution-title">
        <header className="analytics-heading">
          <h2 id="agent-distribution-title">{t("Agent 使用分布", "Agent usage")}</h2>
          <DistributionToggle
            label={t("Agent 使用分布", "Agent usage")}
            value={agentView}
            onChange={setAgentView}
          />
        </header>
        {agentView === "table" ? (
          <div
            className="table-scroll"
            tabIndex={0}
            role="region"
            aria-label={t("Agent 使用明细", "Agent usage details")}
          >
            <table aria-label={t("Agent 使用明细", "Agent usage details")}>
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>{t("执行次数", "Runs")}</th>
                  <th>{t("执行占比", "Share of runs")}</th>
                </tr>
              </thead>
              <tbody>
                {agentPages.items.map((row) => (
                  <tr key={row.id}>
                    <td>{row.name}</td>
                    <td>{number(row.value)}</td>
                    <td>{agentTotal ? `${((row.value / agentTotal) * 100).toFixed(1)}%` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : agentTotal ? (
          <Donut
            label={t("各 Agent 执行次数分布", "Runs by agent")}
            value={number(agentTotal)}
            caption={t("执行次数", "Runs")}
            data={agentData}
          />
        ) : (
          <Empty
            size="compact"
            title={t("当前范围尚无 Agent 使用数据", "No agent usage for this selection")}
            description={t(
              "支持 Agent 分类统计的客户端上报后，将显示各执行器的使用占比。",
              "Percentages will appear when clients send usage by agent.",
            )}
          />
        )}
        {agentView === "table" && (
          <AdminPagination
            {...agentPages.pagination}
            label={t("Agent 明细分页", "Agent detail pages")}
          />
        )}
        <p className="chart-note">
          {actualPlatform} · {t(`近 ${actualDays} 天`, `Last ${actualDays} days`)} ·{" "}
          {t(
            `按 Agent 执行次数统计，共 ${number(agentTotal)} 次。关闭匿名统计的设备不计入。`,
            `${number(agentTotal)} agent runs. Devices that opt out are excluded.`,
          )}
        </p>
      </section>
      <PluginAnalytics request={request} days={days} platform={platform} revision={stats} />
      <ShareAnalytics request={request} days={days} revision={stats} />
      <section className="card pending-summary">
        <div>
          <h2>{t("插件与发布者", "Plugins and publishers")}</h2>
          <p>
            {t(
              `${stats.plugins || 0} 个插件 · ${stats.publishers || 0} 个发布者账户 · ${pending} 个版本待审核`,
              `${stats.plugins || 0} plugins · ${stats.publishers || 0} publishers · ${pending} releases pending`,
            )}
          </p>
        </div>
        <Button className="button" onClick={onReview}>
          {t("查看审核队列", "Open review queue")} <ArrowUpRight size={14} />
        </Button>
      </section>
      <footer className="analytics-footer">
        <span className="analytics-received">
          {stats.lastReportAt
            ? t(
                `最近收到上报：${time(stats.lastReportAt)}`,
                `Last report · ${time(stats.lastReportAt)}`,
              )
            : t("尚未收到上报", "No reports yet")}
        </span>
        <details className="storage-details">
          <summary>
            <ShieldCheck size={14} />
            {t("数据与保留", "Data and retention")}
          </summary>
          <p>
            {t(
              "用户量按匿名设备去重估算，以一人主要使用一台设备为假设；多设备或重装可能高估，关闭统计会漏计。活跃包含启动或在线上报，并非发起过任务的人数。",
              "User estimates count unique anonymous devices, assuming one primary device per person. Reinstalls and multiple devices can inflate this count. Opt-outs reduce it. A launch or online report counts as active even without running a task.",
            )}
          </p>
          <p>
            {t(
              "聊天、项目、文件和模型配置保留在用户设备。统计只保存数值聚合及固定 4 KB 基数草图，不保存原始标识与事件。插件统计额外保存插件标识及每日计数，不包含工具参数或结果。",
              "Chats, projects, files and model settings stay on user devices. Reports store aggregates and fixed 4 KB cardinality sketches. Raw identifiers and events are excluded. Plugin reports also store plugin IDs and daily counts without tool arguments or results.",
            )}
          </p>
          <p>
            {t(
              `每日聚合 ${stats.retention?.aggregates || 400} 天 · 操作记录 ${stats.retention?.audit || 90} 天 · 数据库`,
              `Aggregates · ${stats.retention?.aggregates || 400} days · Audit log · ${stats.retention?.audit || 90} days · Database`,
            )}{" "}
            {((stats.databaseBytes || 0) / 1024 / 1024).toFixed(2)} MB
          </p>
        </details>
      </footer>
    </div>
  );
}
