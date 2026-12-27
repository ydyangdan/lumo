import { chromium } from "playwright";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const results = [];
const origin = process.env.LUMO_WEB_URL || "http://127.0.0.1:1430";
const output = resolve(process.env.LUMO_WEB_QA_OUTPUT || "work/deploy");
const filingMode = process.env.VITE_LUMO_FILING_MODE !== "false";
const platformFeatures =
  process.argv.includes("--platform-features") ||
  (!filingMode && process.env.VITE_LUMO_PUBLIC_PLATFORM_FEATURES === "true");
const marketplace =
  process.argv.includes("--marketplace") ||
  (!filingMode && process.env.VITE_LUMO_PUBLIC_MARKETPLACE === "true");
const sponsorLink = !filingMode && process.env.VITE_LUMO_PUBLIC_SPONSOR_LINK === "true";
await mkdir(join(output, "screenshots"), { recursive: true });

const plugin = {
  id: "lumo.knowledge-studio",
  official: true,
  author: "管理员",
  version: "0.1.3",
  packageName: "@lumo-app/knowledge-studio",
  manifest: {
    name: "知识空间",
    description:
      "把文档、网页和想法连接起来。导入知识、混合检索、追溯来源，并整理成可交给 Agent 的笔记。",
  },
};
const teamPlugin = {
  ...plugin,
  id: "lumo.team-console",
  packageName: "@lumo-app/team-console",
  manifest: { name: "协作控制台" },
};

async function checkBounds(page) {
  const overflow = await page.evaluate(() => {
    const elements = document.querySelectorAll(
      "main :is(input, a, button, h1, h2, code), [role=dialog] :is(input, textarea, button, code)",
    );
    return [
      ...(document.documentElement.scrollWidth > innerWidth + 1 ? ["document"] : []),
      ...[...elements]
        .filter((element) => {
          const { left, right, width } = element.getBoundingClientRect();
          return width > 0 && (left < -1 || right > window.innerWidth + 1);
        })
        .map((element) => element.outerHTML.slice(0, 160)),
    ];
  });
  assert.deepEqual(
    overflow,
    [],
    `clipped content on ${page.url()} at ${page.viewportSize().width}px`,
  );
}

async function checkMarket(page, width) {
  await page.setViewportSize({ width, height: 852 });
  await page.emulateMedia({ colorScheme: width % 2 ? "dark" : "light" });
  await page.goto(origin + "/plugins");
  if (!marketplace) {
    await page.waitForURL(origin + "/");
    await page.locator("main h1").first().waitFor();
    assert.equal(await page.locator('a[href="/plugins"]').count(), 0);
    results.push({ width, redirected: true });
    return;
  }
  const search = page.getByRole("searchbox", { name: "搜索插件" });
  await page.getByRole("heading", { name: "知识空间", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("heading", { name: "协作控制台", exact: true }).count(),
    Number(platformFeatures),
  );
  await search.fill("  KNOWLEDGE-STUDIO  ");
  const result = page.locator(".market-card");
  await result.waitFor();
  const metrics = await result.evaluate((card) => {
    const box = (selector) => card.querySelector(selector).getBoundingClientRect();
    const name = box("h2");
    const badge = box(".plugin-verified");
    const icon = box(".plugin-emblem");
    const text = box(".plugin-byline span");
    const link = box(".plugin-byline a");
    const install = box("button");
    return {
      row: card.getBoundingClientRect().width,
      input: document.querySelector(".market-toolbar input").getBoundingClientRect().width,
      titleFits: icon.right < name.left && (name.right < badge.left || name.bottom <= badge.top),
      metaFits: text.right < link.left || text.bottom <= link.top,
      actionFits: name.right < install.left || name.bottom <= install.top,
    };
  });
  assert.ok(metrics.titleFits && metrics.metaFits && metrics.actionFits, `row overlap at ${width}`);
  assert.ok(metrics.input > 80);
  if (width <= 680) assert.ok(metrics.row >= width * 0.9);
  const disclosure = result.getByRole("button", { name: "如何安装 知识空间" });
  await disclosure.click();
  await result.getByText(plugin.packageName, { exact: true }).waitFor();
  assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
  assert.equal(
    await result.getByRole("link", { name: "npm" }).getAttribute("href"),
    "https://www.npmjs.com/package/" + plugin.packageName,
  );
  await checkBounds(page);
  await page.screenshot({
    path: join(output, "screenshots", `market-${width}.png`),
    fullPage: true,
  });
  await search.fill("没有这个插件");
  await page.getByText("没有匹配的插件", { exact: true }).waitFor();
  await page.getByRole("button", { name: "清除筛选" }).click();
  assert.equal(await search.inputValue(), "");
  assert.equal(await page.locator(".market-card").count(), platformFeatures ? 2 : 1);
  assert.equal(
    await page.getByRole("link", { name: "发布插件", exact: true }).count(),
    Number(platformFeatures),
  );
  results.push({ width, ...metrics });
}

async function checkPublisher(page) {
  if (!platformFeatures) {
    await page.goto(origin + "/console");
    await page.waitForURL(origin + (marketplace ? "/plugins" : "/"));
    return;
  }
  await page.route("**/v1/auth/me", (route) =>
    route.fulfill({ json: { user: { id: "qa", name: "验收用户", role: "publisher" } } }),
  );
  const releases = [{ ...plugin, releaseStatus: "published", notes: "已上线" }];
  let submission;
  await page.route("**/v1/publisher/plugins", (route) => {
    if (route.request().method() === "POST") {
      submission = route.request().postDataJSON();
      if (submission.version === plugin.version)
        return route.fulfill({ status: 409, json: { error: "该版本已经提交，版本不可覆盖" } });
      releases.unshift({ ...plugin, ...submission, releaseStatus: "pending" });
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { plugins: releases } });
  });
  await page.setViewportSize({ width: 360, height: 760 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(origin + "/console");
  await page.getByRole("heading", { name: "我的插件", exact: true }).waitFor();
  const search = page.getByRole("searchbox", { name: "搜索我的插件" });
  const plugins = page.getByRole("region", { name: "我的插件列表" });
  await plugins.waitFor();
  await search.fill("没有这个插件");
  await page.getByRole("heading", { name: "没有匹配的插件" }).waitFor();
  await search.fill("knowledge-studio");
  const trigger = plugins.getByRole("button", { name: "提交新版本" });
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: "提交新版本" });
  assert.equal(await dialog.getByLabel("npm 包名").inputValue(), plugin.packageName);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(
    (button) => document.activeElement === button,
    await trigger.elementHandle(),
  );
  await trigger.click();
  await checkBounds(page);
  await dialog.getByLabel("具体版本").fill(plugin.version);
  await dialog.getByLabel("更新说明").fill("改进搜索");
  await dialog.getByRole("button", { name: "提交审核" }).click();
  await dialog.getByRole("alert").getByText("该版本已经提交，版本不可覆盖").waitFor();
  await dialog.getByLabel("具体版本").fill("0.1.4");
  await dialog.getByRole("button", { name: "提交审核" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(submission, {
    packageName: plugin.packageName,
    version: "0.1.4",
    notes: "改进搜索",
  });
  await plugins.getByRole("button", { name: "版本记录 · 2" }).click();
  await plugins.getByText("改进搜索").waitFor();
  await plugins.getByText("已上线").waitFor();
  assert.equal(await plugins.getByRole("article").count(), 1);
  await checkBounds(page);
  await page.getByRole("button", { name: "已发布" }).click();
  await page.getByRole("heading", { name: "没有匹配的插件" }).waitFor();
  await page.getByRole("button", { name: "待审核" }).click();
  await plugins.waitFor();
}

async function checkEnglishDirectory() {
  const page = await browser.newPage({
    locale: "en",
    colorScheme: "dark",
    viewport: { width: 320, height: 800 },
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    if (marketplace) {
      await page.route("**/v1/plugins", (route) => route.fulfill({ json: { plugins: [plugin] } }));
      await page.goto(origin + "/plugins");
      await page.getByRole("heading", { name: "Knowledge Space" }).waitFor();
      await page.getByRole("searchbox", { name: "Search plugins" }).fill("administrator");
      await page.getByText("Administrator · v" + plugin.version).waitFor();
      await checkBounds(page);
      await page.getByRole("button", { name: "Community plugins" }).click();
      await page.getByText("No matching plugins").waitFor();
    }
    const sponsor = {
      id: 1,
      name: "Example",
      description: "提供 OpenAI 和 Anthropic 兼容接口的模型 API 服务。",
      url: "https://example.com",
      imageUrl: "",
    };
    await page.route("**/v1/sponsors", (route) =>
      route.fulfill({ json: { sponsors: [sponsor], supporters: [] } }),
    );
    await page.goto(origin + "/sponsors");
    await page.getByText("Provides model APIs compatible with OpenAI and Anthropic.").waitFor();
    assert.equal(
      await page.locator('meta[name="robots"][content="noindex"]').count(),
      Number(!sponsorLink),
    );
    await checkBounds(page);
    assert.equal(
      await page.getByRole("link", { name: "Visit the Example website" }).getAttribute("href"),
      sponsor.url,
    );
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

try {
  const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/v1/plugins**", (route) =>
    route.fulfill({ json: { plugins: [plugin, teamPlugin] } }),
  );
  for (const width of [320, 393, 430, 600, 768, 1280]) await checkMarket(page, width);
  for (const path of ["/", "/download", "/connect", "/plugins", "/docs/guide"]) {
    await page.goto(origin + path);
    const footer = page.locator("footer.site-footer");
    await footer.getByRole("link", { name: "蜀ICP备2026068073号-1", exact: true }).waitFor();
    assert.equal(await footer.count(), 1);
    const navigation = page.locator("#site-navigation");
    for (const [target, enabled] of [
      ["/docs/guide", true],
      ["/connect", true],
      ["/download", true],
      ["/plugins", marketplace],
      ["/docs/plugins", platformFeatures],
      ["/console", platformFeatures],
      ["/sponsors", sponsorLink],
    ]) {
      assert.equal(await navigation.locator(`a[href="${target}"]`).count(), Number(enabled));
    }
    for (const [target, enabled] of [
      ["/plugins", marketplace],
      ["/docs/plugins", platformFeatures],
      ["/console", platformFeatures],
    ]) {
      assert.equal(await footer.locator(`a[href="${target}"]`).count(), Number(enabled));
    }
    assert.equal(await page.locator('a[href="/sponsors"]').count(), sponsorLink ? 2 : 0);
    assert.equal(
      await footer.getByRole("link", { name: "管理中心", exact: true }).count(),
      Number(platformFeatures),
    );
    if (path === "/docs/guide")
      await page.getByRole("heading", { name: "Lumo 使用指南", exact: true }).waitFor();
  }
  await page.goto(origin + "/");
  await page.getByRole("heading", { name: "让你的 Agent 一起工作", exact: true }).waitFor();
  const gallery = page.locator(".home-gallery");
  await gallery.getByRole("tab", { name: "团队执行台" }).click();
  await gallery.locator('a[data-shot="team-console"]').waitFor();
  await gallery.getByRole("tab", { name: "角色配置" }).click();
  await gallery.locator('a[data-shot="roles"]').waitFor();
  const workflow = page.locator("#workflow");
  await workflow.getByRole("heading", { name: "从分工到交付", exact: true }).waitFor();
  assert.equal(await workflow.locator(".walk-step").count(), 4);
  assert.match(await workflow.locator("#walk-description-3").innerText(), /共享交接/);
  await page.locator('.home-mobile a[data-shot="mobile"]').waitFor();
  await page.goto(origin + "/connect");
  await page.locator('main a[data-shot="mobile"]').waitFor();
  await page.goto(origin + "/docs/guide");
  await page.locator('.guide-article a[data-shot="workbench"]').waitFor();
  for (const [chapter, title] of [
    ["roles", "创建与设置角色"],
    ["collaboration", "角色模式与自动协作"],
    ["plugins", "插件与工具扩展"],
    ["mobile", "手机和平板连接"],
  ]) {
    await page.locator(`.guide-chapters a[href="/docs/guide/${chapter}"]`).click();
    await page.getByRole("heading", { name: title, level: 1, exact: true }).waitFor();
  }
  await page.locator('.guide-article a[data-shot="mobile"]').waitFor();
  for (const name of ["README.md", "README.zh-CN.md"]) {
    assert.match(
      await readFile(new URL(`../${name}`, import.meta.url), "utf8"),
      /\]\(https:\/\/lumo\.org\.cn\/sponsors\)/,
    );
  }
  await page.goto(origin + "/docs/plugins");
  await page.waitForURL(origin + (platformFeatures ? "/docs/plugins" : "/docs/guide"));
  await page
    .getByRole("heading", {
      name: platformFeatures ? "Lumo 插件开发指南" : "Lumo 使用指南",
      exact: true,
    })
    .first()
    .waitFor();
  await checkPublisher(page);
  await checkEnglishDirectory();
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "market-responsive-result.json"),
    JSON.stringify({ passed: true, platformFeatures, marketplace, results }, null, 2),
  );
  console.log("PASS marketplace, publisher console, public links and collaboration content", {
    marketplace,
    platformFeatures,
  });
} finally {
  await browser.close();
}
