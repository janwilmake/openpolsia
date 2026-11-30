// Payments for the AI and the founder (part 2 of Stripe Connect; the API,
// keys, accounts and webhooks are in stripe-connect.ts, stripe-proxy.ts and
// stripe-apps.ts):
//
// - The prompt's Payments section (paymentsPromptSection).
// - Tools: stripeStatus (where payments stand, revenue), setupPayments (a
//   founder-only card that opens Stripe's verification for live payments,
//   only while STRIPE_CONNECT_LIVE is on), stripeEvents (recent events and
//   their deliveries to apps), stripeTestEvent (a test event to a preview),
//   stripeBranding (name, icon, logo, colours, statement descriptor on the
//   company's accounts).
// - Live approval: the AI's live key ($STRIPE_LIVE_KEY, only while live is
//   on and the company has a live account) may read and make products,
//   prices, customers and Checkout Sessions freely; any other live write
//   (refunds, changes to prices and products, coupons, promotion codes,
//   subscriptions, invoices, payment links, payment intents, ...) answers a
//   Stripe-shaped 403 "approval_required" and becomes a founder-only card
//   with the exact request. Approving it sends that request once (its own
//   idempotency key). Apps (code the founder put live) aren't gated.

import { tool } from "ai";
import { z } from "zod/v4";
import type { Env } from "./types";
import { createCard, type CardActions } from "./cards";
import {
  STRIPE_API_HOST,
  LIVE_COMING_SOON,
  STRIPE_MODES,
  PLATFORM_FEE_SHARE,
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
import { handleStripeApi, apiKeyFrom, ruleError, checkParams, stripeError } from "./stripe-proxy";
import { isImageTitle } from "./images";
import { filePathError } from "./files";
import type { CompanyApps } from "./apps";
import type { CompanyStripe } from "./stripe-apps";

export const STRIPE_LIVE_REQUEST_ACTION = "stripe_live_request";
export const STRIPE_ONBOARD_ACTION = "stripe_onboard";
/** What Stripe's verification asks an individual in test (see the PR): about
 *  16 fields, a few minutes. */
export const ONBOARDING_MINUTES = 5;

// ---------- The prompt ----------

export function paymentsPromptSection(env: Env | undefined, available: boolean): string {
  if (!available || !env) return "";
  const live = liveEnabled(env);
  return `Payments (Stripe through OpenPolsia: no Stripe account or key to ask for):
- In justBash, $STRIPE_KEY is this company's Stripe key in test mode, for https://${STRIPE_API_HOST} only. It is Stripe's own API (same paths and parameters as Stripe's docs): curl -sS https://${STRIPE_API_HOST}/v1/products -u "$STRIPE_KEY:" -d name="Workshop". Never ask the founder for a Stripe key; never use requestSecret for one.
- Test payments: card 4242 4242 4242 4242, any future date, any CVC.
- A worker app takes payments with "stripe": true in apps/<app>/openpolsia.json, or {"stripe": {"webhook": "/stripe/webhook", "events": ["checkout.session.completed"]}} to get Stripe's events. It gets env.STRIPE_KEY (test mode in the preview) and env.STRIPE_API_HOST: fetch("https://" + env.STRIPE_API_HOST + "/v1/checkout/sessions", {method: "POST", headers: {Authorization: "Bearer " + env.STRIPE_KEY, "Content-Type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({...})}), or the stripe library (an esm.sh bundle): new Stripe(env.STRIPE_KEY, {host: env.STRIPE_API_HOST, httpClient: Stripe.createFetchHttpClient()}). Check events with await stripe.webhooks.constructEventAsync(body, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET, undefined, Stripe.createSubtleCryptoProvider()) (or the same HMAC with crypto.subtle).
- There: products, prices, customers, Checkout, payment links, payment and setup intents, subscriptions, invoices, coupons, promotion codes, refunds, the billing portal, events. Not: accounts, transfers, payouts, application fees, webhook endpoints (use openpolsia.json). OpenPolsia keeps ${Math.round(PLATFORM_FEE_SHARE * 100)}% of each payment by itself: never set an application fee.
- ${
    live
      ? `Real payments: the founder verifies with Stripe once (setupPayments makes the card, about ${ONBOARDING_MINUTES} minutes). Then the live apps take real payments, and in justBash $STRIPE_LIVE_KEY is the live key: reading and making products, prices, customers and Checkout Sessions works directly; anything else live (refunds, price changes, coupons, subscriptions, invoices, payment links) waits for the founder's approval as a card, so send it once and tell the founder.`
      : `Real payments through OpenPolsia are coming soon: until then everything is test mode (no real money). Tell the founder so when it matters; a founder who wants to sell for real before then can paste their own payment link (Stripe Payment Links, Gumroad, Lemon Squeezy) and you put it on the site.`
  }
- stripeStatus shows where payments stand and the revenue; stripeEvents and stripeTestEvent help test an app's webhook.`;
}

// ---------- Live approval ----------

/** Live writes the AI may do without asking: they don't move money or
 *  change what customers pay until a customer acts. */
const FREE_LIVE_WRITES: [string, RegExp][] = [
  ["POST", /^\/v1\/products$/],
  ["POST", /^\/v1\/prices$/],
  ["POST", /^\/v1\/customers$/],
  ["POST", /^\/v1\/customers\/[^/]+$/],
  ["POST", /^\/v1\/checkout\/sessions$/],
  ["POST", /^\/v1\/checkout\/sessions\/[^/]+\/expire$/],
  ["POST", /^\/v1\/billing_portal\/sessions$/],
  ["POST", /^\/v1\/setup_intents$/],
  ["POST", /^\/v1\/tax\/calculations$/]
];

export function liveNeedsApproval(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD") return false;
  return !FREE_LIVE_WRITES.some(([fm, re]) => fm === m && re.test(path));
}

interface HeldRequest {
  method: string;
  path: string;
  query: string;
  body: string;
}

/** The AI's Stripe requests from bash: a gated live one becomes a card,
 *  everything else goes to the API as it is. */
export function aiStripeHandler(o: { env: Env; companyId: string; sql: any; slug: () => string; stripe: CompanyStripe | null; onCard?: () => void }) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const live = o.stripe ? await o.stripe.aiLiveKey(false) : null;
    if (!live || apiKeyFrom(req) !== live || !liveNeedsApproval(req.method, url.pathname)) {
      return handleStripeApi(req, o.env, { via: "ai", companyId: o.companyId });
    }
    // What the API would refuse anyway isn't put in front of the founder
    const blocked = ruleError(req.method.toUpperCase(), url.pathname, "live");
    if (blocked) return blocked;
    const body = req.method.toUpperCase() === "POST" ? await req.text() : "";
    const check = checkParams(new URLSearchParams(body));
    if (check.rejected) return stripeError(400, `${check.rejected} isn't allowed here.`, { param: check.rejected });
    const held: HeldRequest = { method: req.method.toUpperCase(), path: url.pathname, query: url.search, body: check.params.toString() };
    return askApproval(o.sql, o.slug(), held, o.onCard);
  };
}

function describe(h: HeldRequest): string {
  const params = [...new URLSearchParams(h.body)].map(([k, v]) => `${k} = ${v}`).join("\n");
  return params || "(no parameters)";
}

function askApproval(sql: any, slug: string, held: HeldRequest, onCard?: () => void): Response {
  const same = ([...sql.exec(`SELECT id, payload FROM card WHERE status IN ('pending', 'sending') AND json_extract(payload, '$._action') = ?`, STRIPE_LIVE_REQUEST_ACTION)] as any[]).find((c) => {
    try {
      return JSON.stringify(JSON.parse(c.payload)._req) === JSON.stringify(held);
    } catch {
      return false;
    }
  });
  const waiting = (id: string) =>
    stripeError(
      403,
      `This live request needs the founder's approval: it is waiting on a card (${id}) and runs once when they approve. Don't send it again; tell the founder what it does and why.`,
      { code: "approval_required" }
    );
  if (same) return waiting(same.id);
  if (held.body.length + held.query.length > 3000) return stripeError(400, "This live request is too large to ask the founder about. Split it up.");
  const out = createCard(
    sql,
    slug,
    {
      kind: "decision",
      title: `Live payments: approve ${held.method} ${held.path}`.slice(0, 120),
      body: "The AI wants to send this request to your live Stripe account (real money or real prices). It runs once when you approve.",
      payload: { request: `${held.method} ${held.path}${held.query}`, parameters: describe(held), _action: STRIPE_LIVE_REQUEST_ACTION, _req: held, _ref: crypto.randomUUID() }
    },
    "operator",
    { allowAction: true }
  );
  if ("error" in out) return stripeError(429, `This live request needs the founder's approval, but no card can be added now: ${out.error}`, { code: "approval_required" });
  onCard?.();
  return waiting(out.card.id);
}

/** The founder-only card actions of payments (passed to decideCard by the
 *  company DO's founder handler): send an approved live request once, and
 *  open Stripe's verification. */
export function stripeCardActions(o: { env: Env; companyId: () => Promise<string>; stripe: CompanyStripe }): CardActions {
  return {
    [STRIPE_LIVE_REQUEST_ACTION]: async (p) => {
      const h = p._req as HeldRequest | undefined;
      const ref = String(p._ref || "");
      if (!h || !ref) return { error: "This card has no request.", close: true };
      const key = await o.stripe.aiLiveKey(false);
      if (!key) return { error: "Live payments are off or not set up, so this can't run now.", close: true };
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
        { via: "ai", companyId: await o.companyId() }
      );
      const j = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) return { error: `Stripe refused it: ${String(j?.error?.message || res.status).slice(0, 300)}`, close: true };
      return { result: `Done in live mode: ${[j?.object, j?.id].filter(Boolean).join(" ") || "ok"}.` };
    },
    [STRIPE_ONBOARD_ACTION]: async (p) => {
      const companyId = await o.companyId();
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
    }
  };
}

// ---------- Images for branding ----------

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
        "Where payments stand: test and live mode (live: verified with Stripe or not, what Stripe still needs), the keys you have in justBash, the apps that take payments, revenue (in the currency's cents) and recent payments.",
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
          feeNote: `OpenPolsia keeps ${Math.round(PLATFORM_FEE_SHARE * 100)}% of each payment (fee, estimated); net is what goes to the founder.`,
          recentPayments: s.recent
        };
      }
    }),

    setupPayments: tool({
      description:
        `Ask the founder to verify their business with Stripe so the live apps take real payments: a card in their inbox that opens Stripe's verification (about ${ONBOARDING_MINUTES} minutes: name, date of birth, address, phone, bank account, what they sell). Only when live payments are on; otherwise it says they come soon.`,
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
            body: `Stripe needs a few details once before customers can pay you for real: your name, date of birth, address, phone, bank account (IBAN), what you sell and a support phone. OpenPolsia keeps ${Math.round(PLATFORM_FEE_SHARE * 100)}% of each payment; the rest goes to your bank.`,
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
        "Send a Stripe test event to an app's preview webhook: a recent test event of that type again (or by id), or, for payment_intent.succeeded, charge.succeeded, customer.created and product.created, a new one made in test mode.",
      inputSchema: z.object({
        app: z.string(),
        type: z.string().optional().describe("Event type, e.g. checkout.session.completed"),
        eventId: z.string().optional()
      }),
      execute: async (input) => {
        if (!ready()) return off;
        return c.apps!.stripeTestEvent(input, c.slug());
      }
    }),

    stripeBranding: tool({
      description:
        "Brand the company's Stripe pages and receipts (Checkout, invoices, emails): business name, icon and logo (an image document like apps/site/images/logo.jpg, or a company file; PNG/JPG/GIF up to 512 KB), colours (#rrggbb) and the statement descriptor on bank statements (5-22 characters). Applies to test and, once set up, live.",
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
        const color = (v?: string) => (v === undefined || /^#[0-9a-fA-F]{6}$/.test(v) ? null : `${v} isn't a colour like #1a2b3c.`);
        const why =
          color(input.primaryColor) ||
          color(input.secondaryColor) ||
          (input.statementDescriptor !== undefined &&
          (!/^[\x20-\x7e]{5,22}$/.test(input.statementDescriptor) || !/[A-Za-z]/.test(input.statementDescriptor) || /[<>\\'"*]/.test(input.statementDescriptor))
            ? "statementDescriptor: 5-22 latin characters with at least one letter, no < > \\ ' \" *."
            : null);
        if (why) return { error: why };
        if (!Object.values(input).some((v) => v !== undefined && v !== "")) return { error: "Give at least one thing to change." };
        const images: Record<string, { bytes: Uint8Array; type: string; filename: string }> = {};
        for (const k of ["icon", "logo"] as const) {
          if (!input[k]) continue;
          const img = await brandingImage(c.sql, env, c.companyId, input[k]!);
          if ("error" in img) return img;
          images[k] = img;
        }
        const modes: StripeMode[] = ["test", ...(liveEnabled(env) ? (["live"] as StripeMode[]) : [])];
        const results: Record<string, string> = {};
        for (const mode of modes) {
          const row = mode === "test" ? await c.apps!.stripe.aiKey(true).then(() => getAccount(env.DB, c.companyId, "test")) : await getAccount(env.DB, c.companyId, "live");
          if (!row) {
            results[mode] = mode === "live" ? "not set up yet (setupPayments)" : "no account";
            continue;
          }
          try {
            const branding: Record<string, string> = {};
            for (const [k, img] of Object.entries(images)) {
              const f = await platformUpload(env, mode, row.account_id, { purpose: k === "icon" ? "business_icon" : "business_logo", ...img });
              branding[k] = f.id;
            }
            if (input.primaryColor) branding.primary_color = input.primaryColor;
            if (input.secondaryColor) branding.secondary_color = input.secondaryColor;
            await platformCall(env, mode, "POST", `/v1/accounts/${row.account_id}`, {
              ...(input.businessName ? { business_profile: { name: input.businessName } } : {}),
              ...(Object.keys(branding).length || input.statementDescriptor
                ? { settings: { ...(Object.keys(branding).length ? { branding } : {}), ...(input.statementDescriptor ? { payments: { statement_descriptor: input.statementDescriptor } } : {}) } }
                : {})
            });
            results[mode] = "updated";
          } catch (e) {
            results[mode] = `Stripe refused it: ${String((e as Error)?.message || e).slice(0, 200)}`;
          }
        }
        return { results };
      }
    })
  };
}

