// Tests for pricing v3 (Firmkit company files: research/pricing-v3.md; src/platform/pricing.ts and
// what reads it): the billing part's flag (inert unset), the card gate, the shared free
// allowance, the auto-charge limits (an agent can't raise them; the
// founder's link or page can), purchase reservations against both limits,
// a failed recharge's grace and overdraft, the lifecycle's state, the
// builder share, domain prices at Cloudflare + 10%, the paywall's answer,
// and the subscribers' route (dry run, apply, refused without the billing
// part's flag).
// Stripe and Resend are faked; Node's SQLite stands in for D1 (a batch is
// one transaction, as on D1).
// Run: node scripts/check.mjs pricing
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// The second part first: its modules load in the order the worker needs
import "../src/late-part";
import { pricingV3BillingOn, pricingV3BillingStart, PRICING_V3_START, autoChargeOf, ownerGate, FREE_ALLOWANCE_USD, LIFECYCLE } from "../src/platform/pricing";
import { usageMarkupStart } from "../src/platform/usage";
import { CompanyWallet, allowanceOf, companyWalletState, drawAllowance, drawHold, walletNumbers } from "../src/capabilities/payments/wallet";
import { AGENT_SPEND, reservePurchase, sendReceipt, settleAgentPurchase, spendLimits } from "../src/capabilities/payments/agent-spend";
import { billingState, billingNotices } from "../src/capabilities/payments/billing-cycle";
import { creditBuilderShares, shareWindow } from "../src/capabilities/payments/builder-share";
import { TOPUP_KIND, rechargeFailed, rechargeNow, settlePayment } from "../src/capabilities/payments/wallet-stripe";
import { handleWalletLink, runWalletTool, type WalletCaller } from "../src/capabilities/payments/wallet-tools";
import { PAYWALL_KEY, expandPaywall, paywall } from "../src/platform/paywall";
import { v3Subscribers, v3SubscribersStripe, type OldPlan } from "../src/capabilities/payments/v3-subscribers";
import { syncMonthly } from "../src/capabilities/payments/monthly-topup";
import { setRatesForTests } from "../src/capabilities/ads/ads-fx";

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

const ROOT = process.env.OP_ROOT || process.cwd();
const M = 1_000_000;
const V3 = "2027-02-01T00:00:00Z";
const ON = { PRICING_V3_BILLING_FROM: "2020-01-01T00:00:00Z" };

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
    CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, active INTEGER, activated_at TEXT, created_at TEXT, last_used_at TEXT, brand TEXT);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, subscription_status TEXT, stripe_subscription_id TEXT, subscribed_company_count INTEGER);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT, ref TEXT);
    CREATE TABLE stripe_charge (charge_id TEXT PRIMARY KEY, company_id TEXT NOT NULL, mode TEXT NOT NULL, currency TEXT NOT NULL, captured INTEGER NOT NULL DEFAULT 0, refunded INTEGER NOT NULL DEFAULT 0, disputed_lost INTEGER NOT NULL DEFAULT 0, fee INTEGER, fee_refunded INTEGER NOT NULL DEFAULT 0, description TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE stripe_fee_rebate (company_id TEXT NOT NULL, mode TEXT NOT NULL, month TEXT NOT NULL, currency TEXT NOT NULL, rebated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (company_id, mode, month, currency));
    CREATE TABLE ad_invoice (company_id TEXT NOT NULL, period TEXT NOT NULL, fee_micros INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, PRIMARY KEY (company_id, period));
    CREATE TABLE domain_registration (id TEXT PRIMARY KEY, company_id TEXT, state TEXT);
    CREATE TABLE domain_payment (id TEXT PRIMARY KEY, registration_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, amount_cents INTEGER NOT NULL, cost_cents INTEGER, tax_cents INTEGER, created_at TEXT NOT NULL);
    INSERT INTO "user" (id, email, name) VALUES ('u1', 'ada@acme.example', 'Ada'), ('u2', 'bob@client.example', 'Bob'), ('ut', 'x@trial.invalid', 'Trial');
    INSERT INTO "company" (id, user_id, name, slug, active, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 1, '2026-01-01'), ('c2', 'u1', 'Beta', 'beta', 1, '2026-01-02'), ('c3', 'u1', 'Gamma', 'gamma', 1, '2026-01-03'), ('ct', 'ut', 'Trial co', 'trialco', 1, '2026-01-04');
    INSERT INTO user_billing (user_id, stripe_customer_id, subscription_status) VALUES ('u1', 'cus_ada', NULL), ('u2', 'cus_bob', 'active');
    INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl', 'Claude', '2026-01-01');
  `);
  for (const f of ["0030_company_usage.sql", "0031_usage_reconcile.sql", "0055_wallet.sql", "0094_pricing_v3.sql", "0095_monthly_topup.sql"]) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
const cardOn = (db: DatabaseSync, u = "u1", auto = 1) =>
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, auto_on, payment_method_id, card_label) VALUES (?, 'x', 'x', ?, 'pm_1', 'visa 4242') ON CONFLICT(user_id) DO UPDATE SET auto_on = excluded.auto_on, payment_method_id = 'pm_1'`).run(u, auto);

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

const companyDOs = { idFromName: (n: string) => n, get: () => ({ appWalletChanged: async () => ({ ok: true }) }) } as any;
const envOf = (d1: D1Database, extra: Record<string, unknown> = {}) =>
  ({ DB: d1, STRIPE_SECRET_KEY: "sk_test_v3", RESEND_API_KEY: "re_test", COMPANY_DO: companyDOs, RECONCILE_OK: "true", ...extra }) as any;

// ---------- The flag ----------

await test("the billing part's flag: unset, empty or not a time is off; a time is on from then", () => {
  assert.equal(pricingV3BillingStart({}), Infinity);
  assert.equal(pricingV3BillingOn({ PRICING_V3_BILLING_FROM: "" }), false);
  assert.equal(pricingV3BillingOn({ PRICING_V3_BILLING_FROM: "soon" }), false);
  assert.equal(pricingV3BillingOn(undefined), false);
  assert.equal(pricingV3BillingOn({ PRICING_V3_BILLING_FROM: V3 }, Date.parse(V3) - 1), false);
  assert.equal(pricingV3BillingOn({ PRICING_V3_BILLING_FROM: V3 }, Date.parse(V3)), true);
  assert.equal(usageMarkupStart({}), Infinity, "no mark-up without the billing part or USAGE_MARKUP_FROM");
  assert.equal(usageMarkupStart({ PRICING_V3_BILLING_FROM: V3 }), Date.parse(V3), "the billing part starts the mark-up");
  const wrangler = JSON.parse(readFileSync(join(ROOT, "wrangler.json"), "utf8"));
  const prod = wrangler.env?.prod?.vars ?? {};
  assert.equal(prod.PRICING_V3_BILLING_FROM, "2026-12-21T00:00:00Z", "Jan, 18 Dec 2026");
});

// ---------- The gate ----------

await test("grandfathered: the migration keeps every company whose owner's subscription (or trial) runs when v3 goes live; no one else", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL); CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT);
    INSERT INTO "company" VALUES ('ca', 'ua'), ('cb', 'ua'), ('cc', 'ub'), ('cd', 'uc');
    INSERT INTO user_billing VALUES ('ua', 'active'), ('ub', 'canceled');`);
  db.exec(readFileSync(join(ROOT, "migrations", "0094_pricing_v3.sql"), "utf8").replace(/^[\s\S]*?(CREATE TABLE IF NOT EXISTS v3_grandfather)/m, "$1"));
  assert.deepEqual(q(db, `SELECT company_id FROM v3_grandfather ORDER BY company_id`).map((r: any) => r.company_id), ["ca", "cb"]);
});

await test("the gate: a saved card with auto-recharge on, or a subscription still running; a card alone or auto-recharge alone isn't enough", async () => {
  const { db, d1 } = freshDb();
  assert.equal(await ownerGate(d1, "u1"), false);
  cardOn(db, "u1", 0);
  assert.equal(await ownerGate(d1, "u1"), false, "card, auto-recharge off");
  assert.deepEqual(await autoChargeOf(d1, "u1"), { ready: false, card: "visa 4242", autoRecharge: false, monthly: false });
  cardOn(db, "u1", 1);
  assert.equal(await ownerGate(d1, "u1"), true);
  assert.equal((await autoChargeOf(d1, "u1")).ready, true);
  assert.equal(await ownerGate(d1, "u2"), true, "subscribed until it ends");
  db.prepare("UPDATE wallet SET payment_method_id = NULL WHERE user_id = 'u1'").run();
  assert.equal(await ownerGate(d1, "u1"), false, "auto-recharge on without a card");
});

// ---------- The allowance ----------

await test(`the free allowance: $${FREE_ALLOWANCE_USD} a month per account, shared by its companies; draws at once never take more`, async () => {
  const { d1 } = freshDb();
  const month = "2027-03";
  const now = Date.parse("2027-03-10T00:00:00Z");
  const draws = await Promise.all([...Array(30)].map((_, i) => drawAllowance(d1, ["c1", "c2", "c3"][i % 3], month, 200_000, now)));
  const total = draws.reduce((a, b) => a + b, 0);
  assert.equal(total, FREE_ALLOWANCE_USD * M, "exactly the allowance, never more");
  assert.equal(await drawAllowance(d1, "c1", month, 200_000, now), 0, "empty");
  const a = await allowanceOf(d1, "u1", now);
  assert.equal(a.usd, FREE_ALLOWANCE_USD);
  assert.equal(a.leftUsd, 0);
  assert.equal(await drawAllowance(d1, "c1", "2027-04", 200_000, now), 200_000, "a new month, a new allowance");
});

// ---------- The limits: only the founder raises them ----------

const caller = (d1: D1Database, userId = "u1"): WalletCaller => ({
  userId,
  grantId: "g1",
  origin: "https://openpolsia.com",
  findCompany: async (ref) => ((await d1.prepare(`SELECT id, slug, name FROM "company" WHERE user_id = ? AND (id = ? OR slug = ?)`).bind(userId, String(ref), String(ref)).first()) as any) ?? null,
  note: async () => {}
});
const call = async (env: any, c: WalletCaller, args: Record<string, unknown>) => {
  const out = (await runWalletTool(env, c, "setWalletCap", args)) as any;
  return { isError: !!out.isError, json: JSON.parse(out.content[0].text) };
};

await test("limits: defaults $50 a purchase and $100 a month; an agent's call lowers at once but never raises (a link the founder clicks signed in, once)", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1, ON);
  const c = caller(d1);
  let l = await spendLimits(d1, "u1");
  assert.equal(l.purchaseCents, AGENT_SPEND.purchaseCents);
  assert.equal(l.purchaseCents, 5000);
  assert.equal(l.monthCents, LIFECYCLE.monthLimitUsd * 100);
  // Raising: nothing changes, a link
  let r = await call(env, c, { purchaseLimit: 500, monthlyLimit: 900 });
  assert.equal(r.isError, false);
  assert.ok(r.json.purchaseLimit.url && r.json.monthlyLimit.url);
  l = await spendLimits(d1, "u1");
  assert.equal(l.purchaseCents, 5000, "an agent's call alone never raises");
  assert.equal(l.monthCents, 10000);
  // Over the maximum: refused
  assert.equal((await call(env, c, { purchaseLimit: AGENT_SPEND.maxCents / 100 + 1 })).isError, true);
  // Lowering: at once
  r = await call(env, c, { purchaseLimit: 20 });
  assert.equal((await spendLimits(d1, "u1")).purchaseCents, 2000);
  // Raising back from 20 is a link again; the founder's click applies it
  r = await call(env, c, { purchaseLimit: 300 });
  const url = new URL(r.json.purchaseLimit.url);
  const auth = { api: { getSession: async ({ headers }: any) => (headers.get("x-user") ? { user: { id: headers.get("x-user") } } : null) } } as any;
  const req = (user: string | null, method = "GET", body?: string) => new Request(url, { method, headers: { ...(user ? { "x-user": user } : {}), "content-type": "application/x-www-form-urlencoded" }, ...(body ? { body } : {}) });
  assert.match(await (await handleWalletLink(req("u1"), env, url, auth)).text(), /up to \$300\.00 at a time/);
  assert.equal((await handleWalletLink(req("u2", "POST", "decision=confirm"), env, url, auth)).status, 404, "another account");
  assert.equal((await handleWalletLink(req(null, "POST", "decision=confirm"), env, url, auth)).status, 401, "signed out");
  assert.equal((await spendLimits(d1, "u1")).purchaseCents, 2000);
  assert.equal((await handleWalletLink(req("u1", "POST", "decision=confirm"), env, url, auth)).status, 200);
  assert.equal((await spendLimits(d1, "u1")).purchaseCents, 30000, "the founder's click");
  assert.equal((await handleWalletLink(req("u1", "POST", "decision=confirm"), env, url, auth)).status, 410, "once");
  // The monthly link also sets auto-recharge's month
  const m = new URL((await call(env, c, { monthlyLimit: 250 })).json.monthlyLimit.url);
  await handleWalletLink(new Request(m, { method: "POST", headers: { "x-user": "u1", "content-type": "application/x-www-form-urlencoded" }, body: "decision=confirm" }), env, m, auth);
  assert.equal((await spendLimits(d1, "u1")).monthCents, 25000);
  assert.equal(q(db, "SELECT auto_month_max_cents AS n FROM wallet WHERE user_id = 'u1'")[0].n, 25000);
});

await test("auto-recharge: an agent's call never raises its monthly maximum through the monthly limit; turning it on is the founder's click", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1, ON);
  const c = caller(d1);
  cardOn(db, "u1", 0);
  db.prepare(`UPDATE wallet SET auto_month_max_cents = 2000 WHERE user_id = 'u1'`).run();
  // The same monthly limit as now: nothing written
  await call(env, c, { monthlyLimit: 100 });
  assert.equal(q(db, "SELECT auto_month_max_cents AS n FROM wallet WHERE user_id = 'u1'")[0].n, 2000, "unchanged, never raised");
  // Lower than the limit but above the founder's $20: the maximum stays $20
  await call(env, c, { monthlyLimit: 60 });
  assert.equal(q(db, "SELECT auto_month_max_cents AS n FROM wallet WHERE user_id = 'u1'")[0].n, 2000);
  await call(env, c, { monthlyLimit: 15 });
  assert.equal(q(db, "SELECT auto_month_max_cents AS n FROM wallet WHERE user_id = 'u1'")[0].n, 1500, "lowered with it");
  // Turning auto-recharge on: a link
  const out = (await runWalletTool(env, c, "autoRecharge", { on: true, amount: 10 })) as any;
  const j = JSON.parse(out.content[0].text);
  assert.ok(!out.isError, out.content[0].text);
  assert.equal(j.on, false, "still off");
  assert.ok(j.turnOn?.url);
  assert.equal((await autoChargeOf(d1, "u1")).ready, false, "an agent's call alone never makes the account auto-charge ready");
  const url = new URL(j.turnOn.url);
  const auth = { api: { getSession: async ({ headers }: any) => (headers.get("x-user") ? { user: { id: headers.get("x-user") } } : null) } } as any;
  const res = await handleWalletLink(new Request(url, { method: "POST", headers: { "x-user": "u1", "content-type": "application/x-www-form-urlencoded" }, body: "decision=confirm" }), env, url, auth);
  assert.equal(res.status, 200);
  assert.equal((await autoChargeOf(d1, "u1")).ready, true, "the founder's click");
  // Without the billing part too: still a link
  const { db: db2, d1: d1b } = freshDb();
  cardOn(db2, "u1", 0);
  await runWalletTool(envOf(d1b), caller(d1b), "autoRecharge", { on: true });
  assert.equal((await autoChargeOf(d1b, "u1")).ready, false);
});

await test("the grace keeps apps running: in it, a wallet below zero isn't frozen; after it, it is; a paused account draws no hold", async () => {
  const { db, d1 } = freshDb();
  cardOn(db);
  const now = Date.now();
  const month = new Date(now).toISOString().slice(0, 7);
  const last = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 1, 5)).toISOString();
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, 't0', ?), ('u1', 'spend', ?, 's0', ?)`).run(30 * M, last, -30 * M, last);
  db.prepare(`UPDATE wallet SET recharge_failed_at = ? WHERE user_id = 'u1'`).run(new Date(now - 86400_000).toISOString());
  const d = await drawHold(d1, "c1", month, 20 * M, now, true);
  assert.ok(!("error" in d) && d.drew === 20 * M);
  assert.ok((await companyWalletState(d1, "c1", month, { v3: true, now })).available >= 0, "in the grace: not frozen");
  assert.ok((await companyWalletState(d1, "c1", month)).available < 0, "before the billing part the same numbers would freeze");
  assert.ok((await companyWalletState(d1, "c1", month, { v3: true, now: now + 8 * 86400_000 })).available < 0, "after the grace: frozen");
  // A paused account: draw() takes nothing
  const vals = new Map<string, string>();
  const usage = { walletValue: (k: string) => vals.get(k) ?? "", setWalletValue: (k: string, v: string | null) => (v === null ? vals.delete(k) : vals.set(k, v)) } as any;
  let drew = 0;
  const w = new CompanyWallet({ usage, db: () => ({ prepare: () => { drew++; throw new Error("no D1 call expected"); } }) as any, companyId: async () => "c1", v3: () => true, paused: async () => true });
  const st = { month, cost: 5, cap: 5, wallet: { cap: 50, held: 5, drawable: true } } as any;
  assert.equal(await w.draw(st, now), false);
  assert.equal(drew, 0);
});

// ---------- Reservations ----------

await test("purchases: refused without auto-charge, above the purchase limit or past the month's limit; many at once never pass the month's limit; a repeat is the same purchase", async () => {
  const { db, d1 } = freshDb();
  const base = { userId: "u1", companyId: "c1", kind: "domain" as const, what: "x.com" };
  let r = await reservePurchase(d1, { ...base, ref: "r0", cents: 1000 });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.reason, "not_ready");
  cardOn(db);
  r = await reservePurchase(d1, { ...base, ref: "r1", cents: 6000 });
  assert.equal(!r.ok && r.reason, "purchase_limit");
  // 30 at once of $40 against $100: two fit
  const many = await Promise.all([...Array(30)].map((_, i) => reservePurchase(d1, { ...base, ref: `m${i}`, cents: 4000 })));
  assert.equal(many.filter((x) => x.ok).length, 2);
  assert.ok(many.some((x) => !x.ok && x.reason === "month_limit"));
  const again = await reservePurchase(d1, { ...base, ref: "m0", cents: 100 });
  assert.equal(!again.ok && again.reason, "duplicate");
  // A fallback frees its part
  const first = many.find((x) => x.ok)! as { ok: true; id: string };
  await settleAgentPurchase(d1, first.id, "fallback", { reason: "declined" });
  assert.equal((await reservePurchase(d1, { ...base, ref: "after", cents: 4000 })).ok, true);
  // Wallet spend counts toward the same monthly limit
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES ('u1', 'spend', ?, 'c1', 's1', ?)`).run(-15 * M, new Date().toISOString());
  assert.equal((await spendLimits(d1, "u1")).spentCents, 9500);
  r = await reservePurchase(d1, { ...base, ref: "over", cents: 600 });
  assert.equal(!r.ok && r.reason, "month_limit");
  // A receipt once, only when charged
  const ok = (await reservePurchase(d1, { ...base, ref: "tiny", cents: 100 })) as { ok: true; id: string };
  const env = envOf(d1);
  assert.equal(await sendReceipt(env, ok.id), false, "not charged yet");
  await settleAgentPurchase(d1, ok.id, "charged", { paidWith: "card" });
  emails.length = 0;
  assert.equal(await sendReceipt(env, ok.id, { card: "Visa •••• 4242" }), true);
  assert.equal(await sendReceipt(env, ok.id), false, "once");
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /Receipt: x\.com, \$1\.00/);
  assert.match(emails[0].text, /Visa •••• 4242/);
});

// ---------- A failed recharge: grace, overdraft, pauses ----------

await test("a failed recharge under v3: auto-recharge stays on, one email, no retries until paid; 7 days of grace with an overdraft up to last month's spend (max $50); then paused; paid clears it", async () => {
  const { db, d1 } = freshDb();
  cardOn(db);
  const env = envOf(d1, ON);
  emails.length = 0;
  await rechargeFailed(env, "u1", "rc_1", "card_declined");
  await rechargeFailed(env, "u1", "rc_2", "card_declined");
  const w = q(db, "SELECT auto_on, recharge_failed_at FROM wallet WHERE user_id = 'u1'")[0];
  assert.equal(w.auto_on, 1, "stays on");
  assert.ok(w.recharge_failed_at);
  assert.equal(emails.length, 1, "one email at once");
  assert.match(emails[0].text, /keeps running for 7 days/);
  assert.equal(await rechargeNow(env, "u1"), "skipped", "the card isn't tried again until paid");
  // Last month: $80 spent; this month the balance is $0
  const now = Date.now();
  const last = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 1, 5)).toISOString();
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', ?, 't0', ?), ('u1', 'spend', ?, 's0', ?)`).run(80 * M, last, -80 * M, last);
  const month = new Date(now).toISOString().slice(0, 7);
  const d = await drawHold(d1, "c1", month, 70 * M, now, true);
  assert.ok(!("error" in d) && d.drew === 50 * M, "the overdraft: at most $50");
  assert.equal((await walletNumbers(d1, "u1")).available, -50 * M);
  let s = (await billingState(env, "u1", now))!;
  assert.equal(s.inGrace, true);
  assert.equal(s.adsStop, true, "ads stop at once");
  assert.equal(s.paused, false);
  s = (await billingState(env, "u1", now + 8 * 86400_000))!;
  assert.equal(s.paused, true, "after the grace");
  assert.match(s.why!, /grace ended/);
  // Before the billing part nothing of it: the same draw finds nothing
  const { db: db2, d1: d1b } = freshDb();
  db2.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'spend', ?, 's0', ?)`).run(-80 * M, last);
  const before = await drawHold(d1b, "c1", month, 10 * M, now, false);
  assert.ok("error" in before);
  // Paid (a top-up through Stripe's verified payment): cleared, all resumes
  const paid = { id: "pi_paid", status: "succeeded", currency: "usd", amount: 2000, amount_received: 2000, payment_method: null, metadata: { op_kind: TOPUP_KIND, user_id: "u1", credit_cents: "2000" } } as any;
  assert.equal(await settlePayment(env, "pi_paid", paid), true);
  assert.equal(q(db, "SELECT recharge_failed_at AS f FROM wallet WHERE user_id = 'u1'")[0].f, null);
  s = (await billingState(env, "u1", now + 8 * 86400_000))!;
  assert.equal(s.paused, false);
  assert.equal(s.failedAt, null);
  assert.equal(await billingState(envOf(d1, {}), "u1", now), null, "before the billing part: no state at all");
  // Before the billing part a failed recharge turns auto-recharge off, as it always did
  const { db: db3, d1: d1c } = freshDb();
  cardOn(db3);
  await rechargeFailed(envOf(d1c), "u1", "rc_9", "card_declined");
  assert.deepEqual(q(db3, "SELECT auto_on, recharge_failed_at AS f FROM wallet WHERE user_id = 'u1'")[0], { auto_on: 0, f: null });
});

await test("the monthly limit: 80% warns once, at the limit ads stop, at +10% the rest pauses; the notices go once per month", async () => {
  const { db, d1 } = freshDb();
  cardOn(db);
  const env = envOf(d1, ON);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const spend = (usd: number, ref: string) => db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES ('u1', 'spend', ?, 'c1', ?, ?)`).run(-usd * M, ref, at);
  spend(85, "a");
  let s = (await billingState(env, "u1", now))!;
  assert.equal(s.adsStop, false);
  emails.length = 0;
  await billingNotices(env, now);
  await billingNotices(env, now);
  assert.equal(emails.filter((e) => /80%/.test(e.subject)).length, 1);
  spend(20, "b");
  s = (await billingState(env, "u1", now))!;
  assert.equal(s.adsStop, true);
  assert.equal(s.paused, false, "$105 of $100: within +10%");
  await billingNotices(env, now);
  assert.equal(emails.filter((e) => /limit reached/.test(e.subject)).length, 1);
  spend(6, "c");
  s = (await billingState(env, "u1", now))!;
  assert.equal(s.paused, true, "$111: past +10%");
  assert.match(s.why!, /monthly spending limit/);
  assert.equal(await billingNotices(envOf(d1, {}), now).then((r) => r.sent), 0, "before the billing part: nothing");
});

// ---------- Builder share ----------

await test("builder share: the first handover records the builder (not an agent trial's claim); 50% of fee + markup + margins for 12 months, never before v3's start, credited once, never while the builder owns it again", async () => {
  const { db, d1 } = freshDb();
  setRatesForTests?.({ EUR: 1, USD: 1.1 } as any);
  db.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`).run();
  db.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = 'ct'`).run();
  db.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`).run();
  db.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`).run();
  const b = q(db, "SELECT * FROM company_builder");
  assert.equal(b.length, 1, "the trial's claim isn't a handover");
  assert.equal(b[0].builder_user_id, "u1", "the first handover only");
  db.prepare(`UPDATE company_builder SET handed_over_at = '2027-01-15T00:00:00.000Z'`).run();
  const env = { DB: d1 } as any;
  assert.equal(shareWindow("2027-01-15T00:00:00.000Z")![0], Date.parse("2027-01-15T00:00:00.000Z"));
  assert.equal(shareWindow("2026-11-01T00:00:00.000Z")![0], PRICING_V3_START, "a handover before 8 Dec: never before v3");
  // March 2027: a $100 sale with a $10 fee (USD), $4 markup, an ad fee of $6, a domain margin of $2
  db.prepare(`INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, fee, fee_refunded, created_at, updated_at) VALUES ('ch1', 'c1', 'live', 'usd', 10000, 1000, 0, '2027-03-03T00:00:00Z', 'x'), ('ch2', 'c1', 'test', 'usd', 10000, 1000, 0, '2027-03-03T00:00:00Z', 'x')`).run();
  db.prepare(`INSERT INTO stripe_fee_rebate (company_id, mode, month, currency, rebated) VALUES ('c1', 'live', '2027-03', 'usd', 80)`).run();
  db.prepare(`INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c1', '2027-03', '', 'markup_usd', 4)`).run();
  db.prepare(`INSERT INTO ad_invoice (company_id, period, fee_micros, status) VALUES ('c1', '2027-03', ?, 'paid')`).run(6 * M);
  db.prepare(`INSERT INTO domain_registration (id, company_id, state) VALUES ('dr1', 'c1', 'registered')`).run();
  db.prepare(`INSERT INTO domain_payment (id, registration_id, kind, state, amount_cents, cost_cents, created_at) VALUES ('dp1', 'dr1', 'renewal', 'succeeded', 1200, 1000, '2027-03-09T00:00:00Z')`).run();
  const r = await creditBuilderShares(env, { month: "2027-03", now: Date.parse("2027-04-06T00:00:00Z") });
  assert.equal(r.credited, 1);
  assert.equal(r.micros, 9 * M, "50% of $18: the fee less Stripe's cost ($3.20) and the bracket refund ($0.80), $4 markup, $6 ad fee, $2 domain margin");
  assert.equal((await creditBuilderShares(env, { month: "2027-03", now: Date.parse("2027-04-07T00:00:00Z") })).credited, 0, "once");
  assert.equal(q(db, "SELECT SUM(amount_micros) AS n FROM wallet_ledger WHERE user_id = 'u1' AND kind = 'builder_share'")[0].n, 9 * M);
  // Not in the window (2028-02: past 12 months)
  db.prepare(`INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c1', '2028-02', '', 'markup_usd', 4)`).run();
  assert.equal((await creditBuilderShares(env, { month: "2028-02", now: Date.parse("2028-03-06T00:00:00Z") })).micros, 0);
  // The builder owns it again: nothing
  db.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`).run();
  db.prepare(`INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c1', '2027-05', '', 'markup_usd', 4)`).run();
  assert.equal((await creditBuilderShares(env, { month: "2027-05", now: Date.parse("2027-06-06T00:00:00Z") })).credited, 0);
});

// ---------- The paywall and the handover ----------

await test("the paywall: the card gate, no trial and no price", async () => {
  const out = { error: "x", ...paywall("server_code") };
  const answer = { content: [{ type: "text", text: JSON.stringify(out) }], isError: true } as any;
  const v3 = await expandPaywall(answer, { origin: "https://openpolsia.com" });
  const j = JSON.parse(v3.answer.content[0].text);
  assert.equal(v3.feature, "server_code");
  assert.match(j[PAYWALL_KEY].why, /saved card with a monthly top-up or auto-recharge/);
  assert.ok(j[PAYWALL_KEY].card && !j[PAYWALL_KEY].trial && !j[PAYWALL_KEY].subscribe);
  assert.doesNotMatch(JSON.stringify(j), /trial|Company plan|\$20/);
});

// ---------- The public pages ----------

await test("pages: every marker and block resolved, no plan, trial or plan price on /pricing; the allowance and + 10% shown; Stripe never asked for the plan's price", async () => {
  const { renderPricePage } = await import("../src/platform/pages/price-pages");
  let asked = 0;
  const env = { ...ON, STRIPE_SECRET_KEY: "", STRIPE_PRICE_COMPANY: "", FEE_FLAT_FROM: "2020-01-01T00:00:00Z" } as any;
  const realF = globalThis.fetch;
  globalThis.fetch = (async (i: any, init?: any) => (String(i?.url ?? i).includes("api.stripe.com") ? (asked++, new Response("{}", { status: 500 })) : realF(i, init))) as typeof fetch;
  try {
    for (const page of ["pricing", "terms", "docs"]) {
      const html = await renderPricePage(`/${page}`, readFileSync(join(ROOT, "public", `${page}.html`), "utf8"), env);
      assert.doesNotMatch(html, /\{\{|<!--if:|<!--\/if:/, `${page}: all resolved`);
      if (page === "pricing") {
        // (the FAQ for former subscribers names the old plan on purpose)
        const plan = html.replace(/<summary>I had the Company plan[\s\S]*?<\/details>/g, "").replace(/"I had the Company plan[\s\S]*?"text": "[^"]*"/g, "").match(/.{0,100}(Company plan|free trial|3-day|per company \/ month).{0,60}/i);
        assert.equal(plan, null, `no plan on /pricing: ${plan?.[0]}`);
        assert.match(html, /\$2/);
        assert.match(html, /10%/);
      }
    }
  } finally {
    globalThis.fetch = realF;
  }
  assert.equal(asked, 0);
});

// ---------- The subscribers' route ----------

await test("old plans to monthly top-ups: the table changes nothing; one at a time, at the amount seen, before the prices start too; a trial ends, a cancelled one is left alone", async () => {
  const { db, d1 } = freshDb();
  db.exec(readFileSync(join(ROOT, "migrations/0087_notices.sql"), "utf8"));
  db.prepare(`UPDATE "company" SET active = 0 WHERE id = 'c2'`).run();
  db.prepare(`INSERT INTO user_billing (user_id, stripe_customer_id, subscription_status) VALUES ('u3', 'cus_trial', 'active') ON CONFLICT(user_id) DO UPDATE SET stripe_customer_id = 'cus_trial'`).run();
  db.prepare(`UPDATE user_billing SET stripe_subscription_id = 'sub_a', subscription_status = 'active' WHERE stripe_customer_id = 'cus_ada'`).run();
  const plan = (id: string, customer: string, o: Partial<OldPlan> = {}, quantity = 1): OldPlan => ({
    id, customer, status: "active", paused: true, ending: false, discount: false, next: Date.parse("2027-01-09T00:00:00Z") / 1000, card: "pm_" + id, ...o,
    item: { id: "si_" + id, quantity, price: { id: "price_50", product: "prod_company", unitAmount: 5000, currency: "usd", interval: "month", intervalCount: 1 } }
  });
  let plans = [plan("sub_a", "cus_ada", {}, 2), plan("sub_t", "cus_trial", { status: "trialing" }), plan("sub_c", "cus_bob", { ending: true }), plan("sub_x", "cus_nobody")];
  const did: string[] = [];
  const keep = { ...v3SubscribersStripe };
  v3SubscribersStripe.product = async () => "prod_company";
  v3SubscribersStripe.subscriptions = async () => plans;
  v3SubscribersStripe.lastPaidCents = async () => 10000;
  v3SubscribersStripe.cancelAtPeriodEnd = async (_e, id) => void did.push(`end ${id}`);
  v3SubscribersStripe.toTopup = async (_e, s, userId, cents) => {
    did.push(`top-up ${s.id} ${userId} ${cents} ${s.card}`);
    plans = plans.filter((p) => p.id !== s.id);
    return { id: s.id, customer: s.customer, status: "active", paused: false, userId, itemId: s.item.id, cents, product: "op_wallet_monthly_topup", next: s.next, card: { id: s.card!, label: "visa 4242", fingerprint: "fp_" + s.id } };
  };
  try {
    const off = { DB: d1, STRIPE_SECRET_KEY: "sk", STRIPE_PRICE_COMPANY: "price_50" } as any;
    const env = { ...off, PRICING_V3_BILLING_FROM: "2099-01-01T00:00:00Z" };
    const how = async (e = env) => Object.fromEntries((await v3Subscribers(e)).rows.map((r) => [r.subscription, r.action]));
    assert.deepEqual(await how(), { sub_a: "top-up", sub_t: "end", sub_c: "skip", sub_x: "skip" });
    const a = (await v3Subscribers(env)).rows.find((r) => r.subscription === "sub_a")!;
    assert.deepEqual([a.cents, a.nextChargeOn, a.paused], [10000, "2027-01-09", true]);
    assert.match((await v3Subscribers(env, { subscription: "sub_a", action: "top-up", cents: 5000 })).error!, /It changed/);
    assert.match((await v3Subscribers(env, { subscription: "sub_c", action: "top-up", cents: 5000 })).error!, /cancelled already/);
    assert.match((await v3Subscribers(env, { subscription: "sub_t", action: "top-up", cents: 5000 })).error!, /It changed/, "ends now, seen as a top-up");
    assert.deepEqual(did, [], "nothing so far");
    assert.deepEqual((await v3Subscribers(env, { subscription: "sub_a", action: "top-up", cents: 10000 })).done, { subscription: "sub_a", action: "top-up", nextChargeOn: "2027-01-09" });
    await v3Subscribers(env, { subscription: "sub_t", action: "end", cents: 5000 });
    assert.match((await v3Subscribers(env, { subscription: "sub_a", action: "top-up", cents: 10000 })).error!, /Not on the old plan/, "a second click");
    assert.deepEqual(did, ["top-up sub_a u1 10000 pm_sub_a", "end sub_t"]);
    assert.deepEqual({ ...q(db, `SELECT subscription_id, amount_cents, status FROM monthly_topup WHERE user_id = 'u1'`)[0] }, { subscription_id: "sub_a", amount_cents: 10000, status: "active" });
    assert.deepEqual({ ...q(db, `SELECT subscription_status AS s, stripe_subscription_id AS id FROM user_billing WHERE user_id = 'u1'`)[0] }, { s: "cancelled", id: null }, "no plan any more");
    assert.equal(q(db, `SELECT active FROM "company" WHERE id = 'c2'`)[0].active, 1);
    assert.equal((await autoChargeOf(d1, "u1")).ready, true, "the card gate stays open: nothing of theirs stops");
    assert.equal(q(db, `SELECT purchase_limit_cents AS c FROM wallet WHERE user_id = 'u1'`)[0].c, 0, "their AI buys nothing on the saved card without their yes");
    // The click died after Stripe's change: Stripe's event puts our records right
    db.prepare(`UPDATE user_billing SET subscription_status = 'active', stripe_subscription_id = 'sub_a' WHERE user_id = 'u1'`).run();
    await syncMonthly(env, "sub_a", Date.now(), { id: "sub_a", customer: "cus_ada", status: "active", paused: false, userId: "u1", itemId: "si", cents: 10000, product: "op_wallet_monthly_topup", next: null, card: null });
    assert.equal(q(db, `SELECT stripe_subscription_id AS id FROM user_billing WHERE user_id = 'u1'`)[0].id, null);
    // One with a top-up already: the plan only ends, never two charges
    plans = [plan("sub_b", "cus_ada")];
    assert.equal((await how()).sub_b, "end");
  } finally {
    Object.assign(v3SubscribersStripe, keep);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
