// Fixture: verify.js of the App Provenance spec, copied as is from
// https://github.com/janwilmake/app-provenance (draft 0.1, 21 Dec 2026).
// scripts/app-provenance-test.ts checks this platform's envelopes with it;
// when the spec's verify.js changes, copy it again.
// App Provenance verifier, draft 0.1. MIT. No dependencies.
// Usage (Node 20+): node verify.js https://shop.example.com [trusted-operator ...]
// Or import { verifyHost, verifyEnvelope } in any runtime with fetch and WebCrypto.

const PREDICATE = "https://github.com/janwilmake/app-provenance/deployment/v1";
const RELS = ["provenance", "https://github.com/janwilmake/app-provenance#provenance"];

const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const utf8 = new TextEncoder();

/** DSSE pre-authentication encoding. */
function pae(type, payload) {
  const head = utf8.encode(`DSSEv1 ${utf8.encode(type).length} ${type} ${payload.length} `);
  const out = new Uint8Array(head.length + payload.length);
  out.set(head);
  out.set(payload, head.length);
  return out;
}

/** The provenance URL from a Link header, or null. */
export function provenanceLink(link) {
  for (const part of String(link || "").split(/,(?=\s*<)/)) {
    const m = part.match(/<([^>]+)>(.*)/);
    if (!m) continue;
    const rels = (m[2].match(/rel="?([^";]+)"?/) || [])[1]?.split(/\s+/) || [];
    if (rels.some((r) => RELS.includes(r))) return m[1];
  }
  return null;
}

/** Checks one envelope for one host. trusted: operator domains you accept. */
export async function verifyEnvelope(envelope, host, trusted) {
  if (envelope.payloadType !== "application/vnd.in-toto+json") throw new Error("not an in-toto envelope");
  const payload = b64(envelope.payload);
  const st = JSON.parse(new TextDecoder().decode(payload));
  if (st._type !== "https://in-toto.io/Statement/v1" || st.predicateType !== PREDICATE) throw new Error("not a deployment statement");
  const p = st.predicate || {};
  if (!p.hosts?.includes(host)) throw new Error(`statement is not for ${host}`);
  if (!trusted.includes(p.operator)) throw new Error(`operator ${p.operator} is not one you trust`);
  // Keys only from the operator's own well-known address, never from the envelope
  const set = await (await fetch(`https://${p.operator}/.well-known/provenance-keys.json`)).json();
  for (const s of envelope.signatures || []) {
    const jwk = set.keys?.find((k) => k.kid === s.keyid && k.kty === "OKP" && k.crv === "Ed25519");
    if (!jwk) continue;
    const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, ["verify"]);
    if (await crypto.subtle.verify({ name: "Ed25519" }, key, b64(s.sig), pae(envelope.payloadType, payload))) {
      return { ok: true, keyid: s.keyid, statement: st };
    }
  }
  throw new Error("no valid signature from a listed key");
}

/** Fetches the host, follows its Link header and verifies. */
export async function verifyHost(url, trusted) {
  const res = await fetch(url, { method: "HEAD", redirect: "follow" });
  const target = provenanceLink(res.headers.get("link"));
  if (!target) throw new Error("no provenance link on this response");
  const envelope = await (await fetch(target)).json();
  return verifyEnvelope(envelope, new URL(res.url).host, trusted);
}

if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("verify.js") && process.argv[2]) {
  const [url, ...trusted] = process.argv.slice(2);
  verifyHost(url, trusted.length ? trusted : ["firmkit.ai", "openpolsia.com"])
    .then((r) => console.log(`ok: ${r.statement.predicate.hosts.join(", ")} runs version ${r.statement.predicate.version} (${r.statement.subject.length} files), signed by ${r.statement.predicate.operator} key ${r.keyid}`))
    .catch((e) => { console.error(`not verified: ${e.message}`); process.exit(1); });
}
