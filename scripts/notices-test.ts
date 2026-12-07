// The notice mailer and terms versions (notices.ts, terms-versions.ts):
// the template (placeholders, blocks, markdown, values that can't add a
// link), who gets it (both brands, members, marketing opt-outs included;
// eval, trial, invalid and suppressed addresses not), the dry run (writes
// nothing), batches (confirm hash, brackets, per-call limit, one per user
// and notice, retries, the Resend payload), the stop on bounces and
// complaints through the real webhook handler, the breaker, and the terms
// records (consent, notified, the dashboard's OK, the report). D1 on Node's
// SQLite, Resend faked.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dryRun, firstName, handleNoticesAdmin, markdownToMail, noticeHash, noticeRecipients, renderNotice, saveNotice, sendNotice, stopReason, type Recipient } from "../src/platform/notices";
import { acceptTerms, pendingTerms, publishVersion, recordAccepted, recordNotified, termsReport, versionInForce } from "../src/platform/terms-versions";
import { handleOutboundEvent } from "../src/capabilities/email/app-mail";
import { addressHash } from "../src/capabilities/email/outreach";
import { BRANDS } from "../src/platform/brand";
import { movedPageHTML, termsLine } from "../src/platform/pages/moved";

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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const main = new DatabaseSync(":memory:");
function d1(db: DatabaseSync): D1Database {
  const conv = (a: unknown) => (a === undefined ? null : a);
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async () => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: {} }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (q: string) => stmt(q), batch: async (s: any[]) => Promise.all(s.map((x) => x.run())) } as unknown as D1Database;
}
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT, brand TEXT);
  CREATE TABLE eval_company (id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT DEFAULT 'none', subscribed_company_count INTEGER DEFAULT 0, plan_unit_cents INTEGER);
  CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_name TEXT, created_at TEXT, last_used_at TEXT, revoked_at TEXT);
  CREATE TABLE company_member (company_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT, PRIMARY KEY (company_id, user_id));
  ALTER TABLE "user" ADD COLUMN brand TEXT;
`);
for (const m of ["0013_daily_caps", "0010_alert_log", "0053_app_mail", "0066_outreach", "0052_weekly_review", "0087_notices"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
main.exec(`CREATE TABLE IF NOT EXISTS mail_inbound_seen (email_id TEXT PRIMARY KEY, created_at TEXT NOT NULL)`);
const DB = d1(main);
const env = { DB, RESEND_API_KEY: "re_test", ADMIN_EMAILS: "owner@example.com", OUTREACH_HASH_KEY: "hash-key", BETTER_AUTH_SECRET: "s" } as any;

type Sent = { key: string | null; body: any; headers: Headers };
let resend: Sent[] = [];
let answer: (body: any) => Response = () => Response.json({ id: "re_" + resend.length });
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url !== "https://api.resend.com/emails") throw new Error("unexpected fetch " + url);
  const body = JSON.parse(init.body);
  const headers = new Headers(init.headers);
  resend.push({ key: headers.get("idempotency-key"), body, headers });
  return answer(body);
}) as typeof fetch;

const NOW = Date.parse("2026-12-20T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
function user(id: string, email: string, name: string, brand: string | null = null, created = NOW - 86400_000) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt, brand) VALUES (?, ?, ?, 1, ?, ?, ?)`).run(id, name, email, iso(created), iso(created), brand);
}
const count = (q: string, ...a: any[]) => Number((main.prepare(q).get(...a) as any).n);

// The accounts
user("u1", "ann@example.com", "Ann Smith", "firmkit", NOW - 9 * 86400_000);
user("u2", "bob@example.com", "Bob", null, NOW - 8 * 86400_000);
user("u3", "cy@example.com", "[click](https://evil.example) me", "firmkit", NOW - 7 * 86400_000);
user("u4", "dee@example.com", "Dee", "openpolsia", NOW - 6 * 86400_000);
user("u5", "stop@example.com", "Stopped", null, NOW - 5 * 86400_000);
user("u6", "member@example.com", "Mem", "firmkit", NOW - 4 * 86400_000);
user("u7", "gone@example.com", "Bounced", null, NOW - 3 * 86400_000);
user("trial", "trial-x@trial.invalid", "Agent trial");
user("bad", "not an address", "Bad");
main.prepare(`INSERT INTO "company" (id, user_id, name) VALUES ('c1', 'u1', 'A1'), ('c2', 'u1', 'A2'), ('c4', 'u4', 'D'), ('ce', 'u2', 'Eval co')`).run();
main.prepare(`INSERT INTO eval_company (id, tier, created_at) VALUES ('ce', 'free', ?)`).run(iso(NOW));
main.prepare(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', 'u6', 'member')`).run();
main.prepare(`INSERT INTO user_billing (user_id, subscription_status, subscribed_company_count, plan_unit_cents) VALUES ('u1', 'past_due', 1, NULL), ('u4', 'active', 3, 5000), ('u2', 'cancelled', 0, NULL)`).run();
main.prepare(`INSERT INTO weekly_review_stop (user_id, at) VALUES ('u5', ?)`).run(iso(NOW));

const SUBJECT = "{{brand}}: changes to our terms";
const BODY = `Hi {{first_name}},

{{#if paid_one}}Your plan now covers {{plan_companies_new}} companies for {{plan_monthly_new}} a month (was {{plan_companies}} for {{plan_monthly_old}}).{{/if}}{{#if paid_many}}Your plan stays at {{plan_companies}} companies: {{plan_monthly_new}} a month instead of {{plan_monthly_old}}.{{/if}}{{#if free}}You're on the free plan: nothing changes in what you pay.{{/if}}

- Ads are sold by the BV.
- **From 1 February 2027** the BV runs {{brand}}.

The details: [the terms](https://{{site}}/terms) and https://{{site}}/pricing.

Jan
{{brand}}`;

const rec = (over: Partial<Recipient> = {}): Recipient => ({ userId: "x", email: "x@example.com", name: "Ann", brand: BRANDS.firmkit, companies: 2, plan: "paid_one", planCompanies: 1, planUnitCents: null, ...over });

await test("the template: placeholders and blocks per variant, markdown as text and HTML, the brand's site", () => {
  const a = renderNotice({ subject: SUBJECT, body: BODY }, rec());
  assert.ok(!("error" in a));
  if ("error" in a) return;
  assert.equal(a.subject, "Firmkit: changes to our terms");
  assert.equal(a.variant, "firmkit/paid_one");
  assert.match(a.text, /^Hi Ann,\n\nYour plan now covers 2 companies for \$40 a month \(was 1 for \$50\)\.\n\n- Ads are sold/);
  assert.match(a.text, /- From 1 February 2027 the BV runs Firmkit\./, "bold markers gone from the text");
  assert.match(a.text, /The details: the terms \(https:\/\/firmkit\.cc\/terms\) and https:\/\/firmkit\.cc\/pricing\./);
  assert.match(a.html, /<ul><li>Ads are sold by the BV\.<\/li><li><strong>From 1 February 2027<\/strong> the BV runs Firmkit\.<\/li><\/ul>/);
  assert.match(a.html, /<a href="https:\/\/firmkit\.cc\/terms">the terms<\/a> and <a href="https:\/\/firmkit\.cc\/pricing">https:\/\/firmkit\.cc\/pricing<\/a>/);
  assert.match(a.html, /<p>Jan<br>Firmkit<\/p>/);
  assert.deepEqual(a.unfilled, []);
  const many = renderNotice({ subject: SUBJECT, body: BODY }, rec({ brand: BRANDS.openpolsia, plan: "paid_many", planCompanies: 3, planUnitCents: 5000 }));
  assert.ok(!("error" in many) && many.variant === "openpolsia/paid_many");
  if (!("error" in many)) {
    assert.match(many.text, /Your plan stays at 3 companies: \$60 a month instead of \$150\./);
    assert.match(many.text, /openpolsia\.com\/terms/);
    assert.doesNotMatch(many.text, /covers|free plan/);
  }
  const free = renderNotice({ subject: SUBJECT, body: BODY }, rec({ plan: "free", planCompanies: 0 }));
  assert.ok(!("error" in free) && /You're on the free plan/.test(free.text) && !/Your plan/.test(free.text));
});

await test("values can't add markup: a name that isn't one plain word is \"there\"; HTML in values is escaped", () => {
  assert.equal(firstName("Ann Smith"), "Ann");
  assert.equal(firstName("José-María"), "José-María");
  assert.equal(firstName("O'Brien"), "O'Brien");
  assert.equal(firstName("[click](https://evil.example) me"), "there");
  assert.equal(firstName("<b>x</b>"), "there");
  assert.equal(firstName(""), "there");
  assert.equal(firstName("visit https://x.y"), "visit", "only the first word");
  const r = renderNotice({ subject: "{{first_name}}", body: "Hi {{first_name}} **{{brand}}**" }, rec({ name: "[x](https://evil.example)" }));
  assert.ok(!("error" in r) && r.subject === "there" && !r.html.includes("evil"));
});

await test("template errors: an unknown placeholder or flag, a block that doesn't close, nesting; [brackets] are reported", () => {
  const e1 = renderNotice({ subject: "x", body: "{{last_name}}" }, rec());
  assert.ok("error" in e1 && /unknown placeholder \{\{last_name\}\}/.test(e1.error));
  const e2 = renderNotice({ subject: "x", body: "{{#if rich}}a{{/if}}" }, rec());
  assert.ok("error" in e2 && /unknown flag "rich"/.test(e2.error));
  const e3 = renderNotice({ subject: "x", body: "{{#if paid}}a" }, rec());
  assert.ok("error" in e3 && /doesn't open or close/.test(e3.error));
  const e4 = renderNotice({ subject: "x", body: "{{#if paid}}{{#if free}}a{{/if}}{{/if}}" }, rec());
  assert.ok("error" in e4);
  const b = renderNotice({ subject: "x", body: "From [move date] on, [a link](https://x.example) stays." }, rec());
  assert.ok(!("error" in b) && b.unfilled.join() === "[move date]");
  assert.equal(markdownToMail("a <script>\n\n- b & c").html.includes("<script>"), false);
  assert.match(markdownToMail("[see https://a.example](https://b.example)").html, /<a href="https:\/\/b\.example">see https:\/\/a\.example<\/a>/, "no link inside a link");
});

await test("the draft in research/notice-mailer.md renders for every variant; its open dates are reported as unfilled", () => {
  const doc = readFileSync(join(ROOT, "research/notice-mailer.md"), "utf8");
  const draft = doc.slice(doc.indexOf("## Draft: the combined notice"));
  const subject = draft.match(/Subject: `([^`]+)`/)![1];
  const body = draft.match(/```\n([\s\S]*?)\n```/)![1];
  for (const r of [rec(), rec({ plan: "paid_many", planCompanies: 3, brand: BRANDS.openpolsia }), rec({ plan: "free", planCompanies: 0 })]) {
    const out = renderNotice({ subject, body }, r);
    assert.ok(!("error" in out), "error" in out ? out.error : "");
    if ("error" in out) continue;
    assert.ok(out.unfilled.includes("[new terms link]"));
    assert.doesNotMatch(out.text, /\{\{|\}\}/);
  }
});

const hashOf = (a: string) => addressHash(env.OUTREACH_HASH_KEY, a);
main.prepare(`INSERT INTO mail_suppression (address_hash, reason, at, expires_at) VALUES (?, 'bounced', ?, NULL)`).run((await hashOf("gone@example.com"))!, iso(NOW));

await test("recipients: every account of both brands, marketing opt-outs and members too; not eval, trial, invalid or suppressed addresses", async () => {
  const { recipients, suppressed, excluded } = await noticeRecipients(env);
  assert.deepEqual(recipients.map((r) => r.userId), ["u1", "u2", "u3", "u4", "u5", "u6"], "oldest first");
  assert.deepEqual(suppressed.map((r) => r.userId), ["u7"]);
  assert.deepEqual(excluded, { invalid: 1, suppressed: 1 }, "the trial is never counted; 'not an address' is invalid");
  const by = Object.fromEntries(recipients.map((r) => [r.userId, r]));
  assert.equal(by.u1.plan, "paid_one", "past due still pays: the paid text");
  assert.equal(by.u1.companies, 2);
  assert.equal(by.u4.plan, "paid_many");
  assert.equal(by.u2.plan, "free", "a cancelled subscription is free");
  assert.equal(by.u2.companies, 0, "eval companies not counted");
  assert.equal(by.u2.brand.id, "openpolsia", "no brand: OpenPolsia");
  assert.equal(by.u3.brand.id, "firmkit");
});

// Terms versions
await test("terms versions: published with given texts (hash), refused twice or with a bad id or date; in force by date", async () => {
  const bad = await publishVersion(env, { id: "v1", effectiveAt: "2026-12-01T00:00:00Z", texts: { terms: "t", privacy: "p" } }, "test", NOW);
  assert.ok("error" in bad && bad.status === 400);
  const noDate = await publishVersion(env, { id: "2026-12-01", effectiveAt: "soon", texts: { terms: "t", privacy: "p" } }, "test", NOW);
  assert.ok("error" in noDate);
  const badUrl = await publishVersion(env, { id: "2026-12-01", effectiveAt: "2026-12-01T00:00:00Z", url: "javascript:alert(1)", texts: { terms: "t", privacy: "p" } }, "test", NOW);
  assert.ok("error" in badUrl);
  const otherSite = await publishVersion(env, { id: "2026-12-01", effectiveAt: "2026-12-01T00:00:00Z", url: "//evil.example/terms", texts: { terms: "t", privacy: "p" } }, "test", NOW);
  assert.ok("error" in otherSite, "a protocol-relative link is another site");
  const a = await publishVersion(env, { id: "2026-12-01", effectiveAt: "2026-12-01T00:00:00Z", texts: { terms: "old terms", privacy: "old privacy" } }, "test", NOW);
  assert.ok("version" in a && a.version.terms_hash.length === 64);
  const again = await publishVersion(env, { id: "2026-12-01", effectiveAt: "2026-12-02T00:00:00Z", texts: { terms: "x", privacy: "y" } }, "test", NOW);
  assert.ok("error" in again && again.status === 409, "versions never change");
  const b = await publishVersion(env, { id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00Z", url: "/terms", note: "ads, the BV, prices", texts: { terms: "new terms", privacy: "new privacy" } }, "test", NOW);
  assert.ok("version" in b);
  assert.equal((await versionInForce(DB, NOW))?.id, "2026-12-01");
  assert.equal((await versionInForce(DB, Date.parse("2027-02-01T00:00:01Z")))?.id, "2027-02-01");
});

await test("consent records the version in force as accepted; without any version nothing", async () => {
  assert.equal(await recordAccepted(DB, "u2", "consent", undefined, NOW), "2026-12-01");
  const row = main.prepare(`SELECT status, how FROM user_terms WHERE user_id = 'u2'`).get() as any;
  assert.deepEqual({ ...row }, { status: "accepted", how: "consent" });
  assert.equal(await recordAccepted(DB, "u2", "consent", undefined, Date.parse("2020-01-01")), null, "nothing in force then");
});

// The notice
let hash = "";
await test("a notice: saved as a draft (checked), the dry run counts per brand and variant with one sample each and writes nothing", async () => {
  const bad = await saveNotice(DB, { id: "Terms!", subject: SUBJECT, body: BODY }, "test", NOW);
  assert.ok("error" in bad);
  const noVersion = await saveNotice(DB, { id: "terms-2027-02", subject: SUBJECT, body: BODY, termsVersion: "2027-03-01" }, "test", NOW);
  assert.ok("error" in noVersion && /isn't published/.test(noVersion.error));
  const twoLines = await saveNotice(DB, { id: "terms-2027-02", subject: "a\nb", body: BODY }, "test", NOW);
  assert.ok("error" in twoLines);
  const s = await saveNotice(DB, { id: "terms-2027-02", subject: SUBJECT, body: BODY, termsVersion: "2027-02-01" }, "test", NOW);
  assert.ok(!("error" in s));
  if ("error" in s) return;
  hash = s.hash;
  assert.equal(s.notice.reply_to, "jan@firmkit.cc");
  const before = count(`SELECT COUNT(*) AS n FROM notice_send`);
  const d: any = await dryRun(env, s.notice, { list: true });
  assert.equal(d.hash, hash);
  assert.equal(d.recipients, 6);
  assert.deepEqual(d.perBrand, { firmkit: 3, openpolsia: 3 });
  assert.deepEqual(d.perVariant, { "firmkit/paid_one": 1, "openpolsia/free": 2, "firmkit/free": 2, "openpolsia/paid_many": 1 });
  assert.deepEqual(Object.keys(d.samples).sort(), ["firmkit/free", "firmkit/paid_one", "openpolsia/free", "openpolsia/paid_many"]);
  assert.equal(d.samples["firmkit/free"].forUser, "u3");
  assert.match(d.samples["firmkit/free"].text, /^Hi there,/, "the odd name");
  assert.equal(d.pending, 6);
  assert.equal(d.list.length, 6);
  assert.deepEqual(d.suppressedList.map((x: any) => x.user), ["u7"]);
  assert.equal(count(`SELECT COUNT(*) AS n FROM notice_send`), before, "the dry run writes nothing");
  assert.equal(resend.length, 0);
  // The inline preview (admin route): no row
  const res = await handleNoticesAdmin(new Request("https://openpolsia.com/admin/api/notices/preview", { method: "POST", body: JSON.stringify({ subject: SUBJECT, body: "Hi {{first_name}}, from [move date]." }) }), env, new URL("https://openpolsia.com/admin/api/notices/preview"), "test");
  const p: any = await res!.json();
  assert.equal(p.recipients, 6);
  assert.deepEqual(p.unfilled, ["[move date]"]);
  assert.equal(count(`SELECT COUNT(*) AS n FROM notice WHERE id <> 'terms-2027-02'`), 0);
});

await test("send: refused without the dry run's hash, with brackets left, or while the breaker is tripped", async () => {
  const r1 = await sendNotice(env, "terms-2027-02", { confirm: "nope" });
  assert.equal(r1.status, 409);
  main.prepare(`INSERT INTO app_mail_breaker (id, tripped_at, reason) VALUES (1, ?, 'test')`).run(iso(NOW));
  const r2 = await sendNotice(env, "terms-2027-02", { confirm: hash });
  assert.equal(r2.status, 409);
  assert.match(String(r2.body.error), /circuit breaker/);
  main.prepare(`DELETE FROM app_mail_breaker`).run();
  const noKey = await sendNotice({ ...env, OUTREACH_HASH_KEY: undefined }, "terms-2027-02", { confirm: hash });
  assert.equal(noKey.status, 409, "the suppression list can't be compared: nothing goes out");
  assert.match(String(noKey.body.error), /suppression list/);
  const dNoKey: any = await dryRun({ ...env, OUTREACH_HASH_KEY: undefined }, { subject: "x", body: "y", reply_to: null, terms_version: null });
  assert.match(dNoKey.warning, /couldn't be checked/);
  await saveNotice(DB, { id: "brackets", subject: "x", body: "On [move date]." }, "test", NOW);
  const bh = await noticeHash((await DB.prepare(`SELECT * FROM notice WHERE id = 'brackets'`).first<any>())!);
  const r3 = await sendNotice(env, "brackets", { confirm: bh });
  assert.equal(r3.status, 400);
  assert.match(String(r3.body.error), /Unfilled: \[move date\]/);
  assert.equal(resend.length, 0);
});

await test("send in batches: from the user's brand, reply to a person, tags, one idempotency key per user and notice, no unsubscribe; notified recorded; a rerun sends nothing", async () => {
  resend = [];
  const a = await sendNotice(env, "terms-2027-02", { confirm: hash, limit: 2 }, () => NOW);
  assert.equal(a.status, 200);
  assert.deepEqual({ sent: a.body.sent, remaining: a.body.remaining, done: a.body.done }, { sent: 2, remaining: 4, done: false });
  assert.equal(resend.length, 2);
  const first = resend[0];
  assert.equal(first.key, "notice:terms-2027-02:u1");
  assert.equal(first.body.from, "Firmkit <noreply@openpolsia.com>");
  assert.deepEqual(first.body.to, ["ann@example.com"]);
  assert.equal(first.body.reply_to, "jan@firmkit.cc");
  assert.deepEqual(first.body.tags, [{ name: "op_kind", value: "notice" }, { name: "op_notice", value: "terms-2027-02" }]);
  assert.equal(first.body.headers, undefined, "no List-Unsubscribe: a contractual notice");
  assert.match(first.body.text, /^Hi Ann,\n\nYour plan now covers 2 companies for \$40/);
  assert.equal(resend[1].body.from, "OpenPolsia <noreply@openpolsia.com>");
  assert.equal(main.prepare(`SELECT status FROM notice WHERE id = 'terms-2027-02'`).get()!.status, "sending");
  const b = await sendNotice(env, "terms-2027-02", { confirm: hash, limit: 50 }, () => NOW);
  assert.deepEqual({ sent: b.body.sent, remaining: b.body.remaining, done: b.body.done }, { sent: 4, remaining: 0, done: true });
  assert.deepEqual(resend.map((r) => r.body.to[0]), ["ann@example.com", "bob@example.com", "cy@example.com", "dee@example.com", "stop@example.com", "member@example.com"]);
  assert.ok(resend.some((r) => r.body.to[0] === "stop@example.com"), "a marketing opt-out still gets the notice");
  assert.equal(count(`SELECT COUNT(*) AS n FROM weekly_review_stop WHERE user_id = 'u5'`), 1, "and their opt-out stays");
  assert.deepEqual({ ...(main.prepare(`SELECT status, email FROM notice_send WHERE user_id = 'u7'`).get() as any) }, { status: "skipped", email: "" }, "no plain address for a suppressed one");
  assert.equal(main.prepare(`SELECT status FROM notice WHERE id = 'terms-2027-02'`).get()!.status, "done");
  assert.equal(count(`SELECT COUNT(*) AS n FROM user_terms WHERE version_id = '2027-02-01' AND status = 'notified'`), 6);
  const c = await sendNotice(env, "terms-2027-02", { confirm: hash }, () => NOW);
  assert.equal(c.body.sent, 0);
  assert.equal(resend.length, 6, "never twice");
  // Its text is fixed now
  const change = await saveNotice(DB, { id: "terms-2027-02", subject: "other", body: BODY }, "test", NOW);
  assert.ok("error" in change && change.status === 409);
});

await test("a new account later: the next run sends to it only", async () => {
  user("u8", "late@example.com", "Late", "firmkit", NOW);
  const r = await sendNotice(env, "terms-2027-02", { confirm: hash }, () => NOW + 3600_000);
  assert.equal(r.body.sent, 1);
  assert.equal(resend.at(-1)!.body.to[0], "late@example.com");
});

await test("failures: a 5xx is tried again within a day with the same key, a 4xx always, at most 3 tries; a claim older than 23 hours never by itself", async () => {
  await saveNotice(DB, { id: "retry-test", subject: "x {{brand}}", body: "Hi {{first_name}}" }, "test", NOW);
  const h = await noticeHash((await DB.prepare(`SELECT * FROM notice WHERE id = 'retry-test'`).first<any>())!);
  resend = [];
  answer = (b) => (b.to[0] === "bob@example.com" ? new Response(JSON.stringify({ message: "down" }), { status: 500 }) : b.to[0] === "cy@example.com" ? new Response(JSON.stringify({ message: "invalid" }), { status: 422 }) : Response.json({ id: "re_ok" }));
  const a = await sendNotice(env, "retry-test", { confirm: h, limit: 50 }, () => NOW);
  assert.equal(a.body.sent, 5);
  assert.equal(a.body.failed, 2);
  assert.equal(a.body.remaining, 2);
  const row = (u: string) => main.prepare(`SELECT status, retry_safe, attempts, error FROM notice_send WHERE notice_id = 'retry-test' AND user_id = ?`).get(u) as any;
  assert.equal(row("u2").retry_safe, 0);
  assert.equal(row("u3").retry_safe, 1);
  // Tried again, twice more each; then given up
  await sendNotice(env, "retry-test", { confirm: h }, () => NOW + 60_000);
  const last = await sendNotice(env, "retry-test", { confirm: h }, () => NOW + 120_000);
  assert.equal(row("u2").attempts, 3);
  assert.equal(last.body.remaining, 0);
  assert.equal(resend.filter((r) => r.body.to[0] === "bob@example.com").length, 3);
  assert.ok(resend.filter((r) => r.body.to[0] === "bob@example.com").every((r) => r.key === "notice:retry-test:u2"), "the same key every time");
  assert.deepEqual(last.body.needsCheck, ["u2", "u3"], "given up: listed, not done");
  assert.equal(last.body.done, false);
  const none = await sendNotice(env, "retry-test", { confirm: h }, () => NOW + 180_000);
  assert.equal(none.body.failed, 0);
  assert.equal(main.prepare(`SELECT status FROM notice WHERE id = 'retry-test'`).get()!.status, "sending");
  // A 5xx a day later: not again by itself (Resend's key has expired)
  main.prepare(`UPDATE notice_send SET attempts = 1 WHERE notice_id = 'retry-test' AND user_id = 'u2'`).run();
  const late = await sendNotice(env, "retry-test", { confirm: h }, () => NOW + 25 * 3600_000);
  assert.equal(late.body.failed, 0);
  assert.equal(late.body.sent, 0);
  assert.ok((late.body.needsCheck as string[]).includes("u2"));
  // A person checked Resend: u3 wasn't sent; tried again with a new window
  answer = () => Response.json({ id: "re_u3" });
  const forced = await sendNotice(env, "retry-test", { confirm: h, retryUsers: ["u3", "nobody"] }, () => NOW + 25 * 3600_000);
  assert.equal(forced.body.sent, 1);
  assert.equal(resend.at(-1)!.body.to[0], "cy@example.com");
  // A claim left by a crashed call: tried again after 10 minutes, within the day
  main.prepare(`UPDATE notice_send SET status = 'claimed', attempts = 1, at = ?, updated_at = ? WHERE notice_id = 'retry-test' AND user_id = 'u2'`).run(iso(NOW), iso(NOW));
  answer = () => Response.json({ id: "re_ok2" });
  const early = await sendNotice(env, "retry-test", { confirm: h }, () => NOW + 5 * 60_000);
  assert.equal(early.body.sent, 0, "not before 10 minutes");
  const stale = await sendNotice(env, "retry-test", { confirm: h }, () => NOW + 20 * 60_000);
  assert.equal(stale.body.sent, 1);
  assert.equal(resend.at(-1)!.key, "notice:retry-test:u2");
  assert.equal(stale.body.done, true);
  // Resend's rate limit twice: not a try of the email
  await saveNotice(DB, { id: "rate-test", subject: "x", body: "y" }, "test", NOW);
  const rh = await noticeHash((await DB.prepare(`SELECT * FROM notice WHERE id = 'rate-test'`).first<any>())!);
  answer = () => new Response(JSON.stringify({ message: "slow down" }), { status: 429, headers: { "retry-after": "1" } });
  const rl = await sendNotice(env, "rate-test", { confirm: rh }, () => NOW);
  assert.match(String(rl.body.stopped), /rate limit/);
  assert.deepEqual({ ...(main.prepare(`SELECT status, attempts, retry_safe FROM notice_send WHERE notice_id = 'rate-test'`).get() as any) }, { status: "failed", attempts: 0, retry_safe: 1 });
  answer = () => Response.json({ id: "re_ok3" });
});

const event = (type: string, resendId: string, extra: Record<string, unknown> = {}, id = crypto.randomUUID()) =>
  handleOutboundEvent(env, { type, created_at: iso(NOW), data: { email_id: resendId, to: ["x@example.com"], tags: [{ name: "op_kind", value: "notice" }, { name: "op_notice", value: "spike" }], ...extra } }, id);

await test("the stop: the webhook marks delivered and bounced rows; at 5 hard bounces the notice pauses with an alert; resume counts again from there", async () => {
  // Nine users more, so a spike notice has 15 sends
  for (let i = 0; i < 9; i++) user(`s${i}`, `s${i}@example.com`, "S", null, NOW);
  await saveNotice(DB, { id: "spike", subject: "x", body: "Hi" }, "test", NOW);
  const h = await noticeHash((await DB.prepare(`SELECT * FROM notice WHERE id = 'spike'`).first<any>())!);
  let n = 0;
  answer = () => Response.json({ id: `re_spike_${++n}` });
  resend = [];
  const a = await sendNotice(env, "spike", { confirm: h, limit: 5 }, () => NOW);
  assert.equal(a.body.sent, 5);
  assert.equal((await (await event("email.delivered", "re_spike_1")).json() as any).ok, true);
  assert.equal(main.prepare(`SELECT status FROM notice_send WHERE resend_id = 're_spike_1'`).get()!.status, "delivered");
  // A soft bounce changes nothing; a suppressed one isn't counted
  await event("email.bounced", "re_spike_2", { bounce: { type: "Transient", subType: "General" } });
  assert.equal(main.prepare(`SELECT status FROM notice_send WHERE resend_id = 're_spike_2'`).get()!.status, "sent");
  await event("email.bounced", "re_spike_2", { bounce: { type: "Permanent", subType: "Suppressed" } });
  assert.equal(main.prepare(`SELECT status FROM notice_send WHERE resend_id = 're_spike_2'`).get()!.status, "suppressed");
  for (const k of [1, 3, 4]) await event("email.bounced", `re_spike_${k}`, { bounce: { type: "Permanent", subType: "General", message: "no such user" } });
  const dup = crypto.randomUUID();
  await event("email.bounced", "re_spike_5", { bounce: { type: "Permanent", subType: "General" } }, dup);
  await event("email.bounced", "re_spike_5", { bounce: { type: "Permanent", subType: "General" } }, dup);
  assert.equal(main.prepare(`SELECT bounced FROM notice WHERE id = 'spike'`).get()!.bounced, 4, "each once; the svix id deduplicates");
  assert.equal(main.prepare(`SELECT status FROM notice WHERE id = 'spike'`).get()!.status, "sending");
  // Five more sent, one more bounce: 5 of 10
  await sendNotice(env, "spike", { confirm: h, limit: 5 }, () => NOW);
  resend = [];
  await event("email.bounced", "re_spike_6", { bounce: { type: "Permanent", subType: "General" } });
  const s = main.prepare(`SELECT status, pause_reason FROM notice WHERE id = 'spike'`).get() as any;
  assert.equal(s.status, "paused");
  assert.match(s.pause_reason, /5 hard bounces of 10 sent/);
  assert.equal(resend.length, 1, "the owner's alert");
  assert.deepEqual(resend[0].body.to, ["owner@example.com"]);
  const refused = await sendNotice(env, "spike", { confirm: h }, () => NOW);
  assert.equal(refused.status, 409);
  // Resume: the count starts again, so the next batch goes
  const r = await handleNoticesAdmin(new Request("https://openpolsia.com/admin/api/notices/spike/resume", { method: "POST", body: "{}" }), env, new URL("https://openpolsia.com/admin/api/notices/spike/resume"), "test");
  assert.equal(((await r!.json()) as any).ok, true);
  const more = await sendNotice(env, "spike", { confirm: h, limit: 2 }, () => NOW);
  assert.equal(more.body.sent, 2);
  // A complaint: counted, the row marked
  await event("email.complained", "re_spike_7");
  assert.equal(main.prepare(`SELECT status FROM notice_send WHERE resend_id = 're_spike_7'`).get()!.status, "complained");
  assert.equal(stopReason({ sent: 100, bounced: 0, complained: 2, base_sent: 0, base_bounced: 0, base_complained: 0 }), "2 spam complaints of 100 sent");
  assert.equal(stopReason({ sent: 1000, bounced: 19, complained: 1, base_sent: 0, base_bounced: 0, base_complained: 0 }), null, "under 2% of 1,000");
  // The breaker didn't move: notices aren't app email
  assert.equal(count(`SELECT COUNT(*) AS n FROM app_mail_breaker`), 0);
});

await test("terms: an accepted row stays accepted; the dashboard's OK only for a notified version and only before it takes effect; the report", async () => {
  // u2 accepted 2026-12-01 at consent; the notice made 2027-02-01 notified
  await recordAccepted(DB, "u3", "consent", "2027-02-01", NOW);
  await recordNotified(DB, "u3", "2027-02-01", "terms-2027-02", NOW);
  assert.equal(main.prepare(`SELECT status FROM user_terms WHERE user_id = 'u3' AND version_id = '2027-02-01'`).get()!.status, "accepted");
  const p = await pendingTerms(DB, "u4", NOW);
  assert.deepEqual(p, { id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00.000Z", url: "/terms" });
  assert.equal(await pendingTerms(DB, "u4", Date.parse("2027-02-02")), null, "after the date: continued use is the acceptance");
  assert.equal(await pendingTerms(DB, "u3", NOW), null, "accepted already");
  const no = await acceptTerms(DB, "u4", { version: "2026-12-01" }, NOW);
  assert.ok("error" in no && no.status === 404, "not a version they were asked about");
  const ok = await acceptTerms(DB, "u4", { version: "2027-02-01" }, NOW);
  assert.ok("ok" in ok);
  assert.deepEqual({ ...(main.prepare(`SELECT status, how FROM user_terms WHERE user_id = 'u4' AND version_id = '2027-02-01'`).get() as any) }, { status: "accepted", how: "accept" });
  assert.equal(await pendingTerms(DB, "u4", NOW), null);
  // Continued use after the date (a connected agent used)
  main.prepare(`INSERT INTO mcp_grant (id, user_id, client_name, created_at, last_used_at) VALUES ('g1', 'u1', 'Claude', ?, ?)`).run(iso(NOW), "2027-02-03T00:00:00.000Z");
  main.prepare(`INSERT INTO mcp_grant (id, user_id, client_name, created_at, last_used_at) VALUES ('g2', 'u5', 'Claude', ?, ?)`).run(iso(NOW), "2027-01-03T00:00:00.000Z");
  const rep: any = await termsReport(env, Date.parse("2027-02-05"));
  const v = rep.versions.find((x: any) => x.id === "2027-02-01");
  assert.equal(rep.inForce, "2027-02-01");
  assert.equal(v.accepted, 2);
  assert.equal(v.notified, 5);
  assert.equal(v.usedAfter, 1, "u1 used it after the date; u5 only before");
  const before: any = await termsReport(env, NOW);
  assert.equal(before.versions.find((x: any) => x.id === "2027-02-01").usedAfter, null, "not in effect yet");
});

await test("the dashboard's line: date, Read and OK; the version and link escaped; only a path or https link", () => {
  const line = termsLine({ id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00.000Z", url: "/terms" });
  assert.match(line, /New terms from 1 Feb 2027\. <a href="\/terms"[^>]*>Read<\/a> <button[^>]*data-version="2027-02-01"[^>]*>OK<\/button>/);
  assert.match(termsLine({ id: "x", effectiveAt: "2027-02-01", url: "javascript:alert(1)" }), /href="\/terms"/);
  assert.match(termsLine({ id: "x", effectiveAt: "2027-02-01", url: "//evil.example" }), /href="\/terms"/);
  const page = movedPageHTML({ user: "Ann", grants: [], terms: { id: "2027-02-01", effectiveAt: "2027-02-01T00:00:00.000Z", url: null } });
  assert.match(page, /id="terms"/);
  assert.match(page, /function acceptTerms/);
  assert.doesNotMatch(movedPageHTML({ user: "Ann", grants: [] }), /id="terms"/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
