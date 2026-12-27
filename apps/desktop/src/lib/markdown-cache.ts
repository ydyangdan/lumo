import type { Root } from "hast";
import { parseMarkdown } from "./markdown-parser";

type Parsed = { text: string; tree: Root };
type StreamPrefix = {
  publish: (parsed: Parsed) => void;
  waitingFor: (prefix: string) => boolean;
};
type Entry = {
  id: number;
  text: string;
  tree?: Root;
  parsed?: Parsed;
  failed?: boolean;
  bytes: number;
  listeners: Map<() => void, () => boolean>;
  streamPrefixes?: Set<StreamPrefix>;
};
const deferWhileScrolling = () => true;
let scrollingUntil = 0;
if (typeof window !== "undefined") {
  const scrolling = (event: Event) => {
    if (event.target instanceof Element && event.target.closest(".conversation-scroll"))
      scrollingUntil = performance.now() + 120;
  };
  window.addEventListener("wheel", scrolling, { passive: true, capture: true });
  window.addEventListener("touchmove", scrolling, { passive: true, capture: true });
}

/** A bounded shared parse cache. Only mounted messages enqueue work. One worker
 * runs at a time, and obsolete queued stream revisions are discarded. */
export class MarkdownCache {
  private entries = new Map<string, Entry>();
  private sequence = 0;
  private worker?: Worker;
  private active?: Entry;
  private timer?: ReturnType<typeof setTimeout>;
  private unavailable = false;
  constructor(
    private limit = 12 * 1024 * 1024,
    private maxEntries = 128,
  ) {}
  read = (text: string) => this.entries.get(text)?.tree;
  readComplete = (text: string) =>
    this.unavailable ? this.parse(text) : this.entries.get(text)?.parsed;
  parse(text: string): Parsed | undefined {
    let entry = this.entries.get(text);
    // Virtual rows mount synchronously during a fling. The worker can format
    // cold text after the viewport has rendered the readable fallback.
    if (!this.unavailable && performance.now() < scrollingUntil) return entry?.parsed;
    if (!entry) {
      entry = { id: ++this.sequence, text, bytes: text.length * 2, listeners: new Map() };
      this.entries.set(text, entry);
    }
    if (!entry.parsed && !entry.failed) {
      try {
        entry.tree = parseMarkdown(text);
        entry.parsed = { text, tree: entry.tree };
        entry.bytes += JSON.stringify(entry.tree).length * 2;
      } catch {
        entry.failed = true;
      }
    }
    return entry.parsed;
  }
  createStream() {
    let previous: Parsed | undefined;
    let current: { text: string; listener: () => void } | undefined;
    const prefix: StreamPrefix = {
      waitingFor: (text) =>
        !!current &&
        current.text !== text &&
        current.text.startsWith(text) &&
        (!previous || previous.text.length < text.length),
      publish: (parsed) => {
        if (!current || !prefix.waitingFor(parsed.text)) return;
        previous = parsed;
        current.listener();
      },
    };
    return {
      read: (text: string) => {
        const exact = this.entries.get(text);
        if (this.unavailable || exact?.failed) return undefined;
        return exact?.parsed ?? (previous && text.startsWith(previous.text) ? previous : undefined);
      },
      subscribe: (text: string, listener: () => void) => {
        if (previous && !text.startsWith(previous.text)) previous = undefined;
        previous = this.entries.get(text)?.parsed ?? previous;
        const subscription = { text, listener };
        current = subscription;
        const stop = this.subscribe(text, () => {
          previous = this.entries.get(text)?.parsed ?? previous;
          listener();
        });
        return () => {
          // A worker already reading this revision can still publish it to this
          // stream after the next token replaces the subscribed text.
          const active = this.active;
          if (active?.text === text) (active.streamPrefixes ??= new Set()).add(prefix);
          if (current === subscription) current = undefined;
          stop();
        };
      },
    };
  }
  subscribe(text: string, listener: () => void, shouldDefer = deferWhileScrolling) {
    let entry = this.entries.get(text);
    if (!entry) {
      entry = { id: ++this.sequence, text, bytes: text.length * 2, listeners: new Map() };
      this.entries.set(text, entry);
    } else {
      this.entries.delete(text);
      this.entries.set(text, entry);
    }
    entry.listeners.set(listener, shouldDefer);
    this.schedule();
    return () => {
      entry.listeners.delete(listener);
      this.trim();
    };
  }
  private trim() {
    let bytes = 0;
    for (const entry of this.entries.values()) bytes += entry.bytes;
    for (const [key, entry] of this.entries) {
      if (bytes <= this.limit && this.entries.size <= this.maxEntries) break;
      if (entry.listeners.size || this.active === entry) continue;
      this.entries.delete(key);
      bytes -= entry.bytes;
    }
    // Unsubscribed unfinished revisions have no value: don't retain an entire
    // succession of growing streamed strings until the next message arrives.
    for (const [key, entry] of this.entries)
      if (!entry.listeners.size && !entry.tree && this.active !== entry) this.entries.delete(key);
  }
  private schedule() {
    if (this.timer || this.active || this.unavailable) return;
    // Let the selected conversation and plain text paint before starting work.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, 0);
  }
  private pump() {
    if (this.active || this.unavailable) return;
    const entry = [...this.entries.values()]
      .reverse()
      .find((e) => e.listeners.size && !e.tree && !e.failed);
    if (!entry) return;
    try {
      if (!this.worker) {
        this.worker = new Worker(new URL("./markdown.worker.ts", import.meta.url), {
          type: "module",
        });
        this.worker.onmessage = ({
          data,
        }: MessageEvent<{ id: number; tree?: Root; failed?: boolean; bytes?: number }>) => {
          const current = this.active;
          if (!current || current.id !== data.id) return;
          const publish = () => {
            if (this.active !== current || this.unavailable) return;
            // Format buffered history before it enters the viewport. A visible
            // message keeps its current layout until the scrolling settles.
            const remaining = scrollingUntil - performance.now();
            if (
              remaining > 0 &&
              ([...(current.streamPrefixes ?? [])].some((prefix) =>
                prefix.waitingFor(current.text),
              ) ||
                [...current.listeners.values()].some((defer) => defer()))
            ) {
              setTimeout(publish, remaining);
              return;
            }
            this.active = undefined;
            current.tree = data.tree;
            if (data.tree) current.parsed = { text: current.text, tree: data.tree };
            current.failed = data.failed;
            current.bytes = data.bytes || current.bytes;
            for (const listener of current.listeners.keys()) listener();
            if (current.parsed)
              for (const prefix of current.streamPrefixes ?? []) prefix.publish(current.parsed);
            current.streamPrefixes = undefined;
            this.trim();
            this.schedule();
          };
          publish();
        };
        this.worker.onerror = () => this.fail();
      }
      this.active = entry;
      this.worker.postMessage({ id: entry.id, text: entry.text });
    } catch {
      this.fail();
    }
  }
  private fail() {
    this.unavailable = true;
    if (this.active) this.active.streamPrefixes = undefined;
    this.active = undefined;
    this.worker?.terminate();
    this.worker = undefined;
    this.trim();
    for (const entry of this.entries.values())
      for (const listener of entry.listeners.keys()) listener();
    // Keep the complete readable plain text if a WebView cannot start workers.
  }
}

export const markdownCache = new MarkdownCache();
