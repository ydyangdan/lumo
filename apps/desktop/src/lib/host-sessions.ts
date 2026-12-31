import { t } from "./i18n";
import type { Message, Session, Snapshot } from "./types";
import type { StoredHostEvent } from "./host-stream";

const collections = ["workspaces", "roles", "schedules", "plugins"] as const;
// Keep the metadata patch contract aligned with host_sessions::validate_mutation.
const sessionMetadataFields = [
  "name",
  "renamed",
  "archivedAt",
  "pinnedAt",
  "agentId",
  "profileId",
  "nativeModel",
  "providerInstanceId",
  "reasoningEffort",
  "permissionMode",
  "mode",
  "roleIds",
  "execution",
];
type Catalog = Partial<Pick<Snapshot, (typeof collections)[number]>>;
type Change = {
  collection: (typeof collections)[number] | "sessions" | "sessionMessages";
  id: string;
  value: Record<string, unknown> | null;
};

/** The mutation and its version/cursor advance together. A checkpoint may
 * already contain the mutation; replay must not resurrect a later deletion
 * or overwrite subsequent edits. This projection never changes navigation. */
export function projectHostSessions(
  snapshot: Pick<Snapshot, "sessions" | "hostSessionRevision"> & Catalog,
  event: StoredHostEvent,
  onCreate?: (session: Session, revision: number) => void,
): Pick<Snapshot, "sessions" | "hostSessionRevision" | "hostEventCursor"> & Catalog {
  const revision = event.data.revision;
  if (
    event.kind !== "session.changed" ||
    !Number.isSafeInteger(revision) ||
    (revision as number) < 1
  )
    throw new Error(
      t(
        "宿主会话变更版本无效，当前会话未被修改",
        "The host returned an invalid chat revision. This chat was preserved.",
      ),
    );
  const previous = snapshot.hostSessionRevision ?? 0;
  if (!Number.isSafeInteger(previous) || previous < 0)
    throw new Error(
      t(
        "本地会话变更版本无效，当前会话未被修改",
        "The local chat revision is invalid. This chat was preserved.",
      ),
    );
  if ((revision as number) <= previous)
    return {
      sessions: snapshot.sessions,
      hostSessionRevision: previous,
      hostEventCursor: event.sequence,
    };
  if (revision !== previous + 1)
    throw new Error(
      t("宿主会话变更缺失，请重新同步会话", "A host chat update is missing. Resync the chat."),
    );
  const mutation = event.data.mutation as
    | {
        create?: unknown;
        invalidateNative?: unknown;
        archive?: Record<string, number>;
        changes?: Change[];
        relocate?: Record<
          string,
          Pick<Session, "directory" | "projectDirectories"> &
            Partial<Pick<Session, "workspaceId" | "workspaceIds" | "name">>
        >;
      }
    | undefined;
  if (
    !mutation ||
    !Array.isArray(mutation.create) ||
    !Array.isArray(mutation.invalidateNative) ||
    (mutation.archive !== undefined &&
      (!mutation.archive ||
        typeof mutation.archive !== "object" ||
        Array.isArray(mutation.archive))) ||
    (mutation.relocate !== undefined &&
      (!mutation.relocate ||
        typeof mutation.relocate !== "object" ||
        Array.isArray(mutation.relocate))) ||
    (mutation.changes !== undefined && !Array.isArray(mutation.changes)) ||
    (!mutation.changes?.length &&
      !mutation.create.length &&
      !mutation.invalidateNative.length &&
      !Object.keys(mutation.archive || {}).length &&
      !Object.keys(mutation.relocate || {}).length)
  )
    throw new Error(
      t(
        "宿主会话变更格式无效，当前会话未被修改",
        "The host returned an invalid update. This chat was preserved.",
      ),
    );
  const validId = (id: unknown): id is string =>
    typeof id === "string" &&
    id.length > 0 &&
    new TextEncoder().encode(id).length <= 200 &&
    // eslint-disable-next-line no-control-regex -- Reject control characters at the input boundary.
    !/[\u0000-\u001f\u007f-\u009f]/u.test(id);
  const ids = new Set(snapshot.sessions.map((s) => s.id));
  if (ids.size !== snapshot.sessions.length || snapshot.sessions.some((s) => !validId(s.id)))
    throw new Error(
      t("本地会话列表存在重复或无效标识", "The local chat list contains duplicate or invalid IDs."),
    );
  const invalidated = new Set<string>();
  for (const id of mutation.invalidateNative) {
    if (!validId(id) || !ids.has(id) || invalidated.has(id))
      throw new Error(
        t("需要失效的原生会话不存在或重复", "The native chat to retire is missing or duplicated."),
      );
    invalidated.add(id);
  }
  for (const value of mutation.create) {
    const session = value as Session | null;
    if (!session || !validId(session.id) || !Array.isArray(session.messages) || ids.has(session.id))
      throw new Error(
        t(
          "新会话无效或标识已存在，原会话未被覆盖",
          "The new chat is invalid or its ID is already in use. The original chat was preserved.",
        ),
      );
    ids.add(session.id);
  }
  for (const [id, at] of Object.entries(mutation.archive || {}))
    if (!validId(id) || !ids.has(id) || !Number.isSafeInteger(at) || at <= 0)
      throw new Error(
        t(
          "归档会话不存在或时间无效",
          "The archived chat is missing or has an invalid archive date.",
        ),
      );
  const validPath = (path: unknown): path is string =>
    typeof path === "string" &&
    /^(\/|[A-Za-z]:[\\/]|\\\\)/u.test(path) &&
    // eslint-disable-next-line no-control-regex -- Validate host paths before projection.
    !/[\u0000-\u001f\u007f-\u009f]/u.test(path);
  for (const [id, location] of Object.entries(mutation.relocate || {}))
    if (
      !validId(id) ||
      !snapshot.sessions.some((session) => session.id === id) ||
      !location ||
      !validPath(location.directory) ||
      !Array.isArray(location.projectDirectories) ||
      location.projectDirectories.some((project) => !project || !validPath(project.path))
    )
      throw new Error(
        t(
          "迁移会话不存在或执行目录无效",
          "The chat to move is missing or its working folder is invalid.",
        ),
      );
  let sessions = snapshot.sessions.map((session) =>
    invalidated.has(session.id) || mutation.relocate?.[session.id]
      ? {
          ...session,
          ...(mutation.relocate?.[session.id]
            ? {
                directory: mutation.relocate[session.id].directory,
                projectDirectories: mutation.relocate[session.id].projectDirectories,
                ...(mutation.relocate[session.id].workspaceId
                  ? {
                      workspaceId: mutation.relocate[session.id].workspaceId,
                      workspaceIds: mutation.relocate[session.id].workspaceIds?.length
                        ? mutation.relocate[session.id].workspaceIds
                        : [mutation.relocate[session.id].workspaceId!],
                    }
                  : {}),
                ...(mutation.relocate[session.id].name
                  ? { name: mutation.relocate[session.id].name!.trim(), renamed: true }
                  : {}),
              }
            : {}),
          nativeIds: {},
          nativeContextInvalidated: { commandId: event.commandId },
        }
      : session,
  );
  sessions = [
    ...sessions.map((session) =>
      mutation.archive?.[session.id]
        ? { ...session, archivedAt: mutation.archive[session.id] }
        : session,
    ),
    ...(mutation.create as Session[]),
  ];
  const updates: Catalog = {};
  for (const change of mutation.changes ?? []) {
    if (
      !change ||
      !validId(change.id) ||
      (change.value !== null &&
        (!change.value || typeof change.value !== "object" || Array.isArray(change.value)))
    )
      throw new Error(t("宿主管理记录无效", "The host management record is invalid."));
    const { collection, id, value } = change;
    if (collection === "sessionMessages") {
      if (
        !sessions.some((session) => session.id === id) ||
        !value ||
        typeof value.id !== "string" ||
        !validId(value.id) ||
        value.role !== "assistant" ||
        !Array.isArray(value.blocks) ||
        !Number.isSafeInteger(value.time)
      )
        throw new Error(t("宿主消息无效", "The host message is invalid."));
      const message = value as unknown as Message;
      sessions = sessions.map((session) =>
        session.id === id && !session.messages.some((entry) => entry.id === message.id)
          ? { ...session, messages: [...session.messages, message] }
          : session,
      );
    } else if (collection === "sessions") {
      if (
        !sessions.some((s) => s.id === id) ||
        (value && Object.keys(value).some((key) => !sessionMetadataFields.includes(key)))
      )
        throw new Error(t("宿主会话元数据无效", "The host chat metadata is invalid."));
      sessions = value
        ? sessions.map((s) =>
            s.id === id
              ? {
                  ...s,
                  ...value,
                  archivedAt:
                    value.archivedAt === null
                      ? undefined
                      : typeof value.archivedAt === "number"
                        ? value.archivedAt
                        : s.archivedAt,
                }
              : s,
          )
        : sessions.filter((s) => s.id !== id);
    } else {
      if (!collections.includes(collection) || (value && value.id !== id))
        throw new Error(t("宿主管理列表无效", "The host management list is invalid."));
      const current = updates[collection] ?? snapshot[collection] ?? [];
      const items =
        value && current.some((item) => item.id === id)
          ? current.map((item) => (item.id === id ? value : item))
          : [...current.filter((item) => item.id !== id), ...(value ? [value] : [])];
      Object.assign(updates, { [collection]: items });
    }
  }
  for (const session of mutation.create as Session[]) onCreate?.(session, revision as number);
  return {
    ...updates,
    sessions,
    hostSessionRevision: revision as number,
    hostEventCursor: event.sequence,
  };
}
