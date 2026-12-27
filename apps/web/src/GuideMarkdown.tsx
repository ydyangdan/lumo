import { Button } from "@lumo/web-shared/primitives";
import { Check, Copy, Link2, Workflow } from "lucide-react";
import { Children, isValidElement, lazy, memo, Suspense, useEffect, useState } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import { Link } from "react-router-dom";
import remarkGfm from "remark-gfm";
import type { GuideChapter } from "./guide-content";
import { ProductShot, type ShotName } from "./ProductShot";
import { useWebsiteLanguage } from "./language";

// Only show paired screenshots from the actual clients. The manuals also contain
// standalone light captures and development fixtures which aren't website assets.
const captures = {
  "first-start": ["Lumo 首次启动的连接与导入选项", "Connection and import options on first launch"],
  settings: ["通用设置中的界面语言和外观", "Display language and appearance in General settings"],
  workbench: [
    "Lumo 工作台中已完成的协作会话",
    "A completed team conversation in the Lumo workbench",
  ],
  "workbench-preview": [
    "桌面工作台中的会话和文件预览",
    "Conversation and file preview in the desktop workbench",
  ],
  butler: [
    "Lumo 桌面端的管家欢迎页，显示快速开始示例和任务输入框",
    "The Lumo Assistant welcome screen with starter prompts and the task composer",
  ],
  "task-board": ["任务看板的进度分栏", "Task board with cards grouped by status"],
  "share-preview": [
    "桌面端分享预览中的会话标题、到期时间、原文切换和已选消息",
    "Desktop share preview showing the title, expiry, source switch and selected messages",
  ],
  roles: ["设置中的团队角色与职责列表", "Team roles and responsibilities in Settings"],
  handoffs: [
    "团队执行台的共享交接说明与交付记录",
    "Shared handoff notes and deliveries in the team console",
  ],
  "device-pairing": ["桌面端的设备与协作设置", "Device and collaboration settings on the desktop"],
  pairing: ["手机连接页面的扫码连接按钮", "Scan to connect on the phone’s Connections screen"],
  mobile: [
    "手机会话中的数据分析师回复、销售统计结果和团队进度",
    "A mobile chat showing the data analyst’s sales totals and team progress",
  ],
  "local-agents": [
    "尚未安装本地 CLI 时的 Agent 检测和安装入口",
    "Local agent detection and installation before adding a CLI",
  ],
  "a2a-agent": [
    "添加 A2A Agent 时的空白表单和连接测试入口",
    "The empty Add A2A Agent form and its connection test",
  ],
  "new-task": [
    "新建任务时的任务说明、执行项目和执行器选项",
    "The task description, project, and agent fields in the new task dialog",
  ],
} satisfies Partial<Record<ShotName, [string, string]>>;

function isCapture(name: string): name is keyof typeof captures {
  return Object.hasOwn(captures, name);
}

function imageLines(source: string, forClipboard = false) {
  return source.replace(/^\[?!\[(.*?)\]\((.*?\.webp)\).*$/gm, (_, _alt, path: string) => {
    const id = path
      .split("/")
      .pop()
      .replace(/(?:-(?:en|zh-CN)-light)?\.webp$/, "");
    const capture = id === "team-console" ? "handoffs" : id;
    return !forClipboard && isCapture(capture) ? `![](${capture})` : "";
  });
}

export function CopyButton({ value, markdown = false }: { value: string; markdown?: boolean }) {
  const { t } = useWebsiteLanguage();
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  useEffect(() => {
    if (status === "idle") return;
    const timeout = window.setTimeout(() => setStatus("idle"), 2400);
    return () => window.clearTimeout(timeout);
  }, [status]);
  const label =
    status === "copied"
      ? t("已复制", "Copied")
      : status === "error"
        ? t("请手动复制", "Copy manually")
        : markdown
          ? t("复制为 Markdown", "Copy as Markdown")
          : t("复制代码", "Copy code");
  return (
    <Button
      type="button"
      className="guide-copy"
      size="sm"
      title={label}
      aria-label={label}
      onClick={async () => {
        try {
          const text = markdown
            ? imageLines(value, true).replace(
                /\]\(\/(docs|console|download|connect|plugins|sponsors)\b/g,
                "](https://lumo.org.cn/$1",
              )
            : value;
          await navigator.clipboard.writeText(text);
          setStatus("copied");
        } catch {
          setStatus("error");
        }
      }}
    >
      {status === "copied" ? <Check size={15} /> : <Copy size={15} />}
      <span role="status">{label}</span>
    </Button>
  );
}

const CodeTokens = lazy(async () => {
  const { highlightCode } = await import("@lumo/markdown/code-highlight");
  return {
    default: ({ value, language }: { value: string; language: string }) => {
      const chunks = highlightCode(value, language);
      return (
        <code>
          {chunks?.map(({ text, tone }, index) =>
            tone ? (
              <span key={index} data-tone={tone}>
                {text}
              </span>
            ) : (
              text
            ),
          ) ?? value}
        </code>
      );
    },
  };
});

export const GuideMarkdown = memo(function GuideMarkdown({ chapter }: { chapter: GuideChapter }) {
  const { t } = useWebsiteLanguage();
  function heading(Tag: "h2" | "h3", title: string) {
    const id = chapter.sections.find((section) => section.title === title)?.id;
    return (
      <Tag id={id} tabIndex={-1} aria-label={title}>
        {title}
        {id && (
          <Link
            className="guide-anchor"
            to={"#" + id}
            aria-label={t(`链接到${title}`, `Link to ${title}`)}
          >
            <Link2 size={16} aria-hidden="true" />
          </Link>
        )}
      </Tag>
    );
  }
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={(url) => defaultUrlTransform(url.replace(/^https:\/\/lumo\.org\.cn(?=\/)/, ""))}
      components={{
        h2: ({ children }) => heading("h2", String(children)),
        h3: ({ children }) => heading("h3", String(children)),
        a: ({ href, children }) =>
          /^\/(docs|console|download|connect|plugins|sponsors)(?:[/?#]|$)/.test(href ?? "") ? (
            <Link to={href}>{children}</Link>
          ) : (
            <a href={href}>{children}</a>
          ),
        img: ({ src }) => {
          if (typeof src !== "string" || !isCapture(src)) return null;
          if (src === "device-pairing")
            return (
              <span className="guide-pairing">
                <ProductShot
                  name={src}
                  alt={t(...captures[src])}
                  sizes="(max-width: 560px) 100vw, 580px"
                />
                <ProductShot name="pairing" alt={t(...captures.pairing)} />
              </span>
            );
          return <ProductShot name={src} alt={t(...captures[src])} eager={!chapter.id} />;
        },
        blockquote: ({ node, children }) => {
          const blocks = node?.children.filter((child) => child.type === "element");
          const [caption, steps] = blocks ?? [];
          if (
            blocks?.length !== 2 ||
            caption?.tagName !== "p" ||
            caption.children.length !== 1 ||
            caption.children[0].type !== "element" ||
            caption.children[0].tagName !== "strong" ||
            steps?.tagName !== "ol"
          )
            return <blockquote>{children}</blockquote>;
          const [heading, list] = Children.toArray(children).filter(isValidElement);
          return (
            <figure className="guide-flow">
              <figcaption>
                <Workflow size={17} aria-hidden="true" />
                {heading}
              </figcaption>
              {list}
            </figure>
          );
        },
        table: ({ children }) => (
          <div
            className="doc-table"
            role="group"
            aria-label={t("可横向滚动的表格", "Horizontally scrollable table")}
            tabIndex={0}
            onKeyDown={(event) => {
              const { currentTarget, key, target } = event;
              if (
                target !== currentTarget ||
                currentTarget.scrollWidth <= currentTarget.clientWidth ||
                (key !== "ArrowLeft" && key !== "ArrowRight")
              )
                return;
              event.preventDefault();
              currentTarget.scrollLeft += key === "ArrowRight" ? 48 : -48;
            }}
          >
            <table>{children}</table>
          </div>
        ),
        pre: ({ children }) => {
          const code = isValidElement<{ children?: string; className?: string }>(children)
            ? children.props
            : undefined;
          const value = code?.children ?? "";
          const language = code?.className?.replace(/^language-/, "") ?? "";
          return (
            <div className="doc-code">
              <div className="doc-code-toolbar">
                <span>{language.toUpperCase() || t("代码", "Code")}</span>
                <CopyButton value={value} />
              </div>
              <pre tabIndex={0} aria-label={t("代码示例", "Code example")}>
                <Suspense fallback={children}>
                  <CodeTokens value={value} language={language} />
                </Suspense>
              </pre>
            </div>
          );
        },
      }}
    >
      {imageLines(chapter.markdown)}
    </ReactMarkdown>
  );
});
