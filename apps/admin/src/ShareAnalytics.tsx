import { adminError } from "./errors";
import { useWebsiteLanguage, getWebsiteLocale } from "@lumo/web-shared/language";
import { Button, Select } from "@lumo/web-shared/primitives";
import { useEffect, useRef, useState } from "react";
import { Chart } from "./AnalyticsChart";
import { LoadingState } from "./LoadingState";
import { AdminPagination, useListPagination } from "./AdminPagination";

const metricLabels = (t: ReturnType<typeof useWebsiteLanguage>["t"]) => ({
  created: t("生成链接", "Links created"),
  viewed: t("成功打开", "Successful views"),
  closed: t("关闭", "Closed"),
  reopened: t("重新开启", "Reopened"),
  expired: t("到期清理", "Expired"),
  deleted: t("手动删除", "Deleted manually"),
  limited: t("应用层限额拦截", "Rate limits reached"),
  published_bytes: t("发布内容体积", "Published size"),
});
type Metric = keyof ReturnType<typeof metricLabels>;
type ShareStats = {
  since: string;
  days: number;
  current: { open: number; stored: number; bytes: number };
  daily: { day: string; metric: Metric; value: number }[];
};
const count = (n: number) => n.toLocaleString(getWebsiteLocale());
const size = (n: number) =>
  n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
const format = (metric: Metric, n: number) => (metric === "published_bytes" ? size(n) : count(n));

export function ShareAnalytics({
  request,
  days,
  revision,
}: {
  request: (path: string) => Promise<ShareStats>;
  days: number;
  revision: unknown;
}) {
  const { t } = useWebsiteLanguage();
  const labels = metricLabels(t);
  const [result, setResult] = useState<{ data?: ShareStats; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  const [metric, setMetric] = useState<Metric>("created");
  const requestRef = useRef(request);
  requestRef.current = request;
  useEffect(() => {
    let current = true;
    requestRef.current(`/v1/admin/analytics/shares?days=${days}`).then(
      (data) => {
        if (current) setResult({ data });
      },
      (error) => {
        if (current) setResult((previous) => ({ ...previous, error: error.message }));
      },
    );
    return () => {
      current = false;
    };
  }, [days, revision, attempt]);
  const { data, error } = result;
  const chartLabel = t(`${labels[metric]}日趋势`, `${labels[metric]} by day`);
  const totals = data?.daily.reduce(
    (totals, { metric, value }) => ({
      ...totals,
      [metric]: (totals[metric] || 0) + value,
    }),
    {} as Partial<Record<Metric, number>>,
  );
  const byDay = new Map(
    data?.daily.filter((row) => row.metric === metric).map((row) => [row.day, row.value]),
  );
  const dates = data
    ? Array.from({ length: data.days }, (_, index) =>
        new Date(Date.parse(data.since) + index * 86400000).toISOString().slice(0, 10),
      )
    : [];
  const dailyPages = useListPagination([...dates].reverse(), `${days}/${metric}`);

  return (
    <section className="card plugin-analytics" aria-labelledby="share-analytics-title">
      <header className="analytics-heading">
        <h2 id="share-analytics-title">{t("会话分享", "Conversation sharing")}</h2>
        <span>{t("全部设备 · UTC", "All devices · UTC")}</span>
      </header>
      {error && (
        <p role="alert">
          {adminError(error)}{" "}
          <Button className="secondary" onClick={() => setAttempt((n) => n + 1)}>
            {t("重试", "Retry")}
          </Button>
        </p>
      )}
      {!data && !error && (
        <LoadingState label={t("正在加载分享统计…", "Loading share analytics…")} />
      )}
      {data && (
        <>
          <p>
            {t(
              `当前 ${count(data.current.open)} 条可访问 · ${count(data.current.stored)} 条在库 · 占用`,
              `${count(data.current.open)} accessible · ${count(data.current.stored)} stored · Using`,
            )}{" "}
            {size(data.current.bytes)}
          </p>
          <div className="plugin-analytics-controls">
            <label>
              <span>{t(`近 ${data.days} 天`, `Last ${data.days} days`)}</span>
              <Select
                label={t("分享统计指标", "Sharing metric")}
                value={metric}
                onValueChange={(value) => setMetric(value as Metric)}
                options={Object.entries(labels).map(([value, label]) => ({ value, label }))}
              />
            </label>
            <strong>{format(metric, totals?.[metric] || 0)}</strong>
          </div>
          <div className="trend-plot">
            <Chart
              label={chartLabel}
              option={{
                aria: { enabled: true, label: { description: chartLabel } },
                color: ["#326ce5"],
                grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
                xAxis: {
                  type: "category",
                  data: dates,
                  axisLabel: { hideOverlap: true, formatter: (date: string) => date.slice(5) },
                },
                yAxis: {
                  type: "value",
                  minInterval: 1,
                  axisLabel: { formatter: (value: number) => format(metric, value) },
                },
                tooltip: {
                  trigger: "axis",
                  renderMode: "richText",
                  valueFormatter: (value: number) => format(metric, value),
                },
                series: [
                  {
                    type: "bar",
                    name: labels[metric],
                    barMaxWidth: 18,
                    data: dates.map((date) => byDay.get(date) || 0),
                  },
                ],
              }}
            />
          </div>
          <details className="daily-data">
            <summary>
              {t("按日查看", "View daily values for")} {labels[metric]}
            </summary>
            <table>
              <thead>
                <tr>
                  <th scope="col">{t("日期（UTC）", "Date (UTC)")}</th>
                  <th scope="col">{labels[metric]}</th>
                </tr>
              </thead>
              <tbody>
                {dailyPages.items.map((date) => (
                  <tr key={date}>
                    <td>{date}</td>
                    <td>{format(metric, byDay.get(date) || 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <AdminPagination
              {...dailyPages.pagination}
              label={t("会话分享每日数值分页", "Daily sharing pages")}
            />
          </details>
          <p className="chart-note">
            {t(
              "打开按成功请求计数，包含重复访问。会话内容和访问者标识不进入统计。",
              "Views include repeat requests. Conversation content and visitor identifiers are excluded.",
            )}
          </p>
        </>
      )}
    </section>
  );
}
