// Public revenue verifier, next to the spec's verify.js (app-provenance-verify.js,
// whose predicate check is deployment/v1 only). MIT. No dependencies.
// Usage (Node 20+): node revenue-provenance-verify.js https://openpolsia.com/revenue/<slug> [trusted-operator ...]
// Or import { verifyRevenue, verifyRevenuePage } in any runtime with fetch and WebCrypto.
//
// The same envelope check as verify.js (DSSE, Ed25519 over the PAE, keys only
// from the operator's own /.well-known/provenance-keys.json, a retired key
// only for statements from before its exp), for the revenue/v1 predicate:
// the subject is the public page, its digest the sha256 of the predicate's JSON.

const PREDICATE = "https://github.com/janwilmake/app-provenance/revenue/v1";

const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const utf8 = new TextEncoder();
/** The statement's age: a warning past this, a failure past the next (the platform reads it daily) */
export const WARN_AFTER_MS = 48 * 3600_000;
export const FAIL_AFTER_MS = 7 * 86400_000;
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** DSSE pre-authentication encoding. */
function pae(type, payload) {
  const head = utf8.encode(`DSSEv1 ${utf8.encode(type).length} ${type} ${payload.length} `);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

/** The revenue URL from a Link header: a part whose rel is exactly "revenue"
 *  (one of its space-separated types), or null. More than one target is refused. */
export function revenueLink(link) {
  const found = new Set();
  for (const part of String(link || "").split(/,(?=\s*<)/)) {
    const m = part.match(/^\s*<([^>]+)>(.*)$/s);
    if (!m) continue;
    for (const param of m[2].split(";").slice(1)) {
      const [name, ...rest] = param.split("=");
      if (name.trim().toLowerCase() !== "rel") continue;
      if (rest.join("=").trim().replace(/^"|"$/g, "").split(/\s+/).some((r) => r.toLowerCase() === "revenue")) found.add(m[1]);
    }
  }
  if (found.size > 1) throw new Error("more than one revenue link");
  return found.size ? [...found][0] : null;
}

/** Checks one revenue envelope for one page. trusted: operator domains you
 *  accept. A statement older than 48 hours verifies with a warning; older
 *  than 7 days, or without its time, it fails. */
export async function verifyRevenue(envelope, page, trusted, from, nowMs = Date.now()) {
  if (envelope?.payloadType !== "application/vnd.in-toto+json") throw new Error("not an in-toto envelope");
  const payload = b64(envelope.payload);
  const st = JSON.parse(new TextDecoder().decode(payload));
  if (st._type !== "https://in-toto.io/Statement/v1" || st.predicateType !== PREDICATE) throw new Error("not a revenue statement");
  const p = st.predicate || {};
  const subject = st.subject?.[0];
  if (st.subject?.length !== 1 || subject.name !== page) throw new Error(`statement is not for ${page}`);
  if (subject.digest?.sha256 !== hex(await crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify(p))))) throw new Error("the subject's digest isn't the predicate's");
  const at = typeof p.computedAt === "string" ? Date.parse(p.computedAt) : NaN;
  if (!Number.isFinite(at)) throw new Error("the statement has no computedAt");
  const age = nowMs - at;
  if (age > FAIL_AFTER_MS) throw new Error(`the statement is stale: computed ${p.computedAt}, more than 7 days ago`);
  if (age < -5 * 60_000) throw new Error(`the statement is from the future: ${p.computedAt}`);
  if (!trusted.includes(p.operator)) throw new Error(`operator ${p.operator} is not one you trust`);
  if (new URL(page).host !== p.operator) throw new Error(`the page is not on its operator ${p.operator}`);
  if (from && new URL(from).host !== p.operator) throw new Error(`statement was not served by its operator ${p.operator}`);
  // Keys only from the operator's own well-known address, never from the envelope
  const set = await (await fetch(`https://${p.operator}/.well-known/provenance-keys.json`)).json();
  for (const s of envelope.signatures || []) {
    const jwk = set.keys?.find((k) => k.kid === s.keyid && k.kty === "OKP" && k.crv === "Ed25519");
    if (!jwk) continue;
    if (jwk.exp && Date.parse(p.computedAt) / 1000 > jwk.exp) continue;
    const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
    if (await crypto.subtle.verify({ name: "Ed25519" }, key, b64(s.sig), pae(envelope.payloadType, payload)))
      return { ok: true, keyid: s.keyid, statement: st, ...(age > WARN_AFTER_MS ? { warning: `computed ${p.computedAt}, more than 48 hours ago` } : {}) };
  }
  throw new Error("no valid signature from a listed key");
}

/** Fetches the page, follows its Link rel="revenue" to the JSON and verifies its envelope. */
export async function verifyRevenuePage(url, trusted, nowMs = Date.now()) {
  const res = await fetch(url, { method: "HEAD", redirect: "follow" });
  const target = revenueLink(res.headers.get("link"));
  if (!target) throw new Error("no revenue link on this page");
  const json = await (await fetch(target)).json();
  if (!json.envelope) throw new Error("the statement is not signed");
  return verifyRevenue(json.envelope, String(res.url || url).replace(/\.(json|svg)$/, ""), trusted, target, nowMs);
}

if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("revenue-provenance-verify.js") && process.argv[2]) {
  const [url, ...trusted] = process.argv.slice(2);
  verifyRevenuePage(url, trusted.length ? trusted : ["firmkit.ai", "openpolsia.com"])
    .then((r) => {
      console.log(`ok: ${r.statement.subject[0].name} as computed ${r.statement.predicate.computedAt}, signed by ${r.statement.predicate.operator} key ${r.keyid}`);
      if (r.warning) console.warn(`warning: ${r.warning}`);
    })
    .catch((e) => {
      console.error(`not verified: ${e.message}`);
      process.exit(1);
    });
}
