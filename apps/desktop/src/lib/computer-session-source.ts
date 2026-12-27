import { t } from "./i18n";
import { useMemo } from "react";
import { createStore } from "zustand/vanilla";
import type { MobileSession, RemoteComposerCatalog, Snapshot } from "@lumo/protocol/remote-types";
import { computerObjectId } from "./computer-identity";
import {
  computerRequest,
  openComputerSession,
  useComputerConnection,
  useComputerWorkspace,
} from "./computer-workspace";
import { refreshComputerConversation, uploadComputerFile } from "./computer-conversation";
import { devices } from "./devices";
import { errorText } from "./bridge";
import { readRemotePreview } from "./remote-preview";
import type {
  ConversationSource,
  ConversationTextBlock,
  ConversationTextReader,
} from "./conversation-source";
import type { Message, Session, ToolBlock } from "./types";

export function computerSessionView(deviceId: string, session: MobileSession): Session {
  const approvals = new Map(
    (session.pendingApprovals || []).map(({ messageId, approval }) => [messageId, approval]),
  );
  return {
    ...session,
    id: computerObjectId(deviceId, session.id),
    status:
      session.busy && !["thinking", "approval"].includes(session.status)
        ? "thinking"
        : (session.status as Session["status"]),
    profileId: session.profileId || "",
    roleIds: session.roleIds || [],
    nativeIds: {},
    teamRun: undefined,
    execution: undefined,
    deviceTask: undefined,
    queuedMessages: undefined,
    messages: session.messages.map((message): Message => {
      const approval = message.approval || approvals.get(message.id);
      return {
        ...message,
        role: message.role === "user" ? "user" : message.role === "system" ? "system" : "assistant",
        name: message.role === "user" ? t("你", "You") : message.name || t("执行助手", "Assistant"),
        agentId: message.agentId || session.agentId,
        status: message.status as Message["status"],
        blocks: message.blocks?.length
          ? message.blocks
          : message.text
            ? [{ id: `${message.id}:text`, type: "text", text: message.text }]
            : [],
        attachments: message.attachments?.map((file) => ({ ...file, path: "" })),
        approval: approval
          ? {
              ...approval,
              id: approval.id || message.id,
              title: approval.title || t("操作审批", "Approval"),
              question: !!approval.question,
              input: {
                ...approval.input,
                ...(approval.command ? { command: approval.command } : {}),
              },
            }
          : undefined,
      };
    }),
  };
}

export async function readComputerBlock(
  deviceId: string,
  sessionId: string,
  messageId: string,
  block: ToolBlock,
) {
  let text = "",
    offset = 0,
    revision: string | undefined;
  for (;;) {
    const page = await computerRequest<{
      text: string;
      revision: string;
      nextOffset: number | null;
    }>(deviceId, "get_message", { sessionId, messageId, blockId: block.id, offset, revision });
    if (revision !== undefined && page.revision !== revision)
      throw Error(t("内容已变化，请重新读取。", "The content changed. Reload it."));
    revision = page.revision;
    text += page.text;
    if (text.length > 16 * 1024 * 1024)
      throw Error(
        t(
          "执行记录过大，请在执行电脑查看。",
          "This run log is too large to retrieve. Open it on the host computer.",
        ),
      );
    if (page.nextOffset === null) return { ...block, text, textSource: undefined };
    if (page.nextOffset <= offset)
      throw Error(
        t("内容传输未完成，请重新读取。", "Content transfer was interrupted. Reload it."),
      );
    offset = page.nextOffset;
  }
}

function createComputerTextReader(deviceId: string, sessionId: string): ConversationTextReader {
  type Read = { version: string; loading: boolean; text?: string; error?: string };
  const reads = createStore<Record<string, Read>>(() => ({}));
  const key = (messageId: string, block: ConversationTextBlock) =>
    JSON.stringify([messageId, block.id]);
  // The same source revision can have several excerpts, depending on snapshot size.
  const version = (block: ConversationTextBlock) =>
    block.contentVersion ?? JSON.stringify([block.textSource, block.text]);
  const inFlight = new Map<string, Promise<string>>();
  const cachedText = new Map<string, string>();
  const cacheLimit = 4 * 1024 * 1024;
  let cachedCharacters = 0;
  const get = (messageId: string, block: ConversationTextBlock) => {
    const entry = reads.getState()[key(messageId, block)];
    return entry?.version === version(block) ? entry : undefined;
  };
  const textKey = (messageId: string, block: ConversationTextBlock) =>
    JSON.stringify([messageId, block.id, version(block)]);
  const cached = (messageId: string, block: ConversationTextBlock) =>
    get(messageId, block)?.text ?? cachedText.get(textKey(messageId, block));
  const read = async (messageId: string, block: ConversationTextBlock) => {
    const cacheKey = textKey(messageId, block);
    const text = cached(messageId, block);
    if (text !== undefined) return text;
    const existing = inFlight.get(cacheKey);
    if (existing) return existing;
    const job = readComputerBlock(deviceId, sessionId, messageId, block)
      .then(({ text }) => {
        const size = cacheKey.length + text.length;
        // Keep at most one oversized response so a long matched block can still open.
        while (cachedText.size && cachedCharacters + size > cacheLimit) {
          const oldest = cachedText.keys().next().value!;
          cachedCharacters -= oldest.length + cachedText.get(oldest)!.length;
          cachedText.delete(oldest);
        }
        cachedText.set(cacheKey, text);
        cachedCharacters += size;
        return text;
      })
      .finally(() => inFlight.delete(cacheKey));
    inFlight.set(cacheKey, job);
    return job;
  };
  return {
    subscribe: reads.subscribe,
    get,
    cached,
    read,
    async load(messageId, block) {
      const id = key(messageId, block);
      const revision = version(block);
      const previous = reads.getState()[id];
      if (previous?.version === revision && previous.loading) {
        await read(messageId, block).catch(() => undefined);
        return;
      }
      const text = cached(messageId, block);
      if (text !== undefined) {
        if (previous?.version !== revision || previous.text !== text)
          reads.setState({ [id]: { version: revision, loading: false, text } });
        return;
      }
      const pending = { version: revision, loading: true };
      reads.setState({ [id]: pending });
      try {
        const text = await read(messageId, block);
        if (reads.getState()[id] === pending)
          reads.setState({ [id]: { version: revision, loading: false, text } });
      } catch (error) {
        if (reads.getState()[id] === pending)
          reads.setState({ [id]: { version: revision, loading: false, error: errorText(error) } });
      }
    },
  };
}

export async function readComputerFile<T>(
  deviceId: string,
  sessionId: string,
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const request = <R>(operation: string, parameters = args) =>
    computerRequest<R>(deviceId, "desktop_workspace", {
      sessionId,
      command: operation,
      args: parameters,
    });
  if (
    command !== "read_preview_file" &&
    command !== "read_preview_asset" &&
    command !== "read_chat_attachment" &&
    command !== "portable_html" &&
    command !== "git_file_original"
  )
    return request<T>(command);
  const text =
    command === "read_preview_file" ||
    command === "portable_html" ||
    command === "git_file_original";
  const chunks: string[] = [];
  let offset = 0,
    revision: string | undefined,
    size: number | undefined;
  for (;;) {
    const page = await request<{
      data: string;
      bytes: number;
      revision?: string;
      nextOffset: number | null;
      missing?: boolean;
    }>(
      command === "read_chat_attachment"
        ? "attachment_page"
        : ["portable_html", "git_file_original"].includes(command)
          ? command
          : "read_preview_page",
      { ...args, offset, text },
    );
    if (page.missing) return null as T;
    if (page.bytes > 128 * 1024 * 1024)
      throw Error(
        t(
          "文件超过远程取回上限，请在执行电脑处理。",
          "This file is too large to retrieve remotely. Open it on the host computer.",
        ),
      );
    if (size !== undefined && (size !== page.bytes || revision !== page.revision))
      throw Error(t("文件已变化，请重新读取。", "The file changed. Reload it."));
    size = page.bytes;
    revision = page.revision;
    chunks.push(page.data);
    if (page.nextOffset === null) break;
    if (page.nextOffset <= offset)
      throw Error(t("文件传输未完成，请重新读取。", "File transfer was interrupted. Reload it."));
    offset = page.nextOffset;
  }
  // Binary pages are independently padded base64 strings.
  return (
    text ? chunks.join("") : { data: btoa(chunks.map((chunk) => atob(chunk)).join("")) }
  ) as T;
}

export function useComputerSessionSource(
  deviceId: string,
  sessionId: string,
  side = false,
): ConversationSource | undefined {
  const connection = useComputerConnection(deviceId);
  const known = useComputerWorkspace((state) =>
    state.computers.some((computer) => computer.id === deviceId && computer.authorized !== false),
  );
  const session =
    known && connection?.authorization !== "revoked"
      ? connection?.snapshot.sessions.find((item) => item.id === sessionId)
      : undefined;
  const online = known && connection?.status === "connected";
  // History rows can unmount as the viewport moves. Keep loaded text with the source view.
  const messageText = useMemo(
    () => createComputerTextReader(deviceId, sessionId),
    [deviceId, sessionId],
  );
  const actions = useMemo<
    Omit<ConversationSource, "session" | "online" | "failed" | "artifacts" | "messageText">
  >(() => {
    const request = <T>(method: string, args: Record<string, unknown>) =>
      computerRequest<T>(deviceId, method, { sessionId, ...args });
    const refresh = () => refreshComputerConversation(deviceId, sessionId, side);
    return {
      deviceId,
      call: <T>(command: string, args?: Record<string, unknown>) =>
        readComputerFile<T>(deviceId, sessionId, command, args),
      readPreview: (path, transfer, artifactMessageId) =>
        readRemotePreview(
          (offset, maxBytes) =>
            readComputerFile(deviceId, sessionId, "read_preview_page", {
              path,
              offset,
              maxBytes,
              text: false,
              artifactMessageId,
            }),
          transfer,
        ),
      readBlock: (messageId: string, block: ToolBlock) =>
        readComputerBlock(deviceId, sessionId, messageId, block),
      readUserMessage: (messageId: string) =>
        request<{ text: string; mentionIds?: string[] }>("get_message", { messageId, edit: true }),
      editCatalog: () => request<RemoteComposerCatalog>("composer_catalog", {}),
      readChanges: (messageId, offset) => request("get_message_changes", { messageId, offset }),
      readImage: async (messageId: string, reference: string, attachment: boolean) => {
        let data = "",
          offset = 0,
          mime = "image/png",
          revision: string | undefined;
        for (;;) {
          const page = await request<{
            data: string;
            mime: string;
            nextOffset: number | null;
            revision?: string;
          }>("get_message_image", {
            messageId,
            reference,
            attachment,
            thumbnail: false,
            offset,
            ...(revision ? { revision } : {}),
          });
          if (offset && page.revision !== revision)
            throw Error(t("图片已更新，请重新读取。", "The image changed. Reload it."));
          revision = page.revision;
          data += page.data;
          mime = page.mime;
          if (page.nextOffset === null) return { data, mime };
          if (page.nextOffset <= offset)
            throw Error(
              t("图片传输未完成，请重新读取。", "Image transfer was interrupted. Reload it."),
            );
          offset = page.nextOffset;
        }
      },
      send: async (text, attachments, options, files = []) => {
        const uploaded: string[] = [];
        try {
          for (const file of files) uploaded.push((await uploadComputerFile(deviceId, file)).id);
          await request("send_message", {
            text,
            sourceMessageId: options?.editMessageId || options?.retryMessageId,
            retry: !!options?.retryMessageId,
            edit: !!options?.editMessageId,
            attachmentIds: [...(attachments || []).map((file) => file.id), ...uploaded],
            mentionIds: options?.mentionIds,
            clientMessageId: options?.clientMessageId || crypto.randomUUID(),
          });
        } catch (error) {
          for (const uploadId of uploaded)
            void request("upload_remove", { uploadId }).catch(() => {});
          throw error;
        }
        options?.onAccepted?.();
        await refresh().catch(() => {});
      },
      fork: async (fromMessageId, toMessageId) => {
        const result = await request<{ id: string; snapshot: Snapshot }>("fork_session", {
          fromMessageId,
          toMessageId,
        });
        devices.updateSnapshotFor(deviceId, result.snapshot);
        openComputerSession(deviceId, result.id);
      },
      remove: async (messageId) => {
        await request("remove_message", { messageId });
        const snapshot = devices.snapshotFor(deviceId)?.snapshot;
        if (snapshot) {
          const current = snapshot.sessions.find((item) => item.id === sessionId);
          if (current?.messages.some((message) => message.id === messageId))
            devices.updateSnapshotFor(deviceId, {
              ...snapshot,
              sessions: snapshot.sessions.map((item) =>
                item === current
                  ? {
                      ...item,
                      messages: item.messages.filter((message) => message.id !== messageId),
                    }
                  : item,
              ),
            });
        }
        // Removing a single known ID can be reflected immediately after the host commits it.
        // Refresh the remaining transcript window and derived metadata outside the UI action.
        void refresh().catch(() => {});
      },
      approve: async (message, allow, answer) => {
        await request("respond_approval", {
          messageId: message.id,
          approvalId: message.approval?.id,
          allow,
          answer,
        });
        await refresh();
      },
    };
  }, [deviceId, sessionId, side]);
  return useMemo(
    () =>
      session
        ? {
            ...actions,
            messageText,
            session: computerSessionView(deviceId, session),
            online,
            failed: new Set(
              session.messages.filter((message) => message.failed).map((message) => message.id),
            ),
            artifacts: new Map(
              session.messages.map((message) => [message.id, message.artifacts || []]),
            ),
          }
        : undefined,
    [actions, messageText, session, online],
  );
}
