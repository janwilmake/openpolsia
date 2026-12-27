// Open Access's second part (research/open-access.md; the edge's part is
// app-open-gate.ts, loaded behind late() by entry.ts):
//
// - the 402 of a refused call (x402's shape, Stripe instead of crypto);
// - /.firmkit/key: sign in (Google and Microsoft through the app sign-in
//   broker, app-auth-broker.ts, or an email link) and get a key once
//   (fk_<object name>.<secret>, only its SHA-256 kept), with a cookie for a
//   browser;
// - /.firmkit/buy: Stripe Checkout on the company's live account (its own
//   connected account, or its founder's, stripe-owner.ts, tagged as the
//   proxy tags), a direct charge, at least about €5. Our fee is what the
//   Platform pricing rule takes from every payment on those accounts (fee.ts),
//   as for every other sale: no application fee is set here (the proxy
//   strips one for the same reason), so a company's own rate holds too;
//   /.firmkit/buy/done credits it (as the webhook does, whichever is first)
//   and shows a key only to a buyer who had none, for the identity /buy
//   made for that very session; login by payment: a card that paid before
//   for such an identity brings the same balance back;
// - /.firmkit/balance: the caller's own statement, with its key;
// - an agent's top-up: a caller proven as a Firmkit company (AppGateway's
//   proof) whose credit ran out gets one top-up from the saved card of the
//   company's payer, when they gave their mandate (Agents buying,
//   agent-mandate.ts: one per person, across the companies they pay for),
//   as a direct charge on the seller's account (the card cloned there),
//   never through us;
// - the Connect webhook's part (stripe-connect.ts): credit, refunds, disputes;
// - deleting: refused while callers have credit (openCreditLeft), then the
//   objects go with the app (openWipe);
// - the owner's overview (appUsage's answer, apps.ts usageReport).
//
// We never hold anyone's money: every payment is a direct charge on the
// selling company's own account, the balance is credit at that company's
// app, and Stripe is the source of truth for every amount.
import type { Env } from "../../platform/types";
import { adminEmails, escapeHtml } from "../../platform/types";
import { b64url, sha256, sha256Hex } from "../../platform/encode";
import { reserveDailyLimit } from "../../platform/caps";
import { alertOwner, claimAccountAlert, releaseAccountAlert } from "../../platform/owner-alert";
import { tellFounder } from "../../platform/confirm-switch";
import { appsBrandOf, companyBrand } from "../../platform/brand";
import { companyDo } from "../../platform/company-region";
import { sendPlatformEmail } from "../email/mail";
import { getAccount, platformCall, StripeApiError, type StripeMode } from "../payments/stripe-connect";
import { FEE_MIN } from "../payments/fee";
import { decimalsOf, moneyText } from "../payments/money";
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
import { ordersOpen } from "../../platform/order-terms";
import { MANDATE_MAX_SQL, MANDATE_ON_SQL } from "../payments/agent-mandate";
import { COUNTS_SQL, TIED_SQL, agentPayer } from "../payments/agent-payer";
import { maxPriceOf, OPEN_BUY_PATH, OPEN_KEY_PATH, type CallerKind, type OpenConfig } from "./app-open-config";
import { callerId, ipHash, KEY_COOKIE, keyOf, moreThan, newOpenName, OPEN_IP_SHARDS, openMac, openName, openStub, registerOpen, type OpenHooks, type OpenRef } from "./app-open-gate";

/** Limits of the pages and of agents' top-ups */
export const OPEN_LIMITS = {
  /** Keys made per hashed IP, app environment and day (the IP counters) */
  keysPerIpPerDay: 20,
  /** Email links per hashed IP, app environment and day, before the app's own limit */
  linksPerIpPerDay: 3,
  /** Checkout pages per hashed IP, app environment and day (card testing) */
  buysPerIpPerDay: 20,
  /** Email links per app and day, and per company and day across all its apps */
  linksPerAppPerDay: 200,
  linksPerCompanyPerDay: 300,
  linkMs: 15 * 60_000,
  stateMs: 10 * 60_000,
  /** The most one Checkout may add (cents of the currency, times its €5 factor) */
  buyMaxFactor: 100,
  /** An agent's top-up that is in flight, and how long after a refusal no new one is tried */
  autoPendingMs: 2 * 60_000,
  autoRefusedMs: 24 * 3600_000,
  /** An order that isn't finished after this is openOrdersTick's (one takes a minute at most) */
  orderLateMs: 5 * 60_000,
  /** ... which Stripe knows nothing of after this: it was never charged */
  orderNoneMs: 15 * 60_000,
  /** ... that it still can't finish after this: a person is told, again every week until it ends */
  orderPersonMs: 30 * 60_000,
  /** The account's currency is asked again after this */
  currencyMs: 3600_000
};

/** The description of every Open Access payment (and so of its charge):
 *  a refund of another payment costs no Stripe call */
export const OPEN_DESC = "Prepaid credit for ";

const day = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const modeOf = (target: Pick<AppTarget, "env">): StripeMode => (target.env === "production" ? "live" : "test");
const refOf = (target: AppTarget, v: RecordVersion): OpenRef => ({ companyId: target.companyId, key: v.host!.key, env: target.env, inc: v.host!.incarnation, ...(v.host!.region ? { region: v.host!.region } : {}) });

// ---------- Money: the seller's currency, about €5 in it ----------

/** About €5 in a currency (FEE_MIN's "about the same" amounts), rounded up
 *  to 100 of its smallest unit; null: a currency we know no amount for */
export function openMinimum(currency: string): number | null {
  const min = FEE_MIN[String(currency || "").toLowerCase()];
  return min ? Math.ceil((500 * min) / FEE_MIN.eur / 100) * 100 : null;
}
/** What one order may cost (app-open-gate.ts ORDER_PRICE_HEADER): about
 *  €0.50 to €100, in the currency's smallest unit; null: one we can't charge
 *  an order in */
export function orderBounds(currency: string): { min: number; max: number } | null {
  const five = openMinimum(currency);
  // (Stripe's own least is lower than a tenth of about €5, but in koruna)
  return five ? { min: Math.max(five / 10, String(currency).toLowerCase() === "czk" ? 1500 : 0), max: five * 20 } : null;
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
    ...(maxPriceOf(cfg) > cfg.price ? { max_price: maxPriceOf(cfg) } : {}),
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
      `<p style="margin-top:40px;font-size:12px;color:#888">Access and payments by ${BRAND_MARK} for this app.</p></body></html>`,
    { status, headers: { ...PAGE_HEADERS, ...headers } }
  );
}
/** The footer's brand: the host's (the apps domain), else the company's, set by openPages */
const BRAND_MARK = "\u0000brand\u0000";
async function branded(res: Response, name: string): Promise<Response> {
  if (!String(res.headers.get("content-type") || "").startsWith("text/html")) return res;
  return new Response((await res.text()).replace(BRAND_MARK, escapeHtml(name)), res);
}
const keyCookie = (key: string) => `${KEY_COOKIE}=${key}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=31536000`;
const STATE_COOKIE = "__Host-fk_state";

/** A new key for an identity: shown once, only its SHA-256 kept */
export async function mintKey(env: Env, ref: OpenRef, name: string, kind: CallerKind): Promise<string> {
  const key = `fk_${name}.${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const out = await openStub(env, ref, name).addKey({ ref, id: name, kind, keyHash: await sha256Hex(key) });
  if ("error" in out) throw new Error(out.error);
  await registerOpen(env, ref, name);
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

type Ip = { hash: string; shard: number };
/** One more of a page's per-IP limit today, counted in the IP counters
 *  (hashed IPs live only there, 24 hours) */
const ipLimit = (env: Env, ref: OpenRef, ip: Ip, what: string, max: number) => openStub(env, ref, `ip-${ip.shard}`).limit({ key: `${what}:${ip.hash}`, day: day(), max });

/** The pages under /.firmkit/ of an app with "open" (the edge's openPages) */
export async function openPages(request: Request, env: Env, _ctx: ExecutionContext, target: AppTarget, rec: AppRecord): Promise<Response> {
  const v = rec.version!;
  const url = new URL(request.url);
  const secret = env.BETTER_AUTH_SECRET || "";
  if (!v.open || !v.host || !secret || !env.APP_OPEN) return json(404, { error: "Not found" });
  const ref = refOf(target, v);
  const ip = await ipHash(secret, request.headers.get("cf-connecting-ip") || "", day());
  const brand = (appsBrandOf(url.hostname) || (await companyBrand(env.DB, target.companyId))).name;
  try {
    if (url.pathname === OPEN_KEY_PATH) return await branded(await keyRoute(request, env, target, ref, url, ip), brand);
    if (url.pathname === OPEN_BUY_PATH) return await branded(await buyRoute(request, env, target, v, ref, url, ip), brand);
    if (url.pathname === OPEN_BUY_PATH + "/done") return await branded(await doneRoute(request, env, target, ref, url), brand);
    if (url.pathname === "/.firmkit/balance") return await balanceRoute(request, env, ref);
  } catch (e) {
    console.error("open: page failed", target.companyId, target.app, url.pathname, String((e as Error)?.message || e).slice(0, 200));
    return branded(page(503, "Not available", "<p>This page isn't available right now. Try again in a minute.</p>"), brand);
  }
  return json(404, { error: "Not found. The pages here: /.firmkit/key, /.firmkit/buy and /.firmkit/balance." });
}

/** GET /.firmkit/balance with the key: the balance, the latest paid calls,
 *  the days and the top-ups of that key's identity, nobody else's. Its id:
 *  the one the app sees (getCaller). */
async function balanceRoute(request: Request, env: Env, ref: OpenRef): Promise<Response> {
  const k = keyOf(request);
  if (!k || k === "bad") return json(401, { error: "Send your key: Authorization: Bearer fk_..." });
  const s = await openStub(env, ref, k.id).statement({ ref, keyHash: await sha256Hex(k.key) });
  if (!s) return json(401, { error: "This key isn't valid here." });
  return json(200, { ...s, id: await callerId(env.BETTER_AUTH_SECRET, ref, s.id) });
}

async function keyRoute(request: Request, env: Env, target: AppTarget, ref: OpenRef, url: URL, ip: Ip): Promise<Response> {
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
    if (!(await ipLimit(env, ref, ip, "key", OPEN_LIMITS.keysPerIpPerDay))) return page(429, "Too many keys", "<p>Too many keys from here today. Try again tomorrow.</p>");
    const kind: CallerKind = c.pv === "microsoft" ? "microsoft" : "google";
    return keyPage(await mintKey(env, ref, await openName(secret, target.companyId, `${kind}:${c.sub}`), kind), origin, `Signed in with ${kind === "google" ? "Google" : "Microsoft"}.`);
  }
  // An email link
  const t = url.searchParams.get("t");
  if (t) {
    const l = await unsign<{ a: string; e: string; j: string; exp: number }>(secret, "open-email", t);
    if (!l || l.a !== audienceOf(target.companyId, target.app, target.env)) return page(400, "Sign in", "<p>This link isn't valid any more. <a href=\"" + escapeHtml(origin + OPEN_KEY_PATH) + "\">Ask for a new one</a>.</p>");
    if (!(await appAuthDoor(env, target.companyId).appAuthConsume(l.j, l.exp))) return page(400, "Sign in", "<p>This link was used already.</p>");
    return keyPage(await mintKey(env, ref, await openName(secret, target.companyId, `email:${await emailUserId(secret, target.companyId, l.e)}`), "email"), origin, `Signed in as ${l.e}.`);
  }
  if (request.method === "POST") {
    const f = await request.formData().catch(() => null);
    const email = String(f?.get("email") || "").trim().toLowerCase();
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(email)) return page(400, "Sign in", "<p>That isn't an email address.</p>");
    // A few links per IP first, so a few IPs can't use up the app's day
    if (
      !(await ipLimit(env, ref, ip, "link", OPEN_LIMITS.linksPerIpPerDay)) ||
      !(await reserveDailyLimit(env.DB, `open_link:${target.companyId}:${target.app}`, OPEN_LIMITS.linksPerAppPerDay)) ||
      !(await reserveDailyLimit(env.DB, `open_link_co:${target.companyId}`, OPEN_LIMITS.linksPerCompanyPerDay))
    )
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

/** Open Access's metadata on a Checkout Session, its PaymentIntent and an
 *  agent's PaymentIntent: object names only (opaque), never a person */
function openMeta(target: AppTarget, ref: OpenRef, obj: string, more: Record<string, string> = {}): Record<string, string> {
  // firmkit_app: the app's name, for revenue per app
  return { [TAG]: target.companyId, firmkit_app: target.app, fk_open: "1", fk_company: target.companyId, fk_app: target.app, fk_env: target.env, fk_key: ref.key, fk_inc: ref.inc || "", fk_region: ref.region || "", fk_obj: obj, ...more };
}
/** The objects' place, from that metadata */
const refOfMeta = (companyId: string, meta: Record<string, any>): OpenRef => ({
  companyId,
  key: String(meta.fk_key),
  env: meta.fk_env === "production" ? "production" : "preview",
  ...(meta.fk_inc ? { inc: String(meta.fk_inc) } : {}),
  ...(meta.fk_region === "eu" ? { region: "eu" as const } : {})
});

async function buyRoute(request: Request, env: Env, target: AppTarget, v: RecordVersion, ref: OpenRef, url: URL, ip: Ip): Promise<Response> {
  const cfg = v.open!;
  const mode = modeOf(target);
  const m = await sellerMoney(env, target.companyId, mode);
  // At least about €5, and at least one call's most (no credit too small to use)
  const min = m.currency && openMinimum(m.currency) ? Math.max(openMinimum(m.currency)!, maxPriceOf(cfg)) : null;
  if (!cfg.price || !m.live || !m.account || !m.currency || !min) return page(409, "Not for sale", "<p>This app doesn't sell credit right now.</p>");
  const cur = m.currency;
  const unit = 10 ** decimalsOf(cur);
  const fmt = (c: number) => moneyText(c, cur);
  const most = maxPriceOf(cfg);
  const raw = url.searchParams.get("amount") ?? (request.method === "POST" ? String((await request.formData().catch(() => null))?.get("amount") ?? "") : null);
  if (raw === null) {
    return page(
      200,
      `Credit for ${url.hostname}`,
      `<p>One call costs ${escapeHtml(fmt(cfg.price))}${most > cfg.price ? ` (the app may set it up to ${escapeHtml(fmt(most))} for a call; that much is held while it runs)` : ""}. Credit is prepaid, at least ${escapeHtml(fmt(min))}; what it does when unused is in this app's terms.</p>` +
        `<form method="post"><p><label>Amount (${escapeHtml(cur.toUpperCase())}): <input name="amount" type="number" min="${min / unit}" step="${1 / unit}" value="${min / unit}" required></label> <button type="submit">Pay with Stripe</button></p></form>`
    );
  }
  const cents = Math.round(Number(raw) * unit);
  if (!Number.isFinite(cents) || cents < min || cents > min * OPEN_LIMITS.buyMaxFactor) return page(400, "Amount", `<p>An amount from ${escapeHtml(fmt(min))} to ${escapeHtml(fmt(min * OPEN_LIMITS.buyMaxFactor))}.</p>`);
  // Card testing: Stripe's Radar, the minimum, and a few pages a day from one place
  if (!(await ipLimit(env, ref, ip, "buy", OPEN_LIMITS.buysPerIpPerDay))) return page(429, "Too many", "<p>Too many payment pages from here today. Try again tomorrow.</p>");
  // Whose credit: the key this browser or agent has, once its object knows
  // that key; else a new identity, whose key comes after paying
  const k = keyOf(request);
  let obj: string | null = null;
  if (k && k !== "bad") {
    const c = await openStub(env, ref, k.id).checkKey(await sha256Hex(k.key));
    if (c.ok && c.currency && c.currency !== cur) return page(409, "Currency", `<p>Your credit here is in ${escapeHtml(c.currency.toUpperCase())}, and this app sells in ${escapeHtml(cur.toUpperCase())} now: ask the app's owner.</p>`);
    if (c.ok) obj = k.id;
  }
  const fresh = !obj;
  if (!obj) obj = newOpenName();
  if (mode === "live" && (await mayWrite(env, target.companyId, m))) return page(409, "Not for sale", "<p>This app doesn't sell credit right now.</p>");
  const meta = openMeta(target, ref, obj, fresh ? { fk_new: "1" } : {});
  const session = await platformCall(
    env,
    mode,
    "POST",
    "/v1/checkout/sessions",
    {
      mode: "payment",
      line_items: [{ quantity: 1, price_data: { currency: cur, unit_amount: cents, product_data: { name: `Prepaid credit for ${url.hostname}` } } }],
      metadata: meta,
      // A direct charge on the company's account (Stripe-Account); our fee is the Platform pricing rule's
      payment_intent_data: { description: OPEN_DESC + url.hostname, metadata: meta },
      success_url: `${url.origin}${OPEN_BUY_PATH}/done?s={CHECKOUT_SESSION_ID}`,
      cancel_url: `${url.origin}${OPEN_BUY_PATH}`
    },
    { account: m.account }
  );
  // The new identity's key is shown once, for this session only (doneRoute)
  if (fresh) {
    await openStub(env, ref, obj).expectSession({ id: obj, session: String(session.id) });
    await registerOpen(env, ref, obj);
  }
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
  if (meta.fk_open !== "1" || meta.fk_company !== target.companyId || meta.fk_app !== target.app || meta.fk_env !== target.env || String(meta.fk_inc || "") !== (ref.inc || "")) return page(404, "Payment", "<p>That payment isn't for this app.</p>");
  if (session.payment_status !== "paid") return page(202, "Payment", "<p>Stripe hasn't confirmed the payment yet. Reload this page in a minute.</p>");
  const out = await creditCheckout(env, mode, target.companyId, m.account, session);
  const cur = String(session.currency || "");
  if (out?.mixed) return page(409, "Payment", `<p>This payment is in ${escapeHtml(cur.toUpperCase())}, and your credit here in another currency: ask the app's owner for a refund.</p>`);
  const now = out ? ` (now ${escapeHtml(moneyText(out.balance, cur))})` : "";
  // A key only for an identity this page made for this very session (never
  // for one that was signed in, or another's), once
  const obj = String(meta.fk_obj || "");
  if (meta.fk_new === "1" && /^o_[A-Za-z0-9_-]{24}$/.test(obj)) {
    // The key first, then stored with the session's mark in one step
    const key = `fk_${obj}.${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    if (await openStub(env, ref, obj).keyForSession({ session: String(session.id), keyHash: await sha256Hex(key) })) return keyPage(key, url.origin, `Paid: your credit is added${now}.`);
  }
  return page(200, "Paid", `<p>Thank you: the credit is added${now}.</p>`);
}

// ---------- Credit, refunds and disputes (the return page and the webhook) ----------

/** Login by payment (as stripeflare does): a new identity bought without
 *  signing in, paid with a card that paid before for another such identity
 *  here, becomes that one (its calls and credit go there). Its credit then
 *  follows the alias. */
async function cardLogin(env: Env, ref: OpenRef, obj: string, fingerprint: string | null, currency: string): Promise<void> {
  if (!fingerprint) return;
  const card = "c_" + b64url((await openMac(env.BETTER_AUTH_SECRET, "card", `${ref.companyId}|${fingerprint}`)).slice(0, 18));
  const owner = await openStub(env, ref, card).claimCard(obj);
  await registerOpen(env, ref, card);
  if (owner === obj) return;
  // Credit in another currency there: this payment stays with the new identity (credited there)
  const there = await openStub(env, ref, owner).ledger({ ref });
  if (there?.currency && there.currency !== currency.toLowerCase()) return;
  await openStub(env, ref, obj).setAlias({ ref, id: obj, to: owner });
}

/** A paid Checkout Session of Open Access: credited once (its PaymentIntent),
 *  with what Stripe says was refunded already, to the object it names (or
 *  where that one points). Null: not ours. */
export async function creditCheckout(env: Env, mode: StripeMode, companyId: string, account: string, session: any): Promise<{ target: string; balance: number; mixed?: true } | null> {
  const meta = session?.metadata || {};
  const obj = String(meta.fk_obj || "");
  if (meta.fk_open !== "1" || meta.fk_company !== companyId || session.payment_status !== "paid" || typeof session.payment_intent !== "string" || !/^o_[A-Za-z0-9_-]{24}$/.test(obj)) return null;
  const pi = await platformCall(env, mode, "GET", `/v1/payment_intents/${session.payment_intent}`, { expand: ["latest_charge"] }, { account });
  const charge = typeof pi?.latest_charge === "object" ? pi.latest_charge : null;
  const ref = refOfMeta(companyId, meta);
  const cents = Number(pi.amount_received ?? session.amount_total) || 0;
  const currency = String(pi.currency || session.currency || "");
  // Paid after the app was deleted for good (a late bank payment): refunded, never credited to rows nobody sees
  const gone = { mode, account, app: String(meta.fk_app || ""), obj, pi: { id: pi.id, cents, currency } };
  if (await openGone(env, ref)) {
    await goneTopUp(env, ref, gone, false);
    return null;
  }
  if (meta.fk_new === "1") await cardLogin(env, ref, obj, charge?.payment_method_details?.card?.fingerprint || null, currency);
  const out = await creditTopUp(env, ref, obj, { kind: "key", pi: pi.id, session: session.id, cents, currency, refunded: Number(charge?.amount_refunded) || 0 });
  // Its objects were wiped since the check above (the delete ran meanwhile)
  if (out.gone) {
    await goneTopUp(env, ref, gone, out.gone.seen);
    return null;
  }
  if (out.mixed) console.error("open: a top-up in another currency than the credit's, not credited", companyId, pi.id);
  if (out.credited) noteTopUp(env, companyId, meta.fk_app, ref.env, "buy", cents, out.to);
  return { target: out.to, balance: out.balance, ...(out.mixed ? { mixed: true as const } : {}) };
}

/** The PaymentIntent's metadata when it is Open Access's for this company */
async function openMetaOf(env: Env, mode: StripeMode, companyId: string, account: string, o: any): Promise<Record<string, any> | null> {
  if (typeof o?.payment_intent !== "string") return null;
  const meta = o.metadata?.fk_open === "1" ? o.metadata : (await platformCall(env, mode, "GET", `/v1/payment_intents/${o.payment_intent}`, undefined, { account }))?.metadata || {};
  return meta.fk_open === "1" && meta.fk_company === companyId && /^o_[A-Za-z0-9_-]{24}$/.test(String(meta.fk_obj || "")) ? meta : null;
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
    // Only a top-up openAutoPay claimed (its row), for this seller and caller
    const meta = o.metadata;
    const row = await env.DB.prepare(`SELECT id, status FROM open_autopay_charge WHERE id = ? AND seller_company_id = ? AND caller_id = ?`).bind(String(meta.fk_charge || ""), companyId, String(meta.fk_obj || "")).first<{ id: string; status: string }>();
    if (!row) return false;
    // An order: only the call that charged it adds its credit. While that
    // may still run (pending) the row just says it is paid; ended without its
    // app being asked: the money goes back. openOrdersTick does both, and
    // tells the buyer. One that went back already stays over
    if (meta.fk_order) {
      const paid = await env.DB.prepare(`UPDATE open_autopay_charge SET status = 'succeeded', payment_intent = ? WHERE id = ? AND status = 'pending'`).bind(o.id, row.id).run();
      if (!paid.meta?.changes)
        await env.DB.prepare(`UPDATE open_autopay_charge SET status = 'succeeded', reason = 'refund', payment_intent = ? WHERE id = ? AND status != 'succeeded' AND COALESCE(reason, '') NOT LIKE 'refunded%'`).bind(o.id, row.id).run();
      return true;
    }
    if (row.status !== "succeeded") await env.DB.prepare(`UPDATE open_autopay_charge SET status = 'succeeded', reason = NULL, payment_intent = ? WHERE id = ?`).bind(o.id, row.id).run();
    const ref = refOfMeta(companyId, meta);
    const gone = { mode, account, app: String(meta.fk_app || ""), obj: String(meta.fk_obj), pi: { id: String(o.id), cents: Number(o.amount_received) || 0, currency: String(o.currency || "") } };
    if (await openGone(env, ref)) {
      await goneTopUp(env, ref, gone, false);
      return true;
    }
    const out = await creditTopUp(env, ref, String(meta.fk_obj), { kind: "firmkit", pi: o.id, cents: gone.pi.cents, currency: gone.pi.currency, auto: true });
    if (out.gone) await goneTopUp(env, ref, gone, out.gone.seen);
    return true;
  }
  // An order's refund that Stripe took and that failed later: a person's. One
  // of a placed order (a return) is the seller's own; one not noted as over
  // yet, openOrdersTick's. Before migration 0189 or 0203 there are no orders
  if (event.type === "refund.failed") {
    const row = mode === "live" && o.payment_intent ? await env.DB.prepare(`${ORDER_ROWS} WHERE payment_intent = ? AND seller_company_id = ? AND id LIKE 'fkor%'`).bind(String(o.payment_intent), companyId).first<OrderRow>().catch((e) => {
      if (noTable(e) || noColumn(e)) return null;
      throw e;
    }) : null;
    if (!row) return false;
    if (row.status !== "failed" || (row.reason !== WENT_BACK && row.reason !== UNCLEAR_BACK)) return true;
    // (an old event sent again, after another refund did go through: still over)
    const now = refundsOf(await autoPayStripe.refunds(env, account, String(o.payment_intent)), row.cents);
    if (now.went) return true;
    // (the app never said how it ended: that still isn't known)
    const how = row.reason === UNCLEAR_BACK ? "person" : "bounced";
    await tellOrder(env, row, how, { tag: now.failed?.id ?? String(o.id) });
    await env.DB.prepare(`UPDATE open_autopay_charge SET status = 'succeeded', reason = ? WHERE id = ? AND status = 'failed'`).bind(how, row.id).run();
    return true;
  }
  if (event.type === "charge.refunded" && (o.metadata?.fk_open === "1" || String(o.description || "").startsWith(OPEN_DESC))) {
    const meta = await openMetaOf(env, mode, companyId, account, o);
    if (!meta) return false;
    const ref = refOfMeta(companyId, meta);
    // Also for an app deleted for good: a wipe that stopped keeps objects
    // with credit, and a wiped one (its tombstone) changes nothing. Only a
    // payment never noted (refunded as gone before any credit) is skipped
    if (!(await openPiKnown(env, ref, String(o.payment_intent)))) return true;
    // Less credit: the object first, then D1 (never too low there)
    await openStub(env, ref, String(meta.fk_obj)).refund({ ref, pi: o.payment_intent, refunded: Number(o.amount_refunded) || 0 });
    await notePi(env, ref, o.payment_intent, String(meta.fk_obj), 0, Number(o.amount_refunded) || 0);
    return true;
  }
  if (event.type === "charge.dispute.funds_withdrawn" || event.type === "charge.dispute.funds_reinstated") {
    const meta = await openMetaOf(env, mode, companyId, account, o);
    if (!meta) return false;
    const ref = refOfMeta(companyId, meta);
    if (!(await openPiKnown(env, ref, String(o.payment_intent)))) return true;
    const withdrawn = event.type === "charge.dispute.funds_withdrawn";
    const d = { id: String(o.id), pi: String(o.payment_intent), amount: Number(o.amount) || 0, withdrawn };
    // More credit (reinstated): D1 first; less (withdrawn): the object first
    if (!withdrawn) await noteDispute(env, ref, d);
    await openStub(env, ref, String(meta.fk_obj)).dispute({ ref, ...d });
    if (withdrawn) await noteDispute(env, ref, d);
    return true;
  }
  return false;
}

const noTable = (e: unknown) => /no such table/i.test(String((e as Error)?.message ?? e));
/** ... or before migration 0203 */
const noColumn = (e: unknown) => /no such column/i.test(String((e as Error)?.message ?? e));
/** A D1 write that is skipped before migration 0189 */
const soft = (p: Promise<unknown>) =>
  p.then(
    () => {},
    (e) => {
      if (!noTable(e)) throw e;
    }
  );

/** A top-up's amounts as Stripe says them (absolute, so a repeat changes
 *  nothing and a failed write heals when Stripe sends the event again):
 *  D1 open_pi, what the delete check adds up */
function notePi(env: Env, ref: OpenRef, pi: string, object: string, cents: number, refunded: number): Promise<void> {
  return soft(
    env.DB.prepare(
      `INSERT INTO open_pi (company_id, pi, app_key, env, inc, region, object, cents, refunded) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(company_id, pi) DO UPDATE SET cents = MAX(cents, excluded.cents), refunded = MAX(refunded, excluded.refunded)`
    )
      .bind(ref.companyId, pi, ref.key, ref.env, ref.inc || "", ref.region || "", object, Math.max(0, Math.trunc(cents)), Math.max(0, Math.trunc(refunded)))
      .run()
  );
}
/** A dispute's state in D1 (open_pi_dispute): withdrawn, reinstated, once each */
function noteDispute(env: Env, ref: OpenRef, d: { id: string; pi: string; amount: number; withdrawn: boolean }): Promise<void> {
  return soft(
    env.DB.prepare(
      `INSERT INTO open_pi_dispute (company_id, dispute, pi, amount, withdrawn, reinstated) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(company_id, dispute) DO UPDATE SET amount = MAX(amount, excluded.amount), withdrawn = MAX(withdrawn, excluded.withdrawn), reinstated = MAX(reinstated, excluded.reinstated)`
    )
      .bind(ref.companyId, d.id, d.pi, Math.max(0, Math.trunc(d.amount)), d.withdrawn ? 1 : 0, d.withdrawn ? 0 : 1)
      .run()
  );
}

/** A paid top-up credited: D1 first (the amount, the object listed as
 *  credited), then the object, then where it went (an alias), listed again
 *  also when an earlier try credited it already, and the payment marked as
 *  credited (open_pi.credited). A failure anywhere throws (the webhook
 *  answers 500) and Stripe's next try finishes it. */
async function creditTopUp(env: Env, ref: OpenRef, obj: string, a: { kind: CallerKind; pi: string; session?: string; cents: number; currency: string; refunded?: number; auto?: boolean }) {
  await notePi(env, ref, a.pi, obj, a.cents, a.refunded || 0);
  await registerOpen(env, ref, obj, true);
  const out = await openStub(env, ref, obj).credit({ ref, id: obj, ...a });
  // Wiped meanwhile: the listing just made is not true (nothing was credited)
  if (out.gone && !out.gone.seen) await soft(env.DB.prepare(`DELETE FROM open_object WHERE company_id = ? AND app_key = ? AND env = ? AND inc = ? AND object = ?`).bind(ref.companyId, ref.key, ref.env, ref.inc || "", obj).run());
  if (out.gone || out.mixed) return out;
  if (out.to !== obj) await registerOpen(env, ref, out.to, true);
  await soft(env.DB.prepare(`UPDATE open_pi SET credited = 1 WHERE company_id = ? AND pi = ?`).bind(ref.companyId, a.pi).run());
  return out;
}

/** The app incarnation's Open Access objects were wiped (open_gone) */
async function openGone(env: Env, ref: OpenRef): Promise<boolean> {
  try {
    return !!(await env.DB.prepare(`SELECT 1 AS x FROM open_gone WHERE company_id = ?1 AND app_key = ?2 AND (env = '*' OR env = ?3) AND (inc = '*' OR inc = ?4) LIMIT 1`)
      .bind(ref.companyId, ref.key, ref.env, ref.inc || "")
      .first());
  } catch (e) {
    if (noTable(e)) return false;
    throw e;
  }
}

/** Not a payment of an app deleted for good, or one we noted (open_pi):
 *  its refunds and disputes apply */
async function openPiKnown(env: Env, ref: OpenRef, pi: string): Promise<boolean> {
  if (!(await openGone(env, ref))) return true;
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM open_pi WHERE company_id = ? AND pi = ?`).bind(ref.companyId, pi).first());
}

interface GoneTopUp {
  mode: StripeMode;
  account: string;
  app: string;
  /** The identity it was paid for */
  obj: string;
  pi: { id: string; cents: number; currency: string };
}
/** Whether a payment may have been credited (its credit maybe spent): a
 *  person decides then. Never noted in open_pi: never credited (notePi
 *  comes first and throws). Noted: credited there, its identity listed as
 *  credited, or the identity (or where it points, also wiped) says so. */
async function maybeCredited(env: Env, ref: OpenRef, g: GoneTopUp): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT object, credited FROM open_pi WHERE company_id = ? AND pi = ?`).bind(ref.companyId, g.pi.id).first<{ object: string; credited: number }>();
  if (!row) return false;
  if (Number(row.credited)) return true;
  const obj = row.object || g.obj;
  const listed = await env.DB.prepare(`SELECT 1 AS x FROM open_object WHERE company_id = ? AND app_key = ? AND env = ? AND inc = ? AND object = ? AND credited = 1`)
    .bind(ref.companyId, ref.key, ref.env, ref.inc || "", obj)
    .first();
  if (listed) return true;
  return openStub(env, ref, obj).seen({ ref, pi: g.pi.id });
}

/** A top-up for an app deleted for good. Once per payment (open_gone_refund):
 *  one that was never credited is refunded in full; one that was (by the
 *  object, or open_pi.credited: its credit may have been spent) goes to a
 *  person, in the company's log and to the admins. Stripe's "already
 *  refunded" or a disputed charge counts as done. */
async function goneTopUp(env: Env, ref: OpenRef, g: GoneTopUp, seenByObject: boolean): Promise<void> {
  const done = await env.DB.prepare(`SELECT status FROM open_gone_refund WHERE company_id = ? AND pi = ?`).bind(ref.companyId, g.pi.id).first<{ status: string }>().catch((e) => {
    if (noTable(e)) return null;
    throw e;
  });
  if (done) return;
  const credited = seenByObject || (await maybeCredited(env, ref, g));
  const money = moneyText(g.pi.cents, g.pi.currency);
  const app = g.app || ref.key;
  let status: "refunded" | "done" | "person" = "person";
  let refund: string | null = null;
  let did: string;
  if (credited) {
    did = `Not refunded by itself: ${money} (Stripe ${g.pi.id}) for credit in the app ${app}, which was deleted for good, had been credited, and may have been spent. A person decides whether to refund it.`;
    await alertOwner(env, null, "Open Access: a top-up for a deleted app needs a person", `<p>${escapeHtml(did)} Company ${escapeHtml(ref.companyId)}.</p>`);
  } else {
    try {
      const r = await platformCall(env, g.mode, "POST", "/v1/refunds", { payment_intent: g.pi.id, metadata: { fk_open: "1", fk_gone: "1" } }, { account: g.account, idempotencyKey: `fk_gone:${g.pi.id}` });
      status = "refunded";
      refund = String(r?.id || "");
      did = `Refunded ${money} (Stripe ${g.pi.id}): it paid for credit in the app ${app} after that app was deleted for good.`;
    } catch (e) {
      const code = e instanceof StripeApiError ? String(e.body?.error?.code || "") : "";
      if (code !== "charge_already_refunded" && code !== "charge_disputed") throw e;
      status = "done";
      did = `${money} (Stripe ${g.pi.id}) for credit in the app ${app}, deleted for good: Stripe says it is ${code === "charge_disputed" ? "disputed" : "refunded already"}; nothing more to do.`;
    }
  }
  await soft(
    env.DB.prepare(
      `INSERT INTO open_gone_refund (company_id, pi, app_key, env, inc, cents, currency, refund, status, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
       ON CONFLICT(company_id, pi) DO NOTHING`
    )
      .bind(ref.companyId, g.pi.id, ref.key, ref.env, ref.inc || "", g.pi.cents, g.pi.currency, refund, status, new Date().toISOString())
      .run()
  );
  console.log("open: a top-up for a deleted app", status, ref.companyId, g.pi.id);
  await (companyDo(env, ref.companyId) as unknown as { openLog(did: string): Promise<void> }).openLog(did).catch((e) => console.error("open: not in the log", String(e).slice(0, 160)));
}

/** A paid top-up for a company that doesn't have these payments (moved: they
 *  went to another company; else it was deleted): no app here credits it.
 *  Kept once per payment (open_gone_refund, status person), then told to the
 *  admins (one email per Stripe account a day), who decide; one credited
 *  before is done. Throws when it can't be kept (Stripe sends the event
 *  again). Apps set metadata freely, so the company it names must be the one
 *  that sold it (from.soldBy: a founder's account, by our own tag), one this
 *  account moved from (stripe_account.moved_from), or, on an account nobody
 *  has now, a company that is gone. */
export async function uncreditedTopUp(env: Env, event: any, from: { has: string | null; owner: boolean; soldBy: string | null }): Promise<void> {
  const o = event.data.object;
  const m = o.metadata;
  const companyId = String(m.fk_company || "");
  const known = from.owner
    ? companyId === from.soldBy
    : from.has
      ? await env.DB.prepare(`SELECT 1 AS x FROM stripe_account a, json_each(a.moved_from) f WHERE a.account_id = ? AND f.value = ?`).bind(event.account, companyId).first()
      : companyId && !(await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(companyId).first());
  if (!known) return;
  const moved = !!from.has;
  const ref = refOfMeta(companyId, m);
  const pi = String(o.payment_intent || o.id || "");
  const none = (e: unknown) => {
    if (noTable(e)) return null;
    throw e;
  };
  const row = await env.DB.prepare(`SELECT credited FROM open_pi WHERE company_id = ? AND pi = ?`).bind(companyId, pi).first<{ credited: number }>().catch(none);
  if (Number(row?.credited)) return;
  const cents = Number(o.amount_total ?? o.amount_received) || 0;
  const kept = await env.DB.prepare(`INSERT INTO open_gone_refund (company_id, pi, app_key, env, inc, cents, currency, status, at) VALUES (?, ?, ?, ?, ?, ?, ?, 'person', ?) ON CONFLICT(company_id, pi) DO NOTHING`)
    .bind(companyId, pi, ref.key || "", ref.env || "", ref.inc || "", cents, String(o.currency || ""), new Date().toISOString())
    .run()
    .catch(none);
  if (kept && !kept.meta?.changes) return;
  const what = `${event.type} ${String(o.id || "")} (payment ${pi}, ${cents} ${String(o.currency || "")}) on ${event.account}, for the app ${String(m.fk_app || "")} of company ${companyId}`;
  console.error("stripe open access top-up for a company that is gone", what);
  const why = moved ? "The company it names doesn't have these payments any more" : "The company is gone";
  // (Noted, but no credit confirmed: its object may have it)
  const credit = row ? "it isn't sure whether it was credited: check that first, then" : "nothing was credited:";
  await alertOwner(env, `open-topup:${event.account}`, `Open Access: a top-up for a ${moved ? "company whose payments moved" : "deleted company"}`, `<p>${escapeHtml(what)}. ${why}, so ${credit} refund it on that Stripe account. More of them on this account within a day come without an email: all are in open_gone_refund, status person.</p>`, 24 * 3600 * 1000).catch((e) => console.error("open: admins not told", String(e).slice(0, 160)));
}

/** A top-up in the visits dataset (the owner's overview): never throws */
function noteTopUp(env: Env, companyId: string, app: string, appEnv: string, how: "buy" | "auto", cents: number, obj: string) {
  try {
    env.APP_VISITS?.writeDataPoint({ indexes: [companyId], blobs: [String(app), appEnv, "topup", "", "", "", "", "", "", "", "topup", how, obj], doubles: [...Array(16).fill(0), cents] });
  } catch {}
}

// ---------- An agent's top-up (a Firmkit company as the caller) ----------

/** Stripe for agents' top-ups, replaced in the checks */
export const autoPayStripe = {
  /** The payer's saved card, cloned to the seller's account (Connect's
   *  "clone payment methods": the card is the platform customer's) */
  clone: (env: Env, account: string, customer: string, paymentMethod: string, key: string) =>
    platformCall(env, "live", "POST", "/v1/payment_methods", { customer, payment_method: paymentMethod }, { account, idempotencyKey: key, key: env.STRIPE_SECRET_KEY }),
  /** One off-session payment on the seller's account: a direct charge */
  charge: (env: Env, account: string, params: Record<string, unknown>, key: string) => platformCall(env, "live", "POST", "/v1/payment_intents", params, { account, idempotencyKey: key }),
  /** A payment that wants the cardholder (SCA) or another card: cancelled, so it can't be finished later past the cap */
  cancel: (env: Env, account: string, pi: string) => platformCall(env, "live", "POST", `/v1/payment_intents/${pi}/cancel`, {}, { account }),
  /** An order's payment, read only (openOrdersTick): by its id, or among the
   *  account's payments of those minutes (seconds) by the order it names.
   *  Null: there is none. Throws when Stripe can't say it */
  find: async (env: Env, account: string, a: { pi: string | null; order: string; from: number; to: number }): Promise<any | null> => {
    if (a.pi) {
      const pi = await platformCall(env, "live", "GET", `/v1/payment_intents/${a.pi}`, { expand: ["latest_charge"] }, { account });
      if (!pi?.id) throw new Error("Stripe's answer couldn't be read");
      return pi;
    }
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await platformCall(env, "live", "GET", "/v1/payment_intents", { limit: 100, created: { gte: a.from, lte: a.to }, expand: ["data.latest_charge"], ...(after ? { starting_after: after } : {}) }, { account });
      const hit = list.data.find((p: any) => p.metadata?.fk_charge === a.order);
      if (hit || !list.has_more) return hit ?? null;
      after = list.data[list.data.length - 1].id;
    }
    throw new Error("too many payments to look through");
  },
  /** An order the app didn't place: its payment back in full */
  refund: (env: Env, account: string, pi: string, key: string) => platformCall(env, "live", "POST", "/v1/refunds", { payment_intent: pi, metadata: { fk_open: "1", fk_order: "1" } }, { account, idempotencyKey: key }),
  /** A payment's refunds, read only */
  refunds: async (env: Env, account: string, pi: string): Promise<StripeRefund[]> => (await platformCall(env, "live", "GET", "/v1/refunds", { payment_intent: pi, limit: 100 }, { account })).data
};
interface StripeRefund {
  id?: string;
  status?: string;
  amount: number;
  metadata?: Record<string, string> | null;
}
const UNFINISHED = new Set(["requires_action", "requires_payment_method", "requires_confirmation"]);

/** The edge's autoPay hook: one top-up of about €5 (at least one call's
 *  most) when the calling company's payer gave their mandate (Agents
 *  buying, agent-mandate.ts) for their saved card, their month's most
 *  across all the companies they pay for isn't reached, the seller isn't tied
 *  to the calling company (TIED_SQL), the caller owes nothing, its credit is in the seller's currency,
 *  no top-up of this caller at this app is in flight and none of theirs was
 *  refused there in the last day. SCA, a decline or the cap: false (an
 *  unfinished payment is cancelled), and the caller gets the 402 with the
 *  buy link. Never retried. Production only. */
export async function openAutoPay(env: Env, a: { target: AppTarget; v: RecordVersion; ref: OpenRef; id: string; payer: { companyId: string; app: string } }, now = Date.now()): Promise<boolean> {
  const db = env.DB;
  if (a.target.env !== "production" || a.payer.companyId === a.target.companyId || !env.STRIPE_SECRET_KEY) return false;
  const who = await agentPayer(env, a.payer.companyId, a.target.companyId);
  if (who?.why !== "ok" || !who.mandate) return false;
  const mandate = who.mandate;
  const m = await sellerMoney(env, a.target.companyId, "live");
  const min = m.currency ? openMinimum(m.currency) : null;
  if (!m.live || !m.account || !m.currency || !min) return false;
  const mine = await openStub(env, a.ref, a.id).ledger({ ref: a.ref });
  if (mine && (mine.balance < 0 || (mine.currency && mine.currency !== m.currency))) return false;
  if (await mayWrite(env, a.target.companyId, m)) return false;
  // One top-up is about €5, never more: an app whose single call may cost
  // more is never paid this way (the agent gets the 402, a person decides)
  const cents = min;
  if (a.v.open && maxPriceOf(a.v.open) > cents) return false;
  const eur = aboutEur(cents, m.currency);
  const monthFrom = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString();
  const id = `fkap_${crypto.randomUUID()}`;
  // Claimed in one statement: the mandate still on for this card (a
  // turn-off stops the next top-up), the payer's month's most across all
  // their companies (a refused payment that reached Stripe counts: it may
  // still be paid), the seller not tied to the caller (TIED_SQL: nobody who
  // runs or pays for it is in the calling company), nothing in flight for this caller here, no refusal of
  // the payer's at this seller in the last day
  const claimed = await db
    .prepare(
      `INSERT INTO open_autopay_charge (id, payer_company_id, payer_user_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, created_at)
       SELECT ?1, ?2, ?13, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9
       WHERE ${MANDATE_ON_SQL("?13", "?14")}
         AND NOT ${TIED_SQL("?2", "?3", "?13", "?15")}
         AND (SELECT COALESCE(SUM(c.eur_cents), 0) FROM open_autopay_charge c WHERE c.payer_user_id = ?13 AND c.created_at >= ?10 AND ${COUNTS_SQL("c")}) + ?8 <= ${MANDATE_MAX_SQL("?13")}
         AND NOT EXISTS (SELECT 1 FROM open_autopay_charge WHERE payer_company_id = ?2 AND seller_company_id = ?3 AND app = ?4 AND caller_id = ?5 AND status = 'pending' AND created_at >= ?11)
         AND NOT EXISTS (SELECT 1 FROM open_autopay_charge WHERE payer_user_id = ?13 AND seller_company_id = ?3 AND id NOT LIKE 'fkor%' AND status IN ('failed', 'unknown') AND created_at >= ?12)`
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
      new Date(now - OPEN_LIMITS.autoPendingMs).toISOString(),
      new Date(now - OPEN_LIMITS.autoRefusedMs).toISOString(),
      who.userId,
      mandate.paymentMethod,
      who.sellerPayerId
    )
    .run();
  if (!claimed.meta?.changes) return false;
  const paid = await chargeCard(env, { id, target: a.target, ref: a.ref, obj: a.id, payer: a.payer.companyId, account: m.account, cents, currency: m.currency, card: { pm: mandate.paymentMethod, customer: mandate.customer }, email: who.email, description: OPEN_DESC + a.target.app });
  if ("why" in paid) return false;
  const seller = await db.prepare(`SELECT name FROM company WHERE id = ?`).bind(a.target.companyId).first<{ name: string }>();
  const sellerName = seller?.name || "another company";
  noteTopUp(env, a.target.companyId, a.target.app, "production", "auto", cents, a.id);
  // The caller's company log: which app, which seller, how much
  const before = await db
    .prepare(`SELECT 1 AS x FROM open_autopay_charge WHERE payer_company_id = ? AND seller_company_id = ? AND status = 'succeeded' AND id != ? LIMIT 1`)
    .bind(a.payer.companyId, a.target.companyId, id)
    .first();
  const amount = moneyText(cents, m.currency);
  const did = `${before ? "" : `First top-up at ${sellerName}: `}${amount} of credit in the app ${a.target.app} of ${sellerName}, for ${a.payer.app ? `your app ${a.payer.app}` : "your AI (useApp)"}, paid with the card of this company's payer (Agents buying; Stripe's receipt comes from ${sellerName}).`;
  await (companyDo(env, a.payer.companyId) as unknown as { openLog(did: string): Promise<void> }).openLog(did).catch((e) => console.error("open: top-up not in the log", String(e).slice(0, 160)));
  return paid.credited;
}

/** One payment with a payer's saved card for a caller's credit: the card
 *  cloned to the seller's account, one off-session direct charge there
 *  (id: its open_autopay_charge row, claimed before), credited. Refused or
 *  unfinished: cancelled, nothing charged. No answer from Stripe: "unsure",
 *  the row unknown until the webhook finds it. Charged, but not credited:
 *  broke (a top-up: thrown, the webhook credits it). */
async function chargeCard(
  env: Env,
  a: { id: string; target: AppTarget; ref: OpenRef; obj: string; payer: string; account: string; cents: number; currency: string; card: { pm: string; customer: string }; email: string | null; description: string; order?: true }
): Promise<{ pi: string; credited: boolean; broke?: true } | { why: "bank" | "declined" | "unsure" }> {
  const { id, card, account } = a;
  // (the webhook may have marked it succeeded already: never back to failed then)
  const end = (status: "succeeded" | "failed" | "unknown", reason: string | null, pi: string | null) =>
    env.DB.prepare(`UPDATE open_autopay_charge SET status = ?, reason = ?, payment_intent = COALESCE(?, payment_intent) WHERE id = ? AND status != 'succeeded'`).bind(status, reason, pi, id).run();
  // (nothing was paid, or nobody knows: what to answer doesn't hang on this row)
  const over = (status: "failed" | "unknown", reason: string, pi: string | null) => end(status, reason, pi).catch((e) => console.error("open: payment's end not noted", id, String(e).slice(0, 160)));
  /** Whether it can't be paid any more */
  const closed = async (pi: any): Promise<boolean> => {
    if (!pi?.id || !UNFINISHED.has(String(pi.status))) return !pi?.id || pi.status === "canceled";
    return autoPayStripe.cancel(env, account, pi.id).then(
      () => true,
      (e) => (console.error("open: unfinished top-up not cancelled", pi.id, String(e).slice(0, 160)), false)
    );
  };
  let pi: any;
  let charging = false;
  try {
    const pm = await autoPayStripe.clone(env, account, card.customer, card.pm, id + ":pm");
    charging = true;
    // fk_charge: the row the webhook credits by; fk_obj: the caller's object (opaque)
    const meta = openMeta(a.target, a.ref, a.obj, { fk_auto: "1", fk_charge: id, fk_payer: a.payer, ...(a.order ? { fk_order: id } : {}) });
    // A direct charge on the seller's account: no transfer_data, no
    // on_behalf_of, no transfer: the seller is the merchant of record. Our
    // fee: the Platform pricing rule's, as on every payment there
    pi = await autoPayStripe.charge(
      env,
      account,
      {
        amount: a.cents,
        currency: a.currency,
        payment_method: pm.id,
        confirm: true,
        off_session: true,
        description: a.description,
        ...(a.email ? { receipt_email: a.email } : {}),
        metadata: meta
      },
      id + ":pi"
    );
  } catch (e) {
    const err = e instanceof StripeApiError ? e.body?.error : null;
    // No answer (or Stripe's own error) while charging: it may still be
    // paid. Kept as unknown with its idempotency key: it counts toward the
    // month's most, and the webhook finds it by fk_charge
    if (charging && !err?.payment_intent && (!(e instanceof StripeApiError) || e.status >= 500 || e.status === 429)) {
      await over("unknown", `no answer from Stripe (idempotency key ${id}:pi)`, null);
      return { why: "unsure" };
    }
    const shut = await closed(err?.payment_intent);
    const code = String(err?.code || err?.decline_code || (e as Error)?.message || "error").slice(0, 100);
    // (an order that may still be paid isn't over: openOrdersTick)
    await over(!shut && a.order ? "unknown" : "failed", code, err?.payment_intent?.id || null);
    return { why: !shut ? "unsure" : code === "authentication_required" ? "bank" : "declined" };
  }
  // An answer that broke off (platformCall gives {} then): it may be paid
  if (!pi?.id) {
    await over("unknown", `Stripe's answer couldn't be read (idempotency key ${id}:pi)`, null);
    return { why: "unsure" };
  }
  if (pi?.status !== "succeeded") {
    const shut = await closed(pi);
    await over(!shut && a.order ? "unknown" : "failed", String(pi?.status || "unknown"), pi?.id || null);
    return { why: !shut ? "unsure" : pi?.status === "requires_action" ? "bank" : "declined" };
  }
  const credit = async () => {
    await end("succeeded", null, pi.id);
    return creditTopUp(env, a.ref, a.obj, { kind: "firmkit", pi: pi.id, cents: a.cents, currency: a.currency, auto: true });
  };
  if (a.order) {
    const out = await credit().catch((e) => (console.error("open: order paid, not credited", id, String(e).slice(0, 160)), null));
    return !out || out.gone || out.mixed ? { pi: pi.id, credited: false, broke: true } : { pi: pi.id, credited: out.credited };
  }
  const out = await credit();
  if (out.gone) {
    await goneTopUp(env, a.ref, { mode: "live", account, app: a.target.app, obj: a.obj, pi: { id: pi.id, cents: a.cents, currency: a.currency } }, out.gone.seen);
    return { why: "unsure" };
  }
  return { pi: pi.id, credited: out.credited };
}

// ---------- An order a person said yes to in the chat ----------

/** The edge's payOrder hook (app-open-gate.ts openOrder): the exact price
 *  from the saved card of the person who said yes, who must be the one who
 *  pays for the calling company (payer_user_id). Their yes is for this one
 *  order, so no mandate and none of its monthly most (COUNTS_SQL);
 *  the day's most is confirm-in-chat.ts's. Otherwise a top-up's rules:
 *  production, live payments, a seller not tied to the caller, a direct
 *  charge on the seller's account. The row's id is the order's: a second
 *  try of one order charges nothing, and neither does another order of
 *  theirs there while one runs (two yeses at once), or within a minute. Throws only before the charge: after
 *  it, whatever breaks, the money goes back here. */
export async function openPayOrder(env: Env, a: Parameters<OpenHooks["payOrder"]>[1], now = Date.now()): ReturnType<OpenHooks["payOrder"]> {
  const { order, target } = a;
  if (target.env !== "production" || a.payer === target.companyId || !env.STRIPE_SECRET_KEY) return { why: "refused" };
  const [who, m] = await Promise.all([agentPayer(env, a.payer, target.companyId), sellerMoney(env, target.companyId, "live")]);
  if (!who || who.why === "seller" || who.userId !== order.userId || who.card?.pm !== order.paymentMethod || !(await ordersOpen(env, now))) return { why: "refused" };
  if (!m.live || !m.account || !m.currency || m.currency !== order.currency) return { why: "refused" };
  const may = orderBounds(m.currency);
  if (!may || order.cents < may.min || order.cents > may.max) return { why: "refused" };
  // (owing there, or credit in another currency: its money couldn't pay for the order)
  const mine = await openStub(env, a.ref, a.id).ledger({ ref: a.ref });
  if (mine && (mine.balance < 0 || (mine.currency && mine.currency !== m.currency))) return { why: "refused" };
  if (await mayWrite(env, target.companyId, m)) return { why: "refused" };
  const claimed = await env.DB.prepare(
    `INSERT INTO open_autopay_charge (id, payer_company_id, payer_user_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, created_at)
     SELECT ?1, ?2, ?10, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', ?9 WHERE NOT ${TIED_SQL("?2", "?3", "?10", "?11")}
       AND NOT EXISTS (SELECT 1 FROM open_autopay_charge WHERE payer_user_id = ?10 AND seller_company_id = ?3 AND id LIKE 'fkor%'
         AND (status IN ('pending', 'unknown') OR (status = 'succeeded' AND (COALESCE(reason, 'asked') = 'asked' OR created_at >= ?12))))
     ON CONFLICT(id) DO NOTHING`
  )
    .bind(order.id, a.payer, target.companyId, target.app, a.id, order.cents, m.currency, aboutEur(order.cents, m.currency), new Date(now).toISOString(), who.userId, who.sellerPayerId, new Date(now - 60_000).toISOString())
    .run();
  if (!claimed.meta?.changes) return { why: "refused" };
  const paid = await chargeCard(env, { id: order.id, target, ref: a.ref, obj: a.id, payer: a.payer, account: m.account, cents: order.cents, currency: m.currency, card: who.card!, email: who.email, description: `${OPEN_DESC}an order in ${target.app}`, order: true });
  const back = async (pi: string) => ({ why: await openRefundOrder(env, { target, ref: a.ref, id: a.id, order, pi }) });
  if ("why" in paid) {
    if (paid.why !== "unsure") return { why: paid.why };
    // The webhook may have said it is paid before we gave up on Stripe: back
    // now (not read: the row is openOrdersTick's to finish)
    const row = await env.DB.prepare(`SELECT payment_intent AS pi FROM open_autopay_charge WHERE id = ? AND status = 'succeeded'`).bind(order.id).first<{ pi: string | null }>().catch(() => null);
    return row?.pi ? back(row.pi) : { why: "stripe" };
  }
  return paid.broke ? back(paid.pi) : { pi: paid.pi };
}

/** An order that is over because its payment went back (its row's reason) */
const WENT_BACK = "refunded: not placed";
/** ... by the seller, after the app gave no clear answer */
const UNCLEAR_BACK = "refunded: no clear answer";
/** An order's payment back in full, once. True: it went back, and its row
 *  says it is over. False: Stripe took the refund, but hasn't paid it yet
 *  (or had one already): the row stays with openOrdersTick, which asks
 *  Stripe. Throws when Stripe doesn't take it. */
async function giveBack(env: Env, account: string, pi: string, orderId: string, key = `${orderId}:refund`): Promise<boolean> {
  let status = "pending";
  try {
    const r = await autoPayStripe.refund(env, account, pi, key);
    if (!r?.id || r.status === "failed" || r.status === "canceled") throw new Error(`refund ${r?.status || "without an answer"}`);
    status = String(r.status || "succeeded");
  } catch (e) {
    if (!(e instanceof StripeApiError && e.body?.error?.code === "charge_already_refunded")) throw e;
  }
  const done = status === "succeeded";
  await (done ? orderOver(env, orderId, WENT_BACK, pi) : toRefund(env, orderId, pi)).catch((e) => console.error("open: order's refund not noted", orderId, String(e).slice(0, 160)));
  return done;
}
/** Its refund isn't through: openOrdersTick's */
const toRefund = (env: Env, id: string, pi: string) => env.DB.prepare(`UPDATE open_autopay_charge SET status = 'succeeded', reason = 'refund', payment_intent = ? WHERE id = ?`).bind(pi, id).run();
const orderOver = (env: Env, id: string, reason: string, pi: string | null) =>
  env.DB.prepare(`UPDATE open_autopay_charge SET status = 'failed', reason = ?, payment_intent = COALESCE(?, payment_intent) WHERE id = ?`).bind(reason, pi, id).run();

/** The credit an order's payment bought goes with its refund (as
 *  charge.refunded does, which changes nothing then): a failure here is
 *  the webhook's to finish. */
const uncredit = (env: Env, ref: OpenRef, obj: string, pi: string, cents: number) =>
  openStub(env, ref, obj)
    .refund({ ref, pi, refunded: cents })
    .then(() => notePi(env, ref, pi, obj, 0, cents))
    .catch((e) => console.error("open: order's credit not taken back yet", pi, String(e).slice(0, 160)));

/** The edge's refundOrder hook: the order wasn't placed. kept: Stripe
 *  didn't take the refund, and the row says so for openOrdersTick. In every
 *  case its money is no credit any more: it is the card's. */
export async function openRefundOrder(env: Env, a: Parameters<OpenHooks["refundOrder"]>[1]): ReturnType<OpenHooks["refundOrder"]> {
  let state: "refunded" | "pending" | "kept";
  try {
    const m = await sellerMoney(env, a.target.companyId, "live");
    if (!m.account) throw new Error("no Stripe account");
    state = (await giveBack(env, m.account, a.pi, a.order.id)) ? "refunded" : "pending";
  } catch (e) {
    console.error("open: order not refunded", a.order.id, a.pi, String(e).slice(0, 160));
    await toRefund(env, a.order.id, a.pi).catch((e) => console.error("open: order's failed refund not noted", a.order.id, String(e).slice(0, 160)));
    state = "kept";
  }
  await uncredit(env, a.ref, a.id, a.pi, a.order.cents);
  return state;
}

// ---------- Orders that didn't finish (the 15-minute cron, worker.ts) ----------

interface OrderRow {
  id: string;
  payer: string;
  seller: string;
  app: string;
  caller: string;
  cents: number;
  currency: string;
  status: string;
  reason: string | null;
  pi: string | null;
  at: string;
  user: string | null;
}
const ORDER_ROWS = `SELECT id, payer_company_id AS payer, payer_user_id AS user, seller_company_id AS seller, app, caller_id AS caller, cents, currency, status, reason, payment_intent AS pi, created_at AS at FROM open_autopay_charge`;

/** An order whose money waits for a person (its row's reason): the app gave
 *  no answer (person, also when the seller's refund of it failed), or it
 *  wasn't placed and its refund failed after Stripe took it (bounced). */
const isHeld = (o: OrderRow) => o.reason === "person" || o.reason === "bounced";
const STILL_PENDING = "Stripe took the refund, but it is still pending there (the seller's Stripe balance may be too low)";

/** What a payment's refunds at Stripe (newest first) come to */
function refundsOf(refunds: StripeRefund[], cents: number) {
  const not = ["pending", "requires_action", "failed", "canceled"];
  return {
    went: refunds.reduce((n, r) => n + (not.includes(String(r.status)) ? 0 : Number(r.amount) || 0), 0) >= cents,
    waits: refunds.some((r) => r.status === "pending" || r.status === "requires_action"),
    failed: refunds.find((r) => r.status === "failed"),
    // Made by us (autoPayStripe.refund): the app said no, also when its row doesn't say so
    ours: refunds.some((r) => r.metadata?.fk_order === "1")
  };
}

/** Orders whose call stopped, or whose end nobody knows (their rows,
 *  app-open-gate.ts openOrder says how far each came). The app was never
 *  asked, or said no: the money goes back. It was asked and gave no answer:
 *  a person is told, and the seller and the buyer, and its money stays held
 *  ("person"). An order that wasn't placed and whose refund failed waits
 *  too ("bounced"). Each paid one ends when the payment is refunded in
 *  Stripe, when its metadata there says order = refunded (paid back another
 *  way) or, only without an answer from the app, order = placed, by the
 *  seller or us; or when an admin closes it (closeOrder).
 *  Nobody is forgotten: no row is too old, and all of them are told again
 *  every week. What Stripe says decides: a charge is never tried again. */
export async function openOrdersTick(env: Env, now = Date.now()): Promise<{ over: number; person: number; stuck: number }> {
  // (held ones apart: neither kind keeps the other waiting)
  const some = async (which: string, n: number) =>
    (await env.DB.prepare(`${ORDER_ROWS} WHERE id >= 'fkor_' AND id < 'fkor\`' AND created_at < ? AND ${which} ORDER BY RANDOM() LIMIT ${n}`).bind(new Date(now - OPEN_LIMITS.orderLateMs).toISOString()).all<OrderRow>()).results ?? [];
  const rows = [
    ...(await some(`(status IN ('pending', 'unknown') OR (status = 'succeeded' AND COALESCE(reason, '') NOT IN ('placed', 'person', 'bounced')))`, 20)),
    ...(await some(`status = 'succeeded' AND reason IN ('person', 'bounced')`, 10))
  ];
  const done = { over: 0, person: 0, stuck: 0 };
  for (const o of rows) {
    try {
      const end = await finishOrder(env, o, now);
      if (end !== "wait") done[end]++;
    } catch (e) {
      console.error("open: order not finished", o.id, String(e).slice(0, 160));
      const why = String((e as Error)?.message || e).slice(0, 200);
      const old = now - Date.parse(o.at) >= OPEN_LIMITS.orderPersonMs;
      // (asked: it may be placed, so not "stuck", which says it wasn't)
      if (isHeld(o) || (old && o.reason === "asked")) {
        const end = await holdOrder(env, o, o.reason === "bounced" ? "bounced" : "person", { why: `We couldn't look it up at Stripe: ${why}.`, now }).catch(() => "wait" as const);
        if (end === "person") done.person++;
      } else if (old) {
        done.stuck++;
        await tellOrder(env, o, "stuck", { why: `We couldn't finish it: ${why}.`, now });
      }
    }
  }
  return done;
}

/** Its money waits for a person: told, and noted. Told before, as this: only the weekly reminder (tellOrder) */
async function holdOrder(env: Env, o: OrderRow, how: "person" | "bounced", more: { why?: string; tag?: string; now: number; pi?: string }): Promise<"person" | "wait"> {
  await tellOrder(env, o, how, more);
  if (o.reason === how) return "wait";
  await env.DB.prepare(`UPDATE open_autopay_charge SET status = 'succeeded', reason = ?, payment_intent = COALESCE(payment_intent, ?) WHERE id = ? AND COALESCE(reason, '') = ?`).bind(how, more.pi ?? null, o.id, o.reason ?? "").run();
  return "person";
}

async function finishOrder(env: Env, o: OrderRow, now: number): Promise<"over" | "person" | "wait"> {
  const { account } = await sellerMoney(env, o.seller, "live", now);
  if (!account) throw new Error("the seller's Stripe account can't be reached");
  const from = Math.floor(Date.parse(o.at) / 1000);
  const pi = await autoPayStripe.find(env, account, { pi: o.pi, order: o.id, from: from - 60, to: from + 600 });
  if (pi?.status !== "succeeded") {
    if (!pi && now - Date.parse(o.at) < OPEN_LIMITS.orderNoneMs) return "wait";
    // (may still be paid: cancelled first. Not cancelled: thrown, next time again)
    if (pi && pi.status !== "canceled") await autoPayStripe.cancel(env, account, pi.id);
    if (!(await tellOrder(env, o, "free"))) return "wait";
    await orderOver(env, o.id, "not charged", pi?.id ?? null);
    await endTold(env, o, "free");
    return "over";
  }
  const { went, waits, failed, ours } = refundsOf(await autoPayStripe.refunds(env, account, pi.id), o.cents);
  // The app gave no clear answer: it may be placed, also when the seller tried to refund it
  const unclear = (o.reason === "asked" || o.reason === "person") && !ours;
  const noCredit = () => uncredit(env, refOfMeta(o.seller, pi.metadata || {}), o.caller, pi.id, o.cents);
  if (!went) {
    // Settled by a person, in the payment's metadata: paid back another way
    // counts for each, but not while a refund is on its way (it may still
    // fail, or they get it twice); placed only when the app never said no
    const settled = String(pi.metadata?.order || "").trim().toLowerCase();
    if ((settled === "refunded" && !waits) || (settled === "placed" && unclear)) {
      const how = settled === "placed" ? "placed" : "paidBack";
      if (!(await tellOrder(env, o, how))) return "wait";
      if (settled === "placed") await env.DB.prepare(`UPDATE open_autopay_charge SET reason = 'placed' WHERE id = ? AND status = 'succeeded'`).bind(o.id).run();
      else {
        await orderOver(env, o.id, "refunded another way", pi.id);
        await noCredit();
      }
      await endTold(env, o, how);
      return "over";
    }
    if (waits && !isHeld(o)) throw new Error(STILL_PENDING);
    const why = waits ? `${STILL_PENDING}.` : "";
    if (unclear) return holdOrder(env, o, "person", { why, tag: failed?.id, now, pi: pi.id });
    // Taken, and failed later (a closed card): another try goes the same way
    if (failed || o.reason === "bounced")
      return holdOrder(env, o, "bounced", { why: settled === "placed" ? "Its metadata says order = placed, which doesn't count: the app didn't place it." : why, tag: failed?.id, now, pi: pi.id });
  }
  if (!went) {
    // Ours from here: its call, should it still run, finds the row taken and doesn't ask the app
    const mine = await env.DB.prepare(`UPDATE open_autopay_charge SET status = 'succeeded', reason = 'refund', payment_intent = ? WHERE id = ? AND status = ? AND COALESCE(reason, '') = ?`)
      .bind(pi.id, o.id, o.status, o.reason ?? "")
      .run();
    if (!mine.meta?.changes) return "wait";
    // (a new key every hour: Stripe repeats a refusal under the same one for a day)
    if (!(await giveBack(env, account, pi.id, o.id, `${o.id}:refund:${Math.floor(now / 3600_000)}`))) {
      // (on its way: no credit any more either)
      await noCredit();
      return "wait";
    }
    o = { ...o, status: "succeeded", reason: "refund", pi: pi.id };
  }
  await noCredit();
  if (!(await tellOrder(env, o, "back", { unclear }))) {
    // (giveBack ended it already: the next run finds the refund and tells them)
    if (!went) await toRefund(env, o.id, pi.id);
    return "wait";
  }
  await orderOver(env, o.id, unclear ? UNCLEAR_BACK : WENT_BACK, pi.id);
  await endTold(env, o, "back");
  return "over";
}

export type OrderEnd = "placed" | "refunded" | "free";
/** An admin closes an order that can't end by itself (the seller's Stripe
 *  account or company is gone, Stripe refuses): POST /admin/api/orders/close.
 *  Only its row, and the buyer is told first: no money moves. Stripe is only
 *  read, and what it says goes; when it can't be asked, the answer has a warning.
 *  placed: only when the app gave no clear answer; refunded: they have
 *  their money another way; free: never charged. */
export async function closeOrder(env: Env, id: string, as: OrderEnd, now = Date.now()): Promise<{ closed: string; as: OrderEnd; was: string; warning?: string } | { error: string; status: 400 | 404 | 409 }> {
  const o = id.startsWith("fkor_") ? await env.DB.prepare(`${ORDER_ROWS} WHERE id = ?`).bind(id).first<OrderRow>() : null;
  if (!o) return { error: "No order with this id", status: 404 };
  const paid = o.status === "succeeded";
  if (o.status === "failed" || o.reason === "placed") return { error: `It is over already: ${o.reason}`, status: 409 };
  if (now - Date.parse(o.at) < OPEN_LIMITS.orderLateMs) return { error: "It may still be running: try again in 5 minutes", status: 409 };
  if (as === "placed" && !(paid && (o.reason === "asked" || o.reason === "person"))) return { error: "Not placed: its app said no, or was never asked", status: 400 };
  if (as === "free" && paid) return { error: "It was charged", status: 400 };
  let warning: string | undefined;
  try {
    const { account } = await sellerMoney(env, o.seller, "live", now);
    if (!account) throw new Error("the seller's Stripe account can't be reached");
    const from = Math.floor(Date.parse(o.at) / 1000);
    const pi = await autoPayStripe.find(env, account, { pi: o.pi, order: o.id, from: from - 60, to: from + 600 });
    const charged = pi?.status === "succeeded";
    const waits = charged && as === "refunded" && refundsOf(await autoPayStripe.refunds(env, account, pi.id), o.cents).waits;
    if (as === "free" && charged) return { error: `It was charged: ${pi.id}`, status: 400 };
    if (as === "free" && (pi ? pi.status !== "canceled" : now - Date.parse(o.at) < OPEN_LIMITS.orderNoneMs)) return { error: "It may still be paid: the job cancels it within 15 minutes and ends it", status: 409 };
    if (as !== "free" && !charged) return { error: "Stripe has no paid payment for it", status: 400 };
    if (waits) return { error: "A refund of it is still pending at Stripe: wait for that", status: 409 };
    if (charged) o.pi = pi.id;
  } catch (e) {
    warning = `Stripe couldn't be asked (${String((e as Error)?.message || e).slice(0, 200)}), so nothing confirms this end: check it another way. The buyer was told.`;
  }
  const how = as === "refunded" ? "paidBack" : as;
  if (!(await tellOrder(env, o, how, { us: true }))) return { error: "The buyer couldn't be emailed now, so nothing changed: try again in a few minutes", status: 409 };
  const end = { placed: ["succeeded", "placed"], refunded: ["failed", "refunded another way"], free: ["failed", "not charged"] }[as];
  const done = await env.DB.prepare(`UPDATE open_autopay_charge SET status = ?, reason = ?, payment_intent = COALESCE(payment_intent, ?) WHERE id = ? AND status = ? AND COALESCE(reason, '') = ?`).bind(...end, o.pi, o.id, o.status, o.reason ?? "").run();
  if (!done.meta?.changes) return { error: "It changed meanwhile: look again", status: 409 };
  // Its money is no credit in the app (a company that is gone has no rows)
  const at = as === "refunded" && o.pi ? await env.DB.prepare(`SELECT app_key, env, inc, region, object FROM open_pi WHERE company_id = ? AND pi = ?`).bind(o.seller, o.pi).first<ObjRow>().catch(() => null) : null;
  if (at) await uncredit(env, refOfRow(o.seller, at), at.object, o.pi!, o.cents);
  await endTold(env, o, how);
  return { closed: o.id, as, was: `${o.status}${o.reason ? `, ${o.reason}` : ""}`, ...(warning ? { warning } : {}) };
}

/** An admin clears what is left of one top-up's credit after its caller got
 *  it back another way (Stripe refused the refund, or the seller's account
 *  is gone): the same route, with the top-up's payment. No money moves,
 *  Stripe isn't asked, nobody is told. */
export async function clearCredit(env: Env, pi: string): Promise<{ closed: string; was: string } | { error: string; status: 404 | 409 }> {
  const p = await env.DB.prepare(`SELECT company_id, app_key, env, inc, region, object FROM open_pi WHERE pi = ?`).bind(pi).first<ObjRow & { company_id: string }>();
  if (!p) return { error: "No top-up with this payment", status: 404 };
  const ref = refOfRow(p.company_id, p);
  const l = await openStub(env, ref, p.object).ledger({ ref });
  // (not an order's payment: the statement leaves those out)
  const t = l?.topups.find((t) => t.pi === pi);
  const left = l && t ? Math.min(l.balance, t.cents - t.refunded - t.disputed) : 0;
  if (!t || left <= 0) return { error: "No unused credit of this payment is left", status: 409 };
  const refunded = t.refunded + left;
  await openStub(env, ref, p.object).refund({ ref, pi, refunded });
  await notePi(env, ref, pi, p.object, 0, refunded);
  return { closed: pi, was: `${moneyText(left, t.currency || l!.currency || "eur")} of unused credit` };
}

/** What came of an order that didn't finish by itself. Who ordered it, always
 *  (free: never charged; back: refunded; placed, paidBack: settled by the
 *  seller or us). person (the app gave no answer), bounced (not placed, and
 *  its refund failed after Stripe took it) and stuck (it can't be refunded or looked up) also
 *  the seller, by email and in their log, and the admins; again every week
 *  while it stays so. The admins also hear of each one settled by its
 *  metadata: the seller can write that alone. tag: the refund that failed:
 *  told at once the first time, and its week starts again then. unclear: it
 *  went back, and the app never said how it ended. us: an admin closed it.
 *  Never throws. An end is told before its row says so: false, an email
 *  didn't go out now, so the row waits for the next run, which writes only
 *  to who wasn't told yet (alert_log; endTold clears that). */
async function tellOrder(env: Env, o: OrderRow, how: "free" | "back" | "placed" | "paidBack" | "person" | "bounced" | "stuck", { why = "", tag = "", now = Date.now(), unclear = false, us = false }: { why?: string; tag?: string; now?: number; unclear?: boolean; us?: boolean } = {}): Promise<boolean> {
  const money = moneyText(o.cents, o.currency);
  const seller = await env.DB.prepare(`SELECT c.name, c.slug, u.email FROM company c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(o.seller).first<{ name: string; slug: string; email: string | null }>().catch(() => null);
  const at = `${o.at.slice(0, 16).replace("T", " ")} UTC`;
  const what = `The order of ${money} in the app ${o.app} of the company ${seller?.slug ?? o.seller} (${at})`;
  const ref = `Order ${o.id}${o.pi ? `, Stripe ${o.pi}` : ""}.`;
  const says = {
    free: ["wasn't charged", `${what} stopped halfway. ${us ? "As far as we know, your card wasn't charged and nothing was ordered. Do you see a charge? Reply to this email." : "The card wasn't charged and nothing was ordered."}`],
    back: ["was refunded", `${what} ${unclear ? "is refunded" : "wasn't placed"}. The payment goes back to the card in full (it can take some days to show).`],
    placed: ["is placed", `${what} is placed after all: ${us ? "we" : "the seller"} checked it. Its payment stays with them.`],
    paidBack: ["was paid back", `${what} ${us ? "is closed: as far as we know you have your money back, another way than by our refund (from the seller, or from your bank)." : `${o.reason === "asked" || o.reason === "person" ? "is over" : "wasn't placed"}. The seller says they paid it back another way than to the card.`} Didn't you get it? Reply to this email.`],
    person: ["please check", `${what} was paid, but the app gave no clear answer, so it may or may not be placed.${tag ? " A refund of it didn't reach the card (it may be closed)." : ""} The money is held: it is no credit in that app, and it isn't refunded until the seller says how it ended. Don't order again yet: ask the seller. We told them, and a person here looks at it too.`],
    bounced: ["please check", `${what} wasn't placed, and its refund didn't reach the card (it may be closed). The money is back with the seller. We told them to pay you back, and a person here looks at it too.`],
    stuck: ["please check", `${what} didn't finish, and the refund didn't go through yet. We keep trying, a person here looks at it, and we told the seller.`]
  }[how];
  const people = how === "person" || how === "bounced" || how === "stuck";
  // Comes back every 15 minutes: everyone once a week. The others come once, or again when they stopped halfway
  const again = how === "stuck" || o.reason === how;
  const weekly = `open_order:${how}:${o.id}`;
  const news = !!tag && (await claimAccountAlert(env.DB, `${weekly}:${tag}`));
  if (news) await releaseAccountAlert(env.DB, weekly);
  const admins = (subject: string, says: string, kind: string | null = weekly) => alertOwner(env, kind, `Open Access: ${subject} (${money})`, `<p>${escapeHtml(`${what}: ${says} ${ref} Buyer company ${o.payer}, seller company ${o.seller}.`)}</p>`, 7 * 86_400_000);
  let told = true;
  if (!us && (how === "placed" || how === "paidBack") && adminEmails(env).length && env.RESEND_API_KEY)
    told = await onceTold(env, o, how, "admins", () => admins("an order was settled in Stripe", `its payment's metadata there says order = ${how === "placed" ? "placed: the seller keeps the money" : "refunded: they say they paid it back another way"}. The seller can write that without us, so check it when in doubt. The buyer is told.`, null));
  const first = people
    ? await admins("an order needs a person", `${{ person: `paid, no clear answer from the app${tag ? ", and a refund of it failed" : ""}`, bounced: "not placed, and its refund failed", stuck: "not finished" }[how]}. ${why} To settle it: refund the payment in the seller's Stripe account, or set its metadata there: ${how === "person" ? "order = placed, or " : ""}order = refunded (paid back another way). Can't that be done (no Stripe account any more)? POST /admin/api/orders/close.`)
    : true;
  if (again && !first) return true;
  const key = `open-order:${o.id}${tag && (news || !again) ? `:${tag}` : ""}:${how}${people ? "" : `:${o.reason ?? ""}`}${again && !news ? `:${Math.floor(now / (7 * 86_400_000))}` : ""}`;
  const buyer = async () => !o.user || tellFounder(env, o.user, `${money} order: ${says[0]}`, [says[1], "", ref], key).catch(() => false);
  if (!people) return (await onceTold(env, o, how, "buyer", buyer)) && told;
  await buyer();
  const mark = (v: string) => (o.pi ? `stripeWrite POST /v1/payment_intents/${o.pi} {"metadata": {"order": "${v}"}}, or in Stripe: the payment, Metadata, order = ${v}` : `in Stripe: the payment, Metadata, order = ${v}`);
  const toSeller = {
    person: `An order of ${money} in your app ${o.app} (${at}) was paid, but the app gave no clear answer. Check whether it placed it. ${tag ? `A refund of it failed at Stripe, so the money is on your Stripe balance again. Not placed: refund it once more there, or pay the buyer back another way and say so (${mark("refunded")})` : "Not placed: refund the payment in Stripe"}. Placed: say so (${mark("placed")}). Until then the buyer's money is held; it isn't their credit in your app.`,
    bounced: `An order of ${money} in your app ${o.app} (${at}) wasn't placed, and its refund failed at Stripe, so the money is on your Stripe balance again. Refund it once more there. If that can't be done, pay the buyer back another way, then say so (${mark("refunded")}) or reply to us. Saying it is placed doesn't count: the app didn't place it.`,
    stuck: `An order of ${money} in your app ${o.app} (${at}) wasn't placed, and refunding it didn't work yet. Check the payment and your balance in Stripe, and refund it there. If Stripe refuses that for good (the buyer had their bank take it back, say) and the buyer has their money, say so (${mark("refunded")}) or reply to us.`
  }[how as "person" | "bounced" | "stuck"] + ` ${ref}`;
  await (companyDo(env, o.seller) as unknown as { openLog(did: string): Promise<void> }).openLog(toSeller).catch((e) => console.error("open: order not in the seller's log", String(e).slice(0, 160)));
  if (seller?.email && env.RESEND_API_KEY)
    await sendPlatformEmail(env.RESEND_API_KEY, { to: seller.email, subject: `Please check an order of ${money} in ${o.app}`, text: ["Hi,", "", toSeller].join("\n"), brand: await companyBrand(env.DB, o.seller) }, `${key}:seller`).catch((e) => console.error("open: seller not emailed", String(e).slice(0, 160)));
  return true;
}
const toldKind = (o: OrderRow, how: string, who: "buyer" | "admins") => `open_order:${how}:${o.id}:${who}`;
/** Sends one email of an order's end, unless a run before did; noted once it went out */
async function onceTold(env: Env, o: OrderRow, how: string, who: "buyer" | "admins", send: () => Promise<boolean>): Promise<boolean> {
  const kind = toldKind(o, how, who);
  if (await env.DB.prepare(`SELECT 1 AS x FROM alert_log WHERE kind = ?`).bind(kind).first().catch(() => null)) return true;
  if (!(await send())) return false;
  await claimAccountAlert(env.DB, kind);
  return true;
}
/** Its row says it is over: the notes go (a refund that fails later may end it, and tell it, again) */
const endTold = async (env: Env, o: OrderRow, how: string) => {
  for (const who of ["buyer", "admins"] as const) await releaseAccountAlert(env.DB, toldKind(o, how, who));
};

/** The edge's hooks */
export const openHooks: OpenHooks = { refused: openRefused, autoPay: (env, a) => openAutoPay(env, a), payOrder: (env, a) => openPayOrder(env, a), refundOrder: openRefundOrder };

// ---------- Deleting an app or a company with callers' credit ----------

type Place = { appKey?: string; inc?: string };
type ObjRow = { app_key: string; env: string; inc: string; region: string; object: string };
/** Rows of open_object for a company (an app; an incarnation), a page at a
 *  time in the order of their names, all of them (no silent cut) */
async function* objectRows(env: Env, companyId: string, at: Place, creditedOnly: boolean): AsyncGenerator<ObjRow[]> {
  let after = "";
  for (;;) {
    const page = (
      await env.DB.prepare(
        `SELECT app_key, env, inc, region, object FROM open_object WHERE company_id = ?1 AND (?2 IS NULL OR app_key = ?2) AND (?3 IS NULL OR inc = ?3) AND (?4 = 0 OR credited = 1)
           AND (app_key || '|' || env || '|' || inc || '|' || object) > ?5 ORDER BY (app_key || '|' || env || '|' || inc || '|' || object) LIMIT 200`
      )
        .bind(companyId, at.appKey ?? null, at.inc ?? null, creditedOnly ? 1 : 0, after)
        .all<ObjRow>()
    ).results;
    if (!page.length) return;
    yield page;
    const l = page[page.length - 1];
    after = `${l.app_key}|${l.env}|${l.inc}|${l.object}`;
  }
}

/** Callers' unused credit in a company's apps (one app: its key; one
 *  incarnation): what the founder refunds before the app or the company
 *  can go, and how. Null: none (also before migration 0189). Free when no
 *  credit is left by the top-ups' amounts (open_pi); else each
 *  credited object's exact balance and top-ups. */
export async function openCreditLeft(env: Env, companyId: string, appKey?: string, inc?: string): Promise<{ callers: number; owed: string; refunds: { payment_intent: string; amount: number; currency: string }[]; text: string } | null> {
  if (!env.APP_OPEN) return null;
  try {
    const total = await env.DB.prepare(
      `SELECT COALESCE(SUM(MAX(p.cents - p.refunded - COALESCE((SELECT SUM(d.amount) FROM open_pi_dispute d WHERE d.company_id = p.company_id AND d.pi = p.pi AND d.withdrawn = 1 AND d.reinstated = 0), 0), 0)), 0) AS n
         FROM open_pi p WHERE p.company_id = ?1 AND (?2 IS NULL OR p.app_key = ?2) AND (?3 IS NULL OR p.inc = ?3)`
    )
      .bind(companyId, appKey ?? null, inc ?? null)
      .first<{ n: number }>();
    if (!Number(total?.n)) return null;
  } catch (e) {
    if (noTable(e)) return null;
    throw e;
  }
  let callers = 0;
  const owed = new Map<string, number>();
  const refunds: { payment_intent: string; amount: number; currency: string }[] = [];
  for await (const rows of objectRows(env, companyId, { appKey, inc }, true)) {
    for (const r of rows) {
      // (no ref: an alias isn't followed; its balance is 0, its owner is a row too)
      const l = await openStub(env, refOfRow(companyId, r), r.object).ledger();
      if (!l || l.balance <= 0) continue;
      callers++;
      const cur = l.currency || "eur";
      owed.set(cur, (owed.get(cur) || 0) + l.balance);
      // The newest top-ups first, until the balance is covered
      let left = l.balance;
      for (const t of l.topups) {
        const can = t.cents - t.refunded - t.disputed;
        if (left <= 0) break;
        if (can <= 0) continue;
        refunds.push({ payment_intent: t.pi, amount: Math.min(can, left), currency: t.currency || cur });
        left -= Math.min(can, left);
      }
    }
  }
  if (!callers) return null;
  const sum = [...owed].map(([c, n]) => moneyText(n, c)).join(" and ");
  const list = refunds.slice(0, 20).map((r) => `stripeWrite POST /v1/refunds {payment_intent: "${r.payment_intent}", amount: ${r.amount}}`);
  return {
    callers,
    owed: sum,
    refunds,
    text:
      `Not deleted: ${callers} caller${callers === 1 ? "" : "s"} still ha${callers === 1 ? "s" : "ve"} ${sum} of unused prepaid credit here: it is their money. ` +
      `First take "open" out of the app's openpolsia.json and deploy (then nobody can buy more), then refund it (each refund lowers that caller's credit), then delete again. ` +
      `The refunds (live, each one confirmed by the founder): ${list.join("; ")}${refunds.length > list.length ? `; and ${refunds.length - list.length} more (ask again after these for the rest)` : ""}. ` +
      `A refund Stripe accepted counts as made, also when it fails later (a closed card: Stripe then tells the founder and the money stays on their Stripe balance, to pay that caller back another way). If Stripe refuses one, pay that caller back another way and tell us (reply to any email from us): we clear that credit so the delete goes through.`
  };
}

/** Orders in a company's apps (or one, by its name) that aren't settled:
 *  the seller has the buyer's money, so the app and the company stay until
 *  each one ends (openOrdersTick). Null: none, also before migration 0189. */
export async function openOrdersLeft(env: Env, companyId: string, app?: string): Promise<string | null> {
  const rows = await env.DB.prepare(
    `${ORDER_ROWS} WHERE seller_company_id = ?1 AND (?2 IS NULL OR app = ?2) AND id LIKE 'fkor%' AND (status IN ('pending', 'unknown') OR (status = 'succeeded' AND COALESCE(reason, '') != 'placed')) ORDER BY created_at LIMIT 21`
  )
    .bind(companyId, app ?? null)
    .all<OrderRow>()
    .then((r) => r.results ?? [], (e) => {
      if (noTable(e) || noColumn(e)) return [];
      throw e;
    });
  if (!rows.length) return null;
  const list = rows.slice(0, 20).map((o) => `${moneyText(o.cents, o.currency)} in ${o.app}, ${o.at.slice(0, 10)}${o.pi ? `, ${o.pi}` : ""}${o.reason === "bounced" ? " (its refund failed)" : ""}`);
  return (
    `Not deleted: ${rows.length > 20 ? "more than 20 orders aren't" : rows.length === 1 ? "an order isn't" : `${rows.length} orders aren't`} settled yet, and that money may be the buyer's: ${list.join("; ")}. ` +
    `Settle each in Stripe: refund the payment, or set its metadata there: order = placed (only when it was, and its app didn't say no) or order = refunded (paid back another way). We look every 15 minutes; delete again after that. Can't you (no Stripe account any more, or Stripe refuses)? Reply to any email from us: we close it.`
  );
}

/** The app (one key, or every app of the company; one incarnation) was
 *  deleted for good: its Open Access objects go too (balances, calls,
 *  keys, counters), page by page. Credit that came after the delete's
 *  check: nothing is wiped, and the answer says so (the caller tells the
 *  founder). Before migration 0189: nothing. */
export async function openWipe(env: Env, companyId: string, appKey?: string, inc?: string): Promise<{ kept: string } | null> {
  if (!env.APP_OPEN) return null;
  const left = await openCreditLeft(env, companyId, appKey, inc);
  if (left) return { kept: left.text.replace(/^Not deleted: /, "Its Open Access data was kept: ") };
  // An app gone from now on: a top-up paid later is refunded, not credited
  // (open_gone). A company that goes has no such path: its events reach
  // nobody, and stripe-connect.ts tells the admins about one
  if (appKey !== undefined)
    await soft(env.DB.prepare(`INSERT OR IGNORE INTO open_gone (company_id, app_key, env, inc, at) VALUES (?, ?, '*', ?, ?)`).bind(companyId, appKey, inc ?? "*", new Date().toISOString()).run());
  const places = new Map<string, OpenRef>();
  try {
    for (;;) {
      const it = objectRows(env, companyId, { appKey, inc }, false);
      const first = await it.next();
      if (first.done) break;
      const rows = first.value;
      const wiped: ObjRow[] = [];
      let kept = false;
      for (const r of rows) {
        const ref = refOfRow(companyId, r);
        places.set(`${r.app_key}|${r.env}|${r.inc}|${r.region}`, ref);
        // The object decides: never while it holds credit (it came after the check)
        if (!(await openStub(env, ref, r.object).wipe())) {
          kept = true;
          break;
        }
        wiped.push(r);
      }
      // The rows of what was wiped go: a cut-off wipe goes on from there next time
      if (wiped.length) await env.DB.batch(wiped.map((r) => env.DB.prepare(`DELETE FROM open_object WHERE company_id = ? AND app_key = ? AND env = ? AND inc = ? AND object = ?`).bind(companyId, r.app_key, r.env, r.inc, r.object)));
      if (kept) {
        const now = await openCreditLeft(env, companyId, appKey, inc);
        return { kept: now ? now.text.replace(/^Not deleted: /, "Its Open Access data was kept: ") : "Its Open Access data was kept: a caller's credit came in while it was being deleted." };
      }
    }
  } catch (e) {
    if (noTable(e)) return null;
    throw e;
  }
  // The IP counters of each place
  for (const ref of places.values()) for (let i = 0; i < OPEN_IP_SHARDS; i++) await openStub(env, ref, `ip-${i}`).wipe();
  // An app's payments stay (a late one is refunded only when it was never
  // credited); a company's go with it, but not what waits for a person
  if (appKey === undefined)
    await soft(
      env.DB.batch(["open_pi_dispute", "open_pi", "open_gone", "open_gone_refund"].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE company_id = ?${t === "open_gone_refund" ? " AND status != 'person'" : ""}`).bind(companyId)))
    );
  return null;
}

const refOfRow = (companyId: string, r: { app_key: string; env: string; inc: string; region: string }): OpenRef => ({
  companyId,
  key: r.app_key,
  env: r.env === "production" ? "production" : "preview",
  ...(r.inc ? { inc: r.inc } : {}),
  ...(r.region === "eu" ? { region: "eu" as const } : {})
});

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
 *  with the most credit (their exact balance and latest paid calls from
 *  their objects, by the id the app sees) */
export async function openOverview(env: Env, companyId: string, apps: { app: string; env: "preview" | "production"; ref: OpenRef }[]): Promise<Record<string, unknown>[]> {
  const word = (s: string) => "'" + s.replace(/[^\w.-]/g, "") + "'";
  const out: Record<string, unknown>[] = [];
  for (const a of apps.slice(0, 10)) {
    const where = `index1 = ${word(companyId)} AND blob1 = ${word(a.app)} AND blob2 = ${word(a.env)} AND blob11 != '' AND timestamp > NOW() - INTERVAL '30' DAY`;
    const calls = await visitsSql(env, `SELECT blob11 AS kind, blob12 AS how, SUM(_sample_interval) AS n, SUM(double17 * _sample_interval) AS cents FROM openpolsia_app_visits WHERE ${where} GROUP BY kind, how`).catch(() => null);
    const top = await visitsSql(env, `SELECT blob13 AS id, SUM(double17 * _sample_interval) AS cents FROM openpolsia_app_visits WHERE ${where} AND blob11 = 'topup' GROUP BY id ORDER BY cents DESC LIMIT 5`).catch(() => null);
    const agents = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cents), 0) AS cents, MAX(currency) AS currency FROM open_autopay_charge WHERE seller_company_id = ? AND app = ? AND status = 'succeeded' AND (id NOT LIKE 'fkor%' OR reason = 'placed') AND created_at >= ?`)
      .bind(companyId, a.app, new Date(Date.now() - 30 * 86_400_000).toISOString())
      .first<{ n: number; cents: number; currency: string | null }>()
      .catch(() => null);
    const balances = [];
    for (const t of (top || []).filter((t) => typeof t.id === "string" && /^o_[A-Za-z0-9_-]{24}$/.test(t.id))) {
      const l = await openStub(env, a.ref, t.id).ledger({ ref: a.ref }).catch(() => null);
      if (l) balances.push({ caller: await callerId(env.BETTER_AUTH_SECRET, a.ref, l.id), kind: l.kind, balance: l.balance, currency: l.currency, lastCalls: l.calls.slice(0, 5), topUps: l.topups.slice(0, 5) });
    }
    out.push({
      app: a.app,
      env: a.env,
      last30Days: calls ? calls.map((r) => ({ kind: r.kind, how: r.how, calls: Math.round(Number(r.n)), cents: Math.round(Number(r.cents)) })) : "Not available: the visits' statistics need APP_VISITS_ACCOUNT_ID and APP_VISITS_READ_TOKEN on the server.",
      agentTopUps: { count: Number(agents?.n) || 0, cents: Number(agents?.cents) || 0, ...(agents?.currency ? { currency: agents.currency } : {}) },
      topBalances: balances,
      note: "Calls are sampled at volume (about); balances and each caller's paid calls are exact (caller: the id the app sees with getCaller). Refunds: in Stripe (stripeWrite POST /v1/refunds); the refund lowers that caller's credit."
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
