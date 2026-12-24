// How one request to an app is answered, the same wherever it runs:
//
// - at the edge (app-edge.ts): visitors of every app, straight from the
//   worker that received them (a class App answers from its own AppHost
//   Durable Object, app-host.ts);
// - in the company DO (apps.ts, CompanyApps.serve): testApp, the AI's own
//   curl and Stripe webhook deliveries (a class App on its AppHost too).
//
// Both build an AppRecord (what the company DO knows about one app
// environment: on or off, the preview token, the plan, the version and its
// file list, the sandbox id) and call serveRecord with their own way to read
// a file and to run the app's sandbox. So a test from the AI goes through
// the same code, the same wrapper and the same sandbox id as a visitor at
// the edge; only where the sandbox is loaded differs.
//
// This file must not import apps.ts (apps.ts imports it).

import { escapeHtml } from "../../platform/types";
import { b64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { isBase64Title, imageBytes, imageBytesResponse } from "../files/images";
import { FILE_CACHE, fileTag, notModified } from "./file-tag";
import { wasTextBefore } from "../files/image-types";
import { CACHES_MODULE, CACHE_BINDING, LOG_HEADER, EXC_HEADER, DB_BYTES_HEADER, USAGE_HEADER, SIGNUP_HEADER, OP_HEADER, TIMING_HEADER, isPrivateFile } from "./runtime-api";
import { parseLogHeader, decodeHeaderText, requestLogText, type AppLogLine } from "./app-logs";
import { seoFile, robotsResponse, sitemapResponse, llmsResponse, redirectResponse as redirectsResponse, type RedirectRule, type SeoContext } from "./app-seo";
import type { OpenConfig } from "./app-open-config";
import { FAVICON_SVG } from "../../platform/brand";
import type { AppFrontProps } from "./app-front";
import { payLifts } from "../../platform/paid-limits";
import { findAsset, inDir, notFoundAsset, isNavigation, workerFirst, type AssetsBinding, type AppAssetsProps, type AssetsSetting } from "./app-assets";
import type { BlockRule } from "./app-traffic";
import type { CompanyRegion } from "../../platform/company-region";

export type AppEnv = "preview" | "production";
export type Tier = "free" | "paid";

/** The main app: the company website, at <slug>.openpolsia.app. The name is
 *  reserved for it. */
export const MAIN_APP = "site";

/** Compatibility date of the app sandboxes (not of OpenPolsia itself). */
export const APP_COMPAT_DATE = "2026-11-01";

/** Per request to a worker app. The company's monthly budget (usage.ts) is
 *  what stops an app that costs too much; its CPU is charged as Cloudflare
 *  measured it (AppTail, app-tail.ts), and this limit bounds what one
 *  request can cost before that charge arrives. */
export const APP_LIMITS = { cpuMs: 1_000, subRequests: 1_000 } as const;

/** A worker app without a saved card (Jan, 16 Dec 2026: free companies may
 *  run small worker apps): its CPU per request, a tenth of the default.
 *  A landing page with its sign-up form needs a few ms (the file served,
 *  one INSERT); what is left over is worth nothing to anyone else, with no
 *  outgoing requests (AppGateway), one database of APP_OBJECT_LIMITS.free
 *  and APP_DAILY_REQUESTS.free. What else waits for the card:
 *  freeWorkerNeeds (apps.ts). */
export const APP_FREE_CPU_MS = 100;
/** ... and this many calls out of one stateless request (runLimits; the
 *  platform's doors: the list, env.AI, images; anything else is refused
 *  without a card): a loop in one request can't hammer them */
export const APP_FREE_SUB_REQUESTS = 20;
/** What an app without a saved card can't start by itself: work that runs
 *  with no visitor (alarms) or keeps running between requests (WebSockets),
 *  outside the free daily limit */
export const FREE_REFUSED = {
  alarms: "Alarms (setAlarm) need a saved card with a monthly top-up or auto-recharge: without one an app runs only when a visitor asks.",
  websockets: "WebSockets need a saved card with a monthly top-up or auto-recharge: without one an app answers requests one at a time."
} as const;
/** A WebSocket upgrade request */
export const isWebSocketRequest = (request: Request) => (request.headers.get("upgrade") || "").toLowerCase() === "websocket";

/** The most CPU per request an app's own "limits": {"cpu_ms"} (wrangler.json,
 *  app-config.ts) can ask for, for companies that have paid (paid-limits.ts),
 *  and how many runs may have more than the default at once (APP_CPU_RATE).
 *  The budget stop comes late: the CPU is known when the run ends (Cloudflare
 *  stops one late: up to 3.5 times a 1 s limit, measured), then 2 s in
 *  AppTail's buffer and 2 s to the edge's next record check. Until then the
 *  raised runs of one company cost $0.001 to $0.0035 a second per location,
 *  next to $0.01 to $0.035 for a full burst (APP_RATE) at the default. */
export const APP_CPU_MAX_MS = 5_000;

/** Runs with more than the default CPU limit, per company and Cloudflare
 *  location (the APP_CPU_RATE binding in wrangler.json: keep them the same).
 *  One above it runs with the default (runCpu). */
export const APP_CPU_RATE_LIMIT = { requests: 100, periodSeconds: 10 } as const;

/** An app version's CPU limit where it isn't APP_LIMITS.cpuMs: what it
 *  asked for and gets, or (cpuWaits) that it asked for more and the company
 *  hasn't paid yet. Part of the sandbox id, like the plan. */
export interface SandboxCpu {
  cpuMs?: number;
  cpuWaits?: true;
  /** This run has the default all the same: too many raised ones (runCpu) */
  cut?: true;
  /** The company has no saved card: APP_FREE_CPU_MS, whatever it asks */
  free?: true;
}
export const cpuPart = (c: SandboxCpu): SandboxCpu => ({ ...(c.cpuMs ? { cpuMs: c.cpuMs } : {}), ...(c.cpuWaits ? { cpuWaits: true as const } : {}), ...(c.free ? { free: true as const } : {}) });

/** The limits one run gets. Both the sandbox's code and getEntrypoint take
 *  them, and Cloudflare uses the lower of the two: always pass both. */
export const appLimits = (c?: SandboxCpu): { cpuMs: number; subRequests: number } => ({ ...APP_LIMITS, ...(c?.cpuMs && !c.cut ? { cpuMs: Math.min(c.cpuMs, APP_CPU_MAX_MS) } : {}) });
/** ... for one stateless request (getEntrypoint): without a saved card at
 *  most APP_FREE_SUB_REQUESTS calls out. Not in the code's own limits: a
 *  Durable Object facet built from the same code counts its subrequests
 *  over its whole life (app-host.ts spent), so there the daily counters
 *  hold instead (the list's calls, the AI cap, the requests a day). */
export const runLimits = (c?: SandboxCpu): { cpuMs: number; subRequests: number } => ({ ...appLimits(c), ...(c?.free ? { subRequests: APP_FREE_SUB_REQUESTS } : {}) });

/** The CPU limit of one run of a sandbox outside a Durable Object: its own,
 *  or the default past APP_CPU_RATE_LIMIT (also when the limiter doesn't
 *  answer). For getEntrypoint only, so it needs no other sandbox. Objects
 *  (class App, queues, alarms) don't ask: they are metered by time
 *  (usage.ts), as Cloudflare bills Durable Objects. */
export async function runCpu(env: { APP_CPU_RATE?: RateLimit }, key: string, c: SandboxCpu): Promise<SandboxCpu> {
  if (!c.cpuMs || c.cpuMs <= APP_LIMITS.cpuMs) return c;
  try {
    if ((await env.APP_CPU_RATE?.limit({ key }))?.success) return c;
  } catch {}
  return { ...c, cut: true };
}
type RateLimit = { limit(o: { key: string }): Promise<{ success: boolean }> };

/** Why Cloudflare stopped a run, in plain words for the app's log. */
export function stoppedText(why: "cpu" | "memory", c: SandboxCpu = {}): string {
  if (why === "memory") return "Stopped by the memory limit: the app used more than 128 MB. This limit can't be raised: read large files as a stream, a part at a time.";
  const { cpuMs } = appLimits(c);
  const what = `Stopped by the CPU limit: this run used more than ${cpuMs.toLocaleString("en-US")} ms of CPU time. `;
  if (c.cut) return what + `Its own limit is ${c.cpuMs!.toLocaleString("en-US")} ms, for at most ${APP_CPU_RATE_LIMIT.requests} runs in ${APP_CPU_RATE_LIMIT.periodSeconds} seconds: there were more.`;
  if (cpuMs >= APP_CPU_MAX_MS) return what + "That is the most an app can have: do less per request, or split the work (a queue).";
  if (c.free) return what + `That is the limit without a saved card: with one (a monthly top-up or auto-recharge) it is ${APP_LIMITS.cpuMs.toLocaleString("en-US")} ms.`;
  if (c.cpuWaits) return what + `wrangler.json's "limits" asks for more, which isn't on for this company yet.${payLifts()}`;
  return what + `"limits": {"cpu_ms": ${APP_CPU_MAX_MS}} in wrangler.json raises it (that is the most) with the next deploy.`;
}

/** An error Cloudflare stopped a run with, said in plain words (its own
 *  text and stack below it: where it was); any other error as it is. */
export function plainStop(e: unknown, c?: SandboxCpu): unknown {
  const own = String((e as Error)?.message || e);
  // (a sandbox that didn't start in time is a load that failed, not a run)
  const why = /startup/i.test(own) ? null : /exceeded (its )?CPU time limit/i.test(own) ? "cpu" : /exceeded (its )?memory limit/i.test(own) ? "memory" : null;
  if (!why) return e;
  const out = new Error(stoppedText(why, c));
  out.stack = `${out.message}\n${String((e as Error)?.stack || own)}`;
  return out;
}

/** Mail to an app (email/app-email.ts): the largest message (Cloudflare
 *  Email Routing's 25 MiB) and header block, how long the handler may run
 *  with its waitUntil work, and how much longer its answer is waited for.
 *  The webhook that brings the mail lives 30 s after its answer, so a run
 *  has to end well within that. atOnceBytes: the messages one app has in
 *  hand together (a sandbox has 128 MB for all its requests; one of unknown
 *  size counts as maxBytes); the next waits up to queueMs for room. */
export const APP_EMAIL = { maxBytes: 25 * 1024 * 1024, headBytes: 256 * 1024, runMs: 25_000, graceMs: 2_000, atOnceBytes: 50 * 1024 * 1024, queueMs: 5_000 } as const;

/** Per company per day (UTC), all apps together. App requests are counted
 *  in the company DO: at the edge in batches (a few seconds late, see
 *  app-edge.ts), on the DO path one by one. Outgoing fetches are counted in
 *  D1 (the gateway runs outside the DO). Paid companies have no daily cap:
 *  their monthly budget governs (usage.ts); bursts meet the per-company
 *  rate limit (APP_RATE). Free: a landing page with a few thousand visits a
 *  day; past it the website's pages are still served, from its files
 *  (codePaused), and the rest waits for midnight UTC. */
export const APP_DAILY_REQUESTS = { free: 5_000, paid: Number.POSITIVE_INFINITY } as const;

/** The per-company burst limit at the edge (the APP_RATE binding in
 *  wrangler.json: requests that run app code, per 10 seconds per company and
 *  Cloudflare location). */
export const APP_RATE_LIMIT = { requests: 5_000, periodSeconds: 10 } as const;

/** A request resolved to one app of one company (the worker decides this
 *  from the host name: subdomain, app host or custom domain). Every visit
 *  is served with one of these (AppEdge.serve in app-edge.ts). */
export interface AppTarget {
  companyId: string;
  slug: string;
  app: string;
  env: AppEnv;
  /** Preview through its secret host: the token to check */
  token?: string;
  /** How the host was resolved ("custom-domain" previews need no token) */
  via: "subdomain" | "app-host" | "custom-domain";
  /** An openpolsia.app address whose app environment has an active own
   *  domain, or x or www.x of an app environment whose main address is the
   *  other one: visitors are sent there (app-address.ts; a preview only
   *  with its token) */
  ownHost?: string;
  /** ownHost is this host's www twin (x and www.x): its redirect is never
   *  cached, as the main one of the two can flip */
  twin?: true;
  /** A live app's address for search engines (an origin): its own domain,
   *  else its host on the company's brand's apps domain. Answers on another
   *  address say so (Link rel="canonical", app-seo.ts) */
  canonical?: string;
  /** Not to be indexed: a preview (app-seo.ts) */
  noindex?: true;
  /** A preview of an agent trial's company not claimed yet (mcp-trial.ts):
   *  trialInterstitial first, every answer withTrialGuard */
  trial?: true;
  /** A hostname the app added for one of its own users
   *  (app-user-domains.ts): its DNS is that user's, so nobody signs in
   *  there (app-edge.ts usersDomainRequest, the broker refuses it) */
  usersDomain?: true;
  /** The company's region, from its row (host-lookup.ts factsRegion): null
   *  the default; missing: not known. Copies near visitors only with null
   *  (app-copies.ts nearOn) */
  region?: CompanyRegion | null;
}

/** The helper's sign-in cookies (app-runtime.ts AUTH_COOKIE and
 *  AUTH_STATE_COOKIE: the same in every runtime) */
export const APP_AUTH_COOKIES = ["__Host-op_session", "__Host-op_auth_state"];
/** The helper's sign-in routes (app-runtime.ts AUTH_PREFIX) */
export const APP_AUTH_PREFIX = "/auth";

export { USERS_DOMAIN_HEADER } from "./runtime-api";

/** An answer on an app's users' own domain without the helper's sign-in
 *  cookies (Set-Cookie of APP_AUTH_COOKIES): a session made there could be
 *  collected by whoever runs that domain's DNS and used on the app's own
 *  address. Other cookies stay; nothing changes when there is none. */
export function withoutAuthCookies(res: Response): Response {
  const all = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const named = (line: string) => APP_AUTH_COOKIES.includes(line.slice(0, Math.max(0, line.indexOf("="))).trim());
  if (!all.some(named)) return res;
  const headers = new Headers(res.headers);
  headers.delete("set-cookie");
  for (const line of all) if (!named(line)) headers.append("set-cookie", line);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers, ...((res as any).webSocket ? { webSocket: (res as any).webSocket } : {}) } as ResponseInit);
}

/** A visit on an app's users' own domain (AppTarget.usersDomain): the
 *  helper's sign-in routes refused (a Response), else the request without
 *  the sign-in cookies, so getUser sees nobody. Whoever runs that domain's
 *  DNS could point it elsewhere and read what the browser sends there: a
 *  session or a sign-in token must never be valid on it. At the edge, so
 *  it holds on every runtime. */
export function usersDomainRequest(request: Request): Request | Response {
  const path = new URL(request.url).pathname;
  if (path === APP_AUTH_PREFIX || path.startsWith(APP_AUTH_PREFIX + "/")) {
    return new Response("Sign-in happens on the app's own address, not on this domain.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  const raw = request.headers.get("cookie");
  if (!raw) return request;
  const kept = raw
    .split(";")
    .filter((part) => {
      const i = part.indexOf("=");
      return !APP_AUTH_COOKIES.includes((i < 0 ? part : part.slice(0, i)).trim());
    })
    .join(";")
    .trim();
  if (kept === raw.trim()) return request;
  const headers = new Headers(request.headers);
  if (kept) headers.set("cookie", kept);
  else headers.delete("cookie");
  return new Request(request, { headers });
}

/** An unclaimed agent trial's preview, on every answer: nothing loads from
 *  another site (images, styles, scripts, frames: 'self' and data: only),
 *  no fetch or WebSocket at all, no form posts anywhere, never framed, and
 *  the page is sandboxed (scripts run, but in an opaque origin: no forms,
 *  popups, top navigation of other windows, storage or cookies). Added as a
 *  policy of its own, so the page's own policy (header or meta) can only
 *  narrow it. What it can't stop: a script that navigates its own page to
 *  another site with what was typed in the address. That is what the
 *  interstitial (trialInterstitial) and the 7-day life are for. */
export const TRIAL_CSP = "default-src 'self' 'unsafe-inline' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'; sandbox allow-scripts";

/** The interstitial's own address on a preview host, and its cookie (one
 *  per preview host: the host holds the preview's secret token) */
export const TRIAL_CONTINUE_PATH = "/.trial-continue";
export const TRIAL_COOKIE = "op_trial_seen";
const TRIAL_COOKIE_MAX_AGE = 86400;

/** TRIAL_CSP (and no framing, no referrer) on an answer of an unclaimed
 *  agent trial's preview (AppTarget.trial). The body is left as it is; a
 *  WebSocket upgrade (101) keeps its webSocket (as adjustHeaders). */
export function withTrialGuard(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.append("Content-Security-Policy", TRIAL_CSP);
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  const ws = (res as any).webSocket;
  if (ws || res.status === 101) return new Response(null, { status: 101, headers, webSocket: ws } as ResponseInit);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** How long an interstitial's Continue button works */
export const TRIAL_NONCE_MS = 60 * 60_000;
const TRIAL_CONTINUE_BODY_MAX = 4000;

async function trialHmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))));
}

/** The interstitial's nonce for this preview host: the time it was made and
 *  an HMAC over host and time (TRIAL_NONCE_MS), so a Continue works only
 *  from a page we rendered for this host, recently. */
export async function trialNonce(secret: string, host: string, at = Date.now()): Promise<string> {
  return `${at}.${await trialHmac(secret, `trial-continue\n${host}\n${at}`)}`;
}
async function trialNonceOk(secret: string, host: string, nonce: string, now = Date.now()): Promise<boolean> {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(nonce);
  if (!m) return false;
  const age = now - Number(m[1]);
  return age >= 0 && age < TRIAL_NONCE_MS && timingSafeEqual(nonce, await trialNonce(secret, host, Number(m[1])));
}

/** Where Continue goes back to: a path on this host, checked after the URL
 *  is normalized (/.//x, /x/..//x, /%2e//x all become //x: refused), as an
 *  absolute address on this origin. Anything else: the host's root. */
export function trialBackTo(asked: string, url: URL): string {
  try {
    const u = new URL(asked, url.origin);
    if (asked.startsWith("/") && u.origin === url.origin && !u.pathname.startsWith("//") && u.pathname !== TRIAL_CONTINUE_PATH) return url.origin + u.pathname + u.search;
  } catch {}
  return url.origin + "/";
}

/** A page view of an unclaimed trial's preview that hasn't passed the
 *  interstitial on this host yet: the platform's own page (not the app's,
 *  which can't hide or restyle it) saying an AI agent made this draft and
 *  not to type passwords or payment details, with Continue. Continue is a
 *  POST from that page to TRIAL_CONTINUE_PATH, with its nonce for this
 *  host, sent by the browser as same-origin: only then the cookie is set
 *  and the visitor goes back to the page (trialBackTo). A GET there, a
 *  post from another site, a missing or old nonce: the interstitial again,
 *  no cookie. null: serve the app (the cookie is there, or it isn't a page
 *  view, such as an image). The interstitial is never under TRIAL_CSP's
 *  sandbox (it returns before the app is served), so its form works. */
export async function trialInterstitial(request: Request, brandName: string, secret: string): Promise<Response | null> {
  const url = new URL(request.url);
  const page = async (to: string) => {
    const brand = brandName.replace(/[<>&"']/g, "");
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Draft made by an AI agent</title>
<style>body{margin:0;font:16px/1.5 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;background:#fff;color:#111}main{max-width:480px;margin:0 auto;padding:48px 16px}h1{font-size:22px;margin:0 0 8px}.box{border:1px solid #f0c36d;background:#fff6e0;border-radius:8px;padding:10px 12px;margin:16px 0}button{font:inherit;padding:8px 16px;border:1px solid #111;border-radius:6px;background:#fff;color:#111;cursor:pointer}</style></head>
<body><main><h1>Draft made by an AI agent</h1><p>This page is a preview an AI agent built on a ${brand} trial. Nobody has checked it, and nobody has claimed it yet.</p>
<div class="box">Don't enter passwords, payment details or other personal information on it.</div>
<form method="post" action="${TRIAL_CONTINUE_PATH}"><input type="hidden" name="to" value="${esc(to)}"><input type="hidden" name="nonce" value="${esc(await trialNonce(secret, url.host))}"><button type="submit">Continue to the draft</button></form></main></body></html>`;
    return new Response(request.method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
      }
    });
  };
  if (url.pathname === TRIAL_CONTINUE_PATH) {
    if (request.method === "GET" || request.method === "HEAD") return page("/");
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
    // Only the interstitial's own form: same-origin by the browser's word
    // (when it says), a small form body, this host's recent nonce
    const site = request.headers.get("sec-fetch-site");
    if (site && site !== "same-origin") return page("/");
    if (Number(request.headers.get("content-length") || 0) > TRIAL_CONTINUE_BODY_MAX) return page("/");
    const body = (await request.text().catch(() => "")).slice(0, TRIAL_CONTINUE_BODY_MAX);
    const form = new URLSearchParams(body);
    const back = trialBackTo(form.get("to") || "/", url);
    if (!(await trialNonceOk(secret, url.host, form.get("nonce") || ""))) return page(new URL(back).pathname + new URL(back).search);
    return new Response(null, {
      status: 303,
      headers: { Location: back, "Cache-Control": "no-store", "Set-Cookie": `${TRIAL_COOKIE}=1; Path=/; Max-Age=${TRIAL_COOKIE_MAX_AGE}; Secure; HttpOnly; SameSite=Lax` }
    });
  }
  const cookies = request.headers.get("cookie") || "";
  if (cookies.split(/;\s*/).includes(`${TRIAL_COOKIE}=1`)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const dest = request.headers.get("sec-fetch-dest");
  const pageView = dest ? dest === "document" || dest === "iframe" : (request.headers.get("accept") || "").includes("text/html");
  if (!pageView) return null;
  return page(url.pathname + url.search);
}

// ---------- Runtime types not yet in @cloudflare/workers-types ----------

export interface AppLimits {
  cpuMs?: number;
  subRequests?: number;
}
export interface AppWorkerCode {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string | { js?: string; text?: string; json?: unknown }>;
  env?: Record<string, unknown>;
  globalOutbound?: Fetcher | null;
  limits?: AppLimits;
  /** Tail Workers: each invocation's trace (with its real cpuTime) */
  tails?: Fetcher[];
}
export interface AppWorker {
  getEntrypoint(name?: string | null, options?: { props?: unknown; limits?: AppLimits }): Fetcher;
  getDurableObjectClass(name: string): unknown;
}
export interface AppLoader {
  get(id: string, getCode: () => AppWorkerCode | Promise<AppWorkerCode>): AppWorker;
}

/** What a version asked for in openpolsia.json beyond strings: env.AI
 *  (app-ai.ts), env.BROWSER (app-browser.ts), env.MEET (meet.ts) and,
 *  with "auth": true, env.COMPANY (app-company.ts). */
export interface SandboxUses {
  ai?: boolean;
  browser?: boolean;
  meet?: boolean;
  company?: boolean;
}

/** A sandbox's code without its bindings: the modules and the env strings
 *  (secrets, payment keys), and which platform bindings it asked for. The
 *  caller adds env.FILES, those bindings and the fetch gateway from its own
 *  ctx.exports (sandboxBindings). */
export type SandboxCode = Pick<AppWorkerCode, "compatibilityDate" | "mainModule" | "modules"> & {
  /** Secrets and keys as strings, and the config's vars (any JSON value) */
  env: Record<string, unknown>;
  uses?: SandboxUses;
  /** The assets binding (env.ASSETS or its own name; app-assets.ts) */
  assets?: AssetsBinding;
};

/** ctx.exports of the worker or the company DO (enable_ctx_exports): the
 *  entrypoints a sandbox gets as bindings. */
export interface SandboxExports {
  AppGateway?: (opts: { props: { companyId: string; app: string; tier: Tier; env: AppEnv } }) => Fetcher;
  AppFiles?: (opts: { props: { companyId: string; app: string; env: AppEnv; tier: Tier } }) => Fetcher;
  AppObjects?: (opts: { props: ObjectsProps }) => Fetcher;
  /** env.AI and env.BROWSER (app-ai.ts, app-browser.ts) */
  AppAI?: (opts: { props: { companyId: string; app: string; env: AppEnv; tier: Tier } }) => Fetcher;
  AppBrowser?: (opts: { props: { companyId: string; app: string; env: AppEnv; tier: Tier } }) => Fetcher;
  /** env.MEET (meet.ts) */
  AppMeet?: (opts: { props: { companyId: string; app: string; env: AppEnv; tier: Tier } }) => Fetcher;
  /** env.COMPANY (app-company.ts) */
  AppCompany?: (opts: { props: { companyId: string; app: string; env: AppEnv; tier: Tier } }) => Fetcher;
  /** The tail of stateless sandboxes: their real CPU (app-tail.ts) */
  AppTail?: (opts: { props: { companyId: string; app: string; env: AppEnv } & SandboxCpu }) => Fetcher;
  /** The app's caches (app-cache.ts) */
  AppCache?: (opts: { props: { companyId: string; app: string; env: AppEnv } }) => Fetcher;
  /** The cache in front of an app (app-front.ts) */
  AppFront?: (opts: { props: AppFrontProps }) => Fetcher;
  /** The assets binding (app-assets.ts) */
  AppAssets?: (opts: { props: AppAssetsProps }) => Fetcher;
}

// ---------- Durable Objects of apps (AppHost, app-host.ts) ----------

/** Per object (one AppHost each, with its own SQLite database): over `soft`
 *  nothing that grows the database works (requests other than GET and HEAD
 *  get a 507, crons and alarms pause, writes from any handler throw; data
 *  can still be deleted, also with a script); over `hard` no request
 *  reaches it. `objects`: objects per company besides each app's App
 *  "main" (free: none; paid: what the company DO can keep a row of each
 *  for, see objectStats and sweepObjects in apps.ts). `total`: all the company's objects together (by
 *  their last size reports): past it, only deleting works and no new
 *  objects are made. Cloudflare's own limit for one Durable Object is
 *  10 GB; each AppHost holds exactly one facet. Paid companies have no
 *  total: their storage is billed per MB-day from the wallet (usage.ts;
 *  Jan, 9 Dec 2026), and the budget's stop stops their apps' writes. */
export const APP_OBJECT_LIMITS = {
  free: { soft: 10 * 1024 * 1024, hard: 12 * 1024 * 1024, objects: 0, total: 10 * 1024 * 1024 },
  paid: { soft: 9.5 * 1024 * 1024 * 1024, hard: 10 * 1024 * 1024 * 1024, objects: 250_000, total: Number.POSITIVE_INFINITY }
} as const;

/** The object visitors' requests go to: class App, name "main". */
export const MAIN_CLASS = "App";
export const MAIN_OBJECT = "main";

/** An object name: letters, digits, "-", "_" and ".", 1-64; a queue's
 *  shard adds "#" and its number (app-runtime.ts QUEUE_STORE_JS: "jobs#3"). */
export function validObjectName(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(#[1-9][0-9]{0,2})?$/.test(name);
}

/** A class name a module can export. */
export function validClassName(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name);
}

/** Where one app environment's objects live (an AppHost is named
 *  `${companyId}:${key}:${env}:${class}:${name}`). `key` is the app's
 *  storage key (its name, or the facet_key of an app renamed long ago);
 *  `incarnation` changes when an app is deleted and made again, so a new
 *  app never sees an old one's data. */
export interface HostRef {
  companyId: string;
  app: string;
  key: string;
  env: AppEnv;
  incarnation: string;
  /** The company's region (company-region.ts): "eu", its objects in the EU
   *  jurisdiction of APP_HOST; missing: the default. The company's object
   *  says it (its own id's jurisdiction). */
  region?: CompanyRegion;
}

export function hostName(h: Pick<HostRef, "companyId" | "key" | "env">, cls: string, name: string): string {
  return `${h.companyId}:${h.key}:${h.env}:${cls}:${name}`;
}

/** What a caller tells an AppHost with each request (header HOST_SPEC_HEADER
 *  or the op RPC): which object it is, which sandbox to run and the plan.
 *  Only OpenPolsia's code holds the APP_HOST binding. */
export interface HostSpec extends HostRef, SandboxCpu {
  cls: string;
  name: string;
  versionId: string;
  loaderId: string;
  /** RecordVersion.copy */
  copy?: string;
  tier: Tier;
  /** The Durable Object classes the version exports (env.OBJECTS) */
  classes: string[];
  /** The names its config gives its KV namespaces and D1 databases, by class
   *  (missing in a record from before: none known) */
  stores?: Record<string, string[]>;
  /** Log lines are captured by the AppHost (requests and calls through
   *  env.OBJECTS, whose caller is the app itself); otherwise the caller
   *  captures them */
  capture?: boolean;
  /** Internal operations (scripts, crons, queries): never shed */
  internal?: boolean;
  /** "full": the company's objects are over their total (only deleting
   *  works); the AppHost adds "ro" for objects that are read-only */
  mode?: "" | "full";
  /** The caller's record says the monthly budget isn't reached (the edge,
   *  serving a visitor): an AppHost that still remembers it as reached
   *  serves again at once (a raise lifts the stop within the record check) */
  open?: boolean;
}

export const HOST_SPEC_HEADER = "x-openpolsia-host";

/** To the cache in front (app-front.ts): how to run the app on a miss
 *  (FrontSpec). And from it: the app threw (its error is reported there). */
export const FRONT_HEADER = "x-openpolsia-front";
export const FRONT_CRASHED = "x-openpolsia-crashed";

/** The internal binding behind env.OBJECTS (AppObjects in app-host.ts). */
export type ObjectsProps = Omit<HostSpec, "cls" | "name" | "capture" | "internal">;

/** env.FILES (when files are set up) and the fetch gateway of one app
 *  environment. The props fix company, app, environment and plan (env.ASSETS
 *  also the region); all are part of the sandbox id, so a cached sandbox
 *  always has its own. */
export function sandboxBindings(
  exports: SandboxExports | undefined,
  hasFiles: boolean,
  place: { companyId: string; app: string; env: AppEnv; tier: Tier; region: CompanyRegion | null | undefined },
  objects?: ObjectsProps,
  opts: { tail?: boolean; cpu?: SandboxCpu } = {}
): SandboxBindings {
  // region: the company's, for env.ASSETS only (copies near visitors: app-copies.ts nearOn)
  const { region, ...p } = place;
  if (!exports?.AppGateway) console.error("apps: AppGateway not in ctx.exports; app runs without network");
  const gateway = exports?.AppGateway ? exports.AppGateway({ props: { companyId: p.companyId, app: p.app, tier: p.tier, env: p.env } }) : null;
  const files: { FILES?: Fetcher; __OBJECTS?: Fetcher } = exports?.AppFiles && hasFiles ? { FILES: exports.AppFiles({ props: p }) } : {};
  // The app's Durable Objects: the wrapper turns this into env.OBJECTS
  if (objects && objects.classes.length && exports?.AppObjects) files.__OBJECTS = exports.AppObjects({ props: objects });
  // A stateless sandbox's real CPU, from its traces (app-tail.ts)
  const tails = opts.tail && exports?.AppTail ? [exports.AppTail({ props: { companyId: p.companyId, app: p.app, env: p.env, ...cpuPart(opts.cpu || {}) } })] : undefined;
  // env.AI, env.BROWSER, env.MEET and env.COMPANY: made here, given only to a
  // sandbox whose code asks for them (withBindings, code.uses)
  const platform = {
    ...(exports?.AppAI ? { AI: () => exports.AppAI!({ props: p }) } : {}),
    ...(exports?.AppBrowser ? { BROWSER: () => exports.AppBrowser!({ props: p }) } : {}),
    ...(exports?.AppMeet ? { MEET: () => exports.AppMeet!({ props: p }) } : {}),
    ...(exports?.AppCompany ? { COMPANY: () => exports.AppCompany!({ props: p }) } : {}),
    ...(exports?.AppCache ? { CACHE: () => exports.AppCache!({ props: { companyId: p.companyId, app: p.app, env: p.env } }) } : {}),
    ...(exports?.AppAssets ? { ASSETS: (a: AssetsBinding) => exports.AppAssets!({ props: { ...a, companyId: p.companyId, env: p.env, region } }) } : {})
  };
  return { files, gateway, platform, ...(tails ? { tails } : {}) };
}

/** What sandboxBindings makes for one app environment. */
export interface SandboxBindings {
  files: { FILES?: Fetcher; __OBJECTS?: Fetcher };
  gateway: Fetcher | null;
  /** env.AI and env.BROWSER, made on demand */
  platform?: { AI?: () => Fetcher; BROWSER?: () => Fetcher; MEET?: () => Fetcher; COMPANY?: () => Fetcher; CACHE?: () => Fetcher; ASSETS?: (a: AssetsBinding) => Fetcher };
  tails?: Fetcher[];
}

/** Whether these exports trace stateless sandboxes' CPU (AppTail): then
 *  their runs aren't charged an estimate (usage.ts). */
export function tracedCpu(exports: SandboxExports | undefined): boolean {
  return !!exports?.AppTail;
}

/** The full code for the Worker Loader: the sandbox's own env strings, then
 *  env.FILES (a secret named FILES never replaces it), env.AI and
 *  env.BROWSER when its openpolsia.json asked for them (code.uses), no
 *  other bindings, fetch() through the gateway, and the per-request limits. */
export function withBindings(code: SandboxCode, b: SandboxBindings, cpu?: SandboxCpu): AppWorkerCode {
  const platform: Record<string, Fetcher> = {};
  if (code.uses?.ai && b.platform?.AI) platform.AI = b.platform.AI();
  if (code.uses?.browser && b.platform?.BROWSER) platform.BROWSER = b.platform.BROWSER();
  if (code.uses?.meet && b.platform?.MEET) platform.MEET = b.platform.MEET();
  // "auth": true (app-company.ts); a version from before that has its own
  // var or secret COMPANY keeps it (deployApp refuses the clash now)
  if (code.uses?.company && b.platform?.COMPANY && !Object.prototype.hasOwnProperty.call(code.env, "COMPANY")) platform.COMPANY = b.platform.COMPANY();
  // Behind the app's caches (a KV or D1 object's own sandbox has none: app-stores.ts)
  if (code.modules[CACHES_MODULE] && b.platform?.CACHE) platform[CACHE_BINDING] = b.platform.CACHE();
  // The assets binding under the name the config gave it (deploy keeps it
  // apart from every other env name)
  if (code.assets && b.platform?.ASSETS) platform[code.assets.binding] = b.platform.ASSETS(code.assets);
  return {
    compatibilityDate: code.compatibilityDate,
    mainModule: code.mainModule,
    modules: code.modules,
    env: { ...code.env, ...b.files, ...platform },
    globalOutbound: b.gateway,
    limits: appLimits(cpu),
    ...(b.tails && b.tails.length ? { tails: b.tails } : {})
  };
}

// ---------- What the company DO knows about one app environment ----------

/** One version as the serving code needs it. Versions never change after
 *  deploy, so everything here except the sandbox id is fixed per id. */
export interface RecordVersion extends SandboxCpu {
  /** app_version id */
  id: string;
  /** Where its files are (a live version uses its preview's files) */
  filesId: string;
  hash: string;
  kind: "static" | "worker";
  /** Exports class App: requests go to its object "main" (AppHost) */
  database: boolean;
  /** "entry": "default" (app-config.ts): with class App, requests go to the
   *  default export at the edge instead, which reaches App "main" through
   *  env.OBJECTS.App (app-edge.ts run) */
  entry?: "default";
  /** A worker: its AppHost key and incarnation (HostRef), and the Durable
   *  Object classes it exports (env.OBJECTS); stores: HostSpec */
  host?: { key: string; incarnation: string; classes: string[]; stores?: HostSpec["stores"]; region?: CompanyRegion };
  /** Every file path of the version */
  files: string[];
  /** .js files with import/export: never served as files */
  serverModules: string[];
  /** The "sitemap" paths of its openpolsia.json (app-seo.ts) */
  sitemap?: string[];
  /** Its assets folder (app-assets.ts): files served before the code.
   *  Then serverModules lists every file that isn't one of them. */
  assets?: AssetsSetting;
  /** openpolsia.json "redirect" (app-config.ts): every request goes there */
  redirect?: string;
  /** openpolsia.json "block": traffic rules, checked before anything runs (app-traffic.ts) */
  block?: BlockRule[];
  /** openpolsia.json "redirects": 301s by path, before the app runs (app-seo.ts) */
  redirects?: RedirectRule[];
  /** openpolsia.json "open": Open Access, counted and charged before the code runs (app-open-gate.ts) */
  open?: OpenConfig;
  /** cache.enabled: the cache in front answers first (app-front.ts). gen:
   *  how often it was purged; crossVersion: a deploy keeps it */
  cache?: { gen: number; crossVersion?: true };
  /** The sandbox id (Worker Loader) of a worker on a paid plan, not turned
   *  off: company, app, environment, content hash, plan, runtime, and the
   *  dates of its secrets and payment key. Anything that changes the
   *  sandbox's code or env changes it. */
  loaderId: string | null;
  /** Its code may come from a copy near the visitor (APP_NEAR): what its env
   *  depends on besides loaderId (app-copies.ts codeId) */
  copy?: string;
  /** A live version with "source": "public" and a signed statement
   *  (app-provenance.ts): the site that signed it, and the hosts it names
   *  (provenanceUrl) */
  provenance?: string;
  provenanceHosts?: string[];
}

export interface AppRecord {
  app: string;
  env: AppEnv;
  /** The app exists */
  found: boolean;
  main: boolean;
  disabled: boolean;
  previewToken: string | null;
  tier: Tier;
  /** Today's APP_DAILY_REQUESTS of the company are used up */
  overLimit: boolean;
  /** The company's Durable Objects are over their total size */
  full?: boolean;
  /** The company's monthly budget is reached (usage.ts): no app code runs
   *  until this time (ISO: the next month), or until the budget is raised (admin API) */
  budget?: string;
  /** Its old sign-up forms save (old-forms.ts): the owner was told and didn't
   *  say no (platform/old-forms-gate.ts) */
  oldForms?: true;
  version: RecordVersion | null;
  /** A hash of everything above: the edge asks "still this?" with it */
  stamp: string;
}

/** The record of an app that isn't there (a company without apps, e.g. a
 *  deleted one whose DO was wiped). */
export function missingRecord(app: string, env: AppEnv): AppRecord {
  return { app, env, found: false, main: app === MAIN_APP, disabled: false, previewToken: null, tier: "free", overLimit: false, version: null, stamp: "missing" };
}

/** What the edge sends the company DO in one batch (app-edge.ts,
 *  CompanyApps.edgeReport): requests that count toward today's limit, the
 *  log lines of worker apps per app environment, app errors (their own
 *  text, masked in the DO) and analytics hits (visitor already hashed). */
export interface EdgeReport {
  requests: number;
  /** ... of which this many count for the company only, not for its
   *  owner's free requests across companies (visitGate shared: false) */
  own?: number;
  logs: { app: string; env: AppEnv; lines: CapturedLog[] }[];
  errors: { app: string; env: AppEnv; message: string }[];
  hits: unknown[];
  /** What the apps used (usage.ts metrics), per app environment */
  /** at: when the usage happened (ms; the sender held it a moment), so it
   *  counts on its own day and month; at most an hour back */
  usage?: { app: string; env: AppEnv; m: Record<string, number>; at?: number }[];
  /** Requests blocked by an app's traffic rules (app-traffic.ts): how many
   *  per rule (1 = the first of "block") */
  blocked?: { app: string; env: AppEnv; rule: number; n: number }[];
  /** The company's files grew (+) or shrank (-) by this many bytes since
   *  the last report (files.ts puts and deletes): storage is billed from the
   *  new size at once */
  files?: number;
  /** Counted once: a report sent again with the same id is dropped (an
   *  AppHost's, sent until it is heard: the id is kept for days) */
  id?: string;
  /** The same for one tried again within seconds (usage.ts sendReport) */
  retryId?: string;
}

/** What the company DO answers a report with: today's visit limit, and the
 *  monthly budget (the next month's start, ISO) when it is reached. */
export interface ReportAnswer {
  overLimit: boolean;
  budget?: string;
  /** Which stop of the budget this is (a raise and a second stop in one
   *  month is another): an AppHost closes its facet once per stop */
  stop?: number;
}

// ---------- Pages and headers ----------

export function page(status: number, title: string, text: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>` +
      `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">${escapeHtml(title)}</h1><p style="color:#555">${escapeHtml(text)}</p></body></html>`,
    { status, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" } }
  );
}
export const notFound = () => page(404, "App not found", "There is no app at this address.");
export const websiteNotLive = () => page(404, "Not live yet", "This website isn't live yet. Please come back soon.");
export const appErrorPage = () => page(500, "This app ran into an error", "Something went wrong in this app. Please try again later.");
export const tooManyVisits = () => page(429, "Too many visits today", "This app had too many visits today. Please come back tomorrow.");

export function contentType(path: string): string {
  const ext = (path.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
  const types: Record<string, string> = {
    html: "text/html;charset=utf-8",
    htm: "text/html;charset=utf-8",
    css: "text/css;charset=utf-8",
    js: "application/javascript;charset=utf-8",
    mjs: "application/javascript;charset=utf-8",
    json: "application/json;charset=utf-8",
    webmanifest: "application/manifest+json;charset=utf-8",
    svg: "image/svg+xml",
    xml: "application/xml;charset=utf-8",
    txt: "text/plain;charset=utf-8",
    md: "text/markdown;charset=utf-8",
    csv: "text/csv;charset=utf-8"
  };
  return types[ext] || "text/plain;charset=utf-8";
}

/**
 * A response with headers changed: cookies for a whole domain (Domain=...)
 * dropped (an app may only set cookies for its own host, never for
 * openpolsia.app or firmkit.cloud, where it would reach every other
 * company: neither is on the Public Suffix List yet; every apps domain is
 * served through here), our internal headers removed, and `set` added. A
 * WebSocket upgrade (101) is rebuilt with its webSocket.
 */
/** App Provenance (app-provenance.ts, https://github.com/janwilmake/app-provenance):
 *  where a live app's signed statement is, for a host its statement names
 *  (null otherwise): the envelope of the version that answers. Its answers
 *  carry it as the first Link, rel="provenance", and the host's
 *  /.well-known/app-provenance leads there (app-edge.ts owns that path); the
 *  platform owns the header: the app's own provenance links are dropped
 *  (adjustHeaders) */
export const PROVENANCE_WELL_KNOWN = "/.well-known/app-provenance";
export function provenanceUrl(v: RecordVersion | null | undefined, env: AppEnv, host: string): string | null {
  const h = host.toLowerCase();
  return v?.provenance && env === "production" && v.provenanceHosts?.includes(h) ? `https://${v.provenance}/provenance/${h}@${v.id}.json` : null;
}

/** The platform's answer at /.well-known/app-provenance on an app host
 *  (never the app's): a 302 to the statement, or 404 without one */
export function provenanceWellKnown(target: string | null): Response {
  return target
    ? new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "public, max-age=60" } })
    : new Response("This app publishes no App Provenance statement here.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

const mentionsProvenance = (text: string) => {
  let t = text;
  try {
    t = decodeURIComponent(text.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  } catch {}
  return /provenance/i.test(t);
};
/** A Link header's parts, split at commas outside <...> and quotes */
function linkParts(link: string): string[] {
  const out: string[] = [];
  let cur = "";
  let angle = false;
  let quote = false;
  for (let i = 0; i < link.length; i++) {
    const c = link[i];
    if (quote) {
      if (c === "\\") {
        cur += c + (link[i + 1] ?? "");
        i++;
        continue;
      }
      if (c === '"') quote = false;
    } else if (angle) {
      if (c === ">") angle = false;
    } else if (c === "<") angle = true;
    else if (c === '"') quote = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((p) => p.trim()).filter(Boolean);
}
/** The app's Link header without anything a reader could take for a
 *  provenance link (null: nothing left): a part goes when anything after its
 *  <target> (a rel, rev, or any parameter, percent-encoded too) mentions
 *  provenance, or when it isn't a <target> with parameters at all. If a
 *  simpler reader (split at ", <") would still see one, the whole header
 *  goes. */
export function withoutProvenanceLinks(link: string): string | null {
  const kept = linkParts(link).filter((p) => {
    const m = p.match(/^<[^>]*>(.*)$/s);
    return !!m && !mentionsProvenance(m[1]);
  });
  const out = kept.join(", ");
  const naive = out.split(/,(?=\s*<)/).some((p) => {
    const m = p.match(/^\s*<([^>]*)>(.*)$/s);
    return !m || mentionsProvenance(m[2]);
  });
  return out && !naive ? out : null;
}

export function adjustHeaders(res: Response, set: Record<string, string> = {}, provenance?: string | null): Response {
  const getSetCookie = (res.headers as any).getSetCookie as undefined | (() => string[]);
  const cookies = getSetCookie ? getSetCookie.call(res.headers) : [];
  const headers = new Headers(res.headers);
  headers.delete(DB_BYTES_HEADER);
  headers.delete(USAGE_HEADER);
  headers.delete(SIGNUP_HEADER);
  headers.delete(LOG_HEADER);
  headers.delete(EXC_HEADER);
  headers.delete(TIMING_HEADER);
  headers.delete("x-openpolsia-busy");
  headers.delete(FRONT_CRASHED);
  const link = headers.get("link");
  const kept = link ? withoutProvenanceLinks(link) : null;
  if (kept !== link) {
    if (kept) headers.set("link", kept);
    else headers.delete("link");
  }
  headers.delete("set-cookie");
  for (const c of cookies) if (!/;\s*domain\s*=/i.test(c)) headers.append("set-cookie", c);
  for (const [k, v] of Object.entries(set)) headers.set(k, v);
  // The platform's link first
  if (provenance) headers.set("Link", `<${provenance}>; rel="provenance"${kept ? `, ${kept}` : ""}`);
  const ws = (res as any).webSocket;
  if (ws || res.status === 101) return new Response(null, { status: 101, headers, webSocket: ws } as ResponseInit);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** A response without some headers (a copy when it had them). */
export function withoutHeaders(res: Response, names: string[]): Response {
  if (!names.some((n) => res.headers.has(n))) return res;
  const headers = new Headers(res.headers);
  for (const n of names) headers.delete(n);
  const ws = (res as any).webSocket;
  if (ws || res.status === 101) return new Response(null, { status: 101, headers, webSocket: ws } as ResponseInit);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** The request an app gets from a visitor: the public URL, the visitor's
 *  headers without any x-app-* or x-openpolsia-* (only OpenPolsia sends
 *  internal operations), the body as it comes, and redirect "manual". An
 *  app's redirect is its answer, never followed: a fetch through a binding
 *  follows redirects when the request says "follow" (the default), and
 *  sends the next request to the same app. */
export function visitorRequest(request: Request, url: string): Request {
  const headers = new Headers(request.headers);
  for (const k of [...headers.keys()]) if (k.startsWith("x-app-") || k.startsWith("x-openpolsia-")) headers.delete(k);
  return new Request(url, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
    // A streamed body (the fetch standard asks for it; Workers don't need it)
    duplex: "half"
  } as RequestInit);
}

// ---------- The visitor's way in ----------

/** Two secrets are equal (both non-empty), compared in constant time. */
export function sameSecret(given: string | null | undefined, expected: string | null | undefined): boolean {
  return !!given && !!expected && timingSafeEqual(given, expected);
}

/** A record's stamp: SHA-256 of its content, 32 hex characters. */
export async function recordStamp(content: unknown): Promise<string> {
  return (await sha256Hex(JSON.stringify(content))).slice(0, 32);
}

/** Not to be indexed: a preview, an app turned off, or what the host said
 *  (AppTarget.noindex). */
/** A sign-up form post: POST to /signup (on a site served from files,
 *  OpenPolsia saves it: static-signups.ts). */
/** Where an old form is pointed (old-forms.ts): /signup, saying it came from
 *  one, so it is refused once the company said no (AppRecord.oldForms). */
export const OLD_FORM_ACTION = "/signup?f=old";
const fromOldForm = (request: Request) => new URL(request.url).search === OLD_FORM_ACTION.slice("/signup".length);

export function isSignupRequest(request: Request): boolean {
  if (request.method !== "POST") return false;
  const p = new URL(request.url).pathname;
  return p === "/signup" || p === "/signup/";
}

/** A worker version whose code doesn't answer this request: it may not run
 *  (loaderId null: turned off, or it uses what needs a saved card and the
 *  owner has none, freeWorkerNeeds in apps.ts), or it is the website read
 *  past the free daily limit. The website's pages are then served from its
 *  files (a form and an API pause); another app is paused. */
export function codePaused(rec: AppRecord, read: boolean): boolean {
  const v = rec.version;
  if (!v || v.kind !== "worker") return false;
  if (!v.loaderId) return true;
  return rec.overLimit && rec.main && read && hasWebsite(v);
}

/** A worker version has website pages to serve as files: index.html in its
 *  assets folder, or at the top without one. */
export function hasWebsite(v: RecordVersion): boolean {
  return v.files.includes(v.assets ? inDir(v.assets.dir, "index.html") : "index.html");
}

export function isNoindex(rec: AppRecord, noindex?: boolean): boolean {
  return rec.env === "preview" || rec.disabled || !!noindex;
}

/** Before an app is served to a visitor: a missing app or a preview without
 *  its token look exactly alike (404), a noindex app's robots.txt says no, and
 *  whether this request counts toward the daily limit. Visits to the
 *  website's pages don't count (the website never had a limit) when they
 *  are served from its files: a static website, its images, or the files
 *  of a worker website without the paid limits. Requests that run worker
 *  code count. */
export function visitGate(
  rec: AppRecord,
  req: { url: URL; method: string; via: string; token?: string | null; noindex?: boolean }
): { response: Response } | { counted: boolean; shared: boolean } {
  if (!rec.found) return { response: rec.main ? websiteNotLive() : notFound() };
  // A preview is only reachable with its secret token (or on the preview
  // custom domain the founder connected)
  if (rec.env === "preview" && req.via !== "custom-domain" && !sameSecret(req.token, rec.previewToken)) return { response: notFound() };
  if (isNoindex(rec, req.noindex) && (req.method === "GET" || req.method === "HEAD") && req.url.pathname === "/robots.txt") {
    return { response: robotsResponse({ origin: req.url.origin, noindex: true }, req.method) };
  }
  const v = rec.version;
  const read = req.method === "GET" || req.method === "HEAD";
  const paused = codePaused(rec, read);
  const fromFiles = !!v && (v.kind === "static" || (isImagePath(req.url.pathname) && !!fileAt(v, req.url.pathname)) || paused || (read && !!assetPath(v, req.url.pathname)));
  const counted = !(rec.main && read && fromFiles);
  // A page load of a path its assets folder hasn't (junk, a scanner): it
  // counts for this company, not for the free requests its owner's
  // companies share, so junk on one site can't stop the others' forms
  const decoded = read && v?.kind === "worker" && v.assets ? safeDecode(req.url.pathname) : null;
  const missing = decoded !== null && !!v?.assets && !workerFirst(v.assets, decoded);
  return { counted, shared: counted && !missing };
}

// ---------- Serving ----------

/** A failure on OpenPolsia's side while starting an app (its code couldn't
 *  be fetched): serveRecord passes it on instead of counting it as the
 *  app's error (no lastError, no failure metric, no exception hit). */
export class NotTheApp extends Error {}

/** What one request left in the app's logs. */
export type CapturedLog = Pick<AppLogLine, "at" | "level" | "text" | "status">;

export interface ServeDeps {
  /** The content of one file of a version (a path from its file list). */
  file(v: RecordVersion, path: string): Promise<string | null>;
  /** An image file's bytes (the edge keeps them decoded); by default its
   *  content decoded from base64 on each request. */
  image?(v: RecordVersion, path: string): Promise<Uint8Array<ArrayBuffer> | null>;
  /** The version's sandbox answers the request (worker apps). */
  run(request: Request): Promise<Response>;
  /** POST /signup on a site served from files (static-signups.ts) */
  signup?(request: Request): Promise<Response>;
  /** A page of a site served from files: its old sign-up forms, that save
   *  nothing, pointed at /signup (old-forms.ts); else the same text */
  forms?(html: string, page: { url: URL; isPage(pathname: string): boolean }): Promise<string>;
}

export interface ServeOutcome {
  response: Response;
  kind: "static" | "worker" | null;
  /** Why it isn't the app's own answer; for an exception the app's own
   *  text (not masked yet: it may hold a secret from the app's env) */
  error?: string;
  /** The app threw (counted in analytics) */
  exception?: boolean;
  /** Log lines of a worker app's request (console, exception, the request line) */
  lines: CapturedLog[];
}

/** Images, fonts, PDFs and audio: base64 files served as their bytes */
const isImagePath = (pathname: string) => isBase64Title(pathname);

/** The version's file at a URL path (decoded, without the leading /), or null. */
function fileAt(v: RecordVersion, pathname: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
  return v.files.includes(path) ? path : null;
}

/** An app's uncaught exception as the wrapper reported it: an Error whose
 *  stack is the app's own text (message and stack from inside the sandbox). */
function appException(text: string): Error {
  const err = new Error(text.split("\n")[0].slice(0, 300) || "Error");
  try {
    err.stack = text;
  } catch {}
  return err;
}

/** One image file of a version by its URL path, or null. */
async function imageFile(v: RecordVersion, request: Request, deps: ServeDeps): Promise<Response | null> {
  const path = fileAt(v, new URL(request.url).pathname);
  if (!path || !isBase64Title(path)) return null;
  return imageOf(v, path, deps, request, true);
}

/** An image file as a response (404 when it isn't there or isn't valid).
 *  `whole`: answered as a 200 (its ETag, a 304, a Range), not a 404 page. */
async function imageOf(v: RecordVersion, path: string, deps: ServeDeps, request: Request, whole: boolean): Promise<Response> {
  let bytes: Uint8Array<ArrayBuffer> | null;
  if (deps.image) bytes = await deps.image(v, path);
  else {
    const content = await deps.file(v, path);
    bytes = content === null ? null : imageBytes(content);
  }
  // Saved as text before this type was an image: served as before
  const text = !bytes && wasTextBefore(path) ? await deps.file(v, path) : null;
  const tag = whole && (bytes || text !== null) ? await fileTag(bytes || text!, (bytes ? "img\u0000" : "") + v.filesId + "\u0000" + path) : undefined;
  const same = tag && notModified(request, tag);
  if (same) return same;
  if (text !== null) return new Response(request.method === "HEAD" ? null : text, { headers: { "Content-Type": contentType(path), "Cache-Control": FILE_CACHE, "X-Content-Type-Options": "nosniff", ...(tag ? { ETag: tag } : {}) } });
  const img = imageBytesResponse(bytes, path, whole ? request.headers.get("Range") : null, tag);
  img.headers.set("X-Content-Type-Options", "nosniff");
  return img;
}

/** Serve a version's files. `filesOnly`: a worker version served as files
 *  (never its server modules). `main`: the website, where an old GET
 *  sign-up form (?email=...) gets a notice instead of the page. */
async function serveFiles(v: RecordVersion, request: Request, deps: ServeDeps, opts: { main?: boolean; filesOnly?: boolean; oldForms?: boolean } = {}): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    // A form on a static page can't be sent anywhere
    const res = page(405, "This form can't be sent", "This page can't receive forms yet. Please try again later.");
    res.headers.set("Allow", "GET, HEAD");
    return res;
  }
  let path: string;
  const pathname = new URL(request.url).pathname;
  try {
    path = decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    return page(400, "Bad request", "This address isn't valid.");
  }
  let status = 200;
  const has = (p: string) => isAsset(v, p);
  const servable = (p: string) => v.files.includes(p) && !isPrivateFile(p) && !(opts.filesOnly && v.serverModules.includes(p));
  const find = (pathname: string, path: string) =>
    v.assets
      ? // The assets folder (app-assets.ts)
        findAsset(pathname, v.assets, has)
      : (!path || path.endsWith("/") ? [path + "index.html"] : [path, path + ".html", path + "/index.html"]).find(servable) || null;
  let file = find(pathname, path);
  if (!file && v.assets) {
    // Its not_found_handling
    const nf = notFoundAsset(pathname, v.assets, has);
    if (nf) [file, status] = [nf.path, nf.status];
  } else if (!file && servable("404.html")) [file, status] = ["404.html", 404];
  // A form of the old website that sends with GET (no method): the email
  // would only end up in the address bar, so say it wasn't sent. The query
  // isn't logged or counted.
  if (opts.main && file && status === 200 && isHtml(file) && new URL(request.url).searchParams.has("email")) {
    const res = page(200, "This form can't be sent", "This form can't be sent yet. Your email address was not saved; please try again later.");
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    return res;
  }
  if (!file) return page(404, "Page not found", "This page doesn't exist.");
  const url = new URL(request.url);
  const saves = opts.oldForms && deps.forms && isHtml(file) && !movesSignup(v, url);
  const isPage = (pathname: string) => {
    const path = safeDecode(pathname);
    return path !== null && isHtml(find(pathname, path.replace(/^\/+/, "")) || "");
  };
  return fileResponse(v, file, status, request, deps, saves ? (html) => deps.forms!(html, { url, isPage }) : undefined);
}

/** The site sends /signup on to another address ("redirects"): that comes
 *  first, so nothing is saved there. */
function movesSignup(v: RecordVersion, url: URL): boolean {
  if (!v.redirects?.length) return false;
  try {
    return !!redirectsResponse(v.redirects, new Request(new URL("/signup", url), { method: "POST" }));
  } catch {
    return false; // can't be read: not followed either (serveRecord)
  }
}

const isHtml = (file: string) => /\.html?$/i.test(file);

function safeDecode(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/** The answer of an app that redirects: 301 (308 for a method other than
 *  GET and HEAD, so the method and body are kept) to the address with the
 *  request's path and query; a redirect to the request's own host would
 *  loop, so that is a page saying so. */
function redirectResponse(to: string, request: Request): Response {
  const url = new URL(request.url);
  const target = new URL(to);
  if (target.host === url.host) return page(508, "This address redirects to itself", "This app's redirect points at its own address.");
  const location = to + (url.pathname === "/" && target.pathname !== "/" ? "" : url.pathname) + url.search;
  const keep = request.method === "GET" || request.method === "HEAD";
  return new Response(null, { status: keep ? 301 : 308, headers: { Location: location, "Cache-Control": "public, max-age=3600" } });
}

/** One file of a version as the answer (an image decoded); `change`: its
 *  text as it is sent. A 200 has the ETag of what is sent (file-tag.ts),
 *  and is a 304 when the visitor has that already. */
async function fileResponse(v: RecordVersion, file: string, status: number, request: Request, deps: ServeDeps, change?: (text: string) => Promise<string>): Promise<Response> {
  if (isBase64Title(file)) {
    const img = await imageOf(v, file, deps, request, status === 200);
    return status === 200 || !img.ok ? img : new Response(img.body, { status, headers: img.headers });
  }
  const content = await deps.file(v, file);
  if (content === null) return page(404, "Page not found", "This page doesn't exist.");
  const body = change ? await change(content) : content;
  const headers: Record<string, string> = { "Content-Type": contentType(file), "Cache-Control": FILE_CACHE, "X-Content-Type-Options": "nosniff" };
  if (status === 200) {
    headers.ETag = await fileTag(body, change ? undefined : v.filesId + "\u0000" + file);
    const same = notModified(request, headers.ETag);
    if (same) return same;
  }
  return new Response(request.method === "HEAD" ? null : body, { status, headers });
}

/** A file of a version with an assets folder that is served as a file
 *  (its folder's, never the code: serverModules lists everything else). */
function isAsset(v: RecordVersion, path: string): boolean {
  return v.files.includes(path) && !v.serverModules.includes(path) && !isPrivateFile(path);
}

/** The file of a worker version's assets folder a GET of this path gets
 *  before the code (app-assets.ts), or null: none, or run_worker_first. */
function assetPath(v: RecordVersion, pathname: string): string | null {
  if (v.kind !== "worker" || !v.assets) return null;
  const decoded = safeDecode(pathname);
  if (decoded === null || workerFirst(v.assets, decoded)) return null;
  return findAsset(pathname, v.assets, (p) => isAsset(v, p));
}

/** Whether a version has a file of its own at a root path (robots.txt,
 *  favicon.ico): in its assets folder when it has one. */
function hasOwnFile(v: RecordVersion, name: string): boolean {
  return v.assets ? isAsset(v, v.assets.dir ? v.assets.dir + "/" + name : name) : v.files.includes(name);
}

/**
 * Run a request in an app's sandbox and collect what it logged: the
 * console lines and exception the wrapper sent with the response (taken off
 * it here), plus one request line (not for internal operations such as
 * queryAppDb). An exception the wrapper reported is thrown again as the
 * app's error. `lines` is filled even when it throws.
 */
export async function runCaptured(run: () => Promise<Response>, request: Request, lines: CapturedLog[]): Promise<Response> {
  const started = Date.now();
  let status = 0;
  try {
    let res = await run();
    const logHeader = res.headers.get(LOG_HEADER);
    const exc = res.headers.get(EXC_HEADER);
    if (logHeader !== null || exc !== null) {
      lines.push(...parseLogHeader(logHeader));
      res = withoutHeaders(res, [LOG_HEADER, EXC_HEADER]);
    }
    if (exc !== null) {
      status = 500;
      throw appException(decodeHeaderText(exc));
    }
    status = res.status;
    return res;
  } catch (e) {
    // Thrown outside the app's code (it didn't load, ran out of CPU, ...)
    if (!status) {
      status = 500;
      lines.push({ at: Date.now(), level: "exception", text: String((e as Error)?.stack || (e as Error)?.message || e).slice(0, 4000) });
    }
    throw e;
  } finally {
    if (!request.headers.get(OP_HEADER)) {
      lines.push({ at: started, level: "request", text: requestLogText(request.method, request.url, status, Date.now() - started), status });
    }
  }
}

const FAVICON_PATH = "/favicon.ico";
/** OpenPolsia's mark (an SVG; browsers read it at /favicon.ico too), for an
 *  app without a favicon.ico of its own */
function defaultFavicon(method: string): Response {
  return new Response(method === "HEAD" ? null : FAVICON_SVG, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
}

/** Serve a request with the record's version: turned off, not live, a
 *  static app, a worker app's images, a worker app without the plan (the
 *  website's files stay readable), or the app's sandbox. An app error is
 *  the 500 page; its text is returned (the caller masks it). robots.txt,
 *  sitemap.xml, llms.txt and the IndexNow key file are made when the app has none
 *  (app-seo.ts); `seo` says for which address (default: the request's;
 *  noindex for a preview or an app turned off). */
export async function serveRecord(rec: AppRecord, request: Request, deps: ServeDeps, seo?: SeoContext): Promise<ServeOutcome> {
  if (!rec.found) return { response: notFound(), kind: null, lines: [] };
  if (rec.disabled) return { response: page(503, "App turned off", "This app is turned off."), error: "This app was turned off by OpenPolsia.", kind: null, lines: [] };
  const v = rec.version;
  if (!v) {
    return {
      response: rec.env === "production" ? page(404, "Not live yet", "This app isn't live yet. Come back soon.") : page(404, "No preview", "This app has no preview version."),
      kind: null,
      lines: []
    };
  }
  const lines: CapturedLog[] = [];
  // An app that only redirects (openpolsia.json "redirect"): every request
  // on to that address, path and query kept
  if (v.redirect) return { response: redirectResponse(v.redirect, request), kind: "static", lines };
  // Its redirects by path (openpolsia.json "redirects", app-seo.ts): before
  // its files and code; rules that can't be read never stop the app
  if (v.redirects?.length) {
    let moved: Response | null = null;
    try {
      moved = redirectsResponse(v.redirects, request);
    } catch (e) {
      console.error("app serve: redirects not read", String(e).slice(0, 200));
    }
    if (moved) return { response: moved, kind: "static", lines };
  }
  // Search engines (app-seo.ts): a noindex app's robots.txt says no, even
  // over its own; the key file; robots.txt and sitemap.xml when the app
  // has none (no such file; for a running worker, its answer is a 404)
  const ctx: SeoContext = { origin: new URL(request.url).origin, ...seo, noindex: isNoindex(rec, seo?.noindex) };
  const want = seoFile(request);
  if (want === "robots" && ctx.noindex) return { response: robotsResponse(ctx, request.method), kind: v.kind, lines };
  if (want === "key" && !ctx.noindex && ctx.indexNowKey) {
    const key = await ctx.indexNowKey();
    if (new URL(request.url).pathname === `/${key}.txt` && !v.files.includes(`${key}.txt`)) {
      return { response: new Response(request.method === "HEAD" ? null : key, { headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "public, max-age=3600" } }), kind: v.kind, lines };
    }
  }
  const ownFile = want === "robots" ? "robots.txt" : want === "sitemap" ? "sitemap.xml" : want === "llms" ? "llms.txt" : null;
  const made = async (): Promise<Response | null> =>
    want === "robots"
      ? robotsResponse(ctx, request.method)
      : want === "sitemap" && !ctx.noindex
        ? sitemapResponse(ctx, v, request.method)
        : want === "llms" && !ctx.noindex
          ? // A worker's code may serve a page only after sign-in: its titles aren't read
            llmsResponse(ctx, v, (file) => deps.file(v, file), request.method, fromFiles)
          : null;
  // Served from files (a static app, or the website without the plan) and
  // the version has no such file
  const read = request.method === "GET" || request.method === "HEAD";
  const paused = codePaused(rec, read);
  const fromFiles = v.kind === "static" || (paused && rec.main && hasWebsite(v));
  if (ownFile && fromFiles && !hasOwnFile(v, ownFile)) {
    const mine = await made();
    if (mine) return { response: mine, kind: "static", lines };
  }
  // No favicon of its own: ours, so the tab has an icon and the browser's
  // request isn't a 404 in the app's error count
  const wantsFavicon = (request.method === "GET" || request.method === "HEAD") && new URL(request.url).pathname === FAVICON_PATH;
  if (wantsFavicon && fromFiles && !hasOwnFile(v, "favicon.ico")) return { response: defaultFavicon(request.method), kind: "static", lines };
  // A sign-up form on a site served from files (a static app, or the
  // website without the plan): OpenPolsia saves it (static-signups.ts)
  if (deps.signup && isSignupRequest(request) && (rec.oldForms || !fromOldForm(request)) && (v.kind === "static" || (paused && rec.main))) {
    return { response: await deps.signup(request), kind: "static", lines };
  }
  // Reading files can only fail on OpenPolsia's side (the caller answers
  // that); errors while the app runs are the app's
  if (v.kind === "static") return { response: await serveFiles(v, request, deps, { main: rec.main, oldForms: rec.oldForms }), kind: "static", lines };
  const pathname = new URL(request.url).pathname;
  // An assets folder (app-assets.ts): its files before the code, unless
  // run_worker_first says the code goes first (matched on the decoded path,
  // the one the files are found by: /admin%2Fx is /admin/x); a single-page
  // app's page loads of other paths get its index.html. Only while the code
  // may run: a paused app is paused, files and all.
  const decoded = safeDecode(pathname);
  if (v.assets && read && !paused && decoded !== null && !workerFirst(v.assets, decoded)) {
    const has = (p: string) => isAsset(v, p);
    const file = assetPath(v, pathname) || (v.assets.notFound === "single-page-application" && isNavigation(request) ? notFoundAsset(pathname, v.assets, has)?.path : null);
    if (file) return { response: await fileResponse(v, file, 200, request, deps), kind: "static", lines };
  }
  // Images (fonts, PDFs, audio) of a worker app are served as files, before
  // the app runs (with an assets folder, only its own, above)
  if (read && !v.assets && isImagePath(pathname)) {
    const img = await imageFile(v, request, deps);
    if (img) return { response: img, kind: "worker", lines };
  }
  if (paused) {
    // The website stays readable: its files are served as a static app
    // would (forms and APIs pause). Past the free daily limit: no error
    const over = !!v.loaderId;
    const why = over ? null : "This app uses what needs a saved card with a monthly top-up or auto-recharge (deployApp says what), and the owner has none now";
    if (rec.main && read && hasWebsite(v)) {
      // (with an assets folder, that folder's files: serveFiles)
      return { response: await serveFiles(v, request, deps, { main: true, filesOnly: true, oldForms: rec.oldForms }), kind: "static", ...(why ? { error: `${why}: served as static files.` } : {}), lines };
    }
    return { response: page(503, "App paused", "This app is paused. Please come back later."), ...(why ? { error: `${why}.` } : {}), kind: "worker", lines };
  }
  // Without a saved card: no WebSockets (they keep the app running between requests)
  if (rec.tier !== "paid" && isWebSocketRequest(request)) return { response: new Response(FREE_REFUSED.websockets, { status: 403, headers: { "content-type": "text/plain;charset=utf-8" } }), error: FREE_REFUSED.websockets, kind: "worker", lines };
  try {
    const response = await runCaptured(() => deps.run(request), request, lines);
    if (wantsFavicon && response.status === 404) {
      response.body?.cancel().catch(() => {});
      return { response: defaultFavicon(request.method), kind: "worker", lines };
    }
    // The app has no robots.txt or sitemap.xml of its own: ours
    if (ownFile && response.status === 404 && !rec.budget) {
      const mine = await made();
      if (mine) {
        response.body?.cancel().catch(() => {});
        return { response: mine, kind: "worker", lines };
      }
    }
    return { response, kind: "worker", lines };
  } catch (e) {
    // OpenPolsia couldn't start the app (the caller answers that): not the app's error
    if (e instanceof NotTheApp) throw e;
    return {
      response: appErrorPage(),
      error: String((e as Error)?.stack || (e as Error)?.message || e),
      kind: v.kind,
      exception: true,
      lines
    };
  }
}
