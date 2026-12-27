import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const output = resolve(process.env.LUMO_MESSAGE_ACTIONS_QA_OUTPUT || "work/qa/message-actions");
await mkdir(output, { recursive: true });
const source = `
import React,{useState}from'react';import{createRoot}from'react-dom/client';
import{Button,MessageNotice}from'@lumo/ui';import{FolderOpen}from'lucide-react';
import{LumoExecutionDetails,MessageView}from'./components/Message';import{Modal}from'./components/Modal';
import{RichEditor}from'./components/RichEditor';import{useHub}from'./lib/store';
import{useTaskInbox}from'./lib/task-inbox';
import{useFileRequest}from'./lib/file-preview';
import'./styles.less';import'./theme.less';import'@lumo/ui/style.less';
const now=Date.now();
const text='已检查当前设置，结果如下：\\n\\n- **屏幕保护程序**：设为 **1 小时**。\\n- **关闭显示器**：接电和用电池的选项均为 **30 分钟**。\\n- **屏幕关闭后要求密码**：设为 **立即**。\\n- **系统睡眠**：接电时的 \\x60sleep 0\\x60 表示没有空闲睡眠倒计时。\\n\\n需要调整相应的设备管理策略。\\n\\n\\x60\\x60\\x60sh\\npmset -g custom\\n\\x60\\x60\\x60';
const make=(id,role,text,status)=>({id,role,name:role==='assistant'?'Codex':'你',agentId:'codex',time:now,runId:'run-'+id,status,blocks:[{id:'text-'+id,type:'text',text}]});
const messages=[make('reply','assistant',text,'completed'),make('question','user','那在其他状态下，能否保持活跃？'),make('failed','assistant','执行遇到问题，仍可查看检查点和复制已有结果。','error'),make('stopped','assistant','任务已停止，已生成的结果仍然保留。','cancelled')];
messages[3].fileChanges=['settings.json','src/run.ts','src/worker.ts','src/view.tsx'].map(path=>({path,status:'M',additions:12,deletions:3}));
messages.push(
  {...make('goal','user','检查当前设备的电源设置，并验证不同供电状态下的休眠行为。'),executionKind:'goal'},
  make('loop','user','定期检查设备状态 /loop'),
);
useHub.setState({ready:true,page:'chat',activeSession:'actions-session',workspaces:[{id:'git-project',path:'/qa/repo'},{id:'plain-project',path:'/qa/plain'}],sessions:[{id:'actions-session',name:'Skydive 能力演示',workspaceId:'git-project',created:now,mode:'single',agentId:'codex',profileId:'',nativeIds:{},status:'idle',messages}],plugins:[],resources:[],save:async()=>{}});
useTaskInbox.setState({page:{items:[{id:'tracked-task',title:'检查系统设置',source:{sessionId:'actions-session',eventId:'reply'}}],total:1,counts:{pending:0,started:1,dismissed:0}},error:''});
const phases = ['before','after'];
window.messageActionsQA = {
  mode: 'empty',
  calls: [],
  pending: null,
  events: new EventTarget(),
  hub: useHub,
  fileRequest: useFileRequest.getState,
  async invoke(command, args) {
    this.calls.push({command,args});
    if (command === 'import_attachment')
      return { id: args.name, name: args.name, path: '/qa/' + args.name, mime: 'text/plain', size: atob(args.data).length };
    if (command === 'project_git_info')
      return {repository: ['/qa/repo','/qa/linked-worktree'].includes(args.cwd)};
    if (command === 'task_checkpoint_list') {
      if (this.mode === 'error') throw Error('检查点读取失败，请重试');
      if (this.mode === 'pending') return new Promise(resolve => this.pending = resolve);
      if (this.mode === 'empty') return [];
      if (this.mode === 'unavailable')
        return phases.map(phase => ({phase,state:'unavailable',reason:'快照超出存储上限。'}));
      return (this.mode === 'before-only' ? ['before'] : phases).map(phase => ({phase,state:'captured'}));
    }
    if (command === 'task_checkpoint_preview') {
      const changes = [
        {path:'src/settings.ts',status:'modified'},
        {path:'assets/icon.png',status:'added'},
        {path:'docs/legacy.md',status:'deleted'},
      ];
      return {changes: this.mode === 'unchanged' ? [] : this.mode === 'single' ? changes.slice(0, 1) : changes};
    }
    if (command === 'task_checkpoint_file') {
      if (args.path.endsWith('.png')) return {path:args.path,binary:true,reason:'二进制文件已完整保存，暂不提供文本差异预览。'};
      return {path:args.path,binary:false,before:'export const timeout = 30;\\n',after:args.path.endsWith('.md')?'':'export const timeout = 60;\\n'};
    }
    if (command === 'task_checkpoint_preflight') return {
      fingerprint:'qa',fileReady:true,conversationReady:true,conflicts:[],indexChanged:false,
    };
    if (command === 'list_session_artifacts') return args.runId === 'run-stopped' ? ['report.md','summary.pdf','table.csv','slides.pptx'].map(path=>({path})) : [];
    if (['artifact_inventory','task_checkpoint_restores'].includes(command)) return [];
    return null;
  }
};
document.documentElement.dataset.theme=new URLSearchParams(location.search).get('theme')||'dark';
function Demo(){const[modal,setModal]=useState(false),[value,setValue]=useState(''),notice=useHub(s=>s.notice);return <><div style={{height:'100%',overflow:'auto',background:'var(--surface)'}}><header style={{display:'flex',alignItems:'center',gap:10,padding:'18px 24px',borderBottom:'1px solid var(--border)',background:'var(--soft)'}}><FolderOpen size={19}/><strong style={{flex:1}}>Skydive 能力演示</strong><Button className='secondary' onClick={()=>document.documentElement.dataset.theme=document.documentElement.dataset.theme==='dark'?'light':'dark'}>切换主题</Button><Button className='secondary' onClick={()=>setModal(true)}>编辑定时任务</Button></header><main style={{maxWidth:860,margin:'0 auto',padding:'18px 24px'}}>{messages.map(m=><MessageView key={m.id} message={m} sessionId='actions-session'/>)}</main></div>{modal&&<Modal title='编辑定时任务' onClose={()=>setModal(false)}><label>任务说明</label><RichEditor label='任务说明' value={value} onChange={setValue} placeholder='输入 @ 引用内容' resources={Array.from({length:12},(_,i)=>({id:'skill-'+i,name:'项目检查规范 '+(i+1),kind:'skill',description:'任务使用的项目检查规则'}))}/><div className='modal-actions'><Button className='secondary' onClick={()=>setModal(false)}>取消</Button><Button className='primary' onClick={()=>setModal(false)}>保存</Button></div></Modal>}<MessageNotice content={notice} onClose={()=>useHub.getState().notify('')}/></>}
function ConciergeCheckpointDemo() {
  return <main>
    <section aria-label="管家主会话">
      <MessageView message={conciergeReply} sessionId="manager" />
    </section>
    <LumoExecutionDetails sessionId="manager" messageId={conciergeReply.id} />
    <section aria-label="管家相关对话">
      <MessageView message={conciergeReply} sessionId="manager" display="discussion" />
    </section>
    <section aria-label="派发任务的执行会话">
      <MessageView message={delegatedReply} sessionId="delegated" />
    </section>
    <section aria-label="普通目录的项目会话">
      <MessageView message={plainReply} sessionId="plain" />
    </section>
    <section aria-label="派发到普通目录的执行会话">
      <MessageView message={plainTaskReply} sessionId="plain-task" />
    </section>
    <section aria-label="未关联项目的会话">
      <MessageView message={unboundReply} sessionId="unbound" />
    </section>
  </main>;
}
const conciergeFixture = new URLSearchParams(location.search).has("concierge");
const conciergeReply = make("manager-reply", "assistant", "我已派发筛选任务。", "completed");
const delegatedReply = make("delegated-reply", "assistant", "筛选已实现。", "completed");
const plainReply = make("plain-reply", "assistant", "文件已整理。", "completed");
const plainTaskReply = make("plain-task-reply", "assistant", "文件已检查。", "completed");
const unboundReply = make("unbound-reply", "assistant", "问题已解答。", "completed");
if (conciergeFixture) {
  const template = useHub.getState().sessions[0];
  useHub.setState({ sessions: [
    { ...template, id: "manager", kind: "lumo", messages: [conciergeReply] },
    { ...template, id: "delegated", directory: "/qa/linked-worktree", lumoDelegation: {
      parentSessionId: "manager", sourceRunId: conciergeReply.runId, kind: "task",
    }, messages: [delegatedReply] },
    { ...template, id: "plain", workspaceId: "plain-project", messages: [plainReply] },
    { ...template, id: "plain-task", directory: "/qa/plain-task", messages: [plainTaskReply] },
    { ...template, id: "unbound", workspaceId: "", messages: [unboundReply] },
  ] });
}
createRoot(document.getElementById('root')).render(conciergeFixture ? <ConciergeCheckpointDemo /> : <Demo />);
`;
const vite = await createServer({
  root: resolve("apps/desktop"),
  configFile: resolve("apps/desktop/vite.config.ts"),
  server: {
    host: "127.0.0.1",
    port: Number(process.env.LUMO_MESSAGE_ACTIONS_QA_PORT || 1597),
    strictPort: true,
  },
  plugins: [
    {
      name: "message-actions-fixture",
      enforce: "pre",
      resolveId(id) {
        if (id === "@tauri-apps/api/event") return "\0message-actions-events";
        if (id === "@tauri-apps/api/window" || id === "@tauri-apps/api/webview")
          return "\0message-actions-native-drop";
      },
      load(id) {
        if (id === "\0message-actions-native-drop")
          return `const surface=()=>({onDragDropEvent:async()=>()=>{}});
            export const getCurrentWindow=surface; export const getCurrentWebview=surface;`;
        if (id === "\0message-actions-events")
          return `export async function listen(name, handle) {
            const events = window.messageActionsQA.events;
            const notify = (event) => handle({payload:event.detail});
            events.addEventListener(name, notify);
            return () => events.removeEventListener(name, notify);
          }
          export async function emit(name, payload) {
            window.messageActionsQA.events.dispatchEvent(new CustomEvent(name, {detail:payload}));
          }`;
      },
      transform(code, id) {
        if (id === resolve("apps/desktop/src/main.tsx")) return source;
        if (id === resolve("apps/desktop/src/lib/store.ts"))
          return code.replace(
            "  await syncHostEvents();\n  await useHub.getState().save();",
            "  await useHub.getState().save();",
          );
        if (id === resolve("apps/desktop/src/lib/bridge.ts"))
          return code
            .replace("export const desktop = isLumoDesktop();", "export const desktop = true;")
            .replace(
              "  if (desktop) {",
              "  if (window.messageActionsQA) return window.messageActionsQA.invoke(command, args);\n  if (desktop) {",
            );
      },
    },
  ],
});
await vite.listen();
const url = vite.resolvedUrls.local[0];
console.log("MESSAGE_ACTIONS_QA_URL " + url);
if (process.argv.includes("--serve")) await new Promise(() => {});
else {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    recordVideo: { dir: output, size: { width: 1440, height: 1000 } },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const checks = [],
    errors = [],
    measurements = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const reply = page.locator("#message-reply");
  const checkpoint = reply.getByRole("button", { name: "检查点", exact: true });
  const metrics = () =>
    checkpoint.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(button);
      const content = range.getBoundingClientRect();
      return {
        width: bounds.width,
        height: bounds.height,
        left: bounds.left,
        right: bounds.right,
        contentLeft: content.left,
        contentRight: content.right,
        scrollWidth: button.scrollWidth,
        clientWidth: button.clientWidth,
        color: getComputedStyle(button).color,
        background: getComputedStyle(button).backgroundColor,
      };
    });
  const theme = async (value) => {
    await page.evaluate((value) => (document.documentElement.dataset.theme = value), value);
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  };
  let passed = false;
  try {
    if (!process.argv.includes("--capture-before")) {
      await page.goto(new URL("?concierge", url).href);
      for (const name of ["管家主会话", "管家执行详情", "管家相关对话"]) {
        const region = page.getByRole("region", { name, exact: true });
        await region.getByText("我已派发筛选任务。", { exact: true }).waitFor();
        assert.equal(
          await region.getByRole("button", { name: "检查点", exact: true }).count(),
          0,
          name + "不应显示检查点",
        );
      }
      await page
        .getByRole("region", { name: "派发任务的执行会话", exact: true })
        .getByRole("button", { name: "检查点", exact: true })
        .waitFor();
      await page.waitForFunction(() =>
        ["/qa/plain", "/qa/plain-task", "/qa/linked-worktree"].every((cwd) =>
          window.messageActionsQA.calls.some(
            (call) => call.command === "project_git_info" && call.args.cwd === cwd,
          ),
        ),
      );
      for (const name of ["普通目录的项目会话", "派发到普通目录的执行会话", "未关联项目的会话"]) {
        const region = page.getByRole("region", { name, exact: true });
        await region.locator(".message").waitFor();
        assert.equal(await region.getByRole("button", { name: "检查点", exact: true }).count(), 0);
      }
      checks.push(
        "concierge and non-Git conversations hide the action; delegated tasks use their own directory",
      );
    }
    await page.goto(url);
    await checkpoint.waitFor();
    await page.evaluate(() => {
      navigator.clipboard.writeText = async (text) => (window.__copied = text);
    });
    if (process.argv.includes("--capture-before")) {
      await checkpoint.hover();
      await page.waitForTimeout(160);
      measurements.push(await metrics());
      await page.screenshot({ path: join(output, "before-dark.png") });
      await writeFile(join(output, "before.json"), JSON.stringify(measurements, null, 2));
      console.log(JSON.stringify({ before: measurements }));
    } else {
      const stopped = page.locator("#message-stopped");
      const changes = stopped.getByRole("region", { name: "本次文件变更" });
      const outputs = stopped.getByRole("region", { name: "交付产物" });
      await changes.getByText("已编辑 4 个文件", { exact: true }).waitFor();
      await outputs.waitFor();
      assert.equal(await changes.locator(".message-change-row").count(), 3);
      assert.equal(await outputs.locator(".message-artifact-card").count(), 3);
      assert.equal(await changes.getByText("+48", { exact: true }).count(), 1);
      assert.equal(await changes.getByText("−12", { exact: true }).count(), 1);
      await changes.getByRole("button", { name: "再显示 1 个文件" }).click();
      assert.equal(await changes.locator(".message-change-row").count(), 4);
      await changes.getByRole("button", { name: "收起文件" }).click();
      await outputs.getByRole("button", { name: "再显示 1 个产物" }).click();
      assert.equal(await outputs.locator(".message-artifact-card").count(), 4);
      await outputs.getByRole("button", { name: "收起产物" }).click();
      await changes.getByRole("button", { name: "查看变更", exact: true }).click();
      const { path, diff, diffRunId } = await page.evaluate(() =>
        window.messageActionsQA.fileRequest(),
      );
      assert.deepEqual(
        { path, diff, diffRunId },
        { path: "settings.json", diff: true, diffRunId: "run-stopped" },
      );
      const undo = changes.getByRole("button", { name: "撤销", exact: true });
      await undo.click();
      await page.getByRole("dialog", { name: "撤销本轮文件变更" }).waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("dialog", { name: "撤销本轮文件变更" }).waitFor({ state: "hidden" });
      checks.push(
        "file changes and deliverables preview exactly three items, retain totals, and support review and undo",
      );
      for (const value of ["dark", "light"]) {
        await theme(value);
        await page.evaluate(() => window.messageActionsQA.hub.getState().notify(""));
        await page.mouse.move(5, 5);
        const measurement = await metrics();
        assert(
          measurement.contentLeft >= measurement.left &&
            measurement.contentRight <= measurement.right,
        );
        assert(measurement.scrollWidth <= measurement.clientWidth);
        assert(measurement.height >= 28);
        measurements.push({ theme: value, ...measurement });
        await page.screenshot({ path: join(output, "message-actions-" + value + ".png") });
        await checkpoint.hover();
        await page.screenshot({ path: join(output, "checkpoint-hover-" + value + ".png") });
        await checkpoint.focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        assert(await checkpoint.evaluate((el) => el.matches(":focus-visible")));
        await page.screenshot({ path: join(output, "checkpoint-focus-" + value + ".png") });
        for (const id of ["reply", "failed", "stopped"]) {
          const article = page.locator("#message-" + id);
          await article.getByRole("button", { name: "复制回复", exact: true }).click();
          assert((await page.evaluate(() => window.__copied)).length > 0);
        }
        await reply.getByRole("button", { name: "复制代码", exact: true }).click();
        assert.equal(await page.evaluate(() => window.__copied), "pmset -g custom\n");
        checks.push(
          value + ": labeled hit area, icon actions, completed/error/stopped replies and code copy",
        );
      }
      const contrast = await page.evaluate(async () => {
        const rgb = (color) => color.match(/[\d.]+/g).map(Number);
        const luminance = (color) =>
          color
            .slice(0, 3)
            .map((value) => {
              const s = value / 255;
              return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
            })
            .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
        const background = (element) => {
          let color = [0, 0, 0],
            alpha = 0;
          for (let node = element; node && alpha < 1; node = node.parentElement) {
            const next = rgb(getComputedStyle(node).backgroundColor),
              a = next[3] ?? 1;
            color = color.map((value, i) => value + next[i] * a * (1 - alpha));
            alpha += a * (1 - alpha);
          }
          return color;
        };
        const samples = [];
        for (const theme of ["light", "dark", "light", "dark"]) {
          document.documentElement.dataset.theme = theme;
          for (let frame = 0; frame < 10; frame++) {
            await new Promise(requestAnimationFrame);
            for (const button of document.querySelectorAll(
              ".assistant-message-actions button, .user-message-actions button, .markdown-code-copy, .message-error, .message-changes ins, .message-changes del",
            )) {
              const fg = luminance(rgb(getComputedStyle(button).color));
              const bg = luminance(background(button));
              samples.push({
                theme,
                frame,
                label: button.getAttribute("aria-label") || button.textContent.trim(),
                ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
              });
            }
          }
        }
        return { minimum: Math.min(...samples.map((sample) => sample.ratio)), samples };
      });
      await writeFile(join(output, "theme-contrast.json"), JSON.stringify(contrast, null, 2));
      assert(contrast.minimum >= 4.5);
      checks.push(
        "actions, code copy, error text and file-change counts stay at least 4.5:1 throughout four theme switches",
      );
      await theme("dark");
      await checkpoint.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "文件检查点", exact: true });
      const empty = dialog.getByText("此轮没有检查点", { exact: true });
      const setCheckpointMode = (mode) =>
        page.evaluate((mode) => (window.messageActionsQA.mode = mode), mode);
      await empty.waitFor();
      assert.equal(await dialog.locator("nav").count(), 0);
      assert((await dialog.boundingBox()).height < 320, "empty modal must stay compact");
      await page.screenshot({ path: join(output, "checkpoint-dialog-dark.png") });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert(await checkpoint.evaluate((el) => el === document.activeElement));
      await reply.getByRole("button", { name: "消息操作", exact: true }).click();
      await page.getByRole("menuitem", { name: "从此处创建分支", exact: true }).waitFor();
      await page.screenshot({ path: join(output, "message-menu-dark.png") });
      await page.keyboard.press("Escape");
      checks.push(
        "keyboard opens checkpoint dialog, Escape restores focus, and message menu remains usable",
      );
      for (const mode of ["pending", "error"]) {
        await setCheckpointMode(mode);
        await checkpoint.click();
        if (mode === "pending") {
          await dialog.getByText("正在读取检查点", { exact: true }).waitFor();
          await page.evaluate(() => window.messageActionsQA.pending([]));
          await empty.waitFor();
        } else await dialog.getByRole("alert").getByText("检查点读取失败，请重试").waitFor();
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
      }
      checks.push("checkpoint loading, empty and failed responses remain distinct");
      await setCheckpointMode("unavailable");
      await checkpoint.click();
      await dialog.getByText("检查点不可用", { exact: true }).waitFor();
      assert.equal(await dialog.getByText("快照超出存储上限。", { exact: true }).count(), 1);
      await setCheckpointMode("before-only");
      await dialog.getByRole("button", { name: "刷新检查点" }).click();
      await dialog.getByText("执行后快照尚未就绪", { exact: true }).waitFor();
      await page.evaluate(() => {
        const qa = window.messageActionsQA;
        qa.mode = "diff";
        qa.events.dispatchEvent(
          new CustomEvent("task-checkpoints-changed", {
            detail: { sessionId: "actions-session", runId: "run-reply" },
          }),
        );
      });
      const code = dialog.locator(".checkpoint-code [data-editor-view=diff]");
      const fileList = dialog.getByRole("navigation", { name: "检查点变更文件" });
      const settings = fileList.getByRole("button", { name: /src\/settings\.ts/ });
      const svg = fileList.getByRole("button", { name: /assets\/icon\.png/ });
      // A cold Vite server compiles Monaco's modules when this view first opens.
      await code.waitFor({ timeout: 30_000 });
      await code.locator(".view-line").getByText("60", { exact: true }).first().waitFor();
      assert.equal(await settings.getAttribute("aria-pressed"), "true");
      assert.equal(await dialog.getByText(/执行前 \d+ 个文件/).count(), 0);
      const modified = code.locator(".editor.modified .view-lines:not(.line-delete)");
      const originalContent = await modified.textContent();
      await modified.getByText("60", { exact: true }).click();
      await page.keyboard.type("should not edit the snapshot");
      assert.equal(await modified.textContent(), originalContent);
      await svg.click();
      await dialog.getByText("无法显示文本差异", { exact: true }).waitFor();
      await settings.click();
      await code.waitFor();
      const checkRestore = dialog.getByRole("button", { name: "检查恢复条件" });
      const restore = dialog.getByRole("button", { name: "恢复到本轮之前" });
      assert(await restore.isDisabled());
      await checkRestore.click();
      await dialog.getByText("文件和暂存区未发现冲突。", { exact: true }).waitFor();
      assert(await restore.isEnabled());
      await restore.click();
      await dialog.getByRole("alertdialog", { name: "确认联合恢复" }).waitFor();
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      for (const [value, width] of [
        ["light", 1440],
        ["dark", 375],
      ]) {
        await page.setViewportSize({ width, height: 780 });
        await theme(value);
        await dialog.locator(`[data-editor-view=diff][data-color-mode=${value}]`).waitFor();
        const layout = await dialog.evaluate((element) => ({
          width: element.clientWidth,
          scroll: element.scrollWidth,
          height: element.clientHeight,
          diff: element.querySelector(".checkpoint-code").clientHeight,
        }));
        assert(layout.scroll <= layout.width);
        assert(
          layout.diff / layout.height > (width < 560 ? 0.6 : 0.75),
          JSON.stringify({ width, ...layout }),
        );
        await page.screenshot({ path: join(output, `checkpoint-diff-${value}.png`) });
      }
      await setCheckpointMode("unchanged");
      await dialog.getByRole("button", { name: "刷新检查点" }).click();
      await dialog.getByText("文件内容没有变化", { exact: true }).waitFor();
      assert.equal(await fileList.count(), 0);
      assert(await checkRestore.isVisible(), "index-only changes still allow restore preflight");
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await page.setViewportSize({ width: 1440, height: 1000 });
      checks.push(
        "checkpoint refresh, capture events, diff, binary and no-diff states, restore preflight, and light/narrow layouts",
      );
      await page.evaluate(() => window.messageActionsQA.hub.getState().notify(""));
      const iconSizes = await page
        .locator("#message-reply .assistant-message-actions button > svg")
        .evaluateAll((icons) => icons.map((icon) => [icon.clientWidth, icon.clientHeight]));
      assert(iconSizes.length >= 3);
      assert(iconSizes.every(([width, height]) => width === 14 && height === 14));
      for (const width of [1050, 600, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        const overflow = await page
          .locator(".assistant-message-actions, .user-message-actions")
          .evaluateAll((rows) =>
            rows.map((row) => ({
              client: row.clientWidth,
              scroll: row.scrollWidth,
              buttons: [...row.querySelectorAll("button")].map((button) => {
                const b = button.getBoundingClientRect();
                return { width: b.width, height: b.height };
              }),
            })),
          );
        assert(
          overflow.every(
            (row) =>
              row.scroll <= row.client + 1 &&
              row.buttons.every((b) => b.width >= 28 && b.height >= 28),
          ),
        );
        for (const [id, label, icon] of [
          ["goal", "目标执行", "target"],
          ["loop", "循环执行", "infinity"],
        ]) {
          const message = page.locator(`#message-${id}`);
          const tag = message.locator(".message-execution-tag");
          assert.equal(await tag.innerText(), label);
          assert.equal(await tag.locator(`.lucide-${icon}`).count(), 1);
          const layout = await message.locator(".user-message-footer").evaluate((footer) => {
            const tag = footer.querySelector(".message-execution-tag");
            const actions = footer.querySelector(".user-message-actions");
            const controls = [...actions.querySelectorAll("button, time")];
            const center = (node) => {
              const bounds = node.getBoundingClientRect();
              return bounds.top + bounds.height / 2;
            };
            return {
              left: tag.getBoundingClientRect().left - footer.getBoundingClientRect().left,
              right: footer.getBoundingClientRect().right - actions.getBoundingClientRect().right,
              gap: actions.getBoundingClientRect().left - tag.getBoundingClientRect().right,
              sameRow: controls.every((control) => Math.abs(center(control) - center(tag)) < 1),
              sameSize: [...footer.querySelectorAll(".lucide")].every(
                (icon) => icon.clientWidth === 14 && icon.clientHeight === 14,
              ),
            };
          });
          assert(Math.abs(layout.left) < 1 && Math.abs(layout.right) < 1 && layout.gap >= 0);
          assert(layout.sameSize);
          if (width >= 600) assert(layout.sameRow, `${label} is not aligned at ${width}px`);
        }
        if (width === 390)
          await page.screenshot({ path: join(output, "message-actions-narrow-dark.png") });
      }
      checks.push(
        "320–1440px action rows keep complete labels and 28px minimum hit areas without overflow",
        "goal and legacy loop labels align with user actions, and message footer icons share a 14px size",
      );
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByRole("button", { name: "编辑定时任务", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "任务说明", exact: true });
      await editor.fill("@");
      const suggestions = page.getByRole("listbox", { name: "引用与命令建议", exact: true });
      await suggestions.waitFor();
      const topmost = await suggestions.evaluate((el) => {
        const b = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(b.left + 30, b.top + 40));
      });
      assert(topmost);
      await page.screenshot({ path: join(output, "modal-mentions-dark.png") });
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      assert((await editor.innerText()).includes("项目检查规范"));
      await editor.fill("@");
      await suggestions.waitFor();
      await page.keyboard.press("Escape");
      await suggestions.waitFor({ state: "hidden" });
      assert(await page.getByRole("dialog", { name: "编辑定时任务", exact: true }).isVisible());
      await page.keyboard.press("Escape");
      checks.push(
        "modal @ suggestions stay above the dialog, support keyboard selection, and consume the first Escape",
      );
      const question = page.locator("#message-question");
      await question.getByRole("button", { name: "复制消息", exact: true }).click();
      assert.equal(await page.evaluate(() => window.__copied), "那在其他状态下，能否保持活跃？");
      await question.getByRole("button", { name: "编辑", exact: true }).click();
      await question.getByRole("textbox", { name: "编辑消息内容", exact: true }).waitFor();
      await question.getByRole("button", { name: "取消", exact: true }).click();
      await page.evaluate(() => {
        const qa = window.messageActionsQA;
        const hub = qa.hub.getState();
        const message = hub.sessions[0].messages.find((item) => item.id === "question");
        message.blocks[0].text = "请先使用 @existing";
        message.mentionIds = ["resource:existing"];
        message.attachments = ["keep.txt", "remove.txt"].map((name) => ({
          id: name,
          name,
          path: "/qa/" + name,
          size: 10,
          mime: "text/plain",
        }));
        hub.update({
          resources: ["existing", "replacement"].map((name) => ({
            id: name,
            name,
            kind: "skill",
            path: "/qa/library/" + name + ".md",
            content: "fixture",
          })),
          libraryRoot: "/qa/library",
        });
        let attempts = 0;
        qa.hub.setState({
          send: async (text, files, options) => {
            if (++attempts === 1) throw Error("验收用发送失败");
            qa.edited = {
              text,
              files,
              mentions: options.mentionIds,
              messageId: options.editMessageId,
            };
            options.onAccepted();
          },
        });
      });
      await question.getByRole("button", { name: "编辑", exact: true }).click();
      const inline = question.getByRole("textbox", { name: "编辑消息内容", exact: true });
      await inline.locator('[data-id="resource:existing"]').waitFor();
      await question.getByRole("button", { name: "移除附件 remove.txt" }).click();
      await inline.fill("请检查 @rep");
      await page.getByRole("option", { name: /replacement/ }).click();
      await question.locator('input[type="file"]').setInputFiles({
        name: "added.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("selected file"),
      });
      await inline.evaluate((element) => {
        const data = new DataTransfer();
        data.items.add(new File(["pasted file"], "pasted.txt", { type: "text/plain" }));
        element.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
        );
      });
      await question.getByRole("button", { name: "移除附件 added.txt" }).waitFor();
      await question.getByRole("button", { name: "移除附件 pasted.txt" }).waitFor();
      const resend = question.getByRole("button", { name: "保存并重新发送" });
      await resend.click();
      await page.getByText(/验收用发送失败/).waitFor();
      await inline.locator('[data-id="resource:replacement"]').waitFor();
      await question.getByRole("button", { name: "移除附件 pasted.txt" }).waitFor();
      await resend.click();
      await inline.waitFor({ state: "detached" });
      const submitted = await page.evaluate(() => window.messageActionsQA.edited);
      assert.equal(submitted.messageId, "question");
      assert.deepEqual(submitted.mentions, ["resource:replacement"]);
      assert.deepEqual(
        submitted.files.map(({ name }) => name),
        ["keep.txt", "added.txt", "pasted.txt"],
      );
      assert.match(submitted.text, /请检查.*resource:replacement/);
      checks.push(
        "inline edit replaces @ references, retains selected originals, accepts picked and pasted files, and preserves the draft after failure",
      );
      await page.evaluate(() =>
        window.messageActionsQA.hub.setState((state) => ({
          sessions: state.sessions.map((session) => ({ ...session, status: "thinking" })),
        })),
      );
      await reply.getByRole("button", { name: "消息操作", exact: true }).click();
      assert(await page.getByRole("menuitem", { name: "移除这条消息", exact: true }).isDisabled());
      await page.getByRole("menu").press("Escape");
      await page.getByRole("menu").waitFor({ state: "hidden" });
      await page.evaluate(() =>
        window.messageActionsQA.hub.setState((state) => ({
          sessions: state.sessions.map((session) => ({ ...session, status: "idle" })),
        })),
      );
      checks.push(
        "user copy/edit/cancel remain usable; busy sessions keep message removal disabled",
      );
      await page.emulateMedia({ reducedMotion: "reduce" });
      await checkpoint.hover();
      assert.equal(
        await checkpoint.evaluate((el) => getComputedStyle(el).transitionDuration),
        "0s",
      );
      await page.evaluate(() => localStorage.setItem("lumo.language", "en"));
      await page.reload();
      const englishCheckpoint = reply.getByRole("button", { name: "Checkpoints", exact: true });
      const englishDialog = page.getByRole("dialog", { name: "File Checkpoint", exact: true });
      await englishCheckpoint.waitFor();
      for (const [mode, count] of [
        ["single", "1 file change"],
        ["diff", "3 file changes"],
      ]) {
        await setCheckpointMode(mode);
        await englishCheckpoint.click();
        const fileCount = englishDialog.locator(".checkpoint-file-count");
        await fileCount.waitFor();
        assert.equal(await fileCount.innerText(), count);
        await page.keyboard.press("Escape");
        await englishDialog.waitFor({ state: "hidden" });
      }
      checks.push("English checkpoint counts use the correct singular and plural labels");
      assert.deepEqual(errors, []);
      passed = true;
    }
  } catch (error) {
    await page.screenshot({ path: join(output, "failure.png") });
    throw error;
  } finally {
    if (!process.argv.includes("--capture-before")) {
      const report = { passed, syntheticTransport: true, checks, measurements, errors };
      await writeFile(join(output, "verification.json"), JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report));
    }
    await context.close();
    const video = page.video();
    if (video) {
      await video.saveAs(
        join(
          output,
          process.argv.includes("--capture-before") ? "before.webm" : "message-actions.webm",
        ),
      );
      await video.delete();
    }
    await browser.close();
    await vite.close();
  }
}
