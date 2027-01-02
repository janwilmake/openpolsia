// Tests for apps' Durable Objects (src/app-host.ts, the wrapper's objects
// part in src/app-runtime.ts, CompanyApps in src/apps.ts): routing to
// AppHosts, env.OBJECTS (fetch and RPC), isolation between apps, companies
// and environments, limits and the free plan, load shedding, alarms
// forwarded to the AppHost, the key-value API and memory, scripts and
// queries on any object, deleting an app, and the sweep of the old database
// copies in the company DO. The worker code really runs (Node imports the generated
// modules); the Worker Loader, facets, AppHosts and SQLite are fakes
// (scripts/app-fakes.ts), not workerd. What only Cloudflare can show
// (alarms in facets, WebSockets with hibernation) was checked there:
// prototypes/facet-check/RESULTS.md.
// Run: npm run check:app-host (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { fakeCompany, fakeLoader, fakeFacets, fakeStorage, deleteForGood } from "./app-fakes";
import { HOST_LIMITS, AppObjects, withSpec, hostStub } from "../src/capabilities/hosting/app-host";
import { signOf } from "../src/capabilities/hosting/app-move-job";
import { DB_BYTES_HEADER, MOVE_COUNTS_OP, CACHES_MODULE } from "../src/capabilities/hosting/runtime-api";
import { APP_FREE_CPU_MS, APP_LIMITS, APP_OBJECT_LIMITS, FREE_REFUSED, MAIN_CLASS, MAIN_OBJECT, adjustHeaders, type HostSpec } from "../src/capabilities/hosting/app-serve";
import { wrapperSource, cachesModuleSource, WRAPPER_MODULE, OP_HEADER, SCHEDULED_OP, D1_CLASS, KV_CLASS, exportedClasses } from "../src/capabilities/hosting/app-runtime";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { decideCard } from "../src/platform/cards";
import { USAGE_PRICES, nextMonthStart } from "../src/platform/usage";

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
    if (u.pathname === "/r2") { const r2 = this.env.OBJECTS.Room.get("r2"); const how = u.searchParams.get("how"); await (how === "later" ? r2.later() : how === "join" ? r2.join("z") : r2.fail(how)); return new Response("ok"); }
    if (u.pathname === "/own-write") { sql.exec("CREATE TABLE own (a)"); return new Response("ok"); }
    if (u.pathname.startsWith("/room/")) {
      const name = u.pathname.split("/")[2];
      const room = this.env.OBJECTS.Room.get(name);
      if (u.searchParams.get("do")) return room.fetch("https://room/" + u.searchParams.get("do"), { headers: u.searchParams.get("do") === "ws" ? { Upgrade: "websocket" } : {} });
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
  async later() { await this.ctx.storage.setAlarm(Date.now() + 9000); }
  async fail(text) { throw new Error(text); }
  async _secret() { return "no"; }
  async fetch(request) {
    const what = new URL(request.url).pathname;
    if (what === "/write") this.ctx.storage.sql.exec("INSERT INTO people VALUES ('w')");
    if (what === "/alarm") await this.ctx.storage.setAlarm(Date.now() + 9000);
    if (what === "/peeralarm") await this.env.OBJECTS.Room.get("r2").later();
    if (what === "/peerwrite") await this.env.OBJECTS.Room.get("r2").join("p");
    if (what === "/peerown") await this.env.OBJECTS.Room.get("r2").fail("the peer's own error");
    if (what === "/peerfake") await this.env.OBJECTS.Room.get("r2").fail("This app is moving to another company: its data is read-only. Try again in a moment.");
    if (what === "/boom") throw new Error("the app's own error");
    if (what === "/fake") throw new Error("This app is moving to another company: its data is read-only for a few seconds. Try again in a moment.");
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
    return { companyId: opts.companyId || "c1", app: name, key: v.host!.key, env, incarnation: v.host!.incarnation, cls: MAIN_CLASS, name: MAIN_OBJECT, versionId: v.id, loaderId: v.loaderId!, tier: rec.tier, classes: v.host!.classes, ...(v.host!.stores ? { stores: v.host!.stores } : {}) };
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

await test("alarms in a move's freeze: setAlarm and deleteAlarm are refused as a write is (a 503 to try again), what began before it still sets its own; a constructor's comes once writes work again; one due is put off, also when the freeze comes while it starts", async () => {
  const t = await setup();
  try {
    const first = JSON.parse((await t.text("/alarm")).body).alarm;
    const host = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    const st = t.c.hosts.storages.get("c1:objs:preview:App:main");
    const spec = await t.visitorSpec();
    const freeze = async (h = host) => {
      assert.equal((await h.freeze(spec.incarnation, 60_000)).ok, true);
      return Date.now() + 60_000;
    };
    // The facet that began before the freeze: not refused (the move reads the alarm after it)
    await freeze();
    await host.alarmOp(spec, "set", first + 1);
    assert.equal(await st.getAlarm(), first + 1);
    // Restarted, as the move does
    await host.abortApp("moving");
    const r = await t.text("/alarm");
    assert.equal(r.status, 503, r.body);
    for (const [op, at] of [["set", first + 2], ["delete", undefined]] as const) await assert.rejects(host.alarmOp({ ...spec, moving: true }, op, at), /is moving to another company: its data is read-only/);
    assert.equal(await st.getAlarm(), first + 1, "as it was");
    assert.equal(await host.alarmOp(spec, "get"), first + 1);
    // Due in the freeze: put off, not run
    await host.alarm({ retryCount: 0 });
    assert.ok((await st.getAlarm()) > Date.now() + 50_000);
    await host.unfreeze();
    assert.equal((await t.text("/alarm")).status, 200, "sets it again");
    // The freeze comes while an alarm asks for its app, and while it waits for its turn
    const fired = async () => Number(JSON.parse((await t.text("/fired")).body).fired) || 0;
    const ran = await fired();
    for (const wait of ["control", "lease"] as const) {
      await host.unfreeze();
      const real = (host as any)[wait];
      (host as any)[wait] = function (...a: any[]) {
        const v = real.apply(this, a);
        if (wait === "lease") return freeze().then(() => v);
        return { appHostSpec: async (...x: any[]) => (await freeze(), v.appHostSpec(...x)) };
      };
      await st.deleteAlarm();
      await host.alarm({ retryCount: 0 }).finally(() => delete (host as any)[wait]);
      assert.ok((await st.getAlarm()) > Date.now() + 50_000, `${wait}: put off`);
    }
    await host.unfreeze();
    assert.equal(await fired(), ran, "not run in between");
    await host.alarm({ retryCount: 0 });
    assert.equal(await fired(), ran + 1);
    // A constructor's (it hears of no refusal): set by the first start that isn't frozen
    await t.text("/room/r9?who=z", "preview", { method: "POST" });
    await tick(20);
    const room = t.c.hosts.hosts.get("c1:objs:preview:Room:r9");
    const rst = t.c.hosts.storages.get("c1:objs:preview:Room:r9");
    await freeze(room);
    await room.abortApp("moving");
    await rst.deleteAlarm();
    assert.deepEqual(JSON.parse((await t.text("/room/r9")).body).people, ["z"], "it reads");
    await tick(20);
    assert.equal(await rst.getAlarm(), null);
    await room.unfreeze();
    await t.text("/room/r9");
    await tick(20);
    assert.ok(Number(await rst.getAlarm()) > Date.now(), "set after the freeze");
  } finally {
    t.c.cleanup();
  }
});

await test("a move's freeze outlives its AppHost: a new instance starts the app in the class that knows it, whose alarms are refused; no WebSocket opens; a renewal after its end says so; then the app's own class again", async () => {
  const t = await setup();
  try {
    await t.text("/alarm");
    const spec = await t.visitorSpec();
    const host = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    const st = t.c.hosts.storages.get("c1:objs:preview:App:main");
    assert.equal((await host.freeze(spec.incarnation, 60_000)).ok, true);
    await host.abortApp("moving");
    const before = await st.getAlarm();
    // What a new instance remembers
    Object.assign(host, { frozenUntil: null, freezes: 0, drained: false, startedFrom: null, lastStarted: undefined });
    assert.equal((await t.text("/alarm")).status, 503);
    assert.match(host.startedFrom, /:moving$/);
    assert.equal(await st.getAlarm(), before);
    assert.equal((await t.text("/", "preview", { headers: { Upgrade: "websocket" } })).status, 503);
    const renew = async () => (await host.freeze(spec.incarnation, 60_000, undefined, undefined, true)).late;
    assert.equal(await renew(), false);
    host.host.storage.sql.exec("UPDATE host_freeze SET until = ?", Date.now() - 1);
    host.frozenUntil = null;
    for (const again of [1, 2]) assert.equal(await renew(), true, `asked ${again}`);
    await host.unfreeze();
    assert.equal((await t.text("/alarm")).status, 200);
    assert.doesNotMatch(host.startedFrom, /:moving$/);
  } finally {
    t.c.cleanup();
  }
});

await test("a refused write or alarm in a move's freeze: 503 with Retry-After and no error of the app's, asked through a binding or a method call too; the app's own errors stay a 500 and are recorded, also with the freeze's words; a move's own operation keeps its explanation", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1");
    await t.text("/room/r2");
    const spec = await t.visitorSpec();
    const errors: string[] = [];
    for (const k of ["App:main", "Room:r1", "Room:r2"]) {
      const host = t.c.hosts.hosts.get("c1:objs:preview:" + k);
      assert.equal((await host.freeze(spec.incarnation, 60_000)).ok, true, k);
      await host.abortApp("moving");
      const queue = host.queueLines;
      host.queueLines = function (s: any, l: any, e: any) { if (e) errors.push(e); return queue.call(this, s, l, e); };
    }
    const ask = async (path: string) => {
      const { response, error } = await t.get(path);
      return { is: [response.status, response.headers.get("Retry-After")], errors: errors.splice(0).concat(error ? [String(error)] : []) };
    };
    for (const path of ["/own-write", "/alarm", "/r2?how=join", "/r2?how=later", ...["write", "alarm", "ws", "peerwrite", "peeralarm"].map((w) => "/room/r1?do=" + w)]) assert.deepEqual(await ask(path), { is: [503, "5"], errors: [] }, path);
    const words = "This app is moving to another company: its data is read-only. Try again in a moment.";
    for (const [path, says] of [
      ["/r2?how=mine", "mine"],
      ["/r2?how=" + encodeURIComponent(words), words],
      ["/room/r1?do=boom", "the app's own error"],
      ["/room/r1?do=fake", words.slice(0, 60)],
      ["/room/r1?do=peerown", "the peer's own error"],
      ["/room/r1?do=peerfake", words]
    ]) {
      const got = await ask(path);
      assert.deepEqual(got.is, [500, null], path);
      assert.ok(got.errors.length && got.errors.every((e) => e.includes(says)), path + ": " + got.errors);
    }
    const quiet = await t.c.hosts.hosts.get("c1:objs:preview:App:main").op(spec, new Request("https://x/own-write", { method: "POST" }), { quiet: true });
    assert.equal(quiet.status, 500);
    assert.match(decodeURIComponent(quiet.headers.get("x-openpolsia-exception") || ""), /read-only/);
  } finally {
    t.c.cleanup();
  }
});

await test("after a move's freeze: a class of the freeze that outlives its AppHost is stopped once, by the first start; a WebSocket waits for the requests still running, and those that come meanwhile wait too; a freeze's class says so itself", async () => {
  const t = await setup();
  try {
    await t.text("/alarm");
    const spec = await t.visitorSpec();
    const host = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    const rows = () => Number(host.host.storage.sql.exec("SELECT COUNT(*) AS n FROM host_freeze").toArray()[0].n);
    const evict = () => Object.assign(host, { frozenUntil: null, freezes: 0, drained: false, marked: false, startedFrom: null, lastStarted: undefined });
    const facets = host.host.facets;
    let aborts = 0;
    const abort = facets.abort.bind(facets);
    facets.abort = (...a: any[]) => (aborts++, abort(...a));
    const sign = () => signOf(() => host.freezeSign(spec));
    const socket = async () => (await t.text("/", "preview", { headers: { Upgrade: "websocket" } })).status;
    assert.equal((await sign()).cls, "own");
    const freeze = async () => {
      assert.equal((await host.freeze(spec.incarnation, 60_000)).ok, true);
      await host.abortApp("moving");
      assert.deepEqual(await sign(), { cls: "moving", woke: 0 });
    };
    // Its AppHost evicted, its code still running past the freeze
    await freeze();
    evict();
    assert.equal((await sign()).cls, "moving", "a new AppHost in the freeze: asked of the code");
    await host.unfreeze();
    evict();
    aborts = 0;
    assert.equal(rows(), 1);
    assert.notEqual(await socket(), 503);
    assert.equal(aborts, 1);
    assert.equal(rows(), 0);
    assert.equal((await sign()).cls, "own");
    // Evicted again: nothing is stopped now (it may hold WebSockets)
    evict();
    await t.text("/fired");
    assert.equal(aborts, 1);
    // Cancelled with requests that overlap: one from the freeze still runs
    await freeze();
    const running = host.begin(spec);
    await host.unfreeze();
    aborts = 0;
    const s1 = socket();
    await tick(40);
    const later = t.text("/fired");
    await tick(40);
    assert.equal(aborts, 0, "not cut off");
    host.end(false, running);
    assert.notEqual(await s1, 503);
    assert.equal((await later).status, 200);
    assert.equal(aborts, 1);
    assert.equal((await sign()).cls, "own");
    // One that doesn't end: the WebSocket tries again later, the rest goes on
    await freeze();
    const long = host.begin(spec);
    await host.unfreeze();
    const keep = HOST_LIMITS.thawMs;
    HOST_LIMITS.thawMs = 60;
    try {
      assert.equal(await socket(), 503);
      assert.equal((await t.text("/alarm")).status, 200, "it writes");
    } finally {
      HOST_LIMITS.thawMs = keep;
    }
    host.end(false, long);
    // A freeze that found it busy leaves no mark of its own
    await t.text("/fired");
    const busy = host.begin(spec);
    assert.ok("error" in (await host.freeze(spec.incarnation, 60_000, undefined, 30)));
    host.end(false, busy);
    assert.equal(rows(), 0);
  } finally {
    t.c.cleanup();
  }
});

await test("a deploy while the old code still runs and its AppHost was evicted: the first request gets the new code; without a deploy nothing is stopped (it may hold WebSockets)", async () => {
  const app = (v: string) => `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const room = new URL(request.url).pathname === "/room" ? await this.env.OBJECTS.Room.get("r1").says() : "";
    return new Response("${v} " + (this.n = (this.n || 0) + 1) + " " + room);
  }
}
export class Room extends DurableObject { says() { return "${v} " + (this.n = (this.n || 0) + 1); } }`;
  const t = await setup({ files: { "index.js": app("v1") } });
  try {
    // A new instance of each AppHost; their facets run on (work left, as waitUntil)
    const evict = () => t.c.hosts.hosts.clear();
    const aborted = () => t.c.facets.aborted.splice(0).sort();
    assert.equal((await t.text("/room")).body, "v1 1 v1 1");
    evict();
    aborted();
    assert.equal((await t.text("/room")).body, "v1 2 v1 2", "the same code: the same instances");
    assert.deepEqual(aborted(), []);
    t.c.write("apps/objs/index.js", app("v2"));
    assert.equal((await t.c.apps.deploy({ name: "objs" }, "acme")).error, undefined);
    evict();
    aborted();
    assert.equal((await t.text("/room")).body, "v2 1 v2 1");
    assert.deepEqual(aborted(), ["objs:preview", "objs:preview:Room:r1"]);
    evict();
    assert.equal((await t.text("/room")).body, "v2 2 v2 2");
    assert.deepEqual(aborted(), []);
    // A stop that fails isn't taken for one: the next instance tries again
    t.c.write("apps/objs/index.js", app("v3"));
    assert.equal((await t.c.apps.deploy({ name: "objs" }, "acme")).error, undefined);
    evict();
    const { abort } = t.c.facets.facets;
    t.c.facets.facets.abort = () => { throw new Error("no abort (test)"); };
    assert.equal((await t.text("/")).body, "v2 3 ");
    t.c.facets.facets.abort = abort;
    evict();
    assert.equal((await t.text("/")).body, "v3 1 ");
  } finally {
    t.c.cleanup();
  }
});

await test("object counts don't drift: two first calls of one object at once (the plan not known yet), an object of an earlier app replaced, an app deleted meanwhile", async () => {
  const t = await setup();
  try {
    const apps = t.c.apps as any;
    const inc = apps.app("objs").created_at;
    const kept = () => JSON.stringify([apps.objectStats().bytes, apps.objectStats().extra, [...apps.objectStats().apps]]);
    const check = (what: string) => {
      const k = kept();
      apps.forgetObjectStats();
      assert.equal(k, kept(), what);
    };
    apps.objectStats();
    const tier = apps.tier.bind(apps);
    apps.tier = async () => (await tick(5), tier());
    await Promise.all([apps.registerObject("objs", "preview", "Room", "twice", inc), apps.registerObject("objs", "preview", "Room", "twice", inc)]);
    assert.equal(apps.objectStats().extra, 1);
    check("registered twice at once");
    // Rows of an earlier app of the name: replaced without reading every row
    t.c.sql.exec("INSERT INTO app_object (app, env, cls, name, incarnation, bytes, created_at) VALUES ('objs', 'preview', 'Room', 'old', 'earlier', 700, 'x')");
    apps.forgetObjectStats();
    const stats = apps.objectStats();
    assert.deepEqual(await apps.registerObject("objs", "preview", "Room", "old", inc), { ok: true });
    assert.equal(apps.stats, stats, "not counted again");
    check("replaced");
    const late = apps.registerObject("objs", "preview", "Room", "late", inc);
    t.c.sql.exec("DELETE FROM app WHERE name = 'objs'");
    assert.match((await late).error, /doesn't exist anymore/);
    assert.equal(t.c.sql.exec("SELECT 1 FROM app_object WHERE name = 'late'").toArray().length, 0, "no row for a deleted app");
  } finally {
    t.c.cleanup();
  }
});

await test("a sweep sets its next alarm before it starts (a deploy halfway loses nothing); a stop that fails after the restore isn't tried again", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    await t.settle();
    const apps = t.c.apps as any;
    let alarm: number | null = null;
    apps.o.state.storage = { getAlarm: async () => alarm, setAlarm: async (at: number) => void (alarm = at) };
    const left = () => t.c.sql.exec("SELECT op, tries FROM app_object_sweep").toArray();
    const ns = t.c.workerEnv.APP_HOST;
    const get = ns.get.bind(ns);
    let fail: (e: Error) => void = () => {};
    let asked = 0;
    ns.get = (id: unknown) => {
      const stub = get(id);
      return new Proxy(stub, { get: (o: any, k) => (k === "abortApp" ? () => (asked++, new Promise((_, no) => (fail = no))) : typeof o[k] === "function" ? o[k].bind(o) : o[k]) });
    };
    t.c.sql.exec("DELETE FROM app_object WHERE NOT (cls = 'Room')");
    const out = await t.c.apps.deleteApp("objs", "acme");
    await tick(10);
    assert.equal(asked, 1, "the stop is under way");
    assert.ok(alarm !== null && alarm <= Date.now() + 60_000, "the alarm is set already");
    // The alarm fires during it, and is gone: the next one is set at once
    alarm = null;
    const again = apps.sweepObjects();
    await tick(10);
    assert.ok(alarm !== null, "set again");
    const row = t.c.sql.exec("SELECT data FROM trash WHERE id = ?", out.trashId).toArray()[0] as any;
    assert.ok((await apps.restoreTrashedApp(JSON.parse(row.data), "acme", out.trashId)).restored);
    fail(new Error("not now"));
    await again;
    assert.equal(left().length, 0, "the app is live: no more stops");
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
    t.c.apps.forgetObjectStats();
    const r = await t.c.apps.registerObject("objs", "preview", "Room", "one-too-many", app.created_at);
    assert.match(String((r as any).error), /250,000 Durable Objects, the limit/);
    assert.match((await t.text("/room/one-too-many?who=x", "preview", { method: "POST" })).body, /This app ran into an error|limit/);
    assert.deepEqual(await t.c.apps.registerObject("objs", "preview", "App", "main", app.created_at), { ok: true }, "main always");
    // The free plan: no new objects, and an existing one is read-only (its data kept)
    const spec = await t.visitorSpec();
    (t.c.apps as any).o.isPaid = async () => false;
    (t.c.apps as any).paidCache = null;
    assert.match(String(((await t.c.apps.registerObject("objs", "preview", "Room", "new-one", app.created_at)) as any).error), /need a saved card with a monthly top-up or auto-recharge/);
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

await test("scripts and queries on any object (className/objectName), on its AppHost; the undo puts back that object only (its bookmark)", async () => {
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
    assert.match(live.undo, /^Possible until/);
    assert.deepEqual(t.c.hosts.pitr.calls.filter((x: any) => x.op === "bookmark").map((x: any) => x.id), ["c1:objs:production:Room:r1"], "that object's bookmark");
    const q2 = (await t.c.apps.queryDb({ name: "objs", env: "production", sql: "SELECT who FROM people", className: "Room", objectName: "r1" })) as any;
    assert.deepEqual(q2.rows, [{ who: "BOB" }]);
    // The undo: Room r1 back, and the card says which object
    t.c.apps.undoPollMs = 5;
    const ask = t.c.apps.requestRestore({ app: "objs", run: live.run }, "acme") as any;
    assert.match((t.c.sql.exec("SELECT body FROM card WHERE id = ?", ask.cardId).toArray()[0] as any).body, /puts the object Room\/r1 of objs back/);
    const done = (await decideCard({ sql: t.c.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme" } as any, ask.cardId, "approve", undefined, undefined, t.c.apps.cardActions())) as any;
    assert.match(String(done.card?.result), /^Put the object Room\/r1 back to before scripts\/upper\.sql ran/, JSON.stringify(done));
    const q3 = (await t.c.apps.queryDb({ name: "objs", env: "production", sql: "SELECT who FROM people", className: "Room", objectName: "r1" })) as any;
    assert.deepEqual(q3.rows, [{ who: "bob" }]);
    assert.ok(!t.c.hosts.pitr.calls.some((x: any) => x.op === "restore" && x.id !== "c1:objs:production:Room:r1"), "no other object");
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

// ---------- The old database copies in the company DO ----------

await test("the old database copies kept after the move are deleted by the sweep once their 7 days are over", async () => {
  const t = await setup();
  try {
    const deleted: string[] = [];
    t.c.legacyFacets.facets.delete = (name: string) => void deleted.push(name);
    const until = new Date(Date.now() + 3 * 86400_000).toISOString();
    t.c.sql.exec("INSERT INTO app_db_move (id, app, env, started_at, ok, retired_facet, retired_until) VALUES ('m1', 'objs', 'preview', ?, 1, 'objs:preview', ?)", new Date().toISOString(), until);
    assert.equal(t.c.apps.sweepRetiredFacets(), 0, "kept until retired_until");
    assert.deepEqual(deleted, []);
    assert.equal(t.c.apps.sweepRetiredFacets(Date.now() + 4 * 86400_000), 1);
    assert.deepEqual(deleted, ["objs:preview"]);
    assert.ok(t.c.sql.exec("SELECT retired_deleted_at FROM app_db_move WHERE id = 'm1'").toArray()[0].retired_deleted_at);
    assert.equal(t.c.apps.sweepRetiredFacets(Date.now() + 5 * 86400_000), 0, "once");
    // The app's own database (on its AppHost) is untouched
    assert.match((await t.text("/a", "preview", { method: "POST" })).body, /hits/);
  } finally {
    t.c.cleanup();
  }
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

await test("paid companies have no total: storage is billed per MB-day", () => {
  assert.equal(APP_OBJECT_LIMITS.paid.total, Number.POSITIVE_INFINITY);
  assert.equal(APP_OBJECT_LIMITS.free.total, 10 * 1024 * 1024);
});

await test("the storage guard: objects holding more than the budget can pay to the month's end are \"full\" (only deleting works, also through RPC), no new objects; read-only objects on the free plan refuse writes through RPC too", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    const app = t.c.sql.exec("SELECT created_at FROM app WHERE name = 'objs'").toArray()[0] as any;
    // $50 of SQLite to the month's end; the budget: the included $10 (no wallet)
    const now = Date.now();
    const bytes = Math.ceil(50 / (USAGE_PRICES.storage_byte_ms * (nextMonthStart(now) - now)));
    t.c.apps.noteObjectSize("objs", "preview", "Room", "r1", bytes);
    const st = await t.c.apps.usageStatus(true);
    assert.equal(st.reached, false, "not stopped: only growth is refused");
    assert.equal(t.c.apps.storageFull(), true);
    const rec = await t.c.apps.record("objs", "preview");
    assert.equal(rec.full, true);
    assert.match(String(((await t.c.apps.registerObject("objs", "preview", "Room", "new", app.created_at)) as any).error), /storage can't grow this month.*Nothing is deleted/);
    const r = await t.text("/room/r1?who=b", "preview", { method: "POST" });
    assert.match(r.body, /This app ran into an error/, "a write through RPC is refused");
    await t.settle();
    assert.ok(readAppLogs(t.c.sql as any, { app: "objs", env: "preview" }).some((l) => /database is full/.test(l.text)));
    assert.deepEqual(JSON.parse((await t.text("/room/r1")).body).people, ["a"], "reads work");
    t.c.apps.noteObjectSize("objs", "preview", "Room", "r1", 1000);
    await t.c.apps.usageStatus(true);
    assert.equal((await t.c.apps.record("objs", "preview")).full, undefined, "within the budget again");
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

await test("without a saved card an object sets no alarm (FREE_REFUSED.alarms) and opens no WebSocket; an alarm set while it had one waits (review of #704)", async () => {
  const t = await setup();
  try {
    await t.text("/alarm");
    const id = "c1:objs:preview:App:main";
    const host = t.c.hosts.hosts.get(id);
    const storage = t.c.hosts.storages.get(id);
    // The card is gone
    (t.c.apps as any).o.isPaid = async () => false;
    (t.c.apps as any).paidCache = null;
    const set = await t.text("/alarm");
    assert.ok(set.status >= 500, `${set.status} ${set.body}`);
    // Its facet's code keeps the default calls out: a facet counts them over its whole life, so 20 would stop a busy App "main" (review of #704)
    assert.deepEqual(t.c.calls.at(-1)!.code.limits, { ...APP_LIMITS, cpuMs: APP_FREE_CPU_MS });
    await t.settle();
    const lines = readAppLogs(t.c.sql as any, { app: "objs", env: "preview" }).map((r) => r.text);
    assert.ok(lines.some((l) => l.includes(FREE_REFUSED.alarms)), lines.join("\n"));
    const ws = await t.text("/plainws", "preview", { headers: { upgrade: "websocket" } });
    assert.equal(ws.status, 403);
    assert.equal(ws.body, FREE_REFUSED.websockets);
    // The alarm from before: not run, again in a while
    const before = Date.now();
    await host.alarm({ retryCount: 0 });
    assert.ok(Number(await storage.getAlarm()) >= before + HOST_LIMITS.alarmRetryMs - 1000, "waits");
    assert.deepEqual(JSON.parse((await t.text("/fired")).body), { fired: 0 }, "it didn't run");
  } finally {
    t.c.cleanup();
  }
});

await test("the AppHost's busy header never reaches a visitor", async () => {
  const res = adjustHeaders(new Response("busy", { status: 503, headers: { "x-openpolsia-busy": "1", "retry-after": "1" } }));
  assert.equal(res.headers.get("x-openpolsia-busy"), null);
  assert.equal(res.headers.get("retry-after"), "1");
});

// ---------- The guard, classes gone ----------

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

await test("ctx.storage in an app: only what apps use; point-in-time recovery and anything not on the list throw, also with the built-ins replaced first, and for good (on the prototype)", async () => {
  /** A storage as workerd's: its methods on a prototype (new per case: the lock is for good) */
  const storageClass = () => {
    const reached: string[] = [];
    const base = fakeStorage();
    class Storage {
      kv = { get: () => undefined, list: () => new Map(), put: () => {}, delete: () => true };
      get sql() { return base.sql; }
      get(...a: any[]) { return base.get(...(a as [string])); }
      list() { return base.list(); }
      put(...a: any[]) { return base.put(...(a as [string, unknown])); }
      delete(k: string) { return base.delete(k); }
      deleteAll() { return base.deleteAll(); }
      transaction(fn: any) { return base.transaction(fn); }
      transactionSync(fn: any) { return base.transactionSync(fn); }
      async getAlarm() { return null; }
      async setAlarm() {}
      async deleteAlarm() {}
      async sync() {}
      async getCurrentBookmark() { reached.push("getCurrentBookmark"); return "b1"; }
      async getBookmarkForTime() { reached.push("getBookmarkForTime"); return "b0"; }
      async onNextSessionRestoreBookmark() { reached.push("onNextSessionRestoreBookmark"); return "undo"; }
      /** One Cloudflare might add */
      somethingNew() { reached.push("somethingNew"); }
      get newGetter() { reached.push("newGetter"); return 1; }
    }
    return { Storage, reached };
  };
  const PITR = ["getCurrentBookmark", "getBookmarkForTime", "onNextSessionRestoreBookmark"];
  const app = (prelude: string) => `${prelude}
import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const s = this.ctx.storage;
    const said = async (f) => { try { await f(); return "ran"; } catch (e) { return String(e && e.message || e); } };
    const out = {};
    for (const m of ${JSON.stringify(PITR)}) out[m] = await said(() => s[m](Date.now()));
    out.somethingNew = await said(() => s.somethingNew());
    out.newGetter = await said(() => s.newGetter);
    const proto = Object.getPrototypeOf(s);
    out.undo = await said(() => { delete proto.getCurrentBookmark; proto.getCurrentBookmark = () => "mine"; Object.defineProperty(proto, "getCurrentBookmark", { value: () => "mine" }); });
    out.after = await said(() => s.getCurrentBookmark());
    out.own = await said(() => { try { s.getCurrentBookmark = () => "mine"; } catch (e) {} return s.getCurrentBookmark(); });
    s.sql.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
    s.transactionSync(() => s.sql.exec("INSERT INTO t VALUES ('a')"));
    await s.put("k", "v");
    await s.sync();
    out.works = [s.sql.exec("SELECT v FROM t").toArray().map((r) => r.v).join(), await s.get("k"), (await s.list()).size, await s.getAlarm(), typeof s.kv.get];
    return Response.json(out);
  }
}`;
  const { loader, cleanup } = fakeLoader();
  const real = { getPrototypeOf: Object.getPrototypeOf, defineProperty: Object.defineProperty, ownKeys: Reflect.ownKeys, desc: Object.getOwnPropertyDescriptor };
  const putBack = () => {
    Object.assign(Object, { getPrototypeOf: real.getPrototypeOf, defineProperty: real.defineProperty, getOwnPropertyDescriptor: real.desc });
    Reflect.ownKeys = real.ownKeys;
  };
  try {
    let n = 0;
    const run = async (o: { prelude?: string; caches?: boolean }) => {
      const id = "pitr" + ++n;
      const modules: Record<string, any> = { "index.js": { js: app(o.prelude || "") }, [WRAPPER_MODULE]: { js: wrapperSource({ soft: 1e8, hard: 1e9, classes: ["App"], appClass: true, caches: o.caches }) } };
      if (o.caches) modules[CACHES_MODULE] = { js: cachesModuleSource() };
      const worker = loader.get(id, () => ({ compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, modules, env: {} }));
      const { mod } = await worker.ready;
      const { Storage, reached } = storageClass();
      const obj = new mod.App({ storage: new Storage(), id: { toString: () => id }, waitUntil() {}, abort() {} }, { __OBJECTS: {} });
      const res = await obj.fetch(new Request("https://x/"));
      const text = await res.text();
      let out: any;
      try { out = JSON.parse(text); } catch { throw new Error(text + " " + decodeURIComponent(res.headers.get("x-openpolsia-exception") || "")); }
      return { out, reached, Storage };
    };
    const blocked = /^ctx\.storage\.(\w+) isn't available to apps on OpenPolsia/;
    const check = ({ out, reached }: { out: any; reached: string[] }, what: string) => {
      for (const m of [...PITR, "somethingNew", "newGetter"]) assert.equal(out[m].match(blocked)?.[1], m, `${what}: ${m}: ${out[m]}`);
      assert.match(out.after, blocked, what + ": still blocked after the app tried to put it back");
      assert.match(out.own, blocked, what + ": nor on the object itself");
      assert.deepEqual(reached, [], what + ": the runtime's own methods were never reached");
      assert.deepEqual(out.works, ["a", "v", 1, null, "function"], what + ": SQL, transactions, the key-value API, sync and alarms work");
    };
    check(await run({}), "an app");
    check(await run({ caches: true }), "with the caches module");
    // The app's code runs before the wrapper's: it replaces the built-ins
    // the lock would use, so that it finds nothing to replace
    const tamper = `Object.getPrototypeOf = () => null; Reflect.ownKeys = () => []; Object.getOwnPropertyDescriptor = () => undefined; Object.defineProperty = (o) => o;`;
    let tampered;
    try {
      tampered = await run({ caches: true, prelude: tamper });
    } finally {
      putBack();
    }
    check(tampered, "built-ins replaced by the app first");
    // For good: on the prototype, so another object of the sandbox (and
    // OpenPolsia's own unguarded storage, __rawCtx) gets the same
    const { Storage, reached } = await run({ caches: true });
    await assert.rejects(async () => new Storage().onNextSessionRestoreBookmark("b0"), /ctx\.storage\.onNextSessionRestoreBookmark isn't available to apps/);
    assert.deepEqual(reached, []);
  } finally {
    putBack();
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

await test("many objects: counted without reading every row; a deleted app's are stopped and wiped in batches, a failing one is tried again; a restore stops the stopping", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=a", "preview", { method: "POST" });
    await t.settle();
    const apps = t.c.apps as any;
    const inc = apps.app("objs").created_at;
    // The counts follow new objects and size reports as a fresh read would
    const fresh = () => {
      const kept = JSON.stringify([apps.objectStats().bytes, apps.objectStats().extra, [...apps.objectStats().apps]]);
      apps.forgetObjectStats();
      assert.equal(kept, JSON.stringify([apps.objectStats().bytes, apps.objectStats().extra, [...apps.objectStats().apps]]));
    };
    assert.deepEqual(await apps.registerObject("objs", "preview", "Room", "n1", inc), { ok: true });
    assert.deepEqual(await apps.registerObject("objs", "preview", "Room", "n1", inc), { ok: true });
    apps.noteObjectSize("objs", "preview", "Room", "n1", 300_000);
    apps.noteObjectSize("objs", "preview", "Room", "n1", 100_000);
    apps.noteObjectSize("objs", "preview", "Room", "not-there", 5_000_000);
    fresh();
    const exec = t.c.sql.exec.bind(t.c.sql);
    const seen: string[] = [];
    (t.c.sql as any).exec = (q: string, ...a: any[]) => (seen.push(q), exec(q, ...a));
    await apps.registerObject("objs", "preview", "Room", "n2", inc);
    apps.noteObjectSize("objs", "preview", "Room", "n2", 200_000);
    assert.ok(!seen.some((q) => /(COUNT|SUM)\([^)]*\).*app_object/.test(q)), "no count or sum over the rows");
    (t.c.sql as any).exec = exec;
    fresh();
    assert.equal(t.c.apps.list("acme").find((a) => a.name === "objs")!.objectCount.preview, 3);

    for (let i = 0; i < 1100; i++) exec("INSERT INTO app_object (app, env, cls, name, incarnation, bytes, created_at) VALUES ('objs', 'preview', 'Room', ?, ?, 0, 'x')", "f" + i, inc);
    apps.forgetObjectStats();
    const left = () => Number(exec("SELECT COUNT(*) AS n FROM app_object_sweep").toArray()[0].n);
    // Deleted: stopped, 500 an invocation; restored: the rest isn't
    const out = await t.c.apps.deleteApp("objs", "acme");
    assert.equal(left(), 1104);
    await t.settle();
    await apps.sweeping;
    assert.equal(left(), 604, "one run");
    assert.ok(apps.sweepPending());
    const row = exec("SELECT data FROM trash WHERE id = ?", out.trashId).toArray()[0] as any;
    assert.ok((await apps.restoreTrashedApp(JSON.parse(row.data), "acme", out.trashId)).restored);
    assert.equal(left(), 0);
    // For good: every object's wipe, also the one that fails first
    const destroyed: string[] = [];
    let fails = 2;
    const ns = t.c.workerEnv.APP_HOST;
    const get = ns.get.bind(ns);
    const idOf = ns.idFromName.bind(ns);
    const names = new Map<unknown, string>();
    ns.idFromName = (n: string) => {
      const id = idOf(n);
      names.set(id, n);
      return id;
    };
    ns.get = (id: unknown) => {
      const stub = get(id);
      const name = names.get(id) || String(id);
      return new Proxy(stub, {
        get: (o: any, k) =>
          k === "destroy"
            ? async (i: string) => {
                if (name.endsWith(":f7") && fails-- > 0) throw new Error("not now");
                destroyed.push(name);
                return o.destroy(i);
              }
            : typeof o[k] === "function"
              ? o[k].bind(o)
              : o[k]
      });
    };
    apps.removeAppData(apps.app("objs"));
    exec("DELETE FROM app WHERE name = 'objs'");
    assert.equal(apps.objectStats().extra, 0);
    for (let i = 0; i < 8 && apps.sweepPending(); i++) {
      await t.settle();
      await apps.sweepObjects();
    }
    assert.equal(left(), 0);
    assert.equal(new Set(destroyed).size, 1104);
    assert.equal(destroyed.length, 1104, "each once");
    assert.ok(fails < 0, "failed twice, then done");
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

await test("an object out of subrequests (the runtime's own spent mark) restarts once idle, but not while it holds a WebSocket it ws.accept()ed; an app's own error text alone restarts nothing", async () => {
  const Real = (globalThis as any).WebSocket;
  class FakeWS {
    l: Record<string, ((...a: unknown[]) => void)[]> = {};
    accept() {}
    addEventListener(type: string, f: (...a: unknown[]) => void) {
      (this.l[type] ||= []).push(f);
    }
    close() {
      for (const f of this.l.close || []) f({});
    }
  }
  (globalThis as any).WebSocket = FakeWS;
  const app = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const room = this.env.OBJECTS.Room.get("r1");
    try { return new Response(String(await room[new URL(request.url).pathname.slice(1)]())); } catch (e) { return new Response("error: " + e.message); }
  }
}
export class Room extends DurableObject {
  async open() { const ws = new WebSocket("wss://example.com"); ws.accept(); globalThis.__acceptedWs = ws; return "open"; }
  async spend() { throw new Error("Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits"); }
  async says() { throw new Error("the API said: too many subrequests, slow down"); }
}
`;
  const t = await setup({ files: { "index.js": app } });
  try {
    const room = "objs:preview:Room:r1";
    t.c.facets.aborted.length = 0;
    assert.match((await t.text("/says")).body, /the API said/);
    await t.settle();
    assert.deepEqual(t.c.facets.aborted, [], "not Cloudflare's error");
    assert.equal((await t.text("/open")).body, "open");
    assert.match((await t.text("/spend")).body, /Too many subrequests/);
    await t.settle();
    assert.deepEqual(t.c.facets.aborted, [], "a WebSocket is open: kept");
    (globalThis as any).__acceptedWs.close();
    assert.match((await t.text("/spend")).body, /Too many subrequests/);
    await t.settle();
    assert.deepEqual(t.c.facets.aborted, [room], "restarted once idle, with no socket open");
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
      // (a bucket: the deploy lists the folder's images in it, doc-files.ts)
      c.workerEnv.FILES = { list: async () => ({ objects: [], truncated: false }) };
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
    // Its alarm waits its turn: behind the others that were refused
    t.c.apps.busyObjectsMax = 200;
    await roomHost.call(room, "join", ["x"]);
    t.c.apps.busyObjectsMax = 1;
    for (let i = 0; i < 100; i++) t.c.apps.objectLease("objs", "preview", "Room", "w" + i, Date.now(), true);
    const r9 = t.c.hosts.hosts.get("c1:objs:preview:Room:r9") as any;
    r9.leaseUntil = 0;
    (t.c.apps as any).leases.delete("objs:preview:Room:r9");
    await r9.alarm({ retryCount: 0 });
    const at = Number(await t.c.hosts.storages.get("c1:objs:preview:Room:r9").getAlarm()) - Date.now();
    assert.ok(at > 60_000 + 99 * 5000 && at <= 60_000 + 101 * 5000, String(at));
  } finally {
    t.c.cleanup();
  }
});

await test("who waits for a place among the busy objects: not a renewal, the app's main object or a D1 database its config names; other objects and alarms do; after a no, calls wait again until it is yes", async () => {
  const files = { "index.js": OBJECTS_APP, "openpolsia.json": '{"d1":["DB"],"kv":["STORE"]}' };
  const t = await setup({ files });
  try {
    const base = await t.visitorSpec();
    assert.deepEqual(base.stores, { [KV_CLASS]: ["STORE"], [D1_CLASS]: ["DB"] }, "the record says which");
    /** An object whose company DO answers about its place when told to */
    const object = async (cls: string, name: string, run: () => Promise<unknown>) => {
      await run(); // registered, its place held
      const host = t.c.hosts.hosts.get(`c1:objs:preview:${cls}:${name}`) as any;
      const control = host.control.bind(host);
      const asked: { alarm: boolean; answer: (r?: unknown) => void }[] = [];
      host.control = (id: string) => ({ ...control(id), appObjectLease: (...a: any[]) => new Promise((ok) => asked.push({ alarm: !!a[4], answer: (r = { ok: true, ms: 5000, free: 9 }) => ok(r) })) });
      const left = (ms: number) => void (host.leaseUntil = Date.now() + ms);
      /** "done", "waits" or the error, after a moment */
      const now = (p: Promise<unknown>) => Promise.race([p.then(() => "done", (e) => String(e.message)), tick(60).then(() => "waits")]);
      return { host, asked, left, now, run };
    };
    const no = { error: "This company has 200 Durable Objects busy at once, the most: try again in a few seconds." };
    const d1 = (name: string, spec = { ...base, cls: D1_CLASS, name }) => hostStub(t.c.workerEnv, spec, D1_CLASS, name).call(spec, "query", [[{ sql: "SELECT 1 AS n", params: [] }], false, false]);
    const kv = (name: string, spec = { ...base, cls: KV_CLASS, name }) => hostStub(t.c.workerEnv, spec, KV_CLASS, name).call(spec, "read", [["k"], true]);
    const main = async () => {
      const r = await hostStub(t.c.workerEnv, base, MAIN_CLASS, MAIN_OBJECT).fetch(withSpec(new Request("https://objs--acme.openpolsia.app/x"), base));
      if (r.status !== 200) throw new Error(await r.text());
    };
    const room = { ...base, cls: "Room", name: "r1" };
    for (const o of [await object(D1_CLASS, "DB", () => d1("DB")), await object(KV_CLASS, "STORE", () => kv("STORE")), await object(MAIN_CLASS, MAIN_OBJECT, main)]) {
      // Quiet for longer than its place lasts: it goes on, one question out
      o.left(-1);
      assert.equal(await o.now(o.run()), "done");
      assert.equal(await o.now(o.run()), "done");
      assert.equal(o.asked.length, 1);
      o.asked[0].answer();
      await tick();
      assert.equal(await o.now(o.run()), "done");
      assert.equal(o.asked.length, 1, "its place is held: nothing to ask");
      // A no: the next call waits for an answer, until it is yes
      o.left(-1);
      assert.equal(await o.now(o.run()), "done");
      o.asked[1].answer(no);
      await tick();
      const second = o.run();
      assert.equal(await o.now(second), "waits");
      o.asked[2].answer(no);
      assert.match(String(await o.now(second)), /busy at once/);
      const third = o.run();
      assert.equal(await o.now(third), "waits");
      o.asked[3].answer();
      assert.equal(await o.now(third), "done");
      o.left(-1);
      assert.equal(await o.now(o.run()), "done", "and then it goes on at once again");
      o.asked[4].answer();
      await tick();
    }
    const others = [
      await object("Room", "r1", () => hostStub(t.c.workerEnv, room, "Room", "r1").call(room, "join", ["x"])),
      // App code can name any object of the D1 class: not one its config has
      await object(D1_CLASS, "made-up", () => d1("made-up")),
      // nor one that is a KV namespace's name, and the other way around
      await object(D1_CLASS, "STORE", () => d1("STORE")),
      await object(KV_CLASS, "DB", () => kv("DB"))
    ];
    for (const o of others) {
      o.left(-1);
      const first = o.run();
      assert.equal(await o.now(first), "waits");
      o.asked[0].answer();
      assert.equal(await o.now(first), "done");
      // Its place runs out soon: renewed meanwhile
      o.left(1_000);
      assert.equal(await o.now(o.run()), "done");
      assert.equal(o.asked.length, 2);
      // Refused although it had a place (the company's object started again)
      o.asked[1].answer(no);
      await tick();
      const next = o.run();
      assert.equal(await o.now(next), "waits");
      o.asked[2].answer(no);
      assert.match(String(await o.now(next)), /busy at once/);
    }
    // An alarm without a place waits for it, also the main object's
    const app = t.c.hosts.hosts.get("c1:objs:preview:App:main") as any;
    app.leaseUntil = 0;
    const asked: boolean[] = [];
    app.control = ((control) => (id: string) => ({ ...control(id), appObjectLease: async (...a: any[]) => (asked.push(a[4]), { ...no, retryMs: 90_000 }) }))(app.control);
    await app.alarm({ retryCount: 0 });
    assert.deepEqual(asked, [true]);
    const at = Number(await t.c.hosts.storages.get("c1:objs:preview:App:main").getAlarm()) - Date.now();
    assert.ok(at > 80_000 && at <= 90_000, String(at));
  } finally {
    t.c.cleanup();
  }
});

await test("the monthly budget and turning an app off stop a D1 database and the main object as before: not by their place", async () => {
  const t = await setup({ files: { "index.js": OBJECTS_APP, "openpolsia.json": '{"d1":["DB"]}' } });
  try {
    const base = await t.visitorSpec();
    const spec = { ...base, cls: D1_CLASS, name: "DB" };
    const host = hostStub(t.c.workerEnv, spec, D1_CLASS, "DB");
    const ask = () => host.call(spec, "query", [[{ sql: "SELECT 1 AS n", params: [] }], false, false]).then(() => "ran", (e) => String(e.message));
    assert.equal(await ask(), "ran");
    const h = t.c.hosts.hosts.get(`c1:objs:preview:${D1_CLASS}:DB`) as any;
    // Its report hears the budget is reached: the next call is refused
    h.leaseUntil = 0;
    h.heard({ overLimit: false, budget: new Date(nextMonthStart(Date.now())).toISOString(), stop: 1 });
    assert.match(await ask(), /monthly budget is reached/);
    // Turned off: the record has no sandbox id, so nothing calls it
    t.c.apps.setDisabled("objs", true);
    const rec = await t.c.apps.record("objs", "preview");
    assert.deepEqual([rec.disabled, rec.version!.loaderId], [true, null]);
  } finally {
    t.c.cleanup();
  }
});

// esbuild's output of a worker that exports helpers next to its classes
// (simplerauth, flaredream-login): Cloudflare runs it as it is
const HELPERS_APP = `import { DurableObject } from "cloudflare:workers";
var CodeDO = class extends DurableObject {
  async fetch(request) { return new Response("code " + new URL(request.url).pathname); }
};
class UserDO extends DurableObject {
  async hello() { return "hi"; }
}
async function handleManagement(request, env) {
  return new Response("managed");
}
function* ids() { yield 1; }
function plainHelper(x) { return x; }
const arrowHelper = async (x) => x;
const syncArrow = (x) => x;
var asyncExpr = async function (x) { return x; };
// (a bundled library's inner function of a class's name doesn't hide the class)
function lib() { function UserDO() { return 1; } return UserDO(); }
var main_default = {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/manage") return handleManagement(request, env);
    if (u.pathname === "/classes") return Response.json(Object.keys(env.OBJECTS).sort());
    if (u.pathname === "/user") return new Response(await env.OBJECTS.UserDO.get("u1").hello());
    return env.OBJECTS.CodeDO.get("c1").fetch(request);
  }
};
export {
  CodeDO,
  UserDO,
  main_default as default,
  handleManagement,
  ids,
  plainHelper,
  arrowHelper as arrow,
  syncArrow,
  asyncExpr
};
`;

await test("a worker that exports functions next to its Durable Object classes: async, generator and arrow ones are left out (no constructors), a plain function is wrapped (harmless); every request works", async () => {
  assert.deepEqual(exportedClasses(HELPERS_APP), ["CodeDO", "UserDO", "plainHelper"]);
  const t = await setup({ files: { "index.js": HELPERS_APP }, name: "helpers" });
  try {
    const manage = await t.text("/manage");
    assert.equal(manage.status, 200, manage.body + " " + String(manage.error || ""));
    assert.equal(manage.body, "managed");
    assert.equal((await t.text("/x", "production")).body, "code /x");
    assert.equal((await t.text("/user")).body, "hi");
    assert.deepEqual(JSON.parse((await t.text("/classes")).body), ["CodeDO", "UserDO", "plainHelper"]);
  } finally {
    t.c.cleanup();
  }
});

await test("classes compiled to older JavaScript stay classes: TypeScript's ES5 output, Babel's, a constructor function, an arrow called at once that returns a class", () => {
  const ES5 = `var Counter = /** @class */ (function (_super) {
    __extends(Counter, _super);
    function Counter(ctx, env) { return _super.call(this, ctx, env) || this; }
    Counter.prototype.fetch = function (request) { return new Response("n"); };
    return Counter;
}(DurableObject));
export { Counter };`;
  assert.deepEqual(exportedClasses(ES5), ["Counter"]);
  const BABEL = `var Room = /*#__PURE__*/function (_DurableObject) {
  _inherits(Room, _DurableObject);
  var _super = _createSuper(Room);
  function Room() { _classCallCheck(this, Room); return _super.apply(this, arguments); }
  return _createClass(Room, [{ key: "fetch", value: function fetch() { return new Response("r"); } }]);
}(DurableObject);
export { Room };`;
  assert.deepEqual(exportedClasses(BABEL), ["Room"]);
  assert.deepEqual(exportedClasses(`function Legacy(state, env) { this.state = state; }\nLegacy.prototype.fetch = function () { return new Response("l"); };\nexport { Legacy };`), ["Legacy"]);
  assert.deepEqual(exportedClasses(`var Made = (() => class extends DurableObject {})();\nconst Made2 = ((base) => class extends base {})(DurableObject);\nexport { Made, Made2 };`), ["Made", "Made2"]);
  // And the ones class extends refuses, each way they are written
  assert.deepEqual(
    exportedClasses(`async function a() {}\nfunction* b() {}\nasync function* c() {}\nconst d = () => 1;\nlet e = x => x;\nvar f = async x => x;\nconst g = async () => 1;\nconst h = async function () {};\nconst i = function* () {};\nconst j = function () {};\nexport { a, b, c, d, e, f, g, h, i, j };`),
    ["j"]
  );
});

await test("busy time counts what the object computes: Cloudflare's clock stands still meanwhile, until scheduler.wait; calls at once count once", async () => {
  const t = await setup();
  const real = { now: Date.now, wait: (globalThis as any).scheduler.wait };
  // The clock as measured on Cloudflare: computing shows after a wait only
  let clock = Date.now(), computed = 0;
  Date.now = () => clock;
  (globalThis as any).scheduler.wait = async (ms: number) => {
    await real.wait(ms);
    clock += computed;
    computed = 0;
  };
  try {
    await t.text("/room/r1?who=ann", "preview", { method: "POST" });
    await t.settle();
    for (const id of ["c1:objs:preview:App:main", "c1:objs:preview:Room:r1"]) {
      const host = t.c.hosts.hosts.get(id);
      const start = host.start.bind(host);
      const compute = <T>(x: T) => ((computed += 600), x);
      host.start = async (...a: unknown[]) => {
        const f = await start(...a);
        return {
          fetch: async (r: Request) => compute(await f.fetch(r)),
          __openpolsiaCall: async (...x: unknown[]) => compute(await f.__openpolsiaCall(...x)),
          __openpolsiaAlarm: async (...x: unknown[]) => compute(await f.__openpolsiaAlarm(...x))
        };
      };
    }
    const took = async (run: () => Promise<unknown>) => {
      const before = usageOf(t.c, "objs").do_ms || 0;
      await run();
      await t.settle();
      return (usageOf(t.c, "objs").do_ms || 0) - before;
    };
    assert.equal(await took(() => t.text("/a")), 600, "a visit");
    const main = t.c.hosts.hosts.get("c1:objs:preview:App:main");
    assert.equal(await took(() => main.alarm({ retryCount: 0 })), 600, "an alarm");
    const room = t.c.hosts.hosts.get("c1:objs:preview:Room:r1");
    const spec = { ...(await t.visitorSpec()), cls: "Room", name: "r1" };
    assert.equal(await took(() => room.call(spec, "join", ["bob"])), 600, "a call");
    assert.equal(await took(() => Promise.all([room.call(spec, "join", ["cy"]), room.call(spec, "join", ["dee"])])), 1200, "two at once: their computing, once");
    assert.equal(await took(() => assert.rejects(room.call(spec, "nope", []))), 600, "one that failed");
    await took(() => t.text("/room/r1"));
    const lines = readAppLogs(t.c.sql as any, { app: "objs", env: "preview" }).map((r) => r.text);
    assert.ok(lines.some((l) => /^Room r1: GET .* 200 600ms/.test(l)), lines.join("\n"));
  } finally {
    Date.now = real.now;
    (globalThis as any).scheduler.wait = real.wait;
    t.c.cleanup();
  }
});

await test("a move's own operation (op quiet, registered; alarmOp quiet; an alarm the object's constructor sets meanwhile) calls the company DO back for nothing: no registration, size or usage report, now or once idle; the caller meters it, its size comes with the answer", async () => {
  const t = await setup();
  try {
    await t.text("/room/r1?who=ann", "preview", { method: "POST" });
    await t.settle();
    const base = await t.visitorSpec();
    const counts = () => new Request("https://openpolsia.internal/__openpolsia/move", { method: "POST", headers: { [OP_HEADER]: MOVE_COUNTS_OP, "Content-Type": "application/json" }, body: "{}" });
    const calls = t.c.hosts.calls.list;
    // (the move passes the sandbox's code: no fetch of it either)
    const port = (t.c.apps as any).movePort();
    const code = await port.codeFor(port.app("objs"), "preview", port.version(base.versionId));
    // A new object: registered by the caller (the company DO) first (class
    // App: Room's constructor sets an alarm, the app's own call)
    const q = { ...base, name: "q1" };
    assert.deepEqual(await t.c.apps.registerObject("objs", "preview", "App", "q1", q.incarnation), { ok: true });
    calls.length = 0;
    const qh = t.c.hosts.ns.get("c1:objs:preview:App:q1");
    const res = await qh.op(q, counts(), { code, quiet: true, registered: true });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json() as any).ok, true);
    assert.ok(Number(res.headers.get(DB_BYTES_HEADER)) >= 0, "its size, for the caller");
    assert.deepEqual((qh as any).usage, {}, "not metered here: the caller does");
    // An object that served before, as a new instance (no size reported yet, no report for a while)
    const r1 = t.c.hosts.ns.get("c1:objs:preview:App:main");
    Object.assign(r1, { reportedBytes: -1, lastFlushAt: 0 });
    const res2 = await r1.op(base, counts(), { code, quiet: true });
    assert.equal(res2.status, 200);
    assert.ok(Number(res2.headers.get(DB_BYTES_HEADER)) > 0);
    await r1.alarmOp(base, "get", null, true);
    // A Room: its constructor sets an alarm (the app's own call, through
    // env.OBJECTS) while the move's operation starts it
    const room = { ...base, cls: "Room", name: "q2" };
    assert.deepEqual(await t.c.apps.registerObject("objs", "preview", "Room", "q2", room.incarnation), { ok: true });
    const q2 = t.c.hosts.ns.get("c1:objs:preview:Room:q2");
    assert.equal((await q2.op(room, counts(), { code, quiet: true, registered: true })).status, 200);
    assert.equal(typeof (await q2.alarmOp(room, "get", null, true)), "number", "the constructor's alarm is set");
    await tick(HOST_LIMITS.idleFlushGapMs > 50 ? 50 : HOST_LIMITS.idleFlushGapMs + 5);
    assert.deepEqual(calls, [], "nothing to the company DO");
    assert.ok(t.c.sql.exec("SELECT 1 FROM app_object WHERE cls = 'App' AND name = 'q1'").toArray().length === 1);
    // The same operation not quiet: it reports (what the move's caused before)
    Object.assign(r1, { reportedBytes: -1, lastFlushAt: 0 });
    await r1.op(base, counts(), { code });
    await tick(5);
    assert.ok(calls.includes("appObjectSize") && calls.includes("appEdgeReport"), calls.join(", "));
  } finally {
    t.c.cleanup();
  }
});

await test("at rest for a move (AppHost.rest): only while frozen, of this app and with nothing running; it writes again; its mark goes with the first start of its code, by anyone, survives a new instance, and freezes only while it is there", async () => {
  const t = await setup();
  try {
    await t.text("/x", "preview", { method: "POST" });
    await t.settle();
    const spec = await t.visitorSpec();
    const h = t.c.hosts.ns.get("c1:objs:preview:App:main") as any;
    assert.equal(await h.rest(spec.incarnation, "m1", null), false, "not frozen");
    assert.deepEqual(await h.freeze(spec.incarnation, 60_000, "m1"), { ok: true, waitedMs: 0, rested: false }, "no mark: not frozen");
    assert.equal(await h.rested("m1"), false);
    assert.equal((await t.text("/x", "preview", { method: "POST" })).status, 200, "it still writes");
    await t.settle();
    const rest = async (m: string) => {
      const f = await h.freeze(spec.incarnation, 60_000, undefined, 0);
      assert.equal(f.ok, true, JSON.stringify(f));
      return h.rest(spec.incarnation, m, null);
    };
    await h.freeze(spec.incarnation, 60_000);
    assert.equal(await h.rest("another app", "m1", null), false);
    h.active++;
    assert.equal(await h.rest(spec.incarnation, "m1", null), false, "a request runs");
    h.active--;
    h.moves++;
    assert.equal(await h.rest(spec.incarnation, "m1", null), false, "a move's own operation runs");
    h.moves--;
    assert.equal(await h.rest(spec.incarnation, "", null), false);
    assert.equal(await h.rest(spec.incarnation, "m1", null), true);
    // Its alarm asked: no code of it runs
    await h.alarmOp(spec, "get", null, true);
    // Another instance (an eviction): the mark is kept
    h.restToken = undefined;
    assert.equal((await h.freeze(spec.incarnation, 60_000, "other")).rested, false, "another copy's mark");
    assert.equal((await h.freeze(spec.incarnation, 60_000, "m1")).rested, true);
    assert.equal(await h.rested("m1"), true);
    // Only read while frozen: gone
    assert.equal((await t.text("/fired")).status, 200);
    await t.settle();
    assert.equal(await h.rested("m1"), false);
    h.restToken = undefined;
    assert.equal(await h.rested("m1"), false, "also in the database");
    // Again, then a write
    await h.unfreeze();
    assert.equal(await rest("m2"), true);
    assert.equal((await t.text("/x", "preview", { method: "POST" })).status, 200, "writes work once it is at rest");
    await t.settle();
    assert.equal((await h.freeze(spec.incarnation, 60_000, "m2")).rested, false);
    // ... and a move's own quiet operation
    assert.equal(await rest("m3"), true);
    const code = await (t.c.apps as any).movePort().codeFor((t.c.apps as any).movePort().app("objs"), "preview", (t.c.apps as any).movePort().version(spec.versionId));
    const counts = new Request("https://openpolsia.internal/__openpolsia/move", { method: "POST", headers: { [OP_HEADER]: MOVE_COUNTS_OP, "Content-Type": "application/json" }, body: "{}" });
    assert.equal((await h.op(spec, counts, { code, quiet: true, registered: true })).status, 200);
    assert.equal((await h.freeze(spec.incarnation, 60_000, "m3")).rested, false);
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
