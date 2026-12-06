// Tests for waking companies when a plan becomes active (src/plan.ts
// planActive, used by the Stripe webhook in src/stripe.ts): after a
// checkout or a subscription updated to active or trialing, every active
// company of the user gets one /wake (paused app crons resume, see
// app-crons.ts), companies activated just now are woken once, other users'
// and inactive companies aren't. The webhook runs with a real Stripe
// signature (stripe's test header helper) on Node's SQLite standing in for
// D1 and a fake Durable Object namespace that records /wake.
// Run: npm run check:plan-wake (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import Stripe from "stripe";
import { planActive } from "../src/platform/plan";
import { handleWebhook } from "../src/capabilities/payments/stripe";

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

await test("planActive: every active company is woken once; newly activated ones once; others not", async () => {
  const { db, env, woken } = setup();
  db.prepare("UPDATE user_billing SET subscription_status = 'active', subscribed_company_count = 3 WHERE user_id = 'u1'").run();
  await planActive(env, "u1", 3);
  assert.deepEqual([...woken].sort(), ["a", "b", "c"]);
  assert.equal((db.prepare("SELECT active FROM company WHERE id = 'b'").get() as any).active, 1, "the free slot was filled");
  // Again (a repeated webhook): the same wakes, nothing else changes
  woken.length = 0;
  await planActive(env, "u1", 3);
  assert.deepEqual([...woken].sort(), ["a", "c", "b"].sort());
});

await test("webhook: a subscription back to active (from past_due) wakes the active companies", async () => {
  const { db, env, woken } = setup();
  const res = await webhook(env, "customer.subscription.updated", sub("active", 2));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((db.prepare("SELECT subscription_status FROM user_billing WHERE user_id = 'u1'").get() as any).subscription_status, "active");
  assert.deepEqual([...woken].sort(), ["a", "c"]);
  assert.ok(!woken.includes("b"), "the plan covers 2: b stays inactive and asleep");
  assert.ok(!woken.includes("other"), "another user's company");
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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
