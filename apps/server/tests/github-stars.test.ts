import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";

const path = "/v1/github/stars";
const api = "https://api.github.com/repos/bubugx/lumo";
const page = "https://github.com/bubugx/lumo";
const json = (count: unknown) =>
  Response.json({ full_name: "bubugx/lumo", stargazers_count: count });
function html(stargazerCount: unknown, stargazersPath = "/bubugx/lumo/stargazers") {
  const payload = { sidebarAbout: { stargazersPath, stargazerCount } };
  return new Response(
    '<strong>1.2k</strong> stars<script type="application/json" data-target="react-app.embeddedData">' +
      JSON.stringify({ payload }) +
      "</script>",
  );
}
async function fixture(t: TestContext, request: typeof fetch) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 27) });
  const app = await createApp({ database: ":memory:", fetch: request });
  t.after(() => app.close());
  return app;
}

test("GitHub stars share concurrent requests, preserve measurement time, then refresh even to zero", async (t) => {
  const calls: [string, RequestInit][] = [];
  const app = await fixture(t, async (url, options) => {
    calls.push([String(url), options]);
    await new Promise((r) => setTimeout(r, 10));
    return json(calls.length === 1 ? 983 : 0);
  });
  const first = Date.now();
  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      app.inject({
        url: path + "?url=other",
        headers: { cookie: "fixture=value", authorization: "test" },
      }),
    ),
  );
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(url, api);
  assert.equal(options.cache, "no-store");
  assert.equal(options.credentials, "omit");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal);
  const headers = new Headers(options.headers);
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("cookie"), null);
  for (const response of responses) {
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.json(), { count: 983, updatedAt: first });
  }
  t.mock.timers.tick(2000);
  assert.deepEqual((await app.inject(path)).json(), { count: 983, updatedAt: first });
  assert.equal(calls.length, 1);
  t.mock.timers.tick(8000);
  assert.deepEqual((await app.inject(path)).json(), { count: 0, updatedAt: Date.now() });
  assert.equal(calls.length, 2);
});

test("GitHub stars respect API limits, read exact repository metadata and recover after reset", async (t) => {
  const calls: string[] = [];
  const app = await fixture(t, async (url) => {
    calls.push(String(url));
    if (url === page) return html(1234);
    if (calls.length === 1)
      return new Response("", {
        status: 403,
        headers: { "x-ratelimit-reset": String(Date.now() / 1000 + 120) },
      });
    return json(1240);
  });
  assert.equal((await app.inject(path)).json().count, 1234);
  t.mock.timers.tick(61_000);
  assert.equal((await app.inject(path)).json().count, 1234);
  t.mock.timers.tick(60_000);
  assert.equal((await app.inject(path)).json().count, 1240);
  assert.deepEqual(calls, [api, page, page, api]);
});

test("GitHub stars never return stale, rounded, invalid or unrelated repository numbers on errors", async (t) => {
  const upstream = [
    json(100),
    json(-1),
    html(10, "/other/repo/stargazers"),
    json("1300"),
    html("1.3k"),
    json(1.7),
    new Response("<strong>1234</strong> stars"),
    new Response("not-json"),
    new Response("", { status: 503 }),
    Response.json({ full_name: "other/repo", stargazers_count: 999 }),
    new Response(""),
  ];
  const app = await fixture(t, async () => {
    const next = upstream.shift();
    if (!next) throw Error("offline");
    return next;
  });
  assert.equal((await app.inject(path)).json().count, 100);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(10_000);
    const response = await app.inject(path);
    assert.equal(response.statusCode, 503);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["retry-after"], "10");
    assert.equal(response.json().count, undefined);
    assert.equal(response.json().updatedAt, undefined);
    assert.equal((await app.inject(path)).statusCode, 503);
  }
  upstream.push(json(101));
  t.mock.timers.tick(10_000);
  assert.equal((await app.inject(path)).json().count, 101);
});

test("GitHub stars respect Retry-After even when both sources are unavailable", async (t) => {
  let calls = 0;
  const app = await fixture(t, async () => {
    calls++;
    return new Response("", { status: 429, headers: { "retry-after": "30" } });
  });
  assert.equal((await app.inject(path)).headers["retry-after"], "30");
  t.mock.timers.tick(11_000);
  assert.equal((await app.inject(path)).headers["retry-after"], "19");
  assert.equal(calls, 2);
  t.mock.timers.tick(20_000);
  assert.equal((await app.inject(path)).statusCode, 503);
  assert.equal(calls, 4);
});
