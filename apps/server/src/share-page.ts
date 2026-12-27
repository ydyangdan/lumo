import { agentLogoFile } from "@lumo/protocol/agent-brand";
import { existsSync, readFileSync } from "node:fs";
import { setImmediate as yieldToRequests } from "node:timers/promises";
import { shareMarkdown } from "./share-markdown.ts";
import {
  shareRoleLabels,
  type ShareContent,
  type ShareMessage,
} from "@lumo/protocol/conversation-share";

const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const html = (value: string) => value.replace(/[&<>"']/g, (char) => entities[char]);
const styles = [
  new URL(import.meta.resolve("@lumo/markdown/style.css")),
  new URL("./share-page.css", import.meta.url),
]
  .map((url) => readFileSync(url, "utf8"))
  .join("\n");

// Bare API installs still serve a complete, script-free reading view.
const assets = new URL("../dist/share/", import.meta.url);
const enhanced = existsSync(new URL("viewer.js", assets));
const assetTypes = new Map([
  ["viewer.js", "text/javascript; charset=utf-8"],
  ["share-viewer.css", "text/css; charset=utf-8"],
  ["lumo-icon.png", "image/png"],
]);

export function shareAsset(file: string) {
  if (!enhanced) return;
  const type =
    assetTypes.get(file) ??
    (/^(?:geist|jetbrains-mono)-[a-z-]+\.woff2$/.test(file) && "font/woff2");
  if (!type) return;
  const url = new URL(file, assets);
  if (existsSync(url)) return { type, url };
}

const icons = {
  messages:
    '<path d="M21 11a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/><path d="M9 17h8l4 4v-5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  up: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
};
function icon(name: keyof typeof icons) {
  return `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
}

type PublishedShare = ShareContent & { expiresAt: number };

export async function sharePage(
  share: PublishedShare | undefined,
  nonce: string,
  language?: string,
  readExpiry?: () => number | undefined,
) {
  const zh = !language || /^zh(?:$|[-_;,])/i.test(language.trim());
  const t = (chinese: string, english: string) => (zh ? chinese : english);
  // Only fixed interface labels are translated. Never duplicate the transcript in a script or data attribute.
  const label = (cn: string, en: string) =>
    `<span data-zh="${html(cn)}" data-en="${html(en)}">${html(t(cn, en))}</span>`;
  function heading({ role, agent }: ShareMessage) {
    if (role !== "assistant" || !agent?.name.trim()) {
      if (role === "assistant") return t("助手", "Assistant");
      return label(shareRoleLabels[role], role === "user" ? "User" : "System");
    }
    const name = agent.name.trim();
    const logo = agentLogoFile(agent.logo);
    const avatar = logo
      ? `<img class="agent-logo" src="/share/agent-logos/${logo}" alt="" width="22" height="22">`
      : `<span class="agent-initial" aria-hidden="true">${html(Array.from(name)[0])}</span>`;
    return `${avatar}<span class="agent-name" dir="auto">${html(name)}</span>`;
  }
  const articles: string[] = [];
  let expiresAt = share?.expiresAt;
  let sliceStarted = performance.now();
  for (const message of share?.messages ?? []) {
    articles.push(
      `<article data-role="${message.role}"><h2>${heading(message)}</h2><div class="body markdown" dir="auto">${shareMarkdown(message, zh)}</div></article>`,
    );
    if (performance.now() - sliceStarted < 16) continue;
    await yieldToRequests();
    if (readExpiry) expiresAt = readExpiry();
    if (expiresAt === undefined) break;
    sliceStarted = performance.now();
  }
  // Closing, deleting or expiring a share while it renders discards the transcript.
  if (expiresAt !== undefined && readExpiry) expiresAt = readExpiry();

  const count = share?.messages.length;
  const iso = expiresAt === undefined ? undefined : new Date(expiresAt).toISOString();
  const missing = ["分享链接不可用", "Share unavailable"] as const;
  const title = share && iso ? share.title : t(...missing);
  const body = `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>${html(title)} · Lumo</title>
${
  enhanced
    ? `<link rel="icon" href="/share/assets/lumo-icon.png">
<link rel="stylesheet" href="/share/assets/share-viewer.css">
<script nonce="${nonce}">try{const t=localStorage.getItem("lumo.web.appearance");if(t==="dark"||t==="light")document.documentElement.dataset.theme=t}catch{}</script>
<script nonce="${nonce}" defer src="/share/assets/viewer.js"></script>`
    : ""
}
<style>${styles}</style>
</head>
<body id="top">
<header class="share-bar">
  <div class="share-nav">
    <a class="brand-word" href="/">${enhanced ? '<img class="brand-symbol" src="/share/assets/lumo-icon.png" alt="" width="30" height="30">' : ""}Lumo</a>
    <div class="share-kind">${label("会话分享", "Shared conversation")}</div>
    <div id="share-controls"></div>
  </div>
</header>
${
  share && iso
    ? `<main class="share-reader">
<header class="share-title">
  <h1 dir="auto">${html(share.title)}</h1>
  <div class="share-meta">
    <span>${icon("messages")}${label(`${count} 条消息`, `${count} ${count === 1 ? "message" : "messages"}`)}</span>
    <span>${icon("clock")}${label("有效期至", "Expires")} <time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time></span>
  </div>
</header>
<section class="thread" aria-label="${t("已分享消息", "Shared messages")}">${articles.join("\n")}</section>
<footer class="share-end">
  <a href="/download">${label("下载 Lumo", "Download Lumo")}${icon("arrow")}</a>
  <a href="#top">${label("回到顶部", "Back to top")}${icon("up")}</a>
</footer>
</main>`
    : `<main class="share-reader missing">
<p class="status">404</p>
<h1>${label(...missing)}</h1>
<p>${label("链接可能已过期、关闭或删除。请联系分享者获取新链接。", "This link may have expired, been closed or been deleted. Ask the sender for a new link.")}</p>
<a href="/" class="web-button web-button-primary">${label("返回 Lumo 首页", "Go to Lumo")}${icon("arrow")}</a>
</main>`
}
</body>
</html>`;
  return { body, visible: iso !== undefined };
}
