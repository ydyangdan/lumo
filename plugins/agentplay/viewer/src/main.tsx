import { installViewerLocale } from "./locales/presentation";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NuqsAdapter as BrowserAdapter } from "nuqs/adapters/react";
import { SandboxAdapter } from "./app/SandboxAdapter";
import { SessionExplorerError } from "./data/errors";
const NuqsAdapter = "lumo" in window ? SandboxAdapter : BrowserAdapter;
import { App } from "./App";
import "./styles/index.less";

// Lumo's parent frame owns the app theme. The child has a distinct origin;
// only the actual parent may supply presentation state, never executable data.
window.addEventListener("message", (event) => {
  const theme = event.data?.scheme || event.data?.lumoTheme;
  if (event.source !== window.parent || !["light", "dark"].includes(theme)) return;
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.dataset.theme = theme;
});

installViewerLocale();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: (count, error) =>
        count < 3 &&
        !(error instanceof SessionExplorerError && error.code === "analysis_engine_unavailable"),
    },
  },
});
window.addEventListener("lumo:analysis-progress", () => {
  void queryClient.invalidateQueries({
    predicate: (query) =>
      [
        "sessionExplorerStatus",
        "sessionExplorerSessions",
        "sessionExplorerMapBatch",
        "insightsStats",
      ].includes(String(query.queryKey[0])),
  });
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <NuqsAdapter>
        <App />
      </NuqsAdapter>
    </QueryClientProvider>
  </StrictMode>,
);

import "@lumo/ui/style.less";
