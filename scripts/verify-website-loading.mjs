import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { chromium } from "playwright";
import assert from "node:assert/strict";
const root = resolve(process.env.LUMO_WEB_TEST_DIST || "apps/web/dist");
const server = createServer(async (req, res) => {
  try {
    let file = resolve(
      root,
      "." + decodeURIComponent(new URL(req.url, "http://localhost").pathname),
    );
    if (!file.startsWith(root + "/") && file !== root) throw Error("path");
    if (file === root || !extname(file)) file = resolve(root, "index.html");
    const data = await readFile(file);
    res.setHeader(
      "Content-Type",
      {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
        ".webp": "image/webp",
        ".woff2": "font/woff2",
        ".png": "image/png",
        ".svg": "image/svg+xml",
      }[extname(file)] || "application/octet-stream",
    );
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chrome", headless: true });
const checks = [];
const output = resolve(process.env.LUMO_WEB_TEST_OUTPUT || "work");
const errors = [];
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    colorScheme: "light",
  });
  page.setDefaultTimeout(7500);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (response) => {
    if (response.url().startsWith(origin) && response.status() >= 400) errors.push(response.url());
  });
  const starsRoute = "**/v1/github/stars";
  let requests = 0;
  await page.addInitScript(() => {
    localStorage.setItem(
      "lumo.web.github-stars",
      JSON.stringify({ count: 7481, time: Date.now() }),
    );
    localStorage.setItem("lumo.web.github-stars.attempted", String(Date.now()));
  });
  await page.route(starsRoute, (route) =>
    route.fulfill({ json: { count: ++requests, updatedAt: Date.now() } }),
  );
  const hero = ".home-gallery [role=tabpanel][data-state=active] img";
  const pending = "**/captures/workbench-preview-*.webp";
  for (const phase of ["first-load", "repeat-load"]) {
    let release;
    const ready = new Promise((resolve) => (release = resolve));
    await page.route(pending, async (route) => {
      await ready;
      await route.continue();
    });
    try {
      await page.goto(origin, { waitUntil: "domcontentloaded" });
      const capture = page.locator(hero);
      await capture.waitFor();
      assert.equal(await capture.evaluate((image) => image.naturalWidth), 0);
      assert.equal(await page.getByRole("heading", { level: 1 }).isVisible(), true);
      assert.equal(
        await page
          .getByRole("main")
          .getByRole("link", { name: "下载 Lumo", exact: true })
          .getAttribute("href"),
        "/download",
      );
      release();
      await capture.evaluate((image) => image.decode());
      const count = phase === "first-load" ? 1 : 2;
      await page.getByRole("link", { name: "GitHub 仓库，" + count + " 个星标" }).waitFor();
      checks.push(phase + ": download action ready while the screenshot loads");
    } finally {
      release();
      await page.unroute(pending);
    }
  }
  const github = page.locator(".site-github");
  assert.equal(await github.getAttribute("href"), "https://github.com/bubugx/lumo");
  assert.equal(await github.innerText(), "2");
  assert.match(await github.getAttribute("title"), /更新于/);
  assert.equal(requests, 2);
  checks.push("Each load fetches GitHub stars, ignoring legacy counts and backoff in storage");
  assert.equal(
    await page.evaluate(() =>
      performance.getEntriesByType("resource").some(({ name }) => /\/ScrollTrigger-/.test(name)),
    ),
    false,
    "Workflow animation stays out of the first screen's requests",
  );

  const preview = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    locale: "zh-CN",
    colorScheme: "light",
    reducedMotion: "reduce",
  });
  preview.setDefaultTimeout(7500);
  preview.on("pageerror", (e) => errors.push(e.message));
  await preview.route(starsRoute, (route) =>
    route.fulfill({ json: { count: 1, updatedAt: Date.now() } }),
  );
  let originalAvailable = true;
  let retryRequests = 0;
  await preview.route(/\/captures\/butler-work-zh-CN-light.*\.webp(?:\?|$)/, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("retry")) retryRequests++;
    if (originalAvailable && url.pathname.endsWith("-light.webp")) return route.continue();
    return route.fulfill({ status: 404 });
  });
  const butler = preview.locator('.home-gallery [data-shot="butler-work"]');
  const loadedButler = preview.locator(
    '.home-gallery a[data-shot="butler-work"]:not([data-loading])',
  );
  const openButler = async () => {
    await preview.goto(origin);
    await preview.getByRole("tab", { name: "Lumo 管家" }).click();
  };
  await openButler();
  await loadedButler.waitFor();
  await butler.locator("img").evaluate((image) => image.decode());
  assert.match(await butler.locator("img").evaluate((image) => image.currentSrc), /-light\.webp$/);
  const loadedSize = await butler.boundingBox();
  originalAvailable = false;
  await openButler();
  await butler.getByText("截图暂时无法加载").waitFor();
  assert.equal(await butler.getAttribute("href"), null);
  assert.equal(await butler.getByRole("img").count(), 0);
  const failedSize = await butler.boundingBox();
  assert.equal(failedSize.width, loadedSize.width);
  assert.equal(failedSize.height, loadedSize.height);
  originalAvailable = true;
  await butler.getByRole("button", { name: "重试" }).press("Enter");
  await loadedButler.waitFor();
  await butler.locator("img").evaluate((image) => image.decode());
  assert.ok(retryRequests > 0);
  assert.equal(await butler.evaluate((link) => document.activeElement === link), true);
  await preview.close();
  checks.push(
    "Missing thumbnail uses the original, and the failure panel retries at the same size",
  );

  const live = await browser.newPage({ locale: "zh-CN" });
  live.setDefaultTimeout(7500);
  live.on("pageerror", (e) => errors.push(e.message));
  await live.clock.install();
  await live.addInitScript(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
  });
  let upstream = 0;
  let count = 0;
  await live.route(starsRoute, (route) => {
    upstream++;
    return count === null
      ? route.fulfill({ status: 503 })
      : route.fulfill({ json: { count, updatedAt: Date.now() } });
  });
  let direct = 0;
  await live.route("https://api.github.com/repos/bubugx/lumo", (route) =>
    ++direct === 1
      ? route.fulfill({ json: { full_name: "bubugx/lumo", stargazers_count: 12345 } })
      : route.fulfill({ status: 403 }),
  );
  const waitForStars = (text) =>
    live.getByRole("link", { name: "GitHub 仓库，" + text + " 个星标" }).waitFor();
  await live.goto(origin);
  await waitForStars("0");
  await live.evaluate(() => delete document.hidden);
  count = 5;
  await live.clock.fastForward(60_000);
  await waitForStars("5");
  count = null;
  await live.evaluate(() => window.dispatchEvent(new Event("focus")));
  await waitForStars("12,345");
  count = -1;
  await live.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const unavailable = live.getByTitle("暂时无法获取 GitHub 星标");
  await unavailable.waitFor();
  assert.equal(await unavailable.innerText(), "—");
  assert.equal(await unavailable.getAttribute("href"), "https://github.com/bubugx/lumo");
  count = 7;
  await live.evaluate(() =>
    Object.defineProperty(document, "hidden", { configurable: true, value: true }),
  );
  await live.clock.fastForward(60_000);
  assert.equal(upstream, 4);
  await live.evaluate(() => {
    delete document.hidden;
    window.dispatchEvent(new Event("online"));
  });
  await waitForStars("7");
  assert.equal(direct, 2);
  await live.close();
  checks.push("GitHub refresh, background pause, zero, live fallback, failures and reconnection");

  const theme = page.getByRole("button", { name: "外观主题" });
  const selectTheme = async (name) => {
    await theme.click();
    await page.getByRole("menuitemradio", { name, exact: true }).click();
  };
  async function checkShot(selector, name, theme, locale = "zh-CN") {
    const link = page.locator(selector + ' [data-shot="' + name + '"]');
    const base = "/captures/" + name + "-" + locale + "-" + theme;
    await page.waitForFunction(
      ({ selector, href }) =>
        Array.from(document.querySelectorAll(selector + " [data-shot]")).some(
          (a) => a.getAttribute("href") === href,
        ),
      { selector, href: base + ".webp" },
    );
    assert.equal(await link.getAttribute("href"), base + ".webp");
    const img = link.locator("img");
    await img.evaluate((el) => {
      if (el.loading === "lazy") el.loading = "eager";
    });
    const data = await (
      await page.waitForFunction(
        ({ selector, href }) => {
          const shot = Array.from(document.querySelectorAll(selector + " [data-shot]")).find(
            (element) => element.getAttribute("href") === href,
          );
          const image = shot?.querySelector("img");
          return image?.complete && image.naturalWidth > 0 && image.currentSrc
            ? [new URL(image.currentSrc).pathname, image.alt]
            : false;
        },
        { selector, href: base + ".webp" },
      )
    ).jsonValue();
    assert.ok(
      [".webp", "-1600.webp", "-960.webp", "-480.webp"].includes(data[0].slice(base.length)) &&
        data[0].startsWith(base),
      data[0],
    );
    assert.ok(data[1].trim().length, JSON.stringify(data));
  }
  await page.goto(origin + "/docs/guide/install");
  await page.getByRole("heading", { name: "安装与连接 Agent", exact: true }).waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator(".site-header").count(), 1, "guide duplicates site navigation");
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "guide overflow at " + width,
    );
    for (const name of ["first-start", "settings"]) await checkShot("article", name, "light");
  }
  await mkdir(resolve(output, "deploy/screenshots"), { recursive: true });
  await page.screenshot({
    path: resolve(output, "deploy/screenshots/website-agent-guide-mobile.png"),
  });
  checks.push("Agent installation guide: responsive layout and real settings screenshot");
  const manuals = {
    "": ["workbench"],
    install: ["first-start", "settings"],
    tasks: ["task-board", "new-task"],
    butler: ["butler"],
    roles: ["roles"],
    collaboration: ["handoffs"],
    mobile: ["device-pairing", "pairing", "mobile"],
    sharing: ["share-preview"],
    agents: ["local-agents"],
    a2a: ["a2a-agent"],
  };
  for (const [path, names] of Object.entries(manuals)) {
    await page.goto(origin + "/docs/guide/" + path);
    for (const value of ["dark", "light"]) {
      await selectTheme(value === "dark" ? "暗色" : "亮色");
      for (const name of names) await checkShot("article", name, value);
    }
  }
  checks.push("Guide screenshots have matching dark and light originals");
  for (const [width, height] of [
    [1280, 720],
    [320, 640],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(origin);
    const gallery = page.locator(".home-gallery");
    await checkShot(".home-gallery", "workbench-preview", "light");
    const landscape = await gallery
      .locator(".gallery-landscape")
      .evaluate((element) => getComputedStyle(element).backgroundImage);
    assert.match(landscape, width <= 720 ? /dawn-720-[^/]+\.webp/ : /dawn-1440-[^/]+\.webp/);
    if (width === 320) {
      assert.match(await page.locator(hero).evaluate((image) => image.currentSrc), /-480\.webp$/);
    }
    assert.equal(await page.evaluate(() => scrollY), 0);
    await gallery.evaluate((el) => {
      el.addEventListener(
        "click",
        () => {
          document.addEventListener("scrollend", () => (el.dataset.scrollSettled = "true"), {
            once: true,
          });
        },
        { capture: true, once: true },
      );
    });
    await gallery.getByRole("tab", { name: "Lumo 管家" }).click();
    await checkShot(".home-gallery", "butler-work", "light");
    await gallery.evaluate((el) =>
      Promise.all(
        el
          .querySelector(".gallery-progress span")
          .getAnimations()
          .map((a) => a.finished),
      ),
    );
    await page.waitForFunction(() => {
      const header = document.querySelector(".site-header").getBoundingClientRect();
      const gallery = document.querySelector(".home-gallery");
      const tabs = gallery.getBoundingClientRect();
      const shot = document.querySelector(".home-gallery .product-shot").getBoundingClientRect();
      return (
        gallery.dataset.scrollSettled === "true" &&
        Math.abs(tabs.top - header.bottom - 20) < 2 &&
        shot.bottom <= innerHeight
      );
    });
    assert.equal(
      await gallery
        .locator(".gallery-progress span")
        .evaluate((el) => Math.round(new DOMMatrix(getComputedStyle(el).transform).a * 6)),
      2,
    );
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const galleryY = await page.evaluate(() => scrollY);
    await page.mouse.move(width / 2, height / 2);
    await page.mouse.wheel(0, -160);
    await page.waitForFunction((start) => scrollY < start - 100, galleryY);
    assert.equal(
      await gallery.getByRole("tab", { name: "Lumo 管家" }).getAttribute("aria-selected"),
      "true",
    );
  }
  checks.push(
    "Gallery scrolls under the sticky header with the selected image in view and leaves manual scrolling available",
    "The small viewport uses a 720px landscape and a 480px first capture",
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(origin);
  const tabs = page.getByRole("tablist", { name: "工作台实拍" });
  await tabs.getByRole("tab", { name: "工作台" }).focus();
  for (const name of [
    "workbench-preview",
    "butler-work",
    "team-console",
    "task-board",
    "roles",
    "device-pairing",
  ]) {
    if (name !== "workbench-preview") await page.keyboard.press("ArrowRight");
    await checkShot(".home-gallery", name, "light");
    assert.equal(await tabs.locator("[aria-selected=true]").count(), 1);
    assert.equal(
      await page.getByRole("tabpanel").evaluate((el) => getComputedStyle(el).animationName),
      "none",
    );
  }
  const galleryTop = await page
    .locator(".home-gallery")
    .evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(Math.abs(galleryTop - 88) < 2, "Keyboard navigation positions the gallery");
  checks.push("Six keyboard-accessible screenshot tabs with reduced-motion support");
  const agents = page.locator(".home-agents");
  const track = agents.locator(".agent-track");
  assert.equal(await track.evaluate((el) => el.getAnimations().length), 0);
  assert.equal(await agents.locator(".agent-list:visible").count(), 1);
  assert.equal(await agents.getByRole("button").count(), 0);
  async function checkHome(name, scheme, locale) {
    await checkShot(".home-gallery", name, scheme, locale);
    await checkShot(".home-assistant", "butler", scheme, locale);
    await checkShot(".home-mobile", "mobile", scheme, locale);
    const landscape = await page
      .locator(".gallery-landscape")
      .evaluate((el) => getComputedStyle(el).backgroundImage);
    assert.match(
      landscape,
      scheme === "light" ? /dawn-1440-[^/]+\.webp/ : /night-1440-[^/]+\.webp/,
    );
  }
  await checkHome("device-pairing", "light");
  await selectTheme("暗色");
  await checkHome("device-pairing", "dark");
  await page.reload();
  await checkHome("workbench-preview", "dark");
  await tabs.getByRole("tab", { name: "Lumo 管家" }).click();
  await checkHome("butler-work", "dark");
  await selectTheme("跟随系统");
  await checkHome("butler-work", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await checkHome("butler-work", "dark");
  await page.getByRole("combobox", { name: "网站语言" }).click();
  await page.getByRole("option", { name: "English" }).click();
  await checkHome("butler-work", "dark", "en");
  await page.getByRole("tab", { name: "Workbench", exact: true }).click();
  await checkHome("workbench-preview", "dark", "en");
  const assistantGuide = page
    .getByRole("region", { name: "Lumo Assistant" })
    .getByRole("link", { name: "Read the Assistant guide" });
  assert.equal(await assistantGuide.getAttribute("href"), "/docs/guide/butler");
  checks.push(
    "Desktop, Lumo Assistant, mobile, full-size links and landscape follow theme and language changes",
  );

  const autoplayPage = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    colorScheme: "dark",
  });
  try {
    await autoplayPage.clock.install();
    await autoplayPage.route(starsRoute, (route) => route.fulfill({ json: { count: 1 } }));
    autoplayPage.on("pageerror", (error) => errors.push(error.message));
    await autoplayPage.goto(origin);
    const tour = autoplayPage.locator(".home-gallery");
    const frame = (shot) => tour.locator(`[data-shot="${shot}"]:not([data-loading])`);
    await frame("workbench-preview").waitFor();
    await autoplayPage.evaluate(() =>
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }),
    );
    await autoplayPage.waitForFunction(
      () => document.querySelector(".gallery-landscape").getBoundingClientRect().bottom <= 0,
    );
    await autoplayPage.waitForTimeout(120);
    await autoplayPage.clock.runFor(100);
    await autoplayPage.clock.fastForward(5200);
    assert.equal(
      await frame("workbench-preview").count(),
      1,
      await tour.locator(".gallery-screen .product-shot").getAttribute("data-shot"),
    );
    await tour.evaluate((gallery) =>
      gallery.scrollIntoView({ block: "start", behavior: "instant" }),
    );
    await autoplayPage.clock.runFor(100);
    await autoplayPage.clock.fastForward(5200);
    await frame("workbench").waitFor();
    await tour.getByRole("button", { name: "Pause preview" }).click();
    await autoplayPage.clock.fastForward(5200);
    assert.equal(await frame("workbench").count(), 1);
    await tour.getByRole("button", { name: "Play preview" }).press("Enter");
    for (const shot of [
      "butler-work",
      "butler",
      "team-console",
      "handoffs",
      "task-board",
      "new-task",
      "roles",
      "workflow-assign",
      "device-pairing",
      "pairing",
      "mobile",
      "workbench-preview",
      "workbench",
    ]) {
      await autoplayPage.clock.runFor(100);
      await autoplayPage.clock.fastForward(5200);
      const capture = frame(shot);
      await capture.waitFor();
      assert.equal(await capture.getAttribute("href"), `/captures/${shot}-en-dark.webp`);
      if (shot === "mobile") {
        await tour.getByRole("tabpanel").click({ position: { x: 5, y: 4 } });
        assert.equal(await tour.getByRole("button", { name: "Pause preview" }).count(), 1);
      }
    }
    checks.push(
      "Visible gallery automatically loops through six capabilities, pauses offscreen or on request, and resumes by keyboard",
    );
  } finally {
    await autoplayPage.close();
  }

  const slowScenePage = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    colorScheme: "dark",
  });
  try {
    await slowScenePage.clock.install();
    await slowScenePage.route(starsRoute, (route) => route.fulfill({ json: { count: 1 } }));
    // Leave the last image request pending without a load or error event.
    await slowScenePage.route("**/captures/mobile-en-dark*.webp", () => {});
    slowScenePage.on("pageerror", (error) => errors.push(error.message));
    await slowScenePage.goto(origin);
    const tour = slowScenePage.locator(".home-gallery");
    await tour.getByRole("tab", { name: "Mobile access" }).click();
    for (const shot of ["device-pairing", "pairing"]) {
      await tour.locator(`[data-shot="${shot}"]:not([data-loading])`).waitFor();
      await slowScenePage.clock.runFor(150);
      await slowScenePage.clock.fastForward(5200);
    }
    await tour.locator('[data-shot="mobile"][data-loading]').waitFor();
    await slowScenePage.clock.runFor(150);
    await slowScenePage.clock.fastForward(12_500);
    await tour.locator('[data-shot="workbench-preview"]:not([data-loading])').waitFor();
    checks.push("Gallery wraps back to the first capture even when the final image stalls");
  } finally {
    await slowScenePage.close();
  }

  const touchPage = await browser.newPage({
    viewport: { width: 320, height: 640 },
    locale: "zh-CN",
    colorScheme: "light",
    reducedMotion: "reduce",
    hasTouch: true,
  });
  try {
    await touchPage.clock.install();
    await touchPage.route(starsRoute, (route) => route.fulfill({ json: { count: 1 } }));
    touchPage.on("pageerror", (error) => errors.push(error.message));
    await touchPage.goto(origin);
    const tour = touchPage.locator(".home-gallery");
    await tour.getByRole("tab", { name: "移动连接" }).tap();
    const initial = tour.locator('[data-shot="device-pairing"]:not([data-loading])');
    await initial.waitFor();
    const stage = await tour.locator(".gallery-screen").boundingBox();
    await touchPage.clock.fastForward(5200);
    assert.equal(await initial.count(), 1);
    await tour.getByRole("button", { name: "播放演示" }).tap();
    for (const shot of ["pairing", "mobile"]) {
      await touchPage.clock.runFor(100);
      await touchPage.clock.fastForward(5200);
      const capture = tour.locator(`[data-shot="${shot}"]:not([data-loading])`);
      await capture.waitFor();
      assert.equal(await capture.getAttribute("href"), `/captures/${shot}-zh-CN-light.webp`);
      assert.equal((await tour.locator(".gallery-screen").boundingBox()).height, stage.height);
      assert.ok(await touchPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    checks.push(
      "Reduced motion stays still by default; touch can play phone captures at 320px without shifting the stage",
    );
  } finally {
    await touchPage.close();
  }

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await agents.evaluate((el) => el.scrollIntoView({ block: "center" }));
  assert.equal(await agents.getByRole("link").count(), 14);
  assert.equal(await track.locator('a:not([tabindex="-1"])').count(), 14);
  const layout = () =>
    agents.evaluate((el) => [
      el.getBoundingClientRect().height,
      el.nextElementSibling.getBoundingClientRect().top,
      el.querySelector("img").getBoundingClientRect().top,
    ]);
  const before = await layout();
  const agentWindow = await agents.locator(".agent-window").boundingBox();
  await page.mouse.move(
    agentWindow.x + agentWindow.width / 2,
    agentWindow.y + agentWindow.height / 2,
  );
  const positionBeforeHover = await track.evaluate((el) => el.getBoundingClientRect().left);
  await page.waitForFunction(
    (left) => document.querySelector(".agent-track").getBoundingClientRect().left < left - 4,
    positionBeforeHover,
  );
  await agents.getByRole("button", { name: "Pause agent scrolling" }).click();
  await page.mouse.move(0, 0);
  await track.evaluate(async (el) => {
    const [animation] = el.getAnimations();
    await animation.ready;
    if (animation.playState !== "paused") throw Error("Agent list did not pause");
    const duration = animation.effect.getTiming().duration;
    animation.currentTime = duration - 1;
    const end = el.lastElementChild.getBoundingClientRect().left;
    animation.currentTime = duration;
    const start = el.firstElementChild.getBoundingClientRect().left;
    if (Math.abs(end - start) > 1) throw Error("Gap in the agent loop");
  });
  await agents.getByRole("button", { name: "Resume agent scrolling" }).click();
  await page.waitForFunction(() => {
    const [loop] = document.querySelector(".agent-track").getAnimations();
    return loop.currentTime > loop.effect.getTiming().duration;
  });
  assert.deepEqual(await layout(), before);
  checks.push(
    "Agent marquee moves under the cursor, loops, and pauses without layout shifts or duplicate tab stops",
  );
  const workflow = page.locator("#workflow");
  const walkViewport = workflow.locator(".walk-viewport");
  const steps = workflow.locator(".walk-step");
  const shots = ["workflow-start", "workflow-assign", "workflow-progress", "workflow-handoff"];
  const guideSections = ["launch", "assign", "progress", "handoff"];
  const { top, distance, headerBottom, pinTop } = await workflow.evaluate((section) => {
    const header = document.querySelector(".site-header").getBoundingClientRect();
    const viewport = section.querySelector(".walk-viewport");
    const pinTop = parseFloat(getComputedStyle(viewport).top);
    const bounds = section.getBoundingClientRect();
    return {
      top: Math.round(scrollY + bounds.top - pinTop),
      distance: bounds.height - viewport.getBoundingClientRect().height,
      headerBottom: header.bottom,
      pinTop,
    };
  });
  assert.ok(distance > 0, "Workflow provides a native scroll distance");
  const stepCenter = (index) => Math.round(top + ((index + 0.5) * distance) / shots.length);
  const scrollTo = (y) => page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), y);
  const waitForScroll = (y) => page.waitForFunction((top) => Math.abs(scrollY - top) <= 2, y);
  const waitForNewGesture = () => page.waitForTimeout(220);
  const wheelTo = async (y) => {
    await waitForNewGesture();
    const current = await page.evaluate(() => scrollY);
    await page.mouse.wheel(0, y - current);
    await waitForScroll(y);
  };
  const checkProgress = async (position) => {
    const progress = Math.max(0, Math.min(1, (position - top) / distance));
    await page.waitForFunction((expected) => {
      const element = document.querySelector(".walk-progress");
      const scale = new DOMMatrix(getComputedStyle(element).transform).d;
      return Math.abs(scale - expected) < 0.01;
    }, progress);
  };
  const checkStep = async (index) => {
    await checkShot(".walk-stage", shots[index], "dark", "en");
    assert.equal(await steps.nth(index).getAttribute("data-active"), "true");
    assert.equal(
      await walkViewport.getByRole("link", { name: / · Guide$/ }).getAttribute("href"),
      "/docs/guide/collaboration#" + guideSections[index],
    );
  };
  const checkPinned = async () => {
    const bounds = await walkViewport.boundingBox();
    const heading = await workflow.getByRole("heading", { level: 2 }).boundingBox();
    const content = await workflow.locator(".home-walk").boundingBox();
    assert.ok(Math.abs(bounds.y - pinTop) <= 1);
    const topGap = heading.y - headerBottom;
    const bottomGap = 900 - content.y - content.height;
    assert.ok(Math.abs(topGap - bottomGap) <= 2, "Workflow is centered below the header");
    assert.ok(heading.y - bounds.y <= 44, "Workflow heading stays close to the section start");
    assert.ok(bounds.y + bounds.height - (content.y + content.height) <= 44);
  };
  await scrollTo(top - 60);
  await page.waitForFunction(() =>
    document.querySelector(".walk-viewport")?.style.getPropertyValue("--walk-scroll-progress"),
  );
  const previewBounds = await workflow.locator(".walk-stage").boundingBox();
  await page.mouse.move(
    previewBounds.x + previewBounds.width / 2,
    previewBounds.y + previewBounds.height / 2,
  );
  await wheelTo(top + 8);
  await checkStep(0);
  await checkPinned();
  await checkProgress(top + 8);
  for (const delta of [4, 5, 7, 8]) await page.mouse.wheel(0, delta);
  await waitForScroll(top + 32);
  await checkProgress(top + 32);
  await checkStep(0);
  for (const index of [1, 2, 3]) {
    await wheelTo(stepCenter(index));
    await checkStep(index);
    await checkPinned();
    await checkProgress(stepCenter(index));
  }
  assert.ok((await page.locator(".home-mobile").boundingBox()).y < 900);
  const afterWorkflow = Math.ceil(top + distance + 80);
  await wheelTo(afterWorkflow);
  await checkProgress(afterWorkflow);
  assert.ok((await walkViewport.boundingBox()).y < pinTop - 70);
  await wheelTo(stepCenter(3));
  await checkStep(3);
  await checkPinned();
  const stepList = await workflow.locator(".walk-steps").boundingBox();
  await page.mouse.move(stepList.x + stepList.width / 2, stepList.y + stepList.height / 2);
  for (const index of [2, 1, 0]) {
    await wheelTo(stepCenter(index));
    await checkStep(index);
    await checkPinned();
    await checkProgress(stepCenter(index));
  }
  await wheelTo(top - 60);
  assert.ok((await walkViewport.boundingBox()).y > pinTop + 50);

  const fling = async (direction, expectedStep) => {
    await waitForNewGesture();
    for (const delta of [distance * 2, 155, -3, 80, -2, 40, 12]) {
      await page.mouse.wheel(0, delta * direction);
    }
    await checkStep(expectedStep);
    await checkPinned();
  };
  for (const index of [0, 1, 2, 3]) await fling(1, index);
  await wheelTo(afterWorkflow);
  assert.ok((await walkViewport.boundingBox()).y < pinTop - 70);
  for (const index of [3, 2, 1, 0]) await fling(-1, index);
  await wheelTo(top - 60);
  assert.ok((await walkViewport.boundingBox()).y > pinTop + 50);

  await scrollTo(stepCenter(1));
  await waitForNewGesture();
  await page.mouse.wheel(0, distance * 2);
  await steps.nth(2).locator('button[aria-pressed="true"]').waitFor();
  await page.mouse.wheel(0, -distance * 2);
  await checkStep(1);
  await checkPinned();

  await scrollTo(stepCenter(0));
  await steps.nth(1).getByRole("button").click();
  await waitForScroll(stepCenter(1));
  await checkStep(1);
  await steps.nth(3).getByRole("button").press("Enter");
  await checkStep(3);
  assert.equal(await steps.nth(3).getByRole("button").getAttribute("aria-pressed"), "true");
  for (const [width, height] of [
    [1440, 980],
    [1440, 2670],
    [1024, 768],
  ]) {
    await page.setViewportSize({ width, height });
    const left = await page.locator(".walk-steps").boundingBox();
    const right = await page.locator(".walk-stage").boundingBox();
    assert.ok(Math.abs(left.y - right.y) < 2 && Math.abs(left.height - right.height) < 2);
    assert.ok(left.height < 600, "Steps should not expand with window height");
  }
  checks.push("Workflow steps and images stay aligned in tall and landscape browser windows");
  await page.setViewportSize({ width: 1024, height: 600 });
  assert.notEqual(await walkViewport.evaluate((el) => getComputedStyle(el).position), "sticky");
  await steps.nth(0).getByRole("button").click();
  await checkStep(0);
  await page.setViewportSize({ width: 900, height: 900 });
  await page.locator(".walk-stage").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".walk-inline:visible").count(), 4);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(".walk-stage").waitFor({ state: "hidden" });
  assert.equal(await page.locator(".walk-inline:visible").count(), 4);
  checks.push(
    "Workflow animation initializes near the section after being deferred on the first screen",
    "Workflow follows real page scroll and tracks small deltas over both the preview and step list",
    "A large wheel gesture and its momentum tail visit one workflow step before the next gesture, in both directions",
    "Workflow stays readable on short and narrow screens and with reduced motion enabled",
  );
  assert.deepEqual(errors, []);
  await writeFile(
    resolve(output, "website-loading-verification.json"),
    JSON.stringify({ passed: true, checks, errors }, null, 2),
  );
  console.log("PASS", checks);
} finally {
  await browser.close();
  server.close();
}
