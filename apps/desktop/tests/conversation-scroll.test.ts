// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import {
  createConversationScroll,
  preserveConversationScroll,
  reconcileConversationScroll,
} from "@lumo/ui/conversation-scroll";

it("restores the row inside the viewport when another pane has the same message ID", () => {
  vi.stubGlobal("CSS", { escape: (id: string) => id });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const otherRow = document.createElement("article");
  otherRow.id = "message-shared";
  const viewport = document.createElement("div");
  const content = viewport.appendChild(document.createElement("div"));
  Object.defineProperties(viewport, {
    clientWidth: { value: 500 },
    clientHeight: { value: 300 },
    scrollHeight: { value: 1000 },
  });
  document.body.append(otherRow, viewport);
  const scroll = createConversationScroll(viewport, content);
  try {
    viewport.scrollTop = 240;
    preserveConversationScroll(viewport, { id: otherRow.id, offset: 20 });
    const mounted = content.appendChild(document.createElement("article"));
    mounted.id = otherRow.id;
    mounted.getBoundingClientRect = () => new DOMRect(0, 420 - viewport.scrollTop, 500, 100);
    reconcileConversationScroll(viewport);
    expect(viewport.scrollTop).toBe(400);
    expect(mounted.getBoundingClientRect().top).toBe(20);
  } finally {
    scroll.destroy();
    viewport.remove();
    otherRow.remove();
    vi.unstubAllGlobals();
  }
});

it("follows the latest message through layout changes and delayed scroll events", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const viewport = document.createElement("div");
  const content = viewport.appendChild(document.createElement("div"));
  let height = 1000;
  Object.defineProperties(viewport, {
    clientWidth: { value: 500 },
    clientHeight: { value: 300 },
    scrollHeight: { get: () => height },
  });
  const onChange = vi.fn();
  const scroll = createConversationScroll(viewport, content, { onChange });
  try {
    expect(viewport.scrollTop).toBe(700);

    // The history grows while WebKit still reports an earlier scroll offset.
    height = 1400;
    viewport.scrollTop = 650;
    reconcileConversationScroll(viewport);
    expect(viewport.scrollTop).toBe(1100);
    viewport.scrollTop = 700;
    viewport.dispatchEvent(new Event("scroll"));
    expect(viewport.scrollTop).toBe(1100);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ follow: true }));

    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -80 }));
    viewport.scrollTop = 1020;
    viewport.dispatchEvent(new Event("scroll"));
    height = 1600;
    reconcileConversationScroll(viewport);
    expect(viewport.scrollTop).toBe(1020);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ follow: false }));

    scroll.bottom();
    expect(viewport.scrollTop).toBe(1300);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ follow: true }));
  } finally {
    scroll.destroy();
    vi.unstubAllGlobals();
  }
});
