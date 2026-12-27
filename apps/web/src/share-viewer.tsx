import "@lumo/web-shared";
import { Button, ThemeSelect } from "@lumo/web-shared/primitives";
import {
  LanguageSelect,
  useWebsiteLanguage,
  watchWebsiteLanguage,
} from "@lumo/web-shared/language";
import "@lumo/web-shared/style.less";
import { Check, Copy, Link2 } from "lucide-react";
import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";

// The server owns the read-only transcript. Enhance only the surrounding controls.
watchWebsiteLanguage();
const expiry = document.querySelector<HTMLTimeElement>(".share-meta time");
const controls = document.getElementById("share-controls");
const codeTools = Array.from(document.querySelectorAll<HTMLElement>(".markdown-code-toolbar"));

function CopyButton({ toolbar }: { toolbar?: HTMLElement }) {
  const { t } = useWebsiteLanguage();
  const [status, setStatus] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => {
    if (status === "idle") return;
    const timer = window.setTimeout(() => setStatus("idle"), 2200);
    return () => window.clearTimeout(timer);
  }, [status]);
  const label = toolbar ? t("复制代码", "Copy code") : t("复制链接", "Copy link");
  const text =
    status === "done"
      ? t("已复制", "Copied")
      : status === "failed"
        ? t("复制失败", "Copy failed")
        : label;
  const Icon = status === "done" ? Check : toolbar ? Copy : Link2;
  async function copy() {
    const value = toolbar
      ? toolbar.nextElementSibling?.textContent
      : location.origin + location.pathname;
    try {
      if (!value) return;
      await navigator.clipboard.writeText(value);
      setStatus("done");
    } catch {
      setStatus("failed");
    }
  }
  return (
    <Button
      className={toolbar ? "share-copy-code" : "share-copy-link"}
      variant={toolbar ? "ghost" : "outline"}
      aria-label={text}
      title={text}
      onClick={copy}
    >
      <Icon size={16} aria-hidden="true" />
      <span aria-live="polite">{text}</span>
    </Button>
  );
}

function ShareControls() {
  const { locale, t } = useWebsiteLanguage();
  useLayoutEffect(() => {
    for (const node of document.querySelectorAll<HTMLElement>("[data-zh][data-en]")) {
      node.textContent = t(node.dataset.zh!, node.dataset.en!);
    }
    if (!expiry) {
      document.title = t("分享链接不可用", "Share unavailable") + " · Lumo";
      return;
    }
    document
      .querySelector(".thread")
      ?.setAttribute("aria-label", t("已分享消息", "Shared messages"));
    // Legacy snapshots predate agent names. Keep every saved name and message intact.
    for (const heading of document.querySelectorAll(
      '.thread article[data-role="assistant"] > h2',
    )) {
      if (!heading.childElementCount) heading.textContent = t("助手", "Assistant");
    }
    for (const toolbar of codeTools) {
      const name = toolbar.querySelector(".markdown-code-language")?.lastChild;
      if (name?.nodeValue === "纯文本" || name?.nodeValue === "Plain text")
        name.nodeValue = t("纯文本", "Plain text");
    }
    expiry.textContent = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(expiry.dateTime));
    for (const table of document.querySelectorAll(".markdown-table-scroll")) {
      table.setAttribute("aria-label", t("消息表格", "Message table"));
    }
  }, [locale, t]);
  return (
    <>
      <LanguageSelect />
      <ThemeSelect localize={t} />
      {expiry && <CopyButton />}
      {codeTools.map((toolbar, i) =>
        createPortal(<CopyButton toolbar={toolbar} />, toolbar, String(i)),
      )}
    </>
  );
}

if (controls) createRoot(controls).render(<ShareControls />);
