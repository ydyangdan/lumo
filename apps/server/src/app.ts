import { pluginPermissions, verifyPluginArchive } from "./plugin-package.ts";
import { registerRelay } from "./relay.ts";
import { LocalRelayRouter, RedisRelayRouter } from "./relay-router.ts";
import Fastify, { LogController } from "fastify";
import type { FastifyError, FastifyServerOptions, FastifyRequest } from "fastify";

import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { randomBytes, createHash, scrypt, timingSafeEqual, createHmac } from "node:crypto";
import { promisify } from "node:util";
import semver from "semver";
import { database } from "./database.ts";
import { isRetiredPlugin } from "./retired-plugins.ts";
import {
  addClientVersion,
  addRegister,
  clientVersionDistribution,
  estimate,
  mergeRegisters,
} from "./analytics.ts";
import { addPluginUsage, pluginAnalytics, pluginUsageSchema } from "./plugin-analytics.ts";
import { registerRecommendations } from "./recommendations.ts";
import { registerSponsors } from "./sponsors.ts";
import { registerSponsorAnalytics } from "./sponsor-analytics.ts";
import { registerFeedback } from "./feedback.ts";
import { registerClientUpdates } from "./client-updates.ts";
import { registerDownloadRedirects } from "./downloads.ts";
import { registerGitHubStars } from "./github-stars.ts";
import { proxyTrust } from "./proxy-trust.ts";
import { registerConversationShares } from "./conversation-shares.ts";

interface RequestData {
  Body: Record<string, any>;
  Querystring: Record<string, string>;
  Params: Record<string, string>;
}

export interface AppOptions {
  logger?: FastifyServerOptions["logger"];
  database?: string;
  secret?: string;
  production?: boolean;
  origins?: string[];
  registry?: string;
  fetch?: typeof fetch;
  relayRedisUrl?: string;
  relayPrefix?: string;
  relayRouter?: LocalRelayRouter | RedisRelayRouter;
  trustedProxyIps?: string | string[];
  downloadDirectory?: string;
  admin?: { email: string; password: string };
  allowTestRegistry?: boolean;
}

const hash = (text) => createHash("sha256").update(text).digest("hex");
const token = (bytes = 32) => randomBytes(bytes).toString("base64url");
const now = () => Date.now();
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const derivePassword = promisify(scrypt) as (
  password: string,
  salt: string,
  keylen: number,
) => Promise<Buffer>;
async function passwordHash(password) {
  const salt = token(16);
  const key = await derivePassword(password, salt, 64);
  return `${salt}:${key.toString("hex")}`;
}
async function checkPassword(password, encoded) {
  const [salt, data] = encoded.split(":");
  const actual = await derivePassword(password, salt, 64);
  const expected = Buffer.from(data, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function text(value, min, max, label) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max)
    throw fail(`${label}格式不正确`);
  return value.trim();
}
async function registryMetadata(response) {
  const limit = 256 * 1024,
    pieces = [];
  let size = 0;
  for await (const piece of response.body) {
    size += piece.length;
    if (size > limit) throw fail("npm 包元数据超过 256 KB");
    pieces.push(piece);
  }
  try {
    const value = JSON.parse(Buffer.concat(pieces).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw fail("npm 包元数据不是有效 JSON");
  }
}
const packagePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role });
const authSchema = {
  body: {
    type: "object",
    required: ["email", "password"],
    additionalProperties: false,
    properties: {
      email: { type: "string", maxLength: 200 },
      password: { type: "string", minLength: 10, maxLength: 128 },
      name: { type: "string", maxLength: 50 },
    },
  },
};
export async function createApp(options: AppOptions = {}) {
  // Enable exactly one trusted proxy hop only in the loopback-bound deployment.
  // Nginx overwrites X-Forwarded-For; direct/default installations trust no headers.
  const app = Fastify({
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    logger: options.logger ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 128 * 1024,
    trustProxy: proxyTrust(options.trustedProxyIps ?? process.env.LUMO_TRUSTED_PROXY_IPS ?? ""),
  });
  const db = database(options.database ?? process.env.LUMO_SERVER_DB ?? ".data/lumo.sqlite");
  const secret =
    options.secret ??
    process.env.LUMO_SERVER_SECRET ??
    (() => {
      const saved = db.prepare("SELECT value FROM meta WHERE key=?").get("secret");
      if (saved) return saved.value as string;
      const value = token();
      db.prepare("INSERT INTO meta VALUES(?,?)").run("secret", value);
      return value;
    })();
  const production = options.production ?? process.env.NODE_ENV === "production";
  const origins =
    options.origins ??
    (
      process.env.LUMO_WEB_ORIGINS ??
      "http://127.0.0.1:1420,http://127.0.0.1:1430,http://127.0.0.1:1431,http://localhost:8081"
    ).split(",");
  const registry = options.registry ?? "https://registry.npmjs.org";
  const fetcher = options.fetch ?? fetch;
  const redisUrl = options.relayRedisUrl ?? process.env.LUMO_RELAY_REDIS_URL;
  const router =
    options.relayRouter ??
    (redisUrl
      ? await RedisRelayRouter.connect(redisUrl, options.relayPrefix)
      : new LocalRelayRouter());
  await app.register(cors, {
    origin: origins,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: 180, timeWindow: "1 minute" });
  await app.register(websocket, {
    options: { maxPayload: 1024 * 1024 },
    errorHandler(_error, socket) {
      socket.close(1011, "relay unavailable");
    },
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    reply.header("Referrer-Policy", "no-referrer");
    return payload;
  });
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    reply
      .code(error.statusCode || 500)
      .send({ error: error.statusCode ? error.message : "服务暂时不可用，请稍后重试" });
  });
  function audit(user, action, target) {
    db.prepare("INSERT INTO audit(actor,action,target,created) VALUES(?,?,?,?)").run(
      user.id,
      action,
      target,
      now(),
    );
  }
  function user(request: FastifyRequest, admin = false) {
    const session = request.cookies.lumo_session;
    const record =
      session &&
      db
        .prepare(
          "SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?",
        )
        .get(hash(session), now());
    if (!record) throw fail("请先登录插件管理账户", 401);
    if (admin && record.role !== "admin") throw fail("需要管理员权限", 403);
    return record;
  }
  function mutation(request: FastifyRequest) {
    const origin = request.headers.origin;
    if (origin && !origins.includes(origin)) throw fail("请求来源不被允许", 403);
    if (request.headers["x-lumo-client"] !== "web") throw fail("缺少请求校验标识", 403);
  }
  registerFeedback(app, { db, user, mutation, audit });
  registerGitHubStars(app, fetcher);
  registerClientUpdates(app, { db, user, mutation, audit, production });
  registerDownloadRedirects(
    app,
    options.downloadDirectory ?? process.env.LUMO_DOWNLOAD_DIR ?? "/downloads",
  );
  function login(request, reply, u) {
    if (request.cookies.lumo_session)
      db.prepare("DELETE FROM sessions WHERE hash=?").run(hash(request.cookies.lumo_session));
    const value = token();
    db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(hash(value), u.id, now() + 7 * 86400000);
    reply.setCookie("lumo_session", value, {
      httpOnly: true,
      secure: production,
      sameSite: "lax",
      path: "/",
      maxAge: 7 * 86400,
    });
    return { user: publicUser(u) };
  }
  const bootstrap =
    options.admin ??
    (process.env.LUMO_ADMIN_PASSWORD && {
      email: process.env.LUMO_ADMIN_EMAIL ?? "admin@lumo.local",
      password: process.env.LUMO_ADMIN_PASSWORD,
    });
  if (bootstrap) {
    if (bootstrap.password.length < 12) throw new Error("管理员密码至少需要 12 位");
    const existingAdmin = db
      .prepare("SELECT role FROM users WHERE email=?")
      .get(bootstrap.email.toLowerCase());
    if (existingAdmin && existingAdmin.role !== "admin")
      throw new Error("管理员邮箱已被发布者账户使用，请指定独立的管理员邮箱");
    if (!existingAdmin) {
      const email = bootstrap.email.toLowerCase();
      const password = await passwordHash(bootstrap.password);
      db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?) ON CONFLICT(email) DO NOTHING").run(
        token(16),
        email,
        "管理员",
        password,
        "admin",
        now(),
      );
      if (db.prepare("SELECT role FROM users WHERE email=?").get(email)?.role !== "admin")
        throw new Error("管理员邮箱已被发布者账户使用，请指定独立的管理员邮箱");
    }
  }
  // Existing pairing capabilities remain valid until explicitly revoked.
  db.prepare("UPDATE rooms SET expires=0 WHERE expires<>0").run();
  registerConversationShares(app, db, secret, (request) => user(request, true));
  function sweep() {
    db.prepare("DELETE FROM sessions WHERE expires<?").run(now());
    db.prepare("DELETE FROM rooms WHERE expires>0 AND expires<?").run(now());
    db.prepare("DELETE FROM daily_sketches WHERE day!='all' AND day<?").run(
      new Date(now() - 400 * 86400000).toISOString().slice(0, 10),
    );
    db.prepare("DELETE FROM daily_stats WHERE day<?").run(
      new Date(now() - 400 * 86400000).toISOString().slice(0, 10),
    );
    for (const table of [
      "plugin_daily_stats",
      "plugin_daily_sketches",
      "sponsor_daily_clicks",
      "client_version_sketches",
    ])
      db.prepare(`DELETE FROM ${table} WHERE day<?`).run(
        new Date(now() - 400 * 86400000).toISOString().slice(0, 10),
      );
    db.prepare("DELETE FROM audit WHERE created<?").run(now() - 90 * 86400000);
    db.prepare("DELETE FROM telemetry_receipts WHERE created<?").run(now() - 7 * 86400000);
  }
  sweep();
  const timer = setInterval(sweep, 3600000);
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await router.shutdown();
    db.close();
  });
  app.get<RequestData>("/health", async () => ({ ok: true, version: "0.1.0" }));
  app.post<RequestData>(
    "/v1/auth/register",
    { schema: authSchema, config: { rateLimit: { max: 8, timeWindow: "1 hour" } } },
    async (request, reply) => {
      mutation(request);
      const email = text(request.body.email, 3, 200, "邮箱").toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail("邮箱格式不正确");
      const name = text(request.body.name || email.split("@")[0], 1, 50, "昵称");
      if (db.prepare("SELECT 1 FROM users WHERE email=?").get(email)) throw fail("邮箱已注册", 409);
      const password = await passwordHash(request.body.password);
      const u = { id: token(16), email, name, password, role: "publisher", created: now() };
      const inserted = db
        .prepare("INSERT INTO users VALUES(?,?,?,?,?,?) ON CONFLICT(email) DO NOTHING")
        .run(u.id, u.email, u.name, u.password, u.role, u.created);
      if (!inserted.changes) throw fail("邮箱已注册", 409);
      return login(request, reply, u);
    },
  );
  app.post<RequestData>(
    "/v1/auth/login",
    { schema: authSchema, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      mutation(request);
      const u = db
        .prepare("SELECT * FROM users WHERE email=?")
        .get(request.body.email.trim().toLowerCase());
      if (!u || !(await checkPassword(request.body.password, u.password)))
        throw fail("邮箱或密码不正确", 401);
      return login(request, reply, u);
    },
  );
  app.post<RequestData>(
    "/v1/auth/admin/login",
    { schema: authSchema, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      mutation(request);
      const u = db
        .prepare("SELECT * FROM users WHERE email=?")
        .get(request.body.email.trim().toLowerCase());
      if (!u || !(await checkPassword(request.body.password, u.password)))
        throw fail("邮箱或密码不正确", 401);
      if (u.role !== "admin") throw fail("这个账户没有管理员权限", 403);
      return login(request, reply, u);
    },
  );
  app.get<RequestData>("/v1/auth/me", async (request) => ({ user: publicUser(user(request)) }));
  app.post<RequestData>("/v1/auth/logout", async (request, reply) => {
    mutation(request);
    if (request.cookies.lumo_session)
      db.prepare("DELETE FROM sessions WHERE hash=?").run(hash(request.cookies.lumo_session));
    reply.clearCookie("lumo_session", { path: "/" });
    return { ok: true };
  });
  function publicPlugins(where = "p.status='published' AND r.status='published'", params = []) {
    return db
      .prepare(
        `SELECT p.id,p.package_name AS packageName,p.official,p.status,p.owner,p.updated,r.version,r.manifest,r.icon_data AS iconData,r.tarball,r.integrity,r.notes,r.created AS submittedAt,r.review_notes AS reviewNotes,r.reviewed_at AS reviewedAt,r.status AS releaseStatus,u.name AS author FROM plugins p JOIN releases r ON r.plugin_id=p.id JOIN users u ON u.id=p.owner WHERE ${where} ORDER BY r.created DESC,r.version DESC`,
      )
      .all(...params)
      .map((p) => ({
        ...p,
        id: p.id as string,
        version: p.version as string,
        packageName: p.packageName as string,
        official: !!p.official,
        manifest: JSON.parse(p.manifest as string),
      }));
  }
  function newest(rows) {
    const plugins = new Map();
    for (const release of rows) {
      const previous = plugins.get(release.id);
      if (!previous || semver.gt(release.version, previous.version))
        plugins.set(release.id, release);
    }
    return plugins;
  }
  app.get<RequestData>("/v1/plugins", async (request) => {
    const query = String(request.query.q || "")
      .toLowerCase()
      .slice(0, 100);
    return {
      plugins: [...newest(publicPlugins()).values()].filter((p) =>
        `${p.manifest.name} ${p.manifest.description} ${p.packageName}`
          .toLowerCase()
          .includes(query),
      ),
    };
  });
  app.get<RequestData>("/v1/plugins/:id", async (request) => {
    const versions = publicPlugins("p.status='published' AND r.status='published' AND p.id=?", [
      request.params.id,
    ]).sort((a, b) => semver.rcompare(a.version, b.version));
    if (!versions.length) throw fail("插件不存在", 404);
    return { plugin: versions[0], versions };
  });
  app.post<RequestData>(
    "/v1/plugins/updates",
    {
      schema: {
        body: {
          type: "object",
          required: ["installed"],
          additionalProperties: false,
          properties: {
            installed: {
              type: "array",
              maxItems: 200,
              items: {
                type: "object",
                required: ["id", "version"],
                additionalProperties: false,
                properties: {
                  id: { type: "string", maxLength: 100 },
                  version: { type: "string", maxLength: 50 },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const catalog = newest(publicPlugins());
      return {
        updates: request.body.installed.flatMap((current) => {
          const p = catalog.get(current.id);
          return p && semver.valid(current.version) && semver.gt(p.version, current.version)
            ? [p]
            : [];
        }),
      };
    },
  );
  app.get<RequestData>("/v1/publisher/plugins", async (request) => {
    const u = user(request);
    return { plugins: publicPlugins("p.owner=?", [u.id]) };
  });
  // npm is the distribution source. The package must publish its assigned account
  // ID in package.json.lumo.publisherId, proving control of the package metadata.
  app.post<RequestData>(
    "/v1/publisher/plugins",
    { config: { rateLimit: { max: 15, timeWindow: "1 hour" } } },
    async (request) => {
      mutation(request);
      const u = user(request);
      const packageName = text(request.body?.packageName, 1, 214, "npm 包名");
      const version = text(request.body?.version, 1, 50, "版本");
      if (!packagePattern.test(packageName) || !semver.valid(version))
        throw fail("请输入正确的 npm 包名和具体版本号");
      const response = await fetcher(`${registry}/${encodeURIComponent(packageName)}/${version}`, {
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
      if (!response.ok) throw fail("无法读取 npm 包，请先将这个版本发布到公开的 npm 仓库");
      const meta = await registryMetadata(response);
      if (meta.name !== packageName || meta.version !== version || meta.lumo?.publisherId !== u.id)
        throw fail(
          "npm 包所有权校验失败：请在 package.json 的 lumo.publisherId 填写当前发布者 ID 并发布新版本",
        );
      const manifest = meta.lumo?.manifest;
      if (
        !manifest ||
        manifest.apiVersion !== 1 ||
        !/^[-a-zA-Z0-9.]{3,100}$/.test(manifest.id) ||
        manifest.id === ".." ||
        manifest.version !== version ||
        typeof manifest.name !== "string" ||
        !manifest.name.trim() ||
        manifest.name.length > 80 ||
        typeof manifest.description !== "string" ||
        manifest.description.length > 500
      )
        throw fail("package.json 的 lumo.manifest 无效或版本不一致");

      if (
        !Array.isArray(manifest.permissions) ||
        manifest.permissions.some((p) => !pluginPermissions.includes(p))
      )
        throw fail("包含不支持的插件权限");
      const url = new URL(meta.dist?.tarball || "https://invalid.invalid");
      if (
        !options.allowTestRegistry &&
        (url.origin !== "https://registry.npmjs.org" || url.username || url.password)
      )
        throw fail("安装包地址必须来自 npm 官方仓库");
      if (!/^sha512-[A-Za-z0-9+/=]+$/.test(meta.dist?.integrity || ""))
        throw fail("npm 包需要 SHA-512 integrity");
      const existing = db
        .prepare("SELECT * FROM plugins WHERE id=? OR package_name=?")
        .all(manifest.id, packageName);
      if (
        existing.some(
          (p) => p.owner !== u.id || p.id !== manifest.id || p.package_name !== packageName,
        )
      )
        throw fail("插件 ID 或包名已被其他发布记录占用", 409);
      if (
        db
          .prepare("SELECT 1 FROM releases WHERE plugin_id=? AND version=?")
          .get(manifest.id, version)
      )
        throw fail("该版本已经提交，版本不可覆盖", 409);
      // Verify the manifest and payload before accepting a release. Never run npm scripts.
      const archive = await fetcher(url.toString(), {
        signal: AbortSignal.timeout(30000),
        redirect: "error",
      });
      if (!archive.ok) throw fail("无法下载 npm 安装包");
      const pieces = [];
      let size = 0;
      for await (const piece of archive.body) {
        size += piece.length;
        if (size > 12 * 1024 * 1024) throw fail("插件安装包超过 12 MB");
        pieces.push(piece);
      }
      const bytes = Buffer.concat(pieces);
      if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== meta.dist.integrity)
        throw fail("npm 安装包完整性校验失败");
      const { iconData } = await verifyPluginArchive(bytes, manifest);
      db.exec("BEGIN IMMEDIATE");
      try {
        if (!existing.length)
          db.prepare(
            "INSERT INTO plugins(id,package_name,owner,created,updated) VALUES(?,?,?,?,?)",
          ).run(manifest.id, packageName, u.id, now(), now());
        db.prepare(
          "INSERT INTO releases(plugin_id,version,manifest,tarball,integrity,status,notes,created) VALUES(?,?,?,?,?,?,?,?)",
        ).run(
          manifest.id,
          version,
          JSON.stringify(manifest),
          url.toString(),
          meta.dist.integrity,
          "pending",
          String(request.body.notes || "").slice(0, 2000),
          now(),
        );
        db.prepare("UPDATE releases SET icon_data=? WHERE plugin_id=? AND version=?").run(
          iconData,
          manifest.id,
          version,
        );
        db.prepare("UPDATE plugins SET updated=? WHERE id=?").run(now(), manifest.id);
        audit(u, "submit", `${manifest.id}@${version}`);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return { ok: true, status: "pending" };
    },
  );
  app.get<RequestData>("/v1/admin/plugins", async (request) => {
    user(request, true);
    return { plugins: publicPlugins("1=1") };
  });
  app.post<RequestData>("/v1/admin/plugins/:id/review", async (request) => {
    mutation(request);
    const u = user(request, true);
    const { version, status, notes } = request.body || {};
    if (!["published", "rejected", "withdrawn"].includes(status)) throw fail("审核状态无效");
    if (status === "published" && isRetiredPlugin(request.params.id))
      throw fail("协作办公室已停止提供，不再接受发布");
    if (typeof version !== "string" || !semver.valid(version)) throw fail("版本号无效");
    if (notes !== undefined && (typeof notes !== "string" || notes.length > 2000))
      throw fail("审核说明最多 2000 字");
    if (status === "rejected" && !String(notes || "").trim())
      throw fail("请填写拒绝原因，便于发布者修改后提交新版本");
    const result = db
      .prepare(
        "UPDATE releases SET status=?,review_notes=?,reviewed_at=? WHERE plugin_id=? AND version=?",
      )
      .run(status, String(notes || "").trim(), now(), request.params.id, version);
    if (!result.changes) throw fail("版本不存在", 404);
    const hasPublished = db
      .prepare("SELECT 1 FROM releases WHERE plugin_id=? AND status='published'")
      .get(request.params.id);
    db.prepare("UPDATE plugins SET status=?,updated=? WHERE id=?").run(
      hasPublished ? "published" : status,
      now(),
      request.params.id,
    );
    audit(u, status, `${request.params.id}@${version}`);
    return { ok: true };
  });
  app.post<RequestData>("/v1/admin/plugins/:id/official", async (request) => {
    mutation(request);
    const u = user(request, true);
    if (typeof request.body?.official !== "boolean") throw fail("official 需要是布尔值");
    const result = db
      .prepare("UPDATE plugins SET official=? WHERE id=?")
      .run(request.body.official ? 1 : 0, request.params.id);
    if (!result.changes) throw fail("插件不存在", 404);
    audit(u, "official", request.params.id);
    return { ok: true };
  });
  app.get<RequestData>("/v1/admin/analytics", async (request) => {
    user(request, true);
    const dayCount = Math.min(365, Math.max(1, Math.floor(Number(request.query.days) || 30)));
    const platform = String(request.query.platform || "all");
    if (!["all", "macos", "windows", "linux", "ios", "android"].includes(platform))
      throw fail("平台筛选无效");
    const until = new Date(now()).toISOString().slice(0, 10);
    const startDay = (days: number) =>
      new Date(Date.parse(until) - (days - 1) * 86400000).toISOString().slice(0, 10);
    const since = startDay(dayCount);
    const rows = db
      .prepare(
        "SELECT day,metric,platform,value FROM daily_stats WHERE day>=? AND day<=? ORDER BY day",
      )
      .all(since, until);
    const sketches = db
      .prepare("SELECT day,platform,registers FROM daily_sketches WHERE day>=? AND day<=?")
      .all(startDay(Math.max(dayCount, 30)), until)
      .filter((row) => platform === "all" || row.platform === platform);
    const activeSince = (since: string) =>
      estimate(
        mergeRegisters(sketches.filter((row) => row.day >= since).map((row) => row.registers)),
      );
    const activeInstallations = activeSince(since);
    return {
      activeInstallations,
      clientVersions: clientVersionDistribution(db, since, until, platform, activeInstallations),
      dailyActiveUsers: Array.from({ length: dayCount }, (_, index) => {
        const day = startDay(dayCount - index);
        return {
          day,
          value: estimate(
            mergeRegisters(sketches.filter((row) => row.day === day).map((row) => row.registers)),
          ),
        };
      }),
      estimatedUsers: {
        today: activeSince(until),
        last7Days: activeSince(startDay(7)),
        last30Days: activeSince(startDay(30)),
      },
      lastReportAt:
        Number(
          db.prepare("SELECT value FROM meta WHERE key='telemetry_last_received'").get()?.value,
        ) || null,
      days: platform === "all" ? rows : rows.filter((row) => row.platform === platform),
      platforms: rows,
      range: { since, until, days: dayCount, platform },
      publishers: db.prepare("SELECT count(*) AS n FROM users WHERE role='publisher'").get().n,
      plugins: db.prepare("SELECT count(*) AS n FROM plugins").get().n,
      estimatedInstallations: estimate(
        db.prepare("SELECT registers FROM daily_sketches WHERE day='all' AND platform='all'").get()
          ?.registers,
      ),
      retention: { rawEvents: 0, aggregates: 400, audit: 90 },
      databaseBytes:
        (db.prepare("PRAGMA page_count").get().page_count as number) *
        (db.prepare("PRAGMA page_size").get().page_size as number),
    };
  });
  app.get<RequestData>("/v1/admin/analytics/plugins", async (request) => {
    user(request, true);
    const days = Math.min(365, Math.max(1, Math.floor(Number(request.query.days) || 30)));
    const platform = String(request.query.platform || "all");
    const pluginId = String(request.query.pluginId || "");
    if (!["all", "macos", "windows", "linux", "ios", "android"].includes(platform))
      throw fail("平台筛选无效");
    if (pluginId && !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,159}$/.test(pluginId)) throw fail("插件筛选无效");
    const until = new Date(now()).toISOString().slice(0, 10);
    const since = new Date(Date.parse(until) - (days - 1) * 86400000).toISOString().slice(0, 10);
    return pluginAnalytics(db, since, until, platform, pluginId);
  });
  registerRecommendations(app, { db, user, mutation, audit });
  registerSponsors(app, { db, user, mutation, audit });
  registerSponsorAnalytics(app, { db, user, mutation, secret });
  app.get<RequestData>("/v1/admin/audit", async (request) => {
    user(request, true);
    const total = Number(db.prepare("SELECT COUNT(*) AS total FROM audit").get().total);
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(request.query.pageSize) || 100)));
    const page = Math.min(
      Math.ceil(total / pageSize) || 1,
      Math.max(1, Math.floor(Number(request.query.page) || 1)),
    );
    return {
      page,
      pageSize,
      total,
      entries: db
        .prepare(
          "SELECT a.id,a.action,a.target,a.created,u.name AS actor FROM audit a LEFT JOIN users u ON u.id=a.actor ORDER BY a.id DESC LIMIT ? OFFSET ?",
        )
        .all(pageSize, (page - 1) * pageSize),
    };
  });
  app.post<RequestData>(
    "/v1/telemetry",
    {
      schema: {
        body: {
          type: "object",
          required: ["installationId", "platform", "metrics"],
          additionalProperties: false,
          properties: {
            batchId: { type: "string", pattern: "^[a-zA-Z0-9_-]{20,80}$" },
            installationId: { type: "string", pattern: "^[a-zA-Z0-9_-]{20,80}$" },
            platform: { type: "string", enum: ["macos", "windows", "linux", "ios", "android"] },
            metrics: {
              type: "object",
              additionalProperties: false,
              properties: {
                launch: { type: "integer", minimum: 0, maximum: 1 },
                task_completed: { type: "integer", minimum: 0, maximum: 100 },
                task_failed: { type: "integer", minimum: 0, maximum: 100 },
                feature_task: { type: "integer", minimum: 0, maximum: 100 },
                feature_team: { type: "integer", minimum: 0, maximum: 100 },
                feature_schedule: { type: "integer", minimum: 0, maximum: 100 },
                feature_plugin: { type: "integer", minimum: 0, maximum: 100 },
                feature_knowledge: { type: "integer", minimum: 0, maximum: 100 },
                ...Object.fromEntries(
                  ["codex", "claude", "cursor", "codebuddy", "gemini", "opencode", "other"].map(
                    (agent) => [`agent_${agent}`, { type: "integer", minimum: 0, maximum: 100 }],
                  ),
                ),
                plugins: pluginUsageSchema,
              },
            },
          },
        },
      },
      config: {
        rateLimit: {
          max: 120,
          timeWindow: "1 hour",
          hook: "preHandler",
          keyGenerator: (request: FastifyRequest<RequestData>) =>
            createHmac("sha256", secret)
              .update("telemetry:" + String(request.body?.installationId || request.ip))
              .digest("hex"),
        },
      },
    },
    async (request, reply) => {
      const day = new Date().toISOString().slice(0, 10);
      const { installationId, platform, metrics, batchId } = request.body;
      const pluginRows = metrics.plugins || [];
      if (new Set(pluginRows.map((row) => row.id)).size !== pluginRows.length)
        throw fail("插件统计标识重复");
      const receipt = batchId
        ? createHmac("sha256", secret)
            .update(JSON.stringify([installationId, platform, batchId]))
            .digest("hex")
        : null;
      if (receipt && db.prepare("SELECT 1 FROM telemetry_receipts WHERE hash=?").get(receipt)) {
        reply.code(202);
        return { ok: true };
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const client = createHmac("sha256", secret).update(installationId).digest("hex");
        for (const [bucket, scope] of [
          [day, platform],
          ["all", "all"],
        ]) {
          const stored = db
            .prepare("SELECT registers FROM daily_sketches WHERE day=? AND platform=?")
            .get(bucket, scope);
          const { registers, changed } = addRegister(stored?.registers, client);
          if (changed) {
            db.prepare(
              "INSERT INTO daily_sketches VALUES(?,?,?) ON CONFLICT(day,platform) DO UPDATE SET registers=excluded.registers",
            ).run(bucket, scope, registers);
            if (bucket !== "all")
              db.prepare(
                "INSERT INTO daily_stats VALUES(?,'active_installations',?,?) ON CONFLICT(day,metric,platform) DO UPDATE SET value=excluded.value",
              ).run(day, platform, estimate(registers));
          }
        }
        const add = (metric, value) =>
          db
            .prepare(
              "INSERT INTO daily_stats VALUES(?,?,?,?) ON CONFLICT(day,metric,platform) DO UPDATE SET value=value+excluded.value",
            )
            .run(day, metric, platform, value);
        for (const [metric, value] of Object.entries(metrics))
          if (metric !== "plugins" && value) add(metric, value);
        addClientVersion(db, day, platform, request.headers["x-lumo-app-version"], client);
        addPluginUsage(db, pluginRows, day, platform, client, now());
        if (receipt) db.prepare("INSERT INTO telemetry_receipts VALUES(?,?)").run(receipt, now());
        db.prepare(
          "INSERT INTO meta VALUES('telemetry_last_received',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ).run(String(now()));
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      reply.code(202);
      return { ok: true };
    },
  );
  registerRelay(app, { db, hash, token, router });
  return app;
}
