import { Select } from "@lumo/ui/select";
import { Button as UiButton, Checkbox, MessageFeedback } from "@lumo/ui";
import { queryString } from "./SandboxAdapter";
import { parseAsString, useQueryStates } from "nuqs";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
/** Lumo additions expose the CLI's privacy/export controls inside the plugin. */
export function LumoControls({ base }: { base: string }) {
  const [config, setConfig] = useState<{
      pathMode: string;
      titles: boolean;
      source?: string;
      scanning?: boolean;
      error?: string;
    }>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const client = useQueryClient();
  const [, navigate] = useQueryStates({
    session: parseAsString,
    at: parseAsString,
  });
  const managed = "lumo" in window;
  useEffect(() => {
    if (!managed) return;
    const controller = new AbortController();
    void fetch(`${base}/api/lumo/config`, { signal: controller.signal })
      .then(async (response) => {
        const value = await response.json();
        if (!response.ok) throw new Error(value.error || "Could not load scan settings");
        setConfig(value);
        if (
          (value.source || "lumo") === "lumo" &&
          !new URLSearchParams(managed ? queryString() : window.location.search)
            .get("session")
            ?.startsWith("lumo:")
        )
          void navigate({ session: null, at: null });
        window.parent.postMessage({ lumoRuntime: { ready: true } }, "*");
      })
      .catch((e) => {
        if (e.name !== "AbortError") setError(e.message || String(e));
      });
    return () => controller.abort();
  }, [base, managed]);
  if (!managed) return null;
  const save = async (patch: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      const r = await fetch(`${base}/api/lumo/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!r.ok) throw new Error("Could not update scan settings");
      setConfig(await r.json());
      if ("source" in patch) await navigate({ session: null, at: null });
      await client.invalidateQueries();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const download = async (format: string) => {
    const id = new URLSearchParams(managed ? queryString() : window.location.search).get("session");
    if (!id) {
      setError("Select a session to export first.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await fetch(`${base}/api/lumo/export?${new URLSearchParams({ id, format })}`);
      if (!r.ok) throw new Error((await r.json()).error || "Export failed");
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = `agentplay-session.json${format === "gzip" ? ".gz" : ""}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="lumo-analysis-controls flex flex-wrap items-center gap-3 border-b border-ds-border-subtlest px-4 py-2 text-xs"
      aria-label="Lumo execution analysis controls"
    >
      <label className="inline-flex items-center gap-2">
        Session source
        <Select
          label="Session source"
          disabled={!config || busy}
          value={config?.source || "lumo"}
          onValueChange={(source) => void save({ source })}
          options={[
            { value: "lumo", label: "Lumo sessions" },
            { value: "cli", label: "Agent tool history" },
            { value: "all", label: "All sources" },
          ]}
        />
      </label>
      <label className="inline-flex items-center gap-2">
        Path privacy
        <Select
          label="Path privacy"
          disabled={!config || busy}
          value={config?.pathMode || "relative"}
          onValueChange={(pathMode) => void save({ pathMode })}
          options={[
            { value: "relative", label: "Relative paths" },
            { value: "dirs_only", label: "Hide file names" },
            { value: "hashed", label: "Hashed paths" },
          ]}
        />
      </label>
      <label className="inline-flex items-center gap-2">
        <Checkbox
          disabled={!config || busy}
          checked={config?.titles ?? true}
          onChange={(e) => void save({ titles: e.target.checked })}
        />
        Show past session titles
      </label>
      <UiButton className="secondary" disabled={!config || busy} onClick={() => void save({})}>
        Scan again
      </UiButton>
      <UiButton
        className="secondary"
        disabled={!config || busy}
        onClick={() => void download("json")}
      >
        Export JSON
      </UiButton>
      <UiButton
        className="secondary"
        disabled={!config || busy}
        onClick={() => void download("gzip")}
      >
        Export gzip
      </UiButton>
      <span className="text-ds-text-subtler">
        Unreported usage stays unknown. Costs show the reported total.
      </span>
      {(error || config?.error) && (
        <MessageFeedback>{error || `History scan issue: ${config?.error}`}</MessageFeedback>
      )}
    </div>
  );
}
