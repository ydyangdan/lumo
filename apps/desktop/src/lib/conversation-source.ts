import { createContext, useContext } from "react";
import type { MessageArtifact } from "./message-artifacts";
import type { PreviewTransfer } from "./remote-preview";
import type { Attachment, Message, SendOptions, Session, ToolBlock } from "./types";
import type { ComposerFile } from "@lumo/ui/composer-files";
import type { RemoteComposerCatalog } from "@lumo/protocol/remote-types";

export type ConversationTextBlock = ToolBlock & { truncated?: boolean; contentVersion?: string };

type ConversationTextState = { loading: boolean; text?: string; error?: string };

export interface ConversationTextReader {
  subscribe: (listener: () => void) => () => void;
  get: (messageId: string, block: ConversationTextBlock) => ConversationTextState | undefined;
  cached: (messageId: string, block: ConversationTextBlock) => string | undefined;
  read: (messageId: string, block: ConversationTextBlock) => Promise<string>;
  load: (messageId: string, block: ConversationTextBlock) => Promise<void>;
}

/** A conversation keeps the desktop UI; only its data and commands change owner. */
export interface ConversationSource {
  deviceId: string;
  session: Session;
  online: boolean;
  failed: ReadonlySet<string>;
  artifacts: ReadonlyMap<string, MessageArtifact[]>;
  messageText: ConversationTextReader;
  call: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  readPreview: (
    path: string,
    transfer: PreviewTransfer,
    artifactMessageId?: string,
  ) => Promise<Uint8Array>;
  readBlock: (messageId: string, block: ToolBlock) => Promise<ToolBlock>;
  readUserMessage: (messageId: string) => Promise<{ text: string; mentionIds?: string[] }>;
  editCatalog: () => Promise<RemoteComposerCatalog>;
  readChanges: (
    messageId: string,
    offset: number,
  ) => Promise<{
    changes: NonNullable<Message["fileChanges"]>;
    nextOffset: number | null;
    total: number;
  }>;
  readImage: (
    messageId: string,
    reference: string,
    attachment: boolean,
  ) => Promise<{ data: string; mime: string }>;
  send: (
    text: string,
    attachments?: Attachment[],
    options?: SendOptions,
    files?: ComposerFile[],
  ) => Promise<void>;
  fork: (fromMessageId: string, toMessageId: string) => Promise<void>;
  remove: (messageId: string) => Promise<void>;
  approve: (message: Message, allow: boolean, answer?: string) => Promise<void>;
}

export const ConversationSourceScope = createContext<ConversationSource | undefined>(undefined);
export const useConversationSource = () => useContext(ConversationSourceScope);
