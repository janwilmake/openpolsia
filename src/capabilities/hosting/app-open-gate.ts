// Open Access at the edge (research/open-access.md): every call to the code
// of a worker app with "open" (app-open-config.ts) is counted, and charged
// when paid, by the platform before the app runs. One object call a call:
//
//   key (Authorization: Bearer fk_..., or the key cookie)  ─ its identity's AppOpen
//   another app here (AppGateway's signed FROM_HEADER)     ─ that company's AppOpen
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
import { b64url, fromB64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { inRegion } from "../../platform/company-region";
import { hostName, type AppTarget, type HostRef, type RecordVersion } from "./app-serve";
import { visitorNet } from "./static-signups";
import { CALLER_HEADER } from "./runtime-api";
import type { PriceSource, Statement } from "./app-open-object";
import { OPEN_MAX_PRICE, type CallerKind, type OpenConfig, type OpenKind } from "./app-open-config";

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
/** From AppGateway: the calling app's company, signed (signFrom); removed
 *  from what the called app sees */
export const FROM_HEADER = "x-openpolsia-from";
/** A browser's key (set by the key and buy pages) */
export const KEY_COOKIE = "__Host-fk_key";
/** fk_<identity id>.<secret>: the id names the object, the object holds the key's SHA-256 */
export const KEY_RE = /^fk_([a-z]_[A-Za-z0-9_-]{8,40})\.([A-Za-z0-9_-]{43})$/;
/** How long AppGateway's proof is good for */
export const FROM_MS = 60_000;

/** Where an app environment's Open Access objects are */
export type OpenRef = Pick<HostRef, "companyId" | "key" | "env" | "region">;

/** What a call's object answers. */
export type TakeAnswer =
  | { ok: true; how: "free"; left: number; id: string; kind: CallerKind; balance: number }
  | { ok: true; how: "paid"; charged: number; call: number; id: string; kind: CallerKind; balance: number }
  | { ok: false; why: "key" }
  | { ok: false; why: "pay"; id: string; kind: CallerKind; balance: number };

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
}

/** An AppOpen's RPC methods the edge and the second part use */
export interface OpenStub {
  take(a: { ref: OpenRef; id: string; kind?: CallerKind; keyHash?: string; free: OpenConfig["free"]; price: number; day: string; op?: string; version?: string }): Promise<TakeAnswer>;
  takeIp(a: { hash: string; day: string; free: number }): Promise<{ ok: boolean; left: number }>;
  settle(a: { ref: OpenRef; call: number; diff: number; day: string; source: PriceSource }): Promise<{ balance: number }>;
  statement(a: { ref: OpenRef; keyHash: string }): Promise<Statement | null>;
  ledger(): Promise<Statement | null>;
  addKey(a: { ref: OpenRef; id: string; kind: CallerKind; keyHash: string }): Promise<{ ok: true } | { error: string }>;
  credit(a: { ref: OpenRef; id: string; kind: CallerKind; pi: string; session?: string; cents: number; currency: string; auto?: boolean; refunded?: number }): Promise<{ credited: boolean; balance: number }>;
  refund(a: { ref?: OpenRef; pi: string; refunded: number }): Promise<{ changed: boolean; balance: number }>;
  keyForSession(session: string): Promise<boolean>;
  claimCard(owner: string): Promise<string>;
  setAlias(a: { id: string; to: string }): Promise<void>;
}

export function openStub(env: Pick<Env, "APP_OPEN">, ref: OpenRef, name: string): OpenStub {
  if (!env.APP_OPEN) throw new Error("Open Access isn't available here (no APP_OPEN binding).");
  const ns = inRegion(env.APP_OPEN, ref.region);
  return ns.get(ns.idFromName(hostName(ref, OPEN_CLASS, name))) as unknown as OpenStub;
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

/** A caller's IP (IPv6: its /64) hashed with today's salt: the salt is
 *  derived per UTC day and never stored, so yesterday's hashes can't be
 *  linked to today's or reversed without our secret. */
export async function ipHash(secret: string, ip: string, day: string): Promise<{ hash: string; shard: number }> {
  const mac = await openMac(secret, "ip|" + day, visitorNet(ip));
  return { hash: b64url(mac.slice(0, 16)), shard: mac[16] % OPEN_IP_SHARDS };
}

/** A Firmkit company as a caller of another company's app: its own id
 *  there, unlinkable between the companies it calls */
export async function firmkitId(secret: string, sellerCompanyId: string, callerCompanyId: string): Promise<string> {
  return "f_" + b64url((await openMac(secret, "id", `${sellerCompanyId}|firmkit:${callerCompanyId}`)).slice(0, 18));
}

/** AppGateway's proof that an app of this company sends the request (to
 *  this host only, for FROM_MS). The called app never sees it. */
export async function signFrom(secret: string, from: { companyId: string; app: string; env: string }, host: string, now = Date.now()): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify({ c: from.companyId, a: from.app, e: from.env, h: host.toLowerCase(), exp: now + FROM_MS })));
  return body + "." + b64url(await openMac(secret, "from", body));
}
export async function readFrom(secret: string, value: string | null, host: string, now = Date.now()): Promise<{ companyId: string; app: string; env: string } | null> {
  if (!secret || !value || value.length > 1024) return null;
  const [body, sig] = value.split(".");
  if (!body || !sig || !timingSafeEqual(sig, b64url(await openMac(secret, "from", body)))) return null;
  try {
    const d = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (d?.h !== host.toLowerCase() || !(d.exp > now) || typeof d.c !== "string" || typeof d.a !== "string") return null;
    return { companyId: d.c, app: d.a, env: String(d.e) };
  } catch {
    return null;
  }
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

/** The kind of an identity id: g_ Google, m_ Microsoft, e_ email, f_ Firmkit, k_ a bought key */
export function kindOfId(id: string): CallerKind {
  return ({ g: "google", m: "microsoft", e: "email", f: "firmkit", k: "key" } as Record<string, CallerKind>)[id[0]] || "key";
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const today = (now: number) => new Date(now).toISOString().slice(0, 10);

/** One call to an app with "open": counted (and charged) first, then the
 *  app (run), then X-Price settled. `original`: the visitor's request as it
 *  came (FROM_HEADER is read there); `req`: what the app gets (visitorRequest). */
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
  const cfg = v.open!;
  const secret = env.BETTER_AUTH_SECRET || "";
  if (!env.APP_OPEN || !secret || !v.host) return json(503, { error: "This app's access can't be counted right now. Try again in a minute." });
  const ref: OpenRef = { companyId: target.companyId, key: v.host.key, env: target.env, ...(v.host.region ? { region: v.host.region } : {}) };
  const url = new URL(original.url);
  const day = today(now);
  const key = keyOf(original);
  if (key === "bad") return json(401, { error: "This isn't a key of this app: fk_ keys come from " + url.origin + "/.firmkit/key." });
  const from = key ? null : await readFrom(secret, original.headers.get(FROM_HEADER), url.hostname, now);
  let answer: TakeAnswer;
  let stub: OpenStub | null = null;
  if (key || from) {
    const id = key ? key.id : await firmkitId(secret, target.companyId, from!.companyId);
    stub = openStub(env, ref, id);
    const op = `${original.method} ${url.pathname}`.slice(0, 200);
    const ask = async () => stub!.take({ ref, id, ...(key ? { keyHash: await sha256Hex(key.key) } : { kind: "firmkit" as const }), free: cfg.free, price: cfg.price, day, op, version: v.id });
    answer = await ask();
    // An agent of a Firmkit company: one top-up from its saved card, when
    // its founder allowed it, and this call once more (never a loop)
    if (!answer.ok && answer.why === "pay" && from && cfg.price > 0 && hooks && (await hooks.autoPay(env, { target, v, ref, id: answer.id, payer: { companyId: from.companyId, app: from.app } }).catch(() => false))) answer = await ask();
  } else {
    const ip = original.headers.get("cf-connecting-ip") || "";
    const h = await ipHash(secret, ip, day);
    const got = await openStub(env, ref, `ip-${h.shard}`).takeIp({ hash: h.hash, day, free: Number(cfg.free.ip) || 0 });
    answer = got.ok ? { ok: true, how: "free", left: got.left, id: "i_" + h.hash, kind: "ip", balance: 0 } : { ok: false, why: "pay", id: "i_" + h.hash, kind: "ip", balance: 0 };
  }
  if (!answer.ok) {
    if (answer.why === "key") return json(401, { error: "This key isn't valid (any more) for this app. Get one at " + url.origin + "/.firmkit/key." });
    note({ kind: answer.kind, how: "refused", cents: 0 });
    return hooks ? hooks.refused(env, { target, v, url, kind: answer.kind, balance: answer.balance }) : json(402, { error: "Payment required" });
  }
  // What the app gets: the caller, never the key or the proof
  const headers = new Headers(req.headers);
  if (key?.from === "header") headers.delete("authorization");
  const cookie = headers.get("cookie");
  if (cookie && cookie.includes(KEY_COOKIE + "=")) {
    const rest = cookie.split(/;\s*/).filter((c) => !c.startsWith(KEY_COOKIE + "="));
    if (rest.length) headers.set("cookie", rest.join("; "));
    else headers.delete("cookie");
  }
  headers.set(CALLER_HEADER, JSON.stringify({ id: answer.id, kind: answer.kind, paid: answer.how === "paid", balance: answer.balance }));
  const appReq = new Request(req, { headers });
  let res = await run(appReq);
  let charged = answer.how === "paid" ? answer.charged : 0;
  let balance = answer.balance;
  const raw = res.headers.get("x-price");
  // The app's own price for this paid call (stripeflare's X-Price), or
  // nothing for an answer that failed (5xx): one more object call, only then.
  // A free call stays free. Over the balance: allowed once (the work is
  // done), and the next call is refused until credit is added
  if (answer.how === "paid" && stub) {
    const own = raw !== null && /^\d{1,6}$/.test(raw.trim());
    const asked = own ? Math.min(Number(raw!.trim()), OPEN_MAX_PRICE) : charged;
    const price = res.status >= 500 ? 0 : asked;
    if (price !== charged) {
      try {
        balance = (await stub.settle({ ref, call: answer.call, diff: price - charged, day, source: res.status >= 500 ? "failed" : "header" })).balance;
        charged = price;
      } catch (e) {
        console.error("open: price not settled", target.companyId, target.app, String(e).slice(0, 200));
      }
    }
  }
  if (res.status === 101) return res;
  res = new Response(res.body, res);
  res.headers.delete("x-price");
  if (answer.how === "free") res.headers.set("Firmkit-Free-Left", String(answer.left));
  else res.headers.set("Firmkit-Balance", String(balance));
  note({ kind: answer.kind, how: answer.how, cents: charged });
  return res;
}

/** A free-tier kind given more free calls than this one: the 402's "more" */
export function moreThan(cfg: OpenConfig, kind: CallerKind): OpenKind[] {
  const have = kind === "key" ? 0 : Number(cfg.free[kind]) || 0;
  return (Object.keys(cfg.free) as OpenKind[]).filter((k) => (Number(cfg.free[k]) || 0) > have && k !== "ip");
}
