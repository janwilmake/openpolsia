// Which app an address is, known near the visitor (host-near.ts):
// node scripts/check.mjs host-lookup. The real hostLookup, AppEdge and
// AppRegion, D1 on Node's SQLite with every migration; KV, the data centre's
// cache and RPC are fakes, the clock (Date) is the test's. The visitor's way
// to D1 ("far") and the region object's are told apart: with far hanging,
// what a visit gets is what is known near it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { applyDomainMove } from "../src/capabilities/domains/domain-manage";
import { nearFile } from "../src/capabilities/hosting/app-copies";
import { AppEdge, EDGE_LIMITS } from "../src/capabilities/hosting/app-edge";
import { AppRegion, REGION_LIMITS } from "../src/capabilities/hosting/app-region";
import { LISTED_AFTER_MS } from "../src/capabilities/hosting/host-lookup";
import { hostLookup } from "../src/capabilities/hosting/host-near";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T10:00:00Z") });
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  } finally {
    mock.timers.reset();
    delete (globalThis as any).caches;
  }
}
const SEC = 1_000;
const turn = () => new Promise((r) => setImmediate(r));
const NEVER = new Promise<never>(() => {});

function setup(o: { near?: string } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync("migrations/" + f, "utf8"));
  const old = new Date(Date.now() - 3_600_000).toISOString();
  db.exec(`PRAGMA foreign_keys = OFF; INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@example.com', 1, '${old}', '${old}')`);
  for (const [id, slug, brand] of [["c1", "acme", null], ["c2", "other", null], ["c3", "kit", "firmkit"], ["t1", "trial", null]])
    db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, brand) VALUES (?, 'u1', ?, ?, 'manual', ?, 1, ?)`).run(id, slug, slug, old, brand);
  db.prepare(`INSERT INTO agent_trial (id, user_id, company_id, grant_id, created_at, expires_at) VALUES ('t1', 'u1', 't1', 'g', ?, '2027-01-01T00:00:00Z')`).run(old);
  const domain = (hostname: string, company: string, app: string, more: Record<string, any> = {}) => {
    const row: Record<string, any> = { hostname, company_id: company, app_name: app, env: "production", token: "t", verified_at: old, cf_id: "cf", status: "active", ssl_status: "active", created_at: old, updated_at: old, ...more };
    db.prepare(`INSERT INTO custom_domain (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  };
  domain("www.acme.example", "c1", "site", { is_primary: 1 });
  domain("acme.example", "c1", "site");
  domain("api.example", "c1", "api", { is_primary: 1 });
  domain("test.example", "c1", "shop", { env: "preview" });
  domain("blocked.example", "c1", "hub", { status: "blocked" });
  domain("trial.example", "t1", "site");
  db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES ('bare.example', 'www.acme.example', 'c1', ?, 'cf', 'active', 'active', ?, ?)`).run(old, old, old);
  db.prepare(`INSERT INTO domain_catchall (zone, company_id, app_name, account, zone_id, state, created_at, updated_at) VALUES ('all.example', 'c1', 'hub', 'platform', 'z', 'live', ?, ?)`).run(old, old);
  db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('all.example', 'c1', 'platform', 'z', 'admin', ?)`).run(old);

  /** D1, as one place reaches it */
  const way = () => {
    const me = { mode: "" as "" | "down" | "hang", trips: 0, until: null as Promise<unknown> | null };
    const go = async <T>(f: () => T): Promise<T> => {
      me.trips++;
      if (me.mode === "hang") return NEVER;
      if (me.mode === "down") throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
      const out = f(); // (read now, the answer comes later)
      await me.until;
      return out;
    };
    const run = (sql: string, args: any[]) => {
      if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })), meta: { changes: 0 } };
      return { results: [], meta: { changes: Number(db.prepare(sql).run(...args).changes) } };
    };
    const stmt = (sql: string, args: any[] = []): any => ({ sql, args, bind: (...a: any[]) => stmt(sql, a), first: () => go(() => run(sql, args).results[0] ?? null), all: () => go(() => run(sql, args)), run: () => go(() => run(sql, args)) });
    return Object.assign(me, { db: { prepare: (sql: string) => stmt(sql), batch: (l: any[]) => go(() => l.map((s) => run(s.sql, s.args))) } as unknown as D1Database });
  };
  const far = way(), byRegion = way();

  const pending: Promise<unknown>[] = [];
  const hold = (p: Promise<unknown>) => void pending.push(p);
  /** All that can finish has */
  const settle = async () => {
    for (let i = 0; i < 30; i++) await turn();
  };
  const kv = {
    data: new Map<string, string>(), puts: [] as string[], reads: 0, mode: "" as "" | "down" | "hang",
    async getWithMetadata(key: string) {
      kv.reads++;
      if (kv.mode === "down") throw new Error("KV is down");
      if (kv.mode === "hang") return NEVER;
      return { value: kv.data.get(key) ?? null, metadata: { at: Date.now() } };
    },
    async put(key: string, value: string) {
      if (kv.mode) throw new Error("KV is down");
      kv.puts.push(key);
      kv.data.set(key, value);
    }
  };
  const regions = new Map<string, AppRegion>();
  const region = { mode: "" as "" | "down" | "hang", asked: 0 };
  const env: any = { DB: far.db, BETTER_AUTH_URL: "https://openpolsia.com", APP_NEAR: o.near ?? "c1,c2,c3,t1", APP_COPIES: kv };
  const storage = { get: async () => undefined, put: async () => {}, delete: async () => {}, deleteAll: async () => {}, deleteAlarm: async () => {}, getAlarm: async () => 1, setAlarm: async () => {} };
  const objectOf = (id: string) => {
    if (!regions.has(id)) regions.set(id, new (AppRegion as any)({ waitUntil: hold, storage }, { ...env, DB: byRegion.db }));
    return regions.get(id)!;
  };
  env.APP_REGION = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      host: async (...a: Parameters<AppRegion["host"]>) => {
        region.asked++;
        if (region.mode === "down") throw new Error("region down");
        if (region.mode === "hang") return NEVER;
        return structuredClone(await objectOf(id).host(...a));
      }
    })
  };
  /** A visit to an address in an isolate (a new one: nothing in memory) */
  const visit = async (address: string, edge = new AppEdge()) => {
    const url = new URL("https://" + address);
    const request = new Request(url);
    const { resolve, near } = hostLookup(request, env, url.hostname, hold);
    const t = await edge.target(url.hostname, resolve, { request, waitUntil: hold, near });
    return t instanceof Response ? { status: t.status } : (t as any);
  };
  /** What a visit gets when D1 doesn't answer it: null, nothing known near */
  const nearBy = async (address: string): Promise<any> => {
    const was = far.mode;
    far.mode = "hang";
    const got = await Promise.race([visit(address), settle().then(() => null)]);
    far.mode = was;
    return got;
  };
  /** Visited lately: the hint is there, and its region has read D1 */
  const warm = async (...addresses: string[]) => {
    for (let i = 0; i < 2; i++)
      for (const a of addresses) {
        await visit(a);
        await settle();
      }
  };
  const lists = async (company: string, hostname: string) => !!(await objectOf(`${company}:weur`).host(company, "hostname", hostname));
  return { db, domain, far, byRegion, env, kv, regions, region, objectOf, visit, nearBy, warm, settle, lists, tick: (ms: number) => mock.timers.tick(ms) };
}

const COMPANYS = ["acme.openpolsia.app", "shop--acme.openpolsia.app", "shop--preview-tok123456789--acme.openpolsia.app", "site--acme.openpolsia.app", "kit.firmkit.cloud", "shop--kit.firmkit.cloud", "www.acme.example", "acme.example", "api.example", "test.example", "other.openpolsia.app"];

await test("a new server knows each kind of address before D1 answers: the same app, address and canonical as D1 says", async () => {
  const t = setup();
  await t.warm(...COMPANYS);
  for (const a of COMPANYS) {
    const near = await t.nearBy(a);
    assert.ok(near?.companyId, a + ": not known near the visitor");
    assert.deepEqual(near, await t.visit(a), a);
  }
});

await test("an EU company listed in APP_NEAR: no hint in KV, no region's object; its target says its region, others' the default", async () => {
  for (const near of ["c1,c2,c3,t1", "on"]) {
    const t = setup({ near });
    t.db.exec(`UPDATE "company" SET region = 'eu' WHERE id = 'c1'`);
    const eu = ["acme.openpolsia.app", "shop--acme.openpolsia.app", "www.acme.example", "api.example"];
    await t.warm(...eu);
    for (const a of eu) {
      assert.equal((await t.visit(a)).region, "eu", a);
      assert.equal(await t.nearBy(a), null, a + ": known near the visitor");
    }
    assert.deepEqual([t.kv.puts, t.kv.data.size, t.regions.size, t.region.asked], [[], 0, 0, 0]);
    await t.warm("other.openpolsia.app");
    assert.equal((await t.nearBy("other.openpolsia.app"))?.region, null);
    assert.deepEqual(t.kv.puts, ["h/slug/other"]);
  }
});

await test("D1 is asked for every lookup all the same, and only its answer is kept", async () => {
  const t = setup();
  await t.warm("api.example");
  const edge = new AppEdge();
  let answer = () => {};
  t.far.until = new Promise<void>((r) => (answer = r));
  t.db.exec(`UPDATE custom_domain SET app_name = 'new' WHERE hostname = 'api.example'`);
  t.far.trips = 0;
  assert.equal((await t.visit("api.example", edge)).app, "api", "known near: from before the change, as an isolate would");
  assert.equal(t.far.trips, 1);
  answer();
  await t.settle();
  t.far.mode = "hang";
  assert.equal((await t.visit("api.example", edge)).app, "new");
  // Nobody waits for what is near when D1 is first
  const other = setup();
  await other.warm("api.example");
  other.region.mode = "hang";
  assert.equal((await other.visit("api.example")).app, "api");
});

const CHANGES: Record<string, [string, string, (got: any) => boolean]> = {
  "a domain removed": ["api.example", `DELETE FROM custom_domain WHERE hostname = 'api.example'`, (g) => g.status === 404],
  "a domain given to another company": ["api.example", `UPDATE custom_domain SET company_id = 'c2', updated_at = '2026-12-12T10:00:00.000Z' WHERE hostname = 'api.example'`, (g) => g.companyId === "c2"],
  "a domain put on another app": ["api.example", `UPDATE custom_domain SET app_name = 'new' WHERE hostname = 'api.example'`, (g) => g.app === "new"],
  "a domain blocked at Cloudflare": ["api.example", `UPDATE custom_domain SET status = 'blocked' WHERE hostname = 'api.example'`, (g) => g.status === 404],
  "another main address": ["acme.openpolsia.app", `DELETE FROM custom_domain WHERE hostname = 'www.acme.example'`, (g) => g.ownHost === "acme.example"],
  "a company renamed": ["shop--acme.openpolsia.app", `UPDATE "company" SET slug = 'newname' WHERE id = 'c1'`, (g) => g.status === 404],
  "a slug now of another company": ["shop--acme.openpolsia.app", `UPDATE "company" SET slug = 'newname' WHERE id = 'c1'; UPDATE "company" SET slug = 'acme' WHERE id = 'c2'`, (g) => g.companyId === "c2"],
  "a company deleted": ["shop--acme.openpolsia.app", `DELETE FROM "company" WHERE id = 'c1'`, (g) => g.status === 404]
};
for (const regionsD1 of ["", "down", "hang"] as const)
  await test(`removed, moved, renamed, deleted${regionsD1 && `, and the region can't read D1 from that moment (${regionsD1})`}: the old one is gone within hostMs, as without this`, async () => {
    for (const [what, [address, sql, isNew]] of Object.entries(CHANGES)) {
      const t = setup();
      await t.warm("acme.openpolsia.app", address);
      const before = await t.visit(address);
      t.byRegion.mode = regionsD1;
      t.db.exec(sql);
      let last = -1;
      for (let s = 0; s <= 90; s++) {
        const got = await t.nearBy(address);
        if (got && !isNew(got)) {
          assert.deepEqual(got, before, what);
          last = s;
        }
        await t.settle();
        t.tick(SEC);
      }
      assert.ok(last * SEC < EDGE_LIMITS.hostMs, `${what}: the old one still answered after ${last} s`);
      assert.ok(isNew(await t.visit(address)), what + ": and then the new state");
    }
  });

await test("a domain moved between companies, and back: never listed by both, and never the old one after hostMs", async () => {
  const t = setup();
  await t.warm("api.example", "other.openpolsia.app");
  const plan = (from: string, to: string): any => ({ name: "api.example", hostnames: [{ hostname: "api.example", fromApp: from, toApp: to, env: "production", primary: true }], aliases: [], registration: null, stays: [] });
  for (const [from, to] of [["c1", "c2"], ["c2", "c1"]]) {
    assert.ok(await t.lists(from, "api.example"), "listed where it is");
    const moved = await applyDomainMove(t.env, plan("api", "api"), { id: from }, { id: to });
    assert.ok(moved.ok, JSON.stringify(moved));
    let first = -1;
    for (let s = 0; s < 90; s++) {
      const [a, b] = [await t.lists(from, "api.example"), await t.lists(to, "api.example")];
      assert.ok(!(a && b), `both list it after ${s} s`);
      assert.ok(!a || s * SEC < EDGE_LIMITS.hostMs, `the old company lists it after ${s} s`);
      if (b && first < 0) first = s;
      const got = await t.nearBy("api.example");
      if (got) assert.equal(got.companyId, a ? from : to);
      if (s === 10) assert.equal((await t.visit("api.example")).companyId, to);
      await t.settle();
      t.tick(SEC);
    }
    assert.ok(first * SEC >= LISTED_AFTER_MS && first < 75, `the new company lists it after ${first} s`);
  }
});

await test("the old list has ended long before a moved domain is listed, also with slow writes and clocks apart", () => {
  assert.ok(REGION_LIMITS.hostsMs <= EDGE_LIMITS.hostMs);
  assert.ok(LISTED_AFTER_MS - REGION_LIMITS.hostsMs >= 45_000);
});

await test("a domain added just now is there at the next lookup", async () => {
  const t = setup();
  await t.warm("acme.openpolsia.app");
  assert.deepEqual(await t.visit("fresh.example"), { status: 404 });
  t.domain("fresh.example", "c1", "site", { updated_at: new Date().toISOString() });
  assert.equal((await t.visit("fresh.example")).companyId, "c1");
});

await test("unknown names, redirects, trials, names under a catch-all: as today, and nothing kept for them", async () => {
  const t = setup();
  (globalThis as any).caches = fakeCaches();
  for (const [a, trips, want] of [["nobody.openpolsia.app", 1, 404], ["shop--nobody.openpolsia.app", 1, 404], ["nothing.example", 2, 404], ["blocked.example", 2, 404], ["bare.example", 3, 302], ["trial.openpolsia.app", 1, 404], ["trial.example", 1, 404], ["shop--preview-tok123456789--trial.firmkit.dev", 1, "t1"], ["any.all.example", 4, "c1"]] as const) {
    t.far.trips = 0;
    const got = await t.visit(a);
    await t.settle();
    assert.equal(got.status ?? got.companyId, want, a);
    assert.equal(t.far.trips, trips, a + ": trips");
    assert.deepEqual([t.kv.puts, (globalThis as any).caches.puts, t.region.asked], [[], 0, 0], a);
  }
  await t.objectOf("t1:weur").host("t1", "slug", "trial");
  await t.settle();
  assert.equal(await t.objectOf("t1:weur").host("t1", "slug", "trial"), null, "a trial is listed nowhere");
  // Made-up apps and previews of a company: one hint, of its slug
  for (let i = 0; i < 20; i++) {
    await t.visit(`made-up${i}--acme.openpolsia.app`);
    await t.visit(`shop--preview-tok12345678${i}--acme.openpolsia.app`);
    await t.settle();
  }
  assert.deepEqual(t.kv.puts, ["h/slug/acme"]);
  assert.equal((globalThis as any).caches.puts, 1);
});

await test("a hint that names the wrong company changes nothing, and is put right", async () => {
  const t = setup();
  await t.warm("api.example", "other.openpolsia.app");
  t.kv.data.set("h/hostname/api.example", "c2");
  assert.equal(await t.nearBy("api.example"), null);
  assert.equal((await t.visit("api.example")).companyId, "c1");
  await t.settle();
  assert.equal(t.kv.data.get("h/hostname/api.example"), "c1");
  for (const junk of ["", "nobody", "t1"]) {
    t.kv.data.set("h/hostname/api.example", junk);
    assert.equal(await t.nearBy("api.example"), null, junk);
  }
});

await test("not for companies APP_NEAR doesn't name, and off: D1 only", async () => {
  for (const near of ["", "c2"]) {
    const t = setup({ near });
    await t.warm("api.example", "acme.openpolsia.app");
    assert.deepEqual([t.kv.puts, t.region.asked, t.kv.reads > 0], [[], 0, near !== ""]);
    assert.equal((await t.visit("api.example")).companyId, "c1");
  }
  // Turned off: what was kept isn't used
  const t = setup();
  await t.warm("api.example");
  t.env.APP_NEAR = "c2";
  assert.equal(await t.nearBy("api.example"), null);
});

await test("D1 down: a known address is served as before, an unknown one is a 503, never a 404", async () => {
  const t = setup();
  const edge = new AppEdge();
  await t.warm("api.example");
  await t.visit("api.example", edge);
  t.far.mode = t.byRegion.mode = "down";
  assert.equal((await t.visit("api.example")).companyId, "c1", "a new server: from its region");
  t.tick(EDGE_LIMITS.hostMs + 1);
  assert.equal((await t.visit("api.example", edge)).companyId, "c1", "the last one, up to staleMs");
  assert.equal((await t.visit("api.example")).status, 503);
  assert.equal((await t.visit("nothing.example")).status, 503);
  // D1 is back
  t.far.mode = t.byRegion.mode = "";
  t.tick(EDGE_LIMITS.freshMs + 1);
  assert.equal((await t.visit("api.example", edge)).companyId, "c1");
});

await test("D1 down, a new server: each visit is answered from its region, not only the first; and nobody waits for a region that doesn't answer", async () => {
  const t = setup();
  await t.warm("api.example");
  t.far.mode = t.byRegion.mode = "down";
  const edge = new AppEdge();
  for (let i = 0; i < 4; i++) {
    assert.equal((await t.visit("api.example", edge)).companyId, "c1", `visit ${i + 1}`);
    // (its lookup has failed by then)
    await new Promise((r) => setTimeout(r, i ? 0 : 900));
  }
  assert.equal((await t.visit("nothing.example", edge)).status, 503);
  t.tick(REGION_LIMITS.hostsMs);
  assert.equal((await t.visit("api.example", edge)).status, 503, "not longer than its region may");

  const of = { companyId: "c1", slug: "acme", app: "api", env: "production", via: "custom-domain" } as const;
  const down = () => Promise.reject(new Error("D1_ERROR: D1 DB is overloaded."));
  const took = async (e: AppEdge) => {
    const from = performance.now();
    const got = await e.target("api.example", down, { near: () => NEVER });
    return { got: got instanceof Response ? got.status : got, ms: performance.now() - from };
  };
  const fresh = new AppEdge();
  const first = await took(fresh);
  assert.ok(first.got === 503 && first.ms < 1_500, "after D1's retries, as without a region: " + first.ms);
  const next = await took(fresh);
  assert.ok(next.got === 503 && next.ms < EDGE_LIMITS.rpcTimeoutMs + 200, "shortly: " + next.ms);
  const known = new AppEdge();
  await known.target("api.example", async () => of);
  t.tick(EDGE_LIMITS.hostMs + 1);
  for (let i = 0; i < 2; i++) {
    const { got, ms } = await took(known);
    assert.deepEqual(got, of);
    assert.ok(ms < 100, "the last one at once: " + ms);
  }
});

await test("KV, the cache or the region's object down or slow: D1's answer, without waiting for them", async () => {
  for (const mode of ["down", "hang"] as const)
    for (const what of ["kv", "region", "caches"] as const) {
      const t = setup();
      await t.warm("api.example");
      if (what === "caches") (globalThis as any).caches = { open: () => (mode === "hang" ? NEVER : fail("no cache here")) };
      else t[what].mode = mode;
      const from = performance.now();
      assert.equal((await t.visit("api.example")).companyId, "c1");
      assert.ok(performance.now() - from < 100, `${what} ${mode}: waited`);
      await t.settle();
    }
});

const fail = (why: string): never => {
  throw new Error(why);
};
function fakeCaches() {
  const data = new Map<string, Response>();
  const me = { puts: 0, data, open: async () => ({ match: async (k: string) => data.get(k)?.clone(), put: async (k: string, r: Response) => void (me.puts++, data.set(k, r)) }) };
  return me;
}

await test("the hint comes from the data centre's cache, then KV; caches.open that throws at once is a miss, also for an app's files", async () => {
  const t = setup();
  const caches = ((globalThis as any).caches = fakeCaches());
  await t.warm("api.example");
  t.kv.reads = 0;
  assert.ok(await t.nearBy("api.example"));
  assert.equal(t.kv.reads, 0);
  caches.data.clear();
  assert.ok(await t.nearBy("api.example"));
  assert.equal(t.kv.reads, 1);
  assert.equal(caches.data.size, 1, "kept here again");
  (globalThis as any).caches = { open: () => fail("no cache here") };
  assert.ok(await t.nearBy("api.example"));
  const held: Promise<unknown>[] = [];
  assert.equal(await nearFile({} as any, "production", "c1", "v1", "a.css", async () => "css", (p) => void held.push(p)), "css");
  await Promise.all(held);
});

await test("a region reads D1 once per hostsReadMs, however many visits, also while D1 fails", async () => {
  const t = setup();
  await t.warm("api.example");
  t.byRegion.trips = 0;
  for (const mode of ["", "down", "hang"] as const) {
    t.byRegion.mode = mode;
    t.tick(REGION_LIMITS.hostsReadMs);
    const was = t.byRegion.trips;
    for (let i = 0; i < 20; i++) await t.lists("c1", "api.example");
    await t.settle();
    assert.equal(t.byRegion.trips, was + 1, mode);
  }
});

// The rule the lists rest on (host-lookup.ts LISTED_AFTER_MS)
/** The writes in a source text that (may) give a domain to a company: to
 *  custom_domain or a table named by a variable, with company_id or columns
 *  named by a variable. ok: it sets updated_at too. */
function givers(text: string): { sql: string; ok: boolean }[] {
  const out: { sql: string; ok: boolean }[] = [];
  const table = String.raw`(?:["'\[]?custom_domain\b["'\]]?|"?\$\{[^}]*\}"?)`;
  // The rest of a statement in "..." ends there
  const until = (m: RegExpMatchArray, part: string) => (/["']\s*$/.test(text.slice(0, m.index)) ? part.split(text.slice(0, m.index).trimEnd().slice(-1))[0] : part);
  // (a variable as a value, "= ${x}", names no column)
  const unknown = (part: string) => /(?<!=\s*)\$\{/.test(part);
  const sets = (part: string) => {
    const set = part.split(/\bwhere\b(?![^()]*\))/i)[0];
    return { gives: /\bcompany_id\b["\]]?\s*=/i.test(set) || /\([^()=]*\bcompany_id\b[^()=]*\)\s*=/i.test(set) || unknown(set), ok: /\bupdated_at\b["\]]?\s*=/i.test(set) || /\([^()=]*\bupdated_at\b[^()=]*\)\s*=/i.test(set) };
  };
  for (const m of text.matchAll(new RegExp(String.raw`\bupdate(?:\s+or\s+\w+)?\s+${table}(?:\s+as\s+\w+)?\s+set\b([^\x60]*)`, "gi"))) {
    const { gives, ok } = sets(until(m, m[1]));
    if (gives) out.push({ sql: m[0], ok });
  }
  for (const m of text.matchAll(new RegExp(String.raw`\b(?:insert|replace)(?:\s+or\s+\w+|\s*\$\{[^}]*\})?\s*\binto\s+(${table})\s*(?:\(((?:\$\{[^}]*\}|[^)])*)\))?([^\x60]*)`, "gi"))) {
    const columns = m[2] ?? "";
    const upsert = until(m, m[3]).split(/\bdo\s+update\s+set\b/i)[1];
    const change = upsert ? sets(upsert) : { gives: false, ok: true };
    if (/custom_domain/i.test(m[1]) || /\bcompany_id\b/i.test(columns) || unknown(columns) || !columns || change.gives) out.push({ sql: m[0], ok: /\bupdated_at\b/i.test(columns) && (!change.gives || change.ok) });
  }
  return out;
}

await test("the check of the code sees each way to write it", () => {
  for (const [sql, want] of [
    ["UPDATE custom_domain SET company_id = ? WHERE hostname = ?", [false]],
    ["UPDATE custom_domain SET company_id = ?, updated_at = ? WHERE hostname = ?", [true]],
    ["UPDATE custom_domain SET company_id = ? WHERE hostname = ? AND updated_at = ?", [false]],
    ["update custom_domain\n  set company_id = ? where hostname = ?", [false]],
    ['UPDATE "custom_domain" SET "company_id" = ?', [false]],
    ["UPDATE custom_domain SET (company_id, app_name) = (?, ?)", [false]],
    ["UPDATE custom_domain SET (app_name, company_id, updated_at) = (?, ?, ?)", [true]],
    ["UPDATE custom_domain SET ${list} WHERE hostname = ?", [false]],
    ["UPDATE custom_domain SET env = ?, ${list}", [false]],
    ["UPDATE custom_domain SET ${list}, updated_at = ?", [true]],
    ["UPDATE ${table} SET company_id = ?", [false]],
    ["INSERT INTO custom_domain (hostname, company_id) VALUES (?, ?)", [false]],
    ["INSERT INTO custom_domain SELECT * FROM other", [false]],
    ["insert or replace into custom_domain (hostname, company_id, updated_at) values (?, ?, ?)", [true]],
    ["INSERT INTO ${table} (hostname, company_id) VALUES (?, ?)", [false]],
    ['INSERT INTO ${table} (${cols.join(", ")}) VALUES (?)', [false]],
    ['INSERT ${x ? "OR IGNORE " : ""}INTO custom_domain (hostname, company_id) VALUES (?, ?)', [false]],
    ["INSERT INTO custom_domain (hostname, company_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(hostname) DO UPDATE SET company_id = excluded.company_id", [false]],
    ["INSERT INTO custom_domain (hostname, company_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(hostname) DO UPDATE SET company_id = excluded.company_id, updated_at = excluded.updated_at", [true]],
    // These give nothing to anyone
    ["UPDATE custom_domain SET is_primary = ${main} WHERE company_id = ?", []],
    ["UPDATE ${table} SET move = ? WHERE hostname = ?", []],
    ["INSERT INTO ${LIST} (id, at) VALUES (?, ?)", []],
    ["UPDATE domain_alias SET company_id = ?", []]
  ] as [string, boolean[]][]) assert.deepEqual(givers("`" + sql + "`, updated_at = now").map((g) => g.ok), want, sql);
  assert.deepEqual(givers(`run("UPDATE custom_domain SET company_id = ?"); const updated_at = 1;`).map((g) => g.ok), [false]);
});

await test("in the code: each write that gives a domain to a company also sets its updated_at", () => {
  const found: string[] = [];
  const wrong: string[] = [];
  // Columns or tables named by a variable, looked at: they give no domain
  const OTHER: Record<string, number> = {
    "capabilities/domains/domain-setup.ts": 2, // claimEmail: the times of an email
    "capabilities/hosting/app-move-steps.ts": 1 // an app's own tables, in its company's object
  };
  const other: Record<string, number> = {};
  for (const f of readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)))
    for (const { sql, ok } of givers(readFileSync("src/" + f, "utf8"))) {
      if (ok) found.push(f);
      else if (f in OTHER) other[f] = (other[f] || 0) + 1;
      else wrong.push(`${f}: ${sql.slice(0, 120)}`);
    }
  assert.deepEqual(wrong, [], "without updated_at two companies' servers can both list the domain for a few seconds");
  assert.deepEqual(other, OTHER, "look at the new one: does it give a domain to a company?");
  assert.deepEqual(found.sort(), ["capabilities/domains/app-user-domains.ts", "capabilities/domains/app-user-domains.ts", "capabilities/domains/app-user-domains.ts", "capabilities/domains/domain-manage.ts", "capabilities/domains/domain-manage.ts", "capabilities/domains/domains.ts", "capabilities/domains/domains.ts"], "applyDomainMove (an address, an app's users' all), connectDomain and an app's users' own (app-user-domains.ts: add; and switch-offs of their added_by, here and in removeCompanyDomains, which the check can't read): look at a new one's updated_at (and its time: now)");
});

console.log(`\n${passed} passed, ${failed} failed`);
// (lookups that hang still have their timers)
process.exit(failed ? 1 : 0);
