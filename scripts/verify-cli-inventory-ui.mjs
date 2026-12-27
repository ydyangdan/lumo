import { build } from "vite";
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import { chromium } from "playwright";
import assert from "node:assert/strict";
const catalog = JSON.parse(
  await readFile("apps/desktop/src-tauri/resources/cli-installers.json", "utf8"),
);
const output = resolve(process.env.LUMO_QA_CLI_BUILD || "work/deploy/cli-inventory-ui");
const resultDirectory = resolve(process.env.LUMO_QA_CLI_RESULTS || "work/agent-install-research");
const source = `import React from'react';import{createRoot}from'react-dom/client';import{CliManager}from'./components/CliManager';import{useHub}from'./lib/store';import{useTerminals}from'./lib/tool-resources';import'./styles.less';import'./theme.less';
let inventory={installations:[{agentId:'codex',methodId:'managed-npm',managed:true,version:'0.167.0'}],discovered:[{agentId:'codex',path:'/tmp/managed/codex'},{agentId:'claude',path:'/tmp/external/claude'},{agentId:'cursor',path:'/tmp/custom/agent'}]};let plans=[];let opened=[];let authLaunches=[];const tasks=new Map();let detections=0;
const windowsQa=new URLSearchParams(location.search).get('platform')==='windows';if(windowsQa)inventory.installations.push({agentId:'claude',methodId:'winget',managed:false,version:'2.1.317',winget:{owned:true}});
const initialAgent=new URLSearchParams(location.search).get('initialAgent')??undefined;
const agentsPage=new URLSearchParams(location.search).has('agentsPage');
if(new URLSearchParams(location.search).has('standaloneZcode'))inventory.discovered.push({agentId:'zcode',path:'/tmp/standalone/zcode'});
useHub.setState({detections:[{id:'cursor',installed:true,readiness:'login_required',version:'2026.11'}],detect:async()=>{detections++}});
window.__inventoryInvoke=async(command,args)=>{if(command==='browser_external'){opened.push(args.url);return;}if(command==='cli_install_catalog')return{catalog:${JSON.stringify(catalog)},system:windowsQa?'windows':'macos',architecture:'aarch64'};if(command==='cli_install_inventory')return structuredClone(inventory);if(command==='installation_tasks')return[];if(command==='cli_install_plan'){plans.push(args);return{...args,digest:'fixture',packages:{'@google/gemini-cli':'1.2.3'},dependencies:{node:'/tmp/fixture/node'},blockers:[],notice:'独立目录验收夹具',managed:true};}if(command==='cli_install_execute'){if(args.action==='remove'){inventory.installations=inventory.installations.filter(c=>c.agentId!==args.agentId);inventory.discovered=inventory.discovered.filter(c=>c.agentId!==args.agentId);}else{inventory.installations=[...inventory.installations.filter(c=>c.agentId!==args.agentId),{agentId:args.agentId,methodId:args.methodId,managed:true,version:'1.2.3'}];inventory.discovered.push({agentId:args.agentId,path:'/tmp/managed/'+args.agentId});}const task={id:args.taskId,phase:'succeeded',detail:'安装完成',logs:'',cancelRequested:false};tasks.set(args.taskId,task);return task;}if(command==='installation_task')return tasks.get(args.taskId)||null;throw Error('Unexpected '+command)};
window.inventoryQa={addExternal:()=>inventory.discovered.push({agentId:'opencode',path:'/tmp/external/opencode'}),addBrew:owned=>{inventory.installations=[...inventory.installations.filter(r=>r.agentId!=='gemini'),{agentId:'gemini',methodId:'homebrew',managed:false,version:'1.2.3',homebrew:{owned}}];inventory.discovered=[...inventory.discovered.filter(r=>r.agentId!=='gemini'),{agentId:'gemini',path:'/tmp/homebrew/bin/gemini'}]},opened:()=>opened,authLaunches:()=>authLaunches,plans:()=>plans,detections:()=>detections};
window.inventoryQa.addWinget=owned=>{inventory.installations=[...inventory.installations.filter(r=>r.agentId!=='claude'),{agentId:'claude',methodId:'winget',managed:false,version:'2.1.317',winget:{owned}}];inventory.discovered=[...inventory.discovered.filter(r=>r.agentId!=='claude'),{agentId:'claude',path:'C:/WinGet/Links/claude.exe'}]};
let rejectExecution=false;const originalInvoke=window.__inventoryInvoke;window.__inventoryInvoke=(command,args)=>{if(command==='cli_install_execute'&&rejectExecution)throw Error('此 Agent 正在查询模型、额度或登录账号，请等待结束或关闭登录终端后重试。');return originalInvoke(command,args)};window.inventoryQa.rejectExecution=value=>rejectExecution=value;
window.inventoryQa.clearDetections=()=>useHub.setState({detections:[]});
window.inventoryQa.accountDetection=id=>useHub.getState().detections.find(item=>item.id===id);
const inventoryInvoke=window.__inventoryInvoke;
const providerAttempts=[];
const providerTerminals=new Map();
const providerReadiness=new Map();
const providerWrites=[];
const refreshTerminals=()=>useTerminals.setState({items:[...providerTerminals.values()]});
const accountKey=agent=>agent.instanceId||'default:'+agent.id;
let delayedStart;
let settleStart;
window.__inventoryInvoke=(command,args)=>{
  const detection=(agent)=>{
    const readiness=providerReadiness.get(accountKey(agent))||'login_required';
    if(readiness==='missing')return {id:agent.id,installed:false};
    return {id:agent.id,installed:true,readiness,detail:readiness==='ready'?'登录检查通过。':'尚未登录'};
  };
  if(command==='detect_agents')return args.agents.map(detection);
  if(command==='provider_account_status')return detection(args.agent);
  if(command==='provider_account_options'){
    const login=[...providerTerminals.values()].find(item=>item.sessionId==='account:'+accountKey(args.agent));
    if(args.agent.id==='gemini')return {hint:'首次使用可选择认证方式，也可通过「打开登录菜单」重新配置。',interactive:true,canLogout:false,canCheck:false,menu:'/auth',login};
    return {hint:'登录由 Lumo 调用本机 CLI 发起。',interactive:false,canLogout:args.agent.id==='cursor'||!!args.agent.instanceId,canCheck:true,login};
  }
  if(command==='provider_account_login'){
    const {agent,restart,signOut}=args;
    const sessionId='account:'+accountKey(agent);
    const result={id:'login-fixture-'+(providerAttempts.length+1),cwd:'/tmp',sessionId};
    providerAttempts.push({agent:agent.id,id:result.id,restart,signOut});
    authLaunches.push(agent.id);
    const spawn=()=>{
      const previous=[...providerTerminals.values()].find(item=>item.sessionId===sessionId&&item.running);
      if(previous){
        if(previous.running&&!restart)throw Error('此账号正在运行认证命令');
        providerTerminals.delete(previous.id);
      }
      providerTerminals.set(result.id,{...result,signOut,running:true,title:agent.name,startedAt:Date.now()});
      refreshTerminals();
      return result;
    };
    if(delayedStart){
      delayedStart=false;
      return new Promise((resolve,reject)=>{settleStart=(error)=>{
        settleStart=undefined;
        if(error)reject(Error(error));else resolve(spawn());
      }});
    }
    return spawn();
  }
  if(command==='terminal_close'){
    providerTerminals.delete(args.id);
    refreshTerminals();
    return;
  }
  if(command==='terminal_write'){providerWrites.push(args);return;}
  return inventoryInvoke(command,args);
};
Object.assign(window.inventoryQa,{
  loadSharedStyles:()=>import('@lumo/ui/style.less'),
  providerAttempts:()=>providerAttempts,
  providerTerminals:()=>[...providerTerminals.keys()],
  pauseProviderStart:()=>{delayedStart=true;},
  providerStartWaiting:()=>!!settleStart,
  settleProviderStart:(error)=>settleStart(error),
  finishProvider:(exitSuccess)=>{
    const attempt=providerAttempts.at(-1);
    const item=providerTerminals.get(attempt.id);
    if(!item)throw Error('No fixture terminal to finish');
    if(exitSuccess){
      providerReadiness.set(item.sessionId.slice('account:'.length),attempt.signOut?'login_required':'ready');
    }
    providerTerminals.set(item.id,{...item,running:false,exitSuccess});
    refreshTerminals();
  },
  providerWrites:()=>providerWrites,
  changeProviderStatus:(id,readiness)=>providerReadiness.set('default:'+id,readiness),
});
window.inventoryQa.pauseRefreshAndPlan=()=>{
  const invoke=window.__inventoryInvoke;
  const pending=new Set(['cli_install_inventory','cli_install_plan']);
  window.__inventoryInvoke=(command,args)=>{
    if(pending.delete(command)){
      if(!pending.size)window.__inventoryInvoke=invoke;
      return new Promise(resolve=>{window.inventoryQa[command]=()=>{
        delete window.inventoryQa[command];
        resolve(invoke(command,args));
      }});
    }
    return invoke(command,args);
  };
};
if(agentsPage||new URLSearchParams(location.search).has('activeInstall')){
  const active={id:'live-install',target:{kind:'cli',id:'deveco'},phase:'executing',detail:'正在下载并安装 npm 依赖',logs:Array.from({length:90},(_,index)=>'下载记录 '+index).join('\\n'),cancelRequested:false,createdAt:Date.now()-45000,updatedAt:Date.now()-20000};
  const invoke=window.__inventoryInvoke;
  const agreement={termsUrl:'https://legal.cloud.huawei.com/terms',privacyUrl:'https://legal.cloud.huawei.com/privacy',version:'1',accepted:false};
  const auth=[];
  let finishLogin;
  let loggedIn=false;
  let loginProgress;
  let progress=[];
  let browserOpens=0;
  let statusError;
  window.inventoryQa.failDevecoStatus=kind=>{statusError=kind;};
  window.__inventoryInvoke=(command,args)=>{
    if(command==='deveco_setup_status'){
      auth.push({command});
      const error=statusError;
      statusError=undefined;
      return {
        agreement:error==='agreement'?{Err:'协议读取失败'}:{Ok:{...agreement}},
        login:finishLogin?null:error==='login'?{Err:'登录状态读取失败'}:{Ok:loggedIn},
      };
    }
    if(command==='deveco_agreement'){
      auth.push({command,...args});
      if(args.reviewed)agreement.accepted=true;
      return {...agreement};
    }
    if(command==='deveco_login_status'){
      auth.push({command});
      if(!finishLogin)return loggedIn;
      if(loginProgress)args.onProgress(loginProgress);
      return finishLogin.result.then(()=>true);
    }
    if(command==='deveco_login'){
      auth.push({command,agent:args.agent,restart:args.restart});
      if(!finishLogin){
        const result=new Promise((resolve,reject)=>{finishLogin=(error)=>{
          finishLogin=undefined;progress=[];loginProgress=undefined;
          if(error)reject(Error(error));else{loggedIn=true;resolve();}
        }});
        finishLogin.result=result;
      }
      progress.push(args.onProgress);
      return finishLogin.result;
    }
    if(command==='installation_tasks')return [structuredClone(active)];
    if(command==='installation_task'&&args.taskId===active.id)return structuredClone(active);
    return invoke(command,args);
  };
  window.inventoryQa.auth=()=>auth;
  window.inventoryQa.finishLogin=(error)=>finishLogin(error);
  window.inventoryQa.openLoginBrowser=(state='browserRequested')=>{
    const next=progress.shift();
    if(!next)throw Error('Missing browser-open request');
    if(state==='browserRequested')browserOpens++;
    loginProgress=state;
    next(state);
  };
  window.inventoryQa.browserOpens=()=>browserOpens;
  window.inventoryQa.setInstallPhase=(phase,detail)=>{
    active.phase=phase;active.detail=detail;active.updatedAt=Date.now();
  };
  window.inventoryQa.appendLog=(text,done=false)=>{
    active.logs+='\\n'+text;active.updatedAt=Date.now();
    if(done){
      active.phase='succeeded';active.detail='安装完成';
      inventory.installations.push({agentId:'deveco',methodId:'managed-npm',managed:true,version:'0.3.1-stable'});
      inventory.discovered.push({agentId:'deveco',path:'/tmp/managed/deveco'});
    }
  };
}
const root=createRoot(document.getElementById('root'));
if(agentsPage){
  const desktopBundle=!new URLSearchParams(location.search).has('standaloneZcode');
  useHub.setState({settingsTarget:{tab:'agents'},detections:[...['deveco','cursor','gemini','codex'].map(id=>({id,installed:true,readiness:'unknown'})),{id:'zcode',installed:true,readiness:'unknown',desktopBundle}],update:(patch)=>useHub.setState(patch)});
  void import('./components/Management').then(({SettingsPage})=>root.render(<SettingsPage/>));
}else root.render(<CliManager initialAgent={initialAgent} onClose={()=>{}}/>);`;
await build({
  root: resolve("apps/desktop"),
  configFile: resolve("apps/desktop/vite.config.ts"),
  build: { outDir: output, emptyOutDir: true, reportCompressedSize: false },
  plugins: [
    {
      name: "cli-inventory-entry",
      enforce: "pre",
      transform(code, id) {
        if (id === resolve("apps/desktop/src/main.tsx")) return source;
        if (id === resolve("apps/desktop/src/lib/bridge.ts"))
          return code
            .replace(
              "if (desktop) {",
              "if ((globalThis as any).__inventoryInvoke) return (globalThis as any).__inventoryInvoke(command, args); if (desktop) {",
            )
            .replace(
              "desktop ? { ...args, onProgress: new Channel(onProgress) } : args",
              "{ ...args, onProgress }",
            );
      },
    },
  ],
});
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = join(output, path === "/" ? "index.html" : path);
    if (!file.startsWith(output + "/")) throw Error();
    res.setHeader(
      "Content-Type",
      {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
        ".woff2": "font/woff2",
      }[extname(file)] || "application/octet-stream",
    );
    res.end(await readFile(file));
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const list = page.locator(".cli-installer-list");
const row = (name) => list.getByRole("button", { name: new RegExp("^" + name + "(?: |$)") });
const shots = resolve(process.env.LUMO_QA_CLI_SCREENSHOTS || "work/deploy/screenshots");
const more = page.getByRole("button", { name: "更多操作", exact: true });
const remove = page.getByRole("menuitem", { name: "卸载", exact: true });
async function openRemoveMenu() {
  await more.click();
  await remove.waitFor();
}
async function requestRemove() {
  await openRemoveMenu();
  await remove.click();
  await page.getByRole("button", { name: "确认卸载", exact: true }).waitFor();
}
await mkdir(shots, { recursive: true });
try {
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.getByRole("button", { name: "已安装", exact: true }).waitFor();
  const installedIds = new Set(["codex", "claude", "cursor"]);
  assert.deepEqual(
    await list.locator("button > span").allTextContents(),
    catalog.agents.filter(({ id }) => !installedIds.has(id)).map(({ name }) => name),
    "available agents must match the catalog excluding installed agents",
  );
  assert.equal(
    await page.evaluate(() => window.inventoryQa.detections()),
    0,
    "opening installer triggered full auth detection",
  );
  assert.equal(await page.getByRole("combobox", { name: "安装系统", exact: true }).count(), 0);
  assert.equal(await page.getByRole("combobox", { name: "安装架构", exact: true }).count(), 0);
  const tabs = await page.locator(".cli-inventory-tabs").boundingBox(),
    search = await page.locator(".management-search").boundingBox();
  assert.equal(await page.locator(".cli-platforms").count(), 0);
  assert(
    Math.abs(tabs.y + tabs.height / 2 - search.y - search.height / 2) < 2,
    "search and filters must share a row",
  );
  const header = await page.locator(".cli-manager > header").boundingBox();
  assert(tabs.y - header.y - header.height <= 12, "header gap is too large");
  await row("OpenCode").click();
  await page.getByRole("button", { name: "官方文档", exact: true }).click();
  assert.equal(
    (await page.evaluate(() => window.inventoryQa.opened())).at(-1),
    "https://opencode.ai/docs",
  );
  const heading = await page.locator(".cli-detail-heading h3").boundingBox(),
    doc = await page.getByRole("button", { name: "官方文档", exact: true }).boundingBox();
  assert(Math.abs(heading.y + heading.height / 2 - doc.y - doc.height / 2) < 3);
  const selector = await page
      .getByRole("combobox", { name: "官方安装方式", exact: true })
      .boundingBox(),
    install = await page.getByRole("button", { name: "检查安装计划", exact: true }).boundingBox();
  assert(Math.abs(selector.y - install.y) < 2, "method and install action must share a row");
  assert(
    Math.abs(selector.x + selector.width - install.x - 1) < 2,
    "install button must join the selector as its suffix",
  );
  assert(Math.abs(selector.height - install.height) < 2, "joined controls must have equal heights");
  const detail = await page.locator(".cli-install-detail").boundingBox();
  assert(
    Math.abs(doc.x + doc.width - detail.x - detail.width) < 2,
    "documentation must align to the right edge of the detail heading",
  );
  await page.screenshot({ path: join(shots, "cli-inventory-available.png") });
  await page.getByRole("combobox", { name: "官方安装方式", exact: true }).click();
  await page.getByRole("option", { name: "官方安装脚本", exact: true }).click();
  await page.getByRole("button", { name: "检查安装计划", exact: true }).click();
  await page.getByRole("button", { name: "确认安装", exact: true }).waitFor();
  assert.equal(
    (await page.evaluate(() => window.inventoryQa.plans())).at(-1).methodId,
    "official-installer",
  );
  await page.getByRole("combobox", { name: "官方安装方式", exact: true }).click();
  await page.getByRole("option", { name: "Lumo 隔离安装", exact: true }).click();
  await page.getByRole("button", { name: "确认安装", exact: true }).waitFor({ state: "hidden" });
  for (const width of [480, 375]) {
    await page.setViewportSize({ width, height: 850 });
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    const methodBox = await page
        .getByRole("combobox", { name: "官方安装方式", exact: true })
        .boundingBox(),
      actionBox = await page
        .getByRole("button", { name: "检查安装计划", exact: true })
        .boundingBox(),
      panel = await page.locator(".cli-install-detail").boundingBox();
    assert(Math.abs(methodBox.y - actionBox.y) < 2, "narrow method action wrapped");
    assert(
      actionBox.x + actionBox.width <= panel.x + panel.width + 1,
      "narrow suffix overflows panel",
    );
    assert(
      await page.locator(".cli-manager").evaluate((el) => el.scrollWidth <= el.clientWidth),
      "narrow modal has horizontal overflow",
    );
    await page.screenshot({ path: join(shots, `cli-install-suffix-${width}-dark.png`) });
  }
  await page.setViewportSize({ width: 1100, height: 850 });
  await page.evaluate(() => delete document.documentElement.dataset.theme);
  await page.getByRole("button", { name: "已安装", exact: true }).click();
  await row("Cursor").click();
  const account = page.getByRole("dialog", { name: "Cursor 账号管理" });
  const authShots = process.env.LUMO_QA_AUTH_SCREENSHOTS;
  const closeAccount = account.getByRole("button", { name: "关闭弹窗", exact: true });
  const authSection = account.getByRole("region", { name: "CLI 认证" });
  const providerStarted = authSection.getByRole("status").filter({ hasText: "登录命令已启动" });
  const providerStarting = account.getByRole("status").filter({ hasText: "正在启动登录命令" });
  const attempts = () => page.evaluate(() => window.inventoryQa.providerAttempts());
  await page.evaluate(() => window.inventoryQa.pauseProviderStart());
  await page.getByRole("button", { name: "登录账号", exact: true }).click();
  await providerStarting.waitFor();
  assert.equal(await providerStarted.count(), 0);
  assert.equal(
    await account.getByRole("button", { name: "登录账号", exact: true }).getAttribute("aria-busy"),
    "true",
  );
  await page.waitForFunction(() => window.inventoryQa.providerStartWaiting());
  await page.evaluate(() => window.inventoryQa.settleProviderStart());
  await providerStarted.waitFor();
  assert.deepEqual(await page.evaluate(() => window.inventoryQa.authLaunches()), ["cursor"]);
  await closeAccount.click();
  await account.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.inventoryQa.providerTerminals().length), 1);
  await page.getByRole("button", { name: "登录账号", exact: true }).click();
  await providerStarted.waitFor();
  assert.equal((await attempts()).length, 1);
  await account.getByRole("button", { name: "取消认证", exact: true }).click();
  await page.waitForFunction(() => window.inventoryQa.providerTerminals().length === 0);
  await closeAccount.click();
  await account.waitFor({ state: "hidden" });

  await page.evaluate(() => window.inventoryQa.clearDetections());
  await page.getByRole("button", { name: "登录与认证", exact: true }).click();
  const loginButton = account.getByRole("button", { name: "登录账号", exact: true });
  const logoutButton = account.getByRole("button", { name: "退出登录", exact: true });
  const checkButton = account.getByRole("button", { name: "检查登录", exact: true });
  await checkButton.waitFor();
  await account.getByText("尚未登录", { exact: true }).waitFor();
  assert.equal(await authSection.count(), 0, "opening the account dialog showed authentication");
  for (const width of [375, 1100]) {
    await page.setViewportSize({ width, height: 850 });
    const [title, close, login, logout, refresh] = await Promise.all([
      account.getByRole("heading", { name: "Cursor 账号管理", exact: true }).boundingBox(),
      account.getByRole("button", { name: "关闭弹窗", exact: true }).boundingBox(),
      loginButton.boundingBox(),
      logoutButton.boundingBox(),
      checkButton.boundingBox(),
    ]);
    const middle = ({ y, height }) => y + height / 2;
    assert(Math.abs(login.x - title.x) < 1, "dialog content is inset relative to the title");
    assert(Math.abs(refresh.x + refresh.width - close.x - close.width) < 1);
    assert(Math.abs(middle(login) - middle(refresh)) < 1, "refresh is on a separate line");
    assert(Math.abs(middle(logout) - middle(refresh)) < 1, "logout is on a separate line");
  }
  if (authShots) {
    await mkdir(authShots, { recursive: true });
    await account.screenshot({ path: join(authShots, "cursor-account-idle.png") });
  }
  await checkButton.click();
  await account.getByText("尚未登录", { exact: true }).waitFor();
  assert.equal(await authSection.count(), 0, "checking login started authentication");
  assert.deepEqual(await page.evaluate(() => window.inventoryQa.authLaunches()), ["cursor"]);
  await page.evaluate(() => window.inventoryQa.pauseProviderStart());
  await loginButton.click();
  await providerStarting.waitFor();
  assert.equal(await loginButton.getAttribute("aria-busy"), "true");
  assert.equal(await loginButton.isEnabled(), false);
  await page.waitForFunction(() => window.inventoryQa.providerStartWaiting());
  await page.evaluate(() => window.inventoryQa.settleProviderStart("登录夹具未能启动 CLI"));
  await page.getByText("登录夹具未能启动 CLI", { exact: true }).waitFor();
  assert.equal(await loginButton.isEnabled(), true);
  assert.equal(await providerStarted.count(), 0);
  await loginButton.click();
  await providerStarted.waitFor();
  await authSection
    .getByText("如果浏览器未打开，请展开认证详情查看链接或验证码。", { exact: true })
    .waitFor();
  assert.equal(await account.locator(".xterm").count(), 0, "auth details opened by default");
  if (authShots) {
    await account.screenshot({ path: join(authShots, "cursor-account-browser.png") });
  }
  await account.getByText("认证详情", { exact: true }).click();
  await account.locator(".provider-login-terminal").waitFor();
  await account.getByText("认证详情", { exact: true }).click();
  await account.locator(".provider-login-terminal").waitFor({ state: "detached" });
  const previous = (await attempts()).at(-1);
  const restart = account.getByRole("button", { name: "重新发起登录", exact: true });
  await page.evaluate(() => window.inventoryQa.pauseProviderStart());
  await restart.click();
  await page.waitForFunction(() => window.inventoryQa.providerStartWaiting());
  assert.equal(await restart.getAttribute("aria-busy"), "true");
  assert.equal(await restart.isEnabled(), false);
  await page.evaluate(() => window.inventoryQa.settleProviderStart());
  await providerStarted.waitFor();
  const replacement = (await attempts()).at(-1);
  assert.equal(replacement.restart, true);
  assert.notEqual(replacement.id, previous.id);
  assert.deepEqual(await page.evaluate(() => window.inventoryQa.providerTerminals()), [
    replacement.id,
  ]);
  await page.evaluate(() => window.inventoryQa.finishProvider(false));
  await loginButton.waitFor();
  await loginButton.click();
  await providerStarted.waitFor();
  await page.evaluate(() => window.inventoryQa.finishProvider(true));
  await account.getByText("登录检查通过。", { exact: true }).waitFor();
  await logoutButton.click();
  await account.getByRole("button", { name: "确认退出登录", exact: true }).click();
  assert.equal((await attempts()).at(-1).signOut, true);
  assert.notEqual((await attempts()).at(-1).restart, true);
  await page.evaluate(() => window.inventoryQa.finishProvider(true));
  await account.getByText("尚未登录", { exact: true }).waitFor();
  await loginButton.click();
  await providerStarted.waitFor();
  await account.getByRole("button", { name: "取消认证", exact: true }).click();
  await authSection.waitFor({ state: "detached" });
  await closeAccount.click();
  await account.waitFor({ state: "hidden" });
  const launchesBeforeExternalLogin = (await attempts()).length;
  await page.evaluate(() => window.inventoryQa.changeProviderStatus("cursor", "ready"));
  await page.getByRole("button", { name: "登录账号", exact: true }).click();
  await account.getByText("登录检查通过。", { exact: true }).waitFor();
  assert.equal((await attempts()).length, launchesBeforeExternalLogin);
  await page.evaluate(() => window.inventoryQa.changeProviderStatus("cursor", "missing"));
  await checkButton.click();
  await account.getByText("未找到 CLI。", { exact: true }).waitFor();
  assert.equal(await account.getByText("登录检查通过。", { exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.inventoryQa.accountDetection("cursor")), {
    id: "cursor",
    installed: false,
  });
  await page.evaluate(() => window.inventoryQa.changeProviderStatus("cursor", "login_required"));
  await closeAccount.click();

  assert.deepEqual(
    await list.locator("button > span").allTextContents(),
    catalog.agents.filter(({ id }) => installedIds.has(id)).map(({ name }) => name),
  );
  await row("Claude Code").click();
  await page.getByText("/tmp/external/claude", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "检查安装计划", exact: true }).count(), 0);
  assert.equal(await more.count(), 0);
  await row("Codex").click();
  await page.getByRole("button", { name: "检查更新计划", exact: true }).waitFor();
  await more.waitFor();
  assert.equal(await remove.count(), 0, "uninstall must stay in the menu");
  assert.equal(await page.getByRole("combobox", { name: "官方安装方式" }).count(), 0);
  for (const width of [1100, 640, 520, 375]) {
    await page.setViewportSize({ width, height: 850 });
    const [auth, update, overflow] = await Promise.all([
      page.getByRole("button", { name: "登录与认证", exact: true }).boundingBox(),
      page.getByRole("button", { name: "检查更新计划", exact: true }).boundingBox(),
      more.boundingBox(),
    ]);
    assert(
      Math.abs(auth.y - update.y) < 2 && Math.abs(update.y - overflow.y) < 2,
      "installed actions must share a row at " + width,
    );
    assert(await page.locator(".cli-manager").evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
  await page.setViewportSize({ width: 1100, height: 850 });
  await page.screenshot({ path: join(shots, "cli-inventory-installed-compact.png") });
  await openRemoveMenu();
  await page.screenshot({ path: join(shots, "cli-inventory-installed-more.png") });
  await page.keyboard.press("Escape");
  await remove.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "可安装", exact: true }).click();
  await row("Gemini CLI").click();
  await page.getByRole("button", { name: "检查安装计划", exact: true }).click();
  await page.getByRole("button", { name: "确认安装", exact: true }).click();
  await page
    .locator(".cli-install-review .installation-progress")
    .getByRole("status")
    .filter({ hasText: "安装完成" })
    .waitFor();
  await page.getByRole("button", { name: "可安装", exact: true }).click();
  assert.equal(await row("Gemini CLI").count(), 0, "new installation not removed");
  await page.getByRole("button", { name: "已安装", exact: true }).click();
  await row("Gemini CLI").click();
  await requestRemove();
  await page.getByRole("button", { name: "确认卸载", exact: true }).click();
  await page
    .locator(".cli-install-review .installation-progress")
    .getByRole("status")
    .filter({ hasText: "安装完成" })
    .waitFor();
  await page.getByRole("button", { name: "已安装", exact: true }).click();
  assert.equal(await row("Gemini CLI").count(), 0, "uninstalled still listed");
  await page.getByRole("button", { name: "可安装", exact: true }).click();
  await row("Gemini CLI").waitFor();
  await row("OpenCode").waitFor();
  await row("OpenCode").click();
  await page.evaluate(() => window.inventoryQa.pauseRefreshAndPlan());
  await page.evaluate(() => window.inventoryQa.addExternal());
  const refreshInventory = page.getByRole("button", { name: "刷新安装状态", exact: true });
  await refreshInventory.click();
  await page.getByRole("button", { name: "检查安装计划", exact: true }).click();
  await page.waitForFunction(
    () => window.inventoryQa.cli_install_inventory && window.inventoryQa.cli_install_plan,
  );
  await page.evaluate(() => window.inventoryQa.cli_install_inventory());
  await row("OpenCode").waitFor({ state: "hidden" });
  await page.evaluate(() => window.inventoryQa.cli_install_plan());
  await refreshInventory.and(page.locator(":enabled")).waitFor({ timeout: 3000 });
  assert.equal(await page.getByRole("button", { name: "确认安装", exact: true }).count(), 0);
  await page.getByRole("textbox", { name: "搜索 Agent 安装列表", exact: true }).fill("Codex");
  await page.getByText("没有匹配的 Agent", { exact: true }).waitFor();
  await page.getByRole("button", { name: "已安装", exact: true }).click();
  await row("Codex").waitFor();
  await page.getByRole("textbox", { name: "搜索 Agent 安装列表", exact: true }).fill("");
  await page.setViewportSize({ width: 480, height: 760 });
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await row("Cursor").click();
  await page.getByText("/tmp/custom/agent", { exact: true }).waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(shots, "cli-inventory-installed-narrow.png") });
  await page.evaluate(() => window.inventoryQa.addBrew(true));
  await page.getByRole("button", { name: "刷新安装状态", exact: true }).click();
  await row("Gemini CLI").click();
  await more.waitFor();
  await page
    .getByText("此包由 Lumo 通过 Homebrew 新安装，可在此更新或卸载；不自动移除依赖。", {
      exact: true,
    })
    .waitFor();
  await requestRemove();
  await page.getByRole("button", { name: "确认卸载", exact: true }).click();
  await page
    .locator(".cli-install-review .installation-progress")
    .getByRole("status")
    .filter({ hasText: "安装完成" })
    .waitFor();
  await page.getByRole("button", { name: "已安装", exact: true }).click();
  await row("Gemini CLI").waitFor({ state: "hidden" });
  await page.evaluate(() => window.inventoryQa.addBrew(false));
  await page.getByRole("button", { name: "刷新安装状态", exact: true }).click();
  await row("Gemini CLI").click();
  assert.equal(await more.count(), 0, "pre-existing Homebrew package was adopted");
  await page.getByRole("button", { name: "检查更新计划", exact: true }).waitFor();
  await page.evaluate(() => window.inventoryQa.rejectExecution(true));
  await page.getByRole("button", { name: "检查更新计划", exact: true }).click();
  await page.getByRole("button", { name: "确认更新", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "正在查询模型、额度或登录账号" }).waitFor();
  await page.locator(".installation-progress").waitFor({ state: "hidden" });
  assert.equal(
    await page.getByRole("button", { name: "确认更新", exact: true }).isEnabled(),
    true,
    "rejected admission cannot be retried",
  );
  await page.evaluate(() => window.inventoryQa.rejectExecution(false));
  await page.getByRole("button", { name: "确认更新", exact: true }).click();
  await page.getByRole("button", { name: "确认更新", exact: true }).waitFor({ state: "hidden" });
  await page
    .locator(".installation-progress")
    .getByRole("status")
    .filter({ hasText: "更新完成" })
    .waitFor();
  await page.goto("http://127.0.0.1:" + server.address().port + "/?platform=windows");
  await page.getByRole("button", { name: "已安装", exact: true }).click();
  await row("Claude Code").click();
  await page
    .getByText("此包由 Lumo 通过 WinGet 新安装，可在此更新或卸载；仅移除匹配归属的用户便携包。", {
      exact: true,
    })
    .waitFor();
  await more.waitFor();
  await page.screenshot({ path: join(shots, "cli-winget-owned.png") });
  await requestRemove();
  assert.equal((await page.evaluate(() => window.inventoryQa.plans())).at(-1).methodId, "winget");
  await page.getByRole("button", { name: "确认卸载", exact: true }).click();
  await page
    .locator(".cli-install-review .installation-progress")
    .getByRole("status")
    .filter({ hasText: "安装完成" })
    .waitFor();
  await page.getByRole("button", { name: "已安装", exact: true }).click();
  await row("Claude Code").waitFor({ state: "hidden" });
  await page.evaluate(() => window.inventoryQa.addWinget(false));
  await page.getByRole("button", { name: "刷新安装状态", exact: true }).click();
  await row("Claude Code").click();
  assert.equal(await more.count(), 0, "pre-existing WinGet package was adopted");
  await page.getByRole("button", { name: "检查更新计划", exact: true }).waitFor();
  await page.goto("http://127.0.0.1:" + server.address().port + "/?activeInstall");
  const progress = page.getByRole("region", { name: "安装进度" });
  const meter = progress.getByRole("progressbar", { name: "安装阶段进度" });
  const disclosure = progress.locator("details > summary");
  const log = page.locator('pre[aria-label="安装日志"]');
  const atBottom = (element) =>
    element.scrollHeight > element.clientHeight &&
    element.scrollHeight - element.clientHeight - element.scrollTop <= 2;
  await progress.getByRole("status").filter({ hasText: "正在安装" }).waitFor();
  await progress.getByText("第 2 / 4 步", { exact: true }).waitFor();
  assert.equal(await meter.getAttribute("aria-valuenow"), "1");
  assert.equal(await meter.getAttribute("aria-valuemax"), "4");
  assert.equal(await log.isVisible(), false, "installation logs should start collapsed");
  await progress.getByText(/已用时/).waitFor();
  await page.getByRole("dialog", { name: "Agent 安装管理" }).screenshot({
    path: join(shots, "cli-install-progress-collapsed.png"),
  });
  await disclosure.press("Enter");
  await log.waitFor();
  assert.equal(await progress.getByText("正在下载并安装 npm 依赖", { exact: true }).count(), 0);
  assert(await log.evaluate(atBottom), "opening an active task did not show its latest output");
  await page.evaluate(() => window.inventoryQa.appendLog("下载新一批"));
  await log.filter({ hasText: "下载新一批" }).waitFor();
  assert(await log.evaluate(atBottom), "new output scrolled out of view");
  await log.hover();
  await page.mouse.wheel(0, -4000);
  await page.waitForFunction(
    () => document.querySelector('pre[aria-label="安装日志"]').scrollTop === 0,
  );
  await page.evaluate(() => window.inventoryQa.appendLog("查阅历史时继续下载"));
  await log.filter({ hasText: "查阅历史时继续下载" }).waitFor();
  assert.equal(
    await log.evaluate((element) => element.scrollTop),
    0,
    "reading history was interrupted",
  );
  await page.mouse.wheel(0, 4000);
  await page.waitForFunction(() => {
    const view = document.querySelector('pre[aria-label="安装日志"]');
    return view.scrollHeight - view.clientHeight - view.scrollTop <= 2;
  });
  await page.evaluate(() => window.inventoryQa.setInstallPhase("verifying", "检查安装入口"));
  await progress.getByText("第 3 / 4 步", { exact: true }).waitFor();
  assert.equal(await meter.getAttribute("aria-valuenow"), "2");
  await page.evaluate(() => window.inventoryQa.setInstallPhase("activating", "切换版本"));
  await progress.getByText("第 4 / 4 步", { exact: true }).waitFor();
  assert.equal(await meter.getAttribute("aria-valuenow"), "3");
  assert.equal(await progress.getByRole("button", { name: "取消安装" }).isDisabled(), true);
  await page.evaluate(() => window.inventoryQa.appendLog("完成入口验证", true));
  await page.getByRole("status").filter({ hasText: "安装完成" }).waitFor();
  assert.equal(await meter.getAttribute("aria-valuenow"), "4");
  assert(await log.evaluate(atBottom), "final output did not follow after returning to the bottom");
  await disclosure.click();
  await log.waitFor({ state: "hidden" });
  await disclosure.click();
  await log.waitFor();
  assert(await log.evaluate(atBottom));
  await page.evaluate(() => window.inventoryQa.loadSharedStyles().then(() => undefined));
  await page.getByRole("button", { name: "使用设置", exact: true }).click();
  const setup = page.getByRole("dialog", { name: "DevEco Code 使用设置" });
  const agreements = setup.getByText("华为 DevEco Code 产品协议", { exact: true });
  const closeSetup = setup.getByRole("button", { name: "关闭弹窗" });
  const login = setup.getByRole("button", { name: "登录华为账号", exact: true });
  const reopenBrowser = setup.getByRole("button", { name: "重新发起登录", exact: true });
  const opening = setup.getByRole("status").filter({ hasText: "正在启动 DevEco Code 登录" });
  const waiting = setup.getByRole("status").filter({ hasText: "请在系统浏览器完成华为账号授权" });
  await login.waitFor();
  await setup.getByRole("button", { name: "同意协议", exact: true }).waitFor();
  await setup.screenshot({ path: join(shots, "deveco-setup-light.png") });
  await setup.getByRole("button", { name: "用户协议", exact: true }).click();
  await setup.getByRole("button", { name: "隐私声明", exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.inventoryQa.opened()), [
    "https://legal.cloud.huawei.com/terms",
    "https://legal.cloud.huawei.com/privacy",
  ]);
  const auth = () => page.evaluate(() => window.inventoryQa.auth());
  assert.deepEqual(
    (await auth())
      .filter(({ command }) => command.startsWith("deveco_"))
      .map(({ command }) => command),
    ["deveco_setup_status"],
  );
  await setup.getByRole("button", { name: "同意协议", exact: true }).click();
  await setup.getByRole("status").filter({ hasText: "已同意产品协议" }).waitFor();
  assert.deepEqual((await auth()).at(-1).reviewed, {
    termsUrl: "https://legal.cloud.huawei.com/terms",
    privacyUrl: "https://legal.cloud.huawei.com/privacy",
    version: "1",
  });
  await agreements.click();
  await login.click();
  await opening.waitFor();
  assert.equal(await login.isEnabled(), false);
  assert.equal(await waiting.count(), 0);
  await page.evaluate(() => window.inventoryQa.openLoginBrowser("browserUnconfirmed"));
  await setup.getByRole("status").filter({ hasText: "仍在准备华为账号授权" }).waitFor();
  assert.equal(await reopenBrowser.isEnabled(), true);
  await page.evaluate(() => window.inventoryQa.finishLogin("默认浏览器打开失败"));
  await setup.getByRole("alert").filter({ hasText: "默认浏览器打开失败" }).waitFor();
  await login.click();
  await opening.waitFor();
  await page.evaluate(() => window.inventoryQa.openLoginBrowser());
  await waiting.waitFor();
  assert.equal(await reopenBrowser.isEnabled(), true);
  await reopenBrowser.click();
  await opening.waitFor();
  assert.equal(await reopenBrowser.getAttribute("aria-busy"), "true");
  assert.equal((await auth()).at(-1).restart, true);
  await page.evaluate(() => window.inventoryQa.openLoginBrowser());
  await waiting.waitFor();
  await closeSetup.click();
  await setup.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "使用设置", exact: true }).click();
  await waiting.waitFor();
  assert.equal(await page.evaluate(() => window.inventoryQa.browserOpens()), 2);
  assert.equal((await auth()).filter(({ command }) => command === "deveco_login").length, 3);
  await page.setViewportSize({ width: 540, height: 700 });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await agreements.click();
  await setup.getByRole("button", { name: "用户协议", exact: true }).waitFor();
  await setup.screenshot({ path: join(shots, "deveco-setup-dark.png") });
  assert(await setup.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth));
  await page.setViewportSize({ width: 1100, height: 850 });
  await page.evaluate(() => {
    delete document.documentElement.dataset.theme;
  });
  await page.evaluate(() => window.inventoryQa.finishLogin());
  const signedIn = setup.getByRole("status").filter({ hasText: "华为账号已登录" });
  await signedIn.waitFor();
  assert.equal(await login.count(), 0);
  const entry = (await auth()).find(({ command }) => command === "deveco_login");
  assert.equal(entry.agent.command, "deveco", "the native host must resolve managed CLI paths");
  await closeSetup.click();
  await setup.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "使用设置", exact: true }).click();
  await signedIn.waitFor();
  assert.equal(await login.count(), 0);
  await agreements.click();
  await setup.getByRole("status").filter({ hasText: "本机已同意产品协议" }).waitFor();
  await setup.getByRole("button", { name: "重新确认协议", exact: true }).waitFor();
  assert.equal((await auth()).filter(({ command }) => command === "deveco_login").length, 3);
  await closeSetup.click();
  await setup.waitFor({ state: "hidden" });
  await page.evaluate(() => window.inventoryQa.failDevecoStatus("login"));
  await page.getByRole("button", { name: "使用设置", exact: true }).click();
  await setup.getByRole("alert").filter({ hasText: "登录状态读取失败" }).waitFor();
  assert.equal(await login.count(), 0, "a failed status read was shown as signed out");
  await agreements.click();
  await setup.getByRole("status").filter({ hasText: "本机已同意产品协议" }).waitFor();
  await setup.getByRole("button", { name: "重新检查登录状态" }).click();
  await signedIn.waitFor();
  await closeSetup.click();
  await setup.waitFor({ state: "hidden" });

  await page.evaluate(() => window.inventoryQa.failDevecoStatus("agreement"));
  await page.getByRole("button", { name: "使用设置", exact: true }).click();
  await signedIn.waitFor();
  await setup.getByRole("alert").filter({ hasText: "协议读取失败" }).waitFor();
  await setup.getByRole("button", { name: "重新读取", exact: true }).click();
  await setup.getByRole("status").filter({ hasText: "本机已同意产品协议" }).waitFor();
  await closeSetup.click();
  await setup.waitFor({ state: "hidden" });
  await page.getByRole("dialog", { name: "Agent 安装管理" }).waitFor();
  const base = "http://127.0.0.1:" + server.address().port;
  await page.goto(base + "/?agentsPage");
  await page.getByRole("button", { name: "使用设置", exact: true }).click();
  await login.click();
  await opening.waitFor();
  await page.evaluate(() => window.inventoryQa.openLoginBrowser());
  await waiting.waitFor();
  await closeSetup.click();
  await setup.waitFor({ state: "hidden" });
  await page.evaluate(() => window.inventoryQa.finishLogin());
  await page.getByRole("button", { name: "使用设置", exact: true }).click();
  await signedIn.waitFor();
  assert.equal(await login.count(), 0);
  const acceptWhileSignedIn = setup.getByRole("button", { name: "同意协议", exact: true });
  await acceptWhileSignedIn.click();
  await setup.getByRole("status").filter({ hasText: "本机已同意产品协议" }).waitFor();
  assert.equal((await auth()).filter(({ command }) => command === "deveco_login").length, 1);
  await closeSetup.click();
  await setup.waitFor({ state: "hidden" });
  const settingsAccount = (name) =>
    page
      .locator(".setting-row")
      .filter({ has: page.getByText(name, { exact: true }) })
      .getByRole("button", { name: "账号", exact: true });
  const zcodeSettings = page
    .locator(".setting-row")
    .filter({ has: page.getByText("ZCode", { exact: true }) });
  await zcodeSettings.getByRole("button", { name: "安装独立 CLI" }).waitFor();
  assert.equal(await settingsAccount("ZCode").count(), 0, "desktop-only ZCode offered CLI login");
  await settingsAccount("Cursor").click();
  await loginButton.waitFor();
  assert.equal((await attempts()).length, 0, "opening Settings account management started login");
  await page.evaluate(() => window.inventoryQa.pauseProviderStart());
  await loginButton.click();
  await providerStarting.waitFor();
  await page.waitForFunction(() => window.inventoryQa.providerStartWaiting());
  await closeAccount.click();
  await account.waitFor({ state: "hidden" });
  await settingsAccount("Cursor").click();
  assert.equal((await attempts()).length, 1, "reopening bypassed the pending login launch");
  await page.evaluate(() => window.inventoryQa.settleProviderStart());
  await providerStarted.waitFor();
  const settingsAttempts = await attempts();
  assert.equal(settingsAttempts.length, 1, "reopening launched a second login");
  assert.deepEqual(await page.evaluate(() => window.inventoryQa.providerTerminals()), [
    settingsAttempts.at(-1).id,
  ]);
  await closeAccount.click();
  await account.waitFor({ state: "hidden" });
  await page.evaluate(() => window.inventoryQa.finishProvider(true));
  await settingsAccount("Cursor").click();
  await account.getByText("登录检查通过。", { exact: true }).waitFor();
  assert.equal(await loginButton.count(), 0);
  assert.equal((await attempts()).length, 1);
  await closeAccount.click();
  await account.waitFor({ state: "hidden" });
  await settingsAccount("Cursor").click();
  await account.getByRole("button", { name: "重新登录", exact: true }).waitFor();
  await account.getByText("登录检查通过。", { exact: true }).waitFor();
  assert.equal((await attempts()).length, 1);
  await closeAccount.click();
  await account.waitFor({ state: "hidden" });

  await settingsAccount("Gemini CLI").click();
  const gemini = page.getByRole("dialog", { name: "Gemini CLI 账号管理" });
  await gemini.getByRole("button", { name: "打开认证设置", exact: true }).click();
  await gemini.getByRole("status").filter({ hasText: "认证设置已启动" }).waitFor();
  assert.equal(await gemini.locator(".xterm").count(), 0);
  assert.equal(await gemini.getByText("如果浏览器未打开", { exact: false }).count(), 0);
  if (authShots) {
    await page.evaluate(() => window.inventoryQa.loadSharedStyles().then(() => undefined));
    await page.setViewportSize({ width: 430, height: 720 });
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    assert(await gemini.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth));
    await gemini.screenshot({ path: join(authShots, "gemini-account-cli.png") });
    await page.setViewportSize({ width: 1100, height: 850 });
  }
  await gemini.getByText("认证详情", { exact: true }).click();
  await gemini.getByRole("button", { name: "打开登录菜单", exact: true }).click();
  assert.equal(
    (await page.evaluate(() => window.inventoryQa.providerWrites())).at(-1).data,
    "/auth\r",
  );
  await gemini.getByRole("button", { name: "关闭弹窗", exact: true }).click();
  await gemini.waitFor({ state: "hidden" });
  await settingsAccount("Gemini CLI").click();
  await gemini.getByRole("status").filter({ hasText: "认证设置已启动" }).waitFor();
  assert.equal((await attempts()).filter((attempt) => attempt.agent === "gemini").length, 1);
  await gemini.getByRole("button", { name: "取消认证", exact: true }).click();
  await gemini.getByText("已取消认证。", { exact: true }).waitFor();
  await gemini.getByRole("button", { name: "关闭弹窗", exact: true }).click();
  await gemini.waitFor({ state: "hidden" });

  await settingsAccount("Codex").click();
  const codex = page.getByRole("dialog", { name: "Codex 账号管理" });
  await codex.getByRole("combobox", { name: "管理账号实例" }).waitFor();
  await codex.getByRole("button", { name: "检查登录", exact: true }).waitFor();
  assert.equal(await codex.getByText("CLI 已安装。", { exact: true }).count(), 0);
  assert.equal(await codex.getByRole("region", { name: "CLI 认证" }).count(), 0);
  const manageAccounts = codex.getByText("新增或编辑账号", { exact: true });
  await manageAccounts.waitFor();
  assert.equal(await codex.getByRole("textbox", { name: "新账号名称" }).isVisible(), false);
  if (authShots) await codex.screenshot({ path: join(authShots, "codex-account-management.png") });
  await manageAccounts.click();
  await codex.getByRole("textbox", { name: "新账号名称" }).waitFor();
  await codex.getByRole("button", { name: "关闭弹窗", exact: true }).click();
  await codex.waitFor({ state: "hidden" });
  assert.equal(
    await page.getByText("已检测到 CLI，首次任务时验证可用性。", { exact: true }).count(),
    0,
  );
  await page.goto(base + "/?agentsPage&standaloneZcode");
  await settingsAccount("ZCode").waitFor();
  assert.equal(await zcodeSettings.getByRole("button", { name: "安装独立 CLI" }).count(), 0);
  const searchInput = page.getByRole("textbox", { name: "搜索 Agent 安装列表" });
  await page.goto(base + "/?initialAgent=zcode");
  await page.getByRole("heading", { name: "ZCode", exact: true }).waitFor();
  assert.equal(await searchInput.inputValue(), "ZCode");
  assert.equal(await row("ZCode").getAttribute("aria-pressed"), "true");
  assert.equal(
    await page.getByRole("button", { name: "可安装", exact: true }).getAttribute("aria-pressed"),
    "true",
  );
  await page.getByRole("button", { name: "检查安装计划", exact: true }).click();
  assert.equal(
    (await page.evaluate(() => window.inventoryQa.plans())).at(-1)?.methodId,
    "official-source",
  );
  await page.goto(base + "/?initialAgent=zcode&standaloneZcode");
  await page.getByRole("heading", { name: "ZCode", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "已安装", exact: true }).getAttribute("aria-pressed"),
    "true",
  );
  assert.equal(await more.count(), 0, "a standalone installation is not owned by Lumo");
  assert.deepEqual(errors, []);
  const report = {
    passed: true,
    engine: "Chrome production CliManager with inventory IPC fixture",
    readOnlyHostPlatform: true,
    compactFilterSearch: true,
    installedActionsAligned: true,
    uninstallInMore: true,
    documentationUsesNativeOpener: true,
    headerDocumentationAligned: true,
    methodActionSuffix: true,
    managedAndExternalExcluded: true,
    installedManagement: true,
    externalNotAdopted: true,
    accountStatusRefreshedOnOpen: true,
    accountStatusClearedOnMissingCli: true,
    accountActionsAligned: true,
    accountAuthRequiresLoginAction: true,
    accountAuthStartsRetriesAndLogsOut: true,
    accountAuthBothEntryPoints: true,
    accountAuthPendingCloseThenReopens: true,
    interactiveCliAuthOpensMenu: true,
    installMovesOut: true,
    uninstallReturnsToAvailable: true,
    refreshSeesTerminalInstall: true,
    refreshDuringPlanReleasesControls: true,
    searchAndNarrowDark: true,
    homebrewOwnedRemoval: true,
    homebrewExistingProtected: true,
    wingetOwnedRemoval: true,
    wingetExistingProtected: true,
    rejectedAdmissionStopsSpinner: true,
    rejectedAdmissionRetry: true,
    liveLogFollowing: true,
    installationStageProgress: true,
    installationLogCollapsedByDefault: true,
    devecoSetupAfterInstall: true,
    devecoSetupInAgentSettings: true,
    devecoBrowserReopen: true,
    zcodeAccountRequiresStandaloneCli: true,
    zcodeLinkSelectsStandalonePlan: true,
    zcodeLinkRespectsExistingStandalone: true,
    checkedAt: new Date().toISOString(),
  };
  await mkdir(resultDirectory, { recursive: true });
  await writeFile(
    join(resultDirectory, "cli-inventory-ui-result.json"),
    JSON.stringify(report, null, 2),
  );
  console.log("PASS", report);
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}
