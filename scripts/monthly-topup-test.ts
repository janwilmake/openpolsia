// Tests for the monthly top-up, the card-save bonus and credit as lots
// (monthly-topup.ts, credit-lots.ts; Jan, 8 Dec 2026): lots spent oldest
// first and their expiry (12 months; credit from before 1 Feb 2027
// counted from then: the terms of 2027-02-01), the refund of paid credit
// only, the bonus once per account and card, the subscription mirrored
// from Stripe's webhook (never taken for the Company plan), the first
// charge 3 days after the bonus or when it is used up, the invoice
// credited once, the card gate, the wallet tool's monthlyTopUp (the agent
// can't start or raise it), the link (/billing?monthly=N: straight to
// Checkout with the trial, never a subscription from a GET), the founder's
// own start on /billing (no trial), the expiry email, and /pricing's three
// options.
// Stripe and Resend are faked; Node's SQLite stands in for D1.
// Run: node scripts/check.mjs wallet
import { mandateAsk, mandateMetadata } from "../src/capabilities/payments/agent-mandate";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { addMonths, creditLots, expiringSoon, expiryRule, refundableOf, type LedgerLine } from "../src/capabilities/payments/credit-lots";
import { MONTHLY, MONTHLY_KIND, MONTHLY_LINK_CHECKOUTS_PER_DAY, changeMonthly, firstChargeAt, grantCardBonus, invoiceOf, monthlyCheckoutParams, monthlyLinkCheckout, monthlyStripe, setMonthlyByFounder, subOf, type MonthlySub } from "../src/capabilities/payments/monthly-topup";
import { handleBillingPage } from "../src/mcp/mcp-account";
import { expireCredits, walletNumbers } from "../src/capabilities/payments/wallet";
import { TOPUP_KIND, handleWalletEvent, settlePayment, walletCheck, walletStripe } from "../src/capabilities/payments/wallet-stripe";
import { runWalletTool, type WalletCaller } from "../src/capabilities/payments/wallet-tools";
import { autoChargeOf, ownerGate } from "../src/platform/pricing";
import { walletRefundPlan } from "../src/platform/account";
import { expiryNotices } from "../src/capabilities/payments/billing-cycle";
import { renderPricePage } from "../src/platform/pages/price-pages";
import { brandText, brandOfHost } from "../src/platform/brand";
import { DEFAULT_BRAND } from "../src/platform/brand";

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
const DAY = 86_400_000;
/** Before the billing part (PRICING_V3_BILLING_FROM unset) */
const V3 = {};
const NOTICE = "2027-02-01T00:00:00Z";
const BILLING = { PRICING_V3_BILLING_FROM: NOTICE };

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
    runNow: () => {
      // RETURNING statements in a batch: run them as a read
      if (/\bRETURNING\b/i.test(sql)) {
        const rows = db.prepare(sql).all(...args) as any[];
        return { meta: { changes: rows.length }, results: rows };
      }
      return exec(sql, args);
    }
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
    INSERT INTO "user" (id, email, name) VALUES ('u1', 'ada@acme.example', 'Ada'), ('u2', 'bob@client.example', 'Bob');
    INSERT INTO "company" (id, user_id, name, slug, active, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 1, '2026-01-01');
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_ada'), ('u2', 'cus_bob');
  `);
  for (const f of ["0030_company_usage.sql", "0031_usage_reconcile.sql", "0055_wallet.sql", "0094_pricing_v3.sql", "0095_monthly_topup.sql", "0065_domain_sales.sql", "0070_company_identity.sql"]) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
const ledger = (db: DatabaseSync, u: string, kind: string, usd: number, at: string, stripe: string | null = null) =>
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(u, kind, Math.round(usd * M), `${kind}:${Math.random()}`, stripe, at);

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
  ({ DB: d1, STRIPE_SECRET_KEY: "sk_test_monthly", RESEND_API_KEY: "re_test", COMPANY_DO: companyDOs, RECONCILE_OK: "true", BETTER_AUTH_URL: "https://openpolsia.com", ...V3, ...extra }) as any;

// ---------- A fake Stripe for the subscription ----------

const calls: { op: string; id?: string; params?: any; key?: string }[] = [];
const subs = new Map<string, any>();
const invoices = new Map<string, any>();
const sub = (o: Partial<MonthlySub> & { id: string; userId: string }): MonthlySub => ({
  customer: "cus_ada",
  status: "trialing",
  paused: false,
  itemId: "si_1",
  cents: 5000,
  product: "op_wallet_monthly_topup",
  next: Math.floor((Date.now() + 3 * DAY) / 1000),
  card: { id: "pm_card", label: "Visa •••• 4242", fingerprint: "fp_a" },
  ...o
});
monthlyStripe.product = async () => "op_wallet_monthly_topup";
monthlyStripe.retrieve = async (_env, id) => {
  calls.push({ op: "retrieve", id });
  const s = subs.get(id);
  if (!s) throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
  return s;
};
monthlyStripe.update = async (_env, id, params) => {
  calls.push({ op: "update", id, params });
  const s = { ...subs.get(id) };
  if (params.trial_end === "now") (s.status = "active"), (s.next = Math.floor((Date.now() + 30 * DAY) / 1000));
  if (params.pause_collection !== undefined) s.paused = params.pause_collection !== "";
  if (params.items) s.cents = params.items[0].price_data.unit_amount;
  subs.set(id, s);
  return s;
};
monthlyStripe.cancel = async (_env, id) => {
  calls.push({ op: "cancel", id });
  subs.set(id, { ...subs.get(id), status: "canceled" });
};
let beforeSays: string | null = null;
monthlyStripe.before = async (_env, customer) => (calls.push({ op: "before", params: { customer } } as any), beforeSays);
let createFails: Error | null = null;
let createWaits: Promise<void> | null = null;
monthlyStripe.create = async (_env, params, key) => {
  if (createWaits) await createWaits;
  if (createFails) throw createFails;
  calls.push({ op: "create", params, key });
  const s = sub({ id: `sub_${subs.size + 1}`, userId: params.metadata.user_id, status: params.trial_end ? "trialing" : "active", cents: params.items[0].price_data.unit_amount, card: { id: params.default_payment_method, label: "visa 4242", fingerprint: null } });
  subs.set(s.id, s);
  return s;
};
monthlyStripe.checkout = async (_env, params) => {
  calls.push({ op: "checkout", params });
  return "https://checkout.stripe.com/c/pay/cs_test_monthly";
};
monthlyStripe.invoice = async (_env, id) => {
  calls.push({ op: "invoice", id });
  return invoices.get(id);
};
const event = (type: string, object: any) => ({ type, data: { object } });

// ---------- Lots ----------

const line = (id: number, kind: string, usd: number, at: string, stripe: string | null = null): LedgerLine => ({ id, kind, amount_micros: Math.round(usd * M), stripe_id: stripe, created_at: at });
const OLD = { validMonths: 24, floor: null }; // creditLots with another rule (the walk doesn't depend on it)

await test("lots: spending takes the oldest first; a refund its own payment's lot; a charge given back returns to where it came from; holds last", () => {
  const lots = creditLots(
    [
      line(1, "card_bonus", 5, "2026-01-01T00:00:00Z"),
      line(2, "topup", 20, "2026-02-01T00:00:00Z", "pi_a"),
      line(3, "monthly", 50, "2026-03-01T00:00:00Z", "pi_b"),
      line(4, "spend", -8, "2026-03-02T00:00:00Z"),
      line(5, "refund", -10, "2026-03-03T00:00:00Z", "pi_b"),
      line(6, "phone", -2, "2026-03-04T00:00:00Z"),
      line(7, "phone", 2, "2026-03-04T00:00:01Z")
    ],
    OLD,
    3 * M
  );
  const left = Object.fromEntries(lots.map((l) => [l.kind, l.left / M]));
  // spend 8: bonus 5 + topup 3; refund 10 of pi_b's own lot; the phone's 2 given back to the topup; holds 3 from the topup
  assert.deepEqual(left, { card_bonus: 0, topup: 14, monthly: 40 });
  assert.equal(lots[0].expiresAt, "2028-01-01T00:00:00.000Z", "24 months as before");
});

await test("lots: a charge given back returns to what spending took, never to a refund's take", () => {
  const lots = creditLots(
    [
      line(1, "card_bonus", 5, "2026-01-01T00:00:00Z"),
      line(2, "topup", 20, "2026-01-02T00:00:00Z", "pi_a"),
      line(3, "phone", -2, "2026-01-03T00:00:00Z"),
      line(4, "refund", -10, "2026-01-04T00:00:00Z", "pi_a"),
      line(5, "phone", 2, "2026-01-05T00:00:00Z")
    ],
    OLD
  );
  assert.deepEqual(Object.fromEntries(lots.map((l) => [l.kind, l.left / M])), { card_bonus: 5, topup: 10 });
});

await test("lots: a balance below zero is paid by the next credit; the 31st plus a month is the month's last day", () => {
  const lots = creditLots([line(1, "dispute", -4, "2026-01-01T00:00:00Z"), line(2, "topup", 10, "2026-01-02T00:00:00Z", "pi_x")], OLD);
  assert.equal(lots[0].left, 6 * M);
  assert.equal(addMonths("2026-01-31T10:00:00.000Z", 1), "2026-02-28T10:00:00.000Z");
});

await test("the rule: 12 months, and credit from before 1 Feb 2027 counts from then (flags or not)", () => {
  const rule = expiryRule();
  assert.deepEqual(rule, { validMonths: 12, floor: "2027-02-01T00:00:00.000Z" });
  assert.deepEqual(expiryRule(BILLING), rule);
  const lots = creditLots([line(1, "topup", 10, "2025-06-01T00:00:00Z", "pi_old"), line(2, "monthly", 50, "2027-03-05T00:00:00Z", "pi_new")], rule);
  assert.equal(lots[0].at, NOTICE.replace("Z", ".000Z").replace(".000.000", ".000"));
  assert.equal(lots[0].expiresAt, "2028-02-01T00:00:00.000Z");
  assert.equal(lots[1].expiresAt, "2028-03-05T00:00:00.000Z");
  const soon = expiringSoon(lots, Date.parse("2028-01-10T00:00:00Z"));
  assert.equal(soon.micros, 10 * M);
  assert.equal(soon.first, "2028-02-01T00:00:00.000Z");
});

await test("refundable: paid lots left and not expired, per payment, newest first; bonus, subscriber credit and adjustments never", () => {
  const lots = creditLots(
    [
      line(1, "topup", 10, "2026-01-01T00:00:00Z", "pi_a"),
      line(2, "card_bonus", 5, "2026-01-02T00:00:00Z"),
      line(3, "plan_credit", 40, "2026-01-03T00:00:00Z"),
      line(4, "monthly", 50, "2026-02-01T00:00:00Z", "pi_m"),
      line(5, "spend", -12, "2026-02-02T00:00:00Z"),
      line(6, "adjustment", 3, "2026-02-03T00:00:00Z")
    ],
    OLD
  );
  assert.deepEqual(refundableOf(lots, Date.parse("2026-03-01T00:00:00Z")), [{ stripe_id: "pi_m", credit: 50 * M, micros: 50 * M }], "the topup and the bonus were spent first");
  assert.deepEqual(refundableOf(lots, Date.parse("2028-02-02T00:00:00Z")), [], "expired: nothing");
});

await test("the account's refund plan (account deletion): the subscribers' credit is no longer refunded as if bought", async () => {
  const { db, d1 } = freshDb();
  ledger(db, "u1", "topup", 20, "2026-01-01T00:00:00Z", "pi_a");
  ledger(db, "u1", "spend", -20, "2026-01-05T00:00:00Z");
  ledger(db, "u1", "plan_credit", 40, "2026-02-01T00:00:00Z");
  ledger(db, "u1", "card_bonus", 5, "2026-02-02T00:00:00Z");
  ledger(db, "u1", "monthly", 50, "2026-03-01T00:00:00Z", "pi_m");
  ledger(db, "u1", "spend", -30, "2026-03-02T00:00:00Z");
  const plan = await walletRefundPlan(d1, "u1", V3, Date.parse("2026-03-10T00:00:00Z"));
  // spend 30: plan_credit 30; left: plan 10, bonus 5, monthly 50 → only the monthly's 50
  assert.equal(plan.micros, 50 * M);
  assert.deepEqual(plan.payments.map((p) => p.stripe_id), ["pi_m"]);
});

// ---------- Credit on ads (CREDIT_TO_ADS) when its payment is refunded or disputed ----------

const lines = (...l: [kind: string, usd: number, pi?: string][]): LedgerLine[] => l.map(([kind, usd, pi], i) => ({ id: i + 1, kind, amount_micros: usd * M, stripe_id: pi ?? null, created_at: new Date(Date.parse("2027-03-01T00:00:00Z") + i * 60_000).toISOString() }));
const AT = Date.parse("2027-04-01T00:00:00Z");
const leftOf = (l: LedgerLine[]) => creditLots(l, expiryRule()).map((x) => [x.stripeId ?? x.kind, x.left / M]);

await test("credit on ads whose payment was refunded comes back to the credit that refund took instead", () => {
  // A refunded in full while $50 of it was on ads: B covered that, so the $50 is B's
  assert.deepEqual(leftOf(lines(["topup", 100, "A"], ["topup", 100, "B"], ["ads_balance", -50], ["refund", -100, "A"], ["ads_balance", 50])), [["A", 0], ["B", 100]]);
  // A bonus covered it: what comes back is bonus again, never refundable or ads money
  const g = lines(["topup", 50, "A"], ["card_bonus", 50], ["ads_balance", -50], ["dispute", -50, "A"], ["ads_balance", 50]);
  assert.deepEqual(leftOf(g), [["A", 0], ["card_bonus", 50]]);
  assert.equal(refundableOf(creditLots(g, expiryRule()), AT).length, 0);
  // Nothing covered it: what comes back pays the balance below zero
  assert.deepEqual(leftOf(lines(["topup", 50, "A"], ["ads_balance", -50], ["refund", -50, "A"], ["ads_balance", 50])), [["A", 0]]);
  // ... or a later top-up paid it: then it is that one's
  assert.deepEqual(leftOf(lines(["topup", 50, "A"], ["ads_balance", -50], ["refund", -50, "A"], ["topup", 80, "C"], ["ads_balance", 50])), [["A", 0], ["C", 80]]);
  // ... or a charge given back paid it: the lot of that charge
  assert.deepEqual(leftOf(lines(["topup", 50, "A"], ["topup", 20, "B"], ["ads_balance", -50], ["phone", -20], ["refund", -50, "A"], ["phone", 20], ["ads_balance", 50])), [["A", 0], ["B", 20]]);
  // The rest of a partial refund stays A's
  assert.deepEqual(leftOf(lines(["topup", 100, "A"], ["topup", 100, "B"], ["ads_balance", -80], ["refund", -50, "A"], ["ads_balance", 80])), [["A", 50], ["B", 100]]);
});

await test("credit on ads, random ledgers: the lots add up to the balance, and no payment has more refundable than it paid less what was refunded or disputed", () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  let cases = 0;
  for (let run = 0; run < 4000; run++) {
    const l: LedgerLine[] = [];
    const add = (kind: string, usd: number, pi: string | null = null) => l.push({ id: l.length + 1, kind, amount_micros: usd * M, stripe_id: pi, created_at: new Date(Date.parse("2027-03-01T00:00:00Z") + l.length * 60_000).toISOString() });
    const paid = new Map<string, number>(); // what Stripe can still give back of each
    let onAds = 0;
    for (let step = 0; step < 14; step++) {
      const lots = creditLots(l, expiryRule());
      const k = rnd(7);
      if (k <= 1) {
        const usd = 10 + rnd(9) * 10;
        paid.set(`pi_${l.length}`, usd);
        add("topup", usd, `pi_${l.length}`);
      } else if (k === 2) add("card_bonus", 10 + rnd(4) * 10);
      else if (k === 3) add("spend", -(5 + rnd(12) * 5));
      else if (k === 4) {
        const free = Math.min(refundableOf(lots, AT).reduce((n, p) => n + p.micros, 0) / M, l.reduce((n, x) => n + x.amount_micros, 0) / M);
        if (free >= 5) {
          const usd = 5 * (1 + rnd(Math.floor(free / 5)));
          add("ads_balance", -usd);
          onAds += usd;
        }
      } else if (k === 5 && onAds) {
        const usd = 5 * (1 + rnd(onAds / 5));
        add("ads_balance", usd);
        onAds -= usd;
      } else if (k === 6) {
        const open = [...paid].filter(([, n]) => n > 0);
        if (!open.length) continue;
        const [pi, n] = open[rnd(open.length)];
        const usd = rnd(2) ? n : 5 * (1 + rnd(n / 5));
        paid.set(pi, n - usd);
        add(rnd(2) ? "refund" : "dispute", -usd, pi);
      }
      const after = creditLots(l, expiryRule());
      const sum = after.reduce((n, x) => n + x.left, 0);
      const balance = l.reduce((n, x) => n + x.amount_micros, 0);
      // (below zero, nothing is left)
      assert.equal(sum, Math.max(0, balance), JSON.stringify(l.map((x) => [x.kind, x.amount_micros / M, x.stripe_id])));
      for (const p of refundableOf(after, AT)) assert.ok(p.micros / M <= paid.get(p.stripe_id)!, `${p.stripe_id}: ${p.micros / M} of ${paid.get(p.stripe_id)}: ${JSON.stringify(l.map((x) => [x.kind, x.amount_micros / M, x.stripe_id]))}`);
      cases++;
    }
  }
  assert.ok(cases > 30_000);
});

// ---------- Expiry ----------

await test("expiry: old credit that was on ads while newer credit was spent expires once it is back; moving it isn't spending", async () => {
  const { db, d1 } = freshDb();
  ledger(db, "u1", "topup", 20, "2027-03-01T00:00:00Z", "pi_a");
  ledger(db, "u1", "ads_balance", -20, "2027-04-01T00:00:00Z");
  ledger(db, "u1", "topup", 100, "2027-05-01T00:00:00Z", "pi_b");
  ledger(db, "u1", "spend", -100, "2027-06-01T00:00:00Z");
  ledger(db, "u1", "ads_balance", 20, "2027-07-01T00:00:00Z");
  assert.equal(await expireCredits(d1, Date.parse("2028-03-02T03:00:00Z"), BILLING), 1);
  assert.equal((await walletNumbers(d1, "u1")).balance, 0);
  // Newer paid credit on ads (taken from the oldest lot there is, which is all spent): the old credit still expires
  const two = freshDb();
  ledger(two.db, "u1", "card_bonus", 20, "2027-03-01T00:00:00Z");
  ledger(two.db, "u1", "topup", 50, "2027-09-01T00:00:00Z", "pi_c");
  ledger(two.db, "u1", "ads_balance", -50, "2027-10-01T00:00:00Z");
  assert.equal(await expireCredits(two.d1, Date.parse("2028-03-02T03:00:00Z"), BILLING), 1, "the bonus stayed in the wallet");
  assert.equal((await walletNumbers(two.d1, "u1")).balance, 0);
});

await test("expiry: 12 months per lot, oldest first; credit from before 1 Feb 2027 not before 1 Feb 2028; once a day", async () => {
  const { db: db2, d1: d2 } = freshDb();
  ledger(db2, "u1", "topup", 30, "2025-01-01T00:00:00Z", "pi_a");
  ledger(db2, "u1", "spend", -10, "2025-02-01T00:00:00Z");
  ledger(db2, "u1", "monthly", 50, "2027-03-01T00:00:00Z", "pi_m");
  // The old $20 counts from 2027-02-01, so nothing before 2028-02-01 (also without the billing flag)
  assert.equal(await expireCredits(d2, Date.parse("2027-01-15T03:00:00Z"), V3), 0, "24 months after 2025-01-01, but counted from 1 Feb 2027");
  assert.equal(await expireCredits(d2, Date.parse("2027-06-01T03:00:00Z"), BILLING), 0);
  assert.equal(await expireCredits(d2, Date.parse("2028-01-31T03:00:00Z"), BILLING), 0);
  assert.equal(await expireCredits(d2, Date.parse("2028-02-02T03:00:00Z"), BILLING), 1);
  assert.equal(q(db2, `SELECT SUM(amount_micros) AS n FROM wallet_ledger WHERE kind = 'expiry'`)[0].n, -20 * M);
  assert.equal(await expireCredits(d2, Date.parse("2028-02-02T05:00:00Z"), BILLING), 0, "once a day");
  assert.equal(await expireCredits(d2, Date.parse("2028-02-03T03:00:00Z"), BILLING), 0, "nothing old left: not even read");
  // The monthly lot a year after it was added
  assert.equal(await expireCredits(d2, Date.parse("2028-03-02T03:00:00Z"), BILLING), 1);
  assert.equal((await walletNumbers(d2, "u1")).balance, 0);
});

await test("the expiry email: 30 days before, once per account and month, only under the notice", async () => {
  const { db, d1 } = freshDb();
  ledger(db, "u1", "topup", 30, "2025-01-01T00:00:00Z", "pi_a");
  emails.length = 0;
  const env = envOf(d1, BILLING);
  assert.equal(await expiryNotices(env, Date.parse("2027-12-01T08:00:00Z"), "https://openpolsia.com/billing"), 0, "more than 30 days before");
  assert.equal(await expiryNotices(env, Date.parse("2028-01-05T08:00:00Z"), "https://openpolsia.com/billing"), 1);
  assert.match(emails[0].subject, /\$30\.00 of your credit expires on 2028-02-01/);
  assert.match(emails[0].text, /valid 12 months/);
  assert.equal(await expiryNotices(env, Date.parse("2028-01-06T08:00:00Z"), "https://openpolsia.com/billing"), 0, "once");
});

// ---------- The bonus ----------

await test("the card-save bonus: $5 once per account and once per card; none without a fingerprint", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  assert.equal(await grantCardBonus(env, "u1", null), false, "no fingerprint");
  assert.equal(await grantCardBonus(env, "u1", "fp_a"), true);
  assert.equal(await grantCardBonus(env, "u1", "fp_b"), false, "one per account");
  assert.equal(await grantCardBonus(env, "u2", "fp_a"), false, "the same card on another account");
  assert.equal(await grantCardBonus(env, "u2", "fp_c"), true);
  assert.deepEqual(q(db, `SELECT user_id, kind, amount_micros FROM wallet_ledger ORDER BY user_id`), [
    { user_id: "u1", kind: "card_bonus", amount_micros: 5 * M },
    { user_id: "u2", kind: "card_bonus", amount_micros: 5 * M }
  ]);
});

await test("a top-up that saves the account's first card brings the bonus; a later card none", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const pi = (id: string, fp: string) => ({
    id,
    status: "succeeded",
    amount_received: 1000,
    currency: "usd",
    metadata: { op_kind: TOPUP_KIND, user_id: "u1", credit_cents: "1000" },
    customer: "cus_ada",
    setup_future_usage: "off_session",
    payment_method: { id: `pm_${fp}`, card: { brand: "visa", last4: "4242", fingerprint: fp } }
  });
  await settlePayment(env, "pi_1", pi("pi_1", "fp_1") as any);
  await settlePayment(env, "pi_2", pi("pi_2", "fp_2") as any);
  assert.deepEqual(q(db, `SELECT kind, amount_micros FROM wallet_ledger ORDER BY id`).map((r) => [r.kind, r.amount_micros / M]), [
    ["topup", 10],
    ["card_bonus", 5],
    ["topup", 10]
  ]);
});

// ---------- The subscription ----------

const checkoutDone = (subId: string) => event("checkout.session.completed", { mode: "subscription", subscription: subId, metadata: { op_kind: MONTHLY_KIND, user_id: "u1" }, customer: "cus_ada" });

await test("Checkout done: the subscription mirrored, the card saved, the bonus, the gate passes; the Company plan never sees it", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  calls.length = 0;
  subs.set("sub_m1", sub({ id: "sub_m1", userId: "u1" }));
  assert.equal(await ownerGate(d1, "u1"), false);
  assert.equal(await handleWalletEvent(env, checkoutDone("sub_m1")), true);
  const row = q(db, `SELECT status, amount_cents, subscription_id FROM monthly_topup WHERE user_id = 'u1'`)[0];
  assert.deepEqual(row, { status: "trialing", amount_cents: 5000, subscription_id: "sub_m1" });
  assert.equal(q(db, `SELECT payment_method_id FROM wallet WHERE user_id = 'u1'`)[0].payment_method_id, "pm_card");
  assert.equal(q(db, `SELECT amount_micros FROM wallet_ledger WHERE kind = 'card_bonus'`)[0].amount_micros, 5 * M);
  assert.equal(await ownerGate(d1, "u1"), true, "a monthly top-up with a card passes the gate, auto-recharge off");
  assert.deepEqual(await autoChargeOf(d1, "u1"), { ready: true, card: "Visa •••• 4242", autoRecharge: false, monthly: true });
  assert.ok(!calls.some((c) => c.op === "update"), "the bonus came: the trial runs");
  // Its updates and invoices are the wallet's too (by metadata or by its id)
  assert.equal(await handleWalletEvent(env, event("customer.subscription.updated", { id: "sub_m1", metadata: {} })), true);
  assert.equal(await handleWalletEvent(env, event("customer.subscription.updated", { id: "sub_plan", metadata: {} })), false, "another subscription: the plan's handling");
});

await test("Agents buying, its box ticked at the monthly top-up: the mandate on the card the subscription saved; another card than the wallet's: none; unticked: none", async () => {
  const { db, d1 } = freshDb();
  db.exec(readFileSync(join(ROOT, "migrations/0203_agent_mandate.sql"), "utf8").split("ALTER TABLE")[0]);
  const env = envOf(d1);
  const box = mandateMetadata(mandateAsk(DEFAULT_BRAND, "monthly", true, Date.now() - 60_000));
  subs.set("sub_plain", sub({ id: "sub_plain", userId: "u1" }));
  await handleWalletEvent(env, checkoutDone("sub_plain"));
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM agent_mandate`)[0].n, 0, "unticked: none");
  db.exec(`DELETE FROM monthly_topup`);
  subs.set("sub_box", sub({ id: "sub_box", userId: "u1", metadata: { op_kind: MONTHLY_KIND, user_id: "u1", ...box } }));
  await handleWalletEvent(env, checkoutDone("sub_box"));
  const row = q(db, `SELECT * FROM agent_mandate WHERE user_id = 'u1'`)[0];
  assert.deepEqual([row.month_max_cents, row.consent_page, row.payment_method_id, row.stripe_customer_id, row.card_label], [2000, "monthly", "pm_card", "cus_ada", "Visa •••• 4242"]);
  // The wallet keeps a card saved before: a subscription with another card covers none
  db.exec(`DELETE FROM agent_mandate; DELETE FROM monthly_topup; UPDATE wallet SET payment_method_id = 'pm_older' WHERE user_id = 'u1'`);
  subs.set("sub_other", sub({ id: "sub_other", userId: "u1", metadata: { op_kind: MONTHLY_KIND, user_id: "u1", ...mandateMetadata(mandateAsk(DEFAULT_BRAND, "monthly", true)) } }));
  await handleWalletEvent(env, checkoutDone("sub_other"));
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM agent_mandate`)[0].n, 0);
  // The saved-card start passes the box on to the subscription's metadata
  calls.length = 0;
  db.exec(`DELETE FROM monthly_topup`);
  await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 2000, { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada", mandate: mandateAsk(DEFAULT_BRAND, "monthly", true) });
  const made = calls.find((c) => c.op === "create" || c.op === "checkout")!;
  assert.equal((made.params.metadata ?? made.params.subscription_data?.metadata).agents_mandate_page, "monthly");
  // The saved card refused, so Stripe's page takes another card: the box
  // can't cover it (the wallet keeps its card). Not carried; the way back says so
  calls.length = 0;
  db.exec(`DELETE FROM monthly_topup; DELETE FROM daily_cap`);
  createFails = Object.assign(new Error("no"), { type: "StripeCardError", code: "card_declined" });
  try {
    const out = (await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 2000, { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada", mandate: mandateAsk(DEFAULT_BRAND, "monthly", true) })) as any;
    assert.ok(out.redirect);
  } finally {
    createFails = null;
  }
  const page = calls.find((c) => c.op === "checkout")!;
  assert.equal(page.params.metadata.agents_mandate, undefined);
  assert.equal(page.params.subscription_data.metadata.agents_mandate, undefined);
  assert.equal(page.params.success_url, "https://openpolsia.com/billing?monthly=started&agents=card");
  // No card saved yet: Stripe's page saves the wallet's card, so the box goes along
  calls.length = 0;
  db.exec(`DELETE FROM monthly_topup; DELETE FROM daily_cap; UPDATE wallet SET payment_method_id = NULL WHERE user_id = 'u1'`);
  await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 2000, { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada", mandate: mandateAsk(DEFAULT_BRAND, "monthly", true) });
  const first = calls.find((c) => c.op === "checkout")!;
  assert.equal(first.params.metadata.agents_mandate, "2000");
  assert.equal(first.params.success_url, "https://openpolsia.com/billing?monthly=started");
});

await test("a card that brought another account its bonus: no bonus, and the first charge at once (the trial ends)", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  db.prepare(`INSERT INTO card_bonus (user_id, fingerprint, cents, created_at) VALUES ('u2', 'fp_a', 500, '2026-12-01')`).run();
  calls.length = 0;
  subs.set("sub_m2", sub({ id: "sub_m2", userId: "u1" }));
  await handleWalletEvent(env, checkoutDone("sub_m2"));
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'card_bonus'`)[0].n, 0);
  assert.deepEqual(calls.filter((c) => c.op === "update").map((c) => c.params), [{ trial_end: "now", proration_behavior: "none" }]);
});

await test("the bonus used up: the trial ends at once, once (walletCheck), instead of a recharge", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  subs.set("sub_m3", sub({ id: "sub_m3", userId: "u1" }));
  await handleWalletEvent(env, checkoutDone("sub_m3"));
  calls.length = 0;
  await walletCheck(env, "u1");
  assert.equal(calls.filter((c) => c.op === "update").length, 0, "$5 left: not yet");
  ledger(db, "u1", "spend", -4.5, new Date().toISOString());
  await walletCheck(env, "u1");
  await walletCheck(env, "u1");
  assert.deepEqual(calls.filter((c) => c.op === "update").map((c) => c.params.trial_end), ["now"]);
});

await test("auto-recharge on: no recharge while the first monthly charge is pending (trialing, or the trial just ended and nothing credited yet)", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  let recharges = 0;
  const realRecharge = walletStripe.recharge;
  walletStripe.recharge = async () => {
    recharges++;
    throw new Error("no recharge in this test");
  };
  try {
    subs.set("sub_r1", sub({ id: "sub_r1", userId: "u1" }));
    await handleWalletEvent(env, checkoutDone("sub_r1"));
    db.prepare(`UPDATE wallet SET auto_on = 1, auto_below_cents = 500, auto_amount_cents = 2000 WHERE user_id = 'u1'`).run();
    ledger(db, "u1", "spend", -2, new Date().toISOString());
    await walletCheck(env, "u1");
    assert.equal(recharges, 0, "$3 left, below auto-recharge's $5: the bonus first, no recharge");
    ledger(db, "u1", "spend", -2.5, new Date().toISOString());
    await walletCheck(env, "u1");
    await walletCheck(env, "u1");
    assert.equal(recharges, 0, "the trial ended: the monthly charge comes, no recharge as well");
    assert.equal(q(db, `SELECT trial_ended_at IS NOT NULL AS x FROM monthly_topup`)[0].x, 1);
    // Its invoice credited: auto-recharge as before
    invoices.set("in_r1", { id: "in_r1", status: "paid", subscription: "sub_r1", paidCents: 5000, creditCents: 5000, paymentIntent: "pi_r1" });
    await handleWalletEvent(env, event("invoice.paid", { id: "in_r1", subscription: "sub_r1" }));
    ledger(db, "u1", "spend", -50.2, new Date().toISOString());
    await walletCheck(env, "u1");
    assert.equal(recharges, 1);
  } finally {
    walletStripe.recharge = realRecharge;
  }
});

await test("a paid invoice without its PaymentIntent isn't credited: an error, so Stripe sends it again", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  subs.set("sub_p1", sub({ id: "sub_p1", userId: "u1" }));
  await handleWalletEvent(env, checkoutDone("sub_p1"));
  invoices.set("in_p1", { id: "in_p1", status: "paid", subscription: "sub_p1", paidCents: 5000, creditCents: 5000, paymentIntent: null });
  await assert.rejects(handleWalletEvent(env, event("invoice.paid", { id: "in_p1", subscription: "sub_p1" })));
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM wallet_ledger WHERE kind = 'monthly'`)[0].n, 0);
});

await test("Stripe's shapes (API 2026-02-25.clover): the subscription and the invoice read as the code needs them", () => {
  const s = subOf({
    id: "sub_c",
    customer: "cus_ada",
    status: "trialing",
    trial_end: 1_900_000_000,
    pause_collection: null,
    metadata: { op_kind: MONTHLY_KIND, user_id: "u1" },
    items: { data: [{ id: "si_c", current_period_end: 1_900_500_000, price: { unit_amount: 5000, product: "op_wallet_monthly_topup" } }] },
    default_payment_method: { id: "pm_c", card: { brand: "visa", last4: "4242", fingerprint: "fp_c" } }
  });
  assert.deepEqual(s, { id: "sub_c", customer: "cus_ada", status: "trialing", paused: false, userId: "u1", itemId: "si_c", cents: 5000, product: "op_wallet_monthly_topup", next: 1_900_000_000, card: { id: "pm_c", label: "Visa •••• 4242", fingerprint: "fp_c" } });
  assert.equal(subOf({ id: "x", status: "active", pause_collection: { behavior: "void" }, items: { data: [{ current_period_end: 5, price: {} }] } }).next, 5);
  assert.equal(subOf({ id: "x", status: "active", pause_collection: { behavior: "void" }, items: { data: [] } }).paused, true);
  const i = invoiceOf({
    id: "in_c",
    status: "paid",
    amount_paid: 6050,
    total_excluding_tax: 5000,
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_c", metadata: {} } },
    payments: { data: [{ status: "paid", payment: { type: "payment_intent", payment_intent: { id: "pi_c" } } }] }
  });
  assert.deepEqual(i, { id: "in_c", status: "paid", subscription: "sub_c", paidCents: 6050, creditCents: 5000, paymentIntent: "pi_c" });
  assert.equal(invoiceOf({ id: "in_0", status: "paid", amount_paid: 0, total_excluding_tax: 0, parent: { subscription_details: { subscription: "sub_c" } }, payments: { data: [] } }).creditCents, 0, "a trial's $0 invoice");
});

await test("a paid invoice credits its amount without tax once; a $0 trial invoice nothing; its refund debits it", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  subs.set("sub_m4", sub({ id: "sub_m4", userId: "u1" }));
  await handleWalletEvent(env, checkoutDone("sub_m4"));
  invoices.set("in_0", { id: "in_0", status: "paid", subscription: "sub_m4", paidCents: 0, creditCents: 0, paymentIntent: null });
  invoices.set("in_1", { id: "in_1", status: "paid", subscription: "sub_m4", paidCents: 6050, creditCents: 5000, paymentIntent: "pi_inv1" });
  // The old API version's shape (invoice.subscription), no metadata: known by its id
  assert.equal(await handleWalletEvent(env, event("invoice.paid", { id: "in_0", subscription: "sub_m4" })), true);
  assert.equal(await handleWalletEvent(env, event("invoice.paid", { id: "in_1", subscription: "sub_m4" })), true);
  assert.equal(await handleWalletEvent(env, event("invoice.paid", { id: "in_1", parent: { subscription_details: { subscription: "sub_m4", metadata: { op_kind: MONTHLY_KIND } } } })), true);
  assert.deepEqual(q(db, `SELECT kind, amount_micros, ref, stripe_id FROM wallet_ledger WHERE kind = 'monthly'`), [{ kind: "monthly", amount_micros: 50 * M, ref: "pi:pi_inv1", stripe_id: "pi_inv1" }]);
  // Another product's invoice: not the wallet's
  assert.equal(await handleWalletEvent(env, event("invoice.paid", { id: "in_x", subscription: "sub_plan" })), false);
  // A refund of half the payment (VAT included): half the credit
  await handleWalletEvent(env, event("charge.refunded", { id: "ch_1", payment_intent: "pi_inv1", amount_refunded: 3025, amount: 6050 }));
  assert.equal(q(db, `SELECT amount_micros FROM wallet_ledger WHERE kind = 'refund'`)[0].amount_micros, -25 * M);
});

// ---------- The tool and the founder's page ----------

const caller = (): WalletCaller => ({ userId: "u1", grantId: "g1", origin: "https://openpolsia.com", findCompany: async () => null, note: async () => {} });
const tool = async (env: any, a: Record<string, unknown>) => {
  const r: any = await runWalletTool(env, caller(), "wallet", a);
  return { ...JSON.parse(r.content[0].text), isError: r.isError };
};

await test("the wallet tool: propose is only a link (Stripe's checkout, confirmed there); the agent can't start or raise it", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  calls.length = 0;
  const p = await tool(env, { monthlyTopUp: "propose", amount: 50 });
  assert.equal(p.url, "https://openpolsia.com/billing?monthly=50");
  assert.match(p.note, /straight to Stripe's checkout for \$50\.00 a month/);
  assert.match(p.note, /nothing starts until they confirm there\. First charge after 3 days, or when the \$5 bonus/);
  assert.equal(calls.length, 0, "no Stripe call");
  assert.equal((await tool(env, { monthlyTopUp: "propose", amount: 49.6 })).url, "https://openpolsia.com/billing?monthly=50", "whole dollars");
  // A saved card whose bonus came long ago: no trial left, said so
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, payment_method_id, card_label) VALUES ('u1', 'x', 'x', 'pm_saved', 'visa 1111')`).run();
  db.prepare(`INSERT INTO card_bonus (user_id, fingerprint, cents, created_at) VALUES ('u1', 'fp_s', 500, '2026-01-01T00:00:00Z')`).run();
  assert.match((await tool(env, { monthlyTopUp: "propose", amount: 50 })).note, /First charge at checkout\./);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM monthly_topup`)[0].n, 0);
  assert.equal((await tool(env, { monthlyTopUp: "lower", amount: 20 })).isError, true, "nothing to lower");
  assert.equal((await tool(env, { monthlyTopUp: "propose", amount: 5 })).isError, true, `at least $${MONTHLY.min}`);
  const view = await tool(env, {});
  assert.equal(view.monthlyTopUp.on, false);
});

await test("the wallet tool on a running top-up: lower and pause at once, raise only by a link, stop ends the gate without auto-recharge", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  subs.set("sub_m5", sub({ id: "sub_m5", userId: "u1", status: "active" }));
  await handleWalletEvent(env, checkoutDone("sub_m5"));
  calls.length = 0;
  const up = await tool(env, { monthlyTopUp: "propose", amount: 80 });
  assert.equal(up.url, "https://openpolsia.com/billing?monthly=80");
  assert.match(up.note, /their billing page with \$80\.00 a month filled in/, "a live one: the page, not Checkout");
  assert.ok(!calls.some((c) => c.op === "update"), "a raise waits for the click");
  const down = await tool(env, { monthlyTopUp: "propose", amount: 30 });
  assert.match(down.note, /Lowered to \$30\.00/, "lower than now: at once");
  assert.equal(q(db, `SELECT amount_cents FROM monthly_topup`)[0].amount_cents, 3000);
  assert.equal((await tool(env, { monthlyTopUp: "lower", amount: 60 })).isError, true, "lower can't raise");
  const paused = await tool(env, { monthlyTopUp: "pause" });
  assert.equal(paused.monthlyTopUp.on, false);
  assert.equal(q(db, `SELECT status FROM monthly_topup`)[0].status, "paused");
  assert.equal(await ownerGate(d1, "u1"), false, "paused, auto-recharge off: nothing charges, so no gate");
  const view = await tool(env, {});
  assert.equal(view.monthlyTopUp.amountUsd, 30);
  await tool(env, { monthlyTopUp: "stop" });
  assert.equal(q(db, `SELECT status FROM monthly_topup`)[0].status, "canceled");
  assert.equal(await ownerGate(d1, "u1"), false, "stopped, auto-recharge off: no gate");
});

await test("the founder's click on /billing (a POST): the first charge now, no trial: on the saved card, else Stripe's Checkout; a running one changes and resumes", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const now = Date.parse("2026-12-08T12:00:00Z");
  const o = { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada", now };
  // No card: Checkout without a trial (the first card still brings the bonus: credit)
  calls.length = 0;
  const first = await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 5000, o);
  assert.equal(first.ok && first.redirect, "https://checkout.stripe.com/c/pay/cs_test_monthly");
  const params = calls.find((c) => c.op === "checkout")!.params;
  assert.equal(params.mode, "subscription");
  assert.equal(params.subscription_data.trial_end, undefined, "no trial from the page");
  assert.equal(params.subscription_data.metadata.op_kind, MONTHLY_KIND);
  assert.equal(params.line_items[0].price_data.unit_amount, 5000);
  // A saved card and a bonus a day ago: on the card, the first invoice now
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, payment_method_id, card_label) VALUES ('u1', 'x', 'x', 'pm_saved', 'visa 1111')`).run();
  db.prepare(`INSERT INTO card_bonus (user_id, fingerprint, cents, created_at) VALUES ('u1', 'fp_s', 500, ?)`).run(new Date(now - DAY).toISOString());
  assert.equal(await firstChargeAt(d1, "u1", now), now + 2 * DAY, "the link would still have a trial");
  calls.length = 0;
  const onCard = await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 2000, o);
  assert.ok(onCard.ok && !onCard.redirect);
  assert.match(onCard.ok ? onCard.text : "", /the first now/);
  const created = calls.find((c) => c.op === "create")!;
  assert.equal(created.params.default_payment_method, "pm_saved");
  assert.equal(created.params.trial_end, undefined, "no trial from the page");
  assert.equal(created.params.off_session, true);
  assert.equal(created.params.payment_behavior, "error_if_incomplete");
  assert.deepEqual(q(db, `SELECT amount_cents, status FROM monthly_topup`)[0], { amount_cents: 2000, status: "active" });
  // Started from the page (active, no trial): walletCheck ends no trial, the bonus used up or not
  calls.length = 0;
  ledger(db, "u1", "spend", -4.5, new Date().toISOString());
  await walletCheck(env, "u1");
  assert.ok(!calls.some((c) => c.op === "update"), "nothing to end");
  // Raised and resumed by the founder's click
  await changeMonthly(env, "u1", "pause");
  calls.length = 0;
  const raised = await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 6000, o);
  assert.ok(raised.ok);
  const upd = calls.find((c) => c.op === "update")!.params;
  assert.equal(upd.pause_collection, "");
  assert.equal(upd.items[0].price_data.unit_amount, 6000);
  assert.equal(upd.proration_behavior, "none");
  assert.equal((await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 50, o)).ok, false, "below the minimum");
});

await test("the monthly top-up on the saved card, refused by Stripe for sure (4xx): nothing was charged, no page", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const o = { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada" };
  const start = () => setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 2000, o);
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, payment_method_id, card_label) VALUES ('u1', 'x', 'x', 'pm_saved', 'visa 1111')`).run();
  for (const e of [{ type: "StripeInvalidRequestError", statusCode: 400 }, { type: "StripeAuthenticationError", statusCode: 401 }]) {
    calls.length = 0;
    createFails = Object.assign(new Error("No such product"), e);
    const no = (await start()) as any;
    assert.equal(no.ok, false, JSON.stringify(no));
    assert.match(no.error, /Stripe refused it\. Nothing was started or charged/);
    assert.ok(!calls.some((c) => c.op === "checkout"));
  }
  createFails = null;
});

await test("two changes of the monthly top-up at once with different amounts: one starts, the other is told; the lock of one that died ends by itself", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const o = { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada" };
  const start = () => setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 2000, o);
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, payment_method_id, card_label) VALUES ('u1', 'x', 'x', 'pm_saved', 'visa 1111')`).run();
  // Two at once with different amounts: one starts, the other is told
  calls.length = 0;
  createWaits = new Promise((r) => setTimeout(r, 50));
  const one = start();
  const other = (await setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 5000, o)) as any;
  assert.equal(other.ok, false);
  assert.match(other.error, /Another change of the monthly top-up is running\. Nothing was started or charged for this one/);
  assert.equal((await one).ok, true);
  createWaits = null;
  assert.equal(calls.filter((c) => c.op === "create").length, 1);
  assert.equal(q(db, `SELECT * FROM daily_cap WHERE day LIKE 'lock-%'`).length, 0, "released");
  // One that died: it ends by itself
  db.exec("DELETE FROM monthly_topup");
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('lock-monthly:u1', 'lock', ?)`).run(Date.now() - 5 * 60_000 - 1);
  assert.equal(((await start()) as any).ok, true);
});

await test("/billing's button: Stripe gives no clear answer on the saved card: being confirmed, never a second page to pay on; only the card or a missing VAT address opens Stripe's page; one just started on a page: no second", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const o = { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada" };
  const start = () => setMonthlyByFounder(env, { id: "u1", email: "ada@acme.example" }, 2000, o);
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, payment_method_id, card_label) VALUES ('u1', 'x', 'x', 'pm_saved', 'visa 1111')`).run();
  for (const e of [{ type: "StripeConnectionError" }, { type: "StripeAPIError", statusCode: 500 }, { type: "StripeAPIError", statusCode: 409 }, { type: "StripeRateLimitError", statusCode: 429 }, { type: "StripeIdempotencyError", statusCode: 400 }, {}]) {
    calls.length = 0;
    createFails = Object.assign(new Error("timeout"), e);
    const out = (await start()) as any;
    assert.ok(out.ok && out.pending && !out.redirect, JSON.stringify(out));
    assert.match(((await start()) as any).error, /Another change of the monthly top-up is running/, "none beside one that may have started");
    db.exec("DELETE FROM daily_cap");
    assert.match(out.text, /Stripe is confirming.*Don't start it again now/);
    assert.ok(!calls.some((c) => c.op === "checkout"), JSON.stringify(e));
  }
  for (const e of [{ type: "StripeCardError", code: "card_declined" }, { type: "StripeCardError", code: "subscription_payment_intent_requires_action" }, { type: "StripeInvalidRequestError", code: "customer_tax_location_invalid" }]) {
    createFails = Object.assign(new Error("no"), e);
    assert.equal(((await start()) as any).redirect, "https://checkout.stripe.com/c/pay/cs_test_monthly", e.code);
  }
  createFails = null;
  calls.length = 0;
  beforeSays = "sub_paid_on_a_page";
  const two = (await start()) as any;
  beforeSays = null;
  assert.equal(two.ok, false);
  assert.match(two.error, /just started on Stripe's page/);
  assert.ok(!calls.some((c) => c.op === "create" || c.op === "checkout"));
});

await test("the link (monthlyLinkCheckout): Stripe's Checkout with the trial, never a subscription made; a live one, an amount out of bounds or the day's cap: none (the page)", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const now = Date.parse("2026-12-08T12:00:00Z");
  const o = { origin: "https://openpolsia.com", brand: DEFAULT_BRAND, customer: async () => "cus_ada", now };
  calls.length = 0;
  // No card yet: the trial 3 days from now (the first card brings the bonus)
  assert.equal(await monthlyLinkCheckout(env, { id: "u1" }, 5000, o), "https://checkout.stripe.com/c/pay/cs_test_monthly");
  let params = calls.find((c) => c.op === "checkout")!.params;
  assert.equal(params.mode, "subscription");
  assert.equal(params.subscription_data.trial_end, Math.floor((now + 3 * DAY) / 1000));
  assert.equal(params.line_items[0].price_data.unit_amount, 5000);
  assert.equal(params.success_url, "https://openpolsia.com/billing?monthly=started");
  // A saved card and a bonus 12 hours ago: still Checkout (the founder confirms there), the trial to the bonus + 3 days
  db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, payment_method_id, card_label) VALUES ('u1', 'x', 'x', 'pm_saved', 'visa 1111')`).run();
  db.prepare(`INSERT INTO card_bonus (user_id, fingerprint, cents, created_at) VALUES ('u1', 'fp_s', 500, ?)`).run(new Date(now - DAY / 2).toISOString());
  calls.length = 0;
  assert.ok(await monthlyLinkCheckout(env, { id: "u1" }, 2000, o));
  params = calls.find((c) => c.op === "checkout")!.params;
  assert.equal(params.subscription_data.trial_end, Math.floor((now + 2.5 * DAY) / 1000));
  // A day later: under Checkout's 48 hours left, so no trial (charged at checkout)
  calls.length = 0;
  assert.ok(await monthlyLinkCheckout(env, { id: "u1" }, 2000, { ...o, now: now + DAY }));
  assert.equal(calls.find((c) => c.op === "checkout")!.params.subscription_data.trial_end, undefined);
  assert.ok(!calls.some((c) => c.op === "create" || c.op === "update"), "a GET never makes or changes a subscription");
  // Out of bounds: none, no Stripe call
  calls.length = 0;
  for (const cents of [MONTHLY.min * 100 - 100, MONTHLY.max * 100 + 100, 5050.5, NaN]) assert.equal(await monthlyLinkCheckout(env, { id: "u1" }, cents, o), null, String(cents));
  assert.equal(calls.length, 0);
  // The day's cap: none once used up
  db.prepare(`UPDATE daily_cap SET n = ? WHERE kind = 'billing_monthly_link:u1'`).run(MONTHLY_LINK_CHECKOUTS_PER_DAY);
  assert.equal(await monthlyLinkCheckout(env, { id: "u1" }, 5000, o), null);
  assert.equal(calls.length, 0, "over the cap: no Checkout");
  db.prepare(`DELETE FROM daily_cap`).run();
  // A live one (trialing, active, paused, past_due): none, the page
  for (const status of ["trialing", "active", "paused", "past_due"]) {
    db.prepare(`INSERT OR REPLACE INTO monthly_topup (user_id, subscription_id, amount_cents, status, created_at, updated_at) VALUES ('u1', 'sub_live', 3000, ?, 'x', 'x')`).run(status);
    assert.equal(await monthlyLinkCheckout(env, { id: "u1" }, 5000, o), null, status);
  }
  assert.equal(calls.length, 0);
  // Stopped: the link works again
  db.prepare(`UPDATE monthly_topup SET status = 'canceled'`).run();
  assert.ok(await monthlyLinkCheckout(env, { id: "u1" }, 5000, o));
});

await test("GET /billing?monthly=N: signed in, no live top-up: a 303 to Checkout with the trial; a live one: the page with the amount, no Checkout; signed out: Google, the amount kept; the POST: no trial", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const realCustomer = walletStripe.customer;
  walletStripe.customer = async () => "cus_ada";
  let callback = "";
  const auth = (signedIn: boolean) =>
    ({
      api: {
        getSession: async () => (signedIn ? { user: { id: "u1", email: "ada@acme.example" } } : null),
        signInSocial: async (o: any) => {
          callback = o.body.callbackURL;
          return { headers: new Headers(), response: { url: "https://accounts.google.com/o/oauth2/auth?x=1" } };
        }
      }
    }) as any;
  const open = (path: string, signedIn = true, init?: RequestInit) => handleBillingPage(new Request("https://openpolsia.com" + path, init), env, new URL("https://openpolsia.com" + path), auth(signedIn));
  try {
    // Signed out: the sign-in page, and back to the same link
    const out = await open("/billing?monthly=50", false);
    assert.equal(out.status, 302);
    const signInPage = new URL(out.headers.get("location")!);
    assert.equal(signInPage.pathname, "/sign-in");
    assert.equal(signInPage.searchParams.get("next"), "/billing?monthly=50");
    // Signed in, none running: straight to Stripe's Checkout, with the trial
    calls.length = 0;
    const go = await open("/billing?monthly=50");
    assert.equal(go.status, 303);
    assert.equal(go.headers.get("location"), "https://checkout.stripe.com/c/pay/cs_test_monthly");
    assert.equal(go.headers.get("cache-control"), "no-store");
    const params = calls.find((c) => c.op === "checkout")!.params;
    assert.ok(params.subscription_data.trial_end > Date.now() / 1000 + 2 * 86400, "the 3-day trial");
    // A saved card: still Checkout, never a subscription made on it from a GET
    db.prepare(`INSERT INTO wallet (user_id, created_at, updated_at, payment_method_id, card_label) VALUES ('u1', 'x', 'x', 'pm_saved', 'visa 1111')`).run();
    calls.length = 0;
    assert.equal((await open("/billing?monthly=50")).status, 303);
    assert.deepEqual(calls.map((c) => c.op), ["checkout"]);
    // Not a link (Stripe's return, junk): the page, no Stripe call
    calls.length = 0;
    for (const p of ["/billing?monthly=started", "/billing?monthly=cancelled", "/billing?monthly=-5", "/billing?monthly=5", "/billing"]) assert.equal((await open(p)).status, 200, p);
    assert.equal(calls.length, 0);
    // A live one: the page with the amount filled in, no Checkout
    db.prepare(`INSERT INTO monthly_topup (user_id, subscription_id, amount_cents, status, created_at, updated_at) VALUES ('u1', 'sub_live', 3000, 'active', 'x', 'x')`).run();
    calls.length = 0;
    const page = await open("/billing?monthly=80");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /name="amount" type="number" min="10" max="1000" step="1" value="80"/);
    assert.equal(calls.length, 0, "no Checkout for a live one");
    db.prepare(`DELETE FROM monthly_topup`).run();
    // The day's cap: the page with its button
    db.prepare(`INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'billing_monthly_link:u1', ?)`).run(new Date().toISOString().slice(0, 10), MONTHLY_LINK_CHECKOUTS_PER_DAY);
    const capped = await open("/billing?monthly=50");
    assert.equal(capped.status, 200);
    assert.match(await capped.text(), /Start \$50 a month<\/button>[\s\S]*First charge now, on your saved card\./);
    assert.equal(calls.length, 0);
    // The page's button (a POST): on the saved card, the first charge now
    const form = new URLSearchParams({ op: "monthly", act: "set", amount: "50" });
    const post = await open("/billing", true, { method: "POST", body: form, headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(post.status, 200);
    const created = calls.find((c) => c.op === "create")!;
    assert.equal(created.params.trial_end, undefined, "no trial from the page");
    assert.equal(created.params.default_payment_method, "pm_saved");
  } finally {
    walletStripe.customer = realCustomer;
  }
});

await test("Checkout's params: no trial shorter than Stripe's 48 hours; VAT on top with STRIPE_TAX", () => {
  const now = Date.now();
  const p = monthlyCheckoutParams({ STRIPE_TAX: "1" } as any, { customer: "c", cents: 5000, userId: "u1", product: "prod", trialEnd: now + DAY, returnUrl: "https://x/billing", brand: DEFAULT_BRAND, now });
  assert.equal((p.subscription_data as any).trial_end, undefined);
  assert.deepEqual((p as any).automatic_tax, { enabled: true });
  assert.equal((p.line_items[0].price_data as any).tax_behavior, "exclusive");
});

// ---------- /pricing ----------

await test("/pricing: Free and Usage; in Usage the $50 monthly top-up recommended with a working link, auto-recharge beside it; the offers as JSON-LD; both brands", async () => {
  const html = readFileSync(join(ROOT, "public/pricing.html"), "utf8");
  const page = await renderPricePage("/pricing", html, {} as any);
  assert.ok(!/\{\{[A-Z_]+\}\}|<!--\/?if:/.test(page), "every marker and block filled in");
  assert.equal((page.match(/<div class="plan[ "]/g) || []).length, 2, "two cards");
  assert.match(page, /<h4>Usage<\/h4>[\s\S]*?class="choice rec">\s*<span class="badge">Recommended<\/span>\s*<b>Monthly top-up<\/b>/);
  assert.match(page, /href="\/billing\?monthly=50">Start with \$50 a month/);
  assert.match(page, /<b>Auto-recharge<\/b>[\s\S]*?href="\/billing">Add a card/);
  assert.match(page, /<b>When you sell:<\/b> 20% of the first €100 a month/, "the fee on sales on its own row");
  // The offers for search engines and AIs: JSON that parses, the page's own prices, in each brand
  for (const host of ["openpolsia.com", "firmkit.cc"]) {
    const branded = brandText(page, brandOfHost(host));
    const blocks = [...branded.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((x) => JSON.parse(x[1]));
    const product = blocks.find((b) => b["@type"] === "Product");
    assert.ok(product, `${host}: a Product`);
    assert.equal(product.name, host === "openpolsia.com" ? "Open Polsia" : "Firmkit");
    assert.deepEqual(product.offers.map((o: any) => [o.name, o.price, o.priceCurrency]), [["Free", "0", "USD"], ["Usage: monthly top-up", "50", "USD"], ["Usage: auto-recharge", "0", "USD"]]);
    assert.match(product.offers[0].description, /\$2 of usage a month/);
  }
  assert.match(page, /Credit stays valid 12 months/);
  assert.match(page, /added before 1 February 2027: until 1 February 2028/);
  assert.match(page, /Domains at the registrar's price \+ 10%/);
  assert.match(brandText(page, brandOfHost("firmkit.cc")), /Firmkit/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
