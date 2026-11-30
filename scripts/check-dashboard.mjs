// Dashboard checks (no browser needed): node scripts/check-dashboard.mjs
// - Server and browser renderers give byte-identical HTML for the same data:
//   the Apps column (apps-card.ts), the Email box (email-box.ts) and the
//   left panel panes (side-panel.ts).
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
   return { renderAppsColumn: renderAppsColumn, renderEmailBox: renderEmailBox, renderTasksPane: renderTasksPane, renderRoutinesPane: renderRoutinesPane, renderDocumentsPane: renderDocumentsPane };`
)();

const EVIL = `"><script>alert(1)</script><img src=x onerror=alert(2)>'`;
const t = "2026-11-30T10:15:00.000Z";
const version = (id) => ({ id, hash: "abc", files: 3, bytes: 1200, created_at: t });
const app = (o) => ({
  main: false, kind: "static", folder: "apps/x", database: false, previewUrl: null, previewToken: null, liveUrl: null,
  preview: null, production: null, previewAhead: false, canRollback: false, databaseBytes: { preview: 0, production: 0 },
  disabled: null, lastError: null, ...o
});
const domain = (o) => ({
  hostname: "www.acme.example", app: "site", env: "production", verified: true, txtRequired: false, status: "active",
  sslStatus: "active", active: true, txt: { name: "_openpolsia.www.acme.example", value: "openpolsia-verify=1" },
  cname: { name: "www.acme.example", target: "fallback.openpolsia.com" }, errors: [], updatedAt: t, ...o
});
const base = { slug: "acme", protocol: "https", baseDomain: "openpolsia.com", eligible: true, inactive: false, subscribed: true, ui: {} };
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
      app({ name: "calc", production: version("p3"), disabled: { at: t, reason: "x" } })
    ],
    site,
    signups: { site: { total: 7, recent: [{ email: EVIL + "@x.com", created_at: t }, { email: "b@example.com", created_at: t }] }, booking: { total: 0, recent: [] } },
    domains: [
      domain({}),
      domain({ hostname: "preview.acme.example", env: "preview", verified: false, txtRequired: true, status: "unverified", active: false, errors: [EVIL] }),
      domain({ hostname: EVIL, app: "booking", status: "pending", sslStatus: "pending_validation", active: false })
    ],
    ui: { "calc:production": { formOpen: true, msg: EVIL }, "booking:preview": { busy: true }, "site:production": { busy: true, msg: "Couldn't reach Cloudflare" } }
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
  { id: "d3", title: "website/index.html" },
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

// The whole page: every inline script parses
const company = { id: "c1", user_id: "u1", name: "Acme </script>", slug: "acme", description: null, method: "describe", source_input: null, created_at: t, active: 1 };
for (const [label, sub] of [["subscribed", true], ["free", false]]) {
  const data = { documents, tasks, chat: [], emails, logs: [], site, cards: [], repos: [], apps: cases.everything.apps, signups: cases.everything.signups, customDomains: cases.everything.domains };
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
  check(`dashboard (${label}): no Website card, no CSV export`, !html.includes("website-card") && !html.includes("leads.csv"));
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
