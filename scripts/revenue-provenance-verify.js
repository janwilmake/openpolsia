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
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** DSSE pre-authentication encoding. */
function pae(type, payload) {
  const head = utf8.encode(`DSSEv1 ${utf8.encode(type).length} ${type} ${payload.length} `);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

/** Checks one revenue envelope for one page. trusted: operator domains you accept. */
export async function verifyRevenue(envelope, page, trusted, from) {
  if (envelope?.payloadType !== "application/vnd.in-toto+json") throw new Error("not an in-toto envelope");
  const payload = b64(envelope.payload);
  const st = JSON.parse(new TextDecoder().decode(payload));
  if (st._type !== "https://in-toto.io/Statement/v1" || st.predicateType !== PREDICATE) throw new Error("not a revenue statement");
  const p = st.predicate || {};
  const subject = st.subject?.[0];
  if (st.subject?.length !== 1 || subject.name !== page) throw new Error(`statement is not for ${page}`);
  if (subject.digest?.sha256 !== hex(await crypto.subtle.digest("SHA-256", utf8.encode(JSON.stringify(p))))) throw new Error("the subject's digest isn't the predicate's");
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
    if (await crypto.subtle.verify({ name: "Ed25519" }, key, b64(s.sig), pae(envelope.payloadType, payload))) return { ok: true, keyid: s.keyid, statement: st };
  }
  throw new Error("no valid signature from a listed key");
}

/** Fetches the page, follows its Link rel="revenue" to the JSON and verifies its envelope. */
export async function verifyRevenuePage(url, trusted) {
  const res = await fetch(url, { method: "HEAD", redirect: "follow" });
  const m = String(res.headers.get("link") || "").match(/<([^>]+)>\s*;\s*rel="?revenue"?/i);
  if (!m) throw new Error("no revenue link on this page");
  const json = await (await fetch(m[1])).json();
  if (!json.envelope) throw new Error("the statement is not signed");
  return verifyRevenue(json.envelope, String(res.url || url).replace(/\.(json|svg)$/, ""), trusted, m[1]);
}

if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("revenue-provenance-verify.js") && process.argv[2]) {
  const [url, ...trusted] = process.argv.slice(2);
  verifyRevenuePage(url, trusted.length ? trusted : ["firmkit.ai", "openpolsia.com"])
    .then((r) => console.log(`ok: ${r.statement.subject[0].name} as computed ${r.statement.predicate.computedAt}, signed by ${r.statement.predicate.operator} key ${r.keyid}`))
    .catch((e) => {
      console.error(`not verified: ${e.message}`);
      process.exit(1);
    });
}
