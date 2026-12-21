// Checks for public verified revenue (research/verified-revenue.md):
// node scripts/check.mjs verified-revenue. Stripe is faked (no network);
// the real worker with D1 on Node's SQLite (every migration, in order) and
// a fake company object that runs the real refreshRevenue on a Map.
// - the switch: off by default, the owner's only (not an admin, a member,
//   signed out, the AI: no tool), agreed text and time and user kept, in
//   the company's activity, a handover turns it off;
// - the numbers (payments/revenue.ts): refunds and lost disputes off the
//   payment's month, the default currency (other currencies converted by
//   their balance transaction, else left out), the 12 months and the
//   current one so far, paying customers, MRR per interval with discounts;
// - fewer than 5 customers: ranges and "fewer than 5" (also MRR);
// - per app: the platform's tag on the payment or its invoice's
//   subscription, "other", every part a range when one has fewer than 5;
//   the founder's shared account: only the company's own payments;
// - the proxy sets firmkit_app on what an app's key makes, strips it from
//   every caller (an app can't claim another's sales, the AI none);
// - the page, the JSON and the badge; off: all three gone at once, the
//   object's numbers deleted; the daily run;
// - the statement and its signature (a test signer: verified with its
//   public key, a changed payload fails), and signed: false without one;
// - no customer data in anything published.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import {
  FEWER,
  REVENUE_STATEMENT_TYPE,
  computeRevenue,
  rangeOf,
  revenueSigner,
  revenueWindow,
  signedSnapshot,
  type RevenueEnvelope,
  type RevenueSigner,
  type RevenueStatement,
  type StripeGet
} from "../src/capabilities/payments/revenue";
import { SNAPSHOT_KEY, refreshPublicRevenue, refreshRevenue, revenueSwitch, setRevenuePublic } from "../src/platform/revenue-public";
import { jsonOf } from "../src/platform/pages/revenue-page";
import { handleStripeApi } from "../src/capabilities/payments/stripe-proxy";
import { STRIPE_API_HOST, newApiKey, registerKey } from "../src/capabilities/payments/stripe-connect";
import { protectAppTag } from "../src/capabilities/payments/stripe-owner";
import { companyPageHTML } from "../src/platform/pages/account-pages";
import { SURFACE } from "../src/mcp/tool-surface";
import { BRANDS } from "../src/platform/brand";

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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 12).join("\n  "));
  }
}

// ---------- Stripe, faked: one account's objects ----------

const NOW = Date.UTC(2026, 11, 15, 12); // 15 Dec 2026
const at = (y: number, m: number, d = 10) => Date.UTC(y, m - 1, d, 12) / 1000;
const bt = (amount: number, currency = "eur") => ({ object: "balance_transaction", amount, currency });
let seq = 0;
function charge(o: { cus?: string | null; amount: number; created: number; currency?: string; bt?: any; app?: string; refunded?: number; disputed?: boolean; pi?: string; paid?: boolean; livemode?: boolean; email?: string; meta?: Record<string, string> }) {
  const id = "ch_" + ++seq;
  return {
    object: "charge",
    id,
    paid: o.paid ?? true,
    status: o.paid === false ? "failed" : "succeeded",
    livemode: o.livemode ?? true,
    amount: o.amount,
    amount_captured: o.paid === false ? 0 : o.amount,
    amount_refunded: o.refunded ?? 0,
    currency: o.currency ?? "eur",
    created: o.created,
    customer: o.cus === undefined ? "cus_" + seq : o.cus,
    billing_details: { email: o.email ?? null, name: "Private Person" },
    payment_intent: o.pi ?? "pi_" + seq,
    disputed: !!o.disputed,
    metadata: { ...(o.app ? { firmkit_app: o.app } : {}), ...(o.meta || {}) },
    balance_transaction: o.bt === undefined ? bt(o.amount, o.currency ?? "eur") : o.bt
  };
}
interface Account {
  currency: string;
  charges: any[];
  disputes: any[];
  invoices: any[];
  subscriptions: any[];
}
const accounts: Record<string, Account> = {};
const calls: { path: string; params: Record<string, unknown>; account?: string }[] = [];
/** Stripe's list answer, paged by limit and starting_after, filtered by created[gte] */
function page(list: any[], params: Record<string, any>) {
  const gte = Number(params.created?.gte ?? params["created[gte]"] ?? -Infinity);
  const rows = list.filter((x) => !(Number(x.created) < gte));
  const after = params.starting_after;
  const from = after ? rows.findIndex((x) => x.id === after) + 1 : 0;
  const limit = Number(params.limit) || 10;
  return { object: "list", data: rows.slice(from, from + limit), has_more: from + limit < rows.length };
}
const fakeGet: StripeGet = async (path, params, account) => {
  calls.push({ path, params, account });
  const acct = path.match(/^\/v1\/accounts\/(acct_\w+)$/);
  if (acct) return { id: acct[1], default_currency: accounts[acct[1]]?.currency ?? "eur" };
  const a = accounts[account || ""];
  if (!a) throw new Error("no such account: " + account);
  if (path === "/v1/charges") return page(a.charges, params);
  if (path === "/v1/disputes") return page(a.disputes, params);
  if (path === "/v1/invoices") return page(a.invoices, params);
  if (path === "/v1/subscriptions") return page(a.subscriptions, params);
  throw new Error("not faked: " + path);
};
const sub = (o: { cus: string; amount: number; interval?: string; count?: number; qty?: number; currency?: string; discounts?: any[]; meta?: Record<string, string> }) => ({
  object: "subscription",
  id: "sub_" + ++seq,
  status: "active",
  customer: o.cus,
  currency: o.currency ?? "eur",
  created: at(2026, 1),
  metadata: o.meta || {},
  discounts: o.discounts || [],
  items: { data: [{ quantity: o.qty ?? 1, price: { unit_amount: o.amount, currency: o.currency ?? "eur", recurring: { interval: o.interval ?? "month", interval_count: o.count ?? 1, usage_type: "licensed" } } }] }
});

/** The main account: a month with 8 customers (Nov), one with 2 (Oct), this one so far (Dec) */
function mainAccount(): Account {
  const nov = at(2026, 11);
  const charges = [
    ...["a", "b", "c", "d", "e"].map((c) => charge({ cus: "cus_" + c, amount: 10000, created: nov, app: "shop" })),
    charge({ cus: "cus_f", amount: 20000, created: nov, refunded: 5000 }), // other, refunded in part
    charge({ cus: "cus_g", amount: 30000, created: nov, disputed: true }), // a lost dispute: nothing kept, not a paying customer
    charge({ cus: "cus_h", amount: 5000, created: nov, currency: "usd", bt: bt(4600) }), // dollars, settled in euros
    charge({ cus: "cus_i", amount: 7000, created: nov, currency: "gbp", bt: bt(7000, "gbp") }), // settled in pounds: not counted
    charge({ cus: "cus_j", amount: 2000, created: nov, pi: "pi_sub1" }), // a subscription's invoice: its app from the invoice
    charge({ cus: "cus_k", amount: 9999, created: nov, paid: false }), // failed
    charge({ cus: "cus_l", amount: 9999, created: nov, livemode: false }), // a test payment
    charge({ cus: "cus_a", amount: 25000, created: at(2026, 10), app: "shop" }),
    charge({ cus: null, email: "Someone@Example.com", amount: 80000, created: at(2026, 10) }),
    charge({ cus: "cus_z", amount: 999, created: at(2026, 12, 2) }),
    charge({ cus: "cus_old", amount: 50000, created: at(2025, 12, 31) }) // before the 12 months
  ];
  return {
    currency: "eur",
    charges,
    disputes: [
      { id: "dp_1", object: "dispute", charge: charges[6].id, status: "lost", amount: 30000, created: nov + 86400 },
      { id: "dp_2", object: "dispute", charge: charges[0].id, status: "won", amount: 10000, created: nov + 86400 }
    ],
    invoices: [
      { id: "in_1", object: "invoice", status: "paid", created: nov - 60, metadata: {}, parent: { type: "subscription_details", subscription_details: { metadata: { firmkit_app: "members" } } }, payments: { data: [{ payment: { type: "payment_intent", payment_intent: "pi_sub1" } }] } },
      { id: "in_2", object: "invoice", status: "paid", created: nov - 60, metadata: { firmkit_app: "Not An App!" }, payments: { data: [{ payment: { type: "charge", charge: charges[5].id } }] } }
    ],
    subscriptions: [
      sub({ cus: "cus_a", amount: 1000, qty: 2 }), // 2000 a month
      sub({ cus: "cus_b", amount: 12000, interval: "year" }), // 1000
      sub({ cus: "cus_c", amount: 1000, interval: "week" }), // 4333.33
      sub({ cus: "cus_d", amount: 5000, discounts: [{ coupon: { percent_off: 20 } }] }), // 4000
      sub({ cus: "cus_e", amount: 3000, discounts: [{ source: { coupon: { amount_off: 1000, currency: "eur" } } }, { coupon: { percent_off: 50 }, end: NOW / 1000 - 10 }] }), // 2000 (the 50% ended)
      sub({ cus: "cus_f", amount: 9900, currency: "usd" }) // dollars: not counted
    ]
  };
}

// ---------- The numbers ----------

await test("12 months: this one so far and the 11 before, from the first of the first", () => {
  const w = revenueWindow(NOW);
  assert.equal(w.months.length, 12);
  assert.equal(w.months[0], "2026-01");
  assert.equal(w.months[11], "2026-12");
  assert.equal(w.start, Date.UTC(2026, 0, 1) / 1000);
  assert.deepEqual(revenueWindow(Date.UTC(2027, 1, 3)).months.slice(0, 2), ["2026-03", "2026-04"]);
});

await test("ranges below 5 customers: under 100, 100–500, 500–1,000, over 1,000, in the currency's own units", () => {
  assert.equal(rangeOf(0, "eur").text, "under €100");
  assert.equal(rangeOf(9999, "eur").text, "under €100");
  assert.equal(rangeOf(10000, "eur").text, "€100–€500");
  assert.equal(rangeOf(49999, "eur").text, "€100–€500");
  assert.equal(rangeOf(50000, "eur").text, "€500–€1,000");
  assert.equal(rangeOf(100000, "eur").text, "over €1,000");
  assert.deepEqual(rangeOf(100000, "eur"), { exact: false, min: 100000, max: null, text: "over €1,000" });
  assert.equal(rangeOf(99, "jpy").text, "under ¥100", "a currency without cents");
  assert.equal(rangeOf(-500, "eur").text, "under €100");
});

accounts.acct_main = mainAccount();
const st = await computeRevenue({ slug: "rose", sources: [{ account: "acct_main", its: null }], get: fakeGet, nowMs: NOW });
const month = (s: RevenueStatement, m: string) => s.months.find((x) => x.month === m)!;

await test("a month with 8 paying customers: exact; refunds and a lost dispute off it, dollars at their balance transaction, pounds left out", () => {
  assert.equal(st.type, REVENUE_STATEMENT_TYPE);
  assert.equal(st.currency, "eur");
  assert.deepEqual(st.period, { from: "2026-01", to: "2026-12" });
  const nov = month(st, "2026-11");
  // 5 × 100 (shop) + 200 − 50 refunded + 0 (lost dispute) + 46 (USD settled in EUR) + 20 (members)
  assert.deepEqual(nov.revenue, { exact: true, amount: 71600, text: "€716.00" });
  assert.equal(nov.customers, 8, "a, b, c, d, e, f, h, j: not g (all lost), not the pounds, the failed or the test payment");
  assert.equal(st.notCounted.otherCurrency, 2, "the pounds payment and the dollar subscription");
  assert.ok(!nov.partial);
  assert.equal(month(st, "2026-12").partial, true, "this month, so far");
  assert.deepEqual(month(st, "2026-06").revenue, { exact: true, amount: 0, text: "€0.00" });
  assert.equal(month(st, "2026-06").customers, 0);
  assert.ok(calls.some((c) => c.path === "/v1/charges" && (c.params as any).created.gte === Date.UTC(2026, 0, 1) / 1000), "asked from the first month's start");
  assert.ok(!st.months.some((m) => m.month === "2025-12"));
});

await test("a month with fewer than 5: ranges and \"fewer than 5\"; the current one too", () => {
  const oct = month(st, "2026-10");
  assert.deepEqual(oct.revenue, { exact: false, min: 100000, max: null, text: "over €1,000" });
  assert.equal(oct.customers, FEWER);
  const dec = month(st, "2026-12");
  assert.equal(dec.revenue.text, "under €100");
  assert.equal(dec.customers, FEWER);
});

await test("per app: the platform's tag on the payment, a subscription's from its invoice, the rest is other; one part under 5 makes every part a range", () => {
  const nov = month(st, "2026-11");
  assert.deepEqual(
    nov.apps.map((a) => [a.app, a.revenue.text]),
    [
      ["members", "under €100"], // 20 through its subscription's invoice
      ["shop", "€500–€1,000"] // 500, 5 customers, but other has 2 and members 1
    ]
  );
  assert.equal(nov.other?.text, "€100–€500", "150 + 46: f and h (an invoice's tag that isn't an app name counts as none)");
  assert.ok(nov.apps.every((a) => !a.revenue.exact) && !nov.other!.exact);
  assert.equal(month(st, "2026-10").apps[0].app, "shop");
  assert.deepEqual(month(st, "2026-12").apps, [], "no app that month: no split");
  assert.equal(month(st, "2026-12").other, null);
});

await test("per app, exact when every part has 5 or more", async () => {
  const sep = at(2026, 9);
  accounts.acct_split = {
    currency: "eur",
    charges: [...[1, 2, 3, 4, 5].map((i) => charge({ cus: "cus_s" + i, amount: 1000, created: sep, app: "shop" })), ...[1, 2, 3, 4, 5].map((i) => charge({ cus: "cus_o" + i, amount: 2000, created: sep }))],
    disputes: [],
    invoices: [],
    subscriptions: []
  };
  const s = await computeRevenue({ slug: "x", sources: [{ account: "acct_split", its: null }], get: fakeGet, nowMs: NOW });
  const m = month(s, "2026-09");
  assert.deepEqual(m.revenue, { exact: true, amount: 15000, text: "€150.00" });
  assert.equal(m.customers, 10);
  assert.deepEqual(m.apps, [{ app: "shop", revenue: { exact: true, amount: 5000, text: "€50.00" } }]);
  assert.deepEqual(m.other, { exact: true, amount: 10000, text: "€100.00" });
  assert.equal(s.mrr, null, "no subscriptions: no MRR");
  assert.ok(!calls.some((c) => c.account === "acct_split" && c.path === "/v1/disputes"), "no dispute: disputes not read");
});

await test("MRR: active subscriptions per month (year, week, quantity), discounts that still run, other currencies out; 5 subscribers: exact", () => {
  // 2000 + 1000 + 1000·52/12 + 5000·0.8 + (3000 − 1000)
  assert.deepEqual(st.mrr, { revenue: { exact: true, amount: 13333, text: "€133.33" }, subscriptions: 5 });
});

await test("MRR with fewer than 5 subscribers: a range", async () => {
  accounts.acct_few = { currency: "eur", charges: [], disputes: [], invoices: [], subscriptions: [sub({ cus: "cus_1", amount: 200000 }), sub({ cus: "cus_2", amount: 500 })] };
  const s = await computeRevenue({ slug: "x", sources: [{ account: "acct_few", its: null }], get: fakeGet, nowMs: NOW });
  assert.deepEqual(s.mrr, { revenue: { exact: false, min: 100000, max: null, text: "over €1,000" }, subscriptions: FEWER });
});

await test("many payments: read page by page; more than the limit: an error, nothing half counted", async () => {
  const aug = at(2026, 8);
  accounts.acct_many = { currency: "eur", charges: Array.from({ length: 250 }, (_, i) => charge({ cus: "cus_m" + i, amount: 100, created: aug })), disputes: [], invoices: [], subscriptions: [] };
  const s = await computeRevenue({ slug: "x", sources: [{ account: "acct_many", its: null }], get: fakeGet, nowMs: NOW });
  assert.deepEqual(month(s, "2026-08").revenue, { exact: true, amount: 25000, text: "€250.00" });
  assert.equal(month(s, "2026-08").customers, 250);
  const tooMany: StripeGet = async (path, params, account) => (path === "/v1/charges" ? { data: [charge({ amount: 1, created: aug })], has_more: true } : fakeGet(path, params, account));
  await assert.rejects(computeRevenue({ slug: "x", sources: [{ account: "acct_many", its: null }], get: tooMany, nowMs: NOW }), /too many to count/);
});

await test("the founder's shared account: only this company's own payments and subscriptions", async () => {
  const nov = at(2026, 11);
  accounts.acct_shared = {
    currency: "eur",
    charges: [charge({ cus: "cus_x", amount: 4000, created: nov, meta: { openpolsia_company: "co_rose" } }), charge({ cus: "cus_y", amount: 9000, created: nov, meta: { openpolsia_company: "co_other" } })],
    disputes: [],
    invoices: [],
    subscriptions: [sub({ cus: "cus_x", amount: 700, meta: { openpolsia_company: "co_rose" } }), sub({ cus: "cus_y", amount: 9000, meta: { openpolsia_company: "co_other" } })]
  };
  const its = (o: any) => o?.metadata?.openpolsia_company === "co_rose";
  const s = await computeRevenue({ slug: "rose", sources: [{ account: "acct_shared", its }], get: fakeGet, nowMs: NOW });
  assert.equal(month(s, "2026-11").revenue.text, "under €100", "40, not 130");
  assert.equal(s.mrr?.revenue.text, "under €100");
  assert.match(s.source, /^stripe connected account [0-9a-f]{16}$/);
});

await test("no live Stripe account: no currency, nothing sold, no Stripe call", async () => {
  const before = calls.length;
  const s = await computeRevenue({ slug: "new", sources: [], get: fakeGet, nowMs: NOW });
  assert.equal(s.currency, null);
  assert.equal(s.months.length, 12);
  assert.equal(s.mrr, null);
  assert.equal(calls.length, before);
});

// ---------- No customer data ----------

const PRIVATE = /cus_|ch_|pi_|in_\d|sub_|dp_|acct_|Private Person|@example\.com|someone/i;
await test("no customer data in the statement: no ids, emails, names, single payments; the account only as a hash", () => {
  const text = JSON.stringify(st);
  assert.ok(!PRIVATE.test(text), text.match(PRIVATE)?.[0]);
  assert.match(st.source, /^stripe connected account [0-9a-f]{16}$/);
  assert.ok(!text.includes("acct_main"));
});

// ---------- The statement and its signature ----------

const pair = (await crypto.subtle.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"])) as CryptoKeyPair;
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const testSigner: RevenueSigner = {
  async sign(s) {
    const bytes = new TextEncoder().encode(JSON.stringify(s));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" } as any, pair.privateKey, bytes));
    return { alg: "Ed25519", keyId: "fk-test", key: "https://firmkit.ai/.well-known/firmkit-attest", payload: b64(bytes), signature: b64(sig) };
  }
};
const verify = async (env: RevenueEnvelope) =>
  crypto.subtle.verify({ name: "Ed25519" } as any, pair.publicKey, Uint8Array.from(atob(env.signature), (c) => c.charCodeAt(0)), Uint8Array.from(atob(env.payload), (c) => c.charCodeAt(0)));

await test("signed: the envelope's payload is the statement as shown, its signature checks with the public key; a changed payload doesn't", async () => {
  const snap = await signedSnapshot(st, testSigner);
  assert.ok(snap.envelope);
  const signed = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(snap.envelope!.payload), (c) => c.charCodeAt(0))));
  assert.deepEqual(signed, st);
  assert.equal(signed.company, "rose");
  assert.equal(signed.currency, "eur");
  assert.ok(signed.months.length === 12 && signed.months.some((m: any) => m.apps.length), "monthly figures as shown, with the split");
  assert.ok(signed.computedAt && signed.source.startsWith("stripe connected account "));
  assert.equal(await verify(snap.envelope!), true);
  const forged = { ...snap.envelope!, payload: b64(new TextEncoder().encode(JSON.stringify({ ...st, company: "other" }))) };
  assert.equal(await verify(forged), false);
  const json = jsonOf(snap, BRANDS.firmkit, "Rose", "https://firmkit.ai/revenue/rose");
  assert.equal(json.signed, true);
  assert.equal((json as any).envelope.keyId, "fk-test");
});

await test("no signer on this server yet (wired after #867): signed: false, the statement still there", async () => {
  assert.equal(await revenueSigner({}, "firmkit.ai"), null);
  const snap = await signedSnapshot(st, null);
  assert.equal(snap.envelope, null);
  const json = jsonOf(snap, BRANDS.firmkit, "Rose", "https://firmkit.ai/revenue/rose");
  assert.equal(json.signed, false);
  assert.ok(!("envelope" in json));
  assert.deepEqual(json.statement, st);
});

// ---------- The proxy: which app made it ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const exec = (q: string, args: any[]) => {
    if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    }
    return { success: true, results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: {} };
  };
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = exec(q, args).results[0];
      return r ? (col ? r[col] : r) : null;
    },
    all: async () => exec(q, args),
    run: async () => exec(q, args),
    _exec: () => exec(q, args)
  });
  return { prepare: (q: string) => stmt(q), batch: async (list: any[]) => list.map((s) => s._exec()) } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
main.exec("PRAGMA foreign_keys = OFF");
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
const NOW_ISO = new Date().toISOString();
const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

/** Requests that reached Stripe: path, the Stripe-Account, the form */
const sent: { path: string; account: string | null; form: URLSearchParams; method: string }[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url ?? input));
  if (url.hostname !== "api.stripe.com") throw new Error("no network in checks: " + url);
  const headers = new Headers(init.headers);
  const account = headers.get("stripe-account");
  const method = String(init.method || "GET").toUpperCase();
  if (method !== "GET") {
    sent.push({ path: url.pathname, account, method, form: new URLSearchParams(String(init.body || "")) });
    return Response.json({ id: "obj_1", object: "checkout.session", url: "https://checkout.stripe.com/x" });
  }
  // A GET: the fake accounts above, the query as Stripe's form encoding
  const params: Record<string, string> = {};
  for (const [k, v] of url.searchParams) params[k] = v;
  if (/^\/v1\/prices\//.test(url.pathname)) return Response.json({ id: url.pathname.split("/").pop(), recurring: url.pathname.endsWith("rec") ? { interval: "month" } : null });
  try {
    return Response.json(await fakeGet(url.pathname, params, account || undefined));
  } catch (e) {
    return Response.json({ error: { message: String(e) } }, { status: 404 });
  }
}) as typeof fetch;

run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('ann', 'Ann', 'ann@owner.example', 1, ?, ?), ('bob', 'Bob', 'bob@admin.example', 1, ?, ?), ('cy', 'Cy', 'cy@member.example', 1, ?, ?)`, NOW_ISO, NOW_ISO, NOW_ISO, NOW_ISO, NOW_ISO, NOW_ISO);
run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('co_rose', 'ann', 'Rose <Bakery>', 'rose', 'idea', ?)`, NOW_ISO);
run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('co_rose', 'bob', 'admin', ?), ('co_rose', 'cy', 'member', ?)`, NOW_ISO, NOW_ISO);
for (const mode of ["test", "live"]) run(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, created_at, updated_at) VALUES ('co_rose', ?, ?, 1, ?, ?)`, mode, mode === "live" ? "acct_main" : "acct_test", NOW_ISO, NOW_ISO);

const stores = new Map<string, Map<string, unknown>>();
const storeOf = (id: string) => {
  if (!stores.has(id)) stores.set(id, new Map());
  const m = stores.get(id)!;
  return { get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => void m.set(k, structuredClone(v)), delete: async (k: string) => m.delete(k) };
};
let doCalls: string[] = [];
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    revenueRefresh: async (cid: string) => (doCalls.push("refresh:" + cid), refreshRevenue(env, cid, storeOf(id), NOW)),
    revenueSnapshot: async () => (doCalls.push("read:" + id), (await storeOf(id).get(SNAPSHOT_KEY)) ?? null),
    revenueClear: async () => (doCalls.push("clear:" + id), void (await storeOf(id).delete(SNAPSHOT_KEY)))
  })
};
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x", STRIPE_CONNECT_LIVE_KEY: "rk_live_platform", STRIPE_TEST_SECRET_KEY: "sk_test_platform" };
let waits: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
const settle = async () => {
  while (waits.length) await Promise.allSettled(waits.splice(0));
};
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const open = async (url: string, init: RequestInit = {}) => {
  const req = new Request(url, { redirect: "manual", ...init });
  req.headers.set("user-agent", BROWSER);
  const res = await worker.fetch(req, env, ctx);
  await settle();
  return res;
};
async function cookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  run(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`, crypto.randomUUID(), exp, token, NOW_ISO, NOW_ISO, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}
const toggle = async (who: string | null, body: unknown) =>
  open(`${ORIGIN}/api/company/co_rose/revenue-public`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(who ? { cookie: await cookie(who) } : {}) }, body: JSON.stringify(body) });

const proxy = (key: string, path: string, body: string) =>
  handleStripeApi(new Request(`https://${STRIPE_API_HOST}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" }, body }), env, { via: "app", companyId: "co_rose", waitUntil: () => {} } as any);

await test("the proxy: an app's checkout carries firmkit_app where Stripe passes it to the payment and the subscription; an app can't set another's, the AI none", async () => {
  const shopKey = newApiKey("test");
  await registerKey(DB, { id: "k_shop", key: shopKey, companyId: "co_rose", mode: "test", holder: "app:shop:preview" });
  const aiKey = newApiKey("test");
  await registerKey(DB, { id: "k_ai", key: aiKey, companyId: "co_rose", mode: "test", holder: "ai" });
  sent.length = 0;
  let r = await proxy(shopKey, "/v1/checkout/sessions", "mode=payment&line_items[0][price]=price_1&line_items[0][quantity]=1&metadata[firmkit_app]=members&payment_intent_data[metadata][firmkit_app]=members&metadata[order]=7");
  assert.equal(r.status, 200, await r.clone().text());
  let f = sent.at(-1)!.form;
  assert.equal(f.get("metadata[firmkit_app]"), "shop");
  assert.equal(f.get("payment_intent_data[metadata][firmkit_app]"), "shop", "on the payment: what the charge carries");
  assert.equal(f.getAll("metadata[firmkit_app]").length, 1);
  assert.equal(f.get("metadata[order]"), "7", "its own metadata stays");
  r = await proxy(shopKey, "/v1/checkout/sessions", "mode=subscription&line_items[0][price]=price_rec&line_items[0][quantity]=1");
  f = sent.at(-1)!.form;
  assert.equal(f.get("subscription_data[metadata][firmkit_app]"), "shop", "a subscription: on it, so its invoices say it");
  r = await proxy(shopKey, "/v1/payment_links", "line_items[0][price]=price_rec&line_items[0][quantity]=1");
  assert.equal(sent.at(-1)!.form.get("subscription_data[metadata][firmkit_app]"), "shop", "a payment link of a recurring price");
  r = await proxy(shopKey, "/v1/payment_links", "line_items[0][price]=price_one&line_items[0][quantity]=1");
  assert.equal(sent.at(-1)!.form.get("payment_intent_data[metadata][firmkit_app]"), "shop", "... of a one-time price");
  // An update can't move a payment to another app either
  r = await proxy(shopKey, "/v1/payment_intents/pi_9", "metadata[firmkit_app]=members");
  assert.equal(sent.at(-1)!.form.get("metadata[firmkit_app]"), null);
  // The AI acts for no app: nothing set, its own value taken out
  r = await proxy(aiKey, "/v1/payment_links", "line_items[0][price]=price_one&line_items[0][quantity]=1&metadata[firmkit_app]=shop");
  f = sent.at(-1)!.form;
  assert.ok(![...f.keys()].some((k) => k.includes("firmkit_app")), f.toString());
});

await test("protectAppTag: at any depth, only that key", () => {
  const l = new URLSearchParams("metadata[firmkit_app]=a&subscription_data[metadata][firmkit_app]=b&metadata[other]=c&firmkit_app=d");
  assert.deepEqual(protectAppTag(l).sort(), ["metadata[firmkit_app]", "subscription_data[metadata][firmkit_app]"]);
  assert.equal(l.toString(), "metadata%5Bother%5D=c&firmkit_app=d");
});

// ---------- The switch ----------

await test("off by default: no row, no page, no JSON, no badge, nothing read from Stripe", async () => {
  assert.deepEqual(await revenueSwitch(DB, "co_rose"), { on: false, onAt: null });
  const before = calls.length;
  for (const p of ["/revenue/rose", "/revenue/rose.json", "/revenue/rose.svg"]) assert.equal((await open(ORIGIN + p)).status, 404, p);
  assert.equal(calls.length, before);
  assert.deepEqual(doCalls, []);
});

await test("only the owner turns it on: signed out 401, an admin or a member 404; the AI has no tool for it", async () => {
  assert.equal((await toggle(null, { on: true, agreed: true })).status, 401);
  assert.equal((await toggle("bob", { on: true, agreed: true })).status, 404);
  assert.equal((await toggle("cy", { on: true, agreed: true })).status, 404);
  assert.equal((await revenueSwitch(DB, "co_rose")).on, false);
  // No tool or tool field reaches it; the page's route is its only caller
  assert.ok(!/revenue.?public|showRevenue/i.test(JSON.stringify(SURFACE)), "no MCP tool names it");
  const company = readFileSync(join(ROOT, "src/mcp/tools/company.ts"), "utf8");
  assert.ok(!/revenue_public|setRevenuePublic/.test(company), "updateCompany doesn't set it");
  const callers = readdirSync(join(ROOT, "src"), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts") && readFileSync(join(ROOT, "src", f), "utf8").includes("setRevenuePublic("));
  assert.deepEqual(callers.sort(), ["platform/revenue-public.ts", "worker.ts"]);
});

await test("on needs the text agreed; then the time, the owner and the text are kept, in the activity, and the numbers made at once in the company's object", async () => {
  const no = await toggle("ann", { on: true });
  assert.equal(no.status, 400);
  assert.match((await no.json()).error, /^Read and agree first: Anyone can then see/);
  const r = await toggle("ann", { on: true, agreed: true });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, on: true, page: "https://openpolsia.com/revenue/rose" });
  const row = q(`SELECT * FROM revenue_public WHERE company_id = 'co_rose'`)[0];
  assert.equal(row.on_by, "ann");
  assert.ok(row.on_at && !row.off_at);
  assert.match(row.agreed, /^Anyone can then see this company's revenue at https:\/\/openpolsia\.com\/revenue\/rose: .*fewer than 5 paying customers shows a range/);
  assert.ok(q(`SELECT detail FROM company_audit WHERE company_id = 'co_rose' AND action = 'company.revenuePublic'`).some((a) => a.detail === "on"));
  assert.ok(doCalls.includes("refresh:co_rose"));
  assert.ok(stores.get("co_rose")!.get(SNAPSHOT_KEY), "kept in the company's object");
  assert.ok(q(`SELECT snapshot_at FROM revenue_public WHERE company_id = 'co_rose'`)[0].snapshot_at);
});

await test("the page: the months, MRR, per app, the verified line, the site's footer; escaped; no script", async () => {
  const r = await open(`${ORIGIN}/revenue/rose`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<h1>Rose &lt;Bakery&gt;<\/h1>/);
  assert.ok(html.includes("€716.00") && html.includes("over €1,000") && html.includes(FEWER), "exact and ranges");
  assert.ok(html.includes("€133.33") && html.includes("MRR"));
  assert.ok(html.includes("<h3>By app</h3>") && html.includes(">members<") && html.includes("Other sales"));
  assert.ok(html.includes("How this is verified") && html.includes("reads these numbers from the company's own Stripe account"));
  assert.ok(html.includes('href="/privacy"') && html.includes('href="/terms"') && html.includes('href="/pricing"'), "siteFooter");
  assert.ok(!/<script/i.test(html));
  assert.match(r.headers.get("content-security-policy") || "", /default-src 'none'/);
  assert.equal(r.headers.get("cache-control"), "public, max-age=60");
  assert.ok(!PRIVATE.test(html.replace(/<style>[\s\S]*?<\/style>/, "")), html.match(PRIVATE)?.[0]);
});

await test("the JSON: the statement as shown, signed: false until #867's key; the badge: MRR; neither holds customer data", async () => {
  const j = await (await open(`${ORIGIN}/revenue/rose.json`)).json();
  assert.equal(j.signed, false);
  assert.equal(j.company, "rose");
  assert.equal(j.statement.currency, "eur");
  assert.equal(j.statement.months.find((m: any) => m.month === "2026-11").revenue.amount, 71600);
  assert.ok(!PRIVATE.test(JSON.stringify(j)));
  const svg = await open(`${ORIGIN}/revenue/rose.svg`);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  const s = await svg.text();
  assert.ok(s.includes("verified MRR") && s.includes("€133.33"));
  // firmkit.ai: the same, in its brand
  const fk = await (await open(`https://firmkit.ai/revenue/rose`)).text();
  assert.ok(fk.includes("Firmkit reads these numbers"));
});

await test("the company page: the owner's switch with the text to agree to; others only the link while it is on", () => {
  const co = { id: "co_rose", name: "Rose", slug: "rose", role: "owner", appsHost: "rose.openpolsia.app", address: "x", apps: [], domains: [], parked: [], repos: [], people: [], site: null } as any;
  const view = (on: boolean, owner: boolean) => ({ on, owner, url: "https://openpolsia.com/revenue/rose", confirm: 'Anyone "can" <see>', label: "Show revenue publicly" });
  const owner = companyPageHTML({ email: "a@x", company: co, approvals: 0, revenue: view(false, true) });
  assert.ok(owner.includes('onchange="revenuePublic(this)"') && owner.includes('data-confirm="Anyone &quot;can&quot; &lt;see&gt;"') && owner.includes("<span>Show revenue publicly</span>"));
  assert.ok(owner.includes("function revenuePublic(box)") && owner.includes("confirm(box.getAttribute('data-confirm'))"));
  assert.ok(!owner.includes("/revenue/rose</a>"), "off: no link");
  assert.ok(companyPageHTML({ email: "a@x", company: co, approvals: 0, revenue: view(true, true) }).includes("checked onchange=\"revenuePublic(this)\""));
  const member = companyPageHTML({ email: "a@x", company: { ...co, role: "member" }, approvals: 0, revenue: view(true, false) });
  assert.ok(!member.includes("revenuePublic") && member.includes("openpolsia.com/revenue/rose</a>"));
  assert.ok(!companyPageHTML({ email: "a@x", company: co, approvals: 0 }).includes('id="revenue"'));
});

await test("off: the page, the JSON and the badge are gone at once, the object's numbers deleted, in the activity", async () => {
  const r = await toggle("ann", { on: false });
  assert.equal(r.status, 200);
  for (const p of ["/revenue/rose", "/revenue/rose.json", "/revenue/rose.svg"]) assert.equal((await open(ORIGIN + p)).status, 404, p);
  assert.ok(doCalls.includes("clear:co_rose"));
  assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), undefined);
  const row = q(`SELECT * FROM revenue_public WHERE company_id = 'co_rose'`)[0];
  assert.ok(row.off_at && row.off_by === "ann" && row.on_at === null && row.snapshot_at === null);
  assert.ok(q(`SELECT detail FROM company_audit WHERE company_id = 'co_rose' AND action = 'company.revenuePublic'`).some((a) => a.detail === "off"));
});

await test("off while it was being computed: nothing kept", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  const slowGet = (globalThis.fetch as any);
  let turnedOff = false;
  globalThis.fetch = (async (input: any, init: any) => {
    if (!turnedOff) {
      turnedOff = true;
      await setRevenuePublic(DB, "co_rose", false, { userId: "ann" }, "text");
    }
    return slowGet(input, init);
  }) as typeof fetch;
  try {
    const res = await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW);
    assert.deepEqual(res, { off: true });
    assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), undefined);
  } finally {
    globalThis.fetch = slowGet;
  }
});

await test("a new owner (a handover): off until they turn it on; the daily run deletes the old numbers", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW);
  assert.ok(stores.get("co_rose")!.get(SNAPSHOT_KEY));
  run(`UPDATE "company" SET user_id = 'bob' WHERE id = 'co_rose'`);
  try {
    assert.equal((await revenueSwitch(DB, "co_rose")).on, false);
    assert.equal((await open(`${ORIGIN}/revenue/rose`)).status, 404);
    doCalls = [];
    const out = await refreshPublicRevenue(env);
    assert.deepEqual(out, { refreshed: 0, cleared: 1, failed: 0 });
    assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), undefined);
  } finally {
    run(`UPDATE "company" SET user_id = 'ann' WHERE id = 'co_rose'`);
  }
});

await test("the daily run: fresh numbers for each company that shows it; a deleted company's row goes", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  run(`INSERT INTO revenue_public (company_id, on_at, on_by, agreed) VALUES ('co_gone', ?, 'ann', 'x')`, NOW_ISO);
  doCalls = [];
  const out = await refreshPublicRevenue(env);
  assert.deepEqual(out, { refreshed: 1, cleared: 0, failed: 0 });
  assert.deepEqual(doCalls, ["refresh:co_rose"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM revenue_public WHERE company_id = 'co_gone'`)[0].n, 0);
  // Stripe down: the old numbers stay, counted as failed
  const ok = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 500 })) as typeof fetch;
  try {
    const before = stores.get("co_rose")!.get(SNAPSHOT_KEY);
    assert.deepEqual(await refreshPublicRevenue(env), { refreshed: 0, cleared: 0, failed: 1 });
    assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), before);
  } finally {
    globalThis.fetch = ok;
  }
});

await test("not computed yet: the page says try again in a minute (503), never an empty statement, and asks for it once", async () => {
  stores.get("co_rose")!.delete(SNAPSHOT_KEY);
  const down = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 500 })) as typeof fetch;
  doCalls = [];
  let r: Response;
  try {
    r = await open(`${ORIGIN}/revenue/rose.json`);
    assert.equal((await open(`${ORIGIN}/revenue/rose`)).status, 503);
  } finally {
    globalThis.fetch = down;
  }
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("retry-after"), "60");
  assert.deepEqual(doCalls.filter((c) => c.startsWith("refresh")), ["refresh:co_rose"], "asked for once, not on every view");
  assert.equal((await open(`${ORIGIN}/revenue/nobody`)).status, 404);
  assert.equal((await open(`${ORIGIN}/revenue/Bad_Slug!`)).status, 404);
  assert.equal((await open(`${ORIGIN}/revenue/rose`, { method: "POST", headers: { origin: ORIGIN } })).status, 405);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
