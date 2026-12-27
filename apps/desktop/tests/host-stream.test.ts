import { expect, it, vi } from "vitest";
import { createHostStream, type StoredHostEvent, type HostReplay } from "../src/lib/host-stream";

const event = (sequence: number, text = String(sequence)): StoredHostEvent => ({
  sequence,
  commandId: "run",
  sessionId: "session",
  kind: "agent.text",
  data: { text },
  at: sequence,
});
const delivery = (e: StoredHostEvent) => ({
  sequence: e.sequence,
  event: {
    runId: e.commandId,
    sessionId: e.sessionId,
    kind: e.kind.slice(6),
    data: e.data,
  },
});
const page = (events: StoredHostEvent[], cursor = 0, hasMore = false): HostReplay => ({
  events,
  nextCursor: events.at(-1)?.sequence || cursor,
  hasMore,
  snapshotRequired: false,
});

it("backs off at rest and catches a missing final live event when work starts", async () => {
  vi.useFakeTimers();
  try {
    let cursor = 0;
    let delay = 30000;
    const durable: StoredHostEvent[] = [];
    const replay = vi.fn(async (from: number) =>
      page(
        durable.filter((record) => record.sequence > from),
        from,
      ),
    );
    const stream = createHostStream({
      cursor: () => cursor,
      replay,
      apply: (record) => {
        cursor = record.sequence;
      },
      error: (error) => {
        throw error;
      },
    });
    stream.startPolling(() => delay);
    await vi.advanceTimersByTimeAsync(15000);
    expect(replay).not.toHaveBeenCalled();
    delay = 1500;
    stream.wakePolling();
    await vi.advanceTimersByTimeAsync(0);
    expect(replay).toHaveBeenCalledTimes(1);
    durable.push({ ...event(1), kind: "agent.done" });
    await vi.advanceTimersByTimeAsync(1500);
    expect(cursor).toBe(1);
    delay = 30000;
    await vi.advanceTimersByTimeAsync(1500);
    const calls = replay.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30000);
    expect(replay).toHaveBeenCalledTimes(calls + 1);
    stream.stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(replay).toHaveBeenCalledTimes(calls + 1);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves immediate polling and the fixed interval for numeric callers", async () => {
  vi.useFakeTimers();
  try {
    const replay = vi.fn(async () => page([]));
    const stream = createHostStream({
      cursor: () => 0,
      replay,
      apply: () => {},
      error: (error) => {
        throw error;
      },
    });
    stream.startPolling(80);
    expect(replay).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(79);
    expect(replay).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(replay).toHaveBeenCalledTimes(2);
    stream.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("uses live output instead of polling and promptly recovers a missing final event", async () => {
  vi.useFakeTimers();
  try {
    let cursor = 0;
    const records: StoredHostEvent[] = [];
    const replay = vi.fn(async (from: number) =>
      page(
        records.filter((record) => record.sequence > from),
        from,
      ),
    );
    const stream = createHostStream({
      cursor: () => cursor,
      replay,
      apply: (record) => {
        cursor = record.sequence;
      },
      error: (error) => {
        throw error;
      },
    });
    stream.startPolling(() => 1500);
    for (let sequence = 1; sequence <= 60; sequence++) {
      await vi.advanceTimersByTimeAsync(1000);
      stream.receive(delivery(event(sequence)));
    }
    expect(replay).not.toHaveBeenCalled();
    records.push({ ...event(61), kind: "agent.done" });
    await vi.advanceTimersByTimeAsync(1499);
    expect(replay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(replay).toHaveBeenCalledOnce();
    expect(cursor).toBe(61);
    stream.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("fills receipt gaps before live deltas and applies replay/live duplicates once", async () => {
  let cursor = 0;
  const applied: StoredHostEvent[] = [];
  const errors: unknown[] = [];
  const all = [
    { ...event(1), kind: "command.accepted" },
    { ...event(2), kind: "command.running" },
    event(3, "hello"),
    { ...event(4), kind: "agent.usage" },
  ];
  const stream = createHostStream({
    cursor: () => cursor,
    replay: async (c) =>
      page(
        all.filter((e) => e.sequence > c),
        c,
      ),
    apply: (e) => {
      applied.push(e);
      cursor = e.sequence;
    },
    error: (e) => errors.push(e),
  });
  stream.receive(delivery(all[3]));
  await stream.sync();
  stream.receive(delivery(all[2]));
  await stream.sync();
  expect(applied.map((e) => e.sequence)).toEqual([1, 2, 3, 4]);
  expect(errors).toEqual([]);
  stream.stop();
});
it("replays only the suffix of an atomically saved transcript/cursor", async () => {
  let snapshot = { text: "first", cursor: 2 };
  const all = [event(1, "ignored"), event(2, "first"), event(3, " second")];
  const stream = createHostStream({
    cursor: () => snapshot.cursor,
    replay: async (c) =>
      page(
        all.filter((e) => e.sequence > c),
        c,
      ),
    apply: (e) => {
      snapshot = { text: snapshot.text + e.data.text, cursor: e.sequence };
    },
    error: (e) => {
      throw e;
    },
  });
  await stream.sync();
  stream.receive(delivery(all[2]));
  expect(snapshot).toEqual({ text: "first second", cursor: 3 });
  stream.stop();
});
it("serializes an out-of-order live stream with in-flight paged recovery", async () => {
  let cursor = 0,
    release!: (p: HostReplay) => void;
  const applied: number[] = [];
  let calls = 0;
  const stream = createHostStream({
    cursor: () => cursor,
    replay: async (c) =>
      ++calls === 1
        ? await new Promise<HostReplay>((r) => (release = r))
        : page(
            [event(2), event(3)].filter((e) => e.sequence > c),
            c,
          ),
    apply: (e) => {
      applied.push(e.sequence);
      cursor = e.sequence;
    },
    error: (e) => {
      throw e;
    },
  });
  const sync = stream.sync();
  stream.receive(delivery(event(3)));
  stream.receive(delivery(event(2)));
  release(page([event(1)], 0, true));
  await sync;
  expect(applied).toEqual([1, 2, 3]);
  expect(cursor).toBe(3);
  stream.stop();
});
it("keeps the snapshot intact if the durable horizon expired or pages have gaps", async () => {
  let cursor = 5;
  const errors: unknown[] = [];
  const stream = createHostStream({
    cursor: () => cursor,
    replay: async () => ({
      events: [],
      nextCursor: 20,
      hasMore: false,
      snapshotRequired: true,
    }),
    apply: (e) => {
      cursor = e.sequence;
    },
    error: (e) => errors.push(e),
  });
  await stream.sync();
  expect(cursor).toBe(5);
  expect(String(errors[0])).toContain("不会重复执行");
  stream.stop();
  const gaps = createHostStream({
    cursor: () => cursor,
    replay: async () => page([event(7)], 5),
    apply: (e) => {
      cursor = e.sequence;
    },
    error: (e) => errors.push(e),
  });
  await gaps.sync();
  expect(cursor).toBe(5);
  expect(String(errors[1])).toContain("缺失");
  gaps.stop();
});
it("yields during long recovery and does not apply a response after disposal", async () => {
  let cursor = 0;
  const events = Array.from({ length: 130 }, (_, i) => event(i + 1));
  const stream = createHostStream({
    cursor: () => cursor,
    replay: async (c) =>
      page(
        events.filter((e) => e.sequence > c),
        c,
      ),
    apply: (e) => {
      cursor = e.sequence;
    },
    error: (e) => {
      throw e;
    },
  });
  await stream.sync();
  expect(cursor).toBe(130);
  stream.stop();
  let release!: (value: HostReplay) => void;
  const stopped = createHostStream({
    cursor: () => cursor,
    replay: () => new Promise<HostReplay>((r) => (release = r)),
    apply: (e) => {
      cursor = e.sequence;
    },
    error: (e) => {
      throw e;
    },
  });
  const job = stopped.sync();
  stopped.stop();
  release(page([event(131)], 130));
  await job;
  expect(cursor).toBe(130);
});

it("lets input run between costly events even when replay returns a short page", async () => {
  let cursor = 0;
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const stream = createHostStream({
    cursor: () => cursor,
    replay: async () => page([event(1), event(2), event(3)]),
    apply: (record) => {
      cursor = record.sequence;
      elapsed += 5;
    },
    error: (error) => {
      throw error;
    },
  });
  try {
    const replay = stream.replay();
    await Promise.resolve();
    expect(cursor).toBe(2);
    await replay;
    expect(cursor).toBe(3);
  } finally {
    stream.stop();
    clock.mockRestore();
  }
});

it("defers a live burst to ordered replay once the input time budget is spent", async () => {
  let cursor = 0;
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const records = [
    event(1, "你"),
    event(2, "好"),
    event(3, "！"),
    { ...event(4), kind: "agent.done" },
  ];
  const replay = vi.fn(async (from: number) =>
    page(
      records.filter((record) => record.sequence > from),
      from,
    ),
  );
  const applied: StoredHostEvent[] = [];
  const stream = createHostStream({
    cursor: () => cursor,
    replay,
    apply: (record) => {
      applied.push(record);
      cursor = record.sequence;
      elapsed += 5;
    },
    error: (error) => {
      throw error;
    },
  });
  try {
    for (const record of records) stream.receive(delivery(record));
    // Live delivery used to apply the complete burst before input could run.
    expect(applied).toEqual(
      records.slice(0, 2).map((record) => ({ ...record, at: expect.any(Number) })),
    );
    expect(replay).toHaveBeenCalledOnce();
    expect(replay).toHaveBeenCalledWith(2);
    await stream.replay();
    expect(applied.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4]);
    expect(
      applied
        .filter(({ kind }) => kind === "agent.text")
        .map(({ data }) => data.text)
        .join(""),
    ).toBe("你好！");
    expect(applied.at(-1)?.kind).toBe("agent.done");
  } finally {
    stream.stop();
    clock.mockRestore();
  }
});

it("shares the replay budget with buffered live events and stops projecting on disposal", async () => {
  let cursor = 0;
  let elapsed = 0;
  let release!: (value: HostReplay) => void;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const stream = createHostStream({
    cursor: () => cursor,
    replay: () => new Promise<HostReplay>((resolve) => (release = resolve)),
    apply: (record) => {
      cursor = record.sequence;
      elapsed += 5;
    },
    error: (error) => {
      throw error;
    },
  });
  try {
    const replay = stream.replay();
    stream.receive(delivery(event(2)));
    stream.receiveRecord(event(3));
    release(page([event(1)]));
    await Promise.resolve();
    expect(cursor).toBe(2);
    stream.stop();
    await replay;
    expect(cursor).toBe(2);
  } finally {
    stream.stop();
    clock.mockRestore();
  }
});

it("restores an expired projection then applies only its suffix including buffered live events", async () => {
  const { initial } = await import("../src/lib/hub-defaults");
  let cursor = 1,
    release!: (value: import("../src/lib/host-stream").HostCheckpoint) => void;
  const applied: number[] = [],
    errors: unknown[] = [];
  let restores = 0;
  const stream = createHostStream({
    cursor: () => cursor,
    replay: async (c) =>
      c < 4
        ? { events: [], nextCursor: 4, hasMore: false, snapshotRequired: true }
        : page(
            [event(6), event(7)].filter((e) => e.sequence > c),
            c,
          ),
    snapshot: () => new Promise((r) => (release = r)),
    restore: (s) => {
      cursor = s.hostEventCursor!;
      restores++;
    },
    apply: (e) => {
      applied.push(e.sequence);
      cursor = e.sequence;
    },
    error: (e) => errors.push(e),
  });
  const job = stream.sync();
  await Promise.resolve();
  stream.receive(delivery(event(5)));
  stream.receive(delivery(event(7)));
  stream.receive(delivery(event(6)));
  release({
    cursor: 5,
    snapshot: { ...initial, hostEventCursor: 5 },
    createdAt: 0,
  });
  await job;
  expect(cursor).toBe(7);
  expect(restores).toBe(1);
  expect(applied).toEqual([6, 7]);
  expect(errors).toEqual([]);
  stream.stop();
});
it("rejects an obsolete, mismatched or non-integer recovery cursor without replacing the projection", async () => {
  const { initial } = await import("../src/lib/hub-defaults");
  for (const [cursorIn, snapshotCursor] of [
    [3, 3],
    [5, 4],
    [NaN, NaN],
    [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 1],
  ]) {
    let cursor = 1,
      restored = false;
    const errors: unknown[] = [];
    const stream = createHostStream({
      cursor: () => cursor,
      replay: async () => ({
        events: [],
        nextCursor: 4,
        hasMore: false,
        snapshotRequired: true,
      }),
      snapshot: async () => ({
        cursor: cursorIn,
        snapshot: { ...initial, hostEventCursor: snapshotCursor },
        createdAt: 0,
      }),
      restore: (s) => {
        restored = true;
        cursor = s.hostEventCursor!;
      },
      apply: (e) => {
        cursor = e.sequence;
      },
      error: (e) => errors.push(e),
    });
    await stream.sync();
    expect(restored).toBe(false);
    expect(cursor).toBe(1);
    expect(String(errors[0])).toContain("快照游标无效");
    stream.stop();
  }
});
it("does not restore an in-flight snapshot after disposal or claim success if restore failed", async () => {
  const { initial } = await import("../src/lib/hub-defaults");
  let cursor = 1,
    release!: (value: import("../src/lib/host-stream").HostCheckpoint) => void;
  let restored = false;
  const errors: unknown[] = [];
  const options = {
    cursor: () => cursor,
    replay: async () => ({
      events: [],
      nextCursor: 4,
      hasMore: false,
      snapshotRequired: true,
    }),
    apply: (e: StoredHostEvent) => {
      cursor = e.sequence;
    },
    error: (e: unknown) => errors.push(e),
  };
  const stream = createHostStream({
    ...options,
    snapshot: () => new Promise((r) => (release = r)),
    restore: () => {
      restored = true;
    },
  });
  const job = stream.sync();
  await Promise.resolve();
  stream.stop();
  release({
    cursor: 5,
    snapshot: { ...initial, hostEventCursor: 5 },
    createdAt: 0,
  });
  await job;
  expect(restored).toBe(false);
  expect(cursor).toBe(1);
  const broken = createHostStream({
    ...options,
    snapshot: async () => ({
      cursor: 5,
      snapshot: { ...initial, hostEventCursor: 5 },
      createdAt: 0,
    }),
    restore: () => {
      throw Error("fixture invalid projection");
    },
  });
  await broken.sync();
  expect(cursor).toBe(1);
  expect(String(errors[0])).toContain("invalid projection");
  broken.stop();
});
