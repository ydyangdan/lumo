import { Channel, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { isLumoDesktop } from "./desktop-surface";
import { diagnostic } from "./diagnostics";
import { encodeSnapshot } from "./snapshot-encoding";
import { decodeWorkspaceSnapshot } from "./snapshot-decoding";
import { createSnapshotTransfer, type SnapshotReceipt } from "./snapshot-delta";
import type { StartupPreview } from "./types";
import { getLocale, t } from "./i18n";
export const desktop = isLumoDesktop();
const quietCommands = new Set([
  "client_log",
  "collect_client_logs",
  "plugin_surface_send",
  "plugin_surface_layout",
  "plugin_tool_pending",
  "notification_control_pending",
  "notification_control_status",
]);
// Keep slow calls and failures without logging another IPC for every fast background call.
const frequentCommands = new Set([
  "host_event_replay",
  "terminal_list",
  "project_git_branch",
  "editor_extensions_layout",
  "terminal_resize",
  "device_socket_send",
  "git_changes",
  "lumo_work_list",
]);
export async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (desktop) {
    const started = performance.now();
    try {
      const value =
        command === "load_state"
          ? await workspaceTransfer.load(() => loadWorkspaceSnapshot<T>(args))
          : command === "archive_transcript_message"
            ? await invoke<T>(command, await encodeSnapshot(args?.message))
            : command === "save_state"
              ? await workspaceTransfer.save(args?.snapshot)
              : command === "host_prepare_single_fast"
                ? await invoke<T>(command, await encodeSnapshot(args?.input))
                : await invoke<T>(command, args);
      const elapsed = performance.now() - started;
      if (
        !quietCommands.has(command) &&
        (!frequentCommands.has(command) || elapsed >= 250) &&
        !(command === "plugin_tool_runtime" && args?.action === "claim")
      )
        diagnostic("native_ok", command, elapsed);
      return value as T;
    } catch (error) {
      if (command !== "client_log")
        diagnostic("native_error", command, performance.now() - started);
      throw error;
    }
  }
  if (command === "load_state")
    return JSON.parse(localStorage.getItem("lumo-preview") || "null") as T;
  if (command === "save_state") {
    localStorage.setItem("lumo-preview", JSON.stringify(args?.snapshot));
    return undefined as T;
  }
  if (command === "detect_agents")
    return (args?.agents as { id: string }[]).map((a) => ({
      id: a.id,
      installed: false,
    })) as T;
  if (command === "library_directory") return "" as T;
  throw new Error(
    t(
      "请在 Lumo 桌面应用中使用此功能。浏览器预览不会执行本机命令。",
      "Open Lumo on your desktop to use this feature. Local commands are unavailable in the browser preview.",
    ),
  );
}

export function callWithProgress<T, Progress>(
  command: string,
  args: Record<string, unknown>,
  onProgress: (progress: Progress) => void,
): Promise<T> {
  return call<T>(command, desktop ? { ...args, onProgress: new Channel(onProgress) } : args);
}

function loadWorkspaceSnapshot<T>(args?: Record<string, unknown>): Promise<T> {
  const { onPreview, ...request } = args || {};
  const preview =
    typeof onPreview === "function"
      ? new Channel<StartupPreview>(onPreview as (preview: StartupPreview) => void)
      : undefined;
  return invoke<ArrayBuffer | number[]>("load_state_fast", {
    ...request,
    onPreview: preview,
    gzip: typeof DecompressionStream === "function",
  }).then(decodeWorkspaceSnapshot<T>);
}

const workspaceTransfer = createSnapshotTransfer(async (snapshot) => {
  const started = performance.now();
  const bytes = await encodeSnapshot(snapshot, true, ({ queueMs, copyMs, workerMs }) => {
    if (queueMs >= 250) diagnostic("native_ok", "snapshot_encode_queue", queueMs);
    if (copyMs >= 50) diagnostic("native_ok", "snapshot_encode_copy", copyMs);
    if (workerMs >= 250) diagnostic("native_ok", "snapshot_encode_worker", workerMs);
  });
  const encoded = performance.now();
  if (encoded - started >= 250) diagnostic("native_ok", "snapshot_save_encode", encoded - started);
  const receipt = await invoke<SnapshotReceipt>("save_state_fast", bytes);
  const elapsed = performance.now() - encoded;
  if (elapsed >= 250) diagnostic("native_ok", "snapshot_save_ipc", elapsed);
  return receipt;
});

export async function chooseDirectory(
  title = t("选择工作区", "Select a workspace"),
): Promise<string | null> {
  if (!desktop)
    throw new Error(t("请在桌面应用中选择本地目录", "Select a local folder in the desktop app."));
  return (await open({ title, directory: true, multiple: false })) as string | null;
}
export async function chooseFile(): Promise<string | null> {
  if (!desktop)
    throw new Error(t("请在桌面应用中选择本地文件", "Select a local file in the desktop app."));
  return (await open({
    title: t("选择任务文件", "Select a task file"),
    directory: false,
    multiple: false,
  })) as string | null;
}
export const uid = () => crypto.randomUUID();
export function errorText(error: unknown) {
  return error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : JSON.stringify(error);
}
export function formatTime(ms: number) {
  return new Date(ms).toLocaleTimeString(getLocale(), {
    hour: "2-digit",
    minute: "2-digit",
  });
}
