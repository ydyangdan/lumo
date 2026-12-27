import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentProps } from "react";
import type { ElementContent, RootContent } from "hast";
import { parseMarkdown } from "@lumo/markdown/parse";
import { MarkdownCodeBlock, MarkdownContent, MarkdownTable } from "@lumo/markdown/render";
import { shareMaskToken, type ShareMessage } from "@lumo/protocol/conversation-share";

const redactedDestinations = [
  "【含敏感参数的链接】",
  "【私有链接】",
  "【本机路径】",
  "【链接】",
  shareMaskToken,
];

// Some saved snapshots have a redacted destination with no closing parenthesis.
const redactedLink =
  /\[([^[\]\r\n]{1,500})\]\((【(?:含敏感参数的链接|私有链接|本机路径|链接|已遮盖)】)\)?/g;
const maskClass = "share-mask";
const maskText = { type: "text", value: shareMaskToken } as const;

function MaskedText({ text }: { text: string }) {
  return text
    .split(shareMaskToken)
    .map((part, index) =>
      index === 0
        ? part
        : jsxs(
            Fragment,
            { children: [jsx("mark", { className: maskClass, children: shareMaskToken }), part] },
            index,
          ),
    );
}

function publicText(text: string, preserveBreaks: boolean): ElementContent[] {
  const mask = (value: string): ElementContent[] =>
    value.split(shareMaskToken).flatMap((part, index): ElementContent[] => [
      ...(index
        ? [
            {
              type: "element" as const,
              tagName: "mark",
              properties: { className: [maskClass] },
              children: [maskText],
            },
          ]
        : []),
      ...(part ? [{ type: "text" as const, value: part }] : []),
    ]);
  if (!preserveBreaks) return mask(text);
  return text
    .split("\n")
    .flatMap((line, index): ElementContent[] => [
      ...(index ? [{ type: "element" as const, tagName: "br", properties: {}, children: [] }] : []),
      ...mask(line),
    ]);
}

function prepareNode(node: RootContent, breaks: boolean): RootContent[] {
  if (node.type === "text") {
    if (!node.value.trim()) return [node];
    return publicText(node.value.replace(redactedLink, "$1 $2"), breaks);
  }
  if (node.type !== "element" || node.tagName === "pre" || node.tagName === "code") return [node];
  return [
    {
      ...node,
      children: node.children.flatMap((child) => prepareNode(child, breaks)) as ElementContent[],
    },
  ];
}

function ShareLink({ href = "", children }: ComponentProps<"a">) {
  const redacted = redactedDestinations.find((label) => href === encodeURI(label));
  if (redacted)
    return jsxs(Fragment, { children: [children, " ", jsx(MaskedText, { text: redacted })] });
  const url = /^https?:\/\//i.test(href) ? URL.parse(href) : null;
  if (!url || url.username || url.password) return children;
  return jsx("a", { href: url.href, rel: "nofollow noreferrer", children });
}

const components = {
  a: ShareLink,
  // Snapshots contain text, so display the description without loading remote media.
  img: ({ alt = "" }: ComponentProps<"img">) => jsx(MaskedText, { text: alt }),
  code: ({ children, ...props }: ComponentProps<"code">) =>
    jsx("code", {
      ...props,
      children: typeof children === "string" ? jsx(MaskedText, { text: children }) : children,
    }),
};

export function shareMarkdown({ text, role }: ShareMessage, zh = true) {
  try {
    const tree = parseMarkdown(text);
    tree.children = tree.children.flatMap((node) => prepareNode(node, role === "user"));
    return renderToStaticMarkup(
      jsx(MarkdownContent, {
        tree,
        components: {
          ...components,
          table: (props) =>
            jsx(MarkdownTable, { ...props, label: zh ? "消息表格" : "Message table" }),
          pre: (props) =>
            jsx(MarkdownCodeBlock, {
              ...props,
              plainTextLabel: zh ? "纯文本" : "Plain text",
              renderText: (text) => jsx(MaskedText, { text }),
            }),
        },
      }),
    );
  } catch {
    return renderToStaticMarkup(
      jsx("div", {
        className: "body-plain",
        children: jsx(MaskedText, { text }),
      }),
    );
  }
}
