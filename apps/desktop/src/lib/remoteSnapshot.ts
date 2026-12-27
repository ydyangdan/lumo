export const SNAPSHOT_BYTES = 384 * 1024;

type Message = {
  text: string;
  role?: string;
  approval?: unknown;
  blocks?: {
    id: string;
    text: string;
    truncated?: boolean;
    summary?: { label: string; detail: string };
  }[];
};
type Session = {
  id: string;
  messages: Message[];
  queuedMessages?: { text: string }[];
};

// Encryption adds base64 overhead. Leave room below the relay's 1 MiB frame limit.
export function limitSnapshot<T extends { sessions: Session[] }>(
  value: T,
  selected: string,
): T & { truncated?: boolean } {
  const encoder = new TextEncoder();
  const bytes = (item: unknown) => encoder.encode(JSON.stringify(item)).length;
  const originalSize = bytes(value);
  if (originalSize <= SNAPSHOT_BYTES) return value;
  let size = originalSize;
  const fits = () => size <= SNAPSHOT_BYTES;
  const truncated = () => Object.assign(value, { truncated: true });
  const candidates = [
    ...value.sessions.filter((s) => s.id !== selected),
    ...value.sessions.filter((s) => s.id === selected),
  ];
  const lastUserMessage = value.sessions
    .find((session) => session.id === selected)
    ?.messages.findLast((message) => message.role === "user");
  const messages = () => candidates.flatMap((session) => session.messages);
  const shorten = (item: { text: string }, minimum: number, suffix: string) => {
    const next = item.text.slice(0, Math.max(minimum, Math.floor(item.text.length / 2))) + suffix;
    // JSON escaping, non-ASCII UTF-8 and split surrogate pairs all count as
    // encoded JSON strings, rather than an estimate from character lengths.
    size += bytes(next) - bytes(item.text);
    item.text = next;
  };
  const shortenBlock = (block: NonNullable<Message["blocks"]>[number], minimum: number) => {
    shorten(block, minimum, "…[内容已截取]");
    if (block.truncated !== true) {
      size += block.truncated === false ? -1 : ',"truncated":true'.length;
      block.truncated = true;
    }
  };
  const trimHistory = (protectedMessage?: Message) => {
    for (const session of candidates) {
      let first = 0;
      while (
        !fits() &&
        first < session.messages.length - 1 &&
        session.messages[first] !== protectedMessage
      ) {
        size -= bytes(session.messages[first]) + 1; // Removed item and comma.
        first++;
      }
      if (first) session.messages.splice(0, first);
      if (fits()) break;
    }
  };

  // Each pass preserves the earlier candidates' trimming priority. Nothing
  // removed in a later pass needs to be scanned again by an earlier pass.
  for (const message of messages()) {
    for (const block of message.blocks || []) {
      while (!fits() && block.text.length > 1000) shortenBlock(block, 500);
      if (fits()) return truncated();
    }
  }

  trimHistory(lastUserMessage);
  if (fits()) return truncated();

  const remaining = messages();
  const blocks = remaining.flatMap((message) => message.blocks || []);
  for (const block of blocks) {
    if (!block.summary?.detail) continue;
    size += bytes("") - bytes(block.summary.detail);
    block.summary.detail = "";
    if (fits()) return truncated();
  }
  for (const block of blocks) {
    while (!fits() && block.text.length > 101) shortenBlock(block, 40);
    if (fits()) return truncated();
  }
  for (const message of remaining) {
    while (!fits() && message.text.length > 201) shorten(message, 200, "…");
    if (fits()) return truncated();
  }
  for (const session of candidates) {
    for (const queued of session.queuedMessages || []) {
      while (!fits() && queued.text.length > 201) shorten(queued, 200, "…");
      if (fits()) return truncated();
    }
  }
  for (const preview of candidates) {
    if (preview.id === selected || (!preview.messages.length && !preview.queuedMessages?.length))
      continue;
    size -= bytes(preview.messages) - 2;
    preview.messages = [];
    if (preview.queuedMessages) {
      size -= bytes(preview.queuedMessages) - 2;
      preview.queuedMessages = [];
    }
    if (fits()) return truncated();
  }

  // Preserve session IDs even when unusually verbose metadata fills the packet.
  for (const session of candidates) {
    for (const [key, text] of Object.entries(session)) {
      if (key === "id" || typeof text !== "string" || text.length <= 500) continue;
      const next = text.slice(0, 499) + "…";
      size += bytes(next) - bytes(text);
      (session as unknown as Record<string, unknown>)[key] = next;
      if (fits()) return truncated();
    }
  }

  // An unusually large irreducible turn still needs a contiguous tail.
  trimHistory();
  return size < originalSize ? truncated() : value;
}
