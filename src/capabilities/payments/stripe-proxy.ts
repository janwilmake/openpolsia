// https://stripe.openpolsia.com/v1/...: Stripe's own API for a company's
// connected account (stripe-connect.ts), with OpenPolsia-issued keys. For
// the stripeRead and stripeWrite tools (stripe-tools.ts, the AI's keys, via "ai") and for
// apps (their fetch, answered in-process by AppGateway, apps.ts), each only with its own
// company's keys. From the internet every call is refused before any key is
// looked at: the only callers are in-process, so public access would only
// serve someone holding a leaked key.
//
// Same as Stripe: methods, paths, form-encoded bodies, query strings,
// Idempotency-Key, and Stripe's JSON answers and errors passed through as
// they are. Auth is "Authorization: Bearer <key>" or Basic auth "<key>:".
// The key decides the company and the mode; this sets Stripe-Account itself
// and pins Stripe-Version (a client's Stripe-Account, Stripe-Version and any
// other header are dropped), and calls Stripe with OpenPolsia's key for that
// mode, which never leaves the Worker.
//
// - An allowlist of methods and paths (ALLOW); anything else is a
//   Stripe-shaped 403 that says why (accounts, transfers, payouts, ...).
// - OpenPolsia's fee comes from the Platform pricing tool, which applies
//   only when a request sets no application fee: application_fee_amount,
//   application_fee_percent and refund_application_fee (at any depth, e.g.
//   payment_intent_data[application_fee_amount]) are STRIPPED, and the
//   request goes on (named in the OpenPolsia-Stripped-Params header). They
//   only decide OpenPolsia's share, so the founder's price and the customer
//   see no difference. A refund of a charge with OpenPolsia's fee always
//   gets refund_application_fee=true (set here after the caller's is
//   stripped, so it can't be turned off): Stripe returns the fee on the
//   refunded part (terms 2b). It is marked metadata[openpolsia_fee]=stripe,
//   which callers can't set, change or remove, so the webhook never
//   returns that part again. Other refunds get it from the webhook
//   (stripe-connect.ts: "OpenPolsia's fee on refunds"). A payment from a
//   bracket month that is over (fee-tiers.ts: settledMonth; none after the
//   flat fee's notice period) gets neither: the
//   webhook marks its month, and the monthly check (stripe-fee-rebates.ts)
//   returns what the refund changes of the month's fee.
//   Money-routing parameters (transfer_data, on_behalf_of, reverse_transfer)
//   are REJECTED (400): dropping them would silently send money somewhere
//   else than the caller asked.
// - Objects of the platform account (OpenPolsia's own customers and their
//   cards) can't be reached: every call carries the company's
//   Stripe-Account, so ids resolve on the connected account, except
//   Stripe's documented Connect cloning, which copies a platform customer's
//   payment method onto a connected account: POST /v1/payment_methods with
//   "customer" or "payment_method" is refused (REFUSED_ON). The other
//   cloning doors, POST /v1/tokens (customer) and POST /v1/sources
//   (original_source), aren't on the allowlist.
// - An Idempotency-Key is sent as "<key id>:<key>", so keys of different
//   callers never meet at Stripe (the answer shows the caller's own).
// - Links into OpenPolsia's own Stripe dashboard (an error's
//   request_log_url, and values starting with its dashboard address) are
//   taken out of answers; the company's own metadata and descriptions are
//   never touched.
// - Live payments: money-moving calls wait for the founder's approval (see
//   Live approval below), and live refunds have a daily cap per company.
// - A company only its owner is in, with no live account of its own, uses
//   the founder's own account in live mode (stripe-owner.ts sharedRoute),
//   with everything here unchanged; its creates there carry
//   metadata[openpolsia_company] (tagCreate), which callers can't set,
//   change or remove, and its first live write starts sharing. The
//   founder's solo companies see each other's objects there: it is all
//   the founder's (the launch skill asks the AI to keep to its own).
// - A light rate limit per key (per minute in memory, per day in D1), and a
//   log line per call per company (D1 stripe_api_log: method, path, status,
//   ms; never bodies, queries or keys).

import type { Env } from "../../platform/types";
import { reserveDailyLimit, reserveDailyAmount } from "../../platform/caps";
import { readCapped } from "../../platform/net-guard";
import { OneAtATime } from "../../platform/one-at-a-time";
import {
  STRIPE_API_HOST,
  STRIPE_API_VERSION,
  LIVE_OFF_KEY,
  LIVE_NOT_SET_UP,
  platformKey,
  resolveKey,
  moneyText,
  chargeHasFee,
  FEE_BY_STRIPE,
  getAccount,
  type StripeMode
} from "./stripe-connect";
import { requestLocalMethods } from "./stripe-local-methods";
import { settledMonth, feeBrackets } from "./fee-tiers";
import { APP_TAG, aloneInObject, beginSharing, metadataPlaces, oldObjectRoute, ownerAccountFor, protectAppTag, protectTag, shareBlocked, sharedOn, sharedRoute, tagCreate } from "./stripe-owner";
import { otherTagIn, salesMovedTo, soldFor, withTagOf } from "./stripe-sharing";

/** Who calls: the AI's bash and apps are answered in-process, for their
 *  own company only. */
export interface StripeCaller {
  via: "public" | "app" | "ai";
  companyId?: string;
  waitUntil?: (p: Promise<unknown>) => void;
  /** A live request that needs the founder's approval (liveApprovalNeeded):
   *  make the card and answer with what the caller gets back */
  approve?: (held: HeldRequest, holder: string, kind?: ApprovalKind) => Promise<Response>;
  /** The founder approved this exact request (the card's replay) */
  approved?: boolean;
  /** Every live write waits for the founder (approve), not only the ones
   *  liveApprovalReasons names: stripeWrite over MCP, where the founder's
   *  own click on a confirm link approves it (stripe-approval-link.ts) */
  holdLiveWrites?: boolean;
  /** Who to name in the company's Stripe log instead of the key's holder
   *  (an outside agent over MCP uses the AI's keys: "mcp_live") */
  logAs?: string;
  /** Only its owner is and was in the company (stripe-owner.ts
   *  onlyItsOwner): from the company's own object. Without it, that object
   *  is asked */
  alone?: () => Promise<boolean>;
}

/** An app's kind of request (approvalKind) and why it needs approval. */
export interface ApprovalKind {
  kind: string;
  reasons: string[];
}

/** A request held for the founder's approval, exactly as it would be sent. */
export interface HeldRequest {
  method: string;
  path: string;
  /** "?a=1" or "" */
  query: string;
  /** form-encoded */
  body: string;
}

// ---------- Live approval ----------
// With live payments on, live calls that move money or change what
// customers pay need the founder's approval (a card; stripe-tools.ts):
// - the AI's live key: every write except FREE_AI_LIVE_WRITES (deny by
//   default), and of those a Checkout Session or payment link only without
//   a giveaway (aiSignupParams);
// - an app's production key: the money-moving set APP_GATED;
// - both: creating or changing a customer with a balance, coupon,
//   promotion code, discount, default payment method or cash balance.
// Tests and reads are never gated. Approved requests are sent once.

const FREE_AI_LIVE_WRITES: [string, RegExp][] = [
  ["POST", /^\/v1\/products$/],
  ["POST", /^\/v1\/prices$/],
  ["POST", /^\/v1\/customers$/],
  ["POST", /^\/v1\/customers\/[^/]+$/],
  ["POST", /^\/v1\/checkout\/sessions$/],
  ["POST", /^\/v1\/checkout\/sessions\/[^/]+\/expire$/],
  // A new payment link is a checkout page at a price already made (changing
  // or turning off one stays gated); its giveaways wait (aiSignupParams)
  ["POST", /^\/v1\/payment_links$/],
  ["POST", /^\/v1\/billing_portal\/sessions$/],
  ["POST", /^\/v1\/setup_intents$/],
  ["POST", /^\/v1\/tax\/calculations$/]
];
/** An app's money-moving requests, each with what approving it allows,
 *  said plainly (an approval covers every request of that kind). */
const APP_GATED: [string, RegExp, string][] = [
  ["POST", /^\/v1\/refunds$/, "refund any payment, in full or in part, up to the daily refund limit"],
  ["POST", /^\/v1\/refunds\/[^/]+\/cancel$/, "cancel refunds that haven't gone out yet"],
  ["POST", /^\/v1\/payment_intents\/[^/]+\/cancel$/, "cancel any payment that hasn't gone through yet"],
  ["POST", /^\/v1\/payment_intents\/[^/]+\/capture$/, "take held card payments, for any amount up to what was held"],
  ["POST", /^\/v1\/payment_intents\/[^/]+\/increment_authorization$/, "raise the amount held on customers' cards"],
  ["POST", /^\/v1\/invoices\/[^/]+\/void$/, "void any invoice, so the customer no longer owes it"],
  ["POST", /^\/v1\/invoices\/[^/]+\/pay$/, "charge any open invoice now, or mark it paid without payment"],
  ["POST", /^\/v1\/invoices\/[^/]+\/send$/, "email any invoice to its customer"],
  ["POST", /^\/v1\/invoices\/[^/]+\/mark_uncollectible$/, "write off any invoice as uncollectible"],
  ["POST", /^\/v1\/subscriptions\/[^/]+$/, "change, pause or cancel any of your subscriptions (prices, quantities, trials, discounts)"],
  ["DELETE", /^\/v1\/subscriptions\/[^/]+$/, "cancel any of your subscriptions right away"],
  ["POST", /^\/v1\/subscriptions\/[^/]+\/resume$/, "resume paused subscriptions"],
  ["DELETE", /^\/v1\/subscriptions\/[^/]+\/discount$/, "remove the discount from any subscription"],
  ["POST", /^\/v1\/subscription_items\/[^/]+$/, "change the price or quantity of anything on any subscription"],
  ["DELETE", /^\/v1\/subscription_items\/[^/]+$/, "remove things from any subscription"],
  ["POST", /^\/v1\/subscription_schedules\/[^/]+$/, "change any subscription schedule (its future prices, phases and trials)"],
  ["POST", /^\/v1\/subscription_schedules\/[^/]+\/cancel$/, "cancel any subscription schedule and its subscription"],
  ["POST", /^\/v1\/subscription_schedules\/[^/]+\/release$/, "take subscriptions off their schedules"],
  ["POST", /^\/v1\/coupons$/, "create coupons of any size (up to 100% off, forever), usable on any number of sign-ups unless limited"],
  ["POST", /^\/v1\/coupons\/[^/]+$/, "rename coupons and change their amounts in other currencies"],
  ["DELETE", /^\/v1\/coupons\/[^/]+$/, "delete any coupon, so it can't be used on new sign-ups"],
  ["POST", /^\/v1\/promotion_codes$/, "create promotion codes for any of your coupons, usable by anyone with the code unless limited"],
  ["POST", /^\/v1\/promotion_codes\/[^/]+$/, "turn promotion codes on or off and change their limits"],
  ["POST", /^\/v1\/customers\/[^/]+\/balance_transactions$/, "change customers' balances by any amount (credit or debt)"],
  ["POST", /^\/v1\/customers\/[^/]+\/balance_transactions\/[^/]+$/, "change the descriptions of customers' balance changes"],
  ["DELETE", /^\/v1\/customers\/[^/]+\/discount$/, "remove the discount from any customer"],
  ["POST", /^\/v1\/payment_links\/[^/]+$/, "change any payment link (its prices, trial and discounts) or turn it off"],
  ["POST", /^\/v1\/invoices\/[^/]+\/(add_lines|update_lines|remove_lines)$/, "add, change or remove lines of any amount on any draft invoice"],
  ["POST", /^\/v1\/invoices\/[^/]+\/lines\/[^/]+$/, "change any line of any draft invoice, to any amount"]
];
/** A parameter name as Stripe reads it: its parts, whatever brackets
 *  surround them ("[a]b[c]" and "a[b][c]" are both a, b, c), trimmed and
 *  lowercase, up to metadata (whose keys are the caller's own). */
export function paramParts(name: string): string[] {
  const all = allParts(name);
  const m = all.indexOf("metadata");
  return m < 0 ? all : all.slice(0, m);
}
const allParts = (name: string) =>
  name
    .split(/[[\]]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

/** Does any parameter match? (name parts, value) */
function anyParam(lists: URLSearchParams[], test: (parts: string[], value: string) => boolean): boolean {
  for (const list of lists) for (const [k, v] of list) if (test(paramParts(k), v)) return true;
  return false;
}

/** Live requests that lower what customers pay or give money away, by
 *  their parameters (for the AI's live key and apps' alike). */
const PARAM_GATED: { method: string; path: RegExp; reason: (parts: string[], value: string) => string | null }[] = [
  // A customer with a balance, a discount or someone's saved card to charge
  {
    method: "POST",
    path: /^\/v1\/customers(\/[^/]+)?$/,
    reason: (p) =>
      p[0] === "balance"
        ? "set customers' balances to any amount (credit or debt)"
        : ["coupon", "promotion_code", "discounts"].includes(p[0])
          ? "give customers any of your coupons or promotion codes, on all their future payments"
          : p[0] === "cash_balance"
            ? "change how customers' cash balances are handled"
            : p[0] === "invoice_settings" && p[1] === "default_payment_method"
              ? "choose which saved card or account customers are charged with"
              : null
  },
  // A credit or discount on an invoice item
  {
    method: "POST",
    path: /^\/v1\/invoiceitems(\/[^/]+)?$/,
    reason: (p, v) =>
      p.includes("discounts")
        ? "add discounts of any size to invoice items"
        : ["amount", "unit_amount", "unit_amount_decimal"].includes(p[p.length - 1]) && v.trim().startsWith("-")
          ? "add credits (negative amounts) of any size to invoices"
          : null
  },
  { method: "POST", path: /^\/v1\/invoices(\/[^/]+)?$/, reason: (p) => (p.includes("discounts") ? "add discounts of any size to invoices" : null) }
];

/** Where customers start paying: subscriptions (and schedules), Checkout
 *  Sessions and payment links. */
const SIGNUP_PATHS = /^\/v1\/(subscriptions|subscription_schedules|checkout\/sessions|payment_links)(\/[^/]+)?$/;
/** The longest free trial an app may give without the founder. */
export const MAX_APP_TRIAL_DAYS = 30;
/** Longer trials are approved per bucket: a rule allows any trial up to its
 *  bucket; past the last one, any length. */
const TRIAL_BUCKETS = [60, 90, 180, 365];
const TRIAL_REASONS = [...TRIAL_BUCKETS.map((d) => `give free trials of up to ${d} days`), "give free trials longer than a year (of any length)"];
const trialReason = (days: number) => {
  const i = TRIAL_BUCKETS.findIndex((b) => days <= b);
  return TRIAL_REASONS[i < 0 ? TRIAL_REASONS.length - 1 : i];
};

/** A trial given as something other than a number of days (trial_end: a
 *  Unix timestamp or "now"; empty unsets it): refused, so a trial's length
 *  is always known. */
export function badTrialParam(lists: URLSearchParams[]): string | null {
  for (const l of lists)
    for (const [k, raw] of l) {
      const p = paramParts(k);
      const last = p[p.length - 1];
      const v = raw.trim().toLowerCase();
      if (last === "trial_period_days" && v && !/^\d{1,6}$/.test(v)) return k;
      if (last === "trial_end" && v && v !== "now" && !/^\d{1,12}$/.test(v)) return k;
    }
  return null;
}

/** Why an app's subscription, Checkout Session or payment link gives more
 *  away than a normal sign-up (none: it doesn't): a trial longer than
 *  MAX_APP_TRIAL_DAYS (by bucket: trial_end counts in days from now), a
 *  schedule phase that is all trial, the price's own trial
 *  (trial_from_plan), or a billing anchor without proration (a free first
 *  period). Discounts with existing coupons and promotion codes are fine:
 *  those were made through the approval. Trial values were checked
 *  (badTrialParam). */
export function appSignupReasons(lists: URLSearchParams[], now = Date.now()): string[] {
  const entries: [string[], string][] = [];
  for (const l of lists) for (const [k, v] of l) entries.push([paramParts(k), v.trim().toLowerCase()]);
  const last = (p: string[]) => p[p.length - 1];
  const out = new Set<string>();
  let longest = 0;
  for (const [p, v] of entries) {
    if (last(p) === "trial_period_days" && /^\d+$/.test(v)) longest = Math.max(longest, Number(v));
    if (last(p) === "trial_end" && /^\d+$/.test(v)) longest = Math.max(longest, Math.ceil((Number(v) - now / 1000) / 86400));
    if (last(p) === "trial" && v === "true") out.add("make whole subscription schedule phases free (a trial of any length)");
    if (last(p) === "trial_from_plan" && v === "true") out.add("use a price's own free trial, of whatever length it has");
  }
  if (longest > MAX_APP_TRIAL_DAYS) out.add(trialReason(longest));
  const anchored = entries.some(([p]) => p.some((x) => x.startsWith("billing_cycle_anchor")));
  const noProration = entries.some(([p, v]) => last(p) === "proration_behavior" && v === "none");
  if (anchored && noProration) out.add("give a free first period, up to a full billing period (a billing anchor without proration)");
  return [...out];
}

/** The AI's live key: a Checkout Session, payment link or subscription
 *  that gives something away waits for the founder: a discount, coupon or
 *  promotion code (also letting customers enter codes), or what waits for
 *  apps too (appSignupReasons: a trial over MAX_APP_TRIAL_DAYS, a price's
 *  own trial, a free schedule phase, a billing anchor without proration).
 *  A plain checkout or payment link at an existing price goes through. */
function aiSignupParams(lists: URLSearchParams[], now = Date.now()): boolean {
  return (
    anyParam(
      lists,
      (p, v) =>
        p.some((x) => ["discounts", "coupon", "promotion_code"].includes(x)) ||
        (p[p.length - 1] === "allow_promotion_codes" && v.trim().toLowerCase() !== "false")
    ) || appSignupReasons(lists, now).length > 0
  );
}

/** Why this live request needs the founder's approval (none: it doesn't).
 *  `holder`: whose key, "ai_live" or "app:<name>:production". For an app
 *  each reason says plainly everything an approval allows: with the method
 *  and path template they are the request's kind (approvalKind), which the
 *  founder approves once for the app. */
export function liveApprovalReasons(holder: string, method: string, path: string, params: URLSearchParams[] = [], now = Date.now()): string[] {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return [];
  const out = new Set<string>();
  for (const r of PARAM_GATED) {
    if (r.method !== m || !r.path.test(path)) continue;
    for (const l of params)
      for (const [k, v] of l) {
        const why = r.reason(paramParts(k), v);
        if (why) out.add(why);
      }
  }
  const signup = m === "POST" && SIGNUP_PATHS.test(path);
  if (holder.startsWith("app:")) {
    if (signup) for (const why of appSignupReasons(params, now)) out.add(why);
    const gated = APP_GATED.find(([gm, re]) => gm === m && re.test(path));
    if (gated) out.add(gated[2]);
    return [...out].sort();
  }
  if (signup && aiSignupParams(params, now)) out.add("a discount, promotion code, long trial or free first period");
  if (!FREE_AI_LIVE_WRITES.some(([fm, re]) => fm === m && re.test(path))) out.add("a live change");
  return [...out].sort();
}

export function liveApprovalNeeded(holder: string, method: string, path: string, params: URLSearchParams[] = []): boolean {
  return liveApprovalReasons(holder, method, path, params).length > 0;
}

/** A request's path with its ids as ":id" (the allowlist's own pattern). */
export function pathTemplate(method: string, path: string): string {
  const segs = path.slice("/v1/".length).split("/");
  for (const r of ALLOW) {
    if (r.segs.length !== segs.length || !r.methods.has(method)) continue;
    if (!r.segs.every((alts, i) => alts[0] === ":id" || alts.includes(segs[i]))) continue;
    return "/v1/" + r.segs.map((alts, i) => (alts[0] === ":id" ? ":id" : segs[i])).join("/");
  }
  return path;
}

/** An app's kind of request: what the founder approves once for that app. */
export function approvalKind(method: string, path: string, reasons: string[]): string {
  return `${method} ${pathTemplate(method, path)}: ${reasons.join("; ")}`;
}

/** The kinds whose rule allows this request: its own, and the same with a
 *  longer trial bucket. */
export function coveringKinds(method: string, path: string, reasons: string[]): string[] {
  const out = [approvalKind(method, path, reasons)];
  const t = reasons.findIndex((r) => TRIAL_REASONS.includes(r));
  if (t >= 0)
    for (const longer of TRIAL_REASONS.slice(TRIAL_REASONS.indexOf(reasons[t]) + 1)) {
      out.push(approvalKind(method, path, reasons.map((r, i) => (i === t ? longer : r)).sort()));
    }
  return out;
}

/** The founder approved this kind of request for this app (a rule, until
 *  revoked in the Payments section). */
async function appRuleAllows(env: Env, companyId: string, app: string, kinds: string[]): Promise<boolean> {
  const r = await env.DB.prepare(
    `SELECT 1 AS x FROM stripe_app_rule WHERE company_id = ? AND app = ? AND revoked_at IS NULL AND kind IN (${kinds.map(() => "?").join(", ")}) LIMIT 1`
  )
    .bind(companyId, app, ...kinds)
    .first()
    .catch(() => null);
  return !!r;
}

/** Live refunds per company per day, even when approved: at most `count`,
 *  and per currency at most about €500 in total (in the currency's smallest
 *  unit, a fixed table; refunds in a currency not listed always go through
 *  the founder's own Stripe dashboard). */
export const LIVE_REFUND_CAP = {
  count: 3,
  perCurrency: {
    eur: 50_000, usd: 55_000, gbp: 45_000, chf: 50_000, cad: 75_000, aud: 85_000, nzd: 90_000, sek: 550_000, nok: 600_000,
    dkk: 375_000, pln: 220_000, czk: 1_250_000, huf: 20_000_000, ron: 250_000, bgn: 100_000, jpy: 80_000, sgd: 75_000,
    hkd: 430_000, mxn: 1_000_000, brl: 300_000, inr: 4_500_000
  } as Record<string, number>
};

export const STRIPE_PROXY_LIMITS = {
  perMinute: 100,
  perDay: { test: 5_000, live: 20_000 } as Record<StripeMode, number>,
  maxBodyBytes: 1024 * 1024,
  timeoutMs: 30_000
};

const METHODS = new Set(["GET", "POST", "DELETE"]);
/** Parameter names (at any depth, outside metadata) that are dropped. */
export const STRIPPED_PARAMS = new Set(["application_fee_amount", "application_fee_percent", "application_fee", "refund_application_fee"]);
/** ... and those that make the request fail. */
export const REJECTED_PARAMS = new Set(["transfer_data", "on_behalf_of", "reverse_transfer"]);
/** Requests that refund a payment: Stripe returns OpenPolsia's fee on the
 *  refunded part with them (refund_application_fee=true, always). Only
 *  /v1/refunds is on the allowlist; the others are here in case they are
 *  added. */
export const FEE_REFUND_PATHS = [/^\/v1\/refunds$/, /^\/v1\/charges\/[^/]+\/refunds?$/];
/** Where a refund's metadata can be set: the marker (and unsetting all
 *  metadata, which would drop it) is OpenPolsia's alone there. */
const REFUND_OBJECT_PATHS = [...FEE_REFUND_PATHS, /^\/v1\/refunds\/[^/]+$/, /^\/v1\/charges\/[^/]+\/refunds\/[^/]+$/];
const isFeeMarker = (name: string) => {
  const p = allParts(name);
  return p[0] === "metadata" && (p.length === 1 || p[1] === "openpolsia_fee");
};
/** Parameters refused on one request (top-level names): Connect's cloning of
 *  a platform customer's payment method onto the connected account. */
export const REFUSED_ON: { method: string; path: RegExp; params: string[]; why: string }[] = [
  {
    method: "POST",
    path: /^\/v1\/payment_methods$/,
    params: ["customer", "payment_method"],
    why: "copying a payment method from another Stripe account isn't possible here; create it from card details or a token, or with Checkout or a SetupIntent"
  }
];
/** Stripe's answer headers that are passed on. */
const PASS_HEADERS = ["content-type", "request-id", "idempotency-key", "idempotent-replayed", "original-request", "stripe-should-retry", "retry-after"];

export function isStripeApiUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname.toLowerCase().replace(/\.$/, "") === STRIPE_API_HOST && (!u.port || u.port === "443");
  } catch {
    return false;
  }
}

// ---------- Errors, shaped like Stripe's ----------

export function stripeError(status: number, message: string, extra: { type?: string; code?: string; param?: string } = {}): Response {
  const error: Record<string, string> = { message, type: extra.type || "invalid_request_error" };
  if (extra.code) error.code = extra.code;
  if (extra.param) error.param = extra.param;
  const headers: Record<string, string> = { "content-type": "application/json", "stripe-version": STRIPE_API_VERSION };
  if (status === 401) headers["www-authenticate"] = 'Basic realm="Stripe"';
  return new Response(JSON.stringify({ error }, null, 2), { status, headers });
}

const redact = (key: string) => (key.length > 16 ? `${key.slice(0, 10)}${"*".repeat(Math.min(24, key.length - 14))}${key.slice(-4)}` : "***");

// ---------- Auth ----------

/** The key of "Authorization: Bearer <key>" or Basic "<key>:" (Stripe's
 *  two forms), or null. */
export function apiKeyFrom(request: Request): string | null {
  const h = (request.headers.get("authorization") || "").trim();
  const bearer = h.match(/^Bearer\s+(\S+)$/i);
  if (bearer) return bearer[1];
  const basic = h.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (basic) {
    let decoded = "";
    try {
      decoded = atob(basic[1]);
    } catch {
      return null;
    }
    const user = decoded.split(":")[0];
    return user || null;
  }
  return null;
}

// ---------- Allowlist ----------

interface Rule {
  methods: Set<string>;
  segs: string[][];
  testOnly: boolean;
}
const rule = (methods: string, pattern: string, testOnly = false): Rule => ({
  methods: new Set(methods.split(" ")),
  segs: pattern.split("/").map((s) => s.split("|")),
  testOnly
});

/** What /v1/ allows, first match wins (literal sub-paths before ":id"). */
export const ALLOW: Rule[] = [
  rule("GET", "products/search"),
  rule("GET POST", "products"),
  rule("GET POST DELETE", "products/:id"),
  rule("GET", "prices/search"),
  rule("GET POST", "prices"),
  rule("GET POST", "prices/:id"),
  rule("GET", "customers/search"),
  rule("GET POST", "customers"),
  rule("GET POST DELETE", "customers/:id"),
  rule("GET POST", "customers/:id/sources"),
  rule("GET POST DELETE", "customers/:id/sources/:id"),
  rule("POST", "customers/:id/sources/:id/verify"),
  rule("GET", "customers/:id/payment_methods"),
  rule("GET", "customers/:id/payment_methods/:id"),
  rule("GET POST", "customers/:id/balance_transactions"),
  rule("GET POST", "customers/:id/balance_transactions/:id"),
  rule("GET POST", "customers/:id/tax_ids"),
  rule("GET DELETE", "customers/:id/tax_ids/:id"),
  rule("DELETE", "customers/:id/discount"),
  rule("GET POST", "checkout/sessions"),
  rule("GET POST", "checkout/sessions/:id"),
  rule("POST", "checkout/sessions/:id/expire"),
  rule("GET", "checkout/sessions/:id/line_items"),
  rule("GET POST", "payment_links"),
  rule("GET POST", "payment_links/:id"),
  rule("GET", "payment_links/:id/line_items"),
  rule("GET", "payment_intents/search"),
  rule("GET POST", "payment_intents"),
  rule("GET POST", "payment_intents/:id"),
  rule("POST", "payment_intents/:id/confirm|capture|cancel|increment_authorization|verify_microdeposits|apply_customer_balance"),
  rule("GET POST", "setup_intents"),
  rule("GET POST", "setup_intents/:id"),
  rule("POST", "setup_intents/:id/confirm|cancel|verify_microdeposits"),
  rule("GET POST", "payment_methods"),
  rule("GET POST", "payment_methods/:id"),
  rule("POST", "payment_methods/:id/attach|detach"),
  rule("GET", "subscriptions/search"),
  rule("GET POST", "subscriptions"),
  rule("GET POST DELETE", "subscriptions/:id"),
  rule("POST", "subscriptions/:id/resume"),
  rule("DELETE", "subscriptions/:id/discount"),
  rule("GET POST", "subscription_items"),
  rule("GET POST DELETE", "subscription_items/:id"),
  rule("GET POST", "subscription_schedules"),
  rule("GET POST", "subscription_schedules/:id"),
  rule("POST", "subscription_schedules/:id/cancel|release"),
  rule("GET", "invoices/search"),
  rule("GET", "invoices/upcoming"),
  rule("GET", "invoices/upcoming/lines"),
  rule("POST", "invoices/create_preview"),
  rule("GET POST", "invoices"),
  rule("GET POST DELETE", "invoices/:id"),
  rule("POST", "invoices/:id/send|finalize|pay|void|mark_uncollectible|add_lines|remove_lines|update_lines"),
  rule("GET", "invoices/:id/lines"),
  rule("POST", "invoices/:id/lines/:id"),
  rule("GET POST", "invoiceitems"),
  rule("GET POST DELETE", "invoiceitems/:id"),
  rule("GET POST", "coupons"),
  rule("GET POST DELETE", "coupons/:id"),
  rule("GET POST", "promotion_codes"),
  rule("GET POST", "promotion_codes/:id"),
  rule("POST", "billing_portal/sessions"),
  rule("GET POST", "billing_portal/configurations"),
  rule("GET POST", "billing_portal/configurations/:id"),
  rule("GET POST", "refunds"),
  rule("GET POST", "refunds/:id"),
  rule("POST", "refunds/:id/cancel"),
  rule("GET", "charges/search"),
  rule("GET", "charges"),
  rule("GET", "charges/:id"),
  rule("GET", "balance_transactions"),
  rule("GET", "balance_transactions/:id"),
  rule("POST", "tax/calculations"),
  rule("GET", "tax/calculations/:id"),
  rule("GET", "tax/calculations/:id/line_items"),
  rule("GET POST", "tax_rates"),
  rule("GET POST", "tax_rates/:id"),
  rule("GET POST", "billing/meters"),
  rule("GET POST", "billing/meters/:id"),
  rule("POST", "billing/meters/:id/deactivate|reactivate"),
  rule("GET", "billing/meters/:id/event_summaries"),
  rule("POST", "billing/meter_events"),
  rule("POST", "billing/meter_event_adjustments"),
  rule("GET", "events"),
  rule("GET", "events/:id"),
  rule("GET", "files"),
  rule("GET", "files/:id"),
  rule("GET POST", "test_helpers/test_clocks", true),
  rule("GET DELETE", "test_helpers/test_clocks/:id", true),
  rule("POST", "test_helpers/test_clocks/:id/advance", true)
];

/** Why a whole area is closed, by the first part of the path. */
const CLOSED: [RegExp, string][] = [
  [/^(accounts?|account_links|account_sessions|login_links)$/, "The company's Stripe account is managed by OpenPolsia; it can't be read or changed through this API."],
  [/^(transfers|payouts|application_fees|topups|transfer_reversals)$/, "Moving money out of the account isn't possible through this API: payouts go to the founder's bank automatically."],
  [/^webhook_endpoints$/, 'Webhooks are set up by OpenPolsia: add "stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed"]} to the app\'s openpolsia.json, and verify them with env.STRIPE_WEBHOOK_SECRET.'],
  [/^(apple_pay|payment_method_domains|payment_method_configurations)$/, "Payment method settings are managed by OpenPolsia."],
  [/^(ephemeral_keys|api_keys|oauth)$/, "Keys are managed by OpenPolsia."],
  [/^(issuing|treasury|financial_connections|terminal|identity|climate|radar|reporting|sigma|apps|forwarding|capital)$/, "This part of Stripe isn't available through OpenPolsia."],
  [/^test_helpers$/, "Of the test helpers, only test clocks are available (with a test key)."]
];

const ID_SEG = /^[A-Za-z0-9_.-]{1,255}$/;

/** Whether this request may go to Stripe: null when it may, else the error. */
export function ruleError(method: string, path: string, mode: StripeMode): Response | null {
  const rest = path.slice("/v1/".length);
  const segs = rest.split("/");
  const shown = `${method} ${path}`;
  if (!rest || segs.some((s) => !ID_SEG.test(s) || s === "." || s === "..")) {
    return stripeError(404, `Unrecognized request URL (${shown}).`);
  }
  let pathMatched = false;
  for (const r of ALLOW) {
    if (r.segs.length !== segs.length) continue;
    if (!r.segs.every((alts, i) => (alts[0] === ":id" ? true : alts.includes(segs[i])))) continue;
    pathMatched = true;
    if (!r.methods.has(method)) continue;
    if (r.testOnly && mode !== "test") return stripeError(403, "Test clocks only work with a test key.");
    return null;
  }
  const closed = CLOSED.find(([re]) => re.test(segs[0]));
  if (closed && !pathMatched) return stripeError(403, `${closed[1]} (${shown})`);
  return stripeError(403, `This request isn't available through OpenPolsia (${shown}).`);
}

// ---------- Parameters ----------

/** Fee parameters dropped, money-routing parameters refused (see the top).
 *  A name counts at any depth (a[b][c]), but not inside metadata, whose
 *  keys are the caller's own. Names are compared trimmed and lowercase. */
export function checkParams(params: URLSearchParams): { params: URLSearchParams; stripped: string[]; rejected?: string } {
  const out = new URLSearchParams();
  const stripped: string[] = [];
  for (const [k, v] of params) {
    let verdict: "strip" | "reject" | null = null;
    for (const raw of k.split(/[[\]]+/)) {
      const t = raw.trim().toLowerCase();
      if (!t) continue;
      if (t === "metadata") break;
      if (REJECTED_PARAMS.has(t)) {
        verdict = "reject";
        break;
      }
      if (STRIPPED_PARAMS.has(t)) verdict = "strip";
    }
    if (verdict === "reject") return { params: out, stripped, rejected: k };
    if (verdict === "strip") {
      if (!stripped.includes(k)) stripped.push(k);
      continue;
    }
    out.append(k, v);
  }
  return { params: out, stripped };
}

/** A parameter refused on this request (REFUSED_ON), by its top-level name. */
export function refusedParam(method: string, path: string, lists: URLSearchParams[]): { param: string; why: string } | null {
  for (const r of REFUSED_ON) {
    if (r.method !== method || !r.path.test(path)) continue;
    for (const list of lists) {
      for (const k of list.keys()) {
        if (r.params.includes(paramParts(k)[0] || "")) return { param: k, why: r.why };
      }
    }
  }
  return null;
}

/** A parameter sent more than once that isn't a list (Stripe would take
 *  the last; checks here read the first), across query and body: refused. */
export function duplicateParam(lists: URLSearchParams[]): string | null {
  const single = new Set<string>();
  const listed = new Set<string>();
  for (const list of lists) {
    for (const k of list.keys()) {
      const key = allParts(k).join("\u0000");
      // A list (x[]) may repeat, but never next to the same name without []
      if (/\[\s*\]\s*$/.test(k)) {
        if (single.has(key)) return k;
        listed.add(key);
        continue;
      }
      if (single.has(key) || listed.has(key)) return k;
      single.add(key);
    }
  }
  return null;
}

// ---------- Rate limit ----------

const minuteCounts = new Map<string, { minute: number; n: number }>();

function underMinuteLimit(keyId: string, now = Date.now()): boolean {
  const minute = Math.floor(now / 60_000);
  const c = minuteCounts.get(keyId);
  if (!c || c.minute !== minute) {
    if (minuteCounts.size > 5000) minuteCounts.clear();
    minuteCounts.set(keyId, { minute, n: 1 });
    return true;
  }
  return ++c.n <= STRIPE_PROXY_LIMITS.perMinute;
}

// ---------- The proxy ----------

/** Making something a customer pays with */
const SELLS = /^\/v1\/(checkout\/sessions|payment_links|payment_intents|invoices)$/;

// ---------- The founder's own account ----------

/** POSTs that make or change nothing: no reason to start sharing */
const READ_ONLY_POSTS = /^\/v1\/(invoices\/create_preview|tax\/calculations)$/;

/** Why live mode doesn't reach any account: a company that could use the
 *  founder's own account but may not (someone else is or was in it, is
 *  invited, a client's, its own rate) hears why */
export async function whyNotLive(env: Env, companyId: string, otherwise = LIVE_NOT_SET_UP): Promise<string> {
  if (!sharedOn(env, companyId) || !(await ownerAccountFor(env.DB, companyId))) return otherwise;
  if (await salesMovedTo(env.DB, companyId)) return "This company's sales on the founder's own Stripe account moved to another company of theirs with its apps, so it can't sell there any more: setupPayments with own, for its own Stripe account.";
  if (await getAccount(env.DB, companyId, "live").catch(() => null)) return "Its own Stripe account isn't ready yet: Stripe is still checking it (stripeStatus says what it needs).";
  const blocked = await shareBlocked(env.DB, companyId);
  if (blocked === null) return "Whether this company may use the founder's own Stripe account couldn't be checked just now: try again in a minute.";
  if (blocked) return "This company can't use the founder's own Stripe account (someone else is or was in it, is invited or handed it, it is set up for a client, or it has a fee of its own): setupPayments with own, for its own Stripe account.";
  // The company's own record says someone was in it once, or it didn't answer
  return "This company can't use the founder's own Stripe account now: its own record shows someone else was in it once, or that couldn't be checked (try again in a minute). For good: setupPayments with own, for its own Stripe account.";
}

/** Answers that list or show payments and balance transactions */
const PLACED_ROWS = /^\/v1\/(charges|balance_transactions)(\/search|\/[^/]+)?$/;

/** On the founder's own account, each payment and balance transaction in
 *  an answer gets openpolsia_company: the company it is from, as its events
 *  placed it (a subscription's payment too), or its tag; a refund's or
 *  dispute's by its charge when the source is expanded. Payouts and the
 *  founder's own: none. No Stripe reads. */
async function placeRows(db: D1Database, account: string, res: Response): Promise<Response> {
  let j: any;
  try {
    j = await res.clone().json();
  } catch {
    return res;
  }
  const rows: any[] = Array.isArray(j?.data) ? j.data : j && typeof j === "object" ? [j] : [];
  const idOf = (v: any): string | null => (typeof v === "string" ? v : typeof v?.id === "string" ? v.id : null);
  const chargeOf = (x: any): string | null => {
    if (x?.object === "charge") return idOf(x.id);
    const src = x?.source;
    if (typeof src === "string") return /^(ch|py)_/.test(src) ? src : null;
    return src?.object === "charge" ? idOf(src.id) : idOf(src?.charge);
  };
  const ids = [...new Set(rows.map(chargeOf).filter((x): x is string => !!x))];
  const placed = new Map<string, string>();
  if (ids.length) {
    const found = await db
      .prepare(`SELECT charge_id, company_id FROM stripe_shared_charge WHERE account_id = ? AND charge_id IN (SELECT value FROM json_each(?))`)
      .bind(account, JSON.stringify(ids))
      .all<{ charge_id: string; company_id: string }>();
    for (const r of found.results || []) placed.set(r.charge_id, r.company_id);
  }
  const tag = (o: any) => (typeof o?.metadata?.openpolsia_company === "string" ? o.metadata.openpolsia_company : null);
  for (const x of rows) {
    const c = placed.get(chargeOf(x) || "") ?? tag(x) ?? tag(x?.source);
    if (c) x.openpolsia_company = c;
  }
  const h = new Headers(res.headers);
  h.delete("content-length");
  h.delete("content-encoding");
  return new Response(JSON.stringify(j, null, 2), { status: res.status, headers: h });
}

// ---------- A company's objects left on the founder's account ----------

/** The object a path is about, by the allowlist's first :id
 *  (/v1/customers/cus_1/sources -> /v1/customers/cus_1), or null */
export function objectPath(path: string): string | null {
  const segs = path.slice("/v1/".length).split("/");
  const r = ALLOW.find((r) => r.segs.length === segs.length && r.segs.every((alts, i) => alts[0] === ":id" || alts.includes(segs[i])));
  const at = r ? r.segs.findIndex((alts) => alts[0] === ":id") : -1;
  return at < 0 ? null : "/v1/" + segs.slice(0, at + 1).join("/");
}

/** A refund's payment (charge=, payment_intent=), as a path */
function refundTarget(lists: URLSearchParams[]): string | null {
  for (const l of lists)
    for (const [name, kind] of [["charge", "charges"], ["payment_intent", "payment_intents"]]) {
      const v = (l.get(name) || "").trim();
      if (ID_SEG.test(v) && v !== "." && v !== "..") return `/v1/${kind}/${v}`;
    }
  return null;
}

/** Stripe's most metadata keys on one object */
const STRIPE_METADATA_KEYS = 50;
/** The metadata keys a form sets at one place (metadata, payment_intent_data[metadata], ...) */
const metadataKeys = (body: URLSearchParams, at: string) => new Set([...body.keys()].filter((k) => k.startsWith(at + "[") && !k.slice(at.length + 1).includes("["))).size;
/** ... and subscriptions: what an app makes of these is tagged with its name */
const APP_SALES = /^\/v1\/(checkout\/sessions|payment_links|payment_intents|subscriptions|subscription_schedules|invoices)$/;

export async function handleStripeApi(request: Request, env: Env, caller: StripeCaller): Promise<Response> {
  const started = Date.now();
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname;
  if (!path.startsWith("/v1/")) return stripeError(404, `Unrecognized request URL (${method}: ${path.slice(0, 200)}).`);
  if (!METHODS.has(method)) return stripeError(405, `Unrecognized request method (${method}).`);

  // Only in-process callers (apps, the AI): nothing from the internet,
  // before any key is looked at
  if (caller.via === "public" || !caller.companyId) {
    return stripeError(403, "OpenPolsia's Stripe keys only work from the company's own apps and its AI, not from the internet.");
  }
  const key = apiKeyFrom(request);
  if (!key) {
    return stripeError(
      401,
      "You did not provide an API key. Provide it in the Authorization header, using Bearer auth (e.g. 'Authorization: Bearer YOUR_SECRET_KEY') or Basic auth with the key as the user name."
    );
  }
  if (key === LIVE_OFF_KEY) return stripeError(403, await whyNotLive(env, caller.companyId));
  const found = await resolveKey(env.DB, key);
  // An app or the AI only ever uses its own company's keys
  if (!found || found.companyId !== caller.companyId) return stripeError(401, `Invalid API Key provided: ${redact(key)}`);
  // A company only its owner is in, without a live account of its own: live
  // mode is the founder's own account, as if it were its own (stripe-owner.ts)
  const shared = found.mode === "live" ? await sharedRoute(env, found.companyId, caller.alone || aloneInObject(env, found.companyId)) : null;
  if (shared?.refused) return stripeError(403, shared.refused);
  let k = shared ? { ...found, accountId: shared.account.account_id } : found;
  if (!k.accountId) return stripeError(403, k.mode === "live" ? await whyNotLive(env, k.companyId) : "Payments aren't set up for this company yet. Try again in a minute.");
  const secret = platformKey(env, k.mode);
  if (!secret) return stripeError(503, "Payments aren't available on this server right now.", { type: "api_error" });

  const blocked = ruleError(method, path, k.mode);
  if (blocked) return logged(env, caller, k, method, path, blocked, started);

  if (!underMinuteLimit(k.keyId) || !(await reserveDailyLimit(env.DB, `stripe_api:${k.keyId}`, STRIPE_PROXY_LIMITS.perDay[k.mode]))) {
    return logged(env, caller, k, method, path, stripeError(429, "Too many requests to the API with this key. Slow down and try again later.", { code: "rate_limit" }), started);
  }

  // Query and body, both checked the same way
  const query = checkParams(url.searchParams);
  let body: URLSearchParams | null = null;
  let bodyCheck: ReturnType<typeof checkParams> | null = null;
  if (method === "POST") {
    const type = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    let raw: Uint8Array;
    try {
      raw = await readCapped(request, STRIPE_PROXY_LIMITS.maxBodyBytes, () => new Error("too large"));
    } catch {
      return logged(env, caller, k, method, path, stripeError(413, "The request body is too large."), started);
    }
    if (raw.byteLength && type && type !== "application/x-www-form-urlencoded") {
      return logged(env, caller, k, method, path, stripeError(400, "Send parameters form-encoded (Content-Type: application/x-www-form-urlencoded), as Stripe's API takes them."), started);
    }
    bodyCheck = checkParams(new URLSearchParams(new TextDecoder().decode(raw)));
    body = bodyCheck.params;
  }
  const rejected = query.rejected || bodyCheck?.rejected;
  if (rejected) {
    return logged(
      env,
      caller,
      k,
      method,
      path,
      stripeError(400, `${rejected} isn't allowed here: payments stay on the company's own account, and OpenPolsia sets its fee itself.`, { param: rejected }),
      started
    );
  }
  const stripped = [...query.stripped, ...(bodyCheck?.stripped || [])];
  // The founder's own account (stripe-owner.ts): the company's live mode
  // there, or one of its objects left there since it got its own account
  let founders: string | null = shared ? shared.account.account_id : null;
  if (!founders && k.mode === "live" && k.accountId) {
    const old = await oldObjectRoute(env, k.companyId, k.accountId, objectPath(path) ?? (path === "/v1/refunds" && method === "POST" ? refundTarget([query.params, ...(body ? [body] : [])]) : null));
    if (old && "error" in old) return logged(env, caller, k, method, path, stripeError(403, old.error), started);
    if (old) {
      k = { ...k, accountId: old.account };
      founders = old.account;
    }
  }
  // The fee marker on refunds is OpenPolsia's (set below)
  if (method === "POST" && REFUND_OBJECT_PATHS.some((re) => re.test(path))) {
    for (const list of [query.params, ...(body ? [body] : [])]) {
      for (const name of [...list.keys()]) {
        if (!isFeeMarker(name)) continue;
        list.delete(name);
        if (!stripped.includes(name)) stripped.push(name);
      }
    }
  }
  // On the founder's own account the company's tag is ours alone (set below)
  if (founders) for (const list of [query.params, ...(body ? [body] : [])]) for (const name of protectTag(list)) if (!stripped.includes(name)) stripped.push(name);
  // ... and which app made it is ours alone, on every account (set below)
  for (const list of [query.params, ...(body ? [body] : [])]) for (const name of protectAppTag(list, path)) if (!stripped.includes(name)) stripped.push(name);
  const lists = [query.params, ...(body ? [body] : [])];
  const refused = refusedParam(method, path, lists);
  if (refused) return logged(env, caller, k, method, path, stripeError(400, `${refused.param} isn't allowed here: ${refused.why}.`, { param: refused.param }), started);
  const twice = duplicateParam(lists);
  if (twice) return logged(env, caller, k, method, path, stripeError(400, `${twice} is sent more than once; send it once.`, { param: twice }), started);
  const trial = badTrialParam(lists);
  if (trial) {
    const why = /trial_end/.test(trial) ? 'a Unix timestamp or "now"' : "a whole number of days";
    return logged(env, caller, k, method, path, stripeError(400, `${trial} must be ${why}.`, { param: trial }), started);
  }
  const isLiveRefund = k.mode === "live" && method === "POST" && path === "/v1/refunds";

  // Live and money-moving: the founder approves it first. For an app, a
  // kind of request once (a rule); the AI's own requests each get a card
  // and are sent once. A refund over the day's cap is never asked about.
  const reasons = k.mode === "live" && !caller.approved ? liveApprovalReasons(k.holder, method, path, lists) : [];
  if (k.mode === "live" && !caller.approved && caller.holdLiveWrites && method !== "GET" && !reasons.length) reasons.push("a live change");
  const app = k.holder.startsWith("app:") ? k.holder.split(":")[1] : null;
  const kind = reasons.length && app ? approvalKind(method, path, reasons) : null;
  if (reasons.length && !(kind && app && (await appRuleAllows(env, k.companyId, app, coveringKinds(method, path, reasons))))) {
    if (isLiveRefund) {
      const capped = await refundCap(env, k, lists, secret, false, !!founders);
      if (capped) return logged(env, caller, k, method, path, capped, started);
    }
    const qs0 = query.params.toString();
    const held: HeldRequest = { method, path, query: qs0 ? "?" + qs0 : "", body: body ? body.toString() : "" };
    const res = caller.approve
      ? await caller.approve(held, k.holder, kind ? { kind, reasons } : undefined)
      : stripeError(403, "This live request needs the founder's approval, which can't be asked from here.", { code: "approval_required" });
    return logged(env, caller, k, method, path, res, started);
  }
  // Live refunds have a daily cap per company, approved or not
  if (isLiveRefund) {
    const capped = await refundCap(env, k, lists, secret, true, !!founders);
    if (capped) return logged(env, caller, k, method, path, capped, started);
  }

  // A refund of a charge with OpenPolsia's fee returns the fee on the
  // refunded part, whatever the caller sent (its own value was stripped
  // above), marked so the webhook leaves it to Stripe. A charge without a
  // fee, or one that can't be read, gets neither: the webhook returns what
  // is owed. A payment from a bracket month that is over gets neither: its
  // fee is the monthly check's (stripe-fee-rebates.ts)
  if (method === "POST" && body && FEE_REFUND_PATHS.some((re) => re.test(path)) && (await refundedChargeHasFee(path, lists, secret, k.accountId!, env))) {
    body.set("refund_application_fee", "true");
    body.set("metadata[openpolsia_fee]", FEE_BY_STRIPE);
  }
  // Whose it is, on everything made on the founder's own account
  let sharedPlaces: string[] | null = null;
  if (shared && method === "POST" && body) {
    try {
      sharedPlaces = await tagCreate(env, path, body, { companyId: k.companyId, accountId: k.accountId! });
    } catch (e) {
      console.error("stripe tag not set", String((e as Error)?.message || e).slice(0, 160));
      return logged(env, caller, k, method, path, stripeError(503, "Payments aren't available right now. Try again in a minute.", { type: "api_error" }), started);
    }
  }
  // The app whose own key made it (not the AI's: it acts for no app), also
  // where Stripe passes metadata on, so its payments count as that app's in
  // the company's public revenue (payments/revenue.ts). Only what sells.
  // Untagged (the sale counts as "other"): a schedule made from a
  // subscription (Stripe takes nothing else then), a place that already has
  // Stripe's 50 keys, and a payment link whose prices couldn't be read (not
  // a reason to refuse it, unless it has an Idempotency-Key). A retry Stripe refuses as another request under
  // the same Idempotency-Key (first sent untagged): sent again untagged, below
  const appTagged: string[] = [];
  if (app && method === "POST" && body && APP_SALES.test(path) && !(path === "/v1/subscription_schedules" && body.has("from_subscription"))) {
    let places: string[] = [];
    try {
      places = sharedPlaces ?? (await metadataPlaces(env, path, body, { accountId: k.accountId!, mode: k.mode }));
    } catch {
      // With an Idempotency-Key a retry must send what the first send did,
      // which may have been tagged: try again later rather than guess
      if (request.headers.get("idempotency-key")) return logged(env, caller, k, method, path, stripeError(503, "The payment link's prices couldn't be read just now. Try again in a minute.", { type: "api_error" }), started);
      console.error("app tag not set", path);
    }
    for (const at of places) {
      if (metadataKeys(body, at) >= STRIPE_METADATA_KEYS) continue;
      body.set(`${at}[${APP_TAG}]`, app);
      appTagged.push(`${at}[${APP_TAG}]`);
    }
  }
  // The first live write on the founder's own account, once it is tagged:
  // the company shares from now on (nobody joins until it has its own). A
  // preview or a tax calculation makes nothing
  if (shared && method !== "GET" && !READ_ONLY_POSTS.test(path)) {
    const no = await beginSharing(env.DB, k.companyId, shared);
    if (no) return logged(env, caller, k, method, path, stripeError(403, no), started);
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${secret}`,
    "stripe-account": k.accountId!,
    "stripe-version": STRIPE_API_VERSION,
    "user-agent": "OpenPolsia-Connect/1.0"
  };
  // Namespaced by the key, so keys of different callers never meet at Stripe
  const idem = request.headers.get("idempotency-key");
  const idemPrefix = `${k.keyId}:`;
  if (idem) {
    if (idem.length > 255 - idemPrefix.length) return logged(env, caller, k, method, path, stripeError(400, `Idempotency-Key is too long (at most ${255 - idemPrefix.length} characters here).`), started);
    headers["idempotency-key"] = idemPrefix + idem;
  }
  if (body) headers["content-type"] = "application/x-www-form-urlencoded";
  const qs = query.params.toString();
  const send = () =>
    fetch(`https://api.stripe.com${path}${qs ? "?" + qs : ""}`, {
      method,
      headers,
      body: body ? body.toString() : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(STRIPE_PROXY_LIMITS.timeoutMs)
    });
  let res: Response;
  try {
    res = await send();
    // The app tag made a retry differ from its first send (one sent before
    // the tag, or untagged then): once more without it, as first sent
    if (appTagged.length && idem && res.status === 400 && ((await res.clone().json().catch(() => null)) as { error?: { type?: string } } | null)?.error?.type === "idempotency_error") {
      for (const name of appTagged) body!.delete(name);
      res = await send();
    }
  } catch {
    return logged(env, caller, k, method, path, stripeError(502, "Stripe couldn't be reached. Try again.", { type: "api_error" }), started);
  }
  // The company sells: its next checkout has iDEAL, Bancontact and the like too
  if (res.ok && method === "POST" && SELLS.test(path)) {
    const p = requestLocalMethods(env, k.mode, k.accountId!);
    caller.waitUntil?.(p);
  }
  // ... and whose each payment and balance transaction there is
  if (founders && method === "GET" && res.ok && PLACED_ROWS.test(path)) res = await placeRows(env.DB, founders, res);
  const out = new Headers();
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v !== null) out.set(h, v);
  }
  out.set("stripe-version", STRIPE_API_VERSION);
  const echoed = out.get("idempotency-key");
  if (echoed?.startsWith(idemPrefix)) out.set("idempotency-key", echoed.slice(idemPrefix.length));
  if (stripped.length) out.set("openpolsia-stripped-params", stripped.join(", ").slice(0, 500));
  // On the founder's own account, which company asked (its objects carry
  // metadata[openpolsia_company] with it): an app can keep to its own
  if (founders) out.set("openpolsia-company", k.companyId);
  return logged(env, caller, k, method, path, new Response(await asItsOwn(env.DB, founders, k.companyId, await withoutPlatformLinks(res, secret, k.mode)), { status: res.status, headers: out }), started);
}

/** On the founder's own account, what a company has from before a move
 *  (stripe-move.ts) reads as its own: its id in the tag, the old one's at
 *  Stripe. */
async function asItsOwn(db: D1Database, account: string | null, companyId: string, body: BodyInit | null): Promise<BodyInit | null> {
  if (!account || typeof body !== "string" || !otherTagIn(body, companyId)) return body;
  return withTagOf(body, companyId, await soldFor(db, account, companyId));
}

/** OpenPolsia's own Stripe account id per mode (for links into its
 *  dashboard), read once per isolate. */
const platformAccountIds = new Map<StripeMode, string>();
const readingAccountId = new OneAtATime<string | null>();
async function platformAccountId(secret: string, mode: StripeMode): Promise<string | null> {
  const known = platformAccountIds.get(mode);
  if (known) return known;
  return readingAccountId.get(mode, async () => {
    try {
      const r = await fetch("https://api.stripe.com/v1/account", { headers: { authorization: `Bearer ${secret}`, "stripe-version": STRIPE_API_VERSION } });
      const id = r.ok ? String(((await r.json()) as any).id || "") : "";
      if (id) platformAccountIds.set(mode, id);
      return id || null;
    } catch {
      return null;
    }
  });
}

/** Stripe's answer without links into OpenPolsia's own Stripe dashboard:
 *  an error's request_log_url, and any other value that starts with
 *  https://dashboard.stripe.com/<OpenPolsia's account id>. Metadata and
 *  descriptions (the company's own text) are never touched, and nothing
 *  else changes. Non-JSON answers pass as they are. */
async function withoutPlatformLinks(res: Response, secret: string, mode: StripeMode): Promise<BodyInit | null> {
  if (!/json/i.test(res.headers.get("content-type") || "") || !res.body) return res.body;
  const text = await res.text();
  if (!text.includes("dashboard.stripe.com")) return text;
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return text;
  }
  let changed = false;
  if (j?.error && typeof j.error === "object" && "request_log_url" in j.error) {
    delete j.error.request_log_url;
    changed = true;
  }
  if (JSON.stringify(j).includes("dashboard.stripe.com/acct_")) {
    const acct = await platformAccountId(secret, mode);
    if (acct) {
      const prefix = `https://dashboard.stripe.com/${acct}`;
      const clean = (v: any): any => {
        if (Array.isArray(v)) return v.map(clean);
        if (v && typeof v === "object") {
          const o: Record<string, unknown> = {};
          for (const [k, x] of Object.entries(v)) {
            if (k === "metadata" || k === "description") o[k] = x;
            else if (typeof x === "string" && x.startsWith(prefix)) changed = true;
            else o[k] = clean(x);
          }
          return o;
        }
        return v;
      };
      j = clean(j);
    }
  }
  return changed ? JSON.stringify(j, null, 2) : text;
}

/** A live refund over the day's cap (LIVE_REFUND_CAP), or null. The
 *  payment is read from Stripe for its currency (and, without an amount,
 *  what is left of it). `reserve`: count it (when it is sent); otherwise
 *  only check (before an approval card is made). */
async function refundCap(env: Env, k: { companyId: string; accountId: string | null }, lists: URLSearchParams[], secret: string, reserve: boolean, perAccount = false): Promise<Response | null> {
  const get = (name: string) => {
    for (const l of lists) for (const [key, v] of l) if (paramParts(key).join(".") === name) return v;
    return null;
  };
  const refuse = (detail: string) =>
    stripeError(
      403,
      `Live refunds through OpenPolsia are limited to ${LIVE_REFUND_CAP.count} a day per company and about €500 a day per currency; ${detail} The founder can refund it in their Stripe dashboard.`,
      { code: "refund_limit" }
    );
  const pi = get("payment_intent");
  const id = pi || get("charge") || "";
  if (!/^[A-Za-z0-9_]+$/.test(id)) return refuse("this one doesn't name its payment.");
  let currency = "";
  let left = NaN;
  try {
    const r = await fetch(`https://api.stripe.com/v1/${pi ? "payment_intents" : "charges"}/${id}`, {
      headers: { authorization: `Bearer ${secret}`, "stripe-account": k.accountId || "", "stripe-version": STRIPE_API_VERSION },
      signal: AbortSignal.timeout(STRIPE_PROXY_LIMITS.timeoutMs)
    });
    const o = (await r.json()) as any;
    if (r.ok) {
      currency = String(o.currency || "").toLowerCase();
      const paid = Number(pi ? o.amount_received ?? o.amount : o.amount_captured ?? o.amount);
      left = Math.max(0, paid - (Number(o.amount_refunded) || 0));
    }
  } catch {}
  if (!currency || !Number.isFinite(left)) return refuse("this payment couldn't be read.");
  // Every value Stripe could read as the amount: exactly one, written plainly
  const amounts: [string, string][] = [];
  for (const l of lists) for (const [key, v] of l) if (paramParts(key).join(".") === "amount") amounts.push([key, v]);
  if (amounts.length > 1 || (amounts.length === 1 && amounts[0][0].trim() !== "amount")) return refuse("its amount must be given once, as amount=<cents>.");
  const given = amounts.length ? amounts[0][1] : null;
  const amount = given === null ? left : /^\d+$/.test(given.trim()) ? Number(given) : NaN;
  if (!Number.isFinite(amount)) return refuse("this one has no valid amount.");
  const limit = LIVE_REFUND_CAP.perCurrency[currency] || 0;
  if (!limit) return refuse(`refunds in ${currency.toUpperCase()} aren't possible here.`);
  // On a founder's own account: one cap for all the companies on it
  const capOf = perAccount ? `acct:${k.accountId}` : k.companyId;
  const countKey = `stripe_refund:${capOf}`;
  const amountKey = `stripe_refund_amount:${capOf}:${currency}`;
  // Check both first, so a refused refund uses up nothing
  const day = new Date().toISOString().slice(0, 10);
  const used = async (key: string) =>
    Number((await env.DB.prepare("SELECT n FROM daily_cap WHERE day = ? AND kind = ?").bind(day, key).first<{ n: number }>().catch(() => null))?.n) || 0;
  if ((await used(countKey)) >= LIVE_REFUND_CAP.count) return refuse("today's are used up.");
  if ((await used(amountKey)) + amount > limit) return refuse(`this one would go over ${moneyText(limit, currency)} today.`);
  if (!reserve) return null;
  if (!(await reserveDailyLimit(env.DB, countKey, LIVE_REFUND_CAP.count))) return refuse("today's are used up.");
  if (!(await reserveDailyAmount(env.DB, amountKey, amount, limit))) return refuse(`this one would go over ${moneyText(limit, currency)} today.`);
  return null;
}

/** The charge a refund request is for has an application fee and isn't from
 *  a bracket month that is over: read from Stripe (the charge, or the
 *  payment intent's latest charge). False when it can't be read. */
async function refundedChargeHasFee(path: string, lists: URLSearchParams[], secret: string, accountId: string, env: Pick<Env, "DB" | "FEE_TIERS_FROM" | "FEE_FLAT_FROM">): Promise<boolean> {
  const get = (name: string) => {
    for (const l of lists) for (const [key, v] of l) if (paramParts(key).join(".") === name) return v;
    return null;
  };
  const fromPath = path.match(/^\/v1\/charges\/([^/]+)\//)?.[1] || null;
  const pi = fromPath ? null : get("payment_intent");
  const id = fromPath || pi || get("charge") || "";
  if (!/^[A-Za-z0-9_]+$/.test(id)) return false;
  try {
    const r = await fetch(`https://api.stripe.com/v1/${pi ? `payment_intents/${id}?expand[]=latest_charge` : `charges/${id}`}`, {
      headers: { authorization: `Bearer ${secret}`, "stripe-account": accountId, "stripe-version": STRIPE_API_VERSION },
      signal: AbortSignal.timeout(STRIPE_PROXY_LIMITS.timeoutMs)
    });
    if (!r.ok) return false;
    const o = (await r.json()) as any;
    const ch = pi ? o?.latest_charge : o;
    return !!ch && typeof ch === "object" && chargeHasFee(ch) && !settledMonth(await feeBrackets(env), Number(ch.created));
  } catch {
    return false;
  }
}

/** One line per call in the company's log (D1), then the answer as is. */
function logged(env: Env, caller: StripeCaller, k: { companyId: string; mode: StripeMode; holder: string }, method: string, path: string, res: Response, started: number): Response {
  const write = env.DB.prepare("INSERT INTO stripe_api_log (company_id, mode, holder, method, path, status, ms, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(k.companyId, k.mode, caller.logAs || k.holder, method, path.slice(0, 200), res.status, Date.now() - started, new Date().toISOString())
    .run()
    .catch((e) => console.log("stripe api log failed", String(e).slice(0, 120)));
  if (caller.waitUntil) caller.waitUntil(write);
  return res;
}
