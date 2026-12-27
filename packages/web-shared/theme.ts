import { useSyncExternalStore } from "react";

export const themeStorageKey = "lumo.web.appearance";
export const themePreferences = ["system", "light", "dark"] as const;
export type ThemePreference = (typeof themePreferences)[number];
type ResolvedTheme = Exclude<ThemePreference, "system">;

const system = window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function readPreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(themeStorageKey);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // Appearance can still be changed for the current page.
  }
  return "system";
}

let preference = readPreference();
let resolved: ResolvedTheme;
function applyTheme() {
  resolved = preference === "system" ? (system.matches ? "dark" : "light") : preference;
  document.documentElement.dataset.theme = resolved;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useThemePreference() {
  return useSyncExternalStore(subscribe, () => preference);
}

export function useResolvedTheme() {
  return useSyncExternalStore(subscribe, () => resolved);
}

export function setThemePreference(next: ThemePreference) {
  preference = next;
  try {
    localStorage.setItem(themeStorageKey, next);
  } catch {
    // Keep the in-memory preference for this session.
  }
  applyTheme();
}

applyTheme();
system.addEventListener("change", applyTheme);
window.addEventListener("storage", (event) => {
  if (event.key !== themeStorageKey && event.key !== null) return;
  preference = readPreference();
  applyTheme();
});
