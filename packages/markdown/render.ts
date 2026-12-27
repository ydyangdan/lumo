import {
  Children,
  cloneElement,
  isValidElement,
  useMemo,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { Code2 } from "lucide-react";
import { toJsxRuntime, type Components } from "hast-util-to-jsx-runtime";
import type { Root } from "hast";
import { codeColors, codeLanguageLabel, highlightCode } from "./code-highlight.ts";

export function readMarkdownCode(children: ReactNode) {
  const child = Children.toArray(children)[0];
  const element = isValidElement<{ className?: string; children?: ReactNode }>(child)
    ? child
    : undefined;
  return {
    element,
    source: typeof element?.props.children === "string" ? element.props.children : undefined,
    language: /(?:^|\s)language-([^\s]+)/.exec(element?.props.className || "")?.[1] || "",
  };
}

export function MarkdownCodeBlock({
  children,
  className,
  plainTextLabel = "纯文本",
  codeRef,
  actions,
  renderText,
}: ComponentProps<"pre"> & {
  plainTextLabel?: string;
  codeRef?: Ref<HTMLPreElement>;
  actions?: ReactNode;
  renderText?: (text: string) => ReactNode;
}) {
  const { element, source, language } = readMarkdownCode(children);
  const chunks = useMemo(
    () => (source === undefined ? undefined : highlightCode(source, language)),
    [source, language],
  );
  const content =
    element && source !== undefined && (renderText || chunks?.some((chunk) => chunk.tone))
      ? cloneElement(
          element,
          undefined,
          chunks
            ? chunks.map(({ text, tone }, index) => {
                const value = renderText ? renderText(text) : text;
                return tone
                  ? jsx(
                      "span",
                      {
                        style: { color: `var(--code-${tone}, ${codeColors[tone]})` },
                        children: value,
                      },
                      index,
                    )
                  : jsx(Fragment, { children: value }, index);
              })
            : renderText?.(source),
        )
      : children;
  return jsxs("div", {
    className: "markdown-code-block",
    children: [
      jsxs("div", {
        className: "markdown-code-toolbar",
        children: [
          jsxs("span", {
            className: "markdown-code-language",
            children: [
              jsx(Code2, { size: 15, "aria-hidden": true }),
              codeLanguageLabel(language) || plainTextLabel,
            ],
          }),
          actions,
        ],
      }),
      jsx("pre", { className, ref: codeRef, children: content }),
    ],
  });
}

export function MarkdownTable({
  children,
  label = "消息表格",
}: ComponentProps<"table"> & { label?: string }) {
  const head = Children.toArray(children)
    .filter(isValidElement<{ children?: ReactNode }>)
    .find((child) => child.type === "thead");
  const row = Children.toArray(head?.props.children)
    .filter(isValidElement<{ children?: ReactNode }>)
    .find((child) => child.type === "tr");
  const columns = Children.toArray(row?.props.children).filter(isValidElement).length;
  return jsx("div", {
    className: "markdown-table-scroll",
    tabIndex: 0,
    role: "group",
    "aria-label": label,
    style: { "--markdown-table-columns": columns } as CSSProperties,
    children: jsx("table", { children }),
  });
}

export function MarkdownContent({
  tree,
  components,
}: {
  tree: Root;
  components?: Partial<Components>;
}) {
  return toJsxRuntime(tree, {
    Fragment,
    jsx,
    jsxs,
    components: { pre: MarkdownCodeBlock, table: MarkdownTable, ...components },
    ignoreInvalidStyle: true,
    passKeys: true,
  });
}
