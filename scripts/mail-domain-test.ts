// Tests for email on own domains (src/mail-domain.ts, src/inbound-mail.ts,
// the mail purpose of Connect with Cloudflare, mailIdentity in src/mail.ts):
// state transitions, the From / Reply-To choice, the webhook signature
// (valid, wrong, stale), recipient -> company (unverified and receiving-off
// rows ignored), an existing MX never touched, the eval-company dry run, the
// idempotent webhook, Resend's domain limit, and the plan sweep. Resend,
// Cloudflare and DNS-over-HTTPS are stubbed (no network), Node's SQLite
// stands in for D1 and for the company's SQLite, and a fake Durable Object
// namespace records what the company receives.
// Run: npm run check:mail-domain (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkMailDomain,
  checkMailDomains,
  companiesForRecipients,
  createMailDomain,
  MAIL_DOMAIN_SETUPS_PER_DAY,
  evaluate,
  getMailDomain,
  isDomainLimitError,
  nextState,
  parseRecords,
  planMailRecords,
  removeMailDomain,
  sweepMailDomains,
  UNAVAILABLE,
  VERIFY_WINDOW_MS,
  type MailRecord
} from "../src/mail-domain";
import { mailIdentity, sendCompanyEmail, MAIL_QUOTA_TABLE_SQL } from "../src/mail";
import { handleInboundMail, handleResendInbound, isFromOwner, verifyWebhookSignature, fromResend, fromCloudflare, strictFromAddress, parseAuthResults } from "../src/inbound-mail";
import { applyMailRecords, handleCallback, startMailConnect } from "../src/domain-cloudflare";
import { mailPanelHTML, MAIL_PANEL_CSS } from "../src/pages/mail-panel";
import { mailDomainView } from "../src/mail-domain";
import { seal } from "../src/secrets";
import { setCompanyAiForTests } from "../src/company-ai";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();

/** D1 on Node's SQLite: prepare/bind/first/all/run and batch. */
function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    }
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: any[]) => {
      const out = [];
      for (const s of list) out.push(await s.run());
      return out;
    }
  } as unknown as D1Database;
}

/** A Durable Object's ctx.storage.sql on Node's SQLite. */
function fakeSql(db: DatabaseSync) {
  return {
    exec(query: string, ...args: any[]) {
      const st = db.prepare(query);
      if (/^\s*select\b/i.test(query) || /\breturning\b/i.test(query)) return st.all(...args);
      st.run(...args);
      return [];
    }
  };
}

function setupDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, active INTEGER, created_at TEXT);
    CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT, subscribed_company_count INTEGER DEFAULT 1, last_company_switch_at TEXT);
    CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT NOT NULL, zone TEXT, active_at TEXT);
    CREATE TABLE domain_alias (hostname TEXT PRIMARY KEY, company_id TEXT NOT NULL, active_at TEXT);
    CREATE TABLE domain_oauth_state (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT NOT NULL, app_name TEXT NOT NULL, env TEXT NOT NULL DEFAULT 'production',
      hostname TEXT NOT NULL, purpose TEXT NOT NULL, verifier TEXT, token_enc TEXT, data TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  db.exec(readFileSync(join(ROOT, "migrations/0026_mail_domain.sql"), "utf8"));
  // (0044 adds a column to the secret links of 0041)
  db.exec(readFileSync(join(ROOT, "migrations/0041_mcp_secret_link.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0044_routine_triggers.sql"), "utf8"));
  const add = (id: string, user: string, slug: string, status: string, active = 1) => {
    db.prepare(`INSERT OR IGNORE INTO "user" (id, email, name) VALUES (?, ?, ?)`).run(user, `${user}@founder.example`, `Founder ${user}`);
    db.prepare(`INSERT OR REPLACE INTO user_billing (user_id, subscription_status) VALUES (?, ?)`).run(user, status);
    db.prepare(`INSERT INTO company (id, user_id, name, slug, active, created_at) VALUES (?, ?, ?, ?, ?, '2026-01-01')`).run(id, user, `Company ${id}`, slug, active);
  };
  add("c1", "u1", "acme", "active");
  add("c2", "u2", "beta", "active");
  add("c3", "u3", "gone", "cancelled");
  add("c4", "u4", "late", "past_due");
  return db;
}

// --- Stubbed internet ---

interface Call {
  method: string;
  url: string;
  body: any;
  headers: Record<string, string>;
}
let calls: Call[] = [];
/** DNS: "name|TYPE" -> answers */
let dns: Record<string, { name: string; type: number; data: string }[]> = {};
/** Resend: the domain GET returns this */
let resendDomain: any = null;
let resendCreate: (body: any) => { status: number; json: any } = () => ({ status: 200, json: {} });
let receivedEmail: any = null;
/** Resend: GET /domains lists these */
let resendList: any[] = [];
/** Resend: DELETE /domains/:id fails */
let resendDeleteFails = false;
/** Cloudflare: existing records by name */
let cfRecords: Record<string, any[]> = {};

const NS = [{ name: "acme.com", type: 2, data: "ada.ns.cloudflare.com." }, { name: "acme.com", type: 2, data: "bob.ns.cloudflare.com." }];

function record(name: string, type: number, data: string) {
  dns[`${name}|${["", "A", "NS", "", "", "CNAME"][type] || { 15: "MX", 16: "TXT", 28: "AAAA", 6: "SOA" }[type]}`] = [
    ...(dns[`${name}|${{ 2: "NS", 15: "MX" }[type as 2 | 15]}`] || []),
    { name, type, data }
  ];
}

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method || "GET").toUpperCase();
  let body: any = init.body;
  try {
    body = typeof body === "string" ? JSON.parse(body) : body;
  } catch {}
  calls.push({ method, url: url.toString(), body, headers: { ...(init.headers || {}) } });
  const json = (data: any, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

  // A Claude routine's fire endpoint (routine-triggers.ts)
  if (url.hostname === "api.anthropic.com") return json({ type: "routine_fire", claude_code_session_id: "session_m", claude_code_session_url: "https://claude.ai/code/session_m" });
  if (url.hostname === "cloudflare-dns.com" || url.hostname === "dns.google") {
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type")!;
    const ans = dns[`${name}|${type}`];
    return json({ Status: ans || name.endsWith("acme.com") || name.endsWith("beta.io") ? 0 : 3, Answer: ans || [] });
  }
  if (url.hostname === "api.resend.com") {
    if (url.pathname === "/domains" && method === "POST") {
      const r = resendCreate(body);
      return json(r.json, r.status);
    }
    if (url.pathname === "/domains" && method === "GET") return json({ object: "list", has_more: false, data: resendList });
    if (/^\/domains\/[^/]+\/verify$/.test(url.pathname)) return json({ object: "domain", id: "x" });
    if (/^\/domains\/[^/]+$/.test(url.pathname) && method === "GET") return resendDomain ? json(resendDomain) : json({ name: "not_found" }, 404);
    if (/^\/domains\/[^/]+$/.test(url.pathname) && method === "DELETE") return resendDeleteFails ? json({ name: "application_error" }, 500) : json({ deleted: true });
    if (url.pathname === "/emails" && method === "POST") return json({ id: "sent-" + calls.length });
    if (url.pathname.startsWith("/emails/receiving/")) return receivedEmail ? json(receivedEmail) : json({}, 404);
  }
  if (url.hostname === "dash.cloudflare.com") {
    if (url.pathname === "/oauth2/token") return json({ access_token: "cf-token", scope: "zone.read dns.write" });
    if (url.pathname === "/oauth2/revoke") return json({});
  }
  if (url.hostname === "api.cloudflare.com") {
    if (url.pathname === "/client/v4/zones") {
      return json({ success: true, result: [{ id: "z1", name: "acme.com", status: "active", name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] }] });
    }
    if (url.pathname === "/client/v4/zones/z1/dns_records" && method === "GET") {
      return json({ success: true, result: cfRecords[url.searchParams.get("name")!] || [] });
    }
    if (url.pathname === "/client/v4/zones/z1/dns_records" && method === "POST") return json({ success: true, result: { id: "new" } });
    return json({ success: false, errors: [{ code: 1, message: "not allowed in this test" }] }, 400);
  }
  throw new Error("unexpected fetch " + url);
}) as typeof fetch;

function reset() {
  calls = [];
  dns = {};
  NS.forEach((n) => record(n.name, n.type, n.data));
  resendDomain = null;
  receivedEmail = null;
  resendList = [];
  resendDeleteFails = false;
  cfRecords = {};
  resendCreate = (body) => ({
    status: 200,
    json: {
      id: "rd-" + body.name,
      name: body.name,
      status: "not_started",
      capabilities: body.capabilities,
      records: resendRecords(body.capabilities?.receiving === "enabled", "not_started")
    }
  });
}

function resendRecords(receiving: boolean, status: string, receivingStatus = status) {
  return [
    { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=MIGfMA0GCSq", status, ttl: "Auto" },
    { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10, status, ttl: "Auto" },
    { record: "SPF", name: "send", type: "TXT", value: '"v=spf1 include:amazonses.com ~all"', status, ttl: "Auto" },
    { record: "Tracking", name: "links.acme.com", type: "CNAME", value: "links1.resend-dns.com", status, ttl: "Auto" },
    ...(receiving ? [{ record: "Receiving", name: "@", type: "MX", value: "inbound-smtp.us-east-1.amazonaws.com", priority: 10, status: receivingStatus, ttl: "Auto" }] : [])
  ];
}

function envFor(db: DatabaseSync, extra: Record<string, unknown> = {}) {
  const doCalls: { company: string; path: string; body: any }[] = [];
  const env: any = {
    DB: fakeD1(db),
    RESEND_API_KEY: "re_test",
    ADMIN_EMAILS: "owner@platform.example",
    BETTER_AUTH_URL: "https://openpolsia.com",
    BETTER_AUTH_SECRET: "test-secret",
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        fetch: async (req: Request) => {
          const u = new URL(req.url);
          doCalls.push({ company: id, path: u.pathname, body: await req.json().catch(() => null) });
          return Response.json({ id: "stored" });
        }
      })
    },
    ...extra
  };
  return { env, doCalls };
}

const sent = (path: string) => calls.filter((c) => c.url.startsWith("https://api.resend.com" + path));

// --- State transitions ---

await test("evaluate: DKIM and an SPF record verified means sending works, before the receiving MX", () => {
  const recs = parseRecords("acme.com", { records: resendRecords(true, "verified", "pending") });
  assert.equal(recs.length, 4, "tracking left out");
  assert.equal(recs.find((r) => r.purpose === "SPF" && r.type === "TXT")!.value, "v=spf1 include:amazonses.com ~all", "quotes stripped");
  assert.equal(recs.find((r) => r.purpose === "Receiving")!.fqdn, "acme.com");
  assert.deepEqual(evaluate("acme.com", { status: "partially_verified", capabilities: { receiving: "enabled" } }, recs), { sending: true, receiving: false });
  const all = parseRecords("acme.com", { records: resendRecords(true, "verified") });
  assert.deepEqual(evaluate("acme.com", { status: "verified", capabilities: { receiving: "enabled" } }, all), { sending: true, receiving: true });
  // receiving needs the capability on, too
  assert.equal(evaluate("acme.com", { status: "verified", capabilities: { receiving: "disabled" } }, all).receiving, false);
  const pending = parseRecords("acme.com", { records: resendRecords(false, "pending") });
  assert.deepEqual(evaluate("acme.com", { status: "pending" }, pending), { sending: false, receiving: false });
});

await test("nextState: pending -> verified, stays pending within 72 h, failed after; verified and failed stay", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const young = { status: "pending" as const, created_at: new Date(now - 3600_000).toISOString() };
  const old = { status: "pending" as const, created_at: new Date(now - VERIFY_WINDOW_MS - 1000).toISOString() };
  assert.deepEqual(nextState(young, { sending: true, receiving: false }, now), { status: "verified", receiving: false, justVerified: true, fail: false });
  assert.deepEqual(nextState(young, { sending: false, receiving: false }, now), { status: "pending", receiving: false, justVerified: false, fail: false });
  assert.deepEqual(nextState(old, { sending: false, receiving: false }, now), { status: "failed", receiving: false, justVerified: false, fail: true });
  // late but verified now: still verified
  assert.equal(nextState(old, { sending: true, receiving: true }, now).status, "verified");
  assert.deepEqual(nextState({ status: "verified", created_at: old.created_at }, { sending: false, receiving: true }, now), { status: "verified", receiving: true, justVerified: false, fail: false });
  assert.equal(nextState({ status: "failed", created_at: young.created_at }, { sending: true, receiving: true }, now).status, "failed");
});

await test("create: receiving only on a domain without MX; with MX it's left alone", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const r = await createMailDomain(env, "c1", { domain: "www.acme.com", localPart: "Hello" });
  assert.ok(r.ok, JSON.stringify(r));
  const create = sent("/domains").find((c) => c.method === "POST")!;
  assert.deepEqual(create.body, { name: "acme.com", capabilities: { sending: "enabled", receiving: "enabled" } });
  const row = (await getMailDomain(env.DB, "c1"))!;
  assert.equal(row.domain, "acme.com");
  assert.equal(row.local_part, "hello");
  assert.equal(row.status, "pending");
  assert.equal(row.resend_domain_id, "rd-acme.com");
  assert.ok(calls.some((c) => c.url.endsWith("/domains/rd-acme.com/verify")), "verification started");

  // A domain with its own mail (Google Workspace): no receiving
  reset();
  record("beta.io", 2, "ns1.example-dns.net.");
  record("beta.io", 15, "1 smtp.google.com.");
  const b = await createMailDomain(env, "c2", { domain: "beta.io" });
  assert.ok(b.ok, JSON.stringify(b));
  assert.equal(sent("/domains").find((c) => c.method === "POST")!.body.capabilities.receiving, "disabled");
});

await test("create: refused for subdomains, a second domain, another company's domain, and without the plan", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const sub = await createMailDomain(env, "c1", { domain: "mail.acme.com" });
  assert.ok(!sub.ok && /not a subdomain/.test(sub.error));
  const lp = await createMailDomain(env, "c1", { domain: "acme.com", localPart: "no way" });
  assert.ok(!lp.ok && lp.status === 400);
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
  const again = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!again.ok && again.status === 409);
  const other = await createMailDomain(env, "c2", { domain: "acme.com" });
  assert.ok(!other.ok && other.status === 409);
  // cancelled owner: the INSERT's own eligibility check
  record("beta.io", 2, "ns1.example-dns.net.");
  const off = await createMailDomain(env, "c3", { domain: "beta.io" });
  assert.ok(!off.ok && off.status === 403, JSON.stringify(off));
  assert.equal(calls.filter((c) => c.method === "POST" && c.url === "https://api.resend.com/domains").length, 1, "Resend only asked once");
});

await test("create: at most MAIL_DOMAIN_SETUPS_PER_DAY set-ups a company a day (Resend's shared rate limit); refusals before Resend don't count", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const day = new Date().toISOString().slice(0, 10);
  assert.ok(!(await createMailDomain(env, "c1", { domain: "mail.acme.com" })).ok);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM daily_cap WHERE kind = 'mail_domain_setup:c1'`).get()!.n, 0, "a subdomain refused: not counted");
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'mail_domain_setup:c1', ?)`).run(day, MAIL_DOMAIN_SETUPS_PER_DAY);
  const r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && r.status === 429 && new RegExp(`${MAIL_DOMAIN_SETUPS_PER_DAY} times today`).test(r.error), JSON.stringify(r));
  assert.equal(calls.filter((c) => c.url.startsWith("https://api.resend.com")).length, 0, "Resend not asked");
  assert.equal(await getMailDomain(env.DB, "c1"), null);
  assert.ok((await createMailDomain(env, "c2", { domain: "beta.io" })).ok !== undefined, "another company has its own count");
});

await test("check: pending -> verified emails the founder once; 72 h without -> deleted at Resend, failed, emailed", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
  // Not there yet: stays pending, verification started again
  resendDomain = { id: "rd-acme.com", name: "acme.com", status: "pending", capabilities: { receiving: "enabled" }, records: resendRecords(true, "pending") };
  calls = [];
  await checkMailDomains(env);
  assert.equal((await getMailDomain(env.DB, "c1"))!.status, "pending");
  assert.ok(calls.some((c) => c.url.endsWith("/verify")));
  // Verified (receiving too)
  resendDomain = { ...resendDomain, status: "verified", records: resendRecords(true, "verified") };
  calls = [];
  await checkMailDomains(env);
  let row = (await getMailDomain(env.DB, "c1"))!;
  assert.equal(row.status, "verified");
  assert.equal(row.receiving, 1);
  assert.ok(row.verified_at);
  const live = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(live.length, 1);
  assert.equal(live[0].body.to[0], "u1@founder.example");
  assert.match(live[0].body.subject, /hello@acme\.com is ready/);
  // Checked again: no second email
  calls = [];
  await checkMailDomain(env, (await getMailDomain(env.DB, "c1"))!);
  assert.equal(sent("/emails").length, 0);

  // Another one that never verifies
  reset();
  record("beta.io", 2, "ns1.example-dns.net.");
  assert.ok((await createMailDomain(env, "c2", { domain: "beta.io" })).ok);
  resendDomain = { id: "rd-beta.io", name: "beta.io", status: "pending", capabilities: { receiving: "enabled" }, records: resendRecords(true, "pending") };
  calls = [];
  await checkMailDomain(env, (await getMailDomain(env.DB, "c2"))!, Date.now() + VERIFY_WINDOW_MS + 60_000);
  row = (await getMailDomain(env.DB, "c2"))!;
  assert.equal(row.status, "failed");
  assert.equal(row.resend_domain_id, null);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-beta.io")), "deleted at Resend");
  const fail = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(fail.length, 1);
  assert.match(fail[0].body.text, /beta@openpolsia\.app/);
  // Try again replaces the failed row
  reset();
  record("beta.io", 2, "ns1.example-dns.net.");
  assert.ok((await createMailDomain(env, "c2", { domain: "beta.io" })).ok);
  assert.equal((await getMailDomain(env.DB, "c2"))!.status, "pending");
});

await test("Resend's domain limit: the founder sees 'temporarily unavailable', the owner gets one alert", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  resendCreate = () => ({ status: 403, json: { statusCode: 403, name: "validation_error", message: "You have reached the maximum number of domains for your plan. Please upgrade." } });
  const r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok);
  assert.equal(r.error, UNAVAILABLE);
  assert.equal(r.status, 503);
  assert.equal(await getMailDomain(env.DB, "c1"), null, "the claimed row is given back");
  const alerts = sent("/emails").filter((c) => c.body?.to?.[0] === "owner@platform.example");
  assert.equal(alerts.length, 1);
  calls = [];
  await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.equal(sent("/emails").length, 0, "at most one alert per 6 hours");
  assert.ok(isDomainLimitError(422, "Domain limit reached"));
  assert.ok(!isDomainLimitError(403, "The example.com domain has been registered already."));
  assert.ok(!isDomainLimitError(403, "You have reached the inboxes included in your plan."));
});

// --- From / Reply-To ---

await test("mailIdentity: openpolsia.app until verified; no Reply-To with receiving, the slug address without", () => {
  assert.deepEqual(mailIdentity("acme", null), { address: "acme@openpolsia.app", replyTo: null });
  assert.deepEqual(mailIdentity("acme", { domain: "acme.com", local_part: "hello", status: "pending", receiving: 0 }), { address: "acme@openpolsia.app", replyTo: null });
  assert.deepEqual(mailIdentity("acme", { domain: "acme.com", local_part: "hello", status: "verified", receiving: 1 }), { address: "hello@acme.com", replyTo: null });
  assert.deepEqual(mailIdentity("acme", { domain: "acme.com", local_part: "sales", status: "verified", receiving: 0 }), { address: "sales@acme.com", replyTo: "acme@openpolsia.app" });
});

function companySql() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, reply_to TEXT, origin TEXT, needs_reply INTEGER, created_at TEXT)`);
  db.exec(MAIL_QUOTA_TABLE_SQL);
  return { db, sql: fakeSql(db) };
}

await test("sendCompanyEmail: From on the own domain once verified, Reply-To only without receiving, real From stored", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const c = companySql();
  const sender = { sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1" };
  // No domain: as before
  let out = await sendCompanyEmail(sender, { to: "a@customer.example", subject: "Hi", body: "Hello" });
  assert.ok("sent" in out);
  let mail = sent("/emails")[0].body;
  assert.equal(mail.from, "Acme <acme@openpolsia.app>");
  assert.equal(mail.reply_to, undefined);
  // Verified, receiving off (own mail): Reply-To the slug address
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 'verified', 0, '2026-11-01')`).run();
  calls = [];
  out = await sendCompanyEmail(sender, { to: "b@customer.example", subject: "Hi", body: "Hello" });
  mail = sent("/emails")[0].body;
  assert.equal(mail.from, "Acme <hello@acme.com>");
  assert.equal(mail.reply_to, "acme@openpolsia.app");
  // Receiving works: no Reply-To
  db.prepare(`UPDATE mail_domain SET receiving = 1`).run();
  calls = [];
  await sendCompanyEmail(sender, { to: "c@customer.example", subject: "Hi", body: "Hello" });
  mail = sent("/emails")[0].body;
  assert.equal(mail.from, "Acme <hello@acme.com>");
  assert.equal(mail.reply_to, undefined);
  const rows = c.db.prepare(`SELECT from_addr, to_addr FROM email ORDER BY to_addr`).all() as any[];
  assert.deepEqual(rows.map((r) => r.from_addr), ["acme@openpolsia.app", "hello@acme.com", "hello@acme.com"]);
});

await test("eval company dry run: nothing leaves, the own-domain From is stored", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 'verified', 1, '2026-11-01')`).run();
  const c = companySql();
  const out = await sendCompanyEmail(
    { sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1", mailDryRun: true },
    { to: "a@customer.example", subject: "Hi", body: "Hello" }
  );
  assert.ok("sent" in out && out.dryRun);
  assert.equal(sent("/emails").length, 0);
  assert.equal((c.db.prepare(`SELECT from_addr FROM email`).get() as any).from_addr, "hello@acme.com");
});

// --- Webhook signature ---

const SECRET = "whsec_" + Buffer.from("a-test-signing-key-32-bytes-long!").toString("base64");
function sign(id: string, ts: number, body: string, secret = SECRET) {
  const key = Buffer.from(secret.slice(6), "base64");
  return "v1," + createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
}
const hdrs = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

await test("webhook signature: valid passes; wrong, other secret, missing and stale are refused", async () => {
  const body = JSON.stringify({ type: "email.received", data: { email_id: "e1" } });
  const now = Date.now();
  const ts = Math.floor(now / 1000);
  const good = sign("msg_1", ts, body);
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_1", "svix-timestamp": String(ts), "svix-signature": good }), body, now), true);
  // several signatures (key rotation): one valid is enough
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_1", "svix-timestamp": String(ts), "svix-signature": "v1,AAAA " + good }), body, now), true);
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_1", "svix-timestamp": String(ts), "svix-signature": good }), body + " ", now), false, "body changed");
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_2", "svix-timestamp": String(ts), "svix-signature": good }), body, now), false, "other id");
  const other = "whsec_" + Buffer.from("another-key-another-key-another!").toString("base64");
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_1", "svix-timestamp": String(ts), "svix-signature": sign("msg_1", ts, body, other) }), body, now), false);
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_1", "svix-timestamp": String(ts) }), body, now), false, "missing");
  const old = ts - 6 * 60;
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_1", "svix-timestamp": String(old), "svix-signature": sign("msg_1", old, body) }), body, now), false, "stale");
  const future = ts + 6 * 60;
  assert.equal(await verifyWebhookSignature(SECRET, hdrs({ "svix-id": "msg_1", "svix-timestamp": String(future), "svix-signature": sign("msg_1", future, body) }), body, now), false, "from the future");
});

// --- Recipient -> company ---

await test("recipient -> company: only verified domains with receiving on", async () => {
  const db = setupDb();
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES (?, ?, 'rd', 'hello', ?, ?, '2026-11-01')`);
  ins.run("c1", "acme.com", "verified", 1);
  ins.run("c2", "beta.io", "verified", 0);
  ins.run("c3", "gone.dev", "pending", 1);
  ins.run("c4", "late.dev", "failed", 0);
  const d1 = fakeD1(db);
  assert.deepEqual(
    (await companiesForRecipients(d1, ["Sales@Acme.com", "x@beta.io", "y@gone.dev", "z@late.dev", "nobody"])).map((r) => [r.company_id, r.address]),
    [["c1", "sales@acme.com"]]
  );
  assert.deepEqual(await companiesForRecipients(d1, ["a@beta.io"]), []);
});

// --- Connect with Cloudflare: an existing MX is never touched ---

await test("plan: the domain's own MX and SPF stay; same records count as done; clashes are left", () => {
  const wanted = parseRecords("acme.com", { records: resendRecords(true, "pending") });
  const has = (m: Record<string, any[]>) => (n: string) => m[n] || [];
  // Workspace MX at the root: the receiving MX is left
  let p = planMailRecords("acme.com", wanted, has({ "acme.com": [{ type: "MX", name: "acme.com", content: "smtp.google.com", priority: 1 }, { type: "TXT", name: "acme.com", content: '"v=spf1 include:_spf.google.com ~all"' }] }));
  assert.deepEqual(p.left.map((l) => l.record.purpose), ["Receiving"]);
  assert.deepEqual(p.create.map((r) => `${r.type} ${r.fqdn}`), ["TXT resend._domainkey.acme.com", "MX send.acme.com", "TXT send.acme.com"]);
  // Nothing at the root: the MX is made
  p = planMailRecords("acme.com", wanted, has({}));
  assert.equal(p.create.length, 4);
  // Ours already there: done; another SPF at send and another DKIM: left
  p = planMailRecords(
    "acme.com",
    wanted,
    has({
      "send.acme.com": [{ type: "MX", name: "send.acme.com", content: "feedback-smtp.us-east-1.amazonses.com.", priority: 10 }, { type: "TXT", name: "send.acme.com", content: '"v=spf1 include:other.example ~all"' }],
      "resend._domainkey.acme.com": [{ type: "TXT", name: "resend._domainkey.acme.com", content: "p=OTHERKEY" }]
    })
  );
  assert.deepEqual(p.done.map((r) => r.type + " " + r.fqdn), ["MX send.acme.com"]);
  assert.deepEqual(p.left.map((l) => l.record.type + " " + l.record.fqdn), ["TXT resend._domainkey.acme.com", "TXT send.acme.com"]);
});

await test("Connect with Cloudflare (mail): creates only free records, never deletes or edits, never a root MX next to one", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok, "made with receiving (no MX yet)");
  // Meanwhile the founder set up their own mail
  cfRecords = { "acme.com": [{ id: "m1", type: "MX", name: "acme.com", content: "smtp.google.com", priority: 1 }] };
  calls = [];
  const r = await applyMailRecords(env, "cf-token", "c1", "acme.com");
  assert.equal(r.code, "partial");
  assert.equal(r.left, 1);
  const writes = calls.filter((c) => c.url.startsWith("https://api.cloudflare.com") && c.method !== "GET");
  assert.ok(writes.every((c) => c.method === "POST"), "no DELETE or PATCH");
  assert.deepEqual(writes.map((c) => `${c.body.type} ${c.body.name}`), ["TXT resend._domainkey.acme.com", "MX send.acme.com", "TXT send.acme.com"]);
  assert.ok(writes.every((c) => c.body.comment === "OpenPolsia"));
  assert.equal(writes[1].body.priority, 10);
  assert.ok(calls.some((c) => c.url.endsWith("/domains/rd-acme.com/verify")), "Resend asked to verify");
  // A domain without mail: the receiving MX too
  cfRecords = {};
  calls = [];
  assert.equal((await applyMailRecords(env, "cf-token", "c1", "acme.com")).code, "done");
  assert.ok(calls.some((c) => c.method === "POST" && c.body?.type === "MX" && c.body?.name === "acme.com"));
});

await test("Connect with Cloudflare (mail): the sign-in asks only zone.read dns.write", async () => {
  const db = setupDb();
  const { env } = envFor(db, { CF_OAUTH_CLIENT_ID: "client" });
  const res = await startMailConnect(env, "u1", "c1", "acme.com");
  const to = new URL(res.headers.get("location")!);
  assert.equal(to.searchParams.get("scope"), "zone.read dns.write");
  const st = db.prepare(`SELECT purpose, data, hostname FROM domain_oauth_state`).get() as any;
  assert.deepEqual({ ...st }, { purpose: "mail", data: null, hostname: "acme.com" });
});

// --- Inbound ---

function receivedFrom(from: string, extra: any = {}) {
  return {
    object: "email",
    id: "e-1",
    to: ["hello@acme.com"],
    from,
    subject: "Question",
    text: "Do you ship to Belgium?",
    html: null,
    headers: { from: `Someone <${from}>`, "return-path": `<${from}>`, "message-id": "<m1@mail.example>" },
    message_id: "<m1@mail.example>",
    authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
    ...extra
  };
}

function webhookRequest(body: string, id = "msg_1") {
  const ts = Math.floor(Date.now() / 1000);
  return new Request("https://openpolsia.com/webhooks/resend-inbound", {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": String(ts), "svix-signature": sign(id, ts, body), "content-type": "application/json" },
    body
  });
}

await test("webhook: stored once per email (Resend retries), bad signature refused, unknown domain ignored", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db, { RESEND_WEBHOOK_SECRET: SECRET });
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 'verified', 1, '2026-11-01')`).run();
  receivedEmail = receivedFrom("buyer@shop.example");
  const body = JSON.stringify({ type: "email.received", created_at: "2026-11-30T10:00:00Z", data: { email_id: "e-1", from: "buyer@shop.example", to: ["hello@acme.com"], cc: [], bcc: [], received_for: [] } });
  const first = await handleResendInbound(webhookRequest(body), env);
  assert.equal(first.status, 200);
  const second = await handleResendInbound(webhookRequest(body, "msg_2"), env);
  assert.deepEqual(await second.json(), { duplicate: true });
  const stored = doCalls.filter((c) => c.path === "/emails");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].company, "c1");
  assert.equal(stored[0].body.from_addr, "buyer@shop.example");
  assert.equal(stored[0].body.to_addr, "hello@acme.com");
  assert.equal(stored[0].body.origin, "external");
  assert.equal(stored[0].body.needs_reply, true);
  assert.equal(sent("/emails/receiving/e-1").length, 1, "fetched once");

  // A wrong signature changes nothing
  const bad = new Request("https://openpolsia.com/webhooks/resend-inbound", { method: "POST", headers: { "svix-id": "x", "svix-timestamp": String(Math.floor(Date.now() / 1000)), "svix-signature": "v1,AAAA" }, body });
  assert.equal((await handleResendInbound(bad, env)).status, 401);
  // Not a receiving domain of ours: nothing stored, nothing claimed
  const other = JSON.stringify({ type: "email.received", data: { email_id: "e-2", to: ["hi@beta.io"] } });
  assert.deepEqual(await (await handleResendInbound(webhookRequest(other), env)).json(), { ignored: true });
  // Another event type
  assert.deepEqual(await (await handleResendInbound(webhookRequest(JSON.stringify({ type: "email.sent", data: {} })), env)).json(), { ignored: true });
  assert.equal(doCalls.filter((c) => c.path === "/emails").length, 1);
});

await test("webhook: when Resend's API fails the claim is given back, so the retry works", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db, { RESEND_WEBHOOK_SECRET: SECRET });
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 'verified', 1, '2026-11-01')`).run();
  const body = JSON.stringify({ type: "email.received", data: { email_id: "e-9", to: ["hello@acme.com"] } });
  receivedEmail = null; // 404
  assert.equal((await handleResendInbound(webhookRequest(body), env)).status, 502);
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-9" });
  assert.equal((await handleResendInbound(webhookRequest(body), env)).status, 200);
  assert.equal(doCalls.filter((c) => c.path === "/emails").length, 1);
});

await test("inbound: the founder's authenticated email stays in the inbox (a chat turn only while the company AI runs); its own address on the domain never gets a reply", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 'verified', 1, '2026-11-01')`).run();
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  // From the founder, DMARC pass: stored, and no chat turn (the company AI is gone, company-ai.ts)
  const founder = fromResend(receivedFrom("u1@founder.example"), "hello@acme.com");
  let r = await handleInboundMail(env, company, founder, { background: true });
  assert.deepEqual(r, { fromFounder: true, automated: false });
  assert.ok(doCalls.some((c) => c.path === "/emails" && c.body.origin === "founder"));
  assert.ok(!doCalls.some((c) => c.path === "/inbound/founder-email"));
  // With the company AI on (its own checks until step 9): a chat turn, which the company runs in the background
  setCompanyAiForTests(true);
  try {
    r = await handleInboundMail(env, company, founder, { background: true });
    assert.ok(doCalls.some((c) => c.path === "/inbound/founder-email" && c.body.messageId === "<m1@mail.example>" && c.body.background === true));
  } finally {
    setCompanyAiForTests(null);
  }
  // The founder's address, but nothing authenticated: an untrusted email
  const forged = fromResend(receivedFrom("u1@founder.example", { authentication: { spf: "fail", dkim: "gray", dmarc: "fail" } }), "hello@acme.com");
  assert.equal(isFromOwner(forged, "u1@founder.example"), false);
  // No Return-Path: no proof either
  assert.equal(isFromOwner(fromResend(receivedFrom("u1@founder.example", { headers: { from: "u1@founder.example" } }), "x"), "u1@founder.example"), false);
  // Our own address on the domain (a bounce of our own mail, a loop): automated
  doCalls.length = 0;
  r = await handleInboundMail(env, company, fromResend(receivedFrom("hello@acme.com"), "hello@acme.com"));
  assert.deepEqual(r, { fromFounder: false, automated: true });
  assert.equal(doCalls.find((c) => c.path === "/emails")!.body.needs_reply, false);
  // ... and the openpolsia.app address, as before
  r = await handleInboundMail(env, company, fromResend(receivedFrom("acme@openpolsia.app"), "hello@acme.com"));
  assert.equal(r.automated, true);
  // A longer address that only contains ours is a customer
  db.prepare(`UPDATE mail_domain SET local_part = 'hi'`).run();
  r = await handleInboundMail(env, company, fromResend(receivedFrom("chi@acme.com"), "hi@acme.com"));
  assert.equal(r.automated, false);
});

// --- The domain page ---

await test("domain page section: upsell, form, steps with Connect with Cloudflare, the line for a domain with its own mail, live", async () => {
  reset();
  const base = { companyId: "c1", slug: "acme", eligible: true, inactive: false, cloudflare: true, suggest: "acme.com", view: null, result: null };
  assert.match(mailPanelHTML({ ...base, eligible: false }), /comes with the Company plan\. <a href="\/pricing"/);
  assert.match(mailPanelHTML({ ...base, eligible: false, inactive: true }), /works once this company is active/);
  const form = mailPanelHTML(base);
  assert.match(form, /value="acme\.com"/);
  assert.match(form, /instead of acme@openpolsia\.app/);
  const db = setupDb();
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, records, created_at) VALUES (?, ?, 'rd', 'hello', ?, ?, ?, '2026-11-30T00:00:00Z')`);
  ins.run("c1", "acme.com", "pending", 0, JSON.stringify(parseRecords("acme.com", { records: resendRecords(true, "pending") })));
  const pending = mailPanelHTML({ ...base, view: await mailDomainView((await getMailDomain(fakeD1(db), "c1"))!, "acme") });
  assert.match(pending, /Connect with Cloudflare/);
  assert.match(pending, /resend\._domainkey/);
  assert.match(pending, /Brings email for this domain to the AI/);
  assert.match(pending, /Setting up/);
  // A domain with its own mail: the one line, no MX row
  ins.run("c2", "beta.io", "verified", 0, JSON.stringify(parseRecords("beta.io", { records: resendRecords(false, "verified") })));
  record("beta.io", 2, "ns1.example-dns.net.");
  const own = mailPanelHTML({ ...base, companyId: "c2", slug: "beta", view: await mailDomainView((await getMailDomain(fakeD1(db), "c2"))!, "beta") });
  assert.match(own, /beta\.io already has email, so your inbox stays as it is\. Replies to the AI still reach it/);
  assert.match(own, /Live/);
  assert.doesNotMatch(own, /<table/);
  // Founder input and Cloudflare words are escaped
  assert.doesNotMatch(mailPanelHTML({ ...base, suggest: '"><script>x</script>' }), /<script>x/);
  assert.match(mailPanelHTML({ ...base, result: "partial" }), /we left them/);
  assert.ok(MAIL_PANEL_CSS.includes(".mail-panel .dp-head") && !MAIL_PANEL_CSS.includes(".domain-panel"));
});

// --- Review fixes ---

await test("founder via Resend needs DMARC pass: DKIM or SPF pass alone, or a forged Return-Path, is not the founder", async () => {
  const owner = "u1@founder.example";
  const as = (auth: any, extra: any = {}) => fromResend(receivedFrom(owner, { authentication: auth, ...extra }), "hello@acme.com");
  assert.equal(isFromOwner(as({ spf: "pass", dkim: "pass", dmarc: "pass" }), owner), true);
  // A valid signature of the attacker's own domain: dkim pass, DMARC fails
  assert.equal(isFromOwner(as({ spf: "fail", dkim: "pass", dmarc: "fail" }), owner), false);
  // SPF pass for some envelope, DMARC fails
  assert.equal(isFromOwner(as({ spf: "pass", dkim: "gray", dmarc: "fail" }), owner), false);
  // The founder's domain has no DMARC policy (gray): not proven either
  assert.equal(isFromOwner(as({ spf: "pass", dkim: "pass", dmarc: "gray" }), owner), false);
  // A Return-Path header written by the sender, saying the founder: still DMARC fail
  const forged = as({ spf: "fail", dkim: "pass", dmarc: "fail" }, { headers: { from: owner, "return-path": `<${owner}>`, "message-id": "<f@x>" } });
  assert.equal(forged.envelopeFrom, owner);
  assert.equal(isFromOwner(forged, owner), false);
  // and through the whole handler: an ordinary, untrusted email that waits for a reply
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db);
  const r = await handleInboundMail(env, { id: "c1", slug: "acme", user_id: "u1" }, forged, { background: true });
  assert.deepEqual(r, { fromFounder: false, automated: false });
  assert.equal(doCalls.find((c) => c.path === "/emails")!.body.origin, "external");
  assert.ok(!doCalls.some((c) => c.path === "/inbound/founder-email"));
});

await test("no Return-Path: the From address counts for the loop guard, so a customer's email still waits for a reply", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db);
  const mail = fromResend(receivedFrom("buyer@shop.example", { headers: { from: "Buyer <buyer@shop.example>" } }), "hello@acme.com");
  assert.equal(mail.envelopeFrom, null);
  const r = await handleInboundMail(env, { id: "c1", slug: "acme", user_id: "u1" }, mail);
  assert.equal(r.automated, false);
  assert.equal(doCalls.find((c) => c.path === "/emails")!.body.needs_reply, true);
});

await test("routing: To and Cc only (not Bcc or received_for); two companies addressed get it once each", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db, { RESEND_WEBHOOK_SECRET: SECRET });
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES (?, ?, 'rd', 'hello', 'verified', 1, '2026-11-01')`);
  ins.run("c1", "acme.com");
  ins.run("c2", "beta.io");
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-5" });
  const hidden = JSON.stringify({ type: "email.received", data: { email_id: "e-4", to: ["someone@else.example"], bcc: ["hello@acme.com"], received_for: ["hello@beta.io"] } });
  assert.deepEqual(await (await handleResendInbound(webhookRequest(hidden), env)).json(), { ignored: true });
  const both = JSON.stringify({ type: "email.received", data: { email_id: "e-5", to: ["hello@acme.com", "sales@acme.com"], cc: ["Beta <hi@beta.io>"] } });
  assert.equal((await handleResendInbound(webhookRequest(both), env)).status, 200);
  assert.deepEqual(await (await handleResendInbound(webhookRequest(both, "msg_retry"), env)).json(), { duplicate: true });
  const stored = doCalls.filter((c) => c.path === "/emails");
  assert.deepEqual(stored.map((c) => `${c.company} ${c.body.to_addr}`).sort(), ["c1 hello@acme.com", "c2 hi@beta.io"]);
});

await test("orphans at Resend: a timeout or 'registered already' adopts our own domain no row owns, or deletes and makes it again", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  // POST timed out, but Resend made it (or it's an old one, still verified
  // with an earlier owner's DKIM): never adopted, deleted and made again
  const normal = resendCreate;
  let tries = 0;
  resendCreate = (body) => {
    if (++tries === 1) throw new Error("timeout");
    return normal({ ...body });
  };
  resendList = [{ id: "rd-old", name: "acme.com", status: "verified", capabilities: { sending: "enabled", receiving: "enabled" } }];
  let r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-old")), "the old one deleted");
  assert.equal((await getMailDomain(env.DB, "c1"))!.resend_domain_id, "rd-acme.com", "a fresh one, not the old");
  assert.ok(!calls.some((c) => c.method === "GET" && c.url.endsWith("/domains/rd-old")), "never read to adopt");

  // "registered already" in our account with other capabilities: deleted and made again
  reset();
  record("beta.io", 2, "ns1.example-dns.net.");
  record("beta.io", 15, "1 smtp.google.com.");
  let posts = 0;
  resendCreate = (body) => {
    posts++;
    if (posts === 1) return { status: 403, json: { name: "validation_error", message: "The beta.io domain has been registered already." } };
    return { status: 200, json: { id: "rd-new", name: body.name, capabilities: body.capabilities, records: resendRecords(false, "not_started") } };
  };
  resendList = [{ id: "rd-stale", name: "beta.io", capabilities: { sending: "enabled", receiving: "enabled" } }];
  r = await createMailDomain(env, "c2", { domain: "beta.io" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-stale")));
  assert.equal((await getMailDomain(env.DB, "c2"))!.resend_domain_id, "rd-new");

  // Registered in another Resend account (not in our list): said plainly
  reset();
  const db2 = setupDb();
  const e2 = envFor(db2).env;
  resendCreate = () => ({ status: 403, json: { name: "validation_error", message: "The acme.com domain has been registered already." } });
  r = await createMailDomain(e2, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && /another Resend account/.test(r.error), JSON.stringify(r));
  assert.equal(await getMailDomain(e2.DB, "c1"), null);

  // The row went away while Resend made the domain (removed meanwhile): nothing stays at Resend
  reset();
  const db3 = setupDb();
  const e3 = envFor(db3).env;
  const make = resendCreate;
  resendCreate = (body) => {
    db3.prepare(`DELETE FROM mail_domain WHERE company_id = 'c1'`).run();
    return make(body);
  };
  r = await createMailDomain(e3, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && r.status === 409);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-acme.com")), "deleted at Resend");
});

await test("concurrent set-up by the same company: 'already being set up', not 'another company'", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const [a, b] = await Promise.all([createMailDomain(env, "c1", { domain: "acme.com" }), createMailDomain(env, "c1", { domain: "acme.com" })]);
  const fails = [a, b].filter((x) => !x.ok) as { error: string }[];
  assert.equal(fails.length, 1);
  assert.match(fails[0].error, /already being set up for this company/);
});

await test("squatting: another company's unverified claim is taken over only with proof (website live on it, or Cloudflare)", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db, { CF_OAUTH_CLIENT_ID: "client", CF_OAUTH_CLIENT_SECRET: "secret" });
  assert.ok((await createMailDomain(env, "c2", { domain: "acme.com" })).ok, "c2 claims first");
  // c1 without proof: refused, with the way to prove it
  let r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && (r as any).takeover === true && r.status === 409);
  // c1's website is live on www.acme.com: takes over, c2's claim deleted at Resend
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, active_at) VALUES ('www.acme.com', 'c1', 'acme.com', '2026-11-01')`).run();
  calls = [];
  r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-acme.com")));
  assert.equal(await getMailDomain(env.DB, "c2"), null);
  // A verified domain is never taken over
  db.prepare(`UPDATE mail_domain SET status = 'verified'`).run();
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, active_at) VALUES ('shop.acme.com', 'c2', 'acme.com', '2026-11-01')`).run();
  r = await createMailDomain(env, "c2", { domain: "acme.com" });
  assert.ok(!r.ok && !(r as any).takeover);

  // Through Connect with Cloudflare: the zone check proves it, then the records
  reset();
  const db2 = setupDb();
  const e2 = envFor(db2, { CF_OAUTH_CLIENT_ID: "client", CF_OAUTH_CLIENT_SECRET: "secret" }).env;
  assert.ok((await createMailDomain(e2, "c2", { domain: "acme.com" })).ok);
  const start = await startMailConnect(e2, "u1", "c1", "acme.com", { claim: { localPart: "sales" } });
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  calls = [];
  const back = await handleCallback(e2, new URL(`https://openpolsia.com/api/domains/cloudflare/callback?state=${state}&code=abc`), "u1");
  assert.match(back, /mail_cf=done/);
  const row = (await getMailDomain(e2.DB, "c1"))!;
  assert.equal(row.local_part, "sales");
  assert.equal(await getMailDomain(e2.DB, "c2"), null);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-acme.com")), "old claim deleted at Resend");
  assert.ok(calls.some((c) => c.method === "POST" && c.url.includes("/dns_records")), "records made");
  assert.ok(calls.some((c) => c.url.includes("/oauth2/revoke")), "token revoked");
});

await test("planMailRecords: never a second DMARC or SPF record", () => {
  const wanted: MailRecord[] = [
    { purpose: "DMARC", type: "TXT", fqdn: "_dmarc.acme.com", value: "v=DMARC1; p=none;", status: "pending" },
    { purpose: "SPF", type: "TXT", fqdn: "send.acme.com", value: "v=spf1 include:amazonses.com ~all", status: "pending" }
  ];
  const p = planMailRecords("acme.com", wanted, (n) =>
    ({
      "_dmarc.acme.com": [{ type: "TXT", name: "_dmarc.acme.com", content: '"v=DMARC1; p=reject"' }],
      "send.acme.com": [{ type: "TXT", name: "send.acme.com", content: "v=spf1 -all" }]
    })[n] || []
  );
  assert.deepEqual(p.create, []);
  assert.deepEqual(p.left.map((l) => l.record.fqdn), ["_dmarc.acme.com", "send.acme.com"]);
  // nothing there: made
  assert.equal(planMailRecords("acme.com", wanted, () => []).create.length, 2);
});

await test("plan ended: the founder is emailed, naming the MX record to remove", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, records, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 'verified', 1, ?, '2026-11-01')`).run(
    JSON.stringify(parseRecords("gone.dev", { records: resendRecords(true, "verified") }))
  );
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, records, created_at) VALUES ('c9', 'deleted.dev', 'rd-9', 'hello', 'verified', 0, '[]', '2026-11-01')`).run();
  await sweepMailDomains(env);
  const mails = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(mails.length, 1, "only the company that still exists");
  assert.equal(mails[0].body.to[0], "u3@founder.example");
  assert.match(mails[0].body.subject, /Email on gone\.dev was removed/);
  assert.match(mails[0].body.text, /MX gone\.dev -> inbound-smtp\.us-east-1\.amazonaws\.com \(priority 10\)/);
  assert.match(mails[0].body.text, /gone@openpolsia\.app/);
});

// --- Second review ---

await test("founder spoofing through Resend: display name, comment, group, two From or Return-Path headers are never the founder", () => {
  const owner = "founder@gmail.com";
  const auth = { spf: "fail", dkim: "pass", dmarc: "pass" }; // DMARC passes for the attacker's own domain
  const cases: [string, Record<string, any>, boolean][] = [
    ["quoted display name holding the address", { from: `"<founder@gmail.com>" <attacker@evil.example>`, "return-path": "<founder@gmail.com>" }, false],
    ["unquoted display name holding the address", { from: `founder@gmail.com <attacker@evil.example>`, "return-path": "<founder@gmail.com>" }, false],
    ["comment holding the address", { from: `attacker@evil.example (<founder@gmail.com>)`, "return-path": "<founder@gmail.com>" }, false],
    ["two From headers, owner first", { from: [`<founder@gmail.com>`, `<attacker@evil.example>`], "return-path": "<founder@gmail.com>" }, false],
    ["two From headers, owner last", { from: [`<attacker@evil.example>`, `<founder@gmail.com>`], "return-path": "<founder@gmail.com>" }, false],
    ["group syntax", { from: `x:<founder@gmail.com>;, <attacker@evil.example>`, "return-path": "<founder@gmail.com>" }, false],
    ["a list in one header", { from: `founder@gmail.com, attacker@evil.example`, "return-path": "<founder@gmail.com>" }, false],
    ["two Return-Path headers", { from: `founder@gmail.com`, "return-path": ["<founder@gmail.com>", "<bounce@evil.example>"] }, false],
    ["the founder", { from: `Founder <Founder@Gmail.com>`, "return-path": "<founder@gmail.com>" }, true],
    ["the founder, quoted name", { from: `"Founder, F." <founder@gmail.com>`, "return-path": "<founder@gmail.com>" }, false],
    ["the founder, plain", { from: `founder@gmail.com`, "return-path": "<founder@gmail.com>" }, true],
    ["From and from keys", { From: "founder@gmail.com", from: "attacker@evil.example", "return-path": "<founder@gmail.com>" }, false]
  ];
  for (const [name, h, want] of cases) {
    const m = fromResend({ id: "x", from: "founder@gmail.com", headers: h, authentication: auth }, "hello@acme.com");
    assert.equal(isFromOwner(m, owner), want, name);
  }
  // A second From that merged headers hid: Resend's own from is someone else
  const hidden = fromResend({ id: "x", from: "attacker@evil.example", headers: { from: "founder@gmail.com", "return-path": "<founder@gmail.com>" }, authentication: auth }, "hello@acme.com");
  assert.equal(isFromOwner(hidden, owner), false, "top-level from differs");
  // No authentication, or not exactly "pass"
  assert.equal(isFromOwner(fromResend({ id: "x", from: owner, headers: { from: owner, "return-path": `<${owner}>` } }, "h@acme.com"), owner), false);
  assert.equal(isFromOwner(fromResend({ id: "x", from: owner, headers: { from: owner, "return-path": `<${owner}>` }, authentication: { dmarc: "PASS" } }, "h@acme.com"), owner), false);
  assert.equal(strictFromAddress(`"Founder" <founder@gmail.com>`), "founder@gmail.com");
  assert.equal(strictFromAddress(`<founder@gmail.com`), "");
});

function cfMessage(headerLines: string[], envelope = "founder@gmail.com") {
  const raw = headerLines.join("\r\n") + "\r\n\r\nHello there";
  const headers = new Headers();
  for (const l of headerLines) {
    const i = l.indexOf(":");
    // (Headers only takes Latin-1; the founder check reads the raw block anyway)
    if (i > 0 && !/^[ \t]/.test(l)) try { headers.append(l.slice(0, i).trim(), l.slice(i + 1).trim()); } catch {}
  }
  return { from: envelope, to: "acme@openpolsia.app", headers, raw } as unknown as ForwardableEmailMessage;
}

await test("founder through Cloudflare: topmost Authentication-Results AND ARC-Authentication-Results by mx.cloudflare.net, DMARC pass only", async () => {
  const owner = "founder@gmail.com";
  const ar = "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com header.s=20230601 header.b=abc; dmarc=pass header.from=gmail.com policy.dmarc=none; spf=pass (mx.cloudflare.net: domain of founder@gmail.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=founder@gmail.com";
  const arc = "ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=gmail.com header.s=20230601 header.b=abc; dmarc=pass header.from=gmail.com policy.dmarc=none; spf=pass smtp.mailfrom=founder@gmail.com";
  const arBad = "Authentication-Results: mx.cloudflare.net; dkim=fail header.d=gmail.com; dmarc=fail header.from=gmail.com; spf=fail smtp.mailfrom=founder@gmail.com";
  const arcBad = "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=fail header.from=gmail.com";
  const at = async (lines: string[], envelope = owner) => isFromOwner(await fromCloudflare(cfMessage(lines, envelope)), owner);
  assert.equal(await at([arc, ar, "Received: by mx.cloudflare.net", "From: Founder <founder@gmail.com>", "Subject: hi"]), true, "Cloudflare writes both");
  assert.equal(await at(["Authentication-Results: mx.cloudflare.net;", " dmarc=pass", "\theader.from=gmail.com", arc, "From: founder@gmail.com"]), true, "folded");
  assert.equal(await at(["ARC-Authentication-Results: i=1; MX.Cloudflare.NET; DMARC=PASS header.from=GMAIL.COM", "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=gmail.com", "From: founder@gmail.com"]), true, "case");
  // Only one of the two passes, or only one is there
  assert.equal(await at([ar, "From: founder@gmail.com"]), false, "A-R only");
  assert.equal(await at([arc, "From: founder@gmail.com"]), false, "ARC only");
  assert.equal(await at([arcBad, "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=gmail.com", "From: founder@gmail.com"]), false, "Cloudflare writes only ARC; a fake A-R below");
  assert.equal(await at([arBad, "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=gmail.com", "From: founder@gmail.com"]), false, "Cloudflare writes only A-R; a fake ARC below");
  assert.equal(await at([arBad, arcBad, "From: founder@gmail.com", ar, arc]), false, "forged passes below the real fails");
  assert.equal(await at(["Authentication-Results: evil.example; dmarc=pass header.from=gmail.com", ar, arc, "From: founder@gmail.com"]), false, "other authserv-id on top");
  // Parser attacks (the reviewer's cases)
  const both = (v: string) => [`Authentication-Results: mx.cloudflare.net; ${v}`, `ARC-Authentication-Results: i=1; mx.cloudflare.net; ${v}`, "From: founder@gmail.com"];
  assert.equal(await at(both('dkim=pass header.d=evil.example header.i="a;dmarc=pass header.from=gmail.com x@evil.example"; dmarc=fail header.from=gmail.com')), false, "quoted header.i smuggles a dmarc result");
  assert.equal(await at(both("dkim=pass header.d=evil.example header.s=x.header.d=gmail.com; dmarc=fail header.from=gmail.com")), false, "selector injection");
  assert.equal(await at(both("dmarc=fail (dmarc=pass header.from=gmail.com) header.from=gmail.com")), false, "comment with a fake pass");
  assert.equal(await at(both("dmarc=fail header.from=evil.example dmarc=pass header.from=gmail.com")), false, "two results in one");
  assert.equal(await at(both("dmarc=pass header.from=evil.example; dkim=pass header.d=gmail.com; spf=pass smtp.mailfrom=founder@gmail.com")), false, "dkim/spf for the owner don't count");
  assert.equal(await at(both("dmarc=pass header.from=gmail.com; dmarc=pass header.from=gmail.com")), false, "two dmarc results");
  assert.equal(await at(both("dmarc=pass header.from=gmail.com.evil.example")), false, "look-alike domain");
  assert.equal(await at(both('spf=fail smtp.mailfrom="a;dmarc=pass header.from=gmail.com "@evil.example; dmarc=fail header.from=gmail.com')), false, "quoted value with ;");
  assert.equal(await at(both('dmarc=pass header.from=gmail.com (unclosed')), false, "unbalanced comment");
  // From tricks with a real pass for the attacker's domain
  const evil = both("dmarc=pass header.from=evil.example").slice(0, 2);
  assert.equal(await at([...evil, `From: "<founder@gmail.com>" <attacker@evil.example>`]), false, "display name");
  assert.equal(await at([...evil, "From: attacker@evil.example (<founder@gmail.com>)"]), false, "comment");
  assert.equal(await at([ar, arc, "From: founder@gmail.com", "FROM: attacker@evil.example"]), false, "two From headers");
  assert.equal(await at([ar, arc, "From: founder@gmail.com", "From : attacker@evil.example"]), false, "From with a space before the colon");
  assert.equal(await at([ar, arc, "From: Founder", " <founder@gmail.com>"]), true, "folded From");
  assert.equal(await at([ar, arc, "From: =?utf-8?q?evil=40evil.example?= <founder@gmail.com>"]), true, "encoded name is only a name");
  assert.equal(await at([ar, arc, "From: founder@gmail.com"], "bounce@evil.example"), false, "other envelope");
  // Kelvin sign: K (U+212A) lowercases to k
  assert.equal(strictFromAddress("Kate@owner.com"), "");
  assert.equal(isFromOwner(await fromCloudflare(cfMessage(["Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=owner.com", "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=owner.com", "From: Kate@owner.com"], "Kate@owner.com")), "kate@owner.com"), false, "Kelvin sign");
  // The log line's shape: order, header, cf or other, i=; nothing the sender wrote
  const shaped = await fromCloudflare(cfMessage(["ARC-Seal: i=1; a=rsa-sha256; d=cloudflare.net; cv=none; b=xyz", arc, ar, "Authentication-Results: jan.someone@gmail.com; dkim=pass", "From: founder@gmail.com"]));
  assert.equal(shaped.authShape, "0:arc-seal:i=1,1:arc-authentication-results:cf:i=1,2:authentication-results:cf,3:authentication-results:other");
});

await test("Return-Path <> (a bounce) is automated; a missing one falls back to From", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db);
  const bounce = fromResend(receivedFrom("buyer@shop.example", { headers: { from: "Mail Delivery <buyer@shop.example>", "return-path": "<>" } }), "hello@acme.com");
  assert.equal(bounce.envelopeFrom, "");
  assert.equal((await handleInboundMail(env, { id: "c1", slug: "acme", user_id: "u1" }, bounce)).automated, true);
  assert.equal(doCalls.find((c) => c.path === "/emails")!.body.needs_reply, false);
});

await test("a D1 error looking up the plan doesn't fail the inbound email (no retry, no double store)", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db);
  const base = env.DB;
  env.DB = { ...base, prepare: (q: string) => (/FROM user_billing/.test(q) ? { bind: () => ({ first: async () => { throw new Error("D1 down"); } }) } : base.prepare(q)) };
  // (the plan is only looked up for the company AI's turn)
  setCompanyAiForTests(true);
  try {
    const r = await handleInboundMail(env, { id: "c1", slug: "acme", user_id: "u1" }, fromResend(receivedFrom("u1@founder.example"), "hello@acme.com"), { background: true });
    assert.equal(r.fromFounder, true);
    assert.equal(doCalls.find((c) => c.path === "/inbound/founder-email")!.body.inactive, false);
  } finally {
    setCompanyAiForTests(null);
  }
});

await test("a failed delete at Resend is queued and tried again; an orphan is never adopted while its delete fails", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 'verified', 1, '2026-11-01')`).run();
  resendDeleteFails = true;
  await sweepMailDomains(env);
  assert.equal(await getMailDomain(env.DB, "c3"), null, "the row goes");
  assert.deepEqual((db.prepare(`SELECT resend_domain_id FROM mail_domain_orphan`).all() as any[]).map((r) => r.resend_domain_id), ["rd-3"]);
  // Someone types the domain while the old one is still at Resend: not adopted
  db.prepare(`UPDATE user_billing SET subscription_status = 'active' WHERE user_id = 'u1'`).run();
  record("gone.dev", 2, "ns1.example-dns.net.");
  resendCreate = () => ({ status: 403, json: { name: "validation_error", message: "The gone.dev domain has been registered already." } });
  resendList = [{ id: "rd-3", name: "gone.dev", status: "verified", capabilities: { sending: "enabled", receiving: "enabled" } }];
  const r = await createMailDomain(env, "c1", { domain: "gone.dev" });
  assert.ok(!r.ok, JSON.stringify(r));
  assert.equal(await getMailDomain(env.DB, "c1"), null);
  // The cron tries again; Resend works now: the orphan is gone
  resendDeleteFails = false;
  calls = [];
  await checkMailDomains(env);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-3")));
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain_orphan`).get() as any).n, 0);
});

await test("takeover race: when the old claim got verified meanwhile, nothing is deleted (not in D1, not at Resend)", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  assert.ok((await createMailDomain(env, "c2", { domain: "acme.com" })).ok);
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, active_at) VALUES ('www.acme.com', 'c1', 'acme.com', '2026-11-01')`).run();
  // The proof lookup is the moment in between: c2's claim gets verified there
  const base = env.DB;
  env.DB = {
    ...base,
    prepare: (q: string) => {
      if (/FROM custom_domain/.test(q)) db.prepare(`UPDATE mail_domain SET status = 'verified' WHERE company_id = 'c2'`).run();
      return base.prepare(q);
    }
  };
  calls = [];
  const r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && r.status === 409, JSON.stringify(r));
  assert.equal((await getMailDomain(base, "c2"))!.status, "verified");
  assert.ok(!calls.some((c) => c.method === "DELETE"), "nothing deleted at Resend");
});

await test("stale cron row: marking it failed never touches a newer domain of the same company (no orphan)", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const old = new Date(Date.now() - VERIFY_WINDOW_MS - 3600_000).toISOString();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'old.com', 'X', 'hello', 'pending', 0, ?)`).run(old);
  const stale = (await getMailDomain(env.DB, "c1"))!; // the cron read it at its start
  db.prepare(`DELETE FROM mail_domain WHERE company_id = 'c1'`).run(); // the founder removed old.com ...
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'new.com', 'Y', 'hello', 'pending', 0, ?)`).run(old); // ... and added new.com
  resendDomain = null; // X is gone at Resend
  calls = [];
  await checkMailDomain(env, stale);
  const after = (await getMailDomain(env.DB, "c1"))!;
  assert.deepEqual([after.domain, after.status, after.resend_domain_id], ["new.com", "pending", "Y"]);
  assert.ok(!calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/Y")));
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain_orphan`).get() as any).n, 0);
  assert.equal(sent("/emails").length, 0, "no failed email");
});

await test("orphan queue: least recently tried first (no starvation), attempts counted, one owner alert at 50", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const ins = db.prepare(`INSERT INTO mail_domain_orphan (resend_domain_id, domain, created_at) VALUES (?, ?, ?)`);
  for (let i = 0; i < 10; i++) ins.run("BAD" + i, "p.com", `2026-01-0${(i % 9) + 1}`);
  ins.run("GOOD", "g.com", "2026-06-01");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const u = String(typeof input === "string" ? input : input.url);
    if ((init.method || "GET") === "DELETE" && /\/domains\/BAD\d$/.test(u)) {
      calls.push({ method: "DELETE", url: u, body: null, headers: {} });
      return new Response(JSON.stringify({ name: "application_error", message: "bad" }), { status: 500 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    for (let run = 0; run < 2; run++) await checkMailDomains(env);
    assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/GOOD")), "the newer one got its turn");
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain_orphan WHERE resend_domain_id = 'GOOD'`).get() as any).n, 0);
    assert.ok((db.prepare(`SELECT MIN(attempts) AS a FROM mail_domain_orphan`).get() as any).a >= 1, "attempts counted");
    // At 50 failed attempts: one alert to the owner
    db.prepare(`UPDATE mail_domain_orphan SET attempts = 48`).run();
    calls = [];
    await checkMailDomains(env); // -> 49
    await checkMailDomains(env); // -> 50: alert
    await checkMailDomains(env); // -> 51: no second
    const alerts = sent("/emails").filter((c) => c.body?.to?.[0] === "owner@platform.example");
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].body.subject, /can't be deleted at Resend/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// --- Plan ---

await test("plan ended or company deleted: deleted at Resend and here; past_due and active keep it", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES (?, ?, ?, 'hello', 'verified', 1, '2026-11-01')`);
  ins.run("c1", "acme.com", "rd-1");
  ins.run("c3", "gone.dev", "rd-3");
  ins.run("c4", "late.dev", "rd-4");
  ins.run("c9", "deleted.dev", "rd-9");
  assert.equal(await sweepMailDomains(env), 2);
  assert.deepEqual((db.prepare(`SELECT company_id FROM mail_domain ORDER BY company_id`).all() as any[]).map((r) => r.company_id), ["c1", "c4"]);
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop()).sort(), ["rd-3", "rd-9"]);
  // The founder's own Remove
  calls = [];
  assert.ok((await removeMailDomain(env, "c1")).ok);
  assert.equal(await getMailDomain(env.DB, "c1"), null);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-1")));
});

await test("Authentication-Results: a huge value is refused fast, repeated properties are kept", () => {
  const big = "mx.cloudflare.net; dmarc=pass " + "header.from=owner.com ".repeat(20000);
  const t0 = Date.now();
  assert.equal(parseAuthResults(big), null);
  assert.ok(Date.now() - t0 < 50);
  const p = parseAuthResults("mx.cloudflare.net; dkim=pass header.d=a.com header.d=b.com");
  assert.equal(p?.results[0].props.get("header.d")?.join(","), "a.com,b.com");
});

await test("inbound: a customer's email and the founder's start their Claude routines (the email's id; a customer's address apart as untrusted; never the subject); automated mail starts nothing", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 'verified', 1, '2026-11-01')`).run();
  const token = "sk-ant-oat01-MailRoutineToken_0123456789";
  // (the founder's connection that set them, mcp-oauth.ts)
  db.exec(`CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`);
  db.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'x', 'x', '2026-12-06')`).run();
  for (const [event, id] of [["email", "trig_01MAILMAILMAIL"], ["founder_email", "trig_01FOUNDERFOUNDER"]]) {
    db.prepare(`INSERT INTO routine_trigger (company_id, event, trigger_id, token_enc, grant_id, created_at, updated_at) VALUES ('c1', ?, ?, ?, 'g1', '2026-12-06', '2026-12-06')`).run(
      event,
      id,
      await seal("test-secret", "c1", `routine:${event}`, token)
    );
  }
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  const pending: Promise<unknown>[] = [];
  const waitUntil = (p: Promise<unknown>) => void pending.push(p);
  const fires = () => calls.filter((c) => c.url.startsWith("https://api.anthropic.com/"));

  // A customer: the email routine, in the background
  await handleInboundMail(env, company, fromResend(receivedFrom("buyer@shop.example", { subject: "Do you\nship?" }), "hello@acme.com"), { background: true, waitUntil });
  assert.equal(fires().length, 0, "not before the response");
  await Promise.all(pending.splice(0));
  assert.equal(fires().length, 1);
  const f = fires()[0];
  assert.equal(f.url, "https://api.anthropic.com/v1/claude_code/routines/trig_01MAILMAILMAIL/fire");
  assert.equal(f.headers.Authorization, `Bearer ${token}`);
  const payload = JSON.parse(f.body.text);
  assert.equal(payload.event, "email");
  assert.equal(payload.summary, "a customer emailed the company");
  assert.deepEqual(payload.ids, { emailId: "stored" });
  assert.equal(payload.untrusted.from, "buyer@shop.example");
  assert.ok(!f.body.text.includes("Belgium"), "never the body");
  assert.ok(!f.body.text.includes("ship?") && !f.body.text.includes("Do you"), "never the subject");

  // The founder: the founder_email routine, also now that the company AI is gone
  doCalls.length = 0;
  await handleInboundMail(env, company, fromResend(receivedFrom("u1@founder.example", { subject: "Launch the offer" }), "hello@acme.com"), { background: true, waitUntil });
  await Promise.all(pending.splice(0));
  assert.equal(fires().length, 2);
  const ff = JSON.parse(fires()[1].body.text);
  assert.equal(fires()[1].url, "https://api.anthropic.com/v1/claude_code/routines/trig_01FOUNDERFOUNDER/fire");
  assert.equal(ff.event, "founder_email");
  assert.equal(ff.summary, "the founder emailed the company (DMARC passed)");
  assert.equal(ff.untrusted, undefined);
  assert.ok(!fires()[1].body.text.includes("Belgium") && !fires()[1].body.text.includes("Launch the offer"));
  assert.ok(!doCalls.some((c) => c.path === "/inbound/founder-email"), "no company AI turn (company-ai.ts)");
  assert.ok(doCalls.some((c) => c.path === "/emails" && c.body.origin === "founder"), "in the inbox");

  // Automated (our own address): nothing; without waitUntil the event is awaited
  await handleInboundMail(env, company, fromResend(receivedFrom("hello@acme.com"), "hello@acme.com"));
  assert.equal(fires().length, 2);
  // A second customer email within 15 minutes waits (counted)
  await handleInboundMail(env, company, fromResend(receivedFrom("other@shop.example"), "hello@acme.com"));
  assert.equal(fires().length, 2);
  assert.equal((db.prepare(`SELECT pending FROM routine_trigger WHERE company_id = 'c1' AND event = 'email'`).get() as any).pending, 1);
  // The founder's address without DMARC pass: an email event, not founder_email
  await handleInboundMail(env, company, fromResend(receivedFrom("u1@founder.example", { authentication: { spf: "fail", dkim: "gray", dmarc: "fail" } }), "hello@acme.com"));
  assert.equal(fires().length, 2);
  assert.equal((db.prepare(`SELECT pending FROM routine_trigger WHERE company_id = 'c1' AND event = 'email'`).get() as any).pending, 2);
  assert.equal((db.prepare(`SELECT pending FROM routine_trigger WHERE company_id = 'c1' AND event = 'founder_email'`).get() as any).pending, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
