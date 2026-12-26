import { t as translate } from "../lib/i18n";
import type { ReactNode } from "react";
import { Plus } from "lucide-react";
import { agentDiscoveryLabel, type AgentDiscovery } from "../lib/agent-detection";
import { useHub } from "../lib/store";
import { agentSelection } from "../lib/agent-selection";
import type { Agent, PermissionMode, Session } from "../lib/types";
import {
  ContextPicker,
  PermissionPicker,
  contextLabels,
  type ContextKind,
} from "./ComposerControls";
import { ModelPicker } from "./ModelPicker";
import { RefreshButton } from "./RefreshButton";
import { Menu, Select } from "./Select";

export function ComposerAddMenu({
  onPickFiles,
  onPickContext,
}: {
  onPickFiles: () => void;
  onPickContext?: (kind: ContextKind) => void;
}) {
  return (
    <Menu
      label={translate("添加内容", "Add content")}
      trigger={<Plus size={19} />}
      items={[
        { label: translate("添加文件或图片", "Add files or images"), onSelect: onPickFiles },
        ...(onPickContext
          ? (Object.keys(contextLabels) as ContextKind[]).map((kind) => ({
              label:
                kind === "skill"
                  ? translate("添加 Skill", "Add Skill")
                  : translate("添加{0}", "Add {0}", contextLabels[kind]),
              onSelect: () => onPickContext(kind),
            }))
          : []),
      ]}
    />
  );
}

export function ComposerToolbarLayout({
  add,
  permission,
  settings,
  device,
  children,
}: {
  add: ReactNode;
  permission: ReactNode;
  settings: ReactNode;
  device?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="composer-bottom conversation-toolbar">
      <div className="composer-add">{add}</div>
      {permission}
      <div className="conversation-toolbar-settings">
        {device}
        <span className="composer-spacer" />
        {settings}
      </div>
      {children}
    </div>
  );
}

export function ConversationComposerToolbar({
  session,
  agent,
  installed,
  discovery,
  permission,
  onPermissionChange,
  onPickFiles,
  contextKind,
  onContextKindChange,
  patch,
  onLeaveAgent,
  disabled = false,
  device,
  team,
  children,
}: {
  session?: Partial<
    Pick<
      Session,
      | "workspaceId"
      | "contextIds"
      | "providerInstanceId"
      | "nativeModel"
      | "profileId"
      | "reasoningEffort"
    >
  >;
  agent?: Agent;
  installed: Agent[];
  discovery?: AgentDiscovery;
  permission: PermissionMode;
  onPermissionChange: (mode: PermissionMode) => void;
  onPickFiles: () => void;
  contextKind: ContextKind | null;
  onContextKindChange: (kind: ContextKind | null) => void;
  patch: (data: Partial<Session>) => void;
  onLeaveAgent?: () => void;
  disabled?: boolean;
  device?: ReactNode;
  team?: ReactNode;
  children: ReactNode;
}) {
  return (
    <ComposerToolbarLayout
      add={
        <>
          <ComposerAddMenu onPickFiles={onPickFiles} onPickContext={onContextKindChange} />
          {contextKind && (
            <ContextPicker
              kind={contextKind}
              workspaceId={session?.workspaceId}
              selected={session?.contextIds || []}
              onChange={(contextIds) => patch({ contextIds, nativeIds: {} })}
              onClose={() => onContextKindChange(null)}
            />
          )}
        </>
      }
      permission={
        <PermissionPicker value={permission} onChange={onPermissionChange} disabled={disabled} />
      }
      device={device}
      settings={
        team ?? (
          <>
            <Select
              label={translate("选择 Agent", "Choose an agent")}
              value={agent?.id || ""}
              disabled={disabled}
              options={installed.map(({ id, name }) => ({ value: id, label: name }))}
              placeholder={
                agentDiscoveryLabel(discovery) ??
                (agent
                  ? translate("当前 Agent 不可用", "Current agent unavailable")
                  : installed.length
                    ? translate("请选择 Agent", "Choose an agent")
                    : translate("无可用 Agent", "No agent available"))
              }
              onValueChange={(agentId) => {
                onLeaveAgent?.();
                patch({ agentId, ...agentSelection(agentId), nativeIds: {} });
              }}
            />
            {discovery === "failed" && (
              <RefreshButton
                title={translate("重新检测 Agent", "Recheck agents")}
                aria-label={translate("重新检测 Agent", "Recheck agents")}
                onRefresh={() => useHub.getState().detect()}
              />
            )}
            <ModelPicker
              agent={agent ? { ...agent, instanceId: session?.providerInstanceId } : undefined}
              session={session}
              disabled={disabled}
              patch={patch}
            />
          </>
        )
      }
    >
      {children}
    </ComposerToolbarLayout>
  );
}
