// End-to-end test of the own-domain flows without Cloudflare or a deploy:
// D1 is Node's built-in SQLite (with the real migrations), DNS is real
// (DNS-over-HTTPS), and the Cloudflare API, Cloudflare OAuth and Resend are
// stubbed. Run:
//   npx esbuild scripts/domain-flow-test.ts --bundle --platform=node --alias:cloudflare:workers=<a stub with class WorkerEntrypoint {}> --outfile=/tmp/dom-test/t.js && node /tmp/dom-test/t.js
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { handleDomainRoutes, domainPage } from "../src/domain-routes";
import { aliasRedirect, canonicalHostname, checkPendingDomains, checkDomainForAi, getAppDomain, storedDomainSummaries, recheckLiveDomains } from "../src/domain-setup";
import { domainStepsPage } from "../src/pages/domain-steps";
import { DOMAIN_PANEL_SCRIPT } from "../src/pages/domain-panel";
import { buildGuide, detectProvider, guideText, PROVIDERS, TABLE_STEP, type ProviderKey } from "../src/domain-guide";
import { doh, findZone } from "../src/domain-dns";
import { isReservedSlug } from "../src/slugs";
import { connectDomain } from "../src/domains";
import { parseAppHost, resolveAppHost } from "../src/apps";
import { activeOwnDomains } from "../src/app-address";
import { cleanCfMessage, cleanupOAuthStates, isLockedError, isLockedRecord, zoneIsProof } from "../src/domain-cloudflare";
import { assignSubdomain, getWildcard } from "../src/domain-wildcard";
import { ownZones } from "../src/app-address";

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
let cfZones: { id: string; name: string; status: string; name_servers: string[]; account?: { id: string } }[] = [];
/** The founder's Cloudflare account (ids are 32 hex characters) */
const ACCT = "0123456789abcdef0123456789abcdef";
/** Workers Custom Domains in the founder's account (all of them: the stub
 *  ignores the list filters, so our own filter is what's tested) */
let workerDomains: { id: string; hostname: string; service: string; environment?: string; zone_id: string; zone_name?: string }[] = [];
/** The scopes the token response says were granted (undefined: not said) */
let grantedScope: string | undefined;
/** Worker domains API: listing is forbidden (403) */
let workersForbidden = false;
let cfRecords: { id: string; type: string; name: string; content: string; proxied?: boolean; meta?: { read_only?: boolean; origin_worker_id?: string } }[] = [];
let resendFails = false;
/** Names whose CNAME creation fails (to test putting the old record back) */
const failCreate = new Set<string>();
/** Names whose CNAME creation fails with this message (Cloudflare's own words) */
const failCreateWith = new Map<string, string>();
/** Record ids whose DELETE is refused as read-only (without meta.read_only on the record) */
const refuseDelete = new Set<string>();
/** Listing the records fails with this message */
let failListWith = "";
/** DNS: example.com (the bare domain) points to us */
let apexPointsToUs = false;
/** The founder's Cloudflare token no longer works (401) */
let tokenExpired = false;
/** DNS: *.example.com points to us (every name under example.com but these) */
let wildcardDns = false;
/** DNS: *.example.com answers with our addresses (A/AAAA, as a flattened
 *  record or Cloudflare's anycast would), not with a CNAME to us */
let wildcardAsAddresses: { a: string[]; aaaa: string[] } | null = null;
/** DNS: names under example.com with a record of their own (an A record) */
const ownRecordNames = new Set<string>();
/** DNS: TXT answers by name */
const txtAnswers = new Map<string, string>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init.method || "GET").toUpperCase();
  const body = init.body ? String(init.body) : "";
  const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || "";
  const j = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  if (url.includes("dns-query") || url.includes("dns.google")) {
    // The founder added the bare domain's record (flattened CNAME to us)
    const q = new URL(url);
    const qn = (q.searchParams.get("name") || "").toLowerCase().replace(/\.$/, "");
    const qt = q.searchParams.get("type") || "";
    const dnsJson = (answer: unknown[]) => new Response(JSON.stringify({ Status: 0, AD: false, Answer: answer }), { headers: { "content-type": "application/dns-json" } });
    if (qt === "TXT" && txtAnswers.has(qn)) return dnsJson([{ name: qn + ".", type: 16, data: `"${txtAnswers.get(qn)}"` }]);
    if (wildcardAsAddresses && qn.endsWith(".example.com") && !qn.startsWith("_") && (qt === "A" || qt === "AAAA")) {
      const ips = qt === "A" ? wildcardAsAddresses.a : wildcardAsAddresses.aaaa;
      return dnsJson(ips.map((ip) => ({ name: qn + ".", type: qt === "A" ? 1 : 28, data: ip })));
    }
    if (wildcardDns && qn.endsWith(".example.com") && !qn.startsWith("_") && (qt === "A" || qt === "AAAA")) {
      if (ownRecordNames.has(qn)) return dnsJson(qt === "A" ? [{ name: qn + ".", type: 1, data: "192.0.2.55" }] : []);
      return dnsJson([{ name: qn + ".", type: 5, data: "fallback.openpolsia.com." }]);
    }
    if (apexPointsToUs && q.searchParams.get("name") === "example.com" && ["A", "AAAA"].includes(q.searchParams.get("type") || "")) {
      return new Response(JSON.stringify({ Status: 0, AD: false, Answer: [{ name: "example.com.", type: 5, data: "fallback.openpolsia.com." }] }), { headers: { "content-type": "application/dns-json" } });
    }
    return realFetch(input, init);
  }
  log.push({ url, method, body, auth });
  if (url.startsWith("https://api.resend.com/")) {
    if (resendFails) log[log.length - 1].failed = true;
    return resendFails ? j({ message: "boom" }, 500) : j({ id: "re_" + log.length });
  }
  if (url === "https://dash.cloudflare.com/oauth2/revoke") return new Response("", { status: 200 });
  if (url === "https://dash.cloudflare.com/oauth2/token") {
    const p = new URLSearchParams(body);
    if (p.get("client_secret") !== "oauth-secret" || !p.get("code_verifier") || p.get("code") !== "good-code") return j({ error: "invalid_grant" }, 400);
    return j({ access_token: "cf_tok_SECRET", token_type: "bearer", expires_in: 3600, ...(grantedScope !== undefined ? { scope: grantedScope } : {}) });
  }
  if (url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${ACCT}/workers/domains`)) {
    if (auth !== "Bearer cf_tok_SECRET") return j({ success: false, errors: [{ code: 10000, message: "auth" }] }, 403);
    if (tokenExpired) return j({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 401);
    // Like Cloudflare with the read-only scope: listing only
    if (method !== "GET") return j({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
    if (workersForbidden) return j({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
    return j({ success: true, result: workerDomains });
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
    if (tokenExpired) return j({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 401);
    const u = new URL(url);
    if (u.pathname === "/client/v4/zones") return j({ success: true, result: cfZones.filter((z) => z.name === u.searchParams.get("name")) });
    const rec = u.pathname.match(/^\/client\/v4\/zones\/zone1\/dns_records(?:\/(.+))?$/);
    if (rec && method === "GET" && failListWith) return j({ success: false, errors: [{ code: 10000, message: failListWith }] }, 500);
    if (rec && method === "GET") {
      return j({ success: true, result: cfRecords.filter((r) => r.name === u.searchParams.get("name")) });
    }
    if (rec && method === "DELETE") {
      const target = cfRecords.find((r) => r.id === rec[1]);
      // Like Cloudflare: a Worker's custom domain record can't be deleted here
      if ((target && target.meta?.read_only) || refuseDelete.has(rec[1])) {
        return j({ success: false, errors: [{ code: 9109, message: "This DNS record is read-only: it is managed by a Worker custom domain." }] }, 400);
      }
      cfRecords = cfRecords.filter((r) => r.id !== rec[1]);
      return j({ success: true, result: { id: rec[1] } });
    }
    if (rec && method === "PATCH") return j({ success: true, result: {} });
    if (rec && method === "POST") {
      const b = JSON.parse(body);
      if (b.content === "fallback.openpolsia.com" && failCreate.has(b.name)) return j({ success: false, errors: [{ code: 81053, message: "exists" }] }, 400);
      if (b.content === "fallback.openpolsia.com" && failCreateWith.has(b.name)) return j({ success: false, errors: [{ code: 81057, message: failCreateWith.get(b.name) }] }, 400);
      if (cfRecords.some((r) => r.name === b.name && r.meta?.read_only && ["A", "AAAA", "CNAME"].includes(r.type))) {
        return j({ success: false, errors: [{ code: 81053, message: "An A, AAAA, or CNAME record with that host already exists. It is read only." }] }, 400);
      }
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
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: liveNs, account: { id: ACCT } }];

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
  ok(r.data.domain?.bare?.possible && r.data.domain?.bare?.hostname === "example.com", "bare domain is part of it");
  ok(r.data.domain?.provider?.key !== "cloudflare" || (r.data.domain?.bare?.added && !!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com' AND primary_hostname = 'www.example.com'`).get()), "the bare domain is set up together with www (no extra step)");
  ok(r.data.domain?.guide?.table?.some((x: any) => x.fqdn === "example.com") && r.data.domain?.guide?.steps?.length <= 4 && !/Also make/.test(JSON.stringify(r.data.domain?.guide)), "one table with www and the bare domain, at most 4 steps");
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
  const bareHostnames = () => log.filter((l) => l.method === "POST" && l.url.endsWith("/custom_hostnames") && JSON.parse(l.body).hostname === "example.com").length;
  ok(bareHostnames() === 0, "no Cloudflare hostname for the bare domain while its record isn't there (nothing billed)");
  r = await call("DELETE", "/api/company/c1/domains/site/production/bare");
  ok(r.status === 200 && !r.data.domain?.bare?.added && !r.data.domain?.bare?.note, "stop using the bare domain");
  const noBare = r.data.domain?.guide;
  ok(!noBare?.table?.some((x: any) => x.fqdn === "example.com") && !/"@"|bare domain/.test(noBare?.steps?.[1] || "x"), "stopped: no @ row and no advice to delete what's at @ (" + noBare?.steps?.[1] + ")");
  r = await call("GET", "/api/company/c1/domains/site/production/status?force=1");
  ok(r.data.domain?.guide?.table?.length === 1, "the steps stay without the bare domain after a refresh");
  r = await call("POST", "/api/company/c1/domains/site/production/bare");
  ok(r.status === 200 && r.data.domain?.bare?.added && r.data.domain?.guide?.table?.some((x: any) => x.name === "@"), "bare domain added again (Use it too): its @ row is back");
  ok(bareHostnames() === 0, "still no Cloudflare hostname: DNS doesn't show its record yet");
  apexPointsToUs = true;
  r = await call("POST", "/api/company/c1/domains/site/production/bare");
  apexPointsToUs = false;
  ok(bareHostnames() === 1, "its record reaches us: now the Cloudflare hostname is made");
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
  const evilGuide = buildGuide({ hostname: "www.example.com", zone: "example.com", provider: "other" });
  evilGuide.table = [{ type: "CNAME", name: "www", value: evil, fqdn: "www.example.com" }];
  evilGuide.steps = [evil, evil, evil];
  const html = domainStepsPage(
    {
      hostname: "www.example.com",
      live: false,
      stage: "record",
      stageLabel: "x",
      guide: evilGuide,
      text: evil + "</script><script>alert(2)</script>",
      checks: [{ ok: false, title: "t", line: evil, weSee: evil, fix: evil }],
      bare: null,
    },
    "nonce123"
  );
  ok(!html.includes("<img src=x") && !html.includes("</script><script>alert(2)"), "share page escapes DNS text (HTML and script context)");
  ok(!/We see|We need|What to do/.test(html), "share page: one line per problem, no we see / we need prose");

  // The panel renderer in a stub browser
  const win: any = {};
  const doc: any = { readyState: "complete", querySelectorAll: () => [], documentElement: {}, body: { contains: () => true }, createElement: () => ({}) };
  new Function("window", "document", "location", "history", "navigator", "MutationObserver", DOMAIN_PANEL_SCRIPT)(win, doc, { search: "", pathname: "/dashboard/c1/domain", hash: "" }, {}, {}, undefined);
  const st = (await call("GET", "/api/company/c1/domains/site/production/status")).data.domain;
  ok(st.badge === "action" && "problem" in st, "status has the card's pill and problem line (" + st.badge + ")");
  st.diagnosis.checks = [{ ok: false, title: "t", line: evil, weSee: evil, weNeed: evil, fix: evil }];
  st.hostname = "www.example.com" + evil;
  const panel = win.renderDomainPanel({ id: "dp0", company: "c1", app: "site", env: "production", status: st, eligible: true, cf: true, copy: {}, seq: 0 });
  ok(typeof panel === "string" && panel.includes("dp-problem") && !panel.includes("We see:") && !panel.includes("<img src=x"), "panel renders the problem in one line and escapes DNS text");
  const empty = win.renderDomainPanel({ id: "dp1", company: "c1", app: "site", env: "preview", status: null, eligible: true, cf: false, copy: {}, seq: 0, formOpen: true });
  ok(empty.includes("preview.mybusiness.com"), "preview panel form");

  console.log("\n# the domain page and the card's summary");
  const company = sqlite.prepare(`SELECT * FROM "company" WHERE id = 'c1'`).get() as any;
  const pageRes = await domainPage(env, new URL("https://openpolsia.com/dashboard/c1/domain?app=site"), { id: "u1", email: "founder@example.org" }, company);
  const pageText = await pageRes.text();
  ok(pageRes.status === 200 && pageText.includes('class="domain-panel" data-company="c1" data-app="site" data-env="production"') && pageText.includes('href="/dashboard/c1"'), "domain page for the website: the panel and a back link");
  const unknown = await domainPage(env, new URL("https://openpolsia.com/dashboard/c1/domain?app=nope"), { id: "u1", email: "founder@example.org" }, company);
  ok(unknown.status === 302 && (unknown.headers.get("location") || "").endsWith("/dashboard/c1"), "domain page for an app that doesn't exist: back to the dashboard");
  const sums: any[] = await storedDomainSummaries(DB, "c1");
  ok(sums.length >= 1 && Object.keys(sums[0]).sort().join(",") === "app,badge,env,hostname,live,problem", "dashboard gets one small summary per domain (no guide, no diagnosis)");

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
    VALUES ('www.paused.example', 'c3', 'site', 'production', 'tok3', '${ago(9 * DAY)}', 'ch_paused', 'pending', 'pending_validation', '${ago(9 * DAY)}', '${ago(DAY)}')`);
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
  r = await call("GET", `/api/domains/cloudflare/callback?error=access_denied&state=${state}`);
  ok((r.headers.get("location") || "").includes("domain_cf=denied"), "the wrong user's attempt didn't use up the founder's state");
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${state}`);
  ok((r.headers.get("location") || "").includes("domain_cf=expired"), "state is single use");

  cfRecords = [
    { id: "old1", type: "CNAME", name: "www.example.com", content: "old-host.wixdns.net" },
    { id: "old2", type: "A", name: "example.com", content: "192.0.2.10" },
    { id: "mx1", type: "MX", name: "example.com", content: "mx.mail.example" },
  ];
  const startAgain = await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production");
  const state2 = new URL(startAgain.headers.get("location")!).searchParams.get("state")!;
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${state2}`);
  const back = new URL(r.headers.get("location") || "https://x/");
  ok(back.searchParams.get("domain_cf") === "replace" && back.pathname === "/dashboard/c1/domain" && back.searchParams.get("app") === "site", "existing records: asks before replacing (on the domain page)");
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
  ok(/^[A-Za-z0-9_-]{43}$/.test(r.data.state || "") && r.data.error === "exists", "a refusal keeps the token for Try again, with Cloudflare's own words");
  let pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(r.data.state));
  ok(pend.data.purpose === "retry" && pend.data.result === "records_failed" && pend.data.error === "exists" && !JSON.stringify(pend.data).includes("cf_tok"), "pending: what Cloudflare said, no token");
  sessionUser = { id: "u2", email: "other@example.org" };
  const stolenRetry = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  sessionUser = { id: "u1", email: "founder@example.org" };
  ok(stolenRetry.data.result === "expired" && !!sqlite.prepare(`SELECT 1 FROM domain_oauth_state WHERE purpose = 'retry'`).get(), "another user can't use the Try again state, nor use it up");
  const deadline = () => (sqlite.prepare(`SELECT expires_at FROM domain_oauth_state`).get() as any)?.expires_at;
  const firstDeadline = deadline();
  const tokensBefore = () => log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/token").length;
  let tokens = tokensBefore();
  r = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  ok(r.data.result === "replace" && r.data.state, "Try again looks afresh: the old record is there, so it asks first");
  ok(deadline() === firstDeadline, "the question keeps the first deadline: the token waits at most 10 minutes in all");
  failCreate.add("www.example.com");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: r.data.state, replace: true });
  failCreate.clear();
  ok(r.data.result === "records_failed" && !!r.data.state && deadline() === firstDeadline, "refused again, Try again ready, same deadline");
  r = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  r = await call("POST", "/api/domains/cloudflare/replace", { state: r.data.state, replace: true });
  ok(r.data.result === "done" && !r.data.state && tokensBefore() === tokens, "then done, without a new sign-in");
  ok(!sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "no state rows left");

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
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: liveNs, account: { id: ACCT } }];
  rs = await replaceState();
  ok(rs.code === "done" && !!(await getAppDomain(DB, "c1", "site") as any)?.verified_at, "the real (active, same nameservers) zone proves it");

  console.log("\n# read-only records and Cloudflare's words (units)");
  ok(isLockedRecord({ meta: { read_only: true } }) && isLockedRecord({ meta: { origin_worker_id: "abc" } }) && !isLockedRecord({ meta: {} }) && !isLockedRecord({}), "isLockedRecord: meta.read_only, or a Worker's id");
  ok(isLockedError("This DNS record is read-only") && isLockedError("Record is managed by Workers") && !isLockedError("exists") && !isLockedError(""), "isLockedError");
  ok(cleanCfMessage("a\n<b>b</b>\u0000c") === "a b c" && cleanCfMessage("x".repeat(500)).length === 160 && cleanCfMessage(undefined) === "", "cleanCfMessage: one line, no markup, short");

  const reconnect = async () => {
    await call("DELETE", "/api/company/c1/domains/site/production");
    sqlite.exec(`DELETE FROM domain_history`);
    return call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });
  };

  console.log("\n# A Worker's custom domain on www and on the bare domain (read-only records)");
  await reconnect();
  ok(!!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com'`).get(), "connect set up the bare domain with www");
  cfRecords = [
    { id: "wk1", type: "AAAA", name: "www.example.com", content: "100::", proxied: true, meta: { read_only: true, origin_worker_id: "w123" } },
    { id: "wk2", type: "AAAA", name: "example.com", content: "100::", proxied: true, meta: { read_only: true, origin_worker_id: "w123" } },
    { id: "mx9", type: "MX", name: "example.com", content: "mx.mail.example" },
  ];
  const dnsWrites = () => log.filter((l) => (l.method === "DELETE" || l.method === "POST" || l.method === "PATCH") && l.url.includes("/dns_records")).length;
  const writesBefore = dnsWrites();
  rs = await replaceState();
  ok(rs.code === "worker_domain" && !!rs.state, "both attached to a Worker: worker_domain (not the generic refusal), with a Try again state");
  ok(dnsWrites() === writesBefore && cfRecords.length === 3, "nothing deleted or created: the Worker's records stay");
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rs.state!));
  ok(pend.data.purpose === "retry" && pend.data.result === "worker_domain" && pend.data.locked.includes("www.example.com") && pend.data.locked.includes("example.com"), "pending names both hostnames");
  tokens = tokensBefore();
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  ok(r.data.result === "worker_domain" && !!r.data.state && r.data.state !== rs.state && dnsWrites() === writesBefore, "Try again while still attached: same answer, still nothing touched");
  // The founder removes www from the Worker; the bare domain stays there
  cfRecords = cfRecords.filter((x) => x.id !== "wk1");
  r = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  ok(r.data.result === "worker_bare" && !!r.data.state && (r.data.locked || []).includes("example.com"), "www free now: www done, the bare domain still attached (worker_bare)");
  ok(cfRecords.some((x) => x.name === "www.example.com" && x.content === "fallback.openpolsia.com") && cfRecords.some((x) => x.id === "wk2"), "our www record made; the bare domain's Worker record untouched");
  ok(!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com' AND cf_id IS NOT NULL`).get() && !!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com'`).get(), "the bare domain isn't connected at Cloudflare while a Worker has it (still wanted: Try again)");
  ok(((await getAppDomain(DB, "c1", "site")) as any)?.verified_at, "www proven by the zone");
  cfRecords = cfRecords.filter((x) => x.id !== "wk2");
  r = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  ok(r.data.result === "done" && !r.data.state, "bare domain removed from the Worker too: Try again finishes it");
  ok(cfRecords.filter((x) => x.content === "fallback.openpolsia.com").length === 2 && cfRecords.some((x) => x.id === "mx9"), "both records ours, MX kept");
  ok(!!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com' AND verified_at IS NOT NULL AND cf_id IS NOT NULL`).get(), "bare domain proven and its Cloudflare hostname made");
  ok(tokensBefore() === tokens && !sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "no new sign-in needed; no state rows left");

  console.log("\n# Names on a Worker: the guided step (we never change a Worker)");
  const workersCalls = () => log.filter((l) => l.url.includes("/workers/"));
  const revokeCount = () => log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/revoke").length;
  const wkRec = (id: string, name: string, service = "my-site") => ({ id, type: "AAAA", name, content: "100::", proxied: true, meta: { read_only: true, origin_worker_id: "w-" + service } });
  /** Lets the next /check look at Cloudflare (it looks at most once per state every 2 s) */
  const unthrottle = () => sqlite.exec(`UPDATE domain_oauth_state SET data = json_remove(data, '$.checkedAt') WHERE purpose = 'retry'`);
  const check = (state: string, throttled = false) => {
    if (!throttled) unthrottle();
    return call("GET", "/api/domains/cloudflare/check?state=" + encodeURIComponent(state));
  };
  const findSignIn = async (keep?: string, back = "code=good-code") => {
    const res = await call("GET", `/api/domains/cloudflare/start?company=c1&app=site&env=production&find=1${keep ? "&keep=" + keep : ""}`);
    const authUrl = new URL(res.headers.get("location")!);
    const cb = await call("GET", `/api/domains/cloudflare/callback?${back}&state=${authUrl.searchParams.get("state")}`);
    const u = new URL(cb.headers.get("location")!);
    return { scope: authUrl.searchParams.get("scope"), code: u.searchParams.get("domain_cf"), state: u.searchParams.get("state") };
  };
  const panelFor = (notice: unknown) => win.renderDomainPanel({ id: "dpw", company: "c1", app: "site", env: "production", status: stNow, eligible: true, cf: true, copy: {}, seq: 0, notice });
  await reconnect();
  cfRecords = [wkRec("wk1", "www.example.com"), wkRec("wk2", "example.com"), wkRec("wk3", "blog.example.com", "my-blog"), { id: "mx9", type: "MX", name: "example.com", content: "mx.mail.example" }];
  workerDomains = [
    { id: "dom-www", hostname: "www.example.com", service: "my-site", environment: "production", zone_id: "zone1", zone_name: "example.com" },
    { id: "dom-apex", hostname: "example.com", service: "my-site", environment: "production", zone_id: "zone1", zone_name: "example.com" },
    // Not this setup's names (another hostname; the same name in another zone)
    { id: "dom-blog", hostname: "blog.example.com", service: "my-blog", zone_id: "zone1", zone_name: "example.com" },
    { id: "dom-elsewhere", hostname: "www.example.com", service: "elsewhere", zone_id: "zone9", zone_name: "example.com" },
  ];
  tokens = tokensBefore();
  rs = await replaceState();
  ok(rs.code === "worker_domain" && !!rs.state && workersCalls().length === 0, "first sign-in: names locked, the Workers API not called (no scope for it)");
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rs.state!));
  ok(
    pend.data.help?.canFind === true && pend.data.help?.watch === true && pend.data.help?.workers?.length === 0 && pend.data.help?.workersUrl === `https://dash.cloudflare.com/${ACCT}/workers-and-pages`,
    "pending: no Worker named yet, Find the Worker offered, a link to Workers & Pages in their account, watchable"
  );
  const stNow = (await call("GET", "/api/company/c1/domains/site/production/status")).data.domain;
  const generic = panelFor({ code: "worker_domain", state: rs.state, locked: pend.data.locked, help: pend.data.help });
  ok(
    generic.includes("www.example.com and example.com are attached to a Worker in your Cloudflare account.") &&
      generic.includes(`href="https://dash.cloudflare.com/${ACCT}/workers-and-pages"`) &&
      generic.includes("click the ... menu, then Remove") &&
      generic.includes("your Worker stops serving www.example.com and example.com. They show your OpenPolsia site a few minutes later, once we've added our records. Keep this page open.") &&
      generic.includes('data-dp="cf-find"') &&
      generic.includes('data-dp="cf-again"') &&
      generic.includes("we add our records by ourselves"),
    "panel without the Worker's name: the names, Workers & Pages, the steps, the warning, Find the Worker"
  );

  // The page's watch: read only, the state is not used up
  let c = await check(rs.state!);
  ok(c.data.watch === true && JSON.stringify(c.data.attached) === '["www.example.com","example.com"]' && c.data.free.length === 0, "check: both still attached");
  ok(!!sqlite.prepare(`SELECT 1 FROM domain_oauth_state WHERE purpose = 'retry'`).get(), "check doesn't use up the Try again state");
  sessionUser = { id: "u2", email: "other@example.org" };
  c = await check(rs.state!);
  sessionUser = { id: "u1", email: "founder@example.org" };
  ok(c.data.expired === true && c.data.attached.length === 0, "another user can't check the founder's state");
  const lastCheck = log.filter((l) => l.url.includes("dns_records?name=")).slice(-2);
  ok(lastCheck.every((l) => l.method === "GET" && l.url.includes("/zones/zone1/") && /name=(www\.)?example\.com&/.test(l.url)), "check reads only this setup's names in the proven zone");
  // The founder removes www in Cloudflare (Cloudflare deletes the Worker's record)
  cfRecords = cfRecords.filter((x) => x.id !== "wk1");
  c = await check(rs.state!);
  ok(JSON.stringify(c.data.free) === '["www.example.com"]' && JSON.stringify(c.data.attached) === '["example.com"]', "check: www is free, the bare domain still attached");
  const looks = () => log.filter((l) => l.url.includes("dns_records?name=")).length;
  const looks0 = looks();
  c = await check(rs.state!, true);
  ok(c.data.error === "too_soon" && c.data.free.length === 0 && c.data.watch === true && looks() === looks0, "a second check within 2 s: too soon, Cloudflare isn't asked (and nothing is free)");
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  ok(r.data.result === "worker_bare" && !!r.data.state && JSON.stringify(r.data.locked) === '["example.com"]' && r.data.help?.watch === true, "the page goes on (Try again, same token): www done, the bare domain still on the Worker");
  ok(cfRecords.some((x) => x.name === "www.example.com" && x.content === "fallback.openpolsia.com") && cfRecords.some((x) => x.id === "wk2"), "our www record made; the bare domain's Worker record untouched");
  const bareStep = panelFor({ code: "worker_bare", state: r.data.state, locked: r.data.locked, help: r.data.help });
  ok(bareStep.includes("Done for www.example.com.") && bareStep.includes("example.com is attached to a Worker") && bareStep.includes("your Worker stops serving example.com. It shows your OpenPolsia site a few minutes later"), "panel: www done, the bare domain's step");
  cfRecords = cfRecords.filter((x) => x.id !== "wk2");
  c = await check(r.data.state);
  ok(JSON.stringify(c.data.free) === '["example.com"]', "check: the bare domain is free too");
  r = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  ok(r.data.result === "done" && !r.data.state, "and the page finishes it: done");
  ok(cfRecords.filter((x) => x.content === "fallback.openpolsia.com").length === 2 && cfRecords.some((x) => x.id === "mx9") && cfRecords.some((x) => x.id === "wk3"), "both records ours; MX and the other Worker's name kept");
  ok(tokensBefore() === tokens + 1 && !sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "one sign-in in all; no state rows left");
  ok(workersCalls().length === 0, "the Workers API was never called");

  console.log("\n# Find the Worker (optional, read only)");
  await reconnect();
  cfRecords = [wkRec("wk1", "www.example.com"), wkRec("wk2", "example.com"), wkRec("wk3", "blog.example.com", "my-blog")];
  rs = await replaceState();
  let rev0 = revokeCount();
  // Cancelled on Cloudflare's consent screen: the guided step comes back
  let fw = await findSignIn(rs.state!, "error=access_denied");
  ok(fw.code === "worker_domain" && fw.state === rs.state && revokeCount() === rev0, "Find the Worker cancelled at Cloudflare: back to the same guided step, its token still waiting");
  ok((await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rs.state!))).data.result === "worker_domain", "and its state still answers");
  const startFind = await call("GET", `/api/domains/cloudflare/start?company=c1&app=site&env=production&find=1&keep=${rs.state}`);
  const authRow = sqlite.prepare(`SELECT data FROM domain_oauth_state WHERE purpose = 'authorize'`).get() as any;
  ok(authRow && String(authRow.data).includes('"keep"') && !String(authRow.data).includes(rs.state!), "the waiting state goes along sealed, not as sent");
  sqlite.exec(`DELETE FROM domain_oauth_state WHERE purpose = 'authorize'`);
  ok(startFind.status === 302, "(start redirected)");
  fw = await findSignIn("x".repeat(43), "error=access_denied");
  ok(fw.code === "denied" && !fw.state, "a state that isn't waiting (unknown) isn't brought back: denied");
  fw = await findSignIn(rs.state!);
  ok(fw.scope === "zone.read dns.write workers-scripts.metadata_read", "Find the Worker: the new sign-in adds only the read-only Workers scope (" + fw.scope + ")");
  ok(revokeCount() >= rev0 + 1 && (await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rs.state!))).status === 404, "once it works, the token that waited is revoked and its state gone");
  ok(fw.code === "worker_domain" && !!fw.state, "after it: still the guided step (nothing changed)");
  ok(workersCalls().length === 2 && workersCalls().every((l) => l.method === "GET" && new RegExp(`/accounts/${ACCT}/workers/domains\\?hostname=(www\\.)?example\\.com&zone_id=zone1$`).test(l.url)), "only GETs, only this setup's names in this zone");
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(fw.state!));
  const myUrl = `https://dash.cloudflare.com/${ACCT}/workers/services/view/my-site/production/settings#domains`;
  ok(
    JSON.stringify(pend.data.help?.workers) === JSON.stringify([{ service: "my-site", hostnames: ["www.example.com", "example.com"], url: myUrl }]) && pend.data.help?.canFind === false,
    "pending names the Worker, exactly the two names (not blog, not the other zone), with a link to its domains; Find isn't offered again"
  );
  const named = panelFor({ code: "worker_domain", state: fw.state, locked: pend.data.locked, help: pend.data.help });
  ok(
    named.includes("www.example.com and example.com are attached to your Worker <b>my-site</b>.") && named.includes(`href="${myUrl}"`) && !named.includes("cf-find") && named.includes("click the ... menu, then Remove"),
    "panel names the Worker and links straight to it"
  );
  ok(workerDomains.length === 4, "Worker domains untouched");
  cfRecords = cfRecords.filter((x) => x.id !== "wk1" && x.id !== "wk2");
  r = await call("POST", "/api/domains/cloudflare/retry", { state: fw.state });
  ok(r.data.result === "done" && workersCalls().every((l) => l.method === "GET"), "once removed: done, and no write to any Workers endpoint");

  console.log("\n# Find the Worker: two Workers, a declined scope, a refused list, a zone that isn't proof");
  await reconnect();
  cfRecords = [wkRec("wk1", "www.example.com"), wkRec("wk2", "example.com", "other-site")];
  workerDomains = [
    { id: "dom-www", hostname: "www.example.com", service: "my-site", zone_id: "zone1" },
    { id: "dom-apex", hostname: "example.com", service: "other-site", zone_id: "zone1" },
    // A name we would never put in a link
    { id: "dom-evil", hostname: "www.example.com", service: '"><script>alert(1)</script>', zone_id: "zone1" },
  ];
  fw = await findSignIn();
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(fw.state!));
  ok(JSON.stringify((pend.data.help?.workers || []).map((w: any) => [w.service, w.hostnames])) === '[["my-site",["www.example.com"]],["other-site",["example.com"]]]', "two Workers: each with its own names (an odd Worker name is left out)");
  const two = panelFor({ code: "worker_domain", state: fw.state, locked: pend.data.locked, help: pend.data.help });
  ok(two.includes("www.example.com is attached to your Worker <b>my-site</b>. example.com is attached to your Worker <b>other-site</b>.") && !two.includes("<script>alert"), "panel: one sentence per Worker");
  grantedScope = "zone.read dns.write";
  let gets0 = workersCalls().length;
  fw = await findSignIn(fw.state!);
  grantedScope = undefined;
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(fw.state!));
  ok(fw.code === "worker_domain" && workersCalls().length === gets0 && pend.data.help?.workers?.length === 0 && pend.data.help?.canFind === false, "scope declined at Cloudflare: the Workers API isn't called; the general link, Find not offered again");
  workersForbidden = true;
  gets0 = workersCalls().length;
  fw = await findSignIn(fw.state!);
  workersForbidden = false;
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(fw.state || ""));
  ok(fw.code === "worker_domain" && workersCalls().length === gets0 + 1 && pend.data.help?.workers?.length === 0 && pend.data.help?.watch === true, "scope not said and the list refused (403): still the guided step (not a failure)");
  cfZones = [{ id: "zone1", name: "example.com", status: "pending", name_servers: ["kate.ns.cloudflare.com", "rob.ns.cloudflare.com"], account: { id: ACCT } }];
  gets0 = workersCalls().length;
  fw = await findSignIn(fw.state!);
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: liveNs, account: { id: ACCT } }];
  ok(fw.code === "zone_not_active" && workersCalls().length === gets0, "zone not proven: the Worker domains aren't even listed");
  ok(workersCalls().every((l) => l.method === "GET") && workerDomains.length === 3, "never a write to the Workers API");

  console.log("\n# The watch: expiry, rights, and what can't be watched");
  sqlite.exec(`DELETE FROM domain_oauth_state`);
  await reconnect();
  cfRecords = [wkRec("wk1", "www.example.com")];
  rs = await replaceState();
  sqlite.exec(`UPDATE "company" SET active = 0 WHERE id = 'c1'`);
  c = await check(rs.state!);
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id = 'c1'`);
  ok(c.data.expired === true, "inactive company: check says expired (the page stops)");
  tokenExpired = true;
  c = await check(rs.state!);
  tokenExpired = false;
  ok(c.data.expired === true, "token no longer works (401): expired");
  sqlite.exec(`UPDATE domain_oauth_state SET expires_at = '${ago(1000)}'`);
  c = await check(rs.state!);
  ok(c.data.expired === true && !!sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "after the 10 minutes: expired (the row stays for the cron)");
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  ok(r.data.result === "expired", "and Try again then needs a new sign-in");
  const stale = panelFor({ code: "worker_domain", state: rs.state, locked: ["www.example.com"], help: { workers: [], workersUrl: "javascript:alert(1)", canFind: false, watch: false } });
  ok(!stale.includes("javascript:") && stale.includes("Workers &amp; Pages in Cloudflare") && stale.includes("click Try again"), "a link that isn't Cloudflare's dashboard isn't made; without a watch: Try again by hand");
  sqlite.exec(`DELETE FROM domain_oauth_state`);

  console.log("\n# The page watches by itself, then adds our records (browser script, fake timers)");
  /** The domain page's script in a stub browser, back from Connect with this state */
  const openPage = (state: string, code = "worker_domain") => {
    let onClick: ((ev: unknown) => void) | null = null;
    const pg: any = {
      timers: [] as ({ fn: () => void; ms: number } | null)[],
      calls: [] as string[],
      hidden: false,
      listeners: {} as Record<string, () => void>,
      /** Hold the page's POST /retry until this resolves */
      hold: null as Promise<void> | null,
      /** Canned answers by "METHOD /path" (the server isn't asked) */
      fake: {} as Record<string, unknown>,
      loc: { search: `?app=site&env=production&domain_cf=${code}&state=${state}`, pathname: "/dashboard/c1/domain", hash: "" } as any,
    };
    pg.el = {
      attrs: { "data-company": "c1", "data-app": "site", "data-env": "production", "data-eligible": "1", "data-inactive": "0", "data-cf": "1", "data-status": "null" } as Record<string, string>,
      getAttribute(k: string) {
        return k in this.attrs ? this.attrs[k] : null;
      },
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        if (type === "click") onClick = fn;
      },
      contains: () => true,
      querySelector: () => null,
      innerHTML: "",
    };
    const doc = {
      readyState: "complete",
      querySelectorAll: () => [pg.el],
      body: { contains: () => true },
      get hidden() {
        return pg.hidden;
      },
      addEventListener(type: string, fn: () => void) {
        pg.listeners[type] = fn;
      },
    };
    const pageFetch = async (u: string, init: any = {}) => {
      const key = (init.method || "GET") + " " + u.split("?")[0];
      pg.calls.push(key);
      if (key in pg.fake) return { json: async () => pg.fake[key] };
      if (key === "POST /api/domains/cloudflare/retry" && pg.hold) await pg.hold;
      // The fake timers run checks back to back: lift the server's 2 s limit
      if (key === "GET /api/domains/cloudflare/check") unthrottle();
      const res = await call(init.method || "GET", u, init.body ? JSON.parse(init.body) : undefined);
      // The server has answered; the answer reaches the page only after this
      if (key === "GET /api/domains/cloudflare/check" && pg.holdCheck) await pg.holdCheck;
      return { json: async () => res.data };
    };
    new Function("window", "document", "location", "history", "navigator", "MutationObserver", "fetch", "setTimeout", "clearTimeout", DOMAIN_PANEL_SCRIPT)(
      {},
      doc,
      pg.loc,
      { replaceState() {} },
      {},
      undefined,
      pageFetch,
      (fn: () => void, ms: number) => pg.timers.push({ fn, ms }),
      (id: number) => {
        if (id) pg.timers[id - 1] = null;
      }
    );
    pg.click = (what: string) => onClick!({ target: { closest: () => ({ getAttribute: (k: string) => (k === "data-dp" ? what : null) }) } });
    /** Take the watch's next timer (the status poll waits 30 s or more) */
    pg.watchTimer = () => {
      const i = pg.timers.findIndex((t: any) => t && t.ms <= 15000);
      const t = i >= 0 ? pg.timers[i] : null;
      if (i >= 0) pg.timers[i] = null;
      return t;
    };
    pg.hasWatchTimer = (ms?: number) => pg.timers.some((t: any) => t && t.ms <= 15000 && (ms === undefined || t.ms === ms));
    pg.count = (key: string) => pg.calls.filter((x: string) => x === key).length;
    return pg;
  };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 400 && !cond(); i++) await new Promise((res) => setTimeout(res, 25));
    return cond();
  };
  /** A fresh guided step: www on a Worker (no bare domain) */
  const freshStep = async () => {
    await reconnect();
    await call("DELETE", "/api/company/c1/domains/site/production/bare");
    cfRecords = [wkRec("wk1", "www.example.com")];
    return (await replaceState()).state!;
  };
  const CHECK = "GET /api/domains/cloudflare/check";
  const RETRY = "POST /api/domains/cloudflare/retry";

  let pg = openPage(await freshStep());
  ok(await until(() => pg.el.innerHTML.includes("attached to a Worker") && pg.hasWatchTimer(3000)), "the step shows and a check is due in 3 s");
  pg.watchTimer().fn();
  ok(await until(() => pg.hasWatchTimer(4500)) && pg.count(CHECK) === 1, "still attached: the next check waits longer (4.5 s)");
  ok(pg.el.innerHTML.includes("Checking every few seconds (last check"), "the page says it is checking");
  cfRecords = [];
  tokens = tokensBefore();
  pg.watchTimer().fn();
  ok(await until(() => pg.el.innerHTML.includes("Done: the records are in Cloudflare")), "removed in Cloudflare: the page goes on by itself and says done");
  ok(pg.count(RETRY) === 1 && tokensBefore() === tokens, "one Try again with the waiting token, no new sign-in");
  ok(cfRecords.some((x) => x.name === "www.example.com" && x.content === "fallback.openpolsia.com"), "our record is there");
  ok(!pg.hasWatchTimer(), "and the watch stopped");

  console.log("\n# The watch: a hidden tab, and back on it");
  pg = openPage(await freshStep());
  await until(() => pg.hasWatchTimer(3000));
  pg.hidden = true;
  pg.watchTimer().fn();
  ok(pg.count(CHECK) === 0 && pg.hasWatchTimer(3000), "hidden tab: no check, the next one is scheduled");
  pg.hidden = false;
  pg.listeners.visibilitychange();
  ok(pg.hasWatchTimer(0) && !pg.hasWatchTimer(3000), "back on the tab: a check right away (not after the wait)");
  pg.watchTimer().fn();
  ok(await until(() => pg.count(CHECK) === 1), "and it runs");

  console.log("\n# The watch: a click while a check is out never sends a second Try again");
  pg = openPage(await freshStep());
  await until(() => pg.hasWatchTimer(3000));
  cfRecords = [];
  let releaseCheck!: () => void;
  pg.holdCheck = new Promise<void>((res) => (releaseCheck = res));
  const checked = log.filter((l) => l.url.includes("dns_records?name=")).length;
  pg.watchTimer().fn(); // the check goes out: the server sees www free
  ok(await until(() => log.filter((l) => l.url.includes("dns_records?name=")).length > checked), "(the server has looked)");
  let releaseRetry!: () => void;
  pg.hold = new Promise<void>((res) => (releaseRetry = res));
  pg.click("cf-again"); // the founder clicks Check now before the answer reaches the page
  ok(pg.count(RETRY) === 1, "(the founder's Try again is out)");
  releaseCheck(); // the check's answer ("free") arrives while it is out
  await new Promise((res) => setTimeout(res, 300));
  ok(pg.count(RETRY) === 1, "the check's answer doesn't send a second Try again with the same state");
  releaseRetry();
  ok(await until(() => pg.el.innerHTML.includes("Done: the records are in Cloudflare")), "the founder's Try again: done");
  await new Promise((res) => setTimeout(res, 300));
  ok(pg.count(CHECK) === 1 && pg.count(RETRY) === 1 && !pg.loc.href && pg.el.innerHTML.includes("Done: the records are in Cloudflare"), "one Try again in all, no new sign-in, still done");

  pg = openPage(await freshStep());
  await until(() => pg.hasWatchTimer(3000));
  cfRecords = [];
  let release!: () => void;
  pg.hold = new Promise<void>((res) => (release = res));
  pg.watchTimer().fn();
  ok(await until(() => pg.count(RETRY) === 1 && pg.el.innerHTML.includes("Removed. Adding our records")), "the check found it free: the page's Try again is out");
  pg.click("cf-again");
  pg.click("cf-find");
  ok(pg.count(RETRY) === 1 && !pg.loc.href, "clicks while it runs do nothing (no second Try again, no new sign-in)");
  release();
  ok(await until(() => pg.el.innerHTML.includes("Done: the records are in Cloudflare")) && pg.count(RETRY) === 1, "then done, with one Try again");

  console.log("\n# The watch: the 10 minutes are up (expired), and the page's own cap");
  pg = openPage(await freshStep());
  await until(() => pg.hasWatchTimer(3000));
  sqlite.exec(`UPDATE domain_oauth_state SET expires_at = '${ago(1000)}' WHERE purpose = 'retry'`);
  pg.watchTimer().fn();
  ok(await until(() => pg.el.innerHTML.includes("Your Cloudflare sign-in has run out of time")) && !pg.hasWatchTimer(), "expired: the page says so and stops checking");
  ok(pg.el.innerHTML.includes(">Try again</button>"), "with Try again");
  pg.click("cf-again");
  ok(await until(() => String(pg.loc.href || "").startsWith("/api/domains/cloudflare/start?company=c1&app=site&env=production")), "Try again then starts a new sign-in");
  sqlite.exec(`DELETE FROM domain_oauth_state`);

  pg = openPage(await freshStep());
  await until(() => pg.hasWatchTimer(3000));
  pg.fake[CHECK] = { attached: ["www.example.com"], free: [], watch: true };
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60000 + 1000;
  try {
    pg.watchTimer().fn();
    ok(await until(() => pg.el.innerHTML.includes("We stopped checking.")), "after 10 minutes of checking: the page stops and says so");
  } finally {
    Date.now = realNow;
  }
  ok(!pg.hasWatchTimer() && pg.el.innerHTML.includes(">Try again</button>"), "no more checks; Try again by hand");

  console.log("\n# The watch: the page's Try again fails");
  pg = openPage(await freshStep());
  await until(() => pg.hasWatchTimer(3000));
  cfRecords = [];
  pg.fake[RETRY] = { error: "Unauthorized" };
  pg.watchTimer().fn();
  ok(await until(() => pg.el.innerHTML.includes("Unauthorized")), "the error shows");
  ok(!pg.el.innerHTML.includes("Removed. Adding our records") && pg.el.innerHTML.includes(">Try again</button>") && !pg.hasWatchTimer(), "without 'Adding our records', with Try again, and the watch stopped");
  sqlite.exec(`DELETE FROM domain_oauth_state`);
  workerDomains = [];
  cfRecords = [];

  console.log("\n# Read-only, said only in Cloudflare's refusal (no meta on the record)");
  await reconnect();
  cfRecords = [{ id: "ro1", type: "A", name: "www.example.com", content: "192.0.2.40" }];
  refuseDelete.add("ro1");
  rs = await replaceState();
  ok(rs.code === "replace", "looks like an ordinary record: asks first");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: rs.state, replace: true });
  ok(r.data.result === "worker_domain" && !!r.data.state && cfRecords.some((x) => x.id === "ro1"), "the DELETE is refused as read-only: worker_domain, the record still there");
  ok(r.data.help?.watch === false && (await check(r.data.state)).data.watch === false, "a name refused as read-only without a Worker's mark isn't watched (Try again by hand, no loop)");
  refuseDelete.clear();
  r = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  ok(r.data.result === "replace", "Try again after removing it from the Worker: asks again");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: r.data.state, replace: true });
  ok(r.data.result === "done" && !cfRecords.some((x) => x.id === "ro1"), "then done");

  console.log("\n# Cloudflare's own words when it refuses");
  await reconnect();
  cfRecords = [];
  failCreateWith.set("www.example.com", "Record quota exceeded <b>for this zone</b>\n(please upgrade)");
  rs = await replaceState();
  ok(rs.code === "records_failed" && !!rs.state, "refused: records_failed with a Try again state");
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rs.state!));
  ok(pend.data.error === "Record quota exceeded for this zone (please upgrade)", "Cloudflare's message, cleaned: " + pend.data.error);
  failCreateWith.clear();
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  ok(r.data.result === "done", "Try again: done");
  await reconnect();
  cfRecords = [];
  failListWith = "Internal error, please retry";
  rs = await replaceState();
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rs.state || ""));
  ok(rs.code === "failed" && pend.data.error === "Internal error, please retry", "reading the records failed: Cloudflare's words, with Try again");
  failListWith = "";
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  ok(r.data.result === "done" && !sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "Try again: done, nothing left waiting");

  console.log("\n# Only the bare domain refused: www still finished");
  await reconnect();
  cfRecords = [];
  failCreateWith.set("example.com", "DNS record quota exceeded");
  rs = await replaceState();
  ok(rs.code === "bare_failed" && !!rs.state, "bare_failed (not records_failed), with Try again");
  ok(cfRecords.some((x) => x.name === "www.example.com" && x.content === "fallback.openpolsia.com"), "www's record made");
  let wwwRow: any = await getAppDomain(DB, "c1", "site");
  ok(wwwRow?.verified_at && wwwRow?.setup_method === "cloudflare" && wwwRow?.cf_id, "www marked proven and its Cloudflare hostname made (finish ran)");
  pend = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rs.state!));
  ok(pend.data.result === "bare_failed" && pend.data.error === "DNS record quota exceeded", "pending: Cloudflare's words about the bare domain");
  failCreateWith.clear();
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  ok(r.data.result === "done", "Try again: done for both");

  console.log("\n# Connect with Cloudflare leaves a bare domain alone that isn't ours");
  await reconnect();
  await call("DELETE", "/api/company/c1/domains/site/production/bare");
  cfRecords = [{ id: "apexsite", type: "A", name: "example.com", content: "192.0.2.50" }];
  const apexLooks = () => log.filter((l) => l.method === "GET" && l.url.includes("dns_records?name=example.com")).length;
  const looksBefore = apexLooks();
  rs = await replaceState();
  ok(rs.code === "done" && cfRecords.some((x) => x.id === "apexsite") && apexLooks() === looksBefore, "stopped bare domain: only www is planned and made; its A record isn't even looked at");
  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(!r.data.domain?.guide?.table?.some((x: any) => x.fqdn === "example.com"), "and the steps don't tell the founder to delete it");

  console.log("\n# Try again with an expired token: sign in again");
  await reconnect();
  cfRecords = [];
  failCreateWith.set("www.example.com", "temporary");
  rs = await replaceState();
  failCreateWith.clear();
  tokenExpired = true;
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  tokenExpired = false;
  ok(r.data.result === "expired" && !r.data.state, "Cloudflare says 401: expired (the page starts a new sign-in), not zone_not_found");

  console.log("\n# Try again only while still allowed (as start)");
  await reconnect();
  cfRecords = [];
  failCreateWith.set("www.example.com", "temporary");
  rs = await replaceState();
  failCreateWith.clear();
  const revokes = () => log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/revoke").length;
  let rev = revokes();
  sqlite.exec(`UPDATE "company" SET active = 0 WHERE id = 'c1'`);
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id = 'c1'`);
  ok(r.data.result === "expired" && revokes() === rev + 1 && !sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "inactive company: refused, token revoked, state gone");

  console.log("\n# An expired question isn't taken: the cron revokes its token");
  cfRecords = [];
  failCreateWith.set("www.example.com", "temporary");
  rs = await replaceState();
  failCreateWith.clear();
  sqlite.exec(`UPDATE domain_oauth_state SET expires_at = '${ago(1000)}'`);
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  ok(r.data.result === "expired" && !!sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "expired Try again: refused, the row stays for the cron");
  rev = revokes();
  await cleanupOAuthStates(env);
  ok(revokes() === rev + 1 && !sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "the cron revokes its token and deletes it");

  console.log("\n# Bare domains that never get their record");
  await reconnect();
  ok(!!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com' AND cf_id IS NULL`).get(), "added with www, nothing at Cloudflare yet");
  sqlite.exec(`UPDATE domain_alias SET updated_at = '${ago(DAY)}'`);
  const beforeCron = (sqlite.prepare(`SELECT updated_at FROM domain_alias`).get() as any).updated_at;
  await checkPendingDomains(env);
  ok((sqlite.prepare(`SELECT updated_at FROM domain_alias`).get() as any)?.updated_at > beforeCron, "the cron's check moves it back in the queue");
  sqlite.exec(`UPDATE "company" SET active = 0 WHERE id = 'c1'`);
  const parked = ago(DAY);
  sqlite.exec(`UPDATE domain_alias SET updated_at = '${parked}'`);
  await checkPendingDomains(env);
  ok((sqlite.prepare(`SELECT updated_at FROM domain_alias`).get() as any)?.updated_at === parked, "an inactive company's bare domain isn't checked by the cron");
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id = 'c1'`);
  sqlite.exec(`UPDATE domain_alias SET created_at = '${ago(8 * DAY)}'`);
  await checkPendingDomains(env);
  ok(!sqlite.prepare(`SELECT 1 FROM domain_alias`).get(), "not live 7 days after it was added: released (the page offers Use it too)");
  ok(isLockedError("Record is managed by Workers") && !isLockedError("This zone is managed by your account administrator"), "isLockedError: a Worker, not just any 'managed by'");

  console.log("\n# Short steps for every provider");
  for (const k of Object.keys(PROVIDERS) as ProviderKey[]) {
    const p = PROVIDERS[k];
    const g = buildGuide({ hostname: "www.example.com", zone: "example.com", provider: k });
    const withRecord = p.apex === "flatten" || p.apex === "alias";
    const bareInTable = g.table.some((x) => x.fqdn === "example.com");
    const stepsOk = g.steps.length >= 3 && g.steps.length <= 4 && g.steps[TABLE_STEP].startsWith("Add ");
    const bareOk = withRecord ? bareInTable && !g.bareNote && g.steps.length === 3 : p.apex === "forward" ? !bareInTable && g.steps.length === 4 && !g.bareNote : !bareInTable && !!g.bareNote && g.steps.length === 3;
    ok(stepsOk && bareOk && g.proxy === (k === "cloudflare"), `${k}: ${g.steps.length} steps, bare domain ${withRecord ? "in the table" : p.apex === "forward" ? "as a forwarding step" : "in one line"}`);
  }
  const sub = buildGuide({ hostname: "shop.example.com", zone: "example.com", provider: "namecheap" });
  ok(sub.apex === null && sub.table.length === 1 && sub.bareNote === null && sub.steps.length === 3, "a subdomain: no bare domain at all, nothing to say about it");
  const prev = buildGuide({ hostname: "www.example.com", zone: "example.com", provider: "cloudflare", bare: false });
  ok(prev.apex === null && prev.table.length === 1, "a preview address never has a bare domain");
  const txt = guideText(buildGuide({ hostname: "www.example.com", zone: "example.com", provider: "cloudflare" }));
  ok(txt.includes("3. Add these records") && txt.includes("Name: @") && txt.includes("Proxy status: DNS only") && !txt.includes("Good to know"), "the steps as text: short, with the table");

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


  console.log("\n# the openpolsia.com address of an app with an active own domain");
  sqlite.exec(`DELETE FROM custom_domain WHERE company_id = 'c2'`);
  const ownRow = (hostname: string, appEnv: string, status: string) =>
    sqlite
      .prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES (?, 'c2', 'site', ?, 'tok', ?, ?, ?, ?, ?, ?)`)
      .run(hostname, appEnv, now(), "cf-" + hostname, status, status === "active" ? "active" : "pending_validation", now(), now());
  ownRow("www.otherco.example", "production", "pending");
  const liveHost = parseAppHost("site--otherco.openpolsia.com")!;
  let t = await resolveAppHost(new Request("https://site--otherco.openpolsia.com/menu?x=1"), env, liveHost);
  ok(t instanceof Response && t.headers.get("location") === "https://otherco.openpolsia.com/menu?x=1", "pending: site--<slug> goes to the subdomain as before");
  ok(Object.keys(await activeOwnDomains(env.DB, "c2")).length === 0, "pending: no active own domain");
  sqlite.exec(`UPDATE custom_domain SET status = 'active', ssl_status = 'active' WHERE hostname = 'www.otherco.example'`);
  t = await resolveAppHost(new Request("https://site--otherco.openpolsia.com/menu?x=1"), env, liveHost);
  ok(!(t instanceof Response) && t.ownHost === "www.otherco.example" && t.env === "production", "active: the target says where visitors go (the edge redirects, kept with the host)");
  ownRow("preview.otherco.example", "preview", "active");
  t = await resolveAppHost(new Request("https://site--preview-abcdefgh12--otherco.openpolsia.com/"), env, parseAppHost("site--preview-abcdefgh12--otherco.openpolsia.com")!);
  ok(!(t instanceof Response) && t.ownHost === "preview.otherco.example" && t.token === "abcdefgh12", "the secret preview link: the preview domain, after the edge checks the token");
  // The setup itself works on openpolsia.com as before (status, steps, the domain page)
  sessionUser = { id: "u2", email: "other@example.org" };
  const ownStatus = await call("GET", "/api/company/c2/domains/site/production/status");
  ok(ownStatus.status === 200 && ownStatus.data?.domain?.hostname === "www.otherco.example" && ownStatus.data.domain.live === true, "the domain's status route still answers");
  sessionUser = { id: "u1", email: "founder@example.org" };

  console.log("\n# a live domain is read again: a lapsed one stops being the address");
  hostnames.set("cf-www.otherco.example", { hostname: "www.otherco.example", status: "active", ssl: "active" });
  const ownLive = async () => (await activeOwnDomains(env.DB, "c2")).site?.production;
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(7 * 3600_000)}', active_at = '${ago(DAY)}' WHERE hostname = 'www.otherco.example'`);
  ok((await ownLive()) === undefined, "Cloudflare not read for over 6 hours: no longer trusted, the openpolsia.com address serves");
  const reads = () => log.filter((l) => l.method === "GET" && l.url.endsWith("/custom_hostnames/cf-www.otherco.example")).length;
  let readsBefore = reads();
  ok((await recheckLiveDomains(env)) === 0 && reads() === readsBefore + 1, "the cron reads it at Cloudflare: still live");
  ok((await ownLive()) === "www.otherco.example", "read again: the redirect is back");
  readsBefore = reads();
  await recheckLiveDomains(env);
  ok(reads() === readsBefore, "read within the hour: not read again");
  const age = (h: number) => sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(h * 3600_000)}' WHERE hostname = 'www.otherco.example'`);
  const mails = () => log.filter((l) => l.url.startsWith("https://api.resend.com/")).length;
  const lapseRow = () => sqlite.prepare(`SELECT lapsed_at, lapse_emailed_at FROM custom_domain WHERE hostname = 'www.otherco.example'`).get() as any;
  // Cloudflare redeploys it (still served): no email, still the address
  hostnames.get("cf-www.otherco.example")!.status = "active_redeploying";
  age(2);
  let mailsBefore = mails();
  ok((await recheckLiveDomains(env)) === 0 && mails() === mailsBefore && !lapseRow().lapsed_at, "active_redeploying: still served, nothing noted, no email");
  ok((await ownLive()) === "www.otherco.example", "active_redeploying: still the address");
  // The founder deleted the record: Cloudflare says the hostname moved
  hostnames.get("cf-www.otherco.example")!.status = "moved";
  age(2);
  mailsBefore = mails();
  ok((await recheckLiveDomains(env)) === 0 && mails() === mailsBefore && !!lapseRow().lapsed_at, "the first failed check is only noted (no email yet)");
  ok((await ownLive()) === undefined, "no longer the address at once");
  t = await resolveAppHost(new Request("https://site--otherco.openpolsia.com/menu?x=1"), env, liveHost);
  ok(t instanceof Response && t.headers.get("location") === "https://otherco.openpolsia.com/menu?x=1", "the openpolsia.com address serves the website again");
  const card = (await storedDomainSummaries(env.DB, "c2")).find((d) => d.hostname === "www.otherco.example");
  ok(!!card && card.live === false, "the dashboard card agrees: not live");
  // Checked again within the hour after the first failure: still no email
  age(2);
  sqlite.exec(`UPDATE custom_domain SET lapsed_at = '${ago(30 * 60_000)}' WHERE hostname = 'www.otherco.example'`);
  ok((await recheckLiveDomains(env)) === 0 && mails() === mailsBefore, "a second failure within the hour: no email");
  // A second failed check an hour or more later: the founder is told, once
  age(2);
  sqlite.exec(`UPDATE custom_domain SET lapsed_at = '${ago(2 * 3600_000)}' WHERE hostname = 'www.otherco.example'`);
  ok((await recheckLiveDomains(env)) === 1, "the second failed check an hour later emails");
  const lapsedMail = log.filter((l) => l.url.startsWith("https://api.resend.com/")).slice(mailsBefore).map((l) => JSON.parse(l.body));
  ok(lapsedMail.length === 1 && /www\.otherco\.example stopped working/.test(lapsedMail[0].subject) && JSON.stringify(lapsedMail[0].to).includes("other@example.org"), "one email to the founder");
  age(2);
  ok((await recheckLiveDomains(env)) === 0 && mails() === mailsBefore + 1, "never twice");
  // Fixed: the next check finds it served again, no dashboard visit needed
  hostnames.get("cf-www.otherco.example")!.status = "active";
  age(2);
  await recheckLiveDomains(env);
  ok(!lapseRow().lapsed_at && !lapseRow().lapse_emailed_at && (await ownLive()) === "www.otherco.example", "recovers by itself: the address again, the lapse cleared");
  ok((await storedDomainSummaries(env.DB, "c2")).find((d) => d.hostname === "www.otherco.example")?.live === true, "the card says live again");
  sqlite.exec(`DELETE FROM custom_domain WHERE company_id = 'c2'`);

  await ticksAndWildcard();
  await reviewRegressions();
  await claimRace();
  await formerOwner();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
/** The ticks on the domain page, one Connect with Cloudflare for all of
 *  them, "*" and the AI's assignDomain (example.com is on Cloudflare's
 *  nameservers, as the internet sees it). */
async function ticksAndWildcard() {
  const fresh = () => {
    for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state"]) sqlite.exec(`DELETE FROM ${t}`);
    sqlite.exec(`DELETE FROM domain_history`);
    cfRecords = [];
    wildcardDns = false;
    ownRecordNames.clear();
    txtAnswers.clear();
  };
  sqlite.exec(`UPDATE user_billing SET subscription_status = 'active'`);
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id IN ('c1', 'c2')`);
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: (await findZone("example.com")).nameservers, account: { id: ACCT } }];
  tokenExpired = false;
  failListWith = "";
  failCreate.clear();
  failCreateWith.clear();
  refuseDelete.clear();
  workerDomains = [];
  env.ADMIN_EMAILS = "founder@example.org,other@example.org";
  sessionUser = { id: "u1", email: "founder@example.org" };
  const setup = (body: Record<string, unknown>, app = "site") => call("POST", `/api/company/c1/domains/${app}/setup`, body);
  const rows = () => (sqlite.prepare(`SELECT hostname, app_name, env FROM custom_domain WHERE company_id = 'c1' ORDER BY hostname`).all() as any[]).map((r) => `${r.hostname}:${r.app_name}:${r.env}`);
  const aliases = () => (sqlite.prepare(`SELECT hostname FROM domain_alias`).all() as any[]).map((r) => r.hostname);
  const wild = () => sqlite.prepare(`SELECT * FROM domain_wildcard WHERE zone = 'example.com'`).get() as any;
  const mailRow = () => sqlite.prepare(`SELECT * FROM mail_domain WHERE company_id = 'c1'`).get() as any;
  const prodStatus = async () => (await call("GET", "/api/company/c1/domains/site/production/status")).data.domain;

  console.log("\n# ticks: each on its own");
  fresh();
  let r = await setup({ domain: "example.com" });
  ok(r.status === 400 && /Tick/.test(r.data.error), "nothing ticked: refused");
  r = await setup({ domain: "https://www.Example.com/", bare: true, www: true });
  ok(r.status === 200 && r.data.zone === "example.com" && rows().join() === "www.example.com:site:production" && aliases().join() === "example.com", "example.com + www: www is the address, the bare domain comes along");
  fresh();
  await setup({ domain: "example.com", www: true });
  ok(rows().join() === "www.example.com:site:production" && aliases().length === 0, "www only: no bare domain");
  fresh();
  r = await setup({ domain: "example.com", bare: true });
  let st = await prodStatus();
  ok(rows().join() === "example.com:site:production" && aliases().length === 0, "example.com only: the bare domain itself is the address");
  ok(st.guide.table[0].name === "@" && st.guide.table[0].type === "CNAME" && st.guide.table[0].value === "fallback.openpolsia.com", "its record is @ (Cloudflare flattens the CNAME)");
  fresh();
  await setup({ domain: "example.com", preview: true });
  ok(rows().join() === "preview.example.com:site:preview", "preview only: preview.example.com for the preview");
  fresh();
  r = await setup({ domain: "example.com", wildcard: true });
  ok(r.status === 200 && rows().length === 0 && wild()?.company_id === "c1" && wild()?.verified_at && !wild()?.dns_ok_at, "* only: proven (new zone), waiting for its record");
  fresh();
  r = await setup({ domain: "example.com", email: true });
  ok(r.status === 200 && rows().length === 0 && mailRow()?.domain === "example.com" && mailRow()?.status === "pending", "email only: email on example.com is set up");
  r = await call("POST", "/api/company/c1/domains/shop/setup", { domain: "example.com", email: true });
  ok(r.status === 400, "email can't be ticked on another app's page (only the website's)");
  fresh();
  r = await setup({ domain: "example.com", bare: true, www: true, preview: true, email: true, wildcard: true });
  ok(r.status === 200 && r.data.errors.length === 0, "everything ticked at once");
  ok(rows().join() === "preview.example.com:site:preview,www.example.com:site:production" && aliases().join() === "example.com" && !!wild() && !!mailRow(), "www, the bare domain, preview, * and email");
  st = await prodStatus();
  const names = st.guide.table.map((x: any) => x.name).join(",");
  ok(names === "www,@,preview,*", "one table with every record: " + names);
  ok(st.extra?.preview === "preview.example.com" && st.extra?.wildcard === "*.example.com", "the address's status says which others are in its table");
  ok(/"www", "@", "preview" and "\*"/.test(st.guide.steps[1]), "step 2 names them all: " + st.guide.steps[1]);
  const pv = (await call("GET", "/api/company/c1/domains/site/preview/status")).data.domain;
  ok(pv.inMain === true, "the preview panel points to that table");

  console.log("\n# one Connect with Cloudflare for everything ticked");
  sqlite.exec(`UPDATE mail_domain SET records = '${JSON.stringify([{ purpose: "DKIM", type: "TXT", fqdn: "resend._domainkey.example.com", value: "p=MIGfMA0", status: "not_started" }])}' WHERE company_id = 'c1'`);
  let start = await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production");
  let state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${state}`);
  let back = new URL(r.headers.get("location") || "https://x/");
  ok(back.searchParams.get("domain_cf") === "done" && back.searchParams.get("mail_cf") === "done", "one sign-in: done, email records too (" + back.search + ")");
  const ours = cfRecords.filter((x) => x.content === "fallback.openpolsia.com").map((x) => x.name).sort().join(",");
  ok(ours === "*.example.com,example.com,preview.example.com,www.example.com", "CNAMEs for www, @, preview and * : " + ours);
  ok(cfRecords.some((x) => x.type === "TXT" && x.name === "resend._domainkey.example.com"), "and the email record");
  ok(wild()?.dns_ok_at && wild()?.setup_method === "cloudflare", "* is ready");
  const pvRow: any = sqlite.prepare(`SELECT * FROM custom_domain WHERE hostname = 'preview.example.com'`).get();
  ok(pvRow.setup_method === "cloudflare" && pvRow.cf_id, "the preview address is set up with Cloudflare and created at Cloudflare");
  ok(!sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "no token left");

  console.log("\n# a record in the way of *: asked first, as for www");
  fresh();
  await setup({ domain: "example.com", www: true, wildcard: true });
  cfRecords = [{ id: "oldstar", type: "A", name: "*.example.com", content: "192.0.2.9" }];
  start = await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production");
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${new URL(start.headers.get("location")!).searchParams.get("state")}`);
  back = new URL(r.headers.get("location") || "https://x/");
  ok(back.searchParams.get("domain_cf") === "replace" && cfRecords.some((x) => x.id === "oldstar"), "the * A record: asks before replacing, nothing changed yet");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: back.searchParams.get("state"), replace: false });
  ok(r.data.result === "kept" && cfRecords.some((x) => x.id === "oldstar") && cfRecords.some((x) => x.name === "www.example.com") && !wild()?.dns_ok_at && wild()?.verified_at, "Keep: www done, * left alone (still proven)");

  console.log("\n# * only: Connect with Cloudflare starts from *");
  fresh();
  await setup({ domain: "example.com", wildcard: true });
  start = await call("GET", "/api/domains/cloudflare/start?company=c1&app=shop&env=production&zone=example.com");
  ok(start.status === 302 && (start.headers.get("location") || "").startsWith("https://dash.cloudflare.com/oauth2/auth"), "start from * (the app has no address there)");
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${new URL(start.headers.get("location")!).searchParams.get("state")}`);
  back = new URL(r.headers.get("location") || "https://x/");
  ok(back.searchParams.get("domain_cf") === "done" && cfRecords.length === 1 && cfRecords[0].name === "*.example.com" && wild()?.dns_ok_at, "only the * record made: " + back.searchParams.get("domain_cf"));
  r = await call("GET", "/api/domains/cloudflare/start?company=c1&app=shop&env=production&zone=example.org");
  ok((r.headers.get("location") || "").includes("domain_cf=expired"), "start from a * the company doesn't have: refused");

  console.log("\n# * by hand: its status, DNS and the TXT proof");
  fresh();
  await setup({ domain: "example.com", wildcard: true });
  r = await call("GET", "/api/company/c1/wildcard/example.com");
  ok(r.status === 200 && r.data.wildcard.live === false && r.data.wildcard.records.length === 1 && r.data.wildcard.records[0].name === "*" && r.data.wildcard.provider.key === "cloudflare", "not live yet; one record: * CNAME");
  wildcardDns = true;
  r = await call("GET", "/api/company/c1/wildcard/example.com?force=1");
  ok(r.data.wildcard.live === true, "its record reaches us: live");
  sessionUser = { id: "u2", email: "other@example.org" };
  r = await call("GET", "/api/company/c1/wildcard/example.com");
  ok(r.status === 404, "another founder can't see it");
  sessionUser = { id: "u1", email: "founder@example.org" };
  fresh();
  sqlite.exec(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('old.example.com', 'c2', '${now()}')`);
  await setup({ domain: "example.com", wildcard: true });
  wildcardDns = true;
  r = await call("GET", "/api/company/c1/wildcard/example.com?force=1");
  ok(r.data.wildcard.live === false && r.data.wildcard.verified === false && r.data.wildcard.records.some((x: any) => x.type === "TXT" && x.name === "_openpolsia"), "another company had a hostname here before: the TXT proof is needed first");
  txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wild().token);
  r = await call("GET", "/api/company/c1/wildcard/example.com?force=1");
  ok(r.data.wildcard.live === true, "TXT found: live");

  console.log("\n# the AI puts apps on subdomains (assignDomain)");
  fresh();
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, zone, created_at, updated_at) VALUES ('www.example.com', 'c1', 'site', 'production', 't', '${now()}', 'example.com', '${now()}', '${now()}')`);
  let a = await assignSubdomain(env, "c1", "shop", "production", "shop.example.com", { dashboardUrl: "https://openpolsia.com/dashboard/c1/domain" });
  ok(!a.ok && /tick \*\.example\.com on the domain page/.test(a.error), "no * yet: ask the founder to tick it (" + (!a.ok && a.error) + ")");
  ok((await ownZones(DB, "c1")).without.join() === "example.com", "the AI's prompt: example.com has no *");
  await setup({ domain: "example.com", wildcard: true });
  a = await assignSubdomain(env, "c1", "shop", "production", "shop.example.com");
  ok(!a.ok && /isn't set up yet/.test(a.error), "* not live yet: says so");
  wildcardDns = true;
  const posts = () => log.filter((l) => l.method === "POST" && l.url.endsWith("/custom_hostnames")).map((l) => JSON.parse(l.body).hostname);
  const postsBefore = posts().length;
  a = await assignSubdomain(env, "c1", "shop", "production", "Shop.Example.com");
  ok(a.ok && a.hostname === "shop.example.com", "* live: shop.example.com assigned");
  ok(posts().slice(postsBefore).join() === "shop.example.com", "one custom hostname created at Cloudflare (our API, no founder token)");
  const shopRow: any = sqlite.prepare(`SELECT * FROM custom_domain WHERE hostname = 'shop.example.com'`).get();
  ok(shopRow.company_id === "c1" && shopRow.app_name === "shop" && shopRow.env === "production" && shopRow.verified_at && shopRow.setup_method === "wildcard" && shopRow.zone === "example.com", "the row: app shop, production, proven, set up with *");
  ok((await ownZones(DB, "c1")).wildcard.join() === "example.com", "the AI's prompt: example.com has *");
  a = await assignSubdomain(env, "c1", "shop", "preview", "shop-preview.example.com");
  ok(a.ok && a.env === "preview", "the preview of an app on its own subdomain");
  a = await assignSubdomain(env, "c1", "shop", "production", "store.example.com");
  ok(!a.ok && /replace: true/.test(a.error), "the app has a domain already: moved only with replace");
  a = await assignSubdomain(env, "c1", "shop", "production", "store.example.com", { replace: true });
  ok(a.ok && !sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'shop.example.com'`).get(), "replace: moved to store.example.com, shop.example.com released");
  a = await assignSubdomain(env, "c1", "blog", "production", "www.example.com");
  ok(!a.ok, "a name another app of the company has: refused (" + (!a.ok && a.error) + ")");
  ownRecordNames.add("mail.example.com");
  a = await assignSubdomain(env, "c1", "blog", "production", "mail.example.com");
  ok(!a.ok && /record of its own/.test(a.error), "a name with its own record (not reached by *): refused");
  sqlite.exec(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('old.example.com', 'c2', '${now()}')`);
  a = await assignSubdomain(env, "c1", "blog", "production", "old.example.com");
  ok(!a.ok && /prove it with a TXT record/.test(a.error), "a name another company had before: needs the founder's TXT proof");
  a = await assignSubdomain(env, "c1", "blog", "production", "blog.example.org");
  ok(!a.ok, "a name outside the company's domains: refused");
  const ai: any = await checkDomainForAi(DB, "c1", "blog");
  ok(/assignDomain/.test(ai.subdomains || ""), "checkDomain tells the AI where it can assign: " + ai.subdomains);

  console.log("\n# another company can't use a domain with *");
  sessionUser = { id: "u2", email: "other@example.org" };
  r = await call("POST", "/api/company/c2/domains/site/production/connect", { hostname: "blog.example.com" });
  ok(r.status === 409, "company B can't connect a subdomain of company A's *: " + r.data.error);
  r = await call("POST", "/api/company/c2/domains/site/setup", { domain: "example.com", wildcard: true });
  ok(r.status === 200 && r.data.errors.some((x: string) => /another company/.test(x)) && wild().company_id === "c1", "nor tick * on it");
  a = await assignSubdomain(env, "c2", "site", "production", "blog.example.com");
  ok(!a.ok && !sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'blog.example.com'`).get(), "nor assign under it");
  sessionUser = { id: "u1", email: "founder@example.org" };
  sqlite.exec(`DELETE FROM domain_wildcard`);
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, zone, created_at, updated_at) VALUES ('www.other-zone.example.com', 'c2', 'site', 'production', 't', '${now()}', 'example.com', '${now()}', '${now()}')`);
  r = await setup({ domain: "example.com", wildcard: true });
  ok(r.data.errors?.some((x: string) => /another company/.test(x)) && !wild(), "company A can't tick * where company B has a hostname");
  sqlite.exec(`DELETE FROM custom_domain WHERE company_id = 'c2'`);
  await setup({ domain: "example.com", wildcard: true });
  // (old.example.com was another company's: the founder proves the zone with the TXT record)
  txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wild().token);
  await call("GET", "/api/company/c1/wildcard/example.com?force=1");
  ok(!!wild().verified_at && !!wild().dns_ok_at, "* proven again with the TXT record");
  // A hostname company B had before company A ticked * (left from earlier)
  sqlite.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, created_at, updated_at) VALUES ('legacy.example.com', 'c2', 'site', 'preview', 't', ?, ?, ?)`).run(now(), now(), now());
  a = await assignSubdomain(env, "c1", "blog", "production", "legacy.example.com");
  ok(!a.ok && /another company/.test(a.error), "a hostname another company has: never taken over (" + (!a.ok && a.error) + ")");

  console.log("\n# the page: ticks and the * panel");
  fresh();
  const company = sqlite.prepare(`SELECT * FROM "company" WHERE id = 'c1'`).get() as any;
  let html = await (await domainPage(env, new URL("https://openpolsia.com/dashboard/c1/domain?app=site"), { id: "u1", email: "founder@example.org" }, company)).text();
  ok(html.includes('data-ticks="bare,www,preview,email,wildcard"'), "website page: five ticks");
  html = await (await domainPage(env, new URL("https://openpolsia.com/dashboard/c1/domain?app=shop"), { id: "u1", email: "founder@example.org" }, company)).text();
  ok(html.includes('data-ticks="bare,www,preview,wildcard"') && !html.includes('class="domain-panel wildcard-panel"'), "another app: no email tick, no * panel without a domain");
  await setup({ domain: "example.com", www: true });
  html = await (await domainPage(env, new URL("https://openpolsia.com/dashboard/c1/domain?app=site"), { id: "u1", email: "founder@example.org" }, company)).text();
  ok(html.includes("wildcard-panel") && html.includes("data-offer=\"[&quot;example.com&quot;]\""), "an address without *: the * tick is offered");
  const win: any = {};
  const doc: any = { readyState: "complete", querySelectorAll: () => [], documentElement: {}, body: { contains: () => true }, createElement: () => ({}) };
  new Function("window", "document", "location", "history", "navigator", "MutationObserver", DOMAIN_PANEL_SCRIPT)(win, doc, { search: "", pathname: "/dashboard/c1/domain", hash: "" }, {}, {}, undefined);
  const empty = win.renderDomainPanel({ id: "dp9", company: "c1", app: "site", env: "production", status: null, eligible: true, cf: false, copy: {}, seq: 0, ticks: ["bare", "www", "preview", "email", "wildcard"], typed: "mybiz.com" });
  ok((empty.match(/data-dp-tick=/g) || []).length === 5 && empty.includes("*.mybiz.com") && empty.includes("hello@mybiz.com") && empty.includes('data-dp="setup"'), "the form: five ticks named after the typed domain");
  const wp = win.renderWildcardPanel({ company: "c1", app: "site", eligible: true, cf: true, status: [{ zone: "example.com", name: "*.example.com", live: false, provider: { key: "cloudflare" }, labels: { type: "Type", name: "Name", value: "Target" }, proxy: true, records: [{ type: "CNAME", name: "*", value: "fallback.openpolsia.com" }] }], offer: [] });
  ok(wp.includes("zone=example.com") && wp.includes("<code>*</code>") && wp.includes("Connect with Cloudflare"), "* panel: its record and Connect with Cloudflare");
  fresh();
}

/** Regression tests from the review of "*" (each names its finding). */
async function reviewRegressions() {
  const fresh = () => {
    for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap"]) sqlite.exec(`DELETE FROM ${t}`);
    sqlite.exec(`DELETE FROM domain_history`);
    cfRecords = [];
    wildcardDns = false;
    wildcardAsAddresses = null;
    ownRecordNames.clear();
    txtAnswers.clear();
    failCreateWith.clear();
  };
  const as = (u: "u1" | "u2") => (sessionUser = u === "u1" ? { id: "u1", email: "founder@example.org" } : { id: "u2", email: "other@example.org" });
  const setup = (company: "c1" | "c2", body: Record<string, unknown>, app = "site") => {
    as(company === "c1" ? "u1" : "u2");
    return call("POST", `/api/company/${company}/domains/${app}/setup`, body);
  };
  const wildOf = (c: string) => sqlite.prepare(`SELECT * FROM domain_wildcard WHERE zone = 'example.com' AND company_id = ?`).get(c) as any;
  const check = async (c: "c1" | "c2") => {
    as(c === "c1" ? "u1" : "u2");
    return (await call("GET", `/api/company/${c}/wildcard/example.com?force=1`)).data.wildcard;
  };
  const posts = () => log.filter((l) => l.method === "POST" && l.url.endsWith("/custom_hostnames")).map((l) => JSON.parse(l.body).hostname);

  console.log("\n# B1: a * removed (its record left behind) can't be used by another company");
  fresh();
  await setup("c1", { domain: "example.com", wildcard: true });
  wildcardDns = true;
  ok((await check("c1")).live === true, "company A's * is live");
  ok((sqlite.prepare(`SELECT last_company_id FROM domain_history WHERE hostname = '*.example.com'`).get() as any)?.last_company_id === "c1", "*.example.com is in the history once live");
  as("u1");
  await call("DELETE", "/api/company/c1/wildcard/example.com");
  ok(!wildOf("c1"), "company A stops using * (the record stays at the DNS provider)");
  let r = await setup("c2", { domain: "example.com", wildcard: true });
  let w2 = await check("c2");
  ok(r.status === 200 && w2.live === false && w2.verified === false && w2.records.some((x: any) => x.type === "TXT"), "company B's * needs the TXT proof");
  const before = posts().length;
  as("u2");
  r = await call("POST", "/api/company/c2/domains/site/production/connect", { hostname: "shop.example.com" });
  const shop: any = sqlite.prepare(`SELECT * FROM custom_domain WHERE hostname = 'shop.example.com'`).get();
  ok(r.status === 200 && shop && !shop.verified_at && posts().length === before, "company B connecting a name under the old * needs the TXT proof; nothing created at Cloudflare");
  ok(!(await assignSubdomain(env, "c2", "shop", "production", "blog.example.com")).ok, "nor can company B's AI assign one");
  const sweepBefore = sqlite.prepare(`SELECT COUNT(*) AS n FROM domain_history WHERE hostname = '*.example.com'`).get() as any;
  ok(sweepBefore.n === 1, "the history row stays after removal");
  as("u1");
  const page = await (await domainPage(env, new URL("https://openpolsia.com/dashboard/c1/domain?app=site"), { id: "u1", email: "founder@example.org" }, sqlite.prepare(`SELECT * FROM "company" WHERE id = 'c1'`).get() as any)).text();
  ok(/delete the \* record at your provider/.test(DOMAIN_PANEL_SCRIPT) && /delete its DNS record at your provider/.test(DOMAIN_PANEL_SCRIPT) && page.length > 0, "Remove asks the founder to delete the DNS record too");

  console.log("\n# B2: a claim that isn't live locks nobody out; public suffixes refused");
  fresh();
  await setup("c2", { domain: "example.com", wildcard: true }); // the squatter: first, no DNS
  ok(wildOf("c2")?.proof === "new" && !wildOf("c2")?.seen_at, "company B claims * first (proven as new, never seen)");
  as("u1");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "www.example.com" });
  ok(r.status === 200, "company B's claim doesn't block company A's www.example.com");
  r = await setup("c1", { domain: "example.com", wildcard: true });
  ok(r.status === 200 && r.data.errors.length === 0 && !!wildOf("c1") && !wildOf("c1").verified_at, "company A can tick * too (needs the TXT proof: someone else claims it)");
  txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wildOf("c1").token);
  wildcardDns = true;
  const w1 = await check("c1");
  ok(w1.live === true && wildOf("c1").proof === "txt" && !wildOf("c2"), "TXT proof: company A's * is live and company B's claim is gone");
  ok(!(await assignSubdomain(env, "c2", "shop", "production", "shop.example.com")).ok, "company B can't assign under it");
  fresh();
  await setup("c2", { domain: "example.com", wildcard: true });
  await setup("c1", { domain: "example.com", www: true });
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: (await findZone("example.com")).nameservers, account: { id: ACCT } }];
  as("u1");
  await call("POST", "/api/company/c1/domains/site/setup", { domain: "example.com", wildcard: true });
  const st = new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production&zone=example.com")).headers.get("location")!).searchParams.get("state");
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${st}`);
  ok(new URL(r.headers.get("location")!).searchParams.get("domain_cf") === "done" && wildOf("c1")?.proof === "cloudflare" && !wildOf("c2"), "Connect with Cloudflare's zone proof takes it over too");
  r = await setup("c1", { domain: "co.uk", wildcard: true });
  ok(r.status === 200 && r.data.errors.some((x: string) => /domain you own/.test(x)) && !sqlite.prepare(`SELECT 1 FROM domain_wildcard WHERE zone = 'co.uk'`).get(), "* on a public suffix (co.uk): refused");
  r = await setup("c1", { domain: "github.io", wildcard: true });
  ok(r.data.errors?.some((x: string) => /domain you own/.test(x)) && !sqlite.prepare(`SELECT 1 FROM domain_wildcard WHERE zone = 'github.io'`).get(), "* on a private public suffix (github.io): refused");

  console.log("\n# B3: a subdomain typed is the address itself");
  fresh();
  r = await setup("c1", { domain: "shop.example.com", bare: true, www: false, preview: true });
  const names = (sqlite.prepare(`SELECT hostname, env FROM custom_domain WHERE company_id = 'c1' ORDER BY env`).all() as any[]).map((x) => `${x.hostname}:${x.env}`).join();
  ok(r.status === 200 && names === "preview-shop.example.com:preview,shop.example.com:production" && !sqlite.prepare(`SELECT 1 FROM domain_alias`).get(), "shop.example.com typed: shop.example.com (and preview-shop.example.com), no www or bare domain: " + names);
  fresh();
  await setup("c1", { domain: "shop.example.com", bare: true, www: true });
  ok((sqlite.prepare(`SELECT hostname FROM custom_domain WHERE company_id = 'c1'`).all() as any[]).map((x) => x.hostname).join() === "shop.example.com", "www ticked too: still only shop.example.com");
  const win: any = {};
  new Function("window", "document", "location", "history", "navigator", "MutationObserver", DOMAIN_PANEL_SCRIPT)(win, { readyState: "complete", querySelectorAll: () => [], body: { contains: () => true } }, { search: "", pathname: "/", hash: "" }, {}, {}, undefined);
  const form = win.renderDomainPanel({ id: "dpx", company: "c1", app: "site", env: "production", status: null, eligible: true, copy: {}, seq: 0, ticks: ["bare", "www", "preview", "wildcard"], typed: "shop.example.com" });
  ok(form.includes(">shop.example.com<") && form.includes("preview-shop.example.com") && /data-dp-tickrow="www" style="display:none"/.test(form), "the form names shop.example.com and hides www");

  console.log("\n# B4: the AI never takes an address away");
  fresh();
  await setup("c1", { domain: "example.com", www: true, wildcard: true });
  wildcardDns = true;
  await check("c1");
  let a = await assignSubdomain(env, "c1", "site", "production", "new.example.com", { replace: true });
  ok(!a.ok && /founder/.test(a.error) && !!sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'www.example.com'`).get(), "the website: never, not even with replace (www.example.com stays)");
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, zone, created_at, updated_at) VALUES ('booking.example.com', 'c1', 'shop', 'production', 't', '${now()}', 'example.com', '${now()}', '${now()}')`);
  a = await assignSubdomain(env, "c1", "shop", "production", "store.example.com", { replace: true });
  ok(!a.ok && /decision card/.test(a.error) && !!sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'booking.example.com'`).get(), "an address the founder set up: not replaced, even with replace");
  sqlite.exec(`DELETE FROM custom_domain WHERE hostname = 'booking.example.com'`);
  ok((await assignSubdomain(env, "c1", "shop", "production", "shop.example.com")).ok, "an address assignDomain made...");
  a = await assignSubdomain(env, "c1", "shop", "production", "store.example.com", { replace: true });
  ok(a.ok, "...can be moved with replace");

  console.log("\n# M5: a * seen once survives a DNS hiccup; one never seen is dropped");
  fresh();
  await setup("c1", { domain: "example.com", wildcard: true });
  await setup("c2", { domain: "example.org", wildcard: true });
  sqlite.exec(`UPDATE domain_wildcard SET created_at = '${ago(20 * DAY)}', seen_at = '${ago(19 * DAY)}', dns_ok_at = NULL WHERE company_id = 'c1'`);
  sqlite.exec(`UPDATE domain_wildcard SET created_at = '${ago(20 * DAY)}' WHERE company_id = 'c2'`);
  await checkPendingDomains(env);
  ok(!!wildOf("c1") && !sqlite.prepare(`SELECT 1 FROM domain_wildcard WHERE company_id = 'c2'`).get(), "seen before: kept; never seen within 14 days: dropped");

  console.log("\n# M6: Connect with Cloudflare from the * panel touches only *");
  fresh();
  await setup("c1", { domain: "example.com", www: true, preview: true, wildcard: true });
  cfRecords = [{ id: "wwwlive", type: "CNAME", name: "www.example.com", content: "fallback.openpolsia.com", proxied: true }];
  sqlite.exec(`UPDATE custom_domain SET setup_method = 'manual-test' WHERE hostname = 'www.example.com'`);
  as("u1");
  const st6 = new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production&zone=example.com")).headers.get("location")!).searchParams.get("state");
  const patches = log.filter((l) => l.method === "PATCH").length;
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${st6}`);
  ok(new URL(r.headers.get("location")!).searchParams.get("domain_cf") === "done", "done");
  ok(cfRecords.filter((x) => x.content === "fallback.openpolsia.com").map((x) => x.name).sort().join() === "*.example.com,www.example.com" && log.filter((l) => l.method === "PATCH").length === patches, "only the * record made; www's proxied record untouched, no preview record");
  ok((sqlite.prepare(`SELECT setup_method FROM custom_domain WHERE hostname = 'www.example.com'`).get() as any).setup_method === "manual-test", "www's row untouched");

  console.log("\n# M7: * needs the CNAME itself, not our addresses");
  fresh();
  const ours = { a: ((await doh("fallback.openpolsia.com", "A"))?.answers || []).filter((x) => x.type === 1).map((x) => x.data), aaaa: ((await doh("fallback.openpolsia.com", "AAAA"))?.answers || []).filter((x) => x.type === 28).map((x) => x.data) };
  ok(ours.a.length > 0, "our addresses: " + ours.a.join(", "));
  await setup("c1", { domain: "example.com", wildcard: true });
  wildcardAsAddresses = ours;
  ok((await check("c1")).live === false, "*.example.com answering with our addresses (no CNAME): not live");
  sqlite.exec(`UPDATE domain_wildcard SET dns_ok_at = '${now()}', seen_at = '${now()}' WHERE company_id = 'c1'`);
  a = await assignSubdomain(env, "c1", "shop", "production", "shop.example.com");
  ok(!a.ok && /record of its own/.test(a.error), "assignDomain needs the name's CNAME to us too");

  console.log("\n# M8: at most 10 new addresses a day per company");
  fresh();
  await setup("c1", { domain: "example.com", wildcard: true });
  wildcardDns = true;
  await check("c1");
  const today = new Date().toISOString().slice(0, 10);
  sqlite.exec(`INSERT INTO daily_cap (day, kind, n) VALUES ('${today}', 'assign_domain:c1', 10)`);
  a = await assignSubdomain(env, "c1", "shop", "production", "shop.example.com");
  ok(!a.ok && /10 new addresses today/.test(a.error) && !sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'shop.example.com'`).get(), "the 11th today: refused");
  sqlite.exec(`DELETE FROM daily_cap`);
  ok((await assignSubdomain(env, "c1", "shop", "production", "shop.example.com")).ok, "under the cap: fine");

  console.log("\n# email: named in the Cloudflare text, not tried after Cloudflare refused");
  fresh();
  await setup("c1", { domain: "example.com", www: true, email: true });
  sqlite.exec(`UPDATE mail_domain SET records = '${JSON.stringify([{ purpose: "DKIM", type: "TXT", fqdn: "resend._domainkey.example.com", value: "p=MIGfMA0", status: "not_started" }])}'`);
  as("u1");
  const stE = (await call("GET", "/api/company/c1/domains/site/production/status")).data.domain;
  ok(stE.extra?.email === true, "the address's status says the email records come along");
  ok(DOMAIN_PANEL_SCRIPT.includes("'the email records'"), "the Connect with Cloudflare text names them");
  failCreateWith.set("www.example.com", "Record quota exceeded");
  const stF = new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production")).headers.get("location")!).searchParams.get("state");
  r = await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${stF}`);
  const backF = new URL(r.headers.get("location")!);
  ok(backF.searchParams.get("domain_cf") === "records_failed" && !backF.searchParams.get("mail_cf") && !cfRecords.some((x) => x.name === "resend._domainkey.example.com"), "records_failed: the email records aren't tried");
  failCreateWith.clear();
  fresh();
  as("u1");
}

/** The re-review: a squatter's "new" proof and the real owner's claim. */
async function claimRace() {
  const fresh = () => {
    for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap"]) sqlite.exec(`DELETE FROM ${t}`);
    sqlite.exec(`DELETE FROM domain_history`);
    cfRecords = [];
    wildcardDns = false;
    wildcardAsAddresses = null;
    ownRecordNames.clear();
    txtAnswers.clear();
  };
  const as = (c: "c1" | "c2") => (sessionUser = c === "c1" ? { id: "u1", email: "founder@example.org" } : { id: "u2", email: "other@example.org" });
  const setup = (c: "c1" | "c2", body: Record<string, unknown>) => {
    as(c);
    return call("POST", `/api/company/${c}/domains/site/setup`, body);
  };
  const wildOf = (c: string, zone = "example.com") => sqlite.prepare(`SELECT * FROM domain_wildcard WHERE zone = ? AND company_id = ?`).get(zone, c) as any;
  const check = async (c: "c1" | "c2") => {
    as(c);
    return (await call("GET", `/api/company/${c}/wildcard/example.com?force=1`)).data.wildcard;
  };

  console.log("\n# race: a squatter's * claimed first never goes live on the owner's record");
  fresh();
  await setup("c2", { domain: "example.com", wildcard: true });
  ok(wildOf("c2")?.proof === "new", "company B claims * first (proven as new while it's the only claim)");
  await setup("c1", { domain: "example.com", wildcard: true });
  ok(!wildOf("c2")?.verified_at && !wildOf("c1")?.verified_at, "company A claims too: B's new proof is taken back, A needs the TXT proof");
  wildcardDns = true; // the owner adds the * CNAME
  ok((await check("c2")).live === false && !wildOf("c2").seen_at, "B's next check sees the CNAME but isn't live (unproven: not even counted as seen)");
  await checkPendingDomains(env);
  ok(!wildOf("c2")?.verified_at && !wildOf("c2")?.dns_ok_at, "nor through the cron");
  const a = await assignSubdomain(env, "c2", "shop", "production", "login.example.com");
  ok(!a.ok && !sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'login.example.com'`).get(), "B's AI can't assign login.example.com");
  txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wildOf("c1").token);
  ok((await check("c1")).live === true && !wildOf("c2"), "A's TXT: A is live, B's claim gone");
  ok((await assignSubdomain(env, "c1", "shop", "production", "login.example.com")).ok, "A's AI assigns login.example.com");

  console.log("\n# a live squatter's addresses go when the owner proves the domain");
  fresh();
  wildcardDns = true; // a * record already there before anyone claimed
  await setup("c2", { domain: "example.com", wildcard: true });
  ok((await check("c2")).live === true && wildOf("c2").proof === "new", "company B's * went live on proof new");
  const deletes = () => log.filter((l) => l.method === "DELETE" && l.url.includes("/custom_hostnames/")).length;
  ok((await assignSubdomain(env, "c2", "shop", "production", "login.example.com")).ok, "B's AI assigned login.example.com");
  const cfId = (sqlite.prepare(`SELECT cf_id FROM custom_domain WHERE hostname = 'login.example.com'`).get() as any).cf_id;
  let r = await setup("c1", { domain: "example.com", wildcard: true });
  ok(r.data.errors.length === 0 && !wildOf("c1").verified_at, "company A (the owner) can still claim * (needs the TXT proof)");
  const mailsBefore = log.filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed).length;
  const delBefore = deletes();
  txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wildOf("c1").token);
  ok((await check("c1")).live === true && !wildOf("c2"), "A's TXT proof: A is live, B's claim gone");
  ok(!sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'login.example.com'`).get() && deletes() === delBefore + 1 && !hostnames.has(cfId), "B's login.example.com released, its Cloudflare hostname deleted");
  const mail = log.filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed).slice(mailsBefore).map((l) => JSON.parse(l.body));
  ok(mail.length === 1 && JSON.stringify(mail[0].to).includes("other@example.org") && mail[0].text.includes("login.example.com"), "B's founder gets an email naming it");
  const b = await assignSubdomain(env, "c1", "shop", "production", "login.example.com");
  ok(b.ok, "A can use login.example.com now (the zone's TXT proof covers names B had): " + (!b.ok ? b.error : ""));

  console.log("\n# open claims: at most 5 per company; old unproven ones don't count");
  fresh();
  sqlite.exec(`INSERT INTO domain_wildcard (zone, company_id, token, created_at, updated_at) VALUES ${["a", "b", "c", "d", "e"].map((x) => `('${x}-claim.example', 'c2', 't', '${now()}', '${now()}')`).join(", ")}`);
  r = await setup("c2", { domain: "example.com", wildcard: true });
  ok(r.data.errors.some((x: string) => /at most 5/.test(x)) && !wildOf("c2"), "the 6th open claim: refused");
  sqlite.exec(`DELETE FROM domain_wildcard`);
  sqlite.exec(`INSERT INTO domain_wildcard (zone, company_id, token, created_at, updated_at) VALUES ('example.com', 'c2', 't', '${ago(15 * DAY)}', '${ago(15 * DAY)}')`);
  await setup("c1", { domain: "example.com", wildcard: true });
  ok(wildOf("c1")?.proof === "new", "an unproven claim older than 14 days doesn't make the next one need proof");

  console.log("\n# the daily cap counts only addresses made");
  fresh();
  await setup("c1", { domain: "example.com", wildcard: true });
  wildcardDns = true;
  await check("c1");
  ownRecordNames.add("taken.example.com");
  await assignSubdomain(env, "c1", "shop", "production", "taken.example.com");
  await assignSubdomain(env, "c1", "site", "production", "x.example.com");
  ok(!sqlite.prepare(`SELECT 1 FROM daily_cap WHERE kind = 'assign_domain:c1'`).get(), "refused assignments use none of the cap");
  await assignSubdomain(env, "c1", "shop", "production", "shop.example.com");
  ok((sqlite.prepare(`SELECT n FROM daily_cap WHERE kind = 'assign_domain:c1'`).get() as any)?.n === 1, "one made: one counted");
  fresh();
  as("c1");
}

/** Follow-up review: a former owner's "*" and the atomic daily cap. */
async function formerOwner() {
  const fresh = () => {
    for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap"]) sqlite.exec(`DELETE FROM ${t}`);
    sqlite.exec(`DELETE FROM domain_history`);
    cfRecords = [];
    wildcardDns = false;
    wildcardAsAddresses = null;
    ownRecordNames.clear();
    txtAnswers.clear();
    sqlite.exec(`UPDATE "company" SET active = 1 WHERE id IN ('c1', 'c2')`);
  };
  const as = (c: "c1" | "c2") => (sessionUser = c === "c1" ? { id: "u1", email: "founder@example.org" } : { id: "u2", email: "other@example.org" });
  const setup = (c: "c1" | "c2", body: Record<string, unknown>) => {
    as(c);
    return call("POST", `/api/company/${c}/domains/site/setup`, body);
  };
  const wildOf = (c: string) => sqlite.prepare(`SELECT * FROM domain_wildcard WHERE zone = 'example.com' AND company_id = ?`).get(c) as any;
  const check = async (c: "c1" | "c2") => {
    as(c);
    return (await call("GET", `/api/company/${c}/wildcard/example.com?force=1`)).data.wildcard;
  };
  /** Company A owned example.com: "*" proven with TXT, live, and its AI made shop.example.com */
  const formerTenant = async () => {
    fresh();
    sqlite.exec(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('old.example.com', 'c2', '${now()}')`);
    await setup("c1", { domain: "example.com", wildcard: true });
    txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wildOf("c1").token);
    wildcardDns = true;
    ok((await check("c1")).live === true && wildOf("c1").proof === "txt", "company A's * is live, proven with TXT");
    ok((await assignSubdomain(env, "c1", "shop", "production", "shop.example.com")).ok, "A's AI made shop.example.com");
  };
  // Emails sent (Resend calls with a "to"; domain calls have no body or no "to")
  const mails = () => log.filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed && l.body).map((l) => JSON.parse(l.body)).filter((b) => b.to);

  console.log("\n# a former owner's * whose record is gone locks nobody out");
  await formerTenant();
  // The domain is sold: its DNS no longer points to us. The cron's hourly look sees it.
  wildcardDns = false;
  txtAnswers.clear();
  sqlite.exec(`UPDATE domain_wildcard SET checked_at = '${ago(2 * 3600_000)}'`);
  await checkPendingDomains(env);
  ok(!wildOf("c1").dns_ok_at && !!wildOf("c1").verified_at, "the cron reads the live * again: its record is gone (still proven)");
  as("c2");
  let r = await call("POST", "/api/company/c2/domains/site/production/connect", { hostname: "www.example.com" });
  ok(r.status === 200 && !(sqlite.prepare(`SELECT verified_at FROM custom_domain WHERE hostname = 'www.example.com'`).get() as any).verified_at, "the new owner (company B) can connect www.example.com (no 409; the TXT proof is asked, as A had the zone)");
  r = await setup("c2", { domain: "example.com", wildcard: true });
  ok(r.status === 200 && r.data.errors.length === 0 && !!wildOf("c2") && !wildOf("c2").verified_at, "and tick * (needs the TXT proof)");
  const before = mails().length;
  txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wildOf("c2").token);
  await check("c2");
  ok(!!wildOf("c2")?.verified_at && wildOf("c2").proof === "txt" && !wildOf("c1"), "B's TXT proof wins: A's old claim is gone");
  ok(!sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'shop.example.com'`).get(), "A's AI-made shop.example.com is released");
  const m = mails().slice(before);
  ok(m.length === 1 && JSON.stringify(m[0].to).includes("founder@example.org") && m[0].text.includes("shop.example.com"), "A's founder gets an email naming it");
  wildcardDns = true;
  ok((await check("c2")).live === true, "B's record: B's * is live");
  ok((await assignSubdomain(env, "c2", "shop", "production", "shop.example.com")).ok, "B's AI can use shop.example.com");

  console.log("\n# a newer TXT proof wins even while the old record still looks like it reaches us");
  await formerTenant();
  r = await setup("c2", { domain: "example.com", wildcard: true });
  ok(r.data.errors.length === 0 && !wildOf("c2").verified_at, "company B's claim waits for its TXT proof (A stays live)");
  ok((await check("c2")).live === false && !!wildOf("c1")?.dns_ok_at, "without the proof B isn't live, A still is");
  txtAnswers.set("_openpolsia.example.com", "openpolsia-verify=" + wildOf("c2").token);
  ok((await check("c2")).live === true && !wildOf("c1") && !sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'shop.example.com'`).get(), "B's TXT (control of the DNS now): B is live, A's claim and its address gone");

  console.log("\n# the daily cap: checked and counted in one step");
  fresh();
  await setup("c1", { domain: "example.com", wildcard: true });
  wildcardDns = true;
  await check("c1");
  const today = new Date().toISOString().slice(0, 10);
  sqlite.exec(`INSERT INTO daily_cap (day, kind, n) VALUES ('${today}', 'assign_domain:c1', 9)`);
  const results = await Promise.all(
    [["shop", "shop.example.com"], ["blog", "blog.example.com"], ["docs", "docs.example.com"]].map(([app, host]) => assignSubdomain(env, "c1", app, "production", host))
  );
  const capN = () => (sqlite.prepare(`SELECT n FROM daily_cap WHERE kind = 'assign_domain:c1'`).get() as any)?.n;
  ok(results.filter((x) => x.ok).length === 1 && capN() === 10, "three at once with one left: exactly one made (" + results.map((x) => (x.ok ? "ok" : "refused")).join(", ") + "), the cap at 10");
  sqlite.exec(`UPDATE daily_cap SET n = 5 WHERE kind = 'assign_domain:c1'`);
  sqlite.exec(`UPDATE "company" SET active = 0 WHERE id = 'c1'`);
  const failed = await assignSubdomain(env, "c1", "blog", "production", "blog.example.com");
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id = 'c1'`);
  ok(!failed.ok && capN() === 5, "an address that isn't made (company inactive) is given back to the cap");
  fresh();
  as("c1");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
