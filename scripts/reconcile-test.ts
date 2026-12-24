// Tests for reconciliation with Cloudflare's own numbers
// (src/usage-reconcile.ts, its parts in src/usage.ts, src/apps.ts and
// src/app-host.ts): mapping AppHost object ids to companies, days that are
// complete at Cloudflare, the drift math and the flags, the budget counting
// the higher of our cost and Cloudflare's (and stopping the apps), the
// RECONCILE_OK gate on raising budgets, and the run against a fake GraphQL
// server (a real HTTP server on localhost, answering like Cloudflare's
// GraphQL Analytics API: pages keyed on objectId, sampled invocations,
// errors). D1 and the Durable Objects' SQLite are Node's SQLite.
// Run: npm run check:reconcile (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CompanyUsage, USAGE_CAPS, USAGE_PRICES, RECONCILE_FRESH_MS, raiseAllowed, lastReconciledAt, usageCost, cloudDayHeld, CLOUD_HOLD_USD } from "../src/platform/usage";
import { RECONCILE, dayDrift, daysBetween, graphql, isFlagged, parseHostName, reconcileReport, reconcileUsage, runDays, settledThrough } from "../src/platform/usage-reconcile";
import { fakeCompany, sqlShim } from "./app-fakes";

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
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9 * Math.max(1, Math.abs(b)), `${what}: ${a} vs ${b}`);
const at = (iso: string) => Date.parse(iso);
const usage = () => new CompanyUsage(sqlShim(new DatabaseSync(":memory:")));

/** D1 on Node's SQLite with the migrations' tables and companies. */
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(process.cwd(), "migrations/0030_company_usage.sql"), "utf8"));
  db.exec(readFileSync(join(process.cwd(), "migrations/0031_usage_reconcile.sql"), "utf8"));
  db.exec(readFileSync(join(process.cwd(), "migrations/0033_reconcile_company.sql"), "utf8"));
  db.exec(readFileSync(join(process.cwd(), "migrations/0132_company_trash.sql"), "utf8").split("-- The confirm links")[0]);
  db.exec("CREATE TABLE company (id TEXT PRIMARY KEY, name TEXT)");
  const stmt = (q: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(q, a),
    first: async <T>() => ((db.prepare(q).get(...(args as any[])) as T) ?? null),
    all: async <T>() => ({ results: (db.prepare(q).all(...(args as any[])) as T[]).map((r: any) => ({ ...r })) }),
    run: async () => (db.prepare(q).run(...(args as any[])), { success: true }),
    q,
    args
  });
  const d1 = {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        for (const s of list) db.prepare(s.q).run(...(s.args as any[]));
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return [];
    }
  };
  return { d1: d1 as unknown as D1Database, db };
}

/** Date.now at a fixed time while fn runs (the company DO reads the clock). */
async function atTime<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

// ---------- A fake Cloudflare GraphQL Analytics API ----------

interface FakeObject {
  objectId: string;
  name: string;
  /** Per day: periodic sums (activeTime µs, rows, WebSocket messages) and
   *  invocations per type */
  days: Record<string, { activeTime?: number; rowsRead?: number; rowsWritten?: number; ws?: number; inv?: Record<string, number> }>;
}

async function fakeGraphQL(o: { objects: FakeObject[]; ns: string; sampleInterval?: number; storage?: { day: string; bytes: number }[] }) {
  const calls: { query: string; variables: any }[] = [];
  let failWith = "";
  let http503 = 0;
  let storageFails = false;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (x: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(x));
      };
      if (req.headers.authorization !== "Bearer test-token") return send({ data: null, errors: [{ message: "not authorized" }] });
      const { query, variables: v } = JSON.parse(body);
      calls.push({ query, variables: v });
      if (http503 > 0) {
        http503--;
        res.writeHead(503, { "content-type": "text/plain" });
        return res.end("busy");
      }
      if (failWith) return send({ data: null, errors: [{ message: failWith }] });
      if (storageFails && query.includes("durableObjectsSqlStorageGroups")) return send({ data: null, errors: [{ message: "storage dataset unavailable" }] });
      if (v.a !== "acct") return send({ data: null, errors: [{ message: "wrong account" }] });
      const rows = (r: unknown[]) => send({ data: { viewer: { accounts: [{ rows: r }] } }, errors: null });
      const page = (all: any[]) => all.filter((r) => r.dimensions.objectId > v.after).sort((a, b) => a.dimensions.objectId.localeCompare(b.dimensions.objectId)).slice(0, v.limit);
      if (query.includes("objectId_in")) return rows(o.objects.some((x) => (v.ids || []).includes(x.objectId)) ? [{ dimensions: { namespaceId: o.ns } }] : []);
      if (query.includes("name_like")) return rows(o.objects.some((x) => x.name.startsWith(String(v.like).replace("%", ""))) ? [{ dimensions: { namespaceId: o.ns } }] : []);
      if (query.includes("durableObjectsSqlStorageGroups")) return rows((o.storage || []).map((s) => ({ dimensions: { date: s.day }, max: { storedBytes: s.bytes } })));
      if (v.ns !== o.ns) return rows([]);
      if (query.includes("durableObjectsPeriodicGroups")) {
        return rows(
          page(
            o.objects
              .filter((x) => x.days[v.day])
              .map((x) => {
                const d = x.days[v.day];
                return { dimensions: { objectId: x.objectId, name: x.name }, sum: { activeTime: d.activeTime || 0, rowsRead: d.rowsRead || 0, rowsWritten: d.rowsWritten || 0, inboundWebsocketMsgCount: d.ws || 0 } };
              })
          )
        );
      }
      if (query.includes("durableObjectsInvocationsAdaptiveGroups")) {
        const all: any[] = [];
        for (const x of o.objects) for (const [type, n] of Object.entries(x.days[v.day]?.inv || {})) all.push({ dimensions: { objectId: x.objectId, type }, sum: { requests: n }, avg: { sampleInterval: o.sampleInterval || 1 } });
        return rows(page(all));
      }
      return send({ data: null, errors: [{ message: "unknown query" }] });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  return {
    endpoint: `http://127.0.0.1:${port}/graphql`,
    calls,
    fail: (m: string) => (failWith = m),
    busyFor: (n: number) => (http503 = n),
    failStorage: (on: boolean) => (storageFails = on),
    close: () => new Promise<void>((r) => server.close(() => r()))
  };
}

// ---------- Days and mapping ----------

await test("days: a day is complete 6 hours after it ends; a run covers the month of the last complete day up to today", () => {
  assert.equal(settledThrough(at("2026-12-10T07:00:00Z")), "2026-12-09");
  assert.equal(settledThrough(at("2026-12-10T05:59:00Z")), "2026-12-08", "yesterday isn't complete before 06:00");
  assert.deepEqual(daysBetween("2026-11-29", "2026-12-02"), ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"]);
  const dec10 = runDays(at("2026-12-10T07:00:00Z"));
  assert.equal(dec10.days[0], "2026-12-01");
  assert.equal(dec10.days.at(-1), "2026-12-10");
  // On the 1st, the last month is redone (its last day just became complete)
  const dec1 = runDays(at("2026-12-01T07:00:00Z"));
  assert.equal(dec1.settled, "2026-11-30");
  assert.equal(dec1.days[0], "2026-11-01");
  assert.equal(dec1.days.at(-1), "2026-12-01");
  assert.equal(runDays(at("2026-12-10T07:00:00Z"), "2026-12-08").days[0], "2026-12-08", "from, for a backfill");
});

await test("mapping: an AppHost's name gives its company; anything else is not a name", () => {
  assert.deepEqual(parseHostName("0b7e3c1a-1111-4abc-9def-123456789abc:counter:production:App:main"), {
    companyId: "0b7e3c1a-1111-4abc-9def-123456789abc",
    key: "counter",
    env: "production",
    cls: "App",
    name: "main"
  });
  assert.equal(parseHostName("c1:shop:staging:App:main"), null, "environment");
  assert.equal(parseHostName("a:b"), null);
  assert.equal(parseHostName(""), null);
  assert.equal(parseHostName("c/1:shop:production:App:main"), null, "not a company id");
});

await test("mapping: an AppHost writes its object id and who it is to D1 when registered, once; an object registered before writes it on first use", async () => {
  const c = fakeCompany();
  try {
    const { d1, db } = fakeD1();
    c.workerEnv.DB = d1;
    c.write("apps/shop/index.js", 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch() { this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (x)"); return new Response("ok") } }');
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    const r = await c.apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/"));
    assert.equal(await r.response.text(), "ok");
    await c.hosts.settle();
    const rows = () => db.prepare("SELECT object_id, company_id, app, app_key, env, cls, name FROM app_host_object").all().map((x: any) => ({ ...x }));
    // The fake's object ids are the names they were made from
    assert.deepEqual(rows(), [{ object_id: "c1:shop:production:App:main", company_id: "c1", app: "shop", app_key: "shop", env: "production", cls: "App", name: "main" }]);
    const host = c.hosts.hosts.get("c1:shop:production:App:main");
    const mappedAt = () => (c.hosts.storages.get("c1:shop:production:App:main").sql.exec("SELECT mapped_at FROM host_identity").toArray()[0] as any).mapped_at;
    assert.ok(mappedAt(), "noted in the object");
    // Once: a second request writes nothing
    db.exec("DELETE FROM app_host_object");
    await c.apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/"));
    await c.hosts.settle();
    assert.equal(rows().length, 0);
    // An object from before (no mapped_at), in a new instance: written on first use
    c.hosts.storages.get("c1:shop:production:App:main").sql.exec("UPDATE host_identity SET mapped_at = NULL");
    (host as any).mapped = false;
    await c.apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/"));
    await c.hosts.settle();
    assert.equal(rows().length, 1);
  } finally {
    c.cleanup();
  }
});

// ---------- Drift and flags ----------

await test("drift: per metric ours and Cloudflare's, and the day's cost with Cloudflare's numbers in place of ours (other metrics as we counted them)", () => {
  const rows = dayDrift({ requests: 1e6, rows_written: 1e6, do_requests: 1000 }, { rows_written: 3e6, do_requests: 1200, do_ms: 10_000 });
  const by = Object.fromEntries(rows.map((r) => [r.metric, r]));
  assert.deepEqual(Object.keys(by), ["do_requests", "do_ms", "rows_read", "rows_written", "ws_messages", "cost_usd"]);
  assert.deepEqual([by.rows_written.ours, by.rows_written.cloud], [1e6, 3e6]);
  assert.deepEqual([by.do_ms.ours, by.do_ms.cloud], [0, 10_000]);
  near(by.cost_usd.ours, 0.3 + 1 + 1000 * USAGE_PRICES.do_requests, "ours");
  near(by.cost_usd.cloud, 0.3 + 3 + 1200 * USAGE_PRICES.do_requests + 10_000 * USAGE_PRICES.do_ms, "Cloudflare's: visits still ours");
});

await test("flags: Cloudflare's cost over ours by more than 25% and more than $1, both", () => {
  assert.equal(RECONCILE.flagRatio, 1.25);
  assert.equal(RECONCILE.flagUsd, 1);
  assert.equal(isFlagged(1, 3), true);
  assert.equal(isFlagged(0, 1.01), true, "nothing counted by us, over $1 by Cloudflare");
  assert.equal(isFlagged(0, 0.99), false, "not $1 more");
  assert.equal(isFlagged(10, 12), false, "only 20% more");
  assert.equal(isFlagged(10, 12.6), true, "26% and $2.60 more");
  assert.equal(isFlagged(2, 2.9), false, "45% but only $0.90 more");
  assert.equal(isFlagged(5, 4), false, "Cloudflare lower");
});

// ---------- The budget: the higher of ours and Cloudflare's ----------

await test("days: amounts count per UTC day too (storage split at midnight); the first day is partial, so Cloudflare's numbers for it and before are left out", () => {
  const u = usage();
  u.add("shop", { rows_written: 10 }, at("2026-12-03T23:00:00Z"));
  u.add("blog", { rows_written: 5, requests: 2 }, at("2026-12-04T01:00:00Z"));
  u.noteStorage("sqlite", "shop", 1e9, at("2026-12-04T12:00:00Z"));
  u.integrate(at("2026-12-05T12:00:00Z"));
  const [d3, d4, d5] = u.days(["2026-12-03", "2026-12-04", "2026-12-05"]);
  assert.deepEqual(d3.m, { rows_written: 10 });
  assert.equal(d4.m.rows_written, 5, "both apps of the company, per day");
  near(d4.m.storage_byte_ms!, 1e9 * 12 * 3600_000, "12 hours on the 4th");
  near(d5.m.storage_byte_ms!, 1e9 * 12 * 3600_000, "12 hours on the 5th");
  assert.equal(u.daySinceDay(), "2026-12-03");
  assert.equal(u.noteCloud([{ day: "2026-12-03", m: { rows_written: 1e9 } }, { day: "2026-12-02", m: { rows_written: 1e9 } }]), 0, "not after the first day");
  assert.equal(u.cloudOf("2026-12", {}), null);
});

await test("budget: with enforcement, Cloudflare's numbers replace ours for the days it has complete and the cost is the higher of ours and that (a company whose Cloudflare cost passes its budget is reached); without, Cloudflare's is only reported", () => {
  const u = usage();
  u.add("shop", { requests: 10 }, at("2026-12-01T10:00:00Z"));
  u.add("shop", { rows_written: 1e6, do_requests: 1000 }, at("2026-12-02T10:00:00Z")); // $1 + tiny
  u.add("shop", { rows_written: 2e6 }, at("2026-12-03T10:00:00Z")); // $2, today
  assert.deepEqual(u.setCap(4), { cap: 4 });
  const now = at("2026-12-03T12:00:00Z");
  let s = u.status("paid", now);
  near(s.cost, 3 + 1000 * USAGE_PRICES.do_requests + 10 * USAGE_PRICES.requests, "ours");
  assert.equal(s.cloudCost, null);
  assert.equal(s.reached, false);
  // Cloudflare: 3M rows written on the 2nd (ours said 1M)
  u.noteCloud([{ day: "2026-12-02", m: { rows_written: 3e6, do_requests: 1100 } }]);
  // RECONCILE_ENFORCE off (the default): recorded, not counted
  const off = u.status("paid", now, false, false);
  near(off.cost, off.ourCost, "ours counts");
  assert.ok(off.cloudCost! > 5, "Cloudflare's reported");
  assert.equal(off.reached, false, "no stop on Cloudflare's numbers yet");
  s = u.status("paid", now, false, true);
  near(s.ourCost, 3 + 1000 * USAGE_PRICES.do_requests + 10 * USAGE_PRICES.requests, "ours, unchanged");
  near(s.cloudCost!, 5 + 1100 * USAGE_PRICES.do_requests + 10 * USAGE_PRICES.requests, "the 2nd by Cloudflare, the 3rd by us");
  assert.equal(s.cost, s.cloudCost, "the higher one");
  assert.equal(s.cloudThrough, "2026-12-02");
  assert.equal(s.reached, true, "$5 of $4: stopped like today");
  assert.equal(s.metrics[0].metric, "rows_written");
  near(s.metrics[0].amount, 5e6, "what costs most, as counted");
  // Cloudflare lower: ours counts
  u.noteCloud([{ day: "2026-12-02", m: { rows_written: 0 } }]);
  s = u.status("paid", now, false, true);
  near(s.cloudCost!, 2 + 10 * USAGE_PRICES.requests, "zero rows on the 2nd by Cloudflare");
  near(s.cost, s.ourCost, "ours is higher");
  assert.equal(s.reached, false);
  // Another month: nothing of Cloudflare's yet
  assert.equal(u.status("paid", at("2027-01-01T01:00:00Z")).cloudCost, null);
});

await test("a Cloudflare day far over ours (more than CLOUD_HOLD_USD) isn't counted: one wrong answer stops nothing and books nothing; a smaller gap counts", () => {
  const u = usage();
  u.add("shop", { requests: 10 }, at("2026-12-01T10:00:00Z"));
  u.add("shop", { rows_written: 100 }, at("2026-12-02T10:00:00Z"));
  u.add("shop", { rows_written: 100 }, at("2026-12-03T10:00:00Z"));
  assert.deepEqual(u.setCap(50, "paid", false, true), { cap: 50 });
  const now = at("2026-12-04T12:00:00Z");
  assert.equal(u.noteCloud([{ day: "2026-12-02", m: { rows_written: 1e12 } }]), 0, "held");
  let s = u.status("paid", now, false, true);
  assert.equal(s.cloudCost, null, "nothing of Cloudflare's counts");
  assert.equal(s.reached, false);
  assert.equal(u.noteCloud([{ day: "2026-12-03", m: { rows_written: 9e6 } }]), 1, "$9 over ours: counted");
  s = u.status("paid", now, false, true);
  near(s.cost, s.cloudCost!, "the higher one");
  assert.ok(s.cost > 8.9 && s.cost < 9.1);
  assert.equal(cloudDayHeld({ rows_written: 0 }, { rows_written: (CLOUD_HOLD_USD + 0.01) * 1e6 }), true);
  assert.equal(cloudDayHeld({ rows_written: 1e6 }, { rows_written: (CLOUD_HOLD_USD + 0.5) * 1e6 }), false, "the gap counts, not the total");
});

await test("overrides (admin): a month's Cloudflare numbers set aside lift a stop they caused and aren't taken again; a forced budget holds whatever the gate", () => {
  const u = usage();
  u.add("shop", { requests: 10 }, at("2026-12-01T10:00:00Z"));
  u.add("shop", { rows_written: 1e6 }, at("2026-12-02T10:00:00Z"));
  assert.deepEqual(u.setCap(4), { cap: 4 });
  const now = at("2026-12-03T12:00:00Z");
  u.noteCloud([{ day: "2026-12-02", m: { rows_written: 9e6 } }]);
  assert.equal(u.status("paid", now, false, true).reached, true, "$9 by Cloudflare, of $4");
  u.ignoreCloud("2026-12");
  let s = u.status("paid", now, false, true);
  assert.equal(s.cloudCost, null, "set aside");
  assert.equal(s.reached, false, "the stop is lifted");
  assert.equal(u.noteCloud([{ day: "2026-12-02", m: { rows_written: 9e6 } }]), 0, "the next run doesn't bring them back");
  assert.equal(u.status("paid", now, false, true).reached, false);
  u.ignoreCloud("2026-12", false);
  assert.equal(u.noteCloud([{ day: "2026-12-02", m: { rows_written: 9e6 } }]), 1, "taken again on request");
  // A forced budget: above the default without the gate, kept while raising isn't allowed
  assert.match(String((u.setCap(60, "paid", false) as any).error), /only be lowered/);
  assert.deepEqual(u.setCap(60, "paid", false, true), { cap: 60 });
  s = u.status("paid", now, false, true);
  assert.equal(s.cap, 60);
  assert.equal(s.reached, false, "$9 of $60");
  assert.match(String((u.setCap(501, "paid", false, true) as any).error), /\$500/, "still at most $500");
  // Set again without force: the gate applies again
  assert.deepEqual(u.setCap(10, "paid", false), { cap: 10 });
  assert.equal(u.capForced(), false);
});

await test("budgets founders lowered under #77 are cleared once (they have no field to raise them again); a budget set afterwards (admin API) stays", () => {
  const db = new DatabaseSync(":memory:");
  // A company DO as #77 left it: the founder lowered the budget to $5
  db.exec("CREATE TABLE usage_setting (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  db.exec("INSERT INTO usage_setting (k, v) VALUES ('cap_usd', '5')");
  const u = new CompanyUsage(sqlShim(db));
  assert.equal(u.capOf("paid"), USAGE_CAPS.paid, "back to the plan's budget");
  assert.equal(u.status("paid", at("2026-12-03T12:00:00Z")).capSet, false);
  assert.deepEqual(u.setCap(7), { cap: 7 });
  assert.equal(new CompanyUsage(sqlShim(db)).capOf("paid"), 7, "kept by the next instance");
});

await test("days: one usage_day row per day, written once per report however many metrics", () => {
  const db = new DatabaseSync(":memory:");
  const u = new CompanyUsage(sqlShim(db));
  u.add("shop", { requests: 1, cpu_ms: 2, do_requests: 3, rows_written: 4 }, at("2026-12-05T10:00:00Z"));
  u.add("blog", { requests: 1 }, at("2026-12-05T11:00:00Z"));
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM usage_day").get() as any).n, 1);
  assert.deepEqual(u.days(["2026-12-05"])[0].m, { requests: 2, cpu_ms: 2, do_requests: 3, rows_written: 4 });
});

// ---------- RECONCILE_OK ----------

await test("raising: only for paid companies, with RECONCILE_OK \"true\" and a reconciliation in the last 3 days", () => {
  const now = at("2026-12-10T08:00:00Z");
  const ok = { RECONCILE_OK: "true" };
  assert.equal(raiseAllowed(ok, "paid", now - 3600_000, now), true);
  assert.equal(raiseAllowed({ RECONCILE_OK: "false" }, "paid", now - 3600_000, now), false);
  assert.equal(raiseAllowed({}, "paid", now - 3600_000, now), false, "default off");
  assert.equal(raiseAllowed(ok, "free", now - 3600_000, now), false);
  assert.equal(raiseAllowed(ok, "paid", 0, now), false, "never reconciled");
  assert.equal(raiseAllowed(ok, "paid", now - RECONCILE_FRESH_MS - 1, now), false, "stale: the job broke");
  const u = usage();
  assert.match(String((u.setCap(100, "paid", false) as any).error), /only be lowered: between \$1 and \$10/);
  assert.deepEqual(u.setCap(100, "paid", true), { cap: 100 });
  assert.match(String((u.setCap(501, "paid", true) as any).error), /between \$1 and \$500/);
  assert.match(String((u.setCap(2, "free", true) as any).error), /between \$1 and \$1/, "free stays at its default");
  assert.equal(u.capOf("paid", true), 100);
  assert.equal(u.capOf("paid", false), USAGE_CAPS.paid, "a raised budget falls back to the default while raising isn't allowed");
  assert.equal(u.status("paid", now, true).capMax, 500);
  assert.equal(u.status("paid", now, false).capMax, 10);
});

await test("raising (the admin API, CompanyDO.appSetBudget; founders have no field): refused while RECONCILE_OK is off or no run is known; allowed after a run (the company hears of it from D1 when it had nothing to reconcile); turning RECONCILE_OK off puts it back to $10", async () => {
  const c = fakeCompany();
  try {
    const { d1, db } = fakeD1();
    c.workerEnv.DB = d1;
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    assert.match(String(((await c.apps.setBudget(100)) as any).error), /only be lowered/, "RECONCILE_OK off");
    c.workerEnv.RECONCILE_OK = "true";
    assert.equal(await lastReconciledAt(d1), 0);
    assert.match(String(((await c.apps.setBudget(100)) as any).error), /only be lowered/, "no run yet");
    db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('old', 'cron', ?, ?, 1)").run(new Date(Date.now() - 5 * 86400_000).toISOString(), new Date(Date.now() - 5 * 86400_000).toISOString());
    assert.match(String(((await c.apps.setBudget(100)) as any).error), /only be lowered/, "the last run is 5 days old");
    db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('new', 'cron', ?, ?, 1)").run(new Date(Date.now() - 3600_000).toISOString(), new Date(Date.now() - 3600_000).toISOString());
    db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('bad', 'cron', ?, ?, 0)").run(new Date().toISOString(), new Date().toISOString());
    const out = await c.apps.setBudget(100);
    assert.ok(!("error" in out), String((out as any).error));
    assert.equal((out as any).status.cap, 100);
    assert.equal((out as any).status.capMax, 500);
    // The AI hears it, and that nobody changes it from the chat
    assert.match(String((await c.apps.usageReport()).note), / \$100 a month is included; above it the founder's prepaid wallet pays, up to \$50\.00 a month for this company \(the founder sets it\)\.$/);
    // Never told by a run (no usage to reconcile): the raise holds as long
    // as D1 has a recent successful run, and lapses when it hasn't
    db.exec("DELETE FROM usage_reconcile_run WHERE id = 'new'");
    assert.equal((await c.apps.usageStatus(true)).cap, 10, "the last successful run is 5 days old");
    db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('partial', 'cron', ?, ?, 2)").run(new Date().toISOString(), new Date().toISOString());
    assert.equal((await c.apps.usageStatus(true)).cap, 10, "a partial run doesn't count");
    db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('new2', 'cron', ?, ?, 1)").run(new Date().toISOString(), new Date().toISOString());
    assert.equal((await c.apps.usageStatus(true)).cap, 100, "a new run: the raise is back without the company being told");
    // RECONCILE_OK off again: back to the default at once
    c.workerEnv.RECONCILE_OK = "false";
    const s = await c.apps.usageStatus(true);
    assert.equal(s.cap, 10);
    assert.equal(s.capMax, 10);
    assert.match(String((await c.apps.usageReport()).note), /\$10\.00 a month is included; above it the founder's prepaid wallet pays.*Wallet spending is paused/);
  } finally {
    c.cleanup();
  }
});

await test("raising: a D1 error doesn't drop a raised budget (the last known run is kept, asked again a minute later)", async () => {
  const c = fakeCompany();
  try {
    const { d1, db } = fakeD1();
    c.workerEnv.DB = d1;
    c.workerEnv.RECONCILE_OK = "true";
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('new', 'cron', ?, ?, 1)").run(new Date().toISOString(), new Date().toISOString());
    assert.ok(!("error" in (await c.apps.setBudget(100))));
    const broken = { prepare: () => { throw new Error("D1 is down"); } } as unknown as D1Database;
    assert.equal(await lastReconciledAt(broken), null, "an error, not 'never'");
    c.workerEnv.DB = broken;
    const s = await c.apps.usageStatus(true);
    assert.equal(s.cap, 100, "kept");
    assert.equal(s.capMax, 500);
    c.workerEnv.DB = d1;
  } finally {
    c.cleanup();
  }
});

await test("raising: after a restart, a D1 error on the first read keeps the last run this company read (usage_setting), not 'never'", async () => {
  const c = fakeCompany();
  try {
    const { d1, db } = fakeD1();
    c.workerEnv.DB = d1;
    c.workerEnv.RECONCILE_OK = "true";
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('new', 'cron', ?, ?, 1)").run(new Date().toISOString(), new Date().toISOString());
    assert.ok(!("error" in (await c.apps.setBudget(100))));
    assert.ok(c.apps.usage.seenReconciled() > 0, "kept in the company DO");
    // The company DO restarts (memory gone), and D1 is down on its first read
    (c.apps as any).reconciled = { at: 0, checked: 0 };
    c.workerEnv.DB = { prepare: () => { throw new Error("D1 is down"); } } as unknown as D1Database;
    const s = await c.apps.usageStatus(true);
    assert.equal(s.cap, 100, "the raise holds");
    c.workerEnv.DB = d1;
  } finally {
    c.cleanup();
  }
});

await test("days: a usage_day table of the old layout (day, metric, amount) is made again, with Cloudflare's days and day_since", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE usage_day (day TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, PRIMARY KEY (day, metric))");
  db.exec("INSERT INTO usage_day VALUES ('2026-12-01', 'requests', 5)");
  db.exec("CREATE TABLE usage_cloud (day TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, PRIMARY KEY (day, metric))");
  db.exec("INSERT INTO usage_cloud VALUES ('2026-12-02', 'rows_written', 9000000)");
  db.exec("CREATE TABLE usage_setting (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  db.exec("INSERT INTO usage_setting VALUES ('day_since', '2026-12-01'), ('cap_v2', '1')");
  const u = new CompanyUsage(sqlShim(db));
  u.add("shop", { requests: 2 }, at("2026-12-03T10:00:00Z"));
  assert.deepEqual(u.days(["2026-12-03"])[0].m, { requests: 2 });
  assert.equal(u.daySinceDay(), "2026-12-03", "starts over");
  assert.equal(u.cloudOf("2026-12", {}), null, "Cloudflare's old days are gone");
  assert.equal(new CompanyUsage(sqlShim(db)).days(["2026-12-03"])[0].m.requests, 2, "the new layout is kept");
});

// ---------- The run, against a fake GraphQL server ----------

const C1 = "c1";
const NOW = at("2026-12-10T08:00:00Z");
function scenario() {
  const objects: FakeObject[] = [
    // c1's shop, known in app_host_object (object ids are opaque at Cloudflare)
    {
      objectId: "aa01",
      name: "c1:shop:production:App:main",
      days: {
        "2026-12-05": { activeTime: 20_000_000, rowsRead: 100, rowsWritten: 3e6, ws: 40, inv: { http: 600, jsrpc: 410, hibernation: 40 } },
        // Not complete yet: a signal, not for the budget
        "2026-12-10": { rowsWritten: 9e6, inv: { http: 5 } }
      }
    },
    // c1's room, only known by the name Cloudflare reports
    { objectId: "aa02", name: "c1:shop:production:Room:r1", days: { "2026-12-06": { rowsRead: 1e6, inv: { jsrpc: 3 } } } },
    // A company that doesn't exist anymore, and an object without a name
    { objectId: "aa03", name: "gone-company-0000:x:production:App:main", days: { "2026-12-05": { rowsWritten: 5e5, inv: { http: 2 } } } },
    { objectId: "aa04", name: "", days: { "2026-12-07": { rowsWritten: 1e5 } } }
  ];
  return objects;
}

async function runSetup(opts: { cap?: number; enforce?: boolean; failFor?: string[] } = {}) {
  const { d1, db } = fakeD1();
  db.prepare("INSERT INTO company (id, name) VALUES (?, ?)").run(C1, "Acme");
  db.prepare("INSERT INTO app_host_object (object_id, company_id, app, app_key, env, cls, name, created_at) VALUES ('aa01', ?, 'shop', 'shop', 'production', 'App', 'main', 'x')").run(C1);
  // c1's usage in D1 (the mirror), and c3: usage but no objects at Cloudflare
  db.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES (?, '2026-12', 'shop', 'do_requests', 1000)").run(C1);
  db.prepare("INSERT INTO company (id, name) VALUES ('c3', 'Quiet')").run();
  db.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c3', '2026-12', 'app', 'rows_written', 10)").run();
  const c = fakeCompany();
  c.workerEnv.DB = d1;
  if (opts.enforce) c.workerEnv.RECONCILE_ENFORCE = "true";
  const told: string[] = [];
  (c.apps as any).o.onBudget = (kind: string) => told.push(kind);
  c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
  assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
  // Ours: counted per day since the 3rd; 1M rows written on the 5th ($1)
  c.apps.usage.add("shop", { requests: 1 }, at("2026-12-03T10:00:00Z"));
  c.apps.usage.add("shop", { rows_written: 1e6, do_requests: 1000, do_ms: 500, rows_read: 100 }, at("2026-12-05T10:00:00Z"));
  if (opts.cap) c.apps.usage.setCap(opts.cap);
  const asked: Record<string, any[]> = {};
  const failing = new Set(opts.failFor || []);
  const sink = (cid: string) => ({
    appUsageCloud: async (input: any) => {
      (asked[cid] ||= []).push(JSON.parse(JSON.stringify(input)));
      if (failing.has(cid)) throw new Error("DO unreachable");
      return cid === C1 ? c.apps.usageCloud(input) : cid === "c3" ? { since: "2026-12-04", ours: input.days.map((day: string) => ({ day, m: day === "2026-12-08" ? { rows_written: 10 } : {} })), status: { cost: 0, ourCost: 0, cloudCost: null, cap: 20, reached: false } } : null;
    }
  });
  return { d1, db, c, told, asked, sink, failing };
}

await test("run: Cloudflare's numbers per object and day (pages keyed on objectId, WebSocket events apart), tied to companies by app_host_object or the name; drift per company and day in D1; complete days to the company DO, later ones a signal; flags", async () => {
  const gqlServer = await fakeGraphQL({ objects: scenario(), ns: "ns-apphost", sampleInterval: 2, storage: [{ day: "2026-12-09", bytes: 2.5e9 }] });
  const t = await runSetup();
  try {
    const r = await atTime(NOW, () =>
      reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct", CF_ANALYTICS_TOKEN: "test-token" } as any, { trigger: "test", gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW, pageSize: 4 })
    );
    assert.equal(r.ok, true, r.error);
    assert.equal(r.namespace, "ns-apphost", "found from a known object id");
    assert.equal(r.settledThrough, "2026-12-09");
    assert.equal(r.from, "2026-12-01");
    assert.equal(r.to, "2026-12-10");
    assert.equal(r.sampleInterval, 2, "sampled invocations noted");
    assert.deepEqual(r.storage, [{ day: "2026-12-09", bytes: 2.5e9 }]);
    // Pages: a small page size splits aa01's invocation rows; none lost
    assert.ok(gqlServer.calls.some((x) => x.variables.day === "2026-12-05" && x.variables.after === "aa01"), "a second page after aa01 (aa03 was cut from the first)");
    // Unmapped: the gone company and the nameless object
    assert.equal(r.unmapped!.objects, 2);
    assert.equal(r.unmapped!.amounts.rows_written, 6e5);
    near(r.unmapped!.usd, 0.6 + 2 * USAGE_PRICES.do_requests, "their cost");
    // c1 and c3 asked (c3: usage, nothing at Cloudflare); the gone company not
    assert.deepEqual(Object.keys(t.asked).sort(), ["c1", "c3"]);
    const input = t.asked[C1][0];
    assert.deepEqual(input.settled.map((d: any) => d.day), daysBetween("2026-12-01", "2026-12-09"), "complete days only");
    const dec5 = input.settled.find((d: any) => d.day === "2026-12-05").m;
    assert.deepEqual(dec5, { do_requests: 1010, do_ms: 20_000, rows_read: 100, rows_written: 3e6, ws_messages: 40 }, "http+jsrpc, not the WebSocket events; activeTime µs to ms");
    assert.deepEqual(input.settled.find((d: any) => d.day === "2026-12-06").m, { rows_read: 1e6, do_requests: 3 }, "the room, tied by its name");
    assert.equal(input.days.at(-1), "2026-12-10", "ours asked for today too");
    // Drift rows: per metric, settled or a signal
    const drift = (day: string, metric: string) => t.db.prepare("SELECT ours, cloud, settled FROM usage_drift WHERE company_id = ? AND day = ? AND metric = ?").get(C1, day, metric) as any;
    assert.deepEqual({ ...drift("2026-12-05", "rows_written") }, { ours: 1e6, cloud: 3e6, settled: 1 });
    assert.deepEqual({ ...drift("2026-12-05", "do_requests") }, { ours: 1000, cloud: 1010, settled: 1 });
    near(drift("2026-12-05", "cost_usd").cloud, usageCost({ rows_written: 3e6, do_requests: 1010, do_ms: 20_000, rows_read: 100, ws_messages: 40 }).total, "the day's cost by Cloudflare");
    assert.deepEqual({ ...drift("2026-12-10", "rows_written") }, { ours: 0, cloud: 9e6, settled: 0 }, "today: a signal");
    assert.equal(drift("2026-12-03", "rows_written"), undefined, "the first day counted per day is partial: no drift");
    assert.equal(drift("2026-12-04", "rows_written"), undefined, "nothing either side: no rows");
    assert.equal((t.db.prepare("SELECT ours, cloud FROM usage_drift WHERE company_id = 'c3' AND day = '2026-12-08' AND metric = 'rows_written'").get() as any).ours, 10, "ours with nothing at Cloudflare");
    // Flag: $3+ by Cloudflare against $1 by us (complete days)
    assert.equal(r.flagged!.length, 1);
    assert.equal(r.flagged![0].companyId, C1);
    assert.equal(r.flagged![0].month, "2026-12");
    assert.ok(r.flagged![0].cloud > 3 && r.flagged![0].ours < 1.01);
    // The company DO keeps Cloudflare's (the signal day's 9M rows not);
    // RECONCILE_ENFORCE is off, so the budget still counts ours
    const s = await atTime(NOW, () => t.c.apps.usageStatus(true));
    assert.equal(s.cloudThrough, "2026-12-09");
    assert.ok(s.cloudCost! > 3 && s.cloudCost! < 4.1, `cloud ${s.cloudCost}`);
    near(s.cost, s.ourCost, "recorded, not counted");
    // Recorded, and on the report
    const run = t.db.prepare("SELECT ok, trigger, companies, flagged, settled_through FROM usage_reconcile_run").get() as any;
    assert.deepEqual({ ...run }, { ok: 1, trigger: "test", companies: 2, flagged: 1, settled_through: "2026-12-09" });
    const report = await reconcileReport(t.d1, NOW);
    assert.equal(report!.perCompany[0].company_id, C1);
    assert.equal(report!.perCompany[0].flagged, true);
    assert.equal(report!.perCompany[0].name, "Acme");
    // Again: the same numbers (upserts), nothing twice
    const before = t.db.prepare("SELECT COUNT(*) AS n FROM usage_drift").get() as any;
    const r2 = await atTime(NOW, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW, pageSize: 4 }));
    assert.equal(r2.ok, true, r2.error);
    assert.equal(r2.from, "2026-12-07", "the next run redoes only the last 3 complete days and today");
    assert.equal(t.asked[C1][1].settled.length, 3);
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM usage_drift").get() as any).n, before.n);
    assert.equal(r2.flagged!.length, 1, "flags from the month's rows, earlier runs' too");
    const s2 = await atTime(NOW, () => t.c.apps.usageStatus(true));
    near(s2.cloudCost!, s.cloudCost!, "not added twice");
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

await test("run: no stop on Cloudflare's numbers while RECONCILE_ENFORCE is off; with it, a company whose Cloudflare cost passes its budget is stopped like today (the owner told, the records say reached); the admin's override lifts it", async () => {
  const gqlServer = await fakeGraphQL({ objects: scenario(), ns: "ns-apphost" });
  const t = await runSetup({ cap: 2 });
  try {
    const before = await atTime(NOW, () => t.c.apps.usageStatus(true));
    assert.equal(before.reached, false, "$1 by our count, of $2");
    assert.equal((await atTime(NOW, () => t.c.apps.record("shop", "production"))).budget, undefined);
    const r = await atTime(NOW, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW, pageSize: 4 }));
    assert.equal(r.ok, true, r.error);
    const off = await atTime(NOW, () => t.c.apps.usageStatus(true));
    assert.equal(off.reached, false, "RECONCILE_ENFORCE off: Cloudflare's $3 recorded, no stop");
    assert.ok(off.cloudCost! > 3);
    assert.deepEqual(t.told, []);
    assert.equal((await atTime(NOW, () => t.c.apps.record("shop", "production"))).budget, undefined);
    // appUsage says which of the two counts
    const note = async () => String((await atTime(NOW, () => t.c.apps.usageReport())).note);
    assert.match(await note(), /the cost stays OpenPolsia's count\. /);
    t.c.workerEnv.RECONCILE_ENFORCE = "true";
    assert.match(await note(), /the cost is the higher of the two\. /);
    const s = await atTime(NOW, () => t.c.apps.usageStatus(true));
    assert.equal(s.reached, true, `$${s.cost.toFixed(2)} by Cloudflare's numbers, of $2`);
    assert.ok(t.told.includes("reached"), "the owner hears of it");
    assert.ok((await atTime(NOW, () => t.c.apps.record("shop", "production"))).budget, "no app code runs");
    // A wrong stop: the admin sets the month's Cloudflare numbers aside
    const lifted = await atTime(NOW, () => t.c.apps.ignoreCloud("2026-12"));
    assert.equal(lifted.reached, false);
    assert.equal(lifted.cloudCost, null);
    assert.equal((await atTime(NOW, () => t.c.apps.record("shop", "production"))).budget, undefined, "app code runs again");
    const again = await atTime(NOW, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW, pageSize: 4 }));
    assert.equal(again.ok, true, again.error);
    assert.equal((await atTime(NOW, () => t.c.apps.usageStatus(true))).reached, false, "the next run doesn't bring them back");
    // ... or raises the budget whatever the gate (RECONCILE_OK is off here)
    t.c.apps.ignoreCloud("2026-12", false);
    await atTime(NOW, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW, from: "2026-12-01", pageSize: 4 }));
    assert.equal((await atTime(NOW, () => t.c.apps.usageStatus(true))).reached, true, "taken again: stopped");
    assert.match(String(((await atTime(NOW, () => t.c.apps.setBudget(60))) as any).error), /only be lowered/);
    const forced = await atTime(NOW, () => t.c.apps.setBudget(60, true));
    assert.ok(!("error" in forced), String((forced as any).error));
    assert.equal((forced as any).status.cap, 60);
    assert.equal((forced as any).status.reached, false);
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

await test("run: GraphQL errors or no setup record a failed run and tell no company; a namespace that can't be found while objects were used fails too", async () => {
  const gqlServer = await fakeGraphQL({ objects: scenario(), ns: "ns-apphost" });
  const t = await runSetup();
  try {
    const noSetup = await reconcileUsage({ DB: t.d1 } as any, { now: NOW, sink: t.sink });
    assert.equal(noSetup.ok, false);
    assert.match(String(noSetup.error), /CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID/);
    gqlServer.fail("rate limited");
    const r = await reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW });
    assert.equal(r.ok, false);
    assert.match(String(r.error), /rate limited/);
    gqlServer.fail("");
    const wrongToken = await reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("other-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW });
    assert.match(String(wrongToken.error), /not authorized/);
    // No known object answers and no name matches: nothing reconciled
    t.db.exec("DELETE FROM app_host_object");
    t.db.exec("UPDATE company_usage SET company_id = 'zz-not-at-cloudflare'");
    const lost = await reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW });
    assert.equal(lost.ok, false);
    assert.match(String(lost.error), /namespace not found/);
    assert.deepEqual(t.asked, {}, "no company told anything");
    const runs = t.db.prepare("SELECT ok, error FROM usage_reconcile_run ORDER BY started_at").all() as any[];
    assert.equal(runs.length, 4);
    assert.ok(runs.every((x) => x.ok === 0 && x.error));
    assert.equal(await lastReconciledAt(t.d1), 0, "failed runs don't allow raising");
    // The token never ends up in what is stored
    assert.ok(!JSON.stringify(t.db.prepare("SELECT * FROM usage_reconcile_run").all()).includes("test-token"));
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

await test("run: a few companies that can't be told (at most 2, or 2%) are named and the run still counts; more make it partial (ok = 2): recorded, shown, not a recent reconciliation", async () => {
  const gqlServer = await fakeGraphQL({ objects: scenario(), ns: "ns-apphost" });
  const t = await runSetup({ failFor: ["c3"] });
  try {
    const go = (now = NOW) => atTime(now, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now, pageSize: 4 }));
    // One company DO that always fails: named, the run still counts
    const r = await go();
    assert.equal(r.ok, true, r.error);
    assert.equal(r.partial, undefined);
    assert.equal(r.failed, 1);
    assert.deepEqual(r.failedCompanies, ["c3"]);
    assert.match(String(r.error), /1 of 2 companies couldn't be told/);
    const row = t.db.prepare("SELECT ok, details FROM usage_reconcile_run").get() as any;
    assert.equal(row.ok, 1);
    assert.deepEqual(JSON.parse(row.details).failedCompanies, ["c3"]);
    assert.ok((await lastReconciledAt(t.d1))! > 0, "fresh: raised budgets hold");
    assert.equal(t.asked.c3.length, 2, "tried again once at the end of the run");
    const state = (id: string) => ({ ...(t.db.prepare("SELECT told_through, failed_runs, last_error FROM usage_reconcile_company WHERE company_id = ?").get(id) as any) });
    assert.deepEqual(state("c1"), { told_through: "2026-12-09", failed_runs: 0, last_error: null });
    assert.deepEqual(state("c3"), { told_through: null, failed_runs: 1, last_error: "DO unreachable" });
    // c3 told once, then down for days: runs redo days from its last told day
    t.failing.delete("c3");
    await go(NOW + 86400_000);
    assert.equal(state("c3").told_through, "2026-12-10");
    t.failing.add("c3");
    await go(NOW + 2 * 86400_000);
    await go(NOW + 3 * 86400_000);
    const r2 = await go(NOW + 4 * 86400_000);
    assert.equal(state("c3").failed_runs, 3);
    assert.equal(state("c3").told_through, "2026-12-10", "its last told day stays");
    assert.equal(r2.from, "2026-12-08", "from two days before c3's last told day, so it catches up");
    assert.equal(t.asked.c3.at(-1).days[0], "2026-12-08", "c3 gets the long window");
    assert.equal(t.asked.c1.at(-1).days[0], "2026-12-10", "the others only the normal one (3 complete days back from the last run)");
    const listed = (await reconcileReport(t.d1, NOW))!.failing;
    assert.deepEqual(listed.map((f: any) => [f.company_id, f.failed_runs]), [["c3", 3]], "on /admin/metrics after 2 or more runs in a row");
    t.failing.delete("c3");
    await go(NOW + 5 * 86400_000);
    assert.deepEqual(state("c3"), { told_through: "2026-12-14", failed_runs: 0, last_error: null }, "caught up");
    assert.equal((await reconcileReport(t.d1, NOW))!.failing.length, 0);
    // A company that failed before it was ever told catches up from the
    // start of the month
    t.db.exec("UPDATE usage_reconcile_company SET told_through = NULL, failed_runs = 1 WHERE company_id = 'c3'");
    const r4 = await go(NOW + 6 * 86400_000);
    assert.equal(r4.from, "2026-12-01");
    assert.equal(t.asked.c3.at(-1).days[0], "2026-12-01");
    assert.equal(t.asked.c1.at(-1).days[0], "2026-12-12", "the others: the normal window");
    // After RECONCILE.lagRuns failed runs in a row: the normal window only
    // (still listed on /admin/metrics)
    t.db.exec("UPDATE usage_reconcile_company SET told_through = '2026-12-05', failed_runs = 5 WHERE company_id = 'c3'");
    t.failing.add("c3");
    const r5 = await go(NOW + 7 * 86400_000);
    assert.equal(r5.from, "2026-12-13", "not from c3's last told day");
    assert.equal(t.asked.c3.at(-1).days[0], "2026-12-13");
    assert.deepEqual((await reconcileReport(t.d1, NOW))!.failing.map((f: any) => [f.company_id, f.failed_runs]), [["c3", 6]]);
    // More than the tolerance: partial
    // Deleted companies (usage rows kept, no company row) are not told, so
    // they never make a run partial (24 Dec 2026: 29 deleted companies
    // kept every run partial for 3 days, and every wallet paused)
    for (const id of ["gone1", "gone2", "gone3"]) {
      t.db.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES (?, '2026-12', 'app', 'rows_written', 10)").run(id);
      t.failing.add(id);
    }
    t.db.exec("DELETE FROM usage_reconcile_run");
    t.db.exec("DELETE FROM usage_reconcile_company");
    const rGone = await go();
    assert.equal(rGone.ok, true, rGone.error);
    assert.deepEqual(rGone.failedCompanies, ["c3"], "the deleted ones aren't asked");
    assert.equal(t.asked.gone1, undefined);
    for (const id of ["c4", "c5"]) {
      t.db.prepare("INSERT INTO company (id, name) VALUES (?, ?)").run(id, id);
      t.db.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES (?, '2026-12', 'app', 'rows_written', 10)").run(id);
    }
    t.failing.add("c4");
    t.failing.add("c5");
    t.db.exec("DELETE FROM usage_reconcile_run");
    t.db.exec("DELETE FROM usage_reconcile_company");
    const r3 = await go();
    assert.equal(r3.ok, false);
    assert.equal(r3.partial, true);
    assert.deepEqual([...r3.failedCompanies!].sort(), ["c3", "c4", "c5"]);
    assert.equal((t.db.prepare("SELECT ok FROM usage_reconcile_run").get() as any).ok, 2);
    assert.equal(await lastReconciledAt(t.d1), 0, "not fresh: raising stays off");
    const report = await reconcileReport(t.d1, NOW);
    assert.equal(report!.runs[0].partial, true);
    // c1 was told all the same
    assert.ok((await atTime(NOW, () => t.c.apps.usageStatus(true))).cloudThrough! >= "2026-12-09");
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

await test("run: a company DO that fails once is tried again at the end of the run and counts as told", async () => {
  const gqlServer = await fakeGraphQL({ objects: scenario(), ns: "ns-apphost" });
  const t = await runSetup();
  try {
    let calls = 0;
    const flaky = (cid: string) => (cid === C1 ? { appUsageCloud: async (i: any) => { if (++calls === 1) throw new Error("overloaded"); return t.c.apps.usageCloud(i); } } : t.sink(cid));
    const r = await atTime(NOW, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: flaky, now: NOW, pageSize: 4 }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.failed, 0);
    assert.equal(r.error, undefined);
    assert.equal(calls, 2);
    assert.equal((t.db.prepare("SELECT failed_runs FROM usage_reconcile_company WHERE company_id = ?").get(C1) as any).failed_runs, 0);
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

await test("run: one company's hundreds of thousands of objects (far more pages a day than 40) don't fail the run for every company; objects without a name are tied by D1, a page at a time", async () => {
  // 300 objects of 3 rows each on pages of 4: as 250,000 on pages of 5,000
  const many: FakeObject[] = Array.from({ length: 300 }, (_, i) => ({
    objectId: "b" + String(i).padStart(4, "0"),
    name: i % 2 ? `${C1}:shop:production:Room:r${i}` : "",
    days: { "2026-12-06": { rowsWritten: 10, inv: { http: 1, jsrpc: 2, alarm: 1 } } }
  }));
  const gqlServer = await fakeGraphQL({ objects: [...scenario(), ...many], ns: "ns-apphost" });
  const t = await runSetup();
  try {
    for (const o of many) if (!o.name) t.db.prepare("INSERT INTO app_host_object (object_id, company_id, app, app_key, env, cls, name, created_at) VALUES (?, ?, 'shop', 'shop', 'production', 'Room', 'r', 'x')").run(o.objectId, C1);
    const r = await atTime(NOW, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint, retryMs: [] }), sink: t.sink, now: NOW, pageSize: 4 }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.objects, 304);
    assert.equal(r.unmapped!.objects, 2);
    const m = t.asked[C1][0].settled.find((d: any) => d.day === "2026-12-06").m;
    assert.deepEqual(m, { rows_read: 1e6, do_requests: 3 + 300 * 4, rows_written: 3000 });
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

await test("run: GraphQL 503s are tried again; the storage query failing doesn't fail the run; old rows are pruned after 90 days", async () => {
  const gqlServer = await fakeGraphQL({ objects: scenario(), ns: "ns-apphost", storage: [{ day: "2026-12-09", bytes: 1e9 }] });
  const t = await runSetup();
  try {
    t.db.exec("INSERT INTO usage_drift (company_id, day, metric, ours, cloud, settled, updated_at) VALUES ('c1', '2026-08-01', 'cost_usd', 1, 1, 1, 'x')");
    t.db.exec("INSERT INTO usage_reconcile_run (id, trigger, started_at, ok) VALUES ('ancient', 'cron', '2026-08-01T07:00:00Z', 1)");
    t.db.exec("INSERT INTO app_host_object (object_id, company_id, app, app_key, env, cls, name, created_at) VALUES ('old-gone', 'gone', 'a', 'a', 'production', 'App', 'main', '2026-08-01T00:00:00Z'), ('old-kept', 'c1', 'a', 'a', 'production', 'App', 'main', '2026-08-01T00:00:00Z')");
    gqlServer.busyFor(2);
    gqlServer.failStorage(true);
    const calls = gqlServer.calls.length;
    const r = await atTime(NOW, () => reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint, retryMs: [5, 5] }), sink: t.sink, now: NOW, pageSize: 4 }));
    assert.equal(r.ok, true, r.error);
    assert.ok(gqlServer.calls.length - calls > 2, "the 503s were asked again");
    assert.equal(r.storage, null);
    assert.match(String(r.storageError), /storage dataset unavailable/);
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM usage_drift WHERE day < '2026-09-01'").get() as any).n, 0, "old drift pruned");
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM usage_reconcile_run WHERE id = 'ancient'").get() as any).n, 0, "old run pruned");
    assert.deepEqual((t.db.prepare("SELECT object_id FROM app_host_object WHERE created_at < '2026-09-01'").all() as any[]).map((x) => x.object_id), ["old-kept"], "only ids of deleted companies go");
    // More 503s than retries: a failed run
    gqlServer.busyFor(10);
    const bad = await reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint, retryMs: [1] }), sink: t.sink, now: NOW });
    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /HTTP 503/);
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

await test("AppHost: once idle it reports at once, with no timer left pending (a pending setTimeout keeps a Durable Object billed); a little usage soon after waits in memory only (no storage writes); usage from another UTC day goes first, dated by its day", async () => {
  const c = fakeCompany();
  try {
    c.write("apps/shop/index.js", 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch() { return new Response("ok") } }');
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    const month = new Date().toISOString().slice(0, 7);
    const requests = () => c.apps.usage.rows(month).filter((r) => r.app === "shop" && r.metric === "do_requests").reduce((n, r) => n + r.amount, 0);
    const before = requests();
    const r = await c.apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/"));
    assert.equal(await r.response.text(), "ok");
    const host: any = c.hosts.hosts.get("c1:shop:production:App:main");
    const storage = c.hosts.storages.get("c1:shop:production:App:main");
    // A first report goes at once; nothing waits on a timer
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(host.logTimer, null, "no pending timer after the request");
    assert.ok(requests() > before, "counted in the company DO without waiting");
    // A second request soon after: a little usage waits in memory (no
    // timer, no report, and nothing written to the object's storage, which
    // Cloudflare would bill as rows written that nothing counts)
    const afterFirst = requests();
    await c.apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/"));
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(host.logTimer, null, "no timer");
    assert.equal(requests(), afterFirst, "not reported yet");
    assert.equal(host.usage.do_requests, 1, "kept in memory");
    assert.equal(storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'host_pending'").toArray().length, 0, "no table for it");
    // Once the last report is usageFlushMs old, the next idle reports both
    host.lastFlushAt = Date.now() - 11_000;
    await c.apps.serve("shop", "production", new Request("https://shop--acme.openpolsia.app/"));
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(requests(), afterFirst + 2, "the kept one and this one");
    // Rows written are never kept, however few: reported when idle
    host.lastFlushAt = Date.now() - 3_000; // within usageFlushMs: cheap metrics would wait
    host.count({ ...host.usageSpec }, { rows_written: 3 });
    await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(host.usage, {}, "reported at once");
    assert.equal(c.apps.usage.rows(month).filter((r) => r.app === "shop" && r.metric === "rows_written").reduce((n, r) => n + r.amount, 0), 3);
    // More than a little: reported (after at most idleFlushGapMs), not kept
    host.count({ ...host.usageSpec }, { rows_written: 1_000_000 });
    assert.ok(host.logTimer, "a short timer: the last report was just now");
    clearTimeout(host.logTimer);
    host.flushLines();
    await new Promise((res) => setTimeout(res, 20));
    // Usage kept since 23:59:30: sent first when the next day's comes (at
    // 00:00:20), dated by its own day
    const midnight = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
    const yesterday = new Date(midnight - 1).toISOString().slice(0, 10);
    await atTime(midnight + 20_000, async () => {
      host.usage = { do_requests: 3 };
      host.usageSince = midnight - 30_000;
      host.lastFlushAt = Date.now();
      host.count({ ...host.usageSpec }, { do_requests: 1 });
      await new Promise((res) => setTimeout(res, 20));
    });
    assert.equal(c.apps.usage.days([yesterday])[0].m.do_requests, 3, "on its own day");
    assert.deepEqual(host.usage, { do_requests: 1 }, "the new day's waits apart");
    // The company DO takes a report's time within the last hour, not older
    const today = new Date().toISOString().slice(0, 10);
    await c.apps.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "shop", env: "production", m: { rows_read: 7 }, at: Date.now() - 2 * 3600_000 }], id: "old-at" } as any);
    assert.equal(c.apps.usage.days([today])[0].m.rows_read! >= 7, true, "older than an hour: dated now");
  } finally {
    c.cleanup();
  }
});

await test("run: the namespace is also found by company name before AppHosts wrote their ids", async () => {
  const gqlServer = await fakeGraphQL({ objects: scenario(), ns: "ns-apphost" });
  const t = await runSetup();
  try {
    t.db.exec("DELETE FROM app_host_object");
    const r = await reconcileUsage({ DB: t.d1, CF_ACCOUNT_ID: "acct" } as any, { gql: graphql("test-token", { endpoint: gqlServer.endpoint }), sink: t.sink, now: NOW });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.namespace, "ns-apphost");
    assert.ok(gqlServer.calls.some((x) => x.variables.like === "c1:%"));
    assert.equal(r.unmapped!.objects, 2, "aa01 tied by its name now");
  } finally {
    t.c.cleanup();
    await gqlServer.close();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
