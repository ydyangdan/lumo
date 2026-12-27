import { build } from "vite";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, readFile, chmod, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
const output = resolve(
  process.env.LUMO_QA_ACCOUNT_BUILD || "work/deploy/provider-instances-native",
);
const results = resolve(process.env.LUMO_QA_ACCOUNT_RESULTS || "work/agent-install-research");
const visual = process.env.LUMO_QA_VISUAL === "1";
const screenshots = process.env.LUMO_QA_AUTH_SCREENSHOTS;
const productName = visual ? "Lumo Accounts QA" : "Lumo";
const identifier = "studio.lumo.qa.provider-accounts";
const qaRoot = join(homedir(), ".lumo/instances", identifier);
const cliCommands = {
  codex: process.env.LUMO_QA_CODEX_COMMAND || "codex",
  claude: process.env.LUMO_QA_CLAUDE_COMMAND || "claude",
};
await rm(qaRoot, { recursive: true, force: true });
const temp = await mkdtemp(
  join(process.env.LUMO_QA_ACCOUNT_TEMP_ROOT || tmpdir(), "lumo-provider-accounts-"),
);
const windowHelper = join(temp, "qa-window");
if (screenshots) {
  await mkdir(screenshots, { recursive: true });
  const source = join(temp, "qa-window.swift");
  await writeFile(
    source,
    `
import CoreGraphics
import Foundation
let pid = Int(CommandLine.arguments[1])
let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]]
if let window = windows?.first(where: {
    ($0[kCGWindowOwnerPID as String] as? Int) == pid && ($0[kCGWindowLayer as String] as? Int) == 0
}), let id = window[kCGWindowNumber as String] { print(id) }
`,
  );
  execFileSync("swiftc", [source, "-o", windowHelper], { timeout: 30000 });
}
const project = join(temp, "project");
await mkdir(project);
const external = join(temp, "external");
await mkdir(external);
await writeFile(join(external, "auth.json"), "external-sentinel");
const command = join(temp, "account peer");
// A direct executable with spaces verifies that login does not use shell interpolation.
await writeFile(command, await readFile("apps/desktop/tests/fixtures/account-peer.mjs", "utf8"));
await chmod(command, 0o700);
const log = join(temp, "account-log.jsonl");
const agents = ["codex", "claude"].map((protocol) => ({
  id: protocol,
  name: protocol === "codex" ? "Codex" : "Claude Code",
  command,
  args: [],
  protocol,
  env: {
    LUMO_QA_ACCOUNT_LOG: log,
    ...(protocol === "codex" ? { CODEX_HOME: external } : { CLAUDE_CONFIG_DIR: external }),
  },
  color: "#777",
  description: "Local account peer",
}));
const originalLoginPeer = await readFile(
  "apps/desktop/tests/fixtures/provider-auth-peer.mjs",
  "utf8",
);
const matrix = [
  ["codex", ["login"], ["login", "status"]],
  ["claude", ["auth", "login"], ["auth", "status", "--json"]],
  ["cursor", ["login"], ["status"], ["logout"]],
  ["antigravity", ["login"], ["login", "--status"]],
  ["kiro", ["login"], ["whoami"], ["logout"]],
  ["opencode", ["auth", "login"]],
  ["cline", ["auth"]],
  ["hermes", ["model"]],
  ["codebuddy", []],
  ["gemini", [], null, null, "/auth"],
  ["qwen", [], null, null, "/auth"],
  ["kimi", [], null, null, "/login"],
  ["pi", [], null, null, "/login"],
  ["omp", [], null, null, "/login"],
  ["openclaude", [], null, null, "/provider"],
  ["dsh", ["--profile", "tui"]],
  ["zcode", []],
];
const loginFixtures = [];
for (const [id, args, status, logout, menu] of matrix) {
  let executable = join(temp, id + " auth fixture");
  let command = executable;
  if (id === "qwen") {
    // Installed PATH is populated only by the native generation resolver.
    const agentRoot = join(qaRoot, "cli", id);
    const generation = crypto.randomUUID();
    const bin = join(agentRoot, "releases", generation, "node_modules/.bin");
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(agentRoot, "current.json"),
      JSON.stringify({
        agentId: id,
        methodId: "managed-npm",
        generation,
        managed: true,
        version: "1.0",
        bins: ["qwen"],
        packages: {},
        installedAt: Date.now(),
      }),
    );
    executable = join(bin, "qwen");
    command = "qwen";
  }
  if (id === "pi") {
    const dir = join(temp, "pi sibling");
    await mkdir(dir);
    executable = join(dir, "pi");
    command = join(dir, "pi-acp");
    await writeFile(command, "#!/bin/sh\nexit 89\n", { mode: 0o700 });
  }
  await writeFile(executable, originalLoginPeer, { mode: 0o700 });
  const credential = join(temp, id + ".fixture-auth");
  loginFixtures.push({
    id,
    command,
    status,
    logout,
    menu,
    credential,
    env: {
      LUMO_QA_AUTH: JSON.stringify({
        args,
        status,
        logout,
        credential,
        approve: menu || "approve",
      }),
    },
  });
}
let finish, native;
const result = new Promise((done) => (finish = done));
const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  let raw = "";
  for await (const chunk of req) raw += chunk;
  if (req.url === "/capture" && screenshots) {
    try {
      const name = JSON.parse(raw).name;
      assert.ok(["auth-collapsed", "auth-expanded"].includes(name));
      const id = execFileSync(windowHelper, [String(native.pid)], { encoding: "utf8" }).trim();
      assert.match(id, /^\d+$/);
      execFileSync("screencapture", ["-x", "-o", "-l", id, join(screenshots, name + ".png")], {
        timeout: 10000,
      });
    } catch (error) {
      console.error(error);
      res.statusCode = 500;
    }
  } else if (req.url === "/result") finish(JSON.parse(raw));
  else console.log("PROGRESS", raw);
  res.end("ok");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const source = `
import React from 'react';import{createRoot}from'react-dom/client';import{App}from'./App';import{useHub,handleEvent}from'./lib/store';import{initial,AGENTS}from'./lib/hub-defaults';import{createHostStream}from'./lib/host-stream';import{call}from'./lib/bridge';import{ProviderAccounts}from'./components/ProviderAccounts';import{instanceAgent,accountKey}from'./lib/provider-instances';import{discoverModels}from'./lib/agent-models';import{listen}from'@tauri-apps/api/event';import{initializeTheme}from'./lib/theme';import'./styles.less';import'./theme.less';import'./pet.less';import'./onboarding.less';import'./quick-starts.less';
localStorage.setItem('lumo.telemetry','false');initializeTheme();
const wait=ms=>new Promise(r=>setTimeout(r,ms)),check=(value,label)=>{if(!value)throw Error(label)},state=()=>useHub.getState();
const until=async(fn,label)=>{for(let i=0;i<400;i++){if(await fn())return;await wait(35);}throw Error('等待超时：'+label)};
const post=(path,value)=>fetch(${JSON.stringify(endpoint)}+path,{method:'POST',body:JSON.stringify(value)});
const agents=${JSON.stringify(agents)};
const press=text=>{const button=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===text&&!b.disabled);check(button,'按钮不可用：'+text);button.click()};
const fill=(label,text)=>{const input=document.querySelector('[aria-label="'+label+'"]');check(input,'输入框缺失：'+label);Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,text);input.dispatchEvent(new Event('input',{bubbles:true}));return input};
let closeAccounts,reopenAccounts;function Root(){const[current,setCurrent]=React.useState({agent:agents[0]});closeAccounts=()=>setCurrent(null);reopenAccounts=(agent=agents[0],launchLogin=false)=>setCurrent({agent,launchLogin});return <><App initialOnboarding={false}/>{current&&<ProviderAccounts key={current.agent.id} agent={current.agent} launchLogin={current.launchLogin} allowAccountSwitch onClose={closeAccounts}/>}</>}
(async()=>{try{
 useHub.setState({...initial,ready:true,init:async()=>{},detect:async()=>{},scan:async()=>{},agents,detections:agents.map(a=>({id:a.id,installed:true})),resources:[],roles:[],profiles:[],plugins:[],workspaces:[{id:'project',name:'账号隔离验收',path:${JSON.stringify(project)}}],sessions:[{id:'qa',name:'账号隔离验收',workspaceId:'project',agentId:'codex',mode:'single',roleIds:[],profileId:'',nativeIds:{'codex//':'default-thread'},messages:[],status:'idle',permissionMode:'full',created:Date.now()}],activeSession:'qa',activeWorkspace:'project',petEnabled:false,sidebarCollapsed:true,tool:null});
 const stream=createHostStream({cursor:()=>state().hostEventCursor||0,replay:cursor=>call('host_event_replay',{cursor,limit:100}),apply:event=>{if(event.kind.startsWith('agent.'))handleEvent({runId:event.commandId,sessionId:event.sessionId,kind:event.kind.slice(6),data:event.data});state().update({hostEventCursor:event.sequence})},error:error=>{throw error}});
 await listen('host-event',event=>stream.receive(event.payload));stream.startPolling(100);
 await call('focus_main');
 createRoot(document.getElementById('root')).render(<Root/>);
 await until(()=>document.querySelector('[role="dialog"] summary')?.textContent.trim()==='新增或编辑账号','账号管理弹窗');
 const accountEditor=[...document.querySelectorAll('[role="dialog"] summary')].find(item=>item.textContent.trim()==='新增或编辑账号');
 check(!accountEditor.closest('details').open,'账号编辑管理默认展开');
 accountEditor.click();
 await until(()=>document.querySelector('[aria-label="新账号名称"]')?.getClientRects().length,'展开账号编辑');
 const ids=[];
 for(const name of ['工作账号','私人账号']){
   await until(()=>{const input=document.querySelector('[aria-label="新账号名称"]');return input?.getClientRects().length&&!input.disabled},'账号编辑可交互');
   const input=fill('新账号名称',name);await wait(60);input.closest('form').requestSubmit();
   await until(()=>state().providerInstances.some(item=>item.name===name),'新增账号');
   const instance=state().providerInstances.find(item=>item.name===name);ids.push(instance.id);
   await until(()=>[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='登录此账号'&&!b.disabled),'账号登录入口');
   press('登录此账号');
   await until(()=>document.querySelector('[aria-label="CLI 认证"]'),'后台发起登录');
   check(!document.querySelector('[aria-label="账号登录终端"]'),'详情默认展开');
   await until(async()=>{const terminals=await call('terminal_list');return terminals.some(t=>t.sessionId==='account:'+instance.id&&!t.running)},'登录进程结束');
   await until(()=>[...document.querySelectorAll('[role="status"]')].some(el=>el.textContent.includes('检查通过')),'独立账号登录状态');
   document.querySelector('.provider-login summary').click();
   await until(()=>document.querySelector('.provider-login-terminal .xterm-rows')?.textContent.includes('LOCAL_LOGIN_COMPLETE'),'展开后恢复 CLI 输出');
   document.querySelector('.provider-login summary').click();
   await until(()=>!document.querySelector('.provider-login-terminal'),'收起认证详情');
   check([...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='使用此账号'&&!b.disabled),'登录检查通过后仍无法切换');
 }
 fill('账号实例名称','私人账号（已命名）');await wait(60);press('保存名称');await until(()=>state().providerInstances.some(item=>item.name==='私人账号（已命名）'),'账号重命名');
 closeAccounts();await until(()=>!document.querySelector('[aria-label="账号登录终端"]'),'关闭登录弹窗');
 for(const id of ids){
   const agent=instanceAgent(agents[0],state().providerInstances,id);
   const models=await discoverModels(agent,${JSON.stringify(project)},true);check(models.some(model=>model.id==='model-'+id),'模型目录串号');
   state().update({sessions:state().sessions.map(session=>({...session,providerInstanceId:id}))});
   await state().send('ACCOUNT_TASK');await stream.sync();
   check(state().sessions[0].messages.some(message=>message.providerInstanceId===id&&message.status==='completed'&&message.blocks.some(block=>block.text==='ACCOUNT_OUTPUT_'+id)),'实际任务未使用对应账号');
 }
 check(Object.values(state().usageRecords).length===2,'相同线程 ID 的账号用量串用');
 check(state().sessions[0].nativeIds['codex//']==='default-thread','默认实例恢复标识被覆盖');
 for(const id of ids)check(Object.entries(state().sessions[0].nativeIds).some(([key,value])=>key.startsWith(accountKey('codex',id)+'//')&&value==='shared-thread'),'独立恢复标识缺失');
 const claudeId=crypto.randomUUID();const claude={...agents[1],instanceId:claudeId};
 const login=await call('provider_account_login',{agent:claude});await until(async()=>(await call('terminal_list')).some(item=>item.id===login.id&&!item.running),'Claude 独立登录');
 const claudeStatus=await call('detect_agents',{agents:[claude]});check(claudeStatus[0].readiness==='ready','Claude 登录检查目录不一致');
 const claudeModels=await discoverModels(claude,${JSON.stringify(project)},true);check(claudeModels.some(model=>model.id==='model-'+claudeId),'Claude 目录不一致');await call('terminal_close',{id:login.id});
 const holding=state().send('HOLD_ACCOUNT');await until(()=>state().sessions[0].messages.some(message=>message.status==='thinking'&&message.blocks.some(block=>block.text.startsWith('ACCOUNT_OUTPUT_'))),'活跃账号任务');
 let refused=false;try{await call('provider_account_login',{agent:instanceAgent(agents[0],state().providerInstances,ids[1])})}catch{refused=true}check(refused,'执行中允许更换账号凭据');await state().stop();await holding;
 await state().save();const saved=await call('load_state');check(saved.providerInstances.length===2&&saved.sessions[0].providerInstanceId===ids[1],'账号选择未持久化');
 const actual=[];
 for(const [protocol,command] of Object.entries(${JSON.stringify(cliCommands)})){
   const agent={...agents.find(item=>item.id===protocol),command,env:{OPENAI_API_KEY:'fixture-inherited-key',ANTHROPIC_API_KEY:'fixture-inherited-key'},instanceId:crypto.randomUUID()};
   const [detected]=await call('detect_agents',{agents:[agent]});
   check(detected.installed,'实际 CLI 未安装：'+protocol);check(detected.readiness==='login_required','空白账号继承了外部认证或无法验证：'+protocol+' '+detected.readiness);actual.push({protocol,readiness:detected.readiness});
   check((await call('provider_account_status',{agent})).readiness==='login_required','实际 CLI 账号弹窗状态不正确：'+protocol);
 }
 await post('/progress',{stage:'optional-auth'});
 const completedWithoutLogin=async(agent,expected,profileId='')=>{
   const original=state().sessions[0];
   const session={...original,id:crypto.randomUUID(),agentId:agent.id,providerInstanceId:undefined,profileId,nativeIds:{},messages:[]};
   state().update({agents:agents.map(item=>item.id===agent.id?agent:item),sessions:[original,session],activeSession:session.id});
   await state().send('OPTIONAL_AUTH_'+expected);await stream.sync();
   check(state().sessions.find(item=>item.id===session.id).messages.some(message=>message.status==='completed'&&message.blocks.some(block=>block.text==='ACCOUNT_OUTPUT_'+expected)),'未登录执行失败 '+expected+' '+JSON.stringify(state().sessions.find(item=>item.id===session.id).messages));
 };
 const [externalCodex,defaultClaude]=agents;
 check((await call('detect_agents',{agents:[externalCodex]}))[0].readiness==='ready','未识别 CLI 已有登录');
 await completedWithoutLogin(externalCodex,'external');
 const [claudeBefore]=await call('detect_agents',{agents:[defaultClaude]});
 check(claudeBefore.readiness==='login_required','Claude 默认账号夹具必须未登录');
 await completedWithoutLogin({...defaultClaude,env:{...defaultClaude.env,ANTHROPIC_API_KEY:'fixture-api-key'}},'api-key');
 const profile={id:crypto.randomUUID(),name:'本地模型夹具',protocol:'anthropic',baseUrl:${JSON.stringify(endpoint)},model:'fixture-custom-model',hasKey:true};
 await call('save_model_key',{profileId:profile.id,key:'fixture-profile-key'});
 state().update({profiles:[profile]});
 const pendingClaude=await call('provider_account_login',{agent:{...defaultClaude,env:{...defaultClaude.env,LUMO_QA_HOLD_LOGIN:'1'}}});
 await completedWithoutLogin(defaultClaude,'custom-model',profile.id);
 check((await call('terminal_list')).some(item=>item.id===pendingClaude.id&&item.running),'自定义模型任务不应依赖认证完成');
 await call('terminal_close',{id:pendingClaude.id});
 state().update({agents,sessions:[state().sessions[0]],activeSession:'qa'});
 const authMatrix=[];
 await post('/progress',{stage:'default-auth-matrix'});
 const loginFixtures=${JSON.stringify(loginFixtures)};
 for (const item of loginFixtures) {
   await post('/progress',{stage:'auth',agent:item.id});
   const agent={...AGENTS.find(candidate=>candidate.id===item.id),command:item.command,env:item.env};
   const options=await call('provider_account_options',{agent});
   check(options&&options.menu===(item.menu||null),'认证选项不匹配 '+item.id);
   check(options.canCheck===Boolean(item.status),'状态查询能力不匹配 '+item.id);
   if(item.status)check((await call('provider_account_status',{agent})).readiness==='login_required','初始状态不匹配 '+item.id);
   const login=await call('provider_account_login',{agent});
   let terminal;
   await until(async()=>{terminal=await call('terminal_open',{id:login.id,cwd:login.cwd,sessionId:login.sessionId});return terminal.bytes.length},'登录提示 '+item.id);
   check(new TextDecoder().decode(Uint8Array.from(terminal.bytes)).includes('WAITING_FOR_AUTHORIZATION'),'CLI 参数或 PTY 不匹配 '+item.id);
   if(item.id==='cursor'){
     let duplicate=false;try{await call('provider_account_login',{agent})}catch{duplicate=true}
     check(duplicate,'同一账号可同时启动两个登录');
     const replacement=await call('provider_account_login',{agent,restart:true});
     check(replacement.id!==login.id&&replacement.sessionId===login.sessionId,'重新发起未替换同一账号的认证进程');
     check(!(await call('terminal_list')).some(item=>item.id===login.id),'旧的登录进程仍存在');
     await call('terminal_close',{id:login.id});
     check((await call('terminal_list')).some(item=>item.id===replacement.id&&item.running),'关闭旧登录进程影响了新登录');
     await call('terminal_write',{id:replacement.id,data:'reject\\r'});
     await until(async()=>!(await call('terminal_open',{id:replacement.id,cwd:replacement.cwd,sessionId:replacement.sessionId})).running,'失败退出');
     check((await call('terminal_open',{id:replacement.id,cwd:replacement.cwd,sessionId:replacement.sessionId})).exitSuccess===false,'失败退出被误报为成功');
     await call('terminal_close',{id:replacement.id});
     reopenAccounts(agent,true);
     await until(()=>document.querySelector('[aria-label="CLI 认证"]'),'直接发起后台认证');
     check(!document.querySelector('[aria-label="账号登录终端"]'),'直接登录默认展开详情');
     const restarted=(await call('terminal_list')).find(t=>t.running&&t.sessionId===login.sessionId);
     check(restarted,'直接登录没有启动 CLI');
     if (${Boolean(screenshots)}) {
       await wait(500);
       check((await post('/capture',{name:'auth-collapsed'})).ok,'折叠状态截图失败');
       document.querySelector('.provider-login summary').click();
       await until(()=>document.querySelector('.provider-login-terminal .xterm-rows')?.textContent.includes('WAITING_FOR_AUTHORIZATION'),'截图用认证详情');
       await wait(300);
       check((await post('/capture',{name:'auth-expanded'})).ok,'展开状态截图失败');
       document.querySelector('.provider-login summary').click();
       await until(()=>!document.querySelector('.provider-login-terminal'),'收起认证详情');
     }
     press('重新发起登录');
     await until(async()=>(await call('terminal_list')).some(t=>t.running&&t.sessionId===login.sessionId&&t.id!==restarted.id),'界面重新发起登录');
     const fromUi=(await call('terminal_list')).find(t=>t.running&&t.sessionId===login.sessionId);
     check(!(await call('terminal_list')).some(t=>t.id===restarted.id),'界面重新发起保留了旧认证进程');
     await call('terminal_write',{id:fromUi.id,data:'approve\\r'});
     await until(()=>[...document.querySelectorAll('[role="status"]')].some(el=>el.textContent.includes('检查通过')),'默认账号自动确认');
     press('退出登录');
     await until(()=>[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='确认退出登录'&&!b.disabled),'退出登录确认');
     press('确认退出登录');
     await until(()=>[...document.querySelectorAll('[role="status"]')].some(el=>el.textContent.includes('尚未登录')),'退出后的状态');
     press('登录账号');
     await until(async()=>(await call('terminal_list')).some(t=>t.running&&t.sessionId===login.sessionId),'再次启动授权');
     const pending=(await call('terminal_list')).find(t=>t.running&&t.sessionId===login.sessionId);
     closeAccounts();
     await until(()=>!document.querySelector('[aria-label="CLI 认证"]'),'关闭认证弹窗');
     check((await call('terminal_list')).some(t=>t.id===pending.id&&t.running),'关闭弹窗终止了授权');
     reopenAccounts(agent,true);
     await until(()=>document.querySelector('[aria-label="CLI 认证"]'),'重新打开后恢复进度');
     check((await call('terminal_list')).some(t=>t.id===pending.id&&t.running),'重新打开后重启了授权');
     closeAccounts();
     await until(()=>!document.querySelector('[aria-label="CLI 认证"]'),'等待授权时关闭弹窗');
     await call('terminal_write',{id:pending.id,data:'approve\\r'});
     await until(async()=>!(await call('terminal_open',{id:pending.id,cwd:pending.cwd,sessionId:pending.sessionId})).running,'在弹窗外完成授权');
     reopenAccounts(agent);
     await until(()=>[...document.querySelectorAll('[role="status"]')].some(el=>el.textContent.includes('检查通过')),'重新打开后显示已有登录');
     press('重新登录');
     await until(()=>document.body.textContent.includes('登录命令已启动'),'启动可取消的登录');
     press('取消认证');
     await until(()=>document.body.textContent.includes('已取消认证。'),'显示取消结果');
     await until(async()=>!(await call('terminal_list')).some(t=>t.sessionId===login.sessionId),'取消按钮回收 CLI');
     closeAccounts();
   } else {
     await call('terminal_write',{id:login.id,data:(item.menu||'approve')+'\\r'});
     await until(async()=>!(await call('terminal_open',{id:login.id,cwd:login.cwd,sessionId:login.sessionId})).running,'认证退出 '+item.id);
     check((await call('terminal_open',{id:login.id,cwd:login.cwd,sessionId:login.sessionId})).exitSuccess===true,'认证回执失败 '+item.id);
     if(item.status)check((await call('provider_account_status',{agent})).readiness==='ready','认证后状态不匹配 '+item.id);
     await call('terminal_close',{id:login.id});
   }
   authMatrix.push(item.id);
 }
 stream.stop();if(${visual})reopenAccounts();await post('/result',{passed:true,authMatrix,managedLauncher:true,defaultLoginRetryCancelLogout:true,restartReplacesOnlyPreviousLogin:true,uiCreateRenameLogin:true,directLoginPty:true,detailsCollapsedByDefault:true,optionalAuth:{externalLogin:true,apiKey:true,customModelWhileAuthPending:true},modelsIsolated:true,tasksIsolated:true,nativeIdsIsolated:true,usageIsolated:true,activeLoginRefused:true,persistedSelection:true,realCliIsolation:actual,engine:'actual macOS WebKit'});
}catch(error){await post('/result',{passed:false,error:String(error)+' '+String(error.stack||''),body:document.body.innerText.slice(-3500)});}})();`;
try {
  await build({
    root: resolve("apps/desktop"),
    configFile: resolve("apps/desktop/vite.config.ts"),
    build: { outDir: output, emptyOutDir: true },
    plugins: [
      {
        name: "provider-account-native-entry",
        enforce: "pre",
        transform(code, id) {
          if (id === resolve("apps/desktop/src/main.tsx")) return source;
        },
      },
    ],
  });
  const config = join(output, "tauri.qa.json");
  await writeFile(
    config,
    JSON.stringify({
      productName,
      identifier,
      build: { beforeBuildCommand: "", frontendDist: output },
      bundle: { active: false, createUpdaterArtifacts: false },
      app: {
        windows: [
          {
            label: "main",
            title: "Lumo 账号实例原生验收",
            width: 1280,
            height: 900,
            titleBarStyle: "Overlay",
            hiddenTitle: true,
            backgroundThrottling: "disabled",
            trafficLightPosition: { x: 12, y: 26 },
          },
        ],
      },
    }),
  );
  await new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      [
        resolve("node_modules/@tauri-apps/cli/tauri.js"),
        "build",
        "--debug",
        ...(visual ? ["--bundles", "app"] : ["--no-bundle"]),
        "--config",
        config,
      ],
      { cwd: resolve("apps/desktop"), stdio: "inherit" },
    );
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? done() : reject(Error("Native build " + code))));
  });
  native = spawn(
    resolve(
      visual
        ? "apps/desktop/src-tauri/target/debug/bundle/macos/" +
            productName +
            ".app/Contents/MacOS/lumo"
        : "apps/desktop/src-tauri/target/debug/lumo",
    ),
    [],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "localhost,127.0.0.1,::1",
      },
    },
  );
  let timer;
  const report = await Promise.race([
    result,
    new Promise(
      (_, reject) =>
        (timer = setTimeout(() => reject(Error("native account test timeout")), 150000)),
    ),
  ]).finally(() => clearTimeout(timer));
  assert.equal(
    await readFile(join(external, "auth.json"), "utf8"),
    "external-sentinel",
    "External default credentials were changed",
  );
  const records = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    records
      .filter((item) => item.kind === "run" && /^[\da-f-]{36}$/.test(item.id))
      .every((item) => item.directory.includes("/instances/" + item.id + "/")),
    "Run escaped isolated account directories",
  );
  const final = { ...report, checkedAt: new Date().toISOString() };
  await mkdir(results, { recursive: true });
  await writeFile(
    join(results, "provider-instances-native-result.json"),
    JSON.stringify(final, null, 2),
  );
  assert.equal(report.passed, true, JSON.stringify(report));
  console.log("PASS", final);
  if (visual) {
    console.log("VISUAL_READY");
    await new Promise((done) => setTimeout(done, 180000));
  }
} finally {
  native?.kill();
  server.close();
  await rm(temp, { recursive: true, force: true });
}
