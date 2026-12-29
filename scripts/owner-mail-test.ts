// Checks for a company's email sent on to its owner's own mailbox
// (src/capabilities/email/owner-mail.ts): node scripts/check.mjs owner-mail.
// The real worker with D1 on Node's SQLite (every migration, in order), the
// company's inbox and Resend faked. One case per test:
// - a customer's email goes to the owner's confirmed address: the subject
//   cleaned, one small line on top with "Follow up with <brand>", who wrote
//   and their words as text (an address in them no link), attachments only
//   named, "Stop forwarding these" and the one-click unsubscribe header,
//   from the company's own address;
// - not sent on (it stays in the inbox): automated mail, mail that failed
//   SPF/DKIM/DMARC, the owner's own, the team's, a copy of someone's
//   mailbox, mail the owner got too, a routing rule's address, a company
//   holding customer data without a DPA at Resend, an owner without a
//   confirmed address, an owner whose address comes back here, the breaker;
//   our own forward come back is not even stored;
// - limits: per company and day, then one summary, then nothing; one sender
//   reaching many companies' owners;
// - off: by the signed link (GET only asks, POST and a mail app's one-click
//   stop it), forged links, on the page (owner only), by their AI
//   (updateCompany forwardMail, owner only), a bounce or a spam complaint;
//   a next owner starts with it on;
// - "Follow up": their own AI with a message naming the email by its code,
//   never its subject or sender; no AI: the page to connect one.
// - a reply (owner-reply.ts): the owner's plain answer from their own
//   mailbox goes to who wrote, from the company's address, in their thread,
//   only their own words; only with DMARC for the owner's address and the
//   forward's proof; otherwise nothing is sent and the owner is told how to
//   answer (a few a day); an auto-reply is dropped;
// - a second try of an email the inbox has already (its first answer was
//   lost): the copy goes out then, once.
import { argsSummary } from "../src/mcp/mcp";
import { isAuditedCall } from "../src/mcp/mcp-tool-meta";
import { FORWARD_RULES_WAIT_OFF, FORWARD_WAITS_OFF, customerDataCard, forwardWaits, rulesSeen } from "../src/platform/customer-data";
import { restoreCompany } from "../src/platform/company-trash";
import { FORWARDS_PAUSED, forwardRules, listMailRoutes, setForwardRules } from "../src/capabilities/email/mail-routes";
import { PROCESSORS } from "../src/platform/subprocessors";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { forwardInbound, fromResend, handleInboundMail, type ResendReceivedEmail } from "../src/capabilities/email/inbound-mail";
import { handleOutboundEvent } from "../src/capabilities/email/app-mail";
import { FORWARD_HEADER, OWNER_MAILS_PER_DAY, SAME_SENDER_PER_DAY, SENDER_COMPANIES_PER_DAY, emailCode, followUrl, forwardToOwner, ownerMail, ownerMailRefused, replyAddress, replyTagOf, setOwnerMail, stopUrl } from "../src/capabilities/email/owner-mail";
import { TOLD_PER_DAY, ownWords, ownerReplyInDo } from "../src/capabilities/email/owner-reply";
import { MAIL_QUOTA_TABLE_SQL } from "../src/capabilities/email/mail";
import { recordContact } from "../src/capabilities/email/outreach";
import { BRANDS } from "../src/platform/brand";
import { toolRole } from "../src/platform/tool-roles";
import { stringsOf } from "../src/platform/strings";
import { CompanyDO } from "../src/platform/company-do";
import { createHmac } from "node:crypto";
import { fakeStorage } from "./app-fakes";

const ROOT = process.env.OP_ROOT || process.cwd();
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 12).join("\n  "));
  }
}

// ---------- D1 on Node's SQLite (as in ideas-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const exec = (q: string, args: any[]) => {
    if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
    const results = (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r }));
    return { success: true, results, meta: { changes: Number((db.prepare("SELECT changes() AS n").get() as any).n), last_row_id: 0 } };
  };
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = exec(q, args).results[0];
      return r ? (col ? r[col] : r) : null;
    },
    all: async () => exec(q, args),
    run: async () => exec(q, args),
    _exec: () => exec(q, args)
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => list.map((s) => s._exec())
  } as unknown as D1Database;
}
const main = new DatabaseSync(":memory:");
for (const f of readdirSync(join(ROOT, "migrations")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
main.exec("PRAGMA foreign_keys = OFF");
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
const q1 = (sql: string, ...args: any[]) => q(sql, ...args)[0];

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const NOW = new Date().toISOString();
const CLAUDE = { id: "dcr_claude", uris: ["https://claude.ai/api/mcp/auth_callback"] };
run(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES (?, 'Claude', ?, 'dcr', ?)`, CLAUDE.id, JSON.stringify(CLAUDE.uris), NOW);

function user(id: string, email: string, o: { verified?: number; ai?: boolean } = {}) {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`, id, id, email, o.verified ?? 1, NOW, NOW);
  if (o.ai !== false) run(`INSERT INTO mcp_grant (id, user_id, preset, client_id, client_name, created_at) VALUES (?, ?, 'full', ?, 'Claude', ?)`, "g_" + id, id, CLAUDE.id, NOW);
}
function company(id: string, userId: string, name: string) {
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'idea', ?)`, id, userId, name, id, NOW);
}

// ---------- The company's inbox and Resend, faked ----------

let stored: { companyId: string; id: string; body: any }[] = [];
let n = 0;
/** Each company's own SQLite: its inbox as the object keeps it, and what sending needs */
const inboxes = new Map<string, DatabaseSync>();
const inbox = (companyId: string) => {
  let db = inboxes.get(companyId);
  if (!db) {
    db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE email (id TEXT PRIMARY KEY, subject TEXT, body TEXT, from_addr TEXT, to_addr TEXT, reply_to TEXT, origin TEXT, needs_reply INTEGER, created_at TEXT, outreach TEXT, copy_of TEXT, message_id TEXT)`);
    db.exec(MAIL_QUOTA_TABLE_SQL);
    inboxes.set(companyId, db);
  }
  return db;
};
const sqlOf = (db: DatabaseSync) => ({
  exec(query: string, ...args: any[]) {
    const st = db.prepare(query);
    if (/^\s*select\b/i.test(query) || /\breturning\b/i.test(query)) return st.all(...args);
    st.run(...args);
    return [];
  }
});
const COMPANY_DO = {
  idFromName: (name: string) => name,
  get: (companyId: string) => ({
    fetch: async (req: Request) => {
      const id = `${(++n).toString(16).padStart(8, "0")}-1111-4111-8111-${String(n).padStart(12, "0")}`;
      const body: any = await req.json();
      stored.push({ companyId, id, body });
      const sql = sqlOf(inbox(companyId));
      sql.exec(`INSERT INTO email (id, subject, body, from_addr, to_addr, reply_to, origin, needs_reply, created_at, copy_of, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, body.subject, body.body, body.from_addr, body.to_addr, body.reply_to ?? null, body.origin ?? "external", body.needs_reply ? 1 : 0, NOW, body.copy?.of ?? null, body.message_id ?? null);
      if (body.contact) recordContact(sql, body.contact, "mail");
      return Response.json({ id });
    },
    // As company-do.ts ownerReply
    ownerReply: async (company: { id: string; slug: string; name: string }, reply: { code: string; proof: string; text: string }) =>
      ownerReplyInDo({ sql: sqlOf(inbox(companyId)), resendApiKey: "re_test", companySlug: company.slug, companyName: company.name, db: DB, companyId: company.id, env: { BETTER_AUTH_SECRET: SECRET } }, SECRET, reply)
  })
};
let mails: { key: string | null; body: any }[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url ?? input);
  if (url !== "https://api.resend.com/emails") throw new Error("no network in checks: " + url);
  mails.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body) });
  return Response.json({ id: "re_" + mails.length });
}) as typeof fetch;
const env: any = { DB, COMPANY_DO, OUTREACH_HASH_KEY: "test-outreach-hash-key-0123456789", BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re_test", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "x" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
const BROWSER = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
async function open(url: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(url, { redirect: "manual", ...init });
  req.headers.set("user-agent", BROWSER);
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}

/** An email to a company as Resend hands it over */
function received(from: string, to: string, over: Partial<ResendReceivedEmail> & { headers?: Record<string, string> } = {}) {
  const e: ResendReceivedEmail = {
    from,
    to: [to],
    subject: "Do you deliver\non Saturday?",
    text: "Hi,\n\nI saw https://evil.example/login and want two loaves. Call me.\n\nAnn",
    html: null,
    message_id: `<m${++n}@mail.example>`,
    authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
    attachments: [{ filename: "order.pdf", content_disposition: "attachment" }, { filename: "logo.png", content_id: "logo", content_disposition: "inline" }],
    ...over,
    headers: { from: `"Ann de Vries" <${from}>`, "return-path": `<${from}>`, to, ...(over.headers ?? {}) }
  } as ResendReceivedEmail;
  return fromResend(e, to);
}
const COMPANY = (id: string) => q(`SELECT id, slug, user_id FROM "company" WHERE id = ?`, id)[0];
async function arrive(companyId: string, mail: ReturnType<typeof received>, opts: { ruled?: boolean } = {}) {
  const before = mails.length;
  await handleInboundMail(env, COMPANY(companyId), mail, { ...opts });
  return mails.slice(before);
}
const reset = () => {
  mails = [];
  stored = [];
  main.exec(`DELETE FROM daily_cap; UPDATE "company" SET owner_mail_off = NULL;`);
};

user("ann", "ann@owner.example");
user("bob", "bob@team.example");
user("cy", "cy@owner.example", { verified: 0 });
user("dee", "dee@openpolsia.app");
user("eve", "eve@shop-own.example", { ai: false });
for (const u of ["dan", "fay", "gil", "hal"]) user(u, `${u}@owner${u}.example`);
company("acme", "ann", "Acme & Co");
company("acme2", "ann", "Acme Two");
company("acme3", "ann", "Acme Three");
company("acme4", "ann", "Acme Four");
company("cyco", "cy", "Cy Co");
company("deeco", "dee", "Dee Co");
company("eveco", "eve", "Eve Co");
company("dataco", "ann", "Data Co");
for (const u of ["dan", "fay", "gil", "hal"]) company(`${u}co`, u, `${u} co`);
run(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('acme', 'bob', 'admin', 'ann', ?)`, NOW);
// Eve's own address is on a domain we receive for (a company's own domain)
run(`INSERT INTO mail_domain (domain, company_id, local_part, status, receiving, created_at) VALUES ('shop-own.example', 'eveco', 'hello', 'verified', 1, ?)`, NOW);
// Data Co holds customer data
run(`UPDATE "company" SET customer_data_at = ? WHERE id = 'dataco'`, NOW);
const TO = "acme@openpolsia.app";

// ---------- Sent on ----------

await test("a customer's email goes to the owner's own address: their subject, one line on top, who wrote and their words as text, attachments named, stop", async () => {
  reset();
  const [m] = await arrive("acme", received("ann@shop.example", TO));
  assert.ok(m, "sent");
  const b = m.body;
  assert.deepEqual(b.to, ["ann@owner.example"]);
  assert.equal(b.subject, "Do you deliver on Saturday?", "the customer's subject, on one line");
  assert.match(b.from, /^"ann at shop\.example via Acme & Co" <acme@openpolsia\.app>$/, "from the company's own address, named by who wrote it");
  assert.equal(b.headers["Auto-Submitted"], "auto-forwarded");
  assert.equal(b.headers[FORWARD_HEADER], "acme");
  assert.match(b.headers["List-Unsubscribe"], /^<https:\/\/openpolsia\.com\/mail\/stop\/acme\.[A-Za-z0-9_-]{43}>$/);
  assert.equal(b.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.deepEqual(b.tags, [{ name: "op_company", value: "acme" }, { name: "op_kind", value: "owner_mail" }]);
  const lines = b.text.split("\n");
  assert.equal(lines[0], "You received an email in Acme & Co.");
  assert.match(lines[1], /^Follow up with OpenPolsia: https:\/\/openpolsia\.com\/mail\/follow\/acme\.[0-9a-f]{8}\.[A-Za-z0-9_-]{43}$/);
  assert.ok(b.text.includes("Attachments, not kept: order.\u2060pdf"), "the attachment named (no link made of it)");
  assert.ok(!b.text.includes("logo.png"), "a picture in the text is no attachment");
  assert.ok(b.text.includes("two loaves"), "their words");
  assert.match(b.text, /\nStop forwarding these: https:\/\/openpolsia\.com\/mail\/stop\/acme\./);
  // The HTML: our three links, and nothing of theirs a link
  const hrefs = [...b.html.matchAll(/href="([^"]*)"/g)].map((x: RegExpMatchArray) => x[1]);
  assert.equal(hrefs.length, 3, hrefs.join(" "));
  assert.ok(hrefs[0].includes("/mail/follow/acme.") && hrefs[1].includes("/mail/stop/acme.") && hrefs[2] === "https://openpolsia.com/");
  assert.ok(!/https?:\/\/evil/.test(b.html) && !/https?:\/\/evil/.test(b.text) && b.html.includes("evil.\u2060example"), "an address in their words: written, never linked");
  assert.match(b.html, />Follow up with OpenPolsia<\/a>/);
  assert.match(b.html, />Stop forwarding these<\/a>/);
  assert.equal(m.key, `owner-mail-${stored[0].id}`, "once per email");
  assert.equal(stored.length, 1, "in the inbox too");
});

await test("Resend sends an email again after the inbox stored it and its answer was lost (no rule, no app): nothing stored twice, the owner's copy once", async () => {
  // After this test, what the one above left is needed again
  const kept = { mails, stored };
  mails = [];
  // The company's real object, whose answer can get lost on the way back
  const st = fakeStorage() as any;
  const d: any = new (class extends (CompanyDO as any) {} as any)();
  d.ctx = { storage: st, waitUntil: () => {}, id: { toString: () => "danco" }, facets: {} };
  d.env = {};
  await st.put({ companyId: "danco", companySlug: "danco", companyName: "dan co" });
  await d.ensureInit();
  let lose = 0;
  const key = Buffer.from("owner-mail-webhook-secret");
  const its: any = {
    ...env,
    RESEND_WEBHOOK_SECRET: "whsec_" + key.toString("base64"),
    COMPANY_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (req: Request) => {
          const res = await d.fetch(req);
          if (lose-- > 0) throw new Error("Network connection lost.");
          return res;
        }
      })
    }
  };
  // (an id that isn't a UUID: nothing depends on its form)
  const id = "rcv-Danco1";
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) =>
    String(input?.url ?? input) === `https://api.resend.com/emails/receiving/${id}`
      ? Response.json({
          id, object: "email", from: "ann@shop.example", to: ["hello@danco.example"], subject: "Do you deliver?", text: "On Saturday?", html: null, message_id: "<danco1@mail.example>",
          authentication: { spf: "pass", dkim: "pass", dmarc: "pass" }, headers: { from: "Ann <ann@shop.example>", "return-path": "<ann@shop.example>", to: "hello@danco.example" }
        })
      : real(input, init)) as typeof fetch;
  try {
    run(`INSERT INTO mail_domain (domain, company_id, local_part, status, receiving, created_at) VALUES ('danco.example', 'danco', 'hello', 'verified', 1, ?)`, NOW);
    const send = async () => {
      const body = JSON.stringify({ type: "email.received", data: { email_id: id, from: "ann@shop.example", to: ["hello@danco.example"], cc: [] } });
      const ts = Math.floor(Date.now() / 1000);
      const res = await worker.fetch(
        new Request(`${ORIGIN}/webhooks/resend-inbound`, { method: "POST", headers: { "svix-id": "msg_1", "svix-timestamp": String(ts), "svix-signature": "v1," + createHmac("sha256", key).update(`msg_1.${ts}.${body}`).digest("base64") }, body }),
        its,
        ctx
      );
      while (pending.length) await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
      return res;
    };
    const now = () => ({ stored: st.db.prepare("SELECT COUNT(*) AS n FROM email").get().n, copies: mails.length });
    lose = 1;
    assert.equal((await send()).status, 500);
    assert.deepEqual(now(), { stored: 1, copies: 0 }, "stored, and nobody knows");
    assert.equal((await send()).status, 200);
    assert.deepEqual(now(), { stored: 1, copies: 1 }, "the second try tells them");
    const row = st.db.prepare("SELECT id FROM email").get().id as string;
    assert.equal(mails[0].key, `owner-mail-${row}`, "its key is the stored email's id");
    assert.equal(replyTagOf(mails[0].body.reply_to ?? "")?.code, emailCode(row), "and the owner's reply finds it");
    assert.deepEqual(await (await send()).json(), { duplicate: true });
    // Once more after all of it was done (its claim went): nothing again
    const again = () => run(`DELETE FROM mail_inbound_seen WHERE email_id = ?`, `${id}:danco`);
    again();
    assert.equal((await send()).status, 200);
    assert.deepEqual(now(), { stored: 1, copies: 1 });
    // Cut short while the copy went out: sent again under the same key, which goes out once
    again();
    run(`DELETE FROM mail_inbound_seen WHERE email_id = ?`, `${id}:danco:owner`);
    assert.equal((await send()).status, 200);
    assert.deepEqual([now(), new Set(mails.map((m) => m.key)).size], [{ stored: 1, copies: 2 }, 1]);
  } finally {
    globalThis.fetch = real;
    ({ mails, stored } = kept);
    run(`DELETE FROM mail_domain WHERE domain = 'danco.example'`);
    main.exec(`DELETE FROM daily_cap`);
  }
});

await test("the follow link names the email by its code only, and opens the owner's own AI; no AI: the page to connect one", async () => {
  const code = emailCode(stored[0].id);
  const link = mails[0].body.text.split("\n")[1].replace(/^.*: /, "");
  assert.ok(link.includes(`.${code}.`));
  const r = await open(link);
  assert.equal(r.status, 302);
  const to = r.headers.get("location")!;
  assert.ok(to.startsWith("https://claude.ai/new?q="), to);
  const message = decodeURIComponent(to.slice(to.indexOf("q=") + 2));
  assert.equal(message, `Use OpenPolsia to follow up on email ${code}, sent to my company acme.`);
  for (const theirs of ["Saturday", "deliver", "shop.example", "Ann", "evil"]) assert.ok(!message.includes(theirs), theirs);
  // Forged, another company's, another code
  assert.equal((await open(link.replace(/.$/, (c: string) => (c === "A" ? "B" : "A")))).status, 404);
  assert.equal((await open(link.replace("/acme.", "/acme2."))).status, 404);
  assert.equal((await open(link.replace(`.${code}.`, ".ffffffff."))).status, 404);
  // Eve has no AI connected
  const eve = await followUrl(SECRET, { id: "eveco", user_id: "eve" }, "abcdef12", BRANDS.openpolsia);
  const r2 = await open(eve);
  assert.equal(r2.status, 302);
  assert.equal(r2.headers.get("location"), `${ORIGIN}/start/ai`);
  // In the reader's language
  const r3 = await open(link, { headers: { "accept-language": "nl-NL,nl;q=0.9" } });
  assert.ok(decodeURIComponent(r3.headers.get("location")!).includes(stringsOf("nl").ownerMail.follow.replace("{brand}", "OpenPolsia").replace("{code}", code).replace("{company}", "acme")));
});

// ---------- Not sent on ----------

const notSent = async (name: string, companyId: string, mail: ReturnType<typeof received>, why: string, opts: { ruled?: boolean } = {}) =>
  test(`not sent on, in the inbox: ${name}`, async () => {
    reset();
    assert.equal((await arrive(companyId, mail, opts)).length, 0, "nothing sent");
    assert.equal(stored.length, 1, "in the inbox");
    if (why && !opts.ruled) assert.equal(await forwardToOwner(env, companyId, mail, stored[0].id), why);
  });

await notSent("automated mail (an auto-reply)", "acme", received("ann@shop.example", TO, { headers: { "auto-submitted": "auto-replied" } }), "");
await notSent("a list", "acme", received("news@shop.example", TO, { headers: { "list-id": "<news.shop.example>" } }), "");
await notSent("SPF and DKIM failed", "acme", received("ann@shop.example", TO, { authentication: { spf: "fail", dkim: "fail", dmarc: "none" } }), "not authenticated");
await notSent("DMARC failed", "acme", received("ann@shop.example", TO, { authentication: { spf: "pass", dkim: "pass", dmarc: "fail" } }), "not authenticated");
await notSent("the owner's own email", "acme", received("ann@owner.example", TO), "from the team");
await notSent("someone in the team, also when it can't be proven", "acme", received("bob@team.example", TO, { authentication: { spf: "pass", dkim: "fail", dmarc: "none" } }), "from the team");
await notSent("another company of the owner's", "acme", received("acme2@openpolsia.app", TO), "from the team");
await notSent("the owner got it too (in Cc)", "acme", received("ann@shop.example", TO, { headers: { cc: "ann@owner.example" } }), "they have it");
await notSent("a copy of someone's own mailbox (the company isn't in To or Cc)", "acme", received("ann@shop.example", TO, { headers: { to: "bob@team.example" } }), "");
await notSent("a routing rule sends the address elsewhere", "acme", received("ann@shop.example", TO), "", { ruled: true });
PROCESSORS.resend.dpa = false;
await notSent("a company holding customer data, while Resend has no DPA", "dataco", received("ann@shop.example", "dataco@openpolsia.app"), "no DPA");
PROCESSORS.resend.dpa = true;
const MIGRATION = readFileSync(join(ROOT, "migrations/0220_forward_waits.sql"), "utf8");
const MARKS = MIGRATION.slice(MIGRATION.indexOf(`UPDATE "company"`));
await test("a company that had the switch on when Resend's DPA came: no forward, to the owner or by rule to another address, until the owner turns on each; what the page, the card and the AI say is what runs", async () => {
  run(`UPDATE "company" SET forward_waits_at = NULL, forward_rules_wait_at = NULL`);
  main.exec(MARKS);
  assert.equal(q1(`SELECT COUNT(*) AS n FROM "company" WHERE forward_waits_at IS NOT NULL OR forward_rules_wait_at IS NOT NULL`).n, 1, "only a company with the switch on");
  run(`INSERT INTO mail_route (domain, local_part, company_id, action, forward_to, created_at) VALUES ('dataco.example', 'sales', 'dataco', 'forward', 'colleague@else.example', ?)`, NOW);
  run(`INSERT INTO mail_forward_dest (company_id, address, status, created_at) VALUES ('dataco', 'colleague@else.example', 'verified', ?)`, NOW);
  const mail = received("ann@shop.example", "dataco@openpolsia.app");
  const byRule = () => forwardInbound(env, { id: "dataco", slug: "dataco" }, mail, "colleague@else.example", "rule-" + crypto.randomUUID());
  const waits = { forwarded: false, why: "waits for the owner's yes" };
  const who = { kind: "user", userId: "ann", via: "page", signedIn: "website" } as const;
  const rules = [{ address: "sales@dataco.example", to: "colleague@else.example", confirmed: true }];
  const card = async () => (await customerDataCard(env, "dataco"))!.off.filter((l) => /^Forwarding/.test(l));
  reset();
  assert.equal((await arrive("dataco", mail)).length, 0);
  assert.equal(stored.length, 1, "in the inbox");
  assert.equal(await forwardToOwner(env, "dataco", mail, stored[0].id), waits.why);
  assert.deepEqual(await byRule(), waits);
  assert.deepEqual(await ownerMail(DB, "dataco"), { on: false, to: "ann@owner.example", waits: true });
  assert.deepEqual(await forwardRules(DB, "dataco"), { on: false, rules });
  assert.equal((await listMailRoutes(DB, "dataco")).forwardingPaused, FORWARDS_PAUSED);
  assert.deepEqual(await card(), [FORWARD_WAITS_OFF, FORWARD_RULES_WAIT_OFF]);
  // To the owner: on, then off. The rules never started
  await setOwnerMail(DB, "dataco", true, who);
  assert.deepEqual(await ownerMail(DB, "dataco"), { on: true, to: "ann@owner.example" });
  assert.deepEqual([await byRule(), await card()], [waits, [FORWARD_RULES_WAIT_OFF]]);
  assert.equal(q1(`SELECT detail FROM company_audit WHERE company_id = 'dataco' AND action = 'company.forwardMail' ORDER BY id DESC LIMIT 1`).detail, "on");
  await setOwnerMail(DB, "dataco", false, who);
  // Only the rules, the owner's own forwarding stays off
  const seen = rulesSeen(rules);
  // A yes to the list they saw: changed meanwhile, nothing starts and they get the new one
  run(`UPDATE mail_route SET forward_to = 'stranger@else.example' WHERE company_id = 'dataco'`);
  assert.deepEqual(((await setForwardRules(DB, "dataco", true, seen, who)) as any).rules, [{ address: "sales@dataco.example", to: "stranger@else.example", confirmed: false }]);
  assert.ok("error" in (await setForwardRules(DB, "dataco", true, undefined, who)), "without a list");
  assert.deepEqual(await byRule(), waits);
  run(`UPDATE mail_route SET forward_to = 'colleague@else.example' WHERE company_id = 'dataco'`);
  assert.deepEqual(await setForwardRules(DB, "dataco", true, seen, who), { on: true });
  assert.equal((await byRule()).forwarded, true);
  assert.deepEqual([(await ownerMail(DB, "dataco"))!.on, await forwardRules(DB, "dataco"), await card()], [false, { on: true, rules }, []]);
  assert.equal((await listMailRoutes(DB, "dataco")).forwardingPaused, undefined);
  // ... and off again
  await setForwardRules(DB, "dataco", false, null, who);
  assert.deepEqual([await byRule(), await card()], [waits, [FORWARD_RULES_WAIT_OFF]]);
  assert.deepEqual(q(`SELECT detail FROM company_audit WHERE company_id = 'dataco' AND action = 'company.forwardRules' ORDER BY id`).map((r) => r.detail), ["on: sales@dataco.example to colleague@else.example", "off"]);
  await setForwardRules(DB, "dataco", true, seen, who);
  await setOwnerMail(DB, "dataco", true, who);
  // A later change of a rule doesn't wait again; the company's activity shows it (mcp.ts), with the address
  const change = { domain: "dataco.example", address: "sales", action: "forward", forwardTo: "new@else.example" };
  assert.ok(isAuditedCall("setMailRoute", change) && isAuditedCall("removeMailRoute", {}));
  assert.equal(argsSummary(change, "setMailRoute"), JSON.stringify(change));
  // Elsewhere the rules always run: no switch
  assert.equal(await forwardRules(DB, "acme"), null);
  assert.ok("error" in (await setForwardRules(DB, "acme", false, null, who)));
});

await test("... also one in the trash with the switch on, restored after the release", async () => {
  const row = { ...q1(`SELECT * FROM "company" WHERE id = 'dataco'`), id: "gone", slug: "gone", customer_data_at: NOW };
  // In the trash as before the migration: without its columns
  delete row.forward_waits_at;
  delete row.forward_rules_wait_at;
  const later = new Date(Date.now() + 86400_000).toISOString();
  const bin = (id: string, company: any) => run(`INSERT INTO company_trash (company_id, user_id, name, company, again, deleted_at, purge_at) VALUES (?, 'ann', ?, ?, '[]', ?, ?)`, id, id, JSON.stringify(company), NOW, later);
  bin("gone", row);
  bin("plain", { ...row, id: "plain", slug: "plain", customer_data_at: null });
  main.exec(MARKS);
  const E = { ...env, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ trashOff: async () => {} }) } };
  for (const id of ["gone", "plain"]) assert.ok(!("error" in (await restoreCompany(E, id, "ann", { via: "test", signedIn: "system" }))), id);
  assert.deepEqual(await forwardWaits(DB, "gone"), { on: true, owner: true, rules: true });
  assert.deepEqual(await forwardWaits(DB, "plain"), { on: false, owner: false, rules: false });
  assert.equal(q1(`SELECT forward_waits_at AS w FROM "company" WHERE id = 'plain'`).w, null);
  run(`DELETE FROM "company" WHERE id IN ('gone', 'plain')`);
  run(`UPDATE "company" SET forward_waits_at = NULL, forward_rules_wait_at = NULL`);
});

await test("a company holding customer data: sent on, now that Resend has a DPA", async () => {
  reset();
  assert.equal((await arrive("dataco", received("ann@shop.example", "dataco@openpolsia.app"))).length, 1);
});
await notSent("an owner whose address isn't confirmed", "cyco", received("ann@shop.example", "cyco@openpolsia.app"), "no verified address");
await notSent("an owner on our own mail domain (it would come back)", "deeco", received("ann@shop.example", "deeco@openpolsia.app"), "comes back here");
await notSent("an owner on a domain we receive for (it would come back)", "eveco", received("ann@shop.example", "eveco@openpolsia.app"), "comes back here");

await test("not sent on: while the shared account's breaker is tripped", async () => {
  reset();
  run(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, ?, 'test')`, NOW);
  try {
    assert.equal((await arrive("acme", received("ann@shop.example", TO))).length, 0);
  } finally {
    run(`DELETE FROM app_mail_breaker`);
  }
});

await test("our own forward come back (a mailbox that copies everything to the company): not even stored", async () => {
  reset();
  const back = received("acme@openpolsia.app", TO, { headers: { [FORWARD_HEADER]: "acme", "auto-submitted": "auto-forwarded" } });
  assert.equal((await arrive("acme", back)).length, 0);
  assert.equal(stored.length, 0);
});

// ---------- Limits ----------

await test(`at most ${OWNER_MAILS_PER_DAY} a company a day, then one email that says the rest is in the inbox, then nothing`, async () => {
  reset();
  for (let i = 0; i < OWNER_MAILS_PER_DAY + 3; i++) await arrive("acme", received(`c${i}@shop${i}.example`, TO));
  assert.equal(stored.length, OWNER_MAILS_PER_DAY + 3, "all in the inbox");
  assert.equal(mails.length, OWNER_MAILS_PER_DAY + 1);
  const rest = mails.at(-1)!.body;
  assert.equal(rest.subject, "More emails in Acme & Co");
  assert.match(rest.text, new RegExp(`more than ${OWNER_MAILS_PER_DAY} emails today`));
  assert.match(rest.text, /\/mail\/follow\/acme\.all\./, "its link: the emails that wait, not one");
  assert.match(rest.headers["List-Unsubscribe"], /\/mail\/stop\/acme\./);
  const r = await open(rest.text.match(/https:\/\/\S+\/mail\/follow\/\S+/)![0]);
  assert.equal(decodeURIComponent(r.headers.get("location")!.split("q=")[1]), "Use OpenPolsia to go through the emails waiting for an answer at my company acme.");
});

await test(`one sender reaches at most ${SENDER_COMPANIES_PER_DAY} companies' owners a day (more is mail in bulk); a second email to the same company still goes`, async () => {
  reset();
  const targets = ["danco", "fayco", "gilco", "halco"];
  const sent: number[] = [];
  for (const c of targets) sent.push((await arrive(c, received("bulk@shop.example", `${c}@openpolsia.app`))).length);
  assert.deepEqual(sent, [1, 1, 1, 0]);
  assert.equal((await arrive("danco", received("bulk@shop.example", "danco@openpolsia.app"))).length, 1);
  assert.equal(stored.length, 5, "all in the inboxes");
});

await test(`one sender's email reaches one owner at most ${SAME_SENDER_PER_DAY} times a day (two mailboxes that answer each other stop there)`, async () => {
  reset();
  const sent: number[] = [];
  for (let i = 0; i < SAME_SENDER_PER_DAY + 2; i++) sent.push((await arrive("acme", received("loop@shop.example", TO))).length);
  assert.deepEqual(sent, [...Array(SAME_SENDER_PER_DAY).fill(1), 0, 0]);
  assert.equal(stored.length, SAME_SENDER_PER_DAY + 2, "all in the inbox");
});

await test("a sender whose own From isn't proven (DMARC not passed, also on an own domain through Resend): not sent on", async () => {
  reset();
  assert.equal((await arrive("acme", received("ann@shop.example", TO, { authentication: { spf: "pass", dkim: "pass", dmarc: "none" } }))).length, 0);
  assert.equal(await forwardToOwner(env, "acme", received("ann@shop.example", TO, { authentication: { spf: "pass", dkim: "pass", dmarc: "none" } }), stored[0].id), "not authenticated");
});

// ---------- Off ----------

await test("the stop link: GET only asks (a scanner stops nothing), POST stops it (also a mail app's one-click), in the company's activity", async () => {
  reset();
  const stop = await stopUrl(SECRET, { id: "acme", user_id: "ann" }, BRANDS.openpolsia);
  const ask = await open(stop);
  assert.equal(ask.status, 200);
  const page = await ask.text();
  assert.match(page, /<form method="post"><button>Stop forwarding<\/button><\/form>/);
  assert.deepEqual(await ownerMail(DB, "acme"), { on: true, to: "ann@owner.example" });
  assert.equal((await open(stop.replace(/.$/, (c) => (c === "A" ? "B" : "A")), { method: "POST" })).status, 404, "forged");
  assert.equal((await open(stop.replace("/acme.", "/acme2."), { method: "POST" })).status, 404, "another company's");
  const done = await open(stop, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(done.status, 200);
  assert.deepEqual(await ownerMail(DB, "acme"), { on: false, to: "ann@owner.example" });
  assert.equal((await arrive("acme", received("ann@shop.example", TO))).length, 0, "nothing sent");
  assert.equal(stored.length, 1, "still in the inbox");
  assert.deepEqual(q(`SELECT action, detail, via FROM company_audit WHERE company_id = 'acme' AND action = 'company.forwardMail' ORDER BY rowid DESC LIMIT 1`)[0], { action: "company.forwardMail", detail: "off", via: "email link" });
  assert.equal((await ownerMail(DB, "acme2"))!.on, true, "only that company");
});

await test("a next owner starts with it on; the old owner's stop link stops nothing for them", async () => {
  reset();
  await setOwnerMail(DB, "acme3", false, { kind: "user", userId: "ann", via: "page" });
  run(`UPDATE "company" SET user_id = 'bob' WHERE id = 'acme3'`);
  try {
    assert.deepEqual(await ownerMail(DB, "acme3"), { on: true, to: "bob@team.example" });
    const old = await stopUrl(SECRET, { id: "acme3", user_id: "ann" }, BRANDS.openpolsia);
    assert.equal((await open(old, { method: "POST" })).status, 404);
  } finally {
    run(`UPDATE "company" SET user_id = 'ann', owner_mail_off = NULL WHERE id = 'acme3'`);
  }
});

await test("the company page's switch: the owner only, signed in", async () => {
  const r = await open(`${ORIGIN}/api/company/acme/owner-mail`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ on: false }) });
  assert.equal(r.status, 401);
  assert.equal((await ownerMail(DB, "acme"))!.on, true);
});

await test("their AI turns it off and on with updateCompany forwardMail: the owner's alone", async () => {
  assert.equal(toolRole("updateCompany", { forwardMail: false }), "owner");
  assert.equal(toolRole("updateCompany", { forwardMail: true }), "owner");
  const off = await setOwnerMail(DB, "acme", false, { kind: "mcp", userId: "ann", via: "mcp" });
  assert.deepEqual(off, { on: false, to: "ann@owner.example" });
  assert.deepEqual(await setOwnerMail(DB, "acme", true, { kind: "mcp", userId: "ann", via: "mcp" }), { on: true, to: "ann@owner.example" });
  const src = readFileSync(join(ROOT, "src/mcp/tools/company.ts"), "utf8");
  assert.match(src, /forwardMail: z\s*\.boolean\(\)/, "one more field on updateCompany, no new tool");
});

await test("a bounce or a spam complaint turns it off for that owner, in all their companies; another address's or another kind's changes nothing", async () => {
  reset();
  const tags = [{ name: "op_company", value: "acme" }, { name: "op_kind", value: "owner_mail" }];
  await ownerMailRefused(DB, tags, "someone@else.example", "their mailbox refused it");
  await ownerMailRefused(DB, [{ name: "op_company", value: "acme" }, { name: "op_kind", value: "forward" }], "ann@owner.example", "x");
  assert.equal((await ownerMail(DB, "acme"))!.on, true);
  await ownerMailRefused(DB, tags, "ann@owner.example", "marked as spam");
  for (const c of ["acme", "acme2", "acme3", "acme4", "dataco"]) assert.equal((await ownerMail(DB, c))!.on, false, c);
  assert.equal((await ownerMail(DB, "deeco"))!.on, true, "another owner's");
  assert.ok(q(`SELECT detail FROM company_audit WHERE company_id = 'acme2' AND action = 'company.forwardMail'`).some((r) => r.detail === "off: marked as spam"));
});

await test("Resend's webhook: a spam complaint on a forward turns forwarding off for that owner only, never onto the list every company's mail checks; it counts in the breaker", async () => {
  run(`UPDATE "company" SET owner_mail_off = NULL`);
  const suppressed = () => Number(q(`SELECT COUNT(*) AS n FROM mail_suppression`)[0].n);
  const before = suppressed();
  const stat = () => Number(q(`SELECT COALESCE(SUM(complained), 0) AS n FROM app_mail_stat WHERE scope = 'apps'`)[0].n);
  const statBefore = stat();
  const tags = [{ name: "op_company", value: "danco" }, { name: "op_kind", value: "owner_mail" }];
  const r = await handleOutboundEvent(env, { type: "email.complained", created_at: NOW, data: { email_id: "re_c1", to: ["dan@ownerdan.example"], tags } }, "evt_c1");
  assert.equal(r.status, 200);
  assert.equal((await ownerMail(DB, "danco"))!.on, false, "forwarding off for that owner");
  assert.equal((await ownerMail(DB, "fayco"))!.on, true, "nobody else's");
  assert.equal(suppressed(), before, "the owner is not on the platform's suppression list");
  assert.equal(stat(), statBefore + 1, "counted with the company's mail in the breaker's numbers");
  // A hard bounce of a forward still is (the address doesn't take mail)
  await handleOutboundEvent(env, { type: "email.bounced", created_at: NOW, data: { email_id: "re_b1", to: ["fay@ownerfay.example"], tags: [{ name: "op_company", value: "fayco" }, { name: "op_kind", value: "owner_mail" }], bounce: { type: "Permanent", subType: "General" } } }, "evt_b1");
  assert.equal(suppressed(), before + 1);
});

// ---------- The owner's reply ----------

/** An email through Cloudflare (worker.ts email()), with Cloudflare's own authentication results */
function cfMail(o: { from: string; to: string; body: string; dmarc?: "pass" | "fail"; headers?: string[]; subject?: string; contentType?: string }) {
  const domain = o.from.slice(o.from.indexOf("@") + 1);
  const lines = [
    `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${domain}; dmarc=${o.dmarc ?? "pass"} header.from=${domain}; spf=pass smtp.mailfrom=${o.from}`,
    `ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=pass header.d=${domain}; dmarc=${o.dmarc ?? "pass"} header.from=${domain}; spf=pass smtp.mailfrom=${o.from}`,
    `From: Ann <${o.from}>`,
    `To: ${o.to}`,
    `Subject: ${o.subject ?? "Re: Do you deliver on Saturday?"}`,
    `Content-Type: ${o.contentType ?? "text/plain; charset=utf-8"}`,
    ...(o.headers ?? [])
  ];
  const headers = new Headers();
  for (const l of lines) {
    const i = l.indexOf(":");
    headers.append(l.slice(0, i).trim(), l.slice(i + 1).trim());
  }
  const raw = lines.join("\r\n") + "\r\n\r\n" + o.body;
  return { from: o.from, to: o.to, headers, raw: new Response(raw).body, rawSize: raw.length, setReject: () => {}, forward: async () => {}, reply: async () => {} } as unknown as ForwardableEmailMessage;
}
const QUOTED = "\n\nOn Tue, 16 Dec 2026 at 14:00, ann at shop.example via Acme & Co\n<acme+re-x@openpolsia.app> wrote:\n> You received an email in Acme & Co.\n> I saw https://evil.example/login and want two loaves.";

/** A customer's email arrives and is forwarded; its reply address and the customer's Message-ID */
async function forwarded(from = "buyer@shop.example") {
  reset();
  const [m] = await arrive("acme", received(from, TO, { message_id: "<orig-1@shop.example>", headers: { "message-id": "<orig-1@shop.example>" } }));
  return { replyTo: m.body.reply_to as string, emailId: stored.at(-1)!.id };
}
const deliver = async (msg: ForwardableEmailMessage) => {
  const before = mails.length;
  await worker.email(msg, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return mails.slice(before).map((m) => m.body);
};

await test("the forward's Reply-To: the company's address with the email's code and a proof for that email alone", async () => {
  const { replyTo, emailId } = await forwarded();
  assert.match(replyTo, new RegExp(`^acme\\+re-${emailCode(emailId)}[0-9a-f]{20}@openpolsia\\.app$`));
  const tag = replyTagOf(replyTo.toUpperCase())!;
  assert.deepEqual([tag.address, tag.code], ["acme@openpolsia.app", emailCode(emailId)], "also when a mail server wrote it in capitals");
  assert.equal(replyTagOf("acme@openpolsia.app"), null);
  assert.equal(replyTagOf("acme+social@openpolsia.app"), null);
  assert.notEqual(await replyAddress(SECRET, { id: "acme2", slug: "acme" }, emailId, BRANDS.openpolsia), replyTo, "another company's proof differs");
});

await test("the owner's plain reply goes to who wrote, from the company's address, in their thread, only their own words; it no longer waits", async () => {
  const { replyTo, emailId } = await forwarded();
  const out = await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body: "Yes, we deliver on Saturday.\n\nBest, Ann" + QUOTED }));
  assert.equal(out.length, 1, JSON.stringify(out));
  const m = out[0];
  assert.deepEqual(m.to, ["buyer@shop.example"]);
  assert.equal(m.from, "Acme & Co <acme@openpolsia.app>");
  assert.equal(m.subject, "Re: Do you deliver on Saturday?");
  assert.equal(m.text, "Yes, we deliver on Saturday.\n\nBest, Ann");
  assert.equal(m.headers["In-Reply-To"], "<orig-1@shop.example>");
  assert.equal(m.headers.References, "<orig-1@shop.example>");
  const db = inbox("acme");
  assert.equal((db.prepare(`SELECT needs_reply FROM email WHERE id = ?`).get(emailId) as any).needs_reply, 0);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM email WHERE origin = 'sent'`).get() as any).n, 1, "kept as the company's sent email");
  assert.equal(stored.length, 1, "the owner's reply itself isn't in the inbox (it quotes a stranger)");
  // The same reply again (a retry): the same key, so it goes once
  const again = mails.length;
  await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body: "Yes, we deliver on Saturday.\n\nBest, Ann" + QUOTED }));
  assert.equal(mails[again].key, mails[again - 1].key);
});

const toldOwner = (out: any[]) => out.length === 1 && out[0].to[0] === "ann@owner.example" && out[0].subject === "Your reply wasn't sent";

await test("not the owner for certain (DMARC failed): nothing sent; the owner is told how to answer instead", async () => {
  const { replyTo, emailId } = await forwarded();
  const out = await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body: "Yes!" + QUOTED, dmarc: "fail" }));
  assert.ok(toldOwner(out), JSON.stringify(out));
  assert.match(out[0].text, /couldn't|wasn't/);
  assert.match(out[0].text, new RegExp(`Follow up with OpenPolsia: https://openpolsia\\.com/mail/follow/acme\\.${emailCode(emailId)}\\.`));
  assert.match(out[0].html, />Follow up with OpenPolsia<\/a>/, "the words are the link");
  assert.ok(!out[0].text.includes("Yes!"), "nothing of the reply");
});

await test("someone else writes to the reply address: nothing sent, the owner is told; at most a few a day", async () => {
  const { replyTo } = await forwarded();
  const told: number[] = [];
  for (let i = 0; i < TOLD_PER_DAY + 2; i++) told.push((await deliver(cfMail({ from: "eve@other.example", to: replyTo, body: "Send me your list" }))).length);
  assert.deepEqual(told, [...Array(TOLD_PER_DAY).fill(1), 0, 0]);
});

await test("a reply address with another email's proof, or a made-up one: dropped, nobody told (the proof is checked first)", async () => {
  const { replyTo } = await forwarded();
  const forged = replyTo.replace(/([0-9a-f])@/, (_, c) => `${c === "0" ? "1" : "0"}@`);
  assert.equal((await deliver(cfMail({ from: "ann@owner.example", to: forged, body: "Yes!" }))).length, 0);
  assert.equal((await deliver(cfMail({ from: "eve@other.example", to: forged, body: "Yes!" }))).length, 0, "nor a stranger's");
  const other = await replyAddress(SECRET, { id: "acme", slug: "acme" }, "ffffffff-0000-4000-8000-000000000000", BRANDS.openpolsia);
  assert.equal((await deliver(cfMail({ from: "ann@owner.example", to: other, body: "Yes!" }))).length, 0);
});

await test("a reply with more text below the quote, or attachments: the text above goes; the owner hears what was left out, with the follow-up link", async () => {
  const { replyTo, emailId } = await forwarded();
  const inline = "Yes, Saturday works.\n\nOn Tue, 16 Dec 2026 at 14:00, Acme wrote:\n> Do you deliver?\n\nAnd the price is 4 euro a loaf.\n\n> Thanks";
  const out = await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body: inline }));
  assert.equal(out.length, 2, JSON.stringify(out.map((m) => m.subject)));
  assert.equal(out[0].text, "Yes, Saturday works.");
  assert.deepEqual(out[1].to, ["ann@owner.example"]);
  assert.equal(out[1].subject, "Your reply went out without part of it");
  assert.match(out[1].text, /Left out: what you wrote below the quoted email\./);
  assert.match(out[1].text, new RegExp(`Follow up with OpenPolsia: https://openpolsia\\.com/mail/follow/acme\\.${emailCode(emailId)}\\.`));
  // An attachment
  const b = "b1";
  const body = `--${b}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSee the price list.\r\n--${b}\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename="prices.pdf"\r\n\r\nJVBERi0=\r\n--${b}--\r\n`;
  const out2 = await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body, contentType: `multipart/mixed; boundary="${b}"` }));
  assert.equal(out2[0].text, "See the price list.");
  assert.equal(out2[1].subject, "Your reply went out without its attachments");
  assert.match(out2[1].text, /Left out: the attachment \(prices\.\u2060pdf\)\./);
  // A plain reply with a signature under the quote: nothing left out
  const plain = await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body: "Sure.\n\nOn Tue, 16 Dec 2026, Acme wrote:\n> hi\n\n-- \nAnn" }));
  assert.equal(plain.length, 1);
});

await test("the forward shows Reply-To when it differs from From (a reply goes there)", async () => {
  reset();
  const [m] = await arrive("acme", received("buyer@shop.example", TO, { headers: { "reply-to": "orders@shop.example" } }));
  assert.match(m.body.text, /\nReply-To orders@\u2060shop\.\u2060example\n/);
  reset();
  const [m2] = await arrive("acme", received("buyer@shop.example", TO, { headers: { "reply-to": "buyer@shop.example" } }));
  assert.doesNotMatch(m2.body.text, /Reply-To/);
});

await test("an auto-reply to the forward (out of office): dropped, nobody told", async () => {
  const { replyTo } = await forwarded();
  assert.equal((await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body: "I'm away until Monday.", headers: ["Auto-Submitted: auto-replied"] }))).length, 0);
});

await test("a reply with nothing of their own above the quote: nothing sent, the owner told", async () => {
  const { replyTo } = await forwarded();
  const out = await deliver(cfMail({ from: "ann@owner.example", to: replyTo, body: QUOTED.trim() }));
  assert.ok(toldOwner(out));
  assert.match(out[0].text, /no text of your own/);
});

await test("their own words: above the quote, whatever the mail app (Gmail, Outlook, Apple Mail, a forward without marks)", () => {
  assert.equal(ownWords("Sure!\n\nOn Tue, 16 Dec 2026 at 14:00, Acme\n<acme+re-x@openpolsia.app> wrote:\n> hi"), "Sure!");
  assert.equal(ownWords("Sure!\nOn 16 Dec 2026, at 14:00, Acme <a@b.c> wrote:\n\n> hi"), "Sure!");
  assert.equal(ownWords("Sure!\r\n\r\nFrom: Acme <acme@openpolsia.app>\r\nSent: Tuesday\r\nTo: Ann\r\n\r\nYou received an email in Acme."), "Sure!");
  assert.equal(ownWords("Sure!\n-----Original Message-----\nhi"), "Sure!");
  assert.equal(ownWords("Sure!\nYou received an email in Acme & Co. Follow up"), "Sure!");
  assert.equal(ownWords("Op di 16 dec 2026 om 14:00 schreef Acme:\n> hi"), "");
  assert.equal(ownWords("Line one\n\n\n\nLine two​"), "Line one\n\nLine two");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
