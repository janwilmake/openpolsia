// Tests for email on own domains (src/mail-domain.ts, src/inbound-mail.ts,
// the mail purpose of Connect with Cloudflare, mailIdentity in src/mail.ts):
// state transitions, the From / Reply-To choice, the webhook signature
// (valid, wrong, stale), recipient -> company (unverified and receiving-off
// rows ignored), an existing MX never touched, the eval-company dry run, the
// idempotent webhook, Resend's domain limit, and the plan sweep. Since
// migration 0064: the part before the @ (checkLocalPart), any address on a
// verified own domain and never on a shared one (resolveFrom), replies from
// the address written to, several domains per company (the cap, the
// default), Resend's limit counted here, release of every domain, the
// inbound catch-all, routing rules (drop, forward after confirmation, the
// catch-all) and their caps (mail-routes.ts). Mail per brand: a Firmkit
// company's From on firmkit.cloud, a Firmkit founder's on firmkit.ai, the
// OpenPolsia fallback, inbound on both domains. EU companies: own domains
// made in Resend's EU region, the shared address from its EU twin, the
// admin's move of a US-region domain (eu-mail.ts). Resend,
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
  defaultMailDomain,
  isDomainLimitError,
  nextState,
  parseRecords,
  planMailRecords,
  mailDomainGate,
  mailDomainView,
  mailRemoveOn,
  removeMailDomain,
  sweepMailDomains,
  UNAVAILABLE,
  VERIFY_WINDOW_MS,
  type MailRecord
} from "../src/capabilities/email/mail-domain";
import { verifiedMailDomains, mailIdentity, sendCompanyEmail, sendPlatformEmail, isUnverifiedDomainRefusal, MAIL_QUOTA_TABLE_SQL, checkLocalPart, resolveFrom, replyFromFor, verifiedMailDomain, ownDomainAddress, RESERVED_LOCAL_PARTS, addressIn, singleAddress } from "../src/capabilities/email/mail";
import { promoteSiteMailDomain } from "../src/capabilities/domains/domains";
import { BRANDS, brandMail } from "../src/platform/brand";
import { companyAddress } from "../src/platform/hosts";
import worker from "../src/worker";
import { recordContact } from "../src/capabilities/email/outreach";
import { handleInboundMail, handleResendInbound, isFromOwner, verifyWebhookSignature, fromResend, fromCloudflare, afterBlankLine, strictFromAddress, parseAuthResults, forwardInbound, forwardFrom, ownAddresses } from "../src/capabilities/email/inbound-mail";
import {
  cleanLocalPart,
  listMailDomains,
  mailDomainCap,
  mailDomainCount,
  MAIL_DOMAINS_PER_COMPANY,
  resendDomainUse,
  setDefaultMailDomain
} from "../src/capabilities/email/mail-domain";
import { FORWARD_CONFIRMS_PER_DAY, FORWARDS_PER_DAY, MAIL_ROUTES_PER_DOMAIN, handleForwardConfirm, removeMailRoute, routeFor, setMailRoute } from "../src/capabilities/email/mail-routes";
import { forwardBounced } from "../src/capabilities/email/mail-forward";
import { CARD_TABLE_SQL, createCard, decideCard, draftReply, emailForAI, emailMeta } from "../src/platform/cards";
import { copyOf, copyRecipients, headerAddresses, repliedCopy, threadSubject } from "../src/capabilities/email/copied-mail";
import { handleMailDomainRoutes } from "../src/capabilities/email/mail-domain-routes";
import { applyMailRecords, handleCallback, startMailConnect } from "../src/capabilities/domains/domain-cloudflare";
import { mailPanelHTML, MAIL_PANEL_CSS } from "../src/capabilities/email/pages/mail-panel";
import { mailDomainView } from "../src/capabilities/email/mail-domain";
import { seal } from "../src/platform/secrets";
import { setPaid } from "./paid-fixture";
import { euTwinsOn, resendRegionFor } from "../src/capabilities/email/eu-mail";
import { euMailDomains, moveMailDomainToEu } from "../src/capabilities/email/mail-domain";
import { resetCompanyRegions } from "../src/platform/company-region";
import { euCompanyAddresses, slugOfCompanyAddress } from "../src/platform/hosts";
import { isReservedSlug } from "../src/platform/slugs";
import { recordDomain } from "../src/capabilities/email/mail-record";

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
    CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT NOT NULL, zone TEXT, active_at TEXT, added_by TEXT, app_name TEXT, env TEXT, status TEXT);
    CREATE TABLE domain_alias (hostname TEXT PRIMARY KEY, company_id TEXT NOT NULL, active_at TEXT);
    CREATE TABLE domain_oauth_state (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT NOT NULL, app_name TEXT NOT NULL, env TEXT NOT NULL DEFAULT 'production',
      hostname TEXT NOT NULL, purpose TEXT NOT NULL, verifier TEXT, token_enc TEXT, data TEXT, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  db.exec(readFileSync(join(ROOT, "migrations/0026_mail_domain.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0064_mail_domains.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0175_mail_test.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0182_mail_to_app.sql"), "utf8"));
  // The copy 0064 kept (mail_domain_v1) dropped: nothing here needs it
  db.exec(readFileSync(join(ROOT, "migrations/0135_drop_v1_tables.sql"), "utf8"));
  // Email paused while the owner lacks the gate (mailDomainGate)
  db.exec(readFileSync(join(ROOT, "migrations/0109_mail_domain_pause.sql"), "utf8"));
  // The shared account's numbers and the breaker (forwards stop for it)
  db.exec(readFileSync(join(ROOT, "migrations/0053_app_mail.sql"), "utf8"));
  // (0044 adds a column to the secret links of 0041)
  db.exec(readFileSync(join(ROOT, "migrations/0041_mcp_secret_link.sql"), "utf8"));
  db.exec(readFileSync(join(ROOT, "migrations/0044_routine_triggers.sql"), "utf8"));
  // user.brand and company.brand (NULL: OpenPolsia)
  db.exec(readFileSync(join(ROOT, "migrations/0047_brand.sql"), "utf8"));
  const add = (id: string, user: string, slug: string, paid: boolean, active = 1) => {
    db.prepare(`INSERT OR IGNORE INTO "user" (id, email, name) VALUES (?, ?, ?)`).run(user, `${user}@founder.example`, `Founder ${user}`);
    setPaid(db, user, paid);
    db.prepare(`INSERT INTO company (id, user_id, name, slug, active, created_at) VALUES (?, ?, ?, ?, ?, '2026-01-01')`).run(id, user, `Company ${id}`, slug, active);
  };
  add("c1", "u1", "acme", true);
  add("c2", "u2", "beta", true);
  add("c3", "u3", "gone", false);
  add("c4", "u4", "late", true);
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
/** Resend: GET /domains fails; how many it gives a page at most */
let resendListFails = false;
let resendPage = 100;
/** Runs when Resend's list is asked, once */
let onResendList: (() => unknown) | null = null;
/** Resend: DELETE /domains/:id fails */
let resendDeleteFails = false;
/** Cloudflare: existing records by name */
let cfRecords: Record<string, any[]> = {};
/** Resend: POST /emails answers this instead of sending, when it returns something */
let resendSend: (body: any) => { status: number; json: any } | null = () => null;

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
    if (url.pathname === "/domains" && method === "GET") {
      onResendList?.();
      onResendList = null;
      if (resendListFails) return json({ name: "application_error" }, 500);
      // As Resend: at most limit a page, from the one after the cursor
      const from = resendList.findIndex((d) => d.id === url.searchParams.get("after")) + 1;
      const page = resendList.slice(from, from + Math.min(resendPage, Number(url.searchParams.get("limit") || 100)));
      return json({ object: "list", has_more: from + page.length < resendList.length, data: page });
    }
    if (/^\/domains\/[^/]+\/verify$/.test(url.pathname)) return json({ object: "domain", id: "x" });
    if (/^\/domains\/[^/]+$/.test(url.pathname) && method === "GET") {
      const d = resendDomain || resendList.find((x) => url.pathname.endsWith("/" + x.id) && !x.gone);
      return d ? json(d) : json({ name: "not_found" }, 404);
    }
    if (/^\/domains\/[^/]+$/.test(url.pathname) && method === "DELETE") {
      if (resendDeleteFails) return json({ name: "application_error" }, 500);
      resendList = resendList.filter((d) => !url.pathname.endsWith("/" + d.id));
      return json({ deleted: true });
    }
    if (url.pathname === "/emails" && method === "POST") {
      const refused = resendSend(body);
      return refused ? json(refused.json, refused.status) : json({ id: "sent-" + calls.length });
    }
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
  resendListFails = false;
  resendPage = 100;
  onResendList = null;
  cfRecords = {};
  resendSend = () => null;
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

await test("addresses in a text: the first one, the only one, and a long text takes no longer than its length", () => {
  const first: [string, string][] = [
    ["Ann <Ann@Example.com>", "ann@example.com"], ["x@y.co, <ann@example.com>", "ann@example.com"], ["ann@example.com bob@example.com", "ann@example.com"],
    ["a@b@c.de", "b@c.de"], ["<a@b> c@d.ef", "c@d.ef"], ["a@.b", ""], ["a@b.", ""], ["@b.co", ""], ["no address", ""], ["", ""]
  ];
  for (const [text, want] of first) assert.equal(addressIn(text), want, text);
  const only: [string, string][] = [["A@B.co", "a@b.co"], [" Ann <ann@b.co> ", "ann@b.co"], ["a@b.co, c@d.co", ""], ["a@b@c.de", ""], ["<a@b>", ""], ["a@b.co x", ""]];
  for (const [text, want] of only) assert.equal(singleAddress(text), want, text);
  const n = 100_000;
  for (const text of ["x".repeat(2 * n), `a@${"x.".repeat(n)}<`, `<a@${"x.".repeat(n)}`, "a@".repeat(n), "<a@b".repeat(n), "<".repeat(2 * n)]) {
    const at = Date.now();
    addressIn(text);
    singleAddress(text);
    assert.ok(Date.now() - at < 1000, `${text.slice(0, 8)}...: ${Date.now() - at} ms`);
  }
});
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
  // cancelled owner without a card: the INSERT's own eligibility check (the card gate)
  record("beta.io", 2, "ns1.example-dns.net.");
  const off = await createMailDomain(env, "c3", { domain: "beta.io" });
  assert.ok(!off.ok && off.status === 403, JSON.stringify(off));
  assert.match(off.error, /needs a saved card with a monthly top-up or auto-recharge/);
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
  assert.doesNotMatch(JSON.stringify(live[0].body), /keeps sending/, "the default: nothing to add");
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
  db.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, reply_to TEXT, origin TEXT, needs_reply INTEGER, created_at TEXT, outreach TEXT)`);
  db.exec(MAIL_QUOTA_TABLE_SQL);
  const sql = fakeSql(db);
  // The customers here wrote to the company first (authenticated), so mail
  // to them isn't cold outreach (outreach.ts: scripts/outreach-test.ts)
  for (const a of ["a", "b", "c"]) recordContact(sql, `${a}@customer.example`, "mail", "2026-01-01T00:00:00.000Z");
  return { db, sql };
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
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 0, '2026-11-01')`).run();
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
  const rows = c.db.prepare(`SELECT from_addr, to_addr FROM email WHERE origin = 'sent' ORDER BY to_addr`).all() as any[];
  assert.deepEqual(rows.map((r) => r.from_addr), ["acme@openpolsia.app", "hello@acme.com", "hello@acme.com"]);
});

await test("eval company dry run: nothing leaves, the own-domain From is stored", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const c = companySql();
  const out = await sendCompanyEmail(
    { sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1", mailDryRun: true },
    { to: "a@customer.example", subject: "Hi", body: "Hello" }
  );
  assert.ok("sent" in out && out.dryRun);
  assert.equal(sent("/emails").length, 0);
  assert.equal((c.db.prepare(`SELECT from_addr FROM email WHERE origin = 'sent'`).get() as any).from_addr, "hello@acme.com");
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
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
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
  assert.deepEqual(await (await handleResendInbound(webhookRequest(JSON.stringify({ type: "email.opened", data: {} })), env)).json(), { ignored: true });
  // The outbound events go to app email's handler (app-mail.ts: counted for
  // the account, scripts/app-mail-test.ts), never to an inbox
  assert.deepEqual(await (await handleResendInbound(webhookRequest(JSON.stringify({ type: "email.sent", data: {} })), env)).json(), { ok: true });
  assert.equal(doCalls.filter((c) => c.path === "/emails").length, 1);
});

await test("webhook: when Resend's API fails the claim is given back, so the retry works", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db, { RESEND_WEBHOOK_SECRET: SECRET });
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const body = JSON.stringify({ type: "email.received", data: { email_id: "e-9", to: ["hello@acme.com"] } });
  receivedEmail = null; // 404
  assert.equal((await handleResendInbound(webhookRequest(body), env)).status, 502);
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-9" });
  assert.equal((await handleResendInbound(webhookRequest(body), env)).status, 200);
  assert.equal(doCalls.filter((c) => c.path === "/emails").length, 1);
});

await test("inbound: the founder's authenticated email stays in the inbox (no chat turn); its own address on the domain never gets a reply", async () => {
  reset();
  const db = setupDb();
  const { env, doCalls } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  // From the founder, DMARC pass: stored, and no chat turn (the company AI is gone)
  const founder = fromResend(receivedFrom("u1@founder.example"), "hello@acme.com");
  let r = await handleInboundMail(env, company, founder, { background: true });
  assert.deepEqual(r, { fromFounder: true, automated: false });
  assert.ok(doCalls.some((c) => c.path === "/emails" && c.body.origin === "founder"));
  assert.ok(!doCalls.some((c) => c.path === "/inbound/founder-email"));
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
  const base = { companyId: "c1", slug: "acme", eligible: true, cloudflare: true, suggest: "acme.com", view: null, result: null };
  assert.match(mailPanelHTML({ ...base, eligible: false }), /needs a card with auto-recharge\. <a href="\/billing"/);
  // The address it emails from without the domain: the company's brand's
  assert.match(mailPanelHTML(base), /instead of acme@openpolsia\.app\./);
  assert.match(mailPanelHTML({ ...base, address: "acme@firmkit.cloud" }), /instead of acme@firmkit\.cloud\./);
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

await test("leftovers at Resend: deleted before the new one is made, and again after a timeout or 'registered already'; never adopted", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  // An old one, still verified with an earlier owner's DKIM, its delete
  // queued; then the POST times out, but Resend made it: both deleted
  db.prepare(`INSERT INTO mail_domain_orphan (resend_domain_id, domain, created_at) VALUES ('rd-old', 'acme.com', '2026-12-01')`).run();
  const normal = resendCreate;
  let tries = 0;
  resendCreate = (body) => {
    if (++tries === 1) {
      resendList.push({ id: "rd-late", name: "acme.com", status: "not_started" });
      throw new Error("timeout");
    }
    return normal({ ...body });
  };
  resendList = [{ id: "rd-old", name: "acme.com", status: "verified", capabilities: { sending: "enabled", receiving: "enabled" } }];
  let r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-old")), "the old one deleted");
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-late")), "the one of the timed out try too");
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
  resendList = [{ id: "rd-stale", name: "beta.io", status: "pending", capabilities: { sending: "enabled", receiving: "enabled" } }];
  r = await createMailDomain(env, "c2", { domain: "beta.io" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-stale")));
  assert.equal((await getMailDomain(env.DB, "c2"))!.resend_domain_id, "rd-new");

  // Resend accepts a second domain of the same name (and signs with the old
  // one's key): every old one goes before the new one is made, also one on
  // the second page
  reset();
  resendPage = 2;
  resendList = [
    { id: "rd-a", name: "acme.com", status: "failed" },
    { id: "rd-x", name: "other.com" },
    { id: "rd-y", name: "notacme.com" },
    { id: "rd-b", name: "Acme.com", status: "not_started" }
  ];
  r = await createMailDomain(envFor(setupDb()).env, "c1", { domain: "acme.com" });
  assert.ok(r.ok, JSON.stringify(r));
  const atResend = calls.filter((c) => c.url.startsWith("https://api.resend.com/domains")).map((c) => `${c.method} ${new URL(c.url).pathname}`);
  assert.deepEqual(
    atResend.filter((c) => !c.startsWith("GET")),
    ["DELETE /domains/rd-a", "DELETE /domains/rd-b", "POST /domains", "POST /domains/rd-acme.com/verify"]
  );
  assert.deepEqual(resendList.map((d) => d.id), ["rd-x", "rd-y"], "other domains stay");

  // The list can't be read, or the old one can't be deleted: no second one is made
  for (const broken of ["list", "delete"]) {
    reset();
    resendListFails = broken === "list";
    resendDeleteFails = broken === "delete";
    resendList = [{ id: "rd-a", name: "acme.com", status: "failed" }];
    const eb = envFor(setupDb()).env;
    r = await createMailDomain(eb, "c1", { domain: "acme.com" });
    assert.ok(!r.ok && r.status === 502, JSON.stringify(r));
    assert.ok(!calls.some((c) => c.method === "POST" && c.url.endsWith("/domains")), broken);
    assert.equal(await getMailDomain(eb.DB, "c1"), null);
  }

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

await test("a domain at Resend that may be in use is never deleted: one made by hand, one a row owns, one of a newer claim", async () => {
  const made = () => calls.filter((c) => c.method === "POST" && c.url === "https://api.resend.com/domains").length;
  const deleted = () => calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop());
  // Made by hand (verified, or a status we don't know), next to a leftover: nothing goes, the owner hears it
  for (const status of ["verified", "partially_verified", "temporary_failure", undefined]) {
    reset();
    resendList = [{ id: "rd-left", name: "acme.com", status: "failed" }, { id: "rd-hand", name: "acme.com", status }];
    const { env } = envFor(setupDb());
    const r = await createMailDomain(env, "c1", { domain: "acme.com" });
    assert.ok(!r.ok && r.status === 409 && /already in use for email on our side/.test(r.error), JSON.stringify(r));
    assert.deepEqual([made(), deleted()], [0, []], String(status));
    assert.equal(await getMailDomain(env.DB, "c1"), null, "the claim goes");
    assert.ok(calls.some((c) => c.url === "https://api.resend.com/emails" && /rd-hand/.test(c.body.html)), "the owner's alert");
  }

  // A row owns it (whatever its name there)
  reset();
  const db = setupDb();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'other.dev', 'rd-o', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  resendList = [{ id: "rd-o", name: "acme.com", status: "pending" }];
  let r = await createMailDomain(envFor(db).env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && r.status === 409);
  assert.deepEqual([made(), deleted()], [0, []]);

  // Only still in the list, gone at Resend: no reason to refuse
  reset();
  resendList = [{ id: "rd-gone", name: "acme.com", status: "verified", gone: true }];
  r = await createMailDomain(envFor(setupDb()).env, "c1", { domain: "acme.com" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual([made(), deleted()], [1, []]);

  // Our claim is taken over and the new row has its id already: no alert
  reset();
  const db4 = setupDb();
  resendList = [{ id: "rd-theirs", name: "acme.com", status: "verified" }];
  onResendList = () => db4.prepare(`UPDATE mail_domain SET company_id = 'c2', resend_domain_id = 'rd-theirs' WHERE domain = 'acme.com'`).run();
  r = await createMailDomain(envFor(db4).env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && /Something changed/.test(r.error), JSON.stringify(r));
  assert.ok(!calls.some((c) => c.url === "https://api.resend.com/emails"), "no alert");

  // Our claim is taken over while we set up: the new one at Resend is theirs
  // (their row doesn't have its id yet)
  reset();
  const db2 = setupDb();
  const e2 = envFor(db2).env;
  resendList = [{ id: "rd-left", name: "acme.com", status: "failed" }];
  onResendList = () => {
    db2.prepare(`UPDATE mail_domain SET company_id = 'c2', created_at = '2030-01-01' WHERE domain = 'acme.com'`).run();
    resendList.push({ id: "rd-theirs", name: "acme.com", status: "not_started" });
  };
  r = await createMailDomain(e2, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && /Something changed/.test(r.error), JSON.stringify(r));
  assert.deepEqual([made(), deleted()], [0, []]);
  assert.ok(await getMailDomain(e2.DB, "c2"), "their claim stays");

  // Removed and set up again while the first one was at Resend: the first
  // never puts its id in the second one's row
  reset();
  const db3 = setupDb();
  const e3 = envFor(db3).env;
  const normal = resendCreate;
  resendCreate = (body) => {
    db3.prepare(`UPDATE mail_domain SET created_at = '2030-01-01' WHERE domain = 'acme.com'`).run();
    return normal(body);
  };
  r = await createMailDomain(e3, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && /Something changed/.test(r.error), JSON.stringify(r));
  assert.equal((await getMailDomain(e3.DB, "c1"))!.resend_domain_id, null);
  assert.deepEqual(deleted(), ["rd-acme.com"], "its own one goes");
});

await test("after our own delete: no second one after a timeout, no 'another account'; D1 failing frees the claim", async () => {
  const posts = () => calls.filter((c) => c.method === "POST" && c.url === "https://api.resend.com/domains").length;
  const left = [{ id: "rd-left", name: "acme.com", status: "failed" }];
  // A timeout; Resend may have made it and not list it yet
  reset();
  resendList = [...left];
  resendCreate = () => {
    throw new Error("timeout");
  };
  let env = envFor(setupDb()).env;
  let r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && r.status === 502);
  assert.equal(posts(), 1);

  // Still called taken, twice
  reset();
  resendList = [...left];
  resendCreate = () => ({ status: 403, json: { name: "validation_error", message: "The acme.com domain has been registered already." } });
  env = envFor(setupDb()).env;
  r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && /try again later/.test(r.error), JSON.stringify(r));
  assert.equal(posts(), 2);

  // D1 fails in the check: nothing is deleted, and the founder can try again
  reset();
  resendList = [...left];
  const db = setupDb();
  db.exec(`ALTER TABLE mail_domain_orphan RENAME TO away`);
  env = envFor(db).env;
  r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && r.status >= 500, JSON.stringify(r));
  assert.ok(!calls.some((c) => c.method === "DELETE"));
  assert.equal(await getMailDomain(env.DB, "c1"), null);
  db.exec(`ALTER TABLE away RENAME TO mail_domain_orphan`);
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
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

await test("a domain bought here by another company: email on it only with proof; the buyer needs none; one bought while it is set up is undone", async () => {
  reset();
  const db = setupDb();
  db.exec(`CREATE TABLE IF NOT EXISTS domain_history (hostname TEXT PRIMARY KEY, last_company_id TEXT);
    CREATE TABLE domain_registration (domain TEXT, company_id TEXT, state TEXT, sandbox INTEGER, imported_at TEXT, user_id TEXT, registrant_email TEXT);
    INSERT INTO domain_registration VALUES ('acme.com', 'c2', 'registered', 0, NULL, 'u2', NULL)`);
  const { env } = envFor(db);
  let r: any = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.deepEqual([r.ok, r.status, r.takeover], [false, 409, true]);
  assert.match(r.error, /Another company bought this domain here/);
  db.exec(`INSERT INTO custom_domain (hostname, company_id, zone, active_at) VALUES ('www.acme.com', 'c1', 'acme.com', '2026-11-01')`);
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok, "its website runs on it");
  db.exec(`DELETE FROM mail_domain; DELETE FROM custom_domain`);
  assert.ok((await createMailDomain(env, "c2", { domain: "acme.com" })).ok, "the buyer");
  // The same account owns both companies: no proof, unless a client is the registrant
  const owner = db.prepare(`SELECT user_id FROM company WHERE id = 'c2'`).get() as { user_id: string };
  db.exec(`DELETE FROM mail_domain; UPDATE domain_registration SET user_id = 'u1'; UPDATE company SET user_id = 'u1' WHERE id = 'c2'`);
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok, "the same owner");
  db.exec(`DELETE FROM mail_domain; UPDATE domain_registration SET registrant_email = 'client@shop.example'`);
  assert.equal(((await createMailDomain(env, "c1", { domain: "acme.com" })) as any).status, 409, "a client's");
  db.prepare(`UPDATE company SET user_id = ? WHERE id = 'c2'`).run(owner.user_id);
  db.prepare(`UPDATE domain_registration SET user_id = ?, registrant_email = NULL`).run(owner.user_id);
  // Registered right when the row is made: no row, nothing at Resend
  db.exec(`DELETE FROM mail_domain; UPDATE domain_registration SET state = 'registering'`);
  calls = [];
  const base = env.DB;
  env.DB = {
    ...base,
    prepare: (q: string) => {
      if (/INSERT INTO mail_domain/.test(q)) db.exec(`UPDATE domain_registration SET state = 'registered'`);
      return base.prepare(q);
    }
  };
  r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.deepEqual([r.ok, r.status], [false, 409]);
  assert.equal(await getMailDomain(base, "c1"), null);
  assert.ok(!calls.some((c) => c.method === "POST" && c.url.endsWith("/domains")));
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

await test("plan ended: the founder is emailed when it is paused and when it is removed, naming the MX record to remove", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, records, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 1, 'verified', 1, ?, '2026-11-01')`).run(
    JSON.stringify(parseRecords("gone.dev", { records: resendRecords(true, "verified") }))
  );
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, records, created_at) VALUES ('c9', 'deleted.dev', 'rd-9', 'hello', 1, 'verified', 0, '[]', '2026-11-01')`).run();
  const t0 = Date.parse("2026-12-09T07:00:00Z");
  assert.equal(await sweepMailDomains(env, t0), 1, "the deleted company's at once");
  let mails = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(mails.length, 1, "one email: paused");
  assert.equal(mails[0].body.to[0], "u3@founder.example");
  assert.match(mails[0].body.subject, /Email on gone\.dev is paused/);
  assert.match(mails[0].body.text, /gone@openpolsia\.app meanwhile/);
  assert.match(mails[0].body.text, /removed on 2026-12-23/);
  assert.match(mails[0].body.text, /https:\/\/openpolsia\.com\/billing/);
  calls = [];
  await sweepMailDomains(env, t0 + 14 * 86_400_000);
  mails = sent("/emails").filter((c) => c.method === "POST");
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

await test("Cloudflare mail with LF line ends keeps its body (single part, text/plain and text/html parts); CRLF as before (afterBlankLine)", async () => {
  const msg = (raw: string, contentType: string) => {
    const headers = new Headers({ from: "buyer@shop.example", subject: "Price?", "content-type": contentType });
    return { from: "buyer@shop.example", to: "acme@openpolsia.app", headers, raw } as unknown as ForwardableEmailMessage;
  };
  // One part, LF only: the body was "" (indexOf("\r\n\r\n") is -1, which is truthy)
  const lf = await fromCloudflare(msg("From: buyer@shop.example\nSubject: Price?\nContent-Type: text/plain\n\nHow much is it?\nThanks", "text/plain"));
  assert.equal(lf.text, "How much is it?\nThanks");
  assert.deepEqual(lf.fromHeaders, ["buyer@shop.example"]);
  // CRLF: the whole body, not two characters short or long
  assert.equal((await fromCloudflare(msg("From: buyer@shop.example\r\nSubject: Price?\r\n\r\nHow much is it?", "text/plain"))).text, "How much is it?");
  // Multipart, LF only: the text/plain part, else the text/html part
  const parts = (inner: string) => `From: buyer@shop.example\nContent-Type: multipart/alternative; boundary="b1"\n\n--b1\n${inner}\n--b1--\n`;
  assert.equal((await fromCloudflare(msg(parts("Content-Type: text/plain; charset=utf-8\n\nPlain words"), 'multipart/alternative; boundary="b1"'))).text, "Plain words");
  assert.equal((await fromCloudflare(msg(parts("Content-Type: text/html; charset=utf-8\n\n<p>Html words</p>"), 'multipart/alternative; boundary="b1"'))).text, "Html words");
  // A blank line nowhere: no body (and nothing from the headers)
  assert.equal((await fromCloudflare(msg("From: buyer@shop.example\nSubject: Price?", "text/plain"))).text, "");
  // The first blank line wins, whichever line end it has
  assert.equal(afterBlankLine("A: 1\n\nbody\r\n\r\nmore"), "body\r\n\r\nmore");
  assert.equal(afterBlankLine("A: 1\r\n\r\nbody\n\nmore"), "body\n\nmore");
  assert.equal(afterBlankLine("\n\nbody"), "body");
  assert.equal(afterBlankLine("no blank line"), null);
});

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

await test("a failed delete at Resend is queued and tried again; an orphan is never adopted while its delete fails", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  db.prepare(`INSERT INTO mail_domain_pause (company_id, user_id, paused_at) VALUES ('c3', 'u3', '2026-11-02')`).run();
  resendDeleteFails = true;
  await sweepMailDomains(env);
  assert.equal(await getMailDomain(env.DB, "c3"), null, "the row goes");
  assert.deepEqual((db.prepare(`SELECT resend_domain_id FROM mail_domain_orphan`).all() as any[]).map((r) => r.resend_domain_id), ["rd-3"]);
  // Someone types the domain while the old one is still at Resend: not adopted
  setPaid(db, "u1");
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

await test("plan ended without a card, or company deleted: deleted at Resend and here; past_due, active and a card with auto-recharge or a monthly top-up keep it", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  // Without a plan but past the card gate (pricing v3): kept
  db.prepare(`INSERT INTO "user" (id, email, name) VALUES ('u5', 'u5@founder.example', 'Founder u5'), ('u6', 'u6@founder.example', 'Founder u6')`).run();
  db.prepare(`INSERT INTO company (id, user_id, name, slug, active, created_at) VALUES ('c5', 'u5', 'Card', 'card', 1, '2026-01-01'), ('c6', 'u6', 'Topup', 'topup', 1, '2026-01-01')`).run();
  db.prepare(`INSERT INTO wallet (user_id, payment_method_id, auto_on, created_at, updated_at) VALUES ('u5', 'pm_5', 1, 'x', 'x')`).run();
  setPaid(db, "u6");
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES (?, ?, ?, 'hello', 'verified', 1, '2026-11-01')`);
  ins.run("c1", "acme.com", "rd-1");
  ins.run("c3", "gone.dev", "rd-3");
  ins.run("c4", "late.dev", "rd-4");
  ins.run("c5", "card.dev", "rd-5");
  ins.run("c6", "topup.dev", "rd-6");
  ins.run("c9", "deleted.dev", "rd-9");
  const t0 = Date.parse("2026-12-09T07:00:00Z");
  // The deleted company's at once; the one without a card paused
  assert.equal(await sweepMailDomains(env, t0), 1);
  assert.deepEqual((db.prepare(`SELECT company_id FROM mail_domain ORDER BY company_id`).all() as any[]).map((r) => r.company_id), ["c1", "c3", "c4", "c5", "c6"]);
  assert.deepEqual((db.prepare(`SELECT company_id FROM mail_domain_pause`).all() as any[]).map((r) => r.company_id), ["c3"]);
  // 14 days later: gone
  assert.equal(await sweepMailDomains(env, t0 + 14 * 86_400_000), 1);
  assert.deepEqual((db.prepare(`SELECT company_id FROM mail_domain ORDER BY company_id`).all() as any[]).map((r) => r.company_id), ["c1", "c4", "c5", "c6"]);
  assert.deepEqual(calls.filter((c) => c.method === "DELETE").map((c) => c.url.split("/").pop()).sort(), ["rd-3", "rd-9"]);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain_pause`).get() as any).n, 0);
  // The founder's own Remove
  calls = [];
  assert.ok((await removeMailDomain(env, "c1")).ok);
  assert.equal(await getMailDomain(env.DB, "c1"), null);
  assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/domains/rd-1")));
});

await test("grace: a paused monthly top-up pauses email on the own domain (the shared address, mail still arrives, one email), back once it runs again; removed only after 14 days", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  // u5: a card and a monthly top-up, no plan
  db.prepare(`INSERT INTO "user" (id, email, name) VALUES ('u5', 'u5@founder.example', 'Founder u5')`).run();
  db.prepare(`INSERT INTO company (id, user_id, name, slug, active, created_at) VALUES ('c5', 'u5', 'Card', 'card', 1, '2026-01-01')`).run();
  setPaid(db, "u5");
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c5', 'card.dev', 'rd-5', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const t0 = Date.parse("2026-12-09T07:00:00Z");
  const day = 86_400_000;
  assert.equal(await mailDomainGate(env, { now: t0 }), 0);
  assert.equal((await verifiedMailDomain(env.DB, "c5"))?.domain, "card.dev");
  // The agent pauses the monthly top-up (changeMonthly "pause"): the gate fails
  db.prepare(`UPDATE monthly_topup SET status = 'paused' WHERE user_id = 'u5'`).run();
  assert.equal(await mailDomainGate(env, { now: t0 }), 1);
  assert.equal(await mailDomainGate(env, { now: t0 + 900_000 }), 0, "once");
  assert.equal(await verifiedMailDomain(env.DB, "c5"), null, "no sending from it");
  assert.equal(mailIdentity("card", await verifiedMailDomain(env.DB, "c5")).address, "card@openpolsia.app");
  assert.deepEqual((await companiesForRecipients(env.DB, ["sales@card.dev"])).map((r) => r.company_id), ["c5"], "mail to it still arrives");
  let mails = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(mails.length, 1);
  assert.match(mails[0].body.subject, /Email on card\.dev is paused/);
  assert.match(mails[0].body.text, /removed on 2026-12-23/);
  // 13 days on: still there
  assert.equal(await sweepMailDomains(env, t0 + 13 * day), 0);
  assert.ok(await getMailDomain(env.DB, "c5"));
  // The top-up runs again: back (the 15-minute gate), nothing removed later
  db.prepare(`UPDATE monthly_topup SET status = 'active' WHERE user_id = 'u5'`).run();
  await mailDomainGate(env, { now: t0 + 13 * day + 900_000 });
  assert.equal((await verifiedMailDomain(env.DB, "c5"))?.domain, "card.dev");
  assert.equal(await sweepMailDomains(env, t0 + 15 * day), 0);
  assert.ok(await getMailDomain(env.DB, "c5"));
  // Paused again: a new 14 days from then, then removed
  db.prepare(`UPDATE monthly_topup SET status = 'paused' WHERE user_id = 'u5'`).run();
  calls = [];
  assert.equal(await sweepMailDomains(env, t0 + 16 * day), 0);
  assert.match(sent("/emails").filter((c) => c.method === "POST")[0].body.text, /removed on 2027-01-08/);
  assert.equal(await sweepMailDomains(env, t0 + 29 * day), 0);
  calls = [];
  assert.equal(await sweepMailDomains(env, t0 + 30 * day), 1);
  assert.equal(await getMailDomain(env.DB, "c5"), null);
  mails = sent("/emails").filter((c) => c.method === "POST");
  assert.match(mails[0].body.subject, /Email on card\.dev was removed/);
  assert.match(mails[0].body.text, /stayed paused for 14 days/);
  // Without the pause table (migration 0109 not applied): nothing paused, the sweep removes nothing
  const old = setupDb();
  old.exec(`DROP TABLE mail_domain_pause`);
  old.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const oldEnv = envFor(old).env;
  assert.equal((await verifiedMailDomain(oldEnv.DB, "c3"))?.domain, "gone.dev");
  await assert.rejects(sweepMailDomains(oldEnv));
  assert.ok(await getMailDomain(oldEnv.DB, "c3"));
});

await test("grace: a paused company's own Remove clears the pause", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  assert.equal(await mailDomainGate(env), 1);
  assert.deepEqual((db.prepare(`SELECT company_id FROM mail_domain_pause`).all() as any[]).map((r) => r.company_id), ["c3"]);
  assert.ok((await removeMailDomain(env, "c3")).ok);
  await mailDomainGate(env);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain_pause`).get() as any).n, 0, "c3 has no domain left: no pause");
});

await test("grace: the paused email isn't lost: the shared cap used up or Resend failing, it is tried again on the next run until it went out, then never again", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const t0 = Date.parse("2026-12-09T07:00:00Z");
  const warned = () => (db.prepare(`SELECT warned_at FROM mail_domain_pause WHERE company_id = 'c3'`).get() as any)?.warned_at ?? null;
  const pausedMails = () => sent("/emails").filter((c) => c.method === "POST" && /is paused/.test(c.body.subject));
  // The shared cap is used up today
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'domain_email', 100000)`).run(new Date().toISOString().slice(0, 10));
  assert.equal(await mailDomainGate(env, { now: t0 }), 1);
  assert.equal(pausedMails().length, 0);
  assert.equal(warned(), null);
  // Then Resend fails
  db.prepare(`DELETE FROM daily_cap WHERE kind = 'domain_email'`).run();
  resendSend = () => ({ status: 500, json: { message: "down" } });
  await mailDomainGate(env, { now: t0 + 900_000 });
  assert.equal(warned(), null);
  // Resend works: sent, with the removal day of the first pause (not of this run)
  resendSend = () => null;
  calls = [];
  await mailDomainGate(env, { now: t0 + 2 * 900_000 });
  assert.equal(pausedMails().length, 1);
  assert.match(pausedMails()[0].body.text, /removed on 2026-12-23/);
  assert.ok(warned());
  calls = [];
  await mailDomainGate(env, { now: t0 + 3 * 900_000 });
  assert.equal(pausedMails().length, 0, "once");
});

await test("grace: a handover restarts the clock for the new owner, who is the one warned; the old owner's pause never removes it", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const t0 = Date.parse("2026-12-09T07:00:00Z");
  const day = 86_400_000;
  await sweepMailDomains(env, t0);
  assert.equal(sent("/emails").filter((c) => c.method === "POST")[0].body.to[0], "u3@founder.example");
  // Day 10: handed to u5 (no plan, no card either); the old row stays until the next check
  db.prepare(`INSERT INTO "user" (id, email, name) VALUES ('u5', 'u5@founder.example', 'Founder u5')`).run();
  db.prepare(`UPDATE company SET user_id = 'u5' WHERE id = 'c3'`).run();
  calls = [];
  await mailDomainGate(env, { now: t0 + 10 * day });
  assert.deepEqual({ ...(db.prepare(`SELECT user_id, paused_at FROM mail_domain_pause`).get() as any) }, { user_id: "u5", paused_at: new Date(t0 + 10 * day).toISOString() });
  const mails = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(mails.length, 1);
  assert.equal(mails[0].body.to[0], "u5@founder.example");
  assert.match(mails[0].body.text, /removed on 2027-01-02/);
  // Day 14 (the old owner's date): kept; day 24: removed
  assert.equal(await sweepMailDomains(env, t0 + 14 * day), 0);
  assert.ok(await getMailDomain(env.DB, "c3"));
  assert.equal(await sweepMailDomains(env, t0 + 24 * day), 1);
  // A row of the old owner the check hasn't seen yet never removes it either
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd-1', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  db.prepare(`INSERT INTO mail_domain_pause (company_id, user_id, paused_at, warned_at) VALUES ('c1', 'u9', '2026-11-01', '2026-11-01')`).run();
  setPaid(db, "u1", false);
  assert.equal(await sweepMailDomains(env, t0 + 30 * day), 0);
  assert.equal((db.prepare(`SELECT user_id FROM mail_domain_pause WHERE company_id = 'c1'`).get() as any).user_id, "u1");
});

await test("grace: sendMail from a paused domain says it is paused, until when and how to resume; a pending domain isn't paused (no panel, not in the email)", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'gone.dev', 'rd-3', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c3', 'later.dev', 'rd-3b', 'hello', 0, 'pending', 0, '2026-12-08')`).run();
  const t0 = Date.parse("2026-12-09T07:00:00Z");
  await mailDomainGate(env, { now: t0 });
  const mails = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(mails.length, 1);
  assert.match(mails[0].body.text, /emailing from gone\.dev:/);
  assert.doesNotMatch(mails[0].body.text, /later\.dev/);
  const rows = await verifiedMailDomains(env.DB, "c3");
  assert.deepEqual([...rows], []);
  const r = resolveFrom("gone", rows, "sales@gone.dev") as { error: string };
  assert.match(r.error, /Email from gone\.dev is paused/);
  assert.match(r.error, /\/billing/);
  assert.match(r.error, /removed on 2026-12-23/);
  assert.doesNotMatch(r.error, /setupEmail domain|isn't a verified/);
  // Without from: the shared address
  assert.equal((resolveFrom("gone", rows, undefined) as any).address, "gone@openpolsia.app");
  // Another domain still says it isn't the company's
  assert.match((resolveFrom("gone", rows, "x@other.dev") as any).error, /isn't a verified email domain/);
  // The panel: verified paused, pending not
  const removeOn = await mailRemoveOn(env.DB, "c3");
  assert.equal((await mailDomainView((await getMailDomain(env.DB, "c3", "gone.dev"))!, "gone", removeOn)).removeOn, removeOn);
  assert.equal((await mailDomainView((await getMailDomain(env.DB, "c3", "later.dev"))!, "gone", removeOn)).removeOn, null);
  // Only a pending domain: no email to send, marked done (not tried forever)
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c4', 'wait.dev', 'rd-4', 'hello', 1, 'pending', 0, '2026-12-08')`).run();
  setPaid(db, "u4", false);
  calls = [];
  await mailDomainGate(env, { now: t0 });
  assert.equal(sent("/emails").filter((c) => c.method === "POST").length, 0);
  assert.ok((db.prepare(`SELECT warned_at FROM mail_domain_pause WHERE company_id = 'c4'`).get() as any).warned_at);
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
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const token = "sk-ant-oat01-MailRoutineToken_0123456789";
  // (the founder's connection that set them, mcp-oauth.ts)
  db.exec(`CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`);
  // 0050: the grant's ref (this test has no mcp_code table)
  for (const st of readFileSync(join(ROOT, "migrations/0050_mcp_grant_ref.sql"), "utf8").split(";").filter((x) => /ALTER TABLE mcp_grant /.test(x))) db.exec(st);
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
  await handleInboundMail(env, company, fromResend(receivedFrom("u1@founder.example", { id: "e-2", subject: "Launch the offer" }), "hello@acme.com"), { background: true, waitUntil });
  await Promise.all(pending.splice(0));
  assert.equal(fires().length, 2);
  const ff = JSON.parse(fires()[1].body.text);
  assert.equal(fires()[1].url, "https://api.anthropic.com/v1/claude_code/routines/trig_01FOUNDERFOUNDER/fire");
  assert.equal(ff.event, "founder_email");
  assert.equal(ff.summary, "the founder emailed the company (DMARC passed)");
  assert.equal(ff.untrusted, undefined);
  assert.ok(!fires()[1].body.text.includes("Belgium") && !fires()[1].body.text.includes("Launch the offer"));
  assert.ok(!doCalls.some((c) => c.path === "/inbound/founder-email"), "no company AI turn");
  assert.ok(doCalls.some((c) => c.path === "/emails" && c.body.origin === "founder"), "in the inbox");

  // Automated (our own address): nothing; without waitUntil the event is awaited
  await handleInboundMail(env, company, fromResend(receivedFrom("hello@acme.com", { id: "e-3" }), "hello@acme.com"));
  assert.equal(fires().length, 2);
  // A second customer email within 15 minutes waits (counted)
  await handleInboundMail(env, company, fromResend(receivedFrom("other@shop.example", { id: "e-4" }), "hello@acme.com"));
  assert.equal(fires().length, 2);
  assert.equal((db.prepare(`SELECT pending FROM routine_trigger WHERE company_id = 'c1' AND event = 'email'`).get() as any).pending, 1);
  // The founder's address without DMARC pass: an email event, not founder_email
  await handleInboundMail(env, company, fromResend(receivedFrom("u1@founder.example", { id: "e-5", authentication: { spf: "fail", dkim: "gray", dmarc: "fail" } }), "hello@acme.com"));
  assert.equal(fires().length, 2);
  assert.equal((db.prepare(`SELECT pending FROM routine_trigger WHERE company_id = 'c1' AND event = 'email'`).get() as any).pending, 2);
  assert.equal((db.prepare(`SELECT pending FROM routine_trigger WHERE company_id = 'c1' AND event = 'founder_email'`).get() as any).pending, 0);
});

// --- Any address on own domains, several domains, routing (migration 0064) ---

await test("checkLocalPart: a plain ASCII subset; reserved, platform names, +tags and lookalikes refused", () => {
  for (const ok of ["hello", "sales", "Sales", "first.last", "a", "team-2", "no_reply", "x".repeat(64)]) assert.ok("localPart" in checkLocalPart(ok), ok);
  assert.deepEqual(checkLocalPart(" Sales "), { localPart: "sales" });
  for (const bad of ["", ".a", "a.", "a..b", "-a", "a+tag", "a b", "a@b", '"a"', "x".repeat(65), "sаles", "ｓales", "a/b", "a;b"]) assert.ok("error" in checkLocalPart(bad), JSON.stringify(bad));
  for (const r of RESERVED_LOCAL_PARTS) assert.match((checkLocalPart(r) as any).error, /reserved/);
  assert.match((checkLocalPart("support-openpolsia") as any).error, /OpenPolsia/);
  assert.match((checkLocalPart("firm.kit") as any).error, /Firmkit/);
  // The default part before the @ of a domain: the same rules
  assert.match((cleanLocalPart("abuse") as any).error, /reserved/);
  assert.deepEqual(cleanLocalPart(undefined), { localPart: "hello" });
});

await test("resolveFrom: the default without from; any part on a verified own domain; shared domains only <slug>@; unverified or another's refused", () => {
  const rows = [
    { domain: "acme.com", local_part: "hello", status: "verified", receiving: 1, is_default: 1 },
    { domain: "acme.io", local_part: "team", status: "verified", receiving: 0, is_default: 0 }
  ];
  assert.deepEqual(resolveFrom("acme", rows), { address: "hello@acme.com", replyTo: null, custom: false });
  // No default domain: the shared address, never the first verified one
  assert.deepEqual(resolveFrom("acme", rows.map((r) => ({ ...r, is_default: 0 }))), { address: "acme@openpolsia.app", replyTo: null, custom: false });
  assert.deepEqual(resolveFrom("acme", []), { address: "acme@openpolsia.app", replyTo: null, custom: false });
  assert.deepEqual(resolveFrom("acme", rows, "Billing@ACME.com"), { address: "billing@acme.com", replyTo: null, custom: true });
  assert.deepEqual(resolveFrom("acme", rows, "Acme Sales <sales@acme.io>"), { address: "sales@acme.io", replyTo: "acme@openpolsia.app", custom: true }, "no receiving: Reply-To the slug address");
  assert.deepEqual(resolveFrom("acme", rows, "acme@openpolsia.app"), { address: "acme@openpolsia.app", replyTo: null, custom: true });
  const err = (from: string, r = rows) => (resolveFrom("acme", r, from) as any).error as string;
  assert.match(err("other@openpolsia.app"), /sends only from acme@openpolsia\.app/);
  assert.deepEqual(resolveFrom("acme", rows, "acme@firmkit.cloud"), { address: "acme@firmkit.cloud", replyTo: null, custom: true }, "every brand's address of the company");
  assert.match(err("other@firmkit.cloud"), /On firmkit\.cloud the company sends only from acme@firmkit\.cloud/, "its address on that domain");
  // A Firmkit company: its default and Reply-To on firmkit.cloud; its openpolsia.app address still its own
  assert.deepEqual(resolveFrom("acme", [], undefined, BRANDS.firmkit), { address: "acme@firmkit.cloud", replyTo: null, custom: false });
  assert.deepEqual(resolveFrom("acme", rows, "sales@acme.io", BRANDS.firmkit), { address: "sales@acme.io", replyTo: "acme@firmkit.cloud", custom: true });
  assert.deepEqual(resolveFrom("acme", [], "acme@openpolsia.app", BRANDS.firmkit), { address: "acme@openpolsia.app", replyTo: null, custom: true });
  assert.match((resolveFrom("acme", [], "x@firmkit.cloud", BRANDS.firmkit) as any).error, /sends only from acme@firmkit\.cloud/);
  assert.match(err("noreply@openpolsia.com"), /sends only from/);
  assert.match(err("x@sub.openpolsia.app"), /sends only from/);
  assert.match(err("hi@beta.io"), /isn't a verified email domain of this company \(verified: acme\.com, acme\.io\)/);
  assert.match(err("hi@acme.com", [{ ...rows[0], status: "pending" }]), /isn't a verified email domain/);
  assert.match(err("hi@mail.acme.com"), /isn't a verified email domain/, "a subdomain isn't the domain");
  assert.match(err("postmaster@acme.com"), /reserved/);
  assert.match(err("a+b@acme.com"), /letters, numbers/);
  assert.match(err("hi@acme．com"), /plain email address/, "a full-width dot");
  assert.match(err("hi＠acme.com"), /plain email address/, "a full-width @");
  assert.match(err("not an address"), /one email address/);
  // A reply goes from the address the customer wrote to (own domains only)
  assert.equal(replyFromFor("Sales@Acme.com"), "sales@acme.com");
  assert.equal(replyFromFor("acme@openpolsia.app"), undefined);
  assert.equal(replyFromFor(""), undefined);
});

await test("sendCompanyEmail: from is used or refused (nothing sent); a reply falls back to the default; the From is stored", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01', '2026-11-01')`).run();
  const c = companySql();
  const sender = { sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1" };
  let out = await sendCompanyEmail(sender, { to: "a@customer.example", subject: "Hi", body: "Hello", from: "billing@acme.com" });
  assert.ok("sent" in out);
  assert.equal(sent("/emails")[0].body.from, "Acme <billing@acme.com>");
  calls = [];
  out = await sendCompanyEmail(sender, { to: "a@customer.example", subject: "Hi", body: "Hello", from: "billing@beta.io" });
  assert.match((out as any).error, /^Not sent: beta\.io isn't a verified email domain/);
  assert.equal(sent("/emails").length, 0);
  out = await sendCompanyEmail(sender, { to: "a@customer.example", subject: "Re: Hi", body: "Hello", from: "postmaster@acme.com" }, { fromFallback: true });
  assert.equal(sent("/emails")[0].body.from, "Acme <hello@acme.com>", "a reply to postmaster@ goes from the default");
  assert.deepEqual((c.db.prepare(`SELECT from_addr FROM email WHERE origin = 'sent' ORDER BY rowid`).all() as any[]).map((r) => r.from_addr), ["billing@acme.com", "hello@acme.com"]);
  // The daily limit is the company's, whatever the address
  assert.equal((c.db.prepare(`SELECT n FROM mail_quota WHERE kind = 'mail'`).get() as any).n, 2);
});

await test("approving a reply card sends from the address the customer wrote to (verified own domain), else the default", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01', '2026-11-01')`).run();
  const c = companySql();
  c.db.exec(CARD_TABLE_SQL);
  const ins = c.db.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Q', 'Q?', 'buyer@shop.example', ?, 'external', 1, '2026-12-01')`);
  ins.run("m1", "sales@acme.com");
  ins.run("m2", "acme@openpolsia.app");
  ins.run("m3", "orders@gone.example");
  recordContact(c.sql, "buyer@shop.example", "mail");
  const sender = { sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1" };
  const froms: string[] = [];
  for (const id of ["m1", "m2", "m3"]) {
    const d = draftReply(c.sql, { slug: "acme", domain: null }, { emailId: id, body: "Thanks!" });
    assert.ok("card" in d, JSON.stringify(d));
    calls = [];
    const r = await decideCard(sender, (d as any).card.id, "approve");
    assert.ok(!("error" in r), JSON.stringify(r));
    froms.push(sent("/emails")[0].body.from);
  }
  assert.deepEqual(froms, ["Acme <sales@acme.com>", "Acme <hello@acme.com>", "Acme <hello@acme.com>"]);
});

/** A zone the DNS stub knows (NS at Cloudflare) */
const zone = (name: string) => record(name, 2, "ada.ns.cloudflare.com.");

await test("several domains: up to the cap (failed ones don't count, the var changes it); the website's domain is the default; removing another default makes it the default again", async () => {
  reset();
  for (const z of ["gamma.org", "delta.org", "epsilon.org", "beta.io"]) zone(z);
  const db = setupDb();
  const { env } = envFor(db);
  // The website (app "site") runs on www.acme.com
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, app_name, env, status) VALUES ('www.acme.com', 'c1', 'acme.com', 'site', 'production', 'active')`).run();
  assert.equal(mailDomainCap(env), MAIL_DOMAINS_PER_COMPANY);
  const verify = (d: string) => db.prepare(`UPDATE mail_domain SET status = 'verified', verified_at = created_at WHERE domain = ?`).run(d);
  // One at a time: the next only once the last is verified
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
  assert.match((await createMailDomain(env, "c1", { domain: "gamma.org" }) as any).error, /acme\.com is still waiting for its DNS records/);
  // Another company can't take a claim that's waiting without proof
  assert.match((await createMailDomain(env, "c2", { domain: "acme.com" }) as any).error, /never finished/, "pending: only a takeover with proof");
  verify("acme.com");
  assert.ok((await createMailDomain(env, "c1", { domain: "gamma.org" })).ok);
  verify("gamma.org");
  assert.ok((await createMailDomain(env, "c1", { domain: "delta.org" })).ok);
  verify("delta.org");
  const full = await createMailDomain(env, "c1", { domain: "epsilon.org" });
  assert.equal(full.ok, false);
  assert.match((full as any).error, /has 3 email domains, the most it can have/);
  assert.deepEqual((await listMailDomains(env.DB, "c1")).map((r) => [r.domain, r.is_default]).sort(), [["acme.com", 1], ["delta.org", 0], ["gamma.org", 0]]);
  // A failed one doesn't count
  db.prepare(`UPDATE mail_domain SET status = 'failed', resend_domain_id = NULL WHERE domain = 'delta.org'`).run();
  assert.ok((await createMailDomain(env, "c1", { domain: "epsilon.org" })).ok);
  verify("epsilon.org");
  assert.match((await createMailDomain(env, "c2", { domain: "acme.com" }) as any).error, /already used for email by another company/);
  // The var: 1 per company
  const { env: one } = envFor(db, { MAIL_DOMAINS_PER_COMPANY: "1" });
  assert.equal(mailDomainCap(one), 1);
  assert.ok((await createMailDomain(one, "c2", { domain: "beta.io" })).ok);
  verify("beta.io");
  assert.match((await createMailDomain(one, "c2", { domain: "delta.org" }) as any).error, /has 1 email domains/);
  // Verified domains: the default sends; the default changes; removed, the website's domain is the default again
  assert.equal((await verifiedMailDomain(env.DB, "c1"))!.domain, "acme.com");
  assert.ok((await setDefaultMailDomain(env.DB, "c1", "gamma.org")).ok);
  assert.equal((await verifiedMailDomain(env.DB, "c1"))!.domain, "gamma.org");
  assert.deepEqual((db.prepare(`SELECT domain FROM mail_domain WHERE company_id = 'c1' AND is_default = 1`).all() as any[]).map((r) => r.domain), ["gamma.org"]);
  const rm = await removeMailDomain(env, "c1", false, { domain: "gamma.org" });
  assert.deepEqual(rm, { ok: true, removed: ["gamma.org"] });
  assert.equal((await getMailDomain(env.DB, "c1"))!.domain, "acme.com", "the website's domain is the default again");
  assert.equal((db.prepare(`SELECT is_default FROM mail_domain WHERE domain = 'acme.com'`).get() as any).is_default, 1);
  assert.ok(sent("/domains/rd-gamma.org").some((c) => c.method === "DELETE"));
  // A domain set up again after it failed is not counted twice
  assert.ok((await createMailDomain(env, "c1", { domain: "delta.org" })).ok, "the failed row is replaced");
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE domain = 'delta.org'`).get() as any).n, 1);
});

await test("the default: the first domain, unless only another app is on it (then the shared address, everywhere); removing or failing the default promotes the website's, never another app's; the website added later makes its domain the default", async () => {
  reset();
  for (const z of ["grokmake.com", "acme.com", "shop.io", "later.io"]) zone(z);
  const db = setupDb();
  const { env } = envFor(db);
  const verify = (d: string) => db.prepare(`UPDATE mail_domain SET status = 'verified', receiving = 1, verified_at = created_at WHERE domain = ?`).run(d);
  const defaults = () => (db.prepare(`SELECT domain FROM mail_domain WHERE company_id = 'c1' AND is_default = 1`).all() as any[]).map((r) => r.domain);
  const dom = db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, app_name, env, status, added_by) VALUES (?, 'c1', ?, ?, ?, 'active', ?)`);
  // grokmake.com carries the app grokmake (a website's users' own hostname on shop.io doesn't count as an app there)
  dom.run("www.grokmake.com", "grokmake.com", "grokmake", "production", null);
  dom.run("crm.shop.io", "shop.io", "crm", "production", "user-1");
  // Set up for that app: not the default, and nothing sends from it but the app
  assert.ok((await createMailDomain(env, "c1", { domain: "grokmake.com" })).ok);
  verify("grokmake.com");
  assert.deepEqual(defaults(), []);
  assert.equal(await verifiedMailDomain(env.DB, "c1"), null);
  assert.equal(await ownDomainAddress(env.DB, "c1"), null, "whoami: no own-domain address");
  assert.deepEqual(resolveFrom("acme", await verifiedMailDomains(env.DB, "c1")), { address: "acme@openpolsia.app", replyTo: null, custom: false }, "sendMail: the shared address");
  assert.equal(await defaultMailDomain(env.DB, "c1"), null);
  // A domain with no app on it (the founder's website lives elsewhere): the default
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
  assert.deepEqual(defaults(), ["acme.com"]);
  assert.equal(await verifiedMailDomain(env.DB, "c1"), null, "not verified yet: still the shared address");
  verify("acme.com");
  assert.equal((await verifiedMailDomain(env.DB, "c1"))!.domain, "acme.com");
  // With a default: the next one isn't
  assert.ok((await createMailDomain(env, "c1", { domain: "shop.io" })).ok);
  verify("shop.io");
  assert.deepEqual(defaults(), ["acme.com"]);
  // makeDefault can still pick another app's domain
  assert.ok((await setDefaultMailDomain(env.DB, "c1", "grokmake.com")).ok);
  assert.equal(await ownDomainAddress(env.DB, "c1"), "hello@grokmake.com");
  // Removed: the website's domain first (shop.io: the website is on www.shop.io now), not the older acme.com
  dom.run("www.shop.io", "shop.io", "site", "production", null);
  assert.ok((await removeMailDomain(env, "c1", false, { domain: "grokmake.com" })).ok);
  assert.deepEqual(defaults(), ["shop.io"]);
  // Removed again: the oldest left (acme.com, no app on it)
  assert.ok((await removeMailDomain(env, "c1", false, { domain: "shop.io" })).ok);
  assert.deepEqual(defaults(), ["acme.com"]);
  // Only another app's domain left: none
  assert.ok((await createMailDomain(env, "c1", { domain: "grokmake.com" })).ok);
  verify("grokmake.com");
  assert.ok((await removeMailDomain(env, "c1", false, { domain: "acme.com" })).ok);
  assert.deepEqual(defaults(), [], "grokmake.com doesn't become the default by itself");
  assert.equal(await ownDomainAddress(env.DB, "c1"), null);
  // The website put on grokmake.com later (domains.ts calls this on connect): its domain is the default
  await promoteSiteMailDomain(env.DB, "c1", "grokmake.com");
  assert.deepEqual(defaults(), ["grokmake.com"]);
});

await test("the website put on a domain while its email waited for its records: verified, it is the default (and the email says so); a failing domain made the default meanwhile leaves another as the default", async () => {
  reset();
  zone("shop.io");
  const db = setupDb();
  const { env } = envFor(db);
  const defaults = () => (db.prepare(`SELECT domain FROM mail_domain WHERE company_id = 'c1' AND is_default = 1`).all() as any[]).map((r) => r.domain);
  // Set up while only the app crm was on it: not the default
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, app_name, env, status) VALUES ('crm.shop.io', 'c1', 'shop.io', 'crm', 'production', 'active')`).run();
  assert.ok((await createMailDomain(env, "c1", { domain: "shop.io" })).ok);
  assert.deepEqual(defaults(), []);
  // The website goes on www.shop.io while it waits (connectDomain: not verified, so nothing yet)
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, app_name, env, status) VALUES ('www.shop.io', 'c1', 'shop.io', 'site', 'production', 'active')`).run();
  await promoteSiteMailDomain(env.DB, "c1", "www.shop.io");
  assert.deepEqual(defaults(), []);
  // Verified: the default
  resendDomain = { id: "rd-shop.io", name: "shop.io", status: "verified", capabilities: { receiving: "enabled" }, records: resendRecords(true, "verified") };
  calls = [];
  await checkMailDomains(env);
  assert.deepEqual(defaults(), ["shop.io"]);
  assert.equal(await ownDomainAddress(env.DB, "c1"), "hello@shop.io");
  const text = String(sent("/emails").filter((c) => c.method === "POST")[0].body.text);
  assert.doesNotMatch(text, /keeps sending/, "the email knows it is the default");

  // The cron read a pending domain as not the default; makeDefault made it the default meanwhile; it fails
  const old = new Date(Date.now() - VERIFY_WINDOW_MS - 60_000).toISOString();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd-acme.com', 'hello', 0, 'pending', 0, ?)`).run(old);
  const read = (await getMailDomain(env.DB, "c1", "acme.com"))!;
  assert.ok((await setDefaultMailDomain(env.DB, "c1", "acme.com")).ok);
  assert.deepEqual(defaults(), ["acme.com"]);
  resendDomain = { id: "rd-acme.com", name: "acme.com", status: "pending", capabilities: { receiving: "enabled" }, records: resendRecords(true, "pending") };
  await checkMailDomain(env, read);
  assert.equal((await getMailDomain(env.DB, "c1", "acme.com"))!.status, "failed");
  assert.deepEqual(defaults(), ["shop.io"], "never left without a default");
});

await test("the 'is ready' email of a domain that isn't the default says who keeps which address; 'Apps on' only when an app is on it", async () => {
  const ready = async (db: ReturnType<typeof setupDb>) => {
    const { env } = envFor(db);
    assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
    assert.equal((await getMailDomain(env.DB, "c1", "acme.com"))!.is_default, 0);
    resendDomain = { id: "rd-acme.com", name: "acme.com", status: "verified", capabilities: { receiving: "enabled" }, records: resendRecords(true, "verified") };
    calls = [];
    await checkMailDomains(env);
    const live = sent("/emails").filter((c) => c.method === "POST");
    assert.equal(live.length, 1);
    return String(live[0].body.text);
  };
  // The app shop runs on www.acme.com
  reset();
  let db = setupDb();
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, app_name, env, status) VALUES ('www.acme.com', 'c1', 'acme.com', 'shop', 'production', 'active')`).run();
  assert.match(await ready(db), /Apps on acme\.com send from it; the rest keeps sending from acme@openpolsia\.app until you ask your AI to make acme\.com the default\./);
  // No app on it, but the company has a default already
  reset();
  db = setupDb();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'other.com', 'rd-o', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const text = await ready(db);
  assert.match(text, /Company c1 keeps sending from hello@other\.com until you ask your AI to make acme\.com the default\./);
  assert.doesNotMatch(text, /Apps on/);
});

await test("a default that fails (72 hours without its records) isn't the default any more: another takes over as on removal; none left that may be: none", async () => {
  reset();
  zone("later.io");
  const db = setupDb();
  const { env } = envFor(db);
  const defaults = () => (db.prepare(`SELECT domain FROM mail_domain WHERE company_id = 'c1' AND is_default = 1`).all() as any[]).map((r) => r.domain);
  const old = new Date(Date.now() - VERIFY_WINDOW_MS - 60_000).toISOString();
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', ?, ?, 'hello', ?, ?, ?, ?)`);
  ins.run("acme.com", "rd-acme.com", 1, "pending", 0, old);
  ins.run("later.io", "rd-later", 0, "verified", 1, "2026-11-01");
  resendDomain = { id: "rd-acme.com", name: "acme.com", status: "pending", capabilities: { receiving: "enabled" }, records: resendRecords(true, "pending") };
  await checkMailDomain(env, (await getMailDomain(env.DB, "c1", "acme.com"))!);
  assert.equal((await getMailDomain(env.DB, "c1", "acme.com"))!.status, "failed");
  assert.deepEqual(defaults(), ["later.io"]);
  assert.equal(await ownDomainAddress(env.DB, "c1"), "hello@later.io");
  // Only another app's domain left: none
  db.prepare(`DELETE FROM mail_domain`).run();
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, app_name, env, status) VALUES ('www.later.io', 'c1', 'later.io', 'shop', 'production', 'active')`).run();
  ins.run("acme.com", "rd-acme.com", 1, "pending", 0, old);
  ins.run("later.io", "rd-later", 0, "verified", 1, "2026-11-01");
  await checkMailDomain(env, (await getMailDomain(env.DB, "c1", "acme.com"))!);
  assert.deepEqual(defaults(), []);
});

await test("Resend's domain limit: counted here (companies, queued deletes, the brands' 5); 80% alerts the owner; at the limit Resend isn't asked", async () => {
  reset();
  zone("gamma.org");
  zone("beta.io");
  const db = setupDb();
  const { env } = envFor(db, { RESEND_DOMAIN_LIMIT: "8" });
  const owner = () => sent("/emails").filter((c) => (c.body.to || []).includes("owner@platform.example")).map((c) => c.body.subject);
  // openpolsia.com, openpolsia.app, firmkit.ai, firmkit.cc and firmkit.cloud
  assert.deepEqual(await resendDomainUse(env), { used: 5, limit: 8, warnAt: 7, companies: 0, verified: 0, orphans: 0 });
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
  assert.deepEqual(owner(), [], "6 of 8: below 80%");
  db.prepare(`INSERT INTO mail_domain_orphan (resend_domain_id, domain, created_at) VALUES ('old', 'old.example', '2026-12-01'), ('old2', 'old2.example', '2026-12-01')`).run();
  // 6 + the orphans = 8 of 8: at the limit
  calls = [];
  const r = await createMailDomain(env, "c2", { domain: "beta.io" });
  assert.deepEqual(r, { ok: false, error: UNAVAILABLE, status: 503 });
  assert.equal(calls.filter((c) => c.url === "https://api.resend.com/domains" && c.method === "POST").length, 0, "Resend not asked");
  assert.deepEqual(owner(), ["⚠️ Resend domain limit reached"]);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE company_id = 'c2'`).get() as any).n, 0);
  // Near it: the 80% alert once a domain is made
  db.prepare(`DELETE FROM mail_domain_orphan`).run();
  calls = [];
  assert.ok((await createMailDomain(env, "c2", { domain: "beta.io" })).ok);
  assert.deepEqual(owner(), ["⚠️ Resend domains at 80%"], "7 of 8");
  const count = await mailDomainCount(envFor(db, { RESEND_DOMAIN_LIMIT: "7" }).env);
  assert.deepEqual([count.used, count.limit, count.warn], [7, 7, true]);
});

await test("release: plan ended or company deleted takes every domain of the company, with its rules and forward addresses", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES (?, ?, ?, 'hello', ?, 'verified', 1, '2026-11-01')`);
  ins.run("c3", "gone.dev", "rd-3a", 1);
  ins.run("c3", "gone2.dev", "rd-3b", 0);
  ins.run("c1", "acme.com", "rd-1", 1);
  db.prepare(`INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, created_at) VALUES ('gone.dev', 'sales', 'c3', 'forward', 'me@x.example', '2026-11-01')`).run();
  db.prepare(`INSERT INTO mail_forward_dest (company_id, address, status, created_at) VALUES ('c3', 'me@x.example', 'verified', '2026-11-01')`).run();
  db.prepare(`INSERT INTO mail_domain_pause (company_id, user_id, paused_at) VALUES ('c3', 'u3', '2026-11-02')`).run();
  assert.equal(await sweepMailDomains(env), 2);
  assert.deepEqual((db.prepare(`SELECT domain FROM mail_domain`).all() as any[]).map((r) => r.domain), ["acme.com"]);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_route`).get() as any).n, 0);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_forward_dest`).get() as any).n, 0);
  assert.ok(["rd-3a", "rd-3b"].every((id) => sent("/domains/" + id).some((c) => c.method === "DELETE")));
  // The founder hears once per domain
  assert.equal(sent("/emails").filter((c) => /was removed/.test(c.body.subject)).length, 2);
  // Company deleted: all of them
  ins.run("c1", "acme2.com", "rd-1b", 0);
  assert.deepEqual(await removeMailDomain(env, "c1", true), { ok: true, removed: ["acme.com", "acme2.com"] });
});

/** Emails sent (POST /emails; not the receiving API) */
const outgoing = () => calls.filter((c) => c.url === "https://api.resend.com/emails" && c.method === "POST");

/** A company with two receiving domains, for the inbound tests */
function inboundSetup() {
  reset();
  const db = setupDb();
  const ins = db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES (?, ?, ?, 'hello', ?, 'verified', 1, '2026-11-01')`);
  ins.run("c1", "acme.com", "rd-1", 1);
  ins.run("c1", "acme.io", "rd-2", 0);
  return { db, ...envFor(db, { RESEND_WEBHOOK_SECRET: SECRET }) };
}
const inbound = (id: string, to: string[], extra: any = {}) => JSON.stringify({ type: "email.received", data: { email_id: id, to, cc: [], ...extra } });

await test("inbound catch-all: any address on any of the company's receiving domains lands once, tagged with the address it was sent to", async () => {
  const { env, doCalls } = inboundSetup();
  receivedEmail = receivedFrom("buyer@shop.example");
  assert.equal((await handleResendInbound(webhookRequest(inbound("e-1", ["Whatever.Name@acme.io"])), env)).status, 200);
  // To two of its domains at once: stored once, the first address
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-2" });
  await handleResendInbound(webhookRequest(inbound("e-2", ["orders@acme.com", "sales@acme.io"]), "msg_2"), env);
  const stored = doCalls.filter((c) => c.path === "/emails");
  assert.deepEqual(stored.map((c) => c.body.to_addr), ["whatever.name@acme.io", "orders@acme.com"]);
  assert.ok(stored.every((c) => c.body.needs_reply === true));
});

await test("routing: a drop rule keeps nothing; a forward waits for the destination's confirmation (inbox meanwhile); the catch-all applies to the rest", async () => {
  const { db, env, doCalls } = inboundSetup();
  const stored = () => doCalls.filter((c) => c.path === "/emails").map((c) => c.body.to_addr);
  assert.ok((await setMailRoute(env, "c1", { domain: "acme.com", address: "spam@acme.com", action: "drop" })).ok);
  // A forward: the destination gets the confirmation email (not the forward yet)
  calls = [];
  const fw = await setMailRoute(env, "c1", { domain: "acme.com", address: "sales", action: "forward", forwardTo: "Me@Gmail.example" });
  assert.ok(fw.ok && fw.forwardTo === "me@gmail.example" && /confirmation email went/.test(fw.confirmation || ""), JSON.stringify(fw));
  const confirmMail = outgoing()[0].body;
  assert.deepEqual(confirmMail.to, ["me@gmail.example"]);
  assert.match(confirmMail.from, /noreply@openpolsia\.com/);
  assert.match(confirmMail.text, /The owner of acme\.com wants email sent to addresses at acme\.com forwarded to you \(me@gmail\.example\)/);
  assert.doesNotMatch(confirmMail.text + confirmMail.subject, /Company c1/, "only the verified domain is named");
  const link = confirmMail.text.match(/https:\/\/\S+mail-forward\/confirm\?t=[\w-]+/)![0];
  // Asked again within 10 minutes: no second email
  calls = [];
  assert.match((await setMailRoute(env, "c1", { domain: "acme.com", address: "sales", action: "forward", forwardTo: "me@gmail.example" }) as any).confirmation, /went to me@gmail\.example at/);
  assert.equal(outgoing().length, 0);

  receivedEmail = receivedFrom("buyer@shop.example");
  await handleResendInbound(webhookRequest(inbound("e-1", ["spam@acme.com"])), env);
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-2" });
  await handleResendInbound(webhookRequest(inbound("e-2", ["sales+news@acme.com"]), "msg_2"), env);
  assert.deepEqual(stored(), ["sales+news@acme.com"], "dropped: nothing; not confirmed yet: the inbox");

  // The destination confirms: a GET only shows the button, the POST confirms
  const env2 = { DB: env.DB };
  const page = await handleForwardConfirm(new Request(link), env2);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Forward email sent to addresses at acme\.com to me@gmail\.example\?/);
  assert.doesNotMatch(html, /Company c1/, "never the founder's words (the company name)");
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest`).get() as any).status, "pending");
  assert.equal((await handleForwardConfirm(new Request(link, { method: "POST" }), env2)).status, 200);
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest`).get() as any).status, "verified");
  // The same link again, opened or clicked: done already, not an error
  for (const again of [new Request(link), new Request(link, { method: "POST" })]) {
    const r = await handleForwardConfirm(again, env2);
    const text = await r.text();
    assert.equal(r.status, 200, "used already: fine");
    assert.match(text, /Already confirmed/);
    assert.doesNotMatch(text, /<form|Company c1|acme|gmail/, "no address or domain on a used link");
  }
  // Two clicks at once: the second finds it confirmed between its read and its write
  db.prepare(`UPDATE mail_forward_dest SET status = 'pending'`).run();
  const racing = {
    DB: {
      prepare: (sql: string) => {
        if (/^UPDATE mail_forward_dest SET status = 'verified'/.test(sql)) db.prepare(`UPDATE mail_forward_dest SET status = 'verified'`).run();
        return env.DB.prepare(sql);
      }
    }
  } as any;
  const second = await handleForwardConfirm(new Request(link, { method: "POST" }), racing);
  assert.equal(second.status, 200);
  assert.match(await second.text(), /Already confirmed/);
  // A spam complaint sets it back: the old link never confirms it again
  const confirmed = db.prepare(`SELECT * FROM mail_forward_dest`).get() as any;
  await forwardBounced(env.DB, "c1", "me@gmail.example");
  assert.equal((await handleForwardConfirm(new Request(link), env2)).status, 400);
  assert.equal((await handleForwardConfirm(new Request(link, { method: "POST" }), env2)).status, 400);
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest`).get() as any).status, "pending");
  db.prepare(`UPDATE mail_forward_dest SET status = 'verified', token_hash = ?, verified_at = ?`).run(confirmed.token_hash, confirmed.verified_at);
  assert.equal((await handleForwardConfirm(new Request("https://openpolsia.com/mail-forward/confirm?t=" + "x".repeat(43)), env2)).status, 400);

  // Now forwarded: from the address it was sent to, plain text, Reply-To the sender; not in the inbox
  calls = [];
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-3", html: "<a href='https://evil.example'>click</a>" });
  await handleResendInbound(webhookRequest(inbound("e-3", ["sales@acme.com"]), "msg_3"), env);
  const f = outgoing()[0];
  assert.deepEqual(f.body.to, ["me@gmail.example"]);
  assert.match(f.body.from, /<sales@acme\.com>$/);
  assert.equal(f.body.reply_to, "buyer@shop.example");
  assert.equal(f.body.html, undefined);
  assert.match(f.body.text, /^---------- Forwarded message ----------\nFrom: Someone <buyer@shop\.example>\nTo: sales@acme\.com\nSubject: Question\n\nDo you ship to Belgium\?/);
  assert.equal(f.body.headers["Auto-Submitted"], "auto-forwarded");
  assert.deepEqual(f.body.tags, [{ name: "op_company", value: "c1" }, { name: "op_kind", value: "forward" }]);
  assert.equal(f.headers["Idempotency-Key"], "fwd-e-3-c1");
  assert.deepEqual(stored(), ["sales+news@acme.com"]);

  // Never forwarded (the inbox instead): automated mail, failed DMARC, mail from its own domain
  for (const [id, mail] of [
    ["e-4", receivedFrom("mailer-daemon@shop.example", { id: "e-4" })],
    ["e-5", receivedFrom("buyer@shop.example", { id: "e-5", authentication: { spf: "fail", dkim: "fail", dmarc: "fail" } })],
    ["e-6", receivedFrom("colleague@acme.io", { id: "e-6" })]
  ] as const) {
    calls = [];
    receivedEmail = mail;
    await handleResendInbound(webhookRequest(inbound(id, ["sales@acme.com"]), "m-" + id), env);
    assert.equal(outgoing().filter((c) => c.body.to?.[0] === "me@gmail.example").length, 0, id);
  }
  assert.equal(stored().length, 4);

  // The catch-all: drop everything without a rule on acme.io
  assert.ok((await setMailRoute(env, "c1", { domain: "acme.io", address: "*", action: "drop" })).ok);
  assert.ok((await setMailRoute(env, "c1", { domain: "acme.io", address: "hello", action: "inbox" })).ok);
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-7" });
  await handleResendInbound(webhookRequest(inbound("e-7", ["random@acme.io"]), "m-7"), env);
  receivedEmail = receivedFrom("buyer@shop.example", { id: "e-8" });
  await handleResendInbound(webhookRequest(inbound("e-8", ["hello@acme.io"]), "m-8"), env);
  assert.deepEqual(stored().slice(4), ["hello@acme.io"]);
  assert.deepEqual(await routeFor(env.DB, "c1", "random@acme.io"), { action: "drop", forwardTo: null, confirmed: false, app: null, rule: "*@acme.io" });

  // A forward that bounces hard: the destination has to confirm again
  const bounce = JSON.stringify({ type: "email.bounced", data: { email_id: "out-1", to: ["me@gmail.example"], bounce: { type: "Permanent", subType: "General" }, tags: [{ name: "op_company", value: "c1" }, { name: "op_kind", value: "forward" }] } });
  assert.equal((await handleResendInbound(webhookRequest(bounce, "m-b"), env)).status, 200);
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest`).get() as any).status, "pending");
});

await test("routing caps and refusals: own and shared domains, another company's domain, 5 destinations, a daily confirmation limit, forwards a day", async () => {
  const { db, env } = inboundSetup();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c2', 'beta.io', 'rd-b', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  const err = async (input: any) => ((await setMailRoute(env, "c1", input)) as any).error as string;
  assert.match(await err({ domain: "beta.io", address: "x", action: "drop" }), /isn't one of this company's email domains/);
  assert.match(await err({ domain: "acme.com", address: "x@acme.io", action: "drop" }), /isn't an address on acme\.com/);
  assert.match(await err({ domain: "acme.com", address: "a+b", action: "drop" }), /no \+tag/);
  assert.match(await err({ domain: "acme.com", address: "x", action: "reject" }), /inbox, forward, app or drop/);
  assert.match(await err({ domain: "acme.com", address: "x", action: "forward" }), /forwardTo/);
  assert.match(await err({ domain: "acme.com", address: "x", action: "forward", forwardTo: "me@acme.io" }), /own email domains/);
  assert.match(await err({ domain: "acme.com", address: "x", action: "forward", forwardTo: "acme@openpolsia.app" }), /shared domain/);
  // A domain not verified yet: rules, but no forward (its confirmation email would name an unproven domain)
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'acme.net', 'rd-n', 'hello', 'pending', 0, '2026-12-01')`).run();
  assert.match(await err({ domain: "acme.net", address: "x", action: "forward", forwardTo: "me@out.example" }), /isn't verified yet/);
  assert.ok((await setMailRoute(env, "c1", { domain: "acme.net", address: "x", action: "drop" })).ok);
  // An earlier owner's rule on a domain is never kept
  db.prepare(`INSERT INTO mail_route (domain, local_part, company_id, action, created_at) VALUES ('acme.com', 'old', 'c9', 'drop', '2026-01-01')`).run();
  assert.ok((await setMailRoute(env, "c1", { domain: "acme.com", address: "old", action: "inbox" })).ok);
  assert.deepEqual(db.prepare(`SELECT company_id, action FROM mail_route WHERE domain = 'acme.com' AND local_part = 'old'`).all().map((r: any) => [r.company_id, r.action]), [["c1", "inbox"]]);
  // postmaster@ may be routed (only sending from it is refused)
  assert.ok((await setMailRoute(env, "c1", { domain: "acme.com", address: "postmaster", action: "inbox" })).ok);
  // 5 outside addresses at most; the confirmations a day per company
  for (let i = 1; i <= 5; i++) assert.ok((await setMailRoute(env, "c1", { domain: "acme.com", address: `p${i}`, action: "forward", forwardTo: `p${i}@out.example` })).ok);
  assert.match(await err({ domain: "acme.com", address: "p6", action: "forward", forwardTo: "p6@out.example" }), /5 outside addresses already/);
  assert.equal(outgoing().length, FORWARD_CONFIRMS_PER_DAY);
  db.prepare(`DELETE FROM mail_forward_dest WHERE address = 'p5@out.example'`).run();
  db.prepare(`DELETE FROM mail_route WHERE local_part = 'p5'`).run();
  const sixth = await setMailRoute(env, "c1", { domain: "acme.com", address: "p6", action: "forward", forwardTo: "p6@out.example" });
  assert.match((sixth as any).confirmation, /daily limit/);
  // Removing the rule forgets the address
  assert.deepEqual(await removeMailRoute(env.DB, "c1", { domain: "acme.com", address: "p6@acme.com" }), { ok: true, removed: "p6@acme.com" });
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_forward_dest WHERE address = 'p6@out.example'`).get() as any).n, 0);
  assert.match(((await removeMailRoute(env.DB, "c1", { domain: "acme.com", address: "nobody" })) as any).error, /has no rule/);
  // Forwards a day: the rest goes to the inbox
  db.prepare(`UPDATE mail_forward_dest SET status = 'verified' WHERE address = 'p1@out.example'`).run();
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'mail_forward:c1', ?)`).run(new Date().toISOString().slice(0, 10), FORWARDS_PER_DAY);
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  const r = await forwardInbound(env, company, fromResend(receivedFrom("buyer@shop.example"), "p1@acme.com"), "p1@out.example", "e-1");
  assert.deepEqual(r, { forwarded: false, why: "daily limit" });
});

// --- Security review of #213 ---

await test("one domain waiting at a time per founder (all their companies), so nobody holds Resend slots with domains they never verify", async () => {
  reset();
  zone("gamma.org");
  zone("beta.io");
  const db = setupDb();
  const { env } = envFor(db);
  // A second company of the same founder (u1)
  db.prepare(`INSERT INTO company (id, user_id, name, slug, active, created_at) VALUES ('c5', 'u1', 'Company c5', 'acme2', 1, '2026-01-01')`).run();
  assert.ok((await createMailDomain(env, "c1", { domain: "acme.com" })).ok);
  calls = [];
  const r = await createMailDomain(env, "c5", { domain: "gamma.org" });
  assert.match((r as any).error, /acme\.com is still waiting for its DNS records/);
  assert.equal(calls.filter((c) => c.url === "https://api.resend.com/domains" && c.method === "POST").length, 0, "Resend not asked");
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM daily_cap WHERE kind = 'mail_domain_setup:c5'`).get() as any)?.n ?? 0, 0, "not counted");
  // Another founder isn't held up
  assert.ok((await createMailDomain(env, "c2", { domain: "beta.io" })).ok);
  // Failed (given up after 72 hours) or verified: the next one may start
  db.prepare(`UPDATE mail_domain SET status = 'failed', resend_domain_id = NULL WHERE domain = 'acme.com'`).run();
  assert.ok((await createMailDomain(env, "c5", { domain: "gamma.org" })).ok);
});

await test("the platform's own domains are never set up (createAtResend would delete a same-name domain in our Resend account)", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  resendCreate = () => ({ status: 403, json: { name: "validation_error", message: "The openpolsia.com domain has been registered already." } });
  resendList = [{ id: "platform-1", name: "openpolsia.com" }];
  for (const d of ["openpolsia.com", "www.openpolsia.com", "openpolsia.app", "x.openpolsia.app", "firmkit.cloud", "firmkit.cc"]) {
    const r = await createMailDomain(env, "c1", { domain: d });
    assert.match(String((r as any).error), /belongs to the platform|already runs on|own domain\. Enter a domain you own/, d + ": " + JSON.stringify(r));
  }
  assert.equal(calls.filter((c) => c.url.startsWith("https://api.resend.com/")).length, 0, "Resend never asked, nothing deleted");
});

await test("loops: an address on its own domain the company sent from is its own (no reply, no forward); the domain's other addresses are people", async () => {
  const { db, env, doCalls } = inboundSetup();
  const c = companySql();
  const sender = { sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1" };
  assert.ok("sent" in (await sendCompanyEmail(sender, { to: "a@customer.example", subject: "Hi", body: "Hello", from: "sales@acme.com" })));
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  assert.ok((await ownAddresses(env.DB, company)).includes("sales@acme.com"));
  assert.ok(!(await ownAddresses(env.DB, company)).includes("jane@acme.com"));
  // Mail from sales@acme.com (a forward or auto-reply coming back) is automated: no reply waits
  await handleInboundMail(env, company, fromResend(receivedFrom("sales@acme.com"), "hello@acme.com"));
  assert.equal(doCalls.at(-1)!.body.needs_reply, false);
  // A person on the same domain is not
  await handleInboundMail(env, company, fromResend(receivedFrom("jane@acme.com"), "hello@acme.com"));
  assert.equal(doCalls.at(-1)!.body.needs_reply, true);
  // Removing the domain forgets its addresses
  await removeMailDomain(env, "c1", false, { domain: "acme.com" });
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_sent_from`).get() as any).n, 0);
});

await test("forwards stop while the shared account's breaker is tripped or app mail is off (the inbox instead); a suppressed forward must confirm again", async () => {
  const { db, env, doCalls } = inboundSetup();
  db.prepare(`INSERT INTO mail_forward_dest (company_id, address, status, created_at, domain) VALUES ('c1', 'me@out.example', 'verified', '2026-12-01', 'acme.com')`).run();
  db.prepare(`INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, created_at) VALUES ('acme.com', 'sales', 'c1', 'forward', 'me@out.example', '2026-12-01')`).run();
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  const mail = () => fromResend(receivedFrom("buyer@shop.example"), "sales@acme.com");
  db.prepare(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, '2026-12-06', 'bounces')`).run();
  assert.deepEqual(await forwardInbound(env, company, mail(), "me@out.example", "e-1"), { forwarded: false, why: "breaker" });
  receivedEmail = receivedFrom("buyer@shop.example");
  await handleResendInbound(webhookRequest(inbound("e-1", ["sales@acme.com"])), env);
  assert.deepEqual(doCalls.filter((d) => d.path === "/emails").map((d) => d.body.to_addr), ["sales@acme.com"], "in the inbox");
  db.prepare(`DELETE FROM app_mail_breaker`).run();
  assert.deepEqual(await forwardInbound({ ...env, APP_MAIL_OFF: "1" }, company, mail(), "me@out.example", "e-2"), { forwarded: false, why: "breaker" });
  assert.equal((await forwardInbound(env, company, mail(), "me@out.example", "e-3")).forwarded, true);
  // Resend suppressed the destination: it has to confirm again
  const ev = (type: string, extra: any) =>
    JSON.stringify({ type, data: { email_id: "out-9", to: ["me@out.example"], tags: [{ name: "op_company", value: "c1" }, { name: "op_kind", value: "forward" }], ...extra } });
  await handleResendInbound(webhookRequest(ev("email.bounced", { bounce: { type: "Permanent", subType: "Suppressed" } }), "m-s1"), env);
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest`).get() as any).status, "pending");
  db.prepare(`UPDATE mail_forward_dest SET status = 'verified'`).run();
  await handleResendInbound(webhookRequest(ev("email.suppressed", {}), "m-s2"), env);
  assert.equal((db.prepare(`SELECT status FROM mail_forward_dest`).get() as any).status, "pending");
});

await test("HTTP DELETE without a domain removes nothing when the company has several (never the default by accident)", async () => {
  const { db, env } = inboundSetup();
  const auth = { api: { getSession: async () => ({ user: { id: "u1" } }) } } as any;
  const del = (q = "") => handleMailDomainRoutes(new Request(`https://openpolsia.com/api/company/c1/mail-domain${q}`, { method: "DELETE" }), env, new URL(`https://openpolsia.com/api/company/c1/mail-domain${q}`), auth);
  let r = (await del())!;
  assert.equal(r.status, 400);
  assert.match((await r.json() as any).error, /Say which domain/);
  r = (await del("?domain="))!;
  assert.equal(r.status, 400);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE company_id = 'c1'`).get() as any).n, 2);
  r = (await del("?domain=nope.com"))!;
  assert.equal(r.status, 400);
  r = (await del("?domain=acme.io"))!;
  assert.equal(r.status, 200);
  // One left: no domain needed
  r = (await del())!;
  assert.equal(r.status, 200);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE company_id = 'c1'`).get() as any).n, 0);
});

await test("a takeover refused by Resend's limit or the daily set-ups leaves the other company's claim alone", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  assert.ok((await createMailDomain(env, "c2", { domain: "acme.com" })).ok);
  // c1 proves the domain (its website runs on it)
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, zone, active_at) VALUES ('www.acme.com', 'c1', 'acme.com', '2026-12-01')`).run();
  const full = await createMailDomain(envFor(db, { RESEND_DOMAIN_LIMIT: "3" }).env, "c1", { domain: "acme.com" });
  assert.equal((full as any).error, UNAVAILABLE);
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'mail_domain_setup:c1', ?)`).run(new Date().toISOString().slice(0, 10), MAIL_DOMAIN_SETUPS_PER_DAY);
  assert.match((await createMailDomain(env, "c1", { domain: "acme.com" }) as any).error, /times today/);
  assert.equal((db.prepare(`SELECT company_id FROM mail_domain WHERE domain = 'acme.com'`).get() as any).company_id, "c2", "still c2's");
  assert.ok(!calls.some((c) => c.method === "DELETE" && c.url.includes("/domains/rd-acme.com")), "nothing deleted at Resend");
});

await test("the rules cap is checked before a confirmation email goes out", async () => {
  const { db, env } = inboundSetup();
  const ins = db.prepare(`INSERT INTO mail_route (domain, local_part, company_id, action, created_at) VALUES ('acme.com', ?, 'c1', 'drop', '2026-12-01')`);
  for (let i = 0; i < MAIL_ROUTES_PER_DOMAIN; i++) ins.run(`r${i}`);
  calls = [];
  const r = await setMailRoute(env, "c1", { domain: "acme.com", address: "new", action: "forward", forwardTo: "me@out.example" });
  assert.match((r as any).error, /has 50 rules/);
  assert.equal(outgoing().length, 0, "no confirmation email");
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM mail_forward_dest`).get() as any).n, 0);
});

// --- Mail per brand (brand.ts brandMail): a Firmkit founder's mail from
// firmkit.ai, a Firmkit company's from firmkit.cloud; both receive ---

/** c2 (beta) is a Firmkit company of a Firmkit founder */
function firmkitDb() {
  const db = setupDb();
  db.prepare(`UPDATE "user" SET brand = 'firmkit' WHERE id = 'u2'`).run();
  db.prepare(`UPDATE company SET brand = 'firmkit' WHERE id = 'c2'`).run();
  return db;
}
const unverified = (domain: string) => ({ status: 403, json: { statusCode: 403, name: "validation_error", message: `The ${domain} domain is not verified. Please, add and verify your domain on https://resend.com/domains` } });
/** Resend refuses every From on these domains as not verified */
const refuseDomains = (...domains: string[]) => (body: any) => {
  const d = domains.find((x) => String(body?.from || "").endsWith(`@${x}>`));
  return d ? unverified(d) : null;
};
/** console.log lines while fn runs */
async function logged(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.log = log;
  }
  return lines;
}

await test("brandMail: one place for the sending domains; the company address per brand", () => {
  assert.deepEqual(brandMail(BRANDS.openpolsia), { platformFrom: "noreply@openpolsia.com", companyMailDomain: "openpolsia.app", ideas: "ideas@openpolsia.com" });
  assert.deepEqual(brandMail(BRANDS.firmkit), { platformFrom: "noreply@firmkit.ai", companyMailDomain: "firmkit.cloud", ideas: "ideas@firmkit.ai" });
  assert.equal(companyAddress("beta"), "beta@openpolsia.app");
  assert.equal(companyAddress("beta", BRANDS.firmkit), "beta@firmkit.cloud");
  assert.deepEqual(mailIdentity("beta", null, BRANDS.firmkit), { address: "beta@firmkit.cloud", replyTo: null });
  assert.deepEqual(mailIdentity("beta", { domain: "beta.io", local_part: "hi", status: "verified", receiving: 0 }, BRANDS.firmkit), { address: "hi@beta.io", replyTo: "beta@firmkit.cloud" }, "the own domain is unchanged");
  assert.ok(isUnverifiedDomainRefusal(403, JSON.stringify(unverified("firmkit.cloud").json)));
  assert.ok(!isUnverifiedDomainRefusal(403, '{"name":"validation_error","message":"API key is invalid"}'));
  assert.ok(!isUnverifiedDomainRefusal(500, "domain is not verified"));
});

await test("company mail: a Firmkit company sends from <slug>@firmkit.cloud; an OpenPolsia company's request is byte for byte as before", async () => {
  reset();
  const db = firmkitDb();
  const { env } = envFor(db);
  const c = companySql();
  const beta = { sql: c.sql, resendApiKey: "re_test", companySlug: "beta", companyName: "Beta", db: env.DB, companyId: "c2" };
  assert.ok("sent" in (await sendCompanyEmail(beta, { to: "a@customer.example", subject: "Hi", body: "Hello" })));
  let mail = sent("/emails")[0].body;
  assert.equal(mail.from, "Beta <beta@firmkit.cloud>");
  assert.equal(mail.reply_to, undefined);
  // Its own domain without receiving: Reply-To is the firmkit.cloud address
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c2', 'beta.io', 'rd', 'hi', 1, 'verified', 0, '2026-11-01')`).run();
  calls = [];
  await sendCompanyEmail(beta, { to: "b@customer.example", subject: "Hi", body: "Hello" });
  mail = sent("/emails")[0].body;
  assert.equal(mail.from, "Beta <hi@beta.io>");
  assert.equal(mail.reply_to, "beta@firmkit.cloud");
  assert.deepEqual((c.db.prepare(`SELECT from_addr FROM email ORDER BY to_addr`).all() as any[]).map((r) => r.from_addr), ["beta@firmkit.cloud", "hi@beta.io"]);
  // OpenPolsia (c1, brand NULL): exactly the request it always was
  calls = [];
  const acme = { sql: companySql().sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1" };
  await sendCompanyEmail(acme, { to: "a@customer.example", subject: "Hi", body: "Hello" }, { idempotencyKey: "k-1" });
  assert.equal(sent("/emails").length, 1);
  assert.equal(JSON.stringify(sent("/emails")[0].body), '{"from":"Acme <acme@openpolsia.app>","to":["a@customer.example"],"subject":"Hi","text":"Hello","tags":[{"name":"op_company","value":"c1"},{"name":"op_kind","value":"mail"}]}');
  assert.deepEqual(sent("/emails")[0].headers, { Authorization: "Bearer re_test", "Content-Type": "application/json", "Idempotency-Key": "k-1" });
});

await test("platform mail: a Firmkit founder's comes from Firmkit <noreply@firmkit.ai>, in Firmkit with firmkit.ai links; OpenPolsia's byte for byte as before", async () => {
  reset();
  const text = "Hi,\n\nYour page: https://openpolsia.com/dashboard/c2/domain. The AI emails from beta@openpolsia.app, your site is beta.openpolsia.app.\n\nOpenPolsia";
  const look = { links: [{ url: "https://openpolsia.com/dashboard/c2/domain", words: "Your page" }] };
  assert.equal(await sendPlatformEmail("re_test", { to: "u2@founder.example", subject: "OpenPolsia: done", text, look, brand: BRANDS.firmkit }, "key-1"), true);
  let mail = sent("/emails")[0];
  assert.equal(mail.body.from, "Firmkit <noreply@firmkit.ai>");
  assert.equal(mail.body.subject, "Firmkit: done");
  assert.equal(mail.body.text, "Hi,\n\nYour page: https://firmkit.ai/dashboard/c2/domain. The AI emails from beta@firmkit.cloud, your site is beta.firmkit.cloud.\n\nFirmkit");
  assert.equal(mail.headers["Idempotency-Key"], "key-1");
  // OpenPolsia: unchanged
  calls = [];
  assert.equal(await sendPlatformEmail("re_test", { to: "u1@founder.example", subject: "OpenPolsia: done", text, look }, "key-2"), true);
  mail = sent("/emails")[0];
  const { html, ...plain } = mail.body;
  assert.equal(JSON.stringify(plain), JSON.stringify({ from: "OpenPolsia <noreply@openpolsia.com>", to: ["u1@founder.example"], subject: "OpenPolsia: done", text }));
  assert.match(html, /data-email-layout[^]*<a href="https:\/\/openpolsia\.com\/dashboard\/c2\/domain">Your page<\/a>\. The AI/);
  assert.deepEqual(mail.headers, { Authorization: "Bearer re_test", "Content-Type": "application/json", "Idempotency-Key": "key-2" });
  // Through a real flow: the email domain that never verified, for the Firmkit company
  reset();
  const db = firmkitDb();
  const { env } = envFor(db);
  record("beta.io", 2, "ns1.example-dns.net.");
  assert.ok((await createMailDomain(env, "c2", { domain: "beta.io" })).ok);
  resendDomain = { id: "rd-beta.io", name: "beta.io", status: "pending", capabilities: { receiving: "enabled" }, records: resendRecords(true, "pending") };
  calls = [];
  await checkMailDomain(env, (await getMailDomain(env.DB, "c2"))!, Date.now() + VERIFY_WINDOW_MS + 60_000);
  const fail = sent("/emails").filter((c) => c.method === "POST");
  assert.equal(fail.length, 1);
  assert.equal(fail[0].body.from, "Firmkit <noreply@firmkit.ai>");
  assert.equal(fail[0].body.to[0], "u2@founder.example");
  assert.match(fail[0].body.text, /keeps emailing from beta@firmkit\.cloud\./);
  assert.match(fail[0].body.text, /https:\/\/firmkit\.ai\/dashboard\/c2\/domain/);
  assert.doesNotMatch(fail[0].body.text, /Open ?Polsia|openpolsia\./);
});

await test("a Firmkit domain Resend refuses as not verified: sent once more from OpenPolsia's address (logged); nothing else is retried", async () => {
  reset();
  const db = firmkitDb();
  const { env } = envFor(db);
  resendSend = refuseDomains("firmkit.cloud", "firmkit.ai");
  const c = companySql();
  const beta = { sql: c.sql, resendApiKey: "re_test", companySlug: "beta", companyName: "Beta", db: env.DB, companyId: "c2" };
  let out: any;
  const lines = await logged(async () => {
    out = await sendCompanyEmail(beta, { to: "a@customer.example", subject: "Hi", body: "Hello" }, { idempotencyKey: "card-1" });
  });
  assert.ok("sent" in out, JSON.stringify(out));
  const tries = sent("/emails");
  assert.deepEqual(tries.map((t) => t.body.from), ["Beta <beta@firmkit.cloud>", "Beta <beta@openpolsia.app>"]);
  assert.deepEqual(tries.map((t) => t.headers["Idempotency-Key"]), ["card-1", "card-1:openpolsia"]);
  assert.equal(tries[1].body.reply_to, undefined, "openpolsia.app receives itself");
  assert.equal((c.db.prepare(`SELECT from_addr FROM email`).get() as any).from_addr, "beta@openpolsia.app", "the address it really went from");
  assert.deepEqual(lines, ["company email: firmkit.cloud not verified at Resend, sent from openpolsia.app"]);
  // Platform mail the same way
  calls = [];
  const plines = await logged(async () => {
    assert.equal(await sendPlatformEmail("re_test", { to: "u2@founder.example", subject: "S", text: "T", brand: BRANDS.firmkit }, "p-1"), true);
  });
  assert.deepEqual(sent("/emails").map((t) => [t.body.from, t.headers["Idempotency-Key"]]), [["Firmkit <noreply@firmkit.ai>", "p-1"], ["Firmkit <noreply@openpolsia.com>", "p-1:openpolsia"]]);
  assert.deepEqual(plines, ["platform email: firmkit.ai not verified at Resend, sent from noreply@openpolsia.com"]);
  // Another refusal (a bad key): no second try, the place given back
  resendSend = () => ({ status: 403, json: { name: "validation_error", message: "API key is invalid" } });
  calls = [];
  out = await sendCompanyEmail(beta, { to: "b@customer.example", subject: "Hi", body: "Hello" });
  assert.ok("error" in out && /API key is invalid/.test(out.details));
  assert.equal(sent("/emails").length, 1);
  calls = [];
  assert.equal(await sendPlatformEmail("re_test", { to: "u2@founder.example", subject: "S", text: "T", brand: BRANDS.firmkit }), false);
  assert.equal(sent("/emails").length, 1);
  // OpenPolsia's own domain refused: nothing to fall back to
  resendSend = refuseDomains("openpolsia.app", "openpolsia.com");
  calls = [];
  out = await sendCompanyEmail({ ...beta, companySlug: "acme", companyId: "c1" }, { to: "c@customer.example", subject: "Hi", body: "Hello" });
  assert.ok("error" in out);
  assert.equal(sent("/emails").length, 1);
  // A Firmkit company's own domain refused: not retried from another address
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c2', 'beta.io', 'rd', 'hi', 1, 'verified', 1, '2026-11-01')`).run();
  resendSend = refuseDomains("beta.io");
  calls = [];
  out = await sendCompanyEmail(beta, { to: "a@customer.example", subject: "Again", body: "Hello" });
  assert.ok("error" in out && /not verified/.test(out.details), JSON.stringify(out));
  assert.equal(sent("/emails").length, 1, "a known address (no outreach): refused once, not retried");
});

await test("inbound (worker email()): <slug>@openpolsia.app and <slug>@firmkit.cloud reach the same company, never another; mail from either is ours", async () => {
  reset();
  const db = firmkitDb();
  const { env, doCalls } = envFor(db);
  const deliver = async (to: string, from = "buyer@shop.example") => {
    const m: any = cfMessage([`From: ${from}`, `To: ${to}`, "Subject: Hello"], from);
    m.to = to;
    m.rejected = "";
    m.setReject = (r: string) => (m.rejected = r);
    doCalls.length = 0;
    await worker.email(m, env, undefined as any);
    return { rejected: m.rejected as string, stored: doCalls.filter((c) => c.path === "/emails") };
  };
  for (const [to, company] of [["acme@openpolsia.app", "c1"], ["ACME@Firmkit.Cloud", "c1"], ["beta@firmkit.cloud", "c2"], ["beta@openpolsia.app", "c2"]]) {
    const r = await deliver(to);
    assert.equal(r.rejected, "", to);
    assert.deepEqual(r.stored.map((s) => [s.company, s.body.to_addr, s.body.needs_reply]), [[company, to, true]], to);
  }
  for (const to of ["acme@firmkit.cc", "acme@x.firmkit.cloud", "acme@firmkit.cloud.evil.com", "nobody@firmkit.cloud", "@firmkit.cloud"]) {
    const r = await deliver(to);
    assert.equal(r.rejected, "Unknown recipient", to);
    assert.equal(r.stored.length, 0, to);
  }
  // From the company's own address on either domain (a loop): stored, never waits for a reply
  for (const from of ["beta@openpolsia.app", "beta@firmkit.cloud"]) {
    const r = await deliver("beta@firmkit.cloud", from);
    assert.equal(r.stored[0].body.needs_reply, false, from);
  }
});

// --- Copies of someone's own mailbox (copied-mail.ts) ---

await test("copies: a copy only when no To/Cc is the company's (all of them checked) and From or To/Cc is a known mailbox; Bcc from outside, forwards and aliases stay ordinary mail", async () => {
  assert.deepEqual(headerAddresses(`"Doe, Jane" <jane@theirco.com>, bob@x.example; Team: c@y.example;`), ["jane@theirco.com", "bob@x.example", "c@y.example"]);
  assert.deepEqual(headerAddresses("undisclosed-recipients:;"), []);
  const h = (to: string, cc = "") => new Headers({ to, ...(cc ? { cc } : {}) });
  const ours = (a: string) => a === "acme@openpolsia.app";
  assert.deepEqual(copyRecipients(h("You <you@theirco.com>", "boss@theirco.com"), ours), ["you@theirco.com", "boss@theirco.com"]);
  assert.equal(copyRecipients(h("you@theirco.com", "acme@openpolsia.app"), ours), null);
  assert.equal(copyRecipients(new Headers(), ours), null, "no To/Cc: not a copy");
  // Every address is checked, however many (no cap before the check)
  const many = Array.from({ length: 60 }, (_, i) => `"Person ${i} ${"x".repeat(400)}" <p${i}@x.example>`);
  many.splice(55, 0, "acme@openpolsia.app");
  assert.ok(many.join(", ").length > 20_000);
  assert.equal(copyRecipients(h(many.join(", ")), ours), null, "the company as the 56th of 61, past 20k characters");
  assert.equal(copyRecipients(h(many.filter((a) => !ours(a)).join(", ")), ours)!.length, 60);
  // Whose mailbox: From known = sent; else the first known recipient; no known address: not a copy
  assert.deepEqual(copyOf("you@theirco.com", ["buyer@shop.example"], ["you@theirco.com"], []), { of: "you@theirco.com", sent: true });
  assert.deepEqual(copyOf("Buyer <buyer@shop.example>", ["other@x.example", "you@theirco.com"], [], ["theirco.com"]), { of: "you@theirco.com", sent: false });
  assert.equal(copyOf("buyer@shop.example", ["you@theirco.com", "b@x.example"], [], []), null, "never a guess");
  assert.equal(threadSubject("Re: RE: Fwd: Pricing  question"), "pricing question");

  // Through Cloudflare's email(): the founder's mailbox copied to acme@openpolsia.app
  reset();
  const db = setupDb();
  db.exec(readFileSync(join(ROOT, "migrations/0072_members.sql"), "utf8"));
  db.prepare(`UPDATE "user" SET email = 'you@theirco.com' WHERE id = 'u1'`).run();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 0, '2026-11-01')`).run();
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, status, receiving, created_at) VALUES ('c1', 'theirco.io', 'rd2', 'hi', 'pending', 0, '2026-11-01')`).run();
  const invite = db.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, revoked_at) VALUES (?, ?, 'c1', ?, 'member', 'u1', '2026-12-01', ?, ?)`);
  invite.run("inv_1", "h1", "colleague@partner.example", Date.now() + 86400000, null);
  invite.run("inv_2", "h2", "gone@partner.example", Date.now() + 86400000, Date.now());
  const { env, doCalls } = envFor(db);
  const deliver = async (lines: string[], envelope: string) => {
    const m: any = cfMessage(lines, envelope);
    m.setReject = () => {};
    doCalls.length = 0;
    await worker.email(m, env, undefined as any);
    return doCalls.find((c) => c.path === "/emails")!.body;
  };
  let b = await deliver(["From: Buyer <buyer@shop.example>", "To: You <you@theirco.com>", "Subject: Price?"], "buyer@shop.example");
  assert.deepEqual(b.copy, { of: "you@theirco.com", sent: false });
  assert.equal(b.needs_reply, false);
  assert.equal(b.origin, "external");
  assert.equal(b.contact, undefined);
  // Mail from the mailbox to itself (a test), the company only the envelope recipient: a copy, sent from it
  b = await deliver(["From: You <you@theirco.com>", "To: you@theirco.com", "Subject: Copy test"], "you@theirco.com");
  assert.deepEqual(b.copy, { of: "you@theirco.com", sent: true });
  assert.equal(b.to_addr, "acme@openpolsia.app", "to_addr stays the envelope address");
  assert.equal(b.needs_reply, false);
  // A pending invite's email and an address on a company email domain (not verified) are known mailboxes
  assert.deepEqual((await deliver(["From: buyer@shop.example", "To: colleague@partner.example", "Subject: x"], "buyer@shop.example")).copy, { of: "colleague@partner.example", sent: false });
  assert.deepEqual((await deliver(["From: info@theirco.io", "To: buyer@shop.example", "Subject: x"], "info@theirco.io")).copy, { of: "info@theirco.io", sent: true });
  for (const lines of [
    ["From: buyer@shop.example", "To: you@theirco.com", "Cc: ACME@OpenPolsia.app", "Subject: x"],
    ["From: buyer@shop.example", "To: hello@acme.com", "Subject: x"],
    ["From: buyer@shop.example", "To: sales@acme.com", "Subject: x"],
    ["From: buyer@shop.example", "Subject: x"],
    // A lead's Bcc to the company: To is their own address, nobody known
    ["From: Me <me@lead.example>", "To: me@lead.example", "Subject: Request for quotes"],
    // A forward or alias that keeps the original To
    ["From: buyer@shop.example", "To: sales@otherco.example", "Subject: x"],
    // A revoked invite is no longer known
    ["From: buyer@shop.example", "To: gone@partner.example", "Subject: x"]
  ]) {
    b = await deliver(lines, "buyer@shop.example");
    assert.equal(b.copy, undefined, lines.join(" | "));
    assert.equal(b.needs_reply, true, lines.join(" | "));
  }
});

await test("copies: never a founder instruction, never waiting for a reply, no routine (a copy the founder sent with DMARC pass too)", async () => {
  reset();
  const db = setupDb();
  db.prepare(`UPDATE "user" SET email = 'founder@gmail.com' WHERE id = 'u1'`).run();
  const { env, doCalls } = envFor(db);
  db.exec(`CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT, preset TEXT NOT NULL, client_id TEXT NOT NULL, client_name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT)`);
  for (const st of readFileSync(join(ROOT, "migrations/0050_mcp_grant_ref.sql"), "utf8").split(";").filter((x) => /ALTER TABLE mcp_grant /.test(x))) db.exec(st);
  db.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'x', 'x', '2026-12-06')`).run();
  for (const event of ["email", "founder_email"]) {
    db.prepare(`INSERT INTO routine_trigger (company_id, event, trigger_id, token_enc, grant_id, created_at, updated_at) VALUES ('c1', ?, ?, ?, 'g1', '2026-12-06', '2026-12-06')`).run(
      event,
      `trig_01${event.toUpperCase().replace("_", "")}`,
      await seal("test-secret", "c1", `routine:${event}`, "sk-ant-oat01-CopyRoutineToken_0123456789")
    );
  }
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  const fires = () => calls.filter((c) => c.url.startsWith("https://api.anthropic.com/"));
  const ar = "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=gmail.com";
  const arc = "ARC-Authentication-Results: i=1; mx.cloudflare.net; dmarc=pass header.from=gmail.com";
  // Sent from the founder's own mailbox to a customer: passes isFromOwner, still a copy
  const sentCopy = await fromCloudflare(cfMessage([ar, arc, "From: Founder <founder@gmail.com>", "To: buyer@shop.example", "Subject: Re: Price?"], "founder@gmail.com"));
  assert.equal(isFromOwner(sentCopy, "founder@gmail.com"), true);
  let r = await handleInboundMail(env, company, sentCopy);
  assert.deepEqual(r, { fromFounder: false, automated: false, copy: true });
  let b = doCalls.find((c) => c.path === "/emails")!.body;
  assert.equal(b.origin, "external");
  assert.equal(b.needs_reply, false);
  // Received by it: no email routine, no reply waiting
  doCalls.length = 0;
  r = await handleInboundMail(env, company, await fromCloudflare(cfMessage(["From: buyer@shop.example", "To: founder@gmail.com", "Subject: Price?"], "buyer@shop.example")));
  assert.deepEqual(r, { fromFounder: false, automated: false, copy: true });
  assert.equal(doCalls.find((c) => c.path === "/emails")!.body.needs_reply, false);
  assert.equal(fires().length, 0, "no routine fired");
  assert.deepEqual((db.prepare(`SELECT event, pending FROM routine_trigger ORDER BY event`).all() as any[]).map((x) => [x.event, x.pending]), [["email", 0], ["founder_email", 0]]);
  // The founder writing to the company itself still is the founder
  doCalls.length = 0;
  r = await handleInboundMail(env, company, await fromCloudflare(cfMessage([ar, arc, "From: founder@gmail.com", "To: acme@openpolsia.app", "Subject: Launch"], "founder@gmail.com")), { waitUntil: () => {} });
  assert.equal(r.fromFounder, true);
});

await test("copies: draftReply, reply cards and sendMail never answer a copy from the company; a new email still goes; listMail/readMail show the copy", async () => {
  reset();
  const db = setupDb();
  const { env } = envFor(db);
  const c = companySql();
  c.db.exec(CARD_TABLE_SQL);
  c.db.exec(`ALTER TABLE email ADD COLUMN copy_of TEXT`);
  const now = new Date().toISOString();
  const ins = c.db.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at, copy_of) VALUES (?, ?, 'text', ?, 'acme@openpolsia.app', 'external', 0, ?, ?)`);
  ins.run("in1", "Price?", "a@customer.example", now, "you@theirco.com");
  ins.run("out1", "Re: Price?", "you@theirco.com", now, "you@theirco.com");
  ins.run("plain", "Hello", "b@customer.example", now, null);
  const site = { slug: "acme", domain: null };
  const refusal = /^This is a copy of mail to you@theirco\.com \(their own mailbox\)\. OpenPolsia doesn't send as that address: reply as it through the company's own sender app if it has one \(listApps\), or draft the text for the founder\. Never from acme@openpolsia\.app\.$/;
  let d: any = draftReply(c.sql, site, { emailId: "in1", body: "Thanks!" });
  assert.match(d.error, refusal);
  d = draftReply(c.sql, site, { emailId: "out1", body: "Thanks!" });
  assert.match(d.error, /copy of mail you@theirco\.com sent from their own mailbox: there is nothing to answer/);
  d = createCard(c.sql, site, { kind: "email_reply", title: "Reply", payload: { to: "a@customer.example", subject: "RE: price?", body: "Hi" } }, "operator");
  assert.match(d.error, refusal, "a reply card without inReplyToEmailId, same thread");
  assert.ok("card" in draftReply(c.sql, site, { emailId: "plain", body: "Thanks!" }), "not a copy: drafted");
  assert.equal(c.db.prepare(`SELECT COUNT(*) AS n FROM card`).get()!.n, 1);

  const sender = { sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: env.DB, companyId: "c1" };
  calls = [];
  let out: any = await sendCompanyEmail(sender, { to: "A@customer.example", subject: "Re: Price?", body: "Hello" });
  assert.match(out.error, /^Not sent: This is a copy of mail to you@theirco\.com/);
  out = await sendCompanyEmail(sender, { to: "a@customer.example", subject: "Our new opening hours", body: "Hello" });
  assert.ok("sent" in out, "a new email to the same person goes");
  out = await sendCompanyEmail(sender, { to: "b@customer.example", subject: "Re: Hello", body: "Hello" });
  assert.ok("sent" in out, "a reply to mail sent to the company goes");
  assert.equal(sent("/emails").length, 2);
  assert.equal(repliedCopy(c.sql, "x@y.example", "Re: Price?"), null);
  assert.deepEqual(repliedCopy(c.sql, "nobody@y.example", "Anything", "out1"), { of: "you@theirco.com", sent: true });

  // A reply-all from the customer that names the company: ordinary mail in the copy's thread, answered (draft and approval)
  c.db.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('all1', 'Re: Price?', 'text', 'a@customer.example', 'acme@openpolsia.app', 'external', 1, ?)`).run(now);
  d = draftReply(c.sql, site, { emailId: "all1", body: "Here is our price" });
  assert.ok("card" in d, JSON.stringify(d));
  assert.equal(repliedCopy(c.sql, "a@customer.example", "Re: Price?", "all1"), null, "an email id that is not a copy: no subject match");
  calls = [];
  let r: any = await decideCard(sender, d.card.id, "approve");
  assert.ok(!("error" in r), JSON.stringify(r));
  assert.equal(sent("/emails").length, 1, "the reply-all's reply went");

  // The copy's Reply-To counts like its From
  c.db.prepare(`INSERT INTO email (id, subject, body, from_addr, reply_to, to_addr, origin, needs_reply, created_at, copy_of) VALUES ('form1', 'Quote', 'text', 'noreply@forms.example', 'c@customer.example', 'acme@openpolsia.app', 'external', 0, ?, 'you@theirco.com')`).run(now);
  calls = [];
  out = await sendCompanyEmail(sender, { to: "c@customer.example", subject: "Re: Quote", body: "Hello" });
  assert.match(out.error, /^Not sent: This is a copy of mail to you@theirco\.com/);

  // A reply card to a copy (made before copies were marked) is refused when approved, and stays pending
  c.db.prepare(`INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('old1', 'email_reply', 'Reply', '', ?, 'pending', 'customer_email', ?)`).run(
    JSON.stringify({ to: "a@customer.example", subject: "Re: Price?", body: "Hi", inReplyToEmailId: "in1" }),
    now
  );
  r = await decideCard(sender, "old1", "approve");
  assert.match(r.error, /^Not sent: This is a copy of mail to you@theirco\.com/);
  assert.equal((c.db.prepare(`SELECT status FROM card WHERE id = 'old1'`).get() as any).status, "pending");
  assert.equal(sent("/emails").length, 0, "nothing sent");

  const row = (id: string) => c.db.prepare(`SELECT * FROM email WHERE id = ?`).get(id);
  assert.equal(emailMeta(row("in1")).copy, "received");
  assert.equal(emailMeta(row("in1")).copy_of, "you@theirco.com");
  assert.equal(emailMeta(row("out1")).copy, "sent");
  assert.equal(emailForAI(row("out1")).copy_of, "you@theirco.com");
  assert.equal("copy" in emailMeta(row("plain")), false);
});

// --- EU companies: Resend's EU region (eu-mail.ts, research/eu-region.md "Mail") ---

/** setupDb with company.region (migration 0188's columns): `eu` are EU companies. */
function euDb(eu: string[] = ["c1"]) {
  resetCompanyRegions();
  const db = setupDb();
  db.exec(`ALTER TABLE company ADD COLUMN region TEXT; ALTER TABLE company ADD COLUMN region_moving_at TEXT; CREATE TABLE company_trash (company_id TEXT PRIMARY KEY, company TEXT)`);
  for (const id of eu) db.prepare(`UPDATE company SET region = 'eu' WHERE id = ?`).run(id);
  return db;
}
const TWINS = "eu.openpolsia.app, eu.firmkit.cloud";

await test("EU: the twins, the region asked for, the reserved slug, the twin addresses are the company's", () => {
  assert.deepEqual([...euTwinsOn({ RESEND_EU_DOMAINS: " EU.openpolsia.app,eu.firmkit.cloud  eu.example.com" })], ["eu.openpolsia.app", "eu.firmkit.cloud"], "only the brands' twins");
  assert.equal(euTwinsOn({ RESEND_EU_DOMAINS: "" }).size, 0);
  assert.equal(euTwinsOn(undefined).size, 0);
  assert.equal(resendRegionFor("eu"), "eu-west-1");
  assert.equal(resendRegionFor(null), undefined);
  assert.ok(isReservedSlug("eu"), "no company's site on eu.openpolsia.app");
  assert.equal(slugOfCompanyAddress("Acme@EU.openpolsia.app"), "acme");
  assert.equal(slugOfCompanyAddress("acme@eu.firmkit.cloud"), "acme");
  assert.equal(slugOfCompanyAddress("acme@us.openpolsia.app"), null);
  assert.deepEqual(euCompanyAddresses("acme"), ["acme@eu.openpolsia.app", "acme@eu.firmkit.cloud"]);
  assert.equal(recordDomain("acme", "acme@eu.openpolsia.app"), "", "a shared address in the mail record");
  // Never asked for as `from`: the twin is chosen by the region, not by the AI
  const r = resolveFrom("acme", [], "acme@eu.openpolsia.app");
  assert.ok("error" in r);
});

await test("EU: an EU company's new email domain is made in eu-west-1; another company's as before (no region)", async () => {
  reset();
  const db = euDb(["c1"]);
  const { env } = envFor(db);
  const r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(sent("/domains").find((c) => c.method === "POST")!.body, { name: "acme.com", region: "eu-west-1", capabilities: { sending: "enabled", receiving: "enabled" } });
  reset();
  record("beta.io", 2, "ns1.example-dns.net.");
  const b = await createMailDomain(env, "c2", { domain: "beta.io" });
  assert.ok(b.ok, JSON.stringify(b));
  assert.equal("region" in sent("/domains").find((c) => c.method === "POST")!.body, false);
});

await test("EU: the twins that are on count in Resend's domains", async () => {
  const db = euDb([]);
  const DB = fakeD1(db);
  const off = await resendDomainUse({ DB });
  const on = await resendDomainUse({ DB, RESEND_EU_DOMAINS: TWINS });
  assert.equal(on.used, off.used + 2);
});

await test("EU: a region that can't be known is a try-again, nothing made at Resend", async () => {
  reset();
  const db = euDb(["c1"]);
  db.prepare(`UPDATE company SET region_moving_at = '2026-12-24T00:00:00Z' WHERE id = 'c1'`).run();
  const { env } = envFor(db);
  const r = await createMailDomain(env, "c1", { domain: "acme.com" });
  assert.ok(!r.ok && r.status === 503, JSON.stringify(r));
  assert.equal(sent("/domains").filter((c) => c.method === "POST").length, 0);
  assert.equal(await getMailDomain(env.DB, "c1", "acme.com"), null, "no claim left");
});

await test("EU: the shared address goes out from the EU twin, Reply-To the shared one; env unset, a company outside the EU and an own domain as before", async () => {
  const send = async (envExtra: Record<string, unknown>, companyId = "c1", slug = "acme", to = "a@customer.example") => {
    calls = [];
    const c = companySql();
    const out = await sendCompanyEmail({ sql: c.sql, resendApiKey: "re_test", companySlug: slug, companyName: "Acme", db: envExtra.DB as D1Database, companyId, env: envExtra }, { to, subject: "Hi", body: "Hello" });
    assert.ok("sent" in out, JSON.stringify(out));
    return { mail: sent("/emails")[0].body, stored: (c.db.prepare(`SELECT from_addr FROM email WHERE origin = 'sent'`).get() as any).from_addr };
  };
  reset();
  const db = euDb(["c1"]);
  const DB = fakeD1(db);
  let got = await send({ DB, RESEND_EU_DOMAINS: TWINS });
  assert.equal(got.mail.from, "Acme <acme@eu.openpolsia.app>");
  assert.equal(got.mail.reply_to, "acme@openpolsia.app", "replies reach the inbox (Cloudflare Email Routing)");
  assert.equal(got.stored, "acme@eu.openpolsia.app", "the address it really went out from");
  // Off: as before, and no region read
  let regionReads = 0;
  const counting = { ...DB, prepare: (q: string) => ((regionReads += /region/.test(q) ? 1 : 0), DB.prepare(q)) } as D1Database;
  resetCompanyRegions();
  got = await send({ DB: counting, RESEND_EU_DOMAINS: "" });
  assert.equal(got.mail.from, "Acme <acme@openpolsia.app>");
  assert.equal(got.mail.reply_to, undefined);
  got = await send({ DB: counting });
  assert.equal(got.mail.from, "Acme <acme@openpolsia.app>");
  assert.equal(regionReads, 0, "env unset: the region isn't looked up");
  // Outside the EU: as before
  got = await send({ DB, RESEND_EU_DOMAINS: TWINS }, "c2", "beta");
  assert.equal(got.mail.from, "Acme <beta@openpolsia.app>");
  assert.equal(got.mail.reply_to, undefined);
  // The EU company's own verified domain: from it (made in eu-west-1 itself)
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd', 'hello', 1, 'verified', 1, '2026-11-01')`).run();
  got = await send({ DB, RESEND_EU_DOMAINS: TWINS }, "c1", "acme", "b@customer.example");
  assert.equal(got.mail.from, "Acme <hello@acme.com>");
  assert.equal(got.mail.reply_to, undefined);
});

await test("EU: a Firmkit company's twin is eu.firmkit.cloud, only when that one is on", async () => {
  reset();
  const db = euDb(["c2"]);
  db.prepare(`UPDATE company SET brand = 'firmkit' WHERE id = 'c2'`).run();
  const DB = fakeD1(db);
  const from = async (twins: string) => {
    calls = [];
    const c = companySql();
    await sendCompanyEmail({ sql: c.sql, resendApiKey: "re_test", companySlug: "beta", companyName: "Beta", db: DB, companyId: "c2", env: { RESEND_EU_DOMAINS: twins } }, { to: "a@customer.example", subject: "Hi", body: "Hello" });
    const m = sent("/emails")[0].body;
    return [m.from, m.reply_to ?? null];
  };
  assert.deepEqual(await from(TWINS), ["Beta <beta@eu.firmkit.cloud>", "beta@firmkit.cloud"]);
  assert.deepEqual(await from("eu.openpolsia.app"), ["Beta <beta@firmkit.cloud>", null], "its brand's twin isn't on");
});

await test("EU: a twin Resend calls not verified: once more from <slug>@openpolsia.app", async () => {
  reset();
  const db = euDb(["c1"]);
  resendSend = (body) => (String(body.from).includes("@eu.openpolsia.app") ? { status: 403, json: { name: "validation_error", message: "The eu.openpolsia.app domain is not verified. Please, add and verify your domain." } } : null);
  const c = companySql();
  const out = await sendCompanyEmail({ sql: c.sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: fakeD1(db), companyId: "c1", env: { RESEND_EU_DOMAINS: TWINS } }, { to: "a@customer.example", subject: "Hi", body: "Hello" });
  assert.ok("sent" in out, JSON.stringify(out));
  assert.deepEqual(sent("/emails").map((m) => [m.body.from, m.body.reply_to ?? null]), [["Acme <acme@eu.openpolsia.app>", "acme@openpolsia.app"], ["Acme <acme@openpolsia.app>", null]]);
});

await test("EU: forwards and copies to the owner go out from the twin too; mail from a twin address is the company's own", async () => {
  reset();
  const db = euDb(["c1"]);
  const DB = fakeD1(db);
  const company = { id: "c1", slug: "acme" };
  assert.deepEqual(await forwardFrom(DB, company, "acme@openpolsia.app", BRANDS.openpolsia, { RESEND_EU_DOMAINS: TWINS }), { address: "acme@eu.openpolsia.app", replyTo: "acme@openpolsia.app", custom: true });
  assert.deepEqual(await forwardFrom(DB, company, "acme@openpolsia.app", BRANDS.openpolsia), { address: "acme@openpolsia.app", replyTo: null, custom: true });
  assert.ok((await ownAddresses(DB, company)).includes("acme@eu.openpolsia.app"));
  // Every company send path picks its sender through euSender
  const src = (f: string) => readFileSync(join(ROOT, f), "utf8");
  assert.equal(src("src/capabilities/email/newsletter.ts").split("await euSender(").length - 1, 2, "the newsletter's test and its batches");
  for (const f of ["src/capabilities/email/app-mail.ts", "src/capabilities/email/mail.ts", "src/capabilities/email/inbound-mail.ts"]) assert.match(src(f), /euSender\(/, f);
  assert.match(src("src/capabilities/email/owner-mail.ts"), /forwardFrom\(env\.DB, c, mail\.to, brand, env\)/);
});

await test("EU: the admin's list and move of an EU company's US-region domain (dry run first; old one deleted before the new one is made)", async () => {
  reset();
  const db = euDb(["c1"]);
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, records, created_at, verified_at) VALUES ('c1', 'acme.com', 'rd-old', 'hello', 1, 'verified', 1, ?, '2026-12-22T10:00:00Z', '2026-12-22T11:00:00Z')`).run(
    JSON.stringify(parseRecords("acme.com", { records: resendRecords(true, "verified") }))
  );
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c2', 'beta.io', 'rd-beta', 'hello', 1, 'verified', 0, '2026-11-01')`).run();
  resendList = [{ id: "rd-old", name: "acme.com", status: "verified", region: "us-east-1" }, { id: "rd-beta", name: "beta.io", status: "verified" }];
  const listed = await euMailDomains(env);
  assert.deepEqual(listed.map((d) => [d.domain, d.region, d.move]), [["acme.com", "us-east-1", true]], "only EU companies'");

  // Dry run: nothing changes at Resend or here
  calls = [];
  const dry = await moveMailDomainToEu(env, "acme.com", false);
  assert.ok(dry.ok && "dryRun" in dry && dry.receiving && dry.from === "us-east-1", JSON.stringify(dry));
  assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  assert.equal((await getMailDomain(env.DB, "c1", "acme.com"))!.status, "verified");

  // Outside the EU: refused
  const other = await moveMailDomainToEu(env, "beta.io", true);
  assert.ok(!other.ok && other.status === 409);

  // Apply: delete, then make it in eu-west-1 with the same capabilities; pending with the new records
  calls = [];
  resendCreate = (body) => ({ status: 200, json: { id: "rd-eu", name: body.name, region: body.region, status: "not_started", capabilities: body.capabilities, records: resendRecords(true, "not_started") } });
  const moved = await moveMailDomainToEu(env, "acme.com", true, Date.parse("2026-12-24T12:00:00Z"));
  assert.ok(moved.ok && "moved" in moved, JSON.stringify(moved));
  const writes = calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${new URL(c.url).pathname}`);
  assert.deepEqual(writes, ["DELETE /domains/rd-old", "POST /domains", "POST /domains/rd-eu/verify"]);
  assert.deepEqual(sent("/domains").find((c) => c.method === "POST")!.body, { name: "acme.com", region: "eu-west-1", capabilities: { sending: "enabled", receiving: "enabled" } });
  const row = (await getMailDomain(env.DB, "c1", "acme.com"))!;
  assert.deepEqual([row.resend_domain_id, row.status, row.receiving, row.is_default, row.created_at], ["rd-eu", "pending", 0, 1, "2026-12-24T12:00:00.000Z"]);
  assert.equal(await verifiedMailDomain(env.DB, "c1"), null, "the shared address meanwhile");

  // In eu-west-1 already: nothing to do
  resendList = [{ id: "rd-eu", name: "acme.com", status: "not_started", region: "eu-west-1" }];
  calls = [];
  const again = await moveMailDomainToEu(env, "acme.com", true);
  assert.ok(again.ok && "already" in again);
  assert.deepEqual(calls.map((c) => c.method), ["GET"]);
});

await test("EU: Resend refuses the new one after the delete: the row is failed (a new set-up makes it in the EU)", async () => {
  reset();
  const db = euDb(["c1"]);
  const { env } = envFor(db);
  db.prepare(`INSERT INTO mail_domain (company_id, domain, resend_domain_id, local_part, is_default, status, receiving, created_at) VALUES ('c1', 'acme.com', 'rd-old', 'hello', 1, 'verified', 0, '2026-12-22T10:00:00Z')`).run();
  resendList = [{ id: "rd-old", name: "acme.com", status: "verified" }];
  resendCreate = () => ({ status: 422, json: { name: "validation_error", message: "Invalid region" } });
  const r = await moveMailDomainToEu(env, "acme.com", true);
  assert.ok(!r.ok && r.status === 502 && /Invalid region/.test(r.error), JSON.stringify(r));
  const row = (await getMailDomain(env.DB, "c1", "acme.com"))!;
  assert.deepEqual([row.status, row.resend_domain_id, row.is_default], ["failed", null, 0]);
});
resetCompanyRegions();

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
