import type { FastifyInstance } from "fastify";

const repo = "bubugx/lumo";
const api = "https://api.github.com/repos/" + repo;
const page = "https://github.com/" + repo;
type Stars = { count: number; updatedAt: number };

function starCount(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
}

// Read GitHub's exact sidebar count. The visible label may be rounded to "1.2k",
// and a README can contain arbitrary badges or numbers for other repositories.
function sidebarCount(html: string) {
  const data = html.match(
    /<script\b[^>]*\bdata-target="react-app\.embeddedData"[^>]*>(.*?)<\/script>/s,
  );
  if (!data) return;
  const sidebar = JSON.parse(data[1])?.payload?.sidebarAbout;
  if (sidebar?.stargazersPath === "/" + repo + "/stargazers")
    return starCount(sidebar.stargazerCount);
}

export function registerGitHubStars(app: FastifyInstance, fetcher: typeof fetch) {
  let pending: Promise<void> | undefined;
  let result: Stars | undefined;
  let retryAt = 0;
  const blockedUntil = new Map<string, number>();

  async function read(url: string) {
    if (Date.now() < (blockedUntil.get(url) ?? 0)) return;
    try {
      const response = await fetcher(url, {
        headers: {
          "user-agent": "Lumo-site",
          accept: url === api ? "application/vnd.github+json" : "text/html",
        },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        if (response.status === 403 || response.status === 429) {
          const retry = Number(response.headers.get("retry-after")) * 1000;
          const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
          const now = Date.now();
          const hintedReset = Math.max(now + (retry || 0), reset || 0);
          blockedUntil.set(url, hintedReset > now ? hintedReset : now + 60_000);
        }
        await response.body?.cancel();
        return;
      }
      if (url === page) return sidebarCount(await response.text());
      const body = await response.json();
      if (body?.full_name === repo) return starCount(body.stargazers_count);
    } catch {
      // Unreachable, timed out or invalid data. No client-provided URL or credentials are used.
    }
  }

  async function refresh() {
    const count = (await read(api)) ?? (await read(page));
    const now = Date.now();
    // Coalesce bursts across visitors. Never re-date a cached value or return it after a failed refresh.
    result = count === undefined ? undefined : { count, updatedAt: now };
    const earliestRead = Math.min(blockedUntil.get(api) ?? 0, blockedUntil.get(page) ?? 0);
    retryAt = Math.max(now + 10_000, earliestRead);
  }

  app.get("/v1/github/stars", async (_request, reply) => {
    if (Date.now() >= retryAt) {
      pending ??= refresh().finally(() => {
        pending = undefined;
      });
      await pending;
    }
    if (result) return result;
    const seconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
    return reply
      .code(503)
      .header("Retry-After", String(seconds))
      .send({ error: "暂时无法读取 GitHub 星标" });
  });
}
