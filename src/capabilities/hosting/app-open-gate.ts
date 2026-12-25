// Open Access at the edge (research/open-access.md): every call to the code
// of a worker app with "open" (app-open-config.ts) is counted, and charged
// when paid, by the platform before the app runs. One object call a call:
//
//   key (Authorization: Bearer fk_..., or the key cookie)  ─ its identity's AppOpen
//   a Firmkit company (its caller token, app-open-token.ts) ─ that company's AppOpen
//   nothing                                                ─ one of 16 IP counters
//
// The objects are named like an app's own (hostName: company:app:env:
// __open:<name>) on their own namespace (APP_OPEN) and follow the company's
// region (inRegion), so an EU company's callers stay in the EU. The app gets
// the caller in CALLER_HEADER (the helper's getCaller), never the key; its
// X-Price answer sets that call's price (stripeflare's header) and is
// stripped. What isn't on the hot path (the 402's currency, an agent's
// top-up, the pages under /.firmkit/) is in the second part (hooks).
import type { Env } from "../../platform/types";
import { b64url, sha256Hex } from "../../platform/encode";
import { inRegion } from "../../platform/company-region";
import { hostName, type AppTarget, type HostRef, type RecordVersion } from "./app-serve";
import { visitorNet } from "./static-signups";
import { CALLER_HEADER } from "./runtime-api";
import type { PriceSource, Statement } from "./app-open-object";
import { maxPriceOf, type CallerKind, type OpenConfig, type OpenKind } from "./app-open-config";
import { CALLER_TOKEN_HEADER, readCaller, type CallerOrder } from "./app-open-token";

declare module "../../platform/types" {
  interface Env {
    /** Open Access's counters and balances (AppOpen, app-open-object.ts) */
    APP_OPEN?: DurableObjectNamespace;
  }
}

/** The class part of the objects' names */
export const OPEN_CLASS = "__open";
/** Shared counters of callers without a key, per app environment */
export const OPEN_IP_SHARDS = 16;
/** To the app: who calls (runtime-api.ts) */
export { CALLER_HEADER };
/** A Firmkit company's caller token (app-open-token.ts): checked here, and
 *  the app gets it only once it was counted (taken once) */
export { CALLER_TOKEN_HEADER };
/** What an app's own fetch sets to send its company's caller token with
 *  that request (to pay as its company: its free calls, its agents'
 *  top-ups): the host it calls, so a redirect to another host gets none;
 *  never sent on, and without it no token goes */
export const PAY_HEADER = "firmkit-pay";
/** useApp's request (app-call.ts): only an app with "open" answers it, and
 *  only with a caller token that checks (the edge refuses it otherwise);
 *  x-openpolsia-*: the app never sees it */
export const OPEN_ONLY_HEADER = "x-openpolsia-open-only";
/** An order (a shirt, a booking: a thing with its own exact price). The app
 *  answers a call with 402 and X-Order-Price: <cents>, {"order": "<what,
 *  in one line>"} as JSON: a quote, which costs nothing. After a person's
 *  yes to that price (confirm-in-chat.ts) the same request comes again with
 *  Firmkit-Order: <id> and Firmkit-Order-Price: <cents>, paid. A 2xx answer
 *  says it is placed; any other gives the money back. */
export const ORDER_PRICE_HEADER = "x-order-price";
export const ORDER_HEADER = "firmkit-order";
export const ORDER_PAID_HEADER = "firmkit-order-price";
/** On an order's answer to useApp: what became of it (app-call.ts) */
export const ORDER_STATE_HEADER = "Firmkit-Order-State";
/** How long the app gets to place one */
export const ORDER_APP_MS = 25_000;
/** placed; refunded (not placed, the money went back); kept (not placed,
 *  but the refund failed: openOrdersTick tries again); unsure (paid, no
 *  answer from the app: a person looks at it); not charged: bank (it wants
 *  the cardholder), declined, refused (a rule); stripe: no clear answer
 *  from Stripe, the app wasn't asked, a charge that went through goes back */
export type OrderState = "placed" | "refunded" | "pending" | "kept" | "unsure" | "bank" | "declined" | "refused" | "stripe";
/** A browser's key (set by the key and buy pages) */
export const KEY_COOKIE = "__Host-fk_key";
/** fk_<object name>.<secret>: the name (opaque, o_...) names the object,
 *  the object holds the key's SHA-256 */
export const KEY_RE = /^fk_(o_[A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/;

/** Where an app environment's Open Access objects are. inc: the app's
 *  incarnation (its creation time): an app made again under the same name
 *  never reaches the old one's balances. */
export type OpenRef = Pick<HostRef, "companyId" | "key" | "env" | "region"> & { inc?: string };

/** What a call's object answers. A paid call's charged: what it holds
 *  until it is settled (maxPrice). */
export type TakeAnswer =
  | { ok: true; how: "free"; left: number; id: string; kind: CallerKind; balance: number; made?: true }
  | { ok: true; how: "paid"; charged: number; call: number; id: string; kind: CallerKind; balance: number }
  | { ok: false; why: "key" }
  | { ok: false; why: "used" }
  | { ok: false; why: "pay"; id: string; kind: CallerKind; balance: number; made?: true };

/** What the visit point says of the call (app-visits.ts) */
export interface OpenOutcome {
  kind: CallerKind;
  how: "free" | "paid" | "refused";
  cents: number;
}

/** The second part's work (entry.ts sets them, app-open-pages.ts) */
export interface OpenHooks {
  /** The 402 (or 429 for free calls only) of a refused call */
  refused(env: Env, a: { target: AppTarget; v: RecordVersion; url: URL; kind: CallerKind; balance: number }): Promise<Response>;
  /** A caller proven as a Firmkit company whose credit ran out: one top-up
   *  from that company's saved card when its founder allowed it; true when
   *  credit was added */
  autoPay(env: Env, a: { target: AppTarget; v: RecordVersion; ref: OpenRef; id: string; payer: { companyId: string; app: string } }): Promise<boolean>;
  /** An order a person said yes to: its exact price from their saved card,
   *  as this caller's credit; or why not (refunded, kept: charged, but it
   *  broke after that). It throws only before the card is charged */
  payOrder(env: Env, a: { target: AppTarget; ref: OpenRef; id: string; payer: string; order: CallerOrder }): Promise<{ pi: string } | { why: Exclude<OrderState, "placed" | "unsure"> }>;
  /** It wasn't placed: the payment back in full. False: Stripe didn't take
   *  it, openOrdersTick tries again. Never throws */
  refundOrder(env: Env, a: { target: AppTarget; ref: OpenRef; id: string; order: CallerOrder; pi: string }): Promise<"refunded" | "pending" | "kept">;
}

/** An AppOpen's RPC methods the edge and the second part use */
export interface OpenStub {
  take(a: { ref: OpenRef; id: string; kind?: CallerKind; keyHash?: string; once?: { jti: string; exp: number }; free: OpenConfig["free"]; price: number; hold?: number; day: string; op?: string; version?: string; order?: string; hops?: number }): Promise<TakeAnswer>;
  takeIp(a: { hash: string; day: string; free: number }): Promise<{ ok: boolean; left: number }>;
  limit(a: { key: string; day: string; max: number }): Promise<boolean>;
  settle(a: { ref: OpenRef; call: number; cents: number; day: string; source: PriceSource; order?: string; hops?: number }): Promise<{ balance: number; cents: number }>;
  checkKey(keyHash: string): Promise<{ ok: boolean; currency: string | null }>;
  statement(a: { ref: OpenRef; keyHash: string }): Promise<Statement | null>;
  ledger(a?: { ref: OpenRef; hops?: number }): Promise<Statement | null>;
  addKey(a: { ref: OpenRef; id: string; kind: CallerKind; keyHash: string }): Promise<{ ok: true } | { error: string }>;
  expectSession(a: { id: string; session: string }): Promise<void>;
  keyForSession(a: { session: string; keyHash: string }): Promise<boolean>;
  credit(a: { ref: OpenRef; id: string; kind: CallerKind; pi: string; session?: string; cents: number; currency: string; auto?: boolean; refunded?: number; hops?: number }): Promise<{ credited: boolean; balance: number; to: string; added: number; mixed?: true; gone?: { seen: boolean } }>;
  refund(a: { ref: OpenRef; pi: string; refunded: number; hops?: number }): Promise<{ changed: boolean; balance: number; delta: number }>;
  dispute(a: { ref: OpenRef; id: string; pi: string; amount: number; withdrawn: boolean; hops?: number }): Promise<{ changed: boolean; balance: number; delta: number }>;
  seen(a: { ref: OpenRef; pi: string; hops?: number }): Promise<boolean>;
  aliasTarget(from: string): Promise<boolean>;
  final(hops?: number): Promise<string>;
  claimCard(owner: string): Promise<string>;
  setAlias(a: { ref: OpenRef; id: string; to: string }): Promise<boolean>;
  wipe(): Promise<boolean>;
}

export function openStub(env: Pick<Env, "APP_OPEN">, ref: OpenRef, name: string): OpenStub {
  if (!env.APP_OPEN) throw new Error("Open Access isn't available here (no APP_OPEN binding).");
  const ns = inRegion(env.APP_OPEN, ref.region);
  return ns.get(ns.idFromName(hostName(ref, OPEN_CLASS, ref.inc ? `${ref.inc}/${name}` : name))) as unknown as OpenStub;
}

// ---------- Keys of ours (HKDF from BETTER_AUTH_SECRET, one per purpose) ----------

const enc = new TextEncoder();
const macKeys = new Map<string, Promise<CryptoKey>>();
function macKey(secret: string, purpose: string): Promise<CryptoKey> {
  const k = purpose + "\u0001" + secret.length;
  let p = macKeys.get(k);
  if (!p) {
    if (macKeys.size > 64) macKeys.clear();
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: enc.encode("firmkit-open"), info: enc.encode(purpose) }, base, 256);
      return crypto.subtle.importKey("raw", bits, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    })();
    macKeys.set(k, p);
  }
  return p;
}
export async function openMac(secret: string, purpose: string, data: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", await macKey(secret, purpose), enc.encode(data)));
}

/** A caller's IP (IPv6: its /64) hashed with today's salt (derived from
 *  our secret per UTC day, never stored): a day's hashes don't match the
 *  next day's. They are pseudonyms, not anonymous: with the secret, every
 *  IPv4 address (and every /64 of a known range) can be tried, so the rows
 *  stay only in the IP counters, at most 24 hours. */
export async function ipHash(secret: string, ip: string, day: string): Promise<{ hash: string; shard: number }> {
  const mac = await openMac(secret, "ip|" + day, visitorNet(ip));
  return { hash: b64url(mac.slice(0, 16)), shard: mac[16] % OPEN_IP_SHARDS };
}

/** An identity's object name: opaque, per company (o_ + 24 characters).
 *  who: what was proven (a sign-in's per-company user id, "firmkit:" and
 *  the calling company). A key bought without signing in gets a random one
 *  (newOpenName). Stripe's metadata, the overview and keys carry only these. */
export async function openName(secret: string, companyId: string, who: string): Promise<string> {
  return "o_" + b64url((await openMac(secret, "object", `${companyId}|${who}`)).slice(0, 18));
}
export const newOpenName = () => "o_" + b64url(crypto.getRandomValues(new Uint8Array(18)));
/** A Firmkit company as a caller of another company's app */
export const firmkitName = (secret: string, sellerCompanyId: string, callerCompanyId: string) => openName(secret, sellerCompanyId, `firmkit:${callerCompanyId}`);

/** The id the app sees (getCaller): per app, opaque, stable per identity
 *  (for "ip" new each UTC day); never the object's name or a key's part */
export async function callerId(secret: string, ref: OpenRef, name: string): Promise<string> {
  return "u_" + b64url((await openMac(secret, "caller", `${ref.companyId}|${ref.key}|${ref.inc || ""}|${name}`)).slice(0, 16));
}

/** An identity's object in the list of the company's Open Access objects
 *  (D1 open_object): what a delete wipes; credited: it got credit once
 *  (what a delete checks). Before migration 0189: nothing. */
export async function registerOpen(env: Pick<Env, "DB">, ref: OpenRef, object: string, credited = false): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO open_object (company_id, app_key, env, inc, region, object, credited, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(company_id, app_key, env, inc, object) DO UPDATE SET credited = MAX(credited, excluded.credited)`
  )
    .bind(ref.companyId, ref.key, ref.env, ref.inc || "", ref.region || "", object, credited ? 1 : 0, new Date().toISOString())
    .run()
    .catch((e) => {
      if (!/no such table/i.test(String((e as Error)?.message ?? e))) throw e;
    });
}

/** A request without the key cookie (an app without "open" never sees it) */
export function withoutKeyCookie(req: Request): Request {
  const cookie = req.headers.get("cookie");
  if (!cookie || !cookie.includes(KEY_COOKIE + "=")) return req;
  const headers = new Headers(req.headers);
  const rest = cookie.split(/;\s*/).filter((c) => !c.startsWith(KEY_COOKIE + "="));
  if (rest.length) headers.set("cookie", rest.join("; "));
  else headers.delete("cookie");
  return new Request(req, { headers });
}

/** The request without a caller token or an order's headers (an app
 *  without "open": a token never reaches it unused; a visitor can't fake
 *  a paid order) */
export function withoutCallerToken(req: Request): Request {
  const ours = [CALLER_TOKEN_HEADER, ORDER_HEADER, ORDER_PAID_HEADER].filter((h) => req.headers.has(h));
  if (!ours.length) return req;
  const headers = new Headers(req.headers);
  for (const h of ours) headers.delete(h);
  return new Request(req, { headers });
}

// ---------- The call ----------

/** The key a request carries (header first, then the cookie); "bad": an
 *  fk_ token that isn't one */
export function keyOf(request: Request): { key: string; id: string; from: "header" | "cookie" } | "bad" | null {
  const auth = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(fk_\S*)\s*$/i.exec(auth);
  if (m) {
    const k = KEY_RE.exec(m[1]);
    return k ? { key: m[1], id: k[1], from: "header" } : "bad";
  }
  const c = new RegExp(`(?:^|;\\s*)${KEY_COOKIE}=([^;]*)`).exec(request.headers.get("cookie") || "");
  const k = c ? KEY_RE.exec(c[1]) : null;
  return k ? { key: c![1], id: k[1], from: "cookie" } : null;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const today = (now: number) => new Date(now).toISOString().slice(0, 10);

/** One call to an app with "open": counted (and a paid one's most held)
 *  first, then the app (run), then what it cost settled. `original`: the
 *  visitor's request as it came (the caller token is read there); `req`: what
 *  the app gets (visitorRequest). A CORS preflight (OPTIONS with Origin
 *  and Access-Control-Request-Method) is answered here, uncounted, without
 *  running the app; any other OPTIONS is a call like the others. */
export async function openCall(
  env: Env,
  target: AppTarget,
  v: RecordVersion,
  original: Request,
  req: Request,
  run: (req: Request) => Promise<Response>,
  hooks: OpenHooks | null,
  note: (o: OpenOutcome) => void,
  now = Date.now()
): Promise<Response> {
  if (isPreflight(original)) return preflight(original);
  const cfg = v.open!;
  const secret = env.BETTER_AUTH_SECRET || "";
  if (!env.APP_OPEN || !secret || !v.host) return json(503, { error: "This app's access can't be counted right now. Try again in a minute." });
  const ref: OpenRef = { companyId: target.companyId, key: v.host.key, env: target.env, inc: v.host.incarnation, ...(v.host.region ? { region: v.host.region } : {}) };
  const url = new URL(original.url);
  const day = today(now);
  const key = keyOf(original);
  if (key === "bad") return json(401, { error: "This isn't a key of this app: fk_ keys come from " + url.origin + "/.firmkit/key." });
  const token = key ? null : original.headers.get(CALLER_TOKEN_HEADER);
  const from = token ? await readCaller(env, token, { host: url.hostname, method: original.method, path: url.pathname, target }, now) : null;
  // useApp's call (OPEN_ONLY_HEADER) is a company's, or nothing
  if (!from && original.headers.has(OPEN_ONLY_HEADER)) {
    const res = json(401, { error: "The caller's token didn't check out (made for another address, method or path, expired, or not ours)." });
    // (an order's: nothing was charged. A token used before says no state: that call may have been)
    res.headers.set(ORDER_STATE_HEADER, "refused");
    return res;
  }
  if (from?.order) return openOrder(env, { target, v, ref, req, run, hooks, note, day, from: { ...from, order: from.order }, token: token!, op: `${original.method} ${url.pathname}`.slice(0, 200) });
  const hold = maxPriceOf(cfg);
  let answer: TakeAnswer;
  let stub: OpenStub | null = null;
  let toppedUp = false;
  if (key || from) {
    const id = key ? key.id : await firmkitName(secret, target.companyId, from!.companyId);
    stub = openStub(env, ref, id);
    const op = `${original.method} ${url.pathname}`.slice(0, 200);
    // (a token is taken once: the second ask after a top-up is the same call)
    const ask = async (once?: { jti: string; exp: number }) => stub!.take({ ref, id, ...(key ? { keyHash: await sha256Hex(key.key) } : { kind: "firmkit" as const, ...(once ? { once } : {}) }), free: cfg.free, price: cfg.price, hold, day, op, version: v.id });
    answer = await ask(from ? { jti: from.jti, exp: from.exp } : undefined);
    if ("made" in answer && answer.made) await registerOpen(env, ref, id).catch((e) => console.error("open: object not listed", String(e).slice(0, 160)));
    // An agent of a Firmkit company: one top-up from its saved card, when
    // its founder allowed it and it owes nothing, then this call once more
    // (never a loop, never twice a call)
    if (!answer.ok && answer.why === "pay" && from && answer.balance >= 0 && cfg.price > 0 && hooks && (await hooks.autoPay(env, { target, v, ref, id: answer.id, payer: { companyId: from.companyId, app: from.app } }).catch(() => false))) {
      toppedUp = true;
      answer = await ask();
    }
  } else {
    const ip = original.headers.get("cf-connecting-ip") || "";
    const h = await ipHash(secret, ip, day);
    const got = await openStub(env, ref, `ip-${h.shard}`).takeIp({ hash: h.hash, day, free: Number(cfg.free.ip) || 0 });
    const id = "ip:" + h.hash;
    answer = got.ok ? { ok: true, how: "free", left: got.left, id, kind: "ip", balance: 0 } : { ok: false, why: "pay", id, kind: "ip", balance: 0 };
  }
  if (!answer.ok) {
    if (answer.why === "key") return json(401, { error: "This key isn't valid (any more) for this app. Get one at " + url.origin + "/.firmkit/key." });
    if (answer.why === "used") return json(401, { error: "This caller token was used already: each is good for one call." });
    note({ kind: answer.kind, how: "refused", cents: 0 });
    const refused = hooks ? await hooks.refused(env, { target, v, url, kind: answer.kind, balance: answer.balance }) : json(402, { error: "Payment required" });
    // The platform's own refusal: a Firmkit-* header, which an app's answer never has
    refused.headers.set("Firmkit-Free-Left", "0");
    if (toppedUp) refused.headers.set("Firmkit-Topped-Up", "1");
    return refused;
  }
  // What the app gets: the caller, never the key or its object's name; a
  // company's caller token only now that it was counted (taken once)
  const headers = new Headers(withoutKeyCookie(req).headers);
  if (key?.from === "header") headers.delete("authorization");
  for (const h of [CALLER_TOKEN_HEADER, ORDER_HEADER, ORDER_PAID_HEADER]) headers.delete(h);
  if (from && token) headers.set(CALLER_TOKEN_HEADER, token);
  headers.set(CALLER_HEADER, JSON.stringify({ id: await callerId(secret, ref, answer.id), kind: answer.kind, paid: answer.how === "paid", balance: answer.balance }));
  const appReq = new Request(req, { headers });
  const paid = answer.how === "paid" && stub ? answer : null;
  // What a paid call cost, at most what it held: the rest goes back
  const settle = async (cents: number, source: PriceSource) => {
    if (!paid || !stub) return;
    try {
      const out = await stub.settle({ ref, call: paid.call, cents, day, source });
      charged = out.cents;
      balance = out.balance;
    } catch (e) {
      console.error("open: price not settled", target.companyId, target.app, String(e).slice(0, 200));
    }
  };
  let charged = paid ? paid.charged : 0;
  let balance = answer.balance;
  let res: Response;
  try {
    res = await run(appReq);
  } catch (e) {
    await settle(0, "failed");
    throw e;
  }
  if (paid) {
    // The app's own price for this paid call (stripeflare's X-Price), up to
    // maxPrice; nothing for an answer that failed (5xx). A free call stays free.
    const raw = res.headers.get("x-price");
    const own = raw !== null && /^\d{1,6}$/.test(raw.trim());
    // (a quote of an order costs nothing)
    const cents = res.status >= 500 || quoteOf(res) ? 0 : own ? Math.min(Number(raw!.trim()), paid.charged) : Math.min(cfg.price, paid.charged);
    const source: PriceSource = res.status >= 500 ? "failed" : own ? "header" : "config";
    if (cents !== charged || source !== "config") await settle(cents, source);
  }
  const quote = from ? quoteOf(res) : null;
  // Only the platform says what a call cost or left: the app's own Firmkit-* go
  if (res.status === 101) return withoutFirmkit101(res);
  res = new Response(res.body, res);
  ourHeadersOnly(res);
  if (quote) res.headers.set(ORDER_PAID_HEADER, String(quote));
  if (answer.how === "free") res.headers.set("Firmkit-Free-Left", String(answer.left));
  else res.headers.set("Firmkit-Balance", String(balance));
  // An agent's top-up made for this call (its company's card): never silent
  if (toppedUp) res.headers.set("Firmkit-Topped-Up", "1");
  note({ kind: answer.kind, how: answer.how, cents: charged });
  return res;
}

/** An app's answer without its price headers and any Firmkit-* of its own */
function ourHeadersOnly(res: Response) {
  for (const k of [...res.headers.keys()]) if (k === "x-price" || k === ORDER_PRICE_HEADER || /^firmkit-/i.test(k)) res.headers.delete(k);
}

/** The exact price an app asks for one order, or null (whether it can be
 *  ordered at that price: app-call.ts, orderBounds) */
function quoteOf(res: Response): number | null {
  const raw = res.status === 402 ? (res.headers.get(ORDER_PRICE_HEADER) || "").trim() : "";
  return /^\d{1,8}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

/** An order a person said yes to (its token says so, once): paid first with
 *  their card, held from this caller's credit, then the app. A 2xx: placed,
 *  it costs exactly its price. Any other answer: not placed, refunded in
 *  full. No answer (it throws, or ORDER_APP_MS) says nothing about it: the
 *  money stays held until the seller or we settle it (openOrdersTick).
 *
 *  Once the card may be charged, every answer has its true state, and its
 *  row (open_autopay_charge) says how far it came, for openOrdersTick
 *  (app-open-pages.ts) to finish what breaks here: succeeded without a
 *  reason: the app was never asked, the money goes back; "asked": it may be
 *  placed, a person looks; "refund": the refund failed, again; "placed". */
async function openOrder(
  env: Env,
  a: { target: AppTarget; v: RecordVersion; ref: OpenRef; req: Request; run: (req: Request) => Promise<Response>; hooks: OpenHooks | null; note: (o: OpenOutcome) => void; day: string; from: { companyId: string; jti: string; exp: number; order: CallerOrder }; token: string; op: string }
): Promise<Response> {
  const { ref, hooks, from, target } = a;
  const order = from.order;
  const secret = env.BETTER_AUTH_SECRET || "";
  const id = await firmkitName(secret, target.companyId, from.companyId);
  const stub = openStub(env, ref, id);
  const log = (what: string, e: unknown) => console.error("open: order", what, target.companyId, target.app, order.id, String(e).slice(0, 160));
  const answer = (state: OrderState, status = 402) => {
    if (state !== "placed") a.note({ kind: "firmkit", how: "refused", cents: 0 });
    const res = json(status, { error: "The order wasn't placed." });
    res.headers.set(ORDER_STATE_HEADER, state);
    return res;
  };
  if (!hooks || target.env !== "production") return answer("refused");
  let paid: Awaited<ReturnType<OpenHooks["payOrder"]>>;
  try {
    // Taken once, before any money: a replayed token never pays
    const first = await stub.take({ ref, id, kind: "firmkit", once: { jti: from.jti, exp: from.exp }, free: {}, price: 0, day: a.day });
    if (!first.ok && first.why === "used") return json(401, { error: "This caller token was used already: each is good for one call." });
    if (!first.ok && first.why === "pay" && first.made) await registerOpen(env, ref, id).catch((e) => log("object not listed", e));
    paid = await hooks.payOrder(env, { target, ref, id, payer: from.companyId, order });
  } catch (e) {
    log("not paid", e);
    return answer("refused");
  }
  if ("why" in paid) return answer(paid.why);
  const { pi } = paid;
  /** Once more when it fails: each of these changes nothing the second time */
  const twice = <T>(what: string, f: () => Promise<T>) =>
    f()
      .catch(f)
      .catch((e) => (log(what, e), null));
  const step = (to: "asked" | "placed", after: string) =>
    env.DB.prepare(`UPDATE open_autopay_charge SET reason = ? WHERE id = ? AND status = 'succeeded' AND COALESCE(reason, '') = ?`)
      .bind(to, order.id, after)
      .run()
      .then((r) => !!r.meta?.changes);
  let call = 0;
  const settle = (cents: number) => (call ? twice("not settled", () => stub.settle({ ref, call, cents, day: a.day, source: cents ? "header" : "failed", order: pi })) : null);
  const back = async (): Promise<OrderState> => {
    // (the hold ends after the refund: its money is never credit to spend meanwhile)
    const state = await hooks.refundOrder(env, { target, ref, id, order, pi });
    await settle(0);
    return state;
  };
  let appReq: Request;
  try {
    const held = await stub.take({ ref, id, free: {}, price: order.cents, hold: order.cents, day: a.day, op: a.op, version: a.v.id, order: pi });
    // (its credit went to another call meanwhile, or below zero before)
    if (!held.ok || held.how !== "paid") return answer(await back());
    call = held.call;
    const headers = new Headers(withoutKeyCookie(a.req).headers);
    headers.set(CALLER_TOKEN_HEADER, a.token);
    headers.set(CALLER_HEADER, JSON.stringify({ id: await callerId(secret, ref, held.id), kind: held.kind, paid: true, balance: held.balance }));
    headers.set(ORDER_HEADER, order.id);
    headers.set(ORDER_PAID_HEADER, String(order.cents));
    appReq = new Request(a.req, { headers });
    // Written before the app is asked: an order that stops here is one openOrdersTick may refund, one after it isn't
    if (!(await step("asked", ""))) return answer(await back());
  } catch (e) {
    log("stopped before its app", e);
    return answer(await back());
  }
  let res: Response;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    res = await Promise.race([a.run(appReq), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("no answer")), ORDER_APP_MS)))]).finally(() => clearTimeout(timer));
  } catch (e) {
    // (its money stays held: it may be placed, so it is no credit to spend)
    log("without an answer from its app", e);
    return answer("unsure", 502);
  }
  const placed = res.status >= 200 && res.status < 300;
  if (placed) await Promise.all([settle(order.cents), twice("not marked as placed", () => step("placed", "asked"))]);
  const state: OrderState = placed ? "placed" : await back();
  if (res.status === 101) return answer(state);
  a.note({ kind: "firmkit", how: placed ? "paid" : "refused", cents: placed ? order.cents : 0 });
  res = new Response(res.body, res);
  ourHeadersOnly(res);
  res.headers.set(ORDER_STATE_HEADER, state);
  return res;
}

/** A CORS preflight: OPTIONS with the two headers a browser sends */
export const isPreflight = (r: Request) => r.method === "OPTIONS" && r.headers.has("origin") && r.headers.has("access-control-request-method");
/** A CORS preflight, answered without the app: the origin, method and
 *  headers it asks for, for 10 minutes, never with credentials. The real
 *  call is counted and the app's own CORS headers come with its answer. */
function preflight(req: Request): Response {
  const headers = new Headers({ "Access-Control-Allow-Origin": req.headers.get("origin")!, "Access-Control-Allow-Methods": req.headers.get("access-control-request-method")!, "Access-Control-Max-Age": "600", Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers" });
  const asked = req.headers.get("access-control-request-headers");
  if (asked) headers.set("Access-Control-Allow-Headers", asked);
  return new Response(null, { status: 204, headers });
}

/** A WebSocket's 101 without the app's Firmkit-* headers */
function withoutFirmkit101(res: Response): Response {
  const own = [...res.headers.keys()].filter((k) => /^firmkit-/i.test(k));
  if (!own.length) return res;
  try {
    for (const k of own) res.headers.delete(k);
    return res;
  } catch {
    // Immutable headers: the same 101 and socket, without them
    const headers = new Headers(res.headers);
    for (const k of own) headers.delete(k);
    return new Response(null, { status: 101, headers, webSocket: (res as unknown as { webSocket: WebSocket | null }).webSocket } as ResponseInit);
  }
}

/** A free-tier kind given more free calls than this one: the 402's "more" */
export function moreThan(cfg: OpenConfig, kind: CallerKind): OpenKind[] {
  const have = kind === "key" ? 0 : Number(cfg.free[kind]) || 0;
  return (Object.keys(cfg.free) as OpenKind[]).filter((k) => (Number(cfg.free[k]) || 0) > have && k !== "ip");
}
