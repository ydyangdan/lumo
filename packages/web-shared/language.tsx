import { Globe } from "lucide-react";
import { Select } from "./primitives";
import type { LanguagePreference } from "@lumo/i18n";
import {
  setWebsiteLanguagePreference,
  useWebsiteLanguage,
  useWebsiteLanguagePreference,
} from "./locale";
export * from "./locale";

export function LanguageSelect() {
  const { t } = useWebsiteLanguage();
  const preference = useWebsiteLanguagePreference();
  const label = t("网站语言", "Website language");
  return (
    <Select
      label={label}
      value={preference}
      onValueChange={(value) => setWebsiteLanguagePreference(value as LanguagePreference)}
      options={[
        { value: "system", label: t("跟随系统", "System default") },
        { value: "zh-CN", label: "简体中文", lang: "zh-CN" },
        { value: "en", label: "English", lang: "en" },
      ]}
      classes={{ trigger: "site-language", menu: "site-language-menu" }}
      triggerIcon={<Globe size={19} aria-hidden="true" />}
    />
  );
}
