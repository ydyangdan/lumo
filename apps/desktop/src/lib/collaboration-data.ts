import type { CoordinationRun } from "@lumo/protocol/coordination";
import type { Role, Session } from "./types";
import { visibleTeamText } from "./team-control";

export interface CollaborationAttempt {
  id: string;
  taskId: string;
  roleId?: string;
  deviceId: string;
  deviceName: string;
  workspaceId?: string;
  cwd?: string;
  branch?: string;
  baseRevision?: string;
  sessionId?: string;
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  roleVersion?: number;
  status: string;
  acceptanceStatus?: string;
  stopStatus?: string;
  startedAt?: number;
  endedAt?: number;
  sourceAttemptId?: string;
}
export interface CollaborationDevice {
  id: string;
  name: string;
  status: string;
  workspaceId?: string;
  workspaceName?: string;
  projectPath?: string;
  enabled?: boolean;
  agentNames?: string[];
}
export interface NativeCollaboration {
  summary?: {
    canPrepareIntegration: boolean;
    prepareBlockedReason?: string;
    canFinalize: boolean;
    finalizeBlockedReason?: string;
    targetChecked: boolean;
  };
  policy: string;
  sourceRoot: string;
  baseCommit?: string;
  repositoryId?: string;
  attempts: {
    attemptId: string;
    taskId: string;
    roleId: string;
    sourceAttemptId?: string;
    deviceId: string;
    workingDirectory: string;
    workcopyId: string;
    inputCommit?: string;
    inputManifestIds: string[];
    contextSources: string[];
    state: string;
    resultStatus?: string;
    createdAt: number;
    finishedAt?: number;
  }[];
  manifests: {
    id: string;
    taskId: string;
    attemptId: string;
    workcopyId: string;
    inputCommit: string;
    commit: string;
    tree: string;
    files: { path: string; objectId?: string; mode?: string }[];
    succeeded: boolean;
    checkpoint: boolean;
    createdAt: number;
  }[];
  imports?: {
    id: string;
    taskId: string;
    source: {
      deviceId: string;
      workflowId: string;
      taskId: string;
      attemptId: string;
      sessionId: string;
      localTaskId: string;
      localAttemptId: string;
      deviceTaskId?: string;
    };
    manifest: NativeCollaboration["manifests"][number];
    importedAt: number;
    workingDirectory: string;
  }[];
  integration?: {
    id: string;
    manifestIds: string[];
    baseCommit: string;
    commit: string;
    tree: string;
    workingDirectory: string;
    state: string;
    finalizedAt?: number;
  };
}
export interface CollaborationProjectionContext {
  devices?: CollaborationDevice[];
  deviceRuns?: CoordinationRun[];
  workspaceName?: string;
  projectPath?: string;
}

/** Public, session-scoped projection. Never export role prompts, credentials or
 * unrelated device conversations to a read-only plugin. */
export function executionProjection(
  session: Session,
  roles: Role[],
  context: CollaborationProjectionContext = {},
) {
  const native = session.teamRun?.collaboration;
  const attempts: CollaborationAttempt[] = (native?.attempts || []).map((attempt) => {
    const message = session.messages.find((m) => m.runId === attempt.attemptId);
    return {
      id: attempt.attemptId,
      taskId: attempt.taskId,
      roleId: attempt.roleId,
      deviceId: "local",
      deviceName: "本机",
      workspaceId: session.workspaceId,
      cwd: attempt.workingDirectory,
      baseRevision: attempt.inputCommit,
      sessionId: session.id,
      status: attempt.resultStatus || (attempt.state === "prepared" ? "running" : attempt.state),
      acceptanceStatus: "accepted",
      startedAt: attempt.createdAt,
      endedAt: attempt.finishedAt,
      sourceAttemptId: attempt.sourceAttemptId,
      agentId: message?.agentId,
      model: message?.agentConfiguration?.model,
      reasoningEffort: message?.agentConfiguration?.reasoningEffort,
      roleVersion: message?.roleExecution?.configurationVersion,
    };
  });
  // Older local runs still have real message/run identities, but no evidence
  // of isolation or a baseline. Keep those fields unknown.
  for (const message of session.messages) {
    if (!message.teamTaskId || !message.runId || attempts.some((a) => a.id === message.runId))
      continue;
    if (message.teamRunId !== session.teamRun?.id) continue;
    attempts.push({
      id: message.runId,
      taskId: message.teamTaskId,
      roleId: message.roleId,
      deviceId: "local",
      deviceName: "本机",
      workspaceId: session.workspaceId,
      cwd: context.projectPath,
      sessionId: session.id,
      status: message.status || "unknown",
      acceptanceStatus: "accepted",
      startedAt: message.time,
      endedAt: message.finishedAt,
      agentId: message.agentId,
      model: message.agentConfiguration?.model,
      reasoningEffort: message.agentConfiguration?.reasoningEffort,
      roleVersion: message.roleExecution?.configurationVersion,
    });
  }
  const runs = (context.deviceRuns || []).filter((r) => r.origin?.sessionId === session.id);
  const remoteTasks = runs.flatMap((run) =>
    run.tasks.map((task) => {
      const message = session.messages.find((m) => m.deviceExecution?.taskId === task.id);
      const roleId = task.execution?.roleId || `device:${task.deviceId}`;
      attempts.push({
        id: task.id,
        taskId: task.id,
        roleId,
        deviceId: task.deviceId,
        deviceName: task.deviceName,
        workspaceId: task.workspaceId,
        sessionId: task.sessionId,
        agentId: task.agentId,
        status: task.status,
        acceptanceStatus:
          task.status === "dispatching"
            ? "dispatching"
            : task.status === "uncertain"
              ? "uncertain"
              : "accepted",
        stopStatus: task.stopStatus,
        sourceAttemptId: task.execution?.sourceAttemptId,
        roleVersion: session.messages.find((m) => m.runId === task.execution?.sourceAttemptId)
          ?.roleExecution?.configurationVersion,
        startedAt: run.created,
        endedAt: message?.finishedAt,
      });
      return {
        id: task.id,
        roleId,
        title:
          task.instruction
            .split("\n")
            .find((line) => line.trim())
            ?.slice(0, 100) || "远端任务",
        instruction: task.instruction,
        phase: "work",
        status:
          task.status === "completed"
            ? "completed"
            : task.status === "error"
              ? "error"
              : task.status === "dispatching"
                ? "pending"
                : "running",
        waitingReason:
          task.status === "uncertain"
            ? "派发结果待核对，尚未重复执行"
            : task.status === "approval"
              ? "等待执行电脑审批"
              : undefined,
        dependsOn: [],
        handoffFrom: [],
        messageId: message?.id,
        attemptId: task.id,
        deviceId: task.deviceId,
        deviceName: task.deviceName,
      };
    }),
  );
  const deviceIds = new Set(attempts.map((a) => a.deviceId));
  const devices: CollaborationDevice[] = (context.devices || []).filter(
    (d) => d.enabled || deviceIds.has(d.id),
  );
  if (deviceIds.has("local") || session.teamRun)
    devices.unshift({
      id: "local",
      name: "本机",
      status: "connected",
      workspaceId: session.workspaceId,
      workspaceName: context.workspaceName,
      projectPath: context.projectPath,
      enabled: true,
    });
  for (const attempt of attempts)
    if (!devices.some((d) => d.id === attempt.deviceId))
      devices.push({
        id: attempt.deviceId,
        name: attempt.deviceName,
        status: "unknown",
        workspaceId: attempt.workspaceId,
      });
  const remoteRoles = [...new Set(remoteTasks.map((t) => t.roleId))]
    .filter((id) => !roles.some((r) => r.id === id))
    .map((id) => {
      const task = remoteTasks.find((t) => t.roleId === id)!;
      return { id, name: task.deviceName, color: "#747474" };
    });
  const actionRequests = session.messages
    .filter((m) => m.status === "approval" && (!m.teamRunId || m.teamRunId === session.teamRun?.id))
    .map((m) => ({
      id: `approval:${m.id}`,
      kind: "approval",
      title: `${m.name} 等待确认`,
      taskId: m.teamTaskId || m.deviceExecution?.taskId,
      attemptId: m.runId || m.deviceExecution?.taskId,
      deviceId: m.deviceExecution?.deviceId || "local",
      status: "pending",
      messageId: m.id,
    }));
  for (const attempt of attempts.filter(
    (a) => a.acceptanceStatus === "uncertain" || a.stopStatus === "uncertain",
  ))
    actionRequests.push({
      id: `reconcile:${attempt.id}`,
      kind: "reconcile",
      title: `${attempt.deviceName} 的执行状态待核对`,
      taskId: attempt.taskId,
      attemptId: attempt.id,
      deviceId: attempt.deviceId,
      status: "pending",
      messageId: "",
    });
  const interaction = session.teamRun?.governance?.interaction;
  if (interaction)
    actionRequests.push({
      id: interaction.id,
      kind: "question",
      title: "协作需要你确认",
      taskId: undefined,
      attemptId: undefined,
      deviceId: "local",
      status: "pending",
      messageId: "",
    });
  const handoffs = (session.teamRun?.tasks || [])
    .filter((t) => t.status === "completed")
    .map((task) => {
      const message = session.messages.find((m) => m.id === task.messageId);
      const manifest = native?.manifests.filter((m) => m.taskId === task.id && m.succeeded).at(-1);
      const outcome = session.teamRun?.context?.outcomes
        ?.filter((item) => item.taskId === task.id && item.succeeded && !item.checkpoint)
        .at(-1);
      return {
        id: outcome?.id || `task-result:${task.id}`,
        title: task.title,
        summary:
          visibleTeamText(
            message?.blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n") || "",
          ).slice(0, 2400) || "查看任务公开结果",
        taskId: task.id,
        fromRoleId: task.roleId,
        attemptId: attempts.filter((a) => a.taskId === task.id).at(-1)?.id,
        artifactVersion: manifest?.commit,
        at: message?.finishedAt,
        toTaskIds:
          session.teamRun?.tasks.filter((t) => t.handoffFrom?.includes(task.id)).map((t) => t.id) ||
          [],
        providedToTaskIds:
          session.teamRun?.tasks
            .filter((t) => outcome && t.contextSources?.includes(outcome.id))
            .map((t) => t.id) || [],
      };
    });
  return {
    attempts,
    devices,
    remoteTasks,
    remoteRoles,
    actionRequests,
    handoffs,
    manifests: [
      ...(native?.manifests || []),
      ...(native?.imports || []).map((item) => ({
        ...item.manifest,
        id: item.manifest.id,
        importId: item.id,
        taskId: item.source.deviceTaskId || item.taskId,
        attemptId: item.source.deviceTaskId || item.source.attemptId,
      })),
    ],
    integration: native?.integration,
  };
}
