// Tests for who a company's email may go to (src/capabilities/email/
// outreach.ts, through sendCompanyEmail in mail.ts, inbound-mail.ts and the
// Resend webhook in app-mail.ts): no cold email. A first email or a
// follow-up to someone who never wrote or signed up is refused, through
// sendMail, a reply card or old arguments; people who wrote (authenticated,
// directly or forwarded), live Stripe buyers, confirmed subscribers and the
// company's own people get mail; people whose own mail couldn't be verified,
// sign-ups and the guest of a call too, at most 20 a day a company and 30 a
// founder, paying or not; the suppression lists (the company's, the
// founder's, the platform's: hashed, a generic refusal that still uses a
// place); someone who contacted the founder elsewhere (contactedVia): 5 a day
// a company, 10 a founder; places given back on a failed send; what earlier outreach email
// left: a "no", the opt-out link, late bounces and complaints still block; a
// plain no to mail with the link to stop, through the real inbound webhook;
// replies to both places (setReplyCopy).
// Resend is a fake fetch; Node's SQLite stands in for D1 and the companies'
// SQLite. Run: node scripts/check.mjs outreach (also in app-mail).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { MAIL_RECORD_SQL } from "../src/capabilities/email/mail-record";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { fakeStorage } from "./app-fakes";
import worker from "../src/worker";
import { CompanyDO } from "../src/platform/company-do";
import { DAILY_EMAIL_LIMIT, MAIL_QUOTA_TABLE_SQL, replyCopyOn, sendCompanyEmail, setReplyCopy, verifiedMailDomains, type MailSender } from "../src/capabilities/email/mail";
import {
  COLD_MAIL_REFUSAL,
  CONTACTED_VIA_HINT,
  ELSEWHERE_LIMITS,
  UNPROVEN_LIMITS,
  addressHash,
  backfillLegacyContacts,
  ensureOutreach,
  forgetStripeContacts,
  LEGACY_BEFORE,
  recordStripeContact,
  stripeCustomer,
  stripeLostRefs,
  blockForFounder,
  handleOutreachOptOut,
  markSaidNo,
  optOutUrl,
  outreachEvent,
  asksToStop,
  readStop,
  outreachInbound,
  outreachSuppress,
  platformListAdmin,
  pruneOutreach,
  recordContact,
  stripeCustomerEmail,
  type OutreachEvent
} from "../src/capabilities/email/outreach";
import { handleOutboundEvent, parseAppEmail } from "../src/capabilities/email/app-mail";
import { CARD_TABLE_SQL, decideCard, draftReply, editCard, isAutomatedEmail, tellOutreachCards } from "../src/platform/cards";
import { forgetPaidAccounts } from "../src/platform/paid-limits";
import { companyAddress } from "../src/platform/hosts";
import { fromAuthenticated, handleInboundMail, type InboundMail } from "../src/capabilities/email/inbound-mail";
import { htmlToText } from "../src/capabilities/email/html-text";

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
const SECRET = "outreach-test-secret";
const HASH_KEY = "outreach-hash-key";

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
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())) } as unknown as D1Database;
}

/** As company-do.ts stores inbound mail: person is needs_reply as it arrived */
function PERSON_TRIGGER(db: DatabaseSync) {
  db.exec(`CREATE TRIGGER email_person AFTER INSERT ON email WHEN NEW.person IS NULL BEGIN UPDATE email SET person = COALESCE(NEW.needs_reply, 0) WHERE id = NEW.id; END`);
}

function fakeSql(db: DatabaseSync) {
  return {
    exec(query: string, ...args: any[]) {
      const st = db.prepare(query);
      if (/^\s*select\b/i.test(query) || /\breturning\b/i.test(query)) {
        const rows = st.all(...args);
        return Object.assign(rows, { toArray: () => rows });
      }
      st.run(...args);
      return [];
    }
  };
}

// --- Resend ---
const resend: { calls: any[]; status: number; idem: (string | null)[] } = { calls: [], status: 200, idem: [] };
/** Inbound email by id (Resend's receiving API) */
const received = new Map<string, any>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const got = req.url.match(/^https:\/\/api\.resend\.com\/emails\/receiving\/(.+)$/);
  if (got) return Response.json(received.get(got[1]));
  if (new URL(req.url).hostname === "api.resend.com") {
    resend.calls.push(JSON.parse(await req.text()));
    resend.idem.push(req.headers.get("idempotency-key"));
    if (resend.status !== 200) return Response.json({ message: "refused" }, { status: resend.status });
    return Response.json({ id: `re_${resend.calls.length}` });
  }
  return realFetch(input as any, init);
}) as typeof fetch;

/** D1 (the platform's lists, owners, caps) and companies, each with its
 *  SQLite, a sender as the tools build it, and a fake DO namespace whose
 *  stubs run the company DO's outreach part. c1 and c3 are one founder's
 *  (u1), c2 another's. */
function setup(env: Record<string, string> = {}) {
  resend.calls = [];
  resend.idem = [];
  resend.status = 200;
  forgetPaidAccounts();
  const main = new DatabaseSync(":memory:");
  main.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, created_at TEXT, brand TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE company_member (company_id TEXT, user_id TEXT, role TEXT);
  `);
  for (const m of ["0026_mail_domain", "0064_mail_domains", "0053_app_mail", "0066_outreach"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  main.prepare(`INSERT INTO "user" (id, email, name) VALUES ('u1', 'founder@acme.example', 'Founder'), ('u2', 'other@beta.example', 'Other')`).run();
  main.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', '2026-01-01'), ('c3', 'u1', 'Acme Two', 'acme-two', '2026-01-01'), ('c2', 'u2', 'Beta', 'beta', '2026-01-01')`).run();
  const DB = fakeD1(main);
  const workerEnv: any = { DB, BETTER_AUTH_SECRET: SECRET, OUTREACH_HASH_KEY: HASH_KEY, RESEND_API_KEY: "re_test", ...env };
  const companies: Record<string, { co: DatabaseSync; sql: any; sender: MailSender }> = {};
  for (const id of ["c1", "c2", "c3"]) {
    const co = new DatabaseSync(":memory:");
    co.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, reply_to TEXT, origin TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, created_at TEXT, outreach TEXT, auth TEXT, person INTEGER)`);
    PERSON_TRIGGER(co);
    co.exec(MAIL_QUOTA_TABLE_SQL);
    co.exec(MAIL_RECORD_SQL);
    const sql = fakeSql(co);
    companies[id] = { co, sql, sender: { sql, resendApiKey: "re_test", companySlug: id === "c1" ? "acme" : id, companyName: "Acme", db: DB, companyId: id, env: workerEnv } };
  }
  const events: OutreachEvent[] = [];
  const optOuts: string[] = [];
  workerEnv.COMPANY_DO = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      outreachEvent: async (ev: OutreachEvent) => {
        events.push(ev);
        const out = outreachEvent(companies[id].sql, ev);
        if (out.block) await blockForFounder(workerEnv, id, out.block.address, out.block.reason);
        return { ok: true };
      },
      companyMailEvent: async () => ({ ok: true }),
      outreachOptOut: async (address: string) => {
        optOuts.push(address);
        outreachSuppress(companies[id].sql, address, "optout");
        await blockForFounder(workerEnv, id, address, "optout");
        return { ok: true };
      },
      outreachContact: async (address: string, source: "forward" | "stripe") => {
        recordContact(companies[id].sql, address, source);
        return { ok: true };
      },
      // inbound-mail.ts stores mail through the DO's fetch (company-do.ts POST /emails)
      fetch: async (req: Request) => {
        stored.push({ company: id, body: await req.json() });
        return Response.json({ id: `in-${stored.length}` });
      }
    })
  };
  const stored: { company: string; body: any }[] = [];
  const c = companies.c1;
  // An authenticated person wrote (what company-do.ts records from inbound mail)
  const wrote = (from: string, at = new Date().toISOString(), co = c) => recordContact(co.sql, from, "mail", at);
  const send = (to: string, extra: Record<string, unknown> = {}, co = c) => sendCompanyEmail(co.sender, { to, subject: "Hello", body: "A personal note.", ...extra });
  const quota = (co = c) => co.co.exec(`DELETE FROM mail_quota`);
  return { main, DB, workerEnv, companies, c, wrote, send, quota, events, optOuts, stored };
}

const r = (x: any) => x as any;
const isCold = (x: any) => String(r(x).error || "").startsWith(COLD_MAIL_REFUSAL);
const cold = (x: any, what?: string) => assert.ok(isCold(x), `${what || "refused as cold"}: ${JSON.stringify(x)}`);
/** An unproven send: it went, with the places it took and gave */
const places = (t: ReturnType<typeof setup>, co = t.c) => Number((co.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'unproven'`).get() as any)?.n || 0);
const founderPlaces = (t: ReturnType<typeof setup>) => Number((t.main.prepare(`SELECT n FROM daily_cap WHERE kind = 'mail_unproven:u1'`).get() as any)?.n || 0);
/** An inbound email as the company stores it, without proof of who wrote it */
let seq = 0;
const inbox = (co: DatabaseSync, from: string, o: { replyTo?: string; person?: number; at?: string; body?: string } = {}) =>
  co
    .prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, reply_to, origin, needs_reply, created_at) VALUES (?, 'Question', ?, ?, 'acme@openpolsia.app', ?, 'external', ?, ?)`)
    .run(`in${++seq}`, o.body || "Hi", from, o.replyTo || null, o.person ?? 1, o.at || new Date().toISOString());
/** What an outreach email sent before December 2026 left in the company */
const earlierOutreach = (sql: any, address: string, ago = 86400_000) => {
  ensureOutreach(sql);
  sql.exec("INSERT INTO outreach_sent (address, at, email_id, resend_id, status) VALUES (?, ?, ?, ?, 'sent')", address, Date.now() - ago, `em-${address}`, `re-${address}`);
};

/** c1 sends from its own verified domain acme.com (its MX elsewhere: not receiving here) */
function ownDomain(t: ReturnType<typeof setup>, receiving = 0) {
  t.main.prepare(`INSERT INTO mail_domain (domain, company_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES ('acme.com', 'c1', 'hello', 1, 'verified', ?, '2026-11-01', '2026-11-01')`).run(receiving);
}

await test("no cold email: a stranger is refused, once and again, also with the old outreach and followUpOf arguments, from an own domain, for a paying company, or after earlier outreach; nothing is sent or counted", async () => {
  const t = setup();
  cold(await t.send("prospect@business.example"));
  assert.equal(r(await t.send("prospect@business.example")).error, COLD_MAIL_REFUSAL);
  cold(await t.send("prospect@business.example", { outreach: true }));
  // Someone who got an outreach email before: no follow-up either
  earlierOutreach(t.c.sql, "before@business.example");
  cold(await t.send("before@business.example", { followUpOf: "em-before@business.example" }));
  // An own domain and a payment change nothing
  ownDomain(t);
  t.main.exec(`CREATE TABLE wallet_ledger (id INTEGER PRIMARY KEY, user_id TEXT, kind TEXT, amount_micros INTEGER, stripe_id TEXT, created_at TEXT)`);
  t.main.prepare(`INSERT INTO wallet_ledger VALUES (1, 'u1', 'topup', 10000000, 'pi_w1', '2026-12-01')`).run();
  cold(await t.send("prospect@business.example", { from: "lisa@acme.com" }));
  assert.equal(resend.calls.length, 0);
  assert.equal(t.c.co.prepare(`SELECT COUNT(*) AS n FROM email WHERE origin = 'sent'`).get()!.n, 0);
  assert.equal(t.c.co.prepare(`SELECT COALESCE(SUM(n), 0) AS n FROM mail_quota`).get()!.n, 0);
  assert.equal(t.main.prepare(`SELECT COUNT(*) AS n FROM daily_cap`).get()!.n, 0);
  assert.equal(t.main.prepare(`SELECT COUNT(*) AS n FROM outreach_first`).get()!.n, 0, "no new rows in the first-contact list");
  // The tool takes no outreach arguments
  const { mailTools } = await import("../src/mcp/tools/mail");
  const tools = mailTools({ ...t.c.sender, companyId: "c1", sql: t.c.sql } as any) as any;
  assert.equal((await tools.sendMail.execute({ to: "prospect@business.example", subject: "Hi", body: "Hi" }, {} as any)).error, `${COLD_MAIL_REFUSAL} ${CONTACTED_VIA_HINT}`, "the AI also hears what to do");
  assert.deepEqual(Object.keys(tools.sendMail.inputSchema.shape).sort(), ["body", "contactedVia", "from", "subject", "to"]);
  assert.match(tools.sendMail.description, /No cold email/);
});

await test("B1/B2: an authenticated person who wrote is known; an unauthenticated From or a Reply-To counts as not proven (limited), an auto-reply not at all", async () => {
  const t = setup();
  // An inbound mail stored without proof: its From or Reply-To (a contact
  // form) can be answered, from the small daily limit
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, reply_to, origin, needs_reply, created_at) VALUES ('x', 'Hi', 'Hi', 'founder-alt@gmail.com', 'acme@openpolsia.app', 'victim@prospect.example', 'external', 1, ?)`).run(new Date().toISOString());
  assert.equal(r(await t.send("victim@prospect.example")).sent, true, "a Reply-To");
  assert.equal(r(await t.send("founder-alt+x@googlemail.com")).sent, true, "an unproven From, by key");
  assert.equal(places(t), 2);
  assert.equal(founderPlaces(t), 2);
  assert.equal(resend.calls.at(-1).text, "A personal note.", "an answer: no opt-out line");
  assert.equal(resend.calls.at(-1).headers, undefined);
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('y', 'Out of office', 'Away', 'ooo@prospect.example', 'acme@openpolsia.app', 'external', 0, ?)`).run(new Date().toISOString());
  cold(await t.send("ooo@prospect.example"), "an auto-reply");
  inbox(t.c.co, "long.ago@prospect.example", { at: new Date(Date.now() - (UNPROVEN_LIMITS.wroteDays + 1) * 86400_000).toISOString() });
  cold(await t.send("long.ago@prospect.example"), "an unproven mail from too long ago");
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('s', 'Hi', 'Hi', 'sender@prospect.example', 'x@x.example', 'sent', 1, ?)`).run(new Date().toISOString());
  cold(await t.send("sender@prospect.example"), "only mail from outside counts");
  cold(await t.send("other@prospect.example"), "another address at the same domain");
  // A recorded authenticated mail: known, by its key (case, dots, +tag)
  t.wrote("John.Doe@gmail.com");
  const known = r(await t.send("johndoe+x@googlemail.com"));
  assert.equal(known.sent, true);
  assert.equal(places(t), 2, "known: takes no place of the small limit");
  assert.equal(resend.calls.at(-1).text, "A personal note.");

  // What inbound-mail.ts stores: contact only for an authenticated person
  const mail = (over: Partial<InboundMail> & { h?: Record<string, string> } = {}): InboundMail => {
    const h = { ...(over.h || {}) };
    return {
      from: "Jane <jane@shop.example>",
      fromHeaders: ["Jane <jane@shop.example>"],
      envelopeFrom: "jane@shop.example",
      to: "acme@openpolsia.app",
      subject: "Question",
      text: "Hi",
      headers: { get: (n: string) => h[n.toLowerCase()] ?? null },
      messageId: "<m@x>",
      references: "",
      authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
      resendFrom: "Jane <jane@shop.example>",
      ...over
    };
  };
  const store = async (m: InboundMail) => {
    await handleInboundMail({ DB: t.DB, COMPANY_DO: t.workerEnv.COMPANY_DO } as any, { id: "c1", slug: "acme", user_id: "u1" }, m);
    return t.stored.at(-1)!.body;
  };
  assert.equal((await store(mail())).contact, "jane@shop.example");
  assert.equal((await store(mail())).auth, "spf=pass dkim=pass dmarc=pass");
  // Reply-To never counts: the From does, when authenticated
  assert.equal((await store(mail({ h: { "reply-to": "victim@prospect.example" } }))).contact, "jane@shop.example");
  // Forged From (no DKIM, DMARC none, SPF for another domain): nobody
  assert.equal((await store(mail({ envelopeFrom: "x@attacker.example", authentication: { spf: "pass", dkim: "fail", dmarc: "none" } }))).contact, undefined);
  // Through Resend SPF never counts (the Return-Path can be the sender's own
  // choice), even at the From domain; nor DKIM alone (Resend never documents a pass as aligned): only DMARC pass
  assert.equal((await store(mail({ envelopeFrom: "bounce@shop.example", authentication: { spf: "pass", dkim: "none", dmarc: "none" } }))).contact, undefined);
  assert.equal((await store(mail({ envelopeFrom: "x@attacker.example", authentication: { spf: "pass", dkim: "pass", dmarc: "none" } }))).contact, undefined);
  assert.equal((await store(mail({ authentication: { spf: "pass", dkim: "pass", dmarc: "fail" } }))).contact, undefined);
  // Two From headers, or Resend's own from another address: nobody
  assert.equal((await store(mail({ fromHeaders: ["jane@shop.example", "x@y.example"] }))).contact, undefined);
  assert.equal((await store(mail({ resendFrom: "boss@shop.example" }))).contact, undefined);
  // An auto-reply, authenticated: not a person
  assert.equal((await store(mail({ h: { "auto-submitted": "auto-replied" } }))).contact, undefined);
  // The founder's own mail: not a contact (the founder is never outreach anyway)
  // Cloudflare's path: both of its topmost results must pass for the From domain
  const cf = (ar: string | null, arc: string | null) => mail({ authentication: undefined, resendFrom: undefined, cloudflareAuth: { ar, arc } });
  const ok = "mx.cloudflare.net; dkim=pass header.d=shop.example header.s=s1; spf=fail smtp.mailfrom=x@other.example; dmarc=none header.from=shop.example";
  assert.equal(fromAuthenticated(cf(ok, `i=1; ${ok}`)), "jane@shop.example");
  assert.equal(fromAuthenticated(cf(ok, null)), "");
  const other = "mx.cloudflare.net; dkim=pass header.d=attacker.example; dmarc=none header.from=shop.example";
  assert.equal(fromAuthenticated(cf(other, `i=1; ${other}`)), "", "DKIM for another domain");
  const fake = "evil.example; dmarc=pass header.from=shop.example";
  assert.equal(fromAuthenticated(cf(fake, `i=1; ${fake}`)), "", "not Cloudflare's results");
});

await test("B3 known: only a live buyer who paid (not a Customer, a setup checkout, an unpaid invoice), a confirmed subscriber; not app email or anything the agent writes", async () => {
  const t = setup();
  const e = (type: string, object: Record<string, unknown>) => stripeCustomerEmail({ type, data: { object: { id: "obj_1", ...object } } });
  assert.equal(e("checkout.session.completed", { payment_status: "paid", amount_total: 1500, customer_details: { email: "Buyer@Shop.example" } }), "buyer@shop.example");
  assert.equal(e("checkout.session.completed", { mode: "setup", payment_status: "no_payment_required", amount_total: 0, customer_details: { email: "v3@prospect.example" } }), "");
  assert.equal(e("checkout.session.completed", { payment_status: "unpaid", amount_total: 1500, customer_details: { email: "v@prospect.example" } }), "");
  assert.equal(e("charge.succeeded", { paid: true, status: "succeeded", amount: 500, billing_details: { email: null }, receipt_email: "r@x.example" }), "r@x.example");
  assert.equal(e("charge.succeeded", { paid: true, status: "succeeded", amount: 0, receipt_email: "zero@x.example" }), "");
  assert.equal(e("payment_intent.succeeded", { amount_received: 900, receipt_email: "pi@x.example" }), "pi@x.example");
  assert.equal(e("payment_intent.succeeded", { amount_received: 0, receipt_email: "pi0@x.example" }), "");
  assert.equal(e("invoice.paid", { amount_paid: 2500, customer_email: "paid@client.example" }), "paid@client.example");
  assert.equal(e("invoice.paid", { amount_paid: 0, customer_email: "free@client.example" }), "");
  // Anything an agent's or app's API call makes, no money moving: nobody
  assert.equal(e("customer.created", { email: "victim@prospect.example" }), "");
  assert.equal(e("customer.updated", { email: "victim@prospect.example" }), "");
  assert.equal(e("invoice.finalized", { amount_paid: 0, customer_email: "v4@prospect.example" }), "");
  assert.equal(e("product.created", { email: "x@y.example" }), "");
  recordContact(t.c.sql, "new@client.example", "stripe");
  assert.equal(r(await t.send("new@client.example")).sent, true, "an invoice to a new customer");
  assert.equal(resend.calls.at(-1).text, "A personal note.");
  t.c.co.exec(`CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT)`);
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'sub@gmail.com', 'confirmed'), ('production', 'gone@x.example', 'unsubscribed'), ('preview', 'test@x.example', 'confirmed')`).run();
  assert.equal(r(await t.send("s.u.b+news@gmail.com")).sent, true);
  assert.match(r(await t.send("gone@x.example")).error, /unsubscribed from this company's email/);
  cold(await t.send("test@x.example"), "a preview's sign-up");
  t.c.co.exec(`CREATE TABLE app_email (env TEXT, to_addr TEXT, status TEXT)`);
  t.c.co.prepare(`INSERT INTO app_email VALUES ('production', 'emailed@x.example', 'delivered')`).run();
  cold(await t.send("emailed@x.example"), "the apps emailing someone doesn't make them known");
  assert.equal(places(t), 0);
});

await test("an invoice marked as paid (maybe outside Stripe, for free) proves nobody: 20 a day like a refund; the charge of a real payment does", async () => {
  const t = setup();
  const of = (type: string, object: Record<string, unknown>) => stripeCustomer({ type, data: { object } })!;
  // Stripe's version since 2025-03-31: no payment_intent and no paid_out_of_band on the invoice
  const marked = (i: number) => of("invoice.paid", { id: `in_${i}`, object: "invoice", status: "paid", amount_paid: 100, customer_email: `s${i}@prospect.example` });
  assert.deepEqual(marked(0), { email: "s0@prospect.example", ref: "in_0", source: "invoice" });
  for (let i = 0; i <= UNPROVEN_LIMITS.daily; i++) recordContact(t.c.sql, marked(i).email, "invoice");
  for (let i = 0; i < UNPROVEN_LIMITS.daily; i++) assert.equal(r(await t.send(`s${i}@prospect.example`)).sent, true, `s${i}`);
  assert.equal(places(t), UNPROVEN_LIMITS.daily);
  const over = r(await t.send(`s${UNPROVEN_LIMITS.daily}@prospect.example`));
  assert.ok(!over.sent && over.error, "the 21st");
  assert.equal(t.c.co.prepare(`SELECT COUNT(*) AS n FROM mail_contact WHERE source = 'stripe'`).get()!.n, 0);
  // The same person's charge: known, whatever the order
  const paid = of("charge.succeeded", { id: "ch_1", paid: true, status: "succeeded", amount: 100, payment_intent: "pi_1", billing_details: { email: `s${UNPROVEN_LIMITS.daily}@prospect.example` } });
  assert.equal(paid.source, "stripe");
  recordStripeContact(t.c.sql, paid.email, paid.ref);
  t.quota();
  assert.equal(r(await t.send(paid.email)).sent, true);
  assert.equal(places(t), 0);
  t.c.co.prepare(`UPDATE mail_contact SET at = ? WHERE source = 'invoice'`).run(new Date(Date.now() - (UNPROVEN_LIMITS.wroteDays + 1) * 86400_000).toISOString());
  t.quota();
  cold(await t.send("s1@prospect.example"), "91 days later");
});

await test("the company's own people always get mail: its DNS-verified domains, the founder, its members, confirmed colleagues; not the shared apps domain or what the agent alone made", async () => {
  const t = setup();
  const refused = async (to: string) => {
    t.quota();
    const out = r(await t.send(to));
    assert.ok(out.sent || isCold(out), `${to}: ${out.error}`);
    return !out.sent;
  };
  const ins = t.main.prepare(`INSERT INTO mail_domain (domain, company_id, local_part, status, created_at) VALUES (?, ?, 'hello', ?, '2026-11-01')`);
  ins.run("acme.com", "c1", "verified");
  ins.run("pending.example", "c1", "pending");
  ins.run("beta.example", "c2", "verified");
  assert.equal(await refused("sales@acme.com"), false);
  assert.equal(await refused("ceo@pending.example"), true, "an unverified domain is anyone's");
  assert.equal(await refused("ceo@beta.example"), true, "another company's domain");
  assert.equal(await refused("acme@openpolsia.app"), true, "the shared apps domain exempts nobody");
  assert.equal(await refused("Founder+x@acme.example"), false);
  assert.equal(await refused("other@beta.example"), true, "another founder");
  t.main.prepare(`INSERT INTO company_member VALUES ('c1', 'u2', 'member')`).run();
  assert.equal(await refused("other@beta.example"), false, "a member of the company");
  assert.equal(places(t), 0);
  t.main.exec(`CREATE TABLE social_invite (id TEXT, company_id TEXT, email TEXT, email_verified_at INTEGER, revoked_at INTEGER)`);
  t.main.exec(`CREATE TABLE social_account (company_id TEXT, owner_kind TEXT, owner_email TEXT, email_verified_at INTEGER)`);
  t.main.prepare(`INSERT INTO social_invite VALUES ('i1', 'c1', 'typed@colleague.example', NULL, NULL), ('i2', 'c1', 'Sam@Colleague.example', 1, NULL), ('i3', 'c1', 'gone@colleague.example', 1, 5), ('i4', 'c2', 'other@colleague.example', 1, NULL)`).run();
  t.main.prepare(`INSERT INTO social_account VALUES ('c1', 'colleague', 'kim@colleague.example', 1), ('c1', 'colleague', 'unproven@colleague.example', NULL)`).run();
  assert.equal(await refused("typed@colleague.example"), true, "an invite the agent made, not confirmed");
  assert.equal(await refused("sam@colleague.example"), false);
  assert.equal(await refused("gone@colleague.example"), true, "a revoked invite");
  assert.equal(await refused("other@colleague.example"), true, "another company's colleague");
  assert.equal(await refused("kim@colleague.example"), false);
  assert.equal(await refused("unproven@colleague.example"), true);
});

await test("sign-ups OpenPolsia stored (the static site's form, an unconfirmed newsletter box): mail with a link to stop and one-click headers; not after they bounced or while the breaker is on; a sign-up of a preview doesn't count", async () => {
  const t = setup();
  t.c.co.exec(`CREATE TABLE static_signup (id INTEGER PRIMARY KEY, app TEXT, env TEXT, email TEXT)`);
  t.c.co.prepare(`INSERT INTO static_signup (app, env, email) VALUES ('site', 'production', 'New.Person@Googlemail.com'), ('site', 'preview', 'test@x.example'), ('site', 'production', 'bounced@x.example')`).run();
  t.c.co.exec(`CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT)`);
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'pend@x.example', 'pending')`).run();
  t.c.co.exec(`CREATE TABLE app_mail_suppression (address TEXT PRIMARY KEY, reason TEXT, app TEXT, at TEXT)`);
  t.c.co.prepare(`INSERT INTO app_mail_suppression VALUES ('bounced@x.example', 'bounced', 'site', '2026-01-01')`).run();
  const out = r(await t.send("newperson@gmail.com"));
  assert.equal(out.sent, true);
  assert.match(out.note, /added a link/);
  const url = await optOutUrl(SECRET, "c1", "newperson@gmail.com");
  assert.equal(resend.calls[0].text, `A personal note.\n\n--\nNo more email from us: ${url}`);
  assert.equal(resend.calls[0].html, undefined, "plain text only");
  assert.deepEqual(resend.calls[0].headers, { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  assert.deepEqual(resend.calls[0].tags, [
    { name: "op_company", value: "c1" },
    { name: "op_kind", value: "mail" }
  ]);
  assert.equal(r(await t.send("pend@x.example")).sent, true);
  assert.equal(places(t), 2);
  cold(await t.send("test@x.example"), "a preview's sign-up");
  assert.match(r(await t.send("bounced@x.example")).error, /on this company's suppression list/);
  // The link stops it
  await handleOutreachOptOut(new Request(url, { method: "POST" }), t.workerEnv);
  assert.match(r(await t.send("newperson@gmail.com")).error, /they used the opt-out link/);
  // The breaker: sign-ups wait, people who wrote don't
  t.main.prepare(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, 'now', 'test')`).run();
  assert.match(r(await t.send("pend@x.example")).error, /email to sign-ups is paused/);
  inbox(t.c.co, "asks@x.example");
  assert.equal(r(await t.send("asks@x.example")).sent, true);
  assert.equal(places(t), 3, "a refusal takes no place");
});

/** c1 (or co) to someone who contacted the founder elsewhere */
const VIA = "WhatsApp, 12 Dec, asked about prices";
const sendVia = (t: ReturnType<typeof setup>, to: string, contactedVia: string | undefined = VIA, co = t.c, body = "As promised.") =>
  sendCompanyEmail(co.sender, { to, subject: "Prices", body }, { contactedVia });
const kindPlaces = (t: ReturnType<typeof setup>, kind: string, co = t.c) => Number((co.co.prepare(`SELECT n FROM mail_quota WHERE kind = ?`).get(kind) as any)?.n || 0);
const founderVia = (t: ReturnType<typeof setup>) => Number((t.main.prepare(`SELECT n FROM daily_cap WHERE kind = 'mail_elsewhere:u1'`).get() as any)?.n || 0);
const settle = () => new Promise((res) => setTimeout(res, 5));

await test("contacted elsewhere: refused without contactedVia (or an empty one); with it sent, with the link to stop; the next one needs it again; a reply card can't use it; a known contact isn't counted; once they write they are known", async () => {
  const t = setup();
  for (const blank of [undefined, "", "  \n"]) cold(await sendCompanyEmail(t.c.sender, { to: "lead@x.example", subject: "Prices", body: "Hi" }, { contactedVia: blank }), JSON.stringify(blank));
  assert.equal(resend.calls.length, 0);
  assert.equal(t.c.co.prepare(`SELECT COALESCE(SUM(n), 0) AS n FROM mail_quota`).get()!.n, 0, "nothing counted");
  const { mailTools } = await import("../src/mcp/tools/mail");
  const tools = mailTools({ ...t.c.sender, companyId: "c1", sql: t.c.sql } as any) as any;
  const out = await tools.sendMail.execute({ to: "Lead@x.example", subject: "Prices", body: "As promised.", contactedVia: VIA }, {} as any);
  assert.equal(out.sent, true, JSON.stringify(out));
  assert.equal(out.note, "OpenPolsia added a link to stop email from the company.");
  const url = await optOutUrl(SECRET, "c1", "lead@x.example");
  assert.equal(resend.calls[0].text, `As promised.\n\n--\nNo more email from us: ${url}`);
  assert.deepEqual(resend.calls[0].headers, { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  assert.deepEqual([kindPlaces(t, "elsewhere"), kindPlaces(t, "mail"), founderVia(t), places(t)], [1, 1, 1, 0]);
  cold(await t.send("lead@x.example"), "one email makes nobody known");
  t.c.co.exec(CARD_TABLE_SQL);
  t.c.co.prepare(`INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('v', 'email_reply', 'Email', '', ?, 'pending', 'operator', '2026-12-01')`).run(JSON.stringify({ to: "lead@x.example", subject: "Hi", body: "Hi", contactedVia: VIA }));
  cold(await decideCard(t.c.sender, "v", "approve"), "a card");
  // Known already: no place, no link
  t.wrote("customer@shop.example");
  assert.equal(r(await sendVia(t, "customer@shop.example")).sent, true);
  assert.equal(resend.calls.at(-1).text, "As promised.");
  assert.equal(kindPlaces(t, "elsewhere"), 1);
  // They answer: known, without the argument and without these limits
  t.wrote("lead@x.example");
  for (let i = 0; i < UNPROVEN_LIMITS.perPerson + ELSEWHERE_LIMITS.daily; i++) assert.equal(r(await t.send("lead@x.example", { body: `answer ${i}` })).sent, true);
  assert.equal(resend.calls.at(-1).headers, undefined);
  assert.equal(kindPlaces(t, "elsewhere"), 1);
});

await test("contacted elsewhere, the limits: 5 a day per company, 10 per founder over all their companies, also when paying, 3 to one person in 7 days; a failed send gives every place back", async () => {
  const t = setup();
  t.main.exec(`CREATE TABLE wallet_ledger (id INTEGER PRIMARY KEY, user_id TEXT, kind TEXT, amount_micros INTEGER, stripe_id TEXT, ref TEXT, created_at TEXT)`);
  t.main.prepare(`INSERT INTO wallet_ledger VALUES (1, 'u1', 'topup', 10000000, 'pi_w1', 'topup:1', '2026-12-01')`).run();
  t.main.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c4', 'u1', 'Acme Three', 'acme-three', '2026-01-01')`).run();
  const c4 = { ...t.companies.c2, sender: { ...t.companies.c2.sender, companyId: "c4", companySlug: "acme-three" } };
  // Resend refuses: the company's, the founder's, the person's and the day's place come back
  resend.status = 422;
  for (let i = 0; i < 6; i++) assert.match(String(r(await sendVia(t, "v0@x.example")).error), /Failed to send/);
  resend.status = 200;
  await settle();
  assert.deepEqual([kindPlaces(t, "elsewhere"), kindPlaces(t, "to:v0@x.example"), kindPlaces(t, "mail"), founderVia(t)], [0, 0, 0, 0]);
  assert.deepEqual([ELSEWHERE_LIMITS.daily, ELSEWHERE_LIMITS.userDaily], [5, 10]);
  for (let i = 0; i < 5; i++) assert.equal(r(await sendVia(t, `v${i}@x.example`)).sent, true, `email ${i + 1}`);
  assert.equal(r(await sendVia(t, "v5@x.example")).error, "Not sent: this company already sent 5 emails today to people who made contact elsewhere, the daily limit for them. Try again tomorrow.");
  assert.equal(kindPlaces(t, "to:v5@x.example"), 0, "the person's place came back");
  inbox(t.c.co, "wrote@x.example");
  assert.equal(r(await t.send("wrote@x.example")).sent, true, "another limit than people who seem to have written");
  for (let i = 0; i < 5; i++) assert.equal(r(await sendVia(t, `w${i}@x.example`, VIA, t.companies.c3)).sent, true);
  assert.match(r(await sendVia(t, "w5@x.example", VIA, c4)).error, /10 emails went out today from all of this founder's companies to people who made contact elsewhere/);
  assert.deepEqual([kindPlaces(t, "elsewhere", c4), kindPlaces(t, "to:w5@x.example", c4), founderVia(t)], [0, 0, 10], "the company's and the person's place came back");
  assert.equal(r(await sendVia(t, "w5@x.example", VIA, t.companies.c2)).sent, true, "another founder");
  // One person, by key
  const p = setup();
  for (let i = 0; i < 3; i++) assert.equal(r(await sendVia(p, `one+${i}@x.example`, VIA, p.c, `nr ${i}`)).sent, true);
  assert.match(r(await sendVia(p, "one@x.example", VIA, p.c, "nr 3")).error, /never wrote to the company and got 3 emails from it in 7 days/);
  assert.equal(kindPlaces(p, "elsewhere"), 3, "a refusal takes no place");
  // The company's daily email limit: these places come back too
  const d = setup();
  d.c.co.prepare(`INSERT INTO mail_quota (day, kind, n) VALUES (?, 'mail', ?)`).run(new Date().toISOString().slice(0, 10), DAILY_EMAIL_LIMIT);
  assert.match(r(await sendVia(d, "v@x.example")).error, /already sent 20 emails today \(the daily limit\)/);
  await settle();
  assert.deepEqual([kindPlaces(d, "elsewhere"), kindPlaces(d, "to:v@x.example"), founderVia(d)], [0, 0, 0]);
});

await test("a later no or stop renews a block and keeps its reason: the click on the opt-out link and a complaint hold app email for longer than a no", async () => {
  const t = setup();
  const why = (a: string) => [...t.c.sql.exec("SELECT reason FROM outreach_suppression WHERE address = ?", a)].map((x: any) => x.reason)[0];
  for (const first of ["optout", "complained", "bounced", "no"] as const) {
    for (const reason of [first, "no", "stop"] as const) outreachSuppress(t.c.sql, `${first}@x.example`, reason);
    assert.equal(why(`${first}@x.example`), first);
  }
  for (const reason of ["stop", "no", "optout"] as const) {
    outreachSuppress(t.c.sql, "up@x.example", reason);
    assert.equal(why("up@x.example"), reason, "the one that holds more wins");
  }
});

await test("contacted elsewhere changes nothing for who said no, opted out, bounced, complained or unsubscribed, the platform's list, the company's pause or the breaker", async () => {
  const t = setup();
  for (const reason of ["no", "optout", "bounced", "complained"] as const) {
    outreachSuppress(t.c.sql, `${reason}@x.example`, reason);
    assert.match(r(await sendVia(t, `${reason}@x.example`)).error, /asked not to get email from this company/, reason);
  }
  await blockForFounder(t.workerEnv, "c3", "other@x.example", "no");
  assert.match(r(await sendVia(t, "other@x.example")).error, /they said no/, "a no to the founder's other company");
  t.c.co.exec(`CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT, unsubscribed_at INTEGER); CREATE TABLE app_mail_suppression (address TEXT PRIMARY KEY, reason TEXT, app TEXT, at TEXT)`);
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'gone@x.example', 'unsubscribed', ?)`).run(Date.now() - 86400_000);
  assert.match(r(await sendVia(t, "gone@x.example")).error, /unsubscribed from this company's email/);
  t.c.co.prepare(`INSERT INTO app_mail_suppression VALUES ('app@x.example', 'unsubscribed', 'site', '2026-01-01')`).run();
  assert.match(r(await sendVia(t, "app@x.example")).error, /on this company's suppression list/);
  assert.equal(kindPlaces(t, "elsewhere"), 0);
  // The link to stop in the email itself
  assert.equal(r(await sendVia(t, "lead@x.example")).sent, true);
  await handleOutreachOptOut(new Request(await optOutUrl(SECRET, "c1", "lead@x.example"), { method: "POST" }), t.workerEnv);
  assert.match(r(await sendVia(t, "lead@x.example")).error, /they used the opt-out link/);
  // The platform's list: the same refusal as ever, and it uses a place
  t.main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, 'complained', '2026-01-01')`).run(await addressHash(HASH_KEY, "listed@x.example"));
  assert.equal(r(await sendVia(t, "listed@x.example")).error, "Not sent: OpenPolsia doesn't send email to listed@x.example for this company.");
  await settle();
  assert.deepEqual([kindPlaces(t, "elsewhere"), founderVia(t)], [2, 2]);
  // The breaker and the pause
  t.main.prepare(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, 'now', 'test')`).run();
  assert.match(r(await sendVia(t, "new@x.example")).error, /email to people who made contact elsewhere is paused/);
  t.main.exec(`DELETE FROM app_mail_breaker`);
  t.c.co.exec(`CREATE TABLE app_mail_state (key TEXT PRIMARY KEY, value TEXT); INSERT INTO app_mail_state VALUES ('paused', '1')`);
  assert.match(r(await sendVia(t, "new@x.example")).error, /this company's email is paused/);
  assert.equal(kindPlaces(t, "elsewhere"), 2);
  assert.equal(resend.calls.length, 1);
});

/** The real worker and company objects, every migration; Acme (c1) and Two
 *  (c2) are u1's, Beta (c3) another founder's. Mail comes in by Resend's
 *  signed webhook at <name>@<slug>.example */
async function inboundWorld() {
  resend.calls = [];
  resend.status = 200;
  forgetPaidAccounts();
  const main = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const at = "2026-11-01T00:00:00.000Z";
  for (const u of ["u1", "u2"]) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(u, u, `${u}@founder.example`, at, at);
  const waits: Promise<unknown>[] = [];
  const objects = new Map<string, any>();
  const key = Buffer.from("a-test-signing-key-32-bytes-long!");
  const env: any = {
    DB: fakeD1(main),
    COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => objects.get(id) },
    BETTER_AUTH_URL: "https://openpolsia.com",
    BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    OUTREACH_HASH_KEY: HASH_KEY,
    RESEND_API_KEY: "re_test",
    RESEND_WEBHOOK_SECRET: "whsec_" + key.toString("base64")
  };
  const sql: Record<string, any> = {};
  const tools: Record<string, any> = {};
  const { mailTools } = await import("../src/mcp/tools/mail");
  for (const [id, user, slug] of [["c1", "u1", "acme"], ["c2", "u1", "two"], ["c3", "u2", "beta"]]) {
    main.prepare(`INSERT INTO company (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'manual', ?, 1)`).run(id, user, slug, slug, at);
    main.prepare(`INSERT INTO mail_domain (domain, company_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES (?, ?, 'hello', 1, 'verified', 1, ?, ?)`).run(`${slug}.example`, id, at, at);
    const storage = fakeStorage() as any;
    storage.kv.set("companyId", id);
    storage.kv.set("slug", slug);
    const d: any = new (class extends (CompanyDO as any) {} as any)();
    d.ctx = { storage, waitUntil: (p: Promise<unknown>) => void waits.push(p), id: { toString: () => id }, facets: {} };
    d.env = env;
    objects.set(id, d);
    await d.ensureInit();
    sql[id] = storage.sql;
    tools[id] = mailTools({ sql: storage.sql, db: env.DB, companyId: id, companySlug: slug, companyName: slug, resendApiKey: "re_test", env } as any);
  }
  let n = 0;
  const send = async (to: string, contactedVia?: string, co = "c1") => r(await tools[co].sendMail.execute({ to, subject: "Prices", body: `Mail ${++n}`, ...(contactedVia ? { contactedVia } : {}) }, {} as any));
  /** They write to the company; what it keeps of it */
  const write = async (from: string, text: string, headers: Record<string, string> = {}, dmarc = "pass") => {
    await new Promise((res) => setTimeout(res, 3)); // (after the last email or block)
    const id = `in-${++n}`;
    received.set(id, {
      object: "email", id, to: ["hello@acme.example"], from, subject: "Re: Prices", text, html: null,
      headers: { from: `Someone <${from}>`, "return-path": `<${from}>`, "message-id": `<${id}@mail.example>`, ...headers },
      message_id: `<${id}@mail.example>`,
      authentication: { spf: "pass", dkim: "pass", dmarc }
    });
    const body = JSON.stringify({ type: "email.received", data: { email_id: id, from, to: ["hello@acme.example"], cc: [] } });
    const ts = Math.floor(Date.now() / 1000);
    const res = await worker.fetch(
      new Request("https://openpolsia.com/webhooks/resend-inbound", {
        method: "POST",
        headers: { "svix-id": `msg_${id}`, "svix-timestamp": String(ts), "svix-signature": "v1," + createHmac("sha256", key).update(`msg_${id}.${ts}.${body}`).digest("base64") },
        body
      }),
      env,
      { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException: () => {} } as any
    );
    assert.deepEqual([res.status, await res.json()], [200, { ok: true }]);
    await Promise.all(waits.splice(0).map((p) => p.catch(() => {})));
    await new Promise((res) => setTimeout(res, 3));
    const kept = [...sql.c1.exec("SELECT outreach, needs_reply FROM email WHERE body = ? ORDER BY rowid DESC LIMIT 1", text)][0] as any;
    return kept && { outreach: kept.outreach, needs_reply: kept.needs_reply };
  };
  return { main, env, sql, tools, send, write, objects };
}
const STOPPED = /asked not to get email from this company \(they answered with a stop/;

await test("a clear stop: the whole answer, with a greeting, a sign-off and the quote of the usual mail programs; never a plain no, a longer answer or where it isn't clear what they wrote", () => {
  const quote = "> As promised.\n>\n> --\n> No more email from us: https://openpolsia.com/outreach/no?c=c1";
  const stops = [
    "STOP", "  Stop!! ", "Please stop.", "Unsubscribe, thanks", "Please take me off your list", "Don't email me", "Afmelden aub", "Bitte abmelden", "Désabonner svp", "Darme de baja, por favor",
    "Hi Acme,\n\nStop emailing me.\n\nKind regards,\nJane Doe\nCEO Shop BV", "STOP\nGroeten, Jan", "Stop\nMet vriendelijke groet,\nJan de Vries", "Stop\n\nSent from my iPhone", "Stop\n\n--\nJane Doe\n+31 6 1234, call me",
    // Gmail: English in one line and wrapped, Dutch, German, French; Apple Mail in Dutch
    "STOP\n\nOn Sun, 13 Dec 2026 at 10:00, Acme <hi@acme.example> wrote:\n" + quote,
    "STOP\r\n\r\nOn Sun, Dec 13, 2026 at 10:00 AM Acme <hi@acme.example>\r\nwrote:\r\n\r\n" + quote,
    "Afmelden\n\nOp zo 13 dec 2026 om 10:00 schreef Acme <hi@acme.example>:\n\n" + quote,
    "Abmelden\n\nAm So., 13. Dez. 2026 um 10:00 Uhr schrieb Acme <\nhi@acme.example>:\n\n" + quote,
    "Stop\n\nLe dim. 13 déc. 2026 à 10:00, Acme <hi@acme.example> a écrit :\n\n" + quote,
    "Stop\n\nOp 13 dec 2026, om 10:00 heeft Acme <hi@acme.example> het volgende geschreven:\n\n" + quote,
    // Outlook
    "STOP\n\n________________________________\nFrom: Acme <hi@acme.example>\nSent: Sunday", "STOP\n\nVan: Acme <hi@acme.example>\nVerzonden: zondag\nAan: x", "Stop\n-----Oorspronkelijk bericht-----\nVan: Acme",
    // Under the quote
    quote + "\n\nSTOP", "On Sun, 13 Dec 2026, Acme <hi@acme.example> wrote:\n" + quote + "\n\nSTOP\nJane",
    htmlToText('<div>STOP</div><br><div class="gmail_quote"><div>Op zo 13 dec 2026 schreef Acme &lt;hi@acme.example&gt;:<br></div><blockquote>Hello</blockquote></div>')
  ];
  for (const s of stops) assert.ok(asksToStop("Re: Hello", s), s);
  for (const body of ["", "(empty)"]) assert.deepEqual([asksToStop("Unsubscribe", body), asksToStop("Re: Stop", body)], [true, false]);
  const others = [
    "No", "Nee", "No thanks", "No.\n\nSent from my iPhone", "Nee dank je\n\nGroeten, Jan", "Not interested", "Nein danke", "Baja", "Nee hoor, prima zo!",
    "Stop maar op maandag", "Stop\nmaar op maandag graag", "Stop?", "Stop\nOr can you call me?", "Please don't stop", "I can't unsubscribe from Netflix", "Stop\nThanks, but do send the invoice",
    quote, quote + "\n\nYes please!", "Yes please\n\nOn Sun, 13 Dec 2026, Acme wrote:\n> stop", "STOP\n\nOn Sun, 13 Dec 2026, Acme wrote:\n" + quote + "\n\nBut the newsletter is fine",
    "Stop\nAm Montag gerne wieder\nAm So., 13. Dez. 2026 schrieb Acme <hi@acme.example>:\n" + quote,
    // Quoted without ">": what is theirs isn't clear
    "On Sun, 13 Dec 2026, Acme wrote:\nShall we go on?\n\nSTOP", "Je kunt altijd antwoorden met:\nSTOP"
  ];
  for (const s of others) assert.ok(!asksToStop("Re: Hello", s), s);
});

await test("a clear stop, through the inbound webhook: blocks them for the company and the founder's others, known or not, again after they were blocked; a later ordinary email lifts it; a plain no is an answer", async () => {
  const w = await inboundWorld();
  assert.equal((await w.send("lead@x.example", VIA)).sent, true);
  assert.deepEqual(await w.write("lead@x.example", "STOP"), { outreach: "said_no", needs_reply: 1 }, "still shown to the founder");
  assert.match((await w.send("lead@x.example")).error, STOPPED);
  assert.match((await w.send("lead@x.example", VIA)).error, STOPPED);
  assert.match((await w.send("lead@x.example", VIA, "c2")).error, STOPPED, "the founder's other company");
  assert.equal((await w.send("lead@x.example", VIA, "c3")).sent, true, "another founder");
  await w.write("lead@x.example", "Stop!");
  assert.match((await w.send("lead@x.example")).error, STOPPED, "a second stop isn't writing again");
  // They write again themselves; a plain no in the conversation is only an answer
  await w.write("lead@x.example", "I changed my mind, what does it cost?");
  assert.equal((await w.send("lead@x.example")).sent, true);
  for (const no of ["No", "Nee", "No thanks"]) {
    assert.deepEqual(await w.write("lead@x.example", no), { outreach: null, needs_reply: 1 });
    assert.equal((await w.send("lead@x.example")).sent, true, no);
  }
  w.sql.c1.exec(`DELETE FROM mail_quota`);

  // Answered, clicked the link to stop, then mailed STOP
  assert.equal((await w.send("link@x.example", VIA)).sent, true);
  await w.write("link@x.example", "Thanks, tell me more");
  await w.objects.get("c1").outreachOptOut("link@x.example");
  await w.write("link@x.example", "STOP");
  assert.match((await w.send("link@x.example")).error, /they used the opt-out link/, "the link's own block stays");
  // Known, the AI marked saidNo, then mailed STOP
  await w.write("known@x.example", "Hi, what does it cost?");
  await w.write("known@x.example", "Please leave me alone from now on");
  const id = ([...w.sql.c1.exec("SELECT id FROM email WHERE body LIKE 'Please leave%'")][0] as any).id;
  assert.equal((await w.tools.c1.markNoReply.execute({ emailId: id, saidNo: true }, {} as any)).saidNo, true);
  await w.write("known@x.example", "STOP");
  assert.match((await w.send("known@x.example")).error, /they said no/);

  // Not a person's, or not proven and never sent the link: nothing. Not proven, but sent the link: blocked
  assert.equal((await w.send("away@x.example", VIA)).sent, true);
  assert.deepEqual(await w.write("away@x.example", "stop", { "auto-submitted": "auto-replied" }), { outreach: null, needs_reply: 0 });
  assert.equal((await w.send("away@x.example", VIA)).sent, true);
  await w.write("customer@x.example", "Hi, what does it cost?");
  assert.deepEqual(await w.write("customer@x.example", "STOP", {}, "fail"), { outreach: null, needs_reply: 1 });
  assert.equal((await w.send("customer@x.example")).sent, true);
  assert.deepEqual(await w.write("away@x.example", "STOP", {}, "none"), { outreach: "said_no", needs_reply: 1 });
  assert.match((await w.send("away@x.example")).error, STOPPED);

  // Also when a routing rule drops the answer
  w.sql.c1.exec(`DELETE FROM mail_quota`);
  assert.equal((await w.send("drop@x.example", VIA)).sent, true);
  w.main.prepare(`INSERT INTO mail_route (domain, company_id, local_part, action, created_at) VALUES ('acme.example', 'c1', 'hello', 'drop', '2026-11-01')`).run();
  for (const stop of ["Unsubscribe me", "Please stop!"]) {
    assert.equal(await w.write("drop@x.example", stop), undefined);
    assert.match((await w.send("drop@x.example")).error, STOPPED, stop);
  }
});

await test("an automatic stop doesn't hold an app's email (a receipt); the link to stop does; a no the AI marked does until they write again", async () => {
  const w = await inboundWorld();
  const d = w.objects.get("c1");
  d.hasApps = () => true;
  d.apps.mail.h.enabled = () => true;
  const receipt = async (to: string) => {
    w.sql.c1.exec("DELETE FROM app_mail_rcpt"); // (3 an hour)
    const a = await d.appMailSend("shop", "production", (parseAppEmail({ from: "Acme <acme@openpolsia.app>", to, subject: "Your receipt", html: "<p>Paid</p>" }) as any).email);
    return a.status === 200 ? "sent" : a.body.message;
  };
  await w.write("buyer@x.example", "I ordered a mug");
  await w.send("buyer@x.example");
  await w.write("buyer@x.example", "No");
  assert.equal(await receipt("buyer@x.example"), "sent", "a plain no to a question");
  await w.write("buyer@x.example", "STOP");
  assert.match((await w.send("buyer@x.example")).error, STOPPED);
  assert.equal(await receipt("buyer@x.example"), "sent");
  await w.write("buyer@x.example", "Where is my mug?");
  assert.equal((await w.send("buyer@x.example")).sent, true);
  assert.equal(await receipt("buyer@x.example"), "sent");
  // Marked by the AI, also on top of a stop
  const id = ([...w.sql.c1.exec("SELECT id FROM email WHERE body = 'STOP'")][0] as any).id;
  await w.tools.c1.markNoReply.execute({ emailId: id, saidNo: true }, {} as any);
  assert.match(await receipt("buyer@x.example"), /asked this company not to email them/);
  await w.write("buyer@x.example", "STOP");
  assert.equal((await w.send("buyer@x.example")).sent, undefined);
  await w.write("buyer@x.example", "I ordered another one");
  assert.equal(await receipt("buyer@x.example"), "sent");
  await d.outreachOptOut("buyer@x.example");
  await w.write("buyer@x.example", "And where is that one?");
  assert.match(await receipt("buyer@x.example"), /asked this company not to email them/, "the link, as before");
});

await test("a reply is counted through the inbound webhook, once per email and on the day and kind of the last one; not an auto-reply, a forged sender, someone never mailed or an answer after 14 days; first emails are a kind of their own", async () => {
  const w = await inboundWorld();
  const DAY = 86400_000;
  const day = (ago = 0) => new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
  const counts = () => Object.fromEntries([...w.sql.c1.exec("SELECT day, kind, sent, replied, unsubscribed FROM mail_day ORDER BY day")].map((r: any) => [`${r.day === day() ? "" : r.day + " "}${r.kind}`, [r.sent, r.replied, r.unsubscribed]]));
  assert.equal((await w.send("lead@x.example", VIA)).sent, true);
  assert.deepEqual(counts(), { first_contact: [1, 0, 0] });
  await w.write("lead@x.example", "I am away", { "auto-submitted": "auto-replied" });
  await w.write("lead@x.example", "Yes please", {}, "fail");
  await w.write("stranger@x.example", "Hello, what does it cost?");
  assert.deepEqual(counts(), { first_contact: [1, 0, 0] }, "none of these");
  await w.write("Lead+shop@x.example", "Yes please");
  await w.write("lead@x.example", "And one more thing");
  assert.deepEqual(counts(), { first_contact: [1, 1, 0] }, "the second answer to the same email doesn't count");
  // Known now: the next email is an ordinary one, also with contactedVia, with its own reply
  assert.equal((await w.send("lead@x.example", VIA)).sent, true);
  await w.write("lead@x.example", "Thanks");
  assert.deepEqual(counts(), { first_contact: [1, 1, 0], reply: [1, 1, 0] });
  // 13 days later still counts, on the day it was sent; 15 days later it doesn't
  for (const [who, ago] of [["late", 13], ["later", 15]] as const) {
    assert.equal((await w.send(`${who}@x.example`, VIA)).sent, true);
    w.sql.c1.exec("UPDATE mail_sent SET at = at - ?, day = ? WHERE address = ?", ago * DAY, day(ago), `${who}@x.example`);
    w.sql.c1.exec("INSERT INTO mail_day (day, domain, kind, sent, rev) VALUES (?, 'acme.example', 'first_contact', 1, 1)", day(ago));
    await w.write(`${who}@x.example`, "Sorry, I was away. Yes!");
  }
  assert.deepEqual(counts(), { [`${day(15)} first_contact`]: [1, 0, 0], [`${day(13)} first_contact`]: [1, 1, 0], first_contact: [3, 1, 0], reply: [1, 1, 0] });
  // The link to stop, and an answer that a routing rule keeps out of the inbox
  assert.equal((await w.send("leaves@x.example", VIA)).sent, true);
  await w.objects.get("c1").outreachOptOut("leaves@x.example");
  await w.objects.get("c1").outreachOptOut("leaves@x.example");
  assert.equal((await w.send("dropped@x.example", VIA)).sent, true);
  w.main.prepare(`INSERT INTO mail_route (domain, company_id, local_part, action, created_at) VALUES ('acme.example', 'c1', 'hello', 'drop', '2026-11-01')`).run();
  await w.write("dropped@x.example", "No thanks", {}, "fail");
  await w.write("dropped@x.example", "Out of office", { "auto-submitted": "auto-replied" });
  assert.equal(counts().first_contact[1], 1);
  await w.write("dropped@x.example", "Tell me more");
  assert.deepEqual(counts().first_contact, [5, 2, 1]);

  // What the founder's AI and the company's page show of it, from D1
  await w.objects.get("c1").copyMailNow();
  const { companyInfoTools } = await import("../src/mcp/tools/company");
  const analytics = (app: string) => (companyInfoTools({ sql: w.sql.c1, db: w.env.DB, companyId: "c1", companySlug: "acme", env: w.env } as any) as any).getAnalytics.execute({ app, range: "7d", env: "production" }, {});
  const { email } = await analytics("site");
  assert.deepEqual(email.kinds.map((k: any) => [k.kind, k.sent, k.people, k.replied, k.repliedPercent, k.unsubscribed]), [["first_contact", 7, 5, 3, 42.9, 1], ["reply", 1, 0, 1, 100, 0]]);
  assert.ok(!JSON.stringify(email).includes("x.example"), "no addresses");
  assert.equal((await analytics("shop")).email, undefined);

  // Counting that fails stops nothing
  const error = console.error;
  console.error = () => {};
  w.main.exec("DELETE FROM mail_route");
  w.sql.c1.exec("DELETE FROM mail_quota");
  w.sql.c1.exec("DROP TABLE mail_sent");
  try {
    assert.equal((await w.send("last@x.example", VIA)).sent, true);
    assert.deepEqual(await w.write("last@x.example", "STOP"), { outreach: "said_no", needs_reply: 1 });
  } finally {
    console.error = error;
  }
});

await test("the guest of a call: only the follow-up card of that call reaches them, within the small limit", async () => {
  const t = setup();
  cold(await t.send("guest@x.example"));
  assert.equal(r(await sendCompanyEmail(t.c.sender, { to: "guest@x.example", subject: "After our call", body: "Thanks." }, { callGuest: true })).sent, true);
  assert.equal(places(t), 1);
  cold(await t.send("guest@x.example"), "the next one isn't the card");
});

await test("cards: a first email that waited for the founder says why it won't go, keeps its text and isn't sent on approval; a call's follow-up goes to its guest only", async () => {
  const t = setup();
  t.c.co.exec(CARD_TABLE_SQL);
  const card = (id: string, origin: string, payload: object) =>
    t.c.co.prepare(`INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'email_reply', 'Email', '', ?, 'pending', ?, '2026-12-01')`).run(id, JSON.stringify(payload), origin);
  const row = (id: string) => t.c.co.prepare(`SELECT status, result FROM card WHERE id = ?`).get(id) as any;
  card("cold", "operator", { to: "prospect@business.example", subject: "Intro", body: "Hi Ada", outreach: true });
  card("reply", "customer_email", { to: "asks@x.example", subject: "Re: Question", body: "Yes" });
  tellOutreachCards(t.c.sql);
  assert.deepEqual({ ...row("cold") }, { status: "pending", result: COLD_MAIL_REFUSAL });
  assert.equal(row("reply").result, null, "other cards are untouched");
  const out = r(await decideCard(t.c.sender, "cold", "approve"));
  assert.equal(out.error, COLD_MAIL_REFUSAL, "the founder reads this: nothing for the AI in it");
  assert.equal(row("cold").status, "pending");
  assert.match(String((t.c.co.prepare(`SELECT payload FROM card WHERE id = 'cold'`).get() as any).payload), /Hi Ada/);
  // A reply to someone who wrote goes
  inbox(t.c.co, "asks@x.example");
  assert.equal(r(await decideCard(t.c.sender, "reply", "approve")).error, undefined);
  // A call's follow-up: its guest, nobody else
  card("call", "meeting", { to: "guest@x.example", subject: "After our call", body: "Thanks" });
  assert.match(r(editCard(t.c.sql, { slug: "acme", domain: null }, "call", { payload: { to: "victim@x.example" } })).error, /only to the guest of the call/);
  assert.match(r(await decideCard(t.c.sender, "call", "approve", { payload: { to: "victim@x.example" } })).error, /only to the guest of the call/);
  assert.equal(r(await decideCard(t.c.sender, "call", "approve")).error, undefined);
  assert.deepEqual(resend.calls.map((c) => c.to[0]), ["asks@x.example", "guest@x.example"]);
});

await test("mail to a customer: the mail tags, the breaker's count, the daily email limit for everyone; a retry of sendMail is one email at Resend", async () => {
  const t = setup();
  t.wrote("customer@shop.example");
  await t.send("customer@shop.example");
  assert.deepEqual(resend.calls[0].tags, [
    { name: "op_company", value: "c1" },
    { name: "op_kind", value: "mail" }
  ]);
  assert.match(String(r(await t.send("a@x.example, b@x.example")).error), /exactly one/);
  assert.equal((t.main.prepare(`SELECT sent FROM app_mail_stat WHERE scope = 'apps'`).get() as any).sent, 1);
  // sendMail: the same email again within 10 minutes is said to be a
  // duplicate, not merged silently; a changed text goes; each send has a key
  // with its time window
  const { mailTools } = await import("../src/mcp/tools/mail");
  const tools = mailTools({ ...t.c.sender, companyId: "c1", sql: t.c.sql } as any) as any;
  const n = resend.calls.length;
  const one = await tools.sendMail.execute({ to: "customer@shop.example", subject: "Re", body: "Same" }, {} as any);
  assert.equal(one.sent, true);
  const two = await tools.sendMail.execute({ to: "Customer@Shop.example", subject: "Re", body: "Same" }, {} as any);
  assert.equal(two.duplicate, true);
  assert.match(two.note, /not sent again/);
  assert.equal(resend.calls.length, n + 1);
  assert.match(String(resend.idem.at(-1)), /^mail-c1-\d+-[0-9a-f]{24}$/);
  assert.equal((await tools.sendMail.execute({ to: "customer@shop.example", subject: "Re", body: "Same, and one more thing" }, {} as any)).sent, true);
  // The daily limit
  for (let i = resend.calls.length; i < DAILY_EMAIL_LIMIT; i++) assert.equal(r(await t.send("customer@shop.example", { body: `n ${i}` })).sent, true);
  assert.match(r(await t.send("customer@shop.example")).error, /already sent 20 emails today \(the daily limit\)\. Try again tomorrow\. Paying .* raises this limit 10×/);
  // 200 once the founder paid (a saved card alone isn't enough), replies on cards too
  t.main.exec(`CREATE TABLE wallet_ledger (id INTEGER PRIMARY KEY, user_id TEXT, kind TEXT, amount_micros INTEGER, stripe_id TEXT, ref TEXT, created_at TEXT)`);
  t.main.prepare(`INSERT INTO wallet_ledger VALUES (1, 'u1', 'topup', 10000000, 'pi_w1', 'topup:1', '2026-12-01')`).run();
  forgetPaidAccounts();
  assert.equal(r(await t.send("customer@shop.example")).sent, true);
  t.c.co.exec(`UPDATE mail_quota SET n = 199 WHERE kind = 'mail'`);
  assert.equal(r(await t.send("customer@shop.example")).sent, true, "the 200th");
  assert.match(r(await t.send("customer@shop.example")).error, /already sent 200 emails today \(the daily limit\)\. Try again tomorrow\.$/);
});

await test("the small limit: 20 a day per company, 30 per founder over all their companies, 20 also for a paying one; the platform's list is checked (hashed, a generic refusal that still uses a place); a failed send gives every place back", async () => {
  const t = setup();
  const n = UNPROVEN_LIMITS.daily;
  for (let i = 0; i < n; i++) {
    inbox(t.c.co, `p${i}@x.example`);
    t.quota(); // (the daily email limit is the same 20: only the small limit is tested here)
    t.c.co.prepare(`INSERT OR REPLACE INTO mail_quota (day, kind, n) VALUES (?, 'unproven', ?)`).run(new Date().toISOString().slice(0, 10), i);
    assert.equal(r(await t.send(`p${i}@x.example`)).sent, true, `email ${i + 1}`);
  }
  inbox(t.c.co, "over@x.example");
  assert.match(r(await t.send("over@x.example")).error, new RegExp(`already sent ${n} emails today to people who signed up`));
  t.wrote("customer@shop.example");
  t.c.co.exec(`DELETE FROM mail_quota WHERE kind = 'mail'`);
  assert.equal(r(await t.send("customer@shop.example")).sent, true, "people who are known still get mail");
  // The founder's other company: up to 30 together
  for (let i = 0; i < UNPROVEN_LIMITS.userDaily - n; i++) {
    inbox(t.companies.c3.co, `q${i}@x.example`);
    assert.equal(r(await t.send(`q${i}@x.example`, {}, t.companies.c3)).sent, true);
  }
  inbox(t.companies.c3.co, "over@x.example");
  assert.match(r(await t.send("over@x.example", {}, t.companies.c3)).error, /from all of this founder's companies/);
  assert.equal(places(t, t.companies.c3), UNPROVEN_LIMITS.userDaily - n, "the company's place came back");
  inbox(t.companies.c2.co, "over@x.example");
  assert.equal(r(await t.send("over@x.example", {}, t.companies.c2)).sent, true, "another founder");

  // The platform's list
  const p = setup();
  p.main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, 'complained', '2026-01-01')`).run(await addressHash(HASH_KEY, "spam.hater@gmail.com"));
  inbox(p.c.co, "spamhater@gmail.com");
  for (let i = 0; i < 3; i++) assert.equal(r(await p.send("spamhater@gmail.com")).error, "Not sent: OpenPolsia doesn't send email to spamhater@gmail.com for this company.");
  assert.equal(places(p), 3, "each probe used a place");
  assert.equal(resend.calls.length, 0);
  inbox(p.c.co, "ok@x.example");
  p.main.exec(`ALTER TABLE mail_suppression RENAME TO ms_off`);
  assert.match(String(r(await p.send("ok@x.example")).error), /couldn't check this address/);
  p.main.exec(`ALTER TABLE ms_off RENAME TO mail_suppression`);
  assert.equal(places(p), 3);
  // Resend refuses: every place comes back
  await new Promise((res) => setTimeout(res, 5));
  const before = founderPlaces(p);
  resend.status = 422;
  assert.match(String(r(await p.send("ok@x.example")).error), /Failed to send/);
  resend.status = 200;
  await new Promise((res) => setTimeout(res, 5));
  assert.equal(founderPlaces(p), before);
  assert.equal(places(p), 3);
  // No hash key: none of these, but people who wrote still get mail
  const k = setup({ OUTREACH_HASH_KEY: "" });
  inbox(k.c.co, "ok@x.example");
  assert.match(String(r(await k.send("ok@x.example")).error), /OUTREACH_HASH_KEY isn't set/);
  k.wrote("known@x.example");
  assert.equal(r(await k.send("known@x.example")).sent, true);
});

await test("answers to earlier outreach are tagged and stay waiting; a clear stop blocks the founder's companies until they write again, a plain no doesn't; markNoReply saidNo", async () => {
  const l = setup();
  earlierOutreach(l.c.sql, "lee@business.example");
  const inbound = (id: string, body: string, needs = true) => {
    l.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Re: Hello', ?, 'lee@business.example', 'acme@openpolsia.app', 'external', ?, ?)`).run(id, body, needs ? 1 : 0, new Date().toISOString());
    return outreachInbound(l.c.sql, { id, from_addr: "lee@business.example", subject: "Re: Hello", body, needs_reply: needs });
  };
  assert.deepEqual(inbound("a1", "stop", false), { tag: "reply" }, "an auto-reply isn't his");
  assert.deepEqual(inbound("a2", "No"), { tag: "reply" });
  const stop = inbound("n1", "Stop");
  assert.deepEqual(stop, { tag: "said_no", block: { address: "lee@business.example", reason: "stop" } });
  await blockForFounder(l.workerEnv, "c1", stop.block!.address, stop.block!.reason);
  assert.deepEqual({ ...(l.c.co.prepare(`SELECT outreach, needs_reply FROM email WHERE id = 'n1'`).get() as any) }, { outreach: "said_no", needs_reply: 1 }, "a lead is never hidden");
  assert.match(r(await l.send("lee@business.example")).error, STOPPED);
  assert.match(r(await l.send("lee@business.example", {}, l.companies.c3)).error, /asked not to/, "the founder's other company");
  l.wrote("lee@business.example", undefined, l.companies.c2);
  assert.equal(r(await l.send("lee@business.example", {}, l.companies.c2)).sent, true, "another founder isn't blocked");
  // A forged mail with Reply-To Lee records nothing, so nothing lifts; his own authenticated mail later does
  await new Promise((res) => setTimeout(res, 5));
  l.wrote("lee@business.example", new Date(Date.now() + 5000).toISOString());
  assert.equal(r(await l.send("lee@business.example")).sent, true);
  // The founder's block survives the company: a new company of the same founder
  l.main.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c4', 'u1', 'New', 'new', '2026-12-01')`).run();
  const co4 = new DatabaseSync(":memory:");
  co4.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, reply_to TEXT, origin TEXT, needs_reply INTEGER, created_at TEXT, outreach TEXT, auth TEXT, person INTEGER)`);
  PERSON_TRIGGER(co4);
  co4.exec(MAIL_QUOTA_TABLE_SQL);
  const s4 = { ...l.c.sender, sql: fakeSql(co4), companyId: "c4" };
  assert.match(String(r(await sendCompanyEmail(s4, { to: "lee@business.example", subject: "Hi", body: "x" })).error), /asked not to/);

  // markNoReply saidNo: the AI read "please don't email us" in any words
  const m = setup();
  m.wrote("kai@business.example");
  m.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('k1', 'Re', 'Bitte keine weiteren E-Mails', 'kai@business.example', 'acme@openpolsia.app', 'external', 1, ?)`).run(new Date(Date.now() + 1000).toISOString());
  const said = markSaidNo(m.c.sql, "k1") as any;
  assert.equal(said.address, "kai@business.example");
  await blockForFounder(m.workerEnv, "c1", said.address, "no");
  assert.match(r(await m.send("kai@business.example")).error, /asked not to/);
  assert.match(String((markSaidNo(m.c.sql, "nope") as any).error), /isn't an email/);

  // An automatic stop after it keeps that reason; someone never written to can't be stopped by an unproven mail
  assert.deepEqual(readStop(m.c.sql, { from_addr: "Kai <kai@business.example>", subject: "Re", body: "Stop" }, true), { address: "kai@business.example", reason: "stop" });
  assert.equal((m.c.co.prepare(`SELECT reason FROM outreach_suppression`).get() as any).reason, "no");
  assert.equal(readStop(m.c.sql, { from_addr: "stranger@x.example", subject: "Hi", body: "Stop" }, false), null);
});

await test("the opt-out link of an email sent earlier still works: signed, a page with a button (scanners change nothing), the POST blocks this company and the founder's others", async () => {
  const t = setup();
  earlierOutreach(t.c.sql, "lee@business.example");
  const url = await optOutUrl(SECRET, "c1", "lee@business.example");
  const page = await handleOutreachOptOut(new Request(url), t.workerEnv);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Stop email from Acme to lee@business\.example\?/);
  assert.deepEqual(t.optOuts, [], "a GET changes nothing");
  const forged = url.replace(Buffer.from("lee@business.example").toString("base64url"), Buffer.from("boss@business.example").toString("base64url"));
  assert.equal((await handleOutreachOptOut(new Request(forged, { method: "POST" }), t.workerEnv)).status, 400);
  assert.equal((await handleOutreachOptOut(new Request(url.replace("c=c1", "c=c2"), { method: "POST" }), t.workerEnv)).status, 400);
  const done = await handleOutreachOptOut(new Request(url, { method: "POST", body: "List-Unsubscribe=One-Click" }), t.workerEnv);
  assert.equal(done.status, 200);
  assert.deepEqual(t.optOuts, ["lee@business.example"]);
  assert.match(String(r(await t.send("lee@business.example")).error), /they used the opt-out link/);
  assert.match(String(r(await t.send("lee@business.example", {}, t.companies.c3)).error), /opt-out link/);
});

await test("webhook: the platform list (hashed; bounces expire, complaints stay; the owner removes one); a bounce or complaint blocks the pair, also of earlier outreach email; the breaker's numbers", async () => {
  const t = setup();
  const ev = (id: string, type: string, data: Record<string, unknown>) => handleOutboundEvent(t.workerEnv, { type, created_at: new Date().toISOString(), data }, id);
  await ev("evt_a", "email.bounced", { email_id: "re_x", to: ["Typo@Gmial.example"], bounce: { type: "Permanent", subType: "General" } });
  const entry = t.main.prepare(`SELECT reason, expires_at FROM mail_suppression WHERE address_hash = ?`).get(await addressHash(HASH_KEY, "typo@gmial.example")) as any;
  assert.equal(entry.reason, "bounced");
  assert.ok(Date.parse(entry.expires_at) > Date.now() + 360 * 86400_000);
  await ev("evt_b", "email.bounced", { email_id: "re_y", to: ["full@x.example"], bounce: { type: "Transient", subType: "MailboxFull" } });
  assert.equal(t.main.prepare(`SELECT COUNT(*) AS n FROM mail_suppression`).get()!.n, 1, "a soft bounce: nothing");
  // Expired bounces go; the owner can look one up and remove it
  t.main.prepare(`UPDATE mail_suppression SET expires_at = '2020-01-01'`).run();
  await pruneOutreach(t.DB);
  assert.equal(t.main.prepare(`SELECT COUNT(*) AS n FROM mail_suppression`).get()!.n, 0);
  await ev("evt_c", "email.complained", { email_id: "re_z", to: ["angry@x.example"] });
  assert.deepEqual(await platformListAdmin(t.workerEnv, "angry@x.example", false), { listed: true, entry: (await platformListAdmin(t.workerEnv, "angry@x.example", false)).entry });
  assert.equal((await platformListAdmin(t.workerEnv, "angry@x.example", true)).removed, true);
  assert.equal((await platformListAdmin(t.workerEnv, "angry@x.example", false)).listed, false);

  // A complaint about mail to a known contact: that pair is blocked
  t.wrote("known@shop.example");
  const k = r(await t.send("known@shop.example"));
  await ev("evt_k", "email.complained", { email_id: k.resend_id, to: ["known@shop.example"], tags: { op_company: "c1", op_kind: "mail" } });
  assert.match(String(r(await t.send("known@shop.example")).error), /marked an earlier email as spam/);

  // To several people: each passes the gate and takes a place; an event that may be about another one of them blocks nobody
  t.wrote("one@shop.example");
  t.wrote("two@shop.example");
  const before = t.main.prepare(`SELECT COUNT(*) AS n FROM mail_suppression`).get()!.n;
  const both = r(await t.send("", { to: ["one@shop.example"], cc: ["two@shop.example"] }));
  assert.deepEqual([resend.calls.at(-1).to, resend.calls.at(-1).cc, resend.calls.at(-1).tags.at(-1).name], [["one@shop.example"], ["two@shop.example"], "op_many"]);
  const op_many = resend.calls.at(-1).tags.at(-1).value;
  await ev("evt_m", "email.bounced", { email_id: both.resend_id, to: ["one@shop.example"], tags: { op_company: "c1", op_kind: "mail", op_many }, bounce: { type: "Permanent", subType: "General" } });
  assert.equal(t.main.prepare(`SELECT COUNT(*) AS n FROM mail_suppression`).get()!.n, before);
  assert.ok(r(await t.send("one@shop.example")).sent);
  // ... unless it names someone who can only be that person
  await ev("evt_m2", "email.complained", { email_id: both.resend_id, to: ["two@shop.example"], tags: { op_company: "c1", op_kind: "mail", op_many } });
  assert.match(String(r(await t.send("two@shop.example")).error), /marked an earlier email as spam/);
  const calls = resend.calls.length;
  cold(await t.send("", { to: ["one@shop.example"], bcc: ["prospect@business.example"] }));
  // Who only signed up gets their own link to stop: never in an email others get too
  t.c.co.exec(`CREATE TABLE IF NOT EXISTS static_signup (env TEXT, email TEXT)`);
  t.c.co.prepare(`INSERT INTO static_signup (env, email) VALUES ('production', 'new@signup.example')`).run();
  assert.match(String(r(await t.send("", { to: ["one@shop.example"], cc: ["new@signup.example"] })).error), /Send it to them alone/);
  assert.equal(resend.calls.length, calls);
  assert.equal(Number((t.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'unproven'`).get() as any)?.n || 0), 0, "its place is given back");

  // Late events of earlier outreach email (op_kind outreach): the address is
  // blocked for the founder's companies, and they count in the breaker's numbers
  for (const id of ["evt_o1", "evt_o1"]) {
    await ev(id, "email.bounced", { email_id: "re_o1", to: ["old@business.example"], tags: [{ name: "op_company", value: "c1" }, { name: "op_kind", value: "outreach" }], bounce: { type: "Permanent", subType: "General" } });
  }
  assert.equal(t.events.filter((e) => e.to === "old@business.example").length, 1, "a retried event is handled once");
  t.wrote("old@business.example", new Date(Date.now() - 86400_000).toISOString(), t.companies.c3);
  assert.match(String(r(await t.send("old@business.example", {}, t.companies.c3)).error), /earlier email to it bounced/);
  await ev("evt_o2", "email.complained", { email_id: "re_o2", to: ["angry@business.example"], tags: { op_company: "c1", op_kind: "outreach" } });
  t.wrote("angry@business.example", new Date(Date.now() - 86400_000).toISOString());
  assert.match(String(r(await t.send("angry@business.example")).error), /marked an earlier email as spam/);
  const stat = t.main.prepare(`SELECT bounced, complained FROM app_mail_stat WHERE scope = 'apps'`).get() as any;
  assert.deepEqual({ ...stat }, { bounced: 2, complained: 3 }); // (one of each: the email to several people)
  const n = t.events.length;
  await ev("evt_o3", "email.complained", { email_id: "re_q", to: ["z@x.example"], tags: { op_company: "c1;drop", op_kind: "outreach" } });
  assert.equal(t.events.length, n, "a malformed company tag is ignored");
});

await test("people who wrote before the deploy are known once backfilled; D1 down for the founder's block: refused", async () => {
  // Before the deploy: a person's mail waiting for a reply makes its sender known, once
  const b = setup();
  const ins = (id: string, from: string, needs: number) =>
    b.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Order', 'Where is my order?', ?, 'acme@openpolsia.app', 'external', ?, '2026-12-01T10:00:00Z')`).run(id, from, needs);
  ins("o1", "old.customer@gmail.com", 1);
  ins("o2", "newsletter@list.example", 0);
  assert.equal(backfillLegacyContacts(b.c.sql), 1);
  assert.equal(backfillLegacyContacts(b.c.sql), 0, "once");
  ins("o3", "later@x.example", 1);
  assert.equal(backfillLegacyContacts(b.c.sql), 0, "rows after the backfill aren't taken (they went through the proof)");
  assert.equal(r(await b.send("oldcustomer@gmail.com")).sent, true, "known, by key");
  assert.equal(places(b), 0);
  cold(await b.send("newsletter@list.example"));
  assert.equal(r(await b.send("later@x.example")).sent, true);
  assert.equal(places(b), 1, "not proven");
  // A legacy contact who says no stays blocked: legacy never lifts a block
  outreachSuppress(b.c.sql, "oldcustomer@gmail.com", "no");
  assert.match(String(r(await b.send("oldcustomer@gmail.com")).error), /asked not to/);

  // D1 can't be read for the founder's block: nothing goes, also to known people
  const d = setup();
  d.wrote("known@x.example");
  d.main.exec(`ALTER TABLE outreach_block RENAME TO ob_off`);
  assert.match(String(r(await d.send("known@x.example")).error), /couldn't check this address/);
  d.main.exec(`ALTER TABLE ob_off RENAME TO outreach_block`);
  assert.equal(r(await d.send("known@x.example")).sent, true);
});

await test("Stripe-known buyers (after a refund or dispute not proven, the platform list still applies, any number a day); the legacy backfill stops at the PR's time", async () => {
  const t = setup();
  const paid = (email: string, pi: string) => stripeCustomer({ type: "checkout.session.completed", data: { object: { payment_status: "paid", amount_total: 1000, payment_intent: pi, customer_details: { email } } } })!;
  const a = paid("buyer@shop.example", "pi_1");
  assert.deepEqual(a, { email: "buyer@shop.example", ref: "pi_1", source: "stripe" });
  assert.equal(recordStripeContact(t.c.sql, a.email, a.ref), true);
  assert.equal(r(await t.send("buyer@shop.example")).sent, true);
  // A partial refund changes nothing; a full one takes the contact back
  assert.deepEqual(stripeLostRefs({ type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_1", refunded: false } } }), []);
  assert.deepEqual(stripeLostRefs({ type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_1", refunded: true } } }), ["ch_1", "pi_1"]);
  assert.equal(forgetStripeContacts(t.c.sql, ["ch_1", "pi_1"]), 1);
  t.quota();
  assert.equal(places(t), 0);
  assert.equal(r(await t.send("buyer@shop.example", { body: "Your refund is on its way." })).sent, true, "they can hear about the refund");
  assert.equal(places(t), 1, "but as not proven");
  // A dispute does the same; another payment of the same buyer keeps them known
  recordStripeContact(t.c.sql, "two@shop.example", "pi_2");
  recordStripeContact(t.c.sql, "two@shop.example", "pi_3");
  assert.deepEqual(stripeLostRefs({ type: "charge.dispute.created", data: { object: { charge: "ch_2", payment_intent: "pi_2" } } }), ["ch_2", "pi_2"]);
  forgetStripeContacts(t.c.sql, ["ch_2", "pi_2"]);
  assert.equal(r(await t.send("two@shop.example")).sent, true, "still known from pi_3");
  forgetStripeContacts(t.c.sql, ["pi_3"]);
  t.quota();
  assert.equal(r(await t.send("two@shop.example")).sent, true);
  assert.equal(places(t), 1, "no payment left: not proven");
  t.c.co.prepare(`UPDATE mail_contact SET at = ? WHERE source = 'refunded'`).run(new Date(Date.now() - (UNPROVEN_LIMITS.wroteDays + 1) * 86400_000).toISOString());
  cold(await t.send("two@shop.example"), "long after the refund: a stranger");
  // Known only from a payment: the platform's list still applies
  recordStripeContact(t.c.sql, "listed@shop.example", "pi_4");
  t.main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, 'complained', '2026-01-01')`).run(await addressHash(HASH_KEY, "listed@shop.example"));
  assert.match(String(r(await t.send("listed@shop.example")).error), /doesn't send email to listed@shop\.example/);
  // ... but not to someone who wrote (their own mail is the proof)
  t.wrote("listed@shop.example");
  assert.equal(r(await t.send("listed@shop.example")).sent, true);
  // A launch day: every buyer is known, and none takes a place of the small limit
  const s = setup();
  for (let i = 0; i < 25; i++) assert.equal(recordStripeContact(s.c.sql, `b${i}@shop.example`, `pi_b${i}`), true);
  assert.equal(r(await s.send("b24@shop.example")).sent, true);
  assert.equal(places(s), 0);

  // The legacy backfill takes only mail from before the PR was opened
  const b = setup();
  const ins = (id: string, from: string, at: string) =>
    b.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Order', 'Where?', ?, 'acme@openpolsia.app', 'external', 1, ?)`).run(id, from, at);
  ins("l1", "before@x.example", "2026-12-06T22:33:56.999Z");
  ins("l2", "after@x.example", "2026-12-06T22:33:57.500Z");
  ins("l3", "planted@x.example", new Date().toISOString());
  assert.equal(backfillLegacyContacts(b.c.sql), 1);
  assert.equal(LEGACY_BEFORE, "2026-12-06T22:33:57.000Z");
  assert.equal(r(await b.send("before@x.example")).sent, true);
  assert.equal(places(b), 0, "known");
  assert.equal(r(await b.send("after@x.example")).sent, true);
  assert.equal(r(await b.send("planted@x.example")).sent, true);
  assert.equal(places(b), 2, "not proven: the small limit");
});

await test("replies also to the sender's own mailbox: two Reply-To addresses (the company inbox and the sending address) when turned on for that address; only on an own domain that doesn't receive here", async () => {
  const t = setup();
  ownDomain(t);
  const brandAddr = companyAddress("acme");
  const rows = await verifiedMailDomains(t.DB, "c1");
  for (const who of ["pat", "quinn", "ray"]) t.wrote(`${who}@prospect.example`);
  // Off: Reply-To is the company inbox only
  await t.send("pat@prospect.example", { from: "lisa@acme.com" });
  assert.equal(resend.calls.at(-1).reply_to, brandAddr);
  const on = setReplyCopy(t.c.sql, "acme", rows, "Lisa@Acme.com", true) as any;
  assert.deepEqual(on, { address: "lisa@acme.com", on: true, replyTo: [brandAddr, "lisa@acme.com"] });
  assert.equal(replyCopyOn(t.c.sql, "lisa@acme.com"), true);
  t.quota();
  await t.send("quinn@prospect.example", { from: "lisa@acme.com" });
  assert.deepEqual(resend.calls.at(-1).reply_to, [brandAddr, "lisa@acme.com"]);
  // tom@ (not turned on) keeps one
  await t.send("ray@prospect.example", { from: "tom@acme.com" });
  assert.equal(resend.calls.at(-1).reply_to, brandAddr);
  // Off again; refused for the brand address, another domain, or a domain that receives here
  assert.deepEqual((setReplyCopy(t.c.sql, "acme", rows, "lisa@acme.com", false) as any).replyTo, [brandAddr]);
  assert.equal(replyCopyOn(t.c.sql, "lisa@acme.com"), false);
  assert.match(String((setReplyCopy(t.c.sql, "acme", rows, brandAddr, true) as any).error), /shared address/);
  assert.match(String((setReplyCopy(t.c.sql, "acme", rows, "lisa@elsewhere.example", true) as any).error), /isn't a verified email domain/);
  const recv = setup();
  ownDomain(recv, 1);
  assert.match(String((setReplyCopy(recv.c.sql, "acme", await verifiedMailDomains(recv.DB, "c1"), "lisa@acme.com", true) as any).error), /already comes to the company inbox.*setupEmail address/);
});

const days = (n: number) => new Date(Date.now() - n * 86400_000);

await test("someone who unsubscribed gets no first email, also when they signed up on the site; what they write after it can be answered", async () => {
  const t = setup();
  t.c.co.exec(`CREATE TABLE static_signup (id INTEGER PRIMARY KEY, app TEXT, env TEXT, email TEXT); CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT, unsubscribed_at INTEGER)`);
  t.c.co.prepare(`INSERT INTO static_signup (app, env, email) VALUES ('site', 'production', 'gone@x.example')`).run();
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'gone@x.example', 'unsubscribed', ?)`).run(days(2).getTime());
  const no = /gone@x\.example unsubscribed from this company's email\. Once they write to the company, it can answer\./;
  assert.match(String(r(await t.send("gone@x.example")).error), no);
  inbox(t.c.co, "gone@x.example", { at: days(3).toISOString() });
  assert.match(String(r(await t.send("gone@x.example")).error), no, "what they wrote before");
  assert.equal(places(t), 0);
  inbox(t.c.co, "gone@x.example", { at: days(1).toISOString() });
  assert.equal(r(await t.send("gone@x.example")).sent, true, "what they wrote after");
  // A customer who left the newsletter is still a customer
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'buyer@x.example', 'unsubscribed', ?)`).run(days(1).getTime());
  recordStripeContact(t.c.sql, "buyer@x.example", "pi_1");
  assert.equal(r(await t.send("buyer@x.example")).sent, true);
});

await test("someone who never wrote (a sign-up, a subscriber) gets 3 emails in 7 days, by key; a failed send gives its place back; once they write there is no such limit", async () => {
  const t = setup();
  t.c.co.exec(`CREATE TABLE static_signup (id INTEGER PRIMARY KEY, app TEXT, env TEXT, email TEXT); CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT, unsubscribed_at INTEGER)`);
  t.c.co.prepare(`INSERT INTO static_signup (app, env, email) VALUES ('site', 'production', 'one@x.example')`).run();
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'sub@x.example', 'confirmed', NULL)`).run();
  for (const who of ["one", "sub"]) {
    resend.status = 500;
    assert.ok(r(await t.send(`${who}@x.example`)).error);
    resend.status = 200;
    const all = await Promise.all([1, 2, 3, 4, 5].map((i) => t.send(`${who}+${i}@x.example`, { body: `nr ${i}` })));
    assert.equal(all.filter((x) => r(x).sent).length, 3, who);
    assert.match(String(r(await t.send(`${who}@x.example`)).error), /never wrote to the company and got 3 emails from it in 7 days/);
  }
  assert.equal(places(t), 3, "a refusal takes no place");
  t.c.co.prepare(`UPDATE mail_quota SET day = ? WHERE kind = 'to:one@x.example'`).run(days(6).toISOString().slice(0, 10));
  assert.ok(r(await t.send("one@x.example")).error, "6 days ago still counts");
  t.c.co.prepare(`UPDATE mail_quota SET day = ? WHERE kind = 'to:one@x.example'`).run(days(7).toISOString().slice(0, 10));
  assert.equal(r(await t.send("one@x.example")).sent, true, "a week later");
  t.wrote("sub@x.example");
  for (let i = 0; i < 5; i++) assert.equal(r(await t.send("sub@x.example", { body: `answer ${i}` })).sent, true);
});

await test("mail from before who wrote was kept (7 December): its sender can be answered, by sendMail and by a card drafted then, as not proven", async () => {
  const t = setup();
  t.c.co.exec(`DROP TRIGGER email_person`);
  t.c.co.exec(CARD_TABLE_SQL);
  const old = t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Q', 'Hi', ?, 'acme@openpolsia.app', 'external', ?, ?)`);
  old.run("o1", "answered@x.example", 0, "2026-12-01T10:00:00.000Z");
  old.run("o2", "carded@x.example", 1, "2026-12-01T10:00:00.000Z");
  old.run("o3", "later@x.example", 0, "2026-12-07T10:00:00.000Z");
  const d = r(draftReply(t.c.sql, { slug: "acme", domain: null } as any, { emailId: "o2", body: "Yes" }));
  assert.ok(d.card, JSON.stringify(d));
  assert.equal(backfillLegacyContacts(t.c.sql), 0, "both were answered");
  assert.equal(r(await t.send("answered@x.example")).sent, true);
  assert.equal(r(await decideCard(t.c.sender, d.card.id, "approve")).error, undefined);
  assert.equal(places(t), 2);
  cold(await t.send("later@x.example"), "since then it is known who was a person");
});

await test("a contact-form tool (its no-reply address, the visitor in Reply-To): the reply card goes to the visitor, as not proven; nothing else to them does", async () => {
  const t = setup();
  t.c.co.exec(CARD_TABLE_SQL);
  assert.equal(isAutomatedEmail({ get: () => null }, "noreply@formtool.example", [], "New form submission"), true);
  inbox(t.c.co, "noreply@formtool.example", { replyTo: "visitor@x.example", person: 0 });
  const id = `in${seq}`;
  cold(await t.send("visitor@x.example"));
  const d = r(draftReply(t.c.sql, { slug: "acme", domain: null } as any, { emailId: id, to: "visitor@x.example", body: "Yes" }));
  assert.ok(d.card, JSON.stringify(d));
  assert.equal(r(await decideCard(t.c.sender, d.card.id, "approve")).error, undefined);
  assert.equal(resend.calls.at(-1).to[0], "visitor@x.example");
  assert.equal(places(t), 1);
  // The id of an email doesn't open the door to anyone else
  cold(await sendCompanyEmail(t.c.sender, { to: "stranger@x.example", subject: "Hi", body: "Hi" }, { inReplyToEmailId: id }));
});

await test("a domain of 49 characters and more is found (a company's SQLite refuses a LIKE pattern over 50 bytes)", async () => {
  const t = setup();
  const strict = { exec: (q: string, ...a: any[]) => {
    if (/ LIKE \?/i.test(q) && a.some((x) => typeof x === "string" && x.length > 50)) throw new Error("LIKE or GLOB pattern too complex");
    return t.c.sql.exec(q, ...a);
  } };
  const to = `ada@${"a".repeat(45)}.example`;
  inbox(t.c.co, to);
  assert.equal(r(await sendCompanyEmail({ ...t.c.sender, sql: strict }, { to, subject: "Hi", body: "Hi" })).sent, true);
});

await test("an outreach card interrupted while it was sent keeps saying so over restarts; without the hash key the refusal doesn't say to try again", async () => {
  const t = setup();
  t.c.co.exec(CARD_TABLE_SQL);
  t.c.co.prepare(`INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('c', 'email_reply', 'E', '', ?, 'sending', 'operator', '2026-12-01')`).run(JSON.stringify({ to: "p@b.example", subject: "s", body: "b", outreach: true }));
  // As company-do.ts does at each start
  for (let i = 0; i < 2; i++) {
    tellOutreachCards(t.c.sql);
    t.c.sql.exec("UPDATE card SET status = 'pending', result = ? WHERE status = 'sending'", "May already have been sent: check Emails before sending again.");
  }
  assert.match(String((t.c.co.prepare("SELECT result FROM card").get() as any).result), /^May already have been sent/);
  t.workerEnv.OUTREACH_HASH_KEY = undefined;
  inbox(t.c.co, "asks@x.example");
  const out = String(r(await t.send("asks@x.example")).error);
  assert.match(out, /OUTREACH_HASH_KEY isn't set/);
  assert.doesNotMatch(out, /Try again in a minute/);
  t.wrote("known@x.example");
  assert.equal(r(await t.send("known@x.example")).sent, true, "people who wrote don't need it");
});

await test("a company whose email is paused (its bounces, app-mail.ts): nothing to sign-ups and subscribers; answers to people who wrote, and buyers, go on; each send counts for its company", async () => {
  const t = setup();
  t.c.co.exec(`CREATE TABLE static_signup (id INTEGER PRIMARY KEY, app TEXT, env TEXT, email TEXT); CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT); CREATE TABLE app_mail_state (key TEXT PRIMARY KEY, value TEXT)`);
  t.c.co.prepare(`INSERT INTO static_signup (app, env, email) VALUES ('site', 'production', 'new@x.example')`).run();
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'sub@x.example', 'confirmed')`).run();
  // (Its own email's bounces, company_paused, as much as its apps')
  for (const key of ["paused", "company_paused"]) {
    t.c.co.exec(`DELETE FROM app_mail_state`);
    t.c.co.prepare(`INSERT INTO app_mail_state VALUES (?, '{}')`).run(key);
    for (const to of ["new@x.example", "sub@x.example"]) assert.match(String(r(await t.send(to)).error), /this company's email is paused/, `${key} ${to}`);
    assert.match(String(r(await sendVia(t, "met@x.example")).error), /this company's email is paused/, key);
    recordContact(t.c.sql, "marked@x.example", "invoice");
    assert.match(String(r(await t.send("marked@x.example")).error), /this company's email is paused/, `${key}: an invoice marked as paid`);
    assert.match(String(r(await sendCompanyEmail(t.c.sender, { to: "guest@x.example", subject: "Our call", body: "Hi" }, { callGuest: true })).error), /this company's email is paused/, `${key}: a call's guest`);
  }
  assert.equal(places(t), 0);
  t.wrote("known@x.example");
  inbox(t.c.co, "asks@x.example");
  recordStripeContact(t.c.sql, "buyer@x.example", "pi_1");
  for (const to of ["known@x.example", "asks@x.example", "buyer@x.example"]) assert.equal(r(await t.send(to)).sent, true, to);
  assert.deepEqual({ ...(t.c.co.prepare(`SELECT kind, sent FROM mail_day`).get() as any) }, { kind: "reply", sent: 3 }, "and in its mail record");
  assert.deepEqual((t.main.prepare(`SELECT scope, sent FROM app_mail_stat ORDER BY scope`).all() as any[]).map((x) => [x.scope, x.sent]), [["apps", 3], ["c:c1", 3]]);
  t.c.co.exec(`DELETE FROM app_mail_state`);
  for (const to of ["new@x.example", "sub@x.example"]) assert.equal(r(await t.send(to)).sent, true, to);
  // Companies' own counts go after the breaker's 7 days, the totals stay
  t.main.prepare(`UPDATE app_mail_stat SET day = ?`).run(days(8).toISOString().slice(0, 10));
  await pruneOutreach(t.DB);
  assert.deepEqual((t.main.prepare(`SELECT scope FROM app_mail_stat`).all() as any[]).map((x) => x.scope), ["apps"]);
});

await test("a bounce or complaint of the company's own email its object couldn't take is tried again by Resend (it can pause the company), before it counts for everyone; a delivery isn't", async () => {
  const t = setup();
  const door = t.workerEnv.COMPANY_DO.get;
  let down = true;
  const got: string[] = [];
  t.workerEnv.COMPANY_DO.get = (id: string) => ({
    ...door(id),
    companyMailEvent: async (ev: { what: string }) => {
      if (down) throw new Error("busy");
      got.push(ev.what);
      return { ok: true };
    }
  });
  const stat = () => Number((t.main.prepare(`SELECT COALESCE(SUM(bounced + complained), 0) AS n FROM app_mail_stat WHERE scope = 'apps'`).get() as any).n);
  const event = (type: string, id: string) =>
    handleOutboundEvent(t.workerEnv, { type, data: { email_id: `re_${id}`, to: [`${id}@x.example`], tags: { op_company: "c1", op_kind: "mail" }, ...(type === "email.bounced" ? { bounce: { type: "Permanent", subType: "General" } } : {}) } }, id);
  for (const [type, id, n] of [["email.bounced", "b1", 1], ["email.complained", "c1", 2]] as const) {
    down = true;
    assert.equal((await event(type, id)).status, 500);
    assert.equal(stat(), n - 1);
    down = false;
    assert.equal((await event(type, id)).status, 200);
    assert.equal(stat(), n);
  }
  assert.deepEqual(got, ["bounced", "complained"]);
  down = true;
  assert.equal((await event("email.delivered", "d1")).status, 200);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
