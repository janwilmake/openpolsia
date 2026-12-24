// Apps from near the visitor (APP_NEAR): copies of files and code in KV
// (src/capabilities/hosting/app-copies.ts), the record in a region's object
// and the pushes to it (app-region.ts), through the real AppEdge, AppRegion
// and CompanyApps. KV, the Worker Loader, SQLite and RPC are fakes; the clock
// (Date) is the test's. In workerd: app-near-workerd-test.
// Run: node scripts/check.mjs app-near
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock } from "node:test";
import { build } from "esbuild";
import { AppEdge, EDGE_LIMITS, type EdgeControl } from "../src/capabilities/hosting/app-edge";
import { COPY_LIMITS, codeId, nearCode, nearOn, writeCode } from "../src/capabilities/hosting/app-copies";
import { AppRegion, REGION_LIMITS, TOLD_LATE, regionOf } from "../src/capabilities/hosting/app-region";
import { saveSecret } from "../src/platform/secrets";
import { CompanyApps } from "../src/capabilities/hosting/apps";
import { AppObjects } from "../src/capabilities/hosting/app-host";
import { Timing } from "../src/capabilities/hosting/app-timing";
import { biggestStep, noteVisit, VISIT_NUMBERS } from "../src/capabilities/hosting/app-visits";
import { RUNTIME_VERSION } from "../src/capabilities/hosting/app-runtime";
// @ts-ignore (a plain script)
import { freshLines, freshQuery, lines, queries, startLines } from "./speed.mjs";
import { edgeControlOf, fakeCompany, fakeLoader } from "./app-fakes";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<unknown>) {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T10:00:00Z") });
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  } finally {
    mock.timers.reset();
  }
}

const copy = <T>(x: T): T => (x === undefined || x === null ? x : structuredClone(x));
const PLACES = { US: { continent: "NA", country: "US", longitude: "-74" }, NL: { continent: "EU", country: "NL" }, SG: { continent: "AS", country: "SG" } };
type Place = keyof typeof PLACES;

function fakeKv() {
  const data = new Map<string, { value: any; metadata: any; ttl?: number }>();
  const kv = {
    mode: "" as "" | "down" | "hang",
    data,
    puts: 0,
    trouble() {
      if (kv.mode === "down") throw new Error("KV is down");
      return kv.mode === "hang" ? new Promise<never>(() => {}) : null;
    },
    async getWithMetadata(key: string, o: any) {
      await kv.trouble();
      const hit = data.get(key);
      if (!hit) return { value: null, metadata: null };
      return { value: o.type === "arrayBuffer" ? new Uint8Array(hit.value).buffer : hit.value, metadata: hit.metadata };
    },
    async put(key: string, value: any, o: any) {
      if (kv.mode === "down") throw new Error("KV is down");
      kv.puts++;
      data.set(key, { value: typeof value === "string" ? value : new Uint8Array(value), metadata: o.metadata, ttl: o.expirationTtl });
    },
    noDelete: false,
    async delete(key: string) {
      if (kv.noDelete) throw new Error("KV is down");
      data.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
    keys: (prefix: string) => [...data.keys()].filter((k) => k.startsWith(prefix))
  };
  return kv;
}

function setup(o: { near?: string; region?: "eu" } = {}) {
  const c = fakeCompany({ companyId: "c1", ...(o.region ? { region: o.region } : {}) });
  const env = c.workerEnv;
  const kv = fakeKv();
  const pending: Promise<unknown>[] = [];
  const hold = (p: Promise<unknown>) => void pending.push(p.catch(() => {}));
  (c.state as any).waitUntil = hold;
  const alarms: number[] = [];
  (c.state as any).storage.getAlarm = async () => null;
  (c.state as any).storage.setAlarm = async (at: number) => void alarms.push(at);
  // The company DO's RPC, counted
  const far = { record: 0, code: 0, file: 0, near: 0, nearCode: 0, down: false };
  /** Answers to a region are made, and come once this is done */
  const slow: { until: Promise<unknown> | null } = { until: null };
  let apps = c.apps;
  const inner = edgeControlOf(c.apps);
  const up = () => {
    if (far.down) throw new Error("DO overloaded");
  };
  const company = {
    ...inner,
    appEdgeRecord: async (...a: Parameters<EdgeControl["appEdgeRecord"]>) => (far.record++, up(), inner.appEdgeRecord(...a)),
    appEdgeCode: async (...a: Parameters<EdgeControl["appEdgeCode"]>) => (far.code++, up(), inner.appEdgeCode(...a)),
    appEdgeFile: async (...a: Parameters<EdgeControl["appEdgeFile"]>) => (far.file++, up(), inner.appEdgeFile(...a)),
    appNearRecord: async (...a: Parameters<typeof c.apps.nearRecord>) => {
      far.near++;
      up();
      const out = copy(await apps.nearRecord(...a));
      await slow.until;
      return out;
    },
    appNearCode: async (...a: Parameters<typeof c.apps.nearCode>) => (far.nearCode++, up(), copy(await apps.nearCode(...a)))
  };
  env.COMPANY_DO = { idFromName: (n: string) => n, get: () => company };
  // The regions' objects, each with its storage; restart: out of memory
  const regions = new Map<string, { obj: AppRegion; storage: Map<string, any>; alarm: number | null; mode: "" | "down" | "hang" | "lost" | "late"; hint: string }>();
  const regionCtx = (r: any) => ({
    waitUntil: hold,
    storage: {
      get: async (k: string) => copy(r.storage.get(k)),
      put: async (k: any, v: any) => void (typeof k === "string" ? r.storage.set(k, copy(v)) : Object.entries(k).forEach(([a, b]) => r.storage.set(a, copy(b)))),
      delete: async (k: string) => r.storage.delete(k),
      deleteAll: async () => r.storage.clear(),
      list: async ({ prefix }: { prefix: string }) => new Map([...r.storage].filter(([k]: any) => k.startsWith(prefix)).map(([k, v]: any) => [k, copy(v)])),
      getAlarm: async () => r.alarm,
      setAlarm: async (t: number) => void (r.alarm = t),
      deleteAlarm: async () => void (r.alarm = null)
    }
  });
  const restart = (id: string) => void (regions.get(id)!.obj = new (AppRegion as any)(regionCtx(regions.get(id)), env));
  const region = (id: string, hint = "") => {
    if (!regions.has(id)) {
      regions.set(id, { obj: null as any, storage: new Map(), alarm: null, mode: "", hint });
      restart(id);
    }
    return regions.get(id)!;
  };
  /** lost: the call arrives, its answer doesn't; late: it arrives when the test says */
  const late: (() => Promise<unknown>)[] = [];
  const call = async (id: string, hint: string, f: (r: AppRegion) => Promise<any>) => {
    const r = region(id, hint);
    if (r.mode === "down") throw new Error("region down");
    if (r.mode === "hang") return new Promise<never>(() => {});
    if (r.mode === "late") return new Promise<never>(() => late.push(() => f(r.obj)));
    if (r.mode === "lost") return f(r.obj).then(() => Promise.reject(new Error("answer lost")));
    return copy(await f(r.obj));
  };
  env.APP_REGION = {
    idFromName: (n: string) => n,
    get: (id: string, g: { locationHint: string }) => ({
      ask: (...a: Parameters<AppRegion["ask"]>) => call(id, g.locationHint, (r) => r.ask(...a)),
      push: (rec: any) => call(id, g.locationHint, (r) => r.push(copy(rec))),
      forget: () => call(id, g.locationHint, (r) => r.forget())
    })
  };
  env.APP_COPIES = kv;
  env.APP_NEAR = o.near ?? "c1";
  // (a bucket: the deploy lists the folder's images in it, doc-files.ts)
  env.FILES = { list: async () => ({ objects: [], truncated: false }) };
  const loaders: ReturnType<typeof fakeLoader>[] = [];
  const ctx: any = { waitUntil: hold, exports: { AppGateway: (x: any) => ({ gateway: x.props }), AppFiles: (x: any) => ({ files: x.props }), AppObjects: (x: any) => Object.assign(new (AppObjects as any)(), { ctx: { props: x.props }, env }) } };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  /** A new isolate somewhere: nothing in memory. */
  const isolate = (place: Place) => {
    const edge = new AppEdge({ limits: { flushMs: 1 } });
    const l = fakeLoader();
    loaders.push(l);
    const visit = (app: string, path = "/", init?: RequestInit, token?: string) => {
      const req = new Request(`https://${app}--acme.openpolsia.app${path}`, init);
      Object.defineProperty(req, "cf", { value: PLACES[place] });
      // (the region as the company's row in D1 says it: host-lookup.ts)
      return edge.serve(req, { ...env, LOADER: l.loader }, ctx, { companyId: "c1", slug: "acme", app, env: token ? "preview" : "production", token, via: "app-host", region: o.region ?? null });
    };
    return { edge, visit, text: async (app: string, path = "/", init?: RequestInit) => (await visit(app, path, init)).text() };
  };
  const deploy = async (name: string, files: Record<string, string>) => {
    mock.timers.tick(10); // (versions are ordered by their time)
    for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
    const out = await c.apps.deploy({ name, goLive: true }, "acme");
    assert.equal(out.error, undefined, String(out.error));
  };
  const reset = () => Object.assign(far, { record: 0, code: 0, file: 0, near: 0, nearCode: 0 });
  const rows = () => [...c.sql.exec("SELECT region, app, env, stamp FROM app_region ORDER BY region, env")] as any[];
  const owed = () => rows().filter((r) => !r.stamp).map((r) => r.region);
  const marked = () => [...c.sql.exec("SELECT * FROM app_near_owed")].length > 0;
  /** The company DO starts again: only its storage is left */
  const restartCompany = () => (apps = new CompanyApps((c.apps as any).o));
  const cleanup = async () => {
    await settle();
    c.cleanup();
    loaders.forEach((l) => l.cleanup());
  };
  return { c, env, kv, far, slow, restartCompany, owed, marked, late, regions, region, restart, alarms, isolate, deploy, settle, reset, rows, cleanup, tick: (ms: number) => mock.timers.tick(ms) };
}
async function run(o: Parameters<typeof setup>[0], fn: (t: ReturnType<typeof setup>) => Promise<unknown>) {
  const t = setup(o);
  try {
    await fn(t);
  } finally {
    await t.cleanup();
  }
}
const NONE = { record: 0, code: 0, file: 0, near: 0, nearCode: 0, down: false };
const WORKER = (v: string) => `export default { fetch(r, env) { return new Response("${v} " + (env.API_KEY || "no key")); } };`;

await test("regions by continent and country; the switch: none, some, all", async () => {
  for (const [cf, want] of [
    [{ continent: "NA", longitude: "-122.4" }, "wnam"], [{ continent: "NA", longitude: "-74" }, "enam"], [{ continent: "EU", country: "NL" }, "weur"], [{ continent: "EU", country: "PL" }, "eeur"],
    [{ continent: "AS", country: "AE" }, "me"], [{ continent: "AS", country: "JP" }, "apac"], [{ continent: "OC" }, "oc"], [{ continent: "AF" }, "afr"], [{ continent: "SA" }, "sam"], [undefined, "weur"]
  ] as const) assert.equal(regionOf(cf), want);
  assert.deepEqual([undefined, "", "c1", "c2, c1", "c10", "on"].map((v) => nearOn({ APP_NEAR: v }, "c1", null)), [false, false, true, true, false, true]);
  // An EU company never; a region not known: no either
  for (const region of ["eu", undefined] as const) assert.deepEqual(["c1", "c2, c1", "on"].map((v) => nearOn({ APP_NEAR: v }, "c1", region)), [false, false, false], String(region));
});

await test("an EU company listed in APP_NEAR (or with it on): nothing of it near visitors, no copy in KV, no region's object; served by its own object", async () => {
  for (const near of ["c1", "on"])
    await run({ near, region: "eu" }, async (t) => {
      // (its apps' objects: in the EU jurisdiction of APP_HOST, here the same fake)
      const hosts = t.env.APP_HOST;
      hosts.jurisdiction = () => hosts;
      await t.deploy("api", { "index.js": WORKER("v1") });
      await t.deploy("site", { "index.html": "home", "a.css": "css" });
      await t.deploy("db", { "index.js": `import { DurableObject } from "cloudflare:workers"; export class App extends DurableObject { fetch() { return new Response("db"); } }` });
      await t.settle();
      for (const place of ["NL", "US", "SG"] as const) {
        const i = t.isolate(place);
        assert.equal(await i.text("api"), "v1 no key");
        assert.equal(await i.text("site", "/a.css"), "css");
        assert.equal(await i.text("db"), "db");
      }
      await t.settle();
      assert.deepEqual([t.kv.puts, t.kv.data.size, t.regions.size, t.rows().length], [0, 0, 0, 0]);
      assert.deepEqual([t.far.near, t.far.nearCode], [0, 0]);
      for (const app of ["api", "db"]) {
        const rec = await t.c.apps.record(app, "production");
        assert.ok(!("n" in rec) && !("copy" in rec.version!), app);
        assert.equal(rec.version!.host!.region, "eu");
      }
      assert.equal(await t.c.apps.near.told(), null);
    });
});

await test("a cold isolate asks the company DO nothing: the record from its region, code and files from KV", () =>
  run({}, async (t) => {
    await t.deploy("api", { "index.js": WORKER("v1") });
    await t.deploy("site", { "index.html": "home", "a.css": "css" });
    await t.settle();
    assert.equal(t.kv.keys("f/c1/").length, 2, "copied at the deploy");
    assert.equal(t.kv.keys("c/c1/api/").length, 2, "its preview and live code");
    // The region's first visit: it has no record yet, the company DO is asked
    assert.equal(await t.isolate("NL").text("api"), "v1 no key");
    assert.equal(await t.isolate("NL").text("site"), "home");
    await t.settle();
    assert.deepEqual([...t.regions.keys()], ["c1:weur"]);
    assert.equal(t.regions.get("c1:weur")!.hint, "weur");
    t.reset();
    const cold = t.isolate("NL");
    assert.equal(await cold.text("api"), "v1 no key");
    assert.equal(await cold.text("site"), "home");
    assert.equal(await cold.text("site", "/a.css"), "css");
    assert.deepEqual(t.far, NONE);
  }));

await test("a deploy, a rollback and a turned-off app are seen in every region once pushed and the isolate's 2 s are over", () =>
  run({}, async (t) => {
    await t.deploy("api", { "index.js": WORKER("v1") });
    const all = (["US", "NL", "SG"] as Place[]).map((p) => t.isolate(p));
    for (const i of all) await i.text("api");
    await t.settle();
    assert.equal(t.rows().length, 3);
    const seen = async (want: RegExp | number) => {
      t.tick(EDGE_LIMITS.freshMs + 1);
      t.reset();
      for (const i of all) {
        const res = await i.visit("api");
        if (typeof want === "number") assert.equal(res.status, want);
        else assert.match(await res.text(), want);
      }
      assert.deepEqual([t.far.record, t.far.code, t.far.nearCode], [0, 0, 0], "no isolate asked the company DO");
    };
    await t.deploy("api", { "index.js": WORKER("v2") });
    assert.equal(await t.c.apps.near.told(), null, "every region confirmed");
    await seen(/^v2/);
    t.c.apps.rollback("api", "acme");
    assert.equal(await t.c.apps.near.told(), null);
    await seen(/^v1/);
    t.c.apps.setDisabled("api", true);
    assert.equal(await t.c.apps.near.told(), null);
    await seen(503);
    await t.settle();
    assert.equal(t.kv.keys("c/c1/api/production/").length, 0, "turned off: no copy of its live code stays");
  }));

await test("a region that doesn't confirm: the tool's answer says so, it stays pending and is tried again; its visitors get the new version from the company DO", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    const us = t.isolate("US");
    await us.text("site");
    await t.isolate("NL").text("site");
    await t.settle();
    t.region("c1:enam").mode = "down";
    await t.deploy("site", { "index.html": "v2" });
    assert.equal(await t.c.apps.near.told(), TOLD_LATE);
    await t.settle();
    assert.deepEqual(t.owed(), ["enam"]);
    assert.ok(t.alarms.length, "the company DO's alarm tries again");
    t.tick(EDGE_LIMITS.freshMs + 1);
    assert.equal(await us.text("site"), "v2", "down for visitors too: as without regions");
    // Only the push failed: the region still has v1, the isolate knows v2
    t.region("c1:enam").mode = "";
    t.tick(EDGE_LIMITS.freshMs + 1);
    assert.equal(await us.text("site"), "v2", "never back to the version before");
    t.c.apps.near.retry();
    await t.settle();
    assert.deepEqual(t.owed(), []);
    assert.equal(await t.c.apps.near.told(), null);
    assert.equal(await t.isolate("US").text("site"), "v2");
  }));

await test("the first visit after 10 quiet minutes, and after hours, waits for nothing of the company DO, which is asked in the background", () =>
  run({}, async (t) => {
    await t.deploy("api", { "index.js": WORKER("v1") });
    await t.isolate("NL").text("api");
    await t.settle();
    for (const quiet of [10 * 60_000, 23 * 3_600_000]) {
      t.tick(quiet);
      t.restart("c1:weur");
      t.reset();
      let answer = () => {};
      t.slow.until = new Promise<void>((r) => (answer = r));
      assert.equal(await t.isolate("NL").text("api"), "v1 no key");
      assert.deepEqual(t.far, { ...NONE, near: 1 }, "only the region's own look, still without its answer");
      answer();
      t.slow.until = null;
      await t.settle();
    }
    // What changed without a push (D1: the plan, secrets): one visit late
    const was = t.c.apps.usageStatus.bind(t.c.apps);
    (t.c.apps as any).usageStatus = async () => ({ ...(await was()), reached: true, resetsAt: "2027-01-01T00:00:00.000Z" });
    t.tick(10 * 60_000);
    assert.equal(await t.isolate("NL").text("api"), "v1 no key");
    await t.settle();
    assert.doesNotMatch(await t.isolate("NL").text("api"), /^v1/);
  }));

await test("a push lost by a restart of the company DO still arrives; the mark is there as soon as the change is", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    await t.isolate("NL").text("site");
    await t.settle();
    const push = (t.c.apps.near as any).run;
    (t.c.apps.near as any).run = async () => {}; // (it stops before it did anything)
    t.c.apps.setDisabled("site", true);
    assert.ok(t.marked(), "stored with the change, with nothing awaited");
    assert.equal(await t.c.apps.near.told(), TOLD_LATE);
    (t.c.apps.near as any).run = push;
    assert.equal(await t.isolate("NL").text("site"), "v1");
    const apps = t.restartCompany();
    apps.near.retry();
    await t.settle();
    assert.ok(!t.marked());
    assert.equal((await t.isolate("NL").visit("site")).status, 503);
  }));

await test("a push that arrived while its answer got lost: the next change is pushed, also one back to what the region confirmed last", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    await t.isolate("NL").text("site");
    await t.settle();
    const r = t.region("c1:weur");
    r.mode = "lost";
    await t.deploy("site", { "index.html": "v2" });
    assert.equal(await t.c.apps.near.told(), TOLD_LATE);
    r.mode = "";
    const back = t.c.apps.rollback("site", "acme") as any;
    assert.equal(back.error, undefined, String(back.error));
    assert.equal(await t.c.apps.near.told(), null);
    assert.equal(await t.isolate("NL").text("site"), "v1");
    for (const [off, mode] of [[true, ""], [false, "lost"], [true, ""]] as const) {
      r.mode = mode;
      t.c.apps.setDisabled("site", off);
      await t.c.apps.near.told();
    }
    assert.equal((await t.isolate("NL").visit("site")).status, 503);
  }));

await test("the same record again has a later number: a push of what was between doesn't replace it, in a region or an isolate", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    const nl = t.isolate("NL");
    await nl.text("site");
    await t.settle();
    await nl.text("site");
    const r = t.region("c1:weur");
    r.mode = "down";
    t.c.apps.setDisabled("site", true);
    const off = await t.c.apps.record("site", "production");
    await t.c.apps.near.told();
    t.c.apps.setDisabled("site", false);
    await t.c.apps.near.told();
    t.tick(REGION_LIMITS.refreshMs + 1);
    await nl.text("site"); // (the company DO says: unchanged, with the later number)
    // The region's check hears the same, then the late push comes
    r.mode = "";
    await t.isolate("NL").text("site");
    await t.settle();
    await r.obj.push(off);
    assert.equal(await t.isolate("NL").text("site"), "v1");
    // A region that is behind: the isolate knows better
    const held = r.storage.get("rec/production/site");
    r.storage.set("rec/production/site", { ...held, rec: off });
    t.restart("c1:weur");
    t.tick(EDGE_LIMITS.freshMs + 1);
    assert.equal(await nl.text("site"), "v1");
  }));

await test("a stop that ended isn't served after a quiet time: the company DO is asked first", () =>
  run({}, async (t) => {
    await t.deploy("api", { "index.js": WORKER("v1") });
    const was = t.c.apps.usageStatus.bind(t.c.apps);
    (t.c.apps as any).usageStatus = async () => ({ ...(await was()), reached: true, resetsAt: "2027-01-01T00:00:00.000Z" });
    await t.isolate("NL").visit("api");
    await t.settle();
    t.reset();
    assert.equal((await t.isolate("NL").visit("api")).status, 503);
    assert.equal(t.far.record, 0, "fresh: from the region");
    (t.c.apps as any).usageStatus = was;
    t.tick(20 * 3_600_000);
    assert.equal(await t.isolate("NL").text("api"), "v1 no key");
  }));

await test("what a change costs in rows: one mark for all apps, and the rows of the app that changed", () =>
  run({}, async (t) => {
    for (const a of ["aa", "bb", "cc", "dd"]) await t.deploy(a, { "index.html": a });
    for (const p of ["NL", "US"] as const) for (const a of ["aa", "bb", "cc", "dd"]) await t.isolate(p).text(a);
    await t.settle();
    const writes: string[] = [];
    const exec = t.c.sql.exec.bind(t.c.sql);
    (t.c.sql as any).exec = (q: string, ...a: any[]) => {
      if (/^\s*(INSERT|UPDATE|DELETE).*app_(region|near)/.test(q)) writes.push(q);
      return exec(q, ...a);
    };
    t.c.apps.recordsChanged(); // (a cron run: nothing in a record)
    await t.settle();
    const none = writes.length;
    assert.ok(none <= 4, writes.join("\n"));
    assert.ok(!writes.some((q) => /UPDATE app_region/.test(q)));
    writes.length = 0;
    t.c.apps.setDisabled("aa", true);
    await t.settle();
    assert.equal(writes.filter((q) => /UPDATE app_region/.test(q)).length, 3, writes.join("\n"));
    assert.ok(!t.marked());
  }));

await test("a region's look that began before a deploy doesn't bring the version before back; nor does a late push", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    await t.isolate("NL").text("site");
    await t.settle();
    const old = await t.c.apps.record("site", "production");
    for (const known of [true, false]) {
      // known false: the region lost its record, so the answer is a whole one
      t.tick(REGION_LIMITS.refreshMs + 1);
      if (!known) {
        t.region("c1:weur").storage.clear();
        t.restart("c1:weur");
      }
      let answer = () => {};
      t.slow.until = new Promise<void>((r) => (answer = r));
      await t.isolate("NL").text("site");
      await new Promise((r) => setTimeout(r, 20));
      const v = known ? "v2" : "v3";
      await t.deploy("site", { "index.html": v });
      assert.equal(await t.c.apps.near.told(), null, "pushed while the answer with the version before is on its way");
      answer();
      t.slow.until = null;
      await t.settle();
      t.reset();
      assert.equal(await t.isolate("NL").text("site"), v);
      assert.equal(t.far.record, 0, "from the region");
    }
    await t.region("c1:weur").obj.push(old);
    assert.equal(await t.isolate("NL").text("site"), "v3");
    // The number goes on after a restart
    const n = (await t.c.apps.record("site", "production")).n!;
    const again = t.restartCompany();
    assert.equal((await again.record("site", "production")).n, n);
    again.setDisabled("site", true);
    assert.equal((await again.record("site", "production")).n, n + 1);
  }));

await test("a region that hangs costs about 300 ms, then the company DO answers; a push to it ends after 2 s", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    await t.isolate("US").text("site");
    await t.settle();
    t.region("c1:enam").mode = "hang";
    const began = performance.now();
    assert.equal(await t.isolate("US").text("site"), "v1");
    const took = performance.now() - began;
    assert.ok(took > 250 && took < 900, String(took));
    await t.deploy("site", { "index.html": "v2" });
    const b2 = performance.now();
    assert.equal(await t.c.apps.near.told(), TOLD_LATE);
    assert.ok(performance.now() - b2 < 2_600);
  }));

await test("a region that isn't registered anymore serves nothing: it asks first a day after it last asked, the company DO tells it for longer", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    await t.isolate("NL").text("site");
    await t.settle();
    t.tick(REGION_LIMITS.leaseMs - 1_000);
    // Told of a change, not asked itself: that is no longer lease
    await t.deploy("site", { "index.html": "v2" });
    assert.equal(await t.c.apps.near.told(), null);
    t.tick(2_000);
    t.region("c1:weur").mode = "down";
    await t.deploy("site", { "index.html": "v3" });
    await t.settle();
    assert.equal(t.owed().length, 1, "still registered");
    t.tick(REGION_LIMITS.rowMs - REGION_LIMITS.leaseMs);
    t.c.apps.near.retry();
    await t.settle();
    assert.equal(t.rows().length, 0);
    // Back, with v2 in its storage
    const r = t.region("c1:weur");
    r.mode = "";
    assert.match(JSON.stringify([...r.storage.values()]), /"found":true/);
    t.reset();
    assert.equal(await t.isolate("NL").text("site"), "v3");
    assert.equal(t.far.record, 1, "the company DO, before the answer");
    await t.settle();
    assert.equal(t.rows().length, 1, "registered again");
    t.tick(REGION_LIMITS.leaseMs / 2);
    await r.obj.alarm();
    assert.ok(r.storage.size > 0 && r.alarm);
    t.tick(REGION_LIMITS.leaseMs);
    await r.obj.alarm();
    assert.deepEqual([r.storage.size, r.alarm], [0, null], "nothing stays");
  }));

await test("without its region an isolate has the rules of before: the company DO down, its record serves 60 s, then a 503", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    const nl = t.isolate("NL");
    await nl.text("site");
    await t.settle();
    t.far.down = true;
    t.region("c1:weur").mode = "down";
    t.tick(50_000);
    assert.equal(await nl.text("site"), "v1");
    t.tick(11_000);
    assert.equal((await nl.visit("site")).status, 503);
  }));

await test("no copy, KV down or hanging, no KV at all, a copy that doesn't open: the company DO's, and the copy is made (again)", () =>
  run({}, async (t) => {
    await t.deploy("api", { "index.js": WORKER("v1") });
    await t.deploy("site", { "index.html": "home" });
    await t.isolate("NL").text("api");
    await t.settle();
    const works = async (what: string) => {
      t.reset();
      const i = t.isolate("NL");
      assert.equal(await i.text("api"), "v1 no key", what);
      assert.equal(await i.text("site"), "home", what);
      assert.equal(t.far.nearCode, 1, what);
      await t.settle();
    };
    t.kv.data.clear();
    await works("empty");
    assert.ok(t.kv.keys("c/c1/api/production/").length === 1 && t.kv.keys("f/c1/").length === 1, "stored after the answer");
    t.kv.mode = "down";
    await works("down");
    t.kv.mode = "hang";
    await works("hangs");
    t.kv.mode = "";
    const key = t.kv.keys("c/c1/api/production/")[0];
    const sealed = t.kv.data.get(key)!.value;
    t.kv.data.get(key)!.value = sealed.map((b: number, i: number) => (i === 40 ? b ^ 1 : b));
    await works("tampered");
    t.reset();
    assert.equal(await t.isolate("NL").text("api"), "v1 no key");
    assert.equal(t.far.nearCode, 0, "written again");
    delete t.env.APP_COPIES;
    await works("no binding");
  }));

await test("code in KV is encrypted and opens only as what it is: not under another company's, app's or version's key, nor with another platform secret", () =>
  run({}, async (t) => {
    const of = { companyId: "c1", app: "api", env: "production" as const, id: "c1:api:production:x|1" };
    const code = { compatibilityDate: "", mainModule: "m", modules: {}, env: { API_KEY: "sk_very_secret" } } as any;
    await writeCode(t.env, of, code);
    const sealed = [...t.kv.data.values()][0];
    assert.ok(!Buffer.from(sealed.value).toString("latin1").includes("very_secret"));
    assert.equal(sealed.ttl, COPY_LIMITS.ttlS);
    const none = async () => ({ code: { mine: true } as any, id: null });
    assert.deepEqual(await nearCode(t.env, of, none), code);
    for (const other of [{ ...of, companyId: "c2" }, { ...of, app: "b" }, { ...of, env: "preview" as const }, { ...of, id: of.id + "2" }]) {
      // The sealed bytes put where the other one's copy would be
      const before = new Set(t.kv.data.keys());
      await writeCode(t.env, other, { mine: true } as any);
      const at = [...t.kv.data.keys()].find((k) => !before.has(k))!;
      t.kv.data.get(at)!.value = sealed.value;
      assert.deepEqual(await nearCode(t.env, other, none), { mine: true });
    }
    assert.deepEqual(await nearCode({ ...t.env, BETTER_AUTH_SECRET: "another" }, of, none), { mine: true });
  }));

await test("a replaced secret: the new value everywhere, the copy with the old one gone; code that isn't what was asked for isn't copied", () =>
  run({}, async (t) => {
    const save = (value: string) => saveSecret(t.c.sql as any, t.env.BETTER_AUTH_SECRET, "c1", { name: "API_KEY", value });
    await save("old-key");
    await t.deploy("api", { "index.js": WORKER("v1"), "openpolsia.json": '{"secrets":["API_KEY"]}' });
    const nl = t.isolate("NL");
    assert.equal(await nl.text("api"), "v1 old-key");
    await t.settle();
    const before = t.kv.keys("c/c1/api/production/");
    t.tick(1_000);
    await save("new-key");
    t.c.apps.recordsChanged();
    assert.equal(await t.c.apps.near.told(), null);
    t.tick(EDGE_LIMITS.freshMs + 1);
    assert.equal(await nl.text("api"), "v1 new-key");
    assert.equal(await t.isolate("NL").text("api"), "v1 new-key");
    await t.settle();
    const after = t.kv.keys("c/c1/api/production/");
    assert.ok(before.length === 1 && after.length === 1 && before[0] !== after[0]);
    // An isolate with the record before the change gets today's code, not stored as the old id
    const v = (await t.c.apps.record("api", "production")).version!;
    const built = await t.c.apps.nearCode("api", "production", v.id);
    assert.equal(built.id, codeId(v));
    const puts = t.kv.puts;
    await nearCode(t.env, { companyId: "c1", app: "api", env: "production", id: "older" }, async () => built, (p) => void p);
    assert.equal(t.kv.puts, puts);
  }));

await test("old code's copy is deleted also when KV fails at first, or someone writes it back; the new one is written anyway", () =>
  run({}, async (t) => {
    const save = async (value: string) => {
      t.tick(1_000);
      const saved = await saveSecret(t.c.sql as any, t.env.BETTER_AUTH_SECRET, "c1", { name: "API_KEY", value: "value-" + value });
      assert.ok(!("error" in saved), JSON.stringify(saved));
      t.c.apps.recordsChanged();
      await t.c.apps.near.told();
      await t.settle();
      return t.kv.keys("c/c1/api/production/");
    };
    const retry = async () => {
      t.tick(REGION_LIMITS.codeLateMs + 1_000);
      t.c.apps.near.retry();
      await t.settle();
    };
    await save("one");
    await t.deploy("api", { "index.js": WORKER("v1"), "openpolsia.json": '{"secrets":["API_KEY"]}' });
    await t.settle();
    const [one] = t.kv.keys("c/c1/api/production/");
    const sealed = t.kv.data.get(one)!;
    t.kv.noDelete = true;
    assert.equal((await save("two")).length, 2);
    t.kv.noDelete = false;
    t.alarms.length = 0;
    await retry();
    const two = t.kv.keys("c/c1/api/production/");
    assert.ok(two.length === 1 && two[0] !== one);
    const three = await save("three");
    assert.equal(three.length, 1);
    assert.ok(t.alarms.length, "once more later");
    t.kv.data.set(two[0], sealed);
    await retry();
    assert.deepEqual(t.kv.keys("c/c1/api/production/"), three);
    assert.equal([...t.c.sql.exec("SELECT * FROM app_code_old")].length, 0);
    // Off: they go too
    t.env.APP_NEAR = "";
    (t.c.apps as any).recordCache.clear();
    assert.equal((await save("four")).length, 0);
  }));

await test("what is in a sandbox's env: when this changes, raise CODE_FORMAT (app-copies.ts), or copies of before are used", () =>
  run({}, async (t) => {
    await t.deploy("all", { "index.js": WORKER("v1"), "openpolsia.json": '{"email":true,"auth":true,"ai":true,"browser":true}' });
    const v = (await t.c.apps.record("all", "production")).version!;
    const { env } = (await t.c.apps.nearCode("all", "production", v.id)).code;
    assert.equal(Object.keys(env).sort().join(), "ANTHROPIC_API_KEY,APP_ENV,AUTH_SECRET,AUTH_URL,OPENAI_API_KEY,RESEND_KEY");
  }));

await test("copies are written again while they are read, and go with their app and company", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "home" });
    await t.deploy("api", { "index.js": WORKER("v1") });
    await t.isolate("NL").text("site");
    await t.settle();
    const puts = t.kv.puts;
    await t.isolate("NL").text("site");
    await t.settle();
    assert.equal(t.kv.puts, puts, "young: not written");
    t.tick(COPY_LIMITS.renewMs + 1);
    await t.isolate("NL").text("site");
    await t.settle();
    assert.equal(t.kv.puts, puts + 1);
    await t.c.apps.deleteApp("api", "acme");
    assert.equal(await t.c.apps.near.told(), null);
    await t.settle();
    assert.deepEqual([t.kv.keys("c/").length, t.kv.keys("f/").length], [0, 1], "only the other app's file");
    t.c.apps.destroyAll();
    await t.settle();
    assert.equal(t.kv.data.size, 0);
    assert.equal(t.region("c1:weur").storage.size, 0, "the region forgot the company");
    assert.deepEqual(t.rows(), []);
  }));

await test("the company in the trash: the regions and copies go; back: served again", () =>
  run({}, async (t) => {
    await t.deploy("api", { "index.js": WORKER("v1") });
    const was = await t.isolate("NL").text("api");
    await t.settle();
    assert.ok(t.region("c1:weur").storage.size > 0 && t.kv.keys("c/").length > 0);
    let off = true;
    (t.c.apps as any).o.inTrash = () => off;
    t.c.apps.toTrash();
    await t.settle();
    assert.equal(t.kv.keys("c/").length, 0);
    assert.equal(t.region("c1:weur").storage.size, 0);
    off = false;
    t.c.apps.fromTrash();
    await t.settle();
    assert.equal(await t.isolate("NL").text("api"), was);
  }));

await test("an app with a database: its AppHost reads the code's copy", () =>
  run({}, async (t) => {
    await t.deploy("db", { "index.js": `import { DurableObject } from "cloudflare:workers"; export class App extends DurableObject { fetch() { return new Response("db"); } }` });
    await t.settle();
    let asked = 0;
    const real = t.c.apps.nearCode.bind(t.c.apps);
    const edgeCode = t.c.apps.edgeCode.bind(t.c.apps);
    (t.c.apps as any).nearCode = (...a: Parameters<typeof real>) => (asked++, real(...a));
    (t.c.apps as any).edgeCode = (...a: Parameters<typeof edgeCode>) => (asked++, edgeCode(...a));
    assert.equal(await t.isolate("NL").text("db"), "db");
    assert.equal(asked, 0);
  }));

await test("off: no region, no copy, the record as it was; off after it was on: the regions forget, so on again shows nothing old", () =>
  run({ near: "" }, async (t) => {
    const quiet = async (v: string) => {
      const { puts } = t.kv;
      t.kv.mode = "hang";
      t.reset();
      await t.deploy("api", { "index.js": WORKER(v) });
      assert.equal(await t.isolate("NL").text("api"), `${v} no key`);
      assert.deepEqual([t.far.record, t.far.code, t.far.near, t.far.nearCode], [1, 1, 0, 0]);
      const rec = await t.c.apps.record("api", "production");
      assert.ok(!("n" in rec) && !("copy" in rec.version!));
      assert.equal(await t.c.apps.near.told(), null);
      await t.settle();
      t.kv.mode = "";
      assert.deepEqual([t.kv.puts, t.kv.keys("c/").length], [puts, 0]);
    };
    await quiet("v1");
    assert.equal(t.regions.size, 0);
    t.env.APP_NEAR = "on";
    t.c.apps.recordsChanged();
    assert.equal(await t.isolate("NL").text("api"), "v1 no key");
    await t.settle();
    assert.equal(t.rows().length, 1);
    for (const off of ["", "another-company"]) {
      t.env.APP_NEAR = off;
      // (the switch comes with a deploy of the platform, which restarts the company DO)
      (t.c.apps as any).recordCache.clear();
      await quiet("off" + off.length);
      assert.deepEqual([t.rows().length, t.region("c1:weur").storage.size], [0, 0]);
      t.env.APP_NEAR = "on";
      (t.c.apps as any).recordCache.clear();
      assert.equal(await t.isolate("NL").text("api"), `off${off.length} no key`);
      await t.settle();
      assert.equal(t.rows().length, 1);
    }
  }));

await test("changes, visits, lost answers, late pushes and restarts in any order: in the end each region that may serve has the company's record", async () => {
  const limits = { ...REGION_LIMITS };
  Object.assign(REGION_LIMITS, { pushMs: 25, askMs: 25, copyMs: 5 });
  const quiet = mock.method(console, "error", () => {});
  try {
    for (let seed = 1; seed <= Number(process.env.SEEDS || 60); seed++) {
      let x = (seed * 2654435761) >>> 0;
      const random = (n: number) => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0), (x >>> 8) % n);
      const trace: string[] = [];
      await run({}, async (t) => {
        await t.deploy("shop", { "index.html": "v0" });
        const places = ["US", "NL"] as Place[];
        const ids = ["c1:enam", "c1:weur"];
        for (const p of places) await t.isolate(p).text("shop");
        await t.settle();
        for (let i = 0; i < 14; i++) {
          const id = ids[random(2)];
          const step = ["deploy", "deploy", "rollback", "off", "on", "mode", "mode", "visit", "late", "restart"][random(10)];
          trace.push(step);
          if (step === "deploy") await t.deploy("shop", { "index.html": "v" + (i + 1) }).catch(() => {}); // (turned off: no)
          else if (step === "rollback") t.c.apps.rollback("shop", "acme");
          else if (step === "off" || step === "on") t.c.apps.setDisabled("shop", step === "off");
          else if (step === "mode") trace.push((t.region(id).mode = (["", "lost", "late", "down", ""] as const)[random(5)]));
          else if (step === "visit") await t.isolate(places[random(2)]).visit("shop");
          else if (step === "late") await t.late.shift()?.();
          else t.restart(id);
          t.tick([1, 2_500, 61_000][random(3)]);
          if (random(3)) await t.settle();
        }
        await t.settle();
        for (const id of ids) t.region(id).mode = "";
        for (let i = 0; i < 3; i++) {
          t.tick(1_000);
          t.c.apps.near.retry();
          await t.settle();
        }
        assert.ok(!t.marked(), `order ${seed}: still owed`);
        for (const when of ["confirmed", "after the late pushes"]) {
          const now = await t.c.apps.record("shop", "production");
          for (const id of ids) {
            for (const h of [t.region(id).storage.get("rec/production/shop"), (t.region(id).obj as any).recs.get("rec/production/shop")]) {
              if (h?.at) assert.equal(h.rec.stamp, now.stamp, `order ${seed}, ${when}: ${id} has number ${h.rec.n}, the company ${now.n} (${trace.join(", ")})`);
            }
          }
          for (const f of t.late.splice(0)) await f();
        }
      });
    }
  } finally {
    Object.assign(REGION_LIMITS, limits);
    quiet.mock.restore();
  }
});

await test("Server-Timing: the parts and their sums; what isn't a number isn't passed on", () => {
  let now = 1_000;
  const t = new Timing(() => now);
  now += 12;
  t.step("record", "region");
  now += 80;
  t.step("code", "copy");
  now += 900;
  t.sandbox([1_092 + 300, 590, 3, 420, 400, 390, 340, 20, 110, 205, 1].join(","));
  assert.equal(
    t.header(),
    'record;dur=12;desc="region", code;dur=80;desc="copy", load;dur=300, app;dur=590, objects;dur=420;desc="3 calls", first;dur=400, first-isolate;dur=10, first-wake;dur=50, first-lease;dur=20, first-code;dur=110, first-run;dur=205;desc="started", total;dur=992'
  );
  for (const bad of [null, "", "1,2,secret", '1;desc="x"', Array(12).fill(1).join(",")]) {
    const u = new Timing(() => 0);
    u.sandbox(bad);
    assert.equal(u.header(), "total;dur=0");
  }
  return Promise.resolve();
});

await test("a preview's answer says where its time went, a live one never; the same calls, the app sees nothing of it, requests at once don't mix", () =>
  run({}, async (t) => {
    const APP = `export default { async fetch(r, env) {
      const url = new URL(r.url);
      const own = { "Server-Timing": "mine;dur=1", "x-openpolsia-timing": "1,2,3" };
      if (url.pathname === "/none") return Response.json([...r.headers.keys()], { headers: own });
      if (url.pathname === "/fails") return new Response(await env.STORE.put("", "x").then(() => "put", (e) => "threw " + e.message));
      await env.STORE.put("k", await r.text() || "v");
      return new Response(await env.STORE.get("k"));
    } };`;
    await t.deploy("api", { "index.js": APP, "openpolsia.json": '{"kv":["STORE"]}' });
    const token = (t.c.sql.exec("SELECT preview_token FROM app WHERE name = 'api'")[0] as any).preview_token;
    await t.settle();
    const parts = (res: Response) => (res.headers.get("server-timing") || "").replace(/;dur=\d+/g, "");
    const nl = t.isolate("NL");
    const first = await nl.visit("api", "/", undefined, token);
    assert.equal(await first.text(), "v");
    const calls = ', run, load, app, objects;desc="2 calls", first, first-isolate, first-wake, first-lease, first-code, first-run';
    assert.equal(parts(first), `host, record;desc="company", code;desc="copy"${calls};desc="started", total`);
    await t.settle();
    const cold = await t.isolate("NL").visit("api", "/", undefined, token);
    assert.equal(parts(cold), `host, record;desc="region", code;desc="copy"${calls}, total`);
    assert.equal(parts(await nl.visit("api", "/", undefined, token)), `host, record, code${calls}, total`);
    // The app's own stays; neither header of ours reaches it or the visitor
    const none = await nl.visit("api", "/none", { headers: { "x-openpolsia-timing": "1" } }, token);
    assert.equal(parts(none), "mine, host, record, code, run, load, app, total");
    assert.ok(!none.headers.has("x-openpolsia-timing"));
    assert.ok(!(await none.text()).includes("openpolsia"));
    // At once: each has its own calls
    const both = await Promise.all(["/none", "/", "/none"].map((path) => nl.visit("api", path, undefined, token)));
    assert.deepEqual(both.map((res) => /objects/.test(parts(res))), [false, true, false]);
    // A failed call is the app's to catch, as without it
    const live = t.isolate("NL");
    const said = await live.visit("api", "/fails");
    const fails = await nl.visit("api", "/fails", undefined, token);
    const text = await fails.text();
    assert.match(text, /^threw /);
    assert.equal(text, await said.text());
    assert.equal(said.headers.get("server-timing"), null);
    assert.equal((await live.visit("api", "/", { headers: { "x-openpolsia-timing": "1" } })).headers.get("server-timing"), null);
    const liveNone = await live.visit("api", "/none");
    assert.deepEqual([liveNone.headers.get("server-timing"), liveNone.headers.has("x-openpolsia-timing")], ["mine;dur=1", false]);
    // A version on a retired runtime runs on the current one: all of it
    t.c.sql.exec("UPDATE app_version SET runtime = 'r31'");
    t.c.apps.recordsChanged();
    await t.settle();
    const old = await t.isolate("NL").visit("api", "/", undefined, token);
    assert.equal(await old.text(), "v");
    assert.match(parts(old), /^host, record;desc="region", code;desc="\w+", run, load, app, /);
    // A wrong token: no app, no header
    const wrong = await nl.visit("api", "/", undefined, "wrongtoken12");
    assert.deepEqual([wrong.status, wrong.headers.get("server-timing")], [404, null]);
  }));

await test("each visit is one data point: numbers, fixed words, the company, the app and versions; nothing of the visitor", () =>
  run({}, async (t) => {
    const APP = `export default { async fetch(r, env) {
      const { pathname } = new URL(r.url);
      if (pathname === "/json") return Response.json([...r.headers.keys()]);
      if (pathname === "/crash") throw new Error("secret words");
      if (pathname === "/env") return new Response(Object.keys(env).join());
      if (pathname === "/slow") return globalThis.later(70), new Response("slow");
      if (pathname === "/same") {
        const same = globalThis.lastStore === env.STORE;
        globalThis.lastStore = env.STORE;
        return new Response(String(same));
      }
      await env.STORE.put("k", "v");
      return new Response("<p>hi", { headers: { "content-type": "text/html" } });
    } };`;
    await t.deploy("api", { "index.js": APP, "openpolsia.json": '{"kv":["STORE"]}' });
    await t.deploy("web", { "index.html": "<p>site" });
    await t.settle();
    const points: any[] = [];
    Object.assign(t.env, { APP_VISITS: { writeDataPoint: (p: any) => void points.push(p) }, RELEASE: { id: "release-1" } });
    const nl = t.isolate("NL");
    const visit = async (app: string, path: string) => {
      const res = await nl.visit(app, path, { headers: { "user-agent": "someone", cookie: "a=private" } });
      const text = await res.text();
      assert.equal(points.length, 1);
      return { text, res, ...(points.pop() as { indexes: string[]; blobs: string[]; doubles: number[] }) };
    };
    const first = await visit("api", "/who?email=x@example.com");
    assert.equal(first.res.headers.get("server-timing"), null);
    assert.deepEqual(first.indexes, ["c1"]);
    // The last two: Open Access's caller kind and free/paid/refused, fixed words ("" without "open")
    assert.deepEqual(first.blobs.toSpliced(7, 1).toSpliced(4, 1), ["api", "production", "page", "cold", "", RUNTIME_VERSION, "release-1", "", "", ""]);
    assert.equal([...t.c.sql.exec("SELECT 1 FROM app_version WHERE id = ?", first.blobs[7])].length, 1);
    assert.equal(first.doubles.length, VISIT_NUMBERS.length + 1, "and Open Access's cents");
    assert.equal(first.doubles.at(-1), 0);
    assert.ok(first.doubles.every((n) => Number.isInteger(n) && n >= 0));
    assert.ok(!/who|example|someone|private/.test(JSON.stringify(first.blobs)));
    const json = await visit("api", "/json");
    assert.deepEqual([json.blobs[2], json.blobs[3]], ["api", "warm"]);
    assert.ok(!json.text.includes("openpolsia"));
    // Nor in the platform's log: the error's kind; its text only in the company's object
    const logged: string[] = [];
    const real = { log: console.log, warn: console.warn, error: console.error };
    for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    let crash: Awaited<ReturnType<typeof visit>>;
    try {
      crash = await visit("api", "/crash");
      await t.settle();
    } finally {
      Object.assign(console, real);
    }
    assert.equal(crash.blobs[2], "error");
    assert.ok(!JSON.stringify(crash.blobs).includes("secret"));
    assert.ok(logged.includes("app failed api production Error"), logged.join("\n"));
    assert.deepEqual(logged.filter((l) => l.includes("secret")), []);
    assert.match(String([...t.c.sql.exec("SELECT last_error FROM app WHERE name = 'api'")][0]?.last_error), /secret words/);
    // An app can't reach the dataset
    assert.ok(!/VISITS|RELEASE/.test((await visit("api", "/env")).text));
    // A live app may keep things by its bindings: they're the same next visit
    await visit("api", "/same");
    assert.equal((await visit("api", "/same")).text, "true");
    const site = await visit("web", "/");
    assert.deepEqual([site.blobs[0], site.blobs[2], site.blobs[3]], ["web", "page", ""]);
    // What was waited for has a name: the app, or a file
    const step = (v: { doubles: number[] }, name: (typeof VISIT_NUMBERS)[number]) => v.doubles[VISIT_NUMBERS.indexOf(name)];
    (globalThis as any).later = t.tick;
    const slow = await visit("api", "/slow");
    assert.equal(slow.blobs[4], "run");
    assert.ok(step(slow, "run") >= 60 && step(slow, "file") === 0 && step(slow, "app") === 0, slow.doubles.join());
    const far = t.env.APP_COPIES.getWithMetadata;
    t.env.APP_COPIES.getWithMetadata = async (...a: unknown[]) => (t.tick(60), far.apply(t.env.APP_COPIES, a));
    await t.deploy("web", { "index.html": "<p>site 2" });
    await t.settle();
    const read = t.isolate("NL");
    await read.visit("web", "/");
    t.env.APP_COPIES.getWithMetadata = far;
    const file = points.pop();
    assert.equal(file.blobs[4], "file");
    assert.ok(step(file, "file") >= 60 && step(file, "run") === 0, file.doubles.join());
    assert.equal((await visit("web", "/nothing.png")).blobs[2], "missing");
    // A version on a retired runtime runs on the current one
    t.c.sql.exec("UPDATE app_version SET runtime = 'r31'");
    t.c.apps.recordsChanged();
    await t.settle();
    const old = await t.isolate("NL").visit("api", "/json");
    assert.ok(!(await old.text()).includes("openpolsia"));
    assert.deepEqual([points[0].blobs[3], points[0].blobs[6]], ["cold", RUNTIME_VERSION]);
    // Analytics Engine failing is no visitor's problem
    const quiet = mock.method(console, "error", () => {});
    t.env.APP_VISITS = { writeDataPoint: () => { throw new Error("no"); } };
    assert.equal((await nl.visit("web", "/")).status, 200);
    assert.equal(quiet.mock.callCount(), 1);
    quiet.mock.restore();
  }));

await test("a visit says whether it was the first of its server, whatever came first", async () => {
  const blob = (fresh?: boolean) => {
    const points: any[] = [];
    noteVisit({ APP_VISITS: { writeDataPoint: (p: any) => void points.push(p) } } as any, { companyId: "c1", app: "site", env: "production" } as any, new Timing(() => 0), new Request("https://x.example"), new Response(""), fresh);
    // Analytics Engine takes 20 of each, and one index
    assert.ok(points[0].blobs.length <= 20 && points[0].doubles.length <= 20 && points[0].indexes.length === 1);
    return points[0].blobs[9];
  };
  assert.deepEqual([blob(true), blob(false), blob()], ["fresh", "running", ""]);
  const server = async () => (await build({ stdin: { contents: 'export * from "./src/platform/fresh-server";', resolveDir: process.cwd(), loader: "ts" }, bundle: true, format: "esm", write: false })).outputFiles[0].text;
  const code = await server();
  const start = (n: number) => import("data:text/javascript," + encodeURIComponent(code + "\n//" + n));
  const [a, b] = [await start(1), await start(2)];
  assert.deepEqual([a.firstHere(), a.firstHere(), b.firstHere(), a.firstHere()], [true, false, true, false]);
  // Every way in that can start a server asks
  for (const f of ["src/platform/company-do.ts", ...["app-host", "app-region", "app-cron-runner", "app-import-runner"].map((n) => `src/capabilities/hosting/${n}.ts`)]) assert.match(readFileSync(f, "utf8"), /super\(ctx, env\);\n    firstHere\(\);/, f);
  assert.equal(readFileSync("src/entry.ts", "utf8").split("firstHere();").length - 1, 3);
  assert.match(readFileSync("src/capabilities/hosting/app-tail.ts", "utf8"), /async tail\(.*\n    firstHere\(\);/);
});

await test("the biggest step of a visit, of steps that don't overlap", () => {
  const of = (record: number, header: number[], total: number) => {
    let now = 0;
    const t = new Timing(() => now);
    now = record;
    t.step("record");
    t.step("code");
    t.sandbox(header.join(","));
    now = total;
    return biggestStep(t);
  };
  // at, app, calls, ms, first, host, own, lease, code, run, started
  assert.equal(of(400, [450, 100, 0, 0], 560), "record");
  assert.equal(of(10, [310, 100, 0, 0], 420), "load");
  assert.equal(of(10, [60, 900, 1, 850, 850, 840, 740, 0, 700, 40, 1], 970), "first-code");
  assert.equal(of(10, [60, 900, 1, 850, 850, 840, 140, 0, 100, 40, 1], 970), "first-wake");
  assert.equal(of(10, [60, 900, 5, 850, 50, 40, 30, 0, 10, 20], 970), "later-calls");
  assert.equal(of(10, [60, 900, 0, 0], 970), "app");
  assert.equal(of(10, [60, 20, 0, 0], 970), "other");
  // Live: no numbers from the sandbox, only how long it was waited for
  for (const name of ["file", "front", "run"] as const) {
    let now = 5;
    const t = new Timing(() => now);
    t.step("code");
    now = 300;
    t.step(name);
    now = 310;
    assert.deepEqual([biggestStep(t), t.ms(name), t.ms("total")], [name, 295, 305]);
  }
  return Promise.resolve();
});

await test("speed.mjs: now next to before, and only names in its questions", () => {
  const row = { half: "now", visits: "200", slow: "3", p50: 80.4, p90: 300, p99: 1200, ran: "100", cold: "20", cold50: 400 };
  const steps = [{ half: "now", step: "load", ms: 9 }, { half: "now", step: "app", ms: 3 }];
  assert.deepEqual(lines([row, { ...row, half: "was", visits: "50", slow: "0" }], steps, () => "all"), [["all", "200", "1.5%", "80/300/1200", "20.0%", "400", "load", "50", "0.0%", "80/300/1200"]]);
  assert.deepEqual(lines([{ ...row, ran: "0", cold: "0" }], [], () => "all")[0].slice(4), ["-", "-", "-", "-", "-", "-"]);
  for (const q of queries({ app: "blob1" }, { hours: 24, env: "preview", app: "a' OR '1" })) assert.ok(q.includes("blob2 = 'preview'") && q.includes("blob1 = 'aOR1'"));
  const q = freshQuery({ place: "blob6" }, { hours: 24, env: "preview", app: "a' OR '1" });
  assert.ok(q.includes("blob2 = 'preview'") && q.includes("blob1 = 'aOR1'") && q.includes("INTERVAL '24' HOUR") && !q.includes("'48'") && q.includes("GROUP BY place"));
  assert.ok(!freshQuery({}, { hours: 24 }).includes("GROUP BY"));
  const f = { visits: "200", fresh: "10", fresh50: 400.4, fresh90: 900, rest50: 80, rest90: 300 };
  assert.deepEqual(freshLines([f, { ...f, fresh: "0" }, { ...f, visits: null }], () => "AMS"), [["AMS", "200", "10", "5.0%", "400/900", "80/300"], ["AMS", "200", "0", "0.0%", "-", "80/300"]]);
  assert.deepEqual(startLines([{ dimensions: { scriptVersion: "0123456789" }, sum: { requests: 100, startupCpuTimeUs: 1_200_000 }, quantiles: { startupCpuTimeUsP99: 404_000, memoryUsageBytesP50: 53_200_000 } }]), [["01234567", "100", "12.0", "404", "53"]]);
  return Promise.resolve();
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
