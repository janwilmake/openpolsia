// Open Access's second part (research/open-access.md; the edge's part is
// app-open-gate.ts, loaded behind late() by entry.ts):
//
// - the 402 of a refused call (x402's shape, Stripe instead of crypto);
// - /.firmkit/key: sign in (Google and Microsoft through the app sign-in
//   broker, app-auth-broker.ts, or an email link) and get a key once
//   (fk_<id>.<secret>, only its SHA-256 kept), with a cookie for a browser;
// - /.firmkit/buy: Stripe Checkout on the company's live account (its own
//   connected account, or its founder's, stripe-owner.ts, tagged as the
//   proxy tags), a direct charge, at least about €5. Our fee is what the
//   Platform pricing rule takes from every payment on those accounts (fee.ts),
//   as for every other sale: no application fee is set here (the proxy
//   strips one for the same reason), so a company's own rate holds too;
//   /.firmkit/buy/done credits it (as the webhook does, whichever is first)
//   and shows a key when the buyer had none; login by payment: a card that
//   paid before brings the same balance back;
// - /.firmkit/balance: the caller's own statement, with its key;
// - an agent's top-up: a caller proven as a Firmkit company (AppGateway's
//   proof) whose credit ran out gets one top-up from the saved card of the
//   person who allowed it on /billing (open_autopay), as a direct charge on
//   the seller's account (the card cloned there), never through us;
// - the Connect webhook's part (stripe-connect.ts): credit, refunds;
// - the owner's overview (appUsage's answer, apps.ts usageReport).
//
// We never hold anyone's money: every payment is a direct charge on the
// selling company's own account, the balance is credit at that company's
// app, and Stripe is the source of truth for every amount.
import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { b64url, sha256, sha256Hex } from "../../platform/encode";
import { reserveDailyLimit } from "../../platform/caps";
import { companyBrand } from "../../platform/brand";
import { companyDo } from "../../platform/company-region";
import { sendPlatformEmail } from "../email/mail";
import { getAccount, platformCall, StripeApiError, type StripeMode } from "../payments/stripe-connect";
import { FEE_MIN } from "../payments/fee";
import { aloneInObject, beginSharing, sharedRoute, TAG } from "../payments/stripe-owner";
import {
  APP_AUTH_ERROR_PARAM,
  APP_AUTH_MICROSOFT_START_PATH,
  APP_AUTH_PARAM,
  APP_AUTH_START_PATH,
  appAuthDoor,
  audienceOf,
  brandSiteOrigin,
  emailUserId,
  sign,
  unsign,
  verifyAppAuthToken
} from "./app-auth";
import type { AppRecord, AppTarget, RecordVersion } from "./app-serve";
import { OPEN_BUY_PATH, OPEN_KEY_PATH, type CallerKind, type OpenConfig } from "./app-open-config";
import { ipHash, KEY_COOKIE, keyOf, kindOfId, moreThan, openMac, openStub, type OpenHooks, type OpenRef } from "./app-open-gate";

/** Limits of the pages and of agents' top-ups */
export const OPEN_LIMITS = {
  /** Keys made and email links sent per hashed IP, company and day */
  keysPerIpPerDay: 20,
  /** Checkout pages per hashed IP, company and day (card testing) */
  buysPerIpPerDay: 20,
  /** Email links per app and day */
  linksPerAppPerDay: 200,
  linkMs: 15 * 60_000,
  stateMs: 10 * 60_000,
  /** The most one Checkout may add (cents of the currency, times its €5 factor) */
  buyMaxFactor: 100,
  /** An agent's top-up that is in flight, and how long after a refusal no new one is tried */
  autoPendingMs: 2 * 60_000,
  autoRefusedMs: 24 * 3600_000,
  /** The month's most when a founder turns agents' top-ups on (EUR cents):
   *  four €5 top-ups, enough for an agent's work in a few apps, small
   *  enough that a runaway loop costs little */
  autoDefaultMonthCents: 2000,
  autoMaxMonthCents: 100_000,
  /** The account's currency is asked again after this */
  currencyMs: 3600_000
};

/** The description of every Open Access payment (and so of its charge):
 *  a refund of another payment costs no Stripe call */
export const OPEN_DESC = "Prepaid credit for ";
/** The consent text on /billing, stored with the switch */
export const AUTOPAY_CONSENT = (eur: string) =>
  `My company's apps may buy prepaid credit in other companies' Firmkit apps when their credit runs out, with my saved card, up to ${eur} a month. Each top-up is a payment to the company that sells it (its Stripe receipt comes to me); I can turn this off at any time.`;

const day = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const modeOf = (target: Pick<AppTarget, "env">): StripeMode => (target.env === "production" ? "live" : "test");
const refOf = (target: AppTarget, v: RecordVersion): OpenRef => ({ companyId: target.companyId, key: v.host!.key, env: target.env, ...(v.host!.region ? { region: v.host!.region } : {}) });

// ---------- Money: the seller's currency, about €5 in it ----------

/** About €5 in a currency (FEE_MIN's "about the same" amounts), rounded up
 *  to 100 of its smallest unit; null: a currency we know no amount for */
export function openMinimum(currency: string): number | null {
  const min = FEE_MIN[String(currency || "").toLowerCase()];
  return min ? Math.ceil((500 * min) / FEE_MIN.eur / 100) * 100 : null;
}
/** An amount in about-EUR cents (the agents' monthly most) */
export function aboutEur(cents: number, currency: string): number {
  const min = FEE_MIN[String(currency || "").toLowerCase()];
  return min ? Math.ceil((cents * FEE_MIN.eur) / min) : cents;
}

const accounts = new Map<string, { at: number; currency: string | null; live: boolean; account: string | null; shared: boolean }>();
/** The live (or test) account the company's sales go to, as for its other
 *  payments: its own connected account, or its founder's own account
 *  (stripe-owner.ts sharedRoute); whether it takes payments; and its
 *  currency (Stripe's default_currency) */
export async function sellerMoney(env: Env, companyId: string, mode: StripeMode, now = Date.now()): Promise<{ account: string | null; live: boolean; currency: string | null; shared: boolean }> {
  const k = companyId + ":" + mode;
  const hit = accounts.get(k);
  if (hit && now - hit.at < OPEN_LIMITS.currencyMs) return hit;
  const route = mode === "live" ? await sharedRoute(env, companyId, aloneInObject(env, companyId)).catch(() => null) : null;
  const row = route ? null : await getAccount(env.DB, companyId, mode).catch(() => null);
  const account = route ? (route.refused ? null : route.account.account_id) : row?.account_id || null;
  const enabled = route ? !!route.account.charges_enabled : !!row?.charges_enabled;
  let currency: string | null = null;
  if (account) currency = String((await platformCall(env, mode, "GET", `/v1/accounts/${account}`).catch(() => null))?.default_currency || "") || null;
  const out = { at: now, account, live: enabled && !!account && !!currency, currency, shared: !!route };
  if (accounts.size > 500) accounts.clear();
  accounts.set(k, out);
  return out;
}
/** Before a payment on the founder's own account: the company shares from
 *  then on (as the proxy's first live write); the reason when it can't */
async function mayWrite(env: Env, companyId: string, m: { shared: boolean }): Promise<string | null> {
  if (!m.shared) return null;
  const route = await sharedRoute(env, companyId, aloneInObject(env, companyId));
  return route ? beginSharing(env.DB, companyId, route) : "This company's payments moved: try again in a minute.";
}
export const forgetSellerMoney = () => accounts.clear();

// ---------- The 402 ----------

/** A refused call: what it costs, what gives more free calls, where to get
 *  a key and to buy credit (buy only with live payments on). Free calls
 *  only (no price): 429 until the next UTC day. */
export async function openRefused(env: Env, a: { target: AppTarget; v: RecordVersion; url: URL; kind: CallerKind; balance: number }): Promise<Response> {
  const cfg = a.v.open as OpenConfig;
  const origin = a.url.origin;
  const more: Record<string, number | string> = {};
  for (const k of moreThan(cfg, a.kind)) more[k] = Number(cfg.free[k]);
  more.key = origin + OPEN_KEY_PATH;
  const tomorrow = new Date(Date.parse(day()) + 86_400_000).toISOString();
  if (!cfg.price) return json(429, { error: "The free calls for today are used.", free_left: 0, resets: tomorrow, more }, { "Retry-After": String(Math.max(1, Math.ceil((Date.parse(tomorrow) - Date.now()) / 1000))) });
  const m = await sellerMoney(env, a.target.companyId, modeOf(a.target)).catch(() => ({ live: false, currency: null, account: null }));
  return json(402, {
    error: "Payment required: the free calls for today are used" + (a.balance > 0 ? " and the credit is less than one call." : "."),
    price: cfg.price,
    currency: m.currency || null,
    free_left: 0,
    ...(a.kind !== "ip" ? { balance: a.balance } : {}),
    more,
    ...(m.live && m.currency && openMinimum(m.currency) ? { buy: origin + OPEN_BUY_PATH } : {})
  });
}

// ---------- Pages ----------

const PAGE_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow"
};
function page(status: number, title: string, body: string, headers: Record<string, string> = {}): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head>` +
      `<body style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:10vh auto;padding:0 20px;color:#1a1a1a;line-height:1.5"><h1 style="font-size:22px">${escapeHtml(title)}</h1>${body}` +
      `<p style="margin-top:40px;font-size:12px;color:#888">Access and payments by Firmkit for this app.</p></body></html>`,
    { status, headers: { ...PAGE_HEADERS, ...headers } }
  );
}
const keyCookie = (key: string) => `${KEY_COOKIE}=${key}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=31536000`;
const STATE_COOKIE = "__Host-fk_state";

/** A new key for an identity: shown once, only its SHA-256 kept */
export async function mintKey(env: Env, ref: OpenRef, id: string, kind: CallerKind): Promise<string> {
  const key = `fk_${id}.${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const out = await openStub(env, ref, id).addKey({ ref, id, kind, keyHash: await sha256Hex(key) });
  if ("error" in out) throw new Error(out.error);
  return key;
}
function keyPage(key: string, origin: string, what: string): Response {
  return page(
    200,
    "Your key",
    `<p>${escapeHtml(what)} This key is shown once: keep it somewhere safe.</p><p><code style="word-break:break-all;background:#f3f3f3;padding:8px;display:block">${escapeHtml(key)}</code></p>` +
      `<p>Send it with each call: <code>Authorization: Bearer &lt;key&gt;</code>. This browser keeps it already. Your balance and calls: <a href="${escapeHtml(origin)}/.firmkit/balance">${escapeHtml(origin)}/.firmkit/balance</a>.</p>`,
    { "Set-Cookie": keyCookie(key) }
  );
}

/** The pages under /.firmkit/ of an app with "open" (the edge's openPages) */
export async function openPages(request: Request, env: Env, _ctx: ExecutionContext, target: AppTarget, rec: AppRecord): Promise<Response> {
  const v = rec.version!;
  const url = new URL(request.url);
  const secret = env.BETTER_AUTH_SECRET || "";
  if (!v.open || !v.host || !secret || !env.APP_OPEN) return json(404, { error: "Not found" });
  const ref = refOf(target, v);
  const ip = await ipHash(secret, request.headers.get("cf-connecting-ip") || "", day());
  try {
    if (url.pathname === OPEN_KEY_PATH) return await keyRoute(request, env, target, ref, url, ip.hash);
    if (url.pathname === OPEN_BUY_PATH) return await buyRoute(request, env, target, v, ref, url, ip.hash);
    if (url.pathname === OPEN_BUY_PATH + "/done") return await doneRoute(request, env, target, ref, url);
    if (url.pathname === "/.firmkit/balance") return await balanceRoute(request, env, ref);
  } catch (e) {
    console.error("open: page failed", target.companyId, target.app, url.pathname, String((e as Error)?.message || e).slice(0, 200));
    return page(503, "Not available", "<p>This page isn't available right now. Try again in a minute.</p>");
  }
  return json(404, { error: "Not found. The pages here: /.firmkit/key, /.firmkit/buy and /.firmkit/balance." });
}

/** GET /.firmkit/balance with the key: the balance, the latest paid calls,
 *  the days and the top-ups of that key's identity, nobody else's */
async function balanceRoute(request: Request, env: Env, ref: OpenRef): Promise<Response> {
  const k = keyOf(request);
  if (!k || k === "bad") return json(401, { error: "Send your key: Authorization: Bearer fk_..." });
  const s = await openStub(env, ref, k.id).statement({ ref, keyHash: await sha256Hex(k.key) });
  if (!s) return json(401, { error: "This key isn't valid here." });
  return json(200, s);
}

async function keyRoute(request: Request, env: Env, target: AppTarget, ref: OpenRef, url: URL, ipKey: string): Promise<Response> {
  const secret = env.BETTER_AUTH_SECRET;
  const origin = url.origin;
  // Back from the broker (Google or Microsoft)
  if (url.searchParams.has(APP_AUTH_ERROR_PARAM)) return page(400, "Sign in", "<p>Sign-in didn't finish. <a href=\"" + escapeHtml(origin + OPEN_KEY_PATH) + "\">Try again</a>.</p>");
  const token = url.searchParams.get(APP_AUTH_PARAM);
  if (token) {
    const c = await verifyAppAuthToken(secret, token);
    const st = await unsign<{ s: string; exp: number }>(secret, "open-state", cookieOf(request, STATE_COOKIE));
    if (!c || !st || c.aud !== audienceOf(target.companyId, target.app, target.env) || c.st !== b64url(await sha256(st.s))) return page(400, "Sign in", "<p>This sign-in isn't valid any more. <a href=\"" + escapeHtml(origin + OPEN_KEY_PATH) + "\">Try again</a>.</p>");
    if (!(await appAuthDoor(env, target.companyId).appAuthConsume(c.jti, c.exp))) return page(400, "Sign in", "<p>This sign-in was used already.</p>");
    if (!(await reserveDailyLimit(env.DB, `open_key:${target.companyId}:${ipKey}`, OPEN_LIMITS.keysPerIpPerDay))) return page(429, "Too many keys", "<p>Too many keys from here today. Try again tomorrow.</p>");
    const kind: CallerKind = c.pv === "microsoft" ? "microsoft" : "google";
    return keyPage(await mintKey(env, ref, c.sub, kind), origin, `Signed in with ${kind === "google" ? "Google" : "Microsoft"}.`);
  }
  // An email link
  const t = url.searchParams.get("t");
  if (t) {
    const l = await unsign<{ a: string; e: string; j: string; exp: number }>(secret, "open-email", t);
    if (!l || l.a !== audienceOf(target.companyId, target.app, target.env)) return page(400, "Sign in", "<p>This link isn't valid any more. <a href=\"" + escapeHtml(origin + OPEN_KEY_PATH) + "\">Ask for a new one</a>.</p>");
    if (!(await appAuthDoor(env, target.companyId).appAuthConsume(l.j, l.exp))) return page(400, "Sign in", "<p>This link was used already.</p>");
    return keyPage(await mintKey(env, ref, await emailUserId(secret, target.companyId, l.e), "email"), origin, `Signed in as ${l.e}.`);
  }
  if (request.method === "POST") {
    const f = await request.formData().catch(() => null);
    const email = String(f?.get("email") || "").trim().toLowerCase();
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(email)) return page(400, "Sign in", "<p>That isn't an email address.</p>");
    if (!(await reserveDailyLimit(env.DB, `open_key:${target.companyId}:${ipKey}`, OPEN_LIMITS.keysPerIpPerDay)) || !(await reserveDailyLimit(env.DB, `open_link:${target.companyId}:${target.app}`, OPEN_LIMITS.linksPerAppPerDay)))
      return page(429, "Too many links", "<p>Too many sign-in links today. Try again tomorrow.</p>");
    const exp = Date.now() + OPEN_LIMITS.linkMs;
    const link = `${origin}${OPEN_KEY_PATH}?t=${await sign(secret, "open-email", { a: audienceOf(target.companyId, target.app, target.env), e: email, j: crypto.randomUUID(), exp })}`;
    const brand = await companyBrand(env.DB, target.companyId);
    await sendPlatformEmail(env.RESEND_API_KEY, {
      to: email,
      subject: `Your key for ${url.hostname}`,
      text: ["Hi,", "", `Someone (you, we hope) asked for a key to use ${url.hostname}. Get it here (the link works once, for 15 minutes):`, link, "", "Didn't ask for it? Ignore this email."].join("\n"),
      look: { links: [{ url: link, button: "Get my key" }] },
      brand
    });
    return page(200, "Check your email", `<p>We sent a link to ${escapeHtml(email)}. It works once, for 15 minutes.</p>`);
  }
  // The page: sign in with Google, Microsoft or an email link
  const s = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const state = b64url(await sha256(s));
  const broker = await brandSiteOrigin(env, target.companyId);
  const to = encodeURIComponent(origin + OPEN_KEY_PATH);
  const cookie = await sign(secret, "open-state", { s, exp: Date.now() + OPEN_LIMITS.stateMs });
  return page(
    200,
    `A key for ${url.hostname}`,
    `<p>Sign in to get a key: it gives the free calls of how you sign in, and holds credit you buy.</p>` +
      `<p><a href="${escapeHtml(`${broker}${APP_AUTH_START_PATH}?to=${to}&state=${state}`)}">Sign in with Google</a> · <a href="${escapeHtml(`${broker}${APP_AUTH_MICROSOFT_START_PATH}?to=${to}&state=${state}`)}">Sign in with Microsoft</a></p>` +
      `<form method="post"><p><label>Or an email link: <input type="email" name="email" required></label> <button type="submit">Send</button></p></form>` +
      `<p>Or <a href="${escapeHtml(origin + OPEN_BUY_PATH)}">buy credit</a> without signing in: the key comes with it.</p>`,
    { "Set-Cookie": `${STATE_COOKIE}=${cookie}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${OPEN_LIMITS.stateMs / 1000}` }
  );
}

function cookieOf(request: Request, name: string): string | null {
  const m = new RegExp(`(?:^|;\\s*)${name.replace(/[-]/g, "\\-")}=([^;]*)`).exec(request.headers.get("cookie") || "");
  return m ? m[1] : null;
}

async function buyRoute(request: Request, env: Env, target: AppTarget, v: RecordVersion, ref: OpenRef, url: URL, ipKey: string): Promise<Response> {
  const cfg = v.open!;
  const mode = modeOf(target);
  const m = await sellerMoney(env, target.companyId, mode);
  const min = m.currency ? openMinimum(m.currency) : null;
  if (!cfg.price || !m.live || !m.account || !m.currency || !min) return page(409, "Not for sale", "<p>This app doesn't sell credit right now.</p>");
  const cur = m.currency.toUpperCase();
  const fmt = (c: number) => `${cur} ${(c / 100).toFixed(2)}`;
  const raw = url.searchParams.get("amount") ?? (request.method === "POST" ? String((await request.formData().catch(() => null))?.get("amount") ?? "") : null);
  if (raw === null) {
    return page(
      200,
      `Credit for ${url.hostname}`,
      `<p>One call costs ${escapeHtml(fmt(cfg.price))}. Credit is prepaid, at least ${escapeHtml(fmt(min))}; what it does when unused is in this app's terms.</p>` +
        `<form method="post"><p><label>Amount (${escapeHtml(cur)}): <input name="amount" type="number" min="${min / 100}" step="0.01" value="${min / 100}" required></label> <button type="submit">Pay with Stripe</button></p></form>`
    );
  }
  const cents = Math.round(Number(raw) * 100);
  if (!Number.isFinite(cents) || cents < min || cents > min * OPEN_LIMITS.buyMaxFactor) return page(400, "Amount", `<p>An amount from ${escapeHtml(fmt(min))} to ${escapeHtml(fmt(min * OPEN_LIMITS.buyMaxFactor))}.</p>`);
  // Card testing: Stripe's Radar, the minimum, and a few pages a day from one place
  if (!(await reserveDailyLimit(env.DB, `open_buy:${target.companyId}:${ipKey}`, OPEN_LIMITS.buysPerIpPerDay))) return page(429, "Too many", "<p>Too many payment pages from here today. Try again tomorrow.</p>");
  // Whose credit: the key this browser or agent has, else a new identity (its key comes after paying)
  const k = keyOf(request);
  const id = k && k !== "bad" ? k.id : "k_" + b64url(crypto.getRandomValues(new Uint8Array(18)));
  // firmkit_app: the app's name, for revenue per app (on the session and its PaymentIntent)
  const meta = { [TAG]: target.companyId, firmkit_app: target.app, fk_open: "1", fk_company: target.companyId, fk_app: target.app, fk_env: target.env, fk_key: ref.key, fk_region: ref.region || "", fk_id: id };
  if (mode === "live" && (await mayWrite(env, target.companyId, m))) return page(409, "Not for sale", "<p>This app doesn't sell credit right now.</p>");
  const session = await platformCall(
    env,
    mode,
    "POST",
    "/v1/checkout/sessions",
    {
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: m.currency, unit_amount: cents, product_data: { name: `Prepaid credit for ${url.hostname}` } } }],
      client_reference_id: id,
      metadata: meta,
      // A direct charge on the company's account (Stripe-Account); our fee is the Platform pricing rule's
      payment_intent_data: { description: OPEN_DESC + url.hostname, metadata: meta },
      success_url: `${url.origin}${OPEN_BUY_PATH}/done?s={CHECKOUT_SESSION_ID}`,
      cancel_url: `${url.origin}${OPEN_BUY_PATH}`
    },
    { account: m.account }
  );
  return new Response(null, { status: 303, headers: { Location: String(session.url), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

async function doneRoute(request: Request, env: Env, target: AppTarget, ref: OpenRef, url: URL): Promise<Response> {
  const s = url.searchParams.get("s") || "";
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(s)) return page(400, "Payment", "<p>This page needs the payment's id.</p>");
  const mode = modeOf(target);
  const m = await sellerMoney(env, target.companyId, mode);
  if (!m.account) return page(409, "Payment", "<p>This app doesn't sell credit right now.</p>");
  const session = await platformCall(env, mode, "GET", `/v1/checkout/sessions/${s}`, undefined, { account: m.account });
  const meta = session?.metadata || {};
  if (meta.fk_open !== "1" || meta.fk_company !== target.companyId || meta.fk_app !== target.app || meta.fk_env !== target.env) return page(404, "Payment", "<p>That payment isn't for this app.</p>");
  if (session.payment_status !== "paid") return page(202, "Payment", "<p>Stripe hasn't confirmed the payment yet. Reload this page in a minute.</p>");
  const out = await creditCheckout(env, mode, target.companyId, m.account, session);
  const k = keyOf(request);
  const has = k && k !== "bad" && k.id === meta.fk_id;
  // A key once per payment, for a buyer who has none yet
  if (!has && out && (await openStub(env, ref, out.target).keyForSession(session.id))) {
    return keyPage(await mintKey(env, ref, meta.fk_id, kindOfId(meta.fk_id)), url.origin, `Paid: your credit is ${(out.balance / 100).toFixed(2)} ${String(session.currency || "").toUpperCase()}.`);
  }
  return page(200, "Paid", `<p>Thank you: the credit is added${out ? ` (now ${(out.balance / 100).toFixed(2)} ${escapeHtml(String(session.currency || "").toUpperCase())})` : ""}.</p>`);
}

// ---------- Credit and refunds (the return page and the webhook) ----------

/** Which object a top-up of `id` paid with this card goes to: an identity
 *  bought without signing in, whose card paid before for another identity
 *  here, becomes that one (login by payment, as stripeflare does) */
async function creditTarget(env: Env, ref: OpenRef, id: string, fingerprint: string | null): Promise<string> {
  if (!fingerprint) return id;
  const secret = env.BETTER_AUTH_SECRET;
  const card = "c_" + b64url((await openMac(secret, "card", `${ref.companyId}|${fingerprint}`)).slice(0, 18));
  const owner = await openStub(env, ref, card).claimCard(id);
  if (owner === id || kindOfId(id) !== "key") return id;
  await openStub(env, ref, id).setAlias({ id, to: owner });
  return owner;
}

/** A paid Checkout Session of Open Access: credited once (its PaymentIntent),
 *  with what Stripe says was refunded already. Null: not ours. */
export async function creditCheckout(env: Env, mode: StripeMode, companyId: string, account: string, session: any): Promise<{ target: string; balance: number } | null> {
  const meta = session?.metadata || {};
  if (meta.fk_open !== "1" || meta.fk_company !== companyId || session.payment_status !== "paid" || typeof session.payment_intent !== "string") return null;
  const pi = await platformCall(env, mode, "GET", `/v1/payment_intents/${session.payment_intent}`, { expand: ["latest_charge"] }, { account });
  const charge = typeof pi?.latest_charge === "object" ? pi.latest_charge : null;
  const ref: OpenRef = { companyId, key: String(meta.fk_key), env: meta.fk_env === "production" ? "production" : "preview", ...(meta.fk_region === "eu" ? { region: "eu" as const } : {}) };
  const target = await creditTarget(env, ref, String(meta.fk_id), charge?.payment_method_details?.card?.fingerprint || null);
  const out = await openStub(env, ref, target).credit({ ref, id: target, kind: kindOfId(target), pi: pi.id, session: session.id, cents: Number(pi.amount_received ?? session.amount_total) || 0, currency: String(pi.currency || session.currency || ""), refunded: Number(charge?.amount_refunded) || 0 });
  if (out.credited) noteTopUp(env, companyId, meta.fk_app, ref.env, "buy", Number(pi.amount_received) || 0, target);
  return { target, balance: out.balance };
}

/** The Connect webhook's part (stripe-connect.ts handleConnectWebhook):
 *  true when the event was Open Access's. Stripe errors are thrown (the
 *  webhook answers 500, Stripe sends it again). */
export async function openStripeEvent(env: Env, mode: StripeMode, companyId: string, account: string, event: any): Promise<boolean> {
  const o = event?.data?.object;
  if (!o) return false;
  if ((event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") && o.metadata?.fk_open === "1" && o.metadata?.fk_company === companyId) {
    await creditCheckout(env, mode, companyId, account, o);
    return true;
  }
  if (event.type === "payment_intent.succeeded" && o.metadata?.fk_open === "1" && o.metadata?.fk_auto === "1" && o.metadata?.fk_company === companyId) {
    const ref: OpenRef = { companyId, key: String(o.metadata.fk_key), env: "production", ...(o.metadata.fk_region === "eu" ? { region: "eu" as const } : {}) };
    await openStub(env, ref, String(o.metadata.fk_id)).credit({ ref, id: String(o.metadata.fk_id), kind: "firmkit", pi: o.id, cents: Number(o.amount_received) || 0, currency: String(o.currency || ""), auto: true });
    return true;
  }
  if (event.type === "charge.refunded" && typeof o.payment_intent === "string" && (o.metadata?.fk_open === "1" || String(o.description || "").startsWith(OPEN_DESC))) {
    const meta = o.metadata?.fk_open === "1" ? o.metadata : (await platformCall(env, mode, "GET", `/v1/payment_intents/${o.payment_intent}`, undefined, { account }))?.metadata || {};
    if (meta.fk_open !== "1" || meta.fk_company !== companyId) return false;
    const ref: OpenRef = { companyId, key: String(meta.fk_key), env: meta.fk_env === "production" ? "production" : "preview", ...(meta.fk_region === "eu" ? { region: "eu" as const } : {}) };
    await openStub(env, ref, String(meta.fk_id)).refund({ ref, pi: o.payment_intent, refunded: Number(o.amount_refunded) || 0 });
    return true;
  }
  return false;
}

/** A top-up in the visits dataset (the owner's overview): never throws */
function noteTopUp(env: Env, companyId: string, app: string, appEnv: string, how: "buy" | "auto", cents: number, id: string) {
  try {
    env.APP_VISITS?.writeDataPoint({ indexes: [companyId], blobs: [String(app), appEnv, "topup", "", "", "", "", "", "", "", "topup", how, id], doubles: [...Array(16).fill(0), cents] });
  } catch {}
}

// ---------- An agent's top-up (a Firmkit company as the caller) ----------

/** The founder's switch (/billing): agents of the company may buy credit
 *  in other companies' apps, up to month_max_cents (about-EUR) a month */
export interface AutoPay {
  userId: string;
  monthMaxCents: number;
}
export async function autoPayOf(db: D1Database, companyId: string): Promise<AutoPay | null> {
  const r = await db.prepare(`SELECT user_id, month_max_cents FROM open_autopay WHERE company_id = ?`).bind(companyId).first<{ user_id: string; month_max_cents: number }>();
  return r && r.month_max_cents > 0 ? { userId: r.user_id, monthMaxCents: Number(r.month_max_cents) } : null;
}
/** Turn it on (with the consent text and time) or off */
export async function setAutoPay(db: D1Database, companyId: string, userId: string, monthMaxCents: number, now = Date.now()): Promise<void> {
  const at = new Date(now).toISOString();
  const eur = `€${(monthMaxCents / 100).toFixed(2)}`;
  await db
    .prepare(
      `INSERT INTO open_autopay (company_id, user_id, month_max_cents, consent_text, consented_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT(company_id) DO UPDATE SET user_id = ?2, month_max_cents = ?3, consent_text = CASE WHEN ?3 > 0 THEN ?4 ELSE consent_text END, consented_at = CASE WHEN ?3 > 0 THEN ?5 ELSE consented_at END, updated_at = ?5`
    )
    .bind(companyId, userId, Math.max(0, Math.floor(monthMaxCents)), AUTOPAY_CONSENT(eur), at)
    .run();
}

/** Stripe for agents' top-ups, replaced in the checks */
export const autoPayStripe = {
  /** The payer's saved card, cloned to the seller's account (Connect's
   *  "clone payment methods": the card is the platform customer's) */
  clone: (env: Env, account: string, customer: string, paymentMethod: string, key: string) =>
    platformCall(env, "live", "POST", "/v1/payment_methods", { customer, payment_method: paymentMethod }, { account, idempotencyKey: key, key: env.STRIPE_SECRET_KEY }),
  /** One off-session payment on the seller's account: a direct charge */
  charge: (env: Env, account: string, params: Record<string, unknown>, key: string) => platformCall(env, "live", "POST", "/v1/payment_intents", params, { account, idempotencyKey: key })
};

/** The edge's autoPay hook: one top-up of about €5 (at least one call) when
 *  the caller's company allowed it, the month's most isn't reached, no
 *  top-up of this caller at this app is in flight and none was refused in
 *  the last day. SCA, a decline or the cap: false, and the caller gets the
 *  402 with the buy link. Never retried. */
export async function openAutoPay(env: Env, a: { target: AppTarget; v: RecordVersion; ref: OpenRef; id: string; payer: { companyId: string; app: string } }, now = Date.now()): Promise<boolean> {
  const db = env.DB;
  if (a.target.env !== "production" || a.payer.companyId === a.target.companyId || !env.STRIPE_SECRET_KEY) return false;
  const consent = await autoPayOf(db, a.payer.companyId);
  if (!consent) return false;
  const m = await sellerMoney(env, a.target.companyId, "live");
  const min = m.currency ? openMinimum(m.currency) : null;
  if (!m.live || !m.account || !m.currency || !min) return false;
  if (await mayWrite(env, a.target.companyId, m)) return false;
  const cents = Math.max(min, Number(a.v.open?.price) || 0);
  const eur = aboutEur(cents, m.currency);
  const monthFrom = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString();
  const id = `fkap_${crypto.randomUUID()}`;
  // Claimed in one statement: the month's most, nothing in flight for this
  // caller here, no refusal of this seller in the last day
  const claimed = await db
    .prepare(
      `INSERT INTO open_autopay_charge (id, payer_company_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9
       WHERE (SELECT COALESCE(SUM(eur_cents), 0) FROM open_autopay_charge WHERE payer_company_id = ?2 AND created_at >= ?10 AND status != 'failed') + ?8 <= ?11
         AND NOT EXISTS (SELECT 1 FROM open_autopay_charge WHERE payer_company_id = ?2 AND seller_company_id = ?3 AND app = ?4 AND caller_id = ?5 AND status = 'pending' AND created_at >= ?12)
         AND NOT EXISTS (SELECT 1 FROM open_autopay_charge WHERE payer_company_id = ?2 AND seller_company_id = ?3 AND status = 'failed' AND created_at >= ?13)`
    )
    .bind(
      id,
      a.payer.companyId,
      a.target.companyId,
      a.target.app,
      a.id,
      cents,
      m.currency,
      eur,
      new Date(now).toISOString(),
      monthFrom,
      consent.monthMaxCents,
      new Date(now - OPEN_LIMITS.autoPendingMs).toISOString(),
      new Date(now - OPEN_LIMITS.autoRefusedMs).toISOString()
    )
    .run();
  if (!claimed.meta?.changes) return false;
  const end = (status: "succeeded" | "failed", reason: string | null, pi: string | null) =>
    db.prepare(`UPDATE open_autopay_charge SET status = ?, reason = ?, payment_intent = ? WHERE id = ?`).bind(status, reason, pi, id).run();
  const card = await db
    .prepare(`SELECT w.payment_method_id AS pm, b.stripe_customer_id AS customer, u.email AS email FROM wallet w JOIN user_billing b ON b.user_id = w.user_id JOIN "user" u ON u.id = w.user_id WHERE w.user_id = ?`)
    .bind(consent.userId)
    .first<{ pm: string | null; customer: string | null; email: string | null }>();
  if (!card?.pm || !card.customer) {
    await end("failed", "no saved card", null);
    return false;
  }
  const seller = await db.prepare(`SELECT name FROM company WHERE id = ?`).bind(a.target.companyId).first<{ name: string }>();
  const sellerName = seller?.name || "another company";
  let pi: any;
  try {
    const pm = await autoPayStripe.clone(env, m.account, card.customer, card.pm, id + ":pm");
    const meta = { [TAG]: a.target.companyId, firmkit_app: a.target.app, fk_open: "1", fk_auto: "1", fk_company: a.target.companyId, fk_app: a.target.app, fk_env: "production", fk_key: a.ref.key, fk_region: a.ref.region || "", fk_id: a.id, fk_payer: a.payer.companyId };
    // A direct charge on the seller's account: no transfer_data, no
    // on_behalf_of, no transfer: the seller is the merchant of record. Our
    // fee: the Platform pricing rule's, as on every payment there
    pi = await autoPayStripe.charge(
      env,
      m.account,
      {
        amount: cents,
        currency: m.currency,
        payment_method: pm.id,
        confirm: true,
        off_session: true,
        description: OPEN_DESC + a.target.app,
        ...(card.email ? { receipt_email: card.email } : {}),
        metadata: meta
      },
      id + ":pi"
    );
  } catch (e) {
    const err = e instanceof StripeApiError ? e.body?.error : null;
    await end("failed", String(err?.code || err?.decline_code || (e as Error)?.message || "error").slice(0, 100), err?.payment_intent?.id || null);
    return false;
  }
  if (pi?.status !== "succeeded") {
    await end("failed", String(pi?.status || "unknown"), pi?.id || null);
    return false;
  }
  await end("succeeded", null, pi.id);
  await openStub(env, a.ref, a.id).credit({ ref: a.ref, id: a.id, kind: "firmkit", pi: pi.id, cents, currency: m.currency, auto: true });
  noteTopUp(env, a.target.companyId, a.target.app, "production", "auto", cents, a.id);
  // The caller's company log: which app, which seller, how much
  const before = await db
    .prepare(`SELECT 1 AS x FROM open_autopay_charge WHERE payer_company_id = ? AND seller_company_id = ? AND status = 'succeeded' AND id != ? LIMIT 1`)
    .bind(a.payer.companyId, a.target.companyId, id)
    .first();
  const amount = `${m.currency.toUpperCase()} ${(cents / 100).toFixed(2)}`;
  const did = `${before ? "" : `First top-up at ${sellerName}: `}${amount} of credit in the app ${a.target.app} of ${sellerName}, for your app ${a.payer.app}, paid with the saved card (Stripe's receipt comes from ${sellerName}).`;
  await (companyDo(env, a.payer.companyId) as unknown as { openLog(did: string): Promise<void> }).openLog(did).catch((e) => console.error("open: top-up not in the log", String(e).slice(0, 160)));
  return true;
}

/** The edge's hooks */
export const openHooks: OpenHooks = { refused: openRefused, autoPay: (env, a) => openAutoPay(env, a) };

// ---------- The owner's overview (appUsage) ----------

/** Analytics Engine's SQL API (APP_VISITS), when the account and a read token are set */
async function visitsSql(env: Env, q: string): Promise<any[] | null> {
  const acct = env.APP_VISITS_ACCOUNT_ID;
  const token = env.APP_VISITS_READ_TOKEN;
  if (!acct || !token) return null;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/analytics_engine/sql`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: q, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  return ((await res.json().catch(() => null)) as { data?: any[] } | null)?.data || null;
}

/** Per app with "open": calls by kind (free, paid, refused) and cents of
 *  the last 30 days, top-ups (bought and agents' apart), and the callers
 *  with the most credit (their exact balance from their objects) */
export async function openOverview(env: Env, companyId: string, apps: { app: string; env: "preview" | "production"; ref: OpenRef }[]): Promise<Record<string, unknown>[]> {
  const word = (s: string) => "'" + s.replace(/[^\w.-]/g, "") + "'";
  const out: Record<string, unknown>[] = [];
  for (const a of apps.slice(0, 10)) {
    const where = `index1 = ${word(companyId)} AND blob1 = ${word(a.app)} AND blob2 = ${word(a.env)} AND blob11 != '' AND timestamp > NOW() - INTERVAL '30' DAY`;
    const calls = await visitsSql(env, `SELECT blob11 AS kind, blob12 AS how, SUM(_sample_interval) AS n, SUM(double17 * _sample_interval) AS cents FROM openpolsia_app_visits WHERE ${where} GROUP BY kind, how`).catch(() => null);
    const top = await visitsSql(env, `SELECT blob13 AS id, SUM(double17 * _sample_interval) AS cents FROM openpolsia_app_visits WHERE ${where} AND blob11 = 'topup' GROUP BY id ORDER BY cents DESC LIMIT 5`).catch(() => null);
    const agents = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cents), 0) AS cents, MAX(currency) AS currency FROM open_autopay_charge WHERE seller_company_id = ? AND app = ? AND status = 'succeeded' AND created_at >= ?`)
      .bind(companyId, a.app, new Date(Date.now() - 30 * 86_400_000).toISOString())
      .first<{ n: number; cents: number; currency: string | null }>()
      .catch(() => null);
    const balances = [];
    for (const t of (top || []).filter((t) => typeof t.id === "string" && /^[a-z]_[A-Za-z0-9_-]{8,40}$/.test(t.id))) {
      const l = await openStub(env, a.ref, t.id).ledger().catch(() => null);
      if (l) balances.push({ caller: l.id, kind: l.kind, balance: l.balance, lastCalls: l.calls.slice(0, 5) });
    }
    out.push({
      app: a.app,
      env: a.env,
      last30Days: calls ? calls.map((r) => ({ kind: r.kind, how: r.how, calls: Math.round(Number(r.n)), cents: Math.round(Number(r.cents)) })) : "Not available: the visits' statistics need APP_VISITS_ACCOUNT_ID and APP_VISITS_READ_TOKEN on the server.",
      agentTopUps: { count: Number(agents?.n) || 0, cents: Number(agents?.cents) || 0, ...(agents?.currency ? { currency: agents.currency } : {}) },
      topBalances: balances,
      note: "Calls are sampled at volume (about); balances and each caller's paid calls are exact. Refunds: in Stripe (stripeWrite POST /v1/refunds); the refund lowers that caller's credit."
    });
  }
  return out;
}

declare module "../../platform/types" {
  interface Env {
    /** Open Access's overview reads APP_VISITS with Analytics Engine's SQL API */
    APP_VISITS_ACCOUNT_ID?: string;
    APP_VISITS_READ_TOKEN?: string;
  }
}
