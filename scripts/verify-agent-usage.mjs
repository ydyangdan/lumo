import { build } from "./lib/build-frontend.mjs";
import { createServer } from "node:http";
import { mkdir, writeFile, readFile, mkdtemp } from "node:fs/promises";
import { resolve, extname, join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import assert from "node:assert/strict";

const output = await mkdtemp(join(process.env.LUMO_USAGE_TEMP_DIR || tmpdir(), "lumo-usage-ui-"));
const artifacts = resolve(process.env.LUMO_USAGE_ARTIFACT_DIR || "work/deploy/screenshots/usage");
const serve = process.argv.includes("--serve");
await mkdir(artifacts, { recursive: true });
await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ListTree} from 'lucide-react';
import {UsageViewer} from './apps/desktop/src/components/UsageViewer';
import {useComputerWorkspace} from './apps/desktop/src/lib/computer-workspace';
import {useHub,handleEvent} from './apps/desktop/src/lib/store';
import {recordUsage} from './apps/desktop/src/lib/agent-usage';
import {agentSelection} from './apps/desktop/src/lib/agent-selection';
import './packages/ui/style.less';
import './apps/desktop/src/theme.less';
import './apps/desktop/src/styles.less';
function seedSmall(){
  let records=recordUsage({},'codex','',{scope:'thread',scopeId:'t',source:'codex',inputTokens:1200,outputTokens:300,totalTokens:1500,cachedInputTokens:900,reasoningOutputTokens:100});
  records=recordUsage(records,'claude','',{scope:'run',scopeId:'r',source:'claude',inputTokens:500,outputTokens:100,totalTokens:600,costUsd:0.02});
  records=recordUsage(records,'cursor','',{scope:'context',scopeId:'a',source:'acp',contextUsed:5000,contextWindow:20000});
  useHub.setState({usageRecords:records,providerInstances:[],agentQuotas:{codex:{source:'codex',updatedAt:1,limits:[{id:'missing',primary:null,secondary:null}]}},save:async()=>{},detections:[{id:'codex',installed:true}],activeSession:'s',sessions:[{id:'s',agentId:'codex',profileId:'',messages:[{id:'m',agentId:'codex',role:'assistant',status:'completed',blocks:[],runId:'late-usage'}]}]});
}
function seedLarge(){
  let records={};
  let usedInput=0,usedRead=0,usedOutput=0;
  const ratios=[0.94,0.96,0.98,0.95,0.97,0.99,0.93,0.98,0.96];
  const totalInput=1733584202,totalOutput=8683088,measuredInput=984032547,cacheRead=948392832;
  for(let i=0;i<14;i++){
    const input=i<9?Math.floor(measuredInput/10):i===9?measuredInput-usedInput:i<13?Math.floor((totalInput-measuredInput)/4):totalInput-usedInput;
    const output=i<13?Math.floor(totalOutput/14):totalOutput-usedOutput;
    const read=i<9?Math.floor(input*ratios[i]):i===9?cacheRead-usedRead:undefined;
    records=recordUsage(records,'codex',i<7?'':'high',{scope:'thread',scopeId:'large-'+i,inputTokens:input,outputTokens:output,totalTokens:input+output,...(read===undefined?{}:{cachedInputTokens:read})},Date.now()-(13-i)*86400000);
    usedInput+=input;usedOutput+=output;if(read!==undefined)usedRead+=read;
  }
  const sample=[12000,28000,15000,36000,22000,40000,18000,33000,27000,45000,23000,25220];
  sample.forEach((tokens,i)=>{records=recordUsage(records,'claude','',{scope:'run',scopeId:'claude-'+i,totalTokens:tokens,inputTokens:tokens-(i===11?826:0),outputTokens:i===11?826:0,costUsd:i===11?2.1564:0},Date.now()-(11-i)*86400000)});
  records=recordUsage(records,'codex','',{scope:'thread',scopeId:'team',inputTokens:31800000,outputTokens:200000,totalTokens:32000000,cachedInputTokens:25440000},Date.now(),'team');
  useHub.setState({usageRecords:records,agentQuotas:{},profiles:[{id:'high',name:'高推理配置'}],providerInstances:[{id:'team',agentId:'codex',name:'项目专用账号'},{id:'empty',agentId:'claude',name:'备用账号'}],detections:[{id:'codex',installed:true},{id:'claude',installed:true},{id:'antigravity',installed:true},{id:'cursor',installed:true}],activeSession:'s',sessions:[{id:'s',agentId:'codex',profileId:'',messages:[]}],save:async()=>{}});
}
window.__usage={hub:useHub,event:handleEvent,seedLarge,computers:useComputerWorkspace,agentSelection};
const params=new URLSearchParams(location.search);
if(params.get('scenario')==='large')seedLarge();else seedSmall();
if(params.has('theme'))document.documentElement.dataset.theme=params.get('theme');
function Demo(){
  const remoteTarget=useComputerWorkspace(s=>s.active);
  return <header className="desktop-titlebar"><span className="header-title">项目会话</span><div className="header-tools"><UsageViewer remoteTarget={remoteTarget}/><button type="button" className="lumo-button icon-button" aria-label="执行概览浮窗"><ListTree size={16}/></button></div></header>;
}
createRoot(document.getElementById('root')).render(<Demo/>);
if(params.has('open'))requestAnimationFrame(()=>document.querySelector('[aria-label="用量统计"]')?.click());`,
  },
  bundle: true,
  format: "esm",
  jsx: "automatic",
  outfile: resolve(output, "app.js"),
  plugins: [
    {
      name: "native-boundary",
      setup(b) {
        b.onResolve({ filter: /(^|\/)bridge$/ }, () => ({ path: "bridge", namespace: "qa" }));
        b.onLoad({ filter: /.*/, namespace: "qa" }, () => ({
          loader: "js",
          contents: `
export const desktop=true;export const uid=()=>crypto.randomUUID();export const chooseDirectory=async()=>null;export const chooseFile=async()=>null;export const errorText=e=>e.message||String(e);
window.__quotaCalls=[];
export async function call(command,args){
  if(command==='detect_agents')return args.agents.map(agent=>({id:agent.id, installed:true, readiness:'ready',detail:'登录状态检查通过'}));
  if(command==='provider_account_options')return {interactive:false,canCheck:true,canLogout:true,login:null};
  if(command==='provider_account_status')return {id:args.agent.id,installed:true,readiness:'ready',detail:'登录状态检查通过'};
  if(command!=='agent_quota')return null;
  const agent=args.agent;
  window.__quotaCalls.push([agent.id,agent.instanceId]);
  if(window.__quotaGate)await window.__quotaGate;
  if(window.__quotaMode==='error')throw Error('额度服务暂不可用');
  if(window.__quotaMode==='unavailable')return{source:agent.id,reason:'此账号不提供订阅额度窗口',limits:[{id:'missing',primary:null,secondary:null}]};
  if(window.__quotaMode==='depleted')return{source:agent.id,limits:[{primary:{usedPercent:100,windowDurationMins:300}}]};
  if(agent.id==='deveco')return{source:'deveco',available:true,limits:[{
    id:'hourly',primary:{usedPercent:25,windowDurationMins:60,resetsAt:new Date(Date.now()+3600000).toISOString()},
  }]};
  if(agent.id==='antigravity')return{source:agent.id,available:true,limits:[
    {id:'gemini-5h',name:'Gemini',primary:{usedPercent:63.5,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600}},
    {id:'gemini-weekly',name:'Gemini',primary:{usedPercent:38,windowDurationMins:10080,resetsAt:Math.floor(Date.now()/1000)+86400}},
    {id:'third-party-5h',name:'Claude 与 GPT',primary:{usedPercent:96,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+7200}},
  ]};
  return{source:agent.id,limits:[{id:agent.id,primary:{usedPercent:agent.instanceId?40:92,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600},secondary:{usedPercent:25,windowDurationMins:10080,resetsAt:Math.floor(Date.now()/1000)+86400}}]};
}`,
        }));
      },
    },
  ],
});
await writeFile(
  resolve(output, "index.html"),
  '<html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body style="padding:30px"><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
);
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (/^\/agent-logos\/[a-z]+\.png$/.test(pathname)) {
      const icon = await readFile(resolve("apps/desktop/public", "." + pathname));
      res.setHeader("Content-Type", "image/png");
      res.end(icon);
      return;
    }
    const file = resolve(output, "." + (pathname === "/" ? "/index.html" : pathname));
    if (!file.startsWith(output + "/")) throw Error("invalid path");
    res.setHeader(
      "Content-Type",
      { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[extname(file)],
    );
    res.end(await readFile(file));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((done) =>
  server.listen(Number(process.env.LUMO_USAGE_PORT || 0), "127.0.0.1", done),
);
const url = `http://127.0.0.1:${server.address().port}`;
if (serve) {
  console.log(`UsageViewer preview: ${url}/?scenario=large&open=1`);
} else {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 820 },
      deviceScaleFactor: 2,
      reducedMotion: "no-preference",
    });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      window.__quotaGate = new Promise((resolve) => (window.__releaseQuota = resolve));
    });
    await page.goto(url);
    const trigger = page.getByRole("button", { name: "用量统计", exact: true });
    const floatTrigger = page.getByRole("button", { name: "执行概览浮窗", exact: true });
    assert.deepEqual(
      await page.locator(".header-tools > .icon-button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const bounds = button.getBoundingClientRect();
          return [bounds.width, bounds.height];
        }),
      ),
      [
        [28, 28],
        [28, 28],
      ],
    );
    assert.equal(
      await trigger
        .locator(".usage-agent-ring")
        .evaluate((element) => getComputedStyle(element).width),
      "20px",
    );
    assert.equal(
      await floatTrigger
        .locator(":scope > svg")
        .evaluate((element) => getComputedStyle(element).width),
      "18px",
    );
    const panel = page.getByRole("dialog", { name: "用量统计" });
    const codexGroup = panel.getByRole("region", { name: "Codex", exact: true });
    const claudeGroup = panel.getByRole("region", { name: "Claude Code", exact: true });
    const accountPicker = codexGroup.getByRole("combobox", { name: "切换 Codex 账号" });
    const claudePicker = claudeGroup.getByRole("combobox", { name: "切换 Claude Code 账号" });
    const codexMetrics = page.getByRole("dialog", { name: "Codex 用量明细" });
    const cacheInfo = codexMetrics.getByRole("button", { name: "缓存命中率说明" });
    const cacheTooltip = page.locator(".lumo-tooltip").filter({ hasText: /读取 \d/ });
    const ring = trigger.locator(".usage-agent-ring");
    const open = async () => {
      await trigger.click();
      await panel.waitFor();
    };
    const close = async () => {
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "hidden" });
    };
    const expectFullExit = async (popover, dismiss) => {
      const height = await popover.evaluate((element) => element.offsetHeight);
      const pauseExit = await page.addStyleTag({
        content: ".popover-content[data-state='closed'] { animation-play-state: paused; }",
      });
      try {
        await dismiss();
        const exiting = popover.and(page.locator("[data-state='closed']"));
        assert.equal(
          await exiting.evaluate((element) => element.offsetHeight),
          height,
          "popover collapsed to its border during the exit animation",
        );
      } finally {
        await pauseExit.evaluate((style) => style.remove());
      }
      await popover.waitFor({ state: "detached" });
    };
    const screenshot = (name) =>
      page.screenshot({
        path: resolve(artifacts, name),
        animations: "disabled",
        clip: { x: 800, y: 18, width: 455, height: 720 },
      });
    const expectHint = (value) =>
      page.waitForFunction(
        (text) => document.querySelector(".usage-overview-trigger").title.includes(text),
        value,
      );
    const expectRing = (value) =>
      page.waitForFunction(
        (percent) =>
          document.querySelector(".usage-agent-ring")?.style.getPropertyValue("--quota-percent") ===
          percent,
        value,
      );
    const selectAgent = (agentId, providerInstanceId, profileId = "") =>
      page.evaluate(
        ({ agentId, providerInstanceId, profileId }) => {
          const hub = window.__usage.hub;
          hub.setState({
            sessions: hub
              .getState()
              .sessions.map((session) =>
                session.id === "s"
                  ? { ...session, agentId, providerInstanceId, profileId }
                  : session,
              ),
          });
        },
        { agentId, providerInstanceId, profileId },
      );

    await expectHint("Codex · 默认账号 · 正在查询额度…");
    assert.equal(await ring.getAttribute("data-state"), "loading");
    await page.evaluate(() => window.__releaseQuota());
    await expectHint("Codex · 默认账号 · 五小时额度 剩余 8%");
    await expectRing("8%");
    assert.equal(await page.locator(".desktop-titlebar").getByRole("combobox").count(), 0);
    await ring.locator('img[src="/agent-logos/codex.png"]').waitFor();
    await page.waitForFunction(
      () => document.querySelector(".usage-agent-ring img").naturalWidth > 0,
    );
    const missingIcons = await page.evaluate(async () => {
      const results = await Promise.all(
        window.__usage.hub.getState().agents.map(async ({ id }) => {
          const response = await fetch(`/agent-logos/${id}.png`);
          return response.ok ? undefined : id;
        }),
      );
      return results.filter(Boolean);
    });
    assert.deepEqual(missingIcons, []);
    assert.deepEqual(await page.evaluate(() => window.__quotaCalls), [["codex", undefined]]);
    await open();
    assert.equal(await accountPicker.count(), 0);
    const codexAgent = panel.getByRole("region", { name: "Codex", exact: true });
    assert.equal(await panel.getByRole("button", { name: "关闭用量统计" }).count(), 0);
    const codex = panel.getByRole("article", { name: "Codex · 默认账号", exact: true });
    assert.deepEqual(
      await codexAgent
        .locator(".usage-agent-actions button")
        .evaluateAll((buttons) =>
          buttons.map((button) => button.getAttribute("aria-label") || button.textContent?.trim()),
        ),
      ["用量明细", "刷新 Codex 额度"],
    );
    await codex.getByText("剩余 8%", { exact: true }).waitFor();
    assert.equal(
      await codex
        .getByRole("progressbar", { name: "五小时额度剩余比例" })
        .getAttribute("aria-valuenow"),
      "8",
    );
    assert.equal(await panel.getByText("缓存命中率", { exact: true }).count(), 0);
    const codexDetails = codexAgent.getByRole("button", { name: "用量明细" });
    await codexDetails.focus();
    await page.keyboard.press("Enter");
    const detailButtonBounds = await codexDetails.boundingBox();
    const detailArrowBounds = await codexMetrics.locator(".popover-arrow").boundingBox();
    assert(detailButtonBounds && detailArrowBounds);
    assert(
      Math.abs(
        detailButtonBounds.x +
          detailButtonBounds.width / 2 -
          (detailArrowBounds.x + detailArrowBounds.width / 2),
      ) < 8,
    );
    await codexMetrics.getByText("75%", { exact: true }).waitFor();
    assert.equal(
      await codexMetrics.getByText("读取 900 / 1,200 Token", { exact: true }).count(),
      0,
    );
    await cacheInfo.hover();
    await cacheTooltip.filter({ hasText: "读取 900 / 1,200 Token" }).waitFor();
    await codexMetrics.getByText("1,500", { exact: true }).waitFor();
    assert.equal(await codexMetrics.locator(".usage-sparkline-tokens circle[r='2']").count(), 1);
    assert.equal(await panel.locator(".usage-metrics").count(), 0);
    await page.evaluate(() =>
      window.__usage.event({
        sessionId: "s",
        runId: "late-usage",
        kind: "usage",
        data: {
          scope: "thread",
          scopeId: "t",
          source: "codex",
          inputTokens: 1400,
          outputTokens: 300,
          totalTokens: 1700,
        },
      }),
    );
    await codexMetrics.getByText("1,700", { exact: true }).waitFor();
    await cacheTooltip.getByText("仅含已报告缓存的输入", { exact: true }).first().waitFor();
    await codexMetrics.getByRole("heading", { name: "用量明细", exact: true }).hover();
    await cacheTooltip.waitFor({ state: "hidden" });
    assert(await codexMetrics.isVisible());
    await page.keyboard.press("Escape");
    await codexMetrics.waitFor({ state: "hidden" });
    assert(await panel.isVisible());
    await codexDetails.click();
    await expectFullExit(codexMetrics, () => codexDetails.click());
    assert(await panel.isVisible());

    const refreshCodex = codexAgent.getByRole("button", { name: "刷新 Codex 额度" });
    await page.evaluate(() => (window.__quotaMode = "error"));
    await refreshCodex.click();
    await codex.getByText("额度服务暂不可用", { exact: true }).waitFor();
    await codex.getByText("上次剩余 8%", { exact: true }).waitFor();
    await expectHint("上次剩余 8%");
    assert.equal(await ring.getAttribute("data-stale"), "true");

    await page.evaluate(() => (window.__quotaMode = "unavailable"));
    await refreshCodex.click();
    await codex.getByText("此账号不提供订阅额度窗口", { exact: true }).waitFor();
    assert.equal(await codex.getByRole("progressbar").count(), 0);
    await expectHint("此账号不提供订阅额度窗口");
    assert.equal(await ring.getAttribute("data-state"), "unavailable");

    await page.evaluate(() => (window.__quotaMode = "depleted"));
    await refreshCodex.click();
    await codex.getByText("剩余 0%", { exact: true }).waitFor();
    await expectRing("0%");
    assert.equal(await ring.getAttribute("data-state"), "measured");
    await expectFullExit(panel, () => page.keyboard.press("Escape"));
    await page.waitForFunction(
      () => document.activeElement === document.querySelector(".usage-overview-trigger"),
    );

    await page.evaluate(() => {
      window.__quotaMode = "success";
      window.__usage.seedLarge();
    });
    await page.evaluate(() => {
      const hub = window.__usage.hub;
      const record = hub.getState().usageRecords;
      window.__ledgerScans = 0;
      hub.setState({
        usageRecords: new Proxy(record, {
          ownKeys(target) {
            window.__ledgerScans++;
            return Reflect.ownKeys(target);
          },
        }),
      });
    });
    await expectRing("8%");
    assert.equal(await page.evaluate(() => window.__ledgerScans), 0, "closed viewer scans usage");

    await page.evaluate(() => {
      const hub = window.__usage.hub;
      const [session] = hub.getState().sessions;
      const selection = { nativeIds: { codex: "previous-thread" }, nativeModel: "previous-model" };
      hub.setState({
        sessions: [
          { ...session, ...selection },
          { ...session, ...selection, id: "another-session" },
        ],
      });
    });
    await open();
    assert.equal(await panel.locator(".usage-overview-header").getByRole("combobox").count(), 0);
    assert.equal(await panel.getByRole("combobox").count(), 2);
    assert.deepEqual(
      await codexAgent
        .locator(".usage-agent-actions button")
        .evaluateAll((buttons) =>
          buttons.map((button) => button.getAttribute("aria-label") || button.textContent?.trim()),
        ),
      ["切换 Codex 账号", "用量明细", "刷新 Codex 额度"],
    );
    assert.equal(await accountPicker.evaluate((el) => getComputedStyle(el).height), "26px");
    await claudePicker.click();
    await page.getByRole("option", { name: "备用账号" }).click();
    assert.equal(await claudePicker.textContent(), "备用账号");
    assert.equal(
      await page.evaluate(() => window.__usage.agentSelection("claude").providerInstanceId),
      "empty",
    );
    await expectHint("Codex · 默认账号 · 五小时额度 剩余 8%");
    await accountPicker.click();
    await page.getByRole("option", { name: "项目专用账号" }).click();
    await expectHint("Codex · 项目专用账号 · 五小时额度 剩余 60%");
    await expectRing("60%");
    assert.deepEqual(
      await page.evaluate(() =>
        window.__usage.hub
          .getState()
          .sessions.map(({ providerInstanceId, nativeModel, nativeIds }) => [
            providerInstanceId,
            nativeModel,
            nativeIds,
          ]),
      ),
      [
        ["team", undefined, {}],
        [undefined, "previous-model", { codex: "previous-thread" }],
      ],
    );
    await panel
      .getByRole("article", { name: "Codex · 项目专用账号" })
      .getByText("当前", { exact: true })
      .waitFor();
    await close();
    await selectAgent("cursor");
    await expectHint("Cursor · 默认账号 · 暂不支持查询订阅额度");
    assert.equal(await ring.getAttribute("data-state"), "unavailable");
    assert.equal(await ring.evaluate((el) => el.style.getPropertyValue("--quota-percent")), "");
    await selectAgent("codex", undefined, "high");
    await expectHint("Codex · 自定义模型配置的额度由服务商提供");
    assert.equal(await ring.getAttribute("data-state"), "unavailable");

    await page.evaluate(() => {
      const { computers } = window.__usage;
      computers.setState({
        active: { deviceId: "remote", sessionId: "remote-session" },
        indexes: {
          remote: { items: [{ id: "remote-session", agentId: "claude" }] },
        },
      });
    });
    await expectHint("Claude Code · 默认账号 · 远程会话额度暂不可查看");
    assert.equal(await ring.getAttribute("data-state"), "unavailable");
    await open();
    await panel.getByText("以下为本机 Agent 账号的额度", { exact: true }).waitFor();
    assert.equal(await panel.locator(".usage-current-account").count(), 0);
    await close();
    await page.evaluate(() => window.__usage.computers.setState({ active: undefined }));
    await selectAgent("antigravity");
    await expectHint("Antigravity · 默认账号 · Claude 与 GPT · 五小时额度 剩余 4%");
    await expectRing("4%");
    await open();

    const antigravity = panel.getByRole("article", { name: "Antigravity · 默认账号" });
    const cursor = panel.getByRole("article", { name: "Cursor · 默认账号" });
    const current = antigravity.getByText("当前", { exact: true });
    await current.waitFor();
    await antigravity.getByText("剩余 36.5%", { exact: true }).waitFor();
    await antigravity.getByText("剩余 4%", { exact: true }).waitFor();
    assert.equal(await antigravity.getByRole("progressbar").count(), 3);
    assert.equal(await antigravity.getByRole("button", { name: "用量明细" }).count(), 0);
    await panel
      .getByRole("region", { name: "Antigravity", exact: true })
      .locator('img[src="/agent-logos/antigravity.png"]')
      .waitFor();
    await cursor.getByText("暂不支持查询订阅额度", { exact: true }).waitFor();
    const refreshAll = panel.getByRole("button", { name: "刷新全部", exact: true });
    await page.keyboard.press("Tab");
    await refreshAll.focus();
    assert.deepEqual(
      await refreshAll.evaluate((button) => {
        const style = getComputedStyle(button);
        return [
          style.borderTopWidth,
          style.outlineStyle,
          style.boxShadow,
          button.matches(":focus-visible"),
        ];
      }),
      ["0px", "none", "none", true],
    );
    await page.evaluate(() => (window.__quotaCalls = []));
    await refreshAll.click();
    await page.waitForFunction(
      () =>
        document
          .querySelector(".usage-overview-actions .refresh-button")
          .getAttribute("aria-busy") === "false",
    );
    assert.deepEqual(
      (await page.evaluate(() => window.__quotaCalls))
        .map(([agent, id]) => agent + ":" + (id || ""))
        .sort(),
      ["antigravity:", "claude:", "claude:empty", "codex:", "codex:team"],
    );
    await close();
    const previousDetections = await page.evaluate(() => {
      const hub = window.__usage.hub;
      const previous = hub.getState().detections;
      hub.setState((state) => ({
        detections: [
          ...state.detections,
          { id: "deveco", installed: true, readiness: "ready" },
          { id: "opencode", installed: true, readiness: "ready" },
        ],
      }));
      return previous;
    });
    await selectAgent("deveco");
    await expectHint("DevEco Code · 默认账号 · 小时额度 剩余 75%");
    await open();
    const deveco = panel.getByRole("article", { name: "DevEco Code · 默认账号" });
    await deveco.getByText("剩余 75%", { exact: true }).waitFor();
    await deveco.getByText(/重置/).waitFor();
    assert.equal(await deveco.getByRole("progressbar").count(), 1);
    await page.evaluate(() => (window.__quotaCalls = []));
    await panel.getByRole("button", { name: "刷新 DevEco Code 额度" }).click();
    await page.waitForFunction(() => window.__quotaCalls.some(([agent]) => agent === "deveco"));
    assert.deepEqual(
      await page.evaluate(() =>
        window.__quotaCalls.map(([id, instance]) => [id, instance ?? null]),
      ),
      [["deveco", null]],
    );
    await panel
      .getByRole("article", { name: "OpenCode · 默认账号" })
      .getByText("暂不支持查询订阅额度", { exact: true })
      .waitFor();

    console.log("PASS DevEco Code quota window, reset, refresh, and OpenCode fallback");
    await page.evaluate(
      (detections) => window.__usage.hub.setState({ detections }),
      previousDetections,
    );
    await close();
    await selectAgent("codex");
    await open();
    await screenshot("quota-overview.png");
    await codexDetails.click();
    await codexMetrics.getByText("95.9%", { exact: true }).waitFor();
    await codexMetrics.getByText("各模型配置的缓存命中率").waitFor();
    assert.equal(
      await codexMetrics.locator(".usage-sparkline-tokens .usage-sparkline-hit").count(),
      14,
    );
    assert.equal(await codexMetrics.locator("strong[title='1,774,267,290 Token']").count(), 1);
    await cacheInfo.click();
    await cacheTooltip.getByText("仅含已报告缓存的输入", { exact: true }).first().waitFor();
    await page.screenshot({
      path: resolve(artifacts, "quota-usage-detail.png"),
      animations: "disabled",
      clip: { x: 430, y: 18, width: 825, height: 720 },
    });
    await codexMetrics.getByRole("button", { name: "关闭用量明细" }).click();
    await codexMetrics.waitFor({ state: "hidden" });
    assert(await panel.isVisible());
    await close();

    for (const [width, height, theme] of [
      [393, 740, "light"],
      [850, 640, "dark"],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate((value) => (document.documentElement.dataset.theme = value), theme);
      await open();
      const bounds = await panel.boundingBox();
      assert(bounds.x >= 0 && bounds.x + bounds.width <= width);
      assert(bounds.y >= 0 && bounds.y + bounds.height <= height);
      const scroll = panel.getByRole("region", { name: "各 Agent 订阅额度" });
      assert(await scroll.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await codexDetails.click();
      await codexMetrics.waitFor();
      await page.waitForFunction(() => {
        const bounds = document.querySelector(".usage-metrics-popover")?.getBoundingClientRect();
        return (
          bounds &&
          bounds.left >= 0 &&
          bounds.right <= innerWidth &&
          bounds.top >= 0 &&
          bounds.bottom <= innerHeight
        );
      });
      await page.keyboard.press("Escape");
      await codexMetrics.waitFor({ state: "hidden" });
      await close();
    }

    await page.setViewportSize({ width: 1280, height: 820 });
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await open();
    await accountPicker.click();
    await page.getByText("管理账号…", { exact: true }).click();
    const accounts = page.getByRole("dialog", { name: "Codex 账号管理" });
    await accounts.getByText("剩余 8%", { exact: true }).waitFor();
    await accounts.locator(".provider-account-edit summary").click();
    await accounts.getByRole("textbox", { name: "新账号名称" }).fill("工作账号");
    await accounts.getByRole("button", { name: "新增账号" }).click();
    await accounts.getByRole("button", { name: "检查登录" }).click();
    await accounts.getByText("登录状态检查通过", { exact: true }).waitFor();
    await accounts.getByRole("button", { name: "刷新额度" }).click();
    await accounts.getByText("剩余 60%", { exact: true }).waitFor();
    await accounts.getByRole("textbox", { name: "账号实例名称" }).fill("新工作账号");
    await accounts.getByRole("button", { name: "保存名称" }).click();
    await accounts.getByRole("button", { name: "关闭弹窗" }).click();
    if (!(await panel.isVisible())) await open();
    await accountPicker.click();
    await page.getByRole("option", { name: "新工作账号" }).click();
    await expectHint("Codex · 新工作账号 · 五小时额度 剩余 60%");

    assert.deepEqual(errors, []);
    console.log(
      "PASS published agent icons, in-panel account switching, separate usage details, quota refresh, remote and API account fallbacks, narrow and dark layouts, account management",
    );
  } finally {
    await browser.close();
    await new Promise((done) => server.close(done));
  }
}
