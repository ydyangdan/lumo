import { useSyncExternalStore } from "react";

import {
  createLocaleStore,
  getBrowserLanguage,
  translate,
  parseLanguagePreference,
  type LanguagePreference,
} from "@lumo/i18n";

const storageKey = "lumo.website.language";
const language = createLocaleStore({
  readPreference: () => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  },
  writePreference: (preference) => {
    try {
      localStorage.setItem(storageKey, preference);
    } catch {
      // An in-page selection still works when persistent storage is disabled.
    }
  },
  getSystemLanguage: getBrowserLanguage,
});

export function useWebsiteLanguage() {
  const locale = useSyncExternalStore(language.subscribe, language.getLocale);
  return {
    locale,
    t: (chinese: string, english: string) => translate(locale, chinese, english),
  };
}

export function useWebsiteLanguagePreference() {
  return useSyncExternalStore(language.subscribe, language.getPreference);
}

export function setWebsiteLanguagePreference(preference: LanguagePreference) {
  language.setPreference(preference);
}

export function watchWebsiteLanguage() {
  const updateDocument = () => {
    document.documentElement.lang = language.getLocale();
  };
  updateDocument();
  language.subscribe(updateDocument);
  window.addEventListener("storage", (event) => {
    if (event.key === storageKey || event.key === null)
      language.setPreference(parseLanguagePreference(event.newValue));
  });
  window.addEventListener("languagechange", language.refreshSystemLanguage);
}

export const getWebsiteLocale = language.getLocale;
