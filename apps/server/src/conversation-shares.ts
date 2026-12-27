import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { agentLogoFile } from "@lumo/protocol/agent-brand";
import {
  shareExpiryError,
  shareLifetimeOptions,
  shareLimits,
  shareRequestBytes,
  validateShareContent,
  type ShareContent,
  type ShareCreate,
  type ShareLifetime,
  type ShareRecord,
} from "@lumo/protocol/conversation-share";
import { sharePage, shareAsset } from "./share-page.ts";

const dayMs = 86400000;
const publicId = /^[A-Za-z0-9_-]{32}$/;
const ownerToken = /^Bearer ([a-f0-9]{64})$/;
const sharePath = "/v1/shares";
const limit = {
  storedPerDevice: 20,
  createdPerDevice: 10,
  createdPerNetwork: 30,
  createdGlobal: 1000,
  storedGlobal: 2000,
  bytesGlobal: 128 * 1024 * 1024,
};
const fail = (message: string, statusCode: number) =>
  Object.assign(new Error(message), { statusCode });
const unknown = () => fail("找不到该分享", 404);
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const lifetimes = { type: "integer", enum: shareLifetimeOptions.map((item) => item.seconds) };
const expiresAt = { type: "integer", minimum: 1 };
const createSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "messages", "requestId"],
  oneOf: [{ required: ["lifetime"] }, { required: ["expiresAt"] }],
  properties: {
    title: { type: "string", minLength: 1, maxLength: shareLimits.title },
    lifetime: lifetimes,
    expiresAt,
    requestId: {
      type: "string",
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    },
    messages: {
      type: "array",
      minItems: 1,
      maxItems: shareLimits.messages,
      items: {
        type: "object",
        required: ["role", "text"],
        additionalProperties: false,
        properties: {
          role: { type: "string", enum: ["user", "assistant", "system"] },
          text: { type: "string", minLength: 1, maxLength: shareLimits.message },
          agent: {
            type: "object",
            required: ["name"],
            additionalProperties: false,
            properties: {
              name: { type: "string", minLength: 1, maxLength: shareLimits.agentName },
              logo: { type: "string", pattern: "^[a-z]+$", maxLength: 24 },
            },
          },
        },
      },
    },
  },
};
const updateSchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  not: { required: ["lifetime", "expiresAt"] },
  properties: { closed: { type: "boolean" }, lifetime: lifetimes, expiresAt },
};
type ShareRow = {
  id: string;
  title: string;
  created: number;
  expires: number;
  closed: number;
  message_count: number;
};
type ShareEdit = { closed?: boolean; lifetime?: ShareLifetime; expiresAt?: number };

function checkedExpiry(expiresAt: number, time: number) {
  const error = shareExpiryError(expiresAt, time);
  if (error) throw fail(error, 400);
  return expiresAt;
}
type Metric =
  | "created"
  | "viewed"
  | "closed"
  | "reopened"
  | "deleted"
  | "expired"
  | "limited"
  | "published_bytes";

function networkOf(request: FastifyRequest) {
  const ip = request.ip.toLowerCase().replace(/^::ffff:(?=\d)/, "");
  if (isIP(ip) !== 6) return ip;
  const [left, right] = ip.split("::");
  const leading = left ? left.split(":") : [];
  const trailing = right ? right.split(":") : [];
  const parts =
    right === undefined
      ? leading
      : [...leading, ...Array(8 - leading.length - trailing.length).fill("0"), ...trailing];
  return parts
    .slice(0, 4)
    .map((part) => Number.parseInt(part, 16).toString(16))
    .join(":");
}

function owner(request: FastifyRequest) {
  const value = ownerToken.exec(request.headers.authorization || "")?.[1];
  if (!value) throw fail("需要有效的分享设备凭据", 401);
  return createHash("sha256").update(value).digest("hex");
}

const fields = "id,title,created,expires,closed,message_count";

export function registerConversationShares(
  app: FastifyInstance,
  db: DatabaseSync,
  secret: string,
  requireAdmin: (request: FastifyRequest) => unknown,
) {
  const addDaily = db.prepare(`INSERT INTO share_daily(day,metric,value) VALUES(?,?,?)
    ON CONFLICT(day,metric) DO UPDATE SET value=value+excluded.value`);
  const pending = new Map<string, Map<Metric, number>>();
  function buffer(time: number, metric: Metric) {
    const key = day(time);
    const counts = pending.get(key) ?? new Map<Metric, number>();
    counts.set(metric, (counts.get(metric) ?? 0) + 1);
    pending.set(key, counts);
  }

  function write<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const expired = db.prepare("DELETE FROM conversation_shares WHERE expires<=?");
  function removeExpired(time: number) {
    const count = Number(expired.run(time).changes);
    if (count) addDaily.run(day(time), "expired", count);
  }

  function maintain(time: number) {
    write(() => {
      removeExpired(time);
      db.prepare("DELETE FROM share_receipts WHERE created<=?").run(time - dayMs);
      db.prepare("DELETE FROM share_daily WHERE day<?").run(day(time - 400 * dayMs));
      for (const [date, counts] of pending)
        for (const [metric, value] of counts) addDaily.run(date, metric, value);
    });
    pending.clear();
  }

  maintain(Date.now());
  const timer = setInterval(() => {
    try {
      maintain(Date.now());
    } catch {
      app.log.warn("share maintenance temporarily unavailable");
    }
  }, 15000);
  timer.unref();
  app.addHook("preClose", async () => {
    clearInterval(timer);
    maintain(Date.now());
  });

  function entry(row: ShareRow): ShareRecord {
    return {
      id: row.id,
      url: `/share/${row.id}`,
      title: row.title,
      createdAt: row.created,
      expiresAt: row.expires,
      closed: !!row.closed,
      messages: row.message_count,
    };
  }

  const rate = (max: number, timeWindow = "1 minute") => ({
    max,
    timeWindow,
    keyGenerator: networkOf,
    onExceeded: () => buffer(Date.now(), "limited"),
  });
  const own = db.prepare(
    `SELECT ${fields} FROM conversation_shares WHERE id=? AND owner=? AND expires>?`,
  );
  const mine = db.prepare(
    `SELECT ${fields} FROM conversation_shares WHERE owner=? AND expires>? ORDER BY created DESC`,
  );
  const totalStored = db.prepare(
    "SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM conversation_shares",
  );
  const totalCreated = db.prepare("SELECT count(*) AS n FROM share_receipts WHERE created>?");
  const deviceCreated = db.prepare(
    "SELECT count(*) AS n FROM share_receipts WHERE owner=? AND created>?",
  );
  const networkCreated = db.prepare(
    "SELECT count(*) AS n FROM share_receipts WHERE network=? AND created>?",
  );
  const receipt = db.prepare(
    "SELECT 1 FROM share_receipts WHERE owner=? AND request_id=? AND created>?",
  );
  const insert = db.prepare(`INSERT INTO conversation_shares
    (id,owner,request_id,title,content,bytes,message_count,created,expires) VALUES(?,?,?,?,?,?,?,?,?)`);
  const saveReceipt = db.prepare(
    "INSERT OR REPLACE INTO share_receipts(owner,request_id,network,created) VALUES(?,?,?,?)",
  );

  app.get(sharePath, { config: { rateLimit: rate(60) } }, async (request) => ({
    shares: (mine.all(owner(request), Date.now()) as ShareRow[]).map(entry),
  }));

  app.post<{ Body: ShareCreate }>(
    sharePath,
    {
      bodyLimit: shareRequestBytes,
      config: { rateLimit: rate(12) },
      onRequest: async (request) => {
        owner(request);
      },
      schema: { body: createSchema },
    },
    async (request, reply) => {
      const device = owner(request);
      const { messages, lifetime, expiresAt, requestId } = request.body;
      const { error, title, bytes } = validateShareContent(request.body);
      if (error) throw fail(error, 400);
      const time = Date.now();
      const network = createHmac("sha256", secret)
        .update("share-limit:")
        .update(networkOf(request))
        .digest("hex");
      try {
        const result = write(() => {
          removeExpired(time);
          const same = db
            .prepare(`SELECT ${fields} FROM conversation_shares WHERE owner=? AND request_id=?`)
            .get(device, requestId) as ShareRow | undefined;
          if (same) return { row: same, created: false };
          if (receipt.get(device, requestId, time - dayMs))
            throw fail("这次分享请求对应的链接已失效，请重新生成。", 409);
          const stored = totalStored.get()!;
          if (
            Number(totalCreated.get(time - dayMs)!.n) >= limit.createdGlobal ||
            Number(stored.n) >= limit.storedGlobal ||
            Number(stored.bytes) + bytes > limit.bytesGlobal
          )
            throw fail("分享服务暂时达到容量上限，请稍后重试。", 503);
          if (
            Number(deviceCreated.get(device, time - dayMs)!.n) >= limit.createdPerDevice ||
            Number(networkCreated.get(network, time - dayMs)!.n) >= limit.createdPerNetwork
          )
            throw fail("近 24 小时创建次数已达上限，请稍后重试。", 429);
          if (mine.all(device, time).length >= limit.storedPerDevice)
            throw fail("当前设备已保存 20 条分享，请删除部分分享后重试。", 429);
          const id = randomBytes(24).toString("base64url");
          const expires =
            expiresAt === undefined ? time + lifetime * 1000 : checkedExpiry(expiresAt, time);
          insert.run(
            id,
            device,
            requestId,
            title,
            JSON.stringify(messages),
            bytes,
            messages.length,
            time,
            expires,
          );
          saveReceipt.run(device, requestId, network, time);
          addDaily.run(day(time), "created", 1);
          addDaily.run(day(time), "published_bytes", bytes);
          return {
            row: {
              id,
              title,
              created: time,
              expires,
              closed: 0,
              message_count: messages.length,
            },
            created: true,
          };
        });
        return reply.code(result.created ? 201 : 200).send({ share: entry(result.row) });
      } catch (error) {
        if ([429, 503].includes(error.statusCode)) buffer(time, "limited");
        throw error;
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: ShareEdit }>(
    `${sharePath}/:id`,
    {
      config: { rateLimit: rate(60) },
      schema: { body: updateSchema },
    },
    async (request) => {
      const { id } = request.params;
      const device = owner(request);
      if (!publicId.test(id)) throw unknown();
      const time = Date.now();
      return write(() => {
        const row = own.get(id, device, time) as ShareRow | undefined;
        if (!row) throw unknown();
        const { lifetime, closed, expiresAt } = request.body;
        const nextClosed = closed === undefined ? row.closed : Number(closed);
        const expires =
          expiresAt !== undefined
            ? checkedExpiry(expiresAt, time)
            : lifetime === undefined
              ? row.expires
              : time + lifetime * 1000;
        db.prepare("UPDATE conversation_shares SET closed=?,expires=? WHERE id=?").run(
          nextClosed,
          expires,
          id,
        );
        if (nextClosed !== row.closed)
          addDaily.run(day(time), nextClosed ? "closed" : "reopened", 1);
        return { share: entry({ ...row, closed: nextClosed, expires }) };
      });
    },
  );

  app.delete<{ Params: { id: string } }>(
    `${sharePath}/:id`,
    {
      config: { rateLimit: rate(60) },
    },
    async (request, reply) => {
      const { id } = request.params;
      const device = owner(request);
      if (!publicId.test(id)) throw unknown();
      const time = Date.now();
      write(() => {
        if (
          !db
            .prepare("DELETE FROM conversation_shares WHERE id=? AND owner=? AND expires>?")
            .run(id, device, time).changes
        )
          throw unknown();
        addDaily.run(day(time), "deleted", 1);
      });
      return reply.code(204).send();
    },
  );

  const visible = "FROM conversation_shares WHERE id=? AND closed=0 AND expires>?";
  const view = db.prepare(`SELECT title,content,expires ${visible}`);
  const readExpires = db.prepare(`SELECT expires ${visible}`);
  async function page(
    reply: FastifyReply,
    share?: ShareContent & { expiresAt: number },
    status = 404,
    readExpiry?: () => number | undefined,
  ) {
    const nonce = randomBytes(18).toString("base64");
    const pagePolicy =
      "default-src 'none'; img-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'nonce-" +
      nonce +
      "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    const rendered =
      reply.request.method === "HEAD"
        ? undefined
        : await sharePage(share, nonce, reply.request.headers["accept-language"], readExpiry);
    if (share && !rendered?.visible) status = 404;
    if (rendered?.visible) buffer(Date.now(), "viewed");
    return reply
      .code(status)
      .type("text/html; charset=utf-8")
      .header("Content-Security-Policy", pagePolicy)
      .header("X-Robots-Tag", "noindex, nofollow, noarchive")
      .send(rendered?.body);
  }
  app.get<{ Params: { file: string } }>("/share/assets/:file", async ({ params }, reply) => {
    const asset = shareAsset(params.file);
    if (!asset) return page(reply);
    return reply.type(asset.type).send(await readFile(asset.url));
  });
  app.get<{ Params: { logo: string } }>(
    "/share/agent-logos/:logo.png",
    async ({ params }, reply) => {
      const file = agentLogoFile(params.logo);
      if (!file) return page(reply);
      const logo = await readFile(
        new URL(`../../desktop/public/agent-logos/${file}`, import.meta.url),
      );
      return reply.type("image/png").send(logo);
    },
  );
  app.head<{ Params: { id: string } }>(
    "/share/:id",
    { config: { rateLimit: rate(120) } },
    async ({ params }, reply) => {
      const found = publicId.test(params.id) && readExpires.get(params.id, Date.now());
      return page(reply, undefined, found ? 200 : 404);
    },
  );
  app.get<{ Params: { id: string } }>(
    "/share/:id",
    {
      exposeHeadRoute: false,
      config: { rateLimit: rate(120) },
    },
    async (request, reply) => {
      const time = Date.now();
      const row = publicId.test(request.params.id) && view.get(request.params.id, time);
      if (!row) return page(reply);
      return page(
        reply,
        {
          title: String(row.title),
          messages: JSON.parse(String(row.content)) as ShareContent["messages"],
          expiresAt: Number(row.expires),
        },
        200,
        () => {
          const current = readExpires.get(request.params.id, Date.now());
          return current ? Number(current.expires) : undefined;
        },
      );
    },
  );
  app.get("/share/*", { config: { rateLimit: rate(120) } }, async (_request, reply) => page(reply));
  app.get("/share", { config: { rateLimit: rate(120) } }, async (_request, reply) => page(reply));

  app.get<{ Querystring: { days?: string } }>("/v1/admin/analytics/shares", async (request) => {
    requireAdmin(request);
    const time = Date.now();
    const days = Math.min(365, Math.max(1, Math.floor(Number(request.query.days) || 30)));
    const since = day(time - (days - 1) * dayMs);
    maintain(time);
    const stored = totalStored.get()!;
    return {
      since,
      days,
      current: {
        stored: Number(stored.n),
        open: Number(
          db.prepare("SELECT count(*) AS n FROM conversation_shares WHERE closed=0").get()!.n,
        ),
        bytes: Number(stored.bytes),
      },
      daily: db
        .prepare("SELECT day,metric,value FROM share_daily WHERE day>=? ORDER BY day,metric")
        .all(since),
    };
  });
}
