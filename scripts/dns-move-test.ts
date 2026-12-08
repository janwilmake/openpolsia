// Tests for Use Firmkit DNS (src/capabilities/domains/domain-dns-move.ts):
// the zone made in the registrar account, the records public DNS shows
// copied in (MX with its priority, SPF, DKIM, DMARC, www, the addresses
// connected here, a "*"; wrong shapes left out), the 2 nameservers
// answered, asked again (Cloudflare checks now, no second zone), the cron
// (active: the zone becomes the company's and the catch-all works on it;
// pending 14 days or the company deleted: dropped, its zone deleted;
// nameservers moved away again: no longer the company's), another company
// (refused; a pending move taken over only with the TXT proof), refusals
// (registered here, a zone already ours, the plan rule, the daily limit:
// 3, paid companies 10x)
// and the AI's tools (setupDomain firmkitDns, domainSteps).
// Nothing live: Cloudflare's API and DNS-over-HTTPS are faked (any other
// request fails the test); Node's SQLite stands in for D1, every migration
// applied. Run: npm run check:dns-move (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DNS_MOVES_PER_DAY, dnsMoveTick, scanPublicDns, startDnsMove } from "../src/capabilities/domains/domain-dns-move";
import { catchallTarget, setCatchall } from "../src/capabilities/domains/domain-catchall";
import { EDGE_SCRIPT } from "../src/capabilities/domains/edge-forward";
import { mcpDashboardTools } from "../src/mcp/mcp-dashboard";
import { runDomainsTool } from "../src/mcp/mcp-domains";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const DAY = 86_400_000;

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { meta: { changes: Number(r.changes) } };
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}

function freshDb() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@other.example', 1, '${now}', '${now}'), ('u3', 'Cy', 'cy@free.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES
      ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Other', 'other', 'manual', '${now}', 1), ('c3', 'u3', 'Free', 'free', 'manual', '${now}', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id, subscription_status) VALUES ('u1', 'cus_1', 'active'), ('u2', 'cus_2', 'active');
    INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at)
      VALUES ('dr_1', 'bought.com', 'c2', 'u2', 'site', 1, 'registered', 0, 1000, 1000, 1100, '{}', '${now}', '${now}', '${now}');
    INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, created_at, updated_at)
      VALUES ('shop.example.com', 'c1', 'shop', 'production', 't', '${now}', 'cf1', 'active', '${now}', '${now}');
  `);
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));

// ---------- Public DNS, faked ----------

/** "name|TYPE" -> answers as a resolver gives them ({name, type, data}) */
const dns = new Map<string, { name: string; type: number; data: string }[]>();
const T = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, DS: 43 } as const;
// A 2048-bit DKIM key: about 420 characters, two strings in DNS (255 + the rest)
const DKIM = "v=DKIM1; k=rsa; p=" + "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA" + "x".repeat(340) + "IDAQAB";
function publicDns() {
  dns.clear();
  const set = (name: string, type: keyof typeof T, ...data: string[]) => dns.set(`${name}|${type}`, data.map((d) => ({ name, type: T[type], data: d })));
  set("example.com", "A", "192.0.2.10");
  set("example.com", "MX", "10 aspmx.l.google.com.", "20 alt1.aspmx.l.google.com.");
  set("example.com", "TXT", '"v=spf1 include:_spf.google.com ~all"', '"google-site-verification=abc"');
  // www: a CNAME (the chain's A answers too)
  dns.set("www.example.com|A", [
    { name: "www.example.com", type: T.CNAME, data: "fallback.openpolsia.com." },
    { name: "fallback.openpolsia.com", type: T.A, data: "198.51.100.1" }
  ]);
  set("_dmarc.example.com", "TXT", '"v=DMARC1; p=none"');
  dns.set("google._domainkey.example.com|TXT", [{ name: "google._domainkey.example.com", type: T.TXT, data: `"${DKIM.slice(0, 255)}" "${DKIM.slice(255)}"` }]);
  // A mail subdomain's MX (Mailgun)
  set("mg.example.com", "MX", "10 mxa.mailgun.org.");
  // Our fallback's addresses (Cloudflare's)
  set("fallback.openpolsia.com", "A", "104.18.0.1");
  dns.set("shop.example.com|A", [{ name: "shop.example.com", type: T.CNAME, data: "fallback.openpolsia.com." }]);
  // Shapes that are never copied
  set("mail.example.com", "A", "not-an-ip");
  set("api.example.com", "A", "<script>");
  // An answer for another name than asked
  dns.set("blog.example.com|A", [{ name: "evil.example.org", type: T.A, data: "203.0.113.9" }]);
}
publicDns();
/** DoH answers 502 for these questions ("name|TYPE"), or all when true */
let dohDown: boolean | ((key: string) => boolean) = false;
/** A "*" at the current DNS: any made-up name under example.com answers this */
let starIp: string | null = null;

// ---------- Cloudflare, faked ----------

interface Zone {
  id: string;
  name: string;
  status: string;
  name_servers: string[];
  dns: any[];
  routes: any[];
}
const cf = { zones: [] as Zone[], calls: [] as { method: string; path: string }[], n: 0 };
function resetCf() {
  cf.zones = [{ id: "z_bought", name: "bought.com", status: "active", name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"], dns: [], routes: [] }];
  cf.calls = [];
}
resetCf();
const zone = (name: string) => cf.zones.find((z) => z.name === name);
const ok = (result: unknown) => Response.json({ success: true, errors: [], result, result_info: { total_pages: 1 } });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }] }, { status });
const scripts = new Set<string>();

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  if (u.hostname === "cloudflare-dns.com" || u.hostname === "dns.google") {
    const name = u.searchParams.get("name")!.toLowerCase();
    const type = u.searchParams.get("type")!;
    if (dohDown === true || (typeof dohDown === "function" && dohDown(`${name}|${type}`))) return new Response("down", { status: 502 });
    if (starIp && type === "A" && /^fk-[^.]+\.example\.com$/.test(name)) return Response.json({ Status: 0, Answer: [{ name, type: T.A, data: starIp }] });
    return Response.json({ Status: 0, AD: false, Answer: dns.get(`${name}|${type}`) || [] });
  }
  if (u.hostname !== "api.cloudflare.com") throw new Error("unexpected fetch: " + u.hostname);
  const path = u.pathname.replace("/client/v4", "");
  if ((req.headers.get("authorization") || "") !== "Bearer tok_reg") return err(403, 9109, "Unauthorized");
  cf.calls.push({ method: req.method, path });
  const body = req.method === "POST" || req.method === "PATCH" ? await req.json() : undefined;
  let m: RegExpMatchArray | null;
  if (path === "/zones" && req.method === "GET") return ok(cf.zones.filter((z) => z.name === u.searchParams.get("name")));
  if (path === "/zones" && req.method === "POST") {
    if (zone(body.name)) return err(400, 1061, "already exists");
    const z = { id: `z_${++cf.n}`, name: body.name, status: "pending", name_servers: ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"], dns: [], routes: [] };
    cf.zones.push(z);
    return ok(z);
  }
  if ((m = path.match(/^\/zones\/([^/]+)(\/activation_check)?$/))) {
    const z = cf.zones.find((x) => x.id === m![1]);
    if (!z) return err(404, 7003, "Could not route");
    if (m[2]) return ok({ id: z.id });
    if (req.method === "DELETE") {
      cf.zones = cf.zones.filter((x) => x !== z);
      return ok({ id: z.id });
    }
    return ok(z);
  }
  if ((m = path.match(/^\/zones\/([^/]+)\/(dns_records|workers\/routes)(?:\/([^/]+))?$/))) {
    const z = cf.zones.find((x) => x.id === m![1]);
    if (!z) return err(404, 7003, "Could not route");
    const list = m[2] === "dns_records" ? z.dns : z.routes;
    if (req.method === "GET") return ok(list);
    if (req.method === "POST") {
      if (m[2] === "workers/routes" && body.script && !scripts.has(body.script)) return err(400, 10007, "script_not_found");
      const r = { id: `r_${++cf.n}`, proxied: false, ...body };
      list.push(r);
      return ok(r);
    }
    if (req.method === "DELETE") {
      const i = list.findIndex((x: any) => x.id === m![3]);
      if (i < 0) return err(404, 81044, "not found");
      list.splice(i, 1);
      return ok({ id: m[3] });
    }
  }
  if ((m = path.match(/^\/accounts\/acc_reg\/workers\/scripts\/([^/]+)(\/subdomain)?$/))) {
    scripts.add(m[1]);
    return ok({ id: m[1] });
  }
  return err(404, 7000, "No route for that URI");
}) as typeof fetch;

const envOf = (d1: D1Database, more: Record<string, unknown> = {}): any => ({
  DB: d1,
  BETTER_AUTH_URL: "https://openpolsia.com",
  EDGE_FORWARD_SECRET: "s".repeat(40),
  CF_REGISTRAR_ACCOUNT_ID: "acc_reg",
  CF_REGISTRAR_TOKEN: "tok_reg",
  ...more
});
const recs = (name: string) => zone(name)!.dns.map((r: any) => `${r.type} ${r.name} ${r.content}${r.priority !== undefined ? ` ${r.priority}` : ""}${r.proxied ? " proxied" : ""}`).sort();

// ---------- Start ----------

await test("the scan: what public DNS shows for the usual names, a CNAME for the name it stands for, a * by a made-up name; wrong shapes left out", async () => {
  dns.set("fk-probe1.example.com|A", [{ name: "fk-probe1.example.com", type: T.A, data: "192.0.2.99" }]);
  const s = await scanPublicDns("example.com", ["shop.example.com", "elsewhere.org"], "probe1");
  dns.delete("fk-probe1.example.com|A");
  const shown = s.records.map((r) => `${r.type} ${r.name} ${r.content}${r.priority !== undefined ? ` ${r.priority}` : ""}`).sort();
  assert.deepEqual(shown, [
    "A *.example.com 192.0.2.99",
    "A example.com 192.0.2.10",
    "CNAME shop.example.com fallback.openpolsia.com",
    "CNAME www.example.com fallback.openpolsia.com",
    "MX example.com alt1.aspmx.l.google.com 20",
    "MX example.com aspmx.l.google.com 10",
    "TXT _dmarc.example.com v=DMARC1; p=none",
    "TXT example.com google-site-verification=abc",
    "TXT example.com v=spf1 include:_spf.google.com ~all",
    `TXT google._domainkey.example.com ${DKIM}`,
    "MX mg.example.com mxa.mailgun.org 10"
  ].sort());
  assert.deepEqual(s.unreachable, []);
});

await test("start: a zone in the registrar account, the records copied DNS-only, the 2 nameservers; nothing is the company's yet", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const r: any = await startDnsMove(env, "c1", "Example.com", { actor: "ada@acme.example" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state, "pending");
  assert.deepEqual(r.nameServers, ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"]);
  assert.match(r.next, /replace its nameservers with kim\.ns\.cloudflare\.com and lou\.ns\.cloudflare\.com/);
  assert.equal(r.copied.length, 10);
  // The DKIM key whole (two DNS strings joined: one value; Cloudflare splits it again)
  const dkim = zone("example.com")!.dns.find((x: any) => x.name === "google._domainkey.example.com");
  assert.equal(dkim.content, DKIM);
  assert.ok(DKIM.length > 400);
  assert.ok(recs("example.com").includes("MX mg.example.com mxa.mailgun.org 10"));
  assert.ok(recs("example.com").includes("MX example.com aspmx.l.google.com 10"));
  assert.ok(recs("example.com").includes("CNAME www.example.com fallback.openpolsia.com"));
  assert.ok(recs("example.com").includes("CNAME shop.example.com fallback.openpolsia.com"));
  assert.ok(!recs("example.com").some((x) => x.includes("proxied")), "DNS-only, as they were");
  assert.ok(!recs("example.com").some((x) => /not-an-ip|script|203\.0\.113\.9/.test(x)));
  const row = q(db, `SELECT * FROM dns_move`)[0];
  assert.deepEqual([row.zone, row.company_id, row.state, row.created_by], ["example.com", "c1", "pending", "ada@acme.example"]);
  assert.equal(q(db, `SELECT * FROM owned_zone`).length, 0, "pending proves nothing");
  // Asked again: Cloudflare checks now; no second zone, no second copy
  cf.calls = [];
  const again: any = await startDnsMove(env, "c1", "example.com");
  assert.equal(again.state, "pending");
  assert.deepEqual(cf.calls.map((c) => c.method + " " + c.path), [`PUT /zones/${row.zone_id}/activation_check`]);
  // A subdomain or a public suffix: the domain itself only
  assert.match(((await startDnsMove(env, "c1", "shop.example.com")) as any).error, /domain itself/);
});

await test("DNS-over-HTTPS unreachable: no answer on DNSSEC refuses; lookups that failed are listed by name", async () => {
  resetCf();
  const { d1 } = freshDb();
  dohDown = true;
  try {
    const r: any = await startDnsMove(envOf(d1), "c1", "example.com");
    assert.equal(r.ok, false);
    assert.match(r.error, /DNS didn't answer/);
    assert.equal(zone("example.com"), undefined);
    dohDown = (k) => k === "example.com|MX" || k === "_dmarc.example.com|TXT";
    const r2: any = await startDnsMove(envOf(d1), "c1", "example.com");
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.notLookedUp, ["example.com MX", "_dmarc.example.com TXT"]);
    assert.match(r2.warning, /example\.com MX, _dmarc\.example\.com TXT/);
    assert.ok(!recs("example.com").some((x) => x.startsWith("MX example.com ")));
  } finally {
    dohDown = false;
  }
});

await test("refused before anything is made: DNSSEC on (a DS record), records proxied by another Cloudflare account; our fallback's addresses are fine", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  dns.set("example.com|DS", [{ name: "example.com", type: T.DS, data: "2371 13 2 abcdef" }]);
  const sec: any = await startDnsMove(env, "c1", "example.com");
  assert.match(sec.error, /Turn DNSSEC off at your registrar first/);
  dns.delete("example.com|DS");
  // Proxied at another Cloudflare account: the apex shows Cloudflare's addresses
  dns.set("example.com|A", [{ name: "example.com", type: T.A, data: "104.21.5.6" }]);
  dns.set("example.com|AAAA", [{ name: "example.com", type: T.AAAA, data: "2606:4700:3030::6815:506" }]);
  const cfp: any = await startDnsMove(env, "c1", "example.com");
  assert.equal(cfp.ok, false);
  assert.match(cfp.error, /example\.com is proxied by Cloudflare at the current DNS/);
  assert.match(cfp.error, /DNS only/);
  assert.equal(zone("example.com"), undefined, "no zone made");
  // A flattened apex to our fallback (Cloudflare's addresses, ours): moved
  dns.set("example.com|A", [{ name: "example.com", type: T.A, data: "104.18.0.1" }]);
  dns.delete("example.com|AAAA");
  const ok: any = await startDnsMove(env, "c1", "example.com");
  assert.equal(ok.ok, true, ok.error);
  publicDns();
});

await test("refused: a domain registered here (another company's, or already ours), a zone already in our account, the plan rule, the daily limit", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  assert.match(((await startDnsMove(env, "c1", "bought.com")) as any).error, /another company/);
  assert.match(((await startDnsMove(env, "c2", "bought.com")) as any).note, /bought here/);
  cf.zones.push({ id: "z_x", name: "imported.com", status: "active", name_servers: [], dns: [], routes: [] });
  assert.match(((await startDnsMove(env, "c1", "imported.com")) as any).error, /already has a DNS zone in our Cloudflare account/);
  const free: any = await startDnsMove(env, "c3", "free.dev");
  assert.match(free.error, /Company plan/);
  assert.equal(zone("free.dev"), undefined, "no zone made");
  for (let i = 0; i < DNS_MOVES_PER_DAY; i++) assert.equal(((await startDnsMove(env, "c1", `site${i}.com`)) as any).ok, true);
  const over: any = await startDnsMove(env, "c1", "onemore.com");
  assert.match(over.error, /That's 3 DNS moves today/);
  assert.match(over.error, /raises this limit 10×/);
  assert.equal(zone("onemore.com"), undefined);
  assert.equal(q(db, `SELECT * FROM dns_move`).length, DNS_MOVES_PER_DAY);
  assert.equal(cf.calls.filter((c) => c.method === "DELETE").length, 0);
});

await test("another company: refused while pending, unless the TXT proof at the current DNS; never once active", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  const zoneId = q(db, `SELECT zone_id FROM dns_move`)[0].zone_id;
  const r: any = await startDnsMove(env, "c2", "example.com");
  assert.equal(r.ok, false);
  assert.match(r.error, /add a TXT record _firmkit\.example\.com with the value firmkit-dns=c2/);
  // The proof for another company doesn't count
  dns.set("_firmkit.example.com|TXT", [{ name: "_firmkit.example.com", type: T.TXT, data: '"firmkit-dns=c9"' }]);
  assert.equal(((await startDnsMove(env, "c2", "example.com")) as any).ok, false);
  dns.set("_firmkit.example.com|TXT", [{ name: "_firmkit.example.com", type: T.TXT, data: '"firmkit-dns=c2"' }]);
  const took: any = await startDnsMove(env, "c2", "example.com");
  assert.equal(took.ok, true);
  assert.equal(took.takenOver, true);
  assert.deepEqual(took.nameServers, ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"], "the same zone");
  assert.deepEqual(q(db, `SELECT company_id, zone_id FROM dns_move`), [{ company_id: "c2", zone_id: zoneId }]);
  assert.equal(cf.zones.filter((z) => z.name === "example.com").length, 1);
  // Active: the proof doesn't take it anymore
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  dns.set("_firmkit.example.com|TXT", [{ name: "_firmkit.example.com", type: T.TXT, data: '"firmkit-dns=c1"' }]);
  assert.match(((await startDnsMove(env, "c1", "example.com")) as any).error, /another company/);
  dns.delete("_firmkit.example.com|TXT");
});

// ---------- The cron ----------

await test("the cron: active at Cloudflare -> the company's zone, and the catch-all works on it; the nameservers leaving again ends it", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  await dnsMoveTick(env);
  assert.equal(q(db, `SELECT state FROM dns_move`)[0].state, "pending");
  assert.match(((await setCatchall(env, "c1", "example.com", "hub")) as any).error, /isn't a domain bought or moved here/);
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  assert.equal(q(db, `SELECT state FROM dns_move`)[0].state, "active");
  assert.deepEqual(q(db, `SELECT zone, company_id, account, source FROM owned_zone`), [{ zone: "example.com", company_id: "c1", account: "registrar", source: "dns-move" }]);
  // The catch-all on it (the edge worker deployed)
  scripts.add(EDGE_SCRIPT);
  const ca: any = await setCatchall(env, "c1", "example.com", "hub");
  assert.equal(ca.ok && ca.live, true, ca.error || ca.problem);
  assert.equal(zone("example.com")!.routes[0].pattern, "*.example.com/*");
  assert.deepEqual(await catchallTarget(d1, "alice.example.com"), { companyId: "c1", app: "hub", env: "production" });
  // A day later the nameservers left (Cloudflare: moved): no longer the company's
  zone("example.com")!.status = "moved";
  await dnsMoveTick(env, Date.now() + 2 * DAY);
  assert.equal(q(db, `SELECT * FROM owned_zone`).length, 0);
  assert.equal(q(db, `SELECT * FROM dns_move`).length, 0);
  assert.equal(await catchallTarget(d1, "alice.example.com"), null);
});

await test("the cron: a pending zone the domain's nameservers point at is never deleted (14 days or the company deleted); Cloudflare is asked to check it", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  dns.set("example.com|NS", [{ name: "example.com", type: T.NS, data: "kim.ns.cloudflare.com." }, { name: "example.com", type: T.NS, data: "lou.ns.cloudflare.com." }]);
  cf.calls = [];
  await dnsMoveTick(env, Date.now() + 15 * DAY);
  assert.ok(zone("example.com"), "kept");
  assert.equal(q(db, `SELECT state FROM dns_move`)[0].state, "pending");
  assert.ok(cf.calls.some((c) => c.method === "PUT" && c.path.endsWith("/activation_check")));
  assert.ok(!cf.calls.some((c) => c.method === "DELETE"));
  // DNS not answering: kept too
  dohDown = (k) => k === "example.com|NS";
  await dnsMoveTick(env, Date.now() + 15 * DAY);
  dohDown = false;
  assert.ok(zone("example.com"));
  // The company deleted: still kept (logged for an admin)
  db.prepare(`DELETE FROM "company" WHERE id = 'c1'`).run();
  await dnsMoveTick(env, Date.now() + 15 * DAY);
  assert.ok(zone("example.com"));
  assert.equal(q(db, `SELECT * FROM owned_zone`).length, 0, "nobody's here");
  // ... and once Cloudflare activates it: the row goes, the zone stays (an admin decides)
  zone("example.com")!.status = "active";
  await dnsMoveTick(env, Date.now() + 15 * DAY);
  assert.ok(zone("example.com"));
  assert.equal(q(db, `SELECT * FROM dns_move`).length, 0);
  assert.equal(q(db, `SELECT * FROM owned_zone`).length, 0);
  dns.delete("example.com|NS");
});

await test("the cron: an active move whose company was deleted stops being anyone's (the zone keeps serving the domain)", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  assert.equal(q(db, `SELECT * FROM owned_zone`).length, 1);
  db.prepare(`DELETE FROM "company" WHERE id = 'c1'`).run();
  await dnsMoveTick(env);
  assert.equal(q(db, `SELECT * FROM owned_zone`).length, 0);
  assert.equal(q(db, `SELECT * FROM dns_move`).length, 0);
  assert.ok(zone("example.com"), "not deleted");
});

await test("the cron: pending for 14 days, or the company deleted: dropped and its zone deleted; an active zone is never deleted", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  await startDnsMove(env, "c2", "example.org");
  await dnsMoveTick(env, Date.now() + 13 * DAY);
  assert.equal(q(db, `SELECT * FROM dns_move`).length, 2);
  db.prepare(`DELETE FROM "company" WHERE id = 'c2'`).run();
  await dnsMoveTick(env, Date.now() + 13 * DAY);
  assert.deepEqual(q(db, `SELECT zone FROM dns_move`).map((r) => r.zone), ["example.com"]);
  assert.equal(zone("example.org"), undefined);
  await dnsMoveTick(env, Date.now() + 15 * DAY);
  assert.equal(q(db, `SELECT * FROM dns_move`).length, 0);
  assert.equal(zone("example.com"), undefined);
  // Active just before expiring: kept, the company's
  await startDnsMove(env, "c1", "example.net");
  zone("example.net")!.status = "active";
  await dnsMoveTick(env, Date.now() + 15 * DAY);
  assert.ok(zone("example.net"));
  assert.equal(q(db, `SELECT company_id FROM owned_zone WHERE zone = 'example.net'`)[0].company_id, "c1");
});

// ---------- The AI's tools ----------

await test("setupDomain firmkitDns starts it (only that) and answers the nameservers; domainSteps shows the move", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const ctx: any = { db: d1, env, companyId: "c1", companySlug: "acme", sql: { exec: () => [] }, mcp: { origin: "https://openpolsia.com" } };
  const dash = mcpDashboardTools(ctx) as any;
  assert.match(dash.setupDomain.inputSchema.shape.firmkitDns.description, /2 nameservers/);
  const out = await dash.setupDomain.execute({ app: "site", domain: "example.com", www: true, bare: true, preview: false, wildcard: false, email: false, firmkitDns: true });
  assert.equal(out.error, undefined, out.error);
  assert.deepEqual(out.nameServers, ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"]);
  assert.equal(q(db, `SELECT * FROM custom_domain WHERE company_id = 'c1'`).length, 1, "no address connected by it");
  const steps = await dash.domainSteps.execute({ domain: "www.example.com", share: false });
  assert.equal(steps.firmkitDns.state, "pending");
  assert.deepEqual(steps.firmkitDns.nameServers, ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"]);
  // Another company's move isn't shown
  const other = mcpDashboardTools({ ...ctx, companyId: "c2", companySlug: "other" }) as any;
  const theirs = await other.domainSteps.execute({ domain: "example.com", share: false });
  assert.equal(theirs.firmkitDns, undefined);
  // Free plan: the paywall
  const free = mcpDashboardTools({ ...ctx, companyId: "c3", companySlug: "free" }) as any;
  const pw = await free.setupDomain.execute({ app: "site", domain: "free.dev", www: true, bare: true, preview: false, wildcard: false, email: false, firmkitDns: true });
  assert.ok(pw.paywall || /plan/i.test(pw.error));
});

await test("the domains tool on a zone moved here: dns, addRecord (SRV, CAA), deleteRecord of the copied *; the owner only; no renewals or transfers", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  starIp = "192.0.2.99";
  await startDnsMove(env, "c1", "example.com");
  starIp = null;
  // Pending: not the company's yet, so not here
  const state = (user: string) => ({ grant: { user_id: user }, origin: "https://openpolsia.com" }) as any;
  const call = async (user: string, a: Record<string, unknown>) => JSON.parse((await runDomainsTool(env, state(user), a)).content[0].text);
  assert.match((await call("u1", { action: "dns", domain: "example.com" })).error, /isn't a domain bought or moved here/);
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  const list = await call("u1", { action: "list" });
  assert.deepEqual(list.dnsHere, [{ domain: "example.com", company: "acme" }]);
  const shown = await call("u1", { action: "dns", domain: "example.com" });
  assert.match(shown.records, /MX example\.com aspmx\.l\.google\.com priority 10/);
  // Another account: nothing
  assert.match((await call("u2", { action: "dns", domain: "example.com" })).error, /isn't a domain bought or moved here/);
  // SRV and CAA
  const srv = await call("u1", { action: "addRecord", domain: "example.com", type: "SRV", name: "_sip._tcp", content: "10 5 5060 sip.example.com" });
  assert.equal(srv.added, true, srv.error);
  const caa = await call("u1", { action: "addRecord", domain: "example.com", type: "CAA", name: "@", content: '0 issue "letsencrypt.org"' });
  assert.equal(caa.added, true, caa.error);
  const z = zone("example.com")!;
  const srvRec = z.dns.find((r: any) => r.type === "SRV");
  assert.deepEqual([srvRec.name, srvRec.data], ["_sip._tcp.example.com", { priority: 10, weight: 5, port: 5060, target: "sip.example.com" }]);
  assert.equal(srvRec.content, undefined, "sent as fields");
  assert.deepEqual(z.dns.find((r: any) => r.type === "CAA").data, { flags: 0, tag: "issue", value: "letsencrypt.org" });
  assert.match((await call("u1", { action: "addRecord", domain: "example.com", type: "SRV", name: "sip", content: "10 5 5060 sip.example.com" })).error, /_service\._protocol/);
  assert.match((await call("u1", { action: "updateRecord", domain: "example.com", id: srvRec.id, content: "1 1 1 a.example.com" })).error, /delete it and add it again/);
  // The copied "*" (it would block a catch-all): deleted
  const star = z.dns.find((r: any) => r.name === "*.example.com");
  assert.ok(star, "copied");
  assert.equal((await call("u1", { action: "deleteRecord", domain: "example.com", id: star.id })).deleted, true);
  assert.ok(!z.dns.some((r: any) => r.name === "*.example.com"));
  // Registered elsewhere: no renewals, moves or transfers here
  assert.match((await call("u1", { action: "autoRenew", domain: "example.com", on: false })).error, /registered elsewhere/);
  assert.match((await call("u1", { action: "transferOut", domain: "example.com" })).error, /registered elsewhere/);
  void db;
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
