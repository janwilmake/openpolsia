// Analytics for company apps (the company website is the main app, "site"),
// on by default and cookie-less.
//
// Counting: the worker resolves every company request to (app, env)
// (resolveCompanyHost: the subdomain is app "site", <app>--<slug> hosts and
// custom domains their app). After the response is known, it becomes a Hit
// (hitFrom): at the edge for static apps and worker apps without a
// database (app-edge.ts; the visitor hash is made there, so no IP or user
// agent leaves the edge, and hits go to the DO in batches every few
// seconds), in the company DO for apps with a database (onServed in
// company-do.ts). In the DO, hits go into an in-memory AnalyticsBuffer; the
// buffer is written at once, or for a busy company together every half minute
// (write-pace.ts), at MAX_HITS_PER_BATCH hits, on the alarm and before
// numbers are read: three rows per app and environment, however many hits.
// An edge isolate or a busy DO that restarts in between loses at most those
// seconds of counts. Everything is keyed by app name and environment
// (production, preview).
//
// Storage (company DO SQLite), aggregates only, kept DAILY_RETENTION_DAYS:
//   an_day      per app, env and UTC day: human page views, unique visitors,
//               form submissions, API calls, AI crawler, search engine and
//               other bot requests, human 4xx and 5xx, bot errors, app
//               crashes, scanner probes (requests for /.env, /wp-admin and
//               the like: never visitors, views or errors, see probeRequest)
//   an_dims     per app, env and day one row of JSON, {kind: {key: count}}: sources (src), pages
//               (page), countries (country), form submissions (form, path),
//               API calls (api, "<METHOD> <path>"), AI crawlers (ai) and the
//               pages each read (aipage, "<name> <path>"), search engines
//               (search), other bots (bot), form posts and POST /signup
//               per source (fsrc: the ?ref= of the page they came from), human errors (err, "<status>
//               <path>"), human requests that crashed the app (exc), probed
//               paths (probe), pages people asked for that don't exist (nf:
//               a person's page load answered 404) and where they came from
//               (nfref, "<path> <from>": another site, one of the app's own
//               pages, or DIRECT). At most MAX_KEYS_PER_DAY keys per app,
//               env, day and kind (KIND_CAP: fewer for some); the rest is
//               counted under OTHER.
//   an_seen     today's anonymous visitor hashes (see visitorHash below:
//               salted with the day, so they can't be linked across days),
//               one row per app and env, only to count unique visitors;
//               older days are deleted.
//   an_dim, an_visitor  the same, a row per key and per visitor, written
//               until 12 December 2026 (a row costs us $1 per million);
//               an_dim_all is an_dim and an_dims together, as an_dim's rows.
// No IP address, user agent or cookie is stored. Paths are stored without
// their query string, with id-like segments masked (cleanPath). Everything
// stored here can come from a visitor (paths, referrers): escape it when
// rendering, and wrap it as untrusted for the AI.
//
// Its only import (encode.ts) has none, so scripts/analytics-test.ts can run it in Node.
import { sha256Hex } from "../../platform/encode";

export const DAILY_RETENTION_DAYS = 90;
/** Distinct keys per app, env, day and kind (sources, pages, ...) */
export const MAX_KEYS_PER_DAY = 100;
/** Unique visitors counted per app, env and day (a bound on an_seen) */
export const MAX_VISITORS_PER_DAY = 20_000;
/** Hits buffered before the buffer is written at once */
export const MAX_HITS_PER_BATCH = 2_000;
/** Where keys beyond MAX_KEYS_PER_DAY are counted */
export const OTHER = "(other)";
/** Missing pages (404) kept per app, env and day; the rest is OTHER */
export const MAX_404_PATHS_PER_DAY = 50;
/** Kinds with fewer keys a day than MAX_KEYS_PER_DAY */
const KIND_CAP: Record<string, number> = { nf: MAX_404_PATHS_PER_DAY };
/** A missing page's visitor came with no referrer (an old bookmark, typed, an app) */
export const DIRECT = "(direct)";

/** AI crawlers and assistants, and the search engines whose index feeds AI
 *  answers: named in analytics (the "who reads my site" signal). kind
 *  "search" are search engines, shown apart. Matched case-insensitively
 *  against the user agent, first match wins, so longer names come before
 *  names they contain. Google-Extended and Applebot-Extended are robots.txt
 *  names (those companies crawl as Googlebot and Applebot), listed so a user
 *  agent that uses them is named. */
export const AI_AGENTS: { name: string; what: string; kind: "ai" | "search" }[] = [
  { name: "OAI-SearchBot", what: "OpenAI, for ChatGPT search", kind: "ai" },
  { name: "ChatGPT-User", what: "ChatGPT, opened for a user", kind: "ai" },
  { name: "GPTBot", what: "OpenAI, AI training", kind: "ai" },
  { name: "Claude-SearchBot", what: "Anthropic, for Claude search", kind: "ai" },
  { name: "Claude-User", what: "Claude, opened for a user", kind: "ai" },
  { name: "ClaudeBot", what: "Anthropic, AI training", kind: "ai" },
  { name: "anthropic-ai", what: "Anthropic", kind: "ai" },
  { name: "Perplexity-User", what: "Perplexity, opened for a user", kind: "ai" },
  { name: "PerplexityBot", what: "Perplexity search", kind: "ai" },
  { name: "Google-Extended", what: "Google, Gemini", kind: "ai" },
  { name: "Googlebot", what: "Google Search and AI Overviews", kind: "search" },
  { name: "Bingbot", what: "Bing Search and Copilot", kind: "search" },
  { name: "Applebot-Extended", what: "Apple, AI training", kind: "ai" },
  { name: "Applebot", what: "Apple, Siri and Spotlight", kind: "search" },
  { name: "CCBot", what: "Common Crawl, open data used for AI training", kind: "ai" },
  { name: "Bytespider", what: "ByteDance, AI training", kind: "ai" },
  { name: "Amazonbot", what: "Amazon, Alexa and AI", kind: "ai" },
  { name: "meta-externalagent", what: "Meta, AI training", kind: "ai" },
  { name: "DuckAssistBot", what: "DuckDuckGo, AI answers", kind: "ai" },
  { name: "cohere-ai", what: "Cohere", kind: "ai" },
  { name: "Diffbot", what: "Diffbot, data for AI", kind: "ai" },
  { name: "YouBot", what: "You.com, AI search", kind: "ai" }
];
const AI_LOWER = AI_AGENTS.map((a) => ({ ...a, lower: a.name.toLowerCase() }));

/** What an AI crawler or search engine is, for people ("" when unknown). */
export function aiAgentWhat(name: string): string {
  return AI_AGENTS.find((a) => a.name === name)?.what || "";
}

/** Other automated clients: crawlers, link previews (chat apps, social
 *  sites, Google's testing tools), scripts, monitors. */
const BOT_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|curl|wget|python|httpclient|headless|lighthouse|monitor|uptime|scan|fetch|whatsapp|google-inspectiontool|googleother|google-pagerenderer|mastodon|iframely|vkshare|skypeuripreview|okhttp|go-http-client|axios|java\//i;
const KNOWN_TOOLS =
  /(headlesschrome|lighthouse|whatsapp|google-inspectiontool|googleother|google-pagerenderer|mastodon|iframely|vkshare|skypeuripreview|python-requests|python|curl|wget|go-http-client|node-fetch|axios|okhttp|java|facebookexternalhit|embedly|slurp)/i;

export type Agent = "human" | "ai" | "search" | "bot";

/** Who made the request, from its user agent (never stored itself). */
export function classifyAgent(ua: string): { agent: Agent; name?: string } {
  const lower = ua.toLowerCase();
  for (const a of AI_LOWER) if (lower.includes(a.lower)) return { agent: a.kind, name: a.name };
  if (!ua) return { agent: "bot", name: "no user agent" };
  if (BOT_RE.test(ua)) {
    const m = ua.match(/([a-z0-9][a-z0-9._-]{0,30}(?:bot|crawler|spider|fetcher|scraper))/i) || ua.match(KNOWN_TOOLS);
    return { agent: "bot", name: m ? m[1].toLowerCase().slice(0, 32) : "other" };
  }
  return { agent: "human" };
}

export type AppEnv = "production" | "preview";
/** The company website's app name */
export const MAIN_APP = "site";

/** One request, as the DO counts it. */
export interface Hit {
  app: string;
  env: AppEnv;
  /** Path without the query string, id-like segments masked */
  path: string;
  status: number;
  /** Request method (for API calls) */
  method?: string;
  agent: Agent;
  /** AI crawler, search engine or bot name */
  name?: string;
  /** A human page view (counted as a view, with source and country) */
  view?: boolean;
  /** Daily anonymous visitor hash (views only) */
  visitor?: string;
  source?: string;
  country?: string;
  /** An app threw an uncaught exception */
  exception?: boolean;
  /** A form submission: a person's form POST answered with 2xx or 3xx */
  form?: boolean;
  /** An API call: a person's other POST/PUT/PATCH/DELETE answered 2xx/3xx */
  api?: boolean;
  /** A person's page load answered 404 (source: where they came from) */
  notFound?: boolean;
  /** When (ms) */
  at: number;
}

const DASHBOARD_REFERER = /^https?:\/\/(www\.)?openpolsia\.com(\/|$)/i;
const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** A ?ref= tag that analytics counts as a source (lowercase, 1-40 characters). */
export const isSourceTag = (tag: string): boolean => TAG_RE.test(tag);
const FORM_TYPE = /^\s*(application\/x-www-form-urlencoded|multipart\/form-data)\b/i;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** A path segment that identifies a person or a record rather than a page:
 *  an email address, a UUID, a long hex, number or token. */
function idLike(segment: string): boolean {
  let s = segment;
  try {
    s = decodeURIComponent(segment);
  } catch {}
  if (s.includes("@")) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (/^[0-9a-f]{16,}$/i.test(s)) return true;
  if (/^\d{5,}$/.test(s)) return true;
  // base64 / random tokens: long, and letters in both cases plus digits
  // (page slugs are lowercase words)
  return /^[A-Za-z0-9_\-+=]{20,}$/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s);
}

/** Path for storage: no query string, id-like segments as ":id", at most
 *  200 characters. */
export function cleanPath(pathname: string): string {
  const p = (pathname || "/")
    .split("/")
    .map((seg) => (seg && idLike(seg) ? ":id" : seg))
    .join("/");
  return p.length > 200 ? p.slice(0, 199) + "…" : p;
}

/** A path that is probably a page (no file extension, or .html). */
function pageLike(path: string): boolean {
  const last = path.split("/").pop() || "";
  return !last.includes(".") || /\.html?$/i.test(last);
}

/** Paths only vulnerability scanners ask for on an OpenPolsia app (no app
 *  here runs PHP, WordPress or a CGI, and dotfiles are never served):
 *  dotfiles and folders (/.env, /.git/config; /.well-known is real),
 *  WordPress, PHP, ASP, JSP and CGI paths, phpMyAdmin. */
const PROBE_ALWAYS =
  /(^|\/)\.(?!well-known(\/|$))[^/]|(^|\/)(wp-admin|wp-login|wp-content|wp-includes|wp-json|wordpress|cgi-bin|phpmyadmin)(\/|$|\.)|\.(php\d?|phtml|aspx?|ashx|jsp|jspa|cgi)$/i;
/** Paths scanners ask for that an app could in theory serve: a probe only
 *  when the app answered 4xx or 5xx (config files, backups, admin consoles of
 *  other software). */
const PROBE_FAILED =
  /\.(sql|bak|old|orig|swp|save|log|ya?ml|ini|conf|cfg|config|env|tar|t?gz|zip|rar|7z|py|sh|rb|pem|key)$|(^|\/)(vendor|actuator|server-status|server-info|owa|ecp|autodiscover|boaform|hnap1|solr|telescope|_ignition|_profiler|pma|myadmin|mysql|adminer|setup-config|remote\/login|geoserver|hudson|jenkins|manager\/html|console|druid|webui|sitecore|magento_version|cgi)(\/|$|\.)/i;

/** A scanner looking for a weak spot (not a visitor, not an error a visitor
 *  got): a request for a path in PROBE_ALWAYS, or one in PROBE_FAILED that
 *  failed. */
export function probeRequest(path: string, status: number): boolean {
  return PROBE_ALWAYS.test(path) || (status >= 400 && PROBE_FAILED.test(path));
}

/** The site that sent the visitor, or null for direct visits and own pages.
 *  A source tag in the link (?ref=x, added to links in post cards, or
 *  ?utm_source=x) wins over the Referer header, which many apps strip. */
export function referrerHost(request: Request): string | null {
  const url = new URL(request.url);
  for (const param of ["ref", "utm_source"]) {
    const tag = (url.searchParams.get(param) || "").trim().toLowerCase();
    if (TAG_RE.test(tag)) return tag;
  }
  const ref = request.headers.get("referer");
  if (!ref) return null;
  try {
    const host = new URL(ref).hostname.replace(/^www\./, "").toLowerCase();
    if (host === url.hostname.toLowerCase().replace(/^www\./, "")) return null;
    return host ? host.slice(0, 100) : null;
  } catch {
    return null;
  }
}

/** Where a person who got a 404 came from: the source (a ?ref= tag or
 *  another site), else the page of the same site that links to it (its
 *  path: a broken link there), else null (direct). */
export function notFoundFrom(request: Request): string | null {
  const src = referrerHost(request);
  if (src) return src;
  try {
    const ref = new URL(request.headers.get("referer") || "");
    const host = (h: string) => h.toLowerCase().replace(/^www\./, "");
    if (host(ref.hostname) === host(new URL(request.url).hostname)) return cleanPath(ref.pathname);
  } catch {}
  return null;
}

/** The ?ref= (or utm_source) tag of a form post: on its own address, else
 *  on the page it was sent from (the Referer, same site only), so a sign-up
 *  on the page a post linked to counts for that network (an_dim "fsrc"). */
export function refTagOf(request: Request): string | null {
  const url = new URL(request.url);
  const tagIn = (u: URL) => {
    for (const param of ["ref", "utm_source"]) {
      const tag = (u.searchParams.get(param) || "").trim().toLowerCase();
      if (TAG_RE.test(tag)) return tag;
    }
    return null;
  };
  const own = tagIn(url);
  if (own) return own;
  try {
    const ref = new URL(request.headers.get("referer") || "");
    return ref.hostname.toLowerCase() === url.hostname.toLowerCase() ? tagIn(ref) : null;
  } catch {
    return null;
  }
}

/**
 * The hit to count for a served request, or null when there is nothing to
 * count. Rules:
 * - prefetches and prerenders are never counted;
 * - people: a page view is a GET of a page (HTML, or a 304 for a page-like
 *   path) with a 2xx or 304 answer, loaded as a top-level page (not in the
 *   dashboard preview frame), not opened from the OpenPolsia dashboard; a
 *   form submission is a POST with a form body (urlencoded or multipart)
 *   answered 2xx/3xx; other POST/PUT/PATCH/DELETE answered 2xx/3xx are API
 *   calls; 4xx and 5xx are errors (per path); a page load (a GET loaded as
 *   a document, or of a page-like path) answered 404 is also a missing page,
 *   with where the person came from (notFoundFrom); anything else isn't
 *   counted;
 * - AI crawlers, search engines and other bots: GET and HEAD are counted
 *   per name (never as visitors); their errors only as one number;
 * - scanners (probeRequest: /.env, /wp-admin, ...; any method, any status,
 *   whatever the user agent says, AI crawlers and search engines aside) are
 *   counted as probes per path: never a view, a visitor, a bot request or
 *   an error a visitor got;
 * - an app crash is always counted.
 */
export function hitFrom(
  request: Request,
  response: { status: number; headers: Headers },
  app: string,
  env: AppEnv,
  opts: { exception?: boolean; country?: string | null; now?: number } = {}
): Hit | null {
  const h = request.headers;
  const purpose = h.get("sec-purpose") || h.get("purpose") || "";
  if (/prefetch|prerender/i.test(purpose)) return null;
  const status = response.status;
  if (status === 101) return null;
  const exception = !!opts.exception;
  const method = request.method.toUpperCase();
  const read = method === "GET" || method === "HEAD";
  const ok = status >= 200 && status < 400;
  const { agent, name } = classifyAgent(h.get("user-agent") || "");
  const path = cleanPath(new URL(request.url).pathname);
  const hit: Hit = { app, env, path, status, agent, at: opts.now ?? Date.now() };
  if (name) hit.name = name;
  if (exception) hit.exception = true;

  if (agent !== "ai" && agent !== "search" && probeRequest(path, status)) return hit;
  if (agent !== "human") {
    // Crawlers' reads; other bot requests only when they fail hard
    return read || status >= 500 || exception ? hit : null;
  }
  if (method === "POST" && ok && FORM_TYPE.test(h.get("content-type") || "")) {
    hit.form = true;
    const tag = refTagOf(request);
    if (tag) hit.source = tag;
    return hit;
  }
  if (WRITE_METHODS.has(method) && ok) {
    hit.api = true;
    hit.method = method;
    // A sign-up by API (POST /signup) keeps its post's ?ref= too
    const tag = method === "POST" && path === "/signup" ? refTagOf(request) : null;
    if (tag) hit.source = tag;
    return hit;
  }
  if (method === "GET" && ((status >= 200 && status < 300) || status === 304)) {
    const dest = h.get("sec-fetch-dest");
    const html = /^text\/html/i.test(response.headers.get("content-type") || "");
    const page = html || (status === 304 && pageLike(path));
    if (page && (!dest || dest === "document") && !DASHBOARD_REFERER.test(h.get("referer") || "")) {
      hit.view = true;
      const source = referrerHost(request);
      if (source) hit.source = source;
      // The visitor's country (request.cf.country at the edge, passed along
      // by the worker)
      const country = String(opts.country ?? (((request as any).cf?.country as string) || "")).toUpperCase();
      if (/^[A-Z0-9]{2}$/.test(country)) hit.country = country;
      return hit;
    }
  }
  if (method === "GET" && status === 404 && !DASHBOARD_REFERER.test(h.get("referer") || "")) {
    const dest = h.get("sec-fetch-dest");
    if (dest === "document" || (!dest && pageLike(path))) {
      hit.notFound = true;
      const from = notFoundFrom(request);
      if (from) hit.source = from;
    }
  }
  return status >= 400 || exception ? hit : null;
}

// ---------- DO side: storage and aggregation ----------

/** The part of the DO's SqlStorage used here (also a Node shim in tests). */
export interface Sql {
  exec(query: string, ...bindings: any[]): Iterable<any> & { toArray(): any[] };
}

const COUNTERS = ["views", "visitors", "forms", "api", "ai", "search", "bots", "e4", "e5", "berr", "exc", "probes"] as const;
export type Counter = (typeof COUNTERS)[number];
export type Counters = Record<Counter, number>;
const COUNTER_COLS = COUNTERS.map((c) => `${c} INTEGER NOT NULL DEFAULT 0`).join(", ");

export const ANALYTICS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS an_day (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, ${COUNTER_COLS}, PRIMARY KEY (app, env, day));
  CREATE TABLE IF NOT EXISTS an_dim (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (app, env, day, kind, key));
  CREATE TABLE IF NOT EXISTS an_dims (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, m TEXT NOT NULL, PRIMARY KEY (app, env, day));
  CREATE TABLE IF NOT EXISTS an_seen (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, hashes TEXT NOT NULL, PRIMARY KEY (app, env, day));
  CREATE VIEW IF NOT EXISTS an_dim_all AS SELECT app, env, day, kind, key, n FROM an_dim
    UNION ALL SELECT d.app, d.env, d.day, k.key AS kind, e.key AS key, e.value AS n FROM an_dims d, json_each(d.m) k, json_each(k.value) e;
  CREATE TABLE IF NOT EXISTS an_visitor (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (app, env, day, hash));
  CREATE TABLE IF NOT EXISTS an_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;
const ANALYTICS_TABLES = ["an_day", "an_dims", "an_seen", "an_dim", "an_visitor"];
/** Characters kept of a visitor's hash (64 bits) */
const SEEN_CHARS = 16;

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayBefore = (ms: number, days: number) => isoDay(ms - days * 86400000);

function meta(sql: Sql, k: string): string | null {
  return (sql.exec("SELECT v FROM an_meta WHERE k = ?", k).toArray()[0] as any)?.v ?? null;
}
function setMeta(sql: Sql, k: string, v: string) {
  sql.exec("INSERT INTO an_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
}

/** Create the tables, and add counters that came later to an_day. */
export function ensureAnalytics(sql: Sql) {
  sql.exec(ANALYTICS_TABLES_SQL);
  for (const c of COUNTERS) {
    try {
      // Read the result: an open cursor would block the ALTER TABLE
      sql.exec(`SELECT ${c} FROM an_day LIMIT 1`).toArray();
    } catch {
      sql.exec(`ALTER TABLE an_day ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
    }
  }
}

/** Anonymous visitor id: a hash of IP + browser that changes every day, so
 *  visits can be counted without cookies and can't be linked across days. */
export async function visitorHash(request: Request, companyId: string, pepper: string): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = request.headers.get("user-agent") || "";
  const day = new Date().toISOString().slice(0, 10);
  return (await sha256Hex(`${pepper}|${companyId}|${day}|${ip}|${ua}`)).slice(0, 32);
}

/** The headline numbers of one app's live version for the last `days` days
 *  (UTC, today included), for the AI's prompt: the totals, the top 5
 *  sources and the top 3 AI crawlers. */
export function recentTotals(sql: Sql, app: string, days: number, now = Date.now()) {
  const from = dayBefore(now, days - 1);
  const top = dimCounts(sql, app, "production", from);
  return {
    ...totals(sql, app, "production", from, isoDay(now)),
    sources: top("src", 5),
    aiCrawlers: top("ai", 3)
  };
}

/** Drop what is past retention (at most once per UTC day, unless forced). */
export function pruneAnalytics(sql: Sql, now = Date.now(), force = false) {
  const today = isoDay(now);
  if (!force && meta(sql, "pruned_day") === today) return;
  const oldestDay = dayBefore(now, DAILY_RETENTION_DAYS - 1);
  sql.exec("DELETE FROM an_day WHERE day < ?", oldestDay);
  sql.exec("DELETE FROM an_dim WHERE day < ?", oldestDay);
  sql.exec("DELETE FROM an_dims WHERE day < ?", oldestDay);
  sql.exec("DELETE FROM an_seen WHERE day < ?", today);
  sql.exec("DELETE FROM an_visitor WHERE day < ?", today);
  setMeta(sql, "pruned_day", today);
}

/** An app name as apps.ts allows it (the main site is "site"). */
export function validAnalyticsApp(name: unknown): name is string {
  return typeof name === "string" && /^[a-z0-9-]{2,30}$/.test(name) && !name.includes("--") && !name.startsWith("-") && !name.endsWith("-");
}
export function validEnv(env: unknown): env is AppEnv {
  return env === "production" || env === "preview";
}

const str = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : undefined);
const AGENTS = new Set(["human", "ai", "search", "bot"]);

/** A hit checked again (it carries visitor-made strings). */
function sanitize(raw: any, now: number): Hit | null {
  if (!raw || typeof raw !== "object" || !validAnalyticsApp(raw.app) || !validEnv(raw.env)) return null;
  const status = Number(raw.status);
  if (!Number.isInteger(status) || status < 100 || status > 599) return null;
  const agent: Agent = AGENTS.has(raw.agent) ? raw.agent : "human";
  const human = agent === "human";
  let at = Number(raw.at);
  // Hits are counted within seconds; anything else counts as now
  if (!Number.isFinite(at) || at > now + 60_000 || at < now - 3600_000) at = now;
  const country = str(raw.country, 2);
  const visitor = str(raw.visitor, 64);
  const method = str(raw.method, 10);
  return {
    app: raw.app,
    env: raw.env,
    path: cleanPath(str(raw.path, 400) || "/"),
    status,
    method: method && /^[A-Z]+$/.test(method) ? method : undefined,
    agent,
    name: human ? undefined : str(raw.name, 40) || "other",
    view: human && raw.view === true,
    visitor: visitor && /^[0-9a-f]+$/.test(visitor) ? visitor : undefined,
    source: str(raw.source, 100),
    country: country && /^[A-Z0-9]{2}$/.test(country) ? country : undefined,
    exception: raw.exception === true,
    form: human && raw.form === true,
    api: human && raw.api === true,
    notFound: human && raw.notFound === true && status === 404,
    at
  };
}

const SEP = "\u0001";

/**
 * Hits counted in memory and written at once (flush): per app, env and day
 * a row of counters, one of counts per key and one of visitors. Unique
 * visitors are checked at flush time against an_seen.
 */
export class AnalyticsBuffer {
  private counters = new Map<string, Counters>();
  private dims = new Map<string, number>();
  private visitors = new Map<string, Set<string>>();
  /** Hits waiting to be written */
  size = 0;

  /** Count one hit in memory; false when it isn't valid. */
  add(raw: unknown, now = Date.now()): boolean {
    const h = sanitize(raw, now);
    if (!h) return false;
    this.size++;
    const day = isoDay(h.at);
    const group = h.app + SEP + h.env + SEP + day;
    let c = this.counters.get(group);
    if (!c) this.counters.set(group, (c = { views: 0, visitors: 0, forms: 0, api: 0, ai: 0, search: 0, bots: 0, e4: 0, e5: 0, berr: 0, exc: 0, probes: 0 }));
    const dim = (kind: string, key: string) => {
      const k = group + SEP + kind + SEP + key;
      this.dims.set(k, (this.dims.get(k) || 0) + 1);
    };
    if (h.exception) c.exc++;
    if (h.agent !== "ai" && h.agent !== "search" && probeRequest(h.path, h.status)) {
      c.probes++;
      dim("probe", h.path);
      return true;
    }
    if (h.agent !== "human") {
      c[h.agent === "ai" ? "ai" : h.agent === "search" ? "search" : "bots"]++;
      if (h.status >= 400) c.berr++;
      if (h.name) dim(h.agent, h.name);
      if (h.agent === "ai" && h.name) dim("aipage", `${h.name} ${h.path}`);
      return true;
    }
    if (h.view) {
      c.views++;
      if (h.visitor) {
        let set = this.visitors.get(group);
        if (!set) this.visitors.set(group, (set = new Set()));
        set.add(h.visitor);
      }
      dim("page", h.path);
      if (h.source) dim("src", h.source);
      if (h.country) dim("country", h.country);
    } else if (h.form) {
      c.forms++;
      dim("form", h.path);
      // Sign-ups per source (the ?ref= of the page it came from)
      if (h.source) dim("fsrc", h.source);
    } else if (h.api) {
      c.api++;
      dim("api", `${h.method || "POST"} ${h.path}`);
      if (h.source) dim("fsrc", h.source);
    }
    if (h.status >= 400) {
      c[h.status >= 500 ? "e5" : "e4"]++;
      dim("err", `${h.status} ${h.path}`);
    }
    if (h.notFound) {
      dim("nf", h.path);
      // A path has no spaces (it is a URL's); the source none either
      dim("nfref", `${h.path} ${(h.source || DIRECT).replace(/\s+/g, "")}`);
    }
    if (h.exception) dim("exc", h.path);
    return true;
  }

  /** An app is deleted: what it counted isn't written anymore. */
  drop(app: string) {
    for (const m of [this.counters, this.dims, this.visitors]) for (const k of m.keys()) if (k.startsWith(app + SEP)) m.delete(k);
    if (!this.counters.size) this.size = 0;
  }

  /** Write everything counted so far; returns how many hits were written. */
  flush(sql: Sql, now = Date.now()): number {
    pruneAnalytics(sql, now);
    if (!this.size) return 0;
    const counters = this.counters, dims = this.dims, visitors = this.visitors, n = this.size;
    this.counters = new Map();
    this.dims = new Map();
    this.visitors = new Map();
    this.size = 0;

    for (const [group, c] of counters) {
      const [app, env, day] = group.split(SEP);
      const hashes = visitors.get(group);
      if (hashes) {
        c.visitors += newVisitors(sql, app, env, day, hashes);
      }
      sql.exec(
        `INSERT INTO an_day (app, env, day, ${COUNTERS.join(", ")}) VALUES (?, ?, ?, ${COUNTERS.map(() => "?").join(", ")})
         ON CONFLICT(app, env, day) DO UPDATE SET ${COUNTERS.map((k) => `${k} = ${k} + excluded.${k}`).join(", ")}`,
        app,
        env,
        day,
        ...COUNTERS.map((k) => c[k])
      );
    }

    const byGroup = new Map<string, [kind: string, key: string, add: number][]>();
    for (const [k, add] of dims) {
      const [app, env, day, kind, ...rest] = k.split(SEP);
      const group = [app, env, day].join(SEP);
      const list = byGroup.get(group) || [];
      list.push([kind, rest.join(SEP), add]);
      byGroup.set(group, list);
    }
    for (const [group, list] of byGroup) {
      const [app, env, day] = group.split(SEP);
      const row = sql.exec("SELECT m FROM an_dims WHERE app = ? AND env = ? AND day = ?", app, env, day).toArray()[0] as { m: string } | undefined;
      const m = new Map<string, Map<string, number>>(Object.entries(JSON.parse(row?.m || "{}") as Record<string, Record<string, number>>).map(([kind, keys]) => [kind, new Map(Object.entries(keys))]));
      for (const [kind, key, add] of list) {
        let keys = m.get(kind);
        if (!keys) m.set(kind, (keys = new Map()));
        const at = keys.has(key) || keys.size < (KIND_CAP[kind] ?? MAX_KEYS_PER_DAY) ? key : OTHER;
        keys.set(at, (keys.get(at) || 0) + add);
      }
      sql.exec(
        "INSERT INTO an_dims (app, env, day, m) VALUES (?, ?, ?, ?) ON CONFLICT(app, env, day) DO UPDATE SET m = excluded.m",
        app,
        env,
        day,
        // Object.fromEntries defines keys (a path may be named __proto__)
        JSON.stringify(Object.fromEntries([...m].map(([kind, keys]) => [kind, Object.fromEntries(keys)])))
      );
    }
    return n;
  }
}

/** How many of these visitors are new today, and remember them. */
function newVisitors(sql: Sql, app: string, env: string, day: string, hashes: Set<string>): number {
  const row = sql.exec("SELECT hashes FROM an_seen WHERE app = ? AND env = ? AND day = ?", app, env, day).toArray()[0] as { hashes: string } | undefined;
  const seen = new Set<string>(row?.hashes.match(/.{16}/g) || []);
  // The day this replaced an_visitor: its visitors were counted
  if (!row) for (const r of sql.exec("SELECT hash FROM an_visitor WHERE app = ? AND env = ? AND day = ?", app, env, day).toArray() as { hash: string }[]) seen.add(seenAs(r.hash));
  const before = seen.size;
  for (const hash of hashes) {
    if (seen.size >= MAX_VISITORS_PER_DAY) break;
    seen.add(seenAs(hash));
  }
  if (seen.size > before) sql.exec("INSERT INTO an_seen (app, env, day, hashes) VALUES (?, ?, ?, ?) ON CONFLICT(app, env, day) DO UPDATE SET hashes = excluded.hashes", app, env, day, [...seen].join(""));
  return seen.size - before;
}
const seenAs = (hash: string) => hash.slice(0, SEEN_CHARS).padEnd(SEEN_CHARS, "0");

/** Add hits and write them at once (tests, small batches). */
export function applyHits(sql: Sql, hits: unknown[], now = Date.now()): number {
  const b = new AnalyticsBuffer();
  let n = 0;
  for (const h of hits.slice(0, MAX_HITS_PER_BATCH)) if (b.add(h, now)) n++;
  b.flush(sql, now);
  return n;
}

/** Delete analytics data: of one app (both environments), or everything. */
export function clearAnalytics(sql: Sql, app?: string) {
  for (const t of ANALYTICS_TABLES) {
    if (app) sql.exec(`DELETE FROM ${t} WHERE app = ?`, app);
    else sql.exec(`DELETE FROM ${t}`);
  }
}

// ---------- Reading ----------

/** Visits (src) and sign-ups (fsrc) per source tag over the last `days`
 *  days, every app, live only: what each network's posts brought
 *  (social-posts.ts, ?ref=<network>). */
export function sourceCounts(sql: Sql, tags: readonly string[], days: number, now = Date.now()): Record<string, { clicks: number; signups: number }> {
  const out: Record<string, { clicks: number; signups: number }> = Object.fromEntries(tags.map((t) => [t, { clicks: 0, signups: 0 }]));
  if (!tags.length) return out;
  try {
    const rows = sql
      .exec(
        `SELECT kind, key, SUM(n) AS n FROM an_dim_all WHERE env = 'production' AND kind IN ('src', 'fsrc') AND day >= ? AND key IN (${tags.map(() => "?").join(", ")}) GROUP BY kind, key`,
        isoDay(now - (Math.max(1, days) - 1) * 86400000),
        ...tags
      )
      .toArray();
    for (const r of rows as any[]) {
      const o = out[String(r.key)];
      if (o) o[r.kind === "src" ? "clicks" : "signups"] += Number(r.n) || 0;
    }
  } catch {}
  return out;
}

/** The company's production totals per UTC day since `from` (YYYY-MM-DD),
 *  over all its apps: humans' unique visitors (each app's, that day) and
 *  form submissions, with sign-ups posted by script (a POST /signup that
 *  isn't a form post: counted as an API call, an_dim "api"; a hit is one or
 *  the other, never both). What /dashboard shows (company-do.ts
 *  syncTraffic). */
export function trafficDays(sql: Sql, from: string): { day: string; visitors: number; forms: number }[] {
  const out = new Map<string, { day: string; visitors: number; forms: number }>();
  for (const r of sql.exec(`SELECT day, COALESCE(SUM(visitors), 0) AS visitors, COALESCE(SUM(forms), 0) AS forms FROM an_day WHERE env = 'production' AND day >= ? GROUP BY day`, from).toArray() as any[])
    out.set(String(r.day), { day: String(r.day), visitors: Number(r.visitors) || 0, forms: Number(r.forms) || 0 });
  for (const r of sql.exec(`SELECT day, SUM(n) AS n FROM an_dim_all WHERE env = 'production' AND kind = 'api' AND key = 'POST /signup' AND day >= ? GROUP BY day`, from).toArray() as any[]) {
    const d = out.get(String(r.day));
    if (d) d.forms += Number(r.n) || 0;
  }
  return [...out.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

const SUMS = COUNTERS.map((k) => `COALESCE(SUM(${k}), 0) AS ${k}`).join(", ");
const pick = (r: any): Counters => Object.fromEntries(COUNTERS.map((k) => [k, Number(r?.[k]) || 0])) as Counters;

function totals(sql: Sql, app: string, env: AppEnv, from: string, to: string): Counters {
  return pick(sql.exec(`SELECT ${SUMS} FROM an_day WHERE app = ? AND env = ? AND day >= ? AND day <= ?`, app, env, from, to).toArray()[0]);
}

/** Every kind's keys since `from`, most first. Read once for all kinds: a
 *  busy day's row is a big one. */
function dimCounts(sql: Sql, app: string, env: AppEnv, from: string): (kind: string, limit: number) => { key: string; n: number }[] {
  const kinds = new Map<string, { key: string; n: number }[]>();
  for (const r of sql.exec("SELECT kind, key, SUM(n) AS n FROM an_dim_all WHERE app = ? AND env = ? AND day >= ? GROUP BY kind, key ORDER BY n DESC, key ASC", app, env, from).toArray() as any[]) {
    const list = kinds.get(r.kind);
    const row = { key: String(r.key), n: Number(r.n) };
    if (list) list.push(row);
    else kinds.set(r.kind, [row]);
  }
  return (kind, limit) => (kinds.get(kind) || []).slice(0, limit);
}

export interface AnalyticsSummary {
  app: string;
  env: AppEnv;
  days: number;
  from: string;
  to: string;
  totals: Counters;
  /** The same numbers for the period just before (for comparison) */
  previous: Counters;
  /** A day reached MAX_VISITORS_PER_DAY: show visitors as "N+" */
  visitorsCapped: boolean;
  /** Every day of the period, oldest first */
  series: ({ day: string } & Counters)[];
  sources: { key: string; n: number }[];
  pages: { key: string; n: number }[];
  countries: { key: string; n: number }[];
  /** Form submissions per path */
  forms: { key: string; n: number }[];
  /** API calls per "<METHOD> <path>" */
  apiCalls: { key: string; n: number }[];
  ai: { name: string; what: string; n: number; pages: { path: string; n: number }[] }[];
  search: { name: string; what: string; n: number }[];
  bots: { key: string; n: number }[];
  /** Errors people got, 4xx and 5xx per path (bots' errors are only
   *  counted: totals.berr; scanners' probes are never errors). The errors
   *  that matter are the 5xx (totals.e5, crashes included: a crash is a
   *  500); a 4xx is mostly a missing page. */
  errors: { status: number | null; path: string; n: number }[];
  /** Paths scanners probed (probeRequest), with totals.probes */
  probes: { key: string; n: number }[];
  /** Paths where a person's request crashed the app */
  exceptions: { key: string; n: number }[];
  /** Pages people asked for that answered 404 (bots and scanners never),
   *  most first, with where most of them came from (notFoundFrom; DIRECT:
   *  no referrer) and how many came from there */
  notFound: { path: string; n: number; from: string; fromN: number }[];
}

/** Numbers of one app environment for the last `days` days (UTC, today included). */
export function analyticsSummary(sql: Sql, app: string, env: AppEnv, days: number, now = Date.now(), limit = 10): AnalyticsSummary {
  days = Math.max(1, Math.min(DAILY_RETENTION_DAYS, Math.floor(days) || 7));
  const to = isoDay(now);
  const from = dayBefore(now, days - 1);
  const prevTo = dayBefore(now, days);
  const prevFrom = dayBefore(now, 2 * days - 1);

  const byDay = new Map<string, any>();
  for (const r of sql.exec(`SELECT day, ${COUNTERS.join(", ")} FROM an_day WHERE app = ? AND env = ? AND day >= ? AND day <= ?`, app, env, from, to).toArray()) {
    byDay.set(String(r.day), r);
  }
  const series = Array.from({ length: days }, (_, i) => {
    const day = dayBefore(now, days - 1 - i);
    return { day, ...pick(byDay.get(day)) };
  });

  const top = dimCounts(sql, app, env, from);
  const aiPages = new Map<string, { path: string; n: number }[]>();
  for (const r of top("aipage", 200)) {
    const i = r.key.indexOf(" ");
    const name = i === -1 ? r.key : r.key.slice(0, i);
    const list = aiPages.get(name) || [];
    if (list.length < 5) list.push({ path: i === -1 ? OTHER : r.key.slice(i + 1), n: r.n });
    aiPages.set(name, list);
  }

  return {
    app,
    env,
    days,
    from,
    to,
    totals: totals(sql, app, env, from, to),
    previous: totals(sql, app, env, prevFrom, prevTo),
    visitorsCapped: series.some((d) => d.visitors >= MAX_VISITORS_PER_DAY),
    series,
    sources: top("src", limit),
    pages: top("page", limit),
    countries: top("country", limit),
    forms: top("form", limit),
    apiCalls: top("api", limit),
    ai: top("ai", 30).map((r) => ({ name: r.key, what: aiAgentWhat(r.key), n: r.n, pages: aiPages.get(r.key) || [] })),
    search: top("search", 10).map((r) => ({ name: r.key, what: aiAgentWhat(r.key), n: r.n })),
    bots: top("bot", limit),
    // Days counted before probes were told apart have probes among the
    // errors: left out here
    errors: top("err", limit * 3)
      .map((r) => {
        const m = r.key.match(/^(\d{3}) (.*)$/);
        return m ? { status: Number(m[1]), path: m[2], n: r.n } : { status: null, path: r.key, n: r.n };
      })
      .filter((e) => !probeRequest(e.path, e.status ?? 400))
      .slice(0, limit),
    exceptions: top("exc", limit),
    probes: top("probe", limit),
    notFound: notFoundOf(top("nf", limit + 1), top("nfref", 1000)).slice(0, limit)
  };
}

/** Missing pages with their top source, from the nf and nfref keys (most first). */
function notFoundOf(paths: { key: string; n: number }[], refs: { key: string; n: number }[]): AnalyticsSummary["notFound"] {
  const best = new Map<string, { from: string; n: number }>();
  for (const r of refs) {
    const i = r.key.indexOf(" ");
    if (i === -1) continue;
    const path = r.key.slice(0, i);
    if (!best.has(path)) best.set(path, { from: r.key.slice(i + 1), n: r.n });
  }
  return paths.filter((p) => p.key !== OTHER).map((p) => ({ path: p.key, n: p.n, from: best.get(p.key)?.from || DIRECT, fromN: best.get(p.key)?.n || 0 }));
}

/** The live app's missing pages (404s people got) over the last `days`
 *  days, most first: what testApp and promoteApp check redirects against.
 *  Empty when nothing was counted (or the tables aren't there yet). */
export function notFoundPaths(sql: Sql, app: string, days: number, now = Date.now(), limit = 200): { path: string; n: number }[] {
  try {
    return (
      sql
        .exec("SELECT key, SUM(n) AS n FROM an_dim_all WHERE app = ? AND env = 'production' AND kind = 'nf' AND day >= ? GROUP BY key ORDER BY n DESC, key ASC LIMIT ?", app, dayBefore(now, days - 1), limit)
        .toArray() as any[]
    )
      .filter((r) => r.key !== OTHER)
      .map((r) => ({ path: String(r.key), n: Number(r.n) || 0 }));
  } catch {
    return [];
  }
}

/** Totals per app and environment for the admin API (7 and 30 days). */
export function analyticsTotals(sql: Sql, now = Date.now()) {
  const to = isoDay(now);
  const out: { app: string; env: AppEnv; last7: Counters; last30: Counters }[] = [];
  const rows = sql.exec("SELECT DISTINCT app, env FROM an_day WHERE day >= ? ORDER BY app, env", dayBefore(now, 29)).toArray() as any[];
  for (const r of rows) {
    out.push({ app: r.app, env: r.env, last7: totals(sql, r.app, r.env, dayBefore(now, 6), to), last30: totals(sql, r.app, r.env, dayBefore(now, 29), to) });
  }
  return out;
}
