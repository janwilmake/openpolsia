// Tests for apps' Durable Objects (src/app-host.ts, the wrapper's objects
// part in src/app-runtime.ts, CompanyApps in src/apps.ts, the move of old
// databases in src/app-db-move.ts): routing to AppHosts, env.OBJECTS (fetch
// and RPC), isolation between apps, companies and environments, limits and
// the free plan, load shedding, alarms forwarded to the AppHost, the
// key-value API and memory, scripts and queries on any object, deleting an
// app, and moving a database out of the company DO (copy, verify, switch,
// roll back). The worker code really runs (Node imports the generated
// modules); the Worker Loader, facets, AppHosts and SQLite are fakes
// (scripts/app-fakes.ts), not workerd. What only Cloudflare can show
// (alarms in facets, WebSockets with hibernation) was checked there:
// prototypes/facet-check/RESULTS.md.
// Run: npm run check:app-host (scripts/check-app-host.mjs bundles this).
import assert from "node:assert/strict";
import { fakeCompany, fakeLoader, fakeFacets, fakeStorage, deleteForGood } from "./app-fakes";
import { HOST_LIMITS, AppObjects, withSpec, hostStub } from "../src/app-host";
import { APP_OBJECT_LIMITS, MAIN_CLASS, MAIN_OBJECT, adjustHeaders, type HostSpec } from "../src/app-serve";
import { wrapperSource, WRAPPER_MODULE, OP_HEADER, SCHEDULED_OP, exportedClasses } from "../src/app-runtime";
import { readAppLogs } from "../src/app-logs";
import { copyDatabase, foreignKeyOrder } from "../src/app-db-move";
import { unmovedDatabases } from "../src/apps";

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

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

const OBJECTS_APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const u = new URL(request.url);
    const sql = this.ctx.storage.sql;
    if (u.pathname.startsWith("/room/")) {
      const name = u.pathname.split("/")[2];
      const room = this.env.OBJECTS.Room.get(name);
      if (request.method === "POST") return Response.json({ n: await room.join(u.searchParams.get("who") || "x") });
      return room.fetch("https://room/" + name);
    }
    if (u.pathname === "/bad-room") {
      try { await this.env.OBJECTS.Room.get("r1").secret(); return new Response("called"); } catch (e) { return new Response("refused: " + e.message); }
    }
    if (u.pathname === "/alarm") { await this.ctx.storage.setAlarm(Date.now() + 60000); return Response.json({ alarm: await this.ctx.storage.getAlarm() }); }
    if (u.pathname === "/fail-alarm") { await this.ctx.storage.put("failAlarm", true); return new Response("ok"); }
    if (u.pathname === "/fired") return Response.json({ fired: (await this.ctx.storage.get("fired")) || 0 });
    if (u.pathname === "/kv") {
      this.mem = (this.mem || 0) + 1;
      await this.ctx.storage.put("k", { at: new Date(0), n: this.mem });
      const v = await this.ctx.storage.get("k");
      return Response.json({ mem: this.mem, date: v.at instanceof Date });
    }
    if (u.pathname === "/slow") { await new Promise((r) => setTimeout(r, 80)); return new Response("slow"); }
    if (u.pathname === "/plainws") { const ws = new WebSocket("wss://example.com"); ws.accept(); globalThis.__plainWs = ws; return new Response("open"); }
    if (u.pathname === "/classes") return Response.json(Object.keys(this.env.OBJECTS).sort().concat(this.env.__OBJECTS ? ["__OBJECTS"] : []));
    sql.exec("CREATE TABLE IF NOT EXISTS hits (path TEXT)");
    if (request.method === "POST") sql.exec("INSERT INTO hits VALUES (?)", u.pathname);
    const n = sql.exec("SELECT COUNT(*) AS n FROM hits").toArray()[0].n;
    return new Response("app " + u.pathname + " hits " + n);
  }
  async alarm(info) {
    if (await this.ctx.storage.get("failAlarm")) throw new Error("alarm failed on purpose");
    await this.ctx.storage.put("fired", ((await this.ctx.storage.get("fired")) || 0) + 1);
    console.log("alarm ran, retry " + info.retryCount);
  }
}
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS people (who TEXT)");
    // An alarm set before the object knows its name: sent on its first call
    ctx.blockConcurrencyWhile(async () => { if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(Date.now() + 5000); });
  }
  async join(who) {
    this.ctx.storage.sql.exec("INSERT INTO people VALUES (?)", who);
    console.log("joined " + who);
    return this.ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM people").toArray()[0].n;
  }
  async _secret() { return "no"; }
  async fetch(request) {
    return Response.json({ room: new URL(request.url).pathname, people: this.ctx.storage.sql.exec("SELECT who FROM people").toArray().map((r) => r.who) });
  }
}
`;

/** A company with the objects app deployed (preview and live). */
async function setup(opts: { companyId?: string; files?: Record<string, string>; name?: string } = {}) {
  const c = fakeCompany({ companyId: opts.companyId });
  const name = opts.name || "objs";
  for (const [p, content] of Object.entries(opts.files || { "index.js": OBJECTS_APP })) c.write(`apps/${name}/${p}`, content);
  const out = await c.apps.deploy({ name, goLive: true }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  const get = async (path: string, env: "preview" | "production" = "preview", init?: RequestInit) => c.apps.serve(name, env, new Request(`https://${name}--acme.openpolsia.app${path}`, init));
  const text = async (path: string, env: "preview" | "production" = "preview", init?: RequestInit) => {
    const r = await get(path, env, init);
    return { status: r.response.status, body: await r.response.text(), error: r.error };
  };
  /** What the edge sends an AppHost for a visitor (App "main") */
  const visitorSpec = async (env: "preview" | "production" = "preview"): Promise<HostSpec> => {
    const rec = await c.apps.record(name, env);
    const v = rec.version!;
    return { companyId: opts.companyId || "c1", app: name, key: v.host!.key, env, incarnation: v.host!.incarnation, cls: MAIN_CLASS, name: MAIN_OBJECT, versionId: v.id, loaderId: v.loaderId!, tier: rec.tier, classes: v.host!.classes };
  };
  const settle = async () => {
    await tick(10);
    await c.hosts.settle();
    c.apps.flushLogs();
  };
  return { c, name, get, text, visitorSpec, settle };
}

// ---------- Routing, env.OBJECTS, isolation ----------

await test("class App runs on its own AppHost (App \"main\"), preview and live apart; the exported classes are found", async () => {
  const t = await setup();
  try {
    assert.deepEqual(exportedClasses(OBJECTS_APP), ["App", "Room"]);
    assert.match((await t.text("/a", "preview", { method: "POST" })).body, /app \/a hits 1/);
    assert.match((await t.text("/b", "production", { method: "POST" })).body, /app \/b hits 1/, "live has its own database");
    assert.ok(t.c.hosts.hosts.has("c1:objs:preview:App:main") && t.c.hosts.hosts.has("c1:objs:production:App:main"));
    assert.equal(t.c.legacyFacets.running.size, 0, "nothing runs in the company DO");
    assert.deepEqual(JSON.parse((await t.text("/classes")).body), ["App", "Room"], "env.OBJECTS has a namespace per class; the internal binding is hidden");
    const regs = t.c.sql.exec("SELECT app, env, cls, name FROM app_object ORDER BY env").toArray();
    assert.deepEqual(regs.map((r: any) => `${r.env}:${r.cls}:${r.name}`), ["preview:App:main", "production:App:main"]);
  } finally {
    t.c.cleanup();
  }
});

await test("env.OBJECTS: other objects by name, through fetch and RPC methods, each with its own database; their log lines reach the app's logs", async () => {
  const t = await setup();
  try {
    assert.deepEqual(JSON.parse((await t.text("/room/r1?who=ann", "preview", { method: "POST" })).body), { n: 1 });
    assert.deepEqual(JSON.parse((await t.text("/room/r1?who=bob", "preview", { method: "POST" })).body), { n: 2 });
    assert.deepEqual(JSON.parse((await t.text("/room/r2?who=cy", "preview", { method: "POST" })).body), { n: 1 }, "another name, another object");
    assert.deepEqual(JSON.parse((await t.text("/room/r1")).body), { room: "/r1", people: ["ann", "bob"] });
    assert.ok(t.c.hosts.hosts.has("c1:objs:preview:Room:r1") && t.c.hosts.hosts.has("c1:objs:preview:Room:r2"));
    assert.match((await t.text("/bad-room")).body, /refused: .*no method/, "methods starting with _ (and runtime handlers) can't be called");
    await t.settle();
    const lines = readAppLogs(t.c.sql as any, { app: "objs", env: "preview" }).map((r) => r.text);
    assert.ok(lines.includes("call join: joined ann"), lines.join("\n"));
    assert.ok(lines.some((l) => /^Room r1: GET https?:\/\/room\/r1|^Room r1: GET \/r1 200/.test(l)), "request lines of env.OBJECTS fetches");
    const list = t.c.apps.list("acme").find((a) => a.name === "objs")!;
    assert.deepEqual(list.objects.preview.map((o) => `${o.cls}:${o.name}`), ["Room:r1", "Room:r2"]);
  } finally {
    t.c.cleanup();
  }
});

await test("isolation: env.OBJECTS reaches only the app's own classes; an AppHost refuses a request for another identity; companies and apps have their own AppHosts", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=ann", "preview", { method: "POST" });
    const spec = await t.visitorSpec();
    const objs = new (AppObjects as any)();
    objs.ctx = { props: { ...spec, cls: undefined, name: undefined } };
    objs.env = t.c.workerEnv;
    await assert.rejects(objs.call("Secret", "x", "f", []), /no Durable Object class "Secret"/);
    await assert.rejects(objs.call("Room", "../x", "join", []), /Invalid object name/);
    // A spec whose company differs from what the AppHost is
    const host = hostStub(t.c.workerEnv, spec, MAIN_CLASS, MAIN_OBJECT);
    const res = await host.op({ ...spec, app: "other" }, new Request("https://x/"));
    assert.equal(res.status, 500, "another app: refused");
    const res2 = await (host as any).op({ ...spec, name: "main", cls: "Room" }, new Request("https://x/"));
    assert.equal(res2.status, 500, "same AppHost, another object: refused");
    assert.match(await res2.text(), /another app object/);
    // Two companies with the same app: different AppHost names
    const t2 = await setup({ companyId: "c2" });
    try {
      await t2.text("/x", "preview", { method: "POST" });
      assert.ok(t2.c.hosts.hosts.has("c2:objs:preview:App:main") && !t2.c.hosts.hosts.has("c1:objs:preview:App:main"));
    } finally {
      t2.c.cleanup();
    }
  } finally {
    t.c.cleanup();
  }
});

// ---------- Real Durable Object behaviour in the facet ----------

await test("memory, the key-value API (with Dates) and SQL work in the object", async () => {
  const t = await setup();
  try {
    assert.deepEqual(JSON.parse((await t.text("/kv")).body), { mem: 1, date: true });
    assert.deepEqual(JSON.parse((await t.text("/kv")).body), { mem: 2, date: true }, "the instance stays in memory");
  } finally {
    t.c.cleanup();
  }
});

await test("alarms: setAlarm/getAlarm go to the AppHost (a facet can't have one); its alarm runs the object's alarm(); an error is thrown again (Cloudflare retries)", async () => {
  const t = await setup();
  try {
    const before = Date.now();
    const out = JSON.parse((await t.text("/alarm")).body);
    const hostAlarm = await t.c.hosts.storages.get("c1:objs:preview:App:main").getAlarm();
    assert.ok(hostAlarm >= before + 59_000 && hostAlarm === out.alarm, "the AppHost's own alarm, and getAlarm reads it");
    const host = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    await host.alarm({ retryCount: 0, isRetry: false });
    assert.deepEqual(JSON.parse((await t.text("/fired")).body), { fired: 1 });
    await t.text("/fail-alarm");
    await assert.rejects(host.alarm({ retryCount: 1, isRetry: true }), /alarm failed on purpose/);
    await t.settle();
    const lines = readAppLogs(t.c.sql as any, { app: "objs", env: "preview" }).map((r) => r.text);
    assert.ok(lines.includes("alarm: alarm ran, retry 0") && lines.some((l) => /alarm failed on purpose/.test(l)), lines.join("\n"));
    // An alarm set in a constructor (before the object knew its name) is set on its first call
    await t.text("/room/r9?who=z", "preview", { method: "POST" });
    await tick(20);
    assert.ok(Number(await t.c.hosts.storages.get("c1:objs:preview:Room:r9").getAlarm()) > before);
    // The app turned off: its objects' alarms do nothing
    t.c.apps.setDisabled("objs", true);
    await t.text("/kv").catch(() => {});
    await host.alarm({ retryCount: 0 });
  } finally {
    t.c.cleanup();
  }
});

// ---------- Limits ----------

await test("limits: each object's database (free 10 MB, paid 10 GB) is in the wrapper; over soft only GET/HEAD and crons pause, over hard nothing", async () => {
  // The paid limits are what the sandbox gets
  const t = await setup();
  try {
    await t.text("/x");
    const mod = t.c.calls.at(-1)!.code.modules[WRAPPER_MODULE].js as string;
    assert.ok(mod.includes(`const LIMIT = ${APP_OBJECT_LIMITS.paid.soft}, HARD = ${APP_OBJECT_LIMITS.paid.hard}`));
  } finally {
    t.c.cleanup();
  }
  // The wrapper itself, with small limits
  const { loader, cleanup } = fakeLoader();
  const facets = fakeFacets();
  try {
    const app = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const u = new URL(request.url);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS b (x BLOB)");
    if (request.method === "POST" || u.pathname === "/get-write") this.ctx.storage.sql.exec("INSERT INTO b VALUES (randomblob(70000))");
    if (u.pathname === "/get-delete") this.ctx.storage.sql.exec("DELETE FROM b WHERE rowid IN (SELECT rowid FROM b LIMIT 1)");
    if (u.pathname === "/kv") await this.ctx.storage.put("k", "v");
    return new Response("ok");
  }
  async add() { this.ctx.storage.sql.exec("INSERT INTO b VALUES (randomblob(10))"); return "added"; }
  async scheduled() {}
}`;
    const worker = loader.get("lim", () => ({ compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, modules: { "index.js": { js: app }, [WRAPPER_MODULE]: { js: wrapperSource({ soft: 100_000, hard: 300_000, classes: ["App"], appClass: true }) } }, env: {} }));
    const f = facets.facets.get("lim", () => ({ class: worker.getDurableObjectClass("App") }));
    const post = () => f.fetch(new Request("https://x/", { method: "POST" }));
    assert.equal((await post()).status, 200);
    let status = 200;
    for (let i = 0; i < 4 && status === 200; i++) status = (await post()).status;
    assert.equal(status, 507, "over the soft limit: writes refused");
    assert.equal((await f.fetch(new Request("https://x/"))).status, 200, "reads still served (CREATE TABLE IF NOT EXISTS of a table that exists is no write)");
    const cron = await f.fetch(new Request("https://x/", { method: "POST", headers: { [OP_HEADER]: SCHEDULED_OP }, body: "{}" }));
    assert.match(JSON.stringify(await cron.json()), /crons pause/);
    // The soft limit holds for every way in: a GET handler that writes, the
    // key-value API, an RPC method; deleting works
    assert.equal((await f.fetch(new Request("https://x/get-write"))).status, 500, "a GET that writes fails");
    assert.equal((await f.fetch(new Request("https://x/kv"))).status, 500, "a key-value put too");
    const call = await (f as any).__openpolsiaCall("add", [], "lim", "");
    assert.match(String(call.error), /database is full/, "an RPC method that writes");
    assert.equal((await f.fetch(new Request("https://x/get-delete"))).status, 200, "deleting works");
  } finally {
    cleanup();
  }
});

await test("limits: objects per company (App \"main\" free; none else on the free plan; extra objects read-only after a downgrade)", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    const app = t.c.sql.exec("SELECT created_at FROM app WHERE name = 'objs'").toArray()[0] as any;
    // Fill the company up to its limit
    t.c.db.exec("BEGIN");
    const ins = t.c.db.prepare("INSERT INTO app_object (app, env, cls, name, incarnation, created_at) VALUES ('objs', 'preview', 'Room', ?, ?, 'x')");
    for (let i = 0; i < APP_OBJECT_LIMITS.paid.objects; i++) ins.run(`fill-${i}`, app.created_at);
    t.c.db.exec("COMMIT");
    const r = await t.c.apps.registerObject("objs", "preview", "Room", "one-too-many", app.created_at);
    assert.match(String((r as any).error), /10,000 Durable Objects, the limit/);
    assert.match((await t.text("/room/one-too-many?who=x", "preview", { method: "POST" })).body, /This app ran into an error|limit/);
    assert.deepEqual(await t.c.apps.registerObject("objs", "preview", "App", "main", app.created_at), { ok: true }, "main always");
    // The free plan: no new objects, and an existing one is read-only (its data kept)
    const spec = await t.visitorSpec();
    (t.c.apps as any).o.isPaid = async () => false;
    (t.c.apps as any).paidCache = null;
    assert.match(String(((await t.c.apps.registerObject("objs", "preview", "Room", "new-one", app.created_at)) as any).error), /need the trial or subscription/);
    const room = hostStub(t.c.workerEnv, spec, "Room", "r1");
    const roomSpec = { ...spec, cls: "Room", name: "r1", tier: "free" as const };
    const w = await room.fetch(withSpec(new Request("https://x/r1", { method: "POST" }), roomSpec));
    assert.equal(w.status, 403, "writes refused: " + w.status + " " + (await w.clone().text()));
    const read = await room.fetch(withSpec(new Request("https://x/r1"), roomSpec));
    assert.equal(read.status, 200, "reads served");
    assert.deepEqual((await read.json()).people, ["a"], "data kept");
  } finally {
    t.c.cleanup();
  }
});

await test("load shedding: a busy object answers 503 at once (Retry-After) instead of queueing; internal operations aren't shed", async () => {
  const t = await setup();
  const was = HOST_LIMITS.maxInFlight;
  try {
    await t.text("/x");
    HOST_LIMITS.maxInFlight = 2;
    const spec = await t.visitorSpec();
    const host = hostStub(t.c.workerEnv, spec, MAIN_CLASS, MAIN_OBJECT);
    const all = await Promise.all([1, 2, 3, 4].map(() => host.fetch(withSpec(new Request("https://objs--acme.openpolsia.app/slow"), spec))));
    const statuses = all.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 503, 503]);
    const busy = all.find((r) => r.status === 503)!;
    assert.equal(busy.headers.get("retry-after"), "1");
    // The company DO's own operations go through anyway
    const ops = await Promise.all([1, 2, 3].map(() => t.c.apps.queryDb({ name: "objs", env: "preview", sql: "SELECT 1 AS one" })));
    assert.ok(ops.every((o: any) => Array.isArray(o.rows)), JSON.stringify(ops));
  } finally {
    HOST_LIMITS.maxInFlight = was;
    t.c.cleanup();
  }
});

// ---------- Scripts, queries, deletes on AppHosts ----------

await test("scripts and queries on any object (className/objectName), on its AppHost; restore points per object", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=ann", "preview", { method: "POST" });
    await t.text("/room/r1?who=bob", "production", { method: "POST" });
    t.c.write("apps/objs/scripts/upper.sql", "UPDATE people SET who = upper(who);");
    const run = (await t.c.apps.runScript({ app: "objs", script: "scripts/upper.sql", env: "preview", className: "Room", objectName: "r1" }, "test", "acme")) as any;
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.equal(run.object, "Room/r1");
    const q = (await t.c.apps.queryDb({ name: "objs", env: "preview", sql: "SELECT who FROM people", className: "Room", objectName: "r1" })) as any;
    assert.deepEqual(q.rows, [{ who: "ANN" }]);
    const live = (await t.c.apps.runScript({ app: "objs", script: "scripts/upper.sql", env: "production", className: "Room", objectName: "r1" }, "test", "acme")) as any;
    assert.equal(live.ok, true, JSON.stringify(live));
    assert.ok(live.restorePoint, "a restore point in that object");
    const q2 = (await t.c.apps.queryDb({ name: "objs", env: "production", sql: "SELECT who FROM people", className: "Room", objectName: "r1" })) as any;
    assert.deepEqual(q2.rows, [{ who: "BOB" }]);
    const none = (await t.c.apps.queryDb({ name: "objs", env: "preview", sql: "SELECT 1", className: "Room", objectName: "nobody" })) as any;
    assert.match(none.error, /has no object Room "nobody" yet/);
    const main = (await t.c.apps.queryDb({ name: "objs", env: "preview", sql: "SELECT COUNT(*) AS n FROM sqlite_master" })) as any;
    assert.ok(Array.isArray(main.rows), "App main by default");
  } finally {
    t.c.cleanup();
  }
});

await test("deleting an app deletes its objects; a new app of the same name starts empty (another incarnation)", async () => {
  const t = await setup();
  try {
    await t.text("/a", "preview", { method: "POST" });
    await t.text("/room/r1?who=ann", "preview", { method: "POST" });
    await deleteForGood(t.c, "objs");
    await tick(20);
    assert.equal(t.c.hosts.storages.get("c1:objs:preview:App:main").sql.exec("SELECT COUNT(*) AS n FROM host_identity").toArray()[0].n, 0);
    assert.ok(!t.c.facets.storages.has("objs:preview") && !t.c.facets.storages.has("objs:preview:Room:r1"), "their databases are gone");
    assert.equal(t.c.sql.exec("SELECT COUNT(*) AS n FROM app_object").toArray()[0].n, 0);
    await new Promise((r) => setTimeout(r, 5));
    t.c.write("apps/objs/index.js", OBJECTS_APP);
    await t.c.apps.deploy({ name: "objs", goLive: true }, "acme");
    assert.match((await t.text("/b", "preview", { method: "POST" })).body, /hits 1$/, "empty again");
  } finally {
    t.c.cleanup();
  }
});

// ---------- Moving old databases out of the company DO ----------

/** An app whose preview database is still a facet of the company DO, with
 *  rows (rowid gaps, a table referenced by a foreign key that sorts after
 *  the table referencing it, blobs), restore points and key-value pairs of
 *  many types in it. */
async function legacy(opts: { kv?: Record<string, unknown>; auto?: boolean } = {}) {
  const t = await setup({ name: "old" });
  if (opts.auto) t.c.workerEnv.APP_DB_MOVES_AUTO = "true";
  const storage = fakeStorage();
  t.c.legacyFacets.storages.set("old:preview", storage);
  const sql = storage.sql;
  sql.exec("CREATE TABLE hits (path TEXT)");
  sql.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT, data BLOB)");
  sql.exec("CREATE INDEX notes_body ON notes (body)");
  for (let i = 0; i < 2500; i++) sql.exec("INSERT INTO notes (body, data) VALUES (?, randomblob(40))", "note " + i);
  sql.exec("INSERT INTO hits VALUES ('/old')");
  // A rowid table (no INTEGER PRIMARY KEY) with gaps; another table refers
  // to its rowids by value
  sql.exec("CREATE TABLE tags (label TEXT)");
  for (let i = 0; i < 6; i++) sql.exec("INSERT INTO tags (label) VALUES (?)", "t" + i);
  sql.exec("DELETE FROM tags WHERE rowid IN (2, 4)");
  // Foreign keys: "a_items" references "z_lists" (created later, sorts later)
  sql.exec("CREATE TABLE z_lists (id INTEGER PRIMARY KEY, name TEXT)");
  sql.exec("CREATE TABLE a_items (id INTEGER PRIMARY KEY, list INTEGER NOT NULL REFERENCES z_lists(id), what TEXT)");
  sql.exec("INSERT INTO z_lists VALUES (1, 'groceries'), (2, 'chores')");
  sql.exec("INSERT INTO a_items VALUES (1, 2, 'sweep'), (2, 1, 'milk')");
  sql.exec("CREATE TABLE _openpolsia_backups (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, objects TEXT NOT NULL, seq TEXT NOT NULL)");
  await storage.put({
    settings: { theme: "dark", since: new Date(5), nested: [1, { deep: new Map([["k", new Set([1, 2])]]) }] },
    counter: 7,
    typed: new Uint16Array([1, 2, 65535]),
    buf: new Uint8Array([9, 8, 7]).buffer,
    re: /ab+c/gi,
    big: 12345678901234567890n,
    odd: { negZero: -0, nan: NaN, inf: -Infinity, nothing: undefined },
    ...(opts.kv || {})
  });
  t.c.sql.exec("UPDATE app SET db_home_preview = NULL WHERE name = 'old'");
  t.c.apps.recordsChanged();
  return { ...t, storage };
}

await test("move (admin): copied with rowids, foreign key order and typed key-value pairs, verified by checksums on both sides, switched; the old facet is kept 7 days, then swept", async () => {
  const t = await legacy();
  try {
    const out = (await t.c.apps.moveLater("old", "preview", true)) as any;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual([out.tables, out.rows, out.kv], [6, 2509, 7]);
    assert.match(out.checksum, /^[0-9a-f]{64}$/);
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, "host");
    assert.equal((await t.c.apps.record("old", "preview")).version!.home, "host");
    const moved = t.c.facets.storages.get("old:preview");
    assert.equal(moved.sql.exec("SELECT COUNT(*) AS n FROM notes").toArray()[0].n, 2500);
    assert.deepEqual(moved.sql.exec("SELECT rowid AS r, label FROM tags ORDER BY rowid").toArray().map((r: any) => `${r.r}:${r.label}`), ["1:t0", "3:t2", "5:t4", "6:t5"], "rowids (with their gaps) kept");
    assert.deepEqual(moved.sql.exec("SELECT what FROM a_items ORDER BY id").toArray().map((r: any) => r.what), ["sweep", "milk"], "rows referencing a later table");
    assert.equal(moved.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'notes_body'").toArray()[0].n, 1, "indexes");
    assert.equal(Number(moved.sql.exec("SELECT seq FROM sqlite_sequence WHERE name = 'notes'").toArray()[0].seq), 2500, "the sequence");
    const settings = await moved.get("settings");
    assert.ok(settings.since instanceof Date && settings.nested[1].deep instanceof Map && settings.nested[1].deep.get("k") instanceof Set, "Date, Map, Set, nested");
    const typed = await moved.get("typed");
    assert.ok(typed instanceof Uint16Array && typed[2] === 65535, "a typed array keeps its kind");
    assert.ok((await moved.get("buf")) instanceof ArrayBuffer);
    const re = await moved.get("re");
    assert.ok(re instanceof RegExp && re.flags === "gi" && re.source === "ab+c");
    assert.equal(await moved.get("big"), 12345678901234567890n);
    const odd = await moved.get("odd");
    assert.ok(Object.is(odd.negZero, -0) && Number.isNaN(odd.nan) && odd.inf === -Infinity && "nothing" in odd && odd.nothing === undefined);
    // The old facet is kept (retired), deleted by the sweep after 7 days
    assert.ok(t.c.legacyFacets.storages.has("old:preview"), "kept for now");
    assert.equal(t.c.apps.sweepRetiredFacets(), 0);
    assert.equal(t.c.apps.sweepRetiredFacets(Date.now() + 8 * 86400_000), 1);
    assert.ok(!t.c.legacyFacets.storages.has("old:preview"), "deleted after 7 days");
    assert.match((await t.text("/x", "preview", { method: "POST" })).body, /hits 2/, "the app goes on with its data, on its AppHost");
    assert.equal((t.c.apps.moveLog() as any[])[0].ok, 1);
    assert.deepEqual(await t.c.apps.moveAllDatabases(), [], "idempotent: nothing left to move");
  } finally {
    t.c.cleanup();
  }
});

await test("move: automatic moves are off until APP_DB_MOVES_AUTO; until then the app runs on its old facet; with it, a request starts the move", async () => {
  const t = await legacy();
  try {
    assert.equal((await t.c.apps.record("old", "preview")).version!.home, "company", "a record doesn't start a move");
    assert.match((await t.text("/y", "preview", { method: "POST" })).body, /app \/y hits 2/, "served by the old facet");
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, null);
    assert.equal((t.c.apps.moveLog() as any[]).length, 0);
    t.c.workerEnv.APP_DB_MOVES_AUTO = "true";
    const r = await t.text("/z", "preview", { method: "POST" });
    assert.equal(r.status, 503, "the request that started it waits outside");
    assert.match(r.body, /being upgraded/);
    await (t.c.apps as any).moves.get("old:preview");
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, "host");
  } finally {
    t.c.cleanup();
  }
});

await test("move: while it copies, every visitor request (GET too) gets a 503 with Retry-After; the company DO's operations wait for it", async () => {
  const t = await legacy();
  try {
    const apps = t.c.apps as any;
    const real = apps.legacyFetch.bind(apps);
    apps.legacyFetch = async (...a: any[]) => {
      if (a[3].headers.get(OP_HEADER) === "export") await tick(100);
      return real(...a);
    };
    const move = t.c.apps.moveLater("old", "preview", true)!;
    for (const init of [{ method: "POST" }, { method: "GET" }, { method: "HEAD" }, { method: "GET", headers: { upgrade: "websocket" } }]) {
      const r = await t.get("/z", "preview", init);
      assert.equal(r.response.status, 503, init.method);
      assert.equal(r.response.headers.get("retry-after"), "30");
    }
    assert.equal((await t.c.apps.record("old", "preview")).version!.home, "moving", "the edge's record sends visitors to the company DO meanwhile");
    const q = (await t.c.apps.queryDb({ name: "old", env: "preview", sql: "SELECT COUNT(*) AS n FROM notes" })) as any;
    assert.equal(q.rows[0].n, 2500, "the query waited for the move, then ran on the AppHost");
    assert.equal(((await move) as any).ok, true);
    const legacyRows = t.storage.sql.exec("SELECT COUNT(*) AS n FROM hits").toArray()[0].n;
    assert.equal(legacyRows, 1, "nothing was written to the old facet during the copy");
  } finally {
    t.c.cleanup();
  }
});

await test("move: a checksum that differs aborts it and rolls back (the copy is deleted, the app stays on its old facet)", async () => {
  const t = await legacy();
  try {
    const apps = t.c.apps as any;
    const realSides = apps.moveSides.bind(apps);
    apps.moveSides = async (...a: any[]) => {
      const s = await realSides(...a);
      const send = s.host.send;
      s.host.send = async (op: string, body: any) => {
        // A row changes in the copy after the import (as a lost write would)
        if (op === "checksum") t.c.facets.storages.get("old:preview").sql.exec("UPDATE notes SET body = 'changed' WHERE id = 7");
        return send(op, body);
      };
      return s;
    };
    const out = (await t.c.apps.moveLater("old", "preview", true)) as any;
    assert.equal(out.ok, false);
    assert.match(out.error, /notes differs from the original \(checksum\)/);
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, null);
    assert.ok(!t.c.facets.storages.has("old:preview"), "the copy is deleted");
    assert.equal(t.storage.sql.exec("SELECT body FROM notes WHERE id = 7").toArray()[0].body, "note 6", "the original untouched");
    assert.match((await t.text("/w", "preview", { method: "POST" })).body, /app \/w hits 2/, "the app keeps working on its old facet");
  } finally {
    t.c.cleanup();
  }
});

await test("move: a key-value value that can't be copied exactly (an Error, a value that refers to itself) is refused with its key, and rolled back", async () => {
  const loop: any = { a: 1 };
  loop.self = loop;
  for (const bad of [new Error("x"), loop]) {
    const t = await legacy({ kv: { bad } });
    try {
      const out = (await t.c.apps.moveLater("old", "preview", true)) as any;
      assert.equal(out.ok, false);
      assert.match(out.error, /key "bad" can't be moved: (a Error|a value that refers to itself)/);
      assert.ok(t.c.legacyFacets.storages.has("old:preview"));
    } finally {
      t.c.cleanup();
    }
  }
});

await test("move fails: retries back off (10, 20 min) and stop after 3 failures until an admin moves it; never from visitors while automatic moves are off", async () => {
  const t = await legacy({ kv: { bad: new Error("x") }, auto: true });
  try {
    const failures = () => t.c.sql.exec("SELECT db_move_failures AS n FROM app WHERE name = 'old'").toArray()[0].n;
    const back = (min: number) => t.c.sql.exec("UPDATE app SET db_move_at = ? WHERE name = 'old'", new Date(Date.now() - min * 60_000).toISOString());
    assert.equal(((await t.c.apps.moveLater("old", "preview")) as any).ok, false);
    assert.equal(failures(), 1);
    assert.equal(t.c.apps.moveLater("old", "preview"), null, "not again at once");
    back(11);
    assert.equal(((await t.c.apps.moveLater("old", "preview")!) as any).ok, false);
    assert.equal(failures(), 2);
    back(11);
    assert.equal(t.c.apps.moveLater("old", "preview"), null, "20 minutes after the second");
    back(21);
    await t.c.apps.moveLater("old", "preview");
    assert.equal(failures(), 3);
    back(10_000);
    assert.equal(t.c.apps.moveLater("old", "preview"), null, "stopped after 3 failures");
    assert.match((await t.text("/v", "preview", { method: "POST" })).body, /hits 2/, "visitors are served by the old facet, no move started");
    assert.ok(t.c.apps.moveLater("old", "preview", true), "an admin can still move it");
  } finally {
    t.c.cleanup();
  }
});

await test("move back (admin): the AppHost's data is copied back over the kept old facet and verified; automatic moves stop for it", async () => {
  const t = await legacy();
  try {
    assert.equal(((await t.c.apps.moveLater("old", "preview", true)) as any).ok, true);
    await t.text("/after-move", "preview", { method: "POST" });
    const back = t.c.apps.moveBack("old", "preview");
    const out = ("error" in back ? back : await back) as any;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, null);
    assert.match((await t.text("/x", "preview", { method: "POST" })).body, /hits 3/, "on the old facet, with what was written on the AppHost");
    t.c.workerEnv.APP_DB_MOVES_AUTO = "true";
    assert.equal(t.c.apps.moveLater("old", "preview"), null, "no automatic move again");
    assert.match(String((t.c.apps.moveBack("old", "preview") as any).error), /isn't on its AppHost/);
  } finally {
    t.c.cleanup();
  }
});

await test("copyDatabase: tables in foreign key order; a verify mismatch throws", async () => {
  assert.deepEqual(foreignKeyOrder(["a_items", "m", "z_lists"], { a_items: ["z_lists"], m: ["m"], z_lists: [] }), ["m", "z_lists", "a_items"]);
  assert.deepEqual(foreignKeyOrder(["a", "b"], { a: ["b"], b: ["a"] }), ["a", "b"], "a cycle keeps the order");
  const src = {
    send: async (op: string, b: any) =>
      op === "export" && !b.table && !b.kv
        ? { objects: [{ type: "table", name: "t", sql: "CREATE TABLE t (x)" }], deps: {}, counts: { t: 2 }, kv: 0 }
        : op === "export" && b.table
          ? { columns: ["x"], rows: [[1]], next: null }
          : op === "checksum"
            ? { tables: { t: { rows: 2, sha: "a" } }, kv: { n: 0, sha: "" } }
            : { entries: [], next: null }
  };
  const dst = { send: async (op: string) => (op === "checksum" ? { tables: { t: { rows: 1, sha: "b" } }, kv: { n: 0, sha: "" } } : { ok: true }) };
  await assert.rejects(copyDatabase(src as any, dst as any), /verify: table t has 1 rows in the copy, 2 in the original/);
});

// ---------- Review fixes: incarnations, proofs, limits, alarms ----------

await test("a re-created app is never wiped by a stale request of the old app or by a sweep of its delete", async () => {
  const t = await setup();
  try {
    await t.text("/a", "preview", { method: "POST" });
    const oldSpec = await t.visitorSpec();
    await deleteForGood(t.c, "objs");
    await tick(20);
    await new Promise((r) => setTimeout(r, 5));
    t.c.write("apps/objs/index.js", OBJECTS_APP);
    await t.c.apps.deploy({ name: "objs", goLive: true }, "acme");
    assert.match((await t.text("/b", "preview", { method: "POST" })).body, /hits 1$/);
    const host = hostStub(t.c.workerEnv, oldSpec, MAIN_CLASS, MAIN_OBJECT);
    // A request of the old incarnation (in flight from before the delete)
    const stale = await host.fetch(withSpec(new Request("https://objs--acme.openpolsia.app/c", { method: "POST" }), oldSpec));
    assert.equal(stale.status, 403, "refused: the company DO says that app is gone");
    // A sweep of the old app's objects
    assert.equal(await host.destroy(oldSpec.incarnation), false, "no-op: the AppHost belongs to the new app");
    assert.match((await t.text("/d", "preview", { method: "POST" })).body, /hits 2$/, "the new app's data is intact");
    // A sweep of its own incarnation does wipe
    const now = await t.visitorSpec();
    assert.equal(await host.destroy(now.incarnation), true);
  } finally {
    t.c.cleanup();
  }
});

await test("a facet that can't be deleted keeps the old identity: the new incarnation isn't registered on that object", async () => {
  const t = await setup();
  try {
    await t.text("/a", "preview", { method: "POST" });
    const spec = await t.visitorSpec();
    const id = `c1:objs:preview:App:main`;
    const host = t.c.hosts.hosts.get(id);
    // The app is deleted and made again; deleting the old facet fails once
    (host as any).host.facets.delete = () => {
      throw new Error("facet delete failed");
    };
    t.c.sql.exec("UPDATE app SET created_at = '2030-01-01T00:00:00.000Z' WHERE name = 'objs'");
    t.c.apps.recordsChanged();
    const res = await host.op({ ...spec, incarnation: "2030-01-01T00:00:00.000Z" }, new Request("https://x/"));
    assert.equal(res.status, 500);
    assert.match(await res.text(), /old data couldn't be deleted/);
    const row = t.c.hosts.storages.get(id).sql.exec("SELECT incarnation FROM host_identity").toArray()[0] as any;
    assert.equal(row.incarnation, spec.incarnation, "the old identity stays");
  } finally {
    t.c.cleanup();
  }
});

await test("a script's proof is per object: a preview run on Room r1 doesn't let production run it on Room r2", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    await t.text("/room/r1?who=a", "production", { method: "POST" });
    await t.text("/room/r2?who=b", "production", { method: "POST" });
    t.c.write("apps/objs/scripts/upper.sql", "UPDATE people SET who = upper(who);");
    const pre = (await t.c.apps.runScript({ app: "objs", script: "scripts/upper.sql", env: "preview", className: "Room", objectName: "r1" }, "t", "acme")) as any;
    assert.equal(pre.ok, true);
    const other = (await t.c.apps.runScript({ app: "objs", script: "scripts/upper.sql", env: "production", className: "Room", objectName: "r2" }, "t", "acme")) as any;
    assert.equal(other.preview_required, true, JSON.stringify(other));
    const same = (await t.c.apps.runScript({ app: "objs", script: "scripts/upper.sql", env: "production", className: "Room", objectName: "r1" }, "t", "acme")) as any;
    assert.equal(same.ok, true, JSON.stringify(same));
  } finally {
    t.c.cleanup();
  }
});

await test("the company's total: past it the objects are \"full\" (only deleting works, also through RPC), no new objects; read-only objects on the free plan refuse writes through RPC too", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    const app = t.c.sql.exec("SELECT created_at FROM app WHERE name = 'objs'").toArray()[0] as any;
    t.c.apps.noteObjectSize("objs", "preview", "Room", "r1", APP_OBJECT_LIMITS.paid.total + 1);
    const rec = await t.c.apps.record("objs", "preview");
    assert.equal(rec.full, true);
    assert.match(String(((await t.c.apps.registerObject("objs", "preview", "Room", "new", app.created_at)) as any).error), /together, the limit/);
    const r = await t.text("/room/r1?who=b", "preview", { method: "POST" });
    assert.match(r.body, /This app ran into an error/, "a write through RPC is refused");
    await t.settle();
    assert.ok(readAppLogs(t.c.sql as any, { app: "objs", env: "preview" }).some((l) => /database is full/.test(l.text)));
    assert.deepEqual(JSON.parse((await t.text("/room/r1")).body).people, ["a"], "reads work");
    t.c.apps.noteObjectSize("objs", "preview", "Room", "r1", 1000);
    assert.equal((await t.c.apps.record("objs", "preview")).full, undefined, "below the total again");
    // Free plan: a Room is read-only, also through RPC
    const spec = await t.visitorSpec();
    const room = hostStub(t.c.workerEnv, spec, "Room", "r1");
    await assert.rejects(room.call({ ...spec, cls: "Room", name: "r1", tier: "free" }, "join", ["c"]), /read-only/);
    assert.equal(await room.call({ ...spec, cls: "Room", name: "r1", tier: "paid" }, "join", ["c"]), 2, "paid again: writes work");
  } finally {
    t.c.cleanup();
  }
});

await test("an alarm that can't run now (no plan, turned off) comes back in an hour; a deleted app's alarm is dropped", async () => {
  const t = await setup();
  try {
    await t.text("/alarm");
    const id = "c1:objs:preview:App:main";
    const host = t.c.hosts.hosts.get(id);
    const storage = t.c.hosts.storages.get(id);
    t.c.apps.setDisabled("objs", true);
    const before = Date.now();
    await host.alarm({ retryCount: 0 });
    assert.ok(Number(await storage.getAlarm()) >= before + 3_590_000, "rescheduled about an hour later");
    t.c.apps.setDisabled("objs", false);
    assert.deepEqual(JSON.parse((await t.text("/fired")).body), { fired: 0 }, "it didn't run");
    await storage.deleteAlarm();
    await deleteForGood(t.c, "objs");
    await tick(20);
    await host.alarm({ retryCount: 0 });
    assert.equal(await storage.getAlarm(), null, "dropped");
  } finally {
    t.c.cleanup();
  }
});

await test("the AppHost's busy header never reaches a visitor", async () => {
  const res = adjustHeaders(new Response("busy", { status: 503, headers: { "x-openpolsia-busy": "1", "retry-after": "1" } }));
  assert.equal(res.headers.get("x-openpolsia-busy"), null);
  assert.equal(res.headers.get("retry-after"), "1");
});

// ---------- Re-review: freezing, checksums, the guard, classes gone ----------

await test("an app whose database hasn't moved: env.OBJECTS.App.get(\"main\") can't make a second database on an AppHost", async () => {
  const t = await legacy();
  try {
    const spec = await t.visitorSpec();
    const objs = new (AppObjects as any)();
    objs.ctx = { props: { ...spec, cls: undefined, name: undefined } };
    objs.env = t.c.workerEnv;
    const res = await objs.fetch(new Request("https://x/", { method: "POST", headers: { "x-openpolsia-object-target": "App/main" } }));
    assert.equal(res.status, 403);
    assert.match(await res.text(), /hasn't moved to its own Durable Object yet/);
    await assert.rejects(objs.call("App", "main", "anything", []), /hasn't moved/);
    assert.equal(t.c.sql.exec("SELECT COUNT(*) AS n FROM app_object WHERE app = 'old' AND cls = 'App'").toArray()[0].n, 0);
    assert.equal(t.c.hosts.storages.get("c1:old:preview:App:main").sql.exec("SELECT COUNT(*) AS n FROM host_identity").toArray()[0].n, 0, "nothing registered");
  } finally {
    t.c.cleanup();
  }
});

await test("move: a write to the original between the checksums aborts it (the original is checked again after the copy); a request that waited past the move's start is refused right before the old facet", async () => {
  const t = await legacy();
  try {
    const apps = t.c.apps as any;
    const realSides = apps.moveSides.bind(apps);
    let checksums = 0;
    apps.moveSides = async (...a: any[]) => {
      const s = await realSides(...a);
      const send = s.legacy.send;
      s.legacy.send = async (op: string, body: any) => {
        const out = await send(op, body);
        // Right after the original's first checksum, a write lands in it
        if (op === "checksum" && ++checksums === 1) t.storage.sql.exec("INSERT INTO hits VALUES ('/sneaked-in')");
        return out;
      };
      return s;
    };
    const out = (await t.c.apps.moveLater("old", "preview", true)) as any;
    assert.equal(out.ok, false);
    assert.match(out.error, /the original changed during the copy/);
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, null, "not switched");
    // A request that got past the first check while a move started
    apps.moveSides = realSides;
    const a = apps.app("old");
    const v = apps.version(a.preview_version);
    const realLegacy = apps.legacyFetch.bind(apps);
    apps.legacyFetch = async (...x: any[]) => {
      if (x[3].headers.get(OP_HEADER) === "export") await tick(60);
      return realLegacy(...x);
    };
    const move = t.c.apps.moveLater("old", "preview", true)!;
    const late = await realLegacy(a, "preview", v, new Request("https://old--acme.openpolsia.app/late", { method: "POST" }));
    assert.equal(late.status, 503, "refused synchronously before the facet");
    assert.equal(((await move) as any).ok, true);
  } finally {
    t.c.cleanup();
  }
});

await test("move: the old facet is frozen in its own storage before the copy and stays frozen; requests, RPC calls, WebSocket messages and alarms are refused; a rollback unfreezes it", async () => {
  const t = await legacy();
  try {
    assert.equal(((await t.c.apps.moveLater("old", "preview", true)) as any).ok, true);
    const apps = t.c.apps as any;
    const a = apps.app("old");
    const v = apps.version(a.preview_version);
    const res = await apps.legacyFetch(a, "preview", v, new Request("https://old--acme.openpolsia.app/x", { method: "POST" }));
    assert.equal(res.status, 503, "a request to the retired facet");
    assert.equal(t.storage.sql.exec("SELECT COUNT(*) AS n FROM _openpolsia_frozen").toArray()[0].n, 1, "the flag is in its own database");
    const inst = await t.c.legacyFacets.running.get("old:preview").inst;
    const closed: unknown[] = [];
    await inst.webSocketMessage({ close: (...c: unknown[]) => closed.push(c) }, "hello");
    assert.deepEqual(closed, [[1012, "This app is being upgraded"]], "a hibernated socket's message closes it");
    assert.match(String((await inst.__openpolsiaCall("fetch", [], "main", "")).error), /being upgraded|no method/);
    assert.equal((await inst.__openpolsiaAlarm({ retryCount: 0 }, "main", "")).paused, "frozen");
    assert.equal(t.storage.sql.exec("SELECT COUNT(*) AS n FROM hits").toArray()[0].n, 1, "nothing written");
  } finally {
    t.c.cleanup();
  }
  // A failed move unfreezes the old facet (it is the app's database again)
  const f = await legacy({ kv: { bad: new Error("x") } });
  try {
    assert.equal(((await f.c.apps.moveLater("old", "preview", true)) as any).ok, false);
    assert.equal(f.storage.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_openpolsia_frozen'").toArray()[0].n, 0);
    assert.match((await f.text("/w", "preview", { method: "POST" })).body, /hits 2/);
  } finally {
    f.c.cleanup();
  }
});

await test("move back: the AppHost is frozen first and stays frozen; stale edge requests and env.OBJECTS calls can't write to it", async () => {
  const t = await legacy();
  try {
    assert.equal(((await t.c.apps.moveLater("old", "preview", true)) as any).ok, true);
    const spec = await t.visitorSpec();
    const back = t.c.apps.moveBack("old", "preview");
    assert.equal(((await back) as any).ok, true);
    const host = hostStub(t.c.workerEnv, spec, MAIN_CLASS, MAIN_OBJECT);
    const stale = await host.fetch(withSpec(new Request("https://old--acme.openpolsia.app/stale", { method: "POST" }), spec));
    assert.equal(stale.status, 503, "a stale edge record's request");
    await assert.rejects(host.call(spec, "anything", []), /being upgraded/);
    assert.match((await t.text("/x", "preview", { method: "POST" })).body, /hits 2/, "the app runs on its old facet");
  } finally {
    t.c.cleanup();
  }
});

await test("checksums see types: a value whose type changed in the copy (text to blob) fails the move; Infinity and -0 are copied as they are", async () => {
  const t = await legacy();
  try {
    t.storage.sql.exec("CREATE TABLE nums (x)");
    t.storage.sql.exec("INSERT INTO nums VALUES (9e999), (-9e999), (-0.0), (1.0), (1)");
    const apps = t.c.apps as any;
    const realSides = apps.moveSides.bind(apps);
    apps.moveSides = async (...a: any[]) => {
      const s = await realSides(...a);
      const send = s.host.send;
      s.host.send = async (op: string, body: any) => {
        if (op === "checksum") t.c.facets.storages.get("old:preview").sql.exec("UPDATE notes SET body = CAST(body AS BLOB) WHERE id = 3");
        return send(op, body);
      };
      return s;
    };
    const bad = (await t.c.apps.moveLater("old", "preview", true)) as any;
    assert.equal(bad.ok, false);
    assert.match(bad.error, /notes differs from the original \(checksum\)/);
    apps.moveSides = realSides;
    t.c.sql.exec("UPDATE app SET db_move_failures = 0 WHERE name = 'old'");
    const ok = (await t.c.apps.moveLater("old", "preview", true)) as any;
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const moved = t.c.facets.storages.get("old:preview");
    assert.deepEqual(moved.sql.exec("SELECT quote(x) AS q FROM nums ORDER BY rowid").toArray().map((r: any) => r.q), t.storage.sql.exec("SELECT quote(x) AS q FROM nums ORDER BY rowid").toArray().map((r: any) => r.q));
    const xs = moved.sql.exec("SELECT x FROM nums ORDER BY rowid").toArray().map((r: any) => r.x);
    assert.ok(xs[0] === Infinity && xs[1] === -Infinity, "Infinity kept");
  } finally {
    t.c.cleanup();
  }
});

await test("the write guard: every statement of an exec, PRAGMA x = y, a transaction's put; a script's own calls are unguarded but ordinary requests at the same time aren't", async () => {
  const { loader, cleanup } = fakeLoader();
  const facets = fakeFacets();
  try {
    const app = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const p = new URL(request.url).pathname;
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS b (x BLOB)");
    if (p === "/fill") sql.exec("INSERT INTO b VALUES (randomblob(150000))");
    if (p === "/multi") sql.exec("SELECT 1; INSERT INTO b VALUES (randomblob(10))");
    if (p === "/pragma") sql.exec("PRAGMA user_version = 7");
    if (p === "/txn") await this.ctx.storage.transaction(async (txn) => { await txn.put("k", "v"); });
    return new Response("ok");
  }
}`;
    const script = `export default async function (db) { await new Promise((r) => setTimeout(r, 60)); db.exec("INSERT INTO b VALUES (randomblob(10))"); return "done"; }`;
    const worker = loader.get("guard", () => ({
      compatibilityDate: "2026-11-01",
      mainModule: WRAPPER_MODULE,
      modules: { "index.js": { js: app }, "scripts/s.js": { js: script }, [WRAPPER_MODULE]: { js: wrapperSource({ soft: 100_000, hard: 10_000_000, classes: ["App"], appClass: true, scriptPath: "scripts/s.js" }) } },
      env: {}
    }));
    const f = facets.facets.get("guard", () => ({ class: worker.getDurableObjectClass("App") }));
    const get = async (p: string) => (await f.fetch(new Request("https://x" + p))).status;
    assert.equal(await get("/fill"), 200);
    assert.equal(await get("/multi"), 500, "the INSERT after a SELECT in one exec");
    assert.equal(await get("/pragma"), 500, "PRAGMA x = y");
    assert.equal(await get("/txn"), 500, "a transaction's put");
    // A JS script runs (its own calls unguarded) while a request writes
    const run = f.fetch(new Request("https://x/", { method: "POST", headers: { [OP_HEADER]: "script", "content-type": "application/json" }, body: JSON.stringify({ kind: "js" }) }));
    await tick(10);
    assert.equal(await get("/multi"), 500, "an ordinary request during the script is still guarded");
    const out = (await (await run).json()) as any;
    assert.equal(out.ok, true, JSON.stringify(out));
  } finally {
    cleanup();
  }
});

await test("a class the version no longer exports keeps its objects' alarms 7 days (they come back), then they are dropped", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    const id = "c1:objs:preview:Room:r1";
    const host = t.c.hosts.hosts.get(id);
    const storage = t.c.hosts.storages.get(id);
    // A version without Room
    t.c.write("apps/objs/index.js", 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch() { return new Response("no rooms") } }');
    await t.c.apps.deploy({ name: "objs" }, "acme");
    await storage.deleteAlarm();
    const before = Date.now();
    await host.alarm({ retryCount: 0 });
    assert.ok(Number(await storage.getAlarm()) >= before + 3_590_000, "rescheduled");
    assert.ok(t.c.sql.exec("SELECT missing_since FROM app_object WHERE cls = 'Room' AND name = 'r1'").toArray()[0].missing_since);
    t.c.sql.exec("UPDATE app_object SET missing_since = ? WHERE cls = 'Room' AND name = 'r1'", new Date(Date.now() - 8 * 86400_000).toISOString());
    await storage.deleteAlarm();
    await host.alarm({ retryCount: 0 });
    assert.equal(await storage.getAlarm(), null, "gone for 7 days: dropped");
  } finally {
    t.c.cleanup();
  }
});

// ---------- Move follow-ups: keyset pages, rollbacks that fail, what's left ----------

await test("move: pages by key (WHERE key > the last one, never OFFSET); composite keys of mixed types (integers past 2^53, REALs, numeric text, blobs) copy exactly", async () => {
  const t = await legacy();
  try {
    const sql = t.storage.sql;
    sql.exec("CREATE TABLE mixed (k, n INTEGER, v TEXT, PRIMARY KEY (k, n)) WITHOUT ROWID");
    for (let j = 0; j < 300; j++) for (const n of [0, 1]) sql.exec("INSERT INTO mixed VALUES (CAST(? AS INTEGER), CAST(? AS INTEGER), 'int')", String(j), String(n));
    for (let j = 0; j < 200; j++) sql.exec("INSERT INTO mixed VALUES (?, 0, 'real')", j + 0.5);
    for (let j = 1000; j < 1100; j++) sql.exec("INSERT INTO mixed VALUES (CAST(? AS REAL), 0, 'whole real')", String(j));
    sql.exec("INSERT INTO mixed VALUES (CAST('9007199254740993' AS INTEGER), 0, 'big'), (CAST('9007199254740993' AS INTEGER), 1, 'big')");
    for (let j = 0; j < 200; j++) sql.exec("INSERT INTO mixed VALUES (?, 0, 'text')", String(j));
    for (let j = 0; j < 100; j++) sql.exec("INSERT INTO mixed VALUES (randomblob(8), 0, 'blob')");
    // A rowid table (paged by rowid), with a gap
    sql.exec("CREATE TABLE plain (label TEXT)");
    for (let j = 0; j < 1201; j++) sql.exec("INSERT INTO plain VALUES (?)", "p" + j);
    sql.exec("DELETE FROM plain WHERE rowid = 999");
    // A rowid table whose rowid names are all columns: no key to page by,
    // read by offset (the only one)
    sql.exec("CREATE TABLE shadow (rowid TEXT, _rowid_ TEXT, oid TEXT)");
    for (let j = 0; j < 1100; j++) sql.exec("INSERT INTO shadow VALUES (?, ?, ?)", "r" + j, "u" + j, "o" + j);
    // A page starts right after its cursor, whatever the key's type
    const apps = t.c.apps as any;
    const a = apps.app("old");
    const sides = await apps.moveSides(a, "preview", apps.version(a.preview_version));
    const after = async (k: unknown[]) => {
      const page = await sides.legacy.send("export", { table: "mixed", after: { k } });
      return page.rows.slice(0, 2).map((r: any[]) => [r[0], r[1], r[2]]);
    };
    assert.deepEqual(await after([{ $i: "9007199254740993" }, { $i: "0" }]), [
      [{ $i: "9007199254740993" }, { $i: "1" }, "big"],
      ["0", { $i: "0" }, "text"]
    ], "after an integer past 2^53");
    assert.deepEqual(await after([{ $r: 1000 }, { $i: "0" }]), [
      [{ $r: 1001 }, { $i: "0" }, "whole real"],
      [{ $r: 1002 }, { $i: "0" }, "whole real"]
    ], "after a whole REAL");
    assert.deepEqual(await after([1.5, { $i: "0" }]), [
      [{ $i: "2" }, { $i: "0" }, "int"],
      [{ $i: "2" }, { $i: "1" }, "int"]
    ], "after a REAL, the next integer");
    assert.deepEqual(await after(["19", { $i: "0" }]), [["190", { $i: "0" }, "text"], ["191", { $i: "0" }, "text"]], "text sorts as text (\"19\" < \"190\")");
    const first = await sides.legacy.send("export", { table: "mixed" });
    assert.equal(first.rows.length, 1000);
    assert.deepEqual(first.next, { k: [first.rows[999][0], first.rows[999][1]] }, "the cursor is the last row's key");
    const seen: string[] = [];
    const db = (t.storage as any).db;
    const prepare = db.prepare.bind(db);
    db.prepare = (q: string) => {
      seen.push(q);
      return prepare(q);
    };
    const out = (await t.c.apps.moveLater("old", "preview", true)) as any;
    db.prepare = prepare;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.rows, 2509 + 1202 + 1200 + 1100);
    const moved = t.c.facets.storages.get("old:preview");
    assert.deepEqual({ ...moved.sql.exec("SELECT COUNT(*) AS n, MAX(rowid) AS m, SUM(rowid = 999) AS gap FROM plain").toArray()[0] }, { n: 1200, m: 1201, gap: 0 }, "rowids (and the gap) kept across pages");
    const dump = (s: any) => s.sql.exec("SELECT quote(k) AS k, n, typeof(k) AS t, v FROM mixed ORDER BY k, n").toArray().map((r: any) => `${r.k}|${r.n}|${r.t}|${r.v}`);
    assert.deepEqual(dump(moved), dump(t.storage), "every key with its type");
    assert.equal(moved.sql.exec("SELECT COUNT(*) AS n FROM mixed WHERE typeof(k) = 'real' AND v = 'whole real'").toArray()[0].n, 100, "a whole REAL key stays REAL");
    const paged = seen.filter((q) => / FROM "mixed" WHERE \("k" COLLATE BINARY, "n" COLLATE BINARY\) > /.test(q));
    assert.ok(paged.length >= 2, "the export and the checksum page mixed by key: " + paged.length);
    assert.ok(seen.some((q) => / FROM "notes" WHERE "id" > /.test(q)), "an INTEGER PRIMARY KEY table by its key");
    assert.ok(seen.some((q) => / FROM "plain" WHERE rowid > /.test(q)), "a rowid table by rowid");
    const offsets = seen.filter((q) => / OFFSET /.test(q));
    assert.ok(offsets.length > 0 && offsets.every((q) => q.includes('FROM "shadow"')), "OFFSET only where there is no key: " + offsets.filter((q) => !q.includes('FROM "shadow"')).join(" / "));
    assert.equal(moved.sql.exec("SELECT COUNT(*) AS n FROM shadow").toArray()[0].n, 1100);
  } finally {
    t.c.cleanup();
  }
});

/** A legacy app whose move fails (a key-value value that can't be copied),
 *  with the old facet's unfreeze and the copy's deletion failing on demand
 *  (the given number of times; -1: always). */
async function failingMove(opts: { unfreezeFails?: number; destroyFails?: number }) {
  const t = await legacy({ kv: { bad: new Error("x") } });
  const apps = t.c.apps as any;
  apps.rollbackTries = [0, 0, 0];
  const tries = { unfreeze: 0, destroy: 0 };
  const fails = { unfreeze: opts.unfreezeFails || 0, destroy: opts.destroyFails || 0 };
  const hang = { unfreeze: false };
  const realSides = apps.moveSides.bind(apps);
  apps.moveSides = async (...args: any[]) => {
    const s = await realSides(...args);
    const send = s.legacy.send;
    s.legacy.send = async (op: string, body: any) => {
      if (op === "unfreeze" && ++tries.unfreeze && hang.unfreeze) return new Promise(() => {});
      if (op === "unfreeze" && (fails.unfreeze < 0 || tries.unfreeze <= fails.unfreeze)) throw new Error("the old facet is unreachable");
      return send(op, body);
    };
    const stub = s.stub;
    s.stub = {
      abortApp: (m: string) => stub.abortApp(m),
      destroy: async (incarnation: string) => {
        tries.destroy++;
        if (fails.destroy < 0 || tries.destroy <= fails.destroy) throw new Error("the AppHost is unreachable");
        return stub.destroy(incarnation);
      }
    };
    return s;
  };
  return { ...t, apps, tries, fails, hang };
}

await test("a rollback that can't unfreeze the old facet tries a few times, then says so (unfrozen: false in the result, the move log and the pending list); retried until it works", async () => {
  const t = await failingMove({ unfreezeFails: 2 });
  try {
    const out = (await t.apps.moveLater("old", "preview", true)) as any;
    assert.equal(out.ok, false);
    assert.equal(out.unfrozen, true, "the third try worked");
    assert.equal((t.apps.moveLog() as any[])[0].unfrozen, 1);
    assert.match((await t.text("/w", "preview", { method: "POST" })).body, /hits 2/);
  } finally {
    t.c.cleanup();
  }
  const f = await failingMove({ unfreezeFails: -1 });
  try {
    const out = (await f.apps.moveLater("old", "preview", true)) as any;
    assert.equal(out.ok, false);
    assert.equal(out.unfrozen, false);
    assert.equal(out.copyDeleted, true);
    assert.equal(f.tries.unfreeze, 3, "tried three times");
    const log = (f.apps.moveLog() as any[])[0];
    assert.deepEqual([log.ok, log.unfrozen, log.copy_deleted], [0, 0, 1]);
    assert.deepEqual(f.apps.pendingMoves().map((p: any) => [p.app, p.env, p.frozen, p.copyLeft]), [["old", "preview", true, false]]);
    assert.equal((await f.text("/w", "preview", { method: "POST" })).status, 503, "still frozen: refused, not written");
    // The alarm tries again when due: 10 minutes later, once per alarm,
    // then after 1 h, 6 h, ... and gives up after 5 retries
    const row = () => f.c.sql.exec("SELECT rollback_tries AS n, rollback_next_at AS at FROM app_db_move").toArray()[0] as any;
    assert.ok(Math.abs(Date.parse(row().at) - Date.now() - 10 * 60_000) < 5000, "due in 10 minutes");
    assert.equal(await f.apps.retryRollbacks(), 0);
    assert.equal(f.tries.unfreeze, 3, "not due yet: not tried");
    let now = Date.now() + 11 * 60_000;
    assert.equal(await f.apps.retryRollbacks({ now }), 0);
    assert.equal(f.tries.unfreeze, 4, "one try per alarm");
    assert.equal(row().n, 1);
    assert.ok(Math.abs(Date.parse(row().at) - now - 60 * 60_000) < 1000, "then in an hour");
    // Each try gives up after its timeout (an RPC that never answers)
    f.apps.rollbackTimeoutMs = 20;
    f.hang.unfreeze = true;
    const started = Date.now();
    now += 2 * 60 * 60_000;
    assert.equal(await f.apps.retryRollbacks({ now }), 0);
    assert.ok(Date.now() - started < 1000, "timed out");
    assert.ok(Math.abs(Date.parse(row().at) - now - 6 * 60 * 60_000) < 1000, "then in 6 hours");
    f.hang.unfreeze = false;
    for (let i = 0; i < 5; i++) await f.apps.retryRollbacks({ now: (now += 7 * 60 * 60_000) });
    assert.deepEqual([row().n, row().at], [5, null], "given up after 5 retries");
    const tried = f.tries.unfreeze;
    f.fails.unfreeze = 0;
    assert.equal(await f.apps.retryRollbacks({ now: now + 86400_000 }), 0);
    assert.equal(f.tries.unfreeze, tried, "the alarm doesn't try any more");
    assert.equal((f.apps.moveLog() as any[])[0].unfrozen, 0);
    // An admin does (POST move-databases), whatever the backoff
    assert.equal(await f.apps.retryRollbacks({ force: true }), 1);
    assert.equal((f.apps.moveLog() as any[])[0].unfrozen, 1);
    assert.equal(f.apps.pendingMoves()[0].frozen, false);
    assert.match((await f.text("/w", "preview", { method: "POST" })).body, /hits 2/, "the app works on its old facet again");
    assert.equal(await f.apps.retryRollbacks({ force: true }), 0, "nothing left to retry");
  } finally {
    f.c.cleanup();
  }
});

await test("a rollback retries deleting the AppHost copy (only that incarnation's); a copy left behind is written down and deleted by a later retry, never while a move runs", async () => {
  const t = await failingMove({ destroyFails: 2 });
  try {
    const out = (await t.apps.moveLater("old", "preview", true)) as any;
    assert.deepEqual([out.ok, out.copyDeleted, out.unfrozen], [false, true, true]);
    assert.equal(t.tries.destroy, 3);
    assert.ok(!t.c.facets.storages.has("old:preview"), "the copy is deleted");
  } finally {
    t.c.cleanup();
  }
  const f = await failingMove({ destroyFails: -1 });
  try {
    const out = (await f.apps.moveLater("old", "preview", true)) as any;
    assert.deepEqual([out.ok, out.copyDeleted, out.unfrozen], [false, false, true]);
    assert.ok(f.c.facets.storages.has("old:preview"), "the copy is still there");
    const log = (f.apps.moveLog() as any[])[0];
    assert.deepEqual([log.copy_deleted, log.incarnation], [0, f.apps.app("old").created_at]);
    assert.equal(f.apps.pendingMoves()[0].copyLeft, true);
    assert.equal(f.c.sql.exec("SELECT COUNT(*) AS n FROM app_object WHERE app = 'old' AND cls = 'App'").toArray()[0].n, 0, "not registered as the app's database");
    assert.match((await f.text("/w", "preview", { method: "POST" })).body, /hits 2/, "the app works on its old facet");
    // Not while a move of that app environment runs
    let release!: () => void;
    f.apps.moves.set("old:preview", new Promise<Record<string, unknown>>((r) => (release = () => r({}))));
    f.fails.destroy = 0;
    assert.equal(await f.apps.retryRollbacks({ force: true }), 0, "skipped during a move");
    assert.equal((f.apps.moveLog() as any[])[0].copy_deleted, 0);
    f.apps.moves.delete("old:preview");
    release();
    assert.equal(await f.apps.retryRollbacks({ now: Date.now() + 11 * 60_000 }), 1);
    assert.ok(!f.c.facets.storages.has("old:preview"), "deleted by the retry");
    assert.equal((f.apps.moveLog() as any[])[0].copy_deleted, 1);
    // A newer move makes an older failed rollback moot (2)
    f.c.sql.exec("UPDATE app_db_move SET copy_deleted = 0");
    f.fails.destroy = -1;
    await f.apps.moveLater("old", "preview", true);
    f.fails.destroy = 0;
    await f.apps.retryRollbacks({ now: Date.now() + 11 * 60_000 });
    const rows = f.c.sql.exec("SELECT copy_deleted FROM app_db_move ORDER BY started_at").toArray().map((r: any) => r.copy_deleted);
    assert.deepEqual(rows, [2, 1], "the older one is no longer needed, the newer one retried");
  } finally {
    f.c.cleanup();
  }
});

await test("pendingMoves: the app environments whose database is still in the company DO, smallest first; one can be moved alone", async () => {
  const t = await legacy();
  try {
    t.c.sql.exec("UPDATE app SET db_home_production = NULL, db_bytes_preview = 5000000, db_bytes_production = 4096 WHERE name = 'old'");
    t.c.apps.recordsChanged();
    const before = t.c.apps.pendingMoves() as any[];
    assert.deepEqual(before.map((p) => [p.app, p.env, p.bytes, p.moving, p.failures]), [
      ["old", "production", 4096, false, 0],
      ["old", "preview", 5000000, false, 0]
    ]);
    const moved = await t.c.apps.moveAllDatabases({ app: "old", env: "production" });
    assert.deepEqual(moved.map((m: any) => [m.app, m.env, m.ok]), [["old", "production", true]], "only that one");
    assert.deepEqual((t.c.apps.pendingMoves() as any[]).map((p) => p.env), ["preview"]);
    // Apps on their AppHosts already (objs) and apps without a class App aren't listed
    const other = await setup({ name: "objs" });
    try {
      assert.deepEqual(other.c.apps.pendingMoves(), []);
    } finally {
      other.c.cleanup();
    }
  } finally {
    t.c.cleanup();
  }
});

await test("unmovedDatabases: also an environment whose current version has no class App (a rollback would reach it) and apps in the trash; not what is on its AppHost", async () => {
  const t = await legacy();
  try {
    const list = () => (unmovedDatabases(t.c.sql) as any[]).map((u) => [u.app, u.env, u.currentHasClass, u.everHadClass, u.trashed]);
    assert.deepEqual(list(), [["old", "preview", true, true, false]], "production is on its AppHost");
    // A preview without class App: the move route doesn't see it, this does
    t.c.write("apps/old/index.js", "export default { async fetch() { return new Response('plain'); } }");
    assert.equal((await t.c.apps.deploy({ name: "old" }, "acme")).error, undefined);
    assert.deepEqual(t.c.apps.pendingMoves(), []);
    assert.deepEqual(list(), [["old", "preview", false, true, false]]);
    // In the trash: still listed, with its trash id
    const out = await t.c.apps.deleteApp("old", "acme");
    assert.ok(out.trashId, JSON.stringify(out));
    assert.deepEqual(list(), [["old", "preview", false, true, true]]);
    assert.equal((unmovedDatabases(t.c.sql) as any[])[0].trashId, out.trashId);
    // An app on its AppHost isn't listed; a DO without apps answers nothing
    const other = await setup({ name: "objs" });
    try {
      assert.deepEqual(unmovedDatabases(other.c.sql), []);
    } finally {
      other.c.cleanup();
    }
    assert.deepEqual(unmovedDatabases({ exec: () => { throw new Error("no such table: app"); } }), []);
  } finally {
    t.c.cleanup();
  }
});

await test("move: a WITHOUT ROWID key whose collation differs from its column's (NOCASE column, BINARY key) pages by the key's own collation: 'A' and 'a' are both copied", async () => {
  const t = await legacy();
  try {
    const sql = t.storage.sql;
    sql.exec("CREATE TABLE ci (a TEXT COLLATE NOCASE, b INTEGER, PRIMARY KEY (a COLLATE BINARY)) WITHOUT ROWID");
    // One row first, so the page boundary (1000) falls inside a pair that
    // ties under NOCASE ('k0499' / 'K0499')
    sql.exec("INSERT INTO ci VALUES ('a_first', 0)");
    for (let i = 0; i < 600; i++) {
      const s = String(i).padStart(4, "0");
      sql.exec("INSERT INTO ci VALUES (?, ?), (?, ?)", "k" + s, i, "K" + s, -i);
    }
    const seen: string[] = [];
    const db = (t.storage as any).db;
    const prepare = db.prepare.bind(db);
    db.prepare = (q: string) => {
      seen.push(q);
      return prepare(q);
    };
    const out = (await t.c.apps.moveLater("old", "preview", true)) as any;
    db.prepare = prepare;
    assert.equal(out.ok, true, JSON.stringify(out));
    const moved = t.c.facets.storages.get("old:preview");
    const dump = (s: any) => s.sql.exec("SELECT a, b FROM ci ORDER BY a COLLATE BINARY").toArray().map((r: any) => `${r.a}:${r.b}`);
    assert.equal(dump(moved).length, 1201);
    assert.deepEqual(dump(moved), dump(t.storage));
    assert.ok(seen.some((q) => / FROM "ci" WHERE "a" COLLATE BINARY > .* ORDER BY "a" COLLATE BINARY/.test(q)), "ordered and compared by the key's collation");
  } finally {
    t.c.cleanup();
  }
});

await test("copyDatabase: rows that pages skipped on both sides alike (equal checksums) still fail the move: the original's COUNT(*), the checksum's rows, the rows copied and the copy's COUNT(*) must be equal", async () => {
  const src = {
    send: async (op: string, b: any) =>
      op === "export" && !b.table && !b.kv
        ? { objects: [{ type: "table", name: "t", sql: "CREATE TABLE t (x)" }], deps: {}, counts: { t: 3 }, kv: 0 }
        : op === "export" && b.table
          ? { columns: ["x"], rows: [[1], [2]], next: null }
          : op === "checksum"
            ? { tables: { t: { rows: 2, sha: "a" } }, kv: { n: 0, sha: "" } }
            : { entries: [], next: null }
  };
  const dst = {
    send: async (op: string, b: any) =>
      op === "checksum" ? { tables: { t: { rows: 2, sha: "a" } }, kv: { n: 0, sha: "" } } : op === "import" && b.phase === "end" ? { ok: true, counts: { t: 2 } } : { ok: true }
  };
  let switched = false;
  await assert.rejects(copyDatabase(src as any, dst as any, { beforeSwitch: () => (switched = true) }), /verify: table t has 3 rows in the original, 2 read by its checksum, 2 copied, 2 in the copy/);
  assert.equal(switched, false);
});

await test("a failed move back that can't unfreeze the AppHost says so, and the retry unfreezes it while the database is still there", async () => {
  const t = await legacy();
  try {
    assert.equal(((await t.c.apps.moveLater("old", "preview", true)) as any).ok, true);
    const apps = t.c.apps as any;
    apps.rollbackTries = [0, 0];
    const fail = { checksum: true, unfreeze: true };
    const realSides = apps.moveSides.bind(apps);
    apps.moveSides = async (...args: any[]) => {
      const s = await realSides(...args);
      const legacySend = s.legacy.send;
      s.legacy.send = async (op: string, body: any) => (op === "checksum" && fail.checksum ? { error: "the old facet can't be read" } : legacySend(op, body));
      const hostSend = s.host.send;
      s.host.send = async (op: string, body: any) => {
        if (op === "unfreeze" && fail.unfreeze) throw new Error("the AppHost is unreachable");
        return hostSend(op, body);
      };
      return s;
    };
    const back = await apps.moveBack("old", "preview");
    assert.deepEqual([back.ok, back.unfrozen], [false, false]);
    const row = (apps.moveLog() as any[])[0];
    assert.deepEqual([row.direction, row.ok, row.unfrozen, row.incarnation], ["back", 0, 0, apps.app("old").created_at]);
    assert.equal((await t.text("/w", "preview", { method: "POST" })).status, 503, "the AppHost is still frozen");
    fail.unfreeze = false;
    assert.equal(await apps.retryRollbacks({ now: Date.now() + 11 * 60_000 }), 1);
    assert.equal((apps.moveLog() as any[])[0].unfrozen, 1);
    assert.match((await t.text("/w", "preview", { method: "POST" })).body, /hits 2/, "the app works on its AppHost again");
  } finally {
    t.c.cleanup();
  }
});

await test("a retry never opens the old facet of an app deleted meanwhile (no new, empty facet); its row is then no longer needed", async () => {
  const f = await failingMove({ unfreezeFails: -1 });
  try {
    assert.equal(((await f.apps.moveLater("old", "preview", true)) as any).unfrozen, false);
    assert.ok(f.c.legacyFacets.storages.has("old:preview"));
    f.fails.unfreeze = 0;
    // The app is deleted for good (the company deleted) right when the
    // retry is about to unfreeze it; the AI's deleteApp is refused then
    const sides = f.apps.moveSides;
    f.apps.moveSides = async (...args: any[]) => {
      const s = await sides(...args);
      const send = s.legacy.send;
      s.legacy.send = async (op: string, body: any) => {
        if (op === "unfreeze") {
          assert.match(String((await f.c.apps.deleteApp("old", "s")).error), /being moved/);
          (f.c.apps as any).removeAppData((f.c.apps as any).app("old"));
        }
        return send(op, body);
      };
      return s;
    };
    assert.equal(await f.apps.retryRollbacks({ now: Date.now() + 11 * 60_000 }), 0);
    assert.ok(!f.c.legacyFacets.storages.has("old:preview"), "no facet made for the deleted app");
    await f.apps.retryRollbacks({ force: true });
    assert.equal(f.c.sql.exec("SELECT unfrozen FROM app_db_move").toArray()[0].unfrozen, 2, "moot");
  } finally {
    f.c.cleanup();
  }
});

// ---------- Metering and the monthly budget (usage.ts) ----------

const thisMonth = () => new Date().toISOString().slice(0, 7);
const usageOf = (c: { apps: { usage: { rows(m: string): { app: string; metric: string; amount: number }[] } } }, app: string) => {
  const out: Record<string, number> = {};
  for (const r of c.apps.usage.rows(thisMonth())) if (r.app === app) out[r.metric] = r.amount;
  return out;
};

await test("metering in objects: each call is a request, the busy time counts once for calls at the same time, rows read and written (SQL and key-value) come with each answer; one report with an id, sent again when the answer is lost, counted once", async () => {
  const t = await setup();
  try {
    for (let i = 0; i < 3; i++) await t.text("/x", "preview", { method: "POST" });
    await t.text("/kv", "preview");
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    await t.settle();
    const u = usageOf(t.c, "objs");
    assert.ok(u.do_requests >= 6, "App main 4 times, Room twice (fetch from main, RPC join): " + u.do_requests);
    assert.ok(u.rows_written >= 3 + 1 + 1, "3 INSERTs, a key-value put, a Room INSERT: " + u.rows_written);
    assert.ok(u.rows_read >= 3, "the COUNT(*) reads: " + u.rows_read);
    assert.ok(u.requests >= 5, "the company DO served them (testApp path): requests " + u.requests);
    // A report whose answer is lost: sent again with its id, counted once
    const apps = t.c.apps as any;
    const real = apps.edgeReport.bind(apps);
    let lose = 1;
    const ids: string[] = [];
    apps.edgeReport = async (r: any) => {
      ids.push(r.id);
      const out = await real(r);
      if (lose-- > 0) throw new Error("the answer was lost");
      return out;
    };
    const before = usageOf(t.c, "objs").rows_written;
    await t.text("/x", "preview", { method: "POST" });
    await t.settle();
    await t.settle();
    assert.ok(ids.length >= 2 && ids[0] === ids[1], "the same report again, same id");
    assert.equal(usageOf(t.c, "objs").rows_written - before, 1 + 0, "one INSERT, counted once (COUNT reads nothing written)");
  } finally {
    t.c.cleanup();
  }
});

await test("WebSocket messages are counted in the object (no answer carries them: sent through env.OBJECTS every 100); once the budget is reached they close the socket (1013) and writes stop", async () => {
  const t = await setup();
  try {
    await t.text("/x", "preview", { method: "POST" });
    const inst = await t.c.facets.running.get("objs:preview").inst;
    const ws = { closed: null as unknown, close(...c: unknown[]) { this.closed = c; } };
    for (let i = 0; i < 100; i++) await inst.webSocketMessage(ws, "hi");
    await tick(20);
    await t.settle();
    assert.ok(usageOf(t.c, "objs").ws_messages >= 100, "reported by the object itself");
    assert.equal(ws.closed, null);
    // The budget is reached: the next report's answer tells the object
    t.c.apps.usage.setCap(1);
    t.c.apps.usage.add("objs", { rows_written: 2e6 });
    await t.c.apps.usageStatus(true);
    for (let i = 0; i < 100; i++) await inst.webSocketMessage(ws, "hi");
    await tick(20);
    await inst.webSocketMessage(ws, "again");
    assert.deepEqual(ws.closed, [1013, "This app's monthly budget is reached"]);
    assert.throws(() => inst.ctx.storage.sql.exec("INSERT INTO hits VALUES ('/ws')"), /monthly budget is reached/, "writes stop in the object");
  } finally {
    t.c.cleanup();
  }
});

await test("the budget in objects: reached, the app's code doesn't run (budget page), the AppHost's next report closes its facet once, alarms wait, crons are skipped; a raised budget runs it again", async () => {
  const t = await setup();
  try {
    assert.match((await t.text("/x", "preview", { method: "POST" })).body, /hits 1/);
    await t.settle();
    t.c.apps.usage.setCap(1);
    t.c.apps.usage.add("objs", { rows_written: 2e6 });
    const s = await t.c.apps.usageStatus(true);
    assert.equal(s.reached, true);
    const paused = await t.text("/x", "preview", { method: "POST" });
    assert.equal(paused.status, 503);
    assert.match(paused.body, /used its monthly budget/);
    // The AppHost hears it with its next report and closes its facet (once)
    const host = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    (host as any).count(await t.visitorSpec(), { do_requests: 1 });
    t.c.facets.aborted.length = 0;
    await t.settle();
    assert.equal(t.c.facets.aborted.filter((n: string) => n === "objs:preview").length, 1);
    await t.settle();
    assert.equal(t.c.facets.aborted.filter((n: string) => n === "objs:preview").length, 1, "once per budget");
    // A visitor's request reaching the AppHost (a stale edge record) gets the page
    const direct = await host.fetch(withSpec(new Request("https://objs--acme.openpolsia.app/x", { method: "POST" }), await t.visitorSpec()));
    assert.equal(direct.status, 503);
    // Alarms wait (an hour), crons are skipped
    const spec = await t.c.apps.hostSpec("objs", "preview", "App", "main", (t.c.apps as any).app("objs").created_at);
    assert.match(String((spec as any).wait), /monthly budget/);
    // The owner raises it: runs again
    const out = await t.c.apps.setBudget(5);
    assert.ok(!("error" in out) && !out.status.reached);
    assert.match((await t.text("/x", "preview", { method: "POST" })).body, /hits 2/);
  } finally {
    t.c.cleanup();
  }
});

await test("a second stop in one month closes the objects again (each stop, not each month); the company DO reaches every object, in batches", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    // Many objects: rows as the company DO keeps them (their AppHosts start on first call)
    const inc = (t.c.apps as any).app("objs").created_at;
    for (let i = 0; i < 120; i++) t.c.sql.exec("INSERT INTO app_object (app, env, cls, name, incarnation, bytes, created_at) VALUES ('objs', 'preview', 'Room', ?, ?, 0, ?)", "f" + i, inc, new Date().toISOString());
    await t.settle();
    t.c.facets.aborted.length = 0;
    const aborts = (name: string) => t.c.facets.aborted.filter((n: string) => n === name).length;
    t.c.apps.usage.setCap(1);
    t.c.apps.usage.add("objs", { rows_written: 2e6 });
    await t.c.apps.usageStatus(true);
    await t.c.apps.stopObjects();
    assert.equal(aborts("objs:preview"), 1, "App main");
    assert.equal(aborts("objs:preview:Room:r1"), 1);
    assert.equal(aborts("objs:preview:Room:f0") + aborts("objs:preview:Room:f119"), 2, "every object, not just the newest");
    assert.equal(t.c.apps.usage.stopState().stops, 1);
    // Raised, then reached again in the same month: stopped again
    await t.c.apps.setBudget(3);
    t.c.apps.usage.add("objs", { rows_written: 2e6 });
    await t.c.apps.usageStatus(true);
    await t.c.apps.stopObjects();
    assert.equal(t.c.apps.usage.stopState().stops, 2);
    assert.equal(aborts("objs:preview"), 2, "the second stop closes it again");
    assert.equal(aborts("objs:preview:Room:f119"), 2);
    // The AppHost hears the second stop with its next report: once more,
    // then not again for the same stop
    const host = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    (host as any).budgetClosed = `${(await t.c.apps.usageStatus()).resetsAt}#1`;
    (host as any).count(await t.visitorSpec(), { do_requests: 1 });
    await t.settle();
    assert.equal(aborts("objs:preview"), 3, "stop #2 is new to it");
    (host as any).count(await t.visitorSpec(), { do_requests: 1 });
    await t.settle();
    assert.equal(aborts("objs:preview"), 3, "once per stop");
  } finally {
    t.c.cleanup();
  }
});

await test("lifting: after a raise, an AppHost that remembers the stop serves the edge's visitors at once (their record says open); other callers until its next report", async () => {
  const t = await setup();
  try {
    await t.text("/x", "preview", { method: "POST" });
    t.c.apps.usage.setCap(1);
    t.c.apps.usage.add("objs", { rows_written: 2e6 });
    await t.c.apps.usageStatus(true);
    const host = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    (host as any).count(await t.visitorSpec(), { do_requests: 1 });
    await t.settle();
    const req = () => new Request("https://objs--acme.openpolsia.app/x");
    assert.equal((await host.fetch(withSpec(req(), await t.visitorSpec()))).status, 503, "remembers the stop");
    await t.c.apps.setBudget(10);
    assert.equal((await host.fetch(withSpec(req(), await t.visitorSpec()))).status, 503, "a caller without the record's word: until the next report");
    const open = await host.fetch(withSpec(req(), { ...(await t.visitorSpec()), open: true }));
    assert.equal(open.status, 200, "the edge's record says open: served at once");
    assert.equal((await host.fetch(withSpec(req(), await t.visitorSpec()))).status, 200, "and so are the others");
  } finally {
    t.c.cleanup();
  }
});

await test("WebSockets without hibernation (ws.accept()): the object counts as busy while one is open, its messages count, and the budget closes it", async () => {
  const Real = (globalThis as any).WebSocket;
  class FakeWS {
    l: Record<string, ((...a: unknown[]) => void)[]> = {};
    closed: unknown = null;
    accept() {}
    addEventListener(type: string, f: (...a: unknown[]) => void) {
      (this.l[type] ||= []).push(f);
    }
    emit(type: string) {
      for (const f of this.l[type] || []) f({ data: "x" });
    }
    close(code: number, reason: string) {
      this.closed = [code, reason];
      this.emit("close");
    }
  }
  (globalThis as any).WebSocket = FakeWS;
  const t = await setup();
  try {
    assert.equal((await t.text("/plainws", "preview")).body, "open");
    const ws = (globalThis as any).__plainWs as FakeWS;
    ws.emit("message");
    ws.emit("message");
    await tick(80);
    await t.text("/kv", "preview");
    await t.settle();
    const u = usageOf(t.c, "objs");
    assert.ok(u.do_ms >= 75, "busy while the socket is open: " + u.do_ms);
    assert.equal(u.ws_messages, 2);
    // The budget is reached; the object hears it with its next report
    const inst = await t.c.facets.running.get("objs:preview").inst;
    t.c.apps.usage.setCap(1);
    t.c.apps.usage.add("objs", { rows_written: 2e6 });
    await t.c.apps.usageStatus(true);
    for (let i = 0; i < 100; i++) await inst.webSocketMessage({ close() {} }, "hi");
    await tick(20);
    assert.deepEqual(ws.closed, [1013, "This app's monthly budget is reached"]);
  } finally {
    (globalThis as any).WebSocket = Real;
    t.c.cleanup();
  }
});

await test("env.FILES: at most 100 operations per request in a stateless app, and per second in a Durable Object (a runaway loop stops there)", async () => {
  const LOOP = `let n = 0; try { for (let i = 0; i < 150; i++) { await env.FILES.get("a"); n++; } } catch (e) { return new Response(n + ": " + e.message); } return new Response("all " + n);`;
  const files = { get: async () => null, head: async () => null, put: async () => ({}), list: async () => ({ objects: [] }), delete: async () => {} };
  for (const [kind, code] of [
    ["stateless", `export default { async fetch(request, env) { ${LOOP} } };`],
    ["object", `import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch(request) { const env = this.env; ${LOOP} } }`]
  ] as const) {
    const c = fakeCompany();
    try {
      c.workerEnv.FILES = {};
      (c.hosts.exports as any).AppFiles = () => files;
      c.write("apps/fl/index.js", code);
      assert.ok(!(await c.apps.deploy({ name: "fl", goLive: true }, "acme")).error);
      const run = async () => (await (await c.apps.serve("fl", "production", new Request("https://fl--acme.openpolsia.app/"))).response.text());
      const first = await run();
      assert.match(first, kind === "stateless" ? /^100: At most 100 file operations \(env\.FILES\) per request/ : /^100: At most 100 file operations \(env\.FILES\) per second in a Durable Object/, kind);
      if (kind === "stateless") assert.match(await run(), /^100: /, "the next request has its own 100");
      else {
        assert.match(await run(), /^0: /, "the same second: none left");
        await tick(1050);
        assert.match(await run(), /^100: /, "the next second");
      }
    } finally {
      c.cleanup();
    }
  }
});

await test("rows written: counted at once, reported by the object itself past 50,000 (also from RPC calls), and at most 50,000 a second per object (\"slow down\")", async () => {
  const t = await setup({
    files: {
      "index.js": `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) { return new Response("ok"); }
  bulk(n) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS t (x)");
    let done = 0;
    try { for (let i = 0; i < n / 1000; i++) { sql.exec("WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 1000) INSERT INTO t SELECT x FROM s"); done += 1000; } } catch (e) { return done + ": " + e.message; }
    return done + " written";
  }
}`
    },
    name: "bulk"
  });
  try {
    await t.text("/", "preview");
    const spec = await t.visitorSpec();
    const host = hostStub(t.c.workerEnv, spec, MAIN_CLASS, MAIN_OBJECT);
    const out = await host.call(spec, "bulk", [60_000]);
    assert.equal(out, "50000: This object writes too fast: at most 50000 rows a second. Slow down (write fewer rows, or spread them out).");
    await tick(20);
    // Reported by the object itself (not waiting for an answer): 50,000
    const month = new Date().toISOString().slice(0, 7);
    const written = () => t.c.apps.usage.rows(month).find((r) => r.app === "bulk" && r.metric === "rows_written")?.amount || 0;
    assert.ok(written() >= 50_000, "reported at once: " + written());
    await tick(1050);
    assert.equal(await host.call(spec, "bulk", [3000]), "3000 written", "the next second");
    await t.settle();
    assert.ok(written() >= 53_000 && written() < 54_000, "counted once: " + written());
  } finally {
    t.c.cleanup();
  }
});

await test("busy objects: past the company's limit a new busy object gets a 503 (and an RPC call an error); one already busy goes on", async () => {
  const t = await setup();
  try {
    t.c.apps.busyObjectsMax = 1;
    await t.text("/x", "preview");
    const spec = await t.visitorSpec();
    const first = hostStub(t.c.workerEnv, spec, MAIN_CLASS, MAIN_OBJECT);
    assert.equal((await first.fetch(withSpec(new Request("https://objs--acme.openpolsia.app/x"), spec))).status, 200, "App main takes the place (a visitor; the company DO's own operations don't need one)");
    const room = { ...spec, cls: "Room", name: "r9" };
    const roomHost = hostStub(t.c.workerEnv, room, "Room", "r9");
    const res = await roomHost.fetch(withSpec(new Request("https://objs--acme.openpolsia.app/"), room));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "5");
    assert.match(await res.text(), /1 Durable Objects busy at once/);
    await assert.rejects(roomHost.call(room, "join", ["x"]), /busy at once/);
    const main = hostStub(t.c.workerEnv, spec, MAIN_CLASS, MAIN_OBJECT);
    assert.equal((await main.fetch(withSpec(new Request("https://objs--acme.openpolsia.app/x"), spec))).status, 200, "the busy one goes on");
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
