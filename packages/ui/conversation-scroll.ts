export type ConversationScrollPosition = {
  y: number;
  height: number;
  follow: boolean;
  anchorId?: string;
  anchorOffset?: number;
};
type Anchor = { element?: HTMLElement; id: string; offset: number; fallback?: Anchor };
type LayoutAnchor = { id: string; offset: number } | "bottom";
const controllers = new WeakMap<
  HTMLElement,
  { reconcile: () => void; preserve: (anchor: LayoutAnchor) => void; following: () => boolean }
>();

/** Virtual history commits restore the viewport in the same layout phase. */
export function reconcileConversationScroll(viewport: HTMLElement) {
  controllers.get(viewport)?.reconcile();
}
export function preserveConversationScroll(viewport: HTMLElement, anchor: LayoutAnchor) {
  controllers.get(viewport)?.preserve(anchor);
}
export function isFollowingConversation(viewport: HTMLElement) {
  return controllers.get(viewport)?.following();
}

/** Layout changes preserve reader intent. Only scrolling changes follow mode. */
export function createConversationScroll(
  viewport: HTMLElement,
  content: HTMLElement,
  options: {
    rowSelector?: string;
    readingSelector?: string;
    initial?: ConversationScrollPosition;
    onChange?: (position: ConversationScrollPosition) => void;
  } = {},
) {
  let follow = options.initial?.follow ?? true;
  let anchor: Anchor | undefined;
  let y = options.initial?.y ?? viewport.scrollTop;
  let height = viewport.scrollHeight;
  let width = viewport.clientWidth;
  let viewportHeight = viewport.clientHeight;
  let hidden = !width || !viewportHeight;
  let bottomFrame = 0;
  let touch: Touch | undefined;
  const rows = () => content.querySelectorAll<HTMLElement>(options.rowSelector || ".message");
  const endOffset = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  // Safari reports offsets outside the scroll range during rubber-band scrolling.
  const readOffset = (end: number) => Math.max(0, Math.min(viewport.scrollTop, end));
  const publish = () =>
    options.onChange?.({ y, height, follow, anchorId: anchor?.id, anchorOffset: anchor?.offset });
  const firstBelow = (items: NodeListOf<HTMLElement>, top: number) => {
    let low = 0,
      high = items.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (items[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
      else high = mid;
    }
    return items[low] as HTMLElement | undefined;
  };
  const readingAnchor = (row: Anchor, top: number): Anchor => {
    if (!row.element || row.offset > 0 || !options.readingSelector) return row;
    const part = firstBelow(
      row.element.querySelectorAll<HTMLElement>(options.readingSelector),
      top,
    );
    if (!part) return row;
    const offset = part.getBoundingClientRect().top - top;
    return offset <= 12 ? { element: part, id: part.id, offset, fallback: row } : row;
  };
  const remember = () => {
    anchor = undefined;
    if (follow) return;
    const top = viewport.getBoundingClientRect().top;
    const element = firstBelow(rows(), top);
    if (element)
      anchor = readingAnchor(
        { element, id: element.id, offset: element.getBoundingClientRect().top - top },
        top,
      );
  };
  const findAnchor = (id: string) => content.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
  const anchorElement = (saved?: Anchor) => {
    if (saved?.element && content.contains(saved.element)) return saved.element;
    return saved?.id ? findAnchor(saved.id) : undefined;
  };
  const write = (next: number) => {
    viewport.scrollTop = Math.max(0, next);
    y = viewport.scrollTop;
  };
  const readScroll = (end: number) => {
    const next = readOffset(end);
    const movement = next - y;
    if (Math.abs(movement) <= 0.5) return 0;
    follow = movement > 0 && end - next <= 2;
    y = next;
    return movement;
  };
  const reconcile = () => {
    if (!viewport.clientWidth || !viewport.clientHeight) {
      hidden = true;
      return;
    }
    const restoring = hidden;
    hidden = false;
    // WebKit can change scrollTop while a tab has no layout. Its first visible
    // layout restores the saved reading position instead of adopting that move.
    const end = endOffset();
    const clamped = y > end && Math.abs(viewport.scrollTop - end) < 1;
    // While reading history, a layout update can precede the scroll event.
    // Apply that movement to the old anchor before choosing the next row.
    const movement = !follow && !restoring && !clamped ? readScroll(end) : 0;
    if (follow) {
      if (Math.abs(viewport.scrollTop - end) > 0.5) {
        write(end);
        // WebKit can report a previous offset while its scrolling layer
        // catches up to a layout change or an explicit jump to the bottom.
        if (bottomFrame) cancelAnimationFrame(bottomFrame);
        bottomFrame = requestAnimationFrame(() => {
          bottomFrame = requestAnimationFrame(() => {
            bottomFrame = 0;
            if (follow) reconcile();
          });
        });
      }
    } else {
      let element = anchorElement(anchor);
      if (!element && anchor?.fallback) {
        anchor = anchor.fallback;
        element = anchorElement(anchor);
      }
      if (element && anchor) {
        const bounds = element.getBoundingClientRect();
        // A parsed message or collapsed trace can become shorter than the
        // saved position inside it. Keep the reader in that message instead
        // of restoring an offset beyond its end into a virtual spacer.
        if (anchor.offset < 0 && bounds.height + anchor.offset <= 0)
          anchor.offset = -Math.max(0, bounds.height - viewport.clientHeight);
        const delta = bounds.top - viewport.getBoundingClientRect().top - anchor.offset + movement;
        if (Math.abs(delta) > 0.5) write(viewport.scrollTop + delta);
      } else if (Math.abs(viewport.scrollTop - y) > 0.5) write(y);
    }
    height = viewport.scrollHeight;
    width = viewport.clientWidth;
    viewportHeight = viewport.clientHeight;
    y = readOffset(end);
    if (movement) remember();
    publish();
  };
  const geometryChanged = () =>
    height !== viewport.scrollHeight ||
    width !== viewport.clientWidth ||
    viewportHeight !== viewport.clientHeight;
  const scroll = () => {
    if (!viewport.clientHeight || !viewport.clientWidth) {
      hidden = true;
      return;
    }
    if (hidden || geometryChanged() || (follow && bottomFrame)) {
      reconcile();
      return;
    }
    // Restoring an anchor emits a scroll event too. Re-selecting the first
    // visible row here can lose the original row when a wider layout makes
    // it shorter than its saved negative offset.
    if (readScroll(endOffset())) {
      remember();
      publish();
    }
  };
  const pause = () => {
    if (!follow) return;
    follow = false;
    y = readOffset(endOffset());
    remember();
    publish();
  };
  const wheel = (event: WheelEvent) => {
    if (event.deltaY < 0 && viewport.scrollTop > 0) pause();
  };
  const touchStart = (event: TouchEvent) => {
    touch = event.touches[0];
  };
  const touchMove = (event: TouchEvent) => {
    const next = event.touches[0];
    if (
      touch &&
      next &&
      next.clientY - touch.clientY > Math.abs(next.clientX - touch.clientX) &&
      viewport.scrollTop > 0
    )
      pause();
    touch = next;
  };
  const keyboard = (event: KeyboardEvent) => {
    if ((event.target as HTMLElement)?.closest("input,textarea,[contenteditable=true]")) return;
    if (["ArrowUp", "PageUp", "Home"].includes(event.key) && viewport.scrollTop > 0) pause();
  };
  const resize = new ResizeObserver(reconcile);
  resize.observe(viewport);
  resize.observe(content);
  const mutations = new MutationObserver(reconcile);
  mutations.observe(content, { childList: true, characterData: true, subtree: true });
  // Update scroll intent before virtual history reads it at the same target.
  viewport.addEventListener("scroll", scroll, { capture: true, passive: true });
  viewport.addEventListener("wheel", wheel, { passive: true });
  viewport.addEventListener("touchstart", touchStart, { passive: true });
  viewport.addEventListener("touchmove", touchMove, { passive: true });
  viewport.addEventListener("keydown", keyboard);
  controllers.set(viewport, {
    reconcile,
    following: () => follow,
    preserve(next) {
      y = viewport.scrollTop;
      follow = next === "bottom";
      if (next === "bottom") {
        anchor = undefined;
        return;
      }
      const element = findAnchor(next.id) || undefined;
      const top = viewport.getBoundingClientRect().top;
      // Estimated rows may have no measured position before a window commit.
      const row = { ...next, element };
      anchor =
        element && Math.abs(element.getBoundingClientRect().top - top - next.offset) < 1
          ? readingAnchor(row, top)
          : row;
    },
  });
  if (!follow) {
    const element = options.initial?.anchorId ? findAnchor(options.initial.anchorId) : null;
    if (element) anchor = { element, id: element.id, offset: options.initial?.anchorOffset || 0 };
    else {
      write(y);
      remember();
    }
  }
  // The saved position is a restoration target, not a scroll the reader made
  // in this newly mounted viewport.
  y = viewport.scrollTop;
  reconcile();
  return {
    reconcile,
    capture: remember,
    pause,
    bottom() {
      follow = true;
      anchor = undefined;
      // The reader may have moved since the last scroll event. This command
      // supersedes that movement and keeps following appends during loading.
      y = readOffset(endOffset());
      reconcile();
    },
    focus(element: HTMLElement) {
      follow = false;
      element.scrollIntoView({ block: "center" });
      y = viewport.scrollTop;
      follow = endOffset() - y <= 2;
      remember();
      publish();
    },
    destroy() {
      controllers.delete(viewport);
      if (bottomFrame) cancelAnimationFrame(bottomFrame);
      resize.disconnect();
      mutations.disconnect();
      viewport.removeEventListener("scroll", scroll, true);
      viewport.removeEventListener("wheel", wheel);
      viewport.removeEventListener("touchstart", touchStart);
      viewport.removeEventListener("touchmove", touchMove);
      viewport.removeEventListener("keydown", keyboard);
    },
  };
}
