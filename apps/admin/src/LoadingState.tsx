import { useWebsiteLanguage } from "@lumo/web-shared/language";
import { Button, Empty } from "@lumo/web-shared/primitives";
import { LoaderCircle } from "lucide-react";
import { Component, Suspense, useState, type ReactNode } from "react";

const failedPreloads = new Set<string>();
const assetsRoot = new URL(`${import.meta.env.BASE_URL}assets/`, window.location.href);

window.addEventListener(
  "error",
  ({ target }) => {
    if (
      target instanceof HTMLLinkElement &&
      target.rel === "modulepreload" &&
      assetsRoot.origin === window.location.origin &&
      target.href.startsWith(assetsRoot.href)
    ) {
      failedPreloads.add(target.href);
    }
  },
  true,
);

async function reloadAdmin() {
  // WebKit can retain a failed module preload across a normal document reload.
  if (failedPreloads.size) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 3_000);
    await Promise.allSettled(
      Array.from(failedPreloads, async (url) => {
        const response = await fetch(url, { cache: "reload", signal: controller.signal });
        await response.arrayBuffer();
      }),
    );
    window.clearTimeout(timeout);
  }
  window.location.reload();
}

export function LoadingState({ label = "", overview = false }) {
  const { t } = useWebsiteLanguage();
  const text = label || t("正在加载…", "Loading…");
  return (
    <div
      className={`admin-loading ${overview ? "overview-loading" : ""}`}
      role="status"
      aria-label={text}
    >
      {overview && (
        <div className="metric-grid" aria-hidden="true">
          {Array.from({ length: 5 }, (_, i) => (
            <div className="skeleton-metric" key={i}>
              <span className="skeleton skeleton-label" />
              <span className="skeleton skeleton-number" />
              <span className="skeleton skeleton-caption" />
            </div>
          ))}
        </div>
      )}
      <div className="loading-placeholder">
        <LoaderCircle size={20} className="lumo-button-spinner" aria-hidden="true" />
        <span className="sr-only">{text}</span>
      </div>
    </div>
  );
}

export function LoadingFailure({ label }: { label: string }) {
  const { t } = useWebsiteLanguage();
  const [reloading, setReloading] = useState(false);
  return (
    <Empty role="alert" title={label} size="compact" image={false}>
      <Button
        variant="outline"
        disabled={reloading}
        onClick={() => {
          setReloading(true);
          void reloadAdmin();
        }}
      >
        {t("重新加载", "Reload")}
      </Button>
    </Empty>
  );
}

export class SectionLoadBoundary extends Component<{
  label: string;
  loading: string;
  children: ReactNode;
}> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return <LoadingFailure label={this.props.label} />;
    return (
      <Suspense fallback={<LoadingState label={this.props.loading} />}>
        {this.props.children}
      </Suspense>
    );
  }
}

export function TableLoadingRows({ columns = 5 }) {
  return (
    <>
      {Array.from({ length: 4 }, (_, row) => (
        <tr className="skeleton-row" key={row} aria-hidden="true">
          {Array.from({ length: columns }, (_, column) => (
            <td key={column}>
              <span className="skeleton" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}
