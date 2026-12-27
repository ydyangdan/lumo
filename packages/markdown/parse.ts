import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import type { Root, RootContent } from "hast";

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype, { allowDangerousHtml: true });

/** Shared CommonMark/GFM pipeline for history and the streaming worker. Raw
 * HTML remains literal text; generated Markdown never becomes executable HTML. */
export function parseMarkdown(text: string): Root {
  const tree = processor.runSync(processor.parse(text)) as Root;
  const clean = (node: Root | RootContent) => {
    // CommonMark treats the separator before .lumo as an escaped dot. Restore
    // the literal label only when it spells the link's own Windows path.
    if (node.type === "element" && node.tagName === "a" && node.children.length === 1) {
      const label = node.children[0];
      const href = node.properties.href;
      if (
        label.type === "text" &&
        label.position &&
        typeof href === "string" &&
        /^[a-z]:\//i.test(href)
      ) {
        const raw = text.slice(label.position.start.offset, label.position.end.offset);
        if (raw.includes("\\")) {
          try {
            if (raw.replaceAll("\\", "/") === decodeURI(href)) label.value = raw;
          } catch {
            // Leave malformed links to the normal Markdown renderer.
          }
        }
      }
    }
    delete node.position;
    if ("children" in node)
      node.children = node.children.map((child) => {
        if (child.type === "raw") return { type: "text" as const, value: child.value };
        clean(child);
        return child;
      }) as typeof node.children;
  };
  clean(tree);
  return tree;
}
