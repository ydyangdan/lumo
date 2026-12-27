import type { AgentEvent, Snapshot } from "./types";

export type StoredHostEvent = {
  sequence: number;
  commandId: string;
  sessionId: string;
  kind: string;
  data: Record<string, unknown>;
  at: number;
};
export type HostReplay = {
  events: StoredHostEvent[];
  nextCursor: number;
  snapshotRequired: boolean;
  hasMore: boolean;
};
export type HostDelivery = { sequence: number; event: AgentEvent };
export type HostCheckpoint = {
  cursor: number;
  snapshot: Snapshot;
  createdAt: number;
};
type Options = {
  cursor: () => number;
  replay: (cursor: number) => Promise<HostReplay>;
  apply: (event: StoredHostEvent) => void;
  error: (error: unknown) => void;
  snapshot?: () => Promise<HostCheckpoint>;
  restore?: (snapshot: Snapshot) => void;
};

const sliceExpired = (started: number, count: number) =>
  count >= 50 || performance.now() - started >= 8;

/** A single ordered projection for live delivery and durable replay. The
 * session snapshot and cursor must be persisted together by apply(). This
 * deliberately has no independent localStorage cursor that could outrun data. */
export function createHostStream(options: Options) {
  let stopped = false;
  let pumping: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let liveTimer: ReturnType<typeof setTimeout> | undefined;
  let liveStarted = 0;
  let liveCount = 0;
  let pollDelay: (() => number) | undefined;
  let pollingAdaptive = false;
  let lastLiveAt = -Infinity;
  let polling = false;
  let dirty = false;
  const pending = new Map<number, StoredHostEvent>();
  const cursor = () => options.cursor() || 0;
  const apply = (event: StoredHostEvent) => {
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 1)
      throw new Error("宿主事件序号无效");
    if (event.sequence <= cursor()) return;
    if (event.sequence !== cursor() + 1) throw new Error("宿主事件缺失，正在重新读取执行记录");
    options.apply(event);
    if (cursor() !== event.sequence) throw new Error("执行投影未保存对应游标");
  };
  const replay = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    dirty = true;
    if (!pumping) {
      pumping = (async () => {
        let sliceStarted = 0;
        let sliceCount = 0;
        const resetSlice = () => {
          sliceStarted = performance.now();
          sliceCount = 0;
        };
        // Hidden windows must keep consuming events, so yield independently of paint.
        const yieldToInput = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
        const drain = async () => {
          for (const sequence of pending.keys()) if (sequence <= cursor()) pending.delete(sequence);
          while (!stopped && pending.has(cursor() + 1)) {
            if (sliceExpired(sliceStarted, sliceCount)) {
              await yieldToInput();
              resetSlice();
              // A live burst can replace or clear the buffer while this turn yields.
              continue;
            }
            const next = pending.get(cursor() + 1)!;
            apply(next);
            pending.delete(next.sequence);
            sliceCount++;
          }
        };
        do {
          dirty = false;
          const page = await options.replay(cursor());
          if (stopped) return;
          if (page.snapshotRequired) {
            if (!options.snapshot || !options.restore)
              throw new Error(
                "本机执行记录已超出可恢复范围，请保留当前会话并重新加载最新快照；不会重复执行任务。",
              );
            const checkpoint = await options.snapshot();
            if (stopped) return;
            if (
              !Number.isSafeInteger(checkpoint.cursor) ||
              checkpoint.cursor < page.nextCursor ||
              checkpoint.cursor <= cursor() ||
              checkpoint.snapshot.hostEventCursor !== checkpoint.cursor
            )
              throw new Error("宿主恢复快照游标无效，当前会话未被替换");
            options.restore(checkpoint.snapshot);
            if (cursor() !== checkpoint.cursor) throw new Error("恢复投影未保存对应游标");
            resetSlice();
            await drain();
            dirty = true;
            continue;
          }
          if (page.hasMore && !page.events.length) throw new Error("宿主事件分页没有进展");
          resetSlice();
          for (let i = 0; i < page.events.length; i++) {
            apply(page.events[i]);
            sliceCount++;
            if (i + 1 < page.events.length && sliceExpired(sliceStarted, sliceCount)) {
              await yieldToInput();
              resetSlice();
            }
            if (stopped) return;
          }
          if (page.nextCursor !== cursor()) throw new Error("宿主事件游标与分页内容不一致");
          await drain();
          dirty ||= page.hasMore;
        } while (!stopped && dirty);
      })().finally(() => {
        pumping = undefined;
      });
    }
    return pumping;
  };
  // Live delivery keeps polling on errors. Startup and structural mutations
  // await replay directly so they can stop if the projection is incomplete.
  const sync = () => replay().catch(options.error);
  const takeLiveSlot = () => {
    if (liveTimer === undefined) {
      liveStarted = performance.now();
      liveCount = 0;
      liveTimer = setTimeout(() => {
        liveTimer = undefined;
      }, 0);
    }
    if (sliceExpired(liveStarted, liveCount)) return false;
    liveCount++;
    return true;
  };
  const receiveRecord = (event: StoredHostEvent, checkLiveSize: boolean) => {
    if (stopped || event.sequence <= cursor()) return;
    if (checkLiveSize && JSON.stringify(event).length > 32768) {
      void sync();
      return;
    }
    // A burst of live callbacks can also starve input. Once its slice is used
    // up, recover the remaining committed records through the yielding replay.
    if (!pumping && event.sequence === cursor() + 1 && takeLiveSlot()) {
      try {
        apply(event);
        pending.delete(event.sequence);
        lastLiveAt = performance.now();
        if (!pending.size) return;
      } catch (error) {
        options.error(error);
      }
    }
    // Discarded previews are already durable and are recovered by replay.
    if (event.sequence > cursor() && (checkLiveSize || JSON.stringify(event).length <= 32768)) {
      if (pending.size >= 128) pending.clear();
      pending.set(event.sequence, event);
    }
    void sync();
  };
  const poll = async (force = false) => {
    if (stopped || !pollDelay || polling) return;
    clearTimeout(timer);
    const remaining = lastLiveAt + pollDelay() - performance.now();
    if (!force && pollingAdaptive && remaining > 0) {
      timer = setTimeout(poll, remaining);
      return;
    }
    polling = true;
    try {
      await sync();
    } finally {
      polling = false;
      if (!stopped) timer = setTimeout(poll, pollDelay());
    }
  };
  return {
    sync,
    replay,
    receiveRecord(event: StoredHostEvent) {
      receiveRecord(event, true);
    },
    receive(delivery: HostDelivery) {
      receiveRecord(
        {
          sequence: delivery.sequence,
          commandId: delivery.event.runId,
          sessionId: delivery.event.sessionId,
          kind: "agent." + delivery.event.kind,
          data: delivery.event.data,
          at: Date.now(),
        },
        false,
      );
    },
    startPolling(delay: number | (() => number) = 1500) {
      if (stopped || pollDelay) return;
      pollingAdaptive = typeof delay === "function";
      pollDelay = typeof delay === "number" ? () => delay : delay;
      if (typeof delay === "number") void poll();
      else timer = setTimeout(poll, pollDelay());
    },
    wakePolling() {
      if (stopped || !pollDelay || polling) return;
      clearTimeout(timer);
      timer = setTimeout(() => void poll(true), 0);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(liveTimer);
      pending.clear();
    },
  };
}
