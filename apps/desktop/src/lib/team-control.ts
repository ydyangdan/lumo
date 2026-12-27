import type { ToolBlock } from "./types";

/** Only team messages call this filter. Process records and user/code examples
 * in ordinary conversations keep their original contents. */
function controlRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  const pattern =
    /<(lumo-team|lumo-plan|lumo-checkpoint|workflow|requirements|tasks|artifacts|state|reason)>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const end = text.indexOf(`</${match[1]}>`, pattern.lastIndex);
    const stop = end < 0 ? text.length : end + match[1].length + 3;
    ranges.push([match.index, stop]);
    pattern.lastIndex = stop;
  }
  const fences = /```(?:json)?\s*\{\s*"(?:workflow|requirements|tasks|state)"\s*:/g;
  while ((match = fences.exec(text))) {
    const end = text.indexOf("```", fences.lastIndex);
    const stop = end < 0 ? text.length : end + 3;
    // A workflow-shaped draft is private even before its tasks arrive.
    ranges.push([match.index, stop]);
    fences.lastIndex = stop;
  }
  for (const tag of [
    "lumo-team",
    "lumo-plan",
    "lumo-checkpoint",
    "workflow",
    "requirements",
    "tasks",
    "artifacts",
  ]) {
    const token = "<" + tag + ">";
    for (let size = 1; size < token.length; size++) {
      if (text.endsWith(token.slice(0, size))) {
        ranges.push([text.length - size, text.length]);
        break;
      }
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}
export function visibleTeamText(text: string): string {
  if (!text.includes("<") && !text.includes("```")) return text.trimEnd();
  let result = "",
    cursor = 0;
  for (const [start, end] of controlRanges(text)) {
    if (start > cursor) result += text.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  return (result + text.slice(cursor)).trimEnd();
}
export function visibleTeamBlocks(blocks: ToolBlock[]): ToolBlock[] {
  const text = blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  const ranges = controlRanges(text);
  let offset = 0;
  return blocks.flatMap((block) => {
    if (block.type !== "text") return [block];
    const from = offset,
      to = from + block.text.length;
    offset = to;
    let value = "",
      cursor = from;
    for (const [start, end] of ranges) {
      if (end <= cursor || start >= to) continue;
      if (start > cursor) value += text.slice(cursor, Math.min(start, to));
      cursor = Math.max(cursor, Math.min(end, to));
    }
    value = (value + text.slice(cursor, to)).trimEnd();
    return value ? [{ ...block, text: value }] : [];
  });
}
