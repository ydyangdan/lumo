import { lazy } from "react";
import { useWebsiteLanguage } from "./language";
import { parseGuide } from "./guide-content";
import { GuideReader } from "./GuideReader";

const editions = {
  "zh-CN": lazy(async () => {
    const guide = parseGuide((await import("../../../docs/user-guide.md?raw")).default, "zh-CN");
    return { default: () => <GuideReader guide={guide} /> };
  }),
  en: lazy(async () => {
    const guide = parseGuide((await import("./guides/user-guide.en.md?raw")).default, "en");
    return { default: () => <GuideReader guide={guide} /> };
  }),
};

export default function UserGuide() {
  const { locale } = useWebsiteLanguage();
  const Edition = editions[locale];
  return <Edition />;
}
