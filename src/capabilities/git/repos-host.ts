// A company's Git repos on the brand's site, laid out like a code host:
//
//   https://<site>/repo/<slug>                 the company's repos (anyone: the public ones)
//   /repo/<slug>/<repo>                        a repo page: its top folder, README, About,
//                                              how to clone it (/<repo>.git: 301 to it)
//   /repo/<slug>/<repo>/tree/<path>, /blob/<path>   a folder, a file
//   /repo/<slug>/<repo>/commits                the last commits
//   /repo/<slug>/<repo>/raw/<path>             302 to the raw host (below)
//   /repo/<slug>/files                         all of the company's files, for its team
//                                              alone: a repo without Git (files-repo.ts)
//   /repo/<slug>/<repo>(.git)/info/refs?service=git-upload-pack,
//   POST /repo/<slug>/<repo>(.git)/git-upload-pack   the read-only clone proxy for
//                                              PUBLIC repos (git clone https://<site>/repo/<slug>/<repo>.git)
//   /repo/-/sign-in?r=<page>                   sign in with Google, back to the page
//   /repo/-/highlight.js?v=<hash>              the code view's colours (pages/repos-host.ts)
//   /repo/-/mermaid-<version>.min.js,          Mermaid (static/mermaid/, the ASSETS binding) and
//   /repo/-/diagrams.js?v=<hash>               what draws ```mermaid blocks with it, on pages that have one
//   POST /api/repo/<slug>/<repo>/(public|clone-link|share-link|revoke-links|delete)
//                                              the team's actions on a repo page
//
// <site> is a brand's site (openpolsia.com, firmkit.ai: hosts.ts), each with
// its own dashboard session. Links we hand out are on the company's brand's
// site, or, in an MCP answer, on the site the agent connected to
// (repos.ts repoPageUrl). "-" is no slug (slugs.ts), so /repo/-/ is ours.
//
// Who sees what. The viewer is the dashboard session (Better Auth, its
// host-only cookie on the site) and their role in the company now
// (members.ts roleOf, on every request):
// - anyone: the public repos;
// - anyone in the company (owner, admin, member): the private ones too, and
//   Clone, a read-only clone command for themselves (repoCloneLink is a
//   member's tool);
// - admins and the owner: also the settings (Public, Revoke all links,
//   Delete) and Share a read-only link for a customer (members.ts: deleting
//   repos and deciding what leaves the company are an admin's). Public is
//   also the agent's setRepoPublic (repos.ts; an admin's tool there too).
// Each action is in the company's activity (audit.ts) with who did it, as
// the agent's calls are (mcp.ts).
// A private repo answers exactly like a repo that doesn't exist (404), on
// its pages, its raw files and to Git, unless the viewer is in the company.
// The actions are JSON POSTs under /api/, so worker.ts isCrossSiteWrite
// refuses them from anywhere but the site itself (as the dashboard's), and
// they are checked here again (isSameOrigin, the JSON content type); the
// session cookie is SameSite=Lax.
//
// Repo content is untrusted (anyone in the company, the AI, or an import
// from any URL writes it): the pages escape it and render Markdown without
// HTML (pages/repos-host.ts, repo-markdown.ts) under a nonce CSP, and the
// site never serves the files themselves. Those come from the raw host,
// https://<slug>-repos.openpolsia.com/<repo>/raw/<path> (rawFileResponse:
// never active content either), the way a code host serves raw files from a
// domain of its own: a file there can't share the dashboard's origin, and a
// file someone reports (malware, phishing) can't get the site itself
// flagged. A private repo's files there need a raw token in the URL (signed
// with BETTER_AUTH_SECRET for this purpose, for one company, repo and user,
// 15 to 20 minutes), which the pages put in the links they show to someone
// in the company; that user must still be in it.
//
// The old repos host, <slug>-repos.openpolsia.com, before the pages moved
// to the site: its pages 301 to the site, its clone address keeps working
// (the same proxy, no redirect: remotes of existing clones keep fetching),
// and it serves the raw files.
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
import { atLeast, roleOf, type Role } from "../../platform/members";
import { recordAudit, type SignIn } from "../../platform/audit";
import { b64url, fromB64url, sha256 } from "../../platform/encode";
import { ALL_BRANDS, brandOf, brandOfHost, faviconResponse } from "../../platform/brand";
import { LOCAL_SITES_DOMAIN, PLATFORM_DOMAIN } from "../../platform/hosts";
import { isValidSlug } from "../../platform/slugs";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { reposListPageHTML, repoTreePageHTML, repoBlobPageHTML, repoCommitsPageHTML, reposMessagePageHTML, highlightAsset, mermaidRunAsset, HIGHLIGHT_PATH, MERMAID_ASSET, MERMAID_PATH, MERMAID_RUN_PATH, type ReposPageCtx } from "./pages/repos-host";
import { SVG_IMAGE_MAX, SVG_IMAGE_PARAM, encodePath, hasMermaid, inlineFile, isRasterImage, isSvg } from "./pages/repo-markdown";
import { FILES_REPO, REPO_PATH, type HostBlobPage, type HostCommit, type HostRedirect, type HostRepo, type HostRepoPage } from "./repos";
import { renamedTo } from "../../platform/slug-hold";
import { companyDo } from "../../platform/company-region";

// ---------- Host names and paths ----------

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

/** The raw host's origin (the old repos host): https://<slug>-repos.openpolsia.com. */
export function reposOrigin(slug: string, protocol = "https", baseDomain = PLATFORM_DOMAIN): string {
  return `${protocol}://${slug}-repos.${baseDomain}`;
}

/** wrangler dev: localhost and *.localhost */
const isLocalUrl = (url: URL) => url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.hostname === "127.0.0.1";

/** The raw host seen from a page on `url` (its local twin in wrangler dev). */
function rawOriginFor(slug: string, url: URL): string {
  return isLocalUrl(url) ? `${url.protocol}//${slug}-repos.${LOCAL_SITES_DOMAIN}${url.port ? ":" + url.port : ""}` : reposOrigin(slug);
}

const SEG = "[A-Za-z0-9._~%!$&()*+,;=:@-]+";
const REPO_NAME = "[a-z0-9][a-z0-9._-]{0,40}";

/** A path on the old repos host: only "/", "/<repo>", "/<repo>/commits"
 *  and "/<repo>/(tree|blob)/<path>" with percent-encoded segments (no "//",
 *  no scheme, no "\", nothing odd); else "/". */
export function safeReturnPath(r: string | null | undefined): string {
  const p = String(r || "/");
  const re = new RegExp(`^/(?:${REPO_NAME}(?:/commits|/(?:tree|blob)/${SEG}(?:/${SEG})*)?)?$`);
  return p.length <= 1024 && re.test(p) ? p : "/";
}

/** A page to come back to after signing in: /repo/<slug>, /repo/<slug>/<repo>,
 *  its /commits or /(tree|blob)/<path>; anything else is /dashboard. */
export function safeRepoPath(r: string | null | undefined): string {
  const p = String(r || "");
  const re = new RegExp(`^${REPO_PATH}/[a-z0-9]+(?:-[a-z0-9]+)*(?:/${REPO_NAME}(?:/commits|/(?:tree|blob)/${SEG}(?:/${SEG})*)?)?$`);
  return p.length <= 1024 && re.test(p) ? p : "/dashboard";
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

// ---------- Raw files (the raw host only) ----------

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

/** A file from /<repo>/raw/<path> on the raw host. Nothing here is ever
 *  active content: raster images keep their image type; every other text
 *  file (HTML, SVG and JavaScript included) is text/plain; anything else is
 *  a download. SVG is text, not an image: as image/svg+xml a browser runs
 *  its scripts when the file is opened directly, and the sandbox CSP below
 *  is a second line, not the only one. The one exception, `svgImage`: the
 *  address an <img> of the pages uses (?as=image, SVG_IMAGE_PARAM) gets an
 *  SVG of at most SVG_IMAGE_MAX bytes as image/svg+xml, under a CSP that
 *  sandboxes it and allows nothing but its own inline styles: in an <img>
 *  it runs no script and loads nothing; opened directly, the sandbox stops
 *  its scripts. Always: nosniff, a sandbox CSP that allows nothing, never
 *  framed. Loadable from other sites (CORP
 *  cross-origin): the site's pages show images from here.
 *  Audio and video (INLINE_TYPES) keep their type, inline, for the file
 *  page's player (and the browser's own when opened directly: media-src
 *  'self'). A PDF is inline too, in the file page's frame: framed only
 *  by the brands' sites (`frameAncestors`), and without the sandbox, which
 *  stops Chrome's PDF viewer (default-src 'none' stays).
 *  The body is passed on as it comes (streamed); `text`: whether the file
 *  looks like text (worked out from its first bytes, see looksText).
 *  `part`: the file's size and the range the body holds (206). */
export function rawFileResponse(
  path: string,
  body: Uint8Array | ReadableStream | null,
  text: boolean,
  opts: { size?: number; range?: { start: number; end: number }; frameAncestors?: string[]; svgImage?: boolean } = {}
): Response {
  const name = path.split("/").pop() || "file";
  const ext = (name.match(/\.([A-Za-z0-9]+)$/)?.[1] || "").toLowerCase();
  const inline = inlineFile(name);
  // An SVG as a picture: only asked for so, text, its whole size known and small enough
  const svgImage = !!opts.svgImage && isSvg(name) && text && !opts.range && opts.size !== undefined && opts.size <= SVG_IMAGE_MAX;
  let type = svgImage ? "image/svg+xml" : RAW_IMAGE_TYPES[ext] || inline?.type;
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
  const headers: Record<string, string> = { ...RAW_HEADERS, "Content-Type": type, "Content-Disposition": `${disposition}; filename="${ascii}"; filename*=UTF-8''${utf8}` };
  if (inline?.kind === "pdf" && opts.frameAncestors?.length) {
    delete headers["X-Frame-Options"];
    headers["Content-Security-Policy"] = `default-src 'none'; frame-ancestors ${opts.frameAncestors.join(" ")}`;
  }
  // Audio or video opened directly: the browser's player page loads the
  // file itself, which a plain sandbox (an opaque origin) and media-src
  // 'none' stop; still no scripts
  if (inline && inline.kind !== "pdf") headers["Content-Security-Policy"] = "sandbox allow-same-origin; default-src 'none'; media-src 'self'";
  if (svgImage) headers["Content-Security-Policy"] = SVG_IMAGE_CSP;
  const r = opts.range;
  if (opts.size !== undefined) headers["Accept-Ranges"] = "bytes";
  if (r && opts.size !== undefined) {
    headers["Content-Range"] = `bytes ${r.start}-${r.end}/${opts.size}`;
    headers["Content-Length"] = String(r.end - r.start + 1);
  }
  return new Response(body as Uint8Array<ArrayBuffer> | ReadableStream | null, { status: r && opts.size !== undefined ? 206 : 200, headers });
}

/** An SVG served as an image (rawFileResponse svgImage): its own inline
 *  styles and nothing else; sandboxed (no script, an opaque origin) when
 *  opened directly */
export const SVG_IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** Headers of every /raw/ answer, errors included. */
const RAW_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cross-Origin-Resource-Policy": "cross-origin"
};

/** A /raw/ error: plain text, the same headers. A private repo's file and
 *  a missing one get the same "Not found". */
export function rawError(status: number, text: string): Response {
  return new Response(text + "\n", { status, headers: { ...RAW_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
}

/** Daily limits of /raw/ for visitors (the company's people have none): per
 *  IP (hashed, IPv6 by /64), then per company. Pages show images through
 *  it, so a page view can be a few requests. */
export const RAW_LIMITS = { perIpPerDay: 2000, perCompanyPerDay: 20000 } as const;

// ---------- Raw tokens (a private repo's files on the raw host) ----------

const enc = new TextEncoder();
const dec = new TextDecoder();

export const RAW_PURPOSE = "openpolsia-repos-raw-v1";
/** A raw token works at least this long... */
export const RAW_TOKEN_MS = 15 * 60_000;
/** ...its expiry rounded up to this, so a page's links stay the same a while */
const RAW_TOKEN_STEP_MS = 5 * 60_000;

export interface RawClaims {
  /** company id */
  c: string;
  /** repo name */
  r: string;
  /** user id */
  u: string;
  /** expiry, ms */
  exp: number;
  /** The files repo (files-repo.ts): the one path it opens; a pasted link
   *  opens no other file */
  p?: string;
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

export async function signRawToken(secret: string, claims: RawClaims): Promise<string> {
  if (!secret) throw new Error("no signing secret");
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, RAW_PURPOSE), enc.encode(RAW_PURPOSE + "|" + body)));
  return body + "." + b64url(sig);
}

/** The claims of a raw token signed with this secret and not expired, else null. */
export async function verifyRawToken(secret: string, token: string | null | undefined): Promise<RawClaims | null> {
  if (!secret || typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    // crypto.subtle.verify compares in constant time
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret, RAW_PURPOSE), fromB64url(parts[1]), enc.encode(RAW_PURPOSE + "|" + parts[0])))) return null;
    const c = JSON.parse(dec.decode(fromB64url(parts[0])));
    if (!c || typeof c.c !== "string" || typeof c.r !== "string" || typeof c.u !== "string" || typeof c.exp !== "number") return null;
    return c.exp > Date.now() ? (c as RawClaims) : null;
  } catch {
    return null;
  }
}

/** A raw token for this user and repo, valid 15 to 20 minutes; for the
 *  files repo, for one path. */
async function rawTokenFor(env: Env, companyId: string, repo: string, userId: string, path?: string): Promise<string> {
  const exp = Math.ceil((Date.now() + RAW_TOKEN_MS) / RAW_TOKEN_STEP_MS) * RAW_TOKEN_STEP_MS;
  return signRawToken(env.BETTER_AUTH_SECRET, { c: companyId, r: repo, u: userId, exp, ...(repo === FILES_REPO && path ? { p: path } : {}) });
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

/** Which Git request this is, or null when it isn't one (a page). The path
 *  is the part after the company: /<repo>/info/refs and so on. */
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

// ---------- Shared by the site and the old host ----------

/** Our scripts on the site (the highlighter's are its own, the same) */
const SCRIPT_HEADERS = (immutable: boolean): Record<string, string> => ({
  "Content-Type": "text/javascript;charset=utf-8",
  "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin"
});

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store"
};

/** A page. `imgSrc`: where its images may come from (the raw host);
 *  `inline`: a file page's PDF frame or player, from there too. */
function html(status: number, body: string, nonce?: string, imgSrc?: string, inline?: { kind: "pdf" | "audio" | "video"; src: string }): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/html;charset=utf-8", "Content-Security-Policy": repoPageCsp(body, nonce, imgSrc, inline), ...SECURITY_HEADERS } });
}

/** A page's CSP: scripts only with this response's nonce (Mermaid and the
 *  highlighter too: from the site, with it); images from the site and the
 *  raw host, and on a page with a diagram (hasMermaid) from blob: as well,
 *  the drawn diagrams (public/repo-mermaid.js.txt: an SVG as an <img>,
 *  made by the page's own script; nothing else makes blob: addresses). */
export function repoPageCsp(body: string, nonce?: string, imgSrc?: string, inline?: { kind: "pdf" | "audio" | "video"; src: string }): string {
  return [
    "default-src 'none'",
    nonce ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src 'self'${imgSrc ? " " + imgSrc : ""}${nonce && hasMermaid(body) ? " blob:" : ""}`,
    ...(inline ? [`${inline.kind === "pdf" ? "frame-src" : "media-src"} ${inline.src}`] : []),
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'"
  ].join("; ");
}

interface HostCompany {
  id: string;
  slug: string;
  name: string;
  user_id: string;
  brand: string | null;
}

async function companyBySlug(env: Env, slug: string): Promise<HostCompany | null> {
  return isValidSlug(slug) ? env.DB.prepare(`SELECT id, slug, name, user_id, brand FROM "company" WHERE slug = ?`).bind(slug).first<HostCompany>() : null;
}

/** The company's slug now, for a slug it had before (updateCompany, within
 *  the year it is held for it, slug-hold.ts; or migration 0037's "_" to
 *  "-"), else null. */
async function renamedSlug(env: Env, slug: string): Promise<string | null> {
  return renamedTo(env.DB, slug).catch(() => null);
}

/** The company DO's /repos-host/* routes (repos.ts handleRepoHostRoute).
 *  `member`: may see private repos and do what the worker allowed. */
function companyDO(env: Env, company: Pick<HostCompany, "id" | "slug">) {
  const stub = companyDo(env, company.id);
  return (path: string, member: boolean, body?: unknown) =>
    stub.fetch(
      new Request("https://do/repos-host/" + path, {
        method: body === undefined ? "GET" : "POST",
        // Built from scratch: nothing the visitor sent reaches the DO
        headers: {
          "x-company-id": company.id,
          "x-company-slug": company.slug,
          "x-repos-owner": member ? "1" : "0",
          ...(body === undefined ? {} : { "Content-Type": "application/json" })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    );
}

/** A Git request for this company: the proxy, with its limits. */
function serveGit(request: Request, env: Env, company: HostCompany, git: GitRoute): Promise<Response> {
  const callDO = companyDO(env, company);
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

/** A state-changing request from the page's own origin (not from another
 *  subdomain, which is same-site for SameSite cookies). */
export function isSameOrigin(request: Request, url: URL): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !!origin && origin === url.origin;
}

const REPO_SEGMENT = /^\/([a-z0-9][a-z0-9._-]{0,40})(\/?)$/;
/** /<repo>/tree/<path>, /<repo>/blob/<path>, /<repo>/raw/<path>, /<repo>/commits */
const REPO_SUBPAGE = /^\/([a-z0-9][a-z0-9._-]{0,40})\/(tree|blob|raw|commits)(?:\/(.*))?$/;

// ---------- The old repos host: raw files, Git, and redirects to the site ----------

/** The brand's site a company's pages are on (https://firmkit.ai), or the
 *  local server in wrangler dev. */
function siteOrigin(company: HostCompany, host: ReposHost, url: URL): string {
  return host.local ? `${url.protocol}//localhost${url.port ? ":" + url.port : ""}` : `https://${brandOf(company.brand).siteDomain}`;
}

/** Everything on <slug>-repos.openpolsia.com. */
export async function handleReposHost(request: Request, env: Env, host: ReposHost): Promise<Response> {
  const url = new URL(request.url);
  const p = url.pathname;
  if (p === "/favicon.svg" || p === "/favicon.ico") return faviconResponse();
  const company = await companyBySlug(env, host.slug);
  if (!company) {
    // A company's old slug (clone URLs given to customers): 301 to the
    // repos host under its slug now, path and query kept (Git follows it)
    const moved = await renamedSlug(env, host.slug);
    if (moved) {
      const origin = host.local ? `${url.protocol}//${moved}-repos.${LOCAL_SITES_DOMAIN}${url.port ? ":" + url.port : ""}` : reposOrigin(moved);
      return new Response(null, { status: 301, headers: { Location: origin + p + url.search, "Cache-Control": "public, max-age=3600" } });
    }
    if (gitRoute(request.method, p, url.searchParams)) return gitText(404, "Repository not found.");
    if (REPO_SUBPAGE.exec(p)?.[2] === "raw") return rawError(404, "Not found.");
    return html(404, reposMessagePageHTML("Not found", "There is nothing at this address."));
  }

  // --- Git: the clone address of before stays (no redirect) ---
  const git = gitRoute(request.method, p, url.searchParams);
  if (git) return serveGit(request, env, company, git);

  // --- Raw files: plain-text errors with the same headers; visitors have daily limits ---
  const sub = p.match(REPO_SUBPAGE);
  if (sub && sub[2] === "raw") {
    if (request.method !== "GET" && request.method !== "HEAD") return rawError(405, "Method not allowed.");
    const name = sub[1];
    const path = repoUrlPath(sub[3]);
    // A private repo's file: a raw token from its page, for this company
    // and repo, of someone still in the company
    const claims = await verifyRawToken(env.BETTER_AUTH_SECRET, url.searchParams.get("t"));
    // (the files repo's token: for exactly this path)
    const member = !!claims && claims.c === company.id && claims.r === name && (name !== FILES_REPO || (!!path && claims.p === path)) && !!(await roleOf(env.DB, company.id, claims.u));
    // Counted before anything is looked up, so a private file and a missing one answer alike
    if (!member) {
      const ok =
        (await reserveDailyLimit(env.DB, await ipLimitKey(request.headers.get("cf-connecting-ip"), "repo_raw_ip"), RAW_LIMITS.perIpPerDay)) &&
        (await reserveDailyLimit(env.DB, `repo_raw:${company.id}`, RAW_LIMITS.perCompanyPerDay));
      if (!ok) return rawError(429, "Today's limit for files is reached. Try again tomorrow, or clone the repository.");
    }
    if (!path) return rawError(404, "Not found.");
    // One range of bytes (players seek, iPhones ask for nothing else): the DO reads only it
    const range = request.method === "GET" ? (request.headers.get("range") || "").slice(0, 100) : "";
    const res = await companyDO(env, company)(`raw?name=${encodeURIComponent(name)}&path=${encodeURIComponent(path)}${range ? `&range=${encodeURIComponent(range)}` : ""}`, member);
    const size = Number(res.headers.get("x-raw-size"));
    const known = res.headers.has("x-raw-size") && Number.isSafeInteger(size) && size >= 0;
    // An SVG for an <img> (?as=image): too large is no picture, not the
    // text. Only for an image (the browser says so; an old one says
    // nothing): opened as a page or in a frame it stays text/plain
    const dest = request.headers.get("sec-fetch-dest");
    const svgImage = url.searchParams.get("as") === "image" && isSvg(path) && (!dest || dest === "image");
    if (res.ok && svgImage && (!known || size > SVG_IMAGE_MAX)) {
      await res.body?.cancel().catch(() => {});
      return rawError(413, "This picture is too large to show. Use the Raw link to get the file.");
    }
    if (res.ok) {
      const part = /^(\d+)-(\d+)$/.exec(res.headers.get("x-raw-range") || "");
      return rawFileResponse(path, res.body, res.headers.get("x-raw-text") === "1", {
        svgImage,
        ...(known ? { size } : {}),
        ...(known && part ? { range: { start: Number(part[1]), end: Number(part[2]) } } : {}),
        frameAncestors: host.local ? [`${url.protocol}//localhost${url.port ? ":" + url.port : ""}`] : ALL_BRANDS.map((b) => `https://${b.siteDomain}`)
      });
    }
    await res.body?.cancel().catch(() => {});
    if (res.status === 416 && known) return new Response(null, { status: 416, headers: { ...RAW_HEADERS, "Content-Range": `bytes */${size}` } });
    if (res.status === 413) return rawError(413, "This file is too large to download here. Clone the repository to get it.");
    if (res.status === 503) return rawError(503, "This file can't be read right now. Please try again in a moment.");
    return rawError(404, "Not found.");
  }

  // --- Pages: on the site now (the old sign-in link goes to the page it was for) ---
  if (request.method !== "GET" && request.method !== "HEAD") return html(405, reposMessagePageHTML("Not allowed", "This page can only be read."));
  const site = siteOrigin(company, host, url);
  const to = (path: string, search = "") => `${site}${REPO_PATH}/${company.slug}${path === "/" ? "" : path}${search}`;
  if (p === "/_/login") return Response.redirect(to(safeReturnPath(url.searchParams.get("r"))), 302);
  if (p === "/" || REPO_SEGMENT.test(p) || sub) {
    return new Response(null, { status: 301, headers: { Location: to(p, url.search), "Cache-Control": "public, max-age=3600" } });
  }
  return html(404, reposMessagePageHTML("Not found", "There is nothing at this address."));
}

// ---------- The site: /repo/... and /api/repo/... ----------

export interface RepoViewer {
  userId: string;
  email: string;
}

export interface RepoSiteDeps {
  /** The signed-in user (the dashboard session), or null */
  viewer: () => Promise<RepoViewer | null>;
  /** Sign in (Google, Microsoft or an emailed link), then back to this path (sign-in.ts signInRedirect) */
  signIn: (returnPath: string) => Promise<Response | null>;
}

export const REPO_SIGN_IN_PATH = `${REPO_PATH}/-/sign-in`;
const ACTIONS = ["public", "clone-link", "share-link", "revoke-links", "delete"] as const;
type Action = (typeof ACTIONS)[number];
/** The least role per action (see the top of this file) */
const ACTION_ROLE: Record<Action, Role> = { "clone-link": "member", "share-link": "admin", public: "admin", "revoke-links": "admin", delete: "admin" };

/** The company's documents and stored files (company_documents, file_total), or null */
async function fileCount(env: Env, companyId: string): Promise<number | null> {
  try {
    const r = await env.DB.prepare(`SELECT COALESCE((SELECT n FROM company_documents WHERE company_id = ?1), 0) + COALESCE((SELECT files FROM file_total WHERE company_id = ?1), 0) AS n`)
      .bind(companyId)
      .first<{ n: number }>();
    return r ? Number(r.n) : null;
  } catch {
    return null;
  }
}

/** The repo pages, their actions and the clone proxy on a brand's site;
 *  null when the path isn't one of them. */
export async function handleRepoSite(request: Request, env: Env, url: URL, deps: RepoSiteDeps): Promise<Response | null> {
  const p = url.pathname;

  // The old repos host's sign-in step (links in old pages, browser history)
  if (p === "/repos-login") {
    const slug = String(url.searchParams.get("slug") || "");
    if (!isValidSlug(slug)) return Response.redirect(url.origin + "/dashboard", 302);
    const r = safeReturnPath(url.searchParams.get("r"));
    return Response.redirect(`${url.origin}${REPO_PATH}/${slug}${r === "/" ? "" : r}`, 302);
  }

  // The highlighter for code files: static, the same for everyone; cached
  // for good under its hash, briefly under another (a page from before)
  if (p === HIGHLIGHT_PATH && (request.method === "GET" || request.method === "HEAD")) {
    const hl = highlightAsset();
    return new Response(request.method === "HEAD" ? null : hl.body, {
      headers: {
        "Content-Type": "text/javascript;charset=utf-8",
        "Cache-Control": url.searchParams.get("v") === hl.version ? "public, max-age=31536000, immutable" : "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin"
      }
    });
  }

  // Mermaid, for pages with a diagram: a static asset (static/mermaid/), the
  // version in its name, so cached for good; the page checks its integrity
  if (p === MERMAID_PATH && (request.method === "GET" || request.method === "HEAD")) {
    const res = env.ASSETS ? await env.ASSETS.fetch(new Request(new URL(MERMAID_ASSET, url.origin))) : null;
    if (!res || !res.ok) {
      await res?.body?.cancel().catch(() => {});
      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
    }
    if (request.method === "HEAD") await res.body?.cancel().catch(() => {});
    return new Response(request.method === "HEAD" ? null : res.body, { headers: SCRIPT_HEADERS(true) });
  }
  // What draws the diagrams: like the highlighter
  if (p === MERMAID_RUN_PATH && (request.method === "GET" || request.method === "HEAD")) {
    const run = mermaidRunAsset();
    return new Response(request.method === "HEAD" ? null : run.body, { headers: SCRIPT_HEADERS(url.searchParams.get("v") === run.version) });
  }

  if (p === REPO_SIGN_IN_PATH) {
    const r = safeRepoPath(url.searchParams.get("r"));
    if (await deps.viewer()) return Response.redirect(url.origin + r, 302);
    return (await deps.signIn(r)) || Response.redirect(url.origin + r, 302);
  }

  const api = p.match(/^\/api\/repo\/([^/]+)\/([^/]+)\/([a-z-]+)$/);
  if (api) return repoAction(request, env, url, deps, api[1], api[2], api[3]);

  const m = p.match(/^\/repo(?:\/([^/]*)(\/.*)?)?$/);
  if (!m) return null;
  const slug = m[1] || "";
  const rest = m[2] || "";
  const company = await companyBySlug(env, slug);
  if (!company) {
    const moved = slug ? await renamedSlug(env, slug) : null;
    if (moved) return new Response(null, { status: 301, headers: { Location: `${url.origin}${REPO_PATH}/${moved}${rest}${url.search}`, "Cache-Control": "public, max-age=3600" } });
    if (gitRoute(request.method, rest || "/", url.searchParams)) return gitText(404, "Repository not found.");
    return html(404, reposMessagePageHTML("Not found", "There is nothing at this address."));
  }
  const base = `${REPO_PATH}/${company.slug}`;

  // --- Git ---
  const git = gitRoute(request.method, rest || "/", url.searchParams);
  if (git) return serveGit(request, env, company, git);

  if (request.method !== "GET" && request.method !== "HEAD") return html(405, reposMessagePageHTML("Not allowed", "This page can only be read."));
  if (rest === "/") return Response.redirect(url.origin + base, 301);

  // Who looks: anyone in the company sees its private repos too
  const viewer = await deps.viewer();
  const role = viewer ? await roleOf(env.DB, company.id, viewer.userId) : null;
  const member = !!role;
  const callDO = companyDO(env, company);
  const rawOrigin = rawOriginFor(company.slug, url);
  const brand = brandOfHost(url.hostname);
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const ctx = (repo?: string, rawQuery = ""): ReposPageCtx => ({
    companyName: company.name,
    slug: company.slug,
    base,
    cloneBase: url.origin + base,
    raw: { origin: rawOrigin, query: rawQuery },
    api: repo ? `/api/repo/${company.slug}/${encodeURIComponent(repo)}` : "",
    member,
    admin: atLeast(role, "admin"),
    email: viewer?.email || "",
    site: { name: brand.name, host: brand.siteDomain },
    nonce,
    path: p
  });
  // A private repo's raw links carry a raw token (members only)
  const rawQuery = async (repo: HostRepo) => (member && viewer && !repo.public ? `?t=${encodeURIComponent(await rawTokenFor(env, company.id, repo.name, viewer.userId))}` : "");
  // The files repo's raw links and images go through the site's /raw/ (below):
  // a token per file, made only for someone signed in to the company
  const pageCtx = async (repo: HostRepo) => (repo.virtual ? { ...ctx(repo.name), api: "", raw: { origin: url.origin + base, query: "" } } : ctx(repo.name, await rawQuery(repo)));

  // --- The list ---
  if (!rest) {
    const res = await callDO("list", member);
    const repos = res.ok ? (((await res.json()) as { repos?: HostRepo[] }).repos || []) : [];
    // The team's row for all files: its count as the dashboard keeps it (overview.ts FILES)
    const files = member ? { count: await fileCount(env, company.id) } : undefined;
    return html(200, reposListPageHTML(ctx(), repos, files), nonce);
  }

  const seg = rest.match(REPO_SEGMENT);
  const sub = seg ? null : rest.match(REPO_SUBPAGE);
  const name = seg ? seg[1] : sub ? sub[1] : "";
  const kind = seg ? "tree" : sub ? sub[2] : "";
  // Private repos (and paths that aren't there) answer the 404 below, like a missing repo
  const path = sub && kind !== "commits" ? repoUrlPath(sub[3]) : sub && sub[3] ? null : "";
  const origin = url.origin + base;
  if (seg && seg[2]) return Response.redirect(origin + "/" + seg[1], 301);
  if (kind === "tree" && sub && path === "") return Response.redirect(origin + "/" + name, 301);

  // --- Raw files: never from the site; the raw host decides (private = missing there too) ---
  if (kind === "raw") {
    if (!path) return html(404, reposMessagePageHTML("Not found", "There is no repository at this address."));
    const t = member && viewer ? `?t=${encodeURIComponent(await rawTokenFor(env, company.id, name, viewer.userId, path))}` : "";
    // An SVG's <img> (?as=image) stays one on the raw host
    const img = url.searchParams.get("as") === "image" && isSvg(path) ? `${t ? "&" : "?"}${SVG_IMAGE_PARAM}` : "";
    return new Response(null, { status: 302, headers: { Location: `${rawOrigin}/${name}/raw/${encodePath(path)}${t}${img}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }

  if (name && path !== null && !(kind !== "tree" && kind !== "commits" && !path)) {
    const q = `name=${encodeURIComponent(name)}&path=${encodeURIComponent(path)}`;
    // The canonical address: the repo's own name (not <repo>.git), the right kind
    const to = (k: string, repo: string) => (!path ? `${origin}/${repo}` : `${origin}/${repo}/${k}/${encodePath(path)}`);
    // Known only to someone who may see the repo, and a file can become a
    // folder: never cached (a shared cache would tell a visitor it exists)
    const busy = () => html(503, reposMessagePageHTML("Please try again", "This repository can't be read right now. Please try again in a moment."));
    const moved = (location: string) => new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
    if (kind === "tree") {
      const res = await callDO("repo?" + q, member);
      if (res.status === 503) return busy();
      if (res.ok) {
        const page = (await res.json()) as HostRepoPage | HostRedirect;
        if ("redirect" in page) return moved(to(page.redirect, page.repo));
        if (page.repo.name !== name) return moved(to("tree", page.repo.name));
        return html(200, repoTreePageHTML(await pageCtx(page.repo), page), nonce, rawOrigin);
      }
    } else if (kind === "blob") {
      // Images, PDFs, audio and video are shown from the raw host; other files come with their content
      const inline = inlineFile(path);
      const res = await callDO(`blob?${q}&content=${isRasterImage(path) || inline ? "0" : "1"}`, member);
      if (res.status === 503) return busy();
      if (res.ok) {
        const page = (await res.json()) as HostBlobPage | HostRedirect;
        if ("redirect" in page) return moved(to(page.redirect, page.repo));
        if (page.repo.name !== name) return moved(to("blob", page.repo.name));
        // The files repo's frame or player: straight from the raw host with
        // this file's token (no hop through the site per range request);
        // only the team gets here (the DO answers 404 to anyone else)
        const embed = inline && page.repo.virtual && member && viewer ? `${rawOrigin}/${FILES_REPO}/raw/${encodePath(path)}?t=${encodeURIComponent(await rawTokenFor(env, company.id, FILES_REPO, viewer.userId, path))}` : undefined;
        const body = repoBlobPageHTML(await pageCtx(page.repo), page, { plain: url.searchParams.get("plain") === "1", embed });
        return html(200, body, nonce, rawOrigin, inline ? { kind: inline.kind, src: rawOrigin } : undefined);
      }
    } else if (kind === "commits") {
      const res = await callDO("commits?" + q, member);
      if (res.ok) {
        const data = (await res.json()) as { repo: HostRepo; commits: HostCommit[] | null; commitsMore: boolean };
        if (data.repo.name !== name) return moved(`${origin}/${data.repo.name}/commits`);
        return html(200, repoCommitsPageHTML(ctx(data.repo.name), data), nonce);
      }
    }
  }
  const signIn = viewer ? undefined : { href: `${REPO_SIGN_IN_PATH}?r=${encodeURIComponent(safeRepoPath(p))}`, label: "In this company? Sign in" };
  return html(404, reposMessagePageHTML("Not found", "There is no repository at this address.", signIn));
}

/** The page's Public switch for the repo of all documents, its name typed,
 *  by an admin or the owner's yes in the chat (confirm-in-chat.ts). */
export async function makeRepoPublic(env: Env, company: Pick<HostCompany, "id" | "slug">, repo: string, who: RepoViewer & { signedIn: SignIn }): Promise<{ ok: boolean; error?: string }> {
  if (!atLeast(await roleOf(env.DB, company.id, who.userId), ACTION_ROLE.public)) return { ok: false, error: "Only the company's admins and owner can do this." };
  const res = await companyDO(env, company)("action/public", true, { name: repo, public: true, confirmName: repo });
  await recordAudit(env.DB, { companyId: company.id, kind: "user", actorId: who.userId, label: who.email || null, via: "chat", signedIn: who.signedIn, action: "repo.public", detail: JSON.stringify({ repo, public: true }), ok: res.ok });
  return res.ok ? { ok: true } : { ok: false, error: String(((await res.json().catch(() => null)) as { error?: string } | null)?.error || "Something went wrong.") };
}

/** POST /api/repo/<slug>/<repo>/<action>: JSON, from the site's own page,
 *  by someone in the company with the action's role. */
async function repoAction(request: Request, env: Env, url: URL, deps: RepoSiteDeps, slug: string, repo: string, action: string): Promise<Response> {
  const j = (status: number, data: unknown) => Response.json(data, { status, headers: SECURITY_HEADERS });
  if (!(ACTIONS as readonly string[]).includes(action) || !new RegExp(`^${REPO_NAME}$`).test(repo)) return j(404, { error: "Not found" });
  if (request.method !== "POST") return j(405, { error: "Method not allowed" });
  if (!isSameOrigin(request, url) || !(request.headers.get("content-type") || "").startsWith("application/json")) {
    return j(403, { error: "Cross-site request blocked" });
  }
  const viewer = await deps.viewer();
  if (!viewer) return j(401, { error: "Sign in first." });
  const company = await companyBySlug(env, slug);
  const role = company ? await roleOf(env.DB, company.id, viewer.userId) : null;
  // Not in the company: as if the company and the repo weren't there
  if (!company || !role) return j(404, { error: "Repo not found." });
  const need = ACTION_ROLE[action as Action];
  if (!atLeast(role, need)) return j(403, { error: `Only the company's ${need === "admin" ? "admins and owner" : "team"} can do this.` });
  const b = (await request.json<{ public?: unknown; confirmName?: unknown }>().catch(() => ({}))) as { public?: unknown; confirmName?: unknown };
  const res = await companyDO(env, company)(`action/${action}`, true, {
    name: repo,
    ...(action === "public" ? { public: b.public, confirmName: b.confirmName } : action === "delete" ? { confirmName: b.confirmName } : {})
  });
  // The company's activity: who did it, on the page (never a link's token)
  await recordAudit(env.DB, {
    companyId: company.id,
    kind: "user",
    actorId: viewer.userId,
    label: viewer.email || null,
    via: "page",
    signedIn: "website",
    action: `repo.${action}`,
    detail: JSON.stringify({ repo, ...(action === "public" ? { public: b.public === true } : {}) }),
    ok: res.ok
  });
  return j(res.status, await res.json().catch(() => ({ error: "Something went wrong." })));
}
