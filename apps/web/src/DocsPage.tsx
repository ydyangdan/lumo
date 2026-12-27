import { lazy } from "react";
import { useWebsiteLanguage } from "./language";
import { parseDeveloperGuide } from "./guide-content";
import { GuideReader } from "./GuideReader";

const editions = {
  "zh-CN": lazy(async () => {
    const guide = parseDeveloperGuide(
      (await import("../../../docs/plugin-api.md?raw")).default,
      "zh-CN",
    );
    return { default: () => <GuideReader guide={guide} /> };
  }),
  en: lazy(async () => {
    const guide = parseDeveloperGuide(
      (await import("./guides/plugin-api.en.md?raw")).default,
      "en",
    );
    return { default: () => <GuideReader guide={guide} /> };
  }),
};

export default function DocsPage() {
  const { locale } = useWebsiteLanguage();
  const Edition = editions[locale];
  return <Edition />;
}
