// The old Company plan is gone (18 Dec 2026), its Stripe events may still
// come: a subscription that runs to its end, an invoice, a Checkout sent
// again. Each is answered 200 and changes nothing, above all no wallet
// credit; a refund or dispute of a past payment of the plan too. The
// webhook runs with a real Stripe signature (stripe's test header helper)
// on Node's SQLite with the wallet's real migrations; a call to Stripe
// fails the test.
// Run: node scripts/check.mjs old-plan (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Stripe from "stripe";
import { handleWebhook } from "../src/capabilities/payments/stripe";
import { monthlyStripe } from "../src/capabilities/payments/monthly-topup";
import { setPaid } from "./paid-fixture";

const ROOT = process.env.OP_ROOT || process.cwd();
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

const calls: string[] = [];
globalThis.fetch = (async (input: any) => {
  calls.push(String(typeof input === "string" ? input : input.url));
  throw new Error("no network in this test");
}) as typeof fetch;

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT, brand TEXT);
    CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, active INTEGER, created_at TEXT, last_used_at TEXT, brand TEXT);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, subscription_status TEXT, stripe_subscription_id TEXT, subscribed_company_count INTEGER);
    CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT, ref TEXT);
    CREATE TABLE stripe_charge (charge_id TEXT PRIMARY KEY, company_id TEXT NOT NULL, mode TEXT NOT NULL, currency TEXT NOT NULL, captured INTEGER NOT NULL DEFAULT 0, refunded INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE domain_registration (id TEXT PRIMARY KEY, company_id TEXT, state TEXT, payment_intent_id TEXT, checkout_session_id TEXT);
    CREATE TABLE domain_payment (id TEXT PRIMARY KEY, registration_id TEXT, kind TEXT, state TEXT, amount_cents INTEGER, payment_intent_id TEXT, created_at TEXT);
    INSERT INTO "user" (id, email, name) VALUES ('u1', 'ada@acme.example', 'Ada');
    INSERT INTO "company" (id, user_id, slug, active) VALUES ('c1', 'u1', 'acme', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id, subscription_status, stripe_subscription_id, subscribed_company_count) VALUES ('u1', 'cus_1', 'active', 'sub_old', 1);
  `);
  for (const f of ["0030_company_usage.sql", "0031_usage_reconcile.sql", "0055_wallet.sql", "0094_pricing_v3.sql", "0095_monthly_topup.sql", "0081_ads.sql", "0083_ads_balance.sql", "0089_ads_risk.sql"]) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a.map((x) => (x === undefined ? null : x))),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  const DB = { prepare: (sql: string) => stmt(sql), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())) };
  return { db, env: { DB, STRIPE_SECRET_KEY: "sk_test_dummy", STRIPE_WEBHOOK_SECRET: "whsec_test_secret" } as any };
}

const stripe = new Stripe("sk_test_dummy");
async function webhook(env: any, type: string, object: Record<string, unknown>, secret = env.STRIPE_WEBHOOK_SECRET) {
  const payload = JSON.stringify({ id: "evt_1", object: "event", type, created: 1764500000, data: { object } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return handleWebhook(env, new Request("https://openpolsia.com/api/stripe/webhook", { method: "POST", body: payload, headers: { "stripe-signature": header } }));
}
const sub = (status: string) => ({ id: "sub_old", object: "subscription", customer: "cus_1", status, metadata: {}, items: { data: [{ id: "si_1", quantity: 1, price: { id: "price_old", unit_amount: 5000 } }] } });
const invoice = { id: "in_1", object: "invoice", customer: "cus_1", subscription: "sub_old", parent: { subscription_details: { subscription: "sub_old", metadata: {} } }, status: "paid", amount_paid: 5000, currency: "usd", payment_intent: "pi_old", billing_reason: "subscription_cycle", lines: { data: [] } };
const EVENTS: [string, Record<string, unknown>][] = [
  ["checkout.session.completed", { id: "cs_1", object: "checkout.session", mode: "subscription", subscription: "sub_old", customer: "cus_1", payment_status: "paid", amount_total: 5000, metadata: { user_id: "u1" } }],
  ["customer.subscription.created", sub("active")],
  ["customer.subscription.updated", sub("active")],
  ["customer.subscription.updated", sub("past_due")],
  ["customer.subscription.deleted", sub("canceled")],
  ["invoice.paid", invoice],
  ["invoice.payment_succeeded", invoice],
  ["invoice.payment_failed", { ...invoice, status: "open", amount_paid: 0 }],
  ["payment_intent.succeeded", { id: "pi_old", object: "payment_intent", customer: "cus_1", amount: 5000, currency: "usd", status: "succeeded", metadata: {} }],
  ["charge.refunded", { id: "ch_old", object: "charge", customer: "cus_1", payment_intent: "pi_old", amount: 5000, amount_refunded: 5000, currency: "usd", metadata: {} }],
  ["charge.dispute.created", { id: "dp_1", object: "dispute", charge: "ch_old", payment_intent: "pi_old", amount: 5000, currency: "usd", status: "needs_response", metadata: {} }]
];
/** Every row of every table */
const dump = (db: DatabaseSync) =>
  JSON.stringify((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as any[]).map((t) => [t.name, db.prepare(`SELECT * FROM "${t.name}"`).all()]));

for (const [who, card] of [["a founder without a card", false], ["a founder with a card and a monthly top-up", true]] as const) {
  await test(`the old plan's events for ${who}: 200, no row changed, no wallet credit, Stripe not asked`, async () => {
    const { db, env } = setup();
    if (card) setPaid(db, "u1");
    const before = dump(db);
    for (const [type, object] of EVENTS) {
      calls.length = 0;
      const res = await webhook(env, type, object);
      assert.equal(res.status, 200, `${type}: ${await res.clone().text()}`);
      assert.deepEqual(calls, [], type);
      assert.equal(dump(db), before, type);
    }
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM wallet_ledger").get() as any).n, 0);
  });
}

await test("an old plan converted to the monthly top-up: its invoice adds $50 to the wallet once, a repeat and a $0 invoice (a free month) nothing", async () => {
  const { db, env } = setup();
  env.COMPANY_DO = { idFromName: (n: string) => n, get: () => ({ appWalletChanged: async () => ({ ok: true }) }) };
  db.prepare("INSERT INTO monthly_topup (user_id, subscription_id, amount_cents, status, created_at, updated_at) VALUES ('u1', 'sub_old', 5000, 'active', '2026-12-18', '2026-12-18')").run();
  const real = monthlyStripe.invoice;
  const paid = { in_free: { cents: 0, pi: null }, in_1: { cents: 5000, pi: "pi_new" } } as Record<string, { cents: number; pi: string | null }>;
  monthlyStripe.invoice = async (_env, id) => ({ id, status: "paid", subscription: "sub_old", paidCents: paid[id].cents, creditCents: paid[id].cents, paymentIntent: paid[id].pi });
  try {
    for (const id of ["in_free", "in_1", "in_1"]) assert.equal((await webhook(env, "invoice.paid", { ...invoice, id })).status, 200);
    const rows = db.prepare("SELECT user_id, kind, amount_micros, ref FROM wallet_ledger WHERE amount_micros > 0").all().map((r) => ({ ...(r as any) }));
    assert.deepEqual(rows, [{ user_id: "u1", kind: "monthly", amount_micros: 50_000_000, ref: "pi:pi_new" }]);
  } finally {
    monthlyStripe.invoice = real;
  }
});

await test("a wrong signature or none is refused", async () => {
  const { env } = setup();
  assert.equal((await webhook(env, "invoice.paid", invoice, "whsec_other")).status, 400);
  assert.equal((await handleWebhook(env, new Request("https://openpolsia.com/api/stripe/webhook", { method: "POST", body: "{}" }))).status, 400);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
