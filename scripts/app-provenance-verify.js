// App Provenance verifier, draft 0.2. MIT. No dependencies.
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

/** The provenance URL from a Link header, or null. More than one different target is refused. */
export function provenanceLink(link) {
  const found = new Set();
  for (const part of String(link || "").split(/,(?=\s*<)/)) {
    const m = part.match(/^\s*<([^>]+)>(.*)$/s);
    if (!m) continue;
    for (const param of m[2].split(";").slice(1)) {
      const [name, ...rest] = param.split("=");
      if (name.trim().toLowerCase() !== "rel") continue;
      const rels = rest.join("=").trim().replace(/^"|"$/g, "").split(/\s+/);
      if (rels.some((r) => RELS.includes(r.toLowerCase()) || RELS.includes(r))) found.add(m[1]);
    }
  }
  if (found.size > 1) throw new Error("more than one provenance link");
  return found.size ? [...found][0] : null;
}

/** Checks one envelope for one host. trusted: operator domains you accept. */
export async function verifyEnvelope(envelope, host, trusted, from) {
  if (envelope.payloadType !== "application/vnd.in-toto+json") throw new Error("not an in-toto envelope");
  const payload = b64(envelope.payload);
  const st = JSON.parse(new TextDecoder().decode(payload));
  if (st._type !== "https://in-toto.io/Statement/v1" || st.predicateType !== PREDICATE) throw new Error("not a deployment statement");
  const p = st.predicate || {};
  if (!p.hosts?.includes(host)) throw new Error(`statement is not for ${host}`);
  if (!trusted.includes(p.operator)) throw new Error(`operator ${p.operator} is not one you trust`);
  if (from && new URL(from).host !== p.operator) throw new Error(`statement was not served by its operator ${p.operator}`);
  // Keys only from the operator's own well-known address, never from the envelope
  const set = await (await fetch(`https://${p.operator}/.well-known/provenance-keys.json`)).json();
  for (const s of envelope.signatures || []) {
    const jwk = set.keys?.find((k) => k.kid === s.keyid && k.kty === "OKP" && k.crv === "Ed25519");
    if (!jwk) continue;
    // A retired key only counts for statements from before it stopped signing
    if (jwk.exp && Date.parse(p.liveSince) / 1000 > jwk.exp) continue;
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
  return verifyEnvelope(envelope, new URL(res.url).host, trusted, target);
}

if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("verify.js") && process.argv[2]) {
  const [url, ...trusted] = process.argv.slice(2);
  verifyHost(url, trusted.length ? trusted : ["firmkit.ai", "openpolsia.com"])
    .then((r) => console.log(`ok: ${r.statement.predicate.hosts.join(", ")} runs version ${r.statement.predicate.version} (${r.statement.subject.length} files), signed by ${r.statement.predicate.operator} key ${r.keyid}`))
    .catch((e) => { console.error(`not verified: ${e.message}`); process.exit(1); });
}
