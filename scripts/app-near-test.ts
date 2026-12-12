// Apps from near the visitor (APP_NEAR): copies of files and code in KV
// (src/capabilities/hosting/app-copies.ts), the record in a region's object
// and the pushes to it (app-region.ts), through the real AppEdge, AppRegion
// and CompanyApps. KV, the Worker Loader, SQLite and RPC are fakes; the clock
// (Date) is the test's. In workerd: app-near-workerd-test.
// Run: node scripts/check.mjs app-near
import assert from "node:assert/strict";
import { mock } from "node:test";
import { AppEdge, type EdgeControl } from "../src/capabilities/hosting/app-edge";
import { COPY_LIMITS, codeId, nearCode, nearOn, writeCode } from "../src/capabilities/hosting/app-copies";
import { AppRegion, REGION_LIMITS, TOLD_LATE, regionOf } from "../src/capabilities/hosting/app-region";
import { saveSecret } from "../src/platform/secrets";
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
      await kv.trouble();
      kv.puts++;
      data.set(key, { value: typeof value === "string" ? value : new Uint8Array(value), metadata: o.metadata, ttl: o.expirationTtl });
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
    keys: (prefix: string) => [...data.keys()].filter((k) => k.startsWith(prefix))
  };
  return kv;
}

function setup(o: { near?: string } = {}) {
  const c = fakeCompany({ companyId: "c1" });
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
  const inner = edgeControlOf(c.apps);
  const up = () => {
    if (far.down) throw new Error("DO overloaded");
  };
  const company = {
    ...inner,
    appEdgeRecord: async (...a: Parameters<EdgeControl["appEdgeRecord"]>) => (far.record++, up(), inner.appEdgeRecord(...a)),
    appEdgeCode: async (...a: Parameters<EdgeControl["appEdgeCode"]>) => (far.code++, up(), inner.appEdgeCode(...a)),
    appEdgeFile: async (...a: Parameters<EdgeControl["appEdgeFile"]>) => (far.file++, up(), inner.appEdgeFile(...a)),
    appNearRecord: async (...a: Parameters<typeof c.apps.nearRecord>) => (far.near++, up(), copy(await c.apps.nearRecord(...a))),
    appNearCode: async (...a: Parameters<typeof c.apps.nearCode>) => (far.nearCode++, up(), copy(await c.apps.nearCode(...a))),
    appRegionGone: async (region: string) => c.apps.near.gone(region)
  };
  env.COMPANY_DO = { idFromName: (n: string) => n, get: () => company };
  // The regions' objects, each with its storage; restart: out of memory
  const regions = new Map<string, { obj: AppRegion; storage: Map<string, any>; alarm: number | null; mode: "" | "down" | "hang"; hint: string }>();
  const regionCtx = (r: any) => ({
    waitUntil: hold,
    storage: {
      get: async (k: string) => copy(r.storage.get(k)),
      put: async (k: any, v: any) => void (typeof k === "string" ? r.storage.set(k, copy(v)) : Object.entries(k).forEach(([a, b]) => r.storage.set(a, copy(b)))),
      delete: async (k: string) => r.storage.delete(k),
      deleteAll: async () => r.storage.clear(),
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
  const call = async (id: string, hint: string, f: (r: AppRegion) => Promise<any>) => {
    const r = region(id, hint);
    if (r.mode === "down") throw new Error("region down");
    if (r.mode === "hang") return new Promise<never>(() => {});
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
  env.FILES = {};
  const loaders: ReturnType<typeof fakeLoader>[] = [];
  const ctx: any = { waitUntil: hold, exports: { AppGateway: (x: any) => ({ gateway: x.props }), AppFiles: (x: any) => ({ files: x.props }) } };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  /** A new isolate somewhere: nothing in memory. */
  const isolate = (place: Place) => {
    const edge = new AppEdge({ limits: { flushMs: 1 } });
    const l = fakeLoader();
    loaders.push(l);
    const visit = (app: string, path = "/", init?: RequestInit) => {
      const req = new Request(`https://${app}--acme.openpolsia.app${path}`, init);
      Object.defineProperty(req, "cf", { value: PLACES[place] });
      return edge.serve(req, { ...env, LOADER: l.loader }, ctx, { companyId: "c1", slug: "acme", app, env: "production", via: "app-host" });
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
  const rows = () => [...c.sql.exec("SELECT region, app, env, stamp FROM app_region ORDER BY region")] as any[];
  const cleanup = async () => {
    await settle();
    c.cleanup();
    loaders.forEach((l) => l.cleanup());
  };
  return { c, env, kv, far, regions, region, restart, alarms, isolate, deploy, settle, reset, rows, cleanup, tick: (ms: number) => mock.timers.tick(ms) };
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
  assert.deepEqual([undefined, "", "c1", "c2, c1", "c10", "on"].map((v) => nearOn({ APP_NEAR: v }, "c1")), [false, false, true, true, false, true]);
});

await test("a cold isolate asks the company DO nothing: the record from its region, code and files from KV", () =>
  run({}, async (t) => {
    await t.deploy("api", { "index.js": WORKER("v1") });
    await t.deploy("site", { "index.html": "home", "a.css": "css" });
    await t.settle();
    assert.equal(t.kv.keys("f/c1/").length, 3, "copied at the deploy");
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
      t.tick(REGION_LIMITS.freshMs + 1);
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

await test("a region that doesn't confirm: the tool's answer says so, it is tried again, and given up in the end; its visitors get the new version from the company DO", () =>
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
    assert.deepEqual(t.rows().map((r) => [r.region, r.stamp === ""]), [["enam", true], ["weur", false]]);
    assert.ok(t.alarms.length, "the company DO's alarm tries again");
    t.tick(REGION_LIMITS.freshMs + 1);
    assert.equal(await us.text("site"), "v2", "down for visitors too: as without regions");
    // Only the push failed: the region still has v1, the isolate knows v2
    t.region("c1:enam").mode = "";
    t.tick(REGION_LIMITS.freshMs + 1);
    assert.equal(await us.text("site"), "v2", "never back to the version before");
    t.c.apps.near.retry();
    await t.settle();
    assert.equal(await t.c.apps.near.told(), null);
    t.region("c1:enam").mode = "down";
    await t.deploy("site", { "index.html": "v3" });
    await t.settle();
    t.tick(REGION_LIMITS.giveUpMs + 1);
    t.c.apps.near.retry();
    await t.settle();
    assert.deepEqual(t.rows().map((r) => r.region), ["weur"]);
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

await test("a record over 60 s old is never served, also not when it aged in two places; younger ones are while the company DO is down", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    const nl = t.isolate("NL");
    await nl.text("site");
    await t.settle();
    t.far.down = true;
    t.tick(40_000);
    const other = t.isolate("NL");
    assert.equal(await other.text("site"), "v1", "40 s in the region");
    t.tick(1_500);
    assert.equal((await other.visit("site")).status, 200);
    t.tick(19_000);
    // 60.5 s since the company DO said so, 20.5 s since this isolate heard it
    assert.equal((await other.visit("site")).status, 503);
    assert.equal((await t.isolate("NL").visit("site")).status, 503);
  }));

await test("a region out of memory goes on from its storage; nobody for a day: it unregisters and is empty", () =>
  run({}, async (t) => {
    await t.deploy("site", { "index.html": "v1" });
    await t.isolate("NL").text("site");
    await t.settle();
    await t.deploy("site", { "index.html": "v2" });
    await t.c.apps.near.told();
    t.restart("c1:weur");
    t.reset();
    assert.equal(await t.isolate("NL").text("site"), "v2");
    assert.deepEqual(t.far, NONE);
    const r = t.region("c1:weur");
    assert.ok(r.alarm);
    t.tick(REGION_LIMITS.idleMs / 2);
    await r.obj.alarm();
    assert.equal(t.rows().length, 1, "used today");
    t.tick(REGION_LIMITS.idleMs);
    await r.obj.alarm();
    assert.deepEqual([t.rows().length, r.storage.size, r.alarm], [0, 0, null]);
    assert.equal(await t.isolate("NL").text("site"), "v2");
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
    t.tick(REGION_LIMITS.freshMs + 1);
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

await test("off, also after it was on: no region, no copy, no push; on again: nothing old", () =>
  run({ near: "" }, async (t) => {
    const quiet = async (what: string) => {
      const before = [t.kv.puts, t.kv.data.size, t.regions.size, t.rows().length];
      const trouble = t.kv.mode;
      t.kv.mode = "hang";
      t.reset();
      await t.deploy("api", { "index.js": WORKER(what) });
      assert.equal(await t.isolate("NL").text("api"), `${what} no key`);
      assert.deepEqual([t.far.record, t.far.code, t.far.near, t.far.nearCode], [1, 1, 0, 0]);
      const rec = await t.c.apps.record("api", "production");
      assert.ok(!("built" in rec) && !("copy" in rec.version!), "the record as it was");
      assert.equal(await t.c.apps.near.told(), null);
      await t.settle();
      t.kv.mode = trouble;
      assert.deepEqual([t.kv.puts, t.kv.data.size, t.regions.size, t.rows().length], before, what);
    };
    await quiet("v1");
    t.env.APP_NEAR = "on";
    t.c.apps.recordsChanged();
    assert.equal(await t.isolate("NL").text("api"), "v1 no key");
    await t.settle();
    assert.equal(t.rows().length, 1);
    for (const off of ["", "another-company"]) {
      t.env.APP_NEAR = off;
      // (the switch comes with a deploy, which restarts the company DO)
      (t.c.apps as any).recordCache.clear();
      await quiet("off" + off.length);
    }
    t.tick(REGION_LIMITS.staleMs);
    t.env.APP_NEAR = "on";
    assert.match(await t.isolate("NL").text("api"), /^off15 /);
  }));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
