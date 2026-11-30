// Tests for src/analytics.ts (classification, aggregation, retention), with
// Node's built-in SQLite (Node 22.5+) standing in for the Durable Object's.
// Run: npm run check:analytics (scripts/check-analytics.mjs bundles this).
// The panel's place in the dashboard is checked in scripts/check-dashboard.mjs.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { ANALYTICS_PANEL_SCRIPT } from "../src/pages/analytics-panel";
import {
  classifyAgent,
  hitFrom,
  referrerHost,
  ensureAnalytics,
  applyHits,
  analyticsSummary,
  analyticsTotals,
  pruneAnalytics,
  clearAnalytics,
  AI_AGENTS,
  MAX_KEYS_PER_DAY,
  OTHER,
  type Sql
} from "../src/analytics";

function db(): { sql: Sql; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  const sql: Sql = {
    exec(query: string, ...b: any[]) {
      const many = b.length === 0 && query.split(";").filter((s) => s.trim()).length > 1;
      const rows: any[] = many ? (raw.exec(query), []) : (raw.prepare(query).all(...b) as any[]);
      return Object.assign(rows[Symbol.iterator](), { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }) as any;
    }
  };
  return { sql, raw };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log("ok -", name);
}

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const html = (status = 200) => ({ status, headers: new Headers({ "content-type": "text/html;charset=utf-8" }) });
const req = (url: string, headers: Record<string, string> = {}, method = "GET") => new Request(url, { method, headers: { "user-agent": CHROME, ...headers } });
const NOW = Date.parse("2026-11-30T12:00:00Z");

test("AI crawlers are named, most specific first", () => {
  const cases: [string, string][] = [
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)", "GPTBot"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot", "OAI-SearchBot"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", "ChatGPT-User"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)", "ClaudeBot"],
    ["Claude-User/1.0", "Claude-User"],
    ["Mozilla/5.0 (compatible; Claude-SearchBot/1.0)", "Claude-SearchBot"],
    ["anthropic-ai", "anthropic-ai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)", "PerplexityBot"],
    ["Mozilla/5.0 (compatible; Perplexity-User/1.0)", "Perplexity-User"],
    ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Googlebot"],
    ["Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)", "Bingbot"],
    ["Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17 Safari/605.1.15 (Applebot/0.1)", "Applebot"],
    ["Applebot-Extended/0.1", "Applebot-Extended"],
    ["CCBot/2.0 (https://commoncrawl.org/faq/)", "CCBot"],
    ["Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)", "Bytespider"],
    ["Mozilla/5.0 (compatible; Amazonbot/0.1)", "Amazonbot"],
    ["meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)", "meta-externalagent"],
    ["DuckAssistBot/1.2", "DuckAssistBot"],
    ["cohere-ai", "cohere-ai"],
    ["Mozilla/5.0 (compatible; Diffbot/0.1)", "Diffbot"],
    ["Mozilla/5.0 (compatible; YouBot (+http://about.you.com/youbot))", "YouBot"]
  ];
  for (const [ua, name] of cases) assert.deepEqual(classifyAgent(ua), { agent: "ai", name }, ua);
  assert.equal(AI_AGENTS.length, 22);
});

test("other bots and people", () => {
  assert.deepEqual(classifyAgent(""), { agent: "bot", name: "no user agent" });
  assert.deepEqual(classifyAgent("Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)"), { agent: "bot", name: "ahrefsbot" });
  assert.deepEqual(classifyAgent("curl/8.4.0"), { agent: "bot", name: "curl" });
  assert.deepEqual(classifyAgent("python-requests/2.31"), { agent: "bot", name: "python-requests" });
  assert.equal(classifyAgent("Mozilla/5.0 HeadlessChrome/120").agent, "bot");
  assert.deepEqual(classifyAgent(CHROME), { agent: "human" });
});

test("a human page view with source and path only", () => {
  const r = req("https://acme.openpolsia.com/pricing?utm_source=newsletter&x=1", { "sec-fetch-dest": "document" });
  const h = hitFrom(r, html(), "site", "production", { now: NOW })!;
  assert.equal(h.view, true);
  assert.equal(h.path, "/pricing");
  assert.equal(h.source, "newsletter");
  assert.equal(h.agent, "human");
  // The country comes from the worker (the DO doesn't see request.cf)
  assert.equal(hitFrom(r, html(), "site", "production", { country: "nl" })!.country, "NL");
  assert.equal(hitFrom(r, html(), "site", "production", { country: "<x>" })!.country, undefined);
});

test("sources: ref beats utm_source beats Referer; own host is direct", () => {
  assert.equal(referrerHost(req("https://a.openpolsia.com/?ref=x_post&utm_source=nl", { referer: "https://news.ycombinator.com/" })), "x_post");
  assert.equal(referrerHost(req("https://a.openpolsia.com/", { referer: "https://www.reddit.com/r/x" })), "reddit.com");
  assert.equal(referrerHost(req("https://a.openpolsia.com/b", { referer: "https://a.openpolsia.com/" })), null);
  assert.equal(referrerHost(req("https://a.openpolsia.com/?ref=%3Cscript%3E")), null);
});

test("not counted: prefetch, dashboard preview frame, owner from dashboard, plain assets", () => {
  assert.equal(hitFrom(req("https://a.openpolsia.com/", { "sec-purpose": "prefetch" }), html(), "site", "production"), null);
  assert.equal(hitFrom(req("https://a.openpolsia.com/", { purpose: "prefetch" }), html(), "site", "production"), null);
  assert.equal(hitFrom(req("https://a.openpolsia.com/", { "sec-fetch-dest": "iframe" }), html(), "site", "production"), null);
  assert.equal(hitFrom(req("https://a.openpolsia.com/", { referer: "https://openpolsia.com/dashboard/x" }), html(), "site", "production"), null);
  assert.equal(hitFrom(req("https://a.openpolsia.com/style.css"), { status: 200, headers: new Headers({ "content-type": "text/css" }) }, "site", "production"), null);
  // A prefetch by a crawler isn't counted either
  assert.equal(hitFrom(req("https://a.openpolsia.com/", { "user-agent": "GPTBot/1.2", "sec-purpose": "prefetch" }), html(), "site", "production"), null);
});

test("errors: 404s for people (also assets) and crawlers; POST only for 5xx", () => {
  const nf = { status: 404, headers: new Headers({ "content-type": "text/plain" }) };
  const h = hitFrom(req("https://a.openpolsia.com/old-page?q=1"), nf, "site", "production")!;
  assert.equal(h.view, undefined);
  assert.equal(h.status, 404);
  assert.equal(h.path, "/old-page");
  assert.equal(hitFrom(req("https://a.openpolsia.com/img.png", { "sec-fetch-dest": "image" }), nf, "site", "production")!.status, 404);
  assert.equal(hitFrom(req("https://a.openpolsia.com/x", {}, "POST"), { status: 400, headers: new Headers() }, "site", "production"), null);
  assert.equal(hitFrom(req("https://a.openpolsia.com/x", {}, "POST"), { status: 502, headers: new Headers() }, "site", "production")!.status, 502);
  const ex = hitFrom(req("https://b--a.openpolsia.com/api", {}, "PUT"), { status: 500, headers: new Headers() }, "b", "production", { exception: true })!;
  assert.equal(ex.exception, true);
});

test("form submissions: a person's POST answered 2xx/3xx; bots' are not", () => {
  const f = hitFrom(req("https://a.openpolsia.com/signup", {}, "POST"), { status: 303, headers: new Headers() }, "site", "production")!;
  assert.equal(f.form, true);
  assert.equal(f.view, undefined);
  assert.equal(hitFrom(req("https://a.openpolsia.com/signup", { "user-agent": "curl/8" }, "POST"), { status: 200, headers: new Headers() }, "site", "production"), null);
});

test("aggregation: views, unique visitors, sources, countries, AI pages, bots, errors, forms", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const base = { app: "site", env: "production", status: 200, agent: "human", at: NOW };
  const n = applyHits(
    sql,
    [
      { ...base, path: "/", view: true, visitor: "aa11", source: "x_post", country: "NL" },
      { ...base, path: "/pricing", view: true, visitor: "aa11", country: "NL" },
      { ...base, path: "/", view: true, visitor: "bb22", source: "reddit.com", country: "US" },
      { ...base, path: "/signup", form: true },
      { ...base, path: "/", agent: "ai", name: "GPTBot" },
      { ...base, path: "/pricing", agent: "ai", name: "GPTBot" },
      { ...base, path: "/llms.txt", status: 404, agent: "ai", name: "ClaudeBot" },
      { ...base, path: "/wp-login.php", status: 404, agent: "bot", name: "scanbot" },
      { ...base, path: "/missing", status: 404 },
      { ...base, app: "shop", env: "preview", path: "/api", status: 500, exception: true },
      { ...base, app: "Bad Name", path: "/" },
      { ...base, app: "site", env: "staging", path: "/" },
      "junk"
    ],
    NOW
  );
  assert.equal(n, 10);
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.deepEqual(
    { views: s.totals.views, visitors: s.totals.visitors, forms: s.totals.forms, ai: s.totals.ai, bots: s.totals.bots, e4: s.totals.e4, e5: s.totals.e5 },
    { views: 3, visitors: 2, forms: 1, ai: 3, bots: 1, e4: 3, e5: 0 }
  );
  assert.equal(s.series.length, 7);
  assert.equal(s.series[6].day, "2026-11-30");
  assert.equal(s.series[6].visitors, 2);
  assert.equal(s.hourly.length, 48);
  assert.equal(s.hourly[47].views, 3);
  assert.deepEqual(s.pages, [{ key: "/", n: 2 }, { key: "/pricing", n: 1 }]);
  assert.deepEqual(s.sources.map((x) => x.key).sort(), ["reddit.com", "x_post"]);
  assert.deepEqual(s.countries, [{ key: "NL", n: 2 }, { key: "US", n: 1 }]);
  assert.deepEqual(s.forms, [{ key: "/signup", n: 1 }]);
  const gpt = s.ai.find((a) => a.name === "GPTBot")!;
  assert.equal(gpt.n, 2);
  assert.equal(gpt.what, "OpenAI, AI training");
  assert.deepEqual(gpt.pages.map((p) => p.path).sort(), ["/", "/pricing"]);
  assert.deepEqual(s.errors.find((e) => e.path === "/llms.txt"), { status: 404, path: "/llms.txt", n: 1 });
  assert.deepEqual(s.bots, [{ key: "scanbot", n: 1 }]);
  const shop = analyticsSummary(sql, "shop", "preview", 7, NOW);
  assert.equal(shop.totals.exc, 1);
  assert.equal(shop.totals.e5, 1);
  assert.deepEqual(shop.exceptions, [{ key: "/api", n: 1 }]);
  assert.equal(analyticsSummary(sql, "shop", "production", 7, NOW).totals.e5, 0);
  // The same visitor the next day is a new visitor (hashes are per day)
  applyHits(sql, [{ ...base, path: "/", view: true, visitor: "aa11", at: NOW + 86400000 }], NOW + 86400000);
  assert.equal(analyticsSummary(sql, "site", "production", 7, NOW + 86400000).totals.visitors, 3);
  const tot = analyticsTotals(sql, NOW + 86400000);
  assert.deepEqual(tot.map((t) => `${t.app}:${t.env}`), ["shop:preview", "site:production"]);
});

test("previous period, for comparison", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const old = NOW - 8 * 86400000;
  pruneAnalytics(sql, old, true);
  // Recorded 8 days ago (inside the hour window of that moment)
  applyHits(sql, [{ app: "site", env: "production", path: "/", status: 200, agent: "human", view: true, visitor: "cc", at: old }], old);
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.equal(s.totals.views, 0);
  assert.equal(s.previous.views, 1);
});

test("bounded: at most MAX_KEYS_PER_DAY keys per kind, the rest under (other)", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const hits = Array.from({ length: MAX_KEYS_PER_DAY + 30 }, (_, i) => ({ app: "site", env: "production", path: `/p${i}`, status: 404, agent: "bot", name: "scanbot", at: NOW }));
  for (let i = 0; i < hits.length; i += 50) applyHits(sql, hits.slice(i, i + 50), NOW);
  const rows = sql.exec("SELECT COUNT(*) AS c FROM an_dim WHERE kind = 'err'").toArray()[0] as any;
  assert.equal(rows.c, MAX_KEYS_PER_DAY + 1);
  const other = sql.exec("SELECT n FROM an_dim WHERE kind = 'err' AND key = ?", OTHER).toArray()[0] as any;
  assert.equal(other.n, 30);
  // Batches are capped too
  assert.equal(applyHits(sql, Array.from({ length: 500 }, () => hits[0]), NOW), 100);
});

test("retention: 90 days daily, 48 hours hourly, today's visitor hashes", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const h = (at: number) => ({ app: "site", env: "production", path: "/", status: 200, agent: "human", view: true, visitor: "dd" + at, at });
  for (const daysAgo of [0, 1, 2, 89, 90, 120]) {
    const at = NOW - daysAgo * 86400000;
    pruneAnalytics(sql, at, true);
    applyHits(sql, [h(at)], at);
  }
  pruneAnalytics(sql, NOW, true);
  const days = sql.exec("SELECT day FROM an_day ORDER BY day").toArray().map((r: any) => r.day);
  assert.deepEqual(days, ["2026-09-02", "2026-11-28", "2026-11-29", "2026-11-30"]);
  const hours = sql.exec("SELECT hour FROM an_hour ORDER BY hour").toArray().map((r: any) => r.hour);
  assert.deepEqual(hours, ["2026-11-29T12", "2026-11-30T12"]);
  const visitors = sql.exec("SELECT DISTINCT day FROM an_visitor").toArray().map((r: any) => r.day);
  assert.deepEqual(visitors, ["2026-11-30"]);
  clearAnalytics(sql, "site");
  assert.equal((sql.exec("SELECT COUNT(*) AS c FROM an_day").toArray()[0] as any).c, 0);
});

test("one-time move of the old website numbers (site_day, site_ref, site_visitor)", () => {
  const { sql } = db();
  sql.exec("CREATE TABLE site_day (day TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, visitors INTEGER NOT NULL DEFAULT 0, signups INTEGER NOT NULL DEFAULT 0)");
  sql.exec("CREATE TABLE site_visitor (day TEXT NOT NULL, hash TEXT NOT NULL, signups INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, hash))");
  sql.exec("CREATE TABLE site_ref (day TEXT NOT NULL, host TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, host))");
  sql.exec("INSERT INTO site_day VALUES ('2026-11-29', 10, 4, 1), ('2026-11-30', 3, 2, 0), ('2026-01-01', 99, 9, 0)");
  sql.exec("INSERT INTO site_ref VALUES ('2026-11-29', 'x_post', 5)");
  sql.exec("INSERT INTO site_visitor VALUES ('2026-11-30', 'ee55', 0)");
  ensureAnalytics(sql, NOW);
  ensureAnalytics(sql, NOW); // only once
  let s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.equal(s.totals.views, 13);
  assert.equal(s.totals.visitors, 6);
  assert.deepEqual(s.sources, [{ key: "x_post", n: 5 }]);
  // Today's known visitor isn't counted twice
  applyHits(sql, [{ app: "site", env: "production", path: "/", status: 200, agent: "human", view: true, visitor: "ee55", at: NOW }], NOW);
  s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.equal(s.totals.visitors, 6);
  assert.equal(s.totals.views, 14);
});

test("panel from stored data: escapes visitor-made strings, empty state, switches", () => {
  const render = new Function(ANALYTICS_PANEL_SCRIPT + "; return renderAnalyticsPanel;")() as (d: any, o?: any) => string;
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const evil = '/"><img src=x onerror=alert(1)>';
  applyHits(
    sql,
    [
      { app: "site", env: "production", path: evil, status: 200, agent: "human", view: true, visitor: "ab", source: "<b>x</b>", at: NOW },
      { app: "site", env: "production", path: evil, status: 404, agent: "ai", name: "<svg/onload=1>", at: NOW }
    ],
    NOW
  );
  const out = render(analyticsSummary(sql, "site", "production", 7, NOW), { hasPreview: true });
  assert.ok(!out.includes("<img"), "no raw img tag");
  assert.ok(!out.includes("<b>x"), "no raw b tag");
  assert.ok(!out.includes("<svg/"), "no raw svg from a name");
  assert.ok(out.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(out.includes('data-an-set="env"'));
  assert.ok(out.includes("Visitors per day"));
  const fresh = db().sql;
  ensureAnalytics(fresh, NOW);
  const empty = render(analyticsSummary(fresh, "site", "production", 7, NOW), {});
  assert.ok(empty.includes("No visits"));
  assert.ok(!empty.includes('data-an-set="env"'));
});

console.log(`\n${passed} tests passed`);
