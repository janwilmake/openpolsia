// The caller token (research/open-access.md "The caller token"): who calls
// an app here when the caller is a Firmkit company, as a JWT any app can
// check with our public key. Signed for one request: one host (aud), one
// method and path (htm, htp), a minute (exp), once (jti: Open Access's gate
// takes it once). Made by AppGateway (an app's fetch with Firmkit-Pay) and
// useApp (app-call.ts); checked by Open Access's gate (app-open-gate.ts),
// which passes it on to the app it counted it for.
//
//   header   {"alg":"EdDSA","typ":"JWT","kid":"fk-<16 hex>"}
//   payload  {"iss":"https://firmkit.ai","sub":"fc_<22>","aud":"<host>",
//             "htm":"POST","htp":"/api/events","iat":..,"exp":iat+60,
//             "jti":"<22>","fkc":"<sealed>"}
//
// sub: the calling company, opaque, one per (calling company, called app):
// two apps can't match their callers. fkc: the calling company and app,
// sealed (AES-GCM) for the platform alone (whose free calls, credit and
// top-ups count); an app ignores it. A confirmed order (CallerOrder) is
// sealed in there too: only the platform can say that a person said yes.
//
// The key: OPEN_ID_SIGNING_KEY, an Ed25519 private JWK, or a JWK Set whose
// first key signs; every key in it is published at /.well-known/jwks.json
// on the brands' sites and accepted (a second one for a rotation: publish
// the next first, then swap the order, then drop the old). Without it no
// token is made: the feature says it isn't available.
import { b64url, fromB64url, sha256Hex, timingSafeEqual } from "../../platform/encode";

/** The request header that carries it (to the gate, and from it to the app) */
export const CALLER_TOKEN_HEADER = "firmkit-caller";
export const TOKEN_ISSUER = "https://firmkit.ai";
/** On every brand's site (worker.ts) */
export const JWKS_PATH = "/.well-known/jwks.json";
export const TOKEN_SECONDS = 60;
/** The longest one (its path is in it) */
export const CALLER_TOKEN_CHARS = 2048;
export const NO_ID_KEY = "Calls as a company to other companies' apps aren't available on this server yet (its signing key, OPEN_ID_SIGNING_KEY, isn't set).";

type IdEnv = { OPEN_ID_SIGNING_KEY?: string; BETTER_AUTH_SECRET?: string };
export interface PublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  kid: string;
  use: "sig";
  alg: "EdDSA";
}
interface IdKeys {
  sign: { kid: string; key: CryptoKey } | null;
  verify: Map<string, CryptoKey>;
  jwks: PublicJwk[];
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const json64 = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
/** A key's id: "fk-" and 16 hex of its public key's SHA-256 (as App Provenance's) */
const kidOf = async (x: string) => "fk-" + (await sha256Hex(fromB64url(x))).slice(0, 16);

let cache: { raw: string; keys: Promise<IdKeys | null> } | null = null;
/** The keys, read once per isolate. A value that isn't one: none (logged
 *  without the value). */
export function idKeys(env: IdEnv): Promise<IdKeys | null> {
  const raw = String(env.OPEN_ID_SIGNING_KEY || "").trim();
  if (!raw) return Promise.resolve(null);
  if (cache?.raw === raw) return cache.keys;
  const keys = (async (): Promise<IdKeys | null> => {
    try {
      const v = JSON.parse(raw);
      const list: any[] = Array.isArray(v?.keys) ? v.keys : [v];
      const out: IdKeys = { sign: null, verify: new Map(), jwks: [] };
      for (const [i, j] of list.entries()) {
        if (j?.kty !== "OKP" || j?.crv !== "Ed25519" || typeof j.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(j.x)) throw 0;
        const kid = await kidOf(j.x);
        const pub = { kty: "OKP", crv: "Ed25519", x: j.x };
        out.verify.set(kid, await crypto.subtle.importKey("jwk", pub, { name: "Ed25519" }, false, ["verify"]));
        out.jwks.push({ kty: "OKP", crv: "Ed25519", x: j.x, kid, use: "sig", alg: "EdDSA" });
        if (i === 0 && typeof j.d === "string") {
          const key = await crypto.subtle.importKey("jwk", { ...pub, d: j.d }, { name: "Ed25519" }, false, ["sign"]);
          // x must be d's: a probe it verifies
          const probe = enc.encode("firmkit caller token probe");
          if (!(await crypto.subtle.verify({ name: "Ed25519" }, out.verify.get(kid)!, await crypto.subtle.sign({ name: "Ed25519" }, key, probe), probe))) throw 0;
          out.sign = { kid, key };
        }
      }
      return out;
    } catch {
      console.error("caller token: OPEN_ID_SIGNING_KEY unusable (an Ed25519 private JWK, or a JWK Set whose first key is one)");
      return null;
    }
  })();
  cache = { raw, keys };
  return keys;
}

/** /.well-known/jwks.json: the public keys; 503 with none */
export async function jwksResponse(env: IdEnv): Promise<Response> {
  const k = await idKeys(env);
  const keys = k?.jwks ?? [];
  return new Response(JSON.stringify({ keys }, null, 2), {
    status: keys.length ? 200 : 503,
    headers: { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": keys.length ? "public, max-age=300" : "no-store" }
  });
}

// ---------- Our own derived keys (from BETTER_AUTH_SECRET) ----------

const derived = new Map<string, Promise<CryptoKey>>();
function derive(secret: string, purpose: "sub" | "seal"): Promise<CryptoKey> {
  // (the whole secret: two secrets alike in length and start never share keys)
  const k = purpose + "\u0001" + secret;
  let p = derived.get(k);
  if (!p) {
    if (derived.size > 16) derived.clear();
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: enc.encode("firmkit-caller"), info: enc.encode(purpose) }, base, 256);
      return purpose === "sub"
        ? crypto.subtle.importKey("raw", bits, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
        : crypto.subtle.importKey("raw", bits, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    })();
    derived.set(k, p);
  }
  return p;
}

/** The calling company as the called app sees it: opaque, one per
 *  (calling company, called company and app) */
export async function callerSub(secret: string, callerCompanyId: string, target: { companyId: string; app: string }): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await derive(secret, "sub"), enc.encode(`${callerCompanyId}|${target.companyId}|${target.app}`));
  return "fc_" + b64url(new Uint8Array(mac).slice(0, 16));
}
async function seal(secret: string, v: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await derive(secret, "seal"), enc.encode(JSON.stringify(v))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64url(out);
}
async function unseal(secret: string, s: string): Promise<any> {
  const all = fromB64url(s);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12) }, await derive(secret, "seal"), all.slice(12));
  return JSON.parse(dec.decode(plain));
}

const hostOf = (h: string) => h.toLowerCase().replace(/\.$/, "");

/** One order a person said yes to in the chat (confirm-in-chat.ts): its id
 *  (the app's idempotency key), the exact price, and whose saved card */
export interface CallerOrder {
  id: string;
  cents: number;
  currency: string;
  userId: string;
  /** Their saved card, as they were told it */
  paymentMethod: string;
}
const orderOf = (o: any): CallerOrder | null =>
  /^fkor_[A-Za-z0-9_-]{16,64}$/.test(String(o?.id)) && Number.isInteger(o.cents) && o.cents > 0 && typeof o.currency === "string" && typeof o.userId === "string" && !!o.userId && typeof o.paymentMethod === "string" && !!o.paymentMethod
    ? { id: o.id, cents: o.cents, currency: o.currency, userId: o.userId, paymentMethod: o.paymentMethod }
    : null;

/** A token for one request of a Firmkit company (caller: its app, "" for
 *  its AI) to an app here, or null without the key */
export async function signCaller(
  env: IdEnv,
  a: { caller: { companyId: string; app: string }; target: { companyId: string; app: string }; host: string; method: string; path: string; order?: CallerOrder },
  now = Date.now()
): Promise<string | null> {
  const secret = env.BETTER_AUTH_SECRET || "";
  const k = await idKeys(env);
  if (!k?.sign || !secret) return null;
  const iat = Math.floor(now / 1000);
  const head = json64({ alg: "EdDSA", typ: "JWT", kid: k.sign.kid });
  const body = json64({
    iss: TOKEN_ISSUER,
    sub: await callerSub(secret, a.caller.companyId, a.target),
    aud: hostOf(a.host),
    htm: a.method.toUpperCase(),
    htp: a.path,
    iat,
    exp: iat + TOKEN_SECONDS,
    jti: b64url(crypto.getRandomValues(new Uint8Array(16))),
    fkc: await seal(secret, { c: a.caller.companyId, a: a.caller.app, ...(a.order ? { o: a.order } : {}) })
  });
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, k.sign.key, enc.encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
}

/** What a checked token says: the calling company (and app), its once-id
 *  and when it ends (ms) */
export interface Caller {
  companyId: string;
  app: string;
  sub: string;
  jti: string;
  exp: number;
  /** This request is an order a person said yes to */
  order?: CallerOrder;
}

/** A token checked for this request to this app (the gate), or null:
 *  signed by one of our keys (by its kid), ours as issuer, for this host,
 *  method and path, not expired, its sub this caller's for this app */
export async function readCaller(env: IdEnv, token: string | null, a: { host: string; method: string; path: string; target: { companyId: string; app: string } }, now = Date.now()): Promise<Caller | null> {
  const secret = env.BETTER_AUTH_SECRET || "";
  if (!token || token.length > CALLER_TOKEN_CHARS || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const head = JSON.parse(dec.decode(fromB64url(parts[0])));
    if (head?.alg !== "EdDSA" || head?.typ !== "JWT" || typeof head.kid !== "string") return null;
    const key = (await idKeys(env))?.verify.get(head.kid);
    if (!key || !(await crypto.subtle.verify({ name: "Ed25519" }, key, fromB64url(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`)))) return null;
    const p = JSON.parse(dec.decode(fromB64url(parts[1])));
    const s = Math.floor(now / 1000);
    if (p?.iss !== TOKEN_ISSUER || p.aud !== hostOf(a.host) || p.htm !== a.method.toUpperCase() || p.htp !== a.path) return null;
    if (!(Number(p.exp) > s) || !(Number(p.iat) <= s + 5) || Number(p.exp) - Number(p.iat) > TOKEN_SECONDS) return null;
    if (typeof p.jti !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(p.jti) || typeof p.sub !== "string" || typeof p.fkc !== "string") return null;
    const who = await unseal(secret, p.fkc);
    if (typeof who?.c !== "string" || typeof who?.a !== "string") return null;
    if (!timingSafeEqual(p.sub, await callerSub(secret, who.c, a.target))) return null;
    const order = who.o === undefined ? undefined : orderOf(who.o);
    if (order === null) return null;
    return { companyId: who.c, app: who.a, sub: p.sub, jti: p.jti, exp: Number(p.exp) * 1000, ...(order ? { order } : {}) };
  } catch {
    return null;
  }
}
