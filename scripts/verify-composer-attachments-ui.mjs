// Production local/remote composers and encrypted relay; native adapters and
// the receiving Agent use isolated fixtures, never the user's sessions/files.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "vite";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import { createApp } from "../apps/server/src/app.ts";

const output = resolve(process.env.LUMO_COMPOSER_QA_OUTPUT || "work/qa/composer-attachments");
const temp = await mkdtemp(join(process.env.LUMO_QA_TEMP_ROOT || tmpdir(), "lumo-composer-ui-"));
await mkdir(output, { recursive: true });
const png = new PNG({ width: 480, height: 480 });
png.data.set(randomBytes(png.data.length));
for (let index = 3; index < png.data.length; index += 4) png.data[index] = 255;
const image = PNG.sync.write(png).toString("base64");
let relay, vite, browser, page;
const errors = [],
  checks = [];
try {
  relay = await createApp({ database: join(temp, "relay.sqlite"), logger: false });
  await relay.listen({ host: "127.0.0.1", port: 0 });
  const hosts = {};
  for (const id of ["B", "C"])
    hosts[id] = {
      pair: (await relay.inject({ method: "POST", url: "/v1/pairings" })).json(),
      key: randomBytes(32).toString("base64"),
    };
  const config = { relay: `http://127.0.0.1:${relay.server.address().port}`, hosts };
  let fixture = await readFile(resolve("scripts/fixtures/computer-workspace-main.tsx"), "utf8");
  fixture =
    `import { updateComputerDraft, sendComputerMessage } from "../../apps/desktop/src/lib/computer-conversation";\n` +
    fixture;
  fixture = fixture.replace(
    "const role = new URL",
    `
const imageData = ${JSON.stringify(image)};
const imageSize = atob(imageData).length;
const attachmentQA = (globalThis as any).__attachmentQA = { listeners: new Set<any>(), picker: 0, paths: ["/fixture/native.png"], imageData };
const role = new URL`,
  );
  fixture = fixture.replace(
    '  if (command === "desktop_device_info")',
    `
  if (command === "inspect_attachment_path") {
    if (attachmentQA.readDelay) await new Promise<void>((resolve) => { attachmentQA.resumeRead = resolve; });
    return { path: args.path, directory: args.path.endsWith("/folder") };
  }
  if (command === "import_attachment" || command === "import_attachment_path") {
    const id = crypto.randomUUID();
    return { id, name: args.name || args.path.split("/").pop(), size: args.data ? atob(args.data).length : imageSize,
      path: "/qa/imported/" + id, mime: "image/png", preview: "data:image/png;base64," + imageData };
  }
  if (command === "read_preview_asset") return { data: imageData };
  if (command === "desktop_device_info")`,
  );
  fixture = fixture.replace(
    "    patchSession(options.sessionId, (current) => ({",
    `
    calls.push({ role, command: "qa_send", args: { message, fileCount: _files.length, names: _files.map((file: any) => file.name) } });
    patchSession(options.sessionId, (current) => ({`,
  );
  fixture = fixture.replace(
    "        let result = await remote.dispatchRemote(request as any);",
    `
        if (request.method === "upload_chunk") {
          qa.chunkCount = (qa.chunkCount || 0) + 1;
          if (qa.failUpload) throw Error("附件测试失败");
          if (qa.pauseUploads && qa.chunkCount > 1) await new Promise<void>((resolve) => { qa.resumeUpload = resolve; });
        }
        let result = await remote.dispatchRemote(request as any);`,
  );
  fixture += `
if (role === "A" && new URL(location.href).searchParams.has("inspect")) {
  await qa.connect("B");
  while (!qa.computers.getState().computers.some((item: any) => item.computerId === "qa-computer-B" && item.status === "connected")) await new Promise((resolve) => setTimeout(resolve, 50));
  const id = qa.computers.getState().computers.find((item: any) => item.computerId === "qa-computer-B").id;
  await qa.refresh(id);
  qa.open(id, "same-session");
  updateComputerDraft(id, "same-session", { text: "核对图片上传进度", files: [{ id: "inspect-image", name: "上传进度示例.png", size: imageSize, mime: "image/png", data: imageData, preview: "data:image/png;base64," + imageData }] });
  void sendComputerMessage(id, "same-session");
}
`;
  const nativeModule = `
export function getCurrentWindow() { return { onDragDropEvent: async (handler) => {
  const listener = (event) => handler(event);
  globalThis.__attachmentQA.listeners.add(listener);
  return () => globalThis.__attachmentQA.listeners.delete(listener);
} }; }
export const getCurrentWebview = getCurrentWindow;
export const open = async () => { globalThis.__attachmentQA.picker++; return globalThis.__attachmentQA.paths; };
`;
  vite = await createServer({
    root: resolve("apps/desktop"),
    configFile: resolve("apps/desktop/vite.config.ts"),
    logLevel: "error",
    server: { host: "127.0.0.1", port: 13743, strictPort: true },
    optimizeDeps: { exclude: ["@tauri-apps/api/event"] },
    plugins: [
      {
        name: "attachment-composer-fixture",
        enforce: "pre",
        resolveId(id) {
          if (id === "virtual:attachment-native") return "\0attachment-native";
        },
        load(id) {
          if (id === "\0attachment-native") return nativeModule;
        },
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (!request.url.startsWith("/qa-config")) return next();
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify(config));
          });
        },
        transform(code, id) {
          const path = id.split("?")[0];
          if (path.endsWith("/@tauri-apps/api/event.js"))
            return "export const listen=async()=>()=>{};export const once=listen;export const emit=async()=>{};export const emitTo=emit;export const TauriEvent={};";
          if (path === resolve("apps/desktop/src/main.tsx"))
            return fixture
              .replaceAll('"../../apps/desktop/', '"../')
              .replaceAll('"../../packages/', '"../../../packages/');
          if (path === resolve("apps/desktop/src/lib/bridge.ts"))
            return code
              .replace("export const desktop = isLumoDesktop();", "export const desktop = false;")
              .replace(
                "  if (desktop) {",
                "  if (globalThis.__computerNative) return globalThis.__computerNative(command, args);\n  if (desktop) {",
              );
          if (path === resolve("apps/desktop/src/lib/use-composer-drop-zone.ts"))
            return code
              .replaceAll('"@tauri-apps/api/window"', '"virtual:attachment-native"')
              .replaceAll('"@tauri-apps/api/webview"', '"virtual:attachment-native"')
              .replace("if (!desktop) return;", "if (false) return;");
          if (path === resolve("apps/desktop/src/lib/composer-local-files.ts"))
            return code.replace('"@tauri-apps/plugin-dialog"', '"virtual:attachment-native"');
          if (path === resolve("apps/desktop/src/components/ComputerConversation.tsx"))
            return code.replace("...(desktop", "...(true");
        },
      },
    ],
  });
  await vite.listen();
  const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const hostContext = await browser.newContext();
  const host = await hostContext.newPage();
  host.on("pageerror", (error) => errors.push(`B: ${error.message}`));
  await host.goto(address + "/?host=B");
  await host.waitForFunction(() => window.__computerQA?.hostReady);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(`A: ${error.message}`));
  page.setDefaultTimeout(20000);
  await page.goto(address);
  await page.waitForFunction(() => window.__computerQA?.ready);
  const drop = async (name, native = false) =>
    page.evaluate(
      ({ name, native }) => {
        const section =
          document.querySelector(".computer-remote-conversation") ||
          document.querySelector(".conversation");
        const editor = section.querySelector('[contenteditable="true"]');
        if (native) {
          const rect = editor.getBoundingClientRect();
          const payload = {
            type: "drop",
            position: { x: rect.x + 10, y: rect.y + 10 },
            paths: ["/fixture/" + name],
          };
          for (const listener of window.__attachmentQA.listeners) listener({ payload });
        } else {
          const data = Uint8Array.from(atob(window.__attachmentQA.imageData), (char) =>
            char.charCodeAt(0),
          );
          const transfer = new DataTransfer();
          transfer.items.add(new File([data], name, { type: "image/png" }));
          editor.dispatchEvent(
            new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }),
          );
          editor.dispatchEvent(
            new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
          );
        }
      },
      { name, native },
    );
  const cards = page.locator(".composer-attachments .attachment-card");
  await drop("local.png");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 1);
  await page.getByRole("button", { name: "移除附件 local.png", exact: true }).click();
  checks.push(
    "Local conversation still accepts browser drops and removal through the shared drop hook",
  );
  const nativeComposerDrag = (types, selector) =>
    page.evaluate(
      ({ types, selector }) => {
        const target = document.querySelector(".conversation " + selector);
        if (!target) throw Error("Missing drag target " + selector);
        const rect = target.getBoundingClientRect();
        const scale = /Mac/i.test(navigator.platform) ? 1 : window.devicePixelRatio;
        const position = {
          x: (rect.left + rect.width / 2) * scale,
          y: (rect.top + rect.height / 2) * scale,
        };
        for (const type of types)
          for (const listener of window.__attachmentQA.listeners)
            listener({ payload: { type, position, paths: ["/fixture/repeated.png"] } });
      },
      { types, selector },
    );
  const fileDropHint = page.locator(".conversation-file-drop-hint");
  await nativeComposerDrag(["enter"], ".composer [contenteditable]");
  await fileDropHint.waitFor({ state: "visible" });
  await nativeComposerDrag(["over"], ".composer .send-button");
  assert(await fileDropHint.isVisible(), "moving onto the toolbar must keep the drop hint");
  // Deliver both copies of each drop and the next gesture in one turn.
  await nativeComposerDrag(["drop", "enter", "drop"], ".composer .send-button");
  const repeatedFiles = page.getByRole("button", {
    name: "移除附件 repeated.png",
    exact: true,
  });
  await repeatedFiles.nth(1).waitFor();
  assert.equal(await repeatedFiles.count(), 2, "each gesture must add the file exactly once");
  await fileDropHint.waitFor({ state: "hidden" });
  await repeatedFiles.first().click();
  await repeatedFiles.first().click();
  checks.push(
    "Native drops work across the editor and toolbar and repeated drags import once each",
  );
  await page.evaluate(() => window.__computerQA.connect("B"));
  await page.waitForFunction(() =>
    window.__computerQA.computers
      .getState()
      .computers.some((item) => item.computerId === "qa-computer-B" && item.status === "connected"),
  );
  const device = await page.evaluate(
    () =>
      window.__computerQA.computers
        .getState()
        .computers.find((item) => item.computerId === "qa-computer-B").id,
  );
  await page.evaluate(async (id) => {
    await window.__computerQA.refresh(id);
    window.__computerQA.open(id, "same-session");
  }, device);
  await page.locator(".computer-remote-conversation").waitFor();
  await drop("browser-drop.png");
  await cards.first().waitFor();
  await drop("native-drop.png", true);
  await page.getByRole("button", { name: "移除附件 native-drop.png", exact: true }).waitFor();
  assert.equal(await cards.count(), 2, "window and webview native events must import once");
  await page.evaluate(() => window.dispatchEvent(new Event("lumo:add-source")));
  await page.getByRole("button", { name: "移除附件 native.png", exact: true }).waitFor();
  assert.equal(await cards.count(), 3);
  assert.equal(await page.evaluate(() => window.__attachmentQA.picker), 1);
  await page.evaluate(() => {
    const editor = document.querySelector('.computer-remote-conversation [contenteditable="true"]');
    const bytes = Uint8Array.from(atob(window.__attachmentQA.imageData), (char) =>
      char.charCodeAt(0),
    );
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([bytes], "paste.png", { type: "image/png" }));
    editor.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
    );
  });
  await page.getByRole("button", { name: "移除附件 paste.png", exact: true }).click();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("lumo:browser-reference", {
        detail: {
          title: "附件引用测试",
          url: "https://example.test",
          selector: "#fixture",
          text: "网页引用正文",
          html: "<div id=fixture>网页引用正文</div>",
          tag: "div",
        },
      }),
    ),
  );
  await page.getByRole("button", { name: "移除附件 网页节点-div.txt", exact: true }).click();
  assert.equal(await page.locator(".conversation[hidden] .attachment-card").count(), 0);
  assert.equal(await cards.count(), 3);
  checks.push(
    "Clipboard images and browser node references enter the remote draft; hidden local composers do not receive them or open a second picker",
  );
  checks.push(
    "Remote browser drop, native path drop with duplicate-event suppression, and add-source shortcut all add usable files",
  );
  await host.evaluate(() => {
    window.__computerQA.pauseUploads = true;
    window.__computerQA.chunkCount = 0;
  });
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.locator('.attachment-card[data-upload-state="uploading"]').waitFor();
  await page.waitForFunction(() => {
    const progress = document.querySelector(".computer-remote-conversation progress");
    return progress && progress.value > 0 && progress.value < 100;
  });
  const meter = page.getByRole("progressbar").first();
  const percent = Number(await meter.getAttribute("value"));
  assert(percent > 0 && percent < 100);
  assert.equal(
    await meter.evaluate((meter) => {
      const overlay = meter.closest(".attachment-upload-overlay");
      const card = overlay?.closest(".attachment-card");
      if (!overlay || !card) return false;
      const layer = overlay.getBoundingClientRect();
      const item = card.getBoundingClientRect();
      return layer.width >= item.width - 2 && layer.height >= item.height - 2;
    }),
    true,
  );
  assert.equal(
    await page.locator(".composer-upload-status, .attachment-upload-progress").count(),
    0,
  );
  await page
    .locator(".computer-remote-conversation .composer-area")
    .screenshot({ path: join(output, "remote-upload-progress.png") });
  await page.evaluate(() => window.__computerQA.computers.setState({ active: undefined }));
  await page.evaluate((id) => window.__computerQA.open(id, "same-session"), device);
  await page.locator('.attachment-card[data-upload-state="uploading"]').waitFor();
  assert.equal(Number(await page.getByRole("progressbar").first().getAttribute("value")), percent);
  checks.push(
    "Acknowledged upload progress stays on the attachment and survives leaving and reopening the remote conversation",
  );
  await host.evaluate(() => {
    window.__computerQA.pauseUploads = false;
    window.__computerQA.resumeUpload?.();
  });
  await page.waitForFunction(
    () => !document.querySelector(".composer-attachments .attachment-card"),
  );
  const received = await host.evaluate(() =>
    window.__computerQA.calls.filter((call) => call.command === "qa_send").at(-1),
  );
  assert.equal(received.args.fileCount, 3);
  assert.deepEqual(received.args.names, ["browser-drop.png", "native-drop.png", "native.png"]);
  assert(
    await host.evaluate(() =>
      window.__computerQA.calls
        .filter((call) => call.command === "import_attachment")
        .every((call) => call.args.data === window.__attachmentQA.imageData),
    ),
  );
  checks.push(
    "All original image bytes arrive over the encrypted relay; accepted send clears only submitted attachments",
  );
  await drop("retry.png");
  await cards.first().waitFor();
  await host.evaluate(() => {
    window.__computerQA.failUpload = true;
  });
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.locator('.attachment-card[data-upload-state="failed"]').waitFor();
  await page
    .locator(".computer-remote-conversation .composer-area")
    .screenshot({ path: join(output, "remote-upload-failed.png") });
  await host.evaluate(() => {
    window.__computerQA.failUpload = false;
  });
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  await page.waitForFunction(
    () => !document.querySelector(".composer-attachments .attachment-card"),
  );
  checks.push(
    "Failed upload has an inline file state, retains the attachment, and succeeds on retry",
  );
  const sendCount = await host.evaluate(
    () => window.__computerQA.calls.filter((call) => call.command === "qa_send").length,
  );
  const editor = page.locator('.computer-remote-conversation [contenteditable="true"]');
  await editor.fill("读取完成前保留这条草稿");
  await page.evaluate(() => {
    window.__attachmentQA.readDelay = true;
  });
  await drop("slow.png", true);
  await page.waitForFunction(() => typeof window.__attachmentQA.resumeRead === "function");
  assert.equal(
    await page.getByRole("button", { name: "发送任务", exact: true }).isDisabled(),
    true,
  );
  await editor.press("Enter");
  assert.equal(
    await host.evaluate(
      () => window.__computerQA.calls.filter((call) => call.command === "qa_send").length,
    ),
    sendCount,
  );
  await page.evaluate(() => window.__computerQA.computers.setState({ active: undefined }));
  await page.evaluate(() => {
    window.__attachmentQA.readDelay = false;
    window.__attachmentQA.resumeRead();
  });
  await page.evaluate((id) => window.__computerQA.open(id, "same-session"), device);
  await page.getByRole("button", { name: "移除附件 slow.png", exact: true }).click();
  assert(
    (
      await page.locator('.computer-remote-conversation [contenteditable="true"]').innerText()
    ).includes("读取完成前保留这条草稿"),
  );
  checks.push(
    "Enter cannot submit while reading a native file; the file and text remain in the correct draft after switching views",
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
    false,
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "composer-attachments-ui.json"),
    JSON.stringify({ checks, errors, percent, received }, null, 2),
  );
  console.log(
    JSON.stringify({ passed: true, checks, output, inspectUrl: address + "/?inspect=1" }),
  );
  if (process.argv.includes("--serve")) {
    await context.close();
    await host.evaluate(() => {
      window.__computerQA.pauseUploads = true;
      window.__computerQA.chunkCount = 0;
    });
    console.log(`QA_SERVER_READY ${address}/?inspect=1`);
    await new Promise((resolve) => {
      process.once("SIGTERM", resolve);
      process.once("SIGINT", resolve);
    });
  }
} catch (error) {
  if (page && !page.isClosed()) {
    const diagnostic = await page.evaluate(() => ({
      text: document.body.innerText,
      listeners: window.__attachmentQA?.listeners.size,
      calls: window.__computerQA?.calls.map(({ command, args }) => ({ command, path: args?.path })),
      section: document
        .querySelector(".computer-remote-conversation")
        ?.getBoundingClientRect()
        .toJSON(),
      editor: document
        .querySelector('.computer-remote-conversation [contenteditable="true"]')
        ?.getBoundingClientRect()
        .toJSON(),
    }));
    console.log("QA_FAILURE", JSON.stringify({ diagnostic, errors }));
    await page.screenshot({ path: join(output, "failure.png") });
  }
  throw error;
} finally {
  await browser?.close();
  await vite?.close();
  await relay?.close();
  await rm(temp, { recursive: true, force: true });
}
