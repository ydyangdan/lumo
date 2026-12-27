import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createShareUpload,
  editShareSelection,
  publishPairedShare,
  redactShareText,
  shareContentError,
  shareLimits,
  type ShareCall,
  type ShareContent,
  type ShareCreate,
} from "@lumo/protocol/conversation-share";
import { createApp } from "../src/app.ts";

const owner = { authorization: `Bearer ${"a".repeat(64)}` };
const other = { authorization: `Bearer ${"b".repeat(64)}` };
const admin = { email: "shares@lumo.local", password: "share-test-admin-password" };
const draft = (text = "分享正文") => ({
  title: "一次会话分享",
  lifetime: 3600,
  requestId: randomUUID(),
  messages: [{ role: "user", text }],
});

test("cancelled paired shares stop sending and any unfinished upload expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const upload = createShareUpload();
  const controller = new AbortController();
  const calls: string[] = [];
  const call: ShareCall = async <T>(method: string, args = {}) => {
    calls.push(method);
    assert.equal(upload.accept(args), undefined);
    controller.abort();
    return null as T;
  };
  const payload: ShareCreate = {
    ...draft(),
    lifetime: 3600,
    messages: Array.from({ length: 5 }, () => ({ role: "user", text: "a".repeat(32_000) })),
  };
  await assert.rejects(publishPairedShare(call, payload, controller.signal), /分享已取消/);
  payload.messages = [{ role: "user", text: "短消息" }];
  await assert.rejects(publishPairedShare(call, payload, controller.signal), /分享已取消/);
  assert.deepEqual(calls, ["share_create_part"]);
  t.mock.timers.tick(30_000);
  assert.throws(
    () => upload.accept({ requestId: payload.requestId, index: 1, chunk: "late" }),
    /分享传输已中断/,
  );
});

test("the preview and server both reject blank text and multiline titles", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  const content: ShareContent = { title: "分享", messages: [{ role: "user", text: "正文" }] };
  for (const invalid of [
    { ...content, title: "   " },
    { ...content, title: "第一行\n第二行" },
    { ...content, messages: [{ role: "user" as const, text: " \n " }] },
  ]) {
    const error = shareContentError(invalid);
    assert.match(error, /为空|换行/);
    const response = await app.inject({
      method: "POST",
      url: "/v1/shares",
      headers: owner,
      payload: { ...draft(), ...invalid },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error, error);
  }
});

test("public shares show each assistant's name and only serve built-in logos", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  const created = await app.inject({
    method: "POST",
    url: "/v1/shares",
    headers: owner,
    payload: {
      ...draft(),
      messages: [
        { role: "assistant", text: "第一条", agent: { name: "Codex", logo: "codex" } },
        { role: "assistant", text: "第二条", agent: { name: "<自定义 Agent>", logo: "unknown" } },
        { role: "assistant", text: "旧分享" },
      ],
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const page = await app.inject(created.json().share.url);
  assert.match(page.body, /src="\/share\/agent-logos\/codex\.png"[^>]*>.*>Codex<\/span>/);
  assert.match(page.body, /&lt;自定义 Agent&gt;/);
  assert.match(page.body, /<h2>助手<\/h2>/);
  assert.doesNotMatch(page.body, /<自定义 Agent>|unknown\.png/);
  const logo = await app.inject("/share/agent-logos/codex.png");
  assert.equal(logo.statusCode, 200);
  assert.equal(logo.headers["content-type"], "image/png");
  assert.deepEqual(logo.rawPayload.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal((await app.inject("/share/agent-logos/unknown.png")).statusCode, 404);
});

test("public shares render saved Markdown as formatted text with safe links", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  const text = [
    "## 验收结果",
    "",
    "1. **修复回归。** 检查 `result`，并打开 [记录](https://example.test/report)。",
    "2. **【已遮盖】** [评审原文](【含敏感参数的链接】",
    "",
    "| 文件 | 结果 |",
    "| --- | --- |",
    "| README | 通过 |",
    "",
    "```ts",
    "const comparison = a < b;",
    "```",
    "",
    "![图示](https://example.test/image.png) · [本地文件](file:///example.md)",
    "",
    "<span>原始 HTML</span>",
  ].join("\n");
  const published = await app.inject({
    method: "POST",
    url: "/v1/shares",
    headers: owner,
    payload: {
      ...draft(),
      messages: [
        { role: "assistant", text },
        { role: "user", text: "请复核。\n保留换行。" },
      ],
    },
  });
  assert.equal(published.statusCode, 201, published.body);
  const page = await app.inject(published.json().share.url);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<h2>验收结果<\/h2>/);
  assert.match(page.body, /<ol>\s*<li><strong>修复回归。<\/strong> 检查 <code>result<\/code>/);
  assert.match(page.body, /<strong><mark class="share-mask">【已遮盖】<\/mark><\/strong>/);
  assert.match(page.body, /评审原文 【含敏感参数的链接】/);
  assert.match(
    page.body,
    /<a href="https:\/\/example\.test\/report" rel="nofollow noreferrer">记录<\/a>/,
  );
  assert.match(page.body, /class="markdown-table-scroll"[^>]*><table>[\s\S]*<td>通过<\/td>/);
  assert.match(
    page.body,
    /<span class="markdown-code-language"><svg[^>]*>.*<\/svg>TypeScript<\/span>/,
  );
  assert.match(
    page.body,
    /<pre><code class="language-ts"><span style="color:var\(--code-keyword, #[\da-f]+\)">const<\/span> comparison = a &lt; b;/,
  );
  assert.match(page.body, /图示 · 本地文件/);
  assert.match(page.body, /&lt;span&gt;原始 HTML&lt;\/span&gt;/);
  assert.match(page.body, /请复核。<br\s*\/?>保留换行。/);
  assert.doesNotMatch(page.body, /\]\(【含敏感参数的链接】|image\.png|href="file:|<span>原始 HTML/);
});

test("a 5 MiB snapshot can be uploaded in relay-sized parts, and larger snapshots are rejected", async (t) => {
  const app = await createApp({ database: ":memory:" });
  const upload = createShareUpload();
  t.after(async () => {
    upload.reset();
    await app.close();
  });
  const content: ShareContent = { title: "容量测试", messages: [] };
  for (let i = 0; i < 60; i++) content.messages.push({ role: "user", text: "界🙂".repeat(10_000) });
  const bytesLeft = shareLimits.bytes - Buffer.byteLength(JSON.stringify(content));
  const row = { role: "assistant" as const, text: "a", agent: { name: "Codex", logo: "codex" } };
  const rowOverhead = Buffer.byteLength(JSON.stringify(row));
  const extraRows = Math.ceil(bytesLeft / (shareLimits.message + rowOverhead));
  let remaining = bytesLeft;
  for (let i = extraRows; i > 0; i--) {
    const size = Math.floor(remaining / i) - rowOverhead;
    content.messages.push({ ...row, text: "a".repeat(size) });
    remaining -= size + rowOverhead;
  }
  assert.equal(Buffer.byteLength(JSON.stringify(content)), 5 * 1024 * 1024);
  assert.equal(shareContentError(content), "");

  const payload: ShareCreate = { ...content, lifetime: 3600, requestId: randomUUID() };
  const post = (body: ShareCreate, headers = owner) =>
    app.inject({ method: "POST", url: "/v1/shares", headers, payload: body });
  let parts = 0;
  const call: ShareCall = async <T>(method: string, args = {}) => {
    assert.equal(method, "share_create_part");
    assert.ok((Buffer.byteLength(JSON.stringify(args)) * 4) / 3 < 1024 * 1024 - 256);
    parts++;
    const assembled = upload.accept(args);
    if (!assembled) return null as T;
    assert.deepEqual(assembled, payload);
    const response = await post(assembled);
    assert.equal(response.statusCode, 201, response.body);
    return response.json<T>();
  };
  const { share } = await publishPairedShare(call, payload);
  assert.ok(parts > 1);
  const page = await app.inject(share.url);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /src="\/share\/agent-logos\/codex\.png"[^>]*>.*>Codex<\/span>/);
  assert.equal((await post(payload, { authorization: "" })).statusCode, 401);
  assert.throws(
    () => upload.accept({ requestId: payload.requestId, index: 1, chunk: "missing first part" }),
    /分享传输已中断/,
  );

  content.messages.at(-1)!.text += "a";
  assert.match(shareContentError(content), /5 MB/);
  assert.equal((await post({ ...payload, requestId: randomUUID() })).statusCode, 400);
  content.messages.at(-1)!.text += "a".repeat(1024);
  assert.equal((await post({ ...payload, requestId: randomUUID() })).statusCode, 413);
});

test("only the locally processed text is persisted and rendered, and expired snapshots are deleted", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const temp = await mkdtemp(join(tmpdir(), "lumo-share-"));
  const path = join(temp, "test.sqlite");
  const app = await createApp({ database: path, admin });
  const store = new DatabaseSync(path);
  t.after(async () => {
    store.close();
    await app.close();
    await rm(temp, { force: true, recursive: true });
  });

  const raw = "邮箱 ada@example.test\n项目代号 非公开名称\n<script>alert(1)</script>";
  const redacted = redactShareText(raw);
  const start = redacted.indexOf("非公开名称");
  const payload = draft(editShareSelection(redacted, start, start + "非公开名称".length, "mask"));
  const create = () => app.inject({ method: "POST", url: "/v1/shares", headers: owner, payload });
  const response = await create();
  assert.equal(response.statusCode, 201, response.body);
  const { share } = response.json();
  assert.equal((await create()).json().share.id, share.id);

  const row = store.prepare("SELECT owner,content FROM conversation_shares").get()!;
  assert.notEqual(row.owner, owner.authorization.slice(7));
  assert.equal(String(row.content).includes("非公开名称"), false);
  assert.equal(String(row.content).includes("ada@example.test"), false);

  const page = await app.inject(share.url);
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers["cache-control"], "no-store");
  assert.match(String(page.headers["content-security-policy"]), /default-src 'none'/);
  assert.match(page.body, /【邮箱】<br\s*\/?>项目代号 <mark class="share-mask">【已遮盖】<\/mark>/);
  assert.ok(page.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!page.body.includes("<script>"));
  assert.ok(!page.body.includes("非公开名称"));
  const head = await app.inject({ method: "HEAD", url: share.url });
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, "");
  assert.equal(head.headers["content-type"], page.headers["content-type"]);
  assert.equal(head.headers["cache-control"], "no-store");
  assert.equal(head.headers["content-length"], undefined);
  assert.equal((await app.inject({ url: "/v1/shares", headers: other })).json().shares.length, 0);
  assert.equal(
    (await app.inject({ method: "DELETE", url: `/v1/shares/${share.id}`, headers: other }))
      .statusCode,
    404,
  );

  store
    .prepare("UPDATE conversation_shares SET expires=? WHERE id=?")
    .run(Date.now() - 1, share.id);
  const expired = await app.inject(share.url);
  assert.equal(expired.statusCode, 404);
  assert.equal((await app.inject({ method: "HEAD", url: share.url })).statusCode, 404);
  assert.match(expired.body, /<p class="status">404<\/p>/);
  assert.equal((await app.inject({ url: "/v1/shares", headers: owner })).json().shares.length, 0);
  t.mock.timers.tick(15000);
  assert.equal(store.prepare("SELECT count(*) as n FROM conversation_shares").get()!.n, 0);

  const statsUrl = "/v1/admin/analytics/shares";
  assert.equal((await app.inject(statsUrl)).statusCode, 401);
  const auth = await app.inject({
    method: "POST",
    url: "/v1/auth/admin/login",
    headers: { "x-lumo-client": "web" },
    payload: admin,
  });
  const stats = await app.inject({
    url: statsUrl,
    cookies: { lumo_session: auth.cookies[0].value },
  });
  assert.equal(stats.statusCode, 200, stats.body);
  assert.deepEqual(stats.json().current, { stored: 0, open: 0, bytes: 0 });
  assert.deepEqual(
    Object.fromEntries(stats.json().daily.map(({ metric, value }) => [metric, value])),
    {
      created: 1,
      expired: 1,
      published_bytes: Buffer.byteLength(
        JSON.stringify({ title: payload.title, messages: payload.messages }),
      ),
      viewed: 1,
    },
  );
  assert.equal((await create()).statusCode, 409);
});

test("a long share yields to a concurrent close and stops serving the transcript", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  let closeShare: Promise<number> | undefined;
  app.addHook("preHandler", async (request) => {
    if (request.method !== "GET" || !request.url.startsWith("/share/")) return;
    const id = request.url.slice("/share/".length);
    closeShare = new Promise((resolve, reject) => {
      setImmediate(() => {
        app
          .inject({
            method: "PATCH",
            url: `/v1/shares/${id}`,
            headers: owner,
            payload: { closed: true },
          })
          .then(({ statusCode }) => resolve(statusCode), reject);
      });
    });
  });
  const created = await app.inject({
    method: "POST",
    url: "/v1/shares",
    headers: owner,
    payload: {
      ...draft(),
      messages: Array.from({ length: 60 }, (_, index) => ({
        role: "assistant",
        text: `## Long transcript section ${index}\n\n` + "- Detailed test results.\n".repeat(800),
      })),
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  const response = await app.inject(created.json().share.url);
  assert.equal(await closeShare, 200);
  assert.equal(response.statusCode, 404);
  assert.doesNotMatch(response.body, /Long transcript section/);
});

test("closing, reopening, changing expiry and deleting are scoped to the sharing device", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  const payload = draft();
  const post = (body: object = payload) =>
    app.inject({ method: "POST", url: "/v1/shares", headers: owner, payload: body });
  assert.equal((await app.inject({ method: "POST", url: "/v1/shares", payload })).statusCode, 401);
  assert.equal(
    (
      await post({
        ...payload,
        messages: [{ ...payload.messages[0], original: "private" }],
      })
    ).statusCode,
    400,
  );
  assert.equal((await post({ ...payload, lifetime: 999999999 })).statusCode, 400);
  const { share } = (await post()).json();
  const url = `/v1/shares/${share.id}`;
  const patch = (payload: object, headers = owner) =>
    app.inject({ method: "PATCH", url, headers, payload });
  assert.equal((await patch({ closed: true }, other)).statusCode, 404);
  assert.equal((await patch({ closed: true })).json().share.closed, true);
  assert.equal((await app.inject(share.url)).statusCode, 404);
  const opened = (await patch({ closed: false, lifetime: 86400 })).json().share;
  assert.equal(opened.closed, false);
  assert.ok(opened.expiresAt >= share.createdAt + 86400000);
  assert.equal((await app.inject(share.url)).statusCode, 200);
  assert.equal((await app.inject({ method: "DELETE", url, headers: owner })).statusCode, 204);
  assert.equal((await app.inject(share.url)).statusCode, 404);
  assert.equal((await post()).statusCode, 409);
});

test("owners can create and adjust an absolute expiry within the supported window", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  const { lifetime, ...body } = draft();
  const expiresAt = Date.now() + 36 * 3600_000;
  const post = (payload: object) =>
    app.inject({ method: "POST", url: "/v1/shares", headers: owner, payload });

  assert.equal((await post({ ...body, lifetime, expiresAt })).statusCode, 400);
  assert.equal((await post({ ...body, expiresAt: Date.now() - 1 })).statusCode, 400);
  const response = await post({ ...body, expiresAt });
  assert.equal(response.statusCode, 201, response.body);
  const { share } = response.json();
  assert.equal(share.expiresAt, expiresAt);
  const next = expiresAt + 23 * 60000;
  const url = `/v1/shares/${share.id}`;
  const patch = (payload: object, headers = owner) =>
    app.inject({ method: "PATCH", url, headers, payload });
  assert.equal((await patch({ expiresAt: next }, other)).statusCode, 404);
  assert.equal((await patch({ expiresAt: next, lifetime })).statusCode, 400);
  assert.equal((await patch({ expiresAt: Date.now() + 31 * 86400_000 })).statusCode, 400);
  assert.equal((await patch({ expiresAt: next })).json().share.expiresAt, next);
  assert.equal((await app.inject({ method: "DELETE", url, headers: owner })).statusCode, 204);
  assert.equal((await app.inject(share.url)).statusCode, 404);
});

test("device creation quota survives deletion and source address changes", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  for (let i = 0; i < 10; i++) {
    const created = await app.inject({
      method: "POST",
      url: "/v1/shares",
      headers: owner,
      payload: draft(),
      remoteAddress: `198.51.100.${i + 1}`,
    });
    assert.equal(created.statusCode, 201, created.body);
    const { share } = created.json();
    assert.equal(
      (await app.inject({ method: "DELETE", url: `/v1/shares/${share.id}`, headers: owner }))
        .statusCode,
      204,
    );
  }
  const limited = await app.inject({
    method: "POST",
    url: "/v1/shares",
    headers: owner,
    payload: draft(),
    remoteAddress: "203.0.113.3",
  });
  assert.equal(limited.statusCode, 429);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/v1/shares",
        headers: other,
        payload: draft(),
        remoteAddress: "203.0.113.3",
      })
    ).statusCode,
    201,
  );
});

test("share request limits aggregate IPv6 addresses within the same subnet", async (t) => {
  const app = await createApp({ database: ":memory:" });
  t.after(() => app.close());
  const create = (remoteAddress: string) =>
    app.inject({
      method: "POST",
      url: "/v1/shares",
      remoteAddress,
      headers: {
        authorization: `Bearer ${randomUUID().replaceAll("-", "").repeat(2)}`,
      },
      payload: draft(),
    });
  for (let i = 1; i <= 12; i++)
    assert.equal((await create(`2001:db8:1234:abcd::${i}`)).statusCode, 201);
  assert.equal((await create("2001:db8:1234:abcd::beef")).statusCode, 429);
  assert.equal((await create("2001:db8:1234:abce::beef")).statusCode, 201);
});

test("redaction removes credential values, personal data and private URLs before manual selection", () => {
  const originals = [
    "person@example.test",
    "13800138000",
    "/Users/someone/.config",
    "secret-cookie",
    "another-cookie",
    "secret-bearer",
    "abcdefgh123456",
    "server=localhost",
  ];
  const text = [
    originals[0],
    originals[1],
    originals[2],
    `Cookie: one=${originals[3]}; two=${originals[4]}`,
    `Authorization: Bearer ${originals[5]}`,
    `API_KEY="${originals[6]}"`,
    `lumo://pair?${originals[7]}`,
  ].join("\n");
  const prepared = redactShareText(text);
  for (const original of originals) assert.ok(!prepared.includes(original), original);
  assert.equal(editShareSelection("甲隐藏乙", 1, 3, "keep"), "隐藏");
  assert.equal(editShareSelection("甲隐藏乙", 1, 3, "mask"), "甲【已遮盖】乙");
});
