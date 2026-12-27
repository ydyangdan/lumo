import { API } from "@lumo/web-shared";
import { Github, Star } from "lucide-react";
import { useState, useEffect } from "react";
import { useWebsiteLanguage } from "./language";

const repo = "bubugx/lumo";
export const repository = "https://github.com/" + repo;
type Stars = { count: number; updatedAt: number };

async function readStars(signal: AbortSignal): Promise<Stars | null> {
  // Static deployments and older API servers can still read the public repository directly.
  const endpoint = API + "/v1/github/stars";
  for (const url of [endpoint, "https://api.github.com/repos/" + repo]) {
    if (signal.aborted) break;
    const direct = url !== endpoint;
    try {
      const response = await fetch(url, {
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.any([signal, AbortSignal.timeout(direct ? 4000 : 7000)]),
      });
      if (!response.ok) continue;
      const data = await response.json();
      if (direct && data.full_name !== repo) continue;
      const count = direct ? data.stargazers_count : data.count;
      const updatedAt = direct ? Date.now() : data.updatedAt;
      if (
        Number.isSafeInteger(count) &&
        count >= 0 &&
        Number.isSafeInteger(updatedAt) &&
        updatedAt > 0
      )
        return { count, updatedAt };
    } catch {
      // Network errors, timeouts and invalid payloads don't provide a count.
    }
  }
  return null;
}

export function GitHubLink() {
  const { locale, t } = useWebsiteLanguage();
  const [stars, setStars] = useState<Stars | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    async function refresh() {
      if (pending) return;
      pending = true;
      const result = await readStars(signal);
      if (!signal.aborted) setStars(result);
      pending = false;
    }
    // Embedded browsers can initially report a hidden document. Fetch once on
    // mount, then pause polling and reconnect attempts while in the background.
    function refreshIfVisible() {
      if (!document.hidden) void refresh();
    }
    void refresh();
    const timer = window.setInterval(refreshIfVisible, 60_000);
    document.addEventListener("visibilitychange", refreshIfVisible, { signal });
    window.addEventListener("focus", refreshIfVisible, { signal });
    window.addEventListener("online", refreshIfVisible, { signal });
    window.addEventListener(
      "pageshow",
      (event) => {
        if (event.persisted) refreshIfVisible();
      },
      { signal },
    );
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, []);

  const label = stars?.count.toLocaleString(locale);
  const date = stars && new Date(stars.updatedAt).toLocaleString(locale);
  const title = stars
    ? t(`GitHub 星标，更新于 ${date}`, `GitHub stars, updated ${date}`)
    : stars === null
      ? t("暂时无法获取 GitHub 星标", "GitHub stars unavailable")
      : t("正在获取 GitHub 星标", "Fetching GitHub stars");
  return (
    <a
      className="site-github"
      href={repository}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={
        stars
          ? t(`GitHub 仓库，${label} 个星标`, `GitHub repository, ${label} stars`)
          : t("GitHub 仓库", "GitHub repository")
      }
      title={title}
    >
      <Github size={18} />
      <Star size={13} fill="currentColor" />
      <span>{label ?? "—"}</span>
    </a>
  );
}
