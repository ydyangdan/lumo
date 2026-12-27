import { t as translate, useLocale } from "../lib/i18n";
import {
  memo,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { urlAttributes } from "html-url-attributes";
import type { Element, Root, RootContent } from "hast";
import { parseLumoLink } from "@lumo/protocol/lumo-links";
import { MermaidDiagram, isMermaid } from "@lumo/ui/mermaid";
import { markdownCache } from "../lib/markdown-cache";
import { artifactPath, artifactUrlTransform } from "../lib/file-preview";
import { ArtifactLink } from "./ArtifactPreview";
import { MarkdownImage, MarkdownImageSession } from "./MarkdownImage";
import { Button } from "@lumo/ui";
import { Check, Copy } from "lucide-react";
import { FileTypeIcon } from "./FileTypeIcon";
import { useHub } from "../lib/store";
import { errorText } from "../lib/bridge";
import { highlightMessageMentions } from "../lib/message-mentions";
import { useConversationSource } from "../lib/conversation-source";
import { ConversationFindContext, findBlockKey } from "../lib/conversation-find-context";
import { markConversationMatches } from "../lib/conversation-find-markdown";
import { openLumoLink } from "../lib/lumo-navigation";
import {
  MarkdownContent,
  MarkdownCodeBlock as SharedMarkdownCodeBlock,
  MarkdownTable as SharedMarkdownTable,
  readMarkdownCode,
} from "@lumo/markdown/render";
import "../message-mentions.less";

export function MarkdownCodeBlock({ children, className }: ComponentProps<"pre">) {
  const code = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code.current?.textContent || "");
      setCopied(true);
    } catch (error) {
      useHub
        .getState()
        .notify(translate("复制代码失败：", "Could not copy code: ") + errorText(error));
    }
  };
  const { source, language } = readMarkdownCode(children);
  if (source !== undefined && isMermaid(source, language))
    return <MermaidDiagram source={source.trimEnd()} />;
  return (
    <SharedMarkdownCodeBlock
      className={className}
      codeRef={code}
      plainTextLabel={translate("纯文本", "Plain text")}
      actions={
        <Button
          type="button"
          className="markdown-code-copy"
          aria-label={translate("复制代码", "Copy code")}
          title={copied ? translate("已复制", "Copied") : translate("复制代码", "Copy code")}
          onClick={() => void copy()}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
        </Button>
      }
    >
      {children}
    </SharedMarkdownCodeBlock>
  );
}

function MarkdownTable({ children }: ComponentProps<"table">) {
  return (
    <SharedMarkdownTable label={translate("消息表格", "Message Table")}>
      {children}
    </SharedMarkdownTable>
  );
}

function safeTree(root: Root, remote: boolean, appLinks: boolean): Root {
  const visit = (node: RootContent): RootContent => {
    if (node.type !== "element") return node;
    const properties = { ...node.properties };
    for (const [key, tags] of Object.entries(urlAttributes)) {
      if (!(key in properties) || (tags && !tags.includes(node.tagName))) continue;
      const value = String(properties[key] || "");
      if (/^lumo:/i.test(value)) {
        const allowed = node.tagName === "a" && key === "href" && appLinks && parseLumoLink(value);
        if (node.tagName === "a" && key === "href" && !allowed)
          return {
            ...node,
            tagName: "span",
            properties: {},
            children: node.children.map(visit) as typeof node.children,
          };
        properties[key] = allowed ? value : undefined;
        continue;
      }
      if (remote && node.tagName === "a" && key === "href" && !value.startsWith("//")) {
        const path = artifactPath(value);
        if (path) properties["data-file-icon-path"] = path;
      }
      properties[key] = remote
        ? /^https?:\/\//i.test(value)
          ? value
          : ""
        : artifactUrlTransform(value);
    }
    return { ...node, properties, children: node.children.map(visit) as typeof node.children };
  };
  return { ...root, children: root.children.map(visit) };
}
type MarkdownLinkProps = ComponentProps<"a"> & { "data-file-icon-path"?: string };

function RemoteLink({ href, children, "data-file-icon-path": path }: MarkdownLinkProps) {
  return href && /^https?:\/\//i.test(href) ? (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ) : (
    <span
      className={path ? "message-file-link" : undefined}
      title={translate(
        "文件保存在执行电脑，请在远程会话中查看",
        "File saved on the active computer. Please see it in a remote session",
      )}
    >
      {path && <FileTypeIcon path={path} size={14} />}
      {children}
    </span>
  );
}

const RemoteMarkdown = createContext(false);
const MarkdownTail = createContext<ReactNode>(null);
const tailTag = "lumo-message-tail";
const tailContainers = new Set(["p", "ol", "ul", "li", "blockquote"]);

function MessageTail() {
  return useContext(MarkdownTail);
}

function appendMarkdownTail<T extends Root | Element>(parent: T): T {
  const children = [...parent.children];
  const end = children.findLastIndex((node) => node.type !== "text" || !!node.value.trim());
  const last = children[end];
  if (last?.type === "element" && tailContainers.has(last.tagName))
    children[end] = appendMarkdownTail(last);
  else
    children.splice(end + 1, 0, {
      type: "element",
      tagName: tailTag,
      properties: {},
      children: [],
    });
  return { ...parent, children };
}

function LocalMarkdownLink({ href, children }: MarkdownLinkProps) {
  return (
    <ArtifactLink href={href} showFileIcon>
      {children}
    </ArtifactLink>
  );
}

function AppMarkdownLink({ href = "", children, "data-file-icon-path": path }: MarkdownLinkProps) {
  const remote = useContext(RemoteMarkdown);
  const source = useConversationSource();
  const target = parseLumoLink(href);
  if (!href)
    return path ? (
      <RemoteLink data-file-icon-path={path}>{children}</RemoteLink>
    ) : (
      <span>{children}</span>
    );
  if (!target)
    return remote ? (
      <RemoteLink href={href}>{children}</RemoteLink>
    ) : (
      <LocalMarkdownLink href={href}>{children}</LocalMarkdownLink>
    );
  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        if (remote && !source)
          useHub
            .getState()
            .notify(
              translate(
                "请在来源电脑上的 Lumo 查看这项内容。",
                "Read this on the source computer Lumo.",
              ),
            );
        else openLumoLink(target, source?.deviceId);
      }}
      onAuxClick={(event) => event.preventDefault()}
    >
      {children}
    </a>
  );
}

type RenderMode = "local" | "remote" | "local-app" | "remote-app";
const rendered = new WeakMap<Root, Partial<Record<RenderMode, ReactNode>>>();
export function renderParsedMarkdown(
  tree: Root,
  remote: boolean,
  mentionNames?: readonly string[],
  appLinks = false,
): ReactNode {
  const key: RenderMode = `${remote ? "remote" : "local"}${appLinks ? "-app" : ""}`;
  let cache = rendered.get(tree);
  if (mentionNames === undefined && cache?.[key]) return cache[key];
  const safe = safeTree(tree, remote, appLinks);
  const components = {
    a: appLinks ? AppMarkdownLink : remote ? RemoteLink : LocalMarkdownLink,
    pre: MarkdownCodeBlock,
    img: MarkdownImage,
    table: MarkdownTable,
    [tailTag]: MessageTail,
  };
  const content = (
    <MarkdownContent
      tree={mentionNames === undefined ? safe : highlightMessageMentions(safe, mentionNames)}
      components={components}
    />
  );
  if (mentionNames !== undefined) return content;
  if (!cache) {
    cache = {};
    rendered.set(tree, cache);
  }
  cache[key] = content;
  return content;
}

export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  remote = false,
  streaming = false,
  mentionNames,
  sessionId,
  messageBody,
  shareExclude,
  appLinks = false,
  tail,
  messageId,
  blockId,
}: {
  text: string;
  remote?: boolean;
  streaming?: boolean;
  mentionNames?: readonly string[];
  sessionId?: string;
  messageBody?: boolean;
  shareExclude?: boolean;
  appLinks?: boolean;
  tail?: ReactNode;
  messageId?: string;
  blockId?: string;
}) {
  useLocale();
  const container = useRef<HTMLDivElement>(null);
  const stream = useMemo(
    () => (streaming ? markdownCache.createStream() : undefined),
    [streaming, sessionId, messageId, blockId],
  );
  const complete = useMemo(
    () => (streaming ? undefined : markdownCache.parse(text)),
    [text, streaming],
  );
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = container.current;
    if (!node || complete) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      {
        root: node.closest(".conversation-scroll"),
        rootMargin: streaming ? "600px 0px" : "2300px 0px",
      },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [complete, streaming]);
  const parsed = useSyncExternalStore(
    useMemo(
      () => (listener: () => void) => {
        if (!complete && !visible) return () => {};
        if (stream) return stream.subscribe(text, listener);
        return markdownCache.subscribe(text, listener, () => {
          const node = container.current;
          const viewport = node?.closest(".conversation-scroll");
          if (!node || !viewport) return false;
          const bounds = node.getBoundingClientRect();
          const frame = viewport.getBoundingClientRect();
          return bounds.bottom > frame.top && bounds.top < frame.bottom;
        });
      },
      [text, complete, visible, stream],
    ),
    () => (stream ? stream.read(text) : (complete ?? markdownCache.readComplete(text))),
    () => complete,
  );
  const hasTail = !!tail;
  const find = useContext(ConversationFindContext);
  const blockKey = messageId ? findBlockKey(messageId, blockId) : undefined;
  const query = blockKey && find?.blocks.has(blockKey) ? find.query : "";
  const occurrence =
    blockKey && find?.active?.key === blockKey ? find.active.occurrence : undefined;
  const content = useMemo(() => {
    if (!parsed) return null;
    const tree = query ? markConversationMatches(parsed.tree, query, occurrence) : parsed.tree;
    return renderParsedMarkdown(
      hasTail ? appendMarkdownTail(tree) : tree,
      remote,
      mentionNames,
      appLinks,
    );
  }, [parsed, remote, mentionNames, appLinks, hasTail, query, occurrence]);
  // Retain the latest parsed revision while the worker catches up. Appending
  // raw table/code tails and replacing them a frame later changes height twice
  // per token. The first unparsed text remains readable if workers are absent.
  const readingId = messageBody && blockKey ? `message-reading-${blockKey}` : undefined;
  return (
    <div
      ref={container}
      id={readingId}
      data-conversation-reading={readingId ? "" : undefined}
      className={`markdown${streaming ? " is-streaming" : ""}`}
      data-message-body={messageBody || undefined}
      data-share-exclude={shareExclude || undefined}
    >
      <MarkdownImageSession.Provider key="formatted" value={sessionId}>
        <RemoteMarkdown.Provider value={remote}>
          <MarkdownTail.Provider value={tail}>{content}</MarkdownTail.Provider>
        </RemoteMarkdown.Provider>
      </MarkdownImageSession.Provider>
      <span key="pending" className="markdown-pending">
        {content ? (
          ""
        ) : (
          <>
            {text}
            {tail}
          </>
        )}
      </span>
    </div>
  );
});
