// Which app an address is (worker.ts resolveCompanyHost, apps.ts
// resolveAppHost): node scripts/check.mjs host-lookup. The real worker on
// Node's SQLite with every migration. host-lookup.ts asks D1 once; each
// address gives the same answer as asking one table after the other, which
// it still does when the one trip fails for another reason than D1 trouble.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { AppEdge, appEdge, EDGE_LIMITS } from "../src/capabilities/hosting/app-edge";
import { hostFacts } from "../src/capabilities/hosting/host-lookup";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const now = new Date().toISOString();
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

function freshDb() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync("migrations/" + f, "utf8"));
  db.exec(`PRAGMA foreign_keys = OFF; INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Ada', 'ada@example.com', 1, '${now}', '${now}')`);
  const company = (id: string, slug: string, brand: string | null = null, active = 1) =>
    db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, brand) VALUES (?, 'u1', ?, ?, 'manual', ?, ?, ?)`).run(id, slug, slug, now, active, brand);
  company("c1", "acme");
  company("c2", "other");
  company("c3", "kit", "firmkit");
  company("c4", "asleep", null, 0);
  for (const [id, slug, expires, claimed, ended] of [
    ["t1", "trial-open", ago(-24), null, null],
    ["t2", "trial-over", ago(1), null, null],
    ["t3", "trial-kept", ago(1), ago(2), null]
  ] as const) {
    company(id, slug);
    db.prepare(`INSERT INTO agent_trial (id, user_id, company_id, grant_id, created_at, expires_at, claimed_at, ended_at) VALUES (?, 'u1', ?, 'g', ?, ?, ?, ?)`).run(id, id, ago(30), expires, claimed, ended);
  }
  const domain = (hostname: string, company: string, app: string, o: Record<string, string | number | null> = {}) => {
    const row: Record<string, string | number | null> = { hostname, company_id: company, app_name: app, env: "production", token: "t", verified_at: now, cf_id: "cf", status: "active", ssl_status: "active", created_at: now, updated_at: now, is_primary: null, ...o };
    db.prepare(`INSERT INTO custom_domain (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  };
  domain("www.acme.example", "c1", "site", { is_primary: 1 });
  domain("acme.example", "c1", "site");
  domain("second.example", "c1", "site");
  domain("test.acme.example", "c1", "shop", { env: "preview" });
  domain("pending.example", "c2", "shop", { status: "pending", ssl_status: "pending_validation" });
  domain("unproven.example", "c2", "hub", { verified_at: null });
  domain("blocked.example", "c2", "hub2", { status: "blocked" });
  domain("unchecked.example", "c3", "shop", { updated_at: ago(9) });
  domain("trial.example", "t1", "site");
  domain("orphan.example", "gone", "site");
  for (const [hostname, primary, verified] of [["bare.example", "www.acme.example", now], ["bare-unproven.example", "second.example", null], ["bare-orphan.example", "www.gone.example", now]] as const)
    db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES (?, ?, 'c1', ?, 'cf', 'active', 'active', ?, ?)`).run(hostname, primary, verified, now, now);
  db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('x1', 'u_other', 'elsewhere', 'elsewhere', 'manual', ?, 1)`).run(now);
  for (const [zone, company] of [["all.example", "c1"], ["alltrial.example", "t1"], ["notmine.example", "c1"], ["sibling.example", "c1"]] as const) {
    db.prepare(`INSERT INTO domain_catchall (zone, company_id, app_name, account, zone_id, state, created_at, updated_at) VALUES (?, ?, 'hub', 'platform', 'z', 'live', ?, ?)`).run(zone, company, now, now);
    db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES (?, ?, 'platform', 'z', 'admin', ?)`).run(zone, zone === "notmine.example" ? "x1" : zone === "sibling.example" ? "c2" : company, now);
  }
  return db;
}

const overloaded = () => new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
/** D1 on SQLite. trips: how often it was asked. fail: the statements D1 has trouble with; noBatch: the one trip fails otherwise */
function d1(db: DatabaseSync, o: { fail?: RegExp; noBatch?: boolean } = {}) {
  const me = { trips: 0, batches: 0, hang: false };
  const rows = (sql: string, args: any[]) => {
    if (o.fail?.test(sql)) throw overloaded();
    // (Node's SQLite takes ?1 from the first value, as D1 does)
    return (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
  };
  const ask = async <T>(f: () => T): Promise<T> => (me.trips++, me.hang ? new Promise<T>(() => {}) : f());
  const stmt = (sql: string, args: any[] = []): any => ({
    sql,
    args,
    bind: (...a: any[]) => stmt(sql, a),
    first: () => ask(() => rows(sql, args)[0] ?? null),
    all: () => ask(() => ({ results: rows(sql, args) })),
    run: () => ask(() => ({ results: rows(sql, args), meta: { changes: 0 } }))
  });
  const batch = (list: any[]) =>
    ask(() => {
      me.batches++;
      if (o.noBatch) throw new Error("D1_ERROR: no such table: something: SQLITE_ERROR");
      return list.map((s) => ({ results: rows(s.sql, s.args) }));
    });
  return Object.assign(me, { db: { prepare: (sql: string) => stmt(sql), batch } as unknown as D1Database });
}

const envOf = (db: D1Database) => ({ DB: db, BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "x".repeat(32) }) as any;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/** What the real worker finds for an address: the target, or the answer */
async function lookup(db: D1Database, url: string): Promise<any> {
  let found: any;
  const target = appEdge.target;
  appEdge.target = async (_host, resolve) => {
    const t = await resolve();
    found = t instanceof Response ? { status: t.status, location: t.headers.get("location"), body: (await t.clone().text()).slice(0, 300) } : t;
    return new Response(null, { status: 204 });
  };
  try {
    const r = await worker.fetch(new Request(url, { redirect: "manual" }), envOf(db), ctx);
    found ??= { status: r.status };
  } finally {
    appEdge.target = target;
  }
  return found;
}

const own = "https://www.acme.example";
/** address -> what must be in the answer, and the trips to D1 */
const ADDRESSES: Record<string, [Record<string, unknown> | null, number]> = {
  // A company's website on its subdomain
  "https://acme.openpolsia.app/": [{ companyId: "c1", app: "site", env: "production", via: "subdomain", ownHost: "www.acme.example" }, 1],
  "https://other.openpolsia.app/a?b=1": [{ companyId: "c2", app: "site", env: "production", via: "subdomain" }, 1],
  "https://kit.firmkit.cloud/": [{ companyId: "c3", app: "site", via: "subdomain" }, 1],
  "https://asleep.openpolsia.app/": [{ companyId: "c4", app: "site" }, 1],
  "https://nobody.openpolsia.app/": [{ status: 404, location: null }, 1],
  "https://trial-open.openpolsia.app/": [{ status: 404 }, 1],
  "https://trial-over.openpolsia.app/": [{ status: 404 }, 1],
  "https://trial-kept.openpolsia.app/": [{ companyId: "t3", app: "site" }, 1],
  // <app>--<slug>, live and preview
  "https://shop--acme.openpolsia.app/": [{ companyId: "c1", slug: "acme", app: "shop", env: "production", via: "app-host" }, 1],
  "https://shop--preview-tok123456789--acme.openpolsia.app/": [{ companyId: "c1", app: "shop", env: "preview", token: "tok123456789", ownHost: "test.acme.example" }, 1],
  "https://site--acme.openpolsia.app/x": [{ companyId: "c1", app: "site", ownHost: "www.acme.example" }, 1],
  "https://site--other.openpolsia.app/x?y=1": [{ status: 301, location: "https://other.openpolsia.app/x?y=1" }, 1],
  "https://shop--other.openpolsia.app/": [{ companyId: "c2", app: "shop", ownHost: undefined }, 1],
  "https://shop--kit.firmkit.cloud/": [{ companyId: "c3", app: "shop", ownHost: undefined }, 1],
  "https://shop--nobody.openpolsia.app/": [{ status: 404 }, 1],
  "https://shop--trial-open.openpolsia.app/": [{ status: 404 }, 1],
  "https://shop--preview-tok123456789--trial-open.openpolsia.app/": [{ status: 404 }, 1],
  "https://shop--preview-tok123456789--trial-open.firmkit.dev/": [{ companyId: "t1", env: "preview", trial: true }, 1],
  "https://shop--preview-tok123456789--trial-over.firmkit.dev/": [{ status: 404 }, 1],
  "https://shop--preview-tok123456789--trial-kept.firmkit.dev/": [{ status: 404 }, 1],
  "https://shop--preview-tok123456789--acme.firmkit.dev/": [{ status: 404 }, 1],
  // Own domains: the main one, its twin, another one, a preview's
  "https://www.acme.example/": [{ companyId: "c1", app: "site", env: "production", via: "custom-domain", twin: undefined, canonical: own }, 1],
  "https://acme.example/a": [{ companyId: "c1", app: "site", ownHost: "www.acme.example", twin: true }, 1],
  "https://second.example/": [{ companyId: "c1", app: "site", ownHost: undefined, canonical: own }, 1],
  "https://test.acme.example/": [{ companyId: "c1", app: "shop", env: "preview", noindex: true }, 1],
  "https://pending.example/": [{ companyId: "c2", app: "shop" }, 1],
  "https://unchecked.example/": [{ companyId: "c3", app: "shop" }, 1],
  "https://unproven.example/": [{ status: 404 }, 2],
  "https://blocked.example/": [{ status: 404 }, 2],
  "https://trial.example/": [{ status: 404 }, 1],
  "https://orphan.example/": [{ status: 404 }, 1],
  "https://nothing.example/": [{ status: 404 }, 2],
  // A bare domain goes to its www address
  "https://bare.example/m?x=1": [{ status: 302, location: own + "/m?x=1" }, 3],
  "https://bare-unproven.example/": [{ status: 404 }, 2],
  "https://bare-orphan.example/": [{ status: 404 }, 3],
  // The catch-all of a domain
  "https://any.all.example/": [{ companyId: "c1", app: "hub", env: "production", via: "custom-domain" }, 4],
  "https://any.alltrial.example/": [{ status: 404 }, 4],
  // The zone is another owner's company's: not served; another company's of the same owner: served
  "https://any.notmine.example/": [{ status: 404 }, 3],
  "https://any.sibling.example/": [{ companyId: "c1", app: "hub" }, 3]
};

const has = (got: any, want: Record<string, unknown> | null, what: string) => {
  for (const [k, v] of Object.entries(want || {})) assert.deepEqual(got?.[k], v, `${what}: ${k} of ${JSON.stringify(got)}`);
};

await test("every kind of address: the right app or page in one trip, the same as one table after the other", async () => {
  const db = freshDb();
  for (const [url, [want, trips]] of Object.entries(ADDRESSES)) {
    const at = d1(db), slow = d1(db, { noBatch: true });
    const got = await lookup(at.db, url);
    has(got, want, url);
    assert.equal(at.trips, trips, url + ": trips");
    assert.deepEqual(got, await lookup(slow.db, url), url);
  }
});

await test("a domain removed or moved, a company deleted or renamed, a trial claimed: the next lookup knows", async () => {
  const db = freshDb();
  const both = async (url: string, want: Record<string, unknown>) => {
    const got = await lookup(d1(db).db, url);
    has(got, want, url);
    assert.deepEqual(got, await lookup(d1(db, { noBatch: true }).db, url), url);
  };
  db.exec(`UPDATE custom_domain SET company_id = 'c2', app_name = 'moved', is_primary = 1 WHERE hostname = 'second.example'`);
  await both("https://second.example/", { companyId: "c2", slug: "other", app: "moved" });
  await both("https://moved--acme.openpolsia.app/", { companyId: "c1", ownHost: undefined });
  db.exec(`DELETE FROM custom_domain WHERE hostname = 'www.acme.example'`);
  await both("https://www.acme.example/", { status: 404 });
  await both("https://acme.openpolsia.app/", { companyId: "c1", ownHost: "acme.example" });
  await both("https://bare.example/", { status: 404 });
  db.exec(`DELETE FROM "company" WHERE id = 'c1'`);
  for (const url of ["https://acme.openpolsia.app/", "https://shop--acme.openpolsia.app/", "https://acme.example/", "https://any.all.example/"]) await both(url, { status: 404 });
  db.exec(`UPDATE "company" SET slug = 'renamed' WHERE id = 'c2'`);
  await both("https://other.openpolsia.app/", { status: 404 });
  await both("https://renamed.openpolsia.app/", { companyId: "c2" });
  db.exec(`UPDATE agent_trial SET claimed_at = '${now}' WHERE id = 't1'`);
  await both("https://trial-open.openpolsia.app/", { companyId: "t1" });
  await both("https://trial.example/", { companyId: "t1", app: "site" });
});

await test("D1 has trouble with any part: no answer (never a 404, a trial's website or another app); the edge asks again, then a 503", async () => {
  const db = freshDb();
  for (const url of ["https://acme.openpolsia.app/", "https://shop--trial-open.openpolsia.app/", "https://www.acme.example/", "https://trial.example/"])
    for (const fail of [/./, /FROM "company"/, /FROM agent_trial/, /FROM custom_domain/]) {
      assert.deepEqual(await lookup(d1(db, { fail }).db, url), { status: 503 }, url + fail);
    }
  const at = d1(db, { fail: /./ });
  const r = await worker.fetch(new Request("https://shop--acme.openpolsia.app/", { headers: { accept: "text/html" } }), envOf(at.db), ctx);
  assert.equal(r.status, 503);
  assert.equal(at.trips, 3, "asked, and twice again: not one by one as well");
});

await test("D1 fails or is slow with an address already known: the last answer serves", async () => {
  let t = Date.now();
  const edge = new AppEdge({ now: () => t });
  const db = freshDb();
  const good = d1(db), bad = d1(db, { fail: /./ }), slow = d1(db);
  slow.hang = true;
  const find = (at: ReturnType<typeof d1>) => edge.target("acme.openpolsia.app", async () => ((await hostFacts(at.db, "slug", "acme")).company as any)?.id && ({ companyId: "c1" } as any));
  assert.deepEqual(await find(good), { companyId: "c1" });
  t += EDGE_LIMITS.hostMs + 1;
  assert.deepEqual(await find(bad), { companyId: "c1" });
  t += EDGE_LIMITS.freshMs + 1;
  const from = performance.now();
  assert.deepEqual(await find(slow), { companyId: "c1" });
  assert.ok(performance.now() - from < EDGE_LIMITS.rpcTimeoutMs + 500, "waits rpcTimeoutMs at most");
});

await test("a database without a table yet: what is missing counts as none, as before", async () => {
  const db = freshDb();
  db.exec(`DROP TABLE agent_trial`);
  has(await lookup(d1(db).db, "https://acme.openpolsia.app/"), { companyId: "c1", ownHost: "www.acme.example" }, "no trials");
  db.exec(`ALTER TABLE custom_domain DROP COLUMN ssl_status`);
  has(await lookup(d1(db).db, "https://acme.openpolsia.app/"), { companyId: "c1", ownHost: undefined }, "no column");
});

console.log(`\n${passed} passed, ${failed} failed`);
// (a lookup that hangs still has its timer)
process.exit(failed ? 1 : 0);
