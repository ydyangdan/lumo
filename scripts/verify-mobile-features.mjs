import { verifyMobileSessionRecovery } from "./lib/verify-mobile-session-recovery.mjs";
import { verifyMobileAppearance } from "./lib/verify-mobile-appearance.mjs";
import { verifyMobileLanguages } from "./lib/verify-mobile-languages.mjs";
import { createMobileLumoFixture, verifyMobileLumo } from "./lib/verify-mobile-lumo.mjs";
import {
  createMobileImageFixture,
  verifyMobileImagePipeline,
} from "./lib/verify-mobile-image-pipeline.mjs";
import {
  createMobileSessionPinFixture,
  verifyMobileSessionPins,
} from "./lib/verify-mobile-session-pins.mjs";
import {
  createMobileMessageStatusFixture,
  verifyMobileMessageStatus,
} from "./lib/verify-mobile-message-status.mjs";
import {
  verifyMobileComposerViewport,
  verifyMobileSearchNavigation,
} from "./lib/verify-mobile-search.mjs";
import { build } from "./lib/build-frontend.mjs";
import { verifyMobileComposerInteractions } from "./lib/verify-mobile-composer-interactions.mjs";
import { installMobileSpeechFixture, verifyMobileVoice } from "./lib/verify-mobile-voice.mjs";
import { verifyMobileModelSettings } from "./lib/verify-mobile-model-settings.mjs";
import {
  createMobileFileDiffFixture,
  verifyMobileFileDiff,
} from "./lib/verify-mobile-file-diff.mjs";
import {
  createMobileTaskModelFixture,
  verifyMobileTaskModels,
} from "./lib/verify-mobile-task-models.mjs";
import {
  createMobileTaskStateFixture,
  verifyMobileTaskStates,
} from "./lib/verify-mobile-task-states.mjs";
import {
  createMobileSessionSwitchFixture,
  verifyMobileSessionSwitch,
} from "./lib/verify-mobile-session-switch.mjs";
import { createServer } from "node:http";
import { readFile, writeFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { resolve, extname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import WebSocket from "ws";
import { PNG } from "pngjs";
import { pairingLink, encode64, encryptPacket, decryptPacket } from "@lumo/protocol";

// Real mobile production export + desktop dispatch/store + public encrypted relay.
// Native file persistence and Agent execution use isolated adapters; no real Agent is invoked.
let origin = process.env.LUMO_PUBLIC_ORIGIN || "http://127.0.0.1:4545";
const sessionRecoveryOnly = process.argv.includes("--session-recovery-only");
const sessionSwitchOnly =
  sessionRecoveryOnly ||
  process.argv.includes("--session-switch-only") ||
  process.argv.includes("--artifacts-only");
const taskStatesOnly = process.argv.includes("--task-states-only");
const languagesOnly = process.argv.includes("--languages-only");
const appearanceOnly = process.argv.includes("--appearance-only");
const lumoOnly = process.argv.includes("--lumo-only");
const messageStatusOnly = process.argv.includes("--message-status-only");
const imagePipelineOnly = process.argv.includes("--image-pipeline-only");
const fileDiffOnly = process.argv.includes("--file-diff-only");
const sessionPinsOnly = process.argv.includes("--session-pins-only");
const keyboardOnly = process.argv.includes("--keyboard-only");
const sharesOnly = process.argv.includes("--shares-only");
if (sharesOnly && process.env.LUMO_LOCAL_RELAY !== "1")
  throw Error("--shares-only requires LUMO_LOCAL_RELAY=1");
const temp = await mkdtemp(
  join(process.env.LUMO_QA_TEMP_ROOT || tmpdir(), "lumo-mobile-features-"),
);
let relay;
if (process.env.LUMO_LOCAL_RELAY === "1") {
  const { createApp } = await import("../apps/server/src/app.ts");
  relay = await createApp({
    database: join(temp, "relay.sqlite"),
    logger: false,
  });
  await relay.listen({ host: "127.0.0.1", port: 0 });
  origin = `http://127.0.0.1:${relay.server.address().port}`;
}
const root = resolve(process.env.LUMO_MOBILE_DIST || "apps/mobile/dist");
const screenshots = resolve(process.env.LUMO_MOBILE_SCREENSHOTS || "work/deploy/screenshots");
await mkdir(screenshots, { recursive: true });
const capture = (name) => join(screenshots, name + ".png");
const harnessPath = join(temp, "mobile-desktop-harness.mjs");
await build({
  stdin: {
    contents: `
    import {useHub,patchSession} from './apps/desktop/src/lib/store';
    import {dispatchRemote,useRemote} from './apps/desktop/src/lib/remote';
    import {useRemoteAccess} from './apps/desktop/src/lib/remote-access';
    import {taskInbox,createTaskInboxClient,refreshTaskInbox,useTaskInbox} from './apps/desktop/src/lib/task-inbox';
    import {call} from './apps/desktop/src/lib/bridge';
    import {referenceBlock} from './apps/desktop/src/lib/text-references';
    if(${process.argv.includes("--task-models-only") || taskStatesOnly || lumoOnly || languagesOnly})Object.assign(taskInbox,createTaskInboxClient({request:call,refresh:refreshTaskInbox,synchronize:async()=>{}}));
    useRemote.setState({approved:true});
    useRemoteAccess.setState({access:{id:'qa-collaboration',accepting:true}});
    useHub.setState({sessions:[],detections:[{id:'codex',installed:true}],roles:[{id:'writer',name:'写作成员',agentId:'codex'},{id:'reviewer',name:'审阅成员',agentId:'codex'}],save:async()=>{},send:async(text,files,options)=>{
      globalThis.__mobileSmoke.sent={text,files,sessionId:options.sessionId,textReferences:options.textReferences};
      const current=useHub.getState().sessions.find(s=>s.id===options.sessionId);
      const blocks=[{id:'sent-text',type:'text',text},...(options.textReferences||[]).map(referenceBlock)];
      if(current?.status==='thinking'){
        patchSession(options.sessionId,s=>({...s,queuedMessages:[...(s.queuedMessages||[]),{id:options.clientMessageId || crypto.randomUUID(),hostQueued:true,queueRevision:0,role:'user',name:'手机',time:Date.now(),blocks,attachments:files}]}));return;
      }
      patchSession(options.sessionId,s=>({...s,status:'completed',messages:[...s.messages,{id:options.clientMessageId || crypto.randomUUID(),role:'user',name:'手机',blocks,attachments:files,time:Date.now()}]}));
    }});
    export {dispatchRemote as dispatch,useHub,useTaskInbox};
  `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: harnessPath,
  banner: {
    js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);",
  },
  define: { "import.meta.env": JSON.stringify({ VITE_LUMO_API: origin }) },
  plugins: [
    {
      name: "isolated-native-adapter",
      setup(builder) {
        builder.onResolve(
          { filter: /^(?:\.\/bridge|\.\/apps\/desktop\/src\/lib\/bridge)$/ },
          () => ({
            path: "bridge",
            namespace: "smoke",
          }),
        );
        builder.onLoad({ filter: /.*/, namespace: "smoke" }, () => ({
          contents: `
      import {writeFile} from 'node:fs/promises';import {join} from 'node:path';
      export const desktop=false;export const uid=()=>crypto.randomUUID();export const chooseDirectory=async()=>null;export const chooseFile=async()=>null;export const errorText=e=>e.message||String(e);
      export async function call(command,args){if(command==='remote_conversation_share')return globalThis.__mobileSmoke.shareRequest(args);
      if(command==='read_workspace_diff'&&globalThis.__mobileSmoke.fileDiff)return globalThis.__mobileSmoke.fileDiff.read(args);
      if(globalThis.__mobileSmoke.taskModels){const result=await globalThis.__mobileSmoke.taskModels.native(command,args);if(result.handled)return result.value;}if(command==='discover_agent_models'){
        globalThis.__mobileSmoke.modelDiscoveries.push(args.agent.instanceId||'default');
        await new Promise(resolve=>setTimeout(resolve,250));
        if(globalThis.__mobileSmoke.failModels)throw Error('fixture model discovery unavailable');
        if(args.agent.protocol==='claude')return [{id:'sonnet',name:'Claude Sonnet',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'max'}]}];
        if(args.agent.id==='cursor')return [{id:'grok-4.7-low',name:'Grok 4.7 Low'},{id:'grok-4.7-xhigh-fast',name:'Grok 4.7 Extra High Fast'}];
        return args.agent.instanceId ? [{id:'account-model',name:'账号专属模型',isDefault:true}]
          : [{id:'qa-model',name:'QA Model',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'},{reasoningEffort:'high'},{reasoningEffort:'xhigh'}]}];
      }if(command==='host_team_control'){
 const hub=globalThis.__mobileSmoke.hub;const s=hub.getState().sessions.find(s=>s.id===args.sessionId);
 globalThis.__mobileSmoke.teamControls.push(args);
 return {id:s.teamRun.id,sessionId:s.id,revision:(s.teamRun.hostRevision||0)+1,teamRun:{...s.teamRun,hostRevision:(s.teamRun.hostRevision||0)+1,status:args.action==='pause'?'paused':'active'},execution:null,status:args.action==='pause'?'cancelled':'thinking'};
 }if(command==='host_queue_lease'){globalThis.__mobileSmoke.leases.push(args);return {ok:true};}if(command==='host_queue_remove'||command==='host_queue_control'){
 const hub=globalThis.__mobileSmoke.hub;const session=hub.getState().sessions.find(s=>s.id===args.sessionId);const item=session?.queuedMessages?.find(m=>m.id===args.messageId);
 if(!item||item.queueRevision!==args.revision)throw Error('queue revision mismatch');
 hub.getState().update({sessions:hub.getState().sessions.map(s=>s.id!==args.sessionId?s:{...s,status:command==='host_queue_control'?'completed':s.status,queuedMessages:s.queuedMessages.filter(m=>m.id!==item.id),messages:command==='host_queue_control'?[...s.messages,item]:s.messages})});return {ok:true};}if(command==='read_preview_page'){if(globalThis.__mobileSmoke.fileDiff && args.path==='reports/report.md'){const data='文件返回验收正文';return {data,bytes:Buffer.byteLength(data),nextOffset:null};}return {bytes:Buffer.byteLength(globalThis.__mobileSmoke.artifactHTML),data:'',nextOffset:null};}if(command==='read_workspace_asset'){globalThis.__mobileSmoke.artifactReads=(globalThis.__mobileSmoke.artifactReads||0)+1;const data=Buffer.from(globalThis.__mobileSmoke.artifactFiles?.[args.path] || globalThis.__mobileSmoke.artifactHTML).toString('base64');return{data,bytes:Buffer.byteLength(globalThis.__mobileSmoke.artifactHTML)};}if(command==='read_message_image'){globalThis.__mobileSmoke.media.push(args);return {data:globalThis.__mobileSmoke.image,mime:'image/png',width:320,height:200};}if(command==='import_attachment'){const bytes=Buffer.from(args.data,'base64');const path=join(globalThis.__mobileSmoke.root,crypto.randomUUID());await writeFile(path,bytes);return {id:crypto.randomUUID(),name:args.name,size:bytes.length,mime:'text/plain',path};}if(command==='browse_remote_projects')return {path:args.path||'/home/qa',name:args.path?'Project':'qa',parent:args.path?'/home/qa':null,entries:args.path?[]:[{name:'Project',path:'/home/qa/Project',kind:'directory'},{name:'report.pdf',path:'/home/qa/report.pdf',kind:'file'}]};if(command==='select_remote_project')return args.path.endsWith('.pdf')?{path:'/home/qa',filePath:args.path,name:'report.pdf'}:{path:args.path,name:'Project'};return null;}
    `,
          loader: "js",
        }));
      },
    },
  ],
});
const pixels = new PNG({ width: 320, height: 200 });
for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = (i * 73 + (i >> 8) * 31) % 256;
const imagePixels = imagePipelineOnly ? new PNG({ width: 400, height: 300 }) : pixels;
if (imagePipelineOnly) {
  const noise = randomBytes(imagePixels.data.length);
  for (let i = 0; i < noise.length; i++) imagePixels.data[i] = i % 4 === 3 ? 255 : noise[i];
}
globalThis.__mobileSmoke = {
  root: temp,
  image: PNG.sync.write(imagePixels).toString("base64"),
  media: [],
  leases: [],
  teamControls: [],
  modelDiscoveries: [],
  modelRequests: [],
};
const { dispatch, useHub, useTaskInbox } = await import(pathToFileURL(harnessPath));
globalThis.__mobileSmoke.hub = useHub;
if (sharesOnly) {
  globalThis.__mobileSmoke.shareRequest = async ({ action, id, payload }) => {
    const response = await fetch(origin + "/v1/shares" + (id ? "/" + id : ""), {
      method: { list: "GET", create: "POST", update: "PATCH", delete: "DELETE" }[action],
      headers: {
        authorization: "Bearer " + "a".repeat(64),
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (response.status === 204) return null;
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    return result;
  };
  useHub.setState({
    sessions: [
      {
        id: "share-qa",
        name: "移动端会话分享验收",
        agentId: "codex",
        mode: "single",
        status: "completed",
        created: Date.now() - 1000,
        roleIds: [],
        messages: [
          ...Array.from({ length: 3 }, (_, i) => ({
            id: "public-" + i,
            role: "user",
            time: Date.now() + i,
            blocks: [{ id: "text", type: "text", text: "公开内容。".repeat(4000) }],
          })),
          {
            id: "branded",
            role: "assistant",
            agentId: "codex",
            time: Date.now() + 3,
            status: "completed",
            blocks: [
              { id: "branded-text", type: "text", text: "这是公开答复。" },
              { id: "local-trace", type: "thinking", text: "这段执行内容不会公开。" },
            ],
          },
          {
            id: "reviewed",
            role: "user",
            time: Date.now() + 4,
            blocks: [
              {
                id: "text",
                type: "text",
                text: "**分享验收可见正文** · **内部项目代号** · qa-share@example.test\n\n- 第二段代号\n- `保留代码`",
              },
            ],
          },
          {
            id: "excluded",
            role: "assistant",
            time: Date.now() + 5,
            blocks: [{ id: "text", type: "text", text: "这条回复不会公开" }],
          },
        ],
      },
    ],
  });
}
if (process.argv.includes("--task-models-only"))
  globalThis.__mobileSmoke.taskModels = createMobileTaskModelFixture({ useHub, useTaskInbox });
if (taskStatesOnly || languagesOnly)
  globalThis.__mobileSmoke.taskModels = createMobileTaskStateFixture({ useHub, useTaskInbox });
if (lumoOnly)
  globalThis.__mobileSmoke.taskModels = createMobileLumoFixture({ useHub, useTaskInbox });
if (messageStatusOnly)
  globalThis.__mobileSmoke.messageStatus = createMobileMessageStatusFixture(useHub, useTaskInbox);
if (imagePipelineOnly) createMobileImageFixture(useHub);
if (fileDiffOnly || appearanceOnly)
  globalThis.__mobileSmoke.fileDiff = createMobileFileDiffFixture(useHub);
if (sessionPinsOnly) globalThis.__mobileSmoke.sessionPins = createMobileSessionPinFixture(useHub);
if (
  sessionSwitchOnly ||
  process.argv.includes("--composer-only") ||
  process.argv.includes("--voice-only")
)
  globalThis.__mobileSmoke.sessionSwitch = createMobileSessionSwitchFixture(useHub);
if (sessionRecoveryOnly) {
  globalThis.__mobileSmoke.sessionSwitch.delay = 0;
  globalThis.__mobileSmoke.sessionRecovery = {
    requests: [],
    pendingHistory: [],
    holdHistory: true,
    holdStop: false,
  };
}
if (process.argv.includes("--composer-only")) {
  globalThis.__mobileSmoke.sessionSwitch.delay = 0;
  globalThis.__mobileSmoke.mobileInput = { chunkDelay: 60 };
  useHub.setState({
    scan: async () => {},
    libraryRoot: "/qa",
    roles: useHub.getState().roles.map((role) => ({ ...role, identity: "移动端验收成员" })),
    resources: Array.from({ length: 25 }, (_, index) => ({
      id: `qa-skill-${index + 1}`,
      kind: "skill",
      name: `引用样例 ${index + 1}`,
      path: `/qa/skills/${index + 1}/SKILL.md`,
      content: "用于移动端建议列表滚动验收。",
    })),
  });
}
let fixtureLink;
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/__qa" && fixtureLink) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        `<script>localStorage.setItem('lumo.telemetry','false');localStorage.setItem('lumo.pairing',${JSON.stringify(fixtureLink)});location.replace('/');</script>`,
      );
      return;
    }
    let path = resolve(root, "." + new URL(req.url, "http://localhost").pathname);
    if (path !== root && !path.startsWith(root + "/")) throw Error("path");
    if (path === root) path = resolve(root, "index.html");
    res.setHeader(
      "Content-Type",
      { ".js": "text/javascript", ".html": "text/html", ".ttf": "font/ttf" }[extname(path)] ||
        "application/octet-stream",
    );
    res.end(await readFile(path));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const address = process.env.LUMO_MOBILE_URL || `http://127.0.0.1:${server.address().port}`;
const headers = { origin, "x-lumo-client": "web" };
let browser, socket, pairing;
verification: try {
  if (process.argv.includes("--models-only"))
    useHub.setState({
      detections: [
        ...useHub.getState().detections,
        { id: "claude", installed: true },
        { id: "cursor", installed: true },
      ],
      workspaces: [
        { id: "mobile-project-a", name: "移动测试项目 A", path: "/qa/mobile-a" },
        { id: "mobile-project-b", name: "移动测试项目 B", path: "/qa/mobile-b" },
      ],
      providerInstances: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          agentId: "codex",
          name: "备用账号",
          createdAt: Date.now(),
        },
      ],
    });
  pairing = await (await fetch(origin + "/v1/pairings", { method: "POST", headers })).json();
  const key = encode64(randomBytes(32));
  socket = new WebSocket(origin.replace(/^http/, "ws") + "/v1/relay");
  await new Promise((done, reject) => {
    socket.once("open", done);
    socket.once("error", reject);
  });
  const send = (value) =>
    socket.send(
      JSON.stringify({
        type: "packet",
        payload: encryptPacket(key, pairing.room, value, (n) => randomBytes(n)),
      }),
    );
  const ready = new Promise((done) =>
    socket.on("message", (data) => {
      if (JSON.parse(data.toString()).type === "ready") done();
    }),
  );
  socket.send(
    JSON.stringify({
      type: "auth",
      role: "desktop",
      room: pairing.room,
      token: pairing.desktopToken,
    }),
  );
  await ready;
  const backgroundTasks = [];
  let deviceTask;
  const availability = {
    settings: {
      onPower: true,
      duringTasks: true,
      launchAtLogin: false,
      wakeBridge: false,
      wakeMac: "",
      wakeBroadcast: "",
    },
    platform: "macos",
    supported: true,
    powerSource: "ac",
    preventingSleep: true,
    activeTasks: 0,
    error: "",
    loginRecovery: false,
    unattendedLogout: false,
    nativeTasks: true,
    checkedAt: Date.now(),
  };
  let chain = Promise.resolve();
  let delayedSnapshot;
  let sendProjection;
  let releaseSendProjection;
  let firstSendId;
  const getSnapshot = async () =>
    delayedSnapshot ?? (await dispatch({ type: "request", method: "snapshot" }));
  const lumoFixture = lumoOnly ? globalThis.__mobileSmoke.taskModels : undefined;
  socket.on("message", (data) => {
    const packet = JSON.parse(data.toString());
    if (packet.type !== "packet") return;
    chain = chain
      .then(async () => {
        const request = decryptPacket(key, pairing.room, packet.payload);
        if (request.type === "hello") {
          send({ type: "consent", allowed: true });
          send({
            type: "snapshot",
            result: await dispatch({ type: "request", method: "snapshot" }),
          });
          return;
        }
        if (request.type !== "request") return;
        if (lumoFixture) await lumoFixture.beforeRequest(request);
        const recovery = globalThis.__mobileSmoke.sessionRecovery;
        if (recovery) {
          recovery.requests.push({ id: request.id, method: request.method, args: request.args });
          if (
            request.method === "view_session" &&
            !request.args?.version &&
            recovery.dropForcedViewOnce
          ) {
            recovery.dropForcedViewOnce = false;
            return;
          }
          if (
            request.method === "message_history" &&
            (recovery.holdHistory || request.args?.before === recovery.holdHistoryCursor)
          ) {
            recovery.pendingHistory.push(request);
            return;
          }
          if (request.method === "stop_run" && recovery.holdStop) return;
        }
        const sessionSwitch = globalThis.__mobileSmoke.sessionSwitch;
        if (sessionSwitch)
          sessionSwitch.requests.push({ method: request.method, args: request.args });
        if (request.method === "agent_models") {
          globalThis.__mobileSmoke.modelRequests.push(request.args);
          if (globalThis.__mobileSmoke.modelRequestGate)
            await globalThis.__mobileSmoke.modelRequestGate;
        }
        try {
          if (
            request.method === "view_session" &&
            globalThis.__mobileSmoke.messageStatus?.unavailableSession === request.args?.sessionId
          )
            throw Error("验收会话暂时无法读取");
          if (
            sessionSwitch &&
            ["view_session", "snapshot"].includes(request.method) &&
            sessionSwitch.failSession === request.args?.sessionId
          )
            throw Error("fixture conversation temporarily unavailable");
          if (
            !process.argv.includes("--models-only") &&
            !lumoOnly &&
            !messageStatusOnly &&
            !fileDiffOnly &&
            !process.argv.includes("--voice-only") &&
            request.method === "send_message" &&
            !globalThis.__mobileSmoke.sent
          ) {
            if (!firstSendId) {
              firstSendId = request.args.clientMessageId;
              throw new Error("电脑暂时无法接收，请重试");
            }
            assert.equal(request.args.clientMessageId, firstSendId);
            // Only the main delivery scenario releases this hold on view_session.
            if (!sessionSwitch) {
              delayedSnapshot = await getSnapshot();
              sendProjection = new Promise((done) => {
                releaseSendProjection = done;
              });
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
          }
          if (request.method === "view_session" && sendProjection) await sendProjection;
          const fixtures = {
            availability_status: availability,
            native_catalog: {
              agents: [{ id: "codex", name: "Codex" }],
              workspaces: [{ id: "qa-project", name: "示例项目" }],
            },
            native_tasks: { tasks: backgroundTasks },
            device_task_result: { text: "来自电脑的协作结果", nextOffset: null },
          };
          let result;
          if (request.method === "native_run") {
            assert.equal(request.args.text, "整理今天的后台记录");
            const task = {
              id: "qa-native-task",
              sessionId: "qa-background-chat",
              runId: "qa-background-run",
              text: request.args.text,
              createdAt: Date.now(),
              status: "completed",
              approvals: [],
              result: { status: "completed", text: "后台执行结果已同步" },
            };
            if (!backgroundTasks.length) backgroundTasks.push(task);
            result = { id: task.id, sessionId: task.sessionId, runId: task.runId, accepted: true };
          } else if (request.method === "dispatch_device_task") {
            assert.equal(request.args.text, "在电脑上检查构建状态");
            assert.equal(request.args.origin.deviceName, "手机");
            deviceTask = request.args.taskId;
            result = await dispatch(request);
            const session = useHub.getState().sessions.find((item) => item.id === result.id);
            useHub.setState({
              sessions: useHub.getState().sessions.map((item) =>
                item === session
                  ? {
                      ...item,
                      status: "completed",
                      messages: [
                        ...item.messages,
                        {
                          id: "qa-device-reply",
                          name: "Codex",
                          role: "assistant",
                          time: Date.now(),
                          status: "completed",
                          blocks: [{ id: "qa-result", type: "text", text: "来自电脑的协作结果" }],
                        },
                      ],
                    }
                  : item,
              ),
            });
          } else {
            result = fixtures[request.method] ?? (await dispatch(request));
          }
          const mobileInput = globalThis.__mobileSmoke.mobileInput;
          if (mobileInput && request.method === "upload_begin" && mobileInput.legacy)
            result = { id: result.id };
          if (mobileInput && request.method === "upload_chunk") {
            if (mobileInput.dropNextChunk) {
              mobileInput.dropNextChunk = false;
              mobileInput.waitingChunk = request.args;
              return;
            }
            await new Promise((done) => setTimeout(done, mobileInput.chunkDelay));
          }
          if (sessionSwitch) {
            sessionSwitch.responses.push({
              method: request.method,
              args: request.args,
              bytes: Buffer.byteLength(JSON.stringify(result ?? null)),
              unchanged: result?.unchanged,
            });
            if (["view_session", "snapshot"].includes(request.method) && request.args?.sessionId)
              await new Promise((done) => setTimeout(done, sessionSwitch.delay));
          }
          send({
            type: "response",
            id: request.id,
            result: request.method === "snapshot" && delayedSnapshot ? delayedSnapshot : result,
          });
        } catch (e) {
          send({ type: "response", id: request.id, error: e.message });
        }
        if (!sessionSwitch)
          send({
            type: "snapshot",
            result: await getSnapshot(),
          });
      })
      .catch((error) => {
        console.error(error);
      });
  });
  fixtureLink = pairingLink(origin, pairing.room, pairing.mobileToken, key);
  if (
    (sessionPinsOnly ||
      lumoOnly ||
      messageStatusOnly ||
      taskStatesOnly ||
      process.argv.includes("--task-models-only") ||
      sessionSwitchOnly ||
      process.argv.includes("--composer-only")) &&
    process.argv.includes("--preview")
  ) {
    console.log(`Mobile preview: ${address}/__qa`);
    await new Promise((done) => process.once("SIGINT", done));
    break verification;
  }
  const engine = process.env.LUMO_MOBILE_ENGINE || "chromium";
  const engines = process.env.LUMO_QA_PLAYWRIGHT
    ? await import(pathToFileURL(resolve(process.env.LUMO_QA_PLAYWRIGHT)).href)
    : { webkit, chromium };
  browser = await (engine === "webkit" ? engines.webkit : engines.chromium).launch({
    headless: true,
    ...(taskStatesOnly ? { slowMo: 120 } : {}),
    ...(engine === "webkit" ? {} : { channel: "chrome" }),
  });
  if (languagesOnly) {
    await verifyMobileLanguages({ browser, address, fixtureLink, screenshots, engine });
    break verification;
  }
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    locale: "zh-CN",
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    ...(messageStatusOnly || taskStatesOnly || sessionRecoveryOnly || keyboardOnly
      ? { recordVideo: { dir: screenshots, size: { width: 393, height: 852 } } }
      : {}),
  });
  if (process.argv.includes("--voice-only")) await installMobileSpeechFixture(context);
  await context.addInitScript(() => {
    if (window === window.top) localStorage.setItem("lumo.telemetry", "false");
  });
  const link = pairingLink(origin, pairing.room, pairing.mobileToken, key);
  await context.addInitScript((link) => {
    if (window === window.top) localStorage.setItem("lumo.pairing", link);
  }, link);
  if (process.argv.includes("--composer-only") || sessionRecoveryOnly || lumoOnly)
    await context.addInitScript(() => {
      window.__qaSockets = [];
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          window.__qaSockets.push(this);
        }
        send(data) {
          if (!window.__qaMuteNetwork) super.send(data);
        }
      };
    });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.setDefaultNavigationTimeout(60000);
  const errors = [];
  const alerts = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", async (dialog) => {
    if (dialog.type() === "confirm") await dialog.accept();
    else {
      alerts.push(dialog.message());
      await dialog.dismiss();
    }
  });
  const more = () => page.getByRole("button", { name: "更多", exact: true }).click();
  const closePanel = async () => {
    const close = page.getByRole("button", { name: "关闭选择", exact: true });
    if (await page.getByRole("dialog", { name: "会话列表", exact: true }).count())
      await page.mouse.click(page.viewportSize().width - 4, 200);
    else if ((await close.count()) > 1) await close.last().click();
    else if (await close.count()) await page.mouse.click(8, 65);
    else await page.getByRole("button", { name: "返回", exact: true }).click();
  };
  const manageCurrent = async () => {
    await more();
    await page.getByRole("button", { name: "管理当前会话", exact: true }).click();
  };
  const capturePanel = async (name) => {
    await page.waitForTimeout(320);
    await page.screenshot({ path: capture(name) });
  };
  if (appearanceOnly) {
    await verifyMobileAppearance({ page, address, screenshots, engine });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  await page.goto(sharesOnly ? address + "/#/chat/share-qa" : address);
  if (fileDiffOnly) {
    await verifyMobileFileDiff({
      page,
      fixture: globalThis.__mobileSmoke.fileDiff,
      output: screenshots,
      engine,
      send,
      dispatch,
      sent: () => globalThis.__mobileSmoke.sent,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  if (sharesOnly) {
    const button = (name) => page.getByRole("button", { name, exact: true });
    const history = page.getByTestId("conversation-message-history");
    const reviewed = history.locator("#conversation-message-reviewed");
    const bodyText = reviewed.getByText("内部项目代号", { exact: true });
    await bodyText.waitFor();
    await history.evaluate((node) => (window.shareQaHistory = node));
    await bodyText.evaluate((node) => (window.shareQaMarkdown = node));
    await more();
    await button("分享当前会话").click();
    await button("从这里选到最后一条").waitFor();
    assert(await history.evaluate((node) => node === window.shareQaHistory));
    assert(await bodyText.evaluate((node) => node === window.shareQaMarkdown));
    assert.doesNotMatch(await reviewed.innerText(), /\*\*|`保留代码`/);
    await reviewed.scrollIntoViewIfNeeded();
    await button("从这里选到最后一条").click();
    await reviewed.getByRole("checkbox", { checked: true }).waitFor();
    const selectAll = page.getByRole("switch", { name: "全选消息", exact: true });
    if (!(await selectAll.isChecked())) await selectAll.click();
    await history.locator("#conversation-message-excluded").getByRole("checkbox").click();
    const selectText = async (locator, value) =>
      locator.evaluate((node, text) => {
        node.scrollIntoView({ block: "center" });
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        let part = walker.nextNode();
        while (part && !part.textContent.includes(text)) part = walker.nextNode();
        if (!part) throw Error("Markdown 选区正文未找到");
        const selection = window.getSelection();
        const range = document.createRange();
        const start = part.textContent.indexOf(text);
        range.setStart(part, start);
        range.setEnd(part, start + text.length);
        selection.removeAllRanges();
        selection.addRange(range);
      }, value);
    const reviewedCheck = reviewed.getByRole("checkbox");
    const highlights = () =>
      page.evaluate(() =>
        Array.from(CSS.highlights?.get("share-annotation") || [], (range) => range.toString()),
      );
    await reviewedCheck.click();
    await selectText(bodyText, "内部项目代号");
    await button("遮盖").click();
    await reviewed.getByText("已标注遮盖", { exact: true }).waitFor();
    assert.equal(await reviewedCheck.isChecked(), false);
    assert.deepEqual(await highlights(), []);
    await reviewedCheck.click();
    if (await page.evaluate(() => !!CSS.highlights && typeof Highlight !== "undefined"))
      assert.deepEqual(await highlights(), ["内部项目代号"]);
    await button("预览分享").click();
    const preview = page.locator('[data-share-row="reviewed"]').last();
    const branded = page.locator('[data-share-row="branded"]').last();
    await branded.getByText("Codex", { exact: true }).waitFor();
    assert.equal(
      await branded.locator("img").evaluate((img) => img.complete && img.naturalWidth > 0),
      true,
    );
    await preview.getByText("【已遮盖】", { exact: true }).waitFor();
    assert.match(await preview.innerText(), /【邮箱】/);
    assert.doesNotMatch(await preview.innerText(), /内部项目代号|qa-share@example.test|\*\*/);
    await selectText(preview, "第二段代号");
    await button("遮盖").click();
    const secondMask = preview.getByText("【已遮盖】", { exact: true }).last();
    await selectText(secondMask, "已遮盖");
    await button("仅保留选区").waitFor();
    assert.equal(await button("取消遮盖").count(), 0);
    const point = await secondMask.evaluate((node) => {
      window.getSelection().removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
    await page.touchscreen.tap(point.x, point.y);
    await button("取消遮盖").waitFor();
    await page.screenshot({ path: capture("mobile-share-unmask") });
    await button("取消遮盖").click();
    await preview.getByText("第二段代号", { exact: true }).waitFor();
    assert.match(await preview.innerText(), /【已遮盖】/);
    await selectText(preview, "第二段代号");
    await button("遮盖").click();
    await page.goBack();
    await button("预览分享").waitFor();
    assert.equal(new URL(page.url()).hash, "#/chat/share-qa");
    assert(await history.evaluate((node) => node === window.shareQaHistory));
    assert(await bodyText.evaluate((node) => node === window.shareQaMarkdown));
    await button("预览分享").click();
    await preview.getByText("【已遮盖】", { exact: true }).first().scrollIntoViewIfNeeded();
    await button("核对发布原文").click();
    const publishedText = await preview.locator("[data-message-body]").innerText();
    assert.match(publishedText, /\*\*分享验收可见正文\*\*/);
    assert.doesNotMatch(publishedText, /内部项目代号|第二段代号|qa-share@example.test/);
    await button("查看格式预览").click();
    await page.screenshot({ path: capture("mobile-share-preview") });
    await button("发布分享").click();
    await page.getByText("分享链接已生成", { exact: true }).waitFor();
    const url = await page.getByText(new RegExp("^" + origin + "/share/")).innerText();
    const viewed = await fetch(url);
    assert.equal(viewed.status, 200);
    const body = await viewed.text();
    assert.match(body, /分享验收可见正文/);
    const displayed = await page.evaluate((html) => {
      const doc = new DOMParser().parseFromString(html, "text/html");
      const message = doc.querySelector("article:last-child .body");
      return {
        text: message.textContent,
        strong: message.querySelector("strong")?.textContent,
        code: message.querySelector("code")?.textContent,
        listItems: message.querySelectorAll("li").length,
        masks: message.querySelectorAll("mark.share-mask").length,
      };
    }, body);
    assert.equal(displayed.strong, "分享验收可见正文");
    assert.equal(displayed.code, "保留代码");
    assert.equal(displayed.listItems, 2);
    assert.equal(displayed.masks, publishedText.split("【已遮盖】").length - 1);
    assert.doesNotMatch(displayed.text, /\*\*分享验收可见正文\*\*/);
    assert.match(body, /【已遮盖】/);
    assert.doesNotMatch(
      body,
      /内部项目代号|第二段代号|qa-share@example.test|这条回复不会公开|这段执行内容不会公开/,
    );
    assert.match(body, /\/share\/agent-logos\/codex\.png/);
    assert.equal((body.match(/<article /g) || []).length, 5);
    await button("完成").click();
    await more();
    await button("设置").click();
    await button("分享管理").click();
    await page.getByText("移动端会话分享验收", { exact: true }).last().waitFor();
    const beforeExpiry = await page.getByText(/^到期 \d/).innerText();
    await button("编辑到期时间").click();
    const minute = page.getByRole("textbox", { name: "分钟", exact: true });
    await minute.fill(String((Number(await minute.inputValue()) + 1) % 60).padStart(2, "0"));
    await button("确定到期时间").click();
    await page
      .getByText(/^到期 \d/)
      .filter({ hasNotText: beforeExpiry })
      .waitFor();
    await button("删除分享").click();
    await page.getByText("暂无分享链接", { exact: true }).waitFor();
    assert.equal((await fetch(url)).status, 404);
    await page.goBack();
    await button("分享管理").waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    console.log(
      "PASS mobile paired share: original Markdown rows, inline and preview masking, multipart publish, excluded rows, expiry edit, deletion, and settings navigation",
    );
    break verification;
  }
  if (lumoOnly) {
    await verifyMobileLumo({
      page,
      fixture: globalThis.__mobileSmoke.taskModels,
      useHub,
      output: screenshots,
      errors,
      alerts,
      engine,
      browserVersion: browser.version(),
    });
    break verification;
  }
  if (imagePipelineOnly) {
    await verifyMobileImagePipeline({
      page,
      smoke: globalThis.__mobileSmoke,
      output: screenshots,
      engine,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  if (keyboardOnly) {
    await page.getByRole("textbox", { name: "任务消息", exact: true }).waitFor();
    const checks = [];
    for (const viewport of [
      { width: 393, height: 852 },
      { width: 320, height: 740 },
      { width: 852, height: 393 },
    ]) {
      await page.setViewportSize(viewport);
      await page.screenshot({ path: capture(`keyboard-web-before-${viewport.width}`) });
      await verifyMobileComposerViewport(page, capture(`keyboard-web-visible-${viewport.width}`));
      checks.push({ ...viewport, draftAndFocusPreserved: true, layoutRestoredAfterHide: true });
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    await writeFile(
      join(screenshots, "keyboard-web-verification.json"),
      JSON.stringify(
        {
          passed: true,
          engine,
          checks,
          scope:
            "Production mobile Web export and real encrypted relay; synthetic visualViewport IME bounds. Android native behavior is checked separately.",
        },
        null,
        2,
      ) + "\n",
    );
    const video = page.video();
    await context.close();
    await video?.saveAs(join(screenshots, `keyboard-web-${engine}.webm`));
    break verification;
  }
  if (sessionPinsOnly) {
    await verifyMobileSessionPins({
      page,
      fixture: globalThis.__mobileSmoke.sessionPins,
      useHub,
      dispatch,
      send,
      output: screenshots,
      engine,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  if (messageStatusOnly) {
    await verifyMobileMessageStatus({
      page,
      fixture: globalThis.__mobileSmoke.messageStatus,
      useHub,
      dispatch,
      send,
      output: screenshots,
      engine,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    const video = page.video();
    await context.close();
    await video?.saveAs(join(screenshots, `mobile-message-status-${engine}.webm`));
    await video?.delete();
    break verification;
  }
  if (process.argv.includes("--voice-only")) {
    try {
      await verifyMobileVoice({ page, smoke: globalThis.__mobileSmoke, output: screenshots });
    } catch (error) {
      await page.screenshot({ path: capture("mobile-voice-failure") });
      console.log(
        JSON.stringify(
          {
            page: await page.locator("body").innerText(),
            requests: globalThis.__mobileSmoke.sessionSwitch.requests.slice(-12),
          },
          null,
          2,
        ),
      );
      throw error;
    }
    assert.deepEqual(errors, []);
    break verification;
  }
  if (process.argv.includes("--composer-only")) {
    await verifyMobileComposerInteractions({
      page,
      fixture: globalThis.__mobileSmoke.sessionSwitch,
      smoke: globalThis.__mobileSmoke,
      useHub,
      output: screenshots,
      engine,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  if (sessionRecoveryOnly) {
    await verifyMobileSessionRecovery({
      page,
      fixture: globalThis.__mobileSmoke.sessionRecovery,
      useHub,
      dispatch,
      send,
      output: screenshots,
      alerts,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    const recoveryVideo = page.video();
    await context.close();
    await recoveryVideo?.saveAs(join(screenshots, "mobile-session-recovery.webm"));
    break verification;
  }
  if (sessionSwitchOnly) {
    await verifyMobileSessionSwitch({
      page,
      fixture: globalThis.__mobileSmoke.sessionSwitch,
      useHub,
      dispatch,
      send,
      output: screenshots,
      artifactsOnly: process.argv.includes("--artifacts-only"),
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  if (taskStatesOnly) {
    await verifyMobileTaskStates({
      page,
      fixture: globalThis.__mobileSmoke.taskModels,
      useTaskInbox,
      output: screenshots,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    await context.close();
    await page.video()?.saveAs(join(screenshots, "mobile-tasks.webm"));
    break verification;
  }
  if (process.argv.includes("--task-models-only")) {
    await verifyMobileTaskModels({
      page,
      fixture: globalThis.__mobileSmoke.taskModels,
      smoke: globalThis.__mobileSmoke,
      useHub,
      output: screenshots,
      engine,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  if (process.argv.includes("--models-only")) {
    await verifyMobileModelSettings({
      page,
      useHub,
      smoke: globalThis.__mobileSmoke,
      output: screenshots,
      send,
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(alerts, []);
    break verification;
  }
  await more();
  await page.getByText("连接管理", { exact: true }).click();
  await page.getByText("电脑已连接", { exact: true }).waitFor();
  assert.equal(await page.getByText("离开电脑后工作", { exact: true }).count(), 0);
  assert.equal(await page.getByText("多电脑协作", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "重新连接", exact: true }).count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 5));
  await page.reload();
  assert.ok(page.url().includes("#/device"));
  await page.getByText("电脑已连接", { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: capture("mobile-devices") });
  await context.setOffline(true);
  await page.waitForTimeout(300);
  await context.setOffline(false);
  await page.getByText("电脑已连接", { exact: true }).waitFor({ timeout: 30000 });
  console.log(
    "PASS: saved pairing restores after reload/network recovery; connected device screen fits viewport",
  );
  await closePanel();
  const listButton = page.getByRole("button", {
    name: "切换会话",
    exact: true,
  });
  assert.ok((await listButton.boundingBox()).x < 60);
  await listButton.click();
  const drawer = page.getByRole("dialog", { name: "会话列表", exact: true });
  await drawer.waitFor();
  await page.waitForFunction(() => {
    const r = document
      .querySelector('[role=dialog][aria-label="会话列表"]')
      ?.getBoundingClientRect();
    return r && Math.abs(r.left) < 2;
  });
  const drawerBounds = await drawer.boundingBox();
  assert.ok(Math.abs(drawerBounds.x) < 2 && drawerBounds.width < 393 && drawerBounds.height > 800);
  await page.screenshot({
    path: capture("mobile-session-drawer"),
  });

  await page.evaluate(() => {
    window.__drawerFrames = [];
    const start = performance.now();
    const sample = () => {
      const backdrop = document.querySelector('[data-testid="mobile-session-drawer-backdrop"]');
      for (const d of document.querySelectorAll("[role=dialog]")) {
        const r = d.getBoundingClientRect();
        if (r.width && r.height)
          window.__drawerFrames.push({
            label: d.getAttribute("aria-label"),
            height: r.height,
            drawerProgress: r.right / r.width,
            backdropOpacity: backdrop ? Number(getComputedStyle(backdrop).opacity) : null,
          });
      }
      if (performance.now() - start < 500) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.mouse.click(page.viewportSize().width - 4, 200);
  await drawer.waitFor({ state: "hidden" });
  await page.waitForTimeout(350);
  const frames = await page.evaluate(() => window.__drawerFrames);
  assert.ok(
    frames.filter((f) => f.label !== null).every((f) => f.label === "会话列表" && f.height > 800),
    JSON.stringify(frames),
  );
  const closingFrames = frames.filter((f) => f.label === "会话列表" && f.drawerProgress < 1);
  assert.ok(closingFrames.some((f) => f.drawerProgress > 0.05 && f.drawerProgress < 0.95));
  assert.ok(
    closingFrames.every(
      ({ backdropOpacity, drawerProgress }, index) =>
        backdropOpacity !== null &&
        Math.abs(backdropOpacity - drawerProgress) < 0.02 &&
        (index === 0 || backdropOpacity <= closingFrames[index - 1].backdropOpacity),
    ),
    JSON.stringify(closingFrames),
  );
  await page.getByTestId("mobile-session-drawer-backdrop").waitFor({ state: "detached" });
  assert.equal(
    await page.getByText("在你的电脑上执行 · 附件加密传到电脑", { exact: true }).count(),
    0,
  );
  console.log(
    "PASS: session drawer retains full height while its backdrop fades with the slide and detaches at dismissal; composer footnote removed",
  );
  await page.getByRole("button", { name: "选择项目", exact: true }).click();
  await page.getByText("浏览电脑目录", { exact: true }).click();
  await page.getByText("Project", { exact: true }).click();
  await page.getByRole("button", { name: "使用当前文件夹", exact: true }).click();
  await page
    .getByRole("button", { name: "使用当前文件夹", exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(useHub.getState().workspaces.at(-1).path, "/home/qa/Project");
  await page.getByRole("button", { name: "选择项目", exact: true }).click();
  await page.getByText("浏览电脑目录", { exact: true }).click();
  await page.getByText("report.pdf", { exact: true }).click();
  await page.getByRole("dialog", { name: "选择面板", exact: true }).waitFor({ state: "hidden" });
  assert.equal(useHub.getState().workspaces.at(-1).filePath, "/home/qa/report.pdf");
  console.log(
    "PASS: browser back/forward, new-chat session picker, desktop directory and single-file project selection",
  );
  const composer = page.getByRole("textbox", { name: "任务消息", exact: true });
  await page.screenshot({ path: capture("mobile-new-chat") });
  await composer.focus();
  const style = await composer.evaluate((node) => {
    const s = getComputedStyle(node);
    return {
      outline: s.outlineStyle,
      background: s.backgroundColor,
      border: s.borderWidth,
      shadow: s.boxShadow,
    };
  });
  assert.equal(style.outline, "none");
  assert.equal(style.background, "rgba(0, 0, 0, 0)");
  assert.equal(style.border, "0px");
  assert.equal(style.shadow, "none");
  console.log("PASS: focused composer has no border, background, outline or shadow");
  await verifyMobileComposerViewport(page, capture("mobile-composer-keyboard-viewport"));
  await page.getByRole("button", { name: "任务配置", exact: true }).click();
  await page.getByRole("button", { name: "选择模型", exact: true }).waitFor();
  await capturePanel("mobile-task-settings");
  const settings = page.getByRole("dialog", { name: "选择面板", exact: true });
  await settings.getByRole("button", { name: "选择模型", exact: true }).click();
  await settings.getByRole("button", { name: "QA Model", exact: true }).waitFor();
  await capturePanel("mobile-task-settings-model");
  await settings.getByRole("button", { name: "QA Model", exact: true }).click();
  await settings
    .getByRole("button", { name: "选择模型", exact: true })
    .getByText("QA Model", { exact: true })
    .waitFor();
  await settings.getByRole("button", { name: "访问权限", exact: true }).click();
  await settings.getByRole("button", { name: /^自动审批/ }).click();
  await settings
    .getByRole("button", { name: "访问权限", exact: true })
    .getByText("自动审批", { exact: true })
    .waitFor();
  await settings.getByRole("button", { name: "选择项目", exact: true }).click();
  await settings.getByRole("button", { name: "浏览电脑目录", exact: true }).click();
  await settings.getByRole("button", { name: "返回选择项目", exact: true }).click();
  await settings.getByRole("button", { name: "返回任务配置", exact: true }).click();
  await settings.getByRole("heading", { name: "任务配置", exact: true }).waitFor();
  await settings.getByRole("button", { name: "访问权限", exact: true }).click();
  await settings.getByRole("button", { name: /^请求批准/ }).click();
  await settings.getByRole("button", { name: "选择模型", exact: true }).click();
  await settings.getByRole("button", { name: "跟随 CLI 默认", exact: true }).click();
  await closePanel();
  console.log(
    "PASS: model and permission selection return to task settings, and project browser returns through the project picker",
  );
  await page.getByRole("button", { name: "会话模式", exact: true }).click();
  await page.getByRole("button", { name: "切换为角色协作", exact: true }).waitFor();
  await capturePanel("mobile-mode");
  await page.getByRole("button", { name: "切换为角色协作", exact: true }).click();
  await page.getByRole("button", { name: "查看角色目录", exact: true }).click();
  await page.getByRole("button", { name: "提及 审阅成员", exact: true }).waitFor();
  await capturePanel("mobile-roles");
  await page.getByRole("button", { name: "提及 审阅成员", exact: true }).click();
  assert.equal(await composer.inputValue(), "@审阅成员 ");
  await composer.fill("");
  const payload = Buffer.alloc(1100000, "attachment integrity test\n");
  const fileChooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "添加文件或图片", exact: true }).click();
  await (
    await fileChooser
  ).setFiles({ name: "手机附件.txt", mimeType: "text/plain", buffer: payload });
  await page
    .getByRole("button", { name: "移除附件：手机附件.txt", exact: true })
    .waitFor({ timeout: 60000 });
  await composer.focus();
  await page.screenshot({
    path: capture("mobile-composer-features"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByText("电脑暂时无法接收，请重试", { exact: true }).waitFor();
  await page.getByRole("button", { name: "移除附件：手机附件.txt", exact: true }).waitFor();
  assert.ok(firstSendId);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByText("发送中…", { exact: true }).waitFor();
  await page.getByText("电脑已接收 · 正在同步", { exact: true }).waitFor();
  await page.getByText("手机附件.txt", { exact: true }).waitFor();
  await page.screenshot({ path: capture("mobile-message-delivery") });
  assert.ok(releaseSendProjection);
  delayedSnapshot = undefined;
  sendProjection = undefined;
  releaseSendProjection();
  send({ type: "snapshot", result: await getSnapshot() });
  await page.getByText("电脑已接收 · 正在同步", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(await page.getByText(/^手机附件.txt ·/).count(), 1);
  console.log(
    "PASS: failed send retains attachment and receipt ID for retry; delayed acknowledgement and snapshot keep one visible message",
  );
  await page.getByRole("button", { name: "更多", exact: true }).waitFor();
  const chatNavigation = page.getByTestId("mobile-bottom-navigation");
  await chatNavigation.getByRole("tab", { name: /^Lumo 管家/ }).waitFor();
  assert.equal(await chatNavigation.getByRole("tab").count(), 4);
  assert.equal(await page.getByText("桌面已连接", { exact: true }).count(), 0);
  await page.screenshot({
    path: capture("mobile-chat-header"),
  });

  await page
    .getByRole("button", { name: "移除附件：手机附件.txt", exact: true })
    .waitFor({ state: "hidden" });
  const sent = globalThis.__mobileSmoke.sent;
  assert.ok(sent);
  assert.equal(sent.text, "");
  assert.equal(sent.files.length, 1);
  assert.equal(
    createHash("sha256")
      .update(await readFile(sent.files[0].path))
      .digest("hex"),
    createHash("sha256").update(payload).digest("hex"),
  );
  assert.deepEqual(useHub.getState().sessions[0].roleIds, ["writer", "reviewer"]);
  assert.equal(useHub.getState().sessions[0].mode, "team");
  console.log(
    "PASS: role mode, @mention insertion and attachment-only send; 1.1 MB file crosses multiple encrypted relay frames and matches copied bytes",
  );
  {
    const state = useHub.getState();
    const session = state.sessions[0];
    state.update({
      sessions: [
        {
          ...session,
          status: "error",
          messages: session.messages.map((m) => ({
            ...m,
            status: "error",
            blocks: [{ id: "full", type: "text", text: "可编辑的失败消息" }],
          })),
        },
      ],
    });
  }
  await page.reload();
  await page.getByRole("button", { name: "编辑消息", exact: true }).waitFor({ timeout: 30000 });
  await page.evaluate(() => {
    navigator.clipboard.write = async (items) => {
      window.__copiedMessage = await (await items[0].getType("text/plain")).text();
    };
  });
  await page.getByRole("button", { name: "复制消息", exact: true }).click();
  await page.waitForFunction(() => window.__copiedMessage === "可编辑的失败消息");

  await page.getByRole("button", { name: "编辑消息", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="任务消息"]')?.value === "可编辑的失败消息",
  );
  assert.equal(await composer.inputValue(), "可编辑的失败消息");
  await page.getByRole("button", { name: "移除附件：手机附件.txt", exact: true }).waitFor();
  await composer.fill("修改后重新发送");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page
    .getByRole("button", { name: "移除附件：手机附件.txt", exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(globalThis.__mobileSmoke.sent.text, "修改后重新发送");
  assert.equal(globalThis.__mobileSmoke.sent.files[0].path, sent.files[0].path);
  await page.getByRole("button", { name: "重试消息", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('[aria-label="复制消息"]').length === 3,
  );
  assert.equal(globalThis.__mobileSmoke.sent.text, "可编辑的失败消息");
  assert.equal(globalThis.__mobileSmoke.sent.files[0].path, sent.files[0].path);
  await page.screenshot({
    path: capture("mobile-message-actions"),
  });
  console.log(
    "PASS: failed mobile message edit restores text and persisted attachment; retry resends original file without uploading again",
  );

  const switchMode = async (name) => {
    await page.getByRole("button", { name: "会话模式", exact: true }).click();
    await page.getByRole("button", { name: `切换为${name}`, exact: true }).click();
    await page.getByRole("dialog", { name: "选择面板", exact: true }).waitFor({ state: "hidden" });
  };
  await switchMode("单 Agent");
  assert.equal(useHub.getState().sessions[0].mode, "single");
  await switchMode("角色协作");
  assert.equal(useHub.getState().sessions[0].mode, "team");
  console.log("PASS: an idle conversation can switch between single Agent and role collaboration");
  const currentSession = useHub.getState().sessions[0];
  const traceMessage = {
    id: "ordered-mobile-trace",
    role: "assistant",
    name: "Codex",
    time: Date.now(),
    status: "completed",
    blocks: [
      {
        id: "intro",
        type: "text",
        text: '开始分析项目，保留这段输出\n<lumo-team>{"state":"waiting","reason":"内部控制原因","tasks":[]}</lumo-team>',
      },
      {
        id: "thought",
        type: "thought",
        text: "需要先检查项目结构再执行验证",
        status: "completed",
      },
      {
        id: "tool",
        type: "tool",
        text: JSON.stringify({
          name: "exec_command",
          arguments: { command: "cat large-report.txt" },
          output: "报告开始" + "完整记录 ".repeat(9000) + "报告末尾已完整读取",
        }),
        status: "completed",
      },
      {
        id: "outro",
        type: "text",
        text: "执行完成，前面的输出仍然保留\n<lumo-goal>complete</lumo-goal>",
      },
      {
        id: "picture",
        type: "tool",
        text: JSON.stringify({ type: "imageView", path: "/qa/screenshot.png" }),
        status: "completed",
      },
    ],
    attachments: [
      {
        id: "image-attachment",
        name: "设计预览.png",
        mime: "image/png",
        size: 100,
        path: "/qa/attachment.png",
      },
    ],
    fileChanges: Array.from({ length: 23 }, (_, i) => ({
      path: "src/feature-" + i + ".tsx",
      status: "M",
      additions: i + 1,
      deletions: i,
    })),
  };
  useHub.getState().update({
    sessions: [
      {
        ...currentSession,
        messages: [...currentSession.messages, traceMessage],
      },
    ],
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: currentSession.id },
    }),
  });
  await page.getByText("开始分析项目，保留这段输出", { exact: true }).waitFor();
  await page.getByText("执行完成，前面的输出仍然保留", { exact: true }).waitFor();
  assert.equal(await page.getByText(/<lumo-(team|goal)>/).count(), 0);
  assert.equal(await page.getByText(/内部控制原因/).count(), 0);
  const processGroup = page.getByRole("button", {
    name: "执行过程，共 2 项",
    exact: true,
  });
  assert.equal(await processGroup.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByRole("button", { name: /cat large-report/ }).count(), 0);
  await processGroup.click();
  const thought = page.getByRole("button", { name: /思考/ }).last();
  assert.equal(await thought.getAttribute("aria-expanded"), "false");
  await thought.click();
  await page.getByText("需要先检查项目结构再执行验证", { exact: true }).waitFor();
  await thought.click();
  await page
    .getByText("需要先检查项目结构再执行验证", { exact: true })
    .waitFor({ state: "hidden" });
  assert.equal(await thought.getAttribute("aria-expanded"), "false");
  await page.getByRole("button", { name: /cat large-report/ }).click();
  await page.getByText(/报告末尾已完整读取/).waitFor({ timeout: 30000 });
  await page.screenshot({
    path: capture("mobile-tool-details"),
    fullPage: true,
  });
  console.log(
    "PASS: ordered assistant commentary, thought summaries and tool details; truncated output fetched completely through encrypted paginated requests",
  );
  await page.getByRole("button", { name: /cat large-report/ }).click();
  await page.getByText(/报告末尾已完整读取/).waitFor({ state: "hidden" });
  const imageGroup = page.getByRole("button", { name: "执行过程，共 1 项", exact: true }).last();
  assert.equal(await imageGroup.getAttribute("aria-expanded"), "false");
  await imageGroup.click();
  const picture = page.getByRole("button", {
    name: "查看大图：图片",
    exact: true,
  });
  await picture.waitFor();
  await picture.locator("img").evaluate(
    (img) =>
      new Promise((resolve, reject) => {
        if (img.complete && img.naturalWidth) resolve();
        else {
          img.onload = resolve;
          img.onerror = reject;
        }
      }),
  );
  assert.ok((await picture.boundingBox()).height <= 110);
  await picture.click();
  await page.getByRole("button", { name: "关闭图片预览", exact: true }).waitFor();
  await page.getByRole("img", { name: "大图：图片", exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭图片预览", exact: true }).click();
  await page.getByRole("button", { name: "查看大图：设计预览.png", exact: true }).click();
  await page.getByRole("img", { name: "大图：设计预览.png", exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭图片预览", exact: true }).click();
  await page.getByText("已编辑 23 个文件", { exact: true }).waitFor();
  const finalChange = page.getByRole("button", {
    name: "查看变更 src/feature-22.tsx",
    exact: true,
  });
  assert.equal(await finalChange.count(), 0);
  await page.getByRole("button", { name: "再显示 20 个文件", exact: true }).click();
  await finalChange.waitFor();
  await page.getByRole("button", { name: "收起文件列表", exact: true }).click();
  await finalChange.waitFor({ state: "hidden" });
  assert.ok(globalThis.__mobileSmoke.media.some((a) => a.reference === "picture" && !a.attachment));
  assert.ok(
    globalThis.__mobileSmoke.media.some((a) => a.reference === "image-attachment" && a.attachment),
  );
  await page.screenshot({
    path: capture("mobile-execution-media"),
    fullPage: true,
  });
  console.log(
    "PASS: default collapsed summaries, collapse after paginated output, encrypted tool/attachment image thumbnails and full preview, 3-file summary and complete expandable changes",
  );
  // Real mobile React UI and encrypted dispatch; native scheduling itself is
  // covered separately by verify-host-queue-ui-native.mjs.
  const activeId = useHub.getState().sessions[0].id;
  const beforeGroups = useHub.getState();
  const groupedSession = beforeGroups.sessions.find((s) => s.id === activeId);
  beforeGroups.update({
    workspaces: [
      { id: "mobile-qa-a", name: "移动项目 A", path: "/qa/mobile-a" },
      { id: "mobile-qa-b", name: "移动项目 B", path: "/qa/mobile-b" },
    ],
    sessions: [
      { ...groupedSession, workspaceId: "mobile-qa-a" },
      {
        ...groupedSession,
        id: "mobile-group-b",
        name: "B 项目会话",
        workspaceId: "mobile-qa-b",
        messages: [],
      },
    ],
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  await listButton.click();
  await drawer.getByText("移动项目 A", { exact: true }).waitFor();
  await drawer.getByText("移动项目 B", { exact: true }).waitFor();
  await drawer.getByText("B 项目会话", { exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      Math.abs(
        document.querySelector('[role=dialog][aria-label="会话列表"]').getBoundingClientRect().left,
      ) < 2,
  );
  await page.screenshot({
    path: capture("mobile-project-groups"),
  });
  await drawer.getByRole("button", { name: "打开会话：B 项目会话", exact: true }).click();
  await drawer.waitFor({ state: "hidden" });
  await page.waitForURL("**/#/chat/mobile-group-b");
  await page.getByText("B 项目会话", { exact: true }).waitFor();
  assert.equal(await page.getByText("执行完成，前面的输出仍然保留", { exact: true }).count(), 0);
  await listButton.click();
  await drawer
    .getByRole("button", {
      name: `打开会话：${groupedSession.name}`,
      exact: true,
    })
    .click();
  await drawer.waitFor({ state: "hidden" });
  await page.waitForURL(`**/#/chat/${activeId}`);
  await page.getByText("执行完成，前面的输出仍然保留", { exact: true }).waitFor();
  useHub.getState().update({
    workspaces: beforeGroups.workspaces,
    sessions: beforeGroups.sessions,
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  console.log("PASS: mobile session drawer groups conversations under their projects");
  useHub.getState().update({
    sessions: useHub
      .getState()
      .sessions.map((s) =>
        s.id === activeId ? { ...s, status: "thinking", queuedMessages: [] } : s,
      ),
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  await page.getByRole("textbox", { name: "任务消息", exact: true }).fill("手机排队任务");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByRole("button", { name: "待执行任务队列", exact: true }).waitFor();
  await page.getByRole("button", { name: "待执行任务队列", exact: true }).click();
  await page.getByRole("button", { name: "编辑待执行任务：手机排队任务", exact: true }).click();
  await page.getByRole("textbox", { name: "待执行任务内容", exact: true }).fill("手机修改后的任务");
  await page.getByRole("button", { name: "保存任务", exact: true }).click();
  await page
    .getByRole("textbox", { name: "待执行任务内容", exact: true })
    .waitFor({ state: "hidden" });
  await page
    .getByRole("button", {
      name: "编辑待执行任务：手机修改后的任务",
      exact: true,
    })
    .waitFor();
  assert.ok(
    useHub
      .getState()
      .sessions[0].queuedMessages[0].blocks.some((b) => b.text === "手机修改后的任务"),
  );
  await page.screenshot({
    path: capture("mobile-host-queue"),
  });
  await page.getByRole("button", { name: "立即发送此任务作为引导", exact: true }).click();
  await page
    .getByRole("button", { name: "待执行任务队列", exact: true })
    .waitFor({ state: "hidden" });
  assert.ok(
    useHub
      .getState()
      .sessions[0].messages.some((m) => m.blocks.some((b) => b.text === "手机修改后的任务")),
  );
  assert.ok(
    globalThis.__mobileSmoke.leases.some((v) => v.editing === true) &&
      globalThis.__mobileSmoke.leases.some((v) => v.editing === false),
  );
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) =>
      s.id === activeId
        ? {
            ...s,
            status: "thinking",
            queuedMessages: [
              {
                id: "remove-mobile",
                hostQueued: true,
                queueRevision: 0,
                role: "user",
                time: 1,
                name: "你",
                blocks: [{ id: "b", type: "text", text: "待移除任务" }],
              },
            ],
          }
        : s,
    ),
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  await page.getByRole("button", { name: "待执行任务队列", exact: true }).waitFor();
  if (
    (await page
      .getByRole("button", { name: "待执行任务队列", exact: true })
      .getAttribute("aria-expanded")) !== "true"
  )
    await page.getByRole("button", { name: "待执行任务队列", exact: true }).click();
  await page.getByRole("button", { name: "移除待执行任务", exact: true }).click();
  await page
    .getByRole("button", { name: "待执行任务队列", exact: true })
    .waitFor({ state: "hidden" });
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) => ({ ...s, status: "completed" })),
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  console.log(
    "PASS: mobile sends during execution, encrypted queue snapshot, editing lease/save/release, immediate guidance and deletion",
  );
  const teamFixture = {
    id: "mobile-team",
    userMessageId: "team-user",
    coordinatorId: "writer",
    hostManaged: true,
    hostRevision: 0,
    status: "active",
    reworkRounds: 1,
    maxReworkRounds: 2,
    review: {
      snapshot: "fixture",
      verdict: "changes_requested",
      evidence: ["已检查文件，要求补充回归用例"],
    },
    tasks: [
      {
        id: "team-1",
        title: "验证团队任务",
        instruction: "private prompt",
        roleId: "writer",
        status: "running",
        phase: "work",
        dependsOn: [],
        paths: [],
        access: "read",
      },
      {
        id: "team-2",
        title: "复核等待前置",
        instruction: "private reviewer instruction",
        roleId: "reviewer",
        status: "pending",
        phase: "work",
        dependsOn: ["team-1"],
        paths: [],
        access: "read",
        waitingReason: "等待前置：验证团队任务",
      },
    ],
  };
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) =>
      s.id === activeId
        ? {
            ...s,
            roleIds: ["writer", "reviewer"],
            teamRun: teamFixture,
            status: "thinking",
            messages: [
              ...s.messages,
              {
                id: "team-message",
                role: "assistant",
                roleId: "writer",
                teamRunId: "mobile-team",
                teamTaskId: "team-1",
                name: "写作成员",
                status: "thinking",
                time: Date.now(),
                agentReadyAt: Date.now(),
                blocks: [
                  {
                    id: "team-tool",
                    type: "tool",
                    status: "running",
                    text: JSON.stringify({
                      type: "commandExecution",
                      command: "pnpm test",
                    }),
                  },
                ],
              },
            ],
          }
        : s,
    ),
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  const collapsed = page.getByRole("button", { name: /执行过程，共 1 项/ }).last();
  await collapsed.waitFor();
  assert.equal(await collapsed.getAttribute("aria-expanded"), "false");
  await collapsed.click();
  assert.equal(await collapsed.getAttribute("aria-expanded"), "true");
  const teamToggle = page.getByRole("button", { name: "团队任务清单", exact: true });
  await teamToggle.waitFor();
  assert.equal(await teamToggle.getAttribute("aria-expanded"), "false");
  await page.getByText("写作成员 · 运行命令", { exact: true }).waitFor({ state: "hidden" });
  const foldedTeamY = (await teamToggle.boundingBox()).y;
  await page.screenshot({ path: capture("mobile-team-collapsed") });
  await teamToggle.click();
  await page.getByText("写作成员 · 运行命令", { exact: true }).waitFor();
  assert.ok((await teamToggle.boundingBox()).y < foldedTeamY - 20);
  await page.getByText("审阅成员 · 等待中", { exact: true }).waitFor();
  const dockGeometry = await page
    .getByRole("button", { name: "团队任务清单", exact: true })
    .evaluate((button) => {
      const composer = document.querySelector('[aria-label="任务消息"]');
      let dock = button.parentElement;
      while (dock && !dock.contains(composer)) dock = dock.parentElement;
      if (!dock) throw Error("Team panel is not attached to composer");
      let attachment = button.parentElement;
      while (attachment.parentElement !== dock) attachment = attachment.parentElement;
      const outer = dock.getBoundingClientRect(),
        inner = attachment.getBoundingClientRect();
      return {
        outer: { x: outer.x, width: outer.width },
        inner: { x: inner.x, width: inner.width },
      };
    });
  assert.ok(Math.abs(dockGeometry.outer.x - dockGeometry.inner.x) <= 1);
  assert.ok(Math.abs(dockGeometry.outer.width - dockGeometry.inner.width) <= 2);
  await page.screenshot({ path: capture("mobile-attached-team") });
  await page.getByText("验证团队任务", { exact: true }).waitFor();
  await page.getByText("交付复核", { exact: true }).waitFor();
  await page.getByText("已检查文件，要求补充回归用例", { exact: false }).waitFor();
  await teamToggle.click();
  await page.getByText("写作成员 · 运行命令", { exact: true }).waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "暂停团队协作", exact: true }).click();
  await page.getByRole("button", { name: "继续团队协作", exact: true }).waitFor();
  await page.getByRole("button", { name: "继续团队协作", exact: true }).click();
  await page.getByRole("button", { name: "暂停团队协作", exact: true }).waitFor();
  assert.deepEqual(
    globalThis.__mobileSmoke.teamControls.map((v) => v.action),
    ["pause", "resume"],
  );
  await page.screenshot({
    path: capture("mobile-host-team"),
  });
  useHub.setState({
    respondTeam: async (sessionId, requestId, answer, approve, role) => {
      globalThis.__mobileSmoke.teamResponse = {
        sessionId,
        requestId,
        answer,
        approve,
        role,
      };
      useHub.getState().update({
        sessions: useHub.getState().sessions.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                teamRun: {
                  ...s.teamRun,
                  status: "active",
                  governance: {
                    ...s.teamRun.governance,
                    interaction: null,
                  },
                },
              }
            : s,
        ),
      });
    },
  });
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) =>
      s.id === activeId
        ? {
            ...s,
            teamRun: {
              ...s.teamRun,
              status: "waiting",
              governance: {
                interaction: {
                  id: "mobile-question",
                  kind: "question",
                  question: "请确认演示文稿面向哪些用户",
                  options: ["面向新用户"],
                  roleIds: [],
                  requestedBy: "writer",
                },
              },
            },
          }
        : s,
    ),
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  await page.getByText("请确认演示文稿面向哪些用户", { exact: true }).waitFor();
  await page
    .getByRole("textbox", { name: "团队确认回答", exact: true })
    .fill("面向新用户，制作三页");
  await teamToggle.click();
  await page
    .getByRole("textbox", { name: "团队确认回答", exact: true })
    .waitFor({ state: "hidden" });
  await teamToggle.click();
  assert.equal(
    await page.getByRole("textbox", { name: "团队确认回答", exact: true }).inputValue(),
    "面向新用户，制作三页",
  );
  await page.screenshot({
    path: capture("mobile-team-confirmation"),
  });
  await page.getByRole("button", { name: "确认并继续", exact: true }).click();
  await page.getByText("请确认演示文稿面向哪些用户", { exact: true }).waitFor({ state: "hidden" });
  assert.equal(globalThis.__mobileSmoke.teamResponse.answer, "面向新用户，制作三页");
  assert.equal(globalThis.__mobileSmoke.teamResponse.approve, true);
  console.log("PASS: mobile team question renders and resumes through encrypted consent response");
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) => ({
      ...s,
      teamRun: undefined,
      status: "completed",
    })),
  });
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  await page
    .getByRole("button", { name: "团队任务清单", exact: true })
    .waitFor({ state: "hidden" });
  console.log("PASS: encrypted team task projection, expand/collapse, pause/resume controls");
  globalThis.__mobileSmoke.artifactHTML =
    '<html><head><style>body{color:rgb(12,34,56)}</style></head><body><h1 id="artifact">交付网页加载中</h1><script>localStorage.setItem("sample","ok");document.querySelector("h1").textContent="交付网页 · 脚本正常"</script><!--' +
    "portable".repeat(30000) +
    "--></body></html>";
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) =>
      s.id === activeId
        ? {
            ...s,
            directory: "/qa/artifacts",
            status: "idle",
            messages: [
              {
                id: "mobile-artifact",
                role: "assistant",
                name: "Agent",
                time: Date.now(),
                status: "completed",
                blocks: [{ id: "artifact-text", type: "text", text: "[查看网页](report.html)" }],
              },
            ],
          }
        : s,
    ),
  });
  send({
    type: "snapshot",
    result: await dispatch({ type: "request", method: "snapshot", args: { sessionId: activeId } }),
  });
  await page.getByRole("button", { name: "查看产物 report.html", exact: true }).click();
  const artifact = page.frameLocator('iframe[title="report.html"]');
  await artifact.getByRole("heading", { name: "交付网页 · 脚本正常", exact: true }).waitFor();
  assert.equal(
    await artifact.locator("body").evaluate((el) => getComputedStyle(el).color),
    "rgb(12, 34, 56)",
  );
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载产物", exact: true }).click();
  assert.equal((await download).suggestedFilename(), "report.html");
  await page.getByRole("button", { name: "关闭产物预览", exact: true }).click();
  await page.getByRole("link", { name: "查看网页", exact: true }).click();
  await artifact.getByRole("heading", { name: "交付网页 · 脚本正常", exact: true }).waitFor();
  await page.getByRole("button", { name: "关闭产物预览", exact: true }).click();
  assert.equal(
    globalThis.__mobileSmoke.artifactReads,
    1,
    "multiple encrypted chunks reuse a single native read",
  );
  console.log(
    "PASS: mobile artifact cards and text links, encrypted chunked HTML, sandboxed local style/script/storage and download",
  );
  // Completed text must hydrate automatically rather than stop at the relay preview.
  const completeText = "长正文自动加载。".repeat(2800) + "\n\nAUTOMATIC_FULL_TEXT_END";
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) =>
      s.id === activeId
        ? {
            ...s,
            status: "idle",
            messages: [
              {
                id: "auto-full-text",
                role: "assistant",
                name: "Agent",
                time: Date.now(),
                status: "completed",
                blocks: [{ id: "auto-full-block", type: "text", text: completeText }],
              },
            ],
          }
        : s,
    ),
  });
  send({
    type: "snapshot",
    result: await dispatch({ type: "request", method: "snapshot", args: { sessionId: activeId } }),
  });
  await page.getByText("AUTOMATIC_FULL_TEXT_END", { exact: true }).waitFor();
  console.log(
    "PASS: completed long conversation text automatically hydrates beyond the bounded relay preview",
  );
  const historyMessages = Array.from({ length: 103 }, (_, i) => ({
    id: "page-history-" + i,
    role: i % 2 ? "assistant" : "user",
    name: i % 2 ? "历史角色" + (i % 3) : "你",
    time: Date.now() + i,
    status: "completed",
    blocks: [{ id: "history-text-" + i, type: "text", text: "分页历史内容" + i }],
  }));
  useHub.getState().update({
    sessions: useHub.getState().sessions.map((s) => ({ ...s, messages: historyMessages })),
  });
  await page.reload();
  await page.getByText("分页历史内容102", { exact: true }).waitFor();
  const historyViewport = page.getByTestId("conversation-message-history");
  for (let i = 0; i < 5; i++) {
    const first = await historyViewport.evaluate((node) => {
      const first = node.querySelector('[id^="conversation-message-"]')?.id;
      if (first !== "conversation-message-page-history-0") node.scrollTop = 0;
      return first;
    });
    if (first === "conversation-message-page-history-0") break;
    await page.waitForFunction(
      (firstId) =>
        document.querySelector(
          '[data-testid="conversation-message-history"] [id^="conversation-message-"]',
        )?.id !== firstId,
      first,
    );
  }
  await page.getByText("分页历史内容0", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "加载更早的消息", exact: true }).count(), 0);
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  await page.waitForTimeout(250);
  await page.getByText("分页历史内容0", { exact: true }).waitFor();
  assert.equal(await page.getByText("分页历史内容102", { exact: true }).count(), 1);
  // Reading history must survive incoming live output without jumping back to the tail.
  const readingPosition = await page
    .getByText("分页历史内容30", { exact: true })
    .evaluate((node) => {
      let scroller = node.parentElement;
      while (
        scroller &&
        !(
          scroller.scrollHeight > scroller.clientHeight + 100 &&
          ["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)
        )
      )
        scroller = scroller.parentElement;
      if (!scroller) throw Error("Missing conversation scroll container");
      scroller.scrollTop = 1000;
      scroller.dataset.historyScroller = "true";
      return scroller.scrollTop;
    });
  await page.waitForTimeout(150);
  const scroller = page.locator("[data-history-scroller=true]");
  send({
    type: "snapshot",
    result: await dispatch({
      type: "request",
      method: "snapshot",
      args: { sessionId: activeId },
    }),
  });
  await page.waitForTimeout(250);
  assert.ok(
    Math.abs((await scroller.evaluate((n) => n.scrollTop)) - readingPosition) < 5,
    "live snapshot moved historical reading position",
  );
  const latestButton = page.getByRole("button", { name: "回到最新消息", exact: true });
  const latestBox = await latestButton.boundingBox();
  assert.equal((await latestButton.innerText()).includes("回到最新消息"), false);
  assert.ok(Math.abs(latestBox.width - latestBox.height) < 1 && latestBox.width >= 44);
  await page.screenshot({ path: capture("mobile-floating-latest") });
  await page.getByRole("button", { name: "回到最新消息", exact: true }).click();
  await page.waitForFunction(() => {
    const n = document.querySelector("[data-history-scroller=true]");
    return n && n.scrollHeight - n.clientHeight - n.scrollTop < 50;
  });
  for (const [width, height] of [
    [375, 667],
    [430, 932],
    [844, 390],
    [768, 1024],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    const inputBounds = await composer.boundingBox();
    assert.ok(inputBounds.y >= 0 && inputBounds.y + inputBounds.height <= height);
    const trigger = await page.getByRole("button", { name: "更多", exact: true }).boundingBox();
    await more();
    const menu = page.getByRole("dialog", { name: "选择面板", exact: true });
    await page.waitForFunction(() => {
      const menu = document
        .querySelector('[role="dialog"][aria-label="选择面板"]')
        ?.getBoundingClientRect();
      const trigger = document
        .querySelector('[role="button"][aria-label="更多"]')
        ?.getBoundingClientRect();
      return (
        menu &&
        trigger &&
        Math.abs(menu.right - trigger.right) < 3 &&
        menu.top >= trigger.bottom &&
        menu.top < 80
      );
    });
    const bounds = await menu.boundingBox();
    if (width === 375) {
      await page.waitForTimeout(300);
      await page.screenshot({
        path: capture("mobile-more-menu"),
      });
    }
    await closePanel();
  }
  await page.setViewportSize({ width: 393, height: 852 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await listButton.click();
  await drawer.waitFor();
  await page.waitForFunction(
    () =>
      Math.abs(
        document.querySelector('[role=dialog][aria-label="会话列表"]').getBoundingClientRect().left,
      ) < 2,
  );
  await page.screenshot({
    path: capture("mobile-project-drawer"),
  });
  assert.equal(await drawer.getByRole("textbox", { name: "搜索会话", exact: true }).count(), 0);
  assert.equal(await drawer.getByRole("heading", { name: "会话", exact: true }).count(), 1);
  const newBounds = await drawer.getByRole("button", { name: "新对话", exact: true }).boundingBox();
  const allBounds = await drawer.getByRole("button", { name: "全部", exact: true }).boundingBox();
  assert.ok(newBounds.y + newBounds.height <= allBounds.y);
  if (engine === "chromium") {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: 260, y: 300 }],
    });
    for (const x of [230, 180, 120, 60]) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: 300 }],
      });
      await page.waitForTimeout(20);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  } else {
    await closePanel();
  }
  await drawer.waitFor({ state: "hidden" });
  const oldChatName = useHub.getState().sessions[0].name;
  const oldChatCount = useHub.getState().sessions.length;
  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  await page.getByText("想一起完成什么？", { exact: true }).waitFor();
  assert.equal(useHub.getState().sessions.length, oldChatCount);
  await listButton.click();
  await page.getByRole("button", { name: `打开会话：${oldChatName}`, exact: true }).click();
  await page.getByRole("button", { name: "更多", exact: true }).waitFor();
  console.log(
    `PASS: conversation heading, dedicated search launcher, separate new and filter rows, ${engine === "chromium" ? "touch swipe" : "backdrop"} dismissal and header quick new without deleting existing chats`,
  );
  await page.screenshot({
    path: capture("mobile-chat-compact"),
  });
  console.log(
    "PASS: historical reading position, return-to-latest, compact responsive portrait/landscape/tablet layouts and top-right overflow",
  );
  await page.screenshot({
    path: capture("mobile-history-paging"),
  });
  console.log(
    "PASS: all 103 historical messages from multiple roles load through encrypted pagination and survive subsequent bounded live snapshots",
  );
  await listButton.click();
  await drawer.getByRole("button", { name: `管理会话：${oldChatName}`, exact: true }).click();
  const editModal = page.getByRole("dialog", { name: "编辑会话", exact: true });
  await editModal.waitFor();
  const modalBounds = await editModal.boundingBox();
  assert.ok(Math.abs(modalBounds.x + modalBounds.width / 2 - 393 / 2) < 2);
  assert.ok(Math.abs(modalBounds.y + modalBounds.height - 852) < 3);
  assert.equal(await editModal.getByRole("textbox", { name: "会话名称" }).count(), 0);
  assert.equal(await drawer.count(), 0, "the open sheet owns accessibility focus");
  await capturePanel("mobile-session-edit-modal");
  await editModal.getByRole("button", { name: "重命名", exact: true }).click();
  await page.getByRole("textbox", { name: "会话名称" }).fill("手机端管理验收");
  await capturePanel("mobile-session-rename");
  await page.getByRole("button", { name: "保存名称", exact: true }).click();
  await page.getByRole("button", { name: "保存名称", exact: true }).waitFor({ state: "hidden" });
  await drawer.getByRole("button", { name: "管理会话：手机端管理验收", exact: true }).click();
  await page.getByRole("button", { name: "置顶会话", exact: true }).click();
  await page.getByRole("button", { name: "置顶会话", exact: true }).waitFor({ state: "hidden" });
  assert.ok(useHub.getState().sessions[0].pinnedAt);
  await drawer.getByRole("button", { name: "管理会话：手机端管理验收", exact: true }).click();
  await page.getByRole("button", { name: "归档会话", exact: true }).click();
  await page.getByRole("button", { name: "归档会话", exact: true }).waitFor({ state: "hidden" });
  await drawer.getByRole("button", { name: "已归档", exact: true }).click();
  await page.getByRole("button", { name: "搜索会话", exact: true }).click();
  await page.waitForFunction(() => location.hash.startsWith("#/search"));
  await page.getByRole("textbox", { name: "搜索会话", exact: true }).waitFor();
  assert.equal(await drawer.count(), 0);
  await verifyMobileSearchNavigation(page);
  await page.getByRole("button", { name: "已归档", exact: true }).click();
  await page.getByRole("textbox", { name: "搜索会话" }).fill("管理验收");
  await page.getByRole("button", { name: "进行中", exact: true }).click();
  assert.equal(
    await page.getByRole("button", { name: "打开会话：手机端管理验收", exact: true }).count(),
    0,
  );
  await page.getByRole("button", { name: "已归档", exact: true }).click();
  const projectLabel =
    useHub.getState().workspaces.find((w) => w.id === useHub.getState().sessions[0].workspaceId)
      ?.name || "未关联项目";
  assert.equal(await page.getByRole("button", { name: /^搜索项目：/ }).count(), 0);
  const searchInput = page.getByRole("textbox", { name: "搜索会话", exact: true });
  await searchInput.fill("不存在的项目-xyz");
  assert.equal(
    await page.getByRole("button", { name: "打开会话：手机端管理验收", exact: true }).count(),
    0,
  );
  await searchInput.fill(projectLabel.slice(0, Math.max(1, projectLabel.length - 1)));
  await page.getByRole("button", { name: "打开会话：手机端管理验收", exact: true }).waitFor();
  await page.screenshot({ path: capture("mobile-search-page") });
  await page.reload();
  await page.getByRole("textbox", { name: "搜索会话", exact: true }).waitFor();
  await page.getByRole("button", { name: "已归档", exact: true }).click();
  await page.getByRole("textbox", { name: "搜索会话", exact: true }).fill("管理验收");
  console.log(
    "PASS: dedicated search route, archived/active filters, conversation/project name search without project chips and refresh",
  );
  const searchManage = page.getByRole("button", { name: "管理会话：手机端管理验收", exact: true });
  await searchManage.click();
  await editModal.getByRole("button", { name: "恢复会话", exact: true }).click();
  await editModal.waitFor({ state: "hidden" });
  assert.equal(await searchInput.inputValue(), "管理验收");
  await page.getByRole("button", { name: "全部", exact: true }).click();
  await page.getByRole("button", { name: "打开会话：手机端管理验收", exact: true }).click();
  await manageCurrent();
  await editModal.getByRole("button", { name: "删除会话", exact: true }).click();
  await capturePanel("mobile-session-delete");
  await editModal.getByRole("button", { name: "取消", exact: true }).click();
  assert.equal(useHub.getState().sessions.length, 1);
  await editModal.getByRole("button", { name: "删除会话", exact: true }).click();
  await editModal.getByRole("button", { name: "确认删除会话", exact: true }).click();
  await editModal.waitFor({ state: "hidden" });
  await page.waitForTimeout(300);
  assert.equal(useHub.getState().sessions.length, 0);
  assert.deepEqual(alerts, []);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: project drawer, contextual management sheet, focused rename, archive/restore, delete cancellation and confirmation",
  );
  const demoWorkspace = { id: "demo-mobile", name: "Lumo 移动端", path: "/qa/mobile" };
  const demoGroup = { id: "demo-desktop", name: "桌面工作台", path: "/qa/desktop" };
  const previewState = useHub.getState();
  previewState.update({ workspaces: [...previewState.workspaces, demoWorkspace, demoGroup] });
  const demo = await dispatch({
    type: "request",
    method: "new_session",
    args: {
      agentId: "codex",
      mode: "team",
      workspaceId: demoWorkspace.id,
    },
  });
  const demoName = "整理移动端发布清单";
  await dispatch({
    type: "request",
    method: "manage_session",
    args: { sessionId: demo.id, name: demoName },
  });
  send({ type: "snapshot", result: await getSnapshot() });
  await listButton.click();
  await page.getByRole("button", { name: `打开会话：${demoName}`, exact: true }).click();
  await page.getByRole("dialog", { name: "会话列表", exact: true }).waitFor({ state: "hidden" });
  await composer.fill("@写作成员 整理移动端的发布检查项，再请审阅成员复核。");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="任务消息"]')?.value === "");
  await page
    .getByText("@写作成员 整理移动端的发布检查项，再请审阅成员复核。", { exact: true })
    .waitFor();
  const demoState = useHub.getState();
  demoState.update({
    sessions: demoState.sessions.map((session) =>
      session.id !== demo.id
        ? session
        : {
            ...session,
            status: "completed",
            messages: [
              ...session.messages,
              {
                id: "demo-checklist",
                role: "assistant",
                name: "写作成员",
                time: Date.now(),
                status: "completed",
                blocks: [
                  {
                    id: "checklist",
                    type: "text",
                    text: "**移动端发布检查清单**\n\n- 确认新消息、排队消息及失败重试状态。\n- 验证角色协作的暂停、恢复与确认流程。\n- 检查窄屏、横屏和输入法展开时的布局。",
                  },
                ],
              },
              {
                id: "demo-review",
                role: "assistant",
                name: "审阅成员",
                time: Date.now() + 1,
                status: "completed",
                blocks: [
                  {
                    id: "review",
                    type: "text",
                    text: "复核完成。已补充断网重连、归档恢复和多设备切换检查项。",
                  },
                ],
              },
            ],
          },
    ),
  });
  send({ type: "snapshot", result: await getSnapshot() });
  await page
    .getByText("复核完成。已补充断网重连、归档恢复和多设备切换检查项。", { exact: true })
    .waitFor();
  await page.emulateMedia({ reducedMotion: "no-preference", contrast: "no-preference" });
  const waitForComposerGlass = (expected) =>
    page.waitForFunction(({ filter, background, border }) => {
      const material = document.querySelector(
        '[data-testid="mobile-composer-dock"] [data-testid="mobile-glass-material"]',
      );
      if (!material) return false;
      const glass = getComputedStyle(material);
      const backdrop =
        glass.getPropertyValue("backdrop-filter") ||
        glass.getPropertyValue("-webkit-backdrop-filter") ||
        "none";
      return (
        backdrop.startsWith(filter) &&
        (!background || glass.backgroundColor === background) &&
        (!border || glass.borderTopWidth === border)
      );
    }, expected);
  await waitForComposerGlass({ filter: "blur(18px)" });
  await page.emulateMedia({ contrast: "more" });
  await waitForComposerGlass({
    filter: "none",
    background: "rgb(255, 255, 255)",
    border: "1px",
  });
  await page.emulateMedia({ contrast: "no-preference", reducedMotion: "reduce" });
  await waitForComposerGlass({ filter: "none", background: "rgb(245, 244, 248)" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  if (engine === "chromium") {
    const transparencyPreference = await context.newCDPSession(page);
    await transparencyPreference.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
    });
    await waitForComposerGlass({ filter: "none" });
    await transparencyPreference.send("Emulation.setEmulatedMedia", { features: [] });
    await transparencyPreference.detach();
  }
  await waitForComposerGlass({ filter: "blur(18px)" });
  await capturePanel("mobile-conversation");
  await more();
  const glassMenu = page
    .getByRole("dialog", { name: "选择面板", exact: true })
    .getByTestId("mobile-glass-material");
  await glassMenu.waitFor();
  await capturePanel("mobile-glass-menu");
  assert.match(
    await glassMenu.evaluate((element) => {
      const style = getComputedStyle(element);
      return (
        style.getPropertyValue("backdrop-filter") ||
        style.getPropertyValue("-webkit-backdrop-filter")
      );
    }),
    /blur\(18px\)/,
  );
  await closePanel();
  console.log(
    `PASS: composer and menu use backdrop blur with opaque reduced-motion, ${engine === "chromium" ? "reduced-transparency and " : "and "}high-contrast fallbacks`,
  );

  const longSessionName = "排查输入框滚动和横屏切换时的会话显示问题";
  for (const [name, workspace, status] of [
    ["梳理 iOS 发布检查项", demoWorkspace, "approval"],
    [longSessionName, demoWorkspace, "completed"],
    ["检查设备重连流程", demoWorkspace, "completed"],
    ["审阅项目变更", demoGroup, "thinking"],
    ["整理测试记录", demoGroup, "completed"],
  ]) {
    const { id } = await dispatch({
      type: "request",
      method: "new_session",
      args: { agentId: "codex", workspaceId: workspace.id },
    });
    await dispatch({ type: "request", method: "manage_session", args: { sessionId: id, name } });
    const state = useHub.getState();
    state.update({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, status } : session,
      ),
    });
  }
  await dispatch({
    type: "request",
    method: "manage_session",
    args: { sessionId: demo.id, action: "pin" },
  });
  send({
    type: "snapshot",
    result: await dispatch({ type: "request", method: "snapshot", args: { sessionId: demo.id } }),
  });
  await listButton.click();
  await drawer.getByRole("button", { name: "全部", exact: true }).click();
  const demoRow = drawer.getByRole("button", { name: `打开会话：${demoName}`, exact: true });
  await demoRow.waitFor();
  await capturePanel("mobile-sidebar-compact");
  assert.ok(Math.abs((await drawer.boundingBox()).x) < 2);
  const rowBounds = await demoRow.boundingBox();
  const manageBounds = await drawer
    .getByRole("button", { name: `管理会话：${demoName}`, exact: true })
    .boundingBox();
  assert.ok(rowBounds.height >= 44 && manageBounds.height >= 44 && manageBounds.width >= 44);
  await page.mouse.move(rowBounds.x + rowBounds.width / 2, rowBounds.y + rowBounds.height / 2);
  await page.mouse.down();
  await editModal.waitFor();
  await page.mouse.up();
  await capturePanel("mobile-management-compact");
  await editModal.getByRole("button", { name: "关闭选择", exact: true }).click();
  await drawer.waitFor();
  await page.setViewportSize({ width: 320, height: 667 });
  await capturePanel("mobile-sidebar-small");
  const smallDrawer = await drawer.boundingBox();
  assert.ok(Math.abs(smallDrawer.x) < 2 && smallDrawer.width < 320 && smallDrawer.height >= 665);
  const longSessionTitle = drawer.getByText(longSessionName, { exact: true });
  assert.ok(
    await longSessionTitle.evaluate((node) => {
      const style = getComputedStyle(node);
      return (
        style.whiteSpace === "nowrap" &&
        style.textOverflow === "ellipsis" &&
        node.scrollWidth > node.clientWidth
      );
    }),
  );
  const describe = async (row) =>
    row.evaluate(
      (node) => document.getElementById(node.getAttribute("aria-describedby"))?.textContent,
    );
  assert.equal(await describe(demoRow), "角色协作，已置顶");
  assert.equal(
    await describe(
      drawer.getByRole("button", { name: `打开会话：${longSessionName}`, exact: true }),
    ),
    "普通会话，执行成功",
  );
  assert.equal(
    await describe(drawer.getByRole("button", { name: "打开会话：审阅项目变更", exact: true })),
    "普通会话，执行中",
  );
  assert.equal(
    await describe(
      drawer.getByRole("button", { name: "打开会话：梳理 iOS 发布检查项", exact: true }),
    ),
    "普通会话，待授权",
  );
  await drawer.getByRole("button", { name: `管理会话：${demoName}`, exact: true }).click();
  await editModal.getByRole("button", { name: "重命名", exact: true }).click();
  await editModal.getByRole("textbox", { name: "会话名称" }).waitFor();
  assert.equal(
    await editModal.getByRole("button", { name: "保存名称", exact: true }).isDisabled(),
    true,
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: single-line ellipsis and accessible status icons at 320px, search keeps its query, and management remains usable with 44px targets",
  );

  await page.goto(address);
  await page.setViewportSize({ width: 393, height: 852 });
  await page.getByRole("button", { name: "会话模式", exact: true }).click();
  await page.getByRole("button", { name: "后台执行", exact: true }).click();
  await page.getByRole("button", { name: "选择项目", exact: true }).click();
  await page.getByText("示例项目", { exact: true }).click();
  await composer.fill("整理今天的后台记录");
  await capturePanel("mobile-background-composer");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByText("后台执行结果已同步", { exact: true }).waitFor();
  await capturePanel("mobile-background-conversation");
  await page.reload();
  await page.getByText("后台执行结果已同步", { exact: true }).waitFor();
  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  await page.getByRole("button", { name: "选择项目", exact: true }).click();
  await page.getByText("浏览电脑目录", { exact: true }).click();
  await page.getByText("report.pdf", { exact: true }).click();
  await composer.click();
  await composer.press("@");
  await page.getByRole("button", { name: "@电脑 1", exact: true }).waitFor();
  await capturePanel("mobile-computer-suggestions");
  await page.getByRole("button", { name: "@电脑 1", exact: true }).click();
  await page.getByRole("button", { name: "移除 @电脑 1", exact: true }).waitFor();
  await composer.fill("在电脑上检查构建状态");
  await capturePanel("mobile-computer-mentioned");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByText("来自电脑的协作结果", { exact: true }).waitFor();
  assert.ok(deviceTask);
  await capturePanel("mobile-computer-conversation");
  await page.reload();
  await page.getByText("来自电脑的协作结果", { exact: true }).waitFor();
  console.log(
    "PASS: background send and computer mention send from the composer, with replies restored after reload",
  );

  const privacyContext = await browser.newContext({
    locale: "zh-CN",
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1",
  });
  const reports = [];
  await privacyContext.route("**/v1/telemetry", async (route) => {
    reports.push(route.request().postDataJSON());
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: '{"ok":true}',
    });
  });
  const privacy = await privacyContext.newPage();
  await privacy.goto(page.url().split("#")[0]);
  await privacy.getByRole("button", { name: "连接电脑", exact: true }).waitFor();
  assert.equal(await privacy.getByRole("textbox", { name: "任务消息", exact: true }).count(), 0);
  assert.equal(await privacy.getByTestId("mobile-bottom-navigation").getByRole("tab").count(), 4);
  await privacy.screenshot({
    path: capture("mobile-connect-home"),
  });
  await privacy.getByRole("button", { name: "更多", exact: true }).click();
  await privacy.getByText("设置", { exact: true }).click();
  await privacy.getByRole("switch", { name: "匿名使用统计", exact: true }).waitFor();
  for (let i = 0; i < 100 && !reports.length; i++) await privacy.waitForTimeout(50);
  assert.equal(reports[0].platform, "ios");
  assert.equal(reports[0].metrics.launch, 1);
  assert.ok(reports[0].batchId);
  assert.deepEqual(Object.keys(reports[0]).sort(), [
    "batchId",
    "installationId",
    "metrics",
    "platform",
  ]);
  await privacy.getByRole("switch", { name: "匿名使用统计", exact: true }).click();
  await privacy.waitForFunction(() => localStorage.getItem("lumo.telemetry") === "false");
  const reportCount = reports.length;
  await privacy.reload();
  assert.ok(privacy.url().includes("#/settings"));
  await privacy.getByRole("switch", { name: "匿名使用统计", exact: true }).waitFor();
  assert.equal(
    await privacy
      .getByRole("switch", { name: "匿名使用统计", exact: true })
      .getAttribute("aria-checked"),
    "false",
  );
  await privacy.waitForTimeout(250);
  assert.equal(reports.length, reportCount);
  await privacy.screenshot({ path: capture("mobile-settings") });
  await privacyContext.close();
  console.log(
    "PASS: iOS web anonymous usage starts by default, sends only aggregate counters, and explicit opt-out survives reload without reporting",
  );
} finally {
  await browser?.close();
  socket?.close();
  if (pairing?.room)
    await fetch(origin + "/v1/pairings/" + pairing.room, {
      method: "DELETE",
      headers: { ...headers, authorization: `Bearer ${pairing.desktopToken}` },
    });
  server.close();
  await relay?.close();
  await rm(temp, { recursive: true, force: true });
}
