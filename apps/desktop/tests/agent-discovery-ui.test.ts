// @vitest-environment jsdom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Conversation } from "../src/components/Conversation";
import { UsageViewer } from "../src/components/UsageViewer";
import { setLanguagePreference } from "../src/lib/i18n";
import { useHub } from "../src/lib/store";
import * as voice from "../src/lib/voice";
import type { Detection, Session } from "../src/lib/types";

const probe = vi.hoisted(() => vi.fn<() => Promise<Detection[]>>());
vi.mock("../src/lib/bridge", async (original) => {
  const bridge = await original<typeof import("../src/lib/bridge")>();
  return {
    ...bridge,
    call: (command: string, args?: Record<string, unknown>) =>
      command === "detect_agents" ? probe() : bridge.call(command, args),
  };
});

const ready: Detection = { id: "codex", installed: true, readiness: "ready" };
const session: Session = {
  id: "discovery-test",
  name: "启动检测",
  workspaceId: "",
  agentId: "codex",
  profileId: "",
  roleIds: [],
  nativeIds: {},
  created: 1,
  mode: "single",
  status: "idle",
  messages: [],
};
const previous = useHub.getState();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

describe.each([
  {
    language: "zh-CN",
    agentPicker: "选择 Agent",
    usage: "用量统计",
    quotas: "各 Agent 订阅额度",
    pending: "正在检测 Agent",
    unavailable: "当前 Agent 不可用",
    missingCli: "未检测到 CLI",
    noAgent: "无可用 Agent",
    choose: "请选择 Agent",
    failed: "Agent 检测失败",
    retry: "重新检测 Agent",
    send: "发送任务",
    waitToSend: "正在检测 Agent，请稍后再发送",
    retryToSend: "Agent 检测失败，请重新检测",
    chooseToSend: "请选择 Agent",
    kept: "。文字已保留。",
  },
  {
    language: "en",
    agentPicker: "Choose an agent",
    usage: "Usage statistics",
    quotas: "Quotas for each Agent subscription.",
    pending: "Detecting agents",
    unavailable: "Current agent unavailable",
    missingCli: "CLI not detected",
    noAgent: "No agent available",
    choose: "Choose an agent",
    failed: "Agent detection failed",
    retry: "Recheck agents",
    send: "Send task",
    waitToSend: "Detecting agents. Try sending again shortly.",
    retryToSend: "Agent detection failed. Try again.",
    chooseToSend: "Choose an agent.",
    kept: " Your text was kept.",
  },
] as const)("Agent discovery ($language)", (copy) => {
  const selector = () =>
    container.querySelector<HTMLButtonElement>(`[aria-label="${copy.agentPicker}"]`)!;
  const usage = () => container.querySelector<HTMLButtonElement>(`[aria-label="${copy.usage}"]`)!;
  const quota = () => usage().getAttribute("aria-description");
  const accounts = () => document.querySelector(`[aria-label="${copy.quotas}"]`)?.textContent;
  const retry = (parent: ParentNode) =>
    parent.querySelector<HTMLButtonElement>(`[aria-label="${copy.retry}"]`);

  beforeEach(async () => {
    await setLanguagePreference(copy.language);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    probe.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    useHub.setState(previous, true);
    await setLanguagePreference("system");
    vi.unstubAllGlobals();
    container.remove();
  });

  async function render(current?: Session) {
    useHub.setState({
      activeSession: current?.id || "",
      sessions: current ? [current] : [],
      detecting: true,
      detections: [],
      detectionFailed: false,
    });
    await act(async () =>
      root.render(
        createElement(Fragment, null, createElement(Conversation), createElement(UsageViewer)),
      ),
    );
  }

  async function detect(result: Detection[] | Error) {
    if (result instanceof Error) probe.mockRejectedValueOnce(result);
    else probe.mockResolvedValueOnce(result);
    await act(async () => useHub.getState().detect());
  }

  test("reports pending Agent discovery before unavailable results", async () => {
    await render(session);
    expect(selector().textContent).toContain(copy.pending);
    expect(quota()).toContain(copy.pending);
    await act(async () => usage().click());
    expect(accounts()).toContain(copy.pending);
    await act(async () =>
      useHub.setState({ detecting: false, detections: [{ id: "codex", installed: false }] }),
    );
    expect(selector().textContent).toContain(copy.unavailable);
    expect(quota()).toContain(copy.missingCli);
    expect(accounts()).toContain(copy.missingCli);
    await act(async () => usage().click());
    await act(async () =>
      useHub.setState({
        sessions: [{ ...session, agentId: "" }],
        detecting: true,
        detections: [],
      }),
    );
    expect(selector().textContent).toContain(copy.pending);
    await act(async () => useHub.setState({ detecting: false }));
    expect(selector().textContent).toContain(copy.noAgent);
    await act(async () =>
      useHub.setState({
        sessions: [session],
        detecting: true,
        detections: [{ id: "codex", installed: true }],
      }),
    );
    expect(selector().textContent).toContain("Codex");
    expect(quota()).not.toContain(copy.pending);
    expect(quota()).not.toContain(copy.missingCli);
  });

  test("a blank workbench can suggest a ready Agent without creating a session", async () => {
    await render();
    expect(selector().textContent).toContain(copy.pending);
    await detect([ready]);
    expect(selector().textContent).toContain("Codex");
    expect(useHub.getState().sessions).toHaveLength(0);
  });

  test("an unbound session keeps manual selection when a ready Agent appears", async () => {
    await render({ ...session, agentId: "" });
    expect(selector().textContent).toContain(copy.pending);
    await detect([ready]);
    expect(selector().textContent).toContain(copy.choose);
    expect(selector().disabled).toBe(false);
    expect(useHub.getState().sessions[0].agentId).toBe("");
    await act(async () => useHub.setState({ detecting: true }));
    expect(selector().textContent).toContain(copy.choose);
  });

  test("the composer can retry discovery without binding an existing session", async () => {
    await render({ ...session, agentId: "" });
    await detect(new Error("offline"));
    expect(selector().textContent).toContain(copy.failed);
    probe.mockResolvedValueOnce([ready]);
    await act(async () => retry(container)!.click());
    expect(retry(container)).toBeNull();
    expect(selector().textContent).toContain(copy.choose);
    expect(useHub.getState().sessions[0].agentId).toBe("");
    await detect([]);
    expect(selector().textContent).toContain(copy.noAgent);
    await act(async () => useHub.setState({ detecting: true }));
    expect(selector().textContent).toContain(copy.pending);
  });

  test("a bound session waits for discovery and retains the last successful result on refresh failure", async () => {
    await render(session);
    expect(selector().textContent).toContain(copy.pending);
    expect(quota()).toContain(copy.pending);
    await act(async () => usage().click());
    expect(accounts()).toContain(copy.pending);
    await detect([ready]);
    expect(selector().textContent).toContain("Codex");
    await detect(new Error("rescan failed"));
    expect(useHub.getState().detections).toEqual([ready]);
    expect(selector().textContent).toContain("Codex");
    for (const label of [copy.missingCli, copy.pending, copy.failed]) {
      expect(quota()).not.toContain(label);
      expect(accounts()).not.toContain(label);
    }
    expect(retry(document)).toBeNull();
  });

  test("an initial failure offers retry without claiming that the CLI is missing", async () => {
    await render(session);
    await detect(new Error("probe failed"));
    expect(selector().textContent).toContain(copy.failed);
    expect(quota()).toContain(copy.failed);
    await act(async () => usage().click());
    expect(accounts()).toContain(copy.failed);
    expect(accounts()).not.toContain(copy.missingCli);
    probe.mockResolvedValueOnce([ready]);
    await act(async () => retry(document.querySelector(".usage-overview-actions")!)!.click());
    expect(probe).toHaveBeenCalledTimes(2);
    expect(selector().textContent).toContain("Codex");
    expect(quota()).not.toContain(copy.missingCli);
    expect(quota()).not.toContain(copy.failed);
    expect(retry(document)).toBeNull();
  });

  test("only a successful negative detection reports a missing CLI", async () => {
    await render(session);
    await detect([{ id: "codex", installed: false }]);
    expect(selector().textContent).toContain(copy.unavailable);
    expect(quota()).toContain(copy.missingCli);
    await act(async () => usage().click());
    expect(accounts()).toContain(copy.missingCli);
    expect(retry(document)).toBeNull();
    await detect(new Error("rescan failed"));
    expect(quota()).toContain(copy.missingCli);
  });

  test("text and voice keep an unbound draft through discovery, failure and manual selection", async () => {
    const registration = vi.spyOn(voice, "registerVoiceComposer");
    const send = vi.fn<typeof previous.send>();
    try {
      useHub.setState({ send });
      await render({ ...session, agentId: "" });
      const composer = registration.mock.calls.at(-1)![1];
      const transcript = "保留这一段语音";
      await act(async () => composer.write(transcript));
      async function checkDraft(message: string) {
        const submit = container.querySelector<HTMLButtonElement>(`[aria-label="${copy.send}"]`)!;
        expect(submit.disabled).toBe(false);
        await act(async () => submit.click());
        expect(useHub.getState().notice).toBe(message);
        await expect(composer.submit(transcript)).rejects.toThrow(message + copy.kept);
        expect(composer.read()).toBe(transcript);
        expect(send).not.toHaveBeenCalled();
        expect(useHub.getState().sessions[0].agentId).toBe("");
      }
      await checkDraft(copy.waitToSend);
      await detect(new Error("offline"));
      await checkDraft(copy.retryToSend);
      await detect([ready]);
      await checkDraft(copy.chooseToSend);
    } finally {
      registration.mockRestore();
    }
  });

  test("voice can submit once after a successful retry for a bound session", async () => {
    const registration = vi.spyOn(voice, "registerVoiceComposer");
    const send = vi
      .fn<typeof previous.send>()
      .mockImplementation(async (_text, _files, options) => {
        options?.onAccepted?.();
      });
    try {
      useHub.setState({ send });
      await render(session);
      const composer = registration.mock.calls.at(-1)![1];
      const transcript = "Voice draft after retry";
      await act(async () => composer.write(transcript));
      await detect(new Error("offline"));
      probe.mockResolvedValueOnce([ready]);
      await act(async () => retry(container)!.click());
      expect(composer.read()).toBe(transcript);
      await act(async () => composer.submit(transcript));
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0]).toBe(transcript);
      expect(composer.read()).toBe("");
    } finally {
      registration.mockRestore();
    }
  });
});
