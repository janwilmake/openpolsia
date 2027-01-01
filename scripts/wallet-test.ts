// Tests for the usage wallet (src/wallet.ts, src/wallet-stripe.ts,
// src/wallet-tools.ts, and its use in usage.ts and apps.ts): the included
// $10 first, then the wallet up to the company's cap; holds that two
// companies (or two draws) at once can't take twice; spend booked once,
// never more than held; the budget's stop reasons (included, paused while
// reconciliation doesn't run, empty, cap) and its lifting after a top-up;
// Stripe's verified webhook crediting once per PaymentIntent (whichever
// event comes first, replays too), refunds and disputes debiting (below
// zero freezes spending); auto-recharge (one in flight, the monthly
// maximum, a failed charge turns it off with one email); the tools'
// answers and limits; the confirm link for raises; expiry after 12 months (from 1 Feb 2027);
// the admin's overview and adjustment.
// Stripe is faked (no network: walletStripe replaced; webhook signatures
// made with the real stripe package); Node's SQLite stands in for D1 (with
// transactional batches, as D1's) and the company DO.
// Run: npm run check:wallet (scripts/check.mjs bundles it).
// The second part first: its modules load in the order the worker needs
import { mandateAsk, mandateFromCheckout, mandateMetadata, mandateText, revokeMandate } from "../src/capabilities/payments/agent-mandate";
import "../src/late-part";
import { isDbTrouble } from "../src/platform/db-retry";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import Stripe from "stripe";
import { fakeCompany, sqlShim } from "./app-fakes";
import { CompanyUsage, USAGE_CAPS, USAGE_PRICES, monthOf, dayOf, nextMonthStart } from "../src/platform/usage";
import { ScopedFiles, forgetBlocked } from "../src/capabilities/files/files";
import {
  WALLET,
  adjustWallet,
  adjustmentError,
  trimHold,
  bookSpend,
  companyWalletState,
  creditPayment,
  drawHold,
  holdStep,
  expireCredits,
  ledgerRows,
  setCompanyCap,
  walletNumbers,
  walletOverview,
  walletSettings,
  walletView
} from "../src/capabilities/payments/wallet";
import { walletStripe, walletCheck, rechargeNow, RECHARGE_BACKOFF_MS, TOPUP_KIND, RECHARGE_KIND, type WalletPayment } from "../src/capabilities/payments/wallet-stripe";
import { WALLET_TOOL_NAMES, WALLET_LINK_PATH, handleWalletLink, runWalletTool, type WalletCaller } from "../src/capabilities/payments/wallet-tools";
import { handleWebhook } from "../src/capabilities/payments/stripe";
import { CHATGPT_HIDDEN_TOOLS } from "../src/mcp/mcp-chatgpt";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
import { ACCOUNT_TOOL_NAMES } from "../src/mcp/mcp-account";
import { setPaid } from "./paid-fixture";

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

// In the middle of a month: the tests go hours on and back, and the app counts per calendar month
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T12:00:00Z") });
const ROOT = process.env.OP_ROOT || process.cwd();
const M = 1_000_000;

// ---------- D1 on Node's SQLite: a batch is one transaction, as on D1 ----------

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { meta: { changes: Number(r.changes) } };
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s.runNow());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  } as unknown as D1Database;
}

function freshDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT, brand TEXT);
    CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, active INTEGER, created_at TEXT, last_used_at TEXT, brand TEXT);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, subscription_status TEXT, stripe_subscription_id TEXT, subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE file_total (company_id TEXT PRIMARY KEY, files INTEGER NOT NULL, bytes INTEGER NOT NULL, counted_at TEXT NOT NULL);
    CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT, ref TEXT);
    INSERT INTO "user" (id, email, name) VALUES ('u1', 'ada@acme.example', 'Ada'), ('u2', 'bob@other.example', 'Bob');
    INSERT INTO "company" (id, user_id, name, slug, active, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 1, '2026-01-01'), ('c2', 'u1', 'Beta', 'beta', 1, '2026-01-02'), ('c3', 'u2', 'Other', 'other', 1, '2026-01-03');
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada'), ('u2', NULL);
    INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl', 'Claude', '2026-01-01'), ('g2', 'u2', 'c3', 'full', 'cl', 'Claude', '2026-01-01');
  `);
  for (const f of ["0030_company_usage.sql", "0031_usage_reconcile.sql", "0055_wallet.sql", "0132_company_trash.sql", "0022_files.sql", "0081_ads.sql", "0083_ads_balance.sql", "0089_ads_risk.sql", "0201_one_time.sql"]) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8").split("-- The confirm links")[0]);
  // (of 0094_pricing_v3.sql)
  db.exec("ALTER TABLE wallet ADD COLUMN recharge_failed_at TEXT");
  return { db, d1: fakeD1(db) };
}

const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
const balance = async (d1: D1Database, u = "u1") => (await walletNumbers(d1, u)).balance / M;
const credit = (d1: D1Database, usd: number, pi = `pi_${crypto.randomUUID().slice(0, 8)}`, userId = "u1") => creditPayment(d1, { userId, kind: "topup", cents: Math.round(usd * 100), paymentIntent: pi });

// ---------- Email and the company DOs, recorded ----------

const emails: { to: string; subject: string; text: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(typeof input === "string" ? input : input.url);
  if (url.startsWith("https://api.resend.com/")) {
    const b = JSON.parse(String(init?.body || "{}"));
    emails.push({ to: b.to?.[0], subject: b.subject, text: b.text });
    return new Response(JSON.stringify({ id: "em_1" }), { status: 200 });
  }
  return realFetch(input, init);
}) as typeof fetch;

function companyDOs() {
  const told: string[] = [];
  return { told, ns: { idFromName: (n: string) => n, get: (id: string) => ({ appWalletChanged: async () => (told.push(id), { ok: true }) }) } as any };
}

function envOf(d1: D1Database, extra: Record<string, unknown> = {}) {
  const dos = companyDOs();
  return { env: { DB: d1, STRIPE_SECRET_KEY: "sk_test_wallet", STRIPE_WEBHOOK_SECRET: "whsec_wallet", RESEND_API_KEY: "re_test", COMPANY_DO: dos.ns, RECONCILE_OK: "true", ...extra } as any, told: dos.told };
}
const reconciledNow = (db: DatabaseSync) =>
  db.prepare("INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES (?, 'cron', ?, ?, 1)").run(crypto.randomUUID(), new Date().toISOString(), new Date().toISOString());

// ---------- The budget's arithmetic (usage.ts) ----------

await test("the plan includes $10 a month (free $1; was $50 until 6 Dec 2026); above it the wallet's hold, never past the cap; 80% of the included amount warns; the stop says why", () => {
  assert.equal(USAGE_CAPS.paid, 10);
  assert.equal(USAGE_CAPS.free, 1);
  const db = new DatabaseSync(":memory:");
  const u = new CompanyUsage(sqlShim(db));
  const now = Date.parse("2026-12-10T10:00:00Z");
  u.add("shop", { rows_written: 7e6 }, now); // $7
  const w = { held: 0, cap: 50, allowed: true, frozen: false, empty: false };
  let s = u.status("paid", now, true, false, w);
  assert.equal(s.included, 10);
  assert.equal(s.cap, 10);
  assert.equal(s.warn, false, "$7 of $10 included");
  u.add("shop", { rows_written: 2e6 }, now); // $9
  s = u.status("paid", now, true, false, w);
  assert.equal(s.warn, true, "80% of the included amount");
  assert.equal(s.wallet?.drawable, true);
  u.add("shop", { rows_written: 3e6 }, now); // $12
  s = u.status("paid", now, true, false, w);
  assert.equal(s.reached, true);
  assert.equal(s.stop, "empty", "held 0 of a $50 cap: the company DO draws before it stops (apps.ts), so a stop here means nothing came");
  s = u.status("paid", now, true, false, { ...w, held: 50 });
  assert.equal(s.stop, null, "$12 of $60");
  s = u.status("paid", now, true, false, { ...w, held: 1, empty: true });
  assert.equal(s.cap, 11);
  assert.equal(s.stop, "empty", "$12 of $11: the wallet had $1 for it");
  s = u.status("paid", now, true, false, { ...w, held: 4 });
  assert.equal(s.cap, 14);
  assert.equal(s.reached, false);
  assert.equal(s.wallet?.used, 2, "the included $10 first, then $2 from the wallet");
  // The cap wins over a larger hold (a cap lowered after the draw)
  s = u.status("paid", now, true, false, { ...w, held: 4, cap: 1 });
  assert.equal(s.cap, 11);
  assert.equal(s.stop, "cap");
  // Paused (reconciliation doesn't run): the included amount only
  s = u.status("paid", now, false, false, { ...w, held: 4, allowed: false });
  assert.equal(s.cap, 10);
  assert.equal(s.stop, "paused");
  // Frozen (balance below zero): what was used, no more
  s = u.status("paid", now, true, false, { ...w, held: 4, frozen: true });
  assert.equal(s.cap, 12);
  assert.equal(s.reached, true);
  assert.equal(s.stop, "empty");
  // The free plan: no wallet
  s = u.status("free", now, false, false, w);
  assert.equal(s.wallet, null);
  assert.equal(s.cap, 1);
  assert.equal(s.stop, "included");
});

// ---------- Holds and spend (wallet.ts) ----------

await test("holds: within the cap and the available balance; two companies of one wallet at once never hold more than it has", async () => {
  const { db, d1 } = freshDb();
  const month = "2026-12";
  assert.deepEqual(await drawHold(d1, "c1", month, 2 * M), { error: "empty", held: 0, userId: "u1" });
  await credit(d1, 3);
  // Both read $3 available, both want $2: the second takes what is left
  const [a, b] = await Promise.all([drawHold(d1, "c1", month, 2 * M), drawHold(d1, "c2", month, 2 * M)]);
  const held = ("held" in a ? a.held : 0) + ("held" in b ? b.held : 0);
  assert.equal(held, 3 * M, JSON.stringify([a, b]));
  assert.equal((await walletNumbers(d1, "u1")).available, 0);
  assert.equal((await drawHold(d1, "c1", month, M) as any).error, "empty");
  // Another user's company can't touch it
  assert.equal((await drawHold(d1, "c3", month, M) as any).error, "empty");
  // The cap: $0.50 for c1, which holds more already: the hold stays (part
  // of it may be used and not booked yet), no draw passes the cap
  await credit(d1, 10);
  const before = (await companyWalletState(d1, "c1", month)).held;
  await setCompanyCap(d1, "u1", "c1", 50);
  assert.equal((await companyWalletState(d1, "c1", month)).held, before);
  assert.equal((await drawHold(d1, "c1", month, M) as any).error, "cap");
  // A big ask is cut to the cap's room
  await setCompanyCap(d1, "u1", "c2", 300);
  const c2 = await drawHold(d1, "c2", month, 50 * M);
  assert.equal("held" in c2 && c2.held, 3 * M);
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'spend'")[0].n, 0, "a hold isn't spend");
});

await test("spend: booked once (a repeat and two at once book it once), never more than the hold; the balance is the ledger's sum", async () => {
  const { db, d1 } = freshDb();
  const month = "2026-12";
  await credit(d1, 10);
  await drawHold(d1, "c1", month, 4 * M);
  assert.equal(await bookSpend(d1, { companyId: "c1", month, day: "2026-12-05", used: 1.5 * M }), 1.5 * M);
  assert.equal(await bookSpend(d1, { companyId: "c1", month, day: "2026-12-05", used: 1.5 * M }), 0, "the same again: nothing");
  const both = await Promise.all([
    bookSpend(d1, { companyId: "c1", month, day: "2026-12-06", used: 3 * M }),
    bookSpend(d1, { companyId: "c1", month, day: "2026-12-06", used: 3 * M })
  ]);
  assert.deepEqual(both.sort(), [0, 1.5 * M], "two at once: one books");
  assert.equal(await bookSpend(d1, { companyId: "c1", month, day: "2026-12-07", used: 9 * M }), M, "never more than held ($4)");
  assert.equal(await balance(d1), 6);
  const spend = q(db, "SELECT amount_micros, day, company_id FROM wallet_ledger WHERE kind = 'spend' ORDER BY id");
  assert.deepEqual(spend.map((r) => r.amount_micros), [-1.5 * M, -1.5 * M, -M]);
  assert.ok(spend.every((r) => r.company_id === "c1"));
  // What is held but not booked stays reserved: $0 here
  assert.equal((await walletNumbers(d1, "u1")).available, 6 * M);
});

// ---------- The company DO (apps.ts) ----------

/** A paying company of $10 included with credit, whose draws fail with `fail.with`. */
async function drawsFail(creditUsd: number) {
  const { db, d1 } = freshDb();
  db.exec("CREATE TABLE allowance_month (user_id TEXT NOT NULL, month TEXT NOT NULL, used_micros INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, month))");
  const c = fakeCompany({ companyId: "c1" });
  const fail = { with: "", when: /./ };
  const told: string[] = [];
  const admins: string[] = [];
  c.workerEnv.DB = new Proxy(d1 as any, {
    get: (t, p) => {
      if (p === "prepare") return (sql: string) => { if (fail.with && fail.when.test(sql)) throw new Error(fail.with); return t.prepare(sql); };
      return t[p];
    }
  });
  c.workerEnv.RECONCILE_OK = "true";
  reconciledNow(db);
  await credit(d1, creditUsd);
  const o = (c.apps as any).o;
  o.onBudget = (kind: string, s: any) => told.push(`${kind}:${s.stop ?? ""}`);
  o.onUnchecked = (s: any, trouble: boolean) => admins.push(`${s.stop}:${trouble ? "d1" : "draw"}`);
  c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
  assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
  assert.equal((await c.apps.usageStatus(true)).reached, false);
  /** The company's DO restarted (nothing in memory) */
  const again = () => new (c.apps.constructor as any)(o) as typeof c.apps;
  return { db, d1, c, fail, told, admins, again };
}
const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
const CONSTRAINT = "D1_ERROR: CHECK constraint failed: held_micros >= 0: SQLITE_CONSTRAINT";

await test("CompanyApps: a draw that fails for another reason than D1's trouble (a constraint, a missing column, a bug) stops the apps at once; the owner and the admins are told once; usage still goes to D1; the first draw that works starts them again", async () => {
  const realNow = Date.now;
  for (const error of [CONSTRAINT, "D1_ERROR: no such column: pool: SQLITE_ERROR", "TypeError: Cannot read properties of undefined (reading 'held')"]) {
    const { db, c, fail, told, admins, again } = await drawsFail(100);
    try {
      fail.with = error;
      fail.when = /wallet_month/;
      let apps = c.apps;
      let highest = 0;
      // 12 hours, $50 an hour while the apps run
      for (let m = 0; m <= 12 * 60; m += 10) {
        Date.now = () => realNow() + m * 60_000;
        if (m % 120 === 0) apps = again();
        const s = await apps.usageStatus(true);
        if (s.cost >= 10) assert.deepEqual([s.reached, s.stop, s.unsure], [true, "unchecked", undefined], `${error} after ${m} min`);
        if (!s.reached) apps.usage.add("shop", { rows_written: 8.4e6 }, Date.now());
        highest = Math.max(highest, s.cost);
      }
      assert.ok(highest < 18, `stopped at ${highest}`);
      assert.deepEqual([...told].sort(), ["reached:unchecked", "warn:"]);
      assert.deepEqual(admins, ["unchecked:draw"]);
      fail.when = /INTO wallet_month|UPDATE wallet_month/;
      await apps.mirrorUsageNow(true);
      const row = (m: string) => (q(db, `SELECT amount FROM company_usage WHERE company_id = 'c1' AND app = '' AND metric = '${m}'`)[0] as any)?.amount;
      assert.ok(row("counted_usd") > 10, "the usage reaches D1");
      assert.equal(row("budget_stopped"), 1);
      fail.with = "";
      Date.now = () => realNow() + 13 * 3600_000;
      const s = await again().usageStatus(true);
      assert.deepEqual([s.reached, s.stop], [false, null], "fixed: the wallet pays");
      assert.ok(s.wallet!.held > 0);
    } finally {
      Date.now = realNow;
      c.cleanup();
    }
  }
});

await test("CompanyApps: D1 in trouble leaves the budget undecided for an hour at most, also across restarts; then the apps stop, the admins (not the owner) hear it once, and D1 back starts them again", async () => {
  const { c, fail, told, admins, again } = await drawsFail(100);
  const realNow = Date.now;
  const at = (min: number) => (Date.now = () => realNow() + min * 60_000);
  try {
    c.apps.usage.add("shop", { rows_written: 10.5e6 });
    fail.with = OVERLOADED;
    let s = await c.apps.usageStatus(true);
    assert.deepEqual([s.reached, s.unsure], [false, true]);
    for (const m of [10, 30, 59]) {
      at(m);
      s = await again().usageStatus(true);
      assert.deepEqual([s.reached, s.unsure], [false, true], `${m} min`);
    }
    assert.deepEqual([told, admins], [[], []]);
    at(61);
    const apps = again();
    s = await apps.usageStatus(true);
    assert.deepEqual([s.reached, s.stop, s.unsure], [true, "unchecked", undefined]);
    assert.ok((await apps.record("shop", "production")).budget, "its worker apps stop");
    at(75);
    s = await again().usageStatus(true);
    assert.equal(s.stop, "unchecked", "still");
    assert.deepEqual([told, admins], [[], ["unchecked:d1"]]);
    fail.with = "";
    at(77);
    s = await again().usageStatus(true);
    assert.deepEqual([s.reached, s.unsure, s.wallet!.held], [false, undefined, 2.5]);
    // The next trouble gets its own hour
    c.apps.usage.add("shop", { rows_written: 2e6 }, Date.now());
    fail.with = OVERLOADED;
    at(90);
    assert.equal((await again().usageStatus(true)).reached, false);
  } finally {
    Date.now = realNow;
    c.cleanup();
  }
});

await test("CompanyApps: ... and at most $10 past the budget, however short; not while the budget itself is unknown; a company already stopped isn't reported", async () => {
  const { c, fail, told, admins, again } = await drawsFail(100);
  try {
    fail.with = OVERLOADED;
    c.apps.usage.add("shop", { rows_written: 19.9e6 });
    assert.equal((await c.apps.usageStatus(true)).reached, false, "$9.90 over");
    c.apps.usage.add("shop", { rows_written: 0.2e6 });
    let s = await c.apps.usageStatus(true);
    assert.deepEqual([s.reached, s.stop], [true, "unchecked"], "$10.10 over");
    assert.deepEqual([told, admins], [[], ["unchecked:d1"]]);
  } finally {
    c.cleanup();
  }
  const u = await drawsFail(100);
  const realNow = Date.now;
  try {
    // Whether it is on the account's allowance was never read
    (u.c.apps as any).o.allowanceMode = async () => { throw new Error(OVERLOADED); };
    u.fail.with = OVERLOADED;
    u.c.apps.usage.add("shop", { rows_written: 25e6 });
    const b = u.again();
    let s = await b.usageStatus(true);
    assert.deepEqual([s.reached, s.unsure], [false, true]);
    Date.now = () => realNow() + 61 * 60_000;
    s = await b.usageStatus(true);
    assert.deepEqual([s.reached, s.unsure], [true, true], "an hour holds here too; nothing is booked on a guess");
  } finally {
    Date.now = realNow;
    u.c.cleanup();
  }
  const e = await drawsFail(1);
  try {
    e.c.apps.usage.add("shop", { rows_written: 12e6 });
    assert.equal((await e.c.apps.usageStatus(true)).stop, "empty");
    e.fail.with = OVERLOADED;
    Date.now = () => realNow() + 3 * 3600_000;
    const s = await e.again().usageStatus(true);
    assert.equal(s.reached, true);
    assert.deepEqual(e.admins, []);
    assert.deepEqual(e.told.filter((t) => t.startsWith("reached")), ["reached:empty"]);
  } finally {
    Date.now = realNow;
    e.c.cleanup();
  }
});

await test("CompanyApps: the same for the account's free allowance: a draw that fails for another reason stops at once, D1's trouble leaves it open with the same ceiling", async () => {
  const { c, fail, told, admins, again } = await drawsFail(0.01);
  const realNow = Date.now;
  try {
    (c.apps as any).o.allowanceMode = async () => true;
    fail.when = /allowance_month/;
    fail.with = CONSTRAINT;
    const a = again();
    a.usage.add("shop", { rows_written: 0.5e6 });
    let s = await a.usageStatus(true);
    assert.deepEqual([s.reached, s.stop, s.unsure], [true, "unchecked", undefined]);
    assert.deepEqual([told, admins], [["reached:unchecked"], ["unchecked:draw"]]);
    fail.with = "";
    s = await a.usageStatus(true);
    assert.deepEqual([s.reached, s.stop], [false, null], "fixed: the free $2 pays");
    a.usage.add("shop", { rows_written: 1.2e6 });
    fail.with = OVERLOADED;
    fail.when = /./;
    const b = again();
    while (!(s = await b.usageStatus(true)).unsure) b.usage.add("shop", { rows_written: 0.5e6 });
    assert.equal(s.reached, false);
    Date.now = () => realNow() + 61 * 60_000;
    await again().usageStatus(true);
    assert.equal((await again().usageStatus(true)).stop, "unchecked");
  } finally {
    Date.now = realNow;
    c.cleanup();
  }
});

await test("many small companies on one wallet: each holds about what it uses, not $2, so a small wallet keeps all 42 online; a company that really spends still draws up to $2 at a time", async () => {
  const { db, d1 } = freshDb();
  db.exec("CREATE TABLE IF NOT EXISTS allowance_month (user_id TEXT NOT NULL, month TEXT NOT NULL, used_micros INTEGER NOT NULL, updated_at TEXT, PRIMARY KEY (user_id, month))");
  reconciledNow(db);
  await credit(d1, 46.6);
  const all: ReturnType<typeof fakeCompany>[] = [];
  const log = console.error;
  console.error = () => {};
  try {
    for (let i = 0; i < 42; i++) {
      const id = `m${i}`;
      db.prepare(`INSERT INTO "company" (id, user_id, name, slug, active, created_at) VALUES (?1, 'u1', ?1, ?1, 1, '2026-01-01')`).run(id);
      const c = fakeCompany({ companyId: id });
      all.push(c);
      c.workerEnv.DB = d1;
      c.workerEnv.RECONCILE_OK = "true";
      (c.apps as any).o.allowanceMode = async () => true;
      c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
      assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, id)).error);
      // $0.004, then a cent more: the account's free $2 runs out after the first ten or so
      c.apps.usage.add("shop", { rows_written: 4e3 });
      await c.apps.usageStatus(true);
    }
    for (const c of all) {
      c.apps.usage.add("shop", { rows_written: 1e4 });
      const s = await c.apps.usageStatus(true);
      assert.equal(s.reached, false, JSON.stringify(s));
    }
    const held = async () => (await walletNumbers(d1, "u1")).reserved / M;
    assert.ok((await held()) > 1 && (await held()) < 10, `held ${await held()}`);
    // One of them grows: its holds grow along, never further above its cost than before ($3)
    const big = all[41];
    for (let i = 0; i < 12; i++) {
      big.apps.usage.add("shop", { rows_written: 5e5 });
      const s = await big.apps.usageStatus(true);
      assert.equal(s.reached, false, JSON.stringify(s));
      assert.ok(s.wallet!.held <= s.cost + WALLET.chunk + WALLET.lowWater, `${s.wallet!.held} for ${s.cost}`);
    }
    // The steps: at least $0.20, at most $2
    assert.deepEqual([0, 0.2, 1, 2, 30].map((c) => holdStep(c)), [
      { chunk: 0.2, lowWater: 0.1 }, { chunk: 0.2, lowWater: 0.1 }, { chunk: 1, lowWater: 0.5 }, { chunk: 2, lowWater: 1 }, { chunk: 2, lowWater: 1 }
    ]);
  } finally {
    console.error = log;
    for (const c of all) c.cleanup();
  }
});

await test("the account's free allowance used up: a company that used nothing holds nothing (and runs); its first cent draws $0.20 above it, not $2; real use still draws up to $2 at a time", async () => {
  const { db, d1 } = freshDb();
  reconciledNow(db);
  await credit(d1, 50);
  db.exec("CREATE TABLE IF NOT EXISTS allowance_month (user_id TEXT NOT NULL, month TEXT NOT NULL, used_micros INTEGER NOT NULL, updated_at TEXT, PRIMARY KEY (user_id, month))");
  // The account's free $2 is used up by its other companies
  db.prepare("INSERT INTO allowance_month (user_id, month, used_micros, updated_at) VALUES ('u1', ?, ?, '')").run(monthOf(Date.now()), 2 * M);
  const c = fakeCompany({ companyId: "c1" });
  const log = console.error;
  console.error = () => {};
  try {
    c.workerEnv.DB = d1;
    c.workerEnv.RECONCILE_OK = "true";
    (c.apps as any).o.allowanceMode = async () => true;
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    const held = async () => (await walletNumbers(d1, "u1")).reserved / M;
    // Idle, checked again and again (the daily alarm, every report): no hold, no stop
    for (let i = 0; i < 3; i++) {
      const s = await c.apps.usageStatus(true);
      assert.equal(s.cost, 0, JSON.stringify(s));
      assert.equal(s.included, 0);
      assert.equal(s.reached, false, JSON.stringify(s));
      assert.equal(s.stop, null);
    }
    assert.equal(await held(), 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM wallet_month WHERE company_id = 'c1' AND held_micros > 0").get()!.n, 0);
    // A cent: the first step, $0.20 above what it used, and it keeps running
    c.apps.usage.add("shop", { rows_written: 0.01 / USAGE_PRICES.rows_written });
    let s = await c.apps.usageStatus(true);
    assert.equal(s.reached, false, JSON.stringify(s));
    assert.ok(s.cost >= 0.01 && s.cost < 0.012, `cost ${s.cost}`);
    assert.ok(Math.abs((await held()) - (s.cost + holdStep(s.cost).chunk)) < 1e-4, `held ${await held()} for ${s.cost}`);
    assert.ok((await held()) < 0.25, `held ${await held()}`);
    // Real use ($3): each draw a step (at most $2) on top of the limit it was near, as before
    let steps = 0;
    for (let i = 0; i < 6; i++) {
      const before = await held();
      c.apps.usage.add("shop", { rows_written: 0.5 / USAGE_PRICES.rows_written });
      s = await c.apps.usageStatus(true);
      assert.equal(s.reached, false, JSON.stringify(s));
      if ((await held()) > before) steps++;
      assert.ok((await held()) > s.cost && (await held()) - s.cost <= holdStep(s.cost).chunk + holdStep(s.cost).lowWater + 1e-6, `held ${await held()} for ${s.cost}`);
    }
    assert.ok(s.cost > 3, `cost ${s.cost}`);
    assert.ok((await held()) >= 4.5, `held ${await held()}: the steps grew to $2`);
    assert.ok(steps >= 2 && steps < 6, `${steps} draws`);
  } finally {
    console.error = log;
    c.cleanup();
  }
});

// ---------- Under a cent a month: free, and nothing held (usage.ts USAGE_FREE_UNDER) ----------

/** A company whose account used its free $2 up, on `usd` of credit */
async function centCompany(usd: number, env: Record<string, unknown> = {}) {
  const { db, d1 } = freshDb();
  reconciledNow(db);
  if (usd) await credit(d1, usd);
  db.exec("CREATE TABLE IF NOT EXISTS allowance_month (user_id TEXT NOT NULL, month TEXT NOT NULL, used_micros INTEGER NOT NULL, updated_at TEXT, PRIMARY KEY (user_id, month))");
  for (const at of [Date.now(), nextMonthStart(Date.now())]) db.prepare("INSERT INTO allowance_month (user_id, month, used_micros, updated_at) VALUES ('u1', ?, ?, '')").run(monthOf(at), 2 * M);
  const c = fakeCompany({ companyId: "c1" });
  Object.assign(c.workerEnv, { DB: d1, RECONCILE_OK: "true", ...env });
  (c.apps as any).o.allowanceMode = async () => true;
  c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
  c.write("apps/shop/openpolsia.json", '{"ai": true}');
  assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
  const rows = (usd: number) => ({ rows_written: usd / USAGE_PRICES.rows_written });
  return {
    db,
    d1,
    c,
    use: (usd: number) => (c.apps.usage.add("shop", rows(usd)), c.apps.usageStatus(true)),
    report: (usd: number) => c.apps.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "shop", m: rows(usd) }] } as any),
    held: () => Number(q(db, "SELECT COALESCE(SUM(held_micros - booked_micros), 0) n FROM wallet_month WHERE closed = 0")[0].n) / M,
    spent: () => Number(q(db, "SELECT COALESCE(SUM(-amount_micros), 0) n FROM wallet_ledger WHERE kind = 'spend'")[0].n) / M,
    book: async () => {
      c.apps.usage.setWalletValue("booked_day", null);
      await c.apps.mirrorUsageNow(true);
    }
  };
}

await test("under a cent: the budget's arithmetic. Nothing to pay and no stop, whatever the wallet says; from a cent on as ever; an account without a wallet stops as ever", () => {
  const w = { held: 0, cap: 50, allowed: true, frozen: false, empty: false };
  const at = (usd: number, wallet: any, tier: "paid" | "free" = "paid") => {
    const u = new CompanyUsage(sqlShim(new DatabaseSync(":memory:")));
    u.allowanceMode = true;
    u.markupFrom = 0;
    u.add("shop", { rows_written: usd / USAGE_PRICES.rows_written });
    return u.status(tier, Date.now(), true, false, wallet);
  };
  for (const x of [w, { ...w, empty: true }, { ...w, frozen: true }, { ...w, frozen: true, held: 0.2 }, { ...w, allowed: false }, { ...w, cap: 0 }, { ...w, held: 0.2 }]) {
    const s = at(0.0099, x);
    assert.deepEqual([s.reached, s.stop, s.wallet!.used, s.markup], [false, null, 0, 0], JSON.stringify(x));
    assert.ok(Math.abs(s.cost - 0.0099) < 1e-9, "shown as it is, without a mark-up nobody pays");
    const over = at(0.0101, x);
    assert.equal(over.reached, !(x.held && !x.frozen), JSON.stringify(x));
    assert.ok(over.markup > 0 && over.cost > 0.011, "the whole month counts, with its mark-up");
  }
  assert.equal(at(0.0001, null, "free").reached, true, "no card: the free allowance is its limit");
  assert.equal(at(0.0001, w, "free").reached, true);
});

await test("under a cent with an empty wallet: it runs, holds and books nothing; crossing the cent stops it in the same report; a top-up lifts it", async () => {
  const t = await centCompany(0);
  try {
    for (let i = 0; i < 4; i++) {
      const r = await t.report(0.002);
      assert.equal(r.budget, undefined, `report ${i}`);
      const s = await t.c.apps.usageStatus(true);
      assert.deepEqual([s.reached, s.stop, s.wallet!.used], [false, null, 0]);
    }
    assert.equal(q(t.db, "SELECT COUNT(*) n FROM wallet_month")[0].n, 0, "never asked");
    await t.book();
    assert.equal(t.spent(), 0);
    const r = await t.report(0.003);
    assert.ok(r.budget, "a cent, and no money: stopped at once");
    assert.equal((await t.c.apps.usageStatus()).stop, "empty");
    await credit(t.d1, 10);
    const s = await t.c.apps.walletChanged();
    assert.equal(s.reached, false);
    assert.ok(t.held() >= 0.2, String(t.held()));
  } finally {
    t.c.cleanup();
  }
});

await test("crossing the cent, in reports at once: its hold is there before anything stops, and the whole month is paid, also the first cent, with the mark-up", async () => {
  const t = await centCompany(10, { USAGE_MARKUP_FROM: "2020-01-01T00:00:00Z" });
  try {
    await t.use(0.006);
    await t.book();
    assert.deepEqual([t.held(), t.spent()], [0, 0]);
    const rs = await Promise.all([0.0015, 0.0015, 0.0015, 0.0015].map((x) => t.report(x)));
    assert.deepEqual(rs.map((r) => r.budget), [undefined, undefined, undefined, undefined]);
    const s = await t.c.apps.usageStatus(true);
    assert.equal(s.reached, false);
    assert.ok(t.held() >= 0.2 && t.held() < 0.25, `one step: ${t.held()}`);
    await t.book();
    assert.ok(Math.abs(t.spent() - 0.0132) < 1e-5, String(t.spent()));
  } finally {
    t.c.cleanup();
  }
});

await test("under a cent, AI calls: free while all running now fit in it together; the next asks the wallet (a hold; refused when it is empty)", async () => {
  for (const usd of [0, 10]) {
    const t = await centCompany(usd);
    try {
      const ask = (id: string, most: number) => t.c.apps.aiHold("shop", "production", id, most / USAGE_PRICES.ai_neurons);
      const all = await Promise.all([...Array(8)].map((_, i) => ask(`h${i}`, 0.002)));
      const ok = all.filter((x) => x === null).length;
      if (usd) assert.ok(ok === 8 && t.held() >= 0.2, `${ok}, held ${t.held()}`);
      else {
        assert.equal(ok, 4, "four of $0.002 are under a cent");
        assert.match(String(all.find((x) => x)), /can't cover this call/);
        assert.equal(t.held(), 0);
        // They cost next to nothing in the end: room for more
        for (let i = 0; i < 8; i++) await t.c.apps.aiSettle(`h${i}`, 0.0001 / USAGE_PRICES.ai_neurons);
        assert.equal(await ask("again", 0.002), null);
        assert.match(String(await ask("big", 0.05)), /can't cover this call/);
      }
    } finally {
      t.c.cleanup();
    }
  }
});

await test("a month that ended under a cent is never charged, also one with a hold from before: its hold goes back when the month closes, not sooner", async () => {
  for (const usd of [0.004, 0.02]) {
    const t = await centCompany(10);
    try {
      const { apps } = t.c;
      const now = Date.now();
      const month = monthOf(now);
      apps.usage.add("shop", { rows_written: usd / USAGE_PRICES.rows_written }, now);
      await drawHold(t.d1, "c1", month, 0.2 * M);
      await apps.wallet.refresh(month, true);
      apps.wallet.noteIncluded(month, 0);
      const costOf = (m: string, inc?: number) => apps.usage.costOf(m, false, now, inc);
      const end = nextMonthStart(now);
      const want = usd < 0.01 ? 0 : costOf(month, 0);
      await apps.wallet.book(end + 86400_000, costOf, 0);
      assert.ok(Math.abs(t.spent() - want) < 2e-6, `${t.spent()} for ${want}`);
      assert.ok(Math.abs(t.held() - (0.2 - want)) < 2e-6, "open for 3 days more");
      await apps.wallet.book(end + WALLET.closeDays * 86400_000, costOf, 0);
      assert.equal(t.held(), 0);
      assert.ok(Math.abs(t.spent() - want) < 2e-6);
      // The next month starts without it
      assert.equal(apps.wallet.limit(monthOf(end), true, end).held, 0);
    } finally {
      t.c.cleanup();
    }
  }
});

await test("stored files that will pass the cent by the month's end hold a first step while the company is still under it, so a month nobody looks at again is paid; tiny files hold nothing", async () => {
  const real = Date.now;
  try {
    const start = Date.parse("2028-03-01T00:00:00Z");
    for (const [mb, usd, hold, paid] of [[5 * 1024, 20, true, true], [5 * 1024, 0, false, false], [100, 20, false, false]] as const) {
      Date.now = () => start;
      const t = await centCompany(usd);
      try {
        t.db.exec("UPDATE usage_reconcile_run SET started_at = '2031-01-01T00:00:00.000Z', finished_at = '2031-01-01T00:00:00.000Z'");
        t.db.prepare("INSERT OR REPLACE INTO allowance_month (user_id, month, used_micros, updated_at) VALUES ('u1', '2028-04', 2000000, '')").run();
        t.c.apps.usage.noteStorage("r2", "", mb * 1024 ** 2, start);
        Date.now = () => start + 3600_000;
        const s = await t.c.apps.usageStatus(true);
        assert.ok(s.cost > 0 && s.cost < 0.001, String(s.cost));
        assert.equal(s.reached, false);
        assert.ok(hold ? Math.abs(t.held() - 0.2) < 0.001 : t.held() === 0, `${mb} MB: held ${t.held()}`);
        // Nothing until the 2nd of April
        Date.now = () => Date.parse("2028-04-02T10:00:00Z");
        await t.book();
        const march = Number(q(t.db, "SELECT COALESCE(SUM(booked_micros), 0) n FROM wallet_month WHERE month = '2028-03'")[0].n) / M;
        assert.ok(paid ? march > 0.07 && march < 0.09 : march === 0, `${mb} MB: ${march}`);
      } finally {
        t.c.cleanup();
      }
    }
  } finally {
    Date.now = real;
  }
});

await test("sixty AI calls at once on a small wallet: one draw at a time, so all fit and the wallet isn't held for calls that cost cents", async () => {
  const { db, d1 } = freshDb();
  reconciledNow(db);
  await credit(d1, 5);
  const c = fakeCompany({ companyId: "c1" });
  try {
    // D1 takes a moment, as live: the calls really overlap
    c.workerEnv.DB = new Proxy(d1 as any, { get: (t, p) => (p === "prepare" ? (sql: string) => slow(t.prepare(sql)) : t[p]) });
    c.workerEnv.RECONCILE_OK = "true";
    (c.apps as any).o.allowanceMode = async () => true;
    db.exec("CREATE TABLE IF NOT EXISTS allowance_month (user_id TEXT NOT NULL, month TEXT NOT NULL, used_micros INTEGER NOT NULL, updated_at TEXT, PRIMARY KEY (user_id, month))");
    // The account's free $2 is used up by its other companies
    db.prepare("INSERT INTO allowance_month (user_id, month, used_micros, updated_at) VALUES ('u1', ?, ?, '')").run(monthOf(Date.now()), 2 * M);
    c.write("apps/chat/index.js", "export default { fetch: () => new Response('x') }");
    c.write("apps/chat/openpolsia.json", '{"ai": true}');
    assert.ok(!(await c.apps.deploy({ name: "chat", goLive: true }, "acme")).error);
    const all = await Promise.all([...Array(60)].map((_, i) => c.apps.aiHold("chat", "production", `h${i}`, 0.01 / USAGE_PRICES.ai_neurons)));
    assert.deepEqual(all.filter((x) => x !== null), []);
    const held = (await walletNumbers(d1, "u1")).reserved / M;
    assert.ok(held >= 0.6 && held < 3, `held ${held}`);
  } finally {
    c.cleanup();
  }
});
await test("ten calls of up to $3 at once within the wallet and the cap: all fit, though others take the room a call drew", async () => {
  const { db, d1 } = freshDb();
  reconciledNow(db);
  await credit(d1, 200);
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.workerEnv.DB = new Proxy(d1 as any, { get: (t, p) => (p === "prepare" ? (sql: string) => slow(t.prepare(sql)) : t[p]) });
    c.workerEnv.RECONCILE_OK = "true";
    (c.apps as any).o.allowanceMode = async () => true;
    db.exec("CREATE TABLE IF NOT EXISTS allowance_month (user_id TEXT NOT NULL, month TEXT NOT NULL, used_micros INTEGER NOT NULL, updated_at TEXT, PRIMARY KEY (user_id, month))");
    db.prepare("INSERT INTO allowance_month (user_id, month, used_micros, updated_at) VALUES ('u1', ?, ?, '')").run(monthOf(Date.now()), 2 * M);
    c.write("apps/chat/index.js", "export default { fetch: () => new Response('x') }");
    c.write("apps/chat/openpolsia.json", '{"ai": true}');
    assert.ok(!(await c.apps.deploy({ name: "chat", goLive: true }, "acme")).error);
    const ask = (from: number, n: number) => Promise.all([...Array(n)].map((_, i) => c.apps.aiHold("chat", "production", `h${from + i}`, 3 / USAGE_PRICES.ai_neurons)));
    assert.deepEqual((await ask(0, 10)).filter((x) => x !== null), []);
    // The cap ($50) still ends it: sixteen in all
    assert.equal((await ask(10, 10)).filter((x) => x === null).length, 6);
  } finally {
    c.cleanup();
  }
});

await test("D1 failing on the free allowance: checks at once don't ask it one by one", async () => {
  const { db, d1 } = freshDb();
  reconciledNow(db);
  const c = fakeCompany({ companyId: "c1" });
  const log = console.error;
  let asked = 0;
  try {
    c.workerEnv.RECONCILE_OK = "true";
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    c.workerEnv.DB = d1;
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    (c.apps as any).o.allowanceMode = async () => true;
    c.workerEnv.DB = new Proxy(d1 as any, {
      get: (t, p) => (p === "prepare" ? (sql: string) => { if (/allowance_month/.test(sql)) { asked++; throw new Error(OVERLOADED); } return t.prepare(sql); } : t[p])
    });
    console.error = () => {};
    c.apps.usage.add("shop", { rows_written: 1e4 });
    const all = await Promise.all([...Array(30)].map(() => c.apps.usageStatus(true)));
    assert.equal(asked, 1);
    assert.ok(all.every((s) => !s.reached && s.unsure), "undecided: nothing stops");
  } finally {
    console.error = log;
    c.cleanup();
  }
});
function slow(s: any): any {
  const later = (f: string) => async () => (await new Promise((r) => setTimeout(r, 2)), s[f]());
  return { bind: (...a: any[]) => slow(s.bind(...a)), first: later("first"), all: later("all"), run: later("run"), runNow: () => s.runNow() };
}

await test("isDbTrouble: Cloudflare's messages for a database in trouble, never a query's own error", () => {
  for (const m of [OVERLOADED, "D1_ERROR: D1 DB is overloaded. Too many requests queued.", "D1 DB reset because its code was updated.", "Network connection lost.", "D1_ERROR: Currently processing a long-running import.", "Internal error in D1 DB storage caused object to be reset.", "Cannot resolve D1 DB due to transient issue on remote node.", "D1_ERROR: internal error; reference = abc"]) assert.equal(isDbTrouble(new Error(m)), true, m);
  for (const m of [CONSTRAINT, "D1_ERROR: no such table: wallet_month: SQLITE_ERROR", "D1_ERROR: near \"FRM\": syntax error: SQLITE_ERROR", "D1_ERROR: Exceeded maximum DB size", "x is not a function"]) assert.equal(isDbTrouble(new Error(m)), false, m);
});

await test("CompanyApps: a draw that can't reach D1 isn't an empty wallet: no stop, no mail, asked again after a minute; a real empty stop stays while D1 fails", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  const realNow = Date.now;
  let down = false;
  try {
    c.workerEnv.DB = new Proxy(d1 as any, {
      get: (t, p) => (p === "prepare" ? (sql: string) => { if (down) throw new Error("D1_ERROR: D1 DB is overloaded."); return t.prepare(sql); } : t[p])
    });
    c.workerEnv.RECONCILE_OK = "true";
    reconciledNow(db);
    await credit(d1, 2);
    const told: string[] = [];
    (c.apps as any).o.onBudget = (kind: string, s: any) => told.push(`${kind}:${s.stop ?? ""}`);
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    assert.equal((await c.apps.usageStatus(true)).reached, false);
    c.apps.usage.add("shop", { rows_written: 10.5e6 }); // $10.50 of $10
    down = true;
    let s = await c.apps.usageStatus(true);
    assert.deepEqual([s.reached, s.unsure], [false, true], JSON.stringify(s.wallet));
    s = await c.apps.usageStatus(true);
    assert.deepEqual([s.reached, s.unsure], [false, true], "also while it waits to ask again");
    assert.match(String(await c.apps.aiHold("shop", "production", "h1", 1000)), /AI isn't on|couldn't be checked/);
    assert.deepEqual(told, []);
    down = false;
    Date.now = () => realNow() + 61_000;
    s = await c.apps.usageStatus(true);
    assert.deepEqual([s.reached, s.unsure, s.wallet!.held], [false, undefined, 2], "D1 back: the wallet pays");
    assert.deepEqual(told, ["warn:"]);
    c.apps.usage.add("shop", { rows_written: 3e6 }); // $13.50: past the wallet's $2
    s = await c.apps.usageStatus(true);
    assert.equal(s.stop, "empty");
    down = true;
    Date.now = () => realNow() + 200_000;
    s = await c.apps.usageStatus(true);
    assert.equal(s.reached, true, "a stop isn't lifted by a failed read");
    assert.deepEqual(told, ["warn:", "reached:empty"]);
  } finally {
    Date.now = realNow;
    c.cleanup();
  }
});

await test("CompanyApps: at $10 the wallet holds more as it is used; empty, the apps stop; a top-up lifts it at once; the cap stops it again; paused without reconciliation; booked once a day", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.workerEnv.DB = d1;
    c.workerEnv.RECONCILE_OK = "true";
    reconciledNow(db);
    const draws: string[] = [];
    const told: string[] = [];
    (c.apps as any).o.onWalletDraw = (userId: string, empty: boolean) => draws.push(`${userId}:${empty ? "empty" : "drew"}`);
    (c.apps as any).o.onBudget = (kind: string, s: any) => told.push(`${kind}:${s.stop ?? ""}`);
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    c.apps.usage.add("shop", { rows_written: 9.5e6 }); // $9.50
    let s = await c.apps.usageStatus(true);
    assert.equal(s.reached, false);
    assert.deepEqual(draws, ["u1:empty"], "near the limit: tried to draw, nothing there");
    c.apps.usage.add("shop", { rows_written: 1e6 }); // $10.50
    s = await c.apps.usageStatus(true);
    assert.equal(s.reached, true);
    assert.equal(s.stop, "empty");
    assert.ok((await c.apps.record("shop", "production")).budget, "the edge stops the app");
    // A top-up (the webhook's credit), and the companies are told
    await credit(d1, 20);
    s = await c.apps.walletChanged();
    assert.equal(s.reached, false, JSON.stringify(s.wallet));
    assert.equal((await c.apps.record("shop", "production")).budget, undefined, "runs again at once");
    assert.ok(s.wallet!.held >= 2 && s.wallet!.held <= 3.5, String(s.wallet!.held));
    assert.equal(draws.at(-1), "u1:drew");
    // Spending on: holds follow the cost
    c.apps.usage.add("shop", { rows_written: 3e6 }); // $13.50
    s = await c.apps.usageStatus(true);
    assert.equal(s.reached, false);
    assert.ok(s.cap > s.cost, `${s.cap} > ${s.cost}`);
    // A $5 cap: lowered at once (D1 and the company told), then reached
    await setCompanyCap(d1, "u1", "c1", 500);
    await c.apps.walletChanged();
    c.apps.usage.add("shop", { rows_written: 3e6 }); // $16.50
    s = await c.apps.usageStatus(true);
    assert.equal(s.reached, true);
    assert.equal(s.stop, "cap");
    assert.equal(s.cap, 15);
    // Reconciliation off: paused at the included amount, said so
    c.workerEnv.RECONCILE_OK = "false";
    s = await c.apps.usageStatus(true);
    assert.equal(s.stop, "paused");
    assert.equal(s.cap, 10);
    assert.match(String((await c.apps.usageReport()).note), /Wallet spending is paused/);
    c.workerEnv.RECONCILE_OK = "true";
    assert.ok(told.includes("warn:"), told.join());
    assert.ok(told.includes("reached:empty") && told.includes("reached:cap") && told.includes("reached:paused"), told.join());
    // Booked once a day: what it used above $10 ($6.50, past the stop), at
    // most its hold: the hold drawn before the cap was lowered still counts
    // (lowering the cap never erases use), then the hold is trimmed
    const heldNow = (await companyWalletState(d1, "c1", monthOf(Date.now()))).held;
    assert.ok(heldNow >= 5 * M && heldNow < 6.5 * M, String(heldNow));
    await c.apps.mirrorUsageNow(true);
    let spend = q(db, "SELECT amount_micros FROM wallet_ledger WHERE kind = 'spend'");
    assert.deepEqual(spend.map((r) => r.amount_micros), [-heldNow]);
    await c.apps.mirrorUsageNow(true);
    assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'spend'")[0].n, 1, "once a day");
    assert.ok(Math.abs(await balance(d1) - (20 - heldNow / M)) < 1e-9);
    // The mirror has what the wallet tool reads
    const mirrored = Object.fromEntries(q(db, "SELECT metric, amount FROM company_usage WHERE company_id = 'c1' AND app = ''").map((r) => [r.metric, r.amount]));
    assert.equal(mirrored.cap_usd, 10);
    assert.ok(Math.abs(mirrored.wallet_usd - heldNow / M) < 1e-6, "the wallet's part as booked");
    assert.ok(Math.abs(mirrored.counted_usd - 16.5) < 0.01, String(mirrored.counted_usd));
    // The budget's stop, for the edge (files.ts: a paid company's files don't grow while set)
    assert.equal(mirrored.budget_stopped, 1);
    // The company's own database isn't billed before STORAGE_BILLING_FROM (unset here)
    const own = c.sql.exec("SELECT bytes FROM usage_storage WHERE kind = 'sqlite' AND app = ''").toArray() as any[];
    assert.equal(own.length, 0, JSON.stringify(own));
    // A month over: booked a last time, closed after WALLET.closeDays
    const month = monthOf(Date.now());
    const next = Date.parse(month + "-01T00:00:00Z") + 40 * 86400_000;
    const later = Date.UTC(new Date(next).getUTCFullYear(), new Date(next).getUTCMonth(), 1) + (WALLET.closeDays + 1) * 86400_000;
    await c.apps.wallet.book(later, () => 30, 10);
    assert.equal(q(db, "SELECT closed FROM wallet_month WHERE company_id = 'c1' AND month = ?", month)[0].closed, 1);
    assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'spend'")[0].n, 1, "all of the hold booked: nothing more");
  } finally {
    c.cleanup();
  }
});

// ---------- Storage per MB-day (usage.ts, apps.ts guardStorage, files.ts) ----------

/** R2 for ScopedFiles: put, head, delete */
function tinyR2() {
  const objects = new Map<string, number>();
  const meta = (key: string) => ({ key, size: objects.get(key)!, uploaded: new Date(), httpMetadata: {} });
  return {
    objects,
    head: async (key: string) => (objects.has(key) ? meta(key) : null),
    put: async (key: string, value: any) => {
      objects.set(key, value instanceof Uint8Array ? value.byteLength : new TextEncoder().encode(String(value)).byteLength);
      return meta(key);
    },
    delete: async (key: string) => void objects.delete(key)
  };
}
const flags = (db: DatabaseSync) =>
  Object.fromEntries(
    q(db, "SELECT metric, amount FROM company_usage WHERE company_id = 'c1' AND app = '' AND metric IN ('budget_stopped', 'storage_full') AND month = ?", monthOf(Date.now())).map((r) => [r.metric, r.amount])
  );

await test("storage end to end: over the budget the stop is in D1 at once, files can't grow (507, nothing deleted); a top-up lifts it; storage the budget can't pay to the month's end is refused before it is held, a top-up and a higher cap lift that too", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.workerEnv.DB = d1;
    c.workerEnv.RECONCILE_OK = "true";
    reconciledNow(db);
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    const r2 = tinyR2();
    // (the file index: in the company's object, file-index.ts)
    const files = new ScopedFiles({ bucket: r2 as any, db: d1 as any, companies: c.workerEnv.COMPANY_DO, companyId: "c1", tier: "paid", scope: { kind: "company" }, onSize: (d) => c.apps.noteFilesDelta(d) });
    await files.put("keep.bin", new Uint8Array(1000));
    assert.equal(c.apps.usage.storageBytes("r2", ""), 1000, "a put is billed from its size at once");
    // Over the budget: the stop goes to D1 with the status, and the mirror keeps it
    c.apps.usage.add("shop", { rows_written: 10.5e6 }); // $10.50, no wallet money
    let s = await c.apps.usageStatus(true);
    assert.equal(s.stop, "empty");
    assert.equal(flags(db).budget_stopped, 1, "written at once");
    await c.apps.mirrorUsageNow(true);
    assert.equal(flags(db).budget_stopped, 1);
    forgetBlocked(); // (a put trusts "may grow" 10 seconds)
    await assert.rejects(files.put("new.bin", new Uint8Array(10)), (e: any) => e.status === 507 && /monthly budget is used.*Nothing is deleted/.test(e.message));
    assert.ok(r2.objects.has("c1/files/keep.bin"), "nothing deleted");
    assert.equal(await files.delete("keep.bin"), true, "deleting works");
    assert.equal(c.apps.usage.storageBytes("r2", ""), 0, "a delete is billed from its size at once");
    // A top-up: the stop is lifted in D1 and files grow again
    await credit(d1, 20);
    s = await c.apps.walletChanged();
    assert.equal(s.reached, false);
    assert.equal(flags(db).budget_stopped, 0, "lifted at once");
    await files.put("new.bin", new Uint8Array(10));
    // The guard: storage that would cost more to the month's end than the
    // included $10 and the wallet (its $20) can pay
    const now = Date.now();
    const pricey = Math.ceil(100 / (USAGE_PRICES.storage_byte_ms * (nextMonthStart(now) - now)));
    c.apps.usage.noteStorage("sqlite", "shop", pricey);
    s = await c.apps.usageStatus(true);
    assert.equal(s.reached, false, "not stopped: only growth is refused");
    assert.equal(c.apps.storageFull(), true);
    assert.equal(flags(db).storage_full, 1, "written at once");
    assert.equal((await c.apps.record("shop", "production")).full, true, "the apps' objects are full");
    forgetBlocked(); // (a put trusts "may grow" 10 seconds)
    await assert.rejects(files.put("more.bin", new Uint8Array(10)), (e: any) => e.status === 507 && /storage can't grow this month/.test(e.message));
    assert.match(String((await c.apps.usageReport()).storage), /Full for this month/);
    // A top-up and a higher cap: the wallet can pay it, writes are allowed again
    await credit(d1, 500);
    await setCompanyCap(d1, "u1", "c1", 50_000);
    s = await c.apps.walletChanged();
    s = await c.apps.usageStatus(true);
    assert.equal(c.apps.storageFull(), false, JSON.stringify(s.wallet));
    assert.equal(flags(db).storage_full, 0);
    await files.put("more.bin", new Uint8Array(10));
    assert.equal(flags(db).budget_stopped, 0);
  } finally {
    c.cleanup();
  }
});

await test("storage of the company itself (app \"\"): priced like an app's, listed as the company; its own database only from STORAGE_BILLING_FROM, before that shown, not billed", async () => {
  for (const from of ["", "2020-01-01T00:00:00Z"]) {
    const { db, d1 } = freshDb();
    const c = fakeCompany({ companyId: "c1" });
    try {
      c.workerEnv.DB = d1;
      if (from) (c.workerEnv as any).STORAGE_BILLING_FROM = from;
      await c.apps.mirrorUsageNow(true);
      const db1 = q(db, "SELECT amount FROM company_usage WHERE company_id = 'c1' AND app = '' AND metric = 'storage_byte_ms'");
      if (from) assert.equal(c.apps.usage.hasStorage("sqlite", ""), true, "billed: its size noted");
      else {
        assert.equal(c.apps.usage.hasStorage("sqlite", ""), false, "not billed before STORAGE_BILLING_FROM");
        assert.equal(db1.length, 0);
        assert.match(String((await c.apps.usageReport()).companyDatabase), /MB, not billed yet/);
      }
      // A GB of files held for a day: $0.015 / 30 at list price, the company's
      const day = 86400_000;
      c.apps.usage.noteStorage("r2", "", 1e9, Date.now() - day);
      const s = await c.apps.usageStatus(true);
      const mine = s.apps.find((a) => a.app === "");
      assert.ok(mine && Math.abs(mine.usd - (0.015 / 30) * ((Date.now() - (Date.now() - day)) / day)) < 0.0002, JSON.stringify(s.apps));
      const r = await c.apps.usageReport();
      assert.ok((r.apps as any[]).some((a) => /^the company/.test(a.app)), JSON.stringify(r.apps));
      assert.ok((r.uses as any[]).some((u) => u.price === "$0.015 per GB-month ($0.0000005 per MB-day)"), JSON.stringify(r.uses));
    } finally {
      c.cleanup();
    }
  }
});

await test("CompanyApps with USAGE_MARKUP_FROM: the wallet pays and books the part above the included $10 at cost + 10% (calls not twice); unset, at cost", async () => {
  for (const markup of [false, true]) {
    const { db, d1 } = freshDb();
    const c = fakeCompany({ companyId: "c1" });
    try {
      c.workerEnv.DB = d1;
      c.workerEnv.RECONCILE_OK = "true";
      if (markup) (c.workerEnv as any).USAGE_MARKUP_FROM = "2020-01-01T00:00:00Z";
      reconciledNow(db);
      c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
      assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
      await credit(d1, 20);
      await c.apps.walletChanged();
      // What appUsage shows is the real limit ($10 and the $50 wallet cap), not what was held so far
      const idle = await c.apps.usageReport();
      assert.deepEqual([idle.budget, idle.used], ["$60.00", "0%"]);
      c.apps.usage.add("shop", { rows_written: 9.5e6 }); // $9.50
      await c.apps.usageStatus(true);
      c.apps.usage.add("shop", { rows_written: 2.5e6 }); // $12
      c.apps.usage.add("call", { meet_minutes: 500 }); // $1.10, its own 10% in the price
      const s = await c.apps.usageStatus(true);
      const want = markup ? Math.round(3.1 * (12 / 13.1) * 0.1 * M) / M : 0;
      assert.equal(s.markup, want);
      assert.ok(Math.abs(s.cost - (13.1 + want)) < 1e-9, `${s.cost}`);
      assert.equal(s.reached, false, JSON.stringify(s.wallet));
      assert.ok(s.wallet!.held >= 3.1 + want, String(s.wallet!.held));
      await c.apps.mirrorUsageNow(true);
      const spend = q(db, "SELECT amount_micros FROM wallet_ledger WHERE kind = 'spend'");
      assert.deepEqual(spend.map((r) => r.amount_micros), [-Math.round((3.1 + want) * M)], markup ? "$3.10 above $10, + 10% of its $2.84 without a mark-up of its own" : "at cost");
      const r = await c.apps.usageReport();
      assert.equal(r.markup, markup ? "$0.28" : undefined);
      assert.deepEqual([r.budget, r.used], ["$60.00", "22%"]);
    } finally {
      c.cleanup();
    }
  }
});

await test("CompanyApps: a debit that leaves the available credit below zero (a refund, a dispute) stops the apps at what they used, also of what they hold", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.workerEnv.DB = d1;
    c.workerEnv.RECONCILE_OK = "true";
    reconciledNow(db);
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    await credit(d1, 10, "pi_f1");
    c.apps.usage.add("shop", { rows_written: 10.5e6 }); // $10.50
    let s = await c.apps.usageStatus(true);
    assert.equal(s.reached, false);
    assert.ok(s.wallet!.held >= 2, "holds a couple of dollars");
    await adjustWallet(d1, { userId: "u1", usd: -9, reason: "test: refunded at Stripe", actor: "test" });
    s = await c.apps.walletChanged();
    assert.equal(s.reached, true);
    assert.equal(s.stop, "empty");
    assert.ok(Math.abs(s.cap - 10.5) < 1e-6, `stopped at what was used: ${s.cap}`);
    await credit(d1, 20, "pi_f2");
    s = await c.apps.walletChanged();
    assert.equal(s.reached, false, "a top-up lifts it");
  } finally {
    c.cleanup();
  }
});

// ---------- Stripe's webhook (stripe.ts, wallet-stripe.ts) ----------

const signer = new Stripe("sk_test_wallet");
async function webhook(env: any, type: string, object: Record<string, unknown>, id = `evt_${crypto.randomUUID().slice(0, 8)}`) {
  const payload = JSON.stringify({ id, object: "event", type, created: Math.floor(Date.now() / 1000), data: { object } });
  const header = signer.webhooks.generateTestHeaderString({ payload, secret: env.STRIPE_WEBHOOK_SECRET });
  return handleWebhook(env, new Request("https://openpolsia.com/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": header }, body: payload }));
}
const payments = new Map<string, WalletPayment>();
walletStripe.payment = async (_env, id) => {
  const p = payments.get(id);
  if (!p) throw new Error("no such payment intent " + id);
  return p;
};
const pi = (id: string, o: Partial<WalletPayment> & { cents: number; kind?: string; user?: string; claim?: string }): WalletPayment => {
  const p: WalletPayment = {
    id,
    status: "succeeded",
    amount_received: o.cents,
    currency: "usd",
    customer: "cus_ada",
    setup_future_usage: null,
    payment_method: null,
    ...o,
    metadata: { op_kind: o.kind ?? TOPUP_KIND, user_id: o.user ?? "u1", credit_cents: String(o.cents), ...(o.claim ? { claim: o.claim } : {}) }
  };
  payments.set(id, p);
  return p;
};

await test("webhook: a top-up is credited once per PaymentIntent (session completed, payment_intent.succeeded, replays); a bad signature or another product's payment credits nothing; the card is saved when asked", async () => {
  const { db, d1 } = freshDb();
  const { env, told } = envOf(d1);
  pi("pi_top1", { cents: 2500, setup_future_usage: "off_session", payment_method: { id: "pm_1", card: { brand: "visa", last4: "4242" } } });
  const session = { id: "cs_1", object: "checkout.session", mode: "payment", payment_status: "paid", payment_intent: "pi_top1", metadata: { op_kind: TOPUP_KIND, user_id: "u1", credit_cents: "2500" } };
  assert.equal((await webhook(env, "checkout.session.completed", session)).status, 200);
  assert.equal(await balance(d1), 25);
  assert.equal((await webhook(env, "checkout.session.completed", session)).status, 200, "a replay");
  assert.equal((await webhook(env, "payment_intent.succeeded", { id: "pi_top1", object: "payment_intent", metadata: { op_kind: TOPUP_KIND, user_id: "u1" } })).status, 200);
  assert.equal(await balance(d1), 25, "once");
  assert.deepEqual(told, ["c1", "c2"], "the owner's companies are told once");
  const s = await walletSettings(d1, "u1");
  assert.equal(s.paymentMethod, "pm_1");
  assert.equal(s.card, "Visa •••• 4242");
  // A session not paid yet (a bank debit): credited when the money arrives
  pi("pi_top2", { cents: 1000, status: "processing" });
  await webhook(env, "checkout.session.completed", { ...session, id: "cs_2", payment_status: "unpaid", payment_intent: "pi_top2" });
  assert.equal(await balance(d1), 25);
  payments.get("pi_top2")!.status = "succeeded";
  await webhook(env, "checkout.session.async_payment_succeeded", { ...session, id: "cs_2", payment_status: "paid", payment_intent: "pi_top2" });
  assert.equal(await balance(d1), 35);
  // Stripe received less than asked, or another currency: never more than received
  pi("pi_top3", { cents: 1000, amount_received: 400 } as any);
  payments.get("pi_top3")!.amount_received = 400;
  await webhook(env, "payment_intent.succeeded", { id: "pi_top3", metadata: { op_kind: TOPUP_KIND } });
  assert.equal(await balance(d1), 39);
  pi("pi_eur", { cents: 1000, currency: "eur" });
  await webhook(env, "payment_intent.succeeded", { id: "pi_eur", metadata: { op_kind: TOPUP_KIND } });
  assert.equal(await balance(d1), 39, "not USD: not credited");
  // Not the wallet's (the account is shared): nothing
  await webhook(env, "payment_intent.succeeded", { id: "pi_other", metadata: { product: "something else" } });
  // A forged event: refused before anything
  const payload = JSON.stringify({ id: "evt_x", type: "payment_intent.succeeded", data: { object: { id: "pi_top9", metadata: { op_kind: TOPUP_KIND } } } });
  pi("pi_top9", { cents: 100000 });
  const forged = await handleWebhook(env, new Request("https://openpolsia.com/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": "t=1,v1=bad" }, body: payload }));
  assert.equal(forged.status, 400);
  assert.equal(await balance(d1), 39);
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'topup'")[0].n, 3);
});

await test("webhook: Agents buying, its box ticked at the top-up: the mandate once the card is saved, on that card; unticked none; a replay after a turn-off changes nothing", async () => {
  const { db, d1 } = freshDb();
  db.exec(readFileSync(join(ROOT, "migrations/0203_agent_mandate.sql"), "utf8").split("ALTER TABLE")[0]);
  const { env } = envOf(d1);
  const box = mandateMetadata(mandateAsk({ name: "Firmkit" }, "billing", true, Date.now() - 60_000));
  const paid = (id: string, metadata: Record<string, string>, saved = true) => {
    const p = pi(id, { cents: 1000, ...(saved ? { setup_future_usage: "off_session", payment_method: { id: "pm_" + id, card: { brand: "visa", last4: "4242" } } } : {}) });
    p.metadata = { ...p.metadata, ...metadata };
    return webhook(env, "payment_intent.succeeded", { id, object: "payment_intent", metadata: p.metadata });
  };
  const row = () => q(db, "SELECT * FROM agent_mandate WHERE user_id = 'u1'")[0];
  await paid("pi_plain", {});
  assert.equal(row(), undefined, "unticked: none");
  await paid("pi_nocard", box, false);
  assert.equal(row(), undefined, "no card saved: none");
  // Another card than the main one: paid once, it stays the main one, and no mandate on either
  await paid("pi_other", box);
  assert.equal(q(db, "SELECT payment_method_id AS pm FROM wallet WHERE user_id = 'u1'")[0].pm, "pm_pi_plain");
  assert.equal(row(), undefined, "not the main card: none");
  db.exec("UPDATE wallet SET payment_method_id = NULL WHERE user_id = 'u1'");
  await paid("pi_box", box);
  assert.deepEqual([row().month_max_cents, row().consent_page, row().payment_method_id, row().stripe_customer_id, row().card_label, row().revoked_at], [2000, "billing", "pm_pi_box", "cus_ada", "Visa •••• 4242", null]);
  assert.equal(row().consent_text, mandateText({ name: "Firmkit" }, 2000));
  await revokeMandate(d1, "u1");
  await paid("pi_box", box);
  assert.ok(row().revoked_at, "the same payment again: still off");
  await paid("pi_box2", box);
  assert.ok(row().revoked_at, "another Checkout from before the turn-off: still off");
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'topup'")[0].n, 5, "the payments credited all the same");
  // A webhook for an account deleted since: no mandate written for it
  assert.equal(await mandateFromCheckout(d1, "u_deleted", box, { customer: "cus_gone", paymentMethod: "pm_gone" }), false);
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM agent_mandate WHERE user_id = 'u_deleted'")[0].n, 0);
  // Before migration 0203: the payment is credited, the box is lost (logged)
  db.exec(`DROP TABLE agent_mandate`);
  await paid("pi_late", mandateMetadata(mandateAsk({ name: "Firmkit" }, "billing", true)));
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'topup'")[0].n, 6);
});

await test("webhook: a dispute of a wallet payment whose credit went to ads holds the founder's ads, lost it bans them; one that was won does neither", async () => {
  const { db, d1 } = freshDb();
  const { env } = envOf(d1);
  db.exec(`CREATE TABLE IF NOT EXISTS ad_kyc (user_id TEXT PRIMARY KEY, status TEXT, verified_at TEXT, updated_at TEXT)`);
  pi("pi_ads", { cents: 5000 });
  await webhook(env, "payment_intent.succeeded", { id: "pi_ads", metadata: { op_kind: TOPUP_KIND } });
  assert.equal(await balance(d1), 50);
  const o = { id: "dp_ads", object: "dispute", payment_intent: "pi_ads", amount: 5000 };
  db.prepare(`INSERT INTO ad_topup (id, company_id, user_id, amount_cents, currency, status, created_at, paid_at, method) VALUES ('wallet:t', 'c1', 'u1', 3000, 'usd', 'paid', 'x', 'x', 'wallet')`).run();
  assert.equal((await webhook(env, "charge.dispute.closed", { ...o, id: "dp_won", status: "won" })).status, 200);
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM ad_hold")[0].n, 0);
  assert.equal((await webhook(env, "charge.dispute.created", o)).status, 200);
  assert.deepEqual(q(db, "SELECT user_id, cleared_at FROM ad_hold").map((r: any) => ({ ...r })), [{ user_id: "u1", cleared_at: null }]);
  assert.equal(await balance(d1), 0, "and the wallet booked it");
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM ad_ban")[0].n, 0);
  assert.equal((await webhook(env, "charge.dispute.closed", { ...o, status: "lost" })).status, 200);
  assert.match(q(db, "SELECT reason FROM ad_ban WHERE user_id = 'u1'")[0].reason, /lost dispute on usage credit/);
});

await test("webhook: refunds (partial, then more; replays) and disputes debit a top-up; below zero freezes spending; a won dispute credits back", async () => {
  const { d1 } = freshDb();
  const { env, told } = envOf(d1);
  pi("pi_r1", { cents: 3000 });
  await webhook(env, "payment_intent.succeeded", { id: "pi_r1", metadata: { op_kind: TOPUP_KIND } });
  await drawHold(d1, "c1", "2026-12", 20 * M);
  await bookSpend(d1, { companyId: "c1", month: "2026-12", day: "2026-12-03", used: 20 * M });
  assert.equal(await balance(d1), 10);
  const charge = { id: "ch_1", object: "charge", payment_intent: "pi_r1", amount_refunded: 500 };
  await webhook(env, "charge.refunded", charge);
  await webhook(env, "charge.refunded", charge);
  assert.equal(await balance(d1), 5, "a replay debits once");
  await webhook(env, "charge.refunded", { ...charge, amount_refunded: 1500 });
  assert.equal(await balance(d1), -5, "the rest of a larger refund: below zero");
  await webhook(env, "charge.refunded", { ...charge, amount_refunded: 9000 });
  assert.equal(await balance(d1), -20, "never more than was credited ($30)");
  const st = await companyWalletState(d1, "c1", "2026-12");
  assert.ok(st.balance < 0, "frozen for the company DO");
  assert.ok(told.length >= 3);
  // A charge of something else: nothing
  await webhook(env, "charge.refunded", { id: "ch_9", payment_intent: "pi_unknown", amount_refunded: 100 });
  assert.equal(await balance(d1), -20);
  // Dispute on another top-up: debited, won: back
  pi("pi_d1", { cents: 4000 });
  await webhook(env, "payment_intent.succeeded", { id: "pi_d1", metadata: { op_kind: TOPUP_KIND } });
  assert.equal(await balance(d1), 20);
  await webhook(env, "charge.dispute.created", { id: "dp_1", object: "dispute", payment_intent: "pi_d1", amount: 4000 });
  await webhook(env, "charge.dispute.created", { id: "dp_1", object: "dispute", payment_intent: "pi_d1", amount: 4000 });
  assert.equal(await balance(d1), -20);
  await webhook(env, "charge.dispute.closed", { id: "dp_1", object: "dispute", payment_intent: "pi_d1", amount: 4000, status: "lost" });
  assert.equal(await balance(d1), -20, "lost: stays debited");
  await webhook(env, "charge.dispute.closed", { id: "dp_1", object: "dispute", payment_intent: "pi_d1", amount: 4000, status: "won" });
  await webhook(env, "charge.dispute.closed", { id: "dp_1", object: "dispute", payment_intent: "pi_d1", amount: 4000, status: "won" });
  assert.equal(await balance(d1), 20, "won: back once");
  // An event that names only the charge (the endpoint's older API version): its PaymentIntent is read from Stripe
  pi("pi_d2", { cents: 1000 });
  await webhook(env, "payment_intent.succeeded", { id: "pi_d2", metadata: { op_kind: TOPUP_KIND } });
  walletStripe.paymentOfCharge = async (_env, charge) => (charge === "ch_d2" ? "pi_d2" : null);
  await webhook(env, "charge.dispute.created", { id: "dp_2", object: "dispute", charge: "ch_d2", amount: 1000 });
  await webhook(env, "charge.refunded", { id: "ch_d9", object: "charge", amount_refunded: 1000 });
  assert.equal(await balance(d1), 20, "disputed $10 of the $10 top-up; an unknown charge: nothing");
});

// ---------- Auto-recharge ----------

await test("auto-recharge: below the threshold one recharge (two checks at once start one); the monthly maximum; a declined card turns it off with one email", async () => {
  const { db, d1 } = freshDb();
  const { env } = envOf(d1);
  const charged: any[] = [];
  walletStripe.recharge = async (_env, o) => {
    charged.push(o);
    await new Promise((r) => setTimeout(r, 5));
    return pi(`pi_rc${charged.length}`, { cents: o.cents, kind: RECHARGE_KIND, claim: o.key });
  };
  // A saved card from a top-up; auto-recharge on ($5 below, $20 each, $30 a month)
  await credit(d1, 3, "pi_seed");
  db.prepare("UPDATE wallet SET auto_on = 1, payment_method_id = 'pm_1', card_label = 'visa 4242', auto_month_max_cents = 3000").run();
  await Promise.all([walletCheck(env, "u1"), walletCheck(env, "u1")]);
  assert.equal(charged.length, 1, "one in flight");
  assert.equal(charged[0].cents, 2000);
  assert.equal(charged[0].customer, "cus_ada");
  assert.equal(charged[0].paymentMethod, "pm_1");
  assert.equal(await balance(d1), 23);
  assert.equal((await walletSettings(d1, "u1")).inflight, null);
  // Above the threshold: nothing
  await walletCheck(env, "u1");
  assert.equal(charged.length, 1);
  // Spent down again: a second $20 would pass the $30 monthly maximum
  await drawHold(d1, "c1", monthOf(Date.now()), 20 * M);
  await walletCheck(env, "u1");
  assert.equal(charged.length, 1, "the monthly maximum");
  // Raised to $100: recharges again; the webhook for it changes nothing more
  db.prepare("UPDATE wallet SET auto_month_max_cents = 10000").run();
  assert.equal(await rechargeNow(env, "u1"), "charged");
  await webhook(env, "payment_intent.succeeded", { id: "pi_rc2", metadata: { op_kind: RECHARGE_KIND, user_id: "u1" } });
  assert.equal(await balance(d1), 43);
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'recharge'")[0].n, 2);
  // Declined: off, one email, not tried again
  await drawHold(d1, "c2", monthOf(Date.now()), 20 * M);
  emails.length = 0;
  walletStripe.recharge = async () => {
    throw Object.assign(new Error("Your card was declined."), { type: "StripeCardError", code: "card_declined" });
  };
  assert.equal(await rechargeNow(env, "u1"), "failed");
  assert.equal((await walletSettings(d1, "u1")).autoOn, false);
  assert.equal(await rechargeNow(env, "u1"), "skipped");
  await webhook(env, "payment_intent.payment_failed", { id: "pi_late", metadata: { op_kind: RECHARGE_KIND, user_id: "u1" }, last_payment_error: { code: "card_declined" } });
  assert.equal(emails.filter((e) => /Auto-recharge failed/.test(e.subject)).length, 1, "one email");
  assert.equal(emails[0].to, "ada@acme.example");
});

// ---------- VAT on our own sales (STRIPE_TAX, Stripe mocked) ----------

await test("STRIPE_TAX off: checkouts and recharges as before (no tax parameters)", async () => {
  const { checkoutTaxParams } = await import("../src/capabilities/payments/stripe-tax");
  const { topUpSessionParams, rechargeParams } = await import("../src/capabilities/payments/wallet-stripe");
  const brand = { name: "Firmkit" } as any;
  assert.deepEqual(checkoutTaxParams({ STRIPE_TAX: undefined }), {});
  assert.deepEqual(checkoutTaxParams({ STRIPE_TAX: "0" }), {});
  const top = topUpSessionParams({}, { customer: "cus_ada", cents: 2500, userId: "u1", saveCard: false, returnUrl: "https://firmkit.cc/dashboard", brand });
  assert.deepEqual(top.line_items[0].price_data, { currency: "usd", unit_amount: 2500, product_data: { name: "Firmkit usage credit" } });
  assert.equal((top as any).automatic_tax, undefined);
  const rc = rechargeParams({ customer: "cus_ada", paymentMethod: "pm_1", cents: 2000, userId: "u1", key: "rc_1", brand });
  assert.equal(rc.amount, 2000);
  const { d1, db } = freshDb();
  const { env } = envOf(d1);
  walletStripe.recharge = async (_env, o) => pi("pi_notax", { cents: o.cents, kind: RECHARGE_KIND, claim: o.key });
  await credit(d1, 3, "pi_seed_nt");
  db.prepare("UPDATE wallet SET auto_on = 1, payment_method_id = 'pm_1', auto_month_max_cents = 10000").run();
  assert.equal(await rechargeNow(env, "u1"), "charged");
  assert.equal(await balance(d1), 23);
});

await test("STRIPE_TAX on: top-ups' Checkout adds VAT (billing address, tax ids, reverse charge), exclusive prices with the SaaS tax code; the credit and refunds never count the VAT", async () => {
  const { checkoutTaxParams, SAAS_TAX_CODE } = await import("../src/capabilities/payments/stripe-tax");
  const { topUpSessionParams, topUpOnCard } = await import("../src/capabilities/payments/wallet-stripe");
  const { debitRefund } = await import("../src/capabilities/payments/wallet");
  const brand = { name: "Firmkit" } as any;
  const on = { STRIPE_TAX: "1" };
  assert.equal(SAAS_TAX_CODE, "txcd_10103001");
  const taxParams = { automatic_tax: { enabled: true }, billing_address_collection: "required", tax_id_collection: { enabled: true }, customer_update: { address: "auto", name: "auto" } };
  assert.deepEqual(checkoutTaxParams(on), taxParams);
  const top = topUpSessionParams(on, { customer: "cus_ada", cents: 2500, userId: "u1", saveCard: true, returnUrl: "https://firmkit.cc/dashboard", brand });
  assert.deepEqual(top.line_items[0].price_data, { currency: "usd", unit_amount: 2500, product_data: { name: "Firmkit usage credit", tax_code: "txcd_10103001" }, tax_behavior: "exclusive" });
  for (const [k, v] of Object.entries(taxParams)) assert.deepEqual((top as any)[k], v, k);
  assert.equal(top.metadata.credit_cents, "2500", "the credit is the price without VAT");
  // A recharge: $20 credited for $24.20 paid (the invoice itself: the next test)
  const { d1, db } = freshDb();
  const { env } = envOf(d1, on);
  const taxed = (id: string, o: any) => {
    const p = pi(id, { cents: o.cents, kind: RECHARGE_KIND, claim: o.key });
    p.amount_received = Math.round(o.cents * 1.21);
    return p;
  };
  walletStripe.recharge = async (_env, o) => taxed("pi_tax1", o);
  await credit(d1, 3, "pi_seed_t");
  db.prepare("UPDATE wallet SET auto_on = 1, payment_method_id = 'pm_1', auto_month_max_cents = 10000").run();
  assert.equal(await rechargeNow(env, "u1"), "charged");
  assert.equal(await balance(d1), 23, "$20 of credit, not $24.20");
  // Refunds: the share of the credit (refunded × credit / paid), never the VAT
  let r = await debitRefund(d1, { paymentIntent: "pi_tax1", charge: "ch_tax1", refundedCents: 1210, paidCents: 2420 });
  assert.equal(r!.micros, 10 * M, "half the payment: half the credit");
  r = await debitRefund(d1, { paymentIntent: "pi_tax1", charge: "ch_tax1", refundedCents: 2420, paidCents: 2420 });
  assert.equal(r!.micros, 10 * M, "the rest");
  assert.equal(await balance(d1), 3);
  assert.equal(await debitRefund(d1, { paymentIntent: "pi_tax1", charge: "ch_tax1", refundedCents: 2420, paidCents: 2420 }), null, "once");
  // Through the webhook: charge.refunded carries the charge's amount
  await credit(d1, 20, "pi_tax2");
  await webhook(env, "charge.refunded", { id: "ch_tax2", object: "charge", payment_intent: "pi_tax2", amount: 2420, amount_refunded: 605 });
  assert.equal(await balance(d1), 18, "a quarter of the payment: $5 of the credit");
  // A partial dispute of a taxed payment: its share of the credit (the payment read from Stripe)
  await credit(d1, 20, "pi_tax3");
  pi("pi_tax3", { cents: 2000 }).amount_received = 2420;
  await webhook(env, "charge.dispute.created", { id: "dp_tax3", object: "dispute", payment_intent: "pi_tax3", charge: "ch_tax3", amount: 1210 });
  assert.equal(await balance(d1), 28, "half the payment disputed: $10 of the $20 credit");
  await webhook(env, "charge.dispute.created", { id: "dp_other", object: "dispute", payment_intent: "pi_not_ours", charge: "ch_other", amount: 1000 });
  assert.equal(await balance(d1), 28, "another product's dispute: nothing, and no Stripe read");

  // The invoice can't be made. A top-up by a yes: Stripe's page. A recharge Stripe surely refused: charged without VAT, and we hear of it, so the wallet never runs dry for a tax fault
  db.exec("CREATE TABLE IF NOT EXISTS alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL)");
  const calls: boolean[] = [];
  let status = 400;
  walletStripe.recharge = async (_env, o) => {
    calls.push(!!o.noVat);
    if (o.noVat) return pi("pi_novat", { cents: o.cents, kind: RECHARGE_KIND, claim: o.key });
    throw Object.assign(new Error("No address"), { code: "customer_tax_location_invalid", statusCode: status, notCharged: true });
  };
  const alerts = () => (db.prepare("SELECT kind FROM alert_log ORDER BY kind").all() as { kind: string }[]).map((a) => a.kind.split(":")[0]);
  assert.equal(await topUpOnCard(env, "u1", 2500, "yes_1"), "page");
  await drawHold(d1, "c1", monthOf(Date.now()), 26 * M);
  // Unclear (Stripe's own error): not charged another way, the same key again later
  status = 500;
  calls.length = 0;
  assert.equal(await rechargeNow(env, "u1"), "skipped");
  assert.deepEqual([calls, alerts()], [[false], ["recharge_no_invoice"]]);
  status = 400;
  calls.length = 0;
  assert.equal(await rechargeNow(env, "u1", Date.now() + 16 * 60_000), "charged");
  assert.deepEqual([calls, alerts()], [[false, true], ["recharge_no_invoice", "recharge_no_vat"]]);
  assert.equal((await walletSettings(d1, "u1")).autoOn, true, "never off for our fault");
});

await test("a saved card charged with VAT: one Stripe invoice (VAT on top, our metadata on the payment before it is paid), voided when the card is declined, never paid twice by a retry", async () => {
  const { invoiceCharge } = await import("../src/capabilities/payments/invoice-charge");
  // Stripe as far as it goes: an idempotency key answers as the first time
  const fake = (o: { address?: any; card?: any; rate?: number; due?: number; decline?: boolean; lostPay?: boolean; noLocation?: boolean; metaFails?: boolean; needs3ds?: boolean; lostFinal?: boolean } = {}) => {
    const log: string[] = [];
    const keys = new Map<string, any>();
    const payment: any = { id: "pi_inv", status: "requires_payment_method", metadata: {} };
    const inv: any = { id: "in_1", items: 0, status: "draft" };
    let address = o.address ?? null;
    let lost = o.lostPay;
    const once = async (k: any, what: string, run: () => any) => {
      const key = k?.idempotencyKey;
      assert.ok(key, `${what}: a key`);
      if (!keys.has(key)) {
        log.push(what);
        keys.set(key, await run());
      }
      return keys.get(key);
    };
    const api: any = {
      customers: { retrieve: async () => ({ id: "cus_ada", address }), update: async (_id: string, p: any) => (log.push(`address ${JSON.stringify(p.address)}`), (address = p.address)) },
      paymentMethods: { retrieve: async () => o.card ?? { card: { country: "NL" } } },
      invoices: {
        create: (p: any, k: any) => once(k, "invoice", () => (assert.deepEqual([p.automatic_tax, p.auto_advance, p.pending_invoice_items_behavior], [{ enabled: true }, false, "exclude"]), inv)),
        finalizeInvoice: async (_id: string, _p: any, k: any) => {
          const out = await once(k, "finalize", () => {
            if (o.noLocation) throw Object.assign(new Error("location"), { type: "StripeInvalidRequestError", code: "customer_tax_location_invalid", statusCode: 400 });
            const total = Math.round(inv.items * (1 + (o.rate ?? 0.21)));
            return Object.assign(inv, { status: "open", total, amount_due: o.due ?? total, payments: { data: [{ payment: { payment_intent: "pi_inv" } }] } });
          });
          if (o.lostFinal) throw Object.assign(new Error("connection"), { type: "StripeConnectionError" });
          return out;
        },
        pay: async (_id: string, p: any, k: any) => {
          const out = await once(k, "pay", () => {
            assert.equal(payment.metadata.user_id, "u1", "the webhook knows it before it is paid");
            assert.deepEqual(p, { payment_method: "pm_1", off_session: true });
            if (o.needs3ds) throw Object.assign(new Error("requires action"), { type: "StripeInvalidRequestError", code: "invoice_payment_intent_requires_action", statusCode: 400 });
            if (o.decline) throw Object.assign(new Error("declined"), { type: "StripeCardError", code: "card_declined" });
            payment.status = "succeeded";
            payment.amount_received = inv.total;
            return inv;
          });
          if (lost) {
            lost = false;
            throw Object.assign(new Error("connection"), { type: "StripeConnectionError" });
          }
          return out;
        },
        voidInvoice: async () => {
          assert.equal(inv.status, "open", "only an open invoice is voided");
          payment.status = "canceled";
          return log.push("void"), inv;
        },
        del: async () => (assert.equal(inv.status, "draft"), log.push("delete"), inv)
      },
      invoiceItems: { create: (p: any, k: any) => once(k, "item", () => (assert.deepEqual([p.invoice, p.tax_behavior, p.tax_code], ["in_1", "exclusive", "txcd_10103001"]), (inv.items += p.amount))) },
      paymentIntents: {
        update: async (_id: string, p: any) => {
          if (o.metaFails) throw Object.assign(new Error("connection"), { type: "StripeConnectionError" });
          assert.notEqual(payment.status, "succeeded", "a paid one isn't changed");
          return Object.assign(payment.metadata, p.metadata);
        },
        retrieve: async () => payment
      }
    };
    return { api, log, payment };
  };
  const o = { customer: "cus_ada", paymentMethod: "pm_1", cents: 2000, description: "Firmkit usage credit", metadata: { op_kind: RECHARGE_KIND, user_id: "u1", credit_cents: "2000" }, key: "rc_1", taxCode: "txcd_10103001" };
  const steps = ["invoice", "item", "finalize", "pay"];
  let s = fake({ address: { country: "NL" } });
  let p = await invoiceCharge(s.api, o);
  assert.deepEqual([p.status, p.amount_received, p.metadata.credit_cents, p.metadata.tax_cents, p.metadata.invoice], ["succeeded", 2420, "2000", "420", "in_1"]);
  assert.deepEqual(s.log, steps);
  // Reverse charge, or outside the EU: no VAT, still an invoice
  s = fake({ address: { country: "DE" }, rate: 0 });
  p = await invoiceCharge(s.api, o);
  assert.deepEqual([p.amount_received, p.metadata.tax_cents], [2000, "0"]);
  // No address saved: the card's
  s = fake();
  await invoiceCharge(s.api, o);
  assert.equal(s.log[0], 'address {"country":"NL"}');
  s = fake({ card: { billing_details: { address: { country: "US", postal_code: "94103" } }, card: { country: "US" } } });
  await invoiceCharge(s.api, o);
  assert.equal(s.log[0], 'address {"country":"US","postal_code":"94103"}');
  // The postal code without a country on the card's address: both kept
  s = fake({ card: { billing_details: { address: { country: null, postal_code: "94103" } }, card: { country: "US" } } });
  await invoiceCharge(s.api, o);
  assert.equal(s.log[0], 'address {"country":"US","postal_code":"94103"}');
  // None at all, a country that isn't enough (nothing saved), or Stripe can't place it: nothing charged, and said so
  for (const bad of [fake({ card: {} }), fake({ card: { card: { country: "US" } } }), fake({ address: { country: "US" }, noLocation: true })]) {
    await assert.rejects(invoiceCharge(bad.api, o), (e: any) => e.notCharged === true && e.code === "customer_tax_location_invalid");
    assert.ok(!bad.log.includes("pay") && !bad.log.includes("void") && !bad.log.some((l) => l.startsWith("address")));
  }
  // Declined: no open invoice left
  s = fake({ address: { country: "NL" }, decline: true });
  await assert.rejects(invoiceCharge(s.api, o), (e: any) => e.type === "StripeCardError" && !e.notCharged);
  assert.deepEqual(s.log, [...steps, "void"]);
  // 3D Secure needed: the same
  s = fake({ address: { country: "NL" }, needs3ds: true });
  await assert.rejects(invoiceCharge(s.api, o));
  assert.deepEqual(s.log, [...steps, "void"]);
  // Our metadata didn't get on the payment: not paid; voided, unless the same key comes again for it
  s = fake({ address: { country: "NL" }, metaFails: true });
  await assert.rejects(invoiceCharge(s.api, o), (e: any) => e.notCharged === true);
  assert.deepEqual(s.log, ["invoice", "item", "finalize", "void"]);
  s = fake({ address: { country: "NL" }, metaFails: true });
  await assert.rejects(invoiceCharge(s.api, { ...o, retries: true }));
  assert.deepEqual(s.log, ["invoice", "item", "finalize"]);
  // An old credit at Stripe would pay part of it: not charged
  s = fake({ address: { country: "NL" }, due: 1000 });
  await assert.rejects(invoiceCharge(s.api, o), (e: any) => e.notCharged === true);
  assert.deepEqual(s.log, ["invoice", "item", "finalize", "void"]);
  // Paid, but the answer got lost: the same key again is the same payment
  s = fake({ address: { country: "NL" }, lostPay: true });
  await assert.rejects(invoiceCharge(s.api, o), (e: any) => e.type === "StripeConnectionError" && !e.notCharged);
  p = await invoiceCharge(s.api, o);
  assert.deepEqual([p.status, p.amount_received], ["succeeded", 2420]);
  assert.deepEqual(s.log, steps, "paid once");
  assert.equal(p.metadata.credit_cents, "2000", "booked by what it was for");
  // The same key again for an invoice that was voided: said as surely not charged, so the fallback runs
  s = fake({ address: { country: "NL" }, decline: true });
  await assert.rejects(invoiceCharge(s.api, o));
  await assert.rejects(invoiceCharge(s.api, o), (e: any) => e.notCharged === true && e.statusCode === 400);
  // Refused at the finalize: no draft left
  s = fake({ address: { country: "NL" }, noLocation: true });
  await assert.rejects(invoiceCharge(s.api, o));
  assert.deepEqual(s.log, ["invoice", "item", "finalize", "delete"]);
  // Finalized, but the answer got lost: voided all the same, so nobody can pay it later for nothing
  s = fake({ address: { country: "NL" }, lostFinal: true });
  await assert.rejects(invoiceCharge(s.api, o), (e: any) => e.notCharged === true);
  assert.deepEqual(s.log, ["invoice", "item", "finalize", "void"]);
  // Paid by its holder with a slow method before the same key came again: not charged, and the webhook will know it
  s = fake({ address: { country: "NL" } });
  s.payment.status = "processing";
  assert.equal((await invoiceCharge(s.api, o)).status, "processing");
  assert.deepEqual([s.log, s.payment.metadata.user_id], [["invoice", "item", "finalize"], "u1"]);
});

await test("wallet low (auto-recharge off): one email a month, only for a wallet that had credit", async () => {
  const { d1 } = freshDb();
  const { env } = envOf(d1);
  emails.length = 0;
  await walletCheck(env, "u1");
  assert.equal(emails.length, 0, "never topped up: no email");
  await credit(d1, 10);
  await drawHold(d1, "c1", monthOf(Date.now()), 7 * M);
  await walletCheck(env, "u1");
  await walletCheck(env, "u1");
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /Your usage wallet is low: \$3\.00 left/);
  assert.match(emails[0].text, /walletSettings topUp/);
});

// ---------- The tools (wallet-tools.ts) ----------

const caller = (d1: D1Database, userId = "u1", grantId = "g1"): WalletCaller & { notes: string[] } => {
  const notes: string[] = [];
  return {
    userId,
    grantId,
    origin: "https://openpolsia.com",
    notes,
    findCompany: async (ref) =>
      ((await d1.prepare(`SELECT id, slug, name FROM "company" WHERE user_id = ? AND (id = ? OR slug = ?)`).bind(userId, String(ref), String(ref)).first()) as any) ?? null,
    note: async (_c, what) => void notes.push(what)
  };
};
const call = async (env: any, c: WalletCaller, name: string, args: Record<string, unknown>) => {
  const out = await runWalletTool(env, c, name, args);
  assert.ok(out && !("unknownTool" in out));
  return { isError: (out as any).isError as boolean, json: JSON.parse((out as any).content[0].text) };
};

await test("tools: the four account tools, hidden from ChatGPT, each with a title and hints; wallet shows balance, companies and ledger in short", async () => {
  assert.deepEqual(WALLET_TOOL_NAMES, ["wallet", "topUpLink", "setWalletCap", "autoRecharge"]);
  for (const n of WALLET_TOOL_NAMES) {
    assert.ok(ACCOUNT_TOOL_NAMES.includes(n), `${n} is an account tool`);
    assert.ok(CHATGPT_HIDDEN_TOOLS.includes(n), `${n} hidden from ChatGPT`);
    assert.ok(TOOL_META[n]?.title, `${n} has a title`);
  }
  assert.equal(TOOL_META.wallet.annotations.readOnlyHint, false, "its monthlyTopUp lowers, pauses or stops the top-up");
  const { db, d1 } = freshDb();
  const { env } = envOf(d1);
  setPaid(db, "u1");
  reconciledNow(db);
  let w = await call(env, caller(d1), "wallet", {});
  assert.equal(w.json.balanceUsd, 0);
  assert.match(w.json.next, /walletSettings topUp/);
  assert.match(w.json.spending, /^on/);
  await credit(d1, 12);
  await drawHold(d1, "c1", monthOf(Date.now()), 2 * M);
  db.prepare("INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c1', ?, '', 'cap_usd', 50), ('c1', ?, '', 'counted_usd', 51.25), ('c1', ?, '', 'wallet_usd', 1.25)").run(monthOf(Date.now()), monthOf(Date.now()), monthOf(Date.now()));
  w = await call(env, caller(d1), "wallet", {});
  assert.equal(w.json.balanceUsd, 12);
  assert.equal(w.json.heldUsd, 2);
  assert.equal(w.json.availableUsd, 10);
  const acme = w.json.companies.find((x: any) => x.company === "acme");
  assert.deepEqual(acme, { company: "acme", plan: "paid", includedUsd: 50, includedUsedUsd: 50, walletUsedUsd: 1.25, walletCapUsd: 50, walletHeldUsd: 2 });
  assert.ok(!w.json.companies.some((x: any) => x.company === "other"), "only the founder's companies");
  // A company without its usage row this month yet: nothing drawn of the free allowance
  assert.equal(w.json.companies.find((x: any) => x.company === "beta").includedUsd, 0);
  assert.equal(w.json.ledger[0].kind, "topup");
  assert.equal(w.json.autoRecharge.on, false);
  // Gate off: said plainly
  w = await call({ ...env, RECONCILE_OK: "false" }, caller(d1), "wallet", {});
  assert.match(w.json.spending, /^paused/);
});

await test("topUpLink: $10 to $1,000, a Checkout link with the founder's customer and the credit terms; nothing credited by the link", async () => {
  const { d1 } = freshDb();
  const { env } = envOf(d1);
  const made: any[] = [];
  walletStripe.customer = async (_env, userId) => (userId === "u1" ? "cus_ada" : "cus_new");
  walletStripe.topUpSession = async (_env, o) => (made.push(o), "https://checkout.stripe.com/c/pay/cs_test_1");
  for (const amount of [9.99, 1000.01, -5, "20"]) assert.equal((await call(env, caller(d1), "topUpLink", { amount })).isError, true, String(amount));
  const r = await call(env, caller(d1), "topUpLink", { amount: 25.5, saveCard: true });
  assert.equal(r.isError, false, JSON.stringify(r.json));
  assert.equal(r.json.url, "https://checkout.stripe.com/c/pay/cs_test_1");
  assert.equal(r.json.amountUsd, 25.5);
  assert.match(r.json.note, /Not transferable, no cash-out; unused credit you paid for is refunded when you close your account; valid 12 months \(credit added before 1 February 2027: until 1 February 2028\)/);
  assert.deepEqual({ customer: made[0].customer, cents: made[0].cents, userId: made[0].userId, saveCard: made[0].saveCard }, { customer: "cus_ada", cents: 2550, userId: "u1", saveCard: true });
  assert.equal(made[0].brand.name, "OpenPolsia");
  const fk = await runWalletTool(env, { ...caller(d1), origin: "https://firmkit.cc" }, "topUpLink", { amount: 10 });
  assert.equal(made[1].brand.name, "Firmkit", "the brand of the host");
  assert.match((fk as any).content[0].text, /Firmkit's own services/);
  assert.equal(await balance(d1), 0);
  assert.match((await call({ ...env, STRIPE_SECRET_KEY: "" }, caller(d1), "topUpLink", { amount: 10 })).json.error, /aren't available/);
});

await test("setWalletCap: lower at once (the company told, noted); a raise is a confirm link the founder opens signed in, once; another account, a revoked connection or an old link do nothing", async () => {
  const { db, d1 } = freshDb();
  const { env, told } = envOf(d1);
  const c = caller(d1);
  let r = await call(env, c, "setWalletCap", { company: "acme", amount: 20 });
  assert.equal(r.json.walletCapUsd, 20);
  assert.deepEqual(told, ["c1"]);
  assert.match(c.notes[0], /wallet cap to \$20\.00/);
  assert.equal((await call(env, c, "setWalletCap", { company: "other", amount: 5 })).isError, true, "another founder's company");
  assert.equal((await call(env, c, "setWalletCap", { company: "acme", amount: 1001 })).isError, true);
  r = await call(env, c, "setWalletCap", { company: "acme", amount: 300 });
  assert.equal(r.json.walletCapUsd, 20, "unchanged until the click");
  assert.ok(r.json.url.startsWith("https://openpolsia.com" + WALLET_LINK_PATH));
  const url = new URL(r.json.url);
  const auth = { api: { getSession: async ({ headers }: any) => (headers.get("x-user") ? { user: { id: headers.get("x-user") } } : null) } } as any;
  const req = (user: string | null, method = "GET", decision?: string) =>
    new Request(url, { method, headers: { ...(user ? { "x-user": user } : {}), "content-type": "application/x-www-form-urlencoded" }, ...(decision ? { body: `decision=${decision}` } : {}) });
  const page = await handleWalletLink(req("u1"), env, url, auth);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Let your wallet pay up to \$300\.00 a month for Acme\?/);
  assert.equal((await handleWalletLink(req("u2"), env, url, auth)).status, 404, "another account");
  assert.equal((await handleWalletLink(req(null, "POST", "confirm"), env, url, auth)).status, 401);
  const done = await handleWalletLink(req("u1", "POST", "confirm"), env, url, auth);
  assert.equal(done.status, 200);
  assert.equal(q(db, "SELECT cap_cents FROM wallet_company WHERE company_id = 'c1'")[0].cap_cents, 30000);
  assert.equal((await handleWalletLink(req("u1", "POST", "confirm"), env, url, auth)).status, 410, "once");
  // A revoked connection's link does nothing
  r = await call(env, c, "setWalletCap", { company: "beta", amount: 400 });
  db.prepare("UPDATE mcp_grant SET revoked_at = 'now' WHERE id = 'g1'").run();
  const url2 = new URL(r.json.url);
  assert.equal((await handleWalletLink(new Request(url2, { method: "POST", headers: { "x-user": "u1", "content-type": "application/x-www-form-urlencoded" }, body: "decision=confirm" }), env, url2, auth)).status, 410);
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM wallet_company WHERE company_id = 'c2'")[0].n, 0);
  // Expired
  db.prepare("UPDATE mcp_grant SET revoked_at = NULL").run();
  db.prepare("UPDATE one_time SET expires_at = 0 WHERE kind = 'wallet-link'").run();
  assert.equal((await handleWalletLink(new Request(url2, { headers: { "x-user": "u1" } }), env, url2, auth)).status, 410);
});

await test("autoRecharge: settings at once, turning it on by confirm link, needs a saved card, a higher monthly maximum only by confirm link; amount within it", async () => {
  const { db, d1 } = freshDb();
  const { env } = envOf(d1);
  const c = caller(d1);
  let r = await call(env, c, "autoRecharge", { on: true, below: 8, amount: 25 });
  assert.equal(r.isError, false, JSON.stringify(r.json));
  assert.deepEqual({ on: r.json.on, below: r.json.belowUsd, amount: r.json.amountUsd, max: r.json.monthMaxUsd }, { on: false, below: 8, amount: 25, max: 100 });
  assert.ok(r.json.turnOn?.url, "on: the founder's click");
  // The founder clicked: on
  db.prepare("UPDATE wallet SET auto_on = 1 WHERE user_id = 'u1'").run();
  r = await call(env, c, "autoRecharge", { on: true, below: 8, amount: 25 });
  assert.equal(r.json.on, true);
  assert.match(r.json.needsCard, /saveCard: true/);
  assert.equal((await call(env, c, "autoRecharge", { on: true, amount: 150 })).isError, true, "above the $100 maximum");
  // A raise asked in the same call doesn't count yet: amount within the maximum that holds now
  const pending = await call(env, c, "autoRecharge", { on: true, amount: 150, monthMax: 300 });
  assert.equal(pending.isError, true);
  assert.match(pending.json.error, /maximum that holds now \(\$100\.00\): raise monthMax first/);
  assert.equal((await walletSettings(d1, "u1")).amountCents, 2500, "nothing changed");
  assert.equal((await call(env, c, "autoRecharge", { on: true, monthMax: 1001 })).isError, true);
  r = await call(env, c, "autoRecharge", { on: true, monthMax: 50 });
  assert.equal(r.json.monthMaxUsd, 50, "lower: at once");
  r = await call(env, c, "autoRecharge", { on: true, monthMax: 400 });
  assert.equal(r.json.monthMaxUsd, 50);
  assert.ok(r.json.url);
  const url = new URL(r.json.url);
  const auth = { api: { getSession: async () => ({ user: { id: "u1" } }) } } as any;
  assert.match(await (await handleWalletLink(new Request(url), env, url, auth)).text(), /Allow auto-recharge up to \$400\.00 a month\?/);
  const res = await handleWalletLink(new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "decision=reject" }), env, url, auth);
  assert.equal(res.status, 200);
  assert.equal((await walletSettings(d1, "u1")).monthMaxCents, 5000, "kept");
  r = await call(env, c, "autoRecharge", { on: false });
  assert.equal(r.json.on, false);
  assert.equal(q(db, "SELECT auto_on FROM wallet WHERE user_id = 'u1'")[0].auto_on, 0);
});

// ---------- Fixes from the security review of #177 ----------

await test("review 1: lowering the cap (even to $0) before the day's booking never erases used, unbooked spend; the hold is trimmed only after booking", async () => {
  const { d1 } = freshDb();
  const month = "2026-12";
  await credit(d1, 10);
  await drawHold(d1, "c1", month, 4 * M);
  await setCompanyCap(d1, "u1", "c1", 0);
  assert.equal((await companyWalletState(d1, "c1", month)).held, 4 * M, "the hold stays");
  // The budget stops at the cap at once (the lower of hold and cap)
  const u = new CompanyUsage(sqlShim(new DatabaseSync(":memory:")));
  const now = Date.parse("2026-12-10T10:00:00Z");
  u.add("shop", { rows_written: 13e6 }, now);
  const s = u.status("paid", now, true, false, { held: 4, cap: 0, allowed: true, frozen: false, empty: false });
  assert.equal(s.cap, 10);
  assert.equal(s.stop, "cap");
  // What was used ($3) is booked in full, then the hold goes down to it
  assert.equal(await bookSpend(d1, { companyId: "c1", month, day: "2026-12-10", used: 3 * M }), 3 * M);
  await trimHold(d1, "c1", month);
  const st = await companyWalletState(d1, "c1", month);
  assert.equal(st.held, 3 * M);
  assert.equal(st.available, 7 * M, "nothing reserved beyond what was used");
  assert.equal(await balance(d1), 7);
});

await test("review 2: deleting a company books its apps' last wallet use and releases the rest of its hold", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.workerEnv.DB = d1;
    c.workerEnv.RECONCILE_OK = "true";
    reconciledNow(db);
    c.write("apps/shop/index.js", "export default { async fetch() { return new Response('hi') } }");
    assert.ok(!(await c.apps.deploy({ name: "shop", goLive: true }, "acme")).error);
    await credit(d1, 10);
    c.apps.usage.add("shop", { rows_written: 11.5e6 }); // $1.50 above the included $10
    const s = await c.apps.usageStatus(true);
    assert.ok(s.wallet!.held > 1.5, String(s.wallet!.held));
    assert.ok((await walletNumbers(d1, "u1")).reserved > 0);
    const destroyed: string[] = [];
    const env = {
      DB: d1,
      COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appWalletFinal: () => c.apps.walletFinal(), fetch: async () => (destroyed.push("c1"), new Response("ok")) }) }
    } as any;
    const { deleteCompanyEverything } = await import("../src/platform/companies");
    await deleteCompanyEverything(env, (p) => void Promise.resolve(p).catch(() => {}), { id: "c1" }, "u1");
    assert.deepEqual(destroyed, ["c1"]);
    const n = await walletNumbers(d1, "u1");
    assert.equal(n.reserved, 0, "nothing reserved forever");
    assert.ok(Math.abs(n.balance / M - 8.5) < 1e-6, `the $1.50 used is booked: ${n.balance / M}`);
    assert.equal(q(db, "SELECT closed FROM wallet_month WHERE company_id = 'c1'")[0].closed, 1);
  } finally {
    c.cleanup();
  }
  // A company DO that can't be reached: its holds are released anyway
  const { d1: d2 } = freshDb();
  await credit(d2, 10);
  await drawHold(d2, "c2", "2026-12", 3 * M);
  const { deleteCompanyEverything } = await import("../src/platform/companies");
  await deleteCompanyEverything(
    { DB: d2, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appWalletFinal: async () => { throw new Error("down"); }, fetch: async () => new Response("ok") }) } } as any,
    (p) => void Promise.resolve(p).catch(() => {}),
    { id: "c2" },
    "u1"
  );
  assert.equal((await walletNumbers(d2, "u1")).available, 10 * M);
});

await test("review 3: a refund or dispute whose PaymentIntent can't be read from Stripe answers 500 (Stripe sends it again) and is debited then", async () => {
  const { d1 } = freshDb();
  const { env } = envOf(d1);
  pi("pi_x1", { cents: 2000 });
  await webhook(env, "payment_intent.succeeded", { id: "pi_x1", metadata: { op_kind: TOPUP_KIND } });
  walletStripe.paymentOfCharge = async () => {
    throw new Error("Stripe is down");
  };
  const ev = { id: "ch_x1", object: "charge", amount_refunded: 500 };
  const first = await webhook(env, "charge.refunded", ev, "evt_x1").catch(() => new Response(null, { status: 500 }));
  assert.equal(first.status, 500);
  assert.equal(await balance(d1), 20, "nothing debited yet");
  walletStripe.paymentOfCharge = async (_env, charge) => (charge === "ch_x1" ? "pi_x1" : null);
  assert.equal((await webhook(env, "charge.refunded", ev, "evt_x1")).status, 200);
  assert.equal(await balance(d1), 15);
});

await test("review 4: a missing or detached card turns auto-recharge off with one email; other Stripe errors back off and retry with the same idempotency key; wallet low is emailed while recharging can't", async () => {
  const { db, d1 } = freshDb();
  const { env } = envOf(d1);
  await credit(d1, 3, "pi_seed4");
  const on = () => db.prepare("UPDATE wallet SET auto_on = 1, payment_method_id = 'pm_gone', card_label = 'visa 0000', recharge_inflight = NULL").run();
  on();
  emails.length = 0;
  let calls = 0;
  walletStripe.recharge = async () => {
    calls++;
    throw Object.assign(new Error("No such PaymentMethod: 'pm_gone'"), { type: "StripeInvalidRequestError", code: "resource_missing", param: "payment_method" });
  };
  assert.equal(await rechargeNow(env, "u1"), "failed");
  assert.equal((await walletSettings(d1, "u1")).autoOn, false);
  assert.equal(emails.filter((e) => /Auto-recharge failed/.test(e.subject)).length, 1);
  // Stripe unreachable: kept, backed off, then the same key again
  on();
  const keys: string[] = [];
  walletStripe.recharge = async (_env, o) => {
    keys.push(o.key);
    if (keys.length === 1) throw Object.assign(new Error("socket hang up"), { type: "StripeConnectionError" });
    return pi(`pi_rk${keys.length}`, { cents: o.cents, kind: RECHARGE_KIND, claim: o.key });
  };
  assert.equal(await rechargeNow(env, "u1"), "skipped");
  assert.equal(await rechargeNow(env, "u1"), "skipped", "within the backoff: not tried");
  assert.equal(keys.length, 1);
  assert.equal((await walletSettings(d1, "u1")).autoOn, true, "still on");
  assert.equal(await rechargeNow(env, "u1", Date.now() + RECHARGE_BACKOFF_MS + 1000), "charged");
  assert.deepEqual([keys.length, keys[0] === keys[1]], [2, true], "the same idempotency key: a lost answer can't charge twice");
  assert.equal((await walletSettings(d1, "u1")).inflight, null);
  // Auto-recharge on but the monthly maximum used: the wallet-low email still goes
  db.prepare("UPDATE wallet SET auto_month_max_cents = 2000").run();
  await drawHold(d1, "c1", monthOf(Date.now()), 21 * M);
  emails.length = 0;
  await walletCheck(env, "u1");
  assert.equal(emails.filter((e) => /wallet is low/.test(e.subject)).length, 1);
  assert.equal(keys.length, 2, "no recharge past the maximum");
});

await test("a paid invoice of a top-up, or of the old plan: no revenue row and no credit", async () => {
  const { db, d1 } = freshDb();
  db.exec("CREATE TABLE revenue_event (id TEXT PRIMARY KEY, created_at TEXT, user_id TEXT, stripe_customer_id TEXT, amount_usd REAL, kind TEXT, billing_reason TEXT)");
  const { env } = envOf(d1);
  await webhook(env, "invoice.paid", { id: "in_top", object: "invoice", customer: "cus_ada", amount_paid: 2000, metadata: { op_kind: TOPUP_KIND, user_id: "u1" } });
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM revenue_event")[0].n, 0);
  await webhook(env, "invoice.paid", { id: "in_sub", object: "invoice", customer: "cus_ada", amount_paid: 5000, billing_reason: "subscription_cycle", metadata: {} });
  assert.equal(q(db, "SELECT COUNT(*) AS n FROM revenue_event")[0].n, 0);
  assert.equal(await balance(d1), 0);
});

await test("review 6: the terms authorise auto-recharge (saved card, threshold, amount, monthly maximum, off on failure, cancel any time)", () => {
  const terms = readFileSync(join(ROOT, "public/terms.html"), "utf8").replace(/\s+/g, " ");
  for (const s of ["Auto-recharge is off unless you turn it on", "charge the card you saved", "falls below the threshold you set", "the amount you set", "no more than the monthly maximum you set", "If a charge fails, auto-recharge turns off and we email you", "turn it off"]) {
    assert.ok(terms.includes(s), s);
  }
});

await test("review nits: a dispute after a refund debits only what is left; an inquiry closed with a warning credits back; expiry counts holds as spending the oldest credit; adjustments of $0 refused", async () => {
  const { db, d1 } = freshDb();
  const { env } = envOf(d1);
  pi("pi_n1", { cents: 3000 });
  await webhook(env, "payment_intent.succeeded", { id: "pi_n1", metadata: { op_kind: TOPUP_KIND } });
  await webhook(env, "charge.refunded", { id: "ch_n1", payment_intent: "pi_n1", amount_refunded: 1000 });
  await webhook(env, "charge.dispute.created", { id: "dp_n1", payment_intent: "pi_n1", amount: 3000 });
  assert.equal(await balance(d1), 0, "$30 - $10 refunded - $20 disputed");
  await webhook(env, "charge.dispute.closed", { id: "dp_n1", payment_intent: "pi_n1", amount: 3000, status: "warning_closed" });
  assert.equal(await balance(d1), 20);
  // Expiry: $30 added 15 months ago, $20 lately, $25 held now (to be booked
  // from the oldest credit): $5 of the old credit expires
  const { db: db2, d1: e1 } = freshDb();
  const now = Date.parse("2028-06-15T08:00:00Z");
  const old = "2027-03-01T00:00:00.000Z";
  db2.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, 'pi:o', ?)").run(30 * M, old);
  db2.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, 'pi:n', ?)").run(20 * M, new Date(now - 86400_000).toISOString());
  db2.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u2', 'topup', ?, 'pi:u2', ?)").run(5 * M, new Date(now - 86400_000).toISOString());
  await drawHold(e1, "c1", monthOf(now), 25 * M);
  assert.equal(await expireCredits(e1, now), 1, "only u1 has something to expire");
  assert.deepEqual(q(db2, "SELECT user_id, amount_micros FROM wallet_ledger WHERE kind = 'expiry'"), [{ user_id: "u1", amount_micros: -5 * M }]);
  // Admin adjustments
  assert.match(String(adjustmentError(0.004, "rounds to nothing")), /at least a cent/);
  assert.match(String(adjustmentError(1000.01, "too much")), /at most 1000/);
  assert.match(String(adjustmentError("5", "a string")), /a number/);
  assert.match(String(adjustmentError(5, "x")), /reason/);
  assert.equal(adjustmentError(-0.01, "a cent back"), null);
  void db;
});

// ---------- Expiry and the admin ----------

await test("expiry: credit older than 12 months that wasn't spent goes (oldest first), once; newer credit stays; credit from before 1 Feb 2027 counts as added then", async () => {
  const { db, d1 } = freshDb();
  const old = "2026-11-01T00:00:00.000Z";
  db.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, 'pi:old', ?)").run(30 * M, old);
  db.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'spend', ?, 'spend:x', ?)").run(-10 * M, "2027-01-01T00:00:00.000Z");
  db.prepare("INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, 'pi:new', ?)").run(15 * M, "2027-08-01T00:00:00.000Z");
  // Added November 2026: counts as added 1 Feb 2027, so it stays up to 1 Feb 2028
  assert.equal(await expireCredits(d1, Date.parse("2027-12-15T08:00:00Z")), 0, "older than 12 months, but counted from 1 Feb 2027");
  assert.equal(await expireCredits(d1, Date.parse("2028-01-31T23:00:00Z")), 0, "the last day");
  const now = Date.parse("2028-02-02T08:00:00Z");
  assert.equal(await expireCredits(d1, now), 1);
  assert.equal(await expireCredits(d1, now), 0, "once");
  assert.equal(await expireCredits(d1, now + 86400_000), 0, "nothing left of the old credit");
  assert.equal(await balance(d1), 15);
  assert.equal(q(db, "SELECT amount_micros FROM wallet_ledger WHERE kind = 'expiry'")[0].amount_micros, -20 * M);
  // Credit added after 1 Feb 2027: 12 months from when it was added
  assert.equal(await expireCredits(d1, Date.parse("2028-07-30T08:00:00Z")), 0, "August 2027's credit still valid in July 2028");
  assert.equal(await expireCredits(d1, Date.parse("2028-08-02T08:00:00Z")), 1);
  assert.equal(await balance(d1), 0);
});

await test("admin: an adjustment is booked with its reason and the admin; the overview and one wallet's view read the ledger", async () => {
  const { d1 } = freshDb();
  await credit(d1, 10);
  await adjustWallet(d1, { userId: "u1", usd: -2.5, reason: "refund on closing, part", actor: "web:jan@example.com" });
  await adjustWallet(d1, { userId: "u2", usd: 5, reason: "goodwill", actor: "token:abc" });
  const rows = await ledgerRows(d1, "u1");
  assert.equal(rows[0].kind, "adjustment");
  assert.equal(rows[0].actor, "web:jan@example.com");
  assert.equal(rows[0].note, "refund on closing, part");
  assert.equal(await balance(d1), 7.5);
  const o = await walletOverview(d1);
  assert.equal(o.wallets, 2);
  assert.equal(o.balanceUsd, 12.5);
  assert.deepEqual(o.top.map((t) => t.email), ["ada@acme.example", "bob@other.example"]);
  assert.equal(o.recent.length, 3);
  const v = await walletView(d1, "u1", { allowed: true, ledger: 200 });
  assert.equal(v.ledger.length, 2);
  assert.equal(dayOf(Date.now()).length, 10);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
