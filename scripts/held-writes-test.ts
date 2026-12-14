// What a busy company's visits bring waits in memory for up to 30 s
// (src/platform/write-pace.ts): here the real CompanyDO with its real
// CompanyApps on Node's SQLite, with a clock of its own. That it is written
// in time, read before it is written, and kept when a write fails.
// Run: node scripts/check.mjs app-rows
import assert from "node:assert/strict";
import { mock } from "node:test";
import { fakeCompany, fakeStorage } from "./app-fakes";
import { CompanyDO } from "../src/platform/company-do";
import { analyticsSummary } from "../src/capabilities/analytics/analytics-summary";
import { APP_DAILY_REQUESTS } from "../src/capabilities/hosting/app-serve";
import { APP_LOG_LIMITS } from "../src/capabilities/hosting/app-logs";
import { CompanyUsage, monthOf, reportId, SENT_IDS_MAX } from "../src/platform/usage";
import { REPORTS, WINDOW_MS } from "../src/platform/write-pace";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<unknown>) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-12T10:00:00Z") });
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  } finally {
    mock.timers.reset();
  }
}
const realImmediate = setImmediate;
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise<void>((r) => realImmediate(r));
};
const tick = async (ms: number) => {
  mock.timers.tick(ms);
  await settle();
};

/** A company with the app "site", as its Durable Object. */
async function company(o: { paid?: boolean } = {}) {
  const f = fakeCompany();
  const st = fakeStorage() as any;
  // Statements that fail while this matches
  const fail: { on: RegExp | null } = { on: null };
  const exec = st.sql.exec.bind(st.sql);
  st.sql.exec = (q: string, ...b: unknown[]) => {
    if (fail.on?.test(q)) throw new Error("SQLITE_FULL: database or disk is full");
    // As a Durable Object's SQLite: a value of 2 MB at most
    for (const x of b) if (typeof x === "string" && x.length > 2_000_000) throw new Error("SQLITE_TOOBIG: string or blob too big");
    return exec(q, ...b);
  };
  const d: any = new (class extends (CompanyDO as any) {
    constructor() {
      super();
    }
  } as any)();
  const waits: Promise<unknown>[] = [];
  d.ctx = { storage: st, waitUntil: (p: Promise<unknown>) => void waits.push(Promise.resolve(p).catch(() => {})), id: { toString: () => "c1" }, exports: f.hosts.exports, facets: undefined };
  d.env = f.workerEnv;
  d.isTrialOrPaid = async () => o.paid !== false;
  d.planIncluded = async () => 50;
  d.allowanceMode = async () => ({ allowance: false, subscribed: false });
  d.notifySSE = () => {};
  await st.put({ companyId: "c1", companySlug: "acme", companyName: "Acme" });
  await d.ensureInit();
  st.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d1', 'apps/site/index.js', ?, ?)", "export default { async fetch() { return new Response('x'); } };", new Date().toISOString());
  if (o.paid !== false) assert.equal((await d.apps.deploy({ name: "site", goLive: true }, "acme")).error, undefined);
  let n = 0;
  const report = (extra: Record<string, unknown> = {}) => {
    const at = Date.now();
    const i = n++;
    return d.appEdgeReport({
      requests: 1,
      logs: [{ app: "site", env: "production", lines: [{ at, level: "request", text: `GET /p/${i} 200 1ms`, status: 200 }] }],
      errors: [],
      hits: [{ app: "site", env: "production", path: `/p/${i}`, status: 200, agent: "human", at, view: true, visitor: String(i).padStart(32, "0") }],
      usage: [{ app: "site", env: "production", m: { fetches: 1 } }],
      retryId: reportId(),
      ...extra
    });
  };
  const one = (q: string) => Number((st.db.prepare(q).get() as any).n);
  const stored = {
    usage: () => one("SELECT COALESCE(SUM(amount), 0) AS n FROM usage_month WHERE metric = 'fetches'"),
    visits: () => one("SELECT COALESCE(SUM(n), 0) AS n FROM mail_quota WHERE kind = 'app_request'"),
    lines: () => (one("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'app_log_chunk'") ? one("SELECT COALESCE(SUM(n), 0) AS n FROM app_log_chunk") : 0),
    views: () => (one("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'an_day'") ? one("SELECT COALESCE(SUM(views), 0) AS n FROM an_day") : 0)
  };
  const all = () => Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, v()]));
  const counted = () => (d.apps.usage as CompanyUsage).rows(monthOf(Date.now())).filter((r) => r.metric === "fetches").reduce((s, r) => s + r.amount, 0);
  /** Enough reports that the next ones wait */
  const busy = async () => {
    for (let i = 0; i < REPORTS; i++) await report();
    assert.deepEqual(all(), { usage: REPORTS, visits: REPORTS, lines: REPORTS, views: REPORTS }, "quiet: written at once");
  };
  return { d, st, f, fail, waits, report, all, stored, counted, busy, done: () => f.cleanup() };
}
const every = (n: number) => ({ usage: n, visits: n, lines: n, views: n });

await test("busy: what waits is written by its timers, 30 s after the first of it", async () => {
  const c = await company();
  await c.busy();
  for (let i = 0; i < 3; i++) await c.report();
  await tick(WINDOW_MS - 1);
  assert.deepEqual(c.all(), every(REPORTS));
  await tick(1);
  assert.deepEqual(c.all(), every(REPORTS + 3));
  // Each alone has its timer too: usage without visits or lines
  await c.report({ requests: 0, logs: [], hits: [] });
  assert.equal(c.stored.usage(), REPORTS + 3);
  await tick(WINDOW_MS);
  assert.equal(c.stored.usage(), REPORTS + 4);
  c.done();
});

await test("no timer when nothing waits: reports of the apps' own objects (written at once) don't keep the company's object awake", async () => {
  const c = await company();
  for (let i = 0; i < 4 * REPORTS; i++) await c.d.appEdgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "site", env: "production", m: { fetches: 1 } }], id: `host-${i}` });
  assert.equal(c.stored.usage(), 4 * REPORTS);
  assert.equal(c.d.apps.heldTimer, null);
  assert.equal(c.d.analyticsTimer, null);
  // Nor after it fired
  await c.report();
  assert.ok(c.d.apps.heldTimer);
  await tick(WINDOW_MS);
  assert.equal(c.d.apps.heldTimer, null);
  c.done();
});

await test("the alarm writes what waits", async () => {
  const c = await company();
  await c.busy();
  for (let i = 0; i < 3; i++) await c.report();
  await c.d.alarm();
  assert.deepEqual(c.all(), every(REPORTS + 3));
  c.done();
});

await test("the free plan's daily limit counts the visits that wait: in the report's answer and in the record", async () => {
  const c = await company({ paid: false });
  for (let i = 0; i < REPORTS; i++) await c.report();
  const day = new Date().toISOString().slice(0, 10);
  c.st.sql.exec("UPDATE mail_quota SET n = ? WHERE day = ? AND kind = 'app_request'", APP_DAILY_REQUESTS.free - 2, day);
  assert.equal((await c.report()).overLimit, false);
  assert.equal((await c.d.apps.record("site", "production")).overLimit, false);
  assert.equal((await c.report()).overLimit, true);
  assert.equal(c.stored.visits(), APP_DAILY_REQUESTS.free - 2, "both wait");
  assert.equal((await c.d.apps.record("site", "production")).overLimit, true);
  c.done();
});

await test("numbers and logs are read with what waits: appLogs and getAnalytics over MCP, the funnel", async () => {
  const c = await company();
  await c.busy();
  for (let i = 0; i < 3; i++) await c.report();
  const logs = c.d.apps.logs({ app: "site", env: "production" }) as any;
  assert.equal(logs.count, REPORTS + 3);
  await c.d.mcpDeps();
  assert.equal(c.stored.views(), REPORTS + 3, "written before any MCP tool reads");
  assert.equal(analyticsSummary(c.st.sql, "site", "production", 7).totals.views, REPORTS + 3);
  await c.report();
  await c.d.mcpAppData({ id: "c1", slug: "acme", name: "Acme" }, "overview");
  assert.equal(c.stored.views(), REPORTS + 4, "the overview");
  await c.report();
  await c.d.funnelFacts();
  assert.equal(c.stored.views(), REPORTS + 5, "the funnel");
  c.done();
});

await test("usage is dated by when it happened, waiting or not: over midnight at the month's end", async () => {
  const c = await company();
  await c.busy();
  mock.timers.setTime(Date.parse("2027-01-01T00:00:05Z"));
  const at = Date.parse("2026-12-31T23:59:50Z");
  for (let i = 0; i < REPORTS + 2; i++) await c.report({ usage: [{ app: "site", env: "production", m: { fetches: 1 }, at }] });
  c.d.apps.writeHeld();
  const of = (q: string, k: string) => Number((c.st.db.prepare(q).get(k) as any)?.n || 0);
  assert.equal(of("SELECT SUM(amount) AS n FROM usage_month WHERE metric = 'fetches' AND month = ?", "2026-12"), 2 * REPORTS + 2);
  assert.equal(of("SELECT SUM(amount) AS n FROM usage_month WHERE metric = 'fetches' AND month = ?", "2027-01"), 0);
  assert.equal(of("SELECT json_extract(m, '$.fetches') AS n FROM usage_day WHERE day = ?", "2026-12-31"), REPORTS + 2);
  c.done();
});

await test("a write that fails loses no usage and no visits: all of it still waits, counts for the budget, and is written once when it works", async () => {
  const c = await company();
  await c.busy();
  for (let i = 0; i < 3; i++) await c.report();
  // The last statement fails: the ones before it are undone too
  c.fail.on = /INSERT INTO usage_setting|mail_quota/;
  c.d.apps.writeHeld();
  assert.equal(c.stored.usage(), REPORTS, "nothing half written");
  assert.equal(c.counted(), REPORTS + 3);
  c.fail.on = /usage_day|mail_quota/;
  await tick(WINDOW_MS);
  assert.deepEqual([c.stored.usage(), c.stored.visits(), c.counted()], [REPORTS, REPORTS, REPORTS + 3]);
  assert.ok(c.d.apps.heldTimer, "tried again");
  c.fail.on = null;
  await tick(WINDOW_MS);
  assert.deepEqual([c.stored.usage(), c.stored.visits(), c.counted()], [REPORTS + 3, REPORTS + 3, REPORTS + 3]);
  c.d.apps.writeHeld();
  assert.equal(c.stored.usage(), REPORTS + 3, "once");
  c.done();
});

await test("a report that comes again is counted once, wherever its first try failed", async () => {
  const c = await company();
  // Quiet, the write fails (its last statement, the ids): kept in memory,
  // so the try after it is dropped
  c.st.sql.exec("DELETE FROM usage_setting WHERE k = 'day_since'");
  c.d.apps.usage.daySince = "";
  c.fail.on = /usage_setting \(k, v\) VALUES \(\?/;
  await c.report({ retryId: "r1" });
  c.fail.on = null;
  await c.report({ retryId: "r1" });
  assert.equal(c.counted(), 1);
  await c.report({ retryId: "r2" });
  assert.equal(c.stored.usage(), 2);
  assert.equal(Number((c.st.db.prepare("SELECT COUNT(*) AS n FROM usage_setting WHERE k = 'day_since'").get() as any).n), 1, "undone with the rest, written again");
  // Fails after its counts (the rest of the report): not counted again
  const status = c.d.apps.usageStatus;
  c.d.apps.usageStatus = async () => {
    throw new Error("internal error");
  };
  await assert.rejects(c.report({ retryId: "r3" }));
  c.d.apps.usageStatus = status;
  await c.report({ retryId: "r3" });
  assert.equal(c.counted(), 3);
  // The same when busy: what it counted is written all the same
  await c.report({ requests: 0, usage: [] });
  const today = c.d.apps.requestsToday;
  c.d.apps.requestsToday = () => {
    throw new Error("internal error");
  };
  await assert.rejects(c.report({ retryId: "r4" }));
  c.d.apps.requestsToday = today;
  assert.deepEqual([c.stored.usage(), c.counted()], [3, 4]);
  await tick(WINDOW_MS);
  assert.equal(c.stored.usage(), 4);
  // An AppHost's: all or nothing, and it throws, so it comes again
  const host = { requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "site", env: "production", m: { fetches: 10 } }], id: "h1" };
  c.fail.on = /usage_report/;
  await assert.rejects(c.d.appEdgeReport(host));
  c.fail.on = /usage_day/;
  await assert.rejects(c.d.appEdgeReport(host));
  c.fail.on = null;
  assert.equal(c.stored.usage(), 4, "nothing of it yet");
  await c.d.appEdgeReport(host);
  await c.d.appEdgeReport(host);
  assert.equal(c.stored.usage(), 14);
  c.done();
});

await test("files that grew: the new size and the report's id are written together at once, also when busy; the same report after a restart changes nothing", async () => {
  const c = await company();
  await c.busy();
  const bytes = (a: any) => a.usage.storageBytes("r2", "");
  const was = bytes(c.d.apps);
  await c.report({ files: 1000, retryId: "f1" });
  assert.equal(c.stored.usage(), REPORTS + 1, "written, not waiting");
  assert.equal(bytes(c.d.apps), was + 1000);
  c.d._apps = null;
  await c.report({ files: 1000, retryId: "f1" });
  assert.equal(bytes(c.d.apps), was + 1000);
  assert.equal(c.stored.usage(), REPORTS + 1);
  c.done();
});

await test("more reports than ids are kept for: the row stays far under SQLite's 2 MB, nothing that waits is lost, and the newest ids are still known", async () => {
  const c = await company();
  await c.busy();
  const u = c.d.apps.usage as CompanyUsage;
  const n = 3 * SENT_IDS_MAX + 10;
  let first = "", last = "";
  for (let i = 0; i < n; i++) {
    // The longest id that is taken
    last = String(i).padStart(32, "x");
    first ||= last;
    u.noteSent(last);
    u.hold("site", { fetches: 1 });
  }
  c.d.apps.writeHeld();
  assert.equal(c.stored.usage(), REPORTS + n);
  const size = (c.st.db.prepare("SELECT LENGTH(v) AS n FROM usage_setting WHERE k = 'sent_reports'").get() as any).n;
  assert.ok(size > 33 * SENT_IDS_MAX && size <= 33 * 2 * SENT_IDS_MAX, String(size));
  assert.ok(u.wasSent(last) && !u.wasSent(first));
  u.noteSent("y".repeat(33));
  assert.ok(!u.wasSent("y".repeat(33)), "longer ones aren't kept");
  assert.equal(reportId().length, 16);
  // Gone after a minute without reports
  await tick(31_000);
  u.noteSent("a1");
  await tick(31_000);
  u.noteSent("a2");
  assert.ok(!u.wasSent(last) && u.wasSent("a1"));
  c.done();
});

await test("a full log buffer writes the lines only: usage and the ids keep waiting", async () => {
  const c = await company();
  await c.busy();
  const lines = Array.from({ length: APP_LOG_LIMITS.flushLines }, (_, i) => ({ at: Date.now(), level: "log", text: `line ${i}` }));
  await c.report({ logs: [{ app: "site", env: "production", lines: lines.slice(0, 100) }, { app: "site", env: "production", lines: lines.slice(100) }] });
  assert.ok(c.stored.lines() >= APP_LOG_LIMITS.flushLines);
  assert.equal(c.stored.usage(), REPORTS);
  assert.ok(c.d.apps.heldTimer);
  c.done();
});

await test("a company deleted while a report of it is handled: what it brought is dropped, without a timer that tries every 30 s", async () => {
  // Deleted before the report is counted, and halfway through its lines
  for (const at of ["tier", "logMask"]) {
    const c = await company();
    await c.busy();
    const a = c.d.apps;
    const was = a[at];
    let go = () => {};
    const held = new Promise<void>((r) => (go = r));
    a[at] = async (...x: unknown[]) => {
      a[at] = was;
      const out = await was.apply(a, x);
      await held;
      return out;
    };
    const r = c.report().catch((e: unknown) => String(e));
    await settle();
    a.destroyAll();
    await c.d.deleteEverything();
    for (const t of c.st.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as any[]) c.st.db.exec(`DROP TABLE "${t.name}"`);
    const errors: string[] = [];
    const log = console.error;
    console.error = (...x: unknown[]) => void errors.push(x.join(" "));
    try {
      go();
      const answer = await r;
      if (at === "tier") assert.deepEqual(answer, { overLimit: false }, "its sender needn't try again");
      await settle();
      assert.equal(a.heldTimer, null, at);
      await tick(WINDOW_MS);
      errors.length = 0;
      for (let i = 0; i < 3; i++) await tick(WINDOW_MS);
      a.writeHeld();
      assert.deepEqual([a.heldTimer, errors], [null, []], at);
      assert.deepEqual(c.st.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'usage_%' OR name LIKE 'app%'").all(), [], at);
    } finally {
      console.error = log;
    }
    c.done();
  }
});

await test("a deletion that failed halfway: the company lives on and its usage still counts", async () => {
  const c = await company();
  c.fail.on = /DELETE FROM app_db_move/;
  assert.throws(() => c.d.apps.destroyAll());
  c.fail.on = null;
  const was = c.counted();
  await c.report();
  assert.equal(c.counted(), was + 1);
  c.done();
});

await test("an app is deleted for good: its visits that still wait aren't written after it; other apps' are", async () => {
  const c = await company();
  c.st.sql.exec("INSERT INTO document (id, title, content, created_at) VALUES ('d2', 'apps/shop/index.js', ?, ?)", "export default { async fetch() { return new Response('x'); } };", new Date().toISOString());
  assert.equal((await c.d.apps.deploy({ name: "shop", goLive: true }, "acme")).error, undefined);
  await c.busy();
  const shop = () => c.report({ hits: [{ app: "shop", env: "production", path: "/", status: 200, agent: "human", at: Date.now(), view: true }] });
  for (let i = 0; i < 3; i++) await shop();
  await c.report();
  const row = c.d.apps.app("shop");
  assert.equal((await c.d.apps.deleteApp("shop", "acme")).error, undefined);
  c.d.apps.purgeTrashedApp({ row });
  c.d.flushAnalytics();
  const of = (table: string) => Number((c.st.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE app = 'shop'`).get() as any).n);
  assert.deepEqual([of("an_day"), of("an_dims")], [0, 0]);
  assert.equal(c.stored.views(), REPORTS + 1);
  c.done();
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
