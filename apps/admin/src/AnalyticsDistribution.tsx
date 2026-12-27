import { useWebsiteLanguage, getWebsiteLocale } from "@lumo/web-shared/language";
import { Button } from "@lumo/web-shared/primitives";
import { ChartPie, Table2 } from "lucide-react";
import { useResolvedTheme } from "@lumo/web-shared/theme";
import { Chart } from "./AnalyticsChart";

export const distributionColors = [
  "#326ce5",
  "#0c9984",
  "#8267d3",
  "#d57837",
  "#db5772",
  "#5294b6",
  "#848ba0",
  "#ac7320",
  "#955f86",
  "#6378ad",
  "#258a59",
  "#b4563f",
];

export type DistributionView = "chart" | "table";
export type DistributionItem = { id?: string; name: string; value: number; color: string };

export function DistributionToggle({
  label,
  value,
  onChange,
}: {
  label: string;
  value: DistributionView;
  onChange: (value: DistributionView) => void;
}) {
  const { t } = useWebsiteLanguage();
  return (
    <div
      className="segmented distribution-toggle"
      role="group"
      aria-label={t(`${label}展示方式`, `${label} view`)}
    >
      <Button aria-pressed={value === "chart"} onClick={() => onChange("chart")}>
        <ChartPie size={14} aria-hidden="true" /> {t("图表", "Chart")}
      </Button>
      <Button aria-pressed={value === "table"} onClick={() => onChange("table")}>
        <Table2 size={14} aria-hidden="true" /> {t("表格", "Table")}
      </Button>
    </div>
  );
}

const number = (value: number) => value.toLocaleString(getWebsiteLocale());

export function Donut({
  data,
  label,
  value,
  caption,
  onSelect,
  selectedId,
}: {
  data: DistributionItem[];
  label: string;
  value: string;
  caption: string;
  onSelect?: (id: string) => void;
  selectedId?: string;
}) {
  const { t } = useWebsiteLanguage();
  const theme = useResolvedTheme();
  const total = data.reduce((n, item) => n + item.value, 0);
  const slices = data.filter((item) => item.value > 0);
  return (
    <div className="donut-layout">
      <div className="donut-visual">
        <Chart
          label={label}
          option={{
            tooltip: {
              trigger: "item",
              renderMode: "richText",
              formatter: t("{b}：{c}（{d}%）", "{b} · {c} ({d}%)"),
            },
            series: [
              {
                type: "pie",
                radius: ["71%", "92%"],
                padAngle: slices.length > 1 ? 2 : 0,
                center: ["50%", "50%"],
                label: { show: false },
                emphasis: { scale: false },
                data: total
                  ? slices.map((item) => ({ ...item, itemStyle: { color: item.color } }))
                  : [
                      {
                        value: 1,
                        name: t("暂无数据", "No data"),
                        itemStyle: { color: theme === "dark" ? "#343439" : "#eceef1" },
                        tooltip: { show: false },
                      },
                    ],
              },
            ],
          }}
        />
        <div className="donut-center" aria-hidden="true">
          <strong title={value}>{value}</strong>
          <span>{caption}</span>
        </div>
      </div>
      <ul className="chart-legend" aria-label={label}>
        {data.map((item) => {
          const content = (
            <>
              <span className="legend-dot" style={{ background: item.color }} />
              <span className="legend-name" title={item.name}>
                {item.name}
              </span>
              <strong>{number(item.value)}</strong>
              <small>{total ? `${((item.value / total) * 100).toFixed(1)}%` : "—"}</small>
            </>
          );
          return (
            <li key={item.id || item.name}>
              {onSelect ? (
                <Button
                  className="legend-select"
                  aria-label={t(`分析 ${item.name}`, `Analyze ${item.name}`)}
                  aria-pressed={item.id === selectedId}
                  onClick={() => onSelect(item.id)}
                >
                  {content}
                </Button>
              ) : (
                content
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
