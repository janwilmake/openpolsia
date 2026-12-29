// The code of the catch-all's edge worker (edge-forward.ts), apart from the
// platform's side: only its upload needs it (domain-catchall.ts), not every
// visit of an app (scripts/app-part-test.ts counts what a visit loads). Its
// text names edge-forward.ts, where how it works is described: a change here
// is another worker to upload.
import { EDGE_HEADERS, EDGE_SCRIPT } from "./edge-forward";

/**
 * The edge worker (EDGE_SCRIPT), as uploaded to each account
 * (domain-catchall.ts deployEdge). Plain JS, no imports. Its env:
 * PLATFORM_ORIGIN (plain text) and EDGE_FORWARD_SECRET (a secret).
 * Certificate checks of a hostname made with Cloudflare for SaaS under the
 * zone (/.well-known/acme-challenge/, /.well-known/cf-custom-hostname-challenge/)
 * go on to the record's own origin, untouched.
 */
export const EDGE_WORKER_SOURCE = `// ${EDGE_SCRIPT}: forwards every request on its routes (*.<zone>/*) to
// the platform with the original host and the visitor, signed. Source:
// src/capabilities/domains/edge-forward.ts in the platform's repo.
const enc = new TextEncoder();
async function sign(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/.well-known/acme-challenge/") || url.pathname.startsWith("/.well-known/cf-custom-hostname-challenge/")) return fetch(request);
    if (!env.EDGE_FORWARD_SECRET || !env.PLATFORM_ORIGIN) return new Response("Not set up", { status: 503 });
    const host = url.hostname.toLowerCase();
    const proto = url.protocol === "http:" ? "http:" : "https:";
    const ip = request.headers.get("cf-connecting-ip") || "";
    const country = (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "";
    const ts = String(Math.floor(Date.now() / 1000));
    const text = ["v1", ts, request.method.toUpperCase(), host, proto, ip, country].join("\\n");
    const headers = new Headers(request.headers);
    for (const k of [...headers.keys()]) if (k.startsWith("x-firmkit-edge-")) headers.delete(k);
    headers.delete("host");
    headers.set("${EDGE_HEADERS.host}", host);
    headers.set("${EDGE_HEADERS.proto}", proto);
    headers.set("${EDGE_HEADERS.ip}", ip);
    headers.set("${EDGE_HEADERS.country}", country);
    headers.set("${EDGE_HEADERS.ts}", ts);
    headers.set("${EDGE_HEADERS.sig}", await sign(env.EDGE_FORWARD_SECRET, text));
    // Only the path and query change: a path like //other.host/x or /\\other.host/x
    // stays a path (new URL(path, base) would read it as another host)
    const target = new URL(env.PLATFORM_ORIGIN);
    target.pathname = url.pathname;
    target.search = url.search;
    return fetch(target.toString(), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? null : request.body,
      redirect: "manual"
    });
  }
};
`;
