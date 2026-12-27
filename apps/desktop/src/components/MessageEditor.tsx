import { useMemo, useRef, useState } from "react";
import { Paperclip } from "lucide-react";
import { Button } from "@lumo/ui";
import { ComposerAttachmentList, useComposerFiles } from "@lumo/ui/composer";
import { validateComposerFiles } from "@lumo/ui/composer-files";
import { escapeMentionAttribute, readMentionShortcode } from "@lumo/protocol/message-text";
import { ComposerSendButton, ComposerSurface } from "./ComposerSurface";
import { RichEditor, type RichEditorHandle } from "./RichEditor";
import { call, desktop, errorText, uid } from "../lib/bridge";
import { pickLocalComposerFiles, readLocalComposerFile } from "../lib/composer-local-files";
import { composerReferenceSources } from "../lib/composer-references";
import { lumoMention } from "../lib/lumo-guide";
import { resourceCandidates, type MentionCandidate } from "../lib/mention-suggestions";
import { workspaceResourceFilter } from "../lib/resource-scope";
import { callableRoles } from "../lib/role-mode";
import { sessionMentionName, sessionMentionSource } from "../lib/session-mentions";
import { useConversationSource } from "../lib/conversation-source";
import { useComposerDropZone } from "../lib/use-composer-drop-zone";
import { useHub } from "../lib/store";
import { t } from "../lib/i18n";
import { messageReferences } from "../lib/text-references";
import type { Attachment, Message, Session } from "../lib/types";

export type MessageEditDraft = {
  text: string;
  mentionIds?: string[];
  candidates?: MentionCandidate[];
};

function restoreMentions(text: string, ids: string[], candidates: MentionCandidate[]) {
  const restored = new Set<string>();
  const byName = new Map<string, string[]>();
  for (const id of ids) {
    const name = candidates.find((item) => item.id === id)?.name;
    if (name) byName.set(name, [...(byName.get(name) || []), id]);
  }
  const names = [...byName.keys()]
    .filter((name) => byName.get(name)?.length === 1)
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const shorts = String.raw`\[@ [^\]]+\]`;
  const pattern = names.length
    ? new RegExp(
        `${shorts}|(^|[\\s(（])@(${names.join("|")})(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])`,
        "gu",
      )
    : new RegExp(shorts, "g");
  const value = text.replace(
    pattern,
    (match, prefix: string | undefined, name: string | undefined) => {
      if (!name) {
        const { id } = readMentionShortcode(match);
        if (id) restored.add(id);
        return match;
      }
      const [id] = byName.get(name)!;
      restored.add(id);
      return `${prefix ?? ""}[@ id="${escapeMentionAttribute(id)}" label="${escapeMentionAttribute(name)}" escaped="true"]`;
    },
  );
  return { value, unplaced: ids.filter((id) => !restored.has(id)), ids: [...restored] };
}

export function MessageEditor({
  draft,
  message,
  session,
  disabled,
  onClose,
}: {
  draft: MessageEditDraft;
  message: Message;
  session: Session;
  disabled: boolean;
  onClose: () => void;
}) {
  const source = useConversationSource();
  const hub = useHub.getState();
  const editor = useRef<RichEditorHandle>(null);
  const surface = useRef<HTMLDivElement>(null);
  const project = hub.workspaces.find((item) => item.id === session.workspaceId);
  const cwd = !source && desktop && (session.directory || project?.path);
  const members = useMemo(
    () => (source ? [] : callableRoles(hub.roles, hub.detections)),
    [!!source, hub.roles, hub.detections],
  );
  const resources = useMemo(
    () =>
      draft.candidates ??
      (source
        ? []
        : [
            lumoMention,
            ...resourceCandidates(
              hub.resources.filter(
                workspaceResourceFilter(
                  hub.workspaces,
                  hub.libraryRoot,
                  session.workspaceId,
                  session.directory,
                ),
              ),
            ),
          ]),
    [
      draft.candidates,
      !!source,
      hub.resources,
      hub.workspaces,
      hub.libraryRoot,
      session.workspaceId,
      session.directory,
    ],
  );
  const [initial] = useState(() =>
    restoreMentions(draft.text, draft.mentionIds ?? message.mentionIds ?? [], [
      ...resources,
      ...members,
      ...(!source
        ? [
            ...hub.resources.map((resource) => ({
              id: `resource:${resource.id}`,
              name: resource.name,
              kind: resource.kind,
            })),
            ...hub.roles,
            ...hub.sessions.map((item) => ({
              id: `session:${item.id}`,
              name: sessionMentionName(item),
              kind: "session",
            })),
          ]
        : []),
      ...messageReferences(message).flatMap(({ pluginReference }) =>
        pluginReference
          ? [{ id: pluginReference.id, name: pluginReference.title, kind: "plugin-reference" }]
          : [],
      ),
      ...(draft.mentionIds ?? message.mentionIds ?? []).flatMap((id) =>
        id.startsWith("directory:")
          ? [
              {
                id,
                name: (id.slice(10).split(/[\\/]/).filter(Boolean).at(-1) || id.slice(10)) + "/",
                kind: "directory",
              },
            ]
          : [],
      ),
    ]),
  );
  const [value, setValue] = useState(initial.value);
  const [mentionIds, setMentionIds] = useState(initial.ids);
  const [retained, setRetained] = useState(message.attachments || []);
  const [submitting, setSubmitting] = useState(false);
  const sending = useRef(false);
  const receipt = useRef<{ key: string; id: string } | undefined>(undefined);
  const { files, setFiles, importing, addFiles, pickFiles, fileInput } = useComposerFiles(
    hub.notify,
    [],
    {
      ...(desktop
        ? {
            readPath: source
              ? readLocalComposerFile
              : async (path: string) => ({
                  ...(await call<Attachment>("import_attachment_path", {
                    path,
                    sessionId: session.id,
                  })),
                  data: "",
                }),
            pickPaths: pickLocalComposerFiles,
          }
        : {}),
      onAdded: (added, current) => {
        const next = [...current, ...added];
        validateComposerFiles([...retained, ...next]);
        return next;
      },
    },
  );
  const locked = disabled || submitting;
  const { dragging, ...dropHandlers } = useComposerDropZone(surface, {
    onFiles: addFiles,
    onError: hub.notify,
    onFocus: () => editor.current?.focus(),
    enabled: !locked,
  });
  const attachments = [...retained, ...files];
  const canSend =
    !locked &&
    !importing &&
    (!!value.trim() ||
      !!attachments.length ||
      message.blocks.some((block) => !!block.textReference));
  const save = async () => {
    if (!canSend || sending.current) return;
    sending.current = true;
    setSubmitting(true);
    try {
      const ids = [...new Set([...initial.unplaced, ...mentionIds])];
      if (
        source &&
        draft.mentionIds === undefined &&
        (ids.length || files.length || retained.length !== (message.attachments?.length ?? 0))
      )
        throw Error(
          t(
            "请更新执行电脑上的 Lumo，再修改这条消息的引用或附件。",
            "Update Lumo on the source computer to edit references or attachments.",
          ),
        );
      const key = JSON.stringify([value, ids, attachments.map((file) => file.id)]);
      if (receipt.current?.key !== key) receipt.current = { key, id: uid() };
      const options = {
        sessionId: session.id,
        editMessageId: message.id,
        clientMessageId: receipt.current.id,
        mentionIds: ids.filter((id) => !id.startsWith("file:")),
        contextIds: message.contextIds,
        commands: message.commands,
        onAccepted: onClose,
      };
      if (source) await source.send(value, retained, options, files);
      else {
        const imported = await Promise.all([
          ...files.map(({ data, ...file }) =>
            "path" in file && typeof file.path === "string"
              ? { ...file, path: file.path }
              : call<Attachment>("import_attachment", {
                  name: file.name,
                  data,
                  sessionId: session.id,
                }),
          ),
          ...ids
            .filter((id) => id.startsWith("file:"))
            .map((id) =>
              call<Attachment>("import_attachment_path", {
                path: id.slice(5),
                sessionId: session.id,
              }),
            ),
        ]);
        const next = [...retained, ...imported];
        validateComposerFiles(next);
        await useHub.getState().send(value, next, options);
      }
    } catch (error) {
      hub.notify(errorText(error));
    } finally {
      setSubmitting(false);
      sending.current = false;
    }
  };
  return (
    <div
      ref={surface}
      className="message-inline-editor"
      data-message-edit-drop=""
      {...dropHandlers}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <ComposerSurface className={dragging ? "is-file-drop" : undefined}>
        <ComposerAttachmentList
          attachments={attachments}
          importing={importing}
          removeDisabled={locked}
          onRemove={(id) => {
            setRetained((items) => items.filter((item) => item.id !== id));
            setFiles((items) => items.filter((item) => item.id !== id));
          }}
        />
        <RichEditor
          ref={editor}
          autoFocus
          disabled={locked}
          escapeMentions
          label={t("编辑消息内容", "Edit message")}
          value={value}
          onChange={(next, mentions) => {
            setValue(next);
            setMentionIds(mentions);
          }}
          placeholder={t("编辑这条消息…", "Edit this message...")}
          members={members}
          resources={resources}
          mentionSources={
            source
              ? undefined
              : [
                  sessionMentionSource(session.id, useHub.getState),
                  ...composerReferenceSources(hub.plugins),
                  ...(cwd
                    ? [
                        {
                          id: "workspace-files",
                          label: t("项目文件与目录", "Project files and folders"),
                          search: (query: string, offset: number, limit: number) =>
                            call<MentionCandidate[]>("search_project_files", {
                              cwd,
                              query,
                              offset,
                              limit,
                            }),
                        },
                      ]
                    : []),
                ]
          }
          fileActionsOnly
          onAdd={() => {
            if (!locked) void pickFiles();
          }}
          onFiles={locked ? undefined : addFiles}
          onSubmit={() => void save()}
        />
        {fileInput}
        <div className="composer-bottom">
          <Button
            type="button"
            className="icon-button"
            disabled={locked}
            aria-label={t("添加文件或图片", "Add files or images")}
            title={t("添加文件或图片", "Add files or images")}
            onClick={() => void pickFiles()}
          >
            <Paperclip size={16} aria-hidden="true" />
          </Button>
          <span className="composer-spacer" />
          <Button type="button" className="plain" disabled={submitting} onClick={onClose}>
            {t("取消", "Cancel")}
          </Button>
          <ComposerSendButton
            title={t("保存并重新发送", "Save and resend")}
            aria-label={t("保存并重新发送", "Save and resend")}
            disabled={!canSend}
            loading={submitting}
            onClick={() => void save()}
          />
        </div>
      </ComposerSurface>
    </div>
  );
}
