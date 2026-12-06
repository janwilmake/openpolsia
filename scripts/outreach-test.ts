// Tests for cold outreach (src/capabilities/email/outreach.ts, through
// sendCompanyEmail in mail.ts and the Resend webhook in app-mail.ts): a
// first contact is found by itself (never wrote, not the founder, not a
// subscriber, not emailed by the apps) or asked for (outreach: true); its
// caps (a day per company, the var, one per address in 30 days, address
// keys); never to the company's or the platform's suppression list or to
// anyone who said no (until they write again); the opt-out line, the
// List-Unsubscribe headers and the tags; places given back when Resend
// refuses; two sends at once; replies tagged, a "no" suppresses; the signed
// opt-out link (a page, then the POST); the webhook's bounces and
// complaints: the platform list, the company's suppression, the guard that
// pauses outreach (not other mail) and the owner's unpause.
// Resend is a fake fetch; Node's SQLite stands in for D1 and the company's
// SQLite. Run: node scripts/check.mjs app-mail (with app-mail-test).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAIL_QUOTA_TABLE_SQL, sendCompanyEmail, type MailSender } from "../src/capabilities/email/mail";
import {
  OUTREACH_LIMITS,
  handleOutreachOptOut,
  optOutUrl,
  outreachEvent,
  outreachInbound,
  outreachPaused,
  outreachStatus,
  outreachSuppress,
  saysNo,
  suppressionHash,
  unpauseOutreach,
  type OutreachEvent
} from "../src/capabilities/email/outreach";
import { handleOutboundEvent } from "../src/capabilities/email/app-mail";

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
const resend: { calls: any[]; status: number } = { calls: [], status: 200 };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  if (new URL(req.url).hostname === "api.resend.com") {
    resend.calls.push(JSON.parse(await req.text()));
    if (resend.status !== 200) return Response.json({ message: "refused" }, { status: resend.status });
    return Response.json({ id: `re_${resend.calls.length}` });
  }
  return realFetch(input as any, init);
}) as typeof fetch;

/** A company: D1 (the platform list, the owner), its SQLite (the inbox,
 *  the daily counts), a sender as the tools and cards build it, and a fake
 *  DO namespace whose stub runs the company's outreach. */
function setup(env: Record<string, string> = {}) {
  resend.calls = [];
  resend.status = 200;
  const main = new DatabaseSync(":memory:");
  main.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT);
    CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT, slug TEXT, created_at TEXT, brand TEXT);
    CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
    CREATE TABLE alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL);
  `);
  main.exec(readFileSync(join(ROOT, "migrations/0026_mail_domain.sql"), "utf8"));
  main.exec(readFileSync(join(ROOT, "migrations/0064_mail_domains.sql"), "utf8"));
  main.exec(readFileSync(join(ROOT, "migrations/0053_app_mail.sql"), "utf8"));
  main.exec(readFileSync(join(ROOT, "migrations/0066_outreach.sql"), "utf8"));
  main.prepare(`INSERT INTO "user" (id, email, name) VALUES ('u1', 'founder@acme.example', 'Founder')`).run();
  main.prepare(`INSERT INTO company (id, user_id, name, slug, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', '2026-01-01T00:00:00Z')`).run();
  const co = new DatabaseSync(":memory:");
  co.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, reply_to TEXT, origin TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, created_at TEXT, outreach TEXT)`);
  co.exec(MAIL_QUOTA_TABLE_SQL);
  const sql = fakeSql(co);
  const DB = fakeD1(main);
  const workerEnv: any = { DB, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re_test", ...env };
  const events: OutreachEvent[] = [];
  const optOuts: string[] = [];
  const paused: string[] = [];
  workerEnv.COMPANY_DO = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      outreachEvent: async (ev: OutreachEvent) => {
        assert.equal(id, "c1");
        events.push(ev);
        const out = outreachEvent(sql, ev);
        if (out.paused) paused.push(out.paused);
        return { ok: true };
      },
      outreachOptOut: async (address: string) => {
        optOuts.push(address);
        return outreachSuppress(sql, address, "optout");
      }
    })
  };
  const sender: MailSender = { sql, resendApiKey: "re_test", companySlug: "acme", companyName: "Acme", db: DB, companyId: "c1", env: workerEnv };
  const wrote = (from: string, at = "2026-01-01T00:00:00.000Z", id = `in-${from}-${at}`) =>
    co.prepare(`INSERT INTO email (id, subject, body, from_addr, to_addr, origin, needs_reply, created_at) VALUES (?, 'Hi', 'Hi', ?, 'acme@openpolsia.app', 'external', 1, ?)`).run(id, from, at);
  const send = (to: string, extra: Record<string, unknown> = {}) => sendCompanyEmail(sender, { to, subject: "Hello", body: "A personal note.", ...extra });
  return { main, co, sql, DB, workerEnv, sender, wrote, send, events, optOuts, paused };
}

await test("detection: a stranger is a first contact; someone who wrote, the founder, a subscriber or a customer the apps emailed isn't; outreach: true always is", async () => {
  const t = setup();
  const out = (await t.send("prospect@business.example")) as any;
  assert.equal(out.sent, true);
  assert.equal(out.outreach.firstContact, true);
  assert.equal(out.outreach.limit, 20);
  assert.equal(out.outreach.today, 1);
  // Someone who wrote: a plain reply (no line, no tags, no outreach count)
  t.wrote("customer@shop.example");
  const reply = (await t.send("Customer@Shop.example")) as any;
  assert.equal(reply.sent, true);
  assert.equal(reply.outreach, undefined);
  assert.equal(resend.calls[1].text, "A personal note.");
  assert.equal(resend.calls[1].tags, undefined);
  assert.equal(resend.calls[1].headers, undefined);
  // The founder (read from D1 when the sender doesn't say)
  assert.equal(((await t.send("founder@acme.example")) as any).outreach, undefined);
  // A confirmed newsletter subscriber (by address key), not a pending one
  t.co.exec(`CREATE TABLE list_subscriber (env TEXT, address TEXT, status TEXT)`);
  t.co.prepare(`INSERT INTO list_subscriber VALUES ('production', 'sub@gmail.com', 'confirmed'), ('production', 'pend@x.example', 'pending')`).run();
  assert.equal(((await t.send("s.u.b+news@gmail.com")) as any).outreach, undefined);
  assert.equal(((await t.send("pend@x.example")) as any).outreach?.firstContact, true);
  // The company's live apps emailed it (a receipt), not a refused one or a preview
  t.co.exec(`CREATE TABLE app_email (env TEXT, to_addr TEXT, status TEXT)`);
  t.co.prepare(`INSERT INTO app_email VALUES ('production', 'buyer@x.example', 'delivered'), ('production', 'refused@x.example', 'refused'), ('preview', 'prev@x.example', 'preview')`).run();
  assert.equal(((await t.send("buyer@x.example")) as any).outreach, undefined);
  assert.equal(((await t.send("refused@x.example")) as any).outreach?.firstContact, true);
  assert.equal(((await t.send("prev@x.example")) as any).outreach?.firstContact, true);
  // The AI says it's outreach: it is, even to someone who wrote
  assert.equal(((await t.send("customer@shop.example", { outreach: true })) as any).outreach?.firstContact, true);
  assert.equal(((await t.send("customer@shop.example", { outreach: false })) as any).error, undefined, "false can't make a stranger known, nor block a reply");
});

await test("never outreach, not even with outreach: true: the company's own domains and address, the founder, colleagues who confirmed from the invite email; what the agent alone made doesn't count", async () => {
  const t = setup();
  const firstContact = async (to: string, extra: Record<string, unknown> = {}) => {
    t.co.exec(`DELETE FROM mail_quota`);
    const out = (await t.send(to, extra)) as any;
    assert.ok(out.sent, `${to}: ${out.error}`);
    return out.outreach?.firstContact === true;
  };
  // Own domains: verified only, this company's only
  const ins = t.main.prepare(`INSERT INTO mail_domain (domain, company_id, local_part, status, created_at) VALUES (?, ?, 'hello', ?, '2026-11-01')`);
  ins.run("acme.com", "c1", "verified");
  ins.run("pending.example", "c1", "pending");
  ins.run("beta.example", "c2", "verified");
  assert.equal(await firstContact("sales@acme.com", { outreach: true }), false);
  assert.equal(await firstContact("ceo@pending.example"), true, "an unverified domain is anyone's");
  assert.equal(await firstContact("ceo@beta.example"), true, "another company's domain");
  // The company's own address on the apps domain; another company's slug isn't
  assert.equal(await firstContact("acme@openpolsia.app", { outreach: true }), false);
  assert.equal(await firstContact("beta@openpolsia.app"), true);
  // The founder (the owner: the company's only member)
  assert.equal(await firstContact("Founder+x@acme.example", { outreach: true }), false);
  // Colleagues: only an address they confirmed from our invite email
  t.main.exec(`CREATE TABLE social_invite (id TEXT, company_id TEXT, email TEXT, email_verified_at INTEGER, revoked_at INTEGER)`);
  t.main.exec(`CREATE TABLE social_account (company_id TEXT, owner_kind TEXT, owner_email TEXT, email_verified_at INTEGER)`);
  t.main.prepare(`INSERT INTO social_invite VALUES ('i1', 'c1', 'typed@colleague.example', NULL, NULL), ('i2', 'c1', 'Sam@Colleague.example', 1, NULL), ('i3', 'c1', 'gone@colleague.example', 1, 5), ('i4', 'c2', 'other@colleague.example', 1, NULL)`).run();
  t.main.prepare(`INSERT INTO social_account VALUES ('c1', 'colleague', 'kim@colleague.example', 1), ('c1', 'colleague', 'unproven@colleague.example', NULL)`).run();
  assert.equal(await firstContact("typed@colleague.example"), true, "an invite the agent made, not confirmed");
  assert.equal(await firstContact("sam@colleague.example", { outreach: true }), false);
  assert.equal(await firstContact("gone@colleague.example"), true, "a revoked invite");
  assert.equal(await firstContact("other@colleague.example"), true, "another company's colleague");
  assert.equal(await firstContact("kim@colleague.example"), false);
  assert.equal(await firstContact("unproven@colleague.example"), true);
});

await test("a first contact goes out with the opt-out line, List-Unsubscribe one-click and the outreach tags; one recipient, plain text", async () => {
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
  // The inbox keeps what was sent (with the line)
  assert.match((t.co.prepare(`SELECT body FROM email WHERE origin = 'sent'`).get() as any).body, /Not interested\?/);
  // Several recipients: refused before anything (mail.ts)
  assert.match(String(((await t.send("a@x.example, b@x.example")) as any).error), /exactly one/);
  assert.equal(resend.calls.length, 1);
});

await test("caps: 20 first contacts a day (the var lowers it, 0 turns outreach off), replies still go; one per address in 30 days by its key", async () => {
  const t = setup({ OUTREACH_DAILY_LIMIT: "3" });
  for (const n of [1, 2, 3]) assert.equal(((await t.send(`p${n}@business.example`)) as any).sent, true);
  const fourth = (await t.send("p4@business.example")) as any;
  assert.match(fourth.error, /already sent 3 first emails today/);
  t.wrote("customer@shop.example");
  assert.equal(((await t.send("customer@shop.example")) as any).sent, true, "mail to someone who wrote still goes");
  // The same person again (another +tag, case, Gmail dots): refused for 30 days
  const g = setup();
  assert.equal(((await g.send("jane.doe@gmail.com")) as any).sent, true);
  assert.match(String(((await g.send("JaneDoe+hi@googlemail.com")) as any).error), /wrote to janedoe\+hi@googlemail\.com first on .*At most one first email per address in 30 days/);
  // After 30 days: once more
  g.co.prepare(`UPDATE outreach_sent SET at = ?`).run(Date.now() - 31 * 86400_000);
  assert.equal(((await g.send("jane.doe@gmail.com")) as any).sent, true);
  // Off
  const off = setup({ OUTREACH_DAILY_LIMIT: "0" });
  assert.match(String(((await off.send("p@business.example")) as any).error), /outreach\) are off/);
  off.wrote("customer@shop.example");
  assert.equal(((await off.send("customer@shop.example")) as any).sent, true);
  // The var can't make it bulk
  const big = setup({ OUTREACH_DAILY_LIMIT: "100000" });
  assert.equal(((await big.send("p@business.example")) as any).outreach.limit, OUTREACH_LIMITS.dailyMax);
});

await test("never to the company's suppression list or the platform's; a refused send gives its places back; two sends at once: one goes", async () => {
  const t = setup();
  t.co.exec(`CREATE TABLE app_mail_suppression (address TEXT PRIMARY KEY, reason TEXT, app TEXT, at TEXT)`);
  t.co.prepare(`INSERT INTO app_mail_suppression VALUES ('gone@x.example', 'bounced', 'site', '2026-01-01')`).run();
  assert.match(String(((await t.send("Gone+x@x.example")) as any).error), /on this company's suppression list/);
  t.main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, 'complained', '2026-01-01')`).run(await suppressionHash("spam.hater@gmail.com"));
  assert.match(String(((await t.send("spamhater@gmail.com")) as any).error), /can't get a first email from OpenPolsia companies/);
  // Without the list (D1 fails): refused, never sent unchecked
  t.main.exec(`DROP TABLE mail_suppression`);
  assert.match(String(((await t.send("p@business.example")) as any).error), /couldn't check this address/);
  assert.equal(resend.calls.length, 0);
  t.main.exec(readFileSync(join(ROOT, "migrations/0066_outreach.sql"), "utf8"));
  // Resend refuses: the day's places and the address come back
  resend.status = 422;
  assert.match(String(((await t.send("p@business.example")) as any).error), /Failed to send/);
  resend.status = 200;
  const counts = () => Object.fromEntries((t.co.prepare(`SELECT kind, n FROM mail_quota`).all() as any[]).map((r) => [r.kind, r.n]));
  assert.deepEqual(counts(), { mail: 0, outreach: 0 });
  assert.equal(((await t.send("p@business.example")) as any).sent, true, "the address isn't blocked by the failed try");
  // Two at once to the same new address: one goes, the other waits 30 days
  const both = await Promise.all([t.send("q@business.example"), t.send("q@business.example")]);
  assert.equal(both.filter((r: any) => r.sent).length, 1);
  assert.match(String((both.find((r: any) => r.error) as any).error), /At most one first email per address/);
  assert.deepEqual(counts(), { mail: 2, outreach: 2 });
});

await test("replies: tagged in the inbox; a 'no' (or the link) stops all mail to them until they write again; 'No, but…' is an answer", async () => {
  assert.ok(saysNo("Re: Hello", "No.\n\nOn Mon, 7 Dec 2026, Acme <hello@acme.com> wrote:\n> A personal note."));
  assert.ok(saysNo("Re: Hello", "  STOP!!  "));
  assert.ok(saysNo("Unsubscribe", ""));
  assert.ok(saysNo("Re: Hello", "no thanks\n-- \nJane"));
  assert.ok(saysNo("Re: Hello", "Not interested."));
  assert.ok(!saysNo("Re: Hello", "No, but tell me the price for 10."));
  assert.ok(!saysNo("Re: no", "Sounds good, call me Tuesday."));
  assert.ok(!saysNo("Re: Hello", "> no\nYes please"));

  const t = setup();
  await t.send("jane@business.example");
  // A real answer: tagged reply, waits for an answer, and Jane is known now
  t.wrote("jane@business.example", new Date(Date.now() - 1000).toISOString(), "in-1");
  assert.equal(outreachInbound(t.sql, { id: "in-1", from_addr: "jane@business.example", subject: "Re: Hello", body: "Tell me more", needs_reply: true }), "reply");
  assert.deepEqual({ ...(t.co.prepare(`SELECT outreach, needs_reply FROM email WHERE id = 'in-1'`).get() as any) }, { outreach: "reply", needs_reply: 1 });
  const known = (await t.send("jane@business.example")) as any;
  assert.equal(known.sent, true);
  assert.equal(known.outreach, undefined, "she wrote: a reply now");
  // Mail from someone the company never wrote to: no tag
  t.wrote("other@x.example", new Date().toISOString(), "in-2");
  assert.equal(outreachInbound(t.sql, { id: "in-2", from_addr: "other@x.example", subject: "Hi", body: "no", needs_reply: true }), null);
  // Her "no": tagged said_no, waits for no reply, and nothing goes to her any more
  t.wrote("jane@business.example", new Date().toISOString(), "in-3");
  assert.equal(outreachInbound(t.sql, { id: "in-3", from_addr: "jane@business.example", subject: "Re: Hello", body: "No", needs_reply: true }), "said_no");
  assert.deepEqual({ ...(t.co.prepare(`SELECT outreach, needs_reply FROM email WHERE id = 'in-3'`).get() as any) }, { outreach: "said_no", needs_reply: 0 });
  const refused = (await t.send("jane@business.example")) as any;
  assert.match(refused.error, /asked not to get email from this company \(they replied no, /);
  assert.match(String(((await t.send("jane@business.example", { outreach: true })) as any).error), /asked not to/);
  // An auto-reply saying "no" isn't her no (needs_reply false: automated)
  const u = setup();
  await u.send("bot@business.example");
  assert.equal(outreachInbound(u.sql, { id: "x", from_addr: "bot@business.example", subject: "Auto", body: "no", needs_reply: false }), "reply");
  // She writes again later: the company may answer
  t.wrote("jane@business.example", new Date(Date.now() + 5000).toISOString(), "in-4");
  assert.equal(((await t.send("jane@business.example")) as any).sent, true);
});

await test("the opt-out link: signed, a page with a button (scanners change nothing), the POST suppresses this company -> address", async () => {
  const t = setup();
  await t.send("lee@business.example");
  const url = await optOutUrl(SECRET, "c1", "lee@business.example");
  const page = await handleOutreachOptOut(new Request(url), t.workerEnv);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Stop email from Acme to lee@business\.example\?/);
  assert.match(html, /<form method="post">/);
  assert.deepEqual(t.optOuts, [], "a GET changes nothing");
  // Another address or company with this token: refused
  const forged = url.replace(encodeURIComponent(Buffer.from("lee@business.example").toString("base64url")), Buffer.from("boss@business.example").toString("base64url"));
  assert.equal((await handleOutreachOptOut(new Request(forged, { method: "POST" }), t.workerEnv)).status, 400);
  assert.equal((await handleOutreachOptOut(new Request(url.replace("c=c1", "c=c2"), { method: "POST" }), t.workerEnv)).status, 400);
  const done = await handleOutreachOptOut(new Request(url, { method: "POST", body: "List-Unsubscribe=One-Click" }), t.workerEnv);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Acme won't email lee@business\.example again/);
  assert.deepEqual(t.optOuts, ["lee@business.example"]);
  assert.match(String(((await t.send("lee@business.example")) as any).error), /they used the opt-out link/);
});

await test("webhook: bounces and complaints go on the platform list (any mail of the account) and to the company; the guard pauses outreach only; the owner unpauses", async () => {
  const t = setup();
  const ev = (id: string, type: string, data: Record<string, unknown>) => handleOutboundEvent(t.workerEnv, { type, created_at: new Date().toISOString(), data }, id);
  // Platform or app mail bouncing hard: the platform list, nothing for outreach
  await ev("evt_a", "email.bounced", { email_id: "re_x", to: ["Typo@Gmial.example"], bounce: { type: "Permanent", subType: "General" } });
  assert.ok(t.main.prepare(`SELECT 1 FROM mail_suppression WHERE address_hash = ?`).get(await suppressionHash("typo@gmial.example")));
  assert.equal(t.events.length, 0);
  // A soft bounce: nothing
  await ev("evt_b", "email.bounced", { email_id: "re_y", to: ["full@x.example"], bounce: { type: "Transient", subType: "MailboxFull" } });
  assert.equal(t.main.prepare(`SELECT 1 FROM mail_suppression WHERE address_hash = ?`).get(await suppressionHash("full@x.example")), undefined);

  // 50 first contacts, 2 hard bounces: still going (not more than 5%)
  const ids: string[] = [];
  for (let i = 0; i < 50; i++) {
    // (Over several days: today's counts start again)
    if (i % 10 === 0) t.co.exec(`DELETE FROM mail_quota`);
    const out = (await t.send(`p${i}@business.example`)) as any;
    assert.equal(out.sent, true, String(out.error));
    ids.push(out.resend_id);
  }
  t.co.exec(`DELETE FROM mail_quota`);
  const bounce = (n: number) => ev(`evt_bounce_${n}`, "email.bounced", { email_id: ids[n], to: [`p${n}@business.example`], tags: [{ name: "op_company", value: "c1" }, { name: "op_kind", value: "outreach" }], bounce: { type: "Permanent", subType: "General" } });
  await bounce(0);
  await bounce(1);
  assert.equal(t.paused.length, 0);
  assert.equal(outreachPaused(t.sql), null);
  // Its address is suppressed for the company and on the platform list
  assert.match(String(((await t.send("p0@business.example", { outreach: true })) as any).error), /an earlier email to it bounced/);
  // The same event again (Resend retries): handled once
  await bounce(1);
  assert.equal(t.events.length, 2);
  // A third: paused, with the reason; first contacts refused, replies still go
  await bounce(2);
  assert.equal(t.paused.length, 1);
  assert.match(t.paused[0], /3 of the company's last 50 first emails bounced/);
  assert.match(String(((await t.send("new@business.example")) as any).error), /outreach is paused: 3 of/);
  t.wrote("customer@shop.example");
  assert.equal(((await t.send("customer@shop.example")) as any).sent, true);
  // The owner turns it back on: the counted bounces are forgiven
  assert.deepEqual(unpauseOutreach(t.sql), { ok: true, wasPaused: true });
  assert.equal(((await t.send("new@business.example")) as any).sent, true);
  assert.equal((outreachStatus(t.sql, t.workerEnv) as any).guard.pauseReasonNow, null);

  // One complaint pauses at once
  const c = setup();
  const one = (await c.send("angry@business.example")) as any;
  await handleOutboundEvent(c.workerEnv, { type: "email.complained", data: { email_id: one.resend_id, to: ["angry@business.example"], tags: { op_company: "c1", op_kind: "outreach" } } }, "evt_c1");
  assert.equal(c.paused.length, 1);
  assert.match(c.paused[0], /marked the company's outreach email as spam/);
  assert.ok(c.main.prepare(`SELECT 1 FROM mail_suppression WHERE address_hash = ? AND reason = 'complained'`).get(await suppressionHash("angry@business.example")));
  assert.match(String(((await c.send("angry@business.example")) as any).error), /marked an earlier email as spam/);
  // Another company's tag can't reach this one; a forged kind is ignored
  await handleOutboundEvent(c.workerEnv, { type: "email.complained", data: { email_id: "re_z", to: ["z@x.example"], tags: { op_company: "c1;drop", op_kind: "outreach" } } }, "evt_c2");
  assert.equal(c.events.length, 1);
});

await test("the outreach tag isn't app email's: an outreach bounce doesn't count toward any app's pause", async () => {
  const t = setup();
  const one = (await t.send("x@business.example")) as any;
  await handleOutboundEvent(t.workerEnv, { type: "email.bounced", data: { email_id: one.resend_id, to: ["x@business.example"], tags: { op_company: "c1", op_kind: "outreach" }, bounce: { type: "Permanent", subType: "General" } } }, "evt_t1");
  const stat = t.main.prepare(`SELECT scope, bounced FROM app_mail_stat ORDER BY scope`).all() as any[];
  assert.deepEqual(stat.map((r) => [r.scope, r.bounced]), [["account", 1]], "the account's count only, not apps'");
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
