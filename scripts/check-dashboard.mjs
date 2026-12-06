// Dashboard checks (no browser needed): node scripts/check-dashboard.mjs
// Since the move to Claude (research/mcp-only.md step 8) /dashboard serves
// one screen (pages/moved.ts, checked first below; the worker's routes in
// scripts/move-test.ts). The old dashboard's renderers stay until step 9
// deletes them (open tabs still call its API), so their checks stay too.
// - The moved screen: OpenPolsia moved to Claude, Add to Claude with the
//   landing page's own link, the Code tab hint, connected agents with
//   Revoke (escaped), Billing, Sign out; a notice only from the fixed list;
//   no paragraphs of explanation; its inline script parses.
// - Server and browser renderers give byte-identical HTML for the same data:
//   the Apps column (apps-card.ts, with one line per own domain), the Email
//   box (email-box.ts) and the left panel panes (side-panel.ts), the
//   Documents list with its repo links and its Files section included.
// - The app card's crons: one compact line each (last result, name,
//   schedule, next run).
// - The app card stays calm: one head line (status dot, address, "updated",
//   a ⋯ menu with the preview, Domains, Logs and Roll back), a line with
//   Configure only for a domain that isn't live yet, no setup inline; one
//   line of numbers (visitors, page views, form submissions, sparkline,
//   7d/30d) with the errors visitors hit in red only when there are any;
//   sign-ups (three, "All N"); everything else, the footnote included, in
//   Details.
// - The domain page (domain-page.ts) and its panel renderer
//   (renderDomainPanel, domain-panel.ts): short steps with one record table
//   (www and the bare domain together), Connect with Cloudflare, the "Try
//   again" notices; DNS text and Cloudflare's words are escaped; its inline
//   script parses.
// - Text from the AI, visitors and email is escaped (no raw <script> or
//   attribute break-outs).
// - One Business section at the top of the third column: name, description
//   and plan, then payments (#payments-box) and usage (#usage-box), each
//   re-rendered by refreshDashboard with the same HTML as the server's; no
//   Payments or Usage heading of their own. Payments before live is set up:
//   test and live state, test revenue and payments next to live ones; once
//   live takes payments: one status line, live revenue and payments only,
//   test mode in a closed fold at the bottom (kept open across live
//   updates).
// - The Secrets card (one compact row per key: name, masked value, where it
//   was used; an empty row to add one; no intro) and the AI's "Add key" card
//   in "Needs you": same HTML on both sides, the AI's reason escaped, never
//   a value. Its .env parser (pasting a .env fills one row per key).
// - Every inline <script> of the rendered dashboard (and the Tasks page)
//   parses.
// - Tool calls in the chat and the task log (chat-items.ts): one item per
//   call, its result folded in by call id (older rows: the first open call
//   of the same tool), a spinner while a running turn waits for it, plain
//   labels, escaped; the dashboard and the Tasks page use it.
// - No kind of app ("static app", "app with database") on the app cards or
//   in the tool labels.
// - The chat loads the newest page, older pages on scroll, then only rows
//   after its cursor; rows cut in the list are fetched when opened; a call
//   waits (spinner) only while its own run runs; no second message while a
//   turn runs.
// - Scrolling (chatFollower, dashboard chat and Tasks page): the bottom is
//   followed only while the reader is there; a scroll up stops it and new
//   content shows "New messages"; older rows keep the view in place.
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "op-dash-"));
const entry = join(dir, "entry.ts");
writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(join(root, "src/pages/apps-card.ts"))};`,
    `export { paymentsHTML, PAYMENTS_SCRIPT } from ${JSON.stringify(join(root, "src/pages/payments-panel.ts"))};`,
    `export * from ${JSON.stringify(join(root, "src/pages/email-box.ts"))};`,
    `export * from ${JSON.stringify(join(root, "src/pages/side-panel.ts"))};`,
    `export { DOMAIN_PANEL_SCRIPT } from ${JSON.stringify(join(root, "src/pages/domain-panel.ts"))};`,
    `export { domainPageHTML } from ${JSON.stringify(join(root, "src/pages/domain-page.ts"))};`,
    `export { buildGuide } from ${JSON.stringify(join(root, "src/domain-guide.ts"))};`,
    `export * from ${JSON.stringify(join(root, "src/pages/secrets-card.ts"))};`,
    `export { needsYouHTML, NEEDS_YOU_SCRIPT } from ${JSON.stringify(join(root, "src/pages/needs-you.ts"))};`,
    `export { REPOS_SCRIPT } from ${JSON.stringify(join(root, "src/pages/repos.ts"))};`,
    `export { dashboardHTML } from ${JSON.stringify(join(root, "src/pages/dashboard.ts"))};`,
    `export { usageHTML, USAGE_SCRIPT } from ${JSON.stringify(join(root, "src/pages/usage-panel.ts"))};`,
    `export { CHAT_ITEMS_SCRIPT } from ${JSON.stringify(join(root, "src/pages/chat-items.ts"))};`,
    `export { tasksPageHTML } from ${JSON.stringify(join(root, "src/pages/tasks.ts"))};`,
    `export { movedPageHTML, movedNotice, ADD_TO_CLAUDE_URL } from ${JSON.stringify(join(root, "src/pages/moved.ts"))};`
  ].join("\n")
);
await build({ entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", outfile: join(dir, "out.mjs"), logLevel: "error" });
const m = await import(pathToFileURL(join(dir, "out.mjs")).href);
rmSync(dir, { recursive: true, force: true });

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) console.log("ok   " + name);
  else {
    failures++;
    console.log("FAIL " + name + (detail ? "\n" + detail : ""));
  }
};
const firstDiff = (a, b) => {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `at ${i}:\n  server: ${JSON.stringify(a.slice(Math.max(0, i - 60), i + 80))}\n  client: ${JSON.stringify(b.slice(Math.max(0, i - 60), i + 80))}`;
};

// ---------- The moved screen (what /dashboard serves now) ----------
{
  const grants = [
    { id: "g1", client: 'Claude <img src=x onerror="alert(1)">', createdAt: "2026-12-01T00:00:00Z", lastUsedAt: "2026-12-05T10:00:00Z" },
    { id: 'g"2', client: "Cursor", createdAt: "2026-12-01T00:00:00Z", lastUsedAt: null }
  ];
  const html = m.movedPageHTML({ user: "Ada <b>", grants, notice: m.movedNotice(new URLSearchParams("billing=success")) });
  const landing = readFileSync(join(root, "public/mcp.html"), "utf8");
  check("moved screen: the title says it moved to Claude", html.includes("<h1>OpenPolsia moved to <em>Claude</em></h1>"));
  check(
    "moved screen: Add to Claude uses the landing page's own link (new tab), with the Code tab hint",
    landing.includes(m.ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")) &&
      html.includes(`href="${m.ADD_TO_CLAUDE_URL.replace(/&/g, "&amp;")}" target="_blank" rel="noopener"`) &&
      html.includes("Then open the Code tab in the Claude app.")
  );
  check(
    "moved screen: one compact row per agent, escaped, with Revoke",
    html.includes("Claude &lt;img src=x onerror=&quot;alert(1)&quot;&gt;") && !html.includes("<img src=x") && html.includes('data-grant="g&quot;2"') && html.includes("not used yet") && html.includes("used 2026-12-05") && (html.match(/>Revoke<\/button>/g) || []).length === 2
  );
  check("moved screen: Billing (Stripe's portal) and Sign out", html.includes("fetch('/api/billing/portal'") && html.includes(">Billing</a>") && html.includes("fetch('/api/auth/sign-out'") && html.includes(">Sign out</a>"));
  check("moved screen: the user's name escaped", html.includes("Ada &lt;b&gt;") && !html.includes("Ada <b>"));
  check("moved screen: one notice line, nothing else to read", (html.match(/<p[ >]/g) || []).length === 1 && html.includes('<p class="notice">Subscribed. Thank you.</p>'));
  check("moved screen: unknown return values show nothing", m.movedNotice(new URLSearchParams("billing=<script>&payments=x")) === null);
  let parses = true;
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    try {
      new Function(js);
    } catch {
      parses = false;
    }
  }
  check("moved screen: its inline script parses", parses);
}

// Browser scripts in one scope, like the dashboard page
const client = new Function(
  `var COMPANY_ID = 'c1', COMPANY_SLUG = 'acme', PROTOCOL = 'https', BASE_DOMAIN = 'openpolsia.app', APPS_STATE = null;
   var document = { getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; }, addEventListener: function() {} };
   var localStorage = { getItem: function() { return null; }, setItem: function() {} };
   function refreshDashboard() {}
   ${m.APPS_SCRIPT}
   ${m.EMAIL_BOX_SCRIPT}
   ${m.SIDE_PANEL_SCRIPT}
   ${m.SECRETS_SCRIPT}
   ${m.NEEDS_YOU_SCRIPT}
   ${m.REPOS_SCRIPT}
   ${m.USAGE_SCRIPT}
   return { renderUsage: renderUsage, renderAnalyticsPanel: renderAnalyticsPanel, renderAnalyticsDetails: renderAnalyticsDetails, localTimeText: localTimeText, renderAppsColumn: renderAppsColumn, renderAppLogs: renderAppLogs, renderEmailBox: renderEmailBox, renderTasksPane: renderTasksPane, renderRoutinesPane: renderRoutinesPane, renderDocumentsPane: renderDocumentsPane, renderFilesSection: renderFilesSection, sideFileName: sideFileName, renderSecrets: renderSecrets, secretParseEnv: secretParseEnv, renderNeedsYou: renderNeedsYou, sideReposLogin: sideReposLogin };`
)();

const EVIL = `"><script>alert(1)</script><img src=x onerror=alert(2)>'`;
const t = "2026-11-30T10:15:00.000Z";
const version = (id) => ({ id, hash: "abc", files: 3, bytes: 1200, created_at: t });
const app = (o) => ({
  main: false, kind: "static", folder: "apps/x", database: false, previewUrl: null, previewToken: null, liveUrl: null,
  preview: null, production: null, previewAhead: false, canRollback: false, databaseBytes: { preview: 0, production: 0 },
  disabled: null, lastError: null, ...o
});
// A DomainStatus (domain-setup.ts) as the domain page gets it, with the real guide
const domain = (o) => ({
  app: "site", env: "production", hostname: "www.acme.example", zone: "acme.example", provider: { key: o.providerKey || "godaddy", name: "GoDaddy" },
  live: true, stage: "live", stageLabel: "Live.", verified: true, status: "active", sslStatus: "active", setupMethod: null,
  guide: m.buildGuide({ hostname: o.hostname || "www.acme.example", zone: "acme.example", provider: o.providerKey || "godaddy" }), diagnosis: null,
  bare: { possible: true, hostname: "acme.example", added: false, live: false, ok: false, mode: "forward" },
  badge: "live", problem: null,
  checkedAt: t, createdAt: t, releaseAt: null, ...o
});
const pending = (o) => domain({
  live: false, stage: "record", stageLabel: "Waiting for the record.", badge: "action", problem: EVIL,
  diagnosis: { stage: "record", summary: EVIL, recordOk: false, checks: [{ ok: false, title: "x", line: EVIL, weSee: "WE_SEE_PROSE", weNeed: EVIL, fix: EVIL }], apex: null },
  ...o
});
// What the dashboard card gets (domainSummary in domain-setup.ts)
const toSummary = (d) => ({ app: d.app, env: d.env, hostname: d.hostname, live: d.live, badge: d.badge, problem: d.problem });
const base = { companyId: "c1", cloudflare: false, slug: "acme", protocol: "https", baseDomain: "openpolsia.app", eligible: true, inactive: false, subscribed: true };
const site = { days: 7, visitors: 12, views: 40, signups: 3, referrers: [{ host: "news.example", n: 5 }, { host: EVIL, n: 1 }] };

const cases = {
  "no apps yet (website placeholder)": { ...base, apps: [], site, signups: {}, domains: [] },
  "not eligible": { ...base, eligible: false, subscribed: false, apps: [app({ name: "site", main: true, production: version("p1"), preview: version("v1"), previewToken: "tok12345" })], site, signups: {}, domains: [] },
  "inactive company": { ...base, eligible: false, inactive: true, apps: [app({ name: "site", main: true, production: version("p1") })], site, signups: {}, domains: [] },
  "everything": {
    ...base,
    apps: [
      app({ name: "booking", kind: "worker", database: true, preview: version("v2"), previewToken: "abcdefgh12", previewAhead: true, lastError: { env: "preview", at: t, message: EVIL + "\nsecond line" }, scriptRuns: [
        { id: "r3", env: "production", script: "scripts/fix.sql", status: "ok", rowsChanged: 3, startedAt: t, restoredAt: t },
        { id: "r2", env: "preview", script: "scripts/" + EVIL + ".js", status: "failed", rowsChanged: 0, startedAt: t, restoredAt: null },
        { id: "r1", env: "preview", script: "scripts/one.sql", status: "running", rowsChanged: null, startedAt: t, restoredAt: null },
        { id: "r0", env: "preview", script: "scripts/old.sql", status: "ok", rowsChanged: 1, startedAt: t, restoredAt: null }
      ], crons: [
        { name: "newsletter", schedule: "0 9 * * 1", nextRunAt: t, lastRun: { status: "ok", startedAt: t, ms: 120, manual: false, env: "production" } },
        { name: "cleanup", schedule: "*/15 * * * *", nextRunAt: t, lastRun: { status: "failed", startedAt: t, ms: 30000, manual: true, env: "production" } },
        { name: "fresh", schedule: EVIL, nextRunAt: null, paused: "off", lastRun: null }
      ] }),
      app({ name: "site", main: true, kind: "worker", database: true, production: version("p1"), preview: version("v1"), previewToken: "tok12345", previewAhead: true, canRollback: true }),
      app({ name: "calc", production: version("p3"), disabled: { at: t, reason: "x" } }),
      // A private tool app of the AI (never live) and one that was put live
      app({ name: "tool-pdf", kind: "worker", preview: version("v4"), previewToken: "tooltok123", lastError: { env: "preview", at: t, message: EVIL } }),
      app({ name: "tool-live", production: version("p5") })
    ],
    site,
    signups: { site: { total: 7, recent: [{ email: EVIL + "@x.com", created_at: t }, { email: "b@example.com", created_at: t }] }, booking: { total: 0, recent: [] } },
    domains: [
      domain({}),
      pending({ hostname: "preview.acme.example", env: "preview", verified: false, status: "unverified", bare: { possible: false, hostname: null, added: false, live: false, ok: false, mode: null } }),
      pending({ hostname: EVIL, app: "booking", status: "pending", sslStatus: "pending_validation", badge: "setting_up" })
    ].map(toSummary),
    cloudflare: true
  }
};

for (const [name, input] of Object.entries(cases)) {
  const s = m.appsColumnHTML(input);
  const c = client.renderAppsColumn(input);
  check(`apps column parity: ${name}`, s === c, s === c ? "" : firstDiff(s, c));
  check(`apps column escaping: ${name}`, !s.includes("<script>alert") && !s.includes("<img src=x"), s);
}
const main = m.appsColumnHTML(cases.everything);
check("website card comes first", main.indexOf('data-app="site"') < main.indexOf('data-app="booking"'));
check("analytics slot per app", ['site', 'booking', 'calc'].every((n) => main.includes(`app-analytics" data-app="${n}"`) || main.includes(`app-analytics" data-app="${n}"`)));
// The analytics panel (analytics-panel.ts): one host per app, always the
// live numbers (no preview switch), and the website's panel also before it
// exists
check(
  "analytics panel host per app",
  ["site", "booking", "calc"].every((n) => main.includes(`<div class="an-host" data-app="${n}">`)) && !main.includes("data-preview")
);
check("analytics panel for the website placeholder", m.appsColumnHTML(cases["no apps yet (website placeholder)"]).includes('<div class="an-host" data-app="site">'));
check(
  "tool app: a quiet folded card, no address, preview link or analytics",
  main.includes('<details class="section app-card app-tool" data-app="tool-pdf">') && !main.includes("tooltok123") &&
    !main.includes('data-app="tool-pdf" data-env') && !main.includes('<div class="an-host" data-app="tool-pdf">')
);
check("tool app put live: a normal card", main.includes('<div class="an-host" data-app="tool-live">') && !main.includes('app-tool" data-app="tool-live"'));
// Logs (app-logs.ts): a closed fold per worker app, nothing for static apps
// or the AI's tool apps; the lines are loaded only when it is opened
const logsFold = (n) => `<details class="section-item app-logs" data-app="${n}" ontoggle="appLogsToggle(this)"><summary class="app-logs-sum">Logs</summary><div class="app-logs-body"></div></details>`;
check("logs fold for worker apps (website and apps)", main.includes(logsFold("site")) && main.includes(logsFold("booking")));
check("no logs fold for static apps or tool apps", !main.includes('app-logs" data-app="calc"') && !main.includes('app-logs" data-app="tool-pdf"') && !main.includes('app-logs" data-app="tool-live"'));
check("logs fold is closed and empty in the render", !/<details class="section-item app-logs"[^>]* open/.test(main));
{
  const lines = [
    { at: t, level: "request", status: 500, text: `POST /x?email=… 500 3ms` },
    { at: t, level: "exception", status: null, text: `TypeError: ${EVIL}\n    at fetch (index.js:3:9)` },
    { at: t, level: "log", status: null, text: EVIL },
    { at: t, level: "warn", status: null, text: "slow" }
  ];
  const html = client.renderAppLogs({ app: "booking", env: "production", lines }, "production");
  check("logs: app output escaped", !html.includes("<script>alert") && !html.includes("<img src=x") && html.includes("&lt;script&gt;alert(1)"), html);
  check("logs: errors and 5xx requests stand out", (html.match(/app-log-bad/g) || []).length === 2 && html.includes("app-log-warn"));
  check("logs: live/preview switch and refresh", html.includes('data-env="production" aria-pressed="true"') && html.includes('data-env="preview" aria-pressed="false"') && html.includes(">Refresh<"));
  const empty = client.renderAppLogs({ app: "booking", env: "preview", lines: [] }, "preview");
  check("logs: empty preview says so", empty.includes("No log lines yet.") && empty.includes('data-env="preview" aria-pressed="true"'));
  const err = client.renderAppLogs({ error: EVIL }, "production");
  check("logs: an error is escaped", !err.includes("<script>alert"));
}
// App script runs (app-scripts.ts): the last three, compact, on the card
{
  const box = (main.match(/<div class="section-item app-scripts">[\s\S]*?<\/div><\/div><\/div>/) || [""])[0];
  check("script runs: at most three, newest first", (main.match(/class="app-row app-script"/g) || []).length === 3 && main.indexOf(">fix.sql<") < main.indexOf(">one.sql<") && !main.includes(">old.sql<"), box);
  check("script runs: status, environment, rows, undone", main.includes('<span class="badge badge-completed">OK</span><span class="app-script-name">fix.sql</span><span class="item-meta app-inline">Live · 3 rows · ') && main.includes(">Undone<") && main.includes('<span class="badge badge-failed">Failed</span>') && main.includes(">Running<"));
  check("script runs: names escaped", !box.includes("<script>alert"));
  check("no script runs: no section", !m.appsColumnHTML(cases["not eligible"]).includes("app-scripts"));
}
// Crons (app-crons.ts): one compact line each, on the card of the app
{
  check(
    "crons: last result, name, schedule and next run",
    main.includes('<div class="section-item app-crons"><div class="item-meta">Scheduled jobs</div><div class="app-row app-cron"><span class="badge badge-completed" title="Last run 2026-11-30 10:15 UTC">OK</span><span class="app-cron-name">newsletter</span><span class="item-meta app-inline">0 9 * * 1 · next <span class="local-time"') &&
      main.includes('<span class="badge badge-failed" title="Last run 2026-11-30 10:15 UTC">Failed</span><span class="app-cron-name">cleanup</span>'),
    main
  );
  check("crons: never run and paused (app off) say so, schedule escaped", main.includes('<div class="app-row app-cron"><span class="app-cron-name">fresh</span>') && main.includes(" · paused</span>") && !/app-cron[^]*<script>alert/.test(main.slice(main.indexOf("app-crons"), main.indexOf("app-crons") + 2000)));
  check("no crons: no section", !m.appsColumnHTML(cases["not eligible"]).includes("app-crons"));
  for (const [paused, text] of [["plan", "paused (plan)"], ["limit", "paused (daily limit)"]]) {
    const input = { ...cases["not eligible"], apps: [app({ name: "news", kind: "worker", production: version("p9"), crons: [{ name: "digest", schedule: "0 9 * * 1", nextRunAt: null, paused, lastRun: null }] })] };
    const s = m.appsColumnHTML(input);
    check(`crons paused (${paused}): parity and text`, s === client.renderAppsColumn(input) && s.includes(`0 9 * * 1 · ${text}</span>`), s);
  }
}
check("no old 7-day numbers in the cards", !main.includes("app-stats") && !main.includes("last 7 days"));
const day = (d, o = {}) => ({ day: d, views: 0, visitors: 0, forms: 0, ai: 0, bots: 0, e4: 0, e5: 0, exc: 0, probes: 0, ...o });
const zero = { views: 0, visitors: 0, forms: 0, api: 0, ai: 0, search: 0, bots: 0, e4: 0, e5: 0, berr: 0, exc: 0, probes: 0 };
const summary = {
  app: "site", env: "production", days: 7, from: "2026-11-24", to: "2026-11-30",
  totals: { ...zero, views: 40, visitors: 20000, forms: 3, api: 2, ai: 5, search: 3, bots: 2, e4: 4, e5: 1, berr: 2, exc: 1, probes: 1380 },
  previous: { ...zero, views: 20, visitors: 6 },
  visitorsCapped: true,
  series: ["24", "25", "26", "27", "28", "29", "30"].map((d, i) => day("2026-11-" + d, { visitors: i, views: 2 * i })),
  sources: [{ key: EVIL, n: 3 }], pages: [{ key: "/" + EVIL, n: 9 }], countries: [{ key: "NL", n: 4 }], forms: [{ key: "/signup" + EVIL, n: 3 }],
  apiCalls: [{ key: "POST /" + EVIL, n: 2 }], search: [{ name: EVIL, what: EVIL, n: 3 }],
  ai: [{ name: EVIL, what: EVIL, n: 5, pages: [{ path: EVIL, n: 2 }] }], bots: [{ key: EVIL, n: 2 }],
  errors: [{ status: 404, path: EVIL, n: 4 }, { status: 500, path: "/signup", n: 1 }], exceptions: [{ key: EVIL, n: 1 }],
  probes: [{ key: "/.env", n: 900 }, { key: "/wp-admin/" + EVIL, n: 480 }]
};
const panel = client.renderAnalyticsPanel(summary);
const details = client.renderAnalyticsDetails(summary);
check("analytics panel escaping", [panel, details].every((h) => !h.includes("<script>alert") && !h.includes("<img src=x") && !h.includes(`"><script`)), panel + details);
// The card shows one line: visitors · page views · form submissions, a
// sparkline and a small 7d/30d switch; the rest is in Details
check(
  "analytics on the card: one line of visitors, page views and form submissions, a sparkline, a small period switch",
  panel.includes("<b>20,000+</b> visitors") && panel.includes("<b>40</b> page views") && panel.includes("<b>3</b> form submissions") &&
    panel.includes('class="an-spark"') && panel.includes('data-an-set="days" data-v="7" aria-label="7 days" aria-pressed="true">7d<') && panel.includes(">30d<") &&
    !panel.includes('data-an-set="env"') && !panel.includes("Preview"),
  panel
);
check(
  "analytics on the card: no chart, crawlers, search engines, sources or footnote (those are in Details)",
  !/an-chart|<svg viewBox="0 -12|AI crawler|search engine|Read by AI|Where visitors|No cookies|an-stat/.test(panel),
  panel
);
check(
  "analytics Details: chart and table, every number with its change, lists, search engines and API calls apart",
  details.includes("Visitors per day") && details.includes("Show as table") && details.includes("Read by AI") && details.includes("Search engines") &&
    details.includes("API calls") && details.includes("search engine requests") && details.includes("AI crawler requests") && details.includes("20,000+") &&
    details.includes("↑ 100% vs previous 7 days") && details.includes("Where visitors come from") && details.includes("Top pages") && details.includes("Countries"),
  details
);
check("analytics Details: how it is counted, once, at the bottom", details.endsWith('<div class="an-note">No cookies or IP addresses; bots aren&#39;t counted as visitors. Days in UTC.</div>'));
// Errors: only what visitors really hit (5xx, crashes included), in red,
// only when there are any; missing pages and scanners' probes are in Details
check("errors on the card: the 5xx visitors hit, in red, opening Details", panel.includes('<button type="button" class="an-err" data-an-open="more">1 error for visitors</button>'), panel);
const many = client.renderAnalyticsPanel({ ...summary, totals: { ...summary.totals, e5: 3 } });
check("errors on the card: plural", many.includes(">3 errors for visitors</button>"));
const noErrors = client.renderAnalyticsPanel({ ...summary, totals: { ...summary.totals, e4: 1395, e5: 0, exc: 0 } });
check("errors on the card: none without 5xx, however many 404s and probes", !noErrors.includes("an-err") && !/error/i.test(noErrors), noErrors);
check(
  "analytics Details: errors visitors hit (red), app crashes, pages not found, scanner probes, other bots",
  details.includes('<h4>Errors for visitors</h4><ul class="an-list an-bad"><li><span class="an-k" title="500 /signup">500 /signup</span>') &&
    details.includes("<h4>App crashes</h4>") && details.includes("<h4>Pages not found</h4>") && details.includes("404 ") &&
    details.includes("<h4>Scanner probes (1,380)</h4>") && details.includes(">/.env<") && details.includes("Other bots (2 requests, 2 failed)"),
  details
);
check("analytics Details: errors before missing pages", details.indexOf("Errors for visitors") < details.indexOf("Pages not found"));
const emptyData = { ...summary, totals: zero, visitorsCapped: false, sources: [], pages: [], countries: [], forms: [], apiCalls: [], search: [], ai: [], bots: [], errors: [], exceptions: [], probes: [] };
const empty = client.renderAnalyticsPanel(emptyData);
check("analytics panel: empty state, no preview switch", empty.includes("No visits") && !empty.includes('data-an-set="env"') && empty.includes('data-an-set="days"'));
check("analytics Details: nothing (and stays hidden) without numbers", client.renderAnalyticsDetails(emptyData) === "");
check("analytics panel: no form submissions without any", !client.renderAnalyticsPanel({ ...summary, totals: { ...summary.totals, forms: 0 } }).includes("form submission"));
check("analytics panel: an older summary without probes still renders", client.renderAnalyticsDetails({ ...summary, probes: undefined, totals: { ...summary.totals, probes: undefined } }).includes("Visitors per day"));

// The app card, calm: one head line (status dot, address, "updated", ⋯ menu),
// the numbers, sign-ups, Details; no LIVE pills, no Configure for a domain
// that works, Roll back, Logs, preview and domains in the menu
const cardOf = (html, n) => {
  const at = html.indexOf(`<div class="section app-card${n === "site" ? " app-main" : ""}" data-app="${n}">`);
  const next = html.indexOf('<div class="section app-card', at + 10);
  const tool = html.indexOf('<details class="section app-card', at + 10);
  const ends = [next, tool].filter((x) => x > at);
  return html.slice(at, ends.length ? Math.min(...ends) : html.length);
};
const siteCard = cardOf(main, "site");
check(
  "app card: one head line with a status dot, the address, when it was updated and a ⋯ menu",
  siteCard.includes('<div class="section-item app-head"><div class="app-row app-head-row"><span class="app-dot app-dot-live" role="img" aria-label="Live" title="Live"></span><a href="https://www.acme.example" target="_blank" rel="noopener" class="app-link app-address">www.acme.example</a><span class="item-meta app-inline app-updated">updated <span class="local-time" data-at="2026-11-30T10:15:00.000Z" data-short>') &&
    siteCard.includes('<details class="app-menu"><summary class="app-menu-btn" aria-label="More">⋯</summary>') && (siteCard.match(/class="app-dot /g) || []).length === 1,
  siteCard
);
check("app card: no LIVE pills (the dot says it) and no 'Version'", !/badge-completed">Live|>Version /.test(main));
const menuOf = (card) => (card.match(/<div class="app-menu-list">[\s\S]*?<\/div><\/details>/) || [""])[0];
const siteMenu = menuOf(siteCard);
check(
  "app card: Roll back, Logs, the preview and the domains only in the ⋯ menu",
  siteMenu.includes('<button type="button" class="app-menu-item" data-app="site" onclick="appRollback(this)">Roll back</button>') &&
    siteMenu.includes('<button type="button" class="app-menu-item" data-app="site" onclick="appLogsOpen(this)">Logs</button>') &&
    siteMenu.includes('href="https://site--preview-tok12345--acme.openpolsia.app" target="_blank" rel="noopener" class="app-menu-item">Preview (newer)</a>') &&
    siteMenu.includes(`<a href="/dashboard/c1/domain?app=site" class="app-menu-item">Domains<span class="app-menu-meta">www.acme.example, preview.acme.example</span></a>`) &&
    (main.match(/appRollback\(this\)/g) || []).length === (siteMenu.match(/appRollback\(this\)/g) || []).length,
  siteMenu
);
check("app card: the Logs fold shows only once opened from the menu", m.APPS_CSS.includes(".app-logs:not([open]) { display: none; }") && m.APPS_SCRIPT.includes("function appLogsOpen(btn)"));
check("app card: the ⋯ menu closes on a choice, a click elsewhere or Escape", /details\.app-menu\[open\][\s\S]*?closest\('\.app-menu-item'\)[\s\S]*?Escape/.test(m.APPS_SCRIPT));
check(
  "app card: order: head, pending domains, numbers, sign-ups, scripts and crons, Details last",
  ["app-head", "app-domains", "app-analytics", "app-signups", "an-fold"].map((x) => siteCard.indexOf(x)).every((i, k, a) => i > 0 && (k === 0 || i > a[k - 1])) &&
    siteCard.endsWith('<details class="section-item an-fold" data-app="site" data-an-key="more" hidden><summary>Details</summary><div class="an-details"></div></details></div>'),
  siteCard
);
{
  const booking = cardOf(main, "booking");
  check("app card: a script runs and crons before Details", booking.indexOf("app-scripts") < booking.indexOf("an-fold") && booking.indexOf("app-crons") < booking.indexOf("an-fold") && booking.indexOf("app-analytics") < booking.indexOf("app-scripts"));
  check("app card not live yet: a grey dot and the words", booking.includes('<span class="app-dot app-dot-todo" role="img" aria-label="Not live yet" title="Not live yet"></span><span class="item-meta app-inline app-state">Not live yet</span>'), booking);
  const calc = cardOf(main, "calc");
  check("app card turned off: a red dot and the words", calc.includes('app-dot app-dot-off" role="img" aria-label="Turned off"') && calc.includes('<span class="item-meta app-inline app-state">Turned off</span>'), calc);
}

// Own domains: only the ones that aren't live yet get a line (hostname,
// pill, Configure, the problem); a live one is the address
const page = "/dashboard/c1/domain?app=site";
check(
  "app card: a line (pill, Configure) only for a domain that isn't live yet",
  siteCard.includes('<div class="section-item app-domains" data-app="site"><div class="app-row app-domain"><span class="item-meta app-inline">Preview</span><span class="app-domain-host">preview.acme.example</span><span class="badge badge-action">Needs action</span>') &&
    siteCard.includes(`href="${page}" class="app-link app-action">Configure</a>`) && (siteCard.match(/>Configure</g) || []).length === 1 &&
    main.includes("/dashboard/c1/domain?app=booking") && main.includes("Setting up"),
  siteCard
);
check(
  "app card: no setup inline (steps, Cloudflare box, bare domain step, share, panels)",
  !/domain-panel|dp-step|We see|We need|What to do|Connect with Cloudflare|Also make|Send these steps|WE_SEE_PROSE/.test(main)
);
const noDomain = m.appsColumnHTML({ ...cases["everything"], domains: [] });
check("app card without a domain: 'Add your own domain' in the menu", (noDomain.match(/<a href="[^"]*" class="app-menu-item">Add your own domain<\/a>/g) || []).length === 4 && noDomain.includes(page) && !noDomain.includes("app-domains"));
const notEligible = m.appsColumnHTML(cases["not eligible"]);
check("not eligible: no add link, the plan in the website's menu", !notEligible.includes("Add your own domain") && notEligible.includes('<a href="/pricing" class="app-menu-item">Own domain<span class="app-menu-meta">On the Company plan</span></a>'));
check("inactive company: the own domain waits, said in the menu", m.appsColumnHTML(cases["inactive company"]).includes("Own domain: once this company is active"));
check("app card: the problem is one short line", main.includes("app-domain-problem") && !main.includes(EVIL));

// Own domains (app-address.ts): a live one is the app's only address on the
// card, a live preview domain its one preview address; pending ones change
// nothing (the openpolsia.app address is still the one that works)
{
  const siteApp = app({ name: "site", main: true, production: version("p1"), preview: version("v1"), previewToken: "tok12345", previewAhead: true });
  const own = (live) => ({
    ...base,
    apps: [siteApp],
    site,
    signups: {},
    domains: [
      domain({ hostname: "mybusiness.example", live, badge: live ? "live" : "setting_up" }),
      domain({ hostname: "preview.mybusiness.example", env: "preview", live, badge: live ? "live" : "setting_up" })
    ].map(toSummary)
  });
  const liveCard = m.appsColumnHTML(own(true));
  check("own domains live: parity", liveCard === client.renderAppsColumn(own(true)), firstDiff(liveCard, client.renderAppsColumn(own(true))));
  check("own domain live: the openpolsia.app address isn't shown", !liveCard.includes("acme.openpolsia.app"), liveCard);
  check("own domain live: it is the address (a link), no domain lines", liveCard.includes('<a href="https://mybusiness.example" target="_blank" rel="noopener" class="app-link app-address">mybusiness.example</a>') && !liveCard.includes("app-domains") && !liveCard.includes("Configure"));
  check(
    "one preview address: the preview domain, not the secret link",
    !liveCard.includes("tok12345") &&
      liveCard.includes('<a href="https://preview.mybusiness.example" target="_blank" rel="noopener" class="app-menu-item">Preview (newer)<span class="app-menu-meta">preview.mybusiness.example</span></a>'),
    liveCard
  );
  const pendingCard = m.appsColumnHTML(own(false));
  check("own domains pending: parity", pendingCard === client.renderAppsColumn(own(false)), firstDiff(pendingCard, client.renderAppsColumn(own(false))));
  check(
    "own domains pending: the openpolsia.app address and the secret preview link stay",
    pendingCard.includes(">acme.openpolsia.app</a>") && pendingCard.includes("site--preview-tok12345--acme.openpolsia.app") && !pendingCard.includes('href="https://mybusiness.example"') &&
      (pendingCard.match(/>Configure</g) || []).length === 2,
    pendingCard
  );
}

// Sign-ups: the newest three, the rest in "All N"
{
  const recent = ["a", "b", "c", "d", "e"].map((x, k) => ({ email: x + "@example.com", created_at: `2026-11-2${k}T10:00:00Z` }));
  const input = { ...cases["not eligible"], signups: { site: { total: 60, recent } } };
  const s = m.appsColumnHTML(input);
  const box = (s.match(/<div class="section-item app-signups">[\s\S]*?<\/details><\/div>/) || [""])[0];
  check("sign-ups: parity", s === client.renderAppsColumn(input), firstDiff(s, client.renderAppsColumn(input)));
  check(
    "sign-ups: the newest three, then 'All N' with the rest and how many more",
    box.startsWith('<div class="section-item app-signups"><div class="app-signups-title">Sign-ups <span class="item-meta app-inline">60</span></div>') &&
      box.indexOf("c@example.com") < box.indexOf('<details class="app-signups-all"><summary>All 60</summary>') &&
      box.indexOf("d@example.com") > box.indexOf("All 60") && box.includes('<div class="item-meta">and 55 more</div></details>') &&
      box.includes('data-at="2026-11-20T10:00:00Z" data-short>'),
    box
  );
  const few = m.appsColumnHTML({ ...input, signups: { site: { total: 2, recent: recent.slice(0, 2) } } });
  check("sign-ups: two of two, no fold", few.includes("b@example.com") && !few.includes("app-signups-all") && !few.includes("more</div>"));
  check("sign-ups: emails escaped", !main.includes(EVIL + "@x.com") && main.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
}
// Times on the card: "updated 21:42" today, "28 Nov" before
{
  const now = Date.now();
  const today = client.localTimeText(new Date(now - 60000).toISOString(), false, true);
  const before = client.localTimeText("2025-11-28T12:00:00Z", false, true);
  check("short times: the time today, the date before (with the year when it isn't this one)", /^\d\d:\d\d$/.test(today) && /^2[78] Nov 2025$/.test(before), today + " / " + before);
  check("long times unchanged", /^[A-Z][a-z]{2} \d+ [A-Z][a-z]{2} \d\d:\d\d$/.test(client.localTimeText("2026-11-28T12:00:00Z")));
}

// The panel's own renderer (what the founder sees on the domain page), in a stub browser
const panelWin = {};
new Function("window", "document", "location", "history", "navigator", "MutationObserver", m.DOMAIN_PANEL_SCRIPT)(
  panelWin,
  { readyState: "complete", querySelectorAll: () => [], body: { contains: () => true } },
  { search: "", pathname: "/dashboard/c1/domain", hash: "" },
  {},
  {},
  undefined
);
const render = (st, extra = {}) => panelWin.renderDomainPanel({ id: "dp", company: "c1", app: "site", env: "production", status: st, eligible: true, copy: {}, seq: 0, ...extra });
const atCf = pending({ providerKey: "cloudflare", provider: { key: "cloudflare", name: "Cloudflare" }, bare: { possible: true, hostname: "acme.example", added: true, live: false, ok: false, mode: "flatten" } });
const panels = {
  live: render(domain({})),
  "pending, at Cloudflare": render(atCf, { cf: true }),
  "pending, at Cloudflare, by hand": render(atCf, { cf: true, manual: true }),
  "pending, GoDaddy": render(pending({})),
  "pending, odd hostname": render(pending({ hostname: EVIL + ".acme.example" })),
  "no domain, form": render(null, { typed: EVIL }),
  "not eligible": render(null, { eligible: false }),
  "replace question": render(pending({}), { replace: { state: "s", info: { hostname: "www.acme.example", conflicts: [{ type: "CNAME", name: EVIL, content: EVIL }], locked: [EVIL] } } }),
  "worker domain": render(atCf, { cf: true, notice: { code: "worker_domain", state: "x".repeat(43), locked: ["www.acme.example", EVIL] } }),
  "worker bare": render(atCf, { cf: true, notice: { code: "worker_bare", state: "x".repeat(43), locked: ["acme.example"] } }),
  "cloudflare refused": render(atCf, { cf: true, notice: { code: "records_failed", state: "x".repeat(43), error: EVIL } }),
  "expired": render(atCf, { cf: true, notice: { code: "expired" } })
};
for (const [name, html] of Object.entries(panels)) {
  check(`domain panel renders and escapes: ${name}`, typeof html === "string" && html.length > 20 && !html.includes("<script>alert") && !html.includes("<img src=x") && !html.includes("WE_SEE_PROSE"), html);
}
check(
  "domain panel at Cloudflare: one button for www and the bare domain, steps folded away",
  panels["pending, at Cloudflare"].includes("Connect with Cloudflare") && panels["pending, at Cloudflare"].includes("www.acme.example and acme.example in one go") && !panels["pending, at Cloudflare"].includes("<ol>")
);
const byHand = panels["pending, at Cloudflare, by hand"];
check(
  "domain panel steps: at most 4, one table with www and @ (Proxy: DNS only)",
  (byHand.match(/<li>/g) || []).length <= 4 &&
    (byHand.match(/<table/g) || []).length === 1 &&
    byHand.includes("<th>Proxy</th>") &&
    byHand.includes("<code>www</code>") &&
    byHand.includes("<code>@</code>") &&
    byHand.includes("DNS only") &&
    !/Also make|Good to know|We see|We need|What to do/.test(byHand)
);
const godaddy = panels["pending, GoDaddy"];
check("domain panel steps at GoDaddy: forwarding is a step, no Proxy column, no extra bare-domain step", godaddy.includes("Forward acme.example (without www)") && !godaddy.includes("<th>Proxy</th>") && (godaddy.match(/<li>/g) || []).length === 4 && !godaddy.includes("Also make"));
check("domain panel: what's wrong in one line (no we see / we need prose)", godaddy.includes('<div class="dp-problem">') && !godaddy.includes("WE_SEE_PROSE"));
check("domain panel without a domain: the form says www and the bare domain come together", panels["no domain, form"].includes("With and without www.") && panels["no domain, form"].includes("data-dp=\"connect\""));
check(
  "worker domain: one line (remove the Worker's custom domain in Cloudflare, then Try again)",
  panels["worker domain"].includes("Remove the Worker&#39;s custom domain www.acme.example and ") && panels["worker domain"].includes(" in Cloudflare, then Try again.") && panels["worker domain"].includes('data-dp="cf-again"') && !panels["worker domain"].includes("<ol>")
);
check(
  "worker bare: www done, the bare domain's line",
  panels["worker bare"].includes("Done for www.acme.example. Remove the Worker&#39;s custom domain acme.example in Cloudflare, then Try again.")
);
check("cloudflare refused: Cloudflare's own words (escaped) and Try again", panels["cloudflare refused"].includes("Cloudflare refused the change: &quot;&quot;&gt;&lt;script&gt;") && panels["cloudflare refused"].includes("Try again"));
const atCfNoBare = render({ ...atCf, bare: { ...atCf.bare, added: false } }, { cf: true });
check("Cloudflare box without the bare domain added: only www is promised", atCfNoBare.includes("We add the record for www.acme.example.") && !atCfNoBare.includes("in one go"));
const bareFailed = render(atCf, { cf: true, notice: { code: "bare_failed", state: "x".repeat(43), error: "quota" } });
check("bare domain refused: www done, Cloudflare's words, Try again", bareFailed.includes("Done for www.acme.example. Cloudflare refused the record for acme.example: &quot;quota&quot;") && bareFailed.includes("Try again"));
check("dashboard: a short notice when Connect with Cloudflare lands there", m.APPS_SCRIPT.includes("function appsCfNotice") && m.dashboardHTML("J", [], null, null, "openpolsia.com").length > 0);
check("not cloudflare: no Try again", !render(atCf, { cf: true, notice: { code: "not_cloudflare" } }).includes("Try again"));
check("bare domain added: one line with Stop using it", panels["pending, at Cloudflare"].includes("acme.example (without www): waiting for its record") && panels["pending, at Cloudflare"].includes("Stop using it"));

// The domain page: same look as the dashboard (light and dark), back link, both sections, script parses
const pageHtml = m.domainPageHTML({
  company: { id: "c1", name: "Acme </script><script>alert(1)</script>" },
  app: "site",
  eligible: true,
  inactive: false,
  cloudflare: true,
  production: atCf,
  preview: null,
  showPreview: true
});
const pageScripts = [...pageHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
let pageOk = pageScripts.length === 1;
for (const src of pageScripts) {
  try {
    new Function(src);
  } catch (err) {
    pageOk = false;
    console.log(String(err));
  }
}
check("domain page: its inline script parses", pageOk);
check("domain page: escapes the company name", !pageHtml.includes("<script>alert(1)"));
check(
  "domain page: back link, both panels, light and dark",
  pageHtml.includes('href="/dashboard/c1"') &&
    pageHtml.includes('class="domain-panel" data-company="c1" data-app="site" data-env="production"') &&
    pageHtml.includes('data-env="preview"') &&
    pageHtml.includes("prefers-color-scheme: dark")
);
check("domain page without a preview: no preview section", !m.domainPageHTML({ company: { id: "c1", name: "A" }, app: "site", eligible: true, inactive: false, cloudflare: false, production: null, preview: null, showPreview: false }).includes('data-env="preview"'));
const emails = [
  { id: "e1", subject: EVIL, from_addr: "x@example.com", to_addr: "acme@openpolsia.app" },
  { id: EVIL, subject: "Hi", from_addr: "acme@openpolsia.app", to_addr: EVIL }
];
for (const [name, list] of Object.entries({ empty: [], some: emails })) {
  const s = m.emailBoxHTML(list, "c1");
  const c = client.renderEmailBox(list, "c1");
  check(`email box parity: ${name}`, s === c, s === c ? "" : firstDiff(s, c));
  check(`email box escaping: ${name}`, !s.includes("<script>alert"));
}

const tasks = [
  { id: "t1", title: EVIL, status: "todo" },
  { id: "t2", title: "Done thing", status: "completed" },
  { id: "t3", title: "Weekly", status: "todo", recurrence: "weekly", next_run_at: t, paused: 0 }
];
const documents = [
  { id: "d1", title: "apps/site/index.html" },
  { id: "d2", title: "apps/site/images/hero.jpg" },
  { id: "d3", title: "notes/plan.md" },
  { id: "d4", title: "Mission" },
  { id: "d5", title: "apps/booking/index.js" }
];
for (const [name, s, c] of [
  ["tasks pane", m.tasksPaneHTML(tasks, "c1"), client.renderTasksPane(tasks, "c1")],
  ["routines pane", m.routinesPaneHTML(tasks, "c1"), client.renderRoutinesPane(tasks, "c1")],
  ["documents pane", m.documentsPaneHTML(documents, "c1"), client.renderDocumentsPane(documents, "c1")]
]) {
  check(`side panel parity: ${name}`, s === c, s === c ? "" : firstDiff(s, c));
}
// Empty panes say so in a few words, without explaining (both renderers)
check(
  "side panel: empty states in a few words",
  m.tasksPaneHTML([], "c1").startsWith('<div class="pane-empty">No tasks yet.</div>') &&
    client.renderTasksPane([], "c1") === m.tasksPaneHTML([], "c1") &&
    m.routinesPaneHTML([], "c1") === '<div class="pane-empty">No routines yet.</div>' &&
    client.renderRoutinesPane([], "c1") === m.routinesPaneHTML([], "c1") &&
    !m.routinesPaneHTML(tasks, "c1").includes("pane-note")
);
// Images sit in their own folder like any document; a big folder folds
const docsPane = m.documentsPaneHTML([...documents, { id: "d6", title: "logo.png" }], "c1");
const inFolder = (html, folder, name) => {
  const at = html.indexOf(`<div class="doc-folder-name">${folder}</div>`);
  const end = html.indexOf("</ul>", at);
  return at >= 0 && html.slice(at, end).includes(`>${name}</a>`);
};
check("documents pane: no separate images group", !docsPane.includes("Images (") && !docsPane.includes("docs-images"));
check("documents pane: image in its folder", inFolder(docsPane, "apps/site/", "images/hero.jpg"));
check("documents pane: image at the root", docsPane.startsWith('<ul class="doc-list">') && docsPane.slice(0, docsPane.indexOf("</ul>")).includes(">logo.png</a>"));
const bigFolder = [...documents, ...Array.from({ length: 12 }, (_, i) => ({ id: "g" + i, title: `apps/site/images/${EVIL}${i}.jpg` }))];
const bigS = m.documentsPaneHTML(bigFolder, "c1");
const bigC = client.renderDocumentsPane(bigFolder, "c1");
check("side panel parity: documents pane, big folder", bigS === bigC, bigS === bigC ? "" : firstDiff(bigS, bigC));
check(
  "documents pane: a big folder folds, the small ones don't",
  bigS.includes('<details class="pane-group doc-folder" data-key="docs-apps/site/"><summary class="doc-folder-name">apps/site/ (14)</summary>') &&
    bigS.includes('<div class="doc-folder-name">notes/</div>') && !bigS.includes("<script>alert") && !bigS.includes("<img src=x")
);
// Only a real path makes a folder: the part before the first "/" has no
// spaces or parentheses. Free text with a "/" stays whole at the top level.
const freeText = [
  "Landing Page — Craftcode Studio (website/index.html)",
  "Q3 plan (draft/final)",
  "My notes/ideas.md",
  "Pricing: monthly/yearly",
  "(website/about.html)",
  "/leading-slash.md"
];
const pathDocs = [
  ...freeText.map((title, i) => ({ id: "f" + i, title })),
  { id: "p1", title: "notes/plan.md" },
  { id: "p2", title: "research_2026.v1/market-size.md" },
  { id: "p3", title: "apps/site/about.html" },
  { id: "p4", title: "apps/My App/index.html" },
  { id: "p6", title: "Café/menu.md" },
  { id: "p7", title: "日本/計画.md" },
  { id: "p5", title: `${EVIL}/x` }
];
const pathS = m.documentsPaneHTML(pathDocs, "c1");
const pathC = client.renderDocumentsPane(pathDocs, "c1");
check("side panel parity: documents pane, free-text titles", pathS === pathC, pathS === pathC ? "" : firstDiff(pathS, pathC));
const topLevel = pathS.slice(0, pathS.indexOf("</ul>"));
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
check("documents pane: free-text titles stay whole at the top level", pathS.startsWith('<ul class="doc-list">') && freeText.every((title) => topLevel.includes(`>${esc(title)}</a>`)), topLevel);
check("documents pane: no folder made from free text", !pathS.includes("doc-folder-name\">Landing") && !pathS.includes("(website/</div>") && !pathS.includes(">Q3 plan (draft/</div>") && !pathS.includes(">My notes/</div>"));
check("documents pane: real paths still make folders", inFolder(pathS, "notes/", "plan.md") && inFolder(pathS, "research_2026.v1/", "market-size.md") && inFolder(pathS, "apps/site/", "about.html"));
check("documents pane: folder names in other scripts still group", inFolder(pathS, "Café/", "menu.md") && inFolder(pathS, "日本/", "計画.md"));
check("documents pane: an app folder needs a real name too", inFolder(pathS, "apps/", "My App/index.html") && !pathS.includes(">apps/My App/</div>"));
check("documents pane: a title with markup is escaped and not a folder", topLevel.includes(`>${esc(EVIL + "/x")}</a>`) && !pathS.includes("<script>alert"));
const wz = m.documentsPaneHTML([{ id: "w", title: "website/index.html" }, { id: "z", title: "zeta/a" }], "c1");
check("documents pane: website/ is an ordinary folder now (no special place)", wz.indexOf(">website/</div>") >= 0 && wz.indexOf(">website/</div>") < wz.indexOf(">zeta/</div>"), wz);

// Repo links in the Documents list (repos on <slug>-repos.openpolsia.com)
// The links go through the owner sign-in (/repos-login) to the repos host
const BASE = "/repos-login?slug=acme";
const href = (name) => `${BASE.replace("&", "&amp;")}&amp;r=%2F${name}`;
check("documents pane: the browser builds the same sign-in link", client.sideReposLogin() === BASE);
const repos = [
  { name: "all-docs", folder: "" },
  { name: "booking", folder: "apps/booking" },
  { name: "site-a", folder: "apps/site" },
  { name: "site-b", folder: "apps/site" },
  { name: "deep", folder: "apps/site/images" },
  { name: "gone", folder: "old" },
  { name: "x", folder: EVIL }
];
const repoCases = {
  "no repos": [documents, []],
  "repos": [documents, repos],
  "repos, big folder": [bigFolder, repos],
  "repos, no documents": [[], repos],
  "evil repo names": [[...documents, { id: "e", title: EVIL + "/x" }], [{ name: EVIL, folder: EVIL }, { name: EVIL + "2", folder: "" }]]
};
for (const [name, [docs, list]] of Object.entries(repoCases)) {
  const s = m.documentsPaneHTML(docs, "c1", list, BASE);
  const c = client.renderDocumentsPane(docs, "c1", list, BASE);
  check(`side panel parity: documents pane, ${name}`, s === c, s === c ? "" : firstDiff(s, c));
  check(`documents pane escaping: ${name}`, !s.includes("<script>alert") && !s.includes("<img src=x") && !s.includes(`"><script`), s);
}
const withRepos = m.documentsPaneHTML(documents, "c1", repos, BASE);
check("documents pane: no repos, no Repos link", !m.documentsPaneHTML(documents, "c1", [], BASE).includes("doc-repos") && !m.documentsPaneHTML(documents, "c1").includes("repos-login"));
check("documents pane: Repos link at the top", withRepos.startsWith(`<div class="doc-repos"><a class="doc-repos-link" href="${href("")}">Repos</a>`));
check(
  "documents pane: the all-documents repo at the top; repos of deeper or empty folders get no link (the Repos page lists them)",
  (() => {
    const head = withRepos.slice(0, withRepos.indexOf("</div>"));
    return head.includes(`href="${href("all-docs")}"`) && head.includes("All documents") && !withRepos.includes(`href="${href("deep")}"`) && !withRepos.includes(`href="${href("gone")}"`);
  })()
);
check(
  "documents pane: a folder's repo link next to its name",
  withRepos.includes(`<div class="doc-folder-name">apps/booking/<a class="doc-repo" href="${href("booking")}" title="Repo booking">repo</a></div>`)
);
check(
  "documents pane: two repos of one folder are named",
  withRepos.includes(`<div class="doc-folder-name">apps/site/<a class="doc-repo" href="${href("site-a")}" title="Repo site-a">site-a</a><a class="doc-repo" href="${href("site-b")}" title="Repo site-b">site-b</a></div>`)
);
check(
  "documents pane: repo link in a folded folder",
  m.documentsPaneHTML(bigFolder, "c1", repos, BASE).includes(`<summary class="doc-folder-name">apps/site/ (14)<a class="doc-repo" href="${href("site-a")}"`)
);
check("documents pane: no documents, still the Repos link", m.documentsPaneHTML([], "c1", repos, BASE).startsWith('<div class="doc-repos">'));
// The live refresh paints the same pane from /data (repos included)
check("documents pane: the side panel passes the repos", m.sidePanelHTML({ documents, tasks: [], repos }, "c1", BASE).includes(`href="${href("booking")}"`));

// Files (files.ts): the company's files with download links to the owner
// route, upload and delete; each live app's live files; same HTML on both
// sides, names escaped (and %-encoded in links)
const fileRow = (path, size, day = t) => ({ path, size, uploaded: day });
const filesData = {
  company: [fileRow("reports/q3 plan.pdf", 1536000), fileRow(EVIL + ".pdf", 12), fileRow("uploads/Café menu (v2).docx", 2048)],
  companyTruncated: false,
  usedBytes: 52428800,
  quotaBytes: 1073741824,
  maxFileBytes: 104857600,
  apps: [{ app: "booking", files: [fileRow("videos/intro.mp4", 5242880), fileRow(EVIL, 1)], truncated: true }]
};
const filesCases = {
  "not available": [documents, null],
  "empty": [documents, { ...filesData, company: [], apps: [], usedBytes: 0 }],
  "files and app files": [documents, filesData],
  "truncated": [documents, { ...filesData, companyTruncated: true }],
  "no documents, files": [[], filesData]
};
for (const [name, [docs, files]] of Object.entries(filesCases)) {
  const s = m.documentsPaneHTML(docs, "c1", repos, BASE, files);
  const c = client.renderDocumentsPane(docs, "c1", repos, BASE, files);
  check(`side panel parity: documents pane with files, ${name}`, s === c, s === c ? "" : firstDiff(s, c));
  check(`files section escaping: ${name}`, !s.includes("<script>alert") && !s.includes("<img src=x") && !s.includes(`"><script`), s);
}
const fs1 = m.filesSectionHTML(filesData, "c1");
check("files section: parity of the section alone", fs1 === client.renderFilesSection(filesData, "c1"));
check("files section: nothing without a summary (no FILES binding)", m.filesSectionHTML(null, "c1") === "" && !m.documentsPaneHTML(documents, "c1").includes("files-box"));
check(
  "files section: download links to the owner route, each part %-encoded",
  fs1.includes('href="/api/company/c1/files/reports/q3%20plan.pdf" download') &&
    fs1.includes('href="/api/company/c1/files/uploads/Caf%C3%A9%20menu%20(v2).docx" download') &&
    fs1.includes('href="/api/company/c1/files/apps/booking/production/videos/intro.mp4" download')
);
check("files section: size, date and usage", fs1.includes("1.5 MB &middot; 2026-11-30") && fs1.includes("12 B") && fs1.includes("50 MB of 1 GB"));
check("files section: delete for company files only, upload button", (fs1.match(/class="file-del"/g) || []).length === 3 && fs1.includes('onchange="uploadCompanyFile(this)"'));
check("files section: a live app's files folded, with a count (+ when there are more)", fs1.includes('<details class="pane-group file-app" data-key="files-app-booking"><summary>booking: live files (2+)</summary>'));
check("files section: empty note, a few words", m.filesSectionHTML({ ...filesData, company: [], apps: [] }, "c1").includes('<div class="pane-note">No files yet.</div>'));
check("files section: truncated note", m.filesSectionHTML({ ...filesData, companyTruncated: true }, "c1").includes("Showing the first 3."));
check("files section: inside the documents pane, before the documents page link", (() => {
  const pane = m.documentsPaneHTML(documents, "c1", [], BASE, filesData);
  return pane.indexOf('id="files-box"') > pane.indexOf("doc-list") && pane.indexOf('id="files-box"') < pane.indexOf("Open documents");
})());
check("files section: an EVIL name is escaped in the link text, title and data-path", fs1.includes("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;") && fs1.includes("%22%3E%3Cscript%3Ealert(1)%3C/script%3E%3Cimg"));
check(
  "upload: a file name becomes a safe path part",
  client.sideFileName("Q3 report <final>.pdf") === "Q3 report _final_.pdf" && client.sideFileName("../../etc/passwd") === "_.._etc_passwd" && client.sideFileName("") === "file" && client.sideFileName("Café.docx") === "Café.docx",
  [client.sideFileName("Q3 report <final>.pdf"), client.sideFileName("../../etc/passwd")]
);
check(
  "upload: no leading dot or space after cutting, no half characters, NFC",
  client.sideFileName(" .env") === "env" && client.sideFileName("x".repeat(130) + ".pdf").length === 120 && client.sideFileName("𝒜".repeat(130)) === "𝒜".repeat(120) &&
    client.sideFileName("Cafe\u0301.txt") === "Caf\u00e9.txt" && client.sideFileName("." + "a".repeat(119) + " ") === "a".repeat(119),
  [client.sideFileName(" .env"), client.sideFileName("Cafe\u0301.txt")]
);
check("upload: never replaces silently (?rename=1)", m.SIDE_PANEL_SCRIPT.includes("'?rename=1'"));
check("files script: upload and delete go to the owner route with the size limit", m.SIDE_PANEL_SCRIPT.includes("var FILES_MAX_BYTES = 104857600") && m.SIDE_PANEL_SCRIPT.includes("'/api/company/' + COMPANY_ID + '/files/'") && m.SIDE_PANEL_SCRIPT.includes("filesSend('PUT', path, f"));

// The Secrets card: same HTML on both sides, escaped, never a value
const NOW = Date.parse(t);
const secretList = [
  { name: "RESEND_KEY", setAt: t, usedWith: [{ host: "api.resend.com", at: new Date(NOW - 2 * 3600e3).toISOString() }, { host: "api.example.com", at: new Date(NOW - 3 * 86400e3).toISOString() }], apps: ["mailer"] },
  { name: EVIL, setAt: EVIL, usedWith: [{ host: EVIL, at: EVIL }], apps: [EVIL] },
  { name: "NEW_KEY", setAt: t, usedWith: [], apps: [] }
];
for (const [name, list] of Object.entries({ none: [], some: secretList })) {
  const s = m.secretsHTML(list, NOW);
  const c = client.renderSecrets(list, NOW);
  check(`secrets card parity: ${name}`, s === c, s === c ? "" : firstDiff(s, c));
  check(`secrets card escaping: ${name}`, !s.includes("<script>alert") && !s.includes("<img src=x") && !s.includes(`"><script`), s);
}
const card = m.secretsHTML(secretList, NOW);
const rowsOf = (html) => html.split('<div class="secret-row ').slice(1).map((r) => '<div class="secret-row ' + r.split('</div><div class="secret-foot"')[0]);
const savedRow = rowsOf(card)[0];
const MASKED = 'type="text" maxlength="4096" autocomplete="off" autocorrect="off" autocapitalize="off" data-1p-ignore data-lpignore="true" data-form-type="other" spellcheck="false"';
check("secrets card: no intro text, just the heading and the rows", !card.includes("The AI never sees a key") && card.startsWith('<div class="section" id="secrets"><h3>Secrets</h3><form id="secret-form"'));
check("secrets card: one row per saved key and one empty row to add a key", rowsOf(card).length === 4 && rowsOf(card).filter((r) => r.includes("secret-saved")).length === 3 && rowsOf(card)[3].includes("secret-new") && rowsOf(m.secretsHTML([])).length === 1);
check(
  "secrets card: a saved row is name, masked value with its date, delete, and one line on where it was used",
  savedRow.includes('data-secret="RESEND_KEY" data-set="2026-11-30"') && savedRow.includes('value="RESEND_KEY" readonly tabindex="-1" aria-label="Saved key RESEND_KEY"') && savedRow.includes(MASKED) &&
    savedRow.includes('placeholder="&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull; set 2026-11-30"') && savedRow.includes('aria-label="New value for RESEND_KEY"') &&
    savedRow.includes('onclick="secretDelete(this)"') && savedRow.includes('aria-label="Delete RESEND_KEY"') &&
    savedRow.includes('<div class="item-meta secret-used">Used with api.resend.com 2 h ago, api.example.com 3 days ago · Apps: mailer</div>'),
  savedRow
);
check("secrets card: a key nobody used says so", rowsOf(card)[2].includes(">Not used yet<") && m.secretsHTML([{ name: "A_KEY", setAt: t, usedWith: [], apps: ["blog"] }], NOW).includes(">Apps: blog<"));
check("secrets card: the empty row has a name and a masked value field side by side, saying the AI never sees it", (() => {
  const r = rowsOf(m.secretsHTML([]))[0];
  return r.indexOf('class="secret-input secret-name" name="name"') < r.indexOf('class="secret-input secret-value" name="value" ' + MASKED) && r.includes("AI never sees it") && r.includes("NAME or .env") && !r.includes("readonly");
})());
check("secrets card: values are text fields masked by CSS (no password-manager prompt), password only as a fallback", !card.includes('type="password"') && /\.secret-value \{ -webkit-text-security: disc;/.test(m.SECRETS_CSS) && /CSS\.supports\('-webkit-text-security', 'disc'\)[\s\S]*?el\.type = 'password'/.test(m.SECRETS_SCRIPT));
check("secrets card: delete and remove buttons can be reached with the keyboard", !/class="secret-x" tabindex/.test(card) && (card.match(/class="secret-x"/g) || []).length === 4);
check("secrets card: the form posts (never puts values in the URL)", card.includes('<form id="secret-form" class="secret-form" method="post"'));
check("secrets card: row errors are tied to the fields", /setAttribute\('aria-invalid', 'true'\); el\.setAttribute\('aria-describedby', err\.id\)/.test(m.SECRETS_SCRIPT));
check("secrets card: the empty row in the script is the server's", m.SECRETS_SCRIPT.includes(JSON.stringify(rowsOf(m.secretsHTML([]))[0])));
check("secrets card: the form has a name and a value field, no host field", m.secretsHTML([]).includes('name="value"') && m.secretsHTML([]).includes('name="name"') && !m.secretsHTML([]).includes('name="hosts"') && !/host it is for/i.test(m.secretsHTML([])) && !m.SECRETS_SCRIPT.includes("hosts"));
check("secrets card: keyboard and paste handlers on the form", ['onkeydown="secretKey(event)"', 'onpaste="secretPaste(event)"', 'onsubmit="return secretSave(event)"'].every((h) => card.includes(h)) && ["function secretKey", "function secretPaste", "function secretSave"].every((f) => m.SECRETS_SCRIPT.includes(f)));
check("secrets card: never a value field in a row", !m.secretsHTML([{ ...secretList[0], value: "sk_live_SHOULD_NOT_SHOW" }]).includes("SHOULD_NOT_SHOW") && !/value="[^"]*"[^>]*name="value"|name="value"[^>]*\svalue="/.test(card));
check("secrets card: saves each row to the Secrets endpoint with only a name and a value", /'\/api\/company\/' \+ COMPANY_ID \+ '\/secrets'[\s\S]*?body: JSON\.stringify\(\{ name: item\.name, value: item\.value \}\)/.test(m.SECRETS_SCRIPT));
check("secrets card: replacing a key is said on the row and in the messages", m.SECRETS_SCRIPT.includes("'Replaces the key set ' + saved.getAttribute('data-set')") && m.SECRETS_SCRIPT.includes("' replaces an existing key'") && m.SECRETS_SCRIPT.includes("'Replaced '"));

// Pasting a .env: { keys: [{ name, value, error }], other }
const env = (text) => JSON.stringify(client.secretParseEnv(text));
const BREAKS = "Line breaks aren't supported in a key.";
const envCases = [
  ["one line", "RESEND_KEY=re_123", [["RESEND_KEY", "re_123"]], 0],
  [
    "a whole file",
    "﻿# Mail\nRESEND_KEY=re_123\r\n\nexport OPENAI_API_KEY = sk-abc\n  # indented comment\nDB_URL=\"postgres://u:p@h/db?x=1\"\nSINGLE='a \"b\" c'\nTICK=`a b`\nINLINE=abc # a comment\nHASH=abc#def\nEMPTY=\n",
    [["RESEND_KEY", "re_123"], ["OPENAI_API_KEY", "sk-abc"], ["DB_URL", "postgres://u:p@h/db?x=1"], ["SINGLE", 'a "b" c'], ["TICK", "a b"], ["INLINE", "abc"], ["HASH", "abc#def"], ["EMPTY", ""]],
    0
  ],
  ["lower case names in capitals, the last value of a repeated name in its first place", "a_key=1\nB=2\nA_KEY=3", [["A_KEY", "3"], ["B", "2"]], 0],
  ["escapes in double quotes; a \\n escape is a line break, an error", 'D="a\\"b\\\\c"\nS=\'a\\nb\'\nN="x\\ny"', [["D", 'a"b\\c'], ["S", "a\\nb"], ["N", "", BREAKS]], 0],
  [
    "a quoted value over lines (a PEM) is an error, its lines not read as keys",
    'KEY="-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nAbCd12EF==\n-----END PRIVATE KEY-----"\nNEXT=x',
    [["KEY", "", BREAKS], ["NEXT", "x"]],
    0
  ],
  ["a quote never closed is an error for that line only", 'A_KEY="abcd\nB_KEY=secretB1\nC_KEY="secretC1"', [["A_KEY", "", "Missing closing quote."], ["B_KEY", "secretB1"], ["C_KEY", "secretC1"]], 0],
  [
    "a quote never closed is missing when a NAME=value line comes before any closing quote",
    'A_KEY="abcd\nB_KEY=secretB1\nC_KEY=secretC1\n# see "docs"\nD_KEY=dddd1111',
    [["A_KEY", "", "Missing closing quote."], ["B_KEY", "secretB1"], ["C_KEY", "secretC1"], ["D_KEY", "dddd1111"]],
    0
  ],
  ["other lines are counted, not read", "just some text\nhttps://example.com/?a=b\n1BAD=x\nGOOD=y\n# OFF=z", [["GOOD", "y"]], 3],
  ["a PEM is not a .env (its padded last line looks like one)", "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nAbCd12EF==\n-----END PRIVATE KEY-----", [["ABCD12EF", "="]], 3],
  ["nothing", "", [], 0]
];
for (const [label, text, want, other] of envCases) {
  const w = JSON.stringify({ keys: want.map(([name, value, error]) => ({ name, value, error: error || "" })), other });
  check(`secrets .env paste: ${label}`, env(text) === w, `got  ${env(text)}\nwant ${w}`);
}
check("secrets card: relative times", m.agoText(new Date(NOW - 30e3).toISOString(), NOW) === "just now" && m.agoText(new Date(NOW - 5 * 60e3).toISOString(), NOW) === "5 min ago" && m.agoText(new Date(NOW - 86400e3).toISOString(), NOW) === "1 day ago");

// The AI's "Add key" card (requestSecret): the name, its reason escaped, a
// password field that posts to the Secrets endpoint; never a value
const keyCard = (o) => ({ id: "k1", kind: "secret_request", title: "Add the key RESEND_KEY", body: "To send email with Resend", payload: { name: "RESEND_KEY", _action: "add_secret" }, status: "pending", origin: "operator", created_at: t, decided_at: null, result: null, ...o });
const keyCards = [keyCard({}), keyCard({ id: EVIL.replace(/'/g, ""), title: EVIL.replace(/'/g, ""), body: EVIL.replace(/'/g, ""), payload: { name: EVIL.replace(/'/g, ""), _action: "add_secret", value: "sk_live_SHOULD_NOT_SHOW" } })];
const ks = m.needsYouHTML(keyCards);
const kc = client.renderNeedsYou(keyCards);
check("add-key card parity", ks === kc, ks === kc ? "" : firstDiff(ks, kc));
check("add-key card: the AI's reason, title and name are escaped", !ks.includes("<script>alert") && !ks.includes("<img src=x") && !ks.includes(`"><script`) && ks.includes("To send email with Resend"), ks);
check("add-key card: a password field and Save, posted by secretCardSave", ks.includes('type="password"') && ks.includes('autocomplete="off" data-1p-ignore data-lpignore="true"') && ks.includes("Save key") && ks.includes('onsubmit="return secretCardSave(event, this)"') && ks.includes('data-secret="RESEND_KEY"'));
check("add-key card: never a value, not even one put in the payload", !ks.includes("SHOULD_NOT_SHOW") && !kc.includes("SHOULD_NOT_SHOW") && !/value="[^"]/.test(ks.split('id="card-secret-k1"')[1]?.split(">")[0] || ""));
check("add-key card: saves to the Secrets endpoint", /function secretCardSave[\s\S]*?'\/secrets'[\s\S]*?name: name, value:/.test(m.NEEDS_YOU_SCRIPT));

// The "Usage this month" panel (usage-panel.ts)
const usageCases = {
  "early in the month": { month: "2026-12", cost: 0.004, cap: 20, capSet: false, capMax: 20, ratio: 0.0002, warn: false, reached: false, resetsAt: "2027-01-01T00:00:00.000Z", metrics: [], apps: [], topDriver: null },
  "80% with apps": {
    month: "2026-12", cost: 16.5, cap: 20, capSet: false, capMax: 20, ratio: 0.825, warn: true, reached: false, resetsAt: "2027-01-01T00:00:00.000Z",
    metrics: [{ metric: "rows_written", label: "Database rows written", amount: 16e6, usd: 16 }, { metric: "requests", label: "Visits to your apps", amount: 1e6, usd: 0.3 }],
    apps: [{ app: "booking", usd: 15 }, { app: EVIL, usd: 1.2 }, { app: "blog", usd: 0.3 }, { app: "fourth", usd: 0.1 }], topDriver: "Database rows written"
  },
  "raised, Cloudflare's numbers higher": {
    month: "2026-12", cost: 120.5, ourCost: 80.25, cloudCost: 120.5, cloudThrough: "2026-12-09", cap: 150, capSet: true, capMax: 500, ratio: 0.803, warn: true, reached: false, resetsAt: "2027-01-01T00:00:00.000Z",
    metrics: [{ metric: "rows_written", label: "Database rows written", amount: 120e6, usd: 120 }], apps: [{ app: "chat", usd: 80.25 }], topDriver: "Database rows written"
  },
  "reached, owner's budget": {
    month: "2026-12", cost: 25.04, cap: 20, capSet: true, capMax: 20, ratio: 1.252, warn: true, reached: true, resetsAt: "2027-01-01T00:00:00.000Z",
    metrics: [{ metric: "do_ms", label: EVIL, amount: 1, usd: 250 }], apps: [{ app: "chat", usd: 25.04 }], topDriver: EVIL
  }
};
for (const [label, u] of Object.entries(usageCases)) {
  const s = m.usageHTML(u);
  const c = client.renderUsage(u);
  check(`usage panel (${label}): server and browser give the same HTML`, s === c, s === c ? "" : firstDiff(s, c));
  check(`usage panel (${label}): text from apps escaped`, !s.includes("<script>alert(1)") && !s.includes("<img src=x"));
}
const reachedHtml = m.usageHTML(usageCases["reached, owner's budget"]);
check("usage panel: one red line, cost of the plan's budget, and paused", reachedHtml.includes('<div class="use-line use-full">Usage this month: <strong>$25.04</strong> of $20.00</div>') && reachedHtml.includes('<div class="use-line use-full">Paused for this month</div>'));
check("usage panel: no budget field, no explanation", !/<input|<button|usage-budget|budget|Starts again|higher budgets/i.test(reachedHtml) && !/usageSaveBudget|usage\/budget/.test(m.USAGE_SCRIPT));
const earlyHtml = m.usageHTML(usageCases["early in the month"]);
check("usage panel: plain line below 80%, not paused", earlyHtml.includes('<div class="use-line">Usage this month: <strong>less than $0.01</strong> of $20.00</div>') && !earlyHtml.includes("Paused"));
const raisedHtml = m.usageHTML(usageCases["raised, Cloudflare's numbers higher"]);
check("usage panel: the cost counted (the higher of ours and Cloudflare's) against the budget set, amber near it", raisedHtml.includes('<div class="use-line use-warn">Usage this month: <strong>$121</strong> of $150</div>'));
check("usage panel: no Cloudflare line while ours is higher or there is none", !reachedHtml.includes("Cloudflare"));
const warnHtml = m.usageHTML(usageCases["80% with apps"]);
check("usage panel: top 3 apps and the top cost driver, one small line each", warnHtml.includes('<div class="use-sub">Top apps: booking $15.00, ') && warnHtml.includes(", blog $0.30</div>") && !warnHtml.includes("fourth") && warnHtml.includes('<div class="use-sub">Costs most: Database rows written $16.00</div>') && warnHtml.includes("use-warn"));
check("usage panel: small amounts in words", m.usageHTML(usageCases["early in the month"]).includes("less than $0.01"));
check("usage panel: nothing without data", m.usageHTML(null) === "" && client.renderUsage(null) === "");
check("usage panel: one row, no heading or section of its own", (warnHtml.match(/class="section-item"/g) || []).length === 1 && !/<h3|class="section /.test(warnHtml));

// Payments (payments-panel.ts), a part of the Business section
const payClient = new Function(`var COMPANY_ID = 'c1'; function refreshDashboard() {}\n${m.PAYMENTS_SCRIPT}\nreturn { renderPayments: renderPayments };`)();
const acct = (state) => ({ state, chargesEnabled: state === "ready", payoutsEnabled: state === "ready", detailsSubmitted: state !== "none", due: [], disabledReason: null });
const payCases = {
  "live not set up": { test: acct("ready"), live: acct("none"), revenue: { test: [], live: [] }, recent: [], rules: [], refused: [] },
  "taking payments": {
    test: acct("ready"), live: acct("ready"),
    revenue: { live: [{ currency: "eur", payments: 3, gross: 4400, refunds: 1200, disputes: 0, fee: 880, feeEstimated: true, net: 2320 }], test: [{ currency: "usd", payments: 1, gross: 500, refunds: 0, disputes: 0, fee: 100, feeEstimated: false, net: 400 }] },
    recent: [{ mode: "live", amount: 2000, currency: "eur", description: EVIL, at: t, refunded: 0 }, { mode: "test", amount: 500, currency: "usd", description: null, at: t, refunded: 500 }],
    rules: [{ id: "r1", app: "shop", kind: "POST /v1/refunds: refund any payment", allows: "refund any payment", request: "POST /v1/refunds", at: t }],
    refused: []
  }
};
// Live set up but Stripe still checking: today's two rows, test info mixed in
payCases["live checking"] = { ...payCases["taking payments"], live: acct("setting_up") };
// Live, Stripe wants more details / payouts paused
payCases["live, details due"] = { ...payCases["taking payments"], live: { ...acct("ready"), due: ["individual.verification.document"] } };
payCases["live, payouts paused"] = { ...payCases["taking payments"], live: { ...acct("ready"), payoutsEnabled: false } };
// Live with no payments yet, test mode not used
payCases["live, nothing yet"] = { ...payCases["live not set up"], test: acct("none"), live: acct("ready") };
// Many test payments after older live ones: the live ones still show
payCases["live, more test payments"] = {
  ...payCases["taking payments"],
  recent: [
    ...Array.from({ length: 12 }, (_, i) => ({ mode: "test", amount: 100 + i, currency: "usd", description: `t${i}`, at: t, refunded: 0 })),
    ...Array.from({ length: 12 }, (_, i) => ({ mode: "live", amount: 200 + i, currency: "eur", description: `l${i}`, at: t, refunded: 0 }))
  ]
};
for (const [label, p] of Object.entries(payCases)) {
  const s = m.paymentsHTML(p, "c1");
  const c = payClient.renderPayments(p);
  check(`payments (${label}): server and browser give the same HTML`, s === c, s === c ? "" : firstDiff(s, c));
  check(`payments (${label}): no heading or section of its own`, !s.includes("<h3") && !/class="section /.test(s));
}
const payNew = m.paymentsHTML(payCases["live not set up"], "c1");
const payFull = m.paymentsHTML(payCases["taking payments"], "c1");
const payChecking = m.paymentsHTML(payCases["live checking"], "c1");
check("payments (before live): test and live state as two rows", payNew.includes('<div class="pay-row"><span>Test mode</span><span>Ready</span></div><div class="pay-row"><span>Live payments</span><span>Not set up</span></div>'));
check(
  "payments (before live): test revenue and test payments (marked) next to live ones, no fold",
  payChecking.includes("Live payments</span><span>Stripe is checking") &&
    payChecking.includes(">Test revenue (no real money)<") &&
    payChecking.includes(" · test · ") &&
    !payChecking.includes("<details")
);
check("payments: Take payments live only while live is not set up", payNew.includes(">Take payments live</button>") && !payFull.includes("Take payments live"));
check("payments: recent payments, escaped", payFull.includes("Recent payments") && !payFull.includes("<script>alert(1)") && !payFull.includes("<img src=x"));
// Taking live payments: live only, test mode in a closed fold at the bottom
{
  const [main, fold] = payFull.split('<details class="section-item pay-test">');
  check("payments (live): one status line, Payments: Live", main.includes('<div class="section-item"><div class="pay-row"><span>Payments</span><span>Live</span></div></div>') && !main.includes("Test mode") && !main.includes("Live payments") && !main.includes("Taking payments"));
  check("payments (live): live revenue only", main.includes(">Revenue<") && main.includes("€44.00 paid (3)") && !main.includes("$5.00") && !main.includes("no real money"));
  check("payments (live): recent payments live only, not marked", main.includes("€20.00 · ") && !main.includes(" · test") && !main.includes("$5.00"));
  check("payments (live): the app rules stay above the fold", main.includes("Allowed for apps") && !(fold || "").includes("Allowed for apps"));
  check(
    "payments (live): a closed Test mode fold last, with the test state, revenue and payments",
    !!fold &&
      payFull.endsWith("</details></div>") &&
      fold.startsWith('<summary>Test mode</summary><div class="pay-row"><span>Account</span><span>Ready</span></div><div class="pay-group"><div class="pay-title">Revenue (no real money)</div>') &&
      fold.includes("$5.00 paid (1)") &&
      fold.includes('<div class="pay-group"><div class="pay-title">Recent payments</div><div class="pay-line">$5.00 · $5.00 refunded · ') &&
      !fold.includes(" · test") &&
      !fold.includes("€") &&
      !/<details[^>]* open/.test(payFull)
  );
  const due = m.paymentsHTML(payCases["live, details due"], "c1");
  check("payments (live, details due): the state and Continue with Stripe", due.includes("<span>Payments</span><span>Live · Stripe needs details</span>") && due.includes(">Continue with Stripe</button>"));
  check("payments (live, payouts paused): the state, nothing to click", m.paymentsHTML(payCases["live, payouts paused"], "c1").includes("<span>Payments</span><span>Live · Payouts paused</span>") && !m.paymentsHTML(payCases["live, payouts paused"], "c1").includes("pay-start"));
  const empty = m.paymentsHTML(payCases["live, nothing yet"], "c1");
  check("payments (live, nothing yet): the status line and the fold only", empty === '<div class="payments-card" data-company="c1"><div class="section-item"><div class="pay-row"><span>Payments</span><span>Live</span></div></div><details class="section-item pay-test"><summary>Test mode</summary><div class="pay-row"><span>Account</span><span>Not used yet</span></div></details></div>', empty);
  const many = m.paymentsHTML(payCases["live, more test payments"], "c1");
  const [manyMain, manyFold] = many.split("<details");
  check("payments (live): 10 live payments above, 10 test payments in the fold", (manyMain.match(/class="pay-line">€[^<]* · l\d+ · /g) || []).length === 10 && !/ · t\d+ · /.test(manyMain) && (manyFold.match(/class="pay-line">\$[^<]* · t\d+ · /g) || []).length === 10);
  check("payments (before live): 10 recent payments, mixed", (m.paymentsHTML({ ...payCases["live, more test payments"], live: acct("setting_up") }, "c1").match(/<div class="pay-line">[^<]* · [lt]\d+/g) || []).length === 10);
}
check("payments: nothing without data", m.paymentsHTML(null, "c1") === "" && payClient.renderPayments(null) === "");

// The Business section on the page: one heading; description (the name is in
// the top bar) and plan, then payments, then usage; live updates paint the
// two boxes in it
{
  const co = { id: "c1", user_id: "u1", name: "Acme <b>", slug: "acme", description: "Bikes for <rent>", method: "describe", source_input: null, created_at: t, active: 1 };
  const data = { documents: [], tasks: [], chat: [], emails: [], logs: [], site, cards: [], repos: [], apps: [], signups: {}, customDomains: [], secrets: [], files: filesData, usage: usageCases["80% with apps"], payments: payCases["live not set up"] };
  const page = (sub, d = data, c = co, more = {}) => m.dashboardHTML("Jane", [c], c, d, "openpolsia.com", { hasActiveSubscription: sub, taskCredits: 50, tasksUsed: 0, subscribedCompanyCount: 2, nextSwitchAt: null, ...more });
  const biz = (html) => html.slice(html.indexOf('id="business-box"'), html.indexOf('id="cards-box"'));
  const paid = page(true);
  const free = page(false);
  for (const [label, html] of [["subscribed", paid], ["free", free]]) {
    const b = biz(html);
    check(`business (${label}): one section at the top of the third column, before the apps`, html.indexOf('id="apps-col"') < html.indexOf('id="business-box"') && html.indexOf('id="business-box"') < html.indexOf('id="cards-box"'));
    check(`business (${label}): one heading, no Payments or Usage heading`, (html.match(/<h3>Business<\/h3>/g) || []).length === 1 && b.includes("<h3>Business</h3>") && !html.includes("<h3>Payments</h3>") && !/<h3>Usage/.test(html));
    const order = ["<h3>Business</h3>", "Bikes for &lt;rent&gt;", "<span>Plan</span>", 'id="payments-box"', "Live payments", 'id="usage-box"', "Usage this month"].map((x) => b.indexOf(x));
    check(`business (${label}): description (escaped), then plan, payments, usage`, order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), JSON.stringify(order));
    check(`business (${label}): payments and usage as the server renders them`, b.includes(`<div id="payments-box">${m.paymentsHTML(data.payments, "c1")}</div>`) && b.includes(`<div id="usage-box">${m.usageHTML(data.usage)}</div>`));
    check(`business (${label}): no company name (the top bar has it)`, !b.includes("Acme") && !b.includes("biz-name"));
    check(`business (${label}): no marketing copy or old billing card`, !html.includes("billing-card") && !html.includes("Hire Your AI Employee") && !html.includes("Works while you sleep"));
  }
  check("business (subscribed): Active, the companies the plan covers, Manage, Pricing", biz(paid).includes('<span class="badge badge-completed">Active</span> 2 companies · <button type="button" class="link-btn" onclick="manageSubscription()">Manage</button> · <a href="/pricing">Pricing</a>') && !biz(paid).includes("Start free trial"));
  const inactivePage = biz(page(true, data, { ...co, active: 0 }));
  check("business (subscribed, this company inactive): paid, what it covers, inactive; no Active badge", inactivePage.includes("<span>Plan</span><span>Paid · covers 2 companies · this one is inactive · ") && inactivePage.includes('onclick="manageSubscription()">Manage</button>') && !inactivePage.includes("badge-completed"));
  const failedPage = biz(page(false, data, co, { paymentFailed: true }));
  check("business (payment failed): Payment failed and Fix billing, no free trial", failedPage.includes('<span class="biz-failed">Payment failed</span> · <button type="button" class="link-btn" onclick="manageSubscription()">Fix billing</button>') && !failedPage.includes("Start free trial") && !failedPage.includes("<span>Free</span>"));
  const longDesc = "x".repeat(400) + " <i>";
  const longPage = biz(page(true, data, { ...co, description: longDesc }));
  check("business: the description clamped to two lines, the full text in its title", longPage.includes(`<div class="biz-desc" title="${"x".repeat(400)} &lt;i&gt;">`) && /\.biz-desc \{[^}]*-webkit-line-clamp: 2/.test(paid));
  check("business: no divider under the plan when payments and usage are empty", paid.includes(".business-card .biz-head:has(+ #payments-box:empty + #usage-box:empty) { border-bottom: none; }"));
  check("business: local times painted on first load", paid.includes("paintLocalTimes(document.getElementById('business-box'));"));
  check("business (free): Free, Start free trial, its price and the pricing link", biz(free).includes("<span>Plan</span><span>Free</span>") && biz(free).includes('onclick="openBillingModal()">Start free trial</button>') && biz(free).includes("$50/mo") && biz(free).includes('href="/pricing"'));
  check("business: no description line without a description", biz(paid).includes('class="biz-desc"') && !biz(page(true, data, { ...co, description: null })).includes('class="biz-desc"'));
  check("business: empty payments and usage keep their boxes for live updates", (() => {
    const b = biz(page(true, { ...data, usage: null, payments: null }));
    return b.includes('<div id="payments-box"></div>') && b.includes('<div id="usage-box"></div>');
  })());
  const refresh = paid.slice(paid.indexOf("function refreshDashboard()"), paid.indexOf("function connectSSE()"));
  check(
    "business: live updates paint payments (the test mode fold kept open) and usage in place, the apps without the old billing card",
    /getElementById\('usage-box'\)[\s\S]*?innerHTML = renderUsage\(data\.usage\)/.test(refresh) &&
      /getElementById\('payments-box'\)[\s\S]*?innerHTML = renderPayments\(data\.payments\)/.test(refresh) &&
      /payFoldOpen = !!\(payFold && payFold\.open\);[\s\S]*?innerHTML = renderPayments[\s\S]*?if \(payFold2 && payFoldOpen\) payFold2\.open = true;/.test(refresh) &&
      refresh.includes("cards.innerHTML = renderAppsColumn(appsInput());") && !refresh.includes("billing-card")
  );
}

// The whole page: every inline script parses
const company = { id: "c1", user_id: "u1", name: "Acme </script>", slug: "acme", description: null, method: "describe", source_input: null, created_at: t, active: 1 };
for (const [label, sub] of [["subscribed", true], ["free", false]]) {
  const data = { documents, tasks, chat: [], emails, logs: [], site, cards: keyCards, repos: [{ name: "booking", folder: "apps/booking", last_commit: "a".repeat(40), last_message: "x", last_commit_at: t, public: false }], apps: cases.everything.apps, signups: cases.everything.signups, customDomains: cases.everything.domains, secrets: secretList, files: filesData, usage: usageCases["80% with apps"] };
  const html = m.dashboardHTML("Jane", [company], company, data, "openpolsia.com", { hasActiveSubscription: sub, taskCredits: 50, tasksUsed: 0, subscribedCompanyCount: 1, nextSwitchAt: null });
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  let ok = scripts.length > 0;
  for (const src of scripts) {
    try {
      new Function(src);
    } catch (e) {
      ok = false;
      console.log(String(e));
    }
  }
  check(`dashboard (${label}): inline scripts parse`, ok);
  check(`dashboard (${label}): four columns`, ["side-panel", "needs-you-box", "email-box", "apps-col", "chat-widget"].every((id) => html.includes(`id="${id}"`)));
  check(`dashboard (${label}): Secrets card in the third column, after the apps`, html.indexOf('id="secrets-box"') > html.indexOf('id="cards-box"') && html.indexOf('id="secrets-box"') < html.indexOf('id="chat-widget"') && html.indexOf('id="secrets-box"') > html.indexOf('id="apps-col"'));
  check(`dashboard (${label}): no Website card, no CSV export`, !html.includes("website-card") && !html.includes("leads.csv"));
  check(
    `dashboard (${label}): no Code section; repos linked from the Documents list`,
    !html.includes('id="repos"') && !html.includes("<h3>Code</h3>") && !html.includes("Create clone link for a customer") && !html.includes("renderRepos(") &&
      html.includes('<a class="doc-repos-link" href="/repos-login?slug=acme&amp;r=%2F">Repos</a>') && html.includes('href="/repos-login?slug=acme&amp;r=%2Fbooking"')
  );
  check(`dashboard (${label}): the usage panel in the third column`, html.includes('id="usage-box"') && html.includes("Usage this month") && html.indexOf('id="usage-box"') > html.indexOf('id="apps-col"'));
  check(`dashboard (${label}): the Files section in the Documents tab`, html.includes('id="files-box"') && html.indexOf('id="files-box"') < html.indexOf('id="dashboard-content"'));
  check(`dashboard (${label}): a box for an approved customer link`, html.includes('id="repo-link-box" hidden') && html.includes("function repoShowLink"));
}

// ---------- Tool calls: one item per call (chat-items.ts) ----------
const chat = new Function(`${m.CHAT_ITEMS_SCRIPT}
  return { chatItems: chatItems, chatToolHTML: chatToolHTML, chatToolLabel: chatToolLabel, CHAT_TOOL_WORDS: CHAT_TOOL_WORDS, open: CHAT_TOOL_OPEN };`)();
const row = (id, type, content, extra) => ({ id, role: type === "user" ? "user" : "assistant", type: type === "user" ? "message" : type, content: typeof content === "string" ? content : JSON.stringify(content), ...extra });
{
  // Two calls in one step (results in the other order), with text before and after
  const rows = [
    row("u", "user", "Make a booking app"),
    row("a1", "message", "I'll build it."),
    row("c1", "tool_call", { tool: "deployApp", input: { name: "booking", goLive: true }, callId: "x1" }),
    row("c2", "tool_call", { tool: "testApp", input: { name: "booking", path: "/" }, callId: "x2" }),
    row("r2", "tool_result", { tool: "testApp", result: { status: 200 }, callId: "x2" }),
    row("r1", "tool_result", { tool: "deployApp", result: { ok: true, url: "https://booking--acme.openpolsia.app" }, callId: "x1" }),
    row("a2", "message", "It's live.")
  ];
  const items = chat.chatItems(rows);
  check(
    "chat items: one item per tool call, results folded in by call id",
    items.length === 5 && items.filter((i) => i.kind === "tool").length === 2 &&
      items[2].tool === "deployApp" && items[2].done && items[2].result.ok === true &&
      items[3].tool === "testApp" && items[3].done && items[3].result.status === 200,
    JSON.stringify(items)
  );
  check("chat items: text before and after the calls stays in place", items[1].kind === "text" && items[1].row.content === "I'll build it." && items[4].row.content === "It's live.");
  const html = items.filter((i) => i.kind === "tool").map((i) => chat.chatToolHTML(i, false)).join("");
  check(
    "chat items: one <details> per call, nothing separate for the result",
    (html.match(/<details /g) || []).length === 2 && !/Called:|Result:/.test(html) && html.includes("chat-tool-done") && html.includes("Result</div>") && html.includes("booking--acme.openpolsia.app"),
    html
  );
  check("chat items: a plain label", html.includes(">Publish and put live booking<") && html.includes(">Test booking<"), html);
}
{
  // Older rows without call ids: each result goes with the first open call of the same tool
  const rows = [
    row("c1", "tool_call", { tool: "readFile", input: { path: "a.md" } }),
    row("c2", "tool_call", { tool: "readFile", input: { path: "b.md" } }),
    row("c3", "tool_call", { tool: "listTasks", input: {} }),
    row("r1", "tool_result", { tool: "readFile", result: "A" }),
    row("r3", "tool_result", { tool: "listTasks", result: { tasks: [] } }),
    row("r2", "tool_result", { tool: "readFile", result: "B" })
  ];
  const items = chat.chatItems(rows);
  check(
    "chat items: older rows (no call id) paired with the first open call of the same tool",
    items.length === 3 && items[0].result === "A" && items[0].input.path === "a.md" && items[1].result === "B" && items[2].done,
    JSON.stringify(items)
  );
  const mixed = chat.chatItems([row("c1", "tool_call", { tool: "readFile", input: {} }), row("r1", "tool_result", { tool: "readFile", result: "T" }, { task_id: "t1" })]);
  check("chat items: a task's result never goes with a chat call", mixed.length === 2 && !mixed[0].done && mixed[1].done);
}
{
  // A call without its result: a spinner while the run goes on, "stopped" after
  const [pend] = chat.chatItems([row("c1", "tool_call", { tool: "webSearch", input: { objective: "kite shops" }, callId: "p1" })]);
  const running = chat.chatToolHTML(pend, true);
  const stopped = chat.chatToolHTML(pend, false);
  check(
    "chat items: a spinner while the result hasn't arrived",
    running.includes("chat-tool-pending") && running.includes('class="chat-spin"') && running.includes("Waiting for the result") && !running.includes("Result</div>"),
    running
  );
  check("chat items: a call the run never finished says so, without a spinner", stopped.includes("chat-tool-stopped") && !stopped.includes("chat-spin"), stopped);
  const [failed] = chat.chatItems([
    row("c1", "tool_call", { tool: "noSuchTool", input: {}, callId: "f1" }),
    row("r1", "tool_result", { tool: "noSuchTool", result: { error: "No such tool" }, callId: "f1" })
  ]);
  const fh = chat.chatToolHTML(failed, false);
  check("chat items: a failed tool shows its error in the same item", fh.includes("chat-tool-failed") && fh.includes("No such tool"), fh);
  chat.open[pend.key] = true;
  check("chat items: an opened item stays open when the chat is painted again", chat.chatToolHTML(pend, true).includes(" open "));
  delete chat.open[pend.key];
}
{
  // Scrolling (chatFollower): follow the bottom only while the reader is
  // there; a scroll up stops it, more content then shows "New messages"
  const follower = new Function("document", `${m.CHAT_ITEMS_SCRIPT}
    return chatFollower;`)({ addEventListener() {} });
  const fakeList = () => {
    const ls = {};
    let top = 0;
    return {
      scrollHeight: 1000,
      clientHeight: 400,
      get scrollTop() { return top; },
      set scrollTop(v) { top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight)); },
      addEventListener: (type, fn) => { ls[type] = fn; },
      fire: (type, e) => ls[type] && ls[type](e || {})
    };
  };
  const el = fakeList();
  const btn = { hidden: true, addEventListener(type, fn) { this.click = fn; } };
  const f = follower(el, btn, true);
  let mk = f.mark();
  el.scrollHeight = 1100;
  f.after(mk);
  check("scrolling: while following, new text keeps the bottom in view", el.scrollTop === 700 && btn.hidden);
  // The reader scrolls up only 30px (still within 80px of the bottom)
  el.fire("wheel", { deltaY: -30 });
  el.scrollTop = 670;
  el.fire("scroll");
  mk = f.mark();
  el.scrollHeight = 1300;
  f.after(mk);
  check("scrolling: after the reader scrolls up (even a little), streaming text doesn't pull them down", !f.following && el.scrollTop === 670);
  check("scrolling: and a \"New messages\" button shows", btn.hidden === false);
  // Our own scrolling (no wheel, touch, key or pointer) never resumes following
  el.scrollTop = 900;
  el.fire("scroll");
  el.scrollTop = 670;
  el.fire("scroll");
  check("scrolling: scroll events without the reader don't change who leads", !f.following);
  // Back down to within 80px of the bottom: follows again
  el.fire("pointerdown");
  el.scrollTop = el.scrollHeight - el.clientHeight - 50;
  el.fire("scroll");
  check("scrolling: back near the bottom, it follows again and the button goes", f.following && btn.hidden);
  f.stop();
  btn.hidden = false;
  btn.click();
  check("scrolling: the button jumps down and follows again", f.following && btn.hidden && el.scrollTop === el.scrollHeight - el.clientHeight);
  // Older rows put above: the rows in view stay in view
  f.stop();
  el.scrollTop = 300;
  const fromBottom = el.scrollHeight - el.scrollTop;
  el.scrollHeight += 500;
  f.keep(fromBottom);
  check("scrolling: loading older rows keeps the same rows in view", el.scrollTop === 800 && !f.following);
  const short = fakeList();
  short.scrollHeight = 300;
  const g = follower(short, null, true);
  short.fire("wheel", { deltaY: -40 });
  check("scrolling: a wheel up on a list that doesn't scroll keeps following", g.following);
  // The content gets shorter (the stored reply replaces the streamed one)
  // right after the reader scrolled down: the browser moves the view up to
  // the new bottom, which isn't the reader scrolling up
  const sh = fakeList();
  const h = follower(sh, null, true);
  h.toBottom();
  sh.fire("wheel", { deltaY: 40 });
  sh.scrollHeight = 900;
  sh.scrollTop = sh.scrollTop;
  sh.fire("scroll");
  check("scrolling: a view moved up only because the content got shorter keeps following", h.following && sh.scrollTop === 500);
}
{
  // A row /chat/rows doesn't return: asked once, then "no longer available"
  const fetched = [];
  const gone = new Function("fetch", `${m.CHAT_ITEMS_SCRIPT}
    chatRowsUrl = function(ids) { return '/rows?ids=' + ids.join(','); };
    var painted = 0;
    chatOnFull = function() { painted++; };
    var rows = [{ id: "c1", type: "tool_call", content: JSON.stringify({ tool: "writeFile", input: { cut: true, start: "x" }, callId: "w1" }), cut: true }];
    return { load: function() { chatLoadFull(["c1"]); }, html: function() { return chatToolHTML(chatItems(rows)[0], false); }, painted: function() { return painted; } };`)(
    (url) => { fetched.push(url); return Promise.resolve({ json: () => Promise.resolve({ rows: [] }) }); }
  );
  gone.load();
  await new Promise((r) => setTimeout(r, 10));
  gone.load();
  await new Promise((r) => setTimeout(r, 10));
  const gh = gone.html();
  check("opened item: a row that didn't come back is asked for once, then shown as no longer available",
    fetched.length === 1 && gone.painted() === 1 && gh.includes("no longer available") && !gh.includes("data-rows") && !gh.includes("Loading all of it"), { fetched, gh });
}
{
  // Rows the list cut (listRow, chat-log.ts): a preview, and the item
  // fetches its whole rows when it is opened
  const cutRows = [
    { id: "c1", type: "tool_call", run_id: "r1", content: JSON.stringify({ tool: "writeFile", input: { cut: true, start: '{"path":"a.md","content":"aaaa' }, callId: "w1" }), cut: true },
    { id: "r1", type: "tool_result", run_id: "r1", content: JSON.stringify({ tool: "writeFile", result: { ok: true }, callId: "w1" }) }
  ];
  const [cutItem] = chat.chatItems(cutRows);
  const ch = chat.chatToolHTML(cutItem, false);
  check("chat items: a cut row shows its start, and the item names its rows to fetch", cutItem.cut && cutItem.run === "r1" && ch.includes('data-rows="c1,r1"') && ch.includes("aaaa") && ch.includes("Loading all of it"), ch);
  const full = new Function(`${m.CHAT_ITEMS_SCRIPT}
    CHAT_FULL.c1 = ${JSON.stringify(JSON.stringify({ tool: "writeFile", input: { path: "a.md", content: "whole" }, callId: "w1" }))};
    return chatToolHTML(chatItems(${JSON.stringify(cutRows)})[0], false);`)();
  check("chat items: once fetched, the whole row is shown", full.includes("whole") && !full.includes("data-rows") && !full.includes("Loading all of it"), full);
  const stored = chat.chatToolHTML(chat.chatItems([{ id: "x", type: "tool_result", content: JSON.stringify({ tool: "listTasks", result: { truncated: true, length: 3000000, start: "{tasks" }, callId: "t" }) }])[0], false);
  check("chat items: a result cut when stored (over 64 KB) says so", stored.includes("too long to keep"), stored);
}
{
  const [evil] = chat.chatItems([
    row("c1", "tool_call", { tool: EVIL, input: { name: EVIL, path: EVIL, x: EVIL }, callId: EVIL }),
    row("r1", "tool_result", { tool: EVIL, result: { html: EVIL }, callId: EVIL })
  ]);
  const h = chat.chatToolHTML(evil, true);
  check("chat items: tool names, inputs, results and ids escaped", !h.includes("<script>alert") && !h.includes("<img src=x") && h.includes('data-call="&quot;&gt;'), h);
}
{
  // Labels: the website and apps by name, never a kind of app
  const L = chat.chatToolLabel;
  const got = [L("deployApp", { name: "site" }), L("promoteApp", { name: "booking" }), L("runAppScript", { app: "booking", script: "scripts/x.sql" }), L("checkDomain", {})];
  check("tool labels: the website and apps by name", JSON.stringify(got) === JSON.stringify(["Publish the website", "Put live booking", "Run a data script on booking", "Check the domain of the website"]), got);
  const got2 = [L("readFile", { path: "docs/plan.md" }), L("webSearch", { objective: "kite shops" }), L("someNewTool", {})];
  check("tool labels: plain words for other tools", JSON.stringify(got2) === JSON.stringify(["Read docs/plan.md", "Search the web: kite shops", "Some new tool"]), got2);
  const kinds = /static|worker|database|\bdb\b/i;
  const all = Object.keys(chat.CHAT_TOOL_WORDS).map((tool) =>
    L(tool, { name: "booking", app: "booking", path: "a.md", title: "x", objective: "y", subject: "z", url: "https://x.example", repo: "r" })
  );
  check("tool labels: no kind of app in any label", all.every((l) => !kinds.test(l)), all.filter((l) => kinds.test(l)));
}
{
  // App cards: name, address, live/preview and status; no kind of app
  const html = m.appsColumnHTML(cases.everything);
  check("app cards: no kind of app (static app, app with database)", !/static app|app with database/i.test(html) && !/<h3>[^<]*<span/.test(html), html.match(/<h3>[^]*?<\/h3>/g));
  check(
    "app cards: the website and each app by name, with address and status",
    html.includes("<h3>Website</h3>") && html.includes("<h3>booking</h3>") && html.includes("<h3>calc</h3>") && html.includes("acme.openpolsia.app") && html.includes('aria-label="Live"') && html.includes(">Preview (newer)<")
  );
}
{
  // The dashboard and the Tasks page use the items, no "Called:" / "Result:" lines
  const co = { id: "c1", user_id: "u1", name: "Acme </script>", slug: "acme", description: null, method: "describe", source_input: null, created_at: t, active: 1 };
  const dash = m.dashboardHTML("Jane", [co], co, { documents: [], tasks: [], chat: [], emails: [], logs: [], site, cards: [], repos: [], apps: [], signups: {}, customDomains: [], secrets: [], files: null, usage: null }, "openpolsia.com", { hasActiveSubscription: true, taskCredits: 50, tasksUsed: 0, subscribedCompanyCount: 1, nextSwitchAt: null });
  // Company addresses are on openpolsia.app (hosts.ts), the dashboard stays on openpolsia.com
  check(
    "dashboard on openpolsia.com builds app addresses on openpolsia.app",
    dash.includes("var BASE_DOMAIN = 'openpolsia.app';") && !dash.includes("BASE_DOMAIN = 'openpolsia.com'"),
    dash.match(/var BASE_DOMAIN = [^;]*;/)?.[0]
  );
  const tasksPage = m.tasksPageHTML(co);
  check("dashboard: Needs you when empty is one short line", dash.includes('<div class="section-item pane-empty">Nothing needs you right now.</div>') && !dash.includes("it shows up here"));
  for (const [label, html] of [["dashboard", dash], ["tasks page", tasksPage]]) {
    check(
      `${label}: tool calls as one item each (chatItems, chatToolHTML)`,
      html.includes("function chatItems(") && html.includes("chatToolHTML(") && !html.includes("Called") && !html.includes("function renderToolMsg") && !html.includes("function toolBlock")
    );
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
    let parsed = scripts.length > 0;
    for (const src of scripts) {
      try {
        new Function(src);
      } catch (e) {
        parsed = false;
        console.log(String(e));
      }
    }
    check(`${label}: inline scripts parse`, parsed);
  }
  check("dashboard: the live stream folds a result into its call by id", dash.includes("calls[ev.id]") && dash.includes("ev.t === 'r'"));
  check("dashboard: a reconnect of the update stream loads the chat again", /addEventListener\('connected'[\s\S]{0,300}loadChat\(\)/.test(dash));
  check("dashboard: a running turn is followed (its text so far; new rows when the cursor moved)", dash.includes("data.last !== chatLastMark") && dash.includes("chatApi('/streaming')"));
  check("dashboard: only rows after the cursor are loaded again, merged by id", dash.includes("chatApi('?after=' + encodeURIComponent(chatLastMark))") && dash.includes("function chatMerge("));
  check("dashboard: the newest page first, older rows when scrolled to the top (by time and id)", dash.includes("chatApi('?limit=150')") && dash.includes("&before=") && dash.includes("&beforeId=") && dash.includes("loadOlderChat()") && dash.includes("Earlier messages"));
  check("dashboard: a cleared chat loads again from scratch", dash.includes("loadChat(!!data.reset)"));
  check("dashboard: a call waits only while its own run runs", dash.includes("chatToolHTML(it, !!it.run && chatRuns.indexOf(it.run) >= 0)"));
  check(
    "dashboard: the chat follows the bottom only through chatFollower, with a New messages button",
    dash.includes("chatFollow = chatFollower(chatScroller, document.getElementById('chat-jump'), true)") && dash.includes('id="chat-jump" hidden') && dash.includes("New messages") &&
      !/scrollTop = el\.scrollHeight/.test(dash.replace(/function chatFollower[\s\S]*?return f;\s*\}/, "")) && dash.includes("chatFollow.keep(fromBottom)") && dash.includes("chatFollow.after(mark)")
  );
  check(
    "tasks page: the log follows the bottom only through chatFollower, with a button",
    tasksPage.includes("chatFollower(document.getElementById('main-content'), document.getElementById('task-jump'), false)") && tasksPage.includes('id="task-jump" hidden') && tasksPage.includes("taskFollow.after(mark)")
  );
  check("dashboard: while a turn runs, a new message isn't sent (a note says why, the text stays)", dash.includes('id="chat-note"') && /if \(chatRunningNow\) \{\s*chatNote\(/.test(dash) && dash.includes("input.value = text"));
  check("tasks page: opened items fetch their whole rows; a call waits only in the run going on", tasksPage.includes("chatRowsUrl = function") && tasksPage.includes("it.run === last") && tasksPage.indexOf("function chatItems(") < tasksPage.indexOf("chatRowsUrl = function"));
  check("dashboard: a broken stream ends the send and loads the stored chat", /reader\.read\(\)\.then\([\s\S]*?\}, done\)/.test(dash));
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
