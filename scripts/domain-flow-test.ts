// End-to-end test of the own-domain flows without Cloudflare or a deploy:
// D1 is Node's built-in SQLite (with the real migrations), DNS is real
// (DNS-over-HTTPS), and the Cloudflare API, Cloudflare OAuth and Resend are
// stubbed. Run:
//   npx esbuild scripts/domain-flow-test.ts --bundle --platform=node --alias:cloudflare:workers=<a stub with class WorkerEntrypoint {}> --outfile=/tmp/dom-test/t.js && node /tmp/dom-test/t.js
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { handleDomainRoutes } from "../src/domain-routes";
import { aliasRedirect, canonicalHostname, checkPendingDomains, checkDomainForAi, getAppDomain } from "../src/domain-setup";
import { domainStepsPage } from "../src/pages/domain-steps";
import { DOMAIN_PANEL_SCRIPT, domainPanelsHTML } from "../src/pages/domain-panel";
import { detectProvider } from "../src/domain-guide";
import { findZone } from "../src/domain-dns";
import { isReservedSlug } from "../src/slugs";
import { connectDomain } from "../src/domains";
import { cleanupOAuthStates, zoneIsProof } from "../src/domain-cloudflare";

let failures = 0;
function ok(cond: unknown, msg: string) {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) failures++;
}

// --- D1 on node:sqlite ---
const sqlite = new DatabaseSync(":memory:");
const norm = (a: unknown[]) => a.map((x) => (x === undefined ? null : typeof x === "boolean" ? (x ? 1 : 0) : x)) as any[];
class Stmt {
  constructor(private sql: string, private args: unknown[] = []) {}
  bind(...a: unknown[]) {
    return new Stmt(this.sql, a);
  }
  async first<T>() {
    const r = sqlite.prepare(this.sql).get(...norm(this.args));
    return (r ? { ...r } : null) as T | null;
  }
  async all<T>() {
    return { results: sqlite.prepare(this.sql).all(...norm(this.args)).map((r) => ({ ...r })) as T[] };
  }
  async run() {
    const r = sqlite.prepare(this.sql).run(...norm(this.args));
    return { meta: { changes: Number(r.changes) } };
  }
}
const DB = { prepare: (sql: string) => new Stmt(sql), exec: async (s: string) => sqlite.exec(s) } as any;

for (const f of readdirSync("migrations").sort()) {
  sqlite.exec(readFileSync("migrations/" + f, "utf8"));
}

// --- Stubs ---
const log: { url: string; method: string; body: string; auth: string; failed?: boolean }[] = [];
const hostnames = new Map<string, { hostname: string; status: string; ssl: string }>();
let nextId = 1;
// Filled in main() with the nameservers the internet really uses for example.com
let cfZones: { id: string; name: string; status: string; name_servers: string[] }[] = [];
let cfRecords: { id: string; type: string; name: string; content: string; proxied?: boolean }[] = [];
let resendFails = false;
/** Names whose CNAME creation fails (to test putting the old record back) */
const failCreate = new Set<string>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init.method || "GET").toUpperCase();
  const body = init.body ? String(init.body) : "";
  const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || "";
  const j = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (url.includes("dns-query") || url.includes("dns.google")) return realFetch(input, init);
  log.push({ url, method, body, auth });
  if (url.startsWith("https://api.resend.com/")) {
    if (resendFails) log[log.length - 1].failed = true;
    return resendFails ? j({ message: "boom" }, 500) : j({ id: "re_" + log.length });
  }
  if (url === "https://dash.cloudflare.com/oauth2/revoke") return new Response("", { status: 200 });
  if (url === "https://dash.cloudflare.com/oauth2/token") {
    const p = new URLSearchParams(body);
    if (p.get("client_secret") !== "oauth-secret" || !p.get("code_verifier") || p.get("code") !== "good-code") return j({ error: "invalid_grant" }, 400);
    return j({ access_token: "cf_tok_SECRET", token_type: "bearer", expires_in: 3600 });
  }
  const saas = url.match(/^https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/saaszone\/custom_hostnames(?:\/([^?]+))?/);
  if (saas) {
    if (method === "POST") {
      const h = JSON.parse(body).hostname;
      const id = "ch" + nextId++;
      hostnames.set(id, { hostname: h, status: "pending", ssl: "pending_validation" });
      return j({ success: true, result: { id, hostname: h, status: "pending", ssl: { status: "pending_validation" } } });
    }
    const h = hostnames.get(saas[1] || "");
    if (!h) return j({ success: false, errors: [{ code: 1436, message: "not found" }] }, 404);
    if (method === "DELETE") {
      hostnames.delete(saas[1]);
      return j({ success: true, result: { id: saas[1] } });
    }
    return j({ success: true, result: { id: saas[1], hostname: h.hostname, status: h.status, ssl: { status: h.ssl } } });
  }
  if (url.startsWith("https://api.cloudflare.com/client/v4/zones")) {
    if (auth !== "Bearer cf_tok_SECRET") return j({ success: false, errors: [{ code: 10000, message: "auth" }] }, 403);
    const u = new URL(url);
    if (u.pathname === "/client/v4/zones") return j({ success: true, result: cfZones.filter((z) => z.name === u.searchParams.get("name")) });
    const rec = u.pathname.match(/^\/client\/v4\/zones\/zone1\/dns_records(?:\/(.+))?$/);
    if (rec && method === "GET") return j({ success: true, result: cfRecords.filter((r) => r.name === u.searchParams.get("name")) });
    if (rec && method === "DELETE") {
      cfRecords = cfRecords.filter((r) => r.id !== rec[1]);
      return j({ success: true, result: { id: rec[1] } });
    }
    if (rec && method === "PATCH") return j({ success: true, result: {} });
    if (rec && method === "POST") {
      const b = JSON.parse(body);
      if (b.content === "fallback.openpolsia.com" && failCreate.has(b.name)) return j({ success: false, errors: [{ code: 81053, message: "exists" }] }, 400);
      cfRecords.push({ id: "r" + nextId++, ...b });
      return j({ success: true, result: b });
    }
  }
  return j({ error: "unexpected " + url }, 500);
}) as any;

const env: any = {
  DB,
  CF_SAAS_TOKEN: "saas-token",
  CF_ZONE_ID: "saaszone",
  RESEND_API_KEY: "resend",
  BETTER_AUTH_URL: "https://openpolsia.com",
  BETTER_AUTH_SECRET: "test-secret-test-secret",
  CF_OAUTH_CLIENT_ID: "client-id",
  CF_OAUTH_CLIENT_SECRET: "oauth-secret",
  CF_OAUTH_PUBLIC: "false",
  ADMIN_EMAILS: "admin@example.org",
  // The company's apps (the connect route checks the app exists)
  COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({ apps: [{ name: "site" }, { name: "shop" }] }) }) },
};
let sessionUser: { id: string; email: string } | null = { id: "u1", email: "founder@example.org" };
const auth: any = { api: { getSession: async () => (sessionUser ? { user: sessionUser } : null) } };
const call = async (method: string, path: string, body?: unknown) => {
  const url = new URL("https://openpolsia.com" + path);
  const req = new Request(url, { method, body: body ? JSON.stringify(body) : undefined, headers: body ? { "content-type": "application/json" } : {} });
  const res = await handleDomainRoutes(req, env, url, auth);
  if (!res) throw new Error("no route for " + path);
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, headers: res.headers };
};
const now = () => new Date().toISOString();
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const DAY = 86400000;

async function main() {
  sqlite.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Fien Founder', 'founder@example.org', 1, '${now()}', '${now()}'), ('u2', 'Other', 'other@example.org', 1, '${now()}', '${now()}')`);
  const cols = sqlite.prepare(`PRAGMA table_info("company")`).all().map((c: any) => c.name);
  console.log("company columns:", cols.join(","));
  sqlite.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Secret Bakery Co', 'secretbakery', 'idea', '${now()}', 1)`);
  sqlite.exec(`INSERT INTO user_billing (user_id, subscription_status, subscribed_company_count) VALUES ('u1', 'active', 1)`);
  // Company B (another founder) and an inactive company of the first founder
  sqlite.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c2', 'u2', 'Other Co', 'otherco', 'idea', '${now()}', 1), ('c3', 'u1', 'Paused Co', 'pausedco', 'idea', '${now()}', 0)`);
  sqlite.exec(`INSERT INTO user_billing (user_id, subscription_status, subscribed_company_count) VALUES ('u2', 'active', 1)`);
  const liveNs = (await findZone("example.com")).nameservers;
  console.log("example.com nameservers (live):", liveNs.join(", "));
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: liveNs }];

  console.log("\n# reserved slugs");
  ok(isReservedSlug("noreply") && isReservedSlug("No_Reply") && isReservedSlug("polsia") && !isReservedSlug("bakery"), "noreply, no_reply, polsia reserved; others not");

  console.log("\n# provider detection");
  const cases: [string[], string][] = [
    [["dana.ns.cloudflare.com"], "cloudflare"],
    [["ns51.domaincontrol.com."], "godaddy"],
    [["dns1.registrar-servers.com"], "namecheap"],
    [["ns1045.ui-dns.de", "ns1080.ui-dns.com"], "ionos"],
    [["ns-cloud-a1.squarespacedns.com"], "squarespace"],
    [["ns0.transip.net", "ns1.transip.nl"], "transip"],
    [["ns1.dns-parking.com"], "hostinger"],
    [["dns104.ovh.net", "ns104.ovh.net"], "ovh"],
    [["ns200.anycast.me"], "ovh"],
    [["curitiba.ns.porkbun.com", "salvador.ns.porkbun.com"], "porkbun"],
    [["ns-1328.awsdns-38.org"], "route53"],
    [["ns1.dnsimple.com"], "dnsimple"],
    [["ns1.dnsimple-edge.net"], "dnsimple"],
    [["ns-12-a.gandi.net"], "gandi"],
    [["ns1.example-dns.net"], "other"],
  ];
  for (const [ns, want] of cases) ok(detectProvider(ns) === want, `${ns[0]} -> ${want}`);

  console.log("\n# canonical hostnames");
  const c1 = await canonicalHostname("https://Example.com/path");
  ok("hostname" in c1 && c1.hostname === "www.example.com" && c1.bareTyped, "bare example.com becomes www.example.com");
  const c2 = await canonicalHostname("example.com", "preview");
  ok("hostname" in c2 && c2.hostname === "preview.example.com", "preview of a bare domain becomes preview.example.com");
  const c3 = await canonicalHostname("shop.example.com");
  ok("hostname" in c3 && c3.hostname === "shop.example.com" && c3.zone === "example.com", "a subdomain stays as typed");
  const c4 = await canonicalHostname("bbc.co.uk");
  ok("hostname" in c4 && c4.hostname === "www.bbc.co.uk", "two-label suffix: bbc.co.uk becomes www.bbc.co.uk");
  const c5 = await canonicalHostname("not a domain");
  ok("error" in c5, "garbage is refused");

  console.log("\n# connect (guided)");
  let r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "Example.com" });
  ok(r.status === 200 && r.data.domain?.hostname === "www.example.com", "connect returns www.example.com");
  ok(r.data.domain?.zone === "example.com" && r.data.domain?.provider?.key, "zone and provider stored (" + r.data.domain?.provider?.key + ")");
  ok(r.data.domain?.diagnosis?.checks?.length, "a diagnosis comes with it: " + (r.data.domain?.diagnosis?.summary || "").slice(0, 140));
  ok(r.data.domain?.guide?.records?.[0]?.name === "www" && r.data.domain?.guide?.records?.[0]?.value === "fallback.openpolsia.com", "guide: CNAME www -> fallback.openpolsia.com");
  ok(r.data.domain?.bare?.possible && r.data.domain?.bare?.hostname === "example.com", "bare domain is offered");
  ok(r.data.cloudflare === false, "Connect with Cloudflare hidden for non-admins while CF_OAUTH_PUBLIC is false");
  ok(log.some((l) => l.method === "POST" && l.url.endsWith("/custom_hostnames") && l.body.includes("www.example.com")), "Cloudflare custom hostname created for www.example.com");

  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(r.status === 200 && r.data.domain?.stage === "record", "status: stage record (" + r.data.domain?.stageLabel + ")");

  sessionUser = { id: "u2", email: "other@example.org" };
  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(r.status === 404, "another user gets 404");
  sessionUser = null;
  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(r.status === 401, "no session gets 401");
  sessionUser = { id: "u1", email: "founder@example.org" };
  r = await call("GET", "/api/company/c1/domains/Bad--Name/production/status");
  ok(r.status === 404, "invalid app name refused");

  console.log("\n# bare domain");
  r = await call("POST", "/api/company/c1/domains/site/production/bare");
  ok(r.status === 200 && r.data.domain?.bare?.added, "bare domain added");
  ok(log.some((l) => l.method === "POST" && l.url.endsWith("/custom_hostnames") && JSON.parse(l.body).hostname === "example.com"), "custom hostname created for example.com");
  ok(r.data.domain?.diagnosis?.apex, "bare domain diagnosed: " + (r.data.domain?.diagnosis?.apex?.check?.weSee || "ok"));

  console.log("\n# share page");
  r = await call("POST", "/api/company/c1/domains/site/production/share");
  ok(r.status === 200 && /^https:\/\/openpolsia\.com\/domain-steps\/[A-Za-z0-9_-]{32}$/.test(r.data.url), "share link made");
  ok(typeof r.data.text === "string" && r.data.text.includes("fallback.openpolsia.com"), "copy text has the steps");
  const sharePath = new URL(r.data.url).pathname;
  const r2 = await call("POST", "/api/company/c1/domains/site/production/share");
  ok(r2.data.url === r.data.url, "same link the second time");
  const sessionBefore = sessionUser;
  sessionUser = null; // the share page needs no login
  const page = await call("GET", sharePath);
  ok(page.status === 200 && String(page.data).includes("www.example.com"), "share page shows the domain without login");
  ok(!String(page.data).includes("Secret Bakery") && !String(page.data).includes("secretbakery") && !String(page.data).includes("/dashboard") && !String(page.data).includes("founder@"), "share page reveals no company data");
  ok((page.headers.get("content-security-policy") || "").includes("default-src 'none'") && page.headers.get("x-robots-tag")?.includes("noindex"), "share page CSP and noindex");
  const chk = await call("GET", sharePath + "/check");
  ok(chk.status === 200 && Array.isArray(chk.data.checks) && !("company" in chk.data), "share check returns only checks");
  const bad = await call("GET", "/domain-steps/" + "A".repeat(32));
  ok(bad.status === 404, "unknown share token: 404");
  sessionUser = sessionBefore;

  console.log("\n# escaping");
  const evil = "<img src=x onerror=alert(1)>";
  const html = domainStepsPage(
    {
      hostname: "www.example.com",
      live: false,
      stage: "record",
      stageLabel: "x",
      guide: { hostname: "www.example.com", zone: "example.com", provider: { key: "other", name: "x", helpUrl: null }, labels: { type: "T", name: "N", value: "V" }, records: [{ type: "CNAME", name: "www", value: evil, fqdn: "www.example.com" }], tips: [evil], apex: null },
      text: evil + "</script><script>alert(2)</script>",
      checks: [{ ok: false, title: "t", weSee: evil, fix: evil }],
      bare: null,
    },
    "nonce123"
  );
  ok(!html.includes("<img src=x") && !html.includes("</script><script>alert(2)"), "share page escapes DNS text (HTML and script context)");

  // The panel renderer in a stub browser
  const win: any = {};
  const doc: any = { readyState: "complete", querySelectorAll: () => [], documentElement: {}, body: { contains: () => true }, createElement: () => ({}) };
  new Function("window", "document", "location", "history", "navigator", "MutationObserver", DOMAIN_PANEL_SCRIPT)(win, doc, { search: "", pathname: "/dashboard/c1", hash: "" }, {}, {}, undefined);
  const st = (await call("GET", "/api/company/c1/domains/site/production/status")).data.domain;
  st.diagnosis.checks = [{ ok: false, title: "t", weSee: evil, weNeed: evil, fix: evil }];
  st.hostname = "www.example.com" + evil;
  const panel = win.renderDomainPanel({ id: "dp0", company: "c1", app: "site", env: "production", status: st, eligible: true, cf: true, copy: {}, seq: 0 });
  ok(typeof panel === "string" && panel.includes("We see:") && !panel.includes("<img src=x"), "panel renders and escapes DNS text");
  const empty = win.renderDomainPanel({ id: "dp1", company: "c1", app: "site", env: "preview", status: null, eligible: true, cf: false, copy: {}, seq: 0, formOpen: true });
  ok(empty.includes("preview.mybusiness.com"), "preview panel form");
  ok(domainPanelsHTML({ companyId: "c1", app: "site", eligible: true }).includes('data-env="preview"'), "both panels rendered by domainPanelsHTML");

  console.log("\n# AI tool");
  const ai: any = await checkDomainForAi(DB, "c1");
  ok(ai.connected && ai.hostname === "www.example.com" && typeof ai.diagnosis === "string", "checkDomain: " + String(ai.summary).slice(0, 120));
  const ai2: any = await checkDomainForAi(DB, "c1", "booking");
  ok(ai2.connected === false, "checkDomain for an app without a domain");

  console.log("\n# emails and release (cron)");
  const emails = () => log.filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed).map((l) => JSON.parse(l.body));
  sqlite.exec(`UPDATE custom_domain SET created_at = '${ago(3 * DAY)}', updated_at = '${ago(DAY)}', dns_checked_at = NULL`);
  await checkPendingDomains(env);
  let sent = emails();
  ok(sent.length === 1 && sent[0].subject.includes("one step left") && sent[0].from.includes("noreply@openpolsia.com"), "48 h: stuck email from noreply (" + sent[0]?.subject + ")");
  ok(sent[0]?.text.includes("We see:") && sent[0]?.text.includes("/domain-steps/"), "stuck email has the diagnosis and the share link");
  await checkPendingDomains(env);
  ok(emails().length === 1, "stuck email only once");
  sqlite.exec(`UPDATE custom_domain SET created_at = '${ago(20 * DAY)}'`);
  // The daily cap is reached: no warning, so nothing is released either
  const today = new Date().toISOString().slice(0, 10);
  sqlite.exec(`INSERT INTO daily_cap (day, kind, n) VALUES ('${today}', 'domain_email', 300) ON CONFLICT(day, kind) DO UPDATE SET n = 300`);
  await checkPendingDomains(env);
  let row1: any = sqlite.prepare(`SELECT expiry_warned_at FROM custom_domain WHERE hostname = 'www.example.com'`).get();
  ok(emails().length === 1 && row1 && row1.expiry_warned_at === null, "cap reached: no warning sent, expiry_warned_at stays empty, not released");
  sqlite.exec(`DELETE FROM daily_cap`);
  resendFails = true;
  await checkPendingDomains(env);
  row1 = sqlite.prepare(`SELECT expiry_warned_at FROM custom_domain WHERE hostname = 'www.example.com'`).get();
  ok(row1 && row1.expiry_warned_at === null, "failing send: expiry_warned_at reset, not released");
  resendFails = false;
  await checkPendingDomains(env);
  sent = emails();
  ok(sent.length === 2 && sent[1].subject.includes("isn't connected yet"), "7 days: warning email, not released");
  ok(!!(await getAppDomain(DB, "c1", "site")), "domain still there after the warning");
  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(!!r.data.domain?.releaseAt, "status shows the release date");
  sqlite.exec(`UPDATE custom_domain SET expiry_warned_at = '${ago(6 * DAY)}'`);
  await checkPendingDomains(env);
  ok(!!(await getAppDomain(DB, "c1", "site")), "not released 6 days after the warning");
  sqlite.exec(`UPDATE custom_domain SET expiry_warned_at = '${ago(8 * DAY)}'`);
  const deletesBefore = log.filter((l) => l.method === "DELETE" && l.url.includes("custom_hostnames")).length;
  resendFails = true; // the release email is the last step: the domain goes anyway
  const sentBeforeRelease = log.filter((l) => l.url.startsWith("https://api.resend.com/")).length;
  await checkPendingDomains(env);
  resendFails = false;
  const releaseMail = log.filter((l) => l.url.startsWith("https://api.resend.com/")).slice(sentBeforeRelease);
  ok(releaseMail.length === 1 && releaseMail[0].failed && JSON.parse(releaseMail[0].body).subject.includes("We removed"), "release email was the last step (here it failed)");
  ok(!(await getAppDomain(DB, "c1", "site")), "released after the grace period, even though that email failed");
  ok(log.filter((l) => l.method === "DELETE" && l.url.includes("custom_hostnames")).length - deletesBefore === 2, "both custom hostnames (www and bare) deleted");

  console.log("\n# inactive company: warning, then release");
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, created_at, updated_at)
    VALUES ('www.paused.example', 'c3', NULL, 'production', 'tok3', '${ago(9 * DAY)}', 'ch_paused', 'pending', 'pending_validation', '${ago(9 * DAY)}', '${ago(DAY)}')`);
  hostnames.set("ch_paused", { hostname: "www.paused.example", status: "pending", ssl: "pending_validation" });
  const before3 = emails().length;
  const getsBefore = log.filter((l) => l.url.endsWith("/custom_hostnames/ch_paused") && l.method === "GET").length;
  await checkPendingDomains(env);
  const w3 = emails().slice(before3);
  ok(w3.length === 1 && w3[0].subject.includes("www.paused.example") && w3[0].text.includes("isn't active on your plan"), "inactive company gets the warning (no stuck email)");
  ok(log.filter((l) => l.url.endsWith("/custom_hostnames/ch_paused") && l.method === "GET").length === getsBefore, "inactive company's domain isn't moved forward at Cloudflare");
  sqlite.exec(`UPDATE custom_domain SET expiry_warned_at = '${ago(8 * DAY)}' WHERE hostname = 'www.paused.example'`);
  await checkPendingDomains(env);
  ok(!sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'www.paused.example'`).get(), "inactive company's domain released after the grace period");
  ok(!sqlite.prepare(`SELECT 1 FROM domain_alias`).get(), "bare domain row gone");

  console.log("\n# live email");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "www.example.com" });
  const id = [...hostnames.entries()].find(([, h]) => h.hostname === "www.example.com")![0];
  hostnames.set(id, { hostname: "www.example.com", status: "active", ssl: "active" });
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(60000)}'`);
  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(r.data.domain?.live === true && r.data.domain?.stage === "live", "status: live");
  sent = emails();
  ok(sent.length === 5 && sent[4].subject === "www.example.com is live" && sent[4].to[0] === "founder@example.org", "live email to the founder");
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(DAY)}'`);
  await call("GET", "/api/company/c1/domains/site/production/status");
  await checkPendingDomains(env);
  ok(emails().length === 5, "live email only once");
  r = await call("DELETE", "/api/company/c1/domains/site/production");
  ok(r.status === 200 && !(await getAppDomain(DB, "c1", "site")), "remove");

  console.log("\n# Connect with Cloudflare");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });
  sessionUser = { id: "u1", email: "founder@example.org" };
  r = await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production");
  ok(r.status === 302 && (r.headers.get("location") || "").includes("domain_cf=failed"), "start refused while the button is hidden for this user");
  env.ADMIN_EMAILS = "founder@example.org";
  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(r.data.cloudflare === true, "admin sees Connect with Cloudflare");
  r = await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production");
  const authz = new URL(r.headers.get("location") || "https://x/");
  ok(r.status === 302 && authz.origin + authz.pathname === "https://dash.cloudflare.com/oauth2/auth", "start redirects to Cloudflare");
  ok(authz.searchParams.get("scope") === "zone.read dns.write" && authz.searchParams.get("code_challenge_method") === "S256" && authz.searchParams.get("redirect_uri") === "https://openpolsia.com/api/domains/cloudflare/callback", "scopes, PKCE S256, exact redirect URI");
  const state = authz.searchParams.get("state")!;
  ok(!sqlite.prepare(`SELECT 1 FROM domain_oauth_state WHERE id = ?`).get(state), "state stored hashed, not as sent");

  sessionUser = { id: "u2", email: "other@example.org" };
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${state}`);
  ok((r.headers.get("location") || "").includes("domain_cf=expired"), "callback for another user refused");
  sessionUser = { id: "u1", email: "founder@example.org" };
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${state}`);
  ok((r.headers.get("location") || "").includes("domain_cf=expired"), "state is single use (the wrong user's attempt used it up)");

  cfRecords = [
    { id: "old1", type: "CNAME", name: "www.example.com", content: "old-host.wixdns.net" },
    { id: "old2", type: "A", name: "example.com", content: "192.0.2.10" },
    { id: "mx1", type: "MX", name: "example.com", content: "mx.mail.example" },
  ];
  const startAgain = await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production");
  const state2 = new URL(startAgain.headers.get("location")!).searchParams.get("state")!;
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${state2}`);
  const back = new URL(r.headers.get("location") || "https://x/");
  ok(back.searchParams.get("domain_cf") === "replace" && back.pathname === "/dashboard/c1", "existing records: asks before replacing");
  const rstate = back.searchParams.get("state")!;
  const stored = sqlite.prepare(`SELECT token_enc FROM domain_oauth_state WHERE purpose = 'replace'`).get() as any;
  ok(stored && stored.token_enc && !String(stored.token_enc).includes("cf_tok_SECRET"), "token kept only encrypted");
  ok(!cfRecords.some((x) => x.content === "fallback.openpolsia.com"), "nothing changed before the founder says yes");
  r = await call("GET", "/api/domains/cloudflare/replace?state=" + encodeURIComponent(rstate));
  ok(r.data.conflicts?.length === 2 && r.data.conflicts.some((c: any) => c.content === "old-host.wixdns.net") && !JSON.stringify(r.data).includes("cf_tok"), "replace info lists what's there (A and CNAME, not MX), no token");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: rstate, replace: true });
  ok(r.data.result === "done", "replace: done");
  ok(!cfRecords.some((x) => x.id === "old1" || x.id === "old2") && cfRecords.some((x) => x.id === "mx1"), "old A/CNAME removed, MX kept");
  const ours = cfRecords.filter((x) => x.content === "fallback.openpolsia.com");
  ok(ours.length === 2 && ours.every((x: any) => x.type === "CNAME" && x.proxied === false && x.comment === "OpenPolsia"), "CNAME www and @ created, DNS only, comment OpenPolsia");
  const row: any = await getAppDomain(DB, "c1", "site");
  ok(row.setup_method === "cloudflare" && row.verified_at, "domain marked as set up with Cloudflare and proven");
  ok(!!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com' AND verified_at IS NOT NULL`).get(), "bare domain added and proven");
  ok(!sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "no state rows (and no token) left");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: rstate, replace: true });
  ok(r.data.result === "expired", "replace is single use");
  ok(!log.some((l) => l.url.includes("cf_tok_SECRET") || (l.url.startsWith("https://api.resend") && l.body.includes("cf_tok"))), "token never in a URL or an email");

  console.log("\n# bare domain redirect, preview next to production, release");
  const aliasRow: any = sqlite.prepare(`SELECT * FROM domain_alias WHERE hostname = 'example.com'`).get();
  hostnames.set(aliasRow.cf_id, { hostname: "example.com", status: "active", ssl: "active" });
  sqlite.exec(`UPDATE domain_alias SET status = 'active', ssl_status = 'active'`);
  const red = await aliasRedirect(env, "example.com", new URL("https://example.com/menu?x=1"));
  ok(red?.status === 302 && red.headers.get("location") === "https://www.example.com/menu?x=1" && red.headers.get("cache-control") === "no-store", "bare domain redirects to www (302, not cached) with path and query");
  const stolen = await connectDomain(env, "c2", "example.com", { app: "site", env: "production" });
  ok(!stolen.ok && stolen.status === 409, "company B can't connect company A's bare domain: " + (!stolen.ok ? stolen.error : ""));
  const own = await connectDomain(env, "c1", "example.com", { app: "shop", env: "production" });
  ok(!own.ok && own.status === 409, "nor the same company for another app: " + (!own.ok ? own.error : ""));
  sessionUser = { id: "u2", email: "other@example.org" };
  r = await call("POST", "/api/company/c2/domains/site/production/connect", { hostname: "example.com" });
  ok(r.status === 409, "company B typing example.com (becomes www, taken): 409");
  sessionUser = { id: "u1", email: "founder@example.org" };
  ok((await aliasRedirect(env, "other.example", new URL("https://other.example/"))) === null, "unknown hostname: no redirect");
  r = await call("POST", "/api/company/c1/domains/site/preview/connect", { hostname: "example.com" });
  ok(r.status === 200 && r.data.domain?.hostname === "preview.example.com" && r.data.domain?.env === "preview", "preview: bare domain typed becomes preview.example.com");
  ok(r.data.domain?.bare?.possible === false && r.data.domain?.guide?.apex === null, "preview has no bare-domain step");
  ok(!!(await getAppDomain(DB, "c1", "site", "production")), "production domain kept next to the preview");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });
  ok(r.status === 200, "reconnecting the same www address is fine");
  r = await call("POST", "/api/company/c1/domains/booking/production/connect", { hostname: "shop.example.com" });
  ok(r.status === 404 && /no app called booking/.test(r.data.error), "connect for an app that doesn't exist: 404");
  r = await call("POST", "/api/company/c1/domains/shop/production/connect", { hostname: "example.com" });
  ok(r.status === 409, "the same address for another app is refused: " + r.data.error);
  const aliasCf = aliasRow.cf_id;
  r = await call("DELETE", "/api/company/c1/domains/site/production");
  ok(r.status === 200 && !sqlite.prepare(`SELECT 1 FROM domain_alias`).get(), "removing www also removes the bare domain");
  ok(!hostnames.has(aliasCf), "the bare domain's Cloudflare hostname is deleted");
  ok(!!(await getAppDomain(DB, "c1", "site", "preview")), "the preview domain stays");
  await call("DELETE", "/api/company/c1/domains/site/preview");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });

  ok(log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/revoke").length >= 1 && log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/revoke").every((l) => new URLSearchParams(l.body).get("token") === "cf_tok_SECRET" && new URLSearchParams(l.body).get("client_secret") === "oauth-secret"), "token revoked after use");

  const startState = async () => new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production")).headers.get("location")!).searchParams.get("state")!;
  const replaceState = async () => {
    const res = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${await startState()}`);
    const u = new URL(res.headers.get("location")!);
    return { code: u.searchParams.get("domain_cf"), state: u.searchParams.get("state") };
  };

  console.log("\n# Keep them: only the free names");
  await call("DELETE", "/api/company/c1/domains/site/production");
  await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });
  cfRecords = [{ id: "apexA", type: "A", name: "example.com", content: "192.0.2.20" }];
  let rs = await replaceState();
  ok(rs.code === "replace", "only the bare domain is in the way: asks");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: rs.state, replace: false });
  ok(r.data.result === "kept", "Keep them: kept");
  ok(cfRecords.some((x) => x.name === "www.example.com" && x.content === "fallback.openpolsia.com") && cfRecords.some((x) => x.id === "apexA"), "www got our record, the bare domain's A record stayed");
  ok(!sqlite.prepare(`SELECT 1 FROM domain_alias`).get(), "no bare domain added while its record isn't ours");

  console.log("\n# Replace: the old record comes back when ours fails");
  cfRecords = cfRecords.filter((x) => x.name !== "www.example.com");
  cfRecords.push({ id: "oldwww", type: "CNAME", name: "www.example.com", content: "old-host.wixdns.net", proxied: true });
  failCreate.add("www.example.com");
  rs = await replaceState();
  r = await call("POST", "/api/domains/cloudflare/replace", { state: rs.state, replace: true });
  failCreate.clear();
  ok(r.data.result === "records_failed", "making ours failed: records_failed");
  ok(cfRecords.some((x) => x.name === "www.example.com" && x.content === "old-host.wixdns.net" && x.proxied === true), "the old www record is back (same target, still proxied)");

  console.log("\n# Attack: a pending zone for a released domain that still points to us");
  // An earlier owner's domain: a CNAME to us may be left over, so the TXT proof is needed
  await call("DELETE", "/api/company/c1/domains/site/production");
  sqlite.exec(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('www.example.com', 'c-old', '${ago(30 * DAY)}') ON CONFLICT(hostname) DO UPDATE SET last_company_id = 'c-old'`);
  sqlite.exec(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('example.com', 'c-old', '${ago(30 * DAY)}') ON CONFLICT(hostname) DO UPDATE SET last_company_id = 'c-old'`);
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });
  ok(r.status === 200 && r.data.domain?.verified === false, "needs the TXT proof (used by another company before)");
  cfRecords = [];
  const recsBefore = log.filter((l) => l.method === "POST" && l.url.includes("/dns_records")).length;
  const hostsBefore = log.filter((l) => l.method === "POST" && l.url.endsWith("/custom_hostnames")).length;
  for (const z of [
    { id: "zone1", name: "example.com", status: "pending", name_servers: ["kate.ns.cloudflare.com", "rob.ns.cloudflare.com"] },
    { id: "zone1", name: "example.com", status: "active", name_servers: ["kate.ns.cloudflare.com", "rob.ns.cloudflare.com"] },
  ]) {
    cfZones = [z];
    rs = await replaceState();
    ok(rs.code === "zone_not_active", `zone ${z.status} with other nameservers: zone_not_active`);
  }
  const atk: any = await getAppDomain(DB, "c1", "site");
  ok(atk && !atk.verified_at && !atk.cf_id && atk.setup_method === null, "not proven, no custom hostname, not marked as Cloudflare");
  ok(log.filter((l) => l.method === "POST" && l.url.includes("/dns_records")).length === recsBefore && cfRecords.length === 0, "no DNS records created");
  ok(log.filter((l) => l.method === "POST" && l.url.endsWith("/custom_hostnames")).length === hostsBefore, "no custom hostname created");
  ok(!zoneIsProof({ status: "active", name_servers: ["a.ns.cloudflare.com"] }, []) && zoneIsProof({ status: "active", name_servers: ["A.ns.cloudflare.com."] }, ["a.ns.cloudflare.com"]), "zoneIsProof: needs live nameservers, ignores case and the final dot");
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: liveNs }];
  rs = await replaceState();
  ok(rs.code === "done" && !!(await getAppDomain(DB, "c1", "site") as any)?.verified_at, "the real (active, same nameservers) zone proves it");

  console.log("\n# Start only for domains on Cloudflare");
  r = await call("POST", "/api/company/c1/domains/site/preview/connect", { hostname: "preview.gandi.net" });
  r = await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=preview");
  ok((r.headers.get("location") || "").includes("domain_cf=not_cloudflare"), "start refused when the nameservers aren't Cloudflare's");
  await call("DELETE", "/api/company/c1/domains/site/preview");

  console.log("\n# Expired sign-ins: token revoked, row deleted");
  rs = await (async () => { cfRecords = [{ id: "x1", type: "A", name: "example.com", content: "192.0.2.30" }]; await call("DELETE", "/api/company/c1/domains/site/production"); sqlite.exec(`DELETE FROM domain_history`); await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" }); return replaceState(); })();
  ok(rs.code === "replace", "a question with a waiting token");
  sqlite.exec(`UPDATE domain_oauth_state SET expires_at = '${ago(1000)}'`);
  const revBefore = log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/revoke").length;
  await cleanupOAuthStates(env);
  ok(!sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get() && log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/revoke").length === revBefore + 1, "expired question: token revoked, row gone");

  cfZones = [];
  const s3 =new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production")).headers.get("location")!).searchParams.get("state")!;
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${s3}`);
  ok((r.headers.get("location") || "").includes("domain_cf=zone_not_found"), "zone not in that account: clear code");
  const s4 = new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production")).headers.get("location")!).searchParams.get("state")!;
  r = await call("GET", `/api/domains/cloudflare/callback?error=access_denied&state=${s4}`);
  ok((r.headers.get("location") || "").includes("domain_cf=denied"), "founder said no at Cloudflare");
  const s5 = new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production")).headers.get("location")!).searchParams.get("state")!;
  r = await call("GET", `/api/domains/cloudflare/callback?code=bad-code&state=${s5}`);
  ok((r.headers.get("location") || "").includes("domain_cf=token_failed"), "bad code: token_failed");

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
