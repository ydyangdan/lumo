import type { ProjectDefinition } from "@lumo/protocol/projects";
import type * as NativeWire from "@lumo/protocol/native-wire";
import type { ToolBlock as ProtocolToolBlock } from "@lumo/protocol/activity";
import type { LumoPluginSource } from "@lumo/protocol/lumo";
export type Page =
  | "workbench"
  | "team"
  | "agents"
  | "models"
  | "resources"
  | "plugins"
  | "plugin"
  | "settings"
  | "tools"
  | "schedules"
  | "inbox";
export type Status = "idle" | "thinking" | "approval" | "completed" | "error" | "cancelled";
export type Protocol = "codex" | "claude" | "acp" | "zcode" | "a2a";
export interface Agent extends Omit<NativeWire.Agent, "protocol" | "env"> {
  env: Record<string, string>;
  protocol: Protocol;
  color: string;
  description: string;
  avatar?: string;
}
export interface Detection {
  desktopBundle?: boolean;
  readiness?: "ready" | "login_required" | "unknown" | "unavailable";
  detail?: string;
  id: string;
  installed: boolean;
  path?: string;
  version?: string;
}
export interface ProviderInstance {
  id: string;
  agentId: string;
  name: string;
  createdAt: number;
}
export interface AgentModel {
  id: string;
  name: string;
  description?: string;
  isDefault?: boolean;
  defaultSource?: string;
  supportedReasoningEfforts?: import("@lumo/protocol/reasoning-effort").ReasoningEffort[];
  defaultReasoningEffort?: string;
}
export interface TaskExecution {
  hostManaged?: boolean;
  id: string;
  kind: "goal" | "loop";
  objective: string;
  status: "active" | "paused" | "blocked" | "complete" | "error";
  createdAt: number;
  elapsedMs: number;
  resumedAt?: number;
  iterations: number;
  intervalMs?: number;
  nextRun?: number;
  tokenBudget?: number;
  tokensUsed?: number;
  native?: boolean;
  origin?: "user" | "automatic";
  detail?: string;
}
export interface Profile extends Omit<NativeWire.Profile, "protocol" | "hasKey"> {
  protocol: "auto" | "responses" | "anthropic" | "openai";
  hasKey: boolean;
}
export interface Workspace extends ProjectDefinition {
  pinnedAt?: number;
  hidden?: boolean;
}
export interface Role {
  /** Version of the role definition used by newly prepared executions. */
  configurationVersion?: number;
  automaticPaused?: boolean;
  archivedAt?: number;
  /** Remote subtask policy; local host execution is not relocated by this setting. */
  execution?: {
    allowedDeviceIds?: string[];
    preferredDeviceId?: string;
  };
  nativeModel?: string;
  reasoningEffort?: string;
  providerInstanceId?: string;
  id: string;
  name: string;
  agentId: string;
  profileId: string;
  identity: string;
  mentionIds?: string[];
  color: string;
  avatar?: string;
}
export interface TeamTask {
  stage?: string;
  id: string;
  title: string;
  instruction: string;
  roleId: string;
  dependsOn: string[];
  dependencyCount?: number;
  handoffFrom?: string[];
  handoffCount?: number;
  waitingReason?: string;
  contextSources?: string[];
  access: "read" | "write";
  paths: string[];
  phase: "plan" | "work" | "review" | "coordinate" | "deliver";
  status: "pending" | "running" | "completed" | "error" | "cancelled" | "superseded";
  messageId?: string;
}
export type TeamConcurrency =
  { mode: "auto" } | { mode: "unlimited" } | { mode: "custom"; limit: number };
export interface TeamRun {
  concurrency?: TeamConcurrency;
  collaboration?: import("./collaboration-data").NativeCollaboration;
  selectionMode?: "auto";
  availableRoleIds?: string[];
  context?: {
    policy: string;
    records: number;
    outcomes?: {
      id: string;
      taskId: string;
      roleId: string;
      checkpoint: boolean;
      succeeded: boolean;
    }[];
  };
  memberIds?: string[];
  governance?: {
    kind: string;
    reviewerId: string;
    reason: string;
    complexity?: "simple" | "standard" | "complex";
    brief?: string;
    interaction?: TeamInteraction | null;
    artifacts: {
      path: string;
      title: string;
      summary: string;
      taskId: string;
      roleId: string;
      attemptId?: string;
      manifestId?: string;
      version?: string;
      workingDirectory?: string;
    }[];
    finalArtifacts: string[];
  };
  timeline?: import("./team-events").TeamFrame[];
  review?: {
    snapshot: string;
    verdict: string;
    evidence: string[];
    checks?: { requirementId: string; passed: boolean; evidence: string }[];
  };
  requirements?: { id: string; description: string; taskIds: string[] }[];
  reworkRounds?: number;
  maxReworkRounds?: number;
  hostManaged?: boolean;
  hostRevision?: number;
  id: string;
  userMessageId: string;
  coordinatorId: string;
  status: "active" | "paused" | "waiting" | "complete" | "error";
  tasks: TeamTask[];
  directed?: boolean;
  revision?: number;
  detail?: string;
}
export interface TeamInteraction {
  id: string;
  kind: "question" | "add_role" | "create_role";
  question: string;
  options: string[];
  roleIds: string[];
  draft?: { name: string; identity: string };
  requestedBy: string;
}
export interface ToolBlock {
  textReference?: Omit<import("./text-references").TextReference, "id" | "text">;
  textSource?: string;
  textBytes?: number;
  titleSource?: string;
  id: string;
  type: "text" | "thought" | "tool" | "plan" | "log";
  text: string;
  title?: string;
  status?: string;
  phase?: ProtocolToolBlock["phase"];
}
export interface Approval {
  id: string;
  title: string;
  input: unknown;
  question: boolean;
}
export type PermissionMode = NativeWire.PermissionMode;
export interface SendOptions {
  textReferences?: import("./text-references").TextReference[];
  editMessageId?: string;
  retryMessageId?: string;
  immediate?: boolean;
  queuedMessageId?: string;
  clientMessageId?: string;
  onAccepted?: () => void;
  commands?: import("./commands").AgentCommand[];
  sessionId?: string;
  mentionIds?: string[];
  contextIds?: string[];
}
export interface ScheduledTask {
  exclusions?: import("@lumo/protocol/schedule-exclusions").ScheduleExclusion[];
  outputTarget?: "result" | "task-inbox";
  createdAt?: number;
  createdBySessionId?: string;
  updatedAt?: number;
  notificationChannelIds?: string[];
  nativeModel?: string;
  reasoningEffort?: string;
  mentionIds?: string[];
  commands?: import("./commands").AgentCommand[];
  id: string;
  name: string;
  prompt: string;
  agentId: string;
  profileId: string;
  workspaceId: string;
  permissionMode: PermissionMode;
  frequency: "once" | "daily" | "weekdays" | "weekly" | "monthly" | "interval";
  weekdays?: number[];
  monthDay?: number;
  time: string;
  intervalMinutes: number;
  nextRun: number;
  enabled: boolean;
  lastTriggeredAt?: number;
  runs: {
    notification?: import("./notifications").ScheduleNotification;
    id: string;
    sessionId: string;
    started: number;
    status: Status;
    permissionMode?: PermissionMode;
    dispatchState?: "not-started" | "unknown";
    resolution?: {
      source: "execution" | "command" | "dispatch-seal";
      id: string;
      state: string;
      revision?: number;
      at?: number;
    };
    detail?: string;
    result?: {
      text: string;
      finishedAt?: number;
      files: { path: string; name: string; extension: string }[];
    };
  }[];
}
export interface Message {
  lumoContext?: boolean;
  lumoReplyTo?: string;
  lumoRelatedMessageId?: string;
  lumoProgress?: boolean;
  lumoWorkIds?: string[];
  pluginPush?: LumoPluginSource & {
    idempotencyKey?: string;
    workspaceIds?: string[];
  };
  roleExecution?: {
    configurationVersion: number;
    allowedDeviceIds?: string[];
    preferredDeviceId?: string;
  };
  workflowArtifact?: { id: string; name: string; updated: boolean };
  workflowAuthoring?: {
    request: string;
    targetId?: string;
    history: { role: "user" | "assistant"; content: string }[];
  };
  queuePending?: boolean;
  queuePreparing?: boolean;
  queuePreparation?: { predecessor?: string; immediate?: boolean };
  teamRequested?: boolean;
  guidanceObjective?: string;
  deviceExecution?: {
    deviceId: string;
    deviceName: string;
    taskId: string;
    sessionId?: string;
    runId: string;
    userMessageId: string;
  };
  retryOf?: string;
  hostQueued?: boolean;
  queueRevision?: number;
  queueOrdinal?: number;
  providerInstanceId?: string;
  fileChanges?: {
    path: string;
    status: string;
    additions?: number;
    deletions?: number;
  }[];
  fileChangeCount?: number;
  id: string;
  sendError?: string;
  role: "user" | "assistant" | "system";
  name: string;
  agentId?: string;
  roleId?: string;
  avatar?: string;
  runId?: string;
  blocks: ToolBlock[];
  status?: Status;
  time: number;
  approval?: Approval;
  attachments?: Attachment[];
  finishedAt?: number;
  agentReadyAt?: number;
  agentFirstOutputAt?: number;
  agentLastOutputAt?: number;
  agentHealth?: { state: string; detail: string; at: number; idleMs: number };
  agentConfiguration?: { model?: string; provider?: string; reasoningEffort?: string };
  /** Public text or tool progress; hidden scheduling output is tracked separately. */
  agentVisibleProgressAt?: number;
  segmentClosed?: boolean;
  nativeKey?: string;
  profileId?: string;
  executionId?: string;
  executionKind?: "goal" | "loop";
  teamRunId?: string;
  teamTaskId?: string;
  teamTaskTitle?: string;
  mentionNames?: string[];
  mentionIds?: string[];
  sessionAssignment?: {
    sourceSessionId: string;
    sessionIds: string[];
    sourceRunId?: string | null;
    sessionNames?: Record<string, string>;
  };
  contextIds?: string[];
  commands?: import("./commands").AgentCommand[];
}
export interface Attachment extends Omit<NativeWire.Attachment, "preview"> {
  preview?: string;
}
export interface Session {
  projectResourceDirectories?: { id: string; name: string; path: string }[];
  projectRevision?: number;
  lumoDelegation?: {
    parentSessionId: string;
    sourceRunId: string;
    sourceMessageId?: string;
    kind: "task" | "session";
    roleId?: string;
    reason?: string;
    teamId?: string;
  };
  kind?: "lumo";
  remoteCreationId?: string;
  historyImport?: {
    key: string;
    revision: string;
    agentId: string;
    source: string;
    sourceSessionId: string;
    sourceDirectory: string;
    importedAt: number;
  };
  roleContext?: { signature: string; fromMessage: number };
  collaborationView?: "full" | "summary";
  inboxId?: string;
  workflowInProgress?: string;
  removedDeviceTaskIds?: string[];
  deviceTargets?: { deviceId: string; workspaceId: string; agentId: string }[];
  channelTask?: import("./channel-tasks").ChannelTask;
  deviceTask?: {
    commandId?: string;
    attemptId?: string;
    contextSnapshot?: import("@lumo/protocol/context-sharing").ContextSnapshot;
    contextProjection?: import("@lumo/protocol/context-sharing").ContextProjection;
    contextEvents?: import("@lumo/protocol/context-sharing").ContextRuntimeEvent[];
    execution?: import("@lumo/protocol/coordination").DeviceAssignment["execution"];
    origin?: import("@lumo/protocol/coordination").DeviceTaskOrigin;
    id: string;
    text: string;
    agentId: string;
    workspaceId: string;
    error?: string;
  };
  /** Legacy code-hosting association, read by the Git workspace migration. */
  forge?: { repositoryUrl: string; number: number; title: string; webUrl: string };
  checkpointRestore?: {
    restoreId: string;
    sessionId: string;
    runId: string;
    bootstrapTranscript?: boolean;
    prefixMessages?: number;
  };
  queueVersions?: Record<string, number>;
  queueStateSequence?: number;
  queuePaused?: boolean;
  queueDetail?: string;
  providerInstanceId?: string;
  id: string;
  pinnedAt?: number;
  archivedAt?: number;
  renamed?: boolean;
  titleStatus?: "pending" | "generated";
  forkedFrom?: string;
  workspaceId: string;
  workspaceIds?: string[];
  projectDirectories?: { id: string; name: string; path: string }[];
  directory?: string;
  filePath?: string;
  scheduleId?: string;
  name: string;
  agentId: string;
  profileId: string;
  nativeModel?: string;
  reasoningEffort?: string;
  execution?: TaskExecution;
  mode: "single" | "team";
  roleIds: string[];
  teamConcurrency?: TeamConcurrency;
  teamRun?: TeamRun;
  teamVersions?: Record<string, number>;
  teamStateSequence?: number;
  status: Status;
  messages: Message[];
  queuedMessages?: Message[];
  nativeIds: Record<string, string>;
  nativeContextInvalidated?: { commandId: string };
  created: number;
  permissionMode?: PermissionMode;
  pluginContexts?: {
    id: string;
    pluginId: string;
    label: string;
    scope: {
      fileKey: string;
      nodeId: string;
      projectId?: string;
      access?: "read" | "write";
      kind?: "plugin";
      resourceId?: string;
    };
    dataKey: string;
  }[];
  contextIds?: string[];
}
export interface Resource extends Omit<NativeWire.Resource, "kind"> {
  kind: "skill" | "rule" | "mcp" | "map" | "knowledge";
}
export interface Plugin {
  assetsDeferred?: boolean;
  distribution?: {
    server: string;
    packageName: string;
    integrity: string;
    official?: boolean;
  };
  id: string;
  path: string;
  enabled: boolean;
  settings?: {
    backgroundOnly?: boolean;
    backgroundOnlyRevision?: string;
  };
  manifest: {
    id: string;
    name: string;
    version: string;
    apiVersion: 1;
    minimumClientVersion?: string;
    description: string;
    permissions: string[];
    icon?: string;
    panel?: string;
    entry?: string;
    contributes?: {
      resourceNavigation?: boolean;
      composerReferences?: {
        id: string;
        label: string;
        source: "storage" | "requirements" | "design";
      }[];
      sidebar?: PluginContribution;
      tool?: PluginContribution;
      tools?: {
        scope?: "session" | "reference";
        name: string;
        method:
          | "figma.nodes"
          | "figma.render"
          | "storage.get"
          | "design.document"
          | "design.edit"
          | "design.history"
          | "plugin.command"
          | `requirements.${string}`;
        command?: string;
        inputSchema?: Record<string, unknown>;
        readOnly?: boolean;
        description: string;
      }[];
      /** @deprecated Removed from the unified gateway contract. Kept only to explain upgrade state. */
      agentTools?: unknown[];
    };
  };
  iconData?: string;
  panelHtml: string;
  script: string;
}
export interface PluginContribution {
  id: string;
  label: string;
  description?: string;
}
export interface Snapshot {
  teamConcurrency?: TeamConcurrency;
  lumoAppearance?: string;
  lumoSettings?: import("./lumo-settings").LumoSettings;
  roleRecords?: import("./role-records").RoleRecordsState;
  roleCatalogVersion?: number;
  providerInstances?: ProviderInstance[];
  version: 1;
  recoveryNotice?: string;
  agentStateVersion?: number;
  hostEventCursor?: number;
  hostSessionRevision?: number;
  workspaces: Workspace[];
  sessions: Session[];
  agents: Agent[];
  profiles: Profile[];
  roles: Role[];
  plugins: Plugin[];
  resources: Resource[];
  activeWorkspace: string;
  activeSession: string;
  defaultPermissionMode?: PermissionMode;
  petEnabled: boolean;
  activityFloatEnabled?: boolean;
  usageRecords?: Record<string, import("./agent-usage").UsageRecord>;
  agentQuotas?: Record<string, import("./agent-usage").AgentQuota>;
  sidebarWidth?: number;
  toolWidth?: number;
  sidebarCollapsed?: boolean;
  schedules?: ScheduledTask[];
  scheduleRunRetentionDays?: number;
}
export interface StartupPreview {
  id: string;
  name: string;
  messages: { id: string; name: string; text: string }[];
  navigation: { id: string; name: string }[];
}
export interface AgentEvent extends Omit<NativeWire.AgentEvent, "data"> {
  at?: number;
  data: Record<string, unknown>;
}
