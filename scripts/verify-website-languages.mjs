import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, webkit } from "playwright";

// Use the same website flags as the server under test.
const origin = process.env.LUMO_WEB_TEST_ORIGIN ?? "http://127.0.0.1:1430";
const screenshotDir = process.env.LUMO_WEB_TEST_SCREENSHOTS;
const useWebKit = process.env.LUMO_WEB_TEST_WEBKIT === "1";
const filingMode = process.env.VITE_LUMO_FILING_MODE !== "false";
const developer = !filingMode && process.env.VITE_LUMO_PUBLIC_PLATFORM_FEATURES === "true";
const marketplace = !filingMode && process.env.VITE_LUMO_PUBLIC_MARKETPLACE === "true";
const engines = process.env.LUMO_QA_PLAYWRIGHT
  ? await import(pathToFileURL(resolve(process.env.LUMO_QA_PLAYWRIGHT)).href)
  : { chromium, webkit };
const browser = await (useWebKit
  ? engines.webkit.launch()
  : engines.chromium.launch({ channel: "chrome" }));
const pages = [
  {
    path: "/",
    name: "home",
    en: "One workspace for your agents.",
    zh: "让你的 Agent 一起工作",
  },
  { path: "/download", name: "download", en: "Lumo for macOS", zh: "Lumo for macOS" },
  { path: "/connect", name: "connect", en: "Connect from your phone", zh: "从手机连接 Lumo" },
  { path: "/docs/guide", name: "guide", en: "Lumo user guide", zh: "Lumo 使用指南" },
  {
    path: "/docs/plugins",
    name: "developer-guide",
    en: "Lumo plugin developer guide",
    zh: "Lumo 插件开发指南",
  },
  { path: "/plugins", name: "marketplace", en: "Plugin marketplace", zh: "插件市场" },
  {
    path: "/sponsors",
    name: "sponsors",
    en: "Thank you for supporting Lumo",
    zh: "感谢你支持 Lumo",
  },
  { path: "/console", name: "publisher", en: "Developer console", zh: "开发者控制台" },
  { path: "/unknown-test-page", name: "not-found", en: "Page not found", zh: "页面不存在" },
].filter(({ name }) => {
  if (name === "developer-guide" || name === "publisher") return developer;
  if (name === "marketplace") return marketplace;
  return true;
});
const artifacts = [
  ["mac-arm64", "Lumo-arm64.dmg"],
  ["mac-x64", "Lumo-x64.zip"],
  ["windows-x64", "Lumo-x64.exe"],
  ["android", "Lumo-arm64.apk"],
].map(([platform, filename]) => ({
  platform,
  url: `/downloads/${filename}`,
  version: "1.0.0",
  bytes: 30 * 1048576,
  preview: true,
  sha256: "a".repeat(64),
}));
const samplePlugin = {
  id: "test.plugin",
  manifest: { name: "Example plugin", description: "An example plugin with an accessible title." },
  version: "1.0.0",
  packageName: "@example/lumo-plugin",
  author: "Example author",
  releaseStatus: "published",
  submittedAt: "2026-12-26T02:30:00Z",
  official: false,
};
const officialPlugin = {
  ...samplePlugin,
  id: "lumo.knowledge-studio",
  packageName: "@lumo-app/knowledge-studio",
  official: true,
  manifest: {
    name: "知识空间",
    description:
      "把文档、网页和想法连接起来。导入知识、混合检索、追溯来源，并整理成可交给 Agent 的笔记。",
  },
};

await mkdir(screenshotDir ?? "work", { recursive: true });
const errors = [];
async function context(locale) {
  const session = await browser.newContext({ locale, reducedMotion: "reduce" });
  await session.route("**/v1/github/stars", (route) =>
    route.fulfill({ json: { count: 12567, updatedAt: Date.now() } }),
  );
  await session.route("**/downloads/latest.json", (route) =>
    route.fulfill({ json: { artifacts } }),
  );
  await session.route("**/v1/plugins", (route) =>
    route.fulfill({ json: { plugins: [samplePlugin, officialPlugin] } }),
  );
  await session.route("**/v1/sponsors", (route) =>
    route.fulfill({
      json: {
        sponsors: [
          {
            id: 1,
            name: "Example sponsor",
            description: "Supports the Lumo project.",
            url: "https://example.com",
            imageUrl: "",
          },
        ],
        supporters: [{ id: 2, name: "Example supporter", description: "", url: "", imageUrl: "" }],
      },
    }),
  );
  await session.route("**/v1/auth/me", (route) =>
    route.fulfill({
      status: 401,
      json: { error: "请先登录插件管理账户" },
    }),
  );
  await session.route("**/v1/auth/login", (route) =>
    route.fulfill({
      status: 401,
      json: { error: "邮箱或密码不正确" },
    }),
  );
  const page = await session.newPage();
  page.setDefaultTimeout(8500);
  page.on("pageerror", (error) => errors.push(error.message));
  return { session, page };
}

async function waitForLanguage(page, locale) {
  await page.waitForFunction((value) => document.documentElement.lang === value, locale);
}

async function assertFits(page, context) {
  const result = await page.evaluate(() => {
    const interesting = document.querySelectorAll(
      ".site-header :is(a, label, button), main :is(button, h1, h2, input, select), .not-found-actions a, footer a",
    );
    return {
      overflow: document.documentElement.scrollWidth - innerWidth,
      clipped: [...interesting]
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && (rect.left < -1 || rect.right > innerWidth + 1);
        })
        .map((el) => el.textContent.trim() || el.getAttribute("aria-label")),
    };
  });
  assert.ok(result.overflow <= 1, `${context} width overflow: ${result.overflow}px`);
  assert.deepEqual(result.clipped, [], `${context} clipped controls or headings`);
}

async function chooseWebsiteLanguage(page, buttonLabel, optionLabel) {
  await page.getByRole("combobox", { name: buttonLabel }).click();
  const list = page.getByRole("listbox");
  await list.getByRole("option", { name: optionLabel, exact: true }).click();
  await list.waitFor({ state: "hidden" });
}

async function checkPageTransitions(page) {
  const animation = (selector) =>
    page.locator(selector).evaluate((node) => getComputedStyle(node).animationName);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin);
  await page.locator(".menu-toggle").click();
  await page.locator('#site-navigation a[href="/connect"]').click();
  await page.locator(".download-page").waitFor();
  assert.equal(await animation("main"), "none", "Reduced motion skips route animations");

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator(".menu-toggle").click();
  await page.locator('#site-navigation a[href="/docs/guide"]').click();
  await page.locator(".guide-layout").waitFor();
  assert.equal(await animation(".site-header"), "none");
  assert.equal(await animation(".guide-layout"), "page-enter");
  const sidebar = await page.locator(".guide-sidebar").elementHandle();
  await page.locator('.guide-pagination a[rel="next"]').click();
  await page.waitForFunction(() => document.activeElement?.tagName === "H1");
  assert.ok(await sidebar.evaluate((node) => node.isConnected));
  assert.equal(await animation(".guide-layout"), "none");
  assert.equal(await animation(".guide-article"), "page-enter");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(".guide-page-nav nav a").first().click();
  await page.waitForFunction(
    () => location.hash && document.activeElement?.id === location.hash.slice(1),
  );
  assert.equal(await animation(".guide-article"), "none", "Anchor links keep the article still");
}

async function visit(page, item, locale) {
  await page.goto(origin + item.path);
  const expected = item[locale === "en" ? "en" : "zh"];
  const element = ["guide", "developer-guide", "not-found"].includes(item.name)
    ? page.locator("main h1")
    : page.locator("main :is(h1, h2)").first();
  await element.waitFor();
  assert.equal(
    (await element.innerText()).replace(/\s+/g, " ").trim().replace("， ", "，"),
    expected,
  );
  await waitForLanguage(page, locale);
  assert.equal(Boolean(await page.title()), true);
  if (item.name === "not-found") {
    const main = page.getByRole("main");
    const english = locale === "en";
    assert.equal(await page.title(), `${expected} · Lumo`);
    await main.getByText("404", { exact: true }).waitFor();
    const home = main.getByRole("link", { name: english ? "Back to home" : "返回首页" });
    const guide = main.getByRole("link", { name: english ? "User guide" : "使用指南" });
    assert.equal(await home.getAttribute("href"), "/");
    assert.equal(await guide.getAttribute("href"), "/docs/guide");
  }
  assert.equal(
    (await page.locator('meta[name="description"]').getAttribute("content")) !== "",
    true,
  );
}

async function inspectEnglish(page, name) {
  const untranslated = await page.evaluate(() => {
    const surfaces = document.querySelectorAll("main, .site-header, .site-footer");
    const texts = [];
    for (const surface of surfaces) {
      const walk = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        if (!node.parentElement.closest('[lang="zh-CN"], script, style'))
          texts.push(node.textContent);
      }
      for (const element of surface.querySelectorAll(
        "[aria-label], [title], [alt], [placeholder]",
      )) {
        if (!element.closest('[lang="zh-CN"]')) {
          for (const attr of ["aria-label", "title", "alt", "placeholder"])
            texts.push(element.getAttribute(attr));
        }
      }
    }
    return texts.filter((value) => /\p{Script=Han}/u.test(value ?? ""));
  });
  assert.deepEqual(untranslated, [], `${name} contains untranslated product UI text`);
}

try {
  const { session, page } = await context("fr-FR");
  for (const item of pages) {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await visit(page, item, "en");
    await inspectEnglish(page, item.name);

    for (const width of [320, 390, 800, 801, 900, 1024, 1081, 1241, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await assertFits(page, `${item.name} English at ${width}px`);
      if (screenshotDir && [390, 1440].includes(width)) {
        if (item.name === "home") {
          await page.locator('main img[src^="/captures/"]').evaluateAll(async (images) => {
            await Promise.all(
              images.map(async (image) => {
                image.loading = "eager";
                await image.decode();
              }),
            );
          });
        }
        await page.screenshot({
          path: join(screenshotDir, `web-en-${item.name}-${width}.png`),
          fullPage: item.name === "home",
        });
      }
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/connect`);
  await page.getByRole("button", { name: "Open navigation" }).click();
  const firstNavLink = marketplace ? "Marketplace" : "User guide";
  await page
    .getByRole("navigation", { name: "Main navigation" })
    .getByRole("link", { name: firstNavLink })
    .waitFor();
  await assertFits(page, "open narrow navigation");
  assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), firstNavLink);
  await page.keyboard.press("Escape");
  assert.equal(
    await page.getByRole("button", { name: "Open navigation" }).getAttribute("aria-expanded"),
    "false",
  );
  assert.equal(
    await page.evaluate(() => document.activeElement.getAttribute("aria-label")),
    "Open navigation",
  );
  await page.getByRole("button", { name: "Open navigation" }).press("Enter");
  const headerControls = await page.locator(".site-header :is(a, button):visible").count();
  for (let index = 0; index < headerControls; index++) {
    await page.keyboard.press("Tab");
    if (await page.getByRole("button", { name: "Open navigation" }).count()) break;
  }
  await page.getByRole("button", { name: "Open navigation" }).waitFor();
  await page.getByRole("button", { name: "iOS" }).click();
  await page.getByRole("link", { name: "Open the iOS web app", exact: true }).waitFor();
  await page.locator('img[alt="QR code for the iOS web app"]').waitFor();
  await chooseWebsiteLanguage(page, "Website language", "简体中文");
  await waitForLanguage(page, "zh-CN");
  await page.getByRole("link", { name: "打开 iOS 网页版", exact: true }).waitFor();
  assert.match(await page.title(), /移动连接/);
  await page.reload();
  await waitForLanguage(page, "zh-CN");
  const languageTrigger = page.getByRole("combobox", { name: "网站语言" });
  await languageTrigger.press("Enter");
  const languageMenu = page.getByRole("listbox");
  const activeLanguage = languageMenu.getByRole("option", { name: "简体中文" });
  await activeLanguage.waitFor();
  assert.equal(await activeLanguage.getAttribute("data-state"), "checked");
  await assertFits(page, "open narrow language menu");
  await page.keyboard.press("Escape");
  await languageMenu.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "网站语言",
  );
  await chooseWebsiteLanguage(page, "网站语言", "跟随系统");
  await waitForLanguage(page, "en");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "languages", { configurable: true, value: ["zh-HK"] });
    window.dispatchEvent(new Event("languagechange"));
  });
  await waitForLanguage(page, "zh-CN");
  await chooseWebsiteLanguage(page, "网站语言", "English");
  await page.evaluate(() => window.dispatchEvent(new Event("languagechange")));
  await waitForLanguage(page, "en");

  if (developer) {
    await page.goto(`${origin}/docs/plugins`);
    const table = page.getByRole("group", { name: "Horizontally scrollable table" }).first();
    await table.waitFor();
    assert.ok(await table.evaluate((el) => el.scrollWidth > el.clientWidth));
    await table.focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.activeElement?.scrollLeft > 0);
    await assertFits(page, "narrow developer guide tables");
  }

  await page.goto(`${origin}/download?platform=mac-x64`);
  await page.getByRole("link", { name: "Download for macOS · Intel chip" }).waitFor();
  await page.getByRole("button", { name: "Windows" }).click();
  await page.getByRole("link", { name: "Download for Windows · x64" }).waitFor();
  await page.getByRole("button", { name: "Android" }).click();
  await page.getByRole("link", { name: "Download for Android" }).waitFor();
  await page.route("**/downloads/latest.json", (route) => route.fulfill({ status: 503 }));
  await page.reload();
  await page.getByText("Download information couldn’t be loaded.", { exact: false }).waitFor();

  if (marketplace) {
    await page.goto(`${origin}/plugins`);
    await page.getByText("Example plugin", { exact: true }).waitFor();
    await page.getByRole("heading", { name: "Knowledge Space" }).waitFor();
    await page.getByRole("button", { name: "Official plugins" }).click();
    assert.equal(
      await page.getByRole("heading", { name: "Example plugin", exact: true }).count(),
      0,
    );
    await page.getByRole("combobox", { name: "Sort plugins" }).click();
    await page.getByRole("option", { name: "Name", exact: true }).click();
    await page.getByRole("button", { name: "All plugins" }).click();
    assert.deepEqual(await page.locator(".market-card h2").allTextContents(), [
      "Example plugin",
      "Knowledge Space",
    ]);
    await page.getByRole("searchbox", { name: "Search plugins" }).fill("unmatched");
    await page.getByText("No matching plugins").waitFor();
    await page.route("**/v1/plugins", (route) => route.fulfill({ status: 503 }));
    await page.reload();
    await page
      .getByRole("alert")
      .getByText("Plugins couldn’t be loaded.", { exact: false })
      .waitFor();
  }

  await page.goto(`${origin}/sponsors`);
  await page.getByRole("link", { name: "Visit the Example sponsor website" }).waitFor();
  await page.route("**/v1/sponsors", (route) => route.fulfill({ status: 503 }));
  await page.reload();
  await page
    .getByRole("alert")
    .getByText("The sponsor list couldn’t be loaded.", { exact: false })
    .waitFor();
  await page.unroute("**/v1/sponsors");
  await page.route("**/v1/sponsors", (route) =>
    route.fulfill({ json: { sponsors: [], supporters: [] } }),
  );
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByText("No public sponsors yet.").waitFor();

  if (developer) {
    await page.goto(`${origin}/console`);
    await page.getByLabel("Email", { exact: true }).fill("someone@example.com");
    await page.getByLabel("Password", { exact: true }).fill("example-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page
      .getByRole("alert")
      .getByText("The email address or password is incorrect.")
      .waitFor();
    await chooseWebsiteLanguage(page, "Website language", "简体中文");
    await page.getByRole("alert").getByText("邮箱或密码不正确").waitFor();
    assert.equal(
      await page.getByLabel("邮箱", { exact: true }).inputValue(),
      "someone@example.com",
    );
    await chooseWebsiteLanguage(page, "网站语言", "English");
    await page.getByRole("button", { name: "Create a publisher account" }).click();
    await page.getByLabel("Confirm password").waitFor();
    await inspectEnglish(page, "publisher registration");
    await assertFits(page, "publisher registration");
    await page.route("**/v1/auth/me", (route) =>
      route.fulfill({
        json: { user: { id: "fixture-publisher", name: "Example publisher", role: "publisher" } },
      }),
    );
    await page.route("**/v1/publisher/plugins", (route) =>
      route.fulfill({ json: { plugins: [samplePlugin] } }),
    );
    await page.reload();
    await page.getByRole("heading", { name: "My plugins" }).waitFor();
    await page.getByRole("heading", { name: "Example plugin" }).waitFor();
    await assertFits(page, "publisher plugins");
    await page.getByRole("button", { name: "Submit a new version" }).click();
    await page.getByRole("dialog", { name: "Submit a new version" }).waitFor();
    await page.getByLabel("Exact version", { exact: false }).fill("1.0.1");
    await page.getByRole("button", { name: "Close dialog" }).click();
  }
  await session.close();

  const { session: chinese, page: chinesePage } = await context("zh-Hant-TW");
  for (const item of pages) {
    await chinesePage.setViewportSize({ width: 390, height: 844 });
    await visit(chinesePage, item, "zh-CN");
    await assertFits(chinesePage, `${item.name} Chinese at 390px`);
    if (screenshotDir) {
      await chinesePage.screenshot({ path: join(screenshotDir, `web-zh-${item.name}-390.png`) });
    }
  }
  await chinesePage.goto(`${origin}/docs/guide#section-0`);
  await chinesePage.getByRole("heading", { name: "安装与连接 Agent", exact: true }).waitFor();
  await chooseWebsiteLanguage(chinesePage, "网站语言", "English");
  await chinesePage
    .getByRole("heading", { name: "Install and connect agents", exact: true })
    .waitFor();
  assert.equal(new URL(chinesePage.url()).pathname, "/docs/guide/install");
  const chapterMenu = chinesePage.getByRole("combobox", { name: "Guide chapters" });
  await chapterMenu.click();
  await chinesePage.getByRole("option", { name: "Connect a phone or tablet" }).click();
  await chinesePage.getByRole("heading", { name: "Connect a phone or tablet" }).waitFor();
  await chinesePage.waitForFunction(
    () =>
      document.activeElement?.textContent === "Connect a phone or tablet" &&
      document.activeElement.tagName === "H1",
  );
  const guideSearch = chinesePage.getByRole("searchbox", { name: "Search the user guide" });
  await guideSearch.fill("permission nonexistent");
  await chinesePage.getByText("No results. Try a shorter search term.").waitFor();
  await guideSearch.fill("Switch display");
  await guideSearch.press("Enter");
  await chinesePage.getByRole("heading", { name: "Control a computer desktop" }).waitFor();
  assert.equal(new URL(chinesePage.url()).hash, "#operate");
  await chinesePage.waitForFunction(() => document.activeElement?.id === "operate");
  await chooseWebsiteLanguage(chinesePage, "Website language", "简体中文");
  await chinesePage.getByRole("heading", { name: "控制电脑桌面" }).waitFor();
  assert.equal(new URL(chinesePage.url()).hash, "#operate");
  await assertFits(chinesePage, "Chinese guide chapter at 390px");

  await chinesePage.goto(`${origin}/docs/guide/sharing#publish`);
  const workflow = chinesePage.locator(".guide-flow");
  await workflow.getByText("从消息到分享链接").waitFor();
  assert.equal(await workflow.getByRole("listitem").count(), 4);
  const positions = () =>
    workflow.getByRole("listitem").evaluateAll((items) =>
      items.map((item) => ({
        x: item.offsetLeft,
        y: item.offsetTop,
        titleOffset:
          item.querySelector("strong").getBoundingClientRect().left -
          item.getBoundingClientRect().left,
      })),
    );
  const [phoneFirst, phoneSecond] = await positions();
  assert.equal(phoneFirst.x, phoneSecond.x);
  assert.ok(phoneSecond.y > phoneFirst.y);
  assert.ok(phoneFirst.titleOffset >= 32, "mobile step labels clear the vertical connector");
  await chinesePage.setViewportSize({ width: 1440, height: 900 });
  const [desktopFirst, desktopSecond] = await positions();
  assert.equal(desktopFirst.y, desktopSecond.y);
  assert.ok(desktopSecond.x > desktopFirst.x);
  assert.equal(desktopFirst.titleOffset, 0);

  await chinesePage.goto(`${origin}/docs/guide`);
  await chinesePage.getByRole("link", { name: /跟着场景做/ }).click();
  await chinesePage.getByRole("heading", { name: "让 Lumo 按周产出报告" }).waitFor();
  await chinesePage.getByRole("searchbox", { name: "搜索使用指南" }).fill("找不到 Agent");
  await chinesePage
    .locator(".guide-search-results")
    .getByRole("link", {
      name: /常见问题与排查.*找不到 Agent/,
    })
    .click();
  assert.equal(new URL(chinesePage.url()).pathname, "/docs/guide/troubleshooting");
  assert.equal(new URL(chinesePage.url()).hash, "#agent");
  await checkPageTransitions(chinesePage);
  await chinese.close();
  assert.deepEqual(errors, [], "browser page errors");
  console.log(
    `PASS ${useWebKit ? "WebKit" : "Chromium"}: ${pages.length} website routes, 9 English widths, Chinese locale, page transitions, preference lifecycle, download variants, and API states`,
  );
} finally {
  await browser.close();
}
