import { build } from "vite";
import { chromium } from "playwright";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, extname, join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { createApp } from "../apps/server/src/app.ts";
import { database } from "../apps/server/src/database.ts";
const temp = await mkdtemp(join(tmpdir(), "lumo-admin-qa-"));
const artifacts = resolve(process.env.LUMO_ADMIN_QA_OUTPUT || "work/deploy");
const output = join(temp, "dist");
await mkdir(join(artifacts, "screenshots"), { recursive: true });
const dbFile = join(temp, "db.sqlite");
const admin = { email: "qa-admin@lumo.test", password: "qa-only-admin-password" };
const allowed = [];
const app = await createApp({ database: dbFile, admin, origins: allowed, production: false });
app.get("/admin/*", async (req, reply) => {
  let path = resolve(output, "." + req.url.split("?")[0].slice("/admin".length));
  if (!path.startsWith(output + "/")) path = join(output, "index.html");
  try {
    const data = await readFile(path);
    reply.type(
      { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" }[extname(path)] ||
        "application/octet-stream",
    );
    return data;
  } catch {
    return reply.type("text/html").send(await readFile(join(output, "index.html")));
  }
});
await app.listen({ host: "127.0.0.1", port: 0 });
const origin = `http://127.0.0.1:${app.server.address().port}`;
allowed.push(origin);
const db = database(dbFile),
  owner = db.prepare("SELECT id FROM users WHERE email=?").get(admin.email).id;
const manifest = JSON.parse(await readFile("plugins/knowledge-studio/lumo.plugin.json", "utf8"));
db.prepare("INSERT INTO plugins VALUES(?,?,?,?,?,?,?)").run(
  manifest.id,
  "@lumo-app/knowledge-studio",
  owner,
  1,
  "published",
  Date.now(),
  Date.now(),
);
for (const [i, version] of ["0.1.1", "0.1.2", "0.1.3"].entries())
  db.prepare(
    "INSERT INTO releases(plugin_id,version,manifest,tarball,integrity,status,notes,created) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    manifest.id,
    version,
    JSON.stringify({ ...manifest, version }),
    "https://registry.npmjs.org/qa.tgz",
    "sha512-fixture",
    i === 0 ? "withdrawn" : "published",
    "版本说明 " + version,
    Date.now() + i,
  );
const issueId = randomUUID();
const logs = '{"event":"qa-only-diagnostic","ok":true}';
const screenshotData = await readFile("packages/web-shared/assets/lumo-icon.png", "base64");
assert.equal(
  (
    await app.inject({
      method: "POST",
      url: "/v1/feedback",
      headers: { "x-lumo-client": "desktop" },
      payload: {
        id: issueId,
        description: "反馈表格与弹窗验收：打开之后查看完整内容。",
        version: "0.1.6",
        platform: "macos",
        logs: { text: logs, start: Date.now() - 60000, end: Date.now(), truncated: false },
        images: Array.from({ length: 5 }, (_, index) => ({
          name: `QA attachment ${index + 1}.png`,
          mime: "image/png",
          data: screenshotData,
        })),
      },
    })
  ).statusCode,
  202,
);
process.env.VITE_LUMO_API = origin;
await build({
  root: resolve("apps/admin"),
  configFile: resolve("apps/admin/vite.config.ts"),
  base: "/admin/",
  envDir: false,
  build: { outDir: output, emptyOutDir: true },
});
let browser, qaPage;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  qaPage = page;
  const errors = [];
  const workspaceRequests = [];
  const attachmentRequests = new Set();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/\/admin\/assets\/(AdminWorkspace|Feedback|ChartRenderer|zrender)-.+\.js$/.test(pathname))
      workspaceRequests.push(pathname);
    if (pathname.startsWith(`/v1/admin/feedback/${issueId}/images/`))
      attachmentRequests.add(pathname);
  });
  await page.goto(origin + "/admin/");
  await page.getByLabel("管理员账号").waitFor();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator('html[data-theme="dark"]').waitFor();
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator('html[data-theme="light"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  assert.deepEqual(workspaceRequests, [], "Sign-in requests only the login bundle");
  await page.screenshot({ path: join(artifacts, "screenshots/admin-login.png") });
  await page.getByLabel("管理员账号").fill(admin.email);
  await page.locator("input[name=password]").fill(admin.password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.getByRole("heading", { name: "数据概览", exact: true }).waitFor();
  assert.equal((await page.locator(".admin-nav .brand-word").innerText()).trim(), "Lumo");
  await page.getByText("当前范围尚未收到匿名统计", { exact: true }).waitFor();
  const userEstimate = page.locator(".metric-grid article").first();
  assert.equal(await page.locator(".metric-grid article").count(), 5);
  assert.equal(await page.locator(".user-estimates-card").count(), 0);
  assert.equal(await userEstimate.locator("strong").innerText(), "0 人");
  const batch = {
    installationId: "isolated-admin-qa-install",
    batchId: "isolated-admin-qa-batch",
    platform: "macos",
    metrics: {
      launch: 1,
      task_completed: 3,
      task_failed: 1,
      feature_task: 3,
      feature_team: 2,
      feature_schedule: 1,
      feature_plugin: 5,
      feature_knowledge: 4,
    },
  };
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await app.inject({ method: "POST", url: "/v1/telemetry", payload: batch })).statusCode,
      202,
    );
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const daily = db
    .prepare("SELECT registers FROM daily_sketches WHERE day=? AND platform=?")
    .get(today, "macos");
  db.prepare("INSERT INTO daily_sketches VALUES(?,?,?)").run(yesterday, "macos", daily.registers);
  db.prepare("INSERT INTO daily_stats VALUES(?,?,?,?)").run(
    yesterday,
    "active_installations",
    "macos",
    1,
  );
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await page.getByText("最近收到上报：", { exact: false }).waitFor();
  assert.equal(await userEstimate.locator("strong").innerText(), "约 1 人");
  await page.locator(".storage-details summary").click();
  await page.getByText(/用户量按匿名设备去重估算，以一人主要使用一台设备为假设/).waitFor();
  await page.locator(".storage-details summary").click();
  const completed = page.locator(".metric-grid article").filter({ hasText: "已完成任务" });
  assert.equal(await completed.locator("strong").innerText(), "3");
  assert.equal(
    await page.locator(".metric-grid article").first().locator("strong").innerText(),
    "约 1 人",
  );
  assert.equal(
    await page.locator(".metric-grid article").nth(1).locator("strong").innerText(),
    "1",
  );
  assert.equal(await page.getByText("控制中心", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Lumo 管理中心", { exact: true }).count(), 0);
  await page.locator(".trend-card .trend-plot svg").waitFor();
  const point = page.getByRole("slider", { name: "选择趋势日期", exact: true });
  await point.focus();
  await page.keyboard.press("End");
  await page
    .locator(".chart-reading")
    .getByText(`${today}（UTC） · 活跃用户：1 人（估计）`, { exact: true })
    .waitFor();
  assert.equal(await point.getAttribute("aria-valuetext"), today);
  await page.keyboard.press("ArrowLeft");
  await page
    .locator(".chart-reading")
    .getByText(`${yesterday}（UTC） · 活跃用户：1 人（估计）`, { exact: true })
    .waitFor();
  await page.keyboard.press("End");
  await page.getByRole("combobox", { name: "趋势指标" }).click();
  await page.getByRole("option", { name: "任务完成", exact: true }).click();
  await page
    .locator(".chart-reading")
    .getByText(`${today}（UTC） · 任务完成：3`, { exact: true })
    .waitFor();
  await page.getByRole("combobox", { name: "趋势指标" }).click();
  await page.getByRole("option", { name: "活跃安装量", exact: true }).click();
  await page
    .locator(".chart-reading")
    .getByText(`${today}（UTC） · 活跃安装量：1`, { exact: true })
    .waitFor();
  await page.getByRole("combobox", { name: "趋势指标" }).click();
  await page.getByRole("option", { name: "活跃用户", exact: true }).click();
  await page
    .locator(".chart-reading")
    .getByText(`${today}（UTC） · 活跃用户：1 人（估计）`, { exact: true })
    .waitFor();
  await page.locator(".trend-card .daily-data summary").click();
  const trend = page.locator(".trend-card");
  assert.equal(await trend.locator("tbody tr").count(), 10);
  await trend.getByRole("combobox", { name: "每页条数" }).click();
  await page.getByRole("option", { name: "50 条/页", exact: true }).click();
  assert.equal(await trend.locator("tbody tr").count(), 30);
  assert.equal(
    await page.locator(".trend-card tbody tr").last().locator("td").last().innerText(),
    "1",
  );
  await page.locator(".trend-card .daily-data summary").click();
  await page.locator(".platform-card summary").click();
  assert.equal(
    await page.locator(".platform-card thead th").count(),
    await page.locator(".platform-card tbody tr").first().locator("td").count(),
  );
  await page.locator(".platform-card summary").click();
  assert.equal(await page.locator(".analytics-primary-grid .analytics-chart svg").count(), 2);
  assert.equal(await page.locator(".analytics-secondary-grid .analytics-chart svg").count(), 2);
  await page.locator(".feature-card summary").click();
  assert.equal(await page.locator(".feature-card tbody tr").count(), 5);
  assert.equal(
    await page
      .locator(".feature-card tbody tr")
      .filter({ hasText: "插件打开" })
      .locator("td")
      .last()
      .innerText(),
    "5",
  );
  await page.locator(".feature-card summary").click();
  for (const range of [7, 90, 30]) {
    await page.getByRole("button", { name: `近 ${range} 天`, exact: true }).click();
    await page.waitForFunction(
      (n) =>
        document.querySelector(".analytics-content")?.getAttribute("aria-busy") === "false" &&
        document.querySelector(".metric-grid article > span")?.textContent?.includes(`近 ${n} 天`),
      range,
    );
    assert.equal(await userEstimate.locator("strong").innerText(), "约 1 人");
  }
  await page.getByRole("button", { name: "Windows", exact: true }).click();
  await page.getByText("当前范围尚未收到匿名统计", { exact: true }).waitFor();
  assert.equal(await userEstimate.locator("strong").innerText(), "0 人");
  await page.getByRole("button", { name: "全部平台", exact: true }).click();
  await page.locator(".feature-plot svg").waitFor();
  await page.evaluate(() => scrollTo(0, 0));
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(artifacts, "screenshots/admin-analytics.png") });
  await page.screenshot({
    path: join(artifacts, "screenshots/admin-user-estimates.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(artifacts, "screenshots/admin-dashboard-390.png") });
  await page.screenshot({
    path: join(artifacts, "screenshots/admin-analytics-390.png"),
    fullPage: true,
  });
  await page.getByRole("combobox", { name: "管理中心导航" }).click();
  await page.getByRole("option", { name: "插件管理", exact: true }).click();
  await page.getByRole("table", { name: "插件列表" }).waitFor();
  const mobilePluginAction = await page
    .getByRole("button", { name: "查看详情", exact: true })
    .boundingBox();
  assert(mobilePluginAction.x + mobilePluginAction.width <= 390);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.screenshot({ path: join(artifacts, "screenshots/admin-plugins-390.png") });
  await page.emulateMedia({ colorScheme: null, reducedMotion: null });
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.equal(await page.locator(".plugin-table tbody tr").count(), 1);
  await page.getByRole("button", { name: "查看详情", exact: true }).click();
  const plugin = page.getByRole("dialog", { name: "插件详情", exact: true });
  await plugin.waitFor();
  assert.equal(await plugin.locator("tbody tr").count(), 3);
  await plugin.getByRole("button", { name: "查看 / 审核", exact: true }).last().click();
  await page.getByRole("dialog", { name: /审核/ }).waitFor();
  await page.getByRole("button", { name: "关闭弹窗" }).click();
  await plugin.waitFor();
  await page.screenshot({ path: join(artifacts, "screenshots/admin-plugin-history.png") });
  await page.getByRole("button", { name: "关闭弹窗" }).click();
  const feedbackGate = Promise.withResolvers();
  await page.route("**/v1/admin/feedback?*", async (route) => {
    await feedbackGate.promise;
    await route.continue();
  });
  await page.getByRole("button", { name: "问题反馈", exact: true }).click();
  await page.locator(".feedback-table .skeleton-row").first().waitFor();
  await page.screenshot({ path: join(artifacts, "screenshots/admin-feedback-loading.png") });
  feedbackGate.resolve();
  await page.locator(".feedback-table tbody tr:not(.skeleton-row)").waitFor();
  await page.unroute("**/v1/admin/feedback?*");
  const refreshGate = Promise.withResolvers();
  await page.route("**/v1/admin/feedback?*", async (route) => {
    await refreshGate.promise;
    await route.continue();
  });
  await page.getByRole("button", { name: "刷新反馈", exact: true }).click();
  await page.locator('.feedback-inbox button[aria-busy="true"]').waitFor();
  assert.equal(await page.locator(".feedback-table tbody tr:not(.skeleton-row)").count(), 1);
  refreshGate.resolve();
  await page.waitForFunction(
    () =>
      document.querySelector(".feedback-inbox .table-scroll")?.getAttribute("aria-busy") ===
      "false",
  );
  await page.unroute("**/v1/admin/feedback?*");
  assert.equal(await page.locator(".feedback-detail").count(), 0);
  assert.equal(attachmentRequests.size, 0, "Listing feedback does not request its attachments");
  const feedbackViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 480 });
  await page.locator(".feedback-table tbody tr").click();
  const detail = page.getByRole("dialog", { name: "反馈详情", exact: true });
  await detail.waitFor();
  await detail.getByText("反馈表格与弹窗验收：打开之后查看完整内容。", { exact: true }).waitFor();
  await detail.locator(".feedback-shot img").first().waitFor();
  assert.ok(attachmentRequests.size < 5, "Offscreen attachments stay deferred");
  const lastAttachment = detail.locator(".feedback-shot").last();
  assert.equal(await lastAttachment.locator("img").count(), 0);
  await lastAttachment.scrollIntoViewIfNeeded();
  await lastAttachment.locator("img").evaluate((image) => image.decode());
  await page.setViewportSize(feedbackViewport);
  await detail.getByText(/客户端诊断日志/).click();
  await detail.getByText(logs, { exact: true }).waitFor();
  await detail.getByRole("combobox", { name: "处理状态" }).click();
  await page.getByRole("option", { name: "排查中", exact: true }).click();
  await detail.getByLabel("排查记录").fill("已复现，等待验证修复");
  await detail.getByRole("button", { name: "保存处理记录", exact: true }).click();
  await detail.getByText("处理状态和记录已保存", { exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, "screenshots/admin-feedback-detail.png") });
  await page.getByRole("button", { name: "关闭弹窗" }).click();
  await page.locator(".feedback-table").getByText("排查中", { exact: true }).waitFor();
  await page.locator(".feedback-table tbody tr").click();
  await detail.getByLabel("排查记录").waitFor();
  assert.equal(await detail.getByLabel("排查记录").inputValue(), "已复现，等待验证修复");
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 600, height: 900 });
  await page.screenshot({ path: join(artifacts, "screenshots/admin-feedback-table-600.png") });
  await page.route("**/v1/admin/feedback?*", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ message: "isolated QA failure" }),
    }),
  );
  await page.getByRole("button", { name: "已解决", exact: true }).click();
  await page.getByText("暂时无法读取反馈", { exact: true }).waitFor();
  assert.equal(await page.getByText("暂无反馈", { exact: true }).count(), 0);
  await page.unroute("**/v1/admin/feedback?*");
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await page.getByText("暂无反馈", { exact: true }).waitFor();
  const versionsGate = Promise.withResolvers();
  await page.route("**/v1/admin/client-releases", async (route) => {
    await versionsGate.promise;
    await route.continue();
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("combobox", { name: "管理中心导航" }).click();
  await page.getByRole("option", { name: "客户端版本", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("view"), "clients");
  await page.getByRole("status", { name: "正在加载版本…", exact: true }).waitFor();
  assert.equal(
    await page
      .locator(".admin-loading .lumo-button-spinner")
      .evaluate((element) => getComputedStyle(element).animationName),
    "none",
  );
  versionsGate.resolve();
  await page.getByText("尚未发布客户端更新", { exact: true }).waitFor();
  await page.unroute("**/v1/admin/client-releases");
  await page.goBack();
  await page.getByRole("heading", { name: "问题反馈", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("view"), "feedback");
  const image = (name) =>
    page.screenshot({ path: join(artifacts, "screenshots", "admin-" + name + ".png") });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const language = async (name, next) => {
    await page.getByRole("combobox", { name }).click();
    await page.getByRole("option", { name: next, exact: true }).click();
  };
  const fits = async (view, width) => {
    await page.setViewportSize({ width, height: width < 600 ? 844 : 1000 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 0, `${view} at ${width}px overflows by ${overflow}px`);
  };
  await language("网站语言", "English");
  await button("Appearance").click();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await page.reload();
  await page.getByRole("heading", { level: 1, name: "Feedback" }).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), "en");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  await fits("feedback", 1440);
  await button("Collapse sidebar").click();
  await button("Expand sidebar").click();
  const section = async (name) => {
    await button(name).click();
    await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
  };
  await section("Overview");
  await page.locator(".trend-card .analytics-chart svg").waitFor();
  await page.locator("#plugin-analytics-title").waitFor();
  await page.evaluate(() => document.fonts.ready);
  await image("dashboard-en-dark");
  for (const width of [320, 390, 600, 768, 900, 901, 1024, 1240, 1440]) {
    await fits("overview", width);
    if (width === 390) await image("dashboard-en-dark-390");
  }
  await section("Client releases");
  await button("New release").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Client version", { exact: true }).fill("1.2.3");
  await dialog.getByLabel("Client release notes").fill("Preview release");
  await fits("new release", 320);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await fits("releases", 1440);
  await section("Recommendations");
  await page.getByRole("tab", { name: "Model", exact: true }).press("ArrowRight");
  await page.getByRole("tab", { name: "Agent", selected: true }).press("Home");
  await page.getByRole("tab", { name: "Model", selected: true }).waitFor();
  await button("New recommendation").click();
  await dialog.getByLabel("Name", { exact: true }).fill("QA recommendation");
  await dialog.getByLabel("Destination URL").fill("https://example.com");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Recommendation saved", { exact: true }).waitFor();
  await page.reload();
  await page.getByText("QA recommendation", { exact: true }).waitFor();
  for (const width of [320, 390, 901, 1440]) await fits("recommendations", width);
  await section("Sponsors");
  await button("Add entry").click();
  await dialog.getByLabel("Name", { exact: true }).fill("QA sponsor");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Saved QA sponsor", { exact: true }).waitFor();
  await page.reload();
  await page.getByText("QA sponsor", { exact: true }).waitFor();
  await fits("sponsors", 320);
  await button("Click analytics").click();
  await page.getByRole("heading", { name: "Sponsor clicks", exact: true }).waitFor();
  await page
    .getByRole("region", { name: "Sponsor clicks" })
    .and(page.locator('[aria-busy="false"]'))
    .waitFor();
  await fits("sponsor analytics", 320);
  await fits("sponsor analytics", 1440);
  await section("Audit log");
  await page.getByText("Add sponsor entry", { exact: true }).waitFor();
  await page.getByText("New recommendation", { exact: true }).waitFor();
  await fits("audit log", 320);
  await button("Sign out").click();
  await page.getByRole("heading", { name: "Admin sign in" }).waitFor();
  await fits("login", 390);
  await image("login-en-dark-390");
  await fits("login", 1440);
  await image("login-en-dark");
  await language("Website language", "简体中文");
  await button("外观主题").click();
  await page.getByRole("menuitemradio", { name: "亮色" }).click();
  await page.getByRole("heading", { name: "登录管理中心" }).waitFor();
  await fits("login", 390);
  await image("login-390");
  await fits("login", 320);
  assert((await page.getByLabel("管理员账号").boundingBox()).width >= 270);
  assert.deepEqual(errors, []);
  await writeFile(
    join(artifacts, "admin-workflows-result.json"),
    JSON.stringify(
      {
        passed: true,
        checkedAt: new Date().toISOString(),
        checks: [
          "sign-in defers authenticated workspace and chart chunks",
          "sidebar and compact mobile navigation",
          "system theme changes and saved appearance and language for admin and sign-in",
          "create a recommendation and sponsor, reload both, inspect their audit log",
          "client release editor, sponsor analytics and English dark overview fit at 320px",
          "analytics empty guidance and real idempotent aggregation",
          "five compact metric cards with user estimate, daily user curve, platform filters and method disclosure",
          "four ECharts visualizations, feature values, keyboard dates, range and platform filters",
          "390px analytics without horizontal page overflow and feedback skeleton loading",
          "refresh retains feedback, read failures have retry without a false empty state",
          "client version loading honors reduced motion and resolves to a real empty state",
          "one plugin row with three release records in detail",
          "feedback table, detail modal and viewport-gated attachment downloads",
          "diagnostics, saved status and notes, Escape close",
        ],
        errors,
      },
      null,
      2,
    ),
  );
  console.log(
    "PASS admin analytics, grouped plugin releases and feedback table/modal with real isolated API/database",
  );
} catch (error) {
  if (qaPage) {
    console.error((await qaPage.locator("body").innerText()).slice(-3000));
    await qaPage.screenshot({ path: join(artifacts, "screenshots/admin-failure.png") });
  }
  throw error;
} finally {
  await browser?.close();
  db.close();
  await app.close();
  await rm(temp, { recursive: true, force: true });
}
