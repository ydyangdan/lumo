import type { TextInput } from "react-native";
import { NavigationModal } from "./NavigationModal";
import { connectionMessage, localize, mobileDeviceLabel } from "./mobile-copy";
import type { Locale } from "@lumo/i18n";
import { useMobileLanguageLifecycle } from "./mobile-language";
import { LanguageSettings } from "./LanguageSettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { isRecoverableConnectionError } from "@lumo/protocol/device-channel";
import {
  ScopedSessionReads,
  sessionSyncScope,
  sessionSyncRetryDelay,
  historyPageDisposition,
  type SessionSyncIssue,
} from "./session-sync";
import { useVoiceInput } from "./use-voice-input";
import { useNewConversationPreferences } from "./use-new-conversation-preferences";
import { ComposerSuggestions, useComposerCatalog } from "./ComposerSuggestions";
import { composerToken } from "./composer-catalog";
import { ModelOptions, useModelCatalog } from "./ModelOptions";
import { reasoningEffortLabel, selectedReasoningModel } from "./model-catalog";
import { usesCursorModelVariants } from "@lumo/protocol/reasoning-effort";
import { ProjectGit } from "./ProjectGit";
import type {
  RemoteAgentSelection,
  RemoteComposerItem,
  RemoteComposerCommand,
  Snapshot,
} from "@lumo/protocol/remote-types";
import * as Crypto from "expo-crypto";
import {
  stoppedPendingRecord,
  visibleAssistantText,
  visibleConversationMessages,
} from "@lumo/protocol/message-text";
import { LinearGradient } from "expo-linear-gradient";
import { SessionList, SessionFilters, filterSessions, type SessionFilter } from "./SessionList";
import { Glass, GlassMaterial, Action, Pressable, ThemedTextInput } from "./MobileControls";
import { ApprovalRemote } from "./ApprovalRemote";
import { TaskQueue } from "./TaskQueue";
import { useTaskIndicators } from "./TaskIndicator";
import { readTaskCenterTarget, TaskCenter, type TaskCenterTarget } from "./TaskCenter";
import { useLumo } from "./use-lumo";
import { LumoPanel, type LumoMessagePanel } from "./LumoPanel";
import { LumoMessage } from "./LumoMessage";
import { LumoAvatar } from "./LumoAvatar";
import { AgentMark } from "./AgentMark";
import { mobileLumoConversation } from "./lumo-state";
import { lumoWorkState, type LumoWork } from "@lumo/protocol/lumo";
import { TeamTasks } from "./TeamTasks";
import { MobileTheme, useMobileTheme, useMobileThemeLifecycle, warn } from "./mobile-theme";
import { useMobileStyles } from "./mobile-styles";
import { DevicePage } from "./DevicePage";
import { canControlDesktop } from "./device-connections";
import { canKeepDesktop } from "@lumo/protocol/remote-types";
import { RemoteWindow } from "./RemoteWindow";
import { DeviceTaskReply } from "./DeviceCoordination";
import { DeviceMentions, type DeviceMention } from "./DeviceMentions";
import { backgroundSession, useBackgroundCatalog, useBackgroundTasks } from "./background-tasks";
import { BackgroundTaskReply, RemoteAvailabilityCard } from "./RemoteAvailabilityCard";
import { deviceCoordinator } from "./device-coordination";
import { useUsageMetrics } from "./usage";
import * as Clipboard from "expo-clipboard";
import {
  ConversationShare,
  ConversationShareManager,
  MobileShareMessageControls,
  MobileShareSelectionFooter,
  MobileShareSelectionHeader,
  MobileShareTextSelection,
  useMobileConversationShare,
  type MobileShareMode,
  type ConversationShareTarget,
} from "./ConversationShare";
import { useAndroidUpdate } from "./client-updates";
import { useMobileNavigation } from "./navigation";
import { MobileSearch } from "./MobileSearch";
import { useLayoutViewportHeight, useVisualViewport } from "./layout-viewport";
import {
  isOnDesktop,
  outgoingByAnchor,
  shouldQueueOutgoing,
  type OutgoingMessage,
} from "./outgoing-message";
import React, {
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  Platform,
  ActivityIndicator,
  Animated,
  AccessibilityInfo,
  Alert,
  KeyboardAvoidingView,
  Keyboard,
  AppState,
  useWindowDimensions,
  PanResponder,
  type NativeScrollEvent,
  type ViewStyle,
} from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "./MobileIcon";
import { StatusBar } from "expo-status-bar";
import PairingScanner from "./PairingScanner";
import { parsePairingLink } from "@lumo/protocol";
import type { LumoLinkTarget } from "@lumo/protocol/lumo-links";
import { isLumoReceiptMessage } from "@lumo/protocol/message-text";
import * as Linking from "expo-linking";
import { connection, type MobileSession, type MobileAttachment } from "./connection";
import { pickAttachments } from "./attachments";
import { MessageContent, MessageAttachments } from "./MessageContent";
import { markdownExcerpt } from "./MarkdownMessage";
import { conversationCache, type ConversationPosition } from "./conversation-cache";
import { messageImageCache } from "./message-image-cache";
import { createConversationScroll } from "@lumo/ui/conversation-scroll";
const statusLabel = (s: string) =>
  ({
    thinking: localize("执行中", "Running"),
    approval: localize("待审批", "Awaiting approval"),
    completed: localize("已完成", "Completed"),
    error: localize("需关注", "Needs attention"),
    cancelled: localize("已暂停", "Paused"),
    idle: localize("就绪", "Ready"),
  })[s] || s;

type LumoMessageTool = {
  kind: LumoMessagePanel;
  deviceId?: string;
  sessionId: string;
  messageId: string;
  discussionId?: string;
};

type LumoReply = { id: string; sessionId: string; messageId: string; text: string };

function shareableMessageRole(message: MobileSession["messages"][number]) {
  const { role, blocks, text } = message;
  if (
    (role !== "user" && role !== "assistant" && role !== "system") ||
    isLumoReceiptMessage(message)
  )
    return;
  const hasText = blocks?.length
    ? blocks.some((block) => block.type === "text" && !block.textReference && block.text.trim())
    : text.trim();
  if (hasText) return role;
}

function ConversationMessageRow({
  message,
  children,
  share,
  onLayout,
}: {
  message: MobileSession["messages"][number];
  children: React.ReactNode;
  share?: MobileShareMode;
  onLayout?: React.ComponentProps<typeof View>["onLayout"];
}) {
  const { colors } = useMobileTheme();
  const styles = useMobileStyles();
  const user = message.role === "user";
  const role = share ? shareableMessageRole(message) : undefined;
  const rowDraft = role ? share?.draft.byId.get(message.id) : undefined;
  const row = (
    <View
      nativeID={Platform.OS === "web" ? `conversation-message-${message.id}` : undefined}
      {...(Platform.OS === "web" && role ? { dataSet: { shareRow: message.id } } : {})}
      collapsable={user ? false : undefined}
      onLayout={onLayout}
      style={[
        styles.message,
        user && { alignSelf: "flex-end" },
        !!role && { borderRadius: 10 },
        rowDraft?.included && { backgroundColor: colors.canvas },
      ]}
    >
      {children}
      {share && role && (
        <MobileShareMessageControls id={message.id} role={role} draft={share.draft} />
      )}
    </View>
  );
  // Keep the row's Yoga layout while letting the native scroller anchor to text views.
  return Platform.OS === "web" ? row : <View style={{ display: "contents" }}>{row}</View>;
}

function Mobile({ locale }: { locale: Locale }) {
  const { colors, nav, scheme } = useMobileTheme();
  const styles = useMobileStyles();
  const [conversationShare, setConversationShare] = useState<ConversationShareTarget>();
  const appUpdate = useAndroidUpdate();
  const inset = useSafeAreaInsets();
  const { width, height: windowHeight } = useWindowDimensions();
  const layoutHeight = useLayoutViewportHeight(windowHeight);
  const viewport = useVisualViewport();
  const height = viewport?.height ?? windowHeight;
  const viewportTop = viewport?.top ?? 0;
  const [nativeKeyboardVisible, setNativeKeyboardVisible] = useState(false);
  useEffect(() => {
    if (Platform.OS === "web") return;
    const show = Keyboard.addListener("keyboardDidShow", () => setNativeKeyboardVisible(true));
    const hide = Keyboard.addListener("keyboardDidHide", () => setNativeKeyboardVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const keyboardVisible = viewport ? layoutHeight - height > 100 : nativeKeyboardVisible;
  const bottomInset = keyboardVisible ? 0 : inset.bottom;
  const appWidth = Math.min(width, 720);
  const drawerWidth = Math.min(appWidth - 42, 336);
  const wide = appWidth >= 600;
  const pagePadding = wide ? 20 : Math.max(12, inset.left, inset.right);
  const moreAnchor = useRef<View>(null);
  const deviceMoreAnchor = useRef<View>(null);
  const [morePosition, setMorePosition] = useState<{
    top: number;
    right: number;
  } | null>(null);
  const measureMore = (deviceMenu = false, onMeasured?: () => void) => {
    const anchor = deviceMenu ? deviceMoreAnchor.current : moreAnchor.current;
    anchor?.measureInWindow((x, y, w, h) => {
      const anchorTop = y - viewportTop;
      const below = anchorTop + h + 4;
      const deviceMenuHeight = 2 * 44 + 12;
      setMorePosition({
        top:
          deviceMenu && below + deviceMenuHeight > height - bottomInset - 8
            ? Math.max(inset.top + 4, anchorTop - deviceMenuHeight - 4)
            : below,
        right: Math.max(12, width - x - w),
      });
      onMeasured?.();
    });
  };
  const [picker, setPickerState] = useState<
    | "agent"
    | "account"
    | "model"
    | "effort"
    | "workspace"
    | "mode"
    | "members"
    | "manage"
    | "sessions"
    | "projects"
    | "device"
    | "deviceMore"
    | "remoteDesktop"
    | "availability"
    | "permission"
    | "composer"
    | "more"
    | null
  >(null);
  const [reduceMotion, setReduceMotion] = useState(false);
  useEffect(() => {
    if (Platform.OS === "web") {
      const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
      const update = () => setReduceMotion(preference.matches);
      update();
      preference.addEventListener("change", update);
      return () => preference.removeEventListener("change", update);
    }
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotion);
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    return () => subscription.remove();
  }, []);
  const lastPicker = useRef(picker);
  if (picker !== null) lastPicker.current = picker;
  const presentedPicker = picker ?? lastPicker.current;
  const floatingMenu = presentedPicker === "more" || presentedPicker === "deviceMore";
  const manageOrigin = useRef<"sessions" | "search" | null>(null);
  const drawerOpen =
    picker === "sessions" || (picker === "manage" && manageOrigin.current !== null);
  const drawerProgress = useRef(new Animated.Value(0)).current;
  const configurationFromOverview = useRef(false);
  const setPicker = (next: typeof picker) => {
    if (next === null || picker === null) configurationFromOverview.current = false;
    if (next !== null && picker === null) Keyboard.dismiss();
    drawerProgress.stopAnimation();
    if (picker === "sessions" && next === null) {
      Animated.timing(drawerProgress, {
        toValue: 0,
        duration: reduceMotion ? 0 : 180,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setPickerState(null);
      });
    } else setPickerState(next);
  };
  const configurationParent =
    picker === "projects"
      ? "workspace"
      : configurationFromOverview.current && picker !== "composer"
        ? "composer"
        : null;
  const finishConfiguration = () => {
    const next = configurationFromOverview.current ? "composer" : null;
    setPickerState((previous) => (previous === picker ? next : previous));
  };
  useEffect(() => {
    if (!drawerOpen) return;
    drawerProgress.setValue(0);
    Animated.timing(drawerProgress, {
      toValue: 1,
      duration: reduceMotion ? 0 : 220,
      useNativeDriver: true,
    }).start();
    return () => drawerProgress.stopAnimation();
  }, [drawerOpen, drawerProgress]);
  const messageScroll = useRef<ScrollView>(null);
  const shareHistory = useRef<HTMLElement>(null);
  const nativeShareRows = useRef(new Map<string, { y: number; height: number }>());
  const followMessages = useRef(true);
  const scrollScope = useRef("");
  const restorePosition = useRef<ConversationPosition | undefined>(undefined);
  const webMessageScroll = useRef<ReturnType<typeof createConversationScroll> | undefined>(
    undefined,
  );
  const nativeScrollLayout = useRef({ viewportHeight: 0, contentHeight: 0 });
  const nativeScrollFrame = useRef<number | undefined>(undefined);
  const nativeScrollGesture = useRef(false);
  const nativeHistoryCommit = useRef<{ settle: () => void; defer: () => void }>(undefined);
  const [showLatest, setShowLatest] = useState(false);

  const [state, setState] = useState(connection.state);
  const [foreground, setForeground] = useState(() =>
    Platform.OS === "web"
      ? document.visibilityState === "visible"
      : !AppState.currentState || AppState.currentState === "active",
  );
  const [remoteDesktop, setRemoteDesktop] = useState<string>();
  const [devicesRestored, setDevicesRestored] = useState(false);
  const {
    tab,
    setTab,
    sessionId: routeSessionId,
    setSessionId,
    back,
    navigate,
  } = useMobileNavigation();
  const [lumoPanel, setLumoPanel] = useState<"work" | "settings">();
  const [lumoMessageTool, setLumoMessageTool] = useState<LumoMessageTool>();
  const [taskCenterTarget, setTaskCenterTarget] = useState<{
    deviceId: string | undefined;
    target: TaskCenterTarget;
  }>();
  const previousTab = useRef(tab === "search" ? "new" : tab);
  if (tab !== "search") previousTab.current = tab;
  const remoteApprovalOnly = state.snapshot.capabilities?.includes("approval_only_v1");
  const contentTab = tab === "search" ? previousTab.current : tab;
  const lumoPage = contentTab === "lumo";
  const lumo = useLumo(state, lumoPage);
  const sessionId = lumoPage ? lumo.parent?.id || "" : routeSessionId;
  const utilityPage =
    contentTab === "device" ||
    contentTab === "settings" ||
    contentTab === "shares" ||
    contentTab === "tasks";
  const activeShare =
    !utilityPage &&
    conversationShare?.sessionId === sessionId &&
    conversationShare?.deviceId === state.activeDeviceId
      ? conversationShare
      : undefined;
  const share = useMobileConversationShare(
    activeShare,
    () => setConversationShare(undefined),
    reduceMotion,
  );
  const sharePreview = !!activeShare && (share.preview || !!share.draft.published);
  useEffect(() => {
    if (!activeShare) {
      setConversationShare(undefined);
      nativeShareRows.current.clear();
    }
  }, [activeShare]);
  const scrollKey = JSON.stringify([state.activeDeviceId || "", sessionId]);
  const scrollViewScope = utilityPage ? "" : scrollKey;
  if (scrollScope.current !== scrollViewScope) {
    const saved = conversationCache.view(state.activeDeviceId || "", sessionId).position;
    scrollScope.current = scrollViewScope;
    restorePosition.current = saved;
    followMessages.current = saved?.follow ?? true;
    nativeScrollGesture.current = false;
    nativeScrollLayout.current = { viewportHeight: 0, contentHeight: 0 };
    nativeShareRows.current.clear();
  }
  useLayoutEffect(
    () => () => {
      if (nativeScrollFrame.current !== undefined) cancelAnimationFrame(nativeScrollFrame.current);
      nativeScrollFrame.current = undefined;
    },
    [scrollViewScope],
  );
  const [searchPresented, setSearchPresented] = useState(tab === "search");
  const searchMounted = useRef(tab === "search");
  if (searchPresented) searchMounted.current = true;
  const drawerShell = useRef<View>(null);
  const drawerHeading = useRef<View>(null);
  const manageHeading = useRef<View>(null);
  const wasSearching = useRef(searchPresented);
  const wasManaging = useRef(false);
  useLayoutEffect(() => {
    if (Platform.OS === "web") {
      const shell = drawerShell.current as unknown as HTMLElement | null;
      if (shell) shell.inert = searchPresented || picker === "manage";
      if (picker === "manage" && !wasManaging.current) {
        (manageHeading.current as unknown as HTMLElement)?.focus({ preventScroll: true });
      } else if (
        (wasSearching.current || wasManaging.current) &&
        !searchPresented &&
        picker === "sessions"
      ) {
        (drawerHeading.current as unknown as HTMLElement)?.focus({ preventScroll: true });
      }
    }
    wasSearching.current = searchPresented;
    wasManaging.current = picker === "manage";
  }, [searchPresented, picker]);
  useEffect(() => {
    if (tab === "search") {
      setSearchPresented(true);
      setPickerState("sessions");
      drawerProgress.stopAnimation();
      drawerProgress.setValue(1);
    }
  }, [tab, drawerProgress]);
  const openPage = (page: "device" | "settings" | "tasks") => {
    setPicker(null);
    setTab(page);
  };
  useEffect(() => {
    if (picker !== "more" && picker !== "deviceMore") return;
    const frame = requestAnimationFrame(() => measureMore(picker === "deviceMore"));
    return () => cancelAnimationFrame(frame);
  }, [picker, width, height, viewportTop, inset.top, bottomInset]);
  useEffect(() => {
    if (Platform.OS !== "web" || (picker !== "more" && picker !== "deviceMore")) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setPickerState(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [picker]);
  useLayoutEffect(() => {
    setShowLatest(!followMessages.current);
    setSendError("");
  }, [scrollKey]);
  const [scanning, setScanning] = useState(false);
  const incomingLink = useRef<string | null>(null);
  const usage = useUsageMetrics();
  const [draft, setDraftText] = useState("");
  const [mentions, setMentions] = useState<DeviceMention[]>([]);
  const [references, setReferences] = useState<RemoteComposerItem[]>([]);
  const [lumoReply, setLumoReply] = useState<{ deviceId?: string; reference: LumoReply }>();
  const activeLumoReply =
    lumoReply?.deviceId === state.activeDeviceId && lumoReply?.reference.sessionId === sessionId
      ? lumoReply.reference
      : undefined;
  const [dismissedSuggestion, setDismissedSuggestion] = useState("");
  const [background, setBackground] = useState(false);
  const [caret, setCaret] = useState(0);
  const setDraft = (text: string | ((previous: string) => string)) => {
    setDraftText(text);
    if (typeof text === "string") {
      setMentions([]);
      setReferences([]);
      setLumoReply(undefined);
      setDismissedSuggestion("");
      setBackground(false);
      setCaret(text.length);
    }
  };
  const [sourceMessageId, setSourceMessageId] = useState("");
  const requestInFlight = useRef(false);
  const composerInput = useRef<TextInput>(null);
  const newConversationPreferences = useNewConversationPreferences(state.activeDeviceId);
  const { preferences } = newConversationPreferences;
  const [backgroundAgentId, setBackgroundAgentId] = useState("");
  const pendingSend = useRef<{ key: string; id: string } | null>(null);
  const [workspace, setDefaultWorkspace] = useState("");
  const [projectWorkspace, setProjectWorkspace] = useState<string>();
  const setWorkspace = (id: string) => {
    setDefaultWorkspace(id);
    setProjectWorkspace(undefined);
  };
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [outgoing, setOutgoing] = useState<OutgoingMessage[]>([]);
  const [sendError, setSendError] = useState("");
  const [filter, setFilter] = useState<"all" | "active" | "archived">("all");
  const [mode, setMode] = useState<"single" | "team">("single");
  const [files, setFiles] = useState<MobileAttachment[]>([]);
  const [uploading, setUploading] = useState("");
  const [manageId, setManageId] = useState("");
  const [rename, setRename] = useState("");
  const [editingDevice, setEditingDevice] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const previousDevice = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousDevice.current && previousDevice.current !== state.activeDeviceId) {
      for (const file of files)
        void connection
          .requestToDevice(previousDevice.current, "upload_remove", { uploadId: file.id })
          .catch(() => {});
      setSessionId("");
      setDraft("");
      setFiles([]);
      setSourceMessageId("");
      setBackgroundAgentId("");
      pendingSend.current = null;
      setWorkspace("");
      setMode("single");
      setManageId("");
      setDirectory(undefined);
      setSearch("");
      setPicker(null);
      setLumoPanel(undefined);
      setLumoMessageTool(undefined);
      setTaskCenterTarget(undefined);
    }
    previousDevice.current = state.activeDeviceId;
  }, [state.activeDeviceId]);
  const [search, setSearch] = useState("");
  const [searchFilter, setSearchFilter] = useState<SessionFilter>("all");
  const [directory, setDirectory] = useState<{
    path: string;
    parent: string | null;
    name: string;
    entries: { path: string; name: string; kind?: "file" | "directory" }[];
  }>();
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const browseProjects = async (path = "") => {
    if (!state.snapshot.capabilities?.includes("project_browser")) {
      warn(
        localize(
          "请先将电脑端更新到最新版本。",
          "Update Lumo on your computer to the latest version.",
        ),
      );
      return;
    }
    setPicker("projects");
    setDirectoryBusy(true);
    try {
      setDirectory(await connection.request("browse_projects", { path }));
    } catch (error) {
      warn((error as Error).message);
    } finally {
      setDirectoryBusy(false);
    }
  };
  const selectProject = async (path = directory?.path) => {
    if (!path) return;
    setDirectoryBusy(true);
    try {
      const result = await connection.request<{
        workspace: { id: string };
        snapshot: typeof state.snapshot;
      }>("select_project", { path });
      connection.update({ snapshot: result.snapshot });
      setWorkspace(result.workspace.id);
      finishConfiguration();
    } catch (error) {
      warn((error as Error).message);
    } finally {
      setDirectoryBusy(false);
    }
  };
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const connectCode = (value: string) => {
    setScanning(false);
    openPage("device");
    try {
      parsePairingLink(value);
    } catch {
      warn(
        localize(
          "请扫描电脑端 Lumo 生成的连接二维码。",
          "Scan the connection QR code generated by Lumo on your computer.",
        ),
      );
      return;
    }
    if (incomingLink.current === value) return;
    incomingLink.current = value;
    setBusy(true);
    void connection
      .connect(value)
      .catch((error: Error) => {
        incomingLink.current = null;
        warn(error.message);
      })
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    const dispose = connection.subscribe((next) => {
      conversationCache.reconcile(next);
      messageImageCache.reconcile(next);
      setRemoteDesktop((id) => {
        if (!id) return undefined;
        const target = connection.snapshotFor(id);
        return canKeepDesktop(
          next.devices?.find((device) => device.id === id),
          target,
        )
          ? id
          : undefined;
      });
      setState(next);
    });
    void connection
      .restore()
      .finally(() => setDevicesRestored(true))
      .then(() => deviceCoordinator.restore().catch(() => {}))
      .then(() => Linking.getInitialURL())
      .then((url) => {
        if (url?.startsWith("lumo://pair")) {
          connectCode(url);
        }
      })
      .catch(() => {});
    const event = Linking.addEventListener("url", ({ url }) => {
      if (url.startsWith("lumo://pair")) {
        connectCode(url);
      }
    });
    const setActive = (active: boolean) => {
      setForeground(active);
      if (!active) setRemoteDesktop(undefined);
      connection.setActive(active);
    };
    const active = AppState.addEventListener("change", (s) => setActive(s === "active"));
    const online = () => connection.setActive(true);
    const visibility = () => setActive(document.visibilityState === "visible");
    if (Platform.OS === "web") {
      window.addEventListener("online", online);
      document.addEventListener("visibilitychange", visibility);
    }
    return () => {
      dispose();
      event.remove();
      active.remove();
      if (Platform.OS === "web") {
        window.removeEventListener("online", online);
        document.removeEventListener("visibilitychange", visibility);
      }
    };
  }, []);
  const navigationScope = JSON.stringify([state.activeDeviceId || "", sessionId]);
  const previousNavigationScope = useRef(navigationScope);
  const navigationVersion = useRef(0);
  const navigationChanged = previousNavigationScope.current !== navigationScope;
  if (navigationChanged) {
    previousNavigationScope.current = navigationScope;
    navigationVersion.current++;
  }
  const syncScope = sessionSyncScope(state, sessionId, navigationVersion.current);
  const syncReads = useRef(new ScopedSessionReads()).current;
  syncReads.select(syncScope);
  const liveSyncScope = () =>
    sessionSyncScope(connection.state, sessionRef.current, navigationVersion.current);
  const lumoLinkScope = `${syncScope}:${tab}`;
  const lumoLinkReads = useRef(new ScopedSessionReads()).current;
  lumoLinkReads.select(lumoLinkScope);
  const [lumoLinkRead, setLumoLinkRead] = useState<{
    scope: string;
    kind: LumoLinkTarget["kind"];
    error?: string;
  }>();
  const activeLumoLinkRead = lumoLinkRead?.scope === lumoLinkScope ? lumoLinkRead : undefined;
  // Loading a linked chat selects it on the host. Keep the source view from reselecting itself.
  const openingLinkedSession = activeLumoLinkRead?.kind === "session" && !activeLumoLinkRead.error;
  useEffect(() => setLumoLinkRead(undefined), [lumoLinkScope]);
  useLayoutEffect(() => () => nativeHistoryCommit.current?.settle(), [scrollViewScope, syncScope]);
  const [historyRead, setHistoryRead] = useState<{ scope: string; busy: boolean }>();
  const historyBusy = historyRead?.scope === syncScope && historyRead.busy;
  const [historyIssue, setHistoryIssue] = useState<SessionSyncIssue>();
  const [sessionIssue, setSessionIssue] = useState<SessionSyncIssue>();
  const [operationIssue, setOperationIssue] = useState<SessionSyncIssue>();
  const sessionLoadError = sessionIssue?.scope === syncScope ? sessionIssue.message : "";
  const historyLoadError = historyIssue?.scope === syncScope ? historyIssue.message : "";
  const actionLoadError =
    operationIssue?.scope === `${navigationScope}:${navigationVersion.current}`
      ? operationIssue.message
      : "";
  const [syncRetry, setSyncRetry] = useState(0);
  const [historyRetry, setHistoryRetry] = useState(0);
  const syncAttempts = useRef(0);
  const historyAttempts = useRef(0);
  const historyWanted = useRef("");
  const historyReset = useRef("");
  if (navigationChanged) {
    historyWanted.current = "";
    historyReset.current = "";
    syncAttempts.current = 0;
    historyAttempts.current = 0;
  }
  const deviceId = state.activeDeviceId;
  const indicators = useTaskIndicators(deviceId);
  const connected = state.status === "connected";
  const supportsBackground = !remoteApprovalOnly && !!state.availability?.nativeTasks;
  const { catalog: backgroundCatalog, error: backgroundCatalogError } = useBackgroundCatalog(
    deviceId,
    connected && background,
  );
  const {
    tasks: backgroundTasks,
    refresh: refreshBackground,
    add: addBackground,
  } = useBackgroundTasks(deviceId, connected && supportsBackground);
  const backgroundTask = backgroundTasks.find((task) => task.sessionId === sessionId);
  const desktopSession = state.snapshot.sessions.find((session) => session.id === sessionId);
  const runs = useSyncExternalStore(deviceCoordinator.subscribe, () => deviceCoordinator.runs);
  const oldRuns = runs.filter((run) => !run.origin && run.tasks[0]?.deviceId === deviceId);
  const currentOldRun = oldRuns.find((run) => run.id === sessionId);
  const current = useMemo(
    () => desktopSession ?? (backgroundTask ? backgroundSession(backgroundTask) : undefined),
    [desktopSession, backgroundTask],
  );
  const visibleSession =
    foreground &&
    connected &&
    !remoteApprovalOnly &&
    !utilityPage &&
    tab !== "search" &&
    !searchPresented &&
    picker === null &&
    !remoteDesktop &&
    !scanning &&
    !activeShare &&
    current?.messageView !== "preview"
      ? current
      : undefined;
  useEffect(() => {
    if (visibleSession) indicators.markSessionViewed(visibleSession);
  }, [visibleSession, deviceId, state.connectionEpoch]);
  const lumoHistoryReady =
    lumoPage &&
    state.authorization !== "revoked" &&
    current?.kind === "lumo" &&
    current.messageView !== "preview" &&
    (!current.archivedAt || !connected);
  const lumoNeedsView =
    lumoPage &&
    !!lumo.parent &&
    !lumo.parent.archivedAt &&
    (!lumoHistoryReady ||
      state.snapshot.selectedSessionId !== sessionId ||
      current?.historyVersion !== current?.detailVersion);
  const lumoLoadError = lumo.openError || sessionLoadError;
  const lumoLoading =
    lumoPage &&
    !lumoHistoryReady &&
    !lumoLoadError &&
    state.authorization !== "revoked" &&
    (!devicesRestored ||
      state.status === "connecting" ||
      (state.status === "waiting" && !state.error) ||
      (connected && (!state.snapshot.updated || lumo.supported)));
  const lumoUnavailable = lumoPage && !lumoHistoryReady && !lumoLoading;
  const displaySessions = [
    ...state.snapshot.sessions.filter((session) => !session.scheduleId && session.kind !== "lumo"),
    ...backgroundTasks
      .filter((task) => !state.snapshot.sessions.some((session) => session.id === task.sessionId))
      .map(backgroundSession),
    ...oldRuns.map((run) => ({
      id: run.id,
      name: run.title,
      status: "completed",
      mode: "single" as const,
      created: run.created,
      agentId: "",
      workspaceId: "",
      messages: [],
    })),
  ];
  const coordinationRuns = runs.filter(
    (run) => run.origin?.deviceId === deviceId && run.origin?.sessionId === sessionId,
  );
  const coordinationTurns: MobileSession["messages"] = coordinationRuns.flatMap((run) =>
    run.origin
      ? [
          {
            id: run.origin.userMessageId,
            role: "user",
            name: localize("你", "You"),
            time: run.created,
            text:
              run.tasks.map((task) => "@" + task.deviceName).join(" ") +
              " " +
              run.tasks[0].instruction,
          },
        ]
      : [],
  );
  const currentMessages = useMemo(
    () =>
      visibleConversationMessages(
        current?.messageView === "preview" ? [] : current?.messages || [],
      ),
    [current?.messageView, current?.messages],
  );
  const lumoConversation = useMemo(
    () =>
      current?.kind === "lumo"
        ? mobileLumoConversation(current.id, currentMessages, lumo.work)
        : undefined,
    [current?.id, current?.kind, currentMessages, lumo.work],
  );
  const history = lumoConversation?.messages ?? currentMessages;
  const messageTool =
    !utilityPage &&
    current?.kind === "lumo" &&
    lumoMessageTool?.deviceId === deviceId &&
    lumoMessageTool?.sessionId === current.id
      ? lumoMessageTool
      : undefined;
  useEffect(() => {
    if (
      lumoMessageTool &&
      (utilityPage ||
        lumoMessageTool.sessionId !== sessionId ||
        lumoMessageTool.deviceId !== deviceId)
    )
      setLumoMessageTool(undefined);
  }, [deviceId, lumoMessageTool, sessionId, utilityPage]);
  const toolMessageId =
    messageTool && (lumoConversation?.earlier.get(messageTool.messageId) ?? messageTool.messageId);
  const toolMessage = toolMessageId
    ? history.find((message) => message.id === toolMessageId)
    : undefined;
  const relatedMessages = toolMessageId ? lumoConversation?.related.get(toolMessageId) : undefined;
  const savingStoppedRun =
    !!current?.messages.some(stoppedPendingRecord) &&
    !current.messages.some(
      (message) =>
        ["thinking", "approval"].includes(message.status || "") && !stoppedPendingRecord(message),
    );
  const messages = coordinationTurns.length
    ? coordinationTurns.reduce((rows, turn) => {
        const position = rows.findIndex((message) => message.time > turn.time);
        return position < 0
          ? [...rows, turn]
          : [...rows.slice(0, position), turn, ...rows.slice(position)];
      }, history)
    : history;
  const scrollReady =
    (!lumoPage || lumoHistoryReady) && messages.length > 0 && current?.messageView !== "preview";
  const hasEarlierMessages =
    !!current?.messages.length && (current.messageTotal || 0) > current.messages.length;
  const showHistoryControls = !lumoUnavailable && !lumoLoading && !!current && !!messages.length;
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || utilityPage || !scrollReady) return;
    const viewport = messageScroll.current?.getScrollableNode() as HTMLElement | undefined;
    const body = viewport?.firstElementChild as HTMLElement | undefined;
    if (!viewport || !body) return;
    shareHistory.current = viewport;
    viewport.style.overflowAnchor = "none";
    const view = conversationCache.view(deviceId || "", sessionId);
    const controller = createConversationScroll(viewport, body, {
      rowSelector: '[id^="conversation-message-"]',
      readingSelector: '[id^="conversation-reading-"]',
      initial: view.position,
      onChange: (position) => {
        followMessages.current = position.follow;
        setShowLatest(!position.follow);
        conversationCache.view(deviceId || "", sessionId).position = position;
      },
    });
    webMessageScroll.current = controller;
    return () => {
      controller.destroy();
      webMessageScroll.current = undefined;
      shareHistory.current = null;
    };
  }, [scrollViewScope, scrollReady]);
  const reconcileNativeScroll = () => {
    const { contentHeight, viewportHeight } = nativeScrollLayout.current;
    if (
      !contentHeight ||
      !viewportHeight ||
      nativeScrollGesture.current ||
      (restorePosition.current && !scrollReady) ||
      (!restorePosition.current && !followMessages.current) ||
      nativeScrollFrame.current !== undefined
    )
      return;
    nativeScrollFrame.current = requestAnimationFrame(() => {
      nativeScrollFrame.current = undefined;
      if (scrollScope.current !== scrollKey || nativeScrollGesture.current) return;
      const saved = restorePosition.current;
      restorePosition.current = undefined;
      if (followMessages.current) messageScroll.current?.scrollToEnd({ animated: false });
      else if (saved) messageScroll.current?.scrollTo({ y: saved.y, animated: false });
    });
  };
  useLayoutEffect(() => {
    if (Platform.OS !== "web" && !utilityPage && scrollReady) reconcileNativeScroll();
  }, [scrollViewScope, scrollReady]);
  const setMessageFollow = (follow: boolean) => {
    followMessages.current = follow;
    setShowLatest(!follow);
    const view = conversationCache.view(deviceId || "", sessionId);
    if (view.position) view.position = { ...view.position, follow };
  };
  const scrollToLatest = () => {
    if (Platform.OS === "web") {
      if (webMessageScroll.current) webMessageScroll.current.bottom();
      else setMessageFollow(true);
      return;
    }
    nativeScrollGesture.current = false;
    nativeHistoryCommit.current?.settle();
    restorePosition.current = undefined;
    setMessageFollow(true);
    reconcileNativeScroll();
  };
  const canManageSession = (session: MobileSession) =>
    state.snapshot.sessions.some((item) => item.id === session.id);
  const visibleOutgoing = outgoing.filter(
    (turn) =>
      turn.deviceId === deviceId && turn.sessionId === sessionId && !isOnDesktop(turn, current),
  );
  const outgoingRows = outgoingByAnchor(messages, visibleOutgoing);
  const renderOutgoing = (turns: OutgoingMessage[] = []) =>
    turns.map((turn) => (
      <View key={turn.id} style={[styles.message, { alignSelf: "flex-end" }]}>
        <View style={styles.userMessage}>
          {!!turn.text.trim() && (
            <Text style={styles.messageText} selectable>
              {turn.text.trim()}
            </Text>
          )}
          {turn.attachments.map((file) => (
            <View key={file.id} style={[styles.attachmentChip, { marginTop: 4 }]}>
              <Ionicons name="document-outline" size={16} color={colors.accent} />
              <Text numberOfLines={1} style={[styles.smallMuted, { flexShrink: 1 }]}>
                {file.name}
              </Text>
            </View>
          ))}
        </View>
        <Text accessibilityLiveRegion="polite" style={styles.outgoingStatus}>
          {turn.accepted
            ? localize("电脑已接收 · 正在同步", "Received by computer · Syncing")
            : localize("发送中…", "Sending…")}
        </Text>
      </View>
    ));
  const refreshSession = async (id: string, targetDevice: string) => {
    await connection.viewSession(targetDevice, id);
    const session = connection
      .snapshotFor(targetDevice)
      ?.snapshot.sessions.find((item) => item.id === id);
    if (!session)
      throw Error(
        localize("电脑上找不到这段会话。", "This conversation could not be found on the computer."),
      );
    return session;
  };
  useEffect(() => {
    if (!outgoing.length) return;
    setOutgoing((turns) => {
      const remaining = turns.filter(
        (turn) =>
          turn.deviceId !== deviceId ||
          !isOnDesktop(
            turn,
            state.snapshot.sessions.find((session) => session.id === turn.sessionId),
          ),
      );
      return remaining.length === turns.length ? turns : remaining;
    });
  }, [state.snapshot, deviceId, outgoing.length]);
  useEffect(() => {
    setSessionIssue(undefined);
    if (
      !sessionId ||
      !deviceId ||
      !connected ||
      utilityPage ||
      openingLinkedSession ||
      (lumoPage && !lumoNeedsView) ||
      currentOldRun ||
      (backgroundTask && !desktopSession)
    )
      return;
    const token = syncReads.begin("view", syncScope);
    if (!token) return;
    let cancelled = false;
    void refreshSession(sessionId, deviceId)
      .then(() => {
        if (!cancelled && syncReads.owns(token, liveSyncScope())) syncAttempts.current = 0;
      })
      .catch((error: Error) => {
        if (!cancelled && syncReads.owns(token, liveSyncScope()))
          setSessionIssue({
            scope: syncScope,
            message: error.message,
            recoverable: isRecoverableConnectionError(error),
          });
      })
      .finally(() => syncReads.finish(token, liveSyncScope()));
    return () => {
      cancelled = true;
      syncReads.finish(token, liveSyncScope());
    };
  }, [
    sessionId,
    deviceId,
    connected,
    state.connectionEpoch,
    utilityPage,
    openingLinkedSession,
    lumoPage,
    lumoNeedsView,
    backgroundTask?.sessionId,
    desktopSession?.id,
    currentOldRun?.id,
    syncRetry,
  ]);
  useEffect(() => {
    if (!connected || utilityPage || sessionIssue?.scope !== syncScope || !sessionIssue.recoverable)
      return;
    const timer = setTimeout(
      () => setSyncRetry((value) => value + 1),
      sessionSyncRetryDelay(syncAttempts.current++),
    );
    return () => clearTimeout(timer);
  }, [connected, utilityPage, syncScope, sessionIssue, syncRetry]);
  useEffect(() => {
    if (!connected || utilityPage || historyIssue?.scope !== syncScope || !historyIssue.recoverable)
      return;
    const timer = setTimeout(() => {
      setHistoryIssue(undefined);
      setHistoryRetry((value) => value + 1);
    }, sessionSyncRetryDelay(historyAttempts.current++));
    return () => clearTimeout(timer);
  }, [connected, utilityPage, syncScope, historyIssue, historyRetry]);
  const waitForHistoryScroll = async () => {
    if (Platform.OS === "web") {
      webMessageScroll.current?.reconcile();
    } else if (nativeScrollGesture.current) {
      // Prepending during a native fling changes its scroll offsets while it is still settling.
      await new Promise<void>((resolve) => {
        let idle: ReturnType<typeof setTimeout>;
        const settle = () => {
          clearTimeout(idle);
          nativeHistoryCommit.current = undefined;
          resolve();
        };
        const defer = () => {
          clearTimeout(idle);
          // A cancelled gesture may have no end event.
          idle = setTimeout(settle, 180);
        };
        nativeHistoryCommit.current = { settle, defer };
        defer();
      });
    }
  };
  const loadHistory = (source: "auto" | "scroll" | "manual" = "scroll") => {
    if (!deviceId || !connected || connection.state.status !== "connected") return;
    if (source !== "manual" && historyIssue?.scope === syncScope && historyIssue.recoverable)
      return;
    const latest = connection.state.snapshot.sessions.find((session) => session.id === sessionId);
    if (
      latest?.messageView === "preview" ||
      (latest?.detailVersion && latest.historyVersion !== latest.detailVersion) ||
      !latest?.messages.length ||
      (latest.messageTotal || 0) <= latest.messages.length
    )
      return;
    const token = syncReads.begin("history", syncScope);
    if (!token) return;
    const owns = () => syncReads.owns(token, liveSyncScope());
    const id = latest.id,
      before = latest.messages[0].id,
      version = latest.detailVersion;
    historyWanted.current = navigationScope;
    if (source === "manual") {
      if (Platform.OS === "web") webMessageScroll.current?.pause();
      else {
        restorePosition.current = undefined;
        setMessageFollow(false);
      }
    }
    setHistoryIssue(undefined);
    setHistoryRead({ scope: syncScope, busy: true });
    void connection
      .request<MobileSession>("message_history", { sessionId: id, before })
      .then(async (page) => {
        if (!owns()) return;
        if (page?.messages?.length) await waitForHistoryScroll();
        if (!owns() || connection.state.status !== "connected") return;
        const snapshot = connection.state.snapshot;
        const current = snapshot.sessions.find((session) => session.id === id);
        const disposition = historyPageDisposition(current, id, version, page);
        if (disposition === "retry") {
          setHistoryIssue({
            scope: syncScope,
            message: localize(
              "电脑上的历史内容已更新，稍后自动继续同步。",
              "The history on your computer changed. Syncing will resume automatically.",
            ),
            recoverable: true,
          });
          return;
        }
        if (disposition === "refresh") {
          const repair = `${navigationScope}:${version || "legacy"}`;
          if (historyReset.current === repair)
            throw Error(
              localize(
                "历史消息位置与电脑记录不一致，请重新同步会话。",
                "The message position differs from the computer's history. Resync the conversation.",
              ),
            );
          const applied = await connection.viewSession(deviceId, id, {
            throughMessageId: before,
            isCurrent: owns,
            waitForScroll: waitForHistoryScroll,
          });
          if (owns()) {
            if (!applied) {
              setHistoryIssue({
                scope: syncScope,
                message: localize(
                  "电脑上的历史内容已更新，稍后自动继续同步。",
                  "The history on your computer changed. Syncing will resume automatically.",
                ),
                recoverable: true,
              });
              return;
            }
            historyReset.current = repair;
            historyWanted.current = "";
            historyAttempts.current = 0;
          }
          return;
        }
        historyWanted.current = "";
        historyAttempts.current = 0;
        const olderIds = new Set(page.messages.map(({ id }) => id));
        connection.update({
          snapshot: {
            ...snapshot,
            sessions: snapshot.sessions.map((session) =>
              session.id === id
                ? {
                    ...session,
                    messages: [
                      ...page.messages,
                      ...session.messages.filter((message) => !olderIds.has(message.id)),
                    ],
                  }
                : session,
            ),
          },
        });
      })
      .catch((error: Error) => {
        if (!owns()) return;
        const recoverable = isRecoverableConnectionError(error);
        if (!recoverable) historyWanted.current = "";
        setHistoryIssue({ scope: syncScope, message: error.message, recoverable });
      })
      .finally(() => {
        if (syncReads.finish(token, liveSyncScope()))
          setHistoryRead({ scope: syncScope, busy: false });
      });
  };
  const readNativeScroll = (event: NativeScrollEvent, finished = false) => {
    if (scrollScope.current !== scrollKey || restorePosition.current) return;
    const { layoutMeasurement, contentOffset, contentSize, contentInset } = event;
    const end = Math.max(
      0,
      contentSize.height - layoutMeasurement.height + (contentInset?.bottom || 0),
    );
    const y = Math.max(0, Math.min(contentOffset.y, end));
    if (finished) {
      nativeScrollGesture.current = false;
      nativeHistoryCommit.current?.settle();
      setMessageFollow(end - y <= 2);
      reconcileNativeScroll();
    } else nativeHistoryCommit.current?.defer();
    conversationCache.view(deviceId || "", sessionId).position = {
      y,
      height: contentSize.height,
      follow: followMessages.current,
    };
    if (
      (finished || nativeScrollGesture.current) &&
      !followMessages.current &&
      y < Math.max(640, layoutMeasurement.height * 2)
    )
      loadHistory();
  };
  useEffect(() => {
    if (
      connected &&
      !utilityPage &&
      current &&
      (((current.messages.length < 25 || (current.kind === "lumo" && !history.length)) &&
        hasEarlierMessages) ||
        historyWanted.current === navigationScope)
    )
      loadHistory("auto");
  }, [
    current?.id,
    current?.kind,
    current?.messages.length,
    current?.messageTotal,
    current?.detailVersion,
    current?.historyVersion,
    current?.messageView,
    history.length,
    connected,
    state.connectionEpoch,
    state.activeDeviceId,
    utilityPage,
    historyRetry,
  ]);

  const selectedMode = current?.mode || mode;
  const managed = state.snapshot.sessions.find((s) => s.id === manageId);
  const activePermission = current ? current.permissionMode || "ask" : preferences.permissionMode;
  const permissions = [
    {
      id: "ask",
      name: localize("请求批准", "Ask for approval"),
      detail: localize("按 Agent 的严格审批模式执行", "Use the Agent's strict approval mode"),
    },
    {
      id: "auto",
      name: localize("自动审批", "Auto-approve"),
      detail: localize(
        "常规项目操作自动通过，越界操作请求批准",
        "Allow routine project operations and ask before going outside the project",
      ),
    },
    {
      id: "full",
      name: localize("完全访问", "Full access"),
      detail: localize(
        "允许 Agent 自主操作文件和网络",
        "Let the Agent access files and the network independently",
      ),
    },
  ] as const;
  const pendingApprovals =
    current?.pendingApprovals ??
    current?.messages.flatMap((message) =>
      message.approval && message.status === "approval"
        ? [{ messageId: message.id, approval: message.approval }]
        : [],
    ) ??
    [];
  const showComposer =
    !activeShare &&
    (!lumoPage || (lumoHistoryReady && lumo.supported)) &&
    !current?.archivedAt &&
    (desktopSession || (connected && !sessionId));
  const composerOverlap =
    showComposer && current?.messages.length && !pendingApprovals.length ? 16 : 0;
  const selectedPermission = permissions.find((item) => item.id === activePermission)?.name;
  const availableAgents = background ? backgroundCatalog?.agents || [] : state.snapshot.agents;
  const availableWorkspaces = background
    ? backgroundCatalog?.workspaces || []
    : state.snapshot.workspaces;
  const draftAgentId = background ? backgroundAgentId || preferences.agentId : preferences.agentId;
  const draftAgent = availableAgents.find((item) => item.id === draftAgentId) || availableAgents[0];
  const agentId = current?.agentId || draftAgent?.id;
  const workspaceId = current?.workspaceId ?? projectWorkspace ?? workspace;
  const workspaceName =
    availableWorkspaces.find((item) => item.id === workspaceId)?.name ||
    localize("无项目", "No project");
  const agentName =
    availableAgents.find((item) => item.id === agentId)?.name ||
    localize("选择 Agent", "Choose an Agent");
  const roles = state.snapshot.roles ?? [];
  const teamStatus = current?.teamRun?.status;
  const teamHasOwnControls =
    !!current?.teamRun?.hostManaged &&
    (teamStatus === "active" || teamStatus === "paused" || teamStatus === "waiting") &&
    !!state.snapshot.capabilities?.includes("host_team");
  const modeName =
    current?.kind === "lumo"
      ? localize("Lumo 管家", "Lumo Assistant")
      : selectedMode === "team"
        ? localize("角色协作", "Team")
        : localize("单 Agent", "Single Agent");
  const modeLock = current?.archivedAt
    ? localize("恢复会话后可切换模式", "Restore the conversation to change its mode")
    : current?.teamRun?.interaction
      ? localize("处理待确认事项后可切换模式", "Respond to pending requests to change the mode")
      : current?.queueCount
        ? localize("处理队列中的消息后可切换模式", "Process queued messages to change the mode")
        : current?.modeLocked || current?.busy
          ? localize(
              "当前任务结束后可切换模式",
              "Wait for the current task to finish to change the mode",
            )
          : current && !state.snapshot.capabilities?.includes("session_mode")
            ? localize(
                "更新电脑端 Lumo 后可切换模式",
                "Update Lumo on your computer to change the mode",
              )
            : "";
  const draftAccountId =
    !background &&
    draftAgent?.id === preferences.agentId &&
    state.snapshot.providerInstances?.some(
      (item) => item.id === preferences.providerInstanceId && item.agentId === preferences.agentId,
    )
      ? preferences.providerInstanceId
      : "";
  const canReuseModel =
    !background &&
    draftAgent?.id === preferences.agentId &&
    draftAccountId === preferences.providerInstanceId &&
    (draftAgent?.customModels !== false || !preferences.model.startsWith("custom:"));
  const accountId = current ? current.providerInstanceId || "" : draftAccountId;
  const selectedModel = current
    ? current.profileId
      ? "custom:" + current.profileId
      : current.nativeModel
        ? "native:" + current.nativeModel
        : ""
    : canReuseModel
      ? preferences.model
      : "";
  const canConfigureAgent = !!state.snapshot.capabilities?.includes("session_agent");
  const canConfigureReasoning = !!state.snapshot.capabilities?.includes("session_reasoning");
  const cursorModelVariants = usesCursorModelVariants(agentId);
  const selectedEffort = current
    ? current.reasoningEffort || ""
    : canReuseModel && canConfigureReasoning
      ? preferences.reasoningEffort
      : "";
  const reasoningTarget =
    !cursorModelVariants &&
    selectedModel.startsWith("native:") &&
    state.snapshot.agents.find((agent) => agent.id === agentId)?.customModels === false
      ? selectedModel.slice(7)
      : undefined;
  const {
    catalog: models,
    loading: modelLoading,
    error: modelError,
    refresh: refreshModels,
  } = useModelCatalog(
    deviceId && agentId
      ? {
          deviceId,
          agentId,
          providerInstanceId: accountId,
          workspaceId,
          sessionId: current?.id,
          reasoningModel: reasoningTarget,
        }
      : undefined,
    connected,
    state.authorization !== "revoked",
    deviceId,
  );
  const reasoningModel = selectedReasoningModel(models, selectedModel);
  const canMention =
    !!state.devices?.length &&
    !current?.deviceTask &&
    !sourceMessageId &&
    !background &&
    !references.length &&
    !activeLumoReply &&
    !files.length;
  const supportsComposer =
    !!state.snapshot.capabilities?.includes("composer_catalog") &&
    !background &&
    !sourceMessageId &&
    !mentions.length;
  const token =
    picker === null && (supportsComposer || canMention) ? composerToken(draft, caret) : null;
  const suggestionKey = token ? JSON.stringify([token.trigger, token.start, token.query]) : "";
  const activeSuggestion =
    token &&
    suggestionKey !== dismissedSuggestion &&
    (supportsComposer ||
      (token.trigger === "@" &&
        state.devices?.some((device) =>
          device.name.toLowerCase().includes(token.query.toLowerCase()),
        )))
      ? token
      : null;
  const catalog = useComposerCatalog(
    supportsComposer && deviceId && agentId
      ? { deviceId, agentId, workspaceId, sessionId: sessionId || undefined }
      : undefined,
    connected,
    activeSuggestion?.trigger,
  );
  const mentionToken =
    canMention && activeSuggestion?.trigger === "@" ? ["", activeSuggestion.query] : null;
  const focusComposer = (position: number) => {
    composerInput.current?.focus();
    requestAnimationFrame(() => {
      const input = composerInput.current;
      if (Platform.OS === "web")
        (input as unknown as HTMLTextAreaElement | null)?.setSelectionRange(position, position);
      else input?.setNativeProps({ selection: { start: position, end: position } });
    });
  };
  const selectComposerSuggestion = (item: RemoteComposerItem | RemoteComposerCommand) => {
    if (!activeSuggestion) return;
    if (
      activeSuggestion.trigger === "@" &&
      references.length >= 30 &&
      !references.some((reference) => reference.id === item.id)
    ) {
      warn(localize("每条消息最多引用 30 项内容。", "Each message can reference up to 30 items."));
      return;
    }
    const inserted = `${activeSuggestion.trigger}${item.name} `;
    const next =
      draft.slice(0, activeSuggestion.start) + inserted + draft.slice(activeSuggestion.end);
    const position = activeSuggestion.start + inserted.length;
    setDraftText(next);
    setCaret(position);
    if (activeSuggestion.trigger === "@")
      setReferences((previous) =>
        previous.some((reference) => reference.id === item.id) ? previous : [...previous, item],
      );
    focusComposer(position);
  };
  const selectDeviceMention = (target: DeviceMention) => {
    if (!mentionToken) return;
    const start = caret - mentionToken[1].length - 1;
    setDraftText(draft.slice(0, start) + draft.slice(caret));
    setCaret(start);
    setMentions((previous) =>
      previous.some((item) => item.deviceId === target.deviceId) ? previous : [...previous, target],
    );
    composerInput.current?.focus();
  };
  const backgroundEnabled =
    !sessionId &&
    supportsBackground &&
    selectedMode === "single" &&
    !mentions.length &&
    !references.length &&
    !files.length;
  const backgroundReady =
    backgroundEnabled && availableWorkspaces.some((item) => item.id === workspaceId);
  const waitingForPreferences = !sessionId && !background && !newConversationPreferences.ready;
  const agentSettingsDisabled =
    busy || !connected || !!current?.archivedAt || waitingForPreferences;
  const modelName = selectedModel.startsWith("native:")
    ? models?.native.find((item) => item.id === selectedModel.slice(7))?.name ||
      selectedModel.slice(7)
    : selectedModel.startsWith("custom:")
      ? models?.profiles.find((item) => item.id === selectedModel.slice(7))?.name ||
        localize("自定义模型", "Custom model")
      : localize("跟随 CLI 默认", "Use CLI default");
  const run = async (fn: () => Promise<unknown>, propagate = false) => {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    const owner = navigationScope;
    const ownerVersion = navigationVersion.current;
    setOperationIssue(undefined);
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      if (propagate) throw e;
      if (
        ownerVersion !== navigationVersion.current ||
        owner !== JSON.stringify([connection.state.activeDeviceId || "", sessionRef.current])
      )
        return;
      if (isRecoverableConnectionError(e))
        setOperationIssue({
          scope: `${owner}:${ownerVersion}`,
          message: (e as Error).message,
          recoverable: true,
        });
      else warn((e as Error).message);
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  };
  const selectAgentSettings = (
    nextAgent: string,
    nextAccount: string,
    nextModel: string,
    nextEffort?: string,
  ) => {
    const effort =
      nextEffort ??
      (nextAgent === agentId && nextAccount === accountId && nextModel === selectedModel
        ? selectedEffort
        : "");
    if (!current) {
      if (background) setBackgroundAgentId(nextAgent);
      else
        newConversationPreferences.remember({
          agentId: nextAgent,
          providerInstanceId: nextAccount,
          model: nextModel,
          reasoningEffort: effort,
        });
      finishConfiguration();
      return;
    }
    if (!canConfigureAgent) {
      warn(
        localize(
          "请先更新电脑端 Lumo，再切换会话的 Agent 或模型。",
          "Update Lumo on your computer before changing the Agent or model.",
        ),
      );
      return;
    }
    void run(async () => {
      const selection: RemoteAgentSelection = {
        agentId: nextAgent,
        providerInstanceId: nextAccount,
        nativeModel: nextModel.startsWith("native:") ? nextModel.slice(7) : undefined,
        profileId: nextModel.startsWith("custom:") ? nextModel.slice(7) : undefined,
        ...(canConfigureReasoning ? { reasoningEffort: effort } : {}),
      };
      const snapshot = await connection.request<Snapshot>("set_session_agent", {
        ...selection,
        sessionId: current.id,
      });
      connection.update({ snapshot });
      finishConfiguration();
    });
  };
  const forkConversation = (session: MobileSession) => {
    if (!requireFeature("session_branch")) return;
    void run(async () => {
      const result = await connection.request<{ id: string; snapshot: Snapshot }>("fork_session", {
        sessionId: session.id,
      });
      clearFiles();
      setDraft("");
      followMessages.current = true;
      connection.update({ snapshot: result.snapshot });
      setSessionId(result.id);
      setTab("new");
      setPicker(null);
    });
  };
  const clearFiles = () => {
    for (const file of files)
      void connection.request("upload_remove", { uploadId: file.id }).catch(() => {});
    setFiles([]);
    setSourceMessageId("");
  };
  const requireFeature = (feature: string) => {
    if (!state.snapshot.capabilities?.includes(feature)) {
      warn(
        localize(
          "请先更新电脑端 Lumo，再使用此功能。",
          "Update Lumo on your computer to use this feature.",
        ),
      );
      return false;
    }
    return true;
  };
  const configure = async (nextMode: "single" | "team") => {
    if (current) {
      if (nextMode === current.mode) {
        setPicker(null);
        return;
      }
      if (!requireFeature("session_mode")) return;
      await run(async () => {
        const snapshot = await connection.request("configure_session", {
          sessionId: current.id,
          mode: nextMode,
        });
        connection.update({ snapshot });
        setPicker(null);
      });
    } else {
      setBackground(false);
      setMode(nextMode);
      setPicker(null);
    }
  };
  const [manageStep, setManageStep] = useState<"actions" | "rename" | "delete">("actions");
  const [manageError, setManageError] = useState("");
  const canManage =
    connected && !busy && !!state.snapshot.capabilities?.includes("session_management");
  const returnFromManagement = () => {
    Keyboard.dismiss();
    setPicker(manageOrigin.current ? "sessions" : null);
  };
  const closePicker = () => {
    if (picker === "manage") {
      if (!requestInFlight.current) returnFromManagement();
      return;
    }
    Keyboard.dismiss();
    setPicker(null);
  };
  const changeManageStep = (step: typeof manageStep) => {
    setManageError("");
    if (step === "rename" && managed) setRename(managed.name);
    if (step !== "rename") Keyboard.dismiss();
    setManageStep(step);
  };
  const manage = (session: MobileSession, origin: "sessions" | "search" | null = null) => {
    manageOrigin.current = origin;
    setManageId(session.id);
    changeManageStep("actions");
    setPicker("manage");
  };
  const manageAction = (action: "rename" | "pin" | "archive" | "restore" | "delete") =>
    void run(async () => {
      if (!managed || !canManage) return;
      setManageError("");
      try {
        const snapshot = await connection.request("manage_session", {
          sessionId: managed.id,
          ...(action === "rename" ? { name: rename.trim() } : { action }),
        });
        connection.update({ snapshot });
        returnFromManagement();
        if ((action === "archive" || action === "delete") && sessionId === managed.id) {
          clearFiles();
          setSessionId("");
          if (tab !== "search") setTab("new");
        }
      } catch (error) {
        setManageError(error instanceof Error ? error.message : String(error));
      }
    });
  const attach = () =>
    void run(async () => {
      if (!requireFeature("attachments")) return;
      const target = sessionId;
      const targetDevice = connection.state.activeDeviceId!;
      try {
        await pickAttachments(
          files,
          (file) => {
            if (sessionRef.current === target && connection.state.activeDeviceId === targetDevice)
              setFiles((previous) => [...previous, file]);
            else
              void connection
                .requestToDevice(targetDevice, "upload_remove", { uploadId: file.id })
                .catch(() => {});
          },
          setUploading,
        );
      } finally {
        setUploading("");
      }
    });
  const newConversation = (projectId?: string) => {
    if (requestInFlight.current) return;
    clearFiles();
    setSessionId("");
    setTab("new");
    setDraft("");
    setProjectWorkspace(projectId);
    pendingSend.current = null;
    setSourceMessageId("");
    setMode("single");
    setPicker(null);
  };
  const drawerGesture = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          picker === "sessions" &&
          gesture.dx < -12 &&
          Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.4,
        onPanResponderMove: (_, gesture) =>
          drawerProgress.setValue(Math.max(0, Math.min(1, 1 + gesture.dx / drawerWidth))),
        onPanResponderRelease: (_, gesture) => {
          if (gesture.dx < -drawerWidth * 0.2 || gesture.vx < -0.5) setPicker(null);
          else
            Animated.timing(drawerProgress, {
              toValue: 1,
              duration: reduceMotion ? 0 : 160,
              useNativeDriver: true,
            }).start();
        },
        onPanResponderTerminate: () =>
          Animated.timing(drawerProgress, {
            toValue: 1,
            duration: reduceMotion ? 0 : 160,
            useNativeDriver: true,
          }).start(),
      }),
    [picker, drawerWidth, reduceMotion],
  );
  const openSearch = () => setTab("search");
  const enterLumo = () => {
    if (requestInFlight.current) return;
    setPicker(null);
    if (tab === "lumo") return;
    clearFiles();
    setDraft("");
    setBackground(false);
    setSourceMessageId("");
    navigate("lumo", lumo.parent?.id || "");
  };
  const open = (session: MobileSession) => {
    if (busy) return;
    if (!session.result) indicators.markSessionViewed(session);
    if (tab === "search") setPickerState(null);
    clearFiles();
    navigate(session.kind === "lumo" ? "lumo" : "new", session.id);
    setDraft("");
  };
  const openTaskSession = (targetDeviceId: string, id: string) =>
    void run(async () => {
      clearFiles();
      await connection.viewSession(targetDeviceId, id);
      await connection.switchDevice(targetDeviceId);
      previousDevice.current = targetDeviceId;
      setSessionId(id);
      setTab("new");
      setDraft("");
    });
  const submitDraft = async (input: string, fromVoice = false) => {
    if (input.trim() === "/new") {
      newConversation();
      return;
    }
    if (input.trim() === "/status") {
      warn(`${agentName} · ${workspaceName} · ${statusLabel(current?.status || "idle")}`);
      setDraft("");
      return;
    }
    return run(async () => {
      if ((!input.trim() && !files.length) || !deviceId || waitingForPreferences) return;
      setSending(true);
      setSendError("");
      let turn: OutgoingMessage | undefined;
      let targetSessionId = sessionId;
      try {
        if (background) {
          if (!backgroundReady || !agentId || !input.trim())
            throw new Error(
              localize(
                "请选择项目和 Agent 后发送后台任务。",
                "Choose a project and an Agent before sending a background task.",
              ),
            );
          const key = JSON.stringify([deviceId, workspaceId, agentId, input]);
          if (pendingSend.current?.key !== key)
            pendingSend.current = { key, id: Crypto.randomUUID() };
          const result = await connection.request<{
            id: string;
            sessionId: string;
            runId: string;
            accepted: boolean;
          }>("native_run", {
            requestId: pendingSend.current.id,
            workspaceId,
            agentId,
            text: input,
          });
          if (!result.accepted || !result.sessionId)
            throw new Error(
              localize(
                "电脑尚未确认受理任务，请重试。",
                "The computer has yet to accept the task. Try again.",
              ),
            );
          if (connection.state.activeDeviceId !== deviceId) return;
          addBackground({
            ...result,
            text: input,
            status: "queued",
            approvals: [],
            result: null,
            createdAt: Date.now(),
          });
          followMessages.current = true;
          setSessionId(result.sessionId);
          setDraft("");
          pendingSend.current = null;
          void refreshBackground().catch(() => {});
          return true;
        }
        if (activeSuggestion)
          throw new Error(
            localize(
              "请选择引用或命令，或关闭建议后继续发送。",
              "Select a reference or command, or close suggestions to send.",
            ),
          );
        if (
          mentions.length &&
          (!input.trim() || files.length || current?.busy || current?.deviceTask)
        )
          throw new Error(
            localize(
              "电脑协作需要一条文字任务。请等待当前任务结束，并移除附件后发送。",
              "Computer collaboration requires a text-only task. Wait for the current task to finish and remove attachments before sending.",
            ),
          );
        let id = sessionId;
        if (!id) {
          const result = await connection.request<{ id: string }>("new_session", {
            agentId,
            providerInstanceId: accountId || undefined,
            ...(selectedModel.startsWith("native:") ? { nativeModel: selectedModel.slice(7) } : {}),
            ...(selectedModel.startsWith("custom:") ? { profileId: selectedModel.slice(7) } : {}),
            ...(selectedEffort ? { reasoningEffort: selectedEffort } : {}),
            workspaceId,
            mode,
            permissionMode: activePermission,
          });
          if (connection.state.activeDeviceId !== deviceId || sessionRef.current !== sessionId)
            return;
          id = result.id;
          targetSessionId = id;
          setSessionId(id);
        }
        if (id === sessionId) scrollToLatest();
        if (mentions.length) {
          const userMessageId = Crypto.randomUUID();
          await deviceCoordinator.start(
            input,
            mentions.map((target) => ({ ...target, instruction: input })),
            false,
            {
              deviceId,
              sessionId: id,
              userMessageId,
              sessionName: current?.name || localize("新对话", "New chat"),
              deviceName: localize("手机", "Phone"),
            },
          );
          if (connection.state.activeDeviceId === deviceId && sessionRef.current === id)
            setDraft("");
          Keyboard.dismiss();
          void refreshSession(id, deviceId).catch(() => {});
          return true;
        }
        const attachmentIds = files.map((file) => file.id);
        const key = JSON.stringify([
          deviceId,
          id,
          input,
          sourceMessageId,
          attachmentIds,
          references.map((item) => item.id),
          activeLumoReply?.id,
        ]);
        if (pendingSend.current?.key !== key)
          pendingSend.current = { key, id: Crypto.randomUUID() };
        const supportsReceipt = state.snapshot.capabilities?.includes("send_receipt");
        turn = {
          deviceId,
          sessionId: id,
          id: pendingSend.current.id,
          text: input,
          attachments: files,
          accepted: false,
          queued:
            !!state.snapshot.capabilities?.includes("host_queue") &&
            !sourceMessageId &&
            shouldQueueOutgoing(current),
          afterId: current?.messages.at(-1)?.id,
          initialIds: supportsReceipt
            ? undefined
            : [
                ...(current?.messages.map((message) => message.id) ?? []),
                ...(current?.queuedMessages?.map((message) => message.id) ?? []),
              ],
        };
        const sentTurn = turn;
        setOutgoing((previous) => [
          ...previous.filter((item) => item.id !== sentTurn.id),
          sentTurn,
        ]);
        try {
          await connection.request("send_message", {
            sessionId: id,
            ...(supportsReceipt ? { clientMessageId: sentTurn.id } : {}),
            text: input,
            sourceMessageId: sourceMessageId || undefined,
            attachmentIds,
            ...(activeLumoReply ? { textReferences: [activeLumoReply] } : {}),
            ...(references.length ? { mentionIds: references.map((item) => item.id) } : {}),
          });
        } catch (error) {
          const wasReceived = () =>
            isOnDesktop(
              sentTurn,
              connection
                .snapshotFor(deviceId)
                ?.snapshot.sessions.find((session) => session.id === id),
            );
          if (!wasReceived()) await refreshSession(id, deviceId).catch(() => {});
          if (!wasReceived()) throw error;
        }
        setOutgoing((previous) =>
          previous.map((item) => (item.id === sentTurn.id ? { ...item, accepted: true } : item)),
        );
        pendingSend.current = null;
        if (
          connection.state.activeDeviceId !== deviceId ||
          (sessionRef.current !== id && sessionRef.current !== sessionId)
        )
          return;
        clearFiles();
        setDraft("");
        if (sessionRef.current === id || !sessionId)
          void refreshSession(id, deviceId).catch(() => {});
        return true;
      } catch (error) {
        if (turn) setOutgoing((previous) => previous.filter((item) => item.id !== turn?.id));
        if (fromVoice) throw error;
        if (
          connection.state.activeDeviceId === deviceId &&
          (sessionRef.current === targetSessionId || sessionRef.current === sessionId)
        )
          setSendError(error instanceof Error ? error.message : String(error));
      } finally {
        setSending(false);
      }
    }, fromVoice);
  };
  const mobileVoice = useVoiceInput({
    language: locale === "en" ? "en-US" : "zh-CN",
    owner: JSON.stringify([deviceId, sessionId, workspaceId, tab, background, sourceMessageId]),
    enabled: showComposer && tab === "new" && connected && !current?.archivedAt,
    text: draft,
    setText: (value) => {
      setDraftText(value);
      setCaret(value.length);
      setDismissedSuggestion("");
    },
    send: async (value) => {
      if (
        requestInFlight.current ||
        sending ||
        uploading ||
        !connected ||
        !agentId ||
        (selectedMode === "team" && !roles.length && !current?.busy)
      )
        return false;
      if (/^\/(?:new|status)(?:\s|$)/.test(value.trim()))
        throw Error(
          localize(
            "请在输入框中手动确认这条命令。",
            "Confirm this command manually in the composer.",
          ),
        );
      return (await submitDraft(value, true)) === true;
    },
  });
  const submit = () => {
    if (["starting", "listening", "processing"].includes(mobileVoice.state.phase))
      mobileVoice.send();
    else void submitDraft(draft);
  };
  const copyMessage = (sessionId: string, messageId: string, assistant: boolean) => {
    const owner = liveSyncScope();
    const failed = (error: Error) => {
      if (owner !== liveSyncScope()) return;
      if (isRecoverableConnectionError(error))
        setOperationIssue({
          scope: `${navigationScope}:${navigationVersion.current}`,
          message: localize(
            "消息尚未复制，请恢复连接后重试。{1}",
            "The message could not be copied. Reconnect and try again. {1}",
            error.message,
          ),
          recoverable: true,
        });
      else warn(error.message);
    };
    // Safari requires clipboard.write during the gesture, before network awaits.
    const original = connection
      .request<{ text: string }>("get_message", {
        sessionId,
        messageId,
      })
      .then(({ text }) => ({ text: assistant ? visibleAssistantText(text) : text }));
    if (
      Platform.OS === "web" &&
      typeof ClipboardItem !== "undefined" &&
      navigator.clipboard?.write
    ) {
      const content = original.then(({ text }) => new Blob([text], { type: "text/plain" }));
      void navigator.clipboard.write([new ClipboardItem({ "text/plain": content })]).catch(failed);
    } else {
      void original.then(({ text }) => Clipboard.setStringAsync(text)).catch(failed);
    }
  };
  const closeLumoPanels = () => {
    setLumoPanel(undefined);
    setLumoMessageTool(undefined);
  };
  const canOpenLumoLink = (target: LumoLinkTarget) =>
    !!deviceId &&
    connected &&
    state.authorization !== "revoked" &&
    (target.kind === "session" ||
      ((target.kind === "task" || target.kind === "schedule") &&
        !!state.snapshot.capabilities?.includes("task_center")) ||
      (target.kind === "settings" && target.tab === "lumo" && !target.id && lumo.supported));
  const openLumoLink = async (target: LumoLinkTarget) => {
    if (!deviceId || !canOpenLumoLink(target) || connection.state.activeDeviceId !== deviceId)
      return;
    const read = lumoLinkReads.begin("open", lumoLinkScope);
    if (!read) return;
    const owns = () =>
      lumoLinkReads.owns(read, lumoLinkScope) &&
      liveSyncScope() === syncScope &&
      connection.state.authorization !== "revoked";
    setLumoLinkRead({ scope: lumoLinkScope, kind: target.kind });
    Keyboard.dismiss();
    try {
      if (target.kind === "task" || target.kind === "schedule") {
        const destination = await readTaskCenterTarget(deviceId, target.kind, target.id);
        if (!owns()) return;
        closeLumoPanels();
        setTaskCenterTarget({ deviceId, target: destination });
        setTab("tasks");
      } else if (target.kind === "session") {
        const session = await refreshSession(target.id, deviceId);
        if (!owns()) return;
        if (session.messageView === "preview" || (session.messageTotal && !session.messages.length))
          throw Error(
            localize(
              "电脑未返回完整的会话内容。",
              "The computer returned an incomplete conversation.",
            ),
          );
        closeLumoPanels();
        clearFiles();
        setDraft("");
        navigate(session.kind === "lumo" && !session.archivedAt ? "lumo" : "new", session.id);
      } else if (target.kind === "settings") {
        setLumoMessageTool(undefined);
        setLumoPanel("settings");
      }
      setLumoLinkRead(undefined);
    } catch (error) {
      if (owns())
        setLumoLinkRead({
          scope: lumoLinkScope,
          kind: target.kind,
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      lumoLinkReads.finish(read, lumoLinkScope);
    }
  };
  const openLumoSession = (id: string) => void openLumoLink({ kind: "session", id });
  const openLumoTask = (id: string) => void openLumoLink({ kind: "task", id });
  const lumoLinkFeedback = activeLumoLinkRead && (
    <View
      style={styles.lumoLinkFeedback}
      role={activeLumoLinkRead.error ? "alert" : "status"}
      accessibilityLiveRegion="polite"
    >
      {!activeLumoLinkRead.error && <ActivityIndicator size="small" color={nav.accent} />}
      <Text style={[styles.smallMuted, { flex: 1 }]}>
        {activeLumoLinkRead.error || localize("正在打开…", "Opening…")}
      </Text>
    </View>
  );
  const openLumoWork = (item: LumoWork) => {
    const status = lumoWorkState(item);
    if (!connected || status === "deleted") return;
    if (
      item.sessionId &&
      (item.kind !== "task" ||
        ["question", "permission", "approval", "thinking", "running", "accepted"].includes(status))
    )
      openLumoSession(item.sessionId);
    else if (item.kind === "task" || item.taskId) openLumoTask(item.taskId || item.id);
  };
  const renderLumoMessage = (message: MobileSession["messages"][number], inPanel = false) => {
    if (!current || !lumoConversation) return null;
    const related = lumoConversation.related.get(message.id);
    const open = (kind: LumoMessagePanel) => {
      Keyboard.dismiss();
      setLumoMessageTool({
        kind,
        deviceId,
        sessionId: current.id,
        messageId: message.id,
        discussionId:
          inPanel && messageTool?.kind === "discussion" ? messageTool.messageId : undefined,
      });
    };
    const canReply =
      showComposer &&
      connected &&
      !busy &&
      !sending &&
      !current.archivedAt &&
      !background &&
      !!state.snapshot.capabilities?.includes("text_references");
    return (
      <LumoMessage
        key={message.id}
        message={message}
        sessionId={current.id}
        segments={message.runId ? lumoConversation.runs.get(message.runId) : undefined}
        relatedCount={related?.length}
        work={lumoConversation.messageWork.get(message.id)}
        catalog={state.snapshot}
        reducedMotion={reduceMotion}
        onRelated={!inPanel && related ? () => open("discussion") : undefined}
        onExecution={() => open("execution")}
        onReply={
          canReply
            ? (text) => {
                closeLumoPanels();
                setMentions([]);
                setLumoReply({
                  deviceId,
                  reference: {
                    id: Crypto.randomUUID(),
                    sessionId: current.id,
                    messageId: message.id,
                    text: text.slice(0, 4000),
                  },
                });
                requestAnimationFrame(() => composerInput.current?.focus());
              }
            : undefined
        }
        onCopy={(text) => {
          if (
            text === undefined &&
            connected &&
            desktopSession?.messages.some((item) => item.id === message.id)
          )
            copyMessage(current.id, message.id, false);
          else
            void Clipboard.setStringAsync(text ?? message.text).catch((error: Error) =>
              warn(error.message),
            );
        }}
        onOpenWork={connected ? openLumoWork : undefined}
        links={{ canOpen: canOpenLumoLink, open: (target) => void openLumoLink(target) }}
      />
    );
  };
  const messageAction = (message: MobileSession["messages"][number], retry: boolean) =>
    void run(async () => {
      if (!current || current.busy || current.archivedAt || !connected) return;
      if (!retry && (draft.trim() || files.length)) {
        const replace =
          Platform.OS === "web"
            ? window.confirm(
                localize(
                  "用这条消息替换当前草稿？",
                  "Replace the current draft with this message?",
                ),
              )
            : await new Promise<boolean>((resolve) =>
                Alert.alert(
                  localize("替换草稿", "Replace draft"),
                  localize(
                    "用这条消息替换当前草稿？",
                    "Replace the current draft with this message?",
                  ),
                  [
                    {
                      text: localize("取消", "Cancel"),
                      onPress: () => resolve(false),
                      style: "cancel",
                    },
                    { text: localize("替换", "Replace"), onPress: () => resolve(true) },
                  ],
                  { cancelable: true, onDismiss: () => resolve(false) },
                ),
              );
        if (!replace) return;
      }
      const original = await connection.request<{
        text: string;
        attachments: MobileAttachment[];
      }>("get_message", { sessionId: current.id, messageId: message.id });
      if (retry) {
        await connection.request("send_message", {
          sessionId: current.id,
          sourceMessageId: message.id,
          retry: true,
          text: original.text,
          attachmentIds: original.attachments.map((f) => f.id),
        });
      } else {
        clearFiles();
        setDraft(original.text);
        setFiles(original.attachments);
        setSourceMessageId(message.id);
        composerInput.current?.focus();
      }
    });
  const openRemoteDesktop = (id: string) => {
    const target = connection.snapshotFor(id);
    if (!canControlDesktop(target)) {
      warn(
        localize(
          "这台电脑当前无法控制桌面，请检查连接和桌面配对状态。",
          "Desktop control is unavailable for this computer. Check your connection and desktop pairing.",
        ),
      );
      return;
    }
    Keyboard.dismiss();
    setPicker(null);
    setRemoteDesktop(id);
  };
  const desktopTarget = remoteDesktop ? connection.snapshotFor(remoteDesktop) : undefined;
  const desktopChoices =
    state.devices?.filter(({ id }) => canControlDesktop(connection.snapshotFor(id))) ?? [];
  const connectionsContent = (
    <DevicePage
      state={state}
      connected={connected}
      busy={busy}
      uploading={!!uploading}
      expandedDeviceId={picker === "deviceMore" ? editingDevice : undefined}
      onReconnect={() => void run(() => connection.connect())}
      onDisconnect={() => void run(() => connection.disconnect())}
      onScan={() => {
        incomingLink.current = null;
        setScanning(true);
      }}
      onSelect={(device) => void run(() => connection.switchDevice(device.id))}
      onMore={(device, anchor) => {
        deviceMoreAnchor.current = anchor;
        setEditingDevice(device.id);
        setDeviceName(mobileDeviceLabel(device));
        measureMore(true, () => setPicker("deviceMore"));
      }}
    />
  );
  const deviceNameLabel = mobileDeviceLabel(
    state.devices?.find((device) => device.id === deviceId),
  );
  const shareDeviceId =
    contentTab === "shares" &&
    connected &&
    state.snapshot.capabilities?.includes("conversation_share_v1")
      ? deviceId
      : undefined;
  const settingsContent = (
    <View>
      <Text style={styles.utilitySection}>{localize("通用", "General")}</Text>
      <LanguageSettings />
      <AppearanceSettings />
      <Glass style={[styles.settingsCard, { marginBottom: 16 }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={localize("分享管理", "Manage shares")}
          style={styles.settingsRow}
          onPress={() => setTab("shares")}
        >
          <Ionicons name="link-outline" size={21} color={colors.secondary} />
          <Text style={[styles.sheetOptionText, { flex: 1 }]}>
            {localize("分享管理", "Manage shares")}
          </Text>
          <Ionicons name="chevron-forward" size={16} color={colors.muted} />
        </Pressable>
      </Glass>
      <Text style={styles.utilitySection}>{localize("隐私", "Privacy")}</Text>
      <Glass style={styles.settingsCard}>
        <Pressable
          accessibilityRole="switch"
          aria-checked={usage.enabled}
          accessibilityLabel={localize("匿名使用统计", "Anonymous usage statistics")}
          accessibilityState={{ checked: usage.enabled }}
          onPress={() => void usage.setEnabled(!usage.enabled)}
          style={styles.settingsRow}
        >
          <Ionicons name="analytics-outline" size={21} color={colors.accent} />
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={styles.sheetOptionText}>
              {localize("匿名使用统计", "Anonymous usage statistics")}
            </Text>
            <Text style={styles.smallMuted}>
              {localize(
                "仅发送启动、活跃和任务完成或失败计数，不包含聊天与文件内容。",
                "Sends only counts for launches, activity, and completed or failed tasks. Chat and file contents stay private.",
              )}
            </Text>
          </View>
          <View style={[styles.switchTrack, usage.enabled && styles.switchEnabled]}>
            <View style={styles.switchThumb} />
          </View>
        </Pressable>
      </Glass>
      {Platform.OS === "android" && (
        <View style={{ marginTop: 16, gap: 8 }}>
          <Text style={styles.utilitySection}>{localize("应用更新", "App updates")}</Text>
          <Action
            secondary
            compact
            title={
              appUpdate.update
                ? localize(
                    "下载 Android {1} 更新",
                    "Download Android update {1}",
                    appUpdate.update.version,
                  )
                : `v${appUpdate.current} · ${appUpdate.checking ? localize("正在检查…", "Checking…") : localize("检查更新", "Check for updates")}`
            }
            disabled={appUpdate.checking}
            onPress={() => void (appUpdate.update ? appUpdate.download() : appUpdate.check())}
          />
          {!!appUpdate.message && <Text style={styles.smallMuted}>{appUpdate.message}</Text>}
        </View>
      )}
    </View>
  );
  const connectionLabel = connected
    ? deviceNameLabel
    : state.status === "waiting"
      ? localize("等待电脑连接", "Waiting for computer")
      : localize("电脑未连接", "Computer disconnected");
  // Android edge-to-edge can keep the root full-height while the IME covers it.
  return (
    <KeyboardAvoidingView
      testID="mobile-app-viewport"
      accessibilityLanguage={locale}
      behavior={Platform.OS === "android" ? "padding" : undefined}
      style={[
        styles.root,
        (!utilityPage || contentTab === "tasks") && { backgroundColor: colors.surface },
        { width: "100%", maxWidth: 720, alignSelf: "center" },
        Platform.OS === "web" &&
          ({
            position: "fixed",
            top: viewportTop,
            left: 0,
            right: 0,
            marginHorizontal: "auto",
            height,
          } as unknown as ViewStyle),
      ]}
    >
      <StatusBar style={scheme === "dark" ? "light" : "dark"} />
      <View
        style={[
          styles.container,
          {
            paddingTop: inset.top + 4,
            paddingBottom: 8,
            paddingHorizontal: pagePadding,
          },
        ]}
      >
        {!shareDeviceId && (
          <View style={styles.header}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                utilityPage ? localize("返回", "Back") : localize("切换会话", "Switch conversation")
              }
              accessibilityState={{ expanded: picker === "sessions" }}
              style={styles.iconButton}
              onPress={() => (utilityPage ? back() : setPicker("sessions"))}
            >
              <Ionicons
                name={utilityPage ? "chevron-back" : "menu-outline"}
                size={19}
                color={colors.text}
              />
            </Pressable>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text accessibilityRole="header" numberOfLines={1} style={styles.chatTitle}>
                {contentTab === "device"
                  ? localize("连接管理", "Connections")
                  : contentTab === "tasks"
                    ? localize("任务中心", "Task Center")
                    : contentTab === "settings"
                      ? localize("设置", "Settings")
                      : contentTab === "shares"
                        ? localize("分享管理", "Manage shares")
                        : lumoPage
                          ? localize("Lumo 管家", "Lumo Assistant")
                          : current?.name ||
                            (sessionId
                              ? localize("会话", "Conversations")
                              : localize("新对话", "New chat"))}
              </Text>
              {!utilityPage && (
                <View
                  aria-hidden={lumoLoading || undefined}
                  importantForAccessibility={lumoLoading ? "no-hide-descendants" : undefined}
                  style={[styles.headerMeta, lumoLoading && styles.lumoLoadingMeta]}
                >
                  <View
                    style={[
                      styles.statusDot,
                      { backgroundColor: connected ? colors.mint : colors.warning },
                    ]}
                  />
                  <Text numberOfLines={1} style={styles.chatSubtitle}>
                    {lumoPage
                      ? !connected
                        ? connectionLabel
                        : lumo.activity?.description ||
                          localize("随时交办，持续跟进", "Assign and follow up")
                      : connected && current
                        ? `${workspaceName} · ${modeName} · ${savingStoppedRun ? localize("保存记录中", "Saving activity") : statusLabel(current.status)}`
                        : connectionLabel}
                  </Text>
                </View>
              )}
            </View>
            {!utilityPage && !remoteApprovalOnly && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={localize("新建会话", "New conversation")}
                style={styles.iconButton}
                onPress={() => newConversation()}
              >
                <Ionicons name="create-outline" size={18} color={nav.accent} />
              </Pressable>
            )}
            {!utilityPage && (
              <View ref={moreAnchor} collapsable={false}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={localize("更多", "More")}
                  accessibilityState={{ expanded: picker === "more" }}
                  style={styles.iconButton}
                  onPress={() => measureMore(false, () => setPicker("more"))}
                >
                  <Ionicons name="ellipsis-horizontal" size={19} color={colors.text} />
                </Pressable>
              </View>
            )}
          </View>
        )}
        {!utilityPage && !remoteApprovalOnly && (lumoPage || current?.lumoDelegation) && (
          <View style={styles.lumoToolbar}>
            {lumoPage ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={localize("已安排的工作", "Scheduled work")}
                  disabled={!lumo.supported}
                  onPress={() => setLumoPanel("work")}
                  style={styles.lumoWorkEntry}
                >
                  {history.length ? (
                    <LumoAvatar
                      appearance={lumo.appearance}
                      state={connected ? lumo.motion : "paused"}
                      reducedMotion={reduceMotion}
                      size={30}
                      testID="mobile-lumo-work-avatar"
                    />
                  ) : (
                    <Ionicons name="list-outline" size={20} color={nav.accent} />
                  )}
                  <Text style={styles.lumoToolbarText}>
                    {localize("已安排 {1} 项工作", "Scheduled work: {1}", lumo.work.length)}
                  </Text>
                  {!!lumo.activity && (
                    <Text style={styles.lumoToolbarMeta}>{lumo.activity.label}</Text>
                  )}
                  <Ionicons name="chevron-forward" size={14} color={nav.secondary} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={localize("管家设置", "Assistant settings")}
                  disabled={!lumo.supported}
                  onPress={() => setLumoPanel("settings")}
                  style={styles.iconButton}
                >
                  <Ionicons name="options-outline" size={19} color={nav.accent} />
                </Pressable>
              </>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={localize("返回 Lumo 管家", "Back to Lumo Assistant")}
                onPress={enterLumo}
                style={styles.lumoWorkEntry}
              >
                <Ionicons name="sparkles-outline" size={16} color={nav.accent} />
                <Text style={styles.lumoToolbarText}>
                  {localize("由 Lumo 管家安排", "Scheduled by Lumo Assistant")}
                </Text>
                <Text style={styles.lumoToolbarMeta}>
                  {localize("返回管家", "Back to Assistant")}
                </Text>
                <Ionicons name="chevron-forward" size={14} color={nav.secondary} />
              </Pressable>
            )}
          </View>
        )}
        {!messageTool && !lumoPanel && lumoLinkFeedback}
        {remoteApprovalOnly &&
        contentTab !== "device" &&
        contentTab !== "settings" &&
        contentTab !== "shares" ? (
          <ScrollView
            testID="remote-access-unavailable"
            style={styles.messageViewport}
            contentContainerStyle={styles.emptyChatScroll}
          >
            <View style={styles.emptyChat}>
              <Text
                accessibilityRole="header"
                style={[styles.emptyChatTitle, { textAlign: "center" }]}
              >
                {localize(
                  "当前电脑的远程协作未开启",
                  "Remote collaboration is off on this computer",
                )}
              </Text>
              <Text style={styles.emptyChatBody}>
                {localize(
                  "在电脑的「设备与协作」中开启「允许远程协作」，即可访问会话、任务和项目。",
                  "Enable Allow remote collaboration in Devices & Collaboration on the computer to access conversations, tasks, and projects.",
                )}
                {canControlDesktop(state) && (
                  <>
                    {" "}
                    {localize(
                      "这台手机可在「设备」页继续控屏。",
                      "You can still control the desktop from the Devices page.",
                    )}
                  </>
                )}
              </Text>
              <Action
                secondary
                title={localize("连接管理", "Connections")}
                onPress={() => openPage("device")}
              />
            </View>
          </ScrollView>
        ) : contentTab === "tasks" ? (
          <TaskCenter
            key={deviceId}
            indicators={indicators}
            deviceId={deviceId || ""}
            snapshot={state.snapshot}
            connected={connected}
            authorized={state.authorization !== "revoked"}
            target={taskCenterTarget?.deviceId === deviceId ? taskCenterTarget?.target : undefined}
            onTargetOpened={() => setTaskCenterTarget(undefined)}
            onOpenSession={openLumoSession}
          />
        ) : shareDeviceId ? (
          <ConversationShareManager key={shareDeviceId} deviceId={shareDeviceId} onBack={back} />
        ) : utilityPage ? (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={styles.utilityContent}
            keyboardShouldPersistTaps="handled"
          >
            {contentTab === "device" ? (
              connectionsContent
            ) : contentTab === "shares" ? (
              <Text style={styles.smallMuted}>
                {connected && deviceId
                  ? localize(
                      "更新电脑端后即可管理分享。",
                      "Update Lumo on your computer to manage shares.",
                    )
                  : localize(
                      "连接电脑后即可管理这台电脑的分享。",
                      "Connect to a computer to manage its shares.",
                    )}
              </Text>
            ) : (
              settingsContent
            )}
          </ScrollView>
        ) : (
          <KeyboardAvoidingView
            behavior={Platform.OS === "ios" ? "padding" : undefined}
            style={styles.conversation}
          >
            {activeShare && (
              <View
                aria-hidden={sharePreview || undefined}
                importantForAccessibility={sharePreview ? "no-hide-descendants" : "auto"}
              >
                <MobileShareSelectionHeader
                  share={share}
                  boundary={() => {
                    if (Platform.OS === "web") {
                      const viewport = shareHistory.current;
                      if (!viewport) return;
                      const { top, bottom } = viewport.getBoundingClientRect();
                      return Array.from(
                        viewport.querySelectorAll<HTMLElement>("[data-share-row]"),
                      ).find((row) => {
                        const box = row.getBoundingClientRect();
                        return box.bottom > top && box.top < bottom;
                      })?.dataset.shareRow;
                    }
                    const top = conversationCache.view(deviceId || "", sessionId).position?.y || 0;
                    const bottom = top + nativeScrollLayout.current.viewportHeight;
                    return messages.find((message) => {
                      const box = nativeShareRows.current.get(message.id);
                      return (
                        box &&
                        box.y + box.height > top &&
                        box.y < bottom &&
                        shareableMessageRole(message)
                      );
                    })?.id;
                  }}
                />
              </View>
            )}
            <View style={styles.messageViewport}>
              <ScrollView
                testID="conversation-message-history"
                importantForAccessibility={sharePreview ? "no-hide-descendants" : "auto"}
                aria-hidden={sharePreview || undefined}
                {...(Platform.OS === "web" ? { dataSet: { shareScroll: "" } } : {})}
                key={scrollKey}
                ref={messageScroll}
                style={{ flex: 1 }}
                contentContainerStyle={[
                  styles.messages,
                  lumoConversation && styles.lumoMessages,
                  composerOverlap > 0 && { paddingBottom: composerOverlap + 18 },
                  !messages.length &&
                    !currentOldRun &&
                    !visibleOutgoing.length &&
                    styles.emptyChatScroll,
                ]}
                keyboardShouldPersistTaps="handled"
                // The first child holds transient sync and history controls.
                maintainVisibleContentPosition={
                  Platform.OS === "web" ? undefined : { minIndexForVisible: 1 }
                }
                onLayout={(event) => {
                  if (scrollScope.current !== scrollKey) return;
                  if (Platform.OS === "web") {
                    webMessageScroll.current?.reconcile();
                    return;
                  }
                  nativeScrollLayout.current.viewportHeight = event.nativeEvent.layout.height;
                  reconcileNativeScroll();
                }}
                scrollEventThrottle={16}
                onScrollBeginDrag={({ nativeEvent }) => {
                  if (
                    Platform.OS === "web" ||
                    scrollScope.current !== scrollKey ||
                    nativeEvent.contentSize.height <= nativeEvent.layoutMeasurement.height
                  )
                    return;
                  nativeScrollGesture.current = true;
                  restorePosition.current = undefined;
                  setMessageFollow(false);
                  readNativeScroll(nativeEvent);
                }}
                onScrollEndDrag={({ nativeEvent }) => {
                  if (Platform.OS !== "ios" || !nativeScrollGesture.current) return;
                  const target = nativeEvent.targetContentOffset?.y;
                  const settling =
                    target === undefined
                      ? !!nativeEvent.velocity?.y
                      : Math.abs(target - nativeEvent.contentOffset.y) > 1;
                  if (!settling) readNativeScroll(nativeEvent, true);
                }}
                onMomentumScrollEnd={({ nativeEvent }) => {
                  if (Platform.OS !== "web" && nativeScrollGesture.current)
                    readNativeScroll(nativeEvent, true);
                }}
                onScroll={(event) => {
                  if (scrollScope.current !== scrollKey) return;
                  if (Platform.OS === "web") {
                    const { layoutMeasurement, contentOffset } = event.nativeEvent;
                    if (
                      webMessageScroll.current &&
                      contentOffset.y < Math.max(640, layoutMeasurement.height * 2) &&
                      !followMessages.current
                    )
                      loadHistory();
                  } else readNativeScroll(event.nativeEvent);
                }}
                onContentSizeChange={(_, nextHeight) => {
                  if (scrollScope.current !== scrollKey) return;
                  if (Platform.OS === "web") {
                    webMessageScroll.current?.reconcile();
                    return;
                  }
                  nativeScrollLayout.current.contentHeight = nextHeight;
                  reconcileNativeScroll();
                }}
              >
                <View
                  collapsable={false}
                  style={{
                    gap: 20,
                    display:
                      (!!messages.length && (!connected || !!sessionLoadError)) ||
                      (showHistoryControls && (!!historyLoadError || hasEarlierMessages))
                        ? "flex"
                        : "none",
                  }}
                >
                  {!connected && !!messages.length && (
                    <View
                      testID="mobile-session-connection-state"
                      accessibilityLiveRegion="polite"
                      style={{ paddingVertical: 8, gap: 4 }}
                    >
                      <Text style={styles.smallMuted}>
                        {state.authorization === "revoked"
                          ? localize(
                              "电脑连接授权已失效，请重新连接设备。",
                              "Connection authorization has expired. Pair the device again.",
                            )
                          : state.status === "offline"
                            ? localize(
                                "连接已断开，当前内容和任务状态为上次同步结果。",
                                "Disconnected. Showing the last synced content and task status.",
                              )
                            : localize(
                                "连接恢复中，已保留当前内容；最新消息和任务状态会在恢复后自动同步。",
                                "Reconnecting. Current content is still available. New messages and task updates will sync when the connection returns.",
                              )}
                      </Text>
                    </View>
                  )}
                  {!!sessionLoadError && !!messages.length && (
                    <View accessibilityRole="alert" style={{ paddingVertical: 8, gap: 4 }}>
                      <Text style={styles.smallMuted}>
                        {sessionIssue?.recoverable
                          ? localize(
                              "消息同步暂时中断，恢复连接后会自动更新。",
                              "Message sync is interrupted. Updates will resume when the connection returns.",
                            )
                          : localize(
                              "会话暂时无法更新，已保留上次内容。",
                              "The conversation could not be updated. Showing saved content.",
                            )}
                        {sessionLoadError}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={localize("重新同步会话", "Resync conversation")}
                        style={{ minHeight: 44, justifyContent: "center" }}
                        onPress={() => {
                          setSyncRetry((value) => value + 1);
                        }}
                      >
                        <Text style={styles.smallMuted}>{localize("重新同步", "Resync")}</Text>
                      </Pressable>
                    </View>
                  )}
                  {showHistoryControls && !!historyLoadError && (
                    <View accessibilityRole="alert" style={{ paddingVertical: 8 }}>
                      <Text style={styles.smallMuted}>
                        {historyIssue?.recoverable
                          ? localize(
                              "历史消息同步中断，恢复后会自动继续。",
                              "History sync is interrupted and will resume when the connection returns.",
                            )
                          : localize(
                              "历史消息暂时无法读取。",
                              "Message history is temporarily unavailable.",
                            )}
                        {historyLoadError}
                      </Text>
                    </View>
                  )}
                  {showHistoryControls && hasEarlierMessages && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={localize("加载更早的消息", "Load earlier messages")}
                      style={{
                        minHeight: 44,
                        justifyContent: "center",
                        alignItems: "center",
                      }}
                      disabled={historyBusy || !connected}
                      onPress={() => loadHistory("manual")}
                    >
                      <Text style={styles.smallMuted}>
                        {historyBusy
                          ? localize("正在加载历史消息…", "Loading earlier messages…")
                          : localize("加载更早的消息", "Load earlier messages")}
                      </Text>
                    </Pressable>
                  )}
                </View>
                {lumoLoading ? null : lumoUnavailable ? (
                  <View style={styles.emptyChat}>
                    <Text role="status" style={styles.emptyChatBody}>
                      {lumoLoadError ||
                        (state.authorization === "revoked"
                          ? localize(
                              "电脑连接授权已失效，请重新连接设备。",
                              "Connection authorization has expired. Pair the device again.",
                            )
                          : connected && state.snapshot.updated && !lumo.supported
                            ? localize(
                                "请更新电脑端后使用 Lumo 管家。",
                                "Update Lumo on your computer to use Lumo Assistant.",
                              )
                            : localize(
                                "连接电脑后即可使用 Lumo 管家。",
                                "Connect a computer to use Lumo Assistant.",
                              ))}
                    </Text>
                    {!!lumoLoadError && connected && (
                      <Action
                        title={localize("重试打开管家", "Try opening Assistant again")}
                        onPress={() => {
                          if (lumo.openError) lumo.retryOpen();
                          else {
                            setSessionIssue(undefined);
                            setSyncRetry((value) => value + 1);
                          }
                        }}
                      />
                    )}
                    {!connected && (
                      <Action
                        title={localize("连接电脑", "Connect a computer")}
                        onPress={() => setTab("device")}
                      />
                    )}
                  </View>
                ) : current && messages.length ? (
                  <>
                    {renderOutgoing(outgoingRows.get(""))}
                    {messages.map((m) => (
                      <React.Fragment key={`${state.activeDeviceId}:${current.id}:${m.id}`}>
                        <ConversationMessageRow
                          message={m}
                          share={activeShare ? share : undefined}
                          onLayout={
                            activeShare && Platform.OS !== "web"
                              ? ({ nativeEvent: { layout } }) => {
                                  nativeShareRows.current.set(m.id, {
                                    y: layout.y,
                                    height: layout.height,
                                  });
                                }
                              : undefined
                          }
                        >
                          {lumoConversation && (m.role === "assistant" || m.role === "user") ? (
                            renderLumoMessage(m)
                          ) : (
                            <View
                              style={
                                m.role === "user" &&
                                (m.text.trim() ||
                                  m.blocks?.some((b) => b.type !== "text" || b.text.trim()))
                                  ? styles.userMessage
                                  : undefined
                              }
                            >
                              {m.role !== "user" && (
                                <View style={[styles.messageBy, { marginBottom: 6 }]}>
                                  <AgentMark
                                    agentId={
                                      m.agentId ||
                                      (m.roleId
                                        ? roles.find((role) => role.id === m.roleId)?.agentId
                                        : m.role === "assistant" && current.mode === "single"
                                          ? current.agentId
                                          : undefined)
                                    }
                                  />
                                  <Text numberOfLines={1} style={styles.messageName}>
                                    {m.name || "Agent"}
                                  </Text>
                                </View>
                              )}
                              <MessageContent
                                message={m}
                                sessionId={current.id}
                                fallback={statusLabel(m.status || current.status)}
                              />
                              <MessageAttachments message={m} sessionId={current.id} />
                            </View>
                          )}
                          {m.role === "user" && (!lumoConversation || m.failed) && (
                            <View
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "flex-end",
                                gap: 12,
                                marginTop: 8,
                              }}
                            >
                              {!lumoConversation && (
                                <Text style={styles.smallMuted}>
                                  {new Date(m.time).toLocaleTimeString(locale, {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    hour12: false,
                                  })}
                                </Text>
                              )}
                              {!lumoConversation &&
                                desktopSession?.messages.some((message) => message.id === m.id) && (
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={localize("复制消息", "Copy message")}
                                    hitSlop={8}
                                    onPress={() =>
                                      copyMessage(current.id, m.id, m.role === "assistant")
                                    }
                                  >
                                    <Ionicons name="copy-outline" size={15} color={colors.muted} />
                                  </Pressable>
                                )}
                              {m.failed && (
                                <>
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={localize("编辑消息", "Edit message")}
                                    disabled={
                                      busy || current.busy || !!current.archivedAt || !connected
                                    }
                                    onPress={() => messageAction(m, false)}
                                  >
                                    <Text
                                      style={[
                                        styles.smallMuted,
                                        (busy || current.busy || !connected) && {
                                          opacity: 0.4,
                                        },
                                      ]}
                                    >
                                      {localize("编辑", "Edit")}
                                    </Text>
                                  </Pressable>
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={localize("重试消息", "Retry message")}
                                    disabled={
                                      busy || current.busy || !!current.archivedAt || !connected
                                    }
                                    onPress={() => messageAction(m, true)}
                                  >
                                    <Text
                                      style={[
                                        styles.smallMuted,
                                        (busy || current.busy || !connected) && {
                                          opacity: 0.4,
                                        },
                                      ]}
                                    >
                                      {localize("重试", "Retry")}
                                    </Text>
                                  </Pressable>
                                </>
                              )}
                            </View>
                          )}
                        </ConversationMessageRow>
                        {coordinationRuns
                          .find((run) => run.origin?.userMessageId === m.id)
                          ?.tasks.map((task) => (
                            <DeviceTaskReply key={task.id} task={task} onOpen={openTaskSession} />
                          ))}
                        {renderOutgoing(outgoingRows.get(m.id))}
                      </React.Fragment>
                    ))}
                  </>
                ) : (!sessionId || current) &&
                  current?.messageView !== "preview" &&
                  !currentOldRun &&
                  !visibleOutgoing.length ? (
                  <View style={styles.emptyChat}>
                    {lumoPage ? (
                      <View style={styles.lumoEmptyArtwork}>
                        <LumoAvatar
                          appearance={lumo.appearance}
                          state="idle"
                          size={72}
                          testID="mobile-lumo-empty-avatar"
                        />
                      </View>
                    ) : (
                      <View style={styles.emptyChatIcon}>
                        <Ionicons name="sparkles-outline" size={22} color={colors.accent} />
                      </View>
                    )}
                    <Text
                      accessibilityRole={lumoPage ? "header" : undefined}
                      style={styles.emptyChatTitle}
                    >
                      {current?.archivedAt
                        ? localize("会话已归档", "Conversation archived")
                        : lumoPage
                          ? localize("交给 Lumo 管家", "Delegate to Lumo Assistant")
                          : localize("想一起完成什么？", "What shall we work on?")}
                    </Text>
                    <Text
                      style={[styles.emptyChatBody, lumoPage && connected && styles.lumoEmptyBody]}
                    >
                      {current?.archivedAt
                        ? localize(
                            "恢复会话后可继续工作。",
                            "Restore the conversation to continue working.",
                          )
                        : lumoPage && connected
                          ? localize("说说你想完成什么。", "Describe what you want to accomplish.")
                          : connected
                            ? selectedMode === "team"
                              ? localize(
                                  "描述任务，电脑上的角色会自动分工。",
                                  "Describe the task. The team on your computer will divide the work.",
                                )
                              : localize(
                                  "描述任务，电脑上的 Agent 会接着工作。",
                                  "Describe the task. The Agent on your computer will take it from there.",
                                )
                            : localize(
                                "连接电脑，同步项目和会话，随时继续工作。",
                                "Connect a computer to sync your projects and conversations and pick up where you left off.",
                              )}
                    </Text>
                    {!connected && (
                      <Action
                        secondary
                        title={localize("连接电脑", "Connect a computer")}
                        icon="link-outline"
                        onPress={() => openPage("device")}
                      />
                    )}
                  </View>
                ) : !currentOldRun && !visibleOutgoing.length ? (
                  <View style={styles.emptyChat}>
                    {connected && !sessionLoadError && <ActivityIndicator color={colors.accent} />}
                    <Text style={styles.emptyChatBody}>
                      {sessionLoadError ||
                        (connected
                          ? localize("正在同步会话…", "Syncing conversation…")
                          : localize(
                              "连接电脑后继续这段会话。",
                              "Connect a computer to continue this conversation.",
                            ))}
                    </Text>
                    {deviceId && sessionLoadError && (
                      <Action
                        secondary
                        title={localize("重新同步", "Resync")}
                        onPress={() => {
                          setSyncRetry((value) => value + 1);
                        }}
                      />
                    )}
                  </View>
                ) : null}
                {currentOldRun &&
                  [
                    ...currentOldRun.tasks,
                    ...(currentOldRun.summary ? [currentOldRun.summary] : []),
                  ].map((task) => (
                    <DeviceTaskReply key={task.id} task={task} onOpen={openTaskSession} />
                  ))}
                {backgroundTask &&
                  deviceId &&
                  (!desktopSession?.messages.some((message) => message.role === "assistant") ||
                    (backgroundTask.approvals.length > 0 && !pendingApprovals.length)) && (
                    <BackgroundTaskReply
                      task={backgroundTask}
                      deviceId={deviceId}
                      onUpdate={() => void refreshBackground().catch(() => {})}
                    />
                  )}
                {!messages.length && renderOutgoing(visibleOutgoing)}
              </ScrollView>
              {activeShare && <MobileShareTextSelection host={shareHistory} draft={share.draft} />}
              {lumoLoading && (
                <View pointerEvents="none" style={styles.lumoInitialLoading}>
                  <ActivityIndicator
                    testID="mobile-lumo-initial-loading"
                    color={nav.accent}
                    accessibilityLabel={localize("正在加载管家", "Loading Assistant")}
                  />
                </View>
              )}
              {!activeShare && (
                <LinearGradient
                  pointerEvents="none"
                  colors={[
                    `${colors.surface}00`,
                    composerOverlap ? `${colors.surface}66` : colors.surface,
                  ]}
                  style={styles.messageFade}
                />
              )}
              {showLatest && !lumoLoading && !sharePreview && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={localize("回到最新消息", "Jump to latest message")}
                  style={[styles.scrollLatest, { bottom: composerOverlap + 12 }]}
                  onPress={scrollToLatest}
                >
                  <Ionicons name="arrow-down" size={20} color={colors.text} />
                </Pressable>
              )}
            </View>
            {!activeShare && current && pendingApprovals.length > 0 && (
              <ScrollView
                style={{ maxHeight: Math.min(285, layoutHeight * 0.32), flexGrow: 0 }}
                contentContainerStyle={{ paddingHorizontal: pagePadding, paddingBottom: 6 }}
                keyboardShouldPersistTaps="handled"
              >
                {pendingApprovals.map(({ messageId, approval }) => (
                  <ApprovalRemote
                    key={messageId + ":" + (approval.id || "")}
                    sessionId={current.id}
                    messageId={messageId}
                    approval={approval}
                    connected={connected}
                  />
                ))}
              </ScrollView>
            )}
            {showComposer && activeSuggestion && (
              <ScrollView
                testID="mobile-composer-suggestions"
                accessibilityLabel={localize("输入建议列表", "Input suggestions")}
                keyboardShouldPersistTaps="always"
                nestedScrollEnabled
                style={[styles.suggestionPanel, { maxHeight: Math.min(300, height * 0.4) }]}
              >
                {supportsComposer && (
                  <ComposerSuggestions
                    token={activeSuggestion}
                    {...catalog}
                    onSelect={selectComposerSuggestion}
                    onDismiss={() => setDismissedSuggestion(suggestionKey)}
                    onRefresh={catalog.refresh}
                  />
                )}
                {mentionToken &&
                  state.devices?.some((device) =>
                    device.name.toLowerCase().includes(mentionToken[1].toLowerCase()),
                  ) && (
                    <DeviceMentions
                      devices={state.devices || []}
                      selected={mentions}
                      query={mentionToken[1]}
                      projectName={workspaceName}
                      agentId={agentId}
                      onSelect={selectDeviceMention}
                    />
                  )}
              </ScrollView>
            )}
            {showComposer && (
              <View
                testID="mobile-composer-dock"
                style={[
                  styles.composerDock,
                  styles.floatingSurface,
                  { marginTop: activeSuggestion ? 0 : -composerOverlap },
                ]}
              >
                <GlassMaterial />
                {!!actionLoadError && (
                  <View accessibilityRole="alert" style={{ padding: 8 }}>
                    <Text style={styles.smallMuted}>
                      {localize(
                        "操作结果尚未确认，请恢复连接后检查会话，再手动重试。",
                        "The result is unconfirmed. Reconnect and check the conversation before trying again.",
                      )}
                      {connectionMessage(actionLoadError)}
                    </Text>
                  </View>
                )}
                {current &&
                  !teamHasOwnControls &&
                  ["thinking", "approval"].includes(current.status) &&
                  !savingStoppedRun && (
                    <View style={styles.liveRow}>
                      {connected ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : (
                        <Ionicons name="cloud-offline-outline" size={15} color={colors.warning} />
                      )}
                      <Text style={styles.smallMuted}>
                        {!connected
                          ? current.status === "approval"
                            ? localize(
                                "连接未同步 · 上次显示待审批",
                                "Out of sync · Last seen awaiting approval",
                              )
                            : localize(
                                "连接未同步 · 上次显示执行中",
                                "Out of sync · Last seen running",
                              )
                          : current.status === "approval"
                            ? localize("等待你的确认", "Awaiting your confirmation")
                            : lumoPage
                              ? localize("管家正在执行", "Assistant is working")
                              : localize("Agent 正在执行", "Agent is working")}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        disabled={!connected || busy}
                        onPress={() =>
                          void run(() => connection.request("stop_run", { sessionId: current.id }))
                        }
                        style={styles.stopButton}
                      >
                        <Text style={styles.stopText}>{localize("停止", "Stop")}</Text>
                      </Pressable>
                    </View>
                  )}
                {state.snapshot.capabilities?.includes("host_team") && (
                  <TeamTasks session={current} connected={connected} />
                )}
                {state.snapshot.capabilities?.includes("host_queue") && (
                  <TaskQueue
                    session={current}
                    connected={connected}
                    pending={visibleOutgoing.filter((turn) => turn.queued)}
                  />
                )}
                <View style={styles.chatComposer}>
                  {!!references.length && (
                    <ScrollView
                      horizontal
                      keyboardShouldPersistTaps="always"
                      style={{ flexGrow: 0 }}
                      contentContainerStyle={{ gap: 5, paddingHorizontal: 5 }}
                    >
                      {references.map((reference) => (
                        <Pressable
                          key={reference.id}
                          accessibilityRole="button"
                          accessibilityLabel={localize(
                            "移除引用：{1}",
                            "Remove reference: {1}",
                            reference.name,
                          )}
                          style={[styles.attachmentChip, { minHeight: 36 }]}
                          onPress={() => {
                            setReferences((items) =>
                              items.filter((item) => item.id !== reference.id),
                            );
                            setDraftText((text) => text.replace("@" + reference.name, ""));
                          }}
                        >
                          <Text numberOfLines={1} style={styles.contextText}>
                            @{reference.name}
                          </Text>
                          <Ionicons name="close" size={12} color={colors.muted} />
                        </Pressable>
                      ))}
                    </ScrollView>
                  )}
                  {!!mentions.length && (
                    <ScrollView
                      horizontal
                      keyboardShouldPersistTaps="always"
                      style={{ flexGrow: 0 }}
                      contentContainerStyle={{ gap: 5, paddingHorizontal: 5 }}
                    >
                      {mentions.map((target) => (
                        <Pressable
                          key={target.deviceId}
                          accessibilityRole="button"
                          accessibilityLabel={localize(
                            "移除 @{1}",
                            "Remove @{1}",
                            target.deviceName,
                          )}
                          style={[styles.attachmentChip, { minHeight: 34 }]}
                          onPress={() =>
                            setMentions((previous) =>
                              previous.filter((item) => item.deviceId !== target.deviceId),
                            )
                          }
                        >
                          <Ionicons name="desktop-outline" size={14} color={colors.accent} />
                          <Text style={styles.contextText} numberOfLines={1}>
                            @{target.deviceName}
                          </Text>
                          <Ionicons name="close" size={12} color={colors.muted} />
                        </Pressable>
                      ))}
                    </ScrollView>
                  )}
                  {current?.execution && (
                    <Text numberOfLines={1} ellipsizeMode="tail" style={styles.smallMuted}>
                      {current.execution.kind === "goal"
                        ? localize("目标执行", "Goal")
                        : localize("循环执行", "Loop")}{" "}
                      ·{" "}
                      {current.execution.status === "active"
                        ? localize("进行中", "In progress")
                        : current.execution.status === "paused"
                          ? localize("已暂停", "Paused")
                          : localize("等待处理", "Pending")}{" "}
                      · {current.execution.objective}
                    </Text>
                  )}
                  <View style={styles.composerContext}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        lumoPage
                          ? localize("管家执行配置", "Assistant execution settings")
                          : localize("会话模式", "Conversation mode")
                      }
                      disabled={busy || !connected}
                      onPress={() => (lumoPage ? setLumoPanel("settings") : setPicker("mode"))}
                      style={[
                        styles.contextButton,
                        styles.contextFlexible,
                        { gap: 4, paddingHorizontal: 4 },
                      ]}
                    >
                      <Ionicons
                        name={
                          lumoPage
                            ? "sparkles-outline"
                            : selectedMode === "team"
                              ? "people-outline"
                              : "terminal-outline"
                        }
                        size={15}
                        color={colors.accent}
                      />
                      <Text numberOfLines={1} style={styles.contextText}>
                        {background
                          ? localize("后台执行", "Background")
                          : lumoPage
                            ? localize("Lumo 管家", "Assistant")
                            : modeName}
                      </Text>
                      <Ionicons name="chevron-down" size={12} color={colors.muted} />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={localize("添加文件或图片", "Add files or images")}
                      style={[styles.iconButton, styles.composerShortcut]}
                      disabled={
                        busy ||
                        !connected ||
                        !!current?.archivedAt ||
                        background ||
                        !!mentions.length
                      }
                      onPress={attach}
                    >
                      <Ionicons name="attach-outline" size={19} color={colors.accent} />
                    </Pressable>
                    {(canMention || supportsComposer) && (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={localize(
                          "引用内容或电脑",
                          "Reference content or a computer",
                        )}
                        style={[styles.iconButton, styles.composerShortcut]}
                        disabled={busy || !connected}
                        onPress={() => {
                          const next = draft + (draft && !/\s$/u.test(draft) ? " @" : "@");
                          setDraftText(next);
                          setCaret(next.length);
                          setDismissedSuggestion("");
                          focusComposer(next.length);
                        }}
                      >
                        <Ionicons name="at-outline" size={17} color={colors.secondary} />
                      </Pressable>
                    )}
                    {supportsComposer && (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={localize("插入命令", "Insert command")}
                        style={[styles.iconButton, styles.composerShortcut]}
                        disabled={busy || !connected}
                        onPress={() => {
                          const next = "/" + (draft ? " " + draft : "");
                          setDraftText(next);
                          setCaret(1);
                          setDismissedSuggestion("");
                          focusComposer(1);
                        }}
                      >
                        <Ionicons name="code-slash-outline" size={17} color={colors.secondary} />
                      </Pressable>
                    )}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        lumoPage
                          ? localize("管家配置", "Assistant configuration")
                          : localize("任务配置", "Task configuration")
                      }
                      disabled={busy || !connected}
                      onPress={() => (lumoPage ? setLumoPanel("settings") : setPicker("composer"))}
                      style={[styles.iconButton, { marginLeft: "auto" }]}
                    >
                      <Ionicons name="options-outline" size={17} color={colors.secondary} />
                    </Pressable>
                  </View>
                  {(selectedMode === "team" || !current) && (
                    <View style={styles.composerContext}>
                      {selectedMode === "team" ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={localize("查看角色目录", "View team roles")}
                          onPress={() => setPicker("members")}
                          style={[styles.contextButton, styles.contextFlexible]}
                        >
                          <Ionicons name="at-outline" size={15} color={colors.accent} />
                          <Text numberOfLines={1} style={styles.contextText}>
                            {localize("角色 ·", "Roles ·")} {roles.length}
                          </Text>
                        </Pressable>
                      ) : (
                        !current && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={localize("选择项目", "Choose a project")}
                            disabled={!connected || busy}
                            onPress={() => setPicker("workspace")}
                            style={[styles.contextButton, styles.contextFlexible]}
                          >
                            <Ionicons name="folder-outline" size={16} color={colors.secondary} />
                            <Text numberOfLines={1} style={styles.contextText}>
                              {workspaceName}
                            </Text>
                          </Pressable>
                        )
                      )}
                    </View>
                  )}
                  {!!files.length && (
                    <ScrollView
                      horizontal
                      style={{ flexGrow: 0 }}
                      showsHorizontalScrollIndicator={false}
                      keyboardShouldPersistTaps="handled"
                      contentContainerStyle={styles.composerFiles}
                    >
                      {files.map((file) => (
                        <Pressable
                          key={file.id}
                          accessibilityRole="button"
                          accessibilityLabel={
                            localize("移除附件：", "Remove attachment:") + file.name
                          }
                          disabled={busy}
                          onPress={() => {
                            setFiles((previous) => previous.filter((item) => item.id !== file.id));
                            void connection
                              .request("upload_remove", { uploadId: file.id })
                              .catch(() => {});
                          }}
                          style={styles.attachmentChip}
                        >
                          <Ionicons name="document-outline" size={16} color={colors.accent} />
                          <Text numberOfLines={1} style={{ maxWidth: 180 }}>
                            {file.name}
                          </Text>
                          <Ionicons name="close" size={14} color={colors.muted} />
                        </Pressable>
                      ))}
                    </ScrollView>
                  )}
                  {activeLumoReply && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={localize(
                        "移除管家回复引用",
                        "Remove Assistant reply reference",
                      )}
                      onPress={() => setLumoReply(undefined)}
                      style={styles.lumoReplyReference}
                    >
                      <Ionicons name="arrow-undo-outline" size={15} color={colors.secondary} />
                      <Text numberOfLines={1} style={[styles.smallMuted, { flex: 1 }]}>
                        {markdownExcerpt(activeLumoReply.text)}
                      </Text>
                      <Ionicons name="close" size={15} color={colors.muted} />
                    </Pressable>
                  )}
                  {!!(
                    sendError ||
                    (background && backgroundCatalogError) ||
                    (!connected && state.error)
                  ) && (
                    <View style={{ paddingHorizontal: 8, paddingBottom: 5 }}>
                      <Text accessibilityRole="alert" style={styles.smallMuted}>
                        {connectionMessage(
                          sendError || (background && backgroundCatalogError) || state.error,
                        )}
                      </Text>
                      {!connected && state.pairing && (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => void run(() => connection.connect())}
                        >
                          <Text
                            style={[
                              styles.smallMuted,
                              { color: colors.accent, paddingVertical: 6 },
                            ]}
                          >
                            {localize("重新连接", "Reconnect")}
                          </Text>
                        </Pressable>
                      )}
                    </View>
                  )}
                  {!!uploading && (
                    <Text accessibilityLiveRegion="polite" style={styles.smallMuted}>
                      {uploading}
                    </Text>
                  )}
                  <View style={styles.composerLine}>
                    <ThemedTextInput
                      ref={composerInput}
                      value={draft}
                      onChangeText={(text) => {
                        setDraftText(text);
                        setReferences((items) =>
                          items.filter((item) => text.includes("@" + item.name)),
                        );
                        if (text.length !== draft.length && caret === draft.length)
                          setCaret(text.length);
                      }}
                      onSelectionChange={(event) => setCaret(event.nativeEvent.selection.end)}
                      placeholder={
                        current?.execution?.kind === "goal" && current.execution.status === "active"
                          ? localize(
                              "补充要求，直接引导当前目标…",
                              "Add instructions for the current goal…",
                            )
                          : current?.busy
                            ? localize("发送后加入任务队列…", "Send to the task queue…")
                            : mentions.length
                              ? localize("描述协作任务…", "Describe the team task…")
                              : background
                                ? localize("描述后台任务…", "Describe the background task…")
                                : current
                                  ? localize("继续这个对话…", "Continue chatting…")
                                  : selectedMode === "team"
                                    ? localize("描述协作任务…", "Describe the team task…")
                                    : localize("给 Agent 发送消息…", "Message the Agent…")
                      }
                      placeholderTextColor={nav.secondary}
                      multiline
                      underlineColorAndroid="transparent"
                      editable={!current?.archivedAt && !sending}
                      style={[
                        styles.composerInput,
                        Platform.OS === "web" &&
                          ({
                            outlineStyle: "none",
                            outlineWidth: 0,
                            boxShadow: "none",
                            WebkitAppearance: "none",
                          } as any),
                      ]}
                      maxLength={100000}
                      accessibilityLabel={localize("任务消息", "Task message")}
                    />
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        mobileVoice.recording
                          ? localize("结束语音输入", "Finish dictation")
                          : localize("语音输入", "Dictate")
                      }
                      accessibilityHint={localize(
                        "语音直接进入当前输入框，停顿后说确认发送可提交。",
                        "Speech goes into the composer. Pause and say “Lumo send” to submit.",
                      )}
                      accessibilityState={{
                        disabled: busy || sending || !!uploading || mobileVoice.pending,
                        selected: mobileVoice.recording,
                      }}
                      disabled={busy || sending || !!uploading || mobileVoice.pending}
                      onPress={mobileVoice.toggle}
                      style={[
                        styles.voiceButton,
                        mobileVoice.recording && styles.voiceButtonActive,
                      ]}
                    >
                      <Ionicons
                        name={mobileVoice.recording ? "stop" : "mic-outline"}
                        size={21}
                        color={mobileVoice.recording ? nav.accent : nav.secondary}
                      />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={localize("发送消息", "Send message")}
                      disabled={
                        busy ||
                        waitingForPreferences ||
                        (!draft.trim() && !files.length) ||
                        (selectedMode === "team" && !roles.length && !current?.busy) ||
                        !connected ||
                        (!agentId && !mentions.length) ||
                        (background && !backgroundReady) ||
                        !!activeSuggestion ||
                        (!!mentions.length &&
                          (!draft.trim() || !!files.length || !!current?.busy)) ||
                        !!current?.archivedAt
                      }
                      onPress={submit}
                      style={styles.iconButton}
                    >
                      <View style={styles.send}>
                        {sending ? (
                          <ActivityIndicator
                            size="small"
                            color={colors.onStrong}
                            accessibilityLabel={localize(
                              "等待电脑接收消息",
                              "Waiting for the computer to receive the message",
                            )}
                          />
                        ) : (
                          <Ionicons name="arrow-up" size={17} color={colors.onStrong} />
                        )}
                      </View>
                    </Pressable>
                  </View>
                </View>
              </View>
            )}
            {!activeShare && !!current?.archivedAt && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={localize("打开已归档会话管理", "Manage archived conversations")}
                disabled={!connected}
                onPress={() => manage(current)}
                style={styles.archiveNotice}
              >
                <Ionicons name="archive-outline" size={17} color={colors.secondary} />
                <Text style={[styles.smallMuted, { flex: 1 }]}>
                  {localize("已归档 · 恢复后可继续对话", "Archived · Restore to continue")}
                </Text>
                <Ionicons name="chevron-forward" size={16} color={colors.muted} />
              </Pressable>
            )}
            {activeShare && (
              <View
                aria-hidden={sharePreview || undefined}
                importantForAccessibility={sharePreview ? "no-hide-descendants" : "auto"}
              >
                <MobileShareSelectionFooter share={share} />
              </View>
            )}
            {sharePreview && <ConversationShare share={share} />}
          </KeyboardAvoidingView>
        )}
      </View>
      <View
        testID="mobile-bottom-navigation"
        style={{
          display: keyboardVisible ? "none" : "flex",
          flexDirection: "row",
          justifyContent: "space-around",
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: colors.border,
          paddingBottom: Math.max(6, bottomInset),
          backgroundColor: colors.surface,
        }}
      >
        {[
          {
            page: "new" as const,
            title: localize("会话", "Conversations"),
            icon: "chatbubble-outline",
          },
          { page: "lumo" as const, title: localize("管家", "Assistant"), icon: "sparkles-outline" },
          { page: "tasks" as const, title: localize("任务", "Tasks"), icon: "file-tray-outline" },
          { page: "device" as const, title: localize("设备", "Devices"), icon: "desktop-outline" },
        ].map((entry) => (
          <Pressable
            key={entry.page}
            accessibilityRole="tab"
            accessibilityLabel={
              entry.page === "lumo"
                ? localize(
                    "Lumo 管家{1}",
                    "Lumo Assistant{1}",
                    lumo.activity
                      ? localize(
                          "，{1}{2}",
                          ", {1}{2}",
                          connected ? "" : localize("上次同步：", "Last synced: "),
                          lumo.activity.label,
                        )
                      : "",
                  )
                : entry.title
            }
            accessibilityState={{ selected: contentTab === entry.page }}
            onPress={() => {
              setPicker(null);
              if (entry.page === "lumo") enterLumo();
              else if (entry.page === "new" && current?.kind === "lumo") newConversation();
              else setTab(entry.page);
            }}
            style={{
              minHeight: 46,
              flex: 1,
              minWidth: 0,
              alignItems: "center",
              justifyContent: "center",
              gap: 3,
            }}
          >
            <View
              style={{
                position: "relative",
                width: 26,
                height: 22,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {entry.page === "lumo" ? (
                <LumoAvatar
                  appearance={lumo.appearance}
                  state={connected ? lumo.motion : "paused"}
                  reducedMotion={reduceMotion}
                  size={28}
                  testID="mobile-lumo-tab-avatar"
                />
              ) : (
                <Ionicons
                  name={entry.icon as never}
                  size={18}
                  color={contentTab === entry.page ? nav.accent : colors.muted}
                />
              )}
              {entry.page === "lumo" && lumo.activity && (
                <View
                  testID="lumo-activity-badge"
                  aria-hidden
                  style={[
                    styles.lumoTabBadge,
                    {
                      backgroundColor:
                        lumo.activity.state === "approval"
                          ? colors.warning
                          : lumo.activity.state === "running"
                            ? nav.accent
                            : colors.muted,
                    },
                  ]}
                />
              )}
              {entry.page === "tasks" && !!state.snapshot.taskInboxCounts?.pending && (
                <View
                  testID="task-pending-badge"
                  accessible
                  accessibilityLabel={localize(
                    "{1} 项待处理任务",
                    "Pending tasks: {1}",
                    state.snapshot.taskInboxCounts.pending,
                  )}
                  style={{
                    position: "absolute",
                    top: -4,
                    right: -9,
                    minWidth: 16,
                    height: 16,
                    paddingHorizontal: 3,
                    borderRadius: 8,
                    backgroundColor: nav.accent,
                    borderWidth: 1.5,
                    borderColor: colors.surface,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 9,
                      fontWeight: "600",
                      color: colors.onAccent,
                      lineHeight: 12,
                    }}
                  >
                    {state.snapshot.taskInboxCounts.pending > 99
                      ? "99+"
                      : state.snapshot.taskInboxCounts.pending}
                  </Text>
                </View>
              )}
            </View>
            <Text
              style={{
                fontSize: 10,
                color: contentTab === entry.page ? nav.accent : colors.muted,
              }}
            >
              {entry.title}
            </Text>
          </Pressable>
        ))}
      </View>
      <LumoPanel
        key={deviceId}
        panel={messageTool?.kind ?? lumoPanel}
        reduceMotion={reduceMotion}
        onPanel={(panel) => {
          setLumoMessageTool(undefined);
          setLumoPanel(panel);
        }}
        state={state}
        work={lumo.work}
        error={lumo.error}
        onRefresh={lumo.refresh}
        onOpenSession={openLumoSession}
        onOpenTask={openLumoTask}
        navigationFeedback={lumoLinkFeedback}
        messageKey={messageTool && `${messageTool.kind}:${messageTool.messageId}`}
        onBackToDiscussion={
          messageTool?.discussionId
            ? () =>
                setLumoMessageTool({
                  ...messageTool,
                  kind: "discussion",
                  messageId: messageTool.discussionId!,
                  discussionId: undefined,
                })
            : undefined
        }
        messageContent={
          messageTool &&
          current && (
            <>
              {hasEarlierMessages && connected && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={localize("加载更早的消息", "Load earlier messages")}
                  disabled={historyBusy}
                  onPress={() => loadHistory("manual")}
                  style={styles.lumoEarlierMessages}
                >
                  <Text style={styles.smallMuted}>
                    {historyBusy
                      ? localize("正在加载历史消息…", "Loading earlier messages…")
                      : localize("加载更早的消息", "Load earlier messages")}
                  </Text>
                </Pressable>
              )}
              {!!historyLoadError && (
                <Text role="alert" style={styles.smallMuted}>
                  {historyLoadError}
                </Text>
              )}
              {messageTool.kind === "discussion"
                ? (relatedMessages || []).map((message) => renderLumoMessage(message, true))
                : toolMessage &&
                  (toolMessage.runId
                    ? (lumoConversation?.runs.get(toolMessage.runId) ?? [toolMessage])
                    : [toolMessage]
                  ).map((message) => (
                    <View key={message.id}>
                      <MessageContent
                        message={message}
                        sessionId={current.id}
                        fallback={statusLabel(message.status || current.status)}
                      />
                      {message.approval && !stoppedPendingRecord(message) && (
                        <ApprovalRemote
                          sessionId={current.id}
                          messageId={message.id}
                          approval={message.approval}
                          connected={connected}
                        />
                      )}
                    </View>
                  ))}
              {(!toolMessage || (messageTool.kind === "discussion" && !relatedMessages)) && (
                <Text style={styles.smallMuted}>
                  {messageTool.kind === "discussion"
                    ? localize(
                        "这组相关对话暂不可用",
                        "These related conversations are temporarily unavailable",
                      )
                    : localize("这条消息暂不可用", "This message is temporarily unavailable")}
                </Text>
              )}
            </>
          )
        }
      />
      {(remoteDesktop || picker !== null || scanning || searchPresented) && (
        <NavigationModal
          visible
          browserBack={
            !!remoteDesktop ||
            scanning ||
            picker === "manage" ||
            (tab !== "search" && !searchPresented)
          }
          transparent={!remoteDesktop}
          presentationStyle={remoteDesktop ? "fullScreen" : "overFullScreen"}
          supportedOrientations={
            remoteDesktop
              ? ["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]
              : undefined
          }
          animationType={
            remoteDesktop || reduceMotion || presentedPicker === "sessions" ? "none" : "fade"
          }
          onRequestClose={() => {
            if (remoteDesktop) setRemoteDesktop(undefined);
            else if (scanning) setScanning(false);
            else if (picker === "manage") {
              if (manageStep !== "actions" && !busy) changeManageStep("actions");
              else closePicker();
            } else if (tab === "search") back();
            else if (configurationParent) setPicker(configurationParent);
            else closePicker();
          }}
        >
          {remoteDesktop ? (
            <RemoteWindow
              deviceId={remoteDesktop}
              reduceMotion={reduceMotion}
              epoch={desktopTarget?.connectionEpoch}
              online={canControlDesktop(desktopTarget)}
              onClose={() => setRemoteDesktop(undefined)}
            />
          ) : scanning ? (
            <View style={{ flex: 1, backgroundColor: colors.strong }}>
              <PairingScanner onScan={connectCode} onCancel={() => setScanning(false)} />
            </View>
          ) : (
            <View style={styles.navigationViewport}>
              {(drawerOpen || presentedPicker === "sessions") && (
                <View
                  ref={drawerShell}
                  pointerEvents={searchPresented || picker === "manage" ? "none" : "auto"}
                  aria-hidden={searchPresented || picker === "manage"}
                  importantForAccessibility={
                    searchPresented || picker === "manage" ? "no-hide-descendants" : "auto"
                  }
                  style={[
                    StyleSheet.absoluteFill,
                    styles.drawerOverlay,
                    { paddingStart: (width - appWidth) / 2 },
                    picker === null && { opacity: 0 },
                  ]}
                >
                  <Animated.View
                    testID="mobile-session-drawer-backdrop"
                    style={[
                      StyleSheet.absoluteFill,
                      styles.drawerBackdrop,
                      { opacity: drawerProgress },
                    ]}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={localize("关闭会话列表", "Close conversation list")}
                      style={StyleSheet.absoluteFill}
                      onPress={closePicker}
                    />
                  </Animated.View>
                  <Animated.View
                    {...drawerGesture.panHandlers}
                    accessibilityViewIsModal={picker === "sessions"}
                    role={Platform.OS === "web" ? "dialog" : undefined}
                    accessibilityLabel={localize("会话列表", "Conversation list")}
                    style={[
                      styles.sheet,
                      styles.sessionDrawer,
                      {
                        width: drawerWidth,
                        height: layoutHeight,
                        paddingTop: inset.top + 11,
                        paddingBottom: inset.bottom + 7,
                        paddingStart: Math.max(14, inset.left + 8),
                        transform: [
                          {
                            translateX: drawerProgress.interpolate({
                              inputRange: [0, 1],
                              outputRange: [-drawerWidth, 0],
                            }),
                          },
                        ],
                      },
                    ]}
                  >
                    <View ref={drawerHeading} tabIndex={-1} style={styles.drawerHeading}>
                      <Text accessibilityRole="header" style={styles.drawerTitle}>
                        {localize("会话", "Conversations")}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={localize("新对话", "New chat")}
                        onPress={() => newConversation()}
                        style={styles.iconButton}
                      >
                        <Ionicons name="create-outline" size={19} color={nav.accent} />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={localize("关闭选择", "Close selection")}
                        onPress={closePicker}
                        style={styles.iconButton}
                      >
                        <Ionicons name="close" size={19} color={nav.secondary} />
                      </Pressable>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={localize("搜索会话", "Search conversations")}
                      onPress={openSearch}
                      style={styles.drawerSearch}
                    >
                      <View style={styles.drawerSearchField}>
                        <Ionicons name="search-outline" size={15} color={nav.secondary} />
                        <Text numberOfLines={1} style={styles.drawerSearchText}>
                          {localize("搜索会话或项目", "Search conversations or projects")}
                        </Text>
                      </View>
                    </Pressable>
                    <SessionFilters value={filter} onChange={setFilter} />
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={localize("Lumo 管家", "Lumo Assistant")}
                      onPress={enterLumo}
                      style={styles.lumoToolbar}
                    >
                      <LumoAvatar appearance={lumo.appearance} state="idle" size={26} />
                      <Text style={styles.lumoToolbarText}>
                        {localize("Lumo 管家", "Lumo Assistant")}
                      </Text>
                      <Text style={styles.lumoToolbarMeta}>{lumo.activity?.label || ""}</Text>
                    </Pressable>
                    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }}>
                      <SessionList
                        indicators={indicators}
                        sessions={filterSessions(displaySessions, filter)}
                        workspaces={state.snapshot.workspaces}
                        selected={sessionId}
                        connected={connected}
                        onOpen={(session) => {
                          open(session);
                          setPicker(null);
                        }}
                        onManage={(session) => {
                          if (canManageSession(session)) manage(session, "sessions");
                        }}
                        onCreateInProject={newConversation}
                        showEmptyProjects={filter === "all"}
                        empty={
                          connected
                            ? localize("暂无符合条件的会话", "No matching conversations")
                            : localize(
                                "连接电脑后查看会话",
                                "Connect a computer to see conversations",
                              )
                        }
                      />
                    </ScrollView>
                    <View style={styles.drawerFooter}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={localize("连接管理", "Connections")}
                        style={styles.drawerDevice}
                        onPress={() => openPage("device")}
                      >
                        <View style={styles.drawerDeviceIcon}>
                          <Ionicons name="desktop-outline" size={16} color={nav.accent} />
                        </View>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text numberOfLines={1} style={styles.drawerDeviceName}>
                            {deviceNameLabel}
                          </Text>
                          <Text numberOfLines={1} style={styles.drawerDeviceStatus}>
                            {connected ? localize("已连接", "Connected") : connectionLabel}
                          </Text>
                        </View>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={localize("设置", "Settings")}
                        style={styles.iconButton}
                        onPress={() => openPage("settings")}
                      >
                        <Ionicons name="settings-outline" size={17} color={nav.secondary} />
                      </Pressable>
                    </View>
                  </Animated.View>
                </View>
              )}
              {presentedPicker !== "sessions" && (
                <KeyboardAvoidingView
                  pointerEvents={searchPresented && picker !== "manage" ? "none" : "auto"}
                  aria-hidden={searchPresented && picker !== "manage"}
                  importantForAccessibility={
                    searchPresented && picker !== "manage" ? "no-hide-descendants" : "auto"
                  }
                  behavior={Platform.OS === "web" ? undefined : "padding"}
                  style={[
                    styles.sheetOverlay,
                    { paddingHorizontal: Math.max(0, (width - appWidth) / 2) },
                    Platform.OS === "web" && {
                      position: "absolute",
                      top: viewportTop,
                      height,
                      left: 0,
                      right: 0,
                    },
                    (presentedPicker === "device" || (presentedPicker === "manage" && wide)) &&
                      styles.modalOverlay,
                    presentedPicker === "manage" && { backgroundColor: colors.scrim, zIndex: 1 },
                    floatingMenu && { backgroundColor: colors.subtleScrim },
                    searchPresented && picker === null && { opacity: 0 },
                  ]}
                >
                  <Pressable
                    accessibilityLabel={localize("关闭选择", "Close selection")}
                    accessibilityRole="button"
                    style={StyleSheet.absoluteFill}
                    onPress={closePicker}
                  />
                  <Animated.View
                    accessibilityViewIsModal
                    role={Platform.OS === "web" ? "dialog" : undefined}
                    accessibilityLabel={
                      presentedPicker === "device"
                        ? localize("编辑设备", "Edit device")
                        : presentedPicker === "deviceMore"
                          ? localize("设备操作", "Device actions")
                          : presentedPicker === "manage"
                            ? localize("编辑会话", "Edit conversation")
                            : presentedPicker === "availability"
                              ? localize("远程可用性", "Remote availability")
                              : presentedPicker === "remoteDesktop"
                                ? localize("控制电脑桌面", "Control desktop")
                                : localize("选择面板", "Selection")
                    }
                    style={[
                      styles.sheet,
                      (presentedPicker === "manage" || floatingMenu) && styles.floatingSurface,
                      {
                        paddingBottom: bottomInset + 20,
                        maxHeight: height - inset.top - bottomInset - 24,
                      },
                      presentedPicker === "manage" && [
                        styles.sessionActionSheet,
                        { paddingBottom: Math.max(16, bottomInset + 10) },
                        wide && { borderRadius: 28, paddingBottom: 22 },
                      ],
                      floatingMenu && {
                        position: "absolute",
                        top: morePosition?.top ?? inset.top + 56,
                        right: morePosition?.right ?? (width - appWidth) / 2 + pagePadding,
                        width: Math.min(appWidth - 24, 260),
                        borderRadius: 16,
                        paddingHorizontal: 6,
                        paddingTop: 6,
                        paddingBottom: 6,
                      },
                      presentedPicker === "device" && [
                        styles.managementModal,
                        {
                          width: Math.min(width - 40, 420),
                          maxHeight: height - inset.top - bottomInset - 48,
                        },
                      ],
                    ]}
                  >
                    {(floatingMenu || presentedPicker === "manage") && <GlassMaterial />}
                    {!floatingMenu && presentedPicker !== "manage" && (
                      <View style={styles.sheetHeader}>
                        {configurationParent && (
                          <Pressable
                            accessibilityLabel={
                              configurationParent === "workspace"
                                ? localize("返回选择项目", "Back to project selection")
                                : localize("返回任务配置", "Back to task configuration")
                            }
                            accessibilityRole="button"
                            style={styles.iconButton}
                            onPress={() => setPicker(configurationParent)}
                          >
                            <Ionicons name="chevron-back" size={20} color={colors.accent} />
                          </Pressable>
                        )}
                        <Text accessibilityRole="header" style={[styles.sectionTitle, { flex: 1 }]}>
                          {
                            {
                              agent: localize("选择 Agent", "Choose an Agent"),
                              account: localize("选择账号实例", "Choose an account"),
                              model: localize("选择模型", "Choose a model"),
                              effort: localize("思考深度", "Reasoning effort"),
                              workspace: localize("选择项目", "Choose a project"),
                              mode: localize("会话模式", "Conversation mode"),
                              permission: localize("访问权限", "Access permissions"),
                              composer: localize("任务配置", "Task configuration"),
                              members: localize("角色目录", "Team roles"),
                              projects: localize(
                                "电脑上的文件与文件夹",
                                "Files and folders on the computer",
                              ),
                              device: localize("设备管理", "Manage devices"),
                              deviceMore: localize("设备操作", "Device actions"),
                              remoteDesktop: localize("控制电脑桌面", "Control desktop"),
                              availability: localize("远程可用性", "Remote availability"),
                              more: localize("更多", "More"),
                            }[presentedPicker || "agent"]
                          }
                        </Text>
                        <Pressable
                          accessibilityLabel={localize("关闭选择", "Close selection")}
                          accessibilityRole="button"
                          style={styles.iconButton}
                          onPress={closePicker}
                        >
                          <Ionicons name="close" size={20} color={colors.text} />
                        </Pressable>
                      </View>
                    )}
                    {presentedPicker === "manage" && (
                      <View ref={manageHeading} tabIndex={-1} style={styles.sessionSheetHeader}>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text accessibilityRole="header" style={styles.sessionSheetTitle}>
                            {manageStep === "rename"
                              ? localize("重命名会话", "Rename conversation")
                              : manageStep === "delete"
                                ? localize("删除会话？", "Delete conversation?")
                                : localize("会话管理", "Manage conversation")}
                          </Text>
                          {managed && manageStep === "actions" && (
                            <Text numberOfLines={2} style={styles.sessionSheetSubtitle}>
                              {managed.name}
                            </Text>
                          )}
                        </View>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={
                            manageStep === "actions"
                              ? localize("关闭选择", "Close selection")
                              : localize("返回会话管理", "Back to conversation management")
                          }
                          disabled={busy}
                          style={styles.iconButton}
                          onPress={
                            manageStep === "actions"
                              ? closePicker
                              : () => changeManageStep("actions")
                          }
                        >
                          <Ionicons
                            name={manageStep === "actions" ? "close" : "chevron-back"}
                            size={18}
                            color={nav.secondary}
                          />
                        </Pressable>
                      </View>
                    )}
                    <ScrollView key={presentedPicker} keyboardShouldPersistTaps="handled">
                      {presentedPicker === "more" ? (
                        <View>
                          {connected &&
                            deviceId &&
                            current &&
                            state.snapshot.capabilities?.includes("conversation_share_v1") && (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={localize(
                                  "分享当前会话",
                                  "Share this conversation",
                                )}
                                style={styles.sheetOption}
                                onPress={() => {
                                  const position = conversationCache.view(
                                    deviceId,
                                    current.id,
                                  ).position;
                                  const row =
                                    Platform.OS === "web" && !position?.follow && position?.anchorId
                                      ? document
                                          .getElementById(position.anchorId)
                                          ?.closest<HTMLElement>("[id^='conversation-message-']")
                                      : undefined;
                                  Keyboard.dismiss();
                                  setPicker(null);
                                  setConversationShare({
                                    deviceId,
                                    sessionId: current.id,
                                    title: current.name,
                                    anchorId: row?.id.slice("conversation-message-".length),
                                  });
                                }}
                              >
                                <Ionicons
                                  name="share-social-outline"
                                  size={20}
                                  color={colors.secondary}
                                />
                                <Text style={styles.sheetOptionText}>
                                  {localize("分享当前会话", "Share this conversation")}
                                </Text>
                              </Pressable>
                            )}
                          {current?.workspaceId &&
                            state.snapshot.capabilities?.includes("project_git") && (
                              <ProjectGit sessionId={current.id} deviceId={state.activeDeviceId} />
                            )}
                          {state.snapshot.capabilities?.includes("session_permission") &&
                            current?.kind !== "lumo" &&
                            !current?.archivedAt && (
                              <Pressable
                                accessibilityRole="button"
                                style={styles.sheetOption}
                                onPress={() => setPicker("permission")}
                              >
                                <Ionicons
                                  name="shield-outline"
                                  size={20}
                                  color={colors.secondary}
                                />
                                <Text style={styles.sheetOptionText}>
                                  {localize("访问权限", "Access permissions")}
                                </Text>
                                <Text style={styles.glassMenuDetail}>{selectedPermission}</Text>
                              </Pressable>
                            )}
                          <Pressable
                            accessibilityRole="button"
                            style={styles.sheetOption}
                            onPress={() => openPage("device")}
                          >
                            <Ionicons name="link-outline" size={20} color={colors.secondary} />
                            <Text style={styles.sheetOptionText}>
                              {localize("连接管理", "Connections")}
                            </Text>
                            <Text style={styles.glassMenuDetail}>
                              {connected
                                ? localize("已连接", "Connected")
                                : localize("未连接", "Disconnected")}
                            </Text>
                          </Pressable>
                          {!!desktopChoices.length && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={localize("控制电脑桌面", "Control desktop")}
                              style={styles.sheetOption}
                              onPress={() => setPicker("remoteDesktop")}
                            >
                              <Ionicons name="desktop-outline" size={20} color={colors.secondary} />
                              <Text style={styles.sheetOptionText}>
                                {localize("控制电脑桌面", "Control desktop")}
                              </Text>
                            </Pressable>
                          )}
                          {state.pairing && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={localize("远程可用性", "Remote availability")}
                              style={styles.sheetOption}
                              onPress={() => setPicker("availability")}
                            >
                              <Ionicons name="power-outline" size={20} color={colors.secondary} />
                              <Text style={styles.sheetOptionText}>
                                {localize("远程可用性", "Remote availability")}
                              </Text>
                            </Pressable>
                          )}
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={localize("设置", "Settings")}
                            style={styles.sheetOption}
                            onPress={() => openPage("settings")}
                          >
                            <Ionicons name="settings-outline" size={20} color={colors.secondary} />
                            <Text style={styles.sheetOptionText}>
                              {localize("设置", "Settings")}
                            </Text>
                          </Pressable>
                          {current && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={localize(
                                "基于当前会话创建分支",
                                "Branch from this conversation",
                              )}
                              disabled={!connected || busy}
                              style={styles.sheetOption}
                              onPress={() => forkConversation(current)}
                            >
                              <Ionicons
                                name="git-branch-outline"
                                size={20}
                                color={colors.secondary}
                              />
                              <Text style={styles.sheetOptionText}>
                                {localize("基于当前会话创建分支", "Branch from this conversation")}
                              </Text>
                            </Pressable>
                          )}
                          {current && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={localize(
                                "管理当前会话",
                                "Manage this conversation",
                              )}
                              style={styles.sheetOption}
                              onPress={() => manage(current)}
                            >
                              <Ionicons name="create-outline" size={20} color={colors.secondary} />
                              <Text style={styles.sheetOptionText}>
                                {localize("管理当前会话", "Manage this conversation")}
                              </Text>
                            </Pressable>
                          )}
                        </View>
                      ) : presentedPicker === "composer" ? (
                        (
                          [
                            {
                              id: "agent",
                              label: localize("选择 Agent", "Choose an Agent"),
                              value: agentName,
                            },
                            ...(!background && canConfigureAgent && agentId
                              ? [
                                  {
                                    id: "model",
                                    label: localize("选择模型", "Choose a model"),
                                    value: modelName,
                                    icon: "options-outline",
                                  } as const,
                                ]
                              : []),
                            ...(!background &&
                            canConfigureReasoning &&
                            !cursorModelVariants &&
                            agentId &&
                            (!!reasoningModel?.supportedReasoningEfforts?.length ||
                              !!selectedEffort)
                              ? [
                                  {
                                    id: "effort",
                                    label: localize("思考深度", "Reasoning effort"),
                                    value: selectedEffort
                                      ? reasoningEffortLabel(
                                          selectedEffort,
                                          reasoningModel?.supportedReasoningEfforts,
                                        )
                                      : localize("自动", "Automatic"),
                                    icon: "sparkles-outline",
                                  } as const,
                                ]
                              : []),
                            ...(!background &&
                            (current?.providerInstanceId ||
                              state.snapshot.providerInstances?.some(
                                (item) => item.agentId === agentId,
                              ))
                              ? [
                                  {
                                    id: "account",
                                    label: localize("选择账号实例", "Choose an account"),
                                    value:
                                      state.snapshot.providerInstances?.find(
                                        (item) => item.id === accountId,
                                      )?.name ||
                                      (accountId
                                        ? localize("账号已移除", "Account removed")
                                        : localize("默认账号", "Default account")),
                                    icon: "person-outline",
                                  } as const,
                                ]
                              : []),
                            ...(!background &&
                            state.snapshot.capabilities?.includes("session_permission")
                              ? [
                                  {
                                    id: "permission",
                                    label: localize("访问权限", "Access permissions"),
                                    value: selectedPermission,
                                    icon: "shield-outline",
                                  } as const,
                                ]
                              : []),
                            {
                              id: "workspace",
                              label: current
                                ? localize("项目", "Project")
                                : localize("选择项目", "Choose a project"),
                              value: workspaceName,
                              icon: "folder-outline",
                            },
                          ] as const
                        ).map((item) => (
                          <Pressable
                            key={item.id}
                            accessibilityRole="button"
                            accessibilityLabel={item.label}
                            disabled={
                              agentSettingsDisabled || (item.id === "workspace" && !!current)
                            }
                            style={styles.sheetOption}
                            onPress={() => {
                              configurationFromOverview.current = true;
                              setPicker(item.id);
                            }}
                          >
                            {item.id === "agent" ? (
                              <AgentMark agentId={agentId} size={22} />
                            ) : (
                              <Ionicons name={item.icon} size={19} color={colors.accent} />
                            )}
                            <View style={{ flex: 1, minWidth: 0 }}>
                              <Text style={styles.sheetOptionText}>{item.label}</Text>
                              <Text numberOfLines={1} style={styles.smallMuted}>
                                {item.value}
                              </Text>
                            </View>
                            <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                          </Pressable>
                        ))
                      ) : presentedPicker === "availability" ? (
                        <RemoteAvailabilityCard key={state.activeDeviceId} state={state} />
                      ) : presentedPicker === "remoteDesktop" ? (
                        desktopChoices.length ? (
                          desktopChoices.map((device) => (
                            <Pressable
                              key={device.id}
                              accessibilityRole="button"
                              accessibilityLabel={localize(
                                "控制桌面：{1}",
                                "Control desktop: {1}",
                                mobileDeviceLabel(device),
                              )}
                              style={styles.sheetOption}
                              onPress={() => openRemoteDesktop(device.id)}
                            >
                              <Ionicons name="desktop-outline" size={20} color={colors.secondary} />
                              <Text numberOfLines={1} style={styles.sheetOptionText}>
                                {mobileDeviceLabel(device)}
                              </Text>
                              <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                            </Pressable>
                          ))
                        ) : (
                          <View style={{ gap: 12 }}>
                            <Text style={styles.smallMuted}>
                              {localize(
                                "请连接一台已与此手机确认桌面配对的电脑。",
                                "Connect a computer that has approved desktop pairing with this phone.",
                              )}
                            </Text>
                            <Action
                              secondary
                              title={localize("打开连接管理", "Open connections")}
                              onPress={() => openPage("device")}
                            />
                          </View>
                        )
                      ) : presentedPicker === "deviceMore" ? (
                        <View>
                          {canControlDesktop(connection.snapshotFor(editingDevice)) && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={localize("控制电脑桌面", "Control desktop")}
                              style={styles.sheetOption}
                              onPress={() => openRemoteDesktop(editingDevice)}
                            >
                              <Ionicons name="desktop-outline" size={20} color={colors.secondary} />
                              <Text style={styles.sheetOptionText}>
                                {localize("控制电脑桌面", "Control desktop")}
                              </Text>
                            </Pressable>
                          )}
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={localize("管理设备", "Manage device")}
                            style={styles.sheetOption}
                            onPress={() => setPicker("device")}
                          >
                            <Ionicons name="settings-outline" size={20} color={colors.secondary} />
                            <Text style={styles.sheetOptionText}>
                              {localize("管理设备", "Manage device")}
                            </Text>
                          </Pressable>
                        </View>
                      ) : presentedPicker === "device" ? (
                        <View style={{ gap: 16 }}>
                          <ThemedTextInput
                            accessibilityLabel={localize("设备名称", "Device name")}
                            value={deviceName}
                            onChangeText={setDeviceName}
                            maxLength={60}
                            style={styles.linkInput}
                          />
                          <Action
                            title={localize("保存名称", "Save name")}
                            disabled={busy || !deviceName.trim()}
                            onPress={() =>
                              void run(async () => {
                                await connection.renameDevice(editingDevice, deviceName);
                                openPage("device");
                              })
                            }
                          />
                          <Action
                            secondary
                            title={localize("永久解除配对", "Revoke pairing")}
                            disabled={busy}
                            onPress={() => {
                              const revoke = () =>
                                void run(async () => {
                                  await connection.revokeDevice(editingDevice);
                                  openPage("device");
                                });
                              const warning = localize(
                                "立即断开并让两端的旧配对码永久失效。再次连接需要重新配对，电脑上的任务会继续运行。",
                                "This disconnects both devices and permanently invalidates the old pairing code. Pair again to reconnect. Tasks on the computer will keep running.",
                              );
                              if (Platform.OS === "web") {
                                if (window.confirm(warning)) revoke();
                              } else
                                Alert.alert(localize("永久解除配对", "Revoke pairing"), warning, [
                                  { text: localize("取消", "Cancel"), style: "cancel" },
                                  {
                                    text: localize("确认解除", "Revoke"),
                                    style: "destructive",
                                    onPress: revoke,
                                  },
                                ]);
                            }}
                          />
                          <Action
                            secondary
                            title={localize("移除设备", "Remove device")}
                            disabled={busy}
                            onPress={() => {
                              const remove = () =>
                                void run(async () => {
                                  await connection.removeDevice(editingDevice);
                                  openPage("device");
                                });
                              if (Platform.OS === "web") {
                                if (
                                  window.confirm(
                                    localize(
                                      "仅从本机移除，其他设备仍可使用此配对。电脑上的任务会继续运行。",
                                      "This removes the device from this phone. Other devices can still use the pairing, and tasks on the computer will keep running.",
                                    ),
                                  )
                                )
                                  remove();
                              } else
                                Alert.alert(
                                  localize("移除设备", "Remove device"),
                                  localize(
                                    "仅从本机移除，其他设备仍可使用此配对。电脑上的任务会继续运行。",
                                    "This removes the device from this phone. Other devices can still use the pairing, and tasks on the computer will keep running.",
                                  ),
                                  [
                                    { text: localize("取消", "Cancel"), style: "cancel" },
                                    {
                                      text: localize("移除", "Remove"),
                                      style: "destructive",
                                      onPress: remove,
                                    },
                                  ],
                                );
                            }}
                          />
                        </View>
                      ) : presentedPicker === "permission" ? (
                        <View>
                          {permissions.map((item) => (
                            <Pressable
                              key={item.id}
                              accessibilityRole="button"
                              accessibilityState={{ selected: item.id === activePermission }}
                              disabled={agentSettingsDisabled}
                              style={styles.sheetOption}
                              onPress={() => {
                                if (!current) {
                                  newConversationPreferences.remember({ permissionMode: item.id });
                                  finishConfiguration();
                                  return;
                                }
                                void run(async () => {
                                  const snapshot = await connection.request<Snapshot>(
                                    "set_session_permission",
                                    { sessionId: current.id, mode: item.id },
                                  );
                                  connection.update({ snapshot });
                                  finishConfiguration();
                                });
                              }}
                            >
                              <View style={{ flex: 1, gap: 4 }}>
                                <Text style={styles.sheetOptionText}>{item.name}</Text>
                                <Text style={styles.smallMuted}>{item.detail}</Text>
                              </View>
                              {item.id === activePermission && (
                                <Ionicons name="checkmark" size={18} color={colors.secondary} />
                              )}
                            </Pressable>
                          ))}
                          {!!current?.busy && (
                            <Text style={[styles.smallMuted, { padding: 12 }]}>
                              {localize(
                                "运行中的 Agent 沙箱配置从下一轮生效。",
                                "Sandbox changes apply from the Agent's next turn.",
                              )}
                            </Text>
                          )}
                        </View>
                      ) : presentedPicker === "mode" ? (
                        <View style={{ gap: 12 }}>
                          {(
                            [
                              {
                                id: "single",
                                name: localize("单 Agent", "Single Agent"),
                                icon: "terminal-outline",
                                description: localize(
                                  "交给一个 Agent 执行，随时查看进展与审批。",
                                  "Assign the task to one Agent and follow its progress and approval requests.",
                                ),
                              },
                              {
                                id: "team",
                                name: localize("角色协作", "Team"),
                                icon: "people-outline",
                                description: localize(
                                  "直接描述任务，Agent 会自动调度电脑上的角色协作完成。",
                                  "Describe the task. The Agent will coordinate the team on your computer.",
                                ),
                              },
                            ] as const
                          ).map((item) => (
                            <Pressable
                              key={item.id}
                              accessibilityRole="button"
                              accessibilityLabel={localize("切换为", "Switch to") + item.name}
                              accessibilityState={{
                                selected: !background && selectedMode === item.id,
                              }}
                              disabled={
                                busy ||
                                (!!modeLock && item.id !== selectedMode) ||
                                (item.id === "team" && !roles.length && item.id !== selectedMode)
                              }
                              style={[
                                styles.modeOption,
                                !background && selectedMode === item.id && styles.teamContext,
                              ]}
                              onPress={() => void configure(item.id)}
                            >
                              <Ionicons name={item.icon} size={22} color={colors.accent} />
                              <View style={{ flex: 1, gap: 4 }}>
                                <Text style={styles.sheetOptionText}>{item.name}</Text>
                                <Text style={styles.smallMuted}>{item.description}</Text>
                              </View>
                              {!background && selectedMode === item.id && (
                                <Ionicons name="checkmark" size={20} color={colors.accent} />
                              )}
                            </Pressable>
                          ))}
                          {!sessionId && supportsBackground && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={localize("后台执行", "Run in background")}
                              accessibilityState={{ selected: background }}
                              disabled={busy || !!files.length || !!mentions.length}
                              style={[styles.modeOption, background && styles.teamContext]}
                              onPress={() => {
                                setMode("single");
                                setBackgroundAgentId("");
                                setBackground(true);
                                setPicker(null);
                              }}
                            >
                              <Ionicons name="moon-outline" size={22} color={colors.accent} />
                              <View style={{ flex: 1, gap: 4 }}>
                                <Text style={styles.sheetOptionText}>
                                  {localize("后台执行", "Run in background")}
                                </Text>
                                <Text style={styles.smallMuted}>
                                  {localize(
                                    "选择项目后发送，关闭电脑窗口后继续执行。",
                                    "Choose a project and send. Tasks keep running after you close the desktop window.",
                                  )}
                                </Text>
                              </View>
                              {background && (
                                <Ionicons name="checkmark" size={20} color={colors.accent} />
                              )}
                            </Pressable>
                          )}
                          {!!(modeLock || !roles.length) && (
                            <Text style={styles.smallMuted}>
                              {modeLock ||
                                localize(
                                  "请先在电脑端配置至少一个可用角色。",
                                  "Set up at least one available role on your computer.",
                                )}
                            </Text>
                          )}
                        </View>
                      ) : presentedPicker === "members" ? (
                        <View style={{ gap: 12 }}>
                          <Text style={styles.smallMuted}>
                            {localize(
                              "角色自动分工。点选角色可在消息里 @ 提及。",
                              "Team roles divide work automatically. Select a role to @mention it.",
                            )}
                          </Text>
                          {!roles.length && (
                            <Text style={styles.empty}>
                              {localize(
                                "请先在电脑端配置角色和对应的 Agent。",
                                "Set up roles and their Agents on your computer.",
                              )}
                            </Text>
                          )}
                          {roles.map((role) => (
                            <Pressable
                              key={role.id}
                              accessibilityRole="button"
                              accessibilityLabel={localize("提及 ", "Mention ") + role.name}
                              disabled={!connected || busy || !!current?.archivedAt}
                              style={styles.sheetOption}
                              onPress={() => {
                                setDraft((text) => {
                                  const mention = "@" + role.name + " ";
                                  return (text.trim() ? text.trimEnd() + " " : "") + mention;
                                });
                                setPicker(null);
                              }}
                            >
                              <AgentMark agentId={role.agentId} />
                              <View style={{ flex: 1, minWidth: 0 }}>
                                <Text style={styles.sheetOptionText}>{role.name}</Text>
                                <Text style={styles.smallMuted}>
                                  {state.snapshot.agents.find((item) => item.id === role.agentId)
                                    ?.name || role.agentId}
                                </Text>
                              </View>
                              <Ionicons name="at-outline" size={20} color={colors.accent} />
                            </Pressable>
                          ))}
                        </View>
                      ) : presentedPicker === "manage" ? (
                        <View style={{ gap: 10 }}>
                          {!managed ? (
                            <Text style={styles.sessionActionText}>
                              {localize(
                                "这段会话已不可用。",
                                "This conversation is no longer available.",
                              )}
                            </Text>
                          ) : manageStep === "rename" ? (
                            <>
                              <ThemedTextInput
                                accessibilityLabel={localize("会话名称", "Conversation name")}
                                value={rename}
                                onChangeText={setRename}
                                maxLength={120}
                                autoFocus
                                selectTextOnFocus
                                returnKeyType="done"
                                editable={!busy}
                                style={styles.sessionRenameInput}
                                onSubmitEditing={() => {
                                  if (canManage && rename.trim() && rename.trim() !== managed.name)
                                    manageAction("rename");
                                }}
                              />
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={localize("保存名称", "Save name")}
                                disabled={
                                  !canManage || !rename.trim() || rename.trim() === managed.name
                                }
                                style={styles.sessionActionButton}
                                onPress={() => manageAction("rename")}
                              >
                                <Text style={styles.sessionActionButtonText}>
                                  {busy
                                    ? localize("正在保存…", "Saving…")
                                    : localize("保存名称", "Save name")}
                                </Text>
                              </Pressable>
                            </>
                          ) : manageStep === "delete" ? (
                            <>
                              <Text style={styles.sessionActionText}>
                                {localize(
                                  "「{1}」将从电脑上删除，无法撤销。",
                                  "“{1}” will be deleted from the computer. This cannot be undone.",
                                  managed.name,
                                )}
                              </Text>
                              <View style={styles.sessionActionGroup}>
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={localize(
                                    "确认删除会话",
                                    "Confirm conversation deletion",
                                  )}
                                  disabled={!canManage || managed.busy}
                                  style={styles.sessionAction}
                                  onPress={() => manageAction("delete")}
                                >
                                  <Ionicons
                                    name="trash-outline"
                                    size={17}
                                    color={nav.destructive}
                                  />
                                  <Text
                                    style={[styles.sessionActionLabel, { color: nav.destructive }]}
                                  >
                                    {busy
                                      ? localize("正在删除…", "Deleting…")
                                      : localize("确认删除", "Confirm deletion")}
                                  </Text>
                                </Pressable>
                                <View style={styles.sessionActionDivider} />
                                <Pressable
                                  accessibilityRole="button"
                                  disabled={busy}
                                  style={styles.sessionAction}
                                  onPress={() => changeManageStep("actions")}
                                >
                                  <Text
                                    style={[
                                      styles.sessionActionLabel,
                                      { textAlign: "center", color: nav.accent, fontWeight: "600" },
                                    ]}
                                  >
                                    {localize("取消", "Cancel")}
                                  </Text>
                                </Pressable>
                              </View>
                            </>
                          ) : (
                            <View style={styles.sessionActionGroup}>
                              {(
                                [
                                  {
                                    title: localize("重命名", "Rename"),
                                    icon: "pencil-outline",
                                    edit: () => changeManageStep("rename"),
                                  },
                                  {
                                    title: managed.pinnedAt
                                      ? localize("取消置顶", "Unpin")
                                      : localize("置顶会话", "Pin conversation"),
                                    icon: "pin-outline",
                                    edit: () => manageAction("pin"),
                                  },
                                  {
                                    title: managed.archivedAt
                                      ? localize("恢复会话", "Restore conversation")
                                      : localize("归档会话", "Archive conversation"),
                                    icon: managed.archivedAt
                                      ? "arrow-undo-outline"
                                      : "archive-outline",
                                    edit: () =>
                                      manageAction(managed.archivedAt ? "restore" : "archive"),
                                    inactive: managed.busy,
                                  },
                                  {
                                    title: localize("删除会话", "Delete conversation"),
                                    icon: "trash-outline",
                                    edit: () => changeManageStep("delete"),
                                    inactive: managed.busy,
                                    destructive: true,
                                  },
                                ] as const
                              ).map((item, index) => (
                                <React.Fragment key={item.title}>
                                  {index > 0 && <View style={styles.sessionActionDivider} />}
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={item.title}
                                    style={styles.sessionAction}
                                    disabled={!canManage || ("inactive" in item && item.inactive)}
                                    onPress={item.edit}
                                  >
                                    <Ionicons
                                      name={item.icon}
                                      size={17}
                                      color={"destructive" in item ? nav.destructive : nav.accent}
                                    />
                                    <Text
                                      style={[
                                        styles.sessionActionLabel,
                                        "destructive" in item && { color: nav.destructive },
                                      ]}
                                    >
                                      {item.title}
                                    </Text>
                                  </Pressable>
                                </React.Fragment>
                              ))}
                            </View>
                          )}
                          {!!(
                            manageError ||
                            (managed &&
                              (!connected ||
                                !state.snapshot.capabilities?.includes("session_management") ||
                                managed.busy))
                          ) && (
                            <Text
                              accessibilityLiveRegion="polite"
                              style={[
                                styles.sessionActionText,
                                !!manageError && { color: nav.destructive },
                              ]}
                            >
                              {connectionMessage(manageError) ||
                                (!connected
                                  ? localize(
                                      "连接电脑后可管理会话。",
                                      "Connect a computer to manage conversations.",
                                    )
                                  : !state.snapshot.capabilities?.includes("session_management")
                                    ? localize(
                                        "更新电脑端 Lumo 后可管理会话。",
                                        "Update Lumo on your computer to manage conversations.",
                                      )
                                    : localize(
                                        "当前会话正在执行任务，结束后可归档或删除。",
                                        "A task is running. You can archive or delete the conversation when it finishes.",
                                      ))}
                            </Text>
                          )}
                        </View>
                      ) : presentedPicker === "projects" ? (
                        <View style={{ gap: 8 }}>
                          <Text style={styles.smallMuted}>
                            {directory?.name || localize("用户目录", "Home directory")}
                          </Text>
                          {directory?.parent && (
                            <Action
                              secondary
                              title={localize("上一级目录", "Parent folder")}
                              disabled={directoryBusy}
                              onPress={() => void browseProjects(directory.parent!)}
                            />
                          )}
                          {directoryBusy ? (
                            <ActivityIndicator color={colors.accent} />
                          ) : (
                            directory?.entries.map((entry) => (
                              <Pressable
                                key={entry.path}
                                style={styles.sheetOption}
                                onPress={() =>
                                  void (entry.kind === "file"
                                    ? selectProject(entry.path)
                                    : browseProjects(entry.path))
                                }
                              >
                                <Ionicons
                                  name={
                                    entry.kind === "file" ? "document-outline" : "folder-outline"
                                  }
                                  size={20}
                                  color={colors.accent}
                                />
                                <Text numberOfLines={1} style={styles.sheetOptionText}>
                                  {entry.name}
                                </Text>
                                <Ionicons name="chevron-forward" size={16} color={colors.muted} />
                              </Pressable>
                            ))
                          )}
                          {directory && (
                            <Action
                              title={localize("使用当前文件夹", "Use this folder")}
                              disabled={directoryBusy}
                              onPress={() => void selectProject()}
                            />
                          )}
                        </View>
                      ) : presentedPicker === "account" ? (
                        [
                          { id: "", name: localize("默认账号", "Default account") },
                          ...(state.snapshot.providerInstances || []).filter(
                            (item) => item.agentId === agentId,
                          ),
                        ].map((item) => (
                          <Pressable
                            key={item.id}
                            accessibilityRole="button"
                            accessibilityLabel={item.name}
                            style={styles.sheetOption}
                            onPress={() =>
                              selectAgentSettings(
                                agentId,
                                item.id,
                                item.id === accountId ? selectedModel : "",
                              )
                            }
                          >
                            <Ionicons name="person-outline" size={19} color={colors.accent} />
                            <Text style={styles.sheetOptionText}>{item.name}</Text>
                            {accountId === item.id && (
                              <Ionicons name="checkmark" size={19} color={colors.accent} />
                            )}
                          </Pressable>
                        ))
                      ) : presentedPicker === "model" || presentedPicker === "effort" ? (
                        <ModelOptions
                          kind={presentedPicker === "effort" ? "effort" : "model"}
                          catalog={models}
                          customModels={
                            state.snapshot.agents.find((agent) => agent.id === agentId)
                              ?.customModels !== false
                          }
                          value={selectedModel}
                          effort={selectedEffort}
                          loading={modelLoading}
                          error={modelError}
                          disabled={agentSettingsDisabled}
                          onModel={(value) =>
                            selectAgentSettings(
                              agentId,
                              accountId,
                              value,
                              cursorModelVariants ? "" : undefined,
                            )
                          }
                          onEffort={(value) =>
                            selectAgentSettings(agentId, accountId, selectedModel, value)
                          }
                          onRefresh={refreshModels}
                        />
                      ) : presentedPicker === "agent" ? (
                        availableAgents.length ? (
                          availableAgents.map((a) => (
                            <Pressable
                              key={a.id}
                              accessibilityRole="button"
                              onPress={() =>
                                selectAgentSettings(
                                  a.id,
                                  a.id === agentId ? accountId : "",
                                  a.id === agentId ? selectedModel : "",
                                )
                              }
                              style={styles.sheetOption}
                            >
                              <AgentMark agentId={a.id} size={22} />
                              <Text style={styles.sheetOptionText}>{a.name}</Text>
                              {agentId === a.id && (
                                <Ionicons name="checkmark" size={19} color={colors.accent} />
                              )}
                            </Pressable>
                          ))
                        ) : (
                          <Text style={styles.empty}>
                            {localize(
                              "连接电脑后，显示已安装的 Agent。",
                              "Connect a computer to see installed Agents.",
                            )}
                          </Text>
                        )
                      ) : (
                        <>
                          {!background && (
                            <Action
                              secondary
                              title={localize("浏览电脑目录", "Browse computer folders")}
                              icon="folder-open-outline"
                              disabled={!connected}
                              onPress={() => void browseProjects()}
                            />
                          )}
                          {background && !backgroundCatalog && !backgroundCatalogError && (
                            <ActivityIndicator color={colors.accent} />
                          )}
                          {background && backgroundCatalog && !availableWorkspaces.length && (
                            <Text style={styles.empty}>
                              {localize(
                                "请先在电脑端添加项目。",
                                "Add a project on your computer first.",
                              )}
                            </Text>
                          )}
                          {[
                            { id: "", name: localize("无项目", "No project") },
                            ...availableWorkspaces,
                          ].map((w) => (
                            <Pressable
                              key={w.id}
                              accessibilityRole="button"
                              onPress={() => {
                                setWorkspace(w.id);
                                finishConfiguration();
                              }}
                              style={styles.sheetOption}
                            >
                              <Ionicons name="folder-outline" size={19} color={colors.muted} />
                              <Text style={styles.sheetOptionText}>{w.name}</Text>
                              {workspaceId === w.id && (
                                <Ionicons name="checkmark" size={19} color={colors.accent} />
                              )}
                            </Pressable>
                          ))}
                        </>
                      )}
                    </ScrollView>
                  </Animated.View>
                </KeyboardAvoidingView>
              )}
              {searchMounted.current && (
                <MobileSearch
                  indicators={indicators}
                  active={tab === "search"}
                  covered={picker === "manage"}
                  presented={searchPresented}
                  width={appWidth}
                  left={(width - appWidth) / 2}
                  height={layoutHeight}
                  visibleHeight={height}
                  top={inset.top}
                  bottom={inset.bottom}
                  padding={pagePadding}
                  reduceMotion={reduceMotion}
                  query={search}
                  onQuery={setSearch}
                  filter={searchFilter}
                  onFilter={setSearchFilter}
                  sessions={displaySessions}
                  workspaces={state.snapshot.workspaces}
                  selected={sessionId}
                  connected={connected}
                  onOpen={open}
                  onManage={(session) => {
                    if (canManageSession(session)) manage(session, "search");
                  }}
                  onBack={back}
                  onExited={() => setSearchPresented(false)}
                />
              )}
            </View>
          )}
        </NavigationModal>
      )}
    </KeyboardAvoidingView>
  );
}
export default function App() {
  const { ready, locale } = useMobileLanguageLifecycle();
  const { ready: themeReady, theme } = useMobileThemeLifecycle();
  return (
    <MobileTheme.Provider value={theme}>
      <SafeAreaProvider style={{ backgroundColor: theme.colors.canvas }}>
        {ready && themeReady && <Mobile locale={locale} />}
      </SafeAreaProvider>
    </MobileTheme.Provider>
  );
}
