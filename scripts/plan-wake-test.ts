// Tests for waking companies when a plan becomes active (src/plan.ts
// planActive, used by the Stripe webhook in src/stripe.ts): after a
// checkout or a subscription updated to active or trialing, every company
// of the user gets one /wake (paused app crons resume, see app-crons.ts;
// no slots under pricing v3), other users' companies don't. The webhook runs with a real Stripe
// signature (stripe's test header helper) on Node's SQLite standing in for
// D1 and a fake Durable Object namespace that records /wake.
// Run: npm run check:plan-wake (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Stripe from "stripe";
import { planActive } from "../src/platform/plan";
import { cancelSecondSubscription, handleWebhook } from "../src/capabilities/payments/stripe";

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

/** D1 on Node's SQLite: prepare/bind/first/all/run and batch. */
function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    }
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: any[]) => {
      const out = [];
      for (const s of list) out.push(await s.run());
      return out;
    }
  };
}

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, active INTEGER, activated_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, stripe_customer_id TEXT, subscription_status TEXT, stripe_subscription_id TEXT,
      subscribed_company_count INTEGER DEFAULT 0, preferred_activate_id TEXT, last_company_switch_at TEXT, task_credits INTEGER DEFAULT 50, tasks_used INTEGER DEFAULT 0);
  `);
  const add = (id: string, user: string, active: number | null, created: string) =>
    db.prepare("INSERT INTO company (id, user_id, active, activated_at, created_at) VALUES (?, ?, ?, ?, ?)").run(id, user, active, active ? created : null, created);
  add("a", "u1", 1, "2026-01-01");
  add("b", "u1", 0, "2026-01-02");
  add("c", "u1", 1, "2026-01-03");
  add("other", "u2", 1, "2026-01-01");
  db.prepare("INSERT INTO user_billing (user_id, stripe_customer_id, subscription_status, stripe_subscription_id, subscribed_company_count) VALUES ('u1', 'cus_1', 'past_due', 'sub_1', 2)").run();
  const woken: string[] = [];
  const env = {
    DB: fakeD1(db),
    STRIPE_SECRET_KEY: "sk_test_dummy",
    STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
    COMPANY_DO: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        fetch: async (req: Request) => {
          if (new URL(req.url).pathname === "/wake" && req.method === "POST") woken.push(id);
          return Response.json({ ok: true });
        }
      })
    }
  } as any;
  return { db, env, woken };
}

const stripe = new Stripe("sk_test_dummy");
async function webhook(env: any, type: string, object: Record<string, unknown>) {
  const payload = JSON.stringify({ id: "evt_1", object: "event", type, created: 1764500000, data: { object } });
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: env.STRIPE_WEBHOOK_SECRET });
  return handleWebhook(env, new Request("https://openpolsia.com/api/stripe/webhook", { method: "POST", body: payload, headers: { "stripe-signature": header } }));
}
const sub = (status: string, quantity: number) => ({ id: "sub_1", object: "subscription", status, items: { data: [{ quantity }] } });

await test("planActive: every company of the owner is woken once; others not", async () => {
  const { db, env, woken } = setup();
  db.prepare("UPDATE user_billing SET subscription_status = 'active' WHERE user_id = 'u1'").run();
  await planActive(env, "u1");
  assert.deepEqual([...woken].sort(), ["a", "b", "c"]);
  // Again (a repeated webhook): the same wakes
  woken.length = 0;
  await planActive(env, "u1");
  assert.deepEqual([...woken].sort(), ["a", "b", "c"]);
});

await test("webhook: a subscription back to active (from past_due) wakes the owner's companies", async () => {
  const { db, env, woken } = setup();
  const res = await webhook(env, "customer.subscription.updated", sub("active", 2));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((db.prepare("SELECT subscription_status FROM user_billing WHERE user_id = 'u1'").get() as any).subscription_status, "active");
  assert.deepEqual([...woken].sort(), ["a", "b", "c"]);
  assert.ok(!woken.includes("other"), "another user's company");
});

await test("webhook: the plan's price per company is kept (it sets the included usage: usage.ts includedForPrice); without migration 0069 nothing fails", async () => {
  const { db, env } = setup();
  const priced = (unit: number) => ({ ...sub("active", 2), items: { data: [{ quantity: 2, price: { unit_amount: unit } }] } });
  assert.equal((await webhook(env, "customer.subscription.updated", priced(5000))).status, 200, "no column yet: still 200");
  db.exec("ALTER TABLE user_billing ADD COLUMN plan_unit_cents INTEGER; ALTER TABLE user_billing ADD COLUMN plan_legacy_until TEXT");
  await webhook(env, "customer.subscription.updated", priced(5000));
  assert.equal((db.prepare("SELECT plan_unit_cents AS u FROM user_billing WHERE user_id = 'u1'").get() as any).u, 5000);
  await webhook(env, "customer.subscription.updated", priced(2000));
  assert.equal((db.prepare("SELECT plan_unit_cents AS u FROM user_billing WHERE user_id = 'u1'").get() as any).u, 2000);
  const next = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString();
  assert.equal((db.prepare("SELECT plan_legacy_until AS t FROM user_billing WHERE user_id = 'u1'").get() as any).t, next, "from $50 to $20: the old included usage to the end of the month (also when the plan move's own write failed)");
  // A new subscriber (no price known yet, made just now) gets no old amount
  db.exec("UPDATE user_billing SET plan_unit_cents = NULL, plan_legacy_until = NULL");
  await webhook(env, "customer.subscription.updated", { ...priced(2000), created: Math.floor(Date.now() / 1000) });
  assert.equal((db.prepare("SELECT plan_legacy_until AS t FROM user_billing WHERE user_id = 'u1'").get() as any).t, null);
  await webhook(env, "customer.subscription.updated", sub("active", 2));
  assert.equal((db.prepare("SELECT plan_unit_cents AS u FROM user_billing WHERE user_id = 'u1'").get() as any).u, 2000, "an event without the price changes nothing");
});

await test("webhook: trialing counts as active", async () => {
  const { env, woken } = setup();
  await webhook(env, "customer.subscription.updated", sub("trialing", 3));
  assert.deepEqual([...woken].sort(), ["a", "b", "c"]);
});

await test("webhook: past_due or unpaid wakes nobody", async () => {
  const { env, woken } = setup();
  for (const status of ["past_due", "unpaid", "incomplete"]) await webhook(env, "customer.subscription.updated", sub(status, 2));
  assert.deepEqual(woken, []);
});

await test("webhook and the trial funnel (paywall.ts): the trial's end kept while trialing; the first paid invoice and the end recorded; without migration 0063 nothing fails", async () => {
  const { db, env } = setup();
  const end = (u: string) => (db.prepare("SELECT trial_ends_at FROM user_billing WHERE user_id = ?").get(u) as any)?.trial_ends_at;
  // Before the migration: the webhook still answers 200
  assert.equal((await webhook(env, "customer.subscription.updated", { ...sub("trialing", 1), trial_end: 1764800000 })).status, 200);
  for (const st of readFileSync(join(process.env.OP_ROOT || process.cwd(), "migrations/0063_trial_funnel.sql"), "utf8").split(";")) if (/\b(ALTER|CREATE)\b/.test(st) && !/\bINSERT\b/.test(st)) db.exec(st);
  await webhook(env, "customer.subscription.updated", { ...sub("trialing", 1), trial_end: 1764800000 });
  assert.equal(end("u1"), new Date(1764800000 * 1000).toISOString());
  await webhook(env, "customer.subscription.updated", sub("active", 1));
  assert.equal(end("u1"), null, "no longer trialing");
  // The first paid invoice (a $0 trial invoice is no payment)
  await webhook(env, "invoice.paid", { id: "in_0", object: "invoice", customer: "cus_1", amount_paid: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM funnel_event").get()!.n, 0);
  await webhook(env, "invoice.paid", { id: "in_1", object: "invoice", customer: "cus_1", amount_paid: 5000, billing_reason: "subscription_cycle" });
  assert.deepEqual({ ...(db.prepare("SELECT user_id, kind, first_at FROM funnel_event").get() as any) }, { user_id: "u1", kind: "paid", first_at: new Date(1764500000 * 1000).toISOString() });
  // The end of the subscription
  await webhook(env, "customer.subscription.deleted", sub("canceled", 1));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM funnel_event WHERE user_id = 'u1' AND kind = 'cancelled'").get()!.n, 1);
});

await test("webhook: subscription.deleted pauses email on the owner's own domains (the grace, mail-domain.ts) instead of removing it; a card with auto-recharge keeps it; other owners untouched", async () => {
  const { db, env } = setup();
  const root = process.env.OP_ROOT || process.cwd();
  db.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE wallet (user_id TEXT PRIMARY KEY, payment_method_id TEXT, auto_on INTEGER DEFAULT 0);
    CREATE TABLE monthly_topup (user_id TEXT PRIMARY KEY, status TEXT);`);
  for (const f of ["0026_mail_domain", "0064_mail_domains", "0109_mail_domain_pause"]) db.exec(readFileSync(join(root, `migrations/${f}.sql`), "utf8"));
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES (?, ?, ?, 'hello', 'verified', 1, '2026-11-01')`);
  ins.run("a", "a.dev", "rd-a");
  ins.run("other", "other.dev", "rd-o");
  const sub1 = { ...sub("canceled", 1) };
  await webhook(env, "customer.subscription.deleted", sub1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_domain").get()!.n, 2, "nothing removed");
  assert.deepEqual(db.prepare("SELECT company_id FROM mail_domain_pause").all().map((r: any) => r.company_id), ["a"]);
  // With a card and auto-recharge: not paused
  db.exec(`DELETE FROM mail_domain_pause`);
  db.prepare("UPDATE user_billing SET subscription_status = 'active', stripe_subscription_id = 'sub_1' WHERE user_id = 'u1'").run();
  db.prepare("INSERT INTO wallet (user_id, payment_method_id, auto_on) VALUES ('u1', 'pm_1', 1)").run();
  await webhook(env, "customer.subscription.deleted", sub1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mail_domain_pause").get()!.n, 0);
});

/** Stripe's API faked on the SDK's resources (no network): subscriptions
 *  (cancel, retrieve), invoices and refunds, with refunds idempotent per key. */
function fakeStripeApi(invoice: Record<string, unknown> | null) {
  const R = (Stripe as any).resources;
  const protos = { subs: R.Subscriptions.prototype, invoices: R.Invoices.prototype, refunds: R.Refunds.prototype };
  const saved = { cancel: protos.subs.cancel, retrieve: protos.subs.retrieve, invoice: protos.invoices.retrieve, refund: protos.refunds.create };
  const calls = { cancel: [] as any[], refunds: [] as any[], byKey: new Map<string, any>() };
  const state = { canceled: false };
  protos.subs.cancel = async (id: string, params: any) => {
    calls.cancel.push([id, params]);
    if (state.canceled) throw new Error("This subscription is canceled already");
    state.canceled = true;
    return { id, status: "canceled", latest_invoice: invoice ? invoice.id : null };
  };
  protos.subs.retrieve = async (id: string) => ({ id, status: state.canceled ? "canceled" : "active", latest_invoice: invoice ? invoice.id : null, items: { data: [{ quantity: 1 }] } });
  protos.invoices.retrieve = async () => invoice;
  protos.refunds.create = async (params: any, opts: any) => {
    calls.refunds.push([params, opts]);
    const key = opts?.idempotencyKey;
    if (!calls.byKey.has(key)) calls.byKey.set(key, { id: `re_${calls.byKey.size + 1}`, ...params });
    return calls.byKey.get(key);
  };
  const restore = () => {
    protos.subs.cancel = saved.cancel;
    protos.subs.retrieve = saved.retrieve;
    protos.invoices.retrieve = saved.invoice;
    protos.refunds.create = saved.refund;
  };
  return { calls, restore };
}

await test("webhook: a second Checkout finished while a subscription is live: the new subscription is cancelled without a proration invoice, its paid first invoice refunded once (also on a replay), the owner told, the plan untouched", async () => {
  const { db, env, woken } = setup();
  db.exec("CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL)");
  db.prepare("UPDATE user_billing SET subscription_status = 'active' WHERE user_id = 'u1'").run();
  const api = fakeStripeApi({ id: "in_2", status: "paid", amount_paid: 5000, currency: "usd", payment_intent: "pi_2" });
  try {
    const completed = () => webhook(env, "checkout.session.completed", { id: "cs_2", object: "checkout.session", mode: "subscription", subscription: "sub_2", customer: "cus_1" });
    assert.equal((await completed()).status, 200);
    assert.deepEqual(api.calls.cancel, [["sub_2", { invoice_now: false, prorate: false }]]);
    assert.deepEqual(api.calls.refunds, [[{ payment_intent: "pi_2" }, { idempotencyKey: "second-sub-refund-sub_2" }]]);
    assert.deepEqual({ ...(db.prepare("SELECT stripe_subscription_id, subscription_status FROM user_billing WHERE user_id = 'u1'").get() as any) }, { stripe_subscription_id: "sub_1", subscription_status: "active" });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM alert_log").get() as any).n, 1, "the owner is told");
    assert.deepEqual(woken, []);
    // Stripe sends it again: cancelled already, the same key: one refund
    assert.equal((await completed()).status, 200);
    assert.equal(api.calls.refunds.length, 2);
    assert.equal(api.calls.byKey.size, 1, "refunded once");
  } finally {
    api.restore();
  }
});

await test("cancelSecondSubscription: what the owner's alert says; a trialing or unpaid first invoice is not refunded; an older invoice's charge is", async () => {
  const stripe = new Stripe("sk_test_dummy");
  for (const [invoice, refunds, text] of [
    [{ id: "in_t", status: "paid", amount_paid: 0, currency: "usd", payment_intent: null }, 0, /Nothing was charged for it \(invoice in_t: paid, 0 paid\)/],
    [{ id: "in_u", status: "open", amount_paid: 0, currency: "usd", payment_intent: "pi_u" }, 0, /Nothing was charged for it \(invoice in_u: open/],
    [null, 0, /Nothing was charged for it \(no invoice\)/],
    [{ id: "in_c", status: "paid", amount_paid: 5000, currency: "usd", charge: "ch_c" }, 1, /Its first invoice in_c was paid: 5000 USD \(smallest unit\) refunded in full \(refund re_1\)/]
  ] as const) {
    const api = fakeStripeApi(invoice as any);
    try {
      const out = await cancelSecondSubscription(stripe, "sub_9");
      assert.equal(out.cancelled, true);
      assert.equal(api.calls.refunds.length, refunds, JSON.stringify(invoice));
      assert.match(out.text, text);
      if (refunds) assert.deepEqual(api.calls.refunds[0], [{ charge: "ch_c" }, { idempotencyKey: "second-sub-refund-sub_9" }]);
    } finally {
      api.restore();
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
