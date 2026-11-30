// Payments for the AI and the founder (part 2 of Stripe Connect; the API,
// keys, accounts and webhooks are in stripe-connect.ts, stripe-proxy.ts and
// stripe-apps.ts):
//
// - The prompt's Payments section (paymentsPromptSection).
// - Tools: stripeStatus (where payments stand, revenue), setupPayments (a
//   founder-only card that opens Stripe's verification, only while
//   STRIPE_CONNECT_LIVE is on), stripeEvents (recent events and their
//   deliveries to apps), stripeTestEvent (a test event to a preview),
//   stripeBranding (name, icon, logo, colours, statement descriptor: test
//   directly, live through a founder card).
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
import { createCard, type CardActions } from "./cards";
import {
  STRIPE_API_HOST,
  LIVE_COMING_SOON,
  STRIPE_MODES,
  liveEnabled,
  getAccount,
  refreshAccount,
  isStale,
  paymentsSummary,
  listDeliveries,
  platformCall,
  platformUpload,
  startLiveOnboarding,
  webhookOrigin,
  type StripeMode
} from "./stripe-connect";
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
  const live = liveEnabled(env);
  return `Payments (Stripe through OpenPolsia: no Stripe account or key to ask for):
- In justBash, $STRIPE_KEY is this company's Stripe key in test mode, for https://${STRIPE_API_HOST} only. It is Stripe's own API (same paths and parameters as Stripe's docs): curl -sS https://${STRIPE_API_HOST}/v1/products -u "$STRIPE_KEY:" -d name="Workshop". Never ask the founder for a Stripe key; never use requestSecret for one.
- Test payments: card 4242 4242 4242 4242, any future date, any CVC.
- A worker app takes payments with "stripe": true in apps/<app>/openpolsia.json, or {"stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed"]}} to get Stripe's events. It gets env.STRIPE_KEY and env.STRIPE_API_HOST: fetch("https://" + env.STRIPE_API_HOST + "/v1/checkout/sessions", {method: "POST", headers: {Authorization: "Bearer " + env.STRIPE_KEY, "Content-Type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({...})}), or the stripe library (an esm.sh bundle): new Stripe(env.STRIPE_KEY, {host: env.STRIPE_API_HOST, httpClient: Stripe.createFetchHttpClient()}). Check events with await stripe.webhooks.constructEventAsync(body, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider()) (or the same HMAC with crypto.subtle).
- There: products, prices, customers, Checkout, payment links, payment and setup intents, subscriptions, invoices, coupons, promotion codes, refunds, the billing portal, events. Not: accounts, transfers, payouts, application fees, credit notes, webhook endpoints (use openpolsia.json). OpenPolsia keeps about 20% of each payment by itself: never set an application fee.
- ${
    live
      ? `Real payments: the founder verifies with Stripe once (setupPayments makes the card, about ${ONBOARDING_MINUTES} minutes). Then an app's live version takes real payments with a live key, and in justBash $STRIPE_LIVE_KEY is the live key. With your live key only reads and making products, prices, customers (without a balance, coupon, discount or default card), Checkout and billing portal sessions, setup intents and tax calculations go straight through; everything else waits for the founder's approval as a card. An app's live key waits for approval too for refunds, cancelling or capturing payments, voiding, paying or sending invoices, changing invoice lines, changing or cancelling subscriptions, coupons, promotion codes, customer balances and discounts, changing payment links, credits and discounts on invoices, trials longer than 30 days and a billing anchor without proration (a free first period); sign-ups with existing coupons or promotion codes and trials up to 30 days go straight through. The app gets a 403 "approval_required" until then; the founder approves such a kind of request once for the app (one card, however many customers ask, revocable in the Payments section), and nothing that was refused is sent later. Coupons and promotion codes without max_redemptions can be used on any number of sign-ups once approved. Your own live Checkout Sessions with a discount, trial or billing anchor wait too. Live refunds are at most ${LIVE_REFUND_CAP.count} a day per company and about €500 a day per currency, also when approved (a refund over that never becomes a card); the founder can refund more in their Stripe dashboard. The founder gets an email for every live refund and dispute. Send a request once and tell the founder what is waiting.`
      : `Real payments through OpenPolsia are coming soon: until then everything is test mode (no real money), and an app's live version can't take payments (its checkout fails). Keep buy buttons on the preview, or show "pre-orders opening soon" on the live site. A founder who wants to sell for real before then can paste their own payment link (Stripe Payment Links, Gumroad, Lemon Squeezy) and you put it on the site.`
  }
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
const KIND_REJECTED_QUIET_MS = 7 * 86400000;

/** An app's live request that needs approval: refused, and its kind asked
 *  about with at most one card (the requests so far are counted on it).
 *  Approving it stores a rule: that kind of request from that app goes
 *  through from then on, until revoked in the Payments section. Nothing is
 *  replayed: the visitor's request was refused. */
async function askKindApproval(c: ApprovalContext, held: HeldRequest, holder: string, kind: ApprovalKind): Promise<Response> {
  const app = holder.split(":")[1];
  const answer = (state: string) =>
    stripeError(
      403,
      `This live request needs the founder's approval for this kind of request (${kind.reasons.join("; ")}): ${state} Until then every request of this kind from ${app} gets this answer.`,
      { code: "approval_required" }
    );
  const last = [...c.sql.exec(
    `SELECT id, status, decided_at, payload FROM card WHERE json_extract(payload, '$._action') = ? AND json_extract(payload, '$._app') = ? AND json_extract(payload, '$._kind') = ? ORDER BY created_at DESC LIMIT 1`,
    STRIPE_APP_RULE_ACTION,
    app,
    kind.kind
  )][0] as any;
  if (last && (last.status === "pending" || last.status === "sending")) {
    try {
      const p = JSON.parse(last.payload);
      p.asked = (Number(p.asked) || 1) + 1;
      c.sql.exec("UPDATE card SET payload = ? WHERE id = ? AND status = 'pending'", JSON.stringify(p), last.id);
    } catch {}
    return answer(`a card asks them (${last.id}).`);
  }
  if (last && last.status === "rejected" && Date.now() - Date.parse(last.decided_at || "") < KIND_REJECTED_QUIET_MS) return answer("the founder said no to it.");
  const live = await getAccount(c.env.DB, c.companyId, "live");
  const example = await describeHeld(c.env, live?.account_id || null, held);
  const coupons = /coupons|promotion_codes/.test(kind.kind);
  const out = createCard(
    c.sql,
    c.slug,
    {
      kind: "decision",
      title: `Your app ${app} wants: ${kind.reasons.join("; ")}`.slice(0, 120),
      body:
        `Approve this kind of live request? ${app} can then send it whenever it needs to, for every customer, until you revoke it in the Payments section. Nothing was sent for the requests so far.` +
        (coupons ? " Coupons and promotion codes it makes can then be used on any number of sign-ups, unless one has max_redemptions." : ""),
      payload: {
        request: kind.kind.split(": ")[0],
        why: kind.reasons.join("; "),
        example: example.join("\n"),
        asked: 1,
        _action: STRIPE_APP_RULE_ACTION,
        _app: app,
        _kind: kind.kind
      }
    },
    "operator",
    { allowAction: true }
  );
  if ("error" in out) return answer(`no card can be added now (${out.error}).`);
  c.onCard?.();
  return answer(`a card now asks them (${out.card.id}).`);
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
      if (!liveEnabled(o.env)) return { error: "Live payments are off, so this can't run now.", close: true };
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
      const have = await o.env.DB.prepare("SELECT id FROM stripe_app_rule WHERE company_id = ? AND app = ? AND kind = ? AND revoked_at IS NULL").bind(companyId, app, kind).first();
      if (!have) {
        await o.env.DB.prepare("INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(crypto.randomUUID(), companyId, app, kind, new Date().toISOString())
          .run();
      }
      return { result: `${app} can send this kind of live request now. Revoke it any time in the Payments section.` };
    },
    // Live branding the founder approved
    [STRIPE_BRANDING_ACTION]: async (p) => {
      const companyId = await company();
      if (!liveEnabled(o.env)) return { error: "Live payments are off, so this can't run now.", close: true };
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

export interface StripeToolsContext {
  sql: any;
  env?: Env;
  companyId: string;
  slug: () => string;
  apps?: CompanyApps;
  onDataChange?: (type: string) => void;
}

export function stripeTools(c: StripeToolsContext) {
  const ready = () => !!(c.env && c.apps?.stripe?.available());
  const off = { error: "Payments aren't available here." };

  return {
    stripeStatus: tool({
      description:
        "Where payments stand: test and live mode (live: verified with Stripe or not, what Stripe still needs), the keys you have in justBash, the apps that take payments, revenue (amounts in the currency's cents) and recent payments.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!ready()) return off;
        const env = c.env!;
        // A row may be behind Stripe (charges switch on a moment later)
        for (const mode of STRIPE_MODES) {
          const row = await getAccount(env.DB, c.companyId, mode);
          if (row && isStale(row, 60_000) && (mode === "test" || liveEnabled(env))) await refreshAccount(env, c.companyId, mode).catch(() => null);
        }
        const s = await paymentsSummary(env, c.companyId);
        const live = s.liveEnabled
          ? s.live.state === "none"
            ? "not set up: setupPayments makes the card for the founder"
            : s.live.state === "ready"
              ? "taking real payments"
              : `verifying with Stripe; still needed: ${s.live.due.join(", ") || "Stripe is checking"}`
          : LIVE_COMING_SOON;
        return {
          testMode: s.test.state === "none" ? "made on first use ($STRIPE_KEY or an app with \"stripe\")" : s.test.state === "ready" ? "ready" : `setting up (${s.test.due.join(", ") || "Stripe is checking"})`,
          liveMode: live,
          keys: { STRIPE_KEY: "test mode", ...(s.liveEnabled && s.live.state !== "none" ? { STRIPE_LIVE_KEY: "live mode; money-moving changes wait for the founder's approval" } : {}) },
          apps: c.apps!.stripeApps(),
          revenue: s.revenue,
          feeNote: "fee: OpenPolsia's share (read from Stripe where it says so, else about 20%); net is what goes to the founder.",
          recentPayments: s.recent
        };
      }
    }),

    setupPayments: tool({
      description: `Ask the founder to verify their business with Stripe so the live apps take real payments: a card in their inbox that opens Stripe's verification (about ${ONBOARDING_MINUTES} minutes: name, date of birth, address, phone, bank account, what they sell). Only when live payments are on; otherwise it says they come soon.`,
      inputSchema: z.object({
        country: z.string().describe("Two-letter country of the founder's business (e.g. NL, DE, US); it can't change later. Ask the founder when you don't know it.")
      }),
      execute: async ({ country }) => {
        if (!ready()) return off;
        const env = c.env!;
        if (!liveEnabled(env)) return { liveComingSoon: true, note: `${LIVE_COMING_SOON} Nothing for the founder to do yet.` };
        const cc = String(country || "").trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(cc)) return { error: "country must be two letters, like NL." };
        const row = await getAccount(env.DB, c.companyId, "live");
        if (row?.charges_enabled) return { done: true, note: "This company already takes real payments." };
        const open = [...c.sql.exec(`SELECT id FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, STRIPE_ONBOARD_ACTION)][0] as any;
        if (open) return { error: `The card is already waiting for the founder (${open.id}).` };
        const out = createCard(
          c.sql,
          c.slug(),
          {
            kind: "decision",
            title: `Take payments: verify with Stripe (about ${ONBOARDING_MINUTES} minutes)`,
            body: "Stripe needs a few details once before customers can pay you for real: your name, date of birth, address, phone, bank account, what you sell and a support phone. OpenPolsia keeps about 20% of each payment; the rest goes to your bank.",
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
          note: "Events are kept 7 days. A failed delivery is tried again after about 15 minutes, 1, 4 and 12 hours; appLogs shows what the app did."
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
        "Brand the company's Stripe pages and receipts (Checkout, invoices, emails): business name, icon and logo (an image document like apps/site/images/logo.jpg, or a company file; PNG/JPG/GIF up to 512 KB), colours (#rrggbb) and the statement descriptor on bank statements (5-22 characters). Test mode changes at once; live mode (once set up) waits for the founder's approval as a card.",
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
        if (liveEnabled(env) && (await getAccount(env.DB, c.companyId, "live"))) {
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
