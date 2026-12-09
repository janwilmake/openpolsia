// Tests for cold outreach (src/capabilities/email/outreach.ts, through
// sendCompanyEmail in mail.ts, inbound-mail.ts and the Resend webhook in
// app-mail.ts), with the security review of #218 as cases: who counts as
// known (an authenticated person who wrote, directly or forwarded; a live
// Stripe customer; a confirmed subscriber; never Reply-To, an
// unauthenticated or automated mail, app email or the agent's own records);
// what is never outreach (DNS-verified own domains, the founder, confirmed
// colleagues); the caps (per company, per founder across companies, the
// platform, one per address per 30 days per founder, the breaker); the
// suppression lists (the company's, the founder's, the platform's: hashed,
// generic refusal that still uses a place, bounces expire); places given
// back on a failed send; two sends at once; the opt-out line, link and
// headers; tags on all company mail; replies (only the first is read for a
// "no", it stays waiting; markNoReply saidNo); the webhook (pair blocks,
// the guard, the breaker's numbers); follow-ups from an own domain (the
// thread's headers, past the caps and the 30 days, any number; from the
// brand address 3 a thread, 24 hours apart; refused after a no, a bounce,
// a complaint or an answer, also one forwarded or dropped; a free
// company's counted; the thread's subject; one Resend GET each; the
// re-check right before the send); the guard over first contacts in 14
// days; replies to both places (setReplyCopy); the paid warm-up (warm
// rows, suppressed is dirty, a fixed ceiling); the platform cap alert.
// Resend is a fake fetch; Node's SQLite stands in for D1 and the companies'
// SQLite. Run: node scripts/check.mjs outreach (also in app-mail).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAIL_QUOTA_TABLE_SQL, sendCompanyEmail, type MailSender } from "../src/capabilities/email/mail";
import {
  OUTREACH_LIMITS,
  addressHash,
  backfillLegacyContacts,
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
  outreachInbound,
  outreachPaused,
  outreachStatus,
  outreachSuppress,
  platformListAdmin,
  pruneOutreach,
  recordContact,
  saysNo,
  stripeCustomerEmail,
  unpauseOutreach,
  type OutreachEvent
} from "../src/capabilities/email/outreach";
import { handleOutboundEvent } from "../src/capabilities/email/app-mail";
import { replyCopyOn, setReplyCopy, verifiedMailDomains } from "../src/capabilities/email/mail";
import { OUTREACH_WARMUP, ensureOutreach, outreachHeard, warmupLimit } from "../src/capabilities/email/outreach";
import { forgetPaidAccounts } from "../src/platform/paid-limits";
import { companyAddress } from "../src/platform/hosts";
import { fromAuthenticated, handleInboundMail, htmlToText, type InboundMail } from "../src/capabilities/email/inbound-mail";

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
      if (/^\s*select\b/i.test(query) || /\breturning\b/i.test(query)) return st.all(...args);
      st.run(...args);
      return [];
    }
  };
}

// --- Resend ---
const resend: { calls: any[]; status: number; idem: (string | null)[]; gets: string[]; noMessageId: Set<string>; onGet?: (id: string) => void } = {
  calls: [],
  status: 200,
  idem: [],
  gets: [],
  noMessageId: new Set()
};
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  // GET /emails/:id: the Message-ID Resend gave a sent email (follow-ups thread on it)
  if (new URL(req.url).hostname === "api.resend.com" && req.method === "GET") {
    const id = new URL(req.url).pathname.split("/").pop() || "";
    resend.gets.push(id);
    resend.onGet?.(id);
    return Response.json(resend.noMessageId.has(id) ? { id } : { id, message_id: `<${id}@mail.resend.example>` });
  }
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
  resend.gets = [];
  resend.noMessageId = new Set();
  resend.onGet = undefined;
  resend.status = 200;
  forgetPaidAccounts();
  const main = new DatabaseSync(":memory:");
  main.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, created_at TEXT, brand TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL);
  `);
  for (const m of ["0026_mail_domain", "0064_mail_domains", "0053_app_mail", "0066_outreach"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  main.prepare(`INSERT INTO "user" (id, email, name) VALUES ('u1', 'founder@acme.example', 'Founder'), ('u2', 'other@beta.example', 'Other')`).run();
  main.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', '2026-01-01'), ('c3', 'u1', 'Acme Two', 'acme-two', '2026-01-01'), ('c2', 'u2', 'Beta', 'beta', '2026-01-01')`).run();
  const DB = fakeD1(main);
  const workerEnv: any = { DB, BETTER_AUTH_SECRET: SECRET, OUTREACH_HASH_KEY: HASH_KEY, RESEND_API_KEY: "re_test", ...env };
  const paused: string[] = [];
  const companies: Record<string, { co: DatabaseSync; sql: any; sender: MailSender }> = {};
  for (const id of ["c1", "c2", "c3"]) {
    const co = new DatabaseSync(":memory:");
    co.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, reply_to TEXT, origin TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, created_at TEXT, outreach TEXT, auth TEXT, person INTEGER)`);
    PERSON_TRIGGER(co);
    co.exec(MAIL_QUOTA_TABLE_SQL);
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
        if (out.paused) paused.push(out.paused);
        return { ok: true };
      },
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
  return { main, DB, workerEnv, companies, c, wrote, send, quota, events, optOuts, paused, stored };
}

const r = (x: any) => x as any;

await test("B1/B2: only an authenticated person who wrote is known; Reply-To, an unauthenticated From, an auto-reply or an inbox row alone isn't", async () => {
  const t = setup();
  // A stranger: a first contact
  assert.equal(r(await t.send("prospect@business.example")).outreach?.firstContact, true);
  // An inbox row alone (an inbound mail stored without proof) makes nobody known
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, reply_to, origin, needs_reply, created_at) VALUES ('x', 'Hi', 'Hi', 'founder-alt@gmail.com', 'acme@openpolsia.app', 'victim@prospect.example', 'external', 1, ?)`).run(new Date().toISOString());
  assert.equal(r(await t.send("victim@prospect.example")).outreach?.firstContact, true, "Reply-To laundering");
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('y', 'Out of office', 'Away', 'ooo@prospect.example', 'acme@openpolsia.app', 'external', 0, ?)`).run(new Date().toISOString());
  assert.equal(r(await t.send("ooo@prospect.example")).outreach?.firstContact, true, "an auto-reply");
  // A recorded authenticated mail: known, by its key (case, dots, +tag)
  t.wrote("John.Doe@gmail.com");
  const known = r(await t.send("johndoe+x@googlemail.com"));
  assert.equal(known.outreach, undefined);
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

await test("B3 known: only a live buyer who paid (not a Customer, a setup checkout, an unpaid invoice), a confirmed subscriber; not app email, a pending sign-up or anything the agent writes", async () => {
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
  assert.equal(r(await t.send("new@client.example")).outreach, undefined, "an invoice to a new customer: no footer");
  t.c.co.exec(`CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT)`);
  t.c.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'sub@gmail.com', 'confirmed'), ('production', 'pend@x.example', 'pending')`).run();
  assert.equal(r(await t.send("s.u.b+news@gmail.com")).outreach, undefined);
  assert.equal(r(await t.send("pend@x.example")).outreach?.firstContact, true);
  t.c.co.exec(`CREATE TABLE app_email (env TEXT, to_addr TEXT, status TEXT)`);
  t.c.co.prepare(`INSERT INTO app_email VALUES ('production', 'emailed@x.example', 'delivered')`).run();
  assert.equal(r(await t.send("emailed@x.example")).outreach?.firstContact, true, "the apps emailing someone doesn't make them known");
  // outreach: true on someone known: a first contact all the same
  t.wrote("customer@shop.example");
  assert.equal(r(await t.send("customer@shop.example", { outreach: true })).outreach?.firstContact, true);
});

await test("never outreach, not even with outreach: true: this company's DNS-verified domains, the founder, confirmed colleagues; not the shared apps domain or what the agent alone made", async () => {
  const t = setup();
  const first = async (to: string, extra: Record<string, unknown> = {}) => {
    t.quota();
    const out = r(await t.send(to, extra));
    assert.ok(out.sent, `${to}: ${out.error}`);
    return out.outreach?.firstContact === true;
  };
  const ins = t.main.prepare(`INSERT INTO mail_domain (domain, company_id, local_part, status, created_at) VALUES (?, ?, 'hello', ?, '2026-11-01')`);
  ins.run("acme.com", "c1", "verified");
  ins.run("pending.example", "c1", "pending");
  ins.run("beta.example", "c2", "verified");
  assert.equal(await first("sales@acme.com", { outreach: true }), false);
  assert.equal(await first("ceo@pending.example"), true, "an unverified domain is anyone's");
  assert.equal(await first("ceo@beta.example"), true, "another company's domain");
  assert.equal(await first("acme@openpolsia.app"), true, "the shared apps domain exempts nobody");
  assert.equal(await first("Founder+x@acme.example", { outreach: true }), false);
  t.main.exec(`CREATE TABLE social_invite (id TEXT, company_id TEXT, email TEXT, email_verified_at INTEGER, revoked_at INTEGER)`);
  t.main.exec(`CREATE TABLE social_account (company_id TEXT, owner_kind TEXT, owner_email TEXT, email_verified_at INTEGER)`);
  t.main.prepare(`INSERT INTO social_invite VALUES ('i1', 'c1', 'typed@colleague.example', NULL, NULL), ('i2', 'c1', 'Sam@Colleague.example', 1, NULL), ('i3', 'c1', 'gone@colleague.example', 1, 5), ('i4', 'c2', 'other@colleague.example', 1, NULL)`).run();
  t.main.prepare(`INSERT INTO social_account VALUES ('c1', 'colleague', 'kim@colleague.example', 1), ('c1', 'colleague', 'unproven@colleague.example', NULL)`).run();
  assert.equal(await first("typed@colleague.example"), true, "an invite the agent made, not confirmed");
  assert.equal(await first("sam@colleague.example", { outreach: true }), false);
  assert.equal(await first("gone@colleague.example"), true, "a revoked invite");
  assert.equal(await first("other@colleague.example"), true, "another company's colleague");
  assert.equal(await first("kim@colleague.example"), false);
  assert.equal(await first("unproven@colleague.example"), true);
});

await test("a first contact: the opt-out line, List-Unsubscribe one-click, the outreach tags; other company mail is tagged too; a retry of sendMail is one email at Resend", async () => {
  const t = setup();
  await t.send("prospect@business.example");
  const call = resend.calls[0];
  assert.deepEqual(call.to, ["prospect@business.example"]);
  assert.equal(call.html, undefined, "plain text only");
  const url = await optOutUrl(SECRET, "c1", "prospect@business.example");
  assert.equal(call.text, `A personal note.\n\n--\nNot interested? Reply "no" and we won't write again. Or open: ${url}`);
  assert.deepEqual(call.headers, { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  assert.deepEqual(call.tags, [
    { name: "op_company", value: "c1" },
    { name: "op_kind", value: "outreach" }
  ]);
  t.wrote("customer@shop.example");
  await t.send("customer@shop.example");
  assert.deepEqual(resend.calls[1].tags, [
    { name: "op_company", value: "c1" },
    { name: "op_kind", value: "mail" }
  ]);
  assert.match(String(r(await t.send("a@x.example, b@x.example")).error), /exactly one/);
  // The breaker's numbers count every company email (the first contact and the reply)
  assert.equal((t.main.prepare(`SELECT sent FROM app_mail_stat WHERE scope = 'apps'`).get() as any).sent, 2);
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
  // A complaint or bounce about mail to a known contact counts for the breaker too
  await handleOutboundEvent(t.workerEnv, { type: "email.bounced", data: { email_id: one.resend_id, to: ["customer@shop.example"], tags: { op_company: "c1", op_kind: "mail" }, bounce: { type: "Permanent", subType: "General" } } }, "evt_known_bounce");
  assert.equal((t.main.prepare(`SELECT bounced FROM app_mail_stat WHERE scope = 'apps'`).get() as any).bounced, 1);
});

await test("caps: per company (the var; 0 off), per founder across companies, the platform, the breaker; one per address per 30 days for all of a founder's companies", async () => {
  const t = setup({ OUTREACH_DAILY_LIMIT: "3" });
  for (const n of [1, 2, 3]) assert.equal(r(await t.send(`p${n}@business.example`)).sent, true);
  assert.match(r(await t.send("p4@business.example")).error, /already sent 3 first emails today/);
  t.wrote("customer@shop.example");
  assert.equal(r(await t.send("customer@shop.example")).sent, true, "mail to someone known still goes");
  // The same address from the founder's other company: refused; another founder: fine
  assert.match(String(r(await t.send("p1@business.example", {}, t.companies.c3)).error), /first email on .*for all of the founder's companies/);
  assert.equal(r(await t.send("p1@business.example", {}, t.companies.c2)).sent, true);
  // After 30 days: once more (company row and the founder's row older)
  t.c.co.prepare(`UPDATE outreach_sent SET at = ?`).run(Date.now() - 31 * 86400_000);
  t.main.prepare(`UPDATE outreach_first SET at = ?`).run(new Date(Date.now() - 31 * 86400_000).toISOString());
  assert.equal(r(await t.send("p1@business.example", {}, t.companies.c3)).sent, true);
  // Per founder: userDaily over all their companies
  const u = setup({ OUTREACH_DAILY_LIMIT: "100" });
  let sent = 0;
  for (let i = 0; i < OUTREACH_LIMITS.userDaily + 2; i++) {
    const co = i % 2 ? u.companies.c3 : u.c;
    u.quota(co);
    const out = r(await u.send(`q${i}@business.example`, {}, co));
    if (out.sent) sent++;
    else assert.match(out.error, /from all of this founder's companies/);
  }
  assert.equal(sent, OUTREACH_LIMITS.userDaily);
  // The platform's cap, and the breaker: first contacts stop, replies go
  const p = setup();
  p.main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'outreach', 2000)`).run(new Date().toISOString().slice(0, 10));
  assert.match(String(r(await p.send("x@business.example")).error), /used up for all companies/);
  p.main.exec(`DELETE FROM daily_cap`);
  p.main.prepare(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, 'now', 'test')`).run();
  assert.match(String(r(await p.send("x@business.example")).error), /paused first emails for all companies/);
  p.wrote("known@x.example");
  assert.equal(r(await p.send("known@x.example")).sent, true);
  assert.deepEqual(Object.fromEntries((p.c.co.prepare(`SELECT kind, n FROM mail_quota`).all() as any[]).map((x) => [x.kind, x.n])), { mail: 1, outreach: 0 }, "refusals gave their places back");
  // Off; no hash key: no first contact at all
  const off = setup({ OUTREACH_DAILY_LIMIT: "0" });
  assert.match(String(r(await off.send("p@business.example")).error), /outreach\) are off/);
  const nokey = setup({ OUTREACH_HASH_KEY: "" });
  assert.match(String(r(await nokey.send("p@business.example")).error), /isn't available here/);
  const big = setup({ OUTREACH_DAILY_LIMIT: "100000" });
  assert.equal(r(await big.send("p@business.example")).outreach.limit, OUTREACH_LIMITS.dailyMax);
});

await test("suppression lists: the company's; the platform's (hashed, a generic refusal that still uses a place, so it can't be probed for free); a failed send gives every place back; two at once: one goes", async () => {
  const t = setup();
  t.c.co.exec(`CREATE TABLE app_mail_suppression (address TEXT PRIMARY KEY, reason TEXT, app TEXT, at TEXT)`);
  t.c.co.prepare(`INSERT INTO app_mail_suppression VALUES ('gone@x.example', 'bounced', 'site', '2026-01-01')`).run();
  assert.match(String(r(await t.send("Gone+x@x.example")).error), /on this company's suppression list/);
  t.main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, 'complained', '2026-01-01')`).run(await addressHash(HASH_KEY, "spam.hater@gmail.com"));
  for (let i = 0; i < 5; i++) {
    const out = r(await t.send("spamhater@gmail.com"));
    assert.equal(out.error, "Not sent: OpenPolsia doesn't send a first email to spamhater@gmail.com.");
  }
  assert.equal((t.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'outreach'`).get() as any).n, 5, "each probe used a place");
  assert.equal(resend.calls.length, 0);
  // Without the list (D1 fails): refused, never sent unchecked
  t.main.exec(`ALTER TABLE mail_suppression RENAME TO ms_off`);
  assert.match(String(r(await t.send("p@business.example")).error), /couldn't check this address/);
  t.main.exec(`ALTER TABLE ms_off RENAME TO mail_suppression`);
  // Resend refuses: every place comes back and the address isn't taken
  const caps = () => Object.fromEntries((t.main.prepare(`SELECT kind, n FROM daily_cap`).all() as any[]).map((x) => [x.kind, x.n]));
  const before = caps();
  resend.status = 422;
  assert.match(String(r(await t.send("p@business.example")).error), /Failed to send/);
  resend.status = 200;
  await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual(caps(), before);
  assert.equal(t.main.prepare(`SELECT COUNT(*) AS n FROM outreach_first`).get()!.n, 0);
  assert.equal(r(await t.send("p@business.example")).sent, true);
  const both = await Promise.all([t.send("q@business.example"), t.send("q@business.example")]);
  assert.equal(both.filter((x: any) => x.sent).length, 1);
  // The D1 lists hold no address
  const dump = JSON.stringify([...t.main.prepare(`SELECT * FROM outreach_first`).all(), ...t.main.prepare(`SELECT * FROM mail_suppression`).all()]);
  assert.doesNotMatch(dump, /@/);
});

await test("replies: only the first reply is read for a plain no (more languages, HTML-only), it stays waiting; the block covers the founder's companies until they write again; markNoReply saidNo", async () => {
  for (const s of ["No.", "  STOP!!  ", "no thanks", "Not interested.", "Please take me off your list", "Unsubscribe me", "Nee, dank je", "Nein danke", "Non merci", "No gracias"]) assert.ok(saysNo("Re: Hello", s), s);
  assert.ok(saysNo("Unsubscribe", ""));
  assert.ok(!saysNo("Re: Hello", "No, but tell me the price for 10."));
  assert.ok(!saysNo("Re: Hello", "No,\nwe don't have a supplier yet. Tell me more?"), "a lead, not a no");
  assert.ok(saysNo("Re: Hello", "No thanks\nBest, Jane Doe"), "a sign-off is fine");
  assert.ok(!saysNo("Re: no", "Sounds good, call me Tuesday."));
  assert.ok(!saysNo("Re: Hello", "> no\nYes please"));
  assert.ok(saysNo("Re: Hello", htmlToText("<div>No</div><div><br></div><div>On Mon, Acme wrote:</div><blockquote>A personal note.</blockquote>")));

  const t = setup();
  await t.send("jane@business.example");
  const inbound = (id: string, body: string, needs = true) => {
    t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Re: Hello', ?, 'jane@business.example', 'acme@openpolsia.app', 'external', ?, ?)`).run(id, body, needs ? 1 : 0, new Date(Date.now() + 1000).toISOString());
    return outreachInbound(t.c.sql, { id, from_addr: "jane@business.example", subject: "Re: Hello", body, needs_reply: needs });
  };
  // An auto-reply "no" isn't hers; it's still the first person's reply that counts
  assert.deepEqual(inbound("a1", "no", false), { tag: "reply" });
  // Her first reply: a real answer. A later "No" (to another question) is just an answer
  t.c.co.exec(`DELETE FROM email WHERE id = 'a1'`);
  assert.deepEqual(inbound("in-1", "Yes, interested!"), { tag: "reply" });
  assert.deepEqual(inbound("in-2", "No\n\nOn Mon, Acme wrote:\n> Do you need delivery on Tuesday?"), { tag: "reply" });
  assert.equal((t.c.co.prepare(`SELECT needs_reply FROM email WHERE id = 'in-2'`).get() as any).needs_reply, 1);

  // Lee says no in his first reply: tagged, still waiting, blocked for the founder
  const l = setup();
  await l.send("lee@business.example");
  l.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('n1', 'Re: Hello', 'No', 'lee@business.example', 'acme@openpolsia.app', 'external', 1, ?)`).run(new Date().toISOString());
  const no = outreachInbound(l.c.sql, { id: "n1", from_addr: "lee@business.example", subject: "Re: Hello", body: "No", needs_reply: true });
  assert.equal(no.tag, "said_no");
  await blockForFounder(l.workerEnv, "c1", no.block!.address, no.block!.reason);
  assert.deepEqual({ ...(l.c.co.prepare(`SELECT outreach, needs_reply FROM email WHERE id = 'n1'`).get() as any) }, { outreach: "said_no", needs_reply: 1 }, "a lead is never hidden");
  assert.match(r(await l.send("lee@business.example")).error, /asked not to get email from this company \(they said no/);
  assert.match(r(await l.send("lee@business.example", {}, l.companies.c3)).error, /asked not to/, "the founder's other company");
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
});

await test("the opt-out link: signed, a page with a button (scanners change nothing), the POST blocks this company and the founder's others", async () => {
  const t = setup();
  await t.send("lee@business.example");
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

await test("webhook: the platform list (hashed; bounces expire, complaints stay; the owner removes one); pair blocks for any company mail; the guard pauses outreach only; the breaker's numbers", async () => {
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

  // A complaint about mail to a known contact: that pair is blocked (no guard)
  t.wrote("known@shop.example");
  const k = r(await t.send("known@shop.example"));
  await ev("evt_k", "email.complained", { email_id: k.resend_id, to: ["known@shop.example"], tags: { op_company: "c1", op_kind: "mail" } });
  assert.match(String(r(await t.send("known@shop.example")).error), /marked an earlier email as spam/);
  assert.equal(t.paused.length, 0);

  // 50 first contacts, 2 hard bounces: going; a third: paused, replies still go
  const ids: string[] = [];
  for (let i = 0; i < 50; i++) {
    if (i % 10 === 0) t.quota();
    if (i === 25) t.main.exec(`DELETE FROM daily_cap`);
    const out = r(await t.send(`p${i}@business.example`));
    assert.equal(out.sent, true, String(out.error));
    ids.push(out.resend_id);
  }
  t.quota();
  const bounce = (n: number) => ev(`evt_bounce_${n}`, "email.bounced", { email_id: ids[n], to: [`p${n}@business.example`], tags: [{ name: "op_company", value: "c1" }, { name: "op_kind", value: "outreach" }], bounce: { type: "Permanent", subType: "General" } });
  await bounce(0);
  await bounce(1);
  await bounce(1);
  assert.equal(t.events.filter((e) => e.kind === "outreach").length, 2, "a retried event is handled once");
  assert.equal(outreachPaused(t.c.sql), null);
  await bounce(2);
  assert.equal(t.paused.length, 1);
  assert.match(t.paused[0], /3 of the company's 50 first emails of the last 14 days bounced/);
  assert.match(String(r(await t.send("new@business.example")).error), /outreach is paused: 3 of/);
  t.wrote("customer@shop.example");
  assert.equal(r(await t.send("customer@shop.example")).sent, true);
  assert.deepEqual(unpauseOutreach(t.c.sql), { ok: true, wasPaused: true });
  assert.equal(r(await t.send("new@business.example")).sent, true);
  assert.equal((outreachStatus(t.c.sql, t.workerEnv) as any).guard.pauseReasonNow, null);
  // Outreach bounces count in the breaker's "apps" numbers
  assert.equal((t.main.prepare(`SELECT bounced FROM app_mail_stat WHERE scope = 'apps'`).get() as any).bounced, 3);

  // One complaint about outreach: paused at once, and the address blocked for the founder
  const c = setup();
  const one = r(await c.send("angry@business.example"));
  await handleOutboundEvent(c.workerEnv, { type: "email.complained", data: { email_id: one.resend_id, to: ["angry@business.example"], tags: { op_company: "c1", op_kind: "outreach" } } }, "evt_c1");
  assert.match(c.paused[0], /marked the company's outreach email as spam/);
  assert.match(String(r(await c.send("angry@business.example", {}, c.companies.c3)).error), /marked an earlier email as spam/);
  await handleOutboundEvent(c.workerEnv, { type: "email.complained", data: { email_id: "re_q", to: ["z@x.example"], tags: { op_company: "c1;drop", op_kind: "outreach" } } }, "evt_c2");
  assert.equal(c.events.length, 1, "a malformed company tag is ignored");
});

await test("re-review: an answer (even unauthenticated) ends the 30-day wait (footer and caps stay); people who wrote before the deploy are known once backfilled; D1 down for the founder's block: refused; the first reply found by key", async () => {
  const t = setup();
  const inbound = (id: string, from: string, at: string, needs = 1) =>
    t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Re: Hello', 'Thanks, and the invoice?', ?, 'acme@openpolsia.app', 'external', ?, ?)`).run(id, from, needs, at);
  // A customer whose mail never authenticates: the company may answer each of their mails
  assert.equal(r(await t.send("customer@shop.example")).outreach?.firstContact, true);
  assert.match(String(r(await t.send("customer@shop.example")).error), /hasn't answered/);
  await new Promise((res) => setTimeout(res, 5));
  inbound("u1", "Customer+orders@Shop.example", new Date().toISOString());
  await new Promise((res) => setTimeout(res, 5));
  const again = r(await t.send("customer@shop.example"));
  assert.equal(again.sent, true);
  assert.equal(again.outreach?.firstContact, true, "still the footer and the caps");
  await new Promise((res) => setTimeout(res, 5));
  const fourth = r(await t.send("customer@shop.example"));
  assert.match(String(fourth.error), /hasn't answered/, "one answer per mail of theirs");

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
  assert.equal(r(await b.send("oldcustomer@gmail.com")).outreach, undefined, "known, by key");
  assert.equal(r(await b.send("newsletter@list.example")).outreach?.firstContact, true);
  assert.equal(r(await b.send("later@x.example")).outreach?.firstContact, true);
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

  // The first reply is found by address key: a +tag variant's later "No" is not their first reply
  const k = setup();
  await k.send("lee@gmail.com");
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  k.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('f1', 'Re', 'Tell me more', 'l.ee+x@googlemail.com', 'acme@openpolsia.app', 'external', 1, ?)`).run(at(1000));
  k.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('f2', 'Re', 'No', 'lee@gmail.com', 'acme@openpolsia.app', 'external', 1, ?)`).run(at(2000));
  assert.equal(outreachInbound(k.c.sql, { id: "f2", from_addr: "lee@gmail.com", subject: "Re", body: "No", needs_reply: true }).tag, "reply");
});

await test("final check: Stripe-known buyers (a refund or dispute takes them back, the platform list still applies, 20 new a day); auto-replies don't end the 30-day wait; the legacy backfill stops at the PR's time", async () => {
  const t = setup();
  const paid = (email: string, pi: string) => stripeCustomer({ type: "checkout.session.completed", data: { object: { payment_status: "paid", amount_total: 1000, payment_intent: pi, customer_details: { email } } } })!;
  const a = paid("buyer@shop.example", "pi_1");
  assert.deepEqual(a, { email: "buyer@shop.example", ref: "pi_1" });
  assert.equal(recordStripeContact(t.c.sql, a.email, a.ref), true);
  assert.equal(r(await t.send("buyer@shop.example")).outreach, undefined, "known: no footer");
  // A partial refund changes nothing; a full one takes the contact back
  assert.deepEqual(stripeLostRefs({ type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_1", refunded: false } } }), []);
  assert.deepEqual(stripeLostRefs({ type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_1", refunded: true } } }), ["ch_1", "pi_1"]);
  assert.equal(forgetStripeContacts(t.c.sql, ["ch_1", "pi_1"]), 1);
  t.quota();
  assert.equal(r(await t.send("buyer@shop.example", { body: "After the refund." })).outreach?.firstContact, true, "refunded: a stranger again");
  // A dispute does the same; another payment of the same buyer keeps them known
  recordStripeContact(t.c.sql, "two@shop.example", "pi_2");
  recordStripeContact(t.c.sql, "two@shop.example", "pi_3");
  assert.deepEqual(stripeLostRefs({ type: "charge.dispute.created", data: { object: { charge: "ch_2", payment_intent: "pi_2" } } }), ["ch_2", "pi_2"]);
  forgetStripeContacts(t.c.sql, ["ch_2", "pi_2"]);
  assert.equal(r(await t.send("two@shop.example")).outreach, undefined, "still known from pi_3");
  forgetStripeContacts(t.c.sql, ["pi_3"]);
  t.quota();
  assert.equal(r(await t.send("two@shop.example")).outreach?.firstContact, true, "no payment left: a stranger again");
  // Known only from a payment: the platform's list still applies
  recordStripeContact(t.c.sql, "listed@shop.example", "pi_4");
  t.main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, 'complained', '2026-01-01')`).run(await addressHash(HASH_KEY, "listed@shop.example"));
  assert.match(String(r(await t.send("listed@shop.example")).error), /doesn't send email to listed@shop\.example/);
  // ... but not to someone who wrote (their own mail is the proof)
  t.wrote("listed@shop.example");
  assert.equal(r(await t.send("listed@shop.example")).sent, true);
  // 20 new Stripe contacts a company a day; a known one again doesn't count
  const s = setup();
  let ok = 0;
  for (let i = 0; i < 25; i++) if (recordStripeContact(s.c.sql, `b${i}@shop.example`, `pi_b${i}`)) ok++;
  assert.equal(ok, 20);
  assert.equal(recordStripeContact(s.c.sql, "b0@shop.example", "pi_again"), true, "a buyer already known");
  s.quota();
  assert.equal(r(await s.send("b24@shop.example")).outreach?.firstContact, true, "ignored: a stranger");

  // An auto-reply (not a person: needs_reply 0 when it arrived) doesn't end the 30-day wait
  const w = setup();
  await w.send("p@prospect.example");
  await new Promise((res) => setTimeout(res, 5));
  w.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('ooo', 'Out of office', 'Away', 'p@prospect.example', 'acme@openpolsia.app', 'external', 0, ?)`).run(new Date().toISOString());
  assert.match(String(r(await w.send("p@prospect.example")).error), /hasn't answered/);
  // A person's mail does, also once the company answered it (needs_reply 0 then, person stays 1)
  w.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('hi', 'Re', 'Tell me more', 'p@prospect.example', 'acme@openpolsia.app', 'external', 1, ?)`).run(new Date(Date.now() + 2).toISOString());
  w.c.co.exec(`UPDATE email SET needs_reply = 0 WHERE id = 'hi'`);
  await new Promise((res) => setTimeout(res, 5));
  assert.equal(r(await w.send("p@prospect.example")).sent, true);

  // The legacy backfill takes only mail from before the PR was opened
  const b = setup();
  const ins = (id: string, from: string, at: string) =>
    b.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Order', 'Where?', ?, 'acme@openpolsia.app', 'external', 1, ?)`).run(id, from, at);
  ins("l1", "before@x.example", "2026-12-06T22:33:56.999Z");
  ins("l2", "after@x.example", "2026-12-06T22:33:57.500Z");
  ins("l3", "planted@x.example", new Date().toISOString());
  assert.equal(backfillLegacyContacts(b.c.sql), 1);
  assert.equal(LEGACY_BEFORE, "2026-12-06T22:33:57.000Z");
  assert.equal(r(await b.send("before@x.example")).outreach, undefined);
  assert.equal(r(await b.send("after@x.example")).outreach?.firstContact, true);
  assert.equal(r(await b.send("planted@x.example")).outreach?.firstContact, true);
});

// ---------- Follow-ups from an own domain, replies to both places, the warm-up ----------

/** c1 sends from its own verified domain acme.com (its MX elsewhere: not receiving here) */
function ownDomain(t: ReturnType<typeof setup>, receiving = 0) {
  t.main.prepare(`INSERT INTO mail_domain (domain, company_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES ('acme.com', 'c1', 'hello', 1, 'verified', ?, '2026-11-01', '2026-11-01')`).run(receiving);
}
/** u1 paid (a wallet top-up): c1 and c3 are paying companies */
function paid(t: ReturnType<typeof setup>) {
  t.main.exec(`CREATE TABLE IF NOT EXISTS wallet_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL, amount_micros INTEGER NOT NULL, company_id TEXT, day TEXT, ref TEXT NOT NULL UNIQUE, stripe_id TEXT, note TEXT, actor TEXT, created_at TEXT NOT NULL)`);
  t.main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 10000000, 'topup:1', 'pi_w1', '2026-12-01')`).run();
  forgetPaidAccounts();
}
const followUp = (t: ReturnType<typeof setup>, emailId: string, extra: Record<string, unknown> = {}) =>
  sendCompanyEmail(t.c.sender, { body: "Just checking in on my note below.", followUpOf: emailId, ...extra } as any);
const later = () => new Promise((res) => setTimeout(res, 5));

await test("follow-ups from a paying company's own domain: in the thread (Re:, In-Reply-To, References), past the daily cap and the 30 days, opt-out again, no place of the daily email limit; from the same address to the same person, with the thread's subject", async () => {
  const t = setup({ OUTREACH_DAILY_LIMIT: "1" });
  ownDomain(t);
  paid(t);
  const first = r(await t.send("pat@prospect.example", { from: "lisa@acme.com" }));
  assert.equal(first.outreach?.firstContact, true);
  assert.match(first.outreach.note, /followUpOf/);
  // The day's one first contact is used, and the 30 days hold for pat
  assert.match(String(r(await t.send("quinn@prospect.example", { from: "lisa@acme.com" })).error), /already sent 1 first emails today/);
  const again = r(await t.send("pat@prospect.example", { from: "lisa@acme.com", subject: "Hello again" }));
  assert.match(String(again.error), /hasn't answered.*followUpOf/);

  const one = r(await followUp(t, first.email_id));
  assert.equal(one.sent, true, String(one.error));
  assert.equal(one.outreach?.followUp, true);
  assert.equal(one.outreach?.firstContact, false);
  const call = resend.calls.at(-1);
  assert.equal(call.from, "Acme <lisa@acme.com>");
  assert.deepEqual(call.to, ["pat@prospect.example"]);
  assert.equal(call.subject, "Re: Hello");
  assert.match(call.text, /^Just checking in on my note below\.\n\n--\nNot interested\? Reply "no"/);
  assert.match(call.headers["List-Unsubscribe"], /\/outreach\/no\?/);
  assert.equal(call.headers["In-Reply-To"], `<${first.resend_id}@mail.resend.example>`);
  assert.equal(call.headers.References, `<${first.resend_id}@mail.resend.example>`);
  assert.deepEqual(call.tags, [{ name: "op_company", value: "c1" }, { name: "op_kind", value: "outreach" }]);
  // A second follow-up of the first: References has the whole thread; Message-IDs read once
  const two = r(await followUp(t, one.email_id, { body: "One last note." }));
  assert.equal(two.sent, true, String(two.error));
  assert.equal(resend.calls.at(-1).subject, "Re: Hello");
  assert.equal(resend.calls.at(-1).headers["In-Reply-To"], `<${one.resend_id}@mail.resend.example>`);
  assert.equal(resend.calls.at(-1).headers.References, `<${first.resend_id}@mail.resend.example> <${one.resend_id}@mail.resend.example>`);
  assert.deepEqual(resend.gets, [first.resend_id, one.resend_id]);
  // Follow-ups (and a paying company's first contacts from its own domain) take no place of the daily email limit
  assert.equal(Number((t.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'mail'`).get() as any)?.n) || 0, 0);
  // The breaker's numbers: only the first contact counts as sent
  assert.equal((t.main.prepare(`SELECT sent FROM app_mail_stat WHERE scope = 'apps'`).get() as any).sent, 1);
  // A follow-up keeps the thread's subject: another one is refused, the same one goes
  assert.match(String(r(await followUp(t, two.email_id, { subject: "A new offer!" })).error), /keeps the thread's subject \(Re: Hello\): leave subject out/);
  assert.equal(r(await followUp(t, two.email_id, { subject: "Re: Hello" })).sent, true);
  assert.equal(resend.calls.at(-1).subject, "Re: Hello");
  // At most one Resend GET a follow-up: a follow-up of the first again reads nothing
  const gets = resend.gets.length;
  assert.equal(r(await followUp(t, first.email_id, { body: "Again." })).sent, true);
  assert.equal(resend.gets.length, gets);
  assert.equal(resend.calls.at(-1).headers["In-Reply-To"], `<${first.resend_id}@mail.resend.example>`);
  // Resend has no Message-ID for one: kept as none, never asked again; the follow-up goes without the headers
  t.c.co.exec(`DELETE FROM mail_quota WHERE kind = 'outreach'`);
  const sam = r(await t.send("sam@prospect.example", { from: "lisa@acme.com", subject: "Hi Sam" }));
  assert.equal(sam.sent, true, String(sam.error));
  resend.noMessageId.add(sam.resend_id);
  const samOne = r(await followUp(t, sam.email_id));
  assert.equal(samOne.sent, true, String(samOne.error));
  assert.equal(resend.calls.at(-1).headers["In-Reply-To"], undefined);
  assert.equal(resend.calls.at(-1).subject, "Re: Hi Sam");
  const before = resend.gets.length;
  assert.equal(r(await followUp(t, sam.email_id, { body: "Once more." })).sent, true);
  assert.equal(resend.gets.length, before, "a missing Message-ID is not asked again");
  // A 30-day-old first contact (the founder's D1 record gone): follow-ups still go
  t.c.co.prepare(`UPDATE outreach_sent SET at = at - ? WHERE root IS NULL`).run(31 * 86400_000);
  assert.equal(r(await followUp(t, first.email_id, { body: "Back from the holidays." })).sent, true);

  // Same address and person only; ids that aren't outreach
  assert.match(String(r(await followUp(t, first.email_id, { from: "tom@acme.com" })).error), /from the address of the earlier email \(lisa@acme\.com\)/);
  assert.match(String(r(await followUp(t, first.email_id, { to: "other@prospect.example" })).error), /to the person of the earlier email/);
  assert.match(String(r(await followUp(t, "no-such-id")).error), /email_id of an email the company sent/);
  t.wrote("customer@shop.example");
  const known = r(await t.send("customer@shop.example", { from: "lisa@acme.com" }));
  assert.match(String(r(await followUp(t, known.email_id)).error), /must be an outreach email/);
});

await test("follow-ups from the brand address: at most 3 a thread, 24 hours after the thread's last email, each a place of the company's daily outreach and email limits; the 30-day rule for a new first email stays", async () => {
  const b = setup();
  const brandFirst = r(await b.send("pat@prospect.example"));
  assert.equal(brandFirst.outreach?.firstContact, true);
  assert.match(brandFirst.outreach.note, /from this shared address at most 3, a day apart/);
  assert.match(String(r(await b.send("pat@prospect.example", { subject: "Again" })).error), /hasn't answered.*followUpOf/);
  // Under 24 hours after the first email: refused
  assert.match(String(r(await followUp(b, brandFirst.email_id)).error), /at least 24 hours apart; the next one in this thread from /);
  const dayLater = () => b.c.co.exec(`UPDATE outreach_sent SET at = at - ${25 * 3600_000}`);
  const count = (kind: string) => Number((b.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = ?`).get(kind) as any)?.n) || 0;
  dayLater();
  const one = r(await followUp(b, brandFirst.email_id));
  assert.equal(one.sent, true, String(one.error));
  assert.equal(one.outreach?.followUp, true);
  assert.equal(resend.calls.at(-1).subject, "Re: Hello");
  assert.equal(resend.calls.at(-1).headers["In-Reply-To"], `<${brandFirst.resend_id}@mail.resend.example>`);
  assert.match(resend.calls.at(-1).text, /Not interested\? Reply "no"/);
  // Counted as today: the company's outreach limit and its daily email limit
  assert.equal(count("outreach"), 2);
  assert.equal(count("mail"), 2);
  // 24 hours after the thread's last email (the follow-up), not the first
  assert.match(String(r(await followUp(b, one.email_id)).error), /at least 24 hours apart/);
  dayLater();
  assert.equal(r(await followUp(b, one.email_id)).sent, true);
  dayLater();
  const three = r(await followUp(b, brandFirst.email_id));
  assert.equal(three.sent, true, String(three.error));
  dayLater();
  // The 4th follow-up of the thread: refused, whichever email it follows up
  assert.match(String(r(await followUp(b, three.email_id)).error), /at most 3 follow-ups, and this one had them.*own email domain/);
  assert.match(String(r(await followUp(b, brandFirst.email_id)).error), /at most 3 follow-ups/);
  // The company's daily outreach limit holds for them: refused, and nothing taken
  const q = r(await b.send("quinn@prospect.example"));
  dayLater();
  b.c.co.exec(`UPDATE mail_quota SET n = 20 WHERE kind = 'outreach'`);
  assert.match(String(r(await followUp(b, q.email_id)).error), /already sent 20 outreach emails today \(the outreach limit: first emails and follow-ups count\)/);
  assert.equal(count("outreach"), 20);
  // A failed send gives the place back
  b.c.co.exec(`UPDATE mail_quota SET n = 5 WHERE kind = 'outreach'`);
  resend.status = 500;
  assert.equal(r(await followUp(b, q.email_id)).error, "Failed to send email");
  resend.status = 200;
  assert.equal(count("outreach"), 5);
  assert.equal(b.c.co.prepare(`SELECT COUNT(*) AS n FROM outreach_sent WHERE status = 'sending'`).get()!.n, 0);
  // An own domain can't follow up a brand address's first email (same address only)
  ownDomain(b);
  assert.match(String(r(await followUp(b, q.email_id, { from: "lisa@acme.com" })).error), /from the address of the earlier email/);
});

await test("follow-ups from an own domain: no limit per thread and no gap (5 and more in a row); a paying company's take no place of any daily limit, a free company's count in its limits", async () => {
  const t = setup();
  ownDomain(t);
  paid(t);
  const first = r(await t.send("pat@prospect.example", { from: "lisa@acme.com" }));
  let last = first.email_id;
  for (let i = 0; i < 6; i++) {
    const out = r(await followUp(t, last, { body: `Note ${i}.` }));
    assert.equal(out.sent, true, `${i}: ${out.error}`);
    last = out.email_id;
  }
  assert.equal(t.c.co.prepare(`SELECT COUNT(*) AS n FROM outreach_sent WHERE root IS NOT NULL`).get()!.n, 6);
  assert.equal((t.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'outreach'`).get() as any).n, 1);
  assert.equal(Number((t.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'mail'`).get() as any)?.n) || 0, 0);
  // References: the thread's Message-IDs up to the one answered
  assert.equal(resend.calls.at(-1).headers.References.split(" ").length, 6);

  // A free company: no per-thread limit or gap either, but each follow-up is a place of its daily limits (paying lifts them)
  const f = setup({ OUTREACH_DAILY_LIMIT: "4" });
  ownDomain(f);
  const ff = r(await f.send("pat@prospect.example", { from: "lisa@acme.com" }));
  let prev = ff.email_id;
  for (let i = 0; i < 3; i++) {
    const out = r(await followUp(f, prev, { body: `Free note ${i}.` }));
    assert.equal(out.sent, true, `${i}: ${out.error}`);
    prev = out.email_id;
  }
  assert.equal((f.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'outreach'`).get() as any).n, 4);
  assert.equal((f.c.co.prepare(`SELECT n FROM mail_quota WHERE kind = 'mail'`).get() as any).n, 4);
  assert.match(String(r(await followUp(f, prev)).error), /already sent 4 outreach emails today.*Paying \(a wallet top-up or the plan\) lifts this limit/);
});

await test("follow-ups: refused after a no, a bounce, a complaint or an answer; the outreach off switch, the breaker and the platform list hold", async () => {

  const t = setup();
  ownDomain(t);
  const to = (n: string) => `${n}@prospect.example`;
  const firsts: Record<string, any> = {};
  for (const n of ["no", "bounce", "spam", "answer", "listed", "fine"]) {
    firsts[n] = r(await t.send(to(n), { from: "lisa@acme.com" }));
    assert.equal(firsts[n].sent, true, String(firsts[n].error));
  }
  const ev = (id: string, type: string, data: Record<string, unknown>) => handleOutboundEvent(t.workerEnv, { type, created_at: new Date().toISOString(), data }, id);
  // A plain "no"
  await later();
  const no = { id: "in-no", from_addr: to("no"), subject: "Re: Hello", body: "No thanks", needs_reply: true };
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, ?, ?, ?, 'acme@openpolsia.app', 'external', 1, ?)`).run(no.id, no.subject, no.body, no.from_addr, new Date().toISOString());
  assert.equal(outreachInbound(t.c.sql, no).tag, "said_no");
  assert.match(String(r(await followUp(t, firsts.no.email_id)).error), /asked not to get email.*they said no/);
  // A hard bounce of the first email
  await ev("evt_fb", "email.bounced", { email_id: firsts.bounce.resend_id, to: [to("bounce")], tags: { op_company: "c1", op_kind: "outreach" }, bounce: { type: "Permanent", subType: "General" } });
  assert.match(String(r(await followUp(t, firsts.bounce.email_id)).error), /an earlier email to it bounced/);
  // An answer (even one the server couldn't authenticate): follow-ups stop, the answer is answered
  await later();
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('in-ans', 'Re: Hello', 'Tell me more', ?, 'acme@openpolsia.app', 'external', 1, ?)`).run(to("answer"), new Date().toISOString());
  assert.match(String(r(await followUp(t, firsts.answer.email_id)).error), /answered on .*follow-ups stop/);
  // The platform's list
  t.main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, 'complained', '2026-01-01')`).run(await addressHash(HASH_KEY, to("listed")));
  assert.match(String(r(await followUp(t, firsts.listed.email_id)).error), /doesn't send email to listed@/);
  // The breaker
  t.main.prepare(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, 'now', 'test')`).run();
  assert.match(String(r(await followUp(t, firsts.fine.email_id)).error), /paused outreach for all companies/);
  t.main.exec(`DELETE FROM app_mail_breaker`);
  // A complaint about a follow-up: the address is blocked, and the guard pauses the company's outreach
  const fu = r(await followUp(t, firsts.spam.email_id));
  assert.equal(fu.sent, true, String(fu.error));
  await ev("evt_fs", "email.complained", { email_id: fu.resend_id, to: [to("spam")], tags: { op_company: "c1", op_kind: "outreach" } });
  assert.match(String(t.paused[0]), /marked the company's outreach email as spam/);
  assert.match(String(r(await followUp(t, firsts.spam.email_id)).error), /marked an earlier email as spam/);
  assert.match(String(r(await followUp(t, firsts.fine.email_id)).error), /outreach is paused/);
  unpauseOutreach(t.c.sql);
  assert.equal(r(await followUp(t, firsts.fine.email_id)).sent, true);
  // OUTREACH_DAILY_LIMIT "0": outreach is off, follow-ups too
  t.workerEnv.OUTREACH_DAILY_LIMIT = "0";
  assert.match(String(r(await followUp(t, firsts.fine.email_id)).error), /outreach\) are off/);
});

await test("the guard: over first contacts in 14 days, follow-ups don't thin it out: 1 first contact, 50 follow-ups and a complaint about the first: paused; 3 bounces and 48 follow-ups: paused; the owner turns it back on", async () => {
  const ev = (t: ReturnType<typeof setup>, id: string, type: string, data: Record<string, unknown>) => handleOutboundEvent(t.workerEnv, { type, created_at: new Date().toISOString(), data }, id);
  const tags = { op_company: "c1", op_kind: "outreach" };
  // 1 first contact, 50 follow-ups, then a complaint about the first (the oldest email)
  const c = setup();
  ownDomain(c);
  paid(c);
  const first = r(await c.send("pat@prospect.example", { from: "lisa@acme.com" }));
  for (let i = 0; i < 50; i++) assert.equal(r(await followUp(c, first.email_id, { body: `Note ${i}.` })).sent, true);
  await ev(c, "evt_gc", "email.complained", { email_id: first.resend_id, to: ["pat@prospect.example"], tags });
  assert.match(String(c.paused[0]), /marked the company's outreach email as spam/);
  // ... and a complaint about a follow-up pauses too
  const c2 = setup();
  ownDomain(c2);
  const f2 = r(await c2.send("pat@prospect.example", { from: "lisa@acme.com" }));
  const fu2 = r(await followUp(c2, f2.email_id));
  await ev(c2, "evt_gc2", "email.complained", { email_id: fu2.resend_id, to: ["pat@prospect.example"], tags });
  assert.match(String(c2.paused[0]), /marked the company's outreach email as spam/);

  // 4 first contacts, 48 follow-ups (newer), then 3 of the first contacts bounce
  const t = setup();
  ownDomain(t);
  paid(t);
  const firsts: any[] = [];
  for (let i = 0; i < 4; i++) firsts.push(r(await t.send(`p${i}@prospect.example`, { from: "lisa@acme.com" })));
  for (let i = 0; i < 48; i++) assert.equal(r(await followUp(t, firsts[3].email_id, { body: `Note ${i}.` })).sent, true);
  const bounce = (i: number) => ev(t, `evt_gb_${i}`, "email.bounced", { email_id: firsts[i].resend_id, to: [`p${i}@prospect.example`], tags, bounce: { type: "Permanent", subType: "General" } });
  await bounce(0);
  await bounce(1);
  assert.equal(outreachPaused(t.c.sql), null, "2 bounces: not yet");
  await bounce(2);
  assert.match(String(t.paused[0]), /3 of the company's 4 first emails of the last 14 days bounced \(more than 5%\)/);
  assert.match(String(r(await followUp(t, firsts[3].email_id)).error), /outreach is paused: 3 of/);
  assert.match(String(r(await t.send("new@prospect.example", { from: "lisa@acme.com" })).error), /outreach is paused/);
  const st = outreachStatus(t.c.sql, t.workerEnv) as any;
  assert.equal(st.last30Days.followUps, 48);
  assert.equal(st.last30Days.bounced, 3);
  // The breaker's numbers: 4 sent (the first contacts), 3 bounced
  const stat = t.main.prepare(`SELECT sent, bounced FROM app_mail_stat WHERE scope = 'apps'`).get() as any;
  assert.deepEqual([stat.sent, stat.bounced], [4, 3]);
  unpauseOutreach(t.c.sql);
  assert.equal(r(await followUp(t, firsts[3].email_id)).sent, true);
  // Bounces older than 14 days don't count
  const o = setup();
  ownDomain(o);
  const of: any[] = [];
  for (let i = 0; i < 3; i++) of.push(r(await o.send(`q${i}@prospect.example`, { from: "lisa@acme.com" })));
  o.c.co.exec(`UPDATE outreach_sent SET status = 'bounced', at = at - ${15 * 86400_000} WHERE id IN (SELECT id FROM outreach_sent LIMIT 2)`);
  await ev(o, "evt_ob", "email.bounced", { email_id: of[2].resend_id, to: ["q2@prospect.example"], tags, bounce: { type: "Permanent", subType: "General" } });
  assert.equal(outreachPaused(o.c.sql), null);
});

await test("answers that a routing rule forwarded or dropped still stop follow-ups, and a plain no there blocks; a known contact gets no follow-up; the no and the answer are checked again right before the send; the platform cap alert at 80%", async () => {
  const t = setup();
  ownDomain(t);
  const a = r(await t.send("ann@prospect.example", { from: "lisa@acme.com" }));
  const b = r(await t.send("bo@prospect.example", { from: "lisa@acme.com" }));
  const c = r(await t.send("cy@prospect.example", { from: "lisa@acme.com" }));
  await later();
  // Forwarded, not authenticated: heard, follow-ups stop
  assert.deepEqual(outreachHeard(t.c.sql, { from_addr: "Ann@Prospect.example", subject: "Re: Hello", body: "Tell me more", person: true }), { heard: true });
  assert.match(String(r(await followUp(t, a.email_id)).error), /answered on .*follow-ups stop/);
  // Dropped, a plain no: blocked (also for the founder's other companies, by the DO)
  const no = outreachHeard(t.c.sql, { from_addr: "bo@prospect.example", subject: "Re: Hello", body: "No thanks", person: true });
  assert.deepEqual(no, { heard: true, block: { address: "bo@prospect.example", reason: "no" } });
  assert.match(String(r(await followUp(t, b.email_id)).error), /asked not to get email.*they said no/);
  // An auto-reply heard: follow-ups go on
  assert.deepEqual(outreachHeard(t.c.sql, { from_addr: "cy@prospect.example", subject: "Out of office", body: "Away", person: false }), { heard: true });
  assert.equal(r(await followUp(t, c.email_id)).sent, true);
  // Someone the company never wrote to: nothing kept
  assert.deepEqual(outreachHeard(t.c.sql, { from_addr: "stranger@x.example", subject: "Hi", body: "No", person: true }), { heard: false });
  assert.equal(t.c.co.prepare(`SELECT COUNT(*) AS n FROM outreach_heard WHERE address = 'stranger@x.example'`).get()!.n, 0);
  // An authenticated forward makes them known: normal mail, never a follow-up
  const d = r(await t.send("di@prospect.example", { from: "lisa@acme.com" }));
  await later();
  t.wrote("di@prospect.example");
  assert.match(String(r(await followUp(t, d.email_id)).error), /answered on/);
  const e = r(await t.send("ed@prospect.example", { from: "lisa@acme.com" }));
  t.c.co.exec(`CREATE TABLE IF NOT EXISTS list_subscriber (env TEXT, address TEXT, status TEXT)`);
  t.c.co.prepare(`INSERT INTO list_subscriber (env, address, status) VALUES ('production', 'ed@prospect.example', 'confirmed')`).run();
  assert.match(String(r(await followUp(t, e.email_id)).error), /someone the company knows now \(a confirmed subscriber\).*without followUpOf/);

  // The race: they answer while the follow-up is being made (during Resend's GET): not sent, places back
  const f = r(await t.send("fay@prospect.example", { from: "lisa@acme.com" }));
  const calls = resend.calls.length;
  const quota = t.c.co.prepare(`SELECT kind, n FROM mail_quota ORDER BY kind`).all();
  resend.onGet = () => {
    t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('in-fay', 'Re: Hello', 'Yes please', 'fay@prospect.example', 'acme@openpolsia.app', 'external', 1, ?)`).run(new Date(Date.now() + 1000).toISOString());
  };
  assert.match(String(r(await followUp(t, f.email_id)).error), /answered on .*follow-ups stop/);
  resend.onGet = undefined;
  assert.equal(resend.calls.length, calls, "nothing went to Resend");
  assert.deepEqual(t.c.co.prepare(`SELECT kind, n FROM mail_quota ORDER BY kind`).all(), quota, "places given back");
  assert.equal(t.c.co.prepare(`SELECT COUNT(*) AS n FROM outreach_sent WHERE status = 'sending'`).get()!.n, 0);
  // ... or say no then: not sent either
  const h = r(await t.send("hal@prospect.example", { from: "lisa@acme.com" }));
  const calls2 = resend.calls.length;
  resend.onGet = () => {
    outreachSuppress(t.c.sql, "hal@prospect.example", "no");
  };
  assert.match(String(r(await followUp(t, h.email_id)).error), /asked not to get email.*they said no/);
  resend.onGet = undefined;
  assert.equal(resend.calls.length, calls2);

  // The owner's alert once the platform's first contacts reach 80% of the cap
  const p = setup();
  const day = new Date().toISOString().slice(0, 10);
  p.main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'outreach', 1598)`).run(day);
  await p.send("one@prospect.example");
  assert.equal(p.main.prepare(`SELECT COUNT(*) AS n FROM alert_log WHERE kind = 'outreach_platform_cap'`).get()!.n, 0, "1599 of 2000: not yet");
  await p.send("two@prospect.example");
  assert.equal(p.main.prepare(`SELECT COUNT(*) AS n FROM alert_log WHERE kind = 'outreach_platform_cap'`).get()!.n, 1, "1600: the alert");
});

await test("replies also to the sender's own mailbox: two Reply-To addresses (the company inbox and the sending address) when turned on for that address; only on an own domain that doesn't receive here", async () => {
  const t = setup();
  ownDomain(t);
  const brandAddr = companyAddress("acme");
  const rows = await verifiedMailDomains(t.DB, "c1");
  // Off: Reply-To is the company inbox only (as before)
  await t.send("pat@prospect.example", { from: "lisa@acme.com" });
  assert.equal(resend.calls.at(-1).reply_to, brandAddr);
  const on = setReplyCopy(t.c.sql, "acme", rows, "Lisa@Acme.com", true) as any;
  assert.deepEqual(on, { address: "lisa@acme.com", on: true, replyTo: [brandAddr, "lisa@acme.com"] });
  assert.equal(replyCopyOn(t.c.sql, "lisa@acme.com"), true);
  t.quota();
  const first = r(await t.send("quinn@prospect.example", { from: "lisa@acme.com" }));
  assert.deepEqual(resend.calls.at(-1).reply_to, [brandAddr, "lisa@acme.com"]);
  // Follow-ups and replies from lisa@ too; tom@ (not turned on) keeps one
  assert.equal(r(await followUp(t, first.email_id)).sent, true);
  assert.deepEqual(resend.calls.at(-1).reply_to, [brandAddr, "lisa@acme.com"]);
  await t.send("ray@prospect.example", { from: "tom@acme.com" });
  assert.equal(resend.calls.at(-1).reply_to, brandAddr);
  // The answer reaches the company inbox, so follow-ups stop
  await later();
  t.c.co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES ('in-q', 'Re: Hello', 'Sounds good', 'quinn@prospect.example', ?, 'external', 1, ?)`).run(brandAddr, new Date().toISOString());
  assert.match(String(r(await followUp(t, first.email_id)).error), /follow-ups stop/);
  // Off again; refused for the brand address, another domain, or a domain that receives here
  assert.deepEqual((setReplyCopy(t.c.sql, "acme", rows, "lisa@acme.com", false) as any).replyTo, [brandAddr]);
  assert.equal(replyCopyOn(t.c.sql, "lisa@acme.com"), false);
  assert.match(String((setReplyCopy(t.c.sql, "acme", rows, brandAddr, true) as any).error), /shared address/);
  assert.match(String((setReplyCopy(t.c.sql, "acme", rows, "lisa@elsewhere.example", true) as any).error), /isn't a verified email domain/);
  const recv = setup();
  ownDomain(recv, 1);
  assert.match(String((setReplyCopy(recv.c.sql, "acme", await verifiedMailDomains(recv.DB, "c1"), "lisa@acme.com", true) as any).error), /already comes to the company inbox.*setMailRoute/);
});

await test("a Suppressed bounce of an outreach email marks its row (the warm-up's day isn't clean) but doesn't count for the pause", async () => {
  const t = setup();
  ownDomain(t);
  const out = r(await t.send("sup@prospect.example", { from: "lisa@acme.com" }));
  await handleOutboundEvent(t.workerEnv, { type: "email.bounced", created_at: new Date().toISOString(), data: { email_id: out.resend_id, to: ["sup@prospect.example"], tags: { op_company: "c1", op_kind: "outreach" }, bounce: { type: "Permanent", subType: "Suppressed" } } }, "evt_sup");
  assert.equal(t.c.co.prepare(`SELECT status FROM outreach_sent WHERE resend_id = ?`).get(out.resend_id)!.status, "suppressed");
  assert.equal(outreachPaused(t.c.sql), null);
});

await test("the warm-up: a paying company's first contacts from its own domain start at 20 a day, +10 per clean day (10+ first emails, none bounced or complained) in the last 30 days, up to 200; the founder's cap 300; free companies and the brand address keep 20", async () => {
  // The numbers
  const w = setup();
  ensureOutreach(w.c.sql);
  const DAY = 86400_000;
  const today = Math.floor(Date.now() / DAY) * DAY;
  const day = (ago: number, n: number, bad = 0, at = today - ago * DAY + 3600_000) => {
    for (let i = 0; i < n; i++) w.c.co.prepare(`INSERT INTO outreach_sent (address, at, status, warm) VALUES (?, ?, ?, 1)`).run(`d${ago}-${i}@x.example`, at + i, i < bad ? "bounced" : "sent");
  };
  assert.deepEqual(warmupLimit(w.c.sql, 20), { limit: 20, cleanDays: 0, ceiling: 200 });
  day(1, 10);
  day(2, 12);
  day(3, 10, 1); // a bounce: not clean
  day(4, 9); // too few to tell
  day(40, 10); // too long ago
  // From the brand address, or outreach: true to known contacts (warm 0): not counted
  for (let i = 0; i < 12; i++) w.c.co.prepare(`INSERT INTO outreach_sent (address, at, status, warm) VALUES (?, ?, 'sent', 0)`).run(`k${i}@x.example`, today - 6 * DAY + 3600_000 + i);
  // A suppressed one (Resend's list) makes the day dirty
  day(7, 10);
  w.c.co.exec(`UPDATE outreach_sent SET status = 'suppressed' WHERE address = 'd7-0@x.example'`);
  // Today's sends don't count yet; follow-ups never do
  day(0, 15);
  w.c.co.prepare(`INSERT INTO outreach_sent (address, at, status, root) VALUES ('f@x.example', ?, 'sent', 'r1')`).run(today - 5 * DAY);
  assert.deepEqual(warmupLimit(w.c.sql, 20), { limit: 40, cleanDays: 2, ceiling: 200 });
  for (let d = 8; d < 30; d++) day(d, 10);
  assert.equal(warmupLimit(w.c.sql, 20).limit, 200, "the ceiling");
  // The ceiling is fixed: 200 whatever OUTREACH_DAILY_LIMIT says
  assert.equal(warmupLimit(w.c.sql, 5).ceiling, 200);
  assert.equal(warmupLimit(w.c.sql, 5).limit, 200);
  assert.equal(warmupLimit(w.c.sql, 100).ceiling, 200);
  assert.equal(OUTREACH_WARMUP.step, 10);
  // A pause starts the warm-up over
  unpauseOutreach(w.c.sql);
  assert.deepEqual(warmupLimit(w.c.sql, 20), { limit: 20, cleanDays: 0, ceiling: 200 });

  // Through sendMail: a paying company with one clean day sends 30 from lisa@, without the daily email limit
  const t = setup();
  ownDomain(t);
  paid(t);
  ensureOutreach(t.c.sql);
  for (let i = 0; i < 10; i++) t.c.co.prepare(`INSERT INTO outreach_sent (address, at, status, warm) VALUES (?, ?, 'sent', 1)`).run(`old${i}@x.example`, today - DAY + 3600_000 + i);
  for (let i = 0; i < 30; i++) {
    const out = r(await t.send(`w${i}@prospect.example`, { from: "lisa@acme.com" }));
    assert.equal(out.sent, true, `${i}: ${out.error}`);
    assert.equal(out.outreach?.limit, 30);
  }
  const over = r(await t.send("w30@prospect.example", { from: "lisa@acme.com" }));
  assert.match(String(over.error), /already sent 30 first emails today.*grows by 10 for each clean day.*up to 200/);
  // Today's own-domain first contacts to strangers are warm; outreach: true to a known contact isn't
  assert.equal(t.c.co.prepare(`SELECT COUNT(*) AS n FROM outreach_sent WHERE warm = 1 AND at >= ?`).get(today)!.n, 30);
  t.wrote("known@shop.example");
  t.c.co.exec(`UPDATE mail_quota SET n = 0 WHERE kind = 'outreach'`);
  assert.equal(r(await t.send("known@shop.example", { from: "lisa@acme.com", outreach: true })).outreach?.firstContact, true);
  assert.equal(t.c.co.prepare(`SELECT warm FROM outreach_sent WHERE address = 'known@shop.example'`).get()!.warm, 0);
  t.c.co.exec(`UPDATE mail_quota SET n = 30 WHERE kind = 'outreach'`);
  assert.equal(t.c.co.prepare(`SELECT COUNT(*) AS n FROM mail_quota WHERE kind = 'mail'`).get()!.n, 0, "no place of the daily email limit");
  // The founder's cap: 300 for these (paidCeiling of 30); the brand address keeps 30
  assert.equal((t.main.prepare(`SELECT n FROM daily_cap WHERE kind = 'outreach_user:u1'`).get() as any).n, 31);
  t.main.prepare(`INSERT INTO mail_domain (domain, company_id, local_part, is_default, status, receiving, created_at, verified_at) VALUES ('acme-two.com', 'c3', 'hello', 1, 'verified', 0, '2026-11-01', '2026-11-01')`).run();
  assert.equal(r(await t.send("c3-own@prospect.example", { from: "lisa@acme-two.com" }, t.companies.c3)).sent, true, "the founder's 31st, from an own domain");
  assert.match(String(r(await t.send("c3-brand@prospect.example", { from: companyAddress("c3") }, t.companies.c3)).error), /30 first emails went out today from all of this founder's companies/);
  // The brand address of the same company: today's 20 (the count is the company's)
  const brandOut = r(await t.send("brand@prospect.example", { from: companyAddress("acme") }));
  assert.match(String(brandOut.error), /already sent 20 first emails today/);
  assert.doesNotMatch(String(brandOut.error), /Paying/);

  // A free company from its own domain: 20, and the refusal says paying raises it
  const f = setup();
  ownDomain(f);
  // (20 first emails fill the daily email limit too; the 21st is refused by the outreach limit first)
  for (let i = 0; i < 20; i++) assert.equal(r(await f.send(`f${i}@prospect.example`, { from: "lisa@acme.com" })).sent, true);
  const freeOver = r(await f.send("f20@prospect.example", { from: "lisa@acme.com" }));
  assert.match(String(freeOver.error), /already sent 20 first emails today.*Paying \(a wallet top-up or the plan\) raises this limit/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
