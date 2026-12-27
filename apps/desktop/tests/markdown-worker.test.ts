import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { parseMarkdown } from "../src/lib/markdown-parser";
import { renderParsedMarkdown } from "../src/components/MessageMarkdown";
import { MarkdownCache } from "../src/lib/markdown-cache";
import { MessageMarkdown } from "../src/components/MessageMarkdown";
import { createElement } from "react";

it("formats completed local and remote history on the first render without waiting for a worker or visibility event", () => {
  const text =
    "# 首次切换\n\n**完成**\n\n| 设备 | 状态 |\n| --- | --- |\n| 本机 | 正常 |\n\n```ts\nconst ready = true;\n```";
  for (const remote of [false, true]) {
    const html = renderToStaticMarkup(createElement(MessageMarkdown, { text, remote }));
    expect(html).toContain("<h1>首次切换</h1>");
    expect(html).toContain("<strong>完成</strong>");
    expect(html).toContain("<table>");
    expect(html).toContain('class="markdown-table-scroll" tabindex="0"');
    expect(html).toContain("--markdown-table-columns:2");
    expect(html).toContain('class="language-ts"');
    expect(html).not.toContain("# 首次切换");
  }
});

it("completed history uses its exact text and shares its bounded parse cache with streaming", () => {
  const cache = new MarkdownCache(1024, 2);
  const prefix = cache.parse("**共享前缀**");
  const complete = cache.parse("**共享前缀**\n\n完整的下一段");
  expect(complete?.text).toBe("**共享前缀**\n\n完整的下一段");
  expect(complete).not.toBe(prefix);
  expect(cache.parse(complete!.text)).toBe(complete);
  expect(cache.createStream().read(complete!.text)).toBe(complete);
  for (const text of ["one", "two", "three"]) {
    cache.parse(text);
    cache.subscribe(text, () => {})();
  }
  expect(cache.read("**共享前缀**")).toBeUndefined();
  expect(cache.read("three")).toBeDefined();
});

it("keeps Windows separators before dot folders in local file link labels", () => {
  const path = "C:\\Users\\Alice\\.lumo\\projects\\报告.txt";
  const target = path.replaceAll("\\", "/");
  const html = renderToStaticMarkup(
    renderParsedMarkdown(parseMarkdown("[" + path + "](" + target + ")"), false),
  );
  expect(html).toContain(path);
  expect(html).toContain('data-message-file="' + target + '"');
  const custom = renderToStaticMarkup(
    renderParsedMarkdown(parseMarkdown("[report\\.txt](C:/report.txt)"), false),
  );
  expect(custom).toContain(">report.txt</a>");
});

it("keeps GFM, code, safe URLs and literal raw HTML when parsing outside React", () => {
  const tree = parseMarkdown(
    '**重点**\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- [x] 完成\n\n```ts\nconst x = "<script>";\n```\n\n[安全](https://example.com) [危险](javascript:alert) ![危险图](javascript:alert)\n\n<script>alert(1)</script>',
  );
  const html = renderToStaticMarkup(renderParsedMarkdown(tree, false));
  expect(html).toContain("<strong>重点</strong>");
  expect(html).toContain("<table>");
  expect(html).toContain('type="checkbox"');
  expect(html).toContain("language-ts");
  expect(html).not.toContain('href="javascript:');
  expect(html).not.toContain('src="javascript:');
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
  expect(renderParsedMarkdown(tree, false)).toBe(renderParsedMarkdown(tree, false));
  const remote = renderToStaticMarkup(
    renderParsedMarkdown(parseMarkdown("[本地](report.html) [远程](https://example.com)"), true),
  );
  expect(remote).not.toContain('href="report.html"');
  expect(remote).toContain("https://example.com");
  expect(
    renderToStaticMarkup(
      renderParsedMarkdown(parseMarkdown("服务地址：http://127.0.0.1:1430/"), false),
    ),
  ).toContain('href="http://127.0.0.1:1430/"');
});

it("adds a visible copy action to fenced, unlabelled and indented code while keeping inline code unchanged", () => {
  const source =
    '`inline`\n\n```ts\nconst label = "复制代码";\n```\n\n```\nfirst\nsecond\n```\n\n    indented sample\n';
  const html = renderToStaticMarkup(renderParsedMarkdown(parseMarkdown(source), false));
  expect(html.match(/aria-label="复制代码"/g)).toHaveLength(3);
  expect(html).toContain("TypeScript</span>");
  expect(html).toContain("--code-keyword");
  expect(html).toContain("--code-string");
  const fencedCode = html.match(/<pre><code class="language-ts">([\s\S]*?)<\/code><\/pre>/)?.[1];
  expect(fencedCode?.replace(/<\/?span\b[^>]*>/g, "")).toBe(
    "const label = &quot;复制代码&quot;;\n",
  );
  expect(html).toContain("<pre><code>first\nsecond\n</code></pre>");
  expect(html).toContain("<p><code>inline</code></p>");
  const remote = renderToStaticMarkup(
    renderParsedMarkdown(parseMarkdown("```sh\necho remote\n```"), true),
  );
  expect(remote).toContain('aria-label="复制代码"');
});

it("distinguishes file types on Markdown links without decorating web addresses", () => {
  const tree = parseMarkdown(
    "[store.ts (line 760)](/work/store.ts:760) [lib.rs](C:/src/lib.rs#L499) [外部链接](https://example.org/lib.rs)",
  );
  const local = renderToStaticMarkup(renderParsedMarkdown(tree, false));
  expect(local).toContain('data-message-file="/work/store.ts"');
  expect(local).toContain('class="workspace-file-icon file-icon-blue file-icon-badge"');
  expect(local).toContain('data-file-kind="typescript"');
  expect(local).toContain('data-file-kind="code"');
  expect(local).toContain(">TS</text>");
  expect(local).toContain(
    'href="https://example.org/lib.rs" target="_blank" rel="noreferrer">外部链接</a>',
  );
  const remote = renderToStaticMarkup(renderParsedMarkdown(tree, true, undefined, true));
  expect(remote).toContain('data-file-kind="typescript"');
  expect(remote).not.toContain('href="/work/store.ts:760"');
});

it("keeps the continuation action in the last list item and outside links and code", () => {
  const tail = createElement("button", { type: "button" }, "加载完整消息");
  const render = (text: string) =>
    renderToStaticMarkup(createElement(MessageMarkdown, { text, remote: true, tail }));
  const button = '<button type="button">加载完整消息</button>';
  expect(render("1. 第一项\n2. [第二项](https://example.com)")).toContain(`</a>${button}</li>`);
  expect(render("```sh\necho still-in-fence")).toContain(`</pre></div>${button}`);
  expect(render("段落末尾")).toContain(`段落末尾${button}</p>`);
  expect(renderToStaticMarkup(createElement(MessageMarkdown, { text: "段落末尾" }))).not.toContain(
    button,
  );
});

it("renders app destinations as links only in assistant Markdown and keeps invalid destinations inert", () => {
  const tree = parseMarkdown(
    "[任务](lumo://open/task/example) [未知入口](lumo://open/unknown/example)",
  );
  expect(renderToStaticMarkup(renderParsedMarkdown(tree, false))).toBe(
    "<p><span>任务</span> <span>未知入口</span></p>",
  );
  expect(renderToStaticMarkup(renderParsedMarkdown(tree, false, undefined, true))).toBe(
    '<p><a href="lumo://open/task/example">任务</a> <span>未知入口</span></p>',
  );
});

const workers: FakeWorker[] = [];
class FakeWorker {
  onmessage?: (event: { data: unknown }) => void;
  onerror?: () => void;
  sent: { id: number; text: string }[] = [];
  constructor() {
    workers.push(this);
  }
  postMessage(value: { id: number; text: string }) {
    this.sent.push(value);
  }
  finish() {
    const value = this.sent.at(-1)!;
    this.onmessage?.({ data: { id: value.id, tree: parseMarkdown(value.text), bytes: 100 } });
  }
  terminate() {}
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  workers.length = 0;
});
it("defers Markdown publication during conversation scrolling and publishes after scrolling stops", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const handlers: Record<string, (event: unknown) => void> = {};
  class ScrollTarget {
    closest(selector: string) {
      return selector === ".conversation-scroll" ? this : null;
    }
  }
  vi.stubGlobal("Element", ScrollTarget);
  vi.stubGlobal("window", {
    addEventListener: (name: string, handler: (event: unknown) => void) => {
      handlers[name] = handler;
    },
  });
  vi.stubGlobal("Worker", FakeWorker);
  vi.resetModules();
  const { MarkdownCache: ScrollingCache } = await import("../src/lib/markdown-cache");
  const cache = new ScrollingCache(),
    notify = vi.fn();
  handlers.wheel({ target: new ScrollTarget() });
  const offscreen = vi.fn();
  cache.subscribe("**预渲染的历史正文**", offscreen, () => false);
  vi.advanceTimersByTime(0);
  workers[0].finish();
  expect(cache.readComplete("**预渲染的历史正文**")).toBeDefined();
  expect(offscreen).toHaveBeenCalledOnce();

  const abandoned = cache.createStream();
  const leave = abandoned.subscribe("已离开视口的流式消息", vi.fn());
  vi.advanceTimersByTime(0);
  leave();
  workers[0].finish();
  expect(cache.readComplete("已离开视口的流式消息")).toBeDefined();

  expect(cache.parse("**完整正文**")).toBeUndefined();
  cache.subscribe("**完整正文**", notify);
  vi.advanceTimersByTime(0);
  workers[0].finish();
  expect(cache.read("**完整正文**")).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  handlers.touchmove({ target: new ScrollTarget() });
  vi.advanceTimersByTime(119);
  expect(notify).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(cache.readComplete("**完整正文**")?.text).toBe("**完整正文**");
  expect(notify).toHaveBeenCalledOnce();

  handlers.wheel({ target: new ScrollTarget() });
  expect(cache.parse("# 工作线程失败后的正文")).toBeUndefined();
  cache.subscribe("# 工作线程失败后的正文", notify);
  vi.advanceTimersByTime(0);
  workers[0].onerror?.();
  expect(cache.readComplete("# 工作线程失败后的正文")?.tree.children[0]).toMatchObject({
    tagName: "h1",
  });
});
it("coalesces obsolete streaming revisions and reuses cached parses across remounts", () => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  const cache = new MarkdownCache();
  const stop = cache.subscribe("old revision", () => {});
  stop();
  const notify = vi.fn(),
    leave = cache.subscribe("latest revision", notify);
  vi.runOnlyPendingTimers();
  expect(workers[0].sent.map((v) => v.text)).toEqual(["latest revision"]);
  workers[0].finish();
  expect(notify).toHaveBeenCalledOnce();
  const root = cache.read("latest revision");
  expect(root).toBeDefined();
  leave();
  cache.subscribe("latest revision", () => {});
  vi.runOnlyPendingTimers();
  expect(workers[0].sent).toHaveLength(1);
  expect(cache.read("latest revision")).toBe(root);
});
it("bounds inactive parse history and keeps complete text readable if workers fail", () => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  const cache = new MarkdownCache(1024, 2);
  for (const text of ["one", "two", "three"]) {
    const leave = cache.subscribe(text, () => {});
    vi.runOnlyPendingTimers();
    workers[0].finish();
    leave();
  }
  expect(cache.read("one")).toBeUndefined();
  expect(cache.read("three")).toBeDefined();
  cache.subscribe("new message", () => {});
  vi.runOnlyPendingTimers();
  workers[0].onerror?.();
  expect(cache.read("new message")).toBeUndefined();
  cache.subscribe("complete fallback", () => {});
  vi.runOnlyPendingTimers();
  expect(workers).toHaveLength(1);
});

it("publishes a completed prefix only to the stream that requested it", () => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  const cache = new MarkdownCache();
  const prefix = "| 检查项 | 状态 |\n| --- | --- |\n| A | 已验证 |\n";
  const latest = prefix + "| B | 执行中";
  const stream = cache.createStream();
  const other = cache.createStream();
  const leave = stream.subscribe(prefix, () => {});
  vi.runOnlyPendingTimers();
  leave();
  const notify = vi.fn();
  const unrelated = vi.fn();
  const leaveOther = other.subscribe(prefix + "| C | 等待中", unrelated);
  const leaveLatest = stream.subscribe(latest, notify);
  workers[0].finish();
  expect(notify).toHaveBeenCalledOnce();
  expect(unrelated).not.toHaveBeenCalled();
  expect(stream.read(latest)?.text).toBe(prefix);
  expect(other.read(latest)).toBeUndefined();
  expect(stream.read("replacement")).toBeUndefined();
  leaveOther();
  vi.runOnlyPendingTimers();
  workers[0].finish();
  expect(stream.read(latest)?.text).toBe(latest);
  expect(other.read(latest)).toBe(stream.read(latest));
  workers[0].onerror?.();
  expect(stream.read(latest)).toBeUndefined();
  leaveLatest();
});
