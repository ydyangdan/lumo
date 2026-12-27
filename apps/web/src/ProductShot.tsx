import { Button } from "@lumo/web-shared/primitives";
import { useResolvedTheme } from "@lumo/web-shared/theme";
import { ImageOff, RotateCw } from "lucide-react";
import { useRef, useState, type CSSProperties } from "react";
import { useWebsiteLanguage } from "./language";

export type ShotName =
  | "team-console"
  | "handoffs"
  | "workbench"
  | "workbench-preview"
  | "workflow-start"
  | "workflow-assign"
  | "workflow-progress"
  | "workflow-handoff"
  | "butler-work"
  | "butler"
  | "share-preview"
  | "mobile"
  | "pairing"
  | "first-start"
  | "task-board"
  | "settings"
  | "device-pairing"
  | "roles"
  | "local-agents"
  | "new-task"
  | "a2a-agent";

type ProductShotProps = {
  name: ShotName;
  alt: string;
  eager?: boolean;
  loading?: "lazy" | "eager";
  sizes?: string;
  onSettled?: () => void;
};

export function ProductShot(props: ProductShotProps) {
  const theme = useResolvedTheme();
  const { locale } = useWebsiteLanguage();
  const prefix = `/captures/${props.name}-${locale}-${theme}`;
  return <ShotImage key={prefix} {...props} prefix={prefix} />;
}

function ShotImage({
  name,
  alt,
  eager = false,
  loading = "lazy",
  sizes,
  onSettled,
  prefix,
}: ProductShotProps & { prefix: string }) {
  const { t } = useWebsiteLanguage();
  const [request, setRequest] = useState({ originalOnly: false, attempt: 0 });
  const [status, setStatus] = useState<"loading" | "ready" | "failed" | "retrying">("loading");
  const retryButton = useRef<HTMLButtonElement>(null);
  const focusLink = useRef(false);
  const phone = name === "mobile" || name === "pairing";
  const original = prefix + ".webp";
  const imageLoading = eager || request.originalOnly ? "eager" : loading;
  const displaySizes =
    sizes ?? (phone ? "(max-width: 420px) 72vw, 320px" : "(max-width: 768px) 100vw, 880px");
  const [width, height] = phone
    ? [780, 1688]
    : name === "team-console" || name === "handoffs"
      ? [2880, 1880]
      : name === "workflow-progress" || name === "workflow-handoff"
        ? [2160, 1125]
        : [2720, 1760];

  const image = (
    <img
      key={String(request.originalOnly)}
      alt={alt}
      width={width}
      height={height}
      src={request.attempt ? `${original}?retry=${request.attempt}` : original}
      srcSet={
        request.originalOnly
          ? undefined
          : phone
            ? `${prefix}-480.webp 480w, ${original} ${width}w`
            : `${prefix}-480.webp 480w, ${prefix}-960.webp 960w, ${prefix}-1600.webp 1600w, ${original} ${width}w`
      }
      sizes={request.originalOnly ? undefined : displaySizes}
      fetchPriority={eager ? "high" : undefined}
      loading={imageLoading}
      decoding="async"
      onLoad={() => {
        focusLink.current = retryButton.current === document.activeElement;
        setStatus("ready");
        onSettled?.();
      }}
      onError={({ currentTarget }) => {
        if (
          !request.originalOnly &&
          currentTarget.currentSrc !== new URL(original, document.baseURI).href
        ) {
          setRequest({ originalOnly: true, attempt: 0 });
          setStatus("loading");
        } else {
          setStatus("failed");
          onSettled?.();
        }
      }}
    />
  );

  if (status === "failed" || status === "retrying") {
    return (
      <span
        className="product-shot product-shot-failed"
        data-shot={name}
        style={{ "--shot-ratio": `${width} / ${height}` } as CSSProperties}
      >
        <span className="product-shot-message">
          <span className="product-shot-icon" aria-hidden>
            <ImageOff size={20} />
          </span>
          <span role="status">{t("截图暂时无法加载", "Screenshot unavailable")}</span>
          <Button
            ref={retryButton}
            type="button"
            size="sm"
            variant="outline"
            aria-disabled={status === "retrying" || undefined}
            onClick={() => {
              if (status === "retrying") return;
              setRequest({ originalOnly: true, attempt: request.attempt + 1 });
              setStatus("retrying");
            }}
          >
            <RotateCw size={14} aria-hidden />
            {status === "retrying" ? t("重试中…", "Retrying…") : t("重试", "Retry")}
          </Button>
        </span>
        {status === "retrying" && image}
      </span>
    );
  }

  return (
    <a
      className="product-shot"
      data-shot={name}
      data-loading={status === "loading" ? "" : undefined}
      href={original}
      target="_blank"
      rel="noreferrer"
      ref={(link) => {
        if (link && focusLink.current) {
          focusLink.current = false;
          link.focus({ preventScroll: true });
        }
      }}
    >
      {image}
    </a>
  );
}
