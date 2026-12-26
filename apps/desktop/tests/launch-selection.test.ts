import { afterEach, describe, expect, it, vi } from "vitest";
import { rememberAgentSelection } from "../src/lib/agent-selection";
import {
  applyLaunchModelPatch,
  inspectLaunchSelection,
  recommendedLaunchSelection,
} from "../src/lib/launch-selection";
import { setLanguagePreference } from "../src/lib/i18n";
import type { Agent, Detection, Profile, ProviderInstance } from "../src/lib/types";
import type { Hub } from "../src/lib/hub-types";
import { sessionActions } from "../src/lib/hub-sessions";

const agents = [
  { id: "codex", name: "Codex", protocol: "codex", command: "codex" },
  { id: "claude", name: "Claude Code", protocol: "claude", command: "claude" },
  { id: "cursor", name: "Cursor", protocol: "acp", command: "cursor-agent" },
] as Agent[];
const profile = {
  id: "company",
  name: "公司模型",
  protocol: "auto",
  baseUrl: "https://models.example.test/v1",
  model: "example",
  hasKey: true,
} as Profile;
function state(detections: Detection[], profiles: Profile[] = []) {
  return { agents, detections, profiles, providerInstances: [] as ProviderInstance[] };
}
const detected = (id: string, readiness: Detection["readiness"]): Detection => ({
  id,
  installed: true,
  readiness,
});
afterEach(() => vi.unstubAllGlobals());

describe("new user launch selection", () => {
  it("keeps session-only fields out of onboarding when a native model changes", () => {
    const choice = { agentId: "codex", profileId: "", providerInstanceId: "work" };
    const next = applyLaunchModelPatch(
      { ...choice, nativeModel: "old", reasoningEffort: "high" },
      { profileId: "", nativeModel: "new", nativeIds: {}, reasoningEffort: undefined },
    );
    expect(next).toStrictEqual({ ...choice, nativeModel: "new", reasoningEffort: undefined });
    expect(applyLaunchModelPatch(next, { reasoningEffort: "low" })).toStrictEqual({
      ...next,
      reasoningEffort: "low",
    });
    expect(applyLaunchModelPatch(next, { nativeModel: undefined, nativeIds: {} })).toStrictEqual({
      ...choice,
      nativeModel: undefined,
      reasoningEffort: undefined,
    });
  });

  it("keeps the explicitly selected native account when login expires despite a saved API profile", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    rememberAgentSelection({ agentId: "codex", profileId: "", nativeModel: "chosen-model" });
    const hub = {
      ...state([detected("codex", "login_required"), detected("claude", "ready")], [profile]),
      sessions: [],
      workspaces: [],
      update(patch: Partial<Hub>) {
        Object.assign(this, patch);
      },
    } as unknown as Hub;
    const actions = sessionActions(
      () => hub,
      () => {},
    );
    expect(actions.newSession()).toMatchObject({
      agentId: "codex",
      profileId: "",
      nativeModel: "chosen-model",
    });
    expect(inspectLaunchSelection(hub, hub.sessions[0]).state).toBe("login");
  });
  it("leaves a normal session unbound rather than silently choosing an unselected API profile", () => {
    const hub = {
      ...state([detected("codex", "login_required")], [profile]),
      sessions: [],
      workspaces: [],
      update(patch: Partial<Hub>) {
        Object.assign(this, patch);
      },
    } as unknown as Hub;
    expect(
      sessionActions(
        () => hub,
        () => {},
      ).newSession(),
    ).toMatchObject({ agentId: "", profileId: "" });
  });
  it("applies readiness when creating a normal session and leaves an unconfigured session unbound", () => {
    const hub = {
      ...state([detected("codex", "login_required"), detected("claude", "ready")]),
      sessions: [],
      workspaces: [],
      update(patch: Partial<Hub>) {
        Object.assign(this, patch);
      },
    } as unknown as Hub;
    const actions = sessionActions(
      () => hub,
      () => {},
    );
    expect(actions.newSession()?.agentId).toBe("claude");
    hub.detections = [];
    expect(actions.newSession()?.agentId).toBe("");
    expect(actions.newSession("single", "", { kind: "lumo" })?.agentId).toBe("codex");
  });
  it("prefers a connected Agent over the first installed CLI that needs login", () => {
    const s = state([detected("codex", "login_required"), detected("claude", "ready")]);
    expect(recommendedLaunchSelection(s)?.agentId).toBe("claude");
  });
  it("keeps an explicit launch combination and rejects it if its model configuration disappeared", () => {
    const hub = {
      ...state([detected("codex", "ready"), detected("claude", "login_required")], [profile]),
      sessions: [],
      workspaces: [],
      update(patch: Partial<Hub>) {
        Object.assign(this, patch);
      },
    } as unknown as Hub;
    const actions = sessionActions(
      () => hub,
      () => {},
    );
    const selection = { agentId: "claude", profileId: "company" };
    expect(actions.newSession("single", "", { selection })).toMatchObject(selection);
    hub.profiles = [];
    expect(() => actions.newSession("single", "", { selection })).toThrow("补齐自定义模型");
    expect(hub.sessions).toHaveLength(1);
  });
  it("does not invent an executable or select a CLI whose runtime is broken", () => {
    expect(recommendedLaunchSelection(state([]))).toBeUndefined();
    expect(
      recommendedLaunchSelection(state([detected("codex", "unavailable")], [profile])),
    ).toBeUndefined();
  });
  it("can use a compatible API configuration without requiring native login", () => {
    const s = state([detected("claude", "login_required")], [profile]);
    expect(recommendedLaunchSelection(s)).toMatchObject({
      agentId: "claude",
      profileId: "company",
    });
    expect(inspectLaunchSelection(s, { agentId: "claude", profileId: "company" }).state).toBe(
      "unverified",
    );
  });
  it("shows connection requirements in the manually selected app language", async () => {
    vi.stubGlobal("localStorage", { setItem() {} });
    await setLanguagePreference("en");
    try {
      const s = state([detected("codex", "login_required"), detected("claude", "ready")]);
      expect(inspectLaunchSelection(s, { agentId: "codex", profileId: "" }).reason).toBe(
        "Sign in to the selected agent.",
      );
      s.detections[0].detail = "尚未登录。";
      expect(inspectLaunchSelection(s, { agentId: "codex", profileId: "" })).toEqual({
        state: "login",
        reason: "You’re not signed in.",
      });
      expect(inspectLaunchSelection(s, { agentId: "claude", profileId: "deleted" }).reason).toBe(
        "Enter the base URL, model ID, and API key for the custom model.",
      );
    } finally {
      await setLanguagePreference("system");
    }
  });
  it("keeps unknown CLI auth usable without claiming it has completed a task", () => {
    const s = state([detected("cursor", "unknown")]);
    expect(recommendedLaunchSelection(s)?.agentId).toBe("cursor");
    expect(inspectLaunchSelection(s, { agentId: "cursor", profileId: "" }).state).toBe(
      "unverified",
    );
  });
  it("explains an incompatible or incomplete custom configuration instead of switching models", () => {
    const s = state([detected("cursor", "ready"), detected("claude", "ready")], [profile]);
    expect(inspectLaunchSelection(s, { agentId: "cursor", profileId: "company" }).state).toBe(
      "configure",
    );
    expect(inspectLaunchSelection(s, { agentId: "claude", profileId: "deleted" }).state).toBe(
      "configure",
    );
    expect(
      inspectLaunchSelection(
        { ...s, profiles: [{ ...profile, hasKey: false }] },
        { agentId: "claude", profileId: "company" },
      ).state,
    ).toBe("configure");
  });
  it("never applies the default account's positive auth result to an independent account", () => {
    const s = {
      ...state([detected("claude", "ready")]),
      providerInstances: [{ id: "other", agentId: "claude", name: "Other", createdAt: 1 }],
    };
    const choice = { agentId: "claude", profileId: "", providerInstanceId: "other" };
    expect(inspectLaunchSelection(s, choice).state).toBe("unverified");
    expect(inspectLaunchSelection(s, choice, detected("claude", "login_required")).state).toBe(
      "login",
    );
    expect(inspectLaunchSelection(s, { ...choice, providerInstanceId: "deleted" }).state).toBe(
      "configure",
    );
  });
  it("reuses an explicit valid model choice when proposing defaults", () => {
    const s = state([detected("claude", "ready")], [profile]);
    expect(
      recommendedLaunchSelection(s, { claude: { profileId: "company", nativeModel: undefined } }),
    ).toMatchObject({ agentId: "claude", profileId: "company" });
  });
  it("keeps the user's last compatible choice ahead of another Agent's native login", () => {
    const s = state([detected("codex", "ready"), detected("claude", "login_required")], [profile]);
    expect(
      recommendedLaunchSelection(s, {}, { agentId: "claude", profileId: "company" }),
    ).toMatchObject({ agentId: "claude", profileId: "company" });
  });
});
