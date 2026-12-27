import { remoteComposer, remoteMentionIds } from "./remote-composer";
import { workspaceResourceFilter } from "./resource-scope";
import { computerSessionIndex, computerExecutionToken } from "./computer-session-index";
import { approvalDetails, lumoApproval } from "@lumo/protocol/approval-details";
import { isLumoReceiptMessage } from "@lumo/protocol/message-text";
import { summarizeFileChanges } from "@lumo/protocol/message-files";
import { taskInboxStage } from "@lumo/protocol/task-inbox";
import { messageTextRevision } from "./message-text";
import { createShareUpload, shareUploadCapability } from "@lumo/protocol/conversation-share";
import {
  agentReasoningEfforts,
  isReasoningEffort,
  modelReasoningEfforts,
  usesCursorModelVariants,
} from "@lumo/protocol/reasoning-effort";
import { readTranscriptBlock } from "./transcript-text";
import { RemoteArtifacts } from "./remote-artifacts";
import { RemoteDesktopWorkspace } from "./remote-desktop-workspace";
import { runMessageArtifacts } from "./message-artifacts";
import { teamActivities } from "./team-activity";
import { activityLabel, toolImagePath } from "@lumo/protocol/activity";
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import {
  encryptPacket,
  decryptPacket,
  encode64,
  assistedScreenPermissionCapability,
  pairingDelegationCapability,
  type Packet,
  type RemoteMessage,
} from "@lumo/protocol";
import { call, desktop, errorText, uid } from "./bridge";
import {
  controlHostTeam,
  useHub,
  patchSession,
  setSessionMode,
  setSessionPermission,
} from "./store";
import { discoverModels } from "./agent-models";
import {
  allowsCollaboration,
  allowsDesktopControl,
  combinedRemoteScopeCapability,
  positionedScrollCapability,
  remoteScope,
  sessionResultReadCapability,
  type RemoteAgentSelection,
  type RemoteScope,
} from "@lumo/protocol/remote-types";
import { instanceAgent } from "./provider-instances";
import { limitSnapshot } from "./remoteSnapshot";
import { assertCurrentService } from "./service";
import {
  currentRemoteAccess,
  initRemoteAccess,
  openRemoteAccess,
  openRemoteAccessForPairing,
  useRemoteAccess,
} from "./remote-access";
import { RemoteUploads } from "./remoteUploads";
import { RemoteMedia } from "./remoteMedia";
import { manageRemoteQueue } from "./remote-queue";
import { manageTaskCenter } from "./task-center";
import { manageRemoteLumo, remoteLumoAppearance } from "./remote-lumo";
import { remoteContentVersion, remoteSessionVersion } from "./remote-session-version";
import { useTaskInbox } from "./task-inbox";
import { syncPluginState } from "./plugin-state-sync";
import { searchConversations } from "./conversation-search";
import { coalesceBroadcast } from "./remote-broadcast";
import { diagnostic } from "./diagnostics";
import {
  messageBody,
  messageReferences,
  referenceBlock,
  type TextReference,
} from "./text-references";
import {
  assertContextSnapshot,
  initialContextProjection,
  type ContextRuntimeEvent,
  type ContextSnapshot,
  type ContextState,
} from "@lumo/protocol/context-sharing";
const collaborationBundles = new Map<
  string,
  { at: number; manifest: unknown; bundleBase64: string }
>();
// eslint-disable-next-line no-control-regex -- Reject control characters at the input boundary.
const controlCharacters = /[\u0000-\u001f]/;
const remoteApprovalLocks = new Set<string>();
export const useRemotePresence = create(() => ({ connected: 0, sharing: "" }));

function readTextReferences(value: unknown): TextReference[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) throw Error("单条消息最多添加 100 个引用。");
  const ids = new Set<string>();
  return value.map((reference) => {
    const { id, text, sessionId, messageId, source } = reference || {};
    if (
      typeof id !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(id) ||
      ids.has(id) ||
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 100000 ||
      typeof sessionId !== "string" ||
      !sessionId ||
      sessionId.length > 1024 ||
      (messageId !== undefined && (typeof messageId !== "string" || messageId.length > 1024)) ||
      (source !== undefined && (typeof source !== "string" || source.length > 200))
    )
      throw Error("所选会话引用无效，请重新选择。");
    ids.add(id);
    return { id, text, sessionId, messageId, source };
  });
}

import {
  failedUserMessage,
  messageChangesReady,
  lastMessage,
  sessionBusy,
  sessionModeBlockReason,
  sessionResult,
} from "./sessions";
import type { Role } from "./types";

export type RemoteConfig = {
  server: string;
  room: string;
  desktopToken: string;
  mobileToken: string;
  key: string;
  expires: number;
  trusted?: boolean;
  revokePending?: boolean;
  scope?: RemoteScope;
  peerName?: string;
};

export const isMobileRemoteChannel = (channel: string) =>
  channel === "mobile" || channel.startsWith("mobile:");

export function createRemote(
  channel: string,
  lifecycle?: { save: () => Promise<void>; remove: () => Promise<void> },
) {
  type RemoteSnapshot = { sessions: Array<{ id: string }>; [key: string]: unknown };
  const media = new RemoteMedia();
  type SearchHit = { kind: "session" | "schedule"; id: string };
  let lastSearch: { query: string; version: string; items: SearchHit[] } | undefined;
  let searchSequence = 0;
  const desktopWorkspace = new RemoteDesktopWorkspace();
  const sendReceipts = new Map<string, Promise<{ ok: true }>>();
  const artifacts = new RemoteArtifacts();
  const uploads = new RemoteUploads((name, data) => call("import_attachment", { name, data }));
  const shareUpload = createShareUpload();
  const useRemote = create<{
    config?: RemoteConfig;
    status: string;
    peer: string;
    approved: boolean;
    pending: boolean;
    sharing: boolean;
    suspended: boolean;
    error: string;
  }>(() => ({
    status: "disconnected",
    peer: "",
    approved: false,
    pending: false,
    sharing: false,
    suspended: false,
    error: "",
  }));
  const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
  const pairedScope = () => remoteScope(useRemote.getState().config?.scope);
  const scope = (): RemoteScope => {
    const paired = pairedScope();
    const connected = !!currentRemoteAccess();
    if (allowsDesktopControl(paired)) return connected ? "collaboration_screen" : "screen";
    return connected && allowsCollaboration(paired) ? "collaboration" : "approval";
  };
  let peerSupportsCombinedScope = false;
  const consent = (allowed: boolean) => {
    const granted = scope();
    return {
      type: "consent",
      allowed,
      ...(granted === "collaboration" ||
      (granted === "collaboration_screen" && !peerSupportsCombinedScope)
        ? {}
        : { scope: granted }),
    };
  };
  const seen = new Set<string>();
  let selectedSession = "";
  let sideSession = "";
  // Tool-panel navigation changes the hub state too. Keep those transient
  // changes out of the remote snapshot path when the synchronized data did
  // not change.
  let snapshotCache:
    | {
        sessions: unknown;
        schedules: unknown;
        roles: unknown;
        workspaces: unknown;
        resources: unknown;
        plugins: unknown;
        agents: unknown;
        detections: unknown;
        providerInstances: unknown;
        defaultPermissionMode: unknown;
        lumoAppearance?: string;
        inboxPage: unknown;
        selectedSession: string;
        sideSession: string;
        device: unknown;
        value: RemoteSnapshot;
      }
    | undefined;
  const broadcast = coalesceBroadcast(async (receiptId) => {
    if (useRemote.getState().approved)
      await send(
        { type: "snapshot", result: snapshot(), ...(receiptId ? { receiptId } : {}) },
        allowsCollaboration(scope()) ? currentRemoteAccess()?.id : undefined,
      );
  });
  let initialized: Promise<void> | undefined;
  let cleanupListeners: (() => void) | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pairingTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  let connectionId = "";
  let peerEpoch = 0;
  let stopped = true;
  let deviceInfo: { id: string; name: string } | undefined;
  function retryRemote() {
    if (stopped || reconnectTimer || !useRemote.getState().config) return;
    const delay = Math.min(20000, 750 * 2 ** Math.min(reconnectAttempt++, 5)) + Math.random() * 300;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      const config = useRemote.getState().config;
      if (!stopped && config) void remoteStart(config).catch(() => retryRemote());
    }, delay);
  }

  let credentialsQueue: Promise<unknown> = Promise.resolve();
  function withCredentials<T>(action: () => Promise<T>) {
    const pending = credentialsQueue.then(action);
    credentialsQueue = pending.catch(() => {});
    return pending;
  }
  function credentials(value: RemoteConfig | null, clear: boolean) {
    return withCredentials(() =>
      call<RemoteConfig | null>("remote_credentials", { value, clear, channel }),
    );
  }
  async function rememberRemote(config: RemoteConfig) {
    await withCredentials(async () => {
      await lifecycle?.save();
      await call("remote_credentials", {
        value: { ...config, expires: 0 },
        clear: false,
        channel,
      });
    });
  }
  async function savePeerName(room: string, name: string, onlyIfMissing = false) {
    await withCredentials(async () => {
      const { config } = useRemote.getState();
      if (config?.room !== room || !config.trusted || config.revokePending) return;
      if (onlyIfMissing && config.peerName) return;
      const named = { ...config, peerName: name };
      await call("remote_credentials", { value: named, clear: false, channel });
      if (useRemote.getState().config === config) useRemote.setState({ config: named });
    });
  }
  async function remoteStart(config: RemoteConfig) {
    if (config.revokePending) throw Error("解除配对尚未完成，请联网重试");
    assertCurrentService(config.server);
    if (!config.trusted && config.expires > 0 && config.expires <= Date.now())
      throw Error("配对邀请已过期，请重新生成连接码");
    stopped = false;
    broadcast.cancel();
    peerEpoch++;
    shareUpload.reset();
    clearTimeout(reconnectTimer);
    clearTimeout(pairingTimer);
    reconnectTimer = undefined;
    connectionId = crypto.randomUUID();
    peerSupportsCombinedScope = false;
    const current = connectionId;
    if (!config.trusted && config.expires > 0)
      pairingTimer = setTimeout(() => {
        if (connectionId === current && !useRemote.getState().config?.trusted)
          void remoteClose().catch((error) => useRemote.setState({ error: errorText(error) }));
      }, config.expires - Date.now());
    const samePair = useRemote.getState().config?.room === config.room;
    useRemote.setState({
      config,
      status: "connecting",
      approved: false,
      sharing: false,
      suspended: false,
      pending: false,
      error: "",
    });
    seen.clear();
    if (!samePair) {
      lastSearch = undefined;
      uploads.reset();
      sendReceipts.clear();
      media.reset();
      artifacts.reset();
      desktopWorkspace.reset();
    }
    try {
      if (!deviceInfo && desktop)
        deviceInfo = await call<{ id: string; name: string }>("desktop_device_info").catch(
          () => undefined,
        );
      if (current !== connectionId || stopped) return;

      await call("remote_connect", {
        server: config.server,
        room: config.room,
        token: config.desktopToken,
        key: config.key,
        connectionId: current,
        channel,
      });
    } catch (error) {
      if (connectionId === current && !stopped) {
        useRemote.setState({
          status: "disconnected",
          error: "连接暂时中断，正在自动重试…",
        });
        retryRemote();
      }
      throw error;
    }
  }
  function clearConnection() {
    stopped = true;
    lastSearch = undefined;
    broadcast.cancel();
    peerEpoch++;
    shareUpload.reset();
    sendReceipts.clear();
    connectionId = "";
    clearTimeout(reconnectTimer);
    clearTimeout(pairingTimer);
    reconnectTimer = undefined;
    reconnectAttempt = 0;
    uploads.reset();
    media.reset();
    artifacts.reset();
    desktopWorkspace.reset();
    snapshotCache = undefined;
    seen.clear();
    useRemote.setState(({ config }) => ({
      config: config?.trusted || config?.revokePending ? config : undefined,
      approved: false,
      sharing: false,
      pending: false,
      status: "disconnected",
      peer: "",
    }));
  }
  async function remoteClose(revoke = true) {
    const { config } = useRemote.getState();
    clearConnection();
    const epoch = peerEpoch;
    let failure: unknown;
    // Keep only what is needed to retry the DELETE, never a usable pairing.
    const pending =
      revoke && (config?.trusted || config?.revokePending)
        ? {
            server: config.server,
            room: config.room,
            desktopToken: config.desktopToken,
            key: "",
            mobileToken: "",
            expires: 0,
            trusted: false,
            revokePending: true,
            ...(config.peerName ? { peerName: config.peerName } : {}),
          }
        : null;
    useRemote.setState({ config: pending ?? undefined });
    const removingCredentials = credentials(pending, !pending);
    try {
      await call("remote_disconnect", { channel });
    } catch (e) {
      failure = e;
    }
    try {
      await removingCredentials;
      if (epoch === peerEpoch) useRemote.setState({ config: pending ?? undefined, error: "" });
    } catch (e) {
      failure ??= e;
    }
    try {
      if (revoke && config)
        await call("remote_revoke", {
          server: config.server,
          room: config.room,
          token: config.desktopToken,
        });
      if (pending && epoch === peerEpoch) {
        await credentials(null, true);
        if (epoch === peerEpoch) useRemote.setState({ config: undefined, error: "" });
      }
    } catch (e) {
      failure ??= e;
    }
    if (failure) throw new Error(`已停止本次连接，解除配对未完成：${errorText(failure)}`);
    if (epoch === peerEpoch) await lifecycle?.remove();
  }
  async function remoteSuspend() {
    clearConnection();
    useRemote.setState({ suspended: true });
    await call("remote_disconnect", { channel });
  }
  async function setDesktopPermission(enabled: boolean) {
    const config = useRemote.getState().config;
    if (!config?.trusted || config.revokePending) throw Error("请先确认设备配对");
    if (allowsDesktopControl(pairedScope()) === enabled) return;
    await withCredentials(async () => {
      const scope = await call<RemoteScope>("remote_set_screen_permission", {
        channel,
        room: config.room,
        enabled,
      });
      await publishPairingScope(config.room, scope);
    });
  }
  async function publishPairingScope(room: string, scope: RemoteScope) {
    const { config, approved } = useRemote.getState();
    if (config?.room !== room || !config.trusted || config.revokePending) return;
    useRemote.setState({ config: { ...config, scope } });
    snapshotCache = undefined;
    if (!approved) return;
    broadcast.cancel({ keepNegotiation: true });
    try {
      await send(consent(true));
    } finally {
      broadcast.schedule();
    }
  }
  async function send(value: unknown, accessId?: string) {
    const { config } = useRemote.getState();
    if (!config || stopped || (accessId && !currentRemoteAccess(accessId))) return;
    const started = performance.now();
    const packet = encryptPacket(config.key, config.room, value, random);
    const elapsed = performance.now() - started;
    if (elapsed >= 250) diagnostic("native_ok", "remote_packet_encode", elapsed);
    await call("remote_send", {
      channel,
      packet,
      ...(accessId ? { accessId } : {}),
    });
  }
  function permissionMode(value: unknown) {
    return value === "ask" || value === "auto" || value === "full" ? value : undefined;
  }
  function remoteApproval(approval: NonNullable<import("./types").Message["approval"]>) {
    const details = approvalDetails(approval.title, approval.input);
    const lumo = lumoApproval(approval.input);
    const input = approval.input as { questions?: Record<string, unknown>[] } | undefined;
    return {
      id: approval.id,
      title: (approval.question ? approval.title : details.title).slice(0, 256),
      description: details.description.slice(0, 3000),
      command: details.command.slice(0, 3000),
      question: approval.question,
      input: lumo
        ? { lumo }
        : approval.question && Array.isArray(input?.questions)
          ? {
              questions: input.questions
                .filter((q) => q && typeof q === "object")
                .slice(0, 8)
                .map((q) => ({
                  id: String(q.id ?? q.question ?? q.header ?? "").slice(0, 512),
                  question: String(q.question ?? q.header ?? "").slice(0, 500),
                  options: (Array.isArray(q.options) ? q.options : [])
                    .slice(0, 10)
                    .map((option) =>
                      typeof option === "string"
                        ? option.slice(0, 120)
                        : { label: String(option?.label ?? "").slice(0, 120) },
                    ),
                })),
            }
          : undefined,
    };
  }
  function snapshot(history?: { sessionId: string; before: string }) {
    if (!allowsCollaboration(scope()))
      return {
        sessions: [],
        agents: [],
        workspaces: [],
        device: deviceInfo,
        updated: Date.now(),
        // Older controllers understand this flag as no workspace access.
        capabilities:
          scope() === "screen"
            ? ["approval_only_v1", "remote_screen_v1", positionedScrollCapability]
            : ["approval_only_v1"],
      };
    const started = performance.now();
    let hub = useHub.getState();
    const ledgerChanged = hub.sessions.some((session) => ensureContextLedger(session));
    if (ledgerChanged) {
      void hub.save().catch(() => {});
      hub = useHub.getState();
    }
    const inboxPage = useTaskInbox.getState().page;
    if (
      !history &&
      snapshotCache &&
      snapshotCache.sessions === hub.sessions &&
      snapshotCache.schedules === hub.schedules &&
      snapshotCache.roles === hub.roles &&
      snapshotCache.workspaces === hub.workspaces &&
      snapshotCache.resources === hub.resources &&
      snapshotCache.plugins === hub.plugins &&
      snapshotCache.agents === hub.agents &&
      snapshotCache.detections === hub.detections &&
      snapshotCache.providerInstances === hub.providerInstances &&
      snapshotCache.defaultPermissionMode === hub.defaultPermissionMode &&
      snapshotCache.lumoAppearance === hub.lumoAppearance &&
      snapshotCache.inboxPage === inboxPage &&
      snapshotCache.selectedSession === selectedSession &&
      snapshotCache.sideSession === sideSession &&
      snapshotCache.device === deviceInfo
    )
      return snapshotCache.value;
    const index = computerSessionIndex(hub.sessions, 0, 1);
    const reviewSessions = new Set(
      inboxPage.items
        .filter(
          (item) =>
            item.sessionId &&
            item.state === "started" &&
            !item.management?.archivedAt &&
            item.executionLinked !== false &&
            taskInboxStage(item) === "review",
        )
        .map((item) => item.sessionId),
    );
    const detailed = (id: string) => id === selectedSession || id === sideSession;
    const sessions = hub.sessions
      .filter(
        (session) =>
          !session.skydive &&
          (!session.scheduleId || detailed(session.id) || session.id === history?.sessionId),
      )
      .slice()
      .sort(
        (a, b) =>
          Number(b.id === (history?.sessionId || selectedSession)) -
            Number(a.id === (history?.sessionId || selectedSession)) ||
          Number(!!a.archivedAt) - Number(!!b.archivedAt) ||
          (b.pinnedAt || 0) - (a.pinnedAt || 0) ||
          b.created - a.created,
      )
      .filter((session) => !history || session.id === history.sessionId)
      .map((session) => ({
        id: session.id,
        kind: session.kind,
        inboxId: session.inboxId,
        needsReview: reviewSessions.has(session.id) || undefined,
        resultRunId:
          session.status === "completed" || session.status === "error"
            ? session.messages.at(-1)?.runId || session.messages.at(-1)?.id
            : undefined,
        result: sessionResult(session),
        lumoDelegation: session.lumoDelegation,
        detailVersion: remoteSessionVersion(session, hub.roles, hub.workspaces),
        messageView: detailed(session.id) || history ? "full" : "preview",
        executionToken: computerExecutionToken(session),
        scheduleId: session.scheduleId,
        deviceTask: session.deviceTask
          ? {
              id: session.deviceTask.id,
              error: session.deviceTask.error,
              ...(session.deviceTask.contextSnapshot
                ? {
                    commandId: session.deviceTask.commandId,
                    attemptId: session.deviceTask.attemptId,
                    contextDigest: session.deviceTask.contextSnapshot.digest,
                    revision: session.deviceTask.contextProjection?.revision,
                    eventSeq: session.deviceTask.contextProjection?.eventSeq,
                    state: session.deviceTask.contextProjection?.state,
                  }
                : {}),
            }
          : undefined,
        name: session.name.slice(0, 200),
        status: session.messages.some((m) => m.status === "approval" && m.approval)
          ? "approval"
          : session.status,
        mode: session.mode,
        permissionMode: session.permissionMode || hub.defaultPermissionMode || "ask",
        pendingApprovals:
          detailed(session.id) && !history
            ? session.messages
                .filter((m) => m.approval && m.runId && m.status === "approval")
                .slice(-16)
                .map((m) => ({ messageId: m.id, approval: remoteApproval(m.approval!) }))
            : undefined,
        modeLocked: !!sessionModeBlockReason(session),
        agentId: session.agentId,
        providerInstanceId: session.providerInstanceId,
        nativeModel: session.nativeModel,
        reasoningEffort: session.reasoningEffort,
        contextIds: session.contextIds?.slice(0, 100),
        profileId: session.profileId,
        workspaceId: session.workspaceId,
        created: session.created,
        pinnedAt: session.pinnedAt,
        archivedAt: session.archivedAt,
        roleIds: session.roleIds,
        busy: sessionBusy(session),
        queuePaused: session.queuePaused,
        queueDetail: session.queueDetail?.slice(0, 500),
        queueCount: session.queuedMessages?.length || 0,
        queuedMessages: (detailed(session.id) ? session.queuedMessages || [] : [])
          .filter((message) => !isLumoReceiptMessage(message))
          .slice(0, 50)
          .map((m) => ({
            id: m.id,
            runId: m.runId,
            text: m.blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n")
              .slice(0, 2000),
            revision: m.queueRevision,
            attachments: m.attachments?.map(({ id, name, size, mime }) => ({
              id,
              name: name.slice(0, 255),
              size,
              mime,
            })),
          })),
        teamRun:
          session.mode === "team" && session.teamRun
            ? {
                interaction:
                  session.id === selectedSession
                    ? session.teamRun.governance?.interaction
                    : undefined,
                id: session.teamRun.id,
                hostManaged: !!session.teamRun.hostManaged,
                status: session.teamRun.status,
                detail: session.teamRun.detail?.slice(0, 500),
                taskCount: session.teamRun.tasks.filter((t) => t.status !== "superseded").length,
                members:
                  session.id === selectedSession
                    ? teamActivities(session, hub.roles).map(
                        ({
                          roleId,
                          name,
                          state,
                          label,
                          detail,
                          taskId,
                          messageId,
                          completed,
                          total,
                        }) => ({
                          roleId,
                          name,
                          state,
                          label,
                          detail: detail.slice(0, 250),
                          taskId,
                          messageId,
                          completed,
                          total,
                        }),
                      )
                    : [],
                review:
                  session.id === selectedSession && session.teamRun.review
                    ? {
                        verdict: session.teamRun.review.verdict,
                        evidence: session.teamRun.review.evidence.map((e) => e.slice(0, 600)),
                      }
                    : undefined,
                reworkRounds: session.teamRun.reworkRounds,
                maxReworkRounds: session.teamRun.maxReworkRounds,
                completedCount: session.teamRun.tasks.filter((t) => t.status === "completed")
                  .length,
                tasks: (session.id === selectedSession
                  ? session.teamRun.tasks
                      .filter((t) => t.status !== "superseded")
                      .sort(
                        (a, b) =>
                          Number(b.status === "running") - Number(a.status === "running") ||
                          Number(b.status === "pending") - Number(a.status === "pending"),
                      )
                      .slice(0, 50)
                  : []
                ).map((t) => ({
                  id: t.id,
                  title: t.title.slice(0, 160),
                  name: hub.roles.find((r) => r.id === t.roleId)?.name.slice(0, 80) || "成员",
                  status: t.status,
                  phase: t.phase,
                  waitingReason: t.waitingReason?.slice(0, 250),
                })),
              }
            : undefined,
        execution: session.execution && {
          kind: session.execution.kind,
          status: session.execution.status,
          objective: session.execution.objective.slice(0, 1000),
        },
        messageTotal: session.messages.filter((message) => !isLumoReceiptMessage(message)).length,
        messages: session.messages
          .slice(
            0,
            history
              ? Math.max(
                  0,
                  session.messages.findIndex((m) => m.id === history.before),
                )
              : undefined,
          )
          .filter((message) => !isLumoReceiptMessage(message))
          .slice(detailed(session.id) || history ? -25 : -3)
          .map((m) => ({
            id: m.id,
            lumoWorkIds: m.lumoWorkIds,
            lumoReplyTo: m.lumoReplyTo,
            lumoRelatedMessageId: m.lumoRelatedMessageId,
            lumoProgress: m.lumoProgress,
            pluginPush: m.pluginPush && {
              pluginId: m.pluginPush.pluginId,
              pluginName: m.pluginPush.pluginName,
              mode: m.pluginPush.mode,
              title: m.pluginPush.title,
              sourceRef: m.pluginPush.sourceRef,
            },
            runId: m.runId,
            agentId: m.agentId,
            roleId: m.roleId,
            avatar: m.avatar,
            finishedAt: m.finishedAt,
            agentReadyAt: m.agentReadyAt,
            segmentClosed: m.segmentClosed,
            teamRunId: m.teamRunId,
            teamTaskId: m.teamTaskId,
            teamTaskTitle: m.teamTaskTitle?.slice(0, 200),
            agentHealth: m.agentHealth,
            agentConfiguration: m.agentConfiguration,
            name: m.name?.slice(0, 200),
            role: m.role,
            executionKind: m.executionKind,
            time: m.time,
            status: m.status,
            sendError: m.sendError?.slice(0, 16000),
            mentionNames:
              m.role === "user"
                ? (m.mentionIds || []).flatMap((id) => {
                    const name =
                      hub.resources.find((resource) => id === `resource:${resource.id}`)?.name ||
                      hub.roles.find((role) => id === role.id)?.name ||
                      hub.plugins.find((plugin) => id === `plugin:${plugin.manifest.id}`)?.manifest
                        .name;
                    if (name) return [name];
                    const path = /^(file|directory):(.+)$/.exec(id);
                    if (!path) return [];
                    const basename =
                      path[2]
                        .replace(/[\\/]+$/, "")
                        .split(/[\\/]/)
                        .pop() || "";
                    return path[1] === "directory" ? [basename + "/", basename] : [basename];
                  })
                : undefined,
            failed: m.role === "user" && failedUserMessage(session, m.id),
            fileChanges: (messageChangesReady(m, session) ? m.fileChanges : undefined)
              ?.slice(0, 10)
              .map((f) => ({ ...f, path: f.path.slice(0, 1024) })),
            artifacts: messageChangesReady(m, session)
              ? runMessageArtifacts(
                  m,
                  session,
                  session.directory ||
                    hub.workspaces.find((workspace) => workspace.id === session.workspaceId)?.path,
                )?.slice(0, 30)
              : undefined,
            fileChangeCount: messageChangesReady(m, session) ? m.fileChanges?.length : undefined,
            fileChangeSummary:
              m.fileChanges && messageChangesReady(m, session)
                ? summarizeFileChanges(m.fileChanges)
                : undefined,
            attachments: m.attachments?.map((file) => ({
              id: file.id,
              name: file.name.slice(0, 255),
              size: file.size,
              mime: file.mime,
            })),
            blocks: (detailed(session.id) || history
              ? m.blocks
              : m.blocks.filter((b) => b.type === "text")
            ).map((b) => ({
              ...b,
              status:
                b.type === "text" && m.status === "error" && b.text.trim() === m.sendError?.trim()
                  ? "error"
                  : b.status,
              contentVersion: remoteContentVersion(b),
              title: b.title?.slice(0, 200),
              summary: {
                label: activityLabel(b).label.slice(0, 100),
                detail: activityLabel(b).detail.slice(0, 500),
              },
              image: !!toolImagePath(b),
              truncated: !!b.textSource || b.text.length > 16000,
              text: b.text.length > 16000 ? b.text.slice(0, 16000) + "…[内容已截取]" : b.text,
            })),
            text: m.blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text || "")
              .join("\n")
              .slice(0, 4000),
            approval:
              m.approval && m.status === "approval" && detailed(session.id) && !history
                ? remoteApproval(m.approval)
                : undefined,
          })),
      }));
    const result = limitSnapshot(
      {
        sessions,
        selectedSessionId: selectedSession,
        sessionIndexVersion: index.version,
        sessionIndexTotal: index.total,
        taskInboxCounts: inboxPage.counts,
        taskCenterVersion: JSON.stringify([
          inboxPage.items.map((i) => [
            i.id,
            i.revision,
            i.runId,
            i.stage,
            i.executionStatus,
            i.executionWaiting,
            i.controlPending,
            i.notesUpdatedAt,
          ]),
          (hub.schedules || [])
            .slice(0, 100)
            .map((t) => [
              t.id,
              t.updatedAt,
              t.enabled,
              t.nextRun,
              t.runs[0]?.id,
              t.runs[0]?.status,
            ]),
        ]),
        scheduleCount: hub.schedules?.length || 0,
        providerInstances: (hub.providerInstances || []).slice(0, 100).map((item) => ({
          id: item.id,
          agentId: item.agentId,
          name: item.name.slice(0, 80),
        })),
        agents: hub.agents
          .filter((a) => hub.detections.some((d) => d.id === a.id && d.installed))
          .slice(0, 100)
          .map((a) => ({
            id: a.id,
            name: a.name.slice(0, 200),
            customModels: a.protocol !== "acp",
          })),
        device: deviceInfo,
        lumoAppearanceVersion: remoteLumoAppearance(hub.lumoAppearance).version,
        workspaces: hub.workspaces
          .filter((workspace) => !workspace.hidden)
          .slice(0, 100)
          .map((w) => ({ id: w.id, name: w.name.slice(0, 200), pinnedAt: w.pinnedAt })),
        roles: hub.roles
          .filter(
            (role) =>
              !role.archivedAt && hub.detections.some((d) => d.id === role.agentId && d.installed),
          )
          .slice(0, 100)
          .map((role) => ({
            id: role.id,
            name: role.name.slice(0, 200),
            agentId: role.agentId,
          })),
        capabilities: [
          ...(allowsDesktopControl(scope())
            ? ["remote_screen_v1", positionedScrollCapability]
            : []),
          "lumo",
          "desktop_queue_tray_v1",
          "message_history",
          "session_cache",
          sessionResultReadCapability,
          "device_tasks",
          "device_context_v1",
          "collaboration_workcopies",
          "device_task_diff",
          "attachments",
          "session_management",
          "session_mode",
          "project_browser",
          "message_images",
          "file_changes",
          "message_artifacts",
          "provider_instances",
          "session_agent",
          "session_reasoning",
          "composer_catalog",
          "session_context",
          "session_permission",
          "project_git",
          "file_diff",
          "artifact_pages",
          "session_branch",
          "send_receipt",
          "text_references",
          "conversation_share_v1",
          shareUploadCapability,
          "desktop_ping",
          "host_queue",
          "task_center",
          "host_team",
          "desktop_workspace_v1",
          "task_default_permission_v1",
          "task_defaults_v1",
          "task_default_roles_v1",
          "task_global_automation_v1",
          "task_timeline_v1",
          "task_timeline_rich_v1",
          ...(isMobileRemoteChannel(channel) && allowsDesktopControl(pairedScope())
            ? [pairingDelegationCapability, assistedScreenPermissionCapability]
            : []),
        ],
        updated: Date.now(),
      },
      history?.sessionId || selectedSession,
    );
    const elapsed = performance.now() - started;
    if (elapsed >= 250) diagnostic("native_ok", "remote_snapshot_build", elapsed);
    if (!history)
      snapshotCache = {
        sessions: hub.sessions,
        schedules: hub.schedules,
        roles: hub.roles,
        workspaces: hub.workspaces,
        resources: hub.resources,
        plugins: hub.plugins,
        agents: hub.agents,
        detections: hub.detections,
        providerInstances: hub.providerInstances,
        defaultPermissionMode: hub.defaultPermissionMode,
        lumoAppearance: hub.lumoAppearance,
        inboxPage,
        selectedSession,
        sideSession,
        device: deviceInfo,
        value: result,
      };
    return result;
  }
  async function approveRemote(allow: boolean) {
    const config = useRemote.getState().config;
    const current = connectionId;
    const epoch = peerEpoch;
    if (!current || stopped) return;
    if (allow && config) {
      if (config.expires > 0 && config.expires <= Date.now() && !config.trusted)
        throw Error("配对邀请已过期，请重新生成连接码");
      const trusted: RemoteConfig = {
        ...config,
        trusted: true,
        expires: 0,
        ...(useRemote.getState().peer ? { peerName: useRemote.getState().peer } : {}),
        ...(!config.trusted ? { scope: "collaboration" } : {}),
      };
      if (!config.trusted) await openRemoteAccessForPairing();
      if (current !== connectionId || stopped || epoch !== peerEpoch) return;
      await rememberRemote(trusted);
      if (current !== connectionId || stopped) return;
      clearTimeout(pairingTimer);
      useRemote.setState({ config: trusted });
      if (epoch !== peerEpoch) return;
    }
    useRemote.setState({ approved: allow, pending: false });
    try {
      await send(consent(allow));
    } finally {
      if (!allow && current === connectionId) await remoteClose();
    }
    if (allow && epoch === peerEpoch) broadcast.schedule();
  }
  function validateContextIds(
    hub: ReturnType<typeof useHub.getState>,
    value: unknown,
    workspaceId: unknown,
    directory?: string,
    selected: string[] = [],
  ) {
    if (!Array.isArray(value) || value.length > 100) throw Error("会话资源无效，请重新选择");
    const project = hub.workspaces.find((item) => item.id === workspaceId && !item.hidden);
    const inScope = workspaceResourceFilter(
      hub.workspaces,
      hub.libraryRoot,
      project?.id,
      directory,
    );
    const available = new Set(
      hub.resources
        .filter(
          (resource) => ["skill", "rule", "knowledge"].includes(resource.kind) && inScope(resource),
        )
        .map(({ id }) => id),
    );
    if (
      value.some((id) => typeof id !== "string" || (!available.has(id) && !selected.includes(id)))
    )
      throw Error("会话资源已变化，请重新选择");
    return [...new Set<string>(value)];
  }

  function validateRoles(value: unknown, fallback: string[]) {
    const hub = useHub.getState();
    if (value === undefined) return fallback;
    if (
      !Array.isArray(value) ||
      value.length > 30 ||
      new Set(value).size !== value.length ||
      value.some(
        (id) =>
          typeof id !== "string" ||
          !hub.roles.some(
            (role) =>
              role.id === id && hub.detections.some((d) => d.id === role.agentId && d.installed),
          ),
      )
    )
      throw new Error("群聊成员不可用，请重新选择");
    return value as string[];
  }
  function remoteAgent(
    hub: ReturnType<typeof useHub.getState>,
    agentId: unknown,
    instanceId: unknown,
  ) {
    const agent = hub.agents.find((item) => item.id === agentId);
    if (!agent || !hub.detections.some((item) => item.id === agentId && item.installed))
      throw Error("Agent 不可用，请重新选择");
    if (instanceId !== undefined && typeof instanceId !== "string")
      throw Error("账号实例无效，请重新选择账号。");
    return instanceAgent(agent, hub.providerInstances, instanceId || undefined);
  }

  async function remoteAgentSelection(
    hub: ReturnType<typeof useHub.getState>,
    args: Record<string, unknown>,
  ): Promise<RemoteAgentSelection> {
    const agent = remoteAgent(hub, args.agentId, args.providerInstanceId);
    const { nativeModel, profileId } = args;
    if (
      nativeModel !== undefined &&
      (typeof nativeModel !== "string" ||
        nativeModel.length > 200 ||
        controlCharacters.test(nativeModel))
    )
      throw Error("模型无效，请重新选择");
    if (
      profileId !== undefined &&
      (typeof profileId !== "string" ||
        (profileId && !hub.profiles.some((profile) => profile.id === profileId)))
    )
      throw Error("自定义模型不可用，请重新选择");
    if (nativeModel && profileId) throw Error("请选择一个模型");
    if (profileId && agent.protocol === "acp")
      throw Error(`${agent.name} 不支持自定义模型，请选择该 Agent 的模型或切换执行器。`);
    const { reasoningEffort } = args;
    if (
      reasoningEffort !== undefined &&
      reasoningEffort !== "" &&
      !isReasoningEffort(reasoningEffort)
    )
      throw Error("思考深度无效，请重新选择");
    // Cursor's ACP runtime validates legacy effort values against the session menu.
    // The CLI model catalog now lists concrete variants without a separate effort menu.
    if (reasoningEffort && !usesCursorModelVariants(agent.id)) {
      const session = hub.sessions.find((item) => item.id === args.sessionId);
      const cwd =
        session?.directory ||
        hub.workspaces.find(
          (workspace) => workspace.id === (session?.workspaceId || args.workspaceId),
        )?.path;
      const models = profileId
        ? []
        : await discoverModels(agent, cwd, false, nativeModel || undefined).catch(() => []);
      const model = nativeModel
        ? models.find((item) => item.id === nativeModel)
        : models.find((item) => item.isDefault);
      const efforts = modelReasoningEfforts(agent.protocol, model);
      if (!efforts.length) throw Error("当前 Agent 或模型不支持选择思考深度");
      if (!efforts.some((effort) => effort.reasoningEffort === reasoningEffort))
        throw Error("当前模型不支持所选思考深度，请刷新模型列表后重试");
    }
    return {
      agentId: agent.id,
      providerInstanceId: agent.instanceId || undefined,
      nativeModel: nativeModel || undefined,
      profileId: profileId || "",
      reasoningEffort: reasoningEffort || undefined,
    };
  }

  function liveContextState(
    session: ReturnType<typeof useHub.getState>["sessions"][number],
  ): ContextState {
    const task = session.deviceTask;
    if (!task) return "unknown";
    const last = lastMessage(session.messages, (message) => message.role === "assistant");
    return task.error
      ? "failed"
      : session.status === "approval"
        ? "waiting_approval"
        : sessionBusy(session) || session.status === "thinking"
          ? "running"
          : last?.status === "completed"
            ? "succeeded"
            : last && ["error", "cancelled"].includes(last.status || "")
              ? last.status === "cancelled"
                ? "cancelled"
                : "failed"
              : "accepted";
  }

  function acceptedContextEvent(
    task: NonNullable<ReturnType<typeof useHub.getState>["sessions"][number]["deviceTask"]>,
    sessionId: string,
    at: number,
  ): ContextRuntimeEvent | undefined {
    const snapshot = task.contextSnapshot;
    const attemptId = task.attemptId || snapshot?.attemptId;
    if (!snapshot || !attemptId) return undefined;
    return {
      eventId: task.id + ":accepted",
      streamId: attemptId,
      taskId: task.id,
      attemptId,
      seq: 1,
      revision: snapshot.revision,
      kind: "task.accepted",
      state: "accepted",
      commandId: task.commandId || task.id,
      at,
      data: { sessionId },
    };
  }

  function messageContextEvent(
    task: NonNullable<ReturnType<typeof useHub.getState>["sessions"][number]["deviceTask"]>,
    session: ReturnType<typeof useHub.getState>["sessions"][number],
    message: ReturnType<typeof useHub.getState>["sessions"][number]["messages"][number],
    seq: number,
  ): ContextRuntimeEvent | undefined {
    const snapshot = task.contextSnapshot;
    const attemptId = task.attemptId || snapshot?.attemptId;
    if (!snapshot || !attemptId) return undefined;
    const state: ContextState =
      message.role === "assistant"
        ? message.status === "completed"
          ? "succeeded"
          : message.status === "error"
            ? "failed"
            : message.status === "cancelled"
              ? "cancelled"
              : message.status === "approval"
                ? "waiting_approval"
                : "running"
        : "running";
    return {
      eventId: task.id + ":message:" + message.id + ":" + (message.status || "pending"),
      streamId: attemptId,
      taskId: task.id,
      attemptId,
      seq,
      revision: task.contextProjection?.revision || snapshot.revision,
      kind: message.role === "assistant" ? "message.assistant" : "message.user",
      state,
      commandId: task.commandId || task.id,
      at: message.time,
      data: {
        sessionId: session.id,
        messageId: message.id,
        messageStatus: message.status || "pending",
        ...(message.role === "assistant" && message.status === "completed"
          ? {
              result: message.blocks
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n")
                .slice(0, 4000),
            }
          : {}),
      },
    };
  }

  function ensureContextLedger(session: ReturnType<typeof useHub.getState>["sessions"][number]) {
    const task = session.deviceTask;
    if (!task?.contextSnapshot) return false;
    const accepted = acceptedContextEvent(task, session.id, session.created);
    if (!accepted) return false;
    const events = [...(task.contextEvents || [])];
    if (!events.some((event) => event.eventId === accepted.eventId)) events.unshift(accepted);
    const seenMessages = new Set(
      events
        .map((event) =>
          event.data?.messageId && typeof event.data.messageStatus === "string"
            ? String(event.data.messageId) + ":" + event.data.messageStatus
            : "",
        )
        .filter(Boolean),
    );
    let nextSeq = 0;
    for (const event of events) nextSeq = Math.max(nextSeq, event.seq);
    for (const message of session.messages) {
      const key = message.id + ":" + (message.status || "pending");
      if (seenMessages.has(key)) continue;
      const event = messageContextEvent(task, session, message, ++nextSeq);
      if (event) {
        events.push(event);
        seenMessages.add(key);
      }
    }
    const state = liveContextState(session);
    if (events.at(-1)?.state !== state) {
      const attemptId = task.attemptId || task.contextSnapshot.attemptId;
      events.push({
        eventId: task.id + ":state:" + (nextSeq + 1),
        streamId: attemptId,
        taskId: task.id,
        attemptId,
        seq: ++nextSeq,
        revision: task.contextProjection?.revision || task.contextSnapshot.revision,
        kind: "task.state",
        state,
        commandId: task.commandId || task.id,
        at: Date.now(),
        data: {
          sessionId: session.id,
          ...(task.error ? { error: task.error.slice(0, 2000) } : {}),
        },
      });
    }
    const previous = task.contextEvents || [];
    const last = events.at(-1);
    const changed =
      previous.length !== events.length ||
      previous.at(-1)?.eventId !== last?.eventId ||
      task.contextProjection?.eventSeq !== last?.seq ||
      task.contextProjection?.state !== last?.state;
    if (!changed) return false;
    patchSession(session.id, (current) => {
      if (
        current.deviceTask?.contextSnapshot?.digest !== task.contextSnapshot?.digest ||
        !current.deviceTask
      )
        return current;
      const projection =
        current.deviceTask.contextProjection ||
        initialContextProjection(current.deviceTask.contextSnapshot!, session.id);
      return {
        ...current,
        deviceTask: {
          ...current.deviceTask,
          contextEvents: events,
          contextProjection: {
            ...projection,
            eventSeq: last?.seq || projection.eventSeq,
            state: last?.state || projection.state,
            sessionId: session.id,
            ...(last ? { lastEvent: last } : {}),
          },
        },
      };
    });
    return true;
  }

  function contextStateForSession(session: ReturnType<typeof useHub.getState>["sessions"][number]) {
    const task = session.deviceTask;
    if (!task) return undefined;
    const snapshot = task.contextSnapshot;
    const attemptId = task.attemptId || snapshot?.attemptId || task.id;
    const state = task.contextEvents?.at(-1)?.state || liveContextState(session);
    const projection = task.contextProjection;
    const eventSeq = Math.max(projection?.eventSeq || 0, task.contextEvents?.at(-1)?.seq || 0);
    const last = lastMessage(session.messages, (message) => message.role === "assistant");
    return {
      id: session.id,
      taskId: task.id,
      attemptId,
      revision: projection?.revision || snapshot?.revision || 1,
      eventSeq,
      state,
      contextDigest: snapshot?.digest,
      error:
        task.error ||
        (state === "failed"
          ? last?.blocks
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("\n")
              .slice(0, 2000)
          : undefined),
    };
  }

  function contextEventsForSession(
    session: ReturnType<typeof useHub.getState>["sessions"][number],
  ): ContextRuntimeEvent[] {
    const task = session.deviceTask;
    if (!task) return [];
    if (task.contextEvents?.length) return task.contextEvents;
    const projection = contextStateForSession(session);
    if (!projection) return [];
    const attemptId = projection.attemptId;
    const events: ContextRuntimeEvent[] = [
      {
        eventId: task.id + ":accepted",
        streamId: attemptId,
        taskId: task.id,
        attemptId,
        seq: 1,
        revision: projection.revision,
        kind: "task.accepted",
        state: "accepted",
        commandId: task.commandId || task.id,
        at: session.created,
        data: { sessionId: session.id },
      },
    ];
    session.messages.forEach((message, index) => {
      const state: ContextState =
        message.role === "assistant"
          ? message.status === "completed"
            ? "succeeded"
            : message.status === "error"
              ? "failed"
              : message.status === "cancelled"
                ? "cancelled"
                : message.status === "approval"
                  ? "waiting_approval"
                  : "running"
          : "running";
      events.push({
        eventId: task.id + ":message:" + message.id + ":" + (message.status || "pending"),
        streamId: attemptId,
        taskId: task.id,
        attemptId,
        seq: index + 2,
        revision: projection.revision,
        kind: message.role === "assistant" ? "message.assistant" : "message.user",
        state,
        commandId: task.commandId || task.id,
        at: message.time,
        data: {
          sessionId: session.id,
          messageId: message.id,
          messageStatus: message.status || "pending",
          ...(message.role === "assistant" && message.status === "completed"
            ? {
                result: message.blocks
                  .filter((block) => block.type === "text")
                  .map((block) => block.text)
                  .join("\n"),
              }
            : {}),
        },
      });
    });
    return events;
  }

  async function dispatchRemote(request: RemoteMessage) {
    if (!useRemote.getState().approved) throw new Error("请在桌面端确认连接");
    const hub = useHub.getState();
    const args = request.args || {};
    if (!allowsCollaboration(scope())) {
      if (request.method === "snapshot") return snapshot();
      if (request.method !== "desktop_ping")
        throw Error("当前无法使用 Lumo 远程连接，可通过已授权的远程桌面操作。");
    }
    if (request.method?.startsWith("share_")) {
      const epoch = peerEpoch;
      const { dispatchConversationShare } = await import("./conversation-share");
      if (epoch !== peerEpoch || !useRemote.getState().approved)
        throw Error("电脑授权已失效，请重新连接");
      if (request.method === "share_create_part") {
        const payload = shareUpload.accept(args);
        return payload
          ? dispatchConversationShare("share_create", { payload }, hub.sessions)
          : null;
      }
      const { sessions, agents } = useHub.getState();
      return dispatchConversationShare(request.method, args, sessions, agents);
    }
    if (request.method?.startsWith("pairing_")) {
      const config = useRemote.getState().config;
      if (!isMobileRemoteChannel(channel)) throw Error("只有手机可以协助其他电脑配对");
      const epoch = peerEpoch;
      const assertPhone = () => {
        const current = useRemote.getState();
        if (
          !config?.trusted ||
          current.config?.room !== config.room ||
          !current.approved ||
          !current.config.trusted ||
          current.config.revokePending ||
          epoch !== peerEpoch
        )
          throw Error("手机授权连接已变化，请重新核对");
        if (!allowsDesktopControl(remoteScope(current.config.scope)))
          throw Error("请先在电脑上允许当前手机控屏");
      };
      assertPhone();
      const { pairingDelegation } = await import("./pairing-delegation-runtime");
      return pairingDelegation.dispatch(request.method, args, assertPhone, channel);
    }
    if (request.method === "desktop_ping") return { ok: true };
    if (request.method?.startsWith("lumo_")) {
      const result = await manageRemoteLumo(request.method, args, async (value) => {
        const selected = await remoteAgentSelection(hub, value);
        if (!useRemote.getState().approved) throw Error("电脑授权已失效，请重新连接");
        return selected;
      });
      if (request.method === "lumo_open") {
        selectedSession = (result as { id: string }).id;
        sideSession = "";
        snapshotCache = undefined;
        return { ...result, snapshot: snapshot() };
      }
      return result;
    }
    if (request.method === "task_inbox_import_attachment") return uploads.files([args.uploadId])[0];
    if (
      request.method?.startsWith("task_inbox_") ||
      request.method?.startsWith("task_automation_") ||
      request.method?.startsWith("task_defaults_") ||
      request.method?.startsWith("schedule_")
    )
      return manageTaskCenter(request.method, args);
    if (request.method === "find_device_task") {
      if (typeof args.taskId !== "string") throw new Error("协作任务标识无效");
      const existing = hub.sessions.find((session) => session.deviceTask?.id === args.taskId);
      return existing ? { id: existing.id } : null;
    }
    if (request.method === "device_task_state") {
      if (typeof args.taskId !== "string") throw Error("协作任务标识无效");
      const session = hub.sessions.find((s) => s.deviceTask?.id === args.taskId);
      if (!session) throw Error("未找到原任务，不能据此确认已停止");
      if (ensureContextLedger(session)) await hub.save();
      const currentSession =
        useHub.getState().sessions.find((item) => item.id === session.id) || session;
      const context = contextStateForSession(currentSession);
      if (session.deviceTask?.execution?.isolated && session.teamRun)
        return {
          taskId: args.taskId,
          sessionId: session.id,
          ...(context || {}),
          ...(await call<Record<string, unknown>>("host_collaboration_execution_state", {
            id: session.teamRun.id,
            sessionId: session.id,
          })),
        };
      const last = lastMessage(session.messages, (m) => m.role === "assistant");
      const quiescent =
        !sessionBusy(session) &&
        !!last &&
        ["completed", "error", "cancelled"].includes(last.status || "") &&
        (!session.teamRun || ["complete", "error", "paused"].includes(session.teamRun.status));
      return {
        taskId: args.taskId,
        sessionId: session.id,
        ...(context || {}),
        quiescent,
        terminalState: quiescent
          ? last?.status === "completed"
            ? "completed"
            : last?.status === "cancelled"
              ? "cancelled"
              : "failed"
          : "unknown",
        receiptId: last?.runId || last?.id || "",
      };
    }
    if (request.method === "device_task_events") {
      if (
        typeof args.taskId !== "string" ||
        !Number.isSafeInteger(args.afterSeq ?? 0) ||
        Number(args.afterSeq ?? 0) < 0
      )
        throw Error("协作任务或事件位置无效");
      const session = hub.sessions.find((s) => s.deviceTask?.id === args.taskId);
      if (!session) throw Error("未找到原任务，不能读取上下文事件");
      if (ensureContextLedger(session)) await hub.save();
      const currentSession =
        useHub.getState().sessions.find((item) => item.id === session.id) || session;
      const events = contextEventsForSession(currentSession);
      const afterSeq = Number(args.afterSeq || 0);
      const context = contextStateForSession(currentSession)!;
      return {
        taskId: args.taskId,
        attemptId: context.attemptId,
        revision: context.revision,
        eventSeq: context.eventSeq,
        events: events.filter((event) => event.seq > afterSeq).slice(0, 100),
        snapshotRequired: afterSeq > context.eventSeq,
      };
    }
    if (request.method === "device_task_result") {
      if (
        typeof args.taskId !== "string" ||
        !Number.isSafeInteger(args.offset ?? 0) ||
        Number(args.offset ?? 0) < 0
      )
        throw new Error("协作任务或内容范围无效");
      const session = hub.sessions.find((item) => item.deviceTask?.id === args.taskId);
      if (!session) throw new Error("协作会话不存在");
      const reply = lastMessage(session.messages, (message) => message.role === "assistant");
      const text =
        reply?.blocks
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n") || "";
      const offset = Number(args.offset || 0),
        end = Math.min(text.length, offset + 32000);
      return { text: text.slice(offset, end), nextOffset: end < text.length ? end : null };
    }
    if (
      ["device_task_artifacts", "device_task_bundle", "device_task_diff"].includes(
        request.method || "",
      )
    ) {
      if (typeof args.taskId !== "string") throw Error("协作任务标识无效");
      const session = hub.sessions.find((s) => s.deviceTask?.id === args.taskId);
      if (!session?.deviceTask?.execution?.isolated || !session.teamRun)
        throw Error("此任务尚无版本化协作成果");
      const collaboration = await call<import("./collaboration-data").NativeCollaboration | null>(
        "host_collaboration_read",
        { id: session.teamRun.id, sessionId: session.id },
      );
      if (request.method === "device_task_artifacts")
        return {
          workflowId: session.teamRun.id,
          sessionId: session.id,
          manifests: collaboration?.manifests || [],
        };
      if (
        typeof args.manifestId !== "string" ||
        !collaboration?.manifests.some((m) => m.id === args.manifestId)
      )
        throw Error("成果不属于该协作任务");
      const offset = args.offset ?? 0;
      if (!Number.isSafeInteger(offset) || Number(offset) < 0) throw Error("成果读取范围无效");
      if (request.method === "device_task_diff")
        return call("host_collaboration_diff", {
          id: session.teamRun.id,
          sessionId: session.id,
          manifestId: args.manifestId,
          path: args.path,
          offset,
        });
      const key = `${session.id}:${args.manifestId}`;
      let exported = collaborationBundles.get(key);
      if (!exported || Date.now() - exported.at > 60_000) {
        const bundle = await call<{ manifest: unknown; bundleBase64: string }>(
          "host_collaboration_export",
          { id: session.teamRun.id, sessionId: session.id, manifestId: args.manifestId },
        );
        if (bundle.bundleBase64.length > 28 * 1024 * 1024) throw Error("成果包超过传输上限");
        if (collaborationBundles.size >= 4)
          collaborationBundles.delete(collaborationBundles.keys().next().value!);
        exported = { ...bundle, at: Date.now() };
        collaborationBundles.set(key, exported);
      }
      const end = Math.min(exported.bundleBase64.length, Number(offset) + 32000);
      return {
        data: exported.bundleBase64.slice(Number(offset), end),
        nextOffset: end < exported.bundleBase64.length ? end : null,
      };
    }
    if (request.method === "dispatch_device_task") {
      const { taskId, text, workspaceId, agentId } = args;
      if (
        typeof taskId !== "string" ||
        !/^[a-zA-Z0-9_-]{10,80}$/.test(taskId) ||
        typeof text !== "string" ||
        !text.trim() ||
        text.length > 20000 ||
        typeof workspaceId !== "string" ||
        typeof agentId !== "string" ||
        !hub.workspaces.some((w) => w.id === workspaceId) ||
        !hub.detections.some((a) => a.id === agentId && a.installed)
      )
        throw new Error("协作任务、项目或执行器无效");
      const commandId = args.commandId === undefined ? taskId : args.commandId;
      if (
        typeof commandId !== "string" ||
        commandId.length < 1 ||
        commandId.length > 160 ||
        controlCharacters.test(commandId)
      )
        throw new Error("协作命令标识无效");
      let contextSnapshot: ContextSnapshot | undefined;
      if (args.contextSnapshot !== undefined) {
        contextSnapshot = assertContextSnapshot(args.contextSnapshot);
        if (
          contextSnapshot.taskId !== taskId ||
          contextSnapshot.intent.instruction !== text ||
          !contextSnapshot.projectRefs.some(
            (project) => project.role === "primary" && project.logicalProjectId === workspaceId,
          )
        )
          throw new Error("上下文快照与协作任务不匹配");
      }
      if (
        args.attemptId !== undefined &&
        (typeof args.attemptId !== "string" ||
          (contextSnapshot && args.attemptId !== contextSnapshot.attemptId))
      )
        throw new Error("执行标识无效");
      const attemptId = contextSnapshot?.attemptId || args.attemptId;
      const origin = args.origin as
        import("@lumo/protocol/coordination").DeviceTaskOrigin | undefined;
      const execution =
        args.execution as import("@lumo/protocol/coordination").DeviceAssignment["execution"];
      if (
        execution &&
        (typeof execution !== "object" ||
          Array.isArray(execution) ||
          typeof execution.taskId !== "string" ||
          !execution.taskId ||
          Object.entries(execution).some(([key, value]) =>
            key === "isolated"
              ? typeof value !== "boolean"
              : typeof value !== "string" || value.length > 200,
          ))
      )
        throw Error("协作任务来源无效");
      if (
        origin &&
        ![origin.sessionId, origin.userMessageId, origin.sessionName, origin.deviceName].every(
          (v) => typeof v === "string" && v.length > 0 && v.length <= 200,
        )
      )
        throw new Error("来源会话信息无效");
      const existing = hub.sessions.find((session) => session.deviceTask?.id === taskId);
      if (existing) {
        const task = existing.deviceTask!;
        if (
          task.text !== text ||
          task.agentId !== agentId ||
          task.workspaceId !== workspaceId ||
          (contextSnapshot && task.contextSnapshot?.digest !== contextSnapshot.digest) ||
          (attemptId && task.attemptId && task.attemptId !== attemptId) ||
          (task.commandId && task.commandId !== commandId) ||
          JSON.stringify(task.origin) !== JSON.stringify(origin) ||
          JSON.stringify(task.execution) !== JSON.stringify(execution)
        )
          throw new Error("协作任务标识已用于其他任务，未重复派发");
        return {
          id: existing.id,
          ...(task.contextSnapshot
            ? {
                commandId: task.commandId || commandId,
                attemptId: task.attemptId || attemptId,
                revision: task.contextProjection?.revision || task.contextSnapshot.revision,
                eventSeq: task.contextProjection?.eventSeq || 1,
                state: task.contextProjection?.state || "accepted",
                contextDigest: task.contextSnapshot.digest,
              }
            : {}),
        };
      }
      // Retries can outlive the upload connection. Only a new run needs the files.
      const references = contextSnapshot?.attachments ?? [];
      const files = uploads.files(references.map((ref) => ref.attachmentId));
      if (
        references.some(
          (ref, index) =>
            files[index].size !== ref.size ||
            files[index].mime !== ref.mediaType ||
            uploads.digest(ref.attachmentId) !== ref.digest,
        )
      )
        throw new Error("上下文附件与已接收文件不匹配");
      const session = hub.newSession(execution?.isolated ? "team" : "single", workspaceId, {
        activate: false,
      });
      if (!session) throw new Error("无法创建协作会话");
      patchSession(session.id, (current) => ({
        ...current,
        name: "新的协作任务",
        titleStatus: "pending",
        workspaceId,
        agentId,
        permissionMode: "ask",
        deviceTask: {
          id: taskId,
          text,
          workspaceId,
          agentId,
          origin,
          execution,
          ...(contextSnapshot
            ? {
                commandId,
                attemptId: contextSnapshot.attemptId,
                contextSnapshot,
                contextProjection: initialContextProjection(contextSnapshot, session.id),
                contextEvents: [
                  {
                    eventId: taskId + ":accepted",
                    streamId: contextSnapshot.attemptId,
                    taskId,
                    attemptId: contextSnapshot.attemptId,
                    seq: 1,
                    revision: contextSnapshot.revision,
                    kind: "task.accepted",
                    state: "accepted",
                    commandId,
                    at: Date.now(),
                    data: { sessionId: session.id },
                  },
                ],
              }
            : {}),
        },
      }));
      // Persist the identity before dispatch. A reconnect can query it but must
      // never turn a lost acknowledgement into another agent execution.
      try {
        await useHub.getState().save();
      } catch (error) {
        patchSession(session.id, (current) => ({
          ...current,
          deviceTask: current.deviceTask
            ? {
                ...current.deviceTask,
                error: "协作会话未能保存，任务没有启动，请检查本机存储后重新安排。",
              }
            : undefined,
        }));
        throw error;
      }
      if (contextSnapshot) {
        patchSession(session.id, (current) => ({
          ...current,
          deviceTask: current.deviceTask?.contextProjection
            ? {
                ...current.deviceTask,
                contextProjection: {
                  ...current.deviceTask.contextProjection,
                  state: "accepted",
                  eventSeq: Math.max(1, current.deviceTask.contextProjection.eventSeq),
                },
              }
            : current.deviceTask,
        }));
      }
      void useHub
        .getState()
        .send(text, files, { sessionId: session.id })
        .catch((error) => {
          patchSession(session.id, (current) => ({
            ...current,
            deviceTask: current.deviceTask
              ? {
                  ...current.deviceTask,
                  error: errorText(error),
                  contextProjection: current.deviceTask.contextProjection
                    ? {
                        ...current.deviceTask.contextProjection,
                        state: "failed",
                        eventSeq: current.deviceTask.contextProjection.eventSeq + 1,
                        error: errorText(error),
                      }
                    : undefined,
                }
              : undefined,
          }));
        });
      return {
        id: session.id,
        ...(contextSnapshot
          ? {
              commandId,
              attemptId: contextSnapshot.attemptId,
              revision: contextSnapshot.revision,
              eventSeq: 1,
              state: "accepted",
              contextDigest: contextSnapshot.digest,
            }
          : {}),
      };
    }
    if (request.method === "upload_begin")
      return uploads.begin(args.name, args.size, args.uploadId);
    if (request.method === "upload_chunk")
      return uploads.chunk(String(args.uploadId), args.offset, args.data);
    if (request.method === "upload_finish") return uploads.finish(String(args.uploadId));
    if (request.method === "upload_remove") return uploads.remove(String(args.uploadId));
    if (request.method === "message_history") {
      const session = hub.sessions.find((s) => s.id === args.sessionId);
      if (
        !session ||
        typeof args.before !== "string" ||
        !session.messages.some((m) => m.id === args.before)
      )
        throw new Error("历史消息位置已失效，请刷新会话");
      const result = snapshot({ sessionId: session.id, before: args.before });
      return result.sessions.find((s) => s.id === session.id);
    }
    if (request.method === "view_session") {
      const session = hub.sessions.find((session) => session.id === args.sessionId);
      if (!session || session.skydive) throw Error("电脑上找不到这段会话。");
      if (selectedSession !== session.id) sideSession = "";
      selectedSession = session.id;
      snapshotCache = undefined;
      const version = remoteSessionVersion(session, hub.roles, hub.workspaces);
      const unchanged = args.version === version;
      return {
        sessionId: session.id,
        version,
        unchanged,
        ...(unchanged ? {} : { snapshot: snapshot() }),
      };
    }
    if (request.method === "snapshot") {
      if (typeof args.sessionId === "string" && selectedSession !== args.sessionId) {
        selectedSession = args.sessionId;
        sideSession = "";
        snapshotCache = undefined;
      }
      if (typeof args.sideSessionId === "string") {
        if (!hub.sessions.some((session) => session.id === args.sideSessionId))
          throw Error("电脑上找不到这段侧边会话。");
        sideSession = args.sideSessionId;
        snapshotCache = undefined;
      }
      return snapshot();
    }
    if (request.method === "session_index")
      return computerSessionIndex(hub.sessions, args.offset ?? 0, args.limit ?? 100);
    if (request.method === "workspace_search") {
      if (
        typeof args.query !== "string" ||
        !args.query.trim() ||
        args.query.length > 500 ||
        !Number.isSafeInteger(args.offset ?? 0) ||
        Number(args.offset ?? 0) < 0
      )
        throw Error("搜索内容或分页位置无效");
      // Reuse IDs across pages without retaining old sessions or their compressed bodies.
      const version = `${remoteContentVersion(hub.sessions)}/${hub.schedules ? remoteContentVersion(hub.schedules) : ""}`;
      let matches =
        lastSearch?.version === version && lastSearch.query === args.query
          ? lastSearch.items
          : undefined;
      if (!matches) {
        const sequence = ++searchSequence;
        const epoch = peerEpoch;
        const ids = await searchConversations(hub.sessions, args.query);
        matches = ids.map((id) => ({ kind: "session", id }));
        const query = args.query.toLocaleLowerCase();
        for (const task of hub.schedules || [])
          if (`${task.name} ${task.prompt}`.toLocaleLowerCase().includes(query))
            matches.push({ kind: "schedule", id: task.id });
        if (sequence === searchSequence && epoch === peerEpoch)
          lastSearch = { query: args.query, version, items: matches };
      }
      const offset = Number(args.offset || 0);
      return {
        items: matches.slice(offset, offset + 100),
        total: matches.length,
        version,
      };
    }
    if (request.method === "browse_projects") {
      if (args.path !== undefined && (typeof args.path !== "string" || args.path.length > 4000))
        throw new Error("目录路径无效");
      return call("browse_remote_projects", { path: args.path || "" });
    }
    if (request.method === "select_project") {
      if (typeof args.path !== "string" || !args.path || args.path.length > 4000)
        throw new Error("目录路径无效");
      const project = await call<{
        path: string;
        name: string;
        filePath?: string;
      }>("select_remote_project", { path: args.path });
      let workspace = hub.workspaces.find(
        (w) => w.path === project.path && w.filePath === project.filePath,
      );
      if (!workspace) {
        workspace = { ...project, id: uid() };
        hub.update({ workspaces: [...hub.workspaces, workspace] });
        await useHub.getState().save();
      }
      return {
        workspace: { id: workspace.id, name: workspace.name },
        snapshot: snapshot(),
      };
    }
    if (request.method === "composer_catalog") {
      const session = args.sessionId
        ? hub.sessions.find((session) => session.id === args.sessionId)
        : undefined;
      if (args.sessionId && !session) throw Error("会话已移除，请重新选择");
      const agent = remoteAgent(
        hub,
        session?.agentId || args.agentId,
        session?.providerInstanceId ?? args.providerInstanceId,
      );
      const workspaceId = session?.workspaceId ?? args.workspaceId;
      if (workspaceId !== undefined && typeof workspaceId !== "string") throw Error("项目无效");
      return (
        await remoteComposer(
          hub,
          {
            agentId: agent.id,
            workspaceId: (workspaceId as string) || "",
            directory: session?.directory,
          },
          args.refresh === true,
        )
      ).catalog;
    }
    if (request.method === "agent_models") {
      const agent = remoteAgent(hub, args.agentId, args.providerInstanceId);
      const reasoningModel = args.reasoningModel;
      if (
        reasoningModel !== undefined &&
        (typeof reasoningModel !== "string" ||
          reasoningModel.length > 200 ||
          controlCharacters.test(reasoningModel))
      )
        throw Error("模型标识无效");
      const session = hub.sessions.find((item) => item.id === args.sessionId);
      const workspaceId = session?.workspaceId || args.workspaceId;
      const cwd =
        session?.directory ||
        hub.workspaces.find((workspace) => workspace.id === workspaceId)?.path;
      const models = await discoverModels(
        agent,
        cwd,
        args.refresh === true,
        reasoningModel || undefined,
      ).then(
        (native) => ({ native, error: undefined }),
        () => ({
          native: [],
          error:
            agent.protocol === "acp"
              ? "无法读取 Agent 的模型列表，可继续使用 CLI 默认模型，或刷新后重试。"
              : "无法读取 Agent 的模型列表，可继续使用 CLI 默认模型或选择自定义模型。",
        }),
      );
      return {
        error: models.error,
        reasoningEfforts: agentReasoningEfforts(agent.protocol),
        native: models.native
          .filter((model) => model.id.length <= 200)
          .slice(0, 250)
          .map(({ id, name, isDefault, supportedReasoningEfforts, defaultReasoningEffort }) => ({
            id,
            name: name.slice(0, 200),
            isDefault,
            supportedReasoningEfforts: supportedReasoningEfforts
              ?.filter((effort) => isReasoningEffort(effort.reasoningEffort))
              .slice(0, 32)
              .map(({ reasoningEffort, label, description }) => ({
                reasoningEffort,
                label: typeof label === "string" ? label.slice(0, 100) : undefined,
                description:
                  typeof description === "string" ? description.slice(0, 200) : undefined,
              })),
            defaultReasoningEffort: isReasoningEffort(defaultReasoningEffort)
              ? defaultReasoningEffort
              : undefined,
          })),
        profiles: (agent.protocol === "acp" ? [] : hub.profiles)
          .slice(0, 100)
          .map(({ id, name }) => ({ id, name: name.slice(0, 200) })),
      };
    }
    if (request.method === "new_session") {
      const requestedId = args.clientSessionId;
      if (
        requestedId !== undefined &&
        (typeof requestedId !== "string" || !/^[a-f0-9-]{36}$/i.test(requestedId))
      )
        throw Error("新会话请求标识无效");
      if (typeof requestedId === "string") {
        const existing = hub.sessions.find((session) => session.id === requestedId);
        if (existing) {
          if (existing.remoteCreationId !== requestedId)
            throw Error("会话请求标识已被使用，请核对原会话。");
          await hub.save();
          return { id: existing.id };
        }
      }
      const selection = args.agentId ? await remoteAgentSelection(hub, args) : undefined;
      if (!useRemote.getState().approved) throw Error("电脑授权已失效，请重新连接");
      const sideSource =
        typeof args.sideOf === "string"
          ? hub.sessions.find((session) => session.id === args.sideOf && !session.skydive)
          : undefined;
      if (
        args.sideOf !== undefined &&
        (!sideSource || typeof requestedId !== "string" || args.mode === "team")
      )
        throw Error("找不到侧边聊天所引用的会话");
      if (args.workspaceId && !hub.workspaces.some((w) => w.id === args.workspaceId))
        throw new Error("项目不存在");
      const contextIds =
        args.contextIds === undefined
          ? undefined
          : validateContextIds(hub, args.contextIds, args.workspaceId);
      const roleIds = validateRoles(
        args.roleIds,
        hub.roles
          .filter((role) => hub.detections.some((d) => d.id === role.agentId && d.installed))
          .map((role) => role.id),
      );
      if (args.mode === "team" && !roleIds.length) throw new Error("请先在电脑端配置可用角色");
      const session = hub.newSession(args.mode === "team" ? "team" : "single", "", {
        ...(typeof requestedId === "string" ? { activate: false, id: requestedId } : {}),
      });
      if (!session) throw new Error("无法创建会话");
      patchSession(session.id, (s) => ({
        ...s,
        ...(typeof requestedId === "string" ? { remoteCreationId: requestedId } : {}),
        ...selection,
        ...(contextIds && { contextIds }),
        ...(sideSource && {
          name: `侧边聊天 · ${sideSource.name}`.slice(0, 120),
          renamed: true,
          titleStatus: undefined,
        }),
        workspaceId: typeof args.workspaceId === "string" ? args.workspaceId : "",
        permissionMode: permissionMode(args.permissionMode) || "ask",
        roleIds,
      }));
      if (sideSource) sideSession = session.id;
      else selectedSession = session.id;
      snapshotCache = undefined;
      await useHub.getState().save();
      return { id: session.id };
    }
    const session = hub.sessions.find((s) => s.id === args.sessionId);
    if (!session || session.skydive) throw new Error("会话不存在");
    if (request.method === "mark_session_viewed") {
      if (typeof args.resultId !== "string" || !args.resultId) throw Error("执行结果标识无效");
      if (hub.markSessionViewed(session.id, args.resultId)) await hub.save();
      return { ok: true };
    }
    if (request.method === "desktop_workspace")
      return desktopWorkspace.dispatch(
        hub,
        session,
        args.command,
        args.args,
        () => useRemote.getState().approved,
      );
    if (request.method === "remove_message") {
      if (session.archivedAt || sessionBusy(session)) throw Error("请先停止任务或恢复归档会话");
      if (
        typeof args.messageId !== "string" ||
        !session.messages.some((message) => message.id === args.messageId)
      )
        throw Error("消息不存在");
      hub.removeMessages(session.id, [args.messageId]);
      await hub.save();
      return { ok: true };
    }
    if (request.method === "session_environment") {
      const project = hub.workspaces.find((workspace) => workspace.id === session.workspaceId);
      const computer =
        deviceInfo ||
        (await call<{ id: string; name: string }>("desktop_device_info").catch(() => undefined));
      const directory =
        project?.path ||
        session.directory ||
        (await call<string>("session_directory", { id: session.id }).catch(() => ""));
      return {
        computer,
        sessionId: session.id,
        project: { id: session.workspaceId, name: project?.name || "", directory },
        executor: {
          id: session.agentId,
          name: hub.agents.find((agent) => agent.id === session.agentId)?.name || "",
          model:
            hub.profiles.find((profile) => profile.id === session.profileId)?.name ||
            session.nativeModel ||
            "",
        },
        run: {
          token: computerExecutionToken(session),
          status: session.status,
          busy: sessionBusy(session),
        },
        permissionMode: session.permissionMode || hub.defaultPermissionMode || "ask",
        authorized: useRemote.getState().approved,
        checkedAt: Date.now(),
      } satisfies import("@lumo/protocol/remote-types").RemoteSessionEnvironment;
    }
    if (request.method === "session_deliveries") {
      await syncPluginState(hub);
      return call("session_deliveries", { sessionId: session.id });
    }
    if (request.method === "message_receipt") {
      if (typeof args.clientMessageId !== "string") throw Error("消息标识无效");
      return {
        accepted:
          session.messages.some(
            (message) => message.id === args.clientMessageId && message.role === "user",
          ) ||
          !!session.queuedMessages?.some(
            (message) => message.id === args.clientMessageId && !message.queuePending,
          ),
      };
    }
    if (request.method === "execution_state")
      return {
        busy: sessionBusy(session),
        executionToken: computerExecutionToken(session),
        status: session.status,
      };
    if (request.method === "set_session_permission") {
      if (session.archivedAt) throw Error("请先恢复归档会话");
      const mode = permissionMode(args.mode);
      if (!mode) throw Error("访问权限无效");
      await setSessionPermission(session.id, mode, { rememberDefault: false });
      return snapshot();
    }
    if (request.method === "get_project_git") {
      const cwd =
        session.directory || hub.workspaces.find((w) => w.id === session.workspaceId)?.path;
      return cwd
        ? call("project_git_info", { cwd, ...(args.branchOnly === true && { branchOnly: true }) })
        : { repository: false };
    }
    if (request.method === "set_session_agent") {
      if (session.archivedAt) throw Error("请先恢复归档会话");
      const selection = await remoteAgentSelection(hub, args);
      if (!useRemote.getState().approved) throw Error("电脑授权已失效，请重新连接");
      const latest = useHub.getState().sessions.find((item) => item.id === session.id);
      if (!latest || latest.archivedAt) throw Error("会话已移除或归档，请重新选择");
      const modelChanged =
        latest.agentId !== selection.agentId ||
        (latest.providerInstanceId || undefined) !== selection.providerInstanceId ||
        (latest.nativeModel || undefined) !== selection.nativeModel ||
        (latest.profileId || "") !== selection.profileId;
      const reasoningEffort =
        args.reasoningEffort !== undefined || modelChanged
          ? selection.reasoningEffort
          : latest.reasoningEffort;
      const changed = modelChanged || latest.reasoningEffort !== reasoningEffort;
      if (!changed) return snapshot();
      patchSession(session.id, (current) => ({
        ...current,
        ...selection,
        reasoningEffort,
        nativeIds: modelChanged ? {} : current.nativeIds,
      }));
      await useHub.getState().save();
      return snapshot();
    }
    if (request.method === "fork_session") {
      for (const id of [args.fromMessageId, args.toMessageId])
        if (
          id !== undefined &&
          (typeof id !== "string" || !session.messages.some((message) => message.id === id))
        )
          throw Error("分支消息不存在");
      const fork = hub.forkSession(
        session.id,
        typeof args.toMessageId === "string"
          ? {
              fromMessageId:
                typeof args.fromMessageId === "string" ? args.fromMessageId : undefined,
              toMessageId: args.toMessageId,
            }
          : undefined,
      );
      if (!fork) throw Error("无法创建会话分支");
      selectedSession = fork.id;
      snapshotCache = undefined;
      await useHub.getState().save();
      return { id: fork.id, snapshot: snapshot() };
    }
    if (request.method === "manage_session") {
      if (typeof args.name === "string") {
        if (!args.name.trim() || args.name.trim().length > 120)
          throw new Error("会话名称需为 1–120 个字符");
        hub.renameSession(session.id, args.name);
      } else if (args.action === "pin") hub.pinSession(session.id);
      else if (args.action === "archive" || args.action === "restore" || args.action === "delete") {
        if (sessionBusy(session)) throw new Error("请先停止任务，再归档或删除会话");
        if (args.action === "delete") hub.removeSession(session.id);
        else hub.archiveSession(session.id, args.action === "archive");
      } else throw new Error("会话操作无效");
      await hub.save();
      return snapshot();
    }
    if (request.method === "set_session_context") {
      if (session.archivedAt) throw Error("请先恢复归档会话");
      if (sessionBusy(session)) throw Error("任务仍在执行，请等本轮完成后再调整会话资源");
      const contextIds = validateContextIds(
        hub,
        args.contextIds,
        session.workspaceId,
        session.directory,
        session.contextIds,
      );
      patchSession(session.id, (current) => ({ ...current, contextIds, nativeIds: {} }));
      await useHub.getState().save();
      return snapshot();
    }
    if (request.method === "configure_session") {
      if (args.mode !== "single" && args.mode !== "team") throw new Error("会话模式无效");
      const roleIds =
        args.roleIds === undefined ? undefined : validateRoles(args.roleIds, session.roleIds);
      setSessionMode(session.id, args.mode, roleIds);
      await hub.save();
      return snapshot();
    }
    if (request.method === "get_message_artifact") {
      if (typeof args.messageId !== "string" || typeof args.path !== "string")
        throw Error("产物请求无效");
      const cwd =
        session.directory ||
        hub.workspaces.find((w) => w.id === session.workspaceId)?.path ||
        (await call<string>("session_directory", { id: session.id }));
      if (!cwd) throw Error("此会话缺少文件工作目录");
      return artifacts.page(
        session,
        cwd,
        args.messageId,
        args.path,
        Number(args.offset ?? 0),
        args.format,
      );
    }
    if (request.method === "get_message_image") {
      const message = session.messages.find((m) => m.id === args.messageId);
      const attachment = args.attachment === true;
      if (
        !message ||
        typeof args.reference !== "string" ||
        (attachment
          ? !message.attachments?.some(
              (f) => f.id === args.reference && f.mime.startsWith("image/"),
            )
          : !message.blocks.some((b) => b.id === args.reference && toolImagePath(b)))
      )
        throw Error("此图片不属于当前消息");
      return media.page(
        session.id,
        message.id,
        args.reference,
        attachment,
        args.thumbnail !== false,
        Number(args.offset ?? 0),
        () => hub.save(),
        typeof args.revision === "string" ? args.revision : undefined,
      );
    }
    if (request.method === "get_message_diff") {
      const message = session.messages.find((m) => m.id === args.messageId);
      const file = message?.fileChanges?.find((file) => file.path === args.path);
      if (!message || !file || !messageChangesReady(message, session))
        throw Error("此变更不属于当前消息");
      const cwd =
        session.directory ||
        hub.workspaces.find((w) => w.id === session.workspaceId)?.path ||
        (await call<string>("session_directory", { id: session.id }));
      if (!cwd) throw Error("此会话缺少文件工作目录");
      const offset = Number(args.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error("变更范围无效");
      return call("read_workspace_diff", { cwd, path: file.path, offset });
    }
    if (request.method === "get_message_changes") {
      const message = session.messages.find((m) => m.id === args.messageId);
      if (!message) throw Error("消息不存在");
      const offset = Number(args.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error("变更范围无效");
      const changes = messageChangesReady(message, session) ? message.fileChanges || [] : [];
      const end = Math.min(changes.length, offset + 50);
      return {
        changes: changes.slice(offset, end),
        total: changes.length,
        nextOffset: end < changes.length ? end : null,
      };
    }
    if (request.method === "get_message") {
      const message = session.messages.find((m) => m.id === args.messageId);
      if (!message) throw new Error("消息不存在");
      if (args.blockId !== undefined) {
        if (
          typeof args.blockId !== "string" ||
          !Number.isSafeInteger(args.offset ?? 0) ||
          Number(args.offset ?? 0) < 0
        )
          throw new Error("内容范围无效");
        const stored = message.blocks.find((b) => b.id === args.blockId);
        if (!stored) throw new Error("执行记录不存在");
        const block = await readTranscriptBlock(stored);
        const revision = messageTextRevision(block.text);
        if (args.revision !== undefined && args.revision !== revision)
          throw Error("内容已变化，请重新读取。");
        const offset = Number(args.offset || 0),
          end = Math.min(block.text.length, offset + 32000);
        return {
          revision,
          text: block.text.slice(offset, end),
          nextOffset: end < block.text.length ? end : null,
        };
      }
      if (message.role !== "user") throw new Error("只能编辑用户消息");
      return {
        text:
          args.edit === true
            ? messageBody(message)
            : message.blocks
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("\n"),
        ...(args.edit === true ? { mentionIds: message.mentionIds || [] } : {}),
        attachments:
          message.attachments?.map(({ id, name, size, mime }) => ({
            id,
            name,
            size,
            mime,
          })) || [],
      };
    }
    if (request.method === "manage_team") {
      if (session.archivedAt) throw Error("请先恢复归档会话");
      if (
        session.mode !== "team" ||
        !session.teamRun?.hostManaged ||
        args.teamId !== session.teamRun.id
      )
        throw Error("团队任务已变化，请刷新后重试");
      if (args.action === "respond") {
        const pending = session.teamRun.governance?.interaction;
        if (!pending || args.interactionId !== pending.id)
          throw Error("确认问题已变化，请刷新后重试");
        const approved = args.approve === true;
        let role: Role | undefined;
        if (approved && pending.kind === "add_role") {
          if (!pending.roleIds.includes(String(args.roleId))) throw Error("请选择本次请求中的角色");
          role = hub.roles.find((r) => r.id === args.roleId);
          if (!role) throw Error("角色已被移除");
        } else if (approved && pending.kind === "create_role") {
          const agentId = String(args.agentId || session.agentId);
          if (!hub.detections.some((d) => d.id === agentId && d.installed))
            throw Error("新角色的 Agent 不可用");
          if (!pending.draft) throw Error("新角色定义缺失");
          role = {
            ...pending.draft,
            id: "team-role-" + pending.id,
            agentId,
            profileId: "",
            color: "#6b73a6",
          };
        }
        await hub.respondTeam(session.id, pending.id, String(args.answer || ""), approved, role);
        return { ok: true };
      }
      if (args.action !== "pause" && args.action !== "resume") throw Error("不支持的团队操作");
      await controlHostTeam(session.id, session.teamRun.id, args.action);
      return { ok: true };
    }
    if (request.method === "manage_queue") {
      return manageRemoteQueue(session, args, {
        edit: (id, text) => hub.editQueued(session.id, id, text),
        remove: async (id) => {
          await call("host_queue_remove", {
            commandId: uid(),
            sessionId: session.id,
            messageId: id,
            revision: args.revision,
          });
        },
        send: async (id) => {
          await call("host_queue_control", {
            commandId: uid(),
            sessionId: session.id,
            messageId: id,
            revision: args.revision,
            action: "send",
          });
        },
        resume: async () => {
          await call("host_queue_control", {
            commandId: uid(),
            sessionId: session.id,
            action: "resume",
          });
        },
        reorder: async (order) => {
          await call("host_queue_reorder", { commandId: uid(), sessionId: session.id, order });
        },
        lease: (id, owner, editing) =>
          call("host_queue_lease", {
            sessionId: session.id,
            messageId: id,
            owner,
            editing,
          }),
      });
    }
    if (request.method === "send_message") {
      if (session.archivedAt) throw new Error("请先恢复归档会话");
      const suppliedId = args.clientMessageId;
      if (
        suppliedId !== undefined &&
        (typeof suppliedId !== "string" || !/^[a-f0-9-]{36}$/i.test(suppliedId))
      )
        throw Error("消息标识无效");
      const clientMessageId = typeof suppliedId === "string" ? suppliedId : uid();
      const key = session.id + "/" + clientMessageId;
      const existing = sendReceipts.get(key);
      if (existing) return existing;
      if (
        session.messages.some(
          (message) => message.id === clientMessageId && message.role === "user",
        ) ||
        session.queuedMessages?.some(
          (message) => message.id === clientMessageId && !message.queuePending,
        )
      )
        return { ok: true };
      const original = args.sourceMessageId
        ? session.messages.find((m) => m.id === args.sourceMessageId && m.role === "user")
        : undefined;
      if (args.sourceMessageId && !original) throw new Error("原消息不存在");
      if (original && sessionBusy(session)) throw new Error("任务仍在执行，请稍后重试");
      const edit = args.edit === true && !!original && !args.retry;
      const retained = original?.attachments || [];
      const requested = args.attachmentIds ?? (edit ? retained.map((file) => file.id) : []);
      if (!Array.isArray(requested)) throw new Error("附件参数无效");
      const files = [
        ...retained.filter((f) => requested.includes(f.id)),
        ...uploads.files(requested.filter((id: string) => !retained.some((f) => f.id === id))),
      ];
      const references = readTextReferences(args.textReferences);
      if (
        typeof args.text !== "string" ||
        (!args.text.trim() &&
          !files.length &&
          !references.length &&
          !(original && messageReferences(original).length)) ||
        [args.text, ...references.map((reference) => referenceBlock(reference).text)]
          .filter(Boolean)
          .join("\n\n").length > 100000
      )
        throw new Error("任务内容应为 1–100000 字");
      const requestedMentions = args.mentionIds === undefined ? [] : args.mentionIds;
      if (
        !Array.isArray(requestedMentions) ||
        requestedMentions.length > 30 ||
        requestedMentions.some((id: unknown) => typeof id !== "string")
      )
        throw Error("引用内容已变更，请刷新建议后重新选择");
      // Remote clients send [] even for plain text. A slow mount must not
      // delay the receipt when there is no reference or command to resolve.
      const newMentions = edit
        ? requestedMentions.filter((id: string) => !original?.mentionIds?.includes(id))
        : requestedMentions;
      const composer =
        ((!original || edit) && newMentions.length > 0) ||
        (!original && args.text.trimStart().startsWith("/"))
          ? await remoteComposer(hub, session)
          : undefined;
      const mentionIds = composer ? remoteMentionIds(newMentions, composer.catalog) : undefined;
      const pendingSend = sendReceipts.get(key);
      if (pendingSend) return pendingSend;
      const text = args.retry && original ? messageBody(original) : args.text;
      // A running Agent can take minutes. Acknowledge when the turn is visible
      // or durably queued, and surface errors before that point to the composer.
      const receipt = new Promise<{ ok: true }>((resolve, reject) => {
        const accepted = (current: ReturnType<typeof useHub.getState>) => {
          const live = current.sessions.find((item) => item.id === session.id);
          if (!(
            live?.messages.some((message) => message.id === clientMessageId) ||
            live?.queuedMessages?.some(
              (message) => message.id === clientMessageId && !message.queuePending,
            )
          ))
            return;
          unsubscribe();
          resolve({ ok: true });
        };
        const unsubscribe = useHub.subscribe(accepted);
        accepted(useHub.getState());
        const sent = hub.send(text, files, {
          sessionId: session.id,
          clientMessageId,
          ...(references.length ? { textReferences: references } : {}),
          ...(args.immediate === true ? { immediate: true } : {}),
          ...(args.retry && original ? { retryMessageId: original.id } : {}),
          ...(edit && original
            ? {
                editMessageId: original.id,
                onAccepted: () => {
                  unsubscribe();
                  resolve({ ok: true });
                },
              }
            : {}),
          mentionIds:
            original && (!edit || args.mentionIds === undefined)
              ? original.mentionIds
              : edit
                ? requestedMentions
                : mentionIds,
          contextIds: original?.contextIds,
          commands: original?.commands ?? composer?.commands,
        });
        sent.then(
          () => {
            unsubscribe();
            resolve({ ok: true });
          },
          (error) => {
            unsubscribe();
            reject(error);
          },
        );
      });
      sendReceipts.set(key, receipt);
      void receipt.then(
        () => {
          for (const id of requested) uploads.remove(id);
          if (sendReceipts.size > 256) sendReceipts.delete(sendReceipts.keys().next().value!);
        },
        () => {
          if (sendReceipts.get(key) === receipt) sendReceipts.delete(key);
        },
      );
      return receipt;
    }
    if (request.method === "stop_run") {
      if (
        args.executionToken !== undefined &&
        args.executionToken !== computerExecutionToken(session)
      )
        throw Error("原执行已结束或已变化，请核对当前执行状态。");
      await hub.stop(session.id);
      return { ok: true };
    }
    if (request.method === "respond_approval") {
      const message = session.messages.find(
        (m) =>
          m.id === args.messageId &&
          m.status === "approval" &&
          m.approval &&
          (!args.approvalId || m.approval.id === args.approvalId),
      );
      if (!message) throw new Error("审批已过期");
      if (typeof args.allow !== "boolean") throw new Error("审批结果无效");
      const approvalKey = `${session.id}/${message.id}/${message.approval?.id}`;
      if (remoteApprovalLocks.has(approvalKey)) throw Error("该审批正在处理，请核对最新状态。");
      remoteApprovalLocks.add(approvalKey);
      try {
        await hub.approve(
          message,
          args.allow,
          typeof args.answer === "string" ? args.answer.slice(0, 10000) : undefined,
        );
      } finally {
        remoteApprovalLocks.delete(approvalKey);
      }
      return { ok: true };
    }
    throw new Error("不支持的远程操作");
  }
  function initRemote() {
    if (!desktop) return Promise.resolve();
    return (initialized ??= listenRemote().catch((error) => {
      initialized = undefined;
      throw error;
    }));
  }
  async function listenRemote() {
    const unlistenScreen = await listen<{ connectionId: string; sharing: boolean }>(
      "remote-screen-status",
      ({ payload }) => {
        if (connectionId && payload.connectionId === connectionId)
          useRemote.setState({ sharing: payload.sharing });
      },
    );
    const unlistenRelay = await listen<{
      type: string;
      payload?: Packet;
      channel?: string;
      connectionId?: string;
      receivedAt?: number;
      reason?: string;
      nativeRetry?: boolean;
      permanent?: boolean;
    }>("remote-relay", async (event) => {
      const message = event.payload;
      if (message.channel && message.channel !== channel) return;
      if (message.connectionId && message.connectionId !== connectionId) return;
      if (stopped) return;
      if (typeof message.receivedAt === "number" && Number.isFinite(message.receivedAt)) {
        const elapsed = Date.now() - message.receivedAt;
        if (elapsed >= 250) diagnostic("native_ok", "remote_event_delivery", elapsed);
      }
      if (message.type === "ready") {
        reconnectAttempt = 0;
        useRemote.setState({ status: "connected", error: "" });
        return;
      }
      if (["disconnected", "peer_disconnected"].includes(message.type)) {
        broadcast.cancel();
        peerEpoch++;
        shareUpload.reset();
        useRemote.setState({
          status: message.type === "disconnected" ? "disconnected" : "connected",
          approved: false,
          sharing: false,
          pending: false,
          peer: "",
        });
        if (message.type === "disconnected") {
          if (message.reason === "revoked" || message.reason === "invalid pairing") {
            const room = useRemote.getState().config?.room;
            try {
              if (channel.startsWith("assisted:") && room) {
                stopped = true;
                const { pairingDelegation } = await import("./pairing-delegation-runtime");
                await pairingDelegation.revokeAuthorizedConnection(channel, room);
              } else await remoteClose(false);
            } catch (error) {
              useRemote.setState({ error: errorText(error) });
            }
            return;
          }
          if (message.reason === "invalid message" || message.permanent) {
            stopped = true;
            useRemote.setState({
              error:
                message.reason === "replaced"
                  ? "连接被另一应用实例接管，请关闭重复实例后重新连接。"
                  : "配对已失效，请重新生成连接二维码。",
            });
          } else if (!message.nativeRetry) retryRemote();
        }
        return;
      }
      if (message.type !== "packet" || !message.payload) return;
      const { config } = useRemote.getState();
      if (!config) return;
      const requestEpoch = peerEpoch;
      let verified = false;
      try {
        if (seen.has(message.payload.nonce)) return;
        const request = decryptPacket(config.key, config.room, message.payload) as RemoteMessage & {
          name?: string;
        };
        verified = true;
        seen.add(message.payload.nonce);
        if (seen.size > 2000) seen.delete(seen.values().next().value!);
        if (request.type === "hello") {
          peerSupportsCombinedScope =
            Array.isArray(request.capabilities) &&
            request.capabilities.includes(combinedRemoteScopeCapability);
          broadcast.negotiate(
            Array.isArray(request.capabilities) && request.capabilities.includes("snapshot_ack"),
          );
          const trusted = config.trusted === true;
          const peer = String(request.name || (isMobileRemoteChannel(channel) ? "手机" : "电脑"))
            .trim()
            .slice(0, 80);
          useRemote.setState({
            peer,
            pending: !trusted,
            approved: trusted,
          });
          if (trusted) {
            if (!config.peerName && peer) {
              void savePeerName(config.room, peer, true).catch(() => {});
            }
            await send(consent(true));
            if (requestEpoch === peerEpoch) broadcast.schedule();
          }
          return;
        }
        if (request.type === "snapshot_ack" && useRemote.getState().approved) {
          if (typeof request.id === "string") broadcast.confirm(request.id);
          return;
        }
        if (request.type !== "request" || typeof request.id !== "string") return;
        const grant = allowsCollaboration(scope()) ? currentRemoteAccess()?.id : undefined;
        const started = performance.now();
        const read = ["snapshot", "view_session", "message_history"].includes(request.method || "");
        try {
          const result = await dispatchRemote(request).catch((error: unknown) => {
            if (read)
              diagnostic("native_error", "remote_read_prepare", performance.now() - started);
            throw error;
          });
          const elapsed = performance.now() - started;
          if (read && elapsed >= 250) diagnostic("native_ok", "remote_read_prepare", elapsed);
          if (requestEpoch !== peerEpoch || !useRemote.getState().approved) return;
          await send({ type: "response", id: request.id, result }, grant);
        } catch (e) {
          if (requestEpoch !== peerEpoch || !useRemote.getState().approved) return;
          await send({ type: "response", id: request.id, error: errorText(e) });
        }
      } catch (e) {
        if (requestEpoch !== peerEpoch) return;
        useRemote.setState({
          error: verified
            ? "远程同步暂时受阻，连接恢复后会继续同步。"
            : "无法验证远程消息，请检查设备时间或配对信息。",
        });
      }
    });
    const scheduleSnapshot = (
      state: ReturnType<typeof useHub.getState>,
      previous?: ReturnType<typeof useHub.getState>,
    ) => {
      if (!useRemote.getState().approved || !allowsCollaboration(scope())) return;
      // Keep compatibility with the minimal store used by native protocol
      // tests and with older Zustand adapters that only pass the next state.
      if (!previous) {
        snapshotCache = undefined;
        broadcast.schedule();
        return;
      }
      if (
        state.sessions !== previous.sessions ||
        state.schedules !== previous.schedules ||
        state.roles !== previous.roles ||
        state.workspaces !== previous.workspaces ||
        state.resources !== previous.resources ||
        state.plugins !== previous.plugins ||
        state.agents !== previous.agents ||
        state.detections !== previous.detections ||
        state.providerInstances !== previous.providerInstances ||
        state.defaultPermissionMode !== previous.defaultPermissionMode ||
        state.lumoAppearance !== previous.lumoAppearance
      ) {
        snapshotCache = undefined;
        broadcast.schedule();
      }
    };
    const unsubscribeHub = useHub.subscribe(scheduleSnapshot);
    const unsubscribeTasks = useTaskInbox.subscribe((state, previous) => {
      if (
        state.page !== previous.page &&
        useRemote.getState().approved &&
        allowsCollaboration(scope())
      ) {
        snapshotCache = undefined;
        broadcast.schedule();
      }
    });
    const onOnline = () => {
      const config = useRemote.getState().config;
      if (!stopped && config && useRemote.getState().status === "disconnected")
        void remoteStart(config).catch(() => {});
    };
    window.addEventListener("online", onOnline);
    const unsubscribeAccess = useRemoteAccess.subscribe(({ access }, previous) => {
      if (!!access?.accepting === !!previous.access?.accepting || !useRemote.getState().approved)
        return;
      peerEpoch++;
      snapshotCache = undefined;
      lastSearch = undefined;
      desktopWorkspace.reset();
      shareUpload.reset();
      uploads.reset();
      media.reset();
      artifacts.reset();
      broadcast.cancel({ keepNegotiation: true });
      void send(consent(true))
        .then(() => broadcast.schedule())
        .catch(() => {});
    });
    const unsubscribePresence = useRemote.subscribe(({ approved, sharing }, previous) => {
      if (approved === previous.approved && sharing === previous.sharing) return;
      useRemotePresence.setState((state) => ({
        connected: state.connected + Number(approved) - Number(previous.approved),
        sharing: sharing ? channel : state.sharing === channel ? "" : state.sharing,
      }));
    });
    cleanupListeners = () => {
      unlistenRelay();
      unlistenScreen();
      unsubscribeHub?.();
      unsubscribeTasks();
      unsubscribeAccess();
      unsubscribePresence();
      window.removeEventListener("online", onOnline);
    };
  }
  function dispose() {
    clearConnection();
    cleanupListeners?.();
    cleanupListeners = undefined;
    initialized = undefined;
  }
  function newRemoteKey() {
    return encode64(random(32));
  }

  async function restoreRemote(optional = false) {
    const epoch = peerEpoch;
    const saved = await credentials(null, false);
    if (epoch !== peerEpoch) return;
    if (!saved && optional) return;
    if (!saved) throw new Error("没有可恢复的配对，请生成新的配对码。");
    if (saved.revokePending) {
      useRemote.setState({ config: saved });
      return;
    }
    try {
      await remoteStart(saved);
    } catch (error) {
      if (epoch === peerEpoch && saved.trusted) useRemote.setState({ config: saved });
      throw error;
    }
  }
  async function loadSavedPairing() {
    const saved = await credentials(null, false);
    if (!useRemote.getState().config && (saved?.trusted || saved?.revokePending))
      useRemote.setState({ config: saved });
    return !!saved?.trusted;
  }

  return {
    channel,
    useRemote,
    rememberRemote,
    remoteStart,
    remoteClose,
    remoteSuspend,
    authorizeDesktop: () => setDesktopPermission(true),
    setDesktopPermission,
    publishPairingScope,
    approveRemote,
    dispatchRemote,
    dispose,
    initRemote,
    newRemoteKey,
    restoreRemote,
    loadSavedPairing,
    savePeerName,
  };
}
export const desktopRemote = createRemote("desktop");
export const mobileRemote = createRemote("mobile");
export const {
  useRemote,
  rememberRemote,
  remoteStart,
  remoteClose,
  approveRemote,
  dispatchRemote,
  newRemoteKey,
  restoreRemote,
} = desktopRemote;
let remoteStartup: Promise<void> | undefined;
export function initRemote() {
  if (!desktop) return Promise.resolve();
  return (remoteStartup ??= (async () => {
    await Promise.all([initRemoteAccess(), desktopRemote.initRemote(), mobileRemote.initRemote()]);
    const results = await Promise.allSettled([
      desktopRemote.restoreRemote(true),
      mobileRemote.restoreRemote(true),
      import("./remote-pairings").then(({ loadRemotePairings }) => loadRemotePairings()),
      import("./pairing-delegation-runtime").then(({ pairingDelegation }) =>
        pairingDelegation.resume(),
      ),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) useHub.getState().notify(errorText(failed.reason));
  })().catch((error) => {
    remoteStartup = undefined;
    throw error;
  }));
}

export const startRemoteAccess = openRemoteAccess;
