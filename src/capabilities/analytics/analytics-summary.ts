// getAnalytics' numbers (analyticsSummary, recentTotals), what each AI
// crawler is (AI_WHAT) and what posts brought (sourceCounts), read from the
// tables analytics.ts keeps. Only the tools read them: this
// file is in the Worker's second part (app-part-test.ts), apart from
// analytics.ts, which counts every visit in the first.
import { cleanUntrusted } from "../../platform/cards";
import { DAILY_RETENTION_DAYS, DIRECT, DM_PREFIX, DM_REFS, MESSAGE_DAYS, MAX_VISITORS_PER_DAY, OTHER, COUNTERS, dayBefore, dimCounts, isoDay, pick, probeRequest, totals, type AppEnv, type Counters, type Sql } from "./analytics";

/** What each of analytics.ts AI_AGENTS is, for people. */
export const AI_WHAT: Record<string, string> = {
  "OAI-SearchBot": "OpenAI, for ChatGPT search",
  "ChatGPT-User": "ChatGPT, opened for a user",
  "GPTBot": "OpenAI, AI training",
  "Claude-SearchBot": "Anthropic, for Claude search",
  "Claude-User": "Claude, opened for a user",
  "ClaudeBot": "Anthropic, AI training",
  "anthropic-ai": "Anthropic",
  "Perplexity-User": "Perplexity, opened for a user",
  "PerplexityBot": "Perplexity search",
  "Google-Extended": "Google, Gemini",
  "Googlebot": "Google Search and AI Overviews",
  "Bingbot": "Bing Search and Copilot",
  "Applebot-Extended": "Apple, AI training",
  "Applebot": "Apple, Siri and Spotlight",
  "CCBot": "Common Crawl, open data used for AI training",
  "Bytespider": "ByteDance, AI training",
  "Amazonbot": "Amazon, Alexa and AI",
  "meta-externalagent": "Meta, AI training",
  "DuckAssistBot": "DuckDuckGo, AI answers",
  "cohere-ai": "Cohere",
  "Diffbot": "Diffbot, data for AI",
  "YouBot": "You.com, AI search"
};

/** What an AI crawler or search engine is, for people ("" when unknown). */
export function aiAgentWhat(name: string): string {
  return Object.hasOwn(AI_WHAT, name) ? AI_WHAT[name] : "";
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
    // Error, crash and missing-page paths, and where people came from, are
    // made by visitors: cleaned of anything that reads as an untrusted-input
    // marker (getAnalytics wraps each list in one)
    errors: top("err", limit * 3)
      .map((r) => {
        const m = r.key.match(/^(\d{3}) (.*)$/);
        return m ? { status: Number(m[1]), path: m[2], n: r.n } : { status: null, path: r.key, n: r.n };
      })
      .filter((e) => !probeRequest(e.path, e.status ?? 400))
      .slice(0, limit)
      .map((e) => ({ ...e, path: cleanUntrusted(e.path) })),
    exceptions: top("exc", limit).map((r) => ({ ...r, key: cleanUntrusted(r.key) })),
    probes: top("probe", limit).map((r) => ({ ...r, key: cleanUntrusted(r.key) })),
    notFound: notFoundOf(top("nf", limit + 1), top("nfref", 1000))
      .slice(0, limit)
      .map((r) => ({ ...r, path: cleanUntrusted(r.path), from: cleanUntrusted(r.from) }))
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

/** What the messages to people the founder knows brought (DM_REFS, and any
 *  other dm-* tag seen), as sourceCounts: for their AI's next step
 *  (source-funnel.ts funnelFacts) and the daily ideas (mcp-apps.ts overview) */
export function dmCounts(sql: Sql, days = MESSAGE_DAYS, now = Date.now()): Record<string, { clicks: number; signups: number }> {
  let seen: string[] = [];
  try {
    seen = sql
      .exec(`SELECT DISTINCT key FROM an_dim_all WHERE env = 'production' AND kind IN ('src', 'fsrc') AND day >= ? AND key LIKE ? LIMIT 20`, isoDay(now - (Math.max(1, days) - 1) * 86400000), `${DM_PREFIX}%`)
      .toArray()
      .map((r: any) => String(r.key));
  } catch {}
  return sourceCounts(sql, [...new Set([...DM_REFS, ...seen])], days, now);
}
