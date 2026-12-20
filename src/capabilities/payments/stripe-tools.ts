// Payments for the AI and the founder (part 2 of Stripe Connect; the API,
// keys, accounts and webhooks are in stripe-connect.ts, stripe-proxy.ts and
// stripe-apps.ts):
//
// - The prompt's Payments section (paymentsPromptSection).
// - Tools: stripeStatus (where payments stand, revenue), setupPayments (a
//   founder-only card that opens Stripe's verification), stripeEvents (recent events and their
//   deliveries to apps), stripeTestEvent (a test event to a preview),
//   stripeBranding (name, icon, logo, colours, statement descriptor, support phone, email and page, website: test
//   directly, live through a founder card; directly for an outside agent
//   over MCP, which the founder drives), stripeRead and stripeWrite (MCP
//   only: Stripe's API in test or live mode with the AI's keys, GET, and
//   POST or DELETE; a live write waits for the founder's click on a
//   confirm link, stripe-approval-link.ts).
// - Live approval (which requests: liveApprovalNeeded in stripe-proxy.ts,
//   for the AI's live key and for apps' production keys): the request
//   becomes a founder-only card with the exact request and what it does in
//   plain words (amounts with their currency; for a refund, which payment);
//   approving sends it once, with the key of whoever asked. A record per
//   card (stripe_sent_request) makes sure a second approval never sends it
//   again, even after Stripe's 24-hour idempotency window.

import { tool } from "ai";
import { z } from "zod/v4";
import type { Env } from "../../platform/types";
import { createCard, CARD_REJECTED, type CardActions } from "../../platform/cards";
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
  type FeeMonthLine,
  type MonthLine
} from "./stripe-connect";
import { BIG_VOLUME_TEXT, FEE_BPS, flatFeeOn, feeText, feeTextNow } from "./fee";
import { BRACKETS_TEXT, bracketNote } from "./fee-tiers";
import { handleStripeApi, stripeError, whyNotLive, LIVE_REFUND_CAP, type HeldRequest, type ApprovalKind } from "./stripe-proxy";
import { sellsOnly } from "./stripe-sell";
import { isImageTitle } from "../files/images";
import { filePathError } from "../files/files";
import { moneyText as money } from "./stripe-connect";
import type { CompanyApps } from "../hosting/apps";
import type { CompanyStripe } from "./stripe-apps";
import { DEFAULT_BRAND, companyBrand, linkSite } from "../../platform/brand";
import { emailVerified } from "../../platform/invite-why";
import { localMethodsNote, localMethodsOn } from "./stripe-local-methods";
import { isSharing, sharingBlocker } from "./stripe-sharing";
import { liveAccountIdOf, makeOwnerAccount, onlyItsOwner, ownerAccountCandidate, sellerError, sharedOn, sharedView, supportPhoneOf } from "./stripe-owner";
import { SETUP_LINK_DAYS, cleanClient, clientEmailRefusal, clientOf, prepareOwnName, setupRefusal, startClientSetup } from "./stripe-client-setup";
import { countryName, stripeCountryFor, stripeCountryRefusal } from "./stripe-countries";
import { NO_STRIPE_HINT, noStripeIn } from "./no-stripe";

export const STRIPE_LIVE_REQUEST_ACTION = "stripe_live_request";
export const STRIPE_ONBOARD_ACTION = "stripe_onboard";
export const STRIPE_BRANDING_ACTION = "stripe_branding_live";
export const STRIPE_APP_RULE_ACTION = "stripe_app_rule";
/** This company's verified, unused account becomes the founder's own
 *  (stripe-owner.ts) */
export const STRIPE_OWNER_ACCOUNT_ACTION = "stripe_owner_account";
/** A payment link on it made or switched off, the old way (before 17 Dec
 *  2026): a card still open closes; live requests go as any other now */
export const STRIPE_SHARED_LINK_ACTION = "stripe_shared_link";
/** Every card that touches the live Stripe account, which is the owner's
 *  identity (members.ts): only the owner approves or edits these; anyone
 *  else with decideCard may only reject them. A transfer closes the open
 *  ones (mcp-members.ts afterTransfer). */
export const STRIPE_OWNER_ACTIONS = [STRIPE_LIVE_REQUEST_ACTION, STRIPE_ONBOARD_ACTION, STRIPE_APP_RULE_ACTION, STRIPE_BRANDING_ACTION, STRIPE_OWNER_ACCOUNT_ACTION, STRIPE_SHARED_LINK_ACTION];
/** What Stripe's verification asks an individual (measured in test mode:
 *  16 fields) takes about this long. */
export const ONBOARDING_MINUTES = 5;

// ---------- The prompt ----------

// ---------- Live approval ----------

/** Every parameter of a held request, as the proxy forwards it: the query
 *  string's and the body's (a POST may have both). */
export function heldParams(held: Pick<HeldRequest, "query" | "body">): URLSearchParams {
  return new URLSearchParams([String(held.query || "").replace(/^\?/, ""), String(held.body || "")].filter(Boolean).join("&"));
}

/** A parameter's name in parts, as Stripe reads it: a[b][c], [a][b][c] and a[b][][c] are the same */
const partsOf = (name: string) =>
  name
    .split(/[[\]]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
/** The parameters with each name spelled one way, so get("payment_intent") finds [payment_intent] too */
const plainNames = (params: URLSearchParams): URLSearchParams =>
  new URLSearchParams([...params].map(([k, v]) => [partsOf(k).map((t, i) => (i ? `[${t}]` : t)).join(""), v]));
/** A refund's currency is the payment's, never the request's: the payment it names, or null */
export const refundedId = (path: string | undefined, params: URLSearchParams): string | null => {
  const p = plainNames(params);
  return path === "/v1/refunds" ? p.get("payment_intent") || p.get("charge") : null;
};

/** One amount of a held request as the founder reads it, or null when the
 *  parameter isn't one. Every name with "amount" in it counts
 *  (unit_amount_decimal, custom_unit_amount[preset]), and a customer's
 *  balance, except in metadata: that is the caller's own text, so it could
 *  show an amount nobody pays. A price by its id counts too: its amount isn't
 *  in the request, and the founder should see that.
 *  Its currency: the one it is listed under (currency_options[usd]), else the
 *  nearest one beside or above it (line_items[0][price_data][currency]), else
 *  the request's (or the refunded payment's). With a quantity beside or above it, "x 3" behind it.
 *  Anything unclear (two currencies, none, no whole number) stays as it was
 *  sent: never a guess. known: it has its currency. */
export function amountShown(params: URLSearchParams, name: string, value: string, currency: string): { text: string; known: boolean } | null {
  const parts = partsOf(name);
  const name1 = parts[parts.length - 1] || "";
  const byId = (name1 === "price" || name1 === "plan") && !!value;
  if (parts.includes("metadata") || (!byId && (!/\d/.test(value) || !(name1 === "balance" || parts.some((t) => /(^|_)amount(_|$)/.test(t)))))) return null;
  const all = [...params].map(([k, v]) => ({ at: partsOf(k).join("\n"), v }));
  // What stands at `last` beside the amount, or above it, the nearest first
  const nearest = (last: string[], to: number): string[] => {
    for (let i = parts.length - 1; i >= to; i--) {
      const at = last.map((l) => [...parts.slice(0, i), l].join("\n"));
      const found = [...new Set(all.filter((p) => at.includes(p.at)).map((p) => p.v.trim().toLowerCase()))];
      if (found.length) return found;
    }
    return [];
  };
  const option = parts.lastIndexOf("currency_options");
  // An amount in price_data or fixed_amount has its own currency at Stripe: never the request's
  const own = Math.max(parts.lastIndexOf("price_data"), parts.lastIndexOf("fixed_amount"));
  const curs = option >= 0 ? [parts[option + 1] || ""] : nearest(["currency"], own >= 0 ? own + 1 : 1);
  const cur = curs.length ? (curs.length === 1 ? curs[0] : "") : own >= 0 ? "" : currency.toLowerCase();
  const many = nearest(["quantity", "quantity_decimal"], 0);
  const times = !many.length || (many.length === 1 && many[0] === "1") ? "" : ` x ${many.join(" or ")}`;
  if (byId) return { text: `${value}${times} (its amount isn't in this request)`, known: false };
  const known = /^[a-z]{3}$/.test(cur) && /^-?\d{1,15}(\.0+)?$/.test(value);
  return { text: (known ? money(Number(value), cur) : `${value} (cents, in the payment's currency)`) + times, known };
}

/** One line for the founder, whatever the caller sent: control characters
 *  (a newline in a parameter could fake a line, like "amount = €1.00") are
 *  shown as \uXXXX escapes. */
export const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** What a held request does, in plain lines for the founder: amounts with
 *  their currency, and for a refund which payment and what it was. */
export async function describeHeld(env: Env, account: string | null, held: HeldRequest): Promise<string[]> {
  return (await describeHeldWithCurrency(env, account, held)).lines;
}

/** describeHeld, and the currency of its amounts (the request's own, or
 *  the refunded payment's; "" when none is known). */
export async function describeHeldWithCurrency(env: Env, account: string | null, held: HeldRequest): Promise<{ lines: string[]; currency: string }> {
  const params = heldParams(held);
  const lines: string[] = [];
  const plain = plainNames(params);
  const id = refundedId(held.path, params);
  let currency = id ? "" : plain.get("currency") || "";
  if (id && account) {
    const pi = plain.get("payment_intent");
    if (/^[A-Za-z0-9_]+$/.test(id)) {
      try {
        const o = await platformCall(env, "live", "GET", `/v1/${pi ? "payment_intents" : "charges"}/${id}`, undefined, { account });
        currency = String(o.currency || currency);
        const paid = Number(pi ? o.amount_received ?? o.amount : o.amount_captured ?? o.amount) || 0;
        const amount = plain.get("amount");
        lines.push(
          `Refund ${amount ? money(Number(amount), currency) : `the full ${money(Math.max(0, paid - (Number(o.amount_refunded) || 0)), currency)}`} of payment ${id} (${money(paid, currency)}${o.description ? `, ${String(o.description).slice(0, 80)}` : ""}).`
        );
      } catch {
        lines.push(`Refund of payment ${id} (its details couldn't be read).`);
      }
    }
  }
  if (held.method === "POST" && /^\/v1\/(coupons|promotion_codes)$/.test(held.path)) lines.push(...couponLines(held.path, plain));
  for (const [k, v] of params) {
    const amount = amountShown(params, k, v, currency);
    lines.push(`${k} = ${amount?.known ? amount.text : v}`);
  }
  return { lines: lines.length ? lines.map(oneLine) : ["(no parameters)"], currency: oneLine(currency).slice(0, 10) };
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
  /** Over MCP: the origin its confirm link goes to (the card names that host) */
  linkOrigin?: string;
}

/** A held live request: its card (one per identical request and key) and
 *  the Stripe-shaped 403 the caller gets. */
export async function askApproval(c: ApprovalContext, held: HeldRequest, holder: string, kind?: ApprovalKind): Promise<Response> {
  // An app's request: never a card per request (every visitor would make
  // one); its kind is asked about once
  if (holder.startsWith("app:")) return askKindApproval(c, held, holder, kind || { kind: `${held.method} ${held.path}: this request`, reasons: ["this request"] });
  const out = await holdLiveRequest(c, held, holder, "ai");
  if ("error" in out) return stripeError(out.status, out.error, out.status === 429 ? { code: "approval_required" } : {});
  return stripeError(
    403,
    `This live request needs the founder's approval: it is waiting on a card (${out.cardId}) and runs once when they approve. Don't send it again.`,
    { code: "approval_required" }
  );
}

/** A live request held for the founder: its card (one per identical
 *  request and key; an open one is reused). via "mcp": a connected agent's
 *  stripeWrite, approved only by the founder's confirm link
 *  (stripe-approval-link.ts). */
export async function holdLiveRequest(
  c: ApprovalContext,
  held: HeldRequest,
  holder: string,
  via: "ai" | "mcp"
): Promise<{ cardId: string; existing: boolean } | { error: string; status: number }> {
  const same = ([...c.sql.exec(`SELECT id, payload FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, STRIPE_LIVE_REQUEST_ACTION)] as any[]).find((row) => {
    try {
      const p = JSON.parse(row.payload);
      return p._holder === holder && JSON.stringify(p._req) === JSON.stringify(held);
    } catch {
      return false;
    }
  });
  if (same) return { cardId: same.id, existing: true };
  if (held.body.length + held.query.length > 3000) return { error: "This live request is too large to ask the founder about. Split it up.", status: 400 };
  const live = await liveAccountIdOf(c.env, c.companyId, () => onlyItsOwner(c.env.DB, c.sql, c.companyId));
  const { lines: what, currency } = await describeHeldWithCurrency(c.env, live, held);
  const who = via === "mcp" ? "Your connected agent" : holder.startsWith("app:") ? `Your app ${holder.split(":")[1]}` : "The AI";
  const out = createCard(
    c.sql,
    c.slug,
    {
      kind: "decision",
      title: `Live payments: approve ${held.method} ${held.path}`.slice(0, 120),
      body: `${who} wants to send this to your live Stripe account (real money or real prices). It runs once when you ${via === "mcp" ? `confirm it on ${linkSite(c.linkOrigin).host}` : "approve"}.`,
      payload: {
        request: `${held.method} ${held.path}${held.query}`,
        what: what.join("\n"),
        _action: STRIPE_LIVE_REQUEST_ACTION,
        _req: held,
        _holder: holder,
        // The currency of its amounts (the confirm page shows them with it)
        _currency: currency,
        _ref: crypto.randomUUID(),
        ...(via === "mcp" ? { _via: "mcp" } : {})
      }
    },
    via === "mcp" ? "mcp" : "operator",
    { allowAction: true }
  );
  if ("error" in out) return { error: `This live request needs the founder's approval, but no card can be added now: ${out.error}`, status: 429 };
  c.onCard?.();
  return { cardId: out.card.id, existing: false };
}

/** A card about the founder's own account (stripe-owner.ts): decided only by
 *  their confirm link; an open one with the same content is reused. */
function ownerAccountCard(c: StripeToolsContext, action: string, title: string, body: string, payload: Record<string, unknown>): { cardId: string; existing: boolean } | { error: string } {
  const key = JSON.stringify(payload);
  const open = ([...c.sql.exec(`SELECT id, payload FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, action)] as any[]).find((row) => {
    try {
      return JSON.parse(row.payload)._key === key;
    } catch {
      return false;
    }
  });
  if (open) return { cardId: open.id, existing: true };
  if (key.length > 4000) return { error: "This is too long to ask the founder about: shorten the texts." };
  const out = createCard(c.sql, c.slug(), { kind: "decision", title: title.slice(0, 120), body, payload: { ...payload, _key: key, _ref: crypto.randomUUID(), _action: action } }, "mcp", { allowAction: true });
  if ("error" in out) return out;
  c.onDataChange?.("card");
  return { cardId: out.card.id, existing: false };
}

/** What the agent gets for a card that waits for the founder's confirm link. */
async function waitsForFounder(c: StripeToolsContext, card: { cardId: string; existing: boolean }, request: string) {
  const link = c.approvalLink ? await c.approvalLink(card.cardId).catch(() => ({ error: "No confirm link could be made now." })) : { error: "No confirm link from here." };
  return {
    waitingForFounder: true,
    cardId: card.cardId,
    ...("url" in link ? { approvalUrl: link.url, expiresInMinutes: link.expiresInMinutes, ...(link.approvals ? { approvals: link.approvals } : {}) } : {}),
    request,
    note: `${card.existing ? "This was already waiting for the founder; nothing new was made. " : ""}Not done yet: it waits for the founder. ${
      "url" in link
        ? `Give them this link (one use, ${link.expiresInMinutes} minutes) and say in one line what it does; they open it signed in to ${linkSite(link.url).brand.name} and click Confirm. Confirming needs their passkey; it also waits on their approvals page${link.approvals ? ` (${link.approvals.inbox})` : ""} for 7 days.`
        : `${link.error} decideApproval approve with this card id gives the founder a confirm link.`
    } listApprovals with decided: true shows the result.`
  };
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
  const live = await liveAccountIdOf(c.env, c.companyId, () => onlyItsOwner(c.env.DB, c.sql, c.companyId));
  const example = await describeHeld(c.env, live, held);
  const out = appRuleCard(c, { app, kind: kind.kind, allows, example: `${held.method} ${held.path}${held.query}\n${example.join("\n")}` });
  if ("error" in out) return answer(`No card can be added now (${out.error}).`);
  return answer(`A card now asks them (${out.cardId}).`);
}

/** A card asking the founder to allow a kind of live request for an app:
 *  the open one for that app and kind, else a new one. Approving it is
 *  link-only over MCP (stripe-approval-link.ts); via "mcp": stripeRule
 *  allow asked for a kind the founder refused before. */
export function appRuleCard(
  c: { sql: any; slug: string; onCard?: () => void },
  o: { app: string; kind: string; allows: string; example?: string; via?: "mcp" }
): { cardId: string; existing: boolean } | { error: string } {
  const open = [...c.sql.exec(
    `SELECT id FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ? AND json_extract(payload, '$._app') = ? AND json_extract(payload, '$._kind') = ? LIMIT 1`,
    STRIPE_APP_RULE_ACTION,
    o.app,
    o.kind
  )][0] as any;
  if (open) return { cardId: open.id, existing: true };
  const out = createCard(
    c.sql,
    c.slug,
    {
      kind: "decision",
      title: `Your app ${o.app} wants to ${o.allows}`.slice(0, 120),
      body: `Allow ${o.app} to ${o.allows}, for every customer? This is for this app, including future versions of it, until you revoke it in the Payments section. ${
        o.via === "mcp" ? "You refused it before; your connected agent asks to allow it again." : "Nothing was sent for the requests so far."
      }`,
      payload: { allows: o.allows, ...(o.example ? { example: o.example } : {}), asked: 1, _action: STRIPE_APP_RULE_ACTION, _app: o.app, _kind: o.kind },
    },
    o.via === "mcp" ? "mcp" : "operator",
    { allowAction: true }
  );
  if ("error" in out) return out;
  c.onCard?.();
  return { cardId: out.card.id, existing: false };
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
        { via: holder.startsWith("app:") ? "app" : "ai", companyId, approved: true, alone: () => onlyItsOwner(o.env.DB, o.sql, companyId), ...(p._via === "mcp" ? { logAs: "mcp_live" } : {}) }
      );
      const j = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) return { error: `Not done: ${String(j?.error?.message || res.status).slice(0, 300)}`, close: true };
      return { result: `Done in live mode: ${[j?.object, j?.id].filter(Boolean).join(" ") || "ok"}.` };
    },
    // This company's account becomes the founder's own, for all their companies
    [STRIPE_OWNER_ACCOUNT_ACTION]: async (p) => {
      const companyId = await company();
      if (!(await onlyItsOwner(o.env.DB, o.sql, companyId))) return { error: "Somebody else is or was in this company: use the account of one only you are in.", close: true };
      const owner = await o.env.DB.prepare(`SELECT u.id AS id, u.email AS email FROM "user" u JOIN "company" c ON c.user_id = u.id WHERE c.id = ?`).bind(companyId).first<{ id: string; email: string }>();
      if (!owner?.email) return { error: "The company's owner isn't known here.", close: true };
      const r = await makeOwnerAccount(o.env, { companyId, userId: owner.id, seller: String(p._seller || ""), supportEmail: owner.email, supportPhone: supportPhoneOf(p._phone) || null });
      if ("error" in r) return { error: r.error, close: true };
      return { result: `Done: every company only you are in takes real payments on this account now, with ${String(p._seller)} as the seller and nothing to set up.${r.phone ? ` Customers see support phone ${r.phone}.` : ""}` };
    },
    // Made before 17 Dec 2026: live requests on it are ordinary ones now
    [STRIPE_SHARED_LINK_ACTION]: async () => ({ error: "This kind of card is gone: ask your agent to send the request again (stripeWrite live).", close: true }),
    // Open Stripe's verification for live payments
    [STRIPE_ONBOARD_ACTION]: async (p) => {
      const companyId = await company();
      if (p._for_email && (await isSharing(o.env.DB, companyId))) return { error: (await sharingBlocker(o.env.DB, companyId)) || "Not now.", close: true };
      const origin = webhookOrigin(o.env) || "https://openpolsia.com";
      const back = `${origin}/api/company/${companyId}/stripe/onboard`;
      const owner = await o.env.DB.prepare(`SELECT u.id AS id, u.email AS email, u.name AS name FROM "user" u JOIN "company" c ON c.user_id = u.id WHERE c.id = ?`)
        .bind(companyId)
        .first<{ id: string; email: string | null; name: string | null }>()
        .catch(() => null);
      // In the client's name (setupPayments for): their link by email, never to the founder
      if (typeof p._for_email === "string" && p._for_email) {
        if (!owner?.email) return { error: "The company's owner isn't known here.", close: true };
        const brand = await companyBrand(o.env.DB, companyId);
        // The client's link on the company's own brand (openpolsia.com or firmkit.ai), this deployment otherwise
        const site = new URL(origin).host === DEFAULT_BRAND.siteDomain ? `https://${brand.siteDomain}` : origin;
        const r = await startClientSetup(o.env, companyId, {
          country: String(p.country || ""),
          email: p._for_email,
          name: typeof p._for_name === "string" ? p._for_name : null,
          invitedBy: { id: owner.id, email: owner.email, name: owner.name, verified: await emailVerified(o.env.DB, owner.id) },
          origin: site
        });
        if ("error" in r) return { error: r.error, close: r.status === 409 };
        return {
          result: `${r.emailed ? `We emailed ${r.to} the link to Stripe's verification` : `The email to ${r.to} didn't go out: setupPayments for them again in a while`} (it works until ${r.expiresAt.slice(0, 10)}). The payments are in their name, on a Stripe account made for them${r.replaced ? " (the earlier one, never finished, is closed)" : ""}; you don't see their details. stripeStatus shows when Stripe has them.`
        };
      }
      // In the founder's own name: read fresh; not over a client's form they
      // opened or Stripe verified; an account made for a client is replaced
      const own = await prepareOwnName(o.env, companyId);
      if ("error" in own) return { error: own.error, close: own.status === 409 };
      const r = await startLiveOnboarding(o.env, companyId, { country: String(p.country || ""), email: owner?.email || undefined, returnUrl: back, refreshUrl: back, replaces: own.replaces });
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
      return { result: `${app} can send this kind of live request now. Revoke it any time with decideApproval stopAllowing.` };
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
  /** Whom customers can reach, on receipts and Checkout. "" clears the email
   *  or page; Stripe refuses that for the phone ("cannot be unset").
   *  Stripe's reuse of the founder's details copies them from their other
   *  company's account. */
  supportPhone?: string;
  supportEmail?: string;
  supportUrl?: string;
  website?: string;
}

/** The public details and their names in Stripe's business_profile. */
const PUBLIC_DETAILS = { supportPhone: "support_phone", supportEmail: "support_email", supportUrl: "support_url", website: "url" } as const;
type PublicDetail = keyof typeof PUBLIC_DETAILS;

/** What was really given: an empty value counts only where it clears. */
function givenBranding(input: BrandingInput): BrandingInput {
  return Object.fromEntries(Object.entries(input).filter(([k, v]) => v !== undefined && (v !== "" || k === "supportEmail" || k === "supportUrl")));
}

/** What customers see of an account at Stripe. */
function publicDetails(a: any): Record<string, string | null> {
  const b = a?.business_profile || {};
  return {
    businessName: b.name || null,
    ...Object.fromEntries(Object.entries(PUBLIC_DETAILS).map(([k, at]) => [k, b[at] || null])),
    statementDescriptor: a?.settings?.payments?.statement_descriptor || null
  };
}

const webAddress = (v: string): boolean => {
  try {
    const u = new URL(v);
    return /^https?:$/.test(u.protocol) && u.hostname.includes(".") && !u.username && !u.password && v.length <= 500;
  } catch {
    return false;
  }
};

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
  const bad = (k: PublicDetail, ok: (v: string) => boolean, why: string) => (input[k] && !ok(input[k]!) ? `${k}: ${why}` : null);
  return (
    bad("supportPhone", (v) => /^\+[0-9][0-9 ().-]{5,24}$/.test(v), 'a phone number with its country, like +31 20 123 4567.') ||
    (input.supportPhone === "" ? "supportPhone: Stripe doesn't let it be cleared once set (\"cannot be unset\"): give the number to show instead." : null) ||
    bad("supportEmail", (v) => v.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v), 'an email address ("" clears it).') ||
    bad("supportUrl", webAddress, 'a web address like https://example.com/help ("" clears it).') ||
    (input.website === "" ? "website: it can be changed, not cleared: Stripe needs one." : null) ||
    bad("website", webAddress, "a web address like https://example.com.") ||
    color(input.primaryColor) ||
    color(input.secondaryColor) ||
    (d !== undefined && (!/^[\x20-\x7e]{5,22}$/.test(d) || !/[A-Za-z]/.test(d) || /[<>\\'"*]/.test(d)) ? "statementDescriptor: 5-22 latin characters with at least one letter, no < > \\ ' \" *." : null)
  );
}

async function applyBranding(sql: any, env: Env, companyId: string, mode: StripeMode, account: string, input: BrandingInput): Promise<{ ok: true; now: Record<string, string | null> } | { ok: false; error: string }> {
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
    const profile: Record<string, string> = input.businessName ? { name: input.businessName } : {};
    for (const [k, at] of Object.entries(PUBLIC_DETAILS)) if (input[k as PublicDetail] !== undefined) profile[at] = input[k as PublicDetail]!;
    const a = await platformCall(env, mode, "POST", `/v1/accounts/${account}`, {
      ...(Object.keys(profile).length ? { business_profile: profile } : {}),
      ...(Object.keys(branding).length || input.statementDescriptor
        ? { settings: { ...(Object.keys(branding).length ? { branding } : {}), ...(input.statementDescriptor ? { payments: { statement_descriptor: input.statementDescriptor } } : {}) } }
        : {})
    });
    return { ok: true, now: publicDetails(a) };
  } catch (e) {
    return { ok: false, error: `Stripe refused it: ${String((e as Error)?.message || e).slice(0, 200)}` };
  }
}

// ---------- Tools ----------

/** The live account for the AI, in the same states as the dashboard's
 *  Payments section: taking payments can still mean "Live · Stripe needs
 *  details" or "Live · Payouts paused" (payments-panel.ts statusLine). */
export function liveModeText(s: Pick<PaymentsSummary, "live">): string {
  const { state, due, payoutsEnabled, disabledReason, detailsSubmitted } = s.live;
  if (state === "none") return "not set up: setupPayments makes the card for the founder";
  // Most live accounts stopped here: the founder opened Stripe's form and
  // never finished it (Firmkit company files: research/drop-off.md). Say whose move it is.
  if (state !== "ready" && !detailsSubmitted)
    return `not finished: Stripe's form was never completed${due.length ? ` (still needed: ${due.join(", ")})` : ""}, so nobody can pay for real. setupPayments opens the form again where it was left off (a new card for the founder; with for, an email to the client that liveInNameOf names): offer it now, about ${ONBOARDING_MINUTES} minutes`;
  if (state !== "ready") return `Stripe is checking the founder's details; still needed: ${due.join(", ") || "nothing named yet"}`;
  const issues: string[] = [];
  if (due.length)
    issues.push(`Stripe needs details: ${due.join(", ")}. setupPayments gives the founder Stripe's form to add them; until then Stripe may pause payments or payouts`);
  if (!payoutsEnabled)
    issues.push(`payouts are paused${disabledReason ? ` (${disabledReason.replace(/[._]/g, " ")})` : ""}: Stripe keeps the money until it pays out again${due.length ? "; adding the details above lifts it" : "; usually while Stripe checks the account, and Stripe emails the founder if it needs anything"}`);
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
   *  December 2026), except live Stripe writes (stripeWrite) */
  founderDriving?: boolean;
  /** stripeWrite over MCP: a confirm link for a held live request's card
   *  (stripe-approval-link.ts makeApprovalLink), for the founder only */
  approvalLink?: (cardId: string) => Promise<{ url: string; expiresInMinutes: number; approvals?: { pending: number; inbox: string } } | { error: string }>;
  /** The origin approvalLink's links go to (the connection's issuer) */
  linkOrigin?: string;
}

/** One request to Stripe's own API for this company (MCP only: stripeRead
 *  sends GET, stripeWrite POST and DELETE), test or live, through the same
 *  proxy and keys as the AI's $STRIPE_KEY and $STRIPE_LIVE_KEY in justBash
 *  (same allowlist, stripped and refused parameters, rate limits and log).
 *  Test mode and live reads (GET) are sent at once. Every live write (POST,
 *  DELETE) waits for the founder (decision of 6 December 2026, for the
 *  connector directories): after the proxy's own checks (and the live
 *  refund cap) it becomes a card holding the exact request, and the answer
 *  has a one-use confirm link that only the founder, signed in, can use
 *  (stripe-approval-link.ts). The model can't approve it (decideCard gives
 *  a link too, mcp-apps.ts). */
async function sendStripeRequest(
  c: StripeToolsContext,
  { mode, method, path, body, idempotencyKey }: { mode: StripeMode; method: "GET" | "POST" | "DELETE"; path: string; body?: string | Record<string, any>; idempotencyKey?: string }
) {
  const stripe = c.apps?.stripe;
  if (!c.env || !stripe?.available()) return { error: "Payments aren't available here." };
  if (!/^\/v1\/[A-Za-z0-9_\-/.]*(\?[^#\s]*)?$/.test(path) || path.includes("..")) return { error: 'path must start with /v1/, e.g. "/v1/products".' };
  if (body !== undefined && method !== "POST") return { error: "body is for POST only: a DELETE sends none." };
  const key = mode === "live" ? await stripe.aiLiveKey(true) : await stripe.aiKey(true);
  if (!key) return { error: mode === "live" ? await whyNotLive(c.env, c.companyId, "Live payments aren't set up: the founder verifies with Stripe first (setupPayments makes the card).") : "Payments aren't set up for this company yet. Try again in a minute." };
  const form = body === undefined ? "" : typeof body === "string" ? body : formParams(body).toString();
  // A live write: held for the founder (a card), never sent from here
  const holds = mode === "live" && method !== "GET";
  let held: { cardId: string; existing: boolean } | null = null;
  // It only puts something on sale: the founder's click, without a passkey
  let sells = false;
  // The founder's own account for a company only they are in (stripe-owner.ts): the company's own record of who was in it
  const alone = () => onlyItsOwner(c.env!.DB, c.sql, c.companyId);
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
    holds
      ? {
          via: "ai",
          companyId: c.companyId,
          logAs: "mcp_live",
          holdLiveWrites: true,
          alone,
          approve: async (h, holder) => {
            const out = await holdLiveRequest({ sql: c.sql, env: c.env!, companyId: c.companyId, slug: c.slug(), onCard: () => c.onDataChange?.("card"), linkOrigin: c.linkOrigin }, h, holder, "mcp");
            if ("error" in out) return stripeError(out.status, out.error);
            held = out;
            sells = sellsOnly(h);
            return stripeError(403, "Waiting for the founder's approval.", { code: "approval_required" });
          }
        }
      : { via: "ai", companyId: c.companyId, logAs: `mcp_${mode}`, alone }
  );
  if (held) {
    const { cardId, existing } = held as { cardId: string; existing: boolean };
    const link = c.approvalLink ? await c.approvalLink(cardId).catch(() => ({ error: "No confirm link could be made now." })) : { error: "No confirm link from here." };
    return {
      waitingForFounder: true,
      cardId,
      ...("url" in link ? { approvalUrl: link.url, expiresInMinutes: link.expiresInMinutes, ...(link.approvals ? { approvals: link.approvals } : {}) } : {}),
      request: `${method} ${path.split("?")[0]}`,
      note: `${existing ? "This exact request was already waiting for the founder; nothing new was made. " : ""}Not sent: a live ${method} waits for the founder's approval. ${
        "url" in link
          ? `Give the founder this link (one use, ${link.expiresInMinutes} minutes): they open it signed in to ${linkSite(link.url).brand.name}, check exactly what is sent and click Confirm; then it runs once. ${sells ? "It only puts something on sale, so it needs no passkey" : "Confirming needs their passkey"}; it also waits on their approvals page${link.approvals ? ` (${link.approvals.inbox})` : ""} for 7 days.`
          : `${link.error} decideApproval approve with this card id gives the founder a confirm link.`
      } Say in one line what it does (amount and currency, who). Don't send it again; listApprovals with decided: true shows its result once the founder confirmed it.`
    };
  }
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

const STRIPE_NOT_THERE = "Not there: accounts, transfers, payouts, application fees, webhook endpoints.";
/** The founder's own account, shared by their solo companies (stripe-owner.ts):
 *  a prompt rule, no check (Jan, 17 Dec 2026: it is all the founder's) */
const STRIPE_SHARED_RULE =
  "Live mode may be the founder's own Stripe account, shared by their other solo companies: only read and change this company's objects (metadata openpolsia_company), and limit coupons to this company's products (applies_to), since promotion codes work across the whole account.";

/** stripeRead (MCP only): GET on Stripe's API, test or live, at once. No
 *  method parameter, and no other keys (strict): a POST or a body is
 *  refused, never sent as a read. */
export function stripeReadTool(c: StripeToolsContext) {
  return tool({
    description: `See anything in the company's Stripe account (payments, customers, products): a GET on the Stripe API (https://docs.stripe.com/api), its paths and query. Test or live, at once; changes nothing. ${STRIPE_NOT_THERE} ${STRIPE_SHARED_RULE}`,
    inputSchema: z
      .object({
        mode: z.enum(["test", "live"]),
        path: z.string().describe('From /v1/, with the query string, e.g. "/v1/charges?limit=10"')
      })
      .strict(),
    execute: async ({ mode, path }) => sendStripeRequest(c, { mode, method: "GET", path })
  });
}

/** stripeWrite (MCP only): POST or DELETE on Stripe's API. Test mode is
 *  sent at once; a live write waits for the founder's confirm link. One
 *  tool for both methods: both are writes with the same safeguard. */
export function stripeWriteTool(c: StripeToolsContext) {
  return tool({
    description: `Create, change or delete in the company's Stripe account (products, prices, payment links, coupons, refunds): a POST or DELETE on the Stripe API (https://docs.stripe.com/api). Test mode runs at once. A live write doesn't run with this call: the answer has a confirm link (one use, 15 minutes), and it runs once the founder confirms it, by their click there or, only if they turned on "Confirm in the chat", by their yes in the chat. Give them the link, say what it does, don't send it again. ${STRIPE_NOT_THERE} ${STRIPE_SHARED_RULE} Live refunds: at most ${LIVE_REFUND_CAP.count} a day and about €500 a day per currency, per company (on the founder's own Stripe account: for all their companies on it together).`,
    inputSchema: z.object({
      mode: z.enum(["test", "live"]),
      method: z.enum(["POST", "DELETE"]),
      path: z.string().describe('From /v1/, e.g. "/v1/products" or "/v1/coupons/SPRING"'),
      body: z
        .union([z.string(), z.record(z.string(), z.any())])
        .optional()
        .describe('Form-encoded ("name=Box") or an object ({"name": "Box"})'),
      idempotencyKey: z.string().max(200).optional().describe("A retry with the same key is sent once")
    }),
    execute: async ({ mode, method, path, body, idempotencyKey }) => sendStripeRequest(c, { mode, method, path, body, idempotencyKey })
  });
}

/** Old chats keep a cached tool list from before stripeRead and stripeWrite
 *  (6 December 2026) and may still call stripeRequest {mode, method, path,
 *  body?, idempotencyKey?}. Not listed, but tools/call takes it: GET goes to
 *  stripeRead (without the method), the rest to stripeWrite (whose schema
 *  refuses anything but POST and DELETE). */
export function stripeRequestAlias(args: Record<string, unknown>): { name: "stripeRead" | "stripeWrite"; args: Record<string, unknown> } {
  if (args.method === "GET") {
    const { method: _get, idempotencyKey: _key, ...rest } = args;
    return { name: "stripeRead", args: rest };
  }
  return { name: "stripeWrite", args };
}

/** This month in the brackets, in one line ("live: €150.00 this month ..."):
 *  only until the flat fee starts */
export function monthText(mode: StripeMode, l: MonthLine): string {
  const m = (n: number) => moneyText(n, l.currency);
  const head = `${mode}${mode === "test" ? " (no real money)" : ""}: ${m(l.revenue)} this month (${l.month})`;
  if (!l.tier) return `${head}. ${l.note || ""}`.trim();
  const t = l.tier;
  const next = t.next ? `; ${t.ratePercent}% until ${m(t.next.at)}, then ${t.next.ratePercent}%` : `; ${t.ratePercent}% from here on`;
  return `${head}: fee ${m(t.fee)} by the brackets (${t.effectivePercent}%)${next}. Stripe took 20%; the difference comes back early next month.`;
}
/** A checked month that is over, in one line (fee-tiers.ts): as before the
 *  switch, or after it (at most the brackets) */
export function pastMonthText(mode: StripeMode, l: FeeMonthLine, flat = true): string {
  const m = (n: number) => moneyText(n, l.currency);
  return flat
    ? `${mode} ${l.month}: ${m(l.revenue)} revenue, fee ${m(l.fee)} (at most the earlier brackets), ${m(l.refunded)} came back after the month`
    : `${mode} ${l.month}: ${m(l.revenue)} revenue, fee ${m(l.fee)} by the brackets, ${m(l.refunded)} of Stripe's 20% came back`;
}

export function stripeTools(c: StripeToolsContext) {
  const ready = () => !!(c.env && c.apps?.stripe?.available());
  const off = { error: "Payments aren't available here." };

  return {
    stripeStatus: tool({
      description:
        "See whether payments work and what came in: test and live mode (what Stripe still needs), the apps that take payments, revenue (in cents), recent payments read from Stripe now (did a payment come in?), and what the founder allowed or refused apps to do with live money.",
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
        const note = await bracketNote(env);
        // Before the switch (no FEE_FLAT_FROM): the brackets are the fee
        const flat = flatFeeOn(env);
        // Live payments in a client's name (setupPayments for): theirs, and Stripe's form goes to them
        const client = clientOf(await getAccount(env.DB, c.companyId, "live").catch(() => null));
        // Through the founder's own account (stripe-owner.ts)
        const shared = await sharedView(env, c.sql, c.companyId);
        // iDEAL and the like that aren't on, and why (stripe-local-methods.ts)
        const offMethods: string[] = [];
        for (const mode of STRIPE_MODES) {
          const id = mode === "live" ? await liveAccountIdOf(env, c.companyId, () => onlyItsOwner(env.DB, c.sql, c.companyId)) : (await getAccount(env.DB, c.companyId, mode))?.account_id;
          if (id && localMethodsOn(env, mode)) offMethods.push(...(await localMethodsNote(env.DB, id)).map((l) => `${mode}: ${l}`));
        }
        await c.apps!.settleTrust();
        const keyless = c.apps!.liveWithheld().filter((w) => w.withheld.includes("the live Stripe key"));
        return {
          testMode: s.test.state === "none" ? "made on first use ($STRIPE_KEY or an app with \"stripe\")" : s.test.state === "ready" ? "ready" : `setting up (${s.test.due.join(", ") || "Stripe is checking"})`,
          liveMode: shared?.text && !s.live.chargesEnabled ? shared.text : liveModeText(s),
          ...(shared?.links.length ? { paymentLinksOnFoundersAccount: shared.links } : {}),
          ...(client
            ? {
                liveInNameOf: client.verified
                  ? `${client.email} (they verified with Stripe through the link we emailed them; we can't check who filled it in beyond that address). Stripe's form for more details goes to them: setupPayments with for {"email": "${client.email}"}. A handover to the owner with this verified email keeps them (manageTeam invite with role owner).`
                  : `${client.email}: we emailed them the link to Stripe's verification; not done yet. setupPayments with for {"email": "${client.email}"} sends it again.`
              }
            : {}),
          keys: { STRIPE_KEY: "test mode", ...(s.live.state !== "none" || shared?.text ? { STRIPE_LIVE_KEY: "live mode; money-moving changes wait for the founder's approval" } : {}) },
          ...(offMethods.length ? { localPaymentMethods: offMethods } : {}),
          apps: c.apps!.stripeApps(),
          // Live versions put there by someone who isn't an admin or the owner: no live key (apps.ts trusted)
          ...(keyless.length ? { liveKeyWithheld: keyless } : {}),
          revenue: s.revenue,
          feeNote: flat
            ? `fee: what OpenPolsia kept (read from Stripe where it says so, else an estimate), less what went back on refunds and lost disputes and after the month (what Stripe took above the fee); net is what goes to the founder. OpenPolsia's fee: ${feeText(s.feeBps)}, taken by Stripe from each payment.${s.feeBps === FEE_BPS ? ` ${BIG_VOLUME_TEXT}.` : ""}${note ? ` ${note}` : ""}`
            : `fee: what OpenPolsia kept (read from Stripe where it says so, else about 20%), less what went back on refunds and lost disputes and in the monthly refunds; net is what goes to the founder. OpenPolsia's fee goes by the revenue in a calendar month (UTC): ${BRACKETS_TEXT}. Stripe takes 20% of each payment; the difference goes back early the next month.`,
          ...(s.thisMonth.live.length || s.thisMonth.test.length
            ? { feeThisMonth: [...s.thisMonth.live.map((l) => monthText("live", l)), ...s.thisMonth.test.map((l) => monthText("test", l))] }
            : {}),
          ...(s.pastMonths.live.length || s.pastMonths.test.length
            ? { feeLastMonths: [...s.pastMonths.live.map((l) => pastMonthText("live", l, flat)), ...s.pastMonths.test.map((l) => pastMonthText("test", l, flat))] }
            : {}),
          recentPayments: s.recent,
          paymentsCheckedAtStripe: fromStripe.checked.length ? `now (${fromStripe.checked.join(", ")} mode${fromStripe.checked.length === 1 ? "" : "s"})` : "not now",
          ...(fromStripe.errors.length ? { paymentsCheckError: fromStripe.errors.join("; ") } : {}),
          // What the founder decided about apps' live requests that need approval
          appApprovals: {
            allowed: s.rules.map((r) => `${r.app} may ${r.allows} (${r.request}); the founder can revoke it${c.founderDriving ? ` (decideApproval stopAllowing, kind ${r.id})` : ""}`),
            refused: s.refused.map((r) => `${r.app} may not ${r.allows} (${r.request}); not asked again until ${dayText(r.at)}, unless the founder allows it ${c.founderDriving ? `(decideApproval allowAgain, kind ${r.id})` : "in the Payments section"}`)
          }
        };
      }
    }),

    setupPayments: tool({
      description:
        `A card for the founder that opens Stripe's verification (about ${ONBOARDING_MINUTES} minutes), so live apps take real payments. Don't ask for the country first: without country it is where the founder signed up from (else NL); say it in the same message as the link, as the answer's say gives it. For a client's business: for {email, name}: we email the client Stripe's link (${SETUP_LINK_DAYS} days) and the payments are in their name from day 1. Without for, they are the founder's own. See readSkill launch, payments.md.`,
      inputSchema: z.object({
        country: z.string().optional().describe("Only when the founder said it: where they live or the business is registered, two letters. With for: the client's, required (ask)"),
        for: z
          .object({
            email: z
              .string()
              .describe("The client's email, exactly as on the Google account they take the company over with; invite them first (manageTeam invite)"),
            name: z.string().optional().describe("The client's name, for the email")
          })
          .optional()
          .describe("Payments in the client's name: we email them Stripe's verification"),
        // The founder's own account for all their companies (stripe-owner.ts): only while it is on
        ...(sharedOn(c.env, c.companyId)
          ? {
              seller: z
                .string()
                .optional()
                .describe('Once: make this verified, unused Stripe account the founder\'s own for all their solo companies. The name customers buy from (ask). A confirm link. Never for a client\'s company'),
              supportPhone: z.string().optional().describe("With seller: the support phone customers see, like +31612345678 (ask)"),
              own: z.boolean().optional().describe("This company's own Stripe account instead of the founder's (needed before someone joins)")
            }
          : {})
      }),
      execute: async (input) => {
        const { country, for: client } = input;
        const { seller, own, supportPhone } = input as { seller?: string; own?: boolean; supportPhone?: string };
        if (!ready()) return off;
        const env = c.env!;
        if (sharedOn(env, c.companyId) && seller !== undefined) {
          if (client !== undefined) return { error: "seller is for the founder's own account, for is for a client's: one of them." };
          const bad = sellerError(seller);
          if (bad) return { error: bad };
          if (!(await onlyItsOwner(env.DB, c.sql, c.companyId))) return { error: "Somebody else is or was in this company: use the account of one only the founder is in." };
          const can = await ownerAccountCandidate(env, c.companyId, { fresh: false });
          if ("error" in can) return can;
          const name = seller.trim();
          const phone = supportPhoneOf(supportPhone);
          if (supportPhone && !phone) return { error: "supportPhone: with the country code, like +31612345678." };
          const card = ownerAccountCard(c, STRIPE_OWNER_ACCOUNT_ACTION, "Use this Stripe account for all your companies", `Every company only you are in then takes real payments on it, with nothing to set up; customers buy from ${name}. This company has no account of its own afterwards.`, { seller: name, ...(phone ? { supportPhone: phone } : {}), _seller: name, _phone: phone });
          return "error" in card ? card : waitsForFounder(c, card, "Use this Stripe account for all the founder's companies");
        }
        // The country: as said (checked before any card: one Stripe doesn't take failed only after the founder's yes before),
        // or, without, where the owner signed up from, else NL (as Get paid: get-paid.ts stripeCountryFor)
        const said = String(country ?? "").trim().toUpperCase();
        if (said && !/^[A-Z]{2}$/.test(said)) return { error: "country must be two letters, like NL." };
        const noStripe = said ? stripeCountryRefusal(said) : null;
        if (noStripe) return { error: noStripeIn(said) ? `${noStripe} ${NO_STRIPE_HINT}` : noStripe };
        const who = client === undefined ? null : cleanClient(client);
        if (who && "error" in who) return { error: who.error };
        if (who && !said) return { error: "country: the client's, two letters (where they live or their business is registered): ask them or the founder." };
        const row = await getAccount(env.DB, c.companyId, "live");
        const refusal = setupRefusal(row, who?.email ?? null);
        if (refusal) return { error: refusal };
        if (who && (await isSharing(env.DB, c.companyId))) return { error: await sharingBlocker(env.DB, c.companyId) };
        // (not over Stripe's form they started for this company: that one opens again, below)
        const started = !!row && !row.details_submitted && !row.created_for_email && !row.onboarding_for_email && !row.onboarded_by_email;
        if (!who && !own && !row?.charges_enabled && !started && sharedOn(env, c.companyId)) {
          const shared = await sharedView(env, c.sql, c.companyId);
          if (shared?.text) return { done: true, note: `Payments are ${shared.text}.` };
        }
        // Stripe's form started already: its account's country, as Stripe has it (it can't change)
        const had = started && !said ? await platformCall(env, "live", "GET", `/v1/accounts/${row!.account_id}`).then((x: any) => (/^[A-Z]{2}$/.test(String(x?.country || "")) ? String(x.country) : null)).catch(() => null) : null;
        const owned = said || had ? null : await stripeCountryFor(env.DB, (await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(c.companyId).first<{ user_id: string }>().catch(() => null))?.user_id ?? "");
        // Where they signed up from, and Stripe doesn't take it: no refusal for a guess, but a question this once
        if (owned && !owned.taken) return { error: `Ask where the founder lives or where the business is registered (they signed up from ${countryName(owned.country)}, where Stripe doesn't take businesses yet), then setupPayments with that country. Only there? ${NO_STRIPE_HINT}` };
        const cc = said || had || owned!.country;
        const say = had ? `Your Stripe account is in ${countryName(had)}: Stripe's form opens where you left off.` : `Your Stripe account will be in ${countryName(cc)} (where you live or your business is registered). Say so if that's wrong.`;
        if (who) {
          // Someone in the team or invited, at a mailbox outside OpenPolsia, not the founder's own
          const owner = await env.DB.prepare(`SELECT u.email AS email FROM "user" u JOIN "company" c ON c.user_id = u.id WHERE c.id = ?`).bind(c.companyId).first<{ email: string | null }>().catch(() => null);
          const bad = await clientEmailRefusal(env.DB, c.companyId, who.email, owner?.email ?? null);
          if (bad) return { error: bad };
          const open = [...c.sql.exec(`SELECT id FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, STRIPE_ONBOARD_ACTION)][0] as any;
          if (open) return { error: `A payments card is already waiting for the founder (${open.id}): decide or reject it first.` };
          const name = who.name || who.email;
          const out = createCard(
            c.sql,
            c.slug(),
            {
              kind: "decision",
              title: `Take payments in ${name}'s name: we email them Stripe's verification`,
              body: `We email ${who.email} a link to Stripe's verification (about ${ONBOARDING_MINUTES} minutes for them: name, date of birth, address, phone, bank account, what the business sells). The live payments and payouts are theirs; you don't see their details. You can hand the company over to them later (manageTeam invite with role owner) with payments on. OpenPolsia's fee is ${feeTextNow(env)}.`,
              payload: { country: cc, for: who.email, _for_email: who.email, ...(who.name ? { _for_name: who.name } : {}), _action: STRIPE_ONBOARD_ACTION }
            },
            "operator",
            { allowAction: true }
          );
          if ("error" in out) return out;
          c.onDataChange?.("card");
          return { cardId: out.card.id, note: `Once the founder approves the card, we email ${who.email} the link (never shown here: it is theirs). stripeStatus shows when Stripe has their details.` };
        }
        if (row?.charges_enabled) {
          // Taking payments, but Stripe may still need details: no new card, the founder continues in the Payments section
          const live = liveModeText({ live: accountView(row) });
          return { done: true, note: live === "taking real payments" ? "This company already takes real payments." : `This company is ${live}` };
        }
        const open = [...c.sql.exec(`SELECT id FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, STRIPE_ONBOARD_ACTION)][0] as any;
        if (open) return { error: `The card is already waiting for the founder (${open.id}): to change the country, decideApproval reject it first.` };
        const out = createCard(
          c.sql,
          c.slug(),
          {
            kind: "decision",
            title: `Take payments: verify with Stripe (about ${ONBOARDING_MINUTES} minutes)`,
            body: `${(await isSharing(env.DB, c.companyId)) ? "The company gets its own account: new payments go there once Stripe verified it, then people can join. What was sold stays on your own Stripe account, and running subscriptions keep charging there. " : ""}Stripe needs a few details once before customers can pay you for real: your name, date of birth, address, phone, bank account, what you sell and a support phone. ${say.replace(/ Say so if that's wrong\.$/, "").replace(/: Stripe's form opens where you left off\.$/, ".")} OpenPolsia's fee is ${feeTextNow(env)}; the rest goes to your bank.`,
            payload: { country: cc, _action: STRIPE_ONBOARD_ACTION }
          },
          "operator",
          { allowAction: true }
        );
        if ("error" in out) return out;
        c.onDataChange?.("card");
        return {
          cardId: out.card.id,
          say,
          note: `The founder opens Stripe from the card. Say the say line in the same message as the link, not as a question before it${said || had ? "" : " (the country is where they signed up from)"}. Wrong country: decideApproval reject, then setupPayments with theirs. stripeStatus shows when it's done.`
        };
      }
    }),

    stripeEvents: tool({
      description: "Stripe's recent events (test and live) and whether each reached the app (status, attempts, error).",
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
        "With type or eventId: send a Stripe test event to the app's preview webhook (test mode only): a recent one again, else one built from the latest test object (synthetic: true always builds one).",
      inputSchema: z.object({
        app: z.string(),
        type: z.string().optional().describe("Event type, e.g. checkout.session.completed"),
        eventId: z.string().optional(),
        synthetic: z.boolean().optional().describe("Build one even when a real event exists")
      }),
      execute: async (input) => {
        if (!ready()) return off;
        return c.apps!.stripeTestEvent(input, c.slug());
      }
    }),

    stripeBranding: tool({
      description:
        "Name, icon, logo (PNG/JPG/GIF up to 512 KB), colours (#rrggbb), statement descriptor (5-22 characters), support contacts and website on Stripe's checkout, invoices and receipts. \"\" clears the support email or page; a phone can only be replaced. No input: shows what Stripe has now. " +
        (c.founderDriving ? "Live changes at once." : "Live waits for the founder's approval (a card)."),
      inputSchema: z.object({
        businessName: z.string().max(100).optional(),
        icon: z.string().optional().describe("Image document or company file (square)"),
        logo: z.string().optional().describe("Image document or company file (wide)"),
        primaryColor: z.string().optional(),
        secondaryColor: z.string().optional(),
        statementDescriptor: z.string().optional(),
        supportPhone: z.string().optional().describe("Like +31 20 123 4567"),
        supportEmail: z.string().optional().describe('"" clears it'),
        supportUrl: z.string().optional().describe('A help or contact page; "" clears it'),
        website: z.string().optional().describe("The company's website")
      }),
      execute: async (all) => {
        if (!ready()) return off;
        const env = c.env!;
        const why = brandingError(all);
        if (why) return { error: why };
        const input = givenBranding(all);
        // Nothing to change: what customers see now, read from Stripe
        if (!Object.keys(input).length) {
          const shown: Record<string, unknown> = {};
          for (const mode of ["test", "live"] as StripeMode[]) {
            const row = await getAccount(env.DB, c.companyId, mode);
            if (!row) continue;
            shown[mode] = await platformCall(env, mode, "GET", `/v1/accounts/${row.account_id}`).then(publicDetails, (e) => ({ error: `Not read from Stripe: ${String((e as Error)?.message || e).slice(0, 200)}` }));
          }
          return { changed: false, shown };
        }
        for (const k of ["icon", "logo"] as const) {
          if (!input[k]) continue;
          const img = await brandingImage(c.sql, env, c.companyId, input[k]!);
          if ("error" in img) return img;
        }
        await c.apps!.stripe.aiKey(true);
        const test = await getAccount(env.DB, c.companyId, "test");
        const results: Record<string, string> = {};
        const shown: Record<string, unknown> = {};
        if (test) {
          const r = await applyBranding(c.sql, env, c.companyId, "test", test.account_id, input);
          results.test = r.ok ? "updated" : r.error;
          if (r.ok) shown.test = r.now;
        }
        const live = await getAccount(env.DB, c.companyId, "live");
        if (live && c.founderDriving) {
          const r = await applyBranding(c.sql, env, c.companyId, "live", live.account_id, input);
          results.live = r.ok ? "updated" : r.error;
          if (r.ok) shown.live = r.now;
        } else if (live) {
          const out = createCard(
            c.sql,
            c.slug(),
            {
              kind: "decision",
              title: "Live payments: use this branding on your Stripe pages",
              body: "Your business name, support details, statement descriptor and look on live Checkout pages, receipts and bank statements.",
              payload: { ...input, _action: STRIPE_BRANDING_ACTION }
            },
            "operator",
            { allowAction: true }
          );
          results.live = "error" in out ? out.error : `waiting for the founder's approval (card ${out.card.id})`;
          if (!("error" in out)) c.onDataChange?.("card");
        }
        return { results, shown };
      }
    })
  };
}
