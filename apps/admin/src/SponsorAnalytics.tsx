import { adminError } from "./errors";
import { useWebsiteLanguage, getWebsiteLocale } from "@lumo/web-shared/language";
import { Button, Empty, MessageFeedback, Select } from "@lumo/web-shared/primitives";
import { useEffect, useRef, useState } from "react";
import { Chart } from "./AnalyticsChart";
import { AdminPagination, useListPagination } from "./AdminPagination";
import { LoadingState } from "./LoadingState";
import "./analytics.less";

const format = (n: number) => n.toLocaleString(getWebsiteLocale());

type Counts = { clicks: number; visitors: number; setup: number; website: number; docs: number };
type Item = Counts & { entryId: number; name: string; source: "desktop" | "web" };
type Analytics = { summary: Counts; daily: (Counts & { day: string })[]; items: Item[] };

export default function SponsorAnalytics({
  request,
  revision,
}: {
  request: (path: string) => Promise<Analytics>;
  revision: number;
}) {
  const { t } = useWebsiteLanguage();
  const sources = {
    all: t("全部来源", "All sources"),
    desktop: t("桌面推荐", "Desktop recommendations"),
    web: t("官网赞助页", "Sponsor page"),
  };
  const measures = {
    clicks: t("点击次数", "Clicks"),
    visitors: t("去重访客估计", "Est. unique visitors"),
  };
  const periodOptions = [7, 30, 90].map((days) => ({
    value: String(days),
    label: t(`近 ${days} 天`, `Last ${days} days`),
  }));
  const sourceOptions = Object.entries(sources).map(([value, label]) => ({ value, label }));
  const actionOptions = [
    { value: "all", label: t("全部操作", "All actions") },
    { value: "setup", label: t("接入模型", "Connect model") },
    { value: "website", label: t("访问网站", "Visit website") },
    { value: "docs", label: t("打开文档", "Open documentation") },
  ];

  const [days, setDays] = useState("30");
  const [source, setSource] = useState("all");
  const [action, setAction] = useState("all");
  const [measure, setMeasure] = useState<keyof typeof measures>("clicks");
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: Analytics; error?: string }>();
  const requester = useRef(request);
  requester.current = request;
  const scope = `${days}/${source}/${action}`;
  const key = `${scope}/${revision}/${attempt}`;
  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({ days, source, action });
    requester.current(`/v1/admin/analytics/sponsors?${params}`).then(
      (data) => {
        if (active) setResult({ key, data });
      },
      (error: Error) => {
        if (active) setResult({ key, error: error.message });
      },
    );
    return () => {
      active = false;
    };
  }, [days, source, action, key]);

  const current = result?.key === key ? result : undefined;
  const data = current?.data;
  const { items, pagination } = useListPagination(data?.items ?? [], scope);
  const summary = data?.summary;
  const trendLabel = t(
    `近 ${days} 天${measures[measure]}每日趋势`,
    `${measures[measure]} over the last ${days} days`,
  );

  return (
    <section className="card" aria-labelledby="sponsor-analytics-title" aria-busy={!current}>
      <header className="analytics-heading">
        <h2 id="sponsor-analytics-title">{t("赞助点击统计", "Sponsor clicks")}</h2>
        <div className="sponsor-analytics-filters">
          <Select
            label={t("统计时间", "Reporting period")}
            value={days}
            options={periodOptions}
            onValueChange={setDays}
          />
          <Select
            label={t("点击来源", "Click source")}
            value={source}
            options={sourceOptions}
            onValueChange={setSource}
          />
          <Select
            label={t("点击操作", "Action")}
            value={action}
            options={actionOptions}
            onValueChange={setAction}
          />
        </div>
      </header>
      {!current && <LoadingState label={t("正在读取赞助点击数据…", "Loading sponsor clicks…")} />}
      {current?.error && (
        <div>
          <MessageFeedback>{adminError(current.error)}</MessageFeedback>
          <Button onClick={() => setAttempt((n) => n + 1)}>{t("重试", "Retry")}</Button>
        </div>
      )}
      {data && summary && (
        <>
          <div
            className="plugin-usage-metrics"
            aria-label={t("赞助点击概览", "Sponsor click overview")}
          >
            <article>
              <span>{t("总点击次数", "Total clicks")}</span>
              <strong>{format(summary.clicks)}</strong>
            </article>
            <article>
              <span>{t("去重访客估计", "Est. unique visitors")}</span>
              <strong>
                {t("约", "≈")} {format(summary.visitors)}
              </strong>
              <small>
                {t(
                  "按桌面安装或浏览器在所选时段内去重",
                  "Unique desktop installations or browsers over this period",
                )}
              </small>
            </article>
            <article>
              <span>{t("接入点击", "Setup clicks")}</span>
              <strong>{format(summary.setup)}</strong>
              <small>{t("打开模型配置", "Opened model settings")}</small>
            </article>
            <article>
              <span>{t("外链点击", "External clicks")}</span>
              <strong>{format(summary.website + summary.docs)}</strong>
              <small>
                {t("网站", "Website")} {format(summary.website)} {t("· 文档", "· Docs")}{" "}
                {format(summary.docs)}
              </small>
            </article>
          </div>
          {summary.clicks ? (
            <>
              <div className="plugin-trend-heading">
                <h3>{t("每日趋势 · UTC", "Daily trend · UTC")}</h3>
                <div
                  className="segmented chart-metrics"
                  role="group"
                  aria-label={t("赞助趋势指标", "Sponsor trend metric")}
                >
                  {(Object.entries(measures) as [keyof typeof measures, string][]).map(
                    ([value, label]) => (
                      <Button
                        key={value}
                        aria-pressed={measure === value}
                        onClick={() => setMeasure(value)}
                      >
                        {label}
                      </Button>
                    ),
                  )}
                </div>
              </div>
              <div className="trend-plot">
                <Chart
                  label={trendLabel}
                  option={{
                    aria: { enabled: true, label: { description: trendLabel } },
                    color: [measure === "clicks" ? "#326ce5" : "#257b71"],
                    grid: { left: 10, right: 16, top: 18, bottom: 8, containLabel: true },
                    tooltip: { trigger: "axis", renderMode: "richText" },
                    xAxis: {
                      type: "category",
                      boundaryGap: false,
                      data: data.daily.map((day) => day.day),
                      axisLabel: { formatter: (day: string) => day.slice(5), hideOverlap: true },
                    },
                    yAxis: { type: "value", minInterval: 1 },
                    series: [
                      {
                        type: "line",
                        name: measures[measure],
                        data: data.daily.map((day) => day[measure]),
                        showSymbol: Number(days) <= 7,
                        areaStyle: { opacity: 0.08 },
                      },
                    ],
                  }}
                />
              </div>
              <h3 className="plugin-ranking-title">{t("条目明细", "Breakdown by entry")}</h3>
              <div className="table-scroll sponsor-analytics-table">
                <table role="table" aria-label={t("赞助点击条目明细", "Sponsor clicks by entry")}>
                  <thead>
                    <tr role="row">
                      {[
                        t("名称", "Name"),
                        t("来源", "Source"),
                        t("点击次数", "Clicks"),
                        t("去重访客估计", "Est. unique visitors"),
                        t("接入", "Setup"),
                        t("网站", "Website"),
                        t("文档", "Docs"),
                      ].map((label) => (
                        <th role="columnheader" scope="col" key={label}>
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((row) => (
                      <tr role="row" key={`${row.source}/${row.entryId}`}>
                        <th role="rowheader" scope="row">
                          {row.name}
                        </th>
                        <td role="cell">{sources[row.source]}</td>
                        <td role="cell" data-label={t("点击次数", "Clicks")}>
                          {format(row.clicks)}
                        </td>
                        <td role="cell" data-label={t("去重访客估计", "Est. unique visitors")}>
                          {t("约", "≈")} {format(row.visitors)}
                        </td>
                        <td role="cell" data-label={t("接入", "Setup")}>
                          {format(row.setup)}
                        </td>
                        <td role="cell" data-label={t("网站", "Website")}>
                          {format(row.website)}
                        </td>
                        <td role="cell" data-label={t("文档", "Docs")}>
                          {format(row.docs)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <AdminPagination
                {...pagination}
                label={t("赞助点击明细分页", "Sponsor click pages")}
              />
            </>
          ) : (
            <Empty
              size="compact"
              title={t("所选范围内暂无赞助点击记录", "No sponsor clicks for this selection")}
            />
          )}
        </>
      )}
    </section>
  );
}
