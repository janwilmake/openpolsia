// Checks for public revenue (research/verified-revenue.md):
// node scripts/check.mjs verified-revenue. Stripe is faked (no network) as
// API version 2026-02-25.clover answers: ids where Stripe gives ids (a
// discount's coupon, an unexpanded discount), card fingerprints, applies_to
// only when expanded. The real worker with D1 on Node's SQLite (every
// migration, in order) and a fake company object that runs the real
// refreshRevenue on a Map.
// - the switch: off by default, the owner's only (not an admin, a member,
//   signed out, the AI: no tool), agreed text and time and user kept, in
//   the company's activity; a handover turns it off for good (handing it
//   back doesn't turn it on);
// - the numbers (payments/revenue.ts): refunds and lost disputes off the
//   payment's month, the default currency (other currencies converted by
//   their balance transaction, else left out), 12 finished months and the
//   current one as a range;
// - privacy: amounts rounded to 2 significant figures, counts in bands,
//   fewer than 5 customers a range, a day's payment doesn't show;
// - paying customers: one per Stripe customer, email or card, the
//   anonymous together one;
// - MRR: per interval, coupons read by id, item-level discounts,
//   applies_to; tiered, metered and decimal prices not in MRR (counted);
// - per app: the platform's tag on the payment or its invoice's
//   subscription, "other", every part a range when one has fewer than 5;
//   invoices read only when needed, past their limit not a failure; the
//   founder's shared account: only the company's own payments;
// - the proxy sets firmkit_app on what an app's key makes, strips it and
//   every bare metadata= from every caller, skips a place with 50 keys, and
//   never sends a payment link whose prices it couldn't read;
// - the page, the JSON (in-toto, Link rel="revenue") and the badge; off:
//   all three gone at once, the object's numbers deleted; a view never
//   computes; the daily run (oldest first); one computation at a time; an
//   hour's wait after a failure, which the owner's card shows;
// - the statement signed with App Provenance's own key and helper (DSSE,
//   in-toto revenue/v1): checked by its verifyEnvelope and by the revenue
//   verifier next to the spec's verify.js (revenue-provenance-verify.js)
//   against the JWKS the brand sites serve; a changed payload fails;
//   signed: false only without a usable key;
// - no customer data and no account id or hash in anything published.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KEYS_PATH, keysResponse, signStatement, signingKey, verifyEnvelope as verifyProvenance } from "../src/capabilities/hosting/app-provenance";
// The spec's verify.js (deployment/v1 only) and the revenue verifier next to it
import * as spec from "./app-provenance-verify.js";
import { revenueLink, verifyRevenue, verifyRevenuePage } from "./revenue-provenance-verify.js";
import worker from "../src/worker";
import {
  FEWER,
  IN_TOTO_PAYLOAD,
  IN_TOTO_STATEMENT,
  PRIVACY_RULE,
  REVENUE_PREDICATE_TYPE,
  computeRevenue,
  countText,
  dominated,
  rangeOf,
  revenueInToto,
  revenueSigner,
  revenueWindow,
  roundedOf,
  signedSnapshot,
  twoFigures,
  type RevenueStatement,
  type StripeGet
} from "../src/capabilities/payments/revenue";
import { FROZEN_KEY, LAST_OK_KEY, MRR_MONTH_KEY, RETRY_AFTER_FAILURE_MS, SNAPSHOT_KEY, STATE_KEY, clearRevenueStorage, refreshPublicRevenue, refreshRevenue, revenueConfirmText, revenueStateOf, revenueStatusLine, revenueSwitch, setRevenuePublic } from "../src/platform/revenue-public";
import { jsonOf, stateText } from "../src/platform/pages/revenue-page";
import { handleStripeApi } from "../src/capabilities/payments/stripe-proxy";
import { STRIPE_API_HOST, newApiKey, registerKey, resolveKey } from "../src/capabilities/payments/stripe-connect";
import { protectAppTag } from "../src/capabilities/payments/stripe-owner";
import { completeTransfer } from "../src/platform/handover";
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

// ---------- Stripe, faked as 2026-02-25.clover answers ----------

const NOW = Date.UTC(2026, 11, 15, 12); // 15 Dec 2026: Dec 2025 to Nov 2026 finished, Dec so far
const at = (y: number, m: number, d = 10) => Date.UTC(y, m - 1, d, 12) / 1000;
const bt = (amount: number, currency = "eur") => ({ id: "txn_" + ++seq, object: "balance_transaction", amount, currency });
let seq = 0;
/** A charge as GET /v1/charges gives it (expand data.balance_transaction). fp: the card's fingerprint (null: no card) */
function charge(o: { cus?: string | null; amount: number; created: number; currency?: string; bt?: any; app?: string; refunded?: number; disputed?: boolean; pi?: string | null; paid?: boolean; livemode?: boolean; email?: string | null; fp?: string | null; meta?: Record<string, string> }) {
  const id = "ch_" + ++seq;
  const fp = o.fp === undefined ? "FPRINT" + seq : o.fp;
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
    billing_details: { email: o.email ?? null, name: "Private Person", address: null, phone: null },
    receipt_email: null,
    payment_intent: o.pi === undefined ? "pi_" + seq : o.pi,
    payment_method_details: fp ? { type: "card", card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2030, fingerprint: fp } } : null,
    disputed: !!o.disputed,
    metadata: { ...(o.app ? { firmkit_app: o.app } : {}), ...(o.meta || {}) },
    balance_transaction: o.bt === undefined ? bt(o.amount, o.currency ?? "eur") : o.bt
  };
}
interface Account {
  currency: string;
  charges: any[];
  disputes: any[];
  /** Refund objects (Stripe lists them by their own created time) */
  refunds?: any[];
  invoices: any[];
  subscriptions: any[];
  coupons: Record<string, any>;
  /** Invoices that never end (more than any limit) */
  endlessInvoices?: boolean;
}
const accounts: Record<string, Account> = {};
const calls: { path: string; params: Record<string, unknown>; account?: string }[] = [];
const expands = (params: Record<string, any>): string[] => (Array.isArray(params.expand) ? params.expand : Object.keys(params).filter((k) => /^expand\[\d*\]$/.test(k)).map((k) => params[k]));
/** Stripe's list answer, paged by limit and starting_after, filtered by created[gte] */
function page(list: any[], params: Record<string, any>) {
  const gte = Number(params.created?.gte ?? params["created[gte]"] ?? -Infinity);
  const lt = Number(params.created?.lt ?? params["created[lt]"] ?? Infinity);
  const rows = list.filter((x) => !(Number(x.created) < gte) && Number(x.created) < lt);
  const after = params.starting_after;
  const from = after ? rows.findIndex((x) => x.id === after) + 1 : 0;
  const limit = Number(params.limit) || 10;
  return { object: "list", data: rows.slice(from, from + limit), has_more: from + limit < rows.length };
}
/** A subscription as listed: discounts are ids unless expanded (also each item's) */
function shownSub(s: any, ex: string[]) {
  return {
    ...s,
    discounts: s.discounts.map((d: any) => (ex.includes("data.discounts") ? d : d.id)),
    // payments is includable: only with its expand
    latest_invoice: ex.includes("data.latest_invoice.payments") ? s.latest_invoice : ex.includes("data.latest_invoice") ? (({ payments, ...inv }) => inv)(s.latest_invoice) : s.latest_invoice?.id,
    items: { ...s.items, data: s.items.data.map((it: any) => ({ ...it, discounts: it.discounts.map((d: any) => (ex.includes("data.items.data.discounts") ? d : d.id)) })) }
  };
}
const fakeGet: StripeGet = async (path, params: Record<string, any>, account) => {
  calls.push({ path, params, account });
  const acct = path.match(/^\/v1\/accounts\/(acct_\w+)$/);
  if (acct) return { id: acct[1], object: "account", default_currency: accounts[acct[1]]?.currency ?? "eur" };
  const a = accounts[account || ""];
  if (!a) throw new Error("no such account: " + account);
  if (path === "/v1/charges") return page(a.charges, params);
  // Disputes and refunds: their charge (and a refund's balance transaction) only when expanded
  const withCharge = (p: any, ex: string[]) => ({ ...p, data: p.data.map((x: any) => ({ ...x, charge: ex.includes("data.charge") ? a.charges.find((c) => c.id === x.charge) ?? x.charge : x.charge, ...(x.balance_transaction ? { balance_transaction: ex.includes("data.balance_transaction") ? x.balance_transaction : x.balance_transaction.id } : {}) })) });
  if (path === "/v1/disputes") return withCharge(page(a.disputes, params), expands(params));
  const one = path.match(/^\/v1\/(disputes|charges|invoices|payment_intents)\/([\w-]+)$/);
  if (one) {
    const found =
      one[1] === "disputes" ? a.disputes.find((d) => d.id === one[2]) : one[1] === "charges" ? a.charges.find((c) => c.id === one[2]) ?? subCharges.get(one[2]) : one[1] === "invoices" ? a.invoices.find((i) => i.id === one[2]) : null;
    if (!found) throw new Error(`No such ${one[1].slice(0, -1)}: '${one[2]}'`);
    return { ...found };
  }
  if (path === "/v1/refunds") return withCharge(page(a.refunds ?? [], params), expands(params));
  if (path === "/v1/invoices" && params.subscription)
    return { object: "list", has_more: false, data: (a.invoices || []).filter((inv: any) => inv.parent?.subscription_details?.subscription === params.subscription && inv.status === params.status).slice(0, Number(params.limit) || 10) };
  if (path === "/v1/invoices") return a.endlessInvoices ? { object: "list", data: [{ id: "in_" + ++seq, object: "invoice", status: "paid", created: at(2026, 6), metadata: {}, payments: { data: [] } }], has_more: true } : page(a.invoices, params);
  if (path === "/v1/subscriptions") {
    const ex = expands(params);
    const p = page(a.subscriptions, params);
    return { ...p, data: p.data.map((s: any) => shownSub(s, ex)) };
  }
  const coupon = path.match(/^\/v1\/coupons\/([\w-]+)$/);
  if (coupon) {
    const c = a.coupons[coupon[1]];
    if (!c) throw new Error("No such coupon: '" + coupon[1] + "'");
    const { applies_to, ...rest } = c;
    return { object: "coupon", id: coupon[1], duration: "forever", valid: true, percent_off: null, amount_off: null, currency: null, ...rest, ...(expands(params).includes("applies_to") ? { applies_to: applies_to ?? null } : {}) };
  }
  throw new Error("not faked: " + path);
};
/** A discount object (2026-02-25.clover): its coupon by id under source */
const discount = (coupon: string, end: number | null = null) => ({ id: "di_" + ++seq, object: "discount", source: { type: "coupon", coupon }, start: at(2026, 1), end });
type ItemSpec = { amount: number | null; interval?: string; count?: number; qty?: number; product?: string; scheme?: "per_unit" | "tiered"; usage?: "licensed" | "metered"; decimal?: string; coupons?: string[] };
const sub = (o: { cus: string; amount?: number; interval?: string; count?: number; qty?: number; items?: ItemSpec[]; currency?: string; coupons?: { id: string; end?: number }[]; meta?: Record<string, string>; cancelAtEnd?: boolean; start?: number; trialEnd?: number; latest?: "paid" | "open" | "zero"; refunded?: boolean }) => {
  const id = "sub_" + ++seq;
  const latest = o.latest ?? "paid";
  // The latest invoice's payment, as a charge Stripe gives by id
  const paid = latest === "paid" ? subCharge(1000, !!o.refunded) : null;
  const cur = o.currency ?? "eur";
  const items: ItemSpec[] = o.items ?? [{ amount: o.amount ?? 0, interval: o.interval, count: o.count, qty: o.qty }];
  return {
    object: "subscription",
    id,
    status: "active",
    customer: o.cus,
    currency: cur,
    created: o.start ?? at(2026, 1),
    start_date: o.start ?? at(2026, 1),
    trial_end: o.trialEnd ?? null,
    // An id unless expanded (shownSub)
    latest_invoice: {
      id: "in_" + ++seq,
      object: "invoice",
      status: latest === "open" ? "open" : "paid",
      amount_paid: latest === "paid" ? 1000 : 0,
      parent: { type: "subscription_details", subscription_details: { subscription: id, metadata: {} } },
      payments: { object: "list", data: paid ? [{ id: "inpay_" + ++seq, object: "invoice_payment", payment: { type: "charge", charge: paid.id } }] : [] }
    },
    cancel_at_period_end: !!o.cancelAtEnd,
    metadata: o.meta || {},
    discounts: (o.coupons || []).map((c) => discount(c.id, c.end ?? null)),
    items: {
      object: "list",
      data: items.map((it) => ({
        id: "si_" + ++seq,
        object: "subscription_item",
        quantity: it.qty ?? 1,
        discounts: (it.coupons || []).map((c) => discount(c)),
        price: {
          id: "price_" + ++seq,
          object: "price",
          product: it.product ?? "prod_" + seq,
          currency: cur,
          billing_scheme: it.scheme ?? "per_unit",
          unit_amount: it.amount,
          unit_amount_decimal: it.decimal ?? (it.amount === null ? null : String(it.amount)),
          recurring: { interval: it.interval ?? "month", interval_count: it.count ?? 1, usage_type: it.usage ?? "licensed" }
        }
      }))
    }
  };
};
/** Charges outside the accounts' lists (subscriptions' invoices), by id */
const subCharges = new Map<string, any>();
function subCharge(amount: number, refunded = false) {
  const ch = { id: "ch_" + ++seq, object: "charge", amount, amount_captured: amount, amount_refunded: refunded ? amount : 0, refunded, paid: true, status: "succeeded", disputed: false, currency: "eur", created: at(2026, 11) };
  subCharges.set(ch.id, ch);
  return ch;
}
const blank = (currency = "eur"): Account => ({ currency, charges: [], disputes: [], invoices: [], subscriptions: [], coupons: {} });

/** The main account: a month with 8 customers (Nov), one with 2 (Oct), this one so far (Dec) */
function mainAccount(): Account {
  const nov = at(2026, 11);
  const charges = [
    ...["a", "b", "c", "d", "e"].map((c) => charge({ cus: "cus_" + c, amount: 10000, created: nov, app: "shop" })),
    charge({ cus: "cus_f", amount: 18000, created: nov, refunded: 5000 }), // other, refunded in part
    charge({ cus: "cus_g", amount: 30000, created: nov, disputed: true }), // a lost dispute: nothing kept, not a paying customer
    charge({ cus: "cus_h", amount: 5000, created: nov, currency: "usd", bt: bt(4600) }), // dollars, settled in euros
    charge({ cus: "cus_i", amount: 7000, created: nov, currency: "gbp", bt: bt(7000, "gbp") }), // settled in pounds: not counted
    charge({ cus: "cus_j", amount: 2000, created: nov, pi: "pi_sub1" }), // a subscription's invoice: its app from the invoice
    charge({ cus: "cus_k", amount: 9999, created: nov, paid: false }), // failed
    charge({ cus: "cus_l", amount: 9999, created: nov, livemode: false }), // a test payment
    charge({ cus: "cus_a", amount: 25000, created: at(2026, 10), app: "shop" }),
    charge({ cus: null, email: "Someone@Example.com", amount: 80000, created: at(2026, 10) }),
    charge({ cus: "cus_z", amount: 999, created: at(2026, 12, 2) }),
    charge({ cus: "cus_old", amount: 50000, created: at(2025, 11, 20) }) // before the 12 finished months
  ];
  return {
    currency: "eur",
    charges,
    disputes: [
      { id: "dp_1", object: "dispute", charge: charges[6].id, status: "lost", amount: 30000, created: nov + 86400 },
      { id: "dp_2", object: "dispute", charge: charges[0].id, status: "won", amount: 10000, created: nov + 86400 }
    ],
    invoices: [
      { id: "in_1", object: "invoice", status: "paid", created: nov - 60, metadata: {}, parent: { type: "subscription_details", subscription_details: { metadata: { firmkit_app: "members" }, subscription: "sub_x" } }, payments: { object: "list", data: [{ id: "inpay_1", object: "invoice_payment", payment: { type: "payment_intent", payment_intent: "pi_sub1" } }] } },
      { id: "in_2", object: "invoice", status: "paid", created: nov - 60, metadata: { firmkit_app: "Not An App!" }, parent: null, payments: { object: "list", data: [{ id: "inpay_2", object: "invoice_payment", payment: { type: "charge", charge: charges[5].id } }] } }
    ],
    subscriptions: [
      sub({ cus: "cus_a", amount: 1000, qty: 2 }), // 2000 a month
      sub({ cus: "cus_b", amount: 24000, interval: "year", cancelAtEnd: true }), // 2000, still counted until it ends
      sub({ cus: "cus_c", amount: 500, interval: "week" }), // 2166.67
      sub({ cus: "cus_d", amount: 2500, coupons: [{ id: "SAVE20" }] }), // 2000
      sub({ cus: "cus_e", amount: 3000, coupons: [{ id: "TENOFF" }, { id: "HALF", end: NOW / 1000 - 10 }] }), // 2000 (the 50% ended)
      sub({ cus: "cus_g", amount: 2000 }),
      sub({ cus: "cus_h", amount: 2000 }),
      sub({ cus: "cus_f", amount: 9900, currency: "usd" }), // dollars: not in MRR
      { ...sub({ cus: "cus_p", amount: 50000 }), pause_collection: { behavior: "void", resumes_at: null } } // paused: not counted, listed
    ],
    coupons: { SAVE20: { percent_off: 20 }, TENOFF: { amount_off: 1000, currency: "eur" }, HALF: { percent_off: 50 } }
  };
}

// ---------- The numbers ----------

/** The statement alone (no frozen months: the first run) */
const rev = async (o: Parameters<typeof computeRevenue>[0]) => (await computeRevenue(o)).statement;

await test("12 finished months and this one, from the first of the first", () => {
  const w = revenueWindow(NOW);
  assert.equal(w.months.length, 12);
  assert.equal(w.months[0], "2025-12");
  assert.equal(w.months[11], "2026-11");
  assert.equal(w.current, "2026-12");
  assert.equal(w.start, Date.UTC(2025, 11, 1) / 1000);
  assert.deepEqual(revenueWindow(Date.UTC(2027, 1, 3)).months.slice(0, 2), ["2026-02", "2026-03"]);
});

await test("ranges: under 100, 100–500, 500–1,000, over 1,000, in the currency's own units", () => {
  assert.equal(rangeOf(0, "eur").text, "under €100");
  assert.equal(rangeOf(9999, "eur").text, "under €100");
  assert.equal(rangeOf(10000, "eur").text, "€100–€500");
  assert.equal(rangeOf(49999, "eur").text, "€100–€500");
  assert.equal(rangeOf(50000, "eur").text, "€500–€1,000");
  assert.equal(rangeOf(100000, "eur").text, "over €1,000");
  assert.deepEqual(rangeOf(100000, "eur"), { kind: "range", min: 100000, max: null, text: "over €1,000" });
  assert.equal(rangeOf(99, "jpy").text, "under ¥100", "a currency without cents");
  assert.equal(rangeOf(-500, "eur").text, "under €100");
});

await test("privacy: amounts rounded to 2 significant figures, counts in bands (5–9, 10–19, 20–49, 50–99, 100–199, then rounded)", () => {
  assert.deepEqual([716, 1234, 99.5, 3.37, 0, 133.33, 98765].map(twoFigures), [720, 1200, 100, 3.4, 0, 130, 99000]);
  assert.deepEqual(roundedOf(71600, "eur"), { kind: "rounded", amount: 72000, text: "€720" });
  assert.deepEqual(roundedOf(123456, "eur"), { kind: "rounded", amount: 120000, text: "€1,200" });
  assert.deepEqual(roundedOf(337, "eur"), { kind: "rounded", amount: 340, text: "€3.40" });
  assert.deepEqual(roundedOf(123456, "jpy"), { kind: "rounded", amount: 120000, text: "¥120,000" });
  assert.deepEqual([0, 1, 4, 5, 9, 10, 19, 20, 49, 50, 99, 100, 199, 200, 234, 1250].map(countText), ["0", FEWER, FEWER, "5–9", "5–9", "10–19", "10–19", "20–49", "20–49", "50–99", "50–99", "100–199", "100–199", "200", "230", "1,300"]);
});

accounts.acct_main = mainAccount();
const st = await rev({ slug: "rose", sources: [{ account: "acct_main", its: null }], get: fakeGet, nowMs: NOW });
const month = (s: RevenueStatement, m: string) => s.months.find((x) => x.month === m)!;

await test("a finished month with 8 paying customers: rounded, a band; refunds and a lost dispute off it, dollars at their balance transaction, pounds left out", () => {
  assert.equal(st.currency, "eur");
  assert.deepEqual(st.period, { from: "2025-12", to: "2026-11", current: "2026-12" });
  assert.equal(st.months.length, 13);
  const nov = month(st, "2026-11");
  // 5 × 100 (shop) + 180 − 50 refunded + 0 (lost dispute) + 46 (USD settled in EUR) + 20 (members) = 696;
  // the largest (130) holds 18.7%, the top two 33%: exact (rounded)
  assert.deepEqual(nov.revenue, { kind: "rounded", amount: 70000, text: "€700" });
  assert.equal(nov.customers, "5–9", "8: a, b, c, d, e, f, h, j; not g (all lost), not the pounds, the failed or the test payment");
  assert.deepEqual(st.notCounted, { otherCurrencyPayments: FEWER, subscriptionsNotInMrr: FEWER, pausedSubscriptions: FEWER }, "the pounds payment; the dollar subscription; the paused one");
  assert.equal(nov.state, "closed");
  assert.equal(nov.asOf, "2026-12-15", "closed (10 days after it ended), as of this run");
  assert.deepEqual(month(st, "2026-06").revenue, { kind: "rounded", amount: 0, text: "€0" });
  assert.equal(month(st, "2026-06").customers, "0");
  assert.ok(calls.some((c) => c.path === "/v1/charges" && (c.params as any).created.gte === Date.UTC(2025, 11, 1) / 1000), "asked from the first month's start");
  assert.ok(!st.months.some((m) => m.month === "2025-11"));
  assert.deepEqual(month(st, "2025-12").revenue.text, "€0", "the payment of 20 Nov 2025 is before the window");
});

await test("a month with fewer than 5: ranges and \"fewer than 5\"; the current month is always a range", () => {
  const oct = month(st, "2026-10");
  assert.deepEqual(oct.revenue, { kind: "range", min: 100000, max: null, text: "over €1,000" });
  assert.equal(oct.customers, FEWER);
  const dec = month(st, "2026-12");
  assert.equal(dec.state, "current");
  assert.equal(dec.revenue.text, "under €100");
  assert.equal(dec.revenue.kind, "range");
  assert.equal(dec.customers, FEWER);
});

await test("a day's payment doesn't show: the current month a range even with many customers, finished months rounded (item 1)", async () => {
  const many = (n: number, amount: number, created: number) => Array.from({ length: n }, () => charge({ amount, created }));
  accounts.acct_daily = { ...blank(), charges: [...many(10, 10000, at(2026, 11)), ...many(6, 40000, at(2026, 12, 3))] };
  const run1 = await computeRevenue({ slug: "d", sources: [{ account: "acct_daily", its: null }], get: fakeGet, nowMs: NOW });
  const day1 = run1.statement;
  const dec = month(day1, "2026-12");
  assert.deepEqual(dec.revenue, { kind: "range", min: 100000, max: null, text: "over €1,000" }, "6 customers, still a range: it is not finished");
  assert.equal(dec.customers, "5–9");
  assert.deepEqual(month(day1, "2026-11").revenue, { kind: "rounded", amount: 100000, text: "€1,000" });
  assert.equal(month(day1, "2026-11").customers, "10–19");
  // The next day: a new €40 payment this month, €3 refunded of one in November
  accounts.acct_daily.charges.push(charge({ amount: 4000, created: at(2026, 12, 15) }));
  accounts.acct_daily.charges[0].amount_refunded = 300;
  const day2 = (await computeRevenue({ slug: "d", sources: [{ account: "acct_daily", its: null }], get: fakeGet, nowMs: NOW + 86400_000, frozen: run1.frozen })).statement;
  assert.deepEqual(day2.months, day1.months, "nothing published changed");
});

// ---------- The second review's attacks (regressions) ----------

await test("attack 1, MRR diffed day by day: MRR is taken once a month and frozen, so a new or cancelled subscriber doesn't show until the next month; no subscriptions read meanwhile (second review 1)", async () => {
  const subs = Array.from({ length: 6 }, (_, i) => sub({ cus: "cus_m" + i, amount: 2000 }));
  accounts.acct_mrrday = { ...blank(), subscriptions: subs };
  const dec1 = Date.UTC(2026, 11, 1, 7);
  const run1 = await computeRevenue({ slug: "m", sources: [{ account: "acct_mrrday", its: null }], get: fakeGet, nowMs: dec1 });
  assert.deepEqual(run1.statement.mrr, { asOf: "2026-12-01", revenue: { kind: "rounded", amount: 12000, text: "€120" }, subscriptions: "5–9" });
  // The next day one new subscriber at €300 a month, and one cancelled
  accounts.acct_mrrday.subscriptions = [...subs.slice(1), sub({ cus: "cus_new", amount: 30000 })];
  const unfrozen = await rev({ slug: "m", sources: [{ account: "acct_mrrday", its: null }], get: fakeGet, nowMs: dec1 + 86400_000 });
  assert.notDeepEqual(unfrozen.mrr?.revenue, run1.statement.mrr?.revenue, "the attack is real: without freezing it would show");
  const before = calls.filter((c) => c.path === "/v1/subscriptions").length;
  const run2 = await computeRevenue({ slug: "m", sources: [{ account: "acct_mrrday", its: null }], get: fakeGet, nowMs: dec1 + 86400_000, frozen: run1.frozen });
  assert.deepEqual(run2.statement.mrr, run1.statement.mrr, "the same MRR all month");
  assert.equal(calls.filter((c) => c.path === "/v1/subscriptions").length, before, "subscriptions not read again this month");
  // The first run of January: taken again (the whale now dominates: a range)
  const jan = await computeRevenue({ slug: "m", sources: [{ account: "acct_mrrday", its: null }], get: fakeGet, nowMs: Date.UTC(2027, 0, 1, 7), frozen: run2.frozen });
  assert.equal(jan.statement.mrr?.asOf, "2027-01-01");
  assert.equal(jan.statement.mrr?.revenue.kind, "range", "€300 of €400: one subscriber holds most of it");
});

await test("attack 2, a late refund or payment in a published month: a month is shown 10 days after it ends, then frozen; later changes never show and the month isn't read again (second review 2)", async () => {
  const people = (n: number, amount: number, created: number) => Array.from({ length: n }, () => charge({ amount, created }));
  accounts.acct_late = { ...blank(), charges: [...people(8, 10000, at(2026, 11, 20)), ...people(5, 10000, at(2026, 12, 2))] };
  // 5 December: November ended 5 days ago, still settling (SEPA, ACH, Bacs)
  const dec5 = await computeRevenue({ slug: "l", sources: [{ account: "acct_late", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 5, 7) });
  const novSettling = month(dec5.statement, "2026-11");
  assert.equal(novSettling.state, "settling");
  assert.equal(novSettling.revenue.kind, "range");
  assert.equal(month(dec5.statement, "2026-10").state, "closed");
  // 11 December: closed, as of that day
  const dec11 = await computeRevenue({ slug: "l", sources: [{ account: "acct_late", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 11, 7), frozen: dec5.frozen });
  const nov = month(dec11.statement, "2026-11");
  assert.deepEqual({ state: nov.state, asOf: nov.asOf, revenue: nov.revenue }, { state: "closed", asOf: "2026-12-11", revenue: { kind: "rounded", amount: 80000, text: "€800" } });
  // Then a €50 refund (under 10%: not shown, F2) and a late SEPA payment made in November
  refund(accounts.acct_late, accounts.acct_late.charges[0], 5000, Date.UTC(2026, 11, 11, 10) / 1000);
  accounts.acct_late.charges.push(charge({ amount: 7000, created: at(2026, 11, 28) }));
  const unfrozen = await rev({ slug: "l", sources: [{ account: "acct_late", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 12, 7) });
  assert.notDeepEqual(month(unfrozen, "2026-11").revenue, nov.revenue, "the attack is real: recomputed, November would change");
  const before = calls.length;
  const dec12 = await computeRevenue({ slug: "l", sources: [{ account: "acct_late", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 12, 7), frozen: dec11.frozen });
  assert.deepEqual(dec12.statement.months.filter((m) => m.state === "closed"), dec11.statement.months.filter((m) => m.state === "closed"), "every closed month as published");
  const read = calls.slice(before).find((c) => c.path === "/v1/charges")!;
  assert.equal(read.params.created.gte, Date.UTC(2026, 11, 1) / 1000, "only the month not frozen is read");
  // Another default currency: over again (nothing frozen in euros is shown in dollars)
  accounts.acct_late.currency = "usd";
  const usd = await computeRevenue({ slug: "l", sources: [{ account: "acct_late", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 12, 7), frozen: dec12.frozen });
  assert.equal(usd.frozen?.currency, "usd");
  assert.ok(Object.values(usd.frozen!.months).every((m) => m.shown.asOf === "2026-12-12"));
  assert.ok(Object.values(usd.frozen!.months).every((m) => m.shown.revenue.kind === "range"), "closed before the change: ranges (F3)");
});

await test("attack 3, one big customer among five or more: a month, an app's part or MRR is a range unless the largest holds at most 20% and the top two at most 35% (second review 3, third review F1)", async () => {
  assert.equal(dominated([100, 100, 100, 100, 100, 100]), false, "six alike: 17% and 33%");
  assert.equal(dominated([100, 100, 100, 100, 100]), true, "five alike: the top two hold 40%");
  assert.equal(dominated([21, 16, 16, 16, 16, 15]), true, "one over 20%");
  assert.equal(dominated([20, 15, 15, 15, 15, 10, 10]), false, "exactly 20% and 35%: not over");
  assert.equal(dominated([18, 18, 16, 16, 16, 16]), true, "two over 35%");
  assert.equal(dominated([501, 100, 100, 100, 100, 99]), true, "one over half");
  assert.equal(dominated([]), false);
  const oct = at(2026, 10);
  const sep = at(2026, 9);
  const aug = at(2026, 8);
  accounts.acct_whale = {
    ...blank(),
    charges: [
      // October: one whale and four small buyers (the reviewer's case)
      charge({ cus: "cus_whale", amount: 100000, created: oct }),
      ...Array.from({ length: 4 }, (_, i) => charge({ cus: "cus_s" + i, amount: 1000, created: oct })),
      // September: two big and four small
      charge({ cus: "cus_b1", amount: 40000, created: sep }),
      charge({ cus: "cus_b2", amount: 40000, created: sep }),
      ...Array.from({ length: 4 }, (_, i) => charge({ cus: "cus_t" + i, amount: 2000, created: sep })),
      // August: the month spread out, but the shop app's part is one buyer's
      charge({ cus: "cus_shopwhale", amount: 30000, created: aug, app: "shop" }),
      ...Array.from({ length: 4 }, (_, i) => charge({ cus: "cus_shop" + i, amount: 1000, created: aug, app: "shop" })),
      ...Array.from({ length: 20 }, (_, i) => charge({ cus: "cus_o" + i, amount: 10000, created: aug }))
    ],
    subscriptions: [sub({ cus: "cus_bigsub", amount: 90000 }), ...Array.from({ length: 5 }, (_, i) => sub({ cus: "cus_ss" + i, amount: 1000 }))]
  };
  const s = await rev({ slug: "w", sources: [{ account: "acct_whale", its: null }], get: fakeGet, nowMs: NOW });
  const o = month(s, "2026-10");
  assert.equal(o.revenue.kind, "range", "the whale's €1,000 can't be read off €1,040");
  assert.equal(o.customers, "5–9");
  assert.equal(month(s, "2026-09").revenue.kind, "range", "two hold 91%");
  const a = month(s, "2026-08");
  assert.deepEqual(a.revenue, { kind: "rounded", amount: 230000, text: "€2,300" }, "the month itself is spread out (the largest 13%)");
  assert.equal(a.apps[0].revenue.kind, "range", "the shop's part: one buyer holds 88%");
  assert.equal(a.other?.kind, "range", "then every part of the month, so the other can't give it away");
  assert.equal(s.mrr?.revenue.kind, "range", "MRR: one subscriber holds €900 of €950");
  assert.equal(s.mrr?.subscriptions, "5–9");
});

await test("third review F1, buying alongside a customer: one of six holding 25% (under the old 50% rule) is a range; so is an app's part and MRR at 25%", async () => {
  const jun = at(2026, 6);
  accounts.acct_along = {
    ...blank(),
    charges: [charge({ cus: "cus_target", amount: 25000, created: jun }), ...Array.from({ length: 5 }, (_, i) => charge({ cus: "cus_buyer" + i, amount: 15000, created: jun }))],
    subscriptions: [sub({ cus: "cus_bigsub", amount: 2500 }), ...Array.from({ length: 5 }, (_, i) => sub({ cus: "cus_ms" + i, amount: 1500 }))]
  };
  const s = await rev({ slug: "a", sources: [{ account: "acct_along", its: null }], get: fakeGet, nowMs: NOW });
  // Five buyers who know their own €750 would read the target's €250 off an exact €1,000
  assert.equal(month(s, "2026-06").revenue.kind, "range");
  assert.equal(month(s, "2026-06").customers, "5–9");
  assert.equal(s.mrr?.revenue.kind, "range", "€25 of €100");
  // Spread out: exact
  accounts.acct_along.charges = Array.from({ length: 7 }, (_, i) => charge({ cus: "cus_even" + i, amount: 15000, created: jun }));
  const even = await rev({ slug: "a", sources: [{ account: "acct_along", its: null }], get: fakeGet, nowMs: NOW });
  assert.deepEqual(month(even, "2026-06").revenue, { kind: "rounded", amount: 110000, text: "€1,100" });
});

/** A refund as Stripe makes it: its own object (listed by its created time), the charge's amount_refunded raised */
function refund(a: Account, ch: any, amount: number, created: number) {
  ch.amount_refunded = (ch.amount_refunded || 0) + amount;
  ch.refunded = ch.amount_refunded >= ch.amount;
  (a.refunds ??= []).push({ id: "re_" + ++seq, object: "refund", amount, currency: ch.currency, status: "succeeded", charge: ch.id, created, balance_transaction: { id: "txn_" + ++seq, object: "balance_transaction", amount: -amount, currency: "eur" } });
}

await test("third review F2, refunds after a month is frozen: added up per month; under 10% of it nothing shows, past 10% (refunds or disputes) the month is a range marked revised", async () => {
  const nov = at(2026, 11, 20);
  accounts.acct_revised = { ...blank(), charges: [...Array.from({ length: 8 }, (_, i) => charge({ cus: "cus_r" + i, amount: 10000, created: nov, app: i < 7 ? "shop" : undefined }))] };
  const a = accounts.acct_revised;
  const run = (day: number, frozen: any) => computeRevenue({ slug: "r", sources: [{ account: "acct_revised", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, day, 7), frozen });
  const d11 = await run(11, null);
  assert.deepEqual(month(d11.statement, "2026-11").revenue, { kind: "rounded", amount: 80000, text: "€800" });
  // €50 refunded the same day: 6% of €800, nothing shows
  refund(a, a.charges[0], 5000, Date.UTC(2026, 11, 11, 10) / 1000);
  const d12 = await run(12, d11.frozen);
  assert.deepEqual(month(d12.statement, "2026-11"), month(d11.statement, "2026-11"));
  assert.equal(d12.frozen!.months["2026-11"].later, 5000);
  // A dispute of €40 opened: not counted while open (fourth check 2)
  const dp = { id: "dp_" + ++seq, object: "dispute", charge: a.charges[1].id, status: "needs_response", amount: 4000, currency: "eur", created: Date.UTC(2026, 11, 12, 10) / 1000 };
  a.disputes.push(dp);
  const open = await run(13, d12.frozen);
  assert.deepEqual(month(open.statement, "2026-11"), month(d11.statement, "2026-11"), "open: not a loss yet");
  assert.equal(open.frozen!.disputes![dp.id].status, "needs_response", "followed");
  // Lost a day later (read again by id): €90, past 10%
  dp.status = "lost";
  const d13 = await run(14, open.frozen);
  const m = month(d13.statement, "2026-11");
  assert.equal(m.revised, true);
  assert.deepEqual(m.revenue, { kind: "range", min: 50000, max: 100000, text: "€500–€1,000" }, "€710: a range");
  assert.ok(m.apps.every((p) => p.revenue.kind === "range") && m.other?.kind === "range", "its parts too");
  assert.equal(m.asOf, "2026-12-11", "still as of the day it closed");
  // Counted once: the next run reads only what is new
  const d14 = await run(15, d13.frozen);
  assert.equal(d14.frozen!.months["2026-11"].later, 5000, "refunds");
  assert.equal(d14.frozen!.disputes![dp.id].status, "lost");
  assert.deepEqual(month(d14.statement, "2026-11"), m);
  assert.equal(stateText(m), "revised: later refunds", "the page says so");
});

await test("a payment the month never counted: a SEPA debit of 31 October, still pending when October closed, then paid and refunded (or disputed), leaves October as it was; a counted payment refunded later still counts", async () => {
  const oct = at(2026, 10, 20);
  accounts.acct_sepa = { ...blank(), charges: Array.from({ length: 8 }, (_, i) => charge({ cus: "cus_s" + i, amount: 10000, created: oct })) };
  const a = accounts.acct_sepa;
  // A bank debit as Stripe has it while it is with the bank: pending, not
  // paid, its balance transaction already made (pending) on the 31st
  const sepa = (cus: string) => {
    const ch: any = charge({ cus, amount: 10000, created: Date.UTC(2026, 9, 31, 18) / 1000, fp: null });
    Object.assign(ch, { status: "pending", paid: false, payment_method_details: { type: "sepa_debit", sepa_debit: { bank_code: "37040044", country: "DE", fingerprint: "SEPAFP" + cus, last4: "3000" } } });
    ch.balance_transaction = { ...ch.balance_transaction, status: "pending" };
    a.charges.push(ch);
    return ch;
  };
  const refundMe = sepa("cus_sepa1");
  const disputeMe = sepa("cus_sepa2");
  const run = (day: number, frozen: any) => computeRevenue({ slug: "s", sources: [{ account: "acct_sepa", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 10, day, 7), frozen });
  const n11 = await run(11, null);
  const october = month(n11.statement, "2026-10");
  assert.equal(october.state, "closed");
  assert.deepEqual(october.revenue, { kind: "rounded", amount: 80000, text: "€800" }, "the pending debits not counted");
  assert.deepEqual(n11.frozen!.uncounted, { [refundMe.id]: "2026-10", [disputeMe.id]: "2026-10" }, "kept as not counted");
  // Paid on the 12th, refunded in full on the 13th (€100: 12.5% of €800); the other disputed and lost
  for (const ch of [refundMe, disputeMe]) Object.assign(ch, { status: "succeeded", paid: true, balance_transaction: { ...ch.balance_transaction, status: "available" } });
  refund(a, refundMe, 10000, Date.UTC(2026, 10, 13, 9) / 1000);
  disputeMe.disputed = true;
  a.disputes.push({ id: "dp_" + ++seq, object: "dispute", charge: disputeMe.id, status: "lost", amount: 10000, currency: "eur", created: Date.UTC(2026, 10, 13, 10) / 1000 });
  const n14 = await run(14, n11.frozen);
  assert.deepEqual(month(n14.statement, "2026-10"), october, "exact, not revised");
  assert.equal(n14.frozen!.months["2026-10"].later, 0);
  assert.deepEqual(n14.frozen!.disputes, {}, "its dispute not followed");
  assert.deepEqual(n14.frozen!.uncounted, n11.frozen!.uncounted, "still known on later runs");
  // The control: a payment October counted, refunded €100 later: it counts, past 10%: revised
  refund(a, a.charges[0], 10000, Date.UTC(2026, 10, 14, 9) / 1000);
  const n15 = await run(15, n14.frozen);
  assert.equal(n15.frozen!.months["2026-10"].later, 10000, "only the counted one");
  assert.equal(month(n15.statement, "2026-10").revised, true);
});

await test("fourth check 2, a won dispute never counts as a later refund: open ones are read again each run, a won one is taken back out", async () => {
  const nov = at(2026, 11, 20);
  accounts.acct_won = { ...blank(), charges: Array.from({ length: 8 }, (_, i) => charge({ cus: "cus_w" + i, amount: 10000, created: nov })) };
  const a = accounts.acct_won;
  const run = (day: number, frozen: any) => computeRevenue({ slug: "w", sources: [{ account: "acct_won", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, day, 7), frozen });
  // One disputed before November froze, still open then; one opened after
  a.charges[0].disputed = true;
  const before = { id: "dp_" + ++seq, object: "dispute", charge: a.charges[0].id, status: "under_review", amount: 10000, currency: "eur", created: Date.UTC(2026, 11, 2) / 1000 };
  a.disputes.push(before);
  const d11 = await run(11, null);
  assert.deepEqual(month(d11.statement, "2026-11").revenue, { kind: "rounded", amount: 80000, text: "€800" });
  assert.ok(d11.frozen!.disputes![before.id], "open at freezing: followed");
  const after = { id: "dp_" + ++seq, object: "dispute", charge: a.charges[1].id, status: "needs_response", amount: 10000, currency: "eur", created: Date.UTC(2026, 11, 11, 10) / 1000 };
  a.disputes.push(after);
  const d12 = await run(12, d11.frozen);
  assert.equal(month(d12.statement, "2026-11").revised, undefined, "€200 disputed, nothing lost: not revised");
  // Both won: taken out of what is followed; never revised
  before.status = "won";
  after.status = "won";
  const d13 = await run(13, d12.frozen);
  assert.equal(month(d13.statement, "2026-11").revised, undefined);
  assert.deepEqual(d13.frozen!.disputes, {}, "won: no longer followed");
  assert.deepEqual(month(d13.statement, "2026-11"), month(d11.statement, "2026-11"));
});

await test("third review F2, bought MRR: only subscriptions that paid an invoice and were active 14 days before the day it is taken", async () => {
  const old = (c: string) => sub({ cus: c, amount: 2000 });
  const paidBefore = sub({ cus: "cus_paidbefore", amount: 2000, latest: "open" });
  accounts.acct_bought = {
    ...blank(),
    subscriptions: [
      ...["cus_o1", "cus_o2", "cus_o3", "cus_o4", "cus_o5"].map(old),
      paidBefore, // its latest invoice is open, an earlier one paid: counted
      sub({ cus: "cus_new", amount: 2000, start: NOW / 1000 - 5 * 86400 }), // 5 days old
      sub({ cus: "cus_trial", amount: 2000, trialEnd: NOW / 1000 - 3 * 86400 }), // trialing until 3 days ago
      sub({ cus: "cus_unpaid", amount: 2000, latest: "open" }), // never paid
      sub({ cus: "cus_free", amount: 2000, latest: "zero" }), // only a €0 invoice
      sub({ cus: "cus_refunded", amount: 2000, refunded: true }) // paid, then refunded in full (fourth check 3)
    ],
    invoices: [{ id: "in_" + ++seq, object: "invoice", status: "paid", amount_paid: 2000, created: at(2026, 10), metadata: {}, parent: { type: "subscription_details", subscription_details: { subscription: paidBefore.id, metadata: {} } }, payments: { object: "list", data: [{ id: "inpay_" + ++seq, object: "invoice_payment", payment: { type: "charge", charge: subCharge(2000).id } }] } }]
  };
  const s = await rev({ slug: "b", sources: [{ account: "acct_bought", its: null }], get: fakeGet, nowMs: NOW });
  assert.deepEqual(s.mrr, { asOf: "2026-12-15", revenue: { kind: "rounded", amount: 12000, text: "€120" }, subscriptions: "5–9" }, "6 × €20");
  assert.equal(s.notCounted.subscriptionsNotInMrr, "5–9", "the new, the trial, the unpaid, the €0 one and the refunded one");
});

await test("third review F3, turned on again (or another currency): months that closed before are ranges, never exact; months that close later are exact", async () => {
  const even = (n: number, created: number) => Array.from({ length: n }, (_, i) => charge({ cus: "cus_e" + created + i, amount: 10000, created }));
  accounts.acct_again = { ...blank(), charges: [...even(7, at(2026, 10)), ...even(7, at(2026, 11)), ...even(7, at(2026, 12, 3))] };
  const first = await rev({ slug: "g", sources: [{ account: "acct_again", its: null }], get: fakeGet, nowMs: NOW });
  assert.equal(month(first, "2026-11").revenue.kind, "rounded", "the first time it is on: exact");
  const again = await computeRevenue({ slug: "g", sources: [{ account: "acct_again", its: null }], get: fakeGet, nowMs: NOW, since: NOW });
  assert.ok(again.statement.months.filter((m) => m.state === "closed" && m.revenue.amount).every((m) => m.revenue.kind === "range"), "on again: October and November ranges");
  assert.equal(month(again.statement, "2026-11").customers, "5–9", "the count stays a band");
  const jan = await computeRevenue({ slug: "g", sources: [{ account: "acct_again", its: null }], get: fakeGet, nowMs: Date.UTC(2027, 0, 11, 7), frozen: again.frozen });
  assert.deepEqual(month(jan.statement, "2026-12").revenue, { kind: "rounded", amount: 70000, text: "€700" }, "December closed after: exact");
  assert.equal(month(jan.statement, "2026-11").revenue.kind, "range", "November stays a range");
  // Another default currency: the same rule
  accounts.acct_again.currency = "usd";
  const usd = await computeRevenue({ slug: "g", sources: [{ account: "acct_again", its: null }], get: fakeGet, nowMs: Date.UTC(2027, 0, 12, 7), frozen: jan.frozen });
  assert.ok(usd.statement.months.filter((m) => m.state === "closed").every((m) => m.revenue.kind === "range"));
  accounts.acct_again.currency = "eur";
});

await test("third review F6, open months: 0 to 4 customers all read \"fewer than 5\" in the current and a settling month; a closed month with none says 0", async () => {
  accounts.acct_open = { ...blank(), charges: [charge({ cus: "cus_one", amount: 1000, created: at(2026, 10) })] };
  const s = await rev({ slug: "o", sources: [{ account: "acct_open", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 5, 7) });
  assert.equal(month(s, "2026-11").state, "settling");
  assert.equal(month(s, "2026-11").customers, FEWER, "none, but not told apart from a few");
  assert.equal(month(s, "2026-12").customers, FEWER);
  assert.equal(month(s, "2026-09").customers, "0");
  accounts.acct_open.charges.push(charge({ cus: "cus_two", amount: 1000, created: at(2026, 12, 2) }));
  assert.equal(month(await rev({ slug: "o", sources: [{ account: "acct_open", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 5, 7) }), "2026-12").customers, FEWER, "one: the same text");
});

await test("fourth check 1, MRR after off and on mid-month: the month it was last taken in is kept, so taken again it is a range until the 1st (the review's case: 6 × €100, a 7th at €130, off and on on the 20th); the same after another currency", async () => {
  const six = Array.from({ length: 6 }, (_, i) => sub({ cus: "cus_six" + i, amount: 10000 }));
  accounts.acct_offon = { ...blank(), subscriptions: [...six] };
  const src = [{ account: "acct_offon", its: null }];
  const dec1 = await computeRevenue({ slug: "f", sources: src, get: fakeGet, nowMs: Date.UTC(2026, 11, 1, 7) });
  assert.deepEqual(dec1.statement.mrr?.revenue, { kind: "rounded", amount: 60000, text: "€600" });
  // A 7th subscriber at €130 from 5 December
  accounts.acct_offon.subscriptions.push(sub({ cus: "cus_seventh", amount: 13000, start: Date.UTC(2026, 11, 5) / 1000 }));
  const dec20 = Date.UTC(2026, 11, 20, 7);
  // Off and on on the 20th: nothing frozen, but MRR was taken this month
  const unkept = await rev({ slug: "f", sources: src, get: fakeGet, nowMs: dec20, since: dec20 });
  assert.deepEqual(unkept.mrr?.revenue, { kind: "rounded", amount: 73000, text: "€730" }, "the attack is real: €730 − €600 tells the 7th's price");
  const again = await computeRevenue({ slug: "f", sources: src, get: fakeGet, nowMs: dec20, since: dec20, mrrMonth: "2026-12" });
  assert.equal(again.statement.mrr?.revenue.kind, "range", "never €730 exact this month");
  assert.notEqual(again.statement.mrr?.revenue.text, "€730");
  const dec21 = await computeRevenue({ slug: "f", sources: src, get: fakeGet, nowMs: dec20 + 86400_000, frozen: again.frozen, mrrMonth: "2026-12" });
  assert.equal(dec21.statement.mrr?.revenue.kind, "range", "frozen as a range for the month");
  const jan1 = await computeRevenue({ slug: "f", sources: src, get: fakeGet, nowMs: Date.UTC(2027, 0, 1, 7), frozen: dec21.frozen, mrrMonth: "2026-12" });
  assert.deepEqual(jan1.statement.mrr?.revenue, { kind: "rounded", amount: 73000, text: "€730" }, "the 1st: taken as usual");
  // Another default currency mid-month: the same
  const usd = await computeRevenue({ slug: "f", sources: src, get: fakeGet, nowMs: dec20, frozen: { ...dec1.frozen!, currency: "usd" } });
  assert.equal(usd.statement.mrr?.revenue.kind, "range");
});

await test("fourth check 4, open months list no parts: the current and a settling month show no app split (a first sale would show); it appears once the month closes", async () => {
  accounts.acct_parts = {
    ...blank(),
    charges: [
      ...Array.from({ length: 7 }, (_, i) => charge({ cus: "cus_po" + i, amount: 10000, created: at(2026, 10) })),
      charge({ cus: "cus_first", amount: 1000, created: at(2026, 10), app: "newapp" }),
      charge({ cus: "cus_nov", amount: 1000, created: at(2026, 11, 28), app: "newapp" }),
      charge({ cus: "cus_dec", amount: 1000, created: at(2026, 12, 2), app: "newapp" })
    ]
  };
  const s = await rev({ slug: "p", sources: [{ account: "acct_parts", its: null }], get: fakeGet, nowMs: Date.UTC(2026, 11, 5, 7) });
  for (const m of ["2026-11", "2026-12"]) {
    assert.notEqual(month(s, m).state, "closed");
    assert.deepEqual(month(s, m).apps, [], m);
    assert.equal(month(s, m).other, null, m);
  }
  assert.deepEqual(month(s, "2026-10").apps.map((p) => p.app), ["newapp"], "closed: the split");
});

await test("paying customers: one per Stripe customer, billing email or card; all anonymous payments one person together (item 2)", async () => {
  const jul = at(2026, 7);
  const jun = at(2026, 6);
  accounts.acct_people = {
    ...blank(),
    charges: [
      // One guest, five payments with one card: one person
      ...Array.from({ length: 5 }, () => charge({ cus: null, email: null, fp: "FPRINTguest", amount: 5000, created: jul })),
      // Six payments with nothing to tell them apart: one person
      ...Array.from({ length: 6 }, () => charge({ cus: null, email: null, fp: null, amount: 3000, created: at(2026, 8) })),
      // Customer q (card FPRINTq), then as a guest by email, then as a guest with the same card: one person; plus two others
      charge({ cus: "cus_q", email: "q@buyer.example", fp: "FPRINTq", amount: 1000, created: jun }),
      charge({ cus: null, email: "Q@Buyer.example", fp: "FPRINTother", amount: 1000, created: jun }),
      charge({ cus: null, email: null, fp: "FPRINTq", amount: 1000, created: jun }),
      charge({ cus: "cus_r", amount: 1000, created: jun }),
      charge({ cus: "cus_s", amount: 1000, created: jun })
    ]
  };
  const s = await rev({ slug: "p", sources: [{ account: "acct_people", its: null }], get: fakeGet, nowMs: NOW });
  assert.equal(month(s, "2026-07").customers, FEWER, "not 5");
  assert.equal(month(s, "2026-07").revenue.kind, "range");
  assert.equal(month(s, "2026-08").customers, FEWER, "not 6");
  assert.equal(month(s, "2026-08").revenue.kind, "range");
  assert.equal(month(s, "2026-06").customers, FEWER, "q three times is one: 3 people, not 5");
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
  assert.ok(nov.apps.every((a) => a.revenue.kind === "range") && nov.other!.kind === "range");
  assert.equal(month(st, "2026-10").apps[0].app, "shop");
  assert.deepEqual(month(st, "2026-12").apps, [], "no app that month: no split");
  assert.equal(month(st, "2026-12").other, null);
});

await test("per app, rounded when every part has 5 or more; invoices not read when every payment has its tag or none could come from an invoice (item 4)", async () => {
  const sep = at(2026, 9);
  accounts.acct_split = {
    ...blank(),
    charges: [...[1, 2, 3, 4, 5, 6, 7].map((i) => charge({ cus: "cus_s" + i, amount: 1000, created: sep, app: "shop" })), ...[1, 2, 3, 4, 5, 6, 7].map((i) => charge({ cus: "cus_o" + i, amount: 2000, created: sep, pi: null }))]
  };
  const before = calls.length;
  const s = await rev({ slug: "x", sources: [{ account: "acct_split", its: null }], get: fakeGet, nowMs: NOW });
  const m = month(s, "2026-09");
  assert.deepEqual(m.revenue, { kind: "rounded", amount: 21000, text: "€210" });
  assert.equal(m.customers, "10–19");
  assert.deepEqual(m.apps, [{ app: "shop", revenue: { kind: "rounded", amount: 7000, text: "€70" } }]);
  assert.deepEqual(m.other, { kind: "rounded", amount: 14000, text: "€140" });
  assert.equal(s.mrr, null, "no subscriptions: no MRR");
  const mine = calls.slice(before).filter((c) => c.account === "acct_split").map((c) => c.path);
  assert.ok(!mine.includes("/v1/disputes"), "no dispute: disputes not read");
  assert.ok(!mine.includes("/v1/invoices"), "tagged, or no payment intent: invoices not read");
});

await test("invoices past their limit: the rest counts as other, the snapshot still made (item 4)", async () => {
  accounts.acct_inv = { ...blank(), endlessInvoices: true, charges: [1, 2, 3, 4, 5, 6, 7].map((i) => charge({ cus: "cus_v" + i, amount: 1000, created: at(2026, 5) })) };
  const s = await rev({ slug: "x", sources: [{ account: "acct_inv", its: null }], get: fakeGet, nowMs: NOW });
  assert.deepEqual(month(s, "2026-05").revenue, { kind: "rounded", amount: 7000, text: "€70" });
  assert.equal(calls.filter((c) => c.account === "acct_inv" && c.path === "/v1/invoices").length, 50, "read up to the same limit as payments");
});

await test("MRR: active subscriptions per month (year, week, quantity, cancel at the period's end), coupons read by id, ended ones not; rounded, 5 subscribers a band (item 3)", () => {
  // 2000 + 24000/12 + 500·52/12 + 2500·0.8 + (3000 − 1000) + 2000 + 2000 = 14167
  assert.deepEqual(st.mrr, { asOf: "2026-12-15", revenue: { kind: "rounded", amount: 14000, text: "€140" }, subscriptions: "5–9" }, "the paused one (pause_collection) not in it (item 11)");
  const listed = calls.find((c) => c.account === "acct_main" && c.path === "/v1/subscriptions")!;
  assert.deepEqual(listed.params.expand, ["data.discounts", "data.items.data.discounts", "data.latest_invoice.payments"]);
  const read = calls.filter((c) => c.account === "acct_main" && c.path.startsWith("/v1/coupons/"));
  assert.deepEqual(read.map((c) => c.path).sort(), ["/v1/coupons/SAVE20", "/v1/coupons/TENOFF"], "each coupon once, by the id Stripe gives; the ended one not read");
  assert.ok(read.every((c) => (c.params.expand as string[]).includes("applies_to")));
});

await test("MRR: item-level discounts, a coupon for some products only, an amount off capped; tiered, metered, decimal prices and an unreadable coupon not in MRR, but counted (item 3, nit)", async () => {
  accounts.acct_mrr = {
    ...blank(),
    subscriptions: [
      sub({ cus: "cus_m1", items: [{ amount: 10000, coupons: ["ITEM50"] }] }), // 5000
      sub({ cus: "cus_m2", items: [{ amount: 4000, product: "prod_a" }, { amount: 3000, product: "prod_b" }], coupons: [{ id: "ONLYA" }] }), // 2000 + 3000
      sub({ cus: "cus_m3", items: [{ amount: 2000 }], coupons: [{ id: "BIGOFF" }] }), // 0, not less
      ...["m4", "m5", "m10", "m11", "m12"].map((c) => sub({ cus: "cus_" + c, amount: 4000 })),
      sub({ cus: "cus_m6", items: [{ amount: null, scheme: "tiered" }] }),
      sub({ cus: "cus_m7", items: [{ amount: 500, usage: "metered" }] }),
      sub({ cus: "cus_m8", items: [{ amount: null, decimal: "12.5" }] }),
      sub({ cus: "cus_m9", amount: 9000, coupons: [{ id: "GONE" }] })
    ],
    coupons: { ITEM50: { percent_off: 50 }, ONLYA: { percent_off: 50, applies_to: { products: ["prod_a"] } }, BIGOFF: { amount_off: 2500, currency: "eur" } }
  };
  const s = await rev({ slug: "x", sources: [{ account: "acct_mrr", its: null }], get: fakeGet, nowMs: NOW });
  // 5000 + 5000 + 0 + 5 × 4000 = 30000 (the largest 17%, the top two 33%)
  assert.deepEqual(s.mrr, { asOf: "2026-12-15", revenue: { kind: "rounded", amount: 30000, text: "€300" }, subscriptions: "5–9" });
  assert.equal(s.notCounted.subscriptionsNotInMrr, FEWER, "4: tiered, metered, decimal, the coupon that can't be read");
});

await test("MRR with fewer than 5 subscribers: a range", async () => {
  accounts.acct_few = { ...blank(), subscriptions: [sub({ cus: "cus_1", amount: 200000 }), sub({ cus: "cus_2", amount: 500 })] };
  const s = await rev({ slug: "x", sources: [{ account: "acct_few", its: null }], get: fakeGet, nowMs: NOW });
  assert.deepEqual(s.mrr, { asOf: "2026-12-15", revenue: { kind: "range", min: 100000, max: null, text: "over €1,000" }, subscriptions: FEWER });
});

await test("many payments: read page by page; more than the limit: an error, nothing half counted", async () => {
  const aug = at(2026, 8);
  accounts.acct_many = { ...blank(), charges: Array.from({ length: 250 }, (_, i) => charge({ cus: "cus_m" + i, amount: 100, created: aug })) };
  const s = await rev({ slug: "x", sources: [{ account: "acct_many", its: null }], get: fakeGet, nowMs: NOW });
  assert.deepEqual(month(s, "2026-08").revenue, { kind: "rounded", amount: 25000, text: "€250" });
  assert.equal(month(s, "2026-08").customers, "250");
  const tooMany: StripeGet = async (path, params, account) => (path === "/v1/charges" ? { object: "list", data: [charge({ amount: 1, created: aug })], has_more: true } : fakeGet(path, params, account));
  await assert.rejects(computeRevenue({ slug: "x", sources: [{ account: "acct_many", its: null }], get: tooMany, nowMs: NOW }), /^Error: More than 5,000 payments in 12 months in the Stripe account: too many to count here yet\.$/);
});

await test("the founder's shared account: only this company's own payments and subscriptions", async () => {
  const nov = at(2026, 11);
  accounts.acct_shared = {
    ...blank(),
    charges: [charge({ cus: "cus_x", amount: 4000, created: nov, meta: { openpolsia_company: "co_rose" } }), charge({ cus: "cus_y", amount: 9000, created: nov, meta: { openpolsia_company: "co_other" } })],
    subscriptions: [sub({ cus: "cus_x", amount: 700, meta: { openpolsia_company: "co_rose" } }), sub({ cus: "cus_y", amount: 9000, meta: { openpolsia_company: "co_other" } })]
  };
  const its = (o: any) => o?.metadata?.openpolsia_company === "co_rose";
  const s = await rev({ slug: "rose", sources: [{ account: "acct_shared", its }], get: fakeGet, nowMs: NOW });
  assert.equal(month(s, "2026-11").revenue.text, "under €100", "40, not 130");
  assert.equal(s.mrr?.revenue.text, "under €100");
});

await test("no live Stripe account: no currency, nothing sold, no Stripe call", async () => {
  const before = calls.length;
  const s = await rev({ slug: "new", sources: [], get: fakeGet, nowMs: NOW });
  assert.equal(s.currency, null);
  assert.equal(s.months.length, 13);
  assert.equal(s.mrr, null);
  assert.equal(calls.length, before);
});

// ---------- No customer data ----------

const PRIVATE = /cus_|ch_|pi_|in_\d|sub_|si_|di_|dp_|txn_|prod_|price_|acct_|FPRINT|Private Person|@example\.com|buyer\.example|someone@/i;
await test("no customer data in the statement: no ids, emails, names, cards, single payments; no account id or hash of one", () => {
  const text = JSON.stringify(st);
  assert.ok(!PRIVATE.test(text), text.match(PRIVATE)?.[0]);
  assert.ok(!("source" in st), "no account hash: it would link two companies to one owner");
  assert.ok(!/[0-9a-f]{16}/.test(text));
});

// ---------- The statement and its signature (App Provenance) ----------

// A real Ed25519 private JWK as PROVENANCE_KEY: App Provenance's own signingKey, signStatement and keysResponse
const pair = (await crypto.subtle.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"])) as CryptoKeyPair;
const PROVENANCE_KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
const otherPair = (await crypto.subtle.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"])) as CryptoKeyPair;
const OTHER_KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", otherPair.privateKey));
const unb64 = (t: string) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const enc = (t: string) => new TextEncoder().encode(t);
const PAGE = "https://firmkit.ai/revenue/rose";
/** fetch as a verifier sees the web: the operator's JWK Set from App Provenance's keysResponse */
const keysWeb = (key: string) =>
  (async (input: any) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.pathname === KEYS_PATH) return keysResponse({ PROVENANCE_KEY: key });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
const withFetch = async <T>(f: typeof fetch, run: () => Promise<T>): Promise<T> => {
  const was = globalThis.fetch;
  globalThis.fetch = f;
  try {
    return await run();
  } finally {
    globalThis.fetch = was;
  }
};

await test("signed with App Provenance's real key and helper: an in-toto revenue/v1 statement for the page in a DSSE envelope; its verifyEnvelope and the revenue verifier accept it against the JWKS; the spec's verify.js refuses the predicate (deployment only)", async () => {
  const signer = await revenueSigner({ PROVENANCE_KEY }, "firmkit.ai");
  assert.ok(signer, "no switch: a usable key signs");
  assert.equal(signer!.keys, "https://firmkit.ai/.well-known/provenance-keys.json");
  const snap = await signedSnapshot(st, { page: PAGE, operator: "firmkit.ai" }, signer);
  assert.equal(snap.envelope!.payloadType, "application/vnd.in-toto+json");
  const signed = JSON.parse(new TextDecoder().decode(unb64(snap.envelope!.payload)));
  assert.deepEqual(signed, snap.intoto);
  assert.equal(signed._type, IN_TOTO_STATEMENT);
  assert.equal(signed.predicateType, "https://github.com/janwilmake/app-provenance/revenue/v1");
  assert.equal(signed.predicateType, REVENUE_PREDICATE_TYPE);
  assert.equal(signed.subject.length, 1);
  assert.equal(signed.subject[0].name, PAGE, "the subject: the company's public page");
  const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc(JSON.stringify(signed.predicate))))].map((b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(signed.subject[0].digest.sha256, digest);
  assert.equal(signed.predicate.operator, "firmkit.ai");
  assert.deepEqual({ ...signed.predicate, operator: undefined }, { ...st, operator: undefined }, "the numbers as published, the period and the time");
  // The JWK Set the brand sites serve (App Provenance's keysResponse): the signature's kid is in it
  const set = await (await keysResponse({ PROVENANCE_KEY })).json();
  const jwk = set.keys.find((k: any) => k.kid === snap.envelope!.signatures[0].keyid);
  assert.ok(jwk && /^fk-[0-9a-f]{16}$/.test(jwk.kid), "signed with the key the sites list");
  // 1. App Provenance's own verifyEnvelope (the parts: DSSE PAE, Ed25519, the kid)
  assert.deepEqual(await verifyProvenance(jwk, snap.envelope as any), signed);
  const forged = { ...snap.envelope!, payload: b64(enc(JSON.stringify({ ...signed, predicate: { ...signed.predicate, company: "other" } }))) };
  assert.equal(await verifyProvenance(jwk, forged as any), null, "a changed statement fails");
  // 2. The revenue verifier next to verify.js, keys fetched from the operator's site
  await withFetch(keysWeb(PROVENANCE_KEY), async () => {
    const ok = await verifyRevenue(snap.envelope, PAGE, ["firmkit.ai", "openpolsia.com"], PAGE + ".json", NOW);
    assert.equal(ok.keyid, jwk.kid);
    assert.equal(ok.statement.predicate.company, "rose");
    await assert.rejects(verifyRevenue(forged, PAGE, ["firmkit.ai"], undefined, NOW), /no valid signature|digest/);
    await assert.rejects(verifyRevenue(snap.envelope, "https://firmkit.ai/revenue/other", ["firmkit.ai"], undefined, NOW), /not for/);
    await assert.rejects(verifyRevenue(snap.envelope, PAGE, ["openpolsia.com"], undefined, NOW), /not one you trust/);
    await assert.rejects(verifyRevenue(snap.envelope, PAGE, ["firmkit.ai"], "https://evil.example/x.json", NOW), /not served by its operator/);
    // The predicate changed and re-digested, signature kept: still fails
    const repacked = { ...signed, predicate: { ...signed.predicate, company: "other" } };
    repacked.subject = [{ name: PAGE, digest: { sha256: [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc(JSON.stringify(repacked.predicate))))].map((b) => b.toString(16).padStart(2, "0")).join("") } }];
    await assert.rejects(verifyRevenue({ ...snap.envelope!, payload: b64(enc(JSON.stringify(repacked))) }, PAGE, ["firmkit.ai"], undefined, NOW), /no valid signature/);
  });
  // Another operator key (not in the site's set): fails
  await withFetch(keysWeb(OTHER_KEY), async () => {
    await assert.rejects(verifyRevenue(snap.envelope, PAGE, ["firmkit.ai"], undefined, NOW), /no valid signature from a listed key/);
  });
  // 3. The spec's verify.js: the same envelope format, but its predicate check is deployment/v1 only
  await withFetch(keysWeb(PROVENANCE_KEY), async () => {
    await assert.rejects(spec.verifyEnvelope(snap.envelope, "firmkit.ai", ["firmkit.ai"]), /not a deployment statement/);
  });
  const json = jsonOf(snap, BRANDS.firmkit, "Rose", PAGE);
  assert.equal(json.signed, true);
  assert.equal((json as any).envelope.signatures[0].keyid, jwk.kid);
  assert.equal((json as any).keys, "https://firmkit.ai/.well-known/provenance-keys.json");
  assert.deepEqual(json.statement, snap.intoto);
});

const bodyHasNoClaim = (j: unknown) => !/can.t (be )?change|cannot (be )?change/i.test(JSON.stringify(j));

await test("no usable key: signed: false, never pretended; the same statement, unsigned", async () => {
  assert.equal(await revenueSigner({}, "firmkit.ai"), null, "no PROVENANCE_KEY");
  assert.equal(await revenueSigner({ PROVENANCE_KEY: '{"kty":"OKP","crv":"Ed25519","d":"x","x":"y"}' }, "firmkit.ai"), null, "a broken key");
  const snap = await signedSnapshot(st, { page: PAGE, operator: "firmkit.ai" }, null);
  assert.equal(snap.envelope, null);
  const json = jsonOf(snap, BRANDS.firmkit, "Rose", PAGE);
  assert.equal(json.signed, false);
  assert.ok(!("envelope" in json) && !("keys" in json));
  assert.equal(json.statement.predicateType, REVENUE_PREDICATE_TYPE, "the same statement, unsigned");
  assert.ok(bodyHasNoClaim(json));
});

await test("the revenue verifier (third review nits): computedAt required; a warning past 48 hours, a failure past 7 days; rel=\"revenue\" matched exactly", async () => {
  const key = (await signingKey({ PROVENANCE_KEY })) as any;
  const envelopeOf = async (stmt: any) => signStatement(key, (await revenueInToto(stmt, { page: PAGE, operator: "firmkit.ai" })) as any);
  await withFetch(keysWeb(PROVENANCE_KEY), async () => {
    const good = await envelopeOf(st);
    const at = Date.parse(st.computedAt);
    const fresh = await verifyRevenue(good, PAGE, ["firmkit.ai"], undefined, at + 86400_000);
    assert.equal(fresh.ok, true);
    assert.equal(fresh.warning, undefined);
    const old = await verifyRevenue(good, PAGE, ["firmkit.ai"], undefined, at + 3 * 86400_000);
    assert.match(old.warning, /more than 48 hours ago/);
    await assert.rejects(verifyRevenue(good, PAGE, ["firmkit.ai"], undefined, at + 8 * 86400_000), /stale/);
    const timeless = await envelopeOf({ ...st, computedAt: undefined });
    await assert.rejects(verifyRevenue(timeless, PAGE, ["firmkit.ai"], undefined, at), /no computedAt/);
  });
  assert.equal(revenueLink('<https://openpolsia.com/revenue/rose.json>; rel="revenue"'), "https://openpolsia.com/revenue/rose.json");
  assert.equal(revenueLink('<https://x.example/a.json>; rel="alternate revenue"'), "https://x.example/a.json", "one of its types");
  for (const no of ['<https://x.example/a.json>; rel="revenue-old"', '<https://x.example/a.json>; rel="x-revenue"', '<https://x.example/a.json>; title="revenue"', '<https://x.example/a.json>; rel="provenance"']) assert.equal(revenueLink(no), null, no);
  assert.throws(() => revenueLink('<https://a.example/1.json>; rel=revenue, <https://b.example/2.json>; rel="revenue"'), /more than one/);
});

// ---------- The worker, D1 and the proxy ----------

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

let priceReads = 0;
/** Requests that reached Stripe: path, the Stripe-Account, the form */
const sent: { path: string; account: string | null; form: URLSearchParams; method: string }[] = [];
const idempotent = new Map<string, { path: string; body: string; answer: unknown }>();
let failGone = true;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input?.url ?? input));
  if (url.hostname !== "api.stripe.com") throw new Error("no network in checks: " + url);
  const headers = new Headers(init.headers);
  const account = headers.get("stripe-account");
  const method = String(init.method || "GET").toUpperCase();
  if (method !== "GET") {
    const body = String(init.body || "");
    sent.push({ path: url.pathname, account, method, form: new URLSearchParams(body) });
    // Stripe's idempotency: the same key with other parameters is refused, the same ones replay
    const key = headers.get("idempotency-key");
    const seen = key ? idempotent.get(key) : undefined;
    if (seen && (seen.path !== url.pathname || seen.body !== body))
      return Response.json({ error: { type: "idempotency_error", message: `Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${key}' if you meant to execute a different request.` } }, { status: 400 });
    if (seen) return Response.json(seen.answer, { headers: { "idempotent-replayed": "true" } });
    const answer = { id: "obj_" + ++seq, object: "checkout.session", url: "https://checkout.stripe.com/x" };
    if (key) idempotent.set(key, { path: url.pathname, body, answer });
    return Response.json(answer);
  }
  // A GET: the fake accounts above, the query as Stripe's form encoding
  const params: Record<string, string> = {};
  for (const [k, v] of url.searchParams) params[k] = v;
  const price = url.pathname.match(/^\/v1\/prices\/([\w-]+)$/);
  if (price) {
    priceReads++;
    if (price[1] === "price_gone" && failGone) return Response.json({ error: { type: "api_error", message: "An error occurred with our connection to Stripe." } }, { status: 500 });
    return Response.json({ id: price[1], object: "price", recurring: price[1].endsWith("rec") ? { interval: "month", interval_count: 1, usage_type: "licensed" } : null });
  }
  try {
    return Response.json(await fakeGet(url.pathname, params, account || undefined));
  } catch (e) {
    return Response.json({ error: { type: "invalid_request_error", message: String((e as Error).message) } }, { status: 404 });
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
/** A fresh start for a company's object: no last try */
const noTry = (id: string) => stores.get(id)?.delete(STATE_KEY);
let doCalls: string[] = [];
let doNow = NOW;
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    revenueRefresh: async (cid: string, why?: string) => (doCalls.push("refresh:" + cid), refreshRevenue(env, cid, storeOf(id), doNow, why === "on" ? "on" : "daily")),
    revenueSnapshot: async () => (doCalls.push("read:" + id), (await storeOf(id).get(SNAPSHOT_KEY)) ?? null),
    revenueState: async () => (await storeOf(id).get(STATE_KEY)) ?? null,
    revenueClear: async () => (doCalls.push("clear:" + id), await clearRevenueStorage(storeOf(id)))
  })
};
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x", STRIPE_CONNECT_LIVE_KEY: "rk_live_platform", STRIPE_TEST_SECRET_KEY: "sk_test_platform", PROVENANCE_KEY };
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
const toggle = async (who: string | null, body: unknown, company = "co_rose") =>
  open(`${ORIGIN}/api/company/${company}/revenue-public`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(who ? { cookie: await cookie(who) } : {}) }, body: JSON.stringify(body) });

const proxy = (key: string, path: string, body: string, headers: Record<string, string> = {}) =>
  handleStripeApi(new Request(`https://${STRIPE_API_HOST}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded", ...headers }, body }), env, { via: "app", companyId: "co_rose", waitUntil: () => {} } as any);
const shopKey = newApiKey("test");
await registerKey(DB, { id: "k_shop", key: shopKey, companyId: "co_rose", mode: "test", holder: "app:shop:preview" });
const aiKey = newApiKey("test");
await registerKey(DB, { id: "k_ai", key: aiKey, companyId: "co_rose", mode: "test", holder: "ai" });

await test("the proxy: an app's checkout carries firmkit_app where Stripe passes it to the payment and the subscription; an app can't set another's, the AI none", async () => {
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

await test("the proxy: a bare or empty metadata= can't clear the tag, from an app or the AI, on any account; named in openpolsia-stripped-params (item 5)", async () => {
  sent.length = 0;
  let r = await proxy(shopKey, "/v1/payment_intents/pi_9", "metadata=&description=x");
  assert.equal(r.status, 200, await r.clone().text());
  let f = sent.at(-1)!.form;
  assert.equal(f.has("metadata"), false, f.toString());
  assert.equal(f.get("description"), "x");
  assert.match(r.headers.get("openpolsia-stripped-params") || "", /(^|, )metadata(,|$)/);
  r = await proxy(aiKey, "/v1/subscriptions/sub_9", "metadata=");
  assert.equal(sent.at(-1)!.form.has("metadata"), false);
  assert.match(r.headers.get("openpolsia-stripped-params") || "", /metadata/);
  r = await proxy(aiKey, "/v1/checkout/sessions/cs_1", "payment_intent_data[metadata]=&metadata[note]=kept");
  f = sent.at(-1)!.form;
  assert.equal(f.has("payment_intent_data[metadata]"), false);
  assert.equal(f.get("metadata[note]"), "kept", "setting one key stays allowed");
  // Nor on an action of what carries it (fourth check 7)
  for (const [path, form] of [["/v1/payment_intents/pi_9/capture", "metadata=&amount_to_capture=100"], ["/v1/payment_intents/pi_9/increment_authorization", "amount=200&metadata="]]) {
    sent.length = 0;
    r = await proxy(shopKey, path, form);
    assert.equal(r.status, 200, path + ": " + (await r.clone().text()));
    assert.equal(sent.length, 1, path);
    assert.equal(sent[0].path, path);
    assert.equal(sent[0].form.has("metadata"), false, path);
    assert.match(r.headers.get("openpolsia-stripped-params") || "", /(^|, )metadata(,|$)/, path);
  }
  // Not on what doesn't carry the tag: a customer's metadata can still be cleared (third review)
  r = await proxy(aiKey, "/v1/customers/cus_9", "metadata=");
  assert.equal(r.status, 200);
  assert.equal(sent.at(-1)!.form.get("metadata"), "", "sent as is");
  assert.equal(r.headers.get("openpolsia-stripped-params"), null);
});

await test("the proxy: a place that already has Stripe's 50 metadata keys gets no tag (the sale is other) (nits)", async () => {
  sent.length = 0;
  const fifty = Array.from({ length: 50 }, (_, i) => `metadata[k${i}]=v`).join("&");
  let r = await proxy(shopKey, "/v1/checkout/sessions", `mode=payment&line_items[0][price]=price_1&line_items[0][quantity]=1&${fifty}`);
  assert.equal(r.status, 200, await r.clone().text());
  const f = sent.at(-1)!.form;
  assert.equal(f.get("metadata[firmkit_app]"), null, "51 keys: Stripe would refuse the request");
  assert.equal(f.get("payment_intent_data[metadata][firmkit_app]"), "shop", "the payment's own metadata has room");
});

await test("the proxy: payment links: a price id Stripe never makes is sent with the tag on the link only, without a read; a read that fails on the app's own account is sent untagged, not refused (item 6)", async () => {
  sent.length = 0;
  let reads = priceReads;
  let r = await proxy(shopKey, "/v1/payment_links", "line_items[0][price]=price-custom-1&line_items[0][quantity]=1");
  assert.equal(r.status, 200, await r.clone().text());
  let f = sent.at(-1)!.form;
  assert.equal(f.get("metadata[firmkit_app]"), "shop", "the link itself");
  assert.ok(![...f.keys()].some((k) => k.startsWith("payment_intent_data") || k.startsWith("subscription_data")), "no payment place: its sales count as other");
  assert.equal(priceReads, reads, "nothing read: the same form every time");
  r = await proxy(shopKey, "/v1/payment_links", "line_items[0][price]=price_gone&line_items[0][quantity]=1");
  assert.equal(r.status, 200, "not a 503");
  f = sent.at(-1)!.form;
  assert.ok(![...f.keys()].some((k) => k.includes("firmkit_app")), "untagged: " + f.toString());
  // A recurring price_data line: no read needed at all
  reads = priceReads;
  r = await proxy(shopKey, "/v1/payment_links", "line_items[0][price_data][currency]=eur&line_items[0][price_data][unit_amount]=500&line_items[0][price_data][product]=prod_1&line_items[0][price_data][recurring][interval]=month&line_items[0][quantity]=1&line_items[1][price]=price_one&line_items[1][quantity]=1");
  assert.equal(sent.at(-1)!.form.get("subscription_data[metadata][firmkit_app]"), "shop");
  assert.equal(priceReads, reads, "known recurring: the other price isn't read");
});

await test("the proxy: a schedule made from a subscription gets no tag (item 7)", async () => {
  sent.length = 0;
  let r = await proxy(shopKey, "/v1/subscription_schedules", "from_subscription=sub_123");
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal(sent.at(-1)!.form.toString(), "from_subscription=sub_123");
  r = await proxy(shopKey, "/v1/subscription_schedules", "customer=cus_1&phases[0][items][0][price]=price_rec&start_date=now");
  assert.equal(sent.at(-1)!.form.get("phases[0][metadata][firmkit_app]"), "shop", "a new schedule: tagged");
});

await test("the proxy and Idempotency-Key (third review F4): a retry Stripe refuses because the tag made it differ is sent once more untagged and gets the first answer; a caller's own changed retry still gets Stripe's error; no release window", async () => {
  sent.length = 0;
  const link = "line_items[0][price]=price_one&line_items[0][quantity]=1";
  // Scenario 1: first sent before the tag shipped (untagged), retried after it
  const prefix = (await resolveKey(DB, shopKey))!.keyId + ":";
  const first = await fetch("https://api.stripe.com/v1/payment_links", { method: "POST", headers: { "idempotency-key": prefix + "before-1", "stripe-account": "acct_test" }, body: new URLSearchParams(link).toString() });
  const firstId = (await first.json()).id;
  let r = await proxy(shopKey, "/v1/payment_links", link, { "idempotency-key": "before-1" });
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await r.json()).id, firstId, "Stripe's answer to the first request");
  assert.equal(sent.length, 3, "the first send, the tagged retry, the untagged one");
  assert.equal(sent[1].form.get("payment_intent_data[metadata][firmkit_app]"), "shop", "tagged first");
  assert.equal(sent[2].form.toString(), new URLSearchParams(link).toString(), "then exactly as first sent");
  // Scenario 2 (fourth check 5): a link first sent tagged, its retry's price read failing: 503, never untagged
  sent.length = 0;
  const gone = "line_items[0][price]=price_gone&line_items[0][quantity]=1";
  failGone = false;
  try {
    r = await proxy(shopKey, "/v1/payment_links", gone, { "idempotency-key": "read-1" });
  } finally {
    failGone = true;
  }
  assert.equal(r.status, 200);
  const id1 = (await r.json()).id;
  assert.equal(sent[0].form.get("payment_intent_data[metadata][firmkit_app]"), "shop", "tagged: its price was read");
  r = await proxy(shopKey, "/v1/payment_links", gone, { "idempotency-key": "read-1" });
  assert.equal(r.status, 503, "the retry's price can't be read: try again, not an idempotency error for a link that exists");
  assert.match((await r.json()).error.message, /Try again/);
  assert.equal(sent.length, 1, "nothing sent");
  failGone = false;
  try {
    r = await proxy(shopKey, "/v1/payment_links", gone, { "idempotency-key": "read-1" });
  } finally {
    failGone = true;
  }
  assert.equal((await r.json()).id, id1, "once it can be read: Stripe's first answer");
  // Without an Idempotency-Key: sent untagged, as before
  r = await proxy(shopKey, "/v1/payment_links", gone);
  assert.equal(r.status, 200);
  assert.ok(![...sent.at(-1)!.form.keys()].some((k) => k.includes("firmkit_app")));
  // A new key: tagged at once, no window after the release
  sent.length = 0;
  r = await proxy(shopKey, "/v1/payment_links", link, { "idempotency-key": "new-1" });
  assert.equal(r.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].form.get("payment_intent_data[metadata][firmkit_app]"), "shop");
  // The caller changed its own retry: Stripe's error, after one untagged try
  sent.length = 0;
  r = await proxy(shopKey, "/v1/payment_links", "line_items[0][price]=price_one&line_items[0][quantity]=2", { "idempotency-key": "new-1" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.type, "idempotency_error");
  assert.equal(sent.length, 2, "one more try, never a loop");
  // The AI (no app tag): never sent twice
  sent.length = 0;
  r = await proxy(aiKey, "/v1/payment_links", link, { "idempotency-key": "before-1" });
  assert.equal(sent.length, 1);
});


await test("attach_payment (third review): it could put an untagged payment on an app's invoice, so it is refused for an app and the AI; nothing reaches Stripe", async () => {
  sent.length = 0;
  for (const key of [shopKey, aiKey]) {
    const r = await proxy(key, "/v1/invoices/in_123/attach_payment", "payment_intent=pi_untagged");
    assert.equal(r.status, 403, await r.clone().text());
    assert.equal((await r.json()).error.type, "invalid_request_error");
  }
  assert.equal(sent.length, 0);
});

await test("protectAppTag: the tag at any depth everywhere; a bare or empty metadata only on what carries the tag (third review), so it keeps working on customers and the rest", () => {
  const form = "metadata[firmkit_app]=a&subscription_data[metadata][firmkit_app]=b&metadata[other]=c&firmkit_app=d&metadata=&payment_intent_data[metadata]=x";
  for (const path of ["/v1/checkout/sessions", "/v1/payment_intents/pi_1", "/v1/subscriptions/sub_1", "/v1/invoices", "/v1/charges/ch_1", "/v1/payment_links/plink_1", "/v1/subscription_schedules", "/v1/payment_intents/pi_1/capture", "/v1/payment_intents/pi_1/increment_authorization", "/v1/payment_intents/pi_1/confirm", "/v1/charges/ch_1/capture", "/v1/invoices/in_1/finalize", "/v1/subscription_schedules/sub_sched_1/release", "/v1/checkout/sessions/cs_1/expire"]) {
    const l = new URLSearchParams(form);
    assert.deepEqual(protectAppTag(l, path).sort(), ["metadata", "metadata[firmkit_app]", "payment_intent_data[metadata]", "subscription_data[metadata][firmkit_app]"], path);
    assert.equal(l.toString(), "metadata%5Bother%5D=c&firmkit_app=d");
  }
  for (const path of ["/v1/customers/cus_1", "/v1/customers", "/v1/products/prod_1", "/v1/prices/price_1", "/v1/coupons"]) {
    const l = new URLSearchParams(form);
    assert.deepEqual(protectAppTag(l, path).sort(), ["metadata[firmkit_app]", "subscription_data[metadata][firmkit_app]"], path);
    assert.equal(l.get("metadata"), "", path + ": clearing a customer's metadata still works");
  }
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

const SAME = ["Totals only, rounded; single payments or customers are made hard to work out", "rounded to 2 significant figures", "counts in bands", "10 days after it ends", "later refunds not shown, unless they pass 10% of it: then a range, revised", "the current month as a range", "months that closed before it was last turned on as ranges", "MRR once a month", "fewer than 5 paying customers make up a month, its MRR or an app's part, or one of them more than 20% of it, or two more than 35%", "Someone who buys in the same month can still narrow down what others paid"];
await test("the text to agree to says what the page and /privacy say: split per app by app name, rounded, bands, closed 10 days after, revised past 10%, ranges after turning on again, MRR once a month, ranges past 20% or 35%, the same-month buyer (second and third review)", () => {
  const t = revenueConfirmText("https://openpolsia.com/revenue/rose");
  for (const part of ["split per app, by app name", ...SAME]) assert.ok(t.includes(part), part);
  assert.ok(!t.includes("never single payments"));
  for (const part of ["single payments or customers are made hard to work out", "someone who buys in the same month can narrow it down", "rounded to 2 significant figures", "later refunds not shown, unless they pass 10% of it: then a range, revised", "the current month as a range", "months that closed before it was last turned on as ranges", "MRR once a month", "or one of them more than 20% of it, or two more than 35%"]) assert.ok(PRIVACY_RULE.includes(part), "PRIVACY_RULE: " + part);
  // Never the stronger claim (third review F1)
  for (const text of [t, PRIVACY_RULE, readFileSync(join(ROOT, "public/privacy.html"), "utf8"), readFileSync(join(ROOT, "public/privacy-2027-02-01-c.html"), "utf8"), readFileSync(join(ROOT, "skills/bookkeeping/SKILL.md"), "utf8"), readFileSync(join(ROOT, "research/verified-revenue.md"), "utf8")])
    assert.ok(!/can.t be worked out|never single payments/i.test(text.replace(/&rsquo;/g, "'")), text.slice(0, 60));
  for (const f of ["public/privacy.html", "public/privacy-2027-02-01-c.html", "public/privacy-2027-02-01-d.html", "public/privacy-2027-02-01-f.html", "public/privacy-2027-02-01-h.html", "public/privacy-2027-02-01-i.html", "public/privacy-2027-02-01-j.html", "public/privacy-2027-02-01-k.html", "public/privacy-2027-02-01-l.html", "public/privacy-2027-02-01-e.html"]) {
    const html = readFileSync(join(ROOT, f), "utf8").replace(/&rsquo;/g, "'");
    for (const part of ["split per app by app name", ...SAME]) assert.ok(html.includes(part), `${f}: ${part}`);
  }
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
  assert.equal(row.agreed, revenueConfirmText("https://openpolsia.com/revenue/rose"));
  assert.ok(q(`SELECT detail FROM company_audit WHERE company_id = 'co_rose' AND action = 'company.revenuePublic'`).some((a) => a.detail === "on"));
  assert.ok(doCalls.includes("refresh:co_rose"));
  assert.ok(stores.get("co_rose")!.get(SNAPSHOT_KEY), "kept in the company's object");
  assert.ok(q(`SELECT snapshot_at FROM revenue_public WHERE company_id = 'co_rose'`)[0].snapshot_at);
});

await test("the page: read by the brand from Stripe, rounded, the months, MRR, per app, past-due and cancel at the period's end said, the site's footer, Link rel=revenue; escaped; no script; never \"can't change\" (item 6, nits)", async () => {
  const r = await open(`${ORIGIN}/revenue/rose`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<h1>Rose &lt;Bakery&gt;<\/h1>/);
  assert.match(html, /<p class="when">Revenue read by OpenPolsia from the company&#39;s Stripe account\. Updated 2026-12-15 12:00 UTC\.<\/p>|<p class="when">Revenue read by OpenPolsia from the company's Stripe account\. Updated 2026-12-15 12:00 UTC\.<\/p>/);
  assert.ok(html.includes("OpenPolsia reads these totals from the company&#39;s own Stripe account every day; nobody types them in.") || html.includes("OpenPolsia reads these totals from the company's own Stripe account every day; nobody types them in."));
  assert.ok(!/can.t (type them in or )?change/i.test(html) && !/verified (MRR|revenue)/i.test(html));
  assert.ok(html.includes("Paying customers (rounded)") && html.includes("Revenue (rounded)") && html.includes("All amounts and counts are rounded"));
  assert.ok(html.includes("€700") && html.includes("over €1,000") && html.includes(FEWER) && html.includes("5–9"), "rounded, ranges and bands");
  assert.ok(!html.includes("€696"), "never the exact amount");
  assert.ok(html.includes("€140") && html.includes("MRR on Dec 15, 2026, 5–9 subscriptions (rounded; taken once a month)"), "MRR once a month");
  assert.ok(html.includes("as of Dec 15, 2026") && html.includes("later refunds not shown") && html.includes("so far"), "closed months as of their day");
  assert.ok(html.includes("fewer than 5 subscriptions paused, not counted."), "paused (item 11)");
  assert.ok(html.includes("past-due") && html.includes("set to cancel at the end of their period"));
  assert.ok(html.includes("fewer than 5 payments in another currency not counted.") && html.includes("fewer than 5 subscriptions not counted in MRR"), "no \"(s)\"");
  assert.ok(!html.includes("(s)"));
  assert.ok(html.includes("<h3>By app</h3>") && html.includes(">members<") && html.includes("Other sales"));
  assert.ok(html.includes('href="/privacy"') && html.includes('href="/terms"') && html.includes('href="/pricing"'), "siteFooter");
  assert.ok(!/<script/i.test(html));
  assert.match(r.headers.get("content-security-policy") || "", /default-src 'none'/);
  assert.equal(r.headers.get("cache-control"), "public, max-age=60");
  assert.equal(r.headers.get("link"), '<https://openpolsia.com/revenue/rose.json>; rel="revenue"');
  assert.ok(!PRIVATE.test(html.replace(/<style>[\s\S]*?<\/style>/, "")), html.match(PRIVATE)?.[0]);
});

await test("the JSON: the in-toto statement as published, signed with App Provenance's key; the revenue verifier follows Link rel=\"revenue\" from the page and checks it against the site's JWKS; the badge \"revenue (Stripe)\"; neither holds customer data", async () => {
  const res = await open(`${ORIGIN}/revenue/rose.json`);
  assert.equal(res.headers.get("link"), '<https://openpolsia.com/revenue/rose.json>; rel="revenue"');
  const j = await res.json();
  assert.equal(j.signed, true);
  assert.equal(j.keys, "https://openpolsia.com/.well-known/provenance-keys.json");
  // End to end, as anyone checks it: the page's Link, the JSON, the keys from the brand site (this worker)
  const stripeFetch = globalThis.fetch;
  const r = await withFetch(
    (async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (!url.startsWith("https://openpolsia.com/")) return stripeFetch(input, init);
      const req = new Request(url, { ...init, redirect: "manual" });
      req.headers.set("user-agent", BROWSER);
      return worker.fetch(req, env, ctx);
    }) as typeof fetch,
    () => verifyRevenuePage("https://openpolsia.com/revenue/rose", ["openpolsia.com", "firmkit.ai"], NOW)
  );
  await settle();
  assert.equal(r.ok, true);
  assert.equal(r.statement.subject[0].name, "https://openpolsia.com/revenue/rose");
  assert.deepEqual(r.statement, j.statement);
  const html = await (await open(`${ORIGIN}/revenue/rose`)).text();
  assert.ok(html.includes(`Signed by OpenPolsia with key <span class="mono">${r.keyid}</span>`), "signed by <brand>");
  assert.ok(!/can.t (be )?change|cannot (be )?change/i.test(html + JSON.stringify(j)), "never \"can't be changed\"");
  assert.equal(j.company, "rose");
  assert.equal(j.statement._type, IN_TOTO_STATEMENT);
  assert.equal(j.statement.predicateType, REVENUE_PREDICATE_TYPE);
  assert.equal(j.statement.subject[0].name, "https://openpolsia.com/revenue/rose");
  assert.equal(j.statement.predicate.operator, "openpolsia.com");
  assert.equal(j.statement.predicate.currency, "eur");
  assert.equal(j.statement.predicate.months.find((m: any) => m.month === "2026-11").revenue.amount, 70000);
  assert.ok(!/can.t change/i.test(JSON.stringify(j)));
  assert.ok(!PRIVATE.test(JSON.stringify(j)));
  const svg = await open(`${ORIGIN}/revenue/rose.svg`);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  const s = await svg.text();
  assert.ok(s.includes("revenue (Stripe)") && s.includes("€140 MRR on Dec 15, 2026") && !/verified/i.test(s), s);
  // The other brand's site: to the company's own (item 10)
  for (const ext of ["", ".json", ".svg"]) {
    const fk = await open(`https://firmkit.ai/revenue/rose${ext}`);
    assert.equal(fk.status, 301);
    assert.equal(fk.headers.get("location"), `https://openpolsia.com/revenue/rose${ext}`);
  }
  assert.equal((await open(`https://firmkit.ai/revenue/nobody`)).status, 404, "nothing said of a company that doesn't show it");
});

await test("a slug or brand change: \"not computed yet\" until the snapshot is made for the new page address (third review nit)", async () => {
  assert.equal((await open(`${ORIGIN}/revenue/rose.json`)).status, 200);
  run(`UPDATE "company" SET slug = 'rose-new' WHERE id = 'co_rose'`);
  try {
    const r = await open(`${ORIGIN}/revenue/rose-new.json`);
    assert.equal(r.status, 503, "the snapshot names /revenue/rose");
    assert.match((await r.json()).error, /^Not computed yet/);
    noTry("co_rose");
    assert.ok("ok" in (await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW)));
    const j = await (await open(`${ORIGIN}/revenue/rose-new.json`)).json();
    assert.equal(j.statement.subject[0].name, "https://openpolsia.com/revenue/rose-new");
    // Another brand: the other site, again not until it is made for it
    run(`UPDATE "company" SET brand = 'firmkit' WHERE id = 'co_rose'`);
    assert.equal((await open(`https://firmkit.ai/revenue/rose-new.json`)).status, 503);
  } finally {
    run(`UPDATE "company" SET slug = 'rose', brand = NULL WHERE id = 'co_rose'`);
    noTry("co_rose");
    await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW);
  }
  assert.equal((await open(`${ORIGIN}/revenue/rose.json`)).status, 200);
});

await test("the company page: the owner's switch with the text to agree to, and why there are no numbers; others only the link while it is on", () => {
  const co = { id: "co_rose", name: "Rose", slug: "rose", role: "owner", appsHost: "rose.openpolsia.app", address: "x", apps: [], domains: [], parked: [], repos: [], people: [], site: null } as any;
  const view = (on: boolean, owner: boolean, status?: string) => ({ on, owner, url: "https://openpolsia.com/revenue/rose", confirm: 'Anyone "can" <see>', label: "Show revenue publicly", ...(status ? { status } : {}) });
  const owner = companyPageHTML({ email: "a@x", company: co, approvals: 0, revenue: view(false, true) });
  assert.ok(owner.includes('onchange="revenuePublic(this)"') && owner.includes('data-confirm="Anyone &quot;can&quot; &lt;see&gt;"') && owner.includes("<span>Show revenue publicly</span>"));
  assert.ok(owner.includes("function revenuePublic(box)") && owner.includes("confirm(box.getAttribute('data-confirm'))"));
  assert.ok(!owner.includes("/revenue/rose</a>"), "off: no link");
  const failedLine = revenueStatusLine({ triedAt: "2026-12-15T07:00:00.000Z", failedAt: "2026-12-15T07:00:00.000Z", error: "More than 5,000 payments in 12 months in the Stripe account: too many to count here yet.", computedAt: null });
  assert.equal(failedLine, "Couldn't be computed at 2026-12-15 07:00 UTC: More than 5,000 payments in 12 months in the Stripe account: too many to count here yet. It is tried again within a day.");
  const onPage = companyPageHTML({ email: "a@x", company: co, approvals: 0, revenue: view(true, true, failedLine) });
  assert.ok(onPage.includes('checked onchange="revenuePublic(this)"'));
  assert.ok(onPage.includes("Couldn&#39;t be computed at 2026-12-15 07:00 UTC: More than 5,000 payments") || onPage.includes("Couldn't be computed at 2026-12-15 07:00 UTC: More than 5,000 payments"), "the owner sees why (item 4)");
  assert.equal(revenueStatusLine(null), "Not computed yet: the numbers are read from Stripe within a day.");
  assert.equal(revenueStatusLine({ triedAt: "x", failedAt: null, error: null, computedAt: "2026-12-15T12:00:00.000Z" }), "Updated 2026-12-15 12:00 UTC.");
  const member = companyPageHTML({ email: "a@x", company: { ...co, role: "member" }, approvals: 0, revenue: view(true, false) });
  assert.ok(!member.includes("revenuePublic") && member.includes("openpolsia.com/revenue/rose</a>") && !member.includes("computed"));
  assert.ok(!companyPageHTML({ email: "a@x", company: co, approvals: 0 }).includes('id="revenue"'));
});

await test("a failure: kept in the object with its reason; no new try within the hour (no Stripe call), then again; the old numbers stay (item 4)", async () => {
  noTry("co_rose");
  assert.ok("ok" in (await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW - 2 * 3600_000)), "numbers of two hours before");
  const good = stores.get("co_rose")!.get(SNAPSHOT_KEY);
  const ok = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ error: { type: "api_error", message: "Stripe is down" } }, { status: 500 })) as typeof fetch;
  try {
    const r = await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW);
    assert.ok("error" in r && r.error === "Stripe couldn't be read: Stripe is down.", JSON.stringify(r));
  } finally {
    globalThis.fetch = ok;
  }
  const state = stores.get("co_rose")!.get(STATE_KEY) as any;
  assert.equal(state.failedAt, new Date(NOW).toISOString());
  assert.equal(state.triedAt, new Date(NOW).toISOString());
  assert.match(state.error, /Stripe couldn't be read/);
  assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), good, "the old numbers stay");
  const before = calls.length;
  const soon = await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW + 10 * 60_000);
  assert.ok("wait" in soon && soon.wait === true);
  assert.equal(calls.length, before, "no Stripe call within the hour");
  assert.match(revenueStatusLine(state), /^Couldn't be computed at 2026-12-15 12:00 UTC: Stripe couldn't be read: .* It is tried again within a day\. The page shows the numbers of 2026-12-15 10:00 UTC\.$/);
  const later = await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW + RETRY_AFTER_FAILURE_MS + 1000);
  assert.ok("ok" in later, JSON.stringify(later));
  assert.equal((stores.get("co_rose")!.get(STATE_KEY) as any).failedAt, null);
  noTry("co_rose");
});

await test("one computation at a time: two asks at once read Stripe once and get the same answer (item 4)", async () => {
  noTry("co_rose");
  const before = calls.filter((c) => c.path === "/v1/accounts/acct_main").length;
  const [a, b] = await Promise.all([refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW), refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW)]);
  assert.deepEqual(a, b);
  assert.equal(calls.filter((c) => c.path === "/v1/accounts/acct_main").length - before, 1);
  noTry("co_rose");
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

await test("off resets the object: no numbers, no frozen months, no last try, so the owner's card never speaks of numbers the page doesn't show (second review 8)", async () => {
  const m = stores.get("co_rose")!;
  assert.equal(m.get(SNAPSHOT_KEY), undefined);
  assert.equal(m.get(FROZEN_KEY), undefined);
  assert.equal(m.get(STATE_KEY), undefined);
  assert.equal(revenueStatusLine((await revenueStateOf(env, "co_rose")) ?? null), "Not computed yet: the numbers are read from Stripe within a day.");
  assert.ok(m.get(LAST_OK_KEY), "the last good run's time stays (for turning on again)");
});

await test("on again within the hour of a good run: Stripe isn't read again (the daily run does); later it is (second review 9)", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  const st = storeOf("co_rose");
  await st.put(LAST_OK_KEY, new Date(NOW - 30 * 60_000).toISOString());
  const before = calls.length;
  const r = await refreshRevenue(env, "co_rose", st, NOW, "on");
  assert.ok("skipped" in r, JSON.stringify(r));
  assert.equal(calls.length, before, "nothing read");
  assert.ok("ok" in (await refreshRevenue(env, "co_rose", st, NOW, "daily")), "the daily run reads it");
  // Shown before, nothing frozen now (turned off and on): the closed months only as ranges (third review F3)
  const again = (stores.get("co_rose")!.get(SNAPSHOT_KEY) as any).statement;
  assert.equal(again.months.find((m: any) => m.month === "2026-11").revenue.kind, "range", "November was exact the first time");
  // ... and MRR, taken this month before the clear (the month kept across it): a range (fourth check 1)
  assert.equal(stores.get("co_rose")!.get(MRR_MONTH_KEY), "2026-12");
  assert.equal(again.mrr.revenue.kind, "range", "€140 was exact before off and on");
  await st.put(LAST_OK_KEY, new Date(NOW - 2 * 3600_000).toISOString());
  noTry("co_rose");
  assert.ok("ok" in (await refreshRevenue(env, "co_rose", st, NOW, "on")), "after the hour: read");
  assert.ok(stores.get("co_rose")!.get(FROZEN_KEY), "the closed months frozen in the object");
  await setRevenuePublic(DB, "co_rose", false, { userId: "ann" }, "text");
  await clearRevenueStorage(st);
});

await test("third review F5, cleared while it was being computed (the switch still on in D1): the generation changed, nothing kept", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  noTry("co_rose");
  const st = storeOf("co_rose");
  await clearRevenueStorage(st);
  const slowGet = globalThis.fetch as any;
  let cleared = false;
  globalThis.fetch = (async (input: any, init: any) => {
    if (!cleared) {
      cleared = true;
      await clearRevenueStorage(st); // revenueClear: off and on again, or a handover, while Stripe was read
    }
    return slowGet(input, init);
  }) as typeof fetch;
  try {
    const res = await refreshRevenue(env, "co_rose", st, NOW);
    assert.deepEqual(res, { off: true });
    assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), undefined);
    assert.equal(stores.get("co_rose")!.get(FROZEN_KEY), undefined);
  } finally {
    globalThis.fetch = slowGet;
  }
  // The next run keeps its numbers
  noTry("co_rose");
  assert.ok("ok" in (await refreshRevenue(env, "co_rose", st, NOW)));
  await setRevenuePublic(DB, "co_rose", false, { userId: "ann" }, "text");
  await clearRevenueStorage(st);
});

await test("fourth check 6, a run that fails after a clear: no failure state written for numbers no longer shown", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  const st = storeOf("co_rose");
  await clearRevenueStorage(st);
  noTry("co_rose");
  const ok = globalThis.fetch;
  globalThis.fetch = (async () => {
    await clearRevenueStorage(st); // off while Stripe was read
    return Response.json({ error: { type: "api_error", message: "Stripe is down" } }, { status: 500 });
  }) as typeof fetch;
  try {
    assert.deepEqual(await refreshRevenue(env, "co_rose", st, NOW), { off: true });
  } finally {
    globalThis.fetch = ok;
  }
  assert.equal(stores.get("co_rose")!.get(STATE_KEY), undefined, "the card shows no failure");
  await setRevenuePublic(DB, "co_rose", false, { userId: "ann" }, "text");
});

await test("off while it was being computed: nothing kept", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  noTry("co_rose");
  const slowGet = globalThis.fetch as any;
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

await test("a handover turns it off for good: handing the company back doesn't turn it on again without new consent (item 7)", async () => {
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('co_hand', 'ann', 'Hand', 'hand', 'idea', ?)`, NOW_ISO);
  run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('co_hand', 'bob', 'admin', ?)`, NOW_ISO);
  await setRevenuePublic(DB, "co_hand", true, { userId: "ann" }, "text");
  assert.equal((await revenueSwitch(DB, "co_hand")).on, true);
  const far = Date.now() + 86400_000;
  run(`INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('co_hand', 'th1', 'ann', 'bob', ?, ?)`, NOW_ISO, far);
  assert.ok(await completeTransfer(DB, "co_hand", "th1", "bob"), "to bob");
  assert.equal((await revenueSwitch(DB, "co_hand")).on, false);
  let row = q(`SELECT * FROM revenue_public WHERE company_id = 'co_hand'`)[0];
  assert.equal(row.on_at, null);
  assert.equal(row.off_by, "handover");
  run(`INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('co_hand', 'th2', 'bob', 'ann', ?, ?)`, NOW_ISO, far);
  assert.ok(await completeTransfer(DB, "co_hand", "th2", "ann"), "back to ann");
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'co_hand'`)[0].user_id, "ann");
  assert.equal((await revenueSwitch(DB, "co_hand")).on, false, "ann owns it again: still off");
  assert.equal((await open(`${ORIGIN}/revenue/hand`)).status, 404);
  row = q(`SELECT * FROM revenue_public WHERE company_id = 'co_hand'`)[0];
  assert.equal(row.off_by, "handover");
});

await test("a new owner the handover missed: the daily run turns it off for good and deletes the old numbers (item 7)", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  noTry("co_rose");
  await refreshRevenue(env, "co_rose", storeOf("co_rose"), NOW);
  assert.ok(stores.get("co_rose")!.get(SNAPSHOT_KEY));
  run(`UPDATE "company" SET user_id = 'bob' WHERE id = 'co_rose'`);
  try {
    assert.equal((await revenueSwitch(DB, "co_rose")).on, false);
    assert.equal((await open(`${ORIGIN}/revenue/rose`)).status, 404);
    doCalls = [];
    const out = await refreshPublicRevenue(env);
    assert.equal(out.cleared >= 1, true, JSON.stringify(out));
    assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), undefined);
    const row = q(`SELECT * FROM revenue_public WHERE company_id = 'co_rose'`)[0];
    assert.ok(row.on_at === null && row.off_by === "handover");
  } finally {
    run(`UPDATE "company" SET user_id = 'ann' WHERE id = 'co_rose'`);
  }
  assert.equal((await revenueSwitch(DB, "co_rose")).on, false, "ann again: still off");
});

await test("the daily run: fresh numbers for each company that shows it, the longest untried first (none starves behind 500); a deleted company's row goes (item 8)", async () => {
  await setRevenuePublic(DB, "co_rose", true, { userId: "ann" }, "text");
  for (const [id, slug] of [["co_t1", "t1"], ["co_t2", "t2"]]) {
    run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, 'ann', ?, ?, 'idea', ?)`, id, slug, slug, NOW_ISO);
    await setRevenuePublic(DB, id, true, { userId: "ann" }, "text");
  }
  run(`UPDATE revenue_public SET tried_at = '2026-12-14T07:00:00.000Z' WHERE company_id = 'co_rose'`);
  run(`UPDATE revenue_public SET tried_at = NULL WHERE company_id = 'co_t1'`);
  run(`UPDATE revenue_public SET tried_at = '2026-12-01T07:00:00.000Z' WHERE company_id = 'co_t2'`);
  run(`DELETE FROM revenue_public WHERE company_id = 'co_hand'`);
  run(`INSERT INTO revenue_public (company_id, on_at, on_by, agreed) VALUES ('co_gone', ?, 'ann', 'x')`, NOW_ISO);
  for (const id of ["co_rose", "co_t1", "co_t2"]) noTry(id);
  doCalls = [];
  const out = await refreshPublicRevenue(env, NOW);
  assert.deepEqual(out, { refreshed: 3, cleared: 0, failed: 0 });
  assert.deepEqual(doCalls, ["refresh:co_t1", "refresh:co_t2", "refresh:co_rose"], "never tried, then the oldest try first");
  assert.ok(q(`SELECT tried_at FROM revenue_public WHERE company_id IN ('co_rose', 'co_t1', 'co_t2')`).every((r) => r.tried_at === new Date(NOW).toISOString()));
  assert.equal(q(`SELECT COUNT(*) AS n FROM revenue_public WHERE company_id = 'co_gone'`)[0].n, 0);
  for (const id of ["co_t1", "co_t2"]) await setRevenuePublic(DB, id, false, { userId: "ann" }, "text");
  // Stripe down: the old numbers stay, counted as failed
  noTry("co_rose");
  const ok = globalThis.fetch;
  globalThis.fetch = (async () => new Response("down", { status: 500 })) as typeof fetch;
  try {
    const before = stores.get("co_rose")!.get(SNAPSHOT_KEY);
    const r = await refreshPublicRevenue(env, NOW);
    assert.equal(r.failed, 1);
    assert.equal(stores.get("co_rose")!.get(SNAPSHOT_KEY), before);
  } finally {
    globalThis.fetch = ok;
  }
  noTry("co_rose");
});

await test("not computed yet: a view says so (503) and never asks for it; nothing read from Stripe (item 4)", async () => {
  stores.get("co_rose")!.delete(SNAPSHOT_KEY);
  doCalls = [];
  const before = calls.length;
  const r = await open(`${ORIGIN}/revenue/rose.json`);
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /^Not computed yet/);
  const p = await open(`${ORIGIN}/revenue/rose`);
  assert.equal(p.status, 503);
  assert.match(await p.text(), /Not computed yet/);
  assert.deepEqual(doCalls.filter((c) => c.startsWith("refresh")), [], "a view never computes");
  assert.equal(calls.length, before);
  assert.equal((await open(`${ORIGIN}/revenue/nobody`)).status, 404);
  assert.equal((await open(`${ORIGIN}/revenue/Bad_Slug!`)).status, 404);
  assert.equal((await open(`${ORIGIN}/revenue/rose`, { method: "POST", headers: { origin: ORIGIN } })).status, 405);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
