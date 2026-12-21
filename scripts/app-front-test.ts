// The cache in front of an app with cache.enabled (app-front.ts, AppEdge
// serve and front in app-edge.ts): what is stored, whose it is, and when it
// goes. The app and the edge really run; Cloudflare's Workers Cache is a
// fake by its documented rules (developers.cloudflare.com/workers/cache/):
// the key is the entrypoint's props, the path and query; private, no-store,
// Set-Cookie and Authorization (without public) aren't stored, and a
// response that says nothing IS. Real Cloudflare answered the same in a
// deployed prototype (the PR). Also the settings (app-config.ts).
// Run: npm run check:app-cache (with app-cache-workerd-test)
import assert from "node:assert/strict";
import { AppEdge, EDGE_LIMITS, asksToBeKept, type EdgeControl } from "../src/capabilities/hosting/app-edge";
import type { AppTarget, EdgeReport } from "../src/capabilities/hosting/app-serve";
import { AppCache } from "../src/capabilities/hosting/app-cache";
import { appConfigOf } from "../src/capabilities/hosting/app-config";
import { fakeCompany, fakeLoader, edgeControlOf, deleteForGood } from "./app-fakes";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

/** One Workers Cache for every company, as on Cloudflare (one entrypoint). */
function workersCache() {
  const store = new Map<string, { status: number; headers: [string, string][]; body: ArrayBuffer }>();
  const serve = async (props: unknown, request: Request, run: (r: Request) => Promise<Response>): Promise<Response> => {
    const u = new URL(request.url);
    const key = JSON.stringify(props) + u.pathname + u.search;
    const status = (r: Response, s: string) => {
      const out = new Response(r.body, r);
      out.headers.set("cf-cache-status", s);
      return out;
    };
    const hit = store.get(key);
    if (hit) return status(new Response(request.method === "HEAD" ? null : hit.body, { status: hit.status, headers: hit.headers }), "HIT");
    const res = await run(new Request(request, { method: "GET" }));
    const cc = res.headers.get("cloudflare-cdn-cache-control") ?? res.headers.get("cdn-cache-control") ?? res.headers.get("cache-control") ?? "";
    const auth = request.headers.has("authorization") && !/public|s-maxage|must-revalidate/.test(cc);
    if (/private|no-store|no-cache/.test(cc) || res.headers.has("set-cookie") || auth) return status(res, "BYPASS");
    const body = await res.arrayBuffer();
    store.set(key, { status: res.status, headers: [...res.headers], body });
    return status(new Response(body, res), "MISS");
  };
  return { store, serve };
}

const APP = `let n = 0;
export default { async fetch(request, env, ctx) {
  const u = new URL(request.url);
  n++;
  if (u.pathname === "/purge") return Response.json(await ctx.cache.purge(JSON.parse(u.searchParams.get("o"))));
  if (u.pathname === "/has") return Response.json({ cache: typeof ctx.cache, env: Object.keys(env) });
  if (u.pathname === "/boom") { console.log("before"); throw new Error("boom"); }
  console.log("ran " + u.pathname);
  const h = JSON.parse(u.searchParams.get("h") || '{"cache-control":"public, max-age=300"}');
  if (u.searchParams.get("s") === "304") return new Response(null, { status: 304, headers: h });
  return new Response("VER " + u.pathname + " " + n + " " + (request.headers.get("cookie") || "-") + " " + [...request.headers.keys()].filter((k) => k.startsWith("x-openpolsia")).join(), { headers: h });
} };`;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ON = `{"name": "shop", "main": "index.js", "cache": {"enabled": true}}`;

function setup(companyId: string, cf: ReturnType<typeof workersCache>) {
  const hits: any[] = [];
  const c = fakeCompany({ companyId, onHits: (h) => hits.push(...h) });
  const reports: EdgeReport[] = [];
  const inner = edgeControlOf(c.apps);
  const control: EdgeControl = { ...inner, appEdgeReport: async (r) => (reports.push(JSON.parse(JSON.stringify(r))), { ...(await inner.appEdgeReport(r)), ...(budget ? { budget } : {}) }) };
  let budget = "";
  let now = Date.parse("2026-12-11T10:00:00Z");
  const edge = new AppEdge({ now: () => now, control: () => control, limits: { flushMs: 5 } });
  const loader = fakeLoader();
  let allowed = true;
  const env: any = {
    LOADER: loader.loader,
    APP_RATE: { limit: async () => ({ success: allowed }) },
    APP_HOST: c.workerEnv.APP_HOST,
    COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appCachePurge: async (a: string, e: any) => c.apps.purgeCache(a, e), appEdgeReport: control.appEdgeReport }) }
  };
  const pending: Promise<unknown>[] = [];
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  ctx.exports = {
    AppGateway: (o: any) => ({ gateway: o.props }),
    AppCache: (o: any) => Object.assign(new (AppCache as any)(), { env, ctx: { ...ctx, props: o.props } }),
    AppFront: (o: any) => ({ fetch: (r: Request) => cf.serve(o.props, r, (q) => ((asked = { request: q.clone(), props: o.props }), edge.front(q, env, ctx, o.props))) })
  };
  let asked: { request: Request; props: any };
  /** What AppFront answers to Cloudflare's cache */
  const front = async (path: string) => {
    await visit("/front-props");
    const r = await edge.front(new Request(`https://shop.example${path}`, { headers: asked.request.headers }), env, ctx, asked.props);
    await settle();
    return r;
  };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  const visit = async (path: string, o: { env?: "preview" | "production"; host?: string; init?: RequestInit; app?: string } = {}) => {
    const target: AppTarget = { companyId, slug: companyId, app: o.app || "shop", env: o.env || "production", via: "custom-domain" };
    const r = await edge.serve(new Request(`https://${o.host || "shop.example"}${path}`, o.init), env, ctx, target);
    const text = await r.text();
    await settle();
    return { status: r.status, text, cache: r.headers.get("cf-cache-status"), headers: r.headers };
  };
  const deploy = async (ver: string, wrangler = ON, goLive = true, name = "shop") => {
    c.write(`apps/${name}/index.js`, APP.replace("VER", ver));
    c.write(`apps/${name}/wrangler.json`, wrangler);
    const out = (await c.apps.deploy({ name, goLive }, companyId)) as any;
    assert.equal(out.error, undefined, String(out.error));
    return out;
  };
  /** The edge has the new record (as after about 2 seconds) */
  const seen = () => void (now += EDGE_LIMITS.staleMs + 1);
  return { c, visit, front, deploy, seen, reports, hits, budget: (until: string) => void (budget = until), limit: (ok: boolean) => void (allowed = ok), cleanup: () => (c.cleanup(), loader.cleanup()) };
}
const q = (h: Record<string, string>) => "?h=" + encodeURIComponent(JSON.stringify(h));

const cf = workersCache();
const a = setup("c1", cf);
const b = setup("c2", cf);
try {
  await a.deploy("one");
  await b.deploy("other");

  await test("a hit is answered without the app; HEAD shares it; a write and a Range go to the app", async () => {
    const m = await a.visit("/p");
    assert.deepEqual([m.status, m.cache, m.text.slice(0, 8)], [200, "MISS", "one /p 1"]);
    const h = await a.visit("/p");
    assert.deepEqual([h.cache, h.text], ["HIT", m.text]);
    assert.equal((await a.visit("/p", { init: { method: "HEAD" } })).cache, "HIT");
    assert.equal((await a.visit("/p", { init: { method: "POST", body: "x" } })).cache, null);
    const range = await a.visit("/p", { init: { headers: { range: "bytes=0-2" } } });
    assert.equal(range.cache, null);
    assert.notEqual(range.text, m.text);
  });

  await test("whose it is: another company on the same hostname and path, the preview, another address and another app each have their own", async () => {
    const own = (await a.visit("/same")).text;
    assert.equal((await a.visit("/same")).text, own);
    const other = await b.visit("/same");
    assert.equal(other.cache, "MISS");
    assert.match(other.text, /^other /);
    assert.equal((await a.visit("/same", { env: "preview" })).cache, "MISS");
    assert.equal((await a.visit("/same", { host: "www.shop.example" })).cache, "MISS");
    await a.deploy("second app", ON, true, "blog");
    assert.match((await a.visit("/same", { app: "blog" })).text, /^second app /);
    assert.equal((await a.visit("/same")).text, own);
  });

  await test("never stored: private, no-store, Set-Cookie (also one whose Domain we take off), a response that says nothing about caching, an error", async () => {
    for (const h of [{ "cache-control": "private, max-age=60" }, { "cache-control": "no-store" }, { "cache-control": "public, max-age=60", "set-cookie": "s=1" }, { "cache-control": "public, max-age=60", "set-cookie": "s=1; Domain=shop.example" }, {}] as Record<string, string>[]) {
      const p = "/private" + q(h);
      const [one, two] = [await a.visit(p), await a.visit(p)];
      assert.deepEqual([one.cache, two.cache], ["BYPASS", "BYPASS"], JSON.stringify(h));
      assert.notEqual(one.text, two.text);
      assert.equal(one.headers.get("cloudflare-cdn-cache-control"), null, "ours, not the visitor's");
    }
    // Who says who they are gets the app's own answer, and theirs isn't
    // stored, also when it says what Cloudflare would share
    for (const cc of ["max-age=60", "public, max-age=60", "s-maxage=60", "max-age=60, must-revalidate"]) {
      const p = "/mine" + q({ "cache-control": cc });
      const mine = [await a.visit(p, { init: { headers: { authorization: "Bearer one" } } }), await a.visit(p, { init: { headers: { authorization: "Bearer two" } } })];
      assert.deepEqual(mine.map((m) => m.cache), [null, null], cc);
      assert.notEqual(mine[0].text, mine[1].text);
      assert.equal((await a.visit(p)).cache, "MISS", cc);
    }
    assert.deepEqual([(await a.visit("/boom")).status, (await a.visit("/boom")).cache], [500, "BYPASS"]);
  });

  await test("never fresh isn't stored either (Cloudflare would, and serve it to others when the app fails); a 304 doesn't drop what is stored", async () => {
    for (const cc of ["no-cache", "max-age=0", "public, max-age=0, must-revalidate", "max-age=60, s-maxage=0", "must-revalidate"]) {
      const p = "/never" + q({ "cache-control": cc });
      assert.deepEqual([(await a.visit(p)).cache, (await a.visit(p)).cache], ["BYPASS", "BYPASS"], cc);
    }
    for (const h of [{ "cache-control": "max-age=0, stale-while-revalidate=60" }, { "cache-control": "max-age=0, s-maxage=60" }, { "cache-control": "public, max-age=0, must-revalidate, s-maxage=60" }, { "cache-control": "no-cache", "cdn-cache-control": "max-age=60" }, { "cache-control": "public" }, { expires: "Fri, 01 Jan 2100 00:00:00 GMT" }] as Record<string, string>[]) {
      assert.equal((await a.visit("/kept" + q(h))).cache, "MISS", JSON.stringify(h));
    }
    assert.equal(asksToBeKept(new Headers({ expires: "0" })), false);
    const front = (headers: Record<string, string>) => a.front("/304" + q(headers) + "&s=304");
    assert.equal((await front({})).headers.get("cloudflare-cdn-cache-control"), null);
    assert.equal((await front({ "set-cookie": "a=b" })).headers.get("cloudflare-cdn-cache-control"), "no-store");
  });

  await test("a visitor signed in through our sign-in never gets a stored page, and theirs isn't stored", async () => {
    const stored = (await a.visit("/account")).text;
    const signedIn = { init: { headers: { cookie: "x=1; __Host-op_session=abc" } } };
    const mine = await a.visit("/account", signedIn);
    assert.equal(mine.cache, null);
    assert.match(mine.text, /__Host-op_session=abc/);
    assert.equal((await a.visit("/account")).text, stored);
    await a.visit("/account2", signedIn);
    assert.equal((await a.visit("/account2")).cache, "MISS");
  });

  await test("the app's lines and errors are reported once, not on each hit; its internal headers stay inside", async () => {
    a.reports.length = 0;
    const m = await a.visit("/logs");
    await a.visit("/logs");
    await a.visit("/logs");
    const lines = a.reports.flatMap((r) => r.logs.flatMap((g) => g.lines));
    assert.equal(lines.filter((l) => l.text === "ran /logs").length, 1);
    assert.equal(lines.filter((l) => l.level === "request").length, 3, "a request line per visit");
    assert.ok(![...m.headers.keys()].some((k) => k.startsWith("x-openpolsia")), [...m.headers.keys()].join());
    assert.ok(!/x-openpolsia/.test(m.text), "the app doesn't see how it was called");
    a.reports.length = 0;
    a.hits.length = 0;
    const boom = await a.visit("/boom");
    assert.equal(boom.headers.get("x-openpolsia-crashed"), null);
    assert.equal(a.reports.flatMap((r) => r.errors).length, 1);
    assert.match(a.reports.flatMap((r) => r.errors)[0].message, /boom/);
    assert.equal(a.hits.filter((h) => h.exception).length, 1, "an exception in analytics");
  });

  await test("metering: a visit through the cache is two requests, a hit has no CPU of the app", async () => {
    await a.visit("/meter");
    a.reports.length = 0;
    await a.visit("/meter");
    const u = a.reports.flatMap((r) => r.usage || []);
    assert.equal(u.reduce((n, x) => n + (x.m.requests || 0), 0), 2);
    assert.equal(a.reports.reduce((n, r) => n + r.requests, 0), 1, "one visit");
    // The app's image is served from its files: the cache isn't asked
    a.c.write("apps/shop/dot.png", PNG);
    await a.deploy("one");
    a.seen();
    await a.visit("/has");
    a.reports.length = 0;
    const img = await a.visit("/dot.png");
    assert.deepEqual([img.status, img.headers.get("content-type"), img.cache], [200, "image/png", null]);
    assert.equal(a.reports.flatMap((r) => r.usage || []).reduce((n, x) => n + (x.m.requests || 0), 0), 1);
  });

  await test("the burst limit counts what runs the app: hits go on, a miss gets 429 that isn't stored", async () => {
    await a.visit("/burst");
    a.limit(false);
    assert.equal((await a.visit("/burst")).cache, "HIT");
    assert.equal((await a.visit("/burst2")).status, 429);
    a.limit(true);
    assert.equal((await a.visit("/burst2")).status, 200);
  });

  await test("ctx.cache.purge empties this app environment only, whatever it names; an empty purge is refused; env doesn't show the binding", async () => {
    assert.deepEqual(JSON.parse((await a.visit("/has" + "?x=1")).text), { cache: "object", env: ["APP_ENV"] });
    const old = (await a.visit("/purged")).text;
    const others = [(await b.visit("/purged")).text, (await a.visit("/purged", { env: "preview" })).text];
    const r = await a.visit("/purge?o=" + encodeURIComponent('{"tags":["x"]}'), { init: { method: "POST" } });
    assert.deepEqual(JSON.parse(r.text), { success: true, errors: [] });
    a.seen();
    const now = await a.visit("/purged");
    assert.equal(now.cache, "MISS");
    assert.notEqual(now.text, old);
    assert.deepEqual([(await b.visit("/purged")).text, (await a.visit("/purged", { env: "preview" })).text], others);
    assert.equal((await a.visit("/purge?o={}", { init: { method: "POST" } })).status, 500);
  });

  await test("a deploy starts with its own cache, a rollback finds the old one; cross_version_cache keeps it over a deploy", async () => {
    const v1 = (await a.visit("/v")).text;
    await a.deploy("two");
    a.seen();
    assert.match((await a.visit("/v")).text, /^two /);
    assert.equal((a.c.apps.rollback("shop", "c1") as any).error, undefined);
    a.seen();
    assert.equal((await a.visit("/v")).text, v1);
    const keep = `{"main": "index.js", "cache": {"enabled": true, "cross_version_cache": true}}`;
    await a.deploy("three", keep);
    a.seen();
    const v3 = (await a.visit("/v")).text;
    assert.match(v3, /^three /);
    await a.deploy("four", keep);
    a.seen();
    assert.equal((await a.visit("/v")).text, v3);
    assert.match((await a.visit("/v4")).text, /^four /);
  });

  await test("turned off: a cached page stops too; on again, it is back", async () => {
    const p = (await a.visit("/off")).text;
    a.c.apps.setDisabled("shop", true);
    a.seen();
    assert.equal((await a.visit("/off")).status, 503);
    a.c.apps.setDisabled("shop", false);
    a.seen();
    assert.equal((await a.visit("/off")).text, p);
  });

  await test("the monthly budget is reached: a cached page stops too", async () => {
    await a.visit("/budget");
    a.budget("2027-01-01T00:00:00.000Z");
    assert.equal((await a.visit("/budget")).cache, "HIT", "its report's answer says so");
    const stopped = await a.visit("/budget");
    assert.deepEqual([stopped.status === 200, stopped.cache], [false, null]);
    a.budget("");
    await a.visit("/budget"); // its report's answer: open again
    assert.equal((await a.visit("/budget")).status, 200);
  });

  await test("an app deleted and made again starts empty; an app without the setting never meets the cache", async () => {
    const old = (await b.visit("/again")).text;
    assert.equal((await b.visit("/again")).text, old);
    await deleteForGood(b.c, "shop");
    await new Promise((r) => setTimeout(r, 5));
    await b.deploy("other");
    b.seen();
    assert.equal((await b.visit("/again")).cache, "MISS");
    await b.deploy("plain", `{"main": "index.js"}`);
    b.seen();
    assert.equal((await b.visit("/p")).cache, null);
    assert.equal(JSON.parse((await b.visit("/has")).text).cache, "undefined", "as on Cloudflare");
  });
} finally {
  a.cleanup();
  b.cleanup();
}

await test("the setting: wrangler's and openpolsia.json's cache (which wins); off is off; a wrong one is refused", () => {
  const of = (w: unknown, s: Record<string, unknown> | null = null) => appConfigOf(new Map([["wrangler.json", JSON.stringify(w)]]), s, { worker: true }) as any;
  assert.deepEqual(of({ cache: { enabled: true } }).config.cache, {});
  assert.deepEqual(of({ cache: { enabled: true, cross_version_cache: true } }).config.cache, { crossVersion: true });
  assert.equal(of({ cache: { enabled: false } }).config.cache, undefined);
  assert.deepEqual(of({}, { cache: { enabled: true } }).config.cache, {});
  assert.equal(of({ cache: { enabled: true } }, { cache: { enabled: false } }).config.cache, undefined);
  assert.match(of({ cache: true }).error, /"cache" in wrangler\.json is a table/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
