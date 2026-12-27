// shadcn/ui Radix controls. Tokens and [data-slot] styles live in style.less.
import * as Box from "@radix-ui/react-checkbox";
import * as Range from "@radix-ui/react-slider";
import { Check, CircleAlert, Inbox } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useWebsiteLanguage } from "./locale";

export function Checkbox({ className = "", ...props }: ComponentProps<typeof Box.Root>) {
  return (
    <Box.Root className={`lumo-checkbox ${className}`} data-slot="checkbox" {...props}>
      <Box.Indicator data-slot="checkbox-indicator">
        <Check size={14} />
      </Box.Indicator>
    </Box.Root>
  );
}

export function Slider({
  className = "",
  value,
  defaultValue,
  "aria-label": label,
  "aria-valuetext": text,
  ...props
}: ComponentProps<typeof Range.Root>) {
  return (
    <Range.Root
      data-slot="slider"
      className={`lumo-slider ${className}`}
      value={value}
      defaultValue={defaultValue}
      {...props}
    >
      <Range.Track data-slot="slider-track">
        <Range.Range data-slot="slider-range" />
      </Range.Track>
      {(value ?? defaultValue ?? [0]).map((_, index) => (
        <Range.Thumb
          key={index}
          data-slot="slider-thumb"
          aria-label={label}
          aria-valuetext={text}
        />
      ))}
    </Range.Root>
  );
}
export function Textarea({ className = "", ...props }: ComponentProps<"textarea">) {
  return (
    <textarea data-slot="textarea" className={`lumo-textarea web-input ${className}`} {...props} />
  );
}
export function Empty({
  title,
  description,
  image,
  size = "default",
  children,
  className = "",
  ...props
}: Omit<ComponentProps<"div">, "title"> & {
  title?: ReactNode;
  description?: ReactNode;
  image?: ReactNode;
  size?: "default" | "compact";
}) {
  const { t } = useWebsiteLanguage();
  return (
    <div {...props} data-slot="empty" className={`lumo-empty lumo-empty--${size} ${className}`}>
      {image !== false && (
        <div data-slot="empty-media" className="lumo-empty-art" aria-hidden>
          {image ?? <Inbox size={24} />}
        </div>
      )}
      <div data-slot="empty-title" className="lumo-empty-title">
        {title ?? t("暂无内容", "No content yet")}
      </div>
      {description && (
        <div data-slot="empty-description" className="lumo-empty-description">
          {description}
        </div>
      )}
      {children && (
        <div data-slot="empty-content" className="lumo-empty-actions">
          {children}
        </div>
      )}
    </div>
  );
}
export function MessageFeedback({ children, id }: { children?: ReactNode; id?: string }) {
  return children ? (
    <div id={id} role="alert" data-slot="alert" className="web-feedback">
      <CircleAlert size={16} />
      <div>{children}</div>
    </div>
  ) : null;
}
export function ErrorState({
  error,
  title,
  description,
  children,
}: {
  error: string;
  title?: string;
  description?: string;
  children?: ReactNode;
}) {
  const { t } = useWebsiteLanguage();
  return (
    <Empty
      size="compact"
      role="alert"
      image={<CircleAlert />}
      title={title ?? t("暂时无法加载", "Could not load")}
      description={description || error}
    >
      {children}
    </Empty>
  );
}
