// Run after pnpm --filter @lumo/web build, using node --experimental-strip-types.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp } from "../apps/server/src/app.ts";

await access(resolve("apps/server/dist/share/viewer.js"));
const engines = await import(
  process.env.LUMO_QA_PLAYWRIGHT
    ? pathToFileURL(resolve(process.env.LUMO_QA_PLAYWRIGHT)).href
    : "playwright"
);
const webkit = process.env.LUMO_WEB_TEST_WEBKIT === "1";
const browser = await (webkit
  ? engines.webkit.launch()
  : engines.chromium.launch({ channel: "chrome" }));
const api = await createApp({ database: ":memory:" });
const errors = [];
try {
  const origin = await api.listen({ host: "127.0.0.1", port: 0 });
  const headers = { authorization: "Bearer " + randomBytes(32).toString("hex") };
  const text = "text".repeat(60);
  const table =
    "| Year | Total | Average | Notes | Reference |\n| --- | --- | --- | --- | --- |\n| 2026 | 42 | 21 | OK | source |";
  const result = await api.inject({
    url: "/v1/shares",
    method: "POST",
    headers,
    payload: {
      title: "Notes & <review>",
      lifetime: 3600,
      requestId: randomUUID(),
      messages: [
        { role: "user", text: "问题\n" + text },
        { role: "assistant", text: "【已遮盖】\n\n" + table },
        {
          role: "assistant",
          agent: { name: "Codex", logo: "codex" },
          text: "```\n" + text + "\n```",
        },
        { role: "system", text: "End" },
      ],
    },
  });
  assert.equal(result.statusCode, 201, result.body);
  const { url, id } = result.json().share;
  const link = origin + url;
  const page = await browser.newPage({
    locale: "en-US",
    colorScheme: "dark",
    timezoneId: "Asia/Shanghai",
  });
  page.setDefaultTimeout(6000);
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== origin) errors.push("Unexpected external request");
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && res.url() !== link) errors.push("Resource " + res.status());
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.lastCopy = text;
        },
      },
    });
  });
  async function checkPage(response) {
    assert.equal(response.status(), 200);
    const policy = await response.headerValue("content-security-policy");
    const nonce = policy?.match(/script-src 'nonce-([^']+)';/)?.[1];
    assert.ok(nonce);
    assert.deepEqual(
      await page.evaluate(() => Array.from(document.scripts, (script) => script.nonce)),
      [nonce, nonce],
    );
    return nonce;
  }
  const nonce = await checkPage(await page.goto(link + "?test=1#top"));
  const byName = (name) => page.getByRole("button", { name, exact: true });
  await byName("Copy link").waitFor();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  assert.equal(await page.locator(".share-title h1").innerText(), "Notes & <review>");
  assert.equal(await page.locator(".share-mask").count(), 1);
  for (const width of [1440, 800, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "Horizontal overflow at " + width,
    );
  }
  await byName("Copy link").click();
  assert.equal(await page.evaluate(() => window.lastCopy), link);
  await byName("Copy code").click();
  assert.equal((await page.evaluate(() => window.lastCopy)).trim(), text);
  await byName("Appearance").click();
  await page.getByRole("menuitemradio", { name: "Light" }).click();
  await page.getByRole("combobox", { name: "Website language" }).click();
  await page.getByRole("option", { name: "简体中文" }).click();
  await byName("外观主题").waitFor();
  assert.equal(await page.locator(".thread > article > h2").nth(1).innerText(), "助手");
  assert.equal(await page.locator(".agent-name").innerText(), "Codex");
  assert.notEqual(await checkPage(await page.reload()), nonce);
  await byName("复制链接").waitFor();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  assert.equal(await page.locator("html").getAttribute("lang"), "zh-CN");
  await byName("外观主题").click();
  await page.getByRole("menuitemradio", { name: "跟随系统" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");

  const reader = await browser.newPage({ javaScriptEnabled: false, locale: "en" });
  await reader.goto(link);
  assert.equal(await reader.locator("article").count(), 4);
  assert.match(await reader.locator("time").innerText(), / UTC$/);
  assert.equal(await reader.locator(".share-mask").count(), 1);
  await reader.close();
  await api.inject({ method: "DELETE", headers, url: "/v1/shares/" + id });
  assert.equal((await page.goto(link)).status(), 404);
  await page.getByRole("heading", { name: "分享链接不可用" }).waitFor();
  assert.equal(await page.locator("article,.share-copy-link").count(), 0);
  assert.equal(await page.locator(".missing a").getAttribute("href"), "/");
  assert.deepEqual(errors, []);
  console.log(
    "PASS",
    webkit ? "WebKit" : "Chromium",
    "share reader, responsive layout, preferences, copy, no-JS reading and unavailable links",
  );
} finally {
  await browser.close();
  await api.close();
}
