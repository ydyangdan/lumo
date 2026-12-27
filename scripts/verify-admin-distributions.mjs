import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { build } from "vite";
import { chromium } from "playwright";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { createApp } from "../apps/server/src/app.ts";
import { database } from "../apps/server/src/database.ts";

const tempRoot = process.env.LUMO_ADMIN_QA_TEMP || tmpdir();
await mkdir(tempRoot, { recursive: true });
const temp = await mkdtemp(join(tempRoot, "lumo-admin-distribution-"));
const output = resolve(process.env.LUMO_ADMIN_QA_OUTPUT || "work/admin-distributions");
const dist = join(temp, "dist");
await mkdir(output, { recursive: true });
const admin = { email: "distribution-qa@lumo.test", password: "Isolated-distribution-qa-12345" };
const origins = [];
const dbFile = join(temp, "db.sqlite");
const app = await createApp({ database: dbFile, admin, origins, production: false });
app.get("/admin/*", async (req, reply) => {
  let path = resolve(dist, "." + req.url.split("?")[0].slice("/admin".length));
  if (path === dist) path = join(dist, "index.html");
  if (!path.startsWith(dist + "/")) return reply.code(404).send();
  try {
    return reply
      .type(
        { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" }[extname(path)] ||
          "application/octet-stream",
      )
      .send(await readFile(path));
  } catch {
    return reply.type("text/html").send(await readFile(join(dist, "index.html")));
  }
});
// Local acceptance helper; only the isolated database and localhost server use this account.
app.get("/qa/enter", async (_req, reply) => {
  const login = await app.inject({
    method: "POST",
    url: "/v1/auth/admin/login",
    headers: { "x-lumo-client": "web" },
    payload: admin,
  });
  assert.equal(login.statusCode, 200);
  return reply.header("set-cookie", login.headers["set-cookie"]).redirect("/admin/");
});
await app.listen({ host: "127.0.0.1", port: 0 });
const origin = `http://127.0.0.1:${app.server.address().port}`;
origins.push(origin);
const db = database(dbFile);
const owner = db.prepare("SELECT id FROM users WHERE role='admin'").get().id;
const share = await app.inject({
  method: "POST",
  url: "/v1/shares",
  headers: { authorization: "Bearer " + "a".repeat(64) },
  payload: {
    title: "分享统计验收标题",
    messages: [{ role: "user", text: "分享统计验收正文" }],
    lifetime: 3600,
    requestId: randomUUID(),
  },
});
assert.equal(share.statusCode, 201);
assert.equal((await app.inject(share.json().share.url)).statusCode, 200);
const plugins = [
  ["lumo.pdf", "PDF 文档"],
  ["lumo.figma", "Figma 设计"],
  ["lumo.zero", "尚未使用的插件"],
  ["lumo.long", "这是用于检查窄屏省略的超长插件名称与工具资源内容"],
];
for (const [id, name] of plugins) {
  db.prepare("INSERT INTO plugins VALUES(?,?,?,?,?,?,?)").run(
    id,
    `@lumo-app/${id.slice(5)}`,
    owner,
    1,
    "published",
    Date.now(),
    Date.now(),
  );
  db.prepare(
    "INSERT INTO releases(plugin_id,version,manifest,tarball,integrity,created) VALUES(?,?,?,?,?,?)",
  ).run(id, "1.0.0", JSON.stringify({ name }), "qa", "qa", Date.now());
}
for (const [platform, metrics] of [
  [
    "macos",
    {
      launch: 1,
      agent_codex: 4,
      agent_claude: 3,
      task_completed: 5,
      task_failed: 2,
      feature_task: 7,
      feature_plugin: 9,
      plugins: [
        { id: "lumo.pdf", opens: 6, tool_completed: 1, tool_failed: 1 },
        { id: "lumo.figma", opens: 3, tool_completed: 7, tool_failed: 1 },
      ],
    },
  ],
  [
    "windows",
    {
      launch: 1,
      agent_codex: 2,
      agent_cursor: 1,
      task_completed: 3,
      plugins: [
        { id: "lumo.pdf", opens: 2, tool_completed: 2, tool_failed: 0 },
        { id: "lumo.figma", opens: 1, tool_completed: 0, tool_failed: 0 },
      ],
    },
  ],
]) {
  const receipt = await app.inject({
    method: "POST",
    url: "/v1/telemetry",
    payload: { installationId: `distribution-qa-${platform}`, platform, metrics },
  });
  assert.equal(receipt.statusCode, 202, receipt.body);
}
const older = new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 10);
db.prepare("INSERT INTO daily_stats VALUES(?,?,?,?)").run(older, "agent_codex", "macos", 10);
db.prepare("INSERT INTO plugin_daily_stats VALUES(?,?,?,?,?,?,?)").run(
  older,
  "lumo.pdf",
  "macos",
  4,
  4,
  0,
  Date.now() - 20 * 86400000,
);
process.env.VITE_LUMO_API = origin;
await build({
  root: resolve("apps/admin"),
  configFile: resolve("apps/admin/vite.config.ts"),
  envDir: false,
  base: "/admin/",
  build: { outDir: dist, emptyOutDir: true },
});

const checks = [];
const errors = [];
let browser;
let page;
let verified = false;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/qa/enter`);
  await page.getByRole("heading", { name: "Agent 使用分布", exact: true }).waitFor();
  const agent = page.locator(".agent-distribution");
  const plugin = page.getByRole("region", { name: "插件使用分析", exact: true });
  const shares = page.getByRole("region", { name: "会话分享", exact: true });
  const agentViews = page.getByRole("group", { name: "Agent 使用分布展示方式", exact: true });
  const pluginViews = page.getByRole("group", { name: "插件使用分布展示方式", exact: true });
  const pluginMetrics = page.getByRole("group", { name: "插件分布指标", exact: true });
  const ready = async () => {
    await page.waitForFunction(
      () =>
        document.querySelector(".analytics-content")?.getAttribute("aria-busy") === "false" &&
        document
          .querySelector('[aria-labelledby="plugin-analytics-title"]')
          ?.getAttribute("aria-busy") === "false",
    );
  };
  const rows = async (locator) => locator.locator("tbody tr").allTextContents();
  const chooseRange = async (days) => {
    await page.getByRole("button", { name: `近 ${days} 天`, exact: true }).click();
    await ready();
  };
  const choosePlatform = async (name) => {
    await page.getByRole("button", { name, exact: true }).click();
    await ready();
  };
  await ready();
  await shares.getByText(/当前 1 条可访问/).waitFor();
  await shares.getByRole("combobox", { name: "分享统计指标" }).click();
  await page.getByRole("listbox").getByRole("option", { name: "成功打开", exact: true }).click();
  const shareChart = shares.getByRole("img", { name: "成功打开日趋势", exact: true });
  await shareChart.locator("svg").waitFor();
  assert((await shareChart.boundingBox()).height >= 200);
  assert.equal(await shares.locator("strong").innerText(), "1");
  assert.doesNotMatch(await shares.innerText(), /分享统计验收标题|分享统计验收正文/);
  checks.push(
    "Share analytics renders aggregate publish and view counts without displaying snapshot data",
  );
  assert.equal(
    await agentViews.getByRole("button", { name: "图表" }).getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(
    await pluginViews.getByRole("button", { name: "图表" }).getAttribute("aria-pressed"),
    "true",
  );
  await agent.locator(".donut-visual svg").waitFor();
  await plugin.locator(".plugin-distribution .donut-visual svg").waitFor();
  assert.equal(await agent.getByRole("table").count(), 0);
  assert.equal(await plugin.getByRole("table", { name: "各插件使用明细" }).count(), 0);
  assert.equal(await agent.locator(".donut-center strong").innerText(), "20");
  assert.equal(await plugin.locator(".donut-center strong").innerText(), "16");
  checks.push("Both distributions render SVG donut charts by default without a detail table");
  await agent.screenshot({ path: join(output, "agent-distribution-chart.png") });
  await plugin.screenshot({ path: join(output, "plugin-distribution-chart.png") });

  await agentViews.getByRole("button", { name: "表格" }).click();
  assert.match((await rows(agent))[0], /Codex1680.0%/);
  assert.match((await rows(agent))[1], /Claude315.0%/);
  assert.equal(await agent.locator("tbody tr").count(), 7);
  await pluginViews.getByRole("button", { name: "表格" }).click();
  assert.match((await rows(plugin.locator(".plugin-usage-table")))[0], /75.0%/);
  assert.equal(await plugin.locator(".plugin-usage-table thead th").count(), 8);
  assert.equal(await plugin.locator(".plugin-usage-table tbody tr").count(), 4);
  assert.equal(await agent.locator(".donut-visual").count(), 0);
  assert.equal(await plugin.locator(".plugin-distribution").count(), 0);
  checks.push(
    "Chart/table switching uses the same totals and percentages; tables retain zero-use entries and all plugin metrics",
  );
  await agent.screenshot({ path: join(output, "agent-distribution-table.png") });
  await plugin.screenshot({ path: join(output, "plugin-distribution-table.png") });

  await chooseRange(7);
  assert.match((await rows(agent))[0], /Codex660.0%/);
  assert.match((await rows(plugin.locator(".plugin-usage-table")))[0], /66.7%/);
  assert.equal(
    await agentViews.getByRole("button", { name: "表格" }).getAttribute("aria-pressed"),
    "true",
  );
  await agentViews.getByRole("button", { name: "图表" }).click();
  await pluginViews.getByRole("button", { name: "图表" }).click();
  assert.equal(await agent.locator(".donut-center strong").innerText(), "10");
  assert.equal(await plugin.locator(".donut-center strong").innerText(), "12");
  checks.push("Time-range filters update both distributions and preserve the selected view");

  await pluginMetrics.getByRole("button", { name: "工具调用", exact: true }).click();
  const legend = plugin.locator(".chart-legend");
  assert.match((await legend.locator("li").allTextContents())[0], /Figma 设计866.7%/);
  await plugin.getByRole("button", { name: "分析 Figma 设计", exact: true }).click();
  await ready();
  assert.match(
    await plugin.getByRole("combobox", { name: "分析插件", exact: true }).innerText(),
    /Figma 设计/,
  );
  assert.equal(await plugin.locator(".donut-center strong").innerText(), "12");
  checks.push(
    "Plugin tool-call distribution sorts by the selected count and its legend opens that plugin's existing trend without narrowing the full distribution",
  );
  await plugin.getByRole("combobox", { name: "分析插件", exact: true }).click();
  await page.getByRole("option", { name: "全部插件", exact: true }).click();
  await ready();
  await plugin.getByLabel("搜索插件使用数据").fill("PDF");
  assert.equal(await legend.locator("li").count(), 1);
  assert.match(await legend.innerText(), /100.0%/);
  await pluginViews.getByRole("button", { name: "表格" }).click();
  assert.equal(await plugin.locator(".plugin-usage-table tbody tr").count(), 1);
  assert.match(await plugin.locator(".plugin-usage-table tbody tr").innerText(), /100.0%/);
  await plugin.getByLabel("搜索插件使用数据").fill("no-such-plugin");
  await plugin.getByText("没有匹配的插件", { exact: true }).waitFor();
  await plugin.getByLabel("搜索插件使用数据").fill("");
  await pluginViews.getByRole("button", { name: "图表" }).click();
  checks.push(
    "Plugin search filters chart and table consistently, recalculates the displayed denominator and shows a no-match state",
  );

  await choosePlatform("macOS");
  assert.equal(await agent.locator(".donut-center strong").innerText(), "7");
  assert.equal(await plugin.locator(".donut-center strong").innerText(), "10");
  await choosePlatform("Linux");
  await agent.getByText("当前范围尚无 Agent 使用数据", { exact: true }).waitFor();
  await plugin.getByText("当前范围尚无插件工具调用数据", { exact: true }).waitFor();
  await agentViews.getByRole("button", { name: "表格" }).click();
  assert((await rows(agent)).every((row) => row.endsWith("0—")));
  await pluginViews.getByRole("button", { name: "表格" }).click();
  assert.equal(await plugin.locator(".plugin-usage-table tbody tr").count(), 4);
  assert(!(await plugin.innerText()).match(/NaN|Infinity/));
  checks.push(
    "Platform filters update both distributions; empty counts show clear states and zero-use tables without fabricated percentages",
  );
  await choosePlatform("全部平台");
  await agentViews.getByRole("button", { name: "图表" }).click();
  await pluginViews.getByRole("button", { name: "图表" }).click();
  await pluginMetrics.getByRole("button", { name: "打开次数", exact: true }).click();

  await agentViews.getByRole("button", { name: "表格" }).focus();
  await page.keyboard.press("Enter");
  await agent.getByRole("table", { name: "Agent 使用明细" }).waitFor();
  await agentViews.getByRole("button", { name: "图表" }).focus();
  await page.keyboard.press("Space");
  await agent.locator(".donut-visual svg").waitFor();
  checks.push(
    "View switching works with native keyboard Enter and Space and exposes its pressed state",
  );

  const layouts = [];
  for (const width of [1440, 1024, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.waitForTimeout(120);
    const layout = await page.evaluate(() => ({
      width: window.innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      chartWidths: [
        ...document.querySelectorAll(
          ".agent-distribution .donut-visual, .plugin-distribution .donut-visual",
        ),
      ].map((el) => el.clientWidth),
    }));
    assert(layout.pageWidth <= width, JSON.stringify(layout));
    assert(layout.chartWidths.every((value) => value > 0));
    layouts.push(layout);
    if (width === 390)
      await plugin.screenshot({ path: join(output, "plugin-distribution-390.png") });
    if (width === 320) {
      await pluginViews.getByRole("button", { name: "表格" }).click();
      assert(
        await plugin
          .locator(".plugin-usage-table")
          .evaluate((el) => el.scrollWidth > el.clientWidth),
      );
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await pluginViews.getByRole("button", { name: "图表" }).click();
    }
  }
  checks.push(
    "1440/1024/760/390/320px layouts have no page overflow; narrow detail tables scroll within their own region",
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  const pluginUrl = "**/v1/admin/analytics/plugins?*";
  await page.route(pluginUrl, (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: "隔离验收：插件统计暂不可用" }),
    }),
  );
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await plugin.getByRole("button", { name: "重试插件统计", exact: true }).waitFor();
  await page.unroute(pluginUrl);
  await plugin.getByRole("button", { name: "重试插件统计", exact: true }).click();
  await ready();
  await plugin.locator(".plugin-distribution .donut-visual svg").waitFor();
  checks.push(
    "Plugin request failure exposes a retry action and restores the donut after recovery",
  );
  await page.reload();
  await ready();
  await agent.locator(".donut-visual svg").waitFor();
  await plugin.locator(".plugin-distribution .donut-visual svg").waitFor();
  assert.equal(
    await agentViews.getByRole("button", { name: "图表" }).getAttribute("aria-pressed"),
    "true",
  );
  checks.push("A new page visit defaults back to charts");
  assert.deepEqual(errors, []);
  await page.screenshot({ path: join(output, "admin-distributions-overview.png"), fullPage: true });
  await writeFile(
    join(output, "admin-distribution-checks.json"),
    JSON.stringify(
      {
        environment: "Production admin bundle + isolated real Fastify API and SQLite + Chrome",
        checks,
        layouts,
        errors,
      },
      null,
      2,
    ) + "\n",
  );
  verified = true;
  console.log(`PASS ${checks.length} admin distribution acceptance groups; ${output}`);
} catch (error) {
  await page
    ?.screenshot({ path: join(output, "admin-distribution-failed.png"), fullPage: true })
    .catch(() => {});
  throw error;
} finally {
  await browser?.close();
  if (verified && process.env.LUMO_ADMIN_QA_KEEP_SERVING === "1") {
    console.log(`Admin acceptance preview: ${origin}/qa/enter`);
    await new Promise((done) => process.once("SIGINT", done));
  }
  db.close();
  await app.close();
  await rm(temp, { recursive: true, force: true });
}
