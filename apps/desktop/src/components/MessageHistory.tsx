import { t as translate, useLocale } from "../lib/i18n";
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Checkbox } from "@lumo/ui";
import { ShareSelection, hasShareTextSelection } from "@lumo/ui/share-selection";
import { shareRoleLabel } from "@lumo/protocol/conversation-share";
import { useConversationShareMode } from "../lib/conversation-share-mode";
import {
  isFollowingConversation,
  reconcileConversationScroll,
  preserveConversationScroll,
} from "@lumo/ui/conversation-scroll";
import {
  historyIndexAt,
  historyOffsets,
  historyViewportRange,
  historyWindowStart,
} from "../lib/history-window";
import { revealHistoryMessage, useMessageFocus } from "../lib/message-focus";
import { diagnostic } from "../lib/diagnostics";
import type { TextReference } from "../lib/text-references";
import type { Message, Session } from "../lib/types";
import { computerObjectId, computerReference } from "../lib/computer-identity";
import { useConversationSource } from "../lib/conversation-source";
import { ConversationFindContext } from "../lib/conversation-find-context";
import { useConversationFind } from "./ConversationFind";
import { MessageView } from "./Message";
import { MessageSelection } from "./MessageSelection";
import { MessageContextMenu } from "./MessageContextMenu";
import { TeamPreparation } from "./TeamProgress";
import { visibleConversationMessages } from "@lumo/protocol/message-text";
import {
  earlierLumoReplies,
  lumoDiscussions,
  lumoMessageTime,
  lumoWorkByMessage,
  isRoutineLumoProgress,
} from "../lib/lumo-discussion";
import { useLumoWork } from "../lib/lumo-work";
import { useHub } from "../lib/store";

function useLumoMessageRelations(session?: Session, remote = false) {
  const id = session?.id || "";
  const lumo = session?.kind === "lumo";
  const messages = session?.messages;
  const candidates = useMemo(
    () =>
      lumo || remote
        ? messages
        : messages?.filter(
            (message) =>
              message.role === "assistant" && (message.lumoContext || message.lumoWorkIds?.length),
          ),
    [lumo, remote, messages],
  );
  const work = useLumoWork(lumo || candidates?.length ? id : "");
  return useMemo(
    () => ({
      related:
        lumo && messages
          ? lumoDiscussions(computerReference(id)?.id || id, messages, work)
          : undefined,
      messageWork:
        candidates && work.length
          ? lumoWorkByMessage(candidates, work, lumo ? earlierLumoReplies(candidates) : undefined)
          : undefined,
    }),
    [id, lumo, messages, candidates, work],
  );
}

function conversationRows(history: Message[], lumo: boolean, remote: boolean) {
  const visibleHistory = visibleConversationMessages(history).filter(
    (message) => !lumo || !isRoutineLumoProgress(message),
  );
  const earlier = lumo ? earlierLumoReplies(visibleHistory) : undefined;
  const visible = earlier
    ? visibleHistory
        .filter((message) => !earlier.has(message.id))
        .sort((left, right) => lumoMessageTime(left) - lumoMessageTime(right))
    : visibleHistory;
  const assignments = new Map<string, Message[]>();
  if (remote) return { messages: visible, assignments, earlier };
  const replies = new Map<string, string>();
  for (const message of visible)
    if (message.role === "assistant" && message.runId) replies.set(message.runId, message.id);
  const messages = visible.filter((message) => {
    const run = message.role === "system" && message.sessionAssignment?.sourceRunId;
    const reply = run ? replies.get(run) : undefined;
    if (!reply) return true;
    const receipts = assignments.get(reply);
    if (receipts) receipts.push(message);
    else assignments.set(reply, [message]);
    return false;
  });
  return { messages, assignments, earlier };
}

export const MessageHistory = memo(function MessageHistory({
  session,
  onReference,
  onSideReference,
  sideDisabled,
  footer,
  readOlderForFind,
}: {
  session: Session;
  onReference: (reference: TextReference) => void;
  onSideReference?: (reference: TextReference) => void;
  sideDisabled?: boolean;
  footer?: ReactNode;
  readOlderForFind?: (signal: AbortSignal) => Promise<boolean>;
}) {
  useLocale();
  const source = useConversationSource();
  const share = useConversationShareMode(
    source ? computerReference(session.id)?.id : session.id,
    source?.deviceId,
  );
  const remote = !!source;
  const { related, messageWork } = useLumoMessageRelations(session, remote);
  const { messages, assignments, earlier } = useMemo(
    () => conversationRows(session.messages, session.kind === "lumo", remote),
    [session.kind, session.messages, remote],
  );
  const host = useRef<HTMLDivElement>(null);
  const findHistory = useMemo(() => ({ session, messages, source }), [session, messages, source]);
  const find = useConversationFind(findHistory, host, readOlderForFind);
  const topSpacer = useRef<HTMLDivElement>(null);
  const bottomSpacer = useRef<HTMLDivElement>(null);
  const measured = useRef(new Map<string, number>());
  const geometryFrame = useRef(0);
  const [geometryRevision, setGeometryRevision] = useState(0);
  const [width, setWidth] = useState(850);
  const [range, setRange] = useState<{
    first: number;
    end: number;
    firstId?: string;
    retainedId?: string;
  }>(() => ({ first: historyWindowStart(messages), end: Infinity, firstId: messages[0]?.id }));
  const focus = useMessageFocus((state) => (state.sessionId === session.id ? state.messageId : ""));
  const redirected = earlier?.get(focus);
  useLayoutEffect(() => {
    if (redirected) revealHistoryMessage(session.id, redirected);
  }, [redirected, session.id]);
  const indices = useMemo(
    () => new Map(messages.map((message, index) => [message.id, index])),
    [messages],
  );
  const target = focus ? indices.get(focus) : undefined;
  const offsets = useMemo(
    () => historyOffsets(messages, measured.current, width),
    [messages, width, geometryRevision],
  );
  const last = messages.length;
  const prepended = indices.get(range.firstId || "") || 0;
  const focused =
    target === undefined
      ? { first: range.first + prepended, end: range.end + prepended }
      : historyViewportRange(offsets, offsets[target], 800);
  const first = Math.min(focused.first, Math.max(0, last - 2));
  const end = Math.min(last, focused.end);
  const retained =
    target === undefined && range.retainedId ? indices.get(range.retainedId) : undefined;
  const pointerRow = useRef<string | undefined>(undefined);
  const lastSlowCommit = useRef(-Infinity);
  const updateRange = useRef<() => void>(() => {});
  const indexOf = (node: Node | null | undefined) => {
    const row = (node instanceof Element ? node : node?.parentElement)?.closest("article.message");
    return row instanceof HTMLElement && row.parentElement === host.current
      ? indices.get(row.dataset.messageId || "")
      : undefined;
  };
  const rowId = (index: number) =>
    `message-${source ? computerObjectId(source.deviceId, messages[index].id) : messages[index].id}`;

  updateRange.current = () => {
    const geometryChanged = !!geometryFrame.current;
    const refreshGeometry = () => setGeometryRevision((revision) => revision + 1);
    if (geometryChanged) {
      cancelAnimationFrame(geometryFrame.current);
      geometryFrame.current = 0;
    }
    const top = topSpacer.current;
    const bottom = bottomSpacer.current;
    const viewport = host.current?.closest<HTMLElement>(".conversation-scroll");
    if (!last || !top || !bottom || !viewport || !viewport.clientHeight || !viewport.clientWidth) {
      if (geometryChanged) refreshGeometry();
      return;
    }
    const viewportTop = viewport.getBoundingClientRect().top;
    const before = top.getBoundingClientRect();
    const after = bottom.getBoundingClientRect();
    const height = viewport.clientHeight;
    const atEnd =
      isFollowingConversation(viewport) ?? viewport.scrollHeight - viewport.scrollTop - height < 2;
    const restoreFollowRange = atEnd && focused.end !== Infinity;
    const forward = end < last && after.top - viewportTop - height < 2300;
    const backward = first > 0 && viewportTop - before.bottom < 2300;
    const active = indexOf(document.activeElement);
    const retainedId =
      active !== undefined && (active < first || active >= end) ? messages[active].id : undefined;
    if (
      !forward &&
      !backward &&
      !restoreFollowRange &&
      end - first < 96 &&
      range.retainedId === retainedId
    ) {
      if (geometryChanged) refreshGeometry();
      return;
    }

    const rows = host.current!.querySelectorAll<HTMLElement>(":scope > article.message");
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (rows[middle].getBoundingClientRect().bottom <= viewportTop) low = middle + 1;
      else high = middle;
    }
    const row = rows[low];
    const rowBounds = row?.getBoundingClientRect();
    const visible = rowBounds && rowBounds.top < viewportTop + height ? indexOf(row) : undefined;
    // Spacer bounds and offsets belong to the same committed layout.
    const estimate = offsets[first] + viewportTop - before.bottom;
    const index = visible ?? historyIndexAt(offsets, estimate);
    // A freshly expanded row can be taller than its estimate until ResizeObserver runs.
    const position =
      visible === undefined
        ? estimate
        : Math.min(offsets[index + 1] - 1, offsets[index] + viewportTop - rowBounds!.top);
    let next = historyViewportRange(offsets, position, height);
    if (atEnd) next = { first: Math.min(next.first, historyWindowStart(messages)), end: Infinity };

    // Rows spanning a DOM selection need to stay mounted for native copy and references.
    const selection = window.getSelection();
    const pinned = [pointerRow.current ? indices.get(pointerRow.current) : undefined];
    if (selection && !selection.isCollapsed)
      pinned.push(indexOf(selection.anchorNode), indexOf(selection.focusNode));
    for (const keep of pinned)
      if (keep !== undefined) {
        next.first = Math.min(next.first, keep);
        next.end = Math.max(next.end, keep + 1);
      }
    // Keep the focused control itself, rather than mounting every heavy reply
    // between that control and the reader's new position.
    const nextRetainedId =
      active !== undefined && (active < next.first || active >= next.end)
        ? messages[active].id
        : undefined;
    if (
      first === next.first &&
      end === Math.min(last, next.end) &&
      range.retainedId === nextRetainedId &&
      !restoreFollowRange
    ) {
      if (geometryChanged) refreshGeometry();
      return;
    }
    preserveConversationScroll(
      viewport,
      atEnd
        ? "bottom"
        : {
            id: rowId(index),
            offset:
              visible === undefined ? offsets[index] - position : rowBounds!.top - viewportTop,
          },
    );
    const started = performance.now();
    flushSync(() => {
      if (geometryChanged) refreshGeometry();
      setRange({ ...next, firstId: messages[0]?.id, retainedId: nextRetainedId });
    });
    const elapsed = performance.now() - started;
    if (elapsed > 50 && started - lastSlowCommit.current > 30_000) {
      lastSlowCommit.current = started;
      diagnostic("native_ok", "history_window_commit", elapsed);
    }
  };

  useLayoutEffect(() => {
    const node = host.current;
    const viewport = node?.closest<HTMLElement>(".conversation-scroll");
    if (!node || !viewport) return;
    const scroll = () => updateRange.current();
    const startSelection = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement;
      const row = target.closest(".markdown, .message-changes")?.closest("article.message");
      pointerRow.current =
        row instanceof HTMLElement && row.parentElement === node
          ? row.dataset.messageId
          : undefined;
    };
    const stopSelection = () => {
      pointerRow.current = undefined;
    };
    const resize = new ResizeObserver(() => {
      if (node.clientWidth > 0) setWidth(node.clientWidth);
    });
    resize.observe(node);
    viewport.addEventListener("scroll", scroll, { passive: true });
    node.addEventListener("pointerdown", startSelection);
    window.addEventListener("pointerup", stopSelection);
    window.addEventListener("pointercancel", stopSelection);
    return () => {
      resize.disconnect();
      cancelAnimationFrame(geometryFrame.current);
      geometryFrame.current = 0;
      viewport.removeEventListener("scroll", scroll);
      node.removeEventListener("pointerdown", startSelection);
      window.removeEventListener("pointerup", stopSelection);
      window.removeEventListener("pointercancel", stopSelection);
    };
  }, []);

  useLayoutEffect(() => {
    if (target !== undefined) setRange({ ...focused, firstId: messages[0]?.id });
  }, [target]);

  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const resize = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const row = entry.target as HTMLElement;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? row.getBoundingClientRect().height;
        const id = row.dataset.messageId;
        if (!id || height <= 0 || Math.abs((measured.current.get(id) || 0) - height - 30) <= 0.5)
          continue;
        measured.current.set(id, height + 30);
        if (!geometryFrame.current)
          geometryFrame.current = requestAnimationFrame(() => updateRange.current());
      }
    });
    for (const row of node.querySelectorAll(":scope > .message")) resize.observe(row);
    return () => resize.disconnect();
  }, [messages[first]?.id, messages[end - 1]?.id, first, end, retained]);

  useLayoutEffect(() => {
    const viewport = host.current?.closest<HTMLElement>(".conversation-scroll");
    if (viewport) reconcileConversationScroll(viewport);
  });

  const rows: ReactNode[] = [];
  const append = (index: number) => {
    const message = messages[index];
    const draft = share?.draft;
    const selectable =
      draft && message.blocks.some((block) => block.type === "text" && !block.textReference);
    const row = draft?.byId.get(message.id);
    rows.push(
      <MessageView
        key={message.id}
        message={message}
        sessionId={session.id}
        assignmentReceipts={assignments.get(message.id)}
        relatedCount={related?.get(message.id)?.length}
        messageWork={messageWork?.get(message.id)}
        shareControl={
          selectable && draft ? (
            <div className="share-message-control">
              <Checkbox
                aria-label={translate(
                  "选择这条{0}消息",
                  "Select this {0} message",
                  shareRoleLabel(message.role, translate),
                )}
                checked={!!row?.included}
                disabled={draft.working}
                onChange={() => draft.include(message.id, !row?.included)}
              />
              {row?.kept && (
                <span
                  title={translate("仅分享选区", "Shared only the selection")}
                  aria-label={translate("仅分享选区", "Shared only the selection")}
                />
              )}
            </div>
          ) : undefined
        }
        shareSelected={selectable && row?.included}
        onShareClick={
          selectable && draft
            ? (event) => {
                const element = event.target as Element;
                if (
                  draft.working ||
                  element.closest("button, input, a, [role=button], .share-message-control") ||
                  hasShareTextSelection(message.id)
                )
                  return;
                if (element.closest("[data-message-body]"))
                  draft.include(message.id, !row?.included);
              }
            : undefined
        }
      />,
    );
  };
  const retainedBefore = retained !== undefined && retained < first;
  const retainedAfter = retained !== undefined && retained >= end;
  if (retainedBefore) {
    rows.push(
      <div key="retained-before" aria-hidden="true" style={{ height: offsets[retained] }} />,
    );
    append(retained);
  }
  rows.push(
    <div
      key="history-top"
      ref={topSpacer}
      aria-hidden="true"
      style={{ height: offsets[first] - (retainedBefore ? offsets[retained + 1] : 0) }}
    />,
  );
  for (let index = first; index < end; index++) append(index);
  rows.push(
    <div
      key="history-bottom"
      ref={bottomSpacer}
      aria-hidden="true"
      style={{ height: (retainedAfter ? offsets[retained] : offsets[last]) - offsets[end] }}
    />,
  );
  if (retainedAfter) {
    append(retained);
    rows.push(
      <div
        key="retained-after"
        aria-hidden="true"
        style={{ height: offsets[last] - offsets[retained + 1] }}
      />,
    );
  }
  return (
    <>
      {find.toolbar}
      <MessageContextMenu
        sessionId={session.id}
        onReference={session.archivedAt ? undefined : onReference}
        onSideReference={onSideReference}
        sideDisabled={sideDisabled}
      >
        <div className="messages message-history" ref={host}>
          {share ? (
            <ShareSelection
              host={host}
              draft={share.draft}
              className="message-selection-actions share-selection-actions"
            />
          ) : (
            <MessageSelection
              host={host}
              sessionId={session.id}
              source={source ? session.name : undefined}
              onReference={onReference}
              onSideReference={onSideReference}
              sideDisabled={sideDisabled}
            />
          )}
          <ConversationFindContext.Provider value={find.decoration}>
            {rows}
          </ConversationFindContext.Provider>
          {footer}
          {!source && <TeamPreparation session={session} />}
        </div>
      </MessageContextMenu>
    </>
  );
});

export function LumoDiscussionPanel({
  sessionId,
  messageId,
  beforeReply,
}: {
  sessionId?: string;
  messageId?: string;
  beforeReply?: () => void;
}) {
  const source = useConversationSource();
  const local = useHub((state) => state.sessions.find((session) => session.id === sessionId));
  const session = source?.session || local;
  const { related, messageWork } = useLumoMessageRelations(session, !!source);
  const discussion = messageId ? related?.get(messageId) : undefined;
  const history = local?.messages;
  const assignments = useMemo(
    () => (history ? conversationRows(history, true, false).assignments : undefined),
    [history],
  );
  if (!session || !discussion)
    return (
      <div className="tool-empty">
        {translate(
          "这组相关对话已不可用",
          "This set of related conversations is no longer available",
        )}
      </div>
    );
  return (
    <MessageContextMenu
      key={discussion[0].id}
      sessionId={session.id}
      onReference={
        !source && !session.archivedAt
          ? (reference) => {
              beforeReply?.();
              window.dispatchEvent(
                new CustomEvent("lumo:compose", {
                  detail: {
                    mode: "append",
                    sessionId: session.id,
                    text: "",
                    attachments: [],
                    textReferences: [reference],
                  },
                }),
              );
            }
          : undefined
      }
    >
      <section
        className="lumo-discussion-messages"
        aria-label={translate("相关对话", "Related dialogue")}
        tabIndex={0}
      >
        {discussion.map((message) => (
          <MessageView
            key={message.id}
            message={message}
            sessionId={session.id}
            display="discussion"
            beforeReply={beforeReply}
            assignmentReceipts={assignments?.get(message.id)}
            messageWork={messageWork?.get(message.id)}
          />
        ))}
      </section>
    </MessageContextMenu>
  );
}
