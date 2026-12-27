import { useEffect, useRef } from "react";
import { useResolvedTheme } from "@lumo/web-shared/theme";
import { init, use, type EChartsCoreOption } from "echarts/core";
import { LineChart, PieChart, BarChart } from "echarts/charts";
import {
  GridComponent,
  TooltipComponent,
  AriaComponent,
  MarkLineComponent,
  MarkPointComponent,
} from "echarts/components";
import { SVGRenderer } from "echarts/renderers";

use([
  LineChart,
  PieChart,
  BarChart,
  GridComponent,
  TooltipComponent,
  AriaComponent,
  MarkLineComponent,
  MarkPointComponent,
  SVGRenderer,
]);

export default function ChartRenderer({
  option,
  label,
  onSelect = undefined,
}: {
  option: EChartsCoreOption;
  label: string;
  onSelect?: (index: number) => void;
}) {
  const resolvedTheme = useResolvedTheme();
  const element = useRef<HTMLDivElement>(null);
  const instance = useRef<ReturnType<typeof init>>(null);
  const selection = useRef(onSelect);
  selection.current = onSelect;
  useEffect(() => {
    const theme = getComputedStyle(element.current);
    const token = (name: string) => theme.getPropertyValue(name).trim();
    const axis = {
      axisLabel: { color: token("--muted") },
      axisLine: { lineStyle: { color: token("--border") } },
      splitLine: { lineStyle: { color: token("--border"), type: "dashed" } },
    };
    const chart = init(
      element.current,
      {
        valueAxis: axis,
        categoryAxis: axis,
        markPoint: { label: { color: token("--text"), backgroundColor: token("--surface") } },
        textStyle: { fontFamily: token("--lumo-font"), color: token("--muted") },
      },
      { renderer: "svg" },
    );
    instance.current = chart;
    const select = (event) => {
      if (typeof event.dataIndex === "number") selection.current?.(event.dataIndex);
    };
    chart.on("mouseover", select);
    chart.on("click", select);
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(element.current);
    return () => {
      observer.disconnect();
      chart.dispose();
      instance.current = null;
    };
  }, [resolvedTheme]);
  useEffect(() => {
    if (!element.current) return;
    const theme = getComputedStyle(element.current);
    const token = (name: string) => theme.getPropertyValue(name).trim();
    instance.current?.setOption(
      {
        animation: false,
        darkMode: resolvedTheme === "dark",
        ...option,
        tooltip: {
          backgroundColor: token("--surface"),
          borderColor: token("--border"),
          textStyle: { color: token("--text") },
          ...(typeof option.tooltip === "object" && option.tooltip),
        },

        aria: { enabled: true, label: { description: label } },
      },
      { notMerge: true },
    );
  }, [label, option, resolvedTheme]);
  return <div className="analytics-chart" ref={element} role="img" aria-label={label} />;
}
