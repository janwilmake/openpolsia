// The funnel per acquisition source, for the owner (/admin/metrics,
// GET /admin/api/source-funnel, the daily report): which stores and clients
// bring founders who go on to build, sell and come back. Counts only, no
// founder is named.
//
// Cohort: founders (no eval users) whose first MCP connection (their
// earliest mcp_grant, revoked ones included) was in the window.
// Source: that first grant's ref (?ref=<store>, migration 0050), else its
// OAuth client (ChatGPT by isChatGptClient; other names as registered,
// without a "(...)" suffix such as Claude Code's server name), else
// "(none)". Brand: the founder's user.brand (the host they signed up on;
// NULL is OpenPolsia).
//
// Stages, each "reached by now" (not "within n days"):
// - company: the founder has a company (deleted ones are gone from D1);
// - live: one of their companies has an app promoted to live (a production
//   version in the company DO's app_version);
// - signup: a live app took a form post or a POST /signup (the company DO's
//   analytics: an_day.forms or an_dim's "POST /signup", production, kept
//   90 days);
// - sale: a live-mode charge with money captured through one of their
//   companies' Stripe accounts (stripe_charge);
// - week2: a tool call 7 to 14 days after the first connection (mcp_call).
//   Counted only for founders whose day 14 has passed and whose week 2 is
//   still in the call log (kept CALL_LOG_DAYS): week2Eligible.
// live and signup ask each company's Durable Object (funnelFacts), at most
// MAX_COMPANIES companies, FACTS_PARALLEL at a time; companies not read
// (over the cap, or the call failed) count as not reached: companiesUnread.
import { notEvalUser } from "./evals";
import { isChatGptClient } from "../mcp/mcp-chatgpt";
import { companyDo } from "./company-region";
import { dmCounts } from "../capabilities/analytics/analytics-summary";

const DAY = 86400_000;
/** How long mcp_call is kept (mcp.ts, the daily cleanup) */
export const CALL_LOG_DAYS = 30;
export const MAX_COMPANIES = 200;
const FACTS_PARALLEL = 10;

export type FunnelBrand = "openpolsia" | "firmkit";

/** What a company's Durable Object knows (company-do.ts, funnelFacts). */
export interface CompanyFacts {
  live: boolean;
  signup: boolean;
  /** The first post proposed, and the first one out (founder-step.ts) */
  postAt?: string | null;
  postedAt?: string | null;
  /** What the messages to people the founder knows brought (founder-step.ts dms; analytics-summary.ts dmCounts) */
  messages?: Record<string, { clicks: number; signups: number }>;
}

interface Sql {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

/** In the company DO: has an app been live, has a live app taken a sign-up.
 *  Reads only; a table that isn't there means no. */
export function companyFunnelFacts(sql: Sql): CompanyFacts {
  const any = (q: string, ...b: unknown[]) => {
    try {
      return sql.exec(q, ...b).toArray().length > 0;
    } catch {
      return false; // no such table yet
    }
  };
  // A post card; out: posted somewhere (payload._posted has its address)
  let post: { postAt?: string | null; postedAt?: string | null } = {};
  try {
    post = (sql.exec("SELECT MIN(created_at) AS postAt, MIN(CASE WHEN json_valid(payload) AND COALESCE(json_extract(payload, '$._posted'), '{}') <> '{}' THEN COALESCE(decided_at, created_at) END) AS postedAt FROM card WHERE kind = 'post'").toArray()[0] ?? {}) as typeof post;
  } catch {}
  return {
    live: any("SELECT 1 FROM app_version WHERE env = 'production' LIMIT 1"),
    signup:
      any("SELECT 1 FROM an_day WHERE env = 'production' AND forms > 0 LIMIT 1") ||
      any("SELECT 1 FROM an_dim WHERE env = 'production' AND kind = 'api' AND key IN ('POST /signup', 'POST /signup/') LIMIT 1") ||
      any("SELECT 1 FROM an_dim_all WHERE env = 'production' AND kind = 'api' AND key IN ('POST /signup', 'POST /signup/') LIMIT 1"),
    ...(post.postAt ? { postAt: post.postAt } : {}),
    ...(post.postedAt ? { postedAt: post.postedAt } : {}),
    messages: dmCounts(sql as Parameters<typeof dmCounts>[0])
  };
}

/** What only the company's own object knows for the setup plan (setup-plan.ts) */
export interface ObjectSetupFacts {
  /** A privacy statement: a document, or a page of a live app */
  privacy: boolean;
  /** A live app with a web manifest */
  installable: boolean;
  /** A newsletter card: approved (sent), or waiting for approval (made) */
  newsletter: "sent" | "made" | null;
  /** How its live apps did these HEALTH_DAYS days (appHealth); null: no live app, or not read */
  health: "ok" | "errors" | "jobs" | "new" | "quiet" | null;
}

/** The setup plan's facts, in the company's object (company-do.ts setupFacts) */
export function companySetupFacts(sql: Sql, now = Date.now()): ObjectSetupFacts {
  const any = (q: string) => {
    try {
      return sql.exec(q).toArray().length > 0;
    } catch {
      return false; // no such table yet
    }
  };
  // (a live app: its production version, the app not turned off)
  const live = "FROM app a JOIN app_version v ON v.id = a.production_version WHERE a.disabled_at IS NULL AND";
  return {
    // A document's title is its path: privacy-statement.md, Privacyverklaring.md, legal/privacy.md
    privacy: any("SELECT 1 FROM document WHERE lower(title) LIKE '%privacy%' LIMIT 1") || any(`SELECT 1 ${live} v.files LIKE '%privacy%' LIMIT 1`),
    installable: any(`SELECT 1 ${live} v.files LIKE '%manifest.webmanifest%' LIMIT 1`),
    newsletter: any("SELECT 1 FROM card WHERE kind = 'newsletter' AND status NOT IN ('pending', 'rejected') LIMIT 1") ? "sent" : any("SELECT 1 FROM card WHERE kind = 'newsletter' AND status = 'pending' LIMIT 1") ? "made" : null,
    health: appHealth(sql, now)
  };
}

/** The days a server error counts, today included */
const HEALTH_DAYS = 7;

/** Whether something is broken for visitors now, from what is counted
 *  already (analytics.ts an_day per app and day; app-crons.ts's runs), for
 *  the live apps not turned off, production only:
 *  - errors: a person got a server error (e5; crawlers' and scanners' don't
 *    count) and no newer version went live since that day;
 *  - jobs: a scheduled job's last finished run failed;
 *  - new: errors, then a version put live that day or later: too early to say;
 *  - quiet: nobody came, so no errors says nothing;
 *  - ok: people came, and none of these.
 *  A read that fails is null (not known), never ok. */
function appHealth(sql: Sql, now: number): ObjectSetupFacts["health"] {
  const live = "app a JOIN app_version v ON v.id = a.production_version WHERE a.disabled_at IS NULL";
  const rows = (q: string, ...b: unknown[]) => {
    try {
      return sql.exec(q, ...b).toArray() as Record<string, unknown>[];
    } catch (e) {
      if (/no such table/i.test(String((e as Error)?.message ?? e))) return [];
      throw e;
    }
  };
  try {
    if (!rows(`SELECT 1 FROM ${live} LIMIT 1`).length) return null;
    const since = new Date(now - (HEALTH_DAYS - 1) * 86400_000).toISOString().slice(0, 10);
    const days = rows(
      `SELECT MAX(d.views + d.forms + d.api > 0) AS came, MAX(d.e5 > 0) AS failed, MAX(d.e5 > 0 AND substr(v.created_at, 1, 10) < d.day) AS still
       FROM an_day d JOIN app a ON a.name = d.app JOIN app_version v ON v.id = a.production_version WHERE a.disabled_at IS NULL AND d.env = 'production' AND d.day >= ?`,
      since
    )[0];
    if (days?.still) return "errors";
    const jobs = rows(
      `SELECT 1 FROM app_cron c JOIN app a ON a.name = c.app WHERE a.disabled_at IS NULL AND a.production_version IS NOT NULL
         AND (SELECT r.ok FROM app_cron_run r WHERE r.app = c.app AND r.name = c.name AND r.env = 'production' AND r.ok IS NOT NULL ORDER BY r.started_at DESC LIMIT 1) = 0 LIMIT 1`
    );
    if (jobs.length) return "jobs";
    return days?.failed ? "new" : days?.came ? "ok" : "quiet";
  } catch (e) {
    console.error("setup facts: the apps' errors not read", String((e as Error)?.message || e).slice(0, 120));
    return null;
  }
}

/** The source of a founder's first grant. */
export function sourceOf(g: { ref: string | null; client_id: string; client_name: string | null }): string {
  if (g.ref) return `?ref=${g.ref}`;
  if (isChatGptClient({ client_id: g.client_id, client_name: g.client_name || "" })) return "ChatGPT";
  const name = (g.client_name || "").replace(/\s*\(.*\)\s*$/, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return name || "(none)";
}

export interface FunnelCounts {
  connected: number;
  company: number;
  live: number;
  signup: number;
  sale: number;
  week2: number;
  week2Eligible: number;
}

export interface SourceFunnelReport {
  days: number;
  since: string;
  total: FunnelCounts;
  /** per source and brand over the window, most connected first */
  bySource: ({ source: string; brand: FunnelBrand } & FunnelCounts)[];
  /** per week of the first connection (Monday, UTC) and source, newest first */
  byWeek: ({ week: string; source: string } & FunnelCounts)[];
  /** companies whose DO wasn't read (live and signup count them as no) */
  companiesUnread: number;
}

const zero = (): FunnelCounts => ({ connected: 0, company: 0, live: 0, signup: 0, sale: 0, week2: 0, week2Eligible: 0 });

/** The Monday (UTC) of an ISO time's week. */
export function weekOf(iso: string): string {
  const d = new Date(iso.slice(0, 10) + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

interface FounderRow {
  user_id: string;
  at: string;
  ref: string | null;
  client_id: string;
  client_name: string | null;
  brand: string | null;
  company: number;
  sale: number;
  week2: number;
}

type FactsOf = (companyId: string) => Promise<CompanyFacts>;

/** The funnel of founders who first connected in the last `days` days.
 *  facts: a company's DO facts (the default asks env.COMPANY_DO). */
export async function sourceFunnel(
  env: { DB: D1Database; COMPANY_DO?: DurableObjectNamespace },
  opts: { days?: number; now?: number; facts?: FactsOf } = {}
): Promise<SourceFunnelReport> {
  const days = opts.days ?? 30;
  const now = opts.now ?? Date.now();
  const since = new Date(now - days * DAY).toISOString();
  const db = env.DB;
  const ts = (mod: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', f.at, '${mod}')`;
  const { results } = await db
    .prepare(
      `WITH f AS (SELECT user_id, MIN(created_at) AS at FROM mcp_grant GROUP BY user_id)
       SELECT f.user_id, f.at, g.ref, g.client_id, g.client_name, u.brand,
              EXISTS (SELECT 1 FROM "company" c WHERE c.user_id = f.user_id) AS company,
              EXISTS (SELECT 1 FROM stripe_charge s JOIN "company" c ON c.id = s.company_id
                       WHERE c.user_id = f.user_id AND s.mode = 'live' AND s.captured > 0) AS sale,
              EXISTS (SELECT 1 FROM mcp_call m JOIN mcp_grant mg ON mg.id = m.grant_id
                       WHERE mg.user_id = f.user_id AND m.at >= ${ts("+7 days")} AND m.at < ${ts("+14 days")}) AS week2
         FROM f JOIN mcp_grant g ON g.user_id = f.user_id AND g.created_at = f.at
         LEFT JOIN "user" u ON u.id = f.user_id
        WHERE f.at >= ? AND ${notEvalUser("f.user_id")}
        ORDER BY f.at, g.id`
    )
    .bind(since)
    .all<FounderRow>();
  // One row per founder (two grants made at the same instant: the first)
  const founders = new Map<string, FounderRow>();
  for (const r of results ?? []) if (!founders.has(r.user_id)) founders.set(r.user_id, r);

  // live and signup: each company's DO
  const reached = new Map<string, CompanyFacts>();
  let companiesUnread = 0;
  if (founders.size) {
    const { results: companies } = await db
      .prepare(`SELECT id, user_id FROM "company" WHERE user_id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC`)
      .bind(JSON.stringify([...founders.keys()]))
      .all<{ id: string; user_id: string }>();
    const list = companies ?? [];
    companiesUnread += Math.max(0, list.length - MAX_COMPANIES);
    const facts: FactsOf =
      opts.facts ??
      ((id) => {
        return (companyDo({ DB: env.DB, COMPANY_DO: env.COMPANY_DO! }, id) as unknown as { funnelFacts(): Promise<CompanyFacts> }).funnelFacts();
      });
    const todo = list.slice(0, MAX_COMPANIES);
    for (let i = 0; i < todo.length; i += FACTS_PARALLEL) {
      await Promise.all(
        todo.slice(i, i + FACTS_PARALLEL).map(async (c) => {
          try {
            const f = await facts(c.id);
            const had = reached.get(c.user_id) ?? { live: false, signup: false };
            reached.set(c.user_id, { live: had.live || !!f?.live, signup: had.signup || !!f?.signup });
          } catch (e) {
            companiesUnread++;
            console.error("funnel facts failed", String(e).slice(0, 200));
          }
        })
      );
    }
  }

  const total = zero();
  const bySource = new Map<string, { source: string; brand: FunnelBrand } & FunnelCounts>();
  const byWeek = new Map<string, { week: string; source: string } & FunnelCounts>();
  // Week 2 is known once day 14 passed, while its calls are still kept
  const eligibleFrom = now - (CALL_LOG_DAYS + 7) * DAY;
  const eligibleTo = now - 14 * DAY;
  for (const r of founders.values()) {
    const source = sourceOf(r);
    const brand: FunnelBrand = r.brand === "firmkit" ? "firmkit" : "openpolsia";
    const week = weekOf(r.at);
    const f = reached.get(r.user_id);
    const at = Date.parse(r.at);
    const eligible = at <= eligibleTo && at >= eligibleFrom;
    const sKey = `${source}\n${brand}`;
    const wKey = `${week}\n${source}`;
    if (!bySource.has(sKey)) bySource.set(sKey, { source, brand, ...zero() });
    if (!byWeek.has(wKey)) byWeek.set(wKey, { week, source, ...zero() });
    for (const c of [total, bySource.get(sKey)!, byWeek.get(wKey)!]) {
      c.connected++;
      if (r.company) c.company++;
      if (f?.live) c.live++;
      if (f?.signup) c.signup++;
      if (r.sale) c.sale++;
      if (eligible) {
        c.week2Eligible++;
        if (r.week2) c.week2++;
      }
    }
  }
  return {
    days,
    since,
    total,
    bySource: [...bySource.values()].sort((a, b) => b.connected - a.connected || a.source.localeCompare(b.source) || a.brand.localeCompare(b.brand)),
    byWeek: [...byWeek.values()].sort((a, b) => b.week.localeCompare(a.week) || b.connected - a.connected || a.source.localeCompare(b.source)),
    companiesUnread
  };
}
