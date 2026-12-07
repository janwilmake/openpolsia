// The repos host of a company: https://<slug>-repos.openpolsia.com
// (<slug>-repos.localhost.localhost in wrangler dev).
//
//   /                 the company's repos (anyone: the public ones; the owner: all)
//   /<repo>           a repo page: its top folder, README, About, how to clone
//                     it (/<repo>.git is the same page)
//   /<repo>/tree/<path>, /<repo>/blob/<path>   a folder, a file
//   /<repo>/raw/<path>   the file itself, never as active content (rawFileResponse)
//   /<repo>/commits   the last commits
//   /<repo>/info/refs?service=git-upload-pack, POST /<repo>/git-upload-pack
//                     the read-only clone proxy for PUBLIC repos (below)
//   /_/login, /_/auth, POST /_/logout   owner sign-in (below)
//   POST /_/api/<repo>/(public|clone-link|share-link|revoke-links|delete)   owner actions
//
// A private repo answers exactly like a repo that doesn't exist (404), on
// its page and to Git, unless the visitor is the signed-in owner.
//
// The repos host stays on openpolsia.com (hosts.ts): its pages are
// OpenPolsia's own (repo content is shown as text, never run), and it
// carries the owner's cookie, so it is kept away from openpolsia.app, where
// company websites and apps run AI-written code (cross-site from here).
//
// Owner sign-in. The dashboard's session cookie (Better Auth) belongs to
// openpolsia.com only (host-only, no Domain attribute), and it should stay
// that way: the other repos hosts are subdomains too. So the repos host has
// its own cookie, made by a handoff:
// /_/login sends the founder to openpolsia.com/repos-login, which checks the
// dashboard session and that this user owns the company, and redirects back
// to /_/auth with a token signed with BETTER_AUTH_SECRET (HMAC, its own
// purpose), valid 60 seconds and single-use (its nonce is taken in the
// company's DO). /_/auth sets __Host-op_repos, an HttpOnly, Secure,
// SameSite=Lax cookie for this host only, signed the same way, which names
// the company, the user and the dashboard session: every request checks
// that the session still exists in D1 and the user still owns the company,
// so signing out of the dashboard ends it too (at most 7 days). Owner
// actions are POSTs that must come from this host itself (Sec-Fetch-Site or
// Origin), because the other subdomains are same-site for the cookie.
//
// The clone proxy: only GET info/refs?service=git-upload-pack and POST
// git-upload-pack, for a public repo with commits; push (receive-pack), the
// dumb protocol and anything else are refused. The company's DO hands out
// the repo's Artifacts remote and a read token it keeps in memory
// (repos.ts, gitReadCredentials); the token goes upstream as a header and
// never into a response. Bodies are streamed with size limits and the
// upstream call has a time limit. Daily limits (D1, caps.ts), checked in
// this order: per visitor IP (IPv6 by /64, stored as a hash) for every Git
// request, then per company for every Git request, then platform-wide for
// the git-upload-pack POSTs only (the requests that send packs).

import type { Env } from "../../platform/types";
import { roleOf } from "../../platform/members";
import { b64url, fromB64url, sha256 } from "../../platform/encode";
import { googleSignInRedirect, type createAuth } from "../../platform/auth";
import { faviconResponse } from "../../platform/brand";
import { LOCAL_SITES_DOMAIN, PLATFORM_DOMAIN } from "../../platform/hosts";
import { isValidSlug } from "../../platform/slugs";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { reposListPageHTML, repoTreePageHTML, repoBlobPageHTML, repoCommitsPageHTML, reposMessagePageHTML, type ReposPageCtx } from "./pages/repos-host";
import { encodePath, isRasterImage } from "./pages/repo-markdown";
import type { HostBlobPage, HostCommit, HostRedirect, HostRepo, HostRepoPage } from "./repos";

type Auth = ReturnType<typeof createAuth>;

// ---------- Host names ----------

export interface ReposHost {
  slug: string;
  /** wrangler dev (<slug>-repos.localhost.localhost) */
  local: boolean;
}

/** <slug>-repos.openpolsia.com (PLATFORM_DOMAIN, not the sites domain):
 *  the last "-repos" is cut off and the rest must be a valid slug (slugs.ts;
 *  a slug may have single hyphens, so "my-shop-repos" is "my-shop"'s). On
 *  openpolsia.com no company host exists, so nothing else can match. In
 *  wrangler dev, where sites are on localhost.localhost too, this is
 *  checked first: a company whose slug ends in "-repos" has no local site.
 *  <slug>-repos.localhost.localhost only with `local` (wrangler dev:
 *  LOCAL_DEV, see wrangler.json). */
export function parseReposHost(hostname: string, local = false): ReposHost | null {
  const h = String(hostname || "").toLowerCase();
  for (const [domain, isLocal] of [[PLATFORM_DOMAIN, false], [LOCAL_SITES_DOMAIN, true]] as const) {
    const m = h.endsWith("-repos." + domain) ? h.slice(0, -("-repos." + domain).length) : null;
    // A slug as it is now, or one from before migration 0037 ("_", no
    // "-"): that one only gets the redirect to its new name (handleReposHost)
    if (m && (isValidSlug(m) || /^[a-z0-9_]{1,30}$/.test(m))) return isLocal && !local ? null : { slug: m, local: isLocal };
  }
  return null;
}

/** The repos host's origin, from the scheme and base domain the dashboard
 *  uses (https + openpolsia.com, or http + localhost.localhost:8787). */
export function reposOrigin(slug: string, protocol = "https", baseDomain = PLATFORM_DOMAIN): string {
  return `${protocol}://${slug}-repos.${baseDomain}`;
}

/** A path on the repos host to come back to after signing in: only "/",
 *  "/<repo>", "/<repo>/commits" and "/<repo>/(tree|blob)/<path>" with
 *  percent-encoded segments (no "//", no scheme, no "\", nothing odd). */
export function safeReturnPath(r: string | null | undefined): string {
  const p = String(r || "/");
  const seg = "[A-Za-z0-9._~%!$&()*+,;=:@-]+";
  const re = new RegExp(`^/(?:[a-z0-9][a-z0-9._-]{0,40}(?:/commits|/(?:tree|blob)/${seg}(?:/${seg})*)?)?$`);
  return p.length <= 1024 && re.test(p) ? p : "/";
}

/** The file path of a /<repo>/(tree|blob|raw)/<path> URL: each segment
 *  percent-decoded; "", ".", "..", ".git", a "/" inside a segment (%2F) or
 *  control characters make it invalid (null). "" is the top folder. */
export function repoUrlPath(rest: string | undefined): string | null {
  if (!rest) return "";
  const out: string[] = [];
  for (const raw of rest.replace(/\/$/, "").split("/")) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!seg || seg === "." || seg === ".." || seg.toLowerCase() === ".git" || seg.includes("/") || /[\0-\x1f\x7f]/.test(seg)) return null;
    out.push(seg);
  }
  const path = out.join("/");
  return path.length <= 1024 ? path : null;
}

const RAW_IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon"
};

/** A file from /<repo>/raw/<path>. This host carries the owner's cookie, so
 *  nothing here is ever active content: raster images keep their image
 *  type; every other text file (HTML, SVG and JavaScript included) is
 *  text/plain; anything else is a download. SVG is text, not an image: as
 *  image/svg+xml a browser runs its scripts when the file is opened
 *  directly, and the sandbox CSP below is a second line, not the only one.
 *  Always: nosniff, a sandbox CSP that allows nothing, same-origin only.
 *  The body is passed on as it comes (streamed); `text`: whether the file
 *  looks like text (worked out from its first bytes, see looksText). */
export function rawFileResponse(path: string, body: Uint8Array | ReadableStream | null, text: boolean): Response {
  const name = path.split("/").pop() || "file";
  const ext = (name.match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
  let type = RAW_IMAGE_TYPES[ext];
  let disposition = "inline";
  if (!type) {
    if (text) type = "text/plain; charset=utf-8";
    else {
      type = "application/octet-stream";
      disposition = "attachment";
    }
  }
  const ascii = name.replace(/[^\x20-\x7e]|["\\;]/g, "_");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return new Response(body as Uint8Array<ArrayBuffer> | ReadableStream | null, {
    status: 200,
    headers: { ...RAW_HEADERS, "Content-Type": type, "Content-Disposition": `${disposition}; filename="${ascii}"; filename*=UTF-8''${utf8}` }
  });
}

/** Headers of every /raw/ answer, errors included. */
const RAW_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cross-Origin-Resource-Policy": "same-origin"
};

/** A /raw/ error: plain text, the same headers. A private repo's file and
 *  a missing one get the same "Not found". */
export function rawError(status: number, text: string): Response {
  return new Response(text + "\n", { status, headers: { ...RAW_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
}

/** Daily limits of /raw/ for visitors (the owner has none): per IP (hashed,
 *  IPv6 by /64), then per company. Pages show images through it, so a page
 *  view can be a few requests. */
export const RAW_LIMITS = { perIpPerDay: 2000, perCompanyPerDay: 20000 } as const;

// ---------- Signed tokens (handoff and owner cookie) ----------

const enc = new TextEncoder();
const dec = new TextDecoder();

export const HANDOFF_PURPOSE = "openpolsia-repos-handoff-v1";
export const OWNER_PURPOSE = "openpolsia-repos-owner-v1";
export const HANDOFF_MS = 60_000;
export const OWNER_COOKIE = "__Host-op_repos";
export const OWNER_COOKIE_MAX_MS = 7 * 24 * 3600 * 1000;

export interface OwnerClaims {
  /** company id */
  c: string;
  /** user id */
  u: string;
  /** dashboard (Better Auth) session id */
  s: string;
  /** expiry, ms */
  exp: number;
  /** handoff only: single-use nonce */
  n?: string;
}

/** An HMAC key of its own per purpose, derived (HKDF) from BETTER_AUTH_SECRET. */
async function hmacKey(secret: string, purpose: string) {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("openpolsia-repos-host"), info: enc.encode(purpose) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"]
  );
}

export async function signToken(secret: string, purpose: string, claims: OwnerClaims): Promise<string> {
  if (!secret) throw new Error("no signing secret");
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, purpose), enc.encode(purpose + "|" + body)));
  return body + "." + b64url(sig);
}

/** The claims of a token signed for this purpose and not expired, else null. */
export async function verifyToken(secret: string, purpose: string, token: string | null | undefined): Promise<OwnerClaims | null> {
  if (!secret || typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    // crypto.subtle.verify compares in constant time
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret, purpose), fromB64url(parts[1]), enc.encode(purpose + "|" + parts[0])))) return null;
    const c = JSON.parse(dec.decode(fromB64url(parts[0])));
    if (!c || typeof c.c !== "string" || typeof c.u !== "string" || typeof c.s !== "string" || typeof c.exp !== "number") return null;
    return c.exp > Date.now() ? (c as OwnerClaims) : null;
  } catch {
    return null;
  }
}

function cookieValue(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** Better Auth stores dates as ISO text or as numbers (s or ms). */
function timeMs(v: unknown): number {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  const s = String(v ?? "");
  if (/^\d+$/.test(s)) return timeMs(Number(s));
  return Date.parse(s) || 0;
}

/** When the dashboard session ends (ms), or null when it is gone or isn't this user's. */
async function sessionEnd(env: Env, sessionId: string, userId: string): Promise<number | null> {
  const row = await env.DB.prepare(`SELECT "userId" AS u, "expiresAt" AS e FROM "session" WHERE id = ?`)
    .bind(sessionId)
    .first<{ u: string; e: unknown }>()
    .catch(() => null);
  if (!row || row.u !== userId) return null;
  const end = timeMs(row.e);
  return end > Date.now() ? end : null;
}

interface HostCompany {
  id: string;
  slug: string;
  name: string;
  user_id: string;
}

/** True when the request carries a valid owner cookie for this company:
 *  its user still in the company (any role: members.ts). */
async function isOwner(request: Request, env: Env, company: HostCompany): Promise<boolean> {
  const claims = await verifyToken(env.BETTER_AUTH_SECRET, OWNER_PURPOSE, cookieValue(request, OWNER_COOKIE));
  if (!claims || claims.c !== company.id || !claims.u || !(await roleOf(env.DB, company.id, String(claims.u)))) return false;
  return !!(await sessionEnd(env, claims.s, claims.u));
}

/** A state-changing request from this host's own pages (not from another
 *  subdomain, which is same-site for SameSite cookies). */
export function isSameOrigin(request: Request, url: URL): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !!origin && origin === url.origin;
}

function mainOrigin(env: Env, host: ReposHost, url: URL): string {
  if (host.local) return `${url.protocol}//localhost${url.port ? ":" + url.port : ""}`;
  try {
    const u = new URL(env.BETTER_AUTH_URL);
    if (u.hostname === "openpolsia.com" || u.hostname === "www.openpolsia.com") return u.origin;
  } catch {}
  return "https://openpolsia.com";
}

// ---------- Main host: /repos-login (the handoff's first half) ----------

/** GET /repos-login?slug=<slug>&r=<path> on openpolsia.com: the signed-in
 *  owner goes on to their repos host with a short-lived handoff token. */
export async function handleReposLogin(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  if (url.pathname !== "/repos-login") return null;
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return (await googleSignInRedirect(auth, request, url.pathname + url.search)) || Response.redirect(url.origin, 302);
  }
  const slug = String(url.searchParams.get("slug") || "");
  const company = isValidSlug(slug)
    ? await env.DB.prepare(`SELECT id, slug FROM "company" WHERE slug = ?`).bind(slug).first<{ id: string; slug: string }>()
    : null;
  // Anyone in the company (members.ts)
  if (company && !(await roleOf(env.DB, company.id, session.user.id))) return html(404, reposMessagePageHTML("Not found", "None of your companies has this address."));
  if (!company) return html(404, reposMessagePageHTML("Not found", "None of your companies has this address."));
  const local = url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.hostname === "127.0.0.1";
  const origin = local ? `${url.protocol}//${company.slug}-repos.localhost.localhost${url.port ? ":" + url.port : ""}` : reposOrigin(company.slug);
  const token = await signToken(env.BETTER_AUTH_SECRET, HANDOFF_PURPOSE, {
    c: company.id,
    u: session.user.id,
    s: session.session.id,
    exp: Date.now() + HANDOFF_MS,
    n: b64url(crypto.getRandomValues(new Uint8Array(18)))
  });
  const to = `${origin}/_/auth?t=${encodeURIComponent(token)}&r=${encodeURIComponent(safeReturnPath(url.searchParams.get("r")))}`;
  return new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

// ---------- The read-only clone proxy ----------

export const GIT_PROXY_LIMITS = {
  /** A fetch negotiation (wants and haves) */
  requestBytes: 4 * 1024 * 1024,
  /** A whole pack (a commit is at most 16 MB, see repos.ts; history adds up) */
  responseBytes: 256 * 1024 * 1024,
  /** The upstream call, its body included */
  timeoutMs: 180_000,
  /** Proxied Git requests per visitor IP per UTC day, all companies (a clone is 2 or 3) */
  requestsPerIpPerDay: 300,
  /** Proxied Git requests per company per UTC day */
  requestsPerCompanyPerDay: 3000
} as const;

const UPLOAD_PACK_REQUEST = "application/x-git-upload-pack-request";
const ADVERTISEMENT = "application/x-git-upload-pack-advertisement";
const UPLOAD_PACK_RESULT = "application/x-git-upload-pack-result";

export type GitRoute = { kind: "refs" | "upload-pack"; repo: string } | { kind: "refused"; status: number; message: string };

const READ_ONLY = "This address is read-only: pushing is not possible.";

/** Which Git request this is, or null when it isn't one (a page). */
export function gitRoute(method: string, pathname: string, search: URLSearchParams): GitRoute | null {
  const service = search.get("service");
  const m = pathname.match(/^\/([^/]+)\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects\/.*|info\/.*)$/);
  if (!m) {
    if (service === null) return null;
    return { kind: "refused", status: service === "git-receive-pack" ? 403 : 404, message: service === "git-receive-pack" ? READ_ONLY : "Repository not found." };
  }
  const [, repo, what] = m;
  if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(repo)) return { kind: "refused", status: 404, message: "Repository not found." };
  if (what === "git-receive-pack" || service === "git-receive-pack") return { kind: "refused", status: 403, message: READ_ONLY };
  if (what === "info/refs") {
    if (method !== "GET") return { kind: "refused", status: 405, message: "Method not allowed." };
    if (service === "git-upload-pack") return { kind: "refs", repo };
    return { kind: "refused", status: 403, message: "Only Git's smart HTTP protocol is supported (git clone, git fetch)." };
  }
  if (what === "git-upload-pack") {
    return method === "POST" ? { kind: "upload-pack", repo } : { kind: "refused", status: 405, message: "Method not allowed." };
  }
  // HEAD, objects/..., info/packs: the dumb protocol
  return { kind: "refused", status: 404, message: "Not found." };
}

function gitText(status: number, message: string): Response {
  return new Response(message + "\n", { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

/** The visitor's address for the per-IP limit: IPv4 as is, IPv6 by its /64
 *  (one connection gets a whole /64), hashed so no address is stored. */
export async function ipLimitKey(ip: string | null, prefix = "repo_clone_ip"): Promise<string> {
  let k = String(ip || "unknown").trim().toLowerCase();
  if (k.includes(":")) {
    const [head, tail] = k.split("::");
    const h = head ? head.split(":") : [];
    const t = tail ? tail.split(":") : [];
    const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
    k = full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "") || "0").join(":") + "::/64";
  }
  return prefix + ":" + b64url((await sha256("openpolsia-repo-clone-ip|" + k)).subarray(0, 12));
}

/** A stream that fails once more than `max` bytes went through. */
export function byteLimit(max: number): TransformStream<Uint8Array, Uint8Array> {
  let n = 0;
  return new TransformStream({
    transform(chunk, c) {
      n += chunk.byteLength;
      if (n > max) c.error(new Error(`more than ${max} bytes`));
      else c.enqueue(chunk);
    }
  });
}

export interface GitProxyDeps {
  /** The public repo's upstream remote and read token; null: not public / not there */
  credentials: (refresh: boolean) => Promise<{ remote: string; token: string } | null>;
  /** Take a place of today's limits for this kind of request; false when they are used up */
  reserve: (kind: "refs" | "upload-pack") => Promise<boolean>;
  fetch: typeof fetch;
  limits?: Partial<typeof GIT_PROXY_LIMITS>;
}

/** Serve one allowed Git request from Artifacts (see the top of this file). */
export async function proxyGit(request: Request, route: GitRoute, deps: GitProxyDeps): Promise<Response> {
  if (route.kind === "refused") return gitText(route.status, route.message);
  const limits = { ...GIT_PROXY_LIMITS, ...(deps.limits || {}) };
  if (route.kind === "upload-pack") {
    if ((request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase() !== UPLOAD_PACK_REQUEST) return gitText(415, "Unsupported content type.");
    if (Number(request.headers.get("content-length") || 0) > limits.requestBytes) return gitText(413, "Request too large.");
    if (!request.body) return gitText(400, "Empty request.");
    const ce = (request.headers.get("content-encoding") || "").toLowerCase();
    if (ce && ce !== "gzip" && ce !== "identity") return gitText(415, "Unsupported content encoding.");
  }
  let cred = await deps.credentials(false);
  if (!cred) return gitText(404, "Repository not found.");
  if (!(await deps.reserve(route.kind))) return gitText(429, "Today's clone limit is reached. Try again tomorrow.");

  const call = (c: { remote: string; token: string }) => {
    const headers = new Headers({ Authorization: `Bearer ${c.token}`, "User-Agent": "git/openpolsia-proxy" });
    const proto = request.headers.get("git-protocol");
    if (proto && /^[A-Za-z0-9=:.,_-]{1,100}$/.test(proto)) headers.set("Git-Protocol", proto);
    const signal = AbortSignal.timeout(limits.timeoutMs);
    if (route.kind === "refs") {
      return deps.fetch(`${c.remote}/info/refs?service=git-upload-pack`, { headers, signal, redirect: "manual" });
    }
    headers.set("Content-Type", UPLOAD_PACK_REQUEST);
    headers.set("Accept", UPLOAD_PACK_RESULT);
    if ((request.headers.get("content-encoding") || "").toLowerCase() === "gzip") headers.set("Content-Encoding", "gzip");
    return deps.fetch(`${c.remote}/git-upload-pack`, {
      method: "POST",
      headers,
      body: request.body!.pipeThrough(byteLimit(limits.requestBytes)),
      signal,
      redirect: "manual"
    });
  };

  let res: Response;
  try {
    res = await call(cred);
    // The cached read token was revoked ("Revoke all links") or expired:
    // once more with a new one (a POST body can't be sent twice)
    if ((res.status === 401 || res.status === 403) && route.kind === "refs") {
      await res.body?.cancel().catch(() => {});
      cred = await deps.credentials(true);
      if (!cred) return gitText(404, "Repository not found.");
      res = await call(cred);
    }
  } catch {
    return gitText(502, "The Git server didn't answer. Please try again.");
  }
  const want = route.kind === "refs" ? ADVERTISEMENT : UPLOAD_PACK_RESULT;
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!res.ok || type !== want) {
    // Never pass the upstream's own text on
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) return gitText(404, "Repository not found.");
    if (res.status === 401 || res.status === 403) return gitText(503, "Please try again in a moment.");
    return gitText(502, "The Git server returned an error. Please try again.");
  }
  return new Response(res.body ? res.body.pipeThrough(byteLimit(limits.responseBytes)) : null, {
    status: 200,
    headers: { "Content-Type": want, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" }
  });
}

// ---------- The host ----------

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store"
};

function html(status: number, body: string, nonce?: string, extra: Record<string, string> = {}): Response {
  const csp = [
    "default-src 'none'",
    nonce ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'"
  ].join("; ");
  return new Response(body, { status, headers: { "Content-Type": "text/html;charset=utf-8", "Content-Security-Policy": csp, ...SECURITY_HEADERS, ...extra } });
}

const REPO_SEGMENT = /^\/([a-z0-9][a-z0-9._-]{0,40})(\/?)$/;
/** /<repo>/tree/<path>, /<repo>/blob/<path>, /<repo>/raw/<path>, /<repo>/commits */
const REPO_SUBPAGE = /^\/([a-z0-9][a-z0-9._-]{0,40})\/(tree|blob|raw|commits)(?:\/(.*))?$/;

/** Everything on <slug>-repos.openpolsia.com. */
export async function handleReposHost(request: Request, env: Env, host: ReposHost): Promise<Response> {
  const url = new URL(request.url);
  const p = url.pathname;
  if (p === "/favicon.svg" || p === "/favicon.ico") return faviconResponse();
  const company = isValidSlug(host.slug)
    ? await env.DB.prepare(`SELECT id, slug, name, user_id FROM "company" WHERE slug = ?`).bind(host.slug).first<HostCompany>()
    : null;
  if (!company) {
    // The one address kept from before the move to hyphenated slugs
    // (migration 0037): clone URLs given to customers. 301 to the company's
    // repos host under its slug now, path and query kept (Git follows it)
    let moved: { slug: string } | null = null;
    try {
      moved = await env.DB.prepare(`SELECT c.slug FROM slug_rename r JOIN "company" c ON c.id = r.company_id WHERE r.old_slug = ? AND r.renamed_at IS NOT NULL`)
        .bind(host.slug)
        .first<{ slug: string }>();
    } catch {
      // no slug_rename table (before migration 0037)
    }
    if (moved?.slug && moved.slug !== host.slug) {
      const origin = host.local ? `${url.protocol}//${moved.slug}-repos.${LOCAL_SITES_DOMAIN}${url.port ? ":" + url.port : ""}` : reposOrigin(moved.slug);
      return new Response(null, { status: 301, headers: { Location: origin + p + url.search, "Cache-Control": "public, max-age=3600" } });
    }
    if (gitRoute(request.method, p, url.searchParams)) return gitText(404, "Repository not found.");
    return html(404, reposMessagePageHTML("Not found", "There is nothing at this address."));
  }
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(company.id));
  const callDO = (path: string, owner: boolean, body?: unknown) =>
    stub.fetch(
      new Request("https://do/repos-host/" + path, {
        method: body === undefined ? "GET" : "POST",
        // Built from scratch: nothing the visitor sent reaches the DO
        headers: {
          "x-company-id": company.id,
          "x-company-slug": company.slug,
          "x-repos-owner": owner ? "1" : "0",
          ...(body === undefined ? {} : { "Content-Type": "application/json" })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    );

  // --- Git ---
  const git = gitRoute(request.method, p, url.searchParams);
  if (git) {
    const repo = git.kind === "refused" ? "" : git.repo;
    return proxyGit(request, git, {
      credentials: async (refresh) => {
        const r = await callDO("git-auth", false, { name: repo, refresh });
        if (!r.ok) return null;
        const j = (await r.json()) as { remote?: unknown; token?: unknown };
        return typeof j.remote === "string" && typeof j.token === "string" && /^https?:\/\//.test(j.remote) ? { remote: j.remote, token: j.token } : null;
      },
      // Per IP first (one client can't use up a company's or the platform's
      // day), then per company; the platform cap counts pack requests only
      reserve: async (kind) =>
        (await reserveDailyLimit(env.DB, await ipLimitKey(request.headers.get("cf-connecting-ip")), GIT_PROXY_LIMITS.requestsPerIpPerDay)) &&
        (await reserveDailyLimit(env.DB, `repo_clone:${company.id}`, GIT_PROXY_LIMITS.requestsPerCompanyPerDay)) &&
        (kind === "refs" || (await reserveDailyCap(env.DB, "repo_clone"))),
      fetch: (input, init) => fetch(input, init)
    });
  }

  const origin = url.origin;
  const main = mainOrigin(env, host, url);

  // --- Owner sign-in ---
  if (p === "/_/login") {
    const r = safeReturnPath(url.searchParams.get("r"));
    return Response.redirect(`${main}/repos-login?slug=${encodeURIComponent(company.slug)}&r=${encodeURIComponent(r)}`, 302);
  }
  if (p === "/_/auth") {
    const again = (text: string) =>
      html(403, reposMessagePageHTML("Sign in again", text, { href: `/_/login?r=${encodeURIComponent(safeReturnPath(url.searchParams.get("r")))}`, label: "Sign in" }));
    const claims = await verifyToken(env.BETTER_AUTH_SECRET, HANDOFF_PURPOSE, url.searchParams.get("t"));
    if (!claims || !claims.n || claims.c !== company.id || !claims.u || !(await roleOf(env.DB, company.id, String(claims.u)))) return again("This sign-in link is no longer valid.");
    const end = await sessionEnd(env, claims.s, claims.u);
    if (!end) return again("Your OpenPolsia session has ended.");
    const taken = await callDO("handoff", false, { nonce: claims.n, exp: claims.exp });
    if (!taken.ok || !((await taken.json()) as { ok?: boolean }).ok) return again("This sign-in link was already used.");
    const exp = Math.min(end, Date.now() + OWNER_COOKIE_MAX_MS);
    const cookie = await signToken(env.BETTER_AUTH_SECRET, OWNER_PURPOSE, { c: company.id, u: claims.u, s: claims.s, exp });
    return new Response(null, {
      status: 303,
      headers: {
        Location: safeReturnPath(url.searchParams.get("r")),
        "Set-Cookie": `${OWNER_COOKIE}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor((exp - Date.now()) / 1000)}`,
        ...SECURITY_HEADERS
      }
    });
  }
  if (p === "/_/logout") {
    if (request.method !== "POST" || !isSameOrigin(request, url)) return html(403, reposMessagePageHTML("Not allowed", "Sign out from the repos page."));
    return new Response(null, {
      status: 303,
      headers: { Location: "/", "Set-Cookie": `${OWNER_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`, ...SECURITY_HEADERS }
    });
  }

  const owner = await isOwner(request, env, company);

  // --- Owner actions (JSON, from this host's own page) ---
  const api = p.match(/^\/_\/api\/([a-z0-9][a-z0-9._-]{0,40})\/(public|clone-link|share-link|revoke-links|delete)$/);
  if (api) {
    const j = (status: number, data: unknown) => Response.json(data, { status, headers: SECURITY_HEADERS });
    if (request.method !== "POST") return j(405, { error: "Method not allowed" });
    if (!isSameOrigin(request, url) || !(request.headers.get("content-type") || "").startsWith("application/json")) {
      return j(403, { error: "Cross-site request blocked" });
    }
    if (!owner) return j(403, { error: "Sign in as the owner first." });
    const b = (await request.json<{ public?: unknown; confirmName?: unknown }>().catch(() => ({}))) as { public?: unknown; confirmName?: unknown };
    const res = await callDO(`action/${api[2]}`, true, {
      name: api[1],
      ...(api[2] === "public" ? { public: b.public, confirmName: b.confirmName } : api[2] === "delete" ? { confirmName: b.confirmName } : {})
    });
    return j(res.status, await res.json().catch(() => ({ error: "Something went wrong." })));
  }

  if (request.method !== "GET" && request.method !== "HEAD") return html(405, reposMessagePageHTML("Not allowed", "This page can only be read."));
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const ctx: ReposPageCtx = { companyName: company.name, slug: company.slug, base: origin, owner, nonce, path: p };

  // --- Pages ---
  if (p === "/") {
    const res = await callDO("list", owner);
    const repos = res.ok ? (((await res.json()) as { repos?: HostRepo[] }).repos || []) : [];
    return html(200, reposListPageHTML(ctx, repos), nonce);
  }
  const m = p.match(REPO_SEGMENT);
  const sub = m ? null : p.match(REPO_SUBPAGE);
  const name = m ? m[1] : sub ? sub[1] : "";
  const kind = m ? "tree" : sub ? sub[2] : "";
  // Private repos (and paths that aren't there) answer the 404 below, like a missing repo
  const path = sub && kind !== "commits" ? repoUrlPath(sub[3]) : sub && sub[3] ? null : "";
  if (m && m[2]) return Response.redirect(origin + "/" + m[1], 301);
  if (kind === "tree" && sub && path === "") return Response.redirect(origin + "/" + name, 301);

  // --- Raw files: plain-text errors with the same headers; visitors have daily limits ---
  if (kind === "raw") {
    // Counted before anything is looked up, so a private file and a missing one answer alike
    if (!owner) {
      const ok =
        (await reserveDailyLimit(env.DB, await ipLimitKey(request.headers.get("cf-connecting-ip"), "repo_raw_ip"), RAW_LIMITS.perIpPerDay)) &&
        (await reserveDailyLimit(env.DB, `repo_raw:${company.id}`, RAW_LIMITS.perCompanyPerDay));
      if (!ok) return rawError(429, "Today's limit for files is reached. Try again tomorrow, or clone the repository.");
    }
    if (!path) return rawError(404, "Not found.");
    const res = await callDO(`raw?name=${encodeURIComponent(name)}&path=${encodeURIComponent(path)}`, owner);
    if (res.ok) return rawFileResponse(path, res.body, res.headers.get("x-raw-text") === "1");
    await res.body?.cancel().catch(() => {});
    if (res.status === 413) return rawError(413, "This file is too large to download here. Clone the repository to get it.");
    if (res.status === 503) return rawError(503, "This file can't be read right now. Please try again in a moment.");
    return rawError(404, "Not found.");
  }
  if (name && path !== null && !(kind !== "tree" && kind !== "commits" && !path)) {
    const q = `name=${encodeURIComponent(name)}&path=${encodeURIComponent(path)}`;
    // The canonical address: the repo's own name (not <repo>.git), the right kind
    const to = (k: string, repo: string) => (!path ? `${origin}/${repo}` : `${origin}/${repo}/${k}/${encodePath(path)}`);
    if (kind === "tree") {
      const res = await callDO("repo?" + q, owner);
      if (res.ok) {
        const page = (await res.json()) as HostRepoPage | HostRedirect;
        if ("redirect" in page) return Response.redirect(to(page.redirect, page.repo), 301);
        if (page.repo.name !== name) return Response.redirect(to("tree", page.repo.name), 301);
        return html(200, repoTreePageHTML(ctx, page), nonce);
      }
    } else if (kind === "blob") {
      // Images are shown from /raw/; other files come with their content
      const res = await callDO(`blob?${q}&content=${isRasterImage(path) ? "0" : "1"}`, owner);
      if (res.ok) {
        const page = (await res.json()) as HostBlobPage | HostRedirect;
        if ("redirect" in page) return Response.redirect(to(page.redirect, page.repo), 301);
        if (page.repo.name !== name) return Response.redirect(to("blob", page.repo.name), 301);
        return html(200, repoBlobPageHTML(ctx, page, { plain: url.searchParams.get("plain") === "1" }), nonce);
      }
    } else if (kind === "commits") {
      const res = await callDO("commits?" + q, owner);
      if (res.ok) {
        const data = (await res.json()) as { repo: HostRepo; commits: HostCommit[] | null; commitsMore: boolean };
        if (data.repo.name !== name) return Response.redirect(`${origin}/${data.repo.name}/commits`, 301);
        return html(200, repoCommitsPageHTML(ctx, data), nonce);
      }
    }
  }
  return html(404, reposMessagePageHTML("Not found", "There is no repository at this address.", owner ? undefined : { href: `/_/login?r=${encodeURIComponent(safeReturnPath(p))}`, label: "Owner? Sign in" }));
}
