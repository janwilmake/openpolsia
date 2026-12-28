// Tests for Use Firmkit DNS (src/capabilities/domains/domain-dns-move.ts):
// the zone made in the registrar account, the records public DNS shows
// copied in (MX with its priority, SPF, DKIM, DMARC, www, the addresses
// connected here, a "*"; wrong shapes left out), the 2 nameservers
// answered, asked again (Cloudflare checks now, no second zone), the cron
// (active: the zone becomes the company's and the catch-all works on it;
// pending 14 days or the company deleted: dropped, its zone deleted;
// nameservers moved away again: no longer the company's), another company
// (refused; a pending move taken over only with the TXT proof), refusals
// (registered here, a zone already ours, an unknown company, the daily limit:
// 3, paid companies 10x)
// and the AI's tools (setupDomain firmkitDns, domainSteps).
// Nothing live: Cloudflare's API and DNS-over-HTTPS are faked (any other
// request fails the test); Node's SQLite stands in for D1, every migration
// applied. Run: npm run check:dns-move (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// The second part first: its modules load in the order the worker needs
import "../src/late-part";
import { DNS_MOVES_PER_DAY, alertIfMovedLapse, dnsMoveTick, scanPublicDns, startDnsMove } from "../src/capabilities/domains/domain-dns-move";
import { ownDns } from "../src/capabilities/domains/domain-own-dns";
import { grantZone, handleCatchallAdmin, setCatchall } from "../src/capabilities/domains/domain-catchall";
import { catchallTarget } from "../src/capabilities/domains/host-routes";
import { EDGE_SCRIPT } from "../src/capabilities/domains/edge-forward";
import { mcpDashboardTools } from "../src/mcp/mcp-dashboard";
import { connectAppDomain, setupDomain } from "../src/capabilities/domains/domain-setup";
import { DOMAIN_PANEL_SCRIPT, domainPanelHTML } from "../src/capabilities/domains/pages/domain-panel";
import { runDomainsTool } from "../src/mcp/mcp-domains";
import { setPaid } from "./paid-fixture";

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
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_1'), ('u2', 'cus_2');
    INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at)
      VALUES ('dr_1', 'bought.com', 'c2', 'u2', 'site', 1, 'registered', 0, 1000, 1000, 1100, '{}', '${now}', '${now}', '${now}');
    INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, created_at, updated_at)
      VALUES ('shop.example.com', 'c1', 'shop', 'production', 't', '${now}', 'cf1', 'active', '${now}', '${now}');
  `);
  for (const u of ["u1", "u2"]) setPaid(db, u);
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
/** Resend's email domains, faked: what was asked */
const resend = { calls: [] as string[], made: [] as any[], fail: false };
/** Emails sent (Resend, faked): the founder's reminder, the admins' alerts */
const emails: { to: string; subject: string; text: string; html: string }[] = [];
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
const saas = new Map<string, string>();
let saasDown = false;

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
  if (u.hostname === "api.resend.com" && u.pathname.startsWith("/domains")) {
    // Email domains (mail-domain.ts): made, verified, listed
    resend.calls.push(`${req.method} ${u.pathname}`);
    if (resend.fail) return Response.json({ name: "application_error", message: "down" }, { status: 500 });
    if (req.method === "POST" && u.pathname === "/domains") {
      const b = (await req.json()) as any;
      resend.made.push(b);
      return Response.json({
        id: `rd_${resend.made.length}`,
        name: b.name,
        status: "not_started",
        records: [
          { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=MIGfMA0GCSqGSIb3DQEB", status: "not_started" },
          { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.eu-west-1.amazonses.com", priority: 10, status: "not_started" },
          { record: "SPF", name: "send", type: "TXT", value: "v=spf1 include:amazonses.com ~all", status: "not_started" },
          ...(b.capabilities?.receiving === "enabled" ? [{ record: "Receiving", name: "@", type: "MX", value: "inbound-smtp.eu-west-1.amazonaws.com", priority: 10, status: "not_started" }] : [])
        ]
      });
    }
    if (req.method === "GET" && u.pathname === "/domains") return Response.json({ data: [] });
    return Response.json({ object: "domain", id: u.pathname.split("/")[2], status: "pending", records: [] });
  }
  if (u.hostname === "api.resend.com") {
    const b = (await req.json()) as any;
    emails.push({ to: [b.to].flat().join(","), subject: String(b.subject), text: String(b.text || ""), html: String(b.html || "") });
    return Response.json({ id: "em_" + emails.length });
  }
  if (u.hostname !== "api.cloudflare.com") throw new Error("unexpected fetch: " + u.hostname);
  const path = u.pathname.replace("/client/v4", "");
  // Cloudflare for SaaS (the addresses connected here)
  if (path.startsWith("/zones/z_saas/custom_hostnames")) {
    if (saasDown) return err(500, 1, "internal");
    const id = path.split("/")[4];
    const b = req.method === "GET" || req.method === "DELETE" ? null : ((await req.json()) as any);
    if (b?.hostname) saas.set(`ch_${++cf.n}`, b.hostname);
    const key = id || [...saas.keys()].at(-1)!;
    return ok({ id: key, hostname: saas.get(key), status: "pending", ssl: { status: "pending_validation", method: b?.ssl?.method || "http" } });
  }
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
    if (req.method === "PATCH") {
      const r = list.find((x: any) => x.id === m![3]);
      return r ? ok(Object.assign(r, body)) : err(404, 81044, "not found");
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
  RESEND_API_KEY: "re_test",
  ADMIN_EMAILS: "admin@example.com",
  ...more
});
/** The zone's records but email's (resend._domainkey, send., the receiving MX) */
const siteRecs = (name: string) => recs(name).filter((r) => !/resend\._domainkey\.|^(MX|TXT) send\.|inbound-smtp/.test(r));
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
  // ... as a CNAME to it: an A record to Cloudflare's address in a Cloudflare zone is Error 1000
  assert.ok(recs("example.com").includes("CNAME example.com fallback.openpolsia.com"), recs("example.com").join("\n"));
  assert.ok(!recs("example.com").some((x) => x.includes("104.18.0.1")));
  publicDns();
});

await test("refused: a domain registered here (another company's, or already ours), a zone already in our account, no plan rule, the daily limit", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  assert.match(((await startDnsMove(env, "c1", "bought.com")) as any).error, /another company/);
  assert.match(((await startDnsMove(env, "c2", "bought.com")) as any).note, /bought here/);
  cf.zones.push({ id: "z_x", name: "imported.com", status: "active", name_servers: [], dns: [], routes: [] });
  assert.match(((await startDnsMove(env, "c1", "imported.com")) as any).error, /already has a DNS zone in our Cloudflare account/);
  // No plan rule (pricing v3): a company without a subscription moves one too; an unknown company doesn't
  assert.equal(((await startDnsMove(env, "c3", "free.dev")) as any).ok, true);
  const none: any = await startDnsMove(env, "c9", "nobody.dev");
  assert.match(none.error, /No such company/);
  assert.equal(zone("nobody.dev"), undefined, "no zone made");
  for (let i = 0; i < DNS_MOVES_PER_DAY; i++) assert.equal(((await startDnsMove(env, "c1", `site${i}.com`)) as any).ok, true);
  const over: any = await startDnsMove(env, "c1", "onemore.com");
  assert.match(over.error, /That's 3 DNS moves today/);
  assert.match(over.error, /raises this limit 10×/);
  assert.equal(zone("onemore.com"), undefined);
  assert.equal(q(db, `SELECT * FROM dns_move WHERE company_id = 'c1'`).length, DNS_MOVES_PER_DAY);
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
  // Live addresses on the domain (and one elsewhere): read again at the next cron run
  const fresh = new Date().toISOString();
  const settled = new Date(Date.now() - 2 * 60_000).toISOString();
  db.exec(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, created_at, updated_at, active_at) VALUES
    ('www.example.com', 'c1', 'site', 'production', 't', '${fresh}', 'cf1', 'active', '${fresh}', '${settled}', '${fresh}'),
    ('new.example.com', 'c1', 'shop', 'production', 't', '${fresh}', 'cf3', 'active', '${fresh}', '${fresh}', '${fresh}'),
    ('www.other.org', 'c1', 'site', 'production', 't', '${fresh}', 'cf2', 'active', '${fresh}', '${fresh}', '${fresh}')`);
  db.exec(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, created_at, updated_at, active_at) VALUES ('example.com', 'www.example.com', 'c1', '${fresh}', '${fresh}', '${fresh}')`);
  await dnsMoveTick(env);
  assert.equal(q(db, `SELECT state FROM dns_move`)[0].state, "active");
  const age = (t: string, h: string) => Date.now() - Date.parse(q(db, `SELECT updated_at FROM ${t} WHERE hostname = '${h}'`)[0].updated_at);
  assert.ok(age("custom_domain", "www.example.com") > 60 * 60_000 && age("custom_domain", "www.example.com") < 6 * 60 * 60_000, "due for the hourly recheck, still trusted");
  assert.ok(age("custom_domain", "new.example.com") < 60_000, "one that changed in the last minute (it may be new at its company) keeps its time");
  assert.ok(age("domain_alias", "example.com") > 60 * 60_000, "the bare domain too");
  assert.ok(age("custom_domain", "www.other.org") < 60_000, "another domain's address is left alone");
  db.exec(`DELETE FROM custom_domain; DELETE FROM domain_alias`);
  // One of them found not served afterwards: the admins hear once (a day); another domain's: not
  const before = emails.filter((e) => e.to.includes("admin@example.com")).length;
  await alertIfMovedLapse(env, "www.example.com", "moved/active");
  await alertIfMovedLapse(env, "www.example.com", "moved/active");
  await alertIfMovedLapse(env, "www.other.org", "moved/active");
  const moveAlerts = emails.filter((e) => e.to.includes("admin@example.com")).slice(before);
  assert.equal(moveAlerts.length, 1);
  assert.match(moveAlerts[0].subject, /www\.example\.com stopped working after its DNS moved here/);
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

await test("the daily check while the domain moves to another of the founder's companies: the zone keeps its DNS move there, and the next check ends both", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  db.exec(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c9', 'u1', 'Side', 'side', 'manual', '2026-01-01', 1)`);
  await startDnsMove(env, "c1", "example.com");
  const z = zone("example.com")!;
  z.status = "active";
  await dnsMoveTick(env, Date.now() + 3_600_000);
  assert.equal(q(db, `SELECT state FROM dns_move`)[0].state, "active");
  let moved = false;
  Object.defineProperty(z, "status", { get: () => (moved || ((moved = true), db.exec(`UPDATE owned_zone SET company_id = 'c9'; UPDATE dns_move SET company_id = 'c9'`)), "moved"), configurable: true });
  await dnsMoveTick(env, Date.now() + 2 * DAY);
  assert.ok(moved);
  assert.deepEqual([q(db, `SELECT company_id FROM owned_zone`), q(db, `SELECT company_id FROM dns_move`)], [[{ company_id: "c9" }], [{ company_id: "c9" }]]);
  await dnsMoveTick(env, Date.now() + 4 * DAY);
  assert.deepEqual([q(db, `SELECT 1 FROM owned_zone`).length, q(db, `SELECT 1 FROM dns_move`).length], [0, 0]);
});

const NS_OURS = () => dns.set("example.com|NS", [{ name: "example.com", type: T.NS, data: "kim.ns.cloudflare.com." }, { name: "example.com", type: T.NS, data: "lou.ns.cloudflare.com." }]);
const NS_AWAY = () => dns.set("example.com|NS", [{ name: "example.com", type: T.NS, data: "ns1.registrar.example." }]);
const HOUR = 3_600_000;

await test("expiry: a pending zone is deleted only after two looks 48 hours apart found the nameservers elsewhere; pointing at us (a switch on day 13) keeps it", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  const t0 = Date.now() + 14 * DAY + HOUR;
  NS_AWAY();
  cf.calls = [];
  await dnsMoveTick(env, t0);
  assert.ok(zone("example.com"), "the first look: kept");
  assert.ok(q(db, `SELECT ns_away_at FROM dns_move`)[0].ns_away_at);
  assert.ok(cf.calls.some((c) => c.method === "PUT" && c.path.endsWith("/activation_check")), "Cloudflare checks too");
  await dnsMoveTick(env, t0 + 47 * HOUR);
  assert.ok(zone("example.com"), "47 hours later: kept");
  // The founder switched (resolvers caught up): pointing at us, the clock starts over
  NS_OURS();
  await dnsMoveTick(env, t0 + 47.5 * HOUR);
  assert.equal(q(db, `SELECT ns_away_at FROM dns_move`)[0].ns_away_at, null);
  // ... a resolver answers the old ones again: a new first look, not a delete
  NS_AWAY();
  await dnsMoveTick(env, t0 + 49 * HOUR);
  assert.ok(zone("example.com"));
  await dnsMoveTick(env, t0 + 96 * HOUR);
  assert.ok(zone("example.com"), "47 hours after that look: kept");
  // DNS not answering: never a delete
  dohDown = (k) => k === "example.com|NS";
  await dnsMoveTick(env, t0 + 98 * HOUR);
  dohDown = false;
  assert.ok(zone("example.com"));
  // Two looks 48 hours apart, both elsewhere: deleted
  await dnsMoveTick(env, t0 + 98 * HOUR + 1);
  assert.equal(zone("example.com"), undefined);
  assert.equal(q(db, `SELECT * FROM dns_move`).length, 0);
  dns.delete("example.com|NS");
});

await test("a takeover with the TXT proof starts the clock over: no delete after one look, the new owner gets their own reminder", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  NS_AWAY();
  await dnsMoveTick(env, Date.now() + 12 * DAY + HOUR);
  await dnsMoveTick(env, Date.now() + 14 * DAY + HOUR);
  const before = q(db, `SELECT ns_away_at, reminded_at FROM dns_move`)[0];
  assert.ok(before.ns_away_at && before.reminded_at, "company A: reminded, one look elsewhere");
  dns.set("_firmkit.example.com|TXT", [{ name: "_firmkit.example.com", type: T.TXT, data: '"firmkit-dns=c2"' }]);
  assert.equal(((await startDnsMove(env, "c2", "example.com")) as any).takenOver, true);
  dns.delete("_firmkit.example.com|TXT");
  assert.deepEqual(q(db, `SELECT company_id, ns_away_at, reminded_at FROM dns_move`), [{ company_id: "c2", ns_away_at: null, reminded_at: null }]);
  emails.length = 0;
  await dnsMoveTick(env, Date.now() + 12 * DAY + HOUR);
  assert.equal(emails.filter((e) => e.to === "bob@other.example").length, 1, "company B's reminder");
  // Its own 14 days up: the first look only, kept
  await dnsMoveTick(env, Date.now() + 14 * DAY + 50 * HOUR);
  assert.ok(zone("example.com"));
  dns.delete("example.com|NS");
});

await test("day 12: the company's owner gets one reminder with the nameservers; none when they point at us already", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  NS_AWAY();
  emails.length = 0;
  await dnsMoveTick(env, Date.now() + 11 * DAY);
  assert.equal(emails.length, 0, "not before day 12");
  await dnsMoveTick(env, Date.now() + 12 * DAY + HOUR);
  await dnsMoveTick(env, Date.now() + 12 * DAY + 2 * HOUR);
  const mine = emails.filter((e) => e.to === "ada@acme.example");
  assert.equal(mine.length, 1, "once");
  assert.match(mine[0].subject, /example\.com: set the nameservers by \d{4}-\d{2}-\d{2}/);
  assert.match(mine[0].text, /kim\.ns\.cloudflare\.com/);
  assert.match(mine[0].text, /the move is cancelled\. Nothing changes for the domain/);
  assert.match(mine[0].text, /up to 48 hours/);
  assert.match(mine[0].text, /\nOpenPolsia$/);
  // A Firmkit founder: Firmkit's name
  db.prepare(`UPDATE "user" SET brand = 'firmkit' WHERE id = 'u2'`).run();
  await startDnsMove(env, "c2", "example.net");
  dns.set("example.net|NS", [{ name: "example.net", type: T.NS, data: "ns1.registrar.example." }]);
  emails.length = 0;
  await dnsMoveTick(env, Date.now() + 12 * DAY + HOUR);
  const fk = emails.filter((e) => e.to === "bob@other.example");
  assert.equal(fk.length, 1);
  assert.match(fk[0].text, /\nFirmkit$/);
  assert.doesNotMatch(fk[0].text + fk[0].subject, /OpenPolsia/);
  dns.delete("example.net|NS");
  // Already pointing at us: no email, a check at Cloudflare
  await startDnsMove(env, "c2", "example.org");
  dns.set("example.org|NS", [{ name: "example.org", type: T.NS, data: "kim.ns.cloudflare.com." }]);
  emails.length = 0;
  cf.calls = [];
  await dnsMoveTick(env, Date.now() + 12 * DAY + HOUR);
  assert.equal(emails.filter((e) => e.to === "bob@other.example").length, 0);
  assert.ok(cf.calls.some((c) => c.method === "PUT" && c.path.endsWith("/activation_check")));
  assert.ok(q(db, `SELECT reminded_at FROM dns_move WHERE zone = 'example.org'`)[0].reminded_at);
  dns.delete("example.org|NS");
  dns.delete("example.com|NS");
});

await test("the company deleted: a pending zone whose nameservers point at it, or an active one, is kept as orphaned (admins emailed, shown to admins); one pointing elsewhere goes after 48 hours", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  await startDnsMove(env, "c2", "example.org");
  await startDnsMove(env, "c2", "example.net");
  NS_OURS();
  dns.set("example.org|NS", [{ name: "example.org", type: T.NS, data: "ns1.registrar.example." }]);
  zone("example.net")!.status = "active";
  db.prepare(`DELETE FROM "company" WHERE id IN ('c1', 'c2')`).run();
  emails.length = 0;
  await dnsMoveTick(env);
  const rows = Object.fromEntries(q(db, `SELECT zone, state FROM dns_move`).map((r) => [r.zone, r.state]));
  assert.deepEqual(rows, { "example.com": "orphaned", "example.org": "pending", "example.net": "orphaned" });
  assert.ok(zone("example.com") && zone("example.org") && zone("example.net"), "nothing deleted yet");
  const alerts = emails.filter((e) => e.to.includes("admin@example.com"));
  assert.equal(alerts.length, 2);
  assert.ok(alerts.some((a) => /example\.com has no company/.test(a.subject)));
  assert.match(alerts[0].html, /zone-grant/);
  assert.equal(q(db, `SELECT * FROM owned_zone`).length, 0);
  // Orphaned: left alone by the cron; the admin listing shows them
  await dnsMoveTick(env, Date.now() + 49 * HOUR);
  assert.equal(zone("example.org"), undefined, "elsewhere twice, 48 hours apart: deleted");
  assert.ok(zone("example.com") && zone("example.net"));
  const url = new URL("https://openpolsia.com/admin/api/domains/catchalls");
  const listed = (await (await handleCatchallAdmin(new Request(url), env, url))!.json()) as any;
  assert.deepEqual(listed.dnsMoves.map((m: any) => [m.zone, m.state]).sort(), [["example.com", "orphaned"], ["example.net", "orphaned"]]);
  // Nobody can start a move on it; an admin gives it back with its DNS editing
  assert.match(((await startDnsMove(env, "c3", "example.com")) as any).error, /without a company/);
  // Still pending at Cloudflare: a pending move of that company again (fresh clock), its own once active
  const g = await grantZone(env, { zone: "example.com", company: "free", account: "registrar" });
  assert.equal(g.ok, true, (g as any).error);
  assert.match((g as any).dnsMove, /pending/);
  assert.deepEqual(q(db, `SELECT company_id, state, ns_away_at, reminded_at FROM dns_move WHERE zone = 'example.com'`), [{ company_id: "c3", state: "pending", ns_away_at: null, reminded_at: null }]);
  assert.equal(q(db, `SELECT * FROM owned_zone WHERE zone = 'example.com'`).length, 0);
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  assert.deepEqual(q(db, `SELECT company_id, source FROM owned_zone WHERE zone = 'example.com'`), [{ company_id: "c3", source: "dns-move" }]);
  assert.deepEqual(q(db, `SELECT company_id, state FROM dns_move WHERE zone = 'example.com'`), [{ company_id: "c3", state: "active" }]);
  // An active orphan: given back at once, with DNS editing
  const g2 = await grantZone(env, { zone: "example.net", company: "free", account: "registrar" });
  assert.equal(g2.ok, true, (g2 as any).error);
  assert.deepEqual(q(db, `SELECT company_id, source FROM owned_zone WHERE zone = 'example.net'`), [{ company_id: "c3", source: "dns-move" }]);
  assert.deepEqual(q(db, `SELECT company_id, state FROM dns_move WHERE zone = 'example.net'`), [{ company_id: "c3", state: "active" }]);
  dns.delete("example.com|NS");
  dns.delete("example.org|NS");
});

await test("an admin's zone-grant doesn't take a founder's DNS move without --force", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  const r = await grantZone(env, { zone: "example.com", company: "other", account: "registrar" });
  assert.equal(r.ok, false);
  assert.match((r as any).error, /DNS move of company c1.*--force/);
  assert.equal(q(db, `SELECT company_id FROM owned_zone`)[0].company_id, "c1");
  const forced = await grantZone(env, { zone: "example.com", company: "other", account: "registrar", force: true });
  assert.equal(forced.ok, true);
  assert.deepEqual(q(db, `SELECT company_id, source FROM owned_zone`), [{ company_id: "c2", source: "admin" }]);
  assert.equal(q(db, `SELECT * FROM dns_move`).length, 0);
});

await test("a TXT value over 2048 characters or an answer of the wrong shape is listed in notCopied, not dropped silently", async () => {
  resetCf();
  const { d1 } = freshDb();
  const long = "v=verify " + "a".repeat(2100);
  dns.set("_dmarc.example.com|TXT", [{ name: "_dmarc.example.com", type: T.TXT, data: `"${long.slice(0, 255)}" "${long.slice(255)}"` }]);
  const r: any = await startDnsMove(envOf(d1), "c1", "example.com");
  assert.equal(r.ok, true);
  assert.ok(r.notCopied.includes("_dmarc.example.com TXT: 2109 characters, the most is 2048: add it by hand"), JSON.stringify(r.notCopied));
  assert.ok(r.notCopied.includes("mail.example.com A: not a valid value"));
  assert.ok(r.notCopied.includes("api.example.com A: not a valid value"));
  assert.ok(!JSON.stringify(r.notCopied).includes("<script>"), "the answer itself isn't repeated");
  publicDns();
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
  // Without a subscription: no paywall for an own domain (pricing v3)
  const free = mcpDashboardTools({ ...ctx, companyId: "c3", companySlug: "free" }) as any;
  const pw = await free.setupDomain.execute({ app: "site", domain: "free.dev", www: true, bare: true, preview: false, wildcard: false, email: false, firmkitDns: true });
  assert.equal(pw.paywall, undefined, JSON.stringify(pw));
});

/** The dashboard tools of a company; the app always exists. */
const toolsOf = (d1: any, env: any) => (companyId: string, slug: string) =>
  mcpDashboardTools({ db: d1, env, companyId, companySlug: slug, sql: { exec: () => [] }, mcp: { origin: "https://openpolsia.com" }, apps: { hasApp: () => true, ownDomains: async () => null } } as any) as any;
const setupArgs = { app: "site", www: true, bare: true, preview: false, wildcard: false, email: false, primary: false, firmkitDns: false };
const rec = (type: string, name: string, content: string, more: object = {}) => zone("bought.com")!.dns.push({ id: `r_${++cf.n}`, type, name, content, proxied: false, ...more } as any);
const a = (name: string, data: string) => dns.set(`${name}|A`, [{ name, type: T.A, data }]);
/** bought.com is c2's and its zone is in use here. */
function boughtHereDb() {
  resetCf();
  publicDns();
  saas.clear();
  const { db, d1 } = freshDb();
  const env = envOf(d1, { CF_SAAS_TOKEN: "saas", CF_ZONE_ID: "z_saas" });
  dns.set("bought.com|NS", [{ name: "bought.com", type: T.NS, data: "ada.ns.cloudflare.com." }]);
  db.prepare(`UPDATE domain_registration SET zone_id = 'z_bought' WHERE id = 'dr_1'`).run();
  return { db, d1, env, tools: toolsOf(d1, env), t: toolsOf(d1, env)("c2", "other") };
}

await test("setupDomain env preview in a zone that is here makes that one record; a pending zone: the founder's steps; again: no second one; domainSteps makes nothing; another company gets no record", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1, { CF_SAAS_TOKEN: "saas", CF_ZONE_ID: "z_saas" });
  const acme = toolsOf(d1, env)("c1", "acme");
  dns.set("example.com|NS", [{ name: "example.com", type: T.NS, data: "kim.ns.cloudflare.com." }]);
  await startDnsMove(env, "c1", "example.com");
  // Pending: the zone isn't in use, so the steps are the founder's
  const early = await acme.setupDomain.execute({ ...setupArgs, domain: "early.example.com", env: "preview" });
  assert.equal(early.addresses[0].dnsHere, undefined);
  assert.ok(!recs("example.com").some((r) => / early\.example\.com /.test(r)));
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  const steps = await acme.domainSteps.execute({ domain: "early.example.com", share: false });
  assert.equal(steps.addresses[0].dnsHere, true);
  assert.match(steps.addresses[0].steps, /early\.example\.com has no record yet\. Run setupDomain \{domain: "early\.example\.com", env: "preview"\}/);
  assert.doesNotMatch(steps.note, /provider; you can't/);
  assert.ok(!recs("example.com").some((r) => / early\.example\.com /.test(r)));
  // Another company had the name before: the zone here is the proof
  db.prepare(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('test.example.com', 'c2', ?)`).run(new Date().toISOString());
  const before = recs("example.com");
  const out = await acme.setupDomain.execute({ ...setupArgs, domain: "test.example.com", env: "preview" });
  assert.equal(out.error, undefined, out.error);
  assert.deepEqual(recs("example.com").filter((r) => !before.includes(r)), ["CNAME test.example.com fallback.openpolsia.com"], "that one record, DNS only");
  assert.equal(out.addresses.length, 1);
  assert.equal(out.addresses[0].connectWithCloudflare, undefined);
  assert.match(out.addresses[0].steps, /The record of test\.example\.com is in place.*Nothing to do/);
  assert.deepEqual(q(db, `SELECT app_name, env, setup_method, verified_at IS NOT NULL AS proven, cf_id IS NOT NULL AS made FROM custom_domain WHERE hostname = 'test.example.com'`), [{ app_name: "site", env: "preview", setup_method: "cloudflare", proven: 1, made: 1 }]);
  await acme.setupDomain.execute({ ...setupArgs, domain: "test.example.com", env: "preview" });
  assert.equal(recs("example.com").filter((r) => / test\.example\.com /.test(r)).length, 1);
  assert.match((await acme.removeDomain.execute({ hostname: "test.example.com" })).note, /Its record stays in example\.com's DNS here/);
  // A zone of another company
  const b = boughtHereDb();
  const thief = await b.tools("c1", "acme").setupDomain.execute({ ...setupArgs, domain: "test.bought.com", env: "preview" });
  assert.equal(thief.addresses[0].dnsHere, undefined);
  assert.deepEqual(recs("bought.com"), []);
});

await test("a preview never takes a name with other records (also MX, TXT), and replaces a site behind * only with a notice", async () => {
  const { t } = boughtHereDb();
  rec("MX", "mail.bought.com", "mxa.mailgun.org", { priority: 10 });
  rec("TXT", "mail.bought.com", "v=spf1 -all");
  const mail = await t.setupDomain.execute({ ...setupArgs, domain: "mail.bought.com", env: "preview" });
  assert.match(mail.addresses[0].steps, /mail\.bought\.com has other DNS records \(MX mxa\.mailgun\.org, TXT v=spf1 -all\), so we left it alone/);
  assert.equal(recs("bought.com").length, 2);
  rec("A", "*.bought.com", "192.0.2.50");
  a("old.bought.com", "192.0.2.50");
  const old = await t.setupDomain.execute({ ...setupArgs, domain: "old.bought.com", env: "preview" });
  assert.match(old.notice, /Until now old\.bought\.com showed another site, through a "\*" record in bought\.com's DNS/);
  assert.ok(recs("bought.com").includes("CNAME old.bought.com fallback.openpolsia.com"));
});

await test("the domain page's preview (its one-click address and the preview tick) in a zone that is here: we make the record, never Connect with Cloudflare", async () => {
  // As grokmake.com: moved in (imported), a proxied "*" left over from its old zone
  for (const how of ["connect", "tick"] as const) {
    const { db, env } = boughtHereDb();
    db.prepare(`UPDATE domain_registration SET imported_at = ? WHERE id = 'dr_1'`).run(new Date().toISOString());
    rec("AAAA", "*.bought.com", "100::", { proxied: true });
    a("preview.bought.com", "104.21.93.153");
    const r: any =
      how === "connect"
        ? await connectAppDomain(env, "c2", "grokmake", "preview", "preview.bought.com", { replace: true })
        : await setupDomain(env, "c2", "grokmake", "bought.com", { preview: true });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(recs("bought.com").includes("CNAME preview.bought.com fallback.openpolsia.com"), how);
    assert.deepEqual(q(db, `SELECT env, verified_at IS NOT NULL AS proven, cf_id IS NOT NULL AS made FROM custom_domain WHERE hostname = 'preview.bought.com'`), [{ env: "preview", proven: 1, made: 1 }]);
  }
  const html = domainPanelHTML({ companyId: "c2", app: "grokmake", cloudflare: true, env: "preview", here: ["bought.com"] });
  assert.match(html, /data-here="bought\.com"/);
  assert.match(DOMAIN_PANEL_SCRIPT, /d\.stage === 'record' && !d\.inMain && !isHere\(p, d\.zone\)/);
});

await test("a preview in a zone that left our account, or that Cloudflare can't show: nothing is proven or made", async () => {
  for (const gone of [true, false]) {
    const { db, t } = boughtHereDb();
    db.prepare(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('test.bought.com', 'c1', ?)`).run(new Date().toISOString());
    const net = globalThis.fetch;
    if (gone) cf.zones = [];
    else globalThis.fetch = (async (i: any, n: any) => (/\/zones\/z_bought/.test(String(i?.url ?? i)) ? err(500, 1, "internal") : net(i, n))) as any;
    try {
      const out = await t.setupDomain.execute({ ...setupArgs, domain: "test.bought.com", env: "preview" });
      assert.deepEqual(q(db, `SELECT verified_at, cf_id FROM custom_domain WHERE hostname = 'test.bought.com'`), [{ verified_at: null, cf_id: null }], String(gone));
      if (gone) assert.equal(out.addresses[0].dnsHere, undefined, "the founder's steps again, with the TXT");
      else assert.match(out.addresses[0].steps, /couldn't read or make the record/);
    } finally {
      globalThis.fetch = net;
    }
  }
});

await test("Cloudflare refuses the hostname: no record is made, so nobody else can take the name through it", async () => {
  const { t } = boughtHereDb();
  saasDown = true;
  try {
    const out = await t.setupDomain.execute({ ...setupArgs, domain: "test.bought.com", env: "preview" });
    assert.deepEqual(recs("bought.com"), []);
    assert.match(out.addresses[0].steps, /isn't set up at Cloudflare yet \(.*internal.*\).*again in a few minutes/);
  } finally {
    saasDown = false;
  }
});

await test("a live version in a zone that is here: we make no record but the domain itself's when it has none (no \"*\" covers it); the usual steps (proof, move, www), with where the records go in on top; MX and TXT stay", async () => {
  const { db, t } = boughtHereDb();
  // The bare domain was another company's before: the zone here proves it
  db.prepare(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES ('bought.com', 'c1', ?)`).run(new Date().toISOString());
  const free = await t.setupDomain.execute({ ...setupArgs, domain: "bought.com" });
  // Only the domain itself's record (email's records, when it starts, are the mail provider's)
  assert.deepEqual(siteRecs("bought.com"), ["CNAME bought.com fallback.openpolsia.com"]);
  const w = free.addresses.find((x: any) => x.hostname === "bought.com");
  assert.equal(w.dnsHere, true);
  // A domain bought here: www goes to it, its record in the same steps
  assert.deepEqual([w.wwwAddress.hostname, w.wwwAddress.added, w.bareDomain], ["www.bought.com", true, undefined]);
  assert.match(w.steps, /CNAME \| [^\n]*www[^\n]*fallback\.openpolsia\.com/);
  assert.equal(w.connectWithCloudflare, undefined);
  assert.match(w.steps, /^bought\.com's DNS is here, not at a provider: put the records below in with setupDomain addRecord[\s\S]*leave the MX and TXT records that are there alone/);
  assert.doesNotMatch(w.steps, /_openpolsia\.bought\.com/, "no TXT proof: the zone here proves it");
  assert.deepEqual(q(db, `SELECT verified_at IS NOT NULL AS proven, cf_id IS NOT NULL AS made FROM custom_domain WHERE hostname = 'bought.com'`), [{ proven: 1, made: 1 }]);
  assert.doesNotMatch(free.note, /at the domain's provider/);
  // A site elsewhere: the two steps of a move
  const m = boughtHereDb();
  rec("A", "www.bought.com", "192.0.2.50");
  a("www.bought.com", "192.0.2.50");
  const out = await m.t.setupDomain.execute({ ...setupArgs, bare: false, domain: "www.bought.com" });
  assert.deepEqual(siteRecs("bought.com"), ["A www.bought.com 192.0.2.50"]);
  assert.match(out.addresses.find((x: any) => x.hostname === "www.bought.com").steps, /setupDomain addRecord[\s\S]*Move www\.bought\.com without downtime/);
  // "*" alone: the calls, not a provider
  const s = boughtHereDb();
  const star = await s.t.setupDomain.execute({ ...setupArgs, www: false, bare: false, wildcard: true, domain: "bought.com" });
  assert.match(star.wildcard[0].records.join(" "), /setupDomain \{action: "addRecord", domain: "bought\.com"/);
  assert.doesNotMatch(star.note, /you can't/);
});

await test("a preview on a name that is in use: the website's steps don't name it, so nothing there is deleted", async () => {
  for (const [type, host, to] of [["A", "app.bought.com", "192.0.2.50"], ["MX", "mail.bought.com", "mxa.mailgun.org"]] as const) {
    const { t } = boughtHereDb();
    rec(type, host, to);
    const p = await t.setupDomain.execute({ ...setupArgs, domain: host, env: "preview" });
    assert.match(p.addresses[0].steps, /so we left it alone/);
    const out = await t.setupDomain.execute({ ...setupArgs, domain: "www.bought.com" });
    const www = out.addresses.find((x: any) => x.hostname === "www.bought.com");
    assert.match(www.steps, /www/);
    assert.doesNotMatch(JSON.stringify([www.steps, www.dns]), new RegExp(`\\b${host.split(".")[0]}\\b(?! record)`), host);
  }
});

await test("a live version under the catch-all of its domain: no record is made, also the second time", async () => {
  const { env, t } = boughtHereDb();
  const c: any = await setCatchall(env, "c2", "bought.com", "site");
  assert.equal(c.ok, true, JSON.stringify(c));
  const before = recs("bought.com");
  a("shop.bought.com", "104.21.5.6");
  for (const k of [1, 2]) {
    const out = await t.setupDomain.execute({ ...setupArgs, app: "shop", domain: "shop.bought.com" });
    assert.deepEqual(recs("bought.com"), before, `call ${k}`);
    const shop = out.addresses.find((x: any) => x.hostname === "shop.bought.com");
    assert.equal(shop.steps, "shop.bought.com works through the catch-all *.bought.com. Nothing to do: add no record for it.");
    assert.equal(shop.status, "works through the catch-all");
  }
  const p = await t.setupDomain.execute({ ...setupArgs, app: "shop", domain: "test.bought.com", env: "preview" });
  assert.match(p.notice, /went to the live version of site \(the catch-all/);
  assert.deepEqual(recs("bought.com"), before);
  // One still being set up, or that failed, serves nothing: never "works" (review of #1022)
  for (const state of ["pending", "failed"]) {
    await env.DB.prepare(`UPDATE domain_catchall SET state = ? WHERE zone = 'bought.com'`).bind(state).run();
    const own = await ownDns(env, { hostname: "shop.bought.com", zone: "bought.com", company_id: "c2" });
    assert.notEqual(own?.state, "catchall", state);
  }
});

await test("the steps view: a pending move shows the 2 nameservers; once active, setupDomain connect with mail elsewhere (MX) starts no email (theirs, open); nor with email false, nor when the nameservers aren't ours; a failing mail provider doesn't fail the connect; without MX it starts email and its records go in the zone", async () => {
  resetCf();
  publicDns();
  saas.clear();
  resend.calls = [];
  resend.made = [];
  const { db, d1 } = freshDb();
  const env = envOf(d1, { CF_SAAS_TOKEN: "saas", CF_ZONE_ID: "z_saas" });
  const acme = toolsOf(d1, env)("c1", "acme");
  // email left out: it may start by itself
  const auto = { ...setupArgs, email: undefined };
  dns.set("example.com|NS", [{ name: "example.com", type: T.NS, data: "kim.ns.cloudflare.com." }, { name: "example.com", type: T.NS, data: "lou.ns.cloudflare.com." }]);
  await acme.setupDomain.execute({ ...setupArgs, domain: "example.com", firmkitDns: true });
  const pending = await acme.domainSteps.execute({ domain: "example.com", share: false });
  assert.equal(pending.progress.path, "moved");
  assert.deepEqual(pending.progress.steps.map((x: any) => `${x.key}:${x.state}:${x.who}`), ["nameservers:waiting:founder", "site:waiting:founder", "mail:waiting:us"]);
  assert.deepEqual(pending.progress.steps[0].nameServers, ["kim.ns.cloudflare.com", "lou.ns.cloudflare.com"]);
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  // Google Workspace's MX on the domain: never touched; the mail step stays open (email here is done only when it sends and receives here), sending from here too is the founder's ask
  const withMx = await acme.setupDomain.execute({ ...auto, domain: "example.com" });
  assert.equal(withMx.error, undefined, withMx.error);
  assert.equal(withMx.mailStarted, undefined);
  const mail = withMx.progress.steps.find((x: any) => x.key === "mail");
  assert.equal(mail.state, "waiting");
  assert.match(mail.todo, /^Mail goes to aspmx\.l\.google\.com/);
  assert.equal(mail.ask, "Also send email from example.com here.");
  assert.equal(q(db, `SELECT * FROM mail_domain`).length, 0);
  assert.deepEqual(resend.calls, [], "nothing asked of Resend");
  assert.ok(recs("example.com").includes("MX example.com aspmx.l.google.com 10"), "their MX stays");
  // The founder drops Google's mail (in public DNS and in the zone here)
  dns.delete("example.com|MX");
  zone("example.com")!.dns = zone("example.com")!.dns.filter((r: any) => !(r.type === "MX" && r.name === "example.com"));
  // email: false: never
  const off = await acme.setupDomain.execute({ ...setupArgs, domain: "example.com", email: false });
  assert.equal(off.mailStarted, undefined);
  assert.deepEqual(resend.calls, [], "email false: nothing asked of Resend");
  const ns = dns.get("example.com|NS")!;
  // The nameservers the internet sees aren't ours (any more): no start
  dns.set("example.com|NS", [{ name: "example.com", type: T.NS, data: "ns1.other-dns.net." }]);
  const elsewhere = await acme.setupDomain.execute({ ...auto, domain: "example.com" });
  assert.equal(elsewhere.error, undefined, elsewhere.error);
  assert.equal(elsewhere.mailStarted, undefined);
  assert.deepEqual(resend.calls, [], "nameservers not ours: nothing asked of Resend");
  dns.set("example.com|NS", ns);
  // The mail provider fails: the connect still succeeds, and says so
  resend.fail = true;
  const failing = await acme.setupDomain.execute({ ...auto, domain: "example.com" });
  resend.fail = false;
  assert.equal(failing.error, undefined, failing.error);
  assert.equal(failing.mailStarted, undefined);
  assert.ok(failing.mailNotStarted, "why email didn't start ");
  assert.equal(failing.zone, "example.com");
  assert.equal(q(db, `SELECT * FROM mail_domain`).length, 0);
  // No mail on the domain: email starts with the connect, its records in the zone here
  resend.calls = [];
  const second = await acme.setupDomain.execute({ ...auto, domain: "example.com" });
  assert.equal(second.error, undefined, second.error);
  assert.match(String(second.mailStarted), /email on example\.com \(hello@example\.com\)/, JSON.stringify([second.mailNotStarted, second.mailNotFinished]));
  assert.ok(recs("example.com").includes("MX example.com inbound-smtp.eu-west-1.amazonaws.com 10"), "receiving: no mail elsewhere");
  assert.deepEqual(q(db, `SELECT domain, status FROM mail_domain`), [{ domain: "example.com", status: "pending" }]);
  assert.equal(resend.made.at(-1).capabilities.receiving, "enabled");
  for (const r of ["TXT resend._domainkey.example.com p=MIGfMA0GCSqGSIb3DQEB", "MX send.example.com feedback-smtp.eu-west-1.amazonses.com 10", "TXT send.example.com v=spf1 include:amazonses.com ~all"]) assert.ok(recs("example.com").includes(r), r);
  // domainSteps reads only: asked again, nothing more is asked of Resend
  const calls = resend.calls.length;
  await acme.domainSteps.execute({ domain: "example.com", share: false });
  assert.equal(resend.calls.filter((c) => c.startsWith("POST")).length, resend.calls.slice(0, calls).filter((c) => c.startsWith("POST")).length);
  const after = second.progress.steps.find((x: any) => x.key === "mail");
  assert.equal(after.who, "us");
  // Another company's view of the same domain: none of it
  const other = await toolsOf(d1, env)("c2", "other").domainSteps.execute({ domain: "example.com", share: false });
  assert.equal(other.progress, undefined);
  publicDns();
});

/** As socialmedialetter.com (18 Dec 2026): www.example.com connected and live
 *  while the DNS was at a provider without ALIAS (stored provider "other",
 *  no bare domain), then the DNS moved here; a resolver still answers the old
 *  nameservers (their TTL). `apex`: what the bare domain has at the old DNS,
 *  copied in by the move: our fallback's address (a CNAME to it here), an
 *  old host's address, or nothing. */
async function movedAfterWww(apex: "fallback" | "old" | "none") {
  resetCf();
  publicDns();
  saas.clear();
  const { db, d1 } = freshDb();
  const env = envOf(d1, { CF_SAAS_TOKEN: "saas", CF_ZONE_ID: "z_saas" });
  const acme = toolsOf(d1, env)("c1", "acme");
  dns.set("example.com|NS", [{ name: "example.com", type: T.NS, data: "ns1.old-host.nl." }]);
  if (apex === "fallback") a("example.com", "104.18.0.1");
  if (apex === "none") dns.delete("example.com|A");
  const first = await acme.setupDomain.execute({ ...setupArgs, domain: "example.com" });
  assert.equal(first.error, undefined, first.error);
  assert.deepEqual(q(db, `SELECT hostname, provider FROM custom_domain WHERE zone = 'example.com'`), [{ hostname: "www.example.com", provider: "other" }]);
  assert.equal(q(db, `SELECT * FROM domain_alias`).length, 0, "the old provider can't point the bare domain");
  const now = new Date().toISOString();
  db.prepare(`UPDATE custom_domain SET verified_at = ?1, status = 'active', ssl_status = 'active', active_at = ?1, updated_at = ?1 WHERE hostname = 'www.example.com'`).run(now);
  assert.equal(((await startDnsMove(env, "c1", "example.com")) as any).ok, true);
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  assert.deepEqual(q(db, `SELECT provider FROM custom_domain WHERE hostname = 'www.example.com'`), [{ provider: "cloudflare" }], "the move's activation: our provider");
  // Moved before that was so (as socialmedialetter.com): the old provider stays stored
  db.prepare(`UPDATE custom_domain SET provider = 'other' WHERE hostname = 'www.example.com'`).run();
  return { db, env, acme };
}

await test("a www address connected before its DNS moved here (stored provider: the old one's; the resolver still answers the old nameservers): the steps say Cloudflare, and connect attaches the bare domain, as the redirect to www or as an address of its own", async () => {
  const { db, acme } = await movedAfterWww("fallback");
  // The steps of the live address: no old provider's (domainStatus stores ours)
  const steps = await acme.domainSteps.execute({ domain: "example.com", share: false });
  assert.equal(steps.addresses[0].hostname, "www.example.com");
  assert.equal(steps.addresses[0].provider, "Cloudflare");
  assert.equal(steps.progress.path, "moved");
  assert.deepEqual(q(db, `SELECT provider FROM custom_domain WHERE hostname = 'www.example.com'`), [{ provider: "cloudflare" }]);
  db.prepare(`UPDATE custom_domain SET provider = 'other' WHERE hostname = 'www.example.com'`).run();
  // The default (www and bare): the bare domain comes along, made at Cloudflare at once (its record here leads to us)
  const out = await acme.setupDomain.execute({ ...setupArgs, domain: "example.com" });
  assert.equal(out.error, undefined, out.error);
  assert.equal(out.notSetUp, undefined, JSON.stringify(out.notSetUp));
  assert.deepEqual(q(db, `SELECT hostname, primary_hostname, verified_at IS NOT NULL AS proven, cf_id IS NOT NULL AS made FROM domain_alias`), [{ hostname: "example.com", primary_hostname: "www.example.com", proven: 1, made: 1 }]);
  assert.deepEqual(q(db, `SELECT provider FROM custom_domain WHERE hostname = 'www.example.com'`), [{ provider: "cloudflare" }], "stored: ours");
  assert.deepEqual(out.addresses[0].bareDomain && [out.addresses[0].bareDomain.hostname, out.addresses[0].bareDomain.added], ["example.com", true]);
  assert.equal(recs("example.com").filter((r) => / example\.com fallback/.test(r)).length, 1, "its record as it was");
  // The bare domain alone (www unticked): never "Your provider can't point example.com itself to us"
  const exact = await movedAfterWww("fallback");
  const bare = await exact.acme.setupDomain.execute({ ...setupArgs, www: false, domain: "example.com" });
  assert.equal(bare.error, undefined, bare.error);
  assert.equal(bare.notSetUp, undefined, JSON.stringify(bare.notSetUp));
  assert.deepEqual(q(exact.db, `SELECT hostname, provider, verified_at IS NOT NULL AS proven, cf_id IS NOT NULL AS made FROM custom_domain WHERE hostname = 'example.com'`), [{ hostname: "example.com", provider: "cloudflare", proven: 1, made: 1 }]);
});

await test("the bare domain in a zone moved here: no record at all, we make it (a CNAME at the apex, after its hostname); an old host's address stays, the bare domain waits for the founder's AI", async () => {
  const none = await movedAfterWww("none");
  assert.deepEqual(siteRecs("example.com").filter((r) => / example\.com /.test(r) && /^(A|AAAA|CNAME) /.test(r)), []);
  const out = await none.acme.setupDomain.execute({ ...setupArgs, domain: "example.com" });
  assert.equal(out.error, undefined, out.error);
  assert.ok(recs("example.com").includes("CNAME example.com fallback.openpolsia.com"), JSON.stringify(recs("example.com")));
  assert.deepEqual(q(none.db, `SELECT hostname, cf_id IS NOT NULL AS made FROM domain_alias`), [{ hostname: "example.com", made: 1 }]);
  // Again: no second record
  await none.acme.setupDomain.execute({ ...setupArgs, domain: "example.com" });
  assert.equal(recs("example.com").filter((r) => r.startsWith("CNAME example.com ")).length, 1);
  const old = await movedAfterWww("old");
  const before = recs("example.com");
  assert.ok(before.includes("A example.com 192.0.2.10"));
  const kept = await old.acme.setupDomain.execute({ ...setupArgs, domain: "example.com" });
  assert.equal(kept.error, undefined, kept.error);
  assert.deepEqual(recs("example.com"), before, "an address there: left as it is");
  assert.deepEqual(q(old.db, `SELECT hostname, cf_id FROM domain_alias`), [{ hostname: "example.com", cf_id: null }], "added, waiting for its record");
});

await test("the bare domain's record fails once (Cloudflare refuses the POST): said in the answer; the next connect makes it, its hostname already there", async () => {
  const { db, acme } = await movedAfterWww("none");
  const net = globalThis.fetch;
  let refused = 0;
  globalThis.fetch = (async (i: any, n: any) => {
    const req = new Request(i, n);
    if (req.method === "POST" && /\/dns_records$/.test(new URL(req.url).pathname) && !refused++) return err(400, 81053, "An A, AAAA, or CNAME record with that host already exists.");
    return net(i, n);
  }) as any;
  try {
    const first = await acme.setupDomain.execute({ ...setupArgs, domain: "example.com" });
    assert.equal(first.error, undefined, first.error);
    assert.equal(refused, 1);
    assert.match(String(first.notSetUp), /example\.com's record here couldn't be made \(.*already exists.*\): run setupDomain again/);
    assert.ok(!recs("example.com").some((r) => r.startsWith("CNAME example.com ")));
    assert.deepEqual(q(db, `SELECT cf_id IS NOT NULL AS made FROM domain_alias WHERE hostname = 'example.com'`), [{ made: 1 }], "its hostname made");
    const hostnames = saas.size;
    const again = await acme.setupDomain.execute({ ...setupArgs, domain: "example.com" });
    assert.equal(again.notSetUp, undefined, JSON.stringify(again.notSetUp));
    assert.ok(recs("example.com").includes("CNAME example.com fallback.openpolsia.com"));
    assert.equal(saas.size, hostnames, "no second hostname");
  } finally {
    globalThis.fetch = net;
  }
});

await test("a name below a zone here that DNS shows delegated elsewhere (a stale answer): not ours, so no bare domain and no record that would take it from the \"*\"", async () => {
  resetCf();
  publicDns();
  saas.clear();
  const { db, d1 } = freshDb();
  const env = envOf(d1, { CF_SAAS_TOKEN: "saas", CF_ZONE_ID: "z_saas" });
  const acme = toolsOf(d1, env)("c1", "acme");
  starIp = "192.0.2.99";
  await startDnsMove(env, "c1", "example.com");
  starIp = null;
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  assert.ok(recs("example.com").includes("A *.example.com 192.0.2.99"));
  dns.set("blog.example.com|NS", [{ name: "blog.example.com", type: T.NS, data: "ns1.old-host.nl." }]);
  const before = recs("example.com");
  const out = await acme.setupDomain.execute({ ...setupArgs, domain: "blog.example.com" });
  assert.equal(out.error, undefined, out.error);
  assert.deepEqual(q(db, `SELECT hostname, zone, provider FROM custom_domain WHERE hostname LIKE '%blog.example.com'`), [{ hostname: "www.blog.example.com", zone: "blog.example.com", provider: "other" }]);
  assert.equal(q(db, `SELECT * FROM domain_alias`).length, 0);
  assert.deepEqual(recs("example.com"), before, "nothing written in the zone");
  dns.delete("blog.example.com|NS");
});

await test("the domains tool on a zone moved here: dns, addRecord (SRV, CAA), deleteRecord of the copied *; the owner only; no renewals or transfers", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  starIp = "192.0.2.99";
  await startDnsMove(env, "c1", "example.com");
  starIp = null;
  // Pending: not the company's yet, so not here
  const state = (user: string) => ({ grant: { id: "g_" + user, user_id: user }, origin: "https://openpolsia.com" }) as any;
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

await test("an admin of the company changes its DNS records (a zone moved here and a domain bought here), in its activity with their name; renewals, transfers and moves stay the owner's; a member, an outsider and a removed admin: nothing; a company with customer data asks their tick first", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await startDnsMove(env, "c1", "example.com");
  zone("example.com")!.status = "active";
  await dnsMoveTick(env);
  const now = new Date().toISOString();
  const role = (company: string, user: string, r: string) => db.prepare(`INSERT OR REPLACE INTO company_member (company_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`).run(company, user, r, now);
  for (const u of ["u1", "u2", "u3"]) db.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`).run("g_" + u, u, now);
  const call = async (user: string, a: Record<string, unknown>) =>
    JSON.parse((await runDomainsTool(env, { grant: { id: "g_" + user, user_id: user, client_name: "Claude" }, origin: "https://openpolsia.com" } as any, a)).content[0].text);
  const add = { action: "addRecord", domain: "example.com", type: "CNAME", name: "k1._domainkey", content: "k1.mail.example" };
  // An outsider and a member: refused, nothing written
  const before = recs("example.com");
  assert.match((await call("u3", add)).error, /owns or is an admin of/);
  role("c1", "u3", "member");
  for (const a of [add, { action: "dns", domain: "example.com" }]) assert.match((await call("u3", a)).error, /owns or is an admin of/);
  assert.equal((await call("u3", { action: "list" })).dnsAsAdmin, undefined);
  assert.deepEqual(recs("example.com"), before);
  // An admin: the records, and the list names the domain
  role("c1", "u3", "admin");
  const list = await call("u3", { action: "list" });
  assert.deepEqual([list.domains, list.dnsAsAdmin], [[], [{ domain: "example.com", company: "acme" }]]);
  assert.match((await call("u3", { action: "dns", domain: "example.com" })).records, /MX example\.com/);
  const made = await call("u3", add);
  assert.equal(made.added, true, made.error);
  assert.ok(recs("example.com").includes("CNAME k1._domainkey.example.com k1.mail.example"));
  const changed = await call("u3", { action: "updateRecord", domain: "example.com", id: made.id, content: "k2.mail.example" });
  assert.equal(changed.updated, true, changed.error);
  assert.equal((await call("u3", { action: "deleteRecord", domain: "example.com", id: made.id })).deleted, true);
  // The activity: who, and the record as it was and as it is (not the call's own words)
  const was = (content: string) => ({ type: "CNAME", name: "k1._domainkey.example.com", content });
  assert.deepEqual(
    q(db, `SELECT action, actor_id, actor_label, ok, detail FROM company_audit WHERE company_id = 'c1' AND action LIKE 'dns.%' ORDER BY id`).map((r) => ({ ...r, detail: JSON.parse(r.detail) })),
    [
      { action: "dns.addRecord", now: was("k1.mail.example") },
      { action: "dns.updateRecord", was: was("k1.mail.example"), now: was("k2.mail.example") },
      { action: "dns.deleteRecord", was: was("k2.mail.example") }
    ].map(({ action, ...d }) => ({ action, actor_id: "u3", actor_label: "cy@free.example", ok: 1, detail: { domain: "example.com", ...d } }))
  );
  // Who a Claude organisation lets in is the owner's: an admin doesn't touch that TXT
  const team = { domain: "example.com", type: "TXT", name: "_firmkit-abc", content: "firmkit-team=0123" };
  assert.match((await call("u3", { ...team, action: "addRecord" })).error, /only the owner/);
  const proof = await call("u1", { ...team, action: "addRecord" });
  assert.equal(proof.added, true, proof.error);
  const txt = await call("u3", { ...team, action: "addRecord", name: "note", content: "hello" });
  for (const a of [{ action: "deleteRecord", id: proof.id }, { action: "updateRecord", id: proof.id, content: "x" }, { action: "updateRecord", id: txt.id, content: '"firmkit-" "team=0123"' }])
    assert.match((await call("u3", { ...a, domain: "example.com" })).error, /only the owner/, JSON.stringify(a));
  for (const a of [{ action: "autoRenew", on: false }, { action: "transferOut" }, { action: "move", company: "free" }]) assert.match((await call("u3", { ...a, domain: "example.com" })).error, /Only the owner of "Acme"/);
  // A domain bought in another company: only once they are its admin
  assert.match((await call("u3", { action: "autoRenew", domain: "bought.com", on: false })).error, /owns or is an admin of/);
  role("c2", "u3", "admin");
  for (const a of [{ action: "autoRenew", on: false }, { action: "transferOut" }, { action: "move", company: "free" }]) assert.match((await call("u3", { ...a, domain: "bought.com" })).error, /Only the owner of "Other"/);
  // Customer data: this connection's tick first
  db.prepare(`UPDATE "company" SET customer_data_at = ? WHERE id = 'c1'`).run(now);
  assert.ok((await call("u3", { action: "dns", domain: "example.com" })).attestUrl);
  db.prepare(`UPDATE "company" SET customer_data_at = NULL WHERE id = 'c1'`).run();
  // Its registration is another company's now: the old DNS row gives nobody here access, owner or admin
  db.exec(`INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at)
    VALUES ('dr_x', 'example.com', 'c3', 'u2', 'site', 1, 'registered', 0, 1000, 1000, 1100, '{}', '${now}', '${now}', '${now}')`);
  assert.match((await call("u1", { action: "dns", domain: "example.com" })).error, /owns or is an admin of/);
  db.exec(`UPDATE domain_registration SET company_id = 'c2', user_id = 'u2' WHERE id = 'dr_x'`);
  db.prepare(`DELETE FROM company_member WHERE user_id = 'u3' AND company_id = 'c2'`).run();
  assert.match((await call("u3", add)).error, /owns or is an admin of/);
  assert.equal((await call("u3", { action: "list" })).dnsAsAdmin, undefined);
  db.exec(`DELETE FROM domain_registration WHERE id = 'dr_x'`);
  // Removed from the team: nothing any more
  db.prepare(`DELETE FROM company_member WHERE user_id = 'u3'`).run();
  assert.match((await call("u3", add)).error, /owns or is an admin of/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
