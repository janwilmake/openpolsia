// Where sign-ups come from (research/rename-firmkit.md, step 0), small and
// first-party: no third-party analytics, no full referrer URL, no IP address.
//
// - A visitor's first page view on the platform host (whatever host it is:
//   openpolsia.com, firmkit.ai) sets one cookie, SOURCE_COOKIE (30 days,
//   HttpOnly, SameSite=Lax, host-only): the referring site's host, the
//   search term if the referrer URL carries one (100 characters), the
//   landing path, utm_source/medium/campaign and the host. Later views never
//   change it.
// - An MCP client that starts OAuth (/oauth/authorize, mcp-oauth.ts) without
//   the visitor having seen a page sets it too, with the client's name and
//   the host it returns to; a cookie from an earlier page view only gets the
//   client added (its first-visit fields stay).
// - When Better Auth creates the user (Google sign-in, auth.ts), the cookie
//   goes into signup_source (migrations/0046_signup_source.sql). Users from
//   before have no row.
// - The admin reads it per day and source (signupSources): /admin/metrics,
//   GET /admin/api/signup-sources and the daily report.
import { notEvalUser } from "./evals";
import { isOpenPolsiaHost } from "./hosts";

export const SOURCE_COOKIE = "op_src";
const MAX_AGE_S = 30 * 86400;

/** What the cookie holds. Short keys: it goes along with every request. */
export interface FirstTouch {
  /** referrer host, e.g. google.com (no path, no query) */
  r?: string;
  /** search term from the referrer URL, when it carries one */
  q?: string;
  /** landing path (no query) */
  p?: string;
  /** host the visitor arrived on */
  h?: string;
  us?: string;
  um?: string;
  uc?: string;
  /** MCP client name and the host it returns to (OAuth) */
  c?: string;
  ch?: string;
  /** first seen, ISO */
  t?: string;
}

const LIMITS: Record<keyof FirstTouch, number> = { r: 100, q: 100, p: 200, h: 100, us: 100, um: 100, uc: 100, c: 80, ch: 100, t: 30 };

/** One line of plain text, cut to `max`; "" when there is nothing. */
function clean(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const HOST_KEYS = new Set<keyof FirstTouch>(["r", "h", "ch"]);
const HOST = /^[a-z0-9.-]+(:\d{1,5})?$/;

/** Only the known keys, each cleaned and cut: the cookie comes from the
 *  browser. Hosts must be hosts and the path has no query, so no full URL
 *  gets stored even from a cookie made by hand. */
function sanitize(o: unknown): FirstTouch {
  const out: FirstTouch = {};
  if (!o || typeof o !== "object") return out;
  for (const k of Object.keys(LIMITS) as (keyof FirstTouch)[]) {
    let v = clean((o as Record<string, unknown>)[k], LIMITS[k]);
    if (HOST_KEYS.has(k)) v = HOST.test(v.toLowerCase()) ? v.toLowerCase() : "";
    if (k === "p") v = v.split(/[?#]/)[0];
    if (v) out[k] = v;
  }
  return out;
}

const b64urlEncode = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function b64urlDecode(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
}

/** The cookie's value from a Cookie header, or null when absent or unreadable. */
export function readFirstTouch(cookieHeader: string | null | undefined): FirstTouch | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== SOURCE_COOKIE) continue;
    const raw = part.slice(i + 1).trim();
    if (!raw || raw.length > 2000) return null;
    try {
      return sanitize(JSON.parse(b64urlDecode(raw)));
    } catch {
      return null;
    }
  }
  return null;
}

function setCookie(t: FirstTouch, url: URL): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${SOURCE_COOKIE}=${b64urlEncode(JSON.stringify(sanitize(t)))}; Path=/; Max-Age=${MAX_AGE_S}; HttpOnly; SameSite=Lax${secure}`;
}

/** Search engines' query parameters; most don't send them any more. */
const SEARCH_PARAMS = ["q", "query", "wd", "text"];

/** The referrer's host (no www.), and its search term if it carries one.
 *  The arrival host itself counts as no referrer. */
export function referrerParts(referrer: string | null, ownHost: string): { r?: string; q?: string } {
  if (!referrer) return {};
  let u: URL;
  try {
    u = new URL(referrer);
  } catch {
    return {};
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return {};
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (!host || host === ownHost.toLowerCase().replace(/^www\./, "")) return {};
  let q = "";
  for (const k of host.includes("yahoo") ? [...SEARCH_PARAMS, "p"] : SEARCH_PARAMS) {
    q = clean(u.searchParams.get(k), LIMITS.q);
    if (q) break;
  }
  return q ? { r: host, q } : { r: host };
}

// Few and fixed: one counter per day and source (start_count.detail)
const SOURCES: [source: string, host: RegExp][] = [
  ["Google", /(^|\.)google\.[a-z.]+$/],
  ["Other search", /(^|\.)(bing|duckduckgo|ecosia|qwant|startpage|yandex|kagi|baidu)\.[a-z]+$|(^|\.)search\.(yahoo|brave)\.com$/],
  ["GitHub", /(^|\.)(github\.com|github\.io|githubusercontent\.com)$/],
  ["X", /^(t\.co|x\.com|twitter\.com|mobile\.(x|twitter)\.com)$/],
  ["LinkedIn", /(^|\.)(linkedin\.com|lnkd\.in)$/],
  ["Reddit", /(^|\.)(reddit\.com|redd\.it)$/],
  ["Hacker News", /^news\.ycombinator\.com$/],
  ["Other social", /(^|\.)(facebook|instagram|threads|tiktok|youtube|producthunt|bsky)\.(com|net|app)$|^youtu\.be$/],
  ["AI chat", /(^|\.)(claude\.ai|chatgpt\.com|openai\.com|perplexity\.ai|grok\.com|copilot\.microsoft\.com)$/],
  ["Our other sites", /(^|\.)(openpolsia|firmkit)\.[a-z]+$/]
];
const UTM: Record<string, string> = { twitter: "X", x: "X", linkedin: "LinkedIn", github: "GitHub", reddit: "Reddit", google: "Google", hackernews: "Hacker News", hn: "Hacker News" };
export const NO_SOURCE = "Typed in or not sent";

/** The source of a referring host ("" or null: none), else of utm_source. */
export function sourceName(host: string | null | undefined, utm?: string | null): string {
  const h = (host ?? "").toLowerCase().replace(/^www\./, "");
  if (h) return SOURCES.find(([, re]) => re.test(h))?.[0] ?? "Other sites";
  const u = (utm ?? "").trim().toLowerCase();
  return u ? (UTM[u] ?? "Other sites") : NO_SOURCE;
}

/** The source of a page view. */
export const sourceOfView = (request: Request, url: URL): string => sourceName(referrerParts(request.headers.get("referer"), url.hostname).r, url.searchParams.get("utm_source"));

/** What a first request tells about where the visitor came from. */
export function firstTouchOf(request: Request, url: URL): FirstTouch {
  const host = url.hostname.toLowerCase();
  return sanitize({
    ...referrerParts(request.headers.get("referer"), host),
    p: url.pathname,
    h: host,
    us: url.searchParams.get("utm_source"),
    um: url.searchParams.get("utm_medium"),
    uc: url.searchParams.get("utm_campaign"),
    t: new Date().toISOString()
  });
}

/** A page view: the cookie added to `res` when the visitor has none yet. */
export function withFirstTouch(request: Request, url: URL, res: Response): Response {
  if (request.method !== "GET" || readFirstTouch(request.headers.get("cookie"))) return res;
  const out = new Response(res.body, res);
  out.headers.append("Set-Cookie", setCookie(firstTouchOf(request, url), url));
  return out;
}

/** An MCP client's OAuth start (signed out): the cookie with the client, as
 *  the first visit when there was none, else the client added to it (the
 *  first-visit fields stay; a client already there stays too). */
export function withOAuthTouch(request: Request, url: URL, res: Response, client: { name: string; redirectHost: string }): Response {
  const had = readFirstTouch(request.headers.get("cookie"));
  if (had?.c) return res;
  const t: FirstTouch = { ...(had || firstTouchOf(request, url)), c: client.name, ch: client.redirectHost };
  const out = new Response(res.body, res);
  out.headers.append("Set-Cookie", setCookie(t, url));
  return out;
}

/** At user creation (auth.ts): the cookie into signup_source. Never throws:
 *  a sign-up must not fail for this. Nothing stored without the cookie. */
export async function recordSignupSource(db: D1Database, userId: string, cookieHeader: string | null | undefined): Promise<void> {
  try {
    const t = readFirstTouch(cookieHeader);
    if (!t || !userId) return;
    await db
      .prepare(
        `INSERT OR IGNORE INTO signup_source (user_id, created_at, first_seen_at, referrer_host, search_term, landing_path, landing_host, utm_source, utm_medium, utm_campaign, mcp_client, mcp_redirect_host)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(userId, new Date().toISOString(), t.t ?? null, t.r ?? null, t.q ?? null, t.p ?? null, t.h ?? null, t.us ?? null, t.um ?? null, t.uc ?? null, t.c ?? null, t.ch ?? null)
      .run();
  } catch (e) {
    console.error("recordSignupSource failed", String(e).slice(0, 200));
  }
}

export interface SourceRow {
  referrer_host: string | null;
  search_term: string | null;
  landing_path: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  mcp_client: string | null;
  /** false: no signup_source row (before tracking, or no cookie) */
  tracked: boolean;
}

const POLSIA = /polsia/i;

/** The report's group for one sign-up. In order: "polsia-related" (the
 *  referrer host, search term or a utm value contains "polsia"), "MCP
 *  client: <name>" when OAuth was the first visit, the referrer host,
 *  "MCP client: <name>" after a visit without referrer, "direct";
 *  "unknown" without a row. */
export function sourceGroup(s: SourceRow): string {
  if (!s.tracked) return "unknown";
  const ref = s.referrer_host || "";
  if (
    // (openpolsia.com and openpolsia.app, our own, aren't the competitor)
    (ref && POLSIA.test(ref) && !isOpenPolsiaHost(ref)) ||
    POLSIA.test(s.search_term || "") ||
    POLSIA.test(s.utm_source || "") ||
    POLSIA.test(s.utm_medium || "") ||
    POLSIA.test(s.utm_campaign || "")
  ) {
    return "polsia-related";
  }
  const client = s.mcp_client ? `MCP client: ${s.mcp_client}` : "";
  if (client && s.landing_path === "/oauth/authorize") return client;
  if (ref) return ref;
  if (s.utm_source) return `utm: ${s.utm_source}`;
  return client || "direct";
}

export interface SignupSourceReport {
  days: number;
  since: string;
  total: number;
  /** per day (UTC) and group, newest day first */
  perDay: { day: string; source: string; signups: number }[];
  /** per group over the whole window, most first */
  bySource: { source: string; signups: number }[];
  polsiaRelated: number;
  /** sign-ups with no row (from before tracking) */
  unknown: number;
}

/** Customers' sign-ups (no eval users) of the last `days` days by source. */
export async function signupSources(db: D1Database, days = 30, now = Date.now()): Promise<SignupSourceReport> {
  const since = new Date(now - days * 86400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT substr(u.createdAt, 1, 10) day, s.user_id IS NOT NULL tracked, s.referrer_host, s.search_term, s.landing_path,
              s.utm_source, s.utm_medium, s.utm_campaign, s.mcp_client
         FROM "user" u LEFT JOIN signup_source s ON s.user_id = u.id
        WHERE u.createdAt >= ? AND ${notEvalUser("u.id")}`
    )
    .bind(since)
    .all<SourceRow & { day: string; tracked: number | boolean }>();
  const perDay = new Map<string, number>();
  const bySource = new Map<string, number>();
  for (const r of results ?? []) {
    const source = sourceGroup({ ...r, tracked: !!r.tracked });
    const key = `${r.day}\n${source}`;
    perDay.set(key, (perDay.get(key) ?? 0) + 1);
    bySource.set(source, (bySource.get(source) ?? 0) + 1);
  }
  return {
    days,
    since,
    total: (results ?? []).length,
    perDay: [...perDay]
      .map(([k, signups]) => ({ day: k.split("\n")[0], source: k.split("\n")[1], signups }))
      .sort((a, b) => b.day.localeCompare(a.day) || b.signups - a.signups || a.source.localeCompare(b.source)),
    bySource: [...bySource].map(([source, signups]) => ({ source, signups })).sort((a, b) => b.signups - a.signups || a.source.localeCompare(b.source)),
    polsiaRelated: bySource.get("polsia-related") ?? 0,
    unknown: bySource.get("unknown") ?? 0
  };
}
