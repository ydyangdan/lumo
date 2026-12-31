import { A2A_MENTION, a2aAgentId } from "./a2a";
import { openProjectEditor } from "./project-editor";
import { projectResourcePaths } from "./projects";
import { messageBody, messageReferences, referenceBlock } from "./text-references";
import { readMentionShortcode } from "@lumo/protocol/message-text";
import { sessionTextReferences, SESSION_MENTION_PREFIX } from "./session-mentions";
import { LUMO_MENTION } from "./lumo-guide";
import { normalizeLumoSettings } from "./lumo-settings";
import { resolveTeamConcurrency } from "./team-concurrency";
import { useLumoReceipts } from "./lumo-work-host";
import { useTaskInbox } from "./task-inbox-state";
import { isPluginReference, resolveComposerReferences } from "./composer-references";
import { diagnostic } from "./diagnostics";
import { recordFeatureUsage } from "./usage";
import { requestsTeam, TEAM_MENTION } from "./team-mention";
import { createScheduledSave } from "./save-coordinator";
import { availableRoles, callableRoles, MANUAL_ROLE_MENTION_PREFIX } from "./role-mode";
import { emptyRoleRecords, proposeAcceptedRoleMemories, roleForConversation } from "./role-records";
import { wantsSessionTitle } from "./session-title";
import { taskGuidance } from "./task-guidance";
import { createResourceScanner, mergeScannedResources } from "./resource-scan";
import { startupPhase } from "./startup";
import { createAgentDetector, currentAgentDetections } from "./agent-detection";
import { invalidateModelCatalogs } from "./agent-models";
import { readNavigation, rememberNavigation, restoreNavigation } from "./navigation-preference";
import { teamTargets } from "./team-targets";
import { asksForTeamwork } from "./team-governance";
import { migrateRoleCatalog } from "./role-catalog";
import { upgradeKimiSessions } from "./kimi-session-upgrade";
import { projectTeam, type TeamView } from "./host-team";
import { createHubRuntime } from "./hub-runtime";
import { readWorkflow, workflowEnabled, WORKFLOW_MENTION } from "./workflows";
import { workflowAssistantEnabled, WORKFLOW_CAPTURE } from "./workflow-authoring";
import {
  recoverWorkflowCapture,
  runWorkflowCapture,
  stopWorkflowCapture,
  workflowCapturePending,
  workflowCaptureRunning,
} from "./workflow-conversation";
import { AGENTS, initial } from "./hub-defaults";
import { permissionPreference } from "./permission-preferences";
import { preservePluginSettings } from "./plugin-settings";
import { instanceAgent, supportsInstances, validInstances } from "./provider-instances";
import { rememberAgentSelection } from "./agent-selection";
import {
  createHostStream,
  type HostCheckpoint,
  type HostDelivery,
  type HostReplay,
  type StoredHostEvent,
} from "./host-stream";
import { projectExecution, type ExecutionView } from "./host-execution";
import {
  projectQueue,
  hydrateQueue,
  nativeQueueAvailable,
  type QueueEditSource,
  type QueueEntry,
  type QueueSnapshot,
} from "./host-queue";
import { migrateLegacyQueue } from "./queue-migration";
import { validateHostSnapshot } from "./host-recovery";
import { projectHostSessions } from "./host-sessions";
import { mergeWorkspaceSave, workspaceSaveConflict } from "./workspace-save-conflict";
import { SnapshotCommittedError } from "./snapshot-delta";
import {
  failedUserMessage,
  lastMessage,
  sessionBusy,
  sessionModeBlockReason,
  replaceFailedTurn,
} from "./sessions";
import type { Hub } from "./hub-types";
import { sessionActions } from "./hub-sessions";
import { parseExecutionCommand, pausedExecution, reconcileCompletedExecution } from "./execution";
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { call, chooseDirectory, uid, desktop, errorText } from "./bridge";
import type {
  AgentEvent,
  Detection,
  Message,
  PermissionMode,
  Plugin,
  Resource,
  Session,
  Snapshot,
} from "./types";
const scanResourceRoot = createResourceScanner((cwd) =>
  call<Resource[]>("scan_resources", { cwd }),
);
const agentDetector = createAgentDetector({
  agents: () => useHub.getState().agents,
  probe: (agents) => call<Detection[]>("detect_agents", { agents }),
  publish: (detections) => {
    invalidateModelCatalogs();
    useHub.setState({ detections, detectionFailed: false });
  },
  onFailure: () => useHub.setState({ detectionFailed: true }),
  setDetecting: (detecting) => useHub.setState({ detecting }),
});
/** Setup needs the actual failure, while background detection retains its notifications. */
export const refreshAgentDetections = () => agentDetector.refresh();
export const invalidateAgentDetections = () => agentDetector.invalidate();
let applyingReplayableOutput = false;
const replayableOutputKinds = new Set([
  // These receipts are already committed in the host outbox, even when the
  // workspace snapshot has not advanced to their cursor yet.
  "agent.text",
  "agent.thought",
  "agent.tool",
  "agent.plan",
  "agent.log",
  "agent.notice",
  "agent.commands",
  "agent.configuration",
  "agent.diff",
  "agent.health",
  "agent.usage",
  "agent.quota",
  "execution.files",
  "queue.files",
  "team.files",
]);
const taskConfigurationKeys = [
  "agents",
  "profiles",
  "providerInstances",
  "roles",
  "workspaces",
  "resources",
  "plugins",
  "lumoSettings",
] as const;
const taskConfiguration = (state: Snapshot) => taskConfigurationKeys.map((key) => state[key]);
type TaskConfiguration = ReturnType<typeof taskConfiguration>;
let savedTaskConfiguration: TaskConfiguration | undefined;
let writingTaskConfiguration: TaskConfiguration | undefined;
let savedWorkspace: Snapshot | undefined;
const replayedCreations = new Map<string, { session: Session; revision: number }>();
function acknowledgeCreations(workspace: Snapshot) {
  for (const [id, creation] of replayedCreations)
    if (creation.revision <= (workspace.hostSessionRevision || 0)) replayedCreations.delete(id);
}
let lastSaveConflict: string | undefined;
function sameTaskConfiguration(a: TaskConfiguration, b: TaskConfiguration) {
  return a.every(
    (value, index) => value === b[index] || JSON.stringify(value) === JSON.stringify(b[index]),
  );
}
async function refreshWorkspaceBase(error: unknown, hostRevision?: number) {
  if (!savedWorkspace) throw error;
  savedWorkspace = await call<Snapshot>("load_state", {
    pagedHistory: true,
    reconcile: (disk: Snapshot) => {
      assertActiveHub();
      const base = savedWorkspace;
      if (!base) throw error;
      if (hostRevision !== undefined && (disk.hostSessionRevision || 0) < hostRevision) throw error;
      const current = useHub.getState();
      const patch = mergeWorkspaceSave(
        base,
        snapshot(current),
        disk,
        hostRevision !== undefined,
        replayedCreations,
      );
      if (!patch) throw error;
      const active = current.activeSession;
      const localIds = new Set(current.sessions.map((session) => session.id));
      const originalIds = new Set(base.sessions.map((session) => session.id));
      const recoveredRemoval =
        hostRevision !== undefined &&
        patch.sessions?.some((session) => originalIds.has(session.id) && !localIds.has(session.id));
      if (
        active &&
        patch.sessions &&
        !patch.sessions.some((session) => session.id === active && !session.archivedAt)
      ) {
        patch.activeSession = "";
        patch.activeWorkspace = "";
      }
      savedTaskConfiguration = undefined;
      useHub.setState(patch);
      if (patch.activeSession !== undefined) rememberNavigation(useHub.getState());
      if (recoveredRemoval)
        current.notify("会话删除期间发生宿主变更，已恢复会话，请重新确认删除。");
    },
  });
  savedTaskConfiguration = taskConfiguration(savedWorkspace);
  acknowledgeCreations(savedWorkspace);
  // A native snapshot may contain the terminal receipt before its live event.
  runtime.reconcileWaiters();
}
const stateSave = createScheduledSave(
  async () => {
    for (let attempt = 0; ; attempt++) {
      const current = useHub.getState();
      const workspace = snapshot(current);
      const configuration = taskConfiguration(current);
      writingTaskConfiguration = configuration;
      try {
        await call("save_state", { snapshot: workspace });
        savedWorkspace = workspace;
        acknowledgeCreations(workspace);
        savedTaskConfiguration = configuration;
        lastSaveConflict = undefined;
        return;
      } catch (error) {
        // Native storage may have committed before reporting a later failure.
        if (error instanceof SnapshotCommittedError) {
          savedWorkspace = workspace;
          acknowledgeCreations(workspace);
        }
        savedTaskConfiguration = undefined;
        const conflict = workspaceSaveConflict(errorText(error));
        if (attempt >= 2 || !syncHostStream || !conflict) throw error;
        await syncHostEvents();
        const latest = useHub.getState();
        if (
          conflict === "host" &&
          (latest.hostSessionRevision || 0) > (current.hostSessionRevision || 0)
        )
          continue;
        if (conflict === "cursor" && (latest.hostEventCursor || 0) > (current.hostEventCursor || 0))
          continue;
        if (conflict !== "history" || !savedWorkspace) throw error;

        // Another writer can change the disk generation without advancing the host revision.
        // Refresh the actual save base and retain disjoint local and disk edits.
        try {
          await refreshWorkspaceBase(error);
        } catch {
          throw error;
        }
      } finally {
        writingTaskConfiguration = undefined;
      }
    }
  },
  (error) => {
    const message = errorText(error);
    if (workspaceSaveConflict(message)) {
      if (lastSaveConflict === message) return;
      lastSaveConflict = message;
    }
    useHub.getState().notify(message);
  },
  () => useHub.getState(),
);
let stopHostStream: (() => Promise<void>) | undefined;
let syncHostStream: (() => Promise<void>) | undefined;
let saveAfterRecovery = false;
let hubDisposed = false;
let previousHubShutdown: Promise<void> | undefined;
let hubShutdown: Promise<void> | undefined;
function assertActiveHub() {
  if (hubDisposed) throw new Error("工作空间已重新载入，请重试");
}
/** Retire renderer-owned work without stopping native Agent executions. */
export function disposeHub(): Promise<void> {
  if (hubShutdown) return hubShutdown;
  hubDisposed = true;
  pendingReplays.clear();
  for (const lease of queueLeases.values()) clearInterval(lease.timer);
  queueLeases.clear();
  hubShutdown = Promise.allSettled([
    previousHubShutdown,
    stateSave.dispose(),
    stopHostStream?.(),
  ]).then(() => {});
  return hubShutdown;
}
export async function syncHostEvents(): Promise<void> {
  assertActiveHub();
  if (!syncHostStream) throw new Error("本机执行记录尚未连接，请稍后重试");
  await syncHostStream();
}
/** Structural host mutations require a fully consumed and persisted projection.
 * The native commit checks the actual head again, so a racing event is retried
 * without ever repeating its preceding filesystem operation. */
export async function syncHostProjection(): Promise<void> {
  await syncHostEvents();
  await useHub.getState().save();
}

/** Task dispatch reads its configuration from the native workspace. */
export function syncTaskConfiguration(): Promise<void> | undefined {
  assertActiveHub();
  const configuration = taskConfiguration(useHub.getState());
  if (
    !syncHostStream ||
    !savedTaskConfiguration ||
    !sameTaskConfiguration(configuration, savedTaskConfiguration) ||
    (writingTaskConfiguration && !sameTaskConfiguration(configuration, writingTaskConfiguration))
  ) {
    return syncHostProjection();
  }
  // Native session publications can recreate unchanged configuration arrays.
  savedTaskConfiguration = configuration;
}
const sendJobs = new Set<string>();
const pendingReplays = new Map<string, () => Promise<void>>();
function releaseSendJob(sessionId: string) {
  sendJobs.delete(sessionId);
  const retry = pendingReplays.get(sessionId);
  pendingReplays.delete(sessionId);
  if (retry)
    void Promise.resolve()
      .then(retry)
      .catch((error) => useHub.getState().notify(errorText(error)));
}
const teamControlJobs = new Set<string>();
const immediateRestarts = new Set<string>();
const pendingDeliveries = new Set<string>();
const queueEdits = new Map<string, string>();
const queueLeases = new Map<string, { owner: string; timer: ReturnType<typeof setInterval> }>();
const queueMigrations = new Map<string, Promise<void>>();
const runtime = createHubRuntime(() => useHub.getState());
async function ensureQueueMigration(sessionId: string): Promise<void> {
  if (!nativeQueueAvailable()) return;
  const running = queueMigrations.get(sessionId);
  if (running) return running;
  const job: Promise<void> = migrateLegacyQueue({
    session: () => {
      const s = useHub.getState().sessions.find((s) => s.id === sessionId);
      return (
        s && {
          ...s,
          queuedMessages: s.queuedMessages?.filter((m) => !m.teamRequested && !m.queuePending),
        }
      );
    },
    refresh: () => call<QueueSnapshot>("host_queue_snapshot"),
    hydrate: (snapshot) =>
      useHub.getState().update({
        sessions: hydrateQueue(useHub.getState().sessions, snapshot),
      }),
    prepare: async (user) => {
      const session = useHub.getState().sessions.find((s) => s.id === sessionId)!;
      const prepared = await runtime.prepareMember(
        sessionId,
        session.agentId,
        session.profileId,
        undefined,
        undefined,
        false,
        user,
      );
      return {
        request: prepared.request,
        assistant: prepared.message,
        resumePrompt: prepared.resumePrompt,
        contextRuns: prepared.contextRuns,
      };
    },
    schedule: (message, spec) =>
      call<QueueEntry>("host_queue_schedule", {
        commandId: `queue-import-v1:${sessionId}:${message.id}`,
        sessionId,
        message,
        spec,
      }),
    apply: (entry) =>
      useHub.getState().update({
        sessions: projectQueue(useHub.getState().sessions, {
          kind: "queue.enqueued",
          sessionId,
          data: { entry },
        }),
      }),
  }).finally(() => queueMigrations.delete(sessionId));
  queueMigrations.set(sessionId, job);
  return job;
}
const preparingQueue = new Map<string, Promise<void>>();
function prepareDurableQueue(sessionId: string, messageId: string) {
  const running = preparingQueue.get(messageId);
  if (running) return running;
  const job = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const hub = useHub.getState();
    const session = hub.sessions.find((item) => item.id === sessionId);
    const user = session?.queuedMessages?.find((item) => item.id === messageId);
    if (!session || !user?.queuePreparing || !user.queuePreparation) return;
    const prepared = await runtime.prepareMember(
      sessionId,
      session.agentId,
      session.profileId,
      undefined,
      undefined,
      false,
      user,
    );
    const { hostQueued, queuePreparing, queueOrdinal, queueRevision, ...message } = user;
    const entry = await call<QueueEntry>("host_queue_schedule", {
      commandId: uid(),
      sessionId,
      message,
      spec: {
        request: prepared.request,
        assistant: prepared.message,
        resumePrompt: prepared.resumePrompt,
        contextRuns: prepared.contextRuns,
        predecessor: user.queuePreparation.predecessor,
        immediate: user.queuePreparation.immediate,
        allowFailure: user.queuePreparation.immediate,
      },
    });
    useHub.getState().update({
      sessions: projectQueue(useHub.getState().sessions, {
        kind: "queue.updated",
        sessionId,
        data: { entry },
      }),
    });
  })().finally(() => preparingQueue.delete(messageId));
  preparingQueue.set(messageId, job);
  return job;
}
function continueQueuePreparation(sessionId: string, messageId: string) {
  void prepareDurableQueue(sessionId, messageId).catch(async (error) => {
    const hub = useHub.getState();
    if (
      hub.sessions.some(
        (session) =>
          session.id === sessionId &&
          session.queuedMessages?.some(
            (message) => message.id === messageId && message.queuePreparing,
          ),
      )
    ) {
      // A take or edit may have committed before its event reaches the renderer.
      const current = await call<QueueEditSource | null>("host_queue_read", {
        sessionId,
        messageId,
      }).catch(() => undefined);
      if (current !== undefined && !current?.entry.preparing) return;
      hub.notify("消息已入队，准备执行失败，可在队列中重试：" + errorText(error));
    }
  });
}
export const { patchSession, transcript, handleEvent, publishPet, currentDirectory } = runtime;

let permissionUpdates = Promise.resolve();
export function setSessionPermission(
  sessionId: string,
  mode: PermissionMode,
  { rememberDefault = true } = {},
) {
  // The remembered preference is global. Serialize desktop and remote changes
  // through completion so a delayed response cannot restore an older mode.
  const job = permissionUpdates.then(() =>
    updateSessionPermission(sessionId, mode, rememberDefault),
  );
  permissionUpdates = job.catch(() => {});
  return job;
}

async function updateSessionPermission(
  sessionId: string,
  mode: PermissionMode,
  rememberDefault: boolean,
) {
  assertActiveHub();
  const hub = useHub.getState();
  const session = hub.sessions.find((s) => s.id === sessionId);
  if (!session) {
    if (!sessionId && rememberDefault) {
      hub.update({ defaultPermissionMode: mode });
      await hub.save();
    }
    return;
  }
  if (desktop) {
    if (!session.messages.length) await syncHostProjection();
    try {
      await call("set_session_permission", { sessionId, mode });
    } catch (error) {
      // The native settings transaction may have committed before updating a
      // live process failed. Consume that event even when the command fails.
      await syncHostEvents().catch(() => {});
      throw error;
    }
    // Permission changes are host-owned. Consume the committed metadata and
    // any approval responses before saving or starting another turn.
    await syncHostEvents();
  } else {
    patchSession(sessionId, (s) => ({ ...s, permissionMode: mode, nativeIds: {} }));
  }
  const applied = useHub.getState().sessions.find((s) => s.id === sessionId)?.permissionMode;
  if (rememberDefault && applied) hub.update({ defaultPermissionMode: applied });
  await hub.save();
  const current = useHub.getState().sessions.find((s) => s.id === sessionId);
  if (current && sessionBusy(current))
    hub.notify("审批模式已切换；运行中 Agent 的沙箱权限从下一轮任务生效。");
}
const {
  startTeam,
  resumeTeam,
  runMember,
  runExecution,
  cancelTeamMembers,
  cancellations,
  executionJobs,
  teamJobs,
  retryTurns,
} = runtime;
export function setSessionProviderAccount(id: string, agentId: string, instanceId?: string) {
  const state = useHub.getState();
  const session = state.sessions.find((item) => item.id === id);
  const agent = state.agents.find((item) => item.id === agentId);
  if (
    state.activeSession !== id ||
    !session ||
    session.agentId !== agentId ||
    session.mode === "team" ||
    session.kind === "lumo" ||
    session.profileId ||
    !agent ||
    !supportsInstances(agent)
  )
    throw Error("当前会话无法切换此 Agent 的账号。");
  if (session.providerInstanceId === instanceId) return;
  if (sessionModeBlockReason(session) || sendJobs.has(id))
    throw Error("请先结束当前会话的任务和待发送消息，再切换账号。");
  instanceAgent(agent, state.providerInstances, instanceId);
  const next = {
    ...session,
    providerInstanceId: instanceId,
    nativeModel: undefined,
    reasoningEffort: undefined,
    nativeIds: {},
  };
  patchSession(id, () => next);
  rememberAgentSelection(next);
}
export function setSessionMode(id: string, mode: Session["mode"], roleIds?: string[]) {
  const state = useHub.getState();
  const session = state.sessions.find((item) => item.id === id);
  if (!session) throw Error("会话不存在");
  if (session.kind === "lumo" && mode !== "single")
    throw Error("Lumo 会在独立任务中安排协作，请直接描述目标");
  if (session.mode === mode && roleIds === undefined) return;
  const reason = sessionModeBlockReason(session);
  if (reason) throw Error(reason);
  if (
    sendJobs.has(id) ||
    teamJobs.has(id) ||
    executionJobs.has(id) ||
    teamControlJobs.has(id) ||
    runtime.workflowJobs.has(id)
  )
    throw Error("请先停止任务再切换模式");
  patchSession(id, (current) => ({
    ...current,
    roleIds: roleIds ?? current.roleIds,
    ...(current.mode !== mode ? { mode, execution: undefined, nativeIds: {} } : {}),
  }));
}
export async function controlHostTeam(
  sessionId: string,
  teamId: string,
  action: "pause" | "resume",
) {
  if (teamControlJobs.has(sessionId)) throw Error("正在更新协作状态，请稍后重试");
  teamControlJobs.add(sessionId);
  try {
    const view = await call<TeamView>("host_team_control", {
      commandId: uid(),
      id: teamId,
      sessionId,
      action,
    });
    const state = useHub.getState();
    state.update({
      sessions: projectTeam(state.sessions, {
        kind: "team.state",
        sessionId,
        data: view as unknown as Record<string, unknown>,
      }),
    });
    await state.save();
  } finally {
    teamControlJobs.delete(sessionId);
  }
}
function snapshot(s: Hub): Snapshot {
  return Object.fromEntries(
    Object.keys(initial).map((k) => [k, s[k as keyof Snapshot]]),
  ) as unknown as Snapshot;
}
export function restoreHostSnapshot(recovered: Snapshot) {
  validateHostSnapshot(recovered);
  recovered = upgradeKimiSessions(migrateRoleCatalog(recovered));
  replayedCreations.clear();
  const current = useHub.getState();
  const activeSession = recovered.sessions.find(
    (session) => session.id === current.activeSession && !session.skydive,
  );
  const restoredSelection = recovered.sessions.some(
    (session) => session.id === recovered.activeSession && session.skydive,
  )
    ? ""
    : recovered.activeSession;
  // Restoring a canonical projection is not a configuration edit. update()
  // deliberately invalidates native IDs on agent/profile edits, which would
  // discard the recovered CLI thread identity here.
  useHub.setState({
    ...snapshot({ ...current, ...recovered }),
    providerInstances: validInstances(recovered),
    activeSession: activeSession?.id || restoredSelection,
    activeWorkspace: activeSession?.workspaceId || recovered.activeWorkspace,
    defaultPermissionMode: permissionPreference(recovered),
    teamConcurrency: resolveTeamConcurrency(recovered),
  });
  useHub.getState().update({ hostEventCursor: recovered.hostEventCursor });
  runtime.reconcileWaiters();
  runtime.recoverWorkflows();
  current.notify("会话已从宿主快照恢复，恢复前的数据已保留；不会重新执行任务。");
}
export const useHub = create<Hub>((set, get) => ({
  respondTeam: runtime.respondTeam,
  answerWorkflow: runtime.answerWorkflow,
  workflowQuestions: {},
  ...initial,
  ...sessionActions(get, patchSession),
  ready: false,
  libraryRoot: "",
  page: "workbench",
  notice: "",
  detections: [],
  detecting: false,
  detectionFailed: false,
  tool: null,
  pluginId: "",
  pluginSurface: "",
  reportedCommands: {},
  update(data, { replayableOutput = false } = {}) {
    if (hubDisposed) return;
    if (data.agents && !data.detections) {
      data = {
        ...data,
        detections: currentAgentDetections(get().agents, data.agents, get().detections),
      };
    }
    if (data.sessions) {
      const previous = new Map(get().sessions.map((session) => [session.id, session]));
      const activated = new Set(
        data.sessions
          .filter(
            (session) =>
              sessionBusy(session) &&
              !sessionBusy(
                previous.get(session.id) || {
                  ...session,
                  status: "idle",
                  execution: undefined,
                  teamRun: undefined,
                },
              ),
          )
          .map((session) => session.workspaceId),
      );
      if (activated.size) {
        const workspaces = data.workspaces || get().workspaces;
        data = {
          ...data,
          workspaces: [
            ...workspaces.filter((w) => activated.has(w.id)),
            ...workspaces.filter((w) => !activated.has(w.id)),
          ],
        };
      }
    }
    if (data.profiles) {
      const exists = (id: string) => data.profiles!.some((p) => p.id === id);
      data = {
        ...data,
        sessions: (data.sessions || get().sessions).map((t) => ({
          ...t,
          profileId: exists(t.profileId) ? t.profileId : "",
        })),
        roles: (data.roles || get().roles).map((r) => ({
          ...r,
          profileId: exists(r.profileId) ? r.profileId : "",
        })),
      };
    }
    if (data.agents || data.profiles || data.roles)
      data = {
        ...data,
        sessions: (data.sessions || get().sessions).map((t) => ({
          ...t,
          nativeIds: {},
        })),
      };
    const previousState = get();
    const persist = Object.keys(data).some(
      (key) =>
        key !== "activeSession" &&
        key !== "activeWorkspace" &&
        Object.prototype.hasOwnProperty.call(initial, key) &&
        data[key as keyof Snapshot] !== previousState[key as keyof Snapshot],
    );
    set(data);
    if ("activeSession" in data || "activeWorkspace" in data) rememberNavigation(get());
    // Workbench navigation is transient; it must not serialize a large history.
    if (!persist) return;
    // A failed recovery leaves the last durable snapshot and cursor available
    // for retry. Schedule one save once reconciliation succeeds.
    if (!get().ready) {
      saveAfterRecovery = true;
      return;
    }
    stateSave.schedule(applyingReplayableOutput || replayableOutput);
  },
  notify(text) {
    if (hubDisposed) return;
    set({ notice: text });
  },
  async save() {
    await stateSave.flush();
  },
  async setPetEnabled(enabled) {
    try {
      await call(enabled ? "show_pet" : "hide_pet");
      set({ petEnabled: enabled });
      await get().save();
    } catch (error) {
      get().notify(errorText(error));
    }
  },
  async init() {
    await previousHubShutdown;
    assertActiveHub();
    const initStarted = performance.now();
    set({ ready: false });
    saveAfterRecovery = false;
    savedTaskConfiguration = undefined;
    savedWorkspace = undefined;
    replayedCreations.clear();
    lastSaveConflict = undefined;
    await stopHostStream?.();
    assertActiveHub();
    const loadStarted = performance.now();
    let saved: Snapshot | null;
    const preferred = readNavigation();
    saved = await call<Snapshot | null>("load_state", {
      pagedHistory: true,
      preferredSession: preferred?.activeSession,
      preferredWorkspace: preferred?.activeWorkspace,
    });
    assertActiveHub();
    startupPhase("load_state", loadStarted);
    const hydrateStarted = performance.now();
    if (saved && saved.version !== 1) throw new Error("工作空间格式无法识别。");
    savedWorkspace = saved || initial;
    const initialTaskConfiguration = saved && taskConfiguration(saved);
    if (saved?.version === 1) saved = upgradeKimiSessions(migrateRoleCatalog(saved));
    // Versions before durable projection had no cursor. Keep their existing
    // transcript and usage intact instead of replaying already-applied deltas.
    if (desktop && saved && saved.hostEventCursor === undefined) {
      saved.hostEventCursor = await call<number>("host_event_head");
      assertActiveHub();
    }
    if (saved?.version === 1)
      set({
        ...initial,
        ...saved,
        lumoSettings: normalizeLumoSettings(saved.lumoSettings),
        teamConcurrency: resolveTeamConcurrency(saved),
        providerInstances: validInstances(saved),
        defaultPermissionMode: permissionPreference(saved),
        agentStateVersion: 1,
        resources: saved.resources.map((r) =>
          r.kind === "map" ? { ...r, kind: "rule" as const } : r,
        ),
        agents: [
          ...saved.agents,
          ...AGENTS.filter((a) => !saved.agents.some((x) => x.id === a.id)),
        ],
        roles: saved.roles.map((r) => ({
          ...r,
          profileId: saved.profiles.some((p) => p.id === r.profileId) ? r.profileId : "",
        })),
        sessions: saved.sessions.map(recoverWorkflowCapture).map((s) =>
          reconcileCompletedExecution({
            ...s,
            queuedMessages: s.queuedMessages?.map((m) =>
              m.queuePending ? { ...m, queuePending: false } : m,
            ),
            deviceTask:
              s.deviceTask && !s.messages.length
                ? {
                    ...s.deviceTask,
                    error: "应用退出前未确认任务已启动，请检查此会话后重新安排；没有自动重复执行。",
                  }
                : s.deviceTask,
            nativeIds: saved.agentStateVersion === 1 ? s.nativeIds : {},
            teamRun:
              s.teamRun?.status === "active" && !s.teamRun.hostManaged
                ? {
                    ...s.teamRun,
                    status: "paused",
                    detail: "应用重新启动，点击继续恢复协作。",
                    tasks: s.teamRun.tasks.map((task) =>
                      task.status === "running" ? { ...task, status: "cancelled" } : task,
                    ),
                  }
                : s.teamRun,
            execution:
              s.execution?.status === "active"
                ? {
                    ...pausedExecution(s.execution),
                    detail: "应用重新启动，点击继续恢复任务",
                  }
                : s.execution,
            profileId: saved.profiles.some((p) => p.id === s.profileId) ? s.profileId : "",
            // The host receipt, rather than a WebView restart, determines
            // whether an in-flight run/approval is still valid.
            messages: s.messages,
          }),
        ),
      });
    else if (saved === null) set(initial);
    if (initialTaskConfiguration) {
      const configuration = taskConfiguration(get());
      if (sameTaskConfiguration(configuration, initialTaskConfiguration)) {
        savedTaskConfiguration = configuration;
      }
    }
    const navigation = restoreNavigation(get());
    if (navigation) set(navigation);
    else if (
      get().sessions.some((session) => session.id === get().activeSession && session.skydive)
    )
      set({ activeSession: "", activeWorkspace: "" });
    if (saved?.recoveryNotice) get().notify(saved.recoveryNotice);
    startupPhase("hydrate", hydrateStarted);
    const recoveryStarted = performance.now();
    if (desktop) {
      const stream = createHostStream({
        cursor: () => get().hostEventCursor || 0,
        replay: (cursor) => call<HostReplay>("host_event_replay", { cursor, limit: 100 }),
        snapshot: () =>
          call<HostCheckpoint>("host_event_snapshot", {
            localSnapshot: snapshot(get()),
          }),
        restore: restoreHostSnapshot,
        recover: async (event, error) => {
          // A structural event can race a local removal or a newer disk
          // projection. Reconcile against the native snapshot instead of
          // repeatedly trying to apply a mutation to the missing session.
          const revision = event.data.revision;
          if (
            event.kind !== "session.changed" ||
            typeof revision !== "number" ||
            !Number.isSafeInteger(revision) ||
            revision <= (get().hostSessionRevision || 0)
          )
            return false;
          await refreshWorkspaceBase(error, revision);
          if (get().ready) stateSave.schedule(false);
          else saveAfterRecovery = true;
          return true;
        },
        apply: (event) => {
          // Only periodic progress can wait. A goal stopping or changing state
          // still follows the normal edit deadline.
          applyingReplayableOutput =
            replayableOutputKinds.has(event.kind) ||
            (event.kind === "agent.goal" && event.data.status === "active");
          try {
            if (event.kind === "session.changed") {
              const projected = projectHostSessions(get(), event, (session, revision) => {
                replayedCreations.set(session.id, { session: structuredClone(session), revision });
              });
              get().update({
                ...projected,
                ...(get().activeSession &&
                !projected.sessions.some(
                  (session) => session.id === get().activeSession && !session.archivedAt,
                )
                  ? { activeSession: "", activeWorkspace: "" }
                  : {}),
              });
              return;
            }
            if (event.kind === "session.assignment") {
              const message = event.data.message as Message | undefined;
              if (message?.role === "system" && message.id) {
                get().update({
                  sessions: get().sessions.map((session) =>
                    session.id === event.sessionId &&
                    !session.messages.some((current) => current.id === message.id)
                      ? { ...session, messages: [...session.messages, message] }
                      : session,
                  ),
                });
              }
            } else if (event.kind.startsWith("queue."))
              get().update({ sessions: projectQueue(get().sessions, event) });
            else if (event.kind.startsWith("team.")) {
              const sessions = projectTeam(get().sessions, event);
              const state = get();
              const roleRecords =
                event.kind === "team.state"
                  ? proposeAcceptedRoleMemories(
                      state.roleRecords || emptyRoleRecords(),
                      sessions.filter((s) => s.id === event.sessionId),
                      state.roles,
                    )
                  : state.roleRecords;
              state.update({
                sessions,
                ...(roleRecords !== state.roleRecords ? { roleRecords } : {}),
              });
            } else if (event.kind.startsWith("execution."))
              get().update({ sessions: projectExecution(get().sessions, event) });
            else if (event.kind.startsWith("agent."))
              handleEvent({
                runId: event.commandId,
                sessionId: event.sessionId,
                kind: event.kind.slice(6),
                at: event.at,
                data: event.data,
              });
            else if (
              ["command.interrupted", "command.failed", "command.cancelled"].includes(event.kind)
            )
              handleEvent({
                runId: event.commandId,
                sessionId: event.sessionId,
                kind: "done",
                data: {
                  status: event.kind === "command.failed" ? "error" : "cancelled",
                  error: event.data.reason,
                },
              });
            // Both the updated transcript and this cursor are in one snapshot.
            get().update({ hostEventCursor: event.sequence });
          } finally {
            applyingReplayableOutput = false;
          }
        },
        error: (error) => get().notify(errorText(error)),
      });
      const listeners: (() => void)[] = [];
      let disconnected = false;
      const retain = (...subscriptions: (() => void)[]) => {
        // Native listen() can finish after this module has been replaced.
        if (disconnected || hubDisposed) {
          for (const unsubscribe of subscriptions) unsubscribe();
          throw new Error("工作空间已重新载入，请重试");
        }
        listeners.push(...subscriptions);
      };
      const disconnect = async () => {
        disconnected = true;
        stream.stop();
        await Promise.allSettled(listeners.splice(0).map(async (off) => off()));
      };
      const stop = async () => {
        if (stopHostStream === stop) {
          syncHostStream = undefined;
          stopHostStream = undefined;
        }
        await disconnect();
      };
      // Register cleanup before the first asynchronous listener registration.
      stopHostStream = stop;
      try {
        retain(
          await listen<{ root: string }>(
            "resources-changed",
            (event) => void get().scan(event.payload.root),
          ),
        );
        retain(await listen<HostDelivery>("host-event", (event) => stream.receive(event.payload)));
        retain(
          await listen<StoredHostEvent>("host-record", (event) =>
            stream.receiveRecord(event.payload),
          ),
        );
        retain(
          await listen<AgentEvent>("host-stream-failure", (event) => handleEvent(event.payload)),
        );
        retain(
          await listen("lumo:workflows-changed", () =>
            window.dispatchEvent(new Event("lumo:workflows-changed")),
          ),
        );
        await stream.replay();
        assertActiveHub();
        const queueSnapshot = await call<QueueSnapshot>("host_queue_snapshot");
        await stream.replay();
        if (queueSnapshot) get().update({ sessions: hydrateQueue(get().sessions, queueSnapshot) });
        const hostTeams = await call<TeamView[]>("host_team_list");
        // Replay after the snapshot read before applying unsequenced views.
        await stream.replay();
        for (const view of hostTeams || [])
          get().update({
            sessions: projectTeam(get().sessions, {
              kind: "team.state",
              sessionId: view.sessionId,
              data: view as unknown as Record<string, unknown>,
            }),
          });
        const hostExecutions = await call<ExecutionView[]>("host_execution_list");
        for (const view of Array.isArray(hostExecutions) ? hostExecutions : [])
          get().update({
            sessions: projectExecution(get().sessions, {
              kind: "execution.state",
              sessionId: view.sessionId,
              data: view as unknown as Record<string, unknown>,
            }),
          });
        const runs = [
          ...new Set(
            get().sessions.flatMap((s) =>
              s.messages
                .filter((m) => m.runId && ["thinking", "approval"].includes(m.status || ""))
                .map((m) => m.runId!),
            ),
          ),
        ];
        const receipts = await Promise.all(
          runs.map(async (runId) => {
            const receipt = await call<{
              status: string;
              result?: { reason?: string };
            } | null>("host_command_receipt", { commandId: runId });
            return { runId, receipt };
          }),
        );
        for (const { runId, receipt } of receipts) {
          if (receipt && ["accepted", "running"].includes(receipt.status)) continue;
          const session = get().sessions.find((s) =>
            s.messages.some(
              (m) => m.runId === runId && ["thinking", "approval"].includes(m.status || ""),
            ),
          );
          if (session)
            handleEvent({
              runId,
              sessionId: session.id,
              kind: "done",
              data: {
                status:
                  receipt?.status === "succeeded"
                    ? "completed"
                    : receipt?.status === "failed"
                      ? "error"
                      : "cancelled",
                error: receipt?.result?.reason,
              },
            });
        }
        retain(await listen("pet-ready", () => publishPet()));
        retain(
          useHub.subscribe((state, previous) => {
            if (
              (state.petEnabled || previous.petEnabled) &&
              (state.sessions !== previous.sessions || state.petEnabled !== previous.petEnabled)
            )
              publishPet();
          }),
          useLumoReceipts.subscribe(() => {
            if (get().petEnabled) publishPet();
          }),
          useTaskInbox.subscribe((state, previous) => {
            if (get().petEnabled && state.page.items !== previous.page.items) publishPet();
          }),
        );
        retain(
          await listen<boolean>("pet-visibility-changed", (event) => {
            get().update({ petEnabled: event.payload });
          }),
        );
        retain(
          await listen<string>("pet-open-session", (e) => {
            if (!get().ready) return;
            const t = get().sessions.find((t) => t.id === e.payload);
            if (t?.archivedAt && !t.skydive) get().archiveSession(t.id, false);
            if (t && !t.skydive)
              get().update({
                activeSession: t.id,
                activeWorkspace: t.workspaceId,
                page: "workbench",
              });
          }),
        );
        runtime.recoverWorkflows();
      } catch (error) {
        await stop();
        throw error;
      }
      syncHostStream = stream.replay;
      const needsFastReplay = (sessions: Session[]) =>
        sessions.some(
          (session) =>
            sessionBusy(session) || session.workflowInProgress || session.queuedMessages?.length,
        );
      let busy = needsFastReplay(get().sessions);
      // Live delivery handles regular output. Keep a short recovery window for
      // a missing final event while a task is active, and back off at rest.
      stream.startPolling(() => (busy ? 1500 : 60000));
      retain(
        useHub.subscribe((state, previous) => {
          if (state.sessions === previous.sessions) return;
          const next = needsFastReplay(state.sessions);
          if (next === busy) return;
          busy = next;
          if (busy) stream.wakePolling();
        }),
      );
      if (typeof window !== "undefined" && typeof document !== "undefined") {
        const onVisible = () => {
          if (!document.hidden) stream.wakePolling();
        };
        window.addEventListener("focus", onVisible);
        document.addEventListener("visibilitychange", onVisible);
        retain(() => {
          window.removeEventListener("focus", onVisible);
          document.removeEventListener("visibilitychange", onVisible);
        });
      }
    }
    assertActiveHub();
    startupPhase("host_recovery", recoveryStarted);
    set({ ready: true, detecting: true });
    if (saveAfterRecovery) stateSave.schedule(false);
    startupPhase("store_ready", initStarted);
    void get().detect();
    void get().scan();
    if (get().petEnabled && desktop) void call("show_pet").catch((e) => get().notify(errorText(e)));
  },
  async detect() {
    try {
      await agentDetector.refresh();
      if (nativeQueueAvailable())
        for (const session of get().sessions) {
          for (const message of session.queuedMessages || [])
            if (message.queuePreparing) continueQueuePreparation(session.id, message.id);
          if (session.mode !== "single" || !session.queuedMessages?.some((m) => !m.hostQueued))
            continue;
          try {
            await ensureQueueMigration(session.id);
          } catch (error) {
            patchSession(session.id, (s) => ({
              ...s,
              queuePaused: true,
              queueDetail: "旧队列尚未迁移：" + errorText(error),
            }));
          }
        }
    } catch (e) {
      get().notify(errorText(e));
    }
  },
  async addWorkspace(kind = "directory", associate = false) {
    const sourceSession = get().activeSession;
    try {
      const workspace = await openProjectEditor(undefined, kind);
      if (!workspace) return;
      // Sidebar registration must never move the currently open conversation.
      if (!associate) return workspace;
      if (get().activeSession !== sourceSession) return;
      const current =
        get().sessions.find((t) => t.id === get().activeSession) || get().newSession();
      if (current && ["thinking", "approval"].includes(current.status))
        throw Error("请先停止当前任务再更换项目");
      if (current?.messages.length) {
        get().newSession(current.mode, workspace.id);
        await get().scan();
        return;
      }
      get().update({
        activeWorkspace: workspace.id,
        sessions: get().sessions.map((t) =>
          t.id === current?.id
            ? {
                ...t,
                workspaceId: workspace!.id,
                directory: undefined,
                nativeIds: {},
              }
            : t,
        ),
      });
      await get().scan();
    } catch (e) {
      get().notify(errorText(e));
    }
  },
  async scan(directory) {
    const s = get();
    const workspace = s.workspaces.find((w) => w.id === s.activeWorkspace);
    try {
      const libraryRoot = s.libraryRoot || (await call<string>("library_directory"));
      if (!libraryRoot) return;
      if (get().libraryRoot !== libraryRoot) set({ libraryRoot });
      const session = s.sessions.find((item) => item.id === s.activeSession);
      const projectPaths =
        directory !== undefined
          ? Array.isArray(directory)
            ? directory
            : [directory]
          : workspace
            ? projectResourcePaths(workspace)
            : session?.directory
              ? [session.directory]
              : [];
      const roots = [...new Set([libraryRoot, ...projectPaths].filter(Boolean))];
      const found = (await Promise.all(roots.map(scanResourceRoot))).flat();
      // Another workspace scan or a user toggle may finish while this read is
      // pending. Merge into the current state, never the captured old snapshot.
      const current = get().resources;
      const preservedHomes = get().workspaces.flatMap((project) =>
        project.homePath && !projectPaths.includes(project.homePath) ? [project.homePath] : [],
      );
      const resources = mergeScannedResources(current, roots, found, preservedHomes);
      if (resources !== current) get().update({ resources });
    } catch (e) {
      s.notify(errorText(e));
    }
  },
  async send(text, suppliedAttachments, options = {}) {
    assertActiveHub();
    let s = get();
    let attachments = suppliedAttachments ?? [];
    const rawText = text;
    if (options.mentionIds?.some((id) => id.startsWith(MANUAL_ROLE_MENTION_PREFIX))) {
      options = {
        ...options,
        directRoleAssignment: true,
        mentionIds: options.mentionIds.map((id) =>
          id.startsWith(MANUAL_ROLE_MENTION_PREFIX)
            ? id.slice(MANUAL_ROLE_MENTION_PREFIX.length)
            : id,
        ),
      };
    }
    const selectedMentionNames = new Set<string>();
    text = text.replace(/\[@ [^\]]+\]/g, (token) => {
      const { id, label } = readMentionShortcode(token);
      const roleId = id?.startsWith(MANUAL_ROLE_MENTION_PREFIX)
        ? id.slice(MANUAL_ROLE_MENTION_PREFIX.length)
        : id;
      const name =
        id === TEAM_MENTION ? "team" : s.roles.find((r) => r.id === roleId)?.name || label;
      if (name) selectedMentionNames.add(name);
      return `@${name || id || ""}`;
    });
    if (
      !text.trim() &&
      !attachments.length &&
      !options.textReferences?.length &&
      !options.editMessageId
    )
      return;
    let session = s.sessions.find((t) => t.id === (options.sessionId || s.activeSession));
    if (workflowCaptureRunning(session?.id)) throw Error("正在整理需求，请等待完成或先停止");
    const authoringTurn = session?.messages.find(
      (message) => message.id === (options.editMessageId || options.retryMessageId),
    );
    if (
      options.mentionIds?.includes(WORKFLOW_CAPTURE) ||
      (
        (options.editMessageId ? options.mentionIds : undefined) ?? authoringTurn?.mentionIds
      )?.includes(WORKFLOW_CAPTURE) ||
      (workflowCapturePending(session) &&
        !attachments.length &&
        !options.textReferences?.length &&
        !options.mentionIds?.some((id) => id !== WORKFLOW_CAPTURE))
    ) {
      if (!desktop || !workflowAssistantEnabled(s)) throw Error("请先启用支持需求整理的工作流插件");
      if (!session || session.id !== s.activeSession || session.archivedAt)
        throw Error("请打开要整理的会话");
      if (
        sessionBusy(session) ||
        sendJobs.has(session.id) ||
        session.queuedMessages?.length ||
        (session.execution && ["paused", "blocked"].includes(session.execution.status)) ||
        session.teamRun?.status === "waiting" ||
        session.teamRun?.status === "paused"
      )
        throw Error("请等待当前任务结束，再使用需求整理");
      if (
        attachments.length ||
        options.textReferences?.length ||
        options.mentionIds?.some((id) => id !== WORKFLOW_CAPTURE)
      )
        throw Error("需求整理使用当前会话记录，请单独引用「需求整理」，并用文字描述整理范围");
      const request = rawText
        .replace(/\[@ [^\]]+\]/g, (token) =>
          token.includes(`id="${WORKFLOW_CAPTURE}"`) ? "" : token,
        )
        .trim();
      if (request.length > 8000) throw Error("整理要求最多 8000 字");
      if (
        !workflowCapturePending(session) &&
        !session.messages.some(
          (message) =>
            message.role === "assistant" &&
            message.status !== "error" &&
            message.status !== "cancelled" &&
            message.blocks.some((block) => block.type === "text" && block.text.trim()),
        )
      )
        throw Error("请先完成一次任务，再整理会话中的执行过程");
      await runWorkflowCapture(
        get,
        session,
        request || "将当前会话中已完成的任务整理成可复用的工作流。",
        options,
      );
      return;
    }
    if (options.sessionId && !session) throw new Error("会话不存在");
    if (!session) session = s.newSession(s.page === "team" ? "team" : "single") || undefined;
    if (!session) return;
    if (session.archivedAt) {
      if (options.clientMessageId) throw new Error("请先恢复归档会话再发送消息");
      s.notify("请先恢复归档会话再发送消息");
      return;
    }
    if (runtime.workflowJobs.has(session.id))
      throw Error(
        s.workflowQuestions[session.id]
          ? "请先在工作流卡片中回答或停止流程"
          : "当前工作流正在运行，请等待完成或先停止",
      );
    const original = session.messages.find(
      (message) =>
        message.role === "user" && message.id === (options.editMessageId || options.retryMessageId),
    );
    const editsMentions = !!options.editMessageId && options.mentionIds !== undefined;
    if (editsMentions && original) {
      options = {
        ...options,
        textReferences: (
          options.textReferences ??
          messageReferences(original).filter(
            (reference) =>
              !reference.attachment ||
              attachments.some((file) => file.id === reference.attachment?.id),
          )
        ).filter((reference) => {
          const mentionId =
            reference.pluginReference?.id || (reference.conversation ? reference.id : undefined);
          return !mentionId || options.mentionIds?.includes(mentionId);
        }),
      };
    }
    if (
      (!original || editsMentions) &&
      options.mentionIds?.some((id) => id.startsWith(SESSION_MENTION_PREFIX))
    ) {
      options = {
        ...options,
        textReferences: [
          ...(options.textReferences || []).filter((reference) => !reference.conversation),
          ...sessionTextReferences(options.mentionIds, session.id, s.sessions),
        ],
      };
    }
    const boundRoleId = roleForConversation(s.roleRecords, session.id, session.workspaceId);
    if (
      boundRoleId &&
      session.mode === "single" &&
      !original &&
      !requestsTeam(text, options.mentionIds)
    ) {
      if (!s.roles.some((role) => role.id === boundRoleId))
        throw Error("此会话关联的角色已移除，请选择其他角色对话");
      if (
        options.mentionIds?.some(
          (id) => s.roles.some((role) => role.id === id) && id !== boundRoleId,
        )
      )
        throw Error("当前是角色专属对话，请移除其他角色指派，或在普通会话中协作");
      options = {
        ...options,
        mentionIds: [...new Set([...(options.mentionIds || []), boundRoleId])],
      };
      const boundRole = s.roles.find((role) => role.id === boundRoleId)!;
      const contextIdentity = JSON.stringify({
        role: boundRole,
        memories: s.roleRecords?.memories
          .filter(
            (record) =>
              record.roleId === boundRoleId &&
              record.state === "active" &&
              (record.scope.kind === "global" || record.scope.workspaceId === session!.workspaceId),
          )
          .map((record) => [record.id, record.version]),
      });
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contextIdentity)),
      );
      const signature = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const sessionId = session.id;
      s = get();
      session = s.sessions.find((item) => item.id === sessionId);
      if (!session || session.archivedAt) throw Error("会话已移除或归档");
      let consumed = 0;
      if (session.roleContext?.signature === signature) {
        // Only the threshold matters. Read the recent end first so a large
        // role conversation does not decode old history on the send path.
        const start = Math.max(0, session.roleContext.fromMessage || 0);
        for (let i = session.messages.length - 1; i >= start; i--) {
          for (const block of session.messages[i].blocks) {
            if (block.type === "text") consumed += block.text.length;
            if (consumed >= 24000) break;
          }
          if (consumed >= 24000) break;
        }
      }
      if (session.roleContext?.signature !== signature || consumed >= 24000) {
        patchSession(sessionId, (current) => ({
          ...current,
          nativeIds: {},
          roleContext: { signature, fromMessage: current.messages.length },
        }));
        s = get();
        session = s.sessions.find((item) => item.id === sessionId)!;
      }
    }
    const replayId = options.editMessageId || options.retryMessageId;
    if (
      replayId &&
      original &&
      sendJobs.has(session.id) &&
      (!sessionBusy(session) || cancellations.has(session.id)) &&
      (options.editMessageId || failedUserMessage(session, replayId))
    ) {
      const sessionId = session.id;
      // The terminal event can precede native cleanup and the final save.
      pendingReplays.set(sessionId, () =>
        get().send(rawText, suppliedAttachments, { ...options, sessionId }),
      );
      return;
    }
    if ((!original || editsMentions) && options.mentionIds?.some(isPluginReference)) {
      const sessionId = session.id;
      const references = options.textReferences || [];
      const resolved = await resolveComposerReferences(options.mentionIds, sessionId, references);
      options = {
        ...options,
        textReferences: [...references, ...resolved.map((item) => item.reference)],
      };
      const grants = resolved.flatMap((item) => (item.grant ? [item.grant] : []));
      if (
        grants.some((grant) => !session?.pluginContexts?.some((current) => current.id === grant.id))
      ) {
        patchSession(sessionId, (current) =>
          current.archivedAt
            ? current
            : {
                ...current,
                pluginContexts: [
                  ...(current.pluginContexts || []).filter(
                    (grant) => !grants.some((item) => item.id === grant.id),
                  ),
                  ...grants,
                ],
              },
        );
        await get().save();
      }
      s = get();
      session = s.sessions.find((t) => t.id === sessionId);
      if (!session || session.archivedAt) throw Error("会话已移除或归档");
      if (runtime.workflowJobs.has(sessionId))
        throw Error("当前工作流正在运行，请等待完成或先停止");
    }
    const effectiveMentions =
      (editsMentions ? options.mentionIds : (original?.mentionIds ?? options.mentionIds)) || [];
    const previousMentionNames = options.queuedMessageId
      ? session.queuedMessages?.find((message) => message.id === options.queuedMessageId)
          ?.mentionNames
      : original?.mentionNames;
    const mentionNames = selectedMentionNames.size
      ? [...selectedMentionNames]
      : editsMentions
        ? undefined
        : previousMentionNames;
    const workflowMentions = [...new Set(effectiveMentions)].filter((id) =>
      id.startsWith(WORKFLOW_MENTION),
    );
    if (workflowMentions.length) {
      if (workflowMentions.length !== 1) throw Error("一条消息请选择一个工作流");
      if (!workflowEnabled(s)) throw Error("工作流插件未启用");
      const mentions = effectiveMentions;
      if (
        requestsTeam(text, mentions) ||
        mentions.some(
          (id) =>
            id.startsWith("device:") ||
            id.startsWith(A2A_MENTION) ||
            s.roles.some((role) => role.id === id),
        )
      )
        throw Error("工作流已配置执行节点，请移除同时指派的执行器");
      if (options.retryMessageId && !failedUserMessage(session, options.retryMessageId))
        throw Error("此消息没有可重试的失败任务");
      if (sendJobs.has(session.id)) throw Error("请等待当前任务结束再运行工作流");
      const workflowId = workflowMentions[0].slice(WORKFLOW_MENTION.length);
      const workflow = await readWorkflow(call, workflowId);
      if (sendJobs.has(session.id)) throw Error("请等待当前任务结束再运行工作流");
      const references = options.textReferences || (original ? messageReferences(original) : []);
      const contextBlocks = references.map(referenceBlock);
      const request = (options.retryMessageId && original ? messageBody(original) : rawText)
        .replace(/\[@ [^\]]+\]/g, (token) =>
          token.includes(`id="${WORKFLOW_MENTION}${workflowId}"`) ? "" : token,
        )
        .trim();
      const input = [
        request || "按照工作流中配置的步骤执行。",
        ...contextBlocks.map((block) => block.text),
      ].join("\n\n");
      const user: Message = {
        id: options.clientMessageId || uid(),
        role: "user",
        name: "你",
        time: Date.now(),
        blocks: [
          {
            id: uid(),
            type: "text",
            text: options.retryMessageId && original ? messageBody(original) : text,
          },
          ...contextBlocks,
        ],
        attachments:
          options.editMessageId && suppliedAttachments
            ? attachments
            : original?.attachments || attachments,
        mentionIds: mentions,
        mentionNames,
        contextIds: options.contextIds || original?.contextIds || session.contextIds || [],
      };
      await runtime.runWorkflow(session.id, workflow, user, input, options.onAccepted);
      return;
    }
    const remoteId = a2aAgentId(effectiveMentions);
    if (remoteId !== undefined) {
      if (!s.agents.some((agent) => agent.id === remoteId && agent.protocol === "a2a" && agent.a2a))
        throw Error("A2A Agent 已移除或连接配置不可用");
      if (
        session.mode !== "single" ||
        requestsTeam(text, effectiveMentions) ||
        effectiveMentions.filter((id) => id.startsWith(A2A_MENTION)).length > 1 ||
        effectiveMentions.some(
          (id) =>
            id === LUMO_MENTION ||
            id.startsWith("device:") ||
            s.roles.some((role) => role.id === id),
        )
      )
        throw Error("每条消息只能单独指派一个 A2A Agent，请移除其他执行对象");
      if (
        parseExecutionCommand(text) ||
        (session.execution && ["active", "paused", "blocked"].includes(session.execution.status))
      )
        throw Error("当前会话有持续任务，请另开会话调用 A2A Agent");
    }
    const teamRequested = session.kind !== "lumo" && requestsTeam(text, options.mentionIds);
    if (teamRequested && !availableRoles(s.roles, s.detections, options.mentionIds || []).length)
      throw Error("请先配置至少一个可用角色，再使用 @team");
    if (
      teamRequested &&
      session.execution &&
      ["active", "paused", "blocked"].includes(session.execution.status)
    )
      throw Error("请先结束当前持续任务，再使用 @team 开启协作");
    if (
      teamRequested &&
      session.mode === "single" &&
      !sessionBusy(session) &&
      !sendJobs.has(session.id) &&
      !session.queuedMessages?.length
    ) {
      get().update({
        sessions: get().sessions.map((t) =>
          t.id === session!.id ? { ...t, mode: "team", nativeIds: {}, teamRun: undefined } : t,
        ),
      });
      session = get().sessions.find((t) => t.id === session!.id)!;
    }
    if (
      session.messages.some(
        (m) => m.deviceExecution && ["thinking", "approval"].includes(m.status || ""),
      ) &&
      session.mode !== "team"
    )
      throw new Error("协作电脑仍在执行，请等待结果或先停止任务");
    let references = options.textReferences || [];
    const question = session.teamRun?.governance?.interaction;
    if (
      session.mode === "team" &&
      question?.kind === "question" &&
      !options.retryMessageId &&
      !options.editMessageId &&
      !attachments.length &&
      !options.mentionIds?.some((id) => id.startsWith("design:"))
    ) {
      if (options.directRoleAssignment)
        throw Error("请等待当前任务结束后，再开始手动指派的角色任务");
      await get().respondTeam(
        session.id,
        question.id,
        [text, ...references.map((reference) => referenceBlock(reference).text)].join("\n\n"),
        true,
      );
      options.onAccepted?.();
      return;
    }
    const replayMessageId = options.editMessageId || options.retryMessageId;
    const retry = replayMessageId
      ? session.messages.find((m) => m.id === replayMessageId && m.role === "user")
      : undefined;
    if (replayMessageId) {
      if (!retry || (!options.editMessageId && !failedUserMessage(session, retry.id)))
        throw new Error("此消息没有可重试的失败任务");
      if (sendJobs.has(session.id) || sessionBusy(session))
        throw new Error("请等待当前任务结束再重试");
      if (!options.editMessageId) text = messageBody(retry);
      references = options.textReferences || messageReferences(retry);
      attachments =
        options.editMessageId && suppliedAttachments ? attachments : retry.attachments || [];
      if (!text.trim() && !attachments.length && !references.length) return;
      options = {
        ...options,
        mentionIds: effectiveMentions,
        contextIds: retry.contextIds,
        commands: retry.commands,
      };
    }
    let executionCommand;
    const retryReplies = retry ? session.messages.slice(session.messages.indexOf(retry) + 1) : [];
    const nextRetryUser = retryReplies.findIndex((message) => message.role === "user");
    const retryExecution =
      !options.editMessageId &&
      retry &&
      session.execution?.status === "error" &&
      retryReplies
        .slice(0, nextRetryUser < 0 ? undefined : nextRetryUser)
        .some((message) => message.executionId === session.execution?.id)
        ? session.execution
        : undefined;
    try {
      executionCommand = retry ? undefined : parseExecutionCommand(text);
    } catch (e) {
      if (options.clientMessageId) throw e;
      s.notify(errorText(e));
      return;
    }
    if (executionCommand && !executionCommand.objective) {
      const message =
        executionCommand.kind === "goal" ? "请输入 /goal 目标内容" : "请输入 /loop 5m 任务内容";
      if (options.clientMessageId) throw new Error(message);
      s.notify(message);
      return;
    }
    if (
      executionCommand &&
      session.execution &&
      ["active", "paused", "blocked"].includes(session.execution.status)
    ) {
      if (options.clientMessageId)
        throw new Error("当前会话已有持续任务，请先结束后再创建新的目标或循环");
      s.notify("当前会话已有持续任务，请先结束后再创建新的目标或循环");
      return;
    }
    const steering =
      !options.editMessageId &&
      session.mode === "team" &&
      !!session.teamRun &&
      (session.teamRun.status === "active" ||
        (session.teamRun.hostManaged && session.teamRun.status === "waiting")) &&
      !executionCommand;
    const busy =
      sendJobs.has(session.id) ||
      ["thinking", "approval"].includes(session.status) ||
      (!retry &&
        !options.queuedMessageId &&
        !!session.queuedMessages?.some((m) => m.hostQueued || m.queuePending || m.teamRequested));
    if (busy && executionCommand) {
      if (options.clientMessageId) throw new Error("请等待当前任务结束再创建持续任务");
      s.notify("请等待当前任务结束再创建持续任务");
      return;
    }
    const mentionIds = [...new Set(options.mentionIds || [])].filter((id) => id !== TEAM_MENTION);
    const addressedRoles = s.roles.filter((role) => mentionIds.includes(role.id));
    const directRoleIds =
      session.mode === "team" &&
      addressedRoles.length &&
      (options.directRoleAssignment || original?.directRoleIds?.length)
        ? addressedRoles.map((role) => role.id)
        : undefined;
    if (directRoleIds && (steering || executionCommand || session.execution?.status === "active"))
      throw Error("请等待当前任务结束后，再开始手动指派的角色任务");
    if (directRoleIds && mentionIds.some((id) => id.startsWith("device:")))
      throw Error("请分别发送角色指派和电脑派发");
    const directRole = session.mode === "single" && addressedRoles.length > 0;
    if (directRole) {
      if (addressedRoles.length > 1)
        throw Error("单 Agent 会话每条消息可指派一个角色。多人任务请使用 @team");
      if (
        executionCommand ||
        (session.execution && ["active", "paused", "blocked"].includes(session.execution.status))
      )
        throw Error("请在普通消息中指派角色。当前会话有持续任务时可另开会话");
      if (mentionIds.some((id) => id.startsWith("device:")))
        throw Error("请分别发送角色指派和电脑派发");
    }
    if (
      mentionIds.some(
        (id) =>
          id.startsWith("design:") &&
          !session!.pluginContexts?.some(
            (r) =>
              r.id === id.slice(7) &&
              !!r.scope.projectId &&
              s.plugins.some((p) => p.id === r.pluginId && p.enabled),
          ),
      )
    ) {
      if (options.clientMessageId) throw new Error("设计节点引用已失效或插件已停用，请重新选择");
      s.notify("设计节点引用已失效或插件已停用，请重新选择");
      return;
    }
    if (
      mentionIds.some(
        (id) =>
          id !== LUMO_MENTION &&
          !id.startsWith(A2A_MENTION) &&
          !id.startsWith("device:") &&
          !id.startsWith(SESSION_MENTION_PREFIX) &&
          !id.startsWith("directory:") &&
          !id.startsWith("design:") &&
          !isPluginReference(id) &&
          !(
            id.startsWith("requirement:") &&
            s.plugins.some((p) => p.id === "lumo.requirements" && p.enabled)
          ) &&
          !(id.startsWith("resource:") && s.resources.some((r) => r.id === id.slice(9))) &&
          !callableRoles(s.roles, s.detections).some((r) => r.id === id),
      )
    ) {
      if (options.clientMessageId) throw new Error("被指派的角色不可用，请检查角色的 Agent 配置");
      s.notify("被指派的角色不可用，请检查角色的 Agent 配置");
      return;
    }
    if (
      session.mode === "team" &&
      !steering &&
      !session.deviceTask?.execution?.isolated &&
      !availableRoles(s.roles, s.detections, mentionIds).length
    ) {
      const message = "请先创建角色并配置可用的 Agent，或手动指派角色";
      if (options.clientMessageId) throw Error(message);
      s.notify(message);
      return;
    }
    const id = session.id;
    const priorUser =
      busy && !retry && !executionCommand
        ? lastMessage(session.messages, (m) => m.role === "user")
        : undefined;
    const user: Message = {
      id: retry?.id || options.queuedMessageId || options.clientMessageId || uid(),
      role: "user",
      name: "你",
      blocks: [
        { id: uid(), type: "text", text: executionCommand?.objective || text },
        ...references.map(referenceBlock),
      ],
      executionKind: retry?.executionKind || executionCommand?.kind,
      time: retry?.time || Date.now(),
      attachments,
      mentionIds,
      mentionNames,
      directRoleIds,
      contextIds: options.contextIds || session.contextIds || [],
      commands: options.commands,
      guidanceObjective:
        retry?.guidanceObjective ||
        session.queuedMessages?.find((m) => m.id === options.queuedMessageId)?.guidanceObjective ||
        (busy && !retry && !executionCommand
          ? priorUser?.guidanceObjective ||
            priorUser?.blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n")
          : undefined),
    };
    const requestText = user.blocks.map((block) => block.text).join("\n\n");
    let accepted = false;
    const accept = () => {
      if (!accepted) {
        accepted = true;
        if (!steering && !options.queuedMessageId)
          recordFeatureUsage(
            session!.scheduleId
              ? "feature_schedule"
              : session!.mode === "team" || teamRequested
                ? "feature_team"
                : "feature_task",
          );
        options.onAccepted?.();
      }
    };
    if (wantsSessionTitle(session))
      patchSession(id, (current) => ({ ...current, titleStatus: "pending" }));
    const addressedDevices = mentionIds
      .filter((id) => id.startsWith("device:"))
      .map((id) => id.slice(7));
    if (addressedDevices.length) {
      if (busy || steering || sessionBusy(session))
        throw new Error("请等待当前任务结束后再派发电脑任务");
      if (attachments.length)
        throw new Error("跨电脑派发暂不自动传输附件，请在任务中提供目标电脑可访问的文件位置");
      if (retry) throw new Error("请发送一条新消息派发远程任务，以免重复执行原任务");
      sendJobs.add(id);
      try {
        patchSession(id, (t) => ({ ...t, messages: [...t.messages, user], nativeIds: {} }));
        await get().save();
        const { dispatchConversationDevices } = await import("./device-conversation");
        await dispatchConversationDevices(id, user.id, addressedDevices, requestText);
        accept();
      } catch (error) {
        patchSession(id, (t) => ({
          ...t,
          messages: [
            ...t.messages,
            {
              id: uid(),
              role: "system",
              name: "Lumo",
              time: Date.now(),
              blocks: [{ id: uid(), type: "text", text: errorText(error) }],
            },
          ],
        }));
        throw error;
      } finally {
        releaseSendJob(id);
        await get().save();
      }
      return;
    }
    if (teamRequested && session.mode === "single") {
      patchSession(id, (t) => ({
        ...t,
        queuedMessages: [
          ...(t.queuedMessages || []).filter((m) => m.id !== user.id),
          { ...user, teamRequested: true },
        ],
      }));
      accept();
      void get()
        .save()
        .catch((e) => get().notify(errorText(e)));
      return;
    }
    if (retry?.hostQueued && nativeQueueAvailable() && !options.editMessageId) {
      sendJobs.add(id);
      retryTurns.set(id, retry.id);
      try {
        const prepared = await runtime.prepareMember(id, session.agentId, session.profileId);
        await call("host_queue_retry", {
          commandId: uid(),
          sessionId: id,
          messageId: retry.id,
          revision: retry.queueRevision,
          spec: {
            request: prepared.request,
            assistant: prepared.message,
            resumePrompt: prepared.resumePrompt,
            contextRuns: prepared.contextRuns,
          },
        });
      } catch (error) {
        get().notify(errorText(error));
      } finally {
        retryTurns.delete(id);
        releaseSendJob(id);
      }
      return;
    }
    if (
      session.mode === "single" &&
      session.execution?.hostManaged &&
      (session.execution.status === "active" ||
        (session.execution.kind === "goal" &&
          ["paused", "blocked"].includes(session.execution.status) &&
          !options.editMessageId))
    ) {
      patchSession(id, (t) => ({
        ...t,
        messages: retry ? replaceFailedTurn(t.messages, user) : [...t.messages, user],
        queuedMessages: t.queuedMessages?.filter((m) => m.id !== user.id),
      }));
      try {
        const finished = await call<ExecutionView | null>("host_execution_guide", {
          id: session.execution.id,
          sessionId: id,
          user,
        });
        if (finished) {
          get().update({
            sessions: projectExecution(get().sessions, {
              kind: "execution.state",
              sessionId: id,
              data: finished as unknown as Record<string, unknown>,
            }),
          });
          patchSession(id, (t) => ({ ...t, messages: t.messages.filter((m) => m.id !== user.id) }));
          await get().send(retry && !options.editMessageId ? text : rawText, attachments, {
            ...options,
            sessionId: id,
            retryMessageId: undefined,
            queuedMessageId: user.id,
            textReferences: references,
          });
        } else {
          accept();
        }
      } catch (error) {
        patchSession(id, (t) => ({
          ...t,
          messages: t.messages.map((m) =>
            m.id === user.id ? { ...m, status: "error" as const, sendError: errorText(error) } : m,
          ),
        }));
        get().notify(errorText(error));
      }
      return;
    }
    if (
      session.mode === "single" &&
      session.execution?.kind === "goal" &&
      ["paused", "blocked"].includes(session.execution.status) &&
      !executionCommand &&
      !retry &&
      !options.editMessageId
    ) {
      // A clarification is a continuation of the existing goal. Keep its
      // execution identity and feed the new user turn back into the same
      // scheduler instead of launching a regular conversation run.
      cancellations.delete(id);
      patchSession(id, (t) => ({
        ...t,
        messages: [...t.messages, user],
        status: "thinking",
        execution: t.execution && {
          ...t.execution,
          status: "active",
          resumedAt: Date.now(),
          nextRun: undefined,
          detail: undefined,
        },
      }));
      accept();
      try {
        await runExecution(id);
      } catch (error) {
        patchSession(id, (t) => ({
          ...t,
          status: "error",
          execution: t.execution
            ? { ...pausedExecution(t.execution, "error"), detail: errorText(error) }
            : undefined,
        }));
        get().notify(errorText(error));
      }
      return;
    }
    if (
      (busy || options.enqueue) &&
      !steering &&
      !retry &&
      !executionCommand &&
      session.mode === "single" &&
      nativeQueueAvailable()
    ) {
      const queueStarted = performance.now();
      patchSession(id, (t) => ({
        ...t,
        queuedMessages: [...(t.queuedMessages || []), { ...user, queuePending: true }],
      }));
      // Paint acceptance before preparing context or waiting on native storage.
      await new Promise((resolve) => setTimeout(resolve, 0));
      diagnostic("native_ok", "queue_visible", performance.now() - queueStarted);
      try {
        const predecessor = lastMessage(
          session.messages,
          (message) =>
            !!message.runId &&
            !message.segmentClosed &&
            ["thinking", "approval"].includes(message.status || ""),
        )?.runId;
        const entry = await call<QueueEntry>("host_queue_enqueue", {
          commandId: `queue-admit:${user.id}`,
          sessionId: id,
          message: {
            ...user,
            queuePreparation: {
              predecessor,
              immediate: (!directRole && options.immediate) || undefined,
            },
          },
        });
        get().update({
          sessions: projectQueue(get().sessions, {
            kind: "queue.enqueued",
            sessionId: id,
            data: { entry },
          }),
        });
        diagnostic("native_ok", "queue_committed", performance.now() - queueStarted);
        accept();
        continueQueuePreparation(id, entry.messageId);
      } catch (error) {
        patchSession(id, (t) => ({
          ...t,
          queuedMessages: t.queuedMessages?.filter((m) => m.id !== user.id),
        }));
        if (options.clientMessageId) throw error;
        get().notify("消息未能入队，内容已保留在会话中：" + errorText(error));
        patchSession(id, (t) => ({
          ...t,
          messages: [
            ...t.messages,
            { ...user, status: "error" as const, sendError: errorText(error) },
          ],
        }));
      }
      return;
    }
    if (busy && !steering) {
      const immediate =
        (!directRole && options.immediate) ||
        (session.execution?.kind === "goal" && session.execution.status === "active");
      const active = lastMessage(
        session.messages,
        (m) => !!m.runId && !m.segmentClosed && ["thinking", "approval"].includes(m.status || ""),
      );
      if (
        immediate &&
        active &&
        s.agents.find((a) => a.id === session.agentId)?.protocol === "codex"
      ) {
        // Reserve the user turn before IPC: an adapter may stream its response
        // before the turn/steer promise resolves.
        const continuationId = uid();
        const interrupted = new Map(
          session.messages
            .filter((m) => m.runId === active.runId && !m.segmentClosed)
            .map((m) => [m.id, m]),
        );
        patchSession(id, (t) => ({
          ...t,
          messages: [
            ...t.messages.map((m) =>
              m.runId === active.runId && !m.segmentClosed
                ? {
                    ...m,
                    status: "completed" as const,
                    segmentClosed: true,
                    finishedAt: Date.now(),
                    approval: undefined,
                  }
                : m,
            ),
            user,
            {
              ...active,
              id: continuationId,
              blocks: [],
              status: "thinking",
              segmentClosed: false,
              finishedAt: undefined,
              approval: undefined,
              fileChanges: undefined,
              time: Date.now(),
            },
          ],
        }));
        try {
          await call("steer_agent", {
            runId: active.runId,
            text: taskGuidance(requestText, user.guidanceObjective || "继续当前会话尚未完成的工作"),
            attachments,
          });
          patchSession(id, (t) => ({
            ...t,
            queuedMessages: t.queuedMessages?.filter((m) => m.id !== user.id),
          }));
          await get()
            .save()
            .catch((e) => get().notify(errorText(e)));
          accept();
          return;
        } catch {
          patchSession(id, (t) => {
            const completed = t.messages.some(
              (message) => message.id === continuationId && message.finishedAt,
            );
            return {
              ...t,
              messages: t.messages
                .filter((m) => m.id !== user.id && (m.id !== continuationId || m.blocks.length > 0))
                .map((m) =>
                  interrupted.has(m.id) && m.segmentClosed && !completed
                    ? {
                        ...m,
                        status: interrupted.get(m.id)!.status,
                        segmentClosed: false,
                        finishedAt: undefined,
                        approval: interrupted.get(m.id)!.approval,
                      }
                    : m,
                ),
            };
          });
          /* An unavailable live turn falls back to interrupt + resume. */
        }
      }
      patchSession(id, (t) => {
        const queued = (t.queuedMessages || []).filter((m) => m.id !== user.id);
        return {
          ...t,
          queuedMessages: immediate ? [user, ...queued] : [...queued, user],
        };
      });
      const latest = get().sessions.find((t) => t.id === id);
      if (!sendJobs.has(id) && latest && !["thinking", "approval"].includes(latest.status)) {
        await get().send(text, attachments, {
          ...options,
          sessionId: id,
          queuedMessageId: user.id,
          immediate: false,
        });
        return;
      }
      if (immediate) {
        immediateRestarts.add(id);
        cancellations.add(id);
        const runs = session.messages.filter(
          (m) => m.runId && ["thinking", "approval"].includes(m.status || ""),
        );
        const stops = await Promise.allSettled(
          runs.map((m) => call("stop_agent", { runId: m.runId })),
        );
        for (const result of stops)
          if (result.status === "rejected") get().notify(errorText(result.reason));
        get().notify("已收到补充引导，正在接续原任务和追加要求");
      }
      await get().save();
      accept();
      return;
    }
    cancellations.delete(id);
    if (options.editMessageId)
      patchSession(id, (t) => ({ ...t, nativeIds: {}, teamRun: undefined, execution: undefined }));
    if (retry) retryTurns.set(id, retry.id);
    if (!steering) sendJobs.add(id);
    patchSession(id, (t) => ({
      ...t,
      messages: retry ? replaceFailedTurn(t.messages, user) : [...t.messages, user],
      queuedMessages: t.queuedMessages?.filter((m) => m.id !== user.id),
      status: "thinking",
      execution: executionCommand
        ? {
            id: uid(),
            kind: executionCommand.kind,
            objective: executionCommand.objective,
            intervalMs: executionCommand.intervalMs,
            status: "active",
            createdAt: Date.now(),
            elapsedMs: 0,
            resumedAt: Date.now(),
            iterations: 0,
            origin: "user",
            native:
              executionCommand.kind === "goal" &&
              session!.mode === "single" &&
              s.agents.find((a) => a.id === session!.agentId)?.protocol === "codex",
          }
        : retryExecution
          ? {
              ...retryExecution,
              id: uid(),
              status: "active",
              origin: "user",
              resumedAt: Date.now(),
              nextRun: undefined,
              detail: undefined,
              hostManaged: undefined,
            }
          : t.execution,
    }));
    if (steering && session.teamRun?.hostManaged) {
      try {
        const view = await call<TeamView>("host_team_control", {
          commandId: "team-guide:" + user.id,
          id: session.teamRun.id,
          sessionId: id,
          action: "guide",
          user,
        });
        get().update({
          sessions: projectTeam(get().sessions, {
            kind: "team.state",
            sessionId: id,
            data: view as unknown as Record<string, unknown>,
          }),
        });
        accept();
        await get().save();
      } catch (error) {
        get().notify(errorText(error));
      }
      publishPet();
      return;
    }
    if (steering) {
      const named = teamTargets(
        availableRoles(s.roles, s.detections, mentionIds),
        mentionIds,
        text,
      );
      const targets = asksForTeamwork(text) ? [] : named;
      patchSession(id, (t) => ({
        ...t,
        teamRun: t.teamRun && {
          ...t.teamRun,
          coordinatorId: asksForTeamwork(text) && named.length ? named[0] : t.teamRun.coordinatorId,
          directed: targets.length > 0,
          revision: (t.teamRun.revision || 0) + 1,
          detail: "已收到新的补充，当前工作结束后重新安排下一步。",
          tasks: [
            ...t.teamRun.tasks.map((task) =>
              task.status === "pending" ? { ...task, status: "superseded" as const } : task,
            ),
            ...(targets.length ? targets : [t.teamRun.coordinatorId]).map((roleId) => ({
              id: `lumo-${uid()}`,
              title: targets.length ? "处理指定成员的补充任务" : "根据最新补充调整分工",
              instruction: requestText,
              roleId,
              phase: targets.length ? ("work" as const) : ("plan" as const),
              access: "read" as const,
              paths: [],
              dependsOn: t
                .teamRun!.tasks.filter((task) => task.status === "running")
                .map((task) => task.id),
              status: "pending" as const,
            })),
          ],
        },
      }));
      accept();
      publishPet();
      return;
    }
    accept();
    publishPet();
    try {
      if (
        desktop &&
        options.onAccepted &&
        session.mode === "single" &&
        !executionCommand &&
        !retryExecution &&
        session.execution?.status !== "active" &&
        get().activeSession === id &&
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        // Give the appended turn a paint before encoding the history for launch.
        await new Promise<void>((resolve) => {
          const frame = requestAnimationFrame(() => {
            clearTimeout(timeout);
            setTimeout(resolve, 0);
          });
          const timeout = setTimeout(() => {
            cancelAnimationFrame(frame);
            resolve();
          }, 50);
        });
        if (cancellations.has(id)) return;
      }
      if (get().sessions.find((t) => t.id === id)?.execution?.status === "active") {
        await runExecution(id);
        return;
      }
      if (session.mode === "team") {
        await startTeam(id, user.id, mentionIds);
        return;
      } else {
        const directA2aId = session.kind === "lumo" ? undefined : remoteId;
        const status = await runMember(
          id,
          directA2aId || session.agentId,
          directA2aId ? "" : session.profileId,
        );
        if (status !== "completed") {
          patchSession(id, (t) => ({ ...t, status }));
          return;
        }
      }
      patchSession(id, (t) => ({
        ...t,
        status: t.messages.some(
          (m) => !m.segmentClosed && ["thinking", "approval"].includes(m.status || ""),
        )
          ? t.status
          : "completed",
      }));
    } catch (e) {
      patchSession(id, (t) => ({
        ...t,
        status: "error",
        execution:
          t.execution?.status === "active"
            ? { ...pausedExecution(t.execution, "error"), detail: errorText(e) }
            : t.execution,
        messages: (() => {
          const start = t.messages.findIndex((message) => message.id === user.id);
          const next = t.messages.findIndex(
            (message, index) => index > start && message.role === "user",
          );
          const replies = t.messages.slice(start + 1, next < 0 ? undefined : next);
          // runMember already owns failures after an Agent message exists.
          // Preparation failures belong to the sending turn, without a second Lumo reply.
          return replies.some(
            (message) => message.role === "assistant" && message.status === "error",
          )
            ? t.messages
            : t.messages.map((message) =>
                message.id === user.id
                  ? { ...message, status: "error" as const, sendError: errorText(e) }
                  : message,
              );
        })(),
      }));
    } finally {
      // Replaying an earlier turn creates a fresh native thread without the
      // later turns. Rebuild from visible history on the next regular send.
      if (
        retry &&
        get()
          .sessions.find((t) => t.id === id)
          ?.messages.some(
            (m, i, messages) =>
              m.role === "user" && i > messages.findIndex((previous) => previous.id === retry.id),
          )
      )
        patchSession(id, (t) => ({ ...t, nativeIds: {} }));
      // Keep launch/transport failures attached to this turn after later sends.
      if (get().sessions.find((t) => t.id === id)?.status === "error")
        patchSession(id, (t) => ({
          ...t,
          messages: t.messages.map((m) =>
            m.id === user.id ? { ...m, status: "error" as const } : m,
          ),
        }));
      await get()
        .save()
        .catch((e) => get().notify(errorText(e)));
      retryTurns.delete(id);
      releaseSendJob(id);
      publishPet();
      const restart = immediateRestarts.delete(id);
      const current = get().sessions.find((t) => t.id === id);
      if (restart && current?.execution && current.execution.status !== "complete")
        patchSession(id, (t) => ({
          ...t,
          execution: {
            ...t.execution!,
            status: "active",
            resumedAt: Date.now(),
          },
        }));
      if (restart) patchSession(id, (t) => ({ ...t, status: "cancelled" }));
      if (
        (restart || (current?.status === "completed" && !cancellations.has(id))) &&
        current?.queuedMessages?.length &&
        !current.queuedMessages[0].hostQueued &&
        !(nativeQueueAvailable() && current.mode === "single")
      )
        void get().sendQueued(id, current.queuedMessages[0].id);
    }
  },
  async sendQueued(sessionId, messageId, immediate = false) {
    if (queueEdits.get(sessionId) === messageId) return;
    const key = `${sessionId}/${messageId}`;
    if (pendingDeliveries.has(key)) return;
    const message = get()
      .sessions.find((t) => t.id === sessionId)
      ?.queuedMessages?.find((m) => m.id === messageId);
    if (!message) return;
    if (
      !message.hostQueued &&
      !message.teamRequested &&
      !message.queuePending &&
      nativeQueueAvailable() &&
      get().sessions.find((s) => s.id === sessionId)?.mode === "single"
    ) {
      try {
        await ensureQueueMigration(sessionId);
        if (
          get()
            .sessions.find((s) => s.id === sessionId)
            ?.queuedMessages?.find((m) => m.id === messageId)?.hostQueued
        )
          await get().sendQueued(sessionId, messageId, immediate);
      } catch (error) {
        get().notify("旧队列尚未迁移：" + errorText(error));
      }
      return;
    }
    if (message.hostQueued && nativeQueueAvailable()) {
      try {
        if (message.queuePreparing) {
          await prepareDurableQueue(sessionId, messageId);
          const updated = get()
            .sessions.find((t) => t.id === sessionId)
            ?.queuedMessages?.find((m) => m.id === messageId);
          if (!updated || updated.queuePreparing) return;
          return await get().sendQueued(sessionId, messageId, immediate);
        }
        await call("host_queue_control", {
          commandId: uid(),
          sessionId,
          action: immediate ? "send" : "resume",
          messageId,
          revision: message.queueRevision,
        });
      } catch (error) {
        get().notify(errorText(error));
      }
      return;
    }
    if (message.queuePending) return;
    if (message.teamRequested) {
      const current = get().sessions.find((t) => t.id === sessionId)!;
      if (sessionBusy(current) || current.queuedMessages?.some((m) => m.hostQueued)) return;
      get().update({
        sessions: get().sessions.map((t) =>
          t.id === sessionId
            ? {
                ...t,
                mode: "team",
                nativeIds: {},
                teamRun: undefined,
                queuedMessages: t.queuedMessages,
              }
            : t,
        ),
      });
    }
    pendingDeliveries.add(key);
    try {
      await get().send(messageBody(message), message.attachments, {
        sessionId,
        mentionIds: message.mentionIds,
        directRoleAssignment: !!message.directRoleIds?.length,
        contextIds: message.contextIds,
        commands: message.commands,
        textReferences: messageReferences(message),
        queuedMessageId: message.id,
        immediate,
      });
    } finally {
      pendingDeliveries.delete(key);
    }
  },
  removeQueued(sessionId, messageId): void | Promise<void> {
    const message = get()
      .sessions.find((t) => t.id === sessionId)
      ?.queuedMessages?.find((m) => m.id === messageId);
    if (message?.queuePending) return;
    if (
      message &&
      !message.hostQueued &&
      !message.teamRequested &&
      nativeQueueAvailable() &&
      get().sessions.find((s) => s.id === sessionId)?.mode === "single"
    )
      return ensureQueueMigration(sessionId)
        .then(() => get().removeQueued(sessionId, messageId))
        .catch((error) => get().notify(errorText(error)));
    if (message?.hostQueued && nativeQueueAvailable())
      return call<QueueEntry>("host_queue_remove", {
        commandId: uid(),
        sessionId,
        messageId,
        revision: message.queueRevision,
      })
        .then((entry) =>
          get().update({
            sessions: projectQueue(get().sessions, {
              kind: "queue.removed",
              sessionId,
              data: { entry },
            }),
          }),
        )
        .catch((error) => get().notify(errorText(error)));
    patchSession(sessionId, (t) => ({
      ...t,
      queuedMessages: t.queuedMessages?.filter((m) => m.id !== messageId),
    }));
    void get()
      .save()
      .catch((e) => get().notify(errorText(e)));
  },
  async takeQueued(sessionId, messageId) {
    const session = get().sessions.find((s) => s.id === sessionId);
    const message = session?.queuedMessages?.find((m) => m.id === messageId);
    if (message?.queuePending) return;
    if (
      nativeQueueAvailable() &&
      (message?.hostQueued || (message && session?.mode === "single" && !message.teamRequested))
    ) {
      try {
        if (!message.hostQueued) await ensureQueueMigration(sessionId);
        const entry = await call<QueueEntry>("host_queue_take", {
          commandId: uid(),
          sessionId,
          messageId,
        });
        get().update({
          sessions: projectQueue(get().sessions, {
            kind: "queue.removed",
            sessionId,
            data: { entry },
          }),
        });
        return entry.message;
      } catch (error) {
        get().notify(errorText(error));
        return;
      }
    }
    if (!message) {
      get().notify("消息已开始执行或已移除");
      return;
    }
    if (!(await get().setQueueEditing(sessionId, messageId, true))) return;
    try {
      const previous = get().sessions.find((s) => s.id === sessionId)?.queuedMessages;
      const current = previous?.find((m) => m.id === messageId);
      if (!current) throw Error("消息已开始执行或已移除");
      patchSession(sessionId, (t) => ({
        ...t,
        queuedMessages: t.queuedMessages?.filter((m) => m.id !== messageId),
      }));
      try {
        await get().save();
      } catch (error) {
        patchSession(sessionId, (t) => ({ ...t, queuedMessages: previous }));
        throw error;
      }
      return current;
    } catch (error) {
      get().notify(errorText(error));
    } finally {
      await get().setQueueEditing(sessionId, messageId, false);
    }
  },
  async reorderQueued(sessionId, messageIds) {
    try {
      let session = get().sessions.find((s) => s.id === sessionId);
      if (
        nativeQueueAvailable() &&
        session?.mode === "single" &&
        session.queuedMessages?.some((m) => !m.hostQueued)
      ) {
        await ensureQueueMigration(sessionId);
        session = get().sessions.find((s) => s.id === sessionId);
      }
      const queued = session?.queuedMessages || [];
      if (
        messageIds.length !== queued.length ||
        new Set(messageIds).size !== queued.length ||
        messageIds.some((id) => !queued.some((m) => m.id === id))
      )
        throw Error("队列已变化，请重新排序");
      if (queued.some((m) => m.hostQueued) && nativeQueueAvailable()) {
        const entries = await call<QueueEntry[]>("host_queue_reorder", {
          commandId: uid(),
          sessionId,
          order: messageIds.map((messageId) => ({
            messageId,
            revision: queued.find((m) => m.id === messageId)!.queueRevision,
          })),
        });
        let sessions = get().sessions;
        for (const entry of entries)
          sessions = projectQueue(sessions, { kind: "queue.updated", sessionId, data: { entry } });
        get().update({ sessions });
      } else {
        patchSession(sessionId, (t) => ({
          ...t,
          queuedMessages: messageIds.map((id) => t.queuedMessages!.find((m) => m.id === id)!),
        }));
        await get().save();
      }
    } catch (error) {
      get().notify(errorText(error));
    }
  },
  editQueued(sessionId, messageId, text, base): boolean | Promise<boolean> {
    const session = get().sessions.find((t) => t.id === sessionId);
    const message = base?.message ?? session?.queuedMessages?.find((m) => m.id === messageId);
    if (!session || !message) {
      get().notify("消息已开始执行或已移除，无法修改");
      return false;
    }
    if (!text.trim() && !message.attachments?.length) return false;
    if (!message.hostQueued && nativeQueueAvailable() && session?.mode === "single")
      return ensureQueueMigration(sessionId)
        .then(() => get().editQueued(sessionId, messageId, text))
        .catch((error) => {
          get().notify(errorText(error));
          return false;
        });
    if (message.hostQueued && nativeQueueAvailable())
      return (async () => {
        try {
          const user = {
            ...message,
            blocks: [
              { id: uid(), type: "text" as const, text },
              ...message.blocks.filter((block) => block.textReference),
            ],
          };
          const prepared = await runtime.prepareMember(
            sessionId,
            session.agentId,
            session.profileId,
            undefined,
            undefined,
            false,
            user,
          );
          const previous = get().sessions.find((t) => t.id === sessionId)?.messages || [];
          const predecessor = message.queuePreparing
            ? message.queuePreparation?.predecessor
            : [...previous]
                .reverse()
                .find(
                  (m) =>
                    m.runId &&
                    !m.segmentClosed &&
                    ["thinking", "approval"].includes(m.status || ""),
                )?.runId;
          const entry = await call<QueueEntry>("host_queue_edit", {
            commandId: uid(),
            sessionId,
            messageId,
            revision: base?.revision ?? message.queueRevision,
            contentVersion: base?.contentVersion,
            text,
            spec: {
              request: prepared.request,
              assistant: prepared.message,
              resumePrompt: prepared.resumePrompt,
              contextRuns: prepared.contextRuns,
              predecessor,
              immediate: message.queuePreparing ? message.queuePreparation?.immediate : undefined,
              allowFailure: message.queuePreparing
                ? message.queuePreparation?.immediate
                : undefined,
            },
          });
          get().update({
            sessions: projectQueue(get().sessions, {
              kind: "queue.updated",
              sessionId,
              data: { entry },
            }),
          });
          return true;
        } catch (error) {
          if (base) throw error;
          get().notify(errorText(error));
          return false;
        }
      })();
    patchSession(sessionId, (t) => ({
      ...t,
      queuedMessages: t.queuedMessages?.map((m) =>
        m.id === messageId
          ? {
              ...m,
              blocks: [
                { id: uid(), type: "text" as const, text },
                ...m.blocks.filter((block) => block.textReference),
              ],
            }
          : m,
      ),
    }));
    void get()
      .save()
      .catch((e) => get().notify(errorText(e)));
    return true;
  },
  setQueueEditing(sessionId, messageId, editing): boolean | Promise<boolean> {
    const message = get()
      .sessions.find((t) => t.id === sessionId)
      ?.queuedMessages?.find((m) => m.id === messageId);
    if (
      editing &&
      message &&
      !message.hostQueued &&
      !message.teamRequested &&
      !message.queuePending &&
      nativeQueueAvailable() &&
      get().sessions.find((s) => s.id === sessionId)?.mode === "single"
    )
      return ensureQueueMigration(sessionId)
        .then(() => get().setQueueEditing(sessionId, messageId, true))
        .catch((error) => {
          get().notify(errorText(error));
          return false;
        });
    if (
      (message?.hostQueued || queueLeases.has(sessionId + "/" + messageId)) &&
      nativeQueueAvailable()
    )
      return (async () => {
        const key = sessionId + "/" + messageId,
          previous = queueLeases.get(key);
        if (!editing) {
          if (previous) {
            clearInterval(previous.timer);
            queueLeases.delete(key);
            queueEdits.delete(sessionId);
            await call("host_queue_lease", {
              sessionId,
              messageId,
              owner: previous.owner,
              editing: false,
            }).catch(() => {});
          }
          return true;
        }
        const owner = previous?.owner || uid();
        try {
          await call("host_queue_lease", {
            sessionId,
            messageId,
            owner,
            editing: true,
          });
          queueEdits.set(sessionId, messageId);
          if (!previous)
            queueLeases.set(key, {
              owner,
              timer: setInterval(() => {
                void call("host_queue_lease", {
                  sessionId,
                  messageId,
                  owner,
                  editing: true,
                }).catch((error) => {
                  const current = queueLeases.get(key);
                  if (current?.owner === owner) {
                    clearInterval(current.timer);
                    queueLeases.delete(key);
                    if (queueEdits.get(sessionId) === messageId) queueEdits.delete(sessionId);
                  }
                  get().notify(errorText(error));
                });
              }, 30000),
            });
          return true;
        } catch (error) {
          get().notify(errorText(error));
          return false;
        }
      })();
    if (editing) {
      queueEdits.set(sessionId, messageId);
      return true;
    }
    if (queueEdits.get(sessionId) !== messageId) return true;
    queueEdits.delete(sessionId);
    const session = get().sessions.find((t) => t.id === sessionId);
    if (
      session?.status === "completed" &&
      !sendJobs.has(sessionId) &&
      !cancellations.has(sessionId) &&
      session.queuedMessages?.length &&
      !session.queuedMessages[0].hostQueued &&
      !(nativeQueueAvailable() && session.mode === "single")
    )
      void get().sendQueued(sessionId, session.queuedMessages[0].id);
    return true;
  },
  async stop(sessionId) {
    const s = get();
    const session = s.sessions.find((t) => t.id === (sessionId || s.activeSession));
    if (!session) return;
    if (!session.execution && session.teamRun?.status !== "active" && sessionBusy(session))
      cancellations.add(session.id);
    if (await stopWorkflowCapture(session.id)) return;
    if (runtime.workflowJobs.has(session.id)) {
      cancellations.add(session.id);
      runtime.cancelWorkflowQuestion(session.id);
      await Promise.all(
        session.messages
          .filter(
            (message) => message.runId && ["thinking", "approval"].includes(message.status || ""),
          )
          .map((message) =>
            call("stop_agent", { runId: message.runId }).catch((error) =>
              s.notify(errorText(error)),
            ),
          ),
      );
      return;
    }
    const { deviceCoordinator } = await import("./devices");
    await Promise.all(
      deviceCoordinator.runs
        .filter((run) => run.origin?.sessionId === session.id)
        .flatMap((run) => run.tasks)
        .filter((task) => task.sessionId && !["completed", "error"].includes(task.status))
        .map((task) =>
          deviceCoordinator.stop(task.id).catch((error) => s.notify(errorText(error))),
        ),
    );
    if (session.execution?.status === "active") {
      await get().controlExecution(session.id, "pause");
      return;
    }
    if (session.teamRun?.status === "active") {
      await get().controlTeam(session.id, "pause");
      return;
    }
    const current = get().sessions.find((item) => item.id === session.id);
    if (!current || !sessionBusy(current) || current.status !== session.status) return;
    const liveRuns = (value: Session) =>
      value.messages.filter(
        (message) =>
          message.runId &&
          !message.segmentClosed &&
          ["thinking", "approval"].includes(message.status || ""),
      );
    const requested = liveRuns(session);
    const targets = liveRuns(current).filter((message) =>
      requested.some((item) => item.runId === message.runId),
    );
    if (requested.length && !targets.length) return;
    cancellations.add(session.id);
    const queuedRun = targets.at(-1)?.runId;
    if (
      nativeQueueAvailable() &&
      queuedRun &&
      current.queuedMessages?.some((message) => message.hostQueued)
    )
      await call("host_queue_control", {
        commandId: uid(),
        sessionId: session.id,
        action: "pause",
        messageId: queuedRun,
      }).catch((error) => s.notify(errorText(error)));
    for (const message of targets)
      await call("stop_agent", { runId: message.runId }).catch((error) =>
        s.notify(errorText(error)),
      );
    patchSession(session.id, (latest) => {
      const stillRunning = liveRuns(latest);
      if (
        !sessionBusy(latest) ||
        stillRunning.some((message) => !targets.some((item) => item.runId === message.runId))
      )
        return latest;
      return { ...latest, status: "cancelled" };
    });
  },
  async controlTeam(sessionId, action) {
    const session = get().sessions.find((t) => t.id === sessionId);
    if (session?.mode !== "team" || !session.teamRun) return;
    if (session.teamRun.hostManaged) {
      try {
        await controlHostTeam(sessionId, session.teamRun.id, action);
      } catch (error) {
        get().notify(errorText(error));
      }
      publishPet();
      return;
    }
    if (session.execution && session.execution.status !== "complete") {
      await get().controlExecution(sessionId, action);
      return;
    }
    if (action === "pause") {
      cancellations.add(sessionId);
      patchSession(sessionId, (t) => ({
        ...t,
        status: "cancelled",
        teamRun: t.teamRun && {
          ...t.teamRun,
          status: "paused",
          detail: "协作已暂停，已完成的工作会保留。",
        },
      }));
      await cancelTeamMembers(sessionId, session.teamRun.id);
      await teamJobs.get(sessionId);
    } else {
      await resumeTeam(sessionId);
    }
    await get().save();
    publishPet();
  },
  async controlExecution(sessionId, action) {
    const session = get().sessions.find((t) => t.id === sessionId);
    if (!session?.execution) return;
    if (session.mode === "team" && session.teamRun?.hostManaged) {
      const view = await call<TeamView>("host_team_control", {
        commandId: uid(),
        id: session.teamRun.id,
        sessionId,
        action,
      });
      get().update({
        sessions: projectTeam(get().sessions, {
          kind: "team.state",
          sessionId,
          data: view as unknown as Record<string, unknown>,
        }),
      });
      await get().save();
      publishPet();
      return;
    }
    if (session.execution.hostManaged) {
      try {
        const view = await call<ExecutionView>("host_execution_control", {
          commandId: uid(),
          id: session.execution.id,
          sessionId,
          action,
        });
        get().update({
          sessions: projectExecution(get().sessions, {
            kind: "execution.state",
            sessionId,
            data: view as unknown as Record<string, unknown>,
          }),
        });
        await get().save();
        publishPet();
      } catch (error) {
        get().notify(errorText(error));
      }
      return;
    }
    if (action === "resume") {
      cancellations.delete(sessionId);
      patchSession(sessionId, (t) => ({
        ...t,
        execution: {
          ...t.execution!,
          id: uid(),
          origin: "user",
          status: "active",
          resumedAt: Date.now(),
          nextRun: undefined,
          detail: undefined,
        },
      }));
      await get().tickExecutions();
      return;
    }
    cancellations.add(sessionId);
    patchSession(sessionId, (t) => ({
      ...t,
      execution: action === "clear" ? undefined : pausedExecution(t.execution!),
      nativeIds: action === "clear" && t.execution?.native ? {} : t.nativeIds,
    }));
    if (session.teamRun?.status === "active") {
      patchSession(sessionId, (t) => ({
        ...t,
        teamRun: t.teamRun && { ...t.teamRun, status: "paused" },
      }));
      await cancelTeamMembers(sessionId, session.teamRun.id);
      await teamJobs.get(sessionId);
    }
    for (const message of session.messages.filter(
      (m) => m.runId && ["thinking", "approval"].includes(m.status || ""),
    )) {
      if (session.execution.native)
        await call("control_agent_goal", {
          runId: message.runId,
          action,
        }).catch((e) => get().notify(errorText(e)));
      await call("stop_agent", { runId: message.runId }).catch((e) => get().notify(errorText(e)));
    }
    patchSession(sessionId, (t) => ({ ...t, status: "cancelled" }));
    await get().save();
    publishPet();
  },
  async tickExecutions() {
    for (const session of get().sessions) {
      if (
        session.queuedMessages?.[0]?.teamRequested &&
        !sessionBusy(session) &&
        !sendJobs.has(session.id)
      ) {
        void get().sendQueued(session.id, session.queuedMessages[0].id);
        continue;
      }
      const task = session.execution;
      if (
        !task ||
        task.hostManaged ||
        task.status !== "active" ||
        ["thinking", "approval"].includes(session.status) ||
        executionJobs.has(session.id) ||
        (task.nextRun && task.nextRun > Date.now())
      )
        continue;
      void runExecution(session.id).catch((e) => {
        patchSession(session.id, (t) => ({
          ...t,
          status: "error",
          execution: t.execution
            ? { ...pausedExecution(t.execution, "error"), detail: errorText(e) }
            : undefined,
        }));
        get().notify(errorText(e));
      });
    }
  },
  async approve(message, allow, answer, allowScreenCaptureForRun) {
    if (!message.approval || !message.runId) return;
    const approvalId = message.approval.id;
    await call("respond_approval", {
      runId: message.runId,
      id: approvalId,
      allow,
      answer,
      allowScreenCaptureForRun,
    });
    const owner = get().sessions.find((session) =>
      session.messages.some((item) => item.id === message.id),
    );
    if (!owner) return;
    patchSession(owner.id, (session) => {
      const messages = session.messages.map((item) =>
        item.id === message.id && item.approval?.id === approvalId
          ? { ...item, approval: undefined, status: "thinking" as const }
          : item,
      );
      const status =
        session.status === "approval" && !messages.some((item) => item.approval)
          ? "thinking"
          : session.status;
      return { ...session, messages, status };
    });
  },
  async installPlugin() {
    try {
      const directory = await chooseDirectory("选择插件目录（含 lumo.plugin.json）");
      if (!directory) return;
      const plugin = await call<Plugin>("install_plugin", { directory });
      get().update({
        plugins: [
          ...get().plugins.filter((p) => p.id !== plugin.id),
          preservePluginSettings(
            get().plugins.find((p) => p.id === plugin.id),
            plugin,
          ),
        ],
      });
      get().notify("插件已导入。检查权限后启用，即可加载界面和逻辑。");
      return plugin;
    } catch (e) {
      get().notify(errorText(e));
    }
  },
}));

if (import.meta.hot) {
  // Re-evaluation can happen before React refresh releases the previous
  // importers. Keep one writer and drain its last IPC before loading again.
  previousHubShutdown = import.meta.hot.data.disposeHub?.();
  import.meta.hot.data.disposeHub = disposeHub;
  import.meta.hot.dispose(() => {
    void disposeHub();
  });
}
