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
//   change or remove, and its first live write starts sharing. There it
//   sees only its own: lists and searches filtered, any object its path or
//   parameters name checked (ownAnswer, namedAreOwn); a coupon must be
//   limited to its products.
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
  type StripeMode
} from "./stripe-connect";
import { requestLocalMethods } from "./stripe-local-methods";
import { settledMonth, feeBrackets } from "./fee-tiers";
import { aloneInObject, beginSharing, oldObjectRoute, ownership, ownTag, protectTag, sharedRoute, tagCreate, withoutOthers, type ReadBudget } from "./stripe-owner";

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

// ---------- The founder's own account: only the company's own ----------

/** Stripe reads one request may make to tell whose its objects are */
const OWNERSHIP_READS = 30;
/** Objects one request may name on the founder's account */
const MAX_NAMED = 30;
/** Pages a list or search reads to find the company's own */
const MAX_PAGES = 5;

/** The object a path is about, by the allowlist's first :id
 *  (/v1/customers/cus_1/sources -> /v1/customers/cus_1; any id Stripe
 *  takes, also a custom one like /v1/coupons/LAUNCH-50), or null */
export function objectPath(path: string): string | null {
  const segs = path.slice("/v1/".length).split("/");
  const r = ALLOW.find((r) => r.segs.length === segs.length && r.segs.every((alts, i) => alts[0] === ":id" || alts.includes(segs[i])));
  const at = r ? r.segs.findIndex((alts) => alts[0] === ":id") : -1;
  return at < 0 ? null : "/v1/" + segs.slice(0, at + 1).join("/");
}

/** Parameters that name an object, by the last part of their name
 *  (items[0][price], discounts[0][coupon], applies_to[products][]) */
const REF_KEYS: Record<string, string> = {
  customer: "customers",
  stripe_customer_id: "customers",
  price: "prices",
  prices: "prices",
  plan: "prices",
  product: "products",
  products: "products",
  coupon: "coupons",
  promotion_code: "promotion_codes",
  subscription: "subscriptions",
  from_subscription: "subscriptions",
  schedule: "subscription_schedules",
  subscription_item: "subscription_items",
  invoice: "invoices",
  invoice_item: "invoiceitems",
  charge: "charges",
  payment_intent: "payment_intents",
  setup_intent: "setup_intents",
  payment_method: "payment_methods",
  default_payment_method: "payment_methods",
  tax_rate: "tax_rates",
  tax_rates: "tax_rates",
  default_tax_rates: "tax_rates",
  dynamic_tax_rates: "tax_rates",
  configuration: "billing_portal/configurations",
  payment_link: "payment_links",
  refund: "refunds"
};
/** ... and values that are an object's id, whatever their name */
const REF_PREFIX: [RegExp, string][] = [
  [/^cus_[A-Za-z0-9]{8,}$/, "customers"],
  [/^price_[A-Za-z0-9]{8,}$/, "prices"],
  [/^prod_[A-Za-z0-9]{8,}$/, "products"],
  [/^sub_[A-Za-z0-9]{8,}$/, "subscriptions"],
  [/^sub_sched_[A-Za-z0-9]{8,}$/, "subscription_schedules"],
  [/^si_[A-Za-z0-9]{8,}$/, "subscription_items"],
  [/^in_[A-Za-z0-9]{8,}$/, "invoices"],
  [/^ii_[A-Za-z0-9]{8,}$/, "invoiceitems"],
  [/^(ch|py)_[A-Za-z0-9]{8,}$/, "charges"],
  [/^pi_[A-Za-z0-9]{8,}$/, "payment_intents"],
  [/^seti_[A-Za-z0-9]{8,}$/, "setup_intents"],
  [/^pm_[A-Za-z0-9]{8,}$/, "payment_methods"],
  [/^txr_[A-Za-z0-9]{8,}$/, "tax_rates"],
  [/^promo_[A-Za-z0-9]{8,}$/, "promotion_codes"],
  [/^re_[A-Za-z0-9]{8,}$/, "refunds"],
  [/^cs_(live|test)_[A-Za-z0-9]{8,}$/, "checkout/sessions"],
  [/^plink_[A-Za-z0-9]{8,}$/, "payment_links"],
  [/^bpc_[A-Za-z0-9]{8,}$/, "billing_portal/configurations"]
];

/** Every object a request names in its parameters, at any depth (not in
 *  metadata, the caller's own, nor expand[]), as paths */
export function references(lists: URLSearchParams[]): string[] {
  const out = new Set<string>();
  for (const l of lists)
    for (const [k, raw] of l) {
      const parts = k.split(/[[\]]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
      const v = raw.trim();
      if (!v || !parts.length || parts[0] === "expand" || parts.includes("metadata")) continue;
      const name = [...parts].reverse().find((t) => !/^\d+$/.test(t)) || "";
      const kind = REF_KEYS[name] ?? REF_PREFIX.find(([re]) => re.test(v))?.[1];
      if (kind) out.add(`/v1/${kind}/${v}`);
    }
  return [...out];
}

/** A refund's payment (charge=, payment_intent=), as a path */
function refundTarget(lists: URLSearchParams[]): string | null {
  return references(lists).find((p) => /^\/v1\/(charges|payment_intents)\//.test(p)) ?? null;
}

const notFound = (p: string) => {
  const [, kind, id] = p.match(/^\/v1\/(.+)\/([^/]+)$/) || [];
  return stripeError(404, `No such ${String(kind || "object").replace(/s$/, "").replace(/\//g, " ")}: '${(id || "").slice(0, 100)}'`, { code: "resource_missing", param: "id" });
};
const UNCHECKED = "Whose this is on the founder's own Stripe account couldn't be checked just now. Try again in a moment.";
/** A list or search whose items couldn't all be checked: go on from the
 *  header (all before it are other companies'), or ask for fewer */
const tooMany = (next: string | null, back: boolean) => {
  const r = stripeError(503, `Too many of the founder's other companies' objects to look through at once. Try again${next ? ` with ${back ? "ending_before" : "starting_after"}=${next} (the ${back ? "openpolsia-next-ending-before" : "openpolsia-next-starting-after"} header; everything before it is theirs)` : ""}, or ask for fewer (limit).`, { type: "api_error" });
  if (next) r.headers.set(back ? "openpolsia-next-ending-before" : "openpolsia-next-starting-after", next);
  return r;
};

/** One object on an account, read with the platform's key: null when Stripe
 *  doesn't have it, undefined when Stripe couldn't be asked. */
async function fetchObject(secret: string, account: string, p: string): Promise<any | null | undefined> {
  try {
    const r = await fetch(`https://api.stripe.com${p}`, { headers: { authorization: `Bearer ${secret}`, "stripe-account": account, "stripe-version": STRIPE_API_VERSION }, signal: AbortSignal.timeout(STRIPE_PROXY_LIMITS.timeoutMs) });
    if (r.status === 404) return null;
    if (!r.ok) return r.status >= 500 || r.status === 429 ? undefined : null;
    return await r.json();
  } catch {
    return undefined;
  }
}

/** The objects a request on the founder's account names (in its path or its
 *  parameters) are all this company's: null, else the answer. A payment
 *  method that is nobody's yet (just made in the browser, not attached)
 *  may be used. */
async function namedAreOwn(env: Env, secret: string, account: string, companyId: string, paths: string[], budget: ReadBudget): Promise<Response | null> {
  if (paths.length > MAX_NAMED) return stripeError(400, `This request names more than ${MAX_NAMED} objects; send fewer at once.`);
  for (const p of paths) {
    const id = p.slice(p.lastIndexOf("/") + 1);
    if (!ID_SEG.test(id) || id === "." || id === "..") return notFound(p);
    const o = await fetchObject(secret, account, p);
    if (o === undefined) return stripeError(502, "Stripe couldn't be reached. Try again.", { type: "api_error" });
    if (!o || o.deleted) return notFound(p);
    if (o.object === "payment_method" && !o.customer && !ownTag(o)) continue;
    const v = await ownership(env, account, companyId, o, budget);
    if (v === null) return stripeError(503, UNCHECKED, { type: "api_error" });
    if (!v) return notFound(p);
  }
  return null;
}

/** A read's answer on a founder's account with only the company's own in it.
 *  One object that isn't the company's is "not found". A list or search
 *  keeps its items that are, in order, up to the caller's limit; a page of
 *  other companies' only reads on (a few pages), so no page comes back empty
 *  while there is more. An item that couldn't be checked ends the page
 *  there (has_more), never dropped; with nothing found yet that is a 503
 *  that says where to go on from. A search's total_count is left out. */
async function ownAnswer(
  env: Env,
  res: Response,
  o: { account: string; companyId: string; path: string; query: URLSearchParams; headers: Record<string, string>; addedSource: boolean; budget: ReadBudget }
): Promise<Response> {
  let j: any;
  try {
    j = await res.clone().json();
  } catch {
    return stripeError(502, "Stripe's answer couldn't be read. Try again.", { type: "api_error" });
  }
  const mine = (x: any) => ownership(env, o.account, o.companyId, x, o.budget);
  const answer = (body: unknown) => {
    const h = new Headers(res.headers);
    h.delete("content-length");
    h.delete("content-encoding");
    return new Response(JSON.stringify(withoutOthers(body, o.companyId), null, 2), { status: res.status, headers: h });
  };
  if (j?.object !== "list" && j?.object !== "search_result") {
    const v = await mine(j);
    if (v === null) return stripeError(503, UNCHECKED, { type: "api_error" });
    return v ? answer(j) : notFound(o.path);
  }
  const search = j.object === "search_result";
  const back = !search && o.query.has("ending_before");
  const limit = Math.min(Math.max(Math.trunc(Number(o.query.get("limit"))) || 10, 1), 100);
  const shown = (x: any) => (o.addedSource && x?.source && typeof x.source === "object" ? { ...x, source: x.source.id } : x);
  const out: any[] = [];
  let page: any[] = Array.isArray(j.data) ? j.data : [];
  let more = !!j.has_more;
  let token: string | null = j.next_page ?? null;
  let checked: string | null = null;
  for (let pages = 1; ; pages++) {
    // Nearest to where the caller is first
    const items = back ? [...page].reverse() : page;
    let stop = false;
    for (let i = 0; i < items.length; i++) {
      const v = await mine(items[i]);
      if (v === null) {
        // (a search can't go on from the middle of a page)
        if (search || !out.length) return tooMany(search ? null : checked, back);
        more = true;
        stop = true;
        break;
      }
      checked = String(items[i].id);
      if (v) out.push(shown(items[i]));
      if (out.length >= limit) {
        if (i < items.length - 1) more = true;
        stop = true;
        break;
      }
    }
    if (stop || out.length || !more || pages >= MAX_PAGES) break;
    const q = new URLSearchParams(o.query);
    if (search) {
      if (!token) break;
      q.set("page", token);
    } else {
      if (!checked) break;
      q.delete("starting_after");
      q.delete("ending_before");
      q.set(back ? "ending_before" : "starting_after", checked);
      q.set("limit", "100");
    }
    let next: any;
    try {
      const r = await fetch(`https://api.stripe.com${o.path}?${q}`, { headers: o.headers, signal: AbortSignal.timeout(STRIPE_PROXY_LIMITS.timeoutMs) });
      next = r.ok ? await r.json() : null;
    } catch {
      next = null;
    }
    if (!Array.isArray(next?.data)) return tooMany(search ? null : checked, back);
    page = next.data;
    more = !!next.has_more;
    token = next.next_page ?? null;
  }
  if (!out.length && more) return tooMany(search ? null : checked, back);
  if (back) out.reverse();
  const body: any = { ...j, data: out, has_more: more };
  if (search) {
    delete body.total_count;
    body.next_page = more ? token : null;
  }
  return answer(body);
}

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
  if (key === LIVE_OFF_KEY) return stripeError(403, LIVE_NOT_SET_UP);
  const found = await resolveKey(env.DB, key);
  // An app or the AI only ever uses its own company's keys
  if (!found || found.companyId !== caller.companyId) return stripeError(401, `Invalid API Key provided: ${redact(key)}`);
  // A company only its owner is in, without a live account of its own: live
  // mode is the founder's own account, as if it were its own (stripe-owner.ts)
  const shared = found.mode === "live" ? await sharedRoute(env, found.companyId, caller.alone || aloneInObject(env, found.companyId)) : null;
  if (shared?.refused) return stripeError(403, shared.refused);
  let k = shared ? { ...found, accountId: shared.account.account_id } : found;
  if (!k.accountId) return stripeError(403, k.mode === "live" ? LIVE_NOT_SET_UP : "Payments aren't set up for this company yet. Try again in a minute.");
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
  const lists = [query.params, ...(body ? [body] : [])];
  // ... and only its own objects are there for it: the one in the path and
  // every one its parameters name, at any depth, are checked before Stripe
  // is asked (another company's, or nobody's, is "not found"); a read of
  // one object, a list or a search is checked in the answer (ownAnswer)
  const budget: ReadBudget = { left: OWNERSHIP_READS };
  const own = objectPath(path);
  const checkAnswer = !!founders && method === "GET" && (own ? own === path : path !== "/v1/invoices/upcoming" && path !== "/v1/invoices/upcoming/lines");
  if (founders) {
    const named = checkAnswer ? [] : [...new Set([...(own ? [own] : []), ...references(lists)])];
    const no = await namedAreOwn(env, secret, founders, k.companyId, named, budget);
    if (no) return logged(env, caller, k, method, path, no, started);
    // A coupon there is limited to the company's own products, else its
    // promotion codes would work in the founder's other companies' checkouts
    if (method === "POST" && path === "/v1/coupons" && !lists.some((l) => [...l.keys()].some((n) => /^applies_to\s*\[\s*products\s*\]/.test(n))))
      return logged(
        env,
        caller,
        k,
        method,
        path,
        stripeError(400, "On the founder's own Stripe account, which the founder's other companies use too, a coupon must be limited to this company's products, or its promotion codes would work in their checkouts too: send applies_to[products][]=prod_... for each product it is for.", { param: "applies_to[products]" }),
        started
      );
  }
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
  // The first live write on the founder's own account: the company shares
  // from now on (nobody joins until it has its own). Reads don't: they show
  // only its own, which is nothing before it made something
  if (shared && method !== "GET") {
    const no = await beginSharing(env.DB, k.companyId, shared);
    if (no) return logged(env, caller, k, method, path, stripeError(403, no), started);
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
  if (shared && method === "POST" && body) {
    try {
      await tagCreate(env, path, body, { companyId: k.companyId, accountId: k.accountId! });
    } catch (e) {
      console.error("stripe tag not set", String((e as Error)?.message || e).slice(0, 160));
      return logged(env, caller, k, method, path, stripeError(503, "Payments aren't available right now. Try again in a minute.", { type: "api_error" }), started);
    }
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
  // Whose a balance transaction is goes by its source: read along
  const addedSource = checkAnswer && path === "/v1/balance_transactions" && !query.params.getAll("expand[]").some((e) => e === "data.source" || e.startsWith("data.source."));
  if (addedSource) query.params.append("expand[]", "data.source");
  const qs = query.params.toString();
  let res: Response;
  try {
    res = await fetch(`https://api.stripe.com${path}${qs ? "?" + qs : ""}`, {
      method,
      headers,
      body: body ? body.toString() : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(STRIPE_PROXY_LIMITS.timeoutMs)
    });
  } catch {
    return logged(env, caller, k, method, path, stripeError(502, "Stripe couldn't be reached. Try again.", { type: "api_error" }), started);
  }
  // The company sells: its next checkout has iDEAL, Bancontact and the like too
  if (res.ok && method === "POST" && SELLS.test(path)) {
    const p = requestLocalMethods(env, k.mode, k.accountId!);
    caller.waitUntil?.(p);
  }
  // The founder's own account: only the company's own in the answer (a
  // write's answer is about objects checked above; what it expands of
  // another company's is only its id)
  if (founders && res.ok) {
    if (checkAnswer) {
      res = await ownAnswer(env, res, { account: founders, companyId: k.companyId, path, query: query.params, headers, addedSource, budget });
      if (!res.ok) return logged(env, caller, k, method, path, res, started);
    } else if (/json/i.test(res.headers.get("content-type") || "")) {
      let j: any = null;
      try {
        j = await res.clone().json();
      } catch {}
      if (j && typeof j === "object") {
        const t = ownTag(j);
        if (t && t !== k.companyId) return logged(env, caller, k, method, path, notFound(own ?? path), started);
        const h = new Headers(res.headers);
        h.delete("content-length");
        h.delete("content-encoding");
        res = new Response(JSON.stringify(withoutOthers(j, k.companyId), null, 2), { status: res.status, headers: h });
      }
    }
  }
  const out = new Headers();
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v !== null) out.set(h, v);
  }
  out.set("stripe-version", STRIPE_API_VERSION);
  const echoed = out.get("idempotency-key");
  if (echoed?.startsWith(idemPrefix)) out.set("idempotency-key", echoed.slice(idemPrefix.length));
  if (stripped.length) out.set("openpolsia-stripped-params", stripped.join(", ").slice(0, 500));
  return logged(env, caller, k, method, path, new Response(await withoutPlatformLinks(res, secret, k.mode), { status: res.status, headers: out }), started);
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
