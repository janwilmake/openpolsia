// The inbox a mail app shows (src/capabilities/email/mailbox.ts): which
// thread an email is in (Message-IDs, the email answered, the subject with
// the same person), the headers our answers carry, and that only our own
// company's mail is kept so. Run: node scripts/check.mjs mail-domain.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MAILBOX_COMPANY, MAIL_QUOTA_TABLE_SQL, sendCompanyEmail } from "../src/capabilities/email/mail";
import { MAIL_RECORD_SQL } from "../src/capabilities/email/mail-record";
import { answerHeaders, readyThreads, refsOf, sentMessageId, storeInbound, threadMail, type MailMore } from "../src/capabilities/email/mailbox";
import { topicOf } from "../src/capabilities/email/quoted-mail";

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

const OURS = "hello@firm.example";
function company() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, created_at TEXT NOT NULL, reply_to TEXT, needs_reply INTEGER NOT NULL DEFAULT 0, origin TEXT, outreach TEXT, auth TEXT, person INTEGER, copy_of TEXT, message_id TEXT, received_id TEXT)`);
  db.exec(MAIL_QUOTA_TABLE_SQL);
  db.exec(MAIL_RECORD_SQL);
  const sql = {
    exec(query: string, ...args: any[]) {
      if (!args.length && /;\s*\S/.test(query)) return (db.exec(query), []);
      const st = db.prepare(query);
      const out = /^\s*select\b/i.test(query) || /\breturning\b/i.test(query) ? st.all(...args) : (st.run(...args), []);
      return Object.assign(out, { toArray: () => out });
    }
  };
  const get = (q: string, ...a: any[]) => db.prepare(q).get(...a) as any;
  const thread = (id: string) => get("SELECT thread FROM email_more WHERE id = ?", id)?.thread;
  /** An email from outside; the id it is stored under */
  const arrives = (subject: string, o: { from?: string; replyTo?: string; id?: string; more?: MailMore; copy?: string } = {}) =>
    storeInbound(sql, { subject, body: "text", from_addr: o.from ?? "ann@x.example", to_addr: OURS, origin: "external", message_id: o.id, more: o.more ?? {}, ...(o.replyTo ? { reply_to: o.replyTo } : {}), ...(o.copy ? { copy: { of: o.copy } } : {}) }).answer.id;
  const sent = (id: string, subject: string, to: string, more: MailMore = {}, at = new Date().toISOString()) => {
    db.prepare("INSERT INTO email (id, subject, body, from_addr, to_addr, origin, created_at) VALUES (?, ?, 'text', ?, ?, 'sent', ?)").run(id, subject, OURS, to, at);
    threadMail(sql, id, more);
    return id;
  };
  return { db, sql, get, thread, arrives, sent };
}

await test("subjects: without the Re: and Fwd: in front, in other languages too; only an answer is one", () => {
  for (const [s, topic, answer] of [
    ["Price?", "price?", false],
    ["Re: Price?", "price?", true],
    ["RE: Re[2]: Fwd: Price: now", "price: now", true],
    ["AW: Antw: Preis", "preis", true],
    ["Fwd: Price?", "price?", false],
    ["Todo: Re: launch", "todo: re: launch", false],
    ["Re:", "", true],
    [null, "", false]
  ] as const)
    assert.deepEqual(topicOf(s), { topic, answer }, String(s));
});

await test("Message-IDs: only well-formed ones, each once; of a long list the first and the last", () => {
  assert.deepEqual(refsOf("<a@x> <b@x>\r\n <a@x> junk <c d@x>"), ["<a@x>", "<b@x>"]);
  const many = refsOf(Array.from({ length: 50 }, (_, i) => `<${i}@x>`).join(" "));
  assert.deepEqual([many.length, many[0], many[1], many.at(-1)], [20, "<0@x>", "<31@x>", "<49@x>"]);
  assert.deepEqual(refsOf(undefined), []);
  assert.deepEqual(refsOf("<a\u0085Bcc:z@x> <é@x> <ok@x>"), ["<ok@x>"]);
  // Long ones: still the first and the last, never a header too long to send
  const long = refsOf(Array.from({ length: 20 }, (_, i) => `<${i}-${"x".repeat(240)}@x>`).join(" "));
  assert.ok(long.join(" ").length <= 2000 && long[0].startsWith("<0-") && long.at(-1)!.startsWith("<19-"));
});

await test("an answer is in the thread of the email it names, whatever its subject and sender; a stranger's Message-ID starts a new one", () => {
  const c = company();
  const a = c.arrives("Price?", { id: "<a@x>" });
  assert.equal(c.thread(a), a);
  const b = c.arrives("Another subject", { from: "bob@y.example", id: "<b@y>", more: { refs: "<a@x>", toAll: [OURS, "c@z.example"], cc: ["d@z.example"] } });
  assert.equal(c.thread(b), a);
  assert.deepEqual({ ...c.get("SELECT refs, to_all, cc FROM email_more WHERE id = ?", b) }, { refs: "<a@x>", to_all: JSON.stringify([OURS, "c@z.example"]), cc: '["d@z.example"]' });
  const d = c.arrives("Hello", { from: "bob@y.example", more: { refs: "<nobody@knows>" } });
  assert.equal(c.thread(d), d);
  // The email it answers wins over an older one it also names
  const e = c.arrives("More", { more: { refs: "<gone@x> <b@y>" } });
  assert.equal(c.thread(e), a);
});

await test("without Message-IDs: an answer with the same subject to or from the same person; not a new email, a forward or someone else's", () => {
  const c = company();
  const a = c.arrives("Price?");
  assert.equal(c.thread(c.sent("s1", "Re: Price?", "ann@x.example")), a);
  assert.equal(c.thread(c.arrives("RE: Re: price?", { from: "form@x.example", replyTo: "Ann@x.example" })), a, "its Reply-To is the person");
  for (const id of [c.arrives("Price?"), c.arrives("Fwd: Price?"), c.arrives("Re: Price?", { from: "bob@y.example" }), c.arrives("Re: Prices?"), c.arrives("Re:"), c.arrives("Re: Price?", { from: OURS }), c.arrives("Re: Price?", { from: "bob@y.example", replyTo: OURS })]) assert.equal(c.thread(id), id);
  // Too long ago
  const old = company();
  old.sent("old", "Price?", "ann@x.example", {}, new Date(Date.now() - 200 * 86_400_000).toISOString());
  const late = old.arrives("Re: Price?");
  assert.equal(old.thread(late), late);
});

await test("the emails from before are put in threads once; a copy of a colleague's mailbox is in none", () => {
  const c = company();
  const put = c.db.prepare("INSERT INTO email (id, subject, body, from_addr, to_addr, origin, created_at, copy_of) VALUES (?, ?, 'text', ?, ?, ?, ?, ?)");
  put.run("m2", "Re: Price?", OURS, "ann@x.example", "sent", "2026-12-02T10:00:00.000Z", null);
  put.run("m1", "Price?", "ann@x.example", OURS, "external", "2026-12-01T10:00:00.000Z", null);
  put.run("cp", "Re: Price?", "ann@x.example", OURS, "external", "2026-12-03T10:00:00.000Z", "mia@home.example");
  put.run("odd", "Re: Price?", "ann@x.example", OURS, "external", "no date", null);
  readyThreads(c.sql);
  assert.equal(c.thread("odd"), undefined, "one that fails stops no other");
  assert.deepEqual([c.thread("m1"), c.thread("m2"), c.thread("cp")], ["m1", "m1", undefined]);
  // The first email stored after: with what is known of it
  const d = company();
  const first = d.arrives("Price?", { more: { refs: "<a@x>" } });
  assert.equal(d.get("SELECT refs FROM email_more WHERE id = ?", first).refs, "<a@x>");
  assert.equal(d.thread(d.arrives("Re: Price?", { copy: "mia@home.example" })), undefined);
});

await test("an inbound email is stored once (received_id); without `more` nothing is kept beside it", () => {
  const c = company();
  const row = { subject: "Hi", body: "text", from_addr: "ann@x.example", to_addr: OURS, origin: "nonsense", received_id: "r1", message_id: "no id" };
  const a = storeInbound(c.sql, row);
  assert.deepEqual(storeInbound(c.sql, row), { answer: { id: a.answer.id, before: true } });
  assert.deepEqual({ ...c.get("SELECT COUNT(*) AS n, origin, message_id FROM email") }, { n: 1, origin: "external", message_id: null });
  assert.equal(c.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'email_more'").n, 0);
  // A person the receiving server proved, and a clear stop
  const b = storeInbound(c.sql, { ...row, received_id: "r2", origin: "external", needs_reply: true, contact: "ann@x.example", subject: "Stop", body: "Unsubscribe" });
  assert.equal(b.heard, "ann@x.example");
  assert.equal(b.block?.address, "ann@x.example");
});

await test("our answer names the email it answers and the ones before it; Resend's Message-ID of ours is kept, and an answer to it is in the thread", async () => {
  const real = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), Response.json({ id: `re${bodies.length}` }))) as typeof fetch;
  try {
    for (const slug of [MAILBOX_COMPANY, "acme"]) {
      const c = company();
      bodies.length = 0;
      const a = storeInbound(c.sql, { subject: "Price?", body: "text", from_addr: "ann@x.example", to_addr: OURS, origin: "external", needs_reply: true, contact: "ann@x.example", message_id: "<a@x>", ...(slug === "acme" ? {} : { more: { refs: "<z@x>" } }) }).answer.id;
      const out: any = await sendCompanyEmail({ sql: c.sql, resendApiKey: "re_test", companySlug: slug, companyName: "Firm" }, { to: "ann@x.example", subject: "Our offer", body: "10" }, { inReplyToEmailId: a });
      assert.ok(out.sent, JSON.stringify(out));
      if (slug === "acme") {
        assert.equal(bodies[0].headers?.References, undefined, "other companies: as before");
        assert.equal(c.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'email_more'").n, 0);
        continue;
      }
      assert.deepEqual([bodies[0].headers["In-Reply-To"], bodies[0].headers.References], ["<a@x>", "<z@x> <a@x>"]);
      assert.equal(c.thread(out.email_id), a);
      for (const bad of ["x", "<a b>", null, 5]) sentMessageId(c.sql, "re1", bad);
      sentMessageId(c.sql, "other", "<s@mail>");
      assert.equal(c.get("SELECT message_id FROM email WHERE id = ?", out.email_id).message_id, null);
      sentMessageId(c.sql, "re1", "<s@mail>");
      sentMessageId(c.sql, "re1", "<later@mail>");
      assert.equal(c.get("SELECT message_id FROM email WHERE id = ?", out.email_id).message_id, "<s@mail>");
      assert.equal(c.thread(c.arrives("Hm", { from: "boss@x.example", more: { refs: "<s@mail>" } })), a);
      assert.deepEqual(answerHeaders(c.sql, out.email_id), { "In-Reply-To": "<s@mail>", References: "<z@x> <a@x> <s@mail>" });
      assert.deepEqual(answerHeaders(c.sql, "nothing"), {});
    }
  } finally {
    globalThis.fetch = real;
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
