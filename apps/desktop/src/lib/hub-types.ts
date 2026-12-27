import type {
  Snapshot,
  Page,
  Detection,
  Session,
  Attachment,
  SendOptions,
  Message,
  Role,
  Workspace,
  Plugin,
} from "./types";
import type { AgentCommand } from "./commands";
import type { WorkflowAnswer, WorkflowQuestion } from "./workflows";
export interface Hub extends Snapshot {
  workflowQuestions: Record<string, WorkflowQuestion>;
  answerWorkflow: (sessionId: string, questionId: string, answer: WorkflowAnswer) => void;
  archiveWorkspaceId?: string;
  settingsTarget?: import("./settings-navigation").SettingsTarget;
  scheduleTargetId?: string;
  inboxTargetId?: string;
  inboxShowDefaults?: boolean;
  inboxShowSources?: boolean;
  ready: boolean;
  libraryRoot: string;
  page: Page;
  notice: string;
  detections: Detection[];
  detecting: boolean;
  detectionFailed: boolean;
  tool: "changes" | "terminal" | "browser" | "files" | "activity" | null;
  pluginId: string;
  pluginSurface: "sidebar" | "tool" | "";
  reportedCommands: Record<string, AgentCommand[]>;
  init: () => Promise<void>;
  update: (data: Partial<Hub>, options?: { replayableOutput?: boolean }) => void;
  notify: (text: string) => void;
  addWorkspace: (
    kind?: "directory" | "file",
    associate?: boolean,
  ) => Promise<Workspace | undefined>;
  newSession: (
    mode?: "single" | "team",
    workspaceId?: string,
    options?: {
      activate?: boolean;
      id?: string;
      kind?: "lumo";
      skydive?: true;
      selection?: import("./launch-selection").LaunchSelection;
    },
  ) => Session | null;
  detect: () => Promise<void>;
  scan: (directory?: string | string[]) => Promise<void>;
  send: (text: string, attachments?: Attachment[], options?: SendOptions) => Promise<void>;
  sendQueued: (sessionId: string, messageId: string, immediate?: boolean) => Promise<void>;
  removeQueued: (sessionId: string, messageId: string) => void | Promise<void>;
  takeQueued: (sessionId: string, messageId: string) => Promise<Message | undefined>;
  reorderQueued: (sessionId: string, messageIds: string[]) => Promise<void>;
  editQueued: (sessionId: string, messageId: string, text: string) => boolean | Promise<boolean>;
  setQueueEditing: (
    sessionId: string,
    messageId: string,
    editing: boolean,
  ) => boolean | Promise<boolean>;
  stop: (sessionId?: string) => Promise<void>;
  controlTeam: (sessionId: string, action: "pause" | "resume") => Promise<void>;
  respondTeam: (
    sessionId: string,
    interactionId: string,
    answer: string,
    approve?: boolean,
    role?: Role,
  ) => Promise<void>;
  controlExecution: (sessionId: string, action: "pause" | "resume" | "clear") => Promise<void>;
  tickExecutions: () => Promise<void>;
  approve: (
    message: Message,
    allow: boolean,
    answer?: string,
    allowScreenCaptureForRun?: boolean,
  ) => Promise<void>;
  removeSession: (id: string) => void;
  pinSession: (id: string) => void;
  archiveSession: (id: string, archived?: boolean) => void;
  renameSession: (id: string, name: string) => void;
  forkSession: (
    id: string,
    range?: { fromMessageId?: string; toMessageId: string },
  ) => Session | null;
  removeMessages: (sessionId: string, messageIds: string[]) => void;
  markSessionViewed: (sessionId: string, resultId?: string) => boolean;
  save: () => Promise<void>;
  setPetEnabled: (enabled: boolean) => Promise<void>;
  installPlugin: () => Promise<Plugin | undefined>;
}
