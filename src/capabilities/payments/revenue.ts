// Public revenue (research/verified-revenue.md): what a company sold, read
// by the platform from the company's own live Stripe account, never typed
// in. The owner's switch is platform/revenue-public.ts; the public page and
// JSON are platform/pages/revenue-page.ts.
//
//   daily cron, or the switch turned on (revenue-public.ts)
//        │
//        ▼  the company's object (company-do.ts revenueRefresh: its region, one at a time)
//   refreshRevenue: its live account (and its own payments on the founder's
//   account it sold through: stripe-owner.ts sharedChargesOf)
//        │  GET /v1/accounts/<id>   the default currency
//        │  GET /v1/charges         12 months and this one, with their balance transaction
//        │  GET /v1/disputes        only when a payment was disputed
//        │  GET /v1/invoices        paid, only when a payment has no app tag: subscriptions' app (firmkit_app)
//        │  GET /v1/subscriptions   active, with their discounts: MRR
//        │  GET /v1/coupons/<id>    each discount's coupon (Stripe gives its id)
//        ▼
//   computeRevenue: totals as published (rounded, ranges, buckets), per
//   app, MRR; the in-toto statement (predicate revenue/v1), signed in a
//   DSSE envelope with App Provenance's key (PROVENANCE_KEY, keys at
//   /.well-known/provenance-keys.json; revenueSigner)
//
// What is counted, per month of the payment: payments that went through,
// minus what was refunded and disputes lost on them, valued at their
// balance transaction in the account's default currency (Stripe's own
// conversion); a payment that settled in another currency isn't counted.
//
// Privacy (PRIVACY_RULE, the owner's confirm text and /privacy say the
// same): totals only, rounded; single payments or customers are made hard
// to work out, also by comparing one day's numbers with the next (someone
// who buys in the same month can still narrow it down):
// - a month is published 10 days after it ends (late SEPA, ACH and Bacs
//   payments, late captures) and then frozen in the company's object
//   (RevenueFrozen): never computed again, so a later refund or dispute
//   doesn't show; until then (the current month, an unsettled one) a range.
//   Refunds and lost disputes after that are added up per month (open
//   disputes read again each run; won ones never count): past 10% of the
//   published value the month becomes a range marked "revised";
// - months that closed before the switch went on again (or before another
//   default currency) are ranges: never exact after the fact;
// - MRR once a month, taken at the first run of the month and frozen; only
//   subscriptions that paid an invoice (kept, not refunded) and were active
//   14 days before; taken again in the same month (off and on, another
//   currency) it is a range until the 1st;
// - an open month (current, settling) lists no per-app parts;
// - every amount rounded to 2 significant figures, every count a band;
// - exact only when 5 or more people make it up, the largest holds at most
//   20% and the top two at most 35% (dominance); else a range: a month,
//   an app's part (then every part of that month), MRR.
//
// In the second part (late-part.ts): a visit never loads this.
import { KEYS_PATH, signStatement, signingKey } from "../hosting/app-provenance";
import { decimalsOf, moneyText } from "./money";
import { APP_TAG } from "./stripe-owner";

/** App Provenance's predicate type for a company's revenue (https://github.com/janwilmake/app-provenance) */
export const REVENUE_PREDICATE_TYPE = "https://github.com/janwilmake/app-provenance/revenue/v1";
export const IN_TOTO_STATEMENT = "https://in-toto.io/Statement/v1";
export const IN_TOTO_PAYLOAD = "application/vnd.in-toto+json";
/** Under this many paying customers a month (or subscribers for MRR) shows a range */
export const MIN_CUSTOMERS = 5;
export const FEWER = "fewer than 5" as const;
/** Finished months published; the current one comes on top, as a range */
export const REVENUE_MONTHS = 12;
/** A month is closed (published, then frozen) this many days after it ends */
export const SETTLE_DAYS = 10;
/** Dominance: a range when the largest person holds more than this share, or the top two more than the next */
export const DOMINANT_ONE = 0.2;
export const DOMINANT_TWO = 0.35;
/** A frozen month whose later refunds and lost disputes pass this share of its published value: a range, "revised" */
export const REVISED_SHARE = 0.1;
/** A dispute's statuses after which it no longer changes */
const DISPUTE_ENDED = new Set(["won", "lost", "warning_closed", "prevented"]);
/** MRR counts a subscription only when it was active this many days before the day MRR is taken */
export const MRR_MIN_AGE_DAYS = 14;
/** The metadata key the platform sets on what an app makes through the
 *  Stripe API (stripe-proxy.ts); also the agreed field for any other
 *  platform path that charges for an app (Open Access top-ups) */
export { APP_TAG };
/** The range bounds, in the currency's whole units */
export const RANGE_BOUNDS = [100, 500, 1000] as const;
/** Pages of 100 read per list and account. More payments or subscriptions:
 *  the snapshot fails (the old one stays). Invoices only name the app: past
 *  their limit the rest counts as "other". */
export const REVENUE_LIMITS = { chargePages: 50, invoicePages: 50, subscriptionPages: 20, disputePages: 10, refundPages: 20, coupons: 50, paidChecks: 200 };

export const COUNTED =
  "Payments made in each month that went through, minus what was refunded and disputes lost on them by the day the month was closed, valued at their balance transaction in the Stripe account's default currency (Stripe's own conversion). Payments that settled in another currency are not counted. Paying customers: the people with a payment kept in that month, one per Stripe customer, billing email or card. MRR: active subscriptions on the day it was taken that paid an invoice (not refunded in full) and were active 14 days before, including those set to cancel at the end of their period, after their discounts; past-due, unpaid, trialing, paused and newer subscriptions are not counted, nor prices that are tiered, metered or in fractions of a cent.";
export const PRIVACY_RULE = `Totals only, rounded; single payments or customers are made hard to work out, though someone who buys in the same month can narrow it down. A month is shown ${SETTLE_DAYS} days after it ends and then not changed (later refunds not shown, unless they pass 10% of it: then a range, revised); the current month as a range; months that closed before it was last turned on as ranges. MRR once a month, as on the 1st. Amounts rounded to 2 significant figures; counts in bands (5–9, 10–19, 20–49, 50–99, 100–199, then rounded). A range wherever fewer than ${MIN_CUSTOMERS} paying customers make it up, or one of them more than 20% of it, or two more than 35%: a month, its MRR, or an app's part (then every part of that month).`;

/** An amount as published: rounded to 2 significant figures (in the
 *  currency's smallest unit, like Stripe), or a range */
export type Shown = { kind: "rounded"; amount: number; text: string } | { kind: "range"; min: number; max: number | null; text: string };

export interface RevenueMonth {
  /** YYYY-MM (UTC) */
  month: string;
  /** closed: published and frozen (asOf: the day); settling: ended less than
   *  10 days ago, a range; current: so far, a range */
  state: "closed" | "settling" | "current";
  /** closed: the day it was closed (YYYY-MM-DD); later refunds not shown */
  asOf?: string;
  /** closed, then refunds and disputes passed 10% of it: shown as a range since */
  revised?: true;
  revenue: Shown;
  /** A band: "0", "fewer than 5", "5–9", ..., "100–199", then rounded ("1,200") */
  customers: string;
  /** Sold through each app (its firmkit_app tag), A to Z; only apps with sales that month */
  apps: { app: string; revenue: Shown }[];
  /** The rest (made by the AI, by hand, before the tag, or by an app outside the platform's API); null: none */
  other: Shown | null;
}

/** The numbers: App Provenance's revenue/v1 predicate, without its operator */
export interface RevenueStatement {
  /** The company's slug when it was computed */
  company: string;
  /** The finished months published, and the current one */
  period: { from: string; to: string; current: string };
  /** ISO code, lower case (Stripe's); null: no live Stripe account yet */
  currency: string | null;
  months: RevenueMonth[];
  /** Monthly recurring revenue of active subscriptions on asOf (the first run of the month, frozen for the month); null: none */
  mrr: { asOf: string; revenue: Shown; subscriptions: string } | null;
  counted: string;
  privacy: string;
  /** Left out, as bands: payments in closed months that settled in another
   *  currency; subscriptions not in MRR (prices, currency, a coupon) and
   *  paused ones (pause_collection), as of MRR's day */
  notCounted: { otherCurrencyPayments: string; subscriptionsNotInMrr: string; pausedSubscriptions: string };
  computedAt: string;
}

/** The in-toto Statement v1 that is signed: its subject is the public page */
export interface RevenueInToto {
  _type: typeof IN_TOTO_STATEMENT;
  subject: { name: string; digest: { sha256: string } }[];
  predicateType: typeof REVENUE_PREDICATE_TYPE;
  predicate: RevenueStatement & { operator: string };
}

/** A DSSE envelope (as App Provenance's, #867): payload is the statement's
 *  bytes (base64), each sig Ed25519 over DSSE's pre-authentication encoding */
export interface DsseEnvelope {
  payloadType: typeof IN_TOTO_PAYLOAD;
  payload: string;
  signatures: { keyid: string; sig: string }[];
}

/** Signs a statement: App Provenance's key and helper (revenueSigner) */
export interface RevenueSigner {
  /** The operator's keys: https://<site>/.well-known/provenance-keys.json */
  keys: string;
  sign(statement: RevenueInToto): Promise<DsseEnvelope>;
}

/** The snapshot the company's object keeps and the page reads */
export interface RevenueSnapshot {
  statement: RevenueStatement;
  intoto: RevenueInToto;
  envelope: DsseEnvelope | null;
  /** Where the envelope's key is (null: not signed) */
  keys: string | null;
}

/** What the company's object keeps between runs: each closed month as it
 *  was published, never computed again, and the month's MRR. Another
 *  default currency starts it over. */
export interface RevenueFrozen {
  currency: string;
  /** Months that closed before this time (ms) were frozen as ranges: the
   *  switch went on again, or another default currency (never exact after
   *  the fact). 0: from the first time it was on */
  since: number;
  /** Refunds and disputes after a month was frozen are read up to here (unix s) */
  adjustedTo: number;
  /** value, parts (app, "" for other): what was published, exact (never
   *  published as such); later: refunds since (lost disputes: below) */
  months: Record<string, { shown: RevenueMonth; otherCurrency: number; value: number; parts: Record<string, number>; later: number }>;
  /** Disputes on payments of frozen months that were open when the month
   *  froze or opened after: read again each run until they end; only lost
   *  ones count as later (won: taken back out) */
  disputes?: Record<string, { account: string; month: string; amount: number; status: string }>;
  /** Payments of frozen months that weren't counted when the month froze
   *  (pending, as a bank debit can be, or not captured yet), id to month:
   *  their later refunds and disputes don't change a month that never had
   *  them. A pending debit has a balance transaction already (Stripe makes
   *  it when the payment goes to the bank), so its time can't tell */
  uncounted?: Record<string, string>;
  mrr: { month: string; shown: RevenueStatement["mrr"]; notInMrr: number; paused: number } | null;
}

/** A GET of Stripe's API as the platform; `account`: on that connected account */
export type StripeGet = (path: string, params: Record<string, unknown>, account?: string) => Promise<any>;
/** An account to read, and which of its objects are the company's (null: all;
 *  the founder's shared account: only the company's own) */
export interface RevenueSource {
  account: string;
  its: ((o: any) => boolean) | null;
}

// ---------- Months, amounts and counts ----------

/** YYYY-MM of a unix time (UTC) */
export const monthOf = (unix: number): string => new Date(unix * 1000).toISOString().slice(0, 7);

/** When a month is closed: SETTLE_DAYS after it ends (ms) */
export const closesAt = (month: string): number => {
  const [y, m] = month.split("-").map(Number);
  return Date.UTC(y, m, 1) + SETTLE_DAYS * 86400_000;
};
/** The unix time a month starts */
const monthStart = (month: string): number => {
  const [y, m] = month.split("-").map(Number);
  return Date.UTC(y, m - 1, 1) / 1000;
};

/** More than 20% by one, or more than 35% by two (of what is positive) */
export function dominated(perPerson: Iterable<number>): boolean {
  const v = [...perPerson].filter((x) => x > 0).sort((a, b) => b - a);
  const total = v.reduce((t, x) => t + x, 0);
  if (!total) return false;
  return v[0] > total * DOMINANT_ONE || (v.length > 1 && v[0] + v[1] > total * DOMINANT_TWO);
}

/** The finished months published, oldest first, the current month, and the
 *  unix time the first one starts */
export function revenueWindow(nowMs: number): { months: string[]; current: string; start: number } {
  const d = new Date(nowMs);
  const months: string[] = [];
  for (let i = REVENUE_MONTHS; i >= 1; i--) months.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  return { months, current: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString().slice(0, 7), start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - REVENUE_MONTHS, 1) / 1000 };
}

/** A whole amount of the currency, no decimals: "€1,000" */
function whole(units: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: currency.toUpperCase(), minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(units);
  } catch {
    return `${units.toLocaleString("en-US")} ${currency.toUpperCase()}`;
  }
}

/** A number rounded to 2 significant figures */
export function twoFigures(n: number): number {
  if (!Number.isFinite(n) || n === 0) return 0;
  const step = 10 ** (Math.floor(Math.log10(Math.abs(n))) - 1);
  return Number((Math.round(n / step) * step).toPrecision(2));
}

/** An amount as a range: under 100, 100–500, 500–1,000, over 1,000 (whole units) */
export function rangeOf(amount: number, currency: string): Shown {
  const unit = 10 ** decimalsOf(currency);
  const [a, b, c] = RANGE_BOUNDS.map((x) => x * unit);
  const v = Math.max(0, amount);
  if (v < a) return { kind: "range", min: 0, max: a, text: `under ${whole(RANGE_BOUNDS[0], currency)}` };
  if (v < b) return { kind: "range", min: a, max: b, text: `${whole(RANGE_BOUNDS[0], currency)}–${whole(RANGE_BOUNDS[1], currency)}` };
  if (v < c) return { kind: "range", min: b, max: c, text: `${whole(RANGE_BOUNDS[1], currency)}–${whole(RANGE_BOUNDS[2], currency)}` };
  return { kind: "range", min: c, max: null, text: `over ${whole(RANGE_BOUNDS[2], currency)}` };
}

/** An amount rounded to 2 significant figures of the currency's units: €716.00 → €720 */
export function roundedOf(amount: number, currency: string): Shown {
  const unit = 10 ** decimalsOf(currency);
  const units = twoFigures(Math.max(0, amount) / unit);
  const value = Math.round(units * unit);
  return { kind: "rounded", amount: value, text: Number.isInteger(units) ? whole(units, currency) : moneyText(value, currency) };
}

/** A count as published: "0", "fewer than 5", 5–9, 10–19, 20–49, 50–99, 100–199, then 2 significant figures */
export function countText(n: number): string {
  if (n <= 0) return "0";
  if (n < MIN_CUSTOMERS) return FEWER;
  for (const [lo, hi] of [[5, 9], [10, 19], [20, 49], [50, 99], [100, 199]]) if (n <= hi) return `${lo}–${hi}`;
  return twoFigures(n).toLocaleString("en-US");
}

// ---------- Reading Stripe ----------

/** Every page of a list, up to `pages` of 100; `more`: there was more */
async function listUpTo(get: StripeGet, path: string, params: Record<string, unknown>, account: string, pages: number): Promise<{ items: any[]; more: boolean }> {
  const items: any[] = [];
  let after: string | undefined;
  for (let page = 0; page < pages; page++) {
    const list = await get(path, { ...params, limit: 100, ...(after ? { starting_after: after } : {}) }, account);
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    items.push(...data);
    if (!list?.has_more || !data.length) return { items, more: false };
    after = String(data[data.length - 1].id);
  }
  return { items, more: true };
}
/** ... and past the limit an error (nothing half counted) */
async function listAll(get: StripeGet, path: string, params: Record<string, unknown>, account: string, pages: number, what: string): Promise<any[]> {
  const r = await listUpTo(get, path, params, account, pages);
  if (r.more) throw new Error(`More than ${(pages * 100).toLocaleString("en-US")} ${what} in the Stripe account: too many to count here yet.`);
  return r.items;
}

const idOf = (v: any): string | null => (typeof v === "string" ? v : typeof v?.id === "string" ? v.id : null);
const objOr = (v: any) => (v && typeof v === "object" ? v : null);
const int = (v: any) => (Number.isInteger(v) ? (v as number) : 0);
const text = (v: any) => (typeof v === "string" && v.trim() ? v.trim() : null);
/** An app's tag, when it is a valid app name (apps' names: company-host.ts validAppName) */
export function appTagOf(metadata: any): string | null {
  const v = metadata && typeof metadata === "object" ? metadata[APP_TAG] : null;
  return typeof v === "string" && /^[a-z0-9-]{2,30}$/.test(v) && !v.includes("--") && !v.startsWith("-") && !v.endsWith("-") ? v : null;
}

/** Who paid, as keys that name the same person: the Stripe customer, the
 *  billing (or receipt) email, the card's (or account's) fingerprint. None:
 *  [] (all such payments are one person together) */
function personKeys(ch: any, account: string): string[] {
  const keys: string[] = [];
  const cus = idOf(ch.customer);
  if (cus) keys.push(`${account} c ${cus}`);
  const email = text(ch.billing_details?.email) || text(ch.receipt_email);
  if (email) keys.push(`e ${email.toLowerCase()}`);
  const pmd = objOr(ch.payment_method_details);
  const fp = text(objOr(pmd?.[String(pmd?.type)])?.fingerprint);
  if (fp) keys.push(`${account} f ${fp}`);
  return keys;
}

/** People from their keys: keys seen together are one person */
class People {
  private up = new Map<string, string>();
  private root(k: string): string {
    let r = k;
    while (this.up.has(r) && this.up.get(r) !== r) r = this.up.get(r)!;
    this.up.set(k, r);
    return r;
  }
  /** One person, by any of these keys (none: the one "nobody known" person) */
  add(keys: string[]): string {
    const all = keys.length ? keys : ["?"];
    for (const k of all) if (!this.up.has(k)) this.up.set(k, k);
    const first = this.root(all[0]);
    for (const k of all.slice(1)) this.up.set(this.root(k), first);
    return all[0];
  }
  of(key: string): string {
    return this.root(key);
  }
}

/** The coupon a discount applies: Stripe gives its id (2026-02-25.clover:
 *  discount.source.coupon), read once per account; null: unknown */
type Coupon = { percent_off?: number | null; amount_off?: number | null; currency?: string | null; applies_to?: { products?: string[] } | null };
async function couponOf(get: StripeGet, account: string, discount: any, cache: Map<string, Promise<Coupon | null>>): Promise<Coupon | null> {
  const d = objOr(discount);
  if (!d) return null;
  const c = d.source?.coupon ?? d.coupon;
  if (objOr(c) && objOr(c).applies_to !== undefined) return c as Coupon;
  const id = idOf(c);
  if (!id || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) return null;
  const key = `${account} ${id}`;
  if (!cache.has(key)) {
    if (cache.size >= REVENUE_LIMITS.coupons) return null;
    cache.set(key, get(`/v1/coupons/${id}`, { expand: ["applies_to"] }, account).then((x) => (x?.object === "coupon" ? (x as Coupon) : null), () => null));
  }
  return cache.get(key)!;
}

/** One subscription's monthly amount after its discounts, in the default
 *  currency's smallest unit; null: not counted in MRR (tiered, metered or
 *  decimal prices, another currency, a discount that can't be read) */
async function subscriptionMonthly(s: any, currency: string, nowSec: number, get: StripeGet, account: string, coupons: Map<string, Promise<Coupon | null>>): Promise<number | null> {
  const items: any[] = objOr(s.items)?.data || [];
  if (!items.length || String(s.currency || "").toLowerCase() !== currency) return null;
  const lines: { amount: number; product: string | null; discounts: any[] }[] = [];
  let perMonth = 0;
  for (const item of items) {
    const price = objOr(item?.price);
    const rec = objOr(price?.recurring);
    if (!price || !rec || rec.usage_type === "metered" || price.billing_scheme === "tiered" || !Number.isInteger(price.unit_amount)) return null;
    if (String(price.currency || currency).toLowerCase() !== currency) return null;
    const count = Number.isInteger(rec.interval_count) && rec.interval_count > 0 ? rec.interval_count : 1;
    const per = { day: 365 / 12, week: 52 / 12, month: 1, year: 1 / 12 }[String(rec.interval) as "day"];
    if (!per) return null;
    perMonth = per / count;
    const qty = Number.isInteger(item.quantity) ? item.quantity : 1;
    lines.push({ amount: price.unit_amount * qty * perMonth, product: idOf(price.product), discounts: Array.isArray(item.discounts) ? item.discounts : [] });
  }
  const live = (d: any) => !(Number.isInteger(objOr(d)?.end) && objOr(d).end <= nowSec);
  const applies = (c: Coupon, l: (typeof lines)[number]) => !c.applies_to?.products?.length || (!!l.product && c.applies_to.products.includes(l.product));
  // Item-level discounts first, on their own line
  for (const l of lines) {
    for (const d of l.discounts.filter(live)) {
      const c = await couponOf(get, account, d, coupons);
      if (!c) return null;
      if (typeof c.percent_off === "number") l.amount *= 1 - Math.min(100, Math.max(0, c.percent_off)) / 100;
      else if (Number.isInteger(c.amount_off) && String(c.currency || "").toLowerCase() === currency) l.amount = Math.max(0, l.amount - c.amount_off! * perMonth);
      else return null;
    }
  }
  // Then the subscription's, on the lines they apply to
  for (const d of (Array.isArray(s.discounts) ? s.discounts : []).filter(live)) {
    const c = await couponOf(get, account, d, coupons);
    if (!c) return null;
    const on = lines.filter((l) => applies(c, l));
    if (typeof c.percent_off === "number") for (const l of on) l.amount *= 1 - Math.min(100, Math.max(0, c.percent_off)) / 100;
    else if (Number.isInteger(c.amount_off) && String(c.currency || "").toLowerCase() === currency) {
      let off = c.amount_off! * perMonth;
      for (const l of on) {
        const take = Math.min(l.amount, off);
        l.amount -= take;
        off -= take;
      }
    } else return null;
  }
  return lines.reduce((n, l) => n + Math.max(0, l.amount), 0);
}

/** The statement: read with `get` (Stripe as the platform), nothing
 *  written. `frozen`: what the company's object kept (closed months, the
 *  month's MRR), used as it is; the answer has it with what closed now. */
export async function computeRevenue(o: {
  slug: string;
  sources: RevenueSource[];
  get: StripeGet;
  nowMs: number;
  frozen?: RevenueFrozen | null;
  since?: number;
  /** The month MRR was last taken in (kept by the object across a clear):
   *  the current one with nothing frozen means it was shown this month, so
   *  taken again it is a range until the 1st */
  mrrMonth?: string | null;
}): Promise<{ statement: RevenueStatement; frozen: RevenueFrozen | null }> {
  const { months, current } = revenueWindow(o.nowMs);
  const nowSec = Math.floor(o.nowMs / 1000);
  const today = new Date(o.nowMs).toISOString().slice(0, 10);
  const base = {
    company: o.slug,
    period: { from: months[0], to: months[months.length - 1], current },
    counted: COUNTED,
    privacy: PRIVACY_RULE,
    computedAt: new Date(o.nowMs).toISOString()
  };
  const stateOf = (m: string): RevenueMonth["state"] => (m === current ? "current" : o.nowMs >= closesAt(m) ? "closed" : "settling");
  if (!o.sources.length) {
    const none = (month: string): RevenueMonth => ({ month, state: stateOf(month), revenue: { kind: "rounded", amount: 0, text: "0" }, customers: stateOf(month) === "closed" ? "0" : FEWER, apps: [], other: null });
    return { statement: { ...base, currency: null, months: [...months, current].map(none), mrr: null, notCounted: { otherCurrencyPayments: "0", subscriptionsNotInMrr: "0", pausedSubscriptions: "0" } }, frozen: null };
  }
  // The default currency: the company's own account's (the first source)
  const acct = await o.get(`/v1/accounts/${o.sources[0].account}`, {});
  const currency = String(acct?.default_currency || "").toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) throw new Error("The Stripe account has no default currency yet.");
  // What was frozen, in this currency and window. Another currency: over
  // again, and months that closed before now only as ranges (as after the
  // switch went on again: o.since)
  const kept = o.frozen && o.frozen.currency === currency ? o.frozen : null;
  const since = kept ? (kept.since ?? 0) : o.frozen ? o.nowMs : (o.since ?? 0);
  const frozen: RevenueFrozen = { currency, since, adjustedTo: kept?.adjustedTo ?? nowSec, months: {}, mrr: kept?.mrr ?? null, disputes: {} };
  for (const m of months) if (kept?.months[m]) frozen.months[m] = { ...kept.months[m], parts: { ...kept.months[m].parts }, later: kept.months[m].later ?? 0 };
  for (const [id, d] of Object.entries(kept?.disputes ?? {})) if (frozen.months[d.month]) frozen.disputes![id] = { ...d };
  frozen.uncounted = {};
  for (const [id, m] of Object.entries(kept?.uncounted ?? {})) if (frozen.months[m]) frozen.uncounted[id] = m;
  // MRR shown this month already (then turned off and on, or another
  // currency): taken again, it would tell this month's change; a range
  const mrrRanged = !frozen.mrr && (o.mrrMonth === current || o.frozen?.mrr?.month === current);
  const frozenBefore = new Set(Object.keys(frozen.months));
  const monthOfFrozen = (created: unknown) => {
    const m = monthOf(Number(created));
    return frozenBefore.has(m) ? m : null;
  };
  // Read only from the first month that isn't frozen (at least the current one)
  const open = [...months.filter((m) => !frozen.months[m]), current];
  const start = monthStart(open[0]);
  const needMrr = frozen.mrr?.month !== current;

  type Sale = { month: string; value: number; person: string; app: string | null };
  const sales: Sale[] = [];
  const people = new People();
  const otherCurrency = new Map<string, number>();
  let notInMrr = 0;
  let paused = 0;
  let paidChecks = 0;
  const openDisputes: { id: string; account: string; month: string; amount: number; status: string }[] = [];
  /** Payments not counted now that could still be (pending, not captured) */
  const notCounted: { id: string; month: string }[] = [];
  const perSubscriber = new Map<string, number>();
  const coupons = new Map<string, Promise<Coupon | null>>();
  // MRR counts what had been running and paying for 14 days by its day
  const mrrCutoff = nowSec - MRR_MIN_AGE_DAYS * 86400;
  /** A charge that went through and isn't refunded in full or disputed */
  const keptCharge = (ch: any) => !!ch && (ch.paid === true || ch.status === "succeeded") && !ch.refunded && !ch.disputed && int(ch.amount_captured) > int(ch.amount_refunded);
  /** A paid invoice of more than 0 whose payment is kept (not refunded in
   *  full): its payments (expanded, else read), each one's charge read */
  const invoiceKept = async (inv: any, account: string): Promise<boolean> => {
    if (inv?.status !== "paid" || !(int(inv.amount_paid) > 0)) return false;
    let pays = objOr(inv.payments)?.data;
    if (!Array.isArray(pays)) {
      if (++paidChecks > REVENUE_LIMITS.paidChecks) return false;
      pays = objOr((await o.get(`/v1/invoices/${inv.id}`, { expand: ["payments"] }, account).catch(() => null))?.payments)?.data || [];
    }
    for (const p of pays) {
      const pay = objOr(p?.payment);
      if (++paidChecks > REVENUE_LIMITS.paidChecks) return false;
      const ch =
        pay?.type === "charge" && idOf(pay.charge)
          ? await o.get(`/v1/charges/${idOf(pay.charge)}`, {}, account).catch(() => null)
          : pay?.type === "payment_intent" && idOf(pay.payment_intent)
            ? objOr((await o.get(`/v1/payment_intents/${idOf(pay.payment_intent)}`, { expand: ["latest_charge"] }, account).catch(() => null))?.latest_charge)
            : null;
      if (keptCharge(ch)) return true;
    }
    return false;
  };
  /** Paid an invoice of more than 0 and kept it: its latest, else one of its last 3 paid */
  const paidOnce = async (s: any, account: string): Promise<boolean> => {
    const last = objOr(s.latest_invoice);
    if (last && (await invoiceKept(last, account))) return true;
    if (++paidChecks > REVENUE_LIMITS.paidChecks) return false;
    const r = await o.get("/v1/invoices", { subscription: s.id, status: "paid", limit: 3, expand: ["data.payments"] }, account).catch(() => null);
    for (const inv of r?.data || []) if (inv?.id !== last?.id && (await invoiceKept(inv, account))) return true;
    return false;
  };

  for (const src of o.sources) {
    const its = src.its || (() => true);
    const listed = await listAll(o.get, "/v1/charges", { created: { gte: start }, expand: ["data.balance_transaction"] }, src.account, REVENUE_LIMITS.chargePages, "payments in 12 months");
    const charges = listed.filter(
      (ch) =>
        ch?.object === "charge" &&
        typeof ch.id === "string" &&
        (ch.paid === true || ch.status === "succeeded") &&
        ch.livemode !== false &&
        int(ch.amount_captured) > 0 &&
        Number(ch.created) >= start &&
        its(ch)
    );
    const counted = new Set(charges.map((ch) => ch.id));
    for (const ch of listed)
      if (ch?.object === "charge" && typeof ch.id === "string" && !counted.has(ch.id) && ch.status !== "failed" && ch.livemode !== false && Number(ch.created) >= start && its(ch))
        notCounted.push({ id: ch.id, month: monthOf(Number(ch.created)) });
    // Disputes lost, per payment (only read when one was disputed); open
    // ones are followed once their month is frozen
    const lost = new Map<string, number>();
    if (charges.some((ch) => ch.disputed)) {
      const created = new Map(charges.map((ch) => [ch.id, ch.created]));
      for (const d of await listAll(o.get, "/v1/disputes", { created: { gte: start } }, src.account, REVENUE_LIMITS.disputePages, "disputes")) {
        const ch = idOf(d?.charge);
        if (d?.status === "lost" && ch) lost.set(ch, (lost.get(ch) || 0) + int(d.amount));
        else if (ch && created.has(ch) && !DISPUTE_ENDED.has(String(d?.status)) && typeof d.id === "string")
          openDisputes.push({ id: d.id, account: src.account, month: monthOf(Number(created.get(ch))), amount: String(d.currency || "").toLowerCase() === currency ? int(d.amount) : 0, status: String(d.status) });
      }
    }
    // Payments without the tag that an invoice may have made (they have a
    // payment intent): their app from the invoice (the subscription's
    // metadata at the time, or the invoice's own). Past the limit the rest
    // counts as other: the app split is best effort, the totals are not
    const appOfPayment = new Map<string, string>();
    if (charges.some((ch) => !appTagOf(ch.metadata) && idOf(ch.payment_intent))) {
      const { items } = await listUpTo(o.get, "/v1/invoices", { status: "paid", created: { gte: start - 35 * 86400 }, expand: ["data.payments"] }, src.account, REVENUE_LIMITS.invoicePages);
      for (const inv of items) {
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
      const month = monthOf(Number(ch.created));
      let value: number;
      if (bt && String(bt.currency || "").toLowerCase() === currency && Number.isInteger(bt.amount)) value = Math.round((bt.amount * net) / captured);
      else if (!bt && String(ch.currency || "").toLowerCase() === currency) value = net;
      else {
        otherCurrency.set(month, (otherCurrency.get(month) || 0) + 1);
        continue;
      }
      const app = appTagOf(ch.metadata) || appOfPayment.get(idOf(ch.payment_intent) || "") || appOfPayment.get(ch.id) || null;
      sales.push({ month, value, person: people.add(personKeys(ch, src.account)), app });
    }
    // Refunds and disputes since the last run on payments of months frozen
    // before it: added up per month (past 10% of it: a range, revised)
    // Disputes followed: read again until they end
    for (const [id, d] of Object.entries(frozen.disputes!)) {
      if (d.account !== src.account || DISPUTE_ENDED.has(d.status)) continue;
      const now = await o.get(`/v1/disputes/${id}`, {}, src.account).catch(() => null);
      if (now?.object === "dispute" && typeof now.status === "string") d.status = now.status;
    }
    if (frozenBefore.size && frozen.adjustedTo < nowSec) {
      const window = { gte: frozen.adjustedTo, lt: nowSec };
      // Never on a payment the month didn't count when it froze
      const counts = (ch: any) => !!ch && typeof ch === "object" && its(ch) && !frozen.uncounted![ch.id];
      const later = (ch: any, amount: number) => {
        const m = counts(ch) ? monthOfFrozen(ch.created) : null;
        if (m && amount > 0) frozen.months[m].later += amount;
      };
      for (const r of await listAll(o.get, "/v1/refunds", { created: window, expand: ["data.charge", "data.balance_transaction"] }, src.account, REVENUE_LIMITS.refundPages, "refunds")) {
        if (r?.object !== "refund" || r.status === "failed" || r.status === "canceled") continue;
        const bt = objOr(r.balance_transaction);
        const amount = bt && String(bt.currency || "").toLowerCase() === currency ? Math.abs(int(bt.amount)) : String(r.currency || "").toLowerCase() === currency ? int(r.amount) : 0;
        later(objOr(r.charge), amount);
      }
      // New disputes: followed; only a lost one counts (won: never)
      for (const d of await listAll(o.get, "/v1/disputes", { created: window, expand: ["data.charge"] }, src.account, REVENUE_LIMITS.disputePages, "disputes")) {
        const ch = objOr(d?.charge);
        const m = d?.object === "dispute" && typeof d.id === "string" && counts(ch) ? monthOfFrozen(ch.created) : null;
        if (m) frozen.disputes![d.id] = { account: src.account, month: m, amount: String(d.currency || "").toLowerCase() === currency ? int(d.amount) : 0, status: String(d.status) };
      }
    }
    // MRR, once a month: active subscriptions in the default currency, after
    // discounts (the subscription's and each item's; Stripe gives coupons by
    // id); only those that paid an invoice and were active 14 days before
    if (!needMrr) continue;
    const subs = (
      await listAll(o.get, "/v1/subscriptions", { status: "active", expand: ["data.discounts", "data.items.data.discounts", "data.latest_invoice.payments"] }, src.account, REVENUE_LIMITS.subscriptionPages, "active subscriptions")
    ).filter((s) => s?.object === "subscription" && s.status === "active" && its(s));
    for (const s of subs) {
      if (s.pause_collection) {
        paused++;
        continue;
      }
      if (!(Number(s.start_date || s.created) <= mrrCutoff && (!s.trial_end || Number(s.trial_end) <= mrrCutoff) && (await paidOnce(s, src.account)))) {
        notInMrr++;
        continue;
      }
      const monthly = await subscriptionMonthly(s, currency, nowSec, o.get, src.account, coupons);
      if (monthly === null) {
        notInMrr++;
        continue;
      }
      const who = `${src.account} ${idOf(s.customer) || s.id}`;
      perSubscriber.set(who, (perSubscriber.get(who) || 0) + monthly);
    }
  }

  const show = (v: number, ranged: boolean) => (ranged ? rangeOf(v, currency) : roundedOf(v, currency));
  const byPerson = (list: Sale[]) => {
    const m = new Map<string, number>();
    for (const s of list) m.set(people.of(s.person), (m.get(people.of(s.person)) || 0) + s.value);
    return m;
  };
  /** A range: fewer than 5 people with something kept, or one or two of them too much of it (dominated) */
  const thin = (list: Sale[]) => {
    const per = byPerson(list);
    const n = [...per.values()].filter((v) => v > 0).length;
    return (n > 0 && n < MIN_CUSTOMERS) || dominated(per.values());
  };
  const monthOut = (month: string, state: RevenueMonth["state"], forceRange = false) => {
    const these = sales.filter((s) => s.month === month);
    const n = [...byPerson(these).values()].filter((v) => v > 0).length;
    const total = these.reduce((t, s) => t + s.value, 0);
    const ranged = forceRange || state !== "closed" || thin(these);
    // Its parts: each app, then the rest; one part a range: every part
    const parts = new Map<string | null, Sale[]>();
    for (const s of these) parts.set(s.app, [...(parts.get(s.app) || []), s]);
    const apps = [...parts.keys()].filter((a): a is string => !!a).sort();
    const partsRanged = ranged || [...parts.values()].some(thin);
    const sum = (list: Sale[]) => list.reduce((t, s) => t + s.value, 0);
    const rest = parts.get(null);
    const shown: RevenueMonth = {
      month,
      state,
      ...(state === "closed" ? { asOf: today } : {}),
      revenue: show(total, ranged),
      // An open month: never fewer than 5 told apart from none
      customers: state === "closed" ? countText(n) : n < MIN_CUSTOMERS ? FEWER : countText(n),
      // An app's parts only when the month has one (else it is all "other"),
      // and only once it closed: an open month's list would tell a first sale
      apps: state === "closed" ? apps.map((app) => ({ app, revenue: show(sum(parts.get(app)!), partsRanged) })) : [],
      other: state === "closed" && apps.length && rest ? show(sum(rest), partsRanged) : null
    };
    const exact: Record<string, number> = {};
    for (const [app, list] of parts) exact[app ?? ""] = sum(list);
    return { shown, value: total, parts: exact };
  };
  /** Refunds since a month froze, and its disputes lost since */
  const laterOf = (m: string) => frozen.months[m].later + Object.values(frozen.disputes!).reduce((t, d) => t + (d.month === m && d.status === "lost" ? d.amount : 0), 0);
  /** A frozen month whose later refunds and lost disputes passed 10% of it: ranges, revised */
  const revised = (m: string): RevenueMonth => {
    const f = frozen.months[m];
    const later = laterOf(m);
    if (!(later > f.value * REVISED_SHARE)) return f.shown;
    const r = (v: number) => rangeOf(Math.max(0, v), currency);
    return {
      ...f.shown,
      revised: true,
      revenue: r(f.value - later),
      apps: f.shown.apps.map((a) => ({ app: a.app, revenue: r(f.parts[a.app] ?? 0) })),
      other: f.shown.other ? r(f.parts[""] ?? 0) : null
    };
  };
  const shown = [...months, current].map((m) => {
    if (frozen.months[m]) return revised(m);
    const state = stateOf(m);
    // Closed before the switch went on again (or another currency): a range
    const out = monthOut(m, state, state === "closed" && closesAt(m) < frozen.since);
    if (state === "closed") frozen.months[m] = { shown: out.shown, otherCurrency: otherCurrency.get(m) || 0, value: out.value, parts: out.parts, later: 0 };
    return out.shown;
  });
  frozen.adjustedTo = nowSec;
  // Open disputes of months frozen now: followed from here
  for (const d of openDisputes) if (frozen.months[d.month] && !frozenBefore.has(d.month)) frozen.disputes![d.id] = { account: d.account, month: d.month, amount: d.amount, status: d.status };
  // Payments of months frozen now that they didn't count: kept, so a later
  // refund or dispute of one leaves the month as it was
  for (const c of notCounted) if (frozen.months[c.month] && !frozenBefore.has(c.month)) frozen.uncounted![c.id] = c.month;
  // Ended and not lost, or their month left the window: no longer kept
  for (const [id, d] of Object.entries(frozen.disputes!)) if (!frozen.months[d.month] || (DISPUTE_ENDED.has(d.status) && d.status !== "lost")) delete frozen.disputes![id];
  if (needMrr) {
    const subscribers = perSubscriber.size;
    const total = [...perSubscriber.values()].reduce((t, v) => t + v, 0);
    const ranged = mrrRanged || subscribers < MIN_CUSTOMERS || dominated(perSubscriber.values());
    frozen.mrr = { month: current, shown: subscribers ? { asOf: today, revenue: show(total, ranged), subscriptions: countText(subscribers) } : null, notInMrr, paused };
  }
  const otherClosed = Object.values(frozen.months).reduce((t, m) => t + m.otherCurrency, 0);
  return {
    statement: {
      ...base,
      currency,
      months: shown,
      mrr: frozen.mrr!.shown,
      notCounted: { otherCurrencyPayments: countText(otherClosed), subscriptionsNotInMrr: countText(frozen.mrr!.notInMrr), pausedSubscriptions: countText(frozen.mrr!.paused) }
    },
    frozen
  };
}

// ---------- The statement, signed ----------

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The in-toto statement of the numbers: subject the public page (its
 *  digest: the sha256 of the predicate's JSON as in the payload), predicate
 *  the numbers as published, the period and the time */
export async function revenueInToto(statement: RevenueStatement, o: { page: string; operator: string }): Promise<RevenueInToto> {
  const predicate = { operator: o.operator, ...statement };
  const sha256 = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(predicate))));
  return { _type: IN_TOTO_STATEMENT, subject: [{ name: o.page, digest: { sha256 } }], predicateType: REVENUE_PREDICATE_TYPE, predicate };
}

/** App Provenance's signing helper as revenueSigner uses it
 *  (capabilities/hosting/app-provenance.ts) */
export interface ProvenanceHelper {
  KEYS_PATH: string;
  signingKey(env: any): Promise<object | { error: string }>;
  signStatement(key: any, statement: any): Promise<DsseEnvelope>;
}
const PROVENANCE: ProvenanceHelper = { KEYS_PATH, signingKey, signStatement: signStatement as ProvenanceHelper["signStatement"] };

/** The signer for this server: App Provenance's key (PROVENANCE_KEY, the
 *  same key and JWK Set as its deployment statements) when it is set and
 *  good; else null (not signed, never pretended: the JSON says signed:
 *  false). `o.helper` is for checks only. */
export async function revenueSigner(env: unknown, site: string, o: { helper?: ProvenanceHelper } = {}): Promise<RevenueSigner | null> {
  const helper = o.helper ?? PROVENANCE;
  const key = await helper.signingKey(env).catch(() => null);
  if (!key || "error" in key) return null;
  return { keys: `https://${site}${helper.KEYS_PATH}`, sign: (s) => helper.signStatement(key, s) };
}

/** The statement, its in-toto form and its envelope (null: not signed) */
export async function signedSnapshot(statement: RevenueStatement, o: { page: string; operator: string }, signer: RevenueSigner | null): Promise<RevenueSnapshot> {
  const intoto = await revenueInToto(statement, o);
  return { statement, intoto, envelope: signer ? await signer.sign(intoto) : null, keys: signer ? signer.keys : null };
}
