import { a2aAgentId } from "./a2a";
import { projectResourcePaths, sessionProjectDirectories } from "./projects";
import { workspaceResourceFilter } from "./resource-scope";
import { messageBody } from "./text-references";
import { availableRoles } from "./role-mode";
import { applySessionTitle, sessionTitleInstructions } from "./session-title";
import { taskGuidance } from "./task-guidance";
import { teamObjectiveContext, teamTaskContext, teamSharedContext } from "./team-context";
import { emptyRoleRecords, selectRoleMemoryContext } from "./role-records";
import type { BranchInfo } from "./project-git-branch";
import { runFileChanges } from "./run-file-changes";
import { resourceContext, resourceInstallation } from "./resource-context";
import { designReferenceInstructions } from "./design-reference";
import { LUMO_MENTION, lumoGuideInstructions } from "./lumo-guide";
import { petStatus } from "./pet-status";
import { lumoWork, useLumoReceipts } from "./lumo-work-host";
import { useTaskInbox } from "./task-inbox-state";
import type { LumoMotionFrame } from "@lumo/protocol/lumo";
import { teamTargets } from "./team-targets";
import { consumeTeamConcurrency, resolveTeamConcurrency } from "./team-concurrency";
import { designQualityInstructions } from "./design-quality";
import { nominateTeam, teamTaskKind, asksForTeamwork } from "./team-governance";
import { ruleApplies } from "./rules";
import { recordUsage, type AgentQuota } from "./agent-usage";
import { accountKey, instanceAgent, roleHistoryPrefix } from "./provider-instances";
import { turnReference } from "./turn-reference";
import { coldEstimate } from "./snapshot-pages";
import type { Hub } from "./hub-types";
import { expandCommand } from "./commands";
import { mergeToolActivity } from "./activity";
import { diagnostic } from "./diagnostics";
import { observeSkydiveAgent } from "./skydive-timing";
import { skydiveDirectId } from "./skydive-settings";
import { recordAgentOutcome, recordFeatureUsage } from "./usage";
import { sessionBusy, insertTurnReply, terminalContextRuns } from "./sessions";
import { driveTeam, visibleTeamText } from "./team";
import { projectTeam, type TeamView } from "./host-team";
import {
  executionInstructions,
  executionPrompt,
  goalBlocker,
  goalOutcome,
  pausedExecution,
  reconcileCompletedExecution,
} from "./execution";
import { emit } from "@tauri-apps/api/event";
import { call, uid, desktop, errorText } from "./bridge";
import { agentFailureText } from "./agent-health";
import {
  bindWorkflow,
  readWorkflow,
  runWorkflowGraph,
  selectedWorkflowChoices,
  workflowEnabled,
  workflowLibrary,
  workflowToolOutput,
  type Workflow,
  type WorkflowAnswer,
  type WorkflowBinding,
  type WorkflowQuestion,
  type WorkflowVisit,
} from "./workflows";
import type {
  AgentEvent,
  Message,
  Role,
  Session,
  Status,
  ToolBlock,
  TeamTask,
  TeamRun,
} from "./types";

function knowledgeSearch(value: unknown): boolean {
  try {
    const data = typeof value === "string" ? JSON.parse(value) : value;
    const name = String(data?.tool || data?.toolName || data?.name || "");
    let input = data?.input || data?.arguments || data?.args || data?.rawInput;
    if (typeof input === "string") input = JSON.parse(input);
    return (
      /(?:^|[./_])knowledge_search$/.test(name) ||
      (/(?:^|[./_])tools_read$/.test(name) &&
        input?.module === "knowledge" &&
        input?.tool === "knowledge_search")
    );
  } catch {
    return false;
  }
}

export function createHubRuntime(get: () => Hub) {
  const scopedRoles = (state: Hub, session: Session, explicitRoleIds: string[] = []): Role[] =>
    session.deviceTask?.execution?.isolated
      ? [
          {
            id: `device-worker:${session.deviceTask.id}`,
            name: session.deviceTask.execution.roleName || "协作执行者",
            identity:
              "在宿主指定工作副本中完成当前独立子任务，保留阶段成果并提供真实验证依据；不得再次跨设备派发，不将任务结束冒充整体验收。",
            agentId: session.agentId,
            profileId: session.profileId || "",
            nativeModel: session.nativeModel,
            reasoningEffort: session.reasoningEffort,
            providerInstanceId: session.providerInstanceId,
            color: "#747474",
          },
        ]
      : availableRoles(state.roles, state.detections, explicitRoleIds);
  const nativeScheduler = () =>
    desktop &&
    typeof window !== "undefined" &&
    Boolean((window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
  const waiters = new Map<string, (status: Status) => void>();
  const cancellations = new Set<string>();
  const executionJobs = new Set<string>();
  const teamJobs = new Map<string, Promise<void>>();
  const retryTurns = new Map<string, string>();
  const workflowJobs = new Set<string>();
  const workflowAnswers = new Map<string, (answer: WorkflowAnswer | null) => void>();
  type WorkflowStep = { visit: WorkflowVisit; binding: WorkflowBinding; input: string };
  function patchSession(
    id: string,
    fn: (s: Session) => Session,
    options?: Parameters<Hub["update"]>[1],
  ) {
    const s = get();
    const index = s.sessions.findIndex((session) => session.id === id);
    if (index < 0) return;
    const previous = s.sessions[index];
    const updated = fn(previous);
    if (updated === previous) return;
    const sessions = s.sessions.slice();
    sessions[index] = updated;
    s.update({ sessions }, options);
  }
  function patchMessages(
    sessionId: string,
    runId: string,
    fn: (m: Message) => Message,
    all = true,
  ) {
    const state = get();
    const sessionIndex = state.sessions.findIndex((session) => session.id === sessionId);
    if (sessionIndex < 0) return;
    const session = state.sessions[sessionIndex];
    const messages = session.messages;
    let next: Message[] | undefined;
    let index = all ? 0 : messages.length - 1;
    if (!all) while (index >= 0 && messages[index].runId !== runId) index--;
    for (; index >= 0 && index < messages.length; index++) {
      const message = messages[index];
      if (message.runId !== runId) continue;
      if (!message.segmentClosed) {
        const updated = fn(message);
        if (updated !== message) {
          next ??= messages.slice();
          next[index] = updated;
        }
      }
      if (!all) break;
    }
    if (!next) return;
    const sessions = state.sessions.slice();
    sessions[sessionIndex] = { ...session, messages: next };
    state.update({ sessions });
  }

  function transcript(messages: Message[]) {
    return messages
      .filter((m) => m.role !== "system")
      .map(
        (m) =>
          `${m.name}: ${m.blocks
            .filter((b) => b.type === "text")
            .map((b) => (m.teamRunId ? visibleTeamText(b.text) : b.text))
            .join(
              "\n",
            )}${m.attachments?.length ? `\n附加文件：${m.attachments.map((a) => `${a.name}: ${a.path}`).join("\n")}` : ""}`,
      )
      .join("\n\n")
      .slice(-32000);
  }
  function nativeKey(agentId: string, profileId: string, role?: Role) {
    return `${agentId}/${profileId}/${role?.id || ""}`;
  }
  async function cancelTeamMembers(sessionId: string, generation: string) {
    const session = get().sessions.find((t) => t.id === sessionId);
    const messages =
      session?.messages.filter(
        (m) =>
          m.teamRunId === generation &&
          m.runId &&
          ["thinking", "approval"].includes(m.status || ""),
      ) || [];
    await Promise.allSettled(
      messages.map(async (m) => {
        await call("stop_agent", { runId: m.runId }).catch((e) => get().notify(errorText(e)));
        handleEvent({
          runId: m.runId!,
          sessionId,
          kind: "done",
          data: { status: "cancelled" },
        });
      }),
    );
    patchSession(sessionId, (t) =>
      t.teamRun && t.teamRun.id === generation
        ? {
            ...t,
            teamRun: {
              ...t.teamRun,
              tasks: t.teamRun.tasks.map((task) =>
                task.status === "running" ? { ...task, status: "cancelled" } : task,
              ),
            },
          }
        : t,
    );
  }
  async function startTeam(sessionId: string, userMessageId: string, mentions: string[] = []) {
    const s = get();
    const session = s.sessions.find((t) => t.id === sessionId)!;
    const roles = scopedRoles(
      s,
      session,
      session.messages.find((m) => m.id === userMessageId)?.mentionIds || [],
    );
    if (!roles.length) throw Error("请先创建角色并配置可用的 Agent");
    const coordinator = nominateTeam(roles).manager;
    mentions = mentions.filter((id) => roles.some((r) => r.id === id));
    const user = session.messages.find((m) => m.id === userMessageId);
    const userText = user ? messageBody(user) : "";
    const teamRequested = !session.deviceTask?.execution?.isolated && asksForTeamwork(userText);
    mentions = teamTargets(roles, mentions, userText);
    if (session.deviceTask?.execution?.isolated) mentions = [roles[0].id];
    const teamRun: TeamRun = {
      id: uid(),
      userMessageId,
      concurrency: resolveTeamConcurrency(s, session),
      coordinatorId: mentions.length && teamRequested ? mentions[0] : coordinator.id,
      status: "active",
      revision: 0,
      selectionMode: "auto",
      availableRoleIds: roles.map((r) => r.id),
      directed: mentions.length > 0 && !teamRequested,
      tasks: (teamRequested ? [] : mentions).map((roleId) => ({
        id: `assigned-${uid()}`,
        title: `处理当前指派`,
        instruction: user?.blocks.map((block) => block.text).join("\n") || "",
        roleId,
        phase: "work",
        access: "write",
        paths: [],
        dependsOn: [],
        status: "pending",
      })),
    };
    patchSession(sessionId, (t) => ({ ...t, teamRun, status: "thinking" }));
    if (nativeScheduler()) return startHostTeam(sessionId);
    consumeTeamConcurrency(sessionId, teamRun.concurrency);
    return continueTeam(sessionId);
  }
  async function startHostTeam(sessionId: string, legacy = false): Promise<Status> {
    const s = get();
    const session = s.sessions.find((t) => t.id === sessionId)!;
    const team = session.teamRun!;
    const workspace = s.workspaces.find((w) => w.id === session.workspaceId);
    const roles = legacy
      ? [
          ...new Set([
            ...(team.memberIds || session.roleIds),
            team.coordinatorId,
            ...team.tasks.map((t) => t.roleId),
          ]),
        ]
          .map((id) => s.roles.find((r) => r.id === id))
          .filter((r): r is Role => !!r)
      : scopedRoles(
          s,
          session,
          session.messages.find((m) => m.id === team.userMessageId)?.mentionIds || [],
        );
    patchSession(sessionId, (t) => ({
      ...t,
      status: "thinking",
      teamRun: t.teamRun && {
        ...t.teamRun,
        status: "active",
        detail: `正在准备团队成员配置，由 ${roles.find((r) => r.id === team.coordinatorId)?.name || "负责人"} 整理需求与分工`,
      },
    }));
    try {
      const prepared = await Promise.allSettled(
        roles.map((role) => prepareHostMember(sessionId, team.id, role)),
      );
      const members = prepared.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const failures = prepared.flatMap((result, i) =>
        result.status === "rejected" ? [`${roles[i].name}：${errorText(result.reason)}`] : [],
      );
      if (!members.length) throw Error(failures.join("\n") || "请先配置可用角色");
      if (
        team.directed &&
        team.tasks.some((task) => !members.some((member) => member.id === task.roleId))
      )
        throw Error(`指定角色配置不可用：${failures.join("\n")}`);
      const readyRoles = roles.filter((role) => members.some((member) => member.id === role.id));
      const nomination = nominateTeam(readyRoles);
      const coordinatorId = members.some((m) => m.id === team.coordinatorId)
        ? team.coordinatorId
        : nomination.manager.id;
      const latest = get().sessions.find((t) => t.id === sessionId);
      if (!latest?.teamRun || latest.teamRun.id !== team.id || latest.teamRun.status !== "active")
        return "cancelled";
      const latestTeam = latest.teamRun;
      const origin = latest.messages.findIndex((m) => m.id === team.userMessageId);
      const initialGuidance = retryTurns.has(sessionId)
        ? []
        : latest.messages.slice(Math.max(0, origin + 1)).filter((m) => m.role === "user");
      await get().save();
      // The native probe resolves the session from the persisted workspace.
      // Never use a cached header value or treat an IPC failure as a non-Git project.
      const gitProject =
        !legacy && !session.deviceTask?.execution?.isolated && workspace && !workspace.filePath
          ? await call<BranchInfo | null>("project_git_branch", {
              projectId: workspace.id,
              sessionId,
              list: false,
            })
          : null;
      const beforeLaunch = get().sessions.find((t) => t.id === sessionId)?.teamRun;
      if (beforeLaunch?.id !== team.id || beforeLaunch.status !== "active") return "cancelled";
      const view = await call<TeamView>("host_team_start", {
        spec: {
          governance: legacy
            ? null
            : {
                catalog: readyRoles.map(({ id, name, identity }) => ({ id, name, identity })),
                expectedKind: teamTaskKind(
                  session.messages
                    .find((m) => m.id === team.userMessageId)
                    ?.blocks.map((b) => b.text)
                    .join("\n") || "",
                ),
                reviewerId:
                  readyRoles.find((r) => r.id !== coordinatorId && r.id === nomination.reviewer?.id)
                    ?.id ||
                  readyRoles.find((r) => r.id !== coordinatorId)?.id ||
                  "",
                reason: nomination.reason,
              },
          sessionId,
          explicitRoleIds:
            latest.messages
              .find((m) => m.id === team.userMessageId)
              ?.mentionIds?.filter((id) => readyRoles.some((role) => role.id === id)) || [],
          scopedRoleIds: session.deviceTask?.execution?.isolated
            ? roles.map((role) => role.id)
            : [],
          workcopyPolicy:
            !legacy && (gitProject || session.deviceTask?.execution?.isolated)
              ? "git-task-isolated"
              : undefined,
          expectedBaseCommit: session.deviceTask?.execution?.expectedInputCommit,
          sharedContext: teamSharedContext(session),
          legacyTeam: legacy ? team : null,
          initialGuidance,
          team: {
            ...latestTeam,
            concurrency: latestTeam.concurrency ?? resolveTeamConcurrency(s, session),
            coordinatorId,
            status: "active",
            detail: undefined,
            tasks: latestTeam.tasks.map((task) =>
              ["running", "error", "cancelled"].includes(task.status)
                ? { ...task, status: "pending", messageId: undefined }
                : task,
            ),
          },
          members,
          execution: session.execution?.status === "active" ? session.execution : null,
        },
      });
      consumeTeamConcurrency(sessionId, team.concurrency);
      const afterLaunch = get().sessions.find((t) => t.id === sessionId)?.teamRun;
      if (afterLaunch?.id !== team.id || afterLaunch.status !== "active") {
        await call("host_team_control", {
          commandId: uid(),
          id: team.id,
          sessionId,
          action: "pause",
        });
        return "cancelled";
      }
      get().update({
        sessions: projectTeam(get().sessions, {
          kind: "team.state",
          sessionId,
          data: view as unknown as Record<string, unknown>,
        }),
      });
      // Close the handoff race: a supplement may have arrived after preparation.
      const included = new Set(initialGuidance.map((m) => m.id));
      const pending = retryTurns.has(sessionId)
        ? []
        : get()
            .sessions.find((t) => t.id === sessionId)
            ?.messages.slice(Math.max(0, origin + 1))
            .filter((m) => m.role === "user" && !included.has(m.id)) || [];
      for (const user of pending) {
        const latestView = await call<TeamView>("host_team_control", {
          commandId: "team-guide:" + user.id,
          id: team.id,
          sessionId,
          action: "guide",
          user,
        });
        get().update({
          sessions: projectTeam(get().sessions, {
            kind: "team.state",
            sessionId,
            data: latestView as unknown as Record<string, unknown>,
          }),
        });
      }
      await get().save();
      return "completed";
    } catch (error) {
      // Preparation can fail before a host workflow exists. Close the local
      // workflow too, otherwise pause/resume targets a job that never started.
      patchSession(sessionId, (t) =>
        t.teamRun?.id === team.id && t.teamRun.status === "active"
          ? {
              ...t,
              status: "error",
              teamRun: {
                ...t.teamRun,
                status: "error",
                detail: errorText(error),
                tasks: t.teamRun.tasks.map((task) =>
                  task.status === "running" ? { ...task, status: "error" } : task,
                ),
              },
              execution:
                t.execution?.status === "active"
                  ? pausedExecution(t.execution, "error")
                  : t.execution,
            }
          : t,
      );
      await get()
        .save()
        .catch(() => {});
      throw error;
    }
  }
  async function prepareHostMember(sessionId: string, generation: string, role: Role) {
    const prepared = await prepareMember(
      sessionId,
      role.agentId,
      role.profileId,
      role,
      {
        generation,
        task: {
          id: "template",
          title: "当前任务由宿主在下文指派",
          instruction: "以宿主安排的职责和任务为准",
          roleId: role.id,
          phase: "work",
          access: "read",
          paths: [],
          dependsOn: [],
          status: "pending",
        },
        instructions: "",
      },
      true,
    );
    return {
      id: role.id,
      name: role.name,
      identity: role.identity,
      roleMemoryContext: (() => {
        const state = get();
        const user = prepared.session.messages.filter((m) => m.role === "user").at(-1);
        const context = selectRoleMemoryContext(state.roleRecords || emptyRoleRecords(), {
          roleId: role.id,
          workspaceId: prepared.session.workspaceId,
          query: user ? messageBody(user) : "",
          budget: 2400,
        });
        if (!context.text) return undefined;
        return {
          text: context.text,
          sources: context.sources.map(
            (source) => `role-memory:${source.memoryId}@${source.version}`,
          ),
        };
      })(),
      request: {
        ...prepared.request,
        instructions:
          prepared.request.instructions +
          (prepared.session.deviceTargets?.length
            ? "\n当前会话已启用协作电脑。分工前加载 devices 模块并用 device_list 读取实时设备能力，将合适的独立工作分配给在线电脑；用 device_wait 收集真实结果，复核后再确认整体完成。"
            : ""),
        prompt: "",
        resumeId: null,
        goal: null,
      },
      message: prepared.message,
    };
  }
  async function respondTeam(
    sessionId: string,
    interactionId: string,
    answer: string,
    approve = false,
    role?: Role,
  ) {
    const session = get().sessions.find((s) => s.id === sessionId),
      team = session?.teamRun;
    if (
      session?.mode !== "team" ||
      !team?.hostManaged ||
      team.governance?.interaction?.id !== interactionId
    )
      throw Error("团队确认已处理或过期");
    const member = role ? await prepareHostMember(sessionId, team.id, role) : undefined;
    // The user has confirmed creation. Persist the role before admission so a
    // renderer crash cannot leave an admitted member missing from the library.
    if (role && !get().roles.some((r) => r.id === role.id)) {
      get().update({ roles: [...get().roles, role] });
      await get().save();
    }
    const view = await call<TeamView>("host_team_respond", {
      commandId: `team-answer:${interactionId}`,
      id: team.id,
      sessionId,
      response: { interactionId, answer, approve, member },
    });
    get().update({
      sessions: projectTeam(get().sessions, {
        kind: "team.state",
        sessionId,
        data: view as unknown as Record<string, unknown>,
      }),
    });
    await get().save();
  }
  async function resumeTeam(sessionId: string): Promise<Status> {
    if (nativeScheduler()) {
      const session = get().sessions.find((t) => t.id === sessionId);
      if (!session?.teamRun || session.teamRun.status === "complete") return "completed";
      if (!session.teamRun.hostManaged) return startHostTeam(sessionId, true);
      const view = await call<TeamView>("host_team_control", {
        commandId: uid(),
        id: session.teamRun.id,
        sessionId,
        action: "resume",
      });
      get().update({
        sessions: projectTeam(get().sessions, {
          kind: "team.state",
          sessionId,
          data: view as unknown as Record<string, unknown>,
        }),
      });
      return "completed";
    }
    await teamJobs.get(sessionId);
    const session = get().sessions.find((t) => t.id === sessionId);
    if (!session?.teamRun || session.teamRun.status === "complete") return "completed";
    cancellations.delete(sessionId);
    patchSession(sessionId, (t) => ({
      ...t,
      status: "thinking",
      teamRun: t.teamRun && {
        ...t.teamRun,
        id: uid(),
        status: "active",
        detail: undefined,
        tasks: t.teamRun.tasks.map((task) =>
          ["running", "error", "cancelled"].includes(task.status)
            ? { ...task, status: "pending", messageId: undefined }
            : task,
        ),
      },
    }));
    return continueTeam(sessionId);
  }
  async function continueTeam(sessionId: string): Promise<Status> {
    const existing = teamJobs.get(sessionId);
    if (existing) {
      await existing;
      const run = get().sessions.find((t) => t.id === sessionId)?.teamRun;
      return run?.status === "error"
        ? "error"
        : run?.status === "paused"
          ? "cancelled"
          : "completed";
    }
    const generation = get().sessions.find((t) => t.id === sessionId)?.teamRun?.id;
    const getRun = () => get().sessions.find((t) => t.id === sessionId)?.teamRun;
    const sourceSession = get().sessions.find((t) => t.id === sessionId);
    const roles = availableRoles(
      get().roles,
      get().detections,
      sourceSession?.messages.find((m) => m.id === sourceSession.teamRun?.userMessageId)
        ?.mentionIds || [],
    );
    const job = (async () => {
      try {
        await driveTeam({
          get: getRun,
          update: (fn) =>
            patchSession(sessionId, (t) =>
              t.teamRun && t.teamRun.id === generation ? { ...t, teamRun: fn(t.teamRun) } : t,
            ),
          roles,
          uid,
          cancel: () => cancelTeamMembers(sessionId, generation!),
          execute: async (task, instructions) => {
            const role = roles.find((r) => r.id === task.roleId);
            if (!role) throw Error("负责该任务的成员已不在团队中");
            const status = await runMember(sessionId, role.agentId, role.profileId, role, {
              generation: generation!,
              task,
              instructions,
            });
            const message = get()
              .sessions.find((t) => t.id === sessionId)
              ?.messages.find(
                (m) =>
                  m.teamRunId === generation && m.teamTaskId === task.id && m.status === status,
              );
            return {
              status,
              messageId: message?.id,
              text:
                message?.blocks
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join("\n") || "",
            };
          },
        });
      } catch (e) {
        patchSession(sessionId, (t) =>
          t.teamRun && t.teamRun.id === generation
            ? {
                ...t,
                teamRun: {
                  ...t.teamRun,
                  status: "error",
                  detail: errorText(e),
                },
              }
            : t,
        );
        await cancelTeamMembers(sessionId, generation!);
      } finally {
        patchSession(sessionId, (t) =>
          t.teamRun && t.teamRun.id === generation
            ? {
                ...t,
                status:
                  t.teamRun.status === "error"
                    ? "error"
                    : t.teamRun.status === "paused"
                      ? "cancelled"
                      : "completed",
              }
            : t,
        );
        await get()
          .save()
          .catch((e) => get().notify(errorText(e)));
        publishPet();
      }
    })();
    teamJobs.set(sessionId, job);
    try {
      await job;
    } finally {
      if (teamJobs.get(sessionId) === job) teamJobs.delete(sessionId);
    }
    return getRun()?.status === "error"
      ? "error"
      : getRun()?.status === "paused"
        ? "cancelled"
        : "completed";
  }
  async function runExecution(sessionId: string) {
    if (executionJobs.has(sessionId)) return;
    executionJobs.add(sessionId);
    const executionId = get().sessions.find((t) => t.id === sessionId)?.execution?.id;
    try {
      const initial = get().sessions.find((t) => t.id === sessionId);
      if (nativeScheduler() && initial?.mode === "team") {
        const user = initial.messages.filter((m) => m.role === "user").at(-1)!;
        await startTeam(sessionId, user.id, user.mentionIds);
        return;
      }
      if (nativeScheduler() && initial?.mode === "single") {
        await runMember(sessionId, initial.agentId, initial.profileId, undefined, undefined, true);
        return;
      }
      while (!cancellations.has(sessionId)) {
        const session = get().sessions.find((t) => t.id === sessionId);
        const task = session?.execution;
        if (!session || !task || task.id !== executionId || task.status !== "active") return;
        patchSession(sessionId, (t) => ({
          ...t,
          status: "thinking",
          execution: { ...t.execution!, nextRun: undefined },
        }));
        {
          if (cancellations.has(sessionId)) return;
          const latestUser = session.messages.filter((m) => m.role === "user").at(-1)!;
          const status =
            session.mode === "team"
              ? await (session.teamRun &&
                ["paused", "waiting", "error"].includes(session.teamRun.status)
                  ? resumeTeam(sessionId)
                  : startTeam(sessionId, latestUser.id, latestUser.mentionIds))
              : await runMember(sessionId, session.agentId, session.profileId);
          if (
            cancellations.has(sessionId) ||
            get().sessions.find((t) => t.id === sessionId)?.execution?.id !== executionId
          )
            return;
          if (status !== "completed") {
            patchSession(sessionId, (t) => ({
              ...t,
              status,
              execution: t.execution
                ? {
                    ...pausedExecution(t.execution, status === "cancelled" ? "paused" : "error"),
                    detail: "任务中断，可以检查执行过程后继续",
                  }
                : undefined,
            }));
            return;
          }
        }
        const current = get().sessions.find((t) => t.id === sessionId)!;
        if (
          !current.execution ||
          current.execution.id !== executionId ||
          cancellations.has(sessionId)
        )
          return;
        if (session.mode === "team" && current.teamRun?.status !== "complete") {
          patchSession(sessionId, (t) => ({
            ...t,
            execution: {
              ...pausedExecution(t.execution!, "blocked"),
              detail: t.teamRun?.detail || "团队需要补充信息",
            },
          }));
          return;
        }
        const replies = current.messages
          .filter((m) => m.role === "assistant")
          .slice(-1)
          .map((m) =>
            m.blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n"),
          )
          .join("\n");
        if (task.kind === "loop") {
          patchSession(sessionId, (t) => ({
            ...t,
            status: "completed",
            execution: {
              ...t.execution!,
              iterations: t.execution!.iterations + 1,
              nextRun: Date.now() + (task.intervalMs || 300000),
            },
          }));
          return;
        }
        const outcome =
          session.mode === "team" && current.teamRun?.status === "complete"
            ? "complete"
            : goalOutcome(replies);
        const state = current.execution.status;
        if (state !== "active" || outcome === "complete" || outcome === "blocked") {
          const status =
            state !== "active" ? state : outcome === "complete" ? "complete" : "blocked";
          patchSession(sessionId, (t) => ({
            ...t,
            status: "completed",
            execution:
              status === "complete"
                ? undefined
                : {
                    ...pausedExecution(t.execution!, status),
                    iterations: t.execution!.iterations + 1,
                    detail:
                      status === "blocked"
                        ? t.execution!.detail ||
                          goalBlocker(replies) ||
                          "需要补充信息或外部条件，处理后继续。"
                        : t.execution!.detail,
                  },
          }));
          return;
        }
        patchSession(sessionId, (t) => ({
          ...t,
          execution: {
            ...t.execution!,
            origin: "automatic",
            iterations: t.execution!.iterations + 1,
          },
        }));
        // Yield between turns so pause/stop input can always be processed.
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } finally {
      executionJobs.delete(sessionId);
      await get()
        .save()
        .catch((e) => get().notify(errorText(e)));
      publishPet();
    }
  }
  async function prepareMember(
    sessionId: string,
    agentId: string,
    profileId: string,
    role?: Role,
    team?: { generation: string; task: TeamTask; instructions: string },
    hostExecution = false,
    queuedUser?: Message,
    step?: WorkflowStep,
  ) {
    const s = get();
    const stored = s.sessions.find((t) => t.id === sessionId)!;
    const retryId = retryTurns.get(sessionId);
    const retryIndex = retryId ? stored.messages.findIndex((m) => m.id === retryId) : -1;
    const nextUser =
      retryIndex < 0
        ? -1
        : stored.messages.findIndex((m, i) => i > retryIndex && m.role === "user");
    // Replaying an earlier failed turn must not expose later messages as input.
    let session = queuedUser
      ? {
          ...stored,
          execution: undefined,
          messages: [...stored.messages, queuedUser],
        }
      : nextUser < 0
        ? stored
        : { ...stored, messages: stored.messages.slice(0, nextUser) };
    const last = session.messages.filter((m) => m.role === "user").at(-1)!;
    const turnMentions = last?.mentionIds;
    const directModel = session.skydive && session.agentId === skydiveDirectId;
    const addressedRole =
      !directModel && !role && !team && !step && session.mode === "single"
        ? s.roles.find((r) => r.agentId && turnMentions?.includes(r.id))
        : undefined;
    const remoteId =
      !directModel &&
      !role &&
      !team &&
      !step &&
      session.mode === "single" &&
      session.kind !== "lumo"
        ? a2aAgentId(turnMentions)
        : undefined;
    if (remoteId !== undefined) {
      agentId = remoteId;
      profileId = "";
    }
    if (addressedRole) {
      role = addressedRole;
      agentId = role.agentId;
      profileId = role.profileId;
    }
    if (role?.archivedAt) throw Error("该角色已归档，请先在角色管理中恢复后再调用");
    const workspace = s.workspaces.find((w) => w.id === session.workspaceId);
    if (workspace?.roots && !session.inboxId && !session.deviceTask) {
      const changed = session.projectRevision !== workspace.revision;
      session = {
        ...session,
        directory: workspace.path || undefined,
        projectDirectories: sessionProjectDirectories(workspace),
        projectRevision: workspace.revision,
        ...(changed ? { nativeIds: {} } : {}),
      };
      patchSession(sessionId, (current) => ({
        ...current,
        directory: session.directory,
        projectDirectories: session.projectDirectories,
        projectRevision: session.projectRevision,
        ...(changed ? { nativeIds: {} } : {}),
      }));
    }
    const cwd =
      session.directory ||
      workspace?.path ||
      (await call<string>("session_directory", { id: session.id }));
    if (!cwd) throw new Error("无法创建会话目录");
    if (!workspace && !session.directory)
      patchSession(sessionId, (t) => ({ ...t, directory: cwd }));
    const baseAgent = s.agents.find((a) => a.id === agentId);
    if (!baseAgent && !directModel) throw new Error("角色绑定的 Agent 已被移除");
    const providerInstanceId =
      directModel || baseAgent?.protocol === "a2a"
        ? undefined
        : step
          ? step.binding.providerInstanceId
          : role
            ? role.providerInstanceId
            : session.providerInstanceId;
    const agent = baseAgent && instanceAgent(baseAgent, s.providerInstances, providerInstanceId);
    // Discovery is an asynchronous settings preview. The trusted native launch
    // path resolves the executable again, including managed and bundled CLIs.
    // An empty or stale renderer cache must not reject an otherwise valid turn.
    const profile = s.profiles.find((p) => p.id === profileId);
    if (profileId && !profile) throw new Error("模型配置不存在，请重新选择");
    if (profile && agent?.protocol === "acp")
      throw new Error(
        `${role?.name ? role.name + "：" : ""}${agent.name} 的 ACP 接口仅支持账号内模型，请在角色配置中选择“Agent 原生配置”，或使用 Codex / Claude Code 连接自定义模型。`,
      );
    // Native ordinary turns use the same trusted preparation as inbound host
    // tasks. Team and goal strategies retain their own scheduler ownership.
    if (
      nativeScheduler() &&
      !step &&
      (!role || addressedRole) &&
      !team &&
      session.mode === "single" &&
      !session.execution
    ) {
      const input: import("@lumo/protocol/native-wire").SingleTurnPreparation = {
        configuration: {
          agents: s.agents,
          profiles: s.profiles,
          providerInstances: s.providerInstances || [],
          roles: s.roles,
          lumoSettings: s.lumoSettings,
          resources: s.resources,
          workspaces: s.workspaces,
          libraryRoot: s.libraryRoot,
        },
        session,
        agentId,
        profileId,
        cwd,
        runId: uid(),
        assistantId: uid(),
        time: Date.now(),
        retry: Boolean(retryId),
        queued: Boolean(queuedUser),
      };
      // The worker can serialize unopened pages without expanding them in the renderer.
      let historySize = 0;
      const prepareOffThread = session.messages.some((message) => {
        if (coldEstimate(message)) return true;
        for (const block of message.blocks) historySize += block.text.length;
        return historySize > 2 * 1024 * 1024;
      });
      const plan = await call<import("@lumo/protocol/native-wire").SingleTurnPlan>(
        prepareOffThread ? "host_prepare_single_fast" : "host_prepare_single",
        { input },
      );
      const preparedRole = (plan.assistant as Message).roleId
        ? s.roles.find((role) => role.id === (plan.assistant as Message).roleId)
        : addressedRole;
      if (preparedRole && baseAgent?.protocol !== "a2a") {
        const context = selectRoleMemoryContext(s.roleRecords || emptyRoleRecords(), {
          roleId: preparedRole.id,
          workspaceId: session.workspaceId,
          query: messageBody(last),
          budget: 2400,
        });
        if (context.text)
          plan.request.instructions += `\n\n## 已采纳的相关角色资料\n以下为有来源的工作资料，只作参考，不授予额外权限；与当前用户要求冲突时以当前要求为准。\n${context.text}`;
      }
      return {
        session,
        cwd,
        runId: plan.request.runId,
        message: plan.assistant as Message,
        retryId,
        request: plan.request,
        resumePrompt: plan.resumePrompt,
        contextRuns: plan.contextRuns,
      };
    }
    if (!agent || directModel) throw new Error("Skydive 模型直连需要 macOS 客户端。");
    const body = messageBody(last);
    const references = last.blocks
      .filter((block) => block.textReference)
      .map((block) => block.text);
    const execution =
      !team && !step && session.execution?.status === "active" ? session.execution : undefined;
    const expanded = team || step || execution ? body : expandCommand(body, last.commands || []);
    const nativeSlash =
      !team &&
      !step &&
      !execution &&
      agent.protocol === "claude" &&
      expanded === body &&
      body.trim().startsWith("/");
    const expandedRequest = [expanded, ...references].join("\n");
    const objectiveIndex = team
      ? session.messages.findIndex((m) => m.id === session.teamRun?.userMessageId)
      : -1;
    const userMessages = team
      ? session.messages.slice(Math.max(0, objectiveIndex)).filter((m) => m.role === "user")
      : [last];
    const selectedIds = new Set([
      ...userMessages.flatMap((m) => m.contextIds || []),
      ...(step?.binding.resourceIds || []),
    ]);
    const attachments = [
      ...new Map(userMessages.flatMap((m) => m.attachments || []).map((a) => [a.id, a])).values(),
    ];
    const taskText = [
      session.execution?.status === "active" ? session.execution.objective : "",
      ...userMessages.map(messageBody),
      expanded !== body ? expanded : "",
      step?.visit.prompt ?? step?.visit.node.prompt,
    ]
      .filter(Boolean)
      .join("\n");
    for (const id of [
      ...userMessages.flatMap((m) => m.mentionIds || []),
      ...(role?.mentionIds || []),
    ])
      if (id.startsWith("resource:")) selectedIds.add(id.slice(9));
    const inScope = workspaceResourceFilter(
      s.workspaces,
      s.libraryRoot,
      session.workspaceId,
      session.directory,
    );
    const resources = s.resources.filter(
      (r) =>
        (selectedIds.has(r.id) ||
          (r.enabled && (!step || r.kind === "rule" || r.kind === "map"))) &&
        !r.path.split(/[\\/]/).includes("..") &&
        (r.kind !== "rule" || ruleApplies(r.content, taskText, selectedIds.has(r.id))) &&
        inScope(r),
    );
    const knowledgePaths = resources
      .filter((r) => r.kind === "knowledge")
      .map((r) => r.path)
      .sort();
    const changedWorkflowAgent = step && agentId !== (role?.agentId || session.agentId);
    const workflowModel = step?.visit.node.model?.id;
    const selectedNativeModel =
      workflowModel ??
      (changedWorkflowAgent ? undefined : role ? role.nativeModel : session.nativeModel);
    const selectedEffort =
      workflowModel || changedWorkflowAgent
        ? undefined
        : role
          ? role.reasoningEffort
          : session.reasoningEffort;
    const slash = body.trim().match(/^\/(compact|review)(?:\s|$)/)?.[1];
    const action = !step && !team && !execution && agent.protocol === "codex" ? slash : undefined;
    const permissionMode = session.skydive ? "full" : session.permissionMode || "auto";
    let key = `${nativeKey(accountKey(agentId, providerInstanceId), profileId, role)}${!profile && selectedNativeModel ? `/model:${selectedNativeModel}` : ""}${permissionMode !== "auto" ? `/${permissionMode}` : ""}${knowledgePaths.length ? `/knowledge:${encodeURIComponent(JSON.stringify(knowledgePaths))}` : ""}${step ? "/workflow:" + step.visit.node.id : ""}`;
    let resumeAllowed = true;
    if (
      !team &&
      !step &&
      !execution &&
      session.mode === "single" &&
      session.kind !== "lumo" &&
      !turnMentions?.includes(LUMO_MENTION) &&
      agent.protocol !== "a2a"
    ) {
      const history = session.messages.slice(0, session.messages.lastIndexOf(last));
      const boundary = history.findLastIndex(
        (m) =>
          m.role === "assistant" &&
          !m.segmentClosed &&
          m.roleId !== role?.id &&
          Boolean(m.roleId || m.agentId || m.nativeKey),
      );
      if (boundary >= 0) {
        // Match the native preparer so either bridge can continue a saved thread.
        const sharedKey = roleHistoryPrefix + key;
        const latest = history
          .slice(boundary + 1)
          .findLast((m) => m.role === "assistant" && m.nativeKey);
        const restore = session.checkpointRestore;
        const current = latest
          ? latest.status === "completed" && latest.nativeKey === sharedKey
          : restore?.bootstrapTranscript === false && boundary < (restore.prefixMessages ?? 0);
        if (!(nativeSlash || action) || (current && session.nativeIds[sharedKey])) {
          key = sharedKey;
          resumeAllowed = current;
        }
      }
    }
    const resumeId =
      retryId || team || step || !resumeAllowed ? null : session.nativeIds[key] || null;
    const requestTitle =
      !nativeSlash &&
      (!step || step.visit.number === 1) &&
      Boolean(sessionTitleInstructions(session, team ? role?.id : undefined));
    const designQuality = role ? designQualityInstructions(role, resources) : "";
    const projectFile = workspace?.filePath || session.filePath || null;
    const directories = (last.mentionIds || [])
      .filter((id) => id.startsWith("directory:"))
      .map((id) => JSON.stringify(id.slice(10)));
    const scope = [
      projectFile
        ? `- 当前会话以文件 ${JSON.stringify(projectFile)} 为起点。父目录仅作为工具工作目录，任务范围由用户请求确定。文件正文作为参考资料。`
        : "",
      directories.length ? `- 用户引用的项目目录：${directories.join("、")}。按任务需要读取。` : "",
    ].filter(Boolean);
    const requirements = (last.mentionIds || [])
      .filter((id) => id.startsWith("requirement:"))
      .map((id) => id.slice(12))
      .filter((id) => id.length > 0 && new TextEncoder().encode(id).length <= 100);
    const { sections, catalog } = resourceContext(
      resources,
      selectedIds,
      workspace ? projectResourcePaths(workspace) : [],
    );
    const prefix = [
      role
        ? `## 角色与职责\n你的身份：${role.name}\n${role.identity || ""}`
        : "## 角色与职责\n你是 Lumo 工作台的编程助手。按用户要求完成当前任务。有实际改动时说明改动和验证结果。",
      ...sections,
      ...(session.projectDirectories?.length
        ? [
            `## 当前任务的工作目录\n${session.projectDirectories.map((directory) => `- ${directory.name}：${JSON.stringify(directory.path)}`).join("\n")}\n以上目录均为本任务的工作目录，地位相同。按任务需要在各目录中分析、修改和运行命令；保持各目录已有文件与未提交修改。`,
          ]
        : []),
    ];
    const turn = [
      !team && !step && role && turnMentions?.includes(role.id)
        ? `用户本条消息通过 @ 指派给：${role.name}。由你直接处理本次请求。`
        : "",
      !team && role
        ? selectRoleMemoryContext(s.roleRecords || emptyRoleRecords(), {
            roleId: role.id,
            workspaceId: session.workspaceId,
            query: messageBody(last),
            budget: 2400,
          }).text
        : "",
      designQuality,
      lumoGuideInstructions(last.mentionIds || []),
      !hostExecution && session.execution?.status === "active"
        ? `## 目标与执行要求\n${executionInstructions(session.execution)}`
        : "",
      team?.instructions?.trim() ? `## 团队协作\n${team.instructions}` : "",
      scope.length ? `## 项目范围\n${scope.join("\n")}` : "",
      requirements.length
        ? `## 引用的需求文档\n文档 ID：${requirements.join("、")}。用 tools_search 查找 requirements 模块，再用 tools_load 加载 requirements_get，通过 tools_read 按需读取正文、角色关注点、讨论和流程。需要编辑或流转时，按工具返回的 revision、workflow 和权限执行。`
        : "",
      designReferenceInstructions(
        session,
        userMessages.flatMap((message) => message.mentionIds || []),
      ),
    ]
      .map((section) => section.trim())
      .filter(Boolean);
    const required = [...prefix, ...turn].reduce((sum, part) => sum + part.trim().length + 2, 0);
    if (catalog && required + catalog.length <= 100_000) prefix.push(catalog);
    const ordered =
      required - 2 > 100_000 ? [prefix[0], ...turn, ...sections] : [...prefix, ...turn];
    const instructions = ordered
      .map((section) => section.trim())
      .join("\n\n")
      .slice(0, 100_000)
      .replace(/[\uD800-\uDBFF]$/, "");
    const mcpServers = [];
    for (const r of resources.filter((r) => r.kind === "mcp")) {
      let document: unknown;
      try {
        document = JSON.parse(r.content);
      } catch {
        continue;
      }
      if (!document || typeof document !== "object" || Array.isArray(document)) continue;
      const servers = "mcpServers" in document ? document.mcpServers : document;
      if (!servers || typeof servers !== "object" || Array.isArray(servers)) continue;
      for (const [name, server] of Object.entries(servers)) {
        if (server && typeof server === "object" && !Array.isArray(server)) {
          mcpServers.push({ name, ...server });
        }
      }
    }
    const runId = uid();
    const message: Message = {
      id: uid(),
      role: "assistant",
      name: step
        ? `${role?.name || agent.name} · ${step.visit.node.name}`
        : role?.name || agent.name,
      agentId,
      providerInstanceId,
      profileId: profileId || "",
      roleId: role?.id,
      roleExecution: role
        ? {
            configurationVersion: role.configurationVersion || 1,
            allowedDeviceIds: role.execution?.allowedDeviceIds
              ? [...role.execution.allowedDeviceIds]
              : undefined,
            preferredDeviceId: role.execution?.preferredDeviceId,
          }
        : undefined,
      avatar: role?.avatar,
      runId,
      nativeKey: key,
      executionId: session.execution?.id,
      teamRunId: team?.generation,
      teamTaskId: team?.task.id,
      teamTaskTitle: team?.task.title,
      blocks: [],
      time: Date.now(),
      status: "thinking",
    };
    const userText = last.blocks.map((b) => b.text).join("\n");
    let prompt = userText;
    if (execution) {
      // The host adds the objective at dispatch, including automatic iterations.
      // A cold start still needs earlier results and this message's references.
      const history = resumeId ? "" : transcript(session.messages.filter((m) => m !== last));
      const supplement = /^\/(goal|loop)(?:\s|$)/i.test(body.trim())
        ? references.join("\n")
        : userText;
      prompt = [
        history ? `共享上下文：\n${history}` : "",
        supplement ? `用户最新补充：${supplement}` : "",
        hostExecution ? "" : executionPrompt(execution),
      ]
        .filter(Boolean)
        .join("\n\n");
    } else if (expanded !== body) {
      const prior = resumeId
        ? ""
        : transcript(session.messages.slice(0, session.messages.lastIndexOf(last)));
      prompt = [prior, `用户要求执行项目命令：\n${expandedRequest}`].filter(Boolean).join("\n\n");
    } else if (!team && !step && !resumeId && !nativeSlash) {
      if (addressedRole || userText.length > 16_000) {
        const prior = transcript(session.messages.slice(0, session.messages.lastIndexOf(last)));
        prompt = [
          prior.trim() ? `对话上下文（较早内容可能已省略）：\n${prior}` : "",
          `本次用户请求（完整）：\n${userText}`,
        ]
          .filter(Boolean)
          .join("\n\n");
      } else {
        prompt = `对话上下文：\n${transcript(session.messages)}\n\n以上是历史记录与本次请求。只处理最后一条用户请求；之前已完成的请求仅供参考，不要重复回复。`;
      }
    }
    if (team) {
      prompt = [
        teamObjectiveContext(session),
        teamTaskContext(session, team.task),
        `## 本轮职责与交付\n${role!.name}负责「${team.task.title}」。\n${team.task.instruction}\n按本轮职责和任务依赖执行，以最新用户补充为准。`,
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    if (last.guidanceObjective)
      prompt = taskGuidance(
        prompt.replace(
          "以上是历史记录与本次请求。只处理最后一条用户请求；之前已完成的请求仅供参考，不要重复回复。",
          "以上是原任务与补充记录，继续处理尚未完成的工作。",
        ),
        last.guidanceObjective,
      );
    if (step) {
      const { visit } = step;
      prompt = [
        `当前工作流节点：${visit.node.name}（第 ${visit.number} 步，本节点第 ${visit.attempt} 次执行）`,
        visit.path ? `所属子工作流：${visit.path}` : "",
        `本次工作流请求：\n${step.input}`,
        visit.shared ? `本次运行的共享上下文：\n${visit.shared}` : "",
        visit.previous
          ? `上一任务「${visit.previous.name}」的输出：\n${visit.previous.output}`
          : "",
        visit.priorOutput && visit.priorOutput !== visit.previous?.output
          ? `本节点上次的输出：\n${visit.priorOutput}`
          : "",
        visit.review ? `最近的审核意见：\n${visit.review}` : "",
        `${visit.node.kind === "review" ? "审核标准" : "本节点任务"}：\n${visit.prompt ?? visit.node.prompt}`,
        visit.node.tool
          ? `调用 MCP 服务 ${JSON.stringify(visit.node.tool.server)} 的工具 ${JSON.stringify(visit.node.tool.name)}。按本节点任务确定参数，取得真实工具回执后再交接。`
          : "",
        visit.node.kind === "review"
          ? "只在本节点执行审核，说明依据与未通过时的返工意见。最终答复的最后一行必须是 WORKFLOW_DECISION: PASS 或 WORKFLOW_DECISION: FAIL。不使用代码块包裹判定。"
          : "执行当前节点并给出可交接的实际结果。其他节点由工作流执行。",
      ]
        .filter(Boolean)
        .join("\n\n");
    }
    const request = {
      runId,
      sessionId,
      agent,
      cwd,
      projectFile,
      prompt,
      additionalDirectories: session.projectDirectories
        ?.map((project) => project.path)
        .filter((path) => path !== cwd),
      instructions,
      ...(requestTitle ? { requestTitle: true } : {}),
      resourceInstallation: resourceInstallation(taskText),
      profile: profile || null,
      resumeId,
      mcpServers,
      knowledgePaths,
      attachments,
      permissionMode,
      action: action || null,
      nativeModel: profile ? null : selectedNativeModel || null,
      reasoningEffort: selectedEffort || null,
      logicalTurn: await turnReference(
        session.messages,
        last.id,
        message.id,
        key,
        step
          ? "workflow"
          : team || session.mode === "team"
            ? "team"
            : session.execution?.kind || (queuedUser ? "queue" : "single"),
      ),
      goal:
        session.execution?.status === "active" && session.execution.native
          ? {
              objective: session.execution.objective,
              tokenBudget: session.execution.tokenBudget || null,
              origin:
                session.execution.origin || (session.execution.iterations ? "automatic" : "user"),
            }
          : null,
    } satisfies import("@lumo/protocol/native-wire").RunRequest;
    return {
      session,
      cwd,
      runId,
      message,
      retryId,
      request,
      resumePrompt: last.guidanceObjective
        ? taskGuidance(
            !team && expanded !== body ? "用户要求执行项目命令：\n" + expandedRequest : userText,
            last.guidanceObjective,
          )
        : !team && expanded !== body
          ? "用户要求执行项目命令：\n" + expandedRequest
          : userText,
      contextRuns: terminalContextRuns(session.messages),
    };
  }
  async function runMember(
    sessionId: string,
    agentId: string,
    profileId: string,
    role?: Role,
    team?: { generation: string; task: TeamTask; instructions: string },
    hostExecution = false,
    step?: WorkflowStep,
    onRun?: (runId: string) => void,
  ): Promise<Status> {
    const { session, cwd, runId, message, retryId, request } = await prepareMember(
      sessionId,
      agentId,
      profileId,
      role,
      team,
      hostExecution,
      undefined,
      step,
    );
    if (cancellations.has(sessionId)) return "cancelled";
    onRun?.(runId);
    if (
      team &&
      (get().sessions.find((t) => t.id === sessionId)?.teamRun?.id !== team.generation ||
        get().sessions.find((t) => t.id === sessionId)?.teamRun?.status !== "active")
    )
      return "cancelled";
    // The manager routes implementation to ordinary execution sessions. Its
    // own conversation has no project edits to baseline before every launch.
    const filesJob = hostExecution || session.kind === "lumo" ? undefined : runFileChanges(cwd);
    patchSession(sessionId, (t) => ({
      ...t,
      status: t.messages.some((m) => m.status === "approval") ? "approval" : "thinking",
      messages: insertTurnReply(t.messages, retryId, message),
      teamRun:
        team && t.teamRun?.id === team.generation
          ? {
              ...t.teamRun,
              tasks: t.teamRun.tasks.map((task) =>
                task.id === team.task.id ? { ...task, messageId: message.id } : task,
              ),
            }
          : t.teamRun,
    }));
    const result = new Promise<Status>((resolve) => waiters.set(runId, resolve));
    let files: Awaited<typeof filesJob>;
    let unwatch: (() => void) | undefined;
    const reportFiles = (changed: NonNullable<Message["fileChanges"]>) => {
      patchMessages(
        sessionId,
        runId,
        (m) =>
          JSON.stringify(m.fileChanges || []) === JSON.stringify(changed)
            ? m
            : { ...m, fileChanges: changed },
        false,
      );
    };
    const preparationStarted = performance.now();
    try {
      [files] = await Promise.all([filesJob, get().save()]);
      unwatch = await files?.watch(reportFiles);
      diagnostic("native_ok", "agent_prepare", performance.now() - preparationStarted);
      if (cancellations.has(sessionId)) {
        handleEvent({ sessionId, runId, kind: "done", data: { status: "cancelled" } });
      } else if (hostExecution) {
        const view = await call("host_execution_start", {
          spec: {
            execution: { ...session.execution, hostManaged: true },
            request,
            message,
          },
        });
        // Browser and unit-test bridges may not expose the native scheduler.
        // Preserve the existing in-memory path as a capability fallback.
        if (view === undefined) {
          const task = session.execution!;
          await call("run_agent", {
            request: {
              ...request,
              prompt: [request.prompt, executionPrompt(task)].filter(Boolean).join("\n\n"),
              instructions:
                request.instructions + "\n\n## 目标与执行要求\n" + executionInstructions(task),
            },
          });
        } else
          patchSession(sessionId, (t) => ({
            ...t,
            execution: t.execution && { ...t.execution, hostManaged: true },
          }));
      } else await call("run_agent", { request, ...(unwatch ? { watchGit: true } : {}) });
      // A stop may arrive while the native command is still registering the
      // child. Recheck once registration has completed so it cannot be lost.
      if (cancellations.has(sessionId)) await call("stop_agent", { runId });
    } catch (e) {
      unwatch?.();
      waiters.delete(runId);
      const current = get()
        .sessions.find((s) => s.id === sessionId)
        ?.messages.find((m) => m.runId === runId);
      if (cancellations.has(sessionId)) {
        patchMessages(sessionId, runId, (m) => ({
          ...m,
          status: "cancelled",
          finishedAt: Date.now(),
          approval: undefined,
        }));
        return "cancelled";
      }
      if (current && ["thinking", "approval"].includes(current.status || ""))
        recordAgentOutcome("error", agentId);
      patchMessages(sessionId, runId, (m) => {
        // A terminal event may reach the transcript before IPC rejects. Retain
        // that diagnostic instead of adding a second transport copy.
        const failure = m.sendError || errorText(e);
        return {
          ...m,
          status: "error",
          sendError: failure,
          finishedAt: Date.now(),
          approval: undefined,
          blocks: m.blocks.some((block) => block.type === "text" && block.text === failure)
            ? m.blocks
            : [...m.blocks, { id: uid(), type: "text", text: failure }],
        };
      });
      throw e;
    }
    const status = await result;
    unwatch?.();
    if (files && (status === "completed" || status === "error" || status === "cancelled")) {
      const changed = await files.finish();
      if (changed) reportFiles(changed);
      if (changed && typeof window !== "undefined")
        window.dispatchEvent(
          new CustomEvent("lumo:files-changed", { detail: { sessionId, cwd, gitReady: true } }),
        );
    }
    return status;
  }

  function workflowTrace(name: string, text: string): Message {
    return {
      id: uid(),
      role: "system",
      name,
      time: Date.now(),
      blocks: [{ id: uid(), type: "text", text }],
    };
  }

  function clearWorkflowQuestion(sessionId: string) {
    const questions = { ...get().workflowQuestions };
    delete questions[sessionId];
    get().update({ workflowQuestions: questions });
  }

  function answerWorkflow(sessionId: string, id: string, answer: WorkflowAnswer) {
    const state = get();
    const question = state.workflowQuestions[sessionId];
    const settle = workflowAnswers.get(sessionId);
    if (
      question?.id !== id ||
      !settle ||
      cancellations.has(sessionId) ||
      !state.sessions.some((session) => session.id === sessionId && !session.archivedAt)
    )
      throw Error("此工作流已经结束或问题已回答");
    const text = answer.text.trim();
    if (
      (question.mode === "text" && !text) ||
      (question.mode === "confirm" && typeof answer.approved !== "boolean")
    )
      throw Error("请先回答工作流问题");
    if (text.length > 12000) throw Error("回答最多 12000 字");
    const choices = selectedWorkflowChoices(question.mode, question.choices, answer.choiceIds);
    const choice =
      question.mode === "confirm"
        ? answer.approved
          ? "确认执行"
          : "拒绝执行"
        : choices.map((option) => option.label).join("、");
    const response = [choice, text].filter(Boolean).join("\n\n");
    patchSession(sessionId, (current) => ({
      ...current,
      status: "thinking",
      messages: [
        ...current.messages,
        {
          id: uid(),
          role: "user",
          name: "你",
          time: Date.now(),
          blocks: [{ id: uid(), type: "text", text: response }],
        },
      ],
    }));
    settle({
      text: response,
      approved: answer.approved,
      choiceIds: choices.map((option) => option.id),
    });
  }

  function cancelWorkflowQuestion(sessionId: string) {
    workflowAnswers.get(sessionId)?.(null);
  }

  async function runWorkflow(
    sessionId: string,
    workflow: Workflow,
    user: Message,
    input: string,
    onAccepted?: () => void,
  ) {
    const state = get();
    const session = state.sessions.find((item) => item.id === sessionId);
    if (!session || session.archivedAt) throw Error("会话已移除或归档");
    if (!workflowEnabled(state)) throw Error("请先启用工作流插件");
    if (
      workflowJobs.has(sessionId) ||
      sessionBusy(session) ||
      session.queuedMessages?.length ||
      (session.execution && ["active", "paused", "blocked"].includes(session.execution.status)) ||
      (session.mode === "team" &&
        session.teamRun &&
        ["active", "paused", "waiting"].includes(session.teamRun.status))
    )
      throw Error("请先结束当前任务并处理队列，再运行工作流");
    const definitions = await workflowLibrary(workflow, (id) => readWorkflow(call, id));
    const bindings = new Map(
      Array.from(definitions, ([id, definition]) => [id, bindWorkflow(definition, get(), session)]),
    );
    const latest = get().sessions.find((item) => item.id === sessionId);
    if (
      !latest ||
      latest.archivedAt ||
      workflowJobs.has(sessionId) ||
      sessionBusy(latest) ||
      latest.queuedMessages?.length ||
      (latest.execution && ["active", "paused", "blocked"].includes(latest.execution.status)) ||
      (latest.mode === "team" &&
        latest.teamRun &&
        ["active", "paused", "waiting"].includes(latest.teamRun.status))
    )
      throw Error("会话状态已变化，请等当前任务结束后重试");
    const stopped = () =>
      cancellations.has(sessionId) ||
      !get().sessions.some((item) => item.id === sessionId && !item.archivedAt);
    const trace = (text: string) =>
      patchSession(sessionId, (current) => ({
        ...current,
        messages: [...current.messages, workflowTrace(workflow.name, text)],
      }));
    cancellations.delete(sessionId);
    workflowJobs.add(sessionId);
    patchSession(sessionId, (current) => ({
      ...current,
      status: "thinking",
      workflowInProgress: workflow.name,
      messages: [
        ...current.messages,
        user,
        workflowTrace(workflow.name, `开始工作流「${workflow.name}」`),
      ],
    }));
    onAccepted?.();
    let status: Status = "error";
    let questions = Promise.resolve<unknown>(undefined);
    let branchFailed = false;
    try {
      await state.save();
      const result = await runWorkflowGraph(
        workflow,
        definitions,
        input,
        async (visit, definition, stepInput, inheritedFrom) => {
          const live = get();
          const current = live.sessions.find((item) => item.id === sessionId);
          if (!current || stopped()) return "";
          if (!workflowEnabled(live)) throw Error("工作流插件已停用");
          const selected = bindings.get(definition.id)!.get(visit.node.id)!;
          const inherited = inheritedFrom.flatMap(
            ({ workflow, node }) => bindings.get(workflow.id)!.get(node.id)!.resourceIds,
          );
          const binding = {
            ...selected,
            resourceIds: [...new Set([...selected.resourceIds, ...inherited])],
          };
          const profileId =
            visit.node.model || binding.agentId !== (binding.role?.agentId || session.agentId)
              ? ""
              : binding.role
                ? binding.role.profileId
                : session.profileId;
          let runId: string | undefined;
          const result = await runMember(
            sessionId,
            binding.agentId,
            profileId,
            binding.role,
            undefined,
            false,
            { visit, binding, input: stepInput },
            (id) => {
              runId = id;
            },
          );
          if (stopped()) return "";
          if (result !== "completed")
            throw Error(
              `节点「${visit.node.name}」执行${result === "cancelled" ? "已取消" : "失败"}`,
            );
          const messages =
            get()
              .sessions.find((item) => item.id === sessionId)
              ?.messages.filter((message) => message.runId === runId) || [];
          if (visit.node.tool) return workflowToolOutput(visit.node.tool, messages);
          return messages
            .flatMap((message) =>
              message.blocks.filter((block) => block.type === "text").map((block) => block.text),
            )
            .join("\n");
        },
        (node, passed, next, path, choice) =>
          trace(
            `${path ? path + " / " : ""}「${node.name}」${choice ? `选择了「${choice}」` : node.kind === "ask" ? (passed ? "已确认" : "已拒绝") : passed ? "通过" : "未通过"}${next ? `，转到「${next.name}」` : passed ? "，结束工作流" : "，停止工作流"}`,
          ),
        stopped,
        (node, child) => trace(`「${node.name}」启动子工作流「${child.name}」`),
        (visit) => {
          const questionJob = questions.then(async () => {
            if (branchFailed || stopped()) return null;
            if (!workflowEnabled(get())) throw Error("工作流插件已停用");
            const question: WorkflowQuestion = {
              id: uid(),
              workflowName: workflow.name,
              nodeName: visit.node.name,
              prompt: visit.prompt || visit.node.prompt,
              mode: visit.node.askMode || "text",
              choices: visit.node.choices?.map(({ id, label }) => ({ id, label })),
            };
            const action = question.choices
              ? "选择"
              : question.mode === "confirm"
                ? "确认"
                : "补充内容";
            trace(`「${question.nodeName}」等待你${action}\n\n${question.prompt}`);
            const response = new Promise<WorkflowAnswer | null>((resolve) => {
              workflowAnswers.set(sessionId, (answer) => {
                workflowAnswers.delete(sessionId);
                clearWorkflowQuestion(sessionId);
                resolve(answer);
              });
              get().update({
                workflowQuestions: { ...get().workflowQuestions, [sessionId]: question },
              });
            });
            void get()
              .save()
              .catch((error) => get().notify(errorText(error)));
            return response;
          });
          questions = questionJob.catch(() => {});
          return questionJob;
        },
        () => {
          branchFailed = true;
          cancelWorkflowQuestion(sessionId);
        },
      );
      status = result === null ? "cancelled" : "completed";
      trace(
        result === null
          ? "工作流已取消"
          : `工作流已完成，共执行 ${result.steps} 步${result.shared.size ? "\n共享上下文：" + [...result.shared.keys()].join("、") : ""}`,
      );
    } catch (error) {
      status = stopped() ? "cancelled" : "error";
      trace(status === "cancelled" ? "工作流已取消" : `工作流已停止：${errorText(error)}`);
    } finally {
      cancelWorkflowQuestion(sessionId);
      workflowJobs.delete(sessionId);
      cancellations.delete(sessionId);
      patchSession(sessionId, (current) => ({ ...current, workflowInProgress: undefined, status }));
      await get().save();
      publishPet();
    }
  }

  function recoverWorkflows() {
    for (const session of get().sessions) {
      if (!session.workflowInProgress || workflowJobs.has(session.id)) continue;
      patchSession(session.id, (current) => ({
        ...current,
        workflowInProgress: undefined,
        status: current.messages.some((message) =>
          ["thinking", "approval"].includes(message.status || ""),
        )
          ? current.status
          : "cancelled",
        messages: [
          ...current.messages,
          workflowTrace(
            session.workflowInProgress!,
            "客户端已重新连接，工作流已中断。已启动的节点保留其执行记录。",
          ),
        ],
      }));
    }
  }

  function handleEvent(event: AgentEvent) {
    const { sessionId, runId, kind, data } = event;
    const s = get();
    let session = s.sessions.find((t) => t.id === sessionId);
    if (!session) return;
    let index = session.messages.length - 1;
    while (index >= 0 && session.messages[index].runId !== runId) index--;
    if (index < 0) return;
    observeSkydiveAgent(session, index, event);
    let message = session.messages[index];
    if (kind === "session_title") {
      const next = applySessionTitle(session, data.title);
      if (next !== session)
        patchSession(session.id, (current) => applySessionTitle(current, data.title));
      return;
    }
    // Billing metadata remains valid even if cancellation/completion won the UI race.
    if (kind === "usage") {
      s.update({
        usageRecords: recordUsage(
          s.usageRecords || {},
          message.agentId || session.agentId,
          message.profileId || "",
          data,
          Date.now(),
          message.providerInstanceId,
        ),
      });
      return;
    }
    if (kind === "quota" && message.agentId && !message.profileId && Array.isArray(data.limits)) {
      const quotaKey = accountKey(message.agentId, message.providerInstanceId);
      s.update({
        agentQuotas: {
          ...s.agentQuotas,
          [quotaKey]: {
            ...s.agentQuotas?.[quotaKey],
            ...data,
            limits: data.partial
              ? [
                  ...(s.agentQuotas?.[quotaKey]?.limits || []).filter(
                    (old) =>
                      !(data.limits as AgentQuota["limits"]).some((next) => next.id === old.id),
                  ),
                  ...(data.limits as AgentQuota["limits"]),
                ]
              : data.limits,
            updatedAt: Date.now(),
          } as unknown as AgentQuota,
        },
      });
      return;
    }
    if (message.teamRunId && message.teamRunId !== session.teamRun?.id) {
      if (kind === "done") {
        waiters.get(runId)?.("cancelled");
        waiters.delete(runId);
      }
      return;
    }
    if (["completed", "error", "cancelled"].includes(message.status || "")) {
      if (kind === "done") {
        waiters.get(runId)?.(message.status as Status);
        waiters.delete(runId);
      }
      return;
    }
    if (["session", "commands"].includes(kind) && !message.agentReadyAt) {
      diagnostic("native_ok", "agent_ready", Date.now() - message.time);
      patchMessages(sessionId, runId, (m) => ({
        ...m,
        agentReadyAt: m.agentReadyAt || Date.now(),
      }));
    }
    if (["text", "tool", "thought"].includes(kind) && !message.agentFirstOutputAt) {
      diagnostic("native_ok", "agent_first_output", Date.now() - message.time);
      const at = Date.now();
      patchMessages(sessionId, runId, (m) => ({
        ...m,
        agentFirstOutputAt: m.agentFirstOutputAt || at,
      }));
      message = { ...message, agentFirstOutputAt: at };
    }
    if (["text", "tool", "thought", "plan", "log", "notice"].includes(kind)) {
      if (
        !message.retryOf &&
        !retryTurns.has(session.id) &&
        session.messages.slice(index + 1).some((m) => m.role === "user")
      ) {
        const continuation = {
          ...message,
          id: uid(),
          blocks: [],
          time: Date.now(),
          fileChanges: undefined,
          finishedAt: undefined,
          segmentClosed: false,
          approval: undefined,
        };
        patchSession(session.id, (t) => ({
          ...t,
          messages: [
            ...t.messages.map((m) =>
              m.id === message!.id
                ? {
                    ...m,
                    status: "completed" as const,
                    segmentClosed: true,
                    finishedAt: Date.now(),
                    approval: undefined,
                  }
                : m,
            ),
            continuation,
          ],
        }));
        session = get().sessions.find((t) => t.id === sessionId)!;
        message = continuation;
      }
    }
    if (
      kind === "goal" &&
      !session.execution?.hostManaged &&
      message.executionId === session.execution?.id &&
      session.execution?.kind === "goal" &&
      session.execution.status === "active"
    ) {
      const nativeStatus = String(data.status);
      const status =
        nativeStatus === "complete"
          ? "complete"
          : nativeStatus === "active"
            ? "active"
            : nativeStatus === "paused"
              ? "paused"
              : "blocked";
      patchSession(session.id, (t) => ({
        ...t,
        execution: {
          ...(status === "active" ? t.execution! : pausedExecution(t.execution!, status)),
          tokensUsed: Number(data.tokensUsed || 0),
          detail:
            nativeStatus === "budgetLimited"
              ? "已达到 Token 预算"
              : nativeStatus === "usageLimited"
                ? "已达到模型用量限制"
                : undefined,
        },
      }));
    } else if (kind === "commands") {
      const commands = Array.isArray(data.commands) ? data.commands : [];
      s.update({
        reportedCommands: {
          ...s.reportedCommands,
          [message.agentId || ""]: commands.map((v) => {
            const item =
              typeof v === "string" ? { name: v } : (v as { name: string; description?: string });
            return {
              id: `command:${item.name}`,
              name: item.name,
              description: item.description || "Agent 原生命令",
              native: true,
            };
          }),
        },
      });
    } else if (kind === "session") {
      if (workflowJobs.has(session.id) && message.nativeKey?.includes("/workflow:")) return;
      const key =
        message.nativeKey ||
        nativeKey(
          accountKey(message.agentId!, message.providerInstanceId),
          s.sessions.find((t) => t.id === session.id)?.mode === "team"
            ? s.roles.find((r) => r.id === message.roleId)?.profileId || ""
            : session.profileId,
          s.roles.find((r) => r.id === message.roleId),
        );
      if (
        message.retryOf &&
        session.messages
          .slice(session.messages.findIndex((m) => m.id === message!.id) + 1)
          .some((m) => m.role === "user")
      ) {
        patchSession(session.id, (t) => ({
          ...t,
          nativeIds: Object.fromEntries(Object.entries(t.nativeIds).filter(([id]) => id !== key)),
        }));
        return;
      }
      patchSession(session.id, (t) => ({
        ...t,
        nativeIds: { ...t.nativeIds, [key]: String(data.id) },
      }));
    } else if (kind === "done") {
      const outcome = (data.status as Status) || "error";
      const status = cancellations.has(sessionId) && outcome === "error" ? "cancelled" : outcome;
      recordAgentOutcome(status, message.agentId || session.agentId);
      diagnostic(
        status === "error" ? "native_error" : "native_ok",
        "agent_task",
        Date.now() - (session.messages.find((m) => m.runId === runId)?.time || message.time),
      );
      patchMessages(sessionId, runId, (m) => {
        let blocks = m.blocks;
        const failure = data.error && status !== "cancelled" ? agentFailureText(data.error) : "";
        if (failure && !blocks.some((block) => block.type === "text" && block.text === failure))
          blocks = [
            ...blocks,
            {
              id: uid(),
              type: "text",
              text: failure,
            },
          ];
        if (data.result && m.id === message?.id && !blocks.some((b) => b.type === "text" && b.text))
          blocks = [...blocks, { id: uid(), type: "text", text: String(data.result) }];
        return {
          ...m,
          status,
          sendError: status === "error" ? failure || m.sendError : undefined,
          finishedAt: Date.now(),
          approval: undefined,
          blocks,
        };
      });
      if (nativeScheduler()) {
        // Match the native archive's UTF-8 threshold. Encode only when the
        // number of JavaScript code units alone cannot settle the comparison.
        const inlineBytes = 16 * 1024;
        const encoder = new TextEncoder();
        const finished = get().sessions.find((t) => t.id === session.id)?.messages || [];
        for (const original of finished) {
          if (original.runId !== runId) continue;
          const candidates = original.blocks.flatMap((block, index) =>
            ["tool", "thought", "log"].includes(block.type) &&
            !block.textSource &&
            (block.text.length > inlineBytes ||
              (block.text.length * 3 > inlineBytes &&
                encoder.encode(block.text).length > inlineBytes))
              ? [{ block, index }]
              : [],
          );
          if (!candidates.length) continue;
          void call<Pick<Message, "blocks">>("archive_transcript_message", {
            message: { status: original.status, blocks: candidates.map(({ block }) => block) },
          })
            .then((compacted) => {
              if (!compacted?.blocks?.some((block) => block.textSource)) return;
              patchSession(
                session.id,
                (t) => {
                  const index = t.messages.findIndex(
                    (m) => m.id === original.id && m.blocks === original.blocks,
                  );
                  if (index < 0) return t;
                  const blocks = original.blocks.slice();
                  candidates.forEach(({ index }, position) => {
                    if (compacted.blocks[position]?.textSource)
                      blocks[index] = compacted.blocks[position];
                  });
                  const messages = t.messages.slice();
                  messages[index] = { ...messages[index], blocks };
                  return { ...t, messages };
                },
                // Native saves compact these same blocks. The in-memory
                // replacement alone doesn't need another immediate write.
                { replayableOutput: true },
              );
            })
            .catch((error) =>
              get().notify("执行记录保留原文，按需读取准备失败：" + errorText(error)),
            );
        }
      }
      waiters.get(runId)?.(status);
      waiters.delete(runId);
      patchSession(session.id, (t) =>
        reconcileCompletedExecution({
          ...t,
          status: t.messages.some(
            (m) => !m.segmentClosed && ["thinking", "approval"].includes(m.status || ""),
          )
            ? t.status
            : workflowJobs.has(t.id) && !cancellations.has(t.id)
              ? "thinking"
              : status,
        }),
      );
    } else if (kind === "approval") {
      patchMessages(sessionId, runId, (m) => ({
        ...m,
        status: "approval",
        approval: {
          id: String(data.id),
          title: String(data.title),
          input: data.input,
          question: !!data.question,
        },
      }));
      patchSession(session.id, (t) => ({ ...t, status: "approval" }));
    } else if (kind === "approval_resolved") {
      patchMessages(sessionId, runId, (m) =>
        m.approval?.id === String(data.id) ? { ...m, approval: undefined, status: "thinking" } : m,
      );
      patchSession(session.id, (current) => ({
        ...current,
        status:
          current.status === "approval" && !current.messages.some((m) => m.approval)
            ? "thinking"
            : current.status,
      }));
    } else if (kind === "configuration") {
      const configuration = Object.fromEntries(
        ["model", "provider", "reasoningEffort"].flatMap((key) =>
          typeof data[key] === "string" ? [[key, data[key]]] : [],
        ),
      );
      patchMessages(sessionId, runId, (m) => ({
        ...m,
        agentConfiguration: { ...m.agentConfiguration, ...configuration },
      }));
    } else if (kind === "health") {
      patchMessages(sessionId, runId, (m) => ({
        ...m,
        agentHealth: {
          state: String(data.state || "active"),
          detail: String(data.detail || ""),
          at: event.at ?? Date.now(),
          idleMs: Number(data.idleMs || 0),
        },
      }));
    } else if (kind === "status") {
      patchMessages(sessionId, runId, (m) => ({ ...m, status: "thinking" }));
      patchSession(session.id, (t) => ({ ...t, status: "thinking" }));
    } else if (kind === "text") {
      patchMessages(
        sessionId,
        runId,
        (m) => {
          const sourceId = String(data.id || "response");
          // ACP supplies one stream ID for the whole turn. Split only this
          // anonymous stream at process boundaries; native message IDs still
          // accept completion updates in their original position.
          const last = m.blocks.at(-1);
          const id =
            data.delta && (sourceId === "acp" || !data.id)
              ? last?.type === "text" && last.id.startsWith(`${sourceId}:`)
                ? last.id
                : `${sourceId}:${uid()}`
              : sourceId;
          const i = m.blocks.findIndex((b) => b.id === id && b.type === "text");
          const blocks = [...m.blocks];
          const phase =
            data.phase === "commentary" ||
            data.phase === "partial_answer" ||
            data.phase === "final_answer"
              ? data.phase
              : undefined;
          const previous = blocks[i];
          const block: ToolBlock = {
            ...previous,
            id,
            type: "text",
            text: (data.delta ? previous?.text || "" : "") + String(data.text || ""),
            ...(phase ? { phase } : {}),
            ...(data.delta === false && phase && phase !== "commentary"
              ? { status: "completed" }
              : {}),
          };
          if (i < 0) blocks.push(block);
          else blocks[i] = block;
          const at = event.at ?? Date.now();
          const visible = (items: typeof blocks) =>
            visibleTeamText(
              items
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join("\n"),
            );
          return {
            ...m,
            blocks,
            agentLastOutputAt: at,
            ...(session.mode === "team" && visible(blocks) !== visible(m.blocks)
              ? { agentVisibleProgressAt: at }
              : {}),
          };
        },
        false,
      );
    } else if (["tool", "thought", "plan", "log", "notice"].includes(kind)) {
      if (
        kind === "tool" &&
        knowledgeSearch(data) &&
        (data.id || data.toolCallId || data.tool_use_id) &&
        !session.messages.some(
          (message) =>
            message.runId === runId &&
            message.blocks.some(
              (block) =>
                block.type === "tool" &&
                block.id === String(data.id || data.toolCallId || data.tool_use_id) &&
                knowledgeSearch(block.text),
            ),
        )
      )
        recordFeatureUsage("feature_knowledge");
      patchMessages(
        sessionId,
        runId,
        (m) => {
          const id =
            kind === "thought"
              ? String(
                  data.id ||
                    (m.blocks.at(-1)?.type === "thought"
                      ? m.blocks.at(-1)!.id
                      : `thought:${uid()}`),
                )
              : kind === "log" || kind === "notice"
                ? "runtime-log"
                : kind === "plan"
                  ? "plan"
                  : String(data.id || data.toolCallId || data.tool_use_id || uid());
          const type =
            kind === "notice"
              ? "log"
              : kind === "tool" && data.type === "reasoning"
                ? "thought"
                : (kind as ToolBlock["type"]);
          const idx = m.blocks.findIndex((b) => b.id === id && b.type === type);
          const blocks = [...m.blocks];
          const block: ToolBlock =
            kind === "tool" && type === "tool"
              ? mergeToolActivity(blocks[idx], id, data)
              : {
                  id,
                  type,
                  text:
                    kind === "thought" ? String(data.text || "") : JSON.stringify(data, null, 2),
                  title: String(data.title || data.command || data.name || data.type || "工具调用"),
                  status: String(data.status || ""),
                };
          if (idx < 0) blocks.push(block);
          else
            blocks[idx] =
              kind === "thought" || kind === "log" || kind === "notice"
                ? {
                    ...block,
                    text: (blocks[idx].text + (kind === "thought" ? "" : "\n") + block.text).slice(
                      -32000,
                    ),
                  }
                : block;
          return {
            ...m,
            blocks,
            ...(["tool", "thought", "plan"].includes(kind)
              ? { agentLastOutputAt: event.at ?? Date.now() }
              : {}),
            ...(["tool", "plan"].includes(kind)
              ? { agentVisibleProgressAt: event.at ?? Date.now() }
              : {}),
          };
        },
        false,
      );
    }
    if (session.mode === "team" && session.teamRun?.status === "active") {
      patchSession(session.id, (t) => {
        const status = t.messages.some(
          (m) => m.teamRunId === t.teamRun?.id && m.status === "approval",
        )
          ? "approval"
          : "thinking";
        return t.status === status ? t : { ...t, status };
      });
    }
    publishPet();
  }
  let petTimer: ReturnType<typeof setTimeout> | undefined;
  const petFrames = new Map<string, LumoMotionFrame>();
  function publishPet() {
    if (!desktop) return;
    if (!get().petEnabled) {
      clearTimeout(petTimer);
      petTimer = undefined;
      petFrames.clear();
      return;
    }
    petTimer ??= setTimeout(() => {
      petTimer = undefined;
      const s = get();
      if (!s.petEnabled) return;
      const tasks = useTaskInbox.getState().page.items;
      const receipts = useLumoReceipts.getState().byParent;
      void emit(
        "companion-status",
        petStatus(s.sessions, s.activeSession, Date.now(), {
          frames: petFrames,
          work: (parentId) => lumoWork(parentId, s.sessions, tasks, receipts[parentId]),
        }),
      );
    }, 100);
  }

  async function currentDirectory(): Promise<string> {
    const s = get();
    const session = s.sessions.find((t) => t.id === s.activeSession);
    return (
      session?.directory ||
      s.workspaces.find((w) => w.id === session?.workspaceId)?.path ||
      (await call<string>("session_directory", { id: session?.id || "tools" }))
    );
  }

  async function setSessionPermission(
    sessionId: string,
    mode: import("./types").PermissionMode,
    { rememberDefault = true } = {},
  ) {
    const session = get().sessions.find((s) => s.id === sessionId);
    if (!session) {
      if (sessionId) return;
      if (rememberDefault) {
        get().update({ defaultPermissionMode: mode });
        await get().save();
      }
      return;
    }
    if (desktop) await call("set_session_permission", { sessionId, mode });
    patchSession(sessionId, (s) => ({
      ...s,
      permissionMode: mode,
      nativeIds: {},
    }));
    if (rememberDefault) get().update({ defaultPermissionMode: mode });
    await get().save();
    if (sessionBusy(session))
      get().notify("审批模式已切换；运行中 Agent 的沙箱权限从下一轮任务生效。");
  }

  function reconcileWaiters() {
    // A restored projection may already contain the terminal event. Settle
    // the JS caller without applying billing/output a second time.
    const messages = new Map(
      get().sessions.flatMap((session) =>
        session.messages
          .filter((message) => message.runId)
          .map((message) => [message.runId!, message] as const),
      ),
    );
    for (const [runId, resolve] of waiters) {
      const status = messages.get(runId)?.status;
      if (status && ["completed", "error", "cancelled"].includes(status)) {
        resolve(status);
        waiters.delete(runId);
      }
    }
  }

  return {
    patchSession,
    patchMessages,
    transcript,
    handleEvent,
    publishPet,
    currentDirectory,
    setSessionPermission,
    startTeam,
    respondTeam,
    resumeTeam,
    runMember,
    prepareMember,
    runWorkflow,
    recoverWorkflows,
    workflowJobs,
    answerWorkflow,
    cancelWorkflowQuestion,
    runExecution,
    cancelTeamMembers,
    cancellations,
    executionJobs,
    teamJobs,
    retryTurns,
    reconcileWaiters,
  };
}
