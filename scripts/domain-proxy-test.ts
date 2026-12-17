// Connected hostnames behind Cloudflare's proxy (src/capabilities/domains/
// domain-reach.ts): public DNS shows only Cloudflare's addresses then. In a
// zone of our own the record is read and, when it is a CNAME to us, set to
// DNS only once nothing is interrupted by it; in a founder's zone the
// address itself is asked, and only our signed answer counts. No email, no
// release while it reaches us or we can't tell. Real problems keep their
// emails. Nothing live: Cloudflare, DNS-over-HTTPS, Resend and the sites are
// faked (a hostname that leads to us is answered by the real worker); Node's SQLite stands in for D1, every migration applied.
// Run: npm run check:domain-proxy (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { checkDomainForAi, checkPendingDomains, domainStatus, setupDomain } from "../src/capabilities/domains/domain-setup";
import { copyDns } from "../src/capabilities/domains/domain-admin";
import { REACH_PATH, reachAnswer, throughProxy } from "../src/capabilities/domains/domain-reach";
import { EDGE_SCRIPT } from "../src/capabilities/domains/edge-forward";
import { getDomainByHostname, releaseDomain } from "../src/capabilities/domains/domains";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    reset();
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const US = "fallback.openpolsia.com";

// ---------- D1 on Node's SQLite ----------

function fakeD1(db: DatabaseSync) {
  const val = (x: any) => (x === undefined ? null : typeof x === "boolean" ? (x ? 1 : 0) : x);
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a.map(val)),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    runNow: () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } })
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}

// ---------- The outside world, faked ----------

interface Rec {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
}
interface Zone {
  id: string;
  name: string;
  token: string;
  status: string;
  dns: Rec[];
  routes: { id: string; pattern: string; script?: string }[];
}
let db: DatabaseSync;
let env: any;
let zones: Zone[];
/** Cloudflare for SaaS: our custom hostnames */
let hostnames: Map<string, { hostname: string; status: string; ssl: string }>;
let calls: string[];
let mails: { to: string; subject: string; text: string }[];
/** Cloudflare's answers for our zones fail */
let zonesDown: boolean;
/** What a hostname answers; none: the real worker when its record leads to us */
let sites: Map<string, (req: Request) => Response | Promise<Response>>;
let probes: string[];
/** Names public DNS doesn't show yet (A and AAAA): a resolver's cache, or no answer */
let hidden: Set<string>;
let n = 0;
const ctx = { waitUntil() {}, passThroughOnException() {} } as any;

function reset() {
  db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const t = ago(30 * DAY);
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('u1', 'Ada', 'ada@acme-co.com', 1, '${t}', '${t}'), ('u2', 'Bob', 'bob@other-co.com', 1, '${t}', '${t}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES
      ('c1', 'u1', 'Acme', 'acme', 'manual', '${t}', 1), ('c1b', 'u1', 'Acme Two', 'acme-two', 'manual', '${t}', 1), ('c2', 'u2', 'Other', 'other', 'manual', '${t}', 1);
  `);
  env = {
    DB: fakeD1(db),
    BETTER_AUTH_URL: "https://openpolsia.com",
    BETTER_AUTH_SECRET: "test-auth-secret",
    RESEND_API_KEY: "re_test",
    ADMIN_EMAILS: "admin@platform-co.com",
    CF_SAAS_TOKEN: "saas",
    CF_ZONE_ID: "z_saas",
    CF_REGISTRAR_ACCOUNT_ID: "acc_reg",
    CF_REGISTRAR_TOKEN: "tok_reg",
    CF_EDGE_PLATFORM_ACCOUNT_ID: "acc_plat",
    CF_EDGE_PLATFORM_TOKEN: "tok_plat"
  };
  zones = [];
  hostnames = new Map();
  calls = [];
  mails = [];
  zonesDown = false;
  sites = new Map();
  probes = [];
  hidden = new Set();
}

const ok = (result: unknown) => Response.json({ success: true, errors: [], result, result_info: { total_pages: 1 } });
const err = (status: number, message: string) => Response.json({ success: false, errors: [{ code: 1000, message }] }, { status });

/** What public DNS shows of the fake zones: proxied names only Cloudflare's addresses */
function dns(name: string, type: string): { name: string; type: number; data: string }[] {
  if (name === US) return type === "A" ? [{ name, type: 1, data: "104.18.0.1" }] : [];
  const zone = zones.find((z) => name === z.name || name.endsWith("." + z.name));
  if (!zone) return [];
  if (type === "NS") return name === zone.name ? [{ name, type: 2, data: "ada.ns.cloudflare.com." }] : [];
  if (hidden.has(name)) return [];
  const r = zone.dns.find((x) => x.name === name && (x.type === type || x.type === "CNAME"));
  if (!r) return [];
  if (r.proxied) return type === "A" ? [{ name, type: 1, data: "172.67.1.1" }] : [];
  if (r.type !== "CNAME") return [{ name, type: 1, data: r.content }];
  return [{ name, type: 5, data: r.content + "." }, ...(type === "A" ? dns(r.content, "A") : [])];
}

const view = (id: string) => {
  const h = hostnames.get(id)!;
  return { id, hostname: h.hostname, status: h.status, ssl: { status: h.ssl, method: "txt" } };
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  if (u.hostname === "cloudflare-dns.com" || u.hostname === "dns.google") return Response.json({ Status: 0, Answer: dns(u.searchParams.get("name")!, u.searchParams.get("type")!) });
  if (u.hostname === "api.resend.com") {
    const b = (await req.json()) as any;
    mails.push({ to: String(b.to), subject: b.subject, text: b.text || b.html || "" });
    return Response.json({ id: "m" + ++n });
  }
  const zone = zones.find((z) => u.hostname === z.name || u.hostname.endsWith("." + z.name));
  if (zone) {
    assert.equal(req.redirect, "manual");
    probes.push(u.href);
    const site = sites.get(u.hostname);
    if (site) return site(req);
    const r = zone.dns.find((x) => x.name === u.hostname && x.type === "CNAME");
    if (!r) throw new Error("no such host");
    if (r.content !== US) return new Response("<h1>Another site</h1>", { headers: { "content-type": "text/html" } });
    return [...hostnames.values()].some((h) => h.hostname === u.hostname && h.status === "active") ? worker.fetch(req, env, ctx) : new Response("error code: 1014", { status: 403 });
  }
  if (u.hostname !== "api.cloudflare.com") throw new Error("unexpected fetch: " + u.hostname);
  const path = u.pathname.replace("/client/v4", "");
  const token = (req.headers.get("authorization") || "").replace("Bearer ", "");
  const body = req.method === "POST" || req.method === "PATCH" ? ((await req.json()) as any) : undefined;
  calls.push(`${req.method} ${path}${body ? " " + JSON.stringify(body) : ""}`);
  let m = path.match(/^\/zones\/z_saas\/custom_hostnames(?:\/([^/]+))?$/);
  if (m) {
    if (req.method === "POST") {
      const id = `ch_${++n}`;
      hostnames.set(id, { hostname: body.hostname, status: "pending", ssl: "initializing" });
      return ok(view(id));
    }
    if (!hostnames.has(m[1])) return err(404, "not found");
    if (req.method === "DELETE") {
      hostnames.delete(m[1]);
      return ok({ id: m[1] });
    }
    return ok(view(m[1]));
  }
  if (path === "/zones") return ok(zones.filter((z) => z.name === u.searchParams.get("name") && z.token === token).map((z) => ({ id: z.id, name: z.name, status: z.status })));
  m = path.match(/^\/zones\/([^/]+)(?:\/(dns_records|workers\/routes)(?:\/([^/]+))?)?$/);
  const z = m && zones.find((x) => x.id === m![1] && x.token === token);
  if (!m || !z) return err(404, "no such zone for this token");
  if (zonesDown) return err(500, "down");
  if (!m[2]) return ok({ id: z.id, name: z.name, status: z.status });
  const list: any[] = m[2] === "dns_records" ? z.dns : z.routes;
  if (req.method === "POST") {
    const r = { id: `new_${++n}`, ...body };
    list.push(r);
    return ok(r);
  }
  if (!m[3]) return ok(m[2] === "dns_records" && u.searchParams.get("name") ? list.filter((r) => r.name === u.searchParams.get("name")) : list);
  const r = list.find((x) => x.id === m![3]);
  if (!r) return err(404, "no such record");
  if (req.method === "PATCH") Object.assign(r, body);
  if (req.method === "DELETE") list.splice(list.indexOf(r), 1);
  return ok(r);
}) as typeof fetch;

// ---------- Setting things up ----------

const cname = (name: string, proxied = true, content = US): Rec => ({ id: `rec_${++n}`, type: "CNAME", name, content, proxied });
/** A zone in our registrar account (owner: its company), or a founder's own */
function zoneOf(name: string, recs: Rec[], o: { owner?: string | null; status?: string } = {}): Zone {
  const z: Zone = { id: "z_" + name, name, token: o.owner === null ? "theirs" : "tok_reg", status: o.status || "active", dns: recs, routes: [] };
  zones.push(z);
  const company = o.owner === undefined ? "c1" : o.owner;
  if (company) {
    const t = ago(20 * DAY);
    db.prepare(
      `INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, zone_id, imported_at, created_at, updated_at)
       VALUES (?, ?, ?, (SELECT user_id FROM "company" WHERE id = ?), 'site', 1, 'registered', 0, 1000, 1000, 1100, '{}', ?, ?, ?, ?, ?)`
    ).run("dr_" + name, name, company, company, t, z.id, t, t, t);
  }
  return z;
}
/** A connected address as the bug left it: a move that never saw its record */
function connected(hostname: string, o: { days?: number; cf?: [string, string]; live?: boolean; warnedDaysAgo?: number; company?: string } = {}) {
  const [status, ssl] = o.cf || ["active", "active"];
  const id = `ch_${++n}`;
  hostnames.set(id, { hostname, status, ssl });
  const t = ago((o.days ?? 3) * DAY);
  db.prepare(
    `INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, verification, active_at, live_emailed_at, move, zone, provider, expiry_warned_at, stuck_emailed_at, created_at, updated_at)
     VALUES (?, ?, 'site', 'production', 'ownership-token', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cloudflare', ?, ?, ?, ?)`
  ).run(
    hostname, o.company || "c1", t, id, o.live ? status : "pending", ssl, JSON.stringify({ cf_status: status, ssl_method: "txt" }), o.live ? t : null, o.live ? t : null, o.live ? "done" : "waiting",
    hostname.split(".").slice(-2).join("."), o.warnedDaysAgo ? ago(o.warnedDaysAgo * DAY) : null, o.warnedDaysAgo ? ago(o.warnedDaysAgo * DAY) : null, t, ago(2 * 3600_000)
  );
  return id;
}
const row = (h: string) => db.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).get(h) as any;
const alias = (h: string) => db.prepare(`SELECT * FROM domain_alias WHERE hostname = ?`).get(h) as any;
const founderMails = () => mails.filter((m) => m.to.includes("ada@"));
const dnsWrites = () => calls.filter((c) => /^(PATCH|POST|DELETE) .*dns_records/.test(c));

// ---------- A zone of ours ----------

await test("our zone, a proxied CNAME to us: set to DNS only by the cron, the move completes, live; no stuck email", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com"), { id: "mx", type: "MX", name: "bakery-one.com", content: "mx.mail-co.com" }, cname("shop.bakery-one.com", true, "shops.other-co.com")]);
  connected("www.bakery-one.com");
  await checkPendingDomains(env);
  assert.equal(z.dns[0].proxied, false);
  assert.equal(z.dns[2].proxied, true, "another record is left alone");
  assert.equal(dnsWrites().length, 1);
  assert.equal(dnsWrites()[0].endsWith('{"proxied":false}'), true, "only the proxy changes");
  const r = row("www.bakery-one.com");
  assert.deepEqual([r.move, r.status, r.ssl_status, !!r.active_at], ["done", "active", "active", true]);
  assert.deepEqual(founderMails().map((m) => m.subject), ["www.bakery-one.com is live"]);
  await checkPendingDomains(env);
  assert.equal(dnsWrites().length, 1, "nothing left to do");
});

await test("already warned 8 days ago: healed, not released", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  connected("www.bakery-one.com", { days: 15, warnedDaysAgo: 8 });
  await checkPendingDomains(env);
  assert.equal(isLiveRow("www.bakery-one.com"), true);
  assert.ok(!mails.some((m) => /removed|isn't connected/.test(m.subject)));
});
function isLiveRow(h: string) {
  const r = row(h);
  return !!r && r.status === "active" && r.ssl_status === "active" && !!r.active_at;
}

await test("the certificate isn't ready: the proxy stays on (visitors use its certificate) until it is; no email meanwhile", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  const id = connected("www.bakery-one.com", { days: 7.5, cf: ["active", "pending_validation"] });
  await checkPendingDomains(env);
  assert.equal(z.dns[0].proxied, true);
  assert.equal(founderMails().length, 0);
  assert.equal(row("www.bakery-one.com").expiry_warned_at, null);
  assert.equal(mails.filter((m) => m.to.includes("admin@")).length, 1, "a week: the admins look");
  await checkPendingDomains(env);
  assert.equal(mails.length, 1, "once a day");
  hostnames.get(id)!.ssl = "active";
  await checkPendingDomains(env);
  assert.equal(isLiveRow("www.bakery-one.com"), true);
  await checkPendingDomains(env);
  await liveRecheck("www.bakery-one.com");
  assert.equal(z.dns[0].proxied, false);
});
async function liveRecheck(h: string) {
  db.prepare(`UPDATE custom_domain SET updated_at = ? WHERE hostname = ?`).run(ago(2 * 3600_000), h);
  db.prepare(`UPDATE domain_alias SET updated_at = ? WHERE hostname = ?`).run(ago(2 * 3600_000), h);
  await checkPendingDomains(env);
}

await test("Cloudflare doesn't answer for our zone: no email, no warning, no release", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  connected("www.bakery-one.com", { days: 15, warnedDaysAgo: 8 });
  zoneOf("bakery-two.com", [cname("www.bakery-two.com")]);
  connected("www.bakery-two.com");
  zonesDown = true;
  await checkPendingDomains(env);
  assert.ok(row("www.bakery-one.com"));
  assert.equal(founderMails().length, 0);
  const s = await domainStatus(env, (await getDomainByHostname(env, "www.bakery-two.com")) as any);
  assert.doesNotMatch(JSON.stringify(s!.diagnosis), /orange|grey/);
});

await test("live and proxied in our zone: set to DNS only by the hourly recheck; marked moved: recovers without a lapse email", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com"), cname("app.bakery-one.com")]);
  connected("www.bakery-one.com", { live: true });
  const moved = connected("app.bakery-one.com", { live: true, cf: ["moved", "active"] });
  await checkPendingDomains(env);
  assert.deepEqual(z.dns.map((r) => r.proxied), [false, false]);
  assert.ok(calls.some((c) => c.startsWith(`PATCH /zones/z_saas/custom_hostnames/${moved}`)), "asked to check again");
  hostnames.get(moved)!.status = "active";
  await liveRecheck("app.bakery-one.com");
  assert.equal(isLiveRow("app.bakery-one.com"), true);
  assert.equal(founderMails().length, 0);
});

await test("setupDomain in our zone whose records lead to us already: each hostname made at once, also when public DNS doesn't show the bare domain yet (no error 1014 left behind)", async () => {
  // karsens.com, 14 Dec: www and the bare domain were CNAMEs to us in our own
  // zone before either was connected; the bare domain's hostname waited for
  // public DNS, which didn't show it, so it answered Cloudflare's 1014 until
  // someone ran the setup again
  zoneOf("bakery-one.com", [cname("www.bakery-one.com", false), cname("bakery-one.com", false)]);
  hidden.add("bakery-one.com");
  const r = await setupDomain(env, "c1", "site", "bakery-one.com", { www: true, bare: true });
  assert.ok(r.ok && !r.errors.length, JSON.stringify(r));
  const made = [...hostnames.values()].map((h) => h.hostname).sort();
  assert.deepEqual(made, ["bakery-one.com", "www.bakery-one.com"]);
  assert.ok(row("www.bakery-one.com")?.cf_id);
  assert.ok(alias("bakery-one.com")?.cf_id, "the bare domain's hostname made now, not at a later check");
  assert.equal(dnsWrites().length, 0, "no record written or changed");
});

await test("setupDomain in our zone with no record for the bare domain: its hostname first, then we make its record (DNS only); nothing else is written", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com", false)]);
  const r = await setupDomain(env, "c1", "site", "bakery-one.com", { www: true, bare: true });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual([...hostnames.values()].map((h) => h.hostname), ["www.bakery-one.com", "bakery-one.com"]);
  assert.ok(alias("bakery-one.com")?.cf_id);
  assert.equal(dnsWrites().length, 1);
  assert.match(dnsWrites()[0], /^POST /);
  assert.deepEqual(z.dns.filter((x: any) => x.name === "bakery-one.com").map((x: any) => [x.type, x.content, x.proxied]), [["CNAME", "fallback.openpolsia.com", false]]);
});

await test("a bare domain (domain_alias) proxied in our zone: connected, live, never dropped after 7 days", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com", false), cname("bakery-one.com")]);
  connected("www.bakery-one.com", { live: true });
  const add = (age: number) =>
    db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, created_at, updated_at) VALUES ('bakery-one.com', 'www.bakery-one.com', 'c1', ?, ?, ?)`).run(ago(DAY), ago(age * DAY), ago(DAY));
  add(8);
  await checkPendingDomains(env);
  const a = alias("bakery-one.com");
  assert.ok(a?.cf_id, "not released; its hostname made");
  assert.equal(z.dns[1].proxied, false);
  Object.assign(hostnames.get(a.cf_id)!, { status: "active", ssl: "active" });
  await liveRecheck("bakery-one.com");
  assert.ok(alias("bakery-one.com").active_at);
});

await test('a catch-all: its "*" stays proxied; the hostname\'s own record goes to DNS only and its route without a worker goes', async () => {
  const z = zoneOf("bakery-one.com", [cname("*.bakery-one.com"), cname("www.bakery-one.com"), cname("api.bakery-one.com", true, "api.other-co.com")]);
  z.routes = [{ id: "r1", pattern: "*.bakery-one.com/*", script: EDGE_SCRIPT }, { id: "r2", pattern: "www.bakery-one.com/*" }, { id: "r3", pattern: "api.bakery-one.com/*" }];
  db.prepare(
    `INSERT INTO domain_catchall (zone, company_id, app_name, env, account, zone_id, route_id, skip_routes, dns_proxied_id, state, synced_at, created_at, updated_at)
     VALUES ('bakery-one.com', 'c1', 'site', 'production', 'registrar', ?, 'r1', ?, ?, 'live', ?, ?, ?)`
  ).run(z.id, JSON.stringify({ "www.bakery-one.com": "r2", "api.bakery-one.com": "r3" }), z.dns[0].id, ago(0), ago(DAY), ago(DAY));
  connected("www.bakery-one.com");
  await checkPendingDomains(env);
  assert.deepEqual(z.dns.map((r) => r.proxied), [true, false, true]);
  assert.deepEqual(z.routes.map((r) => r.id), ["r1", "r3"]);
});

await test("set to DNS only after the warning, its certificate not made yet: not released and not warned again; the admins look", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  const id = connected("www.bakery-one.com", { days: 14.5, warnedDaysAgo: 8, cf: ["moved", "pending_validation"] });
  await checkPendingDomains(env);
  assert.equal(z.dns[0].proxied, false, "not served: nothing to interrupt");
  hostnames.get(id)!.status = "pending";
  await checkPendingDomains(env);
  await checkPendingDomains(env);
  assert.ok(row("www.bakery-one.com"));
  assert.equal(row("www.bakery-one.com").expiry_warned_at, null);
  assert.equal(founderMails().length, 0);
  assert.equal(mails.filter((m) => m.to.includes("admin@")).length, 1);
});

await test("a Worker of someone's own answers the hostname in our zone (all of it, or a path): the proxy stays, the move isn't called done; a route elsewhere doesn't matter", async () => {
  for (const pattern of ["www.bakery-one.com/api/*", "*bakery-one.com/*", "https://*.bakery-one.com/*"]) {
    reset();
    const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
    z.routes = [{ id: "r1", pattern, script: "their-worker" }];
    connected("www.bakery-one.com", { days: 8 });
    await checkPendingDomains(env);
    assert.equal(z.dns[0].proxied, true, pattern);
    assert.equal(row("www.bakery-one.com").move, "waiting");
    assert.equal(founderMails().length, 0);
  }
  reset();
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  z.routes = [{ id: "r1", pattern: "shop.bakery-one.com/*", script: "their-worker" }, { id: "r2", pattern: "www.bakery-one.com/*" }];
  connected("www.bakery-one.com");
  await checkPendingDomains(env);
  assert.equal(z.dns[0].proxied, false);
});

await test("a registration without its zone's id: the zone is found by name; one whose zone left our account isn't held", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  db.exec(`UPDATE domain_registration SET zone_id = NULL`);
  connected("www.bakery-one.com");
  await checkPendingDomains(env);
  assert.equal(z.dns[0].proxied, false);
  // The domain's DNS is in someone's own account now, proxied to another site
  const gone = zoneOf("bakery-two.com", [cname("www.bakery-two.com", true, "sites.other-co.com")]);
  gone.id = "z_new";
  gone.token = "theirs";
  connected("www.bakery-two.com", { days: 15, warnedDaysAgo: 8 });
  await checkPendingDomains(env);
  assert.equal(row("www.bakery-two.com"), undefined, "released as usual");
});

await test("D1 doesn't say whose zone it is: nothing is released for that", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  connected("www.bakery-one.com", { days: 15, warnedDaysAgo: 8 });
  const prepare = env.DB.prepare;
  env.DB.prepare = (sql: string) => {
    if (/FROM domain_registration WHERE domain = \? AND state = 'registered' AND sandbox = 0 ORDER/.test(sql)) throw new Error("D1_ERROR: network connection lost");
    return prepare(sql);
  };
  await checkPendingDomains(env);
  assert.ok(row("www.bakery-one.com"));
  assert.equal(founderMails().length, 0);
});

await test("not ours to touch: another account's zone, a zone whose nameservers aren't in use, an unproven hostname", async () => {
  const a = zoneOf("bakery-one.com", [cname("www.bakery-one.com")], { owner: "c2" });
  connected("www.bakery-one.com");
  const b = zoneOf("bakery-two.com", [cname("www.bakery-two.com")], { status: "pending" });
  connected("www.bakery-two.com");
  const c = zoneOf("bakery-three.com", [cname("www.bakery-three.com")]);
  connected("www.bakery-three.com");
  db.exec(`UPDATE custom_domain SET verified_at = NULL, cf_id = NULL WHERE hostname = 'www.bakery-three.com'`);
  await checkPendingDomains(env);
  assert.deepEqual([a, b, c].map((z) => z.dns[0].proxied), [true, true, true]);
  // Another company of the same owner may be on it
  const d = zoneOf("bakery-four.com", [cname("www.bakery-four.com")], { owner: "c1b" });
  connected("www.bakery-four.com");
  await checkPendingDomains(env);
  assert.equal(d.dns[0].proxied, false);
});

await test("a real problem keeps its emails and its release: no record, a proxied one to another site, a founder's own zone", async () => {
  zoneOf("bakery-one.com", []);
  connected("www.bakery-one.com");
  const z = zoneOf("bakery-two.com", [cname("www.bakery-two.com", true, "sites.other-co.com")]);
  connected("www.bakery-two.com", { days: 15, warnedDaysAgo: 8 });
  zoneOf("bakery-three.com", [cname("www.bakery-three.com", false, "sites.other-co.com")], { owner: null });
  connected("www.bakery-three.com", { days: 8 });
  await checkPendingDomains(env);
  assert.deepEqual(founderMails().map((m) => m.subject).sort(), ["We removed www.bakery-two.com from Acme", "www.bakery-one.com: one step left", "www.bakery-three.com isn't connected yet"]);
  assert.equal(row("www.bakery-two.com"), undefined);
  assert.equal(z.dns[0].proxied, true, "not our record: left alone");
});

await test("what a release does: Cloudflare's hostname goes and our worker answers 404 on the address", async () => {
  const id = connected("www.bakery-one.com");
  await releaseDomain(env, row("www.bakery-one.com"), true);
  assert.equal(hostnames.has(id), false);
  const r = await worker.fetch(new Request("https://www.bakery-one.com/"), env, ctx);
  assert.equal(r.status, 404);
});

await test("the AI's checkDomain doesn't ask for a record change either", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com")]);
  connected("www.bakery-one.com", { cf: ["active", "pending_validation"] });
  const out = JSON.stringify(await checkDomainForAi(env.DB, "c1", "site", "production", env));
  assert.match(out, /The record for www\.bakery-one\.com is right/);
  assert.doesNotMatch(out, /orange/);
  assert.doesNotMatch(JSON.stringify(await checkDomainForAi(env.DB, "c1")), /orange/);
});

// ---------- A founder's own zone ----------

const theirs = { owner: null };
const LIVE_MAIN = () => connected("bakery-one.com", { live: true });

await test("a founder's zone, proxied to us: our signed answer; the move completes, live; their record isn't touched", async () => {
  const z = zoneOf("bakery-one.com", [cname("www.bakery-one.com"), cname("bakery-one.com", false)], theirs);
  LIVE_MAIN(); // www answers a 301 to it, but the check comes first
  connected("www.bakery-one.com", { days: 15, warnedDaysAgo: 8 });
  await checkPendingDomains(env);
  assert.equal(isLiveRow("www.bakery-one.com"), true);
  assert.ok(probes.length && probes.every((p) => p.startsWith("https://www.bakery-one.com" + REACH_PATH)));
  assert.equal(new Set(probes).size, probes.length, "a new value each time");
  assert.equal(z.dns[0].proxied, true);
  assert.equal(dnsWrites().length, 0);
  assert.ok(!founderMails().some((m) => /removed|isn't connected|one step/.test(m.subject)));
});

await test("a fetch to our own zone can't come back (522): Cloudflare's word counts, and only with a 52x", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com")], theirs);
  connected("www.bakery-one.com");
  sites.set("www.bakery-one.com", () => new Response("error code: 522", { status: 522 }));
  await checkPendingDomains(env);
  assert.equal(isLiveRow("www.bakery-one.com"), true);
  // Not active at Cloudflare: we can't tell
  zoneOf("bakery-two.com", [cname("www.bakery-two.com")], theirs);
  connected("www.bakery-two.com", { cf: ["pending", "active"] });
  sites.set("www.bakery-two.com", () => new Response("error code: 522", { status: 522 }));
  assert.equal((await throughProxy(env, row("www.bakery-two.com"))).proxied, "unclear");
});

await test("we can't tell (timeout, network error, 403, 429, 503): no email, no warning, no release; the page says so in one line", async () => {
  const answers: (() => Response)[] = [
    () => {
      throw new DOMException("timed out", "TimeoutError");
    },
    () => {
      throw new TypeError("network");
    },
    ...[403, 429, 503].map((status) => () => new Response("challenge", { status }))
  ];
  for (const answer of answers) {
    reset();
    zoneOf("bakery-one.com", [cname("www.bakery-one.com")], theirs);
    sites.set("www.bakery-one.com", answer);
    connected("www.bakery-one.com", { days: 15, warnedDaysAgo: 8 });
    await checkPendingDomains(env);
    assert.ok(row("www.bakery-one.com"));
    db.exec(`UPDATE custom_domain SET expiry_warned_at = NULL, stuck_emailed_at = NULL`);
    await checkPendingDomains(env);
    assert.equal(founderMails().length, 0);
    assert.equal(row("www.bakery-one.com").move, "waiting", "and it doesn't count as connected");
  }
  const s = await domainStatus(env, { ...row("www.bakery-one.com"), move: null } as any);
  assert.match(s!.problem!, /didn't answer our check\. DNS only \(grey cloud\) settles it/);
  assert.equal(s!.releaseAt, null);
});

await test("a name that only answers 403, 5xx or nothing and isn't active at Cloudflare isn't held forever: no \"one step left\", but the warning and the release (it may be someone else's)", async () => {
  const answers = [...[403, 429, 503, 521, 522, 525].map((status) => () => new Response("no", { status })), () => {
    throw new DOMException("timed out", "TimeoutError");
  }];
  for (const answer of answers) {
    reset();
    zoneOf("bakery-one.com", [cname("www.bakery-one.com", true, "sites.other-co.com")], theirs);
    sites.set("www.bakery-one.com", answer);
    connected("www.bakery-one.com", { days: 3, cf: ["pending", "pending_validation"] });
    await checkPendingDomains(env);
    assert.equal(founderMails().length, 0);
    db.prepare(`UPDATE custom_domain SET created_at = ?`).run(ago(8 * DAY));
    await checkPendingDomains(env);
    assert.deepEqual(founderMails().map((m) => m.subject), ["www.bakery-one.com isn't connected yet"]);
    assert.ok((await domainStatus(env, { ...row("www.bakery-one.com"), move: null } as any))!.releaseAt);
    db.prepare(`UPDATE custom_domain SET created_at = ?, expiry_warned_at = ?`).run(ago(15 * DAY), ago(7.5 * DAY));
    await checkPendingDomains(env);
    assert.equal(row("www.bakery-one.com"), undefined);
    assert.equal(hostnames.size, 0);
  }
  // A bare domain: twice the usual 7 days, then dropped
  for (const [days, kept] of [[10, true], [15, false]] as const) {
    reset();
    zoneOf("bakery-one.com", [cname("www.bakery-one.com", false), cname("bakery-one.com", true, "sites.other-co.com")], theirs);
    sites.set("bakery-one.com", () => new Response("no", { status: 403 }));
    connected("www.bakery-one.com", { live: true });
    db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, created_at, updated_at) VALUES ('bakery-one.com', 'www.bakery-one.com', 'c1', ?, ?, ?)`).run(ago(DAY), ago(days * DAY), ago(DAY));
    await checkPendingDomains(env);
    assert.equal(!!alias("bakery-one.com"), kept);
  }
});

await test("only a 522 is our own zone's answer: another 52x is a server elsewhere, also when Cloudflare has the hostname active", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com")], theirs);
  connected("www.bakery-one.com");
  for (const [status, proxied] of [[520, "unclear"], [521, "unclear"], [523, "unclear"], [525, "unclear"], [526, "unclear"], [522, "us"]] as const) {
    sites.set("www.bakery-one.com", () => new Response("no", { status }));
    assert.equal((await throughProxy(env, row("www.bakery-one.com"))).proxied, proxied);
  }
});

await test("a redirect that works clears an earlier warning: when it stops, the founder is warned again, not released at once", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com", true, "sites.other-co.com"), cname("bakery-one.com", false)], theirs);
  LIVE_MAIN();
  connected("www.bakery-one.com", { days: 15, warnedDaysAgo: 8 });
  sites.set("www.bakery-one.com", () => new Response(null, { status: 301, headers: { location: "https://bakery-one.com/" } }));
  await checkPendingDomains(env);
  assert.equal(row("www.bakery-one.com").expiry_warned_at, null);
  sites.set("www.bakery-one.com", () => new Response("a page"));
  await checkPendingDomains(env);
  assert.deepEqual(founderMails().map((m) => m.subject), ["www.bakery-one.com isn't connected yet"]);
  assert.ok(row("www.bakery-one.com"));
});

await test("it redirects to another live address of the company: works for visitors, no email, no release; not for another company's or one that isn't live", async () => {
  const to = (h: string) => () => new Response(null, { status: 301, headers: { location: `https://${h}/` } });
  const setup = () => {
    zoneOf("bakery-one.com", [cname("www.bakery-one.com"), cname("bakery-one.com", false)], theirs);
    connected("www.bakery-one.com", { days: 15, warnedDaysAgo: 8 });
    sites.set("www.bakery-one.com", to("bakery-one.com"));
  };
  setup();
  LIVE_MAIN();
  await checkPendingDomains(env);
  assert.ok(row("www.bakery-one.com"));
  assert.equal(founderMails().length, 0);
  const s = (await domainStatus(env, row("www.bakery-one.com")))!;
  assert.deepEqual([s.live, s.badge, s.stageLabel, s.problem, s.releaseAt], [false, "live", "Sends visitors to bakery-one.com: that works.", null, null]);
  for (const other of [() => connected("bakery-one.com", { live: true, company: "c2" }), () => connected("bakery-one.com", { live: true, cf: ["moved", "active"] }), () => {}]) {
    reset();
    setup();
    other();
    await checkPendingDomains(env);
    assert.equal(row("www.bakery-one.com"), undefined, "released as today");
  }
});

await test("the same redirect without a proxy (a registrar's forwarding) counts too; its lapse isn't emailed either", async () => {
  zoneOf("bakery-one.com", [{ id: "a", type: "A", name: "www.bakery-one.com", content: "192.0.43.8" }, cname("bakery-one.com", false)], theirs);
  LIVE_MAIN();
  connected("www.bakery-one.com");
  sites.set("www.bakery-one.com", () => new Response(null, { status: 302, headers: { location: "https://bakery-one.com/" } }));
  await checkPendingDomains(env);
  assert.equal(founderMails().length, 0);
  db.prepare(`UPDATE custom_domain SET active_at = ?, live_emailed_at = ?, move = 'done', lapsed_at = ? WHERE hostname = 'www.bakery-one.com'`).run(ago(DAY), ago(DAY), ago(2 * 3600_000));
  hostnames.get(row("www.bakery-one.com").cf_id)!.status = "moved";
  await liveRecheck("www.bakery-one.com");
  assert.equal(founderMails().length, 0);
  // Without the redirect: the email as today
  sites.set("www.bakery-one.com", () => new Response("a page"));
  await liveRecheck("www.bakery-one.com");
  assert.deepEqual(founderMails().map((m) => m.subject), ["www.bakery-one.com stopped working"]);
});

await test("a proxied name that serves another site: the same emails and release as today", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com", true, "sites.other-co.com")], theirs);
  connected("www.bakery-one.com");
  zoneOf("bakery-two.com", [cname("www.bakery-two.com", true, "sites.other-co.com")], theirs);
  connected("www.bakery-two.com", { days: 8 });
  zoneOf("bakery-three.com", [cname("www.bakery-three.com", true, "sites.other-co.com")], theirs);
  connected("www.bakery-three.com", { days: 15, warnedDaysAgo: 8 });
  // A page larger than our answer is an answer too
  sites.set("www.bakery-three.com", () => new Response("x".repeat(5000)));
  await checkPendingDomains(env);
  assert.deepEqual(founderMails().map((m) => m.subject).sort(), ["We removed www.bakery-three.com from Acme", "www.bakery-one.com: one step left", "www.bakery-two.com isn't connected yet"]);
  assert.match(founderMails().find((m) => /one step/.test(m.subject))!.text, /orange cloud/);
});

await test("nobody else can give our answer: a guess, an old one, one for another hostname or row, the ownership token", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com")], theirs);
  zoneOf("bakery-two.com", [cname("www.bakery-two.com")], theirs);
  connected("www.bakery-one.com");
  connected("www.bakery-two.com");
  const r = row("www.bakery-one.com");
  const ask = (url: string) => worker.fetch(new Request(url), env, ctx);
  assert.equal((await throughProxy(env, r)).proxied, "us");
  const old = await (await ask(probes[0])).text();
  assert.match(old, /^[0-9a-f]{64}$/);
  assert.ok(!old.includes("ownership-token"));
  const fakes: ((req: Request) => Response | Promise<Response>)[] = [
    () => new Response("ok"),
    (q) => new Response(new URL(q.url).pathname.slice(REACH_PATH.length)),
    () => new Response(old),
    () => new Response("ownership-token"),
    (q) => ask(q.url.replace("bakery-one", "bakery-two")),
    async (q) => new Response(await (await reachAnswer(q, { ...env, BETTER_AUTH_SECRET: "another-secret" }, "www.bakery-one.com"))!.text())
  ];
  for (const f of fakes) {
    sites.set("www.bakery-one.com", f);
    assert.equal((await throughProxy(env, r)).proxied, null);
  }
  // The row connected anew (another company, say): another answer
  sites.delete("www.bakery-one.com");
  assert.equal((await throughProxy(env, { ...r, company_id: "c2" })).proxied, null);
  assert.equal((await throughProxy(env, { ...r, created_at: ago(0) })).proxied, null);
});

await test("the answer is given only on a connected, proven hostname, for a well-formed GET; never stored", async () => {
  connected("www.bakery-one.com");
  const at = (host: string, nonce = "A".repeat(22), init?: RequestInit) => worker.fetch(new Request(`https://${host}${REACH_PATH}${nonce}`, init), env, ctx);
  const good = await at("www.bakery-one.com");
  assert.equal(good.status, 200);
  assert.equal(good.headers.get("cache-control"), "no-store");
  for (const r of [await at("www.unknown-co.com"), await at("openpolsia.com")]) assert.doesNotMatch(await r.text(), /^[0-9a-f]{64}$/);
  assert.equal(await reachAnswer(new Request(`https://www.bakery-one.com${REACH_PATH}short`), env, "www.bakery-one.com"), null);
  assert.equal(await reachAnswer(new Request(`https://www.bakery-one.com${REACH_PATH}${"A".repeat(22)}`, { method: "POST" }), env, "www.bakery-one.com"), null);
  db.exec(`UPDATE custom_domain SET verified_at = NULL`);
  assert.equal(await reachAnswer(new Request(`https://www.bakery-one.com${REACH_PATH}${"A".repeat(22)}`), env, "www.bakery-one.com"), null);
});

await test("an address that isn't proxied isn't asked when DNS shows our record; one on a private address never", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com", false)], theirs);
  connected("www.bakery-one.com", { cf: ["pending", "initializing"] });
  zoneOf("bakery-two.com", [{ id: "a", type: "A", name: "www.bakery-two.com", content: "10.0.0.5" }], theirs);
  connected("www.bakery-two.com");
  await checkPendingDomains(env);
  assert.deepEqual(probes, []);
});

await test("a founder's bare domain (domain_alias), proxied to us: its hostname is made, it goes live; never dropped while we can't tell", async () => {
  zoneOf("bakery-one.com", [cname("www.bakery-one.com", false), cname("bakery-one.com")], theirs);
  connected("www.bakery-one.com", { live: true });
  db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, created_at, updated_at) VALUES ('bakery-one.com', 'www.bakery-one.com', 'c1', ?, ?, ?)`).run(ago(DAY), ago(8 * DAY), ago(DAY));
  await checkPendingDomains(env);
  const a = alias("bakery-one.com");
  assert.ok(a?.cf_id, "Cloudflare answers for it until its hostname is made: not dropped, made");
  Object.assign(hostnames.get(a.cf_id)!, { status: "active", ssl: "active" });
  await liveRecheck("bakery-one.com");
  assert.ok(alias("bakery-one.com").active_at);
  // One that serves another site: dropped after 7 days, as today
  db.exec(`UPDATE domain_alias SET active_at = NULL, status = 'pending'`);
  sites.set("bakery-one.com", () => new Response("another site"));
  hostnames.get(a.cf_id)!.status = "pending";
  await checkPendingDomains(env);
  assert.equal(alias("bakery-one.com"), undefined);
});

await test("a founder's live address marked moved, proxied to us again: Cloudflare is asked to check it, no lapse email", async () => {
  zoneOf("bakery-one.com", [cname("old.bakery-one.com")], theirs);
  const id = connected("old.bakery-one.com", { live: true, cf: ["moved", "active"] });
  await checkPendingDomains(env);
  assert.ok(calls.some((c) => c.startsWith(`PATCH /zones/z_saas/custom_hostnames/${id}`)));
  hostnames.get(id)!.status = "active";
  await liveRecheck("old.bakery-one.com");
  assert.equal(isLiveRow("old.bakery-one.com"), true);
  assert.equal(founderMails().length, 0);
});

// ---------- The DNS copy ----------

await test('copy-dns: CNAMEs to us arrive as DNS only, the rest as it was; "*" stays proxied only with a catch-all', async () => {
  for (const catchall of [false, true]) {
    reset();
    const source: Zone = { id: "z_src", name: "bakery-one.com", token: "source-token-0123456789abcdef0123456789", status: "active", routes: [], dns: [cname("www.bakery-one.com"), cname("*.bakery-one.com"), cname("shop.bakery-one.com", true, "shops.other-co.com")] };
    const z = zoneOf("bakery-one.com", []);
    zones.push(source);
    if (catchall) db.prepare(`INSERT INTO domain_catchall (zone, company_id, app_name, env, account, zone_id, state, created_at, updated_at) VALUES ('bakery-one.com', 'c1', 'site', 'production', 'registrar', ?, 'live', ?, ?)`).run(z.id, ago(0), ago(0));
    const r = (await copyDns(env, { domain: "bakery-one.com", sourceToken: source.token, apply: true })) as any;
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(z.dns.map((x) => [x.name, !!x.proxied]), [["www.bakery-one.com", false], ["*.bakery-one.com", catchall], ["shop.bakery-one.com", true]]);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
