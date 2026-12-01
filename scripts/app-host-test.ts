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
import { fakeCompany, fakeLoader, fakeFacets, fakeStorage } from "./app-fakes";
import { HOST_LIMITS, AppObjects, withSpec, hostStub } from "../src/app-host";
import { APP_OBJECT_LIMITS, MAIN_CLASS, MAIN_OBJECT, type HostSpec } from "../src/app-serve";
import { wrapperSource, WRAPPER_MODULE, OP_HEADER, SCHEDULED_OP, exportedClasses } from "../src/app-runtime";
import { readAppLogs } from "../src/app-logs";
import { copyDatabase } from "../src/app-db-move";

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
  const get = async (path: string, env: "preview" | "production" = "preview", init?: RequestInit) => c.apps.serve(name, env, new Request(`https://${name}--acme.openpolsia.com${path}`, init));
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
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS b (x BLOB)");
    if (request.method === "POST") this.ctx.storage.sql.exec("INSERT INTO b VALUES (randomblob(70000))");
    return new Response("ok");
  }
  async scheduled() {}
}`;
    const worker = loader.get("lim", () => ({ compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, modules: { "index.js": { js: app }, [WRAPPER_MODULE]: { js: wrapperSource({ soft: 100_000, hard: 300_000, classes: ["App"], appClass: true }) } }, env: {} }));
    const f = facets.facets.get("lim", () => ({ class: worker.getDurableObjectClass("App") }));
    const post = () => f.fetch(new Request("https://x/", { method: "POST" }));
    assert.equal((await post()).status, 200);
    let status = 200;
    for (let i = 0; i < 4 && status === 200; i++) status = (await post()).status;
    assert.equal(status, 507, "over the soft limit: writes refused");
    assert.equal((await f.fetch(new Request("https://x/"))).status, 200, "reads still served");
    const cron = await f.fetch(new Request("https://x/", { method: "POST", headers: { [OP_HEADER]: SCHEDULED_OP }, body: "{}" }));
    assert.match(JSON.stringify(await cron.json()), /crons pause/);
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
    const all = await Promise.all([1, 2, 3, 4].map(() => host.fetch(withSpec(new Request("https://objs--acme.openpolsia.com/slow"), spec))));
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
    t.c.apps.deleteFromCard({ app: "objs" });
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
 *  rows, restore points and key-value pairs in it. */
async function legacy(opts: { kv?: Record<string, unknown> } = {}) {
  const t = await setup({ name: "old" });
  const storage = fakeStorage();
  t.c.legacyFacets.storages.set("old:preview", storage);
  storage.sql.exec("CREATE TABLE hits (path TEXT)");
  storage.sql.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT, data BLOB)");
  storage.sql.exec("CREATE INDEX notes_body ON notes (body)");
  for (let i = 0; i < 2500; i++) storage.sql.exec("INSERT INTO notes (body, data) VALUES (?, randomblob(40))", "note " + i);
  storage.sql.exec("INSERT INTO hits VALUES ('/old')");
  storage.sql.exec("CREATE TABLE _openpolsia_backups (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, objects TEXT NOT NULL, seq TEXT NOT NULL)");
  await storage.put({ settings: { theme: "dark", since: new Date(5) }, counter: 7, ...(opts.kv || {}) });
  t.c.sql.exec("UPDATE app SET db_home_preview = NULL WHERE name = 'old'");
  t.c.apps.recordsChanged();
  return { ...t, storage };
}

await test("move: an old database is copied (tables, indexes, sequence, blobs, key-value pairs, restore points), verified, switched, and the old facet deleted", async () => {
  const t = await legacy();
  try {
    const move = t.c.apps.moveLater("old", "preview")!;
    assert.equal((await t.c.apps.record("old", "preview")).version!.home, "moving", "the edge's record says so (requests go to the company DO)");
    const out = (await move) as any;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual([out.tables, out.rows, out.kv], [3, 2501, 2]);
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, "host");
    assert.equal((await t.c.apps.record("old", "preview")).version!.home, "host");
    const moved = t.c.facets.storages.get("old:preview");
    assert.equal(moved.sql.exec("SELECT COUNT(*) AS n FROM notes").toArray()[0].n, 2500);
    assert.equal(moved.sql.exec("SELECT length(data) AS n FROM notes LIMIT 1").toArray()[0].n, 40, "blobs as bytes");
    assert.equal(moved.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'notes_body'").toArray()[0].n, 1, "indexes");
    assert.equal(Number(moved.sql.exec("SELECT seq FROM sqlite_sequence WHERE name = 'notes'").toArray()[0].seq), 2500, "the sequence");
    assert.ok((await moved.get("settings")).since instanceof Date, "key-value pairs with their types");
    assert.equal(await moved.get("counter"), 7);
    assert.ok(!t.c.legacyFacets.storages.has("old:preview"), "the old facet is deleted once verified");
    assert.match((await t.text("/x", "preview", { method: "POST" })).body, /hits 2/, "the app goes on with its data, on its AppHost");
    const log = t.c.apps.moveLog() as any[];
    assert.equal(log[0].ok, 1);
    assert.equal(log[0].rows_copied, 2501);
    // Idempotent: nothing left to move
    assert.deepEqual(await t.c.apps.moveAllDatabases(), []);
  } finally {
    t.c.cleanup();
  }
});

await test("move on the app's next request: it waits for the copy and is answered from the AppHost", async () => {
  const t = await legacy();
  try {
    const r = await t.text("/y", "preview", { method: "POST" });
    assert.match(r.body, /app \/y hits 2/, r.body);
    assert.equal(t.c.sql.exec("SELECT db_home_preview FROM app WHERE name = 'old'").toArray()[0].db_home_preview, "host");
  } finally {
    t.c.cleanup();
  }
});

await test("move: while it copies, reads are answered from the old facet and writes get a 503; the company DO's operations wait for it", async () => {
  const t = await legacy();
  try {
    t.c.apps.moveWaitMs = 20;
    const apps = t.c.apps as any;
    const real = apps.legacyFetch.bind(apps);
    let slow = true;
    apps.legacyFetch = async (...a: any[]) => {
      if (slow && a[3].headers.get(OP_HEADER) === "export") await tick(150);
      return real(...a);
    };
    const move = t.c.apps.moveLater("old", "preview")!;
    const w = await t.text("/z", "preview", { method: "POST" });
    assert.equal(w.status, 503);
    assert.match(w.body, /being upgraded/);
    const r = await t.text("/z");
    assert.match(r.body, /app \/z hits 1/, "a read from the old facet (still one row)");
    const q = (await t.c.apps.queryDb({ name: "old", env: "preview", sql: "SELECT COUNT(*) AS n FROM notes" })) as any;
    assert.equal(q.rows[0].n, 2500, "the query waited for the move, then ran on the AppHost");
    slow = false;
    assert.equal(((await move) as any).ok, true);
  } finally {
    t.c.cleanup();
  }
});

await test("move fails: everything rolls back (the app stays on its old facet, the copy goes), logged, tried again only later or from the admin API", async () => {
  const t = await legacy({ kv: { bad: new Map([["a", 1]]) } });
  try {
    const out = (await t.c.apps.moveLater("old", "preview", true)) as any;
    assert.equal(out.ok, false);
    assert.match(out.error, /can't be moved/);
    const row = t.c.sql.exec("SELECT db_home_preview, db_move_error FROM app WHERE name = 'old'").toArray()[0] as any;
    assert.equal(row.db_home_preview, null);
    assert.match(row.db_move_error, /can't be moved/);
    assert.ok(t.c.legacyFacets.storages.has("old:preview"), "the old database is untouched");
    assert.equal(t.c.hosts.storages.get("c1:old:preview:App:main").sql.exec("SELECT COUNT(*) AS n FROM host_identity").toArray()[0].n, 0, "the copy is deleted");
    assert.equal(t.c.sql.exec("SELECT COUNT(*) AS n FROM app_object WHERE app = 'old'").toArray()[0].n, 0);
    assert.equal(t.c.apps.moveLater("old", "preview"), null, "not again at once");
    assert.match((await t.text("/w", "preview", { method: "POST" })).body, /app \/w hits 2/, "the app keeps working on its old facet");
    assert.equal((t.c.apps.moveLog() as any[])[0].ok, 0);
    // A failed verify rolls back the same way (copyDatabase checks the counts)
    const src = { send: async (op: string, b: any) => (op === "export" && !b.table && !b.kv ? { objects: [{ type: "table", name: "t", sql: "CREATE TABLE t (x)" }], counts: { t: 2 }, kv: 0 } : op === "export" && b.table ? { columns: ["x"], rows: [[1]], next: null } : { entries: [], next: null }) };
    const dst = { send: async (op: string) => (op === "counts" ? { counts: { t: 1 }, kv: 0 } : { ok: true }) };
    await assert.rejects(copyDatabase(src as any, dst as any), /verify: table t has 1 rows in the copy, 2 in the original/);
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
