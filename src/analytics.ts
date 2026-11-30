// Analytics for company apps (the company website is the main app, "site"),
// on by default and cookie-less.
//
// One counting path: the worker resolves every company request to (app, env)
// (resolveCompanyHost: the subdomain is app "site", <app>--<slug> hosts and
// custom domains their app) and forwards it to the company DO, which serves
// it and then reports it to onServed (company-do.ts). There, in
// ctx.waitUntil after the response is known, it becomes a Hit (hitFrom) and
// is added to aggregates (applyHits); no row per request is kept, and
// counting never needs another call. Everything is keyed by app name and
// environment (production, preview).
//
// Storage (company DO SQLite), aggregates with bounded retention:
//   an_day      per app, env and UTC day: human page views, unique visitors,
//               form submissions, AI crawler and other bot requests, 4xx,
//               5xx, app exceptions (kept DAILY_RETENTION_DAYS days)
//   an_hour     the same counters per UTC hour (kept HOURLY_RETENTION_HOURS)
//   an_dim      per app, env, day, kind and key a count: sources (src), pages
//               (page), countries (country), form submissions (form, path),
//               AI crawlers (ai), the pages each AI crawler read (aipage,
//               "<name> <path>"), other bots (bot), errors (err, "<status>
//               <path>"), app exceptions (exc). At most
//               MAX_KEYS_PER_DAY keys per app, env, day and kind; the rest is
//               counted under OTHER. Kept DAILY_RETENTION_DAYS days.
//   an_visitor  today's anonymous visitor hashes (see visitorHash in site.ts:
//               salted with the day, so they can't be linked across days),
//               only to count unique visitors; older days are deleted.
// No IP address, user agent or cookie is stored. Paths are stored without
// their query string. Everything stored here can come from a visitor
// (paths, referrers, bot names): escape it when rendering, and tell the AI
// it is data, not instructions.
//
// This file has no imports, so scripts/analytics-test.ts can run it in Node.

export const DAILY_RETENTION_DAYS = 90;
export const HOURLY_RETENTION_HOURS = 48;
/** Distinct keys per app, env, day and kind (sources, pages, ...) */
export const MAX_KEYS_PER_DAY = 100;
/** Unique visitors counted per app, env and day (a bound on an_visitor rows) */
export const MAX_VISITORS_PER_DAY = 20_000;
/** Hits accepted in one applyHits call */
export const MAX_HITS_PER_BATCH = 100;
/** Where keys beyond MAX_KEYS_PER_DAY are counted */
export const OTHER = "(other)";

/** AI crawlers and assistants, and the search engines whose index feeds AI
 *  answers: named separately in analytics (the "who reads my site" signal).
 *  Matched case-insensitively against the user agent, first match wins, so
 *  longer names come before names they contain. Google-Extended and
 *  Applebot-Extended are robots.txt names (those companies crawl as
 *  Googlebot and Applebot), listed so a user agent that uses them is named. */
export const AI_AGENTS: { name: string; what: string }[] = [
  { name: "OAI-SearchBot", what: "OpenAI, for ChatGPT search" },
  { name: "ChatGPT-User", what: "ChatGPT, opened for a user" },
  { name: "GPTBot", what: "OpenAI, AI training" },
  { name: "Claude-SearchBot", what: "Anthropic, for Claude search" },
  { name: "Claude-User", what: "Claude, opened for a user" },
  { name: "ClaudeBot", what: "Anthropic, AI training" },
  { name: "anthropic-ai", what: "Anthropic" },
  { name: "Perplexity-User", what: "Perplexity, opened for a user" },
  { name: "PerplexityBot", what: "Perplexity search" },
  { name: "Google-Extended", what: "Google, Gemini" },
  { name: "Googlebot", what: "Google Search and AI Overviews" },
  { name: "Bingbot", what: "Bing Search and Copilot" },
  { name: "Applebot-Extended", what: "Apple, AI training" },
  { name: "Applebot", what: "Apple, Siri and Spotlight" },
  { name: "CCBot", what: "Common Crawl, open data used for AI training" },
  { name: "Bytespider", what: "ByteDance, AI training" },
  { name: "Amazonbot", what: "Amazon, Alexa and AI" },
  { name: "meta-externalagent", what: "Meta, AI training" },
  { name: "DuckAssistBot", what: "DuckDuckGo, AI answers" },
  { name: "cohere-ai", what: "Cohere" },
  { name: "Diffbot", what: "Diffbot, data for AI" },
  { name: "YouBot", what: "You.com, AI search" }
];
const AI_LOWER = AI_AGENTS.map((a) => ({ ...a, lower: a.name.toLowerCase() }));

/** What an AI crawler is, for people ("" when unknown). */
export function aiAgentWhat(name: string): string {
  return AI_AGENTS.find((a) => a.name === name)?.what || "";
}

/** Other automated clients: crawlers, link previews, scripts, monitors. */
const BOT_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|curl|wget|python|httpclient|headless|lighthouse|monitor|uptime|scan|fetch/i;
const KNOWN_TOOLS = /(headlesschrome|lighthouse|python-requests|python|curl|wget|go-http-client|node-fetch|axios|okhttp|java|facebookexternalhit|embedly|slurp)/i;

export type Agent = "human" | "ai" | "bot";

/** Who made the request, from its user agent (never stored itself). */
export function classifyAgent(ua: string): { agent: Agent; name?: string } {
  const lower = ua.toLowerCase();
  for (const a of AI_LOWER) if (lower.includes(a.lower)) return { agent: "ai", name: a.name };
  if (!ua) return { agent: "bot", name: "no user agent" };
  if (BOT_RE.test(ua)) {
    const m = ua.match(/([a-z0-9][a-z0-9._-]{0,30}(?:bot|crawler|spider|fetcher|scraper))/i) || ua.match(KNOWN_TOOLS);
    return { agent: "bot", name: m ? m[1].toLowerCase().slice(0, 32) : "other" };
  }
  return { agent: "human" };
}

/** One request, as the DO counts it. */
export type AppEnv = "production" | "preview";
/** The company website's app name */
export const MAIN_APP = "site";

export interface Hit {
  app: string;
  env: AppEnv;
  /** Path without the query string */
  path: string;
  status: number;
  agent: Agent;
  /** AI crawler or bot name */
  name?: string;
  /** A human page view (counted as a view, with source and country) */
  view?: boolean;
  /** Daily anonymous visitor hash (views only; added by the worker) */
  visitor?: string;
  source?: string;
  country?: string;
  /** An app threw an uncaught exception */
  exception?: boolean;
  /** A form submission: a human POST answered with 2xx or 3xx */
  form?: boolean;
  /** When (ms) */
  at: number;
}

const DASHBOARD_REFERER = /^https?:\/\/(www\.)?openpolsia\.com(\/|$)/i;
const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** Path for storage: no query string, at most 200 characters. */
export function cleanPath(pathname: string): string {
  const p = pathname || "/";
  return p.length > 200 ? p.slice(0, 199) + "…" : p;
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

/**
 * The hit to count for a served request, or null when there is nothing to
 * count. Rules:
 * - prefetches and prerenders are never counted;
 * - GET and HEAD count; a POST by a person answered with 2xx or 3xx is a
 *   form submission (per path; the app's own data isn't read); other
 *   requests count only when the response is a 5xx or the app threw;
 * - a human page view is a GET of an HTML page with a 2xx or 304 answer,
 *   loaded as a top-level page (not in the dashboard preview frame), not
 *   opened from the OpenPolsia dashboard;
 * - other human requests count only as errors (4xx, 5xx);
 * - AI crawlers and other bots are counted on their own, never as visitors.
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
  const read = request.method === "GET" || request.method === "HEAD";
  const { agent, name } = classifyAgent(h.get("user-agent") || "");
  const form = request.method === "POST" && agent === "human" && status >= 200 && status < 400;
  if (!read && !form && status < 500 && !exception) return null;

  const hit: Hit = { app, env, path: cleanPath(new URL(request.url).pathname), status, agent, at: opts.now ?? Date.now() };
  if (name) hit.name = name;
  if (exception) hit.exception = true;
  if (form) hit.form = true;

  if (agent === "human" && !form) {
    const dest = h.get("sec-fetch-dest");
    const html = /^text\/html/i.test(response.headers.get("content-type") || "");
    const ok = (status >= 200 && status < 300) || status === 304;
    if (request.method === "GET" && html && ok && (!dest || dest === "document") && !DASHBOARD_REFERER.test(h.get("referer") || "")) {
      hit.view = true;
      const source = referrerHost(request);
      if (source) hit.source = source;
      // The visitor's country (request.cf.country at the edge, passed along
      // by the worker)
      const country = String(opts.country ?? (((request as any).cf?.country as string) || "")).toUpperCase();
      if (/^[A-Z0-9]{2}$/.test(country)) hit.country = country;
    } else if (status < 400 && !exception) {
      return null;
    }
  }
  return hit;
}

// ---------- DO side: storage and aggregation ----------

/** The part of the DO's SqlStorage used here (also a Node shim in tests). */
export interface Sql {
  exec(query: string, ...bindings: any[]): Iterable<any> & { toArray(): any[] };
}

const COUNTERS = ["views", "visitors", "forms", "ai", "bots", "e4", "e5", "exc"] as const;
export type Counters = Record<(typeof COUNTERS)[number], number>;
const COUNTER_COLS = COUNTERS.map((c) => `${c} INTEGER NOT NULL DEFAULT 0`).join(", ");

export const ANALYTICS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS an_day (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, ${COUNTER_COLS}, PRIMARY KEY (app, env, day));
  CREATE TABLE IF NOT EXISTS an_hour (app TEXT NOT NULL, env TEXT NOT NULL, hour TEXT NOT NULL, ${COUNTER_COLS}, PRIMARY KEY (app, env, hour));
  CREATE TABLE IF NOT EXISTS an_dim (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (app, env, day, kind, key));
  CREATE TABLE IF NOT EXISTS an_visitor (app TEXT NOT NULL, env TEXT NOT NULL, day TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (app, env, day, hash));
  CREATE TABLE IF NOT EXISTS an_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;
const ANALYTICS_TABLES = ["an_day", "an_hour", "an_dim", "an_visitor"];

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const isoHour = (ms: number) => new Date(ms).toISOString().slice(0, 13);
const dayBefore = (ms: number, days: number) => isoDay(ms - days * 86400000);

function meta(sql: Sql, k: string): string | null {
  return (sql.exec("SELECT v FROM an_meta WHERE k = ?", k).toArray()[0] as any)?.v ?? null;
}
function setMeta(sql: Sql, k: string, v: string) {
  sql.exec("INSERT INTO an_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
}

/** Create the tables, and once move the website numbers of the earlier
 *  site_day / site_ref tables (views, visitors, sources) into them, as app
 *  "site". site_day keeps its sign-up column; its views and visitors aren't
 *  written anymore. */
export function ensureAnalytics(sql: Sql, now = Date.now()) {
  sql.exec(ANALYTICS_TABLES_SQL);
  if (meta(sql, "migrated_site")) return;
  const have = new Set(
    sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('site_day', 'site_ref', 'site_visitor')").toArray().map((r: any) => r.name)
  );
  const since = dayBefore(now, DAILY_RETENTION_DAYS - 1);
  if (have.has("site_day")) {
    sql.exec(
      `INSERT INTO an_day (app, env, day, views, visitors) SELECT ?, 'production', day, views, visitors FROM site_day WHERE day >= ? AND (views > 0 OR visitors > 0)
       ON CONFLICT(app, env, day) DO UPDATE SET views = views + excluded.views, visitors = visitors + excluded.visitors`,
      MAIN_APP,
      since
    );
  }
  if (have.has("site_ref")) {
    sql.exec(
      `INSERT INTO an_dim (app, env, day, kind, key, n) SELECT ?, 'production', day, 'src', host, n FROM site_ref WHERE day >= ?
       ON CONFLICT(app, env, day, kind, key) DO UPDATE SET n = n + excluded.n`,
      MAIN_APP,
      since
    );
  }
  // Today's visitors stay counted once
  if (have.has("site_visitor")) {
    sql.exec(
      "INSERT INTO an_visitor (app, env, day, hash) SELECT ?, 'production', day, hash FROM site_visitor WHERE day = ? ON CONFLICT DO NOTHING",
      MAIN_APP,
      isoDay(now)
    );
  }
  setMeta(sql, "migrated_site", new Date(now).toISOString());
}

/** Drop what is past retention (at most once per UTC day, unless forced). */
export function pruneAnalytics(sql: Sql, now = Date.now(), force = false) {
  const today = isoDay(now);
  if (!force && meta(sql, "pruned_day") === today) return;
  const oldestDay = dayBefore(now, DAILY_RETENTION_DAYS - 1);
  sql.exec("DELETE FROM an_day WHERE day < ?", oldestDay);
  sql.exec("DELETE FROM an_dim WHERE day < ?", oldestDay);
  sql.exec("DELETE FROM an_hour WHERE hour < ?", isoHour(now - (HOURLY_RETENTION_HOURS - 1) * 3600000));
  sql.exec("DELETE FROM an_visitor WHERE day < ?", today);
  // The sign-up spam guard only reads today's rows (the old visit counter deleted these)
  try {
    sql.exec("DELETE FROM site_visitor WHERE day < ?", today);
  } catch {}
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

/** A hit from the worker, checked again (it carries visitor-made strings). */
function sanitize(raw: any, now: number): Hit | null {
  if (!raw || typeof raw !== "object" || !validAnalyticsApp(raw.app) || !validEnv(raw.env)) return null;
  const status = Number(raw.status);
  if (!Number.isInteger(status) || status < 100 || status > 599) return null;
  const agent: Agent = raw.agent === "ai" || raw.agent === "bot" ? raw.agent : "human";
  let at = Number(raw.at);
  // Hits are sent within seconds; anything else counts as now
  if (!Number.isFinite(at) || at > now + 60_000 || at < now - 3600_000) at = now;
  const country = str(raw.country, 2);
  const visitor = str(raw.visitor, 64);
  return {
    app: raw.app,
    env: raw.env,
    path: cleanPath(str(raw.path, 400) || "/"),
    status,
    agent,
    name: agent === "human" ? undefined : str(raw.name, 40) || "other",
    view: agent === "human" && raw.view === true,
    visitor: visitor && /^[0-9a-f]+$/.test(visitor) ? visitor : undefined,
    source: str(raw.source, 100),
    country: country && /^[A-Z0-9]{2}$/.test(country) ? country : undefined,
    exception: raw.exception === true,
    form: agent === "human" && raw.form === true,
    at
  };
}

function bumpDim(sql: Sql, h: Hit, day: string, kind: string, key: string) {
  const found = sql
    .exec("UPDATE an_dim SET n = n + 1 WHERE app = ? AND env = ? AND day = ? AND kind = ? AND key = ? RETURNING n", h.app, h.env, day, kind, key)
    .toArray();
  if (found.length) return;
  const count = (sql.exec("SELECT COUNT(*) AS c FROM an_dim WHERE app = ? AND env = ? AND day = ? AND kind = ?", h.app, h.env, day, kind).toArray()[0] as any).c;
  sql.exec(
    "INSERT INTO an_dim (app, env, day, kind, key, n) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT(app, env, day, kind, key) DO UPDATE SET n = n + 1",
    h.app,
    h.env,
    day,
    kind,
    count >= MAX_KEYS_PER_DAY ? OTHER : key
  );
}

function bumpCounters(sql: Sql, table: "an_day" | "an_hour", col: "day" | "hour", h: Hit, at: string, c: Counters) {
  sql.exec(
    `INSERT INTO ${table} (app, env, ${col}, ${COUNTERS.join(", ")}) VALUES (?, ?, ?, ${COUNTERS.map(() => "?").join(", ")})
     ON CONFLICT(app, env, ${col}) DO UPDATE SET ${COUNTERS.map((k) => `${k} = ${k} + excluded.${k}`).join(", ")}`,
    h.app,
    h.env,
    at,
    ...COUNTERS.map((k) => c[k])
  );
}

/** Add hits to the aggregates; returns how many were counted. */
export function applyHits(sql: Sql, hits: unknown[], now = Date.now()): number {
  pruneAnalytics(sql, now);
  let n = 0;
  for (const raw of hits.slice(0, MAX_HITS_PER_BATCH)) {
    const h = sanitize(raw, now);
    if (!h) continue;
    n++;
    const day = isoDay(h.at);
    let newVisitor = false;
    if (h.view && h.visitor) {
      const seen = (sql.exec("SELECT visitors FROM an_day WHERE app = ? AND env = ? AND day = ?", h.app, h.env, day).toArray()[0] as any)?.visitors ?? 0;
      if (seen < MAX_VISITORS_PER_DAY) {
        newVisitor =
          sql
            .exec("INSERT INTO an_visitor (app, env, day, hash) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING 1", h.app, h.env, day, h.visitor)
            .toArray().length > 0;
      }
    }
    const c: Counters = {
      views: h.view ? 1 : 0,
      visitors: newVisitor ? 1 : 0,
      forms: h.form ? 1 : 0,
      ai: h.agent === "ai" ? 1 : 0,
      bots: h.agent === "bot" ? 1 : 0,
      e4: h.status >= 400 && h.status < 500 ? 1 : 0,
      e5: h.status >= 500 ? 1 : 0,
      exc: h.exception ? 1 : 0
    };
    bumpCounters(sql, "an_day", "day", h, day, c);
    // Hourly visitors are the visitors first seen in that hour
    bumpCounters(sql, "an_hour", "hour", h, isoHour(h.at), c);
    if (h.view) {
      bumpDim(sql, h, day, "page", h.path);
      if (h.source) bumpDim(sql, h, day, "src", h.source);
      if (h.country) bumpDim(sql, h, day, "country", h.country);
    }
    if (h.form) bumpDim(sql, h, day, "form", h.path);
    if (h.agent === "ai" && h.name) {
      bumpDim(sql, h, day, "ai", h.name);
      bumpDim(sql, h, day, "aipage", `${h.name} ${h.path}`);
    }
    if (h.agent === "bot" && h.name) bumpDim(sql, h, day, "bot", h.name);
    if (h.status >= 400) bumpDim(sql, h, day, "err", `${h.status} ${h.path}`);
    if (h.exception) bumpDim(sql, h, day, "exc", h.path);
  }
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

const SUMS = COUNTERS.map((k) => `COALESCE(SUM(${k}), 0) AS ${k}`).join(", ");
const pick = (r: any): Counters => Object.fromEntries(COUNTERS.map((k) => [k, Number(r?.[k]) || 0])) as Counters;

function totals(sql: Sql, app: string, env: AppEnv, from: string, to: string): Counters {
  return pick(sql.exec(`SELECT ${SUMS} FROM an_day WHERE app = ? AND env = ? AND day >= ? AND day <= ?`, app, env, from, to).toArray()[0]);
}

function top(sql: Sql, app: string, env: AppEnv, kind: string, from: string, limit: number): { key: string; n: number }[] {
  return sql
    .exec(
      "SELECT key, SUM(n) AS n FROM an_dim WHERE app = ? AND env = ? AND kind = ? AND day >= ? GROUP BY key ORDER BY n DESC, key ASC LIMIT ?",
      app,
      env,
      kind,
      from,
      limit
    )
    .toArray()
    .map((r: any) => ({ key: String(r.key), n: Number(r.n) }));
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
  /** Every day of the period, oldest first */
  series: ({ day: string } & Counters)[];
  /** The last 48 hours, oldest first (visitors = first seen that hour) */
  hourly: ({ hour: string } & Counters)[];
  sources: { key: string; n: number }[];
  pages: { key: string; n: number }[];
  countries: { key: string; n: number }[];
  /** Form submissions per path */
  forms: { key: string; n: number }[];
  ai: { name: string; what: string; n: number; pages: { path: string; n: number }[] }[];
  bots: { key: string; n: number }[];
  errors: { status: number | null; path: string; n: number }[];
  exceptions: { key: string; n: number }[];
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

  const byHour = new Map<string, any>();
  const firstHour = isoHour(now - (HOURLY_RETENTION_HOURS - 1) * 3600000);
  for (const r of sql.exec(`SELECT hour, ${COUNTERS.join(", ")} FROM an_hour WHERE app = ? AND env = ? AND hour >= ?`, app, env, firstHour).toArray()) {
    byHour.set(String(r.hour), r);
  }
  const hourly = Array.from({ length: HOURLY_RETENTION_HOURS }, (_, i) => {
    const hour = isoHour(now - (HOURLY_RETENTION_HOURS - 1 - i) * 3600000);
    return { hour, ...pick(byHour.get(hour)) };
  });

  const aiPages = new Map<string, { path: string; n: number }[]>();
  for (const r of top(sql, app, env, "aipage", from, 200)) {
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
    series,
    hourly,
    sources: top(sql, app, env, "src", from, limit),
    pages: top(sql, app, env, "page", from, limit),
    countries: top(sql, app, env, "country", from, limit),
    forms: top(sql, app, env, "form", from, limit),
    ai: top(sql, app, env, "ai", from, 30).map((r) => ({ name: r.key, what: aiAgentWhat(r.key), n: r.n, pages: aiPages.get(r.key) || [] })),
    bots: top(sql, app, env, "bot", from, limit),
    errors: top(sql, app, env, "err", from, limit).map((r) => {
      const m = r.key.match(/^(\d{3}) (.*)$/);
      return m ? { status: Number(m[1]), path: m[2], n: r.n } : { status: null, path: r.key, n: r.n };
    }),
    exceptions: top(sql, app, env, "exc", from, limit)
  };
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

