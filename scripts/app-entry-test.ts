// "entry": "default" in openpolsia.json (app-config.ts, app-edge.ts run,
// apps.ts runInSandbox): an app with class App AND a default export is
// answered by the default export, at the edge, as a Worker on Cloudflare is;
// class App is then a Durable Object it reaches through env.OBJECTS.App
// (env.APP with a binding), and idFromName("main") is the same AppHost, so
// the same data, that answered visitors before. The platform's checks come
// first either way; internal operations (queries, scripts, crons) stay with
// App "main"; one app never reaches another's objects.
// The apps really run (Node imports the generated modules); Worker Loader,
// facets and RPC are the fakes of scripts/app-fakes.ts.
// Run: npm run check:app-entry
import assert from "node:assert/strict";
import { AppEdge, EDGE_LIMITS, type EdgeControl } from "../src/capabilities/hosting/app-edge";
import type { AppTarget } from "../src/capabilities/hosting/app-serve";
import { AppCache } from "../src/capabilities/hosting/app-cache";
import { appConfigOf, parseEntry } from "../src/capabilities/hosting/app-config";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { WRAPPER_MODULE } from "../src/capabilities/hosting/runtime-api";
import { fakeCompany, fakeLoader, edgeControlOf } from "./app-fakes";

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

/** A class App with a counter, and a default export that answers some
 *  paths itself and hands the rest to App "main". */
const APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (path TEXT)");
  }
  async fetch(request) {
    const u = new URL(request.url);
    if (request.method === "POST") this.ctx.storage.sql.exec("INSERT INTO hits VALUES (?)", u.pathname);
    return new Response("App " + u.pathname + " hits " + (await this.count()));
  }
  async count() { return this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM hits").toArray()[0].n; }
  async scheduled(event) { console.log("cron in App: " + event.name); }
}
export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    if (u.pathname === "/fast") return new Response("fast from the default export", { headers: { "cache-control": "public, s-maxage=60" } });
    if (u.pathname === "/rpc") return Response.json({ n: await env.OBJECTS.App.get(env.OBJECTS.App.idFromName("main")).count() });
    if (u.pathname === "/alias") return Response.json({ same: env.APP === env.OBJECTS.App, classes: Object.keys(env.OBJECTS).sort() });
    if (u.pathname === "/purge") return Response.json(await ctx.cache.purge({ pathPrefixes: ["/"] }));
    if (u.pathname === "/flags") return Response.json({ usersDomain: request.headers.get("x-openpolsia-users-domain"), cookie: request.headers.get("cookie") });
    if (u.pathname === "/nope") { try { env.OBJECTS.Nope.get("main"); return new Response("reached"); } catch (e) { return new Response("refused"); } }
    console.log("default export hands " + u.pathname + " to App");
    return env.APP.get(env.APP.idFromName("main")).fetch(request);
  }
};
`;
const SETTINGS = (more: Record<string, unknown> = {}) => JSON.stringify({ entry: "default", objects: { APP: "App" }, crons: [{ name: "tick", schedule: "0 * * * *" }], ...more });
const WITHOUT = JSON.stringify({ objects: { APP: "App" }, crons: [{ name: "tick", schedule: "0 * * * *" }] });

/** A company, an edge with its own clock and Worker Loader (what loads
 *  there never loads in the company DO), and its ctx.exports. */
function setup(companyId = "c1") {
  const c = fakeCompany({ companyId });
  const control: EdgeControl = edgeControlOf(c.apps);
  let now = Date.parse("2026-12-15T10:00:00Z");
  const edge = new AppEdge({ now: () => now, control: () => control, limits: { flushMs: 5 } });
  const edgeLoader = fakeLoader();
  const env: any = {
    LOADER: edgeLoader.loader,
    BETTER_AUTH_SECRET: "test-auth-secret",
    APP_HOST: c.workerEnv.APP_HOST,
    COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appCachePurge: async (a: string, e: any) => c.apps.purgeCache(a, e), appEdgeReport: control.appEdgeReport }) }
  };
  const pending: Promise<unknown>[] = [];
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  ctx.exports = {
    AppGateway: (o: any) => ({ gateway: o.props }),
    // env.OBJECTS of the edge's sandbox: the same AppObjects the company DO's has
    AppObjects: c.hosts.exports.AppObjects,
    AppCache: (o: any) => Object.assign(new (AppCache as any)(), { env, ctx: { ...ctx, props: o.props } })
  };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
    await c.hosts.settle();
    c.apps.flushLogs();
  };
  const visit = async (path: string, o: { app?: string; init?: RequestInit; target?: Partial<AppTarget> } = {}) => {
    const target: AppTarget = { companyId, slug: "acme", app: o.app || "shop", env: "production", via: "custom-domain", ...o.target };
    const r = await edge.serve(new Request(`https://shop.example${path}`, o.init), env, ctx, target);
    const text = await r.text();
    await settle();
    return { status: r.status, text };
  };
  const deploy = async (settings: string, name = "shop", code = APP) => {
    c.write(`apps/${name}/index.js`, code);
    c.write(`apps/${name}/openpolsia.json`, settings);
    const out = (await c.apps.deploy({ name, goLive: true }, "acme")) as any;
    assert.equal(out.error, undefined, String(out.error));
    // The edge has the new record (as about 2 seconds later)
    now += EDGE_LIMITS.staleMs + 1;
    return out;
  };
  const hosts = () => [...c.hosts.hosts.keys()].filter((k) => k.startsWith(companyId + ":")).sort();
  const cleanup = () => (c.cleanup(), edgeLoader.cleanup());
  return { c, edge, env, ctx, edgeLoader, visit, deploy, hosts, settle, cleanup, advance: (ms: number) => void (now += ms) };
}

// ---------- The setting ----------

await test('"entry" is read from openpolsia.json only as "default"; anything else is refused with what it does', () => {
  assert.deepEqual(parseEntry("default", "openpolsia.json"), { value: "default" });
  assert.deepEqual(parseEntry(undefined, "openpolsia.json"), {});
  assert.match((parseEntry("App", "openpolsia.json") as any).error, /"entry" in openpolsia.json is "default"/);
  assert.equal((parseAppSettings(SETTINGS()) as any).error, undefined, "a known key of openpolsia.json");
  const files = new Map([["index.js", APP]]);
  const ok = appConfigOf(files, JSON.parse(SETTINGS()), { worker: true });
  assert.equal((ok as any).config.entry, "default");
  assert.match((appConfigOf(files, { entry: true }, { worker: true }) as any).error, /"entry" in openpolsia.json is "default"/);
  // (the wrangler config has no such key: it isn't read from there)
  const wrangler = appConfigOf(new Map([["index.js", APP], ["wrangler.json", '{"main": "index.js", "entry": "default"}']]), null, { worker: true });
  assert.equal((wrangler as any).config.entry, undefined);
});

await test("deploy: a class App without a default export is refused; without class App the setting changes nothing (a note); a static site drops it", async () => {
  const t = setup();
  try {
    t.c.write("apps/one/index.js", 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch() { return new Response("a") } }');
    t.c.write("apps/one/openpolsia.json", '{"entry": "default"}');
    const a = (await t.c.apps.deploy({ name: "one" }, "acme")) as any;
    assert.match(String(a.error), /"entry": "default", but index\.js has no default export/);
    t.c.write("apps/two/index.js", 'export default { async fetch() { return new Response("b") } }');
    t.c.write("apps/two/openpolsia.json", '{"entry": "default"}');
    const b = (await t.c.apps.deploy({ name: "two", goLive: true }, "acme")) as any;
    assert.equal(b.error, undefined, String(b.error));
    assert.match(JSON.stringify(b), /changes nothing without class App/);
    assert.equal((await t.c.apps.record("two", "production")).version!.entry, undefined);
    t.c.write("apps/three/index.html", "<h1>c</h1>");
    t.c.write("apps/three/openpolsia.json", '{"entry": "default"}');
    const c = (await t.c.apps.deploy({ name: "three", goLive: true }, "acme")) as any;
    assert.equal(c.error, undefined, String(c.error));
    assert.equal((await t.c.apps.record("three", "production")).version!.entry, undefined);
  } finally {
    t.cleanup();
  }
});

// ---------- Serving ----------

await test("the default export answers at the edge; env.OBJECTS.App and env.APP reach the same App \"main\" with the same data as before the switch, and back", async () => {
  const t = setup();
  try {
    // Before: App "main" answers every request
    await t.deploy(WITHOUT);
    assert.deepEqual(await t.visit("/x", { init: { method: "POST" } }), { status: 200, text: "App /x hits 1" });
    assert.deepEqual(await t.visit("/fast"), { status: 200, text: "App /fast hits 1" }, "class App answers even what the default export would");
    assert.equal(t.edgeLoader.calls.length, 0, "nothing loaded at the edge");
    const before = t.hosts();
    assert.deepEqual(before, ["c1:shop:production:App:main"]);

    // "entry": "default": the default export, loaded at the edge
    const out = await t.deploy(SETTINGS());
    assert.equal(out.database, true);
    const rec = await t.c.apps.record("shop", "production");
    assert.equal(rec.version!.entry, "default");
    assert.equal(rec.version!.database, true, "it still has its database");
    assert.deepEqual(await t.visit("/fast"), { status: 200, text: "fast from the default export" });
    assert.ok(t.edgeLoader.calls.length >= 1, "loaded at the edge");
    assert.match(String(t.edgeLoader.calls.at(-1)!.code.modules[WRAPPER_MODULE].js), /export default Main/, "its sandbox has the default export");
    // The same object, the same data
    assert.deepEqual(await t.visit("/x"), { status: 200, text: "App /x hits 1" }, "through env.APP: the data written before");
    assert.deepEqual(await t.visit("/y", { init: { method: "POST" } }), { status: 200, text: "App /y hits 2" });
    assert.deepEqual(JSON.parse((await t.visit("/rpc")).text), { n: 2 }, "an RPC method through env.OBJECTS.App.get(idFromName(\"main\"))");
    assert.deepEqual(JSON.parse((await t.visit("/alias")).text), { same: true, classes: ["App"] });
    assert.deepEqual(t.hosts(), before, "no other AppHost: the one visitors had");
    // The app's log has both sides
    const lines = t.c.sql.exec("SELECT lines FROM app_log_chunk WHERE app = 'shop'").toArray().map((r: any) => r.lines).join("\n");
    assert.match(lines, /default export hands \/y to App/);

    // Back to the platform's choice: App "main" again, with the same data
    await t.deploy(WITHOUT);
    assert.deepEqual(await t.visit("/z"), { status: 200, text: "App /z hits 2" });
  } finally {
    t.cleanup();
  }
});

await test("a page the default export answers starts no Durable Object at all", async () => {
  const t = setup();
  try {
    await t.deploy(SETTINGS());
    const was = t.hosts();
    assert.equal((await t.visit("/fast")).text, "fast from the default export");
    assert.deepEqual(t.hosts(), was, "no AppHost started for it");
    assert.equal((await t.visit("/x")).text, "App /x hits 0");
    assert.ok(t.hosts().includes("c1:shop:production:App:main"));
  } finally {
    t.cleanup();
  }
});

await test("the platform's checks come before the default export: turned off, traffic rules, a preview without its token, an app's users' own domain", async () => {
  const t = setup();
  try {
    await t.deploy(SETTINGS({ block: [{ path: "/blocked" }] }));
    assert.equal((await t.visit("/fast")).status, 200);
    const loads = t.edgeLoader.calls.length;
    const blocked = await t.visit("/blocked");
    assert.equal(blocked.status, 403);
    const preview = await t.visit("/fast", { target: { env: "preview", via: "app-host", token: "wrong" } });
    assert.equal(preview.status, 404);
    // On one of the app's users' own domains: no sign-in route, no sign-in cookie, and the helper is told
    const ud = { target: { usersDomain: true as const } };
    assert.equal((await t.visit("/auth/login", ud)).status, 404);
    const flags = JSON.parse((await t.visit("/flags", { ...ud, init: { headers: { cookie: "__Host-op_session=s; theme=dark" } } })).text);
    assert.deepEqual(flags, { usersDomain: "1", cookie: "theme=dark" });
    t.c.apps.setDisabled("shop", true, "abuse");
    t.advance(EDGE_LIMITS.staleMs + 1);
    const off = await t.visit("/fast");
    assert.notEqual(off.text, "fast from the default export");
    assert.match(off.text, /turned off/i);
    assert.equal(t.edgeLoader.calls.length, loads, "no sandbox loaded for any of them");
  } finally {
    t.cleanup();
  }
});

await test("testApp takes the visitors' way (the default export); queries and scripts stay with App \"main\"; a cron runs App's scheduled() when the default export has none", async () => {
  const t = setup();
  try {
    await t.deploy(SETTINGS());
    const tested = (await t.c.apps.test({ name: "shop", path: "/fast" }, "acme")) as any;
    assert.equal(tested.status, 200);
    assert.match(String(tested.body), /fast from the default export/);
    await t.c.apps.test({ name: "shop", path: "/p", method: "POST" }, "acme");
    const q = (await t.c.apps.queryDb({ name: "shop", env: "preview", sql: "SELECT path FROM hits" })) as any;
    assert.deepEqual(q.rows, [{ path: "/p" }], "queryAppDb reads App \"main\"");
    t.c.write("apps/shop/scripts/up.sql", "UPDATE hits SET path = upper(path);");
    const run = (await t.c.apps.runScript({ app: "shop", script: "scripts/up.sql", env: "preview" }, "test", "acme")) as any;
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.deepEqual(((await t.c.apps.queryDb({ name: "shop", env: "preview", sql: "SELECT path FROM hits" })) as any).rows, [{ path: "/P" }]);
    const cron = (await t.c.apps.runCronNow({ app: "shop", name: "tick", env: "preview" })) as any;
    assert.equal(cron.ok, true, JSON.stringify(cron));
    assert.match(JSON.stringify(cron.logs), /cron in App: tick/);
    assert.doesNotMatch(JSON.stringify(cron), /no scheduled handler/);
  } finally {
    t.cleanup();
  }
});

await test("crons: with \"entry\": \"default\" the default export's scheduled() runs (as on Cloudflare), and reaches App from there; without the setting App's as before", async () => {
  const t = setup();
  try {
    const code = APP.replace("export default {\n", 'export default {\n  async scheduled(event, env) { console.log("cron in the default export: " + event.name + ", App has " + (await env.OBJECTS.App.get("main").count())); },\n');
    await t.deploy(SETTINGS(), "shop", code);
    const cron = (await t.c.apps.runCronNow({ app: "shop", name: "tick", env: "preview" })) as any;
    assert.equal(cron.ok, true, JSON.stringify(cron));
    assert.match(JSON.stringify(cron.logs), /cron in the default export: tick, App has 0/);
    assert.doesNotMatch(JSON.stringify(cron.logs), /cron in App/);
    await t.deploy(WITHOUT, "shop", code);
    const before = (await t.c.apps.runCronNow({ app: "shop", name: "tick", env: "preview" })) as any;
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.match(JSON.stringify(before.logs), /cron in App: tick/);
  } finally {
    t.cleanup();
  }
});

await test("isolation: each app's env.OBJECTS reaches its own App only (another app, another company), and no class it doesn't export", async () => {
  const t = setup();
  const u = setup("c2");
  try {
    await t.deploy(SETTINGS());
    await t.deploy(SETTINGS(), "other");
    await u.deploy(SETTINGS());
    assert.equal((await t.visit("/x", { init: { method: "POST" } })).text, "App /x hits 1");
    assert.equal((await t.visit("/x", { app: "other" })).text, "App /x hits 0", "another app: its own object");
    assert.equal((await u.visit("/x")).text, "App /x hits 0", "another company: its own object");
    assert.ok(t.hosts().includes("c1:other:production:App:main") && u.hosts().includes("c2:shop:production:App:main"));
    assert.equal((await t.visit("/nope")).text, "refused");
  } finally {
    t.cleanup();
    u.cleanup();
  }
});

await test('the cache in front ("cache": {"enabled": true}): a miss runs the default export at the edge; ctx.cache.purge() there empties the app\'s cache', async () => {
  const t = setup();
  try {
    // Cloudflare's cache in front, as a pass-through that counts the misses
    let misses = 0;
    t.ctx.exports.AppFront = (o: any) => ({ fetch: (r: Request) => (misses++, t.edge.front(r, t.env, t.ctx, o.props)) });
    await t.deploy(SETTINGS({ cache: { enabled: true } }));
    const was = t.hosts();
    assert.equal((await t.visit("/fast")).text, "fast from the default export");
    assert.equal(misses, 1, "through the cache in front");
    assert.deepEqual(t.hosts(), was, "no AppHost on a miss of a page the default export answers");
    assert.equal((await t.visit("/x")).text, "App /x hits 0", "a miss that the default export hands on");
    const gen = () => Number((t.c.sql.exec("SELECT cache_gen_production AS g FROM app WHERE name = 'shop'").toArray()[0] as any).g);
    const g0 = gen();
    assert.deepEqual(JSON.parse((await t.visit("/purge")).text), { success: true, errors: [] });
    assert.equal(gen(), g0 + 1, "the whole app environment's cache, whatever was named");
  } finally {
    t.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
