import type { ScheduledTask, Session, Snapshot } from "./types";
import { pendingBlockPages } from "./snapshot-pages";
import { sessionResult } from "./sessions";

export function workspaceSaveConflict(message: string) {
  if (message.includes("会话列表尚未同步宿主变更")) return "host";
  if (
    message.startsWith("当前执行投影落后于已保存会话") ||
    message.startsWith("当前会话快照已过期")
  )
    return "cursor";
  if (
    message.startsWith("会话已由其他操作更新，请重新载入后重试") ||
    message.startsWith("会话保存回执未返回有效版本") ||
    message === "保存期间会话发生变化，请同步后重试"
  )
    return "history";
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameValue(value, b[index]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (key === "blocks") {
      const old = pendingBlockPages(left);
      const next = pendingBlockPages(right);
      if (
        old &&
        next &&
        old.bytes.length === next.bytes.length &&
        old.bytes.every((byte, i) => byte === next.bytes[i])
      )
        continue;
    }
    if (!sameValue(left[key], right[key])) return false;
  }
  return true;
}

function mergeFields<T extends object>(base: T, current: T, disk: T): T | undefined {
  const merged = { ...current };
  for (const key of new Set([
    ...Object.keys(base),
    ...Object.keys(current),
    ...Object.keys(disk),
  ]) as Set<keyof T>) {
    if (sameValue(disk[key], base[key]) || sameValue(disk[key], current[key])) continue;
    if (!sameValue(current[key], base[key])) return;
    merged[key] = disk[key];
  }
  return merged;
}

function mergeSession(base: Session, current: Session, disk: Session): Session | undefined {
  const nativeContext = (session: Session) => [
    session.agentId,
    session.profileId,
    session.providerInstanceId,
    session.nativeModel,
    session.reasoningEffort,
    session.permissionMode,
    session.mode,
    session.roleIds,
    session.nativeIds,
    session.nativeContextInvalidated,
    session.directory,
    session.workspaceId,
    session.workspaceIds,
    session.projectDirectories,
  ];
  const before = nativeContext(base),
    local = nativeContext(current),
    remote = nativeContext(disk);
  if (!sameValue(local, before) && !sameValue(remote, before) && !sameValue(local, remote)) return;
  // Compare the other fields independently of the read acknowledgement. A
  // new result must never inherit a stale acknowledgement from another writer.
  const merged = mergeFields(
    base,
    { ...current, viewedResultId: base.viewedResultId },
    { ...disk, viewedResultId: base.viewedResultId },
  );
  if (!merged) return;
  const resultId = sessionResult(merged)?.id;
  merged.viewedResultId =
    resultId && [current.viewedResultId, disk.viewedResultId].includes(resultId)
      ? resultId
      : undefined;
  return merged;
}

type Run = ScheduledTask["runs"][number];
function mergeScheduleRun(base: Run, current: Run, disk: Run): Run | undefined {
  // A delivery receipt is independent of a run's diagnostic detail. Do not
  // combine receipts with a different execution outcome or delivery binding.
  if (
    current.status !== disk.status ||
    current.dispatchState !== disk.dispatchState ||
    !sameValue(current.result, disk.result) ||
    !sameValue(current.notification?.channelIds, disk.notification?.channelIds)
  )
    return;
  return mergeFields(base, current, disk);
}

function mergeSchedule(
  base: ScheduledTask,
  current: ScheduledTask,
  disk: ScheduledTask,
): ScheduledTask | undefined {
  const withoutRuns = ({ runs: _runs, ...settings }: ScheduledTask) => settings;
  const before = withoutRuns(base);
  const local = withoutRuns(current);
  const remote = withoutRuns(disk);
  // Schedule timing and its next occurrence are one configuration, while
  // run identities and notification receipts are independent of edits to it.
  if (!sameValue(local, before) && !sameValue(remote, before) && !sameValue(local, remote)) return;
  const settings = sameValue(local, before) ? remote : local;
  const runs = mergeRecords(base.runs, current.runs, disk.runs, mergeScheduleRun);
  if (runs) return { ...settings, runs };
}

function mergeRecords<T extends { id: string }>(
  base: T[],
  current: T[],
  disk: T[],
  reconcile?: (base: T, current: T, disk: T) => T | undefined,
  restoreMissing = false,
  sameCreation?: (edited: T, disk: T) => boolean,
) {
  const original = new Map(base.map((row) => [row.id, row]));
  const local = new Map(current.map((row) => [row.id, row]));
  const remote = new Map(disk.map((row) => [row.id, row]));
  const merged = new Map(local);
  for (const id of new Set([...original.keys(), ...remote.keys()])) {
    const before = original.get(id);
    const next = remote.get(id);
    const edited = local.get(id);
    if (sameValue(next, before) || sameValue(next, edited)) continue;
    if (!before && edited && next && sameCreation?.(edited, next)) continue;
    if (!sameValue(edited, before)) {
      const combined =
        restoreMissing && before && !edited && next
          ? next
          : before && edited && next && reconcile?.(before, edited, next);
      if (!combined) return undefined;
      merged.set(id, combined);
    } else if (next) merged.set(id, next);
    else merged.delete(id);
  }
  // Retain explicit reordering by either writer as well as disjoint edits.
  const sharedOrder = (rows: T[]) =>
    rows
      .filter((row) => original.has(row.id) && local.has(row.id) && remote.has(row.id))
      .map((row) => row.id);
  const beforeOrder = sharedOrder(base),
    localOrder = sharedOrder(current),
    diskOrder = sharedOrder(disk);
  const localReordered = !sameValue(beforeOrder, localOrder),
    diskReordered = !sameValue(beforeOrder, diskOrder);
  if (localReordered && diskReordered && !sameValue(localOrder, diskOrder)) return;
  const order =
    !localReordered && (diskReordered || current.every((row) => original.has(row.id)))
      ? disk
      : current;
  const ordered = order.flatMap((row) => {
    const value = merged.get(row.id);
    if (!value) return [];
    merged.delete(row.id);
    return [value];
  });
  return [...ordered, ...merged.values()];
}

export function mergeWorkspaceSave(
  base: Snapshot,
  current: Snapshot,
  disk: Snapshot,
  recoverHost = false,
  creations?: ReadonlyMap<string, { session: Session; revision: number }>,
): Partial<Snapshot> | undefined {
  // The live projection must consume host events before adopting a newer cursor.
  if (
    (disk.hostSessionRevision || 0) < (current.hostSessionRevision || 0) ||
    (!recoverHost &&
      ((disk.hostSessionRevision || 0) !== (current.hostSessionRevision || 0) ||
        (disk.hostEventCursor || 0) > (current.hostEventCursor || 0)))
  )
    return;

  const patch: Partial<Snapshot> = recoverHost
    ? {
        hostSessionRevision: disk.hostSessionRevision,
        hostEventCursor: Math.max(current.hostEventCursor || 0, disk.hostEventCursor || 0),
      }
    : {};
  for (const key of Object.keys(current) as (keyof Snapshot)[]) {
    if (
      key === "activeSession" ||
      key === "activeWorkspace" ||
      key === "hostEventCursor" ||
      key === "hostSessionRevision"
    )
      continue;
    if (sameValue(disk[key], base[key]) || sameValue(disk[key], current[key])) continue;
    if (sameValue(current[key], base[key])) {
      Object.assign(patch, { [key]: disk[key] });
      continue;
    }
    if (key === "sessions" || key === "schedules") {
      // Concurrent work in separate conversations or plans can be retained independently.
      const rows =
        key === "sessions"
          ? mergeRecords(
              base.sessions,
              current.sessions,
              disk.sessions,
              mergeSession,
              recoverHost,
              (edited, remote) => {
                // The Host may persist the CLI creation while live replay already has output.
                // The ID alone cannot distinguish that from a conflicting independent insert.
                const created = creations?.get(remote.id);
                return (
                  !recoverHost &&
                  !!created &&
                  created.revision > (base.hostSessionRevision || 0) &&
                  created.revision <= (disk.hostSessionRevision || 0) &&
                  edited.created === remote.created &&
                  sameValue(created.session, remote)
                );
              },
            )
          : mergeRecords(
              base.schedules || [],
              current.schedules || [],
              disk.schedules || [],
              mergeSchedule,
            );
      if (!rows) return;
      Object.assign(patch, { [key]: rows });
      continue;
    }
    // Do not discard either change when both writers edited the same field.
    return;
  }
  return patch;
}
