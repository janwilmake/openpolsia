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
  cleanPath,
  ensureAnalytics,
  applyHits,
  AnalyticsBuffer,
  analyticsSummary,
  analyticsTotals,
  pruneAnalytics,
  clearAnalytics,
  AI_AGENTS,
  MAX_KEYS_PER_DAY,
  MAX_VISITORS_PER_DAY,
  OTHER,
  type Sql
} from "../src/analytics";

/** An in-memory database with the DO's sql.exec shape; `writes` counts
 *  INSERT/UPDATE/DELETE statements. */
function db(): { sql: Sql; raw: DatabaseSync; writes: () => number } {
  const raw = new DatabaseSync(":memory:");
  let writes = 0;
  const sql: Sql = {
    exec(query: string, ...b: any[]) {
      const many = b.length === 0 && query.split(";").filter((s) => s.trim()).length > 1;
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query)) writes++;
      const rows: any[] = many ? (raw.exec(query), []) : (raw.prepare(query).all(...b) as any[]);
      return Object.assign(rows[Symbol.iterator](), { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }) as any;
    }
  };
  return { sql, raw, writes: () => writes };
}
const one = (sql: Sql, q: string, ...b: any[]) => sql.exec(q, ...b).toArray()[0] as any;

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log("ok -", name);
}

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const html = (status = 200) => ({ status, headers: new Headers({ "content-type": "text/html;charset=utf-8" }) });
const plain = (status: number) => ({ status, headers: new Headers() });
const req = (url: string, headers: Record<string, string> = {}, method = "GET") => new Request(url, { method, headers: { "user-agent": CHROME, ...headers } });
const NOW = Date.parse("2026-11-30T12:00:00Z");
const SITE = { app: "site", env: "production", at: NOW };

test("AI crawlers and search engines are named, most specific first", () => {
  const cases: [string, string, string][] = [
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)", "GPTBot", "ai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot", "OAI-SearchBot", "ai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot", "ChatGPT-User", "ai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)", "ClaudeBot", "ai"],
    ["Claude-User/1.0", "Claude-User", "ai"],
    ["Mozilla/5.0 (compatible; Claude-SearchBot/1.0)", "Claude-SearchBot", "ai"],
    ["anthropic-ai", "anthropic-ai", "ai"],
    ["Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)", "PerplexityBot", "ai"],
    ["Mozilla/5.0 (compatible; Perplexity-User/1.0)", "Perplexity-User", "ai"],
    ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "Googlebot", "search"],
    ["Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)", "Bingbot", "search"],
    ["Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17 Safari/605.1.15 (Applebot/0.1)", "Applebot", "search"],
    ["Applebot-Extended/0.1", "Applebot-Extended", "ai"],
    ["CCBot/2.0 (https://commoncrawl.org/faq/)", "CCBot", "ai"],
    ["Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)", "Bytespider", "ai"],
    ["Mozilla/5.0 (compatible; Amazonbot/0.1)", "Amazonbot", "ai"],
    ["meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)", "meta-externalagent", "ai"],
    ["DuckAssistBot/1.2", "DuckAssistBot", "ai"],
    ["cohere-ai", "cohere-ai", "ai"],
    ["Mozilla/5.0 (compatible; Diffbot/0.1)", "Diffbot", "ai"],
    ["Mozilla/5.0 (compatible; YouBot (+http://about.you.com/youbot))", "YouBot", "ai"]
  ];
  for (const [ua, name, agent] of cases) assert.deepEqual(classifyAgent(ua), { agent, name }, ua);
  assert.equal(AI_AGENTS.length, 22);
});

test("other bots, link previews and people", () => {
  assert.deepEqual(classifyAgent(""), { agent: "bot", name: "no user agent" });
  assert.deepEqual(classifyAgent("Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)"), { agent: "bot", name: "ahrefsbot" });
  assert.deepEqual(classifyAgent("curl/8.4.0"), { agent: "bot", name: "curl" });
  assert.deepEqual(classifyAgent("WhatsApp/2.23.20.0 A"), { agent: "bot", name: "whatsapp" });
  assert.deepEqual(classifyAgent("Mozilla/5.0 (compatible; Google-InspectionTool/1.0)"), { agent: "bot", name: "google-inspectiontool" });
  assert.equal(classifyAgent("TelegramBot (like TwitterBot)").agent, "bot");
  assert.equal(classifyAgent("Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)").agent, "bot");
  assert.equal(classifyAgent("Mastodon/4.2.0 (http.rb/5.1.1; +https://mastodon.social/)").agent, "bot");
  assert.equal(classifyAgent("Mozilla/5.0 HeadlessChrome/120").agent, "bot");
  assert.deepEqual(classifyAgent(CHROME), { agent: "human" });
});

test("paths: no query string, id-like segments masked", () => {
  assert.equal(cleanPath("/pricing"), "/pricing");
  assert.equal(cleanPath("/blog/top-10-tips-for-2024-founders"), "/blog/top-10-tips-for-2024-founders");
  assert.equal(cleanPath("/u/jane@example.com/settings"), "/u/:id/settings");
  assert.equal(cleanPath("/u/jane%40example.com"), "/u/:id");
  assert.equal(cleanPath("/orders/1234567"), "/orders/:id");
  assert.equal(cleanPath("/2024/11"), "/2024/11");
  assert.equal(cleanPath("/r/3f2b8c1d-9a4e-4c2b-8f1a-0e9d7c6b5a43"), "/r/:id");
  assert.equal(cleanPath("/t/9f86d081884c7d659a2feaa0c55ad015"), "/t/:id");
  assert.equal(cleanPath("/reset/eyJhbGciOiJIUzI1NiJ9xYz12"), "/reset/:id");
  const h = hitFrom(req("https://acme.openpolsia.com/u/a@b.co?token=secret"), html(), "site", "production")!;
  assert.equal(h.path, "/u/:id");
});

test("a human page view with source and country", () => {
  const r = req("https://acme.openpolsia.com/pricing?utm_source=newsletter&x=1", { "sec-fetch-dest": "document" });
  const h = hitFrom(r, html(), "site", "production", { now: NOW, country: "nl" })!;
  assert.equal(h.view, true);
  assert.equal(h.path, "/pricing");
  assert.equal(h.source, "newsletter");
  assert.equal(h.country, "NL");
  assert.equal(hitFrom(r, html(), "site", "production", { country: "<x>" })!.country, undefined);
});

test("304 counts as a view for page-like paths, not for files", () => {
  assert.equal(hitFrom(req("https://a.openpolsia.com/about"), plain(304), "site", "production")!.view, true);
  assert.equal(hitFrom(req("https://a.openpolsia.com/index.html"), plain(304), "site", "production")!.view, true);
  assert.equal(hitFrom(req("https://a.openpolsia.com/style.css"), plain(304), "site", "production"), null);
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
  assert.equal(hitFrom(req("https://a.openpolsia.com/", { "user-agent": "GPTBot/1.2", "sec-purpose": "prefetch" }), html(), "site", "production"), null);
});

test("forms: a person's form POST; other writes are API calls; bots' writes aren't counted", () => {
  const post = (type: string, status = 303) => hitFrom(req("https://a.openpolsia.com/signup", { "content-type": type }, "POST"), plain(status), "site", "production");
  assert.equal(post("application/x-www-form-urlencoded")!.form, true);
  assert.equal(post("multipart/form-data; boundary=x")!.form, true);
  const api = post("application/json", 200)!;
  assert.equal(api.form, undefined);
  assert.equal(api.api, true);
  assert.equal(api.method, "POST");
  const del = hitFrom(req("https://b--a.openpolsia.com/api/items/123456", {}, "DELETE"), plain(204), "b", "production")!;
  assert.deepEqual([del.api, del.method, del.path], [true, "DELETE", "/api/items/:id"]);
  // A rejected form is an error, not a submission
  const bad = post("application/x-www-form-urlencoded", 400)!;
  assert.deepEqual([bad.form, bad.status], [undefined, 400]);
  assert.equal(hitFrom(req("https://a.openpolsia.com/signup", { "user-agent": "curl/8", "content-type": "application/x-www-form-urlencoded" }, "POST"), plain(200), "site", "production"), null);
});

test("errors: per path for people; bots' errors only as a count", () => {
  const nf = plain(404);
  const h = hitFrom(req("https://a.openpolsia.com/old-page?q=1"), nf, "site", "production")!;
  assert.deepEqual([h.status, h.path, h.view], [404, "/old-page", undefined]);
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  applyHits(
    sql,
    [
      { ...SITE, path: "/missing", status: 404, agent: "human" },
      { ...SITE, path: "/wp-login.php", status: 404, agent: "bot", name: "scanbot" },
      { ...SITE, path: "/llms.txt", status: 404, agent: "ai", name: "ClaudeBot" },
      { ...SITE, path: "/api", status: 500, agent: "human", exception: true },
      { ...SITE, path: "/x", status: 500, agent: "bot", name: "scanbot", exception: true }
    ],
    NOW
  );
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.deepEqual([s.totals.e4, s.totals.e5, s.totals.berr, s.totals.exc], [1, 1, 3, 2]);
  assert.deepEqual(s.errors.map((e) => `${e.status} ${e.path}`).sort(), ["404 /missing", "500 /api"]);
  assert.deepEqual(s.exceptions, [{ key: "/api", n: 1 }]);
  // No per-path rows for bots (only AI crawlers' pages)
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM an_dim WHERE key LIKE '%wp-login%' OR key = '/x'").c, 0);
  assert.equal(one(sql, "SELECT n FROM an_dim WHERE kind = 'aipage'").n, 1);
});

test("aggregation: views, unique visitors, sources, countries, crawlers, forms, API calls", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const base = { ...SITE, status: 200, agent: "human" };
  const n = applyHits(
    sql,
    [
      { ...base, path: "/", view: true, visitor: "aa11", source: "x_post", country: "NL" },
      { ...base, path: "/pricing", view: true, visitor: "aa11", country: "NL" },
      { ...base, path: "/", view: true, visitor: "bb22", source: "reddit.com", country: "US" },
      { ...base, path: "/signup", status: 303, form: true },
      { ...base, path: "/api/save", api: true, method: "PUT" },
      { ...base, path: "/", agent: "ai", name: "GPTBot" },
      { ...base, path: "/pricing", agent: "ai", name: "GPTBot" },
      { ...base, path: "/", agent: "search", name: "Googlebot" },
      { ...base, path: "/", agent: "bot", name: "ahrefsbot" },
      { ...base, app: "shop", env: "preview", path: "/", view: true, visitor: "aa11" },
      { ...base, app: "Bad Name", path: "/" },
      { ...base, env: "staging", path: "/" },
      "junk"
    ],
    NOW
  );
  assert.equal(n, 10);
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  const t = s.totals;
  assert.deepEqual([t.views, t.visitors, t.forms, t.api, t.ai, t.search, t.bots, t.e4], [3, 2, 1, 1, 2, 1, 1, 0]);
  assert.equal(s.series.length, 7);
  assert.equal(s.series[6].visitors, 2);
  assert.deepEqual(s.pages, [{ key: "/", n: 2 }, { key: "/pricing", n: 1 }]);
  assert.deepEqual(s.sources.map((x) => x.key).sort(), ["reddit.com", "x_post"]);
  assert.deepEqual(s.countries, [{ key: "NL", n: 2 }, { key: "US", n: 1 }]);
  assert.deepEqual(s.forms, [{ key: "/signup", n: 1 }]);
  assert.deepEqual(s.apiCalls, [{ key: "PUT /api/save", n: 1 }]);
  assert.deepEqual(s.search, [{ name: "Googlebot", what: "Google Search and AI Overviews", n: 1 }]);
  assert.deepEqual(s.ai.map((a) => [a.name, a.n, a.pages.length]), [["GPTBot", 2, 2]]);
  assert.deepEqual(s.bots, [{ key: "ahrefsbot", n: 1 }]);
  assert.equal(s.visitorsCapped, false);
  assert.equal(analyticsSummary(sql, "shop", "preview", 7, NOW).totals.visitors, 1);
  // The same visitor the next day is a new visitor (hashes are per day)
  applyHits(sql, [{ ...base, path: "/", view: true, visitor: "aa11", at: NOW + 86400000 }], NOW + 86400000);
  assert.equal(analyticsSummary(sql, "site", "production", 7, NOW + 86400000).totals.visitors, 3);
  assert.deepEqual(analyticsTotals(sql, NOW + 86400000).map((x) => `${x.app}:${x.env}`), ["shop:preview", "site:production"]);
});

test("buffer: counts in memory, one upsert per counter row and key", () => {
  const { sql, writes } = db();
  ensureAnalytics(sql, NOW);
  pruneAnalytics(sql, NOW, true);
  const b = new AnalyticsBuffer();
  for (let i = 0; i < 60; i++) b.add({ ...SITE, path: "/", status: 200, agent: "bot", name: "ahrefsbot" }, NOW);
  for (let i = 0; i < 40; i++) b.add({ ...SITE, path: "/", status: 200, agent: "human", view: true, visitor: "cc" + (i % 4) }, NOW);
  assert.equal(b.size, 100);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM an_day").c, 0, "nothing written before the flush");
  const before = writes();
  assert.equal(b.flush(sql, NOW), 100);
  // 4 visitor inserts + 1 an_day upsert + 2 dims (bot name, page): each an
  // UPDATE then an INSERT the first time
  assert.ok(writes() - before <= 10, `writes: ${writes() - before}`);
  assert.equal(b.size, 0);
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.deepEqual([s.totals.bots, s.totals.views, s.totals.visitors], [60, 40, 4]);
  assert.deepEqual(s.bots, [{ key: "ahrefsbot", n: 60 }]);
  // A second flush adds (+k) to the same rows
  b.add({ ...SITE, path: "/", status: 200, agent: "bot", name: "ahrefsbot" }, NOW);
  b.flush(sql, NOW);
  assert.equal(analyticsSummary(sql, "site", "production", 7, NOW).bots[0].n, 61);
  assert.equal(b.flush(sql, NOW), 0, "an empty flush writes nothing");
});

test("previous period, for comparison", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const old = NOW - 8 * 86400000;
  pruneAnalytics(sql, old, true);
  applyHits(sql, [{ ...SITE, path: "/", status: 200, agent: "human", view: true, visitor: "cc", at: old }], old);
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.equal(s.totals.views, 0);
  assert.equal(s.previous.views, 1);
});

test("bounded: at most MAX_KEYS_PER_DAY keys per kind, the rest under (other)", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const hits = Array.from({ length: MAX_KEYS_PER_DAY + 30 }, (_, i) => ({ ...SITE, path: `/p${i}`, status: 404, agent: "human" }));
  for (let i = 0; i < hits.length; i += 50) applyHits(sql, hits.slice(i, i + 50), NOW);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM an_dim WHERE kind = 'err'").c, MAX_KEYS_PER_DAY + 1);
  assert.equal(one(sql, "SELECT n FROM an_dim WHERE kind = 'err' AND key = ?", OTHER).n, 30);
  // Within one flush too
  const { sql: sql2 } = db();
  ensureAnalytics(sql2, NOW);
  applyHits(sql2, hits.slice(0, 100), NOW);
  applyHits(sql2, hits.slice(100), NOW);
  assert.equal(one(sql2, "SELECT COUNT(*) AS c FROM an_dim WHERE kind = 'err'").c, MAX_KEYS_PER_DAY + 1);
  // Batches are capped too
  assert.equal(applyHits(sql, Array.from({ length: 500 }, () => hits[0]), NOW), 100);
});

test("visitors: capped per day, shown as N+", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  sql.exec("INSERT INTO an_day (app, env, day, views, visitors) VALUES ('site', 'production', '2026-11-30', ?, ?)", MAX_VISITORS_PER_DAY, MAX_VISITORS_PER_DAY);
  applyHits(sql, [{ ...SITE, path: "/", status: 200, agent: "human", view: true, visitor: "ffff" }], NOW);
  const s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.equal(s.totals.visitors, MAX_VISITORS_PER_DAY);
  assert.equal(s.visitorsCapped, true);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM an_visitor").c, 0, "no hash stored past the cap");
});

test("retention: 90 days, today's visitor hashes, no hourly table", () => {
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const h = (at: number) => ({ ...SITE, path: "/", status: 200, agent: "human", view: true, visitor: "dd" + at.toString(16), at });
  for (const daysAgo of [0, 1, 2, 89, 90, 120]) {
    const at = NOW - daysAgo * 86400000;
    pruneAnalytics(sql, at, true);
    applyHits(sql, [h(at)], at);
  }
  pruneAnalytics(sql, NOW, true);
  const days = sql.exec("SELECT day FROM an_day ORDER BY day").toArray().map((r: any) => r.day);
  assert.deepEqual(days, ["2026-09-02", "2026-11-28", "2026-11-29", "2026-11-30"]);
  assert.deepEqual(sql.exec("SELECT DISTINCT day FROM an_visitor").toArray().map((r: any) => r.day), ["2026-11-30"]);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'an_hour'").c, 0);
  // The daily guard: a second prune the same day does nothing
  sql.exec("INSERT INTO an_day (app, env, day) VALUES ('site', 'production', '2020-01-01')");
  pruneAnalytics(sql, NOW);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM an_day WHERE day = '2020-01-01'").c, 1);
  pruneAnalytics(sql, NOW + 86400000);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM an_day WHERE day = '2020-01-01'").c, 0);
  clearAnalytics(sql, "site");
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM an_day").c, 0);
});

test("one-time move of the old website numbers, then the old rows are cleared", () => {
  const { sql } = db();
  sql.exec("CREATE TABLE site_day (day TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, visitors INTEGER NOT NULL DEFAULT 0, signups INTEGER NOT NULL DEFAULT 0)");
  sql.exec("CREATE TABLE site_visitor (day TEXT NOT NULL, hash TEXT NOT NULL, signups INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, hash))");
  sql.exec("CREATE TABLE site_ref (day TEXT NOT NULL, host TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, host))");
  sql.exec("INSERT INTO site_day VALUES ('2026-11-29', 10, 4, 1), ('2026-11-30', 3, 2, 0), ('2026-01-01', 99, 9, 2)");
  sql.exec("INSERT INTO site_ref VALUES ('2026-11-29', 'x_post', 5), ('2026-01-01', 'old.example', 7)");
  sql.exec("INSERT INTO site_visitor VALUES ('2026-11-30', 'ee55', 0), ('2026-11-29', 'dd44', 0)");
  ensureAnalytics(sql, NOW);
  ensureAnalytics(sql, NOW); // only once
  let s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.deepEqual([s.totals.views, s.totals.visitors], [13, 6]);
  assert.deepEqual(s.sources, [{ key: "x_post", n: 5 }]);
  // Old rows: views and visitors zeroed (sign-ups kept), sources and hashes gone
  assert.deepEqual(sql.exec("SELECT day, views, visitors, signups FROM site_day ORDER BY day").toArray().map((r: any) => [r.day, r.views, r.visitors, r.signups]), [
    ["2026-01-01", 0, 0, 2],
    ["2026-11-29", 0, 0, 1],
    ["2026-11-30", 0, 0, 0]
  ]);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM site_ref").c, 0);
  assert.equal(one(sql, "SELECT COUNT(*) AS c FROM site_visitor").c, 0);
  // Today's known visitor isn't counted twice
  applyHits(sql, [{ ...SITE, path: "/", status: 200, agent: "human", view: true, visitor: "ee55" }], NOW);
  s = analyticsSummary(sql, "site", "production", 7, NOW);
  assert.deepEqual([s.totals.views, s.totals.visitors], [14, 6]);
});

test("panel from stored data: escapes visitor-made strings, empty state, switches, N+", () => {
  const render = new Function(ANALYTICS_PANEL_SCRIPT + "; return renderAnalyticsPanel;")() as (d: any, o?: any) => string;
  const { sql } = db();
  ensureAnalytics(sql, NOW);
  const evil = '/"><img src=x onerror=alert(1)>';
  applyHits(
    sql,
    [
      { ...SITE, path: evil, status: 200, agent: "human", view: true, visitor: "ab", source: "<b>x</b>" },
      { ...SITE, path: evil, status: 404, agent: "ai", name: "<svg/onload=1>" },
      { ...SITE, path: evil, status: 200, agent: "human", api: true, method: "POST" }
    ],
    NOW
  );
  const out = render(analyticsSummary(sql, "site", "production", 7, NOW));
  assert.ok(!out.includes("<img"), "no raw img tag");
  assert.ok(!out.includes("<b>x"), "no raw b tag");
  assert.ok(!out.includes("<svg/"), "no raw svg from a name");
  assert.ok(out.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(out.includes('data-an-set="days"') && !out.includes('data-an-set="env"') && out.includes("Visitors per day") && out.includes("API calls"));
  const capped = render({ ...analyticsSummary(sql, "site", "production", 7, NOW), totals: { ...analyticsSummary(sql, "site", "production", 7, NOW).totals, visitors: 20000 }, visitorsCapped: true });
  assert.ok(capped.includes("20,000+"));
  const fresh = db().sql;
  ensureAnalytics(fresh, NOW);
  const empty = render(analyticsSummary(fresh, "site", "production", 7, NOW));
  assert.ok(empty.includes("No visits") && !empty.includes('data-an-set="env"'));
});

console.log(`\n${passed} tests passed`);
