// Public verified revenue (research/verified-revenue.md): what a company sold,
// read by the platform from the company's own live Stripe account, never
// typed in. The owner's switch is platform/revenue-public.ts; the public
// page and JSON are platform/pages/revenue-page.ts.
//
//   daily cron, or the switch turned on (revenue-public.ts)
//        │
//        ▼  the company's object (company-do.ts revenueRefresh: its region)
//   refreshRevenue: its live account (and its own payments on the founder's
//   account it sold through: stripe-owner.ts sharedChargesOf)
//        │  GET /v1/accounts/<id>   the default currency
//        │  GET /v1/charges         12 months, with their balance transaction
//        │  GET /v1/disputes        only when a payment was disputed
//        │  GET /v1/invoices        paid, for subscriptions' app (firmkit_app)
//        │  GET /v1/subscriptions   active: MRR
//        ▼
//   computeRevenue: totals per month as shown (ranges under 5 customers),
//   per app, MRR; the statement, signed when a signer is wired (RevenueSigner)
//
// What is counted, per month of the payment: payments that went through,
// minus what was refunded and disputes lost on them, valued at their
// balance transaction in the account's default currency (Stripe's own
// conversion); a payment that settled in another currency isn't counted.
// Totals only: no payment, customer, email or id is ever in the output.
//
// In the second part (late-part.ts): a visit never loads this.
import { decimalsOf, moneyText } from "./money";
import { APP_TAG } from "./stripe-owner";

/** The statement's type */
export const REVENUE_STATEMENT_TYPE = "https://firmkit.ai/attest/revenue/v1";
/** Under this many paying customers a month (or subscribers for MRR) shows a range */
export const MIN_CUSTOMERS = 5;
export const FEWER = "fewer than 5" as const;
/** Months shown: this one (so far) and the 11 before */
export const REVENUE_MONTHS = 12;
/** The metadata key the platform sets on what an app makes through the
 *  Stripe API (stripe-proxy.ts); also the agreed field for any other
 *  platform path that charges for an app (Open Access top-ups) */
export { APP_TAG };
/** The range bounds, in the currency's whole units */
export const RANGE_BOUNDS = [100, 500, 1000] as const;
/** Pages of 100 read per list and account; more: the snapshot fails (the old one stays) */
export const REVENUE_LIMITS = { chargePages: 50, invoicePages: 20, subscriptionPages: 20, disputePages: 10 };

export const COUNTED =
  "Payments made in each month that went through, minus what was refunded and disputes lost on them, valued at their balance transaction in the Stripe account's default currency (Stripe's own conversion). Payments that settled in another currency are not counted. Paying customers: the customers with a payment kept in that month.";
export const PRIVACY_RULE = `Totals only. In a month with fewer than ${MIN_CUSTOMERS} paying customers, the amounts are a range and the count is "${FEWER}"; so are all of a month's parts per app when one of them has fewer than ${MIN_CUSTOMERS}.`;

/** An amount as shown: exact (in the currency's smallest unit, like Stripe), or a range */
export type Shown = { exact: true; amount: number; text: string } | { exact: false; min: number; max: number | null; text: string };

export interface RevenueMonth {
  /** YYYY-MM (UTC) */
  month: string;
  /** The current month: so far */
  partial?: true;
  revenue: Shown;
  customers: number | typeof FEWER;
  /** Sold through each app (its firmkit_app tag), A to Z; only apps with sales that month */
  apps: { app: string; revenue: Shown }[];
  /** The rest (made by the AI, by hand, before the tag, or by an app outside the platform's API); null: none */
  other: Shown | null;
}

export interface RevenueStatement {
  type: typeof REVENUE_STATEMENT_TYPE;
  /** The company's slug when it was computed */
  company: string;
  period: { from: string; to: string };
  /** ISO code, lower case (Stripe's); null: no live Stripe account yet */
  currency: string | null;
  months: RevenueMonth[];
  /** Monthly recurring revenue of active subscriptions; null: none */
  mrr: { revenue: Shown; subscriptions: number | typeof FEWER } | null;
  counted: string;
  privacy: string;
  /** Payments left out because they settled in another currency */
  notCounted: { otherCurrency: number };
  computedAt: string;
  /** "stripe connected account <first 16 hex of sha256 of its id>", one per account read */
  source: string;
}

/** What is published: the statement and, once a signer is wired, its envelope */
export interface RevenueEnvelope {
  alg: "Ed25519";
  keyId: string;
  /** Where the public key is */
  key: string;
  /** The statement's JSON, base64 */
  payload: string;
  /** Ed25519 over exactly the payload's bytes, base64 */
  signature: string;
}

/** Signs a statement. The platform's key and helper come with Verified
 *  Source (#867: ATTEST_KEY, /.well-known/firmkit-attest, app-source.ts);
 *  until then there is none and the output says signed: false. */
export interface RevenueSigner {
  sign(statement: RevenueStatement): Promise<RevenueEnvelope>;
}

/** The snapshot the company's object keeps and the page reads */
export interface RevenueSnapshot {
  statement: RevenueStatement;
  envelope: RevenueEnvelope | null;
}

/** A GET of Stripe's API as the platform; `account`: on that connected account */
export type StripeGet = (path: string, params: Record<string, unknown>, account?: string) => Promise<any>;
/** An account to read, and which of its objects are the company's (null: all;
 *  the founder's shared account: only the company's own) */
export interface RevenueSource {
  account: string;
  its: ((o: any) => boolean) | null;
}

// ---------- Months and amounts ----------

/** YYYY-MM of a unix time (UTC) */
export const monthOf = (unix: number): string => new Date(unix * 1000).toISOString().slice(0, 7);

/** The months shown, oldest first, and the unix time the first one starts */
export function revenueWindow(nowMs: number): { months: string[]; start: number } {
  const d = new Date(nowMs);
  const months: string[] = [];
  for (let i = REVENUE_MONTHS - 1; i >= 0; i--) months.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  return { months, start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (REVENUE_MONTHS - 1), 1) / 1000 };
}

/** A whole amount of the currency, no decimals: "€1,000" */
function whole(units: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: currency.toUpperCase(), minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(units);
  } catch {
    return `${units.toLocaleString("en-US")} ${currency.toUpperCase()}`;
  }
}

/** An amount as a range: under 100, 100–500, 500–1,000, over 1,000 (whole units) */
export function rangeOf(amount: number, currency: string): Shown {
  const unit = 10 ** decimalsOf(currency);
  const [a, b, c] = RANGE_BOUNDS.map((x) => x * unit);
  const v = Math.max(0, amount);
  if (v < a) return { exact: false, min: 0, max: a, text: `under ${whole(RANGE_BOUNDS[0], currency)}` };
  if (v < b) return { exact: false, min: a, max: b, text: `${whole(RANGE_BOUNDS[0], currency)}–${whole(RANGE_BOUNDS[1], currency)}` };
  if (v < c) return { exact: false, min: b, max: c, text: `${whole(RANGE_BOUNDS[1], currency)}–${whole(RANGE_BOUNDS[2], currency)}` };
  return { exact: false, min: c, max: null, text: `over ${whole(RANGE_BOUNDS[2], currency)}` };
}

export const exactOf = (amount: number, currency: string): Shown => ({ exact: true, amount: Math.round(amount), text: moneyText(Math.round(amount), currency) });

// ---------- Reading Stripe ----------

/** Every page of a list, up to `pages` of 100; more: an error (nothing half counted) */
async function listAll(get: StripeGet, path: string, params: Record<string, unknown>, account: string, pages: number): Promise<any[]> {
  const out: any[] = [];
  let after: string | undefined;
  for (let page = 0; page < pages; page++) {
    const list = await get(path, { ...params, limit: 100, ...(after ? { starting_after: after } : {}) }, account);
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    out.push(...data);
    if (!list?.has_more || !data.length) return out;
    after = String(data[data.length - 1].id);
  }
  throw new Error(`more than ${pages * 100} items at ${path}: too many to count here yet`);
}

const idOf = (v: any): string | null => (typeof v === "string" ? v : typeof v?.id === "string" ? v.id : null);
const objOr = (v: any) => (v && typeof v === "object" ? v : null);
const int = (v: any) => (Number.isInteger(v) ? (v as number) : 0);
/** An app's tag, when it is a valid app name (apps' names: company-host.ts validAppName) */
export function appTagOf(metadata: any): string | null {
  const v = metadata && typeof metadata === "object" ? metadata[APP_TAG] : null;
  return typeof v === "string" && /^[a-z0-9-]{2,30}$/.test(v) && !v.includes("--") && !v.startsWith("-") && !v.endsWith("-") ? v : null;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
/** The account as the statement names it: the first 16 hex of its id's sha256 (whoever knows the id can check it) */
export const accountHash = async (account: string): Promise<string> => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(account))).slice(0, 16);

/** Monthly amount of one subscription item (smallest unit), or null when it can't be known (tiered, metered) */
function itemMonthly(item: any): { amount: number; perMonth: number } | null {
  const price = objOr(item?.price);
  const rec = objOr(price?.recurring);
  if (!price || !rec || !Number.isInteger(price.unit_amount)) return null;
  if (rec.usage_type === "metered") return null;
  const count = Number.isInteger(rec.interval_count) && rec.interval_count > 0 ? rec.interval_count : 1;
  const perMonth = { day: 365 / 12, week: 52 / 12, month: 1, year: 1 / 12 }[String(rec.interval) as "day"];
  if (!perMonth) return null;
  const qty = Number.isInteger(item.quantity) ? item.quantity : 1;
  return { amount: price.unit_amount * qty, perMonth: perMonth / count };
}

/** The statement: read with `get` (Stripe as the platform), nothing written */
export async function computeRevenue(o: { slug: string; sources: RevenueSource[]; get: StripeGet; nowMs: number }): Promise<RevenueStatement> {
  const { months, start } = revenueWindow(o.nowMs);
  const nowSec = Math.floor(o.nowMs / 1000);
  const current = months[months.length - 1];
  const hashes = await Promise.all(o.sources.map((s) => accountHash(s.account)));
  const base = {
    type: REVENUE_STATEMENT_TYPE,
    company: o.slug,
    period: { from: months[0], to: current },
    counted: COUNTED,
    privacy: PRIVACY_RULE,
    computedAt: new Date(o.nowMs).toISOString(),
    source: hashes.length ? hashes.map((h) => `stripe connected account ${h}`).join("; ") : "none: no live Stripe account yet"
  } as const;
  if (!o.sources.length) {
    return { ...base, currency: null, months: months.map((m) => ({ month: m, ...(m === current ? { partial: true as const } : {}), revenue: { exact: true, amount: 0, text: "0" }, customers: 0, apps: [], other: null })), mrr: null, notCounted: { otherCurrency: 0 } };
  }
  // The default currency: the company's own account's (the first source)
  const acct = await o.get(`/v1/accounts/${o.sources[0].account}`, {});
  const currency = String(acct?.default_currency || "").toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) throw new Error("the Stripe account has no default currency");

  type Sale = { month: string; value: number; customer: string; app: string | null };
  const sales: Sale[] = [];
  let otherCurrency = 0;
  let mrrTotal = 0;
  const subscribers = new Set<string>();
  let anySub = false;

  for (const src of o.sources) {
    const its = src.its || (() => true);
    const charges = (await listAll(o.get, "/v1/charges", { created: { gte: start }, expand: ["data.balance_transaction"] }, src.account, REVENUE_LIMITS.chargePages)).filter(
      (ch) =>
        ch?.object === "charge" &&
        typeof ch.id === "string" &&
        (ch.paid === true || ch.status === "succeeded") &&
        ch.livemode !== false &&
        int(ch.amount_captured) > 0 &&
        Number(ch.created) >= start &&
        its(ch)
    );
    // Disputes lost, per payment (only read when one was disputed)
    const lost = new Map<string, number>();
    if (charges.some((ch) => ch.disputed)) {
      for (const d of await listAll(o.get, "/v1/disputes", { created: { gte: start } }, src.account, REVENUE_LIMITS.disputePages)) {
        const ch = idOf(d?.charge);
        if (d?.status === "lost" && ch) lost.set(ch, (lost.get(ch) || 0) + int(d.amount));
      }
    }
    // Subscriptions' and invoices' payments: their app from the invoice
    // (the subscription's metadata at the time, or the invoice's own)
    const appOfPayment = new Map<string, string>();
    if (charges.some((ch) => !appTagOf(ch.metadata) && (ch.payment_intent || ch.id))) {
      const invoices = await listAll(o.get, "/v1/invoices", { status: "paid", created: { gte: start - 35 * 86400 }, expand: ["data.payments"] }, src.account, REVENUE_LIMITS.invoicePages);
      for (const inv of invoices) {
        const app = appTagOf(inv?.parent?.subscription_details?.metadata) || appTagOf(inv?.metadata);
        if (!app) continue;
        for (const p of objOr(inv.payments)?.data || []) {
          const pay = objOr(p?.payment);
          for (const id of [idOf(pay?.payment_intent), idOf(pay?.charge)]) if (id) appOfPayment.set(id, app);
        }
      }
    }
    for (const ch of charges) {
      const captured = int(ch.amount_captured);
      const net = Math.max(0, captured - Math.min(captured, int(ch.amount_refunded) + (lost.get(ch.id) || 0)));
      const bt = objOr(ch.balance_transaction);
      let value: number;
      if (bt && String(bt.currency || "").toLowerCase() === currency && Number.isInteger(bt.amount)) value = Math.round((bt.amount * net) / captured);
      else if (!bt && String(ch.currency || "").toLowerCase() === currency) value = net;
      else {
        otherCurrency++;
        continue;
      }
      const who = idOf(ch.customer) || (typeof ch.billing_details?.email === "string" && ch.billing_details.email.trim() ? "e:" + ch.billing_details.email.trim().toLowerCase() : "c:" + ch.id);
      const app = appTagOf(ch.metadata) || appOfPayment.get(idOf(ch.payment_intent) || "") || appOfPayment.get(ch.id) || null;
      sales.push({ month: monthOf(Number(ch.created)), value, customer: `${src.account}:${who}`, app });
    }
    // MRR: active subscriptions in the default currency
    const subs = (await listAll(o.get, "/v1/subscriptions", { status: "active", expand: ["data.discounts"] }, src.account, REVENUE_LIMITS.subscriptionPages)).filter((s) => s?.object === "subscription" && s.status === "active" && its(s));
    for (const s of subs) {
      const items: any[] = objOr(s.items)?.data || [];
      const parts = items.map(itemMonthly);
      const cur = String(s.currency || objOr(items[0]?.price)?.currency || "").toLowerCase();
      if (cur !== currency || !parts.length || parts.some((p) => !p)) {
        if (cur !== currency) otherCurrency++;
        continue;
      }
      let monthly = parts.reduce((n, p) => n + p!.amount * p!.perMonth, 0);
      const perMonth = parts[0]!.perMonth;
      for (const d of Array.isArray(s.discounts) ? s.discounts : []) {
        const disc = objOr(d);
        if (!disc || (Number.isInteger(disc.end) && disc.end <= nowSec)) continue;
        const coupon = objOr(disc.coupon) || objOr(disc.source?.coupon);
        if (!coupon) continue;
        if (typeof coupon.percent_off === "number") monthly *= 1 - Math.min(100, Math.max(0, coupon.percent_off)) / 100;
        else if (Number.isInteger(coupon.amount_off) && String(coupon.currency || "").toLowerCase() === currency) monthly -= coupon.amount_off * perMonth;
      }
      anySub = true;
      mrrTotal += Math.max(0, monthly);
      subscribers.add(`${src.account}:${idOf(s.customer) || s.id}`);
    }
  }

  const shownMonths: RevenueMonth[] = months.map((month) => {
    const these = sales.filter((s) => s.month === month);
    const kept = these.filter((s) => s.value > 0);
    const people = new Set(kept.map((s) => s.customer));
    const total = these.reduce((n, s) => n + s.value, 0);
    const few = people.size > 0 && people.size < MIN_CUSTOMERS;
    // Its parts: each app, then the rest
    const parts = new Map<string | null, { value: number; people: Set<string> }>();
    for (const s of these) {
      const p = parts.get(s.app) || { value: 0, people: new Set<string>() };
      p.value += s.value;
      if (s.value > 0) p.people.add(s.customer);
      parts.set(s.app, p);
    }
    const apps = [...parts.keys()].filter((a): a is string => !!a).sort();
    // Any part with fewer than 5 (but some): every part of the month a range
    const partsRanged = few || [...parts.values()].some((p) => p.people.size > 0 && p.people.size < MIN_CUSTOMERS);
    const show = (v: number, ranged: boolean) => (ranged ? rangeOf(v, currency) : exactOf(v, currency));
    const rest = parts.get(null);
    return {
      month,
      ...(month === current ? { partial: true as const } : {}),
      revenue: show(total, few),
      customers: few ? FEWER : people.size,
      // An app's parts only when the month has one (else it is all "other")
      apps: apps.length ? apps.map((app) => ({ app, revenue: show(parts.get(app)!.value, partsRanged) })) : [],
      other: apps.length && rest ? show(rest.value, partsRanged) : null
    };
  });
  const fewSubs = subscribers.size < MIN_CUSTOMERS;
  return {
    ...base,
    currency,
    months: shownMonths,
    mrr: anySub ? { revenue: fewSubs ? rangeOf(mrrTotal, currency) : exactOf(mrrTotal, currency), subscriptions: fewSubs ? FEWER : subscribers.size } : null,
    notCounted: { otherCurrency }
  };
}

/** The signer for this server. TODO(wire after #867): Verified Source adds
 *  ATTEST_KEY and its helper (app-source.ts attestKey); then this returns
 *  { sign: (s) => envelope signed with that key, key: https://<site>/.well-known/firmkit-attest }.
 *  Until then nothing is signed and the page and JSON say signed: false. */
export async function revenueSigner(_env: unknown, _site: string): Promise<RevenueSigner | null> {
  return null;
}

/** The statement and its envelope (null: not signed) */
export async function signedSnapshot(statement: RevenueStatement, signer: RevenueSigner | null): Promise<RevenueSnapshot> {
  return { statement, envelope: signer ? await signer.sign(statement) : null };
}
