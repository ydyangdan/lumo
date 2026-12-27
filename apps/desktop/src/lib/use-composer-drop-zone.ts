import { useEffect, useRef, useState, type RefObject, type DragEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { desktop, errorText } from "./bridge";
import { diagnostic } from "./diagnostics";

/** One drop path for local and remote conversations, including native WebView events. */
export function useComposerDropZone(
  surface: RefObject<HTMLElement | null>,
  options: {
    onFiles: (files: (File | string)[]) => void;
    onError: (message: string) => void;
    onFocus?: () => void;
    enabled?: boolean;
  },
) {
  const current = useRef(options);
  current.current = options;
  const [dragging, setDragging] = useState(false);
  const ownsTarget = (target: EventTarget | null) => {
    if (!(target instanceof Element) || !surface.current?.contains(target)) return false;
    const edit = target.closest("[data-message-edit-drop]");
    return !edit || edit === surface.current;
  };
  const acceptFileDrag = (event: DragEvent<HTMLElement>) => {
    if (
      current.current.enabled === false ||
      !ownsTarget(event.target) ||
      !event.dataTransfer.types.includes("Files")
    )
      return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDragging(true);
  };
  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let cleanups: (() => void)[] = [];
    let lastDrop = "";
    let hasFiles = false;
    let wasInside = false;
    const handle = ({ payload }: { payload: DragDropEvent }) => {
      if (disposed) return;
      if (payload.type === "leave") {
        hasFiles = wasInside = false;
        setDragging(false);
        return;
      }
      if (payload.type === "enter") {
        // Both native listeners can deliver the same drop. A new drag can carry
        // the same files, even when it starts immediately after the previous drop.
        lastDrop = "";
        hasFiles = payload.paths.length > 0;
      }
      const point = payload.position;
      // WKWebView reports AppKit points. Other Wry backends report physical pixels.
      const scale = /Mac/i.test(navigator.platform) ? 1 : window.devicePixelRatio;
      const inside =
        current.current.enabled !== false &&
        ownsTarget(document.elementFromPoint(point.x / scale, point.y / scale));
      if (payload.type !== "drop") {
        wasInside = hasFiles && inside;
        if (hasFiles) setDragging(wasInside);
        return;
      }
      setDragging(false);
      if (wasInside && (!inside || !payload.paths.length))
        diagnostic("native_error", "composer_file_drop_rejected");
      hasFiles = wasInside = false;
      if (!inside || !payload.paths.length) return;
      const signature = payload.paths.join("\u001f");
      if (lastDrop === signature) return;
      lastDrop = signature;
      diagnostic("native_ok", "composer_file_drop");
      current.current.onFiles(payload.paths);
      current.current.onFocus?.();
    };
    void Promise.allSettled([
      getCurrentWindow().onDragDropEvent(handle),
      getCurrentWebview().onDragDropEvent(handle),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === "fulfilled") {
          if (disposed) result.value();
          else cleanups.push(result.value);
        } else if (!disposed)
          current.current.onError(`无法监听文件拖入：${errorText(result.reason)}`);
      }
    });
    return () => {
      disposed = true;
      cleanups.forEach((cleanup) => cleanup());
      cleanups = [];
    };
  }, [surface]);
  return {
    dragging,
    onDragEnterCapture: acceptFileDrag,
    onDragOverCapture: acceptFileDrag,
    onDragLeaveCapture: (event: DragEvent<HTMLElement>) => {
      // WebKit can omit relatedTarget when crossing controls during a file drag.
      const next = event.relatedTarget ?? document.elementFromPoint(event.clientX, event.clientY);
      if (!ownsTarget(next)) setDragging(false);
    },
    onDropCapture: (event: DragEvent<HTMLElement>) => {
      if (!ownsTarget(event.target)) return;
      setDragging(false);
      const files = [...event.dataTransfer.files];
      if (!files.length || current.current.enabled === false) return;
      event.preventDefault();
      event.stopPropagation();
      current.current.onFiles(files);
      current.current.onFocus?.();
    },
  };
}
