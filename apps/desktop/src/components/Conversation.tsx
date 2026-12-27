import { getLocale, t as translate, useLocale } from "../lib/i18n";
import { workspaceResourceFilter } from "../lib/resource-scope";
import { useConversationShareMode } from "../lib/conversation-share-mode";
import { a2aAgentId, a2aMentions } from "../lib/a2a";
import { projectRoots } from "../lib/projects";
import { initialAgentDiscovery } from "../lib/agent-detection";
import { VoiceButton } from "./VoiceInput";
import { useComposerVoice } from "../lib/use-composer-voice";
import { LumoActivity } from "./LumoActivity";
import { FirstTaskCard } from "./FirstTaskCard";
import { watchLumoWork } from "../lib/lumo-work-host";
import { useComposerDropZone } from "../lib/use-composer-drop-zone";
import { browserReferenceFile } from "../lib/composer-browser-reference";
import { resourceCandidates } from "../lib/mention-suggestions";
import { lumoMention } from "../lib/lumo-guide";
import type { MentionCandidate } from "../lib/mention-suggestions";
import { composerReferenceSources } from "../lib/composer-references";
import {
  canReferenceSession,
  SESSION_DROP_EVENT,
  SESSION_MENTION_PREFIX,
  sessionMentionName,
  sessionMentionSource,
} from "../lib/session-mentions";
import { callableRoles } from "../lib/role-mode";
import { ComposerSurface, ComposerSendButton } from "./ComposerSurface";
import {
  listWorkflows,
  workflowEnabled,
  WORKFLOW_CHANGED,
  WORKFLOW_MENTION,
  type Workflow,
} from "../lib/workflows";
import { workflowAssistantEnabled, WORKFLOW_CAPTURE } from "../lib/workflow-authoring";
import { ComposerAttachments, useComposerAttachments } from "./ComposerAttachments";
import { ConversationComposerToolbar } from "./ConversationComposerToolbar";
import { DevicePicker, useConversationDevices } from "./DevicePicker";
import { agentSelection, lastAgentSelection, rememberAgentSelection } from "../lib/agent-selection";
import { defaultLaunchSelection, inspectLaunchSelection } from "../lib/launch-selection";
import { DesignReferences } from "./DesignReferences";
import { lazyView } from "./lazy-view";
import { Button as UiButton } from "@lumo/ui";
import { X } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type SetStateAction,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { call, desktop, errorText, uid } from "../lib/bridge";
import { builtinCommands, type AgentCommand } from "../lib/commands";
import { patchSession, setSessionMode, setSessionPermission, useHub } from "../lib/store";
import type { Attachment, Role } from "../lib/types";
import { useConversationScroll } from "../lib/use-conversation-scroll";
import { useConversationTaskReview } from "../lib/conversation-task-review";
import { useComposerDraft } from "../lib/composer-draft";
import { ChangesSummary } from "./ActivityFloat";
import { ComposerContexts, RoleDirectory, type ContextKind } from "./ComposerControls";
import { ExecutionForm } from "./ExecutionBar";
import { MessageHistory } from "./MessageHistory";
import {
  ConversationComposerArea,
  ConversationComposerFrame,
  ConversationModePicker,
  ConversationTimeline,
  ConversationWelcome,
} from "./ConversationLayout";
import { ConversationTaskReview } from "./ConversationTaskReview";
import { TextReferences } from "./TextReferences";
import type { DraftReference } from "../lib/text-references";
import { ProjectGitBranch } from "./ProjectGitBranch";
import { ProjectOpenMenu } from "./ProjectOpenMenu";
import { ToolIconButton } from "./Tooltip";
import { RichEditor, type RichEditorHandle } from "./RichEditor";
import { WorkflowQuestion } from "./WorkflowQuestion";
import { TaskTray } from "./TaskTray";
import { TeamInteraction } from "./TeamInteraction";
import { TeamProgress } from "./TeamProgress";
import { CollaborationSummary } from "./CollaborationSummary";
import { CollaborationInspection } from "./CollaborationInspection";
import { CollaborationDelivery } from "./CollaborationDelivery";
import { CollaborationRecovery } from "./CollaborationRecovery";
import {
  clearCollaborationTarget,
  resolveCollaborationTarget,
  useCollaborationNavigation,
} from "../lib/collaboration-actions";
import { devices } from "../lib/devices";
import { projectTeam, type TeamView } from "../lib/host-team";
import { referenceBlock } from "../lib/text-references";
const RoleForm = lazyView(() => import("./Management").then((m) => ({ default: m.RoleForm })));

function ConversationDraftEditor({
  draft,
  sessionId,
  pendingDesignReferences,
  onRemoveDesignReference,
  ...props
}: Omit<ComponentProps<typeof RichEditor>, "value" | "onChange"> & {
  draft: ReturnType<typeof useComposerDraft>;
  sessionId?: string;
  pendingDesignReferences: string[];
  onRemoveDesignReference: (id: string) => void;
}) {
  const { text, mentionIds } = useSyncExternalStore(draft.subscribe, draft.getDraft);
  return (
    <>
      {sessionId && (
        <DesignReferences
          sessionId={sessionId}
          mentions={mentionIds}
          pending={pendingDesignReferences}
          onRemove={onRemoveDesignReference}
        />
      )}
      <RichEditor
        {...props}
        value={text}
        onChange={(value, ids) => {
          draft.updateDraft((previous) => ({
            text: value,
            mentionIds: [
              ...new Set([
                ...previous.mentionIds.filter((id) => id.startsWith("design:")),
                ...ids.filter((id) => !id.startsWith("design:")),
              ]),
            ],
          }));
        }}
      />
    </>
  );
}

function ConversationDraftAction({
  draft,
  hasOtherInput,
  blocked,
  submitting,
  busy,
  canSteer,
  onStop,
  onSubmit,
}: {
  draft: ReturnType<typeof useComposerDraft>;
  hasOtherInput: boolean;
  blocked: boolean;
  submitting: boolean;
  busy: boolean;
  canSteer: boolean;
  onStop: () => void;
  onSubmit: () => void;
}) {
  const hasText = useSyncExternalStore(draft.subscribe, () => !!draft.getDraft().text.trim());
  const canSubmit = (hasText || hasOtherInput) && !submitting && !blocked;
  const showStop = busy && !canSubmit && !submitting;
  const label = showStop
    ? translate("停止任务", "Stop Task")
    : busy
      ? canSteer
        ? translate("发送补充要求", "Conversation send supplementary request")
        : translate("加入等待队列", "Add a Waiting Queue")
      : translate("发送任务", "Send task");
  return (
    <ComposerSendButton
      busy={showStop}
      title={label}
      aria-label={label}
      disabled={!showStop && !canSubmit}
      onClick={showStop ? onStop : onSubmit}
    />
  );
}

export const Conversation = memo(function Conversation({
  sessionId,
  embedded = false,
  hidden = false,
  inert = false,
  textReferences = [],
  onRemoveTextReferences,
}: {
  sessionId?: string;
  embedded?: boolean;
  hidden?: boolean;
  inert?: boolean;
  textReferences?: DraftReference[];
  onRemoveTextReferences?: (ids: string[]) => void;
} = {}) {
  useLocale();
  const s = useHub(
    useShallow((state) => ({
      activeSession: state.activeSession,
      activeWorkspace: state.activeWorkspace,
      addWorkspace: state.addWorkspace,
      agents: state.agents,
      defaultPermissionMode: state.defaultPermissionMode,
      discovery: initialAgentDiscovery(state),
      detections: state.detections,
      libraryRoot: state.libraryRoot,
      newSession: state.newSession,
      notify: state.notify,
      page: state.page,
      plugins: state.plugins,
      profiles: state.profiles,
      providerInstances: state.providerInstances,
      reportedCommands: state.reportedCommands,
      resources: state.resources,
      roles: state.roles,
      scan: state.scan,
      stop: state.stop,
      update: state.update,
      workspaces: state.workspaces,
    })),
  );
  const session = useHub((state) =>
    state.sessions.find((t) => t.id === (sessionId ?? state.activeSession)),
  );
  const taskReview = useConversationTaskReview(session?.id, undefined, !hidden);
  const projectConcierge = session?.kind !== "lumo" && session?.messages.some((m) => m.lumoContext);
  useEffect(() => {
    if (!hidden && projectConcierge && session?.id) return watchLumoWork(session.id);
  }, [hidden, projectConcierge, session?.id]);
  const workspaceId = session?.workspaceId || (sessionId ? "" : s.activeWorkspace);
  const collaborationTarget = useCollaborationNavigation((state) =>
    session ? state.targets[session.id] : undefined,
  );
  const inspection = useCollaborationNavigation((state) =>
    state.inspection?.sessionId === session?.id ? state.inspection : undefined,
  );
  const recovery = useCollaborationNavigation((state) =>
    state.recovery?.sessionId === session?.id ? state.recovery : undefined,
  );
  const roleManagement = useCollaborationNavigation((state) =>
    state.roleManagement?.sessionId === session?.id ? state.roleManagement : undefined,
  );
  const supplementReceipt = useRef<{ attemptId: string; text: string; id: string } | undefined>(
    undefined,
  );
  const workflowQuestion = useHub((state) =>
    session ? state.workflowQuestions[session.id] : undefined,
  );
  const computers = useConversationDevices(session);
  const workflowsEnabled = desktop && workflowEnabled(s);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  useEffect(() => {
    if (!workflowsEnabled) return;
    let sequence = 0;
    const refresh = () => {
      const request = ++sequence;
      void listWorkflows(call)
        .then((items) => {
          if (sequence === request) setWorkflows(items);
        })
        .catch(() => {
          if (sequence === request) setWorkflows([]);
        });
    };
    refresh();
    window.addEventListener(WORKFLOW_CHANGED, refresh);
    return () => {
      sequence++;
      window.removeEventListener(WORKFLOW_CHANGED, refresh);
    };
  }, [workflowsEnabled]);
  const busy = !!session && ["thinking", "approval"].includes(session.status);
  const canSteer =
    !!collaborationTarget ||
    (session?.mode === "team" &&
      (session.teamRun?.status === "active" ||
        (session.teamRun?.hostManaged === true && session.teamRun.status === "waiting")));
  const draftStore = useComposerDraft(workspaceId, session?.id);
  const { getDraft, updateDraft } = draftStore;
  const setText = useCallback(
    (value: SetStateAction<string>) => {
      updateDraft((draft) => ({
        ...draft,
        text: typeof value === "function" ? value(draft.text) : value,
      }));
    },
    [updateDraft],
  );
  const setMentionIds = useCallback(
    (value: SetStateAction<string[]>) => {
      updateDraft((draft) => ({
        ...draft,
        mentionIds: typeof value === "function" ? value(draft.mentionIds) : value,
      }));
    },
    [updateDraft],
  );
  const [editing, setEditing] = useState<Role | null>(null);
  const sendingDrafts = useRef(new Set<string>());
  const [, setSendingDrafts] = useState(0);
  const draftOwner = session?.id ? `chat:${session.id}` : `project:${workspaceId}`;
  const submitting = sendingDrafts.current.has(draftOwner);
  const [pendingDesignReferences, setPendingDesignReferences] = useState<string[]>([]);
  const conversationRef = useRef<HTMLElement>(null);
  const currentView = useRef({ hidden, embedded });
  currentView.current = { hidden, embedded };
  const designPaintStarts = useRef(new Map<string, number>());
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      for (const id of pendingDesignReferences) {
        const start = designPaintStarts.current.get(id);
        if (start !== undefined) {
          performance.measure("lumo.design-reference.chip-paint", {
            start,
            detail: { id },
          });
          designPaintStarts.current.delete(id);
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingDesignReferences]);
  useEffect(() => {
    setPendingDesignReferences([]);
  }, [session?.id]);
  const [commands, setCommands] = useState<AgentCommand[]>([]);
  const [executionForm, setExecutionForm] = useState<"goal" | "loop" | null>(null);
  const [contextKind, setContextKind] = useState<ContextKind | null>(null);
  const editorRef = useRef<RichEditorHandle>(null);
  useEffect(() => {
    const focus = () => editorRef.current?.focus();
    window.addEventListener("lumo:collaboration-compose", focus);
    return () => window.removeEventListener("lumo:collaboration-compose", focus);
  }, []);
  const {
    attachments,
    setAttachments,
    importing: importingAttachments,
    addAttachments,
    pickFiles,
  } = useComposerAttachments(session?.id, editorRef, s.notify);
  const { dragging: fileDrop, ...fileDropHandlers } = useComposerDropZone(conversationRef, {
    onFiles: addAttachments,
    onError: s.notify,
    onFocus: () => editorRef.current?.focus(),
    enabled: !hidden,
  });
  const [importingMentions, setImportingMentions] = useState(false);
  const importing = importingAttachments || importingMentions;
  const composerRef = useRef<HTMLDivElement>(null);
  const referenceFrom =
    !hidden && !workflowQuestion && !collaborationTarget ? session?.id : undefined;
  useEffect(() => {
    const composer = composerRef.current;
    if (!composer || !referenceFrom) return;
    const addSession = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      const target = useHub.getState().sessions.find((candidate) => candidate.id === id);
      if (target && canReferenceSession(target, referenceFrom)) {
        editorRef.current?.insertMention(
          SESSION_MENTION_PREFIX + target.id,
          sessionMentionName(target),
          "end",
        );
      }
    };
    composer.addEventListener(SESSION_DROP_EVENT, addSession);
    return () => composer.removeEventListener(SESSION_DROP_EVENT, addSession);
  }, [referenceFrom]);
  const [referenceDrafts, setReferenceDrafts] = useState<Record<string, DraftReference[]>>({});
  const referenceSession = session?.id || "";
  const references = [...textReferences, ...(referenceDrafts[referenceSession] || [])];
  const hasAttachments =
    attachments.length > 0 || references.some((reference) => reference.attachment);
  const addReference = useCallback((reference: DraftReference) => {
    setReferenceDrafts((drafts) => ({
      ...drafts,
      [reference.sessionId]: [...(drafts[reference.sessionId] || []), reference],
    }));
    requestAnimationFrame(() => editorRef.current?.focus());
  }, []);
  const removeReferences = (sessionId: string, ids: string[]) => {
    onRemoveTextReferences?.(ids);
    setReferenceDrafts((drafts) => {
      if (!drafts[sessionId]) return drafts;
      const next = { ...drafts };
      const remaining = next[sessionId].filter((reference) => !ids.includes(reference.id));
      if (remaining.length) next[sessionId] = remaining;
      else delete next[sessionId];
      return next;
    });
  };
  useEffect(() => {
    setEditing(null);
    setExecutionForm(null);
    setContextKind(null);
  }, [s.page, session?.id]);
  const attachmentsHandler = useRef(addAttachments);
  attachmentsHandler.current = addAttachments;
  useEffect(() => {
    const select = (event: Event) => {
      if (currentView.current.embedded || currentView.current.hidden) return;
      const data = (event as CustomEvent<import("./Browser").BrowserReference>).detail;
      attachmentsHandler.current([browserReferenceFile(data)]);
      editorRef.current?.focus();
    };
    window.addEventListener("lumo:browser-reference", select);
    return () => window.removeEventListener("lumo:browser-reference", select);
  }, [embedded, hidden]);
  const pickFilesRef = useRef(pickFiles);
  pickFilesRef.current = pickFiles;
  useEffect(() => {
    const add = () => {
      if (
        !currentView.current.hidden &&
        (!currentView.current.embedded || conversationRef.current?.contains(document.activeElement))
      )
        void pickFilesRef.current();
    };
    window.addEventListener("lumo:add-source", add);
    return () => window.removeEventListener("lumo:add-source", add);
  }, [embedded, hidden]);
  const conciergeHidden =
    session?.kind === "lumo" && (hidden || (!embedded && s.page !== "workbench"));
  const layout = useConversationScroll(session?.id, session?.messages, hidden || conciergeHidden);
  const installed = useMemo(
    () => s.agents.filter((a) => s.detections.some((d) => d.id === a.id && d.installed)),
    [s.agents, s.detections],
  );
  const noAgentMessage = installed.length
    ? translate("请选择 Agent", "Choose an agent.")
    : s.discovery === "failed"
      ? translate("Agent 检测失败，请重新检测", "Agent detection failed. Try again.")
      : s.discovery === "pending"
        ? translate("正在检测 Agent，请稍后再发送", "Detecting agents. Try sending again shortly.")
        : translate(
            "未检测到可用 Agent，请到设置中配置 CLI",
            "No available agent detected. Configure a CLI in Settings.",
          );
  const launch = !session
    ? defaultLaunchSelection(
        s,
        Object.fromEntries(s.agents.map((item) => [item.id, agentSelection(item.id)])),
        lastAgentSelection(),
      )
    : undefined;
  const agent = s.agents.find((item) => item.id === (session ? session.agentId : launch?.agentId));
  const launchChoice = session || launch;
  const launchStatus =
    launchChoice && !session?.messages.length && !session?.kind && session?.mode !== "team"
      ? inspectLaunchSelection(s, launchChoice)
      : undefined;
  const a2aSuggestions = embedded || session?.mode === "team" ? [] : a2aMentions(s.agents);
  const project = s.workspaces.find((w) => w.id === workspaceId);
  const resourceSuggestions = useMemo(
    () =>
      resourceCandidates(
        s.resources.filter(
          workspaceResourceFilter(s.workspaces, s.libraryRoot, workspaceId, session?.directory),
        ),
      ),
    [s.resources, s.workspaces, workspaceId, session?.directory, s.libraryRoot],
  );
  const memberSuggestions = useMemo(
    () => callableRoles(s.roles, s.detections),
    [s.roles, s.detections],
  );
  const searchDirectory = project && desktop ? session?.directory || project.path : undefined;
  const mentionSources = useMemo(
    () => [
      ...(!workflowQuestion && !collaborationTarget
        ? [sessionMentionSource(session?.id, useHub.getState)]
        : []),
      ...composerReferenceSources(s.plugins),
      ...(searchDirectory
        ? [
            {
              id: "workspace-files",
              label: translate("项目文件与目录", "Project file and directory"),
              search: (query: string, offset: number, limit: number) =>
                call<MentionCandidate[]>("search_project_files", {
                  cwd: searchDirectory,
                  query,
                  offset,
                  limit,
                }),
            },
          ]
        : []),
    ],
    [getLocale(), session?.id, workflowQuestion, collaborationTarget, s.plugins, searchDirectory],
  );
  useEffect(() => {
    let disposed = false;
    const base = builtinCommands(agent?.protocol);
    setCommands(base);
    if (desktop && project && project.path)
      void call<AgentCommand[]>("agent_commands", {
        cwd: session?.directory || project.path,
        protocol: agent?.protocol || "",
      })
        .then((items) => {
          if (!disposed)
            setCommands([
              ...base,
              ...items.filter((item) => !base.some((b) => b.name === item.name)),
            ]);
        })
        .catch((e) => s.notify(errorText(e)));
    return () => {
      disposed = true;
    };
  }, [agent?.id, project?.id, session?.directory]);
  useEffect(() => {
    const compose = (e: Event) => {
      const draft = (e as CustomEvent<string | import("../lib/plugin-composer").PluginDraft>)
        .detail;
      if (typeof draft === "string") {
        if (embedded) return;
        setText(draft);
        return;
      }
      if (!draft || draft.sessionId !== (sessionId ?? useHub.getState().activeSession)) return;
      if (draft.mode === "replace" || draft.text) {
        setText((previous) =>
          draft.mode === "append" && previous.trim() ? `${previous}\n\n${draft.text}` : draft.text,
        );
      }
      setAttachments((previous) => [...previous, ...draft.attachments]);
      draft.textReferences?.forEach(addReference);
      if (draft.pendingReferenceId && draft.referenceStartedAt !== undefined)
        designPaintStarts.current.set(draft.pendingReferenceId, draft.referenceStartedAt);
      if (draft.pendingReferenceId)
        setPendingDesignReferences((ids) => [...new Set([...ids, draft.pendingReferenceId!])]);
      if (draft.mentionIds?.length)
        setMentionIds((previous) => [...new Set([...previous, ...draft.mentionIds!])]);
      requestAnimationFrame(() => editorRef.current?.focus());
    };
    const ready = (e: Event) => {
      const detail = (e as CustomEvent<{ sessionId: string; id: string; error?: string }>).detail;
      if (detail.sessionId !== (sessionId ?? useHub.getState().activeSession)) return;
      setPendingDesignReferences((ids) => ids.filter((id) => id !== detail.id));
      if (detail.error) {
        setMentionIds((ids) => ids.filter((id) => id !== `design:${detail.id}`));
        useHub
          .getState()
          .notify(
            translate(
              "设计引用关联失败，请重新选择节点",
              "Design reference association failed. Please re-select the node",
            ),
          );
      }
    };
    window.addEventListener("lumo:design-reference-ready", ready);
    window.addEventListener("lumo:compose", compose);
    return () => {
      window.removeEventListener("lumo:compose", compose);
      window.removeEventListener("lumo:design-reference-ready", ready);
    };
  }, [addReference, setText, setMentionIds, setAttachments, sessionId, embedded]);
  const patch = (data: Partial<NonNullable<typeof session>>) => {
    if (
      busy &&
      Object.keys(data).some(
        (key) =>
          ![
            "agentId",
            "providerInstanceId",
            "profileId",
            "nativeModel",
            "reasoningEffort",
            "nativeIds",
          ].includes(key),
      )
    )
      return;
    let t = session;
    if (!t) {
      if (sessionId) return;
      const projectId = workspaceId;
      t = s.newSession(data.mode || "single") || undefined;
      if (t) {
        patchSession(t.id, (x) => ({ ...x, workspaceId: projectId }));
        s.update({ activeWorkspace: projectId });
        t = useHub.getState().sessions.find((x) => x.id === t!.id);
      }
    }
    if (t)
      patchSession(t.id, (x) => {
        const next = { ...x, ...data };
        if (
          ["agentId", "providerInstanceId", "profileId", "nativeModel", "reasoningEffort"].some(
            (key) => key in data,
          )
        )
          rememberAgentSelection(next);
        return next;
      });
  };
  const submitDraft = async (override?: string, voiceSubmission = false) => {
    if (sendingDrafts.current.has(draftOwner)) return;
    const draft = getDraft();
    const input = override ?? draft.text;
    const { mentionIds } = draft;
    if (
      (!input.trim() && !hasAttachments && !references.length) ||
      importing ||
      pendingDesignReferences.length
    )
      return;
    const command = input.trim().split(/\s/)[0];
    if (/^\/(goal|loop)$/.test(input.trim())) {
      setExecutionForm(command === "/goal" ? "goal" : "loop");
      return;
    }
    if (command === "/new") {
      if (embedded) {
        s.notify(
          translate(
            "请使用任务导航中的“新建任务”创建另一项任务，当前输入会保留。",
            "Please create another task using the New Task in the task navigation, and the current input will be kept.",
          ),
        );
        return;
      }
      setText("");
      setMentionIds([]);
      s.newSession(session?.mode);
      return;
    }
    if (command === "/status") {
      s.notify(
        `${agent?.name || translate("未选择 Agent", "No Agent selected")} · ${session?.profileId ? s.profiles.find((p) => p.id === session.profileId)?.name : translate("原生模型", "Original model")} · ${session?.status || "idle"}`,
      );
      setText("");
      return;
    }
    if (!agent && !a2aAgentId(mentionIds) && !mentionIds.includes(WORKFLOW_CAPTURE)) {
      s.notify(noAgentMessage);
      return;
    }
    sendingDrafts.current.add(draftOwner);
    setSendingDrafts((revision) => revision + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      sendingDrafts.current.delete(draftOwner);
      setSendingDrafts((revision) => revision + 1);
    };
    try {
      const loaded = [
        ...attachments,
        ...references.flatMap((reference) => (reference.attachment ? [reference.attachment] : [])),
      ];
      const fileIds = mentionIds.filter((id) => id.startsWith("file:"));
      if (fileIds.length) {
        setImportingMentions(true);
        try {
          loaded.push(
            ...(await Promise.all(
              fileIds.map((id) =>
                call<Attachment>("import_attachment_path", {
                  path: id.slice(5),
                  sessionId: session?.id,
                }),
              ),
            )),
          );
        } finally {
          setImportingMentions(false);
        }
      }
      if (
        loaded.length > 12 ||
        loaded.reduce((total, file) => total + file.size, 0) > 50 * 1024 * 1024
      ) {
        s.notify(
          translate(
            "每次最多 12 个附件，总大小不能超过 50 MB",
            "Up to 12 attachments at each time, not more than 50 MB",
          ),
        );
        return;
      }
      if (sessionId && !session)
        throw Error(
          translate(
            "关联会话不可用，请重新载入任务。",
            "The linked session is unavailable. Reload the task.",
          ),
        );
      const target = session || s.newSession("single", workspaceId);
      if (!target) return;
      if (agent && !mentionIds.includes(WORKFLOW_CAPTURE) && target.agentId !== agent.id)
        patchSession(target.id, (current) => ({ ...current, agentId: agent.id, profileId: "" }));
      const sentAttachmentIds = new Set(attachments.map((attachment) => attachment.id));
      const selectedTarget = collaborationTarget
        ? resolveCollaborationTarget(useHub.getState(), collaborationTarget)
        : undefined;
      if (selectedTarget?.remote) {
        if (loaded.length || references.length)
          throw Error(
            translate(
              "远端补充请先使用文字；本机附件和引用仍保留在草稿中",
              "For remote additions please use text first; attachments and references to this machine remain in the draft",
            ),
          );
        if (
          supplementReceipt.current?.attemptId !== collaborationTarget!.attemptId ||
          supplementReceipt.current.text !== input
        )
          supplementReceipt.current = {
            attemptId: collaborationTarget!.attemptId,
            text: input,
            id: uid(),
          };
        await devices.requestToDevice(selectedTarget.task.deviceId, "send_message", {
          sessionId: selectedTarget.task.sessionId,
          text: input,
          clientMessageId: supplementReceipt.current.id,
        });
        updateDraft((current) => (current === draft ? { text: "", mentionIds: [] } : current));
        clearCollaborationTarget(target.id);
        supplementReceipt.current = undefined;
        return true;
      }
      if (selectedTarget && collaborationTarget) {
        if (
          supplementReceipt.current?.attemptId !== collaborationTarget.attemptId ||
          supplementReceipt.current.text !== input
        )
          supplementReceipt.current = {
            attemptId: collaborationTarget.attemptId,
            text: input,
            id: uid(),
          };
        const view = await call<TeamView & { supplement?: { message?: string } }>(
          "host_collaboration_supplement",
          {
            commandId: supplementReceipt.current.id,
            id: selectedTarget.session.teamRun!.id,
            sessionId: target.id,
            taskId: collaborationTarget.taskId,
            attemptId: collaborationTarget.attemptId,
            message: {
              id: supplementReceipt.current.id,
              role: "user",
              name: translate("你", "You"),
              time: Date.now(),
              blocks: [{ id: uid(), type: "text", text: input }, ...references.map(referenceBlock)],
              attachments: loaded,
              mentionIds: [selectedTarget.task.roleId],
            },
          },
        );
        const current = useHub.getState();
        current.update({
          sessions: projectTeam(current.sessions, {
            kind: "team.state",
            sessionId: target.id,
            data: view as unknown as Record<string, unknown>,
          }),
        });
        await useHub.getState().save();
        updateDraft((value) => (value === draft ? { text: "", mentionIds: [] } : value));
        setAttachments((value) =>
          value.filter((attachment) => !sentAttachmentIds.has(attachment.id)),
        );
        if (references.length)
          removeReferences(
            target.id,
            references.map((reference) => reference.id),
          );
        clearCollaborationTarget(target.id);
        supplementReceipt.current = undefined;
        if (view.supplement?.message) current.notify(view.supplement.message);
        return true;
      }
      let accepted = false;
      const clientMessageId = uid();
      await useHub
        .getState()
        .send(
          selectedTarget
            ? translate(
                "针对任务「{0}」的补充要求：\n{1}",
                "Additional request for mission {0}: {1}",
                selectedTarget.task.title,
                input,
              )
            : input,
          loaded,
          {
            clientMessageId,
            mentionIds: selectedTarget
              ? [selectedTarget.task.roleId]
              : mentionIds.filter((id) => !id.startsWith("file:")),
            commands,
            sessionId: target.id,
            textReferences: references,
            onAccepted: () => {
              accepted = true;
              if (collaborationTarget) clearCollaborationTarget(target.id);
              updateDraft((current) =>
                current === draft ? { text: "", mentionIds: [] } : current,
              );
              if (sentAttachmentIds.size)
                setAttachments((current) =>
                  current.filter((attachment) => !sentAttachmentIds.has(attachment.id)),
                );
              if (references.length)
                removeReferences(
                  referenceSession,
                  references.map((reference) => reference.id),
                );
              release();
            },
          },
        );
      return voiceSubmission ? accepted : true;
    } catch (e) {
      if (voiceSubmission) throw e;
      s.notify(errorText(e));
    } finally {
      release();
    }
  };
  const share = useConversationShareMode(session?.id);
  const canDictate = !hidden && !inert && !share?.preview && !session?.archivedAt;
  const dictation = useComposerVoice(draftOwner, canDictate, {
    read: () => getDraft().text,
    write: (text) => updateDraft((draft) => (draft.text === text ? draft : { ...draft, text })),
    submit: async (value) => {
      if (sendingDrafts.current.has(draftOwner) || importing || pendingDesignReferences.length)
        throw new Error(
          translate(
            "输入内容仍在处理中，请稍后发送。",
            "Your input is still being processed. Try again shortly.",
          ),
        );
      const { mentionIds } = getDraft();
      if (!agent && !a2aAgentId(mentionIds) && !mentionIds.includes(WORKFLOW_CAPTURE))
        throw new Error(translate("{0}。文字已保留。", "{0} Your text was kept.", noAgentMessage));
      if (/^\/(?:new|status|goal|loop)(?:\s|$)/.test(value.trim()))
        throw new Error(
          translate(
            "这条输入需要在会话中确认后执行。",
            "Confirm this request in the conversation before running it.",
          ),
        );
      if (!(await submitDraft(value, true)))
        throw new Error(
          translate(
            "消息尚未提交，文字已保留，请检查输入框中的提示。",
            "The message was not sent. Your text was kept. Check the message box for details.",
          ),
        );
    },
  });
  const submit = async (override?: string) => {
    if (!dictation.sendIfRecording()) await submitDraft(override);
  };

  return (
    <section
      hidden={hidden}
      inert={hidden || inert || share?.preview}
      style={hidden ? { display: "none" } : undefined}
      className={`conversation ${!session?.messages.length ? "is-empty" : ""}${session?.kind === "lumo" ? " lumo-conversation" : ""}${embedded ? " embedded-conversation" : ""}`}
      data-session-id={session?.id}
      ref={conversationRef}
      {...fileDropHandlers}
    >
      {session?.kind === "lumo" && session.messages.length > 0 && (
        <LumoActivity key={session.id} sessionId={session.id} />
      )}
      {session?.deviceTask?.origin && (
        <div className="device-source-banner">
          {translate("来自 ", "Collaboration task from ")}
          {session.deviceTask.origin.deviceName} · {session.deviceTask.origin.sessionName}{" "}
          {translate(
            "的协作任务，结果会回传到来源会话。",
            " returns results to the source session.",
          )}
        </div>
      )}
      {!embedded && !hidden && session?.kind !== "lumo" && session?.mode !== "team" && (
        <FirstTaskCard />
      )}
      <ConversationTimeline layout={layout} sessionId={session?.id}>
        {session?.messages.length ? (
          !share && session.collaborationView === "summary" && session.teamRun ? (
            <CollaborationSummary session={session} />
          ) : (
            <MessageHistory key={session.id} session={session} onReference={addReference} />
          )
        ) : (
          <ConversationWelcome
            lumo={session?.kind === "lumo"}
            mode={session?.mode}
            onChoose={(prompt) => {
              setText((draft) => (draft.trim() ? `${draft}\n\n${prompt}` : prompt));
              requestAnimationFrame(() => editorRef.current?.focus());
            }}
          />
        )}
      </ConversationTimeline>
      <ConversationComposerArea
        layout={layout}
        sessionId={session?.id}
        hasMessages={!!session?.messages.length}
        busy={busy}
        sessionDropTarget={referenceFrom}
        wrapRef={composerRef}
      >
        <ChangesSummary sessionId={session?.id} />
        {launchStatus?.state === "login" && (
          <p className="form-hint" role="status">
            {launchStatus.reason}
            {translate(
              " 请先登录，或手动选择其他账号或模型配置。",
              " Sign in first, or choose a different account or model configuration.",
            )}
          </p>
        )}
        <TaskTray session={session} embedded={embedded} />
        <TeamProgress session={session} />
        {session && <CollaborationDelivery session={session} />}
        <TeamInteraction session={session} />
        {!!session?.roleContext?.fromMessage && (
          <p className="collaboration-context-note">
            {translate(
              "本轮已在新上下文继续，完整历史仍可查看；只读取当前任务相关的已采纳资料。",
              "This round continues in a new context; full history is still accessible; only reads relevant adopted data.",
            )}
          </p>
        )}
        {recovery && (
          <CollaborationRecovery
            {...recovery}
            onClose={() => useCollaborationNavigation.setState({ recovery: undefined })}
          />
        )}
        {inspection && (
          <CollaborationInspection
            target={inspection}
            onClose={() => useCollaborationNavigation.setState({ inspection: undefined })}
          />
        )}
        {collaborationTarget && (
          <div className="collaboration-target" role="status">
            <span>
              {translate("补充给：", "Adding to:")}
              {collaborationTarget.label}
            </span>
            <UiButton
              className="plain"
              aria-label={translate("移除协作补充目标", "Removing collaboration supplement target")}
              onClick={() => clearCollaborationTarget(collaborationTarget.sessionId)}
            >
              <X size={13} />
            </UiButton>
          </div>
        )}
        {taskReview && !workflowQuestion && (
          <ConversationTaskReview item={taskReview} disabled={busy || submitting} />
        )}
        <ConversationComposerFrame fileDrop={fileDrop}>
          {session && workflowQuestion ? (
            <WorkflowQuestion
              key={workflowQuestion.id}
              sessionId={session.id}
              question={workflowQuestion}
            />
          ) : (
            <>
              {(session?.kind !== "lumo" || project) && (
                <div className="context-bar">
                  {session?.kind !== "lumo" && (
                    <ConversationModePicker
                      mode={session?.mode}
                      disabled={busy}
                      onChange={(mode) => {
                        if (!session) {
                          patch({ mode });
                          return;
                        }
                        try {
                          setSessionMode(session.id, mode);
                        } catch (error) {
                          s.notify(errorText(error));
                        }
                      }}
                    />
                  )}

                  {session?.kind === "lumo" ? null : project ? (
                    <ProjectOpenMenu
                      project={
                        session?.directory ? { ...project, path: session.directory } : project
                      }
                      onChange={() =>
                        void s.addWorkspace(project.filePath ? "file" : "directory", true)
                      }
                      disabled={busy || embedded}
                    />
                  ) : (
                    <UiButton
                      className="project-button"
                      disabled={busy || embedded}
                      onClick={() => void s.addWorkspace("file", true)}
                    >
                      {translate("选择或创建项目", "Select or create a project")}
                    </UiButton>
                  )}
                  {project && projectRoots(project).length > 0 && (
                    <ProjectGitBranch
                      key={JSON.stringify([
                        project.id,
                        session?.directory || project.path,
                        session?.id,
                      ])}
                      projectId={project.id}
                      projectPath={session?.directory || project.path}
                      sessionId={session?.id}
                      busy={busy}
                    />
                  )}
                  {project && (
                    <ToolIconButton
                      className="icon-button"
                      disabled={busy || embedded}
                      tooltip={translate("移除项目关联", "Remove project association")}
                      onClick={() => {
                        patch({
                          workspaceId: "",
                          directory: undefined,
                          nativeIds: {},
                        });
                        if (!embedded) s.update({ activeWorkspace: "" });
                        void s.scan();
                      }}
                    >
                      <X size={13} />
                    </ToolIconButton>
                  )}
                </div>
              )}
              <ComposerSurface>
                <TextReferences
                  key={referenceSession}
                  references={references}
                  onRemove={(ids) => {
                    removeReferences(referenceSession, ids);
                    editorRef.current?.focus();
                  }}
                />
                <ComposerContexts
                  ids={session?.contextIds || []}
                  resources={s.resources}
                  onRemove={(id) =>
                    patch({
                      contextIds: session?.contextIds?.filter((item) => item !== id),
                      nativeIds: {},
                    })
                  }
                />
                <ComposerAttachments
                  attachments={attachments}
                  importing={importing}
                  sessionId={session?.id}
                  onRemove={(id) =>
                    setAttachments((current) => current.filter((item) => item.id !== id))
                  }
                />
                <ConversationDraftEditor
                  key={`draft:${session?.id || "new"}`}
                  ref={editorRef}
                  draft={draftStore}
                  sessionId={session?.id}
                  pendingDesignReferences={pendingDesignReferences}
                  onRemoveDesignReference={(id) =>
                    setMentionIds((ids) => ids.filter((value) => value !== id))
                  }
                  resources={[
                    lumoMention,
                    ...a2aSuggestions.map((item) =>
                      session?.kind === "lumo"
                        ? {
                            ...item,
                            description: translate(
                              "由 Lumo 管家派发",
                              "Conversation by Lumo Assistant",
                            ),
                          }
                        : item,
                    ),
                    ...(desktop && session && workflowAssistantEnabled(s)
                      ? [
                          {
                            id: WORKFLOW_CAPTURE,
                            name: translate("需求整理", "Requirement Organization"),
                            kind: "workflow",
                            description: translate(
                              "把当前会话中已完成的任务整理成可复用的工作流",
                              "Organize completed tasks into reusable workflows in the current session",
                            ),
                          },
                        ]
                      : []),
                    ...(workflowsEnabled
                      ? workflows.map((workflow) => ({
                          id: WORKFLOW_MENTION + workflow.id,
                          name: workflow.name,
                          kind: "workflow",
                          description:
                            workflow.description ||
                            translate("按已配置的步骤执行", "Execute on configured steps"),
                        }))
                      : []),
                    {
                      id: "team:auto",
                      name: "team",
                      kind: "team",
                      description: translate(
                        "启动团队协作，自动分配已有角色",
                        "Start team collaboration and automatically assign existing roles",
                      ),
                    },
                    ...computers
                      .filter((t) => !session?.deviceTask && t.online && t.supported)
                      .map((t) => ({
                        id: "device:" + t.deviceId,
                        name: t.deviceName,
                        kind: "device",
                        description:
                          translate("派发到电脑 · ", "Send it to the computer. ") +
                          (t.state?.snapshot.workspaces.find((w) => w.id === t.workspaceId)?.name ||
                            translate(
                              "请先配置执行项目",
                              "Conversation please configure execution project first",
                            )),
                      })),
                    ...resourceSuggestions,
                  ]}
                  mentionSources={mentionSources}
                  onAdd={(kind) => (kind === "file" ? void pickFiles() : setContextKind(kind))}
                  commands={[
                    ...commands,
                    ...(s.reportedCommands[agent?.id || ""] || []).filter(
                      (c) => !commands.some((x) => x.name === c.name),
                    ),
                  ]}
                  members={memberSuggestions}
                  onSubmit={submit}
                  onFiles={addAttachments}
                  placeholder={
                    session?.kind === "lumo"
                      ? translate("告诉 Lumo 你的目标…", "Your goal is being told to Lumo.")
                      : session?.mode === "team"
                        ? canSteer
                          ? translate(
                              "补充要求，团队会自动调整下一步…",
                              "Add requirements to adjust the next step automatically.",
                            )
                          : translate(
                              "描述任务，Agent 会自动分工协作…",
                              "Description of task, Agent automatically divides collaboration...",
                            )
                        : translate(
                            "随心输入，开始一个任务…",
                            "Start a task by freely inputting your requirements.",
                          )
                  }
                />
                <ConversationComposerToolbar
                  session={session}
                  agent={agent}
                  installed={installed}
                  discovery={s.discovery}
                  permission={session?.permissionMode || s.defaultPermissionMode || "auto"}
                  onPermissionChange={(mode) => {
                    void setSessionPermission(session?.id || "", mode).catch((e) =>
                      s.notify(errorText(e)),
                    );
                  }}
                  onPickFiles={() => void pickFiles()}
                  contextKind={contextKind}
                  onContextKindChange={setContextKind}
                  patch={patch}
                  onLeaveAgent={() => {
                    if (session) rememberAgentSelection(session);
                  }}
                  device={
                    session && <DevicePicker session={session} patch={patch} disabled={busy} />
                  }
                  team={
                    session?.mode === "team" ? (
                      <RoleDirectory
                        session={session}
                        disabled={busy}
                        onEdit={(r) =>
                          setEditing(
                            r || {
                              id: uid(),
                              name: "",
                              agentId: agent?.id || "",
                              profileId: "",
                              identity: "",
                              color: "#7b7b7b",
                            },
                          )
                        }
                      />
                    ) : undefined
                  }
                >
                  <VoiceButton composerId={dictation.id} disabled={!canDictate} />
                  <ConversationDraftAction
                    draft={draftStore}
                    hasOtherInput={hasAttachments || references.length > 0}
                    blocked={importing || pendingDesignReferences.length > 0}
                    submitting={submitting}
                    busy={busy}
                    canSteer={canSteer}
                    onStop={() => void s.stop(session?.id)}
                    onSubmit={() => void submit()}
                  />
                </ConversationComposerToolbar>
              </ComposerSurface>
            </>
          )}
        </ConversationComposerFrame>
      </ConversationComposerArea>
      {executionForm && (
        <ExecutionForm
          kind={executionForm}
          onClose={() => setExecutionForm(null)}
          onStart={(command) => {
            setExecutionForm(null);
            void submit(command);
          }}
        />
      )}
      {(editing || roleManagement) &&
      s.roles.find((role) => role.id === (editing?.id || roleManagement?.roleId)) ? (
        <RoleForm
          role={editing || s.roles.find((role) => role.id === roleManagement?.roleId)!}
          onClose={() => {
            setEditing(null);
            useCollaborationNavigation.setState({ roleManagement: undefined });
          }}
        />
      ) : editing ? (
        <RoleForm role={editing} onClose={() => setEditing(null)} />
      ) : null}
    </section>
  );
});
