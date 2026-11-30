// Dashboard checks (no browser needed): node scripts/check-dashboard.mjs
// - Server and browser renderers give byte-identical HTML for the same data:
//   the Apps column (apps-card.ts, with the own-domain panels of
//   domain-panel.ts), the Email box (email-box.ts) and the left panel panes
//   (side-panel.ts).
// - The domain panel's own renderer (renderDomainPanel) escapes DNS text.
// - Text from the AI, visitors and email is escaped (no raw <script> or
//   attribute break-outs).
// - Every inline <script> of the rendered dashboard parses.
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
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
    `export * from ${JSON.stringify(join(root, "src/pages/email-box.ts"))};`,
    `export * from ${JSON.stringify(join(root, "src/pages/side-panel.ts"))};`,
    `export { DOMAIN_PANEL_SCRIPT } from ${JSON.stringify(join(root, "src/pages/domain-panel.ts"))};`,
    `export * from ${JSON.stringify(join(root, "src/pages/secrets-card.ts"))};`,
    `export { dashboardHTML } from ${JSON.stringify(join(root, "src/pages/dashboard.ts"))};`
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

// Browser scripts in one scope, like the dashboard page
const client = new Function(
  `var COMPANY_ID = 'c1', COMPANY_SLUG = 'acme', PROTOCOL = 'https', BASE_DOMAIN = 'openpolsia.com', APPS_STATE = null;
   var document = { getElementById: function() { return null; }, querySelector: function() { return null; }, querySelectorAll: function() { return []; }, addEventListener: function() {} };
   var localStorage = { getItem: function() { return null; }, setItem: function() {} };
   function refreshDashboard() {}
   ${m.APPS_SCRIPT}
   ${m.EMAIL_BOX_SCRIPT}
   ${m.SIDE_PANEL_SCRIPT}
   ${m.SECRETS_SCRIPT}
   return { renderAnalyticsPanel: renderAnalyticsPanel, renderAppsColumn: renderAppsColumn, renderEmailBox: renderEmailBox, renderTasksPane: renderTasksPane, renderRoutinesPane: renderRoutinesPane, renderDocumentsPane: renderDocumentsPane, renderSecrets: renderSecrets };`
)();

const EVIL = `"><script>alert(1)</script><img src=x onerror=alert(2)>'`;
const t = "2026-11-30T10:15:00.000Z";
const version = (id) => ({ id, hash: "abc", files: 3, bytes: 1200, created_at: t });
const app = (o) => ({
  main: false, kind: "static", folder: "apps/x", database: false, previewUrl: null, previewToken: null, liveUrl: null,
  preview: null, production: null, previewAhead: false, canRollback: false, databaseBytes: { preview: 0, production: 0 },
  disabled: null, lastError: null, ...o
});
// A DomainStatus (domain-setup.ts) as the dashboard gets it
const guide = (hostname) => ({
  hostname, zone: "acme.example", provider: { key: "godaddy", name: "GoDaddy", helpUrl: "https://www.godaddy.com/help/add-a-cname-record-19236" },
  labels: { type: "Type", name: "Name (Host)", value: "Value (Points to)" },
  records: [{ type: "CNAME", name: "www", value: "fallback.openpolsia.com", fqdn: hostname }], tips: ['Type only "www".'],
  apex: { hostname: "acme.example", mode: "forward", records: [], forwardHttps: true, text: "Forward it." }
});
const domain = (o) => ({
  app: "site", env: "production", hostname: "www.acme.example", zone: "acme.example", provider: { key: "godaddy", name: "GoDaddy" },
  live: true, stage: "live", stageLabel: "Live", verified: true, status: "active", sslStatus: "active", setupMethod: null,
  guide: guide(o.hostname || "www.acme.example"), diagnosis: null,
  bare: { possible: true, hostname: "acme.example", added: false, live: false, ok: false, mode: "forward" },
  checkedAt: t, createdAt: t, releaseAt: null, ...o
});
const pending = (o) => domain({
  live: false, stage: "record", stageLabel: "Looking for your record",
  diagnosis: { stage: "record", summary: EVIL, recordOk: false, checks: [{ ok: false, title: "x", weSee: EVIL, weNeed: EVIL, fix: EVIL }], apex: null },
  ...o
});
const base = { companyId: "c1", cloudflare: false, slug: "acme", protocol: "https", baseDomain: "openpolsia.com", eligible: true, inactive: false, subscribed: true };
const site = { days: 7, visitors: 12, views: 40, signups: 3, referrers: [{ host: "news.example", n: 5 }, { host: EVIL, n: 1 }] };

const cases = {
  "no apps yet (website placeholder)": { ...base, apps: [], site, signups: {}, domains: [] },
  "not eligible": { ...base, eligible: false, subscribed: false, apps: [app({ name: "site", main: true, production: version("p1"), preview: version("v1"), previewToken: "tok12345" })], site, signups: {}, domains: [] },
  "inactive company": { ...base, eligible: false, inactive: true, apps: [app({ name: "site", main: true, production: version("p1") })], site, signups: {}, domains: [] },
  "everything": {
    ...base,
    apps: [
      app({ name: "booking", kind: "worker", database: true, preview: version("v2"), previewToken: "abcdefgh12", previewAhead: true, lastError: { env: "preview", at: t, message: EVIL + "\nsecond line" } }),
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
      pending({ hostname: EVIL, app: "booking", status: "pending", sslStatus: "pending_validation" })
    ],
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
check("no old 7-day numbers in the cards", !main.includes("app-stats") && !main.includes("last 7 days"));
const day = (d, o = {}) => ({ day: d, views: 0, visitors: 0, forms: 0, ai: 0, bots: 0, e4: 0, e5: 0, exc: 0, ...o });
const zero = { views: 0, visitors: 0, forms: 0, api: 0, ai: 0, search: 0, bots: 0, e4: 0, e5: 0, berr: 0, exc: 0 };
const summary = {
  app: "site", env: "production", days: 7, from: "2026-11-24", to: "2026-11-30",
  totals: { ...zero, views: 40, visitors: 20000, forms: 3, api: 2, ai: 5, search: 3, bots: 2, e4: 4, e5: 1, berr: 2, exc: 1 },
  previous: { ...zero, views: 20, visitors: 6 },
  visitorsCapped: true,
  series: ["24", "25", "26", "27", "28", "29", "30"].map((d, i) => day("2026-11-" + d, { visitors: i, views: 2 * i })),
  sources: [{ key: EVIL, n: 3 }], pages: [{ key: "/" + EVIL, n: 9 }], countries: [{ key: "NL", n: 4 }], forms: [{ key: "/signup" + EVIL, n: 3 }],
  apiCalls: [{ key: "POST /" + EVIL, n: 2 }], search: [{ name: EVIL, what: EVIL, n: 3 }],
  ai: [{ name: EVIL, what: EVIL, n: 5, pages: [{ path: EVIL, n: 2 }] }], bots: [{ key: EVIL, n: 2 }],
  errors: [{ status: 404, path: EVIL, n: 4 }], exceptions: [{ key: EVIL, n: 1 }]
};
const panel = client.renderAnalyticsPanel(summary);
check("analytics panel escaping", !panel.includes("<script>alert") && !panel.includes("<img src=x") && !panel.includes(`"><script`), panel);
check(
  "analytics panel: chart, period switch only, lists, search engines and API calls apart, capped visitors",
  panel.includes("Visitors per day") && !panel.includes('data-an-set="env"') && !panel.includes("Preview") && panel.includes('data-an-set="days"') && panel.includes("Read by AI") &&
    panel.includes("Search engines") && panel.includes("API calls") && panel.includes("search engine requests") && panel.includes("20,000+")
);
const empty = client.renderAnalyticsPanel({ ...summary, totals: zero, visitorsCapped: false, sources: [], pages: [], countries: [], forms: [], apiCalls: [], search: [], ai: [], bots: [], errors: [], exceptions: [] });
check("analytics panel: empty state, no preview switch", empty.includes("No visits") && !empty.includes('data-an-set="env"'));

check("domain panels in app cards", main.includes('class="domain-panel" data-company="c1" data-app="site" data-env="production"') && main.includes('data-app="booking" data-env="preview"'));
check("not eligible: no preview panel", !m.appsColumnHTML(cases["not eligible"]).includes('data-env="preview"'));

// The panel's own renderer (what the founder sees), in a stub browser
const panelWin = {};
new Function("window", "document", "location", "history", "navigator", "MutationObserver", m.DOMAIN_PANEL_SCRIPT)(
  panelWin,
  { readyState: "complete", querySelectorAll: () => [], body: { contains: () => true } },
  { search: "", pathname: "/dashboard/c1", hash: "" },
  {},
  {},
  undefined
);
for (const [name, st, extra] of [
  ["live", domain({}), {}],
  ["pending, at Cloudflare", pending({ hostname: EVIL + ".acme.example", provider: { key: "cloudflare", name: "Cloudflare" } }), { cf: true }],
  ["no domain, form open", null, { formOpen: true, typed: EVIL }],
  ["not eligible", null, { eligible: false }],
  ["replace question", pending({}), { replace: { state: "s", info: { hostname: "www.acme.example", conflicts: [{ type: "CNAME", name: EVIL, content: EVIL }] } } }]
]) {
  const html = panelWin.renderDomainPanel({ id: "dp", company: "c1", app: "site", env: "production", status: st, eligible: true, copy: {}, seq: 0, ...extra });
  check(`domain panel renders and escapes: ${name}`, typeof html === "string" && html.length > 20 && !html.includes("<script>alert") && !html.includes("<img src=x"), html);
}

const emails = [
  { id: "e1", subject: EVIL, from_addr: "x@example.com", to_addr: "acme@openpolsia.com" },
  { id: EVIL, subject: "Hi", from_addr: "acme@openpolsia.com", to_addr: EVIL }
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

// The Secrets card: same HTML on both sides, escaped, never a value
const secretList = [
  { name: "REMOVEBG_KEY", hosts: ["api.remove.bg"], setAt: t },
  { name: EVIL, hosts: [EVIL, "api.example.com"], setAt: EVIL }
];
for (const [name, list] of Object.entries({ none: [], some: secretList })) {
  const s = m.secretsHTML(list);
  const c = client.renderSecrets(list);
  check(`secrets card parity: ${name}`, s === c, s === c ? "" : firstDiff(s, c));
  check(`secrets card escaping: ${name}`, !s.includes("<script>alert") && !s.includes("<img src=x") && !s.includes(`"><script`), s);
}
check("secrets card: hosts, date and the form", m.secretsHTML(secretList).includes("for api.remove.bg") && m.secretsHTML(secretList).includes("set on 2026-11-30") && m.secretsHTML([]).includes('type="password"'));
check("secrets card: never a value field in a row", !m.secretsHTML([{ ...secretList[0], value: "sk_live_SHOULD_NOT_SHOW" }]).includes("SHOULD_NOT_SHOW"));

// The whole page: every inline script parses
const company = { id: "c1", user_id: "u1", name: "Acme </script>", slug: "acme", description: null, method: "describe", source_input: null, created_at: t, active: 1 };
for (const [label, sub] of [["subscribed", true], ["free", false]]) {
  const data = { documents, tasks, chat: [], emails, logs: [], site, cards: [], repos: [], apps: cases.everything.apps, signups: cases.everything.signups, customDomains: cases.everything.domains, secrets: secretList };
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
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
