// Where sign-ups come from (Firmkit company files: research/rename-firmkit.md, step 0), small and
// first-party: no third-party analytics, no full referrer URL, no IP address.
//
// - A visitor's first page view on the platform host (whatever host it is:
//   openpolsia.com, firmkit.ai) sets one cookie, SOURCE_COOKIE (30 days,
//   HttpOnly, SameSite=Lax, host-only): the referring site's host, the
//   search term if the referrer URL carries one (100 characters), the
//   landing path, utm_source/medium/campaign, ?ref= and the host. Later
//   views never change it.
// - An MCP client that starts OAuth (/oauth/authorize, mcp-oauth.ts) without
//   the visitor having seen a page sets it too, with the client's name and
//   the host it returns to; a cookie from an earlier page view only gets the
//   client added (its first-visit fields stay).
// - Opened inside an app (X, Instagram ...: start-flow.ts carryToBrowser),
//   the jump to the phone's own browser takes the cookie along: set there as
//   the first visit unless that browser has one.
// - When Better Auth creates the user (Google sign-in, auth.ts), the cookie
//   goes into signup_source (migrations/0046_signup_source.sql). Users from
//   before have no row.
// - The way in (entry, migration 0199): each sign-in's button (sign-in.ts
//   entryOf) writes one short word into the cookie (w), the one exception
//   to "later views never change it": the last one before the account was
//   made is its way in (home-field-link, nav-signin, door-smb, invite ...).
//   It travels with the cookie (an app's browser, an emailed link's server
//   copy) and lands in signup_source.entry. An emailed link opened in a
//   browser without the cookie: "email-link-other-browser", a row with only
//   that (recordEntry; counted as no source, TRACKED_SQL).
// - The admin reads it per day and source (signupSources): /admin/metrics,
//   GET /admin/api/signup-sources and the daily report; the ways in over 7
//   days (entryCounts) there and in GET /admin/api/waitlist.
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
  /** the landing address's ?ref= (a link we hand out: firmkit.ai/?ref=bio) */
  rf?: string;
  /** MCP client name and the host it returns to (OAuth) */
  c?: string;
  ch?: string;
  /** first seen, ISO */
  t?: string;
  /** the way in of the last sign-in asked for here (ENTRY) */
  w?: string;
}

/** A way in: one of sign-in.ts entryOf's words (some with a page's or an
 *  AI app's name); then ASKED when they gave their website or social only
 *  after signing in. Nothing else, whatever a cookie says */
export const ENTRY =
  /^(?:home-field-(?:link|email)|nav-signin|signin-page|door(?:-[a-z0-9-]{1,40})?|interview|start|in-app|ai-consent(?::[a-z0-9.-]{1,40})?|invite|takeover|page-[a-z0-9.-]{1,40}|email-link-other-browser)(?:\+asked-after-signin)?$/;
/** Behind the way in: the link came from the field before the interview (first-run.ts) */
export const ASKED = "+asked-after-signin";
/** A name in a way in (an AI app's), lowercase, or "" */
export const entryName = (v: string | null | undefined): string =>
  String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40)
    .replace(/[-.]+$/, "");

const LIMITS: Record<keyof FirstTouch, number> = { r: 100, q: 100, p: 200, h: 100, us: 100, um: 100, uc: 100, rf: 60, c: 80, ch: 100, t: 30, w: 82 };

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
    if (k === "w" && !ENTRY.test(v)) v = "";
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

/** The cookie as Set-Cookie, and as a Cookie header (recordSignupSource):
 *  a first visit carried from an app's own browser (start-flow.ts) */
export const firstTouchCookie = (t: FirstTouch, url: URL): string => setCookie(t, url);
export const firstTouchHeader = (t: FirstTouch): string => `${SOURCE_COOKIE}=${b64urlEncode(JSON.stringify(sanitize(t)))}`;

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

// Few and fixed: one counter per day and source (start_count.detail). The
// networks and engines people post or search on each by name; the rest in
// a group. Apps' own link hosts too (l.instagram.com, lm.facebook.com).
// The first match wins: the AI chats first (gemini.google.com isn't Google).
const SOURCES: [source: string, host: RegExp][] = [
  ["ChatGPT", /(^|\.)(chatgpt\.com|openai\.com)$/],
  ["Perplexity", /(^|\.)perplexity\.ai$/],
  ["AI chat", /(^|\.)(claude\.ai|grok\.com|copilot\.com|copilot\.microsoft\.com|gemini\.google\.com|meta\.ai|chat\.mistral\.ai|chat\.deepseek\.com|duck\.ai)$/],
  ["Google", /(^|\.)google\.[a-z.]+$/],
  ["Bing", /(^|\.)bing\.com$/],
  ["DuckDuckGo", /(^|\.)duckduckgo\.com$/],
  ["Other search", /(^|\.)(ecosia|qwant|startpage|yandex|kagi|baidu)\.[a-z]+$|(^|\.)search\.(yahoo|brave)\.com$/],
  ["GitHub", /(^|\.)(github\.com|github\.io|githubusercontent\.com)$/],
  ["X", /^(t\.co|x\.com|twitter\.com|mobile\.(x|twitter)\.com)$/],
  ["LinkedIn", /(^|\.)(linkedin\.com|lnkd\.in)$/],
  ["Reddit", /(^|\.)(reddit\.com|redd\.it)$/],
  ["Hacker News", /^news\.ycombinator\.com$/],
  ["TikTok", /(^|\.)tiktok\.com$/],
  ["Instagram", /(^|\.)instagram\.com$/],
  ["Facebook", /(^|\.)(facebook\.com|fb\.com|fb\.me|messenger\.com)$/],
  ["Threads", /(^|\.)threads\.(net|com)$/],
  ["Bluesky", /(^|\.)bsky\.(app|social)$/],
  ["YouTube", /(^|\.)youtube\.com$|^youtu\.be$/],
  ["Product Hunt", /(^|\.)producthunt\.com$/],
  ["Our other sites", /(^|\.)(openpolsia|firmkit)\.[a-z]+$/]
];
/** utm_source values, lowercase, as people write them */
const UTM: Record<string, string> = {
  twitter: "X",
  x: "X",
  linkedin: "LinkedIn",
  github: "GitHub",
  reddit: "Reddit",
  google: "Google",
  hackernews: "Hacker News",
  hn: "Hacker News",
  bing: "Bing",
  microsoft: "Bing",
  duckduckgo: "DuckDuckGo",
  ddg: "DuckDuckGo",
  tiktok: "TikTok",
  instagram: "Instagram",
  ig: "Instagram",
  facebook: "Facebook",
  fb: "Facebook",
  meta: "Facebook",
  threads: "Threads",
  bluesky: "Bluesky",
  bsky: "Bluesky",
  youtube: "YouTube",
  yt: "YouTube",
  producthunt: "Product Hunt",
  ph: "Product Hunt",
  chatgpt: "ChatGPT",
  "chatgpt.com": "ChatGPT",
  openai: "ChatGPT",
  perplexity: "Perplexity",
  "perplexity.ai": "Perplexity",
  claude: "AI chat",
  "claude.ai": "AI chat",
  copilot: "AI chat",
  "copilot.com": "AI chat",
  gemini: "AI chat",
  "gemini.google.com": "AI chat",
  grok: "AI chat",
  "grok.com": "AI chat"
};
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
    rf: url.searchParams.get("ref"),
    t: new Date().toISOString()
  });
}

/** The channels whose links we count (start-flow.ts firstVisit): what their
 *  ?ref= starts with, e.g. makers-x (uithub-: the links on uithub.com). A
 *  new channel: add it here. */
export const REF_CHANNELS = ["makers-", "apps-", "name-", "coach-", "grokmake", "uithub-"];
/** The address's ?ref= when it is one of those channels' tags, else null:
 *  anyone can write anything there. */
export function channelRef(url: URL): string | null {
  const ref = url.searchParams.get("ref") ?? "";
  return /^[a-z0-9-]{1,40}$/.test(ref) && REF_CHANNELS.some((c) => ref.startsWith(c)) ? ref : null;
}

/** A page view: the cookie added to `res` when the visitor has none yet; the
 *  same `res` back when nothing was added. Pages call firstVisit
 *  (start-flow.ts), which also counts our channels' links. */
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

/** A sign-in's button (sign-in.ts): its way in into the cookie on `res`,
 *  the rest of the cookie as it was (none yet: this request as the first
 *  visit). A way that isn't one: `res` as it is. */
export function withEntry(request: Request, url: URL, res: Response, entry: string): Response {
  if (!ENTRY.test(entry)) return res;
  const had = readFirstTouch(request.headers.get("cookie"));
  const out = new Response(res.body, res);
  out.headers.append("Set-Cookie", setCookie({ ...(had ?? firstTouchOf(request, url)), w: entry }, url));
  return out;
}

/** A new account's way in when its cookie had none (an emailed link opened
 *  in another browser): kept only where there is none, a row with only it
 *  if there was no row. Never throws. */
export async function recordEntry(db: D1Database, userId: string, entry: string): Promise<void> {
  if (!userId || !ENTRY.test(entry)) return;
  await db
    .batch([
      db.prepare(`INSERT OR IGNORE INTO signup_source (user_id, created_at) VALUES (?, ?)`).bind(userId, new Date().toISOString()),
      db.prepare(`UPDATE signup_source SET entry = ? WHERE user_id = ? AND entry IS NULL`).bind(entry, userId)
    ])
    .catch((e) => console.error("signup entry not stored", String(e).slice(0, 200)));
}

/** They gave their link on the field after signing in: ASKED behind their
 *  way in (none known: "unknown"), once. Never throws. */
export async function markAsked(db: D1Database, userId: string): Promise<void> {
  await db
    .batch([
      db.prepare(`INSERT OR IGNORE INTO signup_source (user_id, created_at) VALUES (?, ?)`).bind(userId, new Date().toISOString()),
      db.prepare(`UPDATE signup_source SET entry = COALESCE(entry, '${NO_ENTRY}') || '${ASKED}' WHERE user_id = ? AND (entry IS NULL OR entry NOT LIKE '%${ASKED}')`).bind(userId)
    ])
    .catch((e) => console.error("signup entry not marked", String(e).slice(0, 200)));
}

/** A row that knows where they came from (s: the table's alias): not one
 *  with only a way in (recordEntry) */
export const TRACKED_SQL = (s: string) => `COALESCE(${s}.first_seen_at, ${s}.referrer_host, ${s}.landing_path, ${s}.utm_source, ${s}.mcp_client) IS NOT NULL`;

/** At user creation (auth.ts): the cookie into signup_source. Never throws:
 *  a sign-up must not fail for this. Nothing stored without the cookie. */
export async function recordSignupSource(db: D1Database, userId: string, cookieHeader: string | null | undefined): Promise<void> {
  try {
    const t = readFirstTouch(cookieHeader);
    if (!t || !userId) return;
    const added = await db
      .prepare(
        `INSERT OR IGNORE INTO signup_source (user_id, created_at, first_seen_at, referrer_host, search_term, landing_path, landing_host, utm_source, utm_medium, utm_campaign, mcp_client, mcp_redirect_host)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(userId, new Date().toISOString(), t.t ?? null, t.r ?? null, t.q ?? null, t.p ?? null, t.h ?? null, t.us ?? null, t.um ?? null, t.uc ?? null, t.c ?? null, t.ch ?? null)
      .run();
    // (apart: without migration 0138 the row above is still stored)
    // (only with the row it added: one that was there keeps its own)
    if (t.rf && Number(added.meta?.changes ?? 0) > 0) await db.prepare(`UPDATE signup_source SET ref = ? WHERE user_id = ? AND ref IS NULL`).bind(t.rf, userId).run().catch(() => null);
    // (the same: without migration 0199 the row above is still stored)
    if (t.w && Number(added.meta?.changes ?? 0) > 0) await db.prepare(`UPDATE signup_source SET entry = ? WHERE user_id = ? AND entry IS NULL`).bind(t.w, userId).run().catch(() => null);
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
  /** per way in over the whole window, most first (entryCounts); null: unreadable */
  byEntry: EntryCount[] | null;
}

/** Customers' sign-ups (no eval users) of the last `days` days by source. */
export async function signupSources(db: D1Database, days = 30, now = Date.now()): Promise<SignupSourceReport> {
  const since = new Date(now - days * 86400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT substr(u.createdAt, 1, 10) day, ${TRACKED_SQL("s")} tracked, s.referrer_host, s.search_term, s.landing_path,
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
    unknown: bySource.get("unknown") ?? 0,
    byEntry: await entryCounts(db, days, now)
  };
}

// ---------- Ways in (entry) ----------

/** NULL: an account from before migration 0199, or made without the cookie */
export const NO_ENTRY = "unknown";
export interface EntryCount {
  entry: string;
  signups: number;
}
/** New accounts (no eval users, not leaveOut: lowercase addresses) of the
 *  last `days` days per way in, most first. null: unreadable (no migration
 *  0199 yet) */
export async function entryCounts(db: D1Database, days = 7, now = Date.now(), leaveOut: string[] = []): Promise<EntryCount[] | null> {
  const notUs = leaveOut.length ? `AND LOWER(u.email) NOT IN (${leaveOut.map(() => "?").join(", ")})` : "";
  const r = await db
    .prepare(
      `SELECT COALESCE(s.entry, '${NO_ENTRY}') AS entry, COUNT(*) AS signups
         FROM "user" u LEFT JOIN signup_source s ON s.user_id = u.id
        WHERE u.createdAt >= ? AND ${notEvalUser("u.id")} ${notUs}
        GROUP BY 1 ORDER BY signups DESC, entry`
    )
    .bind(new Date(now - days * 86400_000).toISOString(), ...leaveOut)
    .all<EntryCount>()
    .catch(() => null);
  return r ? (r.results ?? []).map((x) => ({ entry: String(x.entry), signups: Number(x.signups) })) : null;
}

/** One account's way in, or null (none, or unreadable) */
export async function entryOfUser(db: D1Database, userId: string): Promise<string | null> {
  return (await db.prepare(`SELECT entry FROM signup_source WHERE user_id = ?`).bind(userId).first<{ entry: string | null }>().catch(() => null))?.entry ?? null;
}

// ---------- Campaigns and ?ref= links (/admin/metrics) ----------

export interface CampaignRow {
  /** the utm_campaign or ?ref= value; NONE without one */
  name: string;
  signups: number;
  /** of those sign-ups, with an AI connected by now */
  connected: number;
  signupsBefore: number;
  connectedBefore: number;
  /** ?ref= only: first visits by our channels' links (REF_CHANNELS,
   *  start-flow.ts countRef); none for another ?ref=, whose visits aren't counted */
  visits?: number;
  visitsBefore?: number;
}
export interface CampaignReport {
  days: number;
  byCampaign: CampaignRow[];
  byRef: CampaignRow[];
}
export const NONE = "(none)";

/** New accounts (no eval users, not leaveOut: the owner's addresses,
 *  lowercase) of the last `days` days next to the `days` before, by
 *  utm_campaign and by ?ref=: the landing address's, else the one of their
 *  first AI connection (the MCP address's ?ref=, mcp_grant.ref). By ?ref=
 *  also the visits our channels' links brought (start_count). Counts only. */
export async function campaignReport(db: D1Database, days = 7, now = Date.now(), leaveOut: string[] = []): Promise<CampaignReport> {
  const end = (Math.floor(now / 86400_000) + 1) * 86400_000;
  const mid = new Date(end - days * 86400_000).toISOString();
  const from = new Date(end - 2 * days * 86400_000).toISOString();
  const notUs = leaveOut.length ? `AND LOWER(u.email) NOT IN (${leaveOut.map((_, i) => `?${i + 3}`).join(", ")})` : "";
  const { results } = await db
    .prepare(
      `SELECT u.createdAt >= ?2 AS now, s.utm_campaign AS campaign,
              COALESCE(s.ref, (SELECT g.ref FROM mcp_grant g WHERE g.user_id = u.id ORDER BY g.created_at LIMIT 1)) AS ref,
              EXISTS (SELECT 1 FROM mcp_grant g WHERE g.user_id = u.id) AS connected
         FROM "user" u LEFT JOIN signup_source s ON s.user_id = u.id
        WHERE u.createdAt >= ?1 AND u.createdAt < ?${leaveOut.length + 3} AND ${notEvalUser("u.id")} ${notUs}`
    )
    .bind(from, mid, ...leaveOut, new Date(end).toISOString())
    .all<{ now: number; campaign: string | null; ref: string | null; connected: number }>();
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const { results: visits } = await db
    .prepare(`SELECT detail AS name, SUM(CASE WHEN day >= ?2 THEN n ELSE 0 END) AS now, SUM(CASE WHEN day < ?2 THEN n ELSE 0 END) AS before FROM start_count WHERE step = 'ref' AND day >= ?1 AND day < ?3 GROUP BY detail`)
    .bind(day(end - 2 * days * 86400_000), day(end - days * 86400_000), day(end))
    .all<{ name: string; now: number; before: number }>();
  const group = (key: "campaign" | "ref") => {
    const rows = new Map<string, CampaignRow>();
    if (key === "ref") for (const v of visits ?? []) rows.set(v.name, { name: v.name, signups: 0, connected: 0, signupsBefore: 0, connectedBefore: 0, visits: Number(v.now), visitsBefore: Number(v.before) });
    for (const r of results ?? []) {
      const name = clean(r[key], 100) || NONE;
      const row = rows.get(name) ?? rows.set(name, { name, signups: 0, connected: 0, signupsBefore: 0, connectedBefore: 0 }).get(name)!;
      if (r.now) {
        row.signups++;
        if (r.connected) row.connected++;
      } else {
        row.signupsBefore++;
        if (r.connected) row.connectedBefore++;
      }
    }
    // (none) last: the named ones are what this table is for
    return [...rows.values()].sort((a, b) => Number(a.name === NONE) - Number(b.name === NONE) || b.signups - a.signups || (b.visits ?? 0) - (a.visits ?? 0) || b.signupsBefore - a.signupsBefore || a.name.localeCompare(b.name));
  };
  return { days, byCampaign: group("campaign"), byRef: group("ref") };
}
