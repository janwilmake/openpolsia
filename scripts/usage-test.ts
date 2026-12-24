// Tests for metering and the monthly budget (src/usage.ts, its use in
// src/apps.ts): the price math, months and storage over time, reports
// counted once, the budget per plan and the owner's setting, the 80% and
// 100% alerts once a month, the D1 side (UsageBuffer, mirrorUsage) on
// Node's SQLite standing in for D1, and the limits by plan. The edge and
// the AppHosts are tested in app-edge-test.ts and app-host-test.ts.
// Run: npm run check:usage (scripts/check.mjs bundles this).
import { pruneRetention } from "../src/platform/retention-list";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CompanyUsage,
  UsageBuffer,
  USAGE_CAPS,
  USAGE_PRICES,
  MONTH_MS,
  budgetReachedPage,
  cleanAmounts,
  CPU_CHARGE_MAX_MS,
  mirrorUsage,
  monthOf,
  reportId,
  sendReport,
  usageBuffer,
  usageCost,
  usd,
  USAGE_MARKUP_BPS,
  usageMarkupStart,
  usageMarkupOn,
  markupOf,
  MB_DAY_BYTE_MS,
  mbDays
} from "../src/platform/usage";
import { APP_LIMITS, APP_FREE_CPU_MS, APP_DAILY_REQUESTS, stoppedText, sandboxBindings, withBindings, tracedCpu } from "../src/capabilities/hosting/app-serve";
import { cpuOfTraces } from "../src/capabilities/hosting/app-tail";
import { APP_DAILY_FETCHES, MAX_APP_BYTES, MAX_APP_BYTES_PAID } from "../src/capabilities/hosting/apps";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { FILE_DAILY_OPS } from "../src/capabilities/files/files";
import { FILE_OPS_PER_REQUEST } from "../src/capabilities/hosting/app-runtime";
import { REPORTS, WINDOW_MS, WritePace } from "../src/platform/write-pace";
import { budgetAlertText } from "../src/platform/budget-alert";
import { mirrorDays } from "../src/platform/usage-days";
import { fakeCompany, sqlShim } from "./app-fakes";
import { fileObjects } from "./file-index-fakes";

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

/** D1 on Node's SQLite, with the migrations' tables. */
function fakeD1(opts: { failBatch?: () => boolean; noDays?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  // npm runs the check from the repository's root
  db.exec(readFileSync(join(process.cwd(), "migrations/0030_company_usage.sql"), "utf8"));
  if (!opts.noDays) db.exec(readFileSync(join(process.cwd(), "migrations/0195_company_usage_day.sql"), "utf8"));
  const stmt = (q: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(q, a),
    first: async <T>() => ((db.prepare(q).get(...(args as any[])) as T) ?? null),
    all: async <T>() => ({ results: db.prepare(q).all(...(args as any[])) as T[] }),
    run: async () => (db.prepare(q).run(...(args as any[])), { success: true }),
    q,
    args
  });
  const d1 = {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      if (opts.failBatch?.()) throw new Error("D1 is down");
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
  const rows = (companyId = "c1") => (db.prepare("SELECT month, app, metric, amount FROM company_usage WHERE company_id = ? ORDER BY month, app, metric").all(companyId) as any[]).map((r) => ({ ...r }));
  return { d1: d1 as unknown as D1Database, db, rows };
}

const usage = () => new CompanyUsage(sqlShim(new DatabaseSync(":memory:")));
const at = (iso: string) => Date.parse(iso);

// ---------- Prices ----------

await test("prices: Cloudflare's list prices per unit (requests, CPU, DO requests and duration at 128 MB, rows, storage per GB-month, R2)", () => {
  near(usageCost({ requests: 1e6 }).total, 0.3, "1M Workers requests");
  near(usageCost({ cpu_ms: 1e6 }).total, 0.02, "1M CPU ms");
  near(usageCost({ do_requests: 1e6 }).total, 0.15, "1M DO requests");
  near(usageCost({ ws_messages: 20e6 }).total, 0.15, "WebSocket messages 20:1");
  near(usageCost({ do_ms: 3600_000 }).total, 3600 * 0.125 * (12.5 / 1e6), "an hour of a busy object (128 MB)");
  near(usageCost({ rows_read: 1e6 }).total, 0.001, "1M rows read");
  near(usageCost({ rows_written: 1e6 }).total, 1, "1M rows written");
  near(usageCost({ storage_byte_ms: 1e9 * MONTH_MS }).total, 0.2, "1 GB of SQLite for a month");
  near(usageCost({ r2_byte_ms: 1e9 * MONTH_MS }).total, 0.015, "1 GB of R2 for a month");
  // Per MB-day (Jan, 9 Dec 2026): the same prices, in the unit the founder sees
  near(mbDays(MB_DAY_BYTE_MS), 1, "one MB for one day");
  near(usageCost({ storage_byte_ms: MB_DAY_BYTE_MS }).total, 0.2 / 1000 / 30, "1 MB of SQLite for a day");
  near(usageCost({ r2_byte_ms: 5300 * MB_DAY_BYTE_MS * 30 }).total, 5.3 * 0.015, "5.3 GB of R2 for a month");
  near(usageCost({ r2_class_a: 1e6, r2_class_b: 1e6 }).total, 4.5 + 0.36, "R2 operations");
  const all = usageCost({ requests: 2e6, rows_written: 3e6 });
  near(all.total, 0.6 + 3, "a sum");
  assert.deepEqual(Object.keys(all.byMetric).sort(), ["requests", "rows_written"]);
  assert.equal(usageCost({}).total, 0);
  assert.equal(usd(0), "$0.00");
  assert.equal(usd(0.004), "less than $0.01");
  assert.equal(usd(12.345), "$12.35");
  assert.equal(usd(250.4), "$250");
});

await test("amounts from a report: known metrics only, finite, positive, capped", () => {
  assert.deepEqual(cleanAmounts({ requests: 3, cpu_ms: -1, rows_written: Infinity, bogus: 9, do_ms: "12" }), { requests: 3, do_ms: 12 });
  assert.deepEqual(cleanAmounts({ rows_read: 1e20 }), { rows_read: 1e12 });
  assert.deepEqual(cleanAmounts(null), {});
});

// ---------- One company's month ----------

await test("months are UTC calendar months; storage counts per month, split at the month's start; a new size counts from when it came", () => {
  const u = usage();
  assert.equal(monthOf(at("2026-12-31T23:59:59Z")), "2026-12");
  assert.equal(monthOf(at("2027-01-01T00:00:00Z")), "2027-01");
  u.noteStorage("sqlite", "shop", 1e9, at("2026-12-31T12:00:00Z"));
  u.integrate(at("2027-01-01T12:00:00Z"));
  const dec = u.rows("2026-12").find((r) => r.metric === "storage_byte_ms")!;
  const jan = u.rows("2027-01").find((r) => r.metric === "storage_byte_ms")!;
  near(dec.amount, 1e9 * 12 * 3600_000, "12 hours in December");
  near(jan.amount, 1e9 * 12 * 3600_000, "12 hours in January");
  // Twice the size from now on
  u.noteStorage("sqlite", "shop", 2e9, at("2027-01-01T12:00:00Z"));
  u.integrate(at("2027-01-01T13:00:00Z"));
  near(u.rows("2027-01").find((r) => r.metric === "storage_byte_ms")!.amount, 1e9 * 12 * 3600_000 + 2e9 * 3600_000, "then an hour at 2 GB");
  // Integrating again at the same time adds nothing
  u.integrate(at("2027-01-01T13:00:00Z"));
  near(u.rows("2027-01").find((r) => r.metric === "storage_byte_ms")!.amount, 1e9 * 12 * 3600_000 + 2e9 * 3600_000, "no double counting");
});

await test("a report id counts once; amounts add up per app and month", () => {
  const u = usage();
  const now = at("2026-12-10T10:00:00Z");
  assert.equal(u.isSeen("r1"), false);
  u.add("shop", { requests: 2, rows_written: 5 }, now);
  u.markSeen("r1", now);
  assert.equal(u.isSeen("r1"), true, "the same id again");
  assert.equal(u.isSeen("r2"), false);
  u.add("shop", { requests: 1 }, now);
  u.add("blog", { requests: 4 }, now);
  u.add("shop", { requests: 7 }, at("2027-01-02T00:00:00Z"));
  const dec = Object.fromEntries(u.rows("2026-12").map((r) => [r.app + ":" + r.metric, r.amount]));
  assert.deepEqual(dec, { "shop:requests": 3, "shop:rows_written": 5, "blog:requests": 4 });
  assert.equal(u.rows("2027-01").length, 1);
  u.markSeen(undefined);
  assert.equal(u.isSeen(undefined), false, "no id: nothing to remember");
});

await test("the budget: $10 paid (was $50) and $1 free by default; set by the admin API, lower only until raising is allowed; 80% warns, 100% is reached; a new month starts at zero", () => {
  const u = usage();
  const now = at("2026-12-10T10:00:00Z");
  assert.equal(u.status("paid", now).cap, USAGE_CAPS.paid);
  assert.equal(u.status("free", now).cap, USAGE_CAPS.free);
  assert.equal(USAGE_CAPS.paid, 10);
  assert.equal(USAGE_CAPS.free, 1);
  // Until reconciliation exists, only lower
  assert.match(String((u.setCap(0.5) as any).error), /only be lowered: between \$1 and \$10/);
  assert.match(String((u.setCap(11) as any).error), /RECONCILE_OK/);
  assert.match(String((u.setCap(2, "free") as any).error), /between \$1 and \$1/);
  assert.match(String((u.setCap("lots") as any).error), /between/);
  assert.deepEqual(u.setCap(5), { cap: 5 });
  let s = u.status("free", now);
  assert.equal(s.cap, 1, "never above the plan's default");
  assert.equal(s.capMax, 1);
  s = u.status("paid", now);
  assert.equal(s.cap, 5, "the owner's lower budget");
  assert.equal(s.capSet, true);
  assert.equal(s.capMax, 10);
  u.add("shop", { rows_written: 4e6 }, now); // $4
  u.add("blog", { requests: 1e6 }, now); // $0.30
  s = u.status("paid", now);
  near(s.cost, 4.3, "cost");
  assert.equal(s.warn, true);
  assert.equal(s.reached, false);
  assert.deepEqual(s.apps.map((a) => a.app), ["shop", "blog"]);
  assert.equal(s.topDriver, "Database rows written");
  assert.equal(s.resetsAt, "2027-01-01T00:00:00.000Z");
  u.add("shop", { rows_written: 1e6 }, now);
  assert.equal(u.status("paid", now).reached, true, "$5.30 of $5");
  const next = u.status("paid", at("2027-01-01T00:00:01Z"));
  assert.equal(next.cost, 0);
  assert.equal(next.reached, false, "a new month");
});

await test("alerts: each kind once per month", () => {
  const u = usage();
  assert.equal(u.claimAlert("2026-12", "warn"), true);
  assert.equal(u.claimAlert("2026-12", "warn"), false);
  assert.equal(u.claimAlert("2026-12", "reached"), true);
  assert.equal(u.claimAlert("2027-01", "warn"), true, "next month again");
});

await test("the budget page: 503 with Retry-After, says until when, no cache", async () => {
  const res = budgetReachedPage("2027-01-01T00:00:00.000Z");
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "3600");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(await res.text(), /used its monthly budget\. It comes back on Fri, 01 Jan 2027/);
});

// ---------- D1 ----------

await test("UsageBuffer: fetches and file operations go to the company DO as one report per company within seconds; a failed send is tried again with the same id, then dropped", async () => {
  const sent: any[] = [];
  const tried: string[] = [];
  let down = 0;
  const sink = (companyId: string) => ({
    appEdgeReport: async (r: any) => {
      tried.push(r.retryId);
      if (down-- > 0) throw new Error("DO unreachable");
      sent.push({ companyId, ...JSON.parse(JSON.stringify(r)) });
      return {};
    }
  });
  const b = new UsageBuffer({ flushMs: 5, flushAt: 1000, retryMs: [1, 1] });
  const waits: Promise<unknown>[] = [];
  for (let i = 0; i < 3; i++) b.add(sink, "c1", "shop", "fetches", 1, (p) => waits.push(p));
  b.add(sink, "c1", "shop", "r2_class_b", 2, (p) => waits.push(p));
  b.add(sink, "c2", "blog", "r2_class_a", 1, (p) => waits.push(p));
  b.add(sink, "", "shop", "fetches", 1);
  await Promise.all(waits);
  assert.equal(sent.length, 2, "one report per company");
  const c1 = sent.find((r) => r.companyId === "c1");
  assert.deepEqual(c1.usage, [{ app: "shop", env: "production", m: { fetches: 3, r2_class_b: 2 } }]);
  assert.match(c1.retryId, /^[0-9a-f]{16}$/);
  tried.length = 0;
  down = 2;
  b.add(sink, "c1", "shop", "fetches", 5);
  await b.flush(sink);
  assert.deepEqual([sent.length, tried.length, new Set(tried).size], [3, 3, 1], "the third try arrives, with the id of the first");
  assert.equal(sent.at(-1).usage[0].m.fetches, 5);
  down = 3;
  b.add(sink, "c1", "shop", "fetches", 5);
  await b.flush(sink);
  down = 0;
  await b.flush(sink);
  assert.equal(sent.length, 3, "dropped after three");
  // Not again when the object is overloaded (the flag, or workerd's text)
  for (const e of [Object.assign(new Error("busy"), { overloaded: true }), new Error("Durable Object is overloaded. Too many requests queued.")]) {
    let calls = 0;
    const to = () => ({
      appEdgeReport: async () => {
        calls++;
        throw e;
      }
    });
    await assert.rejects(sendReport(to, {}, [1, 1]), e);
    assert.equal(calls, 1);
  }
  // A database that is (asked while the report was handled) is another matter
  let d1 = 0;
  await sendReport(() => ({ appEdgeReport: async () => (d1++ ? {} : Promise.reject(new Error("D1_ERROR: D1 DB is overloaded."))) }), {}, [1]);
  assert.equal(d1, 2);
  // At flushAt items it goes at once
  const quick = new UsageBuffer({ flushMs: 60_000, flushAt: 3 });
  const w2: Promise<unknown>[] = [];
  for (let i = 0; i < 3; i++) quick.add(sink, "c1", "shop", "r2_class_a", 1, (p) => w2.push(p));
  await Promise.all(w2);
  assert.equal(sent.at(-1).usage[0].m.r2_class_a, 3);
});

await test("WritePace: the first reports of a quiet company are written at once; a busy one's wait, also at the start of the next window; quiet again, at once", () => {
  const p = new WritePace();
  const t0 = 1e12;
  for (let i = 0; i < REPORTS; i++) assert.equal(p.wait(t0 + i), false);
  assert.equal(p.wait(t0 + 10), true);
  assert.equal(p.wait(t0 + WINDOW_MS), true, "still busy");
  assert.equal(p.wait(t0 + 2 * WINDOW_MS), false, "one report in the last window: quiet");
  const slow = new WritePace();
  for (let i = 0; i < 50; i++) assert.equal(slow.wait(t0 + i * 10_000), false, "one every 10 s never waits");
});

await test("a busy company's usage waits in memory: it counts for the budget, the report and the days at once, and is written once, with its reports' ids; a restart loses only what waited; an AppHost's report is written before it is answered", async () => {
  const c = fakeCompany();
  try {
    const month = monthOf(Date.now());
    const day = new Date().toISOString().slice(0, 10);
    const stored = () => Number((c.db.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM usage_month WHERE metric = 'fetches'").get() as any).n);
    const counted = (u: CompanyUsage) => u.rows(month).filter((r) => r.metric === "fetches").reduce((n, r) => n + r.amount, 0);
    const report = (retryId: string, fetches = 1) => ({ requests: 1, logs: [], errors: [], hits: [], usage: [{ app: "", env: "production", m: { fetches } }], retryId }) as any;
    for (let i = 0; i < REPORTS; i++) await c.apps.edgeReport(report(`q${i}`));
    assert.equal(stored(), REPORTS, "quiet: written at once");
    for (let i = 0; i < 10; i++) await c.apps.edgeReport(report(`b${i}`));
    assert.equal(stored(), REPORTS, "busy: waits");
    assert.equal(counted(c.apps.usage), REPORTS + 10);
    assert.equal(c.apps.usage.dayRow(day).fetches, REPORTS + 10);
    // A report tried again, its first try written or still waiting
    await c.apps.edgeReport(report("q0"));
    await c.apps.edgeReport(report("b0"));
    assert.equal(counted(c.apps.usage), REPORTS + 10, "counted once");
    // An AppHost sends its report until it is heard: never only in memory
    await c.apps.edgeReport({ ...report(""), retryId: undefined, id: "host-1", usage: [{ app: "", env: "production", m: { fetches: 100 } }] });
    assert.ok(stored() >= REPORTS + 100);
    c.apps.writeHeld();
    c.apps.writeHeld();
    assert.equal(stored(), REPORTS + 110, "written once");
    // Restart: what was written stays, with the ids; what waited is gone
    for (let i = 0; i < 3; i++) await c.apps.edgeReport(report(`l${i}`));
    const again = new (c.apps.constructor as any)((c.apps as any).o) as typeof c.apps;
    assert.equal(counted(again.usage), REPORTS + 110);
    await again.edgeReport(report("b9"));
    assert.equal(counted(again.usage), REPORTS + 110, "its id was kept");
    await again.edgeReport(report("l0"));
    assert.equal(counted(again.usage), REPORTS + 111, "lost before, so this try counts");
    (c.apps as any).usage.dropHeld();
  } finally {
    c.cleanup();
  }
});

await test("a deleted company: what waited is dropped, and nothing makes its tables again", async () => {
  const c = fakeCompany();
  try {
    for (let i = 0; i < REPORTS + 3; i++) await c.apps.edgeReport({ requests: 1, logs: [], errors: [], hits: [], usage: [{ app: "", env: "production", m: { fetches: 1 } }], retryId: `d${i}` } as any);
    c.apps.destroyAll();
    for (const t of c.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as any[]) c.db.exec(`DROP TABLE "${t.name}"`);
    c.apps.writeHeld();
    assert.deepEqual(c.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'usage_%'").all(), []);
  } finally {
    c.cleanup();
  }
});

await test("usage that waits stops the apps at the budget like written usage; a cent of it is written at once", async () => {
  const c = fakeCompany();
  try {
    c.apps.usage.setCap(2);
    const rows = (n: number) => ({ requests: 1, logs: [], errors: [], hits: [], usage: [{ app: "", env: "production", m: { rows_written: n } }], retryId: reportId() }) as any;
    for (let i = 0; i <= REPORTS; i++) await c.apps.edgeReport(rows(1));
    const stored = () => Number((c.db.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM usage_month WHERE metric = 'rows_written'").get() as any).n);
    const was = stored();
    await c.apps.edgeReport(rows(100));
    assert.equal(stored(), was, "a little waits");
    await c.apps.edgeReport(rows(20_000));
    assert.equal(stored(), was + 1 + 20_100, "more than a cent doesn't");
    const a = await c.apps.edgeReport(rows(2.5e6));
    assert.ok(a.budget, "the answer stops the edge");
  } finally {
    c.cleanup();
  }
});

await test("stored data's amounts: the same as before at every look, written when the size changes or after an hour, and worked out again after a restart", async () => {
  const db = new DatabaseSync(":memory:");
  let writes = 0;
  const inner = sqlShim(db) as any;
  const sql = { ...inner, exec: (q: string, ...b: unknown[]) => (/^\s*(INSERT|UPDATE|DELETE)/i.test(q) && writes++, inner.exec(q, ...b)) };
  const t0 = Date.UTC(2026, 11, 12, 23, 30); // the hour goes over midnight
  const of = (u: CompanyUsage) => u.rows("2026-12").filter((r) => r.metric === "storage_byte_ms").reduce((n, r) => n + r.amount, 0);
  const u = new CompanyUsage(sql);
  u.noteStorage("sqlite", "shop", 1000, t0);
  writes = 0;
  for (let s = 1; s < 3600; s += 60) {
    u.integrate(t0 + s * 1000);
    near(of(u), 1000 * s * 1000, `${s} s`);
  }
  assert.equal(writes, 0, "looked at every minute for an hour");
  near(Number(u.dayRow("2026-12-12").storage_byte_ms), 1000 * 1800_000, "the day before midnight");
  near(Number(u.dayRow("2026-12-13").storage_byte_ms), 1000 * (3541 - 1800) * 1000, "the day after");
  const again = new CompanyUsage(sql);
  again.integrate(t0 + 3550_000);
  near(of(again), 1000 * 3550_000, "after a restart");
  again.integrate(t0 + 3600_000);
  assert.ok(writes > 0, "an hour: written");
  near(of(again), 1000 * 3600_000, "and not twice");
  again.noteStorage("sqlite", "shop", 5000, t0 + 3660_000);
  again.integrate(t0 + 3670_000);
  near(of(again), 1000 * 3660_000 + 5000 * 10_000, "another size from its moment on");
});

await test("file operations: the overshoot is bounded (100 per request or object-second in the wrapper, the daily file limits, reaching the budget within seconds)", () => {
  // The company's daily file limits (files.ts) bound what R2 operations can
  // cost a day, whatever the budget: lists count as Class A
  const day = FILE_DAILY_OPS.paid.write * USAGE_PRICES.r2_class_a + FILE_DAILY_OPS.paid.read * USAGE_PRICES.r2_class_a;
  assert.ok(day < 0.25, `at most $${day.toFixed(4)} a day`);
  assert.equal(FILE_OPS_PER_REQUEST, 100);
  // Outgoing fetches: no fee per subrequest, about 1 ms of CPU each. A loop
  // at the limit every day of a month stays a few dollars
  assert.ok(APP_DAILY_FETCHES.paid * USAGE_PRICES.fetches <= 0.1 + 1e-9);
});

await test("mirrorUsage: the DO's numbers written as they are (a repeat writes the same), files' size as storage, the month's cost and budget", async () => {
  const { d1, db, rows } = fakeD1();
  const u = usage();
  const now = at("2026-12-10T10:00:00Z");
  u.add("shop", { requests: 1e6, rows_written: 2e6, fetches: 1000 }, now);
  // The company's files: in its object's index (file-index.ts)
  const files = fileObjects(d1);
  files.rows("c1").set({ key: "c1/a", size: 1e9, ver: "v", updated_at: "x" });
  await mirrorUsage(d1, "c1", u, "paid", now, false, {}, files.ns);
  await mirrorUsage(d1, "c1", u, "paid", now, false, {}, files.ns);
  const byKey = Object.fromEntries(rows().map((r) => [r.app + ":" + r.metric, r.amount]));
  assert.equal(byKey["shop:requests"], 1e6, "set, not added (twice the same)");
  assert.equal(byKey["shop:rows_written"], 2e6);
  assert.equal(byKey["shop:fetches"], 1000);
  near(byKey[":cost_usd"], 0.3 + 2 + 1000 * USAGE_PRICES.fetches, "the month's cost");
  assert.equal(byKey[":cap_usd"], 10);
  // An hour later the file storage has grown by an hour of 1 GB
  await mirrorUsage(d1, "c1", u, "paid", now + 3600_000, false, {}, files.ns);
  near(u.rows("2026-12").find((r) => r.metric === "r2_byte_ms")!.amount, 1e9 * 3600_000, "an hour of 1 GB in R2");
});

/** The month, then its days (apps.ts mirrorUsageNow: usage-days.ts behind late()) */
const mirrorBoth = async (d1: D1Database, u: CompanyUsage, now: number, enforce = false) => {
  await mirrorUsage(d1, "c1", u, "paid", now);
  return mirrorDays(d1, "c1", u, enforce, now);
};

await test("mirrorDays: each day of the month to company_usage_day, its cost as usageCost of that day and its items; only days that changed are written again", async () => {
  const { d1, db } = fakeD1();
  const u = usage();
  u.add("shop", { requests: 1e6, rows_written: 2e6 }, at("2026-12-08T10:00:00Z"));
  u.add("blog", { rows_written: 7.2e5, requests: 2.6e5 }, at("2026-12-09T23:30:00Z"));
  u.add("", { emails: 30 }, at("2026-12-10T08:00:00Z"));
  const now = at("2026-12-10T10:00:00Z");
  await mirrorBoth(d1, u, now);
  const days = () => (db.prepare("SELECT day, cost_usd, items FROM company_usage_day WHERE company_id = 'c1' ORDER BY day").all() as any[]).map((r) => ({ day: r.day, usd: r.cost_usd, items: JSON.parse(r.items) }));
  const got = days();
  assert.deepEqual(got.map((d) => d.day), ["2026-12-08", "2026-12-09", "2026-12-10"]);
  near(got[0].usd, usageCost({ requests: 1e6, rows_written: 2e6 }).total, "the 8th");
  near(got[1].usd, usageCost({ rows_written: 7.2e5, requests: 2.6e5 }).total, "the 9th");
  near(got[1].items.rows_written, 0.72, "its items, USD per metric");
  near(got[1].items.requests, 2.6e5 * USAGE_PRICES.requests, "visits");
  near(got[2].usd, 0.03, "the 10th");
  // The days add up to the month's cost_usd (company_usage)
  const month = (db.prepare("SELECT amount FROM company_usage WHERE company_id = 'c1' AND month = '2026-12' AND metric = 'cost_usd'").get() as any).amount;
  near(got.reduce((a, d) => a + d.usd, 0), month, "the month");
  // Nothing changed: nothing written; today grows: only today
  let n = 0;
  const counting = { prepare: d1.prepare, batch: (list: any[]) => ((n += list.filter((s) => /company_usage_day/.test(s.q)).length), d1.batch(list)) } as unknown as D1Database;
  await mirrorBoth(counting, u, now);
  assert.equal(n, 0, "no day changed");
  u.add("shop", { requests: 10 }, at("2026-12-10T10:30:00Z"));
  await mirrorBoth(counting, u, now + 3600_000);
  assert.equal(n, 1, "today alone");
  near(days()[2].usd, 0.03 + 10 * USAGE_PRICES.requests, "today again");
  // Old rows go (70 days)
  db.prepare("INSERT INTO company_usage_day (company_id, day, cost_usd, items) VALUES ('c1', '2026-09-01', 1, '{}')").run();
  await pruneRetention(d1, now, ["company_usage_day"]);
  assert.equal(days()[0].day, "2026-12-08", "September's day pruned, December's kept");
});

await test("mirrorDays: with enforcement and Cloudflare's month higher, a day Cloudflare has complete counts its numbers (as status does); the days add up to what the budget counts", async () => {
  const { d1, db } = fakeD1();
  const u = usage();
  u.add("shop", { requests: 10 }, at("2026-12-01T10:00:00Z"));
  u.add("shop", { rows_written: 1e6 }, at("2026-12-02T10:00:00Z"));
  u.add("shop", { rows_written: 2e6 }, at("2026-12-03T10:00:00Z"));
  u.noteCloud([{ day: "2026-12-02", m: { rows_written: 3e6 } }]);
  const now = at("2026-12-03T12:00:00Z");
  const day2 = () => (db.prepare("SELECT cost_usd FROM company_usage_day WHERE day = '2026-12-02'").get() as any).cost_usd;
  await mirrorBoth(d1, u, now);
  near(day2(), 1, "not enforced: ours");
  await mirrorBoth(d1, u, now, true);
  near(day2(), 3, "enforced: Cloudflare's");
  const all = (db.prepare("SELECT SUM(cost_usd) AS n FROM company_usage_day").get() as any).n;
  near(all, u.status("paid", now, false, true).cost - u.status("paid", now, false, true).markup, "what the budget counts, before the mark-up");
});

await test("mirrorDays: with Cloudflare's numbers counting, a day only Cloudflare has (none of ours) is a day too, so the days still add up to the budget", async () => {
  const { d1, db } = fakeD1();
  const u = usage();
  u.add("shop", { requests: 10 }, at("2026-12-01T10:00:00Z"));
  u.add("shop", { rows_written: 1e6 }, at("2026-12-03T10:00:00Z"));
  // The 2nd: nothing counted by us, 2M rows written by Cloudflare
  assert.equal(u.noteCloud([{ day: "2026-12-02", m: { rows_written: 2e6 } }]), 1);
  const now = at("2026-12-03T12:00:00Z");
  await mirrorBoth(d1, u, now, true);
  const rowsOf = (db.prepare("SELECT day, cost_usd FROM company_usage_day ORDER BY day").all() as any[]).map((r) => [r.day, r.cost_usd]);
  assert.deepEqual(rowsOf.map((r) => r[0]), ["2026-12-01", "2026-12-02", "2026-12-03"]);
  near(rowsOf[1][1], 2, "the 2nd by Cloudflare");
  const s = u.status("paid", now, false, true);
  near(rowsOf.reduce((a, r) => a + r[1], 0), s.cost - s.markup, "what the budget counts");
});

await test("mirrorDays: a day written before that costs nothing now is deleted (no stale day); last month's days are left to the prune", async () => {
  const { d1, db } = fakeD1();
  const u = usage();
  u.add("shop", { requests: 10 }, at("2026-12-01T10:00:00Z"));
  u.add("shop", { rows_written: 1e6 }, at("2026-12-03T10:00:00Z"));
  u.noteCloud([{ day: "2026-12-02", m: { rows_written: 2e6 } }]);
  const now = at("2026-12-03T12:00:00Z");
  const dayList = () => (db.prepare("SELECT day FROM company_usage_day ORDER BY day").all() as any[]).map((r) => r.day);
  await mirrorBoth(d1, u, now, true);
  assert.deepEqual(dayList(), ["2026-12-01", "2026-12-02", "2026-12-03"], "the 2nd by Cloudflare");
  // Cloudflare's numbers no longer count: the 2nd costs nothing now
  await mirrorBoth(d1, u, now + 60_000, false);
  assert.deepEqual(dayList(), ["2026-12-01", "2026-12-03"], "the 2nd deleted");
  assert.equal(await mirrorDays(d1, "c1", u, false, now + 120_000), 0, "then nothing to write or delete");
  // A month later (past its first two days): December's days stay for the prune
  await mirrorDays(d1, "c1", u, false, at("2027-01-05T10:00:00Z"));
  assert.deepEqual(dayList(), ["2026-12-01", "2026-12-03"], "an earlier month's days not deleted");
});

await test("mirrorDays: without the day table (migration 0195 not applied yet) it throws and notes nothing, so the days come once it is", async () => {
  const { d1, db } = fakeD1({ noDays: true });
  const u = usage();
  u.add("shop", { requests: 1e6 }, at("2026-12-08T10:00:00Z"));
  const now = at("2026-12-10T10:00:00Z");
  await assert.rejects(mirrorBoth(d1, u, now), /no such table/);
  db.exec(readFileSync(join(process.cwd(), "migrations/0195_company_usage_day.sql"), "utf8"));
  assert.equal(await mirrorDays(d1, "c1", u, false, now), 1, "the day, written now");
});

// ---------- Through CompanyApps ----------

await test("CompanyApps: 80% and 100% tell the owner once a month (onBudget), the records say reached, alarms wait; a raise (admin API) lifts it at once", async () => {
  const c = fakeCompany();
  try {
    const told: string[] = [];
    (c.apps as any).o.onBudget = (kind: string, s: any) => told.push(`${kind} ${Math.round(s.ratio * 100)}%`);
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    c.apps.usage.setCap(5);
    c.apps.usage.add("shop", { rows_written: 4.15e6 }); // $4.15 of $5
    await c.apps.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "shop", env: "production", m: { requests: 1 } }], id: "a" });
    assert.deepEqual(told, ["warn 83%"]);
    await c.apps.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "shop", env: "production", m: { requests: 1 } }], id: "b" });
    assert.deepEqual(told, ["warn 83%"], "once a month");
    const answer = await c.apps.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "shop", env: "production", m: { rows_written: 1e6 } }], id: "c" });
    assert.ok(answer.budget && Date.parse(answer.budget) > Date.now(), "the answer to the report that crossed it says reached, until when (within the second)");
    assert.deepEqual(told, ["warn 83%", "reached 103%"]);
    assert.match(String(((await c.apps.setBudget(100)) as any).error), /only be lowered/, "not above the default for now");
    assert.ok((await c.apps.record("shop", "production")).budget);
    const raised = await c.apps.setBudget(10);
    assert.ok(!("error" in raised));
    assert.equal((await c.apps.record("shop", "production")).budget, undefined, "lifted at once");
    // The AI sees it, and can't change it
    const tools = appTools(c.apps, () => "acme") as any;
    const report = await tools.appUsage.execute({});
    assert.equal(report.budget, "$10.00");
    assert.equal(report.apps[0].app, "shop");
    assert.match(report.uses[0].what, /rows written/);
    assert.ok(!Object.keys(tools).some((k) => /budget|cap/i.test(k)), "no tool sets the budget (owner only, on the dashboard)");
  } finally {
    c.cleanup();
  }
});

await test("without the account's allowance: $10 for a company with the paid limits, $1 for another; an answer kept from an old plan (\"plan\") is the allowance since it's gone", async () => {
  const u = usage();
  const now = at("2026-12-10T10:00:00Z");
  u.add("shop", { rows_written: 12e6 }, now); // $12
  const s = u.status("paid", now);
  assert.deepEqual([s.included, s.cap, s.reached, s.capMax], [10, 10, true, 10]);
  assert.equal(u.status("free", now).cap, 1);
  const { c, d, again } = accountCompany();
  try {
    c.apps.usage.noteKnown("allowance", "plan");
    d.down = true;
    const b = again();
    await b.usageStatus(true);
    assert.equal(b.usage.allowanceMode, true);
  } finally {
    c.cleanup();
  }
});

/** A company whose D1 reads about its account fail while `down`; `again()`: its company DO restarted. */
function accountCompany() {
  const c = fakeCompany();
  const d = { down: false, told: [] as string[], reads: 0 };
  const o = (c.apps as any).o;
  const fails = <T>(v: T) => async () => {
    d.reads++;
    if (d.down) throw new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    return v;
  };
  o.isPaid = fails(true);
  o.allowanceMode = fails(false);
  o.onBudget = (kind: string, s: any) => d.told.push(`${kind} of $${s.included}`);
  const again = () => new (c.apps.constructor as any)(o) as typeof c.apps;
  return { c, d, again };
}

await test("a failed read of the owner's account never lowers the budget, mails or stops: the last answer stays, also after a restart; asked again soon", async () => {
  const { c, d, again } = accountCompany();
  const realNow = Date.now;
  try {
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    c.apps.usage.add("shop", { rows_written: 1.79e6 }); // $1.79: over the free $1, far within $10
    assert.equal((await c.apps.usageStatus(true)).cap, 10);
    d.down = true;
    // The DO restarts while D1 fails (a card said "of the $1.00", and the apps stopped)
    const b = again();
    const s = await b.usageStatus(true);
    assert.deepEqual([s.included, s.cap, s.reached, s.warn], [10, 10, false, false]);
    assert.equal(await b.tier(), "paid");
    const rec = await b.record("shop", "production");
    assert.ok(rec.version?.loaderId && !rec.budget, "its apps run on");
    // The same instance, its answer gone stale while D1 fails: kept, and asked again after 30 seconds, not 5 minutes
    Date.now = () => realNow() + 6 * 60_000;
    assert.equal(await b.tier(), "paid");
    const before = d.reads;
    await b.tier();
    assert.equal(d.reads, before, "not asked on every request");
    d.down = false;
    (c.apps as any).o.isPaid = async () => (d.reads++, false);
    Date.now = () => realNow() + 6 * 60_000 + 31_000;
    assert.equal(await b.tier(), "free", "a real no counts as soon as D1 says it");
    assert.deepEqual(d.told, []);
    assert.equal(b.usage.stopState().stops, 0);
  } finally {
    Date.now = realNow;
    c.cleanup();
  }
});

await test("an account D1 never answered about: nothing is decided (no mail, no stop, no flags), worker apps answer an error instead of the paywall; then as D1 says", async () => {
  const { c, d, again } = accountCompany();
  try {
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    c.sql.exec("DELETE FROM usage_setting WHERE k LIKE 'known:%' OR k LIKE 'wallet:%'");
    c.apps.usage.add("shop", { rows_written: 60e6 }); // $60: over any plan
    d.down = true;
    const b = again();
    const s = await b.usageStatus(true);
    assert.deepEqual([s.unsure, s.reached, s.warn, s.stop], [true, false, false, null]);
    assert.deepEqual(d.told, []);
    assert.equal(b.usage.storageValue("storage_full"), "");
    await assert.rejects(() => b.record("shop", "production"), /couldn't be read/);
    // A company from before "tier" was kept: its wallet noted an included amount this month, so it was paid
    b.usage.setWalletValue(`included:${monthOf(Date.now())}`, "10");
    assert.equal(await again().tier(), "paid");
    // D1 back: the real stop
    d.down = false;
    const real = await again().usageStatus(true);
    assert.deepEqual([real.unsure, real.reached, real.included], [undefined, true, 10]);
    assert.deepEqual(d.told, ["warn of $10", "reached of $10"]);
    // ... which a failing D1 doesn't lift either
    d.down = true;
    c.sql.exec("DELETE FROM usage_setting WHERE k LIKE 'known:%' OR k LIKE 'wallet:%'");
    assert.equal((await again().usageStatus(true)).reached, true);
  } finally {
    c.cleanup();
  }
});

await test("the mirror to D1: not again because the company's DO restarted; after a failure in a minute, not five", async () => {
  const { c, again } = accountCompany();
  const realNow = Date.now;
  const o = (c.apps as any).o;
  let reads = 0;
  let fails = false;
  const stmt: any = { bind: () => stmt, first: async () => null, all: async () => ({ results: [] }), run: async () => ({}) };
  // (the mirror's writes: one batch per month)
  o.env = { ...o.env, DB: { prepare: () => stmt, batch: async () => { reads++; if (fails) throw new Error("D1 DB is overloaded"); return []; } } };
  try {
    await again().mirrorUsageNow();
    assert.ok(reads > 0);
    const first = reads;
    await again().mirrorUsageNow();
    assert.equal(reads, first, "a new instance, the same 5 minutes");
    fails = true;
    Date.now = () => realNow() + 5 * 60_000 + 1000;
    await again().mirrorUsageNow();
    const second = reads;
    assert.ok(second > first);
    Date.now = () => realNow() + 6 * 60_000 + 2000;
    await again().mirrorUsageNow();
    assert.ok(reads > second, "a minute after the failure");
  } finally {
    Date.now = realNow;
    c.cleanup();
  }
});

await test("the mirror (CompanyApps.mirrorUsageNow): the month, then its days through late() (usage-days.ts), to company_usage_day", async () => {
  const { c, again } = accountCompany();
  const o = (c.apps as any).o;
  const { d1, db } = fakeD1();
  // The usage tables on SQLite, every other read answers nothing
  const none: any = { bind: () => none, first: async () => null, all: async () => ({ results: [] }), run: async () => ({}), q: "", args: [] };
  o.env = { ...o.env, DB: { prepare: (q: string) => (/company_usage/.test(q) ? d1.prepare(q) : none), batch: (list: any[]) => d1.batch(list.filter((x) => x.q)) } };
  try {
    c.apps.usage.add("shop", { rows_written: 5e5 });
    await again().mirrorUsageNow();
    const row = db.prepare("SELECT day, cost_usd, items FROM company_usage_day").get() as any;
    assert.ok(row, "a day written");
    assert.equal(row.day, new Date().toISOString().slice(0, 10));
    near(row.cost_usd, 0.5, "today's rows written");
    assert.deepEqual(JSON.parse(row.items), { rows_written: 0.5 });
  } finally {
    c.cleanup();
  }
});

await test("two budget checks at once on a new instance wait for the same read: no mail about the default amount", async () => {
  const { c, d, again } = accountCompany();
  try {
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    c.apps.usage.add("shop", { rows_written: 4e6 }); // over a free company's $1, 40% of its $10
    c.sql.exec("DELETE FROM usage_setting WHERE k LIKE 'known:%' OR k LIKE 'wallet:%'");
    (c.apps as any).o.isPaid = () => new Promise((r) => setTimeout(() => r(true), 20));
    const b = again();
    const both = await Promise.all([b.usageStatus(true), b.usageStatus(true)]);
    assert.deepEqual(both.map((s) => [s.included, s.warn]), [[10, false], [10, false]]);
    assert.deepEqual(d.told, []);
  } finally {
    c.cleanup();
  }
});

await test("the budget's email: no \"plan\"; the account's free $2 for all companies, else the included amount", () => {
  const u = usage();
  const now = at("2026-12-10T10:00:00Z");
  u.add("shop", { rows_written: 1.79e6 }, now);
  const texts = [budgetAlertText("warn", u.status("free", now)), budgetAlertText("reached", u.status("free", now))];
  assert.equal(texts[0].title, "Your apps used 179% of this month's included amount");
  assert.match(texts[0].line, /^Your apps cost \$1\.79 so far this month, of the \$1\.00 included\./);
  assert.match(texts[1].line, /^Your apps cost \$1\.79 this month\. Used up: the \$1\.00 included\./);
  u.allowanceMode = true;
  u.addAllowance("2026-12", 0.4);
  u.noteAllowanceEmpty("2026-12");
  const w = { held: 0, cap: 50, allowed: true, frozen: false, empty: true };
  texts.push(budgetAlertText("warn", u.status("paid", now, true, false, w)), budgetAlertText("reached", u.status("paid", now, true, false, w)));
  assert.equal(texts[2].title, "This month's free usage is used up");
  assert.match(texts[2].line, /^Your account's \$2\.00 of free usage a month \(all your companies together\) is used up\. From here your prepaid wallet pays, up to each company's monthly limit;/);
  assert.doesNotMatch(texts[2].line, /Your apps cost|Most of it/, "the account's, not one company's numbers");
  assert.match(texts[3].line, /Used up: your account's \$2\.00 of free usage a month \(all your companies together\), and your wallet has no credit left\./);
  const ours = budgetAlertText("reached", { ...u.status("paid", now, true, false, w), stop: "unchecked" });
  assert.equal(ours.title, "Your apps are paused: a fault on our side");
  assert.match(ours.line, /and your wallet couldn't be charged: a fault on our side\./);
  assert.match(ours.next, /^You don't have to do anything/);
  texts.push(ours);
  // Wallet spending paused (the daily check behind): our fault leads, not
  // the free $2, and the credit isn't touched (24 Dec 2026)
  const paused = budgetAlertText("reached", { ...u.status("paid", now, true, false, { ...w, empty: false }), stop: "paused" });
  assert.equal(paused.title, "Your apps are paused: a fault on our side");
  assert.match(paused.line, /^Your apps are paused for now: OpenPolsia's daily check of app usage is behind, and until it runs again no wallet pays for usage \(your credit isn't touched\)\./);
  assert.doesNotMatch(paused.line, /free usage|isn't running|Cloudflare's own measurement/);
  assert.match(paused.next, /^You don't have to do anything/);
  // One email for all the account's companies: no one company's numbers
  const acct = budgetAlertText("reached", { ...u.status("paid", now, true, false, { ...w, empty: false }), stop: "paused" }, { account: true });
  assert.match(acct.line, /^Apps in your companies that need more than their free usage are paused for now/);
  const acctEmpty = budgetAlertText("reached", u.status("paid", now, true, false, w), { account: true });
  assert.equal(acctEmpty.title, "Your apps are paused: your wallet is empty");
  assert.match(acctEmpty.line, /^Used up: your account's \$2\.00 of free usage a month \(all your companies together\), and your wallet has no credit left\./);
  for (const t of [acct, acctEmpty]) assert.doesNotMatch(t.line, /Your apps cost|Most of it|\$1\.79/, "the account's, not one company's numbers");
  texts.push(paused, acct, acctEmpty);
  for (const t of texts) assert.doesNotMatch(Object.values(t).join(" "), /\bplan\b|undefined|NaN/i);
});

await test("limits by plan: paid companies have no daily visit cap, 5,000,000 fetches a day, 1 s CPU and 1,000 fetches per request, 10 MB per app; free ones keep theirs (small worker apps)", async () => {
  assert.equal(APP_DAILY_REQUESTS.paid, Number.POSITIVE_INFINITY);
  // Free (no card, 16 Dec 2026): small worker apps, 5,000 code-running requests a day, 100 ms CPU, no outgoing requests
  assert.equal(APP_DAILY_REQUESTS.free, 5_000);
  assert.equal(APP_FREE_CPU_MS, 100);
  // The stop's words: the free limit only without a card, never for a paid app's own low cpu_ms (review of #704)
  assert.match(stoppedText("cpu", { cpuMs: APP_FREE_CPU_MS, free: true }), /100 ms of CPU time\. That is the limit without a saved card/);
  assert.doesNotMatch(stoppedText("cpu", { cpuMs: 50 }), /without a saved card/);
  assert.equal(APP_DAILY_FETCHES.paid, 5_000_000);
  assert.equal(APP_DAILY_FETCHES.free, 200);
  assert.deepEqual({ ...APP_LIMITS }, { cpuMs: 1_000, subRequests: 1_000 });
  assert.equal(MAX_APP_BYTES, 2 * 1024 * 1024);
  assert.equal(MAX_APP_BYTES_PAID, 10 * 1024 * 1024);
  const big = "x".repeat(1_500_000);
  for (const paid of [true, false]) {
    const c = fakeCompany({ paid });
    try {
      c.write("apps/big/index.html", "<h1>big</h1>");
      c.write("apps/big/a.txt", big);
      c.write("apps/big/b.txt", big);
      const out = await c.apps.deploy({ name: "big" }, "acme");
      if (paid) assert.equal(out.error, undefined, String(out.error));
      else assert.match(String(out.error), /2 MB|over/i);
    } finally {
      c.cleanup();
    }
  }
});

await test("CPU: an app waiting on I/O is charged at most CPU_CHARGE_MAX_MS per request, not its wall time; scripts wait while the budget is reached", async () => {
  const c = fakeCompany();
  try {
    c.write("apps/slow/index.js", "export default { async fetch() { await new Promise((r) => setTimeout(r, 200)); return new Response('done') } }");
    c.write("apps/slow/scripts/fix.sql", "SELECT 1;");
    assert.ok(!(await c.apps.deploy({ name: "slow", goLive: true }, "acme")).error);
    const res = await c.apps.serve("slow", "production", new Request("https://slow--acme.openpolsia.app/"));
    assert.equal(await res.response.text(), "done");
    const month = new Date().toISOString().slice(0, 7);
    const cpu = c.apps.usage.rows(month).find((r) => r.app === "slow" && r.metric === "cpu_ms")!.amount;
    assert.equal(cpu, CPU_CHARGE_MAX_MS, "200 ms of waiting, charged 50 ms");
    c.apps.usage.setCap(1);
    c.apps.usage.add("slow", { rows_written: 2e6 });
    await c.apps.usageStatus(true);
    const out = await c.apps.runScript({ app: "slow", script: "scripts/fix.sql", env: "preview" }, "chat");
    assert.match(String(out.error), /monthly budget for apps is reached/);
  } finally {
    c.cleanup();
  }
});

await test("real CPU: stateless sandboxes get the AppTail as their tail; its traces charge their cpuTime (facets' left out) to the company and app in props", async () => {
  // The tail goes into the WorkerCode only for stateless sandboxes
  const exports = { AppGateway: () => ({}) as any, AppTail: (o: any) => ({ tail: o.props }) as any };
  const p = { companyId: "c1", app: "shop", env: "production" as const, tier: "paid" as const };
  const b = sandboxBindings(exports, false, p, undefined, { tail: true });
  assert.deepEqual(b.tails, [{ tail: { companyId: "c1", app: "shop", env: "production" } }]);
  assert.equal(withBindings({ compatibilityDate: "x", mainModule: "m.js", modules: {}, env: {} }, b).tails?.length, 1);
  assert.equal(sandboxBindings(exports, false, p).tails, undefined, "not for objects' facets");
  assert.equal(tracedCpu(exports), true);
  assert.equal(tracedCpu({}), false);
  assert.deepEqual(cpuOfTraces([{ cpuTime: 895 }, { cpuTime: 0 }, { cpuTime: 700, durableObjectId: "abc" }, null]), { cpuMs: 895, invocations: 2 });
  // Through the buffer to the company DO
  const c = fakeCompany();
  try {
    usageBuffer.add(() => ({ appEdgeReport: (r: any) => c.apps.edgeReport(r) }) as any, "c1", "shop", "cpu_ms", 895);
    await usageBuffer.flush(() => ({ appEdgeReport: (r: any) => c.apps.edgeReport(r) }) as any);
    const month = new Date().toISOString().slice(0, 7);
    assert.equal(c.apps.usage.rows(month).find((r) => r.app === "shop" && r.metric === "cpu_ms")!.amount, 895);
  } finally {
    c.cleanup();
  }
});

await test("busy objects: at most busyObjectsMax of a company's objects at once (counted in the company DO, outside the sandbox); each place lasts a few seconds and is renewed", () => {
  const c = fakeCompany();
  try {
    c.apps.busyObjectsMax = 2;
    const t0 = Date.now();
    assert.ok("ok" in c.apps.objectLease("a", "production", "Room", "r1", t0));
    assert.ok("ok" in c.apps.objectLease("a", "production", "Room", "r2", t0));
    assert.ok("ok" in c.apps.objectLease("a", "production", "Room", "r1", t0 + 1000), "renewing your own place");
    const refused = c.apps.objectLease("a", "production", "Room", "r3", t0 + 1000);
    assert.match(String((refused as any).error), /2 Durable Objects busy at once/);
    assert.ok("ok" in c.apps.objectLease("a", "production", "Room", "r3", t0 + 5500), "r2's place ran out");
    // Alarms that find no place come back one after another, as fast as
    // places come free (2 in 5 seconds here), not all a minute later
    const turns = Array.from({ length: 1000 }, (_, i) => (c.apps.objectLease("a", "production", "Room", "a" + i, t0 + 5500, true) as any).retryMs);
    assert.equal(turns[0], 60_000);
    assert.equal(turns[999], 60_000 + 999 * 2500);
    assert.equal((c.apps.objectLease("a", "production", "Room", "v", t0 + 5500) as any).retryMs, undefined, "a visitor takes no turn");
  } finally {
    c.cleanup();
  }
});

// ---------- The usage mark-up (USAGE_MARKUP_FROM): cost + 10% above the included amount ----------

await test("usage mark-up: USAGE_MARKUP_FROM unset, empty or not a time = never; a time inside a month starts it with the next month", () => {
  assert.equal(USAGE_MARKUP_BPS, 1000, "cost + 10%, as every resold service");
  assert.equal(usageMarkupStart({}), Infinity);
  assert.equal(usageMarkupStart({ USAGE_MARKUP_FROM: "" }), Infinity);
  assert.equal(usageMarkupStart({ USAGE_MARKUP_FROM: "  " }), Infinity);
  assert.equal(usageMarkupStart({ USAGE_MARKUP_FROM: "next month" }), Infinity);
  assert.equal(usageMarkupStart({ USAGE_MARKUP_FROM: "2027-01-01T00:00:00Z" }), at("2027-01-01T00:00:00Z"));
  assert.equal(usageMarkupStart({ USAGE_MARKUP_FROM: "2026-12-15T10:00:00Z" }), at("2027-01-01T00:00:00Z"), "never before the time founders were told");
  assert.equal(usageMarkupOn({ USAGE_MARKUP_FROM: "2027-01-01T00:00:00Z" }, at("2026-12-31T23:59:59Z")), false);
  assert.equal(usageMarkupOn({ USAGE_MARKUP_FROM: "2027-01-01T00:00:00Z" }, at("2027-01-01T00:00:00Z")), true);
  assert.equal(usageMarkupOn({}, at("2099-01-01T00:00:00Z")), false);
});

await test("usage mark-up: 10% of the part above the included amount, rounded to the micro-dollar; nothing within it; calls (their own 10%) never twice", () => {
  const c = (m: Record<string, number>) => usageCost(m);
  assert.equal(markupOf(c({ rows_written: 16e6 }), 10, false), 0, "off");
  assert.equal(markupOf(c({ rows_written: 9e6 }), 10, true), 0, "within the included amount");
  assert.equal(markupOf(c({ rows_written: 10e6 }), 10, true), 0, "exactly the included amount");
  assert.equal(markupOf(c({ rows_written: 16e6 }), 10, true), 0.6, "$6 above: $0.60");
  // Rounded to the micro-dollar (the wallet's unit): $0.0000123 above
  assert.equal(markupOf(c({ requests: (10 + 0.0000123) / USAGE_PRICES.requests }), 10, true), 0.000001);
  assert.equal(markupOf(c({ rows_written: 10e6 + 7 }), 10, true), 0.000001, "$0.000007 above: 0.0000007 rounds to $0.000001");
  assert.equal(markupOf(c({ rows_written: 10e6 + 4 }), 10, true), 0, "$0.000004 above: 0.0000004 rounds to 0");
  // Calls only: their prices carry MEET_MARKUP_BPS, no second mark-up
  const calls = c({ meet_minutes: 10_000 }); // $22
  near(calls.total, 22, "10,000 minutes at $0.0022");
  assert.equal(markupOf(calls, 10, true), 0, "calls: no double mark-up");
  // Half calls, half the rest: the part above is marked up in proportion
  const mixed = c({ meet_minutes: 10_000, rows_written: 22e6 }); // $22 + $22
  assert.equal(markupOf(mixed, 10, true), 1.7, "$34 above, half of it without its own mark-up: 10% of $17");
  assert.equal(USAGE_PRICES.meet_minutes, 0.0022, "the call price itself unchanged");
});

await test("usage mark-up in the budget: unset or before the date, identical prices; from the month it starts, cost + 10% above the included amount (wallet, ratio, booking)", () => {
  const w = { held: 20, cap: 50, allowed: true, frozen: false, empty: false };
  const fill = (u: CompanyUsage, now: number) => {
    u.add("shop", { rows_written: 14e6 }, now); // $14
    u.add("blog", { requests: 1e6 }, now); // $0.30
    u.add("call", { meet_minutes: 1000 }, now); // $2.20
  };
  // Unset: as today
  const dec = at("2026-12-20T10:00:00Z");
  const jan = at("2027-01-20T10:00:00Z");
  for (const [name, from, now] of [
    ["unset", Infinity, jan],
    ["before the date", at("2027-01-01T00:00:00Z"), dec]
  ] as const) {
    const plain = usage();
    fill(plain, now);
    const u = usage();
    u.markupFrom = from;
    fill(u, now);
    const a = plain.status("paid", now, true, false, w);
    const b = u.status("paid", now, true, false, w);
    assert.equal(b.markup, 0, name);
    assert.equal(b.cost, a.cost, name);
    near(b.cost, 16.5, name);
    assert.deepEqual(b.wallet, a.wallet, name);
    assert.equal(b.ratio, a.ratio, name);
    assert.equal(u.costOf(monthOf(now), false, now, 10), plain.costOf(monthOf(now), false, now), name + ": booking");
  }
  // From the month it starts: $16.50 of which $2.20 calls; $6.50 above the
  // included $10, of it 14.30/16.50 without a mark-up of its own
  const u = usage();
  u.markupFrom = at("2027-01-01T00:00:00Z");
  fill(u, jan);
  const s = u.status("paid", jan, true, false, w);
  const want = Math.round(6.5 * (14.3 / 16.5) * 0.1 * 1e6) / 1e6;
  assert.equal(s.markup, want);
  near(s.markup, 0.563333, "about $0.56");
  near(s.cost, 16.5 + want, "the budget counts the mark-up");
  near(s.wallet!.used, 6.5 + want, "the wallet pays the part above the included amount, marked up");
  near(s.ratio, (16.5 + want) / 30, "of $10 included + $20 held");
  near(u.costOf("2027-01", false, jan, 10), 16.5 + want, "booking: the same cost");
  near(u.costOf("2027-01", false, jan), 16.5, "without an included amount: the cost itself (reports)");
  assert.equal(u.status("free", jan).markup, 0, "a free company stops at its included amount: no mark-up shown");
  // The month before the start keeps its price, also when booked later
  u.add("shop", { rows_written: 20e6 }, dec);
  near(u.costOf("2026-12", false, jan, 10), 20, "December: at cost");
  // Within the included amount nothing changes
  const small = usage();
  small.markupFrom = 0;
  small.add("shop", { rows_written: 9e6 }, jan);
  const t = small.status("paid", jan, true, false, w);
  assert.equal(t.markup, 0);
  near(t.cost, 9, "$9 of $10 included");
  assert.equal(t.warn, true);
  // The stop comes 10% sooner above the included amount: $10 + $5 held
  // allows $14.545... at cost
  const stop = usage();
  stop.markupFrom = 0;
  stop.add("shop", { rows_written: 14.5e6 }, jan);
  assert.equal(stop.status("paid", jan, true, false, { ...w, held: 5 }).reached, false, "$10 + $4.95 of $15");
  stop.add("shop", { rows_written: 0.1e6 }, jan);
  assert.equal(stop.status("paid", jan, true, false, { ...w, held: 5 }).reached, true, "$10 + $5.06 of $15");
});

await test("usage mark-up in the texts: /terms says + 10% only once the month USAGE_MARKUP_FROM starts has come; appUsage says it and shows the mark-up", async () => {
  const { renderPricePage } = await import("../src/platform/pages/price-pages");
  const page = (f: string) => readFileSync(join(process.cwd(), "public", f), "utf8");
  const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  for (const [env, on] of [
    [{}, false],
    [{ USAGE_MARKUP_FROM: "" }, false],
    [{ USAGE_MARKUP_FROM: "2099-01-01T00:00:00Z" }, false],
    [{ USAGE_MARKUP_FROM: "2020-01-01T00:00:00Z" }, true]
  ] as const) {
    const pricing = text(await renderPricePage("/pricing", page("pricing.html"), env as any));
    const terms = text(await renderPricePage("/terms", page("terms.html"), env as any));
    const what = JSON.stringify(env);
    // /pricing (pricing v3) says + 10% always
    assert.ok(pricing.includes("+ 10%"), what);
    assert.equal(terms.includes("charged at those prices plus 10%"), on, what);
    assert.ok(terms.includes("paid from prepaid credit you add to your account's wallet, up to the monthly cap you set per company"), what);
    for (const h of [pricing, terms]) assert.ok(!/if:(markup|atcost)/.test(h), what + ": no markers left");
  }
  // appUsage: the mark-up and the sentence only from the month it starts
  const c = fakeCompany({ paid: true });
  try {
    c.apps.usage.add("shop", { rows_written: 4e6 });
    let r = await c.apps.usageReport();
    assert.equal(r.markup, undefined);
    assert.doesNotMatch(String(r.note), /\+ 10%/);
    (c.workerEnv as any).USAGE_MARKUP_FROM = "2020-01-01T00:00:00Z";
    r = await c.apps.usageReport();
    assert.match(String(r.note), /Above the included amount, usage costs these prices \+ 10% \(markup; calls already include theirs\)/);
    assert.equal(r.markup, undefined, "$4 is within the included amount: no mark-up yet");
  } finally {
    c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
