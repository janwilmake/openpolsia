// End-to-end test of the own-domain flows without Cloudflare or a deploy:
// D1 is Node's built-in SQLite (with the real migrations), DNS is real
// (DNS-over-HTTPS), and the Cloudflare API, Cloudflare OAuth and Resend are
// stubbed. Run:
//   npx esbuild scripts/domain-flow-test.ts --bundle --platform=node --alias:cloudflare:workers=<a stub with class WorkerEntrypoint {}> --outfile=/tmp/dom-test/t.js && node /tmp/dom-test/t.js
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { handleDomainRoutes, domainPage } from "../src/capabilities/domains/domain-routes";
import { canonicalHostname, setupDomain, checkPendingDomains, checkDomainForAi, getAppDomain, maybeEmailLive, storedDomainSummaries, recheckLiveDomains, recheckLiveAliases } from "../src/capabilities/domains/domain-setup";
import { aliasRedirect } from "../src/capabilities/domains/host-routes";
import { domainStepsPage } from "../src/capabilities/domains/pages/domain-steps";
import { DOMAIN_PANEL_SCRIPT } from "../src/capabilities/domains/pages/domain-panel";
import { buildGuide, detectProvider, guideText, PROVIDERS, TABLE_STEP, type ProviderKey } from "../src/capabilities/domains/domain-guide";
import { doh, findZone } from "../src/capabilities/domains/domain-dns";
import { isReservedSlug } from "../src/platform/slugs";
import { connectDomain, DOMAIN_CONNECTS_PER_DAY, sweepDomains } from "../src/capabilities/domains/domains";
import { parseAppHost, resolveAppHost } from "../src/capabilities/hosting/apps";
import { activeOwnDomains, isActiveDomain } from "../src/capabilities/hosting/app-address";
import { cleanCfMessage, cleanupOAuthStates, isLockedError, isLockedRecord, zoneIsProof } from "../src/capabilities/domains/domain-cloudflare";
import { assignSubdomain, checkWildcard, getWildcard } from "../src/capabilities/domains/domain-wildcard";
import { ownZones } from "../src/capabilities/hosting/app-address";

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
const DB = {
  prepare: (sql: string) => new Stmt(sql),
  exec: async (s: string) => sqlite.exec(s),
  // D1's batch: in order, in one transaction (all or nothing)
  batch: async (list: Stmt[]) => {
    sqlite.exec("BEGIN");
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      sqlite.exec("COMMIT");
      return out;
    } catch (e) {
      sqlite.exec("ROLLBACK");
      throw e;
    }
  }
} as any;

for (const f of readdirSync("migrations").sort()) {
  sqlite.exec(readFileSync("migrations/" + f, "utf8"));
}

// --- Stubs ---
const log: { url: string; method: string; body: string; auth: string; failed?: boolean }[] = [];
const hostnames = new Map<string, { hostname: string; status: string; ssl: string; method?: string }>();
/** The founder's domain is on Cloudflare: Cloudflare for SaaS can't
 *  pre-validate its hostnames (they activate when they point to us) */
let saasOnCloudflare = false;
/** Cloudflare's answer to the create has no validation records yet (a GET has them) */
let postWithoutRecords = false;
/** Cloudflare hasn't issued the certificate yet, whatever DNS shows */
let certSlow = false;
/** Cloudflare's validation, as on a PATCH (it checks again at once) */
const dcvTarget = (h: string) => `${h}.dcv-test.dcv.cloudflare.com`;
const ownValue = (h: string) => "own-" + h.replace(/\W/g, "");
function cfCheck(x: { hostname: string; status: string; ssl: string; method?: string }) {
  const n = x.hostname;
  const toUs = cnameAnswers.get(n) === "fallback.openpolsia.com" || cfRecords.some((r) => r.name === n && r.content === "fallback.openpolsia.com");
  const delegated = cnameAnswers.get("_acme-challenge." + n) === dcvTarget(n) || cfRecords.some((r) => r.name === "_acme-challenge." + n && r.content === dcvTarget(n));
  if (!certSlow && x.ssl !== "active" && ((x.method === "txt" && delegated) || (x.method !== "txt" && toUs))) x.ssl = "active";
  if (x.status !== "active" && (toUs || (!saasOnCloudflare && txtAnswers.get("_cf-custom-hostname." + n) === ownValue(n)))) x.status = "active";
}
function cfView(id: string) {
  const x = hostnames.get(id)!;
  const txt = x.method === "txt";
  return {
    id,
    hostname: x.hostname,
    status: x.status,
    ownership_verification: { type: "txt", name: "_cf-custom-hostname." + x.hostname, value: ownValue(x.hostname) },
    verification_errors: saasOnCloudflare && x.status !== "active" ? ["The hostname is using Cloudflare and cannot be activated with an TXT or HTTP validation token. To activate the custom hostname, the DNS target needs to point to the SaaS zone."] : undefined,
    ssl: {
      status: x.ssl,
      method: x.method || "http",
      ...(txt && x.ssl !== "active" ? { validation_records: [{ txt_name: "_acme-challenge." + x.hostname, txt_value: "rotating-" + nextId }] } : {}),
      ...(txt ? { dcv_delegation_records: [{ cname: "_acme-challenge." + x.hostname, cname_target: dcvTarget(x.hostname) }] } : {}),
    },
  };
}
let nextId = 1;
// Filled in main() with the nameservers the internet really uses for example.com
let cfZones: { id: string; name: string; status: string; name_servers: string[] }[] = [];
let cfRecords: { id: string; type: string; name: string; content: string; proxied?: boolean; meta?: { read_only?: boolean; origin_worker_id?: string } }[] = [];
let resendFails = false;
/** Custom hostnames Cloudflare refuses to create */
const failHostname = new Set<string>();
/** Runs while Cloudflare makes a custom hostname (something else happens meanwhile) */
let whileMaking: (() => void) | null = null;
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
/** Names that serve a site elsewhere now (an A record not ours) */
const servedAt = new Map<string, string>();
/** CNAME answers (a move's _acme-challenge record; a switched name) */
const cnameAnswers = new Map<string, string>();
/** The nameservers of example.com in DNS (null: the real ones, Cloudflare's) */
let nsOverride: string[] | null = null;
/** When each record at the founder's zone changed (Connect with Cloudflare) */
const dnsChanges: { at: number; name: string; content: string }[] = [];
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
    if (qt === "NS" && nsOverride && qn === "example.com") return dnsJson(nsOverride.map((n) => ({ name: qn + ".", type: 2, data: n + "." })));
    if (qt === "TXT" && txtAnswers.has(qn)) return dnsJson([{ name: qn + ".", type: 16, data: `"${txtAnswers.get(qn)}"` }]);
    if (wildcardAsAddresses && qn.endsWith(".example.com") && !qn.startsWith("_") && (qt === "A" || qt === "AAAA")) {
      const ips = qt === "A" ? wildcardAsAddresses.a : wildcardAsAddresses.aaaa;
      return dnsJson(ips.map((ip) => ({ name: qn + ".", type: qt === "A" ? 1 : 28, data: ip })));
    }
    if (wildcardDns && qn.endsWith(".example.com") && !qn.startsWith("_") && (qt === "A" || qt === "AAAA")) {
      if (ownRecordNames.has(qn)) return dnsJson(qt === "A" ? [{ name: qn + ".", type: 1, data: "192.0.2.55" }] : []);
      return dnsJson([{ name: qn + ".", type: 5, data: "fallback.openpolsia.com." }]);
    }
    // A site that's live elsewhere (move without downtime) only where a test
    // says so: else the example.com names serve nothing (the usual flow)
    if (/(^|\.)example\.com$/.test(qn) && !qn.startsWith("_") && ["A", "AAAA", "CNAME"].includes(qt) && !(apexPointsToUs && qn === "example.com")) {
      if (servedAt.has(qn)) return dnsJson(qt === "A" ? [{ name: qn + ".", type: 1, data: servedAt.get(qn)! }] : []);
      if (cnameAnswers.has(qn)) return dnsJson([{ name: qn + ".", type: 5, data: cnameAnswers.get(qn)! + "." }]);
      if (!wildcardDns && !wildcardAsAddresses) return dnsJson([]);
    }
    if (qt === "CNAME" && cnameAnswers.has(qn)) return dnsJson([{ name: qn + ".", type: 5, data: cnameAnswers.get(qn)! + "." }]);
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
    return j({ access_token: "cf_tok_SECRET", token_type: "bearer", expires_in: 3600 });
  }
  const saas = url.match(/^https:\/\/api\.cloudflare\.com\/client\/v4\/zones\/saaszone\/custom_hostnames(?:\/([^?]+))?/);
  if (saas) {
    if (method === "POST") {
      const b = JSON.parse(body);
      if (failHostname.has(b.hostname)) return j({ success: false, errors: [{ code: 1000, message: "internal error" }] }, 500);
      whileMaking?.();
      const id = "ch" + nextId++;
      hostnames.set(id, { hostname: b.hostname, status: "pending", ssl: "pending_validation", method: b.ssl?.method });
      const v: any = cfView(id);
      if (postWithoutRecords) v.ssl = { status: v.ssl.status, method: v.ssl.method };
      return j({ success: true, result: v });
    }
    const h = hostnames.get(saas[1] || "");
    if (!h) return j({ success: false, errors: [{ code: 1436, message: "not found" }] }, 404);
    if (method === "DELETE") {
      hostnames.delete(saas[1]);
      return j({ success: true, result: { id: saas[1] } });
    }
    if (method === "PATCH") {
      const b = JSON.parse(body);
      if (b.ssl?.method) h.method = b.ssl.method;
      cfCheck(h);
    }
    return j({ success: true, result: cfView(saas[1]) });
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
    if (rec && method === "PUT") {
      // In place (the replace of Connect with Cloudflare): the same id, ours now
      const target = cfRecords.find((r) => r.id === rec[1]);
      if (!target) return j({ success: false, errors: [{ code: 81044, message: "Record does not exist." }] }, 404);
      if (target.meta?.read_only || refuseDelete.has(rec[1])) {
        return j({ success: false, errors: [{ code: 9109, message: "This DNS record is read-only: it is managed by a Worker custom domain." }] }, 400);
      }
      const b = JSON.parse(body);
      if (b.content === "fallback.openpolsia.com" && failCreate.has(b.name)) return j({ success: false, errors: [{ code: 81053, message: "exists" }] }, 400);
      if (b.content === "fallback.openpolsia.com" && failCreateWith.has(b.name)) return j({ success: false, errors: [{ code: 81057, message: failCreateWith.get(b.name) }] }, 400);
      Object.assign(target, b, { id: target.id, meta: undefined });
      dnsChanges.push({ at: Date.now(), name: b.name, content: b.content });
      return j({ success: true, result: target });
    }
    if (rec && method === "POST") {
      const b = JSON.parse(body);
      if (b.content === "fallback.openpolsia.com" && failCreate.has(b.name)) return j({ success: false, errors: [{ code: 81053, message: "exists" }] }, 400);
      if (b.content === "fallback.openpolsia.com" && failCreateWith.has(b.name)) return j({ success: false, errors: [{ code: 81057, message: failCreateWith.get(b.name) }] }, 400);
      if (cfRecords.some((r) => r.name === b.name && r.meta?.read_only && ["A", "AAAA", "CNAME"].includes(r.type))) {
        return j({ success: false, errors: [{ code: 81053, message: "An A, AAAA, or CNAME record with that host already exists. It is read only." }] }, 400);
      }
      cfRecords.push({ id: "r" + nextId++, ...b });
      dnsChanges.push({ at: Date.now(), name: b.name, content: b.content });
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
  // Company B (another founder) and another company of the first founder (active = 0: an old slot flag, no effect)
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
  ok(r.data.domain?.bare?.possible && r.data.domain?.bare?.hostname === "example.com", "bare domain is part of it");
  ok(r.data.domain?.provider?.key !== "cloudflare" || (r.data.domain?.bare?.added && !!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'example.com' AND primary_hostname = 'www.example.com'`).get()), "the bare domain is set up together with www (no extra step)");
  ok(r.data.domain?.guide?.table?.some((x: any) => x.fqdn === "example.com") && r.data.domain?.guide?.steps?.length <= 4 && !/Also make/.test(JSON.stringify(r.data.domain?.guide)), "one table with www and the bare domain, at most 4 steps");
  ok(r.data.cloudflare === true, "Connect with Cloudflare shown");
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

  console.log("\n# live email");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "www.example.com" });
  const id = [...hostnames.entries()].find(([, h]) => h.hostname === "www.example.com")![0];
  hostnames.set(id, { hostname: "www.example.com", status: "active", ssl: "active" });
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(60000)}'`);
  r = await call("GET", "/api/company/c1/domains/site/production/status");
  ok(r.data.domain?.live === true && r.data.domain?.stage === "live", "status: live");
  sent = emails();
  ok(sent.length === 3 && sent[2].subject === "www.example.com is live" && sent[2].to[0] === "founder@example.org", "live email to the founder");
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(DAY)}'`);
  await call("GET", "/api/company/c1/domains/site/production/status");
  await checkPendingDomains(env);
  ok(emails().length === 3, "live email only once");
  r = await call("DELETE", "/api/company/c1/domains/site/production");
  ok(r.status === 200 && !(await getAppDomain(DB, "c1", "site")), "remove");

  console.log("\n# Connect with Cloudflare");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });
  sessionUser = { id: "u1", email: "founder@example.org" };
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
  r = await call("GET", "/api/domains/cloudflare/pending?state=" + encodeURIComponent(rstate));
  ok(r.data.conflicts?.length === 2 && r.data.conflicts.some((c: any) => c.content === "old-host.wixdns.net") && !JSON.stringify(r.data).includes("cf_tok"), "replace info lists what's there (A and CNAME, not MX), no token");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: rstate, replace: true });
  ok(r.data.result === "done", "replace: done");
  ok(!cfRecords.some((x) => x.content === "old-host.wixdns.net" || x.content === "192.0.2.10") && cfRecords.some((x) => x.id === "mx1"), "old A/CNAME replaced, MX kept");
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
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: liveNs }];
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

  console.log("\n# Names on a Worker: one line in the panel (we never change a Worker)");
  const stNow = (await call("GET", "/api/company/c1/domains/site/production/status")).data.domain;
  const panelFor = (notice: unknown) => win.renderDomainPanel({ id: "dpw", company: "c1", app: "site", env: "production", status: stNow, eligible: true, cf: true, copy: {}, seq: 0, notice });
  const workerLine = panelFor({ code: "worker_domain", state: "x".repeat(43), locked: ["www.example.com", "example.com"] });
  ok(
    workerLine.includes("Remove the Worker&#39;s custom domain www.example.com and example.com in Cloudflare, then Try again.") && workerLine.includes('data-dp="cf-again"') && !workerLine.includes("cf-find"),
    "worker_domain: one line and Try again"
  );
  const bareLine = panelFor({ code: "worker_bare", state: "x".repeat(43), locked: ["example.com"] });
  ok(bareLine.includes("Done for " + stNow.hostname + ". Remove the Worker&#39;s custom domain example.com in Cloudflare, then Try again."), "worker_bare: www done, the bare domain's line");
  ok(!JSON.stringify(log).includes("/workers/"), "the Workers API is never called");
  sqlite.exec(`DELETE FROM domain_oauth_state`);
  cfRecords = [];

  console.log("\n# Read-only, said only in Cloudflare's refusal (no meta on the record)");
  await reconnect();
  cfRecords = [{ id: "ro1", type: "A", name: "www.example.com", content: "192.0.2.40" }];
  refuseDelete.add("ro1");
  rs = await replaceState();
  ok(rs.code === "replace", "looks like an ordinary record: asks first");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: rs.state, replace: true });
  ok(r.data.result === "worker_domain" && !!r.data.state && cfRecords.some((x) => x.id === "ro1"), "the DELETE is refused as read-only: worker_domain, the record still there");
  refuseDelete.clear();
  r = await call("POST", "/api/domains/cloudflare/retry", { state: r.data.state });
  ok(r.data.result === "replace", "Try again after removing it from the Worker: asks again");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: r.data.state, replace: true });
  ok(r.data.result === "done" && !cfRecords.some((x) => x.content === "192.0.2.40"), "then done");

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

  console.log("\n# Try again only while the company is still there (as start)");
  await reconnect();
  cfRecords = [];
  failCreateWith.set("www.example.com", "temporary");
  rs = await replaceState();
  failCreateWith.clear();
  const revokes = () => log.filter((l) => l.url === "https://dash.cloudflare.com/oauth2/revoke").length;
  let rev = revokes();
  sqlite.exec(`UPDATE "company" SET id = 'c1-gone' WHERE id = 'c1'`);
  r = await call("POST", "/api/domains/cloudflare/retry", { state: rs.state });
  sqlite.exec(`UPDATE "company" SET id = 'c1' WHERE id = 'c1-gone'`);
  ok(r.data.result === "expired" && revokes() === rev + 1 && !sqlite.prepare(`SELECT 1 FROM domain_oauth_state`).get(), "company gone: refused, token revoked, state gone");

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


  console.log("\n# the openpolsia.app address of an app with an active own domain");
  sqlite.exec(`DELETE FROM custom_domain WHERE company_id = 'c2'`);
  const ownRow = (hostname: string, appEnv: string, status: string) =>
    sqlite
      .prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES (?, 'c2', 'site', ?, 'tok', ?, ?, ?, ?, ?, ?)`)
      .run(hostname, appEnv, now(), "cf-" + hostname, status, status === "active" ? "active" : "pending_validation", now(), now());
  ownRow("www.otherco.example", "production", "pending");
  const liveHost = parseAppHost("site--otherco.openpolsia.app")!;
  let t = await resolveAppHost(new Request("https://site--otherco.openpolsia.app/menu?x=1"), env, liveHost);
  ok(t instanceof Response && t.headers.get("location") === "https://otherco.openpolsia.app/menu?x=1", "pending: site--<slug> goes to the subdomain as before");
  ok(Object.keys(await activeOwnDomains(env.DB, "c2")).length === 0, "pending: no active own domain");
  sqlite.exec(`UPDATE custom_domain SET status = 'active', ssl_status = 'active' WHERE hostname = 'www.otherco.example'`);
  t = await resolveAppHost(new Request("https://site--otherco.openpolsia.app/menu?x=1"), env, liveHost);
  ok(!(t instanceof Response) && t.ownHost === "www.otherco.example" && t.env === "production", "active: the target says where visitors go (the edge redirects, kept with the host)");
  ownRow("preview.otherco.example", "preview", "active");
  t = await resolveAppHost(new Request("https://site--preview-abcdefgh12--otherco.openpolsia.app/"), env, parseAppHost("site--preview-abcdefgh12--otherco.openpolsia.app")!);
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
  ok((await ownLive()) === undefined, "Cloudflare not read for over 6 hours: no longer trusted, the openpolsia.app address serves");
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
  t = await resolveAppHost(new Request("https://site--otherco.openpolsia.app/menu?x=1"), env, liveHost);
  ok(t instanceof Response && t.headers.get("location") === "https://otherco.openpolsia.app/menu?x=1", "the openpolsia.app address serves the website again");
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
  await quietUnderWildcard();
  await liveEmailsTogether();
  await moveWithoutDowntime();
  await staleUnderV3();
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
}
/** The ticks on the domain page, one Connect with Cloudflare for all of
 *  them, "*" and the AI's assignDomain (example.com is on Cloudflare's
 *  nameservers, as the internet sees it). */
async function ticksAndWildcard() {
  const fresh = () => {
    for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap"]) sqlite.exec(`DELETE FROM ${t}`);
    sqlite.exec(`DELETE FROM domain_history`);
    cfRecords = [];
    wildcardDns = false;
    ownRecordNames.clear();
    txtAnswers.clear();
  };
  sqlite.exec(`UPDATE user_billing SET subscription_status = 'active'`);
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id IN ('c1', 'c2')`);
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: (await findZone("example.com")).nameservers }];
  tokenExpired = false;
  failListWith = "";
  failCreate.clear();
  failCreateWith.clear();
  refuseDelete.clear();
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
  sqlite.exec(`INSERT INTO daily_cap (day, kind, n) VALUES ('${new Date().toISOString().slice(0, 10)}', 'domain_connect:c1', ${DOMAIN_CONNECTS_PER_DAY})`);
  r = await setup({ domain: "example.com", www: true });
  ok(r.status === 200 && rows().length === 0 && new RegExp(`${DOMAIN_CONNECTS_PER_DAY} times today`).test((r.data.errors || []).join()), "connects a day per company are limited (Cloudflare's shared rate limit), also on the dashboard");
  fresh();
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
  {
    const p: any = await setupDomain(env, "c1", "site", "test.example.com", { www: true, bare: true }, { env: "preview" });
    ok(p.ok && rows().join() === "test.example.com:site:preview" && aliases().length === 0, "setupDomain env preview: only test.example.com, for the preview: " + rows().join());
    const b: any = await setupDomain(env, "c1", "site", "example.com", { www: true, bare: true }, { env: "preview" });
    ok(!b.ok && /Give a subdomain for the preview/.test(b.error) && rows().length === 1, "env preview with the bare domain: refused (" + b.error + ")");
  }
  fresh();
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, zone, created_at, updated_at) VALUES ('www.example.com', 'c1', 'site', 'production', 't', '${now()}', 'example.com', '${now()}', '${now()}')`);
  let a = await assignSubdomain(env, "c1", "shop", "production", "shop.example.com", { dashboardUrl: "https://openpolsia.com/dashboard/c1/domain" });
  ok(!a.ok && /setupDomain with domain "example\.com", wildcard true/.test(a.error), "no * yet: the AI turns it on with setupDomain (" + (!a.ok && a.error) + ")");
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
  const mainOf = (app: string) => (sqlite.prepare(`SELECT hostname FROM custom_domain WHERE company_id = 'c1' AND app_name = ? AND env = 'production' AND is_primary = 1`).all(app) as any[]).map((x) => x.hostname).join();
  ok(a.ok && a.main === "shop.example.com" && mainOf("shop") === "shop.example.com" && !!sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'store.example.com'`).get(), "the app has a domain already: the new one is added next to it, the first stays main");
  a = await assignSubdomain(env, "c1", "shop", "production", "new.example.com", { replace: true });
  ok(
    a.ok && a.main === "new.example.com" && mainOf("shop") === "new.example.com" && !sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'shop.example.com'`).get() && !!sqlite.prepare(`SELECT 1 FROM custom_domain WHERE hostname = 'store.example.com'`).get(),
    "replace: new.example.com is main, shop.example.com (main before) released, store.example.com stays"
  );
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
  ok(/setupDomain|assignDomain/.test(ai.subdomains || ""), "checkDomain tells the AI where it can assign: " + ai.subdomains);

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
  cfZones = [{ id: "zone1", name: "example.com", status: "active", name_servers: (await findZone("example.com")).nameservers }];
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

  console.log("\n# B4: replace: the app's main address, also one the founder set up; never another app's or company's");
  fresh();
  await setup("c1", { domain: "example.com", www: true, wildcard: true });
  wildcardDns = true;
  await check("c1");
  const has = (h: string) => (sqlite.prepare(`SELECT app_name, is_primary FROM custom_domain WHERE hostname = ?`).get(h) as any) || null;
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, zone, created_at, updated_at, is_primary) VALUES ('booking.example.com', 'c1', 'shop', 'production', 't', '${now()}', 'example.com', '${now()}', '${now()}', 1)`);
  sqlite.exec(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, created_at, updated_at) VALUES ('alias.example.com', 'booking.example.com', 'c1', '${now()}', '${now()}')`);
  // Refused: the app keeps its address
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, created_at, updated_at) VALUES ('theirs.example.com', 'c2', 'shop', 'production', 't', '${now()}', '${now()}', '${now()}')`);
  for (const [h, why] of [["www.example.com", /connected to your website/], ["theirs.example.com", /another company/]] as const) {
    const no = await assignSubdomain(env, "c1", "shop", "production", h, { replace: true });
    ok(!no.ok && why.test(no.error) && !!has(h) && !!has("booking.example.com")?.is_primary, `${h} isn't this app's: refused, shop keeps booking.example.com (${!no.ok && no.error})`);
  }
  ok(has("www.example.com")?.app_name === "site", "the website keeps www.example.com");
  // Cloudflare doesn't make the new one: the old one stays and serves
  failHostname.add("store.example.com");
  let a = await assignSubdomain(env, "c1", "shop", "production", "store.example.com", { replace: true });
  failHostname.clear();
  ok(
    a.ok && a.main === "booking.example.com" && /^Nothing: booking\.example\.com stays the main address/.test(a.replaced || "") && has("booking.example.com")?.is_primary === 1 && has("store.example.com")?.is_primary === null,
    "the new address isn't made at Cloudflare: the old one stays, as the main one (" + (a.ok && a.replaced) + ")"
  );
  // It moved while Cloudflare made the new one: it stays, with what sends visitors on to it
  for (const [to, back, what] of [
    ["company_id = 'c2'", "company_id = 'c1'", "another company"],
    ["app_name = 'blog'", "app_name = 'shop'", "another app"],
    ["env = 'preview'", "env = 'production'", "the preview"],
  ]) {
    sqlite.exec(`DELETE FROM custom_domain WHERE hostname = 'store.example.com'`);
    whileMaking = () => sqlite.exec(`UPDATE custom_domain SET ${to} WHERE hostname = 'booking.example.com'`);
    a = await assignSubdomain(env, "c1", "shop", "production", "store.example.com", { replace: true });
    whileMaking = null;
    ok(
      a.ok && a.main === "store.example.com" && a.replaced === "booking.example.com moved meanwhile: it stays where it is now." && !!has("booking.example.com") && !!sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'alias.example.com'`).get(),
      `the old one moved to ${what} meanwhile: not removed (${a.ok ? a.replaced : a.error})`
    );
    sqlite.exec(`DELETE FROM custom_domain WHERE hostname = 'store.example.com'`);
    sqlite.exec(`UPDATE custom_domain SET ${back}, is_primary = 1 WHERE hostname = 'booking.example.com'`);
  }
  a = await assignSubdomain(env, "c1", "shop", "production", "store.example.com", { replace: true });
  ok(
    a.ok && a.main === "store.example.com" && !has("booking.example.com") && !sqlite.prepare(`SELECT 1 FROM domain_alias WHERE hostname = 'alias.example.com'`).get() &&
      a.replaced === 'It replaced booking.example.com and alias.example.com: visitors there now get an error page, no redirect. The new address can take a few minutes before it works. setupDomain {app: "shop", domain: "booking.example.com", primary: true} puts booking.example.com back as the main address.',
    "one the founder set up: replaced, and the answer says what went and how it comes back (" + (a.ok ? a.replaced : a.error) + ")"
  );
  const again = await setupDomain(env, "c1", "shop", "booking.example.com", { www: true, bare: true }, { primary: true });
  ok(again.ok && !again.errors.length && !!has("booking.example.com")?.is_primary && !!(sqlite.prepare(`SELECT verified_at FROM custom_domain WHERE hostname = 'booking.example.com'`).get() as any).verified_at && !!has("store.example.com"), "that call puts it back as the main address, with no proof to give");
  a = await assignSubdomain(env, "c1", "shop", "production", "shop.example.com");
  ok(a.ok && a.main === "booking.example.com" && a.replaced === undefined, "without replace: added next to it");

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
  const newMail = log.filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed).slice(mailsBefore).map((l) => JSON.parse(l.body));
  const mail = newMail.filter((x) => x.subject !== "*.example.com is live");
  ok(mail.length === 1 && JSON.stringify(mail[0].to).includes("other@example.org") && mail[0].text.includes("login.example.com"), "B's founder gets an email naming it");
  ok(newMail.filter((x) => x.subject === "*.example.com is live" && JSON.stringify(x.to).includes("founder@example.org")).length === 1, "A's founder: one email that * is live");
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
  sqlite.exec(`UPDATE "company" SET id = 'c1-gone' WHERE id = 'c1'`);
  const failed = await assignSubdomain(env, "c1", "blog", "production", "blog.example.com");
  sqlite.exec(`UPDATE "company" SET id = 'c1' WHERE id = 'c1-gone'`);
  ok(!failed.ok && capN() === 5, "an address that isn't made (company gone meanwhile) is given back to the cap");
  fresh();
  as("c1");
}

/** No "is live" email per address under the company's own live "*" (only
 *  marked, IndexNow still told); one email when "*" itself goes live. */
async function quietUnderWildcard() {
  for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap", "domain_history"]) sqlite.exec(`DELETE FROM ${t}`);
  cfRecords = [];
  wildcardDns = false;
  wildcardAsAddresses = null;
  ownRecordNames.clear();
  txtAnswers.clear();
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id IN ('c1', 'c2')`);
  const start = log.length; // earlier sections sent "www.example.com is live" too
  const mails = () => log.slice(start).filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed && l.body).map((l) => JSON.parse(l.body)).filter((b) => b.to);
  const told: string[] = [];
  const quietEnv = { ...env, COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => ({ appDomainLive: async (app: string) => (told.push(id + ":" + app), 0) }) } };
  const wild = (zone: string, company: string, live: boolean) =>
    sqlite.exec(`INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, dns_ok_at, seen_at, created_at, updated_at)
      VALUES ('${zone}', '${company}', 't', '${now()}', 'txt', ${live ? `'${now()}'` : "NULL"}, ${live ? `'${now()}'` : "NULL"}, '${now()}', '${now()}')`);
  const addr = (hostname: string, company: string, app: string, domainEnv = "production", setup = "wildcard") =>
    sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, setup_method, active_at, created_at, updated_at)
      VALUES ('${hostname}', '${company}', '${app}', '${domainEnv}', 't', '${now()}', 'ch_${hostname}', 'active', 'active', ${setup ? `'${setup}'` : "NULL"}, '${now()}', '${now()}', '${now()}')`);
  const rowOf = (h: string) => sqlite.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).get(h) as any;
  const liveMails = (h: string) => mails().filter((m) => m.subject === `${h} is live`).length;
  wild("example.com", "c1", true);
  wild("example.net", "c2", true); // another company's live "*"
  wild("example.io", "c1", false); // c1's "*" that isn't live

  console.log("\n# no live email per address under the company's live *");
  addr("shop.example.com", "c1", "shop");
  await maybeEmailLive(quietEnv, rowOf("shop.example.com"));
  ok(liveMails("shop.example.com") === 0 && !!rowOf("shop.example.com").live_emailed_at, "assigned under * (assignDomain): no email, marked as told");
  ok(told.includes("c1:shop"), "IndexNow still told about the live domain");
  addr("blog.example.com", "c1", "blog", "production", ""); // connected on the domain page, not by assignDomain
  await maybeEmailLive(quietEnv, rowOf("blog.example.com"));
  ok(liveMails("blog.example.com") === 0 && !!rowOf("blog.example.com").live_emailed_at, "connected on the domain page, under the live *: no email either");
  addr("shop-preview.example.com", "c1", "shop", "preview");
  await maybeEmailLive(quietEnv, rowOf("shop-preview.example.com"));
  ok(liveMails("shop-preview.example.com") === 0 && !!rowOf("shop-preview.example.com").live_emailed_at, "a preview address under *: no email");
  addr("home.example.com", "c1", "site");
  await maybeEmailLive(quietEnv, rowOf("home.example.com"));
  ok(liveMails("home.example.com") === 0 && !!rowOf("home.example.com").live_emailed_at, "the website under *: as any app, no email");
  addr("docs.example.com", "c1", "docs");
  sqlite.exec(`UPDATE custom_domain SET active_at = '${ago(60_000)}' WHERE hostname = 'docs.example.com'`);
  await checkPendingDomains(quietEnv);
  ok(liveMails("docs.example.com") === 0 && !!rowOf("docs.example.com").live_emailed_at, "the cron (just live): no email, marked, so it isn't tried again");
  // The cron read the "*" rows again in real DNS: live again as they were
  sqlite.exec(`UPDATE domain_wildcard SET dns_ok_at = seen_at`);

  console.log("\n# the live email as before");
  // (www first: with the zone's own email sent first, www.<zone> would only be marked: liveEmailsTogether)
  const cases: [string, string, string, string][] = [
    ["www.example.com", "c1", "web", "www of the zone"],
    ["example.com", "c1", "api", "the zone itself"],
    ["shop.example.org", "c1", "store", "a zone without *"],
    ["shop.example.io", "c1", "cart", "under the company's * that isn't live"],
    ["shop.example.net", "c1", "deals", "under another company's live *"],
  ];
  for (const [h, c, app, why] of cases) {
    addr(h, c, app, "production", "");
    await maybeEmailLive(quietEnv, rowOf(h));
    ok(liveMails(h) === 1, `${why} (${h}): live email`);
  }

  console.log('\n# one email when "*" itself goes live');
  sqlite.exec(`DELETE FROM domain_wildcard`);
  const before = mails().length;
  wildcardDns = true;
  sqlite.exec(`INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at) VALUES ('example.com', 'c1', 't', '${now()}', 'new', '${now()}', '${now()}')`);
  const w = await checkWildcard(quietEnv, await getWildcard(DB, "example.com", "c1") as any, true);
  ok(w.dns_ok_at && w.seen_at, "* seen: live");
  await checkWildcard(quietEnv, (await getWildcard(DB, "example.com", "c1")) as any, true);
  const m = mails().slice(before);
  ok(m.length === 1 && m[0].subject === "*.example.com is live" && JSON.stringify(m[0].to).includes("founder@example.org") && m[0].text.includes("by themselves"), "one email: " + m[0]?.subject);
  wildcardDns = false;
}

/** Fewer "is live" emails: a domain and its www in one, a company's
 *  domains of one cron pass in one, and nothing sent twice. */
async function liveEmailsTogether() {
  for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap", "domain_history"]) sqlite.exec(`DELETE FROM ${t}`);
  cfRecords = [];
  wildcardDns = false;
  wildcardAsAddresses = null;
  ownRecordNames.clear();
  txtAnswers.clear();
  resendFails = false;
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id IN ('c1', 'c2')`);
  const start = log.length;
  const mails = () => log.slice(start).filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed && l.body).map((l) => JSON.parse(l.body)).filter((b) => b.to);
  const told: string[] = [];
  const liveEnv = { ...env, COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => ({ appDomainLive: async (app: string) => (told.push(id + ":" + app), 0) }) } };
  const addr = (hostname: string, company: string, app: string, o: { live?: boolean; at?: string; domainEnv?: string } = {}) => {
    const live = o.live !== false;
    sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, active_at, created_at, updated_at)
      VALUES ('${hostname}', '${company}', '${app}', '${o.domainEnv || "production"}', 't', '${now()}', 'ch_${hostname}', '${live ? "active" : "pending"}', '${live ? "active" : "pending_validation"}',
      ${live ? `'${o.at || now()}'` : "NULL"}, '${now()}', '${now()}')`);
  };
  const goLive = (hostname: string) => sqlite.exec(`UPDATE custom_domain SET status = 'active', ssl_status = 'active', active_at = '${now()}' WHERE hostname = '${hostname}'`);
  const rowOf = (h: string) => sqlite.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).get(h) as any;
  const marked = (...hs: string[]) => hs.every((h) => !!rowOf(h).live_emailed_at);

  console.log("\n# apex + www: one email");
  addr("example.com", "c1", "site");
  addr("www.example.com", "c1", "www"); // a small redirect app
  await maybeEmailLive(liveEnv, rowOf("example.com"));
  await maybeEmailLive(liveEnv, rowOf("www.example.com"));
  let m = mails();
  ok(m.length === 1 && m[0].subject === "example.com is live", "one email: " + m.map((x) => x.subject).join(" | "));
  ok(m[0]?.text.includes("https://example.com\nhttps://www.example.com") && m[0]?.text.includes("Both work"), "it names both addresses");
  ok(marked("example.com", "www.example.com"), "both marked as told");
  ok(told.includes("c1:site") && told.includes("c1:www"), "IndexNow told for both apps");

  console.log("\n# www first, then apex: one email");
  addr("example.org", "c1", "org", { live: false });
  addr("www.example.org", "c1", "org-www");
  await maybeEmailLive(liveEnv, rowOf("www.example.org"));
  ok(mails().length === 1 && !rowOf("www.example.org").live_emailed_at, "www live, its bare domain still pending: no email yet, not marked");
  goLive("example.org");
  await maybeEmailLive(liveEnv, rowOf("example.org"));
  m = mails().slice(1);
  ok(m.length === 1 && m[0].subject === "example.org is live" && m[0].text.includes("https://www.example.org"), "the bare domain's email names the www too: " + m.map((x) => x.subject).join(" | "));
  ok(marked("example.org", "www.example.org"), "both marked");

  console.log("\n# www after the apex's email: marked, no email");
  addr("example.io", "c1", "io");
  await maybeEmailLive(liveEnv, rowOf("example.io"));
  addr("www.example.io", "c1", "io-www");
  await maybeEmailLive(liveEnv, rowOf("www.example.io"));
  m = mails().slice(2);
  ok(m.length === 1 && m[0].subject === "example.io is live" && marked("www.example.io"), "one email (the bare domain's), the www marked: " + m.map((x) => x.subject).join(" | "));

  console.log("\n# www waits only so long, and only for its own company's bare domain");
  addr("example.dev", "c1", "dev", { live: false });
  addr("www.example.dev", "c1", "dev-www", { at: ago(2 * 86_400_000 - 30 * 60_000) });
  await maybeEmailLive(liveEnv, rowOf("www.example.dev"));
  addr("example.app", "c2", "site", { live: false });
  addr("www.example.app", "c1", "app-www");
  await maybeEmailLive(liveEnv, rowOf("www.example.app"));
  m = mails().slice(3);
  ok(m.map((x) => x.subject).join(" | ") === "www.example.dev is live | www.example.app is live", "near the end of the window, and next to another company's bare domain: the www alone (" + m.map((x) => x.subject).join(" | ") + ")");

  console.log("\n# a company's domains in one cron pass: one email");
  sqlite.exec(`DELETE FROM custom_domain`);
  const before = mails().length;
  addr("shop.example.net", "c1", "shop", { at: ago(5 * 60_000) });
  addr("blog.example.net", "c1", "blog", { at: ago(4 * 60_000) });
  addr("example.net", "c1", "site", { at: ago(3 * 60_000) });
  addr("www.example.net", "c1", "www", { at: ago(3 * 60_000) });
  addr("shop-preview.example.net", "c1", "shop", { at: ago(2 * 60_000), domainEnv: "preview" });
  addr("other.example.net", "c2", "site", { at: ago(60_000) }); // another company: its own email
  await checkPendingDomains(liveEnv);
  m = mails().slice(before);
  const mine = m.filter((x) => JSON.stringify(x.to).includes("founder@example.org"));
  ok(m.length === 2 && mine.length === 1, "one email per company: " + m.map((x) => x.subject).join(" | "));
  ok(mine[0]?.subject === "4 domains are live", "subject counts the domains (the www goes with its domain): " + mine[0]?.subject);
  const text: string = mine[0]?.text || "";
  for (const line of [
    "https://shop.example.net: the shop app",
    "https://blog.example.net: the blog app",
    "https://example.net: the website",
    "https://www.example.net: the www app",
    "https://shop-preview.example.net: the shop app's preview",
  ])
    ok(text.includes(line), "lists " + line);
  ok(m.find((x) => x !== mine[0])?.subject === "other.example.net is live", "the other company: its own one-domain email");
  ok(marked("shop.example.net", "blog.example.net", "example.net", "www.example.net", "shop-preview.example.net", "other.example.net"), "every row marked as told");

  console.log("\n# nothing sent twice");
  const sentSoFar = mails().length;
  await checkPendingDomains(liveEnv);
  for (const h of ["shop.example.net", "example.net", "www.example.net", "other.example.net"]) await maybeEmailLive(liveEnv, rowOf(h));
  ok(mails().length === sentSoFar, "the next pass and the founder's own checks: no email");
  addr("a.example.net", "c1", "a", { at: ago(60_000) });
  addr("b.example.net", "c1", "b", { at: ago(60_000) });
  resendFails = true;
  await checkPendingDomains(liveEnv);
  resendFails = false;
  ok(mails().length === sentSoFar && !rowOf("a.example.net").live_emailed_at && !rowOf("b.example.net").live_emailed_at, "a failed send: both claims given back");
  await checkPendingDomains(liveEnv);
  await checkPendingDomains(liveEnv);
  m = mails().slice(sentSoFar);
  ok(m.length === 1 && m[0].subject === "2 domains are live" && marked("a.example.net", "b.example.net"), "sent once by the next pass: " + m.map((x) => x.subject).join(" | "));
  sqlite.exec(`DELETE FROM custom_domain`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

/** Move without downtime (domain-move.ts): an address that still serves a
 *  site elsewhere gets its hostname and certificate before the switch. */
async function moveWithoutDowntime() {
  for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap", "domain_history"]) sqlite.exec(`DELETE FROM ${t}`);
  cfRecords = [];
  wildcardDns = false;
  wildcardAsAddresses = null;
  apexPointsToUs = false;
  ownRecordNames.clear();
  txtAnswers.clear();
  servedAt.clear();
  cnameAnswers.clear();
  saasOnCloudflare = false;
  sessionUser = { id: "u1", email: "founder@example.org" };
  sqlite.exec(`UPDATE "company" SET active = 1 WHERE id IN ('c1', 'c2')`);
  const start = log.length;
  const since = () => log.slice(start);
  const patches = (from = start) => log.slice(from).filter((l) => l.method === "PATCH" && l.url.includes("/saaszone/custom_hostnames/"));
  const liveMails = (h: string) => since().filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed && l.body && JSON.parse(l.body).subject === `${h} is live`).length;
  const rowOf = (h: string) => sqlite.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).get(h) as any;
  const aliasOf = (h: string) => sqlite.prepare(`SELECT * FROM domain_alias WHERE hostname = ?`).get(h) as any;
  const status = async (app = "site") => (await call("GET", `/api/company/c1/domains/${app}/production/status?force=1`)).data.domain;
  // Each status check may read Cloudflare again (not throttled for the test)
  const unthrottle = () => {
    sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(60_000)}', dns_checked_at = NULL`);
    sqlite.exec(`UPDATE domain_alias SET updated_at = '${ago(60_000)}'`);
  };
  const created = (h: string) => since().filter((l) => l.method === "POST" && l.url.endsWith("/saaszone/custom_hostnames") && JSON.parse(l.body).hostname === h);

  console.log("\n# move: the usual flow stays for an address that serves nothing");
  let r = await call("POST", "/api/company/c1/domains/shop/production/connect", { hostname: "fresh.example.com" });
  ok(r.status === 200 && !rowOf("fresh.example.com").move && !r.data.domain.move, "nothing served there: no move");
  ok(r.data.domain.guide.records?.[0]?.value === "fallback.openpolsia.com" && r.data.domain.stageLabel && !/Step 1 of 2/.test(r.data.domain.stageLabel), "the usual steps: point the record");
  cnameAnswers.set("fresh.example.com", "fallback.openpolsia.com");
  unthrottle();
  await status("shop");
  const fresh = created("fresh.example.com");
  ok(fresh.length === 1 && JSON.parse(fresh[0].body).ssl.method === "http" && r.data.domain.live === false, "hostname made with HTTP validation (unchanged)");
  await call("DELETE", "/api/company/c1/domains/shop/production");
  cnameAnswers.clear();

  console.log("\n# move off Cloudflare: www and the bare domain serve a site elsewhere");
  nsOverride = ["ns1.example-dns.net", "ns2.example-dns.net"];
  servedAt.set("www.example.com", "192.0.2.80");
  servedAt.set("example.com", "192.0.2.80");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "example.com" });
  let d = r.data.domain;
  ok(r.status === 200 && rowOf("www.example.com").move === "waiting", "connect: www moves without downtime (move = waiting)");
  await call("POST", "/api/company/c1/domains/site/production/bare"); // "Use it too"
  ok(aliasOf("example.com")?.move === "waiting", "the bare domain moves with it");
  const wwwPost = created("www.example.com");
  ok(wwwPost.length === 1 && JSON.parse(wwwPost[0].body).ssl.method === "txt", "hostname made now, with TXT validation (before any record changes)");
  unthrottle();
  d = await status();
  ok(created("example.com").length === 1 && JSON.parse(created("example.com")[0].body).ssl.method === "txt", "the bare domain's hostname too");
  ok(d.move && d.move.step === "records" && /Step 1 of 2/.test(d.stageLabel) && !d.problem && d.badge === "action", "step 1: " + d.stageLabel);
  const names = (d.move?.records || []).map((x: any) => x.type + " " + x.fqdn).sort();
  ok(
    JSON.stringify(names) === JSON.stringify(["CNAME _acme-challenge.example.com", "CNAME _acme-challenge.www.example.com", "TXT _cf-custom-hostname.example.com", "TXT _cf-custom-hostname.www.example.com"]),
    "step 1: a certificate CNAME and a hostname TXT per address: " + names.join(", ")
  );
  ok(d.move.records.find((x: any) => x.fqdn === "_acme-challenge.www.example.com").value === dcvTarget("www.example.com"), "the certificate's record is the delegation CNAME (stable, not the rotating TXT token)");
  ok(d.move.changes.length === 2 && d.move.changes.every((x: any) => x.value === "fallback.openpolsia.com"), "step 2: the two records to change");
  ok(d.move.records.every((x: any) => x.seen === false) && !d.move.certReady, "nothing seen yet, padlock not ready");
  ok(!d.live && rowOf("www.example.com").status === "pending" && !rowOf("www.example.com").active_at, "not live");
  ok(!!(await aliasRedirect(env, "example.com", new URL("https://example.com/"))), "the bare domain is served already (only reached once its record points here)");
  const ai = await checkDomainForAi(DB, "c1", "site", "production");
  ok(JSON.stringify(ai).length > 0, "the AI's check works with a move");
  const stepsHtml = domainStepsPage(
    { hostname: d.hostname, live: false, stage: d.stage, stageLabel: d.stageLabel, guide: d.guide, text: "", checks: [], bare: null, move: d.move },
    "n"
  );
  ok(stepsHtml.includes("_acme-challenge") && stepsHtml.includes("Then change these records"), "the share page shows both steps");

  console.log("\n# move: records added, certificate and hostname ready before the switch");
  for (const h of ["www.example.com", "example.com"]) {
    cnameAnswers.set("_acme-challenge." + h, dcvTarget(h));
    txtAnswers.set("_cf-custom-hostname." + h, ownValue(h));
  }
  const p0 = log.length;
  unthrottle();
  d = await status();
  ok(patches(p0).length >= 2, "records seen: Cloudflare asked to check now (www and bare)");
  const www = rowOf("www.example.com");
  ok(www.ssl_status === "active" && JSON.parse(www.verification).cf_status === "active", "certificate issued and hostname active at Cloudflare");
  ok(www.status === "pending" && !www.active_at, "but held at pending in D1 until the switch");
  ok(d.move?.step === "switch" && d.move.certReady && d.move.hostReady && d.move.records.every((x: any) => x.seen) && d.stageLabel.includes("Step 2"), "step 2: " + d.stageLabel);
  ok(!d.live && liveMails("www.example.com") === 0, "no live email before the switch");
  ok(!(await activeOwnDomains(DB, "c1")).length, "not the app's address yet (no redirect from openpolsia.app)");
  const cfNow = [rowOf("www.example.com").cf_id, aliasOf("example.com").cf_id].map((x) => hostnames.get(x)!);
  ok(cfNow.length === 2 && cfNow.every((x) => x.status === "active" && x.ssl === "active"), "Cloudflare serves both names the moment their records point here (no gap)");

  console.log("\n# move: the switch");
  servedAt.clear();
  cnameAnswers.set("www.example.com", "fallback.openpolsia.com");
  cnameAnswers.set("example.com", "fallback.openpolsia.com");
  unthrottle();
  d = await status();
  ok(d.live && rowOf("www.example.com").move === "done" && rowOf("www.example.com").status === "active", "switched: live at once, move = done");
  ok(aliasOf("example.com").move === "done" && aliasOf("example.com").status === "active", "the bare domain too");
  ok(liveMails("www.example.com") === 1, "one live email");
  const red = await aliasRedirect(env, "example.com", new URL("https://example.com/x"));
  ok(red?.headers.get("location") === "https://www.example.com/x", "the bare domain redirects to www");
  unthrottle();
  await status();
  ok(liveMails("www.example.com") === 1, "live email only once");

  console.log("\n# move: certificate renewal after the switch");
  const id = rowOf("www.example.com").cf_id;
  hostnames.get(id)!.ssl = "pending_validation"; // a renewal waits for its TXT (the delegation was deleted)
  cnameAnswers.delete("_acme-challenge.www.example.com");
  const p1 = log.length;
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(2 * 3600_000)}'`);
  await recheckLiveDomains(env);
  const renew = patches(p1);
  ok(renew.length === 1 && JSON.parse(renew[0].body).ssl.method === "http", "the renewal is switched to HTTP validation (it points to us)");
  ok(hostnames.get(id)!.ssl === "active" && hostnames.get(id)!.method === "http", "renewed");
  hostnames.get(id)!.method = "txt";
  cnameAnswers.set("_acme-challenge.www.example.com", dcvTarget("www.example.com"));
  const p2 = log.length;
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(2 * 3600_000)}'`);
  await recheckLiveDomains(env);
  ok(patches(p2).length === 0, "a certificate that's fine is left alone (delegated renewals need nothing)");

  console.log("\n# a hostname Cloudflare marked moved, pointing to us again");
  hostnames.get(id)!.status = "moved";
  const savedCname = cnameAnswers.get("www.example.com");
  cnameAnswers.delete("www.example.com");
  const pm1 = log.length;
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(2 * 3600_000)}'`);
  await recheckLiveDomains(env);
  ok(patches(pm1).length === 0 && rowOf("www.example.com").status === "moved", "not pointing to us: left as moved, not asked again");
  cnameAnswers.set("www.example.com", savedCname ?? "fallback.openpolsia.com");
  const pm2 = log.length;
  sqlite.exec(`UPDATE custom_domain SET updated_at = '${ago(2 * 3600_000)}'`);
  await recheckLiveDomains(env);
  ok(patches(pm2).length === 1 && JSON.parse(patches(pm2)[0].body).ssl.method === "txt", "pointing to us again: Cloudflare is asked to check now, with the certificate's own method");
  ok(rowOf("www.example.com").status === "active", "served again");

  console.log("\n# a live bare domain (it redirects to www) marked moved, pointing to us");
  const bareId = aliasOf("example.com").cf_id;
  hostnames.get(bareId)!.status = "moved";
  const pa = log.length;
  sqlite.exec(`UPDATE domain_alias SET updated_at = '${ago(2 * 3600_000)}'`);
  await recheckLiveAliases(env);
  ok(patches(pa).length === 1 && aliasOf("example.com").status === "active", "the hourly recheck of live bare domains asks Cloudflare to check it again: served again");
  const pb = log.length;
  sqlite.exec(`UPDATE domain_alias SET updated_at = '${ago(2 * 3600_000)}'`);
  await recheckLiveAliases(env);
  ok(patches(pb).length === 0 && aliasOf("example.com").status === "active", "a live bare domain is read, not asked again");
  await call("DELETE", "/api/company/c1/domains/site/production");
  cnameAnswers.clear();
  txtAnswers.clear();
  nsOverride = null;

  console.log("\n# move on Cloudflare DNS: certificate first, hostname at the switch");
  saasOnCloudflare = true;
  servedAt.set("shop.example.com", "192.0.2.81");
  r = await call("POST", "/api/company/c1/domains/shop/production/connect", { hostname: "shop.example.com" });
  unthrottle();
  d = await status("shop");
  ok(d.move && d.move.cloudflareDns && d.move.records.length === 1 && d.move.records[0].type === "CNAME", "only the certificate's CNAME (Cloudflare can't pre-validate the hostname)");
  cnameAnswers.set("_acme-challenge.shop.example.com", dcvTarget("shop.example.com"));
  unthrottle();
  d = await status("shop");
  ok(d.move.certReady && d.move.step === "switch" && rowOf("shop.example.com").status === "pending", "certificate ready, step 2");
  servedAt.clear();
  cnameAnswers.set("shop.example.com", "fallback.openpolsia.com");
  const p3 = log.length;
  unthrottle();
  d = await status("shop");
  ok(patches(p3).length >= 1 && d.live, "switched: Cloudflare asked at once, live in the same check");
  await call("DELETE", "/api/company/c1/domains/shop/production");
  cnameAnswers.clear();
  saasOnCloudflare = false;

  console.log("\n# move: step 1 skipped (the record changed first)");
  servedAt.set("blog.example.com", "192.0.2.82");
  await call("POST", "/api/company/c1/domains/shop/production/connect", { hostname: "blog.example.com" });
  ok(rowOf("blog.example.com")?.move === "waiting", "a move");
  servedAt.clear();
  cnameAnswers.set("blog.example.com", "fallback.openpolsia.com");
  const p4 = log.length;
  unthrottle();
  d = await status("shop");
  ok(patches(p4).some((l) => JSON.parse(l.body).ssl.method === "http") && d.live, "certificate by HTTP validation instead, live as in the usual flow");
  await call("DELETE", "/api/company/c1/domains/shop/production");
  cnameAnswers.clear();

  console.log("\n# move: ownership rules unchanged");
  sqlite.exec(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('www.example.org', 'c2', '${ago(30 * DAY)}')`);
  servedAt.set("www.example.org", "192.0.2.83");
  r = await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "www.example.org" });
  unthrottle();
  d = await status();
  ok(rowOf("www.example.org")?.move === "waiting" && !rowOf("www.example.org").verified_at, "a former owner's domain: a move, not proven yet");
  ok(created("www.example.org").length === 0, "nothing at Cloudflare before the ownership proof");
  ok(d.move?.records?.[0]?.fqdn === "_openpolsia.www.example.org" && d.move.step === "records", "step 1 starts with our ownership TXT");
  txtAnswers.set("_openpolsia.www.example.org", d.move.records[0].value);
  unthrottle();
  d = await status();
  ok(created("www.example.org").length === 1 && JSON.parse(created("www.example.org")[0].body).ssl.method === "txt", "proven: then the hostname, with TXT validation");
  const stolen = await connectDomain(env, "c2", "www.example.org", { app: "site", env: "production" }, { move: true });
  ok(!stolen.ok, "another company can't take the moving address");
  await call("DELETE", "/api/company/c1/domains/site/production");
  servedAt.clear();
  txtAnswers.clear();

  console.log("\n# move with Connect with Cloudflare: records, wait for the padlock, switch in place");
  saasOnCloudflare = true;
  sqlite.exec(`DELETE FROM domain_history`);
  servedAt.set("www.example.com", "192.0.2.84");
  await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "www.example.com" });
  await call("DELETE", "/api/company/c1/domains/site/production/bare");
  sqlite.exec(`DELETE FROM domain_alias`);
  ok(rowOf("www.example.com")?.move === "waiting", "a move");
  cfRecords = [{ id: "live1", type: "A", name: "www.example.com", content: "192.0.2.84", proxied: true }];
  const st = new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production")).headers.get("location")!).searchParams.get("state")!;
  const back = new URL((await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${st}`)).headers.get("location")!);
  ok(back.searchParams.get("domain_cf") === "replace", "the live site is in the way: asks first");
  const dcv = cfRecords.find((x) => x.name === "_acme-challenge.www.example.com");
  ok(dcv?.type === "CNAME" && dcv.content === dcvTarget("www.example.com") && cfRecords.some((x) => x.id === "live1" && x.content === "192.0.2.84"), "the certificate's CNAME added; the live site untouched");
  // Cloudflare hasn't issued it yet
  const chId = rowOf("www.example.com").cf_id;
  hostnames.get(chId)!.ssl = "pending_validation";
  certSlow = true;
  r = await call("POST", "/api/domains/cloudflare/replace", { state: back.searchParams.get("state"), replace: true });
  ok(r.data.result === "cert_wait" && !!r.data.state && cfRecords.some((x) => x.id === "live1" && x.content === "192.0.2.84"), "Replace before the padlock: wait (the question comes back), nothing changed");
  certSlow = false;
  const before = dnsChanges.length;
  const p5 = log.length;
  r = await call("POST", "/api/domains/cloudflare/replace", { state: r.data.state, replace: true });
  ok(r.data.result === "done", "Replace once the padlock is ready: done (" + r.data.result + ")");
  const rec = cfRecords.find((x) => x.id === "live1");
  ok(rec?.content === "fallback.openpolsia.com" && rec.type === "CNAME" && !since().some((l) => l.method === "DELETE" && l.url.includes("/dns_records/live1")), "the record changed in place (one PUT, never deleted: no moment without a record)");
  ok(dnsChanges.length - before === 1, "one DNS change for the switch");
  ok(patches(p5).length >= 1 && rowOf("www.example.com").status === "active" && rowOf("www.example.com").move === "done", "Cloudflare asked at once: active right after the switch");
  ok(isActiveDomain(rowOf("www.example.com")), "live");
  await call("DELETE", "/api/company/c1/domains/site/production");
  sqlite.exec(`DELETE FROM domain_oauth_state`);
  cfRecords = [];

  console.log("\n# move with Connect with Cloudflare: not proven before, nothing in the way (served through *)");
  sqlite.exec(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('www.example.com', 'c2', '${ago(30 * DAY)}') ON CONFLICT(hostname) DO UPDATE SET last_company_id = 'c2'`);
  await call("POST", "/api/company/c1/domains/site/production/connect", { hostname: "www.example.com" });
  await call("DELETE", "/api/company/c1/domains/site/production/bare");
  sqlite.exec(`DELETE FROM domain_alias`);
  ok(rowOf("www.example.com")?.move === "waiting" && !rowOf("www.example.com").cf_id, "a move, not proven: nothing at Cloudflare yet");
  postWithoutRecords = true;
  certSlow = true;
  const st2 = new URL((await call("GET", "/api/domains/cloudflare/start?company=c1&app=site&env=production")).headers.get("location")!).searchParams.get("state")!;
  const back2 = new URL((await call("GET", `/api/domains/cloudflare/callback?code=good-code&state=${st2}`)).headers.get("location")!);
  postWithoutRecords = false;
  ok(!!rowOf("www.example.com").cf_id && cfRecords.some((x) => x.name === "_acme-challenge.www.example.com"), "proven by the zone; the certificate's CNAME added although the create answer had no records");
  ok(back2.searchParams.get("domain_cf") === "replace" && !cfRecords.some((x) => x.name === "www.example.com"), "nothing in the way, but no switch before the padlock: asks first");
  r = await call("POST", "/api/domains/cloudflare/replace", { state: back2.searchParams.get("state"), replace: true });
  ok(r.data.result === "cert_wait" && !cfRecords.some((x) => x.name === "www.example.com"), "Switch now before the padlock: still waits");
  certSlow = false;
  r = await call("POST", "/api/domains/cloudflare/replace", { state: r.data.state, replace: true });
  ok(r.data.result === "done" && cfRecords.some((x) => x.name === "www.example.com" && x.content === "fallback.openpolsia.com") && isActiveDomain(rowOf("www.example.com")), "Switch now: our record, live at once");
  saasOnCloudflare = false;
  servedAt.clear();
  cfRecords = [];
}

/** Pricing v3: company.active is an old slot flag (every company is
 *  active), so the cron reads Cloudflare for every company's pending
 *  domain, with or without a plan. */
async function staleUnderV3() {
  for (const t of ["custom_domain", "domain_alias", "domain_wildcard", "mail_domain", "domain_oauth_state", "daily_cap", "domain_history"]) sqlite.exec(`DELETE FROM ${t}`);
  const v3Env = env;
  // c3: the founder's company with active = 0; c5: a founder without a plan
  sqlite.exec(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u5', 'Free Founder', 'free@example.org', 1, '${now()}', '${now()}')`);
  sqlite.exec(`INSERT OR IGNORE INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c5', 'u5', 'Free Co', 'freeco', 'idea', '${now()}', 0)`);
  sqlite.exec(`UPDATE "company" SET active = 0 WHERE id = 'c3'`);
  const pending = (hostname: string, company: string, app: string, emailed = false) => {
    sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, live_emailed_at, created_at, updated_at)
      VALUES ('${hostname}', '${company}', '${app}', 'production', 't', '${ago(2 * 3600_000)}', 'ch_${hostname}', 'pending', 'initializing', ${emailed ? `'${ago(60_000)}'` : "NULL"}, '${ago(2 * 3600_000)}', '${ago(2 * 3600_000)}')`);
    // Cloudflare: live for a while already (the address was switched to us)
    hostnames.set("ch_" + hostname, { hostname, status: "active", ssl: "active" });
  };
  const rowOf = (h: string) => sqlite.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).get(h) as any;
  const start = log.length;
  const liveMails = (h: string) =>
    log.slice(start).filter((l) => l.url.startsWith("https://api.resend.com/") && !l.failed && l.body && JSON.parse(l.body).subject === `${h} is live`).length;

  console.log("\n# pricing v3: a pending domain that went live at Cloudflare");
  pending("www.moved.example", "c3", "site", true); // repaired by hand: already marked as told
  pending("www.plain.example", "c3", "shop");
  pending("www.free.example", "c5", "site");
  await checkPendingDomains(v3Env);
  const moved = rowOf("www.moved.example");
  ok(moved.status === "active" && moved.ssl_status === "active" && !!moved.active_at, "v3: company.active = 0 no longer stops the cron reading Cloudflare: live in D1");
  ok((await storedDomainSummaries(DB, "c3")).every((d) => d.live), "the dashboard's summaries say live");
  ok(rowOf("www.free.example").ssl_status === "active" && !!rowOf("www.free.example").active_at, "v3: a company without a plan too (an own domain needs none)");
  ok(liveMails("www.moved.example") === 0, "already marked as told: no is-live email");
  ok(liveMails("www.plain.example") === 1 && liveMails("www.free.example") === 1, "a domain that really just went live: its one email, as before");
  await checkPendingDomains(v3Env);
  ok(liveMails("www.plain.example") === 1, "and only once");

  console.log("\n# pricing v3: the bare domain queue and the daily sweep");
  pending("www.bare.example", "c3", "site2");
  sqlite.exec(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, created_at, updated_at) VALUES ('bare.example', 'www.bare.example', 'c3', '${now()}', '${ago(DAY)}')`);
  const aliasAt = () => (sqlite.prepare(`SELECT updated_at FROM domain_alias WHERE hostname = 'bare.example'`).get() as any)?.updated_at;
  const parked = aliasAt();
  await checkPendingDomains(v3Env);
  ok(aliasAt() > parked, "v3: checked by the cron");
  sqlite.exec(
    `INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at) VALUES ('free.example', 'c5', 't', '${now()}', 'txt', '${now()}', '${now()}'), ('gone.example', 'c-deleted', 't', '${now()}', 'txt', '${now()}', '${now()}')`
  );
  await sweepDomains(v3Env);
  const wild = (z: string) => !!sqlite.prepare(`SELECT 1 FROM domain_wildcard WHERE zone = ?`).get(z);
  ok(wild("free.example") && !wild("gone.example"), "v3 sweep: a company without a plan keeps its *, a deleted company's goes");
  ok(!!rowOf("www.free.example"), "v3 sweep: its domain stays too");

  console.log("\n# pricing v3: a founder nothing reaches (an eval account) uses no slot of the daily cap");
  sqlite.exec(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u6', 'Eval', 'eval@evals.example.invalid', 1, '${now()}', '${now()}')`);
  sqlite.exec(`INSERT OR IGNORE INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c6', 'u6', 'Eval Co', 'evalco', 'idea', '${now()}', 0)`);
  sqlite.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, created_at, updated_at)
    VALUES ('www.eval.example', 'c6', 'site', 'production', 't', '${ago(3 * DAY)}', 'ch_eval', 'pending', 'pending_validation', '${ago(3 * DAY)}', '${ago(DAY)}')`);
  hostnames.set("ch_eval", { hostname: "www.eval.example", status: "pending", ssl: "pending_validation" });
  const cap = () => (sqlite.prepare(`SELECT n FROM daily_cap WHERE kind = 'domain_email'`).get() as any)?.n || 0;
  const capBefore = cap();
  await checkPendingDomains(v3Env);
  ok(cap() === capBefore && !rowOf("www.eval.example").stuck_emailed_at, "stuck for 48 h: no email, no cap slot taken");
}
