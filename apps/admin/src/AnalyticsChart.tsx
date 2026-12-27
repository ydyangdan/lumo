import { lazy, Suspense, type ComponentProps } from "react";
import { useWebsiteLanguage } from "@lumo/web-shared/language";
import { LoadingFailure, LoadingState } from "./LoadingState";

const ChartRenderer = lazy(() =>
  import("./ChartRenderer").catch(() => ({ default: ChartFailure })),
);

function ChartFailure() {
  const { t } = useWebsiteLanguage();
  return <LoadingFailure label={t("图表加载失败", "Could not load the chart")} />;
}

export function Chart(props: ComponentProps<typeof ChartRenderer>) {
  const { t } = useWebsiteLanguage();
  return (
    <Suspense fallback={<LoadingState label={t("正在加载图表…", "Loading chart…")} />}>
      <ChartRenderer {...props} />
    </Suspense>
  );
}
