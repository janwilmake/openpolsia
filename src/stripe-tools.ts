// Payments for the AI and the founder (part 2 of Stripe Connect; the API,
// keys, accounts and webhooks are in stripe-connect.ts, stripe-proxy.ts and
// stripe-apps.ts):
//
// - The prompt's Payments section (paymentsPromptSection).
// - Tools: stripeStatus (where payments stand, revenue), setupPayments (a
//   founder-only card that opens Stripe's verification), stripeEvents (recent events and their
//   deliveries to apps), stripeTestEvent (a test event to a preview),
//   stripeBranding (name, icon, logo, colours, statement descriptor: test
//   directly, live through a founder card; directly for an outside agent
//   over MCP, which the founder drives), stripeRequest (MCP only: Stripe's
//   API in test or live mode with the AI's keys, no approval cards).
// - Live approval (which requests: liveApprovalNeeded in stripe-proxy.ts,
//   for the AI's live key and for apps' production keys): the request
//   becomes a founder-only card with the exact request and what it does in
//   plain words (amounts with their currency; for a refund, which payment);
//   approving sends it once, with the key of whoever asked. A record per
//   card (stripe_sent_request) makes sure a second approval never sends it
//   again, even after Stripe's 24-hour idempotency window.

import { tool } from "ai";
import { z } from "zod/v4";
import type { Env } from "./types";
import { createCard, CARD_REJECTED, type CardActions } from "./cards";
import {
  STRIPE_API_HOST,
  STRIPE_MODES,
  getAccount,
  refreshAccount,
  isStale,
  paymentsSummary,
  accountView,
  syncRecentCharges,
  listDeliveries,
  platformCall,
  platformUpload,
  formParams,
  startLiveOnboarding,
  webhookOrigin,
  allowAppKind,
  refuseAppKind,
  appKindRefusedUntil,
  moneyText,
  type StripeMode,
  type PaymentsSummary,
  type MonthLine,
  type FeeMonthLine
} from "./stripe-connect";
import { FEE_TEXT } from "./fee-tiers";
import { handleStripeApi, stripeError, LIVE_REFUND_CAP, type HeldRequest, type ApprovalKind } from "./stripe-proxy";
import { isImageTitle } from "./images";
import { filePathError } from "./files";
import { moneyText as money } from "./stripe-connect";
import type { CompanyApps } from "./apps";
import type { CompanyStripe } from "./stripe-apps";

export const STRIPE_LIVE_REQUEST_ACTION = "stripe_live_request";
export const STRIPE_ONBOARD_ACTION = "stripe_onboard";
export const STRIPE_BRANDING_ACTION = "stripe_branding_live";
export const STRIPE_APP_RULE_ACTION = "stripe_app_rule";
/** What Stripe's verification asks an individual (measured in test mode:
 *  16 fields) takes about this long. */
export const ONBOARDING_MINUTES = 5;

// ---------- The prompt ----------

export function paymentsPromptSection(env: Env | undefined, available: boolean): string {
  if (!available || !env) return "";
  return `Payments (Stripe through OpenPolsia: no Stripe account or key to ask for):
- In justBash, $STRIPE_KEY is this company's Stripe key in test mode, for https://${STRIPE_API_HOST} only. It is Stripe's own API (same paths and parameters as Stripe's docs): curl -sS https://${STRIPE_API_HOST}/v1/products -u "$STRIPE_KEY:" -d name="Workshop". Never ask the founder for a Stripe key; never use requestSecret for one.
- Test payments: card 4242 4242 4242 4242, any future date, any CVC.
- A worker app takes payments with "stripe": true in apps/<app>/openpolsia.json, or {"stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed"]}} to get Stripe's events. It gets env.STRIPE_KEY and env.STRIPE_API_HOST: fetch("https://" + env.STRIPE_API_HOST + "/v1/checkout/sessions", {method: "POST", headers: {Authorization: "Bearer " + env.STRIPE_KEY, "Content-Type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({...})}), or the stripe library (an esm.sh bundle): new Stripe(env.STRIPE_KEY, {host: env.STRIPE_API_HOST, httpClient: Stripe.createFetchHttpClient()}). Check events with await stripe.webhooks.constructEventAsync(body, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider()) (or the same HMAC with crypto.subtle).
- There: products, prices, customers, Checkout, payment links, payment and setup intents, subscriptions, invoices, coupons, promotion codes, refunds, the billing portal, events. Not: accounts, transfers, payouts, application fees, credit notes, webhook endpoints (use openpolsia.json). OpenPolsia takes its fee by itself: never set an application fee. The fee goes by the company's revenue in a calendar month: ${FEE_TEXT}. Stripe takes 20% of each payment, and early the next month the difference goes back to the founder by itself. When a payment of this month is refunded, the 20% on the refunded part goes back by itself. For a payment of an earlier month, the month's fee is worked out again on the lower revenue and only that difference goes back (within a day or so), not 20% of the refund.
- Real payments: the founder verifies with Stripe once (setupPayments makes the card, about ${ONBOARDING_MINUTES} minutes). Then an app's live version takes real payments with a live key, and in justBash $STRIPE_LIVE_KEY is the live key. With your live key, reads and making products, prices, payment links and Checkout Sessions go straight through (no card, no approval: create a payment link yourself when the founder wants one), as long as they give nothing away: no discount, coupon or promotion code (allow_promotion_codes too), no trial over 30 days, no price's own trial (trial_from_plan) and no billing anchor without proration. So do customers (without a balance, coupon, discount or default card), billing portal sessions, setup intents and tax calculations. Everything else, and those with a giveaway, waits for the founder's approval as a card. An app's live key waits for approval too for refunds, cancelling or capturing payments, voiding, paying or sending invoices, changing invoice lines, changing or cancelling subscriptions, coupons, promotion codes, customer balances and discounts, changing payment links, credits and discounts on invoices, trials longer than 30 days and a billing anchor without proration (a free first period); sign-ups with existing coupons or promotion codes and trials up to 30 days go straight through. The app gets a 403 "approval_required" saying what approving would allow; the founder approves such a kind of request once for the app (one card, however many customers ask, revocable in the Payments section), and nothing that was refused is sent later. Longer trials are approved by bucket (up to 60, 90, 180 or 365 days, or longer); trial_period_days and trial_end must be whole numbers (trial_end may be "now"). After a "no" that kind isn't asked about for 7 days; stripeStatus lists what is allowed and refused. Coupons and promotion codes without max_redemptions can be used on any number of sign-ups once approved. Live refunds are at most ${LIVE_REFUND_CAP.count} a day per company and about €500 a day per currency, also when approved (a refund over that never becomes a card); the founder can refund more in their Stripe dashboard. The founder gets an email for every live refund and dispute. Send a request once and tell the founder what is waiting.
- Did a payment come in? Check before you answer, never say you can't see it: stripeStatus reads the latest charges straight from Stripe (recentPayments, with OpenPolsia's fee), also when no webhook event arrived. In justBash: curl -sS "https://${STRIPE_API_HOST}/v1/charges?limit=10" -u "$STRIPE_LIVE_KEY:" for payments (live; $STRIPE_KEY for test mode), and "https://${STRIPE_API_HOST}/v1/checkout/sessions?status=complete&limit=10" for completed checkouts and payment links (payment_link says which).
- stripeStatus shows where payments stand and the revenue; stripeEvents and stripeTestEvent help test an app's webhook.`;
}

// ---------- Live approval ----------

const AMOUNT_KEY = /(^|\[)(amount|unit_amount|amount_off|amount_\w+)\]?$/;

/** What a held request does, in plain lines for the founder: amounts with
 *  their currency, and for a refund which payment and what it was. */
export async function describeHeld(env: Env, account: string | null, held: HeldRequest): Promise<string[]> {
  const params = new URLSearchParams(held.body || held.query.replace(/^\?/, ""));
  const lines: string[] = [];
  let currency = params.get("currency") || "";
  if (held.path === "/v1/refunds" && account) {
    const pi = params.get("payment_intent");
    const ch = params.get("charge");
    const id = pi || ch;
    if (id && /^[A-Za-z0-9_]+$/.test(id)) {
      try {
        const o = await platformCall(env, "live", "GET", `/v1/${pi ? "payment_intents" : "charges"}/${id}`, undefined, { account });
        currency = String(o.currency || currency);
        const paid = Number(pi ? o.amount_received ?? o.amount : o.amount_captured ?? o.amount) || 0;
        const amount = params.get("amount");
        lines.push(
          `Refund ${amount ? money(Number(amount), currency) : `the full ${money(Math.max(0, paid - (Number(o.amount_refunded) || 0)), currency)}`} of payment ${id} (${money(paid, currency)}${o.description ? `, ${String(o.description).slice(0, 80)}` : ""}).`
        );
      } catch {
        lines.push(`Refund of payment ${id} (its details couldn't be read).`);
      }
    }
  }
  if (held.method === "POST" && /^\/v1\/(coupons|promotion_codes)$/.test(held.path)) lines.push(...couponLines(held.path, params));
  for (const [k, v] of params) {
    const shown = AMOUNT_KEY.test(k) && /^\d+$/.test(v) && currency ? `${money(Number(v), currency)}` : v;
    lines.push(`${k} = ${shown}`);
  }
  return lines.length ? lines : ["(no parameters)"];
}

/** What a new coupon or promotion code gives, and how often it can be used. */
function couponLines(path: string, params: URLSearchParams): string[] {
  const out: string[] = [];
  if (path === "/v1/coupons") {
    const pct = params.get("percent_off");
    const amt = params.get("amount_off");
    const off = pct ? `${pct}% off` : amt && /^\d+$/.test(amt) ? `${money(Number(amt), params.get("currency") || "")} off` : "a discount";
    const d = params.get("duration") || "once";
    const how = d === "forever" ? "on every payment, forever" : d === "repeating" ? `for ${params.get("duration_in_months") || "some"} months` : "once";
    out.push(`Coupon: ${off}, ${how}.`);
  } else {
    out.push(`Promotion code ${params.get("code") || "(Stripe picks the code)"} for coupon ${params.get("coupon") || params.get("promotion[coupon]") || "?"}.`);
  }
  const max = params.get("max_redemptions");
  out.push(
    max && /^\d+$/.test(max)
      ? `It can be used at most ${max} times.`
      : "No limit: once approved, apps can apply it to any number of sign-ups (it has no max_redemptions)."
  );
  return out;
}

export interface ApprovalContext {
  sql: any;
  env: Env;
  companyId: string;
  slug: string;
  onCard?: () => void;
}

/** A held live request: its card (one per identical request and key) and
 *  the Stripe-shaped 403 the caller gets. */
export async function askApproval(c: ApprovalContext, held: HeldRequest, holder: string, kind?: ApprovalKind): Promise<Response> {
  // An app's request: never a card per request (every visitor would make
  // one); its kind is asked about once
  if (holder.startsWith("app:")) return askKindApproval(c, held, holder, kind || { kind: `${held.method} ${held.path}: this request`, reasons: ["this request"] });
  const same = ([...c.sql.exec(`SELECT id, payload FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, STRIPE_LIVE_REQUEST_ACTION)] as any[]).find((row) => {
    try {
      const p = JSON.parse(row.payload);
      return p._holder === holder && JSON.stringify(p._req) === JSON.stringify(held);
    } catch {
      return false;
    }
  });
  const waiting = (id: string) =>
    stripeError(
      403,
      `This live request needs the founder's approval: it is waiting on a card (${id}) and runs once when they approve. Don't send it again.`,
      { code: "approval_required" }
    );
  if (same) return waiting(same.id);
  if (held.body.length + held.query.length > 3000) return stripeError(400, "This live request is too large to ask the founder about. Split it up.");
  const live = await getAccount(c.env.DB, c.companyId, "live");
  const what = await describeHeld(c.env, live?.account_id || null, held);
  const who = holder.startsWith("app:") ? `Your app ${holder.split(":")[1]}` : "The AI";
  const out = createCard(
    c.sql,
    c.slug,
    {
      kind: "decision",
      title: `Live payments: approve ${held.method} ${held.path}`.slice(0, 120),
      body: `${who} wants to send this to your live Stripe account (real money or real prices). It runs once when you approve.`,
      payload: { request: `${held.method} ${held.path}${held.query}`, what: what.join("\n"), _action: STRIPE_LIVE_REQUEST_ACTION, _req: held, _holder: holder, _ref: crypto.randomUUID() }
    },
    "operator",
    { allowAction: true }
  );
  if ("error" in out) return stripeError(429, `This live request needs the founder's approval, but no card can be added now: ${out.error}`, { code: "approval_required" });
  c.onCard?.();
  return waiting(out.card.id);
}

/** After a "no", the same kind isn't asked about again for this long. */
export const KIND_REFUSED_FOR_MS = 7 * 86400000;
const dayText = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** An app's live request that needs approval: refused, and its kind asked
 *  about with at most one card (the requests so far are counted on it).
 *  The card says plainly everything an approval allows. Approving it
 *  stores a rule: that kind of request from that app goes through from
 *  then on, until revoked in the Payments section. Nothing is replayed:
 *  the visitor's request was refused. After a "no" the kind isn't asked
 *  about until KIND_REFUSED_FOR_MS later (the Payments section can still
 *  allow it). */
async function askKindApproval(c: ApprovalContext, held: HeldRequest, holder: string, kind: ApprovalKind): Promise<Response> {
  const app = holder.split(":")[1];
  const allows = kind.reasons.join("; and ");
  const answer = (state: string) =>
    stripeError(
      403,
      `This live request needs the founder's approval. Approving it would let ${app} ${allows}, for every customer. ${state} Until then every request of this kind from ${app} gets this answer.`,
      { code: "approval_required" }
    );
  const refusedUntil = await appKindRefusedUntil(c.env.DB, c.companyId, app, kind.kind);
  if (refusedUntil)
    return answer(
      `The founder said no to this kind of request; it isn't asked about again until ${dayText(refusedUntil)} (they can still allow it in the Payments section). Change the app so it doesn't need it, or ask the founder in chat.`
    );
  const open = [...c.sql.exec(
    `SELECT id, payload FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ? AND json_extract(payload, '$._app') = ? AND json_extract(payload, '$._kind') = ? LIMIT 1`,
    STRIPE_APP_RULE_ACTION,
    app,
    kind.kind
  )][0] as any;
  if (open) {
    try {
      const p = JSON.parse(open.payload);
      p.asked = (Number(p.asked) || 1) + 1;
      c.sql.exec("UPDATE card SET payload = ? WHERE id = ? AND status = 'pending'", JSON.stringify(p), open.id);
    } catch {}
    return answer(`A card asks them (${open.id}).`);
  }
  const live = await getAccount(c.env.DB, c.companyId, "live");
  const example = await describeHeld(c.env, live?.account_id || null, held);
  const out = createCard(
    c.sql,
    c.slug,
    {
      kind: "decision",
      title: `Your app ${app} wants to ${allows}`.slice(0, 120),
      body: `Allow ${app} to ${allows}, for every customer? This is for this app, including future versions of it, until you revoke it in the Payments section. Nothing was sent for the requests so far.`,
      payload: {
        allows,
        example: `${held.method} ${held.path}${held.query}\n${example.join("\n")}`,
        asked: 1,
        _action: STRIPE_APP_RULE_ACTION,
        _app: app,
        _kind: kind.kind
      }
    },
    "operator",
    { allowAction: true }
  );
  if ("error" in out) return answer(`No card can be added now (${out.error}).`);
  c.onCard?.();
  return answer(`A card now asks them (${out.card.id}).`);
}

/** The AI's Stripe requests from bash (the in-process route): gated live
 *  requests become cards here, in the company DO. */
export function aiStripeHandler(o: { env: Env; companyId: string; sql: any; slug: () => string; onCard?: () => void }) {
  return (req: Request): Promise<Response> =>
    handleStripeApi(req, o.env, {
      via: "ai",
      companyId: o.companyId,
      approve: (held, holder) => askApproval({ sql: o.sql, env: o.env, companyId: o.companyId, slug: o.slug(), onCard: o.onCard }, held, holder)
    });
}

/** The founder-only card actions of payments (passed to decideCard by the
 *  company DO's founder handler only). */
export function stripeCardActions(o: { env: Env; sql: any; companyId: () => Promise<string | null>; stripe: CompanyStripe }): CardActions {
  const company = async () => {
    const id = await o.companyId();
    if (!id) throw new Error("This company isn't known here; try again from the dashboard.");
    return id;
  };
  return {
    // Send an approved live request once, with the key of whoever asked
    [STRIPE_LIVE_REQUEST_ACTION]: async (p) => {
      const h = p._req as HeldRequest | undefined;
      const ref = String(p._ref || "");
      const holder = String(p._holder || "");
      if (!h || !ref || !holder) return { error: "This card has no request.", close: true };
      const companyId = await company();
      // Sent before (an approval whose answer was lost): never again
      const sent = [...o.sql.exec("SELECT at FROM stripe_sent_request WHERE ref = ?", ref)][0] as any;
      if (sent) return { result: `Already sent once (${String(sent.at).slice(0, 16)} UTC); not sent again. Check your Stripe dashboard.` };
      const key = await o.stripe.keyOf(holder);
      if (!key) return { error: "The key that asked for this no longer exists (the app or live payments changed).", close: true };
      o.sql.exec("INSERT INTO stripe_sent_request (ref, at) VALUES (?, ?)", ref, new Date().toISOString());
      const res = await handleStripeApi(
        new Request(`https://${STRIPE_API_HOST}${h.path}${h.query || ""}`, {
          method: h.method,
          headers: {
            authorization: `Bearer ${key}`,
            "idempotency-key": `approval-${ref}`,
            ...(h.method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {})
          },
          body: h.method === "POST" ? h.body : undefined
        }),
        o.env,
        { via: holder.startsWith("app:") ? "app" : "ai", companyId, approved: true }
      );
      const j = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) return { error: `Not done: ${String(j?.error?.message || res.status).slice(0, 300)}`, close: true };
      return { result: `Done in live mode: ${[j?.object, j?.id].filter(Boolean).join(" ") || "ok"}.` };
    },
    // Open Stripe's verification for live payments
    [STRIPE_ONBOARD_ACTION]: async (p) => {
      const companyId = await company();
      const origin = webhookOrigin(o.env) || "https://openpolsia.com";
      const back = `${origin}/api/company/${companyId}/stripe/onboard`;
      const email = await o.env.DB.prepare(`SELECT u.email AS email FROM "user" u JOIN "company" c ON c.user_id = u.id WHERE c.id = ?`)
        .bind(companyId)
        .first<{ email: string }>()
        .catch(() => null);
      const r = await startLiveOnboarding(o.env, companyId, { country: String(p.country || ""), email: email?.email || undefined, returnUrl: back, refreshUrl: back });
      if ("error" in r) return { error: r.error, close: r.status === 403 };
      // The link goes to the founder's browser only (it opens it), never stored
      return { result: "Opened Stripe's verification. The Payments section shows when it's done.", reply: { url: r.url } };
    },
    // A kind of live request the founder allows for an app from now on
    [STRIPE_APP_RULE_ACTION]: async (p) => {
      const companyId = await company();
      const app = String(p._app || "");
      const kind = String(p._kind || "");
      if (!app || !kind) return { error: "This card has no request kind.", close: true };
      await allowAppKind(o.env.DB, companyId, app, kind);
      return { result: `${app} can send this kind of live request now. Revoke it any time in the Payments section.` };
    },
    // The founder said no: not asked about again for a while
    [STRIPE_APP_RULE_ACTION + CARD_REJECTED]: async (p) => {
      const app = String(p._app || "");
      const kind = String(p._kind || "");
      if (app && kind) await refuseAppKind(o.env.DB, await company(), app, kind, new Date(Date.now() + KIND_REFUSED_FOR_MS));
      return { result: "" };
    },
    // Live branding the founder approved
    [STRIPE_BRANDING_ACTION]: async (p) => {
      const companyId = await company();
      const row = await getAccount(o.env.DB, companyId, "live");
      if (!row) return { error: "Live payments aren't set up yet.", close: true };
      const r = await applyBranding(o.sql, o.env, companyId, "live", row.account_id, p as BrandingInput);
      return r.ok ? { result: "Your live Stripe pages and receipts use it now." } : { error: r.error, close: true };
    }
  };
}

// ---------- Branding ----------

interface BrandingInput {
  businessName?: string;
  icon?: string;
  logo?: string;
  primaryColor?: string;
  secondaryColor?: string;
  statementDescriptor?: string;
}

async function brandingImage(sql: any, env: Env, companyId: string, ref: string): Promise<{ bytes: Uint8Array; type: string; filename: string } | { error: string }> {
  const name = ref.trim().replace(/^\/+/, "").replace(/^docs\//, "");
  const doc = [...sql.exec("SELECT content FROM document WHERE title = ? ORDER BY created_at DESC LIMIT 1", name)][0] as any;
  const typeOf = (n: string) => (/\.png$/i.test(n) ? "image/png" : /\.jpe?g$/i.test(n) ? "image/jpeg" : /\.gif$/i.test(n) ? "image/gif" : "");
  const filename = name.split("/").pop() || "image";
  if (doc && isImageTitle(name)) {
    if (!typeOf(name)) return { error: `${name}: Stripe takes PNG, JPG or GIF.` };
    const bin = atob(String(doc.content).replace(/^data:[^,]*,/, ""));
    return { bytes: Uint8Array.from(bin, (c) => c.charCodeAt(0)), type: typeOf(name), filename };
  }
  const bad = filePathError(name);
  if (bad || !env.FILES) return { error: `No image named ${name} in the documents or company files.` };
  const obj = await env.FILES.get(`${companyId}/files/${name}`);
  if (!obj) return { error: `No image named ${name} in the documents or company files.` };
  if (!typeOf(name)) return { error: `${name}: Stripe takes PNG, JPG or GIF.` };
  if (obj.size > 512 * 1024) return { error: `${name} is over 512 KB; Stripe takes icons and logos up to 512 KB.` };
  return { bytes: new Uint8Array(await obj.arrayBuffer()), type: typeOf(name), filename };
}

function brandingError(input: BrandingInput): string | null {
  const color = (v?: string) => (v === undefined || /^#[0-9a-fA-F]{6}$/.test(v) ? null : `${v} isn't a colour like #1a2b3c.`);
  const d = input.statementDescriptor;
  return (
    color(input.primaryColor) ||
    color(input.secondaryColor) ||
    (d !== undefined && (!/^[\x20-\x7e]{5,22}$/.test(d) || !/[A-Za-z]/.test(d) || /[<>\\'"*]/.test(d)) ? "statementDescriptor: 5-22 latin characters with at least one letter, no < > \\ ' \" *." : null)
  );
}

async function applyBranding(sql: any, env: Env, companyId: string, mode: StripeMode, account: string, input: BrandingInput): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const branding: Record<string, string> = {};
    for (const k of ["icon", "logo"] as const) {
      if (!input[k]) continue;
      const img = await brandingImage(sql, env, companyId, input[k]!);
      if ("error" in img) return { ok: false, error: img.error };
      const f = await platformUpload(env, mode, account, { purpose: k === "icon" ? "business_icon" : "business_logo", ...img });
      branding[k] = f.id;
    }
    if (input.primaryColor) branding.primary_color = input.primaryColor;
    if (input.secondaryColor) branding.secondary_color = input.secondaryColor;
    await platformCall(env, mode, "POST", `/v1/accounts/${account}`, {
      ...(input.businessName ? { business_profile: { name: input.businessName } } : {}),
      ...(Object.keys(branding).length || input.statementDescriptor
        ? { settings: { ...(Object.keys(branding).length ? { branding } : {}), ...(input.statementDescriptor ? { payments: { statement_descriptor: input.statementDescriptor } } : {}) } }
        : {})
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Stripe refused it: ${String((e as Error)?.message || e).slice(0, 200)}` };
  }
}

// ---------- Tools ----------

/** The live account for the AI, in the same states as the dashboard's
 *  Payments section: taking payments can still mean "Live · Stripe needs
 *  details" or "Live · Payouts paused" (payments-panel.ts statusLine). */
export function liveModeText(s: Pick<PaymentsSummary, "live">): string {
  const { state, due, payoutsEnabled, disabledReason } = s.live;
  if (state === "none") return "not set up: setupPayments makes the card for the founder";
  if (state !== "ready") return `verifying with Stripe; still needed: ${due.join(", ") || "Stripe is checking"}`;
  const issues: string[] = [];
  if (due.length)
    issues.push(`Stripe needs details: ${due.join(", ")}. Ask the founder to add them with "Continue with Stripe" in the Payments section of the dashboard (the dashboard shows "Live · Stripe needs details"); until then Stripe may pause payments or payouts`);
  if (!payoutsEnabled)
    issues.push(`payouts are paused${disabledReason ? ` (${disabledReason.replace(/[._]/g, " ")})` : ""}: Stripe keeps the money until it pays out again (the dashboard shows "Live · Payouts paused")${due.length ? "; adding the details above lifts it" : "; usually while Stripe checks the account, and Stripe emails the founder if it needs anything"}`);
  return issues.length ? `taking real payments, but ${issues.join("; and ")}.` : "taking real payments";
}

export interface StripeToolsContext {
  sql: any;
  env?: Env;
  companyId: string;
  slug: () => string;
  apps?: CompanyApps;
  onDataChange?: (type: string) => void;
  /** An outside agent over MCP: the founder drives it, so what would wait
   *  for the founder's approval card is done directly (decision of 6
   *  December 2026) */
  founderDriving?: boolean;
}

/** stripeRequest (MCP only): Stripe's own API for this company, test or
 *  live, through the same proxy and keys as the AI's $STRIPE_KEY and
 *  $STRIPE_LIVE_KEY in justBash (same allowlist, stripped and refused
 *  parameters, rate limits and log). The founder drives the agent, so a
 *  live request that would wait for an approval card is sent at once
 *  (approved); the live refund caps still apply, and the founder still
 *  gets an email for every live refund (the webhook). */
export function stripeRequestTool(c: StripeToolsContext) {
  return tool({
    description:
      `Call Stripe's API for this company: the same paths and parameters as Stripe's docs (https://docs.stripe.com/api), on the company's own Stripe account. mode "test" uses test mode; "live" moves real money at once, with no card for the founder (connected agents act for the founder). Not there: accounts, transfers, payouts, application fees, webhook endpoints; OpenPolsia sets its fee itself. Live refunds: at most ${LIVE_REFUND_CAP.count} a day per company and about €500 a day per currency. Answers are Stripe's JSON (status and body).`,
    inputSchema: z.object({
      mode: z.enum(["test", "live"]),
      method: z.enum(["GET", "POST", "DELETE"]),
      path: z.string().describe('From /v1/, with a query string for GET if needed, e.g. "/v1/charges?limit=10"'),
      body: z
        .union([z.string(), z.record(z.string(), z.any())])
        .optional()
        .describe('POST parameters: form-encoded ("name=Box&metadata[a]=b") or an object ({"name": "Box", "metadata": {"a": "b"}})'),
      idempotencyKey: z.string().max(200).optional().describe("Stripe's Idempotency-Key: a retry with the same key is sent once")
    }),
    execute: async ({ mode, method, path, body, idempotencyKey }) => {
      const stripe = c.apps?.stripe;
      if (!c.env || !stripe?.available()) return { error: "Payments aren't available here." };
      if (!/^\/v1\/[A-Za-z0-9_\-/.]*(\?[^#\s]*)?$/.test(path) || path.includes("..")) return { error: 'path must start with /v1/, e.g. "/v1/products".' };
      if (body !== undefined && method !== "POST") return { error: "body is for POST only; give GET parameters in the path's query string." };
      const key = mode === "live" ? await stripe.aiLiveKey(true) : await stripe.aiKey(true);
      if (!key) return { error: mode === "live" ? "Live payments aren't set up: the founder verifies with Stripe first (setupPayments makes the card)." : "Payments aren't set up for this company yet. Try again in a minute." };
      const form = body === undefined ? "" : typeof body === "string" ? body : formParams(body).toString();
      const res = await handleStripeApi(
        new Request(`https://${STRIPE_API_HOST}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${key}`,
            ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
            ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {})
          },
          body: method === "POST" ? form : undefined
        }),
        c.env,
        { via: "ai", companyId: c.companyId, approved: true, logAs: `mcp_${mode}` }
      );
      const text = await res.text();
      let json: unknown = text;
      try {
        json = JSON.parse(text);
      } catch {}
      const stripped = res.headers.get("openpolsia-stripped-params");
      if (!res.ok) {
        const e = (json as any)?.error;
        return { error: `Stripe answered ${res.status}: ${String(e?.message || text).slice(0, 500)}`, status: res.status, ...(e?.code ? { code: e.code } : {}) };
      }
      return { status: res.status, mode, body: json, ...(stripped ? { strippedParams: stripped } : {}) };
    }
  });
}

/** This month in the brackets, in one line ("live: €150.00 this month ...") */
export function monthText(mode: StripeMode, l: MonthLine): string {
  const m = (n: number) => moneyText(n, l.currency);
  const head = `${mode}${mode === "test" ? " (no real money)" : ""}: ${m(l.revenue)} this month (${l.month})`;
  if (!l.tier) return `${head}. ${l.note || ""}`.trim();
  const t = l.tier;
  const next = t.next ? `; ${t.ratePercent}% until ${m(t.next.at)}, then ${t.next.ratePercent}%` : `; ${t.ratePercent}% from here on`;
  return `${head}: fee ${m(t.fee)} by the brackets (${t.effectivePercent}%)${next}. Stripe took 20%; the difference comes back early next month.`;
}
function pastMonthText(mode: StripeMode, l: FeeMonthLine): string {
  const m = (n: number) => moneyText(n, l.currency);
  return `${mode} ${l.month}: ${m(l.revenue)} revenue, fee ${m(l.fee)} by the brackets, ${m(l.refunded)} of Stripe's 20% came back`;
}

export function stripeTools(c: StripeToolsContext) {
  const ready = () => !!(c.env && c.apps?.stripe?.available());
  const off = { error: "Payments aren't available here." };

  return {
    stripeStatus: tool({
      description:
        "Where payments stand: test and live mode (live: verified with Stripe or not, what Stripe still needs), the keys you have in justBash, the apps that take payments, revenue (amounts in the currency's cents), recent payments (read from Stripe now, so also payments whose webhook event never arrived: use it when asked whether a payment came in), and the kinds of live requests the founder allowed or refused for apps.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!ready()) return off;
        const env = c.env!;
        // A row may be behind Stripe (charges switch on a moment later)
        for (const mode of STRIPE_MODES) {
          const row = await getAccount(env.DB, c.companyId, mode);
          if (row && isStale(row, 60_000)) await refreshAccount(env, c.companyId, mode).catch(() => null);
        }
        // Payments straight from Stripe too: webhook events may not have
        // arrived (a missing endpoint), and the AI is asked "did it come in?"
        const fromStripe = await syncRecentCharges(env, c.companyId, { minAgeMs: 15_000, timeoutMs: 5_000 });
        const s = await paymentsSummary(env, c.companyId);
        return {
          testMode: s.test.state === "none" ? "made on first use ($STRIPE_KEY or an app with \"stripe\")" : s.test.state === "ready" ? "ready" : `setting up (${s.test.due.join(", ") || "Stripe is checking"})`,
          liveMode: liveModeText(s),
          keys: { STRIPE_KEY: "test mode", ...(s.live.state !== "none" ? { STRIPE_LIVE_KEY: "live mode; money-moving changes wait for the founder's approval" } : {}) },
          apps: c.apps!.stripeApps(),
          revenue: s.revenue,
          feeNote: `fee: what OpenPolsia kept (read from Stripe where it says so, else about 20%), less what went back on refunds and in the monthly refunds; net is what goes to the founder. OpenPolsia's fee goes by the revenue in a calendar month (UTC): ${FEE_TEXT}. Stripe takes 20% of each payment; the difference goes back early the next month.`,
          ...(s.thisMonth.live.length || s.thisMonth.test.length
            ? { feeThisMonth: [...s.thisMonth.live.map((l) => monthText("live", l)), ...s.thisMonth.test.map((l) => monthText("test", l))] }
            : {}),
          ...(s.pastMonths.live.length || s.pastMonths.test.length
            ? { feeLastMonths: [...s.pastMonths.live.map((l) => pastMonthText("live", l)), ...s.pastMonths.test.map((l) => pastMonthText("test", l))] }
            : {}),
          recentPayments: s.recent,
          paymentsCheckedAtStripe: fromStripe.checked.length ? `now (${fromStripe.checked.join(", ")} mode${fromStripe.checked.length === 1 ? "" : "s"})` : "not now",
          ...(fromStripe.errors.length ? { paymentsCheckError: fromStripe.errors.join("; ") } : {}),
          // What the founder decided about apps' live requests that need approval
          appApprovals: {
            allowed: s.rules.map((r) => `${r.app} may ${r.allows} (${r.request}); the founder can revoke it${c.founderDriving ? ` (stripeRule kind ${r.id})` : ""}`),
            refused: s.refused.map((r) => `${r.app} may not ${r.allows} (${r.request}); not asked again until ${dayText(r.at)}, unless the founder allows it ${c.founderDriving ? `(stripeRule kind ${r.id})` : "in the Payments section"}`)
          }
        };
      }
    }),

    setupPayments: tool({
      description: `Ask the founder to verify their business with Stripe so the live apps take real payments: a card in their inbox that opens Stripe's verification (about ${ONBOARDING_MINUTES} minutes: name, date of birth, address, phone, bank account, what they sell).`,
      inputSchema: z.object({
        country: z.string().describe("Two-letter country of the founder's business (e.g. NL, DE, US); it can't change later. Ask the founder when you don't know it.")
      }),
      execute: async ({ country }) => {
        if (!ready()) return off;
        const env = c.env!;
        const cc = String(country || "").trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(cc)) return { error: "country must be two letters, like NL." };
        const row = await getAccount(env.DB, c.companyId, "live");
        if (row?.charges_enabled) {
          // Taking payments, but Stripe may still need details: no new card, the founder continues in the Payments section
          const live = liveModeText({ live: accountView(row) });
          return { done: true, note: live === "taking real payments" ? "This company already takes real payments." : `This company is ${live}` };
        }
        const open = [...c.sql.exec(`SELECT id FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, STRIPE_ONBOARD_ACTION)][0] as any;
        if (open) return { error: `The card is already waiting for the founder (${open.id}).` };
        const out = createCard(
          c.sql,
          c.slug(),
          {
            kind: "decision",
            title: `Take payments: verify with Stripe (about ${ONBOARDING_MINUTES} minutes)`,
            body: "Stripe needs a few details once before customers can pay you for real: your name, date of birth, address, phone, bank account, what you sell and a support phone. OpenPolsia's fee is 20% of the first €100 a month, less above (down to 5%); the rest goes to your bank.",
            payload: { country: cc, _action: STRIPE_ONBOARD_ACTION }
          },
          "operator",
          { allowAction: true }
        );
        if ("error" in out) return out;
        c.onDataChange?.("card");
        return { cardId: out.card.id, note: "The founder opens Stripe from the card. stripeStatus shows when it's done." };
      }
    }),

    stripeEvents: tool({
      description: "Stripe's recent events for this company (test and live) and how each was delivered to the apps that take them (status code, attempts, error).",
      inputSchema: z.object({
        app: z.string().optional().describe("Only deliveries to this app"),
        limit: z.number().int().min(1).max(50).optional()
      }),
      execute: async ({ app, limit }) => {
        if (!ready()) return off;
        const n = limit || 20;
        const { results } = await c.env!.DB.prepare("SELECT id, type, mode, received_at FROM stripe_event WHERE company_id = ? ORDER BY received_at DESC LIMIT ?")
          .bind(c.companyId, n)
          .all<{ id: string; type: string; mode: StripeMode; received_at: string }>();
        const deliveries = await listDeliveries(c.env!.DB, c.companyId, { app, limit: n });
        return {
          events: results,
          deliveries: deliveries.map((d) => ({
            event: d.event_id,
            type: d.type,
            app: d.app,
            env: d.env,
            status: d.status,
            httpStatus: d.last_status,
            attempts: d.attempts,
            ...(d.last_error ? { error: d.last_error } : {}),
            ...(d.manual ? { test: true } : {}),
            at: d.updated_at
          })),
          note: `Events are kept 7 days. A failed delivery is tried again after about 15 minutes, 1, 4 and 12 hours; appLogs shows what the app did.${results.length ? "" : " No events here doesn't mean no payments: stripeStatus (recentPayments) reads the latest charges straight from Stripe."}`
        };
      }
    }),

    stripeTestEvent: tool({
      description:
        "Send a Stripe test event to an app's preview webhook (test mode only): a recent test event of that type again (or by id). When there is none: payment_intent.succeeded, charge.succeeded, customer.created and product.created are made in test mode; checkout.session.completed, invoice.paid, customer.subscription.created/updated/deleted and charge.refunded are built from the latest real test object of that kind (a checkout from the app's own /buy, for example), signed like Stripe's. synthetic: true builds one even when a real event exists.",
      inputSchema: z.object({
        app: z.string(),
        type: z.string().optional().describe("Event type, e.g. checkout.session.completed"),
        eventId: z.string().optional(),
        synthetic: z.boolean().optional().describe("Build the event from the latest test object even when a real one exists")
      }),
      execute: async (input) => {
        if (!ready()) return off;
        return c.apps!.stripeTestEvent(input, c.slug());
      }
    }),

    stripeBranding: tool({
      description:
        "Brand the company's Stripe pages and receipts (Checkout, invoices, emails): business name, icon and logo (an image document like apps/site/images/logo.jpg, or a company file; PNG/JPG/GIF up to 512 KB), colours (#rrggbb) and the statement descriptor on bank statements (5-22 characters). " +
        (c.founderDriving ? "Test and live mode (once set up) change at once." : "Test mode changes at once; live mode (once set up) waits for the founder's approval as a card."),
      inputSchema: z.object({
        businessName: z.string().max(100).optional(),
        icon: z.string().optional().describe("Image document title or company file path (square)"),
        logo: z.string().optional().describe("Image document title or company file path (wide)"),
        primaryColor: z.string().optional(),
        secondaryColor: z.string().optional(),
        statementDescriptor: z.string().optional()
      }),
      execute: async (input) => {
        if (!ready()) return off;
        const env = c.env!;
        const why = brandingError(input);
        if (why) return { error: why };
        if (!Object.values(input).some((v) => v !== undefined && v !== "")) return { error: "Give at least one thing to change." };
        for (const k of ["icon", "logo"] as const) {
          if (!input[k]) continue;
          const img = await brandingImage(c.sql, env, c.companyId, input[k]!);
          if ("error" in img) return img;
        }
        await c.apps!.stripe.aiKey(true);
        const test = await getAccount(env.DB, c.companyId, "test");
        const results: Record<string, string> = {};
        if (test) {
          const r = await applyBranding(c.sql, env, c.companyId, "test", test.account_id, input);
          results.test = r.ok ? "updated" : r.error;
        }
        const live = await getAccount(env.DB, c.companyId, "live");
        if (live && c.founderDriving) {
          const r = await applyBranding(c.sql, env, c.companyId, "live", live.account_id, input);
          results.live = r.ok ? "updated" : r.error;
        } else if (live) {
          const out = createCard(
            c.sql,
            c.slug(),
            {
              kind: "decision",
              title: "Live payments: use this branding on your Stripe pages",
              body: "Your business name, statement descriptor and look on live Checkout pages, receipts and bank statements.",
              payload: { ...Object.fromEntries(Object.entries(input).filter(([, v]) => v)), _action: STRIPE_BRANDING_ACTION }
            },
            "operator",
            { allowAction: true }
          );
          results.live = "error" in out ? out.error : `waiting for the founder's approval (card ${out.card.id})`;
          if (!("error" in out)) c.onDataChange?.("card");
        }
        return { results };
      }
    })
  };
}
