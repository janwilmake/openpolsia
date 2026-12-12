// The edge worker of the catch-all (domain-catchall.ts) and the platform's
// side of its forward.
//
// A Cloudflare account that holds zones with a catch-all runs one small
// worker, EDGE_SCRIPT ("firmkit-wildcard-edge"), on a *.<zone>/* route per
// zone. It forwards every request to the platform (PLATFORM_ORIGIN, e.g.
// https://openpolsia.com) with the original host and the visitor in signed
// headers. The platform takes the forwarded host only with a valid
// signature (forwardedRequest): HMAC-SHA256 with EDGE_FORWARD_SECRET, the
// same secret on both workers, over
//   v1 \n <unix seconds> \n <method> \n <host> \n <http: or https:> \n <visitor ip> \n <country>
// valid FORWARD_MAX_SKEW_S either way. A request with any x-firmkit-edge-*
// header and no valid signature is refused (403), so nobody can claim a
// host or a visitor IP. The path is not signed: Cloudflare may normalize
// it on the way, and a replay within the minute could only ask that host
// for another page, which anyone can do through the edge.
//
// The app then sees the original URL (https://alice.example.com/path?q) in
// request.url and the Host header, the visitor's IP in cf-connecting-ip
// and x-forwarded-for, the country in cf-ipcountry, and the method, body
// (streamed, never buffered), WebSocket upgrades and redirects (manual) as
// they were. Uploads: the zone's plan limit (100 MB on Free and Pro) on the
// way in, the same as on any own domain.
//
// Only one level below the zone: Universal SSL covers *.example.com, not
// a.b.example.com (tested on a real zone); the platform serves deeper
// names nothing (domain-catchall.ts catchallTarget).

import { normalizeHostname, isPlatformHost } from "./hostname";
import type { Env } from "../../platform/types";

/** The edge worker's name in each account */
export const EDGE_SCRIPT = "firmkit-wildcard-edge";
/** A signature is good this long either way (clock skew and the trip) */
export const FORWARD_MAX_SKEW_S = 60;
export const EDGE_HEADERS = {
  host: "x-firmkit-edge-host",
  proto: "x-firmkit-edge-proto",
  ip: "x-firmkit-edge-ip",
  country: "x-firmkit-edge-country",
  ts: "x-firmkit-edge-ts",
  sig: "x-firmkit-edge-sig"
} as const;
const PREFIX = "x-firmkit-edge-";

/** What the signature covers, one line each. */
export function signedText(p: { ts: string; method: string; host: string; proto: string; ip: string; country: string }): string {
  return ["v1", p.ts, p.method.toUpperCase(), p.host.toLowerCase(), p.proto, p.ip, p.country].join("\n");
}

async function hmacKey(secret: string, use: "sign" | "verify") {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);
}

/** HMAC-SHA256 as lowercase hex (the edge worker does the same). */
export async function signForward(secret: string, text: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), new TextEncoder().encode(text));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** crypto.subtle.verify compares in constant time */
async function verifyForward(secret: string, text: string, hex: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(hex)) return false;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), bytes, new TextEncoder().encode(text));
}

/** The visitor's country of a forwarded request (request.cf is the edge
 *  worker's then): app-edge.ts reads it for the analytics. */
const countries = new WeakMap<Request, string>();
export function forwardedCountry(request: Request): string | undefined {
  return countries.get(request);
}

const refuse = (why: string) => new Response(why, { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

/**
 * A request from the edge worker: the same request as the visitor sent it
 * (original URL and Host, visitor IP and country), or a 403 when its
 * signature isn't valid now. null when the request has no edge header at
 * all (every other request, untouched).
 */
export async function forwardedRequest(request: Request, env: Pick<Env, "EDGE_FORWARD_SECRET" | "BETTER_AUTH_URL">, nowMs = Date.now()): Promise<{ request: Request } | { response: Response } | null> {
  const h = request.headers;
  let any = false;
  for (const k of h.keys()) if (k.startsWith(PREFIX)) any = true;
  if (!any) return null;
  const secret = env.EDGE_FORWARD_SECRET;
  if (!secret) return { response: refuse("Edge forwarding is off.") };
  const ts = h.get(EDGE_HEADERS.ts) || "";
  const t = /^\d{9,11}$/.test(ts) ? Number(ts) : NaN;
  if (!Number.isFinite(t) || Math.abs(nowMs / 1000 - t) > FORWARD_MAX_SKEW_S) return { response: refuse("Expired or missing timestamp.") };
  const rawHost = (h.get(EDGE_HEADERS.host) || "").toLowerCase();
  // "_" too: a catch-all serves owner_repo.example.com like Cloudflare does
  const n = normalizeHostname(rawHost, { underscore: true });
  if ("error" in n || n.hostname !== rawHost || isPlatformHost(n.hostname, env as Env)) return { response: refuse("Bad host.") };
  const proto = h.get(EDGE_HEADERS.proto) === "http:" ? "http:" : "https:";
  const ip = (h.get(EDGE_HEADERS.ip) || "").slice(0, 64);
  const country = (h.get(EDGE_HEADERS.country) || "").slice(0, 8);
  const text = signedText({ ts, method: request.method, host: n.hostname, proto: h.get(EDGE_HEADERS.proto) || "", ip, country });
  if (!(await verifyForward(secret, text, h.get(EDGE_HEADERS.sig) || ""))) return { response: refuse("Bad signature.") };
  const u = new URL(request.url);
  const url = `${proto}//${n.hostname}${u.pathname}${u.search}`;
  const headers = new Headers(h);
  for (const k of [...headers.keys()]) if (k.startsWith(PREFIX)) headers.delete(k);
  headers.set("host", n.hostname);
  headers.set("x-forwarded-proto", proto.slice(0, -1));
  if (ip) {
    headers.set("cf-connecting-ip", ip);
    headers.set("x-forwarded-for", ip);
    headers.set("x-real-ip", ip);
  }
  if (country) headers.set("cf-ipcountry", country);
  const out = new Request(url, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
    // A streamed body (the fetch standard asks for it; Workers don't need it)
    duplex: "half"
  } as RequestInit);
  if (country) countries.set(out, country);
  return { request: out };
}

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
